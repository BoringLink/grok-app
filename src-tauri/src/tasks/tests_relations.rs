//! Blockers, parent tasks, claims and the ready rule.

use std::sync::{Arc, Barrier};

use serde_json::json;

use super::store::{annotate_stale, TaskStore};
use super::types::*;

fn session(id: &str) -> Actor {
    Actor::Session {
        session_id: id.into(),
    }
}

fn add(store: &mut TaskStore, title: &str) -> Task {
    store
        .create(
            &Actor::User,
            NewTask {
                title: title.into(),
                ..NewTask::default()
            },
        )
        .unwrap()
}

fn add_with(store: &mut TaskStore, title: &str, priority: u8, status: TaskStatus) -> Task {
    store
        .create(
            &Actor::User,
            NewTask {
                title: title.into(),
                priority: Some(priority),
                status: Some(status),
                ..NewTask::default()
            },
        )
        .unwrap()
}

fn set_status(store: &mut TaskStore, id: &str, status: TaskStatus) -> Task {
    let task = store.get(id).unwrap();
    store
        .update(
            &Actor::User,
            id,
            task.version,
            TaskPatch {
                status: Some(status),
                ..TaskPatch::default()
            },
        )
        .unwrap()
}

fn block(store: &mut TaskStore, id: &str, blocker: &str) -> Result<Task, TaskError> {
    let version = store.get(id).unwrap().version;
    store.add_blocker(&Actor::User, id, version, blocker)
}

fn parent(store: &mut TaskStore, id: &str, parent: Option<&str>) -> Result<Task, TaskError> {
    let version = store.get(id).unwrap().version;
    store.set_parent(&Actor::User, id, version, parent)
}

fn all_live(_: &str) -> bool {
    true
}

fn none_live(_: &str) -> bool {
    false
}

#[test]
fn blocker_marks_task_blocked_until_the_blocker_finishes() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let a = add(&mut store, "a");
    let b = add(&mut store, "b");

    let blocked = block(&mut store, &a.id, &b.id).unwrap();
    assert_eq!(blocked.blocked_by, vec![b.id.clone()]);
    assert!(blocked.blocked);
    assert!(!blocked.is_ready());
    assert_eq!(blocked.version, a.version + 1);

    set_status(&mut store, &b.id, TaskStatus::Done);
    let a = store.get(&a.id).unwrap();
    assert_eq!(a.blocked_by, vec![b.id.clone()]);
    assert!(!a.blocked);
    assert!(a.is_ready());

    set_status(&mut store, &b.id, TaskStatus::Canceled);
    assert!(!store.get(&a.id).unwrap().blocked);
}

#[test]
fn ready_excludes_finished_and_human_assigned_tasks() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let todo = add(&mut store, "todo");
    assert!(todo.is_ready());
    let backlog = add_with(&mut store, "backlog", 0, TaskStatus::Backlog);
    assert!(backlog.is_ready());
    let done = add_with(&mut store, "done", 0, TaskStatus::Done);
    assert!(!done.is_ready());
    let canceled = add_with(&mut store, "canceled", 0, TaskStatus::Canceled);
    assert!(!canceled.is_ready());
    let human = store
        .update(
            &Actor::User,
            &todo.id,
            todo.version,
            TaskPatch {
                assignee: Some(Assignee::Human),
                ..TaskPatch::default()
            },
        )
        .unwrap();
    assert!(!human.is_ready());
}

#[test]
fn removing_a_blocker_unblocks_and_records_history() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let a = add(&mut store, "a");
    let b = add(&mut store, "b");
    let blocked = block(&mut store, &a.id, &b.id).unwrap();

    let freed = store
        .remove_blocker(&session("s-1"), &a.id, blocked.version, &b.id)
        .unwrap();
    assert!(freed.blocked_by.is_empty());
    assert!(!freed.blocked);

    let history = store.history(&a.id).unwrap();
    let tail: Vec<(&Actor, &FieldChange)> = history[1..]
        .iter()
        .map(|h| (&h.actor, &h.changes[0]))
        .collect();
    assert_eq!(
        tail,
        vec![
            (
                &Actor::User,
                &FieldChange {
                    field: "blocker".into(),
                    from: json!(null),
                    to: json!("T-2"),
                }
            ),
            (
                &session("s-1"),
                &FieldChange {
                    field: "blocker".into(),
                    from: json!("T-2"),
                    to: json!(null),
                }
            ),
        ]
    );
}

#[test]
fn blocker_rules_reject_self_cycles_and_unknown_tasks() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let a = add(&mut store, "a");
    let b = add(&mut store, "b");
    let c = add(&mut store, "c");

    let err = block(&mut store, &a.id, &a.id).unwrap_err();
    assert_eq!(err.code(), "invalid_input");

    block(&mut store, &a.id, &b.id).unwrap();
    block(&mut store, &b.id, &c.id).unwrap();
    let err = block(&mut store, &c.id, &a.id).unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    assert!(err.to_string().contains("cycle"), "{err}");
    let err = block(&mut store, &b.id, &a.id).unwrap_err();
    assert_eq!(err.code(), "invalid_input");

    let err = block(&mut store, &a.id, "elsewhere").unwrap_err();
    assert_eq!(
        err,
        TaskError::NotFound {
            id: "elsewhere".into()
        }
    );
    assert!(store.get(&c.id).unwrap().blocked_by.is_empty());
}

#[test]
fn adding_an_existing_blocker_changes_nothing() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let a = add(&mut store, "a");
    let b = add(&mut store, "b");
    let once = block(&mut store, &a.id, &b.id).unwrap();
    let twice = block(&mut store, &a.id, &b.id).unwrap();
    assert_eq!(once, twice);
    assert_eq!(store.history(&a.id).unwrap().len(), 2);
}

#[test]
fn blocker_edits_are_version_checked() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let a = add(&mut store, "a");
    let b = add(&mut store, "b");
    block(&mut store, &a.id, &b.id).unwrap();
    let err = store
        .remove_blocker(&Actor::User, &a.id, a.version, &b.id)
        .unwrap_err();
    assert_eq!(err.code(), "version_conflict");
}

#[test]
fn parent_is_set_cleared_and_recorded_by_key() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let p = add(&mut store, "parent");
    let child = add(&mut store, "child");

    let set = parent(&mut store, &child.id, Some(&p.id)).unwrap();
    assert_eq!(set.parent_id.as_deref(), Some(p.id.as_str()));
    let cleared = parent(&mut store, &child.id, None).unwrap();
    assert_eq!(cleared.parent_id, None);
    assert_eq!(cleared.version, child.version + 2);

    let changes: Vec<FieldChange> = store.history(&child.id).unwrap()[1..]
        .iter()
        .flat_map(|h| h.changes.clone())
        .collect();
    assert_eq!(
        changes,
        vec![
            FieldChange {
                field: "parent".into(),
                from: json!(null),
                to: json!("T-1"),
            },
            FieldChange {
                field: "parent".into(),
                from: json!("T-1"),
                to: json!(null),
            },
        ]
    );
}

#[test]
fn parents_are_one_level_deep() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let top = add(&mut store, "top");
    let mid = add(&mut store, "mid");
    let leaf = add(&mut store, "leaf");
    parent(&mut store, &mid.id, Some(&top.id)).unwrap();

    // A child cannot become a parent.
    let err = parent(&mut store, &leaf.id, Some(&mid.id)).unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    // A parent cannot get a parent.
    let err = parent(&mut store, &top.id, Some(&leaf.id)).unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    // Nor can a task parent itself.
    let err = parent(&mut store, &leaf.id, Some(&leaf.id)).unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    assert_eq!(
        parent(&mut store, &leaf.id, Some("missing")).unwrap_err(),
        TaskError::NotFound {
            id: "missing".into()
        }
    );
    assert_eq!(store.get(&leaf.id).unwrap().parent_id, None);
}

#[test]
fn deleting_a_parent_updates_children_with_history() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let p = add(&mut store, "parent");
    let child = add(&mut store, "child");
    let child = parent(&mut store, &child.id, Some(&p.id)).unwrap();

    let affected = store.delete(&session("s-3"), &p.id, p.version).unwrap();
    assert_eq!(affected, vec![child.id.clone()]);

    let after = store.get(&child.id).unwrap();
    assert_eq!(after.parent_id, None);
    assert_eq!(after.version, child.version + 1);
    let last = store.history(&child.id).unwrap().pop().unwrap();
    assert_eq!(last.actor, session("s-3"));
    assert_eq!(
        last.changes,
        vec![FieldChange {
            field: "parent".into(),
            from: json!("T-1"),
            to: json!(null),
        }]
    );
}

#[test]
fn deleting_a_blocker_unblocks_dependents_with_history() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let a = add(&mut store, "a");
    let b = add(&mut store, "b");
    let a = block(&mut store, &a.id, &b.id).unwrap();

    let affected = store.delete(&Actor::User, &b.id, b.version).unwrap();
    assert_eq!(affected, vec![a.id.clone()]);

    let after = store.get(&a.id).unwrap();
    assert!(after.blocked_by.is_empty());
    assert!(!after.blocked);
    assert_eq!(after.version, a.version + 1);
    let last = store.history(&a.id).unwrap().pop().unwrap();
    assert_eq!(
        last.changes,
        vec![FieldChange {
            field: "blocker".into(),
            from: json!("T-2"),
            to: json!(null),
        }]
    );
}

#[test]
fn claim_takes_a_ready_task_for_the_session() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "work");

    let claimed = store.claim("s-1", &task.id, &all_live).unwrap();
    let claim = claimed.claim.clone().expect("claim set");
    assert_eq!(claim.session_id, "s-1");
    assert!(!claim.stale);
    assert_eq!(
        claimed.assignee,
        Assignee::Session {
            session_id: "s-1".into()
        }
    );
    assert_eq!(claimed.version, task.version + 1);

    let last = store.history(&task.id).unwrap().pop().unwrap();
    assert_eq!(last.action, HistoryAction::Claimed);
    assert_eq!(last.actor, session("s-1"));

    // Claiming again from the same session is a no-op.
    assert_eq!(store.claim("s-1", &task.id, &all_live).unwrap(), claimed);
}

#[test]
fn claim_by_another_live_session_is_rejected() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "work");
    store.claim("s-1", &task.id, &all_live).unwrap();

    let err = store.claim("s-2", &task.id, &all_live).unwrap_err();
    assert_eq!(
        err,
        TaskError::AlreadyClaimed {
            id: task.id.clone(),
            session_id: "s-1".into(),
        }
    );
}

#[test]
fn claim_requires_a_ready_task() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let a = add(&mut store, "a");
    let b = add(&mut store, "b");
    block(&mut store, &a.id, &b.id).unwrap();
    let err = store.claim("s-1", &a.id, &all_live).unwrap_err();
    assert_eq!(err.code(), "not_ready");

    let done = add_with(&mut store, "done", 0, TaskStatus::Done);
    assert_eq!(
        store.claim("s-1", &done.id, &all_live).unwrap_err().code(),
        "not_ready"
    );
    assert!(store.get(&a.id).unwrap().claim.is_none());
}

#[test]
fn stale_claim_can_be_taken_over() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "work");
    store.claim("gone", &task.id, &all_live).unwrap();

    let live_only_new = |id: &str| id != "gone";
    let taken = store.claim("s-2", &task.id, &live_only_new).unwrap();
    assert_eq!(taken.claim.unwrap().session_id, "s-2");

    let last = store.history(&task.id).unwrap().pop().unwrap();
    assert_eq!(last.action, HistoryAction::Claimed);
    assert!(last
        .changes
        .iter()
        .any(|c| c.field == "claim" && c.from == json!({ "sessionId": "gone" })));
}

#[test]
fn concurrent_claims_on_one_file_let_exactly_one_win() {
    let dir = std::env::temp_dir().join(format!("grok-app-tasks-claim-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("tasks.sqlite");
    let ids: Vec<String> = {
        let mut store = TaskStore::open(&path).unwrap();
        (0..8)
            .map(|i| add(&mut store, &format!("t{i}")).id)
            .collect()
    };

    for id in ids {
        let claimants = 4;
        let barrier = Arc::new(Barrier::new(claimants));
        let handles: Vec<_> = (0..claimants)
            .map(|n| {
                let path = path.clone();
                let barrier = barrier.clone();
                let id = id.clone();
                std::thread::spawn(move || {
                    let mut store = TaskStore::open(&path).unwrap();
                    barrier.wait();
                    store.claim(&format!("s-{n}"), &id, &all_live)
                })
            })
            .collect();
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let winners = results.iter().filter(|r| r.is_ok()).count();
        assert_eq!(winners, 1, "{results:?}");
        for err in results.iter().filter_map(|r| r.as_ref().err()) {
            assert_eq!(err.code(), "already_claimed");
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn release_clears_claim_and_session_assignee() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "work");
    store.claim("s-1", &task.id, &all_live).unwrap();

    let err = store.release(&session("s-2"), &task.id).unwrap_err();
    assert_eq!(err.code(), "already_claimed");

    let released = store.release(&session("s-1"), &task.id).unwrap();
    assert!(released.claim.is_none());
    assert_eq!(released.assignee, Assignee::None);
    let last = store.history(&task.id).unwrap().pop().unwrap();
    assert_eq!(last.action, HistoryAction::Released);

    // Nothing to release: no write.
    let again = store.release(&Actor::User, &task.id).unwrap();
    assert_eq!(again, released);
}

#[test]
fn user_can_release_any_claim() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "work");
    store.claim("s-1", &task.id, &all_live).unwrap();
    let released = store.release(&Actor::User, &task.id).unwrap();
    assert!(released.claim.is_none());
    assert_eq!(
        store.history(&task.id).unwrap().pop().unwrap().actor,
        Actor::User
    );
}

#[test]
fn assigning_away_from_the_claimant_drops_the_claim() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "work");
    let claimed = store.claim("s-1", &task.id, &all_live).unwrap();
    let mine = store
        .update(
            &Actor::User,
            &task.id,
            claimed.version,
            TaskPatch {
                assignee: Some(Assignee::Human),
                ..TaskPatch::default()
            },
        )
        .unwrap();
    assert_eq!(mine.assignee, Assignee::Human);
    assert!(mine.claim.is_none());
}

#[test]
fn next_orders_by_priority_then_age_and_skips_unready() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let none_old = add_with(&mut store, "none-old", 0, TaskStatus::Todo);
    let low = add_with(&mut store, "low", 4, TaskStatus::Todo);
    let high_old = add_with(&mut store, "high-old", 2, TaskStatus::Todo);
    let high_new = add_with(&mut store, "high-new", 2, TaskStatus::Todo);
    let urgent_blocked = add_with(&mut store, "urgent-blocked", 1, TaskStatus::Todo);
    let urgent_done = add_with(&mut store, "urgent-done", 1, TaskStatus::Done);
    block(&mut store, &urgent_blocked.id, &low.id).unwrap();

    let order = |store: &mut TaskStore| store.next(&all_live).unwrap().map(|t| t.title);
    assert_eq!(order(&mut store).as_deref(), Some("high-old"));

    store.claim("s-1", &high_old.id, &all_live).unwrap();
    assert_eq!(order(&mut store).as_deref(), Some("high-new"));
    store.claim("s-1", &high_new.id, &all_live).unwrap();
    assert_eq!(order(&mut store).as_deref(), Some("low"));
    store.claim("s-1", &low.id, &all_live).unwrap();
    assert_eq!(order(&mut store).as_deref(), Some("none-old"));
    store.claim("s-1", &none_old.id, &all_live).unwrap();
    assert_eq!(order(&mut store), None);

    // Claims of a dead session are up for grabs again, best first.
    assert_eq!(
        store.next(&none_live).unwrap().map(|t| t.title).as_deref(),
        Some("high-old")
    );
    assert!(urgent_done.claim.is_none());
}

#[test]
fn stale_flag_follows_session_liveness() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "work");
    store.claim("s-1", &task.id, &all_live).unwrap();

    let mut tasks = store.list().unwrap();
    annotate_stale(&mut tasks, &none_live);
    assert!(tasks[0].claim.as_ref().unwrap().stale);
    annotate_stale(&mut tasks, &all_live);
    assert!(!tasks[0].claim.as_ref().unwrap().stale);
}

#[test]
fn task_serializes_relations_and_claim_camel_case() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let a = add(&mut store, "a");
    let b = add(&mut store, "b");
    block(&mut store, &a.id, &b.id).unwrap();
    let claimed_b = store.claim("s-1", &b.id, &all_live).unwrap();

    let a_json = serde_json::to_value(store.get(&a.id).unwrap()).unwrap();
    assert_eq!(a_json["blockedBy"], json!([b.id]));
    assert_eq!(a_json["blocked"], json!(true));
    assert_eq!(a_json["parentId"], json!(null));
    assert_eq!(a_json["claim"], json!(null));

    let b_json = serde_json::to_value(&claimed_b).unwrap();
    assert_eq!(b_json["claim"]["sessionId"], json!("s-1"));
    assert_eq!(b_json["claim"]["stale"], json!(false));
    assert!(b_json["claim"]["claimedAt"].is_string());
}

#[test]
fn new_error_codes_serialize_snake_case() {
    let err = TaskError::AlreadyClaimed {
        id: "x".into(),
        session_id: "s".into(),
    };
    assert_eq!(err.code(), "already_claimed");
    assert_eq!(
        serde_json::to_value(&err).unwrap(),
        json!({ "code": "already_claimed", "id": "x", "sessionId": "s" })
    );
    let err = TaskError::NotReady {
        id: "x".into(),
        message: "blocked".into(),
    };
    assert_eq!(err.code(), "not_ready");
}
