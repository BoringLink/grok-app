//! Split, follow-up and flagged breakdown (BOR-241): version-checked, atomic,
//! every write in the change record, and refusals write nothing.

use super::store::TaskStore;
use super::types::*;

fn new_task(title: &str) -> NewTask {
    NewTask {
        title: title.into(),
        ..NewTask::default()
    }
}

fn add(store: &mut TaskStore, title: &str) -> Task {
    store.create(&Actor::User, new_task(title)).unwrap()
}

fn version(store: &TaskStore, id: &str) -> i64 {
    store.get(id).unwrap().version
}

fn set_status(store: &mut TaskStore, id: &str, status: TaskStatus) {
    let v = version(store, id);
    store
        .update(
            &Actor::User,
            id,
            v,
            TaskPatch {
                status: Some(status),
                ..TaskPatch::default()
            },
        )
        .unwrap();
}

fn claim(store: &mut TaskStore, id: &str, session: &str) {
    store
        .claim_with(
            super::store::ClaimRequest {
                claimant: session,
                actor: &Actor::User,
                preclaim_by: None,
                worktree: None,
            },
            id,
            &|_: &str| true,
        )
        .unwrap();
}

fn depend(store: &mut TaskStore, id: &str, blocker: &str) {
    let v = version(store, id);
    store.add_blocker(&Actor::User, id, v, blocker).unwrap();
}

#[test]
fn split_keeps_the_claim_and_inherits_only_unfinished_blockers() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Build it");
    claim(&mut store, &task.id, "s-owner");
    let done = add(&mut store, "Done dependency");
    set_status(&mut store, &done.id, TaskStatus::Done);
    let open = add(&mut store, "Open dependency");
    depend(&mut store, &task.id, &done.id);
    depend(&mut store, &task.id, &open.id);
    let dependent = add(&mut store, "Uses it");
    depend(&mut store, &dependent.id, &task.id);

    let split = store
        .split(
            &Actor::User,
            &task.id,
            version(&store, &task.id),
            vec![new_task("Part A"), new_task("Part B")],
        )
        .unwrap();

    assert_eq!(
        split.parent.claim.as_ref().map(|c| c.session_id.as_str()),
        Some("s-owner"),
        "the original keeps its claim"
    );
    assert_eq!(split.parent.parent_id, None);
    assert_eq!(split.children.len(), 2);
    for child in &split.children {
        assert_eq!(child.parent_id.as_deref(), Some(task.id.as_str()));
        assert_eq!(child.blocked_by, vec![open.id.clone()]);
    }
    assert_eq!(
        store.get(&dependent.id).unwrap().blocked_by,
        vec![task.id.clone()],
        "dependents still wait on the original"
    );
    assert!(split.parent.version > task.version);
}

#[test]
fn split_refusals_write_nothing() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Build it");
    let head = store.ledger_head().unwrap();
    let count = store.list().unwrap().len();

    let stale = store.split(
        &Actor::User,
        &task.id,
        task.version + 3,
        vec![new_task("Part")],
    );
    assert!(matches!(stale, Err(TaskError::VersionConflict { .. })));
    assert!(store
        .split(&Actor::User, &task.id, task.version, vec![])
        .is_err());

    assert_eq!(store.ledger_head().unwrap(), head);
    assert_eq!(store.list().unwrap().len(), count);
}

#[test]
fn a_subtask_cannot_be_split_and_a_finished_task_is_not_split() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let parent = add(&mut store, "Parent");
    let split = store
        .split(
            &Actor::User,
            &parent.id,
            parent.version,
            vec![new_task("Child")],
        )
        .unwrap();
    let child = &split.children[0];
    assert!(store
        .split(
            &Actor::User,
            &child.id,
            version(&store, &child.id),
            vec![new_task("Grandchild")]
        )
        .is_err());

    let finished = add(&mut store, "Finished");
    set_status(&mut store, &finished.id, TaskStatus::Done);
    assert!(store
        .split(
            &Actor::User,
            &finished.id,
            version(&store, &finished.id),
            vec![new_task("Late")]
        )
        .is_err());
}

#[test]
fn follow_up_waits_for_the_current_task_to_finish() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "First");

    let follow = store
        .follow_up(
            &Actor::User,
            &task.id,
            version(&store, &task.id),
            new_task("Second"),
        )
        .unwrap();

    assert_eq!(follow.follows.id, task.id);
    assert_eq!(follow.task.blocked_by, vec![task.id.clone()]);
    assert!(follow.task.blocked);

    set_status(&mut store, &task.id, TaskStatus::Done);
    assert!(!store.get(&follow.task.id).unwrap().blocked);
}

#[test]
fn flag_blocks_unstarted_dependents_and_leaves_started_ones_alone() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Wrong breakdown");
    let idle = add(&mut store, "Not started");
    depend(&mut store, &idle.id, &task.id);
    let busy = add(&mut store, "Already claimed");
    claim(&mut store, &busy.id, "s-busy");
    depend(&mut store, &busy.id, &task.id);

    let flagged = store
        .flag_breakdown(
            &Actor::User,
            &task.id,
            version(&store, &task.id),
            "API should come before the UI",
        )
        .unwrap();

    let flag = flagged.task.breakdown_flag.clone().unwrap();
    assert_eq!(flag.reason, "API should come before the UI");
    assert_eq!(flag.replan_key, flagged.replan.key);
    assert_eq!(
        flagged.replan.title,
        format!("Re-plan {}", flagged.task.key)
    );
    assert!(store
        .get(&idle.id)
        .unwrap()
        .blocked_by
        .contains(&flagged.replan.id));
    assert!(!store
        .get(&busy.id)
        .unwrap()
        .blocked_by
        .contains(&flagged.replan.id));
    assert_eq!(
        flagged
            .blocked
            .iter()
            .map(|t| t.id.as_str())
            .collect::<Vec<_>>(),
        vec![idle.id.as_str()]
    );
    assert_eq!(store.get(&task.id).unwrap().breakdown_flag, Some(flag));
}

#[test]
fn a_breakdown_is_flagged_once_and_a_blank_reason_is_refused() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Wrong breakdown");
    let head = store.ledger_head().unwrap();

    assert!(store
        .flag_breakdown(&Actor::User, &task.id, task.version, "   ")
        .is_err());
    assert_eq!(store.ledger_head().unwrap(), head);
    assert!(store.get(&task.id).unwrap().breakdown_flag.is_none());

    store
        .flag_breakdown(&Actor::User, &task.id, task.version, "Wrong")
        .unwrap();
    let again = store.flag_breakdown(
        &Actor::User,
        &task.id,
        version(&store, &task.id),
        "Still wrong",
    );
    assert!(matches!(again, Err(TaskError::InvalidInput { .. })));
}

#[test]
fn every_graph_write_adds_change_record_entries() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Build it");
    let head = store.ledger_head().unwrap();

    store
        .split(
            &Actor::User,
            &task.id,
            version(&store, &task.id),
            vec![new_task("Part A")],
        )
        .unwrap();
    let after_split = store.ledger_after(head, 100).unwrap();
    assert!(after_split.iter().any(|e| e.kind == "created"));
    assert!(after_split.iter().any(|e| e.kind == "updated"));

    let before_follow = store.ledger_head().unwrap();
    store
        .follow_up(
            &Actor::User,
            &task.id,
            version(&store, &task.id),
            new_task("Next"),
        )
        .unwrap();
    assert!(store.ledger_head().unwrap() > before_follow);

    let before_flag = store.ledger_head().unwrap();
    store
        .flag_breakdown(&Actor::User, &task.id, version(&store, &task.id), "Wrong")
        .unwrap();
    assert!(store.ledger_head().unwrap() > before_flag);
}

#[test]
fn agent_graph_ops_need_the_callers_live_claim() {
    use super::agent::{AgentFlagBreakdown, AgentFollowUp, AgentSplit};

    let mut store = TaskStore::open_in_memory().unwrap();
    let task = add(&mut store, "Build it");
    claim(&mut store, &task.id, "s-owner");
    let live = |s: &str| s == "s-owner" || s == "s-other";
    let head = store.ledger_head().unwrap();
    let split = |version| AgentSplit {
        version,
        subtasks: vec!["Part".into()],
    };

    let refused = store.agent_split("s-other", &task.id, split(version(&store, &task.id)), &live);
    assert!(matches!(refused, Err(TaskError::AlreadyClaimed { .. })));
    assert_eq!(store.ledger_head().unwrap(), head);

    let stale = store.agent_split("s-owner", &task.id, split(task.version + 9), &live);
    assert!(matches!(stale, Err(TaskError::VersionConflict { .. })));
    assert_eq!(store.ledger_head().unwrap(), head);

    let done = store
        .agent_split("s-owner", &task.id, split(version(&store, &task.id)), &live)
        .unwrap();
    assert_eq!(done.value.children.len(), 1);
    assert_eq!(done.value.parent.key, task.key);
    assert!(done.changed.contains(&task.id));

    let follow = store
        .agent_follow_up(
            "s-owner",
            &task.id,
            AgentFollowUp {
                version: version(&store, &task.id),
                title: "Next".into(),
            },
            &live,
        )
        .unwrap();
    assert_eq!(follow.value.follows.key, task.key);
    assert_eq!(follow.changed.len(), 2);

    let flagged = store
        .agent_flag_breakdown(
            "s-owner",
            &task.id,
            AgentFlagBreakdown {
                version: version(&store, &task.id),
                reason: "Wrong cut".into(),
            },
            &live,
        )
        .unwrap();
    assert_eq!(
        flagged
            .value
            .task
            .breakdown_flag
            .as_ref()
            .map(|f| f.replan_key.as_str()),
        Some(flagged.value.replan.key.as_str())
    );
}
