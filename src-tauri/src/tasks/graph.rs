//! Agents reshape the task graph instead of following a fixed plan (ADR 0010,
//! BOR-241): split a task into subtasks, add a follow-up task, flag that a
//! breakdown is wrong. Each operation is one version-checked write in one
//! IMMEDIATE transaction. A refusal writes nothing, and every row it writes
//! adds a change-record entry through the helpers it calls.

use rusqlite::{params, Transaction};
use serde::Serialize;
use serde_json::{json, Value};

use super::store::{
    add_blocker_in, append_history, bump, change, check_version, create_in, ids_where, load_task,
    now,
};
use super::types::*;

/// Longest reason a breakdown flag may carry.
const MAX_FLAG_REASON: usize = 500;

/// What a split produced: the original (still claimed by its session, now
/// the parent) and the new subtasks.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Split {
    pub parent: Task,
    pub children: Vec<Task>,
}

/// The new follow-up task and the task it waits for.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowUp {
    pub follows: Task,
    pub task: Task,
}

/// A flagged breakdown: the flagged task, its re-plan task, and the unstarted
/// dependents the re-plan task now blocks.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlaggedBreakdown {
    pub task: Task,
    pub replan: Task,
    pub blocked: Vec<Task>,
}

/// Splits open top-level task `id` into `subtasks`.
///
/// The subtasks are children of `id` and inherit its unfinished blockers.
/// `id` keeps its claim, its own blockers, and the dependents that wait on
/// it, so none are orphaned. Only one level of parents is allowed.
pub(super) fn split_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    id: &str,
    expected_version: i64,
    subtasks: Vec<NewTask>,
) -> Result<Split, TaskError> {
    if subtasks.is_empty() {
        return Err(TaskError::invalid("a split needs at least one subtask"));
    }
    let current = load_task(tx, id)?;
    check_version(&current, expected_version)?;
    if is_finished(current.status) {
        return Err(TaskError::invalid(format!(
            "{} is {}; only open tasks are split",
            current.key,
            current.status.as_str()
        )));
    }
    if current.parent_id.is_some() {
        return Err(TaskError::invalid(format!(
            "{} is a subtask; parents are one level deep",
            current.key
        )));
    }

    let mut inherited = Vec::new();
    for blocker_id in &current.blocked_by {
        if !is_finished(load_task(tx, blocker_id)?.status) {
            inherited.push(blocker_id.clone());
        }
    }

    let mut child_ids = Vec::new();
    for input in subtasks {
        let child = create_in(tx, actor, input)?;
        super::store::set_parent_in(tx, actor, &child.id, None, Some(id))?;
        for blocker_id in &inherited {
            add_blocker_in(tx, actor, &child.id, None, blocker_id)?;
        }
        child_ids.push(child.id);
    }

    let at = now();
    let keys: Vec<String> = child_ids
        .iter()
        .map(|child| load_task(tx, child).map(|t| t.key))
        .collect::<Result<_, _>>()?;
    bump(tx, id, &at)?;
    append_history(
        tx,
        id,
        HistoryAction::Updated,
        actor,
        &[change("children", Value::Null, json!(keys))],
        &at,
    )?;

    Ok(Split {
        parent: load_task(tx, id)?,
        children: child_ids
            .iter()
            .map(|child| load_task(tx, child))
            .collect::<Result<_, _>>()?,
    })
}

/// Creates `input` as a task that waits for `from_id`, so it is claimable
/// only once `from_id` is done (or canceled).
pub(super) fn follow_up_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    from_id: &str,
    expected_version: i64,
    input: NewTask,
) -> Result<FollowUp, TaskError> {
    let from = load_task(tx, from_id)?;
    check_version(&from, expected_version)?;
    if from.status == TaskStatus::Canceled {
        return Err(TaskError::invalid(format!(
            "{} is canceled; nothing follows a canceled task",
            from.key
        )));
    }
    let task = create_in(tx, actor, input)?;
    add_blocker_in(tx, actor, &task.id, None, from_id)?;
    Ok(FollowUp {
        follows: load_task(tx, from_id)?,
        task: load_task(tx, &task.id)?,
    })
}

/// Flags `id`'s breakdown as wrong. Creates a re-plan task that blocks the
/// unstarted dependents of `id` (status backlog or todo, no claim). Dependents
/// already started are left alone and are told through their claims.
pub(super) fn flag_breakdown_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    id: &str,
    expected_version: i64,
    reason: &str,
) -> Result<FlaggedBreakdown, TaskError> {
    let reason = reason.trim();
    if reason.is_empty() {
        return Err(TaskError::invalid("say why the breakdown is wrong"));
    }
    if reason.chars().count() > MAX_FLAG_REASON {
        return Err(TaskError::invalid(format!(
            "the reason is at most {MAX_FLAG_REASON} characters"
        )));
    }
    let current = load_task(tx, id)?;
    check_version(&current, expected_version)?;
    if is_finished(current.status) {
        return Err(TaskError::invalid(format!(
            "{} is {}; a finished breakdown is not flagged",
            current.key,
            current.status.as_str()
        )));
    }
    if let Some(flag) = &current.breakdown_flag {
        return Err(TaskError::invalid(format!(
            "{} already has a flagged breakdown; its re-plan task is {}",
            current.key, flag.replan_key
        )));
    }

    let replan = create_in(
        tx,
        actor,
        NewTask {
            title: format!("Re-plan {}", current.key),
            status: None,
            assignee: None,
        },
    )?;
    let dependents = ids_where(
        tx,
        "SELECT b.task_id FROM task_blockers b JOIN tasks t ON t.id = b.task_id \
         WHERE b.blocker_id = ?1 AND t.status IN ('backlog', 'todo') \
         AND t.claim_session_id IS NULL ORDER BY t.seq",
        id,
    )?;
    for dependent in &dependents {
        add_blocker_in(tx, actor, dependent, None, &replan.id)?;
    }

    let at = now();
    let flag = BreakdownFlag {
        reason: reason.to_string(),
        replan_key: replan.key.clone(),
        at: at.clone(),
    };
    let flag_json = serde_json::to_string(&flag).map_err(TaskError::storage)?;
    tx.execute(
        "UPDATE tasks SET breakdown_flag = ?2 WHERE id = ?1",
        params![id, flag_json],
    )?;
    bump(tx, id, &at)?;
    append_history(
        tx,
        id,
        HistoryAction::Updated,
        actor,
        &[change("breakdownFlag", Value::Null, json!(flag))],
        &at,
    )?;

    Ok(FlaggedBreakdown {
        task: load_task(tx, id)?,
        replan: load_task(tx, &replan.id)?,
        blocked: dependents
            .iter()
            .map(|dependent| load_task(tx, dependent))
            .collect::<Result<_, _>>()?,
    })
}

fn is_finished(status: TaskStatus) -> bool {
    matches!(status, TaskStatus::Done | TaskStatus::Canceled)
}
