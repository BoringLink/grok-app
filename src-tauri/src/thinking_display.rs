//! Thinking-block display preference shared with the ACP runtime.
//!
//! The UI keeps the user-facing setting in localStorage (`grok.thinkingExpanded`
//! — mirrors `ThinkingExpandPref`). Host mirrors it here so the ACP reader can
//! drop `agent_thought_chunk` updates before decoding when the user chose
//! `hide`: no thought text is parsed, journaled, or emitted to the UI.
//!
//! Persisted under `{app_data}/thinking-display.json` so the first ACP updates
//! after launch are already filtered before the webview hydrates.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

const AUTO_COLLAPSE: &str = "auto-collapse";
const KEEP_OPEN: &str = "keep-open";
const HIDE: &str = "hide";

static THOUGHTS_HIDDEN: AtomicBool = AtomicBool::new(false);

/// Canonicalize a pref value; unknown / empty falls back to `auto-collapse`.
fn normalize(raw: &str) -> &'static str {
    match raw.trim() {
        KEEP_OPEN => KEEP_OPEN,
        HIDE => HIDE,
        _ => AUTO_COLLAPSE,
    }
}

/// Update the live mode without touching disk.
fn set_mode(raw: &str) -> &'static str {
    let mode = normalize(raw);
    THOUGHTS_HIDDEN.store(mode == HIDE, Ordering::Relaxed);
    mode
}

/// True when thought stream chunks must be dropped before decoding.
pub(crate) fn thoughts_hidden() -> bool {
    THOUGHTS_HIDDEN.load(Ordering::Relaxed)
}

fn pref_file() -> PathBuf {
    crate::paths::app_data_root().join("thinking-display.json")
}

/// Normalize, set the live mode, and persist to app data.
pub(crate) fn save_persisted(raw: &str) -> Result<&'static str, String> {
    let mode = set_mode(raw);
    let _ = crate::paths::ensure_app_dirs();
    let body = serde_json::json!({ "mode": mode }).to_string();
    crate::store_lock::write_bytes_atomic(&pref_file(), body.as_bytes())?;
    Ok(mode)
}

/// Load the persisted mode at startup (missing / corrupt → default).
pub(crate) fn load_persisted() {
    let raw = std::fs::read_to_string(pref_file()).unwrap_or_default();
    let stored = serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v.get("mode").and_then(|m| m.as_str()).map(str::to_string))
        .unwrap_or_default();
    set_mode(&stored);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_accepts_known_modes_and_falls_back() {
        assert_eq!(normalize("auto-collapse"), AUTO_COLLAPSE);
        assert_eq!(normalize("keep-open"), KEEP_OPEN);
        assert_eq!(normalize("hide"), HIDE);
        assert_eq!(normalize("  hide "), HIDE);
        assert_eq!(normalize(""), AUTO_COLLAPSE);
        assert_eq!(normalize("unknown"), AUTO_COLLAPSE);
    }
}
