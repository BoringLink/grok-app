//! Agent-registered framework DevTools for the side browser.
//!
//! Grok App ships **no** pre-registered DevTools environment: no endpoint
//! table, no probing, no in-panel list. The Agent registers a framework
//! DevTools through one manifest, and the host only does two things with it:
//!
//! 1. append the registration's document-start code to the child WebView's
//!    initialization script (guarded by `location.origin`, because an
//!    initialization script runs in **every** document of that WebView);
//! 2. mount / unmount the registration's UI element inside a live document
//!    when the Agent asks for it.
//!
//! Two invariants the rest of the app relies on:
//!
//! - **Nothing here intercepts the user.** Registrations only add code to
//!   documents whose origin they declare. They never block, redirect or
//!   filter navigation, requests, downloads or input, so a registration can
//!   never stand between the user and a URL the user wants to open.
//! - **Non-loopback scope is gated on the Agent's permission only.** The host
//!   never auto-approves a registration that targets a non-loopback origin
//!   (see [`requires_user_approval`]); the user decides in the normal tool
//!   permission prompt.
//!
//! The registry lives in process memory only — it is never written to disk,
//! so a restart starts from an empty registry.

use std::sync::LazyLock;
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::Url;

/// Tool name the Agent calls to register a framework DevTools.
pub const REGISTER_TOOL: &str = "browser_devtools_register";

const MAX_REGISTRATIONS: usize = 16;
const MAX_ORIGINS: usize = 8;
const MAX_DOCUMENT_START: usize = 8;
const MAX_NAME_CHARS: usize = 80;
const MAX_ID_CHARS: usize = 64;
/// Fetched / inline document-start source cap (per entry).
const MAX_SOURCE_BYTES: usize = 2 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(3);
const UI_MIN_SIZE: u32 = 200;
const UI_MAX_SIZE: u32 = 1_600;

/// What the Agent sends for `action: "register"`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub origins: Vec<String>,
    #[serde(default)]
    pub document_start: Vec<DocumentStartEntry>,
    #[serde(default)]
    pub ui: Option<UiEntry>,
}

/// One document-start step. `script` is fetched by the host and inlined;
/// `code` is used verbatim.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentStartEntry {
    pub kind: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
}

/// How the registration's UI is shown inside a live document.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UiEntry {
    /// `iframe` | `script`
    pub kind: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

/// Document-start step after validation (source resolved).
struct PreparedScript {
    kind: String,
    url: Option<String>,
    source: String,
}

struct Registration {
    id: String,
    name: String,
    origins: Vec<String>,
    document_start: Vec<PreparedScript>,
    ui: Option<UiEntry>,
}

/// Registration as reported back to the Agent (no inlined source).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrationSummary {
    pub id: String,
    pub name: String,
    pub origins: Vec<String>,
    /// Every origin is loopback — no extra approval beyond the tool prompt.
    pub loopback: bool,
    pub document_start: Vec<DocumentStartSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ui: Option<UiEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentStartSummary {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

static REGISTRY: LazyLock<Mutex<Vec<Registration>>> = LazyLock::new(|| Mutex::new(Vec::new()));

/// Validate + store a manifest. Re-registering the same `id` replaces it.
pub fn register(manifest: Manifest) -> Result<RegistrationSummary, String> {
    let id = validate_id(&manifest.id)?;
    let name = validate_name(manifest.name.as_deref(), &id)?;
    let origins = validate_origins(&manifest.origins)?;
    if manifest.document_start.is_empty() && manifest.ui.is_none() {
        return Err(
            "manifest needs documentStart (runs before the framework boots) or ui (shown in the page)"
                .into(),
        );
    }
    if manifest.document_start.len() > MAX_DOCUMENT_START {
        return Err(format!(
            "documentStart accepts at most {MAX_DOCUMENT_START} entries"
        ));
    }
    let document_start = manifest
        .document_start
        .iter()
        .map(prepare_document_start)
        .collect::<Result<Vec<_>, _>>()?;
    let ui = manifest.ui.as_ref().map(validate_ui).transpose()?;

    let summary = RegistrationSummary {
        id: id.clone(),
        name: name.clone(),
        loopback: origins.iter().all(|origin| is_loopback_origin(origin)),
        origins: origins.clone(),
        document_start: document_start
            .iter()
            .map(|entry| DocumentStartSummary {
                kind: entry.kind.clone(),
                url: entry.url.clone(),
            })
            .collect(),
        ui: ui.clone(),
    };

    let mut registry = REGISTRY.lock();
    if let Some(existing) = registry.iter_mut().find(|item| item.id == id) {
        *existing = Registration {
            id,
            name,
            origins,
            document_start,
            ui,
        };
        return Ok(summary);
    }
    if registry.len() >= MAX_REGISTRATIONS {
        return Err(format!(
            "registry is full ({MAX_REGISTRATIONS} registrations); unregister one first"
        ));
    }
    registry.push(Registration {
        id,
        name,
        origins,
        document_start,
        ui,
    });
    Ok(summary)
}

/// Remove a registration. Returns the removed entry, if it existed.
pub fn unregister(id: &str) -> Option<RegistrationSummary> {
    let id = id.trim();
    let mut registry = REGISTRY.lock();
    let index = registry.iter().position(|item| item.id == id)?;
    Some(summary_of(&registry.remove(index)))
}

/// Current registrations, in registration order.
pub fn list() -> Vec<RegistrationSummary> {
    REGISTRY.lock().iter().map(summary_of).collect()
}

/// UI descriptor of one registration (for mount / unmount).
pub fn ui_of(id: &str) -> Option<UiEntry> {
    REGISTRY
        .lock()
        .iter()
        .find(|item| item.id == id.trim())
        .and_then(|item| item.ui.clone())
}

/// UI URLs of every registration.
///
/// The host mounts these elements itself, so a navigation to one of them is the
/// host's own request — the download gate uses this list to keep a mounted
/// DevTools UI from ever being turned into a user download. Only the wry engine
/// has that gate (macOS downloads are Chromium-native).
#[cfg(not(target_os = "macos"))]
pub fn ui_urls() -> Vec<String> {
    REGISTRY
        .lock()
        .iter()
        .filter_map(|item| item.ui.as_ref().map(|ui| ui.url.clone()))
        .collect()
}

/// Document-start code for every registration that covers `url`'s origin —
/// **one script per registration**, so the host can inject them separately.
///
/// Each script is an IIFE guarded by **all** of the registration's declared
/// origins: an initialization script runs in every document of the WebView, so
/// a registration for `http://localhost:5173` must not touch a document the
/// user later opens on another origin. Only registrations covering the origin
/// the WebView is created for are returned; a tab created on some other origin
/// picks the registration up after an `apply`.
///
/// Separate scripts matter: a registration whose source fails to parse would
/// otherwise take the in-page runtime (snapshot / eval / panel) down with it.
pub fn initialization_scripts(url: &Url) -> Vec<String> {
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        return Vec::new();
    }
    let registry = REGISTRY.lock();
    registry
        .iter()
        .filter(|item| item.origins.iter().any(|candidate| candidate == &origin))
        .map(registration_script)
        .collect()
}

fn registration_script(registration: &Registration) -> String {
    // 守卫覆盖这条注册声明的**全部**源：WebView 在其中一个源上创建后，
    // 用户在同一个 WebView 里导航到另一个声明源时注册依然生效。
    let origins = registration
        .origins
        .iter()
        .map(|origin| json_string(origin))
        .collect::<Vec<_>>()
        .join(",");
    let mut script = String::from("(function(){try{if([");
    script.push_str(&origins);
    script.push_str("].indexOf(location.origin)<0)return;}catch(e){return;}\n");
    registration.document_start.iter().for_each(|entry| {
        script.push_str("try{\n");
        script.push_str(&escape_script_close(&entry.source));
        // 整条消息走 json_string：id 直接拼进已加引号的字面量会让整段初始化脚本
        // 解析失败（连带页面内运行时一起消失）。
        script.push_str("\n}catch(e){if(window.console&&console.warn){console.warn(");
        script.push_str(&json_string(&format!(
            "grok devtools {} documentStart failed",
            registration.id
        )));
        script.push_str(",e);}}\n");
    });
    script.push_str("})();\n");
    script
}

fn summary_of(registration: &Registration) -> RegistrationSummary {
    RegistrationSummary {
        id: registration.id.clone(),
        name: registration.name.clone(),
        origins: registration.origins.clone(),
        loopback: registration
            .origins
            .iter()
            .all(|origin| is_loopback_origin(origin)),
        document_start: registration
            .document_start
            .iter()
            .map(|entry| DocumentStartSummary {
                kind: entry.kind.clone(),
                url: entry.url.clone(),
            })
            .collect(),
        ui: registration.ui.clone(),
    }
}

fn validate_id(raw: &str) -> Result<String, String> {
    let id = raw.trim();
    if id.is_empty() || id.len() > MAX_ID_CHARS {
        return Err(format!("id must be 1-{MAX_ID_CHARS} characters"));
    }
    let mut chars = id.chars();
    let first = chars.next().unwrap_or_default();
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return Err("id must start with a lowercase letter or digit".into());
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_'))
    {
        return Err("id may only use lowercase letters, digits, '-' and '_'".into());
    }
    Ok(id.to_string())
}

fn validate_name(raw: Option<&str>, id: &str) -> Result<String, String> {
    let name = raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(id);
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("name must be at most {MAX_NAME_CHARS} characters"));
    }
    Ok(name.to_string())
}

/// Origins are exact `scheme://host[:port]` — no wildcards, no paths.
fn validate_origins(raw: &[String]) -> Result<Vec<String>, String> {
    if raw.is_empty() {
        return Err(
            "origins must list at least one exact origin, e.g. http://localhost:5173".into(),
        );
    }
    if raw.len() > MAX_ORIGINS {
        return Err(format!("origins accepts at most {MAX_ORIGINS} entries"));
    }
    let mut origins = Vec::new();
    for value in raw {
        let origin = normalize_origin(value)?;
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    Ok(origins)
}

fn normalize_origin(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    let url = Url::parse(value).map_err(|_| format!("origin is not a URL: {value}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("origin must use http or https: {value}"));
    }
    let host = url
        .host_str()
        .ok_or_else(|| format!("origin needs a host: {value}"))?;
    // 通配符会让一条注册悄悄覆盖用户以后打开的站点，所以只接受精确源。
    if host.contains('*') {
        return Err(format!("origin must be exact (no wildcards): {value}"));
    }
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        return Err(format!("origin must be a network origin: {value}"));
    }
    Ok(origin)
}

fn prepare_document_start(entry: &DocumentStartEntry) -> Result<PreparedScript, String> {
    match entry.kind.trim() {
        "code" => {
            let source = entry
                .source
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "documentStart kind \"code\" needs source".to_string())?;
            if source.len() > MAX_SOURCE_BYTES {
                return Err(format!(
                    "documentStart source exceeds {MAX_SOURCE_BYTES} bytes"
                ));
            }
            Ok(PreparedScript {
                kind: "code".into(),
                url: None,
                source: source.to_string(),
            })
        }
        "script" => {
            let url = entry
                .url
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "documentStart kind \"script\" needs url".to_string())?;
            let parsed =
                Url::parse(url).map_err(|_| format!("documentStart url is not a URL: {url}"))?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err(format!("documentStart url must use http or https: {url}"));
            }
            let source = fetch_source(&parsed)?;
            Ok(PreparedScript {
                kind: "script".into(),
                url: Some(parsed.to_string()),
                source,
            })
        }
        other => Err(format!(
            "documentStart kind must be \"script\" or \"code\" (got \"{other}\")"
        )),
    }
}

/// Fetch a document-start script with the host's HTTP client.
///
/// The host fetches instead of letting the page load the URL: an external
/// script inserted at document start would race the framework's own bundle,
/// and a hook installed too late is ignored by React / Vue / Solid.
fn fetch_source(url: &Url) -> Result<String, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .build()
        .map_err(|e| format!("could not initialize the DevTools fetch client: {e}"))?;
    let response = client
        .get(url.clone())
        .send()
        .map_err(|e| format!("could not fetch {url}: {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "{url} returned HTTP {}",
            response.status().as_u16()
        ));
    }
    let text = response
        .text()
        .map_err(|e| format!("{url} did not return text: {e}"))?;
    if text.trim().is_empty() {
        return Err(format!("{url} returned an empty script"));
    }
    if text.len() > MAX_SOURCE_BYTES {
        return Err(format!("{url} exceeds {MAX_SOURCE_BYTES} bytes"));
    }
    Ok(text)
}

fn validate_ui(entry: &UiEntry) -> Result<UiEntry, String> {
    let kind = entry.kind.trim();
    if !matches!(kind, "iframe" | "script") {
        return Err(format!(
            "ui kind must be \"iframe\" or \"script\" (got \"{kind}\")"
        ));
    }
    let url =
        Url::parse(entry.url.trim()).map_err(|_| format!("ui url is not a URL: {}", entry.url))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("ui url must use http or https: {}", entry.url));
    }
    let clamp = |value: Option<u32>| value.map(|size| size.clamp(UI_MIN_SIZE, UI_MAX_SIZE));
    Ok(UiEntry {
        kind: kind.to_string(),
        url: url.to_string(),
        width: if kind == "iframe" {
            clamp(entry.width)
        } else {
            None
        },
        height: if kind == "iframe" {
            clamp(entry.height)
        } else {
            None
        },
    })
}

/// Loopback = the machine the app runs on. Everything else is a remote site.
pub fn is_loopback_origin(origin: &str) -> bool {
    let Ok(url) = Url::parse(origin) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    host == "localhost"
        || host == "::1"
        || host == "0.0.0.0"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback())
        || host.ends_with(".localhost")
}

/// Whether this tool call must reach the user's permission prompt.
///
/// The host never auto-approves a registration that touches a non-loopback
/// origin, and it fails closed when the scope cannot be read. Nothing else is
/// gated: the user's own browsing is never intercepted.
pub fn requires_user_approval(tool_name: &str, raw: &Value) -> bool {
    if !is_register_tool(tool_name) {
        return false;
    }
    let args = tool_arguments(raw);
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("register");
    if matches!(action, "list" | "unregister" | "open" | "close" | "apply") {
        return false;
    }
    let origins = args
        .get("manifest")
        .and_then(|manifest| manifest.get("origins"))
        .or_else(|| args.get("origins"))
        .and_then(Value::as_array);
    let Some(origins) = origins else {
        // Scope unknown → ask.
        return true;
    };
    if origins.is_empty() {
        return true;
    }
    origins.iter().any(|value| {
        value
            .as_str()
            .map(|origin| match normalize_origin(origin) {
                Ok(normalized) => !is_loopback_origin(&normalized),
                // Unparseable origin → ask.
                Err(_) => true,
            })
            .unwrap_or(true)
    })
}

fn is_register_tool(tool_name: &str) -> bool {
    let name = tool_name.trim().to_ascii_lowercase();
    name == REGISTER_TOOL
        || name.ends_with(&format!("__{REGISTER_TOOL}"))
        || name.ends_with(&format!("::{REGISTER_TOOL}"))
        || name.ends_with(&format!(".{REGISTER_TOOL}"))
}

/// ACP tool-call payload → the tool's arguments object.
fn tool_arguments(raw: &Value) -> Value {
    let candidate = raw
        .get("rawInput")
        .or_else(|| raw.get("raw_input"))
        .or_else(|| raw.get("input"))
        .or_else(|| raw.get("arguments"))
        .cloned()
        .unwrap_or(Value::Null);
    match candidate {
        Value::String(text) => serde_json::from_str(&text).unwrap_or(Value::Null),
        value => value,
    }
}

fn json_string(value: &str) -> String {
    Value::String(value.to_string()).to_string()
}

/// Keep an inlined source from closing the host's script element early.
fn escape_script_close(source: &str) -> String {
    source.replace("</script", "<\\/script")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest(value: Value) -> Manifest {
        serde_json::from_value(value).expect("manifest deserializes")
    }

    /// The registry is process-global, so registry tests must not interleave.
    static TEST_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

    fn isolated() -> parking_lot::MutexGuard<'static, ()> {
        let guard = TEST_LOCK.lock();
        REGISTRY.lock().clear();
        guard
    }

    #[test]
    fn origins_are_normalized_to_exact_origins() {
        let origins = validate_origins(&[
            "http://localhost:5173/app/page?x=1".into(),
            "http://LocalHost:5173".into(),
            "https://example.test".into(),
        ])
        .expect("valid origins");
        assert_eq!(
            origins,
            vec![
                "http://localhost:5173".to_string(),
                "https://example.test".to_string()
            ]
        );
    }

    #[test]
    fn origins_reject_wildcards_paths_and_other_schemes() {
        assert!(normalize_origin("http://*.example.test").is_err());
        assert!(normalize_origin("file:///tmp").is_err());
        assert!(normalize_origin("ws://localhost:5173").is_err());
        assert!(validate_origins(&[]).is_err());
    }

    #[test]
    fn loopback_detection_covers_local_hosts_only() {
        assert!(is_loopback_origin("http://localhost:5173"));
        assert!(is_loopback_origin("http://127.0.0.1:8080"));
        assert!(is_loopback_origin("http://[::1]:5173"));
        assert!(is_loopback_origin("http://app.localhost:5173"));
        assert!(!is_loopback_origin("https://example.test"));
        assert!(!is_loopback_origin("http://192.168.1.10:5173"));
        assert!(!is_loopback_origin("not a url"));
    }

    #[test]
    fn registration_requires_document_start_or_ui() {
        let _guard = isolated();
        let error = register(manifest(json!({
            "id": "empty",
            "origins": ["http://localhost:5173"],
        })))
        .expect_err("empty manifest is rejected");
        assert!(error.contains("documentStart"));
    }

    #[test]
    fn registration_replaces_the_same_id_and_lists_without_source() {
        let _guard = isolated();
        register(manifest(json!({
            "id": "react-devtools",
            "name": "React DevTools",
            "origins": ["http://localhost:5173"],
            "documentStart": [{ "kind": "code", "source": "window.__hook = 1;" }],
        })))
        .expect("register");
        register(manifest(json!({
            "id": "react-devtools",
            "origins": ["http://localhost:5173"],
            "documentStart": [{ "kind": "code", "source": "window.__hook = 2;" }],
        })))
        .expect("re-register");
        let all = list();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].name, "react-devtools");
        assert!(all[0].loopback);
        assert_eq!(all[0].document_start[0].kind, "code");
        // 列表不回显内联源码。
        let serialized = serde_json::to_value(&all[0]).expect("serialize");
        assert!(serialized.get("source").is_none());
        assert!(unregister("react-devtools").is_some());
        assert!(unregister("react-devtools").is_none());
        assert!(list().is_empty());
    }

    #[test]
    fn initialization_scripts_are_guarded_by_the_declared_origins() {
        let _guard = isolated();
        register(manifest(json!({
            "id": "vue-devtools",
            "origins": ["http://localhost:5173", "http://localhost:4173"],
            "documentStart": [{ "kind": "code", "source": "window.__vue = 1;</script>" }],
        })))
        .expect("register");
        let matching = initialization_scripts(&Url::parse("http://localhost:5173/app").unwrap());
        assert_eq!(matching.len(), 1);
        let script = &matching[0];
        assert!(script.contains("location.origin"));
        // 守卫覆盖这条注册声明的全部源。
        assert!(script.contains("http://localhost:5173"));
        assert!(script.contains("http://localhost:4173"));
        assert!(script.contains("window.__vue = 1;"));
        // 内联源码里的 </script> 必须转义，不能提前结束宿主脚本。
        assert!(!script.contains("</script>"));
        // catch 块里的 id 必须是合法 JS 字符串：引号嵌套会让整段初始化脚本解析失败，
        // 连带页面内运行时一起消失。
        assert!(script
            .contains(r#"console.warn("grok devtools vue-devtools documentStart failed",e);"#));
        // 在未声明的源上创建的 WebView 不带这段注册。
        assert!(initialization_scripts(&Url::parse("https://example.test/").unwrap()).is_empty());
    }

    #[test]
    fn every_registration_becomes_its_own_initialization_script() {
        let _guard = isolated();
        register(manifest(json!({
            "id": "react-devtools",
            "origins": ["http://localhost:5173"],
            "documentStart": [{ "kind": "code", "source": "window.__react = 1;" }],
        })))
        .expect("register");
        register(manifest(json!({
            "id": "vue-devtools",
            "origins": ["http://localhost:5173"],
            "documentStart": [{ "kind": "code", "source": "window.__vue = 1;" }],
        })))
        .expect("register");
        let scripts = initialization_scripts(&Url::parse("http://localhost:5173/").unwrap());
        assert_eq!(scripts.len(), 2);
        // 各自闭合：一条注册解析失败只影响它自己。
        assert!(scripts.iter().all(
            |script| script.starts_with("(function(){") && script.trim_end().ends_with("})();")
        ));
        assert!(scripts[0].contains("window.__react = 1;"));
        assert!(scripts[1].contains("window.__vue = 1;"));
    }

    #[test]
    fn non_loopback_registration_requires_user_approval() {
        let raw = json!({
            "rawInput": {
                "action": "register",
                "manifest": { "id": "x", "origins": ["https://example.test"] },
            }
        });
        assert!(requires_user_approval(REGISTER_TOOL, &raw));
        assert!(requires_user_approval(
            "mcp__side-browser__browser_devtools_register",
            &raw
        ));
        let loopback = json!({
            "rawInput": {
                "action": "register",
                "manifest": { "id": "x", "origins": ["http://localhost:5173"] },
            }
        });
        assert!(!requires_user_approval(REGISTER_TOOL, &loopback));
    }

    #[test]
    fn approval_gate_fails_closed_and_ignores_other_actions() {
        // 读不到作用域时必须问。
        assert!(requires_user_approval(
            REGISTER_TOOL,
            &json!({ "rawInput": {} })
        ));
        assert!(requires_user_approval(
            REGISTER_TOOL,
            &json!({ "rawInput": { "action": "register", "manifest": { "origins": [] } } })
        ));
        // 只读动作不涉及注入。
        for action in ["list", "unregister", "open", "close", "apply"] {
            let raw = json!({ "rawInput": { "action": action, "id": "x" } });
            assert!(!requires_user_approval(REGISTER_TOOL, &raw), "{action}");
        }
        // 其他工具不受影响。
        assert!(!requires_user_approval(
            "browser_devtools",
            &json!({ "rawInput": {} })
        ));
    }

    #[test]
    fn ui_entries_are_validated_and_clamped() {
        let ui = validate_ui(&UiEntry {
            kind: "iframe".into(),
            url: "http://localhost:5173/__devtools__/".into(),
            width: Some(10),
            height: Some(99_999),
        })
        .expect("valid ui");
        assert_eq!(ui.width, Some(UI_MIN_SIZE));
        assert_eq!(ui.height, Some(UI_MAX_SIZE));
        assert!(validate_ui(&UiEntry {
            kind: "overlay".into(),
            url: "http://localhost:5173/".into(),
            width: None,
            height: None,
        })
        .is_err());
    }

    #[test]
    #[cfg(not(target_os = "macos"))]
    fn ui_urls_lists_every_mounted_endpoint() {
        let _guard = isolated();
        register(manifest(json!({
            "id": "vue-devtools",
            "origins": ["http://localhost:5173"],
            "ui": { "kind": "iframe", "url": "http://localhost:5173/__devtools__/" },
        })))
        .expect("register");
        register(manifest(json!({
            "id": "hook-only",
            "origins": ["http://localhost:5173"],
            "documentStart": [{ "kind": "code", "source": "window.__hook = 1;" }],
        })))
        .expect("register");
        assert_eq!(
            ui_urls(),
            vec!["http://localhost:5173/__devtools__/".to_string()]
        );
    }

    #[test]
    fn ids_and_names_are_bounded() {
        assert!(validate_id("React DevTools").is_err());
        assert!(validate_id("").is_err());
        assert_eq!(validate_id(" react-devtools ").unwrap(), "react-devtools");
        assert!(validate_name(Some(&"n".repeat(MAX_NAME_CHARS + 1)), "id").is_err());
    }
}
