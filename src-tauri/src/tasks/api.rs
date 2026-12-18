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
//! `code`; agents cannot delete (`DELETE` answers `forbidden`).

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

use super::agent::{AgentListFilter, AgentNewTask, AgentUpdate};
use super::types::{TaskError, TaskStatus, TasksChanged};
use super::ProjectTasks;

pub const TASKS_ROUTE: &str = "/v1/tasks";
pub const TASKS_NEXT_ROUTE: &str = "/v1/tasks/next";
pub const TASK_ROUTE: &str = "/v1/tasks/{task}";
pub const TASK_CLAIM_ROUTE: &str = "/v1/tasks/{task}/claim";
pub const TASK_RELEASE_ROUTE: &str = "/v1/tasks/{task}/release";
pub const TASK_SESSION_ROUTE: &str = "/v1/tasks/{task}/session";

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
        .route(
            TASK_ROUTE,
            get(get_task).patch(update_task).delete(delete_task),
        )
        .route(TASK_CLAIM_ROUTE, post(claim_task))
        .route(TASK_RELEASE_ROUTE, post(release_task))
        .route(TASK_SESSION_ROUTE, post(start_task_session))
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
        | TaskError::NoGit { .. } => StatusCode::CONFLICT,
        TaskError::RetryLater { .. } => StatusCode::SERVICE_UNAVAILABLE,
        TaskError::StartFailed { .. } => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

#[cfg(test)]
pub(super) fn status_code_of(error: &TaskError) -> u16 {
    status_of(error).as_u16()
}

fn error_response(error: TaskError) -> Response {
    let mut body = serde_json::to_value(&error).unwrap_or_else(|_| json!({}));
    if let Value::Object(map) = &mut body {
        map.insert("ok".into(), Value::Bool(false));
        // `invalid_input` / `forbidden` already carry their own `message`.
        map.entry("message")
            .or_insert_with(|| Value::String(error.to_string()));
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

/// One agent call: token, session, the session's store, the work, and the
/// change event when the work committed something.
async fn run<T: Serialize + Send + 'static>(
    state: ApiState,
    headers: &HeaderMap,
    session_id: Option<String>,
    work: impl FnOnce(&ProjectTasks, &str) -> Result<(T, Vec<String>), TaskError> + Send + 'static,
) -> Response {
    if !crate::session_api::token_ok(headers, &state.token) {
        return unauthorized();
    }
    let Some(session_id) = session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return error_response(TaskError::invalid("session_id is required"));
    };
    let host = state.host.clone();
    let result = tokio::task::spawn_blocking(move || {
        let tasks = host.open_for_session(&session_id)?;
        let (value, changed) = work(&tasks, &session_id)?;
        if !changed.is_empty() {
            host.changed(&tasks.changed(changed));
        }
        Ok(value)
    })
    .await
    .map_err(TaskError::storage)
    .and_then(|r| r);
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => error_response(error),
    }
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
    run(state, &headers, q.session_id, move |tasks, sid| {
        let input: AgentNewTask = parse_body(&body)?;
        let write = tasks.agent_create(sid, input)?;
        Ok((write.value, write.changed))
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
    run(state, &headers, q.session_id, move |tasks, sid| {
        let update: AgentUpdate = parse_body(&body)?;
        let write = tasks.agent_update(sid, &task, update)?;
        Ok((write.value, write.changed))
    })
    .await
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
    run(state, &headers, q.session_id, move |tasks, sid| {
        let write = tasks.agent_claim(sid, &task)?;
        Ok((write.value, write.changed))
    })
    .await
}

async fn release_task(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(task): Path<String>,
    Query(q): Query<SessionQuery>,
) -> Response {
    run(state, &headers, q.session_id, move |tasks, sid| {
        let write = tasks.agent_release(sid, &task)?;
        Ok((write.value, write.changed))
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
    let Some(session_id) = q
        .session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return error_response(TaskError::invalid("session_id is required"));
    };
    match state.host.start_session(session_id, task).await {
        Ok(value) => Json(value).into_response(),
        Err(error) => error_response(error),
    }
}
