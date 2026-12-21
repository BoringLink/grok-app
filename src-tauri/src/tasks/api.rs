//! Loopback `/v1/tasks/…` routes: the agent path to the project task store.
//!
//! Served by the session API (same listener, same token) and driven by the
//! injected `tasks` MCP server ([`super::mcp`]). Every route names the calling
//! session (`?session_id=`); the host resolves that session to its project —
//! the project root, also for a session running in a linked worktree — and
//! acts as `Actor::Session`. Each committed write is announced on
//! `tasks://changed`, so the Tasks tab follows agent edits live.
//!
//! Errors are `{ ok: false, code, message, …fields }` with the store's typed
//! `code`; agents cannot delete (`DELETE` answers `forbidden`). A write that
//! moves a task to done or canceled hands it to [`TasksHost::finished`] for
//! the session cleanup ([`super::finish`]).

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::agent::{AgentListFilter, AgentNewTask, AgentUpdate, AgentWrite};
use super::pull::AgentChangesQuery;
use super::types::{Actor, TaskError, TaskStatus, TasksChanged};
use super::ProjectTasks;

pub const TASKS_ROUTE: &str = "/v1/tasks";
pub const TASKS_NEXT_ROUTE: &str = "/v1/tasks/next";
pub const TASKS_CHANGES_ROUTE: &str = "/v1/tasks/changes";
pub const TASKS_SPEC_ROUTE: &str = "/v1/tasks/spec";
pub const TASKS_MESSAGES_ROUTE: &str = "/v1/tasks/messages";
pub const TASK_ROUTE: &str = "/v1/tasks/{task}";
pub const TASK_CLAIM_ROUTE: &str = "/v1/tasks/{task}/claim";
pub const TASK_RELEASE_ROUTE: &str = "/v1/tasks/{task}/release";
pub const TASK_SESSION_ROUTE: &str = "/v1/tasks/{task}/session";
pub const TASK_LAND_ROUTE: &str = "/v1/tasks/{task}/land";
pub const TASK_SPLIT_ROUTE: &str = "/v1/tasks/{task}/split";
pub const TASK_FOLLOW_UP_ROUTE: &str = "/v1/tasks/{task}/follow-up";
pub const TASK_FLAG_BREAKDOWN_ROUTE: &str = "/v1/tasks/{task}/flag-breakdown";
pub const TASK_HANDOFF_ROUTE: &str = "/v1/tasks/{task}/handoff";
pub const TASK_ACK_SPEC_ROUTE: &str = "/v1/tasks/{task}/ack-spec";
pub const TASK_SCOPE_ROUTE: &str = "/v1/tasks/{task}/scope";
pub const TASK_CONTRACT_ROUTE: &str = "/v1/tasks/{task}/contract";
pub const TASK_FIX_ROUTE: &str = "/v1/tasks/{task}/fix";

/// What the routes need from the running app.
pub trait TasksHost: Send + Sync + 'static {
    /// The task store of the project `session_id` belongs to; `forbidden`
    /// when the session is unknown or its project is not a trusted one.
    fn open_for_session(&self, session_id: &str) -> Result<ProjectTasks, TaskError>;
    /// Announce a committed write.
    fn changed(&self, change: &TasksChanged);
    /// Start a task session for `task_ref` on behalf of the calling session
    /// (worktree + session + claim + opening prompt, all or nothing) and
    /// announce the change itself.
    fn start_session(
        &self,
        session_id: String,
        task_ref: String,
    ) -> BoxFuture<'static, Result<Value, TaskError>>;
    /// `task_id` just moved to done or canceled by `actor`: run the session
    /// cleanup in the background (archive, collect, flags).
    fn finished(&self, tasks: &ProjectTasks, task_id: &str, actor: &Actor);
}

#[derive(Clone)]
struct ApiState {
    token: Arc<str>,
    host: Arc<dyn TasksHost>,
}

/// The `/v1/tasks` routes, ready to merge into the session API router.
pub fn router(token: &str, host: Arc<dyn TasksHost>) -> Router {
    let state = ApiState {
        token: Arc::from(token),
        host,
    };
    Router::new()
        .route(TASKS_ROUTE, get(list_tasks).post(create_task))
        .route(TASKS_NEXT_ROUTE, get(next_task))
        .route(TASKS_CHANGES_ROUTE, get(list_changes))
        .route(TASKS_SPEC_ROUTE, get(read_spec))
        .route(
            TASK_ROUTE,
            get(get_task).patch(update_task).delete(delete_task),
        )
        .route(TASK_CLAIM_ROUTE, post(claim_task))
        .route(TASK_RELEASE_ROUTE, post(release_task))
        .route(TASK_SESSION_ROUTE, post(start_task_session))
        .route(TASK_LAND_ROUTE, post(land_task))
        .route(TASK_SPLIT_ROUTE, post(split_task))
        .route(TASK_FOLLOW_UP_ROUTE, post(follow_up_task))
        .route(TASK_FLAG_BREAKDOWN_ROUTE, post(flag_breakdown_task))
        .route(TASK_HANDOFF_ROUTE, get(read_handoff).post(handoff_task))
        .route(TASK_ACK_SPEC_ROUTE, post(ack_spec_task))
        .route(TASK_SCOPE_ROUTE, post(scope_task))
        .route(TASK_CONTRACT_ROUTE, post(contract_task))
        .route(TASK_FIX_ROUTE, post(fix_task))
        .route(TASKS_MESSAGES_ROUTE, get(read_inbox).post(send_message))
        .with_state(state)
}

#[derive(Debug, Default, Deserialize)]
struct SessionQuery {
    #[serde(default)]
    session_id: Option<String>,
    /// Comma-separated statuses (`task_list`).
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    ready_only: Option<bool>,
    /// `task_changes`: entries after this sequence number.
    #[serde(default)]
    after: Option<i64>,
    #[serde(default)]
    relevant: Option<bool>,
    #[serde(default)]
    limit: Option<i64>,
    /// `task_spec`: one section id.
    #[serde(default)]
    section: Option<String>,
}

fn status_of(error: &TaskError) -> StatusCode {
    match error {
        TaskError::NotFound { .. } => StatusCode::NOT_FOUND,
        TaskError::InvalidInput { .. } => StatusCode::BAD_REQUEST,
        TaskError::Forbidden { .. } => StatusCode::FORBIDDEN,
        TaskError::Storage { .. } => StatusCode::INTERNAL_SERVER_ERROR,
        TaskError::VersionConflict { .. }
        | TaskError::AlreadyClaimed { .. }
        | TaskError::NotReady { .. }
        | TaskError::ReviewRequired { .. }
        | TaskError::ReadyUnclaimed { .. }
        | TaskError::NoGit { .. }
        | TaskError::MainDirty { .. }
        | TaskError::BaseMoved { .. }
        | TaskError::Conflict { .. }
        | TaskError::SpecChanged { .. }
        | TaskError::LandQueued { .. } => StatusCode::CONFLICT,
        TaskError::RetryLater { .. } => StatusCode::SERVICE_UNAVAILABLE,
        TaskError::StartFailed { .. } => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

#[cfg(test)]
pub(super) fn status_code_of(error: &TaskError) -> u16 {
    status_of(error).as_u16()
}

fn error_response(error: TaskError) -> Response {
    error_response_with(error, None)
}

fn error_response_with(error: TaskError, extra: Option<(&str, Value)>) -> Response {
    let mut body = serde_json::to_value(&error).unwrap_or_else(|_| json!({}));
    if let Value::Object(map) = &mut body {
        map.insert("ok".into(), Value::Bool(false));
        // `invalid_input` / `forbidden` already carry their own `message`.
        map.entry("message")
            .or_insert_with(|| Value::String(error.to_string()));
        if let Some((key, value)) = extra {
            map.insert(key.into(), value);
        }
    }
    (status_of(&error), Json(body)).into_response()
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({
            "ok": false,
            "code": "unauthorized",
            "message": "missing or invalid token",
        })),
    )
        .into_response()
}

fn parse_body<T: DeserializeOwned + Default>(body: &Bytes) -> Result<T, TaskError> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(T::default());
    }
    serde_json::from_slice(body).map_err(|e| TaskError::invalid(format!("bad request body: {e}")))
}

fn parse_statuses(raw: Option<&str>) -> Result<Vec<TaskStatus>, TaskError> {
    raw.unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            TaskStatus::parse(s).ok_or_else(|| TaskError::invalid(format!("unknown status {s}")))
        })
        .collect()
}

fn session_param(session_id: Option<String>) -> Result<String, TaskError> {
    session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| TaskError::invalid("session_id is required"))
}

/// One agent call: token, session, the session's store and the work. The
/// write's committed ids are announced; tasks it finished get their cleanup.
async fn run_write<T: Serialize + Send + 'static>(
    state: ApiState,
    headers: &HeaderMap,
    session_id: Option<String>,
    work: impl FnOnce(&ProjectTasks, &str) -> Result<AgentWrite<T>, TaskError> + Send + 'static,
) -> Response {
    if !crate::session_api::token_ok(headers, &state.token) {
        return unauthorized();
    }
    let session_id = match session_param(session_id) {
        Ok(session_id) => session_id,
        Err(error) => return error_response(error),
    };
    let host = state.host.clone();
    let result = tokio::task::spawn_blocking(move || {
        let tasks = host.open_for_session(&session_id)?;
        let write = work(&tasks, &session_id)?;
        if !write.changed.is_empty() {
            host.changed(&tasks.changed(write.changed));
        }
        let actor = Actor::Session { session_id };
        for id in &write.finished {
            host.finished(&tasks, id, &actor);
        }
        Ok(write.value)
    })
    .await
    .map_err(TaskError::storage)
    .and_then(|r| r);
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => error_response(error),
    }
}

/// [`run_write`] for a read or a write that reports its ids itself.
async fn run<T: Serialize + Send + 'static>(
    state: ApiState,
    headers: &HeaderMap,
    session_id: Option<String>,
    work: impl FnOnce(&ProjectTasks, &str) -> Result<(T, Vec<String>), TaskError> + Send + 'static,
) -> Response {
    run_write(state, headers, session_id, move |tasks, sid| {
        let (value, changed) = work(tasks, sid)?;
        Ok(AgentWrite {
            value,
            changed,
            finished: Vec::new(),
        })
    })
    .await
}

async fn list_tasks(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Query(q): Query<SessionQuery>,
) -> Response {
    let statuses = match parse_statuses(q.status.as_deref()) {
        Ok(statuses) => statuses,
        Err(error) => return error_response(error),
    };
    let filter = AgentListFilter {
        statuses,
        ready_only: q.ready_only.unwrap_or(false),
    };
    run(state, &headers, q.session_id, move |tasks, sid| {
        let rows = tasks.agent_list(sid, &filter)?;
        Ok((json!({ "tasks": rows }), Vec::new()))
    })
    .await
}

async fn next_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Query(q): Query<SessionQuery>,
) -> Response {
    run(state, &headers, q.session_id, move |tasks, sid| {
        Ok((json!({ "task": tasks.agent_next(sid)? }), Vec::new()))
    })
    .await
}

async fn get_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
) -> Response {
    run(state, &headers, q.session_id, move |tasks, sid| {
        Ok((tasks.agent_get(sid, &task)?, Vec::new()))
    })
    .await
}

async fn create_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: AgentNewTask = parse_body(&body)?;
        tasks.agent_create(sid, input)
    })
    .await
}

async fn update_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let update: AgentUpdate = parse_body(&body)?;
        let write = tasks.agent_update(sid, &task, update)?;
        let mut value = serde_json::to_value(&write.value).map_err(TaskError::storage)?;
        if write.value.task.status == TaskStatus::Done {
            with_catch_up(
                &mut value,
                tasks.catch_up(sid, &write.value.task.key, &host_lang())?,
            );
        }
        Ok(AgentWrite {
            value,
            changed: write.changed,
            finished: write.finished,
        })
    })
    .await
}

/// Catch-up summaries (BOR-244) are written in the app's language, like the
/// notices and the opening prompt.
fn host_lang() -> String {
    crate::tray_i18n::app_locale().as_tag().to_string()
}

fn with_catch_up(value: &mut Value, catch_up: Option<String>) {
    if let (Value::Object(map), Some(text)) = (value, catch_up) {
        map.insert("catchUp".into(), Value::String(text));
    }
}

/// Agents cancel instead of deleting; only the user deletes, from the UI.
async fn delete_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(_task): Path<String>,
) -> Response {
    if !crate::session_api::token_ok(&headers, &state.token) {
        return unauthorized();
    }
    error_response(TaskError::forbidden(
        "agents cannot delete tasks; set status to canceled instead",
    ))
}

async fn claim_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        tasks.agent_claim(sid, &task)
    })
    .await
}

/// `task_split`: the caller's claimed task becomes the parent of new subtasks.
async fn split_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: super::agent::AgentSplit = parse_body(&body)?;
        tasks.agent_split(sid, &task, input)
    })
    .await
}

/// `task_follow_up`: a new task that waits for the caller's claimed task.
async fn follow_up_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: super::agent::AgentFollowUp = parse_body(&body)?;
        tasks.agent_follow_up(sid, &task, input)
    })
    .await
}

/// `task_flag_breakdown`: the caller's claimed task gets a re-plan task.
async fn flag_breakdown_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: super::agent::AgentFlagBreakdown = parse_body(&body)?;
        tasks.agent_flag_breakdown(sid, &task, input)
    })
    .await
}

async fn handoff_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: super::agent::AgentHandoff = parse_body(&body)?;
        tasks.agent_handoff(sid, &task, input)
    })
    .await
}

async fn read_handoff(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
) -> Response {
    run(state, &headers, q.session_id, move |tasks, sid| {
        Ok((tasks.agent_handoff_read(sid, &task)?, Vec::new()))
    })
    .await
}

async fn list_changes(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Query(q): Query<SessionQuery>,
) -> Response {
    let query = AgentChangesQuery {
        after: q.after,
        relevant: q.relevant,
        limit: q.limit,
    };
    run(state, &headers, q.session_id, move |tasks, sid| {
        Ok((tasks.agent_changes(sid, query)?, Vec::new()))
    })
    .await
}

async fn read_spec(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Query(q): Query<SessionQuery>,
) -> Response {
    let section = q.section;
    run(state, &headers, q.session_id, move |tasks, sid| {
        Ok((tasks.agent_spec(sid, section.as_deref())?, Vec::new()))
    })
    .await
}

async fn ack_spec_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: super::agent::AgentAckSpec = parse_body(&body)?;
        tasks.agent_ack_spec(sid, &task, input)
    })
    .await
}

async fn contract_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: super::agent::AgentSetContract = parse_body(&body)?;
        tasks.agent_contract(sid, &task, input)
    })
    .await
}

async fn send_message(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: super::mailbox::AgentSend = parse_body(&body)?;
        tasks.agent_send(sid, input)
    })
    .await
}

async fn read_inbox(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Query(q): Query<SessionQuery>,
) -> Response {
    let after = q.after;
    run(state, &headers, q.session_id, move |tasks, sid| {
        Ok((tasks.agent_inbox(sid, after)?, Vec::new()))
    })
    .await
}

async fn fix_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: super::fixes::AgentFix = parse_body(&body)?;
        tasks.agent_fix(sid, &task, input)
    })
    .await
}

async fn scope_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
    body: Bytes,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        let input: super::agent::AgentScope = parse_body(&body)?;
        tasks.agent_scope(sid, &task, input)
    })
    .await
}

async fn release_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
) -> Response {
    run_write(state, &headers, q.session_id, move |tasks, sid| {
        tasks.agent_release(sid, &task)
    })
    .await
}

/// `task_start_session`: the new session inherits the caller's model, effort
/// and permission mode, and the caller is recorded as the one who started it.
async fn start_task_session(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
) -> Response {
    if !crate::session_api::token_ok(&headers, &state.token) {
        return unauthorized();
    }
    let session_id = match session_param(q.session_id) {
        Ok(session_id) => session_id,
        Err(error) => return error_response(error),
    };
    match state.host.start_session(session_id, task).await {
        Ok(value) => Json(value).into_response(),
        Err(error) => error_response(error),
    }
}

/// `task_land`: fast-forward the base branch to the caller's task branch
/// (see [`super::land`]). Reply: the task row, the landed commit, branch
/// and base branch.
async fn land_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
) -> Response {
    if !crate::session_api::token_ok(&headers, &state.token) {
        return unauthorized();
    }
    let session_id = match session_param(q.session_id) {
        Ok(session_id) => session_id,
        Err(error) => return error_response(error),
    };
    let host = state.host.clone();
    let sid = session_id.clone();
    let tasks = match tokio::task::spawn_blocking(move || host.open_for_session(&sid))
        .await
        .map_err(TaskError::storage)
        .and_then(|r| r)
    {
        Ok(tasks) => tasks,
        Err(error) => return error_response(error),
    };
    let landed = match super::land::land_task(&tasks, &session_id, &task).await {
        Ok(landed) => landed,
        Err(error @ TaskError::BaseMoved { .. }) => {
            // The refusal is a sync point: hand over what changed since the cursor.
            let (t, sid) = (tasks.clone(), session_id.clone());
            let catch_up =
                tokio::task::spawn_blocking(move || t.catch_up(&sid, &task, &host_lang()))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .flatten();
            let extra = catch_up.map(|text| ("catchUp", Value::String(text)));
            return error_response_with(error, extra);
        }
        Err(error) => return error_response(error),
    };
    state
        .host
        .changed(&tasks.changed(vec![landed.task.id.clone()]));
    let (t, sid, id) = (tasks.clone(), session_id, landed.task.id.clone());
    let row = tokio::task::spawn_blocking(move || {
        let row = t.agent_get(&sid, &id)?.row;
        let catch_up = t.catch_up(&sid, &id, &host_lang())?;
        Ok::<_, TaskError>((row, catch_up))
    })
    .await
    .map_err(TaskError::storage)
    .and_then(|r| r);
    match row {
        Ok((row, catch_up)) => {
            let mut body = json!({
                "ok": true,
                "task": row,
                "landedCommit": landed.commit,
                "branch": landed.branch,
                "baseBranch": landed.base_branch,
            });
            with_catch_up(&mut body, catch_up);
            Json(body).into_response()
        }
        Err(error) => error_response(error),
    }
}
