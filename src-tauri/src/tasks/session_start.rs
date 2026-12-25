//! Starting a task session, all or nothing: worktree → session → claim →
//! opening prompt. A failing step undoes every earlier one in reverse
//! (release the claim, delete the session, remove the worktree and its
//! branch) and the caller gets a typed error.
//!
//! The steps that touch git, the session index and the agent sit behind
//! [`StartSteps`], so the order and the rollback are tested with failures
//! injected at each step; the App implementation lives in `task_sessions`.
//! Assigning an existing session reuses the claim and prompt half.

use std::future::Future;
use std::sync::Arc;

use serde::Serialize;

use super::land::read_under_land_lock;
use super::prompt_i18n::opening_prompt;
use super::pull::OpeningContext;
use super::store::{ClaimRequest, NewTaskWorktree, StartPoint};
use super::types::*;
use super::ProjectTasks;
use crate::commands::{BaseSnapshot, BaseWorktree};
use crate::session_api::SessionPrefs;

/// Source recorded on task session rows.
pub const TASK_SESSION_SOURCE: &str = "task";

/// How the first turn went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendOutcome {
    Started,
    /// The session was busy; the prompt waits in its follow-up queue.
    Queued,
    /// No agent process slot, or the turn did not start in time.
    RetryLater(String),
    Failed(String),
}

/// A new task session row.
pub struct NewSession<'a> {
    pub title: &'a str,
    pub worktree: &'a BaseWorktree,
    pub prefs: &'a SessionPrefs,
}

/// The side effects of a start. Blocking ones run off the async runtime.
pub trait StartSteps: Send + Sync + 'static {
    /// The main checkout's base (branch and HEAD commit); `None` when the
    /// project is not a local git repository (or is an SSH remote).
    fn base_snapshot(&self, project_path: &str) -> Option<BaseSnapshot>;
    /// Creates the worktree from `base.commit` (see `create_worktree_at`).
    fn create_worktree(
        &self,
        project_path: &str,
        seed: &str,
        base: &BaseSnapshot,
    ) -> Result<BaseWorktree, String>;
    /// Safe removal of a worktree this start created, with its branch.
    fn remove_worktree(&self, path: &str) -> Result<(), String>;
    fn create_session(&self, project_path: &str, spec: &NewSession<'_>) -> Result<String, String>;
    /// Deletes a session this start created (agent, journal, row).
    fn discard_session(&self, session_id: &str) -> impl Future<Output = Result<(), String>> + Send;
    /// Delivers `prompt` as a turn of `session_id`.
    fn send(&self, session_id: &str, prompt: String) -> impl Future<Output = SendOutcome> + Send;
    /// UI language of the opening prompt.
    fn locale(&self) -> String;
    fn announce(&self, change: &TasksChanged);
}

/// Who starts the session. A session caller also lends its settings and its
/// in-review blockers (pre-claim).
#[derive(Debug, Clone)]
pub struct StartRequest {
    pub task_ref: String,
    pub actor: Actor,
    pub prefs: SessionPrefs,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedTaskSession {
    pub task: Task,
    pub session_id: String,
    pub worktree_path: String,
    pub branch: String,
    pub base_branch: String,
    /// `true` when the opening prompt is queued behind a running turn.
    pub queued: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignedTaskSession {
    pub task: Task,
    pub session_id: String,
    pub queued: bool,
}

/// An existing session the user hands a task to.
#[derive(Debug, Clone)]
pub struct AssignTarget {
    pub session_id: String,
    /// `(path, branch)` when the session works in a linked worktree.
    pub worktree: Option<(String, String)>,
}

async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, TaskError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(TaskError::storage)
}

/// The opening context; a failed read only drops it from the prompt.
async fn opening_context(tasks: &ProjectTasks, id: &str) -> Option<OpeningContext> {
    let (tasks, task_id) = (tasks.clone(), id.to_string());
    match off_thread(move || tasks.opening_context(&task_id)).await {
        Ok(Ok(context)) => Some(context),
        Ok(Err(e)) | Err(e) => {
            tracing::warn!("task {id}: opening context unavailable: {e}");
            None
        }
    }
}

fn preclaim_caller(actor: &Actor) -> Option<String> {
    match actor {
        Actor::Session { session_id } => Some(session_id.clone()),
        Actor::User => None,
    }
}

/// What has been done so far, undone in reverse.
struct Undo<S: StartSteps> {
    steps: Arc<S>,
    tasks: ProjectTasks,
    actor: Actor,
    task_id: String,
    worktree: Option<String>,
    session: Option<String>,
    claimed_for: Option<String>,
}

impl<S: StartSteps> Undo<S> {
    /// Runs the rollback; returns what could not be undone.
    async fn run(self) -> Vec<String> {
        let mut left = Vec::new();
        if let Some(session_id) = &self.claimed_for {
            let (tasks, actor, id, sid) = (
                self.tasks.clone(),
                self.actor.clone(),
                self.task_id.clone(),
                session_id.clone(),
            );
            match off_thread(move || tasks.release_start(&actor, &id, &sid)).await {
                Ok(Ok(_)) => self
                    .steps
                    .announce(&self.tasks.changed(vec![self.task_id.clone()])),
                Ok(Err(e)) | Err(e) => left.push(format!("claim not released: {e}")),
            }
        }
        if let Some(session_id) = &self.session {
            if let Err(e) = self.steps.discard_session(session_id).await {
                left.push(format!("session {session_id} not deleted: {e}"));
            }
        }
        if let Some(path) = self.worktree {
            let steps = self.steps.clone();
            match off_thread(move || steps.remove_worktree(&path)).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) => left.push(e),
                Err(e) => left.push(e.to_string()),
            }
        }
        if !left.is_empty() {
            tracing::warn!("task session rollback left: {}", left.join("; "));
        }
        left
    }
}

/// Adds what the rollback could not undo to an error that carries a message.
fn with_leftovers(error: TaskError, left: Vec<String>) -> TaskError {
    if left.is_empty() {
        return error;
    }
    let extra = left.join("; ");
    match error {
        TaskError::RetryLater { message } => TaskError::retry_later(format!("{message}; {extra}")),
        TaskError::StartFailed { message } => {
            TaskError::start_failed(format!("{message}; {extra}"))
        }
        other => other,
    }
}

fn outcome_error(outcome: SendOutcome) -> Option<TaskError> {
    match outcome {
        SendOutcome::Started | SendOutcome::Queued => None,
        SendOutcome::RetryLater(message) => Some(TaskError::retry_later(message)),
        SendOutcome::Failed(message) => Some(TaskError::start_failed(format!(
            "opening prompt not delivered: {message}"
        ))),
    }
}

/// Starts a task session for `req.task_ref` in `tasks`' project.
pub async fn start_task_session<S: StartSteps>(
    steps: Arc<S>,
    tasks: ProjectTasks,
    req: StartRequest,
) -> Result<StartedTaskSession, TaskError> {
    let preclaim = preclaim_caller(&req.actor);
    // Refusals that need no side effect come first: nothing to roll back.
    let task = {
        let (tasks, task_ref, preclaim) = (tasks.clone(), req.task_ref.clone(), preclaim.clone());
        off_thread(move || {
            let task = tasks.resolve(&task_ref)?;
            tasks.check_claim("", preclaim.as_deref(), &task.id)
        })
        .await??
    };
    let project_path = tasks.project_path.clone();
    // Sequence N and the base commit C that N corresponds to, read under the
    // land lock: no land can move the base or write its entry in between.
    let point = {
        let (steps, path, reader) = (steps.clone(), project_path.clone(), tasks.clone());
        read_under_land_lock(&tasks, move || -> Result<_, TaskError> {
            let Some(base) = steps.base_snapshot(&path) else {
                return Ok(None);
            };
            let seq = reader.ledger_head()?;
            Ok(Some((
                StartPoint {
                    seq,
                    base_commit: base.commit.clone(),
                },
                base,
            )))
        })
        .await??
    };
    let Some((start, base)) = point else {
        return Err(TaskError::no_git(format!(
            "{project_path} is not a local git repository with a commit; task sessions need one"
        )));
    };

    let mut undo = Undo {
        steps: steps.clone(),
        tasks: tasks.clone(),
        actor: req.actor.clone(),
        task_id: task.id.clone(),
        worktree: None,
        session: None,
        claimed_for: None,
    };

    let seed = crate::commands::task_worktree_seed(task.seq, &task.title);
    let worktree = {
        let (steps, path, base) = (steps.clone(), project_path.clone(), base.clone());
        off_thread(move || steps.create_worktree(&path, &seed, &base)).await?
    };
    let worktree = match worktree {
        Ok(worktree) => worktree,
        Err(e) => {
            return Err(TaskError::start_failed(format!(
                "worktree not created: {e}"
            )))
        }
    };
    undo.worktree = Some(worktree.path.clone());

    let clean_task_title = crate::commands::clean_task_title(&task.title);
    let title = if clean_task_title.is_empty() {
        task.key.clone()
    } else {
        format!("{} {}", task.key, clean_task_title)
    };
    let session = {
        let (steps, path, wt, prefs, title) = (
            steps.clone(),
            project_path.clone(),
            worktree.clone(),
            req.prefs.clone(),
            title.clone(),
        );
        off_thread(move || {
            steps.create_session(
                &path,
                &NewSession {
                    title: &title,
                    worktree: &wt,
                    prefs: &prefs,
                },
            )
        })
        .await
    };
    let session_id = match session {
        Ok(Ok(id)) => id,
        Ok(Err(e)) => {
            let error = TaskError::start_failed(format!("session not created: {e}"));
            return Err(with_leftovers(error, undo.run().await));
        }
        Err(e) => return Err(with_leftovers(e, undo.run().await)),
    };
    undo.session = Some(session_id.clone());

    let record = NewTaskWorktree {
        worktree_path: worktree.path.clone(),
        branch: worktree.branch.clone(),
        base_branch: worktree.base.clone(),
        owned: true,
        start: Some(start),
    };
    let claimed = {
        let (tasks, actor, sid, id, preclaim) = (
            tasks.clone(),
            req.actor.clone(),
            session_id.clone(),
            task.id.clone(),
            preclaim.clone(),
        );
        off_thread(move || {
            tasks.claim_with(
                ClaimRequest {
                    claimant: &sid,
                    actor: &actor,
                    preclaim_by: preclaim.as_deref(),
                    worktree: Some(&record),
                },
                &id,
            )
        })
        .await
    };
    let claimed = match claimed {
        Ok(Ok(task)) => task,
        Ok(Err(e)) | Err(e) => return Err(with_leftovers(e, undo.run().await)),
    };
    undo.claimed_for = Some(session_id.clone());
    steps.announce(&tasks.changed(vec![task.id.clone()]));

    let context = opening_context(&tasks, &claimed.id).await;
    let prompt = opening_prompt(
        &steps.locale(),
        &claimed.key,
        &claimed.title,
        Some((&worktree.branch, &worktree.base)),
        context.as_ref(),
    );
    let outcome = steps.send(&session_id, prompt).await;
    let queued = outcome == SendOutcome::Queued;
    if let Some(error) = outcome_error(outcome) {
        return Err(with_leftovers(error, undo.run().await));
    }
    Ok(StartedTaskSession {
        task: claimed,
        session_id,
        worktree_path: worktree.path,
        branch: worktree.branch,
        base_branch: worktree.base,
        queued,
    })
}

/// Hands a task to an existing session (the user's choice): claims it for
/// that session as the user and delivers the opening prompt — queued when
/// the session is busy. A prompt that cannot be delivered releases the claim
/// again (unless the session already held it).
pub async fn assign_task_session<S: StartSteps>(
    steps: Arc<S>,
    tasks: ProjectTasks,
    task_ref: String,
    target: AssignTarget,
) -> Result<AssignedTaskSession, TaskError> {
    let base = match &target.worktree {
        Some(_) => {
            let (steps, path) = (steps.clone(), tasks.project_path.clone());
            off_thread(move || steps.base_snapshot(&path).map(|base| base.branch)).await?
        }
        None => None,
    };
    let record = match (&target.worktree, &base) {
        (Some((path, branch)), Some(base)) => Some(NewTaskWorktree {
            worktree_path: path.clone(),
            branch: branch.clone(),
            base_branch: base.clone(),
            owned: false,
            start: None,
        }),
        _ => None,
    };
    let (before, claimed) = {
        let (tasks, sid) = (tasks.clone(), target.session_id.clone());
        off_thread(move || {
            let before = tasks.resolve(&task_ref)?;
            let claimed = tasks.claim_with(
                ClaimRequest {
                    claimant: &sid,
                    actor: &Actor::User,
                    preclaim_by: None,
                    worktree: record.as_ref(),
                },
                &before.id,
            )?;
            Ok::<_, TaskError>((before, claimed))
        })
        .await??
    };
    let claimed_now = before.version != claimed.version;
    if claimed_now {
        steps.announce(&tasks.changed(vec![claimed.id.clone()]));
    }
    let worktree = match (&target.worktree, &base) {
        (Some((_, branch)), Some(base)) => Some((branch.as_str(), base.as_str())),
        _ => None,
    };
    let context = opening_context(&tasks, &claimed.id).await;
    let prompt = opening_prompt(
        &steps.locale(),
        &claimed.key,
        &claimed.title,
        worktree,
        context.as_ref(),
    );
    let outcome = steps.send(&target.session_id, prompt).await;
    let queued = outcome == SendOutcome::Queued;
    if let Some(error) = outcome_error(outcome) {
        let undo = Undo {
            steps: steps.clone(),
            tasks: tasks.clone(),
            actor: Actor::User,
            task_id: claimed.id.clone(),
            worktree: None,
            session: None,
            claimed_for: claimed_now.then(|| target.session_id.clone()),
        };
        return Err(with_leftovers(error, undo.run().await));
    }
    Ok(AssignedTaskSession {
        task: claimed,
        session_id: target.session_id,
        queued,
    })
}
