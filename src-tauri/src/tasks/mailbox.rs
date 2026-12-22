//! Session mailbox (BOR-248, ADR 0010): sessions send each other intents,
//! notices and questions, addressed by task key and relayed by the host.
//! Nobody waits for an answer: a message becomes an inbox line the notice
//! loop delivers at the recipient's next turn boundary, and the change
//! record gets a `message` entry.
//!
//! Default recipients are the running task sessions on a dependency edge
//! with the sender's task, plus those whose effective scope overlaps the
//! sender's (parallel tasks have no edge). A sender may name tasks instead,
//! or — rarely, and strictly rate-limited — address every running session.
//! An intent that lists files is also a soft claim: visible to everyone
//! until it expires or its session ends, and it blocks nothing.

use std::collections::BTreeMap;

use chrono::{DateTime, Duration, SecondsFormat, Utc};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::agent::{check_session, AgentWrite};
use super::notice_i18n::NoticeKey;
use super::notify::{push_notice_in, NoticeLine, RunningTaskSession};
use super::pull::clip;
use super::relevance::{in_area, EffectiveScope};
use super::store::{self, TaskStore};
use super::types::*;

pub const MESSAGE_MAX_CHARS: usize = 1000;
/// Text quoted in a notice line; the rest is read with `task_inbox`.
const LINE_TEXT_CHARS: usize = 400;
/// Messages one session may send per [`RATE_WINDOW_MINUTES`].
pub const RATE_MAX: i64 = 8;
pub const RATE_WINDOW_MINUTES: i64 = 10;
/// Project-wide messages one session may send per [`BROADCAST_WINDOW_MINUTES`].
pub const BROADCAST_MAX: i64 = 1;
pub const BROADCAST_WINDOW_MINUTES: i64 = 30;
/// The same text from the same session within this window is not resent.
pub const DEDUP_WINDOW_MINUTES: i64 = 30;
pub const SOFT_CLAIM_DEFAULT_MINUTES: i64 = 30;
pub const SOFT_CLAIM_MAX_MINUTES: i64 = 120;
const INBOX_LIMIT: i64 = 50;
const MAX_FILES: usize = 50;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageKind {
    /// "I will change `addNote` in `src/store.js`".
    Intent,
    /// "I changed the file format; see my handoff".
    #[default]
    Notice,
    Question,
}

impl MessageKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Intent => "intent",
            Self::Notice => "notice",
            Self::Question => "question",
        }
    }

    fn parse(raw: &str) -> Self {
        match raw {
            "intent" => Self::Intent,
            "question" => Self::Question,
            _ => Self::Notice,
        }
    }
}

/// `task_send` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSend {
    #[serde(default)]
    pub kind: MessageKind,
    pub text: String,
    /// Task keys to address instead of the default routing.
    #[serde(default)]
    pub to: Vec<String>,
    /// Every running session of the project (rate-limited fallback).
    #[serde(default)]
    pub all: bool,
    /// Answer this message; goes to its sender only.
    #[serde(default)]
    pub reply_to: Option<i64>,
    /// Intent only: the files the soft claim covers.
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub ttl_minutes: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSoftClaim {
    /// The claiming task's key.
    pub task: String,
    pub mine: bool,
    pub files: Vec<String>,
    pub note: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSendResult {
    pub id: i64,
    /// Task keys of the sessions that will be told.
    pub recipients: Vec<String>,
    pub broadcast: bool,
    /// The same text was sent within the dedup window; nothing was resent.
    pub duplicate: bool,
    pub soft_claim: Option<AgentSoftClaim>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessage {
    pub id: i64,
    /// Sender's task key, or `session:<id>` for a session without a task.
    pub from: String,
    pub kind: MessageKind,
    pub text: String,
    pub files: Vec<String>,
    pub reply_to: Option<i64>,
    pub broadcast: bool,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInbox {
    /// Messages addressed to this session, oldest first.
    pub messages: Vec<AgentMessage>,
    /// Live soft claims of the project.
    pub soft_claims: Vec<AgentSoftClaim>,
}

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn json_list(raw: Option<String>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Two declared areas or file sets touch: some entry of one falls in the other.
fn scopes_touch(a: &EffectiveScope, b: &EffectiveScope) -> bool {
    let stem = |entry: &String| entry.trim().trim_end_matches('*').to_string();
    a.observed.iter().any(|f| b.touches_file(f))
        || b.observed.iter().any(|f| a.touches_file(f))
        || a.declared.iter().any(|e| in_area(&b.declared, &stem(e)))
        || b.declared.iter().any(|e| in_area(&a.declared, &stem(e)))
}

fn label(session_id: &str, task_key: Option<&str>) -> String {
    task_key.map(String::from).unwrap_or_else(|| {
        let short: String = session_id.chars().take(8).collect();
        format!("session:{short}")
    })
}

impl TaskStore {
    /// `task_send` at `now`.
    pub fn agent_send_at(
        &mut self,
        session_id: &str,
        input: AgentSend,
        live: &dyn SessionLiveness,
        now: DateTime<Utc>,
    ) -> Result<AgentWrite<AgentSendResult>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let text = input.text.trim().to_string();
        if text.is_empty() {
            return Err(TaskError::invalid("text is required"));
        }
        if text.chars().count() > MESSAGE_MAX_CHARS {
            return Err(TaskError::invalid(format!(
                "text is longer than {MESSAGE_MAX_CHARS} characters; put details in your handoff"
            )));
        }
        let mut files: Vec<String> = input
            .files
            .iter()
            .map(|f| f.trim().trim_start_matches("./").to_string())
            .filter(|f| !f.is_empty())
            .collect();
        files.sort();
        files.dedup();
        if files.len() > MAX_FILES {
            return Err(TaskError::invalid(format!("at most {MAX_FILES} files")));
        }
        if !files.is_empty() && input.kind != MessageKind::Intent {
            return Err(TaskError::invalid("files belong to an intent"));
        }
        let addressing = [!input.to.is_empty(), input.all, input.reply_to.is_some()];
        if addressing.iter().filter(|on| **on).count() > 1 {
            return Err(TaskError::invalid("use one of to, all or replyTo"));
        }

        let running: Vec<RunningTaskSession> = self
            .running_task_sessions()?
            .into_iter()
            .filter(|s| live.is_session_live(&s.session_id))
            .collect();
        let mine: Vec<&RunningTaskSession> =
            running.iter().filter(|s| s.session_id == me).collect();
        let from_task = mine.first().map(|s| (s.task_id.clone(), s.key.clone()));
        let conn = self.conn();

        let dedup = format!("{}\n{}", input.kind.as_str(), text);
        let since = stamp(now - Duration::minutes(DEDUP_WINDOW_MINUTES));
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM task_messages WHERE from_session = ?1 AND dedup = ?2 \
                 AND created_at > ?3 ORDER BY id DESC LIMIT 1",
                params![me, dedup, since],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
        {
            return Ok(AgentWrite {
                value: AgentSendResult {
                    id,
                    recipients: Vec::new(),
                    broadcast: input.all,
                    duplicate: true,
                    soft_claim: None,
                },
                changed: Vec::new(),
                finished: Vec::new(),
            });
        }
        let sent_since = |minutes: i64, broadcast_only: bool| -> Result<i64, TaskError> {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM task_messages WHERE from_session = ?1 AND created_at > ?2 \
                 AND (?3 = 0 OR broadcast = 1)",
                params![
                    me,
                    stamp(now - Duration::minutes(minutes)),
                    i64::from(broadcast_only)
                ],
                |r| r.get(0),
            )?)
        };
        if sent_since(RATE_WINDOW_MINUTES, false)? >= RATE_MAX {
            return Err(TaskError::retry_later(format!(
                "rate limited: at most {RATE_MAX} messages per {RATE_WINDOW_MINUTES} minutes; \
                 batch what you have to say"
            )));
        }
        if input.all && sent_since(BROADCAST_WINDOW_MINUTES, true)? >= BROADCAST_MAX {
            return Err(TaskError::retry_later(format!(
                "rate limited: at most {BROADCAST_MAX} project-wide message per \
                 {BROADCAST_WINDOW_MINUTES} minutes; address tasks with to instead"
            )));
        }

        // Recipient session → its task key (one line per session).
        let mut recipients: BTreeMap<String, (String, String)> = BTreeMap::new();
        let mut add = |s: &RunningTaskSession| {
            if s.session_id != me {
                recipients
                    .entry(s.session_id.clone())
                    .or_insert_with(|| (s.task_id.clone(), s.key.clone()));
            }
        };
        if let Some(reply_to) = input.reply_to {
            let original: Option<(String, Option<String>)> = conn
                .query_row(
                    "SELECT m.from_session, m.from_task_id FROM task_messages m \
                     JOIN task_message_recipients r ON r.message_id = m.id \
                     WHERE m.id = ?1 AND r.session_id = ?2",
                    params![reply_to, me],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((sender, _)) = original else {
                return Err(TaskError::NotFound {
                    id: format!("message {reply_to}"),
                });
            };
            match running.iter().find(|s| s.session_id == sender) {
                Some(s) => add(s),
                None => {
                    return Err(TaskError::invalid(format!(
                        "the sender of message {reply_to} no longer runs a task; nobody to reply to"
                    )))
                }
            }
        } else if input.all {
            running.iter().for_each(&mut add);
        } else if !input.to.is_empty() {
            for raw in &input.to {
                let id = store::resolve_ref(conn, raw)?;
                match running.iter().find(|s| s.task_id == id) {
                    Some(s) => add(s),
                    None => {
                        return Err(TaskError::invalid(format!(
                            "{} has no running task session to tell",
                            store::task_key(conn, &id)?
                        )))
                    }
                }
            }
        } else {
            if mine.is_empty() {
                return Err(TaskError::invalid(
                    "this session runs no task, so nobody shares an edge or scope with it; \
                     name tasks in to",
                ));
            }
            for other in &running {
                let edge = mine.iter().any(|s| {
                    s.blockers.contains(&other.task_id) || other.blockers.contains(&s.task_id)
                });
                let overlap = mine.iter().any(|s| {
                    let mut scope = s.scope.clone();
                    scope.observed.extend(files.iter().cloned());
                    scopes_touch(&scope, &other.scope)
                });
                if edge || overlap {
                    add(other);
                }
            }
        }

        let at = stamp(now);
        let expires_at = (input.kind == MessageKind::Intent && !files.is_empty()).then(|| {
            let ttl = input
                .ttl_minutes
                .unwrap_or(SOFT_CLAIM_DEFAULT_MINUTES)
                .clamp(1, SOFT_CLAIM_MAX_MINUTES);
            stamp(now + Duration::minutes(ttl))
        });
        let from_label = label(&me, from_task.as_ref().map(|(_, k)| k.as_str()));
        let files_json = serde_json::to_string(&files).map_err(TaskError::storage)?;

        let tx = self.write_tx()?;
        tx.execute(
            "INSERT INTO task_messages (from_session, from_task_id, kind, body, files, reply_to, \
             broadcast, dedup, expires_at, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                me,
                from_task.as_ref().map(|(id, _)| id),
                input.kind.as_str(),
                text,
                files_json,
                input.reply_to,
                i64::from(input.all),
                dedup,
                expires_at,
                at
            ],
        )?;
        let id = tx.last_insert_rowid();
        let line = message_line(id, &from_label, input.kind, &text, &files, input.reply_to);
        for (session, (task_id, _)) in &recipients {
            tx.execute(
                "INSERT INTO task_message_recipients (message_id, session_id, task_id) \
                 VALUES (?1, ?2, ?3)",
                params![id, session, task_id],
            )?;
            push_notice_in(&tx, session, Some(task_id), &line, &format!("msg:{id}"))?;
        }
        let mut keys: Vec<String> = recipients.values().map(|(_, key)| key.clone()).collect();
        keys.sort_by_key(|key| {
            key.trim_start_matches("T-")
                .parse::<i64>()
                .unwrap_or(i64::MAX)
        });
        let payload = json!({
            "id": id,
            "kind": input.kind.as_str(),
            "from": from_label,
            "to": keys,
            "broadcast": input.all,
            "replyTo": input.reply_to,
            "text": clip(&text, 300),
            "files": files,
            "expiresAt": expires_at,
        });
        store::append_ledger(
            &tx,
            from_task.as_ref().map(|(id, _)| id.as_str()),
            "message",
            &store::actor_json(&Actor::Session {
                session_id: me.clone(),
            })?,
            &payload.to_string(),
            &at,
        )?;
        tx.commit()?;

        Ok(AgentWrite {
            value: AgentSendResult {
                id,
                recipients: keys,
                broadcast: input.all,
                duplicate: false,
                soft_claim: expires_at.map(|expires_at| AgentSoftClaim {
                    task: from_label,
                    mine: true,
                    files,
                    note: text,
                    expires_at,
                }),
            },
            changed: Vec::new(),
            finished: Vec::new(),
        })
    }

    /// `task_inbox` at `now`: messages to this session after `after`, and the
    /// project's live soft claims.
    pub fn agent_inbox_at(
        &self,
        session_id: &str,
        after: Option<i64>,
        live: &dyn SessionLiveness,
        now: DateTime<Utc>,
    ) -> Result<AgentInbox, TaskError> {
        let me = check_session(session_id)?;
        let conn = self.conn();
        let keys = super::agent::key_index(conn)?;
        let key_of = |task: &Option<String>| task.as_ref().and_then(|id| keys.get(id).cloned());
        let mut stmt = conn.prepare(
            "SELECT * FROM (SELECT m.id, m.from_session, m.from_task_id, m.kind, m.body, m.files, \
             m.reply_to, m.broadcast, m.created_at FROM task_messages m \
             JOIN task_message_recipients r ON r.message_id = m.id \
             WHERE r.session_id = ?1 AND m.id > ?2 ORDER BY m.id DESC LIMIT ?3) ORDER BY id",
        )?;
        let messages = stmt
            .query_map(params![me, after.unwrap_or(0), INBOX_LIMIT], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<i64>>(6)?,
                    r.get::<_, i64>(7)?,
                    r.get::<_, String>(8)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .map(
                |(id, from, task, kind, text, files, reply_to, broadcast, at)| AgentMessage {
                    id,
                    from: label(&from, key_of(&task).as_deref()),
                    kind: MessageKind::parse(&kind),
                    text,
                    files: json_list(files),
                    reply_to,
                    broadcast: broadcast != 0,
                    at,
                },
            )
            .collect();

        let soft_claims = soft_claims_in(conn, &keys, me, None, live, now)?;
        Ok(AgentInbox {
            messages,
            soft_claims,
        })
    }
}

impl TaskStore {
    /// One task's live soft claims, for the task detail.
    pub fn soft_claims(
        &self,
        task_id: &str,
        live: &dyn SessionLiveness,
        now: DateTime<Utc>,
    ) -> Result<Vec<AgentSoftClaim>, TaskError> {
        let conn = self.conn();
        let keys = super::agent::key_index(conn)?;
        soft_claims_in(conn, &keys, "", Some(task_id), live, now)
    }
}

/// Live soft claims, oldest first: unexpired intents whose session still
/// holds its task's claim and runs. `task_id` narrows them to one task's.
pub(super) fn soft_claims_in(
    conn: &rusqlite::Connection,
    keys: &std::collections::HashMap<String, String>,
    me: &str,
    task_id: Option<&str>,
    live: &dyn SessionLiveness,
    now: DateTime<Utc>,
) -> Result<Vec<AgentSoftClaim>, TaskError> {
    let mut stmt = conn.prepare(
        "SELECT m.from_session, m.from_task_id, m.files, m.body, m.expires_at \
         FROM task_messages m JOIN tasks t ON t.id = m.from_task_id \
         WHERE m.expires_at > ?1 AND t.claim_session_id = m.from_session \
         AND t.status NOT IN ('done', 'canceled') AND (?2 IS NULL OR t.id = ?2) \
         ORDER BY m.id",
    )?;
    let rows = stmt
        .query_map(params![stamp(now), task_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .filter(|(session, ..)| live.is_session_live(session))
        .map(|(session, task, files, note, expires_at)| AgentSoftClaim {
            task: label(
                &session,
                task.as_ref()
                    .and_then(|id| keys.get(id))
                    .map(String::as_str),
            ),
            mine: session == me,
            files: json_list(files),
            note,
            expires_at,
        })
        .collect())
}

fn message_line(
    id: i64,
    from: &str,
    kind: MessageKind,
    text: &str,
    files: &[String],
    reply_to: Option<i64>,
) -> NoticeLine {
    let id = id.to_string();
    let text = clip(text, LINE_TEXT_CHARS);
    let files = if files.is_empty() {
        "—".to_string()
    } else {
        files.join(", ")
    };
    let key = match (reply_to, kind) {
        (Some(_), _) => NoticeKey::MailReply,
        (None, MessageKind::Intent) => NoticeKey::MailIntent,
        (None, MessageKind::Notice) => NoticeKey::MailNotice,
        (None, MessageKind::Question) => NoticeKey::MailQuestion,
    };
    NoticeLine::new(
        key,
        &[
            ("from", from),
            ("text", &text),
            ("id", &id),
            ("files", &files),
        ],
    )
}
