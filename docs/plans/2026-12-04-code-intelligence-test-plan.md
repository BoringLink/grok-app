# 代码智能测试计划

测试按 [测试结构与生命周期](../llm-wiki/testing.md) 分为长期产品回归与一次性任务验收。产品回归进入默认测试或长期 E2E 流程；验收用例放在 `tests/acceptance/2026-12-04-code-intel/`，通过后销毁。性能预算以[设计 §7.4](./2026-12-04-code-intelligence-design.md)为准。

## 产品回归

| 范围 | 覆盖与位置 | 命令 | 通过标准 |
|---|---|---|---|
| Rust 单元 | `src-tauri/src/code_intel/**` 内 `#[cfg(test)]`；fixture 位于 `src-tauri/tests/fixtures/code-intel/{ts,python,rust,go}/`。验证 schema 创建与版本不匹配重建、单文件增量更新、路径越界与 symlink 逃逸拒绝、无效项目根/90 天过期/总量上限回收及回收失败不阻断查询。 | `cd src-tauri && cargo test` | 所有代码智能单测通过；非法路径不返回项目外文件；只重解析变更文件；自动回收符合边界且失败时查询可用。 |
| 前端单元 | `src/lib/codeIntel/**/*.test.ts`、`src/components/CodeFileEditor.test.tsx`、`src/components/code-intel/WorkspaceSymbolsPicker.test.tsx`。验证 TS 定义与引用、UTF-16 列、编辑器 Cmd/Ctrl+Click 与快捷键、项目符号搜索及只读预览纯渲染。 | `pnpm exec vitest run --project unit src/lib/codeIntel src/components/CodeFileEditor.test.tsx src/components/code-intel/WorkspaceSymbolsPicker.test.tsx src/components/CodePreview.test.tsx` | 查询结果位置稳定；定义跳转调用正确；项目符号搜索可筛选与跳转；只读预览不触发代码智能请求。 |
| 依赖查询单元 | `src-tauri/src/code_intel/**` 内依赖树查询测试。验证 imports/imported-by、方向、1–3 层 BFS、unresolved 边及节点/边上限。 | `cd src-tauri && cargo test` | 深度和方向正确；超限时设置 `truncated` 且结果不超过 200 个节点、400 条边。 |
| 静态守卫 | `src/**/*.guard.test.ts(x)`。守护 App shell / AppWorkbench 不承载代码智能状态、可见设置使用 i18n 且通过 `settingsCatalog` 登记、文本容量限制不被放宽。 | `pnpm exec vitest run --project unit src/lib/codeIntel` | 守卫断言稳定源码结构；任一约束被破坏时测试失败。 |
| 设置与 i18n 单元 | `src/lib/settingsCatalog.test.ts` 与 `src/i18n/` 现有完整性测试。验证默认开关、搜索登记、深链定位以及 16 个 locale 的代码智能文案。 | `pnpm exec vitest run --project unit src/lib/settingsCatalog.test.ts src/i18n` | 设置可搜可跳转；全部 locale 键与 `en` 对齐；默认值与设计一致。 |
| 宿主集成 | `src-tauri/src/code_intel/tests.rs` 使用临时项目执行建索引、定义/引用/工作区符号/依赖查询、增量刷新与路径边界验证。 | `cd src-tauri && cargo test --lib code_intel::` | 真实 SQLite 与临时项目路径上的查询通过；结果稳定排序，路径越界被拒绝。 |
| 前端集成 | `tests/integration/codeIntel.test.ts`。验证 API、索引进度、定义/引用/依赖结果与跨文件打开的模块协作。 | `pnpm test:integration` | 所有跨模块集成用例通过；进度和位置数据正确传递。 |
| LSP 降级集成 | `tests/integration/codeIntel.test.ts`。覆盖无服务器、启动失败、超时、空结果，以及项目切换/关闭文件的进程回收。 | `pnpm test:integration` | LSP 异常不阻断查询；结果回退并标记 `index` 来源；生命周期结束后进程被停止。 |
| 桌面端 E2E | [`tests/e2e/code-intelligence.md`](../../tests/e2e/code-intelligence.md) 保存 `agent-desktop` 流程。真实窗口验证编辑器跳转、项目符号搜索、导航返回、引用列表、依赖树展开、设置重建和关闭语义增强后的索引降级。 | `pnpm dev`；`agent-desktop list-apps`；`agent-desktop snapshot --app "grok-app" --skeleton -i --compact`；按 [desktop-e2e.md](../llm-wiki/desktop-e2e.md) 循环执行 `agent-desktop snapshot --root <ref> -i --compact`、`agent-desktop click <ref>`、`agent-desktop wait --element <ref> --predicate value --value <期望值>` | 真实 Files 面板打开正确目标文件与行列；键盘/鼠标交互可完成；禁用或无法启动语言服务器时索引能力仍可用。 |
| 性能基准 | `src-tauri/src/code_intel/bench.rs` 内的 `#[cfg(test)]` 忽略测试，合成 5k/10k/20k/50k 文件项目；手动或夜间运行，并记录至 `docs/plans/2026-12-04-code-intel-bench.md`。 | `cd src-tauri && cargo test --release code_intel_bench -- --ignored --nocapture`；可用 `CODE_INTEL_BENCH_FILES=10000` 覆盖默认 5000（支持 5000/10000/20000/50000）。 | 10k 文件冷索引 ≤ 30s；单文件增量 ≤ 500ms；定义/大纲热查询 p95 ≤ 100ms；引用查询 p95 ≤ 800ms；索引库（含 WAL/SHM）≤ 1.5 KiB × 索引文件数且不超过 500MB 软上限（2026-12-04 release 校准，见基准文档）。该 harness 不测 RSS；RSS ≤ 200MB 预算需另行测量并单独记录。记录硬件、数据集和偏差。 |

默认回归命令仍为 `pnpm test`（unit + integration）；Rust 测试通过上述 Cargo 命令独立运行。CI 只运行确定性小 fixture，不在每次 PR 中运行大规模性能基准。

## 任务验收

验收用例仅证明本次任务，不进入 `pnpm test`。目录：`tests/acceptance/2026-12-04-code-intel/`。

| 验收场景 | 命令 | 通过标准 |
|---|---|---|
| 索引与安全边界 | `pnpm test:acceptance` | 临时项目能建索引、增量更新并查询；越界路径被拒绝；无效根、过期库及超量库按规则自动回收；设置页仅提供重建操作。 |
| TypeScript 定义、引用与依赖树 | `pnpm test:acceptance` | 跨文件定义与引用位置正确；imports/imported-by 方向及层级符合预期；超限结果标记截断。 |
| 编辑器跳转与符号搜索 | `pnpm test:acceptance` | Cmd/Ctrl+Click、F12、项目符号搜索均打开目标文件并定位行列；导航历史能够返回和前进。 |
| 设置、语言与降级 | `pnpm test:acceptance` | 设置默认开启且可检索；16 个 locale 文案完整；无可用 LSP 时仍能通过语法索引完成基础查询。 |
| 真实桌面验收 | `pnpm dev`；`agent-desktop list-apps`；`agent-desktop snapshot --app "grok-app" --skeleton -i --compact`；后续按 `agent-desktop snapshot --root <ref> -i --compact`、`agent-desktop click <ref>`、`agent-desktop wait --element <ref> --predicate value --value <期望值>` 完成验证。 | Grok Dev 中完成编辑器跳转、引用和依赖查询，并验证关闭语义增强后的索引路径；记录操作流程与结果。 |

验收通过后运行 `pnpm test:acceptance:clean -- --apply` 删除过期验收目录，并确认本任务目录已销毁。长期需要守护的失败场景改写为产品回归用例，不在验收目录保留副本。
