//! Host land queue (BOR-247, ADR 0010). Landing is the one hard mutual
//! exclusion, and the host orders it instead of the agents: a `task_land`
//! that would wait gets `land_queued` (position, the task ahead) at once and
//! the session keeps working. When a land finishes, every queued session is
//! told the new base commit; the first in line is told it is its turn.
//!
//! First come, first served: while sessions wait, only the head may land.
//! Entries live in memory with their session process: a dead session is
//! dropped, and a head that does not land within [`TURN_TTL`] of being told
//! loses its turn, so nobody waits forever.

use std::collections::{HashMap, VecDeque};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::json;

use super::notice_i18n::NoticeKey;
use super::notify::{push_notice_in, NoticeLine};
use super::store::{self, TaskStore};
use super::types::*;
use super::ProjectTasks;

/// How long the head may take, after it was told its turn, to land.
pub const TURN_TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct QueueEntry {
    pub session_id: String,
    pub task_id: String,
    pub key: String,
    /// When this entry, as the head, was told it may land.
    pub turn_since: Option<Instant>,
}

impl QueueEntry {
    pub fn new(session_id: &str, task_id: &str, key: &str) -> Self {
        Self {
            session_id: session_id.to_string(),
            task_id: task_id.to_string(),
            key: key.to_string(),
            turn_since: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Admission {
    /// Land now; the caller is the active land until [`LandQueue::finish`].
    Go,
    /// Wait. `fresh` when this call put the task in line.
    Queued {
        position: usize,
        behind: String,
        fresh: bool,
    },
    /// This task's land is already running.
    Running,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DropReason {
    /// The session process is gone.
    Dead,
    /// The head did not land within [`TURN_TTL`] of being told.
    Expired,
}

impl DropReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::Dead => "dead",
            Self::Expired => "expired",
        }
    }
}

/// What a queued session is told.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Tell {
    /// A land moved the base; `position` 1 means it is now this entry's turn.
    Landed { entry: QueueEntry, position: usize },
    /// The line moved without a land (failed land, dropped head): your turn.
    Turn(QueueEntry),
}

/// One project's queue.
#[derive(Debug, Default)]
pub(super) struct LandQueue {
    active: Option<QueueEntry>,
    waiting: VecDeque<QueueEntry>,
}

impl LandQueue {
    /// Drops waiting entries whose session is gone, and a head that was told
    /// its turn more than [`TURN_TTL`] ago while nothing was landing.
    pub fn prune(
        &mut self,
        now: Instant,
        live: &dyn Fn(&str) -> bool,
    ) -> Vec<(QueueEntry, DropReason)> {
        let mut dropped = Vec::new();
        self.waiting.retain(|e| {
            let alive = live(&e.session_id);
            if !alive {
                dropped.push((e.clone(), DropReason::Dead));
            }
            alive
        });
        while self.active.is_none() {
            let expired = self.waiting.front().is_some_and(|head| {
                head.turn_since
                    .is_some_and(|since| now.duration_since(since) >= TURN_TTL)
            });
            if !expired {
                break;
            }
            if let Some(head) = self.waiting.pop_front() {
                dropped.push((head, DropReason::Expired));
            }
        }
        dropped
    }

    /// Lets `me` land now or puts it in line (keeping an earlier place).
    pub fn admit(&mut self, me: QueueEntry) -> Admission {
        if let Some(active) = &self.active {
            if active.task_id == me.task_id {
                return Admission::Running;
            }
        } else if self
            .waiting
            .front()
            .is_none_or(|head| head.task_id == me.task_id)
        {
            self.waiting.pop_front();
            self.active = Some(me);
            return Admission::Go;
        }
        let fresh = !self.waiting.iter().any(|e| e.task_id == me.task_id);
        if fresh {
            self.waiting.push_back(me.clone());
        }
        let index = self
            .waiting
            .iter()
            .position(|e| e.task_id == me.task_id)
            .unwrap_or(0);
        let behind = if index == 0 {
            self.active.as_ref().map(|a| a.key.clone())
        } else {
            self.waiting.get(index - 1).map(|e| e.key.clone())
        }
        .unwrap_or_default();
        Admission::Queued {
            position: index + 1,
            behind,
            fresh,
        }
    }

    /// The active land ended. `landed`: it moved the base. Returns who to
    /// tell; the head is marked as told at `now`.
    pub fn finish(&mut self, task_id: &str, landed: bool, now: Instant) -> Vec<Tell> {
        if self.active.as_ref().is_some_and(|a| a.task_id == task_id) {
            self.active = None;
        }
        if landed {
            if let Some(head) = self.waiting.front_mut() {
                head.turn_since = Some(now);
            }
            return self
                .waiting
                .iter()
                .enumerate()
                .map(|(i, e)| Tell::Landed {
                    entry: e.clone(),
                    position: i + 1,
                })
                .collect();
        }
        self.tell_new_head(now).into_iter().collect()
    }

    /// With nothing landing, a head that was never told its turn is told now.
    pub fn tell_new_head(&mut self, now: Instant) -> Option<Tell> {
        if self.active.is_some() {
            return None;
        }
        let head = self.waiting.front_mut()?;
        if head.turn_since.is_some() {
            return None;
        }
        head.turn_since = Some(now);
        Some(Tell::Turn(head.clone()))
    }

    #[cfg(test)]
    pub fn active_key(&self) -> Option<&str> {
        self.active.as_ref().map(|a| a.key.as_str())
    }

    pub fn is_empty(&self) -> bool {
        self.active.is_none() && self.waiting.is_empty()
    }
}

static QUEUES: LazyLock<Mutex<HashMap<String, LandQueue>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn queues() -> MutexGuard<'static, HashMap<String, LandQueue>> {
    QUEUES.lock().unwrap_or_else(|e| e.into_inner())
}

/// What a finished land moved the base to.
pub(super) struct LandedBase<'a> {
    pub task_id: &'a str,
    pub key: &'a str,
    pub commit: &'a str,
    pub base: &'a str,
}

fn short(sha: &str) -> &str {
    sha.get(..8).unwrap_or(sha)
}

impl TaskStore {
    /// Records queue changes in the change record and queues the notices.
    pub(super) fn record_land_queue(
        &mut self,
        queued: Option<(&QueueEntry, usize, &str)>,
        dropped: &[(QueueEntry, DropReason)],
        tells: &[Tell],
        landed: Option<&LandedBase<'_>>,
    ) -> Result<(), TaskError> {
        if queued.is_none() && dropped.is_empty() && tells.is_empty() {
            return Ok(());
        }
        let now = store::now();
        let tx = self.write_tx()?;
        if let Some((entry, position, behind)) = queued {
            let actor = store::actor_json(&Actor::Session {
                session_id: entry.session_id.clone(),
            })?;
            let payload = json!({ "task": entry.key, "position": position, "behind": behind });
            store::append_ledger(
                &tx,
                Some(&entry.task_id),
                "land_queued",
                &actor,
                &payload.to_string(),
                &now,
            )?;
        }
        for (entry, reason) in dropped {
            let payload = json!({
                "task": entry.key,
                "sessionId": entry.session_id,
                "reason": reason.as_str(),
            });
            store::append_ledger(
                &tx,
                Some(&entry.task_id),
                "land_dequeued",
                &store::actor_json(&Actor::User)?,
                &payload.to_string(),
                &now,
            )?;
        }
        for tell in tells {
            let (entry, line, dedup) = match (tell, landed) {
                (Tell::Landed { entry, position }, Some(base)) => {
                    let args = [
                        ("landed", base.key),
                        ("commit", short(base.commit)),
                        ("base", base.base),
                        ("key", entry.key.as_str()),
                    ];
                    let line = if *position == 1 {
                        NoticeLine::new(NoticeKey::LandQueueTurn, &args)
                    } else {
                        let position = position.to_string();
                        let mut args = args.to_vec();
                        args.push(("position", position.as_str()));
                        NoticeLine::new(NoticeKey::LandQueueWait, &args)
                    };
                    let dedup = format!("landq:{}:{}", base.task_id, base.commit);
                    (entry, line, dedup)
                }
                (Tell::Landed { entry, .. }, None) | (Tell::Turn(entry), _) => {
                    let line =
                        NoticeLine::new(NoticeKey::LandQueueNext, &[("key", entry.key.as_str())]);
                    (entry, line, format!("landq-turn:{}:{now}", entry.task_id))
                }
            };
            push_notice_in(&tx, &entry.session_id, Some(&entry.task_id), &line, &dedup)?;
        }
        tx.commit()?;
        Ok(())
    }
}

impl ProjectTasks {
    /// Drops dead sessions and a lapsed head from this project's queue and
    /// tells a new head its turn (the notice loop calls this every tick).
    pub fn sweep_land_queue(&self) -> Result<(), TaskError> {
        let live = &self.live;
        let (dropped, tell) = {
            let mut all = queues();
            let Some(queue) = all.get_mut(&self.key) else {
                return Ok(());
            };
            let dropped = queue.prune(Instant::now(), &|s: &str| live(s));
            let tell = queue.tell_new_head(Instant::now());
            if queue.is_empty() {
                all.remove(&self.key);
            }
            (dropped, tell)
        };
        let tells: Vec<Tell> = tell.into_iter().collect();
        self.lock()?.record_land_queue(None, &dropped, &tells, None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(task: &str) -> QueueEntry {
        QueueEntry::new(&format!("s-{task}"), task, &format!("T-{task}"))
    }

    fn all_live(_: &str) -> bool {
        true
    }

    #[test]
    fn the_first_lands_and_later_callers_queue_in_order_behind_it() {
        let mut q = LandQueue::default();
        assert_eq!(q.admit(e("1")), Admission::Go);
        assert_eq!(
            q.admit(e("2")),
            Admission::Queued {
                position: 1,
                behind: "T-1".into(),
                fresh: true
            }
        );
        assert_eq!(
            q.admit(e("3")),
            Admission::Queued {
                position: 2,
                behind: "T-2".into(),
                fresh: true
            }
        );
        assert_eq!(q.admit(e("1")), Admission::Running);
        assert_eq!(
            q.admit(e("3")),
            Admission::Queued {
                position: 2,
                behind: "T-2".into(),
                fresh: false
            },
            "asking again keeps the place"
        );
    }

    #[test]
    fn a_land_tells_everyone_in_line_and_only_the_head_may_go_next() {
        let mut q = LandQueue::default();
        q.admit(e("1"));
        q.admit(e("2"));
        q.admit(e("3"));
        let now = Instant::now();

        let tells = q.finish("1", true, now);

        assert_eq!(
            tells
                .iter()
                .map(|t| match t {
                    Tell::Landed { entry, position } => (entry.key.as_str(), *position),
                    Tell::Turn(_) => ("turn", 0),
                })
                .collect::<Vec<_>>(),
            [("T-2", 1), ("T-3", 2)]
        );
        assert!(matches!(
            q.admit(e("3")),
            Admission::Queued { position: 2, .. }
        ));
        assert_eq!(q.admit(e("2")), Admission::Go);
    }

    #[test]
    fn a_failed_land_hands_the_turn_to_the_head_without_a_base_change() {
        let mut q = LandQueue::default();
        q.admit(e("1"));
        q.admit(e("2"));

        let tells = q.finish("1", false, Instant::now());

        assert!(matches!(&tells[..], [Tell::Turn(entry)] if entry.key == "T-2"));
        assert_eq!(q.tell_new_head(Instant::now()), None, "told once");
    }

    #[test]
    fn dead_sessions_and_a_lapsed_head_leave_the_line() {
        let mut q = LandQueue::default();
        q.admit(e("1"));
        q.admit(e("2"));
        q.admit(e("3"));
        q.admit(e("4"));
        let start = Instant::now();
        q.finish("1", true, start);

        let dropped = q.prune(start, &|s: &str| s != "s-3");
        assert_eq!(dropped, [(e("3"), DropReason::Dead)]);
        assert!(q.prune(start + TURN_TTL / 2, &all_live).is_empty());

        let later = start + TURN_TTL;
        let dropped = q.prune(later, &all_live);
        assert_eq!(dropped.len(), 1);
        assert_eq!(dropped[0].0.key, "T-2");
        assert_eq!(dropped[0].1, DropReason::Expired);
        assert!(matches!(q.tell_new_head(later), Some(Tell::Turn(entry)) if entry.key == "T-4"));
        assert_eq!(q.admit(e("4")), Admission::Go);
        assert!(!q.is_empty());
        q.finish("4", true, later);
        assert!(q.is_empty());
    }

    #[test]
    fn a_running_land_is_never_expired() {
        let mut q = LandQueue::default();
        q.admit(e("1"));
        q.admit(e("2"));
        let start = Instant::now();
        q.finish("1", true, start);
        q.admit(e("2"));
        q.admit(e("3"));
        assert!(q.prune(start + TURN_TTL * 2, &all_live).is_empty());
    }
}
