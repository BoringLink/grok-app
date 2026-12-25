# 子代理实时文本活动

## 行为

- 环境面板（右上角 Environment 入口，桌面与手机顶栏均可打开）的“子代理”分块跟随当前会话：会话有子代理才显示，没有则隐藏；每个会话的子代理各自保留，切走再切回会带着自己的子代理重新出现；分块标题只显示**当前运行中**的子代理数（0 运行时不显示计数）。分块列出该会话全部子代理：仅状态点（覆盖 running/completed/failed/cancelled/finished 样式，本地化状态文案只放在圆点的 tooltip 与无障碍名称中，不再显示可见文案）、描述、`类型 · 模型` 身份行（只显示 CLI 实际提供的字段，模型若为 `provider__model` 则只显示 `model`，不显示 `agentAddress` 与内部 child session ID）以及运行统计行（CLI 未上报任何计数时不显示）。单击某一行进入右侧“子代理”栏目并选中该子代理，同时关闭下拉面板（固定停靠时保持打开）；不提供复制按钮。最终输出只在右侧查看器展示，分块内不显示。
- 右侧栏目只列出当前 App 会话的子代理。首次选择优先运行中的任务，否则选择最新任务；用户选择按 App 会话保留在当前进程内，切换会话后切回会恢复。
- 输出面板不重复显示任务行标题、状态或身份 metadata，也不显示主 Agent 派发给 child 的提示词；任务行展开区仍可显示 lifecycle 提供的简短 description。输出内容从 thought、assistant、tool 活动及可用 final output 开始。
- Output viewer 不展示 child ACP session 的 `user_message_chunk` 提示词，只展示思考文本、助手文本和工具调用/更新。思考与助手 chunk 优先按 `messageId` 合并；无 ID 时合并连续同类 chunk，metadata-only 更新不会成为边界，工具调用及后续更新都会切断无 ID 文本聚合。工具更新边界不重复显示。主聊天「思考过程」设为隐藏时，Host 在解码前丢弃 thought chunk，右侧活动也不显示思考条目（保留助手文本与工具调用）。
- 助手消息复用主聊天的 `ChatItem` / `MarkdownChat`；thought/tool 序列经 `buildAssistantTimeline` 投影为主聊天 `TimelinePhaseBlock` 的“工作了”折叠阶段。进入新 thought 阶段时，先前 work phase 收纳到该折叠组，阶段内已完成的 tool step 默认折叠；与主聊天一致，相邻无正文 phase 合并，阶段完成后整体自动折叠。独立 thought/tool 使用主聊天 `Thinking` / `TimelineToolRow` 样式和交互。工具输入/输出由现有工具详情组件作为纯文本展示。工具活动保留 CLI 提供的标题、状态、输入和输出；稀疏更新按 tool call ID 合并，缺失、null 或空字段不覆盖已收到的值。Lifecycle 最终 output 仅在没有实时助手 chunk 时作为回退显示；不显示兼容性警告或伪造事件。
- 没有活动时显示本地化空态。

## 路由与生命周期

父 ACP lifecycle 通知提供 `subagent_id` 与 `child_session_id`，以及可能存在的 `subagent_type`、`description`、`model`、`agentAddress` 和状态/统计字段；缺失值保持缺失，不推断 `agent.name`。Host 只在收到父会话的 lifecycle 通知后，登记以 ACP process 和 child session 为键的路由。thought、assistant 和 tool 更新经该路由映射到所属 App 会话并写入进程内活动 store。Child `user_message_chunk` 由 Host 消费以避免进入父 transcript，但不转发或保存在子代理活动 store。未知 child session 不会创建活动记录。该映射不依赖父 `session/prompt` 是否仍在等待，因此父 turn 完成后，child 更新仍可继续显示。

Host lifecycle 事件进入 app-level store；事件与选中状态按 App session / `subagent_id` 隔离，只存在当前进程的内存，不写入会话 transcript 或磁盘。

## 内存界限

活动保留最近内容；移除旧内容时，右侧栏目显示本地化截断标记。

Host 在转发 child tool 活动前，最多遍历 6 层、16 个 JSON 项，并限制最终展示的 input/output 序列化文本合计为 512 UTF-8 字节；tool title/status/toolCallId 各最多 256 UTF-8 字节，JSON 键最多 24 UTF-8 字节。字段、键及结构超限会添加截断标记。前端每个活动统一限制 text、title、status、input、output 合计为 16,000 Unicode code points 且 32 KiB UTF-8；活动更新合并后再次执行同一限制。session、child、message 和 tool-call ID 最多 512 Unicode code points，并计入 parent 会话文本/字节预算。

| 界限 | 上限 |
|---|---:|
| 单条活动（text、tool title/status/input/output 合计）/聚合消息 | 16,000 Unicode code points 且 32 KiB UTF-8 |
| 单个 child 活动 | 200 条、128,000 code points、256 KiB UTF-8 |
| 单个 parent App 会话 | 100 个 child、512,000 code points、1 MiB UTF-8（包含 ID）|
| 当前进程 parent 会话 | 32 个 |
| 尚未消费的查看请求 | 32 个 |
| Host lifecycle-confirmed child routes | 1,024 条 |

超过任一活动预算时保留较新的活动，并把受影响 child 标记为已截断。超出会话数量上限时优先保留最近活跃会话。

## 后台终端入口（Agent 后台任务）

- 环境面板的“运行中的终端”分块只统计 **Agent 启动并转为后台运行的长生命周期命令**（CLI `task_backgrounded` / `task_completed` 通知）。用户在右侧 Side Workbench 手动打开的终端不计入。
- 分块在存在运行中任务时显示，标题计数为运行中任务数；列出当前进程内所有会话的后台任务（当前会话优先），显示描述/目录、所属会话与命令。单击任务行切到所属会话并关闭下拉面板（固定停靠时保持打开）；每行提供终止按钮，多于一行时提供“全部终止”。
- 终止调用 `session_kill_background_task`，Host 从 live / background / parked 会话槽找到 ACP 客户端并发送 `x.ai/task/kill`（`_x.ai/task/kill` 兼容回退），由 CLI 终止对应后台任务进程组。任务完成或被终止后从内存 store 移除；store 仅存在于当前进程，不持久化。

## 维护与验证

- 后台终端：ACP 解码与 kill 在 `src-tauri/src/acp_client.rs`，会话转发与终止在 `src-tauri/src/session_manager/{events.rs,events_bg.rs,turn.rs}`；前端 store 与入口为 `src/lib/agentBackgroundTaskStore.ts`、`src/components/side-workbench/env/EnvBackgroundTasksBlock.tsx`（样式在 `src/styles/side-workbench.part2.css`），事件监听见 `src/hooks/useSessionHostEvents.ts`。
- ACP 解码、Host process/session 路由：`src-tauri/src/acp_client.rs`、`src-tauri/src/session_manager/events.rs` 与相邻测试/fixtures。
- 内存缓冲、订阅及环境面板分块：`src/lib/subagentLiveStore.ts`、`src/hooks/useSubagentLive.ts`、`src/components/side-workbench/env/EnvSubagentsBlock.tsx`（样式在 `src/styles/side-workbench.part2.css`）。状态文案键由 `subagentStatusLabelKey`（`src/lib/session/subagents.ts`）统一给出。
- 右侧活动视图：`src/components/side-workbench/SubagentActivityTab.tsx`。
- 新增可见文案必须同步所有 locale 的 `tasks.ts` / `sidebar.ts`。
