//! Task sessions in the running app: the real [`StartSteps`] (git worktree,
//! session index, agent turn) behind `task_start_session`, and the Tasks
//! tab's commands — start, assign to an existing session, the session picker,
//! the sidebar's task chips and "open this session" — and the real
//! [`FinishSteps`] that archive a finished task's session, also resumed at
//! startup for cleanups that never completed.

use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::{BaseSnapshot, BaseWorktree};
use crate::session_api::{SessionPrefs, TurnResult, TurnStatus};
use crate::session_manager::SessionManager;
use crate::store;
use crate::tasks::finish::{finish_task, leftovers, resume_cleanup, FinishSteps};
use crate::tasks::session_start::{
    assign_task_session, start_task_session, AssignTarget, AssignedTaskSession, NewSession,
    SendOutcome, StartRequest, StartSteps, StartedTaskSession, TASK_SESSION_SOURCE,
};
use crate::tasks::types::{Actor, SessionTaskClaim, TaskError, TaskWorktree};
use crate::tasks::{open_existing_project, open_project, ProjectTasks};

/// Origin of the opening prompt: marks the turn as host-injected.
const TASK_SESSION_ORIGIN: &str = "task_session";

struct AppStartSteps {
    app: AppHandle,
    mgr: Arc<SessionManager>,
    project: store::Project,
}

impl StartSteps for AppStartSteps {
    fn base_snapshot(&self, project_path: &str) -> Option<BaseSnapshot> {
        if self.project.is_ssh_remote() {
            return None;
        }
        crate::commands::main_checkout_snapshot(project_path)
    }

    fn create_worktree(
        &self,
        project_path: &str,
        seed: &str,
        base: &BaseSnapshot,
    ) -> Result<BaseWorktree, String> {
        crate::commands::create_worktree_at(project_path, seed, base)
    }

    fn remove_worktree(&self, path: &str) -> Result<(), String> {
        crate::commands::remove_created_worktree(path)
    }

    fn create_session(&self, _project_path: &str, spec: &NewSession<'_>) -> Result<String, String> {
        let id = crate::session_api::create_bound_session(
            &self.project,
            spec.title,
            TASK_SESSION_SOURCE,
            &spec.worktree.path,
            &spec.worktree.branch,
            spec.prefs,
        )?;
        crate::mirror::notify_sessions_changed(Some(&self.app), "create", &id);
        Ok(id)
    }

    async fn discard_session(&self, session_id: &str) -> Result<(), String> {
        crate::session_host::delete_session_record(&self.app, &self.mgr, session_id).await?;
        crate::mirror::notify_sessions_changed(Some(&self.app), "delete", session_id);
        Ok(())
    }

    async fn send(&self, session_id: &str, prompt: String) -> SendOutcome {
        let prepared =
            match crate::session_api::prepare_send(session_id, &prompt, TASK_SESSION_ORIGIN) {
                Ok(prepared) => prepared,
                Err(result) => return classify_turn(&result),
            };
        let result =
            crate::session_api::dispatch_turn_or_timeout(&self.app, &self.mgr, prepared).await;
        classify_turn(&result)
    }

    fn locale(&self) -> String {
        crate::tray_i18n::app_locale().as_tag().to_string()
    }

    fn announce(&self, change: &crate::tasks::types::TasksChanged) {
        crate::tasks::emit_changed(&self.app, change);
    }
}

/// Turn result → start outcome. A full agent process pool fails `connect`
/// with the process-limit message; like a dispatch timeout it is temporary.
fn classify_turn(result: &TurnResult) -> SendOutcome {
    let message = result.message.clone().unwrap_or_default();
    match result.status {
        TurnStatus::TurnStarted => SendOutcome::Started,
        TurnStatus::Queued => SendOutcome::Queued,
        TurnStatus::RetryLater | TurnStatus::AppNotRunning => SendOutcome::RetryLater(message),
        TurnStatus::Error if message.contains("Agent process limit reached") => {
            SendOutcome::RetryLater(message)
        }
        _ => SendOutcome::Failed(if message.is_empty() {
            format!("{:?}", result.status)
        } else {
            message
        }),
    }
}

fn trusted_project(project_path: &str) -> Result<store::Project, TaskError> {
    crate::session_api::trusted_project_for_path(project_path).map_err(TaskError::forbidden)
}

fn steps(app: AppHandle, mgr: Arc<SessionManager>, project: store::Project) -> Arc<AppStartSteps> {
    Arc::new(AppStartSteps { app, mgr, project })
}

/// `task_start_session` from an agent: the caller lends its model, effort
/// and permission mode and is recorded as the one who started it.
pub async fn start_for_agent(
    app: AppHandle,
    mgr: Arc<SessionManager>,
    project_path: String,
    caller: String,
    task_ref: String,
) -> Result<Value, TaskError> {
    let project = trusted_project(&project_path)?;
    let tasks = open_project(&project.path)?;
    let started = start_task_session(
        steps(app, mgr, project),
        tasks.clone(),
        StartRequest {
            task_ref,
            actor: Actor::Session {
                session_id: caller.clone(),
            },
            prefs: SessionPrefs::inherited_from(&caller),
        },
    )
    .await?;
    let row = tasks.agent_get(&caller, &started.task.id)?.row;
    Ok(json!({
        "task": row,
        "sessionId": started.session_id,
        "worktreePath": started.worktree_path,
        "branch": started.branch,
        "baseBranch": started.base_branch,
        "turn": if started.queued { "queued" } else { "started" },
    }))
}

/// Start session (Tasks tab): project / app default settings, actor user.
#[tauri::command]
pub async fn tasks_start_session(
    app: AppHandle,
    mgr: State<'_, Arc<SessionManager>>,
    project_path: String,
    id: String,
) -> Result<StartedTaskSession, TaskError> {
    let project = trusted_project(&project_path)?;
    let tasks = open_project(&project.path)?;
    start_task_session(
        steps(app, Arc::clone(&mgr), project),
        tasks,
        StartRequest {
            task_ref: id,
            actor: Actor::User,
            prefs: SessionPrefs::default(),
        },
    )
    .await
}

/// Assign to session… (Tasks tab): one of the project's own, non-archived
/// sessions takes the task.
#[tauri::command]
pub async fn tasks_assign_session(
    app: AppHandle,
    mgr: State<'_, Arc<SessionManager>>,
    project_path: String,
    id: String,
    session_id: String,
) -> Result<AssignedTaskSession, TaskError> {
    let project = trusted_project(&project_path)?;
    let meta = store::load_sessions_index()
        .into_iter()
        .find(|s| s.id == session_id.trim())
        .filter(|s| !s.archived && s.project_id.as_deref() == Some(project.id.as_str()))
        .ok_or_else(|| TaskError::invalid("that session is not an open session of this project"))?;
    let worktree = meta
        .worktree_path
        .clone()
        .filter(|p| !p.trim().is_empty())
        .map(|path| (path, meta.worktree_branch.clone().unwrap_or_default()))
        .filter(|(_, branch)| !branch.trim().is_empty());
    let tasks = open_project(&project.path)?;
    assign_task_session(
        steps(app, Arc::clone(&mgr), project),
        tasks,
        id,
        AssignTarget {
            session_id: meta.id,
            worktree,
        },
    )
    .await
}

/// One row of the "Assign to session…" picker.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSessionOption {
    pub id: String,
    pub title: String,
    pub worktree_branch: Option<String>,
    pub updated_at: String,
}

/// The project's non-archived sessions, newest first.
#[tauri::command]
pub async fn tasks_project_sessions(
    project_path: String,
) -> Result<Vec<TaskSessionOption>, TaskError> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = trusted_project(&project_path)?;
        Ok(project_session_options(
            &project.id,
            store::load_sessions_index(),
        ))
    })
    .await
    .map_err(TaskError::storage)?
}

fn project_session_options(
    project_id: &str,
    sessions: Vec<store::SessionMeta>,
) -> Vec<TaskSessionOption> {
    let mut rows: Vec<store::SessionMeta> = sessions
        .into_iter()
        .filter(|s| !s.archived && s.project_id.as_deref() == Some(project_id))
        .collect();
    rows.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
    rows.into_iter()
        .map(|s| TaskSessionOption {
            id: s.id,
            title: s.title,
            worktree_branch: s.worktree_branch.filter(|b| !b.trim().is_empty()),
            updated_at: s.updated_at.to_rfc3339(),
        })
        .collect()
}

/// Claims by session across the given projects, for the sidebar's task chips.
/// Projects that never had a task (no store file) are skipped, not created.
#[tauri::command]
pub async fn tasks_session_claims(
    project_paths: Vec<String>,
) -> Result<Vec<SessionTaskClaim>, TaskError> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for path in project_paths {
            match open_existing_project(&path) {
                Ok(Some(tasks)) => out.extend(tasks.session_claims()?),
                Ok(None) => {}
                Err(TaskError::InvalidInput { .. }) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(out)
    })
    .await
    .map_err(TaskError::storage)?
}

/// The real cleanup steps: the session manager's turn state, the archive's
/// worktree collection and the sidebar's archive flag.
struct AppFinishSteps {
    app: AppHandle,
    mgr: Arc<SessionManager>,
    project_path: String,
}

impl FinishSteps for AppFinishSteps {
    fn turn_busy(&self, session_id: &str) -> bool {
        self.mgr.session_turn_busy(session_id)
    }

    async fn sleep(&self, delay: std::time::Duration) {
        tokio::time::sleep(delay).await;
    }

    async fn collect_worktree(
        &self,
        session_id: &str,
        worktree: &TaskWorktree,
    ) -> Result<(), String> {
        let id = session_id.to_string();
        let meta = tauri::async_runtime::spawn_blocking(move || {
            store::load_sessions_index()
                .into_iter()
                .find(|s| s.id == id)
        })
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("session {session_id} not found"))?;
        let events =
            crate::commands::collect_session_worktrees(&self.app, &self.mgr, vec![meta]).await;
        let (project, wt) = (self.project_path.clone(), worktree.clone());
        let left = tauri::async_runtime::spawn_blocking(move || leftovers(&project, &wt))
            .await
            .map_err(|e| e.to_string())?;
        match left {
            None => Ok(()),
            Some(left) => {
                let git = events
                    .iter()
                    .filter_map(|e| e.detail.as_deref().or(e.reason.as_deref()))
                    .collect::<Vec<_>>()
                    .join("; ");
                Err(if git.is_empty() {
                    left
                } else {
                    format!("{left}: {git}")
                })
            }
        }
    }

    async fn archive_session(&self, session_id: &str) -> Result<(), String> {
        let id = session_id.to_string();
        tauri::async_runtime::spawn_blocking(move || store::set_session_archived(&id, true))
            .await
            .map_err(|e| e.to_string())??;
        crate::mirror::notify_sessions_changed(Some(&self.app), "archive", session_id);
        Ok(())
    }

    fn announce(&self, change: &crate::tasks::types::TasksChanged) {
        crate::tasks::emit_changed(&self.app, change);
    }
}

/// Runs the finish cleanup of `task_id` in the background (see
/// [`crate::tasks::finish`]); a no-op when the app has no session manager.
pub fn spawn_finish(app: &AppHandle, tasks: ProjectTasks, task_id: String, actor: Actor) {
    let Some(mgr) = app.try_state::<Arc<SessionManager>>() else {
        return;
    };
    let steps = Arc::new(AppFinishSteps {
        app: app.clone(),
        mgr: Arc::clone(&mgr),
        project_path: tasks.project_path.clone(),
    });
    tauri::async_runtime::spawn(async move {
        let outcome = finish_task(steps, tasks, task_id.clone(), actor).await;
        tracing::info!("task {task_id} finish cleanup: {outcome:?}");
    });
}

/// Startup: finishes the cleanup of tasks finished before the app last quit
/// (see [`crate::tasks::finish::resume_due`]) in every local, trusted project
/// that has a task store. Runs in the background; never blocks startup.
pub fn spawn_resume_cleanup(app: &AppHandle) {
    let Some(mgr) = app.try_state::<Arc<SessionManager>>() else {
        return;
    };
    let (app, mgr) = (app.clone(), Arc::clone(&mgr));
    tauri::async_runtime::spawn(async move {
        let stores = tauri::async_runtime::spawn_blocking(|| {
            store::load_projects()
                .into_iter()
                .filter(|p| p.trusted && p.path_ok && !p.is_ssh_remote())
                .filter_map(|p| match open_existing_project(&p.path) {
                    Ok(tasks) => tasks,
                    Err(error) => {
                        tracing::warn!("task store of {} not opened: {error}", p.path);
                        None
                    }
                })
                .collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        for tasks in stores {
            let steps = Arc::new(AppFinishSteps {
                app: app.clone(),
                mgr: Arc::clone(&mgr),
                project_path: tasks.project_path.clone(),
            });
            for (task_id, outcome) in resume_cleanup(steps, tasks).await {
                tracing::info!("task {task_id} cleanup resumed: {outcome:?}");
            }
        }
    });
}

/// Opens the session's chat in the main window (Tasks tab → claim row).
#[tauri::command]
pub fn tasks_open_session(app: AppHandle, session_id: String) -> Result<(), String> {
    let id = session_id.trim();
    if id.is_empty() {
        return Err("session id is required".into());
    }
    crate::tray::show_main_window(&app);
    app.emit("tray://open-session", json!({ "sessionId": id }))
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(status: TurnStatus, message: Option<&str>) -> TurnResult {
        serde_json::from_value(json!({
            "ok": status == TurnStatus::TurnStarted,
            "status": status,
            "sessionId": "s",
            "message": message,
        }))
        .unwrap()
    }

    #[test]
    fn turn_results_map_to_start_outcomes() {
        assert_eq!(
            classify_turn(&turn(TurnStatus::TurnStarted, None)),
            SendOutcome::Started
        );
        assert_eq!(
            classify_turn(&turn(TurnStatus::Queued, None)),
            SendOutcome::Queued
        );
        assert_eq!(
            classify_turn(&turn(TurnStatus::RetryLater, Some("host busy"))),
            SendOutcome::RetryLater("host busy".into())
        );
        let limit = format!(
            "connect failed: {}",
            crate::process_limits::process_limit_message(4)
        );
        assert_eq!(
            classify_turn(&turn(TurnStatus::Error, Some(&limit))),
            SendOutcome::RetryLater(limit.clone())
        );
        assert_eq!(
            classify_turn(&turn(TurnStatus::Error, Some("connect failed: boom"))),
            SendOutcome::Failed("connect failed: boom".into())
        );
        assert_eq!(
            classify_turn(&turn(TurnStatus::NotFound, None)),
            SendOutcome::Failed("NotFound".into())
        );
    }

    fn meta(id: &str, project: Option<&str>, archived: bool, updated: &str) -> store::SessionMeta {
        serde_json::from_value(json!({
            "id": id,
            "title": format!("Chat {id}"),
            "projectId": project,
            "archived": archived,
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": updated,
            "worktreeBranch": if id == "b" { Some("t-1-x") } else { None },
        }))
        .unwrap()
    }

    #[test]
    fn picker_lists_open_sessions_of_the_project_newest_first() {
        let rows = project_session_options(
            "p1",
            vec![
                meta("a", Some("p1"), false, "2026-01-02T00:00:00Z"),
                meta("b", Some("p1"), false, "2026-01-03T00:00:00Z"),
                meta("c", Some("p1"), true, "2026-01-04T00:00:00Z"),
                meta("d", Some("p2"), false, "2026-01-05T00:00:00Z"),
                meta("e", None, false, "2026-01-06T00:00:00Z"),
            ],
        );
        let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["b", "a"]);
        assert_eq!(rows[0].title, "Chat b");
        assert_eq!(rows[0].worktree_branch.as_deref(), Some("t-1-x"));
        assert_eq!(rows[1].worktree_branch, None);
    }
}
