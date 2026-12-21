//! The pre-claim rule, claim options and the task-session claim record.

use super::agent::*;
use super::store::{ClaimRequest, NewTaskWorktree, TaskStore};
use super::types::*;

const ME: &str = "session-me";
const OTHER: &str = "session-other";
const NEW: &str = "session-new";

fn all_live(_: &str) -> bool {
    true
}

fn add(store: &mut TaskStore, title: &str) -> AgentTaskRow {
    store
        .agent_create(
            ME,
            AgentNewTask {
                title: title.into(),
                ..AgentNewTask::default()
            },
            &all_live,
        )
        .unwrap()
        .value
}

fn version_of(store: &TaskStore, key: &str) -> i64 {
    store.agent_get(ME, key, &all_live).unwrap().row.version
}

fn set_status(store: &mut TaskStore, session: &str, key: &str, status: TaskStatus) {
    let v = version_of(store, key);
    store
        .agent_update(
            session,
            key,
            AgentUpdate {
                version: v,
                patch: AgentPatch {
                    status: Some(status),
                    ..AgentPatch::default()
                },
                ..AgentUpdate::default()
            },
            &all_live,
        )
        .unwrap();
}

fn block(store: &mut TaskStore, key: &str, blocker: &str) {
    let v = version_of(store, key);
    store
        .agent_update(
            ME,
            key,
            AgentUpdate {
                version: v,
                patch: AgentPatch {
                    add_blockers: vec![blocker.into()],
                    ..AgentPatch::default()
                },
                ..AgentUpdate::default()
            },
            &all_live,
        )
        .unwrap();
}

/// T-1 claimed by `owner` and moved to `blocker_status`; T-2 waits on T-1.
fn chain(store: &mut TaskStore, owner: &str, blocker_status: TaskStatus) -> (String, String) {
    let blocker = add(store, "Build the API");
    let dependent = add(store, "Use the API");
    store.agent_claim(owner, &blocker.key, &all_live).unwrap();
    block(store, &dependent.key, &blocker.key);
    set_status(store, owner, &blocker.key, blocker_status);
    (blocker.id, dependent.id)
}

fn start_request<'a>(
    actor: &'a Actor,
    preclaim_by: Option<&'a str>,
    worktree: Option<&'a NewTaskWorktree>,
) -> ClaimRequest<'a> {
    ClaimRequest {
        claimant: NEW,
        actor,
        preclaim_by,
        worktree,
    }
}

fn worktree() -> NewTaskWorktree {
    NewTaskWorktree {
        worktree_path: "/repo-t-2-use-the-api".into(),
        branch: "t-2-use-the-api".into(),
        base_branch: "main".into(),
        owned: true,
        start: None,
    }
}

#[test]
fn finishing_agent_preclaims_the_task_its_in_review_work_unblocks() {
    let mut store = TaskStore::open_in_memory().unwrap();
    chain(&mut store, ME, TaskStatus::InReview);

    let row = store.agent_claim(ME, "T-2", &all_live).unwrap().value;

    assert_eq!(row.claim.unwrap().session_id, ME);
    assert!(row.blocked, "the blocker is still unfinished");
}

#[test]
fn preclaim_needs_the_blocker_in_review() {
    let mut store = TaskStore::open_in_memory().unwrap();
    chain(&mut store, ME, TaskStatus::InProgress);

    let err = store.agent_claim(ME, "T-2", &all_live).unwrap_err();

    assert_eq!(err.code(), "not_ready");
}

#[test]
fn preclaim_needs_the_blocker_claimed_by_the_caller() {
    let mut store = TaskStore::open_in_memory().unwrap();
    chain(&mut store, OTHER, TaskStatus::InReview);

    let err = store.agent_claim(ME, "T-2", &all_live).unwrap_err();

    assert_eq!(err.code(), "not_ready");
}

#[test]
fn preclaim_needs_every_unfinished_blocker_to_qualify() {
    let mut store = TaskStore::open_in_memory().unwrap();
    chain(&mut store, ME, TaskStatus::InReview);
    let other = add(&mut store, "Someone else's piece");
    store.agent_claim(OTHER, &other.key, &all_live).unwrap();
    set_status(&mut store, OTHER, &other.key, TaskStatus::InReview);
    block(&mut store, "T-2", &other.key);

    assert_eq!(
        store.agent_claim(ME, "T-2", &all_live).unwrap_err().code(),
        "not_ready"
    );

    set_status(&mut store, OTHER, &other.key, TaskStatus::Canceled);
    assert!(store.agent_claim(ME, "T-2", &all_live).is_ok());
}

#[test]
fn preclaim_needs_a_blocker_with_a_task_worktree_to_be_landed() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let blocker = add(&mut store, "Build the API");
    let dependent = add(&mut store, "Use the API");
    let wt = NewTaskWorktree {
        worktree_path: "/repo-t-1-build-the-api".into(),
        branch: "t-1-build-the-api".into(),
        base_branch: "main".into(),
        owned: true,
        start: None,
    };
    let request = ClaimRequest {
        claimant: ME,
        actor: &Actor::User,
        preclaim_by: None,
        worktree: Some(&wt),
    };
    store.claim_with(request, &blocker.id, &all_live).unwrap();
    block(&mut store, &dependent.key, &blocker.key);
    set_status(&mut store, ME, &blocker.key, TaskStatus::InReview);

    assert_eq!(
        store.agent_claim(ME, "T-2", &all_live).unwrap_err().code(),
        "not_ready",
        "an unlanded task branch does not release its dependents"
    );

    let recorded = store.task_worktree(&blocker.id).unwrap().unwrap();
    let me = Actor::Session {
        session_id: ME.into(),
    };
    store
        .mark_landed(&me, &blocker.id, "abc123", &recorded, &[])
        .unwrap();
    let row = store.agent_claim(ME, "T-2", &all_live).unwrap().value;
    assert_eq!(row.claim.unwrap().session_id, ME);
}

#[test]
fn user_claims_never_preclaim() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let (_, dependent) = chain(&mut store, ME, TaskStatus::InReview);

    let err = store
        .claim_with(
            start_request(&Actor::User, None, None),
            &dependent,
            &all_live,
        )
        .unwrap_err();

    assert_eq!(err.code(), "not_ready");
}

#[test]
fn session_started_for_a_newly_ready_task_lets_the_done_gate_pass() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let (blocker, dependent) = chain(&mut store, ME, TaskStatus::InReview);
    let me = Actor::Session {
        session_id: ME.into(),
    };

    let wt = worktree();
    let claimed = store
        .claim_with(
            start_request(&me, Some(ME), Some(&wt)),
            &dependent,
            &all_live,
        )
        .unwrap();
    assert_eq!(claimed.claim.unwrap().session_id, NEW);

    let v = version_of(&store, "T-1");
    let done = store
        .agent_update(
            ME,
            "T-1",
            AgentUpdate {
                version: v,
                patch: AgentPatch {
                    status: Some(TaskStatus::Done),
                    ..AgentPatch::default()
                },
                review: Some("passed".into()),
                started: Some(vec!["T-2".into()]),
            },
            &all_live,
        )
        .unwrap()
        .value;
    assert_eq!(done.task.id, blocker);
    assert_eq!(done.task.status, TaskStatus::Done);
    assert_eq!(done.newly_ready[0].key, "T-2");
}

#[test]
fn start_claim_records_actor_branch_and_worktree() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Add login");
    let wt = worktree();

    store
        .claim_with(
            start_request(&Actor::User, None, Some(&wt)),
            &task.id,
            &all_live,
        )
        .unwrap();

    let last = store.history(&task.id).unwrap().pop().unwrap();
    assert_eq!(last.action, HistoryAction::Claimed);
    assert_eq!(last.actor, Actor::User);
    let branch = last.changes.iter().find(|c| c.field == "branch").unwrap();
    assert_eq!(
        branch.to,
        serde_json::json!({ "branch": "t-2-use-the-api", "base": "main" })
    );
    let recorded = store.task_worktree(&task.id).unwrap().unwrap();
    assert_eq!(recorded.session_id, NEW);
    assert_eq!(recorded.worktree_path, wt.worktree_path);
    assert_eq!(recorded.branch, wt.branch);
    assert_eq!(recorded.base_branch, "main");
}

#[test]
fn check_claim_reports_refusals_without_writing() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Taken");
    store.agent_claim(OTHER, &task.key, &all_live).unwrap();
    let before = version_of(&store, "T-1");

    let err = store
        .check_claim(NEW, None, &task.id, &all_live)
        .unwrap_err();
    assert_eq!(err.code(), "already_claimed");
    let other_dead = |s: &str| s != OTHER;
    assert!(store.check_claim(NEW, None, &task.id, &other_dead).is_ok());
    assert_eq!(version_of(&store, "T-1"), before);
}

#[test]
fn release_start_undoes_only_its_own_claim() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Rolled back");
    let wt = worktree();
    store
        .claim_with(
            start_request(&Actor::User, None, Some(&wt)),
            &task.id,
            &all_live,
        )
        .unwrap();

    let untouched = store.release_start(&Actor::User, &task.id, OTHER).unwrap();
    assert_eq!(untouched.claim.as_ref().unwrap().session_id, NEW);

    let released = store.release_start(&Actor::User, &task.id, NEW).unwrap();
    assert!(released.claim.is_none());
    assert_eq!(released.assignee, Assignee::None);
    assert!(store.task_worktree(&task.id).unwrap().is_none());
}

#[test]
fn stale_takeover_keeps_the_recorded_worktree_until_a_new_one_replaces_it() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Add login");
    let old = worktree();
    store
        .claim_with(
            ClaimRequest {
                claimant: OTHER,
                actor: &Actor::User,
                preclaim_by: None,
                worktree: Some(&old),
            },
            &task.id,
            &all_live,
        )
        .unwrap();
    let other_dead = |s: &str| s != OTHER;

    let taken = store
        .claim_with(
            start_request(&Actor::User, None, None),
            &task.id,
            &other_dead,
        )
        .unwrap();
    assert_eq!(taken.claim.unwrap().session_id, NEW);
    let kept = store.task_worktree(&task.id).unwrap().unwrap();
    assert_eq!(
        (
            kept.session_id.as_str(),
            kept.worktree_path.as_str(),
            kept.owned
        ),
        (OTHER, old.worktree_path.as_str(), true),
        "the dead session's worktree is still recorded for its cleanup"
    );

    let new_dead = |s: &str| s != NEW && s != OTHER;
    let fresh = NewTaskWorktree {
        worktree_path: "/repo-t-1-add-login-2".into(),
        branch: "t-1-add-login-2".into(),
        base_branch: "main".into(),
        owned: true,
        start: None,
    };
    store
        .claim_with(
            ClaimRequest {
                claimant: ME,
                actor: &Actor::User,
                preclaim_by: None,
                worktree: Some(&fresh),
            },
            &task.id,
            &new_dead,
        )
        .unwrap();
    let replaced = store.task_worktree(&task.id).unwrap().unwrap();
    assert_eq!(replaced.session_id, ME);
    assert_eq!(replaced.branch, "t-1-add-login-2");
    let last = store.history(&task.id).unwrap().pop().unwrap();
    let branch = last.changes.iter().find(|c| c.field == "branch").unwrap();
    assert_eq!(
        branch.from,
        serde_json::json!({ "branch": old.branch, "base": "main", "sessionId": OTHER }),
        "history names the worktree that was replaced"
    );
}

#[test]
fn an_earlier_claimants_worktree_does_not_hold_back_preclaim() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let blocker = add(&mut store, "Build the API");
    let dependent = add(&mut store, "Use the API");
    store
        .claim_with(
            ClaimRequest {
                claimant: OTHER,
                actor: &Actor::User,
                preclaim_by: None,
                worktree: Some(&worktree()),
            },
            &blocker.id,
            &all_live,
        )
        .unwrap();
    let other_dead = |s: &str| s != OTHER;
    store.agent_claim(ME, &blocker.key, &other_dead).unwrap();
    block(&mut store, &dependent.key, &blocker.key);
    set_status(&mut store, ME, &blocker.key, TaskStatus::InReview);

    let row = store.agent_claim(ME, "T-2", &other_dead).unwrap().value;
    assert_eq!(row.claim.unwrap().session_id, ME);
}
