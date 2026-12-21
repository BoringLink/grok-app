//! Host delivery of task notices (BOR-245, ADR 0010): every tick, each
//! running task session that is idle gets its effective scope refreshed from
//! its worktree (a turn boundary) and, when something relevant changed
//! underneath it, one host-written turn. Busy sessions wait for the next
//! tick, so a notice never lands mid-tool. Lines, relevance and the cursor
//! live in [`crate::tasks::notify`]; this module only schedules and sends.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use tracing::{info, warn};

use crate::session_api::TurnStatus;
use crate::session_manager::SessionManager;
use crate::store;
use crate::tasks::land::worktree_changed_files;
use crate::tasks::notify::{compose, RunningTaskSession};
use crate::tasks::{open_existing_project, ProjectTasks};

/// Origin of a notice turn: the transcript marks it as host-injected.
pub const TASK_NOTICE_ORIGIN: &str = "task_notice";

const TICK: Duration = Duration::from_secs(6);
const BOOT_DELAY: Duration = Duration::from_secs(12);
/// How often the list of projects with a task store is re-read.
const PROJECTS_TTL: Duration = Duration::from_secs(60);

static STARTED: AtomicBool = AtomicBool::new(false);

fn load_stores() -> Vec<ProjectTasks> {
    store::load_projects()
        .into_iter()
        .filter(|p| p.trusted && p.path_ok && !p.is_ssh_remote())
        .filter_map(|p| open_existing_project(&p.path).ok().flatten())
        .collect()
}

enum Sent {
    Delivered,
    Later,
    Dropped(String),
}

async fn send(app: &AppHandle, mgr: &Arc<SessionManager>, session_id: &str, prompt: &str) -> Sent {
    let prepared = match crate::session_api::prepare_send(session_id, prompt, TASK_NOTICE_ORIGIN) {
        Ok(prepared) => prepared,
        Err(result) => return Sent::Dropped(result.message.unwrap_or_default()),
    };
    let result = crate::session_api::dispatch_turn_or_timeout(app, mgr, prepared).await;
    match result.status {
        TurnStatus::TurnStarted | TurnStatus::Queued => Sent::Delivered,
        TurnStatus::RetryLater | TurnStatus::AppNotRunning => Sent::Later,
        _ => Sent::Dropped(
            result
                .message
                .unwrap_or_else(|| format!("{:?}", result.status)),
        ),
    }
}

/// One session's turn boundary: refresh its scope, then deliver what it is owed.
async fn visit(
    app: &AppHandle,
    mgr: &Arc<SessionManager>,
    tasks: &ProjectTasks,
    session: RunningTaskSession,
) {
    let sid = session.session_id.clone();
    if !mgr.session_process_alive(&sid) || mgr.session_turn_busy(&sid) {
        return;
    }
    let (tasks_bg, session_bg) = (tasks.clone(), session.clone());
    let pending = tauri::async_runtime::spawn_blocking(move || {
        if let Some(files) =
            worktree_changed_files(&session_bg.worktree_path, session_bg.base_commit.as_deref())
        {
            if files != session_bg.scope.observed {
                if let Err(error) = tasks_bg.refresh_scope(&session_bg, &files) {
                    warn!(target: "task_notices", "scope of {} not refreshed: {error}", session_bg.key);
                }
            }
        }
        tasks_bg.pending_notice(&session_bg)
    })
    .await;
    let notice = match pending {
        Ok(Ok(notice)) => notice,
        Ok(Err(error)) => {
            warn!(target: "task_notices", "notice for {} not read: {error}", session.key);
            return;
        }
        Err(_) => return,
    };
    let lang = crate::tray_i18n::app_locale().as_tag().to_string();
    if let Some(prompt) = compose(&lang, &session.key, &notice.lines) {
        // The agent may have started a turn while the notice was built.
        if mgr.session_turn_busy(&sid) {
            return;
        }
        match send(app, mgr, &sid, &prompt).await {
            Sent::Delivered => {
                info!(target: "task_notices", session = %sid, task = %session.key, lines = notice.lines.len(), "task notice delivered");
            }
            Sent::Later => return,
            Sent::Dropped(reason) => {
                warn!(target: "task_notices", session = %sid, task = %session.key, "task notice dropped: {reason}");
            }
        }
    } else if notice.scanned_to <= session.cursor.unwrap_or(-1) && notice.inbox_ids.is_empty() {
        return;
    }
    if let Err(error) = tasks.ack_notice(&session, &notice) {
        warn!(target: "task_notices", "cursor of {} not advanced: {error}", session.key);
    }
}

/// Start the background delivery loop (call once from app setup).
pub fn start(app: AppHandle) {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(BOOT_DELAY).await;
        let mut stores: Vec<ProjectTasks> = Vec::new();
        let mut loaded_at: Option<Instant> = None;
        loop {
            let Some(mgr) = app
                .try_state::<Arc<SessionManager>>()
                .map(|m| m.inner().clone())
            else {
                tokio::time::sleep(TICK).await;
                continue;
            };
            if loaded_at.is_none_or(|at| at.elapsed() >= PROJECTS_TTL) {
                stores = tauri::async_runtime::spawn_blocking(load_stores)
                    .await
                    .unwrap_or_default();
                loaded_at = Some(Instant::now());
            }
            for tasks in &stores {
                let list = tasks.clone();
                let sessions =
                    tauri::async_runtime::spawn_blocking(move || list.running_task_sessions())
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .unwrap_or_default();
                for session in sessions {
                    visit(&app, &mgr, tasks, session).await;
                }
            }
            tokio::time::sleep(TICK).await;
        }
    });
}
