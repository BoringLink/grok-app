//! BOR-243: the opening context a task session gets at its snapshot, and the
//! pull tools (`task_changes`, `task_spec`, `task_handoff_read`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use super::agent::{AgentHandoff, AgentScope};
use super::open_project;
use super::prompt_i18n::opening_prompt;
use super::pull::AgentChangesQuery;
use super::store::{ClaimRequest, NewTaskWorktree, StartPoint};
use super::tests_land::{add, session};
use super::types::{Actor, NewTask, TaskStatus};
use super::ProjectTasks;
use crate::test_support::TestAppHome;

const SPEC: &str = "# Spec\n\n## Auth {#auth}\nUse OAuth2.\n\n## Billing {#billing}\nStripe.\n";

fn start(tasks: &ProjectTasks, id: &str, sid: &str, branch: &str) {
    let seq = tasks.ledger_head().unwrap();
    tasks
        .claim_with(
            ClaimRequest {
                claimant: sid,
                actor: &session(sid),
                preclaim_by: None,
                worktree: Some(&NewTaskWorktree {
                    worktree_path: format!("/tmp/{branch}"),
                    branch: branch.into(),
                    base_branch: "main".into(),
                    owned: true,
                    start: Some(StartPoint {
                        seq,
                        base_commit: "c0ffee".into(),
                    }),
                }),
            },
            id,
        )
        .unwrap();
}

fn land(tasks: &ProjectTasks, sid: &str, id: &str, files: &[&str]) {
    let worktree = tasks.task_worktree(id).unwrap().unwrap();
    let files: Vec<String> = files.iter().map(|f| f.to_string()).collect();
    tasks
        .mark_landed(&session(sid), id, "abc12345", &worktree, &files)
        .unwrap();
}

fn setup(name: &str) -> (TestAppHome, ProjectTasks) {
    let home = TestAppHome::new(name);
    let dir = home.path().join("project");
    std::fs::create_dir_all(&dir).unwrap();
    let tasks = open_project(&dir.to_string_lossy())
        .unwrap()
        .with_liveness(Arc::new(|_: &str| true));
    (home, tasks)
}

#[test]
fn the_opening_context_carries_spec_handoffs_contracts_and_area_lands_only() {
    let (_home, tasks) = setup("task-pull-opening");
    let first_alive = Arc::new(AtomicBool::new(true));
    let alive = first_alive.clone();
    let tasks = tasks.with_liveness(Arc::new(move |s: &str| {
        s != "s-ui-1" || alive.load(Ordering::SeqCst)
    }));
    tasks.record_spec_change(&Actor::User, SPEC, None).unwrap();
    let api = add(&tasks, "API");
    let other = add(&tasks, "Other");
    let ui = tasks
        .create(
            &Actor::User,
            NewTask {
                title: "UI".into(),
                spec_refs: Some(vec!["auth".into(), "gone".into()]),
                ..Default::default()
            },
        )
        .unwrap();

    // The UI task ran once and declared its area; the session died, and the
    // session that takes the task over keeps the area.
    start(&tasks, &ui.id, "s-ui-1", "t-3-ui");
    tasks
        .agent_scope(
            "s-ui-1",
            "T-3",
            AgentScope {
                area: vec!["src/api/".into()],
            },
        )
        .unwrap();
    first_alive.store(false, Ordering::SeqCst);

    start(&tasks, &api.id, "s-api", "t-1-api");
    land(&tasks, "s-api", &api.id, &["src/api/notes.rs", "README.md"]);
    let version = tasks.resolve(&api.id).unwrap().version;
    tasks
        .agent_handoff(
            "s-api",
            "T-1",
            AgentHandoff {
                version,
                interfaces: "GET /notes".into(),
                decisions: "JSON only".into(),
                ..Default::default()
            },
        )
        .unwrap();
    start(&tasks, &other.id, "s-other", "t-2-other");
    land(&tasks, "s-other", &other.id, &["docs/x.md"]);

    start(&tasks, &ui.id, "s-ui-2", "t-3-ui-2");
    let ui_now = tasks.resolve(&ui.id).unwrap();
    let ui_now = tasks
        .add_blocker(&Actor::User, &ui.id, ui_now.version, &api.id)
        .unwrap();
    tasks
        .set_contract(
            &Actor::User,
            &ui.id,
            ui_now.version,
            &api.id,
            Some("GET /notes returns JSON"),
        )
        .unwrap();
    land(&tasks, "s-other", &other.id, &["src/api/late.rs"]);

    let context = tasks.opening_context(&ui.id).unwrap();
    let snapshot = context.snapshot.unwrap();
    assert_eq!(context.spec_revision, 1);
    assert_eq!(context.spec.len(), 2);
    assert!(context.spec[0]
        .body
        .as_deref()
        .unwrap()
        .contains("Use OAuth2."));
    assert_eq!(context.spec[1].body, None);
    assert_eq!(context.blockers.len(), 1);
    let blocker = &context.blockers[0];
    assert_eq!(blocker.key, "T-1");
    assert_eq!(blocker.status, TaskStatus::Todo);
    assert_eq!(blocker.contract.as_deref(), Some("GET /notes returns JSON"));
    let handoff = blocker.handoff.as_deref().unwrap();
    assert!(handoff.contains("interfaces: GET /notes"), "{handoff}");
    assert!(
        handoff.contains("files: src/api/notes.rs, README.md"),
        "{handoff}"
    );
    // Only the land before the snapshot that touched the declared area, and
    // only its files inside the area.
    assert_eq!(context.lands.len(), 1, "{:?}", context.lands);
    assert_eq!(context.lands[0].key, "T-1");
    assert_eq!(context.lands[0].files, vec!["src/api/notes.rs".to_string()]);

    let prompt = opening_prompt(
        "en",
        "T-3",
        "UI",
        Some(("t-3-ui-2", "main")),
        Some(&context),
    );
    assert!(prompt.contains(&format!("task_changes (changes after #{snapshot})")));
    assert!(!prompt.contains("Stripe."), "uncited sections stay out");
    assert!(
        !prompt.contains("docs/x.md"),
        "lands outside the area stay out"
    );
}

#[test]
fn task_changes_reads_after_a_sequence_filtered_to_the_running_task() {
    let (_home, tasks) = setup("task-pull-changes");
    let mine = add(&tasks, "Mine");
    let blocker = add(&tasks, "Blocker");
    let unrelated = add(&tasks, "Unrelated");
    start(&tasks, &mine.id, "s-me", "t-1");
    let snapshot = tasks.session_cursor(&mine.id).unwrap().unwrap().start.seq;
    let mine_now = tasks.resolve(&mine.id).unwrap();
    tasks
        .add_blocker(&Actor::User, &mine.id, mine_now.version, &blocker.id)
        .unwrap();
    let unrelated_now = tasks.resolve(&unrelated.id).unwrap();
    tasks
        .update(
            &Actor::User,
            &unrelated.id,
            unrelated_now.version,
            super::types::TaskPatch {
                title: Some("Elsewhere".into()),
                ..Default::default()
            },
        )
        .unwrap();

    let relevant = tasks
        .agent_changes("s-me", AgentChangesQuery::default())
        .unwrap();
    assert!(relevant.relevant);
    assert_eq!(relevant.head, tasks.ledger_head().unwrap());
    assert_eq!(relevant.scanned_to, relevant.head);
    assert!(relevant.entries.iter().all(|e| e.seq > snapshot));
    assert_eq!(relevant.entries.len(), 1, "{:?}", relevant.entries);
    assert_eq!(relevant.entries[0].task.as_deref(), Some("T-1"));
    assert_eq!(relevant.entries[0].actor, "user");

    let all = tasks
        .agent_changes(
            "s-me",
            AgentChangesQuery {
                after: Some(snapshot),
                relevant: Some(false),
                limit: Some(1),
            },
        )
        .unwrap();
    assert_eq!(all.entries.len(), 1);
    assert_eq!(all.scanned_to, all.entries[0].seq);
    let rest = tasks
        .agent_changes(
            "s-me",
            AgentChangesQuery {
                after: Some(all.scanned_to),
                relevant: Some(false),
                limit: None,
            },
        )
        .unwrap();
    assert!(rest
        .entries
        .iter()
        .any(|e| e.task.as_deref() == Some("T-3")));

    let err = tasks
        .agent_changes(
            "s-idle",
            AgentChangesQuery {
                relevant: Some(true),
                ..Default::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    let idle = tasks
        .agent_changes("s-idle", AgentChangesQuery::default())
        .unwrap();
    assert!(!idle.relevant);
    assert_eq!(idle.entries.first().map(|e| e.seq), Some(1));
}

#[test]
fn task_spec_lists_and_reads_sections_and_widens_the_scope() {
    let (_home, tasks) = setup("task-pull-spec");
    let empty = tasks.agent_spec("s-me", None).unwrap();
    assert_eq!(empty.revision, 0);
    assert!(empty.sections.is_empty());

    tasks.record_spec_change(&Actor::User, SPEC, None).unwrap();
    let mine = add(&tasks, "Mine");
    start(&tasks, &mine.id, "s-me", "t-1");

    let listed = tasks.agent_spec("s-me", None).unwrap();
    assert_eq!(listed.revision, 1);
    assert_eq!(listed.sections, vec!["auth", "billing", "spec"]);
    let read = tasks.agent_spec("s-me", Some("billing")).unwrap();
    assert_eq!(read.section.unwrap().body, "## Billing {#billing}\nStripe.");
    let running = tasks
        .running_task_sessions()
        .unwrap()
        .into_iter()
        .find(|s| s.session_id == "s-me")
        .unwrap();
    assert_eq!(running.scope.spec_reads, vec!["billing".to_string()]);

    let err = tasks.agent_spec("s-me", Some("nope")).unwrap_err();
    assert_eq!(err.code(), "not_found");
}

#[test]
fn task_handoff_read_returns_the_note_and_the_contracts_owed() {
    let (_home, tasks) = setup("task-pull-handoff");
    let api = add(&tasks, "API");
    let ui = add(&tasks, "UI");
    let ui_now = tasks
        .add_blocker(&Actor::User, &ui.id, ui.version, &api.id)
        .unwrap();
    tasks
        .set_contract(
            &Actor::User,
            &ui.id,
            ui_now.version,
            &api.id,
            Some("JSON v1"),
        )
        .unwrap();

    let before = tasks.agent_handoff_read("s-me", "T-1").unwrap();
    assert_eq!(before.handoff_note, None);
    assert_eq!(before.dependents.len(), 1);
    assert_eq!(before.dependents[0].dependent, "T-2");
    assert_eq!(before.dependents[0].contract, "JSON v1");

    start(&tasks, &api.id, "s-api", "t-1");
    land(&tasks, "s-api", &api.id, &["src/api.rs"]);
    let version = tasks.resolve(&api.id).unwrap().version;
    tasks
        .agent_handoff(
            "s-api",
            "T-1",
            AgentHandoff {
                version,
                interfaces: "GET /notes".into(),
                ..Default::default()
            },
        )
        .unwrap();
    let after = tasks.agent_handoff_read("s-me", "t-1").unwrap();
    let note = after.handoff_note.unwrap();
    assert_eq!(note.interfaces, "GET /notes");
    assert_eq!(note.touched_files, vec!["src/api.rs".to_string()]);
    assert_eq!(after.land_state.map(|s| s.as_str()), Some("landed"));
    assert_eq!(
        tasks
            .agent_handoff_read("s-me", "T-404")
            .unwrap_err()
            .code(),
        "not_found"
    );
}
