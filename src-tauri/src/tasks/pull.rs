//! Delta opening context and pull tools (BOR-243, ADR 0010).
//!
//! A task session's opening prompt carries only what the task needs at its
//! snapshot N: the spec sections it cites, what its blockers handed off (and
//! the contract on each edge), and the lands before N that touch its declared
//! area. Each piece is clipped and the whole block is capped; everything else
//! is pulled on demand through `task_spec`, `task_handoff_read` and
//! `task_changes`.

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::agent::{actor_label, check_session, key_index};
use super::notify::RunningTaskSession;
use super::relevance::{self, Recipient};
use super::spec::spec_sections_in;
use super::store::{self, TaskStore};
use super::types::{HandoffNote, LandState, LedgerEntry, TaskError, TaskStatus};

/// One cited spec section's body in the opening prompt.
pub const OPENING_SPEC_SECTION_CHARS: usize = 1500;
/// One blocker's handoff in the opening prompt.
pub const OPENING_HANDOFF_CHARS: usize = 1200;
/// Earlier lands listed in the opening prompt.
pub const OPENING_LANDS_MAX: usize = 5;
/// The whole context block (the pull hint after it is not counted).
pub const OPENING_CONTEXT_MAX_CHARS: usize = 6000;
/// Files named per land line.
const LAND_FILES_SHOWN: usize = 5;
/// Landed entries looked at when matching the declared area.
const LAND_SCAN: i64 = 200;

/// `task_changes` page size: default and upper bound.
pub const CHANGES_DEFAULT_LIMIT: i64 = 50;
pub const CHANGES_MAX_LIMIT: i64 = 200;
/// Entries one `task_changes` call reads at most before it reports where it
/// stopped, so a filtered read stays bounded.
const CHANGES_SCAN_MAX: i64 = 2000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpeningSpec {
    pub id: String,
    /// `None`: cited but not in the recorded spec.
    pub body: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpeningBlocker {
    pub key: String,
    pub title: String,
    pub status: TaskStatus,
    pub contract: Option<String>,
    pub handoff: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpeningLand {
    pub key: String,
    pub files: Vec<String>,
}

/// What a task session needs up front, read at its snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OpeningContext {
    /// Sequence N the session was cut from; `None` without a snapshot start.
    pub snapshot: Option<i64>,
    pub spec_revision: i64,
    pub spec: Vec<OpeningSpec>,
    pub blockers: Vec<OpeningBlocker>,
    pub lands: Vec<OpeningLand>,
}

pub(super) fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max.saturating_sub(1)).collect::<String>() + "…"
}

fn files_line(files: &[String]) -> String {
    let mut shown: Vec<&str> = files
        .iter()
        .take(LAND_FILES_SHOWN)
        .map(String::as_str)
        .collect();
    if files.len() > LAND_FILES_SHOWN {
        shown.push("…");
    }
    shown.join(", ")
}

/// A handoff note as `field: value` lines; field names are protocol words.
fn handoff_text(note: &HandoffNote) -> Option<String> {
    let mut lines = Vec::new();
    for (field, value) in [
        ("interfaces", note.interfaces.as_str()),
        ("decisions", note.decisions.as_str()),
        ("followUps", note.follow_ups.as_str()),
        ("summary", note.summary.as_str()),
    ] {
        if !value.trim().is_empty() {
            lines.push(format!("{field}: {}", value.trim()));
        }
    }
    if !note.touched_files.is_empty() {
        lines.push(format!("files: {}", files_line(&note.touched_files)));
    }
    (!lines.is_empty()).then(|| clip(&lines.join("\n"), OPENING_HANDOFF_CHARS))
}

fn json_list(raw: Option<String>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// `task_changes` query.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChangesQuery {
    /// Entries after this sequence number; defaults to the earliest snapshot
    /// of the session's running tasks, else 0.
    #[serde(default)]
    pub after: Option<i64>,
    /// Only entries that concern the session's running tasks. Defaults to
    /// true when it has one.
    #[serde(default)]
    pub relevant: Option<bool>,
    #[serde(default)]
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChange {
    pub seq: i64,
    pub kind: String,
    /// Key of the task the entry is about, when it has one.
    pub task: Option<String>,
    /// `user`, `me` or `session:<id>`.
    pub actor: String,
    pub at: String,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChanges {
    /// Newest sequence number in the record.
    pub head: i64,
    /// Last sequence number read; pass it as `after` to continue.
    pub scanned_to: i64,
    pub relevant: bool,
    pub entries: Vec<AgentChange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSpecSection {
    pub id: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSpec {
    /// `0` when the project has no recorded spec.
    pub revision: i64,
    /// Every section id; empty when one section was asked for.
    pub sections: Vec<String>,
    pub section: Option<AgentSpecSection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDependentContract {
    pub dependent: String,
    pub contract: String,
    pub changed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHandoffRead {
    pub key: String,
    pub title: String,
    pub status: TaskStatus,
    pub land_state: Option<LandState>,
    pub handoff_note: Option<HandoffNote>,
    /// Contracts the task's dependents hold it to.
    pub dependents: Vec<AgentDependentContract>,
}

impl TaskStore {
    /// The opening context of `task_id`'s session, read now (right after the
    /// claim that recorded its snapshot).
    pub fn opening_context(&self, task_id: &str) -> Result<OpeningContext, TaskError> {
        let conn = self.conn();
        let task = store::load_task(conn, task_id)?;
        let worktree: Option<(Option<i64>, Option<String>)> = conn
            .query_row(
                "SELECT start_seq, declared_area FROM task_worktrees WHERE task_id = ?1",
                params![task_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (snapshot, area) = worktree
            .map(|(seq, area)| (seq, json_list(area)))
            .unwrap_or((None, Vec::new()));

        let (spec_revision, sections) = spec_sections_in(conn)?;
        let spec = task
            .spec_refs
            .iter()
            .map(|id| OpeningSpec {
                id: id.clone(),
                body: sections
                    .get(id)
                    .map(|b| clip(b, OPENING_SPEC_SECTION_CHARS)),
            })
            .collect();

        let mut blockers = Vec::new();
        for id in &task.blocked_by {
            let Some(blocker) = store::load_task(conn, id).ok() else {
                continue;
            };
            let contract = task
                .contracts
                .iter()
                .find(|c| &c.blocker_id == id)
                .map(|c| clip(&c.contract, OPENING_HANDOFF_CHARS));
            blockers.push(OpeningBlocker {
                handoff: blocker.handoff_note.as_ref().and_then(handoff_text),
                key: blocker.key,
                title: blocker.title,
                status: blocker.status,
                contract,
            });
        }

        let mut lands = Vec::new();
        if let (Some(n), false) = (snapshot, area.is_empty()) {
            let mut stmt = conn.prepare(
                "SELECT seq, task_id, kind, actor, payload, at FROM ledger \
                 WHERE kind = 'landed' AND seq <= ?1 AND (task_id IS NULL OR task_id != ?2) \
                 ORDER BY seq DESC LIMIT ?3",
            )?;
            let rows = stmt
                .query_map(params![n, task_id, LAND_SCAN], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let keys = key_index(conn)?;
            for (seq, land_task, kind, actor, payload, at) in rows {
                let entry = LedgerEntry {
                    seq,
                    task_id: land_task,
                    kind,
                    actor: serde_json::from_str(&actor).map_err(TaskError::storage)?,
                    payload: serde_json::from_str(&payload).map_err(TaskError::storage)?,
                    at,
                };
                let files: Vec<String> = relevance::landed_files(&entry)
                    .into_iter()
                    .filter(|f| relevance::in_area(&area, f))
                    .collect();
                if files.is_empty() {
                    continue;
                }
                let key = entry
                    .task_id
                    .as_ref()
                    .and_then(|id| keys.get(id).cloned())
                    .unwrap_or_else(|| "—".into());
                lands.push(OpeningLand { key, files });
                if lands.len() == OPENING_LANDS_MAX {
                    break;
                }
            }
        }

        Ok(OpeningContext {
            snapshot,
            spec_revision,
            spec,
            blockers,
            lands,
        })
    }

    fn running_of(&self, session_id: &str) -> Result<Vec<RunningTaskSession>, TaskError> {
        Ok(self
            .running_task_sessions()?
            .into_iter()
            .filter(|s| s.session_id == session_id)
            .collect())
    }

    /// `task_changes`: change-record entries after `after`, optionally only
    /// those that concern the session's running tasks.
    pub fn agent_changes(
        &self,
        session_id: &str,
        query: AgentChangesQuery,
    ) -> Result<AgentChanges, TaskError> {
        let me = check_session(session_id)?;
        let mine = self.running_of(me)?;
        let relevant = query.relevant.unwrap_or(!mine.is_empty());
        if relevant && mine.is_empty() {
            return Err(TaskError::invalid(
                "relevant needs a running task session; pass relevant: false",
            ));
        }
        let limit = query
            .limit
            .unwrap_or(CHANGES_DEFAULT_LIMIT)
            .clamp(1, CHANGES_MAX_LIMIT);
        let after = match query.after {
            Some(after) => after.max(0),
            None => self
                .conn()
                .query_row(
                    "SELECT MIN(start_seq) FROM task_worktrees WHERE session_id = ?1",
                    params![me],
                    |r| r.get::<_, Option<i64>>(0),
                )?
                .unwrap_or(0),
        };
        let head = self.ledger_head()?;
        let keys = key_index(self.conn())?;
        let recipients: Vec<Recipient<'_>> = mine
            .iter()
            .map(|s| Recipient {
                session_id: &s.session_id,
                task_id: &s.task_id,
                blockers: &s.blockers,
                scope: &s.scope,
            })
            .collect();

        let mut entries = Vec::new();
        let mut scanned_to = after;
        let mut read = 0;
        'scan: while read < CHANGES_SCAN_MAX && scanned_to < head {
            let page = self.ledger_after(scanned_to, CHANGES_MAX_LIMIT)?;
            if page.is_empty() {
                break;
            }
            for entry in page {
                read += 1;
                scanned_to = entry.seq;
                let keep = !relevant
                    || recipients
                        .iter()
                        .any(|r| relevance::relevance(&entry, r).is_some());
                if keep {
                    entries.push(AgentChange {
                        seq: entry.seq,
                        kind: entry.kind,
                        task: entry
                            .task_id
                            .as_ref()
                            .map(|id| keys.get(id).cloned().unwrap_or_else(|| id.clone())),
                        actor: actor_label(&entry.actor, me),
                        at: entry.at,
                        payload: entry.payload,
                    });
                    if entries.len() as i64 == limit {
                        break 'scan;
                    }
                }
                if read >= CHANGES_SCAN_MAX {
                    break 'scan;
                }
            }
        }
        Ok(AgentChanges {
            head,
            scanned_to,
            relevant,
            entries,
        })
    }

    /// `task_spec`: the section ids of the recorded spec, or one section's
    /// body. Reading a section adds it to the scope of the session's running
    /// tasks, so changes to it reach them.
    pub fn agent_spec(
        &mut self,
        session_id: &str,
        section: Option<&str>,
    ) -> Result<AgentSpec, TaskError> {
        let me = check_session(session_id)?.to_string();
        let (revision, sections) = spec_sections_in(self.conn())?;
        let Some(id) = section.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(AgentSpec {
                revision,
                sections: sections.into_keys().collect(),
                section: None,
            });
        };
        let body = sections
            .get(id)
            .cloned()
            .ok_or_else(|| TaskError::NotFound {
                id: format!("spec section {id}"),
            })?;
        for running in self.running_of(&me)? {
            self.note_spec_read(&running.task_id, id)?;
        }
        Ok(AgentSpec {
            revision,
            sections: Vec::new(),
            section: Some(AgentSpecSection {
                id: id.to_string(),
                body,
            }),
        })
    }

    /// `task_handoff_read`: a task's handoff note and the contracts its
    /// dependents hold it to.
    pub fn agent_handoff_read(
        &self,
        session_id: &str,
        task_ref: &str,
    ) -> Result<AgentHandoffRead, TaskError> {
        check_session(session_id)?;
        let conn = self.conn();
        let id = store::resolve_ref(conn, task_ref)?;
        let task = store::load_task(conn, &id)?;
        let keys = key_index(conn)?;
        let mut stmt = conn.prepare(
            "SELECT task_id, contract, contract_changed_at FROM task_blockers \
             WHERE blocker_id = ?1 AND contract IS NOT NULL AND contract != '' \
             ORDER BY created_at",
        )?;
        let dependents = stmt
            .query_map(params![id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .map(|(dependent, contract, changed_at)| AgentDependentContract {
                dependent: keys.get(&dependent).cloned().unwrap_or(dependent),
                contract,
                changed_at,
            })
            .collect();
        Ok(AgentHandoffRead {
            key: task.key,
            title: task.title,
            status: task.status,
            land_state: task.land_state,
            handoff_note: task.handoff_note,
            dependents,
        })
    }
}
