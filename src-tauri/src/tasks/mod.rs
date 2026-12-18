//! Host-owned project task store (ADR 0009).
//!
//! One SQLite database per project under `{app_data}/tasks/{project_key}.sqlite`
//! — nothing is written into the project folder. The project key is a digest of
//! the canonical project path, so `/repo` and `/repo/` share one store.
//!
//! [`open_project`] is the single entry point for every caller: the Tauri
//! commands below (actor = user) and any later host surface acting for a
//! session. Writes are version-checked transactions ([`store`]); callers emit
//! [`CHANGED_EVENT`] with [`ProjectTasks::changed`] after a committed write.
//!
//! Layout: [`types`] holds the wire types and errors, [`store`] the schema and
//! writes, [`source`] the tracker-source mapping.

pub mod source;
pub mod store;
#[cfg(test)]
mod tests;
pub mod types;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};
use tracing::warn;

use store::TaskStore;
use types::*;

/// Pushed after every committed write: `{ projectKey, projectPath, taskIds }`.
pub const CHANGED_EVENT: &str = "tasks://changed";

/// One connection per store file, shared by every caller in this process.
static STORES: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<TaskStore>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Store identity of a project: `(key, canonical path)`.
pub fn project_key(project_path: &str) -> Result<(String, String), TaskError> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() {
        return Err(TaskError::invalid("projectPath is required"));
    }
    let canonical = std::fs::canonicalize(trimmed)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| trimmed.to_string());
    let normalized = canonical.replace('\\', "/");
    let normalized = normalized.trim_end_matches('/');
    let normalized = if normalized.is_empty() {
        "/"
    } else {
        normalized
    };
    let digest = Sha256::digest(normalized.as_bytes());
    let hex: String = digest[..12].iter().map(|b| format!("{b:02x}")).collect();
    Ok((format!("p-{hex}"), normalized.to_string()))
}

fn store_dir() -> PathBuf {
    crate::paths::app_data_root().join("tasks")
}

/// A project's task store, bound to its identity.
pub struct ProjectTasks {
    pub key: String,
    pub project_path: String,
    store: Arc<Mutex<TaskStore>>,
}

pub fn open_project(project_path: &str) -> Result<ProjectTasks, TaskError> {
    let (key, canonical) = project_key(project_path)?;
    let path = store_dir().join(format!("{key}.sqlite"));
    let store = {
        let mut stores = STORES
            .lock()
            .map_err(|_| TaskError::storage("task store registry poisoned"))?;
        match stores.get(&path) {
            Some(store) if Path::new(&path).is_file() => store.clone(),
            _ => {
                let store = Arc::new(Mutex::new(TaskStore::open(&path)?));
                stores.insert(path, store.clone());
                store
            }
        }
    };
    Ok(ProjectTasks {
        key,
        project_path: canonical,
        store,
    })
}

impl ProjectTasks {
    fn lock(&self) -> Result<MutexGuard<'_, TaskStore>, TaskError> {
        self.store
            .lock()
            .map_err(|_| TaskError::storage("task store poisoned"))
    }

    pub fn list(&self) -> Result<TaskList, TaskError> {
        Ok(TaskList {
            project_key: self.key.clone(),
            project_path: self.project_path.clone(),
            tasks: self.lock()?.list()?,
        })
    }

    pub fn create(&self, actor: &Actor, input: NewTask) -> Result<Task, TaskError> {
        self.lock()?.create(actor, input)
    }

    pub fn update(
        &self,
        actor: &Actor,
        id: &str,
        expected_version: i64,
        patch: TaskPatch,
    ) -> Result<Task, TaskError> {
        self.lock()?.update(actor, id, expected_version, patch)
    }

    pub fn delete(&self, actor: &Actor, id: &str, expected_version: i64) -> Result<(), TaskError> {
        self.lock()?.delete(actor, id, expected_version)
    }

    pub fn history(&self, id: &str) -> Result<Vec<HistoryEntry>, TaskError> {
        self.lock()?.history(id)
    }

    pub fn changed(&self, task_ids: Vec<String>) -> TasksChanged {
        TasksChanged {
            project_key: self.key.clone(),
            project_path: self.project_path.clone(),
            task_ids,
        }
    }
}

pub fn emit_changed(app: &AppHandle, change: &TasksChanged) {
    if let Err(error) = app.emit(CHANGED_EVENT, change) {
        warn!("tasks changed emit failed: {error}");
    }
}

/// SQLite calls block; keep them off the async runtime's worker threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, TaskError> + Send + 'static,
) -> Result<T, TaskError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(TaskError::storage)?
}

#[tauri::command]
pub async fn tasks_list(project_path: String) -> Result<TaskList, TaskError> {
    blocking(move || open_project(&project_path)?.list()).await
}

#[tauri::command]
pub async fn tasks_create(
    app: AppHandle,
    project_path: String,
    input: NewTask,
) -> Result<Task, TaskError> {
    let (task, change) = blocking(move || {
        let tasks = open_project(&project_path)?;
        let task = tasks.create(&Actor::User, input)?;
        let change = tasks.changed(vec![task.id.clone()]);
        Ok((task, change))
    })
    .await?;
    emit_changed(&app, &change);
    Ok(task)
}

#[tauri::command]
pub async fn tasks_update(
    app: AppHandle,
    project_path: String,
    id: String,
    expected_version: i64,
    patch: TaskPatch,
) -> Result<Task, TaskError> {
    let (task, change) = blocking(move || {
        let tasks = open_project(&project_path)?;
        let task = tasks.update(&Actor::User, &id, expected_version, patch)?;
        // A patch that changes nothing commits nothing, so there is nothing to announce.
        let change =
            (task.version != expected_version).then(|| tasks.changed(vec![task.id.clone()]));
        Ok((task, change))
    })
    .await?;
    if let Some(change) = change {
        emit_changed(&app, &change);
    }
    Ok(task)
}

#[tauri::command]
pub async fn tasks_delete(
    app: AppHandle,
    project_path: String,
    id: String,
    expected_version: i64,
) -> Result<(), TaskError> {
    let change = blocking(move || {
        let tasks = open_project(&project_path)?;
        tasks.delete(&Actor::User, &id, expected_version)?;
        Ok(tasks.changed(vec![id]))
    })
    .await?;
    emit_changed(&app, &change);
    Ok(())
}

#[tauri::command]
pub async fn tasks_history(
    project_path: String,
    id: String,
) -> Result<Vec<HistoryEntry>, TaskError> {
    blocking(move || open_project(&project_path)?.history(&id)).await
}
