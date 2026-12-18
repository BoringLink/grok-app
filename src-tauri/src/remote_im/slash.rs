//! IM slash commands: /p project · /r resume · /help …

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuiltinCommand {
    Help,
    New,
    Whoami,
    Status,
    /// Compact the currently bound agent session; optional text guides the summary.
    Compact {
        note: Option<String>,
    },
    /// Show current/last-reported context usage for the bound session.
    Context,
    Stop,
    /// List saved Grok accounts + quota; optional query picks/switches by number or label.
    Account {
        query: Option<String>,
    },
    Project {
        query: Option<String>,
    },
    Resume {
        query: Option<String>,
    },
    Unknown {
        raw: String,
    },
}

/// Strip the group form `/cmd@BotName` → `cmd`.
fn normalize_command_head(head: &str) -> String {
    let lower = head.to_ascii_lowercase();
    match lower.split_once('@') {
        Some((cmd, _)) => cmd.to_string(),
        None => lower,
    }
}

pub fn parse_slash(text: &str) -> Option<BuiltinCommand> {
    let t = text.trim();
    if !t.starts_with('/') {
        return None;
    }
    let rest = &t[1..];
    let (head_raw, query) = match rest.find(char::is_whitespace) {
        Some(i) => {
            let q = rest[i + 1..].trim();
            (
                rest[..i].to_string(),
                if q.is_empty() {
                    None
                } else {
                    Some(q.to_string())
                },
            )
        }
        None => (rest.to_string(), None),
    };
    let head = normalize_command_head(&head_raw);
    Some(match head.as_str() {
        "start" | "help" | "h" | "?" => BuiltinCommand::Help,
        "new" | "reset" => BuiltinCommand::New,
        "whoami" | "id" => BuiltinCommand::Whoami,
        "status" => BuiltinCommand::Status,
        "context" | "ctx" => BuiltinCommand::Context,
        "compact" => BuiltinCommand::Compact { note: query },
        "stop" | "cancel" => BuiltinCommand::Stop,
        // Multi-account: list quota + switch.
        "account" | "accounts" | "quota" | "usage" | "switch" => BuiltinCommand::Account { query },
        "p" | "project" => BuiltinCommand::Project { query },
        "r" | "resume" => BuiltinCommand::Resume { query },
        other => BuiltinCommand::Unknown {
            raw: other.to_string(),
        },
    })
}

pub fn help_text(lang: &str) -> String {
    if lang == "en" {
        [
            "**Grok Remote IM** — local Grok Build via IM (Rust)",
            "",
            "Commands:",
            "- `/start` · `/help` — this message",
            "- `/p` · `/project` — list / bind a trusted project",
            "- `/p <name|n>` — bind by name or number",
            "- `/r` · `/resume` — list / resume a prior session",
            "- `/r <n>` — resume by number",
            "- `/new` — fresh session (keep project)",
            "- `/account` · `/quota` — list accounts & remaining SuperGrok quota",
            "- `/account <n|label>` · `/switch <n>` — switch Grok account",
            "- `/whoami` — show your sender id",
            "- `/status` — snapshot",
            "- `/context` — current context usage (agent-reported or clearly marked estimate)",
            "- `/compact [note]` — compact the current session context",
            "- `/stop` — cancel in-flight turn",
            "- `0` — cancel number-pick mode",
        ]
        .join("\n")
    } else {
        [
            "**Grok Remote IM** — 本地 Grok Build 远程 IM 桥（Rust 内置）",
            "",
            "命令：",
            "- `/start` · `/help` — 显示帮助",
            "- `/p` · `/project` — 列出 / 绑定已信任项目",
            "- `/p <名|序号>` — 按名称或序号绑定",
            "- `/r` · `/resume` — 列出 / 恢复历史会话",
            "- `/r <序号>` — 按序号恢复",
            "- `/new` — 保持项目，开启新会话",
            "- `/account` · `/quota` — 查看已保存账号与剩余额度",
            "- `/account <序号|标签>` · `/switch <序号>` — 切换 Grok 账号",
            "- `/whoami` — 查看发送者 id",
            "- `/status` — 状态快照",
            "- `/context` — 当前会话上下文用量（上报值或明确标注的估算值）",
            "- `/compact [备注]` — 压缩当前会话上下文",
            "- `/stop` — 中断当前任务",
            "- `0` — 取消序号选择",
        ]
        .join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_project_resume() {
        assert_eq!(
            parse_slash("/p"),
            Some(BuiltinCommand::Project { query: None })
        );
        assert_eq!(
            parse_slash("/p 1"),
            Some(BuiltinCommand::Project {
                query: Some("1".into())
            })
        );
        assert_eq!(
            parse_slash("/r"),
            Some(BuiltinCommand::Resume { query: None })
        );
        assert!(parse_slash("hi").is_none());
    }

    #[test]
    fn parses_context_and_compact() {
        assert_eq!(parse_slash("/context"), Some(BuiltinCommand::Context));
        assert_eq!(parse_slash("/ctx"), Some(BuiltinCommand::Context));
        assert_eq!(
            parse_slash("/compact keep decisions"),
            Some(BuiltinCommand::Compact {
                note: Some("keep decisions".into())
            })
        );
    }

    #[test]
    fn strips_bot_suffix() {
        assert_eq!(parse_slash("/help@MyGrokBot"), Some(BuiltinCommand::Help));
        assert_eq!(
            parse_slash("/p@MyGrokBot 2"),
            Some(BuiltinCommand::Project {
                query: Some("2".into())
            })
        );
        assert_eq!(parse_slash("/START@bot"), Some(BuiltinCommand::Help));
    }

    #[test]
    fn start_is_help() {
        assert_eq!(parse_slash("/start"), Some(BuiltinCommand::Help));
        assert_eq!(parse_slash("/start payload"), Some(BuiltinCommand::Help));
    }

    #[test]
    fn parses_account_and_aliases() {
        assert_eq!(
            parse_slash("/account"),
            Some(BuiltinCommand::Account { query: None })
        );
        assert_eq!(
            parse_slash("/accounts"),
            Some(BuiltinCommand::Account { query: None })
        );
        assert_eq!(
            parse_slash("/quota"),
            Some(BuiltinCommand::Account { query: None })
        );
        assert_eq!(
            parse_slash("/switch 2"),
            Some(BuiltinCommand::Account {
                query: Some("2".into())
            })
        );
        assert_eq!(
            parse_slash("/account@MyBot 1"),
            Some(BuiltinCommand::Account {
                query: Some("1".into())
            })
        );
        assert_eq!(
            parse_slash("/accounts@MyBot work"),
            Some(BuiltinCommand::Account {
                query: Some("work".into())
            })
        );
    }

    #[test]
    fn help_mentions_account() {
        let zh = help_text("zh");
        assert!(zh.contains("/account"));
        assert!(zh.contains("额度") || zh.contains("账号"));
        let en = help_text("en");
        assert!(en.contains("/account"));
        assert!(en.contains("quota") || en.contains("account"));
    }
}
