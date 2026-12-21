//! Agent-facing `tasks` MCP (stdio Node script, injected per session).
//!
//! The Host owns the task store and serves it on the loopback session API
//! ([`super::api`]). This module embeds `scripts/tasks-mcp.mjs` (the `task_*`
//! tools) and describes the ACP `mcpServers` entry that lets a session's agent
//! read and change its project's tasks as that session.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// Embedded copy of `scripts/tasks-mcp.mjs`; packaged installs have no repo
/// tree, so the Host writes it under the app data dir.
pub const TASKS_MCP_SCRIPT: &str = include_str!("../../../scripts/tasks-mcp.mjs");
pub const TASKS_MCP_SCRIPT_FILE: &str = "tasks-mcp.mjs";
/// MCP server name the agent sees.
pub const TASKS_MCP_SERVER: &str = "tasks";
pub const TASKS_ENDPOINT_ENV: &str = "GROK_APP_TASKS_ENDPOINT";
pub const SESSION_ENV: &str = "GROK_APP_SESSION_ID";

/// Where the written script lives: `{app_data}/mcp/tasks`.
pub fn mcp_home() -> PathBuf {
    crate::paths::app_data_root().join("mcp").join("tasks")
}

/// Write (or refresh) the stdio script under `home`; returns its path.
pub fn write_script(home: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(home).map_err(|e| format!("tasks mcp home: {e}"))?;
    let dest = home.join(TASKS_MCP_SCRIPT_FILE);
    if fs::read_to_string(&dest).unwrap_or_default() != TASKS_MCP_SCRIPT {
        fs::write(&dest, TASKS_MCP_SCRIPT).map_err(|e| format!("write tasks mcp script: {e}"))?;
    }
    Ok(dest)
}

/// ACP `mcpServers` entry scoped to one app session, or `None` without a
/// session id or a writable script. The Host derives the project from the
/// session itself, so the env carries only the endpoint file and the session.
pub fn mcp_server_acp_entry(session_id: &str) -> Option<Value> {
    let sid = session_id.trim();
    if sid.is_empty() {
        return None;
    }
    let script = write_script(&mcp_home()).ok()?;
    let endpoint = crate::session_api::endpoint_path();
    Some(json!({
        "name": TASKS_MCP_SERVER,
        "command": resolve_node(),
        "args": [script.display().to_string()],
        "env": [
            { "name": TASKS_ENDPOINT_ENV, "value": endpoint.display().to_string() },
            { "name": SESSION_ENV, "value": sid },
        ],
    }))
}

/// Same fallback as the other per-session App MCPs: the agent's PATH resolves
/// a bare `node` when `which` finds none. Resolved once (connect path).
fn resolve_node() -> String {
    static NODE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    NODE.get_or_init(|| crate::official_aux::which_node().unwrap_or_else(|| "node".to_string()))
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tasks::agent::*;
    use crate::tasks::api;
    use crate::tasks::types::*;

    /// Tool names declared in the script's `TOOLS` array, in order.
    fn declared_tools() -> Vec<&'static str> {
        let block = TASKS_MCP_SCRIPT
            .split_once("const TOOLS = [")
            .and_then(|(_, tail)| tail.split_once("\n];"))
            .map(|(tools, _)| tools)
            .expect("script declares TOOLS");
        block
            .match_indices("name: \"task_")
            .map(|(index, _)| {
                let rest = &block[index + "name: \"".len()..];
                rest.split_once('"')
                    .map(|(name, _)| name)
                    .unwrap_or_default()
            })
            .collect()
    }

    #[test]
    fn script_declares_exactly_the_task_tools() {
        assert_eq!(
            declared_tools(),
            [
                "task_list",
                "task_get",
                "task_create",
                "task_update",
                "task_claim",
                "task_release",
                "task_land",
                "task_next",
                "task_start_session",
                "task_split",
                "task_follow_up",
                "task_flag_breakdown",
                "task_handoff",
                "task_ack_spec",
                "task_scope",
                "task_contract",
                "task_fix",
                "task_send",
                "task_inbox",
                "task_changes",
                "task_spec",
                "task_handoff_read",
            ]
        );
        assert!(
            !TASKS_MCP_SCRIPT.contains("\"task_delete\""),
            "agents must not get a delete tool"
        );
    }

    #[test]
    fn script_routes_and_env_match_the_host() {
        for route in [
            api::TASKS_ROUTE,
            api::TASKS_NEXT_ROUTE,
            api::TASKS_CHANGES_ROUTE,
            api::TASKS_SPEC_ROUTE,
            api::TASKS_MESSAGES_ROUTE,
            api::TASK_ROUTE,
            api::TASK_CLAIM_ROUTE,
            api::TASK_RELEASE_ROUTE,
            api::TASK_LAND_ROUTE,
            api::TASK_SESSION_ROUTE,
            api::TASK_SPLIT_ROUTE,
            api::TASK_FOLLOW_UP_ROUTE,
            api::TASK_FLAG_BREAKDOWN_ROUTE,
            api::TASK_HANDOFF_ROUTE,
            api::TASK_ACK_SPEC_ROUTE,
            api::TASK_SCOPE_ROUTE,
            api::TASK_CONTRACT_ROUTE,
            api::TASK_FIX_ROUTE,
        ] {
            assert!(
                TASKS_MCP_SCRIPT.contains(&format!("\"{route}\"")),
                "script does not use route {route}"
            );
        }
        for name in [TASKS_ENDPOINT_ENV, SESSION_ENV] {
            assert!(
                TASKS_MCP_SCRIPT.contains(name),
                "script does not read {name}"
            );
        }
        for query in ["session_id", "ready_only"] {
            assert!(
                TASKS_MCP_SCRIPT.contains(query),
                "script does not send {query}"
            );
        }
    }

    /// The script forwards these request fields and reads these reply fields
    /// by name; a rename on either side must fail here, not in a live session.
    #[test]
    fn script_field_names_match_the_wire_types() {
        let create: AgentNewTask = serde_json::from_value(json!({
            "title": "t", "status": "todo", "parent": "T-1", "blockedBy": ["T-2"]
        }))
        .expect("create body the script sends");
        assert_eq!(create.blocked_by, vec!["T-2".to_string()]);
        let update: AgentUpdate = serde_json::from_value(json!({
            "version": 3,
            "patch": {
                "title": "t", "status": "done", "assignee": "me",
                "parent": null, "addBlockers": ["T-1"], "removeBlockers": ["T-2"]
            },
            "review": "passed",
            "started": []
        }))
        .expect("update body the script sends");
        assert_eq!(update.patch.parent, Some(None));
        assert_eq!(update.started, Some(Vec::new()));
        for field in [
            "blockedBy",
            "addBlockers",
            "removeBlockers",
            "review",
            "started",
            "readyOnly",
        ] {
            assert!(TASKS_MCP_SCRIPT.contains(field), "script lacks `{field}`");
        }
        assert!(
            !TASKS_MCP_SCRIPT.contains("priority"),
            "tasks have no priority"
        );

        let row = AgentTaskRow {
            key: "T-1".into(),
            id: "id".into(),
            title: "t".into(),
            status: TaskStatus::Todo,
            assignee: "none".into(),
            blocked: false,
            blocked_by: Vec::new(),
            contracts: Vec::new(),
            parent: None,
            claim: None,
            land_state: None,
            breakdown_flag: None,
            handoff_note: None,
            spec_refs: Vec::new(),
            spec_revision: None,
            spec_drift: false,
            fixes: None,
            version: 1,
        };
        let reply = serde_json::to_value(AgentUpdateResult {
            task: row.clone(),
            newly_ready: vec![row],
        })
        .unwrap();
        for key in ["task", "newlyReady"] {
            assert!(reply.get(key).is_some(), "update reply lacks `{key}`");
            assert!(
                TASKS_MCP_SCRIPT.contains(key),
                "script does not read `{key}`"
            );
        }
        let error = serde_json::to_value(TaskError::ReadyUnclaimed {
            id: "a".into(),
            key: "T-1".into(),
            keys: vec!["T-2".into()],
        })
        .unwrap();
        for key in ["code", "keys"] {
            assert!(error.get(key).is_some(), "error lacks `{key}`");
            assert!(TASKS_MCP_SCRIPT.contains(&format!("json?.{key}")));
        }
        assert!(TASKS_MCP_SCRIPT.contains(REVIEW_PASSED));
    }

    #[test]
    fn entry_stays_none_without_a_session() {
        assert!(mcp_server_acp_entry("   ").is_none());
    }
}
