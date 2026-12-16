//! CEF 引擎实现（macOS 侧浏览器的唯一引擎）。
//!
//! 侧浏览器的每个标签是一个窗口化 CEF 浏览器，作为宿主窗口 content view 的子 `NSView`。
//! 页面弹窗通过改写 `CefWindowInfo.parent_view` 路由进同一个容器，因此保留
//! `window.opener`，同时不再开原生弹窗窗口。
//!
//! 与 wry 引擎的差异都在引擎原生能力上：下载走 `CefDownloadHandler`（落系统下载目录、
//! 不弹保存框），权限一律放行，DevTools 用 Chromium 原生窗口，证书错误放行。
//! 页面内运行时（snapshot / act / eval / 拾取）不变，由 helper 进程在
//! `on_context_created` 注入。

use std::cell::RefCell;
use std::ffi::c_void;
use std::os::raw::c_int;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use cef::*;
use objc2_app_kit::NSView;
use objc2_foundation::{NSPoint, NSRect, NSSize};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::pump::CefExternalPump;
use super::{app, devtools};
use crate::side_browser_host::{
    bump_create_epoch, call_with_eval, emit_closed, emit_download_payload, emit_page_load,
    emit_popup, save_screenshot, system_downloads_dir, unique_download_path, validate_label,
    validate_side_label, validate_url, SideBrowserClearCookies, SideBrowserClosedPayload,
    SideBrowserDownloadPayload, SideBrowserInfo, SideBrowserPopupPayload, SideBrowserScreenshot,
    LABEL_PREFIX, SNAPSHOT_SCRIPT,
};

/// 框架相对可执行文件的路径：`<exe>/../Frameworks/…`（`.app` bundle 布局）。
const FRAMEWORK_RELATIVE: &str =
    "Frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework";

/// CEF 框架是否已随进程加载（只有从 `.app` bundle 内运行时才可能）。
static LIBRARY_LOADED: AtomicBool = AtomicBool::new(false);
/// 引擎是否已初始化并接管侧浏览器。
static ACTIVE: AtomicBool = AtomicBool::new(false);
/// 引擎不可用的原因（框架缺失 / 初始化失败）。macOS 只有这一套引擎，不可用就直接报错。
static UNAVAILABLE: Mutex<Option<String>> = Mutex::new(None);

/// 一次页面弹窗的意图：`on_before_popup` 早于浏览器创建，此时主 frame URL 还是空的，
/// 标签壳需要的 URL 只能从这里带过去。CEF 给的 `popup_id` 与新建浏览器的 id 不同，
/// 所以按创建顺序 FIFO 配对。
struct PopupTarget {
    popup_id: i32,
    url: String,
    opener: i32,
}

struct Tab {
    label: String,
    id: i32,
    window_label: String,
    container: *mut c_void,
    rect: (f64, f64, f64, f64),
    url: String,
    hidden: bool,
    popup: bool,
    /// 标签壳是否已经用这个 label 调过 `side_browser_create`（弹窗在接管前是隐藏的）。
    adopted: bool,
    browser: Browser,
    /// DevTools 观察者的注册句柄；丢弃即注销。
    _devtools: Option<Registration>,
}

/// 借出 `Tab` 时需要的字段副本（CEF 对象是引用计数，克隆很便宜）。
struct TabRef {
    label: String,
    id: i32,
    window_label: String,
    container: *mut c_void,
    rect: (f64, f64, f64, f64),
    url: String,
    popup: bool,
    adopted: bool,
    browser: Browser,
}

impl From<&Tab> for TabRef {
    fn from(tab: &Tab) -> Self {
        Self {
            label: tab.label.clone(),
            id: tab.id,
            window_label: tab.window_label.clone(),
            container: tab.container,
            rect: tab.rect,
            url: tab.url.clone(),
            popup: tab.popup,
            adopted: tab.adopted,
            browser: tab.browser.clone(),
        }
    }
}

thread_local! {
    static APP: RefCell<Option<AppHandle>> = const { RefCell::new(None) };
    static TABS: RefCell<Vec<Tab>> = const { RefCell::new(Vec::new()) };
    /// 正在完成关闭的浏览器 id（`DoClose` 重入保护）。
    static CLOSING: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
    /// 宿主主动关闭的浏览器 id：前端已经知道，不该再发 `side-browser://closed`。
    static HOST_CLOSING: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
    static POPUP_TARGETS: RefCell<Vec<PopupTarget>> = const { RefCell::new(Vec::new()) };
    static PUMP: RefCell<Option<CefExternalPump>> = const { RefCell::new(None) };
    static ARGS: RefCell<Option<args::Args>> = const { RefCell::new(None) };
}

// ── 进程入口 ───────────────────────────────────────────────────────────────

/// 在 Tauri 启动之前分流 CEF 子进程，并加载框架。
///
/// 必须在任何 CEF 入口之前调用，且要在 Tauri builder 之前：浏览器进程里
/// `execute_process` 返回 -1 后继续启动。框架按 `<exe>/../Frameworks/` 解析（`.app` bundle
/// 布局，dev 下由 `pnpm dev` 预置到 target 目录）；解析不到时记录原因，侧浏览器命令随后
/// 返回明确错误——macOS 没有第二套引擎可以回退。
pub fn pre_main_dispatch() {
    let Ok(executable) = std::env::current_exe() else {
        *UNAVAILABLE.lock() = Some("cannot resolve the executable path".into());
        return;
    };
    // `LibraryLoader::new` 内部 `canonicalize().unwrap()`，路径不存在会 panic，所以先自己确认。
    let framework = executable
        .parent()
        .map(|dir| dir.join("..").join(FRAMEWORK_RELATIVE));
    if !framework.is_some_and(|path| path.exists()) {
        *UNAVAILABLE.lock() = Some(format!(
            "Chromium Embedded Framework is not next to the executable ({})",
            executable.display()
        ));
        return;
    }
    let loader = cef::library_loader::LibraryLoader::new(&executable, false);
    if !loader.load() {
        *UNAVAILABLE.lock() = Some("Chromium Embedded Framework failed to load".into());
        return;
    }
    let _ = cef::api_hash(cef::sys::CEF_API_VERSION_LAST, 0);

    let args = args::Args::new();
    let code = cef::execute_process(
        Some(args.as_main_args()),
        None::<&mut cef::App>,
        std::ptr::null_mut(),
    );
    if code >= 0 {
        std::process::exit(code);
    }

    // 框架句柄要活到进程结束。
    std::mem::forget(loader);
    LIBRARY_LOADED.store(true, Ordering::SeqCst);
}

/// 在 Tauri `setup` 里初始化 CEF。失败时返回 `Err` 并记录原因：侧浏览器随后不可用，
/// 宿主把原因透出给前端。
pub fn initialize(app: &AppHandle) -> Result<(), String> {
    if ACTIVE.load(Ordering::SeqCst) {
        return Ok(());
    }
    if !LIBRARY_LOADED.load(Ordering::SeqCst) {
        let reason = UNAVAILABLE
            .lock()
            .clone()
            .unwrap_or_else(|| "CEF framework is not loaded".into());
        return Err(reason);
    }

    // tao 已经注册了它的 NSApplication 子类，CEF 需要它实现 Chromium 的事件协议。
    app::install();

    let profile = crate::paths::app_data_root().join("side-browser-cef");
    std::fs::create_dir_all(&profile)
        .map_err(|error| format!("side browser CEF profile dir: {error}"))?;
    let cache_path = profile
        .to_str()
        .ok_or_else(|| "CEF profile path is not utf-8".to_string())?
        .to_string();
    let log_path = profile
        .join("cef.log")
        .to_str()
        .ok_or_else(|| "CEF log path is not utf-8".to_string())?
        .to_string();

    let settings = Settings {
        no_sandbox: 0,
        external_message_pump: 1,
        multi_threaded_message_loop: 0,
        cache_path: CefString::from(cache_path.as_str()),
        root_cache_path: CefString::from(cache_path.as_str()),
        log_file: CefString::from(log_path.as_str()),
        log_severity: LogSeverity::INFO,
        persist_session_cookies: 1,
        ..Default::default()
    };

    let pump = CefExternalPump::new();
    let mut cef_app = EngineApp::new(pump.clone());
    let initialized = cef::initialize(
        Some(args::Args::new().as_main_args()),
        Some(&settings),
        Some(&mut cef_app),
        std::ptr::null_mut(),
    );
    if initialized != 1 {
        let reason = "cef::initialize failed".to_string();
        *UNAVAILABLE.lock() = Some(reason.clone());
        return Err(reason);
    }
    // `CefAppProtocol` 在 initialize 之后才注册到 runtime。
    app::add_protocols();

    APP.with(|slot| *slot.borrow_mut() = Some(app.clone()));
    ARGS.with(|slot| *slot.borrow_mut() = Some(args::Args::new()));
    PUMP.with(|slot| *slot.borrow_mut() = Some(pump.clone()));
    pump.do_work();
    ACTIVE.store(true, Ordering::SeqCst);
    tracing::info!(profile = %cache_path, "side browser CEF engine initialized");
    Ok(())
}

/// 事件循环结束后关闭 CEF。
pub fn shutdown() {
    if !ACTIVE.swap(false, Ordering::SeqCst) {
        return;
    }
    // 先让每个浏览器走关闭路径并摘掉视图，再 shutdown。此时事件循环已经结束，
    // `on_before_close` 不会再送达，所以这里不等待回调。
    let tabs: Vec<TabRef> = TABS.with(|tabs| tabs.borrow().iter().map(TabRef::from).collect());
    for tab in tabs {
        if let Some(host) = tab.browser.host() {
            let handle = host.window_handle();
            if !handle.is_null() {
                unsafe {
                    let view = &*(handle as *const NSView);
                    view.removeFromSuperview();
                }
            }
            host.close_browser(1);
        }
    }
    TABS.with(|tabs| tabs.borrow_mut().clear());
    cef::shutdown();
    tracing::info!("side browser CEF engine shut down");
}

/// 引擎没就绪时返回明确错误；宿主命令面原样透出给前端。
pub fn require_ready() -> Result<(), String> {
    if ACTIVE.load(Ordering::SeqCst) {
        return Ok(());
    }
    Err(match UNAVAILABLE.lock().clone() {
        Some(reason) => format!("side browser is unavailable: {reason}"),
        None => "side browser is unavailable: the CEF engine is not initialized".into(),
    })
}

// ── 主线程派发 ─────────────────────────────────────────────────────────────

/// CEF 对象只能在主线程（AppKit / CEF UI 线程）上碰。调用方在任意线程都可以：
/// 已经在主线程时直接执行，否则投递回主线程并等结果。
fn on_ui<T: Send + 'static>(
    app: &AppHandle,
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    // 引擎没就绪时不碰任何 CEF 入口（`currently_on` 在 initialize 之前不可用）。
    require_ready()?;
    if cef::currently_on(ThreadId::UI) != 0 {
        return task();
    }
    let (tx, rx) = mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(task());
    })
    .map_err(|error| format!("CEF: main-thread dispatch failed: {error}"))?;
    rx.recv()
        .map_err(|_| "CEF: main thread dropped the request".to_string())?
}

// ── 标签注册表（主线程）────────────────────────────────────────────────────

fn tab_ref(label: &str) -> Option<TabRef> {
    TABS.with(|tabs| {
        tabs.borrow()
            .iter()
            .find(|tab| tab.label == label)
            .map(TabRef::from)
    })
}

fn tab_ref_by_id(id: i32) -> Option<TabRef> {
    TABS.with(|tabs| {
        tabs.borrow()
            .iter()
            .find(|tab| tab.id == id)
            .map(TabRef::from)
    })
}

fn update_tab(id: i32, update: impl FnOnce(&mut Tab)) {
    TABS.with(|tabs| {
        let Ok(mut tabs) = tabs.try_borrow_mut() else {
            tracing::warn!(browser_id = id, "CEF: tab registry busy while updating");
            return;
        };
        if let Some(tab) = tabs.iter_mut().find(|tab| tab.id == id) {
            update(tab);
        }
    });
}

fn register_tab(tab: Tab) {
    TABS.with(|tabs| {
        let Ok(mut tabs) = tabs.try_borrow_mut() else {
            tracing::error!(label = %tab.label, "CEF: tab registry busy while registering; the browser stays unmanaged");
            return;
        };
        if tabs.iter().all(|existing| existing.id != tab.id) {
            tabs.push(tab);
        }
    });
}

/// 从注册表摘掉一个标签。回调重入导致注册表正被借用时不能静默放弃——那会让这个浏览器
/// 永远没人管——所以排一个 UI 任务重试一次。
fn unregister_tab(id: i32) -> Option<TabRef> {
    enum Outcome {
        Removed(TabRef),
        Missing,
        Busy,
    }
    let outcome = TABS.with(|tabs| {
        let Ok(mut tabs) = tabs.try_borrow_mut() else {
            return Outcome::Busy;
        };
        match tabs.iter().position(|tab| tab.id == id) {
            Some(index) => Outcome::Removed(TabRef::from(&tabs.remove(index))),
            None => Outcome::Missing,
        }
    });
    match outcome {
        Outcome::Removed(tab) => Some(tab),
        Outcome::Missing => None,
        Outcome::Busy => {
            tracing::error!(
                browser_id = id,
                "CEF: tab registry busy while unregistering; retrying on the next UI tick"
            );
            let mut task = RetryUnregisterTask::new(id);
            post_task(ThreadId::UI, Some(&mut task));
            None
        }
    }
}

wrap_task! {
    struct RetryUnregisterTask {
        id: i32,
    }

    impl Task {
        fn execute(&self) {
            let removed = TABS.with(|tabs| {
                let Ok(mut tabs) = tabs.try_borrow_mut() else {
                    return false;
                };
                match tabs.iter().position(|tab| tab.id == self.id) {
                    Some(index) => {
                        tabs.remove(index);
                        true
                    }
                    None => true,
                }
            });
            if !removed {
                tracing::error!(browser_id = self.id, "CEF: tab registry still busy; the tab stays registered");
            }
        }
    }
}

/// 这个浏览器是不是正在关闭（页面 `window.close()` 或宿主 `close`）。
fn is_closing(id: i32) -> bool {
    CLOSING.with(|closing| closing.borrow().contains(&id))
        || HOST_CLOSING.with(|ids| ids.borrow().contains(&id))
}

/// 弹窗从创建到标签壳接管的上限；超时仍没被接管就关掉，避免隐藏的浏览器一直挂着。
const ORPHAN_POPUP_TIMEOUT_MS: i64 = 10_000;

wrap_task! {
    struct OrphanPopupTask {
        id: i32,
    }

    impl Task {
        fn execute(&self) {
            let Some(tab) = tab_ref_by_id(self.id) else {
                return;
            };
            if !tab.popup || tab.adopted {
                return;
            }
            tracing::warn!(
                target: "side_browser",
                browser_id = self.id,
                label = %tab.label,
                "CEF: closing a popup the tab shell never adopted"
            );
            mark_host_closing(tab.id);
            unregister_tab(tab.id);
            if let Some(host) = tab.browser.host() {
                let handle = host.window_handle();
                if !handle.is_null() {
                    unsafe {
                        let view = &*(handle as *const NSView);
                        view.removeFromSuperview();
                    }
                }
                host.close_browser(1);
            }
        }
    }
}

/// 弹窗目标能不能在标签壳里展示：只有 http(s) 有可展示的地址。
fn popup_target_is_displayable(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

fn app_handle() -> Option<AppHandle> {
    APP.with(|slot| slot.borrow().clone())
}

fn mark_closing(id: i32) -> bool {
    CLOSING.with(|closing| {
        let mut closing = closing.borrow_mut();
        if closing.contains(&id) {
            return false;
        }
        closing.push(id);
        true
    })
}

fn forget_closing(id: i32) {
    CLOSING.with(|closing| closing.borrow_mut().retain(|pending| *pending != id));
}

fn mark_host_closing(id: i32) {
    HOST_CLOSING.with(|ids| {
        let mut ids = ids.borrow_mut();
        if !ids.contains(&id) {
            ids.push(id);
        }
    });
}

fn take_host_closing(id: i32) -> bool {
    HOST_CLOSING.with(|ids| {
        let mut ids = ids.borrow_mut();
        let before = ids.len();
        ids.retain(|pending| *pending != id);
        ids.len() != before
    })
}

fn push_popup_target(target: PopupTarget) {
    POPUP_TARGETS.with(|targets| {
        let mut targets = targets.borrow_mut();
        targets.retain(|existing| existing.popup_id != target.popup_id);
        targets.push(target);
    });
}

fn pop_popup_target() -> Option<PopupTarget> {
    POPUP_TARGETS.with(|targets| {
        let mut targets = targets.borrow_mut();
        if targets.is_empty() {
            None
        } else {
            Some(targets.remove(0))
        }
    })
}

fn drop_popup_target(popup_id: i32) {
    POPUP_TARGETS.with(|targets| {
        targets
            .borrow_mut()
            .retain(|target| target.popup_id != popup_id)
    });
}

// ── CEF 对象 ───────────────────────────────────────────────────────────────

/// 在 Chromium 解析命令行前追加给 browser process 的开关。
///
/// CEF 只建议在 browser process（`process_type` 为空）里修改命令行；非 browser 进程
/// 需要的开关由 Chromium 自己从 browser process 继承，改动它们可能触发未定义行为。
fn browser_process_switches(process_type: &str) -> &'static [&'static str] {
    if !process_type.is_empty() {
        return &[];
    }
    &[
        // 侧栏常年被遮挡：没有这些开关 Chromium 会把浏览器当成后台，停止推进加载与定时器。
        "disable-backgrounding-occluded-windows",
        "disable-renderer-backgrounding",
        "disable-background-timer-throttling",
        // 调试用浏览器：自签名证书（本地 dev server）直接放行。
        "ignore-certificate-errors",
        // Chromium OSCrypt 默认读写 macOS Keychain 的 "Chromium Safe Storage" 条目来加密
        // cookie，会弹系统授权框（重签名后每次启动都会再弹）。mock keychain 改用固定测试
        // 密钥，cookie 仍在 profile 里持久化，但不再访问系统 Keychain。
        "use-mock-keychain",
    ]
}

wrap_app! {
    pub struct EngineApp {
        pump: CefExternalPump,
    }

    impl App {
        fn on_before_command_line_processing(
            &self,
            process_type: Option<&CefString>,
            command_line: Option<&mut CommandLine>,
        ) {
            let Some(command_line) = command_line else {
                return;
            };
            let process_type = process_type.map(ToString::to_string).unwrap_or_default();
            browser_process_switches(&process_type)
                .iter()
                .for_each(|switch| command_line.append_switch(Some(&CefString::from(*switch))));
        }

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(EngineBrowserProcessHandler::new(self.pump.clone()))
        }
    }
}

wrap_browser_process_handler! {
    struct EngineBrowserProcessHandler {
        pump: CefExternalPump,
    }

    impl BrowserProcessHandler {
        fn on_schedule_message_pump_work(&self, delay_ms: i64) {
            self.pump.on_schedule_message_pump_work(delay_ms);
        }
    }
}

wrap_client! {
    pub struct EngineClient {}

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(EngineDisplayHandler::new())
        }

        fn download_handler(&self) -> Option<DownloadHandler> {
            Some(EngineDownloadHandler::new())
        }

        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(EngineLifeSpanHandler::new())
        }

        fn load_handler(&self) -> Option<LoadHandler> {
            Some(EngineLoadHandler::new())
        }

        fn permission_handler(&self) -> Option<PermissionHandler> {
            Some(EnginePermissionHandler::new())
        }

        fn request_handler(&self) -> Option<RequestHandler> {
            Some(EngineRequestHandler::new())
        }
    }
}

wrap_display_handler! {
    struct EngineDisplayHandler {}

    impl DisplayHandler {
        fn on_address_change(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            url: Option<&CefString>,
        ) {
            let (Some(browser), Some(frame)) = (browser, frame) else {
                return;
            };
            if frame.is_main() == 0 {
                return;
            }
            let url = url.map(ToString::to_string).unwrap_or_default();
            update_tab(browser.identifier(), |tab| tab.url = url.clone());
        }
    }
}

wrap_download_handler! {
    struct EngineDownloadHandler {}

    impl DownloadHandler {
        fn can_download(
            &self,
            _browser: Option<&mut Browser>,
            _url: Option<&CefString>,
            _request_method: Option<&CefString>,
        ) -> c_int {
            1
        }

        fn on_before_download(
            &self,
            browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            suggested_name: Option<&CefString>,
            callback: Option<&mut BeforeDownloadCallback>,
        ) -> c_int {
            let Some(callback) = callback else {
                return 0;
            };
            let label = browser
                .and_then(|browser| tab_ref_by_id(browser.identifier()))
                .map(|tab| tab.label)
                .unwrap_or_default();
            let url = download_item
                .as_ref()
                .map(|item| CefString::from(&item.url()).to_string())
                .unwrap_or_default();
            let item_name = download_item
                .as_ref()
                .map(|item| CefString::from(&item.suggested_file_name()).to_string())
                .filter(|name| !name.is_empty());
            let name = suggested_name
                .map(ToString::to_string)
                .filter(|name| !name.is_empty())
                .or(item_name)
                .unwrap_or_else(|| "download".to_string());

            // 浏览器自然行为：直接落系统下载目录并去重，不弹保存框。
            let directory = system_downloads_dir();
            if let Err(error) = std::fs::create_dir_all(&directory) {
                tracing::warn!(error = %error, "CEF: could not create the downloads directory");
            }
            let path = unique_download_path(&directory, &name);
            tracing::info!(target: "side_browser", %label, %url, path = %path.display(), "CEF download started");

            if let Some(app) = app_handle() {
                emit_download_payload(
                    &app,
                    SideBrowserDownloadPayload {
                        phase: "requested".into(),
                        label,
                        url,
                        path: Some(path.to_string_lossy().into_owned()),
                        success: None,
                        file_name: Some(name),
                    },
                );
            }

            callback.cont(Some(&CefString::from(path.to_string_lossy().as_ref())), 0);
            1
        }

        fn on_download_updated(
            &self,
            browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            _callback: Option<&mut DownloadItemCallback>,
        ) {
            let Some(item) = download_item else {
                return;
            };
            let complete = item.is_complete() != 0;
            let canceled = item.is_canceled() != 0;
            if !complete && !canceled {
                return;
            }
            let label = browser
                .and_then(|browser| tab_ref_by_id(browser.identifier()))
                .map(|tab| tab.label)
                .unwrap_or_default();
            let url = CefString::from(&item.url()).to_string();
            let path = CefString::from(&item.full_path()).to_string();
            let file_name = std::path::Path::new(&path)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned());
            tracing::info!(
                target: "side_browser",
                %label,
                %url,
                %path,
                complete,
                canceled,
                "CEF download finished"
            );
            if let Some(app) = app_handle() {
                emit_download_payload(
                    &app,
                    SideBrowserDownloadPayload {
                        phase: if canceled { "cancelled" } else { "finished" }.into(),
                        label,
                        url,
                        path: Some(path),
                        success: Some(complete && !canceled),
                        file_name,
                    },
                );
            }
        }
    }
}

wrap_life_span_handler! {
    struct EngineLifeSpanHandler {}

    impl LifeSpanHandler {
        fn on_before_popup(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            popup_id: c_int,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            _user_gesture: c_int,
            _popup_features: Option<&PopupFeatures>,
            window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut c_int>,
        ) -> c_int {
            let Some(window_info) = window_info else {
                return 0;
            };
            let opener = browser.as_ref().map(|browser| browser.identifier()).unwrap_or(-1);
            let Some(opener_tab) = tab_ref_by_id(opener) else {
                tracing::warn!(opener, "CEF: popup without a known opener tab; cancelling");
                return 1;
            };

            let url = target_url.map(ToString::to_string).unwrap_or_default();
            // 没有可展示目标的弹窗（`window.open()` 空目标 / about:blank / javascript: / data:）
            // 一律取消：CEF 会先建一个空白浏览器、之后才导航，标签壳接不住它，视图会盖在当前
            // 标签上没人管。与 wry 引擎丢弃这类弹窗的行为一致。
            if !popup_target_is_displayable(&url) {
                tracing::info!(
                    target: "side_browser",
                    opener,
                    url = %url,
                    "CEF popup cancelled (no displayable target)"
                );
                return 1;
            }
            push_popup_target(PopupTarget {
                popup_id,
                url,
                opener,
            });

            // 仍然返回「创建」：CEF 走自己的创建路径，这正是 `window.opener` 得以保留的原因；
            // 只把承载视图从原生弹窗窗口换成同一个窗口里的子视图。
            let (x, y, width, height) = opener_tab.rect;
            window_info.parent_view = opener_tab.container;
            window_info.view = std::ptr::null_mut();
            window_info.bounds = Rect {
                x: x as i32,
                y: y as i32,
                width: width as i32,
                height: height as i32,
            };
            window_info.hidden = 0;
            window_info.windowless_rendering_enabled = 0;
            window_info.runtime_style = RuntimeStyle::ALLOY;
            0
        }

        fn on_before_popup_aborted(
            &self,
            _browser: Option<&mut Browser>,
            popup_id: c_int,
        ) {
            drop_popup_target(popup_id);
        }

        fn on_after_created(&self, browser: Option<&mut Browser>) {
            let Some(browser) = browser else {
                return;
            };
            let id = browser.identifier();
            if browser.is_popup() == 0 {
                // 宿主自己创建的标签在 `create_browser` 里登记。
                return;
            }
            let Some(target) = pop_popup_target() else {
                // 没有登记过的弹窗浏览器没人接管，直接关掉，避免留下孤儿视图。
                tracing::warn!(browser_id = id, "CEF: popup browser without a pending target; closing it");
                if let Some(host) = browser.host() {
                    host.close_browser(1);
                }
                return;
            };
            let opener = tab_ref_by_id(target.opener);
            let container = opener
                .as_ref()
                .map(|tab| tab.container)
                .unwrap_or(std::ptr::null_mut());
            let window_label = opener
                .as_ref()
                .map(|tab| tab.window_label.clone())
                .unwrap_or_default();
            let rect = opener.as_ref().map(|tab| tab.rect).unwrap_or((0.0, 0.0, 800.0, 600.0));
            let source_label = opener.as_ref().map(|tab| tab.label.clone()).unwrap_or_default();

            let mut devtools_registration = None;
            if let Some(host) = browser.host() {
                host.was_hidden(0);
                host.invalidate(PaintElementType::VIEW);
                devtools_registration = devtools::attach(&host);
                let handle = host.window_handle();
                if !handle.is_null() {
                    apply_bounds(handle, rect.0, rect.1, rect.2, rect.3);
                    // 前端接管（`side_browser_create` 复用这个 label）之前先别显示：
                    // 没人管的弹窗视图会盖住当前标签。
                    set_view_hidden(handle, true);
                }
            }

            let label = format!("{LABEL_PREFIX}-popup-{id}");
            register_tab(Tab {
                label: label.clone(),
                id,
                window_label,
                container,
                rect,
                url: target.url.clone(),
                hidden: true,
                popup: true,
                adopted: false,
                browser: browser.clone(),
                _devtools: devtools_registration,
            });

            // 标签壳没接管的弹窗（事件被丢弃、标签数到上限）不能一直挂着：
            // 超时后仍然没有被 `side_browser_create` 复用就关掉。
            let mut sweep = OrphanPopupTask::new(id);
            post_delayed_task(ThreadId::UI, Some(&mut sweep), ORPHAN_POPUP_TIMEOUT_MS);

            tracing::info!(target: "side_browser", %label, url = %target.url, %source_label, "CEF popup became a tab");
            if let Some(app) = app_handle() {
                emit_popup(
                    &app,
                    SideBrowserPopupPayload {
                        url: target.url,
                        source_label,
                        label: Some(label),
                    },
                );
            }
        }

        fn on_before_close(&self, browser: Option<&mut Browser>) {
            let Some(browser) = browser else {
                return;
            };
            let id = browser.identifier();
            forget_closing(id);
            let host_initiated = take_host_closing(id);
            if let Some(tab) = unregister_tab(id) {
                if !host_initiated {
                    if let Some(app) = app_handle() {
                        emit_closed(
                            &app,
                            SideBrowserClosedPayload {
                                label: tab.label.clone(),
                            },
                        );
                    }
                }
            }
        }

        fn do_close(&self, browser: Option<&mut Browser>) -> c_int {
            let id = browser.as_ref().map(|browser| browser.identifier()).unwrap_or(-1);
            // 宿主拥有窗口。返回 false 会让 CEF 向浏览器的顶层父窗口发 `performClose:`，
            // 也就是 Tauri 窗口——页面一次 `window.close()` 就会退出整个应用。返回 true
            // 把关闭留在标签内，由宿主完成：摘掉视图 + 调一次 `CloseBrowser(true)`。
            if id >= 0 && mark_closing(id) {
                let mut task = CloseTabTask::new(id);
                post_task(ThreadId::UI, Some(&mut task));
            }
            1
        }
    }
}

wrap_task! {
    struct CloseTabTask {
        id: i32,
    }

    impl Task {
        fn execute(&self) {
            // `DoClose()` 返回 true 之后宿主必须完成关闭。只调 `CloseBrowser` 会无限重入
            // `DoClose`，所以先把标签视图从容器里摘掉，再关一次。
            if let Some(tab) = tab_ref_by_id(self.id) {
                if let Some(host) = tab.browser.host() {
                    let handle = host.window_handle();
                    if !handle.is_null() {
                        unsafe {
                            let view = &*(handle as *const NSView);
                            view.removeFromSuperview();
                        }
                    }
                    host.close_browser(1);
                }
            }
        }
    }
}

wrap_load_handler! {
    struct EngineLoadHandler {}

    impl LoadHandler {
        fn on_load_start(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _transition_type: TransitionType,
        ) {
            let (Some(browser), Some(frame)) = (browser, frame) else {
                return;
            };
            if frame.is_main() == 0 {
                return;
            }
            let id = browser.identifier();
            let url = CefString::from(&frame.url()).to_string();
            update_tab(id, |tab| tab.url = url.clone());
            let Some(tab) = tab_ref_by_id(id) else {
                return;
            };
            if let Some(app) = app_handle() {
                emit_page_load(&app, "started", &tab.label, &url);
            }
            inject_registration_scripts(frame, &url);
        }

        fn on_load_end(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _http_status_code: c_int,
        ) {
            let (Some(browser), Some(frame)) = (browser, frame) else {
                return;
            };
            if frame.is_main() == 0 {
                return;
            }
            let Some(tab) = tab_ref_by_id(browser.identifier()) else {
                return;
            };
            let url = CefString::from(&frame.url()).to_string();
            if let Some(app) = app_handle() {
                emit_page_load(&app, "finished", &tab.label, &url);
            }
        }

        fn on_load_error(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            error_code: Errorcode,
            error_text: Option<&CefString>,
            failed_url: Option<&CefString>,
        ) {
            let (Some(browser), Some(frame)) = (browser, frame) else {
                return;
            };
            if frame.is_main() == 0 {
                return;
            }
            let Some(tab) = tab_ref_by_id(browser.identifier()) else {
                return;
            };
            let url = failed_url.map(ToString::to_string).unwrap_or_default();
            let text = error_text.map(ToString::to_string).unwrap_or_default();
            tracing::warn!(target: "side_browser", label = %tab.label, %url, %text, "CEF load error");
            // 中止的导航（用户点了别的链接）不算失败，别把加载条卡住。
            if error_code == Errorcode::ABORTED {
                return;
            }
            if let Some(app) = app_handle() {
                emit_page_load(&app, "finished", &tab.label, &url);
            }
        }
    }
}

wrap_permission_handler! {
    struct EnginePermissionHandler {}

    impl PermissionHandler {
        fn on_request_media_access_permission(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _requesting_origin: Option<&CefString>,
            requested_permissions: u32,
            callback: Option<&mut MediaAccessCallback>,
        ) -> c_int {
            // 调试用浏览器：直接授予全部权限。
            if let Some(callback) = callback {
                callback.cont(requested_permissions);
            }
            1
        }

        fn on_show_permission_prompt(
            &self,
            _browser: Option<&mut Browser>,
            _prompt_id: u64,
            _requesting_origin: Option<&CefString>,
            _requested_permissions: u32,
            callback: Option<&mut PermissionPromptCallback>,
        ) -> c_int {
            if let Some(callback) = callback {
                callback.cont(PermissionRequestResult::ACCEPT);
            }
            1
        }
    }
}

wrap_request_handler! {
    struct EngineRequestHandler {}

    impl RequestHandler {
        fn on_certificate_error(
            &self,
            _browser: Option<&mut Browser>,
            cert_error: Errorcode,
            request_url: Option<&CefString>,
            _ssl_info: Option<&mut Sslinfo>,
            callback: Option<&mut Callback>,
        ) -> c_int {
            tracing::debug!(
                target: "side_browser",
                ?cert_error,
                url = %request_url.map(ToString::to_string).unwrap_or_default(),
                "CEF certificate error accepted"
            );
            if let Some(callback) = callback {
                callback.cont();
            }
            1
        }
    }
}

/// 把宿主登记的 DevTools 文档脚本注入新文档。
///
/// wry 引擎把它们作为 initialization script（document start）注入；CEF 这边在
/// `on_load_start` 注入，对「按需挂载面板」的注册脚本来说时机足够。
fn inject_registration_scripts(frame: &mut Frame, url: &str) {
    let Ok(parsed) = tauri::Url::parse(url) else {
        return;
    };
    for script in crate::side_browser_devtools::initialization_scripts(&parsed) {
        frame.execute_java_script(
            Some(&CefString::from(script.as_str())),
            Some(&CefString::from("grok://devtools-registration")),
            0,
        );
    }
}

// ── 几何 ───────────────────────────────────────────────────────────────────

/// 把 CEF 自己的 `NSView` 摆进父视图。坐标是逻辑像素、左上角原点，与前端量出来的
/// DOM rect 一致；父视图不是 flipped 时要翻转 Y。
fn apply_bounds(handle: *mut c_void, x: f64, y: f64, width: f64, height: f64) {
    unsafe {
        let view = &*(handle as *const NSView);
        let Some(parent) = view.superview() else {
            tracing::warn!("CEF: browser view has no superview");
            return;
        };
        let parent_frame = parent.frame();
        let origin_y = if parent.isFlipped() {
            y
        } else {
            parent_frame.size.height - (y + height)
        };
        view.setFrame(NSRect::new(
            NSPoint::new(x, origin_y),
            NSSize::new(width, height),
        ));
    }
}

fn set_view_hidden(handle: *mut c_void, hidden: bool) {
    unsafe {
        let view = &*(handle as *const NSView);
        view.setHidden(hidden);
    }
}

// ── 对外 API ───────────────────────────────────────────────────────────────

/// 创建（或复用）一个标签。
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
    let label = label.trim().to_string();
    validate_side_label(&label)?;
    let parsed = validate_url(&url)?;
    let url = parsed.to_string();
    let window_label = window_label.trim().to_string();
    if window_label.is_empty() {
        return Err("window_label empty".into());
    }
    let width = width.max(40.0);
    let height = height.max(40.0);

    // 闭包要活到主线程上执行并满足 'static，所以带一份句柄进去。
    let handle = app.clone();
    on_ui(app, move || {
        if let Some(tab) = tab_ref(&label) {
            if !is_closing(tab.id) {
                // 标签壳接管：弹窗从这一刻起归它管（孤儿清理任务不再处理它）。
                update_tab(tab.id, |tab| tab.adopted = true);
                set_bounds_on_ui(&label, x, y, width, height)?;
                // 复用：只有 URL 变了才导航（弹窗标签的 URL 就是 `on_before_popup` 的目标）。
                if tab.url != url {
                    if let Some(app) = app_handle() {
                        emit_page_load(&app, "started", &label, &url);
                    }
                    navigate_on_ui(&label, &url)?;
                }
                return Ok(());
            }
            // 正在关闭的浏览器不能复用（前端重建只等 150ms，关闭回调可能还没到）。
            unregister_tab(tab.id);
        }

        let window = handle
            .get_window(&window_label)
            .ok_or_else(|| format!("window not found: {window_label}"))?;
        let container = window.ns_view().map_err(|error| error.to_string())?;

        if let Some(app) = app_handle() {
            emit_page_load(&app, "started", &label, &url);
        }

        let mut window_info = WindowInfo::default().set_as_child(
            container,
            &Rect {
                x: x as i32,
                y: y as i32,
                width: width as i32,
                height: height as i32,
            },
        );
        window_info.runtime_style = RuntimeStyle::ALLOY;
        let settings = BrowserSettings::default();
        let mut client = EngineClient::new();
        let browser = browser_host_create_browser_sync(
            Some(&window_info),
            Some(&mut client),
            Some(&CefString::from(url.as_str())),
            Some(&settings),
            None,
            // `None` 选全局 request context：所有标签共享 cookie 与存储。
            None,
        )
        .ok_or_else(|| "browser_host_create_browser_sync returned None".to_string())?;

        let id = browser.identifier();
        let mut devtools_registration = None;
        if let Some(host) = browser.host() {
            // CEF 从宿主视图推导可见性；被判定为遮挡的子视图会停在 hidden 状态，加载不提交。
            host.was_hidden(0);
            host.invalidate(PaintElementType::VIEW);
            devtools_registration = devtools::attach(&host);
            let handle = host.window_handle();
            if !handle.is_null() {
                apply_bounds(handle, x, y, width, height);
            }
        }

        register_tab(Tab {
            label: label.clone(),
            id,
            window_label: window_label.clone(),
            container,
            rect: (x, y, width, height),
            url: url.clone(),
            hidden: false,
            popup: false,
            adopted: true,
            browser,
            _devtools: devtools_registration,
        });
        bump_create_epoch(&label);
        tracing::info!(target: "side_browser", %label, %url, window = %window_label, "CEF side browser tab created");
        Ok(())
    })
}

/// 关闭标签（不存在时视为成功）。
pub fn close(app: &AppHandle, label: String) -> Result<(), String> {
    validate_side_label(&label)?;
    on_ui(app, move || {
        let Some(tab) = tab_ref(&label) else {
            return Ok(());
        };
        mark_host_closing(tab.id);
        // 先从注册表摘掉：前端 150ms 后会用同一个 label 重建，不能复用正在关闭的浏览器。
        unregister_tab(tab.id);
        if let Some(host) = tab.browser.host() {
            let handle = host.window_handle();
            if !handle.is_null() {
                unsafe {
                    let view = &*(handle as *const NSView);
                    view.removeFromSuperview();
                }
            }
            host.close_browser(1);
        }
        Ok(())
    })
}

pub fn list(app: &AppHandle) -> Result<Vec<SideBrowserInfo>, String> {
    on_ui(app, || {
        let mut out: Vec<SideBrowserInfo> = TABS.with(|tabs| {
            tabs.borrow()
                .iter()
                .map(|tab| SideBrowserInfo {
                    label: tab.label.clone(),
                    url: Some(tab.url.clone()),
                })
                .collect()
        });
        out.sort_by(|a, b| a.label.cmp(&b.label));
        Ok(out)
    })
}

pub fn has_tab(app: &AppHandle, label: &str) -> bool {
    let label = label.to_string();
    on_ui(app, move || Ok(tab_ref(&label).is_some())).unwrap_or(false)
}

pub fn navigate(app: &AppHandle, label: String, url: String) -> Result<(), String> {
    validate_label(&label)?;
    let parsed = validate_url(&url)?;
    let url = parsed.to_string();
    on_ui(app, move || {
        if let Some(app) = app_handle() {
            emit_page_load(&app, "started", &label, &url);
        }
        navigate_on_ui(&label, &url)
    })
}

fn navigate_on_ui(label: &str, url: &str) -> Result<(), String> {
    let tab = tab_ref(label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
    let frame = tab
        .browser
        .main_frame()
        .ok_or_else(|| format!("side browser tab has no main frame: {label}"))?;
    frame.load_url(Some(&CefString::from(url)));
    update_tab(tab.id, |tab| tab.url = url.to_string());
    Ok(())
}

pub fn reload(app: &AppHandle, label: String) -> Result<(), String> {
    validate_label(&label)?;
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        if let Some(app) = app_handle() {
            emit_page_load(&app, "started", &label, &tab.url);
        }
        tab.browser.reload();
        Ok(())
    })
}

pub fn hard_reload(app: &AppHandle, label: String) -> Result<(), String> {
    validate_label(&label)?;
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        if let Some(app) = app_handle() {
            emit_page_load(&app, "started", &label, &tab.url);
        }
        tab.browser.reload_ignore_cache();
        Ok(())
    })
}

pub fn navigate_action(app: &AppHandle, label: String, action: &str) -> Result<(), String> {
    match action {
        "reload" => reload(app, label),
        "hard_reload" => hard_reload(app, label),
        "back" | "forward" => {
            validate_label(&label)?;
            let is_back = action == "back";
            on_ui(app, move || {
                let tab = tab_ref(&label)
                    .ok_or_else(|| format!("side browser tab not found: {label}"))?;
                let can = if is_back {
                    tab.browser.can_go_back() != 0
                } else {
                    tab.browser.can_go_forward() != 0
                };
                if !can {
                    return Err("history navigation failed".to_string());
                }
                if is_back {
                    tab.browser.go_back();
                } else {
                    tab.browser.go_forward();
                }
                Ok(())
            })
        }
        _ => Err("action must be reload, hard_reload, back, or forward".into()),
    }
}

pub fn current_url(app: &AppHandle, label: String) -> Result<String, String> {
    validate_label(&label)?;
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        Ok(tab
            .browser
            .main_frame()
            .map(|frame| CefString::from(&frame.url()).to_string())
            .filter(|url| !url.is_empty())
            .unwrap_or(tab.url))
    })
}

pub fn set_bounds(
    app: &AppHandle,
    label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    validate_label(&label)?;
    on_ui(app, move || {
        set_bounds_on_ui(&label, x, y, width.max(1.0), height.max(1.0))
    })
}

fn set_bounds_on_ui(label: &str, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let tab = tab_ref(label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
    let host = tab
        .browser
        .host()
        .ok_or_else(|| format!("side browser tab has no host: {label}"))?;
    let handle = host.window_handle();
    if handle.is_null() {
        return Err(format!("side browser tab has no view: {label}"));
    }
    apply_bounds(handle, x, y, width, height);
    update_tab(tab.id, |tab| tab.rect = (x, y, width, height));
    Ok(())
}

pub fn set_visible(app: &AppHandle, label: String, visible: bool) -> Result<(), String> {
    validate_label(&label)?;
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        let host = tab
            .browser
            .host()
            .ok_or_else(|| format!("side browser tab has no host: {label}"))?;
        let handle = host.window_handle();
        if handle.is_null() {
            return Err(format!("side browser tab has no view: {label}"));
        }
        set_view_hidden(handle, !visible);
        update_tab(tab.id, |tab| tab.hidden = !visible);
        Ok(())
    })
}

/// 打开 Chromium 原生 DevTools。
pub fn open_devtools(app: &AppHandle, label: String) -> Result<(), String> {
    validate_label(&label)?;
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        let host = tab
            .browser
            .host()
            .ok_or_else(|| format!("side browser tab has no host: {label}"))?;
        host.show_dev_tools(Some(&WindowInfo::default()), None, None, None);
        Ok(())
    })
}

/// 关闭 Chromium 原生 DevTools（没有打开时是空操作）。
pub fn close_devtools(app: &AppHandle, label: String) -> Result<(), String> {
    validate_label(&label)?;
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        let host = tab
            .browser
            .host()
            .ok_or_else(|| format!("side browser tab has no host: {label}"))?;
        host.close_dev_tools();
        Ok(())
    })
}

/// 原生 DevTools 窗口现在是否开着（工具栏按钮的状态以它为准）。
pub fn devtools_open(app: &AppHandle, label: String) -> Result<bool, String> {
    validate_label(&label)?;
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        let host = tab
            .browser
            .host()
            .ok_or_else(|| format!("side browser tab has no host: {label}"))?;
        Ok(host.has_dev_tools() != 0)
    })
}

// ── 页面运行时桥（eval / call / snapshot / screenshot / cookies）────────────

/// 执行脚本并取回返回值。
///
/// 与 wry 版一样，调用方不能在主线程上调用：结果经由主线程上的 DevTools 回调送达，
/// 在主线程上等待会死锁。
pub fn eval(
    app: &AppHandle,
    label: String,
    script: String,
    timeout: Duration,
) -> Result<String, String> {
    eval_with_gesture(app, label, script, timeout, false)
}

/// `user_gesture` 只在宿主替用户动手（Agent 的 `act`）时为 true，见 [`devtools::evaluate`]。
fn eval_with_gesture(
    app: &AppHandle,
    label: String,
    script: String,
    timeout: Duration,
    user_gesture: bool,
) -> Result<String, String> {
    validate_label(&label)?;
    if script.trim().is_empty() {
        return Err("script empty".into());
    }
    if script.len() > 512_000 {
        return Err("script too large".into());
    }
    if cef::currently_on(ThreadId::UI) != 0 {
        return Err("eval must not run on the UI thread".into());
    }

    let (tx, rx) = mpsc::channel();
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        let host = tab
            .browser
            .host()
            .ok_or_else(|| format!("side browser tab has no host: {label}"))?;
        devtools::evaluate(&host, tab.id, &script, user_gesture, tx)
    })?;
    let result = devtools::wait(rx, timeout, "eval timeout")?;
    devtools::eval_result_to_string(&result)
}

/// 调用页面内运行时（`window.__GROK_BROWSER__.call`），异步方法按 runtime 的 pending 令牌轮询。
pub fn call(
    app: &AppHandle,
    label: String,
    method: String,
    params: Option<String>,
) -> Result<String, String> {
    validate_side_label(&label)?;
    // Agent 的 `act` 是替用户动手：第一次调用带用户手势，页面因此能开弹窗 / 触发下载；
    // 之后的 `poll` 是查询，不带手势。`eval` / `snapshot` / `info` 同样不带。
    let is_agent_action = method.trim() == "act";
    let mut first = true;
    let eval = |script: String, timeout: Duration| {
        let gesture = first && is_agent_action;
        first = false;
        eval_with_gesture(app, label.clone(), script, timeout, gesture)
    };
    // CEF 走原生下载，不需要 wry 那套「Agent 手势」标记。
    call_with_eval(eval, method, params, "")
}

pub fn snapshot(app: &AppHandle, label: String) -> Result<String, String> {
    eval(
        app,
        label,
        SNAPSHOT_SCRIPT.to_string(),
        Duration::from_secs(15),
    )
}

pub fn screenshot(
    app: &AppHandle,
    label: String,
    reference: Option<String>,
    selector: Option<String>,
    max_size: Option<u32>,
) -> Result<SideBrowserScreenshot, String> {
    validate_side_label(&label)?;
    if reference.is_none() && selector.is_none() {
        if let Ok(bytes) = capture_png(app, &label) {
            let (width, height) = png_size(&bytes).unwrap_or((0, 0));
            return save_screenshot(bytes, width, height, "native");
        }
    }
    let params = json!({"ref": reference, "selector": selector, "maxSize": max_size});
    let result = call(app, label, "screenshot".into(), Some(params.to_string()))?;
    let value: Value = serde_json::from_str(&result)
        .map_err(|error| format!("runtime returned invalid JSON: {error}"))?;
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

fn capture_png(app: &AppHandle, label: &str) -> Result<Vec<u8>, String> {
    if cef::currently_on(ThreadId::UI) != 0 {
        return Err("screenshot must not run on the UI thread".into());
    }
    let (tx, rx) = mpsc::channel();
    let label = label.to_string();
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        let host = tab
            .browser
            .host()
            .ok_or_else(|| format!("side browser tab has no host: {label}"))?;
        devtools::capture_screenshot(&host, tab.id, tx)
    })?;
    let result = devtools::wait(rx, Duration::from_secs(10), "screenshot timeout")?;
    let encoded = result
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| "devtools screenshot returned no data".to_string())?;
    base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded)
        .map_err(|_| "devtools screenshot contained invalid PNG data".to_string())
}

/// 读 PNG 的 IHDR，取宽高。
fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
    let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
    Some((width, height))
}

pub fn clear_cookies(app: &AppHandle, label: String) -> Result<SideBrowserClearCookies, String> {
    validate_side_label(&label)?;
    if cef::currently_on(ThreadId::UI) != 0 {
        return Err("clear cookies must not run on the UI thread".into());
    }
    let (tx, rx) = mpsc::channel();
    on_ui(app, move || {
        let tab = tab_ref(&label).ok_or_else(|| format!("side browser tab not found: {label}"))?;
        let host = tab
            .browser
            .host()
            .ok_or_else(|| format!("side browser tab has no host: {label}"))?;
        devtools::clear_cookies(&host, tab.id, tx)
    })?;
    devtools::wait(rx, Duration::from_secs(10), "clear cookies timeout")?;
    Ok(SideBrowserClearCookies {
        cleared: true,
        scope: "cookies".into(),
        note: None,
    })
}

#[cfg(test)]
mod tests {
    use super::browser_process_switches;

    #[test]
    fn browser_process_switches_use_mock_keychain() {
        assert!(
            browser_process_switches("").contains(&"use-mock-keychain"),
            "the browser process must disable the macOS Keychain-backed OSCrypt"
        );
    }

    #[test]
    fn non_browser_processes_keep_their_command_line() {
        assert!(
            ["renderer", "gpu-process", "utility"]
                .into_iter()
                .all(|process_type| browser_process_switches(process_type).is_empty()),
            "non-browser processes must not receive browser-only switches"
        );
    }
}
