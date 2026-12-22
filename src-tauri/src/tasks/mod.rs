//! Host-owned project task store (ADR 0009).
//!
//! One SQLite database per project under `{app_data}/tasks/{project_key}.sqlite`
//! — nothing is written into the project folder. The project key is a digest of
//! the canonical project path, so `/repo` and `/repo/` share one store.
//!
//! [`open_project`] is the single entry point for every caller: the Tauri
//! commands below (actor = user) and the agent's loopback routes ([`api`],
//! actor = the calling session). Writes are version-checked transactions
//! ([`store`]); callers emit [`CHANGED_EVENT`] with [`ProjectTasks::changed`]
//! after a committed write.
//!
//! Claims are judged against session liveness: [`install_liveness`] is called
//! once at startup with the session manager's "agent process alive" query.
//!
//! Layout: [`types`] holds the wire types and errors, [`store`] the schema and
//! writes, [`agent`] the agent operations and the Done gate, [`api`] the
//! `/v1/tasks` routes, [`mcp`] the injected `tasks` MCP server, [`source`] the
//! tracker-source mapping, [`land`] the branch fast-forward behind
//! `task_land` and [`finish`] the session cleanup after done / canceled.

pub mod agent;
pub mod api;
pub mod contracts;
pub mod dry_merge;
pub mod finish;
pub mod fixes;
pub mod graph;
pub mod land;
pub mod land_queue;
pub mod mailbox;
pub mod mcp;
pub mod notice_i18n;
pub mod notify;
pub mod prompt_i18n;
pub mod pull;
pub mod relevance;
pub mod session_start;
pub mod source;
pub mod spec;
pub mod store;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_agent;
#[cfg(test)]
mod tests_api;
#[cfg(test)]
mod tests_dry_merge;
#[cfg(test)]
mod tests_finish;
#[cfg(test)]
mod tests_fixes;
#[cfg(test)]
mod tests_graph;
#[cfg(test)]
mod tests_land;
#[cfg(test)]
mod tests_land_queue;
#[cfg(test)]
mod tests_mailbox;
#[cfg(test)]
mod tests_notify;
#[cfg(test)]
mod tests_preclaim;
#[cfg(test)]
mod tests_pull;
#[cfg(test)]
mod tests_relations;
#[cfg(test)]
mod tests_session_start;
pub mod types;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, RwLock};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tracing::warn;

use store::{SessionCursor, TaskStore};
use types::*;

/// Pushed after every committed write: `{ projectKey, projectPath, taskIds }`.
pub const CHANGED_EVENT: &str = "tasks://changed";

/// One connection per store file, shared by every caller in this process.
static STORES: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<TaskStore>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub type LivenessFn = dyn Fn(&str) -> bool + Send + Sync;

static LIVENESS: RwLock<Option<Arc<LivenessFn>>> = RwLock::new(None);

/// Installs the process-wide "does this App session have a live agent
/// process" query used to mark claims stale and allow takeover.
pub fn install_liveness(is_live: impl Fn(&str) -> bool + Send + Sync + 'static) {
    if let Ok(mut slot) = LIVENESS.write() {
        *slot = Some(Arc::new(is_live));
    }
}

/// Until a query is installed every session counts as live, so no claim is
/// ever taken over on missing information.
fn liveness() -> Arc<LivenessFn> {
    LIVENESS
        .read()
        .ok()
        .and_then(|slot| slot.clone())
        .unwrap_or_else(|| Arc::new(|_: &str| true))
}

/// Store identity of a project: `(key, canonical path)`.
pub fn project_key(project_path: &str) -> Result<(String, String), TaskError> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() {
        return Err(TaskError::invalid("projectPath is required"));
    }
    let canonical = std::fs::canonicalize(trimmed)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| trimmed.to_string());
    let normalized = canonical.replace('\\', "/");
    let normalized = normalized.trim_end_matches('/');
    let normalized = if normalized.is_empty() {
        "/"
    } else {
        normalized
    };
    let digest = Sha256::digest(normalized.as_bytes());
    let hex: String = digest[..12].iter().map(|b| format!("{b:02x}")).collect();
    Ok((format!("p-{hex}"), normalized.to_string()))
}

fn store_dir() -> PathBuf {
    crate::paths::app_data_root().join("tasks")
}

/// A project's task store, bound to its identity.
#[derive(Clone)]
pub struct ProjectTasks {
    pub key: String,
    pub project_path: String,
    store: Arc<Mutex<TaskStore>>,
    live: Arc<LivenessFn>,
}

pub fn open_project(project_path: &str) -> Result<ProjectTasks, TaskError> {
    let (key, canonical) = project_key(project_path)?;
    let path = store_dir().join(format!("{key}.sqlite"));
    let store = {
        let mut stores = STORES
            .lock()
            .map_err(|_| TaskError::storage("task store registry poisoned"))?;
        match stores.get(&path) {
            Some(store) if Path::new(&path).is_file() => store.clone(),
            _ => {
                let store = Arc::new(Mutex::new(TaskStore::open(&path)?));
                stores.insert(path, store.clone());
                store
            }
        }
    };
    Ok(ProjectTasks {
        key,
        project_path: canonical,
        store,
        live: liveness(),
    })
}

/// [`open_project`] for a project that already has a task store; `None`
/// when it never had a task, so read-only callers create no files.
pub fn open_existing_project(project_path: &str) -> Result<Option<ProjectTasks>, TaskError> {
    let (key, _) = project_key(project_path)?;
    if !store_dir().join(format!("{key}.sqlite")).is_file() {
        return Ok(None);
    }
    open_project(project_path).map(Some)
}

impl ProjectTasks {
    /// Replaces the process-wide liveness query for this handle (tests, and
    /// hosts that judge claims some other way).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn with_liveness(mut self, live: Arc<LivenessFn>) -> Self {
        self.live = live;
        self
    }

    fn lock(&self) -> Result<MutexGuard<'_, TaskStore>, TaskError> {
        self.store
            .lock()
            .map_err(|_| TaskError::storage("task store poisoned"))
    }

    pub fn list(&self) -> Result<TaskList, TaskError> {
        let mut tasks = self.lock()?.list()?;
        let live = &self.live;
        store::annotate_stale(&mut tasks, &|id: &str| live(id));
        Ok(TaskList {
            project_key: self.key.clone(),
            project_path: self.project_path.clone(),
            tasks,
        })
    }

    pub fn create(&self, actor: &Actor, input: NewTask) -> Result<Task, TaskError> {
        self.lock()?
            .create(actor, input)
            .map(|t| self.with_stale(t))
    }

    pub fn update(
        &self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        patch: TaskPatch,
    ) -> Result<Task, TaskError> {
        self.lock()?
            .update(actor, id, expected_version, patch)
            .map(|t| self.with_stale(t))
    }

    /// Returns the ids of other tasks the delete touched (children, dependents).
    pub fn delete(
        &self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
    ) -> Result<Vec<String>, TaskError> {
        self.lock()?.delete(actor, id, expected_version)
    }

    pub fn add_blocker(
        &self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        blocker_id: &str,
    ) -> Result<Task, TaskError> {
        self.lock()?
            .add_blocker(actor, id, expected_version, blocker_id)
            .map(|t| self.with_stale(t))
    }

    pub fn remove_blocker(
        &self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        blocker_id: &str,
    ) -> Result<Task, TaskError> {
        self.lock()?
            .remove_blocker(actor, id, expected_version, blocker_id)
            .map(|t| self.with_stale(t))
    }

    pub fn set_parent(
        &self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        parent_id: Option<&str>,
    ) -> Result<Task, TaskError> {
        self.lock()?
            .set_parent(actor, id, expected_version, parent_id)
            .map(|t| self.with_stale(t))
    }

    /// `task_split` for `session_id` (BOR-241). The caller announces the change.
    pub fn agent_split(
        &self,
        session_id: &str,
        task_ref: &str,
        input: agent::AgentSplit,
    ) -> Result<agent::AgentWrite<agent::AgentSplitResult>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_split(session_id, task_ref, input, &|s: &str| live(s))
    }

    /// `task_follow_up` for `session_id` (BOR-241).
    pub fn agent_follow_up(
        &self,
        session_id: &str,
        task_ref: &str,
        input: agent::AgentFollowUp,
    ) -> Result<agent::AgentWrite<agent::AgentFollowUpResult>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_follow_up(session_id, task_ref, input, &|s: &str| live(s))
    }

    /// `task_flag_breakdown` for `session_id` (BOR-241).
    pub fn agent_flag_breakdown(
        &self,
        session_id: &str,
        task_ref: &str,
        input: agent::AgentFlagBreakdown,
    ) -> Result<agent::AgentWrite<agent::AgentFlagResult>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_flag_breakdown(session_id, task_ref, input, &|s: &str| live(s))
    }

    pub fn agent_handoff(
        &self,
        session_id: &str,
        task_ref: &str,
        input: agent::AgentHandoff,
    ) -> Result<agent::AgentWrite<agent::AgentTaskRow>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_handoff(session_id, task_ref, input, &|s: &str| live(s))
    }

    pub fn agent_ack_spec(
        &self,
        session_id: &str,
        task_ref: &str,
        input: agent::AgentAckSpec,
    ) -> Result<agent::AgentWrite<agent::AgentTaskRow>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_ack_spec(session_id, task_ref, input, &|s: &str| live(s))
    }

    pub fn agent_contract(
        &self,
        session_id: &str,
        task_ref: &str,
        input: agent::AgentSetContract,
    ) -> Result<agent::AgentWrite<agent::AgentTaskRow>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_contract(session_id, task_ref, input, &|s: &str| live(s))
    }

    pub fn set_contract(
        &self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        blocker_id: &str,
        contract: Option<&str>,
    ) -> Result<Task, TaskError> {
        let task = self
            .lock()?
            .set_contract(actor, id, expected_version, blocker_id, contract)?;
        Ok(self.with_stale(task))
    }

    /// `task_send` for `session_id` (BOR-248).
    pub fn agent_send(
        &self,
        session_id: &str,
        input: mailbox::AgentSend,
    ) -> Result<agent::AgentWrite<mailbox::AgentSendResult>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_send_at(session_id, input, &|s: &str| live(s), chrono::Utc::now())
    }

    /// `task_inbox` for `session_id` (BOR-248).
    pub fn agent_inbox(
        &self,
        session_id: &str,
        after: Option<i64>,
    ) -> Result<mailbox::AgentInbox, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_inbox_at(session_id, after, &|s: &str| live(s), chrono::Utc::now())
    }

    /// One task's live soft claims (task detail).
    pub fn soft_claims(&self, task_id: &str) -> Result<Vec<mailbox::AgentSoftClaim>, TaskError> {
        let live = &self.live;
        let store = self.lock()?;
        let id = store::resolve_ref(store.conn(), task_id)?;
        store.soft_claims(&id, &|s: &str| live(s), chrono::Utc::now())
    }

    /// `task_fix` for `session_id` (BOR-246).
    pub fn agent_fix(
        &self,
        session_id: &str,
        task_ref: &str,
        input: fixes::AgentFix,
    ) -> Result<agent::AgentWrite<fixes::AgentFixResult>, TaskError> {
        self.lock()?.agent_fix(session_id, task_ref, input)
    }

    pub fn open_fix(
        &self,
        actor: &Actor,
        fixed_id: &str,
        title: Option<&str>,
        block_dependents: bool,
    ) -> Result<fixes::OpenedFix, TaskError> {
        self.lock()?
            .open_fix(actor, fixed_id, title, block_dependents)
    }

    pub fn agent_scope(
        &self,
        session_id: &str,
        task_ref: &str,
        input: agent::AgentScope,
    ) -> Result<agent::AgentWrite<agent::AgentScopeRow>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_scope(session_id, task_ref, input, &|s: &str| live(s))
    }

    /// What a task session's opening prompt carries (BOR-243).
    pub fn opening_context(&self, id: &str) -> Result<pull::OpeningContext, TaskError> {
        self.lock()?.opening_context(id)
    }

    pub fn agent_changes(
        &self,
        session_id: &str,
        query: pull::AgentChangesQuery,
    ) -> Result<pull::AgentChanges, TaskError> {
        self.lock()?.agent_changes(session_id, query)
    }

    pub fn agent_spec(
        &self,
        session_id: &str,
        section: Option<&str>,
    ) -> Result<pull::AgentSpec, TaskError> {
        self.lock()?.agent_spec(session_id, section)
    }

    pub fn agent_handoff_read(
        &self,
        session_id: &str,
        task_ref: &str,
    ) -> Result<pull::AgentHandoffRead, TaskError> {
        self.lock()?.agent_handoff_read(session_id, task_ref)
    }

    pub fn record_spec_change(
        &self,
        actor: &Actor,
        markdown: &str,
        summary: Option<&str>,
    ) -> Result<Option<spec::SpecChange>, TaskError> {
        self.lock()?.record_spec_change(actor, markdown, summary)
    }

    #[allow(dead_code)]
    pub fn current_spec_revision(&self) -> Result<i64, TaskError> {
        self.lock()?.current_spec_revision()
    }

    #[allow(dead_code)]
    pub fn pending_spec_notice(
        &self,
        session_id: &str,
    ) -> Result<Option<spec::SpecNotice>, TaskError> {
        self.lock()?.pending_spec_notice(session_id)
    }

    pub fn release(&self, actor: &Actor, id: &str) -> Result<Task, TaskError> {
        self.lock()?.release(actor, id).map(|t| self.with_stale(t))
    }

    pub fn history(&self, id: &str) -> Result<Vec<HistoryEntry>, TaskError> {
        self.lock()?.history(id)
    }

    /// Sequence number of the newest change-record entry (ADR 0010).
    pub fn ledger_head(&self) -> Result<i64, TaskError> {
        self.lock()?.ledger_head()
    }

    /// Project change record entries after `after` (ADR 0010).
    #[cfg_attr(not(test), allow(dead_code))] // first callers: BOR-243 / BOR-244
    pub fn ledger_after(&self, after: i64, limit: i64) -> Result<Vec<LedgerEntry>, TaskError> {
        self.lock()?.ledger_after(after, limit)
    }

    /// Unfinished tasks executed by the session on their worktree (BOR-245).
    pub fn running_task_sessions(&self) -> Result<Vec<notify::RunningTaskSession>, TaskError> {
        self.lock()?.running_task_sessions()
    }

    pub fn pending_notice(
        &self,
        session: &notify::RunningTaskSession,
    ) -> Result<notify::PendingNotice, TaskError> {
        self.lock()?.pending_notice(session)
    }

    pub fn ack_notice(
        &self,
        session: &notify::RunningTaskSession,
        notice: &notify::PendingNotice,
    ) -> Result<(), TaskError> {
        self.lock()?.ack_notice(session, notice)
    }

    /// Catch-up point (BOR-244) for one task of the session.
    pub fn catch_up(
        &self,
        session_id: &str,
        task_ref: &str,
        lang: &str,
    ) -> Result<Option<String>, TaskError> {
        self.lock()?.catch_up(session_id, task_ref, lang)
    }

    /// Catch-up point at the start of a turn of `session_id`.
    pub fn catch_up_session(
        &self,
        session_id: &str,
        lang: &str,
    ) -> Result<Option<String>, TaskError> {
        self.lock()?.catch_up_session(session_id, lang)
    }

    pub fn refresh_scope(
        &self,
        session: &notify::RunningTaskSession,
        files: &[String],
    ) -> Result<notify::ScopeRefresh, TaskError> {
        self.lock()?.refresh_scope(session, files)
    }

    /// A task session's start point and cursor, if it was started from a snapshot.
    #[cfg_attr(not(test), allow(dead_code))] // first callers: BOR-243 / BOR-244
    pub fn session_cursor(&self, id: &str) -> Result<Option<SessionCursor>, TaskError> {
        self.lock()?.session_cursor(id)
    }

    /// A task key (`T-12`) or id → the task, with stale claims marked.
    pub fn resolve(&self, task_ref: &str) -> Result<Task, TaskError> {
        let store = self.lock()?;
        let id = store::resolve_ref(store.conn(), task_ref)?;
        store::load_task(store.conn(), &id).map(|t| self.with_stale(t))
    }

    pub fn check_claim(
        &self,
        claimant: &str,
        preclaim_by: Option<&str>,
        id: &str,
    ) -> Result<Task, TaskError> {
        let live = &self.live;
        self.lock()?
            .check_claim(claimant, preclaim_by, id, &|s: &str| live(s))
    }

    pub fn claim_with(&self, req: store::ClaimRequest<'_>, id: &str) -> Result<Task, TaskError> {
        let live = &self.live;
        self.lock()?
            .claim_with(req, id, &|s: &str| live(s))
            .map(|t| self.with_stale(t))
    }

    pub fn release_start(
        &self,
        actor: &Actor,
        id: &str,
        claimant: &str,
    ) -> Result<Task, TaskError> {
        self.lock()?
            .release_start(actor, id, claimant)
            .map(|t| self.with_stale(t))
    }

    /// Where the task session for `id` works: path, branch and base branch
    /// (what landing fast-forwards onto what).
    pub fn task_worktree(&self, id: &str) -> Result<Option<TaskWorktree>, TaskError> {
        self.lock()?.task_worktree(id)
    }

    pub fn land_target(
        &self,
        session_id: &str,
        task_ref: &str,
    ) -> Result<(Task, TaskWorktree), TaskError> {
        let live = &self.live;
        self.lock()?
            .land_target(session_id, task_ref, &|s: &str| live(s))
    }

    pub fn mark_landed(
        &self,
        actor: &Actor,
        id: &str,
        commit: &str,
        worktree: &TaskWorktree,
        touched_files: &[String],
    ) -> Result<Task, TaskError> {
        self.lock()?
            .mark_landed(actor, id, commit, worktree, touched_files)
            .map(|t| self.with_stale(t))
    }

    pub fn mark_cleanup(
        &self,
        actor: &Actor,
        id: &str,
        state: CleanupState,
        detail: Option<&str>,
    ) -> Result<Task, TaskError> {
        self.lock()?
            .mark_cleanup(actor, id, state, detail)
            .map(|t| self.with_stale(t))
    }

    pub fn finish_archived(
        &self,
        actor: &Actor,
        id: &str,
        worktree: &TaskWorktree,
    ) -> Result<Task, TaskError> {
        self.lock()?
            .finish_archived(actor, id, worktree)
            .map(|t| self.with_stale(t))
    }

    /// Every claimed, unfinished task with its claiming session (stale ones
    /// included: the session still worked on it).
    pub fn session_claims(&self) -> Result<Vec<SessionTaskClaim>, TaskError> {
        Ok(self
            .lock()?
            .list()?
            .into_iter()
            .filter(|t| !t.status.is_finished())
            .filter_map(|t| {
                let claim = t.claim?;
                Some(SessionTaskClaim {
                    project_path: self.project_path.clone(),
                    session_id: claim.session_id,
                    task_id: t.id,
                    key: t.key,
                    title: t.title,
                    status: t.status,
                })
            })
            .collect())
    }

    pub fn agent_list(
        &self,
        session_id: &str,
        filter: &agent::AgentListFilter,
    ) -> Result<Vec<agent::AgentTaskRow>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_list(session_id, filter, &|s: &str| live(s))
    }

    pub fn agent_get(
        &self,
        session_id: &str,
        task_ref: &str,
    ) -> Result<agent::AgentTaskDetail, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_get(session_id, task_ref, &|s: &str| live(s))
    }

    pub fn agent_create(
        &self,
        session_id: &str,
        input: agent::AgentNewTask,
    ) -> Result<agent::AgentWrite<agent::AgentTaskRow>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_create(session_id, input, &|s: &str| live(s))
    }

    pub fn agent_update(
        &self,
        session_id: &str,
        task_ref: &str,
        update: agent::AgentUpdate,
    ) -> Result<agent::AgentWrite<agent::AgentUpdateResult>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_update(session_id, task_ref, update, &|s: &str| live(s))
    }

    pub fn agent_claim(
        &self,
        session_id: &str,
        task_ref: &str,
    ) -> Result<agent::AgentWrite<agent::AgentTaskRow>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_claim(session_id, task_ref, &|s: &str| live(s))
    }

    pub fn agent_release(
        &self,
        session_id: &str,
        task_ref: &str,
    ) -> Result<agent::AgentWrite<agent::AgentTaskRow>, TaskError> {
        let live = &self.live;
        self.lock()?
            .agent_release(session_id, task_ref, &|s: &str| live(s))
    }

    pub fn agent_next(&self, session_id: &str) -> Result<Option<agent::AgentTaskRow>, TaskError> {
        let live = &self.live;
        self.lock()?.agent_next(session_id, &|s: &str| live(s))
    }

    pub fn changed(&self, task_ids: Vec<String>) -> TasksChanged {
        TasksChanged {
            project_key: self.key.clone(),
            project_path: self.project_path.clone(),
            task_ids,
        }
    }

    fn with_stale(&self, task: Task) -> Task {
        let live = &self.live;
        let mut one = [task];
        store::annotate_stale(&mut one, &|id: &str| live(id));
        let [task] = one;
        task
    }
}

pub fn emit_changed(app: &AppHandle, change: &TasksChanged) {
    if let Err(error) = app.emit(CHANGED_EVENT, change) {
        warn!("tasks changed emit failed: {error}");
    }
}

/// SQLite calls block; keep them off the async runtime's worker threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, TaskError> + Send + 'static,
) -> Result<T, TaskError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(TaskError::storage)?
}

#[tauri::command]
pub async fn tasks_list(project_path: String) -> Result<TaskList, TaskError> {
    blocking(move || open_project(&project_path)?.list()).await
}

#[tauri::command]
pub async fn tasks_create(
    app: AppHandle,
    project_path: String,
    input: NewTask,
) -> Result<Task, TaskError> {
    let (task, change) = blocking(move || {
        let tasks = open_project(&project_path)?;
        let task = tasks.create(&Actor::User, input)?;
        let change = tasks.changed(vec![task.id.clone()]);
        Ok((task, change))
    })
    .await?;
    emit_changed(&app, &change);
    Ok(task)
}

#[tauri::command]
pub async fn tasks_update(
    app: AppHandle,
    project_path: String,
    id: String,
    expected_version: i64,
    patch: TaskPatch,
) -> Result<Task, TaskError> {
    let finishing = patch.status.is_some_and(TaskStatus::is_finished);
    let (task, change, tasks) = blocking(move || {
        let tasks = open_project(&project_path)?;
        let task = tasks.update(&Actor::User, &id, expected_version, patch)?;
        // A patch that changes nothing commits nothing, so there is nothing to announce.
        let change =
            (task.version != expected_version).then(|| tasks.changed(vec![task.id.clone()]));
        Ok((task, change, tasks))
    })
    .await?;
    if let Some(change) = change {
        emit_changed(&app, &change);
        if finishing {
            crate::task_sessions::spawn_finish(&app, tasks, task.id.clone(), Actor::User);
        }
    }
    Ok(task)
}

#[tauri::command]
pub async fn tasks_delete(
    app: AppHandle,
    project_path: String,
    id: String,
    expected_version: i64,
) -> Result<(), TaskError> {
    let change = blocking(move || {
        let tasks = open_project(&project_path)?;
        let mut touched = tasks.delete(&Actor::User, &id, expected_version)?;
        touched.insert(0, id);
        Ok(tasks.changed(touched))
    })
    .await?;
    emit_changed(&app, &change);
    Ok(())
}

/// Runs one user write on a task and announces it unless nothing changed
/// (the returned version still equals `expected_version`).
async fn user_write(
    app: AppHandle,
    project_path: String,
    expected_version: Option<i64>,
    write: impl FnOnce(&ProjectTasks) -> Result<Task, TaskError> + Send + 'static,
) -> Result<Task, TaskError> {
    let (task, change) = blocking(move || {
        let tasks = open_project(&project_path)?;
        let task = write(&tasks)?;
        let change =
            (Some(task.version) != expected_version).then(|| tasks.changed(vec![task.id.clone()]));
        Ok((task, change))
    })
    .await?;
    if let Some(change) = change {
        emit_changed(&app, &change);
    }
    Ok(task)
}

#[tauri::command]
pub async fn tasks_add_blocker(
    app: AppHandle,
    project_path: String,
    id: String,
    expected_version: i64,
    blocker_id: String,
) -> Result<Task, TaskError> {
    user_write(app, project_path, Some(expected_version), move |tasks| {
        tasks.add_blocker(&Actor::User, &id, expected_version, &blocker_id)
    })
    .await
}

/// The user states (or clears, with `None`) what `id` expects from `blocker_id`.
#[tauri::command]
pub async fn tasks_set_contract(
    app: AppHandle,
    project_path: String,
    id: String,
    expected_version: i64,
    blocker_id: String,
    contract: Option<String>,
) -> Result<Task, TaskError> {
    user_write(app, project_path, Some(expected_version), move |tasks| {
        tasks.set_contract(
            &Actor::User,
            &id,
            expected_version,
            &blocker_id,
            contract.as_deref(),
        )
    })
    .await
}

/// The user opens a fix task for done `id` (BOR-246); returns the fix.
#[tauri::command]
pub async fn tasks_create_fix(
    app: AppHandle,
    project_path: String,
    id: String,
    title: Option<String>,
    block_dependents: Option<bool>,
) -> Result<Task, TaskError> {
    let (fix, change) = blocking(move || {
        let tasks = open_project(&project_path)?;
        let opened = tasks.open_fix(
            &Actor::User,
            &id,
            title.as_deref(),
            block_dependents.unwrap_or(true),
        )?;
        let change = tasks.changed(opened.changed());
        Ok((tasks.with_stale(opened.fix), change))
    })
    .await?;
    emit_changed(&app, &change);
    Ok(fix)
}

#[tauri::command]
pub async fn tasks_remove_blocker(
    app: AppHandle,
    project_path: String,
    id: String,
    expected_version: i64,
    blocker_id: String,
) -> Result<Task, TaskError> {
    user_write(app, project_path, Some(expected_version), move |tasks| {
        tasks.remove_blocker(&Actor::User, &id, expected_version, &blocker_id)
    })
    .await
}

#[tauri::command]
pub async fn tasks_set_parent(
    app: AppHandle,
    project_path: String,
    id: String,
    expected_version: i64,
    parent_id: Option<String>,
) -> Result<Task, TaskError> {
    user_write(app, project_path, Some(expected_version), move |tasks| {
        tasks.set_parent(&Actor::User, &id, expected_version, parent_id.as_deref())
    })
    .await
}

/// The user ends any claim, live or stale.
#[tauri::command]
pub async fn tasks_release(
    app: AppHandle,
    project_path: String,
    id: String,
) -> Result<Task, TaskError> {
    user_write(app, project_path, None, move |tasks| {
        tasks.release(&Actor::User, &id)
    })
    .await
}

#[tauri::command]
pub async fn tasks_history(
    project_path: String,
    id: String,
) -> Result<Vec<HistoryEntry>, TaskError> {
    blocking(move || open_project(&project_path)?.history(&id)).await
}

#[tauri::command]
pub async fn tasks_soft_claims(
    project_path: String,
    id: String,
) -> Result<Vec<mailbox::AgentSoftClaim>, TaskError> {
    blocking(move || open_project(&project_path)?.soft_claims(&id)).await
}
