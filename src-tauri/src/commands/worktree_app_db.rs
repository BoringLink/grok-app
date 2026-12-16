// App 侧 worktree 登记库 + 会话命名时的分支检出 / 改名。
//
// 两条主线：
// 1. **登记库**（`{app_data}/worktrees.json`）：记录 App 创建的每一个 worktree，
//    包含 agent-home（independent）模式下用 `git worktree add` 建在主检出旁边的
//    那些。CLI 的 `worktrees.db` 只覆盖 shared 模式，这张表补齐 agent-home 模式，
//    同时是 collect 的所有权依据：只有登记在册（或 CLI 登记在册）的 worktree
//    才会被回收，用户手工建的目录永远不动。
// 2. **分支命名跟随会话命名**：创建 worktree 时不检出任何分支（保持 detached），
//    第一次会话命名（自动标题或手动重命名）时才在 worktree 里检出分支，之后会话
//    再次改名则把 App 建的分支一起改名。

// 注意：本文件被 `include!` 进 `commands` 模块，模块级 import（`PathBuf` /
// `tauri::Emitter` 等）已在其它被包含文件里存在，这里不再重复引入。

/// 分支命名结果事件（UI 据此刷新会话徽标与 worktree 列表）。
pub const WORKTREE_BRANCH_EVENT: &str = "worktree://branch";

/// 登记库文件：`{app_data}/worktrees.json`。
fn app_worktree_db_path() -> std::path::PathBuf {
    crate::paths::app_data_root().join("worktrees.json")
}

/// 一条 App 创建的 worktree 记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWorktreeRow {
    /// 稳定 id（路径的规范化形式派生，仅用于 UI key）。
    pub id: String,
    /// worktree 目录绝对路径。
    pub path: String,
    /// 主检出路径（`git worktree list --porcelain` 第一条）。
    pub main_path: String,
    /// 创建时用户输入的名字。
    pub name: String,
    /// 当前分支；detached 时为 `None`。
    pub branch: Option<String>,
    /// `shared`（CLI 登记）| `independent`（agent-home，App 登记）。
    pub mode: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppWorktreeDb {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    worktrees: Vec<AppWorktreeRow>,
}

/// 登记库 id：路径的十六进制摘要，避免把路径里的分隔符带进 id。
fn app_worktree_id(path: &str) -> String {
    let normalized = normalize_fs_path(path);
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in normalized.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("wt-{hash:016x}")
}

/// 登记库路径比较：先按规范化字符串比，再回退到真实路径。
///
/// git 报告的是解析后的路径（macOS `/var` → `/private/var`），登记的是创建时
/// 拿到的路径，两者必须视为同一条记录。
fn app_worktree_paths_equal(a: &str, b: &str) -> bool {
    if worktree_paths_equal(a, b) {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

/// 读取登记库；文件缺失 / 损坏时按空库处理（损坏会记录日志，不静默丢写）。
fn load_app_worktree_db() -> AppWorktreeDb {
    let path = app_worktree_db_path();
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return AppWorktreeDb::default(),
        Err(e) => {
            tracing::warn!("worktree db read failed: {e}");
            return AppWorktreeDb::default();
        }
    };
    match serde_json::from_str::<AppWorktreeDb>(&raw) {
        Ok(db) => db,
        Err(e) => {
            tracing::warn!("worktree db parse failed: {e}");
            AppWorktreeDb::default()
        }
    }
}

fn save_app_worktree_db(db: &AppWorktreeDb) -> Result<(), String> {
    let path = app_worktree_db_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_string_pretty(db).map_err(|e| e.to_string())?;
    std::fs::write(&path, body).map_err(|e| e.to_string())
}

/// 登记库里的全部记录。
pub fn app_worktree_rows() -> Vec<AppWorktreeRow> {
    load_app_worktree_db().worktrees
}

/// 路径对应的登记记录（按 git / CLI 容忍的路径比较）。
pub fn app_worktree_row_for_path(path: &str) -> Option<AppWorktreeRow> {
    app_worktree_rows()
        .into_iter()
        .find(|row| app_worktree_paths_equal(&row.path, path))
}

/// 登记（或按路径更新）一条 worktree 记录。
pub fn record_app_worktree(row: AppWorktreeRow) -> Result<(), String> {
    let mut db = load_app_worktree_db();
    db.version = 1;
    match db
        .worktrees
        .iter_mut()
        .find(|r| app_worktree_paths_equal(&r.path, &row.path))
    {
        Some(existing) => {
            existing.branch = row.branch;
            existing.mode = row.mode;
            existing.main_path = row.main_path;
            existing.name = row.name;
        }
        None => db.worktrees.push(row),
    }
    save_app_worktree_db(&db)
}

/// 从登记库移除一条记录；返回是否真的移除了记录。
pub fn forget_app_worktree(path: &str) -> bool {
    let mut db = load_app_worktree_db();
    let before = db.worktrees.len();
    db.worktrees.retain(|row| !app_worktree_paths_equal(&row.path, path));
    if db.worktrees.len() == before {
        return false;
    }
    if let Err(e) = save_app_worktree_db(&db) {
        tracing::warn!("worktree db write failed: {e}");
        return false;
    }
    true
}

/// 更新登记记录的分支（会话命名后调用）。
fn set_app_worktree_branch(path: &str, branch: Option<&str>) {
    let mut db = load_app_worktree_db();
    let Some(row) = db
        .worktrees
        .iter_mut()
        .find(|r| app_worktree_paths_equal(&r.path, path))
    else {
        return;
    };
    row.branch = branch.map(str::to_string);
    if let Err(e) = save_app_worktree_db(&db) {
        tracing::warn!("worktree db write failed: {e}");
    }
}

/// 构造一条新记录（创建成功后调用）。
pub fn new_app_worktree_row(
    path: &str,
    main_path: &str,
    name: &str,
    branch: Option<String>,
    mode: &str,
) -> AppWorktreeRow {
    AppWorktreeRow {
        id: app_worktree_id(path),
        path: normalize_fs_path(path),
        main_path: normalize_fs_path(main_path),
        name: name.to_string(),
        branch,
        mode: mode.to_string(),
        created_at: chrono::Utc::now().to_rfc3339(),
    }
}

// ── Settings 面板：列表 / 清理 ──────────────────────────────────────────────

/// 一条记录 + 磁盘现状。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWorktreeEntry {
    #[serde(flatten)]
    pub row: AppWorktreeRow,
    /// `ok` | `missing` | `unregistered`。
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWorktreeListResult {
    /// 登记库文件路径。
    pub db_path: String,
    pub worktrees: Vec<AppWorktreeEntry>,
}

/// 记录对应的磁盘现状。
fn app_worktree_status(path: &str) -> &'static str {
    if !std::path::Path::new(path).is_dir() {
        return "missing";
    }
    let listed = crate::process_util::command("git")
        .args(["-C", path, "worktree", "list", "--porcelain"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_worktree_porcelain(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_default();
    if listed.iter().any(|w| app_worktree_paths_equal(&w.path, path)) {
        "ok"
    } else {
        "unregistered"
    }
}

/// 列出 App 登记的 worktree（含 agent-home 模式）。
#[tauri::command]
pub async fn app_worktrees_list() -> Result<AppWorktreeListResult, String> {
    let db_path = app_worktree_db_path().to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let worktrees = app_worktree_rows()
            .into_iter()
            .map(|row| AppWorktreeEntry {
                status: app_worktree_status(&row.path).to_string(),
                row,
            })
            .collect();
        AppWorktreeListResult { db_path, worktrees }
    })
    .await
    .map_err(|e| format!("app worktrees list worker panicked: {e}"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWorktreeRebuildResult {
    /// 被清掉的失效记录数。
    pub removed: usize,
    /// 清理后仍保留的记录数。
    pub remaining: usize,
}

/// 清理登记库：丢弃目录已不存在或已不再是注册 worktree 的记录。
///
/// 只改登记库，不动磁盘上的任何目录。
#[tauri::command]
pub async fn app_worktrees_rebuild() -> Result<AppWorktreeRebuildResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let rows = app_worktree_rows();
        let before = rows.len();
        let kept: Vec<AppWorktreeRow> = rows
            .into_iter()
            .filter(|row| app_worktree_status(&row.path) == "ok")
            .collect();
        let removed = before - kept.len();
        if removed > 0 {
            let db = AppWorktreeDb {
                version: 1,
                worktrees: kept.clone(),
            };
            save_app_worktree_db(&db)?;
        }
        Ok(AppWorktreeRebuildResult {
            removed,
            remaining: kept.len(),
        })
    })
    .await
    .map_err(|e| format!("app worktrees rebuild worker panicked: {e}"))?
}

// ── 分支命名跟随会话命名 ────────────────────────────────────────────────────

/// 分支命名结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBranchEvent {
    pub session_id: String,
    pub path: String,
    pub branch: Option<String>,
    /// `created` | `renamed` | `kept` | `failed`。
    pub outcome: String,
    /// `outcome == "failed"` 时的 git 消息。
    pub detail: Option<String>,
}

/// 由会话标题派生分支名。
///
/// 规则：空白与 git 非法字符折叠为 `-`；保留字母 / 数字（含非 ASCII）与 `_` `.`；
/// 不以 `-` `.` 开头，不以 `.` / `.lock` 结尾，不含 `..`；最长 60 字符。
/// 无法派生时返回 `None`（调用方回退到会话 id）。
pub fn worktree_branch_slug(title: &str) -> Option<String> {
    let mut out = String::new();
    let mut pending_dash = false;
    for ch in title.trim().chars() {
        if ch.is_alphanumeric() || ch == '_' || ch == '.' {
            if pending_dash && !out.is_empty() {
                out.push('-');
            }
            pending_dash = false;
            out.push(ch);
        } else {
            pending_dash = true;
        }
    }
    // 截断后再清理边界字符，避免截断制造非法结尾。
    let mut slug: String = out.chars().take(60).collect();
    while slug.ends_with('-') || slug.ends_with('.') {
        slug.pop();
    }
    let slug = slug.trim_start_matches(['-', '.']).to_string();
    if slug.is_empty() || slug.contains("..") || slug.ends_with(".lock") {
        return None;
    }
    Some(slug)
}

/// 会话 id 的短回退分支名（标题派不出名字时使用）。
fn fallback_branch_slug(session_id: &str) -> String {
    let short: String = session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    if short.is_empty() {
        "worktree".to_string()
    } else {
        format!("worktree-{short}")
    }
}

/// 解析 worktree 当前分支；detached 返回 `None`。
fn current_worktree_branch(path: &str) -> Option<String> {
    let out = crate::process_util::command("git")
        .args(["-C", path, "rev-parse", "--abbrev-ref", "HEAD"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let branch = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!branch.is_empty() && branch != "HEAD").then_some(branch)
}

fn run_git_in(path: &str, args: &[&str]) -> Result<(), String> {
    let out = crate::process_util::command("git")
        .args(["-C", path])
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let err = if err.is_empty() {
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    } else {
        err
    };
    Err(err.chars().take(400).collect())
}

/// 检出 / 改名分支，使 worktree 的分支与会话标题一致。
///
/// - detached → `git switch -c <slug>`（名字被占用时追加 `-2`…`-5`）。
/// - 已在分支上且该分支正是登记在会话上的那个 → `git branch -m <slug>`。
/// - 用户自己切到了别的分支 → 保持不动（`kept`）。
fn sync_worktree_branch_blocking(
    path: &str,
    recorded: Option<&str>,
    desired: &str,
) -> (String, Option<String>, Option<String>) {
    let current = current_worktree_branch(path);
    match current {
        None => {
            for suffix in ["", "-2", "-3", "-4", "-5"] {
                let candidate = format!("{desired}{suffix}");
                if run_git_in(path, &["switch", "-c", &candidate]).is_ok() {
                    return ("created".into(), Some(candidate), None);
                }
            }
            let detail = run_git_in(path, &["switch", "-c", desired])
                .err()
                .unwrap_or_else(|| "git switch failed".into());
            ("failed".into(), None, Some(detail))
        }
        Some(branch) => {
            let app_owned = recorded.map(str::trim) == Some(branch.as_str());
            if !app_owned || branch == desired {
                return ("kept".into(), Some(branch), None);
            }
            for suffix in ["", "-2", "-3", "-4", "-5"] {
                let candidate = format!("{desired}{suffix}");
                if run_git_in(path, &["branch", "-m", &candidate]).is_ok() {
                    return ("renamed".into(), Some(candidate), None);
                }
            }
            ("kept".into(), Some(branch), None)
        }
    }
}

/// 会话被命名时，同步它绑定 worktree 的分支。
///
/// 最佳努力：任何失败都不影响命名本身，结果通过 [`WORKTREE_BRANCH_EVENT`] 通知 UI。
pub async fn name_worktree_branch_for_session(
    app: &tauri::AppHandle,
    session_id: &str,
    title: &str,
) {
    let sessions = store::load_sessions_index();
    let projects = store::load_projects();
    let Some(session) = sessions.iter().find(|s| s.id == session_id) else {
        return;
    };
    if !session.is_worktree_session && session.worktree_path.is_none() {
        return;
    }
    let path = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .or_else(|| {
            session
                .project_id
                .as_deref()
                .and_then(|id| projects.iter().find(|p| p.id == id))
                .map(|p| p.path.trim().to_string())
                .filter(|p| !p.is_empty())
        });
    let Some(path) = path else { return };
    if !std::path::Path::new(&path).is_dir() {
        return;
    }
    let recorded = session.worktree_branch.clone();
    let desired = worktree_branch_slug(title).unwrap_or_else(|| fallback_branch_slug(session_id));
    let id = session_id.to_string();
    let path_for_worker = path.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        sync_worktree_branch_blocking(&path_for_worker, recorded.as_deref(), &desired)
    })
    .await;
    let Ok((outcome, branch, detail)) = result else {
        return;
    };

    if let Some(branch) = branch.as_deref() {
        // 会话 meta 与登记库都要跟上，徽标 / collect 才能看到真实分支。
        if let Err(e) = store::set_session_worktree(&id, Some(path.clone()), Some(branch.into())) {
            tracing::warn!("worktree branch meta write failed: {e}");
        }
        set_app_worktree_branch(&path, Some(branch));
    }

    let _ = app.emit(
        WORKTREE_BRANCH_EVENT,
        WorktreeBranchEvent {
            session_id: id,
            path,
            branch,
            outcome,
            detail,
        },
    );
}

#[cfg(test)]
mod worktree_app_db_tests {
    use super::*;

    #[test]
    fn slug_folds_unsafe_characters() {
        assert_eq!(worktree_branch_slug("Fix login bug!"), Some("Fix-login-bug".into()));
        assert_eq!(
            worktree_branch_slug("  feat: add  worktree  "),
            Some("feat-add-worktree".into())
        );
        assert_eq!(worktree_branch_slug("修复 登录"), Some("修复-登录".into()));
    }

    #[test]
    fn slug_rejects_unusable_titles() {
        assert_eq!(worktree_branch_slug(""), None);
        assert_eq!(worktree_branch_slug("!!!"), None);
        assert_eq!(worktree_branch_slug(".."), None);
        assert_eq!(worktree_branch_slug("-lead"), Some("lead".into()));
        assert_eq!(worktree_branch_slug("a.lock"), None);
    }

    #[test]
    fn slug_is_length_bounded_and_trimmed() {
        let slug = worktree_branch_slug(&"x".repeat(120)).expect("slug");
        assert_eq!(slug.chars().count(), 60);
        let trimmed = worktree_branch_slug(&format!("{}-", "y".repeat(80))).expect("slug");
        assert!(!trimmed.ends_with('-'));
    }

    #[test]
    fn registry_round_trips_and_forgets_by_path() {
        let _home = crate::test_support::TestAppHome::new("worktree-app-db");
        let row = new_app_worktree_row("/tmp/wt-a", "/tmp/repo", "a", None, "independent");
        record_app_worktree(row.clone()).expect("record");
        assert_eq!(app_worktree_rows().len(), 1);
        assert!(app_worktree_row_for_path("/tmp/wt-a/").is_some());

        set_app_worktree_branch("/tmp/wt-a", Some("feat"));
        assert_eq!(
            app_worktree_row_for_path("/tmp/wt-a").and_then(|r| r.branch),
            Some("feat".into())
        );

        assert!(forget_app_worktree("/tmp/wt-a"));
        assert!(app_worktree_rows().is_empty());
        assert!(!forget_app_worktree("/tmp/wt-a"));
    }

    #[test]
    fn recording_the_same_path_updates_in_place() {
        let _home = crate::test_support::TestAppHome::new("worktree-app-db-upsert");
        record_app_worktree(new_app_worktree_row(
            "/tmp/wt-b",
            "/tmp/repo",
            "b",
            None,
            "shared",
        ))
        .expect("record");
        record_app_worktree(new_app_worktree_row(
            "/tmp/wt-b",
            "/tmp/repo",
            "b2",
            Some("main".into()),
            "shared",
        ))
        .expect("update");
        let rows = app_worktree_rows();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, "b2");
        assert_eq!(rows[0].branch.as_deref(), Some("main"));
    }

    #[test]
    fn fallback_slug_is_stable_and_safe() {
        assert_eq!(fallback_branch_slug("ab-cd-ef-gh-ij"), "worktree-abcdefgh");
        assert_eq!(fallback_branch_slug("---"), "worktree");
    }

    fn git(dir: &std::path::Path, args: &[&str]) -> std::process::Output {
        crate::process_util::command("git")
            .args(["-C", dir.to_str().expect("utf-8 path")])
            .args(args)
            .output()
            .expect("git runs")
    }

    fn scratch_repo(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "grok-worktree-branch-{tag}-{}",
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
        assert!(git(
            &dir,
            &["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]
        )
        .status
        .success());
        dir
    }

    #[test]
    fn detached_worktree_gets_a_branch_named_after_the_session() {
        let repo = scratch_repo("create");
        let linked = repo.join("wt");
        assert!(git(&repo, &["worktree", "add", "-q", "--detach", linked.to_str().unwrap()])
            .status
            .success());

        let (outcome, branch, _) =
            sync_worktree_branch_blocking(linked.to_str().unwrap(), None, "fix-login");
        assert_eq!(outcome, "created");
        assert_eq!(branch.as_deref(), Some("fix-login"));
        assert_eq!(
            current_worktree_branch(linked.to_str().unwrap()).as_deref(),
            Some("fix-login")
        );
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn app_owned_branch_follows_a_rename_and_keeps_user_branches() {
        let repo = scratch_repo("rename");
        let linked = repo.join("wt");
        assert!(git(
            &repo,
            &["worktree", "add", "-q", "-b", "old-name", linked.to_str().unwrap()]
        )
        .status
        .success());

        // 会话登记的分支就是当前分支 → 跟随会话改名。
        let (outcome, branch, _) =
            sync_worktree_branch_blocking(linked.to_str().unwrap(), Some("old-name"), "new-name");
        assert_eq!(outcome, "renamed");
        assert_eq!(branch.as_deref(), Some("new-name"));

        // 用户自己切到别的分支 → 不动。
        assert!(git(&repo, &["branch", "other"]).status.success());
        assert!(git(&linked, &["switch", "-q", "other"]).status.success());
        let (outcome, branch, _) =
            sync_worktree_branch_blocking(linked.to_str().unwrap(), Some("new-name"), "third");
        assert_eq!(outcome, "kept");
        assert_eq!(branch.as_deref(), Some("other"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn taken_branch_name_gets_a_suffix() {
        let repo = scratch_repo("suffix");
        assert!(git(&repo, &["branch", "taken"]).status.success());
        let linked = repo.join("wt");
        assert!(git(&repo, &["worktree", "add", "-q", "--detach", linked.to_str().unwrap()])
            .status
            .success());

        let (outcome, branch, _) =
            sync_worktree_branch_blocking(linked.to_str().unwrap(), None, "taken");
        assert_eq!(outcome, "created");
        assert_eq!(branch.as_deref(), Some("taken-2"));
        let _ = std::fs::remove_dir_all(&repo);
    }
}
