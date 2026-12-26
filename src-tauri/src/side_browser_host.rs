//! 侧浏览器宿主命令面（引擎无关）。
//!
//! 每个平台只有一套引擎，编译期选定（见文件末尾的 `engine`）：macOS 是 CEF（Chromium，
//! `side_browser_cef`），Windows / Linux 是 wry 子 WebView（WebView2 / webkit2gtk，
//! `side_browser_wry`）。没有运行时切换，也没有降级路径：引擎不可用时命令直接返回错误。
//!
//! 标签必须经 [`create`] 创建——前端 `new Webview()` 拿不到宿主挂的下载 / 弹窗 / 权限处理。
//!
//! 两个引擎对外的命令名、事件名与 payload 完全一致，Agent 侧（loopback API / MCP）不感知
//! 引擎差异。背景与取舍见 `docs/adr/0008-side-browser-cef.md`。

use std::collections::HashMap;
#[cfg(not(target_os = "macos"))]
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "macos"))]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Url};

#[cfg(not(target_os = "macos"))]
use crate::side_browser_google_auth::should_open_google_auth_externally;

#[cfg(target_os = "macos")]
use crate::side_browser_cef as engine;
#[cfg(not(target_os = "macos"))]
use crate::side_browser_wry as engine;

pub(crate) const LABEL_PREFIX: &str = "resource-browser";
const DOWNLOAD_EVENT: &str = "side-browser://download";
static ACTIVE_LABEL: LazyLock<Mutex<Option<String>>> = LazyLock::new(|| Mutex::new(None));
const PAGE_LOAD_EVENT: &str = "side-browser://page-load";
const REBUILD_EVENT: &str = "side-browser://rebuild";
pub(crate) const POPUP_EVENT: &str = "side-browser://popup-open";
/// 页面自己关掉了标签（`window.close()`）：只有 CEF 引擎会发，wry 引擎的弹窗一律 Deny。
#[allow(dead_code)]
pub(crate) const CLOSED_EVENT: &str = "side-browser://closed";
/// Per-label count of **freshly built** child WebViews (the reuse path in
/// [`create`] does not bump it). `request_rebuild` waits on this counter.
static CREATE_EPOCH: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBrowserInfo {
    pub label: String,
    pub url: Option<String>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBrowserClearCookies {
    pub cleared: bool,
    pub scope: String,
    pub note: Option<String>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBrowserScreenshot {
    pub path: String,
    pub data_url: Option<String>,
    pub width: u32,
    pub height: u32,
    pub source: String,
}
/// Payload for `side-browser://download` (UI toast / status line).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBrowserDownloadPayload {
    /// `requested` | `finished` | `cancelled`
    pub phase: String,
    pub label: String,
    pub url: String,
    pub path: Option<String>,
    pub success: Option<bool>,
    pub file_name: Option<String>,
}
/// Payload for `side-browser://page-load` (loading bar / anti-white-screen UX).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBrowserPageLoadPayload {
    /// `started` | `finished`
    pub phase: String,
    pub label: String,
    pub url: String,
}
/// Emit download status for the EmbeddedBrowser status line (HTTP + blob paths).
pub fn emit_download_payload(app: &AppHandle, payload: SideBrowserDownloadPayload) {
    if let Err(e) = app.emit(DOWNLOAD_EVENT, &payload) {
        tracing::warn!(error = %e, "side-browser download emit failed");
    }
}
pub(crate) fn emit_page_load(app: &AppHandle, phase: &str, label: &str, url: &str) {
    if let Err(e) = app.emit(
        PAGE_LOAD_EVENT,
        SideBrowserPageLoadPayload {
            phase: phase.into(),
            label: label.into(),
            url: url.into(),
        },
    ) {
        tracing::warn!(error = %e, "side-browser page-load emit failed");
    }
}
pub(crate) fn validate_label(label: &str) -> Result<(), String> {
    let t = label.trim();
    if t.is_empty() || t.len() > 96 {
        return Err("invalid webview label".into());
    }
    if !t
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '/'))
    {
        return Err("invalid webview label chars".into());
    }
    Ok(())
}
pub(crate) fn validate_side_label(label: &str) -> Result<(), String> {
    validate_label(label)?;
    if !label.starts_with(LABEL_PREFIX) {
        return Err(format!("side browser label must start with {LABEL_PREFIX}"));
    }
    Ok(())
}
pub(crate) fn validate_url(url: &str) -> Result<Url, String> {
    let u = url.trim();
    if u.is_empty() {
        return Err("url empty".into());
    }
    let lower = u.to_ascii_lowercase();
    if !(lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("about:")
        || lower.starts_with("file://")
        || lower.starts_with("data:"))
    {
        return Err("url scheme not allowed".into());
    }
    Url::parse(u).map_err(|e| format!("bad url: {e}"))
}
/// Payload for `side-browser://popup-open` (frontend opens + focuses a new tab).
///
/// `label` 只有 CEF 引擎会带：弹窗浏览器已经由 Chromium 创建好了，前端必须用这个
/// label 建标签，让宿主的 create 走「复用」路径，而不是另开一个 webview。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBrowserPopupPayload {
    pub url: String,
    pub source_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}
/// Payload for `side-browser://closed`（页面自己关掉了标签）。
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBrowserClosedPayload {
    pub label: String,
}
pub(crate) fn emit_popup(app: &AppHandle, payload: SideBrowserPopupPayload) {
    if let Err(e) = app.emit(POPUP_EVENT, payload) {
        tracing::warn!(error = %e, "side-browser popup emit failed");
    }
}
#[allow(dead_code)]
pub(crate) fn emit_closed(app: &AppHandle, payload: SideBrowserClosedPayload) {
    if let Err(e) = app.emit(CLOSED_EVENT, payload) {
        tracing::warn!(error = %e, "side-browser closed emit failed");
    }
}
/// Create (or replace) an in-app side-browser child webview with download UX.
///
/// `window_label` is usually `main` or `session-*` — the window that hosts the
/// overlay bounds. Position/size are logical pixels matching the host DOM rect.
#[allow(clippy::too_many_arguments)]
pub fn create(
    app: &AppHandle,
    label: String,
    url: String,
    window_label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    engine::create(app, label, url, window_label, x, y, width, height)
}
/// Close a side-browser webview if present (no error when already gone).
pub fn close(app: &AppHandle, label: String) -> Result<(), String> {
    engine::close(app, label)
}
/// List known side-browser webviews (label prefix `resource-browser`).
pub fn list(app: &AppHandle) -> Result<Vec<SideBrowserInfo>, String> {
    engine::list(app)
}
pub fn navigate(app: &AppHandle, label: String, url: String) -> Result<(), String> {
    engine::navigate(app, label, url)
}
/// 摆位 / 显隐走宿主命令，前端不再直接碰 Tauri Webview 对象：wry 引擎转发给 child
/// webview，CEF 引擎摆它自己的 `NSView`。
pub fn set_bounds(
    app: &AppHandle,
    label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    engine::set_bounds(app, label, x, y, width, height)
}
pub fn set_visible(app: &AppHandle, label: String, visible: bool) -> Result<(), String> {
    engine::set_visible(app, label, visible)
}
/// 打开 Chromium 原生 DevTools（只有 CEF 引擎有；wry 引擎继续用页面内面板）。
pub fn open_devtools(app: &AppHandle, label: String) -> Result<(), String> {
    engine::open_devtools(app, label)
}
/// 关闭 Chromium 原生 DevTools（只有 CEF 引擎有）。
pub fn close_devtools(app: &AppHandle, label: String) -> Result<(), String> {
    engine::close_devtools(app, label)
}
/// 原生 DevTools 是否开着（只有 CEF 引擎有；wry 引擎返回 false，由页面内面板自己管状态）。
pub fn devtools_open(app: &AppHandle, label: String) -> Result<bool, String> {
    engine::devtools_open(app, label)
}
pub fn reload(app: &AppHandle, label: String) -> Result<(), String> {
    engine::reload(app, label)
}
pub fn current_url(app: &AppHandle, label: String) -> Result<String, String> {
    engine::current_url(app, label)
}
/// Evaluate JS in the embedded webview; return JSON-serialized result string.
///
/// Script should be an expression or IIFE that returns a value. Exceptions
/// should be caught in-script (Windows WebView2 limitation).
///
/// Callers must not run this on the UI/invoke thread: `eval_with_callback`
/// needs the platform runloop, and `recv_timeout` would otherwise freeze
/// the app (up to 15s) whenever the child document is navigating.
pub fn eval(app: &AppHandle, label: String, script: String) -> Result<String, String> {
    engine::eval(app, label, script, Duration::from_secs(15))
}
/// Invoke a method on the injected page runtime and return its serialized result.
pub fn call(
    app: &AppHandle,
    label: String,
    method: String,
    params: Option<String>,
) -> Result<String, String> {
    engine::call(app, label, method, params)
}
/// 页面内运行时调用（引擎无关）：同步方法直接返回结果，异步方法按 runtime 的 pending
/// 令牌轮询，总期限 15 秒。
pub(crate) fn call_with_eval<F>(
    mut eval: F,
    method: String,
    params: Option<String>,
    agent_marker: &str,
) -> Result<String, String>
where
    F: FnMut(String, Duration) -> Result<String, String>,
{
    let deadline = Instant::now() + Duration::from_secs(15);
    let method =
        serde_json::to_string(method.trim()).map_err(|e| format!("runtime method: {e}"))?;
    let params = params.unwrap_or_else(|| "{}".into());
    let parsed: serde_json::Value =
        serde_json::from_str(&params).map_err(|e| format!("runtime params JSON: {e}"))?;
    let params = serde_json::to_string(&parsed).map_err(|e| format!("runtime params: {e}"))?;
    let initial = eval(
        format!("(function(){{try{{{agent_marker}return window.__GROK_BROWSER__.call({method},{params})}}catch(e){{return JSON.stringify({{ok:false,error:String(e)}})}}}})()"),
        deadline.saturating_duration_since(Instant::now()),
    )?;
    let initial = parse_runtime_json(&initial)?;
    let Some(token) = initial.get("pending").and_then(Value::as_str) else {
        return Ok(initial.to_string());
    };
    let poll_ms = initial
        .get("pollMs")
        .and_then(Value::as_u64)
        .unwrap_or(100)
        .clamp(10, 1_000);
    let token = serde_json::to_string(token).map_err(|e| format!("runtime poll token: {e}"))?;
    loop {
        if Instant::now() >= deadline {
            return Ok(json!({"ok": false, "error": "timeout"}).to_string());
        }
        let poll = eval(
            format!("(function(){{try{{return window.__GROK_BROWSER__.call('poll',{{id:{token}}})}}catch(e){{return JSON.stringify({{ok:false,error:String(e)}})}}}})()"),
            deadline.saturating_duration_since(Instant::now()),
        );
        let poll = match poll {
            Ok(poll) => poll,
            Err(error) if error == "eval timeout" => {
                return Ok(json!({"ok": false, "error": "timeout"}).to_string());
            }
            Err(error) => return Err(error),
        };
        let poll = parse_runtime_json(&poll)?;
        if let Some(completed) = completed_poll_result(poll) {
            return Ok(match completed {
                Ok(result) | Err(result) => result.to_string(),
            });
        }
        std::thread::sleep(
            Duration::from_millis(poll_ms).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
}
pub(crate) fn parse_runtime_json(raw: &str) -> Result<Value, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|e| format!("runtime returned invalid JSON: {e}"))?;
    match value {
        Value::String(inner) => serde_json::from_str(&inner)
            .map_err(|e| format!("runtime returned invalid JSON string: {e}")),
        value => Ok(value),
    }
}
fn completed_poll_result(poll: Value) -> Option<Result<Value, Value>> {
    if poll.get("done").and_then(Value::as_bool) == Some(true) {
        return Some(Ok(poll.get("result").cloned().unwrap_or_else(
            || json!({"ok": false, "error": "poll completed without a result"}),
        )));
    }
    (poll.get("ok").and_then(Value::as_bool) == Some(false)).then_some(Err(poll))
}
pub fn hard_reload(app: &AppHandle, label: String) -> Result<(), String> {
    engine::hard_reload(app, label)
}
pub fn navigate_action(app: &AppHandle, label: String, action: &str) -> Result<(), String> {
    engine::navigate_action(app, label, action)
}
pub fn clear_cookies(app: &AppHandle, label: String) -> Result<SideBrowserClearCookies, String> {
    engine::clear_cookies(app, label)
}
pub fn screenshot(
    app: &AppHandle,
    label: String,
    reference: Option<String>,
    selector: Option<String>,
    max_size: Option<u32>,
) -> Result<SideBrowserScreenshot, String> {
    engine::screenshot(app, label, reference, selector, max_size)
}
pub(crate) fn save_screenshot(
    bytes: Vec<u8>,
    width: u32,
    height: u32,
    source: &str,
) -> Result<SideBrowserScreenshot, String> {
    let directory = crate::paths::app_data_root()
        .join("cache")
        .join("side-browser-screenshots");
    std::fs::create_dir_all(&directory)
        .map_err(|_| "could not prepare screenshot storage".to_string())?;
    let path = directory.join(format!("{}.png", uuid::Uuid::new_v4()));
    std::fs::write(&path, &bytes).map_err(|_| "could not save browser screenshot".to_string())?;
    let data_url = (bytes.len() <= 750_000).then(|| {
        format!(
            "data:image/png;base64,{}",
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes)
        )
    });
    Ok(SideBrowserScreenshot {
        path: path.to_string_lossy().into_owned(),
        data_url,
        width,
        height,
        source: source.into(),
    })
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RebuildPayload {
    label: String,
}
fn create_epoch(label: &str) -> u64 {
    CREATE_EPOCH.lock().get(label).copied().unwrap_or(0)
}
/// 新建一个 child webview / CEF 标签时推进计数（复用路径不推进）。
pub(crate) fn bump_create_epoch(label: &str) {
    *CREATE_EPOCH.lock().entry(label.to_string()).or_insert(0) += 1;
}
/// 某个 side-browser 标签现在是否存在（引擎无关）。
pub(crate) fn tab_exists(app: &AppHandle, label: &str) -> bool {
    engine::has_tab(app, label)
}
/// Ask the frontend to recreate one tab's child WebView, then wait for it.
///
/// A registration's document-start code is baked into a WebView's
/// initialization script when that WebView is built, so an already-open tab
/// only picks up a new registration after its WebView is rebuilt. Geometry and
/// visibility belong to the frontend, so it performs the close + create; this
/// only emits the request and waits for the fresh WebView. Nothing happens
/// unless the Agent explicitly asks — registering never touches an open tab,
/// and the tab keeps its URL.
pub fn request_rebuild(app: &AppHandle, label: String) -> Result<String, String> {
    validate_side_label(&label)?;
    let url = current_url(app, label.clone())?;
    // Google 登录页在 wry 引擎里要交给外部窗口，重建前先让用户登完。
    #[cfg(not(target_os = "macos"))]
    {
        let parsed = validate_url(&url)?;
        if should_open_google_auth_externally(&parsed) {
            return Err("this tab is on a Google sign-in URL; rebuild it after signing in".into());
        }
    }
    let before = create_epoch(&label);
    app.emit(
        REBUILD_EVENT,
        RebuildPayload {
            label: label.clone(),
        },
    )
    .map_err(|_| "could not ask the browser tab to rebuild".to_string())?;
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        if create_epoch(&label) > before && tab_exists(app, &label) {
            return Ok(url);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("the browser tab did not rebuild within 8 seconds".into())
}
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentOpenPayload {
    request_id: String,
    url: String,
    new_tab: bool,
}
pub fn agent_open(app: &AppHandle, url: String, new_tab: bool) -> Result<String, String> {
    let url = validate_url(&url)?;
    let request_id = uuid::Uuid::new_v4().to_string();
    let before = list(app)?
        .into_iter()
        .map(|info| info.label)
        .collect::<std::collections::HashSet<_>>();
    app.emit(
        "side-browser://agent-open",
        AgentOpenPayload {
            request_id,
            url: url.to_string(),
            new_tab,
        },
    )
    .map_err(|_| "could not request a side-browser tab".to_string())?;
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        for info in list(app)? {
            if !info.label.starts_with(LABEL_PREFIX) {
                continue;
            }
            let matches_url = info
                .url
                .as_deref()
                .is_some_and(|current| current == url.as_str());
            if !before.contains(&info.label) || matches_url {
                return Ok(info.label);
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("The side-browser tab did not appear within 8 seconds.".into())
}
pub fn report_active(label: &str) {
    if validate_side_label(label).is_ok() {
        *ACTIVE_LABEL.lock() = Some(label.to_string());
    } else {
        tracing::warn!("ignored invalid active side-browser label");
    }
}
// 由 loopback 路由读取当前活动标签。
#[allow(dead_code)]
pub fn active_label() -> Option<String> {
    ACTIVE_LABEL.lock().clone()
}
/// 页面快照脚本（title / href / readyState / 正文前 8000 字符），两个引擎共用。
pub(crate) const SNAPSHOT_SCRIPT: &str = r#"(function(){
  try {
    return JSON.stringify({
      title: document.title || '',
      href: location.href || '',
      readyState: document.readyState || '',
      text: (document.body && document.body.innerText || '').slice(0, 8000)
    });
  } catch (e) {
    return JSON.stringify({ error: String(e) });
  }
})()"#;
/// Convenience: page snapshot for automation (title + href + body text sample).
pub fn snapshot(app: &AppHandle, label: String) -> Result<String, String> {
    engine::snapshot(app, label)
}

/// 系统下载目录（仅非 macOS wry 引擎与 `sbdl` 桥使用）。
/// macOS CEF 走原生「存储为」保存框，绝不后台写 `~/Downloads`（TCC 保护）。
#[cfg(not(target_os = "macos"))]
pub(crate) fn system_downloads_dir() -> PathBuf {
    if let Some(dirs) = directories::UserDirs::new() {
        if let Some(dl) = dirs.download_dir() {
            return dl.to_path_buf();
        }
    }
    crate::process_util::user_home().join("Downloads")
}

#[cfg(not(target_os = "macos"))]
static SAVE_SEQ: AtomicU64 = AtomicU64::new(1);

/// 下载文件名清洗：只取 basename（下载桥会收到带路径的 Content-Disposition），再去掉
/// 路径分隔符与控制字符。
#[cfg(not(target_os = "macos"))]
pub(crate) fn sanitize_filename(raw: &str) -> String {
    let trimmed = raw.trim();
    let base = if trimmed.is_empty() {
        "download.bin"
    } else {
        trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed)
    };
    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.');
    if cleaned.is_empty() {
        "download.bin".into()
    } else {
        cleaned.chars().take(200).collect()
    }
}

/// 目标目录里不重名的落盘路径：`name.ext` → `name (1).ext` → … → `name-<seq>.ext`。
#[cfg(not(target_os = "macos"))]
pub(crate) fn unique_download_path(dir: &Path, suggested: &str) -> PathBuf {
    let name = sanitize_filename(suggested);
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e))
            if !s.is_empty() && e.len() <= 12 && e.chars().all(|c| c.is_ascii_alphanumeric()) =>
        {
            (s.to_string(), format!(".{e}"))
        }
        _ => (name.clone(), String::new()),
    };
    let mut candidate = dir.join(format!("{stem}{ext}"));
    if !candidate.exists() {
        return candidate;
    }
    for n in 1..10_000 {
        candidate = dir.join(format!("{stem} ({n}){ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    let seq = SAVE_SEQ.fetch_add(1, Ordering::Relaxed);
    dir.join(format!("{stem}-{seq}{ext}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn label_rules() {
        assert!(validate_label("resource-browser-tab1").is_ok());
        assert!(validate_label("../x").is_err());
        assert!(validate_side_label("resource-browser-x").is_ok());
        assert!(validate_side_label("other").is_err());
    }

    #[test]
    fn url_scheme_rules() {
        assert!(validate_url("https://example.com").is_ok());
        assert!(validate_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn active_label_state_round_trips() {
        *ACTIVE_LABEL.lock() = None;
        assert_eq!(active_label(), None);
        report_active("resource-browser-tab-a");
        assert_eq!(active_label().as_deref(), Some("resource-browser-tab-a"));
    }

    #[test]
    fn agent_open_rejects_empty_url() {
        assert!(validate_url("  ").is_err());
    }

    #[test]
    fn pending_poll_returns_operation_result_without_poll_envelope() {
        let result = json!({"ok": true, "value": 7});
        let completed = completed_poll_result(json!({"done": true, "result": result.clone()}));
        assert_eq!(completed, Some(Ok(result)));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn sanitize_and_unique() {
        assert_eq!(sanitize_filename("a/b.mp4"), "b.mp4");
        assert_eq!(sanitize_filename("  "), "download.bin");
        let dir = std::env::temp_dir().join(format!("grok-sbdl-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let first = unique_download_path(&dir, "c.mp4");
        std::fs::write(&first, b"1").expect("seed file");
        let second = unique_download_path(&dir, "c.mp4");
        assert_ne!(first, second);
        assert_eq!(second.file_name().unwrap().to_str().unwrap(), "c (1).mp4");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
