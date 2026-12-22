//! Host notices for running task sessions (BOR-245, ADR 0010).
//!
//! A notice is one host-written turn that tells a session what changed
//! underneath it. Its lines come from two sources: change-record entries
//! after the session's cursor that [`relevance`] says invalidate its work,
//! and the session's inbox (scope growth / overlap, spec revisions, and
//! later land-queue, mailbox and dry-merge notices). Delivery advances the
//! cursor and marks the inbox rows delivered; the host only delivers to an
//! idle session, so a notice never lands mid-tool.

use std::collections::BTreeSet;

use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::notice_i18n::{self, NoticeKey};
use super::relevance::{self, EffectiveScope, Recipient, Trigger};
use super::store::{self, TaskStore};
use super::types::{LedgerEntry, TaskError};

/// Change-record entries read per pass and session.
pub const NOTICE_SCAN_LIMIT: i64 = 200;
/// Change lines shown before the "…and N more" line.
pub const NOTICE_MAX_LINES: usize = 8;
/// Upper bound of one notice turn.
pub const NOTICE_MAX_CHARS: usize = 2400;
/// Files named in one line before it is cut.
const MAX_FILES_IN_LINE: usize = 5;

/// A task whose claimant is the session recorded on its worktree and that
/// is not finished: the sessions notices go to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningTaskSession {
    pub task_id: String,
    pub key: String,
    pub session_id: String,
    pub worktree_path: String,
    pub base_commit: Option<String>,
    pub cursor: Option<i64>,
    pub blockers: Vec<String>,
    pub scope: EffectiveScope,
    pub scope_noticed: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoticeLine {
    pub key: NoticeKey,
    pub args: Vec<(String, String)>,
}

impl NoticeLine {
    pub fn new(key: NoticeKey, args: &[(&str, &str)]) -> Self {
        Self {
            key,
            args: args
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        }
    }
}

/// What one delivery would carry, and what it acknowledges.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PendingNotice {
    pub lines: Vec<NoticeLine>,
    pub inbox_ids: Vec<i64>,
    /// Highest change-record sequence read; the cursor moves here.
    pub scanned_to: i64,
}

/// Files a refresh found, for the caller's log.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ScopeRefresh {
    /// Newly seen files outside the declared area (the session was told).
    pub outside: Vec<String>,
    /// Sessions told that this one started changing files in their scope.
    pub notified_sessions: Vec<String>,
}

fn json_list(raw: Option<String>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn to_json(list: &[String]) -> Result<String, TaskError> {
    serde_json::to_string(list).map_err(TaskError::storage)
}

fn files_arg(files: &[String]) -> String {
    let mut shown: Vec<&str> = files
        .iter()
        .take(MAX_FILES_IN_LINE)
        .map(String::as_str)
        .collect();
    if files.len() > MAX_FILES_IN_LINE {
        shown.push("…");
    }
    shown.join(", ")
}

/// Renders a notice; `None` when there is nothing to say.
pub fn compose(lang: &str, task_key: &str, lines: &[NoticeLine]) -> Option<String> {
    if lines.is_empty() {
        return None;
    }
    let key_arg = [("key".to_string(), task_key.to_string())];
    let mut out = vec![notice_i18n::render(lang, NoticeKey::Header, &key_arg)];
    for line in lines.iter().take(NOTICE_MAX_LINES) {
        out.push(format!(
            "- {}",
            notice_i18n::render(lang, line.key, &line.args)
        ));
    }
    if lines.len() > NOTICE_MAX_LINES {
        let count = (lines.len() - NOTICE_MAX_LINES).to_string();
        out.push(format!(
            "- {}",
            notice_i18n::render(lang, NoticeKey::More, &[("count".into(), count)])
        ));
    }
    out.push(notice_i18n::render(lang, NoticeKey::Footer, &key_arg));
    let mut text = out.join("\n");
    if text.chars().count() > NOTICE_MAX_CHARS {
        text = text.chars().take(NOTICE_MAX_CHARS - 1).collect::<String>() + "…";
    }
    Some(text)
}

fn key_of(conn: &rusqlite::Connection, id: &str) -> Result<String, TaskError> {
    Ok(conn
        .query_row("SELECT seq FROM tasks WHERE id = ?1", params![id], |r| {
            r.get::<_, i64>(0)
        })
        .optional()?
        .map_or_else(|| id.to_string(), |seq| format!("T-{seq}")))
}

fn trigger_line(
    conn: &rusqlite::Connection,
    me: &RunningTaskSession,
    entry: &LedgerEntry,
    trigger: Trigger,
) -> Result<NoticeLine, TaskError> {
    let key = me.key.as_str();
    Ok(match trigger {
        Trigger::TaskEdited { fields } => NoticeLine::new(
            NoticeKey::TaskEdited,
            &[("key", key), ("fields", &fields.join(", "))],
        ),
        Trigger::TaskCanceled => NoticeLine::new(NoticeKey::TaskCanceled, &[("key", key)]),
        Trigger::TaskDeleted => NoticeLine::new(NoticeKey::TaskDeleted, &[("key", key)]),
        Trigger::TaskSplit => NoticeLine::new(NoticeKey::TaskSplit, &[("key", key)]),
        Trigger::TaskReleased => NoticeLine::new(NoticeKey::TaskReleased, &[("key", key)]),
        Trigger::BlockersChanged { blocker_id: None } => {
            NoticeLine::new(NoticeKey::BlockersChanged, &[("key", key)])
        }
        Trigger::BlockersChanged {
            blocker_id: Some(id),
        } => NoticeLine::new(NoticeKey::BlockerMoved, &[("blocker", &key_of(conn, &id)?)]),
        Trigger::ContractChanged { blocker_id } => {
            let contract = entry
                .payload
                .get("contract")
                .and_then(Value::as_str)
                .unwrap_or("—");
            NoticeLine::new(
                NoticeKey::ContractChanged,
                &[
                    ("blocker", &key_of(conn, &blocker_id)?),
                    ("contract", contract),
                ],
            )
        }
        Trigger::FixOpened { blocker_id } => {
            let text = |name: &str| {
                entry
                    .payload
                    .get(name)
                    .and_then(Value::as_str)
                    .unwrap_or("—")
                    .to_string()
            };
            NoticeLine::new(
                NoticeKey::FixOpened,
                &[
                    ("fix", &text("fix")),
                    ("blocker", &key_of(conn, &blocker_id)?),
                    ("title", &text("title")),
                ],
            )
        }
        Trigger::LandOverlap { task_id, files } => NoticeLine::new(
            NoticeKey::LandOverlap,
            &[
                ("task", &key_of(conn, &task_id)?),
                ("files", &files_arg(&files)),
            ],
        ),
    })
}

impl TaskStore {
    /// Every unfinished task executed by the session on its worktree.
    pub fn running_task_sessions(&self) -> Result<Vec<RunningTaskSession>, TaskError> {
        self.task_sessions_where(
            "t.claim_session_id = w.session_id AND t.status NOT IN ('done', 'canceled')",
            &[],
        )
    }

    /// `task_id`'s worktree session if it is `session_id`, whatever the status.
    fn task_session_of(
        &self,
        task_id: &str,
        session_id: &str,
    ) -> Result<Option<RunningTaskSession>, TaskError> {
        Ok(self
            .task_sessions_where("t.id = ?1 AND w.session_id = ?2", &[&task_id, &session_id])?
            .into_iter()
            .next())
    }

    /// Catch-up point (BOR-244): the notice owed to `session_id` on
    /// `task_ref` right now, rendered for `lang`, with its cursor advanced and
    /// inbox delivered. `None` when nothing relevant happened.
    pub fn catch_up(
        &mut self,
        session_id: &str,
        task_ref: &str,
        lang: &str,
    ) -> Result<Option<String>, TaskError> {
        let id = store::resolve_ref(self.conn(), task_ref)?;
        let Some(session) = self.task_session_of(&id, session_id)? else {
            return Ok(None);
        };
        let notice = self.pending_notice(&session)?;
        let text = compose(lang, &session.key, &notice.lines);
        self.ack_notice(&session, &notice)?;
        Ok(text)
    }

    /// [`Self::catch_up`] for every running task of `session_id` (turn start).
    pub fn catch_up_session(
        &mut self,
        session_id: &str,
        lang: &str,
    ) -> Result<Option<String>, TaskError> {
        let mine: Vec<RunningTaskSession> = self
            .running_task_sessions()?
            .into_iter()
            .filter(|s| s.session_id == session_id)
            .collect();
        let mut parts = Vec::new();
        for session in mine {
            let notice = self.pending_notice(&session)?;
            if let Some(text) = compose(lang, &session.key, &notice.lines) {
                parts.push(text);
            }
            self.ack_notice(&session, &notice)?;
        }
        Ok((!parts.is_empty()).then(|| parts.join("\n\n")))
    }

    fn task_sessions_where(
        &self,
        clause: &str,
        args: &[&dyn rusqlite::ToSql],
    ) -> Result<Vec<RunningTaskSession>, TaskError> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!(
            "SELECT t.id, t.seq, w.session_id, w.worktree_path, w.base_commit, w.cursor, \
             w.declared_area, w.observed_files, w.spec_reads, w.scope_noticed \
             FROM tasks t JOIN task_worktrees w ON w.task_id = t.id \
             WHERE {clause} ORDER BY t.seq"
        ))?;
        let rows = stmt
            .query_map(args, |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<i64>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut blockers_stmt =
            conn.prepare("SELECT blocker_id FROM task_blockers WHERE task_id = ?1")?;
        rows.into_iter()
            .map(
                |(task_id, seq, session_id, path, base, cursor, area, seen, reads, noticed)| {
                    let blockers = blockers_stmt
                        .query_map(params![task_id], |r| r.get::<_, String>(0))?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(RunningTaskSession {
                        key: format!("T-{seq}"),
                        task_id,
                        session_id,
                        worktree_path: path,
                        base_commit: base,
                        cursor,
                        blockers,
                        scope: EffectiveScope {
                            declared: json_list(area),
                            observed: json_list(seen),
                            spec_reads: json_list(reads),
                        },
                        scope_noticed: json_list(noticed),
                    })
                },
            )
            .collect()
    }

    /// Queues one inbox line for `session_id`; `false` when `dedup` was
    /// already queued for that session (delivered or not).
    pub fn push_notice(
        &mut self,
        session_id: &str,
        task_id: Option<&str>,
        line: &NoticeLine,
        dedup: &str,
    ) -> Result<bool, TaskError> {
        let tx = self.write_tx()?;
        let inserted = push_notice_in(&tx, session_id, task_id, line, dedup)?;
        tx.commit()?;
        Ok(inserted)
    }

    /// Lines owed to `session` right now. Also queues a pending spec
    /// revision once per revision, so it is delivered exactly once.
    pub fn pending_notice(
        &mut self,
        session: &RunningTaskSession,
    ) -> Result<PendingNotice, TaskError> {
        if let Some(spec) = self.pending_spec_notice(&session.session_id)? {
            let sections = if spec.changed_sections.is_empty() {
                "—".to_string()
            } else {
                spec.changed_sections.join(", ")
            };
            let line = NoticeLine::new(
                NoticeKey::SpecChanged,
                &[
                    ("revision", &spec.revision.to_string()),
                    ("sections", &sections),
                ],
            );
            self.push_notice(
                &session.session_id,
                Some(&session.task_id),
                &line,
                &format!("spec:{}", spec.revision),
            )?;
        }

        let conn = self.conn();
        let cursor = match session.cursor {
            Some(c) => c,
            None => self.ledger_head()?,
        };
        let entries = self.ledger_after(cursor, NOTICE_SCAN_LIMIT)?;
        let scanned_to = entries.last().map_or(cursor, |e| e.seq);
        let recipient = Recipient {
            session_id: &session.session_id,
            task_id: &session.task_id,
            blockers: &session.blockers,
            scope: &session.scope,
        };
        let mut lines = Vec::new();
        for entry in &entries {
            if let Some(trigger) = relevance::relevance(entry, &recipient) {
                let line = trigger_line(conn, session, entry, trigger)?;
                if !lines.contains(&line) {
                    lines.push(line);
                }
            }
        }

        let mut stmt = conn.prepare(
            "SELECT id, kind, payload FROM task_inbox \
             WHERE session_id = ?1 AND delivered_at IS NULL ORDER BY id",
        )?;
        let inbox = stmt
            .query_map(params![session.session_id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut inbox_ids = Vec::new();
        for (id, kind, payload) in inbox {
            inbox_ids.push(id);
            let Some(key) = NoticeKey::parse(&kind) else {
                continue;
            };
            let args: Vec<(String, String)> = serde_json::from_str::<Value>(&payload)
                .ok()
                .and_then(|v| serde_json::from_value(v.get("args")?.clone()).ok())
                .unwrap_or_default();
            let line = NoticeLine { key, args };
            if !lines.contains(&line) {
                lines.push(line);
            }
        }
        Ok(PendingNotice {
            lines,
            inbox_ids,
            scanned_to,
        })
    }

    /// The notice reached the session (or there was nothing to say): move
    /// its cursor and mark the inbox rows delivered.
    pub fn ack_notice(
        &mut self,
        session: &RunningTaskSession,
        notice: &PendingNotice,
    ) -> Result<(), TaskError> {
        let now = store::now();
        let tx = self.write_tx()?;
        tx.execute(
            "UPDATE task_worktrees SET cursor = MAX(COALESCE(cursor, 0), ?1) \
             WHERE task_id = ?2 AND session_id = ?3",
            params![notice.scanned_to, session.task_id, session.session_id],
        )?;
        for id in &notice.inbox_ids {
            tx.execute(
                "UPDATE task_inbox SET delivered_at = ?1 WHERE id = ?2 AND delivered_at IS NULL",
                params![now, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Replaces the declared area of the task's worktree.
    #[cfg_attr(not(test), allow(dead_code))] // agents go through `agent_scope`
    pub fn set_declared_area(&mut self, task_id: &str, area: &[String]) -> Result<(), TaskError> {
        let tx = self.write_tx()?;
        tx.execute(
            "UPDATE task_worktrees SET declared_area = ?1 WHERE task_id = ?2",
            params![to_json(area)?, task_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Remembers that the session read a spec section.
    pub fn note_spec_read(&mut self, task_id: &str, section: &str) -> Result<(), TaskError> {
        let tx = self.write_tx()?;
        let raw: Option<Option<String>> = tx
            .query_row(
                "SELECT spec_reads FROM task_worktrees WHERE task_id = ?1",
                params![task_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(raw) = raw else {
            return Ok(());
        };
        let mut reads = json_list(raw);
        if !reads.iter().any(|s| s == section) {
            reads.push(section.to_string());
            tx.execute(
                "UPDATE task_worktrees SET spec_reads = ?1 WHERE task_id = ?2",
                params![to_json(&reads)?, task_id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Records the files the session's worktree changed (turn boundary).
    /// Newly seen files outside a declared area prompt the session itself;
    /// newly seen files inside another running session's scope tell that
    /// session.
    pub fn refresh_scope(
        &mut self,
        session: &RunningTaskSession,
        files: &[String],
    ) -> Result<ScopeRefresh, TaskError> {
        let previous: BTreeSet<&String> = session.scope.observed.iter().collect();
        let fresh: Vec<String> = files
            .iter()
            .filter(|f| !previous.contains(f))
            .cloned()
            .collect();
        let others = self.running_task_sessions()?;
        let mut out = ScopeRefresh::default();
        let tx = self.write_tx()?;
        tx.execute(
            "UPDATE task_worktrees SET observed_files = ?1 WHERE task_id = ?2 AND session_id = ?3",
            params![to_json(files)?, session.task_id, session.session_id],
        )?;
        if !session.scope.declared.is_empty() {
            let outside: Vec<String> = files
                .iter()
                .filter(|f| !relevance::in_area(&session.scope.declared, f))
                .filter(|f| !session.scope_noticed.contains(f))
                .cloned()
                .collect();
            if !outside.is_empty() {
                let mut noticed = session.scope_noticed.clone();
                noticed.extend(outside.iter().cloned());
                tx.execute(
                    "UPDATE task_worktrees SET scope_noticed = ?1 WHERE task_id = ?2",
                    params![to_json(&noticed)?, session.task_id],
                )?;
                let line =
                    NoticeLine::new(NoticeKey::ScopeGrowth, &[("files", &files_arg(&outside))]);
                push_notice_in(
                    &tx,
                    &session.session_id,
                    Some(&session.task_id),
                    &line,
                    &format!("growth:{}", outside.join("\n")),
                )?;
                out.outside = outside;
            }
        }
        for other in others.iter().filter(|o| o.session_id != session.session_id) {
            let hit: Vec<String> = other.scope.overlap(&fresh).into_iter().cloned().collect();
            if hit.is_empty() {
                continue;
            }
            let line = NoticeLine::new(
                NoticeKey::ScopeOverlap,
                &[("task", &session.key), ("files", &files_arg(&hit))],
            );
            let dedup = format!("overlap:{}:{}", session.task_id, hit.join("\n"));
            if push_notice_in(&tx, &other.session_id, Some(&other.task_id), &line, &dedup)? {
                out.notified_sessions.push(other.session_id.clone());
            }
        }
        tx.commit()?;
        Ok(out)
    }
}

pub(super) fn push_notice_in(
    tx: &rusqlite::Transaction<'_>,
    session_id: &str,
    task_id: Option<&str>,
    line: &NoticeLine,
    dedup: &str,
) -> Result<bool, TaskError> {
    let payload = json!({ "args": line.args }).to_string();
    let n = tx.execute(
        "INSERT OR IGNORE INTO task_inbox \
         (session_id, task_id, kind, dedup, payload, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            session_id,
            task_id,
            line.key.as_str(),
            dedup,
            payload,
            store::now()
        ],
    )?;
    Ok(n > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tasks::store::{ClaimRequest, NewTaskWorktree, StartPoint};
    use crate::tasks::types::{Actor, NewTask, TaskPatch, TaskStatus};

    fn session(id: &str) -> Actor {
        Actor::Session {
            session_id: id.into(),
        }
    }

    fn task(store: &mut TaskStore, title: &str) -> String {
        store
            .create(
                &Actor::User,
                NewTask {
                    title: title.into(),
                    ..Default::default()
                },
            )
            .unwrap()
            .id
    }

    fn start(store: &mut TaskStore, id: &str, sid: &str) {
        let head = store.ledger_head().unwrap();
        let wt = NewTaskWorktree {
            worktree_path: format!("/tmp/wt-{sid}"),
            branch: format!("b-{sid}"),
            base_branch: "main".into(),
            owned: true,
            start: Some(StartPoint {
                seq: head,
                base_commit: "abc".into(),
            }),
        };
        store
            .claim_with(
                ClaimRequest {
                    claimant: sid,
                    actor: &session(sid),
                    preclaim_by: None,
                    worktree: Some(&wt),
                },
                id,
                &|_: &str| true,
            )
            .unwrap();
    }

    fn edit(store: &mut TaskStore, actor: &Actor, id: &str, patch: TaskPatch) {
        let version = store.get(id).unwrap().version;
        store.update(actor, id, version, patch).unwrap();
    }

    fn running(store: &TaskStore, sid: &str) -> RunningTaskSession {
        store
            .running_task_sessions()
            .unwrap()
            .into_iter()
            .find(|s| s.session_id == sid)
            .unwrap()
    }

    #[test]
    fn an_edit_by_someone_else_is_pushed_once_and_my_own_edits_are_not() {
        let mut store = TaskStore::open_in_memory().unwrap();
        let id = task(&mut store, "Login");
        start(&mut store, &id, "s1");

        let me = running(&store, "s1");
        let quiet = store.pending_notice(&me).unwrap();
        assert!(quiet.lines.is_empty(), "{quiet:?}");
        store.ack_notice(&me, &quiet).unwrap();

        edit(
            &mut store,
            &session("s1"),
            &id,
            TaskPatch {
                status: Some(TaskStatus::InProgress),
                ..Default::default()
            },
        );
        let me = running(&store, "s1");
        assert!(store.pending_notice(&me).unwrap().lines.is_empty());

        edit(
            &mut store,
            &Actor::User,
            &id,
            TaskPatch {
                title: Some("Login v2".into()),
                ..Default::default()
            },
        );
        let me = running(&store, "s1");
        let notice = store.pending_notice(&me).unwrap();
        assert_eq!(notice.lines.len(), 1, "{notice:?}");
        assert_eq!(notice.lines[0].key, NoticeKey::TaskEdited);
        let text = compose("en", &me.key, &notice.lines).unwrap();
        assert!(
            text.starts_with("[Task update] T-1\n- T-1 was edited (title)."),
            "{text}"
        );
        store.ack_notice(&me, &notice).unwrap();

        let me = running(&store, "s1");
        assert!(store.pending_notice(&me).unwrap().lines.is_empty());
        assert_eq!(me.cursor, Some(notice.scanned_to));
    }

    #[test]
    fn scope_growth_prompts_the_session_and_overlap_tells_the_other() {
        let mut store = TaskStore::open_in_memory().unwrap();
        let a = task(&mut store, "A");
        let b = task(&mut store, "B");
        start(&mut store, &a, "sa");
        start(&mut store, &b, "sb");
        store.set_declared_area(&a, &["src/auth/".into()]).unwrap();
        store
            .set_declared_area(&b, &["src/billing/".into()])
            .unwrap();

        let sa = running(&store, "sa");
        let refresh = store
            .refresh_scope(&sa, &["src/auth/x.rs".into(), "src/billing/pay.rs".into()])
            .unwrap();
        assert_eq!(refresh.outside, vec!["src/billing/pay.rs".to_string()]);
        assert_eq!(refresh.notified_sessions, vec!["sb".to_string()]);

        let sa = running(&store, "sa");
        let mine = store.pending_notice(&sa).unwrap();
        assert_eq!(mine.lines.len(), 1);
        assert_eq!(mine.lines[0].key, NoticeKey::ScopeGrowth);
        store.ack_notice(&sa, &mine).unwrap();

        let sb = running(&store, "sb");
        let theirs = store.pending_notice(&sb).unwrap();
        assert_eq!(theirs.lines[0].key, NoticeKey::ScopeOverlap);
        assert!(compose("en", &sb.key, &theirs.lines)
            .unwrap()
            .contains("T-1 started changing files in your scope: src/billing/pay.rs."));

        let again = store
            .refresh_scope(
                &running(&store, "sa"),
                &["src/auth/x.rs".into(), "src/billing/pay.rs".into()],
            )
            .unwrap();
        assert_eq!(
            again,
            ScopeRefresh::default(),
            "same files say nothing twice"
        );
        let sa = running(&store, "sa");
        assert!(store.pending_notice(&sa).unwrap().lines.is_empty());

        store.note_spec_read(&a, "auth").unwrap();
        store.note_spec_read(&a, "auth").unwrap();
        assert_eq!(
            running(&store, "sa").scope.spec_reads,
            vec!["auth".to_string()]
        );
    }

    #[test]
    fn a_spec_revision_is_queued_once_per_session() {
        let mut store = TaskStore::open_in_memory().unwrap();
        let a = task(&mut store, "A");
        start(&mut store, &a, "sa");
        store
            .record_spec_change(&Actor::User, "# Auth {#auth}\nv1\n", None)
            .unwrap();
        let sa = running(&store, "sa");
        let notice = store.pending_notice(&sa).unwrap();
        assert_eq!(notice.lines.len(), 1, "{notice:?}");
        assert_eq!(notice.lines[0].key, NoticeKey::SpecChanged);
        store.ack_notice(&sa, &notice).unwrap();
        let sa = running(&store, "sa");
        assert!(store.pending_notice(&sa).unwrap().lines.is_empty());
    }

    #[test]
    fn compose_caps_lines_and_says_nothing_when_empty() {
        assert_eq!(compose("en", "T-1", &[]), None);
        let lines: Vec<NoticeLine> = (0..12)
            .map(|i| NoticeLine::new(NoticeKey::BlockerMoved, &[("blocker", &format!("T-{i}"))]))
            .collect();
        let text = compose("zh", "T-1", &lines).unwrap();
        assert!(text.starts_with("[任务更新] T-1"), "{text}");
        assert!(text.contains("另有 4 条"), "{text}");
        assert!(text.chars().count() <= NOTICE_MAX_CHARS);
    }
}
