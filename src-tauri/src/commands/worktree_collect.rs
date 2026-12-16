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

/// Event payload channel for collection outcomes (toasts in the UI).
pub const WORKTREE_COLLECT_EVENT: &str = "worktree://collected";

/// Outcome of one collection attempt, emitted to the UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCollectEvent {
    /// Sessions whose archive / delete triggered this attempt.
    pub session_ids: Vec<String>,
    /// Worktree path that was considered, when one was bound.
    pub path: Option<String>,
    /// True when `git worktree remove` succeeded.
    pub removed: bool,
    /// Machine reason when nothing was removed:
    /// `none` | `shared` | `not-a-worktree` | `main` | `remove-failed`.
    pub reason: Option<String>,
    /// Trimmed git message when `reason == "remove-failed"`.
    pub detail: Option<String>,
}

/// One worktree that may be collected, with the sessions that referenced it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeCollectCandidate {
    pub path: String,
    pub session_ids: Vec<String>,
}

/// Paths a session holds a claim on: explicit worktree meta, else its project
/// folder when the row is flagged as a worktree session.
fn session_worktree_claims(
    session: &SessionMeta,
    projects: &[Project],
) -> Vec<String> {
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

/// 回收后清掉 App 为这个 worktree 建的分支。
///
/// 只用 `git branch -d`（绝不带 `-D`）：git 判定分支没有完全合并时保留分支，
/// 归档会话不会带走用户还没合并的提交。返回分支是否被删掉。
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
    crate::process_util::command("git")
        .args(["-C", main, "branch", "-d", branch])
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
    if let Some(hit) = listed.iter().find(|w| worktree_paths_equal(&w.path, target)) {
        return Some(hit);
    }
    let canonical = std::fs::canonicalize(target).ok()?;
    let canonical = canonical.to_string_lossy().to_string();
    listed
        .iter()
        .find(|w| worktree_paths_equal(&w.path, &canonical))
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
        return match crate::cli_worktrees::cli_worktree_rm_blocking(&id, false) {
            Ok(()) if !std::path::Path::new(&remove_path).exists() => {
                forget_owned();
                forget_app_branch_after_collect(&main, owned_row.as_ref());
                CollectResult::Removed
            }
            Ok(()) => CollectResult::Failed(
                "grok worktree rm reported success but the directory remains".to_string(),
            ),
            Err(detail) => CollectResult::Failed(detail),
        };
    }

    // agent-home 模式（以及 App 自己登记的 shared 记录）由 App 登记库证明所有权。
    // 没有登记的目录可能是用户手工建的 worktree，只因为某个会话绑过它就被删掉
    // 不可接受 —— 保持不动。
    if owned_row.is_none() {
        return CollectResult::Unmanaged;
    }

    // Safe argv — never a shell, never `--force`.
    let out = crate::process_util::command("git")
        .args(["-C", &main, "worktree", "remove", &remove_path])
        .output();
    match out {
        Ok(out) if out.status.success() => {
            forget_owned();
            forget_app_branch_after_collect(&main, owned_row.as_ref());
            CollectResult::Removed
        }
        Ok(out) => {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let err = if err.is_empty() {
                String::from_utf8_lossy(&out.stdout).trim().to_string()
            } else {
                err
            };
            let err = if err.is_empty() {
                "git worktree remove failed".to_string()
            } else {
                err.chars().take(400).collect()
            };
            CollectResult::Failed(err)
        }
        Err(e) => CollectResult::Failed(e.to_string()),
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

/// Collect the worktrees of sessions that were just archived or deleted.
///
/// Live agents of the affected sessions are dropped first so no process keeps
/// writing into a checkout that is about to be removed. Never fails the
/// caller: outcomes are reported through [`WORKTREE_COLLECT_EVENT`].
pub async fn collect_session_worktrees(
    app: &tauri::AppHandle,
    mgr: &Arc<SessionManager>,
    gone: Vec<SessionMeta>,
) {
    if gone.is_empty() {
        return;
    }
    let sessions = store::load_sessions_index();
    let projects = store::load_projects();
    let candidates = plan_worktree_collects(&sessions, &projects, &gone);
    if candidates.is_empty() {
        let ids: Vec<String> = gone.iter().map(|s| s.id.clone()).collect();
        let _ = app.emit(
            WORKTREE_COLLECT_EVENT,
            WorktreeCollectEvent {
                session_ids: ids,
                path: None,
                removed: false,
                reason: Some("none".into()),
                detail: None,
            },
        );
        return;
    }

    // Stop agents before touching the filesystem.
    for candidate in &candidates {
        for id in &candidate.session_ids {
            mgr.drop_session_agent(app, id).await;
        }
    }

    let projects_for_worker = projects.clone();
    let results = tauri::async_runtime::spawn_blocking(move || {
        candidates
            .into_iter()
            .map(|candidate| {
                let result = collect_worktree_blocking(&candidate.path);
                if result == CollectResult::Removed {
                    clear_worktree_meta_for_path(&candidate.path, &projects_for_worker);
                }
                (candidate, result)
            })
            .collect::<Vec<_>>()
    })
    .await;

    let Ok(results) = results else { return };
    for (candidate, result) in results {
        let (removed, reason, detail) = match result {
            CollectResult::Removed => (true, None, None),
            CollectResult::NotAWorktree => (false, Some("not-a-worktree".to_string()), None),
            CollectResult::Main => (false, Some("main".to_string()), None),
            CollectResult::Unmanaged => (false, Some("unmanaged".to_string()), None),
            CollectResult::Failed(detail) => {
                (false, Some("remove-failed".to_string()), Some(detail))
            }
        };
        let _ = app.emit(
            WORKTREE_COLLECT_EVENT,
            WorktreeCollectEvent {
                session_ids: candidate.session_ids,
                path: Some(candidate.path),
                removed,
                reason,
                detail,
            },
        );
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
        let plan = plan_worktree_collects(std::slice::from_ref(&gone), &projects, std::slice::from_ref(&gone));
        assert!(plan.is_empty());
    }

    #[test]
    fn flagged_session_without_meta_uses_project_path() {
        let mut gone = session("a", Some("p1"), None);
        gone.is_worktree_session = true;
        let projects = vec![project("p1", "/wt/feat")];
        let plan = plan_worktree_collects(std::slice::from_ref(&gone), &projects, std::slice::from_ref(&gone));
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
            &["worktree", "add", "-q", "--detach", linked.to_str().unwrap()]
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
            &["worktree", "add", "-q", "--detach", linked.to_str().unwrap()]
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
            &["worktree", "add", "-q", "--detach", linked.to_str().unwrap()]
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
            &["worktree", "add", "-q", "-b", "feat", linked.to_str().unwrap()]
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
    fn app_created_unmerged_branch_is_kept() {
        let _home = crate::test_support::TestAppHome::new("worktree-collect-branch-unmerged");
        let repo = scratch_repo("branch-unmerged");
        let linked = repo.join("wt-work");
        assert!(git(
            &repo,
            &["worktree", "add", "-q", "-b", "work", linked.to_str().unwrap()]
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
