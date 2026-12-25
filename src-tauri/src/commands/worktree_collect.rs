// Worktree collection on session archive / delete.
//
// A chat that runs in its own git worktree (the composer option, or a workspace
// worktree bound to the draft) is bound to a linked git worktree. When such a
// chat is archived or deleted, and no other live (non-archived) chat still uses
// that worktree, the checkout is collected with a safe `git worktree remove`
// (never `--force`): a dirty or locked tree stays on disk and the failure is
// reported to the UI. The branch the App created for it is deleted only when
// git considers it fully merged.
//
// 所有权优先：只有 App 登记库（`worktrees.json`）或 Grok Build CLI 登记库里有
// 记录的 worktree 才会被回收；其余目录按 `unmanaged` 保持不动。回收成功后同步
// 清理 App 登记库记录。

use tauri::Emitter;

/// Event payload channel for collection progress and outcomes.
pub const WORKTREE_COLLECT_EVENT: &str = "worktree://collected";

/// Phase of a [`WorktreeCollectEvent`]. Legacy payloads omit `phase` and mean finished.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorktreeCollectPhase {
    Started,
    Finished,
}

fn default_collect_phase() -> WorktreeCollectPhase {
    WorktreeCollectPhase::Finished
}

/// Progress or outcome of a collection pass, broadcast to every window.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCollectEvent {
    /// `"started"` before slow teardown, `"finished"` on each terminal outcome.
    #[serde(default = "default_collect_phase")]
    pub phase: WorktreeCollectPhase,
    /// Batch id pairing `started` with its `finished` events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collect_id: Option<String>,
    /// Number of worktree candidates in this pass (set on `started`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<usize>,
    /// Sessions whose archive / delete triggered this attempt.
    pub session_ids: Vec<String>,
    /// Worktree path that was considered, when one was bound.
    pub path: Option<String>,
    /// True when `git worktree remove` succeeded.
    pub removed: bool,
    /// Machine reason when nothing was removed:
    /// `none` | `shared` | `not-a-worktree` | `main` | `unmanaged` | `remove-failed` | `cancelled`.
    pub reason: Option<String>,
    /// Trimmed git message when `reason == "remove-failed"`.
    pub detail: Option<String>,
}

/// One in-flight worktree collection tracked for late-mounting windows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveWorktreeCollect {
    pub collect_id: String,
    pub path: String,
    pub session_ids: Vec<String>,
    pub total: Option<usize>,
}

fn active_worktree_collects() -> &'static std::sync::Mutex<Vec<ActiveWorktreeCollect>> {
    static REGISTRY: std::sync::OnceLock<std::sync::Mutex<Vec<ActiveWorktreeCollect>>> =
        std::sync::OnceLock::new();
    REGISTRY.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

/// Pure state transition for the in-flight worktree registry.
fn apply_active_collect_event(
    active: &mut Vec<ActiveWorktreeCollect>,
    event: &WorktreeCollectEvent,
) {
    match event.phase {
        WorktreeCollectPhase::Started => {
            if let (Some(collect_id), Some(path)) =
                (event.collect_id.as_deref(), event.path.as_deref())
            {
                let entry = ActiveWorktreeCollect {
                    collect_id: collect_id.to_string(),
                    path: path.to_string(),
                    session_ids: event.session_ids.clone(),
                    total: event.total,
                };
                if let Some(existing) = active
                    .iter_mut()
                    .find(|item| item.collect_id == entry.collect_id && item.path == entry.path)
                {
                    *existing = entry;
                } else {
                    active.push(entry);
                }
            }
        }
        WorktreeCollectPhase::Finished => {
            active.retain(|item| {
                if event.collect_id.as_deref() == Some(item.collect_id.as_str()) {
                    event.path.as_deref() != Some(item.path.as_str())
                } else {
                    true
                }
            });
        }
    }
}

fn record_and_emit_collect_event(app: &tauri::AppHandle, event: WorktreeCollectEvent) {
    if let Ok(mut active) = active_worktree_collects().lock() {
        apply_active_collect_event(&mut active, &event);
    }
    crate::mirror::fanout_event(app, WORKTREE_COLLECT_EVENT, event);
}

fn active_collect_events_for(items: &[ActiveWorktreeCollect]) -> Vec<WorktreeCollectEvent> {
    items
        .iter()
        .map(|item| WorktreeCollectEvent {
            phase: WorktreeCollectPhase::Started,
            collect_id: Some(item.collect_id.clone()),
            total: item.total,
            session_ids: item.session_ids.clone(),
            path: Some(item.path.clone()),
            removed: false,
            reason: None,
            detail: None,
        })
        .collect()
}

/// Snapshot of worktree collections still running, for windows mounting mid-pass.
#[tauri::command]
pub async fn worktree_collect_active_list() -> Result<Vec<WorktreeCollectEvent>, String> {
    let active = active_worktree_collects()
        .lock()
        .map_err(|_| "worktree collect registry lock poisoned".to_string())?
        .clone();
    Ok(active_collect_events_for(&active))
}

/// Silent terminal events closing every still-pending candidate when archive
/// / delete itself failed before any collection ran. No loading or error toast
/// is shown for `cancelled`.
fn cancelled_collect_events(
    collect_id: &str,
    candidates: &[WorktreeCollectCandidate],
) -> Vec<WorktreeCollectEvent> {
    candidates
        .iter()
        .map(|candidate| WorktreeCollectEvent {
            phase: WorktreeCollectPhase::Finished,
            collect_id: Some(collect_id.to_string()),
            total: None,
            session_ids: candidate.session_ids.clone(),
            path: Some(candidate.path.clone()),
            removed: false,
            reason: Some("cancelled".to_string()),
            detail: None,
        })
        .collect()
}

/// Pure claim re-check right before removal (inside the blocking worker):
/// a candidate survives pre-planning `started` UX, then is skipped (`shared`)
/// if a non-archived session outside `gone_ids` now claims its path. Archived
/// sessions outside `gone_ids` never hold a worktree alive.
fn is_candidate_still_claimed_live(
    sessions: &[SessionMeta],
    projects: &[Project],
    gone_ids: &[String],
    path: &str,
) -> bool {
    sessions.iter().any(|other| {
        !other.archived
            && !gone_ids.iter().any(|id| id == &other.id)
            && session_worktree_claims(other, projects)
                .iter()
                .any(|claim| worktree_paths_equal(claim, path))
    })
}

/// One worktree that may be collected, with the sessions that referenced it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeCollectCandidate {
    pub path: String,
    pub session_ids: Vec<String>,
}

/// Paths a session holds a claim on: explicit worktree meta, else its project
/// folder when the row is flagged as a worktree session.
fn session_worktree_claims(session: &SessionMeta, projects: &[Project]) -> Vec<String> {
    let mut claims = Vec::new();
    if let Some(path) = session.worktree_path.as_deref() {
        let path = path.trim();
        if !path.is_empty() {
            claims.push(path.to_string());
        }
    }
    if session.is_worktree_session {
        if let Some(project) = session
            .project_id
            .as_deref()
            .and_then(|id| projects.iter().find(|p| p.id == id))
        {
            let path = project.path.trim();
            if !path.is_empty() && !claims.iter().any(|c| worktree_paths_equal(c, path)) {
                claims.push(path.to_string());
            }
        }
    }
    claims
}

/// Worktrees whose last live session is among `gone`.
///
/// Pure; unit-tested. Rules:
/// - only worktree-bound sessions contribute a path (plain project chats never
///   make their folder a collection candidate);
/// - a path still claimed by a non-archived session outside `gone` is skipped
///   (`shared`);
/// - archived sessions outside `gone` do not keep a worktree alive.
pub fn plan_worktree_collects(
    sessions: &[SessionMeta],
    projects: &[Project],
    gone: &[SessionMeta],
) -> Vec<WorktreeCollectCandidate> {
    let gone_ids: Vec<&str> = gone.iter().map(|s| s.id.as_str()).collect();
    let mut out: Vec<WorktreeCollectCandidate> = Vec::new();

    for session in gone {
        for path in session_worktree_claims(session, projects) {
            if out.iter().any(|c| worktree_paths_equal(&c.path, &path)) {
                if let Some(hit) = out
                    .iter_mut()
                    .find(|c| worktree_paths_equal(&c.path, &path))
                {
                    if !hit.session_ids.iter().any(|id| id == &session.id) {
                        hit.session_ids.push(session.id.clone());
                    }
                }
                continue;
            }
            let still_used = sessions.iter().any(|other| {
                !other.archived
                    && !gone_ids.contains(&other.id.as_str())
                    && session_worktree_claims(other, projects)
                        .iter()
                        .any(|claim| worktree_paths_equal(claim, &path))
            });
            if still_used {
                continue;
            }
            out.push(WorktreeCollectCandidate {
                path,
                session_ids: vec![session.id.clone()],
            });
        }
    }
    out
}

/// 分支当前 HEAD 的 tree 是否与 main（HEAD）完全一致。
///
/// squash merge 后分支提交不是 main 的祖先，`git branch -d` 会拒绝；但内容已经
/// 全部落在 main 上（两边 tree 相同）时，分支没有可丢失的改动，可以安全删除。
fn branch_tree_matches_head(main: &str, branch: &str) -> bool {
    crate::process_util::command("git")
        .args(["-C", main, "diff", "--quiet", "HEAD", branch, "--"])
        .output()
        .is_ok_and(|out| out.status.success())
}

/// 回收后清掉 App 为这个 worktree 建的分支。
///
/// 先用 `git branch -d`：git 判定分支没有完全合并时保留分支，归档会话不会带走
/// 用户还没合并的提交。只有 `branch -d` 拒绝、且分支 tree 与 main 完全一致
/// （squash merge 落地、没有剩余差异）时才用 `-D` 删除。返回分支是否被删掉。
fn forget_app_branch_after_collect(main: &str, row: Option<&AppWorktreeRow>) -> bool {
    let Some(branch) = row
        .and_then(|row| row.branch.as_deref())
        .map(str::trim)
        .filter(|branch| !branch.is_empty())
    else {
        return false;
    };
    // 分支名来自登记库，仍然按不可信输入处理：不能是选项形态或带控制字符。
    if branch.starts_with('-') || branch.contains(['\0', '\n', '\r']) || branch.contains("..") {
        return false;
    }
    let merged_delete_ok = crate::process_util::command("git")
        .args(["-C", main, "branch", "-d", branch])
        .output()
        .is_ok_and(|out| out.status.success());
    if merged_delete_ok {
        return true;
    }
    if !branch_tree_matches_head(main, branch) {
        return false;
    }
    crate::process_util::command("git")
        .args(["-C", main, "branch", "-D", branch])
        .output()
        .is_ok_and(|out| out.status.success())
}

/// Result of a single `git worktree remove` attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CollectResult {
    Removed,
    /// Nothing to do: the path is not a registered linked worktree.
    NotAWorktree,
    /// The path is the main checkout — never collected.
    Main,
    /// 目录既不在 App 登记库也不在 CLI 登记库里：不是 App 创建的 worktree，
    /// 可能是用户手工建的，保持不动。
    Unmanaged,
    /// `git worktree remove` refused (dirty / locked / busy).
    Failed(String),
}

/// Find the porcelain entry for `target`.
///
/// Falls back to the canonical path: git reports the resolved form (macOS
/// `/var` → `/private/var`, symlinked project folders), while session meta may
/// hold the path the user typed.
fn find_listed_entry<'a>(
    listed: &'a [GitWorktreeEntry],
    target: &str,
) -> Option<&'a GitWorktreeEntry> {
    if let Some(hit) = listed
        .iter()
        .find(|w| worktree_paths_equal(&w.path, target))
    {
        return Some(hit);
    }
    let canonical = std::fs::canonicalize(target).ok()?;
    let canonical = canonical.to_string_lossy().to_string();
    listed
        .iter()
        .find(|w| worktree_paths_equal(&w.path, &canonical))
}

/// CLI 的拒绝原因是否仅仅是 ignored 生成物。
///
/// CLI 把 git 忽略的文件（如 `src-tauri/gen`、构建产物）也算作 "unsaved work"，
/// 拒绝非强制删除；这些内容可由构建重新生成，不算用户未保存的改动。真正
/// dirty / locked / in-use 的拒绝必须继续尊重，保持 worktree 不动。
fn cli_refusal_is_ignored_content_only(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    // dirty / locked 由 git clean 检查兜底；这里只要排除 CLI 的 in-use 保护。
    lower.contains("ignored-content") && !lower.contains("in use:")
}

/// worktree 在 git 眼里是否干净（无 tracked 改动、无 untracked 文件，且未 lock）。
///
/// `git status --porcelain` 不列 ignored 文件，所以「只有 ignored 生成物」的
/// worktree 在这里是干净的，可以安全走非强制 `git worktree remove`。
fn worktree_tree_is_git_clean(path: &str, entry: &GitWorktreeEntry) -> bool {
    if entry.locked {
        return false;
    }
    crate::process_util::command("git")
        .args(["-C", path, "status", "--porcelain", "--untracked-files=all"])
        .output()
        .is_ok_and(|out| out.status.success() && out.stdout.iter().all(u8::is_ascii_whitespace))
}

/// Safe `git worktree remove` (no `--force`) from the main worktree.
fn git_worktree_remove_safe(main: &str, remove_path: &str) -> Result<(), String> {
    let out = crate::process_util::command("git")
        .args(["-C", main, "worktree", "remove", remove_path])
        .output();
    match out {
        Ok(out) if out.status.success() => Ok(()),
        Ok(out) => {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let err = if err.is_empty() {
                String::from_utf8_lossy(&out.stdout).trim().to_string()
            } else {
                err
            };
            if err.is_empty() {
                Err("git worktree remove failed".to_string())
            } else {
                Err(err.chars().take(400).collect())
            }
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Remove one linked worktree with a safe `git worktree remove` (no `--force`).
///
/// Runs git with `-C <main worktree>` so removal never depends on the process
/// cwd being inside the tree being deleted.
fn collect_worktree_blocking(path: &str) -> CollectResult {
    let target = normalize_fs_path(path);
    if target.is_empty() || target.starts_with('-') {
        return CollectResult::NotAWorktree;
    }
    if !std::path::Path::new(&target).is_dir() {
        return CollectResult::NotAWorktree;
    }
    let list_out = match crate::process_util::command("git")
        .args(["-C", &target, "worktree", "list", "--porcelain"])
        .output()
    {
        Ok(out) => out,
        Err(_) => return CollectResult::NotAWorktree,
    };
    if !list_out.status.success() {
        return CollectResult::NotAWorktree;
    }
    let listed = parse_worktree_porcelain(&String::from_utf8_lossy(&list_out.stdout));
    let Some(entry) = find_listed_entry(&listed, &target) else {
        return CollectResult::NotAWorktree;
    };
    if entry.is_main || listed.first().map(|w| w.path.as_str()) == Some(entry.path.as_str()) {
        return CollectResult::Main;
    }
    let Some(main) = listed.first().map(|w| w.path.clone()) else {
        return CollectResult::NotAWorktree;
    };
    // Use git's own spelling of the path (preserves real casing).
    let remove_path = entry.path.clone();

    // App 登记库里的记录要在删除前解析：删除后目录不存在，`/var` 与
    // `/private/var` 这类写法差异就再也对不上了。
    let owned_row = app_worktree_row_for_path(&remove_path);
    let forget_owned = || {
        if let Some(row) = owned_row.as_ref() {
            // 目录已经没了，登记行却写不回去：留一条陈旧记录。记进日志，
            // Settings 的登记库面板仍能看到并手工清理。
            if !forget_app_worktree(&row.path) {
                tracing::warn!(
                    "worktree collected but its App registry row could not be dropped: {}",
                    row.path
                );
            }
        }
    };

    // A worktree created through Grok Build CLI (shared mode) is owned by the
    // CLI registry: remove it with `grok worktree rm <id>` (never forced) so
    // `grok worktree list` does not keep a stale row.
    if let Some(id) = crate::cli_worktrees::cli_registry_id_for_path_blocking(&remove_path) {
        // A side terminal left inside the worktree would make the CLI report it
        // as in use; stop it before asking the CLI to remove the checkout.
        crate::pty_host::kill_under_paths(std::slice::from_ref(&remove_path));
        match crate::cli_worktrees::cli_worktree_rm_blocking(&id, false) {
            Ok(()) if !std::path::Path::new(&remove_path).exists() => {
                forget_owned();
                forget_app_branch_after_collect(&main, owned_row.as_ref());
                return CollectResult::Removed;
            }
            Ok(()) => {
                return CollectResult::Failed(
                    "grok worktree rm reported success but the directory remains".to_string(),
                );
            }
            Err(detail) if cli_refusal_is_ignored_content_only(&detail) => {
                // CLI 把 ignored 生成物当作未保存改动拒绝；git 自己只关心 tracked /
                // untracked 改动。worktree 在 git 眼里干净时，用非强制 git remove
                // 回收，再让 CLI 删掉已失效的登记行。dirty / locked / in-use 不走这里。
                if !worktree_tree_is_git_clean(&remove_path, entry) {
                    return CollectResult::Failed(detail);
                }
                if let Err(git_detail) = git_worktree_remove_safe(&main, &remove_path) {
                    return CollectResult::Failed(git_detail);
                }
                if let Err(err) = crate::cli_worktrees::cli_worktree_rm_blocking(&id, false) {
                    tracing::warn!(
                        "worktree removed via git but its CLI registry row remained: {err}"
                    );
                }
                forget_owned();
                forget_app_branch_after_collect(&main, owned_row.as_ref());
                return CollectResult::Removed;
            }
            Err(detail) => return CollectResult::Failed(detail),
        }
    }

    // agent-home 模式（以及 App 自己登记的 shared 记录）由 App 登记库证明所有权。
    // 没有登记的目录可能是用户手工建的 worktree，只因为某个会话绑过它就被删掉
    // 不可接受 —— 保持不动。
    if owned_row.is_none() {
        return CollectResult::Unmanaged;
    }

    crate::pty_host::kill_under_paths(std::slice::from_ref(&remove_path));
    match git_worktree_remove_safe(&main, &remove_path) {
        Ok(()) => {
            forget_owned();
            forget_app_branch_after_collect(&main, owned_row.as_ref());
            CollectResult::Removed
        }
        Err(err) => CollectResult::Failed(err),
    }
}

/// Drop worktree meta from every session still pointing at a collected path.
fn clear_worktree_meta_for_path(path: &str, projects: &[Project]) {
    let ids: Vec<String> = store::load_sessions_index()
        .iter()
        .filter(|s| {
            session_worktree_claims(s, projects)
                .iter()
                .any(|claim| worktree_paths_equal(claim, path))
        })
        .map(|s| s.id.clone())
        .collect();
    for id in ids {
        // Best-effort: a row that vanished meanwhile needs no meta cleanup.
        let _ = store::set_session_worktree(&id, None, None);
    }
}

/// Cheap pre-filter for candidates that will always fail in microseconds
/// without touching git or the CLI. Real ownership / main checks still run
/// inside `collect_worktree_blocking`; `unmanaged` / `not-a-worktree` outcomes
/// never surface a toast in the UI.
fn candidate_needs_loading(path: &str) -> bool {
    let target = normalize_fs_path(path);
    !target.is_empty() && !target.starts_with('-') && std::path::Path::new(&target).is_dir()
}

fn candidate_finished_event(
    collect_id: &str,
    candidate: &WorktreeCollectCandidate,
    result: CollectResult,
) -> WorktreeCollectEvent {
    let (removed, reason, detail) = match result {
        CollectResult::Removed => (true, None, None),
        CollectResult::NotAWorktree => (false, Some("not-a-worktree".to_string()), None),
        CollectResult::Main => (false, Some("main".to_string()), None),
        CollectResult::Unmanaged => (false, Some("unmanaged".to_string()), None),
        CollectResult::Failed(detail) => (false, Some("remove-failed".to_string()), Some(detail)),
    };
    WorktreeCollectEvent {
        phase: WorktreeCollectPhase::Finished,
        collect_id: Some(collect_id.to_string()),
        total: None,
        session_ids: candidate.session_ids.clone(),
        path: Some(candidate.path.clone()),
        removed,
        reason,
        detail,
    }
}

/// Tracks the `started` events of one collection pass and guarantees a
/// matching `finished` event for every still-pending candidate, including
/// early `?` returns and unwinding panics.
pub struct WorktreeCollectBatch {
    app: tauri::AppHandle,
    pub collect_id: String,
    /// All planned candidates, including fast-failing ones collected silently.
    planned: Vec<WorktreeCollectCandidate>,
    pending: Vec<WorktreeCollectCandidate>,
}

impl WorktreeCollectBatch {
    /// Plan candidates from the *current* session index and emit `started`
    /// for each collectable-looking worktree before slow teardown runs.
    pub fn begin(app: &tauri::AppHandle, gone: &[SessionMeta]) -> Self {
        let sessions = store::load_sessions_index();
        let projects = store::load_projects();
        Self::from_planned(app, plan_worktree_collects(&sessions, &projects, gone))
    }

    pub fn from_planned(app: &tauri::AppHandle, planned: Vec<WorktreeCollectCandidate>) -> Self {
        let started: Vec<WorktreeCollectCandidate> = planned
            .iter()
            .filter(|candidate| candidate_needs_loading(&candidate.path))
            .cloned()
            .collect();
        let collect_id = uuid::Uuid::new_v4().to_string();
        let total = started.len();
        started.iter().for_each(|candidate| {
            record_and_emit_collect_event(
                app,
                WorktreeCollectEvent {
                    phase: WorktreeCollectPhase::Started,
                    collect_id: Some(collect_id.clone()),
                    total: Some(total),
                    session_ids: candidate.session_ids.clone(),
                    path: Some(candidate.path.clone()),
                    removed: false,
                    reason: None,
                    detail: None,
                },
            );
        });
        Self {
            app: app.clone(),
            collect_id,
            planned,
            pending: started,
        }
    }

    /// Emit one `finished` outcome and mark the candidate as settled.
    pub fn finish_one(
        &mut self,
        candidate: &WorktreeCollectCandidate,
        result: CollectResult,
    ) -> WorktreeCollectEvent {
        self.pending.retain(|item| item.path != candidate.path);
        let event = candidate_finished_event(&self.collect_id, candidate, result);
        record_and_emit_collect_event(&self.app, event.clone());
        event
    }

    /// Mark a candidate skipped because a live session now claims it (silent).
    pub fn finish_shared(
        &mut self,
        candidate: &WorktreeCollectCandidate,
    ) -> WorktreeCollectEvent {
        self.pending.retain(|item| item.path != candidate.path);
        let event = WorktreeCollectEvent {
            phase: WorktreeCollectPhase::Finished,
            collect_id: Some(self.collect_id.clone()),
            total: None,
            session_ids: candidate.session_ids.clone(),
            path: Some(candidate.path.clone()),
            removed: false,
            reason: Some("shared".to_string()),
            detail: None,
        };
        record_and_emit_collect_event(&self.app, event.clone());
        event
    }

    fn settle_cancelled(&mut self) -> Vec<WorktreeCollectEvent> {
        let remaining = std::mem::take(&mut self.pending);
        let events = cancelled_collect_events(&self.collect_id, &remaining);
        events.iter().for_each(|event| {
            record_and_emit_collect_event(&self.app, event.clone());
        });
        events
    }

    /// Explicitly close a batch that never started removal (silent).
    pub fn cancel(&mut self) {
        let _ = self.settle_cancelled();
    }
}

impl Drop for WorktreeCollectBatch {
    fn drop(&mut self) {
        if !self.pending.is_empty() {
            let _ = self.settle_cancelled();
        }
    }
}

/// Collect the worktrees of sessions that were just archived or deleted.
///
/// Broadcasts `started` before slow PTY / agent / git teardown and pairs every
/// started candidate with exactly one `finished` event on every exit path.
/// Never fails the caller; outcomes are reported through
/// [`WORKTREE_COLLECT_EVENT`] and returned.
pub async fn collect_session_worktrees(
    app: &tauri::AppHandle,
    mgr: &Arc<SessionManager>,
    gone: Vec<SessionMeta>,
) -> Vec<WorktreeCollectEvent> {
    let batch = WorktreeCollectBatch::begin(app, &gone);
    collect_session_worktrees_with_batch(app, mgr, gone, batch).await
}

pub async fn collect_session_worktrees_with_batch(
    app: &tauri::AppHandle,
    mgr: &Arc<SessionManager>,
    gone: Vec<SessionMeta>,
    mut batch: WorktreeCollectBatch,
) -> Vec<WorktreeCollectEvent> {
    if gone.is_empty() {
        return Vec::new();
    }
    if batch.planned.is_empty() {
        let event = WorktreeCollectEvent {
            phase: WorktreeCollectPhase::Finished,
            collect_id: None,
            total: None,
            session_ids: gone.iter().map(|s| s.id.clone()).collect(),
            path: None,
            removed: false,
            reason: Some("none".into()),
            detail: None,
        };
        crate::mirror::fanout_event(app, WORKTREE_COLLECT_EVENT, event.clone());
        return vec![event];
    }

    // The side terminal belongs to the chat: stop its shell and wait for the
    // process to exit before the worktree in-use scan runs. Frontend tab
    // cleanup runs after this command returns, so it cannot fix this timing.
    let owner_keys: Vec<String> = gone
        .iter()
        .map(|s| format!("session:{}", s.id.trim()))
        .collect();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        crate::pty_host::kill_by_owners(&owner_keys);
    })
    .await;

    // Stop agents sequentially before touching the filesystem (`drop_session_agent` is async).
    // `session_delete` already dropped its own agent, so only drop distinct ids
    // that have not been handled yet. Sequential await keeps ordering stable.
    let mut agent_ids: Vec<String> = Vec::new();
    batch
        .planned
        .iter()
        .flat_map(|candidate| candidate.session_ids.iter())
        .for_each(|id| {
            if !agent_ids.contains(id) {
                agent_ids.push(id.clone());
            }
        });
    let gone_ids: Vec<String> = gone.iter().map(|s| s.id.clone()).collect();
    for id in agent_ids {
        mgr.drop_session_agent(app, &id).await;
    }

    let projects = store::load_projects();
    let projects_for_worker = projects.clone();
    let worker_planned = batch.planned.clone();
    let gone_for_worker = gone_ids.clone();
    let results = tauri::async_runtime::spawn_blocking(move || {
        // Fresh index inside the worker: another session may have bound to a
        // planned worktree while slow teardown was running.
        let fresh_sessions = store::load_sessions_index();
        worker_planned
            .into_iter()
            .map(|candidate| {
                if is_candidate_still_claimed_live(
                    &fresh_sessions,
                    &projects_for_worker,
                    &gone_for_worker,
                    &candidate.path,
                ) {
                    return (candidate, None);
                }
                let result = collect_worktree_blocking(&candidate.path);
                if result == CollectResult::Removed {
                    clear_worktree_meta_for_path(&candidate.path, &projects_for_worker);
                }
                (candidate, Some(result))
            })
            .collect::<Vec<_>>()
    })
    .await;

    match results {
        Ok(results) => results
            .iter()
            .map(|(candidate, result)| {
                let tracked = batch.pending.iter().any(|item| item.path == candidate.path);
                match result {
                    None if tracked => batch.finish_shared(candidate),
                    None => {
                        let event = WorktreeCollectEvent {
                            phase: WorktreeCollectPhase::Finished,
                            collect_id: Some(batch.collect_id.clone()),
                            total: None,
                            session_ids: candidate.session_ids.clone(),
                            path: Some(candidate.path.clone()),
                            removed: false,
                            reason: Some("shared".to_string()),
                            detail: None,
                        };
                        crate::mirror::fanout_event(
                            app,
                            WORKTREE_COLLECT_EVENT,
                            event.clone(),
                        );
                        event
                    }
                    Some(result) if tracked => batch.finish_one(candidate, result.clone()),
                    Some(result) => {
                        let event =
                            candidate_finished_event(&batch.collect_id, candidate, result.clone());
                        crate::mirror::fanout_event(app, WORKTREE_COLLECT_EVENT, event.clone());
                        event
                    }
                }
            })
            .collect(),
        Err(err) => {
            // Worker panicked (no candidates actually collected): close pending
            // items silently so UI never sticks on a loading pill.
            tracing::warn!("worktree collect worker failed: {err}");
            batch.settle_cancelled()
        }
    }
}

#[cfg(test)]
mod worktree_collect_tests {
    use super::*;
    use serde_json::json;

    /// Build a session row through serde so new optional fields do not break
    /// these tests; only the worktree-relevant fields are set explicitly.
    fn session(id: &str, project: Option<&str>, worktree: Option<&str>) -> SessionMeta {
        serde_json::from_value(json!({
            "id": id,
            "projectId": project,
            "title": id,
            "agentSessionId": null,
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z",
            "modelId": null,
            "worktreeBranch": null,
            "worktreePath": worktree,
            "isWorktreeSession": worktree.is_some(),
        }))
        .expect("session row")
    }

    fn project(id: &str, path: &str) -> Project {
        serde_json::from_value(json!({
            "id": id,
            "name": id,
            "path": path,
            "trusted": true,
            "lastOpenedAt": "2026-01-01T00:00:00Z",
            "pathOk": true,
        }))
        .expect("project row")
    }

    #[test]
    fn worktree_collect_event_defaults_missing_phase_to_finished() {
        let legacy = json!({
            "sessionIds": ["s1"],
            "path": "/tmp/wt",
            "removed": true,
            "reason": null,
            "detail": null,
        });
        let parsed: WorktreeCollectEvent =
            serde_json::from_value(legacy).expect("legacy payload parses");
        assert_eq!(parsed.phase, WorktreeCollectPhase::Finished);
        assert_eq!(parsed.collect_id, None);
        assert_eq!(parsed.total, None);
        let serialized = serde_json::to_value(&parsed).expect("serialize");
        assert_eq!(serialized["phase"], json!("finished"));
        assert_eq!(serialized["sessionIds"], json!(["s1"]));
    }

    #[test]
    fn started_events_serialize_phase_and_collect_id() {
        let event = WorktreeCollectEvent {
            phase: WorktreeCollectPhase::Started,
            collect_id: Some("batch-1".to_string()),
            total: Some(2),
            session_ids: vec!["a".to_string()],
            path: Some("/wt/a".to_string()),
            removed: false,
            reason: None,
            detail: None,
        };
        let value = serde_json::to_value(&event).expect("serialize");
        assert_eq!(value["phase"], json!("started"));
        assert_eq!(value["collectId"], json!("batch-1"));
        assert_eq!(value["total"], json!(2));
        let decoded: WorktreeCollectEvent = serde_json::from_value(value).expect("roundtrip");
        assert_eq!(decoded, event);
    }

    #[test]
    fn active_collect_registry_pairs_started_with_finished_per_path() {
        let started_a = WorktreeCollectEvent {
            phase: WorktreeCollectPhase::Started,
            collect_id: Some("batch-1".to_string()),
            total: Some(2),
            session_ids: vec!["a".to_string()],
            path: Some("/wt/a".to_string()),
            removed: false,
            reason: None,
            detail: None,
        };
        let mut started_b = started_a.clone();
        started_b.path = Some("/wt/b".to_string());
        started_b.session_ids = vec!["b".to_string()];

        let mut active = Vec::new();
        apply_active_collect_event(&mut active, &started_a);
        apply_active_collect_event(&mut active, &started_b);
        apply_active_collect_event(&mut active, &started_a);
        assert_eq!(active.len(), 2);

        let snapshot = active_collect_events_for(&active);
        assert_eq!(snapshot.len(), 2);
        assert!(snapshot
            .iter()
            .all(|e| e.phase == WorktreeCollectPhase::Started
                && e.collect_id.as_deref() == Some("batch-1")));

        // An unrelated batch's finish must not clear this batch's items.
        let other_finish = candidate_finished_event(
            "batch-2",
            &WorktreeCollectCandidate {
                path: "/wt/a".to_string(),
                session_ids: vec!["z".to_string()],
            },
            CollectResult::Removed,
        );
        apply_active_collect_event(&mut active, &other_finish);
        assert_eq!(active.len(), 2);

        let removed_a = cancelled_collect_events(
            "batch-1",
            &[WorktreeCollectCandidate {
                path: "/wt/a".to_string(),
                session_ids: vec!["a".to_string()],
            }],
        )
        .remove(0);
        assert_eq!(removed_a.reason.as_deref(), Some("cancelled"));
        apply_active_collect_event(&mut active, &removed_a);
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].path, "/wt/b");

        let finish_b = candidate_finished_event(
            "batch-1",
            &WorktreeCollectCandidate {
                path: "/wt/b".to_string(),
                session_ids: vec!["b".to_string()],
            },
            CollectResult::Removed,
        );
        apply_active_collect_event(&mut active, &finish_b);
        assert!(active.is_empty());

        // Late finish without a matching start is ignored.
        apply_active_collect_event(&mut active, &finish_b);
        assert!(active.is_empty());
    }

    #[test]
    fn active_snapshot_preserves_batch_total_for_late_windows() {
        let started_ev = WorktreeCollectEvent {
            phase: WorktreeCollectPhase::Started,
            collect_id: Some("batch-t".to_string()),
            total: Some(3),
            session_ids: vec!["a".to_string()],
            path: Some("/wt/a".to_string()),
            removed: false,
            reason: None,
            detail: None,
        };
        let mut active = Vec::new();
        apply_active_collect_event(&mut active, &started_ev);
        let snap = active_collect_events_for(&active);
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0].total, Some(3));
        assert_eq!(snap[0].session_ids, vec!["a".to_string()]);
    }

    #[test]
    fn worker_recheck_skips_worktree_newly_claimed_by_live_session() {
        let gone = session("a", Some("p1"), Some("/wt/feat"));
        // Initially nobody else uses it -> planned.
        let plan = plan_worktree_collects(
            std::slice::from_ref(&gone),
            &[],
            std::slice::from_ref(&gone),
        );
        assert_eq!(plan.len(), 1);

        // During teardown another non-archived session binds to the path.
        let newcomer = session("new", Some("p1"), Some("/wt/feat"));
        let live = vec![gone.clone(), newcomer];
        assert!(is_candidate_still_claimed_live(
            &live,
            &[],
            &["a".to_string()],
            "/wt/feat",
        ));

        // An archived other session never blocks collection.
        let mut archived_other = session("arch", Some("p1"), Some("/wt/feat"));
        archived_other.archived = true;
        let only_arch = vec![gone.clone(), archived_other];
        assert!(!is_candidate_still_claimed_live(
            &only_arch,
            &[],
            &["a".to_string()],
            "/wt/feat",
        ));
    }

    #[test]
    fn cancelled_events_are_non_error_and_redact_nothing() {
        let events = cancelled_collect_events(
            "b",
            &[WorktreeCollectCandidate {
                path: "/wt/a".to_string(),
                session_ids: vec!["s".to_string()],
            }],
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].reason.as_deref(), Some("cancelled"));
        assert!(!events[0].removed);
        assert_eq!(events[0].detail, None);
    }

    #[test]
    fn candidate_needs_loading_skips_missing_and_option_like_paths() {
        assert!(!candidate_needs_loading(""));
        assert!(!candidate_needs_loading("-rf"));
        assert!(!candidate_needs_loading("/definitely/not/here-t9"));
        let dir = std::env::temp_dir();
        assert!(candidate_needs_loading(dir.to_string_lossy().as_ref()));
    }

    #[test]
    fn ignored_content_refusal_accepts_only_ignored_reason() {
        assert!(cli_refusal_is_ignored_content_only(
            "kept: /tmp/wt-dirty (unsaved work: ignored-content: gen); pass -f to remove it anyway"
        ));
        assert!(!cli_refusal_is_ignored_content_only(
            "kept: /tmp/wt (in use: a process or a session open in the grok TUI works inside it)"
        ));
        assert!(!cli_refusal_is_ignored_content_only(
            "kept: /tmp/wt (unsaved work: dirty); pass -f to remove it anyway"
        ));
    }

    #[test]
    fn collects_when_last_session_goes() {
        let gone = session("a", Some("p1"), Some("/wt/feat"));
        let sessions = vec![gone.clone()];
        let plan = plan_worktree_collects(&sessions, &[], &[gone]);
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].path, "/wt/feat");
        assert_eq!(plan[0].session_ids, vec!["a".to_string()]);
    }

    #[test]
    fn skips_when_another_live_session_shares_the_path() {
        let gone = session("a", Some("p1"), Some("/wt/feat"));
        let other = session("b", Some("p1"), Some("/wt/feat"));
        let plan = plan_worktree_collects(&[gone.clone(), other], &[], &[gone]);
        assert!(plan.is_empty());
    }

    #[test]
    fn archived_sessions_do_not_keep_a_worktree_alive() {
        let gone = session("a", Some("p1"), Some("/wt/feat"));
        let mut archived = session("b", Some("p1"), Some("/wt/feat"));
        archived.archived = true;
        let plan = plan_worktree_collects(&[gone.clone(), archived], &[], &[gone]);
        assert_eq!(plan.len(), 1);
    }

    #[test]
    fn plain_project_sessions_are_never_candidates() {
        let gone = session("a", Some("p1"), None);
        let projects = vec![project("p1", "/repo")];
        let plan = plan_worktree_collects(
            std::slice::from_ref(&gone),
            &projects,
            std::slice::from_ref(&gone),
        );
        assert!(plan.is_empty());
    }

    #[test]
    fn flagged_session_without_meta_uses_project_path() {
        let mut gone = session("a", Some("p1"), None);
        gone.is_worktree_session = true;
        let projects = vec![project("p1", "/wt/feat")];
        let plan = plan_worktree_collects(
            std::slice::from_ref(&gone),
            &projects,
            std::slice::from_ref(&gone),
        );
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].path, "/wt/feat");
    }

    #[test]
    fn merged_candidates_keep_every_gone_session_id() {
        let a = session("a", Some("p1"), Some("/wt/feat"));
        let b = session("b", Some("p1"), Some("/wt/feat/"));
        let plan = plan_worktree_collects(&[a.clone(), b.clone()], &[], &[a, b]);
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].session_ids, vec!["a".to_string(), "b".to_string()]);
    }

    /// Real-git coverage for the safe remove: clean tree is collected, dirty
    /// tree is kept, main checkout is never touched.
    fn git(dir: &std::path::Path, args: &[&str]) -> std::process::Output {
        crate::process_util::command("git")
            .args(["-C", dir.to_str().expect("utf-8 path")])
            .args(args)
            .output()
            .expect("git runs")
    }

    fn scratch_repo(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "grok-worktree-collect-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        assert!(git(&dir, &["init", "-q", "-b", "main"]).status.success());
        assert!(git(&dir, &["config", "user.email", "t@example.com"])
            .status
            .success());
        assert!(git(&dir, &["config", "user.name", "Test"]).status.success());
        std::fs::write(dir.join("README.md"), "hello\n").expect("seed file");
        assert!(git(&dir, &["add", "."]).status.success());
        // The machine may have a global `commit.gpgsign`; a scratch repo has
        // no signing key, so signing is off for this commit only.
        assert!(git(
            &dir,
            &["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]
        )
        .status
        .success());
        dir
    }

    #[test]
    fn clean_linked_worktree_is_collected() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect");
        let repo = scratch_repo("clean");
        let linked = repo.join("wt-feat");
        assert!(git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                linked.to_str().unwrap()
            ]
        )
        .status
        .success());
        record_app_worktree(new_app_worktree_row(
            linked.to_str().unwrap(),
            repo.to_str().unwrap(),
            "feat",
            None,
            "independent",
        ))
        .expect("record");

        assert_eq!(
            collect_worktree_blocking(linked.to_str().unwrap()),
            CollectResult::Removed
        );
        assert!(!linked.exists());
        // 登记库里的记录必须跟着回收一起清掉。
        assert!(app_worktree_row_for_path(linked.to_str().unwrap()).is_none());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn unregistered_worktree_is_never_collected() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-unmanaged");
        let repo = scratch_repo("unmanaged");
        let linked = repo.join("wt-manual");
        assert!(git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                linked.to_str().unwrap()
            ]
        )
        .status
        .success());

        assert_eq!(
            collect_worktree_blocking(linked.to_str().unwrap()),
            CollectResult::Unmanaged
        );
        assert!(linked.exists());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn dirty_linked_worktree_is_kept() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect");
        let repo = scratch_repo("dirty");
        let linked = repo.join("wt-dirty");
        assert!(git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                linked.to_str().unwrap()
            ]
        )
        .status
        .success());
        record_app_worktree(new_app_worktree_row(
            linked.to_str().unwrap(),
            repo.to_str().unwrap(),
            "dirty",
            None,
            "independent",
        ))
        .expect("record");
        std::fs::write(linked.join("README.md"), "changed\n").expect("dirty file");

        match collect_worktree_blocking(linked.to_str().unwrap()) {
            CollectResult::Failed(detail) => assert!(!detail.is_empty()),
            other => panic!("expected a kept worktree, got {other:?}"),
        }
        assert!(linked.exists());
        // 保留的 worktree 仍然登记在册，Settings 面板能看到它。
        assert!(app_worktree_row_for_path(linked.to_str().unwrap()).is_some());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn main_checkout_is_never_collected() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-main");
        let repo = scratch_repo("main");
        assert_eq!(
            collect_worktree_blocking(repo.to_str().unwrap()),
            CollectResult::Main
        );
        assert!(repo.exists());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn missing_folder_is_not_a_worktree() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-missing");
        assert_eq!(
            collect_worktree_blocking("/definitely/not/here-9f3a"),
            CollectResult::NotAWorktree
        );
    }

    fn branch_exists(repo: &std::path::Path, branch: &str) -> bool {
        let out = git(repo, &["branch", "--list", branch]);
        !String::from_utf8_lossy(&out.stdout).trim().is_empty()
    }

    #[test]
    fn app_created_merged_branch_is_deleted_with_the_worktree() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-branch");
        let repo = scratch_repo("branch-merged");
        let linked = repo.join("wt-feat");
        assert!(git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feat",
                linked.to_str().unwrap()
            ]
        )
        .status
        .success());
        record_app_worktree(new_app_worktree_row(
            linked.to_str().unwrap(),
            repo.to_str().unwrap(),
            "feat",
            Some("feat".to_string()),
            "independent",
        ))
        .expect("record");

        assert_eq!(
            collect_worktree_blocking(linked.to_str().unwrap()),
            CollectResult::Removed
        );
        assert!(!linked.exists());
        // 与 main 同提交点的分支已完全合并：回收后不再留在分支列表里。
        assert!(!branch_exists(&repo, "feat"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn collect_deletes_conventional_branch_whose_name_differs_from_flat_dir() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-slash-branch");
        let repo = scratch_repo("branch-slash");
        let branch = "fix/login-retry";
        let flat_name = "fix-login-retry";
        let linked_str = crate::commands::build_worktree_sibling_path(
            repo.to_str().unwrap(),
            flat_name,
        )
        .unwrap();
        let linked = std::path::PathBuf::from(&linked_str);
        assert!(git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                branch,
                linked_str.as_str(),
            ]
        )
        .status
        .success());
        record_app_worktree(new_app_worktree_row(
            &linked_str,
            repo.to_str().unwrap(),
            flat_name,
            Some(branch.to_string()),
            "independent",
        ))
        .expect("record");

        assert_eq!(
            collect_worktree_blocking(linked.to_str().unwrap()),
            CollectResult::Removed
        );
        assert!(!linked.exists());
        assert!(!branch_exists(&repo, branch), "{branch} should be deleted via row.branch");
        assert!(branch_exists(&repo, "main"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn squash_merged_branch_with_matching_tree_is_deleted() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-branch-squash");
        let repo = scratch_repo("branch-squash");
        let linked = repo.join("wt-squash");
        assert!(git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "squash",
                linked.to_str().unwrap()
            ]
        )
        .status
        .success());
        std::fs::write(linked.join("NEW.md"), "work\n").expect("branch change");
        assert!(git(&linked, &["add", "NEW.md"]).status.success());
        assert!(git(
            &linked,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                "branch work"
            ]
        )
        .status
        .success());
        // main 上落地同样的内容（squash merge）：分支 tree 与 main 一致，但提交不是祖先。
        std::fs::write(repo.join("NEW.md"), "work\n").expect("main change");
        assert!(git(&repo, &["add", "NEW.md"]).status.success());
        assert!(git(
            &repo,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                "squash merge"
            ]
        )
        .status
        .success());
        assert!(
            !git(&repo, &["merge-base", "--is-ancestor", "squash", "HEAD"])
                .status
                .success()
        );
        record_app_worktree(new_app_worktree_row(
            linked.to_str().unwrap(),
            repo.to_str().unwrap(),
            "squash",
            Some("squash".to_string()),
            "independent",
        ))
        .expect("record");

        assert_eq!(
            collect_worktree_blocking(linked.to_str().unwrap()),
            CollectResult::Removed
        );
        assert!(!linked.exists());
        // 内容已全部在 main 上：分支没有可丢失的改动，squash 落地后一起清掉。
        assert!(!branch_exists(&repo, "squash"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[cfg(unix)]
    fn install_fake_grok_cli(
        dir: &std::path::Path,
        wt: &std::path::Path,
        log: &std::path::Path,
    ) -> String {
        use std::os::unix::fs::PermissionsExt;

        fn sh_quote(value: &str) -> String {
            format!("'{}'", value.replace('\'', "'\\''"))
        }
        let script = format!(
            "#!/bin/sh\nLOG={}\nWT={}\ncase \"$1\" in\n  --version) echo \"grok 1.0.112\"; exit 0;;\n  worktree)\n    if [ \"$2\" = \"list\" ]; then\n      printf '[{{\"id\":\"feat-cli-id\",\"path\":\"%s\",\"status\":\"alive\"}}]\\n' \"$WT\"\n      exit 0\n    fi\n    if [ \"$2\" = \"rm\" ]; then\n      printf '%s\\n' \"$*\" >> \"$LOG\"\n      if [ \"$3\" != \"feat-cli-id\" ]; then exit 1; fi\n      if [ -d \"$WT\" ]; then\n        echo \"  kept: $WT  (unsaved work: ignored-content: gen); pass -f to remove it anyway\"\n        echo \"Error: 1 of 1 worktree removals failed\" >&2\n        exit 1\n      fi\n      echo \"  removed: $WT\"\n      exit 0\n    fi\n    ;;\nesac\nexit 1\n",
            sh_quote(log.to_str().expect("log path")),
            sh_quote(wt.to_str().expect("wt path")),
        );
        let path = dir.join("grok");
        std::fs::write(&path, script).expect("write fake grok");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake grok");
        path.to_string_lossy().to_string()
    }

    #[cfg(unix)]
    fn repo_with_ignored_gen(tag: &str) -> std::path::PathBuf {
        let repo = scratch_repo(tag);
        std::fs::write(repo.join(".gitignore"), "gen/\n").expect("gitignore");
        assert!(git(&repo, &["add", ".gitignore"]).status.success());
        assert!(git(
            &repo,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                "ignore gen"
            ]
        )
        .status
        .success());
        repo
    }

    #[cfg(unix)]
    #[test]
    fn cli_ignored_content_falls_back_to_safe_git_remove_and_clears_registry() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-ignored");
        let repo = repo_with_ignored_gen("ignored");
        let linked = repo.join("wt-feat");
        assert!(git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feat",
                linked.to_str().unwrap()
            ]
        )
        .status
        .success());
        let gen = linked.join("gen");
        std::fs::create_dir_all(&gen).expect("gen dir");
        std::fs::write(gen.join("schema.json"), "{}\n").expect("generated file");
        record_app_worktree(new_app_worktree_row(
            linked.to_str().unwrap(),
            repo.to_str().unwrap(),
            "feat",
            Some("feat".to_string()),
            "shared",
        ))
        .expect("record");
        let log = repo.join("cli.log");
        let cli = install_fake_grok_cli(&repo, &linked, &log);
        let mut settings = crate::store::load_settings();
        settings.manual_cli_path = Some(cli);
        crate::store::save_settings(&settings).expect("save settings");

        assert_eq!(
            collect_worktree_blocking(linked.to_str().unwrap()),
            CollectResult::Removed
        );
        assert!(!linked.exists());
        assert!(app_worktree_row_for_path(linked.to_str().unwrap()).is_none());
        assert!(!branch_exists(&repo, "feat"));
        let calls = std::fs::read_to_string(&log).unwrap_or_default();
        assert_eq!(
            calls
                .lines()
                .filter(|l| *l == "worktree rm feat-cli-id")
                .count(),
            2,
            "first rm refused, second rm clears the stale CLI registry row"
        );
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[cfg(unix)]
    #[test]
    fn cli_ignored_content_fallback_keeps_untracked_files() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-ignored-dirty");
        let repo = repo_with_ignored_gen("ignored-dirty");
        let linked = repo.join("wt-feat");
        assert!(git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feat",
                linked.to_str().unwrap()
            ]
        )
        .status
        .success());
        let gen = linked.join("gen");
        std::fs::create_dir_all(&gen).expect("gen dir");
        std::fs::write(gen.join("schema.json"), "{}\n").expect("generated file");
        std::fs::write(linked.join("WIP.md"), "not ready\n").expect("untracked file");
        record_app_worktree(new_app_worktree_row(
            linked.to_str().unwrap(),
            repo.to_str().unwrap(),
            "feat",
            Some("feat".to_string()),
            "shared",
        ))
        .expect("record");
        let log = repo.join("cli.log");
        let cli = install_fake_grok_cli(&repo, &linked, &log);
        let mut settings = crate::store::load_settings();
        settings.manual_cli_path = Some(cli);
        crate::store::save_settings(&settings).expect("save settings");

        match collect_worktree_blocking(linked.to_str().unwrap()) {
            CollectResult::Failed(detail) => assert!(detail.contains("ignored-content")),
            other => panic!("expected refusal, got {other:?}"),
        }
        assert!(linked.exists());
        assert!(linked.join("WIP.md").exists());
        assert!(branch_exists(&repo, "feat"));
        assert!(app_worktree_row_for_path(linked.to_str().unwrap()).is_some());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn app_created_unmerged_branch_is_kept() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-branch-unmerged");
        let repo = scratch_repo("branch-unmerged");
        let linked = repo.join("wt-work");
        assert!(git(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "work",
                linked.to_str().unwrap()
            ]
        )
        .status
        .success());
        std::fs::write(linked.join("NEW.md"), "work\n").expect("new file");
        assert!(git(&linked, &["add", "NEW.md"]).status.success());
        assert!(git(
            &linked,
            &["-c", "commit.gpgsign=false", "commit", "-q", "-m", "work"]
        )
        .status
        .success());
        record_app_worktree(new_app_worktree_row(
            linked.to_str().unwrap(),
            repo.to_str().unwrap(),
            "work",
            Some("work".to_string()),
            "independent",
        ))
        .expect("record");

        assert_eq!(
            collect_worktree_blocking(linked.to_str().unwrap()),
            CollectResult::Removed
        );
        assert!(!linked.exists());
        // 分支上有未合并提交：目录回收，分支保留。
        assert!(branch_exists(&repo, "work"));
        let _ = std::fs::remove_dir_all(&repo);
    }
}
