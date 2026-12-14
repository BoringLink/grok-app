//! wry 侧浏览器引擎（Windows / Linux）：Tauri 子 WebView（WebView2 / webkit2gtk）。
//!
//! macOS 不编译本模块——那里只有 CEF 引擎（`side_browser_cef`）。宿主命令面在
//! `side_browser_host`，两个引擎的入口函数签名一一对应。
//!
//! ## 下载
//!
//! wry 的 `on_download` 回调必须立刻给出目标路径，在回调里弹保存框经常静默失败，所以先落
//! staging，`Finished` 之后再决定去向：用户手动保存 / Agent 的保存动作弹保存框，其余按浏览器
//! 自然行为落进系统下载目录（门槛见下方「原生下载门槛」）。
//!
//! ## 弹窗
//!
//! 一律 `Deny`，改为请前端新开一个标签并切过去（见 `request_popup_tab`）。
//!
//! ## Google 登录（#1154）
//!
//! 见 [`crate::side_browser_google_auth`]——共享 cookie 的顶层登录窗口，子 WebView 永不加载
//! Google 登录文档（WebView2 会硬冻结）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use crate::side_browser_google_auth::{
    handoff_google_auth_externally, should_open_google_auth_externally,
    side_browser_data_directory, SIDE_BROWSER_DATA_STORE,
};
use crate::side_browser_host::{
    bump_create_epoch, call_with_eval, emit_download_payload, emit_page_load, emit_popup,
    parse_runtime_json, save_screenshot, system_downloads_dir, unique_download_path,
    validate_label, validate_side_label, validate_url, SideBrowserClearCookies,
    SideBrowserDownloadPayload, SideBrowserInfo, SideBrowserPopupPayload, SideBrowserScreenshot,
    LABEL_PREFIX, SNAPSHOT_SCRIPT,
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Manager, WebviewUrl};
use tauri::{LogicalPosition, LogicalSize, Url};

/// url → staging path chosen in `Requested`（平台 finish 事件可能不带 path）。
static PENDING_DOWNLOADS: LazyLock<Mutex<HashMap<String, PendingDownload>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static DOWNLOAD_SEQ: AtomicU64 = AtomicU64::new(1);
struct PendingDownload {
    label: String,
    staging: PathBuf,
    suggested: String,
    tier: DownloadTier,
}
// ── 原生下载门槛 ────────────────────────────────────────────────────────────
//
// 注册 `on_download` 就等于打开「响应 MIME 不可显示的导航 → 下载」这条转换（wry 在
// `canShowMIMEType()` 为 false 时直接回 `WKNavigationResponsePolicy::Download`）。宿主
// 过去对每个下载无条件弹保存框，于是宿主自己挂的框架 DevTools iframe、地址栏打开的
// 附件、页面自动触发的下载都会弹框。现在只有「用户手动保存 / Agent 的保存动作」弹保存
// 框，其余按浏览器自然行为落进系统下载目录，不打断用户：
//
// 1. 页面在真实用户手势下声明的导航目标（下载 polyfill 上报）；
// 2. 该 WebView 最近有过真实用户手势（页面 trusted 事件，或 Agent 的 `act`）——
//    按钮里 `location.href = …` 这类取不到 URL 的跳转只能靠手势窗口判断；
// 3. 用户（或 Agent 替用户）点开的弹窗在新标签里打开时，把那次手势带过去。
//
// 宿主自己发起的导航（地址栏 / Agent `open` / `navigate` / `reload`）**不是**保存意图：
// 它打开附件时按浏览器自然行为落盘，不弹框。宿主自己的请求（下载桥、挂载的 DevTools
// UI）一律取消。
const DOWNLOAD_INTENT_TTL: Duration = Duration::from_secs(20);
const DOWNLOAD_GESTURE_WINDOW: Duration = Duration::from_secs(10);
const MAX_DOWNLOAD_INTENTS_PER_LABEL: usize = 32;
const MAX_DOWNLOAD_INTENT_URL_CHARS: usize = 8_192;
/// 一次原生下载怎么处理（进日志与 `PendingDownload`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DownloadTier {
    /// 用户手动保存 / Agent 的保存动作：弹保存框问位置。
    Dialog,
    /// 没有明确保存意图：遵循浏览器自然行为，不弹框，落到系统下载目录。
    Browser,
}
struct DownloadIntent {
    url: Url,
    at: Instant,
}
static DOWNLOAD_INTENTS: LazyLock<Mutex<HashMap<String, Vec<DownloadIntent>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static LAST_USER_GESTURE: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
// 用户（或 Agent 替用户）点开的弹窗目标：新标签创建时把那次手势带过去。
const POPUP_NAVIGATION_TTL: Duration = Duration::from_secs(30);
const MAX_PENDING_POPUP_NAVIGATIONS: usize = 16;
static PENDING_POPUP_NAVIGATIONS: LazyLock<Mutex<Vec<(Url, Instant)>>> =
    LazyLock::new(|| Mutex::new(Vec::new()));
/// Declare that `url` may turn into a download (page gesture / popup inheritance).
pub fn note_download_intent(label: &str, url: &str) {
    let label = label.trim();
    if label.is_empty() || url.len() > MAX_DOWNLOAD_INTENT_URL_CHARS {
        return;
    }
    let Ok(parsed) = Url::parse(url.trim()) else {
        return;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return;
    }
    let now = Instant::now();
    let mut intents = DOWNLOAD_INTENTS.lock();
    let entry = intents.entry(label.to_string()).or_default();
    entry.retain(|intent| now.duration_since(intent.at) < DOWNLOAD_INTENT_TTL);
    entry.retain(|intent| intent.url != parsed);
    if entry.len() >= MAX_DOWNLOAD_INTENTS_PER_LABEL {
        entry.remove(0);
    }
    entry.push(DownloadIntent {
        url: parsed,
        at: now,
    });
}
/// Record that something acted on this WebView on the user's behalf (trusted page
/// gesture, or an Agent `act` / `eval`).
pub fn note_user_gesture(label: &str) {
    let label = label.trim();
    if label.is_empty() {
        return;
    }
    LAST_USER_GESTURE
        .lock()
        .insert(label.to_string(), Instant::now());
}
/// 该 WebView 最近有没有真实的保存意图（页面 trusted 手势，或 Agent 的 `act`）。
///
/// 下载桥（blob / http 路径）用它挡住页面自己伪造的标题信号与协议 beacon：没有保存
/// 意图就不弹保存框、不落盘。
pub fn has_explicit_save_intent(label: &str) -> bool {
    has_recent_gesture(label, Instant::now())
}
/// Decide how a native download is handled. `Err(reason)` cancels it outright.
fn download_tier(label: &str, url: &Url) -> Result<DownloadTier, &'static str> {
    download_tier_at(label, url, Instant::now())
}
fn download_tier_at(label: &str, url: &Url, now: Instant) -> Result<DownloadTier, &'static str> {
    if is_own_runtime_url(url) {
        return Err("own runtime / devtools ui url");
    }
    if take_declared_intent(label, url, now) {
        return Ok(DownloadTier::Dialog);
    }
    if has_recent_gesture(label, now) {
        return Ok(DownloadTier::Dialog);
    }
    Ok(DownloadTier::Browser)
}
fn take_declared_intent(label: &str, url: &Url, now: Instant) -> bool {
    let mut intents = DOWNLOAD_INTENTS.lock();
    let Some(entry) = intents.get_mut(label) else {
        return false;
    };
    entry.retain(|intent| now.duration_since(intent.at) < DOWNLOAD_INTENT_TTL);
    // 命中即消费：一次声明只放行一次下载，TTL 内的后续导航不会跟着弹框。
    let Some(index) = entry
        .iter()
        .position(|intent| same_navigation(&intent.url, url))
    else {
        return false;
    };
    entry.remove(index);
    true
}
fn has_recent_gesture(label: &str, now: Instant) -> bool {
    LAST_USER_GESTURE
        .lock()
        .get(label)
        .is_some_and(|at| now.duration_since(*at) < DOWNLOAD_GESTURE_WINDOW)
}
fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port() == b.port()
}
/// 同一导航目标：源 + 路径 + 查询一致（fragment 不参与）。
fn same_navigation(a: &Url, b: &Url) -> bool {
    same_origin(a, b) && a.path() == b.path() && a.query() == b.query()
}
/// 宿主自己的请求：下载桥协议，以及注册表里由宿主挂载的框架 DevTools UI。
fn is_own_runtime_url(url: &Url) -> bool {
    if url.scheme() == "sbdl" {
        return true;
    }
    if url
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("sbdl.localhost"))
    {
        return true;
    }
    crate::side_browser_devtools::ui_urls()
        .iter()
        .any(|ui| matches_ui_url(url, ui))
}
/// 宿主挂载的 DevTools UI 端点：同源同路径，或它自己目录下的子路径。
fn matches_ui_url(candidate: &Url, ui: &str) -> bool {
    let Ok(parsed) = Url::parse(ui) else {
        return false;
    };
    if !same_origin(candidate, &parsed) {
        return false;
    }
    let ui_path = parsed.path();
    let path = candidate.path();
    if path == ui_path {
        return true;
    }
    ui_path.len() > 1 && ui_path.ends_with('/') && path.starts_with(ui_path)
}
pub(crate) fn get_side_webview<R: tauri::Runtime>(
    app: &AppHandle<R>,
    label: &str,
) -> Result<tauri::Webview<R>, String> {
    validate_label(label)?;
    app.get_webview(label)
        .ok_or_else(|| format!("side browser webview not found: {label}"))
}
/// Sanitize a suggested download file name for the save dialog.
fn sanitize_file_name(raw: &str) -> String {
    let trimmed = raw.trim();
    let base = if trimmed.is_empty() {
        "download"
    } else {
        trimmed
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
        "download".into()
    } else {
        cleaned.chars().take(200).collect()
    }
}
/// Prefer WK/WebView2 suggested path name; fall back to URL path segment.
fn suggested_download_name(destination: &Path, url: &str) -> String {
    if let Some(name) = destination
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return sanitize_file_name(name);
    }
    if let Ok(u) = Url::parse(url) {
        if let Some(seg) = u
            .path_segments()
            .and_then(|mut s| s.next_back())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return sanitize_file_name(seg);
        }
    }
    "download".into()
}
/// Staging dir for in-progress side-browser downloads (`{app_data}/cache/side-browser-downloads`).
fn side_browser_download_staging_dir() -> PathBuf {
    let dir = crate::paths::app_data_root()
        .join("cache")
        .join("side-browser-downloads");
    let _ = std::fs::create_dir_all(&dir);
    dir
}
/// Unique absolute staging path; wry requires an absolute destination.
fn staging_download_path(suggested: &str) -> PathBuf {
    let seq = DOWNLOAD_SEQ.fetch_add(1, Ordering::Relaxed);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    // Keep original basename for the eventual save dialog; prefix for uniqueness.
    let name = format!("{stamp}-{seq}-{suggested}");
    side_browser_download_staging_dir().join(name)
}
/// Parent save dialog to the hosting window so it paints above child webviews.
fn save_dialog_for_webview(webview: &tauri::Webview, suggested: &str) -> Option<PathBuf> {
    let mut dlg = rfd::FileDialog::new()
        .set_title("Save file / 保存文件")
        .set_file_name(suggested);
    // Parent when possible — sheet/modal above the side-browser child view.
    let win = webview.window();
    dlg = dlg.set_parent(&win);
    dlg.save_file()
}
/// Move/copy staging file to user path; remove staging on success.
fn finalize_download_to(staging: &Path, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match std::fs::rename(staging, dest) {
        Ok(()) => Ok(()),
        Err(_) => {
            std::fs::copy(staging, dest).map_err(|e| format!("copy download: {e}"))?;
            let _ = std::fs::remove_file(staging);
            Ok(())
        }
    }
}
fn take_pending(url: &str) -> Option<PendingDownload> {
    PENDING_DOWNLOADS.lock().remove(url)
}
/// 弹窗（`target="_blank"` / `window.open`）有没有可以在容器里展示的目标。
fn popup_is_navigable(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}
/// 记住「用户刚点开了一个指向 `url` 的弹窗」，新标签创建时消费。
fn note_popup_navigation(url: &Url) {
    let now = Instant::now();
    let mut pending = PENDING_POPUP_NAVIGATIONS.lock();
    pending.retain(|(_, at)| now.duration_since(*at) < POPUP_NAVIGATION_TTL);
    pending.retain(|(pending_url, _)| pending_url != url);
    if pending.len() >= MAX_PENDING_POPUP_NAVIGATIONS {
        pending.remove(0);
    }
    pending.push((url.clone(), now));
}
/// 新标签是不是用户（或 Agent 替用户）点开的弹窗：命中即消费。
fn take_popup_navigation(url: &Url) -> bool {
    let now = Instant::now();
    let mut pending = PENDING_POPUP_NAVIGATIONS.lock();
    pending.retain(|(_, at)| now.duration_since(*at) < POPUP_NAVIGATION_TTL);
    let Some(index) = pending
        .iter()
        .position(|(pending_url, _)| same_navigation(pending_url, url))
    else {
        return false;
    };
    pending.remove(index);
    true
}
/// 弹窗一律 `Deny`（wry 自己开的窗口会盖住整个应用并 abort，见下），改为请前端
/// **新开一个浏览器标签并切过去**——浏览器里点 `target="_blank"` 就是这个行为。
///
/// wry 在 `NewWindowResponse::Allow` 时自己新建一个普通平台 WebView（没有 wry 的 ivar），
/// 放进一个与宿主窗口等大的原生窗口：页面直接盖住整个应用 UI；它还继承了我们的 `sbdl`
/// 自定义协议处理器，页面里任何 `sbdl://` 请求都会在 `url_scheme_handler::start_task` 里访问
/// 未初始化 ivar，主线程 panic 之后 abort 整个应用（2026-12-11 17:12 实测崩溃）。
///
/// 没有近期用户手势的弹窗按浏览器默认拦截，不开标签（否则广告页会刷标签）。
fn request_popup_tab(app: &AppHandle, label: &str, url: &Url) {
    if !popup_is_navigable(url) {
        // about:blank / javascript: / data: 弹窗没有可展示的目标。
        tracing::info!(
            target: "side_browser",
            %label,
            url = %url,
            "popup denied (no displayable target)"
        );
        return;
    }
    if !has_recent_gesture(label, Instant::now()) {
        tracing::info!(
            target: "side_browser",
            %label,
            url = %url,
            "popup blocked (no recent user gesture)"
        );
        return;
    }
    note_popup_navigation(url);
    emit_popup(
        app,
        SideBrowserPopupPayload {
            url: url.to_string(),
            source_label: label.to_string(),
            label: None,
        },
    );
}
/// 没有保存意图的下载：按浏览器自然行为落进系统下载目录，不弹保存框。
fn save_to_downloads_folder(staging: &Path, suggested: &str) -> Result<PathBuf, String> {
    let dir = system_downloads_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("downloads dir: {e}"))?;
    let dest = unique_download_path(&dir, suggested);
    finalize_download_to(staging, &dest)?;
    Ok(dest)
}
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
    validate_side_label(&label)?;
    let mut url = url;
    let mut parsed = validate_url(&url)?;
    // 用户（或 Agent 替用户）点开的弹窗在新标签里打开：那次手势带过来，它自己变成下载时
    // 仍然算用户手动保存。地址栏 / Agent 直接打开的 URL 不是保存意图。
    if take_popup_navigation(&parsed) {
        note_user_gesture(&label);
        note_download_intent(&label, &url);
    }
    // Address-bar / deep-link into Google auth: hand off before the child
    // WebView2 ever loads the freeze-prone document.
    if should_open_google_auth_externally(&parsed) {
        handoff_google_auth_externally(app, &label, &parsed);
        url = "about:blank".into();
        parsed = validate_url(&url)?;
    }
    let win_label = window_label.trim();
    if win_label.is_empty() {
        return Err("window_label empty".into());
    }

    let width = width.max(40.0);
    let height = height.max(40.0);

    let window = app
        .get_window(win_label)
        .ok_or_else(|| format!("window not found: {win_label}"))?;

    // A quick React remount (including development StrictMode) can ask for the
    // same label while its native WebView is still alive. Reuse it instead of
    // synchronously destroying and recreating a WebView2 controller. On
    // Windows, close -> add_child overlap can re-enter controller teardown and
    // leave the create command waiting forever.
    if let Some(existing) = app.get_webview(&label) {
        tracing::info!(
            target: "side_browser",
            webview_label = %label,
            window = %win_label,
            url = %url,
            "reusing existing side browser webview"
        );
        existing
            .set_position(LogicalPosition::new(x, y))
            .map_err(|e| format!("reuse side browser position: {e}"))?;
        existing
            .set_size(LogicalSize::new(width, height))
            .map_err(|e| format!("reuse side browser size: {e}"))?;
        let should_navigate = existing
            .url()
            .map(|current| current != parsed)
            .unwrap_or(true);
        if should_navigate {
            if handoff_google_auth_externally(app, &label, &parsed) {
                return Ok(());
            }
            emit_page_load(app, "started", &label, &url);
            existing
                .navigate(parsed)
                .map_err(|e| format!("reuse side browser navigate: {e}"))?;
        }
        tracing::info!(
            target: "side_browser",
            webview_label = %label,
            "existing side browser webview ready"
        );
        return Ok(());
    }

    let webview_label = label.clone();
    // Polyfill blob:/data: `<a download>`（ChatCut 等）——平台 WebView 不为它触发 on_download。
    // Bridge: FileReader in-page → document.title signal → host eval pull → Downloads.
    let polyfill = crate::side_browser_blob::blob_download_polyfill(&label);
    // 运行时、polyfill、每条 Agent 注册各自成为一段初始化脚本：初始化脚本对该
    // WebView 的**每个**文档生效，所以每段注册代码自带 `location.origin` 守卫，只碰
    // 它声明的源。分开注入是为了隔离——一条注册源码解析失败只影响它自己，不会把
    // 页面内运行时（snapshot / eval / 面板）一起带走。
    let mut initialization_scripts = vec![
        include_str!("../../scripts/side-browser-runtime.js").to_string(),
        polyfill.clone(),
    ];
    initialization_scripts.extend(crate::side_browser_devtools::initialization_scripts(
        &parsed,
    ));
    let polyfill_reload = polyfill.clone();
    let title_label = label.clone();
    let page_load_label = label.clone();
    let nav_label = label.clone();
    let nav_app = app.clone();
    let new_win_label = label.clone();
    let new_win_app = app.clone();
    // Do not steal keyboard focus from the main chat/composer on create —
    // users click the page when they want to type there.
    // First document load starts immediately after create.
    emit_page_load(app, "started", &label, &url);
    let profile_dir = side_browser_data_directory();
    std::fs::create_dir_all(&profile_dir).map_err(|e| format!("side browser profile dir: {e}"))?;
    let mut builder = WebviewBuilder::new(label.clone(), WebviewUrl::External(parsed))
        .accept_first_mouse(true)
        .focused(false)
        // Shared with the Google auth top-level window so OAuth cookies return.
        .data_directory(profile_dir)
        .data_store_identifier(SIDE_BROWSER_DATA_STORE);
    for script in initialization_scripts {
        builder = builder.initialization_script(script);
    }
    let builder = builder
        // Google Sign-In inside child WebView2 hard-freezes Windows (#1154).
        // Open a shared-cookie top-level window instead; cancel in-child load.
        .on_navigation(move |url| !handoff_google_auth_externally(&nav_app, &nav_label, url))
        // 弹窗一律拒绝，改为请前端新开一个浏览器标签并切过去（见 `request_popup_tab`）。
        .on_new_window(move |url, _features| {
            if !handoff_google_auth_externally(&new_win_app, &new_win_label, &url) {
                request_popup_tab(&new_win_app, &new_win_label, &url);
            }
            NewWindowResponse::Deny
        })
        // Drive UI loading bar + re-assert download polyfill after navigations.
        // Polyfill early-returns if already installed — cheap.
        .on_page_load(move |webview, payload| {
            let url = payload.url().to_string();
            let label = {
                let live = webview.label().to_string();
                if live.is_empty() {
                    page_load_label.clone()
                } else {
                    live
                }
            };
            match payload.event() {
                PageLoadEvent::Started => {
                    emit_page_load(webview.app_handle(), "started", &label, &url);
                }
                PageLoadEvent::Finished => {
                    emit_page_load(webview.app_handle(), "finished", &label, &url);
                    let _ = webview.eval(polyfill_reload.clone());
                }
            }
        })
        .on_document_title_changed(move |webview, title| {
            if crate::side_browser_blob::is_download_signal_title(&title) {
                let label = webview.label().to_string();
                // Prefer live label; fall back to create-time label.
                let label = if label.is_empty() {
                    title_label.clone()
                } else {
                    label
                };
                crate::side_browser_blob::handle_title_signal(webview.app_handle(), &label, &title);
            }
        })
        .on_download(move |webview, event| {
            let label = webview.label().to_string();
            match event {
                DownloadEvent::Requested { url, destination } => {
                    let url_s = url.to_string();
                    // 门槛先于一切副作用：宿主自己的请求直接取消，其余按保存意图分两档。
                    let tier = match download_tier(&label, &url) {
                        Ok(tier) => tier,
                        Err(reason) => {
                            tracing::info!(
                                target: "side_browser",
                                %label,
                                url = %url_s,
                                reason,
                                "native download cancelled by intent gate"
                            );
                            return false;
                        }
                    };
                    let suggested = suggested_download_name(destination, &url_s);
                    // Accept immediately into a unique staging path. Modal save dialogs inside
                    // this callback frequently fail (platform download decision + nested panel),
                    // which cancels the download with no UI.
                    let staging = staging_download_path(&suggested);
                    tracing::info!(
                        target: "side_browser",
                        %label,
                        url = %url_s,
                        %suggested,
                        tier = ?tier,
                        staging = %staging.display(),
                        "download requested → staging"
                    );

                    PENDING_DOWNLOADS.lock().insert(
                        url_s.clone(),
                        PendingDownload {
                            label: label.clone(),
                            staging: staging.clone(),
                            suggested: suggested.clone(),
                            tier,
                        },
                    );

                    crate::path_scope::grant_path(&staging);
                    *destination = staging;

                    emit_download_payload(
                        webview.app_handle(),
                        SideBrowserDownloadPayload {
                            phase: "requested".into(),
                            label,
                            url: url_s,
                            path: None,
                            success: None,
                            file_name: Some(suggested),
                        },
                    );
                    true
                }
                DownloadEvent::Finished { url, path, success } => {
                    let url_s = url.to_string();
                    // 没有通过门槛的下载永远不弹保存框：平台可能仍把字节落到临时路径，
                    // 直接清掉，不给用户任何提示。
                    let Some(pending) = take_pending(&url_s) else {
                        if let Some(path) = path {
                            let _ = std::fs::remove_file(path);
                        }
                        tracing::info!(
                            target: "side_browser",
                            %label,
                            url = %url_s,
                            success,
                            "download finished without gate approval — dropped"
                        );
                        return true;
                    };
                    // Prefer platform path; it may be absent on finish — use staging.
                    let staging = path
                        .map(|p| p.to_path_buf())
                        .or_else(|| Some(pending.staging.clone()));
                    let suggested = pending.suggested.clone();
                    let label = pending.label.clone();

                    if !success {
                        if let Some(ref s) = staging {
                            let _ = std::fs::remove_file(s);
                        }
                        tracing::info!(
                            target: "side_browser",
                            %label,
                            url = %url_s,
                            "download failed"
                        );
                        emit_download_payload(
                            webview.app_handle(),
                            SideBrowserDownloadPayload {
                                phase: "finished".into(),
                                label,
                                url: url_s,
                                path: None,
                                success: Some(false),
                                file_name: Some(suggested),
                            },
                        );
                        return true;
                    }

                    let Some(staging_path) = staging else {
                        tracing::warn!(
                            target: "side_browser",
                            %label,
                            url = %url_s,
                            "download finished without path"
                        );
                        emit_download_payload(
                            webview.app_handle(),
                            SideBrowserDownloadPayload {
                                phase: "finished".into(),
                                label,
                                url: url_s,
                                path: None,
                                success: Some(false),
                                file_name: Some(suggested),
                            },
                        );
                        return true;
                    };

                    if !staging_path.exists() {
                        tracing::warn!(
                            target: "side_browser",
                            %label,
                            url = %url_s,
                            path = %staging_path.display(),
                            "download staging missing"
                        );
                        emit_download_payload(
                            webview.app_handle(),
                            SideBrowserDownloadPayload {
                                phase: "finished".into(),
                                label,
                                url: url_s,
                                path: None,
                                success: Some(false),
                                file_name: Some(suggested),
                            },
                        );
                        return true;
                    }

                    // 没有保存意图的下载遵循浏览器自然行为：文件落进系统下载目录，不弹保存框。
                    if pending.tier == DownloadTier::Browser {
                        let app = webview.app_handle().clone();
                        match save_to_downloads_folder(&staging_path, &suggested) {
                            Ok(dest) => {
                                crate::path_scope::grant_path(&dest);
                                let file_name = dest
                                    .file_name()
                                    .and_then(|n| n.to_str())
                                    .map(|s| s.to_string())
                                    .or(Some(suggested));
                                let path_s = dest.display().to_string();
                                tracing::info!(
                                    target: "side_browser",
                                    %label,
                                    url = %url_s,
                                    path = %path_s,
                                    "download saved to downloads folder (no save dialog)"
                                );
                                emit_download_payload(
                                    &app,
                                    SideBrowserDownloadPayload {
                                        phase: "finished".into(),
                                        label,
                                        url: url_s,
                                        path: Some(path_s),
                                        success: Some(true),
                                        file_name,
                                    },
                                );
                            }
                            Err(e) => {
                                tracing::warn!(
                                    target: "side_browser",
                                    %label,
                                    url = %url_s,
                                    error = %e,
                                    "download could not be moved to the downloads folder"
                                );
                                let _ = std::fs::remove_file(&staging_path);
                                emit_download_payload(
                                    &app,
                                    SideBrowserDownloadPayload {
                                        phase: "finished".into(),
                                        label,
                                        url: url_s,
                                        path: None,
                                        success: Some(false),
                                        file_name: Some(suggested),
                                    },
                                );
                            }
                        }
                        return true;
                    }

                    // Save dialog after bytes land — not inside Requested.
                    let chosen = save_dialog_for_webview(&webview, &suggested);
                    let app = webview.app_handle().clone();
                    match chosen {
                        Some(dest) => match finalize_download_to(&staging_path, &dest) {
                            Ok(()) => {
                                crate::path_scope::grant_path(&dest);
                                let file_name = dest
                                    .file_name()
                                    .and_then(|n| n.to_str())
                                    .map(|s| s.to_string())
                                    .or(Some(suggested));
                                let path_s = dest.display().to_string();
                                tracing::info!(
                                    target: "side_browser",
                                    %label,
                                    url = %url_s,
                                    path = %path_s,
                                    "download saved"
                                );
                                emit_download_payload(
                                    &app,
                                    SideBrowserDownloadPayload {
                                        phase: "finished".into(),
                                        label,
                                        url: url_s,
                                        path: Some(path_s),
                                        success: Some(true),
                                        file_name,
                                    },
                                );
                            }
                            Err(e) => {
                                tracing::warn!(
                                    target: "side_browser",
                                    error = %e,
                                    "download finalize failed"
                                );
                                let _ = std::fs::remove_file(&staging_path);
                                emit_download_payload(
                                    &app,
                                    SideBrowserDownloadPayload {
                                        phase: "finished".into(),
                                        label,
                                        url: url_s,
                                        path: None,
                                        success: Some(false),
                                        file_name: Some(suggested),
                                    },
                                );
                            }
                        },
                        None => {
                            // User cancelled post-download save — drop staging.
                            let _ = std::fs::remove_file(&staging_path);
                            tracing::info!(
                                target: "side_browser",
                                %label,
                                url = %url_s,
                                "download save cancelled"
                            );
                            emit_download_payload(
                                &app,
                                SideBrowserDownloadPayload {
                                    phase: "cancelled".into(),
                                    label,
                                    url: url_s,
                                    path: None,
                                    success: Some(false),
                                    file_name: Some(suggested),
                                },
                            );
                        }
                    }
                    true
                }
                _ => true,
            }
        });

    tracing::info!(
        target: "side_browser",
        %webview_label,
        window = %win_label,
        url = %url,
        x,
        y,
        width,
        height,
        "creating side browser child webview"
    );

    window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(width, height),
        )
        .map_err(|e| format!("side browser create: {e}"))?;
    // 只有真正新建的子 WebView 才推进 epoch；复用路径不推进，
    // `request_rebuild` 靠它判断前端是否已经重建完成。
    bump_create_epoch(&webview_label);

    tracing::info!(
        target: "side_browser",
        %webview_label,
        window = %win_label,
        url = %url,
        "side browser webview created"
    );
    Ok(())
}
pub fn close(app: &AppHandle, label: String) -> Result<(), String> {
    validate_side_label(&label)?;
    if let Some(wv) = app.get_webview(&label) {
        wv.close().map_err(|e| format!("side browser close: {e}"))?;
    }
    Ok(())
}
pub fn list(app: &AppHandle) -> Result<Vec<SideBrowserInfo>, String> {
    let mut out = Vec::new();
    for w in app.webviews().values() {
        let label = w.label().to_string();
        if !label.starts_with(LABEL_PREFIX) {
            continue;
        }
        let url = w.url().ok().map(|u| u.to_string());
        out.push(SideBrowserInfo { label, url });
    }
    out.sort_by(|a, b| a.label.cmp(&b.label));
    Ok(out)
}
pub fn navigate(app: &AppHandle, label: String, url: String) -> Result<(), String> {
    let parsed = validate_url(&url)?;
    // 地址栏 / Agent 打开 URL 不是保存意图：它自己变成下载时按浏览器自然行为落盘。
    if handoff_google_auth_externally(app, &label, &parsed) {
        return Ok(());
    }
    let wv = get_side_webview(app, &label)?;
    // Optimistic start so the UI can paint a progress bar before WK/WebView2
    // fires PageLoadEvent::Started (can lag on slow DNS / first byte).
    emit_page_load(app, "started", &label, &url);
    wv.navigate(parsed).map_err(|e| format!("navigate: {e}"))
}
pub fn reload(app: &AppHandle, label: String) -> Result<(), String> {
    let wv = get_side_webview(app, &label)?;
    let url = wv.url().ok().map(|u| u.to_string()).unwrap_or_default();
    emit_page_load(app, "started", &label, &url);
    wv.reload().map_err(|e| format!("reload: {e}"))
}
pub fn current_url(app: &AppHandle, label: String) -> Result<String, String> {
    let wv = get_side_webview(app, &label)?;
    wv.url()
        .map(|u| u.to_string())
        .map_err(|e| format!("url: {e}"))
}
pub fn eval(
    app: &AppHandle,
    label: String,
    script: String,
    timeout: Duration,
) -> Result<String, String> {
    validate_label(&label)?;
    if script.trim().is_empty() {
        return Err("script empty".into());
    }
    if script.len() > 512_000 {
        return Err("script too large".into());
    }
    let wv = get_side_webview(app, &label)?;
    let (tx, rx) = mpsc::channel::<String>();
    wv.eval_with_callback(script, move |result| {
        let _ = tx.send(result);
    })
    .map_err(|e| format!("eval: {e}"))?;
    rx.recv_timeout(timeout)
        .map_err(|_| "eval timeout".to_string())
}
pub fn hard_reload(app: &AppHandle, label: String) -> Result<(), String> {
    validate_side_label(&label)?;
    get_side_webview(app, &label)?;
    // WebView2 / webkit2gtk 没有「忽略缓存重载」的原语，只能走标准 reload。
    tracing::debug!(webview_label = %label, "ignore-cache reload unavailable on this platform; using standard reload");
    reload(app, label)
}
pub fn navigate_action(app: &AppHandle, label: String, action: &str) -> Result<(), String> {
    validate_navigate_action(action)?;
    match action {
        "reload" => reload(app, label),
        "hard_reload" => hard_reload(app, label),
        "back" | "forward" => {
            let direction = if action == "back" { "back" } else { "forward" };
            let script = format!("(function(){{try{{history.{direction}();return JSON.stringify({{ok:true}})}}catch(e){{return JSON.stringify({{ok:false,error:String(e)}})}}}})()");
            let result = eval(app, label, script, Duration::from_secs(15))?;
            let parsed = parse_runtime_json(&result)?;
            if parsed.get("ok").and_then(Value::as_bool) == Some(false) {
                return Err(parsed
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("history navigation failed")
                    .to_string());
            }
            Ok(())
        }
        _ => unreachable!("navigate action validated"),
    }
}
fn validate_navigate_action(action: &str) -> Result<(), String> {
    match action {
        "reload" | "hard_reload" | "back" | "forward" => Ok(()),
        _ => Err("action must be reload, hard_reload, back, or forward".into()),
    }
}
fn cookie_clear_result(
    platform: &str,
    cleared: bool,
    note: Option<&'static str>,
) -> SideBrowserClearCookies {
    let (scope, default_note) = match platform {
        "windows" => ("cookies", None),
        "linux" => (
            "all",
            Some("This WebView API clears all browsing data; cookies, cache, and site storage were removed."),
        ),
        _ => ("cookies", Some("Cookie clearing is unavailable on this platform.")),
    };
    SideBrowserClearCookies {
        cleared,
        scope: scope.into(),
        note: note.or(default_note).map(str::to_string),
    }
}
pub fn clear_cookies(app: &AppHandle, label: String) -> Result<SideBrowserClearCookies, String> {
    validate_side_label(&label)?;
    let Ok(webview) = get_side_webview(app, &label) else {
        return Ok(SideBrowserClearCookies {
            cleared: false,
            scope: "cookies".into(),
            note: Some("No side-browser webview is available to clear cookies from.".into()),
        });
    };
    #[cfg(target_os = "linux")]
    {
        match webview.clear_all_browsing_data() {
            Ok(()) => Ok(cookie_clear_result("linux", true, None)),
            Err(_) => Ok(cookie_clear_result(
                "linux",
                false,
                Some("The WebView could not clear browsing data; no data was removed."),
            )),
        }
    }
    #[cfg(windows)]
    {
        let _ = webview;
        Ok(cookie_clear_result(
            "windows",
            false,
            Some("Cookie-only clearing is unavailable through this WebView2 interface; no browsing data was cleared."),
        ))
    }
}
pub fn screenshot(
    app: &AppHandle,
    label: String,
    reference: Option<String>,
    selector: Option<String>,
    max_size: Option<u32>,
) -> Result<SideBrowserScreenshot, String> {
    validate_side_label(&label)?;
    let params = json!({"ref": reference, "selector": selector, "maxSize": max_size});
    let result = call(app, label, "screenshot".into(), Some(params.to_string()))?;
    let value = parse_runtime_json(&result)?;
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return Err(value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("runtime screenshot failed")
            .to_string());
    }
    let data_url = value
        .get("dataUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| "runtime screenshot did not return dataUrl".to_string())?;
    let encoded = data_url
        .strip_prefix("data:image/png;base64,")
        .ok_or_else(|| "runtime screenshot was not a PNG data URL".to_string())?;
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded)
        .map_err(|_| "runtime screenshot contained invalid PNG data".to_string())?;
    save_screenshot(
        bytes,
        value
            .get("width")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(u32::MAX as u64) as u32,
        value
            .get("height")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(u32::MAX as u64) as u32,
        "element",
    )
}

/// 摆位：转发给 child webview。
pub fn set_bounds(
    app: &AppHandle,
    label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let wv = get_side_webview(app, &label)?;
    wv.set_position(LogicalPosition::new(x, y))
        .map_err(|e| format!("side browser position: {e}"))?;
    wv.set_size(LogicalSize::new(width, height))
        .map_err(|e| format!("side browser size: {e}"))?;
    Ok(())
}

/// 显隐：转发给 child webview。
pub fn set_visible(app: &AppHandle, label: String, visible: bool) -> Result<(), String> {
    let wv = get_side_webview(app, &label)?;
    if visible {
        wv.show().map_err(|e| format!("side browser show: {e}"))
    } else {
        wv.hide().map_err(|e| format!("side browser hide: {e}"))
    }
}

/// 原生 DevTools 只有 CEF 引擎有；wry 引擎用页面内面板。
pub fn open_devtools(_app: &AppHandle, _label: String) -> Result<(), String> {
    Err("native DevTools is only available on the macOS CEF engine".into())
}

pub fn close_devtools(_app: &AppHandle, _label: String) -> Result<(), String> {
    Err("native DevTools is only available on the macOS CEF engine".into())
}

/// wry 引擎没有原生 DevTools，状态由页面内面板自己管。
pub fn devtools_open(_app: &AppHandle, _label: String) -> Result<bool, String> {
    Ok(false)
}

pub fn has_tab(app: &AppHandle, label: &str) -> bool {
    app.get_webview(label).is_some()
}

/// 页面快照（title / href / readyState / 正文前 8000 字符）。
pub fn snapshot(app: &AppHandle, label: String) -> Result<String, String> {
    eval(
        app,
        label,
        SNAPSHOT_SCRIPT.to_string(),
        Duration::from_secs(15),
    )
}

/// 页面内运行时调用。
pub fn call(
    app: &AppHandle,
    label: String,
    method: String,
    params: Option<String>,
) -> Result<String, String> {
    validate_side_label(&label)?;
    // Agent 的 `act` 是替用户动手（点击 / 提交 / 按键）：它触发的下载算 Agent 的保存动作，
    // 弹保存框。`eval` 是任意脚本，不等于手动保存——它之后的下载按浏览器自然行为落盘。
    // `devtools` 的 mount 是宿主自己挂元素，也不算手势。
    let is_agent_action = method.trim() == "act";
    if is_agent_action {
        note_user_gesture(&label);
    }
    // 页面内下载 polyfill 只认真实 trusted 事件，所以 Agent 的 `act` 要在页面里留一个
    // 时间戳，否则 Agent 点 `<a download>` / blob 链接不再走下载桥。
    let agent_marker = if is_agent_action {
        "try{window.__grokSbdlAgentAt=Date.now();}catch(e){}"
    } else {
        ""
    };
    let eval_fn = |script: String, timeout: Duration| eval(app, label.clone(), script, timeout);
    call_with_eval(eval_fn, method, params, agent_marker)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// 门槛状态是进程级静态；每个用例用独立 label，并先清掉自己的残留。
    fn clear_gate_state(label: &str) {
        DOWNLOAD_INTENTS.lock().remove(label);
        LAST_USER_GESTURE.lock().remove(label);
    }

    /// 弹窗只对 http(s) 新开标签；其余目标没有可展示的文档。
    #[test]
    fn popup_targets_must_be_displayable() {
        let http = Url::parse("http://example.com/a").expect("http url");
        let https = Url::parse("https://example.com/a").expect("https url");
        let blank = Url::parse("about:blank").expect("about url");
        let script = Url::parse("javascript:alert(1)").expect("javascript url");
        let data = Url::parse("data:text/html,<p>x</p>").expect("data url");
        assert!(popup_is_navigable(&http));
        assert!(popup_is_navigable(&https));
        assert!(!popup_is_navigable(&blank));
        assert!(!popup_is_navigable(&script));
        assert!(!popup_is_navigable(&data));
    }

    #[test]
    fn navigate_action_rejects_unknown_actions() {
        assert!(validate_navigate_action("back").is_ok());
        assert!(validate_navigate_action("hard_reload").is_ok());
        assert!(validate_navigate_action("skip").is_err());
    }

    #[test]
    fn cookie_clear_scope_and_notes_match_platform_contract() {
        let windows = cookie_clear_result(
            "windows",
            false,
            Some("Cookie-only clearing is unavailable."),
        );
        assert!(!windows.cleared);
        assert_eq!(windows.scope, "cookies");
        assert!(windows.note.as_deref().unwrap().contains("unavailable"));

        let linux = cookie_clear_result("linux", true, None);
        assert!(linux.cleared);
        assert_eq!(linux.scope, "all");
        assert!(linux.note.as_deref().unwrap().contains("all browsing data"));
    }

    #[test]
    fn sanitize_file_name_strips_path_chars() {
        assert_eq!(sanitize_file_name("a/b\\c:d?.pdf"), "a_b_c_d_.pdf");
        assert_eq!(sanitize_file_name("  "), "download");
        assert_eq!(sanitize_file_name("..."), "download");
    }

    #[test]
    fn suggested_name_from_destination_or_url() {
        let dest = PathBuf::from("/tmp/report.zip");
        assert_eq!(
            suggested_download_name(&dest, "https://example.com/x.bin"),
            "report.zip"
        );
        // No file name component → fall back to URL path segment.
        let empty = PathBuf::new();
        assert_eq!(
            suggested_download_name(&empty, "https://cdn.example.com/files/data.csv"),
            "data.csv"
        );
    }

    #[test]
    fn download_without_save_intent_follows_browser_behavior() {
        // 没有保存意图不弹保存框：按浏览器自然行为落进下载目录（不取消、不打断）。
        let label = "resource-browser-tier-none";
        clear_gate_state(label);
        let url = Url::parse("https://example.test/export.csv").unwrap();
        assert_eq!(
            download_tier_at(label, &url, Instant::now()),
            Ok(DownloadTier::Browser)
        );
        assert!(!has_explicit_save_intent(label));
    }

    #[test]
    fn a_declared_url_gets_the_save_dialog_once() {
        let label = "resource-browser-tier-declared";
        clear_gate_state(label);
        note_download_intent(label, "https://example.test/export.csv?run=1");
        // fragment 不参与匹配：平台报告的 URL 可能带锚点。
        let url = Url::parse("https://example.test/export.csv?run=1#done").unwrap();
        assert_eq!(download_tier(label, &url), Ok(DownloadTier::Dialog));
        // 命中即消费：同一次声明不放行第二次保存框。
        assert_eq!(download_tier(label, &url), Ok(DownloadTier::Browser));
    }

    #[test]
    fn an_expired_declaration_does_not_ask_where_to_save() {
        let label = "resource-browser-tier-expired";
        clear_gate_state(label);
        note_download_intent(label, "https://example.test/export.csv");
        let url = Url::parse("https://example.test/export.csv").unwrap();
        let later = Instant::now() + DOWNLOAD_INTENT_TTL + Duration::from_secs(1);
        assert_eq!(
            download_tier_at(label, &url, later),
            Ok(DownloadTier::Browser)
        );
    }

    #[test]
    fn a_recent_gesture_asks_where_to_save_only_inside_the_window() {
        let label = "resource-browser-tier-gesture";
        clear_gate_state(label);
        note_user_gesture(label);
        assert!(has_explicit_save_intent(label));
        let url = Url::parse("https://example.test/api/export").unwrap();
        assert_eq!(download_tier(label, &url), Ok(DownloadTier::Dialog));
        let later = Instant::now() + DOWNLOAD_GESTURE_WINDOW + Duration::from_secs(1);
        assert_eq!(
            download_tier_at(label, &url, later),
            Ok(DownloadTier::Browser)
        );
    }

    #[test]
    fn download_gate_rejects_the_hosts_own_bridge_urls() {
        let label = "resource-browser-tier-own";
        clear_gate_state(label);
        // 有手势也不放行：下载桥是宿主自己的协议。
        note_user_gesture(label);
        for own in [
            "sbdl://localhost/url?u=https%3A%2F%2Fexample.test%2Fa.zip",
            "http://sbdl.localhost/ready?id=1",
        ] {
            let url = Url::parse(own).unwrap();
            assert_eq!(
                download_tier(label, &url),
                Err("own runtime / devtools ui url"),
                "{own}"
            );
        }
    }

    #[test]
    fn mounted_devtools_ui_urls_match_only_their_own_endpoint() {
        let ui = "http://localhost:5173/__devtools__/";
        assert!(matches_ui_url(
            &Url::parse("http://localhost:5173/__devtools__/").unwrap(),
            ui
        ));
        // 端点是目录时，它自己的子路径同样属于 DevTools 界面。
        assert!(matches_ui_url(
            &Url::parse("http://localhost:5173/__devtools__/panel.html").unwrap(),
            ui
        ));
        // 同源的普通下载、别的端口、别的路径都不算。
        assert!(!matches_ui_url(
            &Url::parse("http://localhost:5173/api/export.csv").unwrap(),
            ui
        ));
        assert!(!matches_ui_url(
            &Url::parse("http://localhost:4173/__devtools__/").unwrap(),
            ui
        ));
        assert!(!matches_ui_url(
            &Url::parse("https://localhost:5173/__devtools__/").unwrap(),
            ui
        ));
    }

    #[test]
    fn note_download_intent_ignores_unusable_urls() {
        let label = "resource-browser-tier-hygiene";
        clear_gate_state(label);
        note_download_intent(label, "not a url");
        note_download_intent(label, "file:///tmp/a.zip");
        note_download_intent(
            label,
            &format!(
                "https://example.test/{}",
                "x".repeat(MAX_DOWNLOAD_INTENT_URL_CHARS)
            ),
        );
        let url = Url::parse("https://example.test/a.zip").unwrap();
        assert_eq!(download_tier(label, &url), Ok(DownloadTier::Browser));
    }

    /// 弹窗目标只记一次：新标签创建时消费，过期即失效。
    #[test]
    fn popup_navigation_is_consumed_once_by_the_new_tab() {
        let url = Url::parse("https://example.test/popup-report.csv?run=2").unwrap();
        PENDING_POPUP_NAVIGATIONS.lock().clear();
        note_popup_navigation(&url);
        // 新标签创建时带的 fragment 不影响匹配。
        let created = Url::parse("https://example.test/popup-report.csv?run=2#top").unwrap();
        assert!(take_popup_navigation(&created));
        assert!(!take_popup_navigation(&created));
    }

    #[test]
    fn popup_navigation_expires() {
        let url = Url::parse("https://example.test/popup-expired.csv").unwrap();
        PENDING_POPUP_NAVIGATIONS.lock().clear();
        note_popup_navigation(&url);
        std::thread::sleep(Duration::from_millis(1));
        {
            let mut pending = PENDING_POPUP_NAVIGATIONS.lock();
            for entry in pending.iter_mut() {
                entry.1 = Instant::now() - POPUP_NAVIGATION_TTL - Duration::from_secs(1);
            }
        }
        assert!(!take_popup_navigation(&url));
    }

    #[test]
    fn sanitize_and_staging_path_are_absolute() {
        let _home = crate::test_support::TestAppHome::new("side-browser");
        let p = staging_download_path("hello world.pdf");
        assert!(p.is_absolute());
        assert!(p
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with("hello world.pdf")));
    }
}
