#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeProvisionResult {
    pub path: Option<String>,
    pub branch: Option<String>,
    pub name: Option<String>,
    pub mode: String,
    pub reused: bool,
    pub title: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeProvisionedEvent {
    session_id: String,
    path: String,
    branch: String,
    name: String,
    mode: String,
}

static SESSION_LOCKS: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
> = std::sync::OnceLock::new();

fn session_lock(id: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    SESSION_LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(id.to_string())
        .or_default()
        .clone()
}

fn none_result() -> WorktreeProvisionResult {
    WorktreeProvisionResult {
        path: None,
        branch: None,
        name: None,
        mode: "none".into(),
        reused: false,
        title: None,
    }
}

fn existing_binding(meta: &crate::store::SessionMeta) -> Option<WorktreeProvisionResult> {
    let path = meta.worktree_path.as_deref()?.trim();
    if !Path::new(path).is_dir() {
        return None;
    }
    let row = crate::commands::app_worktree_row_for_path(path);
    Some(WorktreeProvisionResult {
        path: Some(path.to_string()),
        branch: meta.worktree_branch.clone(),
        name: row.as_ref().map(|row| row.name.clone()),
        mode: row.map(|row| row.mode).unwrap_or_else(|| "none".into()),
        reused: true,
        title: None,
    })
}

/// 用户没有为新会话开启 worktree 时的结果：已有绑定照常复用，否则不创建。
fn opt_out_result(meta: &crate::store::SessionMeta) -> WorktreeProvisionResult {
    existing_binding(meta).unwrap_or_else(none_result)
}

#[tauri::command]
pub async fn worktree_provision_for_session(
    app: tauri::AppHandle,
    session_id: String,
    first_message: String,
    create_worktree: bool,
) -> Result<WorktreeProvisionResult, String> {
    let lock = session_lock(&session_id);
    let _guard = lock.lock().await;
    let id = session_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut sessions = crate::store::load_sessions_index();
        let meta = sessions
            .drain(..)
            .find(|meta| meta.id == id)
            .ok_or_else(|| "session not found".to_string())?;
        if let Some(result) = existing_binding(&meta) {
            return Ok(result);
        }
        // 用户没有为这个新会话开启 worktree：不创建，只报告现状。
        if !create_worktree {
            return Ok(opt_out_result(&meta));
        }
        if crate::store::user_prompt_count(&crate::store::load_messages(&id)) > 0 {
            return Ok(none_result());
        }
        let project = crate::store::load_projects()
            .into_iter()
            .find(|p| Some(p.id.as_str()) == meta.project_id.as_deref());
        let Some(project) = project else {
            return Ok(none_result());
        };
        if project.id == crate::store::GENERAL_PROJECT_ID
            || project.ssh_alias.is_some()
            || !Path::new(&project.path).is_dir()
        {
            return Ok(none_result());
        }
        let probe = crate::process_util::command("git")
            .args(["-C", &project.path, "rev-parse", "--is-inside-work-tree"])
            .output();
        if !probe.is_ok_and(|o| {
            o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "true"
        }) {
            return Ok(none_result());
        }
        let (title, named_branch) =
            crate::session_title::name_work_for_provision(&id, &first_message).unwrap_or_default();
        let seed = named_branch
            .filter(|name| valid_provision_name(name))
            .or_else(|| {
                crate::commands::worktree_branch_slug(&crate::session_title::heuristic_title(
                    &first_message,
                ))
                .map(|slug| slugify_name(&slug))
                .filter(|name| valid_provision_name(name))
            })
            .unwrap_or_else(|| {
                format!(
                    "wt-{}",
                    id.chars()
                        .filter(char::is_ascii_alphanumeric)
                        .take(8)
                        .collect::<String>()
                )
            });
        let created = create_worktree_core(&project.path, &seed, None)?;
        // 绑定失败时这个 worktree 没有任何会话认领：回滚掉，避免留下既不在
        // 会话里、也不会被归档回收的孤儿目录。
        if let Err(error) = crate::store::set_session_worktree(
            &id,
            Some(created.path.clone()),
            Some(created.branch.clone()),
        ) {
            return Err(rollback_error(&created, error));
        }
        // 标题只是锦上添花：worktree 与绑定都已成立，改名失败不能把整次
        // 创建判成失败（前端会因此删掉刚建的会话）。
        let mut applied_title = if crate::session_title::is_placeholder_title(&meta.title) {
            title
        } else {
            None
        };
        if let Some(title) = applied_title.clone() {
            if let Err(error) = crate::store::rename_session(&id, &title) {
                tracing::warn!("worktree provisioning: session rename failed: {error}");
                applied_title = None;
            }
        }
        let result = WorktreeProvisionResult {
            path: Some(created.path.clone()),
            branch: Some(created.branch.clone()),
            name: Some(created.name.clone()),
            mode: created.mode.clone(),
            reused: false,
            title: applied_title,
        };
        let _ = app.emit(
            "worktree://provisioned",
            WorktreeProvisionedEvent {
                session_id: id,
                path: created.path,
                branch: created.branch,
                name: created.name,
                mode: created.mode,
            },
        );
        Ok(result)
    })
    .await
    .map_err(|e| format!("worktree provisioning worker panicked: {e}"))?
}

/// 创建结果：worktree 路径、名称、已检出的分支与创建模式。
struct CreatedWorktree {
    path: String,
    name: String,
    branch: String,
    mode: String,
    /// 主检出路径，回滚时用它执行 `git worktree remove`。
    main: String,
}

/// 回滚一个刚创建、但后续步骤失败的 worktree（绝不 `--force`）。
///
/// 成功返回 `None`；移除被拒绝时返回带路径的说明，调用方把它拼进错误里，
/// 让用户知道磁盘上还留着什么。
fn rollback_created_worktree(created: &CreatedWorktree) -> Option<String> {
    let removal = if created.mode == "shared" {
        // shared 模式由 CLI 登记库管理：优先走 `grok worktree rm`，避免留下
        // 陈旧登记行；CLI 查不到时退回 git 自己的移除。
        match crate::cli_worktrees::cli_registry_id_for_path_blocking(&created.path) {
            Some(id) => crate::cli_worktrees::cli_worktree_rm_blocking(&id, false),
            None => git(&created.main, &["worktree", "remove", &created.path]),
        }
    } else {
        git(&created.main, &["worktree", "remove", &created.path])
    };
    match removal {
        Ok(()) if !Path::new(&created.path).exists() => {
            crate::commands::forget_app_worktree(&created.path);
            None
        }
        Ok(()) => Some(format!(
            "worktree left at {} (removal reported success but the directory remains)",
            created.path
        )),
        // git / CLI 的原始输出只取前 400 字符，和回收路径的错误口径一致。
        Err(detail) => Some(format!(
            "worktree left at {}: {}",
            created.path,
            detail.chars().take(400).collect::<String>()
        )),
    }
}

/// 把回滚结果拼进原始错误：回滚成功只报原始错误，否则同时报出残留路径。
fn rollback_error(created: &CreatedWorktree, error: String) -> String {
    match rollback_created_worktree(created) {
        Some(left) => format!("{error}; {left}"),
        None => error,
    }
}

/// 按 `session_data_mode` 决定的位置创建 worktree，并登记到 App 登记库。
///
/// shared → `grok worktree create`（CLI 登记库管理）+ `git switch -c`；
/// independent → 主检出旁边的 `git worktree add -b`。两种模式都检出与
/// worktree 同名的分支，名字冲突时追加 `-2`…`-5`。
fn create_worktree_core(
    project_path: &str,
    seed: &str,
    start_ref: Option<&str>,
) -> Result<CreatedWorktree, String> {
    if !valid_provision_name(seed) {
        return Err("invalid worktree name".into());
    }
    let start_ref = sanitize_start_ref(start_ref)?;
    let settings = crate::store::load_settings();
    let mode = crate::agent_home_config::normalize_mode(&settings.session_data_mode).to_string();
    let main = resolve_main_worktree_path(project_path).unwrap_or_else(|| project_path.to_string());
    let (path, name, branch) = if mode == "shared" {
        if !crate::cli_worktrees::cli_available() {
            return Err("Grok Build CLI is required to create a shared worktree".into());
        }
        let path = crate::cli_worktrees::cli_worktree_create_blocking(
            seed,
            start_ref.as_deref(),
            Path::new(project_path),
        )?;
        let mut selected = None;
        let mut last_error = String::from("git switch failed");
        for suffix in ["", "-2", "-3", "-4", "-5"] {
            let candidate = format!("{seed}{suffix}");
            match git(&path, &["switch", "-c", &candidate]) {
                Ok(()) => {
                    selected = Some(candidate);
                    break;
                }
                Err(error) => last_error = error,
            }
        }
        let Some(branch) = selected else {
            // CLI 已经登记了这个 worktree：检不出分支就回滚，否则它既没有
            // App 登记行也没有会话绑定，永远不会被归档回收。
            let created = CreatedWorktree {
                path,
                name: seed.to_string(),
                branch: String::new(),
                mode: mode.clone(),
                main: main.clone(),
            };
            return Err(rollback_error(&created, last_error));
        };
        (path, seed.to_string(), branch)
    } else {
        let mut created = None;
        let mut last_error = String::from("could not create worktree");
        for suffix in ["", "-2", "-3", "-4", "-5"] {
            let name = format!("{seed}{suffix}");
            let target = crate::commands::build_worktree_sibling_path(&main, &name)?;
            if Path::new(&target).exists() {
                continue;
            }
            // 参数块单独成域：借用的 name / target 在移动进 created 之前释放。
            let result = {
                let mut args = vec!["worktree", "add", "-b", name.as_str(), target.as_str()];
                if let Some(reference) = start_ref.as_deref() {
                    args.push(reference);
                }
                git(project_path, &args)
            };
            match result {
                Ok(()) => {
                    created = Some((target, name.clone(), name));
                    break;
                }
                Err(error) => last_error = error,
            }
        }
        created.ok_or(last_error)?
    };
    let created = CreatedWorktree {
        path,
        name,
        branch,
        mode,
        main,
    };
    // 登记失败同样要回滚：没有登记行的目录在回收时会被判成 `unmanaged`，
    // 永远留在磁盘上。
    if let Err(error) = crate::commands::record_app_worktree(crate::commands::new_app_worktree_row(
        &created.path,
        &created.main,
        &created.name,
        Some(created.branch.clone()),
        &created.mode,
    )) {
        return Err(rollback_error(&created, error));
    }
    Ok(created)
}

/// 起始点（分支 / 提交）校验：单个 argv 元素，禁止选项形态与控制字符。
fn sanitize_start_ref(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if value.len() > 256
        || value.contains(['\0', '\n', '\r'])
        || value.starts_with('-')
        || value.contains("..")
    {
        return Err("invalid branch / ref".into());
    }
    Ok(Some(value.to_string()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreateNamedResult {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub mode: String,
}

/// 以调用方给定的名字创建 worktree（不绑定会话）。
///
/// 供分叉 / 恢复代码的分叉流使用：它们先拿到路径，再自行绑定已有会话。
/// 普通会话只有在用户为该会话开启 worktree 选项后，才在首条消息时走
/// `worktree_provision_for_session`。
#[tauri::command]
pub async fn worktree_create_named(
    project_path: String,
    name: String,
    start_point: Option<String>,
) -> Result<WorktreeCreateNamedResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = project_path.trim();
        if project.is_empty() || !Path::new(project).is_dir() {
            return Err("project path is not a directory".into());
        }
        let probe = crate::process_util::command("git")
            .args(["-C", project, "rev-parse", "--is-inside-work-tree"])
            .output();
        if !probe.is_ok_and(|output| {
            output.status.success() && String::from_utf8_lossy(&output.stdout).trim() == "true"
        }) {
            return Err("project path is not a git repository".into());
        }
        let safe_name = crate::commands::sanitize_worktree_name(name.trim())?;
        let created = create_worktree_core(project, &safe_name, start_point.as_deref())?;
        Ok(WorktreeCreateNamedResult {
            path: created.path,
            name: created.name,
            branch: Some(created.branch),
            mode: created.mode,
        })
    })
    .await
    .map_err(|e| format!("worktree create worker panicked: {e}"))?
}

/// 新会话（任务会话 / 会话 API 的 `createWorktree`）所建的 worktree：
/// 基于主检出当前分支，`base` 记下这个起点供后续落地使用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BaseWorktree {
    pub path: String,
    pub name: String,
    pub branch: String,
    pub mode: String,
    pub base: String,
}

/// 是否为本地 git 工作树（`rev-parse --is-inside-work-tree` 为 true）。
pub fn is_git_work_tree(path: &str) -> bool {
    Path::new(path).is_dir()
        && crate::process_util::command("git")
            .args(["-C", path, "rev-parse", "--is-inside-work-tree"])
            .output()
            .is_ok_and(|o| {
                o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "true"
            })
}

/// The main checkout's base as read at one moment: the branch a task branch
/// lands on (the commit itself when HEAD is detached) and the commit HEAD
/// points at. A worktree cut from `commit` does not move when the branch does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BaseSnapshot {
    pub branch: String,
    pub commit: String,
}

/// The main checkout's base snapshot; `None` when the project is not a git
/// work tree or has no commit yet.
pub fn main_checkout_snapshot(project_path: &str) -> Option<BaseSnapshot> {
    if !is_git_work_tree(project_path) {
        return None;
    }
    let main = resolve_main_worktree_path(project_path)?;
    let read = |args: &[&str]| -> Option<String> {
        let output = crate::process_util::command("git")
            .args(["-C", &main])
            .args(args)
            .output()
            .ok()?;
        let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
        (output.status.success() && !value.is_empty()).then_some(value)
    };
    let commit = read(&["rev-parse", "--verify", "-q", "HEAD"])?;
    let branch = read(&["symbolic-ref", "--short", "-q", "HEAD"]).unwrap_or_else(|| commit.clone());
    Some(BaseSnapshot { branch, commit })
}

/// 新 worktree 的起点：主检出当前检出的分支；分离 HEAD 时为其提交。
/// 不是 git 工作树或仓库还没有提交时返回 `None`。
#[cfg_attr(not(test), allow(dead_code))] // the start path reads the snapshot
pub fn main_checkout_base(project_path: &str) -> Option<String> {
    main_checkout_snapshot(project_path).map(|base| base.branch)
}

/// 以 `seed` 为名、按当前 `session_data_mode` 的位置，从主检出当前分支
/// 创建 worktree 并登记（名字冲突追加 `-2`…`-5`）。
pub fn create_worktree_from_main(project_path: &str, seed: &str) -> Result<BaseWorktree, String> {
    let base = main_checkout_snapshot(project_path)
        .ok_or_else(|| "project is not a git repository with a commit".to_string())?;
    create_worktree_at(project_path, seed, &base)
}

/// Creates the worktree from `base.commit`, not from the branch name: a land
/// that moves the branch after `base` was read does not change the start.
/// Recorded as based on `base.branch`, which is where it lands.
pub fn create_worktree_at(
    project_path: &str,
    seed: &str,
    base: &BaseSnapshot,
) -> Result<BaseWorktree, String> {
    let created = create_worktree_core(project_path, seed, Some(&base.commit))?;
    Ok(BaseWorktree {
        path: created.path,
        name: created.name,
        branch: created.branch,
        mode: created.mode,
        base: base.branch.clone(),
    })
}

/// 撤销 [`create_worktree_from_main`]：走归档回收同一条安全路径（绝不
/// `--force`，删除登记行与已合并的分支）。返回残留说明。
pub fn remove_created_worktree(path: &str) -> Result<(), String> {
    match collect_worktree_blocking(path) {
        CollectResult::Removed | CollectResult::NotAWorktree => Ok(()),
        CollectResult::Failed(detail) => Err(format!(
            "worktree left at {path}: {}",
            detail.chars().take(400).collect::<String>()
        )),
        CollectResult::Main => Err(format!("{path} is the main checkout")),
        CollectResult::Unmanaged => Err(format!("worktree left at {path}: not App-managed")),
    }
}

/// 任务会话的 worktree / 分支名：`t-12-add-login`，标题部分转成 ASCII
/// slug，总长不超过 48；标题派生不出时为 `t-12`。
pub fn task_worktree_seed(seq: i64, title: &str) -> String {
    let prefix = format!("t-{seq}");
    let slug = worktree_branch_slug(title)
        .map(|slug| slugify_name(&slug))
        .unwrap_or_default();
    if slug.is_empty() {
        return prefix;
    }
    let mut seed: String = format!("{prefix}-{slug}").chars().take(48).collect();
    while seed.ends_with(['-', '.']) {
        seed.pop();
    }
    if valid_provision_name(&seed) {
        seed
    } else {
        prefix
    }
}

/// 调用方指定的 worktree / 分支名是否可直接使用。
pub fn valid_worktree_seed(name: &str) -> bool {
    valid_provision_name(name)
}

/// 会话 API `createWorktree` 的 worktree 名：调用方给的名字，否则由标题
/// 派生，都不可用时为 `session-<短 id>`。
pub fn session_worktree_seed(name: Option<&str>, title: &str, fallback_id: &str) -> String {
    name.map(str::trim)
        .filter(|name| valid_provision_name(name))
        .map(str::to_string)
        .or_else(|| {
            worktree_branch_slug(title)
                .map(|slug| slugify_name(&slug).chars().take(48).collect::<String>())
                .map(|slug| slug.trim_end_matches(['-', '.']).to_string())
                .filter(|slug| valid_provision_name(slug))
        })
        .unwrap_or_else(|| {
            format!(
                "session-{}",
                fallback_id
                    .chars()
                    .filter(char::is_ascii_alphanumeric)
                    .take(8)
                    .collect::<String>()
            )
        })
}

fn slugify_name(value: &str) -> String {
    let mut slug = String::new();
    let mut separator = false;
    for character in value.chars() {
        if character.is_ascii_alphanumeric() {
            if separator && !slug.is_empty() {
                slug.push('-');
            }
            separator = false;
            slug.push(character.to_ascii_lowercase());
        } else {
            separator = true;
        }
    }
    slug.chars().take(64).collect()
}

fn valid_provision_name(value: &str) -> bool {
    crate::commands::sanitize_worktree_name(value).is_ok() && valid_branch_name(value)
}

fn valid_branch_name(value: &str) -> bool {
    !value.is_empty()
        && !value.contains("..")
        && !value.ends_with(".lock")
        && !value.starts_with(['-', '.'])
        && !value.ends_with(['-', '.'])
        // git 自己会拒绝的字符：空白、控制字符与 `~^:?*[\`。
        && !value
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c))
}

fn git(path: &str, args: &[&str]) -> Result<(), String> {
    let output = crate::process_util::command("git")
        .args(["-C", path])
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if message.is_empty() {
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        } else {
            message
        })
    }
}

fn resolve_main_worktree_path(path: &str) -> Option<String> {
    let output = crate::process_util::command("git")
        .args(["-C", path, "worktree", "list", "--porcelain"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    crate::commands::parse_worktree_porcelain(&String::from_utf8_lossy(&output.stdout))
        .first()
        .map(|entry| entry.path.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::{Path, PathBuf};

    fn git_output(path: &Path, args: &[&str]) -> std::process::Output {
        crate::process_util::command("git")
            .args(["-C", path.to_str().expect("UTF-8 temp path")])
            .args(args)
            .output()
            .expect("git runs")
    }

    fn scratch_repo() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "grok-worktree-provision-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&path).expect("create repository directory");
        assert!(git_output(&path, &["init", "-q", "-b", "main"]).status.success());
        assert!(git_output(&path, &["config", "user.email", "test@example.com"])
            .status
            .success());
        assert!(git_output(&path, &["config", "user.name", "Test"])
            .status
            .success());
        std::fs::write(path.join("README.md"), "test\n").expect("write initial file");
        assert!(git_output(&path, &["add", "README.md"]).status.success());
        // 本机可能有全局 `commit.gpgsign`，临时仓库没有签名密钥。
        assert!(git_output(
            &path,
            &["-c", "commit.gpgsign=false", "commit", "-q", "-m", "initial"]
        )
        .status
        .success());
        path
    }

    #[test]
    fn slugifies_names_and_truncates_to_branch_limit() {
        assert_eq!(slugify_name("Fix Login Bug!"), "fix-login-bug");
        assert_eq!(slugify_name("修复 登录"), "");
        assert_eq!(slugify_name(&"a".repeat(70)), "a".repeat(64));
    }

    #[test]
    fn validates_provision_names_and_branch_boundaries() {
        for valid in ["feature-1", "fix.login", "release_v2"] {
            assert!(valid_provision_name(valid), "{valid}");
        }
        for invalid in ["", "-feature", ".feature", "feature-", "feature.", "a..b", "name.lock", "bad name"] {
            assert!(!valid_branch_name(invalid), "{invalid}");
        }
        assert!(!valid_provision_name("bad name"));
    }

    #[test]
    fn resolves_main_worktree_path_from_a_real_repository() {
        let repo = scratch_repo();
        // macOS 的临时目录是符号链接（/var → /private/var），git 返回解析后的路径。
        let resolved = resolve_main_worktree_path(repo.to_str().unwrap()).expect("main worktree");
        let expected = std::fs::canonicalize(&repo).expect("canonical repo path");
        let actual = std::fs::canonicalize(&resolved).expect("canonical resolved path");
        assert_eq!(actual, expected);
        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn independent_worktree_creation_is_registered_and_existing_binding_reuses_it() {
        let _home = crate::test_support::TestAppHome::new("worktree-provision");
        let repo = scratch_repo();
        let main = repo.to_str().expect("UTF-8 temp path");
        let name = "provision-test";
        let target = crate::commands::build_worktree_sibling_path(main, name).unwrap();
        git(main, &["worktree", "add", "-b", name, &target]).expect("create independent worktree");
        crate::commands::record_app_worktree(crate::commands::new_app_worktree_row(
            &target, main, name, Some(name.to_string()), "independent",
        )).expect("record worktree");
        let meta: crate::store::SessionMeta = serde_json::from_value(json!({
            "id": "provision-session",
            "title": "Test",
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z",
            "worktreePath": target,
            "worktreeBranch": name,
        })).expect("session metadata");
        let reused = existing_binding(&meta).expect("existing binding");
        assert!(reused.reused);
        assert_eq!(reused.path.as_deref(), Some(target.as_str()));
        assert_eq!(reused.branch.as_deref(), Some(name));
        assert_eq!(reused.name.as_deref(), Some(name));
        assert_eq!(reused.mode, "independent");
        git(main, &["worktree", "remove", &target]).expect("remove test worktree");
        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn opt_out_never_creates_and_still_reports_an_existing_binding() {
        let _home = crate::test_support::TestAppHome::new("worktree-provision-opt-out");
        let repo = scratch_repo();
        let main = repo.to_str().expect("UTF-8 temp path");
        let name = "opt-out-test";
        let target = crate::commands::build_worktree_sibling_path(main, name).unwrap();
        let unbound: crate::store::SessionMeta = serde_json::from_value(json!({
            "id": "opt-out-session",
            "title": "Test",
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z",
        }))
        .expect("session metadata");
        let skipped = opt_out_result(&unbound);
        assert_eq!(skipped.mode, "none");
        assert!(skipped.path.is_none());
        assert!(!skipped.reused);
        assert!(!Path::new(&target).exists(), "opt-out must not create a worktree");

        git(main, &["worktree", "add", "-b", name, &target]).expect("create independent worktree");
        crate::commands::record_app_worktree(crate::commands::new_app_worktree_row(
            &target, main, name, Some(name.to_string()), "independent",
        ))
        .expect("record worktree");
        let bound: crate::store::SessionMeta = serde_json::from_value(json!({
            "id": "opt-out-bound-session",
            "title": "Test",
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z",
            "worktreePath": target,
            "worktreeBranch": name,
        }))
        .expect("session metadata");
        let reused = opt_out_result(&bound);
        assert!(reused.reused);
        assert_eq!(reused.path.as_deref(), Some(target.as_str()));
        git(main, &["worktree", "remove", &target]).expect("remove test worktree");
        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn rollback_removes_a_clean_worktree_and_reports_a_dirty_one() {
        let _home = crate::test_support::TestAppHome::new("worktree-provision-rollback");
        let repo = scratch_repo();
        let main = repo.to_str().expect("UTF-8 temp path");
        let name = "rollback-test";
        let target = crate::commands::build_worktree_sibling_path(main, name).unwrap();
        let created = CreatedWorktree {
            path: target.clone(),
            name: name.to_string(),
            branch: name.to_string(),
            mode: "independent".into(),
            main: main.to_string(),
        };

        // 干净的新 worktree：回滚要连目录带登记行一起清掉。
        git(main, &["worktree", "add", "-b", name, &target]).expect("create worktree");
        crate::commands::record_app_worktree(crate::commands::new_app_worktree_row(
            &target,
            main,
            name,
            Some(name.to_string()),
            "independent",
        ))
        .expect("record worktree");
        assert!(rollback_created_worktree(&created).is_none());
        assert!(!Path::new(&target).exists());
        assert!(crate::commands::app_worktree_row_for_path(&target).is_none());

        // 有未提交改动：回滚绝不强制，目录留下并在错误里报出路径。
        // 上一轮回滚只删目录、保留了分支，所以这里用 detached 重新建。
        git(main, &["worktree", "add", "--detach", &target]).expect("recreate worktree");
        std::fs::write(Path::new(&target).join("dirty.txt"), "wip\n").expect("dirty the worktree");
        let left = rollback_created_worktree(&created).expect("a dirty tree must be reported");
        assert!(left.contains(&target), "leftover detail must name the path: {left}");
        assert!(Path::new(&target).exists());
        let error = rollback_error(&created, "bind failed".to_string());
        assert!(error.contains("bind failed") && error.contains(&target));

        git(main, &["worktree", "remove", "--force", &target]).expect("test teardown");
        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn task_seeds_carry_the_key_and_an_ascii_title_slug() {
        assert_eq!(task_worktree_seed(12, "Add login"), "t-12-add-login");
        assert_eq!(task_worktree_seed(3, "修复 登录"), "t-3");
        assert_eq!(task_worktree_seed(4, "  "), "t-4");
        let long = task_worktree_seed(7, &"word ".repeat(30));
        assert!(long.len() <= 48 && long.starts_with("t-7-word"), "{long}");
        assert!(valid_provision_name(&long), "{long}");
        assert_eq!(task_worktree_seed(9, "Fix: the ~bug~?"), "t-9-fix-the-bug");
    }

    #[test]
    fn session_seeds_prefer_a_valid_name_then_the_title() {
        assert_eq!(session_worktree_seed(Some("my-wt"), "Title", "abc"), "my-wt");
        assert_eq!(session_worktree_seed(None, "Fix Login", "abc"), "fix-login");
        assert_eq!(
            session_worktree_seed(None, "修复", "1234-5678-90"),
            "session-12345678"
        );
        assert!(!valid_worktree_seed("bad name"));
    }

    #[test]
    fn worktree_from_main_branches_off_the_checked_out_branch_and_rolls_back() {
        let _home = crate::test_support::TestAppHome::new("worktree-from-main");
        let mut settings = crate::store::load_settings();
        settings.session_data_mode = "independent".into();
        crate::store::save_settings(&settings).unwrap();
        let repo = scratch_repo();
        let main = repo.to_str().expect("UTF-8 temp path");
        assert!(git_output(&repo, &["switch", "-q", "-c", "develop"]).status.success());

        assert_eq!(main_checkout_base(main).as_deref(), Some("develop"));
        let first = create_worktree_from_main(main, "t-1-login").unwrap();
        let second = create_worktree_from_main(main, "t-1-login").unwrap();
        assert_eq!(first.branch, "t-1-login");
        assert_eq!(second.branch, "t-1-login-2", "collisions get a suffix");
        assert_eq!(first.base, "develop");
        assert_eq!(first.mode, "independent");
        // From inside a linked worktree the base is still the main checkout's.
        assert_eq!(main_checkout_base(&first.path).as_deref(), Some("develop"));
        assert!(crate::commands::app_worktree_row_for_path(&first.path).is_some());

        for created in [&first, &second] {
            remove_created_worktree(&created.path).unwrap();
            assert!(!Path::new(&created.path).exists());
            assert!(crate::commands::app_worktree_row_for_path(&created.path).is_none());
            let branch = git_output(&repo, &["rev-parse", "--verify", "-q", &created.branch]);
            assert!(!branch.status.success(), "{} survived", created.branch);
        }

        let detached = git_output(&repo, &["rev-parse", "HEAD"]);
        let sha = String::from_utf8_lossy(&detached.stdout).trim().to_string();
        assert!(git_output(&repo, &["switch", "-q", "--detach"]).status.success());
        assert_eq!(main_checkout_base(main), Some(sha));
        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn non_git_folders_have_no_base() {
        let dir = std::env::temp_dir().join(format!("grok-no-git-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.to_str().unwrap();
        assert!(!is_git_work_tree(path));
        assert_eq!(main_checkout_base(path), None);
        assert!(create_worktree_from_main(path, "t-1").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
