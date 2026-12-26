//! Auto-title sessions from the first user message.
//! Instant heuristic + optional low-effort CLI refine (background).

use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use tauri::{AppHandle, Emitter};

use crate::cli_probe;
use crate::store::{self, SessionMeta};
use crate::tray_i18n::{self, Locale};

/// Default names written to disk before the locale catalogs existed.
/// Live names come from `tray_i18n` in [`is_placeholder_title`].
const LEGACY_PLACEHOLDERS: &[&str] = &[
    "New chat",
    "Новый чат",
    "Новая беседа",
    "Без названия",
    "新会话",
    "新对话",
    "新對話",
    "Untitled",
    "未命名",
    "New conversation",
    "新建会话",
];

/// True when a title is a default name rather than something about the chat.
///
/// Walks every shipped locale instead of a hand-kept list. The app writes
/// `session.placeholderTitle` in the user's language, so a German session is
/// stored as "Neuer Chat"; a matcher that only knows English and Chinese never
/// recognises it and leaves that session on its default name forever.
pub fn is_placeholder_title(title: &str) -> bool {
    let t = title.trim();
    if t.is_empty() {
        return true;
    }
    if LEGACY_PLACEHOLDERS
        .iter()
        .any(|p| p.eq_ignore_ascii_case(t))
    {
        return true;
    }
    tray_i18n::ALL.iter().any(|l| {
        let s = tray_i18n::strings(*l);
        s.new_chat.eq_ignore_ascii_case(t) || s.untitled.eq_ignore_ascii_case(t)
    })
}

/// Offline title: first non-empty line without list markers, collapsed whitespace,
/// word-boundary cut at 28 display chars (never slices an English word in half).
pub fn heuristic_title(message: &str) -> String {
    let cleaned = crate::commands::clean_task_title(message);
    if cleaned.is_empty() {
        return "Chat".to_string();
    }
    truncate_words(&cleaned, 28)
}

fn truncate_words(s: &str, max: usize) -> String {
    if s.chars().count() <= max || max == 0 {
        return s.to_string();
    }
    if max == 1 {
        return "…".to_string();
    }
    let prefix: String = s.chars().take(max - 1).collect();
    if let Some(space) = prefix.rfind(char::is_whitespace) {
        let head = prefix[..space].trim_end_matches(|c: char| !c.is_alphanumeric());
        let head = (0..8).fold(head, |acc, _| {
            let last_word = acc
                .rsplit(char::is_whitespace)
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            if crate::commands::is_slug_stop_word(&last_word) {
                acc.rfind(char::is_whitespace)
                    .map(|last_space| &acc[..last_space])
                    .unwrap_or("")
            } else {
                acc
            }
        });
        if !head.is_empty() {
            return format!("{head}…");
        }
    }
    format!("{}…", prefix.trim_end())
}

fn clean_llm_title(raw: &str) -> Option<String> {
    let mut t = raw.trim().to_string();
    // Drop CLI chrome / error lines that sometimes pollute stdout.
    let skip_line = |line: &str| -> bool {
        let l = line.trim();
        if l.is_empty() {
            return true;
        }
        let lower = l.to_ascii_lowercase();
        lower.starts_with("error:")
            || lower.starts_with("max turns")
            || lower.contains("max turns reached")
            || lower.starts_with("usage:")
            || lower.starts_with("{")
    };
    {
        let line = t.lines().map(str::trim).find(|l| !skip_line(l))?;
        t = line.to_string();
    }
    for _ in 0..3 {
        // Peel one matched pair per pass, by character rather than by byte:
        // 「」 and “” are three bytes each, so `t[1..t.len() - 1]` cuts a
        // codepoint in half and panics — and those are exactly the quotes a
        // title model puts around Japanese and Chinese output.
        let mut inner = t.chars();
        let first = inner.next();
        let last = inner.next_back();
        let quoted = matches!(
            (first, last),
            (Some('"'), Some('"'))
                | (Some('「'), Some('」'))
                | (Some('“'), Some('”'))
                | (Some('\''), Some('\''))
        );
        if !quoted {
            break;
        }
        t = inner.as_str().trim().to_string();
    }
    if let Some(rest) = t
        .strip_prefix("标题：")
        .or_else(|| t.strip_prefix("标题:"))
        .or_else(|| t.strip_prefix("Title:"))
        .or_else(|| t.strip_prefix("Title："))
        .or_else(|| {
            t.strip_prefix("\u{417}\u{430}\u{433}\u{43e}\u{43b}\u{43e}\u{432}\u{43e}\u{43a}:")
        })
        .or_else(|| {
            t.strip_prefix("\u{417}\u{430}\u{433}\u{43e}\u{43b}\u{43e}\u{432}\u{43e}\u{43a}：")
        })
    {
        t = rest.trim().to_string();
    }
    // Character count, not bytes: 120 bytes is only 40 Japanese characters,
    // so a byte guard rejects titles in the CJK locales it accepts in English.
    if t.is_empty() || t.chars().count() > 120 || is_placeholder_title(&t) {
        return None;
    }
    if skip_line(&t) {
        return None;
    }
    Some(truncate_words(&t, 48))
}

/// Prompt for the headless title LLM, matching the app UI locale.
///
/// The four locales that shipped first keep their hand-written native prompts —
/// they are tuned and covered by tests. Every locale added since gets a generic
/// English-instruction prompt that names the target language, which the title
/// model follows reliably and which needs no re-tuning per language.
fn title_prompt(snippet: &str, locale: Locale) -> String {
    match locale {
        Locale::En => format!(
            "Write a short session title for the user message below.\nRequirements: at most 8 English words (or match the message language if it is not English); output the title only; no quotes, prefixes, or explanation.\n\nUser message:\n{snippet}"
        ),
        Locale::Ru => format!(
            "Придумай короткое название сессии для сообщения пользователя ниже.\nТребования: не более 8 слов; используй язык сообщения пользователя; выведи только название без кавычек, префиксов и пояснений.\n\nСообщение пользователя:\n{snippet}"
        ),
        Locale::Zh => format!(
            "为下面这条用户消息起一个简短会话标题。要求：最多16个汉字或8个英文单词；只输出标题；不要引号、标点前缀、解释。\n\n用户消息：\n{snippet}"
        ),
        Locale::ZhTw => format!(
            "為下面這則使用者訊息起一個簡短對話標題。要求：最多16個漢字或8個英文單詞；只輸出標題；不要引號、標點前綴、解釋。\n\n使用者訊息：\n{snippet}"
        ),
        other => {
            let language = other.english_name();
            format!(
                "Write a short session title in {language} for the user message below.\nRequirements: at most 8 words; write the title in {language}; output the title only; no quotes, prefixes, or explanation.\n\nUser message:\n{snippet}"
            )
        }
    }
}

/// Provider home for the headless title CLI, following the route this chat
/// actually uses. In shared mode every route reads `~/.grok` as its base home
/// (custom routes seal an overlay config at call time); independent mode uses
/// App `agent-home`.
fn title_cli_grok_home(settings: &store::AppSettings) -> std::path::PathBuf {
    crate::paths::resolve_agent_grok_home(&settings.session_data_mode)
}

/// `GROK_HOME` to export for one title request, plus the sealed directory to
/// remove afterwards.
///
/// A custom route must not present OIDC: Grok Build reads `auth.json` from
/// `GROK_HOME` even when the model targets a relay. Shared mode also overlays
/// the App custom model sections onto `~/.grok/config.toml` in the sealed copy.
fn title_cli_home_from(
    canonical_home: &std::path::Path,
    custom_route: bool,
    session_data_mode: &str,
) -> Result<(std::path::PathBuf, Option<std::path::PathBuf>), String> {
    if !custom_route {
        return Ok((canonical_home.to_path_buf(), None));
    }
    if session_data_mode.trim().eq_ignore_ascii_case("shared") {
        let agent_home = crate::paths::agent_home_dir();
        let sealed = crate::shared_config::create_shared_custom_sealed_home(
            canonical_home,
            &agent_home,
            None,
            false,
        )?;
        return Ok((sealed.clone(), Some(sealed)));
    }
    let sealed = crate::agent_proc_home::create(canonical_home, true)?;
    Ok((sealed.clone(), Some(sealed)))
}

/// Whether this chat's stored provider routes to a custom relay.
/// A missing / empty provider is official.
fn title_route_is_custom(provider_id: Option<&str>) -> bool {
    provider_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .is_some_and(|id| !crate::providers::is_session_provider_official(id))
}

/// 从 sealed home 的 `sessions` 链接解析出真正落盘的 `GROK_HOME` 根目录。
/// sealed `agent-proc/<id>/sessions` 是指向 canonical home `sessions` 的符号链接，
/// 所以必须对 `sessions` 目录本身 canonicalize（而不是对 sealed 根目录），
/// 否则会指向已随 discard 删除的 sealed 目录。
fn resolve_real_grok_home(grok_home: &Path) -> PathBuf {
    grok_home
        .join("sessions")
        .canonicalize()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| grok_home.to_path_buf())
}

/// 删除一次 headless 起名会话在磁盘与索引里的全部痕迹：
/// - CLI 会话目录 `{GROK_HOME}/sessions/<cwd_enc>/<session_id>`
/// - `prompt_history.jsonl` 中该 session_id 的行（`grok sessions delete` 不会清它）
/// - `session_search.sqlite` 中该 session_id 的行（若仍存在）
///
/// `cwd` 是本次起名专用的独立临时目录，绝不触碰其它会话；即使 CLI 子进程异常或
/// 超时被杀也会执行。错误只记日志，不影响起名结果。
fn cleanup_headless_naming_session(grok_home: &Path, cwd: &Path, session_id: &str) {
    if crate::cli_sessions::validate_agent_session_id(session_id).is_err() {
        return;
    }
    let real_home = resolve_real_grok_home(grok_home);
    let sessions_root = real_home.join("sessions");
    // macOS 下 `temp_dir()` 是 `/var/...`（软链到 `/private/var/...`）；CLI 可能按 canonical
    // 路径也可能按传入字面路径编码 cwd，因此两种编码都只删严格匹配的该 session 子目录。
    let raw_key = cwd.to_string_lossy().to_string();
    let canon_key = cwd
        .canonicalize()
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| raw_key.clone());
    let mut encoded_candidates = vec![crate::paths::percent_encode_path_component(&canon_key)];
    if canon_key != raw_key {
        encoded_candidates.push(crate::paths::percent_encode_path_component(&raw_key));
    }

    for encoded_cwd in &encoded_candidates {
        let session_dir = sessions_root.join(encoded_cwd).join(session_id);
        if let Ok(target) = crate::cli_sessions::resolve_deletable_cli_session_dir(
            session_id,
            session_dir.to_str(),
            &sessions_root,
        ) {
            if let Err(error) = std::fs::remove_dir_all(&target) {
                tracing::warn!(target: "session", error = %error, "failed to remove headless naming session dir");
            }
        }

        let prompt_history = sessions_root.join(encoded_cwd).join("prompt_history.jsonl");
        if prompt_history.is_file() {
            match std::fs::read_to_string(&prompt_history) {
                Ok(raw) => {
                    let kept: Vec<&str> = raw
                        .lines()
                        .filter(|line| {
                            serde_json::from_str::<serde_json::Value>(line)
                                .ok()
                                .and_then(|v| {
                                    v.get("session_id")
                                        .and_then(serde_json::Value::as_str)
                                        .map(str::to_string)
                                })
                                .as_deref()
                                != Some(session_id)
                        })
                        .collect();
                    if kept.len() != raw.lines().count() {
                        let write_result = if kept.is_empty() {
                            std::fs::remove_file(&prompt_history).map_err(|e| e.to_string())
                        } else {
                            crate::store_lock::write_bytes_atomic(
                                &prompt_history,
                                format!("{}\n", kept.join("\n")).as_bytes(),
                            )
                        };
                        if let Err(error) = write_result {
                            tracing::warn!(target: "session", error = %error, "failed to prune naming prompt_history");
                        }
                    }
                }
                Err(error) => {
                    tracing::warn!(target: "session", error = %error, "failed to read naming prompt_history");
                }
            }
        }

        let cwd_sessions_dir = sessions_root.join(encoded_cwd);
        if cwd_sessions_dir
            .read_dir()
            .is_ok_and(|mut it| it.next().is_none())
        {
            let _ = std::fs::remove_dir(&cwd_sessions_dir);
        }
    }

    let db_path = sessions_root.join("session_search.sqlite");
    if db_path.is_file() {
        match rusqlite::Connection::open(&db_path) {
            Ok(conn) => {
                if let Err(error) = conn.execute(
                    "DELETE FROM session_docs WHERE session_id = ?1",
                    rusqlite::params![session_id],
                ) {
                    tracing::debug!(target: "session", error = %error, "failed to prune naming session_search row");
                }
            }
            Err(error) => {
                tracing::debug!(target: "session", error = %error, "failed to open session_search.sqlite for naming cleanup");
            }
        }
    }
}

/// 在独立临时 cwd + 指定 `--session-id` 下运行一次 headless 起名 `grok -p`：
/// - 避免写入 App 进程的 cwd（此前都落在 `%2F`，污染会话列表）；
/// - 超时直接 kill + reap 子进程（此前 `cmd.output()` 在线程里超时后子进程仍在跑）；
/// - 无论成功、失败或超时，结束后都删除该 headless 会话与临时 cwd，并丢弃 sealed home。
#[cfg(test)]
fn run_headless_naming_cli(
    path: &Path,
    grok_home: &Path,
    sealed_home: Option<&Path>,
    build_args: impl FnOnce(&Path, &str) -> Vec<String>,
    timeout: Duration,
    label: &str,
) -> Option<Output> {
    run_headless_naming_cli_with_env(
        path,
        grok_home,
        sealed_home,
        &[],
        build_args,
        timeout,
        label,
    )
}

fn run_headless_naming_cli_with_env(
    path: &Path,
    grok_home: &Path,
    sealed_home: Option<&Path>,
    extra_env: &[(String, String)],
    build_args: impl FnOnce(&Path, &str) -> Vec<String>,
    timeout: Duration,
    label: &str,
) -> Option<Output> {
    let cwd = std::env::temp_dir().join(format!("grok-naming-cwd-{}", uuid::Uuid::new_v4()));
    if let Err(error) = std::fs::create_dir(&cwd) {
        tracing::warn!(target: "session", error = %error, "failed to create temp cwd for headless naming");
        if let Some(dir) = sealed_home {
            crate::agent_proc_home::discard(dir);
        }
        return None;
    }
    let session_id = uuid::Uuid::new_v4().to_string();
    let args = build_args(&cwd, &session_id);
    let mut cmd = crate::process_util::command(path);
    cmd.args(&args)
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GROK_HOME", grok_home);
    crate::process_util::apply_cli_env_std(&mut cmd);
    apply_route_env(&mut cmd, extra_env);
    crate::proxy::apply_to_std_command(&mut cmd);

    let result = match cmd.spawn() {
        Ok(child) => crate::process_util::wait_child_with_timeout(child, timeout, label),
        Err(error) => Err(format!("spawn failed: {error}")),
    };

    cleanup_headless_naming_session(grok_home, &cwd, &session_id);
    if let Err(error) = std::fs::remove_dir_all(&cwd) {
        tracing::debug!(target: "session", error = %error, "failed to remove headless naming temp cwd");
    }
    if let Some(dir) = sealed_home {
        crate::agent_proc_home::discard(dir);
    }

    match result {
        Ok(output) => Some(output),
        Err(error) => {
            if !error.is_empty() {
                tracing::debug!(target: "session", label = %label, error = %error, "headless naming CLI did not finish cleanly");
            }
            None
        }
    }
}

/// 一次 headless 起名请求的路由配置：与 ACP `spawn` 同一套 provider / model / GROK_HOME 解析。
/// 候选模型列表按优先级排列；自定义路由从不尝试 `None` 模型（避免命中别的默认 provider 或
/// 把中继的 `XAI_API_KEY` 发给非本路由端点），官方路由也只尝试官方目录候选模型。
pub(crate) struct NamingRoute {
    custom_route: bool,
    model_candidates: Vec<Option<String>>,
    proxy_env: Vec<(String, String)>,
}

fn resolve_naming_route(session: Option<&SessionMeta>) -> NamingRoute {
    let prefs = store::resolve_composer_prefs(
        session.and_then(|s| s.project_id.as_deref()),
        session.map(|s| s.id.as_str()),
    );
    let provider = session
        .and_then(|s| s.provider_id.as_deref())
        .or(prefs.provider_id.as_deref());
    let model_explicit = session
        .and_then(|s| s.model_id.as_deref())
        .is_some_and(|m| !m.trim().is_empty());
    resolve_naming_route_for_prefs(provider, &prefs.model_id, model_explicit)
}

/// 按给定 provider / composer model 解析命名路由（与 ACP connect 的 route/model 解析一致）。
pub(crate) fn resolve_naming_route_for_prefs(
    provider: Option<&str>,
    prefs_model: &str,
    model_explicit: bool,
) -> NamingRoute {
    let requested_route = crate::providers::session_route_provider_id(provider);
    let route =
        crate::providers::existing_session_route(&requested_route, prefs_model, model_explicit);
    let custom_route = title_route_is_custom(Some(&route));
    let composer_model = crate::providers::session_composer_model_id_for_route(
        provider,
        &route,
        prefs_model,
        model_explicit,
    );
    let agent_model =
        crate::providers::session_model_id_for_route(provider, &route, &composer_model);
    let proxy = crate::providers::session_grok_build_proxy_spawn(&route, &agent_model);
    let mut model_candidates = Vec::new();
    if custom_route {
        // 自定义路由必须用该 provider 在 agent-home 里的 per-model section id；
        // 代理目录模式则与 ACP spawn 一样直接传目录里的 model 名。
        let m = proxy
            .as_ref()
            .map(|p| p.model.clone())
            .unwrap_or_else(|| crate::providers::spawn_model_for_provider(&route, &agent_model));
        if !m.trim().is_empty() {
            model_candidates.push(Some(m));
        }
    } else {
        // 官方路由显式传解析后的官方目录模型，绝不把无模型请求交给可能是自定义中继的
        // `[models].default`；首选失败时再依次尝试同一路由的其他官方候选模型。
        let primary = crate::providers::official_model_id_for(&agent_model);
        if !primary.trim().is_empty() {
            model_candidates.push(Some(primary));
        }
        for candidate in [
            crate::providers::OFFICIAL_CATALOG_MODEL,
            crate::providers::OFFICIAL_CATALOG_MODEL_46,
        ] {
            let already = model_candidates
                .iter()
                .any(|c| c.as_deref() == Some(candidate));
            if !already {
                model_candidates.push(Some(candidate.to_string()));
            }
        }
    }
    let mut proxy_env = Vec::new();
    if let Some(native) = proxy {
        proxy_env.push(("GROK_MODELS_BASE_URL".into(), native.base_url.clone()));
        proxy_env.push(("GROK_MODELS_LIST_URL".into(), native.models_url));
        proxy_env.push(("GROK_CLI_CHAT_PROXY_BASE_URL".into(), native.base_url));
        proxy_env.push(("XAI_API_KEY".into(), native.api_key));
    }
    NamingRoute {
        custom_route,
        model_candidates,
        proxy_env,
    }
}

/// 准备一次起名用的 `GROK_HOME` 与密封目录（自定义路由剥离 `auth.json` 防止 OIDC 泄漏）。
fn prepare_naming_home(
    settings: &store::AppSettings,
    custom_route: bool,
) -> Result<(std::path::PathBuf, Option<std::path::PathBuf>), String> {
    let canonical_home = title_cli_grok_home(settings);
    title_cli_home_from(&canonical_home, custom_route, &settings.session_data_mode)
}

const WORK_NAMING_SYSTEM_PROMPT: &str = "You name coding tasks. Do not call tools or inspect files; answer only from the user message text using StructuredOutput.";
const TITLE_NAMING_SYSTEM_PROMPT: &str = "You write short session titles. Do not call tools or inspect files; output only the title text.";

const NAMING_JSON_SCHEMA: &str = "{\"type\":\"object\",\"properties\":{\"title\":{\"type\":\"string\"},\"branch\":{\"type\":\"string\"}},\"required\":[\"title\",\"branch\"],\"additionalProperties\":false}";

fn headless_naming_base_args(headless_id: &str, prompt: &str, structured: bool) -> Vec<String> {
    let mut args = vec![
        "-p".into(),
        prompt.to_string(),
        "--system-prompt".into(),
        if structured {
            WORK_NAMING_SYSTEM_PROMPT.to_string()
        } else {
            TITLE_NAMING_SYSTEM_PROMPT.to_string()
        },
        "--session-id".into(),
        headless_id.to_string(),
        "--effort".into(),
        "low".into(),
        "--max-turns".into(),
        if structured { "3".into() } else { "2".into() },
        "--always-approve".into(),
        "--no-subagents".into(),
        "--disable-web-search".into(),
        "--no-memory".into(),
        "--disallowed-tools".into(),
        "run_terminal_cmd,run_terminal_command,read_file,web_search,web_fetch,search_replace,write,Agent,spawn_subagent,bash".into(),
    ];
    if structured {
        args.push("--json-schema".into());
        args.push(NAMING_JSON_SCHEMA.to_string());
    }
    args
}

/// 清除子进程环境里可能劫持路由的中继 / 代理变量，再注入当前路由自己的变量。
const PROXY_ROUTE_ENV_KEYS: &[&str] = &[
    "GROK_MODELS_BASE_URL",
    "GROK_MODELS_LIST_URL",
    "GROK_CLI_CHAT_PROXY_BASE_URL",
    "XAI_API_KEY",
];

fn apply_route_env(cmd: &mut std::process::Command, extra_env: &[(String, String)]) {
    for key in PROXY_ROUTE_ENV_KEYS {
        cmd.env_remove(key);
    }
    for (key, value) in extra_env {
        cmd.env(key, value);
    }
}

/// 按候选模型列表依次尝试（总尝试上限 2 次，每次 ≤ `timeout` 秒）。
/// 候选均为本路由内的模型，绝不盲跑无模型请求；`accept` 解析出结果才视为成功。
fn run_naming_cli<T, F, A>(
    cli_path: &Path,
    route: &NamingRoute,
    timeout: Duration,
    label: &str,
    build_args: F,
    accept: A,
) -> Option<T>
where
    F: Fn(&str) -> Vec<String> + Copy,
    A: Fn(&str) -> Option<T> + Copy,
{
    let settings = store::load_settings();
    for model in route.model_candidates.iter().take(2).flatten() {
        let (grok_home, sealed_home) = match prepare_naming_home(&settings, route.custom_route) {
            Ok(home) => home,
            Err(error) => {
                tracing::warn!(
                    custom_route = route.custom_route,
                    error = %error,
                    "naming skipped: could not prepare route GROK_HOME"
                );
                return None;
            }
        };
        let proxy_env = route.proxy_env.clone();
        let model_owned = model.clone();
        let output = run_headless_naming_cli_with_env(
            cli_path,
            &grok_home,
            sealed_home.as_deref(),
            &proxy_env,
            move |_, headless_id| {
                let mut args = build_args(headless_id);
                if let Some(m) = Some(model_owned.as_str()).filter(|m| !m.trim().is_empty()) {
                    args.push("--model".into());
                    args.push(m.to_string());
                }
                args
            },
            timeout,
            label,
        );
        if let Some(output) = output {
            let stdout = String::from_utf8_lossy(&output.stdout);
            if output.status.success() || !route.custom_route {
                if let Some(parsed) = accept(&stdout) {
                    return Some(parsed);
                }
            }
            tracing::debug!(
                label = %label,
                model = %model,
                status = %output.status,
                "headless naming attempt produced no usable result"
            );
        }
    }
    None
}

/// Call Grok CLI headless with low effort. The throwaway CLI session is deleted afterwards.
fn llm_title_via_cli(session_id: &str, message: &str) -> Option<String> {
    let settings = store::load_settings();
    let probe = cli_probe::probe_cli(settings.manual_cli_path.as_deref());
    let path = probe.path?;
    let session = store::load_sessions_index()
        .into_iter()
        .find(|s| s.id == session_id);
    let route = resolve_naming_route(session.as_ref());
    let snippet: String = message.chars().take(400).collect();
    let prompt = title_prompt(&snippet, tray_i18n::app_locale());
    run_naming_cli(
        Path::new(&path),
        &route,
        Duration::from_secs(30),
        "session-title-cli",
        |headless_id| headless_naming_base_args(headless_id, &prompt, false),
        parse_llm_title_output,
    )
}

/// Agent-generated work title and branch, or `None` when the headless CLI cannot name it.
pub fn name_work_for_provision(
    session_id: &str,
    message: &str,
) -> Option<(Option<String>, Option<String>)> {
    let route = store::load_sessions_index()
        .into_iter()
        .find(|s| s.id == session_id)
        .map(|s| resolve_naming_route(Some(&s)))
        .unwrap_or_else(|| {
            let prefs = store::resolve_composer_prefs(None, None);
            resolve_naming_route_for_prefs(prefs.provider_id.as_deref(), &prefs.model_id, false)
        });
    name_work_with_route(message, route)
}

/// 会话尚未落盘（如 Session API 预建 worktree）时，按目标项目解析好的路由做任务命名。
pub(crate) fn name_work_for_route(
    message: &str,
    route: NamingRoute,
) -> Option<(Option<String>, Option<String>)> {
    name_work_with_route(message, route)
}

fn name_work_with_route(
    message: &str,
    route: NamingRoute,
) -> Option<(Option<String>, Option<String>)> {
    let settings = store::load_settings();
    let probe = cli_probe::probe_cli(settings.manual_cli_path.as_deref());
    let path = probe.path?;
    let snippet: String = message.chars().take(2000).collect();
    let prompt = work_name_prompt(&snippet);
    run_naming_cli(
        Path::new(&path),
        &route,
        Duration::from_secs(30),
        "worktree-name-cli",
        |headless_id| headless_naming_base_args(headless_id, &prompt, true),
        |stdout| {
            let parsed = parse_work_name(stdout)?;
            (parsed.0.is_some() || parsed.1.is_some()).then_some(parsed)
        },
    )
}

fn work_name_prompt(snippet: &str) -> String {
    format!(
        "Name this coding task. Return JSON only: {{\"title\": \"short session title, at most 8 words in the message language\", \"branch\": \"conventional branch name like feat/add-dark-mode or fix/login-retry\"}}.\n\
Title requirements:\n\
- describe the actual goal or fix of the task (e.g. \"Fix Cmd+W closing focused terminal tabs\"), not a slice of the opening words\n\
- write the title in the user message language\n\
Branch requirements:\n\
- format `<type>/<slug>` following git branch naming conventions (`git check-ref-format`), where `<type>` is one of `feat`, `fix`, `refactor`, `chore` (`fix` for bug fixes, `refactor` for refactoring/rename/cleanup, `chore` for docs/tests/ci/build/deps, `feat` for features)\n\
- `<slug>` is 2 to 5 meaningful English words joined by single hyphens; lowercase a-z and digits only\n\
- name the core outcome or component (for example \"fix/terminal-cmd-w-close\" or \"feat/worktree-branch-naming\"), never raw filler from the start of the prompt like `currently-grok-app` or `opening-terminal-panel-cmd-w`\n\
- omit articles and filler prepositions (the, a, an, of, to, and, in, for, on, with, when); never end on one\n\
- no dots, underscores, list markers, quotes, spaces, or trailing hyphens; only one `/` after `<type>`; `<slug>` at most 48 characters total\n\
\nUser message:\n{snippet}"
    )
}

/// 从 CLI stdout 提取 JSON 对象：兼容裸 JSON、代码块、`--json-schema` 信封
/// （`structuredOutput` / `result` / `text` 字段）以及前导含 `{` 的日志噪声。
fn extract_json_value(output: &str) -> Option<serde_json::Value> {
    fn from_text(text: &str, depth: u8) -> Option<serde_json::Value> {
        if depth > 4 {
            return None;
        }
        let trimmed = text.trim();
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if value.is_object() {
                return Some(value);
            }
            if let Some(s) = value.as_str() {
                return from_text(s, depth + 1);
            }
            return None;
        }
        // 对每个 `{` 偏移只读取第一个完整 JSON 值（允许后跟 markdown / 日志文本），
        // 优先返回带命名或信封字段的最外层对象，跳过前导日志里无关的 `{"level":...}`。
        let mut fallback_obj: Option<serde_json::Value> = None;
        for (idx, _) in trimmed.match_indices('{') {
            let mut iter = serde_json::Deserializer::from_str(&trimmed[idx..])
                .into_iter::<serde_json::Value>();
            let Some(Ok(value)) = iter.next() else {
                continue;
            };
            if !value.is_object() {
                continue;
            }
            let relevant = value.get("title").is_some()
                || value.get("branch").is_some()
                || value.get("structuredOutput").is_some()
                || value.get("structured_output").is_some()
                || value.get("result").is_some()
                || value.get("text").is_some();
            if relevant {
                return Some(value);
            }
            if fallback_obj.is_none() {
                fallback_obj = Some(value);
            }
        }
        fallback_obj
    }

    fn has_string_field(value: &serde_json::Value, key: &str) -> bool {
        value.get(key).and_then(serde_json::Value::as_str).is_some()
    }

    let root = from_text(output, 0)?;
    if has_string_field(&root, "title") || has_string_field(&root, "branch") {
        return Some(root);
    }
    for key in ["structuredOutput", "structured_output", "result", "text"] {
        if let Some(nested) = root.get(key) {
            let candidate = match nested {
                serde_json::Value::Object(_) => Some(nested.clone()),
                serde_json::Value::String(s) => from_text(s, 1),
                _ => None,
            };
            if let Some(value) = candidate {
                if has_string_field(&value, "title") || has_string_field(&value, "branch") {
                    return Some(value);
                }
            }
        }
    }
    Some(root)
}

fn parse_llm_title_output(stdout: &str) -> Option<String> {
    if let Some(value) = extract_json_value(stdout) {
        if value.get("is_error").and_then(serde_json::Value::as_bool) == Some(true)
            || value.get("subtype").and_then(serde_json::Value::as_str) == Some("error")
        {
            return None;
        }
        if let Some(title) = value
            .get("title")
            .and_then(serde_json::Value::as_str)
            .and_then(clean_llm_title)
        {
            return Some(title);
        }
        for key in ["result", "text"] {
            if let Some(t) = value
                .get(key)
                .and_then(serde_json::Value::as_str)
                .filter(|s| !s.trim_start().starts_with('{'))
            {
                if let Some(cleaned) = clean_llm_title(t) {
                    return Some(cleaned);
                }
            }
        }
        return None;
    }
    if stdout.trim_start().starts_with('{') {
        return None;
    }
    clean_llm_title(stdout)
}

fn parse_work_name(output: &str) -> Option<(Option<String>, Option<String>)> {
    let value = extract_json_value(output)?;
    let title = value
        .get("title")
        .and_then(serde_json::Value::as_str)
        .and_then(clean_llm_title);
    let branch = value
        .get("branch")
        .and_then(serde_json::Value::as_str)
        .and_then(crate::commands::branch_name_from_text);
    (title.is_some() || branch.is_some()).then_some((title, branch))
}

/// Immediate heuristic rename (if still placeholder). Spawns CLI refine in background.
pub fn auto_title_session_fast(id: &str, first_message: &str) -> Result<SessionMeta, String> {
    let list = store::load_sessions_index();
    let current = list
        .iter()
        .find(|s| s.id == id)
        .cloned()
        .ok_or_else(|| "session not found".to_string())?;

    if !is_placeholder_title(&current.title) {
        // worktree provisioning 离线兜底已写入 heuristic_title 时不重复落盘；
        // 调用方仍会继续 spawn `refine_title_in_background`，由它覆盖同一 heuristic 标题。
        return Ok(current);
    }

    let heuristic = heuristic_title(first_message);
    store::rename_session(id, &heuristic)
}

/// Background refine via low-effort CLI; emits `session://title` when improved.
pub fn refine_title_in_background(
    app: AppHandle,
    mgr: std::sync::Arc<crate::session_manager::SessionManager>,
    id: String,
    first_message: String,
) {
    crate::process_util::spawn_named_catch("session-title-refine", move || {
        let (tx, rx) = std::sync::mpsc::channel();
        let msg = first_message.clone();
        let title_id = id.clone();
        crate::process_util::spawn_named_catch("session-title-cli", move || {
            let _ = tx.send(llm_title_via_cli(&title_id, &msg));
        });
        // Two route-model attempts of up to 30s each (60s max) plus cleanup.
        let refined = rx.recv_timeout(Duration::from_secs(65)).ok().flatten();
        if let Some(title) = refined {
            // Do not clobber a manual rename: only replace placeholder / prior heuristic.
            let list = store::load_sessions_index();
            let Some(current) = list.iter().find(|s| s.id == id) else {
                return;
            };
            let heuristic = heuristic_title(&first_message);
            let can_overwrite = is_placeholder_title(&current.title) || current.title == heuristic;
            if !can_overwrite {
                return;
            }
            if let Ok(meta) = store::rename_session(&id, &title) {
                let _ = mgr.apply_title(&app, &meta.id, &meta.title);
                let _ = app.emit(
                    "session://title",
                    serde_json::json!({
                        "sessionId": meta.id,
                        "title": meta.title,
                    }),
                );
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 标题任务的 GROK_HOME 跟随会话数据模式：shared 一律以 `~/.grok` 为基准（自定义
    /// 路由在密封副本里叠加 App 模型段落）；independent 使用 App agent-home。
    #[test]
    fn title_home_follows_the_chat_route() {
        let _home = crate::test_support::TestAppHome::new("session-title");
        let shared = store::AppSettings {
            session_data_mode: "shared".into(),
            ..store::AppSettings::default()
        };
        assert_eq!(
            title_cli_grok_home(&shared),
            crate::process_util::user_home().join(".grok")
        );
        let independent = store::AppSettings {
            session_data_mode: "independent".into(),
            ..store::AppSettings::default()
        };
        assert_eq!(
            title_cli_grok_home(&independent),
            crate::paths::agent_home_dir()
        );
        // 未知值按 independent 处理（与 resolve_agent_grok_home 的语义一致）。
        let invalid = store::AppSettings {
            session_data_mode: "bogus".into(),
            ..store::AppSettings::default()
        };
        assert_eq!(
            title_cli_grok_home(&invalid),
            crate::paths::agent_home_dir()
        );
    }

    /// 官方路由直接读 canonical home；自定义路由必须在 agent-proc 下密封一个
    /// 不含 `auth.json` 的私有 home，并在请求结束后可清理。
    #[test]
    fn title_home_seals_custom_routes_without_auth() {
        let home = crate::test_support::TestAppHome::new("session-title-seal");
        let canonical = home.path().join("agent-home");
        std::fs::create_dir_all(&canonical).unwrap();
        std::fs::write(canonical.join("auth.json"), b"official-token").unwrap();

        let (official_home, official_sealed) =
            title_cli_home_from(&canonical, false, "independent").unwrap();
        assert_eq!(official_home, canonical);
        assert!(official_sealed.is_none());

        let (sealed_home, sealed) = title_cli_home_from(&canonical, true, "independent").unwrap();
        assert_eq!(sealed_home, sealed.clone().unwrap());
        assert!(sealed_home.starts_with(crate::agent_proc_home::agent_proc_root()));
        // 中继请求不能携带官方 OIDC。
        assert!(!sealed_home.join("auth.json").exists());
        crate::agent_proc_home::discard(&sealed_home);
        assert!(!sealed_home.exists());
    }

    #[test]
    fn shared_title_home_overlays_custom_sections_without_auth() {
        let home = crate::test_support::TestAppHome::new("session-title-shared");
        let canonical = home.path().join("shared-grok");
        std::fs::create_dir_all(&canonical).unwrap();
        std::fs::write(
            canonical.join("config.toml"),
            b"[models]\ndefault = \"shared-model\"\n",
        )
        .unwrap();
        std::fs::write(canonical.join("auth.json"), b"official-token").unwrap();
        let agent_home = crate::paths::agent_home_dir();
        std::fs::write(
            agent_home.join("config.toml"),
            b"[model.relay]\nmodel = \"m\"\nbase_url = \"https://r.example/v1\"\napi_key = \"k\"\n",
        )
        .unwrap();

        let (sealed_home, sealed) =
            title_cli_home_from(&canonical, true, "shared").expect("shared seal ok");
        let cfg = std::fs::read_to_string(sealed_home.join("config.toml")).unwrap();
        assert!(cfg.contains("default = \"shared-model\""));
        assert!(cfg.contains("[model.relay]"));
        assert!(!sealed_home.join("auth.json").exists());
        crate::agent_proc_home::discard(&sealed.unwrap());
    }

    /// 密封失败必须放弃起名，不能回退到可能含官方凭据的 agent-home。
    #[test]
    fn title_home_errors_instead_of_falling_back_when_sealing_fails() {
        let home = crate::test_support::TestAppHome::new("session-title-seal-fail");
        let not_a_dir = home.path().join("not-a-home");
        std::fs::write(&not_a_dir, b"file").unwrap();

        let error =
            title_cli_home_from(&not_a_dir, true, "independent").expect_err("sealing must fail");
        assert!(!error.is_empty());
    }

    #[test]
    fn headless_naming_cleanup_removes_only_its_own_session() {
        let home = crate::test_support::TestAppHome::new("session-title-cleanup");
        let grok_home = home.path().join("grok-home");
        let cwd = home.path().join("naming-cwd");
        let other_cwd = home.path().join("user-project");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&other_cwd).unwrap();
        let sessions = grok_home.join("sessions");
        let enc = crate::paths::percent_encode_path_component(
            cwd.canonicalize().unwrap().to_string_lossy().as_ref(),
        );
        let other_enc = crate::paths::percent_encode_path_component(
            other_cwd.canonicalize().unwrap().to_string_lossy().as_ref(),
        );
        let sid = uuid::Uuid::new_v4().to_string();
        let other_sid = uuid::Uuid::new_v4().to_string();
        std::fs::create_dir_all(sessions.join(&enc).join(&sid)).unwrap();
        std::fs::create_dir_all(sessions.join(&other_enc).join(&other_sid)).unwrap();

        let ph = sessions.join(&enc).join("prompt_history.jsonl");
        std::fs::write(
            &ph,
            format!(
                "{{\"session_id\":\"{sid}\",\"prompt\":\"Name this\"}}\n\
                 {{\"session_id\":\"{other_sid}\",\"prompt\":\"keep\"}}\n"
            ),
        )
        .unwrap();

        let db = rusqlite::Connection::open(sessions.join("session_search.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE session_docs (session_id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, title TEXT, content TEXT, content_hash TEXT);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_docs (session_id, title) VALUES (?1, 'temp'), (?2, 'real')",
            rusqlite::params![sid, other_sid],
        )
        .unwrap();
        drop(db);

        cleanup_headless_naming_session(&grok_home, &cwd, &sid);

        assert!(!sessions.join(&enc).join(&sid).exists());
        assert!(sessions.join(&other_enc).join(&other_sid).exists());
        let kept = std::fs::read_to_string(&ph).unwrap();
        assert!(!kept.contains(&sid));
        assert!(kept.contains(&other_sid));
        let db = rusqlite::Connection::open(sessions.join("session_search.sqlite")).unwrap();
        let remaining: Vec<String> = db
            .prepare("SELECT session_id FROM session_docs")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(remaining, vec![other_sid]);
    }

    #[cfg(unix)]
    #[test]
    fn headless_naming_cleanup_follows_sealed_sessions_symlink() {
        let home = crate::test_support::TestAppHome::new("session-title-sealed-cleanup");
        let canonical = home.path().join("canonical-home");
        let cwd = home.path().join("naming-cwd");
        std::fs::create_dir_all(&cwd).unwrap();
        let sid = uuid::Uuid::new_v4().to_string();
        let enc = crate::paths::percent_encode_path_component(
            cwd.canonicalize().unwrap().to_string_lossy().as_ref(),
        );
        let session_dir = canonical.join("sessions").join(&enc).join(&sid);
        std::fs::create_dir_all(&session_dir).unwrap();

        let sealed = home.path().join("agent-proc").join("sealed-1");
        std::fs::create_dir_all(&sealed).unwrap();
        std::os::unix::fs::symlink(canonical.join("sessions"), sealed.join("sessions")).unwrap();

        cleanup_headless_naming_session(&sealed, &cwd, &sid);
        assert!(!session_dir.exists());
        assert!(canonical.join("sessions").exists());
    }

    #[cfg(unix)]
    #[test]
    fn run_headless_naming_cli_cleans_simulated_cli_artifacts() {
        let home = crate::test_support::TestAppHome::new("session-title-sim-cli");
        let grok_home = home.path().join("grok-home");
        std::fs::create_dir_all(grok_home.join("sessions")).unwrap();

        let script = r#"
set -eu
session_id=""
cwd=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--session-id" ]; then session_id="$a"; fi
  if [ "$prev" = "--cwd" ]; then cwd="$a"; fi
  prev="$a"
done
cwd="$(pwd -P)"
enc=$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe="-_.~"))' "$cwd")
d="$GROK_HOME/sessions/$enc/$session_id"
mkdir -p "$d"
printf '%s\n' '{"session_id":"'"$session_id"'","prompt":"Name this"}' >> "$GROK_HOME/sessions/$enc/prompt_history.jsonl"
python3 -c 'import sqlite3, sys; c=sqlite3.connect(sys.argv[1]); c.execute("CREATE TABLE IF NOT EXISTS session_docs (session_id TEXT PRIMARY KEY, cwd TEXT, updated_at INTEGER, title TEXT, content TEXT, content_hash TEXT)"); c.execute("INSERT OR REPLACE INTO session_docs (session_id) VALUES (?)", (sys.argv[2],)); c.commit()' "$GROK_HOME/sessions/session_search.sqlite" "$session_id"
printf '{"title":"Clean Title","branch":"clean-title"}'
"#;
        let path = PathBuf::from("/bin/sh");
        let out = run_headless_naming_cli(
            &path,
            &grok_home,
            None,
            move |_, session_id| {
                vec![
                    "-c".into(),
                    script.to_string(),
                    "grok".into(),
                    "-p".into(),
                    "Name this".into(),
                    "--session-id".into(),
                    session_id.to_string(),
                ]
            },
            Duration::from_secs(20),
            "sim-naming",
        )
        .expect("script succeeds");
        assert!(out.status.success());
        let parsed = parse_work_name(&String::from_utf8_lossy(&out.stdout));
        assert_eq!(
            parsed,
            Some((Some("Clean Title".into()), Some("feat/clean-title".into())))
        );
        // 临时 cwd 下没有任何残留 session 目录或 prompt_history
        let remaining_dirs: Vec<_> = std::fs::read_dir(grok_home.join("sessions"))
            .unwrap()
            .flatten()
            .filter(|e| e.path().is_dir())
            .map(|e| {
                let inner: Vec<_> = std::fs::read_dir(e.path())
                    .unwrap()
                    .flatten()
                    .map(|x| x.file_name().to_string_lossy().into_owned())
                    .collect();
                format!("{}: {:?}", e.path().display(), inner)
            })
            .collect();
        assert!(
            remaining_dirs.is_empty(),
            "leftover dirs: {remaining_dirs:?}"
        );
        let db =
            rusqlite::Connection::open(grok_home.join("sessions").join("session_search.sqlite"))
                .unwrap();
        let count: i64 = db
            .query_row("SELECT count(*) FROM session_docs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[cfg(unix)]
    #[test]
    fn run_headless_naming_cli_timeout_kills_child_and_cleans_up() {
        let home = crate::test_support::TestAppHome::new("session-title-timeout");
        let grok_home = home.path().join("grok-home");
        std::fs::create_dir_all(grok_home.join("sessions")).unwrap();
        let script = "exec sleep 5".to_string();
        let started = std::time::Instant::now();
        let out = run_headless_naming_cli(
            Path::new("/bin/sh"),
            &grok_home,
            None,
            move |_, _| vec!["-c".into(), script.clone(), "grok".into()],
            Duration::from_millis(300),
            "timeout-naming",
        );
        assert!(out.is_none());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    /// 会话的 provider_id 是路由权威；缺失或空值按官方处理。
    #[test]
    fn title_route_is_custom_only_for_relays() {
        assert!(!title_route_is_custom(None));
        assert!(!title_route_is_custom(Some("")));
        assert!(!title_route_is_custom(Some("  ")));
        assert!(!title_route_is_custom(Some("official")));
        assert!(!title_route_is_custom(Some("Official")));
        assert!(title_route_is_custom(Some("relay")));
    }

    #[test]
    fn placeholders() {
        assert!(is_placeholder_title("新会话"));
        assert!(is_placeholder_title("新对话"));
        assert!(is_placeholder_title("新對話"));
        assert!(is_placeholder_title("New chat"));
        assert!(is_placeholder_title("Новый чат"));
        assert!(is_placeholder_title("Без названия"));
        assert!(!is_placeholder_title("修权限条 bug"));
        assert!(!is_placeholder_title("Исправить панель разрешений"));
        assert!(!is_placeholder_title("馬斯克最近有發什麼貼文"));
    }

    /// `t[1..t.len() - 1]` panicked here: 「」 and “” are three bytes each, so
    /// the slice cut a codepoint in half. `refine_title_in_background` swallows
    /// the panic, so auto-titling simply stopped for the CJK locales.
    #[test]
    fn clean_strips_multibyte_quotes_without_panicking() {
        assert_eq!(
            clean_llm_title("「ログイン修正」\n").as_deref(),
            Some("ログイン修正")
        );
        assert_eq!(clean_llm_title("“修复登录”\n").as_deref(), Some("修复登录"));
        // An unmatched opening quote must not panic either.
        assert_eq!(clean_llm_title("「テスト").as_deref(), Some("「テスト"));
        // Neither may a string that is a single quote character.
        assert_eq!(clean_llm_title("「").as_deref(), Some("「"));
    }

    /// The sanity cap counted bytes, so 120 bytes is 40 Japanese characters:
    /// a title was rejected at a length its English equivalent passed.
    #[test]
    fn clean_measures_length_in_characters() {
        let long_ja: String = "あ".repeat(64);
        let got = clean_llm_title(&long_ja).expect("accepted");
        assert_eq!(got.chars().count(), 48, "truncated to the char budget");
        assert_eq!(
            clean_llm_title("Fix Cmd+W closing focused terminal tabs").as_deref(),
            Some("Fix Cmd+W closing focused terminal tabs"),
            "short English titles must not be cut mid-word at 32 chars"
        );
    }

    /// The app writes `session.placeholderTitle` in the user's language, so
    /// every shipped locale's default name has to be recognised — otherwise
    /// those sessions keep their default name forever.
    #[test]
    fn placeholder_detection_covers_every_shipped_locale() {
        for locale in tray_i18n::ALL {
            let s = tray_i18n::strings(locale);
            assert!(
                is_placeholder_title(s.new_chat),
                "{}: {:?} not recognised",
                locale.as_tag(),
                s.new_chat
            );
            assert!(
                is_placeholder_title(s.untitled),
                "{}: {:?} not recognised",
                locale.as_tag(),
                s.untitled
            );
        }
    }

    #[test]
    fn work_name_parser_accepts_fenced_json_and_sanitizes_fields() {
        let parsed = parse_work_name(
            "Result:\n```json\n{\"title\":\"Fix login\",\"branch\":\"Fix Login Flow!\"}\n```",
        );
        assert_eq!(
            parsed,
            Some((Some("Fix login".into()), Some("fix/login-flow".into())))
        );
        // 已带合法前缀时保留类型；归一化非法字符、虚词尾巴并在词边界截断。
        let messy =
            parse_work_name(r#"{"title":"Name worktrees","branch":"feat/fix.the_login_when.of."}"#)
                .unwrap();
        assert_eq!(messy.1.as_deref(), Some("feat/fix-login"));

        let long = parse_work_name(
            r#"{"branch":"feat/internationalization-configuration-management-enterprise-console"}"#,
        )
        .unwrap();
        let branch = long.1.unwrap();
        assert!(
            crate::commands::is_valid_session_branch(&branch),
            "{branch}"
        );
    }

    #[test]
    fn work_name_parser_rejects_unusable_values() {
        assert_eq!(parse_work_name("no json"), None);
        assert_eq!(parse_work_name("{\"title\":\"\",\"branch\":\"..\"}"), None);
        // 纯 CJK 归一不出 ASCII slug，parse_work_name 不给分支，由 session_branch_seed 回退带前缀兜底名。
        assert_eq!(
            parse_work_name("{\"title\":\"\",\"branch\":\"修复\"}"),
            None
        );
    }

    #[test]
    fn work_name_prompt_asks_for_conventional_branch_prefix_and_clean_slug() {
        let prompt = work_name_prompt("Refactor worktree naming");
        assert!(prompt.contains("`<type>/<slug>`"));
        assert!(prompt.contains("`feat`, `fix`, `refactor`, `chore`"));
        assert!(prompt.contains("2 to 5 meaningful English words"));
        assert!(prompt.contains("title requirements") || prompt.contains("Title requirements"));
        assert!(prompt.contains("Refactor worktree naming"));
    }

    #[test]
    fn work_name_parser_reads_json_schema_envelope() {
        let envelope = r#"warning: model notice
{
  "text": "{\"title\":\"unused\"}",
  "thought": "Thinking about {\"branch\":\"feat/wrong\"}...",
  "structuredOutput": {
    "title": "Fix Cmd+W closing focused terminal",
    "branch": "fix/terminal-cmd-w-close"
  },
  "result": "{\"title\":\"fallback\",\"branch\":\"feat/fallback\"}"
}"#;
        let parsed = parse_work_name(envelope).expect("structuredOutput envelope parsed");
        assert_eq!(
            parsed,
            (
                Some("Fix Cmd+W closing focused terminal".into()),
                Some("fix/terminal-cmd-w-close".into()),
            )
        );

        let string_envelope =
            r#"{"result":"{\"title\":\"Fix terminal close\",\"branch\":\"fix/terminal-close\"}"}"#;
        assert_eq!(
            parse_work_name(string_envelope),
            Some((
                Some("Fix terminal close".into()),
                Some("fix/terminal-close".into()),
            ))
        );
        assert_eq!(
            parse_llm_title_output(string_envelope),
            Some("Fix terminal close".into())
        );

        // 前导日志含 `{...}` 时不应截断失败；`is_error` 或纯 JSON 碎片绝不作为标题。
        let noisy = format!("{{\"level\":\"info\"}}\n{string_envelope}");
        assert_eq!(
            parse_work_name(&noisy).and_then(|p| p.1),
            Some("fix/terminal-close".into())
        );
        let err_envelope =
            "{\n  \"is_error\": true,\n  \"structuredOutput\": null,\n  \"result\": \"Error: failed\"\n}";
        assert_eq!(parse_llm_title_output(err_envelope), None);
    }

    #[test]
    fn naming_route_resolves_draft_project_custom_route_to_section_model() {
        let home = crate::test_support::TestAppHome::new("naming-route-draft-custom");
        let mut settings = store::load_settings();
        settings.session_data_mode = "shared".into();
        settings.provider_id = None;
        settings.model_id = None;
        store::save_settings(&settings).unwrap();

        crate::providers::upsert_custom_provider(crate::providers::UpsertProviderInput {
            id: "relay-draft".into(),
            model: "upstream-default".into(),
            base_url: "https://relay.example/v1".into(),
            name: Some("Draft Relay".into()),
            api_key: Some("test-relay-key".into()),
            api_backend: Some("chat_completions".into()),
            provider_mode: Some(crate::providers::PROVIDER_MODE_GENERIC.into()),
            create_only: Some(false),
            models: Some(vec![
                crate::providers::ProviderModelEntry::named("upstream-default", "Default"),
                crate::providers::ProviderModelEntry::named("chosen-upstream", "Chosen"),
            ]),
            efforts: None,
            context_window: Some(128_000),
            base_url_full_path: Some(false),
            append_prompt: None,
            supports_vision: Some(false),
            extra_headers: None,
        })
        .expect("upsert custom provider");

        let proj_dir = home.path().join("proj");
        std::fs::create_dir_all(&proj_dir).unwrap();
        let mut project = store::add_project(proj_dir.to_string_lossy().to_string(), true).unwrap();
        project.model_id = Some("chosen-upstream".into());
        project.provider_id = Some("relay-draft".into());
        store::save_projects(std::slice::from_ref(&project)).unwrap();

        // 草稿落盘时 SessionMeta.model_id / provider_id 还是 None，路由在项目偏好里。
        let mut meta = store::create_session(Some(project.id.clone()), None, false).unwrap();
        assert!(meta.model_id.is_none());
        meta.provider_id = None;

        let route = resolve_naming_route(Some(&meta));
        assert!(route.custom_route);
        let model = route
            .model_candidates
            .first()
            .and_then(|m| m.clone())
            .expect("custom route resolves per-model section id");
        assert_ne!(model, "grok-4.7");
        assert_ne!(model, "chosen-upstream");
        assert!(
            model.contains("relay-draft"),
            "expected generic section id for relay-draft, got {model}"
        );

        let (home_dir, sealed) = prepare_naming_home(&settings, true).unwrap();
        let sealed_path = sealed.unwrap();
        assert!(home_dir.join("config.toml").is_file());
        let cfg = std::fs::read_to_string(home_dir.join("config.toml")).unwrap();
        assert!(
            cfg.contains(&model),
            "sealed config must contain section {model}"
        );
        assert!(!home_dir.join("auth.json").exists());
        crate::agent_proc_home::discard(&sealed_path);
    }

    #[test]
    fn naming_route_official_uses_official_catalog_candidates_never_default_relay() {
        let _home = crate::test_support::TestAppHome::new("naming-route-official-draft");
        let mut settings = store::load_settings();
        settings.session_data_mode = "shared".into();
        settings.provider_id = None;
        settings.model_id = None;
        store::save_settings(&settings).unwrap();
        let meta = store::create_session(None, None, false).unwrap();
        let route = resolve_naming_route(Some(&meta));
        assert!(!route.custom_route);
        assert!(!route.model_candidates.is_empty());
        assert!(route.model_candidates.iter().all(|m| m.is_some()));
        assert!(route.proxy_env.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn run_naming_cli_tries_next_route_model_without_leaking_sealed_homes() {
        let home = crate::test_support::TestAppHome::new("naming-retry-script");
        let mut settings = store::load_settings();
        settings.session_data_mode = "independent".into();
        store::save_settings(&settings).unwrap();

        let script_path = home.path().join("fake-grok.sh");
        std::fs::write(
            &script_path,
            r#"#!/bin/sh
bad_model=0
prev=""
for a in "$@"; do
  if [ "$prev" = "--model" ] && [ "$a" = "bad-model" ]; then bad_model=1; fi
  prev="$a"
done
if [ "$bad_model" = "1" ]; then
  echo "Error: unknown model id" >&2
  exit 1
fi
printf '{"structuredOutput":{"title":"Fix Cmd+W closing focused terminal","branch":"fix/terminal-cmd-w-close"}}\n'
"#,
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        let proc_root = crate::agent_proc_home::agent_proc_root();
        let count_before = std::fs::read_dir(&proc_root)
            .map(|it| it.count())
            .unwrap_or(0);

        let route = NamingRoute {
            custom_route: true,
            model_candidates: vec![Some("bad-model".into()), Some("good-model".into())],
            proxy_env: Vec::new(),
        };
        let prompt = "ignored".to_string();
        let got = run_naming_cli(
            &script_path,
            &route,
            Duration::from_secs(15),
            "test-retry",
            |headless_id| headless_naming_base_args(headless_id, &prompt, true),
            parse_work_name,
        )
        .expect("retry with next route model succeeds");
        assert_eq!(got.1.as_deref(), Some("fix/terminal-cmd-w-close"),);
        assert_eq!(got.0.as_deref(), Some("Fix Cmd+W closing focused terminal"),);
        let count_after = std::fs::read_dir(&proc_root)
            .map(|it| it.count())
            .unwrap_or(0);
        assert_eq!(count_after, count_before, "sealed homes must be discarded");
    }

    #[cfg(unix)]
    #[test]
    fn custom_route_never_retries_without_model_or_leaks_relay_env() {
        let home = crate::test_support::TestAppHome::new("naming-no-blind-retry");
        let mut settings = store::load_settings();
        settings.session_data_mode = "independent".into();
        store::save_settings(&settings).unwrap();

        // 记录调用次数与收到的环境变量
        let log_file = home.path().join("calls.log");
        let script_path = home.path().join("fake-grok-leak.sh");
        std::fs::write(
            &script_path,
            format!(
                r#"#!/bin/sh
echo "CALL XAI_API_KEY=${{XAI_API_KEY-unset}} MODELS_URL=${{GROK_MODELS_BASE_URL-unset}}" >> "{}"
exit 1
"#,
                log_file.display()
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        let route = NamingRoute {
            custom_route: true,
            model_candidates: vec![Some("bad-model".into()), Some("good-model".into())],
            proxy_env: vec![("XAI_API_KEY".into(), "relay-key".into())],
        };
        let prompt = "ignored".to_string();
        let got: Option<(Option<String>, Option<String>)> = run_naming_cli(
            &script_path,
            &route,
            Duration::from_secs(10),
            "test-no-leak",
            |headless_id| headless_naming_base_args(headless_id, &prompt, true),
            parse_work_name,
        );
        assert!(got.is_none(), "no retry once both custom candidates fail");
        let log = std::fs::read_to_string(&log_file).unwrap();
        let lines: Vec<&str> = log.lines().collect();
        assert_eq!(
            lines.len(),
            2,
            "only the two explicit candidates run, never a no-model third try"
        );
        assert!(lines.iter().all(|l| l.contains("XAI_API_KEY=relay-key")));
    }

    #[cfg(unix)]
    #[test]
    fn name_work_for_provision_uses_manual_cli_and_avoids_raw_prompt_slice() {
        let home = crate::test_support::TestAppHome::new("naming-manual-cli-e2e");
        let script_path = home.path().join("fake-grok-bin.sh");
        std::fs::write(
            &script_path,
            r#"#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "grok 1.0.116"
  exit 0
fi
printf '{"structuredOutput":{"title":"Fix Cmd+W closing focused terminal tabs","branch":"fix/terminal-cmd-w-close"}}\n'
"#,
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut settings = store::load_settings();
        settings.session_data_mode = "independent".into();
        settings.manual_cli_path = Some(script_path.to_string_lossy().into_owned());
        settings.provider_id = None;
        settings.model_id = None;
        store::save_settings(&settings).unwrap();

        let got = name_work_for_provision(
            "nonexistent-session",
            "After opening a terminal in the panel, Cmd + W should close the terminal if the terminal is focused.",
        )
        .expect("naming succeeds");
        assert_eq!(
            got.1.as_deref(),
            Some("fix/terminal-cmd-w-close"),
            "LLM branch must be used, not feat/opening-terminal-panel-cmd-w"
        );
        assert_eq!(
            got.0.as_deref(),
            Some("Fix Cmd+W closing focused terminal tabs")
        );
    }

    #[test]
    fn heuristic_uses_first_line() {
        let t = heuristic_title("  帮我改一下登录页样式\n第二行");
        assert!(t.contains("登录") || t.contains("帮我"));
        assert!(t.chars().count() <= 28);
    }

    #[test]
    fn heuristic_strips_list_markers_and_cuts_at_word_boundary() {
        assert_eq!(
            heuristic_title("- Refactor the naming of worktree and branch when creating sessions"),
            "Refactor the naming…"
        );
        assert!(!heuristic_title("- Refactor the naming of worktree").contains("wo…"));
        assert_eq!(
            heuristic_title("1. [x] Fix login redirect"),
            "Fix login redirect"
        );
        assert_eq!(heuristic_title("   "), "Chat");
        assert_eq!(heuristic_title("- "), "Chat");
        assert_eq!(heuristic_title("###"), "Chat");
        // 非 worktree 会话的标题保留票据上下文；slug 侧单独去掉 `T-n`。
        assert_eq!(
            heuristic_title("T-123 login page broken"),
            "T-123 login page broken"
        );
        assert_eq!(
            heuristic_title("Refactor auth and add role checks for admin users"),
            "Refactor auth and add role…"
        );
        assert_eq!(
            heuristic_title("Refactor the naming of worktree"),
            "Refactor the naming…"
        );
    }

    #[test]
    fn clean_strips_quotes() {
        assert_eq!(
            clean_llm_title("  \"修复登录样式\" \n"),
            Some("修复登录样式".into())
        );
    }

    #[test]
    fn clean_strips_english_title_prefix() {
        assert_eq!(
            clean_llm_title("Title: List open PRs\n"),
            Some("List open PRs".into())
        );
    }

    #[test]
    fn clean_strips_russian_title_prefix() {
        assert_eq!(
            clean_llm_title("Заголовок: Исправить вход\n"),
            Some("Исправить вход".into())
        );
    }

    #[test]
    fn clean_rejects_max_turns_noise() {
        assert_eq!(clean_llm_title("Max turns reached\n"), None);
        assert_eq!(clean_llm_title("Error: max turns reached\n"), None);
        assert_eq!(
            clean_llm_title("修复登录样式\nMax turns reached\n"),
            Some("修复登录样式".into())
        );
    }

    #[test]
    fn title_prompt_follows_locale() {
        let en = title_prompt("list open prs", Locale::En);
        assert!(en.contains("User message:"));
        assert!(en.contains("list open prs"));
        assert!(!en.contains("用户消息"));

        let ru = title_prompt("исправить вход", Locale::Ru);
        assert!(ru.contains("Сообщение пользователя:"));
        assert!(ru.contains("Придумай короткое название сессии"));
        assert!(ru.contains("исправить вход"));
        assert!(!ru.contains("User message:"));

        let zh = title_prompt("list open prs", Locale::Zh);
        assert!(zh.contains("用户消息："));
        assert!(zh.contains("为下面这条用户消息"));
        assert!(zh.contains("list open prs"));
        assert!(!zh.contains("User message:"));

        let zhtw = title_prompt("list open prs", Locale::ZhTw);
        assert!(zhtw.contains("為下面這則使用者訊息"));
        assert!(zhtw.contains("使用者訊息："));
        assert!(zhtw.contains("list open prs"));
        assert!(!zhtw.contains("为下面这条用户消息"));
        assert!(!zhtw.contains("User message:"));
    }

    #[test]
    fn title_prompt_names_the_target_language_for_added_locales() {
        for (locale, language) in [
            (Locale::Ja, "Japanese"),
            (Locale::Ko, "Korean"),
            (Locale::De, "German"),
            (Locale::PtBr, "Brazilian Portuguese"),
            (Locale::Ta, "Tamil"),
        ] {
            let p = title_prompt("list open prs", locale);
            assert!(
                p.contains(language),
                "{} prompt must name {language}",
                locale.as_tag()
            );
            assert!(
                p.contains("list open prs"),
                "{} keeps the snippet",
                locale.as_tag()
            );
            assert!(
                p.contains("User message:"),
                "{} keeps the anchor",
                locale.as_tag()
            );
        }
    }
}
