# 流式输出停顿修复计划（2026-12-02）

基线：`perf/chat-fold-motion`（`9ee09b9c`）。前置审查见
[`docs/research/2026-11-22-v0.2.59-stream-output-latency.md`](../research/2026-11-22-v0.2.59-stream-output-latency.md)。

## 目标

消除“模型仍在输出、界面长时间不动，恢复后整片出现”的两条可复现/可解释路径：

1. 前端 Markdown 绘制使用 trailing debounce，高频输入时尾沿计时器被反复重置，
   可见刷新没有上界。
2. Host 在唯一的 ACP 事件泵里同步重写整份 `messages.json`，磁盘延迟直接变成
   事件泵延迟，队列填满后反压 CLI stdout。

不把“观测到的 TPS / 文件长度”作为参数：两者随任务与历史长度变化，没有稳定语义。

## 已确认的取舍

- 接收侧不按码率节流。ACP 队列保持“有界、无损、满了等待”的语义；抖动来自下游
  阻塞，不来自合并窗口。
- `MarkdownStablePrefix` 的 memo 已能命中已完成块。本轮不再引入第二套增量解析器，
  改为把“原始文本 → soft-close → 数学规范化”从每次 soft-buffer tick 移到绘制提交
  时执行，已完成块的解析次数从每 tick 一次降为每次提交一次。
- 跟随底部滚动已经由 `ResizeObserver + rAF + 单一 media 定时器` 合并，本轮不改其
  结构；只让 Markdown 提交走同一帧调度器，避免同一帧里重复布局。
- 持久化采用“每会话最新快照 + 单写者”而不是按字节排队的通用队列：流式快照本身
  累积、后写覆盖先写，排队多份同会话快照没有价值。写者内存上界 = 会话数 × 最新
  快照，单条超大快照按 WHATWG `desiredSize` 变负的语义照常入队。

## 步骤

### 1. 前端帧调度基础设施

新增 `src/lib/frameBatch.ts`：模块级单个 `requestAnimationFrame`，回调去重；
`document.hidden` 时不排帧，恢复可见时按最新状态补一帧。

新增 `src/lib/streamPaintThrottle.ts`：固定窗口 trailing throttle，带 leading 边沿。
窗口到期提交最新文本，输入持续到达时每窗口至少提交一次；`flush()` 用于 turn 结束。

### 2. MarkdownChat 绘制提交

- `softDisplayed` 只负责文本累积；提交节奏改由 throttle 决定。
- throttle 在计时器回调内提交状态（React 18 自动批处理，窗口本身已远低于帧频），
  不再让每次 `source` 变化重建计时器。
- `softCloseMarkdown` / `normalizeMarkdownMath` 移入以提交文本为键的 `useMemo`。
- 非 streaming 时同步提交，保持现有“结束时不闪尾”的行为。

### 3. transcript store 通知

`sessionTranscriptStore` 的非结构性内容通知保留原有 64–110ms 窗口，但尾沿通知改到
下一绘制帧执行（`frameBatch`）；结构性变化仍同步通知。保留 leading 通知，避免首块延迟。

### 4. Host 流式 journal 落盘

新增 `src-tauri/src/journal_lane.rs`：

- 每会话仅保留最新待写快照（`append_message` 以 `created_at` 拒绝回退写）。
- 独立写线程串行执行 `append_message + update_session_meta`；事件泵只入队。
- 入队永不阻塞；`durable` 快照（turn end / stop / disconnect）入队后等待该序列
  完成，上限 5s，超时记录警告并交由下一次强制刷新重试。
- 预算按可用并行度分档（≤8 核 4 MiB / ≤12 核 8 MiB / 其余 16 MiB），仅用于观测
  与告警；单会话最新快照始终保留。

`commit_stream_journal_flush` 改为入队；`prepare_stream_journal_flush` 在 `force`
时给快照打 `durable` 标记。turn-boundary 仍同步写，保证边界顺序与 IPC 语义不变。

写者持每会话写锁执行落盘；`discard_session`（rewind 截断、删除会话）先取同一把锁，
等正在写的快照结束再清理排队快照，避免旧快照在截断后把被删的行写回来。会话索引
更新使用 `update_session_meta_if_newer`，迟到的元数据不会覆盖更新的行。

## 验收

- 新增 `frameBatch` / `streamPaintThrottle` 单测：高频 push 时提交次数有界、尾沿
  不丢、flush 立即提交、隐藏窗口不排帧。
- 新增 MarkdownChat 回归用例：持续高频追加时，任意 2×窗口内必须出现新文本。
- `sessionTranscriptStore` 用例：高频内容更新每帧最多通知一次，结构性变更立即通知。
- Host 单测：同会话连续入队合并为最后一次快照；`durable` 等待可观测完成；写者
  停止后不再接受新任务。
- `pnpm typecheck`、`pnpm test:unit`、`cargo test --lib`（相关模块）。

## 验证记录

- `pnpm typecheck`：通过。
- `pnpm test:unit`：764 个文件、8740 条用例通过。
- `pnpm eslint`（改动文件）：无告警。
- `cargo test --lib`：2499 通过、1 失败；失败项
  `remote_im::protocol_start_tests::tests::wecom_webhook_without_callback_token_fails_closed`
  与本改动无关——本机 `node` 进程占用固定端口 `19877`，单测单独运行同样失败。
- `cargo test --lib journal_lane`：3 条通过（同会话快照合并、丢弃指定会话、durable 落盘可见）。
- 未做真实模型流的桌面端实测：需要登录态与一次完整 turn。组件回归用例
  `MarkdownChat > keeps painting while input keeps arriving faster than the parse window`
  在旧实现上失败、新实现通过，覆盖本次修复的绘制饿死路径。

## 非目标

- 不切换到 Tauri Channel（需要 sequence / 重连 / resync 设计，单独评估）。
- 不引入 `startTransition` 包裹外部 store。
- 不改 ACP 队列容量与 `BufReader` 大小（两者不是本次停顿的成因）。
