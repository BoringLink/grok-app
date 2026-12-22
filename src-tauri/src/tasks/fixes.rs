//! Fix tasks (BOR-246, ADR 0010): a done task is never reopened. A defect
//! found after it landed gets a new task that records `fixes: T-n`. The fix
//! can block the fixed task's unstarted dependents in the same write; started
//! dependents are left alone and their sessions are told through the
//! `fix_opened` change-record entry on the fixed task.

use rusqlite::{params, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::agent::{check_session, key_index, row, AgentTaskRow, AgentWrite};
use super::store::{
    self, add_blocker_in, append_history, append_ledger, bump, change, create_in, ids_where,
    load_task, now, TaskStore,
};
use super::types::*;

/// What opening a fix wrote.
#[derive(Debug, Clone)]
pub struct OpenedFix {
    pub fixed: Task,
    pub fix: Task,
    /// Unstarted dependents the fix now blocks.
    pub blocked: Vec<Task>,
    /// Started dependents, told instead of blocked.
    pub started: Vec<Task>,
}

impl OpenedFix {
    /// Every task the write changed.
    pub fn changed(&self) -> Vec<String> {
        let mut ids = vec![self.fixed.id.clone(), self.fix.id.clone()];
        ids.extend(self.blocked.iter().map(|t| t.id.clone()));
        ids
    }
}

/// Opens a fix for done (or landed) `fixed_id`. `title` defaults to
/// `Fix T-n: <title>`.
pub(super) fn open_fix_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    fixed_id: &str,
    title: Option<&str>,
    block_dependents: bool,
) -> Result<OpenedFix, TaskError> {
    let fixed = load_task(tx, fixed_id)?;
    if fixed.status != TaskStatus::Done && fixed.land_state != Some(LandState::Landed) {
        return Err(TaskError::invalid(format!(
            "{} is {} and not landed; fix it in its own session instead of opening a fix",
            fixed.key,
            fixed.status.as_str()
        )));
    }
    let title = title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("Fix {}: {}", fixed.key, fixed.title));
    let fix = create_in(
        tx,
        actor,
        NewTask {
            title,
            ..Default::default()
        },
    )?;
    let at = now();
    tx.execute(
        "UPDATE tasks SET fixes_id = ?2 WHERE id = ?1",
        params![fix.id, fixed_id],
    )?;
    append_history(
        tx,
        &fix.id,
        HistoryAction::Updated,
        actor,
        &[change("fixes", Value::Null, json!(fixed.key))],
        &at,
    )?;

    let unstarted = ids_where(
        tx,
        "SELECT b.task_id FROM task_blockers b JOIN tasks t ON t.id = b.task_id \
         WHERE b.blocker_id = ?1 AND t.status IN ('backlog', 'todo') \
         AND t.claim_session_id IS NULL ORDER BY t.seq",
        fixed_id,
    )?;
    let started_ids = ids_where(
        tx,
        "SELECT b.task_id FROM task_blockers b JOIN tasks t ON t.id = b.task_id \
         WHERE b.blocker_id = ?1 AND t.status NOT IN ('done', 'canceled') \
         AND (t.status NOT IN ('backlog', 'todo') OR t.claim_session_id IS NOT NULL) \
         ORDER BY t.seq",
        fixed_id,
    )?;
    let blocked_ids = if block_dependents {
        for dependent in &unstarted {
            add_blocker_in(tx, actor, dependent, None, &fix.id)?;
        }
        unstarted
    } else {
        Vec::new()
    };

    bump(tx, fixed_id, &at)?;
    append_history(
        tx,
        fixed_id,
        HistoryAction::Updated,
        actor,
        &[change("fixedBy", Value::Null, json!(fix.key))],
        &at,
    )?;
    let keys = |ids: &[String]| -> Result<Vec<String>, TaskError> {
        ids.iter().map(|id| store::task_key(tx, id)).collect()
    };
    let payload = json!({
        "fixId": fix.id,
        "fix": fix.key,
        "fixed": fixed.key,
        "title": fix.title,
        "blocked": keys(&blocked_ids)?,
        "started": keys(&started_ids)?,
    });
    append_ledger(
        tx,
        Some(fixed_id),
        "fix_opened",
        &store::actor_json(actor)?,
        &payload.to_string(),
        &at,
    )?;

    let load = |ids: &[String]| -> Result<Vec<Task>, TaskError> {
        ids.iter().map(|id| load_task(tx, id)).collect()
    };
    Ok(OpenedFix {
        fixed: load_task(tx, fixed_id)?,
        fix: load_task(tx, &fix.id)?,
        blocked: load(&blocked_ids)?,
        started: load(&started_ids)?,
    })
}

/// `task_fix` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFix {
    #[serde(default)]
    pub title: Option<String>,
    /// Block the fixed task's unstarted dependents (default true).
    #[serde(default)]
    pub block_dependents: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFixResult {
    pub fix: AgentTaskRow,
    pub fixes: String,
    pub blocked: Vec<String>,
    /// Started dependents whose sessions are told.
    pub told: Vec<String>,
}

impl TaskStore {
    /// The user opens a fix from the Tasks tab.
    pub fn open_fix(
        &mut self,
        actor: &Actor,
        fixed_id: &str,
        title: Option<&str>,
        block_dependents: bool,
    ) -> Result<OpenedFix, TaskError> {
        let tx = self.write_tx()?;
        let opened = open_fix_in(&tx, actor, fixed_id, title, block_dependents)?;
        tx.commit()?;
        Ok(opened)
    }

    /// `task_fix`: any session may open a fix for a done task.
    pub fn agent_fix(
        &mut self,
        session_id: &str,
        task_ref: &str,
        input: AgentFix,
    ) -> Result<AgentWrite<AgentFixResult>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let actor = Actor::Session {
            session_id: me.clone(),
        };
        let tx = self.write_tx()?;
        let id = store::resolve_ref(&tx, task_ref)?;
        let opened = open_fix_in(
            &tx,
            &actor,
            &id,
            input.title.as_deref(),
            input.block_dependents.unwrap_or(true),
        )?;
        let keys = key_index(&tx)?;
        tx.commit()?;
        Ok(AgentWrite {
            changed: opened.changed(),
            value: AgentFixResult {
                fix: row(&opened.fix, &keys, &me),
                fixes: opened.fixed.key.clone(),
                blocked: opened.blocked.iter().map(|t| t.key.clone()).collect(),
                told: opened.started.iter().map(|t| t.key.clone()).collect(),
            },
            finished: Vec::new(),
        })
    }
}
