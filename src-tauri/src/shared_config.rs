//! 共享会话数据模式（`session_data_mode = "shared"`）下的配置读取与私有密封 home。
//!
//! 共享模式的基准配置永远是用户 `~/.grok/config.toml`：
//! - 官方与自定义 provider 会话都以它作为 base，继承 `~/.grok` 下的
//!   `[ui]`、`[features]`、`[mcp_servers]`、权限规则、模型默认参数等配置。
//! - App 管理的自定义 provider 仍只保存在 App `agent-home/config.toml`，绝不写入
//!   `~/.grok`。自定义路由在私有密封副本里叠加 `[model.*]` 段落与 App 功能键，
//!   并剔除 `auth.json`（防止官方 OIDC 被发给第三方 base_url）。
//! - 进程级密封目录位于 `{app data}/agent-proc/<uuid>/`，其 `sessions` / `memory` /
//!   `skills` / `mcp-tokens` 链接回 `~/.grok`，保证共享会话、记忆与技能目录一致。
//!
//! `~/.grok/config.toml` 在共享模式下只读，本模块绝不改写该文件。

use std::fs;
use std::path::{Path, PathBuf};

use toml_edit::{DocumentMut, Item};

use crate::paths::{agent_config_toml, resolve_agent_grok_home};

const MODEL_TABLE: &str = "model";
const MODEL_PROVIDERS_TABLE: &str = "model_providers";

/// 自定义路由需要叠加的 App 运行时配置键（来自 canonical `agent-home` 准备结果）。
fn overlay_runtime_keys() -> [(&'static str, &'static str); 12] {
    [
        ("ui", "permission_mode"),
        ("ui", "yolo"),
        ("memory", "enabled"),
        ("subagents", "enabled"),
        ("features", "auto_wake"),
        ("features", "two_pass_compaction"),
        ("features", "todo_gate"),
        ("", "auto_wake_enabled"),
        ("", "two_pass_compaction_enabled"),
        ("", "subagent_worktree_snapshot_enabled"),
        ("", "todo_gate_enabled"),
        ("", "todo_gate_max_fires_per_prompt"),
    ]
}

/// 读取文件文本；不存在时返回空字符串。
pub fn read_config_text(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

/// 将 `overlay` 中自定义模型相关段落合并到 `base` 上（纯函数，保留 base 注释与其余配置）。
///
/// 只合并 App 自定义 provider 段落：带 `base_url` 的 `[model.*]`（含 generic 子模型段落），
/// 以及它们引用的 `[model_providers.*]`。绝不覆盖 base 的 `[models].default`、
/// `allowed_models` / `disabled_models` 或用户手写的官方模型段落。
pub fn merge_custom_model_sections(base: &str, overlay: &str) -> Result<String, String> {
    let mut doc = if base.trim().is_empty() {
        DocumentMut::new()
    } else {
        base.parse::<DocumentMut>()
            .map_err(|e| format!("parse base config.toml: {e}"))?
    };
    if overlay.trim().is_empty() {
        return Ok(doc.to_string());
    }
    let overlay_doc = overlay
        .parse::<DocumentMut>()
        .map_err(|e| format!("parse overlay config.toml: {e}"))?;

    let mut referenced_providers: Vec<String> = Vec::new();
    let mut custom_ids: Vec<String> = Vec::new();
    if let Some(models) = overlay_doc.get(MODEL_TABLE).and_then(Item::as_table) {
        for (key, item) in models.iter() {
            let Some(table) = item.as_table() else {
                continue;
            };
            let has_base_url = table
                .get("base_url")
                .and_then(Item::as_str)
                .map(str::trim)
                .is_some_and(|s| !s.is_empty());
            if !has_base_url {
                continue;
            }
            custom_ids.push(key.to_string());
            if let Some(prov) = table.get("model_provider").and_then(Item::as_str) {
                let prov = prov.trim();
                if !prov.is_empty() && !referenced_providers.iter().any(|p| p == prov) {
                    referenced_providers.push(prov.to_string());
                }
            }
            if let Some(models_tbl) = doc.get_mut(MODEL_TABLE).and_then(Item::as_table_mut) {
                models_tbl.insert(key, Item::Table(table.clone()));
            } else {
                let mut root_models = toml_edit::Table::new();
                root_models.insert(key, Item::Table(table.clone()));
                doc.insert(MODEL_TABLE, Item::Table(root_models));
            }
        }
    }

    if !referenced_providers.is_empty() {
        if let Some(provs) = overlay_doc
            .get(MODEL_PROVIDERS_TABLE)
            .and_then(Item::as_table)
        {
            for prov_id in &referenced_providers {
                if let Some(item) = provs.get(prov_id) {
                    if let Some(table) = item.as_table() {
                        if let Some(root_provs) = doc
                            .get_mut(MODEL_PROVIDERS_TABLE)
                            .and_then(Item::as_table_mut)
                        {
                            root_provs.insert(prov_id, Item::Table(table.clone()));
                        } else {
                            let mut root_provs = toml_edit::Table::new();
                            root_provs.insert(prov_id, Item::Table(table.clone()));
                            doc.insert(MODEL_PROVIDERS_TABLE, Item::Table(root_provs));
                        }
                    }
                }
            }
        }
    }

    let mut out = doc.to_string();
    // 若共享 base 配了 `[models].allowed_models`，仅在密封副本里并入自定义 section id，
    // 避免合并后的模型被共享白名单挡掉（绝不改写 `~/.grok/config.toml`）。
    if let Some(unioned) = crate::providers::union_custom_ids_into_allowed_models(&out, &custom_ids)
    {
        out = unioned;
    }
    Ok(out)
}

/// 自定义路由：以共享 `~/.grok/config.toml` 为 base，叠加自定义模型段落与 App 运行时键。
pub fn build_custom_shared_config(base: &str, agent_home_config: &str) -> Result<String, String> {
    let mut text = merge_custom_model_sections(base, agent_home_config)?;
    if agent_home_config.trim().is_empty() {
        return Ok(text);
    }
    let agent_doc = agent_home_config
        .parse::<DocumentMut>()
        .map_err(|e| format!("parse agent-home config.toml: {e}"))?;
    let mut doc = if text.trim().is_empty() {
        DocumentMut::new()
    } else {
        text.parse::<DocumentMut>()
            .map_err(|e| format!("re-parse merged config: {e}"))?
    };
    for (table_name, key) in overlay_runtime_keys() {
        let value = if table_name.is_empty() {
            agent_doc.get(key)
        } else {
            agent_doc
                .get(table_name)
                .and_then(Item::as_table)
                .and_then(|t| t.get(key))
        };
        if let Some(value) = value {
            if value.as_value().is_some() {
                if table_name.is_empty() {
                    doc.insert(key, value.clone());
                } else {
                    let root = doc
                        .entry(table_name)
                        .or_insert(Item::Table(toml_edit::Table::new()));
                    if let Some(tbl) = root.as_table_mut() {
                        tbl.insert(key, value.clone());
                    }
                }
            }
        }
    }
    text = doc.to_string();
    Ok(text)
}

/// 为自定义路由构建共享密封 home 的 `config.toml`（纯函数，返回文本）。
pub fn build_shared_custom_config_text(
    shared_home: &Path,
    agent_home: &Path,
) -> Result<String, String> {
    let base = read_config_text(&shared_home.join("config.toml"));
    let overlay = read_config_text(&agent_home_config_path(agent_home));
    build_custom_shared_config(&base, &overlay)
}

fn agent_home_config_path(agent_home: &Path) -> PathBuf {
    agent_home.join("config.toml")
}

/// 为共享模式的自定义路由创建一个私有密封 `GROK_HOME`（`agent-proc/<uuid>`）。
///
/// 目录布局来自 `agent_proc_home::create`（`sessions` / `memory` / `skills` 等链接回
/// `~/.grok`），随后将 `config.toml` 替换为「`~/.grok/config.toml` + App 自定义模型段落」
/// 的合并结果，并写入 Imagine 拦截 hook（仅 inject 开启时）。绝不改写 `~/.grok`。
pub fn create_shared_custom_sealed_home(
    shared_home: &Path,
    agent_home: &Path,
    sandbox_profile: Option<&str>,
    inject_official_aux: bool,
    provider_is_text_only: bool,
) -> Result<PathBuf, String> {
    let dir = crate::agent_proc_home::create_from(shared_home, true, None)?;
    let build_result = (|| {
        let merged = build_shared_custom_config_text(shared_home, agent_home)?;
        let stripped = crate::agent_proc_home::strip_default_reasoning_effort_text(&merged);
        let final_text = if inject_official_aux {
            let solo = !crate::official_aux::should_load_user_mcp_with_official_aux();
            let prefs = crate::extensions::load_prefs();
            crate::extensions::apply_inject_mcp_enabled_in_toml(&stripped, solo, &prefs)
        } else {
            stripped
        };
        crate::agent_proc_home::write_private_file(
            &dir.join("config.toml"),
            final_text.as_bytes(),
        )?;
        if let Some(profile) = sandbox_profile {
            crate::agent_proc_home::install_sealed_share_grant(&dir, shared_home, profile)?;
        }
        if inject_official_aux {
            let hooks_dir = dir.join("hooks");
            fs::create_dir_all(&hooks_dir).map_err(|e| format!("create sealed hooks dir: {e}"))?;
            fs::write(
                hooks_dir.join(crate::official_aux::NATIVE_MEDIA_BLOCK_HOOK_FILE),
                crate::official_aux::native_media_block_hook_json(),
            )
            .map_err(|e| format!("write sealed media block hook: {e}"))?;
            let script_path = hooks_dir.join(crate::official_aux::NATIVE_MEDIA_BLOCK_HOOK_SCRIPT);
            fs::write(
                &script_path,
                crate::official_aux::native_media_block_hook_script_body_with(
                    provider_is_text_only,
                ),
            )
            .map_err(|e| format!("write sealed media block script: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755));
            }
        }
        Ok(())
    })();
    if let Err(e) = build_result {
        crate::agent_proc_home::discard(&dir);
        return Err(e);
    }
    Ok(dir)
}

/// 供 `models_aux` 等 Host 侧读取辅助槽位（如 `image_description`）使用的配置文本。
///
/// 在共享模式下，自定义路由的有效配置是「共享 base + agent-home 自定义模型段落」的合并结果。
pub fn effective_custom_config_text(session_data_mode: &str) -> String {
    if session_data_mode.trim().eq_ignore_ascii_case("shared") {
        let shared_home = resolve_agent_grok_home(session_data_mode);
        let agent_home = crate::paths::agent_home_dir();
        build_shared_custom_config_text(&shared_home, &agent_home).unwrap_or_else(|e| {
            tracing::warn!(target: "shared_config", error = %e, "fallback to agent-home config");
            read_config_text(&agent_home_config_path(&agent_home))
        })
    } else {
        read_config_text(&agent_config_toml())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_custom_uses_shared_base_and_overlays_custom_sections_only() {
        let base = r#"two_pass_compaction_enabled = false
[models]
default = "deepseek-v4.1-flash"
max_retries = 2
default_reasoning_effort = "max"
[model_providers.ada-messages]
base_url = "https://shared.example.com/v1"
api_backend = "messages"
env_key = "ADA_API_KEY"
[ui]
yolo = false
[features]
lsp_tools = true
[mcp_servers.shared-mcp]
command = "node"
"#;
        let overlay = r#"auto_wake_enabled = true
[models]
default = "ada-openai"
disabled_models = ["grok-*"]
allowed_models = ["claude-*"]
[model.ada-openai]
model = "gpt-5"
model_provider = "ada-openai"
base_url = "http://127.0.0.1:1234/openai/v1"
api_key = "secret-key"
api_backend = "chat_completions"
[model.ada-openai__gpt-5]
model = "gpt-5"
base_url = "http://127.0.0.1:1234/openai/v1"
api_key = "secret-key"
[model.official-alias]
model = "grok-4.7"
[model_providers.ada-openai]
base_url = "http://127.0.0.1:1234/openai/v1"
api_backend = "chat_completions"
[ui]
yolo = true
"#;
        let merged = build_custom_shared_config(base, overlay).expect("merge ok");
        // base 保留：共享默认模型、max_retries、allowed_models、mcp_servers、lsp_tools
        assert!(merged.contains("default = \"deepseek-v4.1-flash\""));
        assert!(merged.contains("max_retries = 2"));
        assert!(!merged.contains("allowed_models"));
        assert!(merged.contains("env_key = \"ADA_API_KEY\""));
        assert!(merged.contains("[mcp_servers.shared-mcp]"));
        assert!(merged.contains("lsp_tools = true"));
        assert!(merged.contains("default_reasoning_effort = \"max\""));
        assert!(!merged.contains("disabled_models"));
        // 自定义段落叠加进来
        assert!(merged.contains("[model.ada-openai]"));
        assert!(merged.contains("[model.ada-openai__gpt-5]"));
        assert!(merged.contains("api_key = \"secret-key\""));
        assert!(merged.contains("[model_providers.ada-openai]"));
        assert!(!merged.contains("[model.official-alias]"));
        // App 运行时键叠加
        assert!(merged.contains("auto_wake_enabled = true"));
        assert!(merged.contains("yolo = true"));
    }

    #[test]
    fn shared_allowed_models_gains_custom_ids_only_in_sealed_text() {
        let base = "[models]\nallowed_models = [\"grok-*\"]\ndefault = \"grok-4.7\"\n";
        let overlay =
            "[model.relay]\nmodel = \"m1\"\nbase_url = \"https://r.example/v1\"\napi_key = \"k\"\n";
        let merged = merge_custom_model_sections(base, overlay).unwrap();
        assert!(merged.contains("\"grok-*\""));
        assert!(merged.contains("\"relay\""));
        // 原 base 字符串不被修改
        assert_eq!(
            base,
            "[models]\nallowed_models = [\"grok-*\"]\ndefault = \"grok-4.7\"\n"
        );
    }

    #[test]
    fn sealed_shared_custom_home_reads_shared_config_and_links_shared_dirs() {
        let home = crate::test_support::TestAppHome::new("sealed-shared-custom");
        let shared_home = home.path().join(".grok");
        fs::create_dir_all(&shared_home).unwrap();
        let base_cfg = "[models]\ndefault = \"deepseek-v4.1-flash\"\nmax_retries = 2\n[mcp_servers.demo]\ncommand = \"demo-mcp\"\n";
        fs::write(shared_home.join("config.toml"), base_cfg).unwrap();
        fs::write(shared_home.join("auth.json"), "{\"token\":\"oidc\"}").unwrap();

        let agent_home = crate::paths::agent_home_dir();
        fs::create_dir_all(&agent_home).unwrap();
        fs::write(
            agent_home.join("config.toml"),
            "[models]\ndefault = \"my-relay\"\n[model.my-relay]\nmodel = \"upstream-x\"\nbase_url = \"https://relay.example/v1\"\napi_key = \"k-test\"\n",
        )
        .unwrap();

        let sealed = create_shared_custom_sealed_home(&shared_home, &agent_home, None, true, true)
            .expect("seal ok");
        let sealed_cfg = fs::read_to_string(sealed.join("config.toml")).unwrap();
        assert!(sealed_cfg.contains("default = \"deepseek-v4.1-flash\""));
        assert!(sealed_cfg.contains("max_retries = 2"));
        assert!(sealed_cfg.contains("[mcp_servers.demo]"));
        assert!(sealed_cfg.contains("[model.my-relay]"));
        assert!(sealed_cfg.contains("api_key = \"k-test\""));
        // 自定义会话绝不携带官方 OIDC
        assert!(!sealed.join("auth.json").exists());
        // sessions 目录链接回共享 ~/.grok/sessions
        let linked_sessions = fs::read_link(sealed.join("sessions")).unwrap();
        assert_eq!(linked_sessions, shared_home.join("sessions"));
        assert!(sealed
            .join("hooks/grok-app-block-native-imagine.json")
            .is_file());
        // 共享 ~/.grok/config.toml 完全未变
        assert_eq!(
            fs::read_to_string(shared_home.join("config.toml")).unwrap(),
            base_cfg
        );

        crate::agent_proc_home::discard(&sealed);
        assert!(!sealed.exists());
        let _ = home;
    }
}
