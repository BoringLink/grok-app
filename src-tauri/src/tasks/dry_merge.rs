//! Dry merges (BOR-249, ADR 0010): at turn boundaries the host merges the
//! running task branches pairwise, and each against its base, without
//! touching any checkout (`git merge-tree --write-tree`). Two sessions whose
//! branches would conflict are told before either lands; a branch that
//! conflicts with its base is told before `task_land` refuses it. This also
//! covers scope drift neither session declared.
//!
//! Bounded: a project is merged at most once per [`PASS_INTERVAL`], a pair
//! is merged again only when one of its heads moved, and a pass runs at most
//! [`MAX_MERGES_PER_PASS`] merges (the rest wait for the next pass). A
//! conflict is told once per pair of heads: again only after a branch moved.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;

use super::land::branch_commit;
use super::notice_i18n::NoticeKey;
use super::notify::{push_notice_in, NoticeLine, RunningTaskSession};
use super::store::{self, TaskStore};
use super::types::*;
use super::ProjectTasks;

pub const PASS_INTERVAL: Duration = Duration::from_secs(60);
pub const MAX_MERGES_PER_PASS: usize = 40;
const MAX_FILES_IN_LINE: usize = 5;

/// Files a merge of `a` into `b` would conflict on (empty when it is
/// clean); `Err` when git could not merge at all.
pub fn merge_conflicts(repo: &str, a: &str, b: &str) -> Result<Vec<String>, String> {
    let out = crate::process_util::command("git")
        .args([
            "-C",
            repo,
            "merge-tree",
            "--write-tree",
            "--name-only",
            "--no-messages",
        ])
        .args([a, b])
        .output()
        .map_err(|e| format!("git did not run: {e}"))?;
    match out.status.code() {
        Some(0) => Ok(Vec::new()),
        Some(1) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if stdout.trim().is_empty() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            let mut files: Vec<String> = stdout
                .lines()
                .skip(1)
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(String::from)
                .collect();
            files.sort();
            files.dedup();
            Ok(files)
        }
        _ => Err(String::from_utf8_lossy(&out.stderr).trim().to_string()),
    }
}

/// One running branch the pass merges.
#[derive(Debug, Clone)]
struct Branch {
    session: RunningTaskSession,
    head: String,
    base_branch: String,
    base_head: Option<String>,
}

/// A merge the pass ran: `other` is a task key or, against the base, `None`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DryConflict {
    pub task_id: String,
    pub key: String,
    pub other_task_id: Option<String>,
    pub other: Option<String>,
    pub files: Vec<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct DryMergeReport {
    pub merges: usize,
    /// Conflicts told for the first time.
    pub told: Vec<DryConflict>,
}

#[derive(Default)]
struct ProjectState {
    last_pass: Option<Instant>,
    /// Pair (task, other task or "") → the heads it was last merged at.
    merged: HashMap<(String, String), (String, String)>,
}

static STATE: LazyLock<Mutex<HashMap<String, ProjectState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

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

impl TaskStore {
    /// Tells the sessions of `conflict` and records it; `false` when it was
    /// already told at these `heads`.
    fn record_dry_conflict(
        &mut self,
        conflict: &DryConflict,
        heads: &(String, String),
        sessions: &[(&str, &str, NoticeLine)],
    ) -> Result<bool, TaskError> {
        let dedup = format!(
            "dry:{}:{}:{}:{}",
            conflict.task_id,
            conflict.other_task_id.as_deref().unwrap_or("base"),
            heads.0,
            heads.1
        );
        let tx = self.write_tx()?;
        let mut told = false;
        for (session_id, task_id, line) in sessions {
            told |= push_notice_in(&tx, session_id, Some(task_id), line, &dedup)?;
        }
        if told {
            let payload = json!({
                "task": conflict.key,
                "other": conflict.other,
                "files": conflict.files,
            });
            store::append_ledger(
                &tx,
                Some(&conflict.task_id),
                "dry_merge_conflict",
                &store::actor_json(&Actor::User)?,
                &payload.to_string(),
                &store::now(),
            )?;
        }
        tx.commit()?;
        Ok(told)
    }
}

impl ProjectTasks {
    /// One dry-merge pass for this project at `now` (the notice loop calls
    /// it every tick; it does nothing until [`PASS_INTERVAL`] has passed).
    pub fn dry_merge_pass(&self, now: Instant) -> Result<DryMergeReport, TaskError> {
        {
            let mut all = STATE.lock().unwrap_or_else(|e| e.into_inner());
            let state = all.entry(self.key.clone()).or_default();
            if state
                .last_pass
                .is_some_and(|at| now.duration_since(at) < PASS_INTERVAL)
            {
                return Ok(DryMergeReport::default());
            }
            state.last_pass = Some(now);
        }
        let live = &self.live;
        let sessions: Vec<RunningTaskSession> = self
            .running_task_sessions()?
            .into_iter()
            .filter(|s| live(&s.session_id))
            .collect();
        let mut branches = Vec::new();
        for session in sessions {
            let Some(worktree) = self.task_worktree(&session.task_id)? else {
                continue;
            };
            let Some(head) = branch_commit(&self.project_path, &worktree.branch) else {
                continue;
            };
            let base_head = branch_commit(&self.project_path, &worktree.base_branch);
            branches.push(Branch {
                session,
                head,
                base_branch: worktree.base_branch,
                base_head,
            });
        }

        // Every merge due, against the base first.
        let mut due: Vec<(usize, Option<usize>)> = (0..branches.len()).map(|i| (i, None)).collect();
        for i in 0..branches.len() {
            for j in i + 1..branches.len() {
                due.push((i, Some(j)));
            }
        }
        let mut report = DryMergeReport::default();
        for (i, j) in due {
            if report.merges >= MAX_MERGES_PER_PASS {
                break;
            }
            let a = &branches[i];
            let (other_id, other_head) = match j {
                Some(j) => (
                    branches[j].session.task_id.clone(),
                    Some(branches[j].head.clone()),
                ),
                None => (String::new(), a.base_head.clone()),
            };
            let Some(other_head) = other_head else {
                continue;
            };
            let pair = (a.session.task_id.clone(), other_id);
            let heads = (a.head.clone(), other_head.clone());
            {
                let mut all = STATE.lock().unwrap_or_else(|e| e.into_inner());
                let state = all.entry(self.key.clone()).or_default();
                if state.merged.get(&pair) == Some(&heads) {
                    continue;
                }
                state.merged.insert(pair, heads.clone());
            }
            report.merges += 1;
            let files = match merge_conflicts(&self.project_path, &a.head, &other_head) {
                Ok(files) => files,
                Err(error) => {
                    tracing::warn!(target: "tasks", "dry merge of {} skipped: {error}", a.session.key);
                    continue;
                }
            };
            if files.is_empty() {
                continue;
            }
            let shown = files_arg(&files);
            let (conflict, lines) = match j {
                Some(j) => {
                    let b = &branches[j];
                    let conflict = DryConflict {
                        task_id: a.session.task_id.clone(),
                        key: a.session.key.clone(),
                        other_task_id: Some(b.session.task_id.clone()),
                        other: Some(b.session.key.clone()),
                        files,
                    };
                    let line_for = |other: &str| {
                        NoticeLine::new(
                            NoticeKey::DryMergePair,
                            &[("task", other), ("files", &shown)],
                        )
                    };
                    let lines = vec![
                        (
                            a.session.session_id.as_str(),
                            a.session.task_id.as_str(),
                            line_for(&b.session.key),
                        ),
                        (
                            b.session.session_id.as_str(),
                            b.session.task_id.as_str(),
                            line_for(&a.session.key),
                        ),
                    ];
                    (conflict, lines)
                }
                None => {
                    let conflict = DryConflict {
                        task_id: a.session.task_id.clone(),
                        key: a.session.key.clone(),
                        other_task_id: None,
                        other: None,
                        files,
                    };
                    let line = NoticeLine::new(
                        NoticeKey::DryMergeBase,
                        &[
                            ("key", a.session.key.as_str()),
                            ("base", a.base_branch.as_str()),
                            ("files", &shown),
                        ],
                    );
                    let lines = vec![(
                        a.session.session_id.as_str(),
                        a.session.task_id.as_str(),
                        line,
                    )];
                    (conflict, lines)
                }
            };
            if self
                .lock()?
                .record_dry_conflict(&conflict, &heads, &lines)?
            {
                report.told.push(conflict);
            }
        }
        Ok(report)
    }
}
