//! One project's task database: schema, migrations and version-checked writes.
//!
//! Every write runs in an IMMEDIATE transaction, so two connections to the same
//! file (two app processes, or a test) serialize on the SQLite write lock
//! instead of interleaving read-modify-write cycles; `busy_timeout` makes the
//! loser wait rather than fail.

use std::path::Path;
use std::time::Duration;

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde_json::{json, Value};

use super::types::*;

/// Ordered schema steps; `PRAGMA user_version` records how many have run.
/// Append new steps, never edit a shipped one.
const MIGRATIONS: &[&str] = &[r#"
CREATE TABLE meta (
    key TEXT PRIMARY KEY NOT NULL,
    value NOT NULL
);
INSERT INTO meta (key, value) VALUES ('next_seq', 1);

CREATE TABLE tasks (
    id TEXT PRIMARY KEY NOT NULL,
    seq INTEGER NOT NULL UNIQUE,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    assignee_kind TEXT NOT NULL DEFAULT 'none',
    assignee_session_id TEXT,
    parent_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    source TEXT NOT NULL DEFAULT 'local',
    external_id TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    claim_session_id TEXT,
    claim_at TEXT,
    land_state TEXT
);
CREATE INDEX tasks_status ON tasks(status);
CREATE INDEX tasks_parent ON tasks(parent_id);

CREATE TABLE task_blockers (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    blocker_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (task_id, blocker_id)
);
CREATE INDEX task_blockers_blocker ON task_blockers(blocker_id);

CREATE TABLE task_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    changes TEXT NOT NULL,
    at TEXT NOT NULL
);
CREATE INDEX task_history_task ON task_history(task_id, id);
"#];

pub const SCHEMA_VERSION: i64 = MIGRATIONS.len() as i64;

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

const TASK_COLUMNS: &str = "id, seq, title, status, priority, assignee_kind, \
     assignee_session_id, source, external_id, created_by, created_at, updated_at, version";

pub struct TaskStore {
    conn: Connection,
}

impl TaskStore {
    pub fn open(path: &Path) -> Result<Self, TaskError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(TaskError::storage)?;
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(BUSY_TIMEOUT)?;
        conn.pragma_update_and_check(None, "journal_mode", "WAL", |_| Ok(()))?;
        Self::init(conn)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, TaskError> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self, TaskError> {
        conn.pragma_update(None, "foreign_keys", true)?;
        let mut store = Self { conn };
        store.migrate()?;
        Ok(store)
    }

    fn migrate(&mut self) -> Result<(), TaskError> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if current > SCHEMA_VERSION {
            return Err(TaskError::storage(format!(
                "task store schema {current} is newer than this app ({SCHEMA_VERSION})"
            )));
        }
        for step in &MIGRATIONS[current as usize..] {
            tx.execute_batch(step)?;
        }
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
        Ok(())
    }

    pub fn list(&self) -> Result<Vec<Task>, TaskError> {
        let mut stmt = self
            .conn
            .prepare(&format!("SELECT {TASK_COLUMNS} FROM tasks ORDER BY seq"))?;
        let rows = stmt.query_map([], read_task)?;
        rows.map(|row| row?).collect()
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn get(&self, id: &str) -> Result<Task, TaskError> {
        load_task(&self.conn, id)
    }

    pub fn create(&mut self, actor: &Actor, input: NewTask) -> Result<Task, TaskError> {
        let title = normalize_title(&input.title)?;
        let status = input.status.unwrap_or(TaskStatus::Todo);
        let priority = check_priority(input.priority.unwrap_or(0))?;
        let assignee = normalize_assignee(input.assignee.unwrap_or(Assignee::None))?;
        let (assignee_kind, assignee_session) = assignee_columns(&assignee);
        let id = uuid::Uuid::new_v4().to_string();
        let now = now();
        let created_by = actor_json(actor)?;

        let tx = self.write_tx()?;
        let seq: i64 = tx.query_row("SELECT value FROM meta WHERE key = 'next_seq'", [], |r| {
            r.get(0)
        })?;
        tx.execute(
            "UPDATE meta SET value = ?1 WHERE key = 'next_seq'",
            params![seq + 1],
        )?;
        tx.execute(
            "INSERT INTO tasks (id, seq, title, status, priority, assignee_kind, \
             assignee_session_id, source, external_id, created_by, created_at, updated_at, version) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?10, ?10, 1)",
            params![
                id,
                seq,
                title,
                status.as_str(),
                priority,
                assignee_kind,
                assignee_session,
                TaskSource::Local.as_str(),
                created_by,
                now,
            ],
        )?;
        let changes = vec![
            change("title", Value::Null, json!(title)),
            change("status", Value::Null, json!(status)),
            change("priority", Value::Null, json!(priority)),
            change("assignee", Value::Null, json!(assignee)),
        ];
        append_history(&tx, &id, HistoryAction::Created, actor, &changes, &now)?;
        let task = load_task(&tx, &id)?;
        tx.commit()?;
        Ok(task)
    }

    pub fn update(
        &mut self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        patch: TaskPatch,
    ) -> Result<Task, TaskError> {
        let title = patch.title.as_deref().map(normalize_title).transpose()?;
        let priority = patch.priority.map(check_priority).transpose()?;
        let assignee = patch.assignee.map(normalize_assignee).transpose()?;

        let tx = self.write_tx()?;
        let current = load_task(&tx, id)?;
        check_version(&current, expected_version)?;

        let mut next = current.clone();
        let mut changes = Vec::new();
        if let Some(title) = title.filter(|t| *t != current.title) {
            changes.push(change("title", json!(current.title), json!(title)));
            next.title = title;
        }
        if let Some(status) = patch.status.filter(|s| *s != current.status) {
            changes.push(change("status", json!(current.status), json!(status)));
            next.status = status;
        }
        if let Some(priority) = priority.filter(|p| *p != current.priority) {
            changes.push(change("priority", json!(current.priority), json!(priority)));
            next.priority = priority;
        }
        if let Some(assignee) = assignee.filter(|a| *a != current.assignee) {
            changes.push(change("assignee", json!(current.assignee), json!(assignee)));
            next.assignee = assignee;
        }
        if changes.is_empty() {
            return Ok(current);
        }

        let now = now();
        let (assignee_kind, assignee_session) = assignee_columns(&next.assignee);
        tx.execute(
            "UPDATE tasks SET title = ?2, status = ?3, priority = ?4, assignee_kind = ?5, \
             assignee_session_id = ?6, updated_at = ?7, version = version + 1 WHERE id = ?1",
            params![
                id,
                next.title,
                next.status.as_str(),
                next.priority,
                assignee_kind,
                assignee_session,
                now,
            ],
        )?;
        append_history(&tx, id, HistoryAction::Updated, actor, &changes, &now)?;
        let task = load_task(&tx, id)?;
        tx.commit()?;
        Ok(task)
    }

    pub fn delete(
        &mut self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
    ) -> Result<(), TaskError> {
        let tx = self.write_tx()?;
        let current = load_task(&tx, id)?;
        check_version(&current, expected_version)?;
        tx.execute("DELETE FROM tasks WHERE id = ?1", params![id])?;
        let changes = vec![
            change("key", json!(current.key), Value::Null),
            change("title", json!(current.title), Value::Null),
        ];
        append_history(&tx, id, HistoryAction::Deleted, actor, &changes, &now())?;
        tx.commit()?;
        Ok(())
    }

    /// History rows of one task, oldest first. Survives the task's deletion.
    pub fn history(&self, id: &str) -> Result<Vec<HistoryEntry>, TaskError> {
        let mut stmt = self.conn.prepare(
            "SELECT id, task_id, action, actor, changes, at FROM task_history \
             WHERE task_id = ?1 ORDER BY id",
        )?;
        let rows = stmt.query_map(params![id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })?;
        rows.map(|row| {
            let (id, task_id, action, actor, changes, at) = row?;
            Ok(HistoryEntry {
                id,
                task_id,
                action: HistoryAction::parse(&action).ok_or_else(|| {
                    TaskError::storage(format!("unknown history action {action}"))
                })?,
                actor: serde_json::from_str(&actor).map_err(TaskError::storage)?,
                changes: serde_json::from_str(&changes).map_err(TaskError::storage)?,
                at,
            })
        })
        .collect()
    }

    fn write_tx(&mut self) -> Result<Transaction<'_>, TaskError> {
        Ok(self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?)
    }
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn change(field: &str, from: Value, to: Value) -> FieldChange {
    FieldChange {
        field: field.into(),
        from,
        to,
    }
}

fn check_version(task: &Task, expected: i64) -> Result<(), TaskError> {
    if task.version == expected {
        return Ok(());
    }
    Err(TaskError::VersionConflict {
        id: task.id.clone(),
        expected,
        actual: task.version,
    })
}

fn normalize_title(raw: &str) -> Result<String, TaskError> {
    let title = raw.trim();
    if title.is_empty() {
        return Err(TaskError::invalid("title must not be empty"));
    }
    if title.chars().count() > TITLE_MAX_CHARS {
        return Err(TaskError::invalid(format!(
            "title is longer than {TITLE_MAX_CHARS} characters"
        )));
    }
    Ok(title.to_string())
}

fn check_priority(priority: u8) -> Result<u8, TaskError> {
    if priority > PRIORITY_MAX {
        return Err(TaskError::invalid(format!(
            "priority must be 0..={PRIORITY_MAX}"
        )));
    }
    Ok(priority)
}

fn normalize_assignee(assignee: Assignee) -> Result<Assignee, TaskError> {
    match assignee {
        Assignee::Session { session_id } => {
            let session_id = session_id.trim();
            if session_id.is_empty() {
                return Err(TaskError::invalid("assignee session id must not be empty"));
            }
            Ok(Assignee::Session {
                session_id: session_id.to_string(),
            })
        }
        other => Ok(other),
    }
}

fn assignee_columns(assignee: &Assignee) -> (&'static str, Option<&str>) {
    match assignee {
        Assignee::None => ("none", None),
        Assignee::Human => ("human", None),
        Assignee::Session { session_id } => ("session", Some(session_id.as_str())),
    }
}

fn actor_json(actor: &Actor) -> Result<String, TaskError> {
    serde_json::to_string(actor).map_err(TaskError::storage)
}

fn append_history(
    tx: &Transaction<'_>,
    task_id: &str,
    action: HistoryAction,
    actor: &Actor,
    changes: &[FieldChange],
    at: &str,
) -> Result<(), TaskError> {
    let changes = serde_json::to_string(changes).map_err(TaskError::storage)?;
    tx.execute(
        "INSERT INTO task_history (task_id, action, actor, changes, at) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![task_id, action.as_str(), actor_json(actor)?, changes, at],
    )?;
    Ok(())
}

fn load_task(conn: &Connection, id: &str) -> Result<Task, TaskError> {
    conn.query_row(
        &format!("SELECT {TASK_COLUMNS} FROM tasks WHERE id = ?1"),
        params![id],
        read_task,
    )
    .optional()?
    .unwrap_or_else(|| Err(TaskError::NotFound { id: id.into() }))
}

/// Row → task. Decoding failures of stored values surface as storage errors
/// (the inner `Result`), not as SQLite errors.
fn read_task(row: &Row<'_>) -> rusqlite::Result<Result<Task, TaskError>> {
    let seq: i64 = row.get(1)?;
    let status: String = row.get(3)?;
    let assignee_kind: String = row.get(5)?;
    let assignee_session: Option<String> = row.get(6)?;
    let source: String = row.get(7)?;
    let created_by: String = row.get(9)?;
    let decode = || -> Result<Task, TaskError> {
        Ok(Task {
            id: row.get(0)?,
            key: format!("T-{seq}"),
            seq,
            title: row.get(2)?,
            status: TaskStatus::parse(&status)
                .ok_or_else(|| TaskError::storage(format!("unknown status {status}")))?,
            priority: row.get(4)?,
            assignee: match (assignee_kind.as_str(), assignee_session) {
                ("none", _) => Assignee::None,
                ("human", _) => Assignee::Human,
                ("session", Some(session_id)) => Assignee::Session { session_id },
                (kind, _) => return Err(TaskError::storage(format!("bad assignee {kind}"))),
            },
            source: TaskSource::parse(&source)
                .ok_or_else(|| TaskError::storage(format!("unknown source {source}")))?,
            external_id: row.get(8)?,
            created_by: serde_json::from_str(&created_by).map_err(TaskError::storage)?,
            created_at: row.get(10)?,
            updated_at: row.get(11)?,
            version: row.get(12)?,
        })
    };
    Ok(decode())
}
