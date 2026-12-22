//! Session mailbox (BOR-248): routing over dependency edges and scope
//! overlap, explicit and project-wide addressing, replies, soft claims,
//! dedup and rate limits. Time is passed in, so windows are exact.

use chrono::{DateTime, Duration, TimeZone, Utc};

use super::mailbox::{AgentSend, MessageKind, RATE_MAX};
use super::notice_i18n::NoticeKey;
use super::notify::RunningTaskSession;
use super::store::{ClaimRequest, NewTaskWorktree, TaskStore};
use super::types::*;

const S1: &str = "s-one";
const S2: &str = "s-two";
const S3: &str = "s-three";
const S4: &str = "s-four";

fn t0() -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 12, 21, 12, 0, 0).unwrap()
}

fn all_live(_: &str) -> bool {
    true
}

/// T-1..T-4 claimed by S1..S4 in worktrees; T-1 blocks T-2; T-1 declares
/// `src/`, T-3 `src/api/`, T-4 `docs/`.
fn project() -> TaskStore {
    let mut store = TaskStore::open_in_memory().unwrap();
    let mut ids = Vec::new();
    for (n, session) in [(1, S1), (2, S2), (3, S3), (4, S4)] {
        let task = store
            .create(
                &Actor::User,
                NewTask {
                    title: format!("Task {n}"),
                    ..NewTask::default()
                },
            )
            .unwrap();
        store
            .claim_with(
                ClaimRequest {
                    claimant: session,
                    actor: &Actor::User,
                    preclaim_by: None,
                    worktree: Some(&NewTaskWorktree {
                        worktree_path: format!("/tmp/wt-{n}"),
                        branch: format!("t-{n}"),
                        base_branch: "main".into(),
                        owned: true,
                        start: None,
                    }),
                },
                &task.id,
                &all_live,
            )
            .unwrap();
        ids.push(task.id);
    }
    let v = store.get(&ids[1]).unwrap().version;
    store
        .add_blocker(&Actor::User, &ids[1], v, &ids[0])
        .unwrap();
    for (i, area) in [(0, "src/"), (2, "src/api/"), (3, "docs/")] {
        store
            .set_declared_area(&ids[i], &[area.to_string()])
            .unwrap();
    }
    store
}

fn send(text: &str) -> AgentSend {
    AgentSend {
        text: text.into(),
        ..AgentSend::default()
    }
}

fn running(store: &TaskStore, sid: &str) -> RunningTaskSession {
    store
        .running_task_sessions()
        .unwrap()
        .into_iter()
        .find(|s| s.session_id == sid)
        .unwrap()
}

fn owed(store: &mut TaskStore, sid: &str) -> Vec<(NoticeKey, Vec<(String, String)>)> {
    let me = running(store, sid);
    store
        .pending_notice(&me)
        .unwrap()
        .lines
        .into_iter()
        .map(|l| (l.key, l.args))
        .collect()
}

#[test]
fn a_message_reaches_edge_and_scope_neighbours_and_is_recorded() {
    let mut store = project();
    let head = store.ledger_head().unwrap();

    let sent = store
        .agent_send_at(S1, send("Renamed Note.body to Note.text"), &all_live, t0())
        .unwrap()
        .value;

    assert_eq!(
        sent.recipients,
        ["T-2", "T-3"],
        "edge T-2, overlap T-3, not T-4"
    );
    assert!(!sent.duplicate);
    let lines = owed(&mut store, S2);
    assert!(lines
        .iter()
        .any(|(k, args)| *k == NoticeKey::MailNotice
            && args.contains(&("from".into(), "T-1".into()))));
    assert!(owed(&mut store, S4).is_empty());
    let entry = store
        .ledger_after(head, 10)
        .unwrap()
        .into_iter()
        .find(|e| e.kind == "message")
        .unwrap();
    assert_eq!(entry.payload["to"], serde_json::json!(["T-2", "T-3"]));
    let inbox = store.agent_inbox_at(S3, None, &all_live, t0()).unwrap();
    assert_eq!(inbox.messages.len(), 1);
    assert_eq!(inbox.messages[0].from, "T-1");
    assert!(store
        .agent_inbox_at(S4, None, &all_live, t0())
        .unwrap()
        .messages
        .is_empty());
}

#[test]
fn task_get_shows_the_live_soft_claims_of_the_task() {
    let mut store = project();
    let intent = AgentSend {
        kind: MessageKind::Intent,
        files: vec!["src/api/routes.rs".into()],
        ..send("Splitting the routes")
    };
    store
        .agent_send_at(S3, intent, &all_live, Utc::now())
        .unwrap();

    let mine = store.agent_get(S3, "T-3", &all_live).unwrap();
    assert_eq!(mine.soft_claims.len(), 1);
    assert!(mine.soft_claims[0].mine);
    assert_eq!(mine.soft_claims[0].files, ["src/api/routes.rs"]);
    let theirs = store.agent_get(S1, "T-3", &all_live).unwrap();
    assert!(!theirs.soft_claims[0].mine);
    assert!(store
        .agent_get(S1, "T-1", &all_live)
        .unwrap()
        .soft_claims
        .is_empty());
    let gone = |s: &str| s != S3;
    assert!(store
        .agent_get(S1, "T-3", &gone)
        .unwrap()
        .soft_claims
        .is_empty());
}

#[test]
fn intent_files_route_by_overlap_and_stand_as_a_soft_claim_until_they_lapse() {
    let mut store = project();
    let intent = AgentSend {
        kind: MessageKind::Intent,
        files: vec!["docs/api.md".into()],
        ttl_minutes: Some(20),
        ..send("Rewriting the API doc")
    };

    let sent = store
        .agent_send_at(S3, intent, &all_live, t0())
        .unwrap()
        .value;

    assert_eq!(
        sent.recipients,
        ["T-1", "T-4"],
        "scope T-1, intent files T-4"
    );
    let claim = sent.soft_claim.unwrap();
    assert_eq!(claim.files, ["docs/api.md"]);
    let seen = store.agent_inbox_at(S2, None, &all_live, t0()).unwrap();
    assert_eq!(seen.soft_claims.len(), 1, "everyone sees soft claims");
    assert_eq!(seen.soft_claims[0].task, "T-3");
    assert!(!seen.soft_claims[0].mine);
    let t3 = super::store::resolve_ref(store.conn(), "T-3").unwrap();
    let t1 = super::store::resolve_ref(store.conn(), "T-1").unwrap();
    assert_eq!(
        store.soft_claims(&t3, &all_live, t0()).unwrap(),
        seen.soft_claims,
        "the claiming task's detail shows it"
    );
    assert!(store.soft_claims(&t1, &all_live, t0()).unwrap().is_empty());
    let later = t0() + Duration::minutes(21);
    assert!(store
        .agent_inbox_at(S2, None, &all_live, later)
        .unwrap()
        .soft_claims
        .is_empty());
    let gone = |s: &str| s != S3;
    assert!(store
        .agent_inbox_at(S2, None, &gone, t0())
        .unwrap()
        .soft_claims
        .is_empty());

    let err = store
        .agent_send_at(
            S1,
            AgentSend {
                files: vec!["a".into()],
                ..send("x")
            },
            &all_live,
            t0(),
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input", "files belong to an intent");
}

#[test]
fn questions_are_answered_to_their_sender_only() {
    let mut store = project();
    let asked = store
        .agent_send_at(
            S4,
            AgentSend {
                kind: MessageKind::Question,
                to: vec!["t-1".into()],
                ..send("Is Note.text final?")
            },
            &all_live,
            t0(),
        )
        .unwrap()
        .value;
    assert_eq!(asked.recipients, ["T-1"]);
    assert!(owed(&mut store, S1)
        .iter()
        .any(|(k, args)| *k == NoticeKey::MailQuestion
            && args.contains(&("id".into(), asked.id.to_string()))));

    let answer = store
        .agent_send_at(
            S1,
            AgentSend {
                reply_to: Some(asked.id),
                ..send("Yes")
            },
            &all_live,
            t0(),
        )
        .unwrap()
        .value;
    assert_eq!(answer.recipients, ["T-4"]);
    assert!(owed(&mut store, S4)
        .iter()
        .any(|(k, _)| *k == NoticeKey::MailReply));
    assert_eq!(
        store
            .agent_inbox_at(S4, Some(asked.id), &all_live, t0())
            .unwrap()
            .messages[0]
            .reply_to,
        Some(asked.id)
    );

    let err = store
        .agent_send_at(
            S2,
            AgentSend {
                reply_to: Some(asked.id),
                ..send("Me too")
            },
            &all_live,
            t0(),
        )
        .unwrap_err();
    assert_eq!(err.code(), "not_found", "S2 never received it");
}

#[test]
fn addressing_errors_name_the_problem() {
    let mut store = project();
    let err = store
        .agent_send_at(
            S1,
            AgentSend {
                to: vec!["T-99".into()],
                ..send("x")
            },
            &all_live,
            t0(),
        )
        .unwrap_err();
    assert_eq!(err.code(), "not_found");
    let idle = store
        .create(
            &Actor::User,
            NewTask {
                title: "Idle".into(),
                ..NewTask::default()
            },
        )
        .unwrap();
    let err = store
        .agent_send_at(
            S1,
            AgentSend {
                to: vec![idle.key],
                ..send("x")
            },
            &all_live,
            t0(),
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    let err = store
        .agent_send_at("s-planner", send("x"), &all_live, t0())
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input", "no task, no default routing");
    let err = store
        .agent_send_at(
            S1,
            AgentSend {
                all: true,
                to: vec!["T-2".into()],
                ..send("x")
            },
            &all_live,
            t0(),
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
}

#[test]
fn repeats_are_deduplicated_and_senders_are_rate_limited() {
    let mut store = project();
    let first = store
        .agent_send_at(S1, send("same"), &all_live, t0())
        .unwrap()
        .value;
    let again = store
        .agent_send_at(S1, send("same"), &all_live, t0() + Duration::minutes(5))
        .unwrap()
        .value;
    assert!(again.duplicate);
    assert_eq!(again.id, first.id);
    assert!(again.recipients.is_empty());

    for n in 1..RATE_MAX {
        store
            .agent_send_at(S1, send(&format!("m{n}")), &all_live, t0())
            .unwrap();
    }
    let err = store
        .agent_send_at(S1, send("one too many"), &all_live, t0())
        .unwrap_err();
    assert_eq!(err.code(), "retry_later");
    store
        .agent_send_at(S1, send("later"), &all_live, t0() + Duration::minutes(11))
        .unwrap();

    let everyone = AgentSend {
        all: true,
        ..send("Rebase on main please")
    };
    let wide = store
        .agent_send_at(S2, everyone.clone(), &all_live, t0())
        .unwrap()
        .value;
    assert!(wide.broadcast);
    assert_eq!(wide.recipients, ["T-1", "T-3", "T-4"]);
    let err = store
        .agent_send_at(
            S2,
            AgentSend {
                text: "Again, everyone".into(),
                ..everyone
            },
            &all_live,
            t0() + Duration::minutes(10),
        )
        .unwrap_err();
    assert_eq!(err.code(), "retry_later", "project-wide is stricter");
}
