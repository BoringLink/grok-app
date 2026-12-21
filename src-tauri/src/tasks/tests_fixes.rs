//! Fix tasks (BOR-246): a done task is never reopened; the fix records what
//! it fixes, blocks unstarted dependents, and leaves started ones to notices.

use super::fixes::AgentFix;
use super::store::{ClaimRequest, TaskStore};
use super::types::*;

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

fn depend(store: &mut TaskStore, id: &str, blocker: &str) {
    let v = version(store, id);
    store.add_blocker(&Actor::User, id, v, blocker).unwrap();
}

fn claim(store: &mut TaskStore, id: &str, session: &str) {
    store
        .claim_with(
            ClaimRequest {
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

#[test]
fn a_fix_records_what_it_fixes_and_blocks_only_unstarted_dependents() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let parser = add(&mut store, "Parser");
    let waiting = add(&mut store, "Uses the parser later");
    let running = add(&mut store, "Uses the parser now");
    let finished = add(&mut store, "Used the parser");
    for dependent in [&waiting, &running, &finished] {
        depend(&mut store, &dependent.id, &parser.id);
    }
    set_status(&mut store, &parser.id, TaskStatus::Done);
    claim(&mut store, &running.id, "s-running");
    set_status(&mut store, &finished.id, TaskStatus::Done);
    let head = store.ledger_head().unwrap();

    let opened = store
        .open_fix(&Actor::User, &parser.id, None, true)
        .unwrap();

    assert_eq!(opened.fix.title, format!("Fix {}: Parser", parser.key));
    assert_eq!(opened.fix.fixes.as_deref(), Some(parser.id.as_str()));
    assert_eq!(opened.fixed.status, TaskStatus::Done, "never reopened");
    assert!(opened.fixed.version > parser.version);
    assert_eq!(
        opened.blocked.iter().map(|t| &t.id).collect::<Vec<_>>(),
        [&waiting.id]
    );
    assert_eq!(
        opened.started.iter().map(|t| &t.id).collect::<Vec<_>>(),
        [&running.id]
    );
    let waiting_now = store.get(&waiting.id).unwrap();
    assert!(waiting_now.blocked_by.contains(&opened.fix.id));
    assert!(waiting_now.blocked, "the open fix blocks it");
    assert!(!store
        .get(&running.id)
        .unwrap()
        .blocked_by
        .contains(&opened.fix.id));

    let entries = store.ledger_after(head, 100).unwrap();
    let fix_opened = entries
        .iter()
        .find(|e| e.kind == "fix_opened")
        .expect("fix_opened entry");
    assert_eq!(fix_opened.task_id.as_deref(), Some(parser.id.as_str()));
    assert_eq!(fix_opened.payload["fix"], opened.fix.key.as_str());
    assert_eq!(fix_opened.payload["blocked"][0], waiting.key.as_str());
    assert_eq!(fix_opened.payload["started"][0], running.key.as_str());
}

#[test]
fn a_fix_without_blocking_leaves_the_graph_alone_and_takes_a_title() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let parser = add(&mut store, "Parser");
    let waiting = add(&mut store, "Later");
    depend(&mut store, &waiting.id, &parser.id);
    set_status(&mut store, &parser.id, TaskStatus::Done);

    let opened = store
        .open_fix(&Actor::User, &parser.id, Some("  Escape quotes  "), false)
        .unwrap();

    assert_eq!(opened.fix.title, "Escape quotes");
    assert!(opened.blocked.is_empty());
    assert_eq!(store.get(&waiting.id).unwrap().blocked_by, vec![parser.id]);
}

#[test]
fn an_unfinished_task_cannot_get_a_fix_and_the_refusal_writes_nothing() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let parser = add(&mut store, "Parser");
    let head = store.ledger_head().unwrap();

    let err = store
        .open_fix(&Actor::User, &parser.id, None, true)
        .unwrap_err();

    assert_eq!(err.code(), "invalid_input");
    assert_eq!(store.ledger_head().unwrap(), head);
    assert_eq!(store.list().unwrap().len(), 1);
}

#[test]
fn an_agent_opens_a_fix_by_key_and_task_get_links_both_ways() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let parser = add(&mut store, "Parser");
    let waiting = add(&mut store, "Later");
    depend(&mut store, &waiting.id, &parser.id);
    set_status(&mut store, &parser.id, TaskStatus::Done);

    let write = store
        .agent_fix("s-finder", &parser.key, AgentFix::default())
        .unwrap();

    assert_eq!(write.value.fixes, parser.key);
    assert_eq!(write.value.fix.fixes.as_deref(), Some(parser.key.as_str()));
    assert_eq!(write.value.blocked, vec![waiting.key.clone()]);
    assert!(write.changed.contains(&parser.id) && write.changed.contains(&waiting.id));
    let detail = store
        .agent_get("s-finder", &parser.key, &|_: &str| true)
        .unwrap();
    assert_eq!(detail.fixed_by, vec![write.value.fix.key.clone()]);
}
