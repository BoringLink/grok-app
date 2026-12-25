//! Live credential validation for Remote IM channels (no mock).

use super::config;
use super::TestConnectionDto;
use std::collections::HashMap;
use std::time::Duration;

/// Test connection using the saved instance as the base, optionally overlaid with
/// unsaved form `credentials`, `options`, and `acl` so a user can test before saving.
/// Explicit empty strings in overrides never erase saved secrets (same rule as save).
pub async fn test_connection_with_input(
    channel: &str,
    instance_id: &str,
    credentials: Option<HashMap<String, String>>,
    options: Option<serde_json::Value>,
    acl: Option<serde_json::Value>,
) -> Result<TestConnectionDto, String> {
    if !super::channels::is_supported_channel(channel) {
        return Ok(TestConnectionDto {
            ok: false,
            message: format!("unsupported_channel:{channel}"),
            mock: false,
        });
    }

    let saved_inst = config::list_instances()
        .into_iter()
        .find(|i| i.id == instance_id && i.channel == channel);

    let mut secrets = if instance_id.is_empty() {
        HashMap::new()
    } else {
        config::get_secrets(instance_id)
    };
    if let Some(over) = credentials {
        for (k, v) in over {
            let t = v.trim();
            if !t.is_empty() {
                secrets.insert(k, t.to_string());
            }
        }
    }

    let mut merged_options = saved_inst
        .as_ref()
        .map(|i| i.options.clone())
        .unwrap_or_else(|| serde_json::json!({}));
    if let Some(over) = options {
        if let (Some(dst), Some(src)) = (merged_options.as_object_mut(), over.as_object()) {
            for (k, v) in src {
                if v.is_null() {
                    continue;
                }
                if let Some(s) = v.as_str() {
                    if s.trim().is_empty() {
                        continue;
                    }
                }
                dst.insert(k.clone(), v.clone());
            }
        }
    }

    // ACL gate: an empty allow_from blocks enable, and Test Connection warns/fails consistently.
    let effective_acl = acl
        .or_else(|| saved_inst.as_ref().map(|i| i.acl.clone()))
        .unwrap_or_else(|| serde_json::json!({ "allowFrom": "*" }));
    if super::outbound::allow_from_blocks_enable(&effective_acl) {
        return Ok(TestConnectionDto {
            ok: false,
            message: "allow_from_required".into(),
            mock: false,
        });
    }

    // GUI stores non-secret bind fields (e.g. app_id) in options and password fields in secrets.
    let creds = merge_creds(&secrets, &merged_options);

    match channel {
        "feishu" | "lark" => test_feishu(&creds, channel, &merged_options).await,
        "telegram" => test_telegram(&creds, &merged_options).await,
        "qqbot" => test_qqbot(&creds).await,
        _ => Ok(TestConnectionDto {
            ok: false,
            message: format!("unsupported_channel:{channel}"),
            mock: false,
        }),
    }
}

/// secrets win on key collision; string options fill gaps (app_id, domain, proxy, …).
fn merge_creds(
    secrets: &HashMap<String, String>,
    options: &serde_json::Value,
) -> HashMap<String, String> {
    let mut out = secrets.clone();
    if let Some(obj) = options.as_object() {
        for (k, v) in obj {
            if out.get(k).map(|s| !s.trim().is_empty()).unwrap_or(false) {
                continue;
            }
            if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                out.insert(k.clone(), s.to_string());
            } else if let Some(n) = v.as_i64() {
                out.insert(k.clone(), n.to_string());
            } else if let Some(b) = v.as_bool() {
                out.insert(k.clone(), b.to_string());
            }
        }
    }
    out
}

fn cred_get<'a>(creds: &'a HashMap<String, String>, keys: &[&str]) -> &'a str {
    for k in keys {
        if let Some(s) = creds.get(*k).map(|s| s.as_str()).filter(|s| !s.is_empty()) {
            return s;
        }
    }
    ""
}

/// Soft App ID shape (aligned with pure feishuConfig). Empty = missing, not invalid.
fn is_feishu_app_id_format(raw: &str) -> bool {
    let t = raw.trim();
    if t.is_empty() || t.len() < 3 || t.len() > 128 {
        return false;
    }
    if t.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    let mut chars = t.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Soft pre-checks for Feishu/Lark (shape + presence only). Live tenant token is separate.
fn feishu_credential_posture(
    creds: &HashMap<String, String>,
    channel: &str,
    options: &serde_json::Value,
) -> Option<TestConnectionDto> {
    let app_id = cred_get(creds, &["app_id", "appId"]);
    let app_secret = cred_get(creds, &["app_secret", "appSecret"]);

    let mut missing: Vec<&str> = Vec::new();
    if app_id.is_empty() {
        missing.push("app_id");
    }
    if app_secret.is_empty() {
        missing.push("app_secret");
    }

    let domain_raw = options
        .get("domain")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim();
    if domain_raw == "custom" {
        let custom = options
            .get("custom_domain")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .trim();
        if custom.is_empty() {
            return Some(TestConnectionDto {
                ok: false,
                message: "missing_feishu_custom_domain".into(),
                mock: false,
            });
        }
    }

    if !app_id.is_empty() && !is_feishu_app_id_format(app_id) {
        return Some(TestConnectionDto {
            ok: false,
            message: "invalid_feishu_app_id_format".into(),
            mock: false,
        });
    }

    if !missing.is_empty() {
        let msg = if missing.len() == 2 {
            "missing_feishu_credentials".to_string()
        } else {
            format!("missing_feishu_fields:{}", missing.join(","))
        };
        return Some(TestConnectionDto {
            ok: false,
            message: msg,
            mock: false,
        });
    }

    let _ = channel;
    None
}

async fn test_feishu(
    creds: &HashMap<String, String>,
    channel: &str,
    options: &serde_json::Value,
) -> Result<TestConnectionDto, String> {
    if let Some(soft) = feishu_credential_posture(creds, channel, options) {
        return Ok(soft);
    }

    let app_id = cred_get(creds, &["app_id", "appId"]);
    let app_secret = cred_get(creds, &["app_secret", "appSecret"]);

    let domain = options
        .get("domain")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty() && *s != "custom" && *s != "feishu" && *s != "lark")
        .or_else(|| {
            let d = options.get("domain").and_then(|x| x.as_str()).unwrap_or("");
            if d == "lark" {
                Some("open.larksuite.com")
            } else if d == "feishu" {
                Some("open.feishu.cn")
            } else {
                None
            }
        })
        .or_else(|| {
            options
                .get("custom_domain")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(if channel == "lark" {
            "open.larksuite.com"
        } else {
            "open.feishu.cn"
        });

    let mut candidates: Vec<String> = vec![format!("https://{domain}")];
    if channel != "lark" && domain != "open.larksuite.com" {
        candidates.push("https://open.larksuite.com".into());
    }

    let client = crate::proxy::apply_to_reqwest(reqwest::Client::builder())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;

    let mut last = String::new();
    for base in &candidates {
        let base = base.trim_end_matches('/');
        let url = format!("{base}/open-apis/auth/v3/tenant_access_token/internal");
        match client
            .post(&url)
            .json(&serde_json::json!({
                "app_id": app_id,
                "app_secret": app_secret,
            }))
            .send()
            .await
        {
            Ok(res) => {
                let v: serde_json::Value = res.json().await.unwrap_or_default();
                let code = v.get("code").and_then(|c| c.as_i64()).unwrap_or(-1);
                if code == 0 && v.get("tenant_access_token").is_some() {
                    // Honest: tenant token only — does not prove WS long-connection is up.
                    return Ok(TestConnectionDto {
                        ok: true,
                        message: format!("feishu_tenant_token_ok:{base}"),
                        mock: false,
                    });
                }
                last = v
                    .get("msg")
                    .and_then(|m| m.as_str())
                    .unwrap_or("token_failed")
                    .to_string();
            }
            Err(e) => last = reqwest_err_message(e),
        }
    }
    Ok(TestConnectionDto {
        ok: false,
        message: last,
        mock: false,
    })
}

fn is_telegram_bot_token_format(raw: &str) -> bool {
    let t = raw.trim();
    if t.is_empty() {
        return false;
    }
    let body = t
        .strip_prefix("bot")
        .or_else(|| t.strip_prefix("Bot"))
        .unwrap_or(t);
    let Some((id, secret)) = body.split_once(':') else {
        return false;
    };
    id.len() >= 5
        && id.chars().all(|c| c.is_ascii_digit())
        && secret.len() >= 20
        && secret
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Optional Telegram proxy: http(s) / socks5(h) with a host.
fn is_telegram_proxy_url(raw: &str) -> bool {
    let t = raw.trim();
    if t.is_empty() {
        return true;
    }
    if let Ok(u) = url::Url::parse(t) {
        let scheme = u.scheme().to_ascii_lowercase();
        if !matches!(scheme.as_str(), "http" | "https" | "socks5" | "socks5h") {
            return false;
        }
        return u.host_str().map(|h| !h.is_empty()).unwrap_or(false);
    }
    false
}

async fn test_telegram(
    creds: &HashMap<String, String>,
    options: &serde_json::Value,
) -> Result<TestConnectionDto, String> {
    let token = cred_get(creds, &["token", "bot_token"]);
    if token.is_empty() {
        return Ok(TestConnectionDto {
            ok: false,
            message: "missing_telegram_token".into(),
            mock: false,
        });
    }
    if !is_telegram_bot_token_format(token) {
        return Ok(TestConnectionDto {
            ok: false,
            message: "invalid_telegram_token_format".into(),
            mock: false,
        });
    }
    let proxy = cred_get(creds, &["proxy"]);
    if !proxy.is_empty() && !is_telegram_proxy_url(proxy) {
        return Ok(TestConnectionDto {
            ok: false,
            message: "invalid_telegram_proxy".into(),
            mock: false,
        });
    }

    let client = match super::channels::telegram::telegram_client(creds, options) {
        Ok(c) => c,
        Err(_) => {
            return Ok(TestConnectionDto {
                ok: false,
                message: "invalid_telegram_proxy".into(),
                mock: false,
            })
        }
    };
    let url = format!("https://api.telegram.org/bot{token}/getMe");
    match client.get(&url).send().await {
        Ok(res) => {
            let v: serde_json::Value = res
                .json()
                .await
                .map_err(|e| format!("telegram getMe parse: {}", e.without_url()))?;
            let ok = v.get("ok").and_then(|o| o.as_bool()).unwrap_or(false);
            let mut message = if ok {
                v.get("result")
                    .and_then(|r| r.get("username"))
                    .and_then(|u| u.as_str())
                    .unwrap_or("ok")
                    .to_string()
            } else {
                v.get("description")
                    .and_then(|d| d.as_str())
                    .unwrap_or("getMe_failed")
                    .to_string()
            };
            // On successful getMe, push native BotFather-style command menu.
            // Honest: getMe / menu registration ≠ getUpdates long-poll live.
            if ok {
                if let Err(e) =
                    super::channels::telegram::register_native_commands(&client, token).await
                {
                    message = format!("{message} (commands_menu: {e})");
                } else {
                    message = format!("{message} · commands_menu=ok · getUpdates_needs_bridge");
                }
            }
            Ok(TestConnectionDto {
                ok,
                message: sanitize_test_message(&message),
                mock: false,
            })
        }
        Err(e) => Ok(TestConnectionDto {
            ok: false,
            message: reqwest_err_message(e),
            mock: false,
        }),
    }
}

fn is_qqbot_app_id_format(raw: &str) -> bool {
    let t = raw.trim();
    if t.is_empty() || t.len() < 3 || t.len() > 64 {
        return false;
    }
    if t.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    t.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && t.chars()
            .next()
            .map(|c| c.is_ascii_alphanumeric())
            .unwrap_or(false)
}

async fn test_qqbot(creds: &HashMap<String, String>) -> Result<TestConnectionDto, String> {
    let app_id = cred_get(creds, &["app_id", "appId"]);
    let app_secret = cred_get(creds, &["app_secret", "appSecret", "client_secret"]);
    if app_id.is_empty() && app_secret.is_empty() {
        return Ok(TestConnectionDto {
            ok: false,
            message: "missing_qqbot_credentials".into(),
            mock: false,
        });
    }
    if app_id.is_empty() {
        return Ok(TestConnectionDto {
            ok: false,
            message: "missing_qqbot_app_id".into(),
            mock: false,
        });
    }
    if !is_qqbot_app_id_format(app_id) {
        return Ok(TestConnectionDto {
            ok: false,
            message: "invalid_qqbot_app_id_format".into(),
            mock: false,
        });
    }
    if app_secret.is_empty() {
        return Ok(TestConnectionDto {
            ok: false,
            message: "missing_qqbot_app_secret".into(),
            mock: false,
        });
    }

    // Live soft: mint access token only — does not prove Gateway WebSocket is connected.
    match super::channels::qqbot::test_credentials(app_id, app_secret).await {
        Ok(()) => Ok(TestConnectionDto {
            ok: true,
            message: "qqbot_access_token_ok".into(),
            mock: false,
        }),
        Err(e) => Ok(TestConnectionDto {
            ok: false,
            message: sanitize_test_message(&e),
            mock: false,
        }),
    }
}

/// Strip bot tokens, secret=... pairs and URLs from external API error strings before UI display.
fn sanitize_test_message(raw: &str) -> String {
    // 1. Strip URLs.
    let mut no_urls = String::with_capacity(raw.len());
    let mut i = 0usize;
    while i < raw.len() {
        let rest = &raw[i..];
        if rest.starts_with("https://") || rest.starts_with("http://") {
            let mut j = i;
            while j < raw.len() {
                let ch = raw[j..].chars().next().unwrap();
                if ch.is_whitespace() {
                    break;
                }
                j += ch.len_utf8();
            }
            no_urls.push_str("[url]");
            i = j;
            continue;
        }
        let ch = rest.chars().next().unwrap();
        no_urls.push(ch);
        i += ch.len_utf8();
    }

    // 2. Mask bare bot tokens (`digits:20+tokenchars` or `bot<token>`) token-by-token.
    let mut masked = String::with_capacity(no_urls.len());
    for word in no_urls.split_inclusive(char::is_whitespace) {
        let body = word
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != ':' && c != '_' && c != '-');
        let cand = body.strip_prefix("bot").unwrap_or(body);
        let is_bot_token = cand
            .split_once(':')
            .map(|(id, sec)| {
                id.len() >= 5
                    && id.chars().all(|c| c.is_ascii_digit())
                    && sec.len() >= 20
                    && sec
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            })
            .unwrap_or(false);
        if is_bot_token {
            let pos = word.find(body).unwrap_or(0);
            masked.push_str(&word[..pos]);
            masked.push_str("••••");
        } else {
            masked.push_str(word);
        }
    }

    // 3. Mask `key = value` / `key: value` for secret-like keys in a single pass over byte indices.
    let keys = [
        "clientsecret",
        "client_secret",
        "app_secret",
        "token",
        "secret",
        "password",
    ];
    let lower = masked.to_ascii_lowercase();
    let mut out = String::with_capacity(masked.len());
    let mut pos = 0usize;
    while pos < masked.len() {
        let rest_l = &lower[pos..];
        let mut hit: Option<usize> = None; // byte index where secret value begins
        for k in keys {
            if rest_l.starts_with(k) {
                let after_key = pos + k.len();
                let tail = &masked[after_key..];
                let trimmed = tail.trim_start();
                if trimmed.starts_with('=') || trimmed.starts_with(':') {
                    let after_sep = after_key + (tail.len() - trimmed.len()) + 1;
                    let tail2 = &masked[after_sep..];
                    let ws2 = tail2.len() - tail2.trim_start().len();
                    let val_begin = after_sep + ws2;
                    // Avoid key-words like "token" inside URLs/words (already stripped URLs).
                    let prev_ok = pos == 0 || {
                        let prev_ch = masked[..pos].chars().next_back().unwrap_or(' ');
                        !prev_ch.is_ascii_alphanumeric() && prev_ch != '_'
                    };
                    if prev_ok {
                        hit = Some(val_begin);
                        break;
                    }
                }
            }
        }
        if let Some(val_begin) = hit {
            out.push_str(&masked[pos..val_begin]);
            out.push_str("••••");
            let mut end = val_begin;
            while end < masked.len() {
                let ch = masked[end..].chars().next().unwrap();
                if ch.is_whitespace() || ch == ',' || ch == ';' {
                    break;
                }
                end += ch.len_utf8();
            }
            pos = end;
        } else {
            let ch = masked[pos..].chars().next().unwrap();
            out.push(ch);
            pos += ch.len_utf8();
        }
    }

    out.chars().take(240).collect()
}

/// reqwest Display can embed the request URL; never surface it.
fn reqwest_err_message(e: reqwest::Error) -> String {
    e.without_url().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_creds_reads_app_id_from_options() {
        let mut secrets = HashMap::new();
        secrets.insert("app_secret".into(), "sec".into());
        let options = serde_json::json!({
            "app_id": "cli_aaa",
            "domain": "open.feishu.cn",
            "enable_feishu_card": true,
        });
        let m = merge_creds(&secrets, &options);
        assert_eq!(m.get("app_id").map(|s| s.as_str()), Some("cli_aaa"));
        assert_eq!(m.get("app_secret").map(|s| s.as_str()), Some("sec"));
        assert_eq!(m.get("domain").map(|s| s.as_str()), Some("open.feishu.cn"));
        let mut secrets2 = secrets.clone();
        secrets2.insert("app_id".into(), "from_secret".into());
        let m2 = merge_creds(&secrets2, &options);
        assert_eq!(m2.get("app_id").map(|s| s.as_str()), Some("from_secret"));
    }

    #[test]
    fn feishu_app_id_format_soft_fail() {
        assert!(!is_feishu_app_id_format(""));
        assert!(!is_feishu_app_id_format("ab"));
        assert!(!is_feishu_app_id_format("has space"));
        assert!(is_feishu_app_id_format("cli_a1b2c3d4"));

        let mut c = HashMap::new();
        let opts = serde_json::json!({});
        let r = feishu_credential_posture(&c, "feishu", &opts).unwrap();
        assert!(!r.ok);
        assert_eq!(r.message, "missing_feishu_credentials");

        c.insert("app_id".into(), "bad id".into());
        c.insert("app_secret".into(), "sec".into());
        let r2 = feishu_credential_posture(&c, "feishu", &opts).unwrap();
        assert!(!r2.ok);
        assert_eq!(r2.message, "invalid_feishu_app_id_format");

        c.insert("app_id".into(), "cli_aaa".into());
        let opts_custom = serde_json::json!({ "domain": "custom" });
        let r3 = feishu_credential_posture(&c, "feishu", &opts_custom).unwrap();
        assert!(!r3.ok);
        assert_eq!(r3.message, "missing_feishu_custom_domain");

        let opts_ok = serde_json::json!({ "domain": "open.feishu.cn" });
        assert!(feishu_credential_posture(&c, "feishu", &opts_ok).is_none());
    }

    #[test]
    fn feishu_missing_secret_only() {
        let mut c = HashMap::new();
        c.insert("app_id".into(), "cli_aaa".into());
        let opts = serde_json::json!({});
        let r = feishu_credential_posture(&c, "feishu", &opts).unwrap();
        assert!(!r.ok);
        assert!(r.message.contains("missing_feishu_fields"));
        assert!(r.message.contains("app_secret"));
        assert!(!r.mock);
    }

    #[test]
    fn sanitize_test_message_redacts_secrets_and_urls() {
        let out = sanitize_test_message("token=123456:ABCDEFGH12345678 secret: abcdef https://api.telegram.org/bot123456:ABCDEFGH12345678/getMe");
        assert!(!out.contains("ABCDEFGH"), "token leaked: {out}");
        assert!(!out.contains("abcdef"), "secret leaked: {out}");
        assert!(!out.contains("api.telegram.org"), "url leaked: {out}");
    }

    #[tokio::test]
    async fn telegram_posture_rejects_bad_token_and_proxy_without_network() {
        let mut creds = HashMap::new();
        let opts = serde_json::json!({});
        let r = test_telegram(&creds, &opts).await.unwrap();
        assert!(!r.ok && r.message == "missing_telegram_token");

        creds.insert("token".into(), "bad".into());
        let r2 = test_telegram(&creds, &opts).await.unwrap();
        assert!(!r2.ok && r2.message == "invalid_telegram_token_format");

        creds.insert("token".into(), "123456789:AAHtokenvalue1234567890".into());
        creds.insert("proxy".into(), "ftp://bad".into());
        let r3 = test_telegram(&creds, &opts).await.unwrap();
        assert!(!r3.ok && r3.message == "invalid_telegram_proxy");
        assert!(is_telegram_proxy_url("socks5h://127.0.0.1:1080"));
        assert!(is_telegram_proxy_url(""));
        assert!(!is_telegram_proxy_url("ftp://bad"));
    }

    #[tokio::test]
    async fn qqbot_posture_rejects_missing_or_bad_fields_without_network() {
        let empty = HashMap::new();
        let r = test_qqbot(&empty).await.unwrap();
        assert!(!r.ok && r.message == "missing_qqbot_credentials");

        let mut c = HashMap::new();
        c.insert("app_id".into(), "bad id".into());
        c.insert("app_secret".into(), "s".into());
        let r2 = test_qqbot(&c).await.unwrap();
        assert!(!r2.ok && r2.message == "invalid_qqbot_app_id_format");

        c.insert("app_id".into(), "102012345".into());
        c.remove("app_secret");
        let r3 = test_qqbot(&c).await.unwrap();
        assert!(!r3.ok && r3.message == "missing_qqbot_app_secret");
    }

    #[tokio::test]
    async fn test_connection_routes_unsupported_channel_and_acl() {
        let home = crate::test_support::TestAppHome::new("rim-validate-gate");
        let _ = home;
        let r = test_connection_with_input("weixin", "wx-1", None, None, None)
            .await
            .unwrap();
        assert!(!r.ok && r.message.starts_with("unsupported_channel:"));

        let acl_fail = test_connection_with_input(
            "telegram",
            "",
            None,
            Some(serde_json::json!({ "token": "123456789:AAHtokenvalue1234567890" })),
            Some(serde_json::json!({ "allowFrom": "  " })),
        )
        .await
        .unwrap();
        assert!(!acl_fail.ok && acl_fail.message == "allow_from_required");
    }

    #[tokio::test]
    async fn reqwest_error_message_strips_url_secrets() {
        let token = "123456:AA-SECRET-TOKEN-VALUE";
        let url = format!("https://127.0.0.1:1/bot{token}/getMe");
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_millis(200))
            .build()
            .unwrap();
        let err = client.get(&url).send().await.expect_err("must fail");
        let safe = reqwest_err_message(err);
        assert!(!safe.contains(token), "validate error leaked token: {safe}");
    }
}
