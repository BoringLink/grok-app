//! Side-browser download takeover (generic; not ChatCut-only).
//!
//! ## What is generic vs site-specific
//!
//! | Path | Trigger (any site) | Host action |
//! |------|--------------------|-------------|
//! | `blob:` / `data:` | injected JS hooks | FileReader → save dialog → write |
//! | `http(s)` + `download` / iframe / file-like URL | same hooks | reqwest → save dialog → stream |
//! | Authenticated API (e.g. ChatCut) | same hooks | WebView **cookies** on first hop, then public redirect (S3) **without** cookies |
//!
//! ChatCut is only special in that `/api/.../download` needs session cookies and
//! 302s to a short-lived S3 URL. Public CDN / static files need no cookies.
//!
//! ```text
//! page click / a[download] / hidden iframe
//!        │
//!        ▼
//!   JS interceptor (injected, any origin)
//!        │
//!   ┌────┴────────────────────┐
//!   │                         │
//! http(s) URL              blob: / data:
//!   │                         │
//!   ▼                         ▼
//! title + sbdl GET       FileReader → base64 in page
//!        │                    │
//!        └──────────┬─────────┘
//!                   ▼
//!            native save dialog
//!                   ▼
//!         Rust write / stream to path
//! ```

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use base64::Engine;
use parking_lot::Mutex;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, UriSchemeResponder};

use crate::side_browser_host::{
    emit_download_payload, sanitize_filename, system_downloads_dir, SideBrowserDownloadPayload,
};
use crate::side_browser_wry::{has_explicit_save_intent, note_download_intent, note_user_gesture};

const TITLE_BLOB_PREFIX: &str = "__GROK_SBDL__";
const TITLE_URL_PREFIX: &str = "__GROK_DL_URL__";
const TITLE_INTENT_PREFIX: &str = "__GROK_DL_INTENT__";
const TITLE_GESTURE_PREFIX: &str = "__GROK_DL_GESTURE__";
/// 响应其实是页面而不是文件（登录 / 授权页）：不算下载失败，也不弹保存框。
const NOT_A_DOWNLOAD: &str = "not-a-download";

/// 下载桥请求的来源：决定「响应其实是页面」时能不能退回成一次普通导航。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DownloadSource {
    /// 用户点了 `<a download>` / 脚本 `a.click()`。
    Anchor,
    /// 页面插入的隐藏 iframe（下载回退）。
    Iframe,
    /// 旧版 polyfill 没带来源字段。
    Unknown,
}

impl DownloadSource {
    fn parse(raw: &str) -> Self {
        match raw.trim() {
            "anchor" => Self::Anchor,
            "iframe" => Self::Iframe,
            _ => Self::Unknown,
        }
    }
}

/// 响应是不是「页面」而不是文件：HTML / XML 文档且没有 `Content-Disposition: attachment`。
///
/// 登录页、授权页、错误页都属于这一类。bing 的静默登录 iframe 走下载桥时，宿主跟着 302 一路
/// 取到 `login.live.com/oauth20_authorize.srf` 的 HTML，然后把它当文件弹保存框——这条守卫
/// 拦的就是它。
fn is_document_response(headers: &reqwest::header::HeaderMap) -> bool {
    let attachment = headers
        .get(reqwest::header::CONTENT_DISPOSITION)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().contains("attachment"));
    if attachment {
        return false;
    }
    let Some(content_type) = headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        mime.as_str(),
        "text/html" | "application/xhtml+xml" | "text/xml" | "application/xml"
    )
}
const MAX_BLOB_BYTES: usize = 1_500 * 1024 * 1024;
const PULL_CHUNK_B64: usize = 512 * 1024;
const MAX_HTTP_DOWNLOAD_BYTES: u64 = 1_500 * 1024 * 1024;

#[cfg_attr(not(test), allow(dead_code))]
/// Dedupe concurrent title + Image signals for the same blob id / url.
static INFLIGHT: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

pub fn is_download_signal_title(title: &str) -> bool {
    title.starts_with(TITLE_BLOB_PREFIX)
        || title.starts_with(TITLE_URL_PREFIX)
        || title.starts_with(TITLE_INTENT_PREFIX)
        || title.starts_with(TITLE_GESTURE_PREFIX)
}

/// Handle `document.title` signals from the polyfill.
pub fn handle_title_signal(app: &AppHandle, webview_label: &str, title: &str) {
    // 原生下载门槛：页面在真实手势下声明导航目标 / 手势，宿主据此放行 on_download。
    if let Some(rest) = title.strip_prefix(TITLE_INTENT_PREFIX) {
        let rest = rest.strip_prefix('|').unwrap_or(rest);
        note_download_intent(webview_label, rest);
        return;
    }
    if title.starts_with(TITLE_GESTURE_PREFIX) {
        note_user_gesture(webview_label);
        return;
    }
    // 下载桥信号（页面自己也能写 document.title）只在有明确保存意图时执行：没有用户手势
    // 就不弹保存框、不落盘，页面自己的请求按浏览器自然行为处理。
    if !has_save_intent(webview_label, "title signal") {
        return;
    }
    if let Some(rest) = title.strip_prefix(TITLE_URL_PREFIX) {
        let rest = rest.strip_prefix('|').unwrap_or(rest);
        let Some((name, url, source)) = parse_url_signal(rest) else {
            return;
        };
        spawn_http_download(
            app,
            webview_label,
            url.to_string(),
            sanitize_filename(name),
            source,
        );
        return;
    }

    let rest = match title.strip_prefix(TITLE_BLOB_PREFIX) {
        Some(r) if r.starts_with('|') => &r[1..],
        _ => return,
    };
    let mut parts = rest.splitn(3, '|');
    let id = match parts.next() {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => return,
    };
    let b64_len: usize = match parts.next().and_then(|s| s.parse().ok()) {
        Some(n) => n,
        None => return,
    };
    let file_name = sanitize_filename(parts.next().unwrap_or("download.bin"));
    spawn_blob_pull(app, webview_label, id, b64_len, file_name);
}

/// 这个 WebView 最近有没有真实的保存意图（页面 trusted 手势，或 Agent 的 `act` / `eval`）。
///
/// 页面可以自己写 `document.title` 或直接请求 `sbdl://`，所以下载桥不能只信信号本身。
fn has_save_intent(label: &str, origin: &str) -> bool {
    if has_explicit_save_intent(label) {
        return true;
    }
    tracing::info!(
        target: "side_browser",
        %label,
        origin,
        "download bridge signal dropped (no explicit save intent)"
    );
    false
}

/// 解析 `__GROK_DL_URL__` 标题的剩余部分：`{fileName}|{url}|{source}`。
///
/// url 里极少出现 `|`；来源只认结尾的 `anchor` / `iframe` 两个词，没有来源字段时按旧格式处理。
fn parse_url_signal(rest: &str) -> Option<(&str, &str, DownloadSource)> {
    let (name, rest) = rest.split_once('|')?;
    let (url, source) = match rest.rsplit_once('|') {
        Some((url, source)) if matches!(source, "anchor" | "iframe") => {
            (url, DownloadSource::parse(source))
        }
        _ => (rest, DownloadSource::Unknown),
    };
    Some((name, url, source))
}

fn try_begin(key: String) -> bool {
    INFLIGHT.lock().insert(key)
}

fn end_inflight(key: &str) {
    INFLIGHT.lock().remove(key);
}

fn spawn_blob_pull(
    app: &AppHandle,
    webview_label: &str,
    id: String,
    b64_len: usize,
    file_name: String,
) {
    if b64_len == 0 || b64_len > MAX_BLOB_BYTES * 4 / 3 + 64 {
        tracing::warn!(
            target: "side_browser",
            %webview_label,
            b64_len,
            "blob pull rejected (size)"
        );
        return;
    }
    let key = format!("blob:{webview_label}:{id}");
    if !try_begin(key.clone()) {
        tracing::debug!(target: "side_browser", %id, "blob pull already in flight");
        return;
    }

    tracing::info!(
        target: "side_browser",
        %webview_label,
        %id,
        %file_name,
        b64_len,
        "blob pull start"
    );

    emit_download_payload(
        app,
        SideBrowserDownloadPayload {
            phase: "requested".into(),
            label: webview_label.to_string(),
            url: format!("blob-download:{file_name}"),
            path: None,
            success: None,
            file_name: Some(file_name.clone()),
        },
    );

    let app = app.clone();
    let label = webview_label.to_string();
    let id_for_thread = id.clone();
    let _ = std::thread::Builder::new()
        .name("sbdl-blob-pull".into())
        .spawn(move || {
            let result = pull_blob_and_save(&app, &label, &id_for_thread, b64_len, &file_name);
            end_inflight(&key);
            match result {
                Ok(path) => finish_ok(&app, &label, &file_name, path),
                Err(e) if e == "cancelled" => {
                    emit_download_payload(
                        &app,
                        SideBrowserDownloadPayload {
                            phase: "cancelled".into(),
                            label: label.clone(),
                            url: format!("blob-download:{file_name}"),
                            path: None,
                            success: Some(false),
                            file_name: Some(file_name),
                        },
                    );
                }
                Err(e) => finish_err(&app, &label, &file_name, &e, Some(&id_for_thread)),
            }
        });
}

fn spawn_http_download(
    app: &AppHandle,
    webview_label: &str,
    url: String,
    file_name: String,
    source: DownloadSource,
) {
    let url = url.trim().to_string();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        tracing::warn!(target: "side_browser", %url, "http download rejected (scheme)");
        return;
    }
    // Signed S3 URLs can be long (query + security token).
    if url.len() > 32_000 {
        tracing::warn!(target: "side_browser", len = url.len(), "http download rejected (url too long)");
        return;
    }

    // Dedupe by render/download path (ignore query noise).
    let dedupe_key = url.split('?').next().unwrap_or(&url).to_string();
    let key = format!("url:{webview_label}:{dedupe_key}");
    if !try_begin(key.clone()) {
        tracing::info!(
            target: "side_browser",
            %webview_label,
            "http download already in progress — wait for current transfer"
        );
        return;
    }

    // Prefer filename embedded in signed S3 query (ChatCut export).
    let mut file_name = file_name;
    if file_name == "download.bin" || file_name == "download" {
        if let Some(n) = filename_from_url_query(&url) {
            file_name = n;
        }
    }

    tracing::info!(
        target: "side_browser",
        %webview_label,
        %file_name,
        source = ?source,
        url = %url.chars().take(120).collect::<String>(),
        "http download start (Rust reqwest)"
    );

    emit_download_payload(
        app,
        SideBrowserDownloadPayload {
            phase: "requested".into(),
            label: webview_label.to_string(),
            url: url.clone(),
            path: None,
            success: None,
            file_name: Some(file_name.clone()),
        },
    );

    let app = app.clone();
    let label = webview_label.to_string();
    let _ = std::thread::Builder::new()
        .name("sbdl-http-dl".into())
        .spawn(move || {
            let result = http_download_to_downloads(&app, &label, &url, &file_name, source);
            end_inflight(&key);
            match result {
                Ok(path) => finish_ok(&app, &label, &file_name, path),
                Err(e) if e == "cancelled" => {
                    emit_download_payload(
                        &app,
                        SideBrowserDownloadPayload {
                            phase: "cancelled".into(),
                            label: label.clone(),
                            url: url.clone(),
                            path: None,
                            success: Some(false),
                            file_name: Some(file_name),
                        },
                    );
                }
                // 响应是页面而不是文件：不是失败，不弹保存框，也不发失败提示。
                Err(e) if e == NOT_A_DOWNLOAD => {
                    tracing::info!(
                        target: "side_browser",
                        %label,
                        url = %url.chars().take(120).collect::<String>(),
                        "http download dropped (response is a page, not a file)"
                    );
                }
                Err(e) => finish_err(&app, &label, &file_name, &e, None),
            }
        });
}

/// Native save dialog (suggested name). `None` = user cancelled.
fn pick_save_path(app: &AppHandle, webview_label: &str, suggested: &str) -> Option<PathBuf> {
    let suggested = sanitize_filename(suggested);
    let mut dlg = rfd::FileDialog::new()
        .set_title("Save file / 保存文件")
        .set_file_name(&suggested);

    // Prefer the hosting window so the sheet appears above the child webview.
    if let Some(wv) = app.get_webview(webview_label) {
        let win = wv.window();
        dlg = dlg.set_parent(&win);
    } else if let Some(win) = app.get_window("main") {
        dlg = dlg.set_parent(&win);
    }

    // Default directory: system Downloads (user can still navigate away).
    let dl = system_downloads_dir();
    if dl.is_dir() {
        dlg = dlg.set_directory(&dl);
    }

    tracing::info!(
        target: "side_browser",
        %webview_label,
        %suggested,
        "save dialog open"
    );
    let chosen = dlg.save_file();
    if chosen.is_none() {
        tracing::info!(target: "side_browser", %webview_label, "save dialog cancelled");
    }
    chosen
}

/// Build Cookie header from the side-browser WebView store (HTTP-only included).
fn cookie_header_for_download(app: &AppHandle, label: &str, url: &str) -> Option<String> {
    let wv = app.get_webview(label)?;
    let mut jar: Vec<(String, String)> = Vec::new();

    let mut try_url = |u: &str| {
        if let Ok(parsed) = url::Url::parse(u) {
            if let Ok(cookies) = wv.cookies_for_url(parsed) {
                for c in cookies {
                    let name = c.name().to_string();
                    let value = c.value().to_string();
                    if name.is_empty() {
                        continue;
                    }
                    if !jar.iter().any(|(n, _)| n == &name) {
                        jar.push((name, value));
                    }
                }
            }
        }
    };

    try_url(url);
    // ChatCut: page on app.* API on api.*
    if let Ok(parsed) = url::Url::parse(url) {
        if let Some(host) = parsed.host_str() {
            if host.contains("chatcut") {
                try_url("https://api.chatcut.io/");
                try_url("https://app.chatcut.io/");
                try_url("https://www.chatcut.io/");
            }
            // Always try origin root
            let origin = format!("{}://{}/", parsed.scheme(), host);
            try_url(&origin);
        }
    }

    if jar.is_empty() {
        // Last resort: all cookies in the store (can be large; filter to chatcut hosts).
        if let Ok(all) = wv.cookies() {
            for c in all {
                let domain = c.domain().unwrap_or("").to_string();
                if domain.contains("chatcut") || url.contains(domain.trim_start_matches('.')) {
                    let name = c.name().to_string();
                    let value = c.value().to_string();
                    if !name.is_empty() && !jar.iter().any(|(n, _)| n == &name) {
                        jar.push((name, value));
                    }
                }
            }
        }
    }

    if jar.is_empty() {
        return None;
    }
    Some(
        jar.into_iter()
            .map(|(n, v)| format!("{n}={v}"))
            .collect::<Vec<_>>()
            .join("; "),
    )
}

/// Parse `response-content-disposition` / `filename` from a signed URL query.
fn filename_from_url_query(url: &str) -> Option<String> {
    let u = url::Url::parse(url).ok()?;
    for (k, v) in u.query_pairs() {
        let key = k.to_ascii_lowercase();
        if key == "response-content-disposition" || key == "filename" {
            // attachment; filename*=UTF-8''%E6%96%B0...
            if let Some(n) = parse_content_disposition_filename(&v) {
                // ChatCut double-encodes filename* value
                let n = urlencoding_decode(&n).unwrap_or(n);
                let n = urlencoding_decode(&n).unwrap_or(n);
                return Some(sanitize_filename(&n));
            }
            if key == "filename" {
                return Some(sanitize_filename(&v));
            }
        }
    }
    // path segment fallback
    u.path_segments()
        .and_then(|mut s| s.next_back())
        .map(|s| s.to_string())
        .filter(|s| s.contains('.') && s != "download" && s != "out.mp4")
        .map(|s| sanitize_filename(&s))
}

fn finish_ok(app: &AppHandle, label: &str, file_name: &str, path: PathBuf) {
    tracing::info!(
        target: "side_browser",
        %label,
        path = %path.display(),
        "download saved"
    );
    crate::path_scope::grant_path(&path);
    let path_s = path.display().to_string();
    // Shared reveal: macOS open -R / Windows explorer /select / Linux ShowItems.
    // Do not use process_util::command (CREATE_NO_WINDOW breaks explorer select).
    let _ = crate::process_util::reveal_in_file_manager(&path);
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(file_name)
        .to_string();
    emit_download_payload(
        app,
        SideBrowserDownloadPayload {
            phase: "finished".into(),
            label: label.to_string(),
            url: format!("download:{name}"),
            path: Some(path_s),
            success: Some(true),
            file_name: Some(name),
        },
    );
}

fn finish_err(app: &AppHandle, label: &str, file_name: &str, err: &str, blob_id: Option<&str>) {
    tracing::warn!(target: "side_browser", %label, error = %err, "download failed");
    if let Some(id) = blob_id {
        let id_js = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".into());
        let cleanup = format!(
            r#"(function(){{try{{delete window.__grokSbdlData[{id_js}];}}catch(e){{}}}})()"#
        );
        let _ = crate::side_browser_host::eval(app, label.to_string(), cleanup);
    }
    emit_download_payload(
        app,
        SideBrowserDownloadPayload {
            phase: "finished".into(),
            label: label.to_string(),
            url: format!("download:{file_name}"),
            path: None,
            success: Some(false),
            file_name: Some(file_name.to_string()),
        },
    );
}

/// 把「其实是页面」的下载目标当普通导航打开：用户点的是链接，只是它跳到了登录页。
fn open_page_in_webview(app: &AppHandle, webview_label: &str, url: &str) {
    let Ok(parsed) = url::Url::parse(url) else {
        return;
    };
    let Some(webview) = app.get_webview(webview_label) else {
        return;
    };
    crate::side_browser_host::emit_page_load(app, "started", webview_label, url);
    if let Err(e) = webview.navigate(parsed) {
        tracing::warn!(
            target: "side_browser",
            %webview_label,
            error = %e,
            "page navigation failed"
        );
    }
}

/// Rust-owned HTTP(S) download — no WebView CORS.
///
/// **Do not** auto-follow redirects while holding session cookies: reqwest would
/// forward `Cookie` to CDN/S3. Instead: cookies are re-read per hop for the hop's own
/// host (never carried across sites), and public object stores get none. Save path via
/// native dialog.
fn http_download_to_downloads(
    app: &AppHandle,
    webview_label: &str,
    url: &str,
    file_name: &str,
    source: DownloadSource,
) -> Result<PathBuf, String> {
    let start_url = url.to_string();
    let mut file_name = file_name.to_string();
    if let Some(n) = filename_from_url_query(&start_url) {
        if file_name == "download.bin" || file_name == "download" {
            file_name = n;
        }
    }
    let app = app.clone();
    let webview_label = webview_label.to_string();

    tauri::async_runtime::block_on(async move {
        // HTTP/1.1 only: some long presigned S3 URLs misbehave under h2.
        let client = crate::proxy::apply_to_reqwest(reqwest::Client::builder())
            .timeout(Duration::from_secs(300))
            .connect_timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .http1_only()
            .build()
            .map_err(|e| format!("client: {e}"))?;

        let ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

        let mut current = start_url;
        let mut name = file_name;

        for hop in 0..8 {
            let host_l = url::Url::parse(&current)
                .ok()
                .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
                .unwrap_or_default();
            // Public object stores / CDNs: never forward first-party session cookies.
            let host_is_object_store = host_l.contains("amazonaws.com")
                || host_l.contains(".s3.")
                || host_l.contains("cloudfront.net")
                || host_l.contains("r2.cloudflarestorage.com")
                || host_l.contains("blob.core.windows.net")
                || host_l.contains("storage.googleapis.com");
            // 每一跳按**当前**目标重新取 cookie：登录 / 授权跳转是跨站的，把第一跳的会话
            // cookie 原样转发过去等于把凭据交给第三方（bing → login.live.com 就是这条）。
            let hop_cookie = if host_is_object_store {
                None
            } else {
                cookie_header_for_download(&app, &webview_label, &current)
            };
            let send_cookie = hop_cookie.is_some();

            let mut req = client.get(&current).header(reqwest::header::USER_AGENT, ua);
            // Minimal headers on signed object URLs (often only `host` is signed).
            if !host_is_object_store {
                req = req.header(reqwest::header::ACCEPT, "*/*");
            }
            if let Some(ref cookie) = hop_cookie {
                req = req.header(reqwest::header::COOKIE, cookie);
            }

            tracing::info!(
                target: "side_browser",
                hop,
                url_len = current.len(),
                url = %current.chars().take(160).collect::<String>(),
                with_cookie = send_cookie,
                "http download hop"
            );

            let response = req
                .send()
                .await
                .map_err(|e| format!("request hop{hop}: {e}"))?;
            let status = response.status();
            tracing::info!(
                target: "side_browser",
                hop,
                %status,
                "http download response headers"
            );

            if status.is_redirection() {
                let loc = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| format!("HTTP {status} without Location"))?;
                let next = url::Url::parse(&current)
                    .ok()
                    .and_then(|base| base.join(loc).ok())
                    .map(|u| u.to_string())
                    .unwrap_or_else(|| loc.to_string());
                if let Some(n) = filename_from_url_query(&next) {
                    name = n;
                }
                tracing::info!(
                    target: "side_browser",
                    hop,
                    next_len = next.len(),
                    next = %next.chars().take(160).collect::<String>(),
                    "http download redirect"
                );
                drop(response);
                current = next;
                continue;
            }

            if !status.is_success() {
                return Err(format!("HTTP {status} at hop {hop}"));
            }

            // 响应是页面而不是文件：登录 / 授权页被当文件保存，就是 bing OAuth 保存框的来源。
            // 用户直接点 `<a download>` 且没有被重定向时，仍然尊重这次下载意图。
            if is_document_response(response.headers())
                && !(source == DownloadSource::Anchor && hop == 0)
            {
                tracing::info!(
                    target: "side_browser",
                    %webview_label,
                    hop,
                    source = ?source,
                    url = %current.chars().take(160).collect::<String>(),
                    "http download refused (response is a page, not a file)"
                );
                if source == DownloadSource::Anchor {
                    // 链接其实指向一个页面：按普通导航打开，用户看到登录页，而不是拿到一个 HTML 文件。
                    open_page_in_webview(&app, &webview_label, &current);
                }
                return Err(NOT_A_DOWNLOAD.into());
            }

            if let Some(cd) = response.headers().get(reqwest::header::CONTENT_DISPOSITION) {
                if let Ok(s) = cd.to_str() {
                    if let Some(n) = parse_content_disposition_filename(s) {
                        name = sanitize_filename(&n);
                    }
                }
            }
            if let Some(n) = filename_from_url_query(&current) {
                if name == "download.bin" || name == "download" || name == "out.mp4" {
                    name = n;
                }
            }

            let content_len = response.content_length();
            if let Some(len) = content_len {
                if len > MAX_HTTP_DOWNLOAD_BYTES {
                    return Err(format!("too large: {len} bytes"));
                }
            }

            // Ask user where to save (after we know the final name from headers/URL).
            // Do this before streaming so cancel doesn't waste a full transfer…
            // (S3 signed URLs may expire if the user waits too long on the dialog.)
            let dest = match pick_save_path(&app, &webview_label, &name) {
                Some(p) => p,
                None => return Err("cancelled".into()),
            };
            if let Some(parent) = dest.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            crate::path_scope::grant_path(&dest);

            tracing::info!(
                target: "side_browser",
                hop,
                content_len = ?content_len,
                %name,
                dest = %dest.display(),
                "http download reading body (stream → chosen path)"
            );

            let mut tmp_os = dest.as_os_str().to_os_string();
            tmp_os.push(".part");
            let tmp = PathBuf::from(tmp_os);

            {
                use futures_util::StreamExt;
                use std::io::Write as _;
                let mut stream = response.bytes_stream();
                let mut file =
                    std::fs::File::create(&tmp).map_err(|e| format!("create part: {e}"))?;
                let mut written: u64 = 0;
                let mut last_log: u64 = 0;
                let mut first = true;
                while let Some(chunk) = stream.next().await {
                    let chunk = chunk.map_err(|e| format!("stream: {e}"))?;
                    if first {
                        first = false;
                        tracing::info!(
                            target: "side_browser",
                            first_chunk = chunk.len(),
                            "http download first byte"
                        );
                    }
                    file.write_all(&chunk)
                        .map_err(|e| format!("write part: {e}"))?;
                    written += chunk.len() as u64;
                    if written > MAX_HTTP_DOWNLOAD_BYTES {
                        let _ = std::fs::remove_file(&tmp);
                        return Err("too large".into());
                    }
                    if written - last_log >= 2 * 1024 * 1024 {
                        last_log = written;
                        tracing::info!(
                            target: "side_browser",
                            written,
                            content_len = ?content_len,
                            "http download progress"
                        );
                    }
                }
                file.flush().map_err(|e| format!("flush part: {e}"))?;
                if written == 0 {
                    let _ = std::fs::remove_file(&tmp);
                    return Err("empty body".into());
                }
                tracing::info!(
                    target: "side_browser",
                    written,
                    %name,
                    "http download body ok"
                );
            }

            std::fs::rename(&tmp, &dest).or_else(|_| {
                std::fs::copy(&tmp, &dest)
                    .map(|_| {
                        let _ = std::fs::remove_file(&tmp);
                    })
                    .map_err(|e| format!("finalize: {e}"))
            })?;
            return Ok(dest);
        }

        Err("too many redirects".into())
    })
}

fn parse_content_disposition_filename(cd: &str) -> Option<String> {
    // attachment; filename*=UTF-8''%E6%96%B0...  or filename="clip.mp4"
    for part in cd.split(';') {
        let p = part.trim();
        let lower = p.to_ascii_lowercase();
        if lower.starts_with("filename*=") {
            let rest = p.split_once('=')?.1.trim().trim_matches('"');
            // UTF-8''percent-encoded  OR charset'lang'value
            let encoded = rest.split_once("''").map(|(_, e)| e).unwrap_or(rest);
            let mut name = urlencoding_decode(encoded).unwrap_or_else(|| encoded.to_string());
            // ChatCut double-encodes in signed URL query
            if name.contains('%') {
                name = urlencoding_decode(&name).unwrap_or(name);
            }
            if !name.is_empty() {
                return Some(name);
            }
        }
        if lower.starts_with("filename=") && !lower.starts_with("filename*=") {
            let rest = p.split_once('=')?.1.trim().trim_matches('"');
            if !rest.is_empty() {
                return Some(rest.to_string());
            }
        }
    }
    None
}

fn pull_blob_and_save(
    app: &AppHandle,
    label: &str,
    id: &str,
    b64_len: usize,
    file_name: &str,
) -> Result<PathBuf, String> {
    let id_js = serde_json::to_string(id).map_err(|e| e.to_string())?;
    let mut b64 = String::with_capacity(b64_len + 8);
    let mut offset = 0usize;
    while offset < b64_len {
        let end = (offset + PULL_CHUNK_B64).min(b64_len);
        let script = format!(
            r#"(function(){{
  try {{
    var d = window.__grokSbdlData && window.__grokSbdlData[{id}];
    if (!d || typeof d !== 'string') return '';
    return d.substring({offset},{end});
  }} catch (e) {{ return ''; }}
}})()"#,
            id = id_js,
            offset = offset,
            end = end,
        );
        let raw = crate::side_browser_host::eval(app, label.to_string(), script)?;
        let chunk = decode_eval_string_result(&raw);
        if chunk.is_empty() && end > offset {
            return Err(format!(
                "empty chunk at {offset}..{end} (raw starts {:?})",
                raw.chars().take(48).collect::<String>()
            ));
        }
        b64.push_str(&chunk);
        offset = end;
    }

    let cleanup = format!(
        r#"(function(){{try{{delete window.__grokSbdlData[{id}];}}catch(e){{}}}})()"#,
        id = id_js
    );
    let _ = crate::side_browser_host::eval(app, label.to_string(), cleanup);

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("base64: {e}"))?;
    if bytes.is_empty() {
        return Err("empty payload".into());
    }
    if bytes.len() > MAX_BLOB_BYTES {
        return Err("too large".into());
    }

    let dest = match pick_save_path(app, label, file_name) {
        Some(p) => p,
        None => return Err("cancelled".into()),
    };
    if let Some(parent) = dest.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    write_all_atomic(&dest, &bytes)?;
    crate::path_scope::grant_path(&dest);
    Ok(dest)
}

fn decode_eval_string_result(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() || t == "null" || t == "undefined" {
        return String::new();
    }
    if let Ok(s) = serde_json::from_str::<String>(t) {
        return s;
    }
    t.trim_matches('"').to_string()
}

/// Injected interceptor.
///
/// ChatCut `Xx(url, filename)`:
/// - same-origin / blob / data → `<a download>` + click (then revokeObjectURL)
/// - cross-origin → **hidden iframe** (our old a-only hooks missed this)
///
/// Auth: same-origin API download needs cookies → fetch in-page with
/// `credentials:"include"`, then FileReader bridge. Cross-origin falls back to
/// Rust reqwest (signed CDN URLs usually work without cookies).
///
/// **接管门槛**（否则页面一打开就弹保存框）：本页必须有过真实用户手势；元素拾取期间
/// 不接管；页面内运行时自己插入的 DevTools 端点元素（`data-grok-browser="1"`）豁免；
/// iframe 只在 URL 像文件 / 下载接口时接管（OAuth、埋点、广告 iframe 放行）；
/// 锚点只在点击 / `a.click()` 时接管，插入 DOM 不再触发。
pub fn blob_download_polyfill(label: &str) -> String {
    let label_js = serde_json::to_string(label).unwrap_or_else(|_| "\"resource-browser\"".into());
    // 脚本原文放在 scripts/ 下，宿主只替换标签占位符；这样它能像页面内运行时一样
    // 被 jsdom 单测覆盖（src/lib/sideBrowserDownloadPolyfill.test.ts）。
    include_str!("../../scripts/side-browser-download-polyfill.js")
        .replace("__GROK_SBDL_LABEL__", &label_js)
}

/// Non-blocking polyfill inject.
pub fn install_hook(app: &AppHandle, label: String) -> Result<(), String> {
    let t = label.trim();
    if t.is_empty() {
        return Err("label empty".into());
    }
    let wv = app
        .get_webview(t)
        .ok_or_else(|| format!("side browser webview not found: {t}"))?;
    let script = blob_download_polyfill(t);
    wv.eval(script)
        .map_err(|e| format!("install download polyfill: {e}"))?;
    tracing::debug!(target: "side_browser", label = %t, "download polyfill eval scheduled");
    Ok(())
}

// ── custom protocol: GET notify (Image/beacon) + optional POST body ─────

fn cors_headers(builder: tauri::http::response::Builder) -> tauri::http::response::Builder {
    builder
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "POST, OPTIONS, GET")
        .header(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "Content-Type, X-Grok-Filename, X-Grok-Label, Content-Length",
        )
        .header(header::ACCESS_CONTROL_MAX_AGE, "86400")
}

fn json_response(status: StatusCode, body: &str) -> Response<Vec<u8>> {
    cors_headers(
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8"),
    )
    .body(body.as_bytes().to_vec())
    .unwrap_or_else(|_| {
        Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .body(b"{}".to_vec())
            .expect("response")
    })
}

fn query_param(url: &str, key: &str) -> Option<String> {
    let q = url.split_once('?')?.1;
    for pair in q.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next()?;
        let v = it.next().unwrap_or("");
        if k == key {
            return Some(urlencoding_decode(v).unwrap_or_else(|| v.replace('+', " ")));
        }
    }
    None
}

fn urlencoding_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let h = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
                let b = u8::from_str_radix(h, 16).ok()?;
                out.push(b);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn write_all_atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    let mut f = std::fs::File::create(path).map_err(|e| format!("create: {e}"))?;
    f.write_all(data).map_err(|e| format!("write: {e}"))?;
    f.flush().map_err(|e| format!("flush: {e}"))?;
    Ok(())
}

pub fn dispatch_async(
    app: AppHandle,
    webview_label: String,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if let Err(e) = std::thread::Builder::new()
        .name("sbdl-proto".into())
        .spawn(move || {
            let response = handle_protocol(&app, &webview_label, request);
            responder.respond(response);
        })
    {
        tracing::warn!(error = %e, "sbdl spawn failed");
    }
}

fn handle_protocol(
    app: &AppHandle,
    webview_label: &str,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let method = request.method().clone();
    let uri = request.uri().to_string();
    tracing::info!(
        target: "side_browser",
        %method,
        uri = %uri,
        label = %webview_label,
        "sbdl protocol hit"
    );

    if method == Method::OPTIONS {
        return cors_headers(Response::builder().status(StatusCode::NO_CONTENT))
            .body(Vec::new())
            .unwrap_or_else(|_| json_response(StatusCode::NO_CONTENT, ""));
    }

    if method == Method::GET {
        let path = request.uri().path();
        // 只认发起请求的 WebView：页面自报的 `label` 可以指向别的标签。
        let label = webview_label;

        // Image/beacon notify: blob ready for eval pull
        if path.ends_with("/ready") || path.contains("ready") {
            if !has_save_intent(label, "protocol /ready") {
                return json_response(StatusCode::OK, r#"{"ok":false,"dropped":"no-save-intent"}"#);
            }
            let id = query_param(&uri, "id").unwrap_or_default();
            let len: usize = query_param(&uri, "len")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let name = query_param(&uri, "name").unwrap_or_else(|| "download.bin".into());
            if !id.is_empty() && len > 0 {
                spawn_blob_pull(app, label, id, len, sanitize_filename(&name));
            }
            return json_response(StatusCode::OK, r#"{"ok":true,"queued":"blob"}"#);
        }

        // Image/beacon notify: http(s) URL for Rust download
        if path.ends_with("/url") || path.contains("/url") {
            if !has_save_intent(label, "protocol /url") {
                return json_response(StatusCode::OK, r#"{"ok":false,"dropped":"no-save-intent"}"#);
            }
            let name = query_param(&uri, "name").unwrap_or_else(|| "download.bin".into());
            let url = query_param(&uri, "u").unwrap_or_default();
            let source = DownloadSource::parse(&query_param(&uri, "src").unwrap_or_default());
            if !url.is_empty() {
                spawn_http_download(app, label, url, sanitize_filename(&name), source);
            }
            return json_response(StatusCode::OK, r#"{"ok":true,"queued":"url"}"#);
        }

        return json_response(StatusCode::OK, r#"{"ok":true,"pong":true}"#);
    }

    if method != Method::POST {
        return json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            r#"{"ok":false,"error":"method"}"#,
        );
    }

    // POST body path (if a page can reach it)
    let body = request.body();
    if body.is_empty() {
        return json_response(StatusCode::BAD_REQUEST, r#"{"ok":false,"error":"empty"}"#);
    }
    if body.len() > MAX_BLOB_BYTES {
        return json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            r#"{"ok":false,"error":"too large"}"#,
        );
    }
    let label = webview_label;
    if !has_save_intent(label, "protocol POST") {
        return json_response(StatusCode::OK, r#"{"ok":false,"dropped":"no-save-intent"}"#);
    }
    let name = query_param(&uri, "name")
        .map(|s| sanitize_filename(&s))
        .unwrap_or_else(|| "download.bin".into());
    let Some(dest) = pick_save_path(app, label, &name) else {
        return json_response(StatusCode::OK, r#"{"ok":false,"cancelled":true}"#);
    };
    if let Some(parent) = dest.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(e) = write_all_atomic(&dest, body) {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!(r#"{{"ok":false,"error":"{e}"}}"#),
        );
    }
    finish_ok(app, label, &name, dest.clone());
    let body_json = serde_json::json!({
        "ok": true,
        "path": dest.display().to_string(),
    });
    json_response(StatusCode::OK, &body_json.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signal_titles() {
        assert!(is_download_signal_title("__GROK_SBDL__|1|10|a.mp4"));
        assert!(is_download_signal_title(
            "__GROK_DL_URL__|a.mp4|https://x/y"
        ));
        assert!(is_download_signal_title("__GROK_DL_INTENT__|https://x/y"));
        assert!(is_download_signal_title("__GROK_DL_GESTURE__"));
        assert!(!is_download_signal_title("ChatCut"));
    }

    #[test]
    fn content_disposition() {
        assert_eq!(
            parse_content_disposition_filename("attachment; filename=\"clip.mp4\"").as_deref(),
            Some("clip.mp4")
        );
        let s3 = "https://bucket.s3.amazonaws.com/out.mp4?response-content-disposition=attachment%3B%20filename%2A%3DUTF-8%27%27hello%2520world.mp4&x-id=GetObject";
        let n = filename_from_url_query(s3).expect("name");
        assert!(n.contains("hello"), "{n}");
        assert!(n.ends_with(".mp4"), "{n}");
    }

    #[test]
    fn polyfill_has_both_bridges() {
        let s = blob_download_polyfill("resource-browser-x");
        assert!(s.contains("__GROK_SBDL__"));
        assert!(s.contains("__GROK_DL_URL__"));
        assert!(s.contains("__GROK_DL_INTENT__"));
        assert!(s.contains("__GROK_DL_GESTURE__"));
        assert!(s.contains("createObjectURL"));
        assert!(s.contains("/ready?"));
        assert!(s.contains("/url?"));
        assert!(s.contains("__grokSbdlInstalled"));
        assert!(s.contains("IFRAME"));
        assert!(s.contains("credentials"));
        assert!(s.contains("appendChild"));
    }

    /// 门槛信号只走标题通道：sbdl:// 协议请求会经过 wry 的 url_scheme_handler，
    /// webview 销毁时 wry 0.55.1 在那里 abort 整个应用。
    #[test]
    fn polyfill_never_beacons_gate_signals() {
        let s = blob_download_polyfill("resource-browser-x");
        assert!(!s.contains("/intent?"));
        assert!(!s.contains("/gesture?"));
    }

    #[test]
    fn polyfill_only_takes_over_user_intended_downloads() {
        let s = blob_download_polyfill("resource-browser-x");
        assert!(s.contains("\"resource-browser-x\""));
        assert!(!s.contains("__GROK_SBDL_LABEL__"));
        // 没有用户手势不接管；picker 期间不接管；运行时自己的元素豁免。
        // 门槛只认真实 trusted 事件 + 宿主标记的 Agent 动作：WKWebView 的
        // navigator.userActivation 在页面刚加载时就是 true，拿它当门槛等于没有门槛。
        assert!(s.contains("ev.isTrusted === false"));
        assert!(s.contains("__grokSbdlGestureAt"));
        assert!(s.contains("__grokSbdlAgentAt"));
        assert!(!s.contains("activation.hasBeenActive"));
        assert!(s.contains("__GROK_BROWSER_PICKER_ACTIVE__"));
        assert!(s.contains("data-grok-browser"));
        // iframe 不再 force：OAuth / 埋点 / 广告 iframe 必须原样放行。
        assert!(s.contains("handleHref(src, \"\", false, \"iframe\")"));
        // 锚点不再在插入 DOM 时接管（bing 打开即弹保存框的根因）。
        assert!(!s.contains("if (tag === \"A\")"));
        // 来源跟着信号上报：宿主据此决定「响应其实是页面」时能不能退回成导航。
        assert!(s.contains("handleHref(href, name, true, \"anchor\")"));
        assert!(s.contains("&src=\""));
        // 页面内 fetch 到的 HTML（登录 / 授权页）不走 blob 保存：宿主守卫看不到响应头。
        assert!(s.contains("isDocumentMime"));
    }

    #[test]
    fn url_signal_carries_source() {
        let (name, url, source) =
            parse_url_signal("a.mp4|https://x/y|anchor").expect("anchor signal");
        assert_eq!(name, "a.mp4");
        assert_eq!(url, "https://x/y");
        assert_eq!(source, DownloadSource::Anchor);

        let (_, url, source) =
            parse_url_signal("download.bin|https://x/y|iframe").expect("iframe signal");
        assert_eq!(url, "https://x/y");
        assert_eq!(source, DownloadSource::Iframe);

        // 旧格式（没有来源字段）与带 `|` 的 URL 都不能被误判成来源。
        let (_, url, source) = parse_url_signal("a.mp4|https://x/y?a=1|2").expect("legacy signal");
        assert_eq!(url, "https://x/y?a=1|2");
        assert_eq!(source, DownloadSource::Unknown);

        assert!(parse_url_signal("no-separator").is_none());
    }

    /// 登录 / 授权页不是文件：没有 `Content-Disposition: attachment` 的 HTML / XML 一律不算下载。
    #[test]
    fn document_responses_are_not_downloads() {
        use reqwest::header::{HeaderMap, HeaderValue, CONTENT_DISPOSITION, CONTENT_TYPE};

        let mut html = HeaderMap::new();
        html.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        assert!(is_document_response(&html));

        let mut attachment = html.clone();
        attachment.insert(
            CONTENT_DISPOSITION,
            HeaderValue::from_static("attachment; filename=\"login.html\""),
        );
        assert!(!is_document_response(&attachment));

        let mut binary = HeaderMap::new();
        binary.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
        assert!(!is_document_response(&binary));

        let mut json = HeaderMap::new();
        json.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        assert!(!is_document_response(&json));

        // 没有 Content-Type 时无法判定，保持既有行为（当作文件）。
        assert!(!is_document_response(&HeaderMap::new()));
    }
}
