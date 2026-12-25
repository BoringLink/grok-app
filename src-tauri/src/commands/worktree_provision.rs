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
            .as_deref()
            .map(str::trim)
            .filter(|name| valid_provision_name(name))
            .map(str::to_string)
            .or_else(|| title.as_deref().and_then(clean_branch_slug))
            .or_else(|| clean_branch_slug(&first_message))
            .unwrap_or_else(|| {
                format!(
                    "wt-{}",
                    id.chars()
                        .filter(char::is_ascii_alphanumeric)
                        .take(8)
                        .collect::<String>()
                )
            });
        // 离线回退用与 sessionAutoTitle 一致的 heuristic_title：之后 refine_title_in_background
        // 仍能用 LLM 标题替换它；已拿到 LLM 标题时保留，不被覆盖。
        let title = title.or_else(|| {
            let fallback = crate::session_title::heuristic_title(&first_message);
            (!fallback.is_empty()).then_some(fallback)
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
        // `grok worktree create <name>` 遇到同名 worktree 会直接报错，因此把整个候选名
        // 的冲突重试放在循环内，保证 worktree 目录名与检出的分支名始终一致。
        let mut shared_created = None;
        let mut last_error = String::from("grok worktree create failed");
        for suffix in ["", "-2", "-3", "-4", "-5", "-6", "-7", "-8"] {
            let candidate = format!("{seed}{suffix}");
            if !valid_provision_name(&candidate) {
                continue;
            }
            match crate::cli_worktrees::cli_worktree_create_blocking(
                &candidate,
                start_ref.as_deref(),
                Path::new(project_path),
            ) {
                Ok(path) => {
                    match git(&path, &["switch", "-c", &candidate]) {
                        Ok(()) => {
                            shared_created = Some((path, candidate.clone(), candidate));
                            break;
                        }
                        Err(error) => {
                            let cleanup = CreatedWorktree {
                                path: path.clone(),
                                name: candidate.clone(),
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

/// 自动生成的分支 / worktree 名最大长度（不含 `-2` 等冲突后缀，后缀另有 64 字符上限兜底）。
pub(crate) const AUTO_SEED_MAX_CHARS: usize = 48;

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

/// 从任务文本提炼干净的 kebab-case 分支 slug：去列表标记与填充开头，过滤虚词，
/// 最多 `max_words` 个词，总长不超过 `max_chars` 且按整词截断（绝不切断单词）。
pub(crate) fn clean_task_slug(text: &str, max_chars: usize, max_words: usize) -> Option<String> {
    if max_chars == 0 || max_words == 0 {
        return None;
    }
    let clean_title = clean_task_title(text);
    // 去引用键 T-n / #n，避免 t-<seq>-t-12-… 重复（会话标题本身保留票据号）。
    let no_ref = (0..4).fold(clean_title.as_str(), |acc, _| {
        strip_leading_ref_key(acc).unwrap_or(acc).trim()
    });
    let source = strip_filler_lead_ins(no_ref);
    // 使用 Unicode alphanumeric：中文/日文/韩文等非 ASCII 任务标题也能保留为可读 slug，
    // 避免纯中文任务退化成无意义的随机十六进制串。git ref 支持 UTF-8。
    let raw_words: Vec<String> = source
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|part| !part.is_empty())
        .flat_map(split_camel_case)
        .map(|word| word.to_lowercase())
        .collect();
    let last_idx = raw_words.len().saturating_sub(1);
    let kept: Vec<String> = raw_words
        .iter()
        .enumerate()
        .filter(|(i, word)| {
            if !is_slug_stop_word(word) {
                return true;
            }
            // 保留 `end-to-end` 这类夹在两个相同实词之间的连接词（纯虚词组合如 `a to a` 不保留）。
            *i > 0
                && *i < last_idx
                && raw_words[*i - 1] == raw_words[*i + 1]
                && !is_slug_stop_word(&raw_words[*i - 1])
        })
        .map(|(_, word)| word.clone())
        .collect();

    // 按整词装包且保持前缀顺序：放不下的词直接停止（超长首词则按字符边界截断），不切断英文单词。
    // 预算按字符数计（CJK 一个词往往就是 2~4 个汉字），字节长度由 valid_provision_name 把关 ≤64 字节。
    let (chosen, _, _) = kept.iter().take(max_words).fold(
        (Vec::<String>::new(), 0usize, false),
        |(mut acc, len, full), word| {
            if full {
                return (acc, len, true);
            }
            let word_chars = word.chars().count();
            if acc.is_empty() && word_chars > max_chars {
                // 超长 ASCII 单词不硬切（跳过取后续可整词放入的词）；CJK 无空格长句按字符截断以保留语义。
                if !word.is_ascii() {
                    let truncated: String = word.chars().take(max_chars).collect();
                    return (vec![truncated], max_chars, true);
                }
                return (acc, len, false);
            }
            let next_len = len + word_chars + usize::from(!acc.is_empty());
            if next_len > max_chars {
                return (acc, len, true);
            }
            acc.push(word.clone());
            (acc, next_len, false)
        },
    );
    let chosen = trim_edge_stop_words(chosen);
    (!chosen.is_empty()).then(|| chosen.join("-"))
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

/// LLM / 标题 / 提示词派生的干净分支名：小写 kebab-case、≤ 48 字符、按词边界截断。
pub(crate) fn clean_branch_slug(text: &str) -> Option<String> {
    clean_task_slug(text, AUTO_SEED_MAX_CHARS, SLUG_MAX_WORDS)
        .filter(|slug| valid_provision_name(slug))
}

/// 任务会话的 worktree / 分支名：`t-12-add-login`，标题提炼为干净 ASCII
/// kebab-case 词组，含 `t-<seq>-` 前缀总长不超过 48；标题派生不出时为 `t-12`。
pub fn task_worktree_seed(seq: i64, title: &str) -> String {
    let prefix = format!("t-{seq}");
    let budget = AUTO_SEED_MAX_CHARS.saturating_sub(prefix.len() + 1);
    let slug = clean_task_slug(title, budget, SLUG_MAX_WORDS).unwrap_or_default();
    // 按 UTF-8 字节预算截断，保证纯中文标题也能保留任务词而不是只剩 `t-<seq>`。
    let mut slug_bytes = 0usize;
    let fitted: String = slug
        .chars()
        .take_while(|ch| {
            let next = slug_bytes + ch.len_utf8();
            if next > budget {
                return false;
            }
            slug_bytes = next;
            true
        })
        .collect();
    let fitted = fitted.trim_matches('-');
    if fitted.is_empty() {
        return prefix;
    }
    let seed = format!("{prefix}-{fitted}");
    if seed.len() <= AUTO_SEED_MAX_CHARS && valid_provision_name(&seed) {
        seed
    } else {
        prefix
    }
}

/// 调用方指定的 worktree / 分支名是否可直接使用。
pub fn valid_worktree_seed(name: &str) -> bool {
    valid_provision_name(name)
}

/// 会话 API `createWorktree` 的 worktree 名：显式给定的合法名字原样保留；
/// 省略时由标题（或提示词）提炼干净的任务 slug；都不可用时为 `session-<短 id>`。
pub fn session_worktree_seed(name: Option<&str>, title: &str, fallback_id: &str) -> String {
    name.map(str::trim)
        .filter(|name| valid_provision_name(name))
        .map(str::to_string)
        .or_else(|| clean_branch_slug(title))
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

fn valid_provision_name(value: &str) -> bool {
    // sanitize_worktree_name 的字节上限（64）与字符白名单对齐，但允许 UTF-8 分支名（如中文 slug）。
    value.len() <= 64
        && crate::commands::sanitize_worktree_name(value).is_ok()
        && valid_branch_name(value)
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
    fn clean_branch_slug_strips_markers_lead_ins_and_stop_words() {
        assert_eq!(
            clean_branch_slug(
                "- Refactor the naming of worktree and branch when create a session with worktree creation in Grok App."
            )
            .as_deref(),
            Some("naming-worktree-branch-create-session")
        );
        assert_eq!(
            clean_branch_slug("* 1. [ ] Please fix the login redirect loop when token expires")
                .as_deref(),
            Some("login-redirect-loop-token-expires")
        );
        assert_eq!(
            clean_branch_slug("Improve the session title generator").as_deref(),
            Some("session-title-generator")
        );
        assert_eq!(
            clean_branch_slug("Add dark mode support to settings").as_deref(),
            Some("add-dark-mode-support-settings")
        );
        assert_eq!(
            clean_branch_slug("T-12 Fix the ~bug~ in retry").as_deref(),
            Some("bug-retry")
        );
        assert_eq!(
            clean_branch_slug("Refactor `useSessionConnect` to share claim state").as_deref(),
            Some("refactor-use-session-connect-share")
        );
        assert_eq!(
            clean_branch_slug("End-to-end encrypted sync").as_deref(),
            Some("end-to-end-encrypted-sync")
        );
        assert_eq!(clean_branch_slug("修复 登录").as_deref(), Some("修复-登录"));
        assert_eq!(clean_branch_slug("the of and when"), None);
        assert_eq!(clean_branch_slug("a to a"), None);
        assert_eq!(clean_branch_slug("the to the"), None);
    }

    #[test]
    fn clean_branch_slug_cuts_at_word_boundaries_and_never_ends_on_stop_word() {
        for text in [
            &"supercalifragilistic ".repeat(8),
            "Implement websocket reconnect backoff with exponential delay for remote sessions",
            "Add internationalization pluralization rules for notification messages",
        ] {
            let slug = clean_branch_slug(text).expect("non-empty slug");
            assert!(slug.len() <= 48, "{slug}");
            assert!(slug.split('-').count() <= 5, "{slug}");
            assert!(!slug.ends_with('-') && !slug.contains("--"), "{slug}");
            for word in slug.split('-') {
                assert!(!is_slug_stop_word(word), "stop word leaked in {slug}");
            }
        }
        // 超长首词绝不从单词中间切开：跳过它取后续能整词放下的词；全是超长词则返回 None。
        assert_eq!(
            clean_branch_slug(&format!("{} retry login flow", "a".repeat(70))).as_deref(),
            Some("retry-login-flow")
        );
        assert_eq!(clean_branch_slug(&"a".repeat(70)), None);
        let long = clean_branch_slug(
            "Internationalization configuration management for enterprise administration consoles",
        )
        .unwrap();
        assert!(long.len() <= 48 && !long.ends_with("configur"), "{long}");
        assert_eq!(
            clean_branch_slug(
                "Websocket reconnect backoff with exponential delay for remote sessions"
            )
            .as_deref(),
            Some("websocket-reconnect-backoff-exponential-delay")
        );
        // 只保留短虚词连接时被截断的尾部虚词要去掉：`end to end` 装到 9 字符内先选 `end-to` 再去尾得 `end`。
        assert_eq!(clean_task_slug("end to end to end", 9, 4).as_deref(), Some("end"));
        // 裸列表标记剥光后返回空串，而不是回落成 `- ` 本身；票据号在会话标题里保留。
        assert_eq!(clean_task_title("- "), "");
        assert_eq!(clean_task_title("- \n* \n  "), "");
        assert_eq!(clean_task_title("- Fix login\nDetails"), "Fix login");
        assert_eq!(clean_task_title("T-123 login broken"), "T-123 login broken");
    }

    #[test]
    fn validates_provision_names_and_branch_boundaries() {
        for valid in ["feature-1", "fix.login", "release_v2"] {
            assert!(valid_provision_name(valid), "{valid}");
        }
        for invalid in [
            "",
            "-feature",
            ".feature",
            "feature-",
            "feature.",
            "a..b",
            "name.lock",
            "bad name",
        ] {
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
    fn task_seeds_carry_the_key_and_a_clean_task_slug() {
        assert_eq!(task_worktree_seed(12, "Add login"), "t-12-add-login");
        assert_eq!(task_worktree_seed(3, "修复 登录"), "t-3-修复-登录");
        assert_eq!(task_worktree_seed(4, "  "), "t-4");
        assert_eq!(task_worktree_seed(5, "- Add login"), "t-5-add-login");
        assert_eq!(
            task_worktree_seed(
                7,
                "Name worktree and branch after task title when creating worktree sessions"
            ),
            "t-7-name-worktree-branch-task-title"
        );
        assert_eq!(
            task_worktree_seed(
                12,
                "Refactor the naming of worktree and branch when creating sessions"
            ),
            "t-12-naming-worktree-branch-creating-sessions"
        );
        let long = task_worktree_seed(7, &"word ".repeat(30));
        assert!(
            long.len() <= 48 && long.starts_with("t-7-word-word"),
            "{long}"
        );
        assert!(!long.trim_start_matches("t-7-").ends_with("wor"), "{long}");
        assert!(valid_provision_name(&long), "{long}");
        assert_eq!(task_worktree_seed(9, "Fix: the ~bug~?"), "t-9-fix-bug");
    }

    #[test]
    fn session_seeds_prefer_a_valid_name_then_a_clean_task_slug() {
        assert_eq!(
            session_worktree_seed(Some("my-wt"), "Title", "abc"),
            "my-wt"
        );
        assert_eq!(
            session_worktree_seed(Some("Release_v2.1"), "Title", "abc"),
            "Release_v2.1"
        );
        assert_eq!(session_worktree_seed(None, "Fix Login", "abc"), "fix-login");
        assert_eq!(
            session_worktree_seed(
                None,
                "- Refactor the naming of worktree and branch when creating sessions",
                "abc"
            ),
            "naming-worktree-branch-creating-sessions"
        );
        assert_eq!(session_worktree_seed(None, "修复", "1234-5678-90"), "修复");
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
        assert!(git_output(&repo, &["switch", "-q", "-c", "develop"])
            .status
            .success());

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
        assert!(create_worktree_from_main(path, "t-1").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
