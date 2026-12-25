//! Persist Remote IM channel instances under ~/.grok-app/remote/.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::ChannelInstanceDto;
use crate::paths::{app_data_root, ensure_app_dirs};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct ChannelsFile {
    instances: Vec<ChannelInstanceDto>,
}

fn remote_dir() -> PathBuf {
    let dir = app_data_root().join("remote");
    let _ = fs::create_dir_all(&dir);
    let _ = fs::create_dir_all(dir.join("logs"));
    dir
}

fn channels_path() -> PathBuf {
    remote_dir().join("channels.json")
}

fn secrets_path() -> PathBuf {
    remote_dir().join("channel-secrets.json")
}

/// Every read goes through here, so instances of retired channels and their
/// secrets are pruned before anything can list, count, or start them.
/// Only ids read from a parsed `channels.json` are ever pruned: a corrupt file
/// or a save in flight must never cost a kept instance its secrets.
pub fn list_instances() -> Vec<ChannelInstanceDto> {
    let path = channels_path();
    if !path.exists() {
        return vec![];
    }
    let Ok(instances) = fs::read_to_string(&path)
        .map_err(|_| ())
        .and_then(|raw| serde_json::from_str::<ChannelsFile>(&raw).map_err(|_| ()))
        .map(|f| f.instances)
    else {
        return vec![];
    };
    let (kept, removed): (Vec<_>, Vec<_>) = instances
        .into_iter()
        .partition(|i| super::channels::is_supported_channel(&i.channel));
    if !removed.is_empty() {
        for inst in &removed {
            tracing::info!(
                instance = %inst.id,
                channel = %inst.channel,
                "remote_im: pruning instance of a removed channel"
            );
        }
        // Secrets first: if this fails, the removed instances stay listed and are retried next load.
        if let Err(e) = remove_secrets(removed.iter().map(|i| i.id.as_str())) {
            tracing::warn!("remote_im: persist pruned secrets failed: {e}");
        } else if let Err(e) = write_instances(&kept) {
            tracing::warn!("remote_im: persist pruned channels failed: {e}");
        }
    }
    kept
}

fn remove_secrets<'a>(ids: impl Iterator<Item = &'a str>) -> Result<(), String> {
    if !secrets_path().exists() {
        return Ok(());
    }
    let mut secrets = load_secrets_map();
    let before = secrets.len();
    for id in ids {
        secrets.remove(id);
    }
    if secrets.len() == before {
        return Ok(());
    }
    write_secrets_map(&secrets)
}

fn write_instances(list: &[ChannelInstanceDto]) -> Result<(), String> {
    let _ = ensure_app_dirs();
    let path = channels_path();
    let file = ChannelsFile {
        instances: list.to_vec(),
    };
    let raw =
        serde_json::to_string_pretty(&file).map_err(|e| format!("serialize channels: {e}"))?;
    crate::store_lock::write_bytes_atomic(&path, raw.as_bytes())
        .map_err(|e| format!("write channels: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn load_secrets_map() -> HashMap<String, HashMap<String, String>> {
    let path = secrets_path();
    if !path.exists() {
        return HashMap::new();
    }
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn write_secrets_map(map: &HashMap<String, HashMap<String, String>>) -> Result<(), String> {
    let path = secrets_path();
    let raw = serde_json::to_string_pretty(map).map_err(|e| format!("serialize secrets: {e}"))?;
    crate::store_lock::write_bytes_atomic(&path, raw.as_bytes())
        .map_err(|e| format!("write secrets: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn get_secrets(instance_id: &str) -> HashMap<String, String> {
    load_secrets_map()
        .get(instance_id)
        .cloned()
        .unwrap_or_default()
}

pub fn save_instance(
    inst: &ChannelInstanceDto,
    secrets: &HashMap<String, String>,
) -> Result<ChannelInstanceDto, String> {
    if !super::channels::is_supported_channel(&inst.channel) {
        return Err(format!("unsupported_channel:{}", inst.channel));
    }
    let mut list = list_instances();
    let mut saved = inst.clone();

    // Merge secrets
    let mut all = load_secrets_map();
    let mut row = all.remove(&saved.id).unwrap_or_default();
    for (k, v) in secrets {
        let t = v.trim();
        if !t.is_empty() {
            row.insert(k.clone(), t.to_string());
        }
    }
    let has = !row.is_empty();
    if has {
        all.insert(saved.id.clone(), row);
    } else {
        all.remove(&saved.id);
    }
    write_secrets_map(&all)?;

    saved.has_credentials = has || inst.has_credentials;
    if saved.has_credentials {
        saved.status = "configured".into();
    } else {
        saved.status = "unconfigured".into();
    }
    saved.last_error = None;

    if let Some(i) = list.iter().position(|x| x.id == saved.id) {
        list[i] = saved.clone();
    } else {
        list.push(saved.clone());
    }
    write_instances(&list)?;

    Ok(saved)
}

pub fn delete_instance(instance_id: &str) -> Result<(), String> {
    let list: Vec<_> = list_instances()
        .into_iter()
        .filter(|x| x.id != instance_id)
        .collect();
    write_instances(&list)?;
    let mut all = load_secrets_map();
    all.remove(instance_id);
    write_secrets_map(&all)?;
    Ok(())
}

/// Persist connector exit / bind errors so UI does not show a false "connected".
pub fn set_instance_last_error(instance_id: &str, err: Option<String>) -> Result<(), String> {
    let mut list = list_instances();
    let Some(row) = list.iter_mut().find(|x| x.id == instance_id) else {
        return Ok(());
    };
    row.last_error = err.clone();
    if err.is_some() {
        row.status = "error".into();
    } else if row.has_credentials {
        row.status = "configured".into();
    }
    write_instances(&list)?;
    Ok(())
}

/// Legacy path kept for doctor/docs; Rust runtime does not require Node config.toml.
#[allow(dead_code)]
pub fn bridge_data_dir() -> PathBuf {
    let dir = app_data_root().join("remote").join("bridge-data");
    let _ = fs::create_dir_all(&dir);
    dir
}

#[allow(dead_code)]
pub fn bridge_config_path() -> PathBuf {
    bridge_data_dir().join("config.toml")
}

#[allow(dead_code)]
pub fn remote_log_path() -> PathBuf {
    remote_dir().join("logs").join("bridge.log")
}

/// Host-persisted Bridge switch (survives App restart).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgePersistedConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_lifecycle")]
    pub lifecycle: String,
    #[serde(default)]
    pub allow_remote_yolo: bool,
}

fn default_lifecycle() -> String {
    "attached".into()
}

impl Default for BridgePersistedConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            lifecycle: default_lifecycle(),
            allow_remote_yolo: false,
        }
    }
}

fn bridge_persist_path() -> PathBuf {
    remote_dir().join("bridge-config.json")
}

pub fn load_bridge_config() -> BridgePersistedConfig {
    let path = bridge_persist_path();
    if !path.is_file() {
        // Auto-enable when user already has bound channels (first migration).
        let has_ready = list_instances()
            .iter()
            .any(|i| i.enabled && i.has_credentials);
        return BridgePersistedConfig {
            enabled: has_ready,
            ..Default::default()
        };
    }
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save_bridge_config(cfg: &BridgePersistedConfig) -> Result<(), String> {
    let _ = ensure_app_dirs();
    let path = bridge_persist_path();
    let raw = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    crate::store_lock::write_bytes_atomic(&path, raw.as_bytes())
        .map_err(|e| format!("write bridge-config: {e}"))?;
    Ok(())
}

/// True when at least one channel can be connected.
pub fn has_ready_instances() -> bool {
    list_instances()
        .iter()
        .any(|i| i.enabled && i.has_credentials)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn instance_json(id: &str, channel: &str) -> serde_json::Value {
        json!({
            "id": id,
            "channel": channel,
            "name": channel,
            "enabled": true,
            "hasCredentials": true,
            "options": {},
            "acl": { "allowFrom": "*" },
            "projectScope": "all_trusted",
            "presenter": "auto",
            "status": "configured",
            "lastError": null
        })
    }

    fn seed_legacy_remote_dir(home: &std::path::Path) -> PathBuf {
        let dir = home.join("remote");
        fs::create_dir_all(&dir).unwrap();
        let channels = json!({
            "instances": [
                instance_json("fs-1", "feishu"),
                instance_json("tg-1", "telegram"),
                instance_json("wx-1", "weixin"),
            ]
        });
        fs::write(dir.join("channels.json"), channels.to_string()).unwrap();
        let secrets = json!({
            "fs-1": { "app_secret": "fs-secret" },
            "tg-1": { "token": "tg-token" },
            "wx-1": { "token": "wx-token" },
        });
        fs::write(dir.join("channel-secrets.json"), secrets.to_string()).unwrap();
        dir
    }

    #[test]
    fn load_prunes_removed_channel_instances_and_their_secrets() {
        let home = crate::test_support::TestAppHome::new("rim-prune");
        let dir = seed_legacy_remote_dir(home.path());

        let ids: Vec<String> = list_instances().into_iter().map(|i| i.id).collect();
        assert_eq!(ids, vec!["fs-1".to_string(), "tg-1".to_string()]);

        let persisted: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("channels.json")).unwrap()).unwrap();
        let channels: Vec<&str> = persisted["instances"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["channel"].as_str().unwrap())
            .collect();
        assert_eq!(channels, vec!["feishu", "telegram"]);

        let secrets: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("channel-secrets.json")).unwrap())
                .unwrap();
        let mut secret_ids: Vec<&String> = secrets.as_object().unwrap().keys().collect();
        secret_ids.sort();
        assert_eq!(secret_ids, vec!["fs-1", "tg-1"]);
        assert_eq!(get_secrets("fs-1").get("app_secret").unwrap(), "fs-secret");
        assert_eq!(get_secrets("tg-1").get("token").unwrap(), "tg-token");
        assert!(get_secrets("wx-1").is_empty());
    }

    #[test]
    fn load_keeps_secrets_without_a_listed_instance() {
        let home = crate::test_support::TestAppHome::new("rim-inflight-secret");
        let dir = home.path().join("remote");
        fs::create_dir_all(&dir).unwrap();
        let channels = json!({
            "instances": [instance_json("fs-1", "feishu")]
        });
        fs::write(dir.join("channels.json"), channels.to_string()).unwrap();
        let secrets = json!({
            "fs-1": { "app_secret": "fs-secret" },
            "lark-new": { "app_secret": "saving" },
        });
        fs::write(dir.join("channel-secrets.json"), secrets.to_string()).unwrap();

        let ids: Vec<String> = list_instances().into_iter().map(|i| i.id).collect();
        assert_eq!(ids, vec!["fs-1".to_string()]);
        assert_eq!(get_secrets("lark-new").get("app_secret").unwrap(), "saving");
    }

    #[test]
    fn corrupt_channels_file_never_touches_secrets() {
        let home = crate::test_support::TestAppHome::new("rim-corrupt-channels");
        let dir = home.path().join("remote");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("channels.json"), "{\"instances\": [").unwrap();
        let secrets = json!({ "fs-1": { "app_secret": "fs-secret" } });
        fs::write(dir.join("channel-secrets.json"), secrets.to_string()).unwrap();

        assert!(list_instances().is_empty());
        assert_eq!(get_secrets("fs-1").get("app_secret").unwrap(), "fs-secret");
        assert_eq!(
            fs::read_to_string(dir.join("channels.json")).unwrap(),
            "{\"instances\": ["
        );
    }

    #[test]
    fn auto_enable_ignores_removed_channels() {
        let home = crate::test_support::TestAppHome::new("rim-autoenable");
        let dir = home.path().join("remote");
        fs::create_dir_all(&dir).unwrap();
        let channels = json!({
            "instances": [instance_json("wx-1", "weixin"), instance_json("dt-1", "dingtalk")]
        });
        fs::write(dir.join("channels.json"), channels.to_string()).unwrap();

        assert!(!has_ready_instances());
        assert!(!load_bridge_config().enabled);
    }

    #[test]
    fn save_instance_keeps_telegram_and_qqbot_secrets_and_acl() {
        let home = crate::test_support::TestAppHome::new("rim-save-tg-qq");
        let _ = home;
        for (id, ch, skey, sval) in [
            (
                "tg-save",
                "telegram",
                "token",
                "123456789:AAHtokenvalue1234567890",
            ),
            ("qq-save", "qqbot", "app_secret", "qq-secret-value"),
        ] {
            let mut v = instance_json(id, ch);
            v["options"] = json!({ "app_id": "102012345" });
            v["acl"] = json!({ "allowFrom": "u1,u2", "requireMention": true });
            let inst: ChannelInstanceDto = serde_json::from_value(v).unwrap();
            let mut secrets = HashMap::new();
            secrets.insert(skey.to_string(), sval.to_string());
            let saved = save_instance(&inst, &secrets).expect("save supported channel");
            assert_eq!(saved.channel, ch);
            assert!(saved.has_credentials);
            assert_eq!(get_secrets(id).get(skey).map(String::as_str), Some(sval));
            // Secret never lands in channels.json.
            let raw = fs::read_to_string(channels_path()).unwrap();
            assert!(!raw.contains(sval));
        }

        let mut bad = instance_json("wx-save", "weixin");
        bad["channel"] = json!("weixin");
        let inst: ChannelInstanceDto = serde_json::from_value(bad).unwrap();
        assert!(save_instance(&inst, &HashMap::new()).is_err());
    }
}
