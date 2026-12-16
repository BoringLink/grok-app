# Git worktrees

Community request: [issue #42](https://github.com/RongleCat/grok-app/issues/42).  
CLI alignment: Grok Build `--worktree` / `--worktree-ref` and `grok worktree create` (verified against 1.0.112: `{GROK_HOME}/worktrees/<repo-slug>/<name>`, registered in `worktrees.db`).

## Behavior

When the active project path is a git work tree, the **new-session context bar** shows a **branch chip** (`ComposerWorktreeMenu`) next to the project picker. Opening it lists **local branches** (in-place `git switch`) and linked worktrees from:

```bash
git worktree list --porcelain
```

- Selecting a **branch** runs in-place `git switch` in the current worktree (same directory). Remote-only rows create a local tracking branch (`git switch --track`). A branch already checked out in another linked worktree switches to that worktree instead of failing.
- Selecting a worktree binds the open session (or draft context) to that path as agent **cwd**.
- If the path is already a project, switch only; otherwise `project_add` (trust inherited from the current project when possible).
- Soft-fail when `git` is missing or the folder is not a repo (same spirit as Workspace Changes git status).
- **UI:** branch chip is hidden until host confirms `available: true` (non-git → no branch chip). Project menu no longer embeds worktrees.
- **Create / remove / GC** live in the branch menu (not the project menu).
- **Create always opens a new bound chat**; the worktree is collected when its last chat is archived or deleted (see below).
- **Remove:** per-row trash on **non-main** linked worktrees → in-app confirm → host `git_worktree_remove` (force retry if dirty). Never removes main. Removing the active cwd switches to main. Use **GC** for stale admin records of folders already gone.
- **Session badge:** worktree-bound chats show a compact chip in the sidebar:
  - **`CLI`** — path under `~/.grok/worktrees/` (Grok Build CLI home layout)
  - **`WT`** — sibling / other linked worktree
  Meta is written when **New worktree & chat** creates the session (`worktreePath` / `worktreeBranch` / `isWorktreeSession` on `SessionMeta`). Fallback: if the session’s project path matches a **non-main** entry from `git worktree list`, badge without meta.
- **Session menu (WT/CLI only):** Reveal worktree · Copy path · Remove worktree (same in-app confirm / force path as the branch menu). Apply/merge onto main is out of scope.

### Create worktree

From the branch / worktree menu:

- **New worktree…** — the single create entry. Creates the worktree, then opens a **new session** whose project path is the worktree (agent cwd) and persists worktree meta on that session. The current session is never rebound.

1. User enters a **name** (required) and an optional **start point** (branch / tag / commit — same idea as CLI `--worktree-ref` / `--ref`). **The user does not choose a location** — placement follows `session_data_mode` (see below); the dialog only states where the worktree will go.
2. Host creates the worktree (argv only, no shell).
3. On success: refresh the list, `project_add` with trust inherited from the source project when possible, then `session_create` + `session_set_worktree` and open that session. An untrusted new project asks for trust in-app first (never `window.confirm`); the new chat opens after the user trusts it.

**Placement by session data mode** (`git_worktree_create_mode`, host-resolved):

| `session_data_mode` | How it is created | Why |
|---------------------|-------------------|-----|
| `shared` (default) | `grok worktree create <name> [--ref <ref>]` run in the project folder; the printed path is used | Same as `grok -w`: the CLI owns placement and registers the worktree in its index, so `grok worktree list / show / rm / gc` manage it. |
| `independent` (agent-home) | `git worktree add --detach <sibling path> [<start_point>]` | Agent-home mode keeps everything out of the shared CLI home; the tree sits beside the main checkout. |

Shared-mode details:

- Path shape is the CLI's own: `{GROK_HOME}/worktrees/<repo-slug>/<name>` (Grok Build 1.0.112: slug is the parent folder + repo name). The App never computes it — it reads the path the CLI prints.
- The CLI returns a detached-HEAD copy and **创建时不检出任何分支**（independent 模式同样是 `--detach`）。分支在**会话被命名时**才检出并跟随会话标题，见下文「分支命名跟随会话命名」。创建后到命名前，会话绑定 `worktreeBranch = null`（detached），徽标如实显示 detached。
- Shared mode needs the CLI binary: without it the dialog reports `composer.worktreeCliMissing` and creates nothing (no silent fallback to a layout the CLI cannot manage).

Independent-mode path:

```text
<main_parent>/<main_basename>-<name>
```

Example: main `/Users/me/repo` + name `feat` → `/Users/me/repo-feat`.

Name rules: letters, digits, `.` `_` `-` only; max 64; no path separators; must not start with `-` (so it cannot look like a git flag).  
Start-point rules: optional; max 256; no NUL/newlines; must not start with `-`.

Errors are shown when the folder is not a git repository, `git` / the CLI is missing, the path already exists, or the create command fails (message surfaced in the dialog).

### 分支命名跟随会话命名

创建阶段不建分支、不检出分支（两种模式都留下 detached HEAD）。会话第一次被命名时，宿主在它绑定的 worktree 里检出分支，之后会话再次改名则把 App 建的分支一起改名：

1. 入口与命名一致：`session_rename`、`session_auto_title`（首条消息的启发式标题）、后台标题细化（`session://title`）以及 mirror RPC 的 `session.rename` / `session.autoTitle`。
2. 标题 → 分支名（`worktree_branch_slug`）：空白与 git 非法字符折叠为 `-`，保留字母 / 数字（含非 ASCII）与 `_` `.`；不以 `-` `.` 开头，不以 `.` / `.lock` 结尾，不含 `..`；最长 60 字符。标题派不出名字时回退到 `worktree-<会话 id 前 8 位>`。
3. detached → `git switch -c <slug>`；名字被占用时依次尝试 `-2`…`-5`，都失败则保持 detached 并上报失败。
4. 已在分支上：只有当**当前分支正是登记在会话上的那个**（App 建的）才 `git branch -m <slug>`；用户自己切到别的分支时保持不动（`kept`）。
5. 成功后写回 `SessionMeta.worktree_branch` 与 App 登记库，并发出 `worktree://branch`（UI 刷新会话徽标与 worktree 列表）。

### App worktree 登记库（`{app_data}/worktrees.json`）

App 创建的每一个 worktree 都会登记一行（`path` / `mainPath` / `name` / `branch` / `mode` / `createdAt`），shared 与 agent-home 两种模式都记。CLI 的 `worktrees.db` 只覆盖 shared 模式，agent-home 模式建在主检出旁边的 worktree 只有这张表有记录。

- 所有权依据：collect 只回收登记在册（或 CLI 登记在册）的 worktree，见下节。
- Settings → **Runtime → CLI → App worktree registry**：`app_worktrees_list` 列出记录 + 磁盘现状（`ok` / `missing` / `unregistered`）；`app_worktrees_rebuild` 只清理失效记录，**不删除磁盘上的任何目录**（in-app 确认，`GlassModal`）。

### Collect on archive / delete

Archiving or deleting a worktree-bound chat collects its worktree when no other **live** (non-archived) chat still claims that path:

1. Host plans candidates from the session index (`plan_worktree_collects`, pure + unit-tested): only rows with `worktree_path` / `is_worktree_session` contribute a path, and a path still claimed by another non-archived session is skipped.
2. Live agents of the affected sessions are dropped first, so nothing keeps writing into the checkout.
3. **所有权优先**：只有 App 登记库或 Grok Build CLI 登记库里有记录的 worktree 才会被回收。用户手工建的 worktree 即使被某个会话绑定也保持不动（`reason: unmanaged`）。
4. Host removes the tree **safely**, never forced, never the main checkout: a worktree tracked by Grok Build CLI goes through `grok worktree rm <id>` (so the CLI index does not keep a stale row), an App-registered one through `git worktree remove <path>` from the main worktree (argv, no shell). A dirty / locked / in-use tree stays on disk with its meta and its registry row intact.
5. On success the worktree meta is cleared from every session that pointed at the path, and the App registry row is dropped. Outcomes are emitted as `worktree://collected` and surfaced as a toast (collected path, or the git message when the tree was kept).

Entry points: `session_set_archived(true)`, `project_archive_sessions`, `session_delete` (single, bulk and age-based archive / delete all funnel through these). Archived sessions do not keep a worktree alive; a restored archived chat whose worktree was collected no longer carries a `CLI` / `WT` badge.

### Remove live worktree

Per-row trash icon on linked (non-main) entries in the branch menu:

1. In-app confirm shows path + branch; warns if removing the active cwd.
2. Host refuses main, then removes through `grok worktree rm [--force] <id>` when the CLI index tracks the path, else `git worktree remove [--force] <path>` — argv only, no shell.
3. On dirty/locked failure, second confirm offers force.
4. Refresh list; if the removed path was the active project, switch to main worktree.

### GC / prune

Menu action **Clean stale worktrees…** → GlassModal dry-run preview (`git worktree prune -v --dry-run`), then apply. Optional force → `--expire now`. Does **not** delete live worktrees. Host: `git_worktree_gc`.

### Compare with main

From a **linked** (non-main) worktree, the branch menu offers **Compare with main…**:

1. GlassModal loads `git diff --name-status <main>...<other>` (host `git_worktree_compare`, cwd = main root). Soft-fail when same path, missing dirs, not git, or different repos.
2. Summary chips (added / modified / deleted / renamed) + scrollable file list with A/M/D/R badges. Display cap 500 with honest overflow count.
3. Per-row **Copy path** and **Reveal** (path under the other worktree). **Close** only — no merge / selective apply (out of scope).
4. Pure helpers: `src/lib/worktreeCompare.ts` (`planWorktreeCompare`, `parseNameStatus`, `summarizeCompareEntries`, `capCompareEntries`).

### Ship / Open PR

From a worktree-bound session or the branch menu / Changes → Workspace:

1. **Ship…** opens a GlassModal (title, body, draft checkbox, “open PR after push”). Never `window.confirm` / `prompt` / `alert`.
2. Host runs `git push -u origin HEAD` (`git_push_branch`) with argv only, `GIT_SSH_COMMAND=/usr/bin/ssh` when present, soft-fail when git / origin / non-repo missing.
3. Optional `gh pr create` (`gh_pr_create`) with `--repo` / `--base` / `--head` inferred from remotes (fork: `upstream` as PR target, `origin` owner as `--head owner:branch`). Soft-fail when `gh` missing. **Never** reports success without a PR URL.
4. On success with a PR URL: success panel shows the URL + **Open in browser** + **Open in PR hub** (deep link `#/settings/runtime/tools?pr=N` → Runtime → Tools hub card, optional row highlight). Soft-fail toast if project/hub unavailable.
5. Pure helpers + tests: `src/lib/wtShipFlow.ts` (push/PR argv) · `src/lib/prHubDeepLink.ts` (hash parse/build). Output is redacted before UI/toasts.

### CLI worktrees list (`grok worktree list`)

The branch menu also shows a **CLI worktrees** section fed by the Grok Build index (not only `git worktree list`):

```bash
grok worktree list --json   # preferred
grok worktree list          # text fallback when --json unsupported
```

- Host: `cli_worktrees_list` (`src-tauri/src/cli_worktrees.rs`) — soft-fail when CLI missing; optional `--all` / `--repo`.
- Pure parsers: JSON + text table → `{ id, name, path, branch?, status?, kind?, pathOk, … }` (+ Rust/TS unit tests).
- UI: section under create/GC actions — **Refresh**, per-row **Reveal**, click row to **open as session cwd** only when `pathOk` (folder exists). Does not replace App create/remove/GC for git-linked trees.
- Rows are filtered to the active project when `source_repo` / `repo_name` / path slug match; otherwise the full (capped) list is shown.

### CLI worktree DB (`grok worktree db`, 0.2.117+)

Settings → **Runtime → CLI → CLI worktree DB** surfaces the Grok Build worktree index file:

```bash
grok worktree db path      # print DB path (often ~/.grok/worktrees.db)
grok worktree db stats     # total / alive / dead / size (text; JSON parse ready)
grok worktree db rebuild   # filesystem scan → rebuild index
```

- Host: `cli_worktree_db_path` · `cli_worktree_db_stats` · `cli_worktree_db_rebuild` in `cli_worktrees.rs` — timeout, soft-fail when CLI missing or pre-0.2.117 (unrecognized `db` subcommand).
- Pure parsers: stats text + optional JSON; rebuild report (`Discovered` / `Registered` / `Already tracked`); Rust + TS unit tests.
- UI: path (copy / reveal), stats summary, **Rebuild** with in-app confirm (`GlassModal` — never `window.confirm`). Rebuild does not delete worktree folders.

## Non-goals (MVP)

- Fetch remotes from the branch menu / create a new local branch from an arbitrary ref (remote-only rows still check out tracking branches)
- Discard uncommitted changes to force a switch (`git switch --discard-changes`)
- Apply / merge worktree branch back onto main from the session menu (open folder + remove only)
- CLI `worktree gc` / `show` / `salvage` from the App (list + create + remove + DB path/stats/rebuild are covered)

## Implementation

- Host: `git_worktrees_list` (includes `cliGrokHome`), `git_branches_list`, `git_switch_branch` (in-place `git switch`, `--track` for remote-only; checkout fallback on old git), `git_worktree_add` (placement from `session_data_mode`), `git_worktree_create_mode`, `git_worktree_remove`, `git_worktree_gc`, `git_push_branch`, `gh_pr_create`, `session_set_worktree` (`src-tauri/src/commands.rs`) — argv only, no shell
- Host: `cli_worktrees_list` (`src-tauri/src/cli_worktrees.rs`) — `grok worktree list [--json]` soft-fail envelope
- Host: `cli_worktree_create_blocking` · `cli_registry_id_for_path_blocking` · `cli_worktree_rm_blocking` (`src-tauri/src/cli_worktrees.rs`) — shared-mode create / remove through the CLI registry
- Host: worktree collection on archive / delete — `src-tauri/src/commands/worktree_collect.rs` (`collect_session_worktrees`, `plan_worktree_collects`, event `worktree://collected`)
- Host: App 登记库 + 分支命名 — `src-tauri/src/commands/worktree_app_db.rs` (`app_worktrees_list`, `app_worktrees_rebuild`, `name_worktree_branch_for_session`, `worktree_branch_slug`, event `worktree://branch`)
- Store: optional `SessionMeta.worktree_path` / `worktree_branch` / `is_worktree_session` (serde defaults; skip empty)
- Pure path / name helpers: `sanitize_worktree_name`, `sanitize_worktree_ref`, `build_worktree_cli_path`, `build_worktree_sibling_path`, `build_worktree_path_for_layout` (+ unit tests)
- Frontend pure helpers: `src/lib/gitWorktree.ts` — list/parse + path builders + `resolveSessionWorktreeBadge` / tooltip / layout detect (+ unit tests)
- Frontend pure helpers: `src/lib/gitBranches.ts` — `for-each-ref` parse, sanitize, remote merge, switch-error classify (+ unit tests)
- Frontend pure helpers: `src/lib/cliWorktrees.ts` — CLI JSON/text parse, project filter, open-as-cwd gate (+ unit tests)
- Frontend pure helpers: `src/lib/wtShipFlow.ts` — push/PR argv builders, remote/fork head resolve, outcome combine (no fake success) (+ unit tests)
- Frontend pure helpers: `src/lib/prHubDeepLink.ts` — ship → PR hub hash `#/settings/runtime/tools?pr=N` parse/build + PR number from URL (+ unit tests)
- UI:
  - Project: `ComposerProjectMenu` (folder only)
  - Branch / worktree: `ComposerWorktreeMenu` (context bar chip; in-place branch list + search; per-row remove; **Ship…**; **CLI worktrees** section)
  - Sidebar **CLI** / **WT** badge + session context menu manage actions (**Ship…**)
  - Changes → Workspace: **Ship…** when git branch known
  - Create (name + ref only; host-resolved location hint) + remove confirm + GC + Ship dialogs
