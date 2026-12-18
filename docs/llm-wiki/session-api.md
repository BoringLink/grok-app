# Local session API（列表 + 续跑 + 新建 + 状态）

#626 第一刀：给**同一台机器上的外部应用**列 Grok App 会话，再用 **App session id + 提示词**续跑**同一条**。

#1356 第二刀（核心）：在**已经存在且已信任**的项目里新建一条 App 会话并开第一轮，以及按 id 查询这一条的阶段。不是 Remote IM。不自动把文件夹加进项目，不绕过信任门。

#1356 第三刀：可选 `worktreePath` 把新会话的工作目录指到该项目仓库里**已经存在**的 git worktree（或项目根本身）。会话仍挂在原来的 `projectId` 上，侧栏分组不变。`worktreePath` 本身不创建 worktree，不把 worktree 注册成新项目。

任务会话一刀：`createWorktree: true` 让 Host 用侧栏「新建 worktree 会话」同一套放置规则**新建**一个 worktree 并绑定；`model` / `effort` / `permissionMode` / `providerId` 写成这条会话自己的设置。旧 body 不变，行为不变。

## 范围（做了 / 不做）

| 做 | 不做 |
|----|------|
| 列出 App 会话（磁盘 `sessions_index`） | 打断正在进行的一轮 |
| `session id + prompt` 续跑同一条 | 无鉴权 / 监听非 loopback |
| `POST /v1/sessions` 在已信任项目里新建并开第一轮 | 项目不存在时自动 `add_project`，或绕过信任门 |
| `GET /v1/sessions/{id}` 返回阶段 + 末条助手预览；有 worktree 时带回 `worktreePath` | `worktreePath` 路径上调用 `git worktree add` |
| `worktreePath`：cwd 用该仓库已有 worktree，`projectId` 仍是原项目 | 任意目录、符号链接逃逸、`..`、不存在的路径、SSH 项目上的 `worktreePath` |
| `createWorktree`：按会话数据模式新建 worktree（共享模式走 CLI，独立模式走同级目录），失败时删掉 | SSH 项目、非 git 项目、与 `worktreePath` 同时出现 |
| `model` / `effort` / `permissionMode` / `providerId` 写进会话设置 | 未知 `permissionMode` 静默降级 |
| `source` 写入会话记录（≤32 个 `[a-z0-9_-]`） | `source` 的侧栏 / Kanban badge 与过滤 |
| 回环 HTTP + 同路径 CLI（含 `--session-new`） | 应用退出后排队落盘再补发 |
| 发送需要 App 或托盘在跑 | 把会话 `mode` 当成 mock 传给 `connect` |
| 该会话正在跑一轮（绘画 / 工具 / 流式）→ **入跟进队列**，GUI 队列条同步 | 新造 token / cost 统计（Host 没有现成的会话级持久聚合，响应里不带） |

## 身份

- **session id** = Grok App session id（侧栏「复制会话 ID」）。默认**不是** CLI agent session id。见 [session-continuity.md](./session-continuity.md)。
- 列表字段：`id` · `title` · `projectId` · `projectName` · `updatedAt` · `archived` · `pinned`。

## HTTP（仅 127.0.0.1，token 门）

App 启动后 Host 绑定 `127.0.0.1:0`，把 `{url, token, pid}` 写到：

`{app_data}/session-api.json`（unix `0600`）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/health` | 探活。JSON：`{ ok, connectLockBusy }`。`connectLockBusy: true` 表示会话通道卡住，App 仍在跑 |
| GET | `/v1/sessions?include_archived=` | 列表 |
| POST | `/v1/sessions` | 新建并开第一轮。body：`{ "projectPath" \| "projectId", "title"?, "prompt", "idempotencyKey"?, "source"?, "worktreePath"?, "createWorktree"?, "worktreeName"?, "model"?, "effort"?, "permissionMode"?, "providerId"? }`。成功：`{ sessionId, status: "turn_started", ok: true }`（与续跑同一 `TurnResult` 形状） |
| GET | `/v1/sessions/{id}` | 单条状态。见下表 |
| POST | `/v1/sessions/{id}/turns` | 续跑。body：`{ "prompt", "idempotencyKey"? }` |

鉴权：`Authorization: Bearer <token>` 或 `x-grok-token`。设置页**永不展示 token**，只给「打开令牌文件位置」。

续跑结果 `status`：

| status | HTTP | 含义 |
|--------|------|------|
| `turn_started` | 200 | 已 `connect` + `send_message`，同一条 App session |
| `queued` | 202 | 该会话正在跑一轮（绘画 / 工具 / 流式）。提示词**落盘**并由 Host 在本轮结束后 drain；主窗口若在则发 `session://send_queue` 给队列条展示。**不打断**当前轮 |
| `busy` | 409 | 保留：无法入队时的冲突（正常路径走 `queued`） |
| `not_found` | 404 | 没有这条 App session |
| `app_not_running` | 503 | **CLI 侧**：连不上 loopback（没有在跑的 Host）。HTTP 超时 / 5xx **不是**这个状态 |
| `retry_later` | 503 | Host 忙于 connect（15s 内没派出去）。请稍后重试；App 仍在跑 |
| `error` | 400 | 空 prompt / 项目未信任 / 连接失败等；CLI 把 HTTP 超时也映射成 `error` |

`idempotencyKey` 命中则回放上次结果（磁盘 cap 200，续跑与新建共用同一个文件）。新建的 key 在文件里带 `session-new:` 前缀，避免和某次续跑的 key 互相回放。校验失败（空 prompt、`source` 非法、项目找不到 / 未信任 / 路径缺失、`worktreePath` 不合法）**不写入**幂等记录，修好后可以用同一个 key 再试。会话行一旦写进 `sessions_index`，结果就会记住（含第一轮 `retry_later` 或连接失败），同 key 再请求不会再开第二条。

新建走和侧栏第一条消息相同的 Host 函数：`store::create_session` + `bind_default_workspace_if_unbound`，然后 `prepare_send` + `dispatch_turn`（`connect` 的 `mock_mode` 仍是 `None`，不把会话 `mode` 当 mock）。带了合法 `worktreePath` 时，行落盘后调用 `set_session_worktree`（与侧栏 `session_set_worktree` 同一存储）：`project_id` 不变，`worktree_path` 写成 canonicalize 之后的目录。`prepare_send` 已优先用这个路径当 cwd，所以第一轮和之后的续跑都在该 worktree 里。`bind_default_workspace_if_unbound` 仍只继承原项目的附加根，不把 worktree 写成新项目，也不绕过信任门。`source` 写在会话索引行上。HTTP 列表不带它；`GET /v1/sessions/{id}` 带 `source`，并在有 worktree 时带 `worktreePath`。界面本刀不展示 badge。

`worktreePath` 省略或空白 = 不绑定，cwd 仍是项目目录。非空时必须同时满足，否则 400，且不建会话：

| 条件 | 失败文案 |
|------|----------|
| 绝对路径 | `worktreePath must be an absolute path` |
| 路径里没有 `..` | `worktreePath must not contain ..` |
| 存在，且 canonicalize 之后是目录（跟随符号链接） | `worktreePath does not exist` / `worktreePath is not a directory` |
| 不是 SSH 项目 | `worktreePath is not supported for SSH projects` |
| canonicalize 之后等于该项目根，或等于 `git -C <项目> worktree list --porcelain` 里某一条（比较的是两边 canonicalize 之后的路径） | `worktreePath is not a worktree of this project` |

只跑 `worktree list --porcelain`。不跑 `worktree add` / `remove`。符号链接如果指到仓库外，canonicalize 之后对不上列表，同样 400。

`createWorktree: true` 新建并绑定一个 worktree。分支名取 `worktreeName`，省略时用标题（没有标题就用提示词的启发式标题）生成的 slug；重名自动加 `-2`…`-5`。worktree 在幂等记录占位之后才创建，会话行落盘失败时用安全删除（不带 `--force`，删分支用 `-d`）收回。校验失败一律 400，且什么都不建：

| 条件 | 失败文案 |
|------|----------|
| 不和 `worktreePath` 同时出现 | `createWorktree and worktreePath are mutually exclusive` |
| `worktreeName` 只在 `createWorktree` 时出现 | `worktreeName needs createWorktree` |
| `worktreeName` 是合法分支名、无空格 | `worktreeName must be a valid git branch name without spaces` |
| 不是 SSH 项目 | `createWorktree is not supported for SSH projects` |
| 项目是 git 仓库 | `createWorktree needs a git repository` |

会话设置字段（全部可选，空白等于省略，省略就用项目 / App 默认）：

| 字段 | 规则 | 失败文案 |
|------|------|----------|
| `permissionMode` | `default` · `auto` · `plan` · `acceptEdits` · `bypassPermissions` 之一 | `permissionMode must be one of …` |
| `effort` | ≤64 个 `[A-Za-z0-9_.:-]` | `effort must be 1–64 characters of [A-Za-z0-9_.:-]` |
| `providerId` | ≤128 个 `[A-Za-z0-9_.:-]` | `providerId must be 1–128 characters of [A-Za-z0-9_.:-]` |
| `model` | ≤200 个字符，无控制字符 | `model must be at most 200 characters without control characters` |

`GET /v1/sessions/{id}` 成功体：

| 字段 | 含义 |
|------|------|
| `id` `title` `projectId` `projectName` `updatedAt` | 索引行 |
| `source` | 有则返回 |
| `worktreePath` | 有绑定的 worktree 时返回 canonicalize 之后的绝对路径。没有则省略 |
| `status` | `running`（连接中 / 流式 / 工具仍开）· `needs_input`（权限、提问、计划门；优先于 running）· `error`（Host `last_error`，或空闲时最后一条助手是错误）· `idle`（含「幽灵 Streaming」：FSM 停在 Streaming 但没有 prompt / 工具 / 门） |
| `lastAssistantMessage` | 最后一条非 marker 助手正文，最多 2000 个字符，超出末尾加 `…` |

没有这条会话 → 404 `not_found`。

### 项目任务（Agent 的 `tasks` MCP 用）

同一个监听、同一个 token。路由在 `src-tauri/src/tasks/api.rs`，由每个会话注入的 `tasks` MCP（`scripts/tasks-mcp.mjs`，`src-tauri/src/tasks/mcp.rs`；env 只带 `GROK_APP_TASKS_ENDPOINT` 与 `GROK_APP_SESSION_ID`）驱动。每个请求带 `?session_id=`：Host 按会话索引行的 `projectId` 找到**项目根**的任务存储（worktree 会话也落到项目根），会话不存在或项目未信任 → 403 `forbidden`。写入的 actor 是该会话；每次提交的写入都发 `tasks://changed`，任务面板实时更新。

| 方法 | 路径 | 工具 |
|------|------|------|
| GET | `/v1/tasks?status=a,b&ready_only=` | `task_list` |
| POST | `/v1/tasks` | `task_create`（body：`title`, `priority?`, `status?`（不能是 done）, `parent?`, `blockedBy?`） |
| GET | `/v1/tasks/next` | `task_next`（只读） |
| GET | `/v1/tasks/{task}` | `task_get`（含 `children`、`unblocksOnDone`、最近 10 条历史） |
| PATCH | `/v1/tasks/{task}` | `task_update`（body：`version`, `patch{title,status,priority,assignee:none\|me,parent,addBlockers,removeBlockers}`, `review?`, `started?`） |
| DELETE | `/v1/tasks/{task}` | 无工具；永远 403 `forbidden`（Agent 只能取消，删除只走 UI） |
| POST | `/v1/tasks/{task}/claim` · `/release` | `task_claim` · `task_release` |
| POST | `/v1/tasks/{task}/land` | `task_land`（无 body） |
| POST | `/v1/tasks/{task}/session` | `task_start_session`（无 body） |

`{task}` 接受 `T-12` 或 id。错误体 `{ ok: false, code, message, … }`：`not_found` 404、`invalid_input` 400、`forbidden` 403、`version_conflict` / `already_claimed` / `not_ready` / `review_required` / `ready_unclaimed` / `no_git` / `main_dirty` / `base_moved` / `conflict` 409、`retry_later` 503、`start_failed` 500。

预认领（pre-claim）：认领检查只认一个谓词（`tasks::store::blocker_released_for`）。阻塞项已完成（done / canceled）即放行；另外，Agent 认领时，阻塞项处于 `in_review`、正被**调用方自己**认领、并且**已落地**（`landState = landed`），也算放行，这样它在把自己的任务标成 done 之前就能把下游任务认领好，过 Done 门。没有任务 worktree 的阻塞项（例如「分配给会话…」来的）没有分支可落地，`in_review` + 自己认领即可。用户（UI）认领从不预认领。

`task_land`（`src-tauri/src/tasks/land.rs`）：调用方必须持有认领，任务在 `in_review`，并且 `task_worktrees` 里记着**调用方自己的**任务 worktree，否则 `already_claimed` / `forbidden` / `invalid_input`。同一项目的落地由一把异步锁串行，项目之间互不等待；git 期间不持有存储锁。拒绝：

- `main_dirty`：主检出有已跟踪文件的未提交改动（未跟踪文件不算），消息列出文件；
- `base_moved`：任务分支不包含基线分支当前的 HEAD。会话先把基线合进自己的分支、提交，再调一次；
- `conflict`：其他 git 原因（附 git 的消息），包括基线分支被另一个非主 worktree 检出。

否则只做快进：基线在主检出里检出 → 在主检出 `git merge --ff-only`（文件跟着更新）；哪里都没检出 → `git update-ref` 带旧值保护。从不 push、从不强制。成功后 `landState = landed`，历史一行 `landed`（`land: { commit, branch, base }`，actor 是会话），发 `tasks://changed`；任务仍是 `in_review`。回包：`{ ok, task, landedCommit, branch, baseBranch }`。

完成后的清理（`src-tauri/src/tasks/finish.rs`，Agent 路由和 UI 改状态都会触发，在写入提交之后后台跑，不持存储锁，失败不回滚状态）：

- **done 且已落地** → 等认领会话这一轮结束（轮询 `session_turn_busy`，0.5s 起翻倍到 15s，约一小时后放弃），再归档会话、安全回收 worktree 和分支（从不强制；基线已包含的任务分支会被删掉），释放认领，删 `task_worktrees` 记录，历史一行 `archived`，发 `tasks://changed` 与 `sessions://changed`；
- **done 但没落地** → 什么都不动，任务面板显示 **Not landed**；
- **canceled 且分支没有基线之外的提交** → 同「done 且已落地」；
- **canceled 且有未落地提交** → 保留 worktree、分支、会话和认领，`cleanup = kept_worktree`，面板显示 **Worktree kept**（点一下打开会话）；
- 归档或回收失败、或这一轮迟迟不结束 → 任务保持完成，`cleanup = failed`，原因写进历史（`cleanupDetail`），面板显示 **Cleanup failed**。

任务重新打开（改回未完成状态）时清掉 `cleanup` 标记。

`task_start_session` 一步完成，要么全成要么全不留：

1. 检查任务就绪且未被认领（或认领已失效），套用上面的预认领规则；
2. 从主检出当前分支（无分支时用 HEAD 提交）新建 worktree，分支 `t-<序号>-<标题 slug>`（≤48 字符，例：`t-12-add-login`），放置规则同 `createWorktree`；
3. 新建绑定该 worktree 的会话，标题 `T-12 标题`，`source` 为 `task`；
4. 以新会话认领任务，历史 actor 是调用方会话（UI 路径是用户），并在 `task_worktrees` 表记下 worktree、分支和基线分支（历史里一行 `branch`）；
5. 以 origin `task_session` 发 App 语言的开场提示词（任务、已认领、worktree 分支与基线、用 tasks 工具；收尾流程：in_review → Reviewer 子代理 → 把基线合进自己的分支 → `task_land` → 为新就绪任务 `task_start_session` → done，带 review 与 started）。

任一步失败都倒序撤销（释放认领 → 删会话 → 安全删除 worktree），返回带 code 的错误；撤销本身没清干净时，残留写在 `message` 里。代理池满或 15s 内派不出第一轮 → `retry_later`；不是 git 仓库或还没有提交 → `no_git`。Agent 路径的新会话继承调用方会话的模型、effort 和权限模式；UI 路径用项目 / App 默认。成功体：`{ ok, task, sessionId, worktreePath, branch, baseBranch, turn: "started" | "queued" }`。

任务面板里还能「分配给会话…」：选项目里一条没归档的会话，用户认领并给它发同一份开场提示词；那条会话没有 worktree 时，提示词里不写分支那句，也不记 `task_worktrees`。侧栏会话行在 worktree 标记旁显示 `T-n` 标签（悬停看完整标题），收到 `tasks://changed` 时刷新。

Done 门（只对 Agent）：`patch.status = done` 必须带 `review: "passed"`（否则 `review_required`）和 `started: string[]`（可为空，缺失为 `invalid_input`）。同一事务里，Host 算出「本任务完成后才变为就绪」的任务（被它阻塞、其余阻塞都已完成、本身未完成、未指派给人）；其中任何一个没有被活跃会话认领 → `ready_unclaimed`（带 `keys`），任务保持原样。通过后历史行记录 `review` 与 `started`，回包带 `newlyReady` 及其认领。

## CLI（不抢焦点）

必须在 `tauri::Builder` **之前**拦截，避免 `single-instance` 把主窗口拉到前台。

```text
grok-app --sessions
grok-app --sessions --include-archived
grok-app --session-send <session-id> --prompt "…"
grok-app --session-send <session-id> --prompt-file ./note.md
grok-app --session-send <session-id> --prompt "…" --idempotency-key k1
grok-app --session-new --project <path> --title "…" --prompt-file ./job.md
grok-app --session-new --project <path> --prompt-file ./job.md --idempotency-key k1 --source grok-bot
grok-app --session-new --project <path> --worktree <path> --prompt-file ./job.md
```

- `--sessions`：优先打回环；没有 App 则读磁盘索引。
- `--session-send` / `--session-new`：必须有正在跑的 App（或托盘）。**连不上端口** → `app_not_running`，exit 2。**HTTP 超时 / 5xx** → `error`（带原始信息），exit 1；不要把它当成 App 没开。正在跑一轮时回 `queued`（exit 0），不抢窗口、不打断。`--session-new` 只接受已信任项目的路径（`--project`）；HTTP 另外可以用 `projectId`。`--worktree` 可选，规则与 HTTP `worktreePath` 相同。
- 二进制名随安装变化（macOS `.app` 内可执行文件 / Windows exe）。设置 → 运行时 → 连接 可把用户级命令装到 `~/.local/bin/grok-app`（指向当前正在跑的二进制）。

## Host 路径

`src-tauri/src/session_api.rs`

1. `prepare_send`：会话必须已在索引里；绑定项目须 `trusted` + `path_ok`；cwd 优先 `worktree_path`。
2. `dispatch_turn`：若 `session_turn_busy`（含绘画 / 工具 / `prompt_in_flight`）→ `enqueue_while_busy`（落盘 + 可选 GUI 事件），**不** `connect` 抢槽。空闲才 `connect` + `send_message`。HTTP 层 **15s** 超时回 `retry_later`。
3. 发送竞态仍 `still running` / `task_already_running` → 同样入队，不回硬 `busy`。
4. 主窗口 `useSendQueue(acceptExternal)` 把事件 merge 进现有跟进队列（`source: external`，**只展示**；Host drain 真正发送）。副窗口不听，避免双发。

## Settings

**运行时 → 连接** · `runtime.sessionApi` · 锚点 `settings-anchor-sessionApi`。

只读状态 + 令牌文件路径 + 打开位置。**安装终端命令**写到 `~/.local/bin/grok-app`（Unix symlink；Windows 为带标记的 `.cmd` shim），目标是 `current_exe`。不 sudo、不改 `~/.zshrc`。已有非本应用文件则拒绝覆盖。新终端仍需自行保证 `~/.local/bin` 在 `PATH`。

新条目必须进 `settingsCatalog`。

## 故障排查

### `app_not_running` 的真实含义

| 现象 | 含义 | 怎么处理 |
|------|------|----------|
| 没有 `session-api.json` / 连不上 127.0.0.1 端口 | App 确实没在跑（或托盘已退出） | 启动 App 或留在托盘 |
| CLI 报 `app_not_running` 但探活其实 200 | **旧 CLI 把任何 HTTP 错误（含超时）都映射成这个报文** | 升级 App；看 JSON `status` 字段，不要只看这句话 |
| `POST /turns` 超时 / `retry_later` | Host 正在 connect，或 `connect_lock` 被卡住的握手占住 | 等 ≤90s 或看 `/v1/health` 的 `connectLockBusy`；不要立刻连发重试（会堆僵尸 `grok.exe`） |
| `/v1/health` 的 `connectLockBusy: true` | App 活着，会话通道卡住 | 等 wall-clock abort 放锁；一直 busy 则重启 App |
| `/v1/health` 自己也超时 | 多半是调用方超时（CLI 默认 8s）或 runtime 被阻塞 IO 卡死 | 先确认 token；若 lockBusy 探活都 >1s，属于另一类 bug |

### Windows 代理

Grok App **启动时**读系统代理，子进程继承 App 环境。命令行派活的 CLI **自身**不读系统代理设置。若子进程连不上上游（握手 wedge）：

1. 把 `HTTPS_PROXY` / `HTTP_PROXY` 设成**用户级/系统级环境变量**
2. **彻底退出再启动** Grok App（托盘右键退出，不是关窗口）

### 派活建议

- 串行：上一轮 `turn_started` 且本轮结束后再发下一条
- 收到超时不要立刻重试轰炸

## 后续（本切片不做）

- 侧栏 / Kanban 的 `source` badge 与过滤
- 由本接口创建 git worktree（只接受仓库里已经有的）
- headless `grok` 导入、sub-agent 分组
- interrupt 模式
- 回执 / 完整 transcript 拉取
- token / cost 的新聚合
