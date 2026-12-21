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

use super::graph;
use super::types::*;

/// Ordered schema steps; `PRAGMA user_version` records how many have run.
/// Append new steps, never edit a shipped one.
pub(super) const MIGRATIONS: &[&str] = &[
    r#"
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
"#,
    r#"
CREATE TABLE task_worktrees (
    task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    base_branch TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"#,
    r#"
ALTER TABLE tasks ADD COLUMN cleanup TEXT;
"#,
    r#"
ALTER TABLE task_worktrees ADD COLUMN owned INTEGER NOT NULL DEFAULT 0;
"#,
    r#"
ALTER TABLE tasks DROP COLUMN priority;
"#,
    // ADR 0010: the project-wide change record. Every row of `task_history`
    // has a ledger twin written in the same transaction; existing history is
    // backfilled in its original order.
    r#"
CREATE TABLE ledger (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    payload TEXT NOT NULL,
    at TEXT NOT NULL
);
CREATE INDEX ledger_task ON ledger(task_id, seq);
INSERT INTO ledger (task_id, kind, actor, payload, at)
    SELECT task_id, action, actor, changes, at FROM task_history ORDER BY id;
"#,
    // ADR 0010: a task session records where it was cut from (sequence N and
    // base commit C) and the change-record cursor it has read up to. NULL on
    // rows that never had a snapshot start (assigned existing sessions).
    r#"
ALTER TABLE task_worktrees ADD COLUMN start_seq INTEGER;
ALTER TABLE task_worktrees ADD COLUMN base_commit TEXT;
ALTER TABLE task_worktrees ADD COLUMN cursor INTEGER;
"#,
    // BOR-241: a flagged breakdown (JSON `BreakdownFlag`), NULL when none.
    r#"
ALTER TABLE tasks ADD COLUMN breakdown_flag TEXT;
"#,
    // BOR-239: handoff note written at land time, plus the host-recorded land
    // commit and touched files from the actual land diff.
    r#"
ALTER TABLE tasks ADD COLUMN handoff_note TEXT;
ALTER TABLE tasks ADD COLUMN land_commit TEXT;
ALTER TABLE tasks ADD COLUMN land_touched_files TEXT;
"#,
    // BOR-238: project spec state, task spec references & drift flag, and
    // per-session pinned spec revision (also closes BOR-240's spec pin).
    r#"
CREATE TABLE spec_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL,
    sections_json TEXT NOT NULL,
    last_changed_sections TEXT NOT NULL,
    last_summary TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
ALTER TABLE tasks ADD COLUMN spec_refs TEXT;
ALTER TABLE tasks ADD COLUMN spec_revision INTEGER;
ALTER TABLE tasks ADD COLUMN spec_drift INTEGER NOT NULL DEFAULT 0;
ALTER TABLE task_worktrees ADD COLUMN spec_revision INTEGER;
"#,
    // BOR-245: host notices queued for task sessions, and each session's
    // effective scope (declared area, observed files, spec sections read).
    r#"
CREATE TABLE task_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    task_id TEXT,
    kind TEXT NOT NULL,
    dedup TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    UNIQUE (session_id, dedup)
);
CREATE INDEX task_inbox_pending ON task_inbox(session_id, delivered_at);
ALTER TABLE task_worktrees ADD COLUMN declared_area TEXT;
ALTER TABLE task_worktrees ADD COLUMN observed_files TEXT;
ALTER TABLE task_worktrees ADD COLUMN spec_reads TEXT;
ALTER TABLE task_worktrees ADD COLUMN scope_noticed TEXT;
"#,
    // BOR-242: what a dependent expects from one blocker, and when a
    // blocker's handoff last changed it.
    r#"
ALTER TABLE task_blockers ADD COLUMN contract TEXT;
ALTER TABLE task_blockers ADD COLUMN contract_changed_at TEXT;
"#,
    // BOR-246: a fix task names the done task it fixes (`fixes: T-n`).
    r#"
ALTER TABLE tasks ADD COLUMN fixes_id TEXT;
"#,
    // BOR-248: session mailbox; an intent with files and an expiry is a
    // soft claim.
    r#"
CREATE TABLE task_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_session TEXT NOT NULL,
    from_task_id TEXT,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    files TEXT,
    reply_to INTEGER,
    broadcast INTEGER NOT NULL DEFAULT 0,
    dedup TEXT NOT NULL,
    expires_at TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX task_messages_from ON task_messages(from_session, created_at);
CREATE TABLE task_message_recipients (
    message_id INTEGER NOT NULL REFERENCES task_messages(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    task_id TEXT,
    PRIMARY KEY (message_id, session_id)
);
CREATE INDEX task_message_recipients_session ON task_message_recipients(session_id);
"#,
];

pub const SCHEMA_VERSION: i64 = MIGRATIONS.len() as i64;

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

const TASK_COLUMNS: &str = "t.id, t.seq, t.title, t.status, t.assignee_kind, \
     t.assignee_session_id, t.source, t.external_id, t.created_by, t.created_at, t.updated_at, \
     t.version, t.parent_id, t.claim_session_id, t.claim_at, t.land_state, t.cleanup, \
     w.session_id, w.branch, w.base_branch, t.breakdown_flag, t.handoff_note, \
     t.spec_refs, t.spec_revision, t.spec_drift, t.fixes_id";

/// Tasks with their recorded task worktree, if any.
const TASK_FROM: &str = "tasks t LEFT JOIN task_worktrees w ON w.task_id = t.id";

pub struct TaskStore {
    conn: Connection,
}

/// Options of one claim; see [`TaskStore::claim_with`].
pub struct ClaimRequest<'a> {
    pub claimant: &'a str,
    pub actor: &'a Actor,
    pub preclaim_by: Option<&'a str>,
    pub worktree: Option<&'a NewTaskWorktree>,
}

/// The worktree half of a task session start, stored with its claim.
#[derive(Debug, Clone)]
pub struct NewTaskWorktree {
    pub worktree_path: String,
    pub branch: String,
    pub base_branch: String,
    /// `task_start_session` created the worktree and its session, so finish
    /// cleanup may archive and collect them. `false` for an existing session
    /// handed the task (Assign to session…): recorded for land only.
    pub owned: bool,
    /// Sequence N and base commit C the worktree was cut from; `None` when
    /// the session was assigned to an existing worktree.
    pub start: Option<StartPoint>,
}

/// Where a task session's worktree was cut from: the change-record sequence
/// N read at start and the base commit C that N corresponds to (ADR 0010).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartPoint {
    pub seq: i64,
    pub base_commit: String,
}

/// A task session's start point and how far it has read the change record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCursor {
    pub start: StartPoint,
    /// Last change-record sequence the session has seen; begins at `start.seq`.
    pub cursor: i64,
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

    pub(super) fn init(conn: Connection) -> Result<Self, TaskError> {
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
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {TASK_COLUMNS} FROM {TASK_FROM} ORDER BY t.seq"
        ))?;
        let rows = stmt.query_map([], read_task)?;
        let mut tasks = rows.map(|row| row?).collect::<Result<Vec<_>, _>>()?;
        fill_blockers(&self.conn, &mut tasks, None)?;
        Ok(tasks)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn get(&self, id: &str) -> Result<Task, TaskError> {
        load_task(&self.conn, id)
    }

    pub fn create(&mut self, actor: &Actor, input: NewTask) -> Result<Task, TaskError> {
        let tx = self.write_tx()?;
        let task = create_in(&tx, actor, input)?;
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
        let tx = self.write_tx()?;
        let task = update_in(&tx, actor, id, Some(expected_version), patch)?;
        tx.commit()?;
        Ok(task)
    }

    /// Deletes the task and detaches its children and dependents, each of
    /// which gets a version bump and a history row. Returns those other ids.
    pub fn delete(
        &mut self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
    ) -> Result<Vec<String>, TaskError> {
        let tx = self.write_tx()?;
        let current = load_task(&tx, id)?;
        check_version(&current, expected_version)?;
        let now = now();
        let mut affected = Vec::new();
        for child in ids_where(
            &tx,
            "SELECT id FROM tasks WHERE parent_id = ?1 ORDER BY seq",
            id,
        )? {
            let changes = [change("parent", json!(current.key), Value::Null)];
            bump(&tx, &child, &now)?;
            append_history(&tx, &child, HistoryAction::Updated, actor, &changes, &now)?;
            affected.push(child);
        }
        let dependents = ids_where(
            &tx,
            "SELECT b.task_id FROM task_blockers b JOIN tasks t ON t.id = b.task_id \
             WHERE b.blocker_id = ?1 ORDER BY t.seq",
            id,
        )?;
        for dependent in dependents {
            let changes = [change("blocker", json!(current.key), Value::Null)];
            bump(&tx, &dependent, &now)?;
            append_history(
                &tx,
                &dependent,
                HistoryAction::Updated,
                actor,
                &changes,
                &now,
            )?;
            if !affected.contains(&dependent) {
                affected.push(dependent);
            }
        }
        // Foreign keys null the children's parent and drop blocker rows.
        tx.execute("DELETE FROM tasks WHERE id = ?1", params![id])?;
        let changes = vec![
            change("key", json!(current.key), Value::Null),
            change("title", json!(current.title), Value::Null),
        ];
        append_history(&tx, id, HistoryAction::Deleted, actor, &changes, &now)?;
        tx.commit()?;
        Ok(affected)
    }

    /// Marks `id` as blocked by `blocker_id`. Both live in this project's
    /// store; self-blocks and cycles are rejected. Adding an existing blocker
    /// changes nothing.
    pub fn add_blocker(
        &mut self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        blocker_id: &str,
    ) -> Result<Task, TaskError> {
        let tx = self.write_tx()?;
        let task = add_blocker_in(&tx, actor, id, Some(expected_version), blocker_id)?;
        tx.commit()?;
        Ok(task)
    }

    /// Removes one blocker relation; removing an absent one changes nothing.
    pub fn remove_blocker(
        &mut self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        blocker_id: &str,
    ) -> Result<Task, TaskError> {
        let tx = self.write_tx()?;
        let task = remove_blocker_in(&tx, actor, id, Some(expected_version), blocker_id)?;
        tx.commit()?;
        Ok(task)
    }

    /// Sets or clears the parent. Parents are one level deep: the new parent
    /// must not have a parent, and `id` must not have children.
    pub fn set_parent(
        &mut self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        parent_id: Option<&str>,
    ) -> Result<Task, TaskError> {
        let tx = self.write_tx()?;
        let task = set_parent_in(&tx, actor, id, Some(expected_version), parent_id)?;
        tx.commit()?;
        Ok(task)
    }

    /// Splits an open top-level task into subtasks (BOR-241).
    #[cfg_attr(not(test), allow(dead_code))] // the agent path calls graph::*_in in its own transaction
    pub fn split(
        &mut self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        subtasks: Vec<NewTask>,
    ) -> Result<graph::Split, TaskError> {
        let tx = self.write_tx()?;
        let out = graph::split_in(&tx, actor, id, expected_version, subtasks)?;
        tx.commit()?;
        Ok(out)
    }

    /// Creates a task that waits for `id` (BOR-241).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn follow_up(
        &mut self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        input: NewTask,
    ) -> Result<graph::FollowUp, TaskError> {
        let tx = self.write_tx()?;
        let out = graph::follow_up_in(&tx, actor, id, expected_version, input)?;
        tx.commit()?;
        Ok(out)
    }

    /// Flags `id`'s breakdown as wrong and creates its re-plan task (BOR-241).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn flag_breakdown(
        &mut self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        reason: &str,
    ) -> Result<graph::FlaggedBreakdown, TaskError> {
        let tx = self.write_tx()?;
        let out = graph::flag_breakdown_in(&tx, actor, id, expected_version, reason)?;
        tx.commit()?;
        Ok(out)
    }

    /// Makes `session_id` the task's one executing session and assignee.
    ///
    /// The check and the write share one IMMEDIATE transaction, so of two
    /// racing claims (any connection, any process) exactly one wins and the
    /// other sees `already_claimed`. A claim whose session is not live per
    /// `live` counts as absent and is taken over.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn claim(
        &mut self,
        session_id: &str,
        id: &str,
        live: &dyn SessionLiveness,
    ) -> Result<Task, TaskError> {
        let actor = Actor::Session {
            session_id: session_id.trim().into(),
        };
        self.claim_with(
            ClaimRequest {
                claimant: session_id,
                actor: &actor,
                preclaim_by: None,
                worktree: None,
            },
            id,
            live,
        )
    }

    /// [`Self::claim`] with the full set of options: who is recorded as
    /// acting, the session whose in-review blockers count as released (see
    /// [`blocker_released_for`]), and the worktree a task session was started
    /// in, recorded in the same transaction.
    pub fn claim_with(
        &mut self,
        req: ClaimRequest<'_>,
        id: &str,
        live: &dyn SessionLiveness,
    ) -> Result<Task, TaskError> {
        let session_id = req.claimant.trim();
        if session_id.is_empty() {
            return Err(TaskError::invalid("session id must not be empty"));
        }
        let tx = self.write_tx()?;
        let current = load_task(&tx, id)?;
        if check_claimable(&tx, &current, session_id, req.preclaim_by, live)? {
            return Ok(current);
        }

        let now = now();
        let assignee = Assignee::Session {
            session_id: session_id.into(),
        };
        let written = tx.execute(
            "UPDATE tasks SET claim_session_id = ?2, claim_at = ?3, assignee_kind = 'session', \
             assignee_session_id = ?2, updated_at = ?3, version = version + 1 \
             WHERE id = ?1 AND version = ?4",
            params![id, session_id, now, current.version],
        )?;
        if written != 1 {
            return Err(TaskError::storage(format!("claim of {id} lost its row")));
        }
        let mut changes = vec![change(
            "claim",
            current.claim.as_ref().map_or(Value::Null, claim_json),
            json!({ "sessionId": session_id }),
        )];
        if current.assignee != assignee {
            changes.push(change("assignee", json!(current.assignee), json!(assignee)));
        }
        // A worktree recorded for an earlier claimant (a stale claim taken
        // over, or a claim ended by reassignment) stays recorded, so its
        // finish cleanup still finds it; only a new task worktree replaces it,
        // and the history names the one replaced.
        if let Some(wt) = req.worktree {
            let replaced = current.worktree.as_ref().map_or(Value::Null, |old| {
                json!({ "branch": old.branch, "base": old.base_branch, "sessionId": old.session_id })
            });
            // The area a previous session declared still describes the task.
            let declared_area: Option<String> = tx
                .query_row(
                    "SELECT declared_area FROM task_worktrees WHERE task_id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
            tx.execute("DELETE FROM task_worktrees WHERE task_id = ?1", params![id])?;
            let (start_seq, base_commit) = match &wt.start {
                Some(start) => (Some(start.seq), Some(start.base_commit.as_str())),
                None => (None, None),
            };
            let pinned_spec = super::spec::current_spec_revision_in(&tx)?;
            tx.execute(
                "INSERT INTO task_worktrees (task_id, session_id, worktree_path, branch, \
                 base_branch, created_at, owned, start_seq, base_commit, cursor, spec_revision, \
                 declared_area) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?8, ?10, ?11)",
                params![
                    id,
                    session_id,
                    wt.worktree_path,
                    wt.branch,
                    wt.base_branch,
                    now,
                    wt.owned,
                    start_seq,
                    base_commit,
                    pinned_spec,
                    declared_area,
                ],
            )?;
            changes.push(change(
                "branch",
                replaced,
                json!({ "branch": wt.branch, "base": wt.base_branch }),
            ));
        }
        append_history(&tx, id, HistoryAction::Claimed, req.actor, &changes, &now)?;
        let task = load_task(&tx, id)?;
        tx.commit()?;
        Ok(task)
    }

    /// The claim checks without writing: what [`Self::claim_with`] would say
    /// for `claimant` right now. A task session start runs this before it
    /// creates anything, so the common refusals leave nothing to roll back.
    pub fn check_claim(
        &self,
        claimant: &str,
        preclaim_by: Option<&str>,
        id: &str,
        live: &dyn SessionLiveness,
    ) -> Result<Task, TaskError> {
        let current = load_task(&self.conn, id)?;
        check_claimable(&self.conn, &current, claimant, preclaim_by, live)?;
        Ok(current)
    }

    /// Ends the claim. Only the claiming session or the user may release; a
    /// session assignee equal to the claimant is cleared too. No claim → no write.
    pub fn release(&mut self, actor: &Actor, id: &str) -> Result<Task, TaskError> {
        self.release_if(actor, id, None)
    }

    /// Undoes a task session start: releases the claim only while `claimant`
    /// still holds it (a later claimant is left alone) and forgets the
    /// recorded worktree. Recorded as the starting actor.
    pub fn release_start(
        &mut self,
        actor: &Actor,
        id: &str,
        claimant: &str,
    ) -> Result<Task, TaskError> {
        self.release_if(actor, id, Some(claimant))
    }

    fn release_if(
        &mut self,
        actor: &Actor,
        id: &str,
        only_claimant: Option<&str>,
    ) -> Result<Task, TaskError> {
        let tx = self.write_tx()?;
        let current = load_task(&tx, id)?;
        let Some(claim) = current.claim.clone() else {
            return Ok(current);
        };
        if let Some(only) = only_claimant {
            if claim.session_id != only {
                return Ok(current);
            }
        } else if let Actor::Session { session_id } = actor {
            if *session_id != claim.session_id {
                return Err(TaskError::AlreadyClaimed {
                    id: id.into(),
                    session_id: claim.session_id,
                });
            }
        }
        tx.execute(
            "DELETE FROM task_worktrees WHERE task_id = ?1 AND session_id = ?2",
            params![id, claim.session_id],
        )?;
        let claimant = Assignee::Session {
            session_id: claim.session_id.clone(),
        };
        let mut changes = vec![change("claim", claim_json(&claim), Value::Null)];
        let assignee = if current.assignee == claimant {
            changes.push(change("assignee", json!(claimant), json!(Assignee::None)));
            Assignee::None
        } else {
            current.assignee.clone()
        };
        let (assignee_kind, assignee_session) = assignee_columns(&assignee);
        let now = now();
        tx.execute(
            "UPDATE tasks SET claim_session_id = NULL, claim_at = NULL, assignee_kind = ?2, \
             assignee_session_id = ?3, updated_at = ?4, version = version + 1 WHERE id = ?1",
            params![id, assignee_kind, assignee_session, now],
        )?;
        append_history(&tx, id, HistoryAction::Released, actor, &changes, &now)?;
        let task = load_task(&tx, id)?;
        tx.commit()?;
        Ok(task)
    }

    /// The ready task a session should pick up next: unclaimed (or claimed by
    /// a dead session), oldest first. Reads only; the caller claims it.
    pub fn next(&self, live: &dyn SessionLiveness) -> Result<Option<Task>, TaskError> {
        let mut tasks = self.list()?;
        annotate_stale(&mut tasks, live);
        Ok(tasks
            .into_iter()
            .filter(|t| t.is_ready() && t.claim.as_ref().is_none_or(|c| c.stale))
            .min_by(|a, b| {
                a.created_at
                    .cmp(&b.created_at)
                    .then_with(|| a.seq.cmp(&b.seq))
            }))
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

    /// The sequence number of the newest ledger entry, `0` for an empty record.
    pub fn ledger_head(&self) -> Result<i64, TaskError> {
        Ok(self
            .conn
            .query_row("SELECT COALESCE(MAX(seq), 0) FROM ledger", [], |row| {
                row.get(0)
            })?)
    }

    /// The start point and cursor of the task session worktree for `id`;
    /// `None` when the worktree has no snapshot start.
    #[cfg_attr(not(test), allow(dead_code))] // first callers: BOR-243 / BOR-244
    pub fn session_cursor(&self, id: &str) -> Result<Option<SessionCursor>, TaskError> {
        Ok(self
            .conn
            .query_row(
                "SELECT start_seq, base_commit, cursor FROM task_worktrees \
                 WHERE task_id = ?1 AND start_seq IS NOT NULL",
                params![id],
                |row| {
                    Ok(SessionCursor {
                        start: StartPoint {
                            seq: row.get(0)?,
                            base_commit: row.get(1)?,
                        },
                        cursor: row.get(2)?,
                    })
                },
            )
            .optional()?)
    }

    /// Up to `limit` ledger entries with a sequence number after `after`,
    /// oldest first (ADR 0010: a session reads what it has not seen yet).
    #[cfg_attr(not(test), allow(dead_code))] // first callers: BOR-240 / BOR-243
    pub fn ledger_after(&self, after: i64, limit: i64) -> Result<Vec<LedgerEntry>, TaskError> {
        let mut stmt = self.conn.prepare(
            "SELECT seq, task_id, kind, actor, payload, at FROM ledger \
             WHERE seq > ?1 ORDER BY seq LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![after, limit], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })?;
        rows.map(|row| {
            let (seq, task_id, kind, actor, payload, at) = row?;
            Ok(LedgerEntry {
                seq,
                task_id,
                kind,
                actor: serde_json::from_str(&actor).map_err(TaskError::storage)?,
                payload: serde_json::from_str(&payload).map_err(TaskError::storage)?,
                at,
            })
        })
        .collect()
    }

    /// The worktree recorded when a task session was started for `id`.
    pub fn task_worktree(&self, id: &str) -> Result<Option<TaskWorktree>, TaskError> {
        Ok(self
            .conn
            .query_row(
                "SELECT task_id, session_id, worktree_path, branch, base_branch, created_at, \
                 owned FROM task_worktrees WHERE task_id = ?1",
                params![id],
                |r| {
                    Ok(TaskWorktree {
                        task_id: r.get(0)?,
                        session_id: r.get(1)?,
                        worktree_path: r.get(2)?,
                        branch: r.get(3)?,
                        base_branch: r.get(4)?,
                        created_at: r.get(5)?,
                        owned: r.get(6)?,
                    })
                },
            )
            .optional()?)
    }

    pub(super) fn write_tx(&mut self) -> Result<Transaction<'_>, TaskError> {
        Ok(self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?)
    }

    pub(super) fn conn(&self) -> &Connection {
        &self.conn
    }
}

// Write cores. Each runs inside the caller's IMMEDIATE transaction, so the
// agent path can compose several of them (plus the Done gate) into one commit.
// `expected_version: None` skips the version check for a step that follows an
// already-checked one in the same transaction.

pub(super) fn create_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    input: NewTask,
) -> Result<Task, TaskError> {
    let title = normalize_title(&input.title)?;
    let status = input.status.unwrap_or(TaskStatus::Todo);
    let assignee = normalize_assignee(input.assignee.unwrap_or(Assignee::None))?;
    let (assignee_kind, assignee_session) = assignee_columns(&assignee);
    let id = uuid::Uuid::new_v4().to_string();
    let now = now();
    let created_by = actor_json(actor)?;

    let seq: i64 = tx.query_row("SELECT value FROM meta WHERE key = 'next_seq'", [], |r| {
        r.get(0)
    })?;
    tx.execute(
        "UPDATE meta SET value = ?1 WHERE key = 'next_seq'",
        params![seq + 1],
    )?;
    let spec_refs_json = input
        .spec_refs
        .as_ref()
        .filter(|r| !r.is_empty())
        .map(serde_json::to_string)
        .transpose()
        .map_err(TaskError::storage)?;
    tx.execute(
        "INSERT INTO tasks (id, seq, title, status, assignee_kind, \
         assignee_session_id, source, external_id, created_by, created_at, updated_at, version, \
         spec_refs, spec_revision) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, ?9, ?9, 1, ?10, ?11)",
        params![
            id,
            seq,
            title,
            status.as_str(),
            assignee_kind,
            assignee_session,
            TaskSource::Local.as_str(),
            created_by,
            now,
            spec_refs_json,
            input.spec_revision,
        ],
    )?;
    let changes = vec![
        change("title", Value::Null, json!(title)),
        change("status", Value::Null, json!(status)),
        change("assignee", Value::Null, json!(assignee)),
    ];
    append_history(tx, &id, HistoryAction::Created, actor, &changes, &now)?;
    load_task(tx, &id)
}

/// Field patch. `extra` history changes (the Done gate's record) ride on the
/// same history row and force a write even when no field changes.
pub(super) fn update_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    id: &str,
    expected_version: Option<i64>,
    patch: TaskPatch,
) -> Result<Task, TaskError> {
    update_with_record(tx, actor, id, expected_version, patch, Vec::new())
}

pub(super) fn update_with_record(
    tx: &Transaction<'_>,
    actor: &Actor,
    id: &str,
    expected_version: Option<i64>,
    patch: TaskPatch,
    extra: Vec<FieldChange>,
) -> Result<Task, TaskError> {
    let title = patch.title.as_deref().map(normalize_title).transpose()?;
    let assignee = patch.assignee.map(normalize_assignee).transpose()?;

    let current = load_task(tx, id)?;
    if let Some(expected) = expected_version {
        check_version(&current, expected)?;
    }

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
    if let Some(assignee) = assignee.filter(|a| *a != current.assignee) {
        changes.push(change("assignee", json!(current.assignee), json!(assignee)));
        next.assignee = assignee;
    }
    // Handing the task to anyone but the claimant ends the claim.
    if let Some(claim) = &current.claim {
        let claimant = Assignee::Session {
            session_id: claim.session_id.clone(),
        };
        if next.assignee != claimant {
            changes.push(change("claim", claim_json(claim), Value::Null));
            next.claim = None;
        }
    }
    changes.extend(extra);
    if changes.is_empty() {
        return Ok(current);
    }

    let now = now();
    let (assignee_kind, assignee_session) = assignee_columns(&next.assignee);
    let (claim_session, claim_at) = match &next.claim {
        Some(claim) => (
            Some(claim.session_id.as_str()),
            Some(claim.claimed_at.as_str()),
        ),
        None => (None, None),
    };
    // A reopened task has nothing left over from finishing it.
    let reopened = !next.status.is_finished();
    tx.execute(
        "UPDATE tasks SET title = ?2, status = ?3, assignee_kind = ?4, \
         assignee_session_id = ?5, updated_at = ?6, claim_session_id = ?7, claim_at = ?8, \
         cleanup = CASE WHEN ?9 THEN NULL ELSE cleanup END, \
         version = version + 1 WHERE id = ?1",
        params![
            id,
            next.title,
            next.status.as_str(),
            assignee_kind,
            assignee_session,
            now,
            claim_session,
            claim_at,
            reopened,
        ],
    )?;
    append_history(tx, id, HistoryAction::Updated, actor, &changes, &now)?;
    load_task(tx, id)
}

pub(super) fn add_blocker_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    id: &str,
    expected_version: Option<i64>,
    blocker_id: &str,
) -> Result<Task, TaskError> {
    let current = load_task(tx, id)?;
    if let Some(expected) = expected_version {
        check_version(&current, expected)?;
    }
    if blocker_id == id {
        return Err(TaskError::invalid(format!(
            "{} cannot block itself",
            current.key
        )));
    }
    let blocker_key = task_key(tx, blocker_id)?;
    if current.blocked_by.iter().any(|b| b == blocker_id) {
        return Ok(current);
    }
    if depends_on(tx, blocker_id, id)? {
        return Err(TaskError::invalid(format!(
            "{blocker_key} already waits on {}; blocking would create a cycle",
            current.key
        )));
    }
    let now = now();
    tx.execute(
        "INSERT INTO task_blockers (task_id, blocker_id, created_at) VALUES (?1, ?2, ?3)",
        params![id, blocker_id, now],
    )?;
    bump(tx, id, &now)?;
    let changes = [change("blocker", Value::Null, json!(blocker_key))];
    append_history(tx, id, HistoryAction::Updated, actor, &changes, &now)?;
    load_task(tx, id)
}

pub(super) fn remove_blocker_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    id: &str,
    expected_version: Option<i64>,
    blocker_id: &str,
) -> Result<Task, TaskError> {
    let current = load_task(tx, id)?;
    if let Some(expected) = expected_version {
        check_version(&current, expected)?;
    }
    if !current.blocked_by.iter().any(|b| b == blocker_id) {
        return Ok(current);
    }
    let blocker_key = task_key(tx, blocker_id)?;
    let now = now();
    tx.execute(
        "DELETE FROM task_blockers WHERE task_id = ?1 AND blocker_id = ?2",
        params![id, blocker_id],
    )?;
    bump(tx, id, &now)?;
    let changes = [change("blocker", json!(blocker_key), Value::Null)];
    append_history(tx, id, HistoryAction::Updated, actor, &changes, &now)?;
    load_task(tx, id)
}

pub(super) fn set_parent_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    id: &str,
    expected_version: Option<i64>,
    parent_id: Option<&str>,
) -> Result<Task, TaskError> {
    let current = load_task(tx, id)?;
    if let Some(expected) = expected_version {
        check_version(&current, expected)?;
    }
    if current.parent_id.as_deref() == parent_id {
        return Ok(current);
    }
    let to_key = match parent_id {
        None => None,
        Some(parent_id) => {
            if parent_id == id {
                return Err(TaskError::invalid(format!(
                    "{} cannot be its own parent",
                    current.key
                )));
            }
            let parent = load_task(tx, parent_id)?;
            if parent.parent_id.is_some() {
                return Err(TaskError::invalid(format!(
                    "{} is a child task; parents are one level deep",
                    parent.key
                )));
            }
            let has_children: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM tasks WHERE parent_id = ?1)",
                params![id],
                |r| r.get(0),
            )?;
            if has_children {
                return Err(TaskError::invalid(format!(
                    "{} has child tasks; parents are one level deep",
                    current.key
                )));
            }
            Some(parent.key)
        }
    };
    let from_key = current
        .parent_id
        .as_deref()
        .map(|p| task_key(tx, p))
        .transpose()?;
    let now = now();
    tx.execute(
        "UPDATE tasks SET parent_id = ?2, updated_at = ?3, version = version + 1 WHERE id = ?1",
        params![id, parent_id, now],
    )?;
    let changes = [change("parent", json!(from_key), json!(to_key))];
    append_history(tx, id, HistoryAction::Updated, actor, &changes, &now)?;
    load_task(tx, id)
}

/// A task key (`T-12`, any case) or a task id → the id. Agents may pass either.
pub(super) fn resolve_ref(conn: &Connection, raw: &str) -> Result<String, TaskError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(TaskError::invalid("task key or id is required"));
    }
    let seq = raw
        .strip_prefix("T-")
        .or_else(|| raw.strip_prefix("t-"))
        .and_then(|n| n.parse::<i64>().ok());
    let found = match seq {
        Some(seq) => conn
            .query_row("SELECT id FROM tasks WHERE seq = ?1", params![seq], |r| {
                r.get::<_, String>(0)
            })
            .optional()?,
        None => conn
            .query_row("SELECT id FROM tasks WHERE id = ?1", params![raw], |r| {
                r.get::<_, String>(0)
            })
            .optional()?,
    };
    found.ok_or_else(|| TaskError::NotFound { id: raw.into() })
}

/// Tasks that become ready once `id` is finished: dependents of `id` that
/// are themselves unfinished and not assigned to the user, and whose every
/// other blocker is already finished. Empty when `id` is already finished
/// (it blocked nothing). Reads only; works before or after the status write.
pub(super) fn ready_after(conn: &Connection, id: &str) -> Result<Vec<Task>, TaskError> {
    let task = load_task(conn, id)?;
    if task.status.is_finished() {
        return Ok(Vec::new());
    }
    let dependents = ids_where(
        conn,
        "SELECT b.task_id FROM task_blockers b JOIN tasks t ON t.id = b.task_id \
         WHERE b.blocker_id = ?1 ORDER BY t.seq",
        id,
    )?;
    let mut ready = Vec::new();
    for dependent in dependents {
        let dep = load_task(conn, &dependent)?;
        if dep.status.is_finished() || dep.assignee == Assignee::Human {
            continue;
        }
        let mut others_finished = true;
        for blocker in dep.blocked_by.iter().filter(|b| b.as_str() != id) {
            let status: String = conn.query_row(
                "SELECT status FROM tasks WHERE id = ?1",
                params![blocker],
                |r| r.get(0),
            )?;
            if !TaskStatus::parse(&status).is_some_and(TaskStatus::is_finished) {
                others_finished = false;
                break;
            }
        }
        if others_finished {
            ready.push(dep);
        }
    }
    Ok(ready)
}

pub(super) fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub(super) fn change(field: &str, from: Value, to: Value) -> FieldChange {
    FieldChange {
        field: field.into(),
        from,
        to,
    }
}

pub(super) fn check_version(task: &Task, expected: i64) -> Result<(), TaskError> {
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

pub(super) fn assignee_columns(assignee: &Assignee) -> (&'static str, Option<&str>) {
    match assignee {
        Assignee::None => ("none", None),
        Assignee::Human => ("human", None),
        Assignee::Session { session_id } => ("session", Some(session_id.as_str())),
    }
}

pub(super) fn actor_json(actor: &Actor) -> Result<String, TaskError> {
    serde_json::to_string(actor).map_err(TaskError::storage)
}

/// Appends one task history row and its project ledger entry, in `tx`.
pub(super) fn append_history(
    tx: &Transaction<'_>,
    task_id: &str,
    action: HistoryAction,
    actor: &Actor,
    changes: &[FieldChange],
    at: &str,
) -> Result<(), TaskError> {
    let changes = serde_json::to_string(changes).map_err(TaskError::storage)?;
    let actor = actor_json(actor)?;
    tx.execute(
        "INSERT INTO task_history (task_id, action, actor, changes, at) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![task_id, action.as_str(), actor, changes, at],
    )?;
    append_ledger(tx, Some(task_id), action.as_str(), &actor, &changes, at)
}

/// Appends one entry to the project change record (ADR 0010). The sequence
/// number comes from `AUTOINCREMENT`, so writers serialized by `tx` never
/// share or reuse one.
pub(super) fn append_ledger(
    tx: &Transaction<'_>,
    task_id: Option<&str>,
    kind: &str,
    actor_json: &str,
    payload_json: &str,
    at: &str,
) -> Result<(), TaskError> {
    tx.execute(
        "INSERT INTO ledger (task_id, kind, actor, payload, at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![task_id, kind, actor_json, payload_json, at],
    )?;
    Ok(())
}

/// Sets each claim's `stale` flag from current session liveness.
pub fn annotate_stale(tasks: &mut [Task], live: &dyn SessionLiveness) {
    for claim in tasks.iter_mut().filter_map(|t| t.claim.as_mut()) {
        claim.stale = !live.is_session_live(&claim.session_id);
    }
}

/// The pre-claim rule, in one place: whether `blocker` no longer holds its
/// dependent back for a claim made on behalf of `preclaim_by`. A finished
/// blocker never does. An unfinished one is released only for the session
/// that claims it, only once that session moved it to `in_review`, and —
/// when it works in a task worktree — only once its branch is landed, so the
/// dependent's worktree starts from a base that has the blocker's work. A
/// worktree still recorded for an earlier claimant is not the caller's, so
/// it does not count. A finishing agent can thus start the work its task
/// unblocks before it closes it.
pub(super) fn blocker_released_for(blocker: &Task, preclaim_by: Option<&str>) -> bool {
    if blocker.status.is_finished() {
        return true;
    }
    let Some(caller) = preclaim_by else {
        return false;
    };
    blocker.status == TaskStatus::InReview
        && blocker
            .claim
            .as_ref()
            .is_some_and(|claim| claim.session_id == caller)
        && (blocker
            .worktree
            .as_ref()
            .is_none_or(|wt| wt.session_id != caller)
            || blocker.land_state == Some(LandState::Landed))
}

/// Shared by claim and its dry run. `Ok(true)`: `claimant` already holds it.
fn check_claimable(
    conn: &Connection,
    current: &Task,
    claimant: &str,
    preclaim_by: Option<&str>,
    live: &dyn SessionLiveness,
) -> Result<bool, TaskError> {
    if let Some(claim) = &current.claim {
        if claim.session_id == claimant {
            return Ok(true);
        }
        if live.is_session_live(&claim.session_id) {
            return Err(TaskError::AlreadyClaimed {
                id: current.id.clone(),
                session_id: claim.session_id.clone(),
            });
        }
    }
    if !claimable_ready(conn, current, preclaim_by)? {
        return Err(TaskError::NotReady {
            id: current.id.clone(),
            message: not_ready_reason(current),
        });
    }
    Ok(false)
}

/// [`Task::is_ready`], with blockers judged by [`blocker_released_for`].
fn claimable_ready(
    conn: &Connection,
    task: &Task,
    preclaim_by: Option<&str>,
) -> Result<bool, TaskError> {
    if task.is_ready() {
        return Ok(true);
    }
    if task.status.is_finished() || task.assignee == Assignee::Human || preclaim_by.is_none() {
        return Ok(false);
    }
    for blocker in &task.blocked_by {
        if !blocker_released_for(&load_task(conn, blocker)?, preclaim_by) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn not_ready_reason(task: &Task) -> String {
    if task.status.is_finished() {
        format!("{} is {}", task.key, task.status.as_str())
    } else if task.assignee == Assignee::Human {
        format!("{} is assigned to the user", task.key)
    } else {
        format!("{} has unfinished blockers", task.key)
    }
}

pub(super) fn claim_json(claim: &TaskClaim) -> Value {
    json!({ "sessionId": claim.session_id })
}

/// A related-task write: new version and timestamp, no field change of its own.
pub(super) fn bump(conn: &Connection, id: &str, now: &str) -> Result<(), TaskError> {
    conn.execute(
        "UPDATE tasks SET updated_at = ?2, version = version + 1 WHERE id = ?1",
        params![id, now],
    )?;
    Ok(())
}

pub(super) fn ids_where(conn: &Connection, sql: &str, id: &str) -> Result<Vec<String>, TaskError> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params![id], |r| r.get::<_, String>(0))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub(super) fn task_key(conn: &Connection, id: &str) -> Result<String, TaskError> {
    conn.query_row("SELECT seq FROM tasks WHERE id = ?1", params![id], |r| {
        r.get::<_, i64>(0)
    })
    .optional()?
    .map(|seq| format!("T-{seq}"))
    .ok_or_else(|| TaskError::NotFound { id: id.into() })
}

/// Whether `from` waits on `target`, directly or through other blockers.
fn depends_on(conn: &Connection, from: &str, target: &str) -> Result<bool, TaskError> {
    Ok(conn.query_row(
        "WITH RECURSIVE deps(id) AS ( \
             SELECT blocker_id FROM task_blockers WHERE task_id = ?1 \
             UNION \
             SELECT b.blocker_id FROM task_blockers b JOIN deps d ON b.task_id = d.id \
         ) SELECT EXISTS(SELECT 1 FROM deps WHERE id = ?2)",
        params![from, target],
        |r| r.get(0),
    )?)
}

/// Fills `blocked_by` / `blocked` from `task_blockers`, for one task id or all.
fn fill_blockers(
    conn: &Connection,
    tasks: &mut [Task],
    only: Option<&str>,
) -> Result<(), TaskError> {
    let sql = "SELECT b.task_id, b.blocker_id, t.status, b.contract, b.contract_changed_at \
               FROM task_blockers b JOIN tasks t ON t.id = b.blocker_id \
               WHERE ?1 IS NULL OR b.task_id = ?1 ORDER BY b.created_at, b.rowid";
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params![only], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<String>>(4)?,
        ))
    })?;
    let index: std::collections::HashMap<String, usize> = tasks
        .iter()
        .enumerate()
        .map(|(i, t)| (t.id.clone(), i))
        .collect();
    for row in rows {
        let (task_id, blocker_id, status, contract, changed_at) = row?;
        let Some(&i) = index.get(&task_id) else {
            continue;
        };
        let finished = TaskStatus::parse(&status).is_some_and(TaskStatus::is_finished);
        let task = &mut tasks[i];
        task.blocked |= !finished;
        if let Some(contract) = contract.filter(|c| !c.trim().is_empty()) {
            task.contracts.push(EdgeContract {
                blocker_id: blocker_id.clone(),
                contract,
                changed_at,
            });
        }
        task.blocked_by.push(blocker_id);
    }
    Ok(())
}

pub(super) fn load_task(conn: &Connection, id: &str) -> Result<Task, TaskError> {
    let task = conn
        .query_row(
            &format!("SELECT {TASK_COLUMNS} FROM {TASK_FROM} WHERE t.id = ?1"),
            params![id],
            read_task,
        )
        .optional()?
        .unwrap_or_else(|| Err(TaskError::NotFound { id: id.into() }))?;
    let mut one = [task];
    fill_blockers(conn, &mut one, Some(id))?;
    let [task] = one;
    Ok(task)
}

/// Row → task. Decoding failures of stored values surface as storage errors
/// (the inner `Result`), not as SQLite errors.
fn read_task(row: &Row<'_>) -> rusqlite::Result<Result<Task, TaskError>> {
    let seq: i64 = row.get(1)?;
    let status: String = row.get(3)?;
    let assignee_kind: String = row.get(4)?;
    let assignee_session: Option<String> = row.get(5)?;
    let source: String = row.get(6)?;
    let created_by: String = row.get(8)?;
    let claim_session: Option<String> = row.get(13)?;
    let claim_at: Option<String> = row.get(14)?;
    let land_state: Option<String> = row.get(15)?;
    let cleanup: Option<String> = row.get(16)?;
    let worktree_session: Option<String> = row.get(17)?;
    let worktree_branch: Option<String> = row.get(18)?;
    let worktree_base: Option<String> = row.get(19)?;
    let breakdown_flag: Option<String> = row.get(20)?;
    let handoff_note: Option<String> = row.get(21)?;
    let spec_refs: Option<String> = row.get(22)?;
    let spec_revision: Option<i64> = row.get(23)?;
    let spec_drift: bool = row.get::<_, i64>(24)? != 0;
    let fixes: Option<String> = row.get(25)?;
    let decode = || -> Result<Task, TaskError> {
        Ok(Task {
            id: row.get(0)?,
            key: format!("T-{seq}"),
            seq,
            title: row.get(2)?,
            status: TaskStatus::parse(&status)
                .ok_or_else(|| TaskError::storage(format!("unknown status {status}")))?,
            assignee: match (assignee_kind.as_str(), assignee_session) {
                ("none", _) => Assignee::None,
                ("human", _) => Assignee::Human,
                ("session", Some(session_id)) => Assignee::Session { session_id },
                (kind, _) => return Err(TaskError::storage(format!("bad assignee {kind}"))),
            },
            source: TaskSource::parse(&source)
                .ok_or_else(|| TaskError::storage(format!("unknown source {source}")))?,
            external_id: row.get(7)?,
            created_by: serde_json::from_str(&created_by).map_err(TaskError::storage)?,
            created_at: row.get(9)?,
            updated_at: row.get(10)?,
            version: row.get(11)?,
            parent_id: row.get(12)?,
            blocked_by: Vec::new(),
            contracts: Vec::new(),
            blocked: false,
            claim: claim_session.map(|session_id| TaskClaim {
                session_id,
                claimed_at: claim_at.unwrap_or_default(),
                stale: false,
            }),
            land_state: land_state
                .map(|raw| {
                    LandState::parse(&raw)
                        .ok_or_else(|| TaskError::storage(format!("unknown land state {raw}")))
                })
                .transpose()?,
            cleanup: cleanup
                .map(|raw| {
                    CleanupState::parse(&raw)
                        .ok_or_else(|| TaskError::storage(format!("unknown cleanup state {raw}")))
                })
                .transpose()?,
            worktree: match (worktree_session, worktree_branch, worktree_base) {
                (Some(session_id), Some(branch), Some(base_branch)) => Some(TaskBranch {
                    session_id,
                    branch,
                    base_branch,
                }),
                _ => None,
            },
            breakdown_flag: breakdown_flag
                .map(|raw| serde_json::from_str(&raw).map_err(TaskError::storage))
                .transpose()?,
            handoff_note: handoff_note
                .map(|raw| serde_json::from_str(&raw).map_err(TaskError::storage))
                .transpose()?,
            spec_refs: spec_refs
                .map(|raw| serde_json::from_str(&raw).map_err(TaskError::storage))
                .transpose()?
                .unwrap_or_default(),
            spec_revision,
            spec_drift,
            fixes,
        })
    };
    Ok(decode())
}
