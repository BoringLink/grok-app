# Grok App 代码智能系统设计（BOR-203 文件与语言系统）

- 状态：设计已定稿；Sub-issues 已拆分（BOR-204 … BOR-213），可按第 13 节顺序进入实现
- 日期：2026-12-04
- 关联：Linear `BOR-203`；项目 `Grok App`
- 涉及模块：`src/components/side-workbench/*`、`src/components/resource-viewer/*`、`src/components/CodeFileEditor.tsx`、`src/components/CodePreview.tsx`、`src-tauri/src/code_intel/*`（新增）、`src/lib/codeIntel/*`（新增）

## 1. 结论

采用**混合方案 C**，分两层交付：

1. **语法索引层（始终可用）**：Rust 宿主用 tree-sitter 解析项目文件，SQLite 持久化符号与 import 关系，提供定义、引用、文档大纲、文件依赖树。不启动外部进程，离线可用，覆盖 TypeScript/JavaScript/TSX、Python、Rust、Go。
2. **语义增强层（默认开启）**：复用 Grok Build 已有的 `~/.grok/lsp.json` 与项目 `.grok/lsp.json`，由宿主按项目惰性启动语言服务器，前端用 CodeMirror 官方 `@codemirror/lsp-client` 接入。LSP 结果优先，索引结果兜底，UI 明确标注来源。没有可用服务器时两层都回落到索引。

远端（SSH）项目整体不在本期范围，本文不做方案设计，也不为它预留代码路径。

首期验收目标：在右侧 Files 面板里对 TypeScript/JavaScript 文件按 `Cmd/Ctrl+Click` 能跳到定义（跨文件），能查看文档大纲、引用列表与文件依赖树；没有安装任何语言服务器时上述能力依然成立。

### 1.1 已定决策

| 决策 | 取值 |
|------|------|
| 语义增强默认状态 | 默认开启；用户可在设置中关闭 |
| “依赖图”的产品语义 | 索引层构建的文件依赖树（imports / imported-by 邻接结构），供定义跳转、反向依赖查询与增量失效使用；不产出图形化图表 |
| 索引清理 | 自动管理（失效项目、过期库、总量上限）；不提供手动“清理索引”入口，保留“重建索引” |
| 远端（SSH）代码智能 | 整体延期，不进入本期设计与实现 |

## 2. 现状与约束（调研结论）

### 2.1 已有能力

| 能力 | 位置 | 结论 |
|------|------|------|
| 文件树 / 预览 / 编辑 / 保存 | `src/components/side-workbench/FilesWorkspace.tsx`、`src/components/resource-viewer/useResourceFileTabs.ts` | 单项目根、多文件 tab、draft 与 mtime 冲突检测齐全 |
| 代码高亮 | `CodePreview.tsx`（highlight.js + VirtualList）、`CodeFileEditor.tsx`（CodeMirror 6） | 预览是静态 HTML，编辑器是 CodeMirror；两者交互基础不同 |
| 行定位 | `FileTab.focusLine` / `focusColumn` | 预览只消费 `focusLine`；编辑器**没有** `focusLine/focusColumn` props，`focusColumn` 全链路未落地 |
| 文件名索引 | `src-tauri/src/project_file_index.rs` | `rg --files`，5 秒 TTL，50,000 文件上限，仅路径/元数据 |
| 项目搜索 | `src-tauri/src/project_codebase_search.rs` | 固定 `search_kind = "keyword"`，不查询代码图 |
| 路径安全 | `src-tauri/src/path_scope.rs`、`fs_browser.rs` | 绝对路径按 allowlist 校验；项目相对路径拒绝 `..`，但最终目标不做 canonicalize |
| 持久化 | `rusqlite`（bundled）已是依赖 | 可直接用于索引库，无需新增数据库依赖 |
| Grok CLI 配置 | `~/.grok/lsp.json`、`.grok/lsp.json` | 用户已可配置语言服务器；App 目前只读写 `[features].lsp_tools` / `codebase_indexing` 开关，不运行服务器 |
| 官方 LSP 客户端 | `@codemirror/lsp-client@6.3.1`（MIT） | CodeMirror 官方包，支持 definition / references / hover / diagnostics / completion / rename，跨文件跳转通过 `Workspace.displayFile` |

已确认的空白：App 没有符号索引、定义跳转、引用查找、文件依赖树、Host LSP 管理器；CLI 的 code graph 没有公开的查询命令或磁盘格式，不能依赖。

### 2.2 硬约束

- `App.tsx` + `AppWorkbench.tsx` 增长冻结；新状态必须落在 domain hook / lib / 独立组件。
- 文本预览/编辑上限 2 MiB；超过后 `truncated`，不可编辑。索引也不能把截断内容当完整文件。
- 远端（SSH）项目不在本期范围：代码智能只对本地项目根生效。
- 所有可见文案走 `src/i18n`，16 个 locale 与 `en` 对齐；新设置必须注册 `settingsCatalog`。
- 无 `window.confirm/prompt/alert`，复用 `GlassModal`、`ContextMenu`、现有面板样式。
- 不执行项目本地二进制、不 `npm exec`、不自动下载语言服务器。

## 3. 目标与非目标

### 3.1 目标

1. `Cmd/Ctrl+Click`（以及 F12）在编辑器和只读预览中跳到定义；跨文件打开到目标行/列。
2. `Shift+F12` 查找引用，结果按文件分组，可点击跳转。
3. 文档大纲：当前文件符号树；项目符号搜索（`Cmd/Ctrl+Shift+O` 或面板）。
4. 文件依赖树：当前文件的 imports / imported-by 作为索引内置关系，可展开 1–3 层子树。
5. 导航历史：前进/后退（`Alt+←/→`，macOS 同时支持 `Cmd+[` / `Cmd+]`）。
6. 结果分级：`lsp`（语义）与 `index`（语法）两种来源可见；多候选时弹出选择器。
7. 索引状态可见：构建进度、文件数、上次构建、重建按钮、排除规则。
8. 语义增强默认开启；无可用语言服务器、离线、非 Git 目录下由索引层保持基础能力。

### 3.2 非目标（本期）

- 不实现完整重构（rename/extract）、代码格式化、实时类型诊断作为首期必需项；rename/格式化随 LSP 层按服务器能力开放。
- 不做项目级语义图数据库或调用图（call graph）；依赖关系只表达文件级 import。
- 不做依赖关系的图形化展示（无 SVG 图、无分层画布）；前端以可展开的树/列表呈现索引关系。
- 远端（SSH）项目整体延期，本期不做设计与实现。
- 不替换现有文件树/quick-open/关键词搜索。

## 4. 技术选型

| 决策点 | 选择 | 理由 |
|--------|------|------|
| 基础解析 | tree-sitter（Rust，编译期固定 grammar） | 离线、增量、多语言、无外部进程；grammar 可随二进制分发 |
| 索引存储 | SQLite（`rusqlite` bundled，WAL） | 已是依赖；支持增量、事务、索引与版本迁移 |
| 语义增强 | LSP over stdio + `@codemirror/lsp-client` | 官方客户端；复用用户已有 `.grok/lsp.json`，与 CLI 配置一致 |
| 编辑器交互 | CodeMirror 扩展（自绘 Cmd+Click/hover） | 与现有 `Compartment` 结构兼容；不破坏 find/theme |
| 预览交互 | 自绘 click→line/col 映射 | `CodePreview` 是 highlight.js HTML，无法直接复用 CM 语法树 |
| 依赖树 | 索引内置邻接表（imports / imported-by），查询返回子树 | 关系在索引层复用（跳转、增量失效、反向依赖）；无新依赖 |
| 持久化位置 | App data 下按项目根 hash 分库 | 不写项目目录；不污染仓库；共享/独立模式都可用 |

### 4.1 为什么不是纯 LSP

- 用户可能没有安装任何服务器；索引层必须在没有 LSP 的情况下独立满足跳转查询。
- LSP 不提供“文件依赖树”这种项目级静态关系，需要索引层自己解析 import。
- 纯 LSP 会把首期能力绑定到外部安装与项目配置，验收不可控。

### 4.2 为什么不是纯 tree-sitter

- tree-sitter 是语法层，无法可靠解析 TypeScript 类型、重载、跨包 re-export、Rust 宏、Python 动态导入。
- 对“精确跳转”场景，LSP 是必要的增强；默认开启，失败自动降级到索引结果。

## 5. 总体架构

```text
┌──────────────────────────── Frontend (React) ────────────────────────────┐
│ FilesWorkspace                                                            │
│  ├─ useResourceFileTabs（文件读取/保存/草稿）                              │
│  ├─ useCodeIntelNavigation（前进/后退栈）                                  │
│  ├─ ResourcePreviewBody                                                   │
│  │   ├─ CodePreview（只读）── Cmd+Click / focusColumn                     │
│  │   └─ CodeFileEditor（CodeMirror）── codeIntel 扩展 / LSP 扩展           │
│  ├─ CodeIntelDependencyTree（imports / imported-by，可展开）               │
│                                                                           │
│ src/lib/codeIntel/api.ts ── Tauri invoke ──┐                              │
└────────────────────────────────────────────┼──────────────────────────────┘
                                             │
┌──────────────────────────── Host (Rust) ────▼──────────────────────────────┐
│ code_intel/                                                                │
│  ├─ indexer：项目枚举 → tree-sitter 解析 → SQLite 批量写入 → 进度事件       │
│  ├─ store：schema / 迁移 / 增量失效 / 自动清理 / 查询                       │
│  ├─ languages：扩展名 → 语言 → grammar + 查询                               │
│  ├─ resolve：token@position / 定义 / 引用 / 大纲 / 依赖树                    │
│  └─ lsp/：lsp.json 合并 → 进程管理 → JSON-RPC 帧 → Tauri Channel            │
│                                                                            │
│ 复用：project_walk、path_scope、spawn_blocking、which、process_util          │
└────────────────────────────────────────────────────────────────────────────┘
```

### 5.1 数据流：Cmd+Click

1. 编辑器扩展识别 `Mod+Click`（macOS `Meta`，其他平台 `Ctrl`），从 CodeMirror 位置取 `line/col` 与当前文档文本。
2. 前端调用 `code_intel_definition({ projectPath, path, line, column, text?, textVersion? })`。
3. 宿主索引查询：若带 `text` 则解析内存草稿；否则读磁盘。定位 identifier 节点 → 解析 import 绑定/同文件作用域 → 查符号表 → 返回 `Location[]`。
4. 前端按来源合并：已 attach 的 LSP 优先（`textDocument/definition`），1.5s 超时、报错或空结果时用索引结果；单结果直接 `openLocation`，多结果弹 `DefinitionPicker`。
5. `openLocation` 走 `useResourceFileTabs.openAbsoluteFile(path, line, column)`，同时 push 导航栈。

### 5.2 数据流：LSP（默认开启）

1. 宿主读取项目（仅 trusted）与用户 `.grok/lsp.json`，按名称合并，项目优先；存在匹配当前文件的服务器条目时启动，设置中的“语义增强”开关是唯一的总开关。
2. 首次请求时按 `(projectRoot, serverName)` 启动 stdio 子进程，发送 `initialize` / `initialized`。
3. 前端 `Transport` 实现把 JSON 消息经 `lsp_send` 发送；宿主通过 `Channel` 推送 `lsp_message`。
4. `@codemirror/lsp-client` 管理 `didOpen/didChange`、definition、references、hover、diagnostics；`Workspace.displayFile` 把跨文件结果交给 Files 面板打开。
5. 结果与索引结果合并：LSP 优先；超时（默认 1.5s）或报错则使用索引结果，并在 UI 标 `index`。
4. `@codemirror/lsp-client` 管理 `didOpen/didChange`、definition、references、hover、diagnostics；`Workspace.displayFile` 把跨文件结果交给 Files 面板打开。
5. 结果与索引结果合并：LSP 优先；超时（默认 1.5s）或报错则使用索引结果，并在 UI 标 `index`。

## 6. 索引数据模型

SQLite 文件：`<app_data>/code-intel/<project-hash>.sqlite`（WAL，schema_version 表）。

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);           -- schema_version / root / last_build
CREATE TABLE files (
  path TEXT PRIMARY KEY,                -- 项目相对路径，统一 '/'
  language TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  content_hash TEXT NOT NULL,           -- 64-bit xxhash 或 blake3 前缀
  parsed_at_ms INTEGER NOT NULL,
  symbol_count INTEGER NOT NULL,
  import_count INTEGER NOT NULL
);
CREATE TABLE symbols (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- function/class/method/interface/type/const/var/module
  container TEXT,                       -- 外层符号名，支持大纲嵌套
  start_line INTEGER NOT NULL,          -- 1-based
  start_col INTEGER NOT NULL,           -- 1-based UTF-16 列
  end_line INTEGER NOT NULL,
  end_col INTEGER NOT NULL,
  exported INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX symbols_name ON symbols(name COLLATE NOCASE);
CREATE INDEX symbols_path ON symbols(path, start_line);
CREATE TABLE imports (                    -- 文件依赖树：每个文件的出边
  id INTEGER PRIMARY KEY,
  from_path TEXT NOT NULL,
  specifier TEXT NOT NULL,              -- 原始写法
  resolved_path TEXT,                   -- 解析成功时的目标文件；NULL = unresolved
  kind TEXT NOT NULL,                   -- static/dynamic/re-export/use/mod
  line INTEGER NOT NULL,
  names TEXT NOT NULL                   -- JSON：导入的本地名 → 目标文件中的导出名
);
CREATE INDEX imports_from ON imports(from_path);
CREATE INDEX imports_resolved ON imports(resolved_path);
```

- **依赖树由 imports 表承载**：`from_path`（出边）与 `imports_resolved` 索引（入边，即 imported-by）共同构成文件依赖树，查询与增量失效都走这一份数据，不再单独建图结构。
- **引用不落库**：`find references` 按符号名先 `rg -w` 预筛（最多 200 个候选文件），再用 tree-sitter 校验命中位置是否为 identifier 节点，避免为 50k 文件存百万级引用行。
- **不存正文**：解析后释放文本；需要内容时按需读取。
- **路径统一**：项目相对 POSIX 路径作为主键；绝对路径只在返回结果时拼回。
- **schema 迁移**：`meta.schema_version` 不匹配时整库重建（索引可再生，不做复杂迁移）。

## 7. 索引生命周期与性能预算

### 7.1 构建

- 触发：首次代码智能查询、项目打开后后台预热、显式“重建索引”、保存文件后定向刷新、窗口重新聚焦且超过 TTL。
- 枚举：复用 `rg --files`（尊重 `.gitignore`），失败回退 `ProjectWalk`；上限 50,000 文件。
- 过滤：只解析已知语言；跳过 `node_modules`、`dist`、`build`、`target`、`.venv`、`vendor`、生成文件（`*.min.js`、`*.map`、lockfile）；单文件 > 1 MiB 跳过；含 NUL 视为二进制跳过。
- 并发：固定 2–4 个解析 worker（`spawn_blocking` 或专用线程池），SQLite 单写线程批量事务（每 200 文件或 2 秒提交）。
- 取消：项目切换、重建请求、应用退出时设置取消令牌；旧任务结果丢弃。
- 进度事件：`code-intel://index-progress`，字段 `projectPath/phase/scannedFiles/indexedFiles/totalEstimate/cancelled`。

### 7.2 增量

- 每次查询前检查当前文件 mtime；变化则只重解析该文件。
- 保存成功、会话文件变更完成（复用 `FilesWorkspace` 的 revision key）触发对应路径失效。
- 全量 TTL：默认 10 分钟；窗口聚焦时若过期则后台刷新。
- 第一版不引入文件系统 watcher；后续可用 `notify` 增加，接口不变。

### 7.3 自动清理

索引库全部由 App 自动管理，不提供手动清理入口：

- **项目根失效**：启动时扫描 `<app_data>/code-intel/`，记录的 `meta.root` 不存在或不可访问的库直接删除。
- **过期回收**：`meta.last_access_ms` 超过 90 天未更新的库在启动扫描中删除；项目根改名前后的重复库按同一 root 保留最新一份。
- **总量上限**：所有索引库合计超过 1 GiB 时，按 `last_access_ms` 从旧到新删除，直到低于上限的 80%。
- **重建即清理**：schema 不匹配、数据库损坏、索引不可读时，关闭连接后删除旧库再全量重建。
- **删除失败不阻塞**：清理失败写日志（含路径）并在下次启动重试；不影响索引查询。

### 7.4 预算（待基准测试校准）

| 指标 | 目标 |
|------|------|
| 10k 文件冷索引 | ≤ 30s（M 系列 MacBook） |
| 单文件增量 | ≤ 500ms |
| 定义/大纲查询 p95 | ≤ 100ms（热索引） |
| 引用查询 p95 | ≤ 800ms（含 rg + 候选解析） |
| 索引库大小 | ≤ 1.5 KiB × 索引文件数，且 ≤ 500MB 软上限 |

2026-12-04 校准：release 基准下每文件约 1.0 KiB；小文件合成数据集的源文件比例被固定页开销放大，因此以每文件绝对上限作为通过条件，源文件比例仅作大文件项目的参考。
| 常驻内存增量 | ≤ 200MB（索引器空闲后释放解析器） |

## 8. 语言解析与解析规则

### 8.1 首期语言

| 语言 | 扩展名 | 定义 | import / 依赖 |
|------|--------|------|----------------|
| TypeScript / TSX | `.ts .tsx .mts .cts` | function/class/interface/type/enum/const/变量/方法 | `import`、`export from`、`require`、动态 `import()` |
| JavaScript / JSX | `.js .jsx .mjs .cjs` | 同上（无类型节点） | 同上 |
| Python | `.py .pyi` | function/class/变量（模块级） | `import x`、`from x import y`、相对导入 |
| Rust | `.rs` | fn/struct/enum/trait/impl 方法/const/static/type/macro | `mod`、`use`、`pub use` |
| Go | `.go` | func/type/const/var/方法（receiver） | `import` 块；同包目录内跨文件可见 |

### 8.2 标识符定位

- 用 tree-sitter 命中位置的最深节点；向后/向前扩展到 `identifier` / `type_identifier` / `field_identifier` / `property_identifier`。
- 列统一按 **UTF-16 code unit**（与 LSP 默认 `utf-16` 对齐）；tree-sitter 的字节偏移在解析时转换。
- 光标落在字符串/注释/关键字内 → 返回空结果，不猜测。

### 8.3 定义解析顺序

1. **同文件词法作用域**：局部变量、参数、闭包、类成员；返回最近的声明。
2. **import 绑定**：当前文件 import 表把本地名映射到 `(targetPath, remoteName)`，再到目标文件符号表查 `remoteName`。
3. **同包/同模块**：Rust 同 `mod`、Go 同目录 package、Python 同包 `__init__`。
4. **项目唯一名回退**：全项目同名符号唯一时返回，标记 `confidence: "name-match"`；多个同名时返回候选列表，标记 `confidence: "ambiguous"`。
5. 仍无结果 → 空。

### 8.4 模块解析

- **TS/JS**：相对路径 + 扩展名候选 + `index.*`；`tsconfig.json` 的 `baseUrl` / `paths`（容忍注释与尾逗号）；`package.json` 的 `exports`/`types` 二期支持。`node_modules` 默认只读且不索引，跨包定义落到 `external`。
- **Python**：项目根与 `pyproject.toml`/`setup.cfg` 的 package 根；`from .x import y` 按当前包目录解析；`__init__.py` 作为包入口。
- **Rust**：`mod foo;` → `foo.rs` / `foo/mod.rs`；`crate::a::b`、`super::`、`self::` 映射到模块文件；不展开宏生成的符号。
- **Go**：读取 `go.mod` 的 module 路径；`import "module/pkg"` 映射到项目内目录；同目录所有 `.go` 文件视为同一 package。

### 8.5 文件依赖树

- 边：`from_path → resolved_path`，带 `specifier/kind/line`；`unresolved` 边单独返回并标记原因。
- 这是索引层的基础关系，同时服务三处：定义跳转的 import 绑定解析、imported-by 反向查询、文件变更后的失效范围计算。
- 查询：`code_intel_dependency_tree({ projectPath, path, depth = 1..3, direction = "both" })`，BFS 双向，节点上限 200、边上限 400；返回 `nodes[] / edges[] / truncated`。
- 前端只展示一层 imports / imported-by 与可展开子树；不绘制图形化图表。

## 9. 前端交互设计

### 9.1 编辑器（CodeFileEditor）

新增 props：

```ts
type CodeIntelProps = {
  projectPath: string;
  path: string;
  focusLine?: number | null;
  focusColumn?: number | null;
  onOpenLocation: (loc: { path: string; line: number; column: number }) => void;
  onFindReferences: (symbol: { name: string; line: number; column: number }) => void;
  enabled: boolean;
};
```

- CodeMirror 扩展：
  - `Mod+Click`：`mousedown` 捕获阶段识别 `metaKey/ctrlKey`，阻止默认选择，按位置查询定义。
  - `F12`：`jumpToDefinition` 等价命令；`Shift+F12`：引用；`Cmd/Ctrl+Shift+O`：大纲。
  - Hover：300ms 延迟，显示符号名/类型/文件:行；无结果不弹。
  - `Mod` 按下时对可跳转 token 加下划线（CSS class，按可视范围节流，不对全文逐 token 装饰）。
- `focusLine/focusColumn`：新增 compartment 或 effect，打开文件后滚动并放置光标；编辑器按 tab id 重挂载时也要生效。
- 只读模式：`disabled` 时仍允许 `Mod+Click` 与 F12（`editable=false` 不影响扩展）。

### 9.2 只读预览（CodePreview）

- `CodePreview` 增加 `onOpenLocation?`、`focusColumn?`、`codeIntelEnabled?`。
- 点击映射：`caretRangeFromPoint` / `caretPositionFromPoint` 取 `.rp-code__line` 内的文本偏移；结合 `data-line` 得到行列；再调用同一宿主 API。
- `Mod` 悬停时给命中行加 `is-link` 样式；不做全文 token 装饰。
- 虚拟列表只渲染可视行，点击映射天然按行工作，不受影响。

### 9.3 导航历史

- `useCodeIntelNavigation`：`entries: NavEntry[]`、`index`、`push`、`back`、`forward`；上限 100；同一文件同一位置去重。
- 打开位置时，如果目标不是当前 active tab，复用 `openAbsoluteFile`；如果已打开则聚焦 tab 并设置 `focusLine/focusColumn`。
- 工具栏增加后退/前进按钮（仅在有历史时可用），快捷键 `Alt+←/→` 与 macOS `Cmd+[/]`。

### 9.4 多候选选择器

- `DefinitionPicker`：GlassModal 或锚定 popover，列出 `文件路径:行`、符号 kind、来源（LSP/索引）、置信度。
- 键盘：↑/↓ 选择，Enter 打开，Esc 关闭；默认选中第一个。

### 9.5 依赖树面板

- 预览区工具栏新增“依赖”按钮（图标 + 计数），打开右侧抽屉（宽度 320，复用现有 panel 样式）。
- 内容：
  - `Imports`：目标文件、specifier、行号、解析状态；点击打开。
  - `Imported by`：来源文件列表、命中次数；点击打开。
  - `无法解析`：分组展示未解析 specifier，提供“在项目中搜索”入口。
- “展开依赖”在当前抽屉内按层展开子树（1–3 层），到达节点/边上限时显示截断提示；可在层级间跳转、返回。不提供图形化视图。

### 9.6 空态/错误态/降级矩阵

| 场景 | 行为 |
|------|------|
| 索引构建中 | 点击返回“索引构建中”，顶部进度条；构建完成后可重试 |
| 语言不支持 | 不显示可点击样式；提示“该文件类型暂不支持跳转” |
| 符号无定义 | 无操作 + 轻提示（不弹错误对话框） |
| import 无法解析 | 依赖树面板标 `unresolved`；定义跳转返回空 |
| 文件 > 1 MiB / 二进制 / 截断 | 不进入索引；编辑器可看但不可跳转，显示原因 |
| 远端（SSH）项目 | 代码智能不启用；Files 面板照常浏览，编辑/预览不出现跳转能力 |
| LSP 启动失败/超时 | 自动降级到索引结果；设置页显示失败原因（不含敏感 env） |
| 项目未 trust | 不读取项目 `.grok/lsp.json`，不启动项目声明的服务器；索引仍可读文件（与现有 Files 一致） |

## 10. LSP 语义增强层

### 10.1 配置来源

复用 Grok Build 规则（用户指南《LSP servers》）：

1. 项目 `.grok/lsp.json`（仅 trusted 项目）
2. 用户 `~/.grok/lsp.json`
3. 本期不加载插件提供的 `.lsp.json`

同名服务器项目覆盖用户。条目字段（来自本机实际配置）：`command`、`args`、`extensionToLanguage`、`startupTimeout`、可选 `env`。

### 10.2 安全策略

- **默认开启**：设置“启用语言服务器（语义增强）”默认 on；仅在存在匹配文件的服务器配置时启动进程。设置页常驻展示将执行的命令、来源与运行状态，不做逐项目确认弹窗。
- 只允许 `command` + `args` 数组，不经过 shell；拒绝空 command、包含 NUL 的值。
- 进程 cwd = 项目根；环境变量只透传 `PATH/HOME/LANG/LC_*`，显式移除 `XAI_API_KEY`、`GROK_*`、App token、代理凭据。
- 限制：每个项目最多 4 个活跃服务器；单服务器消息上限 16MB；请求超时 10s；启动超时取配置值（上限 60s）；stderr 持续排空并限长记录。
- 项目未 trust 时：只使用用户级 `~/.grok/lsp.json`，不使用项目配置。
- 退出/切换项目/关闭文件：发送 `shutdown`，超时后 `kill`；避免僵尸进程。
- 不自动安装、不自动下载、不执行 `node_modules/.bin`。只在 PATH 中查找已配置或已知命令（`typescript-language-server`、`basedpyright-langserver`、`pyright-langserver`、`rust-analyzer`、`gopls`、`clangd`）；找不到时静默降级到索引层，并在设置页标出原因。

### 10.3 协议与前端接入

- 宿主实现最小 LSP 客户端：`Content-Length` 帧、请求/响应关联、`initialize` 能力协商、`textDocument/didOpen|didChange` 透传、`workspace/configuration` 返回空、`window/showMessage` 转 App 日志。
- Tauri 命令：`lsp_status`、`lsp_start`、`lsp_stop`、`lsp_send`；事件/Channel：`lsp://message`。
- 前端 `Transport`：

```ts
const transport: Transport = {
  send: (message) => invoke("lsp_send", { sessionId, message }),
  subscribe: (handler) => listen(`lsp://message/${sessionId}`, (e) => handler(e.payload)),
  unsubscribe: (handler) => { /* 移除监听 */ },
};
```

- 使用 `@codemirror/lsp-client`：`LSPClient`、`LSPPlugin.create`、`languageServerSupport`、`jumpToDefinitionKeymap`、`findReferencesKeymap`、`serverDiagnostics`；`Workspace.displayFile` 接入 Files 面板。
- 文档版本：CodeMirror 文档版本与 LSP `didChange` 绑定；草稿保存前不写盘。切 tab/关闭时 `didClose`。
- 超大/截断文件不 attach LSP。

### 10.4 合并策略

- 定义：LSP 结果非空 → 使用并标 `source: "lsp"`；为空/失败 → 索引结果。
- 引用：LSP 优先；索引结果作为“语法匹配”补充，去重后标来源。
- 大纲：LSP `documentSymbol` 优先；否则索引。
- 诊断：仅 LSP，按文件缓存；不阻塞编辑。

## 11. 设置、i18n 与可观测性

### 11.1 设置项

Settings → Code 新增“代码智能”卡片：

- `启用符号索引`（默认 on）：说明数据只存本地 App data。
- `启用语义增强（语言服务器）`（默认 on）：展示检测到的服务器、配置来源、运行命令与当前状态；可整体关闭。
- `索引范围`：排除 glob（默认继承 `.gitignore`）、单文件大小上限（默认 1 MiB）、最大文件数（只读展示 50k）。
- `索引状态`：文件数、符号数、上次构建、耗时、库大小；“重建索引”。清理由宿主自动完成，不提供清理按钮。
- 自动清理说明（只读）：过期项目、90 天未访问与超量库会自动回收。

注册 `settingsCatalog` entry（section `code` 或 `general`），anchor 挂到对应 Settings 面板；16 locale 同步。

### 11.2 日志与指标

- 结构化日志（不记录文件内容/路径以外的隐私数据）：`index_build_started/finished`、`index_build_failed`、`query_definition`（耗时/来源/结果数）、`lsp_start_failed`、`lsp_request_timeout`。
- 设置页展示最近一次构建错误（脱敏）。
- 不新增遥测上报。

## 12. 测试策略

### 12.1 Rust

- 解析 fixtures：`src-tauri/tests/fixtures/code-intel/{ts,python,rust,go}`，覆盖 import/export、相对路径、index 文件、别名、unresolved。
- 单测（内联 `#[cfg(test)]`）：
  - 行列/UTF-16 转换、token 定位；
  - 每种语言的符号抽取与 import 解析；
  - SQLite 读写、增量失效、schema 重建、自动清理（失效 root / 过期 / 超量）；
  - 依赖树 BFS 深度/节点/边上限；
  - 路径越界、symlink 逃逸、超大文件拒绝。
- 集成测试：临时项目目录 → 建索引 → 查询定义/引用/依赖树，断言稳定排序。

### 12.2 前端

- `tokenAt` / click 映射（含代理对、tab、CRLF）。
- 导航栈 push/back/forward 去重与上限。
- `DefinitionPicker` 键盘行为、无结果态。
- 依赖树面板展开/收起、截断态与跳转。
- i18n completeness（现有测试会校验 16 locale）。
- 组件测试：`CodeFileEditor` Cmd+Click 触发回调；`CodePreview` 点击行列换算。

### 12.3 端到端

- `agent-desktop` 驱动真实 `Grok Dev`：
  1. 打开测试项目 → 打开 `src/index.ts` → Cmd+Click 导入的 `helper` → 目标文件在 Files 面板打开且光标在定义行。
  2. 后退/前进回到原位置。
  3. Shift+F12 引用列表 → 点击跳转。
  4. 依赖树面板显示 imports/imported-by；展开子树可跳转。
  5. 关闭语义增强（或 PATH 中无服务器）重复步骤 1，确认索引兜底。
- 验收用例放 `tests/acceptance/2026-12-04-code-intel/`，验收后删除，不进入默认套件。

### 12.4 性能基准

- 生成 5k / 20k / 50k 文件的合成 TS 项目；记录冷/热索引时间、查询 p50/p95、RSS、库大小；写入 `docs/plans/2026-12-04-code-intel-bench.md`。
- CI 只跑小 fixture 的确定性测试；大基准手动/夜间执行，避免拖慢 PR。

## 13. 里程碑与 Sub-issues

| 编号 | 标题 | 范围 | 依赖 | 规模 |
|------|------|------|------|------|
| BOR-204 | 设计定稿与文档落地 | ADR、`docs/llm-wiki/code-intelligence.md`、settings-ia/testing 更新、fixture 规划 | 无 | S |
| BOR-205 | 索引内核与存储 | tree-sitter 依赖、SQLite schema、枚举/过滤/增量/取消/进度、状态命令 | BOR-204 | L |
| BOR-206 | TS/JS 语言包与查询 API | 符号/import 抽取、模块解析、定义/引用/大纲/依赖树命令 | BOR-205 | L |
| BOR-207 | Python / Rust / Go 语言包 | 三语言抽取与模块解析、依赖边、测试 | BOR-205 | L |
| BOR-208 | 编辑器跳转交互 | Cmd+Click/F12/hover、focusLine/Column、导航栈、候选选择器 | BOR-206 | M |
| BOR-209 | 只读预览跳转 | CodePreview 点击行列映射、focusColumn、链接样式 | BOR-208 | S |
| BOR-210 | 文件依赖树面板 | imports/imported-by、可展开子树、截断态；不含图形化视图 | BOR-206, BOR-207 | M |
| BOR-211 | 设置、状态与 i18n | 代码智能设置卡（语义增强默认开启）、索引状态/重建、自动清理说明、16 locale、settingsCatalog | BOR-205 | M |
| BOR-212 | LSP 语义增强（默认开启） | lsp.json 合并、进程管理、JSON-RPC、CM LSP 接入、合并策略、无服务器降级 | BOR-206, BOR-208 | L |
| BOR-213 | E2E 与性能验收 | agent-desktop 用例、基准、CI 守护 | BOR-208, BOR-209, BOR-210 | M |

交付顺序：
- M1 = BOR-204 → BOR-205 → BOR-206 → BOR-208 → BOR-209（TS/JS 端到端可用，纯索引即可跳转）。
- M2 = BOR-207 + BOR-210 + BOR-211 + BOR-212（多语言、依赖树面板、设置面、默认开启的语义增强）。
- M3 = BOR-213（E2E 与性能验收）。

## 14. 风险与开放问题

| 风险 | 影响 | 缓解 |
|------|------|------|
| tree-sitter grammar ABI 与 runtime 不匹配 | 构建失败/崩溃 | 锁定 Cargo.lock；CI 覆盖 mac/win/linux；启动时自检 parser |
| 启发式解析产生错误跳转 | 用户不信任 | 结果标 `index` + 置信度；多候选选择器；LSP 可覆盖 |
| 大仓库索引拖慢启动 | 体验下降 | 后台构建、进度、取消、TTL、上限；不在启动时强制全量 |
| SQLite 库膨胀 | 磁盘占用 | 只存符号/import；90 天过期回收 + 1 GiB 总量上限自动清理；重建时 VACUUM |
| 项目 `.grok/lsp.json` 执行任意命令 | 安全 | trusted 限制、命令与来源在设置页可见、无 shell、env 白名单、每项目进程上限 |
| 默认开启语义增强导致进程过多 | 资源占用 | 按需启动、每项目最多 4 个、只查 PATH 已存在命令、切项目即回收 |
| 预览点击映射在复杂高亮/代理对下偏移 | 跳错列 | 用 `caretRangeFromPoint` + 文本偏移，不依赖 HTML 结构；单测覆盖 |
| AppWorkbench 冻结 | 违反仓库规则 | 新状态全部在 `src/hooks`、`src/lib`、`src/components` 域模块 |

开放问题（需拍板）：

1. 首期是否把 Python/Rust/Go 一并发布，还是 TS/JS 先行、其余语言紧随？（当前计划 BOR-207 与 BOR-206 并行）

## 15. 交付定义（Definition of Done）

- TS/JS 项目在无任何外部安装时，编辑器和预览的 Cmd/Ctrl+Click 均能跳转到定义；多候选可选择。
- 文档大纲、引用列表、文件依赖树（列表 + 可展开子树）可用；所有跳转进入导航历史。
- 语义增强默认开启；存在服务器配置时 LSP 结果优先，缺失/失败时索引层兜底且标注来源。
- 设置页可查看索引状态并重建；索引库由宿主自动回收；16 locale 完整；无硬编码文案。
- Rust 单测 + 前端单测 + 集成测试通过；`cargo fmt/clippy/test` 与 `pnpm test` 通过。
- 桌面 E2E 覆盖主路径与降级路径；性能基准达到 §7.4 目标或在文档中记录偏差与后续优化。
- `docs/llm-wiki/code-intelligence.md` 与 ADR 落地，说明数据边界、LSP 安全策略与索引自动清理策略。
