//! Host-owned turn recovery. A scheduled task owns one prepared error boundary.

use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Emitter};

use crate::error::{AgentError, AgentErrorCode, ErrorRecovery};

use super::*;

pub(super) const TURN_RECOVERY_DELAYS: [Duration; 2] =
    [Duration::from_millis(750), Duration::from_millis(2_000)];

#[derive(Default)]
pub(crate) struct SessionRecovery {
    /// Monotonic fence bumped on every scheduled recovery, new send, or stop.
    pub(crate) epoch: u64,
    /// Number of automatic recovery attempts already scheduled in the current request chain.
    pub(crate) attempts_used: usize,
    /// Prepared error boundary held while a recovery task is in flight.
    pub(crate) pending: Option<Box<PendingTurnBoundaryPersist>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct TurnRecoveryPlan {
    pub attempt: usize,
    pub delay: Duration,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TurnRecoveryDecision {
    Surface,
    Recover(TurnRecoveryPlan),
}

enum AcpErrorAction {
    ActiveTurn(String),
    Surface {
        boundary: Option<Box<PendingTurnBoundaryPersist>>,
        pending_emits: Vec<StreamEmitPayload>,
    },
}

/// Only Host-classified transient errors are eligible, bounded by `TURN_RECOVERY_DELAYS`.
pub(super) fn plan_turn_recovery(error: &AgentError, attempts_used: usize) -> TurnRecoveryDecision {
    if error.recovery != ErrorRecovery::Transient {
        return TurnRecoveryDecision::Surface;
    }
    TURN_RECOVERY_DELAYS
        .get(attempts_used)
        .map_or(TurnRecoveryDecision::Surface, |&delay| {
            TurnRecoveryDecision::Recover(TurnRecoveryPlan {
                attempt: attempts_used,
                delay,
            })
        })
}

impl SessionManager {
    pub(super) fn session_is_recovering(&self, session_id: &str) -> bool {
        self.turn_recovery
            .lock()
            .get(session_id)
            .is_some_and(|entry| entry.pending.is_some())
    }

    pub(super) fn recovery_epoch_is_current(&self, session_id: &str, expected_epoch: u64) -> bool {
        expected_epoch > 0
            && self
                .turn_recovery
                .lock()
                .get(session_id)
                .is_some_and(|entry| entry.epoch == expected_epoch)
    }

    pub(super) fn is_recovery_fence_valid(&self, session_id: &str, expected_epoch: u64) -> bool {
        self.recovery_epoch_is_current(session_id, expected_epoch)
            && self
                .with_session_mut(session_id, |s| {
                    !s.prompt_in_flight && s.active_turn_id.is_none()
                })
                .unwrap_or(false)
    }

    /// Consumes the held error boundary when an automatic recovery turn opens.
    pub(super) fn consume_pending_turn_recovery(&self, session_id: &str, expected_epoch: u64) {
        if let Some(entry) = self.turn_recovery.lock().get_mut(session_id) {
            if entry.epoch == expected_epoch {
                entry.pending = None;
            }
        }
    }

    /// Cancels any scheduled recovery when a non-recovery send opens a turn.
    /// Returns the held boundary so the caller commits it after releasing locks.
    pub(super) fn take_cancelled_turn_recovery(
        &self,
        session_id: &str,
    ) -> Option<Box<PendingTurnBoundaryPersist>> {
        let mut map = self.turn_recovery.lock();
        let entry = map.entry(session_id.to_string()).or_default();
        entry.epoch += 1;
        entry.attempts_used = 0;
        entry.pending.take()
    }

    /// Stop drops any held failure without publishing it and invalidates in-flight tasks.
    pub(super) fn discard_turn_recovery(&self, session_id: &str) {
        let mut map = self.turn_recovery.lock();
        let entry = map.entry(session_id.to_string()).or_default();
        entry.epoch += 1;
        entry.attempts_used = 0;
        entry.pending = None;
    }

    /// Deleted sessions remove all recovery state; in-flight tasks see epoch mismatch.
    pub(super) fn forget_turn_recovery(&self, session_id: &str) {
        self.turn_recovery.lock().remove(session_id);
    }

    fn take_pending_for_epoch(
        &self,
        session_id: &str,
        expected_epoch: u64,
    ) -> Option<Box<PendingTurnBoundaryPersist>> {
        let mut map = self.turn_recovery.lock();
        let entry = map.get_mut(session_id)?;
        if entry.epoch != expected_epoch {
            return None;
        }
        entry.pending.take()
    }

    /// Unified ACP error handler for both live and background sessions.
    pub(super) fn handle_acp_error(
        self: &Arc<Self>,
        app: AppHandle,
        session_id: &str,
        error: &AgentError,
    ) {
        let action = self.with_session_mut(session_id, |s| {
            if s.prompt_in_flight && !s.provider_retry_aborted {
                if let Some(turn_id) = s.active_turn_id.clone() {
                    return AcpErrorAction::ActiveTurn(turn_id);
                }
            }
            let mut pending_emits = Vec::new();
            let boundary = if !s.provider_retry_aborted {
                Some(Box::new(Self::prepare_turn_error(
                    s,
                    error,
                    &mut pending_emits,
                )))
            } else {
                // Retry path already recorded the error; still drop busy
                // markers so reconnect is not stuck Disconnected+busy.
                Self::release_failed_turn_markers(s, Some(&mut pending_emits));
                None
            };
            let _ = s.fsm.fail_with(error.clone());
            AcpErrorAction::Surface {
                boundary,
                pending_emits,
            }
        });
        let Some(action) = action else {
            return;
        };
        match action {
            AcpErrorAction::ActiveTurn(turn_id) => {
                self.handle_failed_turn(app, session_id, &turn_id, error);
            }
            AcpErrorAction::Surface {
                boundary,
                pending_emits,
            } => {
                Self::emit_stream_payloads(&app, pending_emits);
                if let Some(boundary) = boundary {
                    Self::commit_session_persists(
                        Some(&app),
                        vec![PendingSessionPersist::TurnBoundary(boundary)],
                    );
                }
                self.emit_for_session(&app, session_id);
            }
        }
    }

    /// Unified failed-turn entry point. Ignores stale turn ids; schedules silent
    /// recovery for transient errors within budget or surfaces immediately.
    pub(super) fn handle_failed_turn(
        self: &Arc<Self>,
        app: AppHandle,
        session_id: &str,
        failed_turn_id: &str,
        error: &AgentError,
    ) {
        let Some((boundary, pending_emits)) =
            self.prepare_failed_turn(session_id, failed_turn_id, error)
        else {
            return;
        };
        Self::emit_stream_payloads(&app, pending_emits);
        match self.reserve_turn_recovery(session_id, error, Box::new(boundary)) {
            ReserveRecovery::Scheduled {
                attempt,
                epoch,
                delay,
                superseded,
            } => {
                if let Some(previous) = superseded {
                    Self::commit_session_persists(
                        Some(&app),
                        vec![PendingSessionPersist::TurnBoundary(previous)],
                    );
                }
                tracing::info!(
                    session = %session_id,
                    turn = %failed_turn_id,
                    attempt,
                    epoch,
                    "transient turn failure scheduled for silent recovery"
                );
                self.emit_for_session(&app, session_id);
                self.spawn_turn_recovery(
                    app,
                    session_id.to_string(),
                    failed_turn_id.to_string(),
                    epoch,
                    delay,
                );
            }
            ReserveRecovery::Surface(boundary) => {
                Self::commit_session_persists(
                    Some(&app),
                    vec![PendingSessionPersist::TurnBoundary(boundary)],
                );
                self.emit_for_session(&app, session_id);
            }
        }
    }

    /// Validates turn ownership, prepares the error boundary, flushes buffered
    /// stream tokens, and transitions FSM under one session lock.
    pub(super) fn prepare_failed_turn(
        &self,
        session_id: &str,
        failed_turn_id: &str,
        error: &AgentError,
    ) -> Option<(PendingTurnBoundaryPersist, Vec<StreamEmitPayload>)> {
        self.with_session_mut(session_id, |session| {
            if session.active_turn_id.as_deref() != Some(failed_turn_id)
                || !session.prompt_in_flight
            {
                return None;
            }
            let mut pending_emits = Vec::new();
            let boundary = Self::prepare_turn_error(session, error, &mut pending_emits);
            let _ = session.fsm.fail_with(error.clone());
            Some((boundary, pending_emits))
        })
        .flatten()
    }

    fn reserve_turn_recovery(
        &self,
        session_id: &str,
        error: &AgentError,
        boundary: Box<PendingTurnBoundaryPersist>,
    ) -> ReserveRecovery {
        let mut map = self.turn_recovery.lock();
        let entry = map.entry(session_id.to_string()).or_default();
        let TurnRecoveryDecision::Recover(plan) = plan_turn_recovery(error, entry.attempts_used)
        else {
            return ReserveRecovery::Surface(boundary);
        };
        entry.epoch += 1;
        let epoch = entry.epoch;
        entry.attempts_used += 1;
        let superseded = entry.pending.replace(boundary);
        ReserveRecovery::Scheduled {
            attempt: plan.attempt,
            epoch,
            delay: plan.delay,
            superseded,
        }
    }

    fn finish_recovery_with_error(
        &self,
        app: &AppHandle,
        session_id: &str,
        expected_epoch: u64,
        error: AgentError,
    ) {
        let Some(boundary) = self.take_pending_for_epoch(session_id, expected_epoch) else {
            return;
        };
        self.with_session_mut(session_id, |session| {
            let _ = session.fsm.fail_with(error);
        });
        Self::commit_session_persists(
            Some(app),
            vec![PendingSessionPersist::TurnBoundary(boundary)],
        );
        self.emit_for_session(app, session_id);
    }

    fn spawn_turn_recovery(
        self: &Arc<Self>,
        app: AppHandle,
        session_id: String,
        failed_turn_id: String,
        epoch: u64,
        delay: Duration,
    ) {
        let mgr = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(delay).await;
            if !mgr.recovery_epoch_is_current(&session_id, epoch) {
                return;
            }
            // RPC timeouts do not prove the model stopped working; reconcile the
            // linked agent journal first before tearing down and reconnecting.
            let changed =
                post_turn_reconcile::reconcile_linked_session(&mgr, &session_id, &failed_turn_id)
                    .await;
            if !mgr.recovery_epoch_is_current(&session_id, epoch) {
                return;
            }
            if changed > 0 {
                let _ = app.emit(
                    "session://journal_reconciled",
                    serde_json::json!({ "sessionId": session_id, "changed": changed }),
                );
            }
            // Cancel and reap the original agent process so reconnect does not
            // dispatch a second prompt into a still-running ACP child.
            let original = mgr.with_session_mut(&session_id, |session| {
                (session.acp.clone(), session.meta.agent_session_id.clone())
            });
            if let Some((Some(acp), agent_sid)) = original {
                if let Some(sid) = agent_sid {
                    let _ = acp.cancel_for(&sid).await;
                } else {
                    let _ = acp.cancel().await;
                }
            }
            if !mgr.recovery_epoch_is_current(&session_id, epoch) {
                return;
            }
            mgr.drop_session_agent(&app, &session_id).await;
            if !mgr.recovery_epoch_is_current(&session_id, epoch) {
                return;
            }
            let snapshot = match mgr
                .connect(app.clone(), None, Some(session_id.clone()), None, None)
                .await
            {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    tracing::warn!(session = %session_id, error = %error, "turn recovery reconnect failed");
                    mgr.finish_recovery_with_error(
                        &app,
                        &session_id,
                        epoch,
                        crate::acp_client::classify_agent_error(&error),
                    );
                    return;
                }
            };
            if !mgr.recovery_epoch_is_current(&session_id, epoch) {
                return;
            }
            if snapshot.last_error.is_some() || snapshot.state != SessionState::Ready {
                let error = snapshot.last_error.clone().unwrap_or_else(|| {
                    AgentError::new(AgentErrorCode::ConnectFailed, "reconnect failed")
                });
                mgr.finish_recovery_with_error(&app, &session_id, epoch, error);
                return;
            }
            if let Err(error) = mgr
                .send_message_recovery(
                    app.clone(),
                    session_id.clone(),
                    automatic_recovery_prompt().to_string(),
                    epoch,
                )
                .await
            {
                tracing::warn!(session = %session_id, error = %error, "automatic turn continuation failed");
                mgr.finish_recovery_with_error(
                    &app,
                    &session_id,
                    epoch,
                    crate::acp_client::classify_agent_error(&error),
                );
            }
        });
    }
}

enum ReserveRecovery {
    Scheduled {
        attempt: usize,
        epoch: u64,
        delay: Duration,
        superseded: Option<Box<PendingTurnBoundaryPersist>>,
    },
    Surface(Box<PendingTurnBoundaryPersist>),
}

pub(super) fn automatic_recovery_prompt() -> &'static str {
    "The previous turn stopped with a transient error.\n\
Wake up and continue the user's last request from the first unfinished step.\n\
Do not redo steps that already succeeded.\n\
Check your Steps against the real work and update them to match what you are actually doing — do this silently.\n\
Do not assume a previous permission prompt is still open — request approval again if you need to run a command."
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AgentErrorCode;

    #[test]
    fn transient_failures_get_two_bounded_attempts() {
        let error = AgentError::new(AgentErrorCode::NetworkProvider, "rpc timeout");
        let TurnRecoveryDecision::Recover(first) = plan_turn_recovery(&error, 0) else {
            panic!("first timeout must recover");
        };
        assert_eq!(first.attempt, 0);
        assert_eq!(first.delay, Duration::from_millis(750));

        let TurnRecoveryDecision::Recover(second) = plan_turn_recovery(&error, 1) else {
            panic!("second timeout must recover");
        };
        assert_eq!(second.attempt, 1);
        assert_eq!(second.delay, Duration::from_millis(2_000));

        assert_eq!(plan_turn_recovery(&error, 2), TurnRecoveryDecision::Surface);
    }

    #[test]
    fn permanent_and_cancelled_errors_surface_immediately() {
        let auth = AgentError::new(AgentErrorCode::AuthFailed, "401");
        let cancelled = AgentError::new(AgentErrorCode::NetworkProvider, "turn cancelled");
        assert_eq!(plan_turn_recovery(&auth, 0), TurnRecoveryDecision::Surface);
        assert_eq!(
            plan_turn_recovery(&cancelled, 0),
            TurnRecoveryDecision::Surface
        );
    }

    #[test]
    fn reserve_tracks_two_attempts_current_epoch_and_stale_protection() {
        let _home = crate::test_support::TestAppHome::new("recovery-reserve-two-attempts");
        let manager = SessionManager::new();
        let error = AgentError::new(AgentErrorCode::NetworkProvider, "rpc timeout");

        let make_boundary = |session_id: &str, turn_id: &str| {
            let mut session = crate::session_manager::control::recycle_tests::ready_session(
                session_id,
                "proc-recover",
                "agent-recover",
                "official",
            );
            session.active_turn_id = Some(turn_id.into());
            session.prompt_in_flight = true;
            let _ = session.fsm.begin_stream();
            *manager.inner.lock() = Some(session);
            let (boundary, _) = manager
                .prepare_failed_turn(session_id, turn_id, &error)
                .expect("active turn must prepare boundary");
            Box::new(boundary)
        };

        let first = manager.reserve_turn_recovery("s1", &error, make_boundary("s1", "turn-1"));
        let ReserveRecovery::Scheduled {
            attempt: attempt1,
            epoch: epoch1,
            delay: delay1,
            superseded: sup1,
        } = first
        else {
            panic!("attempt 1 must schedule");
        };
        assert_eq!(attempt1, 0);
        assert_eq!(delay1, Duration::from_millis(750));
        assert!(sup1.is_none());
        assert!(manager.recovery_epoch_is_current("s1", epoch1));

        // Second failure in the same chain gets the second attempt (2s) and supersedes epoch1.
        let second = manager.reserve_turn_recovery("s1", &error, make_boundary("s1", "turn-2"));
        let ReserveRecovery::Scheduled {
            attempt: attempt2,
            epoch: epoch2,
            delay: delay2,
            superseded: sup2,
        } = second
        else {
            panic!("attempt 2 must schedule");
        };
        assert_eq!(attempt2, 1);
        assert_eq!(delay2, Duration::from_millis(2_000));
        assert!(sup2.is_some());
        assert!(!manager.recovery_epoch_is_current("s1", epoch1));
        assert!(manager.recovery_epoch_is_current("s1", epoch2));

        // Stale epoch1 cannot steal epoch2's held boundary.
        assert!(manager.take_pending_for_epoch("s1", epoch1).is_none());

        // Third failure exhausts the budget and surfaces.
        let third = manager.reserve_turn_recovery("s1", &error, make_boundary("s1", "turn-3"));
        assert!(matches!(third, ReserveRecovery::Surface(_)));

        // Non-recovery user send returns the held boundary, invalidates epoch2, and resets budget.
        assert!(manager.take_cancelled_turn_recovery("s1").is_some());
        assert!(!manager.recovery_epoch_is_current("s1", epoch2));
        let fresh = manager.reserve_turn_recovery("s1", &error, make_boundary("s1", "turn-4"));
        assert!(matches!(
            fresh,
            ReserveRecovery::Scheduled { attempt: 0, .. }
        ));
    }

    #[test]
    fn recovery_fence_accepts_reconnected_idle_session_and_rejects_stale_or_busy() {
        let _home = crate::test_support::TestAppHome::new("recovery-fence-reconnected");
        let manager = SessionManager::new();
        let mut session = crate::session_manager::control::recycle_tests::ready_session(
            "s-fence", "proc-1", "agent-1", "official",
        );
        session.active_turn_id = Some("turn-1".into());
        session.prompt_in_flight = true;
        let _ = session.fsm.begin_stream();
        *manager.inner.lock() = Some(session);

        let error = AgentError::new(AgentErrorCode::NetworkProvider, "rpc timeout");
        let (boundary, _) = manager
            .prepare_failed_turn("s-fence", "turn-1", &error)
            .expect("prepare");
        let ReserveRecovery::Scheduled { epoch, .. } =
            manager.reserve_turn_recovery("s-fence", &error, Box::new(boundary))
        else {
            panic!("must schedule");
        };

        // Simulates a freshly reconnected Ready session (active_turn_id=None, prompt_in_flight=false).
        *manager.inner.lock() = Some(
            crate::session_manager::control::recycle_tests::ready_session(
                "s-fence", "proc-2", "agent-2", "official",
            ),
        );
        assert!(manager.is_recovery_fence_valid("s-fence", epoch));

        // Busy session is rejected even with matching epoch.
        manager.with_session_mut("s-fence", |s| {
            s.prompt_in_flight = true;
        });
        assert!(!manager.is_recovery_fence_valid("s-fence", epoch));

        // Stop invalidates the epoch and drops the pending boundary.
        manager.with_session_mut("s-fence", |s| {
            s.prompt_in_flight = false;
        });
        manager.discard_turn_recovery("s-fence");
        assert!(!manager.is_recovery_fence_valid("s-fence", epoch));
        assert!(manager.take_pending_for_epoch("s-fence", epoch).is_none());
    }

    #[test]
    fn prepare_failed_turn_rejects_idle_or_mismatched_turn_and_flushes_fsm() {
        let _home = crate::test_support::TestAppHome::new("recovery-stopped-turn");
        let manager = SessionManager::new();
        let mut session = crate::session_manager::control::recycle_tests::ready_session(
            "stopped",
            "proc-stopped",
            "agent-stopped",
            "official",
        );
        *manager.inner.lock() = Some(session);
        let error = AgentError::new(AgentErrorCode::NetworkProvider, "late timeout");
        assert!(manager
            .prepare_failed_turn("stopped", "turn-1", &error)
            .is_none());

        session = crate::session_manager::control::recycle_tests::ready_session(
            "stopped",
            "proc-stopped",
            "agent-stopped",
            "official",
        );
        session.active_turn_id = Some("turn-2".into());
        session.prompt_in_flight = true;
        let _ = session.fsm.begin_stream();
        *manager.inner.lock() = Some(session);

        assert!(manager
            .prepare_failed_turn("stopped", "turn-1", &error)
            .is_none());
        let (boundary, _) = manager
            .prepare_failed_turn("stopped", "turn-2", &error)
            .expect("matching active turn prepares boundary");
        assert_eq!(boundary.emit_event, "session://turn_error");
        let (in_flight, active_turn, state) = manager
            .with_session_mut("stopped", |s| {
                (s.prompt_in_flight, s.active_turn_id.clone(), s.fsm.state())
            })
            .expect("session exists");
        assert!(!in_flight);
        assert!(active_turn.is_none());
        assert_eq!(state, SessionState::Disconnected);
    }

    #[test]
    fn forget_turn_recovery_invalidates_in_flight_epoch() {
        let _home = crate::test_support::TestAppHome::new("recovery-forget");
        let manager = SessionManager::new();
        let mut session = crate::session_manager::control::recycle_tests::ready_session(
            "gone",
            "proc-gone",
            "agent-gone",
            "official",
        );
        session.active_turn_id = Some("turn-1".into());
        session.prompt_in_flight = true;
        let _ = session.fsm.begin_stream();
        *manager.inner.lock() = Some(session);
        let error = AgentError::new(AgentErrorCode::NetworkProvider, "rpc timeout");
        let (boundary, _) = manager
            .prepare_failed_turn("gone", "turn-1", &error)
            .expect("prepare");
        let ReserveRecovery::Scheduled { epoch, .. } =
            manager.reserve_turn_recovery("gone", &error, Box::new(boundary))
        else {
            panic!("must schedule");
        };
        assert!(manager.recovery_epoch_is_current("gone", epoch));
        manager.forget_turn_recovery("gone");
        assert!(!manager.recovery_epoch_is_current("gone", epoch));
        assert!(manager.take_pending_for_epoch("gone", epoch).is_none());
    }
}
