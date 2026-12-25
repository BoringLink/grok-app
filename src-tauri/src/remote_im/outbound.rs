//! Unified outbound reply router (in-process channel HTTP clients).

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

    fn instance_creds(&self, instance_id: &str) -> Result<InstanceCreds, String> {
        let cred = self
            .creds
            .read()
            .get(instance_id)
            .cloned()
            .ok_or_else(|| format!("no outbound creds for {instance_id}"))?;
        if !super::channels::is_supported_channel(&cred.channel) {
            return Err(format!("unsupported remote IM channel: {}", cred.channel));
        }
        Ok(cred)
    }

    pub async fn reply(
        &self,
        instance_id: &str,
        chat_id: &str,
        reply_to: Option<&str>,
        event_id: Option<&str>,
        text: &str,
        thread_id: Option<&str>,
    ) -> Result<(), String> {
        let cred = self.instance_creds(instance_id)?;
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
            "telegram" => {
                super::channels::telegram::send_text(
                    &cred.secrets,
                    &cred.options,
                    chat_id,
                    text,
                    thread_id,
                )
                .await
            }
            "qqbot" => {
                super::channels::qqbot::send_text(
                    &cred.secrets,
                    &cred.options,
                    chat_id,
                    reply_to,
                    event_id,
                    text,
                )
                .await
            }
            other => Err(format!("channel {other} does not support text reply")),
        }
    }

    /// Send one local file as a native channel attachment.
    /// Feishu supports native upload; other channels report unsupported so the
    /// caller sends a visible note (and text still carries the reply).
    pub async fn send_media(
        &self,
        instance_id: &str,
        chat_id: &str,
        reply_to: Option<&str>,
        path: &Path,
        kind: AttachmentKind,
        name: &str,
    ) -> Result<(), String> {
        let cred = self.instance_creds(instance_id)?;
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

    /// Interactive card (Feishu / Lark card, or Telegram inline keyboard).
    pub async fn reply_card(
        &self,
        instance_id: &str,
        chat_id: &str,
        reply_to: Option<&str>,
        event_id: Option<&str>,
        card: &serde_json::Value,
        thread_id: Option<&str>,
    ) -> Result<(), String> {
        let cred = self.instance_creds(instance_id)?;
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
            "telegram" => {
                super::channels::telegram::send_card(
                    &cred.secrets,
                    &cred.options,
                    chat_id,
                    card,
                    thread_id,
                )
                .await
            }
            "qqbot" => {
                super::channels::qqbot::send_card(
                    &cred.secrets,
                    &cred.options,
                    chat_id,
                    reply_to,
                    event_id,
                    card,
                )
                .await
            }
            _ => Err(format!("channel {} does not support cards", cred.channel)),
        }
    }

    /// Replace an existing interactive result in-place (Telegram editMessageText).
    pub async fn edit_card(
        &self,
        instance_id: &str,
        chat_id: &str,
        message_id: &str,
        card: &serde_json::Value,
        thread_id: Option<&str>,
    ) -> Result<(), String> {
        let cred = self.instance_creds(instance_id)?;
        match cred.channel.as_str() {
            "telegram" => {
                super::channels::telegram::edit_card(
                    &cred.secrets,
                    &cred.options,
                    chat_id,
                    message_id,
                    card,
                    thread_id,
                )
                .await
            }
            _ => {
                self.reply_card(instance_id, chat_id, None, None, card, thread_id)
                    .await
            }
        }
    }
}

pub fn http_client() -> Result<reqwest::Client, String> {
    http_client_for(None, std::time::Duration::from_secs(30))
}

/// Reqwest client honoring the app proxy (and an optional explicit channel proxy URL).
pub fn http_client_for(
    explicit_proxy: Option<&str>,
    timeout: std::time::Duration,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .user_agent("GrokApp-RemoteIM/1.0");
    if let Some(p) = explicit_proxy.map(str::trim).filter(|s| !s.is_empty()) {
        let proxy =
            reqwest::Proxy::all(p).map_err(|e| format!("invalid proxy: {}", e.without_url()))?;
        builder = builder.proxy(proxy);
    } else {
        builder = crate::proxy::apply_to_reqwest(builder);
    }
    builder
        .build()
        .map_err(|e| format!("http client: {}", e.without_url()))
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

/// ACL group/chat gate shared by connectors / engine:
/// `groupOnly` drops private chats; `allowChat` (when non-empty and not `*`) restricts group/chat ids.
pub fn chat_allowed(
    options: &serde_json::Value,
    acl: &serde_json::Value,
    chat_id: &str,
    chat_type: &str,
) -> bool {
    let group_only = acl
        .get("groupOnly")
        .or_else(|| acl.get("group_only"))
        .and_then(|x| x.as_bool())
        .unwrap_or(false)
        || options
            .get("group_only")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);
    if group_only && chat_type != "group" {
        return false;
    }
    if let Some(raw) = acl
        .get("allowChat")
        .or_else(|| acl.get("allow_chat"))
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "*")
    {
        let ids: Vec<&str> = raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        return ids.contains(&chat_id);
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

    #[test]
    fn chat_allowed_enforces_group_only_and_allow_chat() {
        let empty = json!({});
        assert!(!chat_allowed(
            &empty,
            &json!({ "groupOnly": true }),
            "c1",
            "p2p"
        ));
        assert!(chat_allowed(
            &empty,
            &json!({ "groupOnly": true }),
            "g1",
            "group"
        ));
        assert!(!chat_allowed(
            &empty,
            &json!({ "group_only": true }),
            "c1",
            "p2p"
        ));
        assert!(!chat_allowed(
            &json!({ "group_only": true }),
            &empty,
            "c1",
            "p2p"
        ));
        assert!(chat_allowed(
            &json!({ "group_only": true }),
            &empty,
            "g1",
            "group"
        ));
        assert!(!chat_allowed(
            &empty,
            &json!({ "allowChat": "g1,g2" }),
            "g3",
            "group"
        ));
        assert!(chat_allowed(
            &empty,
            &json!({ "allowChat": "g1, g2" }),
            "g2",
            "group"
        ));
        assert!(chat_allowed(
            &empty,
            &json!({ "allowChat": "*" }),
            "any",
            "group"
        ));
        assert!(chat_allowed(&empty, &empty, "any", "p2p"));
    }
}
