//! Session host lifecycle: full delete, archive clocks, and 30-day archived purge.
//!
//! Disk catalog stays in [`crate::store`]. This module owns the host actions
//! that drop agents, journals, linked CLI sessions, worktrees, and IM bindings.

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::commands::{
    collect_session_worktrees_with_batch, plan_worktree_collects, WorktreeCollectBatch,
};
use crate::session_manager::SessionManager;
use crate::store::{self, SessionMeta};

/// Archived chats older than this are removed by the host.
pub const ARCHIVED_RETENTION_DAYS: i64 = 30;

const PURGE_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// Last archived-purge batch, so a late UI mount can still toast.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedPurgeNotice {
    pub count: usize,
    pub at_ms: i64,
}

static LAST_PURGE: Mutex<ArchivedPurgeNotice> =
    Mutex::new(ArchivedPurgeNotice { count: 0, at_ms: 0 });

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn remember_archived_purge(count: usize) {
    if count == 0 {
        return;
    }
    let mut slot = LAST_PURGE.lock().unwrap_or_else(|e| e.into_inner());
    *slot = ArchivedPurgeNotice {
        count,
        at_ms: now_ms(),
    };
}

/// Latest archived-purge batch for the workbench toast.
pub fn last_archived_purge() -> ArchivedPurgeNotice {
    *LAST_PURGE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Clock used for archived retention. Legacy rows without `archivedAt` fall
/// back to `updatedAt` until [`store::stamp_missing_archive_clocks`] persists it.
pub fn archive_clock(session: &SessionMeta) -> Option<DateTime<Utc>> {
    session
        .archived
        .then_some(session.archived_at.unwrap_or(session.updated_at))
}

/// True when this row is an unpinned archive strictly older than retention.
pub fn is_expired_archive(session: &SessionMeta, now: DateTime<Utc>, retention_days: i64) -> bool {
    if retention_days <= 0 || session.pinned {
        return false;
    }
    let cutoff = now - ChronoDuration::days(retention_days);
    archive_clock(session).is_some_and(|at| at < cutoff)
}

/// Archived, unpinned chats whose archive clock is strictly older than
/// `retention_days`. Preserves input order.
pub fn expired_archived_ids(
    sessions: &[SessionMeta],
    now: DateTime<Utc>,
    retention_days: i64,
) -> Vec<String> {
    sessions
        .iter()
        .filter(|session| is_expired_archive(session, now, retention_days))
        .map(|session| session.id.clone())
        .collect()
}

fn session_still_expired(id: &str, now: DateTime<Utc>) -> bool {
    store::load_sessions_index().iter().any(|session| {
        session.id == id && is_expired_archive(session, now, ARCHIVED_RETENTION_DAYS)
    })
}

/// Deletes one session the way the sidebar does — agent, journal, linked CLI
/// session, index row and IM bindings — but leaves its worktree to the
/// caller. Returns the deleted row (for worktree collection).
pub async fn delete_session_record(
    app: &AppHandle,
    mgr: &Arc<SessionManager>,
    id: &str,
) -> Result<Option<SessionMeta>, String> {
    let before: Vec<SessionMeta> = store::load_sessions_index();
    let agent_id = before
        .iter()
        .find(|s| s.id == id)
        .and_then(|m| m.agent_session_id.clone())
        .filter(|s| !s.trim().is_empty());
    let gone_meta: Option<SessionMeta> = before.into_iter().find(|s| s.id == id);
    let mode = store::load_settings_async().await.session_data_mode;

    // Drop live / background / parked ACP first so Windows can remove the
    // CLI session tree (locks on `.lock` / `turn_lease.json`).
    mgr.drop_session_agent(app, id).await;
    mgr.forget_deleted_session(id);
    crate::journal_lane::global().discard_session(id);

    if let Some(aid) = agent_id {
        let mode_clone = mode.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            crate::cli_sessions::forget_app_linked_cli_session(&aid, &mode_clone)
        })
        .await;
    }

    store::delete_session(id)?;
    // A deleted chat must not be resumed by the next IM turn.
    let _ = crate::remote_im::forget_app_session_bindings(id);
    Ok(gone_meta)
}

/// Full sidebar delete: record teardown plus worktree collection.
pub async fn delete_session(
    app: &AppHandle,
    mgr: &Arc<SessionManager>,
    id: &str,
) -> Result<(), String> {
    let all_sessions = store::load_sessions_index();
    let going: Vec<SessionMeta> = all_sessions
        .iter()
        .filter(|s| s.id == id)
        .cloned()
        .collect();
    let candidates = plan_worktree_collects(&all_sessions, &store::load_projects(), &going);
    let mut batch = WorktreeCollectBatch::from_planned(app, candidates);
    let gone_meta = match delete_session_record(app, mgr, id).await {
        Ok(meta) => meta,
        Err(err) => {
            drop(batch);
            return Err(err);
        }
    };
    // Last chat on a linked worktree → collect the checkout (safe remove).
    if let Some(meta) = gone_meta {
        collect_session_worktrees_with_batch(app, mgr, vec![meta], batch).await;
    } else {
        // Row vanished while we were deleting: close the batch silently.
        batch.cancel();
    }
    Ok(())
}

/// Stamp legacy archive clocks, then delete archived chats older than 30 days.
/// Busy turns are left for a later pass. A focused archived chat is still
/// removed; the UI leaves it when the catalog drops the row.
pub async fn purge_expired_archived_sessions(app: &AppHandle, mgr: &Arc<SessionManager>) -> usize {
    if let Err(err) = store::stamp_missing_archive_clocks() {
        tracing::warn!(%err, "could not stamp archived session clocks");
    }
    let sessions = store::load_sessions_index();
    let now = Utc::now();
    let ids = expired_archived_ids(&sessions, now, ARCHIVED_RETENTION_DAYS);
    let mut removed = 0usize;
    for id in ids {
        if mgr.session_turn_busy(&id) {
            continue;
        }
        // Restore, pin, or a manual delete may land while this pass is running.
        if !session_still_expired(&id, Utc::now()) {
            continue;
        }
        match delete_session(app, mgr, &id).await {
            Ok(()) => {
                crate::mirror::notify_sessions_changed(Some(app), "delete", &id);
                removed += 1;
            }
            Err(err) => {
                tracing::warn!(session = %id, %err, "archived session purge failed");
            }
        }
    }
    if removed > 0 {
        remember_archived_purge(removed);
        let notice = last_archived_purge();
        crate::mirror::fanout_event(app, "sessions://archived_purged", notice);
    }
    removed
}

/// Run the archived purge at startup and once a day while the host stays up.
pub fn spawn_archived_purge(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            if let Some(mgr) = app.try_state::<Arc<SessionManager>>() {
                let mgr = Arc::clone(&mgr);
                let removed = purge_expired_archived_sessions(&app, &mgr).await;
                if removed > 0 {
                    tracing::info!(
                        removed,
                        days = ARCHIVED_RETENTION_DAYS,
                        "purged archived sessions past retention"
                    );
                }
                tokio::time::sleep(PURGE_INTERVAL).await;
            } else {
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(
        id: &str,
        archived: bool,
        pinned: bool,
        archived_at: Option<&str>,
        updated_at: &str,
    ) -> SessionMeta {
        let mut value = json!({
            "id": id,
            "title": id,
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": updated_at,
            "archived": archived,
            "pinned": pinned,
        });
        if let Some(at) = archived_at {
            value["archivedAt"] = json!(at);
        }
        serde_json::from_value(value).expect("session row")
    }

    fn ts(raw: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(raw)
            .expect("timestamp")
            .with_timezone(&Utc)
    }

    #[test]
    fn expired_archived_ids_selects_unpinned_archives_older_than_retention() {
        let now = ts("2026-03-15T00:00:00Z");
        let sessions = vec![
            row(
                "keep-fresh",
                true,
                false,
                Some("2026-03-01T00:00:00Z"),
                "2026-03-01T00:00:00Z",
            ),
            row(
                "drop-old",
                true,
                false,
                Some("2026-02-01T00:00:00Z"),
                "2026-03-14T00:00:00Z",
            ),
            row(
                "keep-pinned",
                true,
                true,
                Some("2026-01-01T00:00:00Z"),
                "2026-01-01T00:00:00Z",
            ),
            row("keep-active", false, false, None, "2026-01-01T00:00:00Z"),
            row("drop-legacy", true, false, None, "2026-02-10T00:00:00Z"),
            row(
                "keep-legacy-recent",
                true,
                false,
                None,
                "2026-03-10T00:00:00Z",
            ),
        ];
        assert_eq!(
            expired_archived_ids(&sessions, now, 30),
            vec!["drop-old".to_string(), "drop-legacy".to_string()]
        );
    }

    #[test]
    fn expired_archived_ids_requires_strictly_more_than_retention() {
        let now = ts("2026-03-31T00:00:00Z");
        let exact = row(
            "exact",
            true,
            false,
            Some("2026-03-01T00:00:00Z"),
            "2026-03-01T00:00:00Z",
        );
        assert!(expired_archived_ids(&[exact], now, 30).is_empty());
    }

    #[test]
    fn last_archived_purge_keeps_the_latest_batch() {
        remember_archived_purge(0);
        remember_archived_purge(2);
        let first = last_archived_purge();
        assert_eq!(first.count, 2);
        assert!(first.at_ms > 0);
        remember_archived_purge(5);
        let second = last_archived_purge();
        assert_eq!(second.count, 5);
        assert!(second.at_ms >= first.at_ms);
    }

    #[test]
    fn is_expired_archive_skips_restored_or_pinned_rows() {
        let now = ts("2026-03-15T00:00:00Z");
        let restored = row("restored", false, false, None, "2026-01-01T00:00:00Z");
        let pinned = row(
            "pinned",
            true,
            true,
            Some("2026-01-01T00:00:00Z"),
            "2026-01-01T00:00:00Z",
        );
        assert!(!is_expired_archive(&restored, now, 30));
        assert!(!is_expired_archive(&pinned, now, 30));
    }

    #[test]
    fn archive_clock_prefers_archived_at_over_later_updated_at() {
        let session = row(
            "renamed",
            true,
            false,
            Some("2026-01-01T00:00:00Z"),
            "2026-03-14T00:00:00Z",
        );
        assert_eq!(archive_clock(&session), Some(ts("2026-01-01T00:00:00Z")));
        assert_eq!(
            expired_archived_ids(&[session], ts("2026-03-15T00:00:00Z"), 30),
            vec!["renamed".to_string()]
        );
    }
}
