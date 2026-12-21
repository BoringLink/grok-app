//! Wire and storage types of the project task store.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Longest accepted title, in characters.
pub const TITLE_MAX_CHARS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Backlog,
    Todo,
    InProgress,
    InReview,
    Done,
    Canceled,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Backlog => "backlog",
            Self::Todo => "todo",
            Self::InProgress => "in_progress",
            Self::InReview => "in_review",
            Self::Done => "done",
            Self::Canceled => "canceled",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Some(match raw {
            "backlog" => Self::Backlog,
            "todo" => Self::Todo,
            "in_progress" => Self::InProgress,
            "in_review" => Self::InReview,
            "done" => Self::Done,
            "canceled" => Self::Canceled,
            _ => return None,
        })
    }

    /// Done or canceled: no longer blocks anything and cannot be claimed.
    pub fn is_finished(self) -> bool {
        matches!(self, Self::Done | Self::Canceled)
    }
}

/// Who a task is assigned to. Assignment is not a claim: a session claims a
/// task when it starts executing it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Assignee {
    None,
    Human,
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
}

/// Who performed a write: the user through the UI, or an agent session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Actor {
    User,
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
}

/// Where a task came from. Only local tasks exist today.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskSource {
    Local,
}

impl TaskSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "local" => Some(Self::Local),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    /// Project-scoped short key, `T-{seq}`.
    pub key: String,
    pub seq: i64,
    pub title: String,
    pub status: TaskStatus,
    pub assignee: Assignee,
    pub source: TaskSource,
    pub external_id: Option<String>,
    pub created_by: Actor,
    pub created_at: String,
    pub updated_at: String,
    pub version: i64,
    /// One level only: a task with a parent has no children.
    pub parent_id: Option<String>,
    /// Ids of every blocker, finished or not, oldest relation first.
    pub blocked_by: Vec<String>,
    /// Contracts on the blocker edges that state one (BOR-242).
    #[serde(default)]
    pub contracts: Vec<EdgeContract>,
    /// Derived: some blocker is neither done nor canceled.
    pub blocked: bool,
    pub claim: Option<TaskClaim>,
    /// `landed` once `task_land` fast-forwarded the base branch to the task
    /// branch.
    pub land_state: Option<LandState>,
    /// What finishing the task left behind for the user to look at.
    pub cleanup: Option<CleanupState>,
    /// The task session's worktree branch, while one is recorded.
    pub worktree: Option<TaskBranch>,
    /// A session's statement that this task's breakdown is wrong (BOR-241).
    pub breakdown_flag: Option<BreakdownFlag>,
    /// Handoff note written at land time (BOR-239).
    pub handoff_note: Option<HandoffNote>,
    /// Spec section ids this task cites (BOR-238).
    #[serde(default)]
    pub spec_refs: Vec<String>,
    /// Spec revision this task was written against or last acknowledged.
    pub spec_revision: Option<i64>,
    /// True when a landed spec change modified a section cited by `spec_refs`.
    #[serde(default)]
    pub spec_drift: bool,
    /// The done task this one fixes (BOR-246); done tasks are never reopened.
    #[serde(default)]
    pub fixes: Option<String>,
}

/// What a task expects from one of its blockers: an interface, a file
/// format, a behavior (BOR-242). `changed_at` is set when the blocker's
/// handoff changed it and cleared when someone sets it again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeContract {
    pub blocker_id: String,
    pub contract: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed_at: Option<String>,
}

/// A handoff note written by the finishing session at land time (BOR-239).
/// `commit` and `touched_files` are filled in by the host from the actual land
/// diff when the task lands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffNote {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(default)]
    pub interfaces: String,
    #[serde(default)]
    pub decisions: String,
    #[serde(default)]
    pub touched_files: Vec<String>,
    #[serde(default)]
    pub follow_ups: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub summary: String,
    pub at: String,
}

/// A flagged breakdown: why it is wrong, and the re-plan task the flag
/// created (which blocks the task's unstarted dependents).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BreakdownFlag {
    pub reason: String,
    /// Key of the re-plan task (`T-n`).
    pub replan_key: String,
    pub at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LandState {
    Landed,
}

impl LandState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Landed => "landed",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        (raw == "landed").then_some(Self::Landed)
    }
}

/// Flags set by the cleanup that runs after a task with a task worktree is
/// finished; cleared when the task is reopened.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CleanupState {
    /// Canceled with commits the base branch does not have: worktree, branch,
    /// claim and session stay.
    KeptWorktree,
    /// Archiving the session or collecting its worktree / branch failed.
    Failed,
}

impl CleanupState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::KeptWorktree => "kept_worktree",
            Self::Failed => "failed",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Some(match raw {
            "kept_worktree" => Self::KeptWorktree,
            "failed" => Self::Failed,
            _ => return None,
        })
    }
}

/// The recorded task worktree as the UI needs it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskBranch {
    pub session_id: String,
    pub branch: String,
    pub base_branch: String,
}

impl Task {
    /// The ready rule (CONTEXT.md): unfinished, not assigned to a human, no
    /// unfinished blocker. Whether the task is already claimed is separate.
    pub fn is_ready(&self) -> bool {
        !self.status.is_finished() && self.assignee != Assignee::Human && !self.blocked
    }
}

/// A session's execution right over a task (ADR 0009).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskClaim {
    pub session_id: String,
    pub claimed_at: String,
    /// The claiming session has no live agent process; anyone may take over.
    /// Computed at read time, never stored.
    pub stale: bool,
}

/// Whether an App session still has a live agent process. Injected so the
/// claim rules stay testable without a session manager.
pub trait SessionLiveness {
    fn is_session_live(&self, session_id: &str) -> bool;
}

impl<F: Fn(&str) -> bool> SessionLiveness for F {
    fn is_session_live(&self, session_id: &str) -> bool {
        self(session_id)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewTask {
    pub title: String,
    #[serde(default)]
    pub status: Option<TaskStatus>,
    #[serde(default)]
    pub assignee: Option<Assignee>,
    #[serde(default)]
    pub spec_refs: Option<Vec<String>>,
    #[serde(default)]
    pub spec_revision: Option<i64>,
}

/// Fields to change; `None` leaves the field as is.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPatch {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub status: Option<TaskStatus>,
    #[serde(default)]
    pub assignee: Option<Assignee>,
    #[serde(default)]
    pub spec_refs: Option<Vec<String>>,
    #[serde(default)]
    pub spec_revision: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryAction {
    Created,
    Updated,
    Deleted,
    Claimed,
    Released,
    /// `task_land` fast-forwarded the base branch to the task branch.
    Landed,
    /// The task session was archived and its worktree collected.
    Archived,
}

impl HistoryAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Updated => "updated",
            Self::Deleted => "deleted",
            Self::Claimed => "claimed",
            Self::Released => "released",
            Self::Landed => "landed",
            Self::Archived => "archived",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Some(match raw {
            "created" => Self::Created,
            "updated" => Self::Updated,
            "deleted" => Self::Deleted,
            "claimed" => Self::Claimed,
            "released" => Self::Released,
            "landed" => Self::Landed,
            "archived" => Self::Archived,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldChange {
    pub field: String,
    pub from: Value,
    pub to: Value,
}

/// One append-only history row.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub task_id: String,
    pub action: HistoryAction,
    pub actor: Actor,
    pub changes: Vec<FieldChange>,
    pub at: String,
}

/// One entry of the project change record (ADR 0010). `kind` is the history
/// action for task writes (`created`, `landed`, …); `payload` holds the same
/// field changes the task history row carries.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(test), allow(dead_code))] // first callers: BOR-240 / BOR-243
pub struct LedgerEntry {
    pub seq: i64,
    pub task_id: Option<String>,
    pub kind: String,
    pub actor: Actor,
    pub payload: serde_json::Value,
    pub at: String,
}

/// A project's tasks, tagged with the store identity the change event carries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskList {
    pub project_key: String,
    pub project_path: String,
    pub tasks: Vec<Task>,
}

/// `tasks://changed` payload, emitted after every committed write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TasksChanged {
    pub project_key: String,
    pub project_path: String,
    pub task_ids: Vec<String>,
}

/// Typed store failure; serialized as `{ "code": "<snake_case>", … }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum TaskError {
    NotFound {
        id: String,
    },
    VersionConflict {
        id: String,
        expected: i64,
        actual: i64,
    },
    InvalidInput {
        message: String,
    },
    /// Another live session holds the claim (or, on release, the caller is
    /// not the claimant).
    AlreadyClaimed {
        id: String,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    /// Finished, assigned to a human, or blocked by unfinished tasks.
    NotReady {
        id: String,
        message: String,
    },
    Storage {
        message: String,
    },
    /// The caller may not do this (agents cannot delete; a session outside
    /// the project or an unknown session).
    Forbidden {
        message: String,
    },
    /// Agent Done gate: `review: "passed"` is missing.
    ReviewRequired {
        id: String,
        key: String,
    },
    /// Agent Done gate: finishing the task makes these tasks (`keys`) ready,
    /// and no live session claims them.
    ReadyUnclaimed {
        id: String,
        key: String,
        keys: Vec<String>,
    },
    /// Starting a task session needs a local git repository (the project is
    /// not one, or it is an SSH remote). Tasks themselves still work.
    NoGit {
        message: String,
    },
    /// No agent process slot, or the first turn did not start in time; the
    /// start was rolled back and can be retried.
    RetryLater {
        message: String,
    },
    /// A task session step (worktree, session record, first turn) failed;
    /// everything done before it was rolled back.
    StartFailed {
        message: String,
    },
    /// Land refused: the main checkout has uncommitted changes to tracked files.
    MainDirty {
        id: String,
        message: String,
    },
    /// Land refused: the task branch does not contain the base branch's
    /// current HEAD; merge the base branch again, then retry.
    BaseMoved {
        id: String,
        message: String,
    },
    /// Land refused for any other git reason (git's message included).
    Conflict {
        id: String,
        message: String,
    },
    /// The project spec moved past the session's pinned revision; acknowledge
    /// with `task_ack_spec` before landing or marking done (BOR-238).
    SpecChanged {
        id: String,
        pinned: i64,
        current: i64,
    },
    /// Not landed yet: another land runs or sessions queued earlier (BOR-247).
    /// The caller keeps working; the host tells it when to merge the base
    /// and call `task_land` again.
    LandQueued {
        id: String,
        key: String,
        /// 1 = next in line.
        position: usize,
        /// The task landing now or queued just ahead.
        behind: String,
    },
}

impl TaskError {
    /// The serialized `code`, for surfaces that map errors without serde.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound { .. } => "not_found",
            Self::VersionConflict { .. } => "version_conflict",
            Self::InvalidInput { .. } => "invalid_input",
            Self::AlreadyClaimed { .. } => "already_claimed",
            Self::NotReady { .. } => "not_ready",
            Self::Storage { .. } => "storage",
            Self::Forbidden { .. } => "forbidden",
            Self::ReviewRequired { .. } => "review_required",
            Self::ReadyUnclaimed { .. } => "ready_unclaimed",
            Self::NoGit { .. } => "no_git",
            Self::RetryLater { .. } => "retry_later",
            Self::StartFailed { .. } => "start_failed",
            Self::MainDirty { .. } => "main_dirty",
            Self::BaseMoved { .. } => "base_moved",
            Self::Conflict { .. } => "conflict",
            Self::SpecChanged { .. } => "spec_changed",
            Self::LandQueued { .. } => "land_queued",
        }
    }

    pub(crate) fn forbidden(message: impl Into<String>) -> Self {
        Self::Forbidden {
            message: message.into(),
        }
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::InvalidInput {
            message: message.into(),
        }
    }

    pub(crate) fn storage(message: impl fmt::Display) -> Self {
        Self::Storage {
            message: message.to_string(),
        }
    }

    pub(crate) fn no_git(message: impl Into<String>) -> Self {
        Self::NoGit {
            message: message.into(),
        }
    }

    pub(crate) fn retry_later(message: impl Into<String>) -> Self {
        Self::RetryLater {
            message: message.into(),
        }
    }

    pub(crate) fn start_failed(message: impl Into<String>) -> Self {
        Self::StartFailed {
            message: message.into(),
        }
    }
}

/// The worktree a task session was started in, recorded with its claim so
/// landing knows which branch to fast-forward onto which base.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskWorktree {
    pub task_id: String,
    pub session_id: String,
    pub worktree_path: String,
    pub branch: String,
    /// The main checkout's branch (or commit) the task branch started from.
    pub base_branch: String,
    pub created_at: String,
    /// Created by `task_start_session`; only such a worktree and its session
    /// are archived and collected by finish cleanup.
    pub owned: bool,
}

/// One claim as the sidebar shows it: which task a session executes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTaskClaim {
    pub project_path: String,
    pub session_id: String,
    pub task_id: String,
    pub key: String,
    pub title: String,
    pub status: TaskStatus,
}

impl fmt::Display for TaskError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound { id } => write!(f, "task not found: {id}"),
            Self::VersionConflict {
                id,
                expected,
                actual,
            } => write!(
                f,
                "task {id} changed: expected version {expected}, found {actual}"
            ),
            Self::InvalidInput { message } => write!(f, "invalid input: {message}"),
            Self::AlreadyClaimed { id, session_id } => {
                write!(f, "task {id} is claimed by session {session_id}")
            }
            Self::NotReady { id, message } => write!(f, "task {id} is not ready: {message}"),
            Self::Storage { message } => write!(f, "task storage error: {message}"),
            Self::Forbidden { message } => write!(f, "forbidden: {message}"),
            Self::ReviewRequired { key, .. } => write!(
                f,
                "{key} cannot be done without review: \"passed\"; run a Reviewer subagent first"
            ),
            Self::ReadyUnclaimed { key, keys, .. } => write!(
                f,
                "finishing {key} makes {} ready, but no live session claims them; \
                 start or ensure a session claims each of them, then retry",
                keys.join(", ")
            ),
            Self::NoGit { message } => write!(f, "no git repository: {message}"),
            Self::RetryLater { message } => write!(f, "retry later: {message}"),
            Self::StartFailed { message } => write!(f, "task session not started: {message}"),
            Self::MainDirty { message, .. } => write!(f, "not landed (main_dirty): {message}"),
            Self::BaseMoved { message, .. } => write!(f, "not landed (base_moved): {message}"),
            Self::Conflict { message, .. } => write!(f, "not landed (conflict): {message}"),
            Self::SpecChanged {
                pinned, current, ..
            } => write!(
                f,
                "spec moved from revision {pinned} to {current}; call task_ack_spec with a \
                 verdict before landing or marking done"
            ),
            Self::LandQueued {
                key,
                position,
                behind,
                ..
            } => write!(
                f,
                "{key} is number {position} in the land queue, behind {behind}; nothing was \
                 landed. Keep working: when it is your turn the host tells you the new base \
                 commit, then merge the base branch and call task_land again"
            ),
        }
    }
}

impl std::error::Error for TaskError {}

impl From<rusqlite::Error> for TaskError {
    fn from(error: rusqlite::Error) -> Self {
        Self::storage(error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn every_error_code() -> Vec<&'static str> {
        // A new variant breaks this match; add a sample of it below too.
        fn _listed(error: &TaskError) {
            match error {
                TaskError::NotFound { .. }
                | TaskError::VersionConflict { .. }
                | TaskError::InvalidInput { .. }
                | TaskError::AlreadyClaimed { .. }
                | TaskError::NotReady { .. }
                | TaskError::Storage { .. }
                | TaskError::Forbidden { .. }
                | TaskError::ReviewRequired { .. }
                | TaskError::ReadyUnclaimed { .. }
                | TaskError::NoGit { .. }
                | TaskError::RetryLater { .. }
                | TaskError::StartFailed { .. }
                | TaskError::MainDirty { .. }
                | TaskError::BaseMoved { .. }
                | TaskError::Conflict { .. }
                | TaskError::SpecChanged { .. }
                | TaskError::LandQueued { .. } => {}
            }
        }
        let id = || "a".to_string();
        let m = || "m".to_string();
        [
            TaskError::NotFound { id: id() },
            TaskError::VersionConflict {
                id: id(),
                expected: 1,
                actual: 2,
            },
            TaskError::InvalidInput { message: m() },
            TaskError::AlreadyClaimed {
                id: id(),
                session_id: id(),
            },
            TaskError::NotReady {
                id: id(),
                message: m(),
            },
            TaskError::Storage { message: m() },
            TaskError::Forbidden { message: m() },
            TaskError::ReviewRequired {
                id: id(),
                key: id(),
            },
            TaskError::ReadyUnclaimed {
                id: id(),
                key: id(),
                keys: Vec::new(),
            },
            TaskError::NoGit { message: m() },
            TaskError::RetryLater { message: m() },
            TaskError::StartFailed { message: m() },
            TaskError::MainDirty {
                id: id(),
                message: m(),
            },
            TaskError::BaseMoved {
                id: id(),
                message: m(),
            },
            TaskError::Conflict {
                id: id(),
                message: m(),
            },
            TaskError::SpecChanged {
                id: id(),
                pinned: 1,
                current: 2,
            },
            TaskError::LandQueued {
                id: id(),
                key: id(),
                position: 1,
                behind: id(),
            },
        ]
        .iter()
        .map(|error| {
            let tag = serde_json::to_value(error).unwrap()["code"].clone();
            assert_eq!(tag, error.code(), "serde tag and code() disagree");
            error.code()
        })
        .collect()
    }

    /// `TASK_ERROR_CODES` in `src/lib/projectTasks.ts`.
    fn ts_error_codes() -> Vec<&'static str> {
        const TS: &str = include_str!("../../../src/lib/projectTasks.ts");
        TS.split_once("export const TASK_ERROR_CODES = [")
            .and_then(|(_, tail)| tail.split_once("] as const;"))
            .expect("projectTasks.ts declares TASK_ERROR_CODES")
            .0
            .split(',')
            .map(|item| item.trim().trim_matches('"'))
            .filter(|item| !item.is_empty())
            .collect()
    }

    #[test]
    fn ts_error_codes_are_the_host_codes_minus_agent_only_ones() {
        let rust = every_error_code();
        let ts = ts_error_codes();
        for code in &ts {
            assert!(rust.contains(code), "TS lists unknown host code {code}");
        }
        let agent_only: Vec<_> = rust
            .iter()
            .filter(|code| !ts.contains(code))
            .copied()
            .collect();
        assert_eq!(
            agent_only,
            [
                "review_required",
                "ready_unclaimed",
                "main_dirty",
                "base_moved",
                "conflict",
                "spec_changed",
                "land_queued"
            ],
            "a new host code must be added to TASK_ERROR_CODES (and the Tasks tab) or listed here"
        );
    }
}
