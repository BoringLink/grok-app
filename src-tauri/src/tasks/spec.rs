//! Project spec versioning, section-level drift detection, broadcast notices,
//! and the session acknowledgement gate (BOR-238, ADR 0010).
//!
//! Convention:
//! - Location: `SPEC.md` at the project root.
//! - Section ids: Markdown headings (`#`..`######`) with an optional explicit
//!   `{#section-id}` suffix; otherwise the heading text is slugified into
//!   lowercase ASCII words joined by `-`.

use std::collections::BTreeMap;

use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::graph;
use super::store::{self, TaskStore};
use super::types::{Actor, HistoryAction, Task, TaskError};

/// Conventional spec file path relative to the project root.
pub const SPEC_FILE_NAME: &str = "SPEC.md";

/// A session's verdict when acknowledging a newer spec revision.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpecVerdict {
    Unaffected,
    Adjusted,
    NeedsReplan,
}

impl SpecVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unaffected => "unaffected",
            Self::Adjusted => "adjusted",
            Self::NeedsReplan => "needs_replan",
        }
    }
}

/// Result of recording a landed spec change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecChange {
    pub revision: i64,
    pub changed_sections: Vec<String>,
    pub drifted_task_ids: Vec<String>,
    pub summary: String,
}

/// Short broadcast notice delivered to every running session at its next turn
/// boundary when the spec moves past its pinned revision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecNotice {
    pub revision: i64,
    pub changed_sections: Vec<String>,
    pub summary: String,
}

/// Parses `SPEC.md` into `section_id -> body` (heading + content until the next
/// heading). Headings with `{#my-id}` use `my-id`; otherwise the heading text
/// is slugified.
pub fn parse_spec_sections(markdown: &str) -> BTreeMap<String, String> {
    let mut sections = BTreeMap::new();
    let mut current_id: Option<String> = None;
    let mut current_lines: Vec<&str> = Vec::new();

    for line in markdown.lines() {
        if let Some(id) = parse_heading_id(line) {
            if let Some(prev_id) = current_id.take() {
                sections.insert(prev_id, current_lines.join("\n").trim().to_string());
                current_lines.clear();
            }
            current_id = Some(id);
            current_lines.push(line.trim_end());
        } else if current_id.is_some() {
            current_lines.push(line.trim_end());
        }
    }
    if let Some(prev_id) = current_id {
        sections.insert(prev_id, current_lines.join("\n").trim().to_string());
    }
    sections
}

fn parse_heading_id(line: &str) -> Option<String> {
    let trimmed = line.trim();
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = trimmed[hashes..].trim();
    if rest.is_empty() {
        return None;
    }
    if let Some(start) = rest.rfind("{#") {
        if let Some(end) = rest[start + 2..].find('}') {
            let explicit = rest[start + 2..start + 2 + end].trim();
            if !explicit.is_empty() {
                return Some(explicit.to_string());
            }
        }
    }
    let slug: String = rest
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let collapsed = slug
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    if collapsed.is_empty() {
        None
    } else {
        Some(collapsed)
    }
}

/// Returns sorted section ids that were added, removed, or whose body changed.
pub fn diff_spec_sections(
    old: &BTreeMap<String, String>,
    new: &BTreeMap<String, String>,
) -> Vec<String> {
    let mut changed = Vec::new();
    for (id, body) in new {
        if old.get(id) != Some(body) {
            changed.push(id.clone());
        }
    }
    for id in old.keys() {
        if !new.contains_key(id) {
            changed.push(id.clone());
        }
    }
    changed.sort();
    changed
}

/// Reads the project's current spec revision (`0` if no spec has been recorded).
pub(super) fn current_spec_revision_in(tx: &rusqlite::Connection) -> Result<i64, TaskError> {
    let rev: Option<i64> = tx
        .query_row("SELECT revision FROM spec_state WHERE id = 1", [], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(rev.unwrap_or(0))
}

/// The recorded spec: revision (`0` when none) and its sections by id.
pub(super) fn spec_sections_in(
    conn: &rusqlite::Connection,
) -> Result<(i64, BTreeMap<String, String>), TaskError> {
    let row: Option<(i64, String)> = conn
        .query_row(
            "SELECT revision, sections_json FROM spec_state WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    match row {
        Some((rev, raw)) => Ok((rev, serde_json::from_str(&raw).map_err(TaskError::storage)?)),
        None => Ok((0, BTreeMap::new())),
    }
}

/// Checks whether `task_id`'s recorded worktree has a pinned spec revision
/// behind the project's current spec revision. Returns `SpecChanged` if so.
pub(super) fn check_spec_ack_in(tx: &rusqlite::Connection, task_id: &str) -> Result<(), TaskError> {
    let current = current_spec_revision_in(tx)?;
    if current == 0 {
        return Ok(());
    }
    let pinned: Option<Option<i64>> = tx
        .query_row(
            "SELECT spec_revision FROM task_worktrees WHERE task_id = ?1",
            params![task_id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(Some(pinned_rev)) = pinned {
        if pinned_rev < current {
            return Err(TaskError::SpecChanged {
                id: task_id.to_string(),
                pinned: pinned_rev,
                current,
            });
        }
    }
    Ok(())
}

/// Records a new spec snapshot from `markdown`. Returns `Ok(None)` when no
/// section changed compared to the stored snapshot.
pub(super) fn record_spec_change_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    markdown: &str,
    summary: Option<&str>,
) -> Result<Option<SpecChange>, TaskError> {
    let new_sections = parse_spec_sections(markdown);
    let existing: Option<(i64, String)> = tx
        .query_row(
            "SELECT revision, sections_json FROM spec_state WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (prev_rev, old_sections): (i64, BTreeMap<String, String>) = match existing {
        Some((rev, raw)) => (rev, serde_json::from_str(&raw).map_err(TaskError::storage)?),
        None => (0, BTreeMap::new()),
    };
    let changed_sections = diff_spec_sections(&old_sections, &new_sections);
    if changed_sections.is_empty() && prev_rev > 0 {
        return Ok(None);
    }

    let next_rev = prev_rev + 1;
    let now = store::now();
    let sections_json = serde_json::to_string(&new_sections).map_err(TaskError::storage)?;
    let summary_text = summary
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            if changed_sections.is_empty() {
                format!("Spec initialized at revision {next_rev}")
            } else {
                format!(
                    "Spec rev {next_rev}: changed {}",
                    changed_sections.join(", ")
                )
            }
        });
    let changed_json = serde_json::to_string(&changed_sections).map_err(TaskError::storage)?;

    tx.execute(
        "INSERT INTO spec_state (id, revision, sections_json, last_changed_sections, last_summary, updated_at) \
         VALUES (1, ?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT(id) DO UPDATE SET \
           revision = excluded.revision, \
           sections_json = excluded.sections_json, \
           last_changed_sections = excluded.last_changed_sections, \
           last_summary = excluded.last_summary, \
           updated_at = excluded.updated_at",
        params![next_rev, sections_json, changed_json, summary_text, now],
    )?;

    let payload = json!({
        "revision": next_rev,
        "changedSections": changed_sections,
        "summary": summary_text,
    });
    let actor_json = serde_json::to_string(actor).map_err(TaskError::storage)?;
    let payload_json = serde_json::to_string(&payload).map_err(TaskError::storage)?;
    store::append_ledger(tx, None, "spec_changed", &actor_json, &payload_json, &now)?;

    // Mark unfinished tasks that cite any changed section as spec_drift = 1.
    let mut drifted_task_ids = Vec::new();
    if !changed_sections.is_empty() {
        let mut stmt = tx.prepare(
            "SELECT id, spec_refs FROM tasks \
             WHERE status NOT IN ('done', 'canceled') AND spec_refs IS NOT NULL",
        )?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        for (task_id, refs_raw) in rows {
            let refs: Vec<String> = serde_json::from_str(&refs_raw).map_err(TaskError::storage)?;
            if refs.iter().any(|r| changed_sections.contains(r)) {
                tx.execute(
                    "UPDATE tasks SET spec_drift = 1, updated_at = ?2, version = version + 1 WHERE id = ?1",
                    params![task_id, now],
                )?;
                let changes = [store::change(
                    "specDrift",
                    json!(false),
                    json!({ "revision": next_rev, "changedSections": changed_sections }),
                )];
                store::append_history(tx, &task_id, HistoryAction::Updated, actor, &changes, &now)?;
                drifted_task_ids.push(task_id);
            }
        }
    }

    Ok(Some(SpecChange {
        revision: next_rev,
        changed_sections,
        drifted_task_ids,
        summary: summary_text,
    }))
}

/// Acknowledges `revision` for a claimed task with `verdict`.
pub(super) fn ack_spec_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    task_id: &str,
    expected_version: i64,
    revision: i64,
    verdict: SpecVerdict,
    reason: Option<&str>,
) -> Result<(Task, Vec<String>), TaskError> {
    let current_rev = current_spec_revision_in(tx)?;
    if revision != current_rev || current_rev == 0 {
        return Err(TaskError::invalid(format!(
            "cannot acknowledge spec revision {revision}; current spec revision is {current_rev}"
        )));
    }
    let current = store::load_task(tx, task_id)?;
    store::check_version(&current, expected_version)?;

    let now = store::now();
    tx.execute(
        "UPDATE task_worktrees SET spec_revision = ?2 WHERE task_id = ?1",
        params![task_id, revision],
    )?;

    let clear_drift = matches!(verdict, SpecVerdict::Unaffected | SpecVerdict::Adjusted);
    tx.execute(
        "UPDATE tasks SET spec_revision = ?2, spec_drift = CASE WHEN ?3 THEN 0 ELSE spec_drift END, \
         updated_at = ?4, version = version + 1 WHERE id = ?1",
        params![task_id, revision, clear_drift, now],
    )?;
    let changes = [store::change(
        "specAck",
        Value::Null,
        json!({ "revision": revision, "verdict": verdict.as_str() }),
    )];
    store::append_history(tx, task_id, HistoryAction::Updated, actor, &changes, &now)?;

    let mut changed = vec![task_id.to_string()];
    if verdict == SpecVerdict::NeedsReplan {
        let updated = store::load_task(tx, task_id)?;
        let flag_reason = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("Spec moved to revision {revision}; needs re-plan"));
        let flagged = graph::flag_breakdown_in(tx, actor, task_id, updated.version, &flag_reason)?;
        changed.push(flagged.replan.id);
        changed.extend(flagged.blocked.into_iter().map(|t| t.id));
    }

    let task = store::load_task(tx, task_id)?;
    Ok((task, changed))
}

impl TaskStore {
    #[allow(dead_code)]
    pub fn current_spec_revision(&self) -> Result<i64, TaskError> {
        current_spec_revision_in(self.conn())
    }

    pub fn record_spec_change(
        &mut self,
        actor: &Actor,
        markdown: &str,
        summary: Option<&str>,
    ) -> Result<Option<SpecChange>, TaskError> {
        let tx = self.write_tx()?;
        let change = record_spec_change_in(&tx, actor, markdown, summary)?;
        tx.commit()?;
        Ok(change)
    }

    /// Returns a short broadcast notice if `session_id`'s claimed task worktree
    /// is pinned to a spec revision older than the project's current revision.
    pub fn pending_spec_notice(&self, session_id: &str) -> Result<Option<SpecNotice>, TaskError> {
        let state: Option<(i64, String, String)> = self
            .conn()
            .query_row(
                "SELECT revision, last_changed_sections, last_summary FROM spec_state WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((current_rev, changed_raw, summary)) = state else {
            return Ok(None);
        };
        let behind: Option<i64> = self
            .conn()
            .query_row(
                "SELECT spec_revision FROM task_worktrees \
                 WHERE session_id = ?1 AND spec_revision IS NOT NULL AND spec_revision < ?2 \
                 LIMIT 1",
                params![session_id, current_rev],
                |r| r.get(0),
            )
            .optional()?;
        if behind.is_none() {
            return Ok(None);
        }
        let changed_sections: Vec<String> =
            serde_json::from_str(&changed_raw).map_err(TaskError::storage)?;
        Ok(Some(SpecNotice {
            revision: current_rev,
            changed_sections,
            summary,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tasks::agent::{AgentAckSpec, AgentPatch, AgentUpdate};
    use crate::tasks::store::{ClaimRequest, NewTaskWorktree};
    use crate::tasks::types::{NewTask, TaskStatus};

    fn live(_: &str) -> bool {
        true
    }

    #[test]
    fn parses_explicit_and_slug_section_ids_and_diffs_only_changed_sections() {
        let v1 = "# Spec\n\n## Authentication {#auth}\nUse JWT.\n\n## Rate Limits\n100 rpm.\n";
        let v2 = "# Spec\n\n## Authentication {#auth}\nUse OAuth2.\n\n## Rate Limits\n100 rpm.\n";
        let s1 = parse_spec_sections(v1);
        let s2 = parse_spec_sections(v2);
        assert!(s1.contains_key("auth"));
        assert!(s1.contains_key("rate-limits"));
        assert_eq!(diff_spec_sections(&s1, &s2), vec!["auth".to_string()]);
    }

    #[test]
    fn spec_change_flags_only_citing_tasks_and_gates_land_and_done_until_acked() {
        let mut store = TaskStore::open_in_memory().unwrap();
        let v1 = "## Auth {#auth}\nJWT\n\n## Billing {#billing}\nStripe\n";
        let c1 = store
            .record_spec_change(&Actor::User, v1, Some("Initial spec"))
            .unwrap()
            .unwrap();
        assert_eq!(c1.revision, 1);

        let auth_task = store
            .create(
                &Actor::User,
                NewTask {
                    title: "Build auth".into(),
                    spec_refs: Some(vec!["auth".into()]),
                    spec_revision: Some(1),
                    ..Default::default()
                },
            )
            .unwrap();
        let billing_task = store
            .create(
                &Actor::User,
                NewTask {
                    title: "Build billing".into(),
                    spec_refs: Some(vec!["billing".into()]),
                    spec_revision: Some(1),
                    ..Default::default()
                },
            )
            .unwrap();

        // Start a session on billing_task at spec rev 1.
        let wt = NewTaskWorktree {
            worktree_path: "/tmp/wt-billing".into(),
            branch: "t-2-billing".into(),
            base_branch: "main".into(),
            owned: true,
            start: None,
        };
        store
            .claim_with(
                ClaimRequest {
                    claimant: "s-billing",
                    actor: &Actor::Session {
                        session_id: "s-billing".into(),
                    },
                    preclaim_by: None,
                    worktree: Some(&wt),
                },
                &billing_task.id,
                &live,
            )
            .unwrap();

        // Spec changes ONLY `auth` (rev 2).
        let v2 = "## Auth {#auth}\nOAuth2\n\n## Billing {#billing}\nStripe\n";
        let ledger_before = store.ledger_head().unwrap();
        let c2 = store
            .record_spec_change(&Actor::User, v2, None)
            .unwrap()
            .unwrap();
        assert_eq!(c2.revision, 2);
        assert_eq!(c2.changed_sections, vec!["auth".to_string()]);
        assert_eq!(c2.drifted_task_ids, vec![auth_task.id.clone()]);

        // Auth task is flagged as spec_drift; billing task is NOT.
        assert!(store.get(&auth_task.id).unwrap().spec_drift);
        assert!(!store.get(&billing_task.id).unwrap().spec_drift);

        // Ledger recorded the spec_changed entry.
        let entries = store.ledger_after(ledger_before, 10).unwrap();
        assert!(entries.iter().any(|e| e.kind == "spec_changed"));

        // Even though billing_task did not cite `auth`, its session receives
        // the broadcast notice and CANNOT land or mark Done against rev 1.
        let notice = store.pending_spec_notice("s-billing").unwrap().unwrap();
        assert_eq!(notice.revision, 2);
        assert_eq!(notice.changed_sections, vec!["auth".to_string()]);

        let billing_v = store.get(&billing_task.id).unwrap().version;
        store
            .agent_update(
                "s-billing",
                &billing_task.key,
                AgentUpdate {
                    version: billing_v,
                    patch: AgentPatch {
                        status: Some(TaskStatus::InReview),
                        ..Default::default()
                    },
                    review: None,
                    started: None,
                },
                &live,
            )
            .unwrap();
        let err = store
            .land_target("s-billing", &billing_task.key, &live)
            .unwrap_err();
        assert_eq!(err.code(), "spec_changed");

        let billing_v = store.get(&billing_task.id).unwrap().version;
        let err = store
            .agent_update(
                "s-billing",
                &billing_task.key,
                AgentUpdate {
                    version: billing_v,
                    patch: AgentPatch {
                        status: Some(TaskStatus::Done),
                        ..Default::default()
                    },
                    review: Some("passed".into()),
                    started: Some(Vec::new()),
                },
                &live,
            )
            .unwrap_err();
        assert_eq!(err.code(), "spec_changed");

        // Acknowledge rev 2 as unaffected -> clears notice and unblocks land & Done.
        let acked = store
            .agent_ack_spec(
                "s-billing",
                &billing_task.key,
                AgentAckSpec {
                    version: billing_v,
                    revision: 2,
                    verdict: SpecVerdict::Unaffected,
                    reason: None,
                },
                &live,
            )
            .unwrap();
        assert_eq!(acked.value.spec_revision, Some(2));
        assert!(store.pending_spec_notice("s-billing").unwrap().is_none());
        assert!(store
            .land_target("s-billing", &billing_task.key, &live)
            .is_ok());

        // Acknowledging with `needs_replan` flags the breakdown on the task.
        store
            .claim_with(
                ClaimRequest {
                    claimant: "s-auth",
                    actor: &Actor::Session {
                        session_id: "s-auth".into(),
                    },
                    preclaim_by: None,
                    worktree: None,
                },
                &auth_task.id,
                &live,
            )
            .unwrap();
        let auth_v = store.get(&auth_task.id).unwrap().version;
        let replan_ack = store
            .agent_ack_spec(
                "s-auth",
                &auth_task.key,
                AgentAckSpec {
                    version: auth_v,
                    revision: 2,
                    verdict: SpecVerdict::NeedsReplan,
                    reason: Some("OAuth2 replaces JWT flow".into()),
                },
                &live,
            )
            .unwrap();
        let flag = replan_ack
            .value
            .breakdown_flag
            .expect("needs_replan flags the breakdown");
        assert_eq!(flag.reason, "OAuth2 replaces JWT flow");
    }
}
