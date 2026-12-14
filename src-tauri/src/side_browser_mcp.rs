//! Agent-facing side-browser MCP (stdio Node script, injected per session).

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

pub const SIDE_BROWSER_MCP_SCRIPT: &str = include_str!("../../scripts/browser-mcp.mjs");
pub const SIDE_BROWSER_MCP_SCRIPT_FILE: &str = "browser-mcp.mjs";
pub const SIDE_BROWSER_MCP_SERVER: &str = "side-browser";

pub fn mcp_home() -> PathBuf {
    crate::paths::app_data_root()
        .join("mcp")
        .join("side-browser")
}

pub fn write_script(home: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(home).map_err(|e| format!("side browser mcp home: {e}"))?;
    let dest = home.join(SIDE_BROWSER_MCP_SCRIPT_FILE);
    if fs::read_to_string(&dest).unwrap_or_default() != SIDE_BROWSER_MCP_SCRIPT {
        fs::write(&dest, SIDE_BROWSER_MCP_SCRIPT)
            .map_err(|e| format!("write browser mcp script: {e}"))?;
    }
    Ok(dest)
}

pub fn mcp_server_acp_entry(session_id: &str, project_cwd: Option<&str>) -> Option<Value> {
    let sid = session_id.trim();
    if sid.is_empty() {
        return None;
    }
    let script = write_script(&mcp_home()).ok()?;
    let node = resolve_node();
    let endpoint = crate::session_api::endpoint_path();
    let mut env = vec![
        json!({ "name": "GROK_APP_BROWSER_ENDPOINT", "value": endpoint.display().to_string() }),
        json!({ "name": "GROK_APP_SESSION_ID", "value": sid }),
    ];
    if let Some(cwd) = project_cwd.map(str::trim).filter(|value| !value.is_empty()) {
        env.push(json!({ "name": "GROK_APP_PROJECT_PATH", "value": cwd }));
    }
    Some(
        json!({ "name": SIDE_BROWSER_MCP_SERVER, "command": node, "args": [script.display().to_string()], "env": env }),
    )
}

fn resolve_node() -> String {
    static NODE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    NODE.get_or_init(|| crate::official_aux::which_node().unwrap_or_else(|| "node".to_string()))
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blank_session_id_is_rejected() {
        assert!(mcp_server_acp_entry("  ", None).is_none());
    }

    #[test]
    fn documented_tools_match_script_declarations() {
        let expected = [
            "browser_tabs",
            "browser_open",
            "browser_navigate",
            "browser_snapshot",
            "browser_act",
            "browser_eval",
            "browser_inspect",
            "browser_console",
            "browser_network",
            "browser_screenshot",
            "browser_devtools",
            "browser_devtools_register",
        ];
        let block = SIDE_BROWSER_MCP_SCRIPT
            .split_once("const tools = [")
            .and_then(|(_, tail)| tail.split_once("\n];"))
            .map(|(tools, _)| tools)
            .expect("script contains tools declaration");
        // 工具声明是多行对象，按 `name: "browser_…"` 出现顺序取名（描述里不要写
        // 这个前缀，否则守卫会多认一个工具）。
        let declarations = block
            .match_indices("name: \"browser_")
            .map(|(index, _)| {
                let rest = &block[index + "name: \"".len()..];
                rest.split_once('"')
                    .map(|(name, _)| name)
                    .unwrap_or_default()
            })
            .collect::<Vec<_>>();
        assert_eq!(declarations, expected);
    }

    #[test]
    fn script_routes_match_loopback_constants() {
        for route in [
            crate::session_api::BROWSER_TABS_ROUTE,
            crate::session_api::BROWSER_OPEN_ROUTE,
            crate::session_api::BROWSER_NAVIGATE_ROUTE,
            crate::session_api::BROWSER_CALL_ROUTE,
            crate::session_api::BROWSER_SCREENSHOT_ROUTE,
            crate::session_api::BROWSER_CLEAR_COOKIES_ROUTE,
            crate::session_api::BROWSER_DEVTOOLS_ROUTE,
        ] {
            assert!(
                SIDE_BROWSER_MCP_SCRIPT.contains(route),
                "script does not use route {route}"
            );
        }
    }
}
