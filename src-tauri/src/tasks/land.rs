//! Landing a task branch (ADR 0009): the host fast-forwards the base branch
//! to the task branch the task session already merged the base into.
//!
//! Lands of one project run one at a time under a per-project async lock;
//! projects never wait on each other. The store lock is held only to check
//! the claim and to record the result, never during git. Git runs as argv
//! against the main checkout: never a push, never a force.
//!
//! Refusals are typed: `main_dirty` (tracked changes in the main checkout),
//! `base_moved` (the task branch lacks the base branch's current HEAD) and
//! `conflict` (any other git reason, git's message included).

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Instant;

use rusqlite::params;
use serde::Serialize;
use serde_json::{json, Value};

use super::land_queue::{self, Admission, QueueEntry};
use super::store::{self, TaskStore};
use super::types::*;
use super::ProjectTasks;

static LAND_LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn land_lock(project_key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut locks = LAND_LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    locks.entry(project_key.to_string()).or_default().clone()
}

/// A successful land.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Landed {
    pub task: Task,
    /// The base branch's new HEAD (the task branch's HEAD).
    pub commit: String,
    pub branch: String,
    pub base_branch: String,
    pub touched_files: Vec<String>,
}

/// Why git would not fast-forward; the task id is added by the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LandRefusal {
    MainDirty(String),
    BaseMoved(String),
    Conflict(String),
}

impl LandRefusal {
    fn into_error(self, id: &str) -> TaskError {
        let id = id.to_string();
        match self {
            Self::MainDirty(message) => TaskError::MainDirty { id, message },
            Self::BaseMoved(message) => TaskError::BaseMoved { id, message },
            Self::Conflict(message) => TaskError::Conflict { id, message },
        }
    }
}

impl TaskStore {
    /// What `session_id` may land for `id`: the task must be claimed by that
    /// session, `in_review`, and have that session's task worktree recorded.
    pub fn land_target(
        &self,
        session_id: &str,
        task_ref: &str,
        live: &dyn SessionLiveness,
    ) -> Result<(Task, TaskWorktree), TaskError> {
        let id = store::resolve_ref(self.conn(), task_ref)?;
        let mut one = [store::load_task(self.conn(), &id)?];
        store::annotate_stale(&mut one, live);
        let [task] = one;
        match &task.claim {
            Some(claim) if claim.session_id == session_id => {}
            Some(claim) => {
                return Err(TaskError::AlreadyClaimed {
                    id,
                    session_id: claim.session_id.clone(),
                })
            }
            None => {
                return Err(TaskError::forbidden(format!(
                    "{} is not claimed by this session; only its claimant lands it",
                    task.key
                )))
            }
        }
        if task.status != TaskStatus::InReview {
            return Err(TaskError::invalid(format!(
                "{} is {}; set it to in_review (and pass review) before landing",
                task.key,
                task.status.as_str()
            )));
        }
        let worktree = self
            .task_worktree(&id)?
            .filter(|wt| wt.session_id == session_id)
            .ok_or_else(|| {
                TaskError::invalid(format!(
                    "{} has no task worktree of this session to land; only sessions started \
                     with task_start_session land a branch",
                    task.key
                ))
            })?;
        super::spec::check_spec_ack_in(self.conn(), &id)?;
        Ok((task, worktree))
    }

    /// Records a land: `land_state = landed`, the landed commit and diff's
    /// touched files, and a `landed` history row. If a handoff note already
    /// exists, its commit and touched files are updated from the land diff.
    pub fn mark_landed(
        &mut self,
        actor: &Actor,
        id: &str,
        commit: &str,
        worktree: &TaskWorktree,
        touched_files: &[String],
    ) -> Result<Task, TaskError> {
        let tx = self.write_tx()?;
        let current = store::load_task(&tx, id)?;
        let now = store::now();
        let touched_json = serde_json::to_string(touched_files).map_err(TaskError::storage)?;
        let updated_handoff = current
            .handoff_note
            .clone()
            .map(|mut note| {
                note.commit = Some(commit.to_string());
                note.touched_files = touched_files.to_vec();
                serde_json::to_string(&note).map_err(TaskError::storage)
            })
            .transpose()?;
        tx.execute(
            "UPDATE tasks SET land_state = ?2, land_commit = ?3, land_touched_files = ?4, \
             handoff_note = COALESCE(?5, handoff_note), updated_at = ?6, version = version + 1 \
             WHERE id = ?1",
            params![
                id,
                LandState::Landed.as_str(),
                commit,
                touched_json,
                updated_handoff,
                now
            ],
        )?;
        let changes = [store::change(
            "land",
            current.land_state.map_or(Value::Null, |s| json!(s)),
            json!({
                "commit": commit,
                "branch": worktree.branch,
                "base": worktree.base_branch,
                "touchedFiles": touched_files,
            }),
        )];
        store::append_history(&tx, id, HistoryAction::Landed, actor, &changes, &now)?;
        let task = store::load_task(&tx, id)?;
        tx.commit()?;
        Ok(task)
    }
}

/// Runs `read` on a blocking thread while holding the project's land lock.
/// A land moves the base branch and writes its change-record entry under
/// this lock, so what `read` sees together (a sequence number and the base
/// commit it corresponds to) cannot be split by a land (ADR 0010).
pub(super) async fn read_under_land_lock<T: Send + 'static>(
    tasks: &ProjectTasks,
    read: impl FnOnce() -> T + Send + 'static,
) -> Result<T, TaskError> {
    let lock = land_lock(&tasks.key);
    let _held = lock.lock().await;
    tauri::async_runtime::spawn_blocking(read)
        .await
        .map_err(TaskError::storage)
}

/// `task_land` for `session_id`: check, queue (BOR-247), fast-forward,
/// record. One land per project at a time; a call that would wait gets
/// `land_queued` at once. The caller announces the change.
pub async fn land_task(
    tasks: &ProjectTasks,
    session_id: &str,
    task_ref: &str,
) -> Result<Landed, TaskError> {
    let session_id = session_id.trim().to_string();
    // A call that could never land is refused, not queued.
    let (t, sid, r) = (tasks.clone(), session_id.clone(), task_ref.to_string());
    let (task, _) = tauri::async_runtime::spawn_blocking(move || t.land_target(&sid, &r))
        .await
        .map_err(TaskError::storage)??;
    let me = QueueEntry::new(&session_id, &task.id, &task.key);
    let (admission, dropped) = {
        let live = &tasks.live;
        let mut all = land_queue::queues();
        let queue = all.entry(tasks.key.clone()).or_default();
        let dropped = queue.prune(Instant::now(), &|s: &str| live(s));
        (queue.admit(me.clone()), dropped)
    };
    match admission {
        Admission::Go => {}
        Admission::Running => {
            record_queue(tasks, None, dropped, Vec::new(), None).await;
            return Err(TaskError::retry_later(format!(
                "{} is landing right now; wait for that result",
                task.key
            )));
        }
        Admission::Queued {
            position,
            behind,
            fresh,
        } => {
            let queued = fresh.then(|| (me, position, behind.clone()));
            record_queue(tasks, queued, dropped, Vec::new(), None).await;
            return Err(TaskError::LandQueued {
                id: task.id,
                key: task.key,
                position,
                behind,
            });
        }
    }

    let result = land_now(tasks, &session_id, task_ref).await;
    let tells = {
        let mut all = land_queue::queues();
        let tells = all
            .get_mut(&tasks.key)
            .map(|q| q.finish(&task.id, result.is_ok(), Instant::now()))
            .unwrap_or_default();
        if all.get(&tasks.key).is_some_and(|q| q.is_empty()) {
            all.remove(&tasks.key);
        }
        tells
    };
    let base = result.as_ref().ok().map(|landed| {
        (
            landed.task.id.clone(),
            landed.task.key.clone(),
            landed.commit.clone(),
            landed.base_branch.clone(),
        )
    });
    record_queue(tasks, None, dropped, tells, base).await;
    result
}

/// Queue bookkeeping in the store; a failure is logged, never the land's result.
async fn record_queue(
    tasks: &ProjectTasks,
    queued: Option<(QueueEntry, usize, String)>,
    dropped: Vec<(QueueEntry, land_queue::DropReason)>,
    tells: Vec<land_queue::Tell>,
    landed: Option<(String, String, String, String)>,
) {
    if queued.is_none() && dropped.is_empty() && tells.is_empty() {
        return;
    }
    let tasks = tasks.clone();
    let done = tauri::async_runtime::spawn_blocking(move || {
        let base = landed
            .as_ref()
            .map(|(task_id, key, commit, base)| land_queue::LandedBase {
                task_id,
                key,
                commit,
                base,
            });
        tasks.lock()?.record_land_queue(
            queued.as_ref().map(|(e, p, b)| (e, *p, b.as_str())),
            &dropped,
            &tells,
            base.as_ref(),
        )
    })
    .await;
    if let Ok(Err(error)) = done {
        tracing::warn!(target: "tasks", "land queue not recorded: {error}");
    }
}

/// The land itself, under the project's land lock.
async fn land_now(
    tasks: &ProjectTasks,
    session_id: &str,
    task_ref: &str,
) -> Result<Landed, TaskError> {
    let lock = land_lock(&tasks.key);
    let _held = lock.lock().await;
    let (tasks, session_id, task_ref) =
        (tasks.clone(), session_id.to_string(), task_ref.to_string());
    tauri::async_runtime::spawn_blocking(move || {
        let (task, worktree) = tasks.land_target(&session_id, &task_ref)?;
        let (commit, touched_files) =
            fast_forward(&tasks.project_path, &worktree.branch, &worktree.base_branch)
                .map_err(|refusal| refusal.into_error(&task.id))?;
        let actor = Actor::Session { session_id };
        let task = tasks.mark_landed(&actor, &task.id, &commit, &worktree, &touched_files)?;
        if touched_files
            .iter()
            .any(|f| f == super::spec::SPEC_FILE_NAME)
        {
            let spec_path =
                std::path::Path::new(&tasks.project_path).join(super::spec::SPEC_FILE_NAME);
            if let Ok(markdown) = std::fs::read_to_string(&spec_path) {
                let _ = tasks.record_spec_change(&actor, &markdown, None);
            }
        }
        Ok(Landed {
            task,
            commit,
            branch: worktree.branch,
            base_branch: worktree.base_branch,
            touched_files,
        })
    })
    .await
    .map_err(TaskError::storage)?
}

/// `git -C dir args…` → trimmed stdout, or git's message on failure.
fn git(dir: &str, args: &[&str]) -> Result<String, String> {
    let out = crate::process_util::command("git")
        .args(["-C", dir])
        .args(args)
        .output()
        .map_err(|e| format!("git did not run: {e}"))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).trim().to_string());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let message = if stderr.is_empty() {
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    } else {
        stderr
    };
    Err(if message.is_empty() {
        format!("git {} failed", args.join(" "))
    } else {
        message.chars().take(600).collect()
    })
}

/// A ref name from the store, still treated as untrusted argv.
fn safe_ref(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && !name.contains("..")
        && !name.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// The commit a local branch points at, if it is a local branch.
pub(super) fn branch_commit(repo: &str, branch: &str) -> Option<String> {
    if !safe_ref(branch) {
        return None;
    }
    let reference = format!("refs/heads/{branch}^{{commit}}");
    git(repo, &["rev-parse", "--verify", "-q", &reference]).ok()
}

fn short(sha: &str) -> &str {
    sha.get(..8).unwrap_or(sha)
}

/// Fast-forwards `base` to `branch` in the repository of `project_path`;
/// returns the new base commit. When `base` is checked out in the main
/// checkout the fast-forward runs there (`merge --ff-only`) so its files
/// follow; when it is checked out nowhere the ref moves with an old-value
/// guard; when another worktree has it checked out the land is refused.
pub fn fast_forward(
    project_path: &str,
    branch: &str,
    base: &str,
) -> Result<(String, Vec<String>), LandRefusal> {
    let listed = git(project_path, &["worktree", "list", "--porcelain"])
        .map_err(|e| LandRefusal::Conflict(format!("not a git repository: {e}")))?;
    let worktrees = crate::commands::parse_worktree_porcelain(&listed);
    let main = worktrees
        .first()
        .map(|w| w.path.clone())
        .ok_or_else(|| LandRefusal::Conflict("no main checkout found".into()))?;

    let base_commit = branch_commit(&main, base).ok_or_else(|| {
        LandRefusal::Conflict(format!(
            "base {base} is not a local branch; nothing to land onto"
        ))
    })?;
    let branch_commit = branch_commit(&main, branch)
        .ok_or_else(|| LandRefusal::Conflict(format!("task branch {branch} does not exist")))?;

    let dirty = git(&main, &["status", "--porcelain", "--untracked-files=no"])
        .map_err(LandRefusal::Conflict)?;
    if !dirty.is_empty() {
        let files: Vec<&str> = dirty.lines().take(10).map(str::trim).collect();
        return Err(LandRefusal::MainDirty(format!(
            "the main checkout {main} has uncommitted changes to tracked files ({}); \
             the user must commit or stash them before the branch can land",
            files.join(", ")
        )));
    }

    let ancestor = crate::process_util::command("git")
        .args([
            "-C",
            &main,
            "merge-base",
            "--is-ancestor",
            &base_commit,
            &branch_commit,
        ])
        .output()
        .map_err(|e| LandRefusal::Conflict(format!("git did not run: {e}")))?;
    match ancestor.status.code() {
        Some(0) => {}
        Some(1) => {
            return Err(LandRefusal::BaseMoved(format!(
                "{branch} does not contain {base} at {}; merge {base} into {branch} in your \
                 worktree, commit, then call task_land again",
                short(&base_commit)
            )))
        }
        _ => {
            return Err(LandRefusal::Conflict(
                String::from_utf8_lossy(&ancestor.stderr).trim().to_string(),
            ))
        }
    }

    let touched_files = diff_files(&main, &base_commit, &branch_commit);
    let holder = worktrees
        .iter()
        .position(|w| w.branch.as_deref() == Some(base));
    match holder {
        Some(0) => {
            main_still_on(&main, base, &base_commit)?;
            git(&main, &["merge", "--ff-only", "--no-edit", &branch_commit])
                .map_err(LandRefusal::Conflict)?;
        }
        Some(i) => {
            return Err(LandRefusal::Conflict(format!(
                "{base} is checked out in another worktree ({}); switch that worktree off \
                 {base} or land from the main checkout",
                worktrees[i].path
            )))
        }
        None => {
            let reference = format!("refs/heads/{base}");
            git(
                &main,
                &[
                    "update-ref",
                    "-m",
                    &format!("task land: {branch}"),
                    &reference,
                    &branch_commit,
                    &base_commit,
                ],
            )
            .map_err(LandRefusal::Conflict)?;
        }
    }
    let landed = branch_commit_after(&main, base)?;
    if landed != branch_commit {
        return Err(LandRefusal::Conflict(format!(
            "{base} is at {} after the fast-forward, expected {}",
            short(&landed),
            short(&branch_commit)
        )));
    }
    Ok((landed, touched_files))
}

/// Files changed between `from` and `to` (sorted, deduplicated, empty on equal commits).
fn diff_files(repo: &str, from: &str, to: &str) -> Vec<String> {
    if from == to {
        return Vec::new();
    }
    let range = format!("{from}..{to}");
    let Ok(out) = git(repo, &["diff", "--name-only", &range]) else {
        return Vec::new();
    };
    out.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect()
}

/// Files a task worktree changed since it was cut from `base_commit`
/// (committed or not) plus untracked files, sorted; `None` when git fails.
/// Without a recorded start commit only uncommitted changes count.
pub fn worktree_changed_files(worktree: &str, base_commit: Option<&str>) -> Option<Vec<String>> {
    let since = base_commit.filter(|c| safe_ref(c)).unwrap_or("HEAD");
    let tracked = git(worktree, &["diff", "--name-only", since]).ok()?;
    let untracked = git(worktree, &["ls-files", "--others", "--exclude-standard"]).ok()?;
    let mut files: Vec<String> = tracked
        .lines()
        .chain(untracked.lines())
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect();
    files.sort();
    files.dedup();
    Some(files)
}

/// `merge --ff-only` moves whatever the main checkout has checked out, so
/// right before it the checkout must still be on `base`, at `base_commit`.
pub(super) fn main_still_on(main: &str, base: &str, base_commit: &str) -> Result<(), LandRefusal> {
    let head = git(main, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_default();
    if head != format!("refs/heads/{base}") {
        let now = head
            .strip_prefix("refs/heads/")
            .unwrap_or("a detached HEAD");
        return Err(LandRefusal::Conflict(format!(
            "the main checkout switched from {base} to {now} while landing; nothing was \
             landed, call task_land again"
        )));
    }
    let at = branch_commit(main, base).unwrap_or_default();
    if at != base_commit {
        return Err(LandRefusal::BaseMoved(format!(
            "{base} moved from {} to {} while landing; merge {base} into your branch, \
             commit, then call task_land again",
            short(base_commit),
            short(&at)
        )));
    }
    Ok(())
}

fn branch_commit_after(main: &str, base: &str) -> Result<String, LandRefusal> {
    branch_commit(main, base)
        .ok_or_else(|| LandRefusal::Conflict(format!("{base} disappeared while landing")))
}

/// Deletes `branch` when `base` already contains it and no worktree has it
/// checked out (`git branch -d` only measures against the main checkout's
/// HEAD, which is not the base after a ref-only land). The delete is guarded
/// by the branch's current commit. Returns whether it was deleted.
pub fn drop_landed_branch(project_path: &str, branch: &str, base: &str) -> bool {
    let Some(sha) = branch_commit(project_path, branch) else {
        return false;
    };
    if branch_commit(project_path, base).is_none()
        || has_unlanded_commits(project_path, branch, base)
    {
        return false;
    }
    let checked_out = git(project_path, &["worktree", "list", "--porcelain"])
        .map(|listed| {
            crate::commands::parse_worktree_porcelain(&listed)
                .iter()
                .any(|w| w.branch.as_deref() == Some(branch))
        })
        .unwrap_or(true);
    if checked_out {
        return false;
    }
    let reference = format!("refs/heads/{branch}");
    git(project_path, &["update-ref", "-d", &reference, &sha]).is_ok()
}

/// Whether `branch` has commits `base` cannot reach. A missing branch has
/// none; a missing base (or a git failure) counts as having some, so the
/// work is kept.
pub fn has_unlanded_commits(project_path: &str, branch: &str, base: &str) -> bool {
    if !Path::new(project_path).is_dir() || branch_commit(project_path, branch).is_none() {
        return false;
    }
    if branch_commit(project_path, base).is_none() {
        return true;
    }
    let range = format!("refs/heads/{base}..refs/heads/{branch}");
    git(project_path, &["rev-list", "--count", &range])
        .map(|count| count.trim() != "0")
        .unwrap_or(true)
}
