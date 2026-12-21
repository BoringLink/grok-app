use std::sync::{Arc, Barrier};

use serde_json::json;

use super::source::{status_type, LocalSource, StatusType, TrackerSource};
use super::store::TaskStore;
use super::types::*;
use super::{open_project, project_key};
use crate::test_support::TestAppHome;

fn session(id: &str) -> Actor {
    Actor::Session {
        session_id: id.into(),
    }
}

fn new_task(title: &str) -> NewTask {
    NewTask {
        title: title.into(),
        ..NewTask::default()
    }
}

fn temp_db(label: &str) -> (tempfile_dir::Dir, std::path::PathBuf) {
    let dir = tempfile_dir::Dir::new(label);
    let path = dir.path().join("tasks.sqlite");
    (dir, path)
}

/// Minimal self-cleaning temp dir (the crate has no tempfile dependency).
mod tempfile_dir {
    use std::path::{Path, PathBuf};

    pub struct Dir(PathBuf);

    impl Dir {
        pub fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "grok-app-tasks-{label}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }

        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[test]
fn create_assigns_defaults_and_first_key() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("  Ship it  ")).unwrap();

    assert_eq!(task.key, "T-1");
    assert_eq!(task.seq, 1);
    assert_eq!(task.title, "Ship it");
    assert_eq!(task.status, TaskStatus::Todo);
    assert_eq!(task.assignee, Assignee::None);
    assert_eq!(task.source, TaskSource::Local);
    assert_eq!(task.external_id, None);
    assert_eq!(task.created_by, Actor::User);
    assert_eq!(task.version, 1);
    assert!(uuid::Uuid::parse_str(&task.id).is_ok());
    assert_eq!(store.list().unwrap(), vec![task]);
}

#[test]
fn create_keeps_explicit_fields() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store
        .create(
            &session("s-1"),
            NewTask {
                title: "Fix login".into(),
                status: Some(TaskStatus::Backlog),
                assignee: Some(Assignee::Session {
                    session_id: "s-1".into(),
                }),
                ..Default::default()
            },
        )
        .unwrap();

    assert_eq!(task.status, TaskStatus::Backlog);
    assert_eq!(
        task.assignee,
        Assignee::Session {
            session_id: "s-1".into()
        }
    );
    assert_eq!(task.created_by, session("s-1"));
}

#[test]
fn create_rejects_blank_and_overlong_titles() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let blank = store.create(&Actor::User, new_task("   ")).unwrap_err();
    assert_eq!(blank.code(), "invalid_input");

    let long = "a".repeat(TITLE_MAX_CHARS + 1);
    assert_eq!(
        store
            .create(&Actor::User, new_task(&long))
            .unwrap_err()
            .code(),
        "invalid_input"
    );
    assert!(store.list().unwrap().is_empty());
}

#[test]
fn keys_increase_and_are_never_reused_after_delete() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let a = store.create(&Actor::User, new_task("a")).unwrap();
    let b = store.create(&Actor::User, new_task("b")).unwrap();
    store.delete(&Actor::User, &b.id, b.version).unwrap();
    let c = store.create(&Actor::User, new_task("c")).unwrap();

    assert_eq!(
        [a.key.as_str(), b.key.as_str(), c.key.as_str()],
        ["T-1", "T-2", "T-3"]
    );
}

#[test]
fn update_changes_fields_bumps_version_and_records_history() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("Draft")).unwrap();

    let updated = store
        .update(
            &session("s-9"),
            &task.id,
            1,
            TaskPatch {
                title: Some("Final".into()),
                status: Some(TaskStatus::InProgress),
                assignee: Some(Assignee::Human),
                ..Default::default()
            },
        )
        .unwrap();

    assert_eq!(updated.title, "Final");
    assert_eq!(updated.status, TaskStatus::InProgress);
    assert_eq!(updated.assignee, Assignee::Human);
    assert_eq!(updated.version, 2);
    assert_eq!(updated.key, task.key);
    assert_eq!(store.get(&task.id).unwrap(), updated);

    let history = store.history(&task.id).unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].action, HistoryAction::Created);
    assert_eq!(history[0].actor, Actor::User);
    let last = &history[1];
    assert_eq!(last.action, HistoryAction::Updated);
    assert_eq!(last.actor, session("s-9"));
    assert_eq!(
        last.changes,
        vec![
            FieldChange {
                field: "title".into(),
                from: json!("Draft"),
                to: json!("Final"),
            },
            FieldChange {
                field: "status".into(),
                from: json!("todo"),
                to: json!("in_progress"),
            },
            FieldChange {
                field: "assignee".into(),
                from: json!({ "kind": "none" }),
                to: json!({ "kind": "human" }),
            },
        ]
    );
}

#[test]
fn update_records_only_changed_fields() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("Same")).unwrap();
    store
        .update(
            &Actor::User,
            &task.id,
            1,
            TaskPatch {
                title: Some("Same".into()),
                status: Some(TaskStatus::InProgress),
                ..TaskPatch::default()
            },
        )
        .unwrap();

    let history = store.history(&task.id).unwrap();
    let fields: Vec<&str> = history[1]
        .changes
        .iter()
        .map(|c| c.field.as_str())
        .collect();
    assert_eq!(fields, ["status"]);
}

#[test]
fn update_without_effective_change_writes_nothing() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("Same")).unwrap();

    let same = store
        .update(
            &Actor::User,
            &task.id,
            1,
            TaskPatch {
                title: Some("Same".into()),
                ..TaskPatch::default()
            },
        )
        .unwrap();

    assert_eq!(same, task);
    assert_eq!(store.history(&task.id).unwrap().len(), 1);
}

#[test]
fn stale_update_is_rejected_with_version_conflict() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("a")).unwrap();
    store
        .update(
            &Actor::User,
            &task.id,
            1,
            TaskPatch {
                title: Some("b".into()),
                ..TaskPatch::default()
            },
        )
        .unwrap();

    let err = store
        .update(
            &Actor::User,
            &task.id,
            1,
            TaskPatch {
                title: Some("c".into()),
                ..TaskPatch::default()
            },
        )
        .unwrap_err();

    assert_eq!(
        err,
        TaskError::VersionConflict {
            id: task.id.clone(),
            expected: 1,
            actual: 2,
        }
    );
    assert_eq!(store.get(&task.id).unwrap().title, "b");
}

#[test]
fn stale_delete_is_rejected_and_keeps_the_task() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("a")).unwrap();
    store
        .update(
            &Actor::User,
            &task.id,
            1,
            TaskPatch {
                status: Some(TaskStatus::InProgress),
                ..TaskPatch::default()
            },
        )
        .unwrap();

    let err = store.delete(&Actor::User, &task.id, 1).unwrap_err();
    assert_eq!(err.code(), "version_conflict");
    assert!(store.get(&task.id).is_ok());
}

#[test]
fn delete_removes_task_but_keeps_history() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("gone")).unwrap();
    store.delete(&session("s-2"), &task.id, 1).unwrap();

    assert_eq!(store.get(&task.id).unwrap_err().code(), "not_found");
    assert!(store.list().unwrap().is_empty());
    let history = store.history(&task.id).unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[1].action, HistoryAction::Deleted);
    assert_eq!(history[1].actor, session("s-2"));
}

#[test]
fn missing_task_reports_not_found() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let err = store
        .update(&Actor::User, "nope", 1, TaskPatch::default())
        .unwrap_err();
    assert_eq!(err, TaskError::NotFound { id: "nope".into() });
    assert_eq!(
        store.delete(&Actor::User, "nope", 1).unwrap_err().code(),
        "not_found"
    );
}

#[test]
fn update_validates_patch() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("a")).unwrap();
    let err = store
        .update(
            &Actor::User,
            &task.id,
            1,
            TaskPatch {
                title: Some(" ".into()),
                ..TaskPatch::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
    let err = store
        .update(
            &Actor::User,
            &task.id,
            1,
            TaskPatch {
                assignee: Some(Assignee::Session {
                    session_id: "  ".into(),
                }),
                ..TaskPatch::default()
            },
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid_input");
}

#[test]
fn tasks_persist_across_reopen() {
    let (_dir, path) = temp_db("reopen");
    let id = {
        let mut store = TaskStore::open(&path).unwrap();
        store.create(&Actor::User, new_task("a")).unwrap();
        store.create(&Actor::User, new_task("b")).unwrap().id
    };
    let mut store = TaskStore::open(&path).unwrap();
    let titles: Vec<String> = store.list().unwrap().into_iter().map(|t| t.title).collect();
    assert_eq!(titles, ["a", "b"]);
    assert_eq!(store.get(&id).unwrap().key, "T-2");
    assert_eq!(
        store.create(&Actor::User, new_task("c")).unwrap().key,
        "T-3"
    );
}

#[test]
fn schema_reaches_current_version_with_later_ticket_tables() {
    let (_dir, path) = temp_db("schema");
    drop(TaskStore::open(&path).unwrap());
    let conn = rusqlite::Connection::open(&path).unwrap();
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, super::store::SCHEMA_VERSION);
    let has = |sql: &str| conn.prepare(sql).is_ok();
    assert!(has("SELECT task_id, blocker_id FROM task_blockers"));
    assert!(has(
        "SELECT parent_id, claim_session_id, claim_at, land_state FROM tasks"
    ));
}

#[test]
fn dropping_priority_keeps_tasks_relations_and_history() {
    let (_dir, path) = temp_db("drop-priority");
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        for step in &super::store::MIGRATIONS[..4] {
            conn.execute_batch(step).unwrap();
        }
        conn.pragma_update(None, "user_version", 4).unwrap();
        conn.execute_batch(
            r#"
UPDATE meta SET value = 3 WHERE key = 'next_seq';
INSERT INTO tasks (id, seq, title, status, priority, parent_id, created_by, created_at,
    updated_at, version, claim_session_id, claim_at, land_state, cleanup)
VALUES
    ('p', 1, 'Parent', 'in_progress', 1, NULL, '{"kind":"user"}', '2026-01-01T00:00:00Z',
     '2026-01-02T00:00:00Z', 3, 's-1', '2026-01-02T00:00:00Z', NULL, NULL),
    ('c', 2, 'Child', 'in_review', 4, 'p', '{"kind":"user"}', '2026-01-01T00:00:01Z',
     '2026-01-01T00:00:01Z', 1, NULL, NULL, 'landed', 'kept_worktree');
INSERT INTO task_blockers (task_id, blocker_id, created_at)
VALUES ('p', 'c', '2026-01-01T00:00:02Z');
INSERT INTO task_worktrees (task_id, session_id, worktree_path, branch, base_branch,
    created_at, owned)
VALUES ('c', 's-2', '/tmp/wt', 'task/t-2', 'main', '2026-01-01T00:00:03Z', 1);
INSERT INTO task_history (task_id, action, actor, changes, at)
VALUES ('p', 'updated', '{"kind":"user"}',
    '[{"field":"priority","from":0,"to":1}]', '2026-01-02T00:00:00Z');
"#,
        )
        .unwrap();
    }

    let mut store = TaskStore::open(&path).unwrap();
    let parent = store.get("p").unwrap();
    assert_eq!(parent.key, "T-1");
    assert_eq!(parent.status, TaskStatus::InProgress);
    assert_eq!(parent.version, 3);
    assert_eq!(parent.blocked_by, ["c"]);
    assert_eq!(parent.claim.as_ref().unwrap().session_id, "s-1");
    let child = store.get("c").unwrap();
    assert_eq!(child.parent_id.as_deref(), Some("p"));
    assert_eq!(child.land_state, Some(LandState::Landed));
    assert_eq!(child.cleanup, Some(CleanupState::KeptWorktree));
    assert_eq!(
        store.task_worktree("c").unwrap().unwrap().branch,
        "task/t-2"
    );
    let history = store.history("p").unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].changes[0].field, "priority");
    assert_eq!(
        store.create(&Actor::User, new_task("next")).unwrap().key,
        "T-3"
    );

    let conn = rusqlite::Connection::open(&path).unwrap();
    assert!(conn.prepare("SELECT priority FROM tasks").is_err());
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, super::store::SCHEMA_VERSION);
    let fk: i64 = conn
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(fk, 0);
}

#[test]
fn concurrent_writers_on_one_file_never_share_a_key() {
    let (_dir, path) = temp_db("concurrent");
    drop(TaskStore::open(&path).unwrap());
    let writers = 4;
    let per_writer = 10;
    let barrier = Arc::new(Barrier::new(writers));
    let handles: Vec<_> = (0..writers)
        .map(|w| {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                let mut store = TaskStore::open(&path).unwrap();
                barrier.wait();
                for i in 0..per_writer {
                    store
                        .create(&Actor::User, new_task(&format!("w{w}-{i}")))
                        .unwrap();
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
    let store = TaskStore::open(&path).unwrap();
    let mut seqs: Vec<i64> = store.list().unwrap().iter().map(|t| t.seq).collect();
    seqs.sort_unstable();
    let expected: Vec<i64> = (1..=(writers * per_writer) as i64).collect();
    assert_eq!(seqs, expected);
}

#[test]
fn error_serializes_with_snake_case_code() {
    let err = TaskError::VersionConflict {
        id: "x".into(),
        expected: 1,
        actual: 3,
    };
    assert_eq!(
        serde_json::to_value(&err).unwrap(),
        json!({ "code": "version_conflict", "id": "x", "expected": 1, "actual": 3 })
    );
}

#[test]
fn task_serializes_camel_case_with_tagged_assignee() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store
        .create(
            &session("s-1"),
            NewTask {
                assignee: Some(Assignee::Session {
                    session_id: "s-1".into(),
                }),
                ..new_task("a")
            },
        )
        .unwrap();
    let value = serde_json::to_value(&task).unwrap();
    assert_eq!(
        value["assignee"],
        json!({ "kind": "session", "sessionId": "s-1" })
    );
    assert_eq!(
        value["createdBy"],
        json!({ "kind": "session", "sessionId": "s-1" })
    );
    assert_eq!(value["externalId"], json!(null));
    assert_eq!(value["status"], json!("todo"));
}

#[test]
fn status_maps_to_tracker_status_type() {
    assert_eq!(status_type(TaskStatus::Backlog), StatusType::Backlog);
    assert_eq!(status_type(TaskStatus::Todo), StatusType::Unstarted);
    assert_eq!(status_type(TaskStatus::InProgress), StatusType::Started);
    assert_eq!(status_type(TaskStatus::InReview), StatusType::Started);
    assert_eq!(status_type(TaskStatus::Done), StatusType::Completed);
    assert_eq!(status_type(TaskStatus::Canceled), StatusType::Canceled);
    assert_eq!(LocalSource.source(), TaskSource::Local);
    assert_eq!(
        LocalSource.status_type(TaskStatus::Done),
        StatusType::Completed
    );
}

#[test]
fn project_key_is_stable_across_trailing_separators() {
    let home = TestAppHome::new("tasks-key");
    let project = home.path().join("proj");
    std::fs::create_dir_all(&project).unwrap();
    let plain = project.to_string_lossy().to_string();
    let slashed = format!("{plain}/");
    assert_eq!(
        project_key(&plain).unwrap().0,
        project_key(&slashed).unwrap().0
    );
    assert_ne!(
        project_key(&plain).unwrap().0,
        project_key(&home.path().join("other").to_string_lossy())
            .unwrap()
            .0
    );
    assert_eq!(project_key("  ").unwrap_err().code(), "invalid_input");
}

#[test]
fn project_store_lives_under_app_data_not_the_project() {
    let home = TestAppHome::new("tasks-location");
    let project = home.path().join("repo");
    std::fs::create_dir_all(&project).unwrap();
    let project_path = project.to_string_lossy().to_string();

    let tasks = open_project(&project_path).unwrap();
    let created = tasks.create(&Actor::User, new_task("persist me")).unwrap();
    let changed = tasks.changed(vec![created.id.clone()]);
    assert_eq!(changed.project_key, tasks.key);
    assert_eq!(changed.task_ids, vec![created.id.clone()]);

    let db = home
        .path()
        .join("tasks")
        .join(format!("{}.sqlite", tasks.key));
    assert!(db.is_file(), "store file at {}", db.display());
    assert_eq!(std::fs::read_dir(&project).unwrap().count(), 0);

    let again = open_project(&format!("{project_path}/")).unwrap();
    let listed = again.list().unwrap();
    assert_eq!(listed.project_key, tasks.key);
    assert_eq!(listed.tasks, vec![created]);
}

#[test]
fn ledger_mirrors_every_history_row_in_order() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("Ship")).unwrap();
    let update = TaskPatch {
        title: Some("Ship it".into()),
        ..Default::default()
    };
    store
        .update(&Actor::User, &task.id, task.version, update)
        .unwrap();
    let history = store.history(&task.id).unwrap();

    let ledger = store.ledger_after(0, 100).unwrap();
    let mine: Vec<_> = ledger
        .iter()
        .filter(|e| e.task_id.as_deref() == Some(task.id.as_str()))
        .collect();

    assert_eq!(mine.len(), history.len());
    for (entry, row) in mine.iter().zip(&history) {
        assert_eq!(entry.kind, row.action.as_str());
        assert_eq!(entry.actor, row.actor);
        assert_eq!(entry.payload, serde_json::to_value(&row.changes).unwrap());
        assert_eq!(entry.at, row.at);
    }
    assert!(ledger.windows(2).all(|w| w[0].seq < w[1].seq));
    assert_eq!(store.ledger_head().unwrap(), ledger.last().unwrap().seq);
}

#[test]
fn refused_write_appends_no_ledger_entry() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let task = store.create(&Actor::User, new_task("Stale")).unwrap();
    let head = store.ledger_head().unwrap();

    let update = TaskPatch {
        title: Some("Late".into()),
        ..Default::default()
    };
    let err = store
        .update(&Actor::User, &task.id, task.version + 5, update)
        .unwrap_err();

    assert!(matches!(err, TaskError::VersionConflict { .. }));
    assert_eq!(store.ledger_head().unwrap(), head);
}

#[test]
fn ledger_after_returns_only_newer_entries_in_order() {
    let mut store = TaskStore::open_in_memory().unwrap();
    for title in ["one", "two", "three"] {
        store.create(&Actor::User, new_task(title)).unwrap();
    }
    let all = store.ledger_after(0, 100).unwrap();
    assert_eq!(all.len(), 3);

    let after_first = store.ledger_after(all[0].seq, 100).unwrap();
    assert_eq!(
        after_first.iter().map(|e| e.seq).collect::<Vec<_>>(),
        [all[1].seq, all[2].seq]
    );

    let capped = store.ledger_after(0, 2).unwrap();
    assert_eq!(capped.len(), 2);
    assert!(store.ledger_after(all[2].seq, 100).unwrap().is_empty());
}

#[test]
fn concurrent_writers_get_distinct_contiguous_ledger_sequences() {
    let (_dir, path) = temp_db("ledger-concurrent");
    drop(TaskStore::open(&path).unwrap());
    let writers = 4;
    let per_writer = 10;
    let barrier = Arc::new(Barrier::new(writers));
    let handles: Vec<_> = (0..writers)
        .map(|w| {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                let mut store = TaskStore::open(&path).unwrap();
                barrier.wait();
                for i in 0..per_writer {
                    store
                        .create(&Actor::User, new_task(&format!("w{w}-{i}")))
                        .unwrap();
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
    let store = TaskStore::open(&path).unwrap();
    let seqs: Vec<i64> = store
        .ledger_after(0, 1000)
        .unwrap()
        .iter()
        .map(|e| e.seq)
        .collect();
    let expected: Vec<i64> = (1..=(writers * per_writer) as i64).collect();
    assert_eq!(seqs, expected);
}

#[test]
fn migration_backfills_existing_history_into_the_ledger() {
    use super::store::MIGRATIONS;

    let (_dir, path) = temp_db("ledger-backfill");
    // Later migrations (session start point columns, breakdown flag) must not
    // change the backfill, so the step is found by its content, not its index.
    let before_ledger = MIGRATIONS
        .iter()
        .position(|step| step.contains("CREATE TABLE ledger"))
        .expect("the ledger migration exists");
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        for step in &MIGRATIONS[..before_ledger] {
            conn.execute_batch(step).unwrap();
        }
        conn.execute(
            "INSERT INTO task_history (task_id, action, actor, changes, at) \
             VALUES ('t-old', 'created', '{\"kind\":\"user\"}', '[]', '2026-01-01T00:00:00.000Z')",
            [],
        )
        .unwrap();
        conn.pragma_update(None, "user_version", before_ledger as i64)
            .unwrap();
    }

    let store = TaskStore::open(&path).unwrap();
    let ledger = store.ledger_after(0, 10).unwrap();

    assert_eq!(ledger.len(), 1);
    assert_eq!(ledger[0].task_id.as_deref(), Some("t-old"));
    assert_eq!(ledger[0].kind, "created");
    assert_eq!(ledger[0].actor, Actor::User);
    assert_eq!(ledger[0].at, "2026-01-01T00:00:00.000Z");
}
