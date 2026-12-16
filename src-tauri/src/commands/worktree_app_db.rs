// App 侧 worktree 登记库 + 会话命名时的分支检出 / 改名。
//
// 两条主线：
// 1. **登记库**（`{app_data}/worktrees.json`）：记录 App 创建的每一个 worktree，
//    包含 agent-home（independent）模式下用 `git worktree add` 建在主检出旁边的
//    那些。CLI 的 `worktrees.db` 只覆盖 shared 模式，这张表补齐 agent-home 模式，
//    同时是 collect 的所有权依据：只有登记在册（或 CLI 登记在册）的 worktree
//    才会被回收，用户手工建的目录永远不动。
// 2. **回收依据**：collect 只回收登记在册（或 CLI 登记在册）的 worktree，用户
//    手工建的目录永远不动。登记的 `branch` 是 App 为这个 worktree 检出的分支，
//    回收时在「已完全合并」的前提下一起删掉。

// 注意：本文件被 `include!` 进 `commands` 模块，模块级 import（`PathBuf` /
// `tauri::Emitter` 等）已在其它被包含文件里存在，这里不再重复引入。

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
    db.worktrees
        .retain(|row| !app_worktree_paths_equal(&row.path, path));
    if db.worktrees.len() == before {
        return false;
    }
    if let Err(e) = save_app_worktree_db(&db) {
        tracing::warn!("worktree db write failed: {e}");
        return false;
    }
    true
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
    if listed
        .iter()
        .any(|w| app_worktree_paths_equal(&w.path, path))
    {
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

#[cfg(test)]
mod worktree_app_db_tests {
    use super::*;

    #[test]
    fn slug_folds_unsafe_characters() {
        assert_eq!(
            worktree_branch_slug("Fix login bug!"),
            Some("Fix-login-bug".into())
        );
        assert_eq!(worktree_branch_slug("修复 登录"), Some("修复-登录".into()));
    }

    #[test]
    fn registry_round_trips_and_forgets_by_path() {
        let _home = crate::test_support::TestAppHome::new("worktree-app-db");
        let row = new_app_worktree_row("/tmp/wt-a", "/tmp/repo", "a", None, "independent");
        record_app_worktree(row).expect("record");
        assert_eq!(app_worktree_rows().len(), 1);
        assert!(app_worktree_row_for_path("/tmp/wt-a/").is_some());
        assert!(forget_app_worktree("/tmp/wt-a"));
        assert!(app_worktree_rows().is_empty());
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
        .unwrap();
        record_app_worktree(new_app_worktree_row(
            "/tmp/wt-b",
            "/tmp/repo",
            "b2",
            Some("main".into()),
            "shared",
        ))
        .unwrap();
        let rows = app_worktree_rows();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, "b2");
        assert_eq!(rows[0].branch.as_deref(), Some("main"));
    }
}
