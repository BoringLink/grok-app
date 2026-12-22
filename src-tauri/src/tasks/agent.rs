//! Agent-side task operations behind the `tasks` MCP tools (ADR 0009).
//!
//! Same store, same transactions as the UI commands, with three differences:
//! the actor is always the calling session, tasks are addressed by key
//! (`T-12`) or id, and finishing a task goes through the Done gate — the
//! agent must declare `review: "passed"` and the tasks it `started`, and every
//! task this one unblocks must already be claimed by a live session. The gate
//! and the status write share one IMMEDIATE transaction, so a rejected call
//! leaves the task exactly as it was. Agents cannot delete (the route refuses).
//!
//! Replies are compact rows meant for a model to read: relations are keys,
//! the assignee is a short string and a claim says whether it is `mine`.

use std::collections::HashMap;

use rusqlite::Connection;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};

use super::graph;
use super::store::{self, annotate_stale, TaskStore};
use super::types::*;

/// How many of the newest history rows `task_get` returns.
pub const HISTORY_TAIL: usize = 10;

/// The only `review` value the Done gate accepts.
pub const REVIEW_PASSED: &str = "passed";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentAssignee {
    None,
    Me,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentNewTask {
    pub title: String,
    #[serde(default)]
    pub status: Option<TaskStatus>,
    /// Parent key or id.
    #[serde(default)]
    pub parent: Option<String>,
    /// Blocker keys or ids.
    #[serde(default)]
    pub blocked_by: Vec<String>,
}

/// Fields to change; absent fields stay. `parent: null` clears the parent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPatch {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub status: Option<TaskStatus>,
    #[serde(default)]
    pub assignee: Option<AgentAssignee>,
    #[serde(default, deserialize_with = "present")]
    pub parent: Option<Option<String>>,
    #[serde(default)]
    pub add_blockers: Vec<String>,
    #[serde(default)]
    pub remove_blockers: Vec<String>,
}

/// `task_update`: a version-checked patch plus the Done-gate declaration.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUpdate {
    pub version: i64,
    #[serde(default)]
    pub patch: AgentPatch,
    /// Required (`"passed"`) when the patch sets status to done.
    #[serde(default)]
    pub review: Option<String>,
    /// Required when the patch sets status to done: keys or ids of the tasks
    /// this session started sessions for. May be empty.
    #[serde(default)]
    pub started: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AgentListFilter {
    pub statuses: Vec<TaskStatus>,
    pub ready_only: bool,
}

/// Distinguishes `"parent": null` (clear) from an absent `parent` (keep).
fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentClaim {
    pub session_id: String,
    /// The claim belongs to the calling session.
    pub mine: bool,
    /// The claiming session's agent process is gone; anyone may take over.
    pub stale: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskRow {
    pub key: String,
    pub id: String,
    pub title: String,
    pub status: TaskStatus,
    /// `none`, `human`, `me` or `session:<id>`.
    pub assignee: String,
    /// Some blocker is neither done nor canceled.
    pub blocked: bool,
    /// Keys of every blocker, finished or not.
    pub blocked_by: Vec<String>,
    /// What this task expects from its blockers (BOR-242).
    pub contracts: Vec<super::contracts::AgentContract>,
    /// Parent key.
    pub parent: Option<String>,
    pub claim: Option<AgentClaim>,
    /// `landed` once `task_land` fast-forwarded the base branch.
    pub land_state: Option<LandState>,
    /// A session said this task's breakdown is wrong; the re-plan task is `replan_key`.
    pub breakdown_flag: Option<BreakdownFlag>,
    /// Handoff note written at land time (BOR-239).
    pub handoff_note: Option<HandoffNote>,
    /// Spec section ids this task cites (BOR-238).
    pub spec_refs: Vec<String>,
    /// Spec revision this task was written against or last acknowledged.
    pub spec_revision: Option<i64>,
    /// True when a landed spec change modified a cited section.
    pub spec_drift: bool,
    /// Key of the done task this one fixes (BOR-246).
    pub fixes: Option<String>,
    pub version: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHistoryRow {
    pub action: HistoryAction,
    /// `user`, `me` or `session:<id>`.
    pub actor: String,
    pub changes: Vec<FieldChange>,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskDetail {
    #[serde(flatten)]
    pub row: AgentTaskRow,
    pub children: Vec<String>,
    /// Keys of the tasks that become ready once this one is done; each must
    /// be claimed by a live session before the Done gate lets it finish.
    pub unblocks_on_done: Vec<String>,
    /// Keys of the fix tasks opened for this one (BOR-246).
    pub fixed_by: Vec<String>,
    /// Live soft claims this task's session announced (BOR-248).
    pub soft_claims: Vec<super::mailbox::AgentSoftClaim>,
    pub created_at: String,
    pub updated_at: String,
    /// Newest last, at most [`HISTORY_TAIL`] rows.
    pub history: Vec<AgentHistoryRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUpdateResult {
    pub task: AgentTaskRow,
    /// Tasks that became ready because this one is now done, with their claims.
    pub newly_ready: Vec<AgentTaskRow>,
}

/// An agent write's reply plus the task ids it committed (empty: no write)
/// and those it moved to done or canceled (their finish cleanup is due).
#[derive(Debug, Clone, PartialEq)]
pub struct AgentWrite<T> {
    pub value: T,
    pub changed: Vec<String>,
    pub finished: Vec<String>,
}

/// `task_split` request: subtask titles, at the task's current version.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSplit {
    pub version: i64,
    pub subtasks: Vec<String>,
}

/// `task_follow_up` request: the follow-up's title, at the current version.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFollowUp {
    pub version: i64,
    pub title: String,
}

/// `task_flag_breakdown` request: why the breakdown is wrong.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFlagBreakdown {
    pub version: i64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSplitResult {
    pub parent: AgentTaskRow,
    pub children: Vec<AgentTaskRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFollowUpResult {
    pub follows: AgentTaskRow,
    pub task: AgentTaskRow,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFlagResult {
    pub task: AgentTaskRow,
    pub replan: AgentTaskRow,
    pub blocked: Vec<AgentTaskRow>,
}

/// Split, follow-up and flag change the claimant's own task (ADR 0010): the
/// caller must hold a live claim on it.
fn require_own_claim(task: &Task, me: &str) -> Result<(), TaskError> {
    match &task.claim {
        Some(claim) if claim.session_id == me && !claim.stale => Ok(()),
        Some(claim) if !claim.stale => Err(TaskError::AlreadyClaimed {
            id: task.id.clone(),
            session_id: claim.session_id.clone(),
        }),
        _ => Err(TaskError::NotReady {
            id: task.id.clone(),
            message: format!(
                "{} is not claimed by this session; claim it first",
                task.key
            ),
        }),
    }
}

fn session_actor(session_id: &str) -> Actor {
    Actor::Session {
        session_id: session_id.to_string(),
    }
}

pub(super) fn check_session(session_id: &str) -> Result<&str, TaskError> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Err(TaskError::invalid("session id must not be empty"));
    }
    Ok(session_id)
}

/// id → key for every task, to render relations as keys.
pub(super) fn key_index(conn: &Connection) -> Result<HashMap<String, String>, TaskError> {
    let mut stmt = conn.prepare("SELECT id, seq FROM tasks")?;
    let rows = stmt.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, format!("T-{}", r.get::<_, i64>(1)?)))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub(super) fn row(task: &Task, keys: &HashMap<String, String>, me: &str) -> AgentTaskRow {
    let key_of = |id: &String| keys.get(id).cloned().unwrap_or_else(|| id.clone());
    AgentTaskRow {
        key: task.key.clone(),
        id: task.id.clone(),
        title: task.title.clone(),
        status: task.status,
        assignee: match &task.assignee {
            Assignee::None => "none".into(),
            Assignee::Human => "human".into(),
            Assignee::Session { session_id } if session_id == me => "me".into(),
            Assignee::Session { session_id } => format!("session:{session_id}"),
        },
        blocked: task.blocked,
        blocked_by: task.blocked_by.iter().map(key_of).collect(),
        contracts: super::contracts::contract_rows(task, &key_of),
        parent: task.parent_id.as_ref().map(key_of),
        claim: task.claim.as_ref().map(|c| AgentClaim {
            session_id: c.session_id.clone(),
            mine: c.session_id == me,
            stale: c.stale,
        }),
        land_state: task.land_state,
        breakdown_flag: task.breakdown_flag.clone(),
        handoff_note: task.handoff_note.clone(),
        spec_refs: task.spec_refs.clone(),
        spec_revision: task.spec_revision,
        spec_drift: task.spec_drift,
        fixes: task.fixes.as_ref().map(key_of),
        version: task.version,
    }
}

pub(super) fn actor_label(actor: &Actor, me: &str) -> String {
    match actor {
        Actor::User => "user".into(),
        Actor::Session { session_id } if session_id == me => "me".into(),
        Actor::Session { session_id } => format!("session:{session_id}"),
    }
}

fn load_live(conn: &Connection, id: &str, live: &dyn SessionLiveness) -> Result<Task, TaskError> {
    let mut one = [store::load_task(conn, id)?];
    annotate_stale(&mut one, live);
    let [task] = one;
    Ok(task)
}

fn resolve_all(conn: &Connection, refs: &[String]) -> Result<Vec<String>, TaskError> {
    refs.iter().map(|r| store::resolve_ref(conn, r)).collect()
}

impl TaskStore {
    pub fn agent_list(
        &self,
        session_id: &str,
        filter: &AgentListFilter,
        live: &dyn SessionLiveness,
    ) -> Result<Vec<AgentTaskRow>, TaskError> {
        let me = check_session(session_id)?;
        let mut tasks = self.list()?;
        annotate_stale(&mut tasks, live);
        let keys = key_index(self.conn())?;
        Ok(tasks
            .iter()
            .filter(|t| filter.statuses.is_empty() || filter.statuses.contains(&t.status))
            .filter(|t| !filter.ready_only || t.is_ready())
            .map(|t| row(t, &keys, me))
            .collect())
    }

    pub fn agent_get(
        &self,
        session_id: &str,
        task_ref: &str,
        live: &dyn SessionLiveness,
    ) -> Result<AgentTaskDetail, TaskError> {
        let me = check_session(session_id)?;
        let conn = self.conn();
        let id = store::resolve_ref(conn, task_ref)?;
        let task = load_live(conn, &id, live)?;
        let keys = key_index(conn)?;
        let children = {
            let mut stmt =
                conn.prepare("SELECT seq FROM tasks WHERE parent_id = ?1 ORDER BY seq")?;
            let rows = stmt.query_map([&id], |r| Ok(format!("T-{}", r.get::<_, i64>(0)?)))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let fixed_by = {
            let mut stmt =
                conn.prepare("SELECT seq FROM tasks WHERE fixes_id = ?1 ORDER BY seq")?;
            let rows = stmt.query_map([&id], |r| Ok(format!("T-{}", r.get::<_, i64>(0)?)))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let unblocks_on_done = store::ready_after(conn, &id)?
            .into_iter()
            .map(|t| t.key)
            .collect();
        let soft_claims =
            super::mailbox::soft_claims_in(conn, &keys, me, Some(&id), live, chrono::Utc::now())?;
        let history = self.history(&id)?;
        let skip = history.len().saturating_sub(HISTORY_TAIL);
        Ok(AgentTaskDetail {
            row: row(&task, &keys, me),
            children,
            unblocks_on_done,
            fixed_by,
            soft_claims,
            created_at: task.created_at.clone(),
            updated_at: task.updated_at.clone(),
            history: history
                .into_iter()
                .skip(skip)
                .map(|h| AgentHistoryRow {
                    action: h.action,
                    actor: actor_label(&h.actor, me),
                    changes: h.changes,
                    at: h.at,
                })
                .collect(),
        })
    }

    /// Creates a task with its parent and blockers in one transaction. An
    /// agent cannot create a task as done: that would skip the Done gate.
    pub fn agent_create(
        &mut self,
        session_id: &str,
        input: AgentNewTask,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentTaskRow>, TaskError> {
        let me = check_session(session_id)?.to_string();
        if input.status == Some(TaskStatus::Done) {
            return Err(TaskError::invalid(
                "a task cannot be created as done; create it, then finish it with task_update",
            ));
        }
        let actor = session_actor(&me);
        let tx = self.write_tx()?;
        let parent = input
            .parent
            .as_deref()
            .map(|p| store::resolve_ref(&tx, p))
            .transpose()?;
        let blockers = resolve_all(&tx, &input.blocked_by)?;
        let created = store::create_in(
            &tx,
            &actor,
            NewTask {
                title: input.title,
                status: input.status,
                assignee: None,
                ..Default::default()
            },
        )?;
        if let Some(parent) = parent.as_deref() {
            store::set_parent_in(&tx, &actor, &created.id, None, Some(parent))?;
        }
        for blocker in &blockers {
            store::add_blocker_in(&tx, &actor, &created.id, None, blocker)?;
        }
        let task = load_live(&tx, &created.id, live)?;
        let keys = key_index(&tx)?;
        tx.commit()?;
        Ok(AgentWrite {
            value: row(&task, &keys, &me),
            changed: vec![task.id],
            finished: Vec::new(),
        })
    }

    /// `task_split`: the caller's own task becomes the parent of new subtasks
    /// (BOR-241). One transaction; the claim and the blockers it keeps stay.
    pub fn agent_split(
        &mut self,
        session_id: &str,
        task_ref: &str,
        input: AgentSplit,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentSplitResult>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let actor = session_actor(&me);
        let tx = self.write_tx()?;
        let id = store::resolve_ref(&tx, task_ref)?;
        require_own_claim(&load_live(&tx, &id, live)?, &me)?;
        let subtasks = input
            .subtasks
            .into_iter()
            .map(|title| NewTask {
                title,
                ..Default::default()
            })
            .collect();
        let split = graph::split_in(&tx, &actor, &id, input.version, subtasks)?;
        let keys = key_index(&tx)?;
        let parent = load_live(&tx, &split.parent.id, live)?;
        let mut changed = vec![parent.id.clone()];
        let mut children = Vec::new();
        for child in &split.children {
            let task = load_live(&tx, &child.id, live)?;
            children.push(row(&task, &keys, &me));
            changed.push(task.id);
        }
        let value = AgentSplitResult {
            parent: row(&parent, &keys, &me),
            children,
        };
        tx.commit()?;
        Ok(AgentWrite {
            value,
            changed,
            finished: Vec::new(),
        })
    }

    /// `task_follow_up`: a new task that waits for the caller's task (BOR-241).
    pub fn agent_follow_up(
        &mut self,
        session_id: &str,
        task_ref: &str,
        input: AgentFollowUp,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentFollowUpResult>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let actor = session_actor(&me);
        let tx = self.write_tx()?;
        let id = store::resolve_ref(&tx, task_ref)?;
        require_own_claim(&load_live(&tx, &id, live)?, &me)?;
        let follow = graph::follow_up_in(
            &tx,
            &actor,
            &id,
            input.version,
            NewTask {
                title: input.title,
                ..Default::default()
            },
        )?;
        let keys = key_index(&tx)?;
        let follows = load_live(&tx, &follow.follows.id, live)?;
        let task = load_live(&tx, &follow.task.id, live)?;
        let value = AgentFollowUpResult {
            follows: row(&follows, &keys, &me),
            task: row(&task, &keys, &me),
        };
        let changed = vec![follows.id, task.id];
        tx.commit()?;
        Ok(AgentWrite {
            value,
            changed,
            finished: Vec::new(),
        })
    }

    /// `task_flag_breakdown`: the caller says its breakdown is wrong; the
    /// re-plan task it creates blocks the unstarted dependents (BOR-241).
    pub fn agent_flag_breakdown(
        &mut self,
        session_id: &str,
        task_ref: &str,
        input: AgentFlagBreakdown,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentFlagResult>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let actor = session_actor(&me);
        let tx = self.write_tx()?;
        let id = store::resolve_ref(&tx, task_ref)?;
        require_own_claim(&load_live(&tx, &id, live)?, &me)?;
        let flagged = graph::flag_breakdown_in(&tx, &actor, &id, input.version, &input.reason)?;
        let keys = key_index(&tx)?;
        let task = load_live(&tx, &id, live)?;
        let replan = load_live(&tx, &flagged.replan.id, live)?;
        let mut changed = vec![task.id.clone(), replan.id.clone()];
        let mut blocked = Vec::new();
        for dependent in &flagged.blocked {
            let dependent = load_live(&tx, &dependent.id, live)?;
            blocked.push(row(&dependent, &keys, &me));
            changed.push(dependent.id);
        }
        let value = AgentFlagResult {
            task: row(&task, &keys, &me),
            replan: row(&replan, &keys, &me),
            blocked,
        };
        tx.commit()?;
        Ok(AgentWrite {
            value,
            changed,
            finished: Vec::new(),
        })
    }

    /// Applies a patch (relations, then fields) in one transaction. Setting
    /// status to done runs the Done gate inside that same transaction.
    pub fn agent_update(
        &mut self,
        session_id: &str,
        task_ref: &str,
        update: AgentUpdate,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentUpdateResult>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let actor = session_actor(&me);
        let AgentUpdate {
            version,
            patch,
            review,
            started,
        } = update;

        let tx = self.write_tx()?;
        let id = store::resolve_ref(&tx, task_ref)?;
        let current = load_live(&tx, &id, live)?;
        if current.version != version {
            return Err(TaskError::VersionConflict {
                id,
                expected: version,
                actual: current.version,
            });
        }
        // Like a claim: a task assigned to the user is theirs to hand over.
        if patch.assignee.is_some() && current.assignee == Assignee::Human {
            return Err(TaskError::NotReady {
                id,
                message: format!(
                    "{} is assigned to the user; only the user can reassign it",
                    current.key
                ),
            });
        }
        let finishing =
            patch.status == Some(TaskStatus::Done) && current.status != TaskStatus::Done;
        let mut record = Vec::new();
        if finishing {
            if review.as_deref().map(str::trim) != Some(REVIEW_PASSED) {
                return Err(TaskError::ReviewRequired {
                    id,
                    key: current.key,
                });
            }
            let Some(started) = started else {
                return Err(TaskError::invalid(
                    "started is required when setting status to done: list the tasks you \
                     started sessions for, or [] when none",
                ));
            };
            if let Some(claim) = current
                .claim
                .as_ref()
                .filter(|c| c.session_id != me && !c.stale)
            {
                return Err(TaskError::AlreadyClaimed {
                    id,
                    session_id: claim.session_id.clone(),
                });
            }
            super::spec::check_spec_ack_in(&tx, &id)?;
            if current.worktree.is_some()
                && current.land_state == Some(LandState::Landed)
                && current.handoff_note.is_none()
            {
                return Err(TaskError::NotReady {
                    id,
                    message: format!(
                        "{} landed from a worktree and has no handoff note; call task_handoff \
                         before marking it done",
                        current.key
                    ),
                });
            }
            let keys = key_index(&tx)?;
            let started_keys: Vec<String> = resolve_all(&tx, &started)?
                .iter()
                .map(|id| keys.get(id).cloned().unwrap_or_else(|| id.clone()))
                .collect();
            record.push(store::change("review", Value::Null, json!(REVIEW_PASSED)));
            record.push(store::change("started", Value::Null, json!(started_keys)));
        } else if review.is_some() || started.is_some() {
            return Err(TaskError::invalid(
                "review and started only apply when the patch sets status to done",
            ));
        }

        if let Some(parent) = &patch.parent {
            let parent = parent
                .as_deref()
                .map(|p| store::resolve_ref(&tx, p))
                .transpose()?;
            store::set_parent_in(&tx, &actor, &id, None, parent.as_deref())?;
        }
        for blocker in resolve_all(&tx, &patch.add_blockers)? {
            store::add_blocker_in(&tx, &actor, &id, None, &blocker)?;
        }
        for blocker in resolve_all(&tx, &patch.remove_blockers)? {
            store::remove_blocker_in(&tx, &actor, &id, None, &blocker)?;
        }

        // Judged before the status write: the dependents this task still blocks.
        let newly_ready_ids: Vec<String> = if finishing {
            let mut ready = store::ready_after(&tx, &id)?;
            annotate_stale(&mut ready, live);
            let unclaimed: Vec<String> = ready
                .iter()
                .filter(|t| t.claim.as_ref().is_none_or(|c| c.stale))
                .map(|t| t.key.clone())
                .collect();
            if !unclaimed.is_empty() {
                return Err(TaskError::ReadyUnclaimed {
                    id,
                    key: current.key,
                    keys: unclaimed,
                });
            }
            ready.into_iter().map(|t| t.id).collect()
        } else {
            Vec::new()
        };

        let fields = TaskPatch {
            title: patch.title,
            status: patch.status,
            assignee: patch.assignee.map(|a| match a {
                AgentAssignee::None => Assignee::None,
                AgentAssignee::Me => Assignee::Session {
                    session_id: me.clone(),
                },
            }),
            ..Default::default()
        };
        store::update_with_record(&tx, &actor, &id, None, fields, record)?;

        let task = load_live(&tx, &id, live)?;
        let newly_ready = newly_ready_ids
            .iter()
            .map(|r| load_live(&tx, r, live))
            .collect::<Result<Vec<_>, _>>()?;
        let keys = key_index(&tx)?;
        tx.commit()?;
        let changed = if task.version != current.version {
            vec![task.id.clone()]
        } else {
            Vec::new()
        };
        let finished = if task.status.is_finished() && task.status != current.status {
            vec![task.id.clone()]
        } else {
            Vec::new()
        };
        Ok(AgentWrite {
            value: AgentUpdateResult {
                task: row(&task, &keys, &me),
                newly_ready: newly_ready.iter().map(|t| row(t, &keys, &me)).collect(),
            },
            changed,
            finished,
        })
    }

    pub fn agent_claim(
        &mut self,
        session_id: &str,
        task_ref: &str,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentTaskRow>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let id = store::resolve_ref(self.conn(), task_ref)?;
        let before = store::load_task(self.conn(), &id)?.version;
        let claimed = self.claim_with(
            store::ClaimRequest {
                claimant: &me,
                actor: &session_actor(&me),
                preclaim_by: Some(&me),
                worktree: None,
            },
            &id,
            live,
        )?;
        self.agent_written(&me, claimed, before, live)
    }

    /// Ends this session's own claim; another session's claim is refused.
    pub fn agent_release(
        &mut self,
        session_id: &str,
        task_ref: &str,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentTaskRow>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let id = store::resolve_ref(self.conn(), task_ref)?;
        let before = store::load_task(self.conn(), &id)?.version;
        let released = self.release(&session_actor(&me), &id)?;
        self.agent_written(&me, released, before, live)
    }

    pub fn agent_next(
        &self,
        session_id: &str,
        live: &dyn SessionLiveness,
    ) -> Result<Option<AgentTaskRow>, TaskError> {
        let me = check_session(session_id)?;
        let keys = key_index(self.conn())?;
        Ok(self.next(live)?.map(|t| row(&t, &keys, me)))
    }

    fn agent_written(
        &self,
        me: &str,
        task: Task,
        before: i64,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentTaskRow>, TaskError> {
        let mut one = [task];
        annotate_stale(&mut one, live);
        let [task] = one;
        let keys = key_index(self.conn())?;
        let changed = if task.version != before {
            vec![task.id.clone()]
        } else {
            Vec::new()
        };
        Ok(AgentWrite {
            value: row(&task, &keys, me),
            changed,
            finished: Vec::new(),
        })
    }

    /// Writes a handoff note for the caller's own claimed task (BOR-239).
    /// `commit` and `touched_files` are filled in by the host from the
    /// recorded land diff.
    pub fn agent_handoff(
        &mut self,
        session_id: &str,
        task_ref: &str,
        input: AgentHandoff,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentTaskRow>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let actor = session_actor(&me);
        let interfaces = input.interfaces.trim().to_string();
        let decisions = input.decisions.trim().to_string();
        let follow_ups = input.follow_ups.trim().to_string();
        let summary = input.summary.trim().to_string();
        if interfaces.is_empty()
            && decisions.is_empty()
            && follow_ups.is_empty()
            && summary.is_empty()
        {
            return Err(TaskError::invalid(
                "handoff note cannot be empty: provide at least one of interfaces, decisions, \
                 followUps or summary",
            ));
        }

        let tx = self.write_tx()?;
        let id = store::resolve_ref(&tx, task_ref)?;
        let current = load_live(&tx, &id, live)?;
        require_own_claim(&current, &me)?;
        store::check_version(&current, input.version)?;

        let (land_commit, land_touched_raw): (Option<String>, Option<String>) = tx.query_row(
            "SELECT land_commit, land_touched_files FROM tasks WHERE id = ?1",
            rusqlite::params![&id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let touched_files: Vec<String> = land_touched_raw
            .map(|raw| serde_json::from_str(&raw).map_err(TaskError::storage))
            .transpose()?
            .unwrap_or_default();

        let now = store::now();
        let note = HandoffNote {
            commit: land_commit,
            interfaces,
            decisions,
            touched_files,
            follow_ups,
            summary,
            at: now.clone(),
        };
        let note_json = serde_json::to_string(&note).map_err(TaskError::storage)?;
        tx.execute(
            "UPDATE tasks SET handoff_note = ?2, updated_at = ?3, version = version + 1 WHERE id = ?1",
            rusqlite::params![&id, note_json, now],
        )?;
        let changes = [store::change(
            "handoff",
            current
                .handoff_note
                .as_ref()
                .map_or(Value::Null, |h| json!(h)),
            json!(&note),
        )];
        store::append_history(&tx, &id, HistoryAction::Updated, &actor, &changes, &now)?;
        let mut changed = vec![id.clone()];
        for c in &input.contracts {
            if let Some(dependent) =
                super::contracts::handoff_contract_in(&tx, &actor, &id, &c.dependent, &c.contract)?
            {
                changed.push(dependent);
            }
        }
        let updated = load_live(&tx, &id, live)?;
        let keys = key_index(&tx)?;
        tx.commit()?;
        Ok(AgentWrite {
            value: row(&updated, &keys, &me),
            changed,
            finished: Vec::new(),
        })
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHandoff {
    pub version: i64,
    #[serde(default)]
    pub interfaces: String,
    #[serde(default)]
    pub decisions: String,
    #[serde(default)]
    pub follow_ups: String,
    #[serde(default)]
    pub summary: String,
    /// Contracts this task owes its dependents that the work changed (BOR-242).
    #[serde(default)]
    pub contracts: Vec<AgentHandoffContract>,
}

/// The new text of the contract on `dependent ← this task`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHandoffContract {
    pub dependent: String,
    pub contract: String,
}

/// `task_contract`: state (or clear, with no `contract`) what the task
/// expects from `blocker`, at the task's version.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSetContract {
    pub version: i64,
    pub blocker: String,
    #[serde(default)]
    pub contract: Option<String>,
}

impl TaskStore {
    pub fn agent_contract(
        &mut self,
        session_id: &str,
        task_ref: &str,
        input: AgentSetContract,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentTaskRow>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let actor = session_actor(&me);
        let tx = self.write_tx()?;
        let id = store::resolve_ref(&tx, task_ref)?;
        let blocker = store::resolve_ref(&tx, &input.blocker)?;
        let before = store::load_task(&tx, &id)?.version;
        super::contracts::set_contract_in(
            &tx,
            &actor,
            &id,
            Some(input.version),
            &blocker,
            input.contract.as_deref(),
        )?;
        let updated = load_live(&tx, &id, live)?;
        let keys = key_index(&tx)?;
        tx.commit()?;
        Ok(AgentWrite {
            changed: if updated.version != before {
                vec![id]
            } else {
                Vec::new()
            },
            value: row(&updated, &keys, &me),
            finished: Vec::new(),
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAckSpec {
    pub version: i64,
    pub revision: i64,
    pub verdict: super::spec::SpecVerdict,
    #[serde(default)]
    pub reason: Option<String>,
}

impl Default for AgentAckSpec {
    fn default() -> Self {
        Self {
            version: 0,
            revision: 0,
            verdict: super::spec::SpecVerdict::Unaffected,
            reason: None,
        }
    }
}

impl TaskStore {
    pub fn agent_ack_spec(
        &mut self,
        session_id: &str,
        task_ref: &str,
        input: AgentAckSpec,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentTaskRow>, TaskError> {
        let me = check_session(session_id)?.to_string();
        let actor = session_actor(&me);
        let tx = self.write_tx()?;
        let id = store::resolve_ref(&tx, task_ref)?;
        let current = load_live(&tx, &id, live)?;
        require_own_claim(&current, &me)?;
        let (_task, changed) = super::spec::ack_spec_in(
            &tx,
            &actor,
            &id,
            input.version,
            input.revision,
            input.verdict,
            input.reason.as_deref(),
        )?;
        let updated = load_live(&tx, &id, live)?;
        let keys = key_index(&tx)?;
        tx.commit()?;
        Ok(AgentWrite {
            value: row(&updated, &keys, &me),
            changed,
            finished: Vec::new(),
        })
    }
}

/// `task_scope`: the area (paths, directories, `prefix*` globs) the session
/// expects to change. Part of its effective scope (BOR-245).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentScope {
    #[serde(default)]
    pub area: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentScopeRow {
    pub key: String,
    pub declared: Vec<String>,
    pub observed: Vec<String>,
}

/// Entries one declared area may hold.
pub const MAX_SCOPE_ENTRIES: usize = 64;

fn normalize_area(area: Vec<String>) -> Result<Vec<String>, TaskError> {
    let mut out: Vec<String> = Vec::new();
    for raw in area {
        let entry = raw.trim().trim_start_matches("./").to_string();
        if entry.is_empty() {
            continue;
        }
        if entry.starts_with('/') || entry.split('/').any(|part| part == "..") {
            return Err(TaskError::invalid(format!(
                "scope entries are paths relative to the worktree: {entry}"
            )));
        }
        if !out.contains(&entry) {
            out.push(entry);
        }
    }
    if out.len() > MAX_SCOPE_ENTRIES {
        return Err(TaskError::invalid(format!(
            "a scope holds at most {MAX_SCOPE_ENTRIES} entries"
        )));
    }
    Ok(out)
}

impl TaskStore {
    pub fn agent_scope(
        &mut self,
        session_id: &str,
        task_ref: &str,
        input: AgentScope,
        live: &dyn SessionLiveness,
    ) -> Result<AgentWrite<AgentScopeRow>, TaskError> {
        use rusqlite::OptionalExtension;
        let me = check_session(session_id)?.to_string();
        let area = normalize_area(input.area)?;
        let tx = self.write_tx()?;
        let id = store::resolve_ref(&tx, task_ref)?;
        let current = load_live(&tx, &id, live)?;
        require_own_claim(&current, &me)?;
        let observed: Option<Option<String>> = tx
            .query_row(
                "SELECT observed_files FROM task_worktrees WHERE task_id = ?1 AND session_id = ?2",
                rusqlite::params![&id, &me],
                |r| r.get(0),
            )
            .optional()?;
        let Some(observed) = observed else {
            return Err(TaskError::invalid(format!(
                "{} has no task worktree for this session",
                current.key
            )));
        };
        let area_json = serde_json::to_string(&area).map_err(TaskError::storage)?;
        tx.execute(
            "UPDATE task_worktrees SET declared_area = ?1 WHERE task_id = ?2",
            rusqlite::params![area_json, &id],
        )?;
        tx.commit()?;
        Ok(AgentWrite {
            value: AgentScopeRow {
                key: current.key,
                declared: area,
                observed: observed
                    .and_then(|raw| serde_json::from_str(&raw).ok())
                    .unwrap_or_default(),
            },
            changed: Vec::new(),
            finished: Vec::new(),
        })
    }
}
