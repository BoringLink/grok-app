//! Auto-title sessions from the first user message.
//! Instant heuristic + optional low-effort CLI refine (background).

use std::process::Command;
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

fn truncate_chars(s: &str, max: usize) -> String {
    let count = s.chars().count();
    if count <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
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
    Some(truncate_chars(&t, 32))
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
fn title_cli_grok_home(settings: &store::AppSettings, custom_route: bool) -> std::path::PathBuf {
    let _ = custom_route;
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
            true,
        )?;
        return Ok((sealed.clone(), Some(sealed)));
    }
    let sealed = crate::agent_proc_home::create(canonical_home, true)?;
    Ok((sealed.clone(), Some(sealed)))
}

/// [`title_cli_home_from`] for the home the chat's route selects.
fn title_cli_home(
    settings: &store::AppSettings,
    custom_route: bool,
) -> Result<(std::path::PathBuf, Option<std::path::PathBuf>), String> {
    let canonical_home = title_cli_grok_home(settings, custom_route);
    title_cli_home_from(&canonical_home, custom_route, &settings.session_data_mode)
}

/// Whether this chat's stored provider routes to a custom relay.
/// A missing / empty provider is official.
fn title_route_is_custom(provider_id: Option<&str>) -> bool {
    provider_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .is_some_and(|id| !crate::providers::is_session_provider_official(id))
}

/// Call Grok CLI headless with low effort.
fn llm_title_via_cli(session_id: &str, message: &str) -> Option<String> {
    // Same settings path as other CLI call sites (doctor, session spawn, etc.).
    let settings = store::load_settings();
    let probe = cli_probe::probe_cli(settings.manual_cli_path.as_deref());
    let path = probe.path?;
    let session = store::load_sessions_index()
        .into_iter()
        .find(|s| s.id == session_id);
    let provider_id = crate::providers::session_route_provider_id(
        session.as_ref().and_then(|s| s.provider_id.as_deref()),
    );
    let custom_route = title_route_is_custom(Some(&provider_id));
    // Name the chat with its own model, exactly like a spawn does. Otherwise a
    // `[models].default` left in the home decides the request and can point at
    // a provider this process has no credentials for.
    let spawn_model = crate::providers::spawn_model_for_provider(
        &provider_id,
        session
            .as_ref()
            .and_then(|s| s.model_id.as_deref())
            .unwrap_or(""),
    );
    let (grok_home, sealed_home) = match title_cli_home(&settings, custom_route) {
        Ok(home) => home,
        Err(error) => {
            // Without a sealed home the relay would receive the official auth
            // mirror from agent-home. Keep the placeholder title instead.
            tracing::warn!(
                provider = %provider_id,
                error = %error,
                "session title skipped: could not seal a custom home"
            );
            return None;
        }
    };

    let snippet: String = message.chars().take(400).collect();
    let prompt = title_prompt(&snippet, tray_i18n::app_locale());

    // Grok Build counts reasoning + answer as separate turns for some models;
    // `--max-turns 1` exits with "Max turns reached" and never prints a title.
    // Use 2, disable tools/subagents so the reply is plain text only.
    let mut cmd = Command::new(&path);
    cmd.arg("-p").arg(&prompt);
    if !spawn_model.trim().is_empty() {
        cmd.arg("--model").arg(&spawn_model);
    }
    cmd.arg("--effort")
        .arg("low")
        .arg("--max-turns")
        .arg("2")
        .arg("--always-approve")
        .arg("--no-subagents")
        .arg("--disable-web-search")
        .arg("--disallowed-tools")
        .arg(
            "run_terminal_cmd,run_terminal_command,web_search,web_fetch,search_replace,write,Agent,spawn_subagent,bash,bash_tool",
        );
    crate::process_util::apply_no_window_std(&mut cmd);
    if let Some(path_env) = crate::process_util::enriched_path_env() {
        cmd.env("PATH", path_env);
    }
    cmd.env("GROK_HOME", grok_home);
    crate::proxy::apply_to_std_command(&mut cmd);

    let ran = std::thread::spawn(move || cmd.output())
        .join()
        .ok()
        .and_then(|result| result.ok());
    if let Some(dir) = sealed_home.as_deref() {
        crate::agent_proc_home::discard(dir);
    }
    let output = ran?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        // Prefer stdout when present (CLI sometimes prints the title then errors).
        if let Some(title) = clean_llm_title(&stdout) {
            return Some(title);
        }
        tracing::debug!(
            "session title cli failed: status={} stderr={} stdout={}",
            output.status,
            stderr.trim(),
            stdout.trim()
        );
        return None;
    }
    clean_llm_title(&stdout)
}

/// Agent-generated work title and branch, or `None` when the headless CLI cannot name it.
pub fn name_work_for_provision(
    session_id: &str,
    message: &str,
) -> Option<(Option<String>, Option<String>)> {
    let settings = store::load_settings();
    let probe = cli_probe::probe_cli(settings.manual_cli_path.as_deref());
    let path = probe.path?;
    let session = store::load_sessions_index()
        .into_iter()
        .find(|s| s.id == session_id);
    let provider_id = crate::providers::session_route_provider_id(
        session.as_ref().and_then(|s| s.provider_id.as_deref()),
    );
    let custom_route = title_route_is_custom(Some(&provider_id));
    let model = crate::providers::spawn_model_for_provider(
        &provider_id,
        session
            .as_ref()
            .and_then(|s| s.model_id.as_deref())
            .unwrap_or(""),
    );
    let (home, sealed) = title_cli_home(&settings, custom_route).ok()?;
    let snippet: String = message.chars().take(2000).collect();
    let prompt = work_name_prompt(&snippet);
    let mut cmd = Command::new(path);
    cmd.arg("-p").arg(prompt);
    if !model.trim().is_empty() {
        cmd.arg("--model").arg(model);
    }
    cmd.args(["--effort", "low", "--max-turns", "2", "--always-approve", "--no-subagents", "--disable-web-search", "--disallowed-tools", "run_terminal_cmd,run_terminal_command,web_search,web_fetch,search_replace,write,Agent,spawn_subagent,bash,bash_tool"]);
    crate::process_util::apply_no_window_std(&mut cmd);
    if let Some(path_env) = crate::process_util::enriched_path_env() {
        cmd.env("PATH", path_env);
    }
    cmd.env("GROK_HOME", home);
    crate::proxy::apply_to_std_command(&mut cmd);
    let (tx, rx) = std::sync::mpsc::channel();
    crate::process_util::spawn_named_catch("worktree-name-cli", move || {
        let _ = tx.send(cmd.output());
    });
    let output = match rx.recv_timeout(Duration::from_secs(30)) {
        Ok(Ok(output)) => output,
        _ => {
            if let Some(dir) = sealed.as_deref() {
                crate::agent_proc_home::discard(dir);
            }
            return None;
        }
    };
    if let Some(dir) = sealed.as_deref() {
        crate::agent_proc_home::discard(dir);
    }
    parse_work_name(&String::from_utf8_lossy(&output.stdout))
}

fn work_name_prompt(snippet: &str) -> String {
    format!(
        "Name this coding task. Return JSON only: {{\"title\": \"short session title, at most 8 words in the message language\", \"branch\": \"concise kebab-case branch name\"}}.\n\
Branch requirements:\n\
- 2 to 5 meaningful English words joined by single hyphens; lowercase a-z and digits only\n\
- describe the core task (for example \"worktree-branch-naming\" or \"login-retry-backoff\")\n\
- omit articles and filler prepositions (the, a, an, of, to, and, in, for, on, with, when); never end on one\n\
- no slashes, dots, underscores, list markers, quotes, or trailing hyphens; at most 48 characters total\n\
\nUser message:\n{snippet}"
    )
}

fn parse_work_name(output: &str) -> Option<(Option<String>, Option<String>)> {
    let start = output.find('{')?;
    let end = output.rfind('}')?;
    let value: serde_json::Value = serde_json::from_str(&output[start..=end]).ok()?;
    let title = value
        .get("title")
        .and_then(serde_json::Value::as_str)
        .and_then(clean_llm_title);
    let branch = value
        .get("branch")
        .and_then(serde_json::Value::as_str)
        .and_then(crate::commands::clean_branch_slug);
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
        // Headless title often needs ~2 model turns (~10–25s); 20s was racing the CLI.
        let refined = rx.recv_timeout(Duration::from_secs(45)).ok().flatten();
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
            title_cli_grok_home(&shared, false),
            crate::process_util::user_home().join(".grok")
        );
        assert_eq!(
            title_cli_grok_home(&shared, true),
            crate::process_util::user_home().join(".grok")
        );
        let independent = store::AppSettings {
            session_data_mode: "independent".into(),
            ..store::AppSettings::default()
        };
        assert_eq!(
            title_cli_grok_home(&independent, false),
            crate::paths::agent_home_dir()
        );
        assert_eq!(
            title_cli_grok_home(&independent, true),
            crate::paths::agent_home_dir()
        );
        // 未知值按 independent 处理（与 resolve_agent_grok_home 的语义一致）。
        let invalid = store::AppSettings {
            session_data_mode: "bogus".into(),
            ..store::AppSettings::default()
        };
        assert_eq!(
            title_cli_grok_home(&invalid, false),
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
        assert_eq!(got.chars().count(), 32, "truncated to the char budget");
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
            Some((Some("Fix login".into()), Some("fix-login-flow".into())))
        );
        // 点、下划线、路径斜杠、虚词尾巴与超长都必须归一成干净 kebab-case 并在词边界截断。
        let messy =
            parse_work_name(r#"{"title":"Name worktrees","branch":"feat/fix.the_login_when.of."}"#)
                .unwrap();
        assert_eq!(messy.1.as_deref(), Some("feat-fix-login"));

        let long = parse_work_name(
            r#"{"branch":"internationalization-configuration-management-enterprise-console"}"#,
        )
        .unwrap();
        let slug = long.1.unwrap();
        assert!(slug.len() <= 48 && !slug.ends_with('-'), "{slug}");
        assert!(slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'));
    }

    #[test]
    fn work_name_parser_rejects_unusable_values() {
        assert_eq!(parse_work_name("no json"), None);
        assert_eq!(parse_work_name("{\"title\":\"\",\"branch\":\"..\"}"), None);
        assert_eq!(
            parse_work_name("{\"title\":\"\",\"branch\":\"修复\"}"),
            None
        );
    }

    #[test]
    fn work_name_prompt_asks_for_kebab_case_without_stop_words() {
        let prompt = work_name_prompt("Refactor worktree naming");
        assert!(prompt.contains("kebab-case"));
        assert!(prompt.contains("2 to 5 meaningful English words"));
        assert!(prompt.contains("48 characters"));
        assert!(prompt.contains("Refactor worktree naming"));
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
