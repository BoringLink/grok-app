//! Telegram Bot API long-polling (getUpdates) + native bot commands menu.

use super::super::outbound::{http_client_for, secret_or_opt, sender_allowed};
use super::super::slash::native_bot_commands;
use super::super::types::{ChannelInstance, IncomingMessage};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::{mpsc, watch};

/// Telegram accepts two-letter ISO 639-1 language codes for command menus.
const COMMAND_LANGUAGE_CODES_ZH: &[&str] = &["zh"];

/// Optional per-instance Telegram proxy (`options.proxy`, `proxy_username`, `proxy_password`).
pub fn telegram_proxy_config(
    secrets: &std::collections::HashMap<String, String>,
    options: &serde_json::Value,
) -> Result<Option<String>, String> {
    let raw = secret_or_opt(secrets, options, "proxy").unwrap_or_default();
    if raw.trim().is_empty() {
        return Ok(None);
    }
    let t = raw.trim();
    let mut url = url::Url::parse(t).map_err(|_| "invalid_telegram_proxy".to_string())?;
    if !matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h")
        || url.host_str().map(str::is_empty).unwrap_or(true)
    {
        return Err("invalid_telegram_proxy".to_string());
    }
    let user = secret_or_opt(secrets, options, "proxy_username").unwrap_or_default();
    let pass = secret_or_opt(secrets, options, "proxy_password").unwrap_or_default();
    if !user.is_empty() && url.username().is_empty() {
        url.set_username(&user)
            .map_err(|_| "invalid_telegram_proxy".to_string())?;
    }
    if !pass.is_empty() {
        url.set_password(Some(&pass))
            .map_err(|_| "invalid_telegram_proxy".to_string())?;
    }
    Ok(Some(url.to_string()))
}

pub fn telegram_client(
    secrets: &std::collections::HashMap<String, String>,
    options: &serde_json::Value,
) -> Result<reqwest::Client, String> {
    let proxy = telegram_proxy_config(secrets, options)?;
    http_client_for(proxy.as_deref(), Duration::from_secs(60))
}

pub async fn run(
    inst: ChannelInstance,
    tx: mpsc::Sender<IncomingMessage>,
    mut cancel: watch::Receiver<bool>,
) -> Result<(), String> {
    let token = secret_or_opt(&inst.secrets, &inst.options, "bot_token")
        .or_else(|| secret_or_opt(&inst.secrets, &inst.options, "token"))
        .ok_or_else(|| "missing bot_token".to_string())?;
    let client = telegram_client(&inst.secrets, &inst.options)?;
    let mut offset: i64 = 0;

    tracing::info!(instance = %inst.id, "telegram long-poll starting");

    // Drop pending webhook if any; Telegram only allows getUpdates when no webhook is set.
    // All startup calls honor `cancel` so Stop is never delayed behind network timeouts.
    tokio::select! {
        _ = cancel.changed() => { return Ok(()); }
        _ = client
            .post(format!("https://api.telegram.org/bot{token}/deleteWebhook"))
            .json(&json!({ "drop_pending_updates": false }))
            .send() => {}
    }

    let bot_username = tokio::select! {
        _ = cancel.changed() => { return Ok(()); }
        u = fetch_bot_username(&client, &token) => u,
    };

    // Register Telegram native command menu (/ key) for default + zh.
    tokio::select! {
        _ = cancel.changed() => { return Ok(()); }
        r = register_native_commands_with_client(&client, &token) => {
            if let Err(e) = r {
                tracing::warn!(instance = %inst.id, "telegram setMyCommands failed: {e}");
            }
        }
    }

    let mut backoff_secs = 2u64;
    loop {
        if *cancel.borrow() {
            return Ok(());
        }
        let url =
            format!("https://api.telegram.org/bot{token}/getUpdates?timeout=25&offset={offset}");
        let fut = client.get(&url).send();
        let res = tokio::select! {
            _ = cancel.changed() => { return Ok(()); }
            r = fut => r,
        };
        let res = match res {
            Ok(r) => r,
            Err(e) => {
                // reqwest errors include the request URL by default; Telegram
                // embeds the bot token in that URL, so always strip it first.
                let safe_error = e.without_url();
                tracing::warn!(instance = %inst.id, "telegram poll error: {safe_error}");
                tokio::select! {
                    _ = cancel.changed() => { return Ok(()); }
                    _ = tokio::time::sleep(Duration::from_secs(3)) => {}
                }
                continue;
            }
        };
        let status = res.status();
        let body: Value = match res.json().await {
            Ok(v) => v,
            Err(_) => continue,
        };
        if body.get("ok").and_then(|x| x.as_bool()) != Some(true) {
            let desc = body
                .get("description")
                .and_then(|d| d.as_str())
                .unwrap_or("getUpdates failed");
            // Auth failures (401 / 404 bot token) cannot self-heal by polling harder.
            if status.as_u16() == 401 || status.as_u16() == 404 {
                return Err(format!("telegram getUpdates {status}: {desc}"));
            }
            if status.as_u16() == 409 {
                tracing::warn!(instance = %inst.id, "telegram getUpdates conflict (another poller?): {desc}");
            }
            tokio::select! {
                _ = cancel.changed() => { return Ok(()); }
                _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
            }
            backoff_secs = (backoff_secs * 2).min(60);
            continue;
        }
        backoff_secs = 2;
        let Some(arr) = body.get("result").and_then(|r| r.as_array()) else {
            continue;
        };
        for upd in arr {
            if let Some(id) = upd.get("update_id").and_then(|x| x.as_i64()) {
                offset = id + 1;
            }
            if let Some(callback) = upd.get("callback_query") {
                handle_callback_query(&client, &token, &inst, &tx, callback).await;
                continue;
            }
            let msg = upd.get("message").or_else(|| upd.get("edited_message"));
            let Some(msg) = msg else { continue };
            let raw_text = msg
                .get("text")
                .or_else(|| msg.get("caption"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            if raw_text.trim().is_empty() {
                continue;
            }
            let entities = msg.get("entities").and_then(|e| e.as_array());
            let raw_mentioned_bot =
                is_telegram_message_mentioned_bot(&raw_text, entities, bot_username.as_deref());
            // Normalize `/cmd@BotName args` → `/cmd args` so control-plane slash parser matches.
            let text = normalize_bot_command_text(&raw_text, entities);
            let chat_id = msg
                .pointer("/chat/id")
                .map(json_id_to_string)
                .unwrap_or_default();
            if chat_id.is_empty() {
                continue;
            }
            let chat_type = msg
                .pointer("/chat/type")
                .and_then(|x| x.as_str())
                .map(|t| if t == "private" { "p2p" } else { "group" })
                .unwrap_or("p2p")
                .to_string();
            let sender_id = msg
                .pointer("/from/id")
                .map(json_id_to_string)
                .unwrap_or_default();
            if sender_id.is_empty() {
                continue;
            }
            let message_id = msg
                .get("message_id")
                .map(json_id_to_string)
                .unwrap_or_default();
            let thread_id = telegram_thread_id(msg);
            // Private chats always; groups only when this bot is actually addressed.
            let mentioned_bot = chat_type == "p2p" || raw_mentioned_bot;

            if tx
                .send(IncomingMessage {
                    staged_attachments: Vec::new(),
                    attachment_note: None,
                    channel: inst.channel.clone(),
                    instance_id: inst.id.clone(),
                    message_id,
                    chat_id,
                    chat_type,
                    sender_id,
                    content: text,
                    mentioned_bot,
                    thread_id,
                    interaction_event_id: None,
                })
                .await
                .is_err()
            {
                return Ok(());
            }
        }
    }
}

async fn handle_callback_query(
    client: &reqwest::Client,
    token: &str,
    inst: &ChannelInstance,
    tx: &mpsc::Sender<IncomingMessage>,
    callback: &Value,
) {
    let is_pagination = callback
        .get("data")
        .and_then(|x| x.as_str())
        .map(|data| data.starts_with("page:"))
        .unwrap_or(false);
    let parsed = callback_query_to_incoming(inst, callback);
    let allowed = parsed
        .as_ref()
        .map(|(incoming, _)| sender_allowed(&inst.acl, &incoming.sender_id))
        .unwrap_or(false);
    // Telegram keeps a spinner visible until answerCallbackQuery is called; acknowledge first,
    // before any account switch or session lookup can perform slower I/O.
    if let Some(callback_id) = callback.get("id").and_then(|x| x.as_str()) {
        let answer = if parsed.is_some() && !allowed {
            json!({
                "callback_query_id": callback_id,
                "text": "Not allowed.",
                "show_alert": true,
            })
        } else {
            json!({ "callback_query_id": callback_id })
        };
        let _ = post_bot_api(client, token, "answerCallbackQuery", &answer).await;
    }

    let Some((incoming, message_id)) = parsed else {
        return;
    };
    if !allowed {
        return;
    }
    let chat_id = incoming.chat_id.clone();
    let thread_id = incoming.thread_id.clone();
    if tx.send(incoming).await.is_ok() && !is_pagination {
        // Best-effort consume the keyboard so a stale project/session/account action
        // cannot be clicked repeatedly after the selection has been accepted.
        let _ = post_bot_api(
            client,
            token,
            "editMessageReplyMarkup",
            &with_thread_id(
                json!({
                    "chat_id": chat_id,
                    "message_id": message_id,
                    "reply_markup": { "inline_keyboard": [] },
                }),
                thread_id.as_deref(),
            ),
        )
        .await;
    }
}

fn callback_query_to_incoming(
    inst: &ChannelInstance,
    callback: &Value,
) -> Option<(IncomingMessage, i64)> {
    let data = callback.get("data").and_then(|x| x.as_str())?.trim();
    if data.is_empty() {
        return None;
    }
    let message = callback.get("message")?;
    let message_id = message.get("message_id").and_then(|x| x.as_i64())?;
    let chat_id = message.pointer("/chat/id").map(json_id_to_string)?;
    if chat_id.is_empty() {
        return None;
    }
    let chat_type = message
        .pointer("/chat/type")
        .and_then(|x| x.as_str())
        .map(|kind| if kind == "private" { "p2p" } else { "group" })
        .unwrap_or("p2p")
        .to_string();
    let sender_id = callback.pointer("/from/id").map(json_id_to_string)?;
    if sender_id.is_empty() {
        return None;
    }

    Some((
        IncomingMessage {
            staged_attachments: Vec::new(),
            attachment_note: None,
            channel: inst.channel.clone(),
            instance_id: inst.id.clone(),
            message_id: message_id.to_string(),
            chat_id,
            chat_type,
            sender_id,
            content: format!("__card_action__:{data}"),
            mentioned_bot: true,
            thread_id: telegram_thread_id(message),
            interaction_event_id: None,
        },
        message_id,
    ))
}

/// Fetch `@bot_username` (lowercase, no leading `@`) via `getMe` for group mention checks.
pub async fn fetch_bot_username(client: &reqwest::Client, token: &str) -> Option<String> {
    let v: Value = client
        .get(format!("https://api.telegram.org/bot{token}/getMe"))
        .send()
        .await
        .ok()?
        .json()
        .await
        .ok()?;
    v.get("result")
        .and_then(|r| r.get("username"))
        .and_then(|u| u.as_str())
        .map(|s| s.trim_start_matches('@').to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

fn entity_text_utf16(text: &str, ent: &Value) -> Option<String> {
    let offset = ent.get("offset")?.as_u64()? as usize;
    let length = ent.get("length")?.as_u64()? as usize;
    let units: Vec<u16> = text.encode_utf16().collect();
    if offset.checked_add(length)? > units.len() {
        return None;
    }
    Some(String::from_utf16_lossy(&units[offset..offset + length]))
}

/// Whether the message addresses *this* bot in a group: `/cmd` (not targeted at another bot)
/// or `@OurBot` mention. Messages that only mention another user or another bot stay gated.
pub fn is_telegram_message_mentioned_bot(
    raw_text: &str,
    entities: Option<&Vec<Value>>,
    bot_username: Option<&str>,
) -> bool {
    let me = bot_username.map(|s| s.trim_start_matches('@').to_ascii_lowercase());
    let Some(ents) = entities else {
        return false;
    };
    for ent in ents {
        let kind = ent.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let is_start = ent.get("offset").and_then(|o| o.as_u64()) == Some(0);
        match kind {
            "bot_command" if is_start => {
                if let Some(ent_text) = entity_text_utf16(raw_text, ent) {
                    if let Some((_, target)) = ent_text.split_once('@') {
                        let target_l = target.to_ascii_lowercase();
                        if let Some(me_l) = me.as_deref() {
                            if target_l != me_l {
                                continue;
                            }
                        }
                    }
                    return true;
                }
            }
            "mention" => {
                if let (Some(me_l), Some(ent_text)) =
                    (me.as_deref(), entity_text_utf16(raw_text, ent))
                {
                    let mentioned = ent_text.trim_start_matches('@').to_ascii_lowercase();
                    if mentioned == me_l {
                        return true;
                    }
                }
            }
            _ => {}
        }
    }
    false
}

pub fn telegram_thread_id(msg: &Value) -> Option<String> {
    let raw = msg.get("message_thread_id")?;
    let id = json_id_to_string(raw);
    if id.is_empty() {
        None
    } else {
        Some(id)
    }
}

pub fn with_thread_id(mut body: Value, thread_id: Option<&str>) -> Value {
    let Some(tid) = thread_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return body;
    };
    body["message_thread_id"] = match tid.parse::<i64>() {
        Ok(n) => json!(n),
        Err(_) => json!(tid),
    };
    body
}

fn json_id_to_string(value: &Value) -> String {
    match value {
        Value::Number(number) => number.to_string(),
        Value::String(value) => value.clone(),
        _ => String::new(),
    }
}

/// Register default + Chinese command lists with Telegram Bot API (shared app proxy).
pub async fn register_native_commands(client: &reqwest::Client, token: &str) -> Result<(), String> {
    register_native_commands_with_client(client, token).await
}

async fn register_native_commands_with_client(
    client: &reqwest::Client,
    token: &str,
) -> Result<(), String> {
    let base = format!("https://api.telegram.org/bot{token}/setMyCommands");

    let en_cmds: Vec<Value> = native_bot_commands()
        .iter()
        .map(|c| {
            json!({
                "command": c.command,
                "description": c.description_en,
            })
        })
        .collect();
    let zh_cmds: Vec<Value> = native_bot_commands()
        .iter()
        .map(|c| {
            json!({
                "command": c.command,
                "description": c.description_zh,
            })
        })
        .collect();

    // Default language (fallback for all clients)
    post_set_my_commands(client, &base, &en_cmds, None).await?;
    for language_code in COMMAND_LANGUAGE_CODES_ZH {
        post_set_my_commands(client, &base, &zh_cmds, Some(language_code)).await?;
    }

    Ok(())
}

async fn post_set_my_commands(
    client: &reqwest::Client,
    url: &str,
    commands: &[Value],
    language_code: Option<&str>,
) -> Result<(), String> {
    let mut body = json!({ "commands": commands });
    if let Some(code) = language_code {
        body["language_code"] = json!(code);
    }
    let res = client
        .post(url)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Err(format!("setMyCommands {status}: {text}"));
    }
    let v: Value = res.json().await.unwrap_or_default();
    if v.get("ok").and_then(|o| o.as_bool()) != Some(true) {
        let desc = v
            .get("description")
            .and_then(|d| d.as_str())
            .unwrap_or("setMyCommands_failed");
        return Err(desc.to_string());
    }
    Ok(())
}

/// Strip `@BotUsername` from the leading bot_command entity (UTF-16 offsets per Telegram API).
pub fn normalize_bot_command_text(text: &str, entities: Option<&Vec<Value>>) -> String {
    let Some(entities) = entities else {
        return strip_at_in_leading_slash(text);
    };
    let Some(ent) = entities.iter().find(|e| {
        e.get("type").and_then(|t| t.as_str()) == Some("bot_command")
            && e.get("offset").and_then(|o| o.as_u64()) == Some(0)
    }) else {
        return strip_at_in_leading_slash(text);
    };
    let Some(len) = ent
        .get("length")
        .and_then(|l| l.as_u64())
        .map(|n| n as usize)
    else {
        return strip_at_in_leading_slash(text);
    };
    let utf16: Vec<u16> = text.encode_utf16().collect();
    if len > utf16.len() {
        return strip_at_in_leading_slash(text);
    }
    let cmd_u16 = &utf16[..len];
    let rest_u16 = &utf16[len..];
    let cmd = String::from_utf16_lossy(cmd_u16);
    let rest = String::from_utf16_lossy(rest_u16);
    let normalized_cmd = if let Some((base, _)) = cmd.split_once('@') {
        base.to_string()
    } else {
        cmd
    };
    format!("{normalized_cmd}{rest}")
}

/// Fallback when entities are missing: `/help@Bot arg` → `/help arg`.
fn strip_at_in_leading_slash(text: &str) -> String {
    let t = text.trim_start();
    if !t.starts_with('/') {
        return text.to_string();
    }
    let rest = &t[1..];
    let (head, tail) = match rest.find(char::is_whitespace) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    if let Some((cmd, _)) = head.split_once('@') {
        format!("/{cmd}{tail}")
    } else {
        text.to_string()
    }
}

fn bot_token(secrets: &std::collections::HashMap<String, String>) -> Result<&str, String> {
    secrets
        .get("bot_token")
        .or_else(|| secrets.get("token"))
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing bot_token".to_string())
}

async fn post_bot_api(
    client: &reqwest::Client,
    token: &str,
    method: &str,
    body: &Value,
) -> Result<Value, String> {
    let res = client
        .post(format!("https://api.telegram.org/bot{token}/{method}"))
        .json(body)
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    let status = res.status();
    let value: Value = res
        .json()
        .await
        .map_err(|e| format!("telegram response parse: {}", e.without_url()))?;
    if !status.is_success() || value.get("ok").and_then(|x| x.as_bool()) != Some(true) {
        let description = value
            .get("description")
            .and_then(|x| x.as_str())
            .unwrap_or("Telegram Bot API request failed");
        return Err(format!("telegram {method} {status}: {description}"));
    }
    Ok(value)
}

async fn post_with_markdown_fallback(
    client: &reqwest::Client,
    token: &str,
    method: &str,
    mut body: Value,
) -> Result<(), String> {
    body["parse_mode"] = json!("Markdown");
    match post_bot_api(client, token, method, &body).await {
        Ok(_) => Ok(()),
        Err(err) => {
            let lower = err.to_ascii_lowercase();
            // Only retry without parse_mode for genuine Markdown entity parse errors
            // (HTTP 400 can't parse entities) — never double-hit on 401/429/network errors.
            let is_parse_err = lower.contains("400") && lower.contains("parse");
            if !is_parse_err {
                return Err(err);
            }
            if let Some(object) = body.as_object_mut() {
                object.remove("parse_mode");
            }
            post_bot_api(client, token, method, &body).await.map(|_| ())
        }
    }
}

/// Telegram `text` / `caption` limit is 4096 UTF-16 code units. Use 3800 as safe margin
/// so emoji surrogate pairs and multi-byte scripts never push a chunk over the limit.
const TELEGRAM_CHUNK_UTF16_UNITS: usize = 3800;

pub fn chunk_telegram_text(text: &str, max_utf16: usize) -> Vec<String> {
    if text.is_empty() {
        return vec![String::new()];
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut units = 0usize;
    for ch in text.chars() {
        let w = ch.len_utf16();
        if units + w > max_utf16 && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
            units = 0;
        }
        cur.push(ch);
        units += w;
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub async fn send_text(
    secrets: &std::collections::HashMap<String, String>,
    options: &serde_json::Value,
    chat_id: &str,
    text: &str,
    thread_id: Option<&str>,
) -> Result<(), String> {
    let token = bot_token(secrets)?;
    let client = telegram_client(secrets, options)?;
    for chunk in chunk_telegram_text(text, TELEGRAM_CHUNK_UTF16_UNITS) {
        post_with_markdown_fallback(
            &client,
            token,
            "sendMessage",
            with_thread_id(
                json!({
                    "chat_id": chat_id,
                    "text": chunk,
                }),
                thread_id,
            ),
        )
        .await?;
    }
    Ok(())
}

pub async fn send_card(
    secrets: &std::collections::HashMap<String, String>,
    options: &serde_json::Value,
    chat_id: &str,
    card: &Value,
    thread_id: Option<&str>,
) -> Result<(), String> {
    let token = bot_token(secrets)?;
    let client = telegram_client(secrets, options)?;
    let text = card
        .get("text")
        .and_then(|x| x.as_str())
        .unwrap_or("Select:");
    let reply_markup = card
        .get("reply_markup")
        .cloned()
        .unwrap_or_else(|| json!({ "inline_keyboard": [] }));
    post_with_markdown_fallback(
        &client,
        token,
        "sendMessage",
        with_thread_id(
            json!({
                "chat_id": chat_id,
                "text": text,
                "reply_markup": reply_markup,
            }),
            thread_id,
        ),
    )
    .await
}

pub async fn edit_card(
    secrets: &std::collections::HashMap<String, String>,
    options: &serde_json::Value,
    chat_id: &str,
    message_id: &str,
    card: &Value,
    thread_id: Option<&str>,
) -> Result<(), String> {
    let token = bot_token(secrets)?;
    let client = telegram_client(secrets, options)?;
    let message_id = message_id
        .parse::<i64>()
        .map_err(|_| "invalid Telegram message_id".to_string())?;
    let text = card
        .get("text")
        .and_then(|x| x.as_str())
        .unwrap_or("Select:");
    let reply_markup = card
        .get("reply_markup")
        .cloned()
        .unwrap_or_else(|| json!({ "inline_keyboard": [] }));
    post_with_markdown_fallback(
        &client,
        token,
        "editMessageText",
        with_thread_id(
            json!({
                "chat_id": chat_id,
                "message_id": message_id,
                "text": text,
                "reply_markup": reply_markup,
            }),
            thread_id,
        ),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn command_menu_language_codes_are_telegram_compatible() {
        assert_eq!(COMMAND_LANGUAGE_CODES_ZH, &["zh"]);
        assert!(COMMAND_LANGUAGE_CODES_ZH
            .iter()
            .all(|code| { code.len() == 2 && code.bytes().all(|byte| byte.is_ascii_lowercase()) }));
    }

    #[test]
    fn normalizes_bot_command_with_entity() {
        let text = "/help@MyGrokBot";
        let entities = vec![json!({
            "offset": 0,
            "length": text.encode_utf16().count(),
            "type": "bot_command"
        })];
        assert_eq!(normalize_bot_command_text(text, Some(&entities)), "/help");
    }

    #[test]
    fn normalizes_bot_command_with_args() {
        let text = "/p@MyBot 1";
        let entities = vec![json!({
            "offset": 0,
            "length": "/p@MyBot".encode_utf16().count(),
            "type": "bot_command"
        })];
        assert_eq!(normalize_bot_command_text(text, Some(&entities)), "/p 1");
    }

    #[test]
    fn fallback_strip_without_entities() {
        assert_eq!(normalize_bot_command_text("/status@BotX", None), "/status");
        assert_eq!(normalize_bot_command_text("/r@Bot 3", None), "/r 3");
    }

    #[test]
    fn callback_query_maps_to_card_action_message() {
        let inst = ChannelInstance {
            id: "tg-1".into(),
            channel: "telegram".into(),
            name: "Bot".into(),
            enabled: true,
            secrets: std::collections::HashMap::new(),
            options: json!({}),
            acl: json!({}),
            project_scope: json!({}),
        };
        let callback = json!({
            "id": "cb-1",
            "from": { "id": 42 },
            "data": "project:project-1",
            "message": {
                "message_id": 99,
                "chat": { "id": -1001, "type": "supergroup" }
            }
        });

        let (incoming, message_id) = callback_query_to_incoming(&inst, &callback).unwrap();
        assert_eq!(message_id, 99);
        assert_eq!(incoming.sender_id, "42");
        assert_eq!(incoming.chat_id, "-1001");
        assert_eq!(incoming.chat_type, "group");
        assert_eq!(incoming.content, "__card_action__:project:project-1");
        assert!(incoming.mentioned_bot);
        assert_eq!(incoming.thread_id, None);
    }

    #[test]
    fn parses_and_stamps_message_thread_id() {
        let msg = json!({
            "message_id": 12,
            "message_thread_id": 77,
            "chat": { "id": 42, "type": "private" },
            "text": "hi"
        });
        assert_eq!(telegram_thread_id(&msg).as_deref(), Some("77"));
        let stamped = with_thread_id(json!({ "chat_id": 42, "text": "ok" }), Some("77"));
        assert_eq!(stamped["message_thread_id"], json!(77));
        let skipped = with_thread_id(json!({ "chat_id": 42, "text": "ok" }), None);
        assert!(skipped.get("message_thread_id").is_none());
    }

    #[test]
    fn chunk_telegram_text_respects_utf16_limit_for_emoji() {
        let text = "😀".repeat(2000); // 4000 UTF-16 units, 2000 chars
        let chunks = chunk_telegram_text(&text, 3800);
        assert_eq!(chunks.len(), 2);
        for c in chunks {
            assert!(c.encode_utf16().count() <= 3800);
        }
    }

    #[test]
    fn group_mention_gate_only_accepts_this_bot() {
        let text = "/p@OtherBot 1";
        let ents = vec![json!({ "type": "bot_command", "offset": 0, "length": 11 })];
        assert!(!is_telegram_message_mentioned_bot(
            text,
            Some(&ents),
            Some("mygrokbot")
        ));
        assert!(is_telegram_message_mentioned_bot(
            text,
            Some(&ents),
            Some("OtherBot")
        ));

        let slash_plain = "/help";
        let slash_ents = vec![json!({ "type": "bot_command", "offset": 0, "length": 5 })];
        assert!(is_telegram_message_mentioned_bot(
            slash_plain,
            Some(&slash_ents),
            Some("mygrokbot")
        ));

        let mention_other = "hey @alice look";
        let mo_ents = vec![json!({ "type": "mention", "offset": 4, "length": 5 })];
        assert!(!is_telegram_message_mentioned_bot(
            mention_other,
            Some(&mo_ents),
            Some("mygrokbot")
        ));

        let mention_me = "hey @MyGrokBot look";
        let mm_ents = vec![json!({ "type": "mention", "offset": 4, "length": 10 })];
        assert!(is_telegram_message_mentioned_bot(
            mention_me,
            Some(&mm_ents),
            Some("mygrokbot")
        ));
    }

    #[test]
    fn proxy_config_validates_scheme_and_applies_auth() {
        let mut secrets = std::collections::HashMap::new();
        let mut opts = json!({ "proxy": "socks5://127.0.0.1:1080" });
        assert!(telegram_client(&secrets, &opts).is_ok());
        assert!(telegram_proxy_config(&secrets, &opts)
            .unwrap()
            .unwrap()
            .starts_with("socks5://127.0.0.1:1080"));

        opts = json!({ "proxy": "ftp://bad" });
        assert!(telegram_proxy_config(&secrets, &opts).is_err());

        opts = json!({ "proxy": "http://127.0.0.1:7890", "proxy_username": "u" });
        secrets.insert("proxy_password".into(), "p".into());
        let with_auth = telegram_proxy_config(&secrets, &opts).unwrap().unwrap();
        assert!(with_auth.starts_with("http://u:p@127.0.0.1:7890"));
    }
}
