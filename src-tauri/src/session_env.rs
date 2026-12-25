//! Per-session environment variable overrides injected into the agent runtime
//! (in-memory, process lifetime).
//!
//! Users can define key/value env vars for one App chat (for example a test
//! API key + base URL while debugging an agent with a small inherited env).
//! The agent runtime is the primary target; local terminals opened in the same
//! workspace inherit the values as a side benefit. Values may be secrets:
//!
//! - Never persisted to disk, never logged, never echoed in error messages.
//! - Cleared when the app quits (process exit) or when the chat is deleted.
//! - Applied to local agent spawns (`SpawnOptions.extra_env`); local terminal
//!   PTYs owned by the chat inherit them too. SSH remote agents cannot receive
//!   them.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const MAX_SESSION_ENV_VARS: usize = 64;
pub const MAX_ENV_KEY_CHARS: usize = 128;
pub const MAX_ENV_VALUE_BYTES: usize = 16 * 1024;
/// Total env block cap aligned with the OS environment limits (Windows
/// CreateProcess env block is ~32 KiB). Matches SESSION_ENV_TOTAL_MAX in TS.
pub const MAX_TOTAL_ENV_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionEnvVar {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionEnvView {
    pub session_id: String,
    pub vars: Vec<SessionEnvVar>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionEnvSetResult {
    pub session_id: String,
    pub vars: Vec<SessionEnvVar>,
    /// "requested" when this session is the live agent slot and a soft respawn
    /// was triggered, else "none".
    pub agent_restart: String,
}

const RESERVED_KEYS: [&str; 3] = ["GROK_HOME", "GROK_SESSION_ID", "WSLENV"];
const RESERVED_PREFIX: &str = "GROK_APP_";

type VarPairs = Vec<(String, String)>;

fn registry() -> &'static Mutex<HashMap<String, VarPairs>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, VarPairs>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Key text safe to put in an error message (bounded; never a value).
fn key_for_error(key: &str) -> String {
    const MAX: usize = 64;
    let escaped: String = key.chars().flat_map(char::escape_default).collect();
    if escaped.chars().count() <= MAX {
        escaped
    } else {
        let mut out: String = escaped.chars().take(MAX).collect();
        out.push('…');
        out
    }
}

fn is_reserved_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    RESERVED_KEYS.contains(&upper.as_str()) || upper.starts_with(RESERVED_PREFIX)
}

fn validate_key(raw: &str) -> Result<String, String> {
    let key = raw.trim();
    if key.is_empty() {
        return Err("invalid env key: (empty)".into());
    }
    let invalid = || format!("invalid env key: {}", key_for_error(key));
    if !key.is_ascii() || key.len() > MAX_ENV_KEY_CHARS {
        return Err(invalid());
    }
    let bytes = key.as_bytes();
    let first = bytes[0];
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return Err(invalid());
    }
    if !bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
    {
        return Err(invalid());
    }
    Ok(key.to_string())
}

fn validate_value(key: &str, value: &str) -> Result<(), String> {
    if value.contains('\0') {
        return Err(format!("env value contains NUL byte: {key}"));
    }
    if value.len() > MAX_ENV_VALUE_BYTES {
        return Err(format!(
            "env value too large: {key} (max {MAX_ENV_VALUE_BYTES} bytes)"
        ));
    }
    Ok(())
}

/// Validate + normalize an ordered list of session env vars.
///
/// Keys are trimmed and checked; values are preserved verbatim (an empty value
/// is valid). Errors name the offending key but never include a value.
/// User-provided order is kept.
pub fn normalize_vars(vars: Vec<SessionEnvVar>) -> Result<Vec<SessionEnvVar>, String> {
    if vars.len() > MAX_SESSION_ENV_VARS {
        return Err(format!(
            "too many env vars: {} (max {MAX_SESSION_ENV_VARS})",
            vars.len()
        ));
    }
    let mut seen: HashSet<String> = HashSet::with_capacity(vars.len());
    let mut out: Vec<SessionEnvVar> = Vec::with_capacity(vars.len());
    let mut total_bytes: usize = 0;
    for var in vars {
        let key = validate_key(&var.key)?;
        if is_reserved_key(&key) {
            return Err(format!("reserved env key: {}", key_for_error(&key)));
        }
        if !seen.insert(key.to_ascii_uppercase()) {
            return Err(format!("duplicate env key: {}", key_for_error(&key)));
        }
        validate_value(&key, &var.value)?;
        total_bytes = total_bytes
            .saturating_add(key.len())
            .saturating_add(1)
            .saturating_add(var.value.len())
            .saturating_add(1);
        if total_bytes > MAX_TOTAL_ENV_BYTES {
            return Err(format!(
                "session env too large: {total_bytes} bytes (max {MAX_TOTAL_ENV_BYTES})"
            ));
        }
        out.push(SessionEnvVar {
            key,
            value: var.value,
        });
    }
    Ok(out)
}

/// SHA-256 fingerprint of an ordered env list. Reuse gates compare spawn-time
/// env through this digest without holding or logging raw values.
pub fn fingerprint_pairs(pairs: &[(String, String)]) -> String {
    let mut hasher = Sha256::new();
    for (key, value) in pairs {
        // Validated keys/values never contain NUL, so this framing is unambiguous.
        hasher.update(key.as_bytes());
        hasher.update([0u8]);
        hasher.update(value.as_bytes());
        hasher.update([0u8]);
    }
    hex::encode(hasher.finalize())
}

/// Stored vars for one chat (empty when unset).
pub fn get(session_id: &str) -> Vec<SessionEnvVar> {
    let id = session_id.trim();
    if id.is_empty() {
        return Vec::new();
    }
    registry()
        .lock()
        .get(id)
        .map(|pairs| {
            pairs
                .iter()
                .map(|(key, value)| SessionEnvVar {
                    key: key.clone(),
                    value: value.clone(),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Replace the stored vars for one chat. An empty list removes the entry.
/// Validation runs before touching the registry, so a rejected update keeps
/// the previous values.
pub fn set(session_id: &str, vars: Vec<SessionEnvVar>) -> Result<Vec<SessionEnvVar>, String> {
    let id = session_id.trim();
    if id.is_empty() {
        return Err("session id empty".into());
    }
    let normalized = normalize_vars(vars)?;
    let mut reg = registry().lock();
    if normalized.is_empty() {
        reg.remove(id);
    } else {
        let pairs: VarPairs = normalized
            .iter()
            .map(|v| (v.key.clone(), v.value.clone()))
            .collect();
        reg.insert(id.to_string(), pairs);
    }
    Ok(normalized)
}

pub fn remove(session_id: &str) {
    let id = session_id.trim();
    if !id.is_empty() {
        registry().lock().remove(id);
    }
}

pub fn pairs_for_session(session_id: &str) -> Vec<(String, String)> {
    let id = session_id.trim();
    if id.is_empty() {
        return Vec::new();
    }
    registry().lock().get(id).cloned().unwrap_or_default()
}

/// Terminal tabs use `session:<id>` owner keys (see `src/lib/sideWorkbench.ts`);
/// draft tabs and other scopes get no session env.
pub fn pairs_for_owner_key(owner_key: Option<&str>) -> Vec<(String, String)> {
    let Some(raw) = owner_key else {
        return Vec::new();
    };
    let Some(rest) = raw.trim().strip_prefix("session:") else {
        return Vec::new();
    };
    pairs_for_session(rest)
}

pub fn is_empty(session_id: &str) -> bool {
    let id = session_id.trim();
    if id.is_empty() {
        return true;
    }
    registry().lock().get(id).is_none_or(Vec::is_empty)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn var(key: &str, value: &str) -> SessionEnvVar {
        SessionEnvVar {
            key: key.into(),
            value: value.into(),
        }
    }

    fn unique_id(tag: &str) -> String {
        format!("test-env-{tag}-{}", uuid::Uuid::new_v4())
    }

    #[test]
    fn normalize_trims_keys_keeps_value_and_order() {
        let out = normalize_vars(vec![
            var("  ZED ", "  keep spaces \n"),
            var("ALPHA", ""),
            var("_private_1", "v"),
        ])
        .expect("valid vars");
        assert_eq!(
            out,
            vec![
                var("ZED", "  keep spaces \n"),
                var("ALPHA", ""),
                var("_private_1", "v"),
            ]
        );
    }

    #[test]
    fn normalize_rejects_oversized_total_env_block() {
        let chunk = "a".repeat(MAX_ENV_VALUE_BYTES);
        let err = normalize_vars(vec![var("A", &chunk), var("B", &chunk)]).unwrap_err();
        assert!(err.contains("session env too large"), "{err}");
    }

    #[test]
    fn normalize_rejects_too_many_vars() {
        let at_limit: Vec<SessionEnvVar> = (0..MAX_SESSION_ENV_VARS)
            .map(|i| var(&format!("KEY_{i}"), "v"))
            .collect();
        assert_eq!(
            normalize_vars(at_limit).unwrap().len(),
            MAX_SESSION_ENV_VARS
        );

        let over_limit: Vec<SessionEnvVar> = (0..=MAX_SESSION_ENV_VARS)
            .map(|i| var(&format!("KEY_{i}"), "v"))
            .collect();
        let err = normalize_vars(over_limit).unwrap_err();
        assert!(err.contains("too many env vars"), "{err}");
    }

    #[test]
    fn normalize_rejects_invalid_keys() {
        for bad in [
            "",
            "   ",
            "1LEADING_DIGIT",
            "WITH-DASH",
            "WITH.DOT",
            "WITH SPACE",
            "ÜNICODE",
            "A=B",
        ] {
            let err = normalize_vars(vec![var(bad, "v")]).unwrap_err();
            assert!(err.starts_with("invalid env key:"), "{bad:?} -> {err}");
        }
        let too_long = "A".repeat(MAX_ENV_KEY_CHARS + 1);
        assert!(normalize_vars(vec![var(&too_long, "v")])
            .unwrap_err()
            .starts_with("invalid env key:"));
        let max_len = "A".repeat(MAX_ENV_KEY_CHARS);
        assert!(normalize_vars(vec![var(&max_len, "v")]).is_ok());
    }

    #[test]
    fn normalize_rejects_reserved_keys_case_insensitively() {
        for reserved in [
            "GROK_HOME",
            "grok_home",
            "Grok_Session_Id",
            "GROK_SESSION_ID",
            "GROK_APP_FOO",
            "grok_app_",
            "WSLENV",
            "wslenv",
        ] {
            let err = normalize_vars(vec![var(reserved, "v")]).unwrap_err();
            assert!(err.starts_with("reserved env key:"), "{reserved} -> {err}");
        }
        // Prefix needs the trailing underscore; other GROK_* names are allowed.
        assert!(normalize_vars(vec![var("GROK_APP", "v")]).is_ok());
        assert!(normalize_vars(vec![var("GROK_API_KEY", "v")]).is_ok());
        assert!(normalize_vars(vec![var("OPENAI_BASE_URL", "v")]).is_ok());
    }

    #[test]
    fn normalize_rejects_case_insensitive_duplicates() {
        let err = normalize_vars(vec![var("FOO", "1"), var("foo", "2")]).unwrap_err();
        assert!(err.starts_with("duplicate env key:"), "{err}");
        assert!(normalize_vars(vec![var("FOO", "1"), var("FOO", "2")]).is_err());
    }

    #[test]
    fn normalize_rejects_nul_and_oversized_values_without_echoing_value() {
        let secret = "fixture-value-not-a-credential";
        let err = normalize_vars(vec![var("API_KEY", &format!("{secret}\0x"))]).unwrap_err();
        assert!(err.contains("NUL"), "{err}");
        assert!(!err.contains(secret), "error leaked value: {err}");

        let big = "x".repeat(MAX_ENV_VALUE_BYTES + 1);
        let err = normalize_vars(vec![var("API_KEY", &big)]).unwrap_err();
        assert!(err.contains("too large"), "{err}");
        assert!(!err.contains("xxxx"), "error leaked value: {err}");

        let exact = "x".repeat(MAX_ENV_VALUE_BYTES);
        assert!(normalize_vars(vec![var("API_KEY", &exact)]).is_ok());
    }

    #[test]
    fn set_get_remove_roundtrip_and_empty_clears() {
        let id = unique_id("roundtrip");
        assert!(is_empty(&id));
        assert!(get(&id).is_empty());

        let stored = set(&id, vec![var("FOO", "bar"), var("EMPTY", "")]).unwrap();
        assert_eq!(stored, vec![var("FOO", "bar"), var("EMPTY", "")]);
        assert!(!is_empty(&id));
        assert_eq!(get(&id), stored);
        assert_eq!(
            pairs_for_session(&id),
            vec![
                ("FOO".to_string(), "bar".to_string()),
                ("EMPTY".to_string(), String::new()),
            ]
        );

        // Replace keeps the new order.
        let replaced = set(&id, vec![var("B", "2"), var("A", "1")]).unwrap();
        assert_eq!(replaced, vec![var("B", "2"), var("A", "1")]);
        assert_eq!(get(&id), replaced);

        // Rejected update leaves the previous values untouched.
        assert!(set(&id, vec![var("BAD-KEY", "x")]).is_err());
        assert_eq!(get(&id), replaced);

        // Empty list removes the entry.
        assert!(set(&id, vec![]).unwrap().is_empty());
        assert!(is_empty(&id));
        assert!(get(&id).is_empty());

        // Remove is idempotent.
        let _ = set(&id, vec![var("FOO", "bar")]).unwrap();
        remove(&id);
        remove(&id);
        assert!(is_empty(&id));
    }

    #[test]
    fn set_rejects_empty_session_id() {
        assert!(set("   ", vec![var("FOO", "bar")]).is_err());
        assert!(set("   ", vec![]).is_err());
    }

    #[test]
    fn owner_key_mapping_only_accepts_session_scope() {
        let id = unique_id("owner");
        set(&id, vec![var("TOKEN", "abc")]).unwrap();
        let expected = vec![("TOKEN".to_string(), "abc".to_string())];

        assert_eq!(
            pairs_for_owner_key(Some(&format!("session:{id}"))),
            expected
        );
        assert_eq!(
            pairs_for_owner_key(Some(&format!(" session:{id} "))),
            expected
        );
        assert!(pairs_for_owner_key(Some("draft:/tmp/work")).is_empty());
        assert!(pairs_for_owner_key(Some("session:")).is_empty());
        assert!(pairs_for_owner_key(Some("other:abc")).is_empty());
        assert!(pairs_for_owner_key(None).is_empty());
        remove(&id);
    }

    #[test]
    fn fingerprint_changes_with_keys_values_and_order() {
        let a = vec![("A".to_string(), "1".to_string())];
        let b = vec![("A".to_string(), "2".to_string())];
        let c = vec![
            ("A".to_string(), "1".to_string()),
            ("B".to_string(), "2".to_string()),
        ];
        let d = vec![
            ("B".to_string(), "2".to_string()),
            ("A".to_string(), "1".to_string()),
        ];
        assert_eq!(fingerprint_pairs(&a), fingerprint_pairs(&a));
        assert_ne!(fingerprint_pairs(&a), fingerprint_pairs(&b));
        assert_ne!(fingerprint_pairs(&a), fingerprint_pairs(&c));
        assert_ne!(fingerprint_pairs(&c), fingerprint_pairs(&d));
        // Empty list has a stable digest (not empty string).
        assert_eq!(fingerprint_pairs(&[]).len(), 64);
        assert_ne!(fingerprint_pairs(&[]), fingerprint_pairs(&a));
    }

    #[test]
    fn wire_shape_is_camel_case() {
        let view = SessionEnvView {
            session_id: "s1".into(),
            vars: vec![var("K", "v")],
        };
        let json = serde_json::to_value(&view).unwrap();
        assert_eq!(json["sessionId"], "s1");
        assert_eq!(json["vars"][0]["key"], "K");
        assert_eq!(json["vars"][0]["value"], "v");

        let result = SessionEnvSetResult {
            session_id: "s1".into(),
            vars: vec![],
            agent_restart: "requested".into(),
        };
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(json["sessionId"], "s1");
        assert_eq!(json["agentRestart"], "requested");
        assert!(json["vars"].as_array().unwrap().is_empty());
    }
}
