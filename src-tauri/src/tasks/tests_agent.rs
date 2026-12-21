//! Agent operations: key/id addressing, compact rows and the Done gate.

use serde_json::json;

use super::agent::*;
use super::store::TaskStore;
use super::types::*;

const ME: &str = "session-me";
const OTHER: &str = "session-other";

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

fn status_patch(version: i64, status: TaskStatus) -> AgentUpdate {
    AgentUpdate {
        version,
        patch: AgentPatch {
            status: Some(status),
            ..AgentPatch::default()
        },
        ..AgentUpdate::default()
    }
}

fn done(version: i64, review: Option<&str>, started: Option<Vec<&str>>) -> AgentUpdate {
    AgentUpdate {
        review: review.map(str::to_string),
        started: started.map(|s| s.into_iter().map(str::to_string).collect()),
        ..status_patch(version, TaskStatus::Done)
    }
}

fn version_of(store: &TaskStore, key: &str) -> i64 {
    store.agent_get(ME, key, &all_live).unwrap().row.version
}

/// T-1 (claimed by me, in review) blocks T-2. When `dependent_claim` is set,
/// that session claims T-2 first (a claim made while T-2 was still ready).
fn chain(store: &mut TaskStore, dependent_claim: Option<&str>) {
    let blocker = add(store, "Build the API");
    let dependent = add(store, "Use the API");
    store.agent_claim(ME, &blocker.key, &all_live).unwrap();
    if let Some(session) = dependent_claim {
        store
            .agent_claim(session, &dependent.key, &all_live)
            .unwrap();
    }
    let v = version_of(store, "T-2");
    store
        .agent_update(
            ME,
            "T-2",
            AgentUpdate {
                version: v,
                patch: AgentPatch {
                    add_blockers: vec!["T-1".into()],
                    ..AgentPatch::default()
                },
                ..AgentUpdate::default()
            },
            &all_live,
        )
        .unwrap();
    let v = version_of(store, "T-1");
    store
        .agent_update(ME, "T-1", status_patch(v, TaskStatus::InReview), &all_live)
        .unwrap();
}

#[test]
fn newly_ready_unclaimed_task_rejects_done_and_leaves_task_unchanged() {
    let mut store = TaskStore::open_in_memory().unwrap();
    chain(&mut store, None);
    let before = store.agent_get(ME, "T-1", &all_live).unwrap();
    let history_rows = store.history(&before.row.id).unwrap().len();

    let err = store
        .agent_update(
            ME,
            "T-1",
            done(before.row.version, Some("passed"), Some(vec![])),
            &all_live,
        )
        .unwrap_err();

    assert_eq!(
        err,
        TaskError::ReadyUnclaimed {
            id: before.row.id.clone(),
            key: "T-1".into(),
            keys: vec!["T-2".into()],
        }
    );
    let after = store.agent_get(ME, "T-1", &all_live).unwrap();
    assert_eq!(after.row.status, TaskStatus::InReview);
    assert_eq!(after.row.version, before.row.version);
    assert_eq!(store.history(&before.row.id).unwrap().len(), history_rows);
}

#[test]
fn done_passes_when_every_newly_ready_task_is_claimed_by_a_live_session() {
    let mut store = TaskStore::open_in_memory().unwrap();
    chain(&mut store, Some(OTHER));
    let v = version_of(&store, "T-1");

    let write = store
        .agent_update(
            ME,
            "t-1",
            done(v, Some("passed"), Some(vec!["T-2"])),
            &all_live,
        )
        .unwrap();

    let result = write.value;
    assert_eq!(result.task.status, TaskStatus::Done);
    assert_eq!(write.changed, vec![result.task.id.clone()]);
    assert_eq!(result.newly_ready.len(), 1);
    let ready = &result.newly_ready[0];
    assert_eq!(ready.key, "T-2");
    assert!(!ready.blocked);
    assert_eq!(
        ready.claim,
        Some(AgentClaim {
            session_id: OTHER.into(),
            mine: false,
            stale: false,
        })
    );
    let last = store.history(&result.task.id).unwrap().pop().unwrap();
    assert_eq!(
        last.actor,
        Actor::Session {
            session_id: ME.into()
        }
    );
    let fields: Vec<(&str, &serde_json::Value)> = last
        .changes
        .iter()
        .map(|c| (c.field.as_str(), &c.to))
        .collect();
    assert!(fields.contains(&("status", &json!("done"))));
    assert!(fields.contains(&("review", &json!("passed"))));
    assert!(fields.contains(&("started", &json!(["T-2"]))));
}

#[test]
fn done_rejects_newly_ready_task_whose_claim_is_stale() {
    let mut store = TaskStore::open_in_memory().unwrap();
    chain(&mut store, Some(OTHER));
    let v = version_of(&store, "T-1");
    let other_dead = |s: &str| s != OTHER;

    let err = store
        .agent_update(
            ME,
            "T-1",
            done(v, Some("passed"), Some(vec!["T-2"])),
            &other_dead,
        )
        .unwrap_err();

    assert_eq!(err.code(), "ready_unclaimed");
    assert!(matches!(err, TaskError::ReadyUnclaimed { keys, .. } if keys == vec!["T-2"]));
}

#[test]
fn done_with_nothing_newly_ready_and_empty_started_passes() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Lone task");
    store.agent_claim(ME, &task.key, &all_live).unwrap();
    let v = version_of(&store, "T-1");

    let result = store
        .agent_update(ME, "T-1", done(v, Some("passed"), Some(vec![])), &all_live)
        .unwrap()
        .value;

    assert_eq!(result.task.status, TaskStatus::Done);
    assert!(result.newly_ready.is_empty());
    let last = store.history(&task.id).unwrap().pop().unwrap();
    assert!(last
        .changes
        .iter()
        .any(|c| c.field == "started" && c.to == json!([])));
}

/// A session that still holds its claim on a finished task must not move it
/// back to review (seen live: a Done was reverted to In review by the session).
#[test]
fn agent_cannot_reopen_a_done_task() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Finished work");
    store.agent_claim(ME, &task.key, &all_live).unwrap();
    let v = version_of(&store, "T-1");
    store
        .agent_update(ME, "T-1", done(v, Some("passed"), Some(vec![])), &all_live)
        .unwrap();
    let v = version_of(&store, "T-1");

    for status in [TaskStatus::InReview, TaskStatus::InProgress, TaskStatus::Todo] {
        let err = store
            .agent_update(ME, "T-1", status_patch(v, status), &all_live)
            .unwrap_err();
        assert!(
            matches!(err, TaskError::NotReady { ref message, .. } if message.contains("only the user can reopen it")),
            "unexpected error: {err:?}"
        );
    }

    let after = store.agent_get(ME, "T-1", &all_live).unwrap().row;
    assert_eq!(after.status, TaskStatus::Done);
    assert_eq!(after.version, v);
}

#[test]
fn done_without_passed_review_is_review_required() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Needs review");
    for review in [None, Some("failed")] {
        let err = store
            .agent_update(
                ME,
                "T-1",
                done(task.version, review, Some(vec![])),
                &all_live,
            )
            .unwrap_err();
        assert_eq!(
            err,
            TaskError::ReviewRequired {
                id: task.id.clone(),
                key: "T-1".into()
            }
        );
    }
    assert_eq!(version_of(&store, "T-1"), task.version);
}

#[test]
fn done_without_started_is_invalid_input() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Forgot started");
    let err = store
        .agent_update(
            ME,
            "T-1",
            done(task.version, Some("passed"), None),
            &all_live,
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
}

#[test]
fn review_or_started_without_done_is_invalid_input() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Not finishing");
    let update = AgentUpdate {
        review: Some("passed".into()),
        ..status_patch(task.version, TaskStatus::InReview)
    };
    let err = store
        .agent_update(ME, "T-1", update, &all_live)
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
}

#[test]
fn dependents_still_blocked_elsewhere_or_human_assigned_do_not_count() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let finishing = add(&mut store, "Finishing");
    let other_blocker = add(&mut store, "Still open");
    let blocked_twice = store
        .agent_create(
            ME,
            AgentNewTask {
                title: "Waits on both".into(),
                blocked_by: vec![finishing.key.clone(), other_blocker.key.clone()],
                ..AgentNewTask::default()
            },
            &all_live,
        )
        .unwrap()
        .value;
    let human = add(&mut store, "Human's");
    store
        .update(
            &Actor::User,
            &human.id,
            human.version,
            TaskPatch {
                assignee: Some(Assignee::Human),
                ..TaskPatch::default()
            },
        )
        .unwrap();
    let v = version_of(&store, &human.key);
    store
        .agent_update(
            ME,
            &human.key,
            AgentUpdate {
                version: v,
                patch: AgentPatch {
                    add_blockers: vec![finishing.key.clone()],
                    ..AgentPatch::default()
                },
                ..AgentUpdate::default()
            },
            &all_live,
        )
        .unwrap();
    assert!(store
        .agent_get(ME, &finishing.key, &all_live)
        .unwrap()
        .unblocks_on_done
        .is_empty());

    let v = version_of(&store, &finishing.key);
    let result = store
        .agent_update(
            ME,
            &finishing.key,
            done(v, Some("passed"), Some(vec![])),
            &all_live,
        )
        .unwrap()
        .value;

    assert_eq!(result.task.status, TaskStatus::Done);
    assert!(result.newly_ready.is_empty());
    assert!(
        store
            .agent_get(ME, &blocked_twice.key, &all_live)
            .unwrap()
            .row
            .blocked
    );
}

#[test]
fn human_assigned_task_keeps_its_assignee_and_cannot_be_claimed_by_agents() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Human's");
    store
        .update(
            &Actor::User,
            &task.id,
            task.version,
            TaskPatch {
                assignee: Some(Assignee::Human),
                ..TaskPatch::default()
            },
        )
        .unwrap();
    for assignee in [AgentAssignee::Me, AgentAssignee::None] {
        let v = version_of(&store, &task.key);
        let err = store
            .agent_update(
                ME,
                &task.key,
                AgentUpdate {
                    version: v,
                    patch: AgentPatch {
                        title: Some("Renamed too".into()),
                        assignee: Some(assignee),
                        ..AgentPatch::default()
                    },
                    ..AgentUpdate::default()
                },
                &all_live,
            )
            .unwrap_err();
        assert_eq!(err.code(), "not_ready");
        let row = store.agent_get(ME, &task.key, &all_live).unwrap().row;
        assert_eq!(row.assignee, "human");
        assert_eq!(row.title, "Human's");
        assert_eq!(row.version, v);
    }
    assert_eq!(
        store
            .agent_claim(ME, &task.key, &all_live)
            .unwrap_err()
            .code(),
        "not_ready"
    );

    // Other fields stay editable, as for any task.
    let v = version_of(&store, &task.key);
    let row = store
        .agent_update(
            ME,
            &task.key,
            status_patch(v, TaskStatus::InProgress),
            &all_live,
        )
        .unwrap()
        .value
        .task;
    assert_eq!(row.status, TaskStatus::InProgress);
    assert_eq!(row.assignee, "human");
}

#[test]
fn done_on_a_task_claimed_by_another_live_session_is_refused() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Theirs");
    store.agent_claim(OTHER, &task.key, &all_live).unwrap();
    let v = version_of(&store, "T-1");
    let err = store
        .agent_update(ME, "T-1", done(v, Some("passed"), Some(vec![])), &all_live)
        .unwrap_err();
    assert_eq!(err.code(), "already_claimed");
}

#[test]
fn create_takes_parent_and_blockers_by_key_and_refuses_done() {
    let mut store = TaskStore::open_in_memory().unwrap();
    add(&mut store, "Parent");
    let blocker = add(&mut store, "Blocker");
    let child = store
        .agent_create(
            ME,
            AgentNewTask {
                title: "Child".into(),
                parent: Some("T-1".into()),
                blocked_by: vec![blocker.id.clone()],
                ..AgentNewTask::default()
            },
            &all_live,
        )
        .unwrap()
        .value;
    assert_eq!(child.key, "T-3");
    assert_eq!(child.parent.as_deref(), Some("T-1"));
    assert_eq!(child.blocked_by, vec!["T-2".to_string()]);
    assert!(child.blocked);

    let err = store
        .agent_create(
            ME,
            AgentNewTask {
                title: "Skip the gate".into(),
                status: Some(TaskStatus::Done),
                ..AgentNewTask::default()
            },
            &all_live,
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
}

#[test]
fn patch_sets_relations_assignee_and_clears_parent() {
    let mut store = TaskStore::open_in_memory().unwrap();
    add(&mut store, "Parent");
    let blocker = add(&mut store, "Blocker");
    let task = add(&mut store, "Task");
    let row = store
        .agent_update(
            ME,
            &task.key,
            AgentUpdate {
                version: task.version,
                patch: AgentPatch {
                    title: Some("Task, renamed".into()),
                    assignee: Some(AgentAssignee::Me),
                    parent: Some(Some("T-1".into())),
                    add_blockers: vec![blocker.key.clone()],
                    ..AgentPatch::default()
                },
                ..AgentUpdate::default()
            },
            &all_live,
        )
        .unwrap()
        .value
        .task;
    assert_eq!(row.title, "Task, renamed");
    assert_eq!(row.assignee, "me");
    assert_eq!(row.parent.as_deref(), Some("T-1"));
    assert_eq!(row.blocked_by, vec!["T-2".to_string()]);

    let patch: AgentPatch =
        serde_json::from_value(json!({ "parent": null, "removeBlockers": ["T-2"] })).unwrap();
    let row = store
        .agent_update(
            ME,
            &task.key,
            AgentUpdate {
                version: row.version,
                patch,
                ..AgentUpdate::default()
            },
            &all_live,
        )
        .unwrap()
        .value
        .task;
    assert_eq!(row.parent, None);
    assert!(row.blocked_by.is_empty());
}

#[test]
fn stale_version_and_unknown_key_are_typed() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Task");
    let err = store
        .agent_update(
            ME,
            "T-1",
            status_patch(task.version + 1, TaskStatus::InProgress),
            &all_live,
        )
        .unwrap_err();
    assert_eq!(err.code(), "version_conflict");
    let err = store.agent_get(ME, "T-99", &all_live).unwrap_err();
    assert_eq!(err.code(), "not_found");
}

#[test]
fn claim_release_and_next_use_keys_and_mark_my_claim() {
    let mut store = TaskStore::open_in_memory().unwrap();
    add(&mut store, "First");
    let next = store.agent_next(ME, &all_live).unwrap().unwrap();
    assert_eq!(next.key, "T-1");

    let claimed = store.agent_claim(ME, "T-1", &all_live).unwrap();
    assert_eq!(claimed.changed.len(), 1);
    assert!(claimed.value.claim.as_ref().unwrap().mine);
    assert!(store
        .agent_claim(ME, "T-1", &all_live)
        .unwrap()
        .changed
        .is_empty());
    assert_eq!(
        store
            .agent_claim(OTHER, "T-1", &all_live)
            .unwrap_err()
            .code(),
        "already_claimed"
    );
    assert_eq!(
        store
            .agent_release(OTHER, "T-1", &all_live)
            .unwrap_err()
            .code(),
        "already_claimed"
    );
    assert!(store.agent_next(ME, &all_live).unwrap().is_none());

    let released = store.agent_release(ME, "T-1", &all_live).unwrap();
    assert_eq!(released.value.claim, None);
    assert_eq!(released.value.assignee, "none");
}

#[test]
fn list_filters_by_status_and_readiness() {
    let mut store = TaskStore::open_in_memory().unwrap();
    add(&mut store, "Open");
    store
        .agent_create(
            ME,
            AgentNewTask {
                title: "Blocked".into(),
                blocked_by: vec!["T-1".into()],
                ..AgentNewTask::default()
            },
            &all_live,
        )
        .unwrap();
    store
        .agent_create(
            ME,
            AgentNewTask {
                title: "Later".into(),
                status: Some(TaskStatus::Backlog),
                ..AgentNewTask::default()
            },
            &all_live,
        )
        .unwrap();

    let keys = |filter: AgentListFilter| -> Vec<String> {
        store
            .agent_list(ME, &filter, &all_live)
            .unwrap()
            .into_iter()
            .map(|r| r.key)
            .collect()
    };
    assert_eq!(keys(AgentListFilter::default()), ["T-1", "T-2", "T-3"]);
    assert_eq!(
        keys(AgentListFilter {
            ready_only: true,
            ..AgentListFilter::default()
        }),
        ["T-1", "T-3"]
    );
    assert_eq!(
        keys(AgentListFilter {
            statuses: vec![TaskStatus::Backlog],
            ready_only: false,
        }),
        ["T-3"]
    );
}

#[test]
fn new_agent_error_codes_serialize_snake_case() {
    let value = serde_json::to_value(TaskError::ReadyUnclaimed {
        id: "a".into(),
        key: "T-1".into(),
        keys: vec!["T-2".into()],
    })
    .unwrap();
    assert_eq!(
        value,
        json!({ "code": "ready_unclaimed", "id": "a", "key": "T-1", "keys": ["T-2"] })
    );
    assert_eq!(
        serde_json::to_value(TaskError::forbidden("no")).unwrap(),
        json!({ "code": "forbidden", "message": "no" })
    );
    assert_eq!(
        serde_json::to_value(TaskError::ReviewRequired {
            id: "a".into(),
            key: "T-1".into()
        })
        .unwrap()["code"],
        "review_required"
    );
}
