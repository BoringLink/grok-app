//! Contracts on dependency edges (BOR-242, ADR 0010): what a dependent
//! expects from one blocker. Anyone may state or restate a contract; a
//! blocker's handoff may declare that it changed one, which marks the edge
//! and appends a `contract_changed` entry — a push trigger for the
//! dependent's claimant (see [`super::relevance`]).

use rusqlite::{params, OptionalExtension, Transaction};
use serde::Serialize;
use serde_json::json;

use super::store::{self, TaskStore};
use super::types::*;

/// Longest contract text kept on one edge.
pub const MAX_CONTRACT_CHARS: usize = 2000;

fn clean(contract: Option<&str>) -> Result<Option<String>, TaskError> {
    let text = contract.map(str::trim).filter(|c| !c.is_empty());
    if text.is_some_and(|c| c.chars().count() > MAX_CONTRACT_CHARS) {
        return Err(TaskError::invalid(format!(
            "a contract holds at most {MAX_CONTRACT_CHARS} characters"
        )));
    }
    Ok(text.map(String::from))
}

fn edge_contract(
    tx: &Transaction<'_>,
    dependent_id: &str,
    blocker_id: &str,
) -> Result<Option<Option<String>>, TaskError> {
    Ok(tx
        .query_row(
            "SELECT contract FROM task_blockers WHERE task_id = ?1 AND blocker_id = ?2",
            params![dependent_id, blocker_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?)
}

fn not_an_edge(dependent: &Task, blocker_key: &str) -> TaskError {
    TaskError::invalid(format!(
        "{} is not blocked by {blocker_key}; add the blocker first",
        dependent.key
    ))
}

fn contract_entry(
    tx: &Transaction<'_>,
    actor: &Actor,
    blocker_id: &str,
    dependent: &Task,
    previous: Option<&str>,
    contract: Option<&str>,
    source: &str,
) -> Result<(), TaskError> {
    let now = store::now();
    let payload = json!({
        "dependentId": dependent.id,
        "dependent": dependent.key,
        "blocker": store::task_key(tx, blocker_id)?,
        "previous": previous,
        "contract": contract,
        "source": source,
    });
    let actor_json = serde_json::to_string(actor).map_err(TaskError::storage)?;
    store::append_ledger(
        tx,
        Some(blocker_id),
        "contract_changed",
        &actor_json,
        &payload.to_string(),
        &now,
    )
}

/// States (or clears, with `None`) the contract on `dependent_id ← blocker_id`
/// at the dependent's version. Clears the edge's changed mark.
pub(super) fn set_contract_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    dependent_id: &str,
    expected_version: Option<i64>,
    blocker_id: &str,
    contract: Option<&str>,
) -> Result<Task, TaskError> {
    let current = store::load_task(tx, dependent_id)?;
    if let Some(expected) = expected_version {
        store::check_version(&current, expected)?;
    }
    let blocker_key = store::task_key(tx, blocker_id)?;
    let Some(previous) = edge_contract(tx, dependent_id, blocker_id)? else {
        return Err(not_an_edge(&current, &blocker_key));
    };
    let contract = clean(contract)?;
    if previous == contract {
        return Ok(current);
    }
    let now = store::now();
    tx.execute(
        "UPDATE task_blockers SET contract = ?3, contract_changed_at = NULL \
         WHERE task_id = ?1 AND blocker_id = ?2",
        params![dependent_id, blocker_id, contract],
    )?;
    store::bump(tx, dependent_id, &now)?;
    let changes = [store::change(
        "contract",
        json!({ "blocker": blocker_key, "contract": previous }),
        json!({ "blocker": blocker_key, "contract": contract }),
    )];
    store::append_history(
        tx,
        dependent_id,
        HistoryAction::Updated,
        actor,
        &changes,
        &now,
    )?;
    contract_entry(
        tx,
        actor,
        blocker_id,
        &current,
        previous.as_deref(),
        contract.as_deref(),
        "set",
    )?;
    store::load_task(tx, dependent_id)
}

/// A handoff of `blocker_id` declares the new text of the contract it owes
/// `dependent_ref`: the edge is updated and marked changed. Returns the
/// dependent's id when the text actually changed.
pub(super) fn handoff_contract_in(
    tx: &Transaction<'_>,
    actor: &Actor,
    blocker_id: &str,
    dependent_ref: &str,
    contract: &str,
) -> Result<Option<String>, TaskError> {
    let dependent_id = store::resolve_ref(tx, dependent_ref)?;
    let dependent = store::load_task(tx, &dependent_id)?;
    let blocker_key = store::task_key(tx, blocker_id)?;
    let Some(previous) = edge_contract(tx, &dependent_id, blocker_id)? else {
        return Err(not_an_edge(&dependent, &blocker_key));
    };
    let Some(contract) = clean(Some(contract))? else {
        return Err(TaskError::invalid(format!(
            "the contract for {} cannot be empty",
            dependent.key
        )));
    };
    if previous.as_deref() == Some(contract.as_str()) {
        return Ok(None);
    }
    let now = store::now();
    tx.execute(
        "UPDATE task_blockers SET contract = ?3, contract_changed_at = ?4 \
         WHERE task_id = ?1 AND blocker_id = ?2",
        params![dependent_id, blocker_id, contract, now],
    )?;
    store::bump(tx, &dependent_id, &now)?;
    let changes = [store::change(
        "contract",
        json!({ "blocker": blocker_key, "contract": previous }),
        json!({ "blocker": blocker_key, "contract": contract, "changed": true }),
    )];
    store::append_history(
        tx,
        &dependent_id,
        HistoryAction::Updated,
        actor,
        &changes,
        &now,
    )?;
    contract_entry(
        tx,
        actor,
        blocker_id,
        &dependent,
        previous.as_deref(),
        Some(&contract),
        "handoff",
    )?;
    Ok(Some(dependent_id))
}

impl TaskStore {
    pub fn set_contract(
        &mut self,
        actor: &Actor,
        dependent_id: &str,
        expected_version: i64,
        blocker_id: &str,
        contract: Option<&str>,
    ) -> Result<Task, TaskError> {
        let tx = self.write_tx()?;
        let task = set_contract_in(
            &tx,
            actor,
            dependent_id,
            Some(expected_version),
            blocker_id,
            contract,
        )?;
        tx.commit()?;
        Ok(task)
    }
}

/// One contract as an agent reads it: relations by key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentContract {
    pub blocker: String,
    pub contract: String,
    /// Set when the blocker's handoff changed the contract.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changed_at: Option<String>,
}

pub(super) fn contract_rows(task: &Task, key_of: &dyn Fn(&String) -> String) -> Vec<AgentContract> {
    task.contracts
        .iter()
        .map(|c| AgentContract {
            blocker: key_of(&c.blocker_id),
            contract: c.contract.clone(),
            changed_at: c.changed_at.clone(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tasks::agent::{AgentHandoff, AgentHandoffContract};
    use crate::tasks::notice_i18n::NoticeKey;
    use crate::tasks::notify::compose;
    use crate::tasks::store::{ClaimRequest, NewTaskWorktree, StartPoint};

    fn add(store: &mut TaskStore, title: &str) -> Task {
        store
            .create(
                &Actor::User,
                NewTask {
                    title: title.into(),
                    ..Default::default()
                },
            )
            .unwrap()
    }

    fn start(store: &mut TaskStore, id: &str, sid: &str) {
        let wt = NewTaskWorktree {
            worktree_path: format!("/tmp/wt-{sid}"),
            branch: format!("b-{sid}"),
            base_branch: "main".into(),
            owned: true,
            start: Some(StartPoint {
                seq: store.ledger_head().unwrap(),
                base_commit: "abc".into(),
            }),
        };
        store
            .claim_with(
                ClaimRequest {
                    claimant: sid,
                    actor: &Actor::Session {
                        session_id: sid.into(),
                    },
                    preclaim_by: None,
                    worktree: Some(&wt),
                },
                id,
                &|_: &str| true,
            )
            .unwrap();
    }

    #[test]
    fn contracts_live_on_existing_edges_and_restating_is_a_no_op() {
        let mut store = TaskStore::open_in_memory().unwrap();
        let api = add(&mut store, "API");
        let ui = add(&mut store, "UI");
        let err = store
            .set_contract(&Actor::User, &ui.id, ui.version, &api.id, Some("JSON v1"))
            .unwrap_err();
        assert_eq!(err.code(), "invalid_input");

        let ui = store
            .add_blocker(&Actor::User, &ui.id, ui.version, &api.id)
            .unwrap();
        let ui = store
            .set_contract(
                &Actor::User,
                &ui.id,
                ui.version,
                &api.id,
                Some("  JSON v1 "),
            )
            .unwrap();
        assert_eq!(
            ui.contracts,
            vec![EdgeContract {
                blocker_id: api.id.clone(),
                contract: "JSON v1".into(),
                changed_at: None,
            }]
        );
        let same = store
            .set_contract(&Actor::User, &ui.id, ui.version, &api.id, Some("JSON v1"))
            .unwrap();
        assert_eq!(same.version, ui.version);

        let entries = store.ledger_after(0, 100).unwrap();
        let entry = entries
            .iter()
            .find(|e| e.kind == "contract_changed")
            .unwrap();
        assert_eq!(entry.task_id.as_deref(), Some(api.id.as_str()));
        assert_eq!(entry.payload["dependentId"], json!(ui.id));
        assert_eq!(entry.payload["source"], json!("set"));

        let cleared = store
            .set_contract(&Actor::User, &ui.id, ui.version, &api.id, None)
            .unwrap();
        assert!(cleared.contracts.is_empty());
        let long = "x".repeat(MAX_CONTRACT_CHARS + 1);
        let err = store
            .set_contract(&Actor::User, &ui.id, cleared.version, &api.id, Some(&long))
            .unwrap_err();
        assert_eq!(err.code(), "invalid_input");
    }

    #[test]
    fn a_handoff_that_changes_a_contract_marks_the_edge_and_tells_the_dependent() {
        let mut store = TaskStore::open_in_memory().unwrap();
        let api = add(&mut store, "API");
        let ui = add(&mut store, "UI");
        start(&mut store, &api.id, "s-api");
        start(&mut store, &ui.id, "s-ui");
        let ui = store.get(&ui.id).unwrap();
        let ui = store
            .add_blocker(&Actor::User, &ui.id, ui.version, &api.id)
            .unwrap();
        store
            .set_contract(
                &Actor::User,
                &ui.id,
                ui.version,
                &api.id,
                Some("GET /notes returns JSON v1"),
            )
            .unwrap();

        let s_ui = store
            .running_task_sessions()
            .unwrap()
            .into_iter()
            .find(|s| s.session_id == "s-ui")
            .unwrap();
        let first = store.pending_notice(&s_ui).unwrap();
        assert!(first
            .lines
            .iter()
            .any(|l| l.key == NoticeKey::ContractChanged));
        store.ack_notice(&s_ui, &first).unwrap();

        let err = store
            .agent_handoff(
                "s-api",
                "T-1",
                AgentHandoff {
                    version: store.get(&api.id).unwrap().version,
                    summary: "done".into(),
                    contracts: vec![AgentHandoffContract {
                        dependent: "T-1".into(),
                        contract: "x".into(),
                    }],
                    ..Default::default()
                },
                &|_: &str| true,
            )
            .unwrap_err();
        assert_eq!(err.code(), "invalid_input", "T-1 does not block itself");

        let write = store
            .agent_handoff(
                "s-api",
                "T-1",
                AgentHandoff {
                    version: store.get(&api.id).unwrap().version,
                    interfaces: "GET /notes returns JSON v2".into(),
                    contracts: vec![AgentHandoffContract {
                        dependent: "T-2".into(),
                        contract: "GET /notes returns JSON v2 (adds tags)".into(),
                    }],
                    ..Default::default()
                },
                &|_: &str| true,
            )
            .unwrap();
        assert_eq!(write.changed, vec![api.id.clone(), ui.id.clone()]);
        let ui_now = store.get(&ui.id).unwrap();
        assert_eq!(
            ui_now.contracts[0].contract,
            "GET /notes returns JSON v2 (adds tags)"
        );
        assert!(ui_now.contracts[0].changed_at.is_some());

        let s_ui = store
            .running_task_sessions()
            .unwrap()
            .into_iter()
            .find(|s| s.session_id == "s-ui")
            .unwrap();
        let notice = store.pending_notice(&s_ui).unwrap();
        assert_eq!(notice.lines.len(), 1, "{notice:?}");
        let text = compose("en", &s_ui.key, &notice.lines).unwrap();
        assert!(
            text.contains(
                "The contract on the edge from T-1 changed: GET /notes returns JSON v2 (adds tags)"
            ),
            "{text}"
        );

        let row = store.agent_get("s-ui", "T-2", &|_: &str| true).unwrap().row;
        assert_eq!(row.contracts[0].blocker, "T-1");
        assert!(row.contracts[0].changed_at.is_some());
    }
}
