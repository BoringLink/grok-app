# 代码智能

本条目是后续实现与维护代码智能的执行约束。方案决策以 [ADR 0007](../adr/0007-code-intelligence-index-and-lsp.md) 为准。性能目标（budget，需单独测量）：10k 文件冷索引 ≤ 30s、单文件增量 ≤ 500ms、定义/大纲热查询 p95 ≤ 100ms、引用查询 p95 ≤ 800ms；索引库 ≤ 1.5 KiB/索引文件，单库 500 MB 软上限、总量超 1 GiB 自动回收；RSS ≤ 200 MB。

## 模块与接口

| 区域 | 路径 | 职责 |
|---|---|---|
| Rust 索引宿主 | `src-tauri/src/code_intel/*` | tree-sitter 语言解析、SQLite 存储、查询解析与索引生命周期 |
| Rust LSP 宿主 | `src-tauri/src/lsp/*` | `.grok/lsp.json` 合并校验、语言服务器进程与 JSON-RPC 帧传输 |
| 前端 API | `src/lib/codeIntel/*` | Tauri invoke、结果类型、代码智能查询、LSP 桥接与导航逻辑 |
| 编辑器 | `src/components/CodeFileEditor.tsx` |  代码文件的唯一交互面：CodeMirror 定义跳转、引用、LSP 接入与单 token Mod 悬停 pill |
| 只读预览 | `src/components/CodePreview.tsx` | 仅用于 diff、截断与不可编辑文本；纯渲染，无点击跳转与 Mod 悬停 |
| 依赖面板 | `src/components/side-workbench/FileDependencyTree.tsx` | imports / imported-by 抽屉与 1–3 层子树 |
| 设置登记 | `src/lib/settingsCatalog/` | 登记代码智能可搜索设置项 |
| 本地化 | `src/i18n/` | 所有可见文案及 16 个 locale 的完整翻译 |

### 命令与参数

索引查询与控制命令：

- `code_intel_cancel({ projectPath })`：请求取消当前项目正在运行的后台索引构建。
- `code_intel_definition({ projectPath, path, line, column, text? })`：按文件与位置查询定义。`path` 为项目相对 POSIX 路径；`line`、`column` 从 1 开始，列按 UTF-16 code unit 计。提供 `text` 时按编辑器草稿查询，省略时读取磁盘文件。
- `code_intel_dependency_tree({ projectPath, path, depth = 1..3, direction = "both" })`：查询文件依赖关系；返回 `nodes[]`、`edges[]`、`truncated`，节点上限 200、边上限 400。
- `code_intel_workspace_symbols({ projectPath, query, limit = 100 })`：按名称查找项目符号，最多返回 200 项并标注截断状态。

LSP 宿主命令为 `lsp_status`、`lsp_start`、`lsp_stop`、`lsp_send`；这组命令统一使用 `async` + `spawn_blocking`，避免配置读取、进程启动/回收与 stdio 写入阻塞 WebView。`lsp_send` 参数为 `{ sessionId, message }`，消息经 `lsp://message/{sessionId}` 事件返回，进程退出经 `lsp://exit/{sessionId}` 事件通知。前端通过 `src/lib/codeIntel/lspTransport.ts` 把这组事件桥接成 CodeMirror `Transport`；不在前端直接启动进程。

索引状态、显式重建、取消与其他查询通过 `src/lib/codeIntel/*` 的 API 封装访问；新增宿主命令时同步维护前端类型与测试。索引进度事件为 `code-intel://index-progress`，负载包含 `projectPath`、`phase`、`scannedFiles`、`indexedFiles`、`totalEstimate`、`cancelled`。

路径口径：宿主返回的绝对路径已 canonicalize（macOS 上 `/var`、`/tmp` 会变成 `/private/var`、`/private/tmp`），而项目记录可能保留符号链接拼写。前端一律先转换为项目相对路径再比较，`src/lib/codeIntel/paths.ts` 与依赖树同时接受两种拼写；否则符号链接项目会丢失跳转、依赖面板与编辑器绑定。

读取边界：索引与查询读取项目源码时通过 `src-tauri/src/code_intel/source.rs` 的 `ProjectFs` 以项目根为句柄打开相对路径（`cap-std`），并限制 1 MiB、拒绝二进制；canonicalize 只用于校验和去重，不能作为读取依据，避免校验与读取之间的符号链接替换逃逸项目根。依赖树双边遍历按 `(from, to, specifier, kind, line)` 去重后再计入 400 条边上限。

## SQLite 数据表

数据库位于 `<app_data>/code-intel/<project-hash>.sqlite`，启用 WAL；路径键使用项目相对 POSIX 路径。

| 表 | 字段 | 用途 |
|---|---|---|
| `meta` | `key`、`value` | `schema_version`、`root`、`last_build`、`last_access_ms` 等索引元数据 |
| `files` | `path`、`language`、`size`、`mtime_ms`、`content_hash`、`parsed_at_ms`、`symbol_count`、`import_count` | 文件状态、增量检查与解析计数 |
| `symbols` | `id`、`path`、`name`、`kind`、`container`、`start_line`、`start_col`、`end_line`、`end_col`、`exported` | 文件内符号与大纲位置；列为 1-based UTF-16 |
| `imports` | `id`、`from_path`、`specifier`、`resolved_path`、`kind`、`line`、`names` | import 出边及解析目标；`resolved_path = NULL` 表示未解析，`names` 为 JSON |

引用不持久化：先用 `rg -w` 预筛最多 200 个候选文件，再由 tree-sitter 验证命中位置。数据库不保存文件正文。schema 版本不匹配时整库重建，不做复杂迁移。

## 索引生命周期

1. 首次查询、打开项目后的后台预热、显式重建、文件保存后的定向刷新，或窗口重新聚焦且超过 TTL 时触发构建/更新。
2. 文件枚举遵循 `.gitignore`，最多 50,000 个文件；同时跳过 `node_modules`、`dist`、`build`、`target`、`.venv`、`vendor`、生成文件和 lockfile。
3. 索引单文件上限为 1 MiB；含 NUL 的文件按二进制跳过。大于上限或被预览截断的内容不得作为完整文本解析。编辑器与文本预览的内容上限为 2 MiB，超限内容不可编辑。
4. 索引增量检查当前文件 mtime；变更时只重解析该文件。保存成功后定向刷新。全量 TTL 默认 10 分钟，超过 TTL 后在窗口聚焦时后台刷新。
5. 解析 worker 固定为 2–4 个；SQLite 单写线程每 200 个文件或 2 秒将结果提交到 staging 表。构建完成后原子切换 staging 与当前索引；取消或失败时丢弃 staging，查询继续读取上一份完整索引。
6. `meta.schema_version` 不匹配、数据库损坏或不可读时，关闭连接并删除旧库后全量重建。

### 自动清理

清理由宿主在启动扫描时自动执行，不增加手动删除入口；设置页只提供“重建索引”。

- 项目根不存在或不可访问时，删除对应库。
- `last_access_ms` 超过 90 天未更新时删除；同一 root 的重复库只保留最近使用的一份。
- 所有库合计超过 1 GiB 时，按 `last_access_ms` 从旧到新回收，直到总量低于 80% 上限。
- 回收失败时记录带路径的日志并在下次启动重试；不阻断查询。

## LSP 降级规则

- 语义增强默认开启，按需启动匹配当前文件的已配置服务器；关闭语义增强后只使用索引层。
- 关闭符号索引后不再请求索引查询或由状态页触发新构建，并请求取消进行中的后台构建；若语义增强仍开启，编辑器继续使用可用的 LSP。
- LSP 结果优先。定义请求超时 1.5 秒；无结果、异常或超时都回退到索引，并标记来源。引用结果合并去重，大纲在 LSP 无结果时用索引。
- 只使用已配置且 PATH 可找到的命令，不经过 shell，不自动安装或下载服务器。每个项目最多 4 个活动服务器；切换项目或关闭文件时按设计停止对应进程，应用退出时回收。
- 项目未信任时不读取项目级 `.grok/lsp.json`，不启动项目声明的服务器。

## 交互与状态一致性

- 代码文件在 Files 面板直接以编辑器打开，没有预览态，也没有 Edit/Preview 切换；只有需要渲染的 Markdown/HTML 保留“渲染预览 + Edit”两态。编辑器内的 Cmd/Ctrl+Click、F12、Shift+F12 共用同一套导航栈；跨文件跳转必须同时更新侧边标签（`SideTab`）与编辑器内容。只打开 Files 面板内部 FileTab 会让标签条、文件树与内容指向不同文件，属于缺陷。
- `Cmd/Ctrl+Shift+O` 打开项目符号搜索；`Cmd/Ctrl+Shift+P` 打开当前文件大纲。
- 跳转统一使用项目相对路径作为标签键；绝对路径只在导航栈与宿主请求中使用，避免同一文件出现绝对/相对两个标签。
- 编辑器（CodeMirror）的 `cm-code-intel-link` 装饰只包住指针下的单个标识符：半透明 accent 底 + 实线下划线。禁止给可见范围内的所有单词批量加下划线；关键字、字符串、注释、数字等由语法树排除，指针移动、滚动或松开修饰键时重新解析或清除。
- 修饰键按下必须是常数开销：指针帧（`mousemove`）解析并缓存指针下的单词，`keydown` 只复用缓存、派发一次装饰，禁止在按键路径里读取布局（`getBoundingClientRect` / `posAtCoords`）或解析语法树。分类结果按 `${docVersion}:${from}:${to}` 缓存并在文档变化时清空；装饰范围未变时不派发事务。窗口级 `keydown`/`keyup` 只在指针位于编辑器内时挂载，其它编辑器不得为空转响应。
- 悬停提示只对可跳转 token 发起宿主请求（复用 `linkableWordAt` 的判定），关键字、字符串、注释、内建类型不得触发解析。宿主代码智能命令一律在 blocking 线程池执行（`async` + `spawn_blocking`）；Tauri 的同步命令运行在 UI 线程，大文件 tree-sitter 解析会直接卡死窗口。
- 只有存在未保存修改（`dirty`）时才把全文随请求发送给宿主；未修改文件走索引查询。dirty 缓冲在一次请求内只解析一遍，符号与导入复用同一棵树。
- 语言预置类型名（`string`/`number` 之于 TypeScript，`str`/`list` 之于 Python，`int` 之于 Java，`i32` 之于 Rust，`string`/`int32` 之于 Go 等）不是项目符号，不参与跳转反馈。判定集中在 `src/lib/codeIntel/builtinTypes.ts`（按 highlight.js 语言 id 维护，含别名归一），编辑器在解析悬停 token 时使用；同一文件里的用户类型（`Port`、`MyService`）必须保持可跳转。流式语法解析器把关键字/内建类型标成 `keyword`、`atom`、`variableName.standard` 等 token 名，也必须排除。
- 跳转目标行必须在编辑器视口中垂直居中（`EditorView.scrollIntoView(..., { y: "center" })`），不能只做最小滚动。只读预览仅用于 diff 与截断文本，其 `focusLine` 同样居中；`VirtualList` 首次挂载只渲染首个窗口，`scrollTop` 被内容高度夹紧时必须在 spacer 提交后重试，否则目标行会停在视口底部。
- 每个文件标签有独立视口；同一 `CodePreview` 实例在切换标签时必须按标签 id 重置滚动容器，禁止沿用上一个文件的 `scrollTop`。

## 已支持语言

| 语言 | 扩展名 | 模块解析要点 |
|---|---|---|
| TypeScript / TSX / JavaScript / JSX | `.ts .tsx .mts .cts .js .jsx .mjs .cjs` | 相对路径、扩展名候选、`index.*`、`tsconfig` 的 `baseUrl` / `paths` |
| Python | `.py .pyi` | 项目根与 `pyproject.toml` / `setup.cfg` 的包根、相对导入、`__init__.py` 入口 |
| Rust | `.rs` | `mod foo;` → `foo.rs` / `foo/mod.rs`、`crate` / `super` / `self` 映射，不展开宏 |
| Go | `.go` | 读取 `go.mod` 的 module 路径，同目录文件视为同一 package |

## 新增一门语言

按以下顺序完成，并在每一步补齐对应测试：

1. 在 `src-tauri/src/code_intel/languages/*` 增加扩展名到语言的映射，明确大小写、复合扩展名和受支持文件类型。
2. 在 Rust 依赖与语言注册处接入固定版本 tree-sitter grammar，确保 grammar ABI 与 runtime 匹配。
3. 编写符号查询，映射定义类型、嵌套 container、导出标记和起止位置；列位置统一转换为 UTF-16。
4. 编写 import 查询与模块解析，保存原始 specifier、导入种类、行号、绑定名与可解析的目标文件；未解析目标应保留为空并供查询识别。
5. 在 `src-tauri/tests/fixtures/code-intel/<language>/` 增加最小 fixture，覆盖符号、导入、导出、别名、相对模块解析与未解析边界。
6. 增加 parser/store/resolve 单测和临时项目集成测试，验证定义、引用、依赖关系及稳定排序；运行 `cd src-tauri && cargo test`。

## 禁止事项

- 不在 `src/App.tsx` 或 `src/app/AppWorkbench.tsx` 增加状态或大块功能；新状态放在代码智能 domain 模块。
- 不增加手动删除或回收索引库入口；仅保留重建操作。
- 文件依赖关系只用树/列表展示，不开发图形视图。
- 远端项目整体不在本期实现，不添加相应代码路径。
- 不执行项目目录中的二进制或脚本，不使用 `npm exec`，不自动下载语言服务器。
- 预览与编辑文本硬上限为 2 MiB；索引还有更严格的单文件大小、二进制与截断内容过滤规则，不得放宽。
- 用户可见文案必须经 `src/i18n/`，保持 16 个 locale 与 `en` 同步；新增设置必须登记 `src/lib/settingsCatalog/` 并补充搜索、深链测试。
