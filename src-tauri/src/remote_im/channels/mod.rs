//! Per-IM channel connectors (all Rust, no Node agent-connect).

pub mod feishu;
mod feishu_media;
mod feishu_upload;
pub mod qqbot;
pub mod telegram;

use super::types::{ChannelInstance, IncomingMessage};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

/// Channel ids the Host can run. Feishu and Lark share one connector.
pub const CATALOG_CHANNELS: &[&str] = &["feishu", "lark", "telegram", "qqbot"];

pub fn is_supported_channel(channel: &str) -> bool {
    CATALOG_CHANNELS.contains(&channel)
}

/// Protocol entry name for a channel (for doctor / tests).
pub fn protocol_for(channel: &str) -> &'static str {
    match channel {
        "feishu" | "lark" => feishu::protocol_name(),
        "telegram" => "telegram-getupdates",
        "qqbot" => qqbot::protocol_name(),
        _ => "unsupported",
    }
}

/// Spawn background connector for one enabled instance. Ids outside
/// [`CATALOG_CHANNELS`] are refused rather than run through a fallback.
pub fn spawn_instance(
    inst: ChannelInstance,
    tx: mpsc::Sender<IncomingMessage>,
    cancel: watch::Receiver<bool>,
) -> Result<JoinHandle<()>, String> {
    if !is_supported_channel(&inst.channel) {
        return Err(format!(
            "remote IM channel {} is not supported",
            inst.channel
        ));
    }
    let channel = inst.channel.clone();
    Ok(tokio::spawn(async move {
        let id = inst.id.clone();
        let result = match channel.as_str() {
            "feishu" | "lark" => feishu::run(inst, tx, cancel).await,
            "telegram" => telegram::run(inst, tx, cancel).await,
            "qqbot" => qqbot::run(inst, tx, cancel).await,
            _ => return,
        };
        if let Err(e) = result {
            tracing::error!(instance = %id, channel = %channel, "channel connector exited: {e}");
            // Surface bind/auth failures so Settings does not keep a green "connected".
            let _ = super::config::set_instance_last_error(&id, Some(e));
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supported_channels_have_real_protocols() {
        for ch in CATALOG_CHANNELS {
            let p = protocol_for(ch);
            assert!(
                !p.is_empty() && p != "unsupported",
                "channel {ch} protocol={p}"
            );
        }
    }

    #[tokio::test]
    async fn spawn_instance_refuses_removed_channel() {
        let inst = ChannelInstance {
            id: "wx-1".into(),
            channel: "weixin".into(),
            name: "wx".into(),
            enabled: true,
            secrets: Default::default(),
            options: serde_json::json!({}),
            acl: serde_json::json!({}),
            project_scope: serde_json::json!({}),
        };
        let (tx, _rx) = mpsc::channel(1);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let err = spawn_instance(inst, tx, cancel_rx).expect_err("removed channel must not spawn");
        assert!(err.contains("weixin"), "unexpected error: {err}");
    }
}
