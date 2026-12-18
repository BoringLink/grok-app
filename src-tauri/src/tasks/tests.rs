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
    assert_eq!(task.priority, 0);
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
                priority: Some(1),
                assignee: Some(Assignee::Session {
                    session_id: "s-1".into(),
                }),
            },
        )
        .unwrap();

    assert_eq!(task.status, TaskStatus::Backlog);
    assert_eq!(task.priority, 1);
    assert_eq!(
        task.assignee,
        Assignee::Session {
            session_id: "s-1".into()
        }
    );
    assert_eq!(task.created_by, session("s-1"));
}

#[test]
fn create_rejects_blank_title_and_out_of_range_priority() {
    let mut store = TaskStore::open_in_memory().unwrap();
    let blank = store.create(&Actor::User, new_task("   ")).unwrap_err();
    assert_eq!(blank.code(), "invalid_input");

    let bad_priority = store
        .create(
            &Actor::User,
            NewTask {
                priority: Some(5),
                ..new_task("x")
            },
        )
        .unwrap_err();
    assert_eq!(bad_priority.code(), "invalid_input");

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
                priority: Some(2),
                assignee: Some(Assignee::Human),
            },
        )
        .unwrap();

    assert_eq!(updated.title, "Final");
    assert_eq!(updated.status, TaskStatus::InProgress);
    assert_eq!(updated.priority, 2);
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
                field: "priority".into(),
                from: json!(0),
                to: json!(2),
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
                priority: Some(3),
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
    assert_eq!(fields, ["priority"]);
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
                priority: Some(1),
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
