//! QQ official bot connector — official Gateway WebSocket + v2 message REST API.
//! Supports C2C private chat, group @ messages, public guild @ messages, and inline
//! keyboard cards (callback buttons acknowledged via `PUT /interactions/{id}`).

use super::super::outbound::{http_client_for, secret_or_opt, sender_allowed};
use super::super::types::{ChannelInstance, IncomingMessage};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::{connect_async, tungstenite::Message};

const API_BASE: &str = "https://api.sgroup.qq.com";
const SANDBOX_API_BASE: &str = "https://sandbox.api.sgroup.qq.com";
const TOKEN_URL: &str = "https://bots.qq.com/app/getAppAccessToken";
/// Default intents: GROUP_AND_C2C_EVENT (1<<25) | INTERACTION (1<<26) |
/// PUBLIC_GUILD_MESSAGES (1<<30). Guild DMs (`DIRECT_MESSAGE`) are intentionally
/// excluded so private DM replies never get misrouted to public channels.
const DEFAULT_INTENTS: u64 = (1 << 25) | (1 << 26) | (1 << 30);
const MAX_TEXT_CHUNK_CHARS: usize = 1800;

struct CachedToken {
    token: String,
    expires_at: Instant,
}

fn token_cache() -> &'static Mutex<HashMap<String, CachedToken>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedToken>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn api_base(options: &serde_json::Value) -> &'static str {
    let sandbox = options.get("sandbox").and_then(|v| {
        v.as_bool()
            .or_else(|| v.as_str().map(|s| s.eq_ignore_ascii_case("true")))
    });
    if sandbox == Some(true) {
        SANDBOX_API_BASE
    } else {
        API_BASE
    }
}

pub fn protocol_name() -> &'static str {
    "qqbot-official-gateway"
}

/// Compute Gateway intents bitmask from `options.intents` (decimal / hex string or
/// comma-separated intent names). Empty or unparseable input falls back to default.
pub fn intents_from_options(options: &serde_json::Value) -> u64 {
    let Some(raw) = secret_or_opt(&HashMap::new(), options, "intents") else {
        return DEFAULT_INTENTS;
    };
    if let Some(hex) = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
        return u64::from_str_radix(hex, 16).unwrap_or(DEFAULT_INTENTS);
    }
    if raw.chars().all(|c| c.is_ascii_digit()) {
        return raw.parse::<u64>().unwrap_or(DEFAULT_INTENTS);
    }
    let mut mask = 0u64;
    for part in raw.split([',', ' ', '|', '+']) {
        let name = part.trim().to_ascii_uppercase();
        let bit: u64 = match name.as_str() {
            "" => continue,
            "GUILDS" => 1 << 0,
            "GUILD_MEMBERS" => 1 << 1,
            "GUILD_MESSAGES" => 1 << 9,
            "GUILD_MESSAGE_REACTIONS" => 1 << 10,
            "DIRECT_MESSAGE" => 1 << 12,
            "GROUP_AND_C2C_EVENT" | "GROUP_AT_MESSAGE_CREATE" | "C2C_MESSAGE_CREATE" => 1 << 25,
            "INTERACTION" | "INTERACTION_CREATE" => 1 << 26,
            "MESSAGE_AUDIT" => 1 << 27,
            "FORUMS_EVENT" => 1 << 28,
            "AUDIO_ACTION" => 1 << 29,
            "PUBLIC_GUILD_MESSAGES" | "AT_MESSAGE_CREATE" => 1 << 30,
            _ => continue,
        };
        mask |= bit;
    }
    if mask == 0 {
        DEFAULT_INTENTS
    } else {
        mask
    }
}

fn mint_token() -> Arc<tokio::sync::Mutex<()>> {
    static LOCK: OnceLock<Arc<tokio::sync::Mutex<()>>> = OnceLock::new();
    LOCK.get_or_init(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

async fn access_token(
    app_id: &str,
    app_secret: &str,
    force_refresh: bool,
) -> Result<String, String> {
    if !force_refresh {
        if let Some(c) = token_cache().lock().get(app_id) {
            if c.expires_at > Instant::now() + Duration::from_secs(60) {
                return Ok(c.token.clone());
            }
        }
    }
    let mint_lock = mint_token();
    let _guard = mint_lock.lock().await;
    if !force_refresh {
        if let Some(c) = token_cache().lock().get(app_id) {
            if c.expires_at > Instant::now() + Duration::from_secs(60) {
                return Ok(c.token.clone());
            }
        }
    }
    let client = http_client_for(None, Duration::from_secs(20))?;
    let res = client
        .post(TOKEN_URL)
        .json(&json!({ "appId": app_id, "clientSecret": app_secret }))
        .send()
        .await
        .map_err(|e| format!("qqbot token request: {}", e.without_url()))?;
    let status = res.status();
    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("qqbot token parse: {}", e.without_url()))?;
    if let Some(tok) = body.get("access_token").and_then(|x| x.as_str()) {
        let ttl = body
            .get("expires_in")
            .and_then(|x| {
                x.as_str()
                    .and_then(|s| s.parse::<u64>().ok())
                    .or_else(|| x.as_u64())
            })
            .unwrap_or(7000);
        token_cache().lock().insert(
            app_id.to_string(),
            CachedToken {
                token: tok.to_string(),
                expires_at: Instant::now() + Duration::from_secs(ttl.max(120)),
            },
        );
        return Ok(tok.to_string());
    }
    let msg = body
        .get("message")
        .or_else(|| body.get("msg"))
        .or_else(|| body.get("error_description"))
        .or_else(|| body.get("error"))
        .and_then(|m| m.as_str())
        .unwrap_or("token mint failed");
    Err(format!(
        "qqbot token HTTP {}: {}",
        status.as_u16(),
        msg.chars().take(160).collect::<String>()
    ))
}

pub async fn test_credentials(app_id: &str, app_secret: &str) -> Result<(), String> {
    access_token(app_id, app_secret, true).await.map(|_| ())
}

pub async fn run(
    inst: ChannelInstance,
    tx: mpsc::Sender<IncomingMessage>,
    mut cancel: watch::Receiver<bool>,
) -> Result<(), String> {
    let app_id = secret_or_opt(&inst.secrets, &inst.options, "app_id")
        .ok_or_else(|| "qqbot: missing app_id".to_string())?;
    let app_secret = secret_or_opt(&inst.secrets, &inst.options, "app_secret")
        .or_else(|| secret_or_opt(&inst.secrets, &inst.options, "client_secret"))
        .ok_or_else(|| "qqbot: missing app_secret".to_string())?;

    tracing::info!(instance = %inst.id, "qqbot gateway starting");
    let mut backoff = 2u64;
    let mut session: Option<(String, i64)> = None;
    loop {
        if *cancel.borrow() {
            return Ok(());
        }
        let started = Instant::now();
        match run_once(
            &inst,
            &app_id,
            &app_secret,
            tx.clone(),
            &mut cancel,
            &mut session,
        )
        .await
        {
            Ok(()) => {
                // If a session disconnects immediately (e.g. stale resume state rejected without
                // op 9), fall back to a fresh Identify after two short-lived connections.
                if started.elapsed() < Duration::from_secs(30) {
                    backoff = (backoff * 2).min(60);
                } else {
                    backoff = 2;
                }
                if started.elapsed() < Duration::from_secs(5) && session.is_some() {
                    session = None;
                }
                if *cancel.borrow() {
                    return Ok(());
                }
            }
            Err(e) => {
                session = None;
                tracing::error!(instance = %inst.id, "qqbot: {e}");
                // Invalid credentials do not self-heal; surface to Settings immediately.
                if e.starts_with("qqbot token HTTP 401")
                    || e.starts_with("qqbot token HTTP 400")
                    || e.contains("qqbot token HTTP 403")
                {
                    return Err(e);
                }
            }
        }
        tokio::select! {
            _ = cancel.changed() => { if *cancel.borrow() { return Ok(()); } }
            _ = tokio::time::sleep(Duration::from_secs(backoff)) => {}
        }
    }
}

async fn run_once(
    inst: &ChannelInstance,
    app_id: &str,
    app_secret: &str,
    tx: mpsc::Sender<IncomingMessage>,
    cancel: &mut watch::Receiver<bool>,
    session: &mut Option<(String, i64)>,
) -> Result<(), String> {
    let token = access_token(app_id, app_secret, false).await?;
    let client = http_client_for(None, Duration::from_secs(20))?;
    let base = api_base(&inst.options);
    let gw: Value = client
        .get(format!("{base}/gateway"))
        .header("Authorization", format!("QQBot {token}"))
        .send()
        .await
        .map_err(|e| format!("qqbot gateway: {}", e.without_url()))?
        .json()
        .await
        .map_err(|e| format!("qqbot gateway parse: {}", e.without_url()))?;
    let url = gw
        .get("url")
        .and_then(|x| x.as_str())
        .ok_or_else(|| "qqbot: no gateway url".to_string())?;
    validate_gateway_url(url)?;

    let (ws, _) = connect_async(url)
        .await
        .map_err(|e| format!("qqbot ws connect: {e}"))?;
    let (mut write, mut read) = ws.split();
    let mut last_seq: Option<i64> = None;
    let mut heartbeat_ms: u64 = 45_000;
    let heartbeat_timer = tokio::time::sleep(Duration::from_millis(heartbeat_ms));
    tokio::pin!(heartbeat_timer);

    loop {
        tokio::select! {
            _ = cancel.changed() => {
                if *cancel.borrow() {
                    let _ = write.close().await;
                    return Ok(());
                }
            }
            _ = &mut heartbeat_timer => {
                let hb = json!({ "op": 1, "d": last_seq });
                if write.send(Message::Text(hb.to_string().into())).await.is_err() {
                    return Err("qqbot ws heartbeat write failed".into());
                }
                heartbeat_timer.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(heartbeat_ms));
            }
            msg = read.next() => {
                match msg {
                    Some(Ok(Message::Text(t))) => {
                        let v: Value = match serde_json::from_str(&t) {
                            Ok(v) => v,
                            Err(_) => continue,
                        };
                        if let Some(s) = v.get("s").and_then(|x| x.as_i64()) {
                            last_seq = Some(s);
                            if let Some((_, seq)) = session.as_mut() {
                                *seq = s;
                            }
                        }
                        let op = v.get("op").and_then(|x| x.as_i64()).unwrap_or(-1);
                        match op {
                            10 => {
                                let ms = v
                                    .pointer("/d/heartbeat_interval")
                                    .and_then(|x| x.as_u64())
                                    .unwrap_or(41250)
                                    .max(1000);
                                heartbeat_ms = ms;
                                heartbeat_timer.as_mut().reset(tokio::time::Instant::now() + Duration::from_millis(ms));
                                let payload = if let Some((sid, seq)) = session.clone() {
                                    json!({
                                        "op": 6,
                                        "d": {
                                            "token": format!("QQBot {token}"),
                                            "session_id": sid,
                                            "seq": seq
                                        }
                                    })
                                } else {
                                    json!({
                                        "op": 2,
                                        "d": {
                                            "token": format!("QQBot {token}"),
                                            "intents": intents_from_options(&inst.options),
                                            "shard": [0, 1]
                                        }
                                    })
                                };
                                write
                                    .send(Message::Text(payload.to_string().into()))
                                    .await
                                    .map_err(|e| format!("qqbot identify/resume write: {e}"))?;
                            }
                            0 => {
                                let t = v.get("t").and_then(|x| x.as_str()).unwrap_or("");
                                let empty_d = json!({});
                                let raw_d = v.get("d").unwrap_or(&empty_d);
                                if t == "READY" {
                                    if let Some(sid) = non_empty_str(raw_d.get("session_id")) {
                                        *session = Some((sid, last_seq.unwrap_or(0)));
                                    }
                                    tracing::info!(instance = %inst.id, "qqbot gateway READY");
                                    continue;
                                }
                                if let Some(inc) = parse_dispatch(inst, t, raw_d, v.get("id").and_then(|x| x.as_str())) {
                                    // ACL gate BEFORE engine card-action handling (which runs pre-ACL).
                                    if !sender_allowed(&inst.acl, &inc.sender_id) {
                                        if t == "INTERACTION_CREATE" {
                                            if let Some(inter_id) = raw_d.get("id").and_then(|x| x.as_str()) {
                                                ack_interaction(&token, inter_id, 4).await;
                                            }
                                        }
                                        continue;
                                    }
                                    if t == "INTERACTION_CREATE" {
                                        if let Some(inter_id) = raw_d.get("id").and_then(|x| x.as_str()) {
                                            ack_interaction(&token, inter_id, 0).await;
                                        }
                                    }
                                    if tx.send(inc).await.is_err() {
                                        let _ = write.close().await;
                                        return Ok(());
                                    }
                                }
                            }
                            7 => {
                                tracing::info!(instance = %inst.id, "qqbot gateway reconnect requested");
                                let _ = write.close().await;
                                return Ok(());
                            }
                            9 => {
                                *session = None;
                                tracing::warn!(instance = %inst.id, "qqbot invalid session");
                                let _ = write.close().await;
                                return Err("qqbot invalid session (check intents / token)".into());
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => return Ok(()),
                    Some(Ok(Message::Ping(p))) => {
                        if write.send(Message::Pong(p)).await.is_err() {
                            return Ok(());
                        }
                    }
                    Some(Err(e)) => return Err(format!("qqbot ws: {e}")),
                    _ => {}
                }
            }
        }
    }
}

fn validate_gateway_url(raw: &str) -> Result<(), String> {
    let u = url::Url::parse(raw).map_err(|_| "qqbot: invalid gateway url".to_string())?;
    if u.scheme() != "wss" || u.host_str().map(str::is_empty).unwrap_or(true) {
        return Err("qqbot: gateway url must be wss://".to_string());
    }
    Ok(())
}

fn is_message_event(t: &str) -> bool {
    matches!(
        t,
        "C2C_MESSAGE_CREATE"
            | "GROUP_AT_MESSAGE_CREATE"
            | "GROUP_MESSAGE_CREATE"
            | "AT_MESSAGE_CREATE"
            | "MESSAGE_CREATE"
    )
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Extract user id for ACL (`member_openid` in groups when present, else `user_openid` / `id`).
fn dispatch_sender_id(t: &str, d: &Value) -> String {
    if t == "INTERACTION_CREATE" {
        let scene_group = d.get("chat_type").and_then(|x| x.as_i64()) == Some(1)
            || d.get("scene").and_then(|x| x.as_str()) == Some("group");
        if scene_group {
            return non_empty_str(d.get("group_member_openid"))
                .or_else(|| non_empty_str(d.get("user_openid")))
                .or_else(|| non_empty_str(d.pointer("/data/resolved/user_id")))
                .unwrap_or_default();
        }
        return non_empty_str(d.get("user_openid"))
            .or_else(|| non_empty_str(d.pointer("/data/resolved/user_id")))
            .unwrap_or_default();
    }
    let author = d.get("author");
    non_empty_str(author.and_then(|a| a.get("member_openid")))
        .or_else(|| non_empty_str(author.and_then(|a| a.get("user_openid"))))
        .or_else(|| non_empty_str(author.and_then(|a| a.get("id"))))
        .unwrap_or_default()
}

/// Encode target as `group:<group_openid>` or `user:<openid>` so outbound knows
/// whether to POST `/v2/groups/…` or `/v2/users/…` without guessing.
fn dispatch_target(t: &str, d: &Value, sender_id: &str) -> (String, String) {
    let group_openid = non_empty_str(d.get("group_openid"));
    let channel_id = non_empty_str(d.get("channel_id"));
    let is_group = t.starts_with("GROUP_")
        || (t == "INTERACTION_CREATE"
            && (d.get("chat_type").and_then(|x| x.as_i64()) == Some(1)
                || d.get("scene").and_then(|x| x.as_str()) == Some("group")));
    if is_group {
        if let Some(gid) = group_openid {
            return (format!("group:{gid}"), "group".to_string());
        }
    }
    if t == "AT_MESSAGE_CREATE" || t == "MESSAGE_CREATE" {
        if let Some(ch) = channel_id {
            return (format!("channel:{ch}"), "group".to_string());
        }
    }
    let user_openid = non_empty_str(d.get("user_openid"))
        .or_else(|| {
            d.pointer("/author/user_openid")
                .and_then(|x| x.as_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| sender_id.to_string());
    (format!("user:{user_openid}"), "p2p".to_string())
}

fn parse_dispatch(
    inst: &ChannelInstance,
    t: &str,
    d: &Value,
    event_id: Option<&str>,
) -> Option<IncomingMessage> {
    if t == "INTERACTION_CREATE" {
        let itype = d.get("type").and_then(|x| x.as_i64()).unwrap_or(0);
        if itype != 11 && itype != 12 {
            return None;
        }
        let button_data = non_empty_str(d.pointer("/data/resolved/button_data"))?;
        let sender_id = dispatch_sender_id(t, d);
        if sender_id.is_empty() {
            return None;
        }
        let (chat_id, chat_type) = dispatch_target(t, d, &sender_id);
        // Never use the interaction `d.id` as msg_id (QQ rejects it with 40034024).
        // Reply via `interaction_event_id` (outer WS event id) when replying to an interaction.
        let event_key = event_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| non_empty_str(d.pointer("/data/resolved/message_id")));
        return Some(IncomingMessage {
            staged_attachments: Vec::new(),
            attachment_note: None,
            channel: inst.channel.clone(),
            instance_id: inst.id.clone(),
            message_id: event_key.clone().unwrap_or_default(),
            chat_id,
            chat_type,
            sender_id,
            content: format!("__card_action__:{button_data}"),
            mentioned_bot: true,
            thread_id: None,
            interaction_event_id: event_key,
        });
    }

    if !is_message_event(t) {
        return None;
    }
    let content = d
        .get("content")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if content.is_empty() {
        return None;
    }
    let sender_id = dispatch_sender_id(t, d);
    if sender_id.is_empty() {
        return None;
    }
    let (chat_id, chat_type) = dispatch_target(t, d, &sender_id);
    let is_guild_channel = chat_id.starts_with("channel:");
    let mentioned_bot = chat_type == "p2p"
        || matches!(t, "GROUP_AT_MESSAGE_CREATE" | "AT_MESSAGE_CREATE")
        || (is_guild_channel && content.starts_with('/'));
    Some(IncomingMessage {
        staged_attachments: Vec::new(),
        attachment_note: None,
        channel: inst.channel.clone(),
        instance_id: inst.id.clone(),
        message_id: d
            .get("id")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        chat_id,
        chat_type,
        sender_id,
        content,
        mentioned_bot,
        thread_id: None,
        interaction_event_id: None,
    })
}

fn chunk_text(text: &str, max_chars: usize) -> Vec<String> {
    if text.is_empty() {
        return vec![String::new()];
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in text.chars() {
        cur.push(ch);
        if cur.chars().count() >= max_chars {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn msg_seq_for(key: &str) -> u32 {
    static SEQS: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();
    let map = SEQS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut g = map.lock();
    if g.len() > 4096 {
        g.clear();
    }
    let next = g.entry(key.to_string()).or_insert(0);
    *next += 1;
    *next
}

fn target_endpoint(base: &str, target: &str) -> String {
    let (kind, id) = target.split_once(':').unwrap_or(("user", target));
    match kind {
        "group" => format!("{base}/v2/groups/{id}/messages"),
        "channel" => format!("{base}/channels/{id}/messages"),
        _ => format!("{base}/v2/users/{id}/messages"),
    }
}

fn compact_keyboard(card: &Value) -> Option<Value> {
    let rows_in = card
        .get("reply_markup")?
        .get("inline_keyboard")?
        .as_array()?;
    let mut rows = Vec::new();
    for row in rows_in.iter().take(5) {
        let mut buttons = Vec::new();
        for btn in row.as_array().into_iter().flatten().take(5) {
            let label = btn
                .get("text")
                .and_then(|x| x.as_str())
                .unwrap_or("选择")
                .chars()
                .take(10)
                .collect::<String>();
            let data = btn
                .get("callback_data")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            if data.is_empty() {
                continue;
            }
            let idx = buttons.len() + 1;
            buttons.push(json!({
                "id": format!("b{idx}"),
                "render_data": { "label": label, "visited_label": label, "style": 1 },
                "action": {
                    "type": 1,
                    "permission": { "type": 2, "specify_role_ids": [], "specify_user_ids": [] },
                    "data": data,
                    "unsupport_tips": "请升级 QQ 客户端后操作"
                }
            }));
        }
        if !buttons.is_empty() {
            rows.push(json!({ "buttons": buttons }));
        }
    }
    if rows.is_empty() {
        return None;
    }
    Some(json!({ "content": { "rows": rows } }))
}

async fn post_qq_messages(
    client: &reqwest::Client,
    token: &str,
    base: &str,
    target: &str,
    body: &Value,
    reply_to: Option<&str>,
    event_id: Option<&str>,
) -> Result<(), String> {
    let url = target_endpoint(base, target);
    let mut seq_body = body.clone();
    let rid = reply_to.map(str::trim).filter(|s| !s.is_empty());
    let eid = event_id.map(str::trim).filter(|s| !s.is_empty());
    if !target.starts_with("channel:") {
        if let Some(eid) = eid {
            // Interaction passive reply uses `event_id`, not `msg_id`.
            seq_body["event_id"] = json!(eid);
        } else if let Some(rid) = rid {
            seq_body["msg_id"] = json!(rid);
            seq_body["msg_seq"] = json!(msg_seq_for(&format!("{target}|{rid}")));
        }
    } else if let Some(rid) = rid {
        seq_body["msg_id"] = json!(rid);
    }
    let res = client
        .post(&url)
        .header("Authorization", format!("QQBot {token}"))
        .json(&seq_body)
        .send()
        .await
        .map_err(|e| format!("qqbot send: {}", e.without_url()))?;
    let status = res.status();
    if !status.is_success() {
        let text = res.text().await.unwrap_or_default();
        let msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("message")
                    .and_then(|m| m.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| text.chars().take(160).collect::<String>());
        return Err(format!(
            "qqbot send HTTP {}: {}",
            status.as_u16(),
            msg.chars().take(160).collect::<String>()
        ));
    }
    Ok(())
}

async fn send_body_for_target(
    secrets: &HashMap<String, String>,
    options: &Value,
    target: &str,
    base_body: Value,
    reply_to: Option<&str>,
    event_id: Option<&str>,
) -> Result<(), String> {
    let app_id = secret_or_opt(secrets, options, "app_id").ok_or("missing app_id")?;
    let app_secret = secret_or_opt(secrets, options, "app_secret")
        .or_else(|| secret_or_opt(secrets, options, "client_secret"))
        .ok_or("missing app_secret")?;
    let client = http_client_for(None, Duration::from_secs(25))?;
    let base = api_base(options);
    let mut token = access_token(&app_id, &app_secret, false).await?;

    // Unprefixed legacy target: try C2C then group.
    let candidates: Vec<String> = if target.contains(':') {
        vec![target.to_string()]
    } else {
        vec![format!("user:{target}"), format!("group:{target}")]
    };
    let mut last_err = String::new();
    for cand in &candidates {
        let mut retry_auth = true;
        loop {
            match post_qq_messages(&client, &token, base, cand, &base_body, reply_to, event_id)
                .await
            {
                Ok(()) => return Ok(()),
                Err(e) => {
                    if retry_auth && e.contains("HTTP 401") {
                        retry_auth = false;
                        token = access_token(&app_id, &app_secret, true).await?;
                        continue;
                    }
                    last_err = e;
                    break;
                }
            }
        }
    }
    Err(last_err)
}

pub async fn send_text(
    secrets: &HashMap<String, String>,
    options: &Value,
    chat_id: &str,
    reply_to: Option<&str>,
    event_id: Option<&str>,
    text: &str,
) -> Result<(), String> {
    let chunks = chunk_text(text, MAX_TEXT_CHUNK_CHARS);
    for chunk in chunks {
        send_body_for_target(
            secrets,
            options,
            chat_id,
            json!({ "msg_type": 0, "content": chunk }),
            reply_to,
            event_id,
        )
        .await?;
    }
    Ok(())
}

pub async fn send_card(
    secrets: &HashMap<String, String>,
    options: &Value,
    chat_id: &str,
    reply_to: Option<&str>,
    event_id: Option<&str>,
    card: &Value,
) -> Result<(), String> {
    let text = card
        .get("text")
        .and_then(|x| x.as_str())
        .unwrap_or("Select:");
    if let Some(keyboard) = compact_keyboard(card) {
        if !chat_id.starts_with("channel:") {
            // QQ inline keyboards render on Markdown messages (`msg_type: 2`).
            // If the bot lacks Markdown template permission, fall back to plain text menu.
            let res = send_body_for_target(
                secrets,
                options,
                chat_id,
                json!({
                    "msg_type": 2,
                    "markdown": { "content": text.chars().take(MAX_TEXT_CHUNK_CHARS).collect::<String>() },
                    "keyboard": keyboard,
                }),
                reply_to,
                event_id,
            )
            .await;
            match res {
                Ok(()) => return Ok(()),
                Err(err) if err.contains("HTTP 400") || err.contains("HTTP 403") => {}
                Err(err) => return Err(err),
            }
        }
    }
    send_text(secrets, options, chat_id, reply_to, event_id, text).await
}

async fn ack_interaction(access_tok: &str, interaction_id: &str, code: u32) {
    let Ok(client) = http_client_for(None, Duration::from_secs(10)) else {
        return;
    };
    let url = format!("{API_BASE}/interactions/{interaction_id}");
    let _ = client
        .put(url)
        .header("Authorization", format!("QQBot {access_tok}"))
        .json(&json!({ "code": code }))
        .send()
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inst() -> ChannelInstance {
        ChannelInstance {
            id: "qq-1".into(),
            channel: "qqbot".into(),
            name: "QQ".into(),
            enabled: true,
            secrets: HashMap::new(),
            options: json!({}),
            acl: json!({ "allowFrom": "*" }),
            project_scope: json!({}),
        }
    }

    #[test]
    fn default_intents_cover_c2c_group_and_interaction() {
        let v = intents_from_options(&json!({}));
        assert_ne!(v & (1 << 25), 0);
        assert_ne!(v & (1 << 26), 0);
        assert_ne!(intents_from_options(&json!({"intents": "INTERACTION"})), v);
        assert_eq!(intents_from_options(&json!({"intents": "513"})), 513);
        assert_eq!(
            intents_from_options(&json!({"intents": "GROUP_AND_C2C_EVENT, INTERACTION"})),
            (1 << 25) | (1 << 26)
        );
    }

    #[test]
    fn parses_c2c_and_group_messages_with_acl_sender() {
        let c2c = json!({
            "id": "m1",
            "content": "/p",
            "author": { "id": "u-author", "user_openid": "u-open" }
        });
        let inc = parse_dispatch(&inst(), "C2C_MESSAGE_CREATE", &c2c, None).unwrap();
        assert_eq!(inc.chat_id, "user:u-open");
        assert_eq!(inc.sender_id, "u-open");
        assert_eq!(inc.chat_type, "p2p");
        assert!(inc.mentioned_bot);

        let grp = json!({
            "id": "m2",
            "content": "hello",
            "group_openid": "g-1",
            "author": { "member_openid": "m-1", "id": "u-1" }
        });
        let inc2 = parse_dispatch(&inst(), "GROUP_AT_MESSAGE_CREATE", &grp, None).unwrap();
        assert_eq!(inc2.chat_id, "group:g-1");
        assert_eq!(inc2.sender_id, "m-1");
        assert_eq!(inc2.chat_type, "group");
        assert!(inc2.mentioned_bot);
    }

    #[test]
    fn interaction_maps_button_data_to_card_action() {
        let d = json!({
            "id": "inter-1",
            "type": 11,
            "scene": "group",
            "chat_type": 1,
            "group_openid": "g-9",
            "group_member_openid": "m-9",
            "data": { "resolved": { "button_data": "project:abc", "message_id": "bot-msg-1" } }
        });
        let inc = parse_dispatch(&inst(), "INTERACTION_CREATE", &d, Some("inter-evt-1")).unwrap();
        assert_eq!(inc.content, "__card_action__:project:abc");
        assert_eq!(inc.chat_id, "group:g-9");
        assert_eq!(inc.sender_id, "m-9");
        assert_eq!(inc.message_id, "inter-evt-1");
        assert_eq!(inc.interaction_event_id.as_deref(), Some("inter-evt-1"));
    }

    #[test]
    fn keyboard_and_chunking_stay_within_qq_limits() {
        let card = json!({
            "text": "pick",
            "reply_markup": { "inline_keyboard": [[{ "text": "项目一", "callback_data": "project:1" }]] }
        });
        let kb = compact_keyboard(&card).unwrap();
        assert_eq!(
            kb.pointer("/content/rows/0/buttons/0/action/data").unwrap(),
            "project:1"
        );
        assert_eq!(chunk_text("abcdef", 2), vec!["ab", "cd", "ef"]);
        assert_eq!(
            target_endpoint(API_BASE, "group:g1"),
            "https://api.sgroup.qq.com/v2/groups/g1/messages"
        );
        assert_eq!(
            target_endpoint(API_BASE, "user:u1"),
            "https://api.sgroup.qq.com/v2/users/u1/messages"
        );
        assert!(validate_gateway_url("wss://api.sgroup.qq.com/websocket").is_ok());
        assert!(validate_gateway_url("ws://evil.example/ws").is_err());
    }
}
