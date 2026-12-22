//! Which change-record entries invalidate a running task session's work
//! (BOR-245, ADR 0010). Pure: the host feeds entries after the session's
//! cursor and the session's context, and pushes only what this returns.
//!
//! A push is due when, by someone other than the session itself:
//! - its task was edited, canceled, deleted or split;
//! - its blockers changed (the blocker set, or a blocker's status / land);
//! - a contract on one of its dependency edges changed;
//! - another session's land touched its effective scope.
//!
//! Spec changes are not routed here; they are broadcast (BOR-238).

use serde::Serialize;
use serde_json::Value;

use super::types::{Actor, LedgerEntry};

/// Declared area ∪ files changed in the worktree ∪ spec sections read.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EffectiveScope {
    /// Paths, directory prefixes (`src/auth/`) or globs ending in `*`.
    pub declared: Vec<String>,
    /// Files changed in the session's worktree, refreshed at turn boundaries.
    pub observed: Vec<String>,
    /// Spec section ids the session read through the tools.
    pub spec_reads: Vec<String>,
}

impl EffectiveScope {
    /// The file is inside the declared area or among the observed files.
    pub fn touches_file(&self, path: &str) -> bool {
        self.observed.iter().any(|o| o == path) || in_area(&self.declared, path)
    }

    /// The touched files that fall in this scope, in input order.
    pub fn overlap<'a>(&self, files: &'a [String]) -> Vec<&'a String> {
        files.iter().filter(|f| self.touches_file(f)).collect()
    }
}

/// `path` matches an entry of `area`: equal, under a directory entry, or
/// under the prefix of a trailing-`*` glob.
pub fn in_area(area: &[String], path: &str) -> bool {
    area.iter().any(|raw| {
        let entry = raw.trim().trim_start_matches("./");
        if entry.is_empty() {
            return false;
        }
        if let Some(prefix) = entry.strip_suffix('*') {
            return path.starts_with(prefix.trim_end_matches('*'));
        }
        if entry.ends_with('/') {
            return path.starts_with(entry);
        }
        path == entry || path.starts_with(&format!("{entry}/"))
    })
}

/// What the host knows about one running task session.
#[derive(Debug, Clone)]
pub struct Recipient<'a> {
    pub session_id: &'a str,
    pub task_id: &'a str,
    /// Ids of the task's blockers.
    pub blockers: &'a [String],
    pub scope: &'a EffectiveScope,
}

/// Why an entry reaches a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Trigger {
    TaskEdited {
        fields: Vec<String>,
    },
    TaskCanceled,
    TaskDeleted,
    TaskSplit,
    TaskReleased,
    BlockersChanged {
        blocker_id: Option<String>,
    },
    ContractChanged {
        blocker_id: String,
    },
    /// A fix task was opened for one of the recipient's blockers (BOR-246).
    FixOpened {
        blocker_id: String,
    },
    LandOverlap {
        task_id: String,
        files: Vec<String>,
    },
}

/// Fields of a history change that never invalidate the claimant's work.
const QUIET_FIELDS: &[&str] = &[
    "review",
    "started",
    "handoff",
    "specAck",
    "specDrift",
    "branch",
    "cleanup",
    "claim",
    // Its own `contract_changed` entry is the trigger.
    "contract",
    // The `fix_opened` entry on the fixed task is the trigger.
    "fixedBy",
    "fixes",
];

fn changed_fields(payload: &Value) -> Vec<(String, Value)> {
    payload
        .as_array()
        .map(|changes| {
            changes
                .iter()
                .filter_map(|c| {
                    let field = c.get("field")?.as_str()?.to_string();
                    Some((field, c.get("to").cloned().unwrap_or(Value::Null)))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Files a `landed` entry recorded from the land diff.
pub fn landed_files(entry: &LedgerEntry) -> Vec<String> {
    changed_fields(&entry.payload)
        .into_iter()
        .find(|(field, _)| field == "land")
        .and_then(|(_, to)| to.get("touchedFiles").cloned())
        .and_then(|files| serde_json::from_value(files).ok())
        .unwrap_or_default()
}

fn by_self(entry: &LedgerEntry, session_id: &str) -> bool {
    matches!(&entry.actor, Actor::Session { session_id: s } if s == session_id)
}

/// The push this entry owes the recipient, if any.
pub fn relevance(entry: &LedgerEntry, to: &Recipient<'_>) -> Option<Trigger> {
    if by_self(entry, to.session_id) {
        return None;
    }
    let on = entry.task_id.as_deref();

    if entry.kind == "contract_changed" {
        let dependent = entry.payload.get("dependentId").and_then(Value::as_str);
        return (dependent == Some(to.task_id)).then(|| Trigger::ContractChanged {
            blocker_id: on.unwrap_or_default().to_string(),
        });
    }

    if on == Some(to.task_id) {
        return match entry.kind.as_str() {
            "deleted" => Some(Trigger::TaskDeleted),
            "released" => Some(Trigger::TaskReleased),
            "updated" => {
                let fields = changed_fields(&entry.payload);
                if fields.iter().any(|(f, _)| f == "children") {
                    return Some(Trigger::TaskSplit);
                }
                if fields
                    .iter()
                    .any(|(f, to)| f == "status" && to.as_str() == Some("canceled"))
                {
                    return Some(Trigger::TaskCanceled);
                }
                if fields.iter().any(|(f, _)| f == "blocker") {
                    return Some(Trigger::BlockersChanged { blocker_id: None });
                }
                let loud: Vec<String> = fields
                    .into_iter()
                    .map(|(f, _)| f)
                    .filter(|f| !QUIET_FIELDS.contains(&f.as_str()))
                    .collect();
                (!loud.is_empty()).then_some(Trigger::TaskEdited { fields: loud })
            }
            _ => None,
        };
    }

    if entry.kind == "fix_opened" {
        return on
            .filter(|id| to.blockers.iter().any(|b| b == id))
            .map(|id| Trigger::FixOpened {
                blocker_id: id.to_string(),
            });
    }

    if let Some(blocker) = on.filter(|id| to.blockers.iter().any(|b| b == id)) {
        let status_moved = entry.kind == "updated"
            && changed_fields(&entry.payload)
                .iter()
                .any(|(f, _)| f == "status");
        if status_moved || entry.kind == "deleted" || entry.kind == "landed" {
            return Some(Trigger::BlockersChanged {
                blocker_id: Some(blocker.to_string()),
            });
        }
    }

    if entry.kind == "landed" {
        let files = landed_files(entry);
        let hit: Vec<String> = to.scope.overlap(&files).into_iter().cloned().collect();
        if !hit.is_empty() {
            return Some(Trigger::LandOverlap {
                task_id: on.unwrap_or_default().to_string(),
                files: hit,
            });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(task: &str, kind: &str, actor: Actor, payload: Value) -> LedgerEntry {
        LedgerEntry {
            seq: 1,
            task_id: Some(task.into()),
            kind: kind.into(),
            actor,
            payload,
            at: "2026-12-21T00:00:00.000Z".into(),
        }
    }

    fn other() -> Actor {
        Actor::Session {
            session_id: "s-other".into(),
        }
    }

    fn me() -> Actor {
        Actor::Session {
            session_id: "s-me".into(),
        }
    }

    fn change(field: &str, to: Value) -> Value {
        json!([{ "field": field, "from": null, "to": to }])
    }

    fn check(e: &LedgerEntry, scope: &EffectiveScope) -> Option<Trigger> {
        let blockers = vec!["t-blocker".to_string()];
        relevance(
            e,
            &Recipient {
                session_id: "s-me",
                task_id: "t-mine",
                blockers: &blockers,
                scope,
            },
        )
    }

    #[test]
    fn edits_cancel_split_delete_and_release_of_my_task_trigger() {
        let s = EffectiveScope::default();
        assert_eq!(
            check(
                &entry(
                    "t-mine",
                    "updated",
                    Actor::User,
                    change("title", json!("New"))
                ),
                &s
            ),
            Some(Trigger::TaskEdited {
                fields: vec!["title".into()]
            })
        );
        assert_eq!(
            check(
                &entry(
                    "t-mine",
                    "updated",
                    other(),
                    change("status", json!("canceled"))
                ),
                &s
            ),
            Some(Trigger::TaskCanceled)
        );
        assert_eq!(
            check(
                &entry(
                    "t-mine",
                    "updated",
                    Actor::User,
                    change("children", json!(["T-4"]))
                ),
                &s
            ),
            Some(Trigger::TaskSplit)
        );
        assert_eq!(
            check(&entry("t-mine", "deleted", Actor::User, json!([])), &s),
            Some(Trigger::TaskDeleted)
        );
        assert_eq!(
            check(&entry("t-mine", "released", Actor::User, json!([])), &s),
            Some(Trigger::TaskReleased)
        );
    }

    #[test]
    fn my_own_writes_and_quiet_fields_do_not_trigger() {
        let s = EffectiveScope::default();
        assert_eq!(
            check(
                &entry("t-mine", "updated", me(), change("title", json!("x"))),
                &s
            ),
            None
        );
        assert_eq!(
            check(
                &entry(
                    "t-mine",
                    "updated",
                    Actor::User,
                    change("specDrift", json!(true))
                ),
                &s
            ),
            None
        );
        assert_eq!(
            check(&entry("t-mine", "claimed", other(), json!([])), &s),
            None
        );
    }

    #[test]
    fn blocker_set_and_blocker_status_or_land_trigger() {
        let s = EffectiveScope::default();
        assert_eq!(
            check(
                &entry(
                    "t-mine",
                    "updated",
                    Actor::User,
                    change("blocker", json!("T-9"))
                ),
                &s
            ),
            Some(Trigger::BlockersChanged { blocker_id: None })
        );
        assert_eq!(
            check(
                &entry(
                    "t-blocker",
                    "updated",
                    other(),
                    change("status", json!("done"))
                ),
                &s
            ),
            Some(Trigger::BlockersChanged {
                blocker_id: Some("t-blocker".into())
            })
        );
        assert_eq!(
            check(
                &entry("t-blocker", "landed", other(), change("land", json!({}))),
                &s
            ),
            Some(Trigger::BlockersChanged {
                blocker_id: Some("t-blocker".into())
            })
        );
        assert_eq!(
            check(
                &entry("t-blocker", "updated", other(), change("title", json!("x"))),
                &s
            ),
            None,
            "a blocker's title is not my business"
        );
    }

    #[test]
    fn a_contract_change_on_my_edge_triggers_only_me() {
        let s = EffectiveScope::default();
        let e = LedgerEntry {
            kind: "contract_changed".into(),
            payload: json!({ "dependentId": "t-mine", "contract": "v2" }),
            ..entry("t-blocker", "", other(), json!(null))
        };
        assert_eq!(
            check(&e, &s),
            Some(Trigger::ContractChanged {
                blocker_id: "t-blocker".into()
            })
        );
        let elsewhere = LedgerEntry {
            payload: json!({ "dependentId": "t-someone" }),
            ..e
        };
        assert_eq!(check(&elsewhere, &s), None);
    }

    #[test]
    fn a_fix_for_a_blocker_tells_the_dependent_and_nobody_else() {
        let s = EffectiveScope::default();
        let e = LedgerEntry {
            kind: "fix_opened".into(),
            payload: json!({ "fix": "T-9", "fixed": "T-1" }),
            ..entry("t-blocker", "", other(), json!(null))
        };
        assert_eq!(
            check(&e, &s),
            Some(Trigger::FixOpened {
                blocker_id: "t-blocker".into()
            })
        );
        let unrelated = LedgerEntry {
            task_id: Some("t-unrelated".into()),
            ..e
        };
        assert_eq!(check(&unrelated, &s), None);
    }

    #[test]
    fn a_land_triggers_only_when_it_touches_my_effective_scope() {
        let land = entry(
            "t-x",
            "landed",
            other(),
            change(
                "land",
                json!({ "touchedFiles": ["src/auth/login.rs", "README.md"] }),
            ),
        );
        let declared = EffectiveScope {
            declared: vec!["src/auth/".into()],
            ..Default::default()
        };
        assert_eq!(
            check(&land, &declared),
            Some(Trigger::LandOverlap {
                task_id: "t-x".into(),
                files: vec!["src/auth/login.rs".into()]
            })
        );
        let observed = EffectiveScope {
            observed: vec!["README.md".into()],
            ..Default::default()
        };
        assert!(matches!(
            check(&land, &observed),
            Some(Trigger::LandOverlap { .. })
        ));
        let unrelated = EffectiveScope {
            declared: vec!["src/billing*".into()],
            observed: vec!["src/billing/pay.rs".into()],
            ..Default::default()
        };
        assert_eq!(check(&land, &unrelated), None);
    }

    #[test]
    fn unrelated_entries_and_spec_changes_produce_no_push() {
        let s = EffectiveScope {
            declared: vec!["src/".into()],
            ..Default::default()
        };
        assert_eq!(
            check(
                &entry("t-x", "updated", other(), change("status", json!("done"))),
                &s
            ),
            None
        );
        let spec = LedgerEntry {
            task_id: None,
            kind: "spec_changed".into(),
            ..entry("", "", Actor::User, json!({ "revision": 2 }))
        };
        assert_eq!(check(&spec, &s), None);
    }

    #[test]
    fn areas_match_files_directories_and_globs() {
        let area = vec!["src/a.rs".into(), "docs".into(), "web/*".into()];
        assert!(in_area(&area, "src/a.rs"));
        assert!(!in_area(&area, "src/a.rsx"));
        assert!(in_area(&area, "docs/x.md"));
        assert!(!in_area(&area, "docsx/y.md"));
        assert!(in_area(&area, "web/app.ts"));
        assert!(!in_area(&area, "src/b.rs"));
    }
}
