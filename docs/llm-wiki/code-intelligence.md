# 代码智能

本条目是后续实现与维护代码智能的执行约束。方案决策以 [ADR 0007](../adr/0007-code-intelligence-index-and-lsp.md) 为准；完整设计与预算见 [代码智能设计](../plans/2026-12-04-code-intelligence-design.md)。

## 模块与接口

| 区域 | 路径 | 职责 |
|---|---|---|
| Rust 索引宿主 | `src-tauri/src/code_intel/*` | tree-sitter 语言解析、SQLite 存储、查询解析与索引生命周期 |
| Rust LSP 宿主 | `src-tauri/src/lsp/*` | `.grok/lsp.json` 合并校验、语言服务器进程与 JSON-RPC 帧传输 |
| 前端 API | `src/lib/codeIntel/*` | Tauri invoke、结果类型、代码智能查询、LSP 桥接与导航逻辑 |
| 编辑器 | `src/components/CodeFileEditor.tsx` | CodeMirror 定义跳转、引用与 LSP 接入 |
| 只读预览 | `src/components/CodePreview.tsx` | 点击行列映射、定义跳转与 Mod 悬停下划线 |
| 依赖面板 | `src/components/side-workbench/FileDependencyTree.tsx` | imports / imported-by 抽屉与 1–3 层子树 |
| 设置登记 | `src/lib/settingsCatalog/` | 登记代码智能可搜索设置项 |
| 本地化 | `src/i18n/` | 所有可见文案及 16 个 locale 的完整翻译 |

### 命令与参数

设计中已确定的索引查询命令：

- `code_intel_definition({ projectPath, path, line, column, text?, textVersion? })`：按文件与位置查询定义。`path` 为项目相对 POSIX 路径；`line`、`column` 从 1 开始，列按 UTF-16 code unit 计。提供 `text` 时按编辑器草稿查询，`textVersion` 用于标识草稿版本。
- `code_intel_dependency_tree({ projectPath, path, depth = 1..3, direction = "both" })`：查询文件依赖关系；返回 `nodes[]`、`edges[]`、`truncated`，节点上限 200、边上限 400。

LSP 宿主命令为 `lsp_status`、`lsp_start`、`lsp_stop`、`lsp_send`；`lsp_send` 参数为 `{ sessionId, message }`，消息经 `lsp://message/{sessionId}` 事件返回，进程退出经 `lsp://exit/{sessionId}` 事件通知。前端通过 `src/lib/codeIntel/lspTransport.ts` 把这组事件桥接成 CodeMirror `Transport`；不在前端直接启动进程。

索引状态、显式重建及其他查询通过 `src/lib/codeIntel/*` 的 API 封装访问；新增宿主命令时同步维护前端类型与测试。索引进度事件为 `code-intel://index-progress`，负载包含 `projectPath`、`phase`、`scannedFiles`、`indexedFiles`、`totalEstimate`、`cancelled`。

路径口径：宿主返回的绝对路径已 canonicalize（macOS 上 `/var`、`/tmp` 会变成 `/private/var`、`/private/tmp`），而项目记录可能保留符号链接拼写。前端一律先转换为项目相对路径再比较，`src/lib/codeIntel/paths.ts` 与依赖树同时接受两种拼写；否则符号链接项目会丢失跳转、依赖面板与编辑器绑定。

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
2. 文件枚举遵循 `.gitignore`，最多 50,000 个文件；无法使用 `rg --files` 时回退 `ProjectWalk`。跳过 `node_modules`、`dist`、`build`、`target`、`.venv`、`vendor`、生成文件和 lockfile。
3. 索引单文件上限为 1 MiB；含 NUL 的文件按二进制跳过。大于上限或被预览截断的内容不得作为完整文本解析。编辑器与文本预览的内容上限为 2 MiB，超限内容不可编辑。
4. 索引增量检查当前文件 mtime；变更时只重解析该文件。保存成功后定向刷新。全量 TTL 默认 10 分钟，超过 TTL 后在窗口聚焦时后台刷新。
5. 解析 worker 固定为 2–4 个；SQLite 单写线程批量事务每 200 个文件或 2 秒提交。项目切换、重建请求或应用退出时取消旧任务并丢弃其结果。
6. `meta.schema_version` 不匹配、数据库损坏或不可读时，关闭连接并删除旧库后全量重建。

### 自动清理

清理由宿主在启动扫描时自动执行，不增加手动删除入口；设置页只提供“重建索引”。

- 项目根不存在或不可访问时，删除对应库。
- `last_access_ms` 超过 90 天未更新时删除；同一 root 的重复库只保留最近使用的一份。
- 所有库合计超过 1 GiB 时，按 `last_access_ms` 从旧到新回收，直到总量低于 80% 上限。
- 回收失败时记录带路径的日志并在下次启动重试；不阻断查询。

## LSP 降级规则

- 语义增强默认开启，按需启动匹配当前文件的已配置服务器；禁用开关后只使用索引层。
- LSP 结果优先。定义请求超时 1.5 秒；无结果、异常或超时都回退到索引，并标记来源。引用结果合并去重，大纲在 LSP 无结果时用索引。
- 只使用已配置且 PATH 可找到的命令，不经过 shell，不自动安装或下载服务器。每个项目最多 4 个活动服务器；切换项目或关闭文件时按设计停止对应进程，应用退出时回收。
- 项目未信任时不读取项目级 `.grok/lsp.json`，不启动项目声明的服务器。

## 交互与状态一致性

- 编辑器与只读预览的 Cmd/Ctrl+Click、F12、Shift+F12 共用同一套导航栈；跨文件跳转必须同时更新侧边标签（`SideTab`）与预览内容。只打开 Files 面板内部 FileTab 会让标签条、文件树与预览指向不同文件，属于缺陷。
- 跳转统一使用项目相对路径作为标签键；绝对路径只在导航栈与宿主请求中使用，避免同一文件出现绝对/相对两个标签。
- 只读预览在按住 Cmd/Ctrl 且指针停在标识符上时，给命中行加 `is-link`，并用定位覆盖层给该标识符画点线下划线（高亮 HTML 没有 token DOM，按 Range 测量）。松开修饰键、移出预览或行被虚拟列表回收后必须清除覆盖层。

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
