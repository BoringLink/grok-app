//! What finishing a task with a task worktree does to its session (ADR 0009).
//!
//! Runs after the status write committed, off the store lock, and never
//! fails the write that triggered it:
//!
//! - **done and landed** → once the session's turn is over, collect its
//!   worktree and branch (never forced), then archive the session, release
//!   the claim and forget the worktree (`archived` history row);
//! - **done, not landed** → nothing; the Tasks tab shows *Not landed*;
//! - **canceled, no commits beyond the base** → same as done and landed;
//! - **canceled with unlanded commits** → keep worktree, branch, claim and
//!   session; flag `kept_worktree`.
//!
//! A failed collection (the session stays un-archived) or archive keeps the
//! task finished and flags `cleanup = failed` with the reason in history. The session, git and
//! timing live behind [`FinishSteps`] so the rules are tested with fakes.
//!
//! At startup [`resume_cleanup`] runs the same routine for finished tasks
//! whose cleanup never completed (see [`resume_due`]).

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use rusqlite::params;
use serde_json::{json, Value};

use super::land::{branch_commit, drop_landed_branch, has_unlanded_commits};
use super::store::{self, TaskStore};
use super::types::*;
use super::ProjectTasks;

/// How long cleanup waits for the session's turn to end:
/// [`busy_poll_delay`] summed over this many polls is a bit over an hour.
pub const MAX_BUSY_POLLS: u32 = 250;

/// Backoff between "is the turn over" polls: 0.5 s doubling to 15 s.
pub fn busy_poll_delay(attempt: u32) -> Duration {
    let ms = 500u64.saturating_mul(1u64 << attempt.min(5));
    Duration::from_millis(ms.min(15_000))
}

/// The side effects of a finish cleanup.
pub trait FinishSteps: Send + Sync + 'static {
    /// The session is mid-turn (an agent finishing its own task is).
    fn turn_busy(&self, session_id: &str) -> bool;
    fn sleep(&self, delay: Duration) -> impl Future<Output = ()> + Send;
    /// Collects the session's worktree and branch, never forced. `Err` names
    /// what was left behind.
    fn collect_worktree(
        &self,
        session_id: &str,
        worktree: &TaskWorktree,
    ) -> impl Future<Output = Result<(), String>> + Send;
    /// Archives the session; called only once its worktree is collected.
    fn archive_session(&self, session_id: &str) -> impl Future<Output = Result<(), String>> + Send;
    fn announce(&self, change: &TasksChanged);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FinishOutcome {
    /// No task worktree, not finished, or reopened while waiting.
    Untouched,
    NotLanded,
    KeptWorktree,
    Archived,
    CleanupFailed(String),
}

/// The worktree directory or the task branch that survived a collection,
/// after dropping a branch its base already contains.
pub fn leftovers(project_path: &str, worktree: &TaskWorktree) -> Option<String> {
    if std::path::Path::new(&worktree.worktree_path).exists() {
        return Some(format!(
            "worktree kept at {} (uncommitted or untracked changes, a lock, or a process \
             still inside it)",
            worktree.worktree_path
        ));
    }
    drop_landed_branch(project_path, &worktree.branch, &worktree.base_branch);
    branch_commit(project_path, &worktree.branch).map(|_| {
        format!(
            "branch {} kept: {} does not contain it, or a worktree still has it checked out",
            worktree.branch, worktree.base_branch
        )
    })
}

impl TaskStore {
    /// Sets the cleanup flag with an `updated` history row (and the reason,
    /// for a failure).
    pub fn mark_cleanup(
        &mut self,
        actor: &Actor,
        id: &str,
        state: CleanupState,
        detail: Option<&str>,
    ) -> Result<Task, TaskError> {
        let tx = self.write_tx()?;
        let current = store::load_task(&tx, id)?;
        let now = store::now();
        tx.execute(
            "UPDATE tasks SET cleanup = ?2, updated_at = ?3, version = version + 1 WHERE id = ?1",
            params![id, state.as_str(), now],
        )?;
        let mut changes = vec![store::change(
            "cleanup",
            current.cleanup.map_or(Value::Null, |s| json!(s)),
            json!(state),
        )];
        if let Some(detail) = detail {
            changes.push(store::change("cleanupDetail", Value::Null, json!(detail)));
        }
        store::append_history(&tx, id, HistoryAction::Updated, actor, &changes, &now)?;
        let task = store::load_task(&tx, id)?;
        tx.commit()?;
        Ok(task)
    }

    /// After a successful archive: forget the worktree, end that session's
    /// claim (and its assignment), clear the cleanup flag.
    pub fn finish_archived(
        &mut self,
        actor: &Actor,
        id: &str,
        worktree: &TaskWorktree,
    ) -> Result<Task, TaskError> {
        let tx = self.write_tx()?;
        let current = store::load_task(&tx, id)?;
        tx.execute("DELETE FROM task_worktrees WHERE task_id = ?1", params![id])?;
        let session = Assignee::Session {
            session_id: worktree.session_id.clone(),
        };
        let mut changes = Vec::new();
        let claim = match &current.claim {
            Some(claim) if claim.session_id == worktree.session_id => {
                changes.push(store::change(
                    "claim",
                    store::claim_json(claim),
                    Value::Null,
                ));
                None
            }
            other => other.clone(),
        };
        let assignee = if current.assignee == session {
            changes.push(store::change(
                "assignee",
                json!(session),
                json!(Assignee::None),
            ));
            Assignee::None
        } else {
            current.assignee.clone()
        };
        changes.push(store::change(
            "archive",
            Value::Null,
            json!({ "sessionId": worktree.session_id, "branch": worktree.branch }),
        ));
        let (assignee_kind, assignee_session) = store::assignee_columns(&assignee);
        let (claim_session, claim_at) = match &claim {
            Some(c) => (Some(c.session_id.as_str()), Some(c.claimed_at.as_str())),
            None => (None, None),
        };
        let now = store::now();
        tx.execute(
            "UPDATE tasks SET claim_session_id = ?2, claim_at = ?3, assignee_kind = ?4, \
             assignee_session_id = ?5, cleanup = NULL, updated_at = ?6, version = version + 1 \
             WHERE id = ?1",
            params![
                id,
                claim_session,
                claim_at,
                assignee_kind,
                assignee_session,
                now
            ],
        )?;
        store::append_history(&tx, id, HistoryAction::Archived, actor, &changes, &now)?;
        let task = store::load_task(&tx, id)?;
        tx.commit()?;
        Ok(task)
    }
}

async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, TaskError> + Send + 'static,
) -> Result<T, TaskError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(TaskError::storage)?
}

/// What the finished task needs, judged from the store and git.
enum Plan {
    Nothing(FinishOutcome),
    Keep,
    Archive(TaskWorktree),
}

fn plan_for(tasks: &ProjectTasks, id: &str) -> Result<(Task, Plan), TaskError> {
    let task = tasks.resolve(id)?;
    // An existing session handed the task keeps its session and worktree.
    let Some(worktree) = tasks.task_worktree(&task.id)?.filter(|wt| wt.owned) else {
        return Ok((task, Plan::Nothing(FinishOutcome::Untouched)));
    };
    let plan = match task.status {
        TaskStatus::Done if task.land_state == Some(LandState::Landed) => Plan::Archive(worktree),
        TaskStatus::Done => Plan::Nothing(FinishOutcome::NotLanded),
        TaskStatus::Canceled
            if has_unlanded_commits(
                &tasks.project_path,
                &worktree.branch,
                &worktree.base_branch,
            ) =>
        {
            Plan::Keep
        }
        TaskStatus::Canceled => Plan::Archive(worktree),
        _ => Plan::Nothing(FinishOutcome::Untouched),
    };
    Ok((task, plan))
}

/// Runs the cleanup for task `task_id`, just moved to done or canceled by
/// `actor`. Never fails: store errors are logged and reported as
/// [`FinishOutcome::CleanupFailed`].
pub async fn finish_task<S: FinishSteps>(
    steps: Arc<S>,
    tasks: ProjectTasks,
    task_id: String,
    actor: Actor,
) -> FinishOutcome {
    match run(&steps, &tasks, &task_id, &actor).await {
        Ok(outcome) => outcome,
        Err(error) => {
            tracing::warn!("task {task_id} finish cleanup failed: {error}");
            FinishOutcome::CleanupFailed(error.to_string())
        }
    }
}

async fn run<S: FinishSteps>(
    steps: &Arc<S>,
    tasks: &ProjectTasks,
    task_id: &str,
    actor: &Actor,
) -> Result<FinishOutcome, TaskError> {
    let (t, id) = (tasks.clone(), task_id.to_string());
    let (task, plan) = off_thread(move || plan_for(&t, &id)).await?;
    let worktree = match plan {
        Plan::Nothing(outcome) => return Ok(outcome),
        Plan::Keep => {
            let (t, a, id) = (tasks.clone(), actor.clone(), task.id.clone());
            off_thread(move || t.mark_cleanup(&a, &id, CleanupState::KeptWorktree, None)).await?;
            steps.announce(&tasks.changed(vec![task.id.clone()]));
            return Ok(FinishOutcome::KeptWorktree);
        }
        Plan::Archive(worktree) => worktree,
    };

    let mut attempt = 0;
    while steps.turn_busy(&worktree.session_id) {
        if attempt >= MAX_BUSY_POLLS {
            return failed(
                steps,
                tasks,
                &task.id,
                actor,
                format!(
                    "session {} kept: its turn did not end; archive it from the sidebar",
                    worktree.session_id
                ),
            )
            .await;
        }
        steps.sleep(busy_poll_delay(attempt)).await;
        attempt += 1;
    }

    // The user may have reopened the task (or another start replaced the
    // worktree) while the turn ran.
    let (t, id) = (tasks.clone(), task.id.clone());
    let (now, again) = off_thread(move || plan_for(&t, &id)).await?;
    match again {
        Plan::Archive(current) if current == worktree && now.status == task.status => {}
        _ => return Ok(FinishOutcome::Untouched),
    }

    // The session is archived only once its worktree is gone: a worktree
    // that stays keeps its session reachable in the sidebar.
    if let Err(detail) = steps
        .collect_worktree(&worktree.session_id, &worktree)
        .await
    {
        return failed(steps, tasks, &task.id, actor, detail).await;
    }
    if let Err(detail) = steps.archive_session(&worktree.session_id).await {
        let detail = format!(
            "worktree collected, session {} not archived: {detail}",
            worktree.session_id
        );
        return failed(steps, tasks, &task.id, actor, detail).await;
    }
    let (t, a, id, wt) = (
        tasks.clone(),
        actor.clone(),
        task.id.clone(),
        worktree.clone(),
    );
    off_thread(move || t.finish_archived(&a, &id, &wt)).await?;
    steps.announce(&tasks.changed(vec![task.id.clone()]));
    Ok(FinishOutcome::Archived)
}

/// Finished tasks whose cleanup never completed — the app quit while it
/// waited for the turn, crashed, or the last attempt failed: done and
/// landed, or canceled, with a task worktree still recorded. A cancel already
/// flagged `kept_worktree` and a done task that never landed have nothing
/// left to do, and neither does a worktree recorded for an existing session
/// (not `owned`). Oldest first.
pub fn resume_due(tasks: &ProjectTasks) -> Result<Vec<String>, TaskError> {
    let mut due = Vec::new();
    for task in tasks.list()?.tasks {
        let pending = match task.status {
            TaskStatus::Done => task.land_state == Some(LandState::Landed),
            TaskStatus::Canceled => task.cleanup != Some(CleanupState::KeptWorktree),
            _ => false,
        };
        if pending
            && task.worktree.is_some()
            && tasks.task_worktree(&task.id)?.is_some_and(|wt| wt.owned)
        {
            due.push(task.id);
        }
    }
    Ok(due)
}

/// Runs the finish cleanup for every [`resume_due`] task, one at a time, as
/// the user. Idempotent: an archived task forgets its worktree and a kept
/// one is flagged, so neither is due again; a failure is flagged and retried
/// by the next run.
pub async fn resume_cleanup<S: FinishSteps>(
    steps: Arc<S>,
    tasks: ProjectTasks,
) -> Vec<(String, FinishOutcome)> {
    let t = tasks.clone();
    let due = match off_thread(move || resume_due(&t)).await {
        Ok(due) => due,
        Err(error) => {
            tracing::warn!("task cleanup resume of {}: {error}", tasks.project_path);
            return Vec::new();
        }
    };
    let mut outcomes = Vec::with_capacity(due.len());
    for id in due {
        let outcome = finish_task(steps.clone(), tasks.clone(), id.clone(), Actor::User).await;
        outcomes.push((id, outcome));
    }
    outcomes
}

async fn failed<S: FinishSteps>(
    steps: &Arc<S>,
    tasks: &ProjectTasks,
    id: &str,
    actor: &Actor,
    detail: String,
) -> Result<FinishOutcome, TaskError> {
    tracing::warn!("task {id} cleanup: {detail}");
    let (t, a, task_id, d) = (tasks.clone(), actor.clone(), id.to_string(), detail.clone());
    off_thread(move || t.mark_cleanup(&a, &task_id, CleanupState::Failed, Some(&d))).await?;
    steps.announce(&tasks.changed(vec![id.to_string()]));
    Ok(FinishOutcome::CleanupFailed(detail))
}
