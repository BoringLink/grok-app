# Grok App

Grok Build CLI 的桌面客户端外壳。这里只记录产品与领域语言，不记录实现细节。词汇表用于写作、评审、Issue 与测试命名。产品规则见 `docs/llm-wiki/`，决策见 `docs/adr/`。

## 领域语言

**MCP 服务器（MCP Server）**：
通过 Model Context Protocol 向 agent 提供工具、资源或提示词的服务，在设置 → 扩展 → MCP 中列出并启停。
_Avoid_：MCP 插件、MCP 工具

**MCP Target**：
MCP 服务器的连接目标。远程服务器是 URL（可能带路径和查询参数），本地服务器是启动命令。
_Avoid_：MCP 地址、MCP 端点

**厂商标识（Vendor Icon）**：
设置 → 扩展中代表 MCP 服务器所属厂商的方形图标，来源是该厂商自己的站点。
_Avoid_：favicon、logo、头像

**注册域（Registrable Domain）**：
从 MCP Target 的主机名剥到可注册的域名（例如 `mcp.context7.com` → `context7.com`），用于定位厂商站点。
_Avoid_：主域名、根域名

**字母徽标（Monogram）**：
拿不到厂商标识时，用服务器名首字母加固定配色生成的替身图标。
_Avoid_：占位图、默认图标

## 任务系统（Tasks）

**任务（Task）**：
工作区（项目）需要完成的一条需求，形态类似 Linear Issue 但没有描述字段：项目内短键（如 `T-12`）、标题、状态、优先级、负责人（人或会话）、至多一层父任务、阻塞关系、来源与历史。人与 agent 都能管理任务；任务显示在右侧工作台的任务面板。
_Avoid_：工单、Issue、子任务（agent 自己的拆解是步骤）、工具调用行

**任务状态（Task Status）**：
Backlog、Todo、In Progress、In Review、Done、Canceled。「已阻塞」不是状态，而是由未完成的阻塞关系推导出的标记。
_Avoid_：Blocked 状态

**认领（Claim）**：
会话原子地成为一个任务的执行者；一个任务同时至多被一个活跃会话认领。会话进程消失后认领过期，可被接管。
_Avoid_：锁定、分配（分配是设置负责人，认领是会话开始执行）

**就绪任务（Ready Task）**：
没有未完成的阻塞、未 Done / Canceled、且未指派给人的任务。只有就绪任务能被认领或拉起会话。

**任务会话（Task Session）**：
为执行一个任务而拉起的会话，运行在自己的 git worktree 中。分支落地、任务 Done 后先回收 worktree，再自动归档。
_Avoid_：子会话、子代理（子代理服务于主 agent，主 agent 服务于任务）

**落地（Land）**：
把任务分支快进合入基线分支：先在任务 worktree 内合入基线，再由宿主在项目级落地锁下快进；不推送远端。
_Avoid_：发布（Ship 是推送并开 PR）、合并 PR

**步骤（Step）**：
agent 为完成当前工作自行排定的条目（来自 ACP `plan` 更新），只服务于 agent 自己。进行中时在聊天里显示，全部完成后不再显示，也不留在记录中。
_Avoid_：子任务、计划检查点、todo

**计划（Plan）**：
plan mode 产出的 Markdown 文件：agent 会话目录里的 `plan.md`（`$GROK_HOME/sessions/<编码后的 cwd>/<agent 会话 id>/plan.md`，不在工作区内）。Grok Build 不记录别的计划路径，宿主只读这一个位置，在右侧计划面板中按文件渲染。
_Avoid_：步骤列表、任务

**任务来源（Tracker Source）**：
任务的来源与外部 id。现只有本地来源；飞书 / Lark 需求是计划中的后续来源，不做 Linear。

## 输入框（Composer）

用户写消息的编辑区。唯一实现是 **Markdown 编辑器（TipTap / WYSIWYG）**（ADR 0002）：ProseMirror 文档模型，显示解析后的结构，存储态与发送内容始终是 Markdown 源码。
_Avoid_：内置编辑器、legacy 档（旧的 contenteditable 实现已移除，ADR 0004 已废止）

## 输入框的文档形态

- **硬换行（hardBreak）** — 段内换行，Shift+Enter 产生；序列化为 `\\\n`。发送前 `normalizeSerializedMarkdown()` 会给它后面的行补行首转义。
- **草稿（draft）** — 输入框落盘 / 回读的 Markdown 源码；再解析回编辑器与用户气泡都依赖它。
- **用户气泡（user bubble）** — 聊天里用户消息，按 Markdown 渲染，转义字段还原为字面量。

## 粘贴

- **粘贴判定（paste plan）** — `block` / `inline` / `none` 三档，决定 `text/plain` 按块级 Markdown、只按行内记号、还是交给 ProseMirror 的 HTML 解析。规则见 `docs/llm-wiki/composer-markdown.md`。
- **纯文本粘贴（literal paste）** — 把剪贴板文本按字面量放进文档：不解析 Markdown 记号，不继承光标处的标记；多行按硬换行落位。与“普通粘贴”是两种手势，不是两种判定。
- **源码包壳（source wrapper）** — 浏览器把 Markdown 源码包进 `code` / `pre` 时形成的 `text/html`；判定为 Markdown 源码的依据之一。
- **超大粘贴（huge paste）** — Windows 上超过阈值的长文本改挂 `.txt` 附件，避免编辑器卡死。

## 相关

- 引用 token（ref token）、skill token：见 ADR 0003 与 `docs/llm-wiki/composer-markdown.md`。
- 厂商图标行为：见 `docs/llm-wiki/mcp-icons.md` 与 ADR 0006。
