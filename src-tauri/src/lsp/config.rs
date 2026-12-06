use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const DEFAULT_STARTUP_TIMEOUT_MS: u64 = 10_000;
const MAX_STARTUP_TIMEOUT_MS: u64 = 60_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ConfigSource {
    User,
    Project,
}

impl ConfigSource {
    pub(super) fn as_str(&self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Project => "project",
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct ServerConfig {
    pub name: String,
    pub source: ConfigSource,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub extension_to_language: BTreeMap<String, String>,
    pub startup_timeout_ms: u64,
    pub env: BTreeMap<String, String>,
    pub reason: Option<String>,
}

#[derive(Debug, Default)]
pub(super) struct LoadedConfig {
    pub servers: Vec<ServerConfig>,
    pub project_config_used: bool,
    pub errors: Vec<String>,
}

#[derive(Debug)]
struct RawServer {
    source: ConfigSource,
    value: Value,
}

pub(super) fn load_project_config(root: &Path, trusted: bool) -> LoadedConfig {
    let home = crate::process_util::user_home();
    let user_file = home.join(".grok").join("lsp.json");
    let project_file = root.join(".grok").join("lsp.json");
    load_config_files(&user_file, &project_file, root, trusted)
}

fn load_config_files(
    user_file: &Path,
    project_file: &Path,
    project_root: &Path,
    project_trusted: bool,
) -> LoadedConfig {
    let mut raw_servers = BTreeMap::new();
    let mut errors = Vec::new();
    read_server_file(
        user_file,
        None,
        ConfigSource::User,
        &mut raw_servers,
        &mut errors,
    );

    if project_trusted {
        read_server_file(
            project_file,
            Some(project_root),
            ConfigSource::Project,
            &mut raw_servers,
            &mut errors,
        );
    }

    let servers = raw_servers
        .into_iter()
        .map(|(name, raw)| validate_server(name, raw))
        .collect();
    LoadedConfig {
        servers,
        project_config_used: project_trusted,
        errors,
    }
}

fn read_server_file(
    path: &Path,
    boundary: Option<&Path>,
    source: ConfigSource,
    servers: &mut BTreeMap<String, RawServer>,
    errors: &mut Vec<String>,
) {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return;
    };
    if !metadata.is_file() && !metadata.file_type().is_symlink() {
        errors.push(format!(
            "{} LSP config is not a regular file",
            source.as_str()
        ));
        return;
    }
    if !path.is_file() {
        errors.push(format!(
            "{} LSP config is not a regular file",
            source.as_str()
        ));
        return;
    }
    let Ok(canonical_file) = path.canonicalize() else {
        errors.push(format!("{} LSP config is unavailable", source.as_str()));
        return;
    };
    if let Some(root) = boundary {
        let Ok(canonical_root) = root.canonicalize() else {
            errors.push("project root is unavailable".into());
            return;
        };
        if !canonical_file.starts_with(canonical_root) {
            errors.push("project LSP config is outside the project root".into());
            return;
        }
    }

    let Ok(contents) = std::fs::read(&canonical_file) else {
        errors.push(format!("{} LSP config is unreadable", source.as_str()));
        return;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&contents) else {
        errors.push(format!("{} LSP config is invalid JSON", source.as_str()));
        return;
    };
    let Some(entries) = server_entries(&value) else {
        errors.push(format!(
            "{} LSP config must contain server entries",
            source.as_str()
        ));
        return;
    };
    entries.iter().for_each(|(name, value)| {
        servers.insert(
            name.clone(),
            RawServer {
                source: source.clone(),
                value: value.clone(),
            },
        );
    });
}

fn server_entries(value: &Value) -> Option<&Map<String, Value>> {
    let object = value.as_object()?;
    match object.get("servers") {
        Some(servers) => servers.as_object(),
        None => Some(object),
    }
}

fn validate_server(name: String, raw: RawServer) -> ServerConfig {
    let mut config = ServerConfig {
        name,
        source: raw.source,
        command: None,
        args: Vec::new(),
        extension_to_language: BTreeMap::new(),
        startup_timeout_ms: DEFAULT_STARTUP_TIMEOUT_MS,
        env: BTreeMap::new(),
        reason: None,
    };
    let Some(object) = raw.value.as_object() else {
        config.reason = Some("server entry must be an object".into());
        return config;
    };

    let Some(command) = object.get("command").and_then(Value::as_str) else {
        config.reason = Some("command must be a non-empty PATH command".into());
        return config;
    };
    if command.trim().is_empty() || command.contains('\0') || !is_path_command(command) {
        config.reason = Some("command must be a non-empty PATH command".into());
        return config;
    }
    config.command = Some(command.to_string());

    let Some(args) = object.get("args").and_then(Value::as_array) else {
        config.reason = Some("args must be an array of strings".into());
        return config;
    };
    let parsed_args = args
        .iter()
        .map(|arg| {
            arg.as_str()
                .filter(|arg| !arg.contains('\0'))
                .map(str::to_owned)
                .ok_or_else(|| "args must contain only NUL-free strings".to_string())
        })
        .collect::<Result<Vec<_>, _>>();
    match parsed_args {
        Ok(args) => config.args = args,
        Err(reason) => {
            config.reason = Some(reason);
            return config;
        }
    }

    if let Some(timeout) = object.get("startupTimeout") {
        match timeout.as_u64().filter(|timeout| *timeout > 0) {
            Some(timeout) => config.startup_timeout_ms = timeout.min(MAX_STARTUP_TIMEOUT_MS),
            None => {
                config.reason = Some("startupTimeout must be a positive integer".into());
                return config;
            }
        }
    }

    if let Some(mapping) = object.get("extensionToLanguage") {
        let Some(mapping) = mapping.as_object() else {
            config.reason = Some("extensionToLanguage must be an object".into());
            return config;
        };
        for (extension, language) in mapping {
            let Some(language) = language.as_str() else {
                config.reason = Some("extensionToLanguage values must be strings".into());
                return config;
            };
            if extension.contains('\0') || language.contains('\0') {
                config.reason = Some("extensionToLanguage must be NUL-free".into());
                return config;
            }
            config
                .extension_to_language
                .insert(extension.clone(), language.to_string());
        }
    }

    if let Some(env) = object.get("env") {
        let Some(env) = env.as_object() else {
            config.reason = Some("env must be an object of strings".into());
            return config;
        };
        for (key, value) in env {
            let Some(value) = value.as_str() else {
                config.reason = Some("env must contain only strings".into());
                return config;
            };
            if !valid_env_key(key) || value.contains('\0') {
                config.reason = Some("env keys and values must be valid and NUL-free".into());
                return config;
            }
            config.env.insert(key.clone(), value.to_string());
        }
    }
    config
}

fn is_path_command(command: &str) -> bool {
    !command.is_empty()
        && !command.contains('/')
        && !command.contains('\\')
        && command != "."
        && command != ".."
}

fn valid_env_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|byte| byte == b'_' || byte.is_ascii_alphanumeric())
        && !key.as_bytes()[0].is_ascii_digit()
}

pub(super) fn resolve_command(command: &str) -> Result<PathBuf, String> {
    if !is_path_command(command) {
        return Err("command must resolve through PATH".into());
    }
    let resolved =
        which::which(command).map_err(|_| "command was not found on PATH".to_string())?;
    if !crate::process_util::looks_runnable(&resolved) {
        return Err("command on PATH is not runnable".into());
    }
    resolve_executable_path(resolved)
}

fn resolve_executable_path(path: PathBuf) -> Result<PathBuf, String> {
    if is_node_modules_bin(&path) {
        return Err("commands from node_modules/.bin are not allowed".into());
    }
    let canonical = path
        .canonicalize()
        .map_err(|_| "command on PATH is unavailable".to_string())?;
    if is_node_modules_bin(&canonical) {
        return Err("commands from node_modules/.bin are not allowed".into());
    }
    Ok(canonical)
}

fn is_node_modules_bin(path: &Path) -> bool {
    let components: Vec<String> = path
        .components()
        .filter_map(|component| component.as_os_str().to_str())
        .map(str::to_ascii_lowercase)
        .collect();
    components
        .windows(2)
        .any(|pair| pair[0] == "node_modules" && pair[1] == ".bin")
}

pub(super) fn filtered_env(
    inherited: impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    configured: &BTreeMap<String, String>,
) -> BTreeMap<std::ffi::OsString, std::ffi::OsString> {
    let mut filtered = BTreeMap::new();
    inherited
        .filter_map(|(key, value)| {
            let name = key.to_string_lossy();
            (allowed_inherited_env(&name) && !is_sensitive_env_key(&name)).then_some((key, value))
        })
        .for_each(|(key, value)| {
            filtered.insert(key, value);
        });
    configured.iter().for_each(|(key, value)| {
        if valid_env_key(key)
            && !allowed_inherited_env(key)
            && !is_sensitive_env_key(key)
            && !value.contains('\0')
        {
            filtered.insert(key.into(), value.into());
        }
    });
    filtered
}

fn allowed_inherited_env(key: &str) -> bool {
    key.eq_ignore_ascii_case("PATH")
        || key.eq_ignore_ascii_case("HOME")
        || key.eq_ignore_ascii_case("LANG")
        || key.to_ascii_uppercase().starts_with("LC_")
}

fn is_sensitive_env_key(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    key.starts_with("GROK_")
        || key == "XAI_API_KEY"
        || key.contains("TOKEN")
        || key.contains("SECRET")
        || key.contains("PASSWORD")
        || key.contains("CREDENTIAL")
        || key.contains("API_KEY")
        || key.contains("PROXY")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("grok-lsp-{label}-{suffix}"));
        std::fs::create_dir_all(&path).expect("temp dir");
        path
    }

    fn entry(command: &str) -> Value {
        serde_json::json!({"command": command, "args": [], "extensionToLanguage": {"ts":"typescript"}})
    }

    #[test]
    fn config_merge_project_wins_and_untrusted_project_is_not_read() {
        let root = temp_dir("merge");
        let user_grok = root.join("user/.grok");
        let project_grok = root.join("project/.grok");
        std::fs::create_dir_all(&user_grok).expect("user config dir");
        std::fs::create_dir_all(&project_grok).expect("project config dir");
        let user_file = user_grok.join("lsp.json");
        let project_file = project_grok.join("lsp.json");
        std::fs::write(
            &user_file,
            serde_json::json!({"servers":{"ts":entry("user-ts"),"py":entry("python-ls")}})
                .to_string(),
        )
        .expect("user config");
        std::fs::write(
            &project_file,
            serde_json::json!({"servers":{"ts":entry("project-ts")}}).to_string(),
        )
        .expect("project config");
        let project_root = project_grok.parent().expect("project root");

        let trusted = load_config_files(&user_file, &project_file, project_root, true);
        assert!(trusted.project_config_used);
        assert_eq!(trusted.servers.len(), 2);
        assert_eq!(trusted.servers[0].name, "py");
        let ts = trusted
            .servers
            .iter()
            .find(|server| server.name == "ts")
            .expect("ts");
        assert_eq!(ts.source, ConfigSource::Project);
        assert_eq!(ts.command.as_deref(), Some("project-ts"));

        let untrusted = load_config_files(&user_file, &project_file, project_root, false);
        assert!(!untrusted.project_config_used);
        assert_eq!(untrusted.servers.len(), 2);
        let ts = untrusted
            .servers
            .iter()
            .find(|server| server.name == "ts")
            .expect("ts");
        assert_eq!(ts.source, ConfigSource::User);
        assert_eq!(ts.command.as_deref(), Some("user-ts"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn invalid_config_entries_are_rejected_without_aborting_other_entries() {
        let root = temp_dir("invalid");
        let user = root.join("user-lsp.json");
        let project = root.join("project-lsp.json");
        std::fs::write(
            &user,
            serde_json::json!({
                "servers": {
                    "empty": {"command":"", "args":[]},
                    "args": {"command":"server", "args":"no"},
                    "valid": entry("server"),
                    "nul": {"command":"server", "args":["bad\0arg"]}
                }
            })
            .to_string(),
        )
        .expect("user config");
        let loaded = load_config_files(&user, &project, &root, false);
        assert_eq!(loaded.servers.len(), 4);
        assert!(loaded
            .servers
            .iter()
            .filter(|server| server.name != "valid")
            .all(|server| server.reason.is_some()));
        assert!(loaded
            .servers
            .iter()
            .find(|server| server.name == "valid")
            .expect("valid")
            .reason
            .is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn project_config_symlink_cannot_escape_project_root() {
        let root = temp_dir("boundary");
        let project_root = root.join("project");
        let external = root.join("outside.json");
        std::fs::create_dir_all(project_root.join(".grok")).expect("config dir");
        std::fs::write(
            &external,
            serde_json::json!({"servers":{"x":entry("server")}}).to_string(),
        )
        .expect("external config");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&external, project_root.join(".grok/lsp.json"))
            .expect("symlink");
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(&external, project_root.join(".grok/lsp.json"))
            .expect("symlink");
        let absent_user = root.join("missing-user.json");
        let loaded = load_config_files(
            &absent_user,
            &project_root.join(".grok/lsp.json"),
            &project_root,
            true,
        );
        assert!(loaded.servers.is_empty());
        assert_eq!(
            loaded.errors,
            vec!["project LSP config is outside the project root"]
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn environment_filter_keeps_allowed_variables_and_removes_secrets_and_proxy() {
        let inherited = vec![
            (OsString::from("PATH"), OsString::from("/usr/bin")),
            (OsString::from("HOME"), OsString::from("/home/test")),
            (OsString::from("LANG"), OsString::from("en_US.UTF-8")),
            (OsString::from("LC_ALL"), OsString::from("C")),
            (OsString::from("XAI_API_KEY"), OsString::from("secret")),
            (OsString::from("GROK_APP_TOKEN"), OsString::from("secret")),
            (
                OsString::from("HTTPS_PROXY"),
                OsString::from("http://user:pass@proxy"),
            ),
            (OsString::from("APP_TOKEN"), OsString::from("secret")),
        ];
        let configured = BTreeMap::from([
            ("CUSTOM_MODE".into(), "test".into()),
            ("GROK_TOKEN".into(), "secret".into()),
            ("HTTP_PROXY".into(), "http://secret".into()),
        ]);
        let filtered = filtered_env(inherited.into_iter(), &configured);
        let keys: Vec<String> = filtered
            .keys()
            .map(|key| key.to_string_lossy().into_owned())
            .collect();
        assert!(keys.iter().any(|key| key == "PATH"));
        assert!(keys.iter().any(|key| key == "HOME"));
        assert!(keys.iter().any(|key| key == "LANG"));
        assert!(keys.iter().any(|key| key == "LC_ALL"));
        assert!(keys.iter().any(|key| key == "CUSTOM_MODE"));
        assert!(!keys.iter().any(|key| is_sensitive_env_key(key)));
        assert!(!keys.iter().any(|key| key == "APP_TOKEN"));
    }

    #[test]
    fn command_args_and_environment_reject_nul() {
        let root = temp_dir("nul");
        let user = root.join("user-lsp.json");
        let project = root.join("project-lsp.json");
        std::fs::write(
            &user,
            r#"{"servers":{"command":{"command":"bad\u0000cmd","args":[]},"argument":{"command":"ok","args":["a\u0000b"]},"env":{"command":"ok","args":[],"env":{"X":"bad\u0000value"}}}}"#,
        )
        .expect("user config");
        let loaded = load_config_files(&user, &project, &root, false);
        assert!(loaded.servers.iter().all(|server| server.reason.is_some()));
        assert!(loaded
            .servers
            .iter()
            .any(|server| server.reason.as_deref()
                == Some("command must be a non-empty PATH command")));
        assert!(loaded
            .servers
            .iter()
            .any(|server| server.reason.as_deref()
                == Some("args must contain only NUL-free strings")));
        assert!(loaded.servers.iter().any(|server| server.reason.as_deref()
            == Some("env keys and values must be valid and NUL-free")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn node_modules_bin_commands_are_not_eligible() {
        let root = Path::new("/workspace/node_modules/.bin/language-server");
        assert!(is_node_modules_bin(root));
        assert!(!is_node_modules_bin(Path::new(
            "/usr/local/bin/language-server"
        )));
    }

    #[cfg(unix)]
    #[test]
    fn node_modules_bin_symlink_is_rejected_before_canonicalization() {
        use std::os::unix::fs::symlink;

        let root = temp_dir("node-modules-bin-link");
        let bin = root.join("node_modules/.bin");
        std::fs::create_dir_all(&bin).expect("bin dir");
        let shim = bin.join("language-server");
        symlink("/bin/sh", &shim).expect("shim");

        let result = resolve_executable_path(shim);

        assert_eq!(
            result.unwrap_err(),
            "commands from node_modules/.bin are not allowed"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn startup_timeout_is_capped_at_sixty_seconds() {
        let config = validate_server(
            "server".into(),
            RawServer {
                source: ConfigSource::User,
                value: serde_json::json!({"command":"server","args":[],"startupTimeout":90000}),
            },
        );
        assert_eq!(config.startup_timeout_ms, MAX_STARTUP_TIMEOUT_MS);
    }
}
