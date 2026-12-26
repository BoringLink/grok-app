//! Local session API for external integrations.
//!
//! Loopback HTTP (127.0.0.1, token file) + CLI that talks to the same Host
//! helpers.
//! - List Grok App sessions and continue one by id + prompt (#626).
//!   A running turn is queued, not interrupted.
//! - Create a new App session in an already-trusted project and start its
//!   first turn (#1356). Does not add projects and does not bypass the trust gate.
//!   Optional `worktreePath` binds cwd to an existing worktree of that project
//!   (`set_session_worktree`); it does not create a worktree or a new project.
//! - Read one session's turn phase (#1356).

use std::collections::HashSet;
use std::fs;
use std::future::Future;
use std::path::{Component, Path as StdPath, PathBuf};
use std::sync::{Arc, LazyLock};

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

use crate::paths::{app_data_root, ensure_app_dirs};
use crate::session_fsm::SessionState;
use crate::session_manager::{ExternalSessionSignals, SessionManager};
use crate::store::{self, ChatMessageStored, SessionMeta};

pub const SESSIONS_FLAG: &str = "--sessions";
pub const SESSION_SEND_FLAG: &str = "--session-send";
pub const SESSION_NEW_FLAG: &str = "--session-new";
pub const PROMPT_FLAG: &str = "--prompt";
pub const PROMPT_FILE_FLAG: &str = "--prompt-file";
pub const IDEMPOTENCY_FLAG: &str = "--idempotency-key";
pub const INCLUDE_ARCHIVED_FLAG: &str = "--include-archived";
pub const PROJECT_FLAG: &str = "--project";
pub const WORKTREE_FLAG: &str = "--worktree";
pub const TITLE_FLAG: &str = "--title";
pub const SOURCE_FLAG: &str = "--source";

/// `source` on `POST /v1/sessions`: length cap, charset `[a-z0-9_-]`.
const SOURCE_MAX_LEN: usize = 32;
/// Last assistant preview on `GET /v1/sessions/{id}`.
pub const LAST_ASSISTANT_MAX_CHARS: usize = 2000;
/// Namespace create keys inside the shared idempotency file so they do not
/// replay a continue-turn result (or the other way around).
const CREATE_IDEMPOTENCY_PREFIX: &str = "session-new:";

const ENDPOINT_FILE: &str = "session-api.json";
const IDEMPOTENCY_FILE: &str = "session-api-idempotency.json";
const QUEUE_FILE: &str = "session-api-queue.json";
const IDEMPOTENCY_CAP: usize = 200;
const QUEUE_CAP: usize = 200;

/// Bound `dispatch_turn` so HTTP/CLI never wait the connect 90s + send 90s
/// worst case (~180s). Lock recovery is still knife-1's wall-clock abort.
pub const DISPATCH_TURN_TIMEOUT_SECS: u64 = 15;
/// CLI HTTP client must outlive the server dispatch budget so `--session-send`
/// can parse `retry_later` instead of surfacing a transport timeout.
pub const CLI_HTTP_TIMEOUT_SECS: u64 = DISPATCH_TURN_TIMEOUT_SECS + 5;
const HOST_BUSY_RETRY_MESSAGE: &str = "host busy: connect in progress, retry later";

static QUEUE_FILE_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
static CREATE_IN_FLIGHT: LazyLock<std::sync::Mutex<HashSet<String>>> =
    LazyLock::new(|| std::sync::Mutex::new(HashSet::new()));

fn drain_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TurnStatus {
    TurnStarted,
    /// Current turn is still running (e.g. drawing / tools). Prompt is in the
    /// same follow-up queue the composer shows — not discarded, not interrupted.
    Queued,
    Busy,
    NotFound,
    AppNotRunning,
    /// Host is wedged on connect/send; caller should retry shortly. HTTP 503.
    RetryLater,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListItem {
    pub id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub updated_at: String,
    pub archived: bool,
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRequest {
    pub prompt: String,
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

/// Turn phase for `GET /v1/sessions/{id}` (#1356).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApiSessionPhase {
    Running,
    Idle,
    NeedsInput,
    Error,
}

/// `POST /v1/sessions` body. `worktreePath`, when set, is the cwd of the new
/// chat. It must already be a worktree of the trusted project (or that
/// project's own root). `createWorktree` instead asks the host to create a
/// new worktree (branch off the main checkout's branch) for the chat; the two
/// are mutually exclusive. `model` / `effort` / `permissionMode` /
/// `providerId` become the new chat's own settings (absent → project / app
/// defaults). This route never creates a project.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionBody {
    #[serde(default)]
    pub project_path: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub idempotency_key: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub create_worktree: bool,
    /// Branch name of the created worktree (valid git ref, e.g. `my-branch` or `feat/foo`); needs `createWorktree`.
    #[serde(default)]
    pub worktree_name: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
}

/// A new session's own composer settings; `None` fields follow the project /
/// app defaults.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionPrefs {
    pub model_id: Option<String>,
    pub provider_id: Option<String>,
    pub effort: Option<String>,
    pub permission_policy: Option<String>,
}

impl SessionPrefs {
    /// The effective settings of `session_id` (its own, else project / app),
    /// for a session started on its behalf.
    pub fn inherited_from(session_id: &str) -> Self {
        let prefs = store::resolve_composer_prefs(None, Some(session_id));
        Self {
            model_id: Some(prefs.model_id),
            provider_id: prefs.provider_id,
            effort: Some(prefs.effort),
            permission_policy: Some(prefs.permission_policy),
        }
    }

    fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn apply(&self, meta: &mut SessionMeta) {
        if let Some(model) = &self.model_id {
            meta.model_id = Some(model.clone());
        }
        if let Some(provider) = &self.provider_id {
            meta.provider_id = Some(provider.clone());
        }
        if let Some(effort) = &self.effort {
            meta.effort = Some(effort.clone());
        }
        if let Some(policy) = &self.permission_policy {
            meta.permission_policy = Some(policy.clone());
        }
    }
}

/// `GET /v1/sessions/{id}`. Token and cost are omitted: the host has no
/// persisted per-session aggregate (live spend lives in the UI only).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    pub id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub status: ApiSessionPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_assistant_message: Option<String>,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Canonical cwd when this chat is bound to a git worktree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnResult {
    pub ok: bool,
    pub status: TurnStatus,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// Set when `status == queued` so the GUI can dedup the same follow-up.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_item_id: Option<String>,
    /// Prompt echoed on `queued` so an idempotent retry can re-fan the GUI event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_prompt: Option<String>,
}

pub const SEND_QUEUE_EVENT: &str = "session://send_queue";
pub const SEND_QUEUE_TAKE_EVENT: &str = "session://send_queue_take";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendQueuePush {
    pub session_id: String,
    pub item_id: String,
    pub prompt: String,
    pub source: String,
    pub created_at: i64,
}

impl TurnResult {
    fn fail(status: TurnStatus, session_id: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            status,
            session_id: session_id.into(),
            idempotency_key: None,
            message: Some(message.into()),
            queue_item_id: None,
            queued_prompt: None,
        }
    }

    fn started(session_id: impl Into<String>) -> Self {
        Self {
            ok: true,
            status: TurnStatus::TurnStarted,
            session_id: session_id.into(),
            idempotency_key: None,
            message: None,
            queue_item_id: None,
            queued_prompt: None,
        }
    }
}

pub fn emit_external_queue(app: &AppHandle, session_id: &str, prompt: &str, item_id: &str) {
    crate::mirror::fanout_event(
        app,
        SEND_QUEUE_EVENT,
        SendQueuePush {
            session_id: session_id.to_string(),
            item_id: item_id.to_string(),
            prompt: prompt.to_string(),
            source: "external".into(),
            created_at: chrono::Utc::now().timestamp_millis(),
        },
    );
}

pub fn enqueue_while_busy(app: &AppHandle, session_id: &str, prompt: &str) -> TurnResult {
    let item_id = format!("q-ext-{}", uuid::Uuid::new_v4());
    persist_queue_item(PersistedQueueItem {
        session_id: session_id.to_string(),
        item_id: item_id.clone(),
        prompt: prompt.to_string(),
        created_at: chrono::Utc::now().timestamp_millis(),
    });
    if main_webview_can_drain(app) {
        emit_external_queue(app, session_id, prompt, &item_id);
    }
    TurnResult {
        ok: true,
        status: TurnStatus::Queued,
        session_id: session_id.to_string(),
        idempotency_key: None,
        message: Some("queued until the current turn ends".into()),
        queue_item_id: Some(item_id),
        queued_prompt: Some(prompt.to_string()),
    }
}

fn main_webview_can_drain(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PersistedQueue {
    #[serde(default)]
    items: Vec<PersistedQueueItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedQueueItem {
    session_id: String,
    item_id: String,
    prompt: String,
    created_at: i64,
}

fn queue_path() -> PathBuf {
    app_data_root().join(QUEUE_FILE)
}

fn load_persisted_queue_unlocked() -> PersistedQueue {
    fs::read_to_string(queue_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<PersistedQueue>(&raw).ok())
        .unwrap_or_default()
}

fn save_persisted_queue_unlocked(store: &PersistedQueue) {
    let _ = ensure_app_dirs();
    if let Ok(body) = serde_json::to_string_pretty(store) {
        let _ = fs::write(queue_path(), body);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(queue_path(), fs::Permissions::from_mode(0o600));
        }
    }
}

fn load_persisted_queue() -> PersistedQueue {
    let _g = QUEUE_FILE_LOCK.lock();
    load_persisted_queue_unlocked()
}

fn persist_queue_item(item: PersistedQueueItem) {
    let _g = QUEUE_FILE_LOCK.lock();
    let mut store = load_persisted_queue_unlocked();
    store.items.retain(|e| e.item_id != item.item_id);
    store.items.push(item);
    if store.items.len() > QUEUE_CAP {
        let drop_n = store.items.len() - QUEUE_CAP;
        store.items.drain(0..drop_n);
    }
    save_persisted_queue_unlocked(&store);
}

fn take_persisted_head(session_id: &str) -> Option<PersistedQueueItem> {
    let _g = QUEUE_FILE_LOCK.lock();
    let mut store = load_persisted_queue_unlocked();
    let idx = store
        .items
        .iter()
        .position(|e| e.session_id == session_id)?;
    let item = store.items.remove(idx);
    save_persisted_queue_unlocked(&store);
    Some(item)
}

fn requeue_persisted_front(item: PersistedQueueItem) {
    let _g = QUEUE_FILE_LOCK.lock();
    let mut store = load_persisted_queue_unlocked();
    store.items.retain(|e| e.item_id != item.item_id);
    store.items.insert(0, item);
    save_persisted_queue_unlocked(&store);
}

pub fn emit_external_queue_take(app: &AppHandle, session_id: &str, item_id: &str) {
    crate::mirror::fanout_event(
        app,
        SEND_QUEUE_TAKE_EVENT,
        serde_json::json!({
            "sessionId": session_id,
            "itemId": item_id,
        }),
    );
}

/// Host-side drain of persisted external prompts (webview is display-only).
pub async fn drain_ready_external_queues(app: &AppHandle, mgr: &Arc<SessionManager>) {
    let Ok(_drain) = drain_lock().try_lock() else {
        return;
    };
    let items = load_persisted_queue().items;
    let mut seen = std::collections::HashSet::<String>::new();
    for item in items {
        if !seen.insert(item.session_id.clone()) {
            continue;
        }
        if mgr.session_turn_busy(&item.session_id) {
            continue;
        }
        let Some(head) = take_persisted_head(&item.session_id) else {
            continue;
        };
        let prepared = match prepare_send(&head.session_id, &head.prompt, "external") {
            Ok(p) => p,
            Err(e) => {
                if e.status == TurnStatus::NotFound {
                    tracing::warn!(
                        session = %head.session_id,
                        "external queue drain dropped (session gone)"
                    );
                    continue;
                }
                tracing::warn!(
                    session = %head.session_id,
                    error = ?e.message,
                    "external queue drain skipped (prepare_send); requeued"
                );
                requeue_persisted_front(head);
                continue;
            }
        };
        let result = dispatch_turn_or_timeout(app, mgr, prepared).await;
        if result.status == TurnStatus::TurnStarted || result.status == TurnStatus::Queued {
            emit_external_queue_take(app, &head.session_id, &head.item_id);
        } else {
            requeue_persisted_front(head.clone());
            if main_webview_can_drain(app) {
                emit_external_queue(app, &head.session_id, &head.prompt, &head.item_id);
            }
        }
    }
}

/// Fire-and-forget so the stream-stall watchdog is not blocked on dispatch.
pub fn schedule_drain_ready_external_queues(app: AppHandle, mgr: Arc<SessionManager>) {
    tauri::async_runtime::spawn(async move {
        drain_ready_external_queues(&app, &mgr).await;
    });
}

fn fanout_persisted_queue(app: &AppHandle) {
    if !main_webview_can_drain(app) {
        return;
    }
    for item in load_persisted_queue().items {
        emit_external_queue(app, &item.session_id, &item.prompt, &item.item_id);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointFile {
    pub url: String,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionApiStatus {
    pub listening: bool,
    pub url: Option<String>,
    pub token_file: String,
    pub cli: SessionApiCliLink,
}

/// User-level `grok-app` command (`~/.local/bin`, no sudo, never edits the shell rc).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionApiCliLink {
    pub supported: bool,
    pub installed: bool,
    /// True when the file is our symlink (Unix) or marked shim (Windows).
    pub ours: bool,
    pub matches_running: bool,
    pub link_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    pub desired_target: String,
}

#[cfg_attr(not(windows), allow(dead_code))]
const WIN_SHIM_MARKER: &str = "grok-app session-api shim (managed by Grok App)";

pub fn cli_link_name() -> &'static str {
    #[cfg(windows)]
    {
        "grok-app.cmd"
    }
    #[cfg(not(windows))]
    {
        "grok-app"
    }
}

pub fn cli_link_path_in(home: &std::path::Path) -> PathBuf {
    home.join(".local").join("bin").join(cli_link_name())
}

pub fn cli_link_path() -> PathBuf {
    cli_link_path_in(&crate::process_util::user_home())
}

pub fn desired_cli_target() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    Ok(exe.canonicalize().unwrap_or(exe))
}

fn paths_match(a: &std::path::Path, b: &std::path::Path) -> bool {
    let ca = a.canonicalize().unwrap_or_else(|_| a.to_path_buf());
    let cb = b.canonicalize().unwrap_or_else(|_| b.to_path_buf());
    ca == cb
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_windows_shim(contents: &str) -> bool {
    contents.contains(WIN_SHIM_MARKER)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_windows_shim_target(contents: &str) -> Option<PathBuf> {
    if !is_windows_shim(contents) {
        return None;
    }
    contents.lines().find_map(|line| {
        let t = line.trim();
        if !t.starts_with('"') {
            return None;
        }
        let rest = &t[1..];
        let end = rest.find('"')?;
        let p = rest[..end].trim();
        if p.is_empty() {
            None
        } else {
            Some(PathBuf::from(p))
        }
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn render_windows_shim(target: &std::path::Path) -> String {
    format!(
        "@echo off\r\nREM {WIN_SHIM_MARKER}\r\n\"{}\" %*\r\n",
        target.display()
    )
}

fn link_is_ours(path: &std::path::Path) -> bool {
    if !path.exists() && path.symlink_metadata().is_err() {
        return false;
    }
    #[cfg(unix)]
    {
        path.symlink_metadata()
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
    }
    #[cfg(windows)]
    {
        fs::read_to_string(path)
            .ok()
            .is_some_and(|s| is_windows_shim(&s))
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

fn read_link_target(path: &std::path::Path) -> Option<PathBuf> {
    #[cfg(unix)]
    {
        fs::read_link(path).ok()
    }
    #[cfg(windows)]
    {
        fs::read_to_string(path)
            .ok()
            .as_deref()
            .and_then(parse_windows_shim_target)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = path;
        None
    }
}

pub fn inspect_cli_link(link: &std::path::Path, desired: &std::path::Path) -> SessionApiCliLink {
    let meta = link.symlink_metadata().ok();
    let present = meta.is_some();
    let ours = present && link_is_ours(link);
    let target = if present {
        read_link_target(link)
    } else {
        None
    };
    let matches_running = ours && target.as_ref().is_some_and(|t| paths_match(t, desired));
    SessionApiCliLink {
        supported: cfg!(any(unix, windows)),
        installed: present,
        ours,
        matches_running,
        link_path: link.display().to_string(),
        target_path: target.map(|p| p.display().to_string()),
        desired_target: desired.display().to_string(),
    }
}

pub fn install_cli_link_at(
    link: &std::path::Path,
    desired: &std::path::Path,
) -> Result<(), String> {
    if !cfg!(any(unix, windows)) {
        return Err("installing a user command is not supported on this platform".into());
    }
    if !desired.exists() {
        return Err(format!("running binary not found: {}", desired.display()));
    }
    if let Some(parent) = link.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let present = link.symlink_metadata().is_ok();
    if present && !link_is_ours(link) {
        return Err(format!(
            "refusing to overwrite existing file: {}",
            link.display()
        ));
    }
    if present {
        fs::remove_file(link).map_err(|e| format!("replace {}: {e}", link.display()))?;
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(desired, link)
            .map_err(|e| format!("symlink {}: {e}", link.display()))?;
    }
    #[cfg(windows)]
    {
        fs::write(link, render_windows_shim(desired))
            .map_err(|e| format!("write {}: {e}", link.display()))?;
    }
    Ok(())
}

pub fn remove_cli_link_at(link: &std::path::Path) -> Result<(), String> {
    if link.symlink_metadata().is_err() {
        return Ok(());
    }
    if !link_is_ours(link) {
        return Err(format!(
            "refusing to remove a file we did not install: {}",
            link.display()
        ));
    }
    fs::remove_file(link).map_err(|e| format!("remove {}: {e}", link.display()))
}

fn cli_link_status() -> SessionApiCliLink {
    let desired = desired_cli_target().unwrap_or_default();
    inspect_cli_link(&cli_link_path(), &desired)
}

pub struct SessionApiHandle {
    pub url: String,
    shutdown: std::sync::Mutex<Option<oneshot::Sender<()>>>,
}

impl Drop for SessionApiHandle {
    fn drop(&mut self) {
        if let Some(tx) = self
            .shutdown
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(());
        }
        let _ = fs::remove_file(endpoint_path());
    }
}

#[derive(Clone)]
struct HttpState {
    token: String,
    mgr: Arc<SessionManager>,
    app: AppHandle,
}

#[derive(Debug, Deserialize)]
struct ListQuery {
    #[serde(default)]
    include_archived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliCommand {
    List {
        include_archived: bool,
    },
    Send {
        session_id: String,
        prompt: String,
        idempotency_key: Option<String>,
    },
    New {
        project: String,
        title: Option<String>,
        prompt: String,
        idempotency_key: Option<String>,
        source: Option<String>,
        worktree: Option<String>,
    },
}

pub fn parse_cli(argv: &[String]) -> Result<CliCommand, String> {
    let args: Vec<&str> = argv.iter().skip(1).map(String::as_str).collect();
    let has_list = args.contains(&SESSIONS_FLAG);
    let has_send = args.contains(&SESSION_SEND_FLAG);
    let has_new = args.contains(&SESSION_NEW_FLAG);
    let kinds = usize::from(has_list) + usize::from(has_send) + usize::from(has_new);
    if kinds > 1 {
        return Err("pass only one of --sessions, --session-send, --session-new".into());
    }
    if has_list {
        return Ok(CliCommand::List {
            include_archived: args.contains(&INCLUDE_ARCHIVED_FLAG),
        });
    }
    if has_new {
        let project = flag_value(&args, PROJECT_FLAG).ok_or_else(|| {
            "usage: --session-new --project <path> [--worktree <path>] --prompt <text> | --prompt-file <path>"
                .to_string()
        })?;
        if project.trim().is_empty() {
            return Err("empty --project".into());
        }
        let worktree = flag_value(&args, WORKTREE_FLAG);
        if worktree.as_deref().is_some_and(|s| s.trim().is_empty()) {
            return Err("empty --worktree".into());
        }
        let prompt = parse_prompt(&args)?;
        if prompt.trim().is_empty() {
            return Err("empty prompt".into());
        }
        return Ok(CliCommand::New {
            project,
            title: flag_value(&args, TITLE_FLAG),
            prompt,
            idempotency_key: flag_value(&args, IDEMPOTENCY_FLAG),
            source: flag_value(&args, SOURCE_FLAG),
            worktree,
        });
    }
    if let Some(i) = args.iter().position(|a| *a == SESSION_SEND_FLAG) {
        let session_id = args
            .get(i + 1)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.starts_with("--"))
            .ok_or_else(|| "usage: --session-send <session-id> --prompt <text>".to_string())?;
        let prompt = parse_prompt(&args)?;
        if prompt.trim().is_empty() {
            return Err("empty prompt".into());
        }
        let idempotency_key = flag_value(&args, IDEMPOTENCY_FLAG);
        return Ok(CliCommand::Send {
            session_id,
            prompt,
            idempotency_key,
        });
    }
    Err("not a session-api command".into())
}

fn flag_value(args: &[&str], flag: &str) -> Option<String> {
    args.iter()
        .position(|a| *a == flag)
        .and_then(|i| args.get(i + 1))
        .map(|s| (*s).to_string())
        .filter(|s| !s.starts_with("--"))
}

fn parse_prompt(args: &[&str]) -> Result<String, String> {
    if let Some(text) = flag_value(args, PROMPT_FLAG) {
        return Ok(text);
    }
    if let Some(path) = flag_value(args, PROMPT_FILE_FLAG) {
        if path == "-" {
            use std::io::Read;
            let mut buf = String::new();
            std::io::stdin()
                .read_to_string(&mut buf)
                .map_err(|e| e.to_string())?;
            return Ok(buf);
        }
        return fs::read_to_string(path).map_err(|e| e.to_string());
    }
    Err("provide --prompt <text> or --prompt-file <path>".into())
}

pub fn list_sessions(include_archived: bool) -> Vec<SessionListItem> {
    let projects = store::load_projects();
    let mut rows: Vec<SessionListItem> = store::load_sessions_index()
        .into_iter()
        .filter(|s| include_archived || !s.archived)
        .map(|s| map_session(s, &projects))
        .collect();
    rows.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    rows
}

fn map_session(s: SessionMeta, projects: &[store::Project]) -> SessionListItem {
    let project_name = s.project_id.as_ref().and_then(|pid| {
        projects
            .iter()
            .find(|p| &p.id == pid)
            .map(|p| p.name.clone())
    });
    SessionListItem {
        id: s.id,
        title: s.title,
        project_id: s.project_id,
        project_name,
        updated_at: s.updated_at.to_rfc3339(),
        archived: s.archived,
        pinned: s.pinned,
    }
}

pub fn endpoint_path() -> PathBuf {
    app_data_root().join(ENDPOINT_FILE)
}

pub fn read_endpoint_file() -> Option<EndpointFile> {
    let raw = fs::read_to_string(endpoint_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_endpoint_file(ep: &EndpointFile) -> Result<(), String> {
    let _ = ensure_app_dirs();
    let path = endpoint_path();
    let body = serde_json::to_string_pretty(ep).map_err(|e| e.to_string())?;
    fs::write(&path, body).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn random_token() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub(crate) fn token_ok(headers: &HeaderMap, expected: &str) -> bool {
    if let Some(v) = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
    {
        let rest = v.strip_prefix("Bearer ").unwrap_or(v).trim();
        if constant_time_eq(rest, expected) {
            return true;
        }
    }
    if let Some(v) = headers.get("x-grok-token").and_then(|h| h.to_str().ok()) {
        return constant_time_eq(v.trim(), expected);
    }
    false
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct IdempotencyStore {
    #[serde(default)]
    entries: Vec<IdempotencyEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct IdempotencyEntry {
    key: String,
    result: TurnResult,
}

fn idempotency_path() -> PathBuf {
    app_data_root().join(IDEMPOTENCY_FILE)
}

pub fn recall_idempotency(key: &str) -> Option<TurnResult> {
    let raw = fs::read_to_string(idempotency_path()).ok()?;
    let store: IdempotencyStore = serde_json::from_str(&raw).ok()?;
    store
        .entries
        .into_iter()
        .find(|e| e.key == key)
        .map(|e| e.result)
}

pub fn remember_idempotency(key: &str, result: &TurnResult) {
    let _ = ensure_app_dirs();
    let mut store = fs::read_to_string(idempotency_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<IdempotencyStore>(&raw).ok())
        .unwrap_or_default();
    store.entries.retain(|e| e.key != key);
    store.entries.push(IdempotencyEntry {
        key: key.to_string(),
        result: result.clone(),
    });
    if store.entries.len() > IDEMPOTENCY_CAP {
        let drop_n = store.entries.len() - IDEMPOTENCY_CAP;
        store.entries.drain(0..drop_n);
    }
    if let Ok(body) = serde_json::to_string_pretty(&store) {
        let _ = fs::write(idempotency_path(), body);
    }
}

/// HTTP-layer errors from the CLI client.
/// Connection-refused / DNS → app is not listening (`app_not_running`).
/// Timeouts and 5xx-shaped transport failures → `error` (app may still be up).
pub fn classify_cli_transport_error(err: &str, session_id: &str) -> (TurnStatus, i32, String) {
    if cli_error_means_app_not_running(err) {
        (
            TurnStatus::AppNotRunning,
            2,
            format!(
                "Grok App is not running ({err}). Start the app (or leave it in the tray), then retry."
            ),
        )
    } else {
        (
            TurnStatus::Error,
            1,
            format!("session-api request failed ({err}) for session {session_id}"),
        )
    }
}

pub fn cli_error_means_app_not_running(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    if e.contains("timed out") || e.contains("timeout") {
        return false;
    }
    if e.contains("503") || e.contains("500") || e.contains("502") || e.contains("504") {
        return false;
    }
    e.contains("connection refused")
        || e.contains("connect error")
        || e.contains("error connecting")
        || e.contains("dns error")
        || e.contains("no such host")
        || e.contains("network is unreachable")
        || e.contains("failed to lookup")
}

pub fn classify_send_error(err: &str) -> TurnStatus {
    let e = err.to_ascii_lowercase();
    if e.contains("still running") || e.contains("task_already_running") {
        return TurnStatus::Busy;
    }
    if e.contains("session not found") || e.contains("not found") {
        return TurnStatus::NotFound;
    }
    TurnStatus::Error
}

/// Check a session can take a turn and build the request for it. `origin` names
/// who asked (`pr_monitor`, `external`): an injected prompt is remembered so the
/// transcript can show an automatic follow-up instead of the user's own words.
pub fn prepare_send(
    session_id: &str,
    prompt: &str,
    origin: &'static str,
) -> Result<PreparedSend, Box<TurnResult>> {
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err(Box::new(TurnResult::fail(
            TurnStatus::Error,
            session_id,
            "empty prompt",
        )));
    }
    let list = store::load_sessions_index();
    let Some(meta) = list.into_iter().find(|s| s.id == session_id) else {
        return Err(Box::new(TurnResult::fail(
            TurnStatus::NotFound,
            session_id,
            "session not found",
        )));
    };
    let projects = store::load_projects();
    if let Some(ref pid) = meta.project_id {
        let Some(p) = projects.iter().find(|p| &p.id == pid) else {
            return Err(Box::new(TurnResult::fail(
                TurnStatus::Error,
                session_id,
                format!("project not found: {pid}"),
            )));
        };
        if !p.trusted {
            return Err(Box::new(TurnResult::fail(
                TurnStatus::Error,
                session_id,
                format!("project not trusted: {}", p.name),
            )));
        }
        if !p.path_ok && !p.is_ssh_remote() {
            return Err(Box::new(TurnResult::fail(
                TurnStatus::Error,
                session_id,
                format!("project path missing: {}", p.name),
            )));
        }
    }
    // Prefer a linked worktree cwd (same as the composer), else the project path.
    // `connect` treats this as mock_mode=None — never pass SessionMeta.mode.
    let project_path = meta
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            meta.project_id.as_ref().and_then(|pid| {
                projects
                    .iter()
                    .find(|p| &p.id == pid)
                    .map(|p| p.path.clone())
            })
        });
    Ok(PreparedSend {
        session_id: meta.id,
        project_path,
        prompt: prompt.to_string(),
        origin,
    })
}

pub struct PreparedSend {
    pub session_id: String,
    pub project_path: Option<String>,
    pub prompt: String,
    /// Who asked for this turn (`pr_monitor`, `external`, `task_notice`,
    /// `retry_continue`): a prompt the Host injected is marked (`auto_wake`).
    pub origin: &'static str,
}

pub async fn with_dispatch_timeout_for<F>(
    budget: std::time::Duration,
    session_id: String,
    fut: F,
) -> TurnResult
where
    F: std::future::Future<Output = TurnResult>,
{
    match tokio::time::timeout(budget, fut).await {
        Ok(result) => result,
        Err(_) => TurnResult::fail(TurnStatus::RetryLater, session_id, HOST_BUSY_RETRY_MESSAGE),
    }
}

pub async fn dispatch_turn_or_timeout(
    app: &AppHandle,
    mgr: &Arc<SessionManager>,
    req: PreparedSend,
) -> TurnResult {
    let sid = req.session_id.clone();
    with_dispatch_timeout_for(
        std::time::Duration::from_secs(DISPATCH_TURN_TIMEOUT_SECS),
        sid,
        dispatch_turn(app, mgr, req),
    )
    .await
}

pub async fn dispatch_turn(
    app: &AppHandle,
    mgr: &Arc<SessionManager>,
    req: PreparedSend,
) -> TurnResult {
    let sid = req.session_id.clone();
    // Held across the awaits below. The turn runner takes the arm while it
    // writes the user row. Drop clears it when this future is cancelled (the
    // dispatch budget) or when connect/send fails, so a turn that never went
    // out cannot mark the user's next message. A queued turn keeps the arm:
    // its row is written when the queue drains.
    let armed = crate::injected_prompts::ArmedSend::hold(&sid, req.origin);
    // Mid-turn (drawing / tools / permission): do not connect-steal or send.
    // Push onto the same composer follow-up queue the GUI already shows.
    if mgr.session_turn_busy(&sid) {
        armed.keep();
        return enqueue_while_busy(app, &sid, &req.prompt);
    }
    if let Err(e) = mgr
        .connect(app.clone(), req.project_path, Some(sid.clone()), None, None)
        .await
    {
        return TurnResult::fail(TurnStatus::Error, sid, format!("connect failed: {e}"));
    }
    // Connect can race a new turn; treat that as queue, never interrupt.
    if mgr.session_turn_busy(&sid) {
        armed.keep();
        return enqueue_while_busy(app, &sid, &req.prompt);
    }
    match mgr
        .send_message(
            app.clone(),
            req.prompt.clone(),
            None,
            None,
            Some(sid.clone()),
        )
        .await
    {
        // The journal takes the marker before this returns. Drop then finds an
        // empty slot, including when the send returned without taking it.
        Ok(_) => TurnResult::started(sid),
        Err(e) => {
            if classify_send_error(&e) == TurnStatus::Busy {
                armed.keep();
                return enqueue_while_busy(app, &sid, &req.prompt);
            }
            TurnResult::fail(classify_send_error(&e), sid, e)
        }
    }
}

async fn handle_turn(
    state: &HttpState,
    session_id: &str,
    body: TurnRequest,
) -> (StatusCode, Json<TurnResult>) {
    let key = body
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(ref k) = key {
        if let Some(prev) = recall_idempotency(k) {
            if prev.status == TurnStatus::Queued {
                if let (Some(id), Some(prompt)) = (&prev.queue_item_id, &prev.queued_prompt) {
                    emit_external_queue(&state.app, &prev.session_id, prompt, id);
                }
            }
            return (status_for(&prev.status), Json(prev));
        }
    }
    let prepared = match prepare_send(session_id, &body.prompt, "external") {
        Ok(p) => p,
        Err(mut r) => {
            r.idempotency_key = key.clone();
            if let Some(ref k) = key {
                remember_idempotency(k, &r);
            }
            return (status_for(&r.status), Json(*r));
        }
    };
    let mut result = dispatch_turn_or_timeout(&state.app, &state.mgr, prepared).await;
    result.idempotency_key = key.clone();
    if result.status != TurnStatus::RetryLater {
        if let Some(ref k) = key {
            remember_idempotency(k, &result);
        }
    }
    (status_for(&result.status), Json(result))
}

fn status_for(s: &TurnStatus) -> StatusCode {
    match s {
        TurnStatus::TurnStarted => StatusCode::OK,
        TurnStatus::Queued => StatusCode::ACCEPTED,
        TurnStatus::Busy => StatusCode::CONFLICT,
        TurnStatus::NotFound => StatusCode::NOT_FOUND,
        TurnStatus::AppNotRunning | TurnStatus::RetryLater => StatusCode::SERVICE_UNAVAILABLE,
        TurnStatus::Error => StatusCode::BAD_REQUEST,
    }
}

struct ParsedCreate {
    project: store::Project,
    title: Option<String>,
    prompt: String,
    idempotency_key: Option<String>,
    source: Option<String>,
    /// Canonical worktree directory plus the branch name from porcelain, when known.
    worktree: Option<ResolvedWorktree>,
    /// `createWorktree`: the branch name to create before the session row.
    create_worktree: Option<String>,
    prefs: SessionPrefs,
}

struct ResolvedWorktree {
    path: String,
    branch: Option<String>,
}

struct CreateInFlight {
    key: String,
}

fn in_flight_lock() -> std::sync::MutexGuard<'static, HashSet<String>> {
    CREATE_IN_FLIGHT
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

impl Drop for CreateInFlight {
    fn drop(&mut self) {
        in_flight_lock().remove(&self.key);
    }
}

async fn claim_create_idempotency(key: &str) -> CreateInFlight {
    loop {
        {
            let mut guard = in_flight_lock();
            if guard.insert(key.to_string()) {
                return CreateInFlight {
                    key: key.to_string(),
                };
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

fn fail_create(message: impl Into<String>) -> TurnResult {
    TurnResult::fail(TurnStatus::Error, "", message)
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

fn normalize_source(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(s) = non_empty(raw) else {
        return Ok(None);
    };
    let ok = s.len() <= SOURCE_MAX_LEN
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    if !ok {
        return Err(format!(
            "source must be 1–{SOURCE_MAX_LEN} characters of [a-z0-9_-]"
        ));
    }
    Ok(Some(s.to_string()))
}

fn normalize_path_key(path: &str) -> String {
    path.trim().trim_end_matches(['/', '\\']).replace('\\', "/")
}

fn project_paths_match(stored: &str, given: &str) -> bool {
    if normalize_path_key(stored) == normalize_path_key(given) {
        return true;
    }
    match (
        StdPath::new(stored).canonicalize(),
        StdPath::new(given).canonicalize(),
    ) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Existing index row only. Never calls `add_project`.
fn resolve_trusted_project(
    project_id: Option<&str>,
    project_path: Option<&str>,
) -> Result<store::Project, String> {
    if project_id.is_none() && project_path.is_none() {
        return Err("projectPath or projectId is required".into());
    }
    let projects = store::load_projects();
    let project = if let Some(id) = project_id {
        let Some(found) = projects.iter().find(|p| p.id == id) else {
            return Err(format!("project not found: {id}"));
        };
        if let Some(path) = project_path {
            if !project_paths_match(&found.path, path) {
                return Err("projectPath does not match projectId".into());
            }
        }
        found.clone()
    } else {
        let path = project_path.unwrap_or("");
        let mut hits: Vec<&store::Project> = projects
            .iter()
            .filter(|p| project_paths_match(&p.path, path))
            .collect();
        if hits.is_empty() {
            return Err(format!("project not found: {path}"));
        }
        if hits.len() > 1 {
            let exact: Vec<&store::Project> = hits
                .iter()
                .copied()
                .filter(|p| normalize_path_key(&p.path) == normalize_path_key(path))
                .collect();
            if exact.len() == 1 {
                hits = exact;
            } else {
                return Err(format!("project path is ambiguous: {path}"));
            }
        }
        hits[0].clone()
    };
    if project.is_legacy_general() {
        return Err(format!("project not found: {}", project.id));
    }
    if !project.trusted {
        return Err(format!("project not trusted: {}", project.name));
    }
    if !project.path_ok && !project.is_ssh_remote() {
        return Err(format!("project path missing: {}", project.name));
    }
    Ok(project)
}

fn parse_create_body(body: &CreateSessionBody) -> Result<ParsedCreate, Box<TurnResult>> {
    parse_create_body_with_naming(body, false)
}

fn parse_create_body_with_naming(
    body: &CreateSessionBody,
    llm_naming: bool,
) -> Result<ParsedCreate, Box<TurnResult>> {
    let prompt = body.prompt.trim();
    if prompt.is_empty() {
        return Err(Box::new(fail_create("empty prompt")));
    }
    let source = match normalize_source(body.source.as_deref()) {
        Ok(source) => source,
        Err(err) => return Err(Box::new(fail_create(err))),
    };
    // Shape checks do not need the project index. A missing or relative path
    // fails here, before any store read, and is not recorded as idempotency.
    let canonical = match canonicalize_worktree_arg(non_empty(body.worktree_path.as_deref())) {
        Ok(path) => path,
        Err(err) => return Err(Box::new(fail_create(err))),
    };
    let prefs = match parse_create_prefs(body) {
        Ok(prefs) => prefs,
        Err(err) => return Err(Box::new(fail_create(err))),
    };
    let worktree_name = non_empty(body.worktree_name.as_deref());
    if body.create_worktree && canonical.is_some() {
        return Err(Box::new(fail_create(
            "createWorktree and worktreePath are mutually exclusive",
        )));
    }
    if worktree_name.is_some() && !body.create_worktree {
        return Err(Box::new(fail_create("worktreeName needs createWorktree")));
    }
    if worktree_name.is_some_and(|name| !crate::commands::valid_worktree_seed(name)) {
        return Err(Box::new(fail_create(
            "worktreeName must be a valid git branch name (git check-ref-format, <= 120 bytes)",
        )));
    }
    let project = match resolve_trusted_project(
        non_empty(body.project_id.as_deref()),
        non_empty(body.project_path.as_deref()),
    ) {
        Ok(project) => project,
        Err(err) => return Err(Box::new(fail_create(err))),
    };
    let worktree = match canonical {
        Some(path) => match match_project_worktree(&project, &path) {
            Ok(worktree) => Some(worktree),
            Err(err) => return Err(Box::new(fail_create(err))),
        },
        None => None,
    };
    let title = non_empty(body.title.as_deref()).map(str::to_string);
    let fallback_id = uuid::Uuid::new_v4().to_string();
    let mut create_worktree = None;
    let mut create_title = title.clone();
    if body.create_worktree {
        if project.is_ssh_remote() {
            return Err(Box::new(fail_create(
                "createWorktree is not supported for SSH projects",
            )));
        }
        if !crate::commands::is_git_work_tree(&project.path) {
            return Err(Box::new(fail_create(
                "createWorktree needs a git repository",
            )));
        }
        let (llm_title, llm_branch) = if llm_naming && worktree_name.is_none() {
            // 会话行尚未落盘：用项目偏好 + 请求覆盖构造本次会话真正会用的 provider/model 路由
            //（SessionPrefs::apply 只写请求里显式给出的字段；未给 providerId 时请求 model 走官方路由，
            // 除非项目本身绑定了自定义 provider）。
            let proj_prefs = store::resolve_composer_prefs(Some(&project.id), None);
            let (route_provider, route_model) =
                match (prefs.provider_id.as_deref(), prefs.model_id.as_deref()) {
                    (Some(p), m) => {
                        let model = m
                            .map(str::to_string)
                            .unwrap_or_else(|| proj_prefs.model_id.clone());
                        (Some(p.to_string()), model)
                    }
                    (None, Some(m)) => {
                        // 只传 model 未传 providerId 时，SessionPrefs::apply 不会写 provider_id，
                        // 会话后续按 resolve_composer_prefs 决定 provider（session_model 存在则官方）。
                        let project_provider = if proj_prefs.provider_id.is_some()
                            && store::load_projects()
                                .into_iter()
                                .find(|pr| pr.id == project.id)
                                .and_then(|pr| pr.provider_id)
                                .is_some()
                        {
                            proj_prefs.provider_id.clone()
                        } else {
                            None
                        };
                        (project_provider, m.to_string())
                    }
                    (None, None) => (proj_prefs.provider_id.clone(), proj_prefs.model_id.clone()),
                };
            let route = crate::session_title::resolve_naming_route_for_prefs(
                route_provider.as_deref(),
                &route_model,
                prefs.model_id.is_some(),
            );
            crate::session_title::name_work_for_route(prompt, route).unwrap_or_default()
        } else {
            (None, None)
        };
        let (branch, resolved_title) = crate::commands::session_api_worktree_naming(
            worktree_name,
            title.as_deref(),
            prompt,
            llm_title.as_deref(),
            llm_branch.as_deref(),
            &fallback_id,
        );
        create_worktree = Some(branch);
        create_title = resolved_title.or(title);
    }
    Ok(ParsedCreate {
        project,
        title: create_title,
        prompt: prompt.to_string(),
        idempotency_key: non_empty(body.idempotency_key.as_deref()).map(str::to_string),
        source,
        worktree,
        create_worktree,
        prefs,
    })
}

/// `model` / `effort` / `permissionMode` / `providerId` shape checks. Values
/// are stored as the chat's own settings, so unknown permission modes are
/// refused instead of silently becoming `default`.
fn parse_create_prefs(body: &CreateSessionBody) -> Result<SessionPrefs, String> {
    fn token(field: &str, raw: Option<&str>, max: usize) -> Result<Option<String>, String> {
        let Some(value) = non_empty(raw) else {
            return Ok(None);
        };
        let ok = value.len() <= max
            && value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'));
        if !ok {
            return Err(format!(
                "{field} must be 1–{max} characters of [A-Za-z0-9_.:-]"
            ));
        }
        Ok(Some(value.to_string()))
    }
    let model = match non_empty(body.model.as_deref()) {
        Some(model) if model.chars().count() > 200 || model.chars().any(char::is_control) => {
            return Err("model must be at most 200 characters without control characters".into());
        }
        other => other.map(str::to_string),
    };
    let permission_policy = match non_empty(body.permission_mode.as_deref()) {
        Some(mode) if crate::permission::PermissionPolicy::from_canonical(mode).is_none() => {
            let valid: Vec<&str> = crate::permission::PermissionPolicy::ALL
                .iter()
                .map(|p| p.as_str())
                .collect();
            return Err(format!(
                "permissionMode must be one of {}",
                valid.join(", ")
            ));
        }
        other => other.map(str::to_string),
    };
    Ok(SessionPrefs {
        model_id: model,
        provider_id: token("providerId", body.provider_id.as_deref(), 128)?,
        effort: token("effort", body.effort.as_deref(), 64)?,
        permission_policy,
    })
}

/// Absolute, no `..`, exists, and canonicalizes to a directory.
/// `None` means the client did not send a worktree.
fn canonicalize_worktree_arg(raw: Option<&str>) -> Result<Option<PathBuf>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.contains('\0') {
        return Err("worktreePath is not a valid path".into());
    }
    let path = StdPath::new(raw);
    if !path.is_absolute() {
        return Err("worktreePath must be an absolute path".into());
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("worktreePath must not contain ..".into());
    }
    match std::fs::symlink_metadata(path) {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("worktreePath does not exist: {raw}"));
        }
        Err(err) => return Err(format!("worktreePath could not be read: {err}")),
    }
    let canon = match path.canonicalize() {
        Ok(path) => path,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("worktreePath does not exist: {raw}"));
        }
        Err(err) => return Err(format!("worktreePath could not be resolved: {err}")),
    };
    if !canon.is_dir() {
        return Err("worktreePath is not a directory".into());
    }
    Ok(Some(canon))
}

/// Test stand-in for `git worktree list --porcelain`. Keyed by the project
/// path string `list_project_worktrees` receives, so other tests still call git.
#[cfg(test)]
static WORKTREE_PORCELAIN_OVERRIDE: std::sync::Mutex<Option<(String, String)>> =
    std::sync::Mutex::new(None);

/// Read-only. Never `git worktree add` — this slice does not create checkouts.
fn list_project_worktrees(
    project_path: &str,
) -> Result<Vec<crate::commands::GitWorktreeEntry>, String> {
    #[cfg(test)]
    if let Some(raw) = {
        let guard = WORKTREE_PORCELAIN_OVERRIDE
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        guard
            .as_ref()
            .filter(|(key, _)| key == project_path)
            .map(|(_, raw)| raw.clone())
    } {
        return Ok(crate::commands::parse_worktree_porcelain(&raw));
    }
    let out = crate::process_util::command("git")
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(["-C", project_path, "worktree", "list", "--porcelain"])
        .output()
        .map_err(|err| format!("git worktree list failed: {err}"))?;
    if !out.status.success() {
        let err_owned = String::from_utf8_lossy(&out.stderr);
        let err = err_owned.trim();
        return Err(if err.is_empty() {
            "git worktree list failed".into()
        } else {
            let short: String = err.chars().take(200).collect();
            format!("git worktree list failed: {short}")
        });
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    Ok(crate::commands::parse_worktree_porcelain(&raw))
}

fn same_dir(listed: &str, target: &StdPath) -> bool {
    StdPath::new(listed)
        .canonicalize()
        .ok()
        .is_some_and(|path| path == target)
}

/// `canon` is already canonical. It must be the project root or one of
/// `git worktree list --porcelain` for that repository.
fn match_project_worktree(
    project: &store::Project,
    canon: &StdPath,
) -> Result<ResolvedWorktree, String> {
    if project.is_ssh_remote() {
        return Err("worktreePath is not supported for SSH projects".into());
    }
    let project_canon = StdPath::new(&project.path)
        .canonicalize()
        .map_err(|_| format!("project path missing: {}", project.name))?;
    let stored = canon.to_string_lossy().into_owned();
    let listed = match list_project_worktrees(&project.path) {
        Ok(listed) => listed,
        Err(err) => {
            if canon == project_canon {
                return Ok(ResolvedWorktree {
                    path: stored,
                    branch: None,
                });
            }
            return Err(format!(
                "worktreePath is not a worktree of this project: {err}"
            ));
        }
    };
    if let Some(entry) = listed.iter().find(|entry| same_dir(&entry.path, canon)) {
        return Ok(ResolvedWorktree {
            path: stored,
            branch: entry.branch.clone(),
        });
    }
    if canon == project_canon {
        return Ok(ResolvedWorktree {
            path: stored,
            branch: None,
        });
    }
    Err(format!(
        "worktreePath is not a worktree of this project: {stored}"
    ))
}

/// Same row the sidebar's first send writes: `session_create` →
/// `store::create_session` + `bind_default_workspace_if_unbound`.
fn materialize_session(parsed: &ParsedCreate) -> Result<SessionMeta, (Option<String>, String)> {
    let meta = store::create_session(Some(parsed.project.id.clone()), parsed.title.clone(), false)
        .map_err(|err| (None, err))?;
    let mut meta =
        crate::workspace_store::bind_default_workspace_if_unbound(&meta.id).unwrap_or(meta);
    if parsed.source.is_some() || !parsed.prefs.is_empty() {
        if let Some(source) = parsed.source.clone() {
            meta.source = Some(source);
        }
        parsed.prefs.apply(&mut meta);
        if let Err(err) = store::update_session_meta(&meta) {
            return Err((Some(meta.id), err));
        }
    }
    // Same row the sidebar writes for a worktree chat. `prepare_send` prefers
    // this path over the project folder, so the turn's cwd is the worktree
    // while `project_id` (sidebar group) stays the trusted project.
    if let Some(wt) = &parsed.worktree {
        meta = store::set_session_worktree(&meta.id, Some(wt.path.clone()), wt.branch.clone())
            .map_err(|err| (Some(meta.id.clone()), err))?;
    }
    Ok(meta)
}

/// The trusted project whose root is `project_path` (never adds one).
pub(crate) fn trusted_project_for_path(project_path: &str) -> Result<store::Project, String> {
    resolve_trusted_project(None, Some(project_path))
}

/// A task session's row: the same row `POST /v1/sessions` writes, bound to
/// an already created worktree, with `prefs` as its own settings. All or
/// nothing: a half-written row is deleted again.
pub(crate) fn create_bound_session(
    project: &store::Project,
    title: &str,
    source: &str,
    worktree_path: &str,
    branch: &str,
    prefs: &SessionPrefs,
) -> Result<String, String> {
    let parsed = ParsedCreate {
        project: project.clone(),
        title: Some(title.to_string()),
        prompt: String::new(),
        idempotency_key: None,
        source: Some(source.to_string()),
        worktree: Some(ResolvedWorktree {
            path: worktree_path.to_string(),
            branch: Some(branch.to_string()),
        }),
        create_worktree: None,
        prefs: prefs.clone(),
    };
    match materialize_session(&parsed) {
        Ok(meta) => Ok(meta.id),
        Err((partial, message)) => {
            if let Some(id) = partial {
                let _ = store::delete_session(&id);
            }
            Err(message)
        }
    }
}

fn remember_create(key: Option<&str>, result: &TurnResult) {
    if result.session_id.is_empty() {
        return;
    }
    if let Some(key) = key {
        remember_idempotency(key, result);
    }
}

/// Create an App session and start its first turn.
///
/// Idempotency reuses the continue-turn store (`session-new:` prefix). A key is
/// recorded only after the session row exists, including `retry_later` / connect
/// errors, so a retry cannot open a second chat. Validation failures are not
/// recorded: the caller can fix the body or trust the project and reuse the key.
pub async fn execute_create<D, Fut, N>(
    body: CreateSessionBody,
    dispatch: D,
    on_created: N,
) -> (StatusCode, TurnResult)
where
    D: FnOnce(String, String) -> Fut,
    Fut: Future<Output = TurnResult>,
    N: FnOnce(&str),
{
    execute_create_with_naming(body, dispatch, on_created, !cfg!(test)).await
}

pub(crate) async fn execute_create_with_naming<D, Fut, N>(
    body: CreateSessionBody,
    dispatch: D,
    on_created: N,
    llm_naming: bool,
) -> (StatusCode, TurnResult)
where
    D: FnOnce(String, String) -> Fut,
    Fut: Future<Output = TurnResult>,
    N: FnOnce(&str),
{
    // 幂等命中必须在 LLM 命名之前返回，避免重放请求白白跑一次 headless 模型。
    if let Some(key) = body
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
    {
        let storage_key = format!("{CREATE_IDEMPOTENCY_PREFIX}{key}");
        if let Some(prev) = recall_idempotency(&storage_key) {
            return (status_for(&prev.status), prev);
        }
    }

    // `createWorktree` 未显式指定 worktreeName 时，分支命名走一次 headless LLM（最长约 60s），
    // 放到 blocking 线程避免卡住 async runtime。
    let parsed = if llm_naming && body.create_worktree {
        match tokio::task::spawn_blocking(move || parse_create_body_with_naming(&body, true)).await
        {
            Ok(parsed) => parsed,
            Err(err) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    TurnResult::fail(
                        TurnStatus::Error,
                        "",
                        format!("worktree naming worker panicked: {err}"),
                    ),
                );
            }
        }
    } else {
        parse_create_body(&body)
    };
    let mut parsed = match parsed {
        Ok(parsed) => parsed,
        Err(result) => return (status_for(&result.status), *result),
    };
    let storage_key = parsed
        .idempotency_key
        .as_ref()
        .map(|key| format!("{CREATE_IDEMPOTENCY_PREFIX}{key}"));
    if let Some(key) = storage_key.as_deref() {
        if let Some(prev) = recall_idempotency(key) {
            return (status_for(&prev.status), prev);
        }
    }
    let _guard = match storage_key.as_deref() {
        Some(key) => Some(claim_create_idempotency(key).await),
        None => None,
    };
    if let Some(key) = storage_key.as_deref() {
        if let Some(prev) = recall_idempotency(key) {
            return (status_for(&prev.status), prev);
        }
    }

    // Created only now: a refused body or a replayed key leaves no checkout.
    // Until the row is bound, a failure removes it again.
    let created_worktree = match parsed.create_worktree.clone() {
        Some(seed) => {
            let project_path = parsed.project.path.clone();
            let created = tokio::task::spawn_blocking(move || {
                crate::commands::create_worktree_from_main(&project_path, &seed)
            })
            .await
            .unwrap_or_else(|e| Err(format!("worktree create worker panicked: {e}")));
            match created {
                Ok(created) => {
                    parsed.worktree = Some(ResolvedWorktree {
                        path: created.path.clone(),
                        branch: Some(created.branch.clone()),
                    });
                    Some(created)
                }
                Err(err) => {
                    let result = fail_create(format!("could not create worktree: {err}"));
                    return (status_for(&result.status), result);
                }
            }
        }
        None => None,
    };

    let meta = match materialize_session(&parsed) {
        Ok(meta) => meta,
        Err((maybe_id, mut message)) => {
            if let Some(created) = created_worktree {
                if let Err(left) = crate::commands::remove_created_worktree(&created.path) {
                    message = format!("{message}; {left}");
                }
            }
            let sid = maybe_id.unwrap_or_default();
            if !sid.is_empty() {
                on_created(&sid);
            }
            let mut result = TurnResult::fail(TurnStatus::Error, sid, message);
            result.idempotency_key = parsed.idempotency_key.clone();
            remember_create(storage_key.as_deref(), &result);
            return (status_for(&result.status), result);
        }
    };
    on_created(&meta.id);
    let sid = meta.id.clone();
    let mut result = dispatch(sid.clone(), parsed.prompt.clone()).await;
    if result.session_id.is_empty() {
        result.session_id = sid;
    }
    result.idempotency_key = parsed.idempotency_key.clone();
    remember_create(storage_key.as_deref(), &result);
    (status_for(&result.status), result)
}

pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    let mut out: String = text.chars().take(keep).collect();
    out.push('…');
    out
}

fn last_assistant_preview(messages: &[ChatMessageStored]) -> (Option<String>, bool) {
    for message in messages.iter().rev() {
        if message.role != "assistant" || message.marker.is_some() {
            continue;
        }
        let text = message.content.trim();
        if text.is_empty() && !message.is_error {
            continue;
        }
        let preview = if text.is_empty() {
            None
        } else {
            Some(truncate_chars(text, LAST_ASSISTANT_MAX_CHARS))
        };
        return (preview, message.is_error);
    }
    (None, false)
}

/// Map host signals + the journal's last assistant row.
/// `needs_input` wins over `running`. A sticky ghost `Streaming` flag with no
/// prompt, tools, or gate is idle (same rule as `live_session_is_busy`).
pub fn map_api_session_phase(
    signals: Option<&ExternalSessionSignals>,
    last_assistant_is_error: bool,
) -> ApiSessionPhase {
    let Some(signals) = signals else {
        return if last_assistant_is_error {
            ApiSessionPhase::Error
        } else {
            ApiSessionPhase::Idle
        };
    };
    let needs_input = signals.pending_plan
        || signals.pending_ask_user
        || signals.pending_permission
        || signals.state == SessionState::AwaitingPermission;
    if needs_input {
        return ApiSessionPhase::NeedsInput;
    }
    let ghost_stream = signals.state == SessionState::Streaming
        && !signals.prompt_in_flight
        && !signals.open_tools
        && !signals.deferred_prompt_complete
        && !signals.pending_plan
        && !signals.pending_ask_user
        && !signals.pending_permission;
    let running = !ghost_stream
        && (signals.prompt_in_flight
            || signals.open_tools
            || signals.deferred_prompt_complete
            || signals.has_streaming_message
            || matches!(
                signals.state,
                SessionState::Streaming | SessionState::Connecting
            ));
    if running {
        return ApiSessionPhase::Running;
    }
    if signals.has_last_error || last_assistant_is_error {
        ApiSessionPhase::Error
    } else {
        ApiSessionPhase::Idle
    }
}

pub fn session_detail(mgr: &SessionManager, id: &str) -> Result<SessionDetail, Box<TurnResult>> {
    let id = id.trim();
    if id.is_empty() {
        return Err(Box::new(TurnResult::fail(
            TurnStatus::Error,
            "",
            "session id is required",
        )));
    }
    let Some(meta) = store::load_sessions_index()
        .into_iter()
        .find(|session| session.id == id)
    else {
        return Err(Box::new(TurnResult::fail(
            TurnStatus::NotFound,
            id,
            "session not found",
        )));
    };
    let projects = store::load_projects();
    let project_name = meta.project_id.as_ref().and_then(|pid| {
        projects
            .iter()
            .find(|project| &project.id == pid)
            .map(|project| project.name.clone())
    });
    let (last_assistant_message, last_is_error) =
        last_assistant_preview(&store::load_messages(&meta.id));
    let signals = mgr.external_session_signals(&meta.id);
    let status = map_api_session_phase(signals.as_ref(), last_is_error);
    Ok(SessionDetail {
        id: meta.id,
        title: meta.title,
        project_id: meta.project_id,
        project_name,
        status,
        last_assistant_message,
        updated_at: meta.updated_at.to_rfc3339(),
        source: meta.source,
        worktree_path: meta.worktree_path.filter(|path| !path.trim().is_empty()),
    })
}

fn unauthorized() -> impl IntoResponse {
    (
        StatusCode::UNAUTHORIZED,
        Json(serde_json::json!({
            "ok": false,
            "status": "error",
            "message": "missing or invalid token",
        })),
    )
}

async fn get_sessions(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Query(q): Query<ListQuery>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    Json(list_sessions(q.include_archived)).into_response()
}

async fn post_create(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<CreateSessionBody>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let app = state.app.clone();
    let mgr = Arc::clone(&state.mgr);
    let notify_app = state.app.clone();
    let (code, result) = execute_create(
        body,
        move |sid, prompt| {
            let app = app.clone();
            let mgr = Arc::clone(&mgr);
            async move {
                match prepare_send(&sid, &prompt, "external") {
                    Ok(prepared) => dispatch_turn_or_timeout(&app, &mgr, prepared).await,
                    Err(result) => *result,
                }
            }
        },
        move |id| {
            crate::mirror::notify_sessions_changed(Some(&notify_app), "create", id);
        },
    )
    .await;
    (code, Json(result)).into_response()
}

async fn get_session(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    match session_detail(&state.mgr, &id) {
        Ok(detail) => Json(detail).into_response(),
        Err(result) => (status_for(&result.status), Json(*result)).into_response(),
    }
}

async fn post_turn(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(body): Json<TurnRequest>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let (code, json) = handle_turn(&state, &session_id, body).await;
    (code, json).into_response()
}

pub fn health_payload(mgr: &SessionManager) -> serde_json::Value {
    serde_json::json!({
        "ok": true,
        "connectLockBusy": mgr.connect_lock_busy(),
    })
}

async fn get_health(State(state): State<HttpState>, headers: HeaderMap) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    Json(health_payload(&state.mgr)).into_response()
}

// ── Side browser agent API ───────────────────────────────────────────────────

pub const BROWSER_TABS_ROUTE: &str = "/v1/browser/tabs";
pub const BROWSER_OPEN_ROUTE: &str = "/v1/browser/open";
pub const BROWSER_NAVIGATE_ROUTE: &str = "/v1/browser/navigate";
pub const BROWSER_CALL_ROUTE: &str = "/v1/browser/call";
pub const BROWSER_SCREENSHOT_ROUTE: &str = "/v1/browser/screenshot";
pub const BROWSER_CLEAR_COOKIES_ROUTE: &str = "/v1/browser/cookies/clear";
/// Agent-driven framework DevTools registry (register / unregister / list /
/// apply / open / close). The registry itself is process memory only.
pub const BROWSER_DEVTOOLS_ROUTE: &str = "/v1/browser/devtools/registry";

#[derive(Debug, Deserialize)]
struct BrowserTabBody {
    tab: Option<String>,
}
#[derive(Debug, Deserialize)]
struct BrowserOpenBody {
    url: String,
    tab: Option<String>,
    new_tab: Option<bool>,
}
#[derive(Debug, Deserialize)]
struct BrowserNavigateBody {
    tab: Option<String>,
    url: Option<String>,
    action: Option<String>,
}
#[derive(Debug, Deserialize)]
struct BrowserCallBody {
    tab: Option<String>,
    method: String,
    params: Option<serde_json::Value>,
}
#[derive(Debug, Deserialize)]
struct BrowserScreenshotBody {
    tab: Option<String>,
    #[serde(rename = "ref")]
    reference: Option<String>,
    selector: Option<String>,
    max_size: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct BrowserDevtoolsBody {
    action: String,
    tab: Option<String>,
    id: Option<String>,
    manifest: Option<serde_json::Value>,
}

fn resolve_browser_tab(tab: Option<&str>) -> Result<String, String> {
    tab.map(str::trim)
        .filter(|label| !label.is_empty())
        .map(str::to_owned)
        .or_else(crate::side_browser_host::active_label)
        .ok_or_else(|| {
            "No browser tab is active; provide a tab label or open a browser tab first.".to_string()
        })
}

fn valid_browser_url(value: &str) -> bool {
    url::Url::parse(value)
        .map(|url| matches!(url.scheme(), "http" | "https" | "about" | "file" | "data"))
        .unwrap_or(false)
}

fn valid_browser_method(method: &str) -> bool {
    matches!(
        method,
        "info"
            | "detect"
            | "snapshot"
            | "act"
            | "eval"
            | "inspect"
            | "console"
            | "network"
            | "picker"
            | "devtools"
            | "screenshot"
    )
}

async fn browser_blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("browser operation failed: {e}"))?
}

async fn get_browser_tabs(State(state): State<HttpState>, headers: HeaderMap) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let app = state.app.clone();
    match browser_blocking(move || {
        let active = crate::side_browser_host::active_label();
        let tabs = crate::side_browser_host::list(&app)?.into_iter().map(|tab| {
            let label = tab.label;
            let url = tab.url.map(|u| u.to_string()).unwrap_or_default();
            let result = crate::side_browser_host::call(&app, label.clone(), "info".into(), None).ok()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
            let title = result.as_ref().and_then(|v| v.get("title")).and_then(|v| v.as_str()).unwrap_or("").to_string();
            serde_json::json!({"label": label, "url": url, "title": title, "active": active.as_deref() == Some(label.as_str())})
        }).collect::<Vec<_>>();
        Ok(serde_json::json!({"tabs": tabs}))
    }).await {
        Ok(value) => Json(value).into_response(), Err(e) => bad_request(&e).into_response()
    }
}

async fn post_browser_open(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<BrowserOpenBody>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    if !valid_browser_url(&body.url) {
        return bad_request("url must use http, https, about, file, or data").into_response();
    }
    let app = state.app.clone();
    let target = body.tab;
    match browser_blocking(move || {
        if let Some(label) = target.filter(|v| !v.trim().is_empty()) {
            crate::side_browser_host::navigate(&app, label.clone(), body.url.clone())?;
            Ok(serde_json::json!({"label": label, "url": body.url}))
        } else {
            let label = crate::side_browser_host::agent_open(
                &app,
                body.url.clone(),
                body.new_tab.unwrap_or(false),
            )?;
            Ok(serde_json::json!({"label": label, "url": body.url}))
        }
    })
    .await
    {
        Ok(value) => Json(value).into_response(),
        Err(e) => bad_request(&e).into_response(),
    }
}

async fn post_browser_navigate(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<BrowserNavigateBody>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    if let Some(url) = body.url.as_deref() {
        if !valid_browser_url(url) {
            return bad_request("url must use http, https, about, file, or data").into_response();
        }
    }
    if body.url.is_none() && body.action.is_none() {
        return bad_request("url or action is required").into_response();
    }
    let label = match resolve_browser_tab(body.tab.as_deref()) {
        Ok(v) => v,
        Err(e) => return bad_request(&e).into_response(),
    };
    let app = state.app.clone();
    match browser_blocking(move || {
        if let Some(url) = body.url {
            crate::side_browser_host::navigate(&app, label.clone(), url.clone())?;
            return Ok(serde_json::json!({"label":label,"url":url}));
        }
        let action = body.action.unwrap_or_default();
        if !matches!(
            action.as_str(),
            "reload" | "hard_reload" | "back" | "forward"
        ) {
            return Err("action must be reload, hard_reload, back, or forward".into());
        }
        crate::side_browser_host::navigate_action(&app, label.clone(), &action)?;
        let url = crate::side_browser_host::current_url(&app, label.clone()).ok();
        Ok(serde_json::json!({"label":label,"url":url,"action":action}))
    })
    .await
    {
        Ok(value) => Json(value).into_response(),
        Err(e) => bad_request(&e).into_response(),
    }
}

async fn post_browser_call(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<BrowserCallBody>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let method = body.method.trim().to_string();
    if !valid_browser_method(&method) {
        return bad_request("method must be a known browser runtime method").into_response();
    }
    let params = body.params;
    let label = match resolve_browser_tab(body.tab.as_deref()) {
        Ok(v) => v,
        Err(e) => return bad_request(&e).into_response(),
    };
    let app = state.app.clone();
    match browser_blocking(move || {
        let params = params.map(|value| value.to_string());
        let raw = crate::side_browser_host::call(&app, label, method, params)?;
        serde_json::from_str::<serde_json::Value>(&raw)
            .map_err(|e| format!("invalid runtime JSON: {e}"))
    })
    .await
    {
        Ok(value) => Json(value).into_response(),
        Err(e) => bad_request(&e).into_response(),
    }
}

/// Tabs whose current document sits on one of `origins`.
///
/// A tab keeps the initialization script it was built with, so these tabs run
/// the registry as it was when they were created until they are rebuilt.
fn pending_devtools_tabs(app: &AppHandle, origins: &[String]) -> Vec<serde_json::Value> {
    crate::side_browser_host::list(app)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|tab| {
            let url = tab.url?;
            let origin = url::Url::parse(&url).ok()?.origin().ascii_serialization();
            origins
                .contains(&origin)
                .then(|| serde_json::json!({ "label": tab.label, "url": url }))
        })
        .collect()
}

async fn post_browser_devtools(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<BrowserDevtoolsBody>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let app = state.app.clone();
    let action = body.action.trim().to_string();
    let tab = body.tab;
    let id = body.id;
    let manifest = body.manifest;
    match browser_blocking(move || -> Result<serde_json::Value, String> {
        let required_id = |value: Option<String>| {
            value
                .map(|id| id.trim().to_string())
                .filter(|id| !id.is_empty())
                .ok_or_else(|| "id is required".to_string())
        };
        match action.as_str() {
            "register" => {
                let manifest = manifest.ok_or("register needs a manifest")?;
                let manifest: crate::side_browser_devtools::Manifest =
                    serde_json::from_value(manifest)
                        .map_err(|e| format!("invalid manifest: {e}"))?;
                let registration = crate::side_browser_devtools::register(manifest)?;
                let pending_tabs = pending_devtools_tabs(&app, &registration.origins);
                Ok(serde_json::json!({
                    "registration": registration,
                    "pendingTabs": pending_tabs,
                }))
            }
            "unregister" => {
                let id = required_id(id)?;
                let removed = crate::side_browser_devtools::unregister(&id);
                let pending_tabs = removed
                    .as_ref()
                    .map(|summary| pending_devtools_tabs(&app, &summary.origins))
                    .unwrap_or_default();
                Ok(serde_json::json!({
                    "id": id,
                    "removed": removed.is_some(),
                    "pendingTabs": pending_tabs,
                }))
            }
            "list" => Ok(serde_json::json!({
                "registrations": crate::side_browser_devtools::list(),
            })),
            // 显式重建：注册本身从不碰已打开的标签页，只有 Agent 明确要求才重建。
            "apply" => {
                let label = resolve_browser_tab(tab.as_deref())?;
                let url = crate::side_browser_host::request_rebuild(&app, label.clone())?;
                Ok(serde_json::json!({ "label": label, "url": url, "rebuilt": true }))
            }
            "open" | "close" => {
                let id = required_id(id)?;
                let label = resolve_browser_tab(tab.as_deref())?;
                let params = if action == "open" {
                    let ui = crate::side_browser_devtools::ui_of(&id).ok_or_else(|| {
                        format!(
                            "registration \"{id}\" has no ui — its DevTools renders its own interface"
                        )
                    })?;
                    serde_json::json!({
                        "action": "mount",
                        "id": id,
                        "kind": ui.kind,
                        "url": ui.url,
                        "width": ui.width,
                        "height": ui.height,
                    })
                } else {
                    serde_json::json!({ "action": "unmount", "id": id })
                };
                let raw = crate::side_browser_host::call(
                    &app,
                    label.clone(),
                    "devtools".into(),
                    Some(params.to_string()),
                )?;
                let result: serde_json::Value = serde_json::from_str(&raw)
                    .map_err(|e| format!("invalid runtime JSON: {e}"))?;
                Ok(serde_json::json!({ "label": label, "id": id, "result": result }))
            }
            other => Err(format!(
                "action must be register, unregister, list, apply, open, or close (got \"{other}\")"
            )),
        }
    })
    .await
    {
        Ok(value) => Json(value).into_response(),
        Err(e) => bad_request(&e).into_response(),
    }
}

async fn post_browser_screenshot(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<BrowserScreenshotBody>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let label = match resolve_browser_tab(body.tab.as_deref()) {
        Ok(v) => v,
        Err(e) => return bad_request(&e).into_response(),
    };
    let app = state.app.clone();
    match browser_blocking(move || {
        crate::side_browser_host::screenshot(
            &app,
            label,
            body.reference,
            body.selector,
            body.max_size,
        )
        .map(|v| serde_json::to_value(v).unwrap_or_default())
    })
    .await
    {
        Ok(value) => Json(value).into_response(),
        Err(e) => bad_request(&e).into_response(),
    }
}

async fn post_browser_clear_cookies(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<BrowserTabBody>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let label = match resolve_browser_tab(body.tab.as_deref()) {
        Ok(v) => v,
        Err(e) => return bad_request(&e).into_response(),
    };
    let app = state.app.clone();
    match browser_blocking(move || {
        crate::side_browser_host::clear_cookies(&app, label)
            .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
    })
    .await
    {
        Ok(value) => Json(value).into_response(),
        Err(e) => bad_request(&e).into_response(),
    }
}

// ── PR monitor (the Agent's handle on this chat's watches) ──────────────────
//
// The branch menu is the human path to a watch; these routes are the agent path,
// driven by the injected `pr-monitor` MCP (`pr_monitor::mcp`). All three reuse
// the Host's own commands, so the menu and the agent can never disagree about
// what a chat is watching.

#[derive(Debug, Deserialize)]
struct PrWatchesQuery {
    session_id: String,
}

#[derive(Debug, Deserialize)]
struct PrWatchBody {
    session_id: String,
    project_path: String,
    pr_number: u64,
    #[serde(default)]
    interval_secs: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct PrUnwatchBody {
    session_id: String,
    pr_number: u64,
}

fn bad_request(message: &str) -> impl IntoResponse {
    (
        StatusCode::BAD_REQUEST,
        Json(serde_json::json!({
            "ok": false,
            "status": "error",
            "message": message,
        })),
    )
}

async fn get_pr_watches(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Query(q): Query<PrWatchesQuery>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let sid = q.session_id.trim();
    if sid.is_empty() {
        return bad_request("session_id is required").into_response();
    }
    let state = crate::pr_monitor::pr_monitor_state(sid.to_string()).await;
    Json(state).into_response()
}

async fn post_pr_watch(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<PrWatchBody>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let sid = body.session_id.trim();
    if sid.is_empty() {
        return bad_request("session_id is required").into_response();
    }
    let result = crate::pr_monitor::pr_monitor_watch(
        state.app.clone(),
        sid.to_string(),
        body.project_path,
        body.pr_number,
        body.interval_secs,
    )
    .await;
    Json(result).into_response()
}

async fn delete_pr_watch(
    State(state): State<HttpState>,
    headers: HeaderMap,
    Json(body): Json<PrUnwatchBody>,
) -> impl IntoResponse {
    if !token_ok(&headers, &state.token) {
        return unauthorized().into_response();
    }
    let sid = body.session_id.trim();
    if sid.is_empty() {
        return bad_request("session_id is required").into_response();
    }
    let result =
        crate::pr_monitor::pr_monitor_unwatch(state.app.clone(), sid.to_string(), body.pr_number)
            .await;
    Json(result).into_response()
}

// ── Project tasks (the Agent's handle on its project's task store) ─────────
//
// The routes live in `tasks::api`; this side answers which project a calling
// session belongs to and announces committed writes to the UI.

struct AppTasksHost {
    app: AppHandle,
    mgr: Arc<SessionManager>,
}

impl crate::tasks::api::TasksHost for AppTasksHost {
    fn open_for_session(
        &self,
        session_id: &str,
    ) -> Result<crate::tasks::ProjectTasks, crate::tasks::types::TaskError> {
        crate::tasks::open_project(&session_task_project(session_id)?)
    }

    fn changed(&self, change: &crate::tasks::types::TasksChanged) {
        crate::tasks::emit_changed(&self.app, change);
    }

    fn start_session(
        &self,
        session_id: String,
        task_ref: String,
    ) -> futures_util::future::BoxFuture<
        'static,
        Result<serde_json::Value, crate::tasks::types::TaskError>,
    > {
        let app = self.app.clone();
        let mgr = Arc::clone(&self.mgr);
        Box::pin(async move {
            let project = session_task_project(&session_id)?;
            crate::task_sessions::start_for_agent(app, mgr, project, session_id, task_ref).await
        })
    }

    fn finished(
        &self,
        tasks: &crate::tasks::ProjectTasks,
        task_id: &str,
        actor: &crate::tasks::types::Actor,
    ) {
        crate::task_sessions::spawn_finish(
            &self.app,
            tasks.clone(),
            task_id.to_string(),
            actor.clone(),
        );
    }
}

/// The project root whose task store `session_id`'s agent works in. A session
/// opened on a linked worktree keeps its project's id, so it resolves to the
/// project root, never to the worktree folder. Unknown sessions and sessions
/// outside a trusted project are `forbidden`.
fn session_task_project(session_id: &str) -> Result<String, crate::tasks::types::TaskError> {
    use crate::tasks::types::TaskError;
    let meta = store::load_sessions_index()
        .into_iter()
        .find(|s| s.id == session_id)
        .ok_or_else(|| TaskError::forbidden(format!("unknown session {session_id}")))?;
    let project_id = non_empty(meta.project_id.as_deref())
        .ok_or_else(|| TaskError::forbidden("this session is not in a project"))?;
    let project = resolve_trusted_project(Some(project_id), None).map_err(TaskError::forbidden)?;
    Ok(project.path)
}

pub async fn start(app: AppHandle, mgr: Arc<SessionManager>) -> Result<SessionApiHandle, String> {
    let token = random_token();
    fanout_persisted_queue(&app);
    schedule_drain_ready_external_queues(app.clone(), Arc::clone(&mgr));
    let tasks_host = AppTasksHost {
        app: app.clone(),
        mgr: Arc::clone(&mgr),
    };
    let state = HttpState {
        token: token.clone(),
        mgr,
        app,
    };
    let router = Router::new()
        .route("/v1/health", get(get_health))
        .route("/v1/sessions", get(get_sessions).post(post_create))
        .route("/v1/sessions/{id}", get(get_session))
        .route("/v1/sessions/{id}/turns", post(post_turn))
        .route("/v1/pr-monitor/watches", get(get_pr_watches))
        .route("/v1/pr-monitor/watches", post(post_pr_watch))
        .route("/v1/pr-monitor/watches", delete(delete_pr_watch))
        .route(BROWSER_TABS_ROUTE, get(get_browser_tabs))
        .route(BROWSER_OPEN_ROUTE, post(post_browser_open))
        .route(BROWSER_NAVIGATE_ROUTE, post(post_browser_navigate))
        .route(BROWSER_CALL_ROUTE, post(post_browser_call))
        .route(BROWSER_SCREENSHOT_ROUTE, post(post_browser_screenshot))
        .route(
            BROWSER_CLEAR_COOKIES_ROUTE,
            post(post_browser_clear_cookies),
        )
        .route(BROWSER_DEVTOOLS_ROUTE, post(post_browser_devtools))
        .with_state(state)
        .merge(crate::tasks::api::router(&token, Arc::new(tasks_host)));

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("session api bind: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("session api local_addr: {e}"))?
        .port();
    let url = format!("http://127.0.0.1:{port}");
    write_endpoint_file(&EndpointFile {
        url: url.clone(),
        token,
        pid: Some(std::process::id()),
    })?;

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let serve = axum::serve(listener, router).with_graceful_shutdown(async {
            let _ = shutdown_rx.await;
        });
        if let Err(e) = serve.await {
            tracing::error!(error = %e, "session api http server exited");
        }
    });
    tracing::info!(%url, "session api listening (loopback, token-gated)");
    Ok(SessionApiHandle {
        url,
        shutdown: std::sync::Mutex::new(Some(shutdown_tx)),
    })
}

pub fn status(app: Option<&AppHandle>) -> SessionApiStatus {
    let listening = app
        .and_then(|a| a.try_state::<SessionApiHandle>().map(|_| true))
        .unwrap_or(false);
    let file = read_endpoint_file();
    SessionApiStatus {
        listening,
        url: file.map(|f| f.url),
        token_file: endpoint_path().display().to_string(),
        cli: cli_link_status(),
    }
}

#[tauri::command]
pub fn session_api_status(app: AppHandle) -> SessionApiStatus {
    status(Some(&app))
}

#[tauri::command]
pub async fn session_api_reveal_token_file() -> Result<String, String> {
    let path = endpoint_path();
    if !path.is_file() {
        return Err("session API is not listening — start Grok App first".into());
    }
    let shown = path.display().to_string();
    let pb = path.clone();
    tokio::task::spawn_blocking(move || crate::process_util::reveal_in_file_manager(&pb))
        .await
        .map_err(|e| e.to_string())??;
    Ok(shown)
}

#[tauri::command]
pub fn session_api_install_cli(app: AppHandle) -> Result<SessionApiStatus, String> {
    let desired = desired_cli_target()?;
    install_cli_link_at(&cli_link_path(), &desired)?;
    Ok(status(Some(&app)))
}

#[tauri::command]
pub fn session_api_remove_cli(app: AppHandle) -> Result<SessionApiStatus, String> {
    remove_cli_link_at(&cli_link_path())?;
    Ok(status(Some(&app)))
}

#[tauri::command]
pub async fn session_api_reveal_cli_link() -> Result<String, String> {
    let path = cli_link_path();
    if path.symlink_metadata().is_err() {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            let parent = parent.to_path_buf();
            let shown = parent.display().to_string();
            tokio::task::spawn_blocking(move || {
                crate::process_util::reveal_in_file_manager(&parent)
            })
            .await
            .map_err(|e| e.to_string())??;
            return Ok(shown);
        }
        return Err("command file is not installed".into());
    }
    let shown = path.display().to_string();
    let pb = path.clone();
    tokio::task::spawn_blocking(move || crate::process_util::reveal_in_file_manager(&pb))
        .await
        .map_err(|e| e.to_string())??;
    Ok(shown)
}

/// Client-only CLI. Does not start the desktop window.
pub fn run_cli() -> i32 {
    #[cfg(windows)]
    attach_parent_console();
    let argv: Vec<String> = std::env::args().collect();
    match parse_cli(&argv) {
        Ok(CliCommand::List { include_archived }) => {
            let rows = match read_endpoint_file() {
                Some(ep) => match http_list(&ep, include_archived) {
                    Ok(rows) => rows,
                    Err(e) => {
                        eprintln!("session-api: {e}; falling back to local index");
                        list_sessions(include_archived)
                    }
                },
                None => list_sessions(include_archived),
            };
            match serde_json::to_string_pretty(&rows) {
                Ok(s) => {
                    println!("{s}");
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        Ok(CliCommand::Send {
            session_id,
            prompt,
            idempotency_key,
        }) => {
            let Some(ep) = read_endpoint_file() else {
                let mut out = TurnResult::fail(
                    TurnStatus::AppNotRunning,
                    session_id,
                    "Grok App is not running. Start the app (or leave it in the tray), then retry.",
                );
                out.idempotency_key = idempotency_key;
                print_turn(&out);
                return 2;
            };
            match http_send(&ep, &session_id, &prompt, idempotency_key.as_deref()) {
                Ok(r) => {
                    print_turn(&r);
                    if r.ok {
                        0
                    } else if r.status == TurnStatus::Busy {
                        3
                    } else if r.status == TurnStatus::AppNotRunning {
                        2
                    } else {
                        1
                    }
                }
                Err(e) => {
                    let (status, code, message) = classify_cli_transport_error(&e, &session_id);
                    let mut out = TurnResult::fail(status, session_id, message);
                    out.idempotency_key = idempotency_key;
                    print_turn(&out);
                    code
                }
            }
        }
        Ok(CliCommand::New {
            project,
            title,
            prompt,
            idempotency_key,
            source,
            worktree,
        }) => {
            let Some(ep) = read_endpoint_file() else {
                let mut out = TurnResult::fail(
                    TurnStatus::AppNotRunning,
                    "",
                    "Grok App is not running. Start the app (or leave it in the tray), then retry.",
                );
                out.idempotency_key = idempotency_key;
                print_turn(&out);
                return 2;
            };
            match http_create(
                &ep,
                &project,
                title.as_deref(),
                &prompt,
                idempotency_key.as_deref(),
                source.as_deref(),
                worktree.as_deref(),
            ) {
                Ok(r) => {
                    print_turn(&r);
                    if r.ok {
                        0
                    } else if r.status == TurnStatus::Busy {
                        3
                    } else if r.status == TurnStatus::AppNotRunning {
                        2
                    } else {
                        1
                    }
                }
                Err(e) => {
                    let (status, code, message) = classify_cli_transport_error(&e, "");
                    let mut out = TurnResult::fail(status, "", message);
                    out.idempotency_key = idempotency_key;
                    print_turn(&out);
                    code
                }
            }
        }
        Err(e) => {
            if e.contains("not a session-api command") {
                return -1;
            }
            eprintln!("{e}");
            1
        }
    }
}

fn print_turn(r: &TurnResult) {
    match serde_json::to_string_pretty(r) {
        Ok(s) => println!("{s}"),
        Err(e) => eprintln!("{e}"),
    }
}

fn http_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(CLI_HTTP_TIMEOUT_SECS))
        .build()
        .map_err(|e| e.to_string())
}

fn http_list(ep: &EndpointFile, include_archived: bool) -> Result<Vec<SessionListItem>, String> {
    let url = format!(
        "{}/v1/sessions?include_archived={}",
        ep.url.trim_end_matches('/'),
        include_archived
    );
    let res = http_client()?
        .get(url)
        .header(header::AUTHORIZATION, format!("Bearer {}", ep.token))
        .send()
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status()));
    }
    res.json().map_err(|e| e.to_string())
}

fn http_create(
    ep: &EndpointFile,
    project: &str,
    title: Option<&str>,
    prompt: &str,
    idempotency_key: Option<&str>,
    source: Option<&str>,
    worktree: Option<&str>,
) -> Result<TurnResult, String> {
    let url = format!("{}/v1/sessions", ep.url.trim_end_matches('/'));
    let body = CreateSessionBody {
        project_path: Some(project.to_string()),
        project_id: None,
        title: title.map(str::to_string),
        prompt: prompt.to_string(),
        idempotency_key: idempotency_key.map(str::to_string),
        source: source.map(str::to_string),
        worktree_path: worktree.map(str::to_string),
        ..CreateSessionBody::default()
    };
    let res = http_client()?
        .post(url)
        .header(header::AUTHORIZATION, format!("Bearer {}", ep.token))
        .json(&body)
        .send()
        .map_err(|e| e.to_string())?;
    res.json().map_err(|e| e.to_string())
}

fn http_send(
    ep: &EndpointFile,
    session_id: &str,
    prompt: &str,
    idempotency_key: Option<&str>,
) -> Result<TurnResult, String> {
    let url = format!(
        "{}/v1/sessions/{}/turns",
        ep.url.trim_end_matches('/'),
        session_id
    );
    let body = TurnRequest {
        prompt: prompt.to_string(),
        idempotency_key: idempotency_key.map(str::to_string),
    };
    let res = http_client()?
        .post(url)
        .header(header::AUTHORIZATION, format!("Bearer {}", ep.token))
        .json(&body)
        .send()
        .map_err(|e| e.to_string())?;
    res.json().map_err(|e| e.to_string())
}

/// Try CLI; `true` means the process should exit (caller uses [`run_cli`] status).
pub fn try_run_cli() -> bool {
    let argv: Vec<String> = std::env::args().collect();
    match parse_cli(&argv) {
        Ok(_) => true,
        Err(e) => !e.contains("not a session-api command"),
    }
}

#[cfg(windows)]
fn attach_parent_console() {
    #[allow(clippy::upper_case_acronyms)] // Win32 API name
    type BOOL = i32;
    extern "system" {
        fn AttachConsole(dw_process_id: u32) -> BOOL;
    }
    unsafe {
        let _ = AttachConsole(0xFFFF_FFFF);
    }
}

#[cfg(test)]
#[path = "session_api_create_tests.rs"]
mod create_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_prefs_accept_only_canonical_permission_modes() {
        let body = |mode: &str| CreateSessionBody {
            permission_mode: Some(mode.into()),
            ..Default::default()
        };
        for policy in crate::permission::PermissionPolicy::ALL {
            let prefs = parse_create_prefs(&body(policy.as_str())).expect("canonical mode");
            assert_eq!(prefs.permission_policy.as_deref(), Some(policy.as_str()));
        }
        let err = parse_create_prefs(&body("yolo")).expect_err("alias refused");
        assert_eq!(
            err,
            "permissionMode must be one of default, auto, plan, acceptEdits, bypassPermissions"
        );
    }

    #[test]
    fn side_browser_tab_resolution_requires_explicit_or_active_tab() {
        let error = resolve_browser_tab(None).expect_err("no active browser tab");
        assert!(error.contains("provide a tab label"));
        assert_eq!(
            resolve_browser_tab(Some(" browser-1 ")).unwrap(),
            "browser-1"
        );
    }

    #[test]
    fn parse_list_and_send() {
        let list = parse_cli(&[
            "grok-app".into(),
            "--sessions".into(),
            "--include-archived".into(),
        ])
        .unwrap();
        assert_eq!(
            list,
            CliCommand::List {
                include_archived: true
            }
        );
        let send = parse_cli(&[
            "grok-app".into(),
            "--session-send".into(),
            "abc-123".into(),
            "--prompt".into(),
            "hello there".into(),
            "--idempotency-key".into(),
            "k1".into(),
        ])
        .unwrap();
        assert_eq!(
            send,
            CliCommand::Send {
                session_id: "abc-123".into(),
                prompt: "hello there".into(),
                idempotency_key: Some("k1".into()),
            }
        );
        assert!(parse_cli(&["grok-app".into()]).is_err());
    }

    #[test]
    fn queued_http_is_accepted() {
        assert_eq!(status_for(&TurnStatus::Queued), StatusCode::ACCEPTED);
        let raw = serde_json::to_value(TurnStatus::Queued).unwrap();
        assert_eq!(raw, serde_json::json!("queued"));
    }

    #[test]
    fn classify_busy_and_missing() {
        assert_eq!(
            classify_send_error("CONNECT_FAILED: chat x is still running its previous turn"),
            TurnStatus::Busy
        );
        assert_eq!(
            classify_send_error("session not found"),
            TurnStatus::NotFound
        );
        assert_eq!(classify_send_error("boom"), TurnStatus::Error);
    }

    #[test]
    fn cli_link_install_update_and_refuse_foreign() {
        let home = std::env::temp_dir().join(format!("grok-cli-link-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&home).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(home.clone());
        let home = home.as_path();
        let bin_dir = home.join("app");
        fs::create_dir_all(&bin_dir).unwrap();
        let bin = bin_dir.join("Grok");
        fs::write(&bin, b"fake-bin").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut p = fs::metadata(&bin).unwrap().permissions();
            p.set_mode(0o755);
            fs::set_permissions(&bin, p).unwrap();
        }
        let link = cli_link_path_in(home);
        assert_eq!(link.file_name().unwrap(), cli_link_name());
        let missing = inspect_cli_link(&link, &bin);
        assert!(!missing.installed);
        assert!(!missing.ours);
        install_cli_link_at(&link, &bin).unwrap();
        let ok = inspect_cli_link(&link, &bin);
        assert!(ok.installed && ok.ours && ok.matches_running);
        let other = bin_dir.join("Grok-other");
        fs::write(&other, b"other").unwrap();
        install_cli_link_at(&link, &other).unwrap();
        let updated = inspect_cli_link(&link, &other);
        assert!(updated.matches_running);
        assert!(!inspect_cli_link(&link, &bin).matches_running);
        remove_cli_link_at(&link).unwrap();
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        fs::write(&link, b"user file").unwrap();
        assert!(install_cli_link_at(&link, &bin)
            .unwrap_err()
            .contains("overwrite"));
        assert!(remove_cli_link_at(&link)
            .unwrap_err()
            .contains("did not install"));
    }

    #[test]
    fn windows_shim_roundtrip() {
        let body = render_windows_shim(std::path::Path::new(r"C:\Apps\Grok.exe"));
        assert!(is_windows_shim(&body));
        assert_eq!(
            parse_windows_shim_target(&body).unwrap(),
            std::path::PathBuf::from(r"C:\Apps\Grok.exe")
        );
        assert!(parse_windows_shim_target("echo hi").is_none());
    }

    #[test]
    fn token_header_accepts_bearer() {
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, "Bearer secret".parse().unwrap());
        assert!(token_ok(&h, "secret"));
        assert!(!token_ok(&h, "other"));
    }

    #[test]
    fn token_header_accepts_x_grok_token() {
        let mut h = HeaderMap::new();
        h.insert("x-grok-token", "secret".parse().unwrap());
        assert!(token_ok(&h, "secret"));
        assert!(!token_ok(&h, "other"));
    }

    #[test]
    fn send_without_prompt_is_cli_error() {
        let err =
            parse_cli(&["grok-app".into(), "--session-send".into(), "abc".into()]).unwrap_err();
        assert!(err.contains("prompt"), "{err}");
        assert!(try_run_cli_argv(&[
            "grok-app".into(),
            "--session-send".into(),
            "abc".into(),
        ]));
        assert!(!try_run_cli_argv(&["grok-app".into()]));
    }

    fn try_run_cli_argv(argv: &[String]) -> bool {
        match parse_cli(argv) {
            Ok(_) => true,
            Err(e) => !e.contains("not a session-api command"),
        }
    }

    #[test]
    fn retry_later_is_503_and_serializes() {
        assert_eq!(
            status_for(&TurnStatus::RetryLater),
            StatusCode::SERVICE_UNAVAILABLE
        );
        let raw = serde_json::to_value(TurnStatus::RetryLater).unwrap();
        assert_eq!(raw, serde_json::json!("retry_later"));
        const { assert!(DISPATCH_TURN_TIMEOUT_SECS < 90) };
        const { assert!(CLI_HTTP_TIMEOUT_SECS > DISPATCH_TURN_TIMEOUT_SECS) };
    }

    #[test]
    fn cli_timeout_is_not_app_not_running() {
        assert!(!cli_error_means_app_not_running(
            "error sending request for url (http://127.0.0.1:9/v1/sessions/x/turns): operation timed out"
        ));
        let (status, code, msg) = classify_cli_transport_error("operation timed out", "abc");
        assert_eq!(status, TurnStatus::Error);
        assert_eq!(code, 1);
        assert!(!msg.to_ascii_lowercase().contains("not running"), "{msg}");
    }

    #[test]
    fn cli_connection_refused_is_app_not_running() {
        assert!(cli_error_means_app_not_running(
            "error sending request for url (http://127.0.0.1:9/v1/sessions/x/turns): connection refused"
        ));
        let (status, code, msg) = classify_cli_transport_error("connection refused", "abc");
        assert_eq!(status, TurnStatus::AppNotRunning);
        assert_eq!(code, 2);
        assert!(msg.contains("not running"), "{msg}");
    }

    #[test]
    fn persist_queue_roundtrip_and_take() {
        let _home = crate::test_support::TestAppHome::new("session-api-queue");
        persist_queue_item(PersistedQueueItem {
            session_id: "s1".into(),
            item_id: "q-1".into(),
            prompt: "hello".into(),
            created_at: 1,
        });
        persist_queue_item(PersistedQueueItem {
            session_id: "s1".into(),
            item_id: "q-2".into(),
            prompt: "world".into(),
            created_at: 2,
        });
        let head = take_persisted_head("s1").expect("head");
        assert_eq!(head.item_id, "q-1");
        assert_eq!(head.prompt, "hello");
        let rest = load_persisted_queue();
        assert_eq!(rest.items.len(), 1);
        assert_eq!(rest.items[0].item_id, "q-2");
    }

    #[tokio::test]
    async fn dispatch_timeout_returns_retry_later() {
        let sid = "s-timeout".to_string();
        let r = with_dispatch_timeout_for(
            std::time::Duration::from_millis(30),
            sid.clone(),
            std::future::pending::<TurnResult>(),
        )
        .await;
        assert_eq!(r.status, TurnStatus::RetryLater);
        assert_eq!(r.session_id, sid);
        assert!(
            r.message
                .as_deref()
                .unwrap_or("")
                .contains("host busy: connect in progress"),
            "{:?}",
            r.message
        );
    }

    #[test]
    fn health_payload_reports_lock_busy() {
        let mgr = SessionManager::new();
        let v = health_payload(&mgr);
        assert_eq!(v["ok"], true);
        assert_eq!(v["connectLockBusy"], false);
    }

    #[test]
    fn parse_session_new_cli() {
        let cmd = parse_cli(&[
            "grok-app".into(),
            "--session-new".into(),
            "--project".into(),
            "/tmp/repo".into(),
            "--title".into(),
            "job".into(),
            "--prompt".into(),
            "do the thing".into(),
            "--idempotency-key".into(),
            "k1".into(),
            "--source".into(),
            "grok-bot".into(),
        ])
        .unwrap();
        assert_eq!(
            cmd,
            CliCommand::New {
                project: "/tmp/repo".into(),
                title: Some("job".into()),
                prompt: "do the thing".into(),
                idempotency_key: Some("k1".into()),
                source: Some("grok-bot".into()),
                worktree: None,
            }
        );
        let cmd = parse_cli(&[
            "grok-app".into(),
            "--session-new".into(),
            "--project".into(),
            "/tmp/repo".into(),
            "--worktree".into(),
            "/tmp/repo-feat".into(),
            "--prompt".into(),
            "do the thing".into(),
        ])
        .unwrap();
        assert_eq!(
            cmd,
            CliCommand::New {
                project: "/tmp/repo".into(),
                title: None,
                prompt: "do the thing".into(),
                idempotency_key: None,
                source: None,
                worktree: Some("/tmp/repo-feat".into()),
            }
        );
        let err = parse_cli(&[
            "grok-app".into(),
            "--session-new".into(),
            "--project".into(),
            "/tmp/repo".into(),
            "--worktree".into(),
            "   ".into(),
            "--prompt".into(),
            "x".into(),
        ])
        .unwrap_err();
        assert!(err.contains("empty --worktree"), "{err}");
        let err = parse_cli(&["grok-app".into(), "--session-new".into()]).unwrap_err();
        assert!(err.contains("--project"), "{err}");
        let err = parse_cli(&[
            "grok-app".into(),
            "--session-new".into(),
            "--project".into(),
            "/tmp/repo".into(),
        ])
        .unwrap_err();
        assert!(err.contains("prompt"), "{err}");
        let err = parse_cli(&[
            "grok-app".into(),
            "--sessions".into(),
            "--session-new".into(),
            "--project".into(),
            "/tmp/repo".into(),
            "--prompt".into(),
            "x".into(),
        ])
        .unwrap_err();
        assert!(err.contains("only one"), "{err}");
    }

    #[test]
    fn source_charset_and_length() {
        assert_eq!(
            normalize_source(Some(" grok-bot_1 ")).unwrap().as_deref(),
            Some("grok-bot_1")
        );
        assert_eq!(normalize_source(Some("  ")).unwrap(), None);
        assert_eq!(normalize_source(None).unwrap(), None);
        assert!(normalize_source(Some("Grok")).is_err());
        assert!(normalize_source(Some("has space")).is_err());
        assert!(normalize_source(Some(&"a".repeat(SOURCE_MAX_LEN + 1))).is_err());
        assert!(normalize_source(Some(&"a".repeat(SOURCE_MAX_LEN))).is_ok());
    }

    #[test]
    fn project_paths_match_ignores_trailing_slash() {
        assert!(project_paths_match("/tmp/foo", "/tmp/foo/"));
        assert!(project_paths_match(r"C:\work\app\", r"C:\work\app"));
        assert!(!project_paths_match("/tmp/foo", "/tmp/bar"));
    }

    #[test]
    fn session_phase_mapping() {
        assert_eq!(map_api_session_phase(None, false), ApiSessionPhase::Idle);
        assert_eq!(map_api_session_phase(None, true), ApiSessionPhase::Error);
        let idle = ExternalSessionSignals::parked_idle();
        assert_eq!(
            map_api_session_phase(Some(&idle), false),
            ApiSessionPhase::Idle
        );
        let mut running = idle;
        running.prompt_in_flight = true;
        assert_eq!(
            map_api_session_phase(Some(&running), true),
            ApiSessionPhase::Running
        );
        let mut connecting = idle;
        connecting.state = SessionState::Connecting;
        assert_eq!(
            map_api_session_phase(Some(&connecting), false),
            ApiSessionPhase::Running
        );
        let mut tools = idle;
        tools.open_tools = true;
        assert_eq!(
            map_api_session_phase(Some(&tools), false),
            ApiSessionPhase::Running
        );
        let mut perm = idle;
        perm.state = SessionState::AwaitingPermission;
        perm.pending_permission = true;
        assert_eq!(
            map_api_session_phase(Some(&perm), false),
            ApiSessionPhase::NeedsInput
        );
        let mut ask = idle;
        ask.pending_ask_user = true;
        assert_eq!(
            map_api_session_phase(Some(&ask), false),
            ApiSessionPhase::NeedsInput
        );
        let mut plan = idle;
        plan.pending_plan = true;
        plan.prompt_in_flight = true;
        assert_eq!(
            map_api_session_phase(Some(&plan), false),
            ApiSessionPhase::NeedsInput
        );
        let mut ghost = idle;
        ghost.state = SessionState::Streaming;
        ghost.has_streaming_message = true;
        assert_eq!(
            map_api_session_phase(Some(&ghost), false),
            ApiSessionPhase::Idle
        );
        assert_eq!(
            map_api_session_phase(Some(&ghost), true),
            ApiSessionPhase::Error
        );
        let mut failed = idle;
        failed.has_last_error = true;
        failed.state = SessionState::Disconnected;
        assert_eq!(
            map_api_session_phase(Some(&failed), false),
            ApiSessionPhase::Error
        );
        assert_eq!(
            serde_json::to_value(ApiSessionPhase::NeedsInput).unwrap(),
            serde_json::json!("needs_input")
        );
    }

    #[test]
    fn truncate_chars_keeps_unicode_boundary() {
        assert_eq!(truncate_chars("hello", 10), "hello");
        assert_eq!(truncate_chars("abcdef", 4), "abc…");
        assert_eq!(truncate_chars("你好世界", 3), "你好…");
    }

    struct Home {
        dir: std::path::PathBuf,
        prev: Option<String>,
    }

    impl Home {
        fn enter() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "grok-f5-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let prev = std::env::var("GROK_APP_HOME").ok();
            std::env::set_var("GROK_APP_HOME", &dir);
            Self { dir, prev }
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            match &self.prev {
                Some(value) => std::env::set_var("GROK_APP_HOME", value),
                None => std::env::remove_var("GROK_APP_HOME"),
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn trusted_project(trust: bool) -> store::Project {
        let dir = crate::paths::app_data_root().join(if trust { "proj-ok" } else { "proj-no" });
        std::fs::create_dir_all(&dir).unwrap();
        store::add_project(dir.to_string_lossy().to_string(), trust).unwrap()
    }

    #[test]
    fn task_routes_resolve_a_worktree_session_to_its_project_root() {
        let _home = crate::test_support::TestAppHome::new("session-api-tasks");
        let project = trusted_project(true);
        let meta = store::create_session(Some(project.id.clone()), None, false).unwrap();
        let worktree = app_data_root().join("wt-linked");
        std::fs::create_dir_all(&worktree).unwrap();
        store::set_session_worktree(
            &meta.id,
            Some(worktree.to_string_lossy().to_string()),
            Some("feat".into()),
        )
        .unwrap();
        assert_eq!(session_task_project(&meta.id).unwrap(), project.path);

        let untrusted = trusted_project(false);
        let outsider = store::create_session(Some(untrusted.id.clone()), None, false).unwrap();
        let loose = store::create_session(None, None, false).unwrap();
        for sid in ["no-such-session", outsider.id.as_str(), loose.id.as_str()] {
            assert_eq!(
                session_task_project(sid).unwrap_err().code(),
                "forbidden",
                "{sid} must not reach a task store"
            );
        }
    }

    fn create_body(project: &store::Project, key: &str) -> CreateSessionBody {
        CreateSessionBody {
            project_path: Some(project.path.clone()),
            project_id: None,
            title: Some("job one".into()),
            prompt: "hello from f5".into(),
            idempotency_key: Some(key.into()),
            source: Some("grok-bot".into()),
            worktree_path: None,
            ..CreateSessionBody::default()
        }
    }

    #[tokio::test]
    async fn create_rejects_bad_input_without_a_session() {
        let (code, result) = execute_create(
            CreateSessionBody {
                project_path: Some("/tmp/does-not-matter".into()),
                project_id: None,
                title: None,
                prompt: "  ".into(),
                idempotency_key: None,
                source: None,
                worktree_path: None,
                ..CreateSessionBody::default()
            },
            |_sid, _prompt| async { unreachable!("dispatch") },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST);
        assert!(result.message.unwrap().contains("empty prompt"));

        let (code, result) = execute_create(
            CreateSessionBody {
                project_path: None,
                project_id: None,
                title: None,
                prompt: "hi".into(),
                idempotency_key: None,
                source: Some("Nope".into()),
                worktree_path: None,
                ..CreateSessionBody::default()
            },
            |_sid, _prompt| async { unreachable!("dispatch") },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST);
        assert!(result.message.unwrap().contains("[a-z0-9_-]"));

        let missing =
            std::env::temp_dir().join(format!("grok-f11-missing-{}", uuid::Uuid::new_v4()));
        let (code, result) = execute_create(
            CreateSessionBody {
                project_path: Some("/tmp/proj".into()),
                project_id: None,
                title: None,
                prompt: "hi".into(),
                idempotency_key: None,
                source: None,
                worktree_path: Some(missing.to_string_lossy().into()),
                ..CreateSessionBody::default()
            },
            |_sid, _prompt| async { unreachable!("dispatch") },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST);
        assert!(
            result.message.unwrap().contains("does not exist"),
            "missing worktreePath must fail before the project index"
        );
    }

    // The env lock is process-global and must cover every store call inside
    // the awaits. These tests never lock it again on this task.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn create_refuses_missing_untrusted_and_broken_projects() {
        let _lock = crate::paths::APP_HOME_ENV_LOCK
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let _home = Home::enter();

        let (code, missing) = execute_create(
            CreateSessionBody {
                project_path: Some("/tmp/not-a-registered-project".into()),
                project_id: None,
                title: None,
                prompt: "hi".into(),
                idempotency_key: Some("missing".into()),
                source: None,
                worktree_path: None,
                ..CreateSessionBody::default()
            },
            |_sid, _prompt| async { unreachable!("dispatch") },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST);
        assert!(
            missing
                .message
                .as_deref()
                .unwrap()
                .contains("project not found"),
            "{:?}",
            missing.message
        );
        assert!(store::load_projects().is_empty());
        assert!(store::load_sessions_index().is_empty());

        let untrusted = trusted_project(false);
        let before = store::load_projects().len();
        let (code, denied) = execute_create(
            create_body(&untrusted, "untrusted"),
            |_sid, _prompt| async { unreachable!("dispatch") },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST);
        assert!(
            denied.message.as_deref().unwrap().contains("not trusted"),
            "{:?}",
            denied.message
        );
        assert_eq!(store::load_projects().len(), before);
        assert!(store::load_sessions_index().is_empty());

        // `load_projects` recomputes `path_ok` from the directory. A saved
        // `path_ok: false` does not stick while the folder still exists.
        std::fs::remove_dir_all(&untrusted.path).unwrap();
        let mut projects = store::load_projects();
        assert!(!projects[0].path_ok, "a missing folder must clear path_ok");
        projects[0].trusted = true;
        store::save_projects(&projects).unwrap();
        let (code, broken) = execute_create(
            create_body(&untrusted, "broken-path"),
            |_sid, _prompt| async { unreachable!("dispatch") },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST);
        assert!(
            broken.message.as_deref().unwrap().contains("path missing"),
            "{:?}",
            broken.message
        );
        assert!(store::load_sessions_index().is_empty());
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn create_is_idempotent_and_detail_maps_journal_error() {
        let _lock = crate::paths::APP_HOME_ENV_LOCK
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let _home = Home::enter();
        let project = trusted_project(true);
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let body = create_body(&project, "job-1");

        let c1 = std::sync::Arc::clone(&calls);
        let (code, first) = execute_create(
            body.clone(),
            move |sid, prompt| {
                c1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move {
                    assert_eq!(prompt, "hello from f5");
                    TurnResult::started(sid)
                }
            },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::OK);
        assert_eq!(first.status, TurnStatus::TurnStarted);
        assert!(!first.session_id.is_empty());

        let c2 = std::sync::Arc::clone(&calls);
        let (code, second) = execute_create(
            body,
            move |sid, _prompt| {
                c2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move { TurnResult::started(sid) }
            },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::OK);
        assert_eq!(second.session_id, first.session_id);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        let rows = store::load_sessions_index();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].source.as_deref(), Some("grok-bot"));
        assert_eq!(rows[0].project_id.as_deref(), Some(project.id.as_str()));
        assert_eq!(rows[0].title, "job one");

        let mgr = SessionManager::new();
        let detail = session_detail(&mgr, &first.session_id).unwrap();
        assert_eq!(detail.status, ApiSessionPhase::Idle);
        assert!(detail.last_assistant_message.is_none());
        assert_eq!(detail.project_name.as_deref(), Some(project.name.as_str()));
        assert_eq!(detail.source.as_deref(), Some("grok-bot"));
        assert!(detail.worktree_path.is_none());

        let missing = session_detail(&mgr, "missing-session").unwrap_err();
        assert_eq!(missing.status, TurnStatus::NotFound);

        store::append_message(
            &first.session_id,
            store::ChatMessageStored {
                id: "m-err".into(),
                role: "assistant".into(),
                content: "x".repeat(LAST_ASSISTANT_MAX_CHARS + 20),
                thought: None,
                created_at: chrono::Utc::now(),
                is_error: true,
                attachments: None,
                marker: None,
            },
        )
        .unwrap();
        let detail = session_detail(&mgr, &first.session_id).unwrap();
        assert_eq!(detail.status, ApiSessionPhase::Error);
        let preview = detail.last_assistant_message.unwrap();
        assert_eq!(preview.chars().count(), LAST_ASSISTANT_MAX_CHARS);
        assert!(preview.ends_with('…'));
    }

    struct TempTrees {
        root: std::path::PathBuf,
        main: std::path::PathBuf,
        linked: std::path::PathBuf,
    }

    impl Drop for TempTrees {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// Directories only. The test injects porcelain instead of spawning git,
    /// and creates the escape symlink only on Unix (`symlink_dir` needs a
    /// privilege Windows CI does not have).
    fn temp_trees() -> TempTrees {
        let root = std::env::temp_dir().join(format!(
            "grok-f11-wt-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let main = root.join("repo");
        let linked = root.join("repo-feat");
        std::fs::create_dir_all(&main).unwrap();
        std::fs::create_dir_all(&linked).unwrap();
        TempTrees { root, main, linked }
    }

    fn porcelain_for(main: &std::path::Path, linked: &std::path::Path) -> String {
        format!(
            "worktree {main}\nHEAD abcdef\nbranch refs/heads/main\n\nworktree {linked}\nHEAD fedcba\nbranch refs/heads/feat\n",
            main = main.display(),
            linked = linked.display()
        )
    }

    struct PorcelainOverride;

    impl PorcelainOverride {
        fn arm(project_path: &str, raw: String) -> Self {
            *super::WORKTREE_PORCELAIN_OVERRIDE
                .lock()
                .unwrap_or_else(|err| err.into_inner()) = Some((project_path.to_string(), raw));
            Self
        }
    }

    impl Drop for PorcelainOverride {
        fn drop(&mut self) {
            *super::WORKTREE_PORCELAIN_OVERRIDE
                .lock()
                .unwrap_or_else(|err| err.into_inner()) = None;
        }
    }

    fn canon_path(path: &std::path::Path) -> String {
        std::fs::canonicalize(path)
            .unwrap_or_else(|err| panic!("canonicalize {}: {err}", path.display()))
            .to_string_lossy()
            .into_owned()
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn create_worktree_is_cwd_and_rejects_bad_paths() {
        let _lock = crate::paths::APP_HOME_ENV_LOCK
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let _home = Home::enter();
        let trees = temp_trees();
        let project = store::add_project(trees.main.to_string_lossy().to_string(), true).unwrap();
        let _porcelain =
            PorcelainOverride::arm(&project.path, porcelain_for(&trees.main, &trees.linked));
        let projects_before = store::load_projects().len();
        let canon_main = canon_path(&trees.main);
        let canon_linked = canon_path(&trees.linked);

        let outside = trees.root.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        #[cfg(unix)]
        let escape = {
            let escape = trees.root.join("escape-link");
            std::os::unix::fs::symlink(&outside, &escape).unwrap();
            escape
        };

        async fn reject(body: CreateSessionBody, needle: &str) {
            let (code, result) = execute_create(
                body,
                |_sid, _prompt| async { unreachable!("dispatch") },
                |_| {},
            )
            .await;
            assert_eq!(code, StatusCode::BAD_REQUEST);
            let message = result.message.unwrap_or_default();
            assert!(message.contains(needle), "expected {needle} in {message}");
            assert!(result.session_id.is_empty());
        }

        let base = |worktree: String, key: Option<&str>| CreateSessionBody {
            project_path: Some(project.path.clone()),
            project_id: None,
            title: Some("wt job".into()),
            prompt: "work the tree".into(),
            idempotency_key: key.map(str::to_string),
            source: Some("grok-bot".into()),
            worktree_path: Some(worktree),
            ..CreateSessionBody::default()
        };

        reject(base("feat".into(), Some("rel")), "absolute path").await;
        reject(
            base(format!("{}/../not-a-worktree", trees.main.display()), None),
            "must not contain ..",
        )
        .await;
        reject(
            base(
                trees.root.join("missing-wt").to_string_lossy().into(),
                Some("gone"),
            ),
            "does not exist",
        )
        .await;
        reject(
            base(outside.to_string_lossy().into(), None),
            "not a worktree of this project",
        )
        .await;
        #[cfg(unix)]
        reject(
            base(escape.to_string_lossy().into(), Some("escape")),
            "not a worktree of this project",
        )
        .await;
        assert!(
            store::load_sessions_index().is_empty(),
            "rejected worktreePath must not create a session or stick the idempotency key"
        );

        let calls = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let body = base(trees.linked.to_string_lossy().into(), Some("gone"));
        let c1 = std::sync::Arc::clone(&calls);
        let (code, first) = execute_create(
            body.clone(),
            move |sid, prompt| {
                c1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move {
                    assert_eq!(prompt, "work the tree");
                    TurnResult::started(sid)
                }
            },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::OK);
        assert_eq!(first.status, TurnStatus::TurnStarted);

        let c2 = std::sync::Arc::clone(&calls);
        let (code, second) = execute_create(
            body,
            move |sid, _prompt| {
                c2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move { TurnResult::started(sid) }
            },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::OK);
        assert_eq!(second.session_id, first.session_id);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        let rows = store::load_sessions_index();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].project_id.as_deref(), Some(project.id.as_str()));
        assert_eq!(
            rows[0].worktree_path.as_deref(),
            Some(canon_linked.as_str())
        );
        assert_eq!(rows[0].worktree_branch.as_deref(), Some("feat"));
        assert!(rows[0].is_worktree_session);
        assert_eq!(rows[0].source.as_deref(), Some("grok-bot"));
        assert_eq!(store::load_projects().len(), projects_before);
        assert!(store::load_projects().iter().all(|item| {
            std::fs::canonicalize(&item.path).ok().as_deref()
                != std::fs::canonicalize(&trees.linked).ok().as_deref()
        }));

        let prepared = prepare_send(&first.session_id, "again", "external").unwrap();
        assert_eq!(
            prepared.project_path.as_deref(),
            Some(canon_linked.as_str()),
            "session cwd is the worktree, not the project root"
        );
        let mgr = SessionManager::new();
        let detail = session_detail(&mgr, &first.session_id).unwrap();
        assert_eq!(detail.worktree_path.as_deref(), Some(canon_linked.as_str()));
        assert_eq!(detail.project_id.as_deref(), Some(project.id.as_str()));
        let json = serde_json::to_value(&detail).unwrap();
        assert_eq!(json["worktreePath"], canon_linked);

        let (code, at_root) = execute_create(
            base(trees.main.to_string_lossy().into(), Some("at-root")),
            |sid, _prompt| async move { TurnResult::started(sid) },
            |_| {},
        )
        .await;
        assert_eq!(code, StatusCode::OK);
        let root_row = store::load_sessions_index()
            .into_iter()
            .find(|row| row.id == at_root.session_id)
            .unwrap();
        assert_eq!(root_row.project_id.as_deref(), Some(project.id.as_str()));
        assert_eq!(root_row.worktree_path.as_deref(), Some(canon_main.as_str()));
        assert_eq!(store::load_projects().len(), projects_before);

        let ssh = store::add_ssh_project("devbox", "/srv/app".to_string(), true).unwrap();
        let sessions_before_ssh = store::load_sessions_index().len();
        reject(
            CreateSessionBody {
                project_path: None,
                project_id: Some(ssh.id.clone()),
                title: None,
                prompt: "work the tree".into(),
                idempotency_key: Some("ssh-wt".into()),
                source: None,
                worktree_path: Some(trees.linked.to_string_lossy().into()),
                ..CreateSessionBody::default()
            },
            "SSH projects",
        )
        .await;
        assert_eq!(store::load_sessions_index().len(), sessions_before_ssh);
        assert!(store::load_projects().iter().any(|item| item.id == ssh.id));
        assert_eq!(store::load_projects().len(), projects_before + 1);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn http_create_and_get_roundtrip_with_curl() {
        let _lock = crate::paths::APP_HOME_ENV_LOCK
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let _home = Home::enter();
        let project = trusted_project(true);
        let token = "f5-test-token".to_string();
        let state = TestHttp {
            token: token.clone(),
            mgr: std::sync::Arc::new(SessionManager::new()),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = axum::Router::new()
            .route("/v1/sessions", post(test_post_create))
            .route("/v1/sessions/{id}", get(test_get_session))
            .with_state(state);
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let url = format!("http://127.0.0.1:{port}/v1/sessions");
        let payload = serde_json::json!({
            "projectPath": project.path,
            "title": "curl job",
            "prompt": "hello curl",
            "idempotencyKey": "curl-1",
            "source": "grok-bot",
        });
        let created = curl_json("POST", &url, Some(&token), Some(&payload.to_string())).await;
        let again = curl_json("POST", &url, Some(&token), Some(&payload.to_string())).await;
        let unauth = curl_json("POST", &url, None, Some(&payload.to_string())).await;
        let id = created["json"]["sessionId"].as_str().unwrap().to_string();
        let got = curl_json(
            "GET",
            &format!("http://127.0.0.1:{port}/v1/sessions/{id}"),
            Some(&token),
            None,
        )
        .await;
        let unknown = curl_json(
            "POST",
            &url,
            Some(&token),
            Some(
                &serde_json::json!({
                    "projectPath": "/tmp/not-registered-f5",
                    "prompt": "nope",
                })
                .to_string(),
            ),
        )
        .await;

        let log = format!(
            "create:\n{created:#}\nreplay:\n{again:#}\nget:\n{got:#}\nunauth:\n{unauth:#}\nunknown:\n{unknown:#}\n"
        );
        eprintln!("{log}");

        assert_eq!(created["http"].as_u64().unwrap(), 200);
        assert_eq!(created["json"]["status"], "turn_started");
        assert_eq!(again["http"].as_u64().unwrap(), 200);
        assert_eq!(again["json"]["sessionId"], created["json"]["sessionId"]);
        assert_eq!(store::load_sessions_index().len(), 1);
        assert_eq!(unauth["http"].as_u64().unwrap(), 401);
        assert_eq!(got["http"].as_u64().unwrap(), 200);
        assert_eq!(got["json"]["status"], "idle");
        assert_eq!(got["json"]["source"], "grok-bot");
        assert_eq!(got["json"]["title"], "curl job");
        assert_eq!(got["json"]["projectId"], project.id);
        assert!(got["json"].get("totalTokens").is_none());
        assert!(got["json"].get("costUsd").is_none());
        assert_eq!(unknown["http"].as_u64().unwrap(), 400);
        assert!(unknown["json"]["message"]
            .as_str()
            .unwrap()
            .contains("project not found"));
        assert_eq!(store::load_projects().len(), 1);

        server.abort();
    }

    #[derive(Clone)]
    struct TestHttp {
        token: String,
        mgr: std::sync::Arc<SessionManager>,
    }

    async fn test_post_create(
        axum::extract::State(state): axum::extract::State<TestHttp>,
        headers: HeaderMap,
        axum::Json(body): axum::Json<CreateSessionBody>,
    ) -> impl axum::response::IntoResponse {
        if !token_ok(&headers, &state.token) {
            return unauthorized().into_response();
        }
        let (code, result) = execute_create(
            body,
            |sid, _prompt| async move { TurnResult::started(sid) },
            |_| {},
        )
        .await;
        (code, axum::Json(result)).into_response()
    }

    async fn test_get_session(
        axum::extract::State(state): axum::extract::State<TestHttp>,
        headers: HeaderMap,
        axum::extract::Path(id): axum::extract::Path<String>,
    ) -> impl axum::response::IntoResponse {
        if !token_ok(&headers, &state.token) {
            return unauthorized().into_response();
        }
        match session_detail(&state.mgr, &id) {
            Ok(detail) => axum::Json(detail).into_response(),
            Err(result) => (status_for(&result.status), axum::Json(*result)).into_response(),
        }
    }

    async fn curl_json(
        method: &str,
        url: &str,
        token: Option<&str>,
        body: Option<&str>,
    ) -> serde_json::Value {
        let mut cmd = tokio::process::Command::new("curl");
        cmd.arg("-sS")
            .arg("-w")
            .arg("\n%{http_code}")
            .arg("-X")
            .arg(method)
            .arg(url);
        if let Some(token) = token {
            cmd.arg("-H").arg(format!("Authorization: Bearer {token}"));
        }
        if let Some(body) = body {
            cmd.arg("-H")
                .arg("Content-Type: application/json")
                .arg("--data")
                .arg(body);
        }
        let out = cmd.output().await.expect("curl");
        let text = String::from_utf8_lossy(&out.stdout);
        let (body, code) = text.rsplit_once('\n').unwrap_or((text.as_ref(), "0"));
        let json: serde_json::Value = serde_json::from_str(body).unwrap_or(serde_json::json!({
            "raw": body,
            "stderr": String::from_utf8_lossy(&out.stderr),
        }));
        serde_json::json!({
            "http": code.trim().parse::<u64>().unwrap_or(0),
            "json": json,
        })
    }
}
