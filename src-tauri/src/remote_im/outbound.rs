//! Unified outbound reply router (Feishu / Lark HTTP clients).

use parking_lot::RwLock;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use crate::attachments::AttachmentKind;

#[derive(Clone, Default)]
pub struct OutboundRouter {
    /// instance_id -> channel credentials snapshot
    creds: Arc<RwLock<HashMap<String, InstanceCreds>>>,
}

#[derive(Clone)]
struct InstanceCreds {
    channel: String,
    secrets: HashMap<String, String>,
    options: serde_json::Value,
}

impl OutboundRouter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(
        &self,
        instance_id: &str,
        channel: &str,
        secrets: HashMap<String, String>,
        options: serde_json::Value,
    ) {
        self.creds.write().insert(
            instance_id.to_string(),
            InstanceCreds {
                channel: channel.to_string(),
                secrets,
                options,
            },
        );
    }

    #[allow(dead_code)]
    pub fn unregister(&self, instance_id: &str) {
        self.creds.write().remove(instance_id);
    }

    #[allow(dead_code)]
    pub fn clear(&self) {
        self.creds.write().clear();
    }

    pub async fn reply(
        &self,
        instance_id: &str,
        chat_id: &str,
        reply_to: Option<&str>,
        text: &str,
    ) -> Result<(), String> {
        let cred = self
            .creds
            .read()
            .get(instance_id)
            .cloned()
            .ok_or_else(|| format!("no outbound creds for {instance_id}"))?;
        match cred.channel.as_str() {
            "feishu" | "lark" => {
                super::channels::feishu::send_text(
                    &cred.channel,
                    &cred.secrets,
                    &cred.options,
                    chat_id,
                    reply_to,
                    text,
                )
                .await
            }
            other => {
                tracing::warn!(channel = other, "outbound reply not implemented; dropping");
                Ok(())
            }
        }
    }

    /// Send one local file as a native channel attachment.
    pub async fn send_media(
        &self,
        instance_id: &str,
        chat_id: &str,
        reply_to: Option<&str>,
        path: &Path,
        kind: AttachmentKind,
        name: &str,
    ) -> Result<(), String> {
        let cred = self
            .creds
            .read()
            .get(instance_id)
            .cloned()
            .ok_or_else(|| format!("no outbound creds for {instance_id}"))?;
        match cred.channel.as_str() {
            "feishu" | "lark" => {
                super::channels::feishu::send_media(
                    &cred.channel,
                    &cred.secrets,
                    &cred.options,
                    chat_id,
                    reply_to,
                    path,
                    kind,
                    name,
                )
                .await
            }
            other => Err(format!("channel {other} does not support media")),
        }
    }

    /// Interactive Feishu / Lark card; other channels get a text summary.
    pub async fn reply_card(
        &self,
        instance_id: &str,
        chat_id: &str,
        reply_to: Option<&str>,
        card: &serde_json::Value,
    ) -> Result<(), String> {
        let cred = self
            .creds
            .read()
            .get(instance_id)
            .cloned()
            .ok_or_else(|| format!("no outbound creds for {instance_id}"))?;
        match cred.channel.as_str() {
            "feishu" | "lark" => {
                super::channels::feishu::send_card(
                    &cred.channel,
                    &cred.secrets,
                    &cred.options,
                    chat_id,
                    reply_to,
                    card,
                )
                .await
            }
            _ => {
                // Fallback: dump card as text menu summary
                let text = format!(
                    "{}\n{}",
                    card.pointer("/header/title/content")
                        .and_then(|x| x.as_str())
                        .unwrap_or("Select:"),
                    card
                );
                self.reply(
                    instance_id,
                    chat_id,
                    reply_to,
                    &text.chars().take(2000).collect::<String>(),
                )
                .await
            }
        }
    }
}

pub fn http_client() -> Result<reqwest::Client, String> {
    crate::proxy::apply_to_reqwest(reqwest::Client::builder())
        .timeout(std::time::Duration::from_secs(30))
        .user_agent("GrokApp-RemoteIM/1.0")
        .build()
        .map_err(|e| e.to_string())
}

pub fn opt_str(v: &serde_json::Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn secret_or_opt(
    secrets: &HashMap<String, String>,
    options: &serde_json::Value,
    key: &str,
) -> Option<String> {
    secrets
        .get(key)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| opt_str(options, key))
}

/// Parse allow-from ACL.
///
/// - `*` → open (None)
/// - missing / empty string → fail-closed empty list
/// - comma list → allow only those senders
///
/// Missing means deny: the Settings UI refuses to enable a channel without an
/// explicit allow-from entry, so the backend must not be more permissive than
/// the UI contract (hand-edited or pre-existing configs included).
pub fn allow_from_list(acl: &serde_json::Value) -> Option<Vec<String>> {
    let raw = acl
        .get("allowFrom")
        .or_else(|| acl.get("allow_from"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim();
    if raw == "*" {
        return None;
    }
    if raw.is_empty() {
        return Some(vec![]);
    }
    Some(
        raw.split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
    )
}

pub fn sender_allowed(acl: &serde_json::Value, sender_id: &str) -> bool {
    match allow_from_list(acl) {
        None => true,
        Some(list) if list.is_empty() => false,
        Some(list) => list.iter().any(|x| x == sender_id || x == "*"),
    }
}

/// True when enable should be refused: no allowFrom entry at all, or an
/// explicit empty list (both yield an empty allow list since fail-closed).
pub fn allow_from_blocks_enable(acl: &serde_json::Value) -> bool {
    matches!(allow_from_list(acl), Some(list) if list.is_empty())
}

/// Whether group chats require @bot.
///
/// Priority: explicit `require_mention` / ACL `requireMention`, else invert
/// options `group_reply_all` (§6.1 / §3.2). Default true (need @).
pub fn require_mention(options: &serde_json::Value, acl: &serde_json::Value) -> bool {
    if let Some(b) = options
        .get("require_mention")
        .or_else(|| acl.get("requireMention"))
        .and_then(|x| x.as_bool())
    {
        return b;
    }
    if let Some(all) = options.get("group_reply_all").and_then(|x| x.as_bool()) {
        return !all;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn require_mention_honors_acl_and_group_reply_all() {
        // ACL requireMention wins
        assert!(!require_mention(
            &json!({}),
            &json!({ "requireMention": false }),
        ));
        assert!(require_mention(
            &json!({}),
            &json!({ "requireMention": true }),
        ));
        // group_reply_all is inverse when no explicit require_*
        assert!(!require_mention(
            &json!({ "group_reply_all": true }),
            &json!({}),
        ));
        assert!(require_mention(
            &json!({ "group_reply_all": false }),
            &json!({}),
        ));
        // default need @
        assert!(require_mention(&json!({}), &json!({})));
    }

    #[test]
    fn missing_allow_from_denies_by_default() {
        // Fail-closed: no explicit allowFrom ⇒ nobody is allowed.
        assert!(!sender_allowed(&json!({}), "attacker"));
        assert!(!sender_allowed(&json!({ "allowFrom": "" }), "owner"));
        // Explicit wildcard stays the documented opt-in.
        assert!(sender_allowed(&json!({ "allowFrom": "*" }), "anyone"));
        // Comma list allows exactly the listed senders.
        let acl = json!({ "allowFrom": "alice, bob ,," });
        assert!(sender_allowed(&acl, "alice"));
        assert!(sender_allowed(&acl, "bob"));
        assert!(!sender_allowed(&acl, "mallory"));
        // snake_case alias behaves identically.
        assert!(sender_allowed(&json!({ "allow_from": "*" }), "anyone"));
    }

    #[test]
    fn blocks_enable_without_explicit_allow_from() {
        // Fail-closed: missing entry or explicit empty list both refuse enable;
        // only an explicit wildcard or a non-empty list may start.
        assert!(allow_from_blocks_enable(&json!({})));
        assert!(allow_from_blocks_enable(&json!({ "allowFrom": "" })));
        assert!(!allow_from_blocks_enable(&json!({ "allowFrom": "*" })));
        assert!(!allow_from_blocks_enable(&json!({ "allowFrom": "alice" })));
    }
}
