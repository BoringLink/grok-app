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
        let branch = session_branch_seed(
            named_branch.as_deref(),
            title.as_deref(),
            &first_message,
            &id,
        );
        // 离线回退用与 sessionAutoTitle 一致的 heuristic_title：之后 refine_title_in_background
        // 仍能用 LLM 标题替换它；已拿到 LLM 标题时保留，不被覆盖。
        let title = title.or_else(|| {
            let fallback = crate::session_title::heuristic_title(&first_message);
            (!fallback.is_empty()).then_some(fallback)
        });
        let created = create_worktree_core(&project.path, &branch, None)?;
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
            } else {
                // 同步 Host live meta：否则 warm / parked 会话之后的 session://state
                // 或 sessionConnect 快照会带着旧占位标题把刚写的标题冲掉。
                if let Some(mgr) = tauri::Manager::try_state::<Arc<SessionManager>>(&app) {
                    let _ = mgr.apply_title(&app, &id, &title);
                }
                let _ = app.emit(
                    "session://title",
                    serde_json::json!({ "sessionId": id, "title": title }),
                );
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
/// `branch` 必须是通过严格 git ref 规则（`git check-ref-format --branch` 等价 + ≤120 字节）的合法分支名
/// （例如 `feat/login`、`my-branch`、`BoringLink/123-slug`）。
/// worktree 目录名把 `/` 映射为 `-`（如分支 `feat/login` 对应目录名 `feat-login`），
/// 避免 `grok worktree create` 洗掉斜杠导致登记名与目录错位。
///
/// shared → `grok worktree create <dir>` + `git switch -c <branch>`；
/// independent → `git worktree add -b <branch> <sibling dir>`。名字冲突时追加 `-2`…`-5`（shared 到 `-8`）。
/// 分支加冲突后缀（`-2`…`-8`）：总字节数超 `MAX_BRANCH_REF_BYTES` 时截短最后一段尾部并去掉末尾 `-` / `.`，
/// 保证靠近上限的种子也能完成重试且仍符合 git ref 规则。无法保留非空尾段时返回 `None`。
fn branch_with_suffix(branch: &str, suffix: &str) -> Option<String> {
    if suffix.is_empty() {
        return is_valid_session_branch(branch).then(|| branch.to_string());
    }
    let (head, leaf) = branch.rsplit_once('/').unwrap_or(("", branch));
    let head_prefix = if head.is_empty() {
        String::new()
    } else {
        format!("{head}/")
    };
    let leaf_budget =
        MAX_BRANCH_REF_BYTES.saturating_sub(head_prefix.len() + suffix.len());
    let mut end = leaf.len().min(leaf_budget);
    while end > 0 && !leaf.is_char_boundary(end) {
        end -= 1;
    }
    let mut kept = &leaf[..end];
    while kept.ends_with(['-', '.']) {
        kept = &kept[..kept.len() - 1];
    }
    if kept.is_empty() {
        return None;
    }
    let candidate = format!("{head_prefix}{kept}{suffix}");
    is_valid_session_branch(&candidate).then_some(candidate)
}

fn create_worktree_core(
    project_path: &str,
    branch: &str,
    start_ref: Option<&str>,
) -> Result<CreatedWorktree, String> {
    if !is_valid_session_branch(branch) {
        return Err(
            "invalid branch name (must pass git check-ref-format --branch and be <= 120 bytes)"
                .into(),
        );
    }
    let seed = flat_worktree_name(branch);
    if !valid_provision_name(&seed) {
        return Err("invalid worktree directory name derived from branch".into());
    }
    let start_ref = sanitize_start_ref(start_ref)?;
    let settings = crate::store::load_settings();
    let mode = crate::agent_home_config::normalize_mode(&settings.session_data_mode).to_string();
    let main = resolve_main_worktree_path(project_path).unwrap_or_else(|| project_path.to_string());
    let (path, name, branch) = if mode == "shared" {
        if !crate::cli_worktrees::cli_available() {
            return Err("Grok Build CLI is required to create a shared worktree".into());
        }
        // `grok worktree create <name>` 遇到同名 worktree 会直接报错，因此把整个候选名
        // 的冲突重试放在循环内；目录名与分支名使用同一后缀。
        let mut shared_created = None;
        let mut last_error = String::from("grok worktree create failed");
        for suffix in ["", "-2", "-3", "-4", "-5", "-6", "-7", "-8"] {
            let Some(candidate_branch) = branch_with_suffix(branch, suffix) else {
                continue;
            };
            let candidate_name = flat_worktree_name(&candidate_branch);
            match crate::cli_worktrees::cli_worktree_create_blocking(
                &candidate_name,
                start_ref.as_deref(),
                Path::new(project_path),
            ) {
                Ok(path) => {
                    match git(&path, &["switch", "-c", &candidate_branch]) {
                        Ok(()) => {
                            shared_created = Some((path, candidate_name, candidate_branch));
                            break;
                        }
                        Err(error) => {
                            let cleanup = CreatedWorktree {
                                path: path.clone(),
                                name: candidate_name.clone(),
                                branch: String::new(),
                                mode: mode.clone(),
                                main: main.clone(),
                            };
                            last_error = rollback_error(&cleanup, error);
                            continue;
                        }
                    }
                }
                Err(error) => last_error = error,
            }
        }
        shared_created.ok_or(last_error)?
    } else {
        let mut created = None;
        let mut last_error = String::from("could not create worktree");
        for suffix in ["", "-2", "-3", "-4", "-5"] {
            let Some(candidate_branch) = branch_with_suffix(branch, suffix) else {
                continue;
            };
            let name = flat_worktree_name(&candidate_branch);
            let target = crate::commands::build_worktree_sibling_path(&main, &name)?;
            if Path::new(&target).exists() {
                continue;
            }
            // 参数块单独成域：借用的 candidate_branch / target 在移动进 created 之前释放。
            let result = {
                let mut args = vec![
                    "worktree",
                    "add",
                    "-b",
                    candidate_branch.as_str(),
                    target.as_str(),
                ];
                if let Some(reference) = start_ref.as_deref() {
                    args.push(reference);
                }
                git(project_path, &args)
            };
            match result {
                Ok(()) => {
                    created = Some((target, name, candidate_branch));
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

/// 以调用方给定的分支名（符合严格 git ref 规则即可，如 `feat/foo` 或 `my-branch`）创建 worktree（不绑定会话）。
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
        let created = create_worktree_core(project, name.trim(), start_point.as_deref())?;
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

/// 以符合分支规格的 `branch_seed` 为名、按当前 `session_data_mode` 的位置，从主检出当前分支
/// 创建 worktree 并登记（名字冲突追加 `-2`…`-5`）。
pub fn create_worktree_from_main(project_path: &str, branch_seed: &str) -> Result<BaseWorktree, String> {
    let base = main_checkout_snapshot(project_path)
        .ok_or_else(|| "project is not a git repository with a commit".to_string())?;
    create_worktree_at(project_path, branch_seed, &base)
}

/// Creates the worktree from `base.commit`, not from the branch name: a land
/// that moves the branch after `base` was read does not change the start.
/// Recorded as based on `base.branch`, which is where it lands.
/// `branch_seed` must pass the strict git branch ref validator (≤120 bytes, `git check-ref-format --branch`).
pub fn create_worktree_at(
    project_path: &str,
    branch_seed: &str,
    base: &BaseSnapshot,
) -> Result<BaseWorktree, String> {
    let created = create_worktree_core(project_path, branch_seed, Some(&base.commit))?;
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

const SLUG_MAX_WORDS: usize = 5;

const SLUG_STOP_WORDS: &[&str] = &[
    "a", "an", "the", "of", "to", "and", "or", "in", "for", "on", "with", "when", "at", "by",
    "from", "into", "after", "before", "so", "that", "then", "than", "as", "is", "are", "be",
    "this", "these", "those",
];

const POLITE_LEAD_INS: &[&str] = &[
    "please ",
    "can you ",
    "could you ",
    "would you ",
    "help me ",
    "help us ",
    "let's ",
    "lets ",
    "i want to ",
    "i need to ",
    "we need to ",
];

const LEAD_IN_VERBS: &[&str] = &[
    "refactor",
    "improve",
    "implement",
    "fix",
    "add",
    "create",
    "update",
    "remove",
    "build",
    "make",
    "clean",
    "simplify",
    "optimize",
    "rename",
    "redesign",
    "enhance",
];

pub(crate) fn is_slug_stop_word(word: &str) -> bool {
    SLUG_STOP_WORDS.contains(&word)
}

fn strip_prefix_ci<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())
        .filter(|head| head.eq_ignore_ascii_case(prefix))
        // `head` 与 ASCII `prefix` 忽略大小写相等，说明这段全是 ASCII 字节，
        // 因此 `prefix.len()` 一定落在字符边界上。
        .map(|_| &value[prefix.len()..])
}

/// 单次剥离一层列表 / 标题 / 复选框 / 任务编号前缀；由调用方做有限次定点组合。
fn strip_list_marker_once(raw: &str) -> &str {
    let s = raw.trim().trim_start_matches('>').trim_start();

    let after_hashes = s.trim_start_matches('#');
    let s = if after_hashes.len() != s.len()
        && (after_hashes.is_empty() || after_hashes.starts_with(char::is_whitespace))
    {
        after_hashes.trim_start()
    } else {
        s
    };

    let after_checkbox = ["[ ]", "[x]", "[X]"]
        .iter()
        .filter_map(|mark| s.strip_prefix(mark))
        .find(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace));
    let s = after_checkbox.map(str::trim_start).unwrap_or(s);

    let mut chars = s.chars();
    let after_bullet = chars.next().and_then(|first| {
        if !matches!(first, '-' | '*' | '+' | '•' | '—' | '–') {
            return None;
        }
        let rest = chars.as_str();
        (rest.is_empty() || rest.starts_with(char::is_whitespace)).then_some(rest.trim_start())
    });
    let s = after_bullet.unwrap_or(s);

    let digits = s.bytes().take_while(|b| b.is_ascii_digit()).count();
    let after_number = if digits > 0 {
        s[digits..]
            .strip_prefix('.')
            .or_else(|| s[digits..].strip_prefix(')'))
            .filter(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
            .map(str::trim_start)
    } else {
        None
    };
    after_number.unwrap_or(s).trim()
}

fn strip_leading_list_markers(raw: &str) -> &str {
    // 固定 8 层上限：对 `- [ ] 1. # …` 这类组合前缀足够，且永不死循环。
    (0..8).fold(raw.trim(), |acc, _| strip_list_marker_once(acc))
}

/// 去掉开头的 `T-12` / `#42` 引用键，避免与任务种子自带的 `t-<seq>` 重复。
fn strip_leading_ref_key(s: &str) -> Option<&str> {
    let body = if let Some(rest) = strip_prefix_ci(s, "t-") {
        rest
    } else {
        s.strip_prefix('#')?
    };
    let digits = body.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 {
        return None;
    }
    let rest = &body[digits..];
    if rest.is_empty() || rest.starts_with(char::is_whitespace) || rest.starts_with(':') {
        let trimmed = rest.trim_start_matches(':').trim_start();
        Some(trimmed)
    } else {
        None
    }
}

/// 会话标题里的干净任务文本：从首个剥离列表标记后仍有内容的行折叠空白；
/// 全部行都只是 `- `、`###` 之类标记时返回空串，不回落成裸标记。
pub fn clean_task_title(title: &str) -> String {
    title
        .lines()
        .map(str::trim)
        .map(strip_leading_list_markers)
        .map(|stripped| stripped.split_whitespace().collect::<Vec<_>>().join(" "))
        .find(|cleaned| !cleaned.is_empty())
        .unwrap_or_default()
}

fn strip_filler_once(s: &str) -> &str {
    let s = POLITE_LEAD_INS
        .iter()
        .find_map(|lead| strip_prefix_ci(s, lead))
        .map(str::trim_start)
        .unwrap_or(s);
    let after_verb_article = LEAD_IN_VERBS
        .iter()
        .filter_map(|verb| strip_prefix_ci(s, verb))
        .filter(|after_verb| after_verb.starts_with(char::is_whitespace))
        .flat_map(|after_verb| {
            let after_space = after_verb.trim_start();
            ["the ", "a ", "an "]
                .iter()
                .filter_map(move |article| strip_prefix_ci(after_space, article))
        })
        .next();
    after_verb_article.map(str::trim_start).unwrap_or(s).trim()
}

/// 剥离客套话、`Refactor the` / `Fix the` 这类「动词 + 冠词」开头与句首冠词。
fn strip_filler_lead_ins(raw: &str) -> &str {
    // 固定 6 轮剥离：客套话 + 动词冠词 + 句首冠词的多层叠加在 6 轮内必定收敛。
    (0..6).fold(raw.trim(), |acc, _| strip_filler_once(acc))
}

fn split_camel_case(part: &str) -> Vec<&str> {
    let (pieces, _, _) = part
        .char_indices()
        // 末尾哨兵触发最后一段词的收尾，避免额外可变的循环状态。
        .chain(std::iter::once((part.len(), '\0')))
        .fold(
            (Vec::new(), 0usize, false),
            |(mut acc, start, prev_lower_or_digit), (idx, ch)| {
                let next_prev = ch.is_ascii_lowercase() || ch.is_ascii_digit();
                if idx > start && (ch == '\0' || (ch.is_ascii_uppercase() && prev_lower_or_digit)) {
                    acc.push(&part[start..idx]);
                    return (acc, idx, next_prev);
                }
                (acc, start, next_prev)
            },
        );
    pieces
}

fn trim_edge_stop_words(mut words: Vec<String>) -> Vec<String> {
    let total = words.len();
    (0..total).for_each(|_| {
        if words.len() > 1 && words.last().is_some_and(|w| is_slug_stop_word(w)) {
            words.pop();
        }
        if words.len() > 1 && words.first().is_some_and(|w| is_slug_stop_word(w)) {
            words.remove(0);
        }
    });
    if words.len() == 1 && words.first().is_some_and(|w| is_slug_stop_word(w)) {
        words.clear();
    }
    words
}

/// 任务会话的 worktree 分支名：`<type>/t-<seq>-<clean-ascii-slug>`（`<type>` 按标题选
/// `feat` / `fix` / `refactor` / `chore`），`<slug>` 为纯 ASCII kebab-case（≤48 字符含 `t-<seq>-` 前缀，
/// 完整分支 ≤120 字节且通过严格 git ref 校验）。标题提炼不出 ASCII slug（如纯 CJK 标题）时回退
/// `<type>/t-<seq>-<title 短哈希>`，保证分支可移植且稳定唯一。
pub fn task_worktree_seed(seq: i64, title: &str) -> String {
    let task_prefix = format!("t-{seq}");
    let budget = BRANCH_SLUG_MAX_CHARS.saturating_sub(task_prefix.len() + 1);
    let title_slug = clean_ascii_slug(title, BRANCH_SLUG_MAX_CHARS, SLUG_MAX_WORDS).unwrap_or_default();
    let branch_type = branch_type_for(&clean_task_title(title));
    let body = title_slug
        .strip_prefix(&format!("{branch_type}-"))
        .filter(|rest| !rest.is_empty())
        .unwrap_or(&title_slug);
    let mut end = body.len().min(budget);
    while end > 0 && !body.is_char_boundary(end) {
        end -= 1;
    }
    let fitted = body[..end].trim_end_matches('-');
    let raw_slug = if fitted.is_empty() {
        format!("{task_prefix}-{}", prompt_short_hash(title))
    } else {
        format!("{task_prefix}-{fitted}")
    };
    let branch = format!("{branch_type}/{raw_slug}");
    if is_valid_session_branch(&branch) {
        branch
    } else {
        let fallback = format!("{branch_type}/t-{seq}");
        debug_assert!(is_valid_session_branch(&fallback));
        fallback
    }
}

/// 调用方显式指定的 `worktreeName`（或创建核心收到的分支名）校验：
/// 只要符合严格 git ref 规则（`git check-ref-format --branch` 语义 + ≤120 字节）即可，
/// 允许 `my-branch`、`BoringLink/123-slug` 这类不带类型前缀的名字；自动派生分支则另加 `<type>/` 前缀。
pub fn valid_worktree_seed(name: &str) -> bool {
    valid_branch_name(name)
}

/// 分支名最大 UTF-8 字节数。
const MAX_BRANCH_REF_BYTES: usize = 120;

/// 自动派生的 slug 最大字符数（与字数上限 2–5 词一起约束长度）。
const BRANCH_SLUG_MAX_CHARS: usize = 48;

/// 纯 Rust 实现的 `git check-ref-format --branch <branch>` 语义镜像。
///
/// 与真实 git CLI 对齐的规则：
/// - 非空、UTF-8 字节数 ≤ 120、首尾不是 `/`、不含 `//`、不含 `..`、不含 `@{`；
/// - 整体不以 `-` 开头，不等于 `@` 或 `HEAD`，不以 `.` 结尾；
/// - 不含 ASCII 控制字符（含 `\n` `\r` `\t`）、DEL（0x7F）、空格及 Unicode 空白/控制字符、
///   `~` `^` `:` `?` `*` `[` `\`；
/// - 每个 `/` 分隔组件不以 `.` 开头、不以 `.lock`（大小写敏感）结尾；git 允许组件内 `-` 开头
///   （如 `a/-b`）。
fn check_git_ref_format_branch(branch: &str) -> bool {
    if branch.is_empty()
        || branch.len() > MAX_BRANCH_REF_BYTES
        || branch.starts_with('-')
        || branch.starts_with('/')
        || branch.ends_with('/')
        || branch.ends_with('.')
        || branch.contains("//")
        || branch.contains("..")
        || branch.contains("@{")
        || matches!(branch, "@" | "HEAD")
    {
        return false;
    }
    for ch in branch.chars() {
        if ch.is_control() || ch.is_whitespace() || "~^:?*[\\".contains(ch) {
            return false;
        }
    }
    branch.split('/').all(|component| {
        !component.is_empty()
            && !component.starts_with('.')
            && !component.ends_with(".lock")
    })
}

/// git 分支名合法性：先过纯 Rust 规则镜像，再实际调用 `git check-ref-format --branch` 复核，
/// 保证两层判定一致（git 不可执行时回退到纯 Rust 结果）。
pub(crate) fn is_git_ref_branch(branch: &str) -> bool {
    if !check_git_ref_format_branch(branch) {
        return false;
    }
    match crate::process_util::command("git")
        .args(["check-ref-format", "--branch", branch])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
    {
        Ok(status) => status.success(),
        Err(_) => true,
    }
}

/// 会话 / worktree 分支合法性：通过严格 git ref 规则（`is_git_ref_branch`，≤120 字节）。
/// 显式传入的合法 git 分支名（如 `my-branch`、`feat/foo`）同样有效。
pub fn is_valid_session_branch(branch: &str) -> bool {
    is_git_ref_branch(branch)
}

/// 把分支名映射为单段 worktree 目录 / CLI worktree 名：`feat/login` → `feat-login`。
/// 若含目录名禁用字符或超过 64 字节（`sanitize_worktree_name` 上限），替换非法字符、截断并拼接稳定哈希后缀，
/// 保证任意合法 git 分支名都能映射出合法的目录名且极少碰撞。
pub fn flat_worktree_name(branch: &str) -> String {
    let flat = branch.trim().replace('/', "-");
    if valid_provision_name(&flat) {
        return flat;
    }
    use sha2::Digest;
    let hash = format!("{:x}", sha2::Sha256::digest(branch.as_bytes()));
    let safe: String = flat
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let mut end = safe.len().min(48);
    while end > 0 && !safe.is_char_boundary(end) {
        end -= 1;
    }
    let head = safe[..end].trim_matches(['-', '.']);
    let candidate = if head.is_empty() {
        format!("wt-{}", &hash[..8])
    } else {
        format!("{head}-{}", &hash[..8])
    };
    debug_assert!(valid_provision_name(&candidate), "{candidate}");
    candidate
}

/// 分支类型推断规则（英文按前 12 个分词匹配，CJK 关键词按子串匹配，优先级从高到低）：
/// 1. `fix`：英文 `fix`/`bug`/`bugfix`/`broken`/`error`/`crash*`/`fail*`/`hotfix`/`patch`/`defect`/`issue`/`repair(s/ed)`；中文 `修复`/`报错`/`崩溃`/`错误`
/// 2. `refactor`：英文 `refactor*`/`rename(s/d)`/`restructure(d)`/`cleanup`/`rewrite(s)`/`simplify`；中文 `重构`/`重命名`
/// 3. `chore`：英文 `chore`/`docs`/`doc`/`documentation`/`test(s/ing)`/`ci`/`build`/`deps`/`dependency`/`dependencies`/`update(s)`/`bump`/`version`/`readme`/`typo`/`lint`/`style`/`format(ting)`
/// 4. 其余默认 `feat`（含 add / implement / support / new 等特性类需求）。
fn branch_type_for(text: &str) -> &'static str {
    let words: Vec<String> = text
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .flat_map(split_camel_case)
        .map(|word| word.to_lowercase())
        .take(12)
        .collect();
    let has = |list: &[&str]| words.iter().any(|w| list.contains(&w.as_str()));
    let has_prefix = |prefix: &str| words.iter().any(|w| w.starts_with(prefix));
    // 中文提示词往往整句无空格，CJK 关键词用子串匹配。
    let has_cjk = |list: &[&str]| list.iter().any(|kw| text.contains(kw));
    if has(&[
        "fix", "bug", "bugfix", "broken", "error", "crash", "crashes", "fail", "fails", "failed",
        "failure", "hotfix", "patch", "defect", "issue", "repair", "repairs", "repaired",
    ]) || has_prefix("crash")
        || has_cjk(&["修复", "报错", "崩溃", "错误"])
    {
        return "fix";
    }
    if has(&[
        "refactor", "refactoring", "refactored", "rename", "renames", "renamed", "restructure",
        "restructured", "cleanup", "rewrite", "rewrites", "simplify",
    ]) || has_prefix("refactor")
        || has_cjk(&["重构", "重命名"])
    {
        return "refactor";
    }
    if has(&[
        "chore", "docs", "doc", "documentation", "test", "tests", "testing", "ci", "build",
        "deps", "dependency", "dependencies", "update", "updates", "bump", "version", "readme",
        "typo", "lint", "style", "format", "formatting",
    ]) {
        return "chore";
    }
    "feat"
}

/// 把 `feat/...` / `docs: ...` 这类显式类型前缀剥出来并映射到标准分支类型：
/// `feat` → `feat`，`fix` → `fix`，`refactor` → `refactor`，`chore` / `docs` / `test` / `ci` / `build` → `chore`。
fn strip_explicit_branch_type(text: &str) -> (Option<&'static str>, &str) {
    const EXPLICIT_TYPES: [(&str, &str); 8] = [
        ("feat", "feat"),
        ("fix", "fix"),
        ("refactor", "refactor"),
        ("chore", "chore"),
        ("docs", "chore"),
        ("test", "chore"),
        ("ci", "chore"),
        ("build", "chore"),
    ];
    let trimmed = text.trim_start();
    for (candidate, branch_type) in EXPLICIT_TYPES {
        let Some(rest) = strip_prefix_ci(trimmed, candidate) else {
            continue;
        };
        if let Some(after) = rest.strip_prefix('/') {
            return (Some(branch_type), after.trim_start());
        }
        if let Some(after) = rest.strip_prefix(':') {
            if after.is_empty() || after.starts_with(char::is_whitespace) {
                return (Some(branch_type), after.trim_start());
            }
        }
    }
    (None, trimmed)
}

fn clean_branch_type_and_slug(text: &str) -> (Option<&'static str>, Option<String>) {
    let cleaned = clean_task_title(text);
    let (explicit_type, slug_source) = strip_explicit_branch_type(&cleaned);
    let slug = clean_ascii_slug(slug_source, BRANCH_SLUG_MAX_CHARS, SLUG_MAX_WORDS);
    (explicit_type, slug)
}

/// 严格 ASCII kebab slug 清洗：只保留 `a-z0-9`，非字母数字段折叠成单个 `-`，
/// 去列表标记 / 票据键 / 填充开头 / 虚词，最多 `max_words` 个词、总长 ≤ `max_chars` 按词边界截断。
fn clean_ascii_slug(text: &str, max_chars: usize, max_words: usize) -> Option<String> {
    if max_chars == 0 || max_words == 0 {
        return None;
    }
    let title = clean_task_title(text);
    // 去掉开头 T-12 / #42 票据引用键，避免 slug 变成 `12-fix-login`。
    let no_ref = (0..4).fold(title.as_str(), |acc, _| {
        strip_leading_ref_key(acc).unwrap_or(acc).trim()
    });
    let cleaned = strip_filler_lead_ins(no_ref);
    let raw_words: Vec<String> = cleaned
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .flat_map(|part| {
            split_camel_case(part)
                .into_iter()
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .map(|word| word.to_lowercase())
        // 过滤非 ASCII 字符粘连产生的空串 / 非 ASCII 残留。
        .map(|word| {
            word.chars()
                .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
                .collect::<String>()
        })
        .filter(|word| !word.is_empty())
        .collect();
    let last_idx = raw_words.len().saturating_sub(1);
    let kept: Vec<String> = raw_words
        .iter()
        .enumerate()
        .filter(|(i, word)| {
            !is_slug_stop_word(word)
                || (*i > 0
                    && *i < last_idx
                    && raw_words[*i - 1] == raw_words[*i + 1]
                    && !is_slug_stop_word(&raw_words[*i - 1]))
        })
        .map(|(_, word)| word.clone())
        .collect();
    let (chosen, _, _) = kept.iter().take(max_words).fold(
        (Vec::<String>::new(), 0usize, false),
        |(mut acc, len, full), word| {
            if full {
                return (acc, len, true);
            }
            if acc.is_empty() && word.len() > max_chars {
                return (acc, len, false);
            }
            let next_len = len + word.len() + usize::from(!acc.is_empty());
            if next_len > max_chars {
                return (acc, len, true);
            }
            acc.push(word.clone());
            (acc, next_len, false)
        },
    );
    let chosen = trim_edge_stop_words(chosen);
    (!chosen.is_empty())
        .then(|| chosen.join("-"))
        .filter(|s| is_ascii_kebab_slug(s))
}

fn is_ascii_kebab_slug(slug: &str) -> bool {
    !slug.is_empty()
        && !slug.starts_with('-')
        && !slug.ends_with('-')
        && !slug.contains("--")
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// 把 LLM 或调用方给出的分支提示规范成 `<type>/<slug>`；已有显式 `<type>/` 前缀时保留其类型，
/// 裸 slug 提示则结合标题 / 首条消息判定类型。
fn normalize_branch_hint(hint: &str, type_context: &str) -> Option<String> {
    let hint = hint.trim();
    let branch = branch_name_from_text(hint)?;
    if strip_explicit_branch_type(hint).0.is_some() || hint.contains('/') || hint.contains(':') {
        return Some(branch);
    }
    // 裸 slug 提示（LLM 没加类型前缀）时结合上下文重新选型，而不是按 slug 里的个别词猜测。
    let slug = branch.split_once('/').map(|(_, s)| s).unwrap_or(&branch);
    let context_type = branch_type_for(type_context);
    let candidate = format!("{context_type}/{slug}");
    is_valid_session_branch(&candidate).then_some(candidate)
}

/// 从文本提炼符合规范的 `<type>/<slug>` 分支名（`<type>` ∈ `feat` / `fix` / `refactor` / `chore`，
/// `<slug>` 为小写 ASCII kebab-case，2–5 个实词、≤48 字符、按词边界截断、无虚词尾巴）。
/// 文本以 `feat/` / `fix:` 等显式类型前缀开头时保留其类型；否则由 `branch_type_for` 按关键词推断类型。
/// 提炼不出 ASCII slug（如纯 CJK 文本）时返回 `None`，由调用方走确定性哈希兜底。
pub fn branch_name_from_text(text: &str) -> Option<String> {
    let (explicit_type, slug) = clean_branch_type_and_slug(text);
    let rest_slug = || {
        let rest = clean_task_title(text)
            .split_whitespace()
            .skip(1)
            .collect::<Vec<_>>()
            .join(" ");
        clean_ascii_slug(&rest, BRANCH_SLUG_MAX_CHARS, SLUG_MAX_WORDS)
    };
    let slug = slug.or_else(rest_slug)?;
    let branch_type = explicit_type.unwrap_or_else(|| branch_type_for(text));
    // "Fix login" 这类裸动词开头的文本 slug 会带 `fix-` 头，去掉避免 `fix/fix-login` 重复。
    let slug = if explicit_type.is_none() {
        slug.strip_prefix(&format!("{branch_type}-"))
            .filter(|rest| is_ascii_kebab_slug(rest))
            .unwrap_or(&slug)
    } else {
        slug.as_str()
    };
    let branch = format!("{branch_type}/{slug}");
    is_valid_session_branch(&branch).then_some(branch)
}

/// 纯 ASCII 短哈希（SHA-256 前 8 个 hex 字符），用于无 ASCII slug 的 CJK 提示词确定性回退。
fn prompt_short_hash(prompt: &str) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(prompt.as_bytes());
    format!("{:x}", digest)[..8].to_string()
}

/// 首条消息自动 provisioning 的分支名：优先 LLM 分支提示，其次标题，再其次首条消息，
/// 都提炼不出 ASCII slug（如纯 CJK 提示词）时回退 `<type>/task-<prompt 短哈希 8 hex>`，
/// 保证结果确定、纯 ASCII 且符合 git 分支规范。
pub fn session_branch_seed(
    branch_hint: Option<&str>,
    title: Option<&str>,
    prompt: &str,
    _fallback_id: &str,
) -> String {
    let type_source = format!("{} {prompt}", title.unwrap_or(""));
    branch_hint
        .and_then(|hint| normalize_branch_hint(hint, &type_source))
        .or_else(|| title.and_then(branch_name_from_text))
        .or_else(|| branch_name_from_text(prompt))
        .unwrap_or_else(|| {
            let branch_type = branch_type_for(&type_source);
            format!("{branch_type}/task-{}", prompt_short_hash(prompt))
        })
}

/// 会话 API `createWorktree` 的最终 `(分支种子, 默认会话标题)`：
/// - 显式 `worktreeName`（合法 git ref）原样保留，不调用 LLM 改名；
/// - 省略 `worktreeName` 时优先 LLM 给出的任务分支（经 `session_branch_seed` 规范化），
///   否则回退标题 / prompt 的离线清洗，绝不把首句机械截断当作首选；
/// - 标题优先显式 `title`，其次 LLM `title`，最后 `heuristic_title`。
pub fn session_api_worktree_naming(
    explicit_name: Option<&str>,
    explicit_title: Option<&str>,
    prompt: &str,
    llm_title: Option<&str>,
    llm_branch: Option<&str>,
    fallback_id: &str,
) -> (String, Option<String>) {
    let branch = explicit_name
        .map(str::trim)
        .filter(|n| is_valid_session_branch(n))
        .map(str::to_string)
        .unwrap_or_else(|| {
            let title_ctx = explicit_title
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .or_else(|| llm_title.map(str::trim).filter(|t| !t.is_empty()));
            if llm_branch.is_some() {
                session_branch_seed(llm_branch, title_ctx, prompt, fallback_id)
            } else {
                session_branch_seed(None, title_ctx, prompt, fallback_id)
            }
        });
    let title = explicit_title
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .or_else(|| {
            llm_title
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
        })
        .or_else(|| {
            let h = crate::session_title::heuristic_title(prompt);
            (!h.is_empty()).then_some(h)
        });
    (branch, title)
}

fn valid_provision_name(value: &str) -> bool {
    // 扁平 worktree 目录名的约束：≤64 字节、单段路径、无 git ref 禁用字符且不以 `-` 开头。
    value.len() <= 64
        && crate::commands::sanitize_worktree_name(value).is_ok()
        && check_git_ref_format_branch(value)
}

fn valid_branch_name(value: &str) -> bool {
    is_valid_session_branch(value)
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
    const BRANCH_TYPES: [&str; 4] = ["feat", "fix", "refactor", "chore"];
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
        assert!(git_output(&path, &["init", "-q", "-b", "main"])
            .status
            .success());
        assert!(
            git_output(&path, &["config", "user.email", "test@example.com"])
                .status
                .success()
        );
        assert!(git_output(&path, &["config", "user.name", "Test"])
            .status
            .success());
        std::fs::write(path.join("README.md"), "test\n").expect("write initial file");
        assert!(git_output(&path, &["add", "README.md"]).status.success());
        // 本机可能有全局 `commit.gpgsign`，临时仓库没有签名密钥。
        assert!(git_output(
            &path,
            &[
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-q",
                "-m",
                "initial"
            ]
        )
        .status
        .success());
        path
    }

    #[test]
    fn clean_ascii_slug_strips_markers_lead_ins_and_stop_words() {
        assert_eq!(
            clean_ascii_slug(
                "- Refactor the naming of worktree and branch when create a session with worktree creation in Grok App.",
                48,
                5,
            )
            .as_deref(),
            Some("naming-worktree-branch-create-session")
        );
        assert_eq!(
            clean_ascii_slug("* 1. [ ] Please fix the login redirect loop when token expires", 48, 5)
                .as_deref(),
            Some("login-redirect-loop-token-expires")
        );
        assert_eq!(
            clean_ascii_slug("T-12 Fix the ~bug~ in retry", 48, 5).as_deref(),
            Some("bug-retry")
        );
        assert_eq!(
            clean_ascii_slug("End-to-end encrypted sync", 48, 5).as_deref(),
            Some("end-to-end-encrypted-sync")
        );
        assert_eq!(clean_ascii_slug("the of and when", 48, 5), None);
        assert_eq!(clean_ascii_slug("a to a", 48, 5), None);
        assert_eq!(clean_ascii_slug("the to the", 48, 5), None);
        assert_eq!(clean_ascii_slug("修复登录", 48, 5), None);
    }

    #[test]
    fn clean_ascii_slug_cuts_at_word_boundaries_and_never_ends_on_stop_word() {
        for text in [
            &"supercalifragilistic ".repeat(8),
            "Implement websocket reconnect backoff with exponential delay for remote sessions",
            "Add internationalization pluralization rules for notification messages",
        ] {
            let slug = clean_ascii_slug(text, 48, 5).expect("non-empty slug");
            assert!(slug.len() <= 48, "{slug}");
            assert!(slug.split('-').count() <= 5, "{slug}");
            assert!(!slug.ends_with('-') && !slug.contains("--"), "{slug}");
            for word in slug.split('-') {
                assert!(!is_slug_stop_word(word), "stop word leaked in {slug}");
            }
        }
        // 超长首词绝不从单词中间切开：跳过它取后续能整词放下的词；全是超长词则返回 None。
        assert_eq!(
            clean_ascii_slug(&format!("{} retry login flow", "a".repeat(70)), 48, 5).as_deref(),
            Some("retry-login-flow")
        );
        assert_eq!(clean_ascii_slug(&"a".repeat(70), 48, 5), None);
        let long = clean_ascii_slug(
            "Internationalization configuration management for enterprise administration consoles",
            48,
            5,
        )
        .unwrap();
        assert!(long.len() <= 48 && !long.ends_with("configur"), "{long}");
        assert_eq!(
            clean_ascii_slug(
                "Websocket reconnect backoff with exponential delay for remote sessions",
                48,
                5,
            )
            .as_deref(),
            Some("websocket-reconnect-backoff-exponential-delay")
        );
        assert_eq!(clean_ascii_slug("end to end to end", 9, 4).as_deref(), Some("end"));
        assert_eq!(clean_task_title("- "), "");
        assert_eq!(clean_task_title("- \n* \n  "), "");
        assert_eq!(clean_task_title("- Fix login\nDetails"), "Fix login");
        assert_eq!(clean_task_title("T-123 login broken"), "T-123 login broken");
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
            &target,
            main,
            name,
            Some(name.to_string()),
            "independent",
        ))
        .expect("record worktree");
        let meta: crate::store::SessionMeta = serde_json::from_value(json!({
            "id": "provision-session",
            "title": "Test",
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z",
            "worktreePath": target,
            "worktreeBranch": name,
        }))
        .expect("session metadata");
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
        assert!(
            !Path::new(&target).exists(),
            "opt-out must not create a worktree"
        );

        git(main, &["worktree", "add", "-b", name, &target]).expect("create independent worktree");
        crate::commands::record_app_worktree(crate::commands::new_app_worktree_row(
            &target,
            main,
            name,
            Some(name.to_string()),
            "independent",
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
        assert!(
            left.contains(&target),
            "leftover detail must name the path: {left}"
        );
        assert!(Path::new(&target).exists());
        let error = rollback_error(&created, "bind failed".to_string());
        assert!(error.contains("bind failed") && error.contains(&target));

        git(main, &["worktree", "remove", "--force", &target]).expect("test teardown");
        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn task_seeds_follow_branch_spec_and_clean_task_slug() {
        assert_eq!(task_worktree_seed(12, "Add login"), "feat/t-12-add-login");
        let cjk_task = task_worktree_seed(3, "修复 登录");
        assert!(cjk_task.starts_with("fix/t-3-"), "{cjk_task}");
        assert_eq!(cjk_task, task_worktree_seed(3, "修复 登录"), "deterministic");
        assert_eq!(task_worktree_seed(5, "- Add login"), "feat/t-5-add-login");
        assert_eq!(
            task_worktree_seed(1, "Fix login redirect loop"),
            "fix/t-1-login-redirect-loop"
        );
        assert_eq!(
            task_worktree_seed(
                7,
                "Name worktree and branch after task title when creating worktree sessions"
            ),
            "feat/t-7-name-worktree-branch-task-title"
        );
        assert_eq!(
            task_worktree_seed(
                12,
                "Refactor the naming of worktree and branch when creating sessions"
            ),
            "refactor/t-12-naming-worktree-branch-creating-sessions"
        );
        let long = task_worktree_seed(7, &"word ".repeat(30));
        assert!(long.split_once('/').unwrap().1.len() <= 48, "{long}");
        assert!(long.starts_with("feat/t-7-word"), "{long}");
        assert!(!long.trim_start_matches("feat/t-7-").ends_with("wor"), "{long}");
        assert!(is_valid_session_branch(&long), "{long}");
        // 任务种子无法提炼 ASCII slug 时回退 `<type>/t-<seq>-<hash>`（纯 ASCII 且确定性）。
        let blank = task_worktree_seed(4, "  ");
        assert!(blank.starts_with("feat/t-4-"), "{blank}");
        assert!(blank.is_ascii() && is_valid_session_branch(&blank));
        assert_eq!(task_worktree_seed(9, "Fix: the ~bug~?"), "fix/t-9-bug");
    }

    #[test]
    fn strict_git_ref_accepts_valid_names_and_rejects_loose_names() {
        for valid in [
            "feat/login",
            "fix/login-retry-2",
            "chore/t-12-add-login",
            "feat/t-16-enforce-git-branch-spec",
            "refactor/naming-worktree-branch",
            "my-branch",
            "BoringLink/123-slug",
        ] {
            assert!(is_valid_session_branch(valid), "{valid}");
            assert!(valid_worktree_seed(valid), "{valid}");
        }
        for invalid in [
            "",
            "feat/",
            "/login",
            "feat//login",
            "feat/.login",
            "feat/login.lock",
            "feat/login..x",
            "feat/login name",
            "feat/login~x",
            "-feat/login",
            "feat/",
            &format!("feat/{}", "a".repeat(120)),
        ] {
            assert!(!is_valid_session_branch(invalid), "accepted {invalid}");
            assert!(!valid_worktree_seed(invalid), "accepted {invalid}");
        }

        assert_eq!(
            session_api_worktree_naming(Some("feat/my-wt"), Some("Title"), "Title", None, None, "abc").0,
            "feat/my-wt"
        );
        assert_eq!(
            session_api_worktree_naming(Some("custom-wt"), Some("Fix login"), "Fix login", None, None, "abc").0,
            "custom-wt",
            "explicit valid worktreeName keeps its name without forced prefix"
        );
        assert_eq!(
            session_api_worktree_naming(Some("BoringLink/123-slug"), Some("Title"), "Title", None, None, "abc").0,
            "BoringLink/123-slug"
        );
        assert_eq!(
            session_api_worktree_naming(Some("Release_v2.1"), Some("Add thing"), "Add thing", None, None, "abc").0,
            "Release_v2.1"
        );
        for bad_explicit in ["feat//foo", "feat/a..b", ".hidden", "feat/Bad Name"] {
            assert_eq!(
                session_api_worktree_naming(Some(bad_explicit), Some("Fix login"), "Fix login", None, None, "abc").0,
                "fix/login",
                "invalid explicit {bad_explicit} must not be used verbatim"
            );
        }
        assert_eq!(
            session_api_worktree_naming(None, Some("Fix Login"), "Fix Login", None, None, "abc").0,
            "fix/login"
        );
        assert_eq!(
            session_api_worktree_naming(
                None,
                Some("- Refactor the naming of worktree and branch when creating sessions"),
                "fallback",
                None,
                None,
                "abc"
            ).0,
            "refactor/naming-worktree-branch-creating-sessions"
        );
        let cjk = session_api_worktree_naming(None, Some("修复登录问题"), "修复登录问题", None, None, "ignored-id").0;
        assert_eq!(cjk, session_branch_seed(None, Some("修复登录问题"), "修复登录问题", "other"));
        assert!(cjk.starts_with("fix/task-"), "{cjk}");
        assert!(cjk.is_ascii() && is_valid_session_branch(&cjk), "{cjk}");
    }

    #[test]
    fn branch_type_inference_and_slugs_follow_conventional_mapping() {
        assert_eq!(
            branch_name_from_text("Fix crash on login").as_deref(),
            Some("fix/crash-login")
        );
        assert_eq!(
            branch_name_from_text("Add dark mode support to settings").as_deref(),
            Some("feat/add-dark-mode-support-settings")
        );
        assert_eq!(
            branch_name_from_text("Rename session manager state").as_deref(),
            Some("refactor/rename-session-manager-state")
        );
        assert_eq!(
            branch_name_from_text("Update CI dependencies and docs").as_deref(),
            Some("chore/update-ci-dependencies-docs")
        );
        assert_eq!(
            branch_name_from_text("refactor/rename session store").as_deref(),
            Some("refactor/rename-session-store")
        );
        assert_eq!(
            branch_name_from_text("feat/Add Dark Mode!!").as_deref(),
            Some("feat/add-dark-mode")
        );
        assert_eq!(
            branch_name_from_text("docs: rewrite guide").as_deref(),
            Some("chore/rewrite-guide")
        );
        assert_eq!(
            branch_name_from_text("chore: rewrite docs").as_deref(),
            Some("chore/rewrite-docs")
        );
    }

    #[test]
    fn derived_branches_always_pass_git_check_ref_format() {
        let inputs = [
            "Fix the login redirect loop when token expires",
            "Add dark mode support to settings",
            "Refactor `useSessionConnect` to share claim state",
            "- [ ] 1. Update dependencies in Cargo.lock",
            "docs: rewrite branch naming guide",
            "feat/Add Dark Mode!!",
            "修复登录问题",
            "!!! ???",
            "",
            &"supercalifragilistic ".repeat(4),
        ];
        for text in inputs {
            let branch = session_branch_seed(None, Some(text), text, "Abcd1234efgh");
            assert!(is_valid_session_branch(&branch), "{text} -> {branch}");
            assert!(is_git_ref_branch(&branch), "git rejected {branch}");
            let (prefix, slug) = branch.split_once('/').unwrap();
            assert!(BRANCH_TYPES.contains(&prefix));
            if !slug.starts_with("task-") {
                assert!(is_ascii_kebab_slug(slug), "{branch}");
                assert!(slug.split('-').count() <= 5, "{branch}");
            }
        }
        assert_eq!(branch_name_from_text("docs: rewrite guide").as_deref(), Some("chore/rewrite-guide"));
        assert_eq!(branch_name_from_text("feat/Add Dark Mode!!").as_deref(), Some("feat/add-dark-mode"));
    }

    #[test]
    fn create_worktree_core_rejects_invalid_git_refs_but_accepts_valid_names() {
        let _home = crate::test_support::TestAppHome::new("worktree-spec-reject");
        let mut settings = crate::store::load_settings();
        settings.session_data_mode = "independent".into();
        crate::store::save_settings(&settings).unwrap();
        let repo = scratch_repo();
        let main = repo.to_str().unwrap();
        for bad in [
            "feat/Bad Name",
            "feat//x",
            "feat/a..b",
            ".hidden",
            "-bad",
            "feat/",
            "feat/a.lock",
            "feat/a b",
        ] {
            assert!(create_worktree_core(main, bad, None).is_err(), "accepted {bad}");
        }
        // 显式合法 git 分支名（无类型前缀）允许创建，目录名为单段扁平映射。
        let created = create_worktree_from_main(main, "my-branch").unwrap();
        assert_eq!(created.branch, "my-branch");
        assert_eq!(created.name, "my-branch");
        remove_created_worktree(&created.path).unwrap();
        let slash = create_worktree_from_main(main, "BoringLink/123-slug").unwrap();
        assert_eq!(slash.branch, "BoringLink/123-slug");
        assert_eq!(slash.name, "BoringLink-123-slug");
        remove_created_worktree(&slash.path).unwrap();
        let special = create_worktree_from_main(main, "feat/a]b").unwrap();
        assert_eq!(special.branch, "feat/a]b");
        assert!(valid_provision_name(&special.name), "{}", special.name);
        remove_created_worktree(&special.path).unwrap();
        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn create_worktree_at_uses_flat_dir_and_conventional_branch() {
        let _home = crate::test_support::TestAppHome::new("worktree-conventional-branch");
        let mut settings = crate::store::load_settings();
        settings.session_data_mode = "independent".into();
        crate::store::save_settings(&settings).unwrap();
        let repo = scratch_repo();
        let main = repo.to_str().unwrap();
        let created = create_worktree_from_main(main, "fix/login-retry").unwrap();
        assert_eq!(created.branch, "fix/login-retry");
        assert_eq!(created.name, "fix-login-retry");
        assert_eq!(git_output(&repo, &["-C", &created.path, "branch", "--show-current"]).stdout, b"fix/login-retry\n");
        let row = crate::commands::app_worktree_row_for_path(&created.path).unwrap();
        assert_eq!(row.name, "fix-login-retry");
        assert_eq!(row.branch.as_deref(), Some("fix/login-retry"));
        // 派生长度分支（chore/ + ≤48 字符 slug）碰撞加后缀。
        let derived_seed = format!("chore/{}", "a".repeat(40));
        let retried = create_worktree_from_main(main, &derived_seed).unwrap();
        let retried_2 = create_worktree_from_main(main, &derived_seed).unwrap();
        assert_eq!(retried_2.branch, format!("{derived_seed}-2"));
        assert!(is_valid_session_branch(&retried_2.branch));
        remove_created_worktree(&retried.path).unwrap();
        remove_created_worktree(&retried_2.path).unwrap();
        remove_created_worktree(&created.path).unwrap();
        assert!(!Path::new(&created.path).exists());
        let _ = std::fs::remove_dir_all(repo);
    }

    #[test]
    fn branch_with_suffix_keeps_candidates_within_120_bytes() {
        let long_seed = format!("feat/{}", "a".repeat(114));
        assert_eq!(long_seed.len(), 119);
        assert!(is_valid_session_branch(&long_seed));
        let retried = branch_with_suffix(&long_seed, "-2").unwrap();
        assert_eq!(retried, format!("feat/{}-2", "a".repeat(113)));
        assert_eq!(retried.len(), 120);
        assert!(is_valid_session_branch(&retried));
        assert_eq!(branch_with_suffix(&long_seed, "").as_deref(), Some(long_seed.as_str()));
        assert_eq!(branch_with_suffix("feat/ab", "-2").as_deref(), Some("feat/ab-2"));
        assert_eq!(branch_with_suffix("my-branch", "-2").as_deref(), Some("my-branch-2"));
        assert!(branch_with_suffix("feat/a", &"-".repeat(118)).is_none());
    }

    #[test]
    fn worktree_from_main_branches_off_the_checked_out_branch_and_rolls_back() {
        let _home = crate::test_support::TestAppHome::new("worktree-from-main");
        let mut settings = crate::store::load_settings();
        settings.session_data_mode = "independent".into();
        crate::store::save_settings(&settings).unwrap();
        let repo = scratch_repo();
        let main = repo.to_str().expect("UTF-8 temp path");
        assert!(git_output(&repo, &["switch", "-q", "-c", "develop"])
            .status
            .success());

        assert_eq!(main_checkout_base(main).as_deref(), Some("develop"));
        let first = create_worktree_from_main(main, "feat/t-1-login").unwrap();
        let second = create_worktree_from_main(main, "feat/t-1-login").unwrap();
        assert_eq!(first.branch, "feat/t-1-login");
        assert_eq!(second.branch, "feat/t-1-login-2", "collisions get a suffix");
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
        assert!(git_output(&repo, &["switch", "-q", "--detach"])
            .status
            .success());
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
        assert!(create_worktree_from_main(path, "feat/t-1").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
