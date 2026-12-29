//! 流式 journal 落盘通道（off-pump）。
//!
//! 背景：ACP 事件泵是唯一消费者，逐个 `await` handler。此前 Stream handler 在
//! 泵内同步读改写整份 `messages.json`，磁盘/文件锁延迟直接变成事件泵延迟；队列
//! 填满后反压 CLI stdout，表现为“输出停顿、恢复后整片出现”。
//!
//! 设计（对齐 WHATWG Streams 的串行 sink 语义）：
//! - 每个会话只保留**最新**待写快照。流式快照本身累积，旧快照被新快照覆盖即可；
//!   `store::append_message` 还会用 `created_at` 拒绝回退写。
//! - 单个写线程串行执行 `append_message + update_session_meta_if_newer`，与
//!   `PROCESS_STORE_LOCK` 的进程级串行语义一致。
//! - 入队永不阻塞事件泵。turn end / stop 等 durable 快照入队后等待该序号完成，
//!   超时记录警告并交由下一次强制刷新重试。
//! - `queued_bytes` 仅用于观测：单会话最新快照即使超过预算也照常保留（超预算的
//!   单个 chunk 不能丢），与 `desiredSize` 变负的语义一致。

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use crate::store::{self, ChatMessageStored};

/// durable 快照等待落盘的上限；超时后本次调用放弃等待（后续强制刷新重试）。
const DURABLE_WAIT_TIMEOUT: Duration = Duration::from_secs(5);

/// 写者排队字节预算：按可用并行度分档，只用于过载告警。
pub(crate) fn lane_budget_bytes() -> usize {
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(8);
    if cores <= 8 {
        4 * 1024 * 1024
    } else if cores <= 12 {
        8 * 1024 * 1024
    } else {
        16 * 1024 * 1024
    }
}

pub(crate) struct JournalSnapshot {
    pub session_id: String,
    pub message: ChatMessageStored,
    /// `Some` 时同时刷新 sessions_index 行；高频流式 flush 只在元数据到期时附带，
    /// 避免每 500ms 重写整份会话索引（跨会话共用同一把索引锁）。
    pub meta: Option<store::SessionMeta>,
}

impl JournalSnapshot {
    fn bytes(&self) -> usize {
        let thought = self.message.thought.as_ref().map_or(0, String::len);
        self.message.content.len() + thought + 512
    }
}

struct Queued {
    seq: u64,
    snapshot: JournalSnapshot,
    bytes: usize,
    /// 写失败后的重试次数。
    attempts: u8,
}

/// 单份快照写入失败后的重试上限与间隔。
const WRITE_RETRY_ATTEMPTS: u8 = 3;
const WRITE_RETRY_DELAY: Duration = Duration::from_millis(250);

struct LaneState {
    queue: Vec<Queued>,
    next_seq: u64,
    completed_seq: u64,
    /// 被 `discard_session` 取消的序号；等待方据此提前返回，而不是把
    /// “已取消”误当成“已落盘”。
    cancelled_seqs: std::collections::HashSet<u64>,
    queued_bytes: usize,
    budget_bytes: usize,
    over_budget_logged: bool,
    stopping: bool,
    last_error: Option<String>,
    /// 已出队、尚未完成写入的快照。`discard_session` 需要等它结束，
    /// 否则截断/删除返回后仍可能被这一份旧快照覆盖。
    in_flight: Option<(u64, String)>,
}

pub(crate) struct JournalLane {
    state: Mutex<LaneState>,
    wake: Condvar,
    thread_ready: AtomicBool,
    /// 每会话写锁：`discard_session` 先等正在写的快照落盘，再截断/删除，
    /// 避免排队中的旧快照在 rewind 之后把被删的行写回来。
    session_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

/// 多个独立写者（按会话分片）。不同会话的 journal 是不同文件，串行写会让
/// 一条长回答的整文件重写挡住其它会话的 turn-end durable flush。
pub(crate) struct JournalPool {
    shards: Vec<Arc<JournalLane>>,
}

impl JournalPool {
    fn start() -> Arc<Self> {
        let cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4);
        let shards_n = cores.clamp(1, 4);
        let per_shard_budget = (lane_budget_bytes() / shards_n).max(1024 * 1024);
        let shards = (0..shards_n)
            .map(|_| JournalLane::start(per_shard_budget))
            .collect();
        Arc::new(Self { shards })
    }

    fn shard_for(&self, session_id: &str) -> &Arc<JournalLane> {
        if self.shards.len() == 1 {
            return &self.shards[0];
        }
        let mut hasher = DefaultHasher::new();
        session_id.hash(&mut hasher);
        &self.shards[(hasher.finish() as usize) % self.shards.len()]
    }

    pub(crate) fn enqueue(&self, snapshot: JournalSnapshot, durable: bool) {
        let lane = self.shard_for(&snapshot.session_id);
        lane.enqueue(snapshot, durable);
    }

    pub(crate) fn discard_session(&self, session_id: &str) {
        self.shard_for(session_id).discard_session(session_id);
    }
}

static GLOBAL_LANE: OnceLock<Arc<JournalPool>> = OnceLock::new();

/// 进程级写者池（按 session 分片，同一会话保持严格串行）。
pub(crate) fn global() -> Arc<JournalPool> {
    GLOBAL_LANE.get_or_init(JournalPool::start).clone()
}

/// 在异步运行时里执行原本同步的阻塞落盘，避免占住 tokio worker。
/// 非 multi-thread runtime / 同步测试环境直接执行。
pub(crate) fn run_blocking<F, R>(f: F) -> R
where
    F: FnOnce() -> R,
{
    match tokio::runtime::Handle::try_current() {
        Ok(handle)
            if matches!(
                handle.runtime_flavor(),
                tokio::runtime::RuntimeFlavor::MultiThread
            ) =>
        {
            tokio::task::block_in_place(f)
        }
        _ => f(),
    }
}

impl JournalLane {
    fn start(budget_bytes: usize) -> Arc<Self> {
        let lane = Arc::new(Self {
            state: Mutex::new(LaneState {
                queue: Vec::new(),
                // 序号从 1 开始：`completed_seq` 初始 0 表示“没有已完成写入”。
                next_seq: 1,
                completed_seq: 0,
                cancelled_seqs: std::collections::HashSet::new(),
                queued_bytes: 0,
                budget_bytes,
                over_budget_logged: false,
                stopping: false,
                last_error: None,
                in_flight: None,
            }),
            wake: Condvar::new(),
            thread_ready: AtomicBool::new(false),
            session_locks: Mutex::new(HashMap::new()),
        });
        let weak = Arc::downgrade(&lane);
        match std::thread::Builder::new()
            .name("journal-lane".into())
            .spawn(move || run_writer(weak))
        {
            Ok(_) => lane.thread_ready.store(true, Ordering::SeqCst),
            Err(error) => {
                // 写线程起不来时退回同步写，语义与旧路径一致。
                tracing::error!("journal lane thread spawn failed: {error}");
            }
        }
        lane
    }

    /// 入队一份最新快照；`durable` 为真时等待该序列落盘完成。
    pub(crate) fn enqueue(&self, snapshot: JournalSnapshot, durable: bool) {
        if !self.thread_ready.load(Ordering::SeqCst) {
            let result = write_snapshot(&snapshot);
            report_write_result(&result);
            return;
        }
        let bytes = snapshot.bytes();
        let seq = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let seq = state.next_seq;
            state.next_seq = state.next_seq.wrapping_add(1);

            let existing = state
                .queue
                .iter()
                .position(|queued| queued.snapshot.session_id == snapshot.session_id);
            if let Some(index) = existing {
                let previous = std::mem::replace(
                    &mut state.queue[index],
                    Queued {
                        seq,
                        snapshot,
                        bytes,
                        attempts: 0,
                    },
                );
                state.queued_bytes = state
                    .queued_bytes
                    .saturating_sub(previous.bytes)
                    .saturating_add(bytes);
            } else {
                state.queue.push(Queued {
                    seq,
                    snapshot,
                    bytes,
                    attempts: 0,
                });
                state.queued_bytes = state.queued_bytes.saturating_add(bytes);
            }

            if state.queued_bytes > state.budget_bytes && !state.over_budget_logged {
                state.over_budget_logged = true;
                tracing::warn!(
                    queued_bytes = state.queued_bytes,
                    budget_bytes = state.budget_bytes,
                    "stream journal lane over budget; writes are coalescing per session"
                );
            } else if state.queued_bytes <= state.budget_bytes {
                state.over_budget_logged = false;
            }

            self.wake.notify_one();
            seq
        };

        if durable {
            self.wait_for(seq);
        }
    }

    fn session_guard(&self, session_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self
            .session_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            locks
                .entry(session_id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    /// 丢弃某会话尚未落盘的快照（rewind 截断 / 删除会话）。
    ///
    /// 先取会话写锁：正在写的快照必须落盘完成后才返回，返回后调用方的
    /// 截断/删除不会再被旧快照覆盖。排队中的旧快照直接移除，否则会在
    /// rewind 之后把被删的行写回来。写者已出队但还没拿到会话锁的那一份，
    /// 需要等它完成后再确认一次。
    pub(crate) fn discard_session(&self, session_id: &str) {
        let guard = self.session_guard(session_id);
        loop {
            {
                let _writing = guard
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let mut state = self
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let some_index = state
                    .queue
                    .iter()
                    .position(|queued| queued.snapshot.session_id == session_id);
                if let Some(index) = some_index {
                    let queued = state.queue.remove(index);
                    state.queued_bytes = state.queued_bytes.saturating_sub(queued.bytes);
                    // 这份快照不会再落盘；标记取消，让等待它的 durable 调用
                    // 立即返回并记录取消，而不是误报“已落盘”或空等超时。
                    state.cancelled_seqs.insert(queued.seq);
                }
                let in_flight = state
                    .in_flight
                    .as_ref()
                    .is_some_and(|(_, id)| id == session_id);
                drop(state);
                self.wake.notify_all();
                if !in_flight {
                    return;
                }
            }
            // 释放会话锁，让写者完成这一份；完成后再检查是否有新快照。
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            while state
                .in_flight
                .as_ref()
                .is_some_and(|(_, id)| id == session_id)
                && !state.stopping
            {
                state = self
                    .wake
                    .wait(state)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
        }
    }

    fn wait_for(&self, seq: u64) {
        let deadline = Instant::now() + DURABLE_WAIT_TIMEOUT;
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while state.completed_seq < seq {
            if state.cancelled_seqs.remove(&seq) {
                tracing::warn!(
                    seq,
                    "stream journal durable snapshot discarded before write"
                );
                return;
            }
            if state.stopping {
                return;
            }
            let now = Instant::now();
            if now >= deadline {
                tracing::warn!(
                    seq,
                    completed_seq = state.completed_seq,
                    "stream journal durable flush timed out; next force flush retries"
                );
                return;
            }
            let (next, timeout) = self
                .wake
                .wait_timeout(state, deadline.saturating_duration_since(now))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
            if timeout.timed_out() && state.completed_seq < seq {
                tracing::warn!(
                    seq,
                    completed_seq = state.completed_seq,
                    "stream journal durable flush timed out; next force flush retries"
                );
                return;
            }
        }
        if let Some(error) = state.last_error.take() {
            tracing::warn!("stream journal lane write failed: {error}");
        }
    }

    fn take_next(&self) -> Option<(u64, JournalSnapshot, u8)> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if state.stopping {
                return None;
            }
            if let Some(index) = state
                .queue
                .iter()
                .enumerate()
                .min_by_key(|(_, queued)| queued.seq)
                .map(|(index, _)| index)
            {
                let queued = state.queue.remove(index);
                state.queued_bytes = state.queued_bytes.saturating_sub(queued.bytes);
                if state.queued_bytes <= state.budget_bytes {
                    state.over_budget_logged = false;
                }
                state.in_flight = Some((queued.seq, queued.snapshot.session_id.clone()));
                return Some((queued.seq, queued.snapshot, queued.attempts));
            }
            state = self
                .wake
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    /// 结束一次写入尝试。`completed` 为假时只释放 in-flight，序号保持
    /// 未完成，由重试快照（更大的序号）完成后一并推进。
    fn finish(&self, seq: u64, completed: bool, result: Result<(), String>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if completed {
            state.completed_seq = state.completed_seq.max(seq);
            state.cancelled_seqs.remove(&seq);
        }
        if state
            .in_flight
            .as_ref()
            .is_some_and(|(in_flight_seq, _)| *in_flight_seq == seq)
        {
            state.in_flight = None;
        }
        if let Err(error) = result {
            state.last_error = Some(error);
        }
        drop(state);
        self.wake.notify_all();
    }

    /// 写失败后重新入队（仅当该会话没有更新快照时）。返回新序号。
    fn requeue(&self, snapshot: JournalSnapshot, attempts: u8) -> u64 {
        let bytes = snapshot.bytes();
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state
            .queue
            .iter()
            .any(|queued| queued.snapshot.session_id == snapshot.session_id)
        {
            // 已有更新的快照排队：重试旧内容会回退，直接放弃。
            return state.next_seq;
        }
        let seq = state.next_seq;
        state.next_seq = state.next_seq.wrapping_add(1);
        state.queue.push(Queued {
            seq,
            snapshot,
            bytes,
            attempts,
        });
        state.queued_bytes = state.queued_bytes.saturating_add(bytes);
        drop(state);
        self.wake.notify_one();
        seq
    }

    #[cfg(test)]
    fn pending_len(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .queue
            .len()
    }

    #[cfg(test)]
    fn stop_writer_for_test(&self) {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .stopping = true;
        self.wake.notify_all();
    }

    #[cfg(test)]
    fn queued_contents(&self) -> Vec<(String, String)> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .queue
            .iter()
            .map(|queued| {
                (
                    queued.snapshot.session_id.clone(),
                    queued.snapshot.message.content.clone(),
                )
            })
            .collect()
    }
}

fn run_writer(weak: Weak<JournalLane>) {
    loop {
        let Some(lane) = weak.upgrade() else {
            return;
        };
        let job = lane.take_next();
        let Some((seq, snapshot, attempts)) = job else {
            return;
        };
        // 与 `discard_session` 互斥：截断/删除返回后不会再有旧快照落盘。
        let session_guard = lane.session_guard(&snapshot.session_id);
        let result = {
            let _writing = session_guard
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            write_snapshot(&snapshot)
        };
        match result {
            Ok(()) => lane.finish(seq, true, Ok(())),
            Err(error) if attempts + 1 < WRITE_RETRY_ATTEMPTS => {
                // 重试保留最新快照：新序号由写者重新排队。原序号保持未完成，
                // 重试写入成功（更大的序号）会一并推进 durable 等待。
                tracing::warn!(
                    session = %snapshot.session_id,
                    attempts = attempts + 1,
                    "stream journal write failed, retrying: {error}"
                );
                std::thread::sleep(WRITE_RETRY_DELAY);
                lane.requeue(snapshot, attempts + 1);
                lane.finish(seq, false, Ok(()));
            }
            Err(error) => lane.finish(seq, true, Err(error)),
        }
    }
}

fn write_snapshot(snapshot: &JournalSnapshot) -> Result<(), String> {
    store::append_message(&snapshot.session_id, snapshot.message.clone())?;
    if let Some(meta) = snapshot.meta.as_ref() {
        store::update_session_meta_if_newer(meta)?;
    }
    Ok(())
}

fn report_write_result(result: &Result<(), String>) {
    if let Err(error) = result {
        tracing::error!("stream journal sync fallback write failed: {error}");
    }
}

#[cfg(test)]
impl JournalLane {
    /// 测试用独立通道：避免与其他用例共享全局写者。
    pub(crate) fn isolated() -> Arc<Self> {
        Self::start(1024 * 1024)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session_meta(id: &str) -> store::SessionMeta {
        let now = chrono::Utc::now();
        store::SessionMeta {
            id: id.into(),
            project_id: None,
            title: id.into(),
            agent_session_id: None,
            created_at: now,
            updated_at: now,
            model_id: None,
            archived: false,
            archived_at: None,
            pinned: false,
            effort: None,
            permission_policy: None,
            json_schema: None,
            scheduled: false,
            worktree_path: None,
            worktree_branch: None,
            is_worktree_session: false,
            plugin_dirs: Vec::new(),
            extra_rules: None,
            max_agent_turns: None,
            system_prompt_override: None,
            fork_agent_session: false,
            fork_rewind_prompt_index: None,
            no_ask_user: None,
            workspace_id: None,
            workspace_root_snapshot: None,
            workspace_capability: None,
            provider_id: None,
            source: None,
            remote_im: None,
        }
    }

    fn snapshot(session: &str, content: &str) -> JournalSnapshot {
        JournalSnapshot {
            session_id: session.into(),
            message: ChatMessageStored {
                id: "m1".into(),
                role: "assistant".into(),
                content: content.into(),
                thought: None,
                created_at: chrono::Utc::now(),
                is_error: false,
                attachments: None,
                marker: None,
            },
            meta: Some(session_meta(session)),
        }
    }

    #[test]
    fn coalesces_latest_snapshot_per_session() {
        let lane = JournalLane::isolated();
        lane.stop_writer_for_test();
        lane.enqueue(snapshot("a", "one"), false);
        lane.enqueue(snapshot("a", "two"), false);
        lane.enqueue(snapshot("b", "other"), false);

        assert_eq!(lane.pending_len(), 2);
        let mut contents = lane.queued_contents();
        contents.sort();
        assert_eq!(
            contents,
            vec![
                ("a".to_string(), "two".to_string()),
                ("b".to_string(), "other".to_string()),
            ]
        );
    }

    #[test]
    fn discard_drops_only_the_targeted_session() {
        let lane = JournalLane::isolated();
        lane.stop_writer_for_test();
        lane.enqueue(snapshot("a", "one"), false);
        lane.enqueue(snapshot("b", "other"), false);

        lane.discard_session("a");
        assert_eq!(
            lane.queued_contents(),
            vec![("b".to_string(), "other".to_string())]
        );
    }

    #[test]
    fn durable_enqueue_waits_until_the_journal_is_on_disk() {
        let _home = crate::test_support::TestAppHome::new("journal-lane-durable");
        let lane = JournalLane::isolated();

        let started = Instant::now();
        lane.enqueue(snapshot("durable-session", "final text"), true);
        assert!(started.elapsed() < DURABLE_WAIT_TIMEOUT);

        let rows = store::load_messages("durable-session");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].content, "final text");
    }
}
