mod cleanup;
mod indexer;
mod languages;
mod resolve;
mod source;
mod store;

#[cfg(test)]
mod bench;
#[cfg(test)]
mod tests;

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

pub(crate) const SCHEMA_VERSION: i64 = 1;
const INDEX_TTL_MS: u64 = 10 * 60 * 1000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatusDto {
    project_path: String,
    root: String,
    db_path: String,
    schema_version: i64,
    indexed_files: usize,
    symbol_count: usize,
    import_count: usize,
    last_build_ms: u64,
    last_access_ms: u64,
    building: bool,
    truncated: bool,
    languages: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SymbolNode {
    name: String,
    kind: String,
    line: u32,
    column: u32,
    end_line: u32,
    end_column: u32,
    exported: bool,
    children: Vec<SymbolNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutlineDto {
    path: String,
    symbols: Vec<SymbolNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceSymbolDto {
    name: String,
    kind: String,
    path: String,
    line: u32,
    column: u32,
    end_line: u32,
    end_column: u32,
    exported: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceSymbolsDto {
    symbols: Vec<WorkspaceSymbolDto>,
    building: bool,
    truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Location {
    path: String,
    line: u32,
    column: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Confidence {
    Exact,
    Import,
    NameMatch,
    Ambiguous,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DefinitionDto {
    locations: Vec<Location>,
    confidence: Confidence,
    source: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReferencesDto {
    symbol: String,
    locations: Vec<Location>,
    truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DependencyNode {
    path: String,
    language: String,
    kind: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DependencyEdge {
    from_path: String,
    to_path: Option<String>,
    specifier: String,
    kind: String,
    line: u32,
    resolved: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DependencyTreeDto {
    root: String,
    nodes: Vec<DependencyNode>,
    edges: Vec<DependencyEdge>,
    truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressPayload {
    project_path: String,
    phase: &'static str,
    scanned_files: usize,
    indexed_files: usize,
    total_estimate: Option<usize>,
    cancelled: bool,
}

#[derive(Default)]
struct BuildRegistry {
    active: HashMap<PathBuf, Arc<AtomicBool>>,
    pending: HashSet<PathBuf>,
}

fn build_registry() -> &'static Mutex<BuildRegistry> {
    static REGISTRY: OnceLock<Mutex<BuildRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(BuildRegistry::default()))
}

fn building(root: &Path) -> bool {
    build_registry()
        .lock()
        .map(|registry| registry.active.contains_key(root))
        .unwrap_or(false)
}

fn cancel_other_builds(root: &Path) {
    if let Ok(registry) = build_registry().lock() {
        registry
            .active
            .iter()
            .filter(|(active_root, _)| active_root.as_path() != root)
            .for_each(|(_, cancel)| cancel.store(true, Ordering::Relaxed));
    }
}

fn cancel_build(root: &Path) -> Result<(), String> {
    let mut registry = build_registry()
        .lock()
        .map_err(|_| "code intelligence build state unavailable")?;
    registry.pending.remove(root);
    if let Some(cancel) = registry.active.get(root) {
        cancel.store(true, Ordering::Relaxed);
    }
    Ok(())
}

fn start_build(root: PathBuf, app: AppHandle, force: bool) -> bool {
    let Ok(mut registry) = build_registry().lock() else {
        tracing::error!("code intelligence build state lock poisoned");
        return false;
    };
    registry
        .active
        .iter()
        .filter(|(active_root, _)| active_root.as_path() != root)
        .for_each(|(_, cancel)| cancel.store(true, Ordering::Relaxed));
    if let Some(cancel) = registry.active.get(&root).cloned() {
        if force {
            cancel.store(true, Ordering::Relaxed);
            registry.pending.insert(root);
        }
        return true;
    }
    let cancel = Arc::new(AtomicBool::new(false));
    registry.active.insert(root.clone(), cancel.clone());
    drop(registry);

    let spawn_root = root.clone();
    let result = std::thread::Builder::new()
        .name("code-intel-indexer".into())
        .spawn(move || {
            let mut force = force;
            loop {
                let progress_app = app.clone();
                let result = indexer::build(
                    &spawn_root,
                    force,
                    &cancel,
                    |scanned, indexed, total, cancelled| {
                        let payload = ProgressPayload {
                            project_path: spawn_root.to_string_lossy().into_owned(),
                            phase: if cancelled { "cancelled" } else { "indexing" },
                            scanned_files: scanned,
                            indexed_files: indexed,
                            total_estimate: Some(total),
                            cancelled,
                        };
                        let _ = progress_app.emit("code-intel://index-progress", payload);
                    },
                );
                match result {
                    Ok(true) => tracing::debug!("code intelligence build cancelled"),
                    Ok(false) => {}
                    Err(error) => {
                        tracing::error!(error = %error, "code intelligence indexing failed")
                    }
                }
                if !finish_or_repeat(&spawn_root) {
                    break;
                }
                force = true;
            }
        });
    if let Err(error) = result {
        clear_build(&root);
        tracing::error!(error = %error, "unable to start code intelligence indexer");
        return false;
    }
    true
}

fn clear_build(root: &Path) {
    if let Ok(mut registry) = build_registry().lock() {
        registry.active.remove(root);
        registry.pending.remove(root);
    }
}

fn finish_or_repeat(root: &Path) -> bool {
    let Ok(mut registry) = build_registry().lock() else {
        tracing::error!("code intelligence build state lock poisoned");
        return false;
    };
    if registry.pending.remove(root) {
        if let Some(cancel) = registry.active.get(root) {
            cancel.store(false, Ordering::Relaxed);
        }
        true
    } else {
        registry.active.remove(root);
        false
    }
}

fn validate_root(raw: &str) -> Result<PathBuf, String> {
    let requested = Path::new(raw);
    if !requested.is_absolute() {
        return Err("project root must be an absolute path".into());
    }
    let root = requested
        .canonicalize()
        .map_err(|_| "project root is unavailable".to_string())?;
    if !root.is_dir() {
        return Err("project root must be a directory".into());
    }
    if crate::project_walk::is_protected_scan_root(&root) {
        return Err("code intelligence is disabled for protected home folders".into());
    }
    Ok(root)
}

fn status_for(root: &Path, building: bool) -> Result<StatusDto, String> {
    let snapshot = store::status(root)?;
    Ok(StatusDto {
        project_path: root.to_string_lossy().into_owned(),
        root: root.to_string_lossy().into_owned(),
        db_path: store::database_path(root).to_string_lossy().into_owned(),
        schema_version: SCHEMA_VERSION,
        indexed_files: snapshot.indexed_files,
        symbol_count: snapshot.symbol_count,
        import_count: snapshot.import_count,
        last_build_ms: snapshot.last_build_ms,
        last_access_ms: snapshot.last_access_ms,
        building,
        truncated: snapshot.truncated,
        languages: snapshot.languages,
    })
}

// Every code-intel query parses source and touches SQLite. Tauri runs plain
// `fn` commands on the UI thread, where a tree-sitter parse of a large file
// freezes the whole window for seconds in debug builds, so all of these hop to
// the blocking pool.

#[tauri::command]
pub(crate) async fn code_intel_status(
    app: AppHandle,
    project_path: String,
) -> Result<StatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&project_path)?;
        cancel_other_builds(&root);
        store::prepare(&root)?;
        let current = building(&root);
        let snapshot = store::status(&root)?;
        if !current
            && ((snapshot.indexed_files == 0 && snapshot.last_build_ms == 0)
                || now_ms().saturating_sub(snapshot.last_build_ms) >= INDEX_TTL_MS)
        {
            start_build(root.clone(), app, false);
        }
        status_for(&root, building(&root))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn code_intel_reindex(
    app: AppHandle,
    project_path: String,
) -> Result<StatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&project_path)?;
        store::prepare(&root)?;
        let started = start_build(root.clone(), app, true);
        status_for(&root, started || building(&root))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn code_intel_cancel(project_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&project_path)?;
        cancel_build(&root)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn code_intel_outline(
    app: AppHandle,
    project_path: String,
    path: String,
) -> Result<OutlineDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&project_path)?;
        let relative = resolve::validate_project_path(&root, &path)?;
        ensure_index(&root, app, &relative)?;
        resolve::outline(&root, relative)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn code_intel_workspace_symbols(
    app: AppHandle,
    project_path: String,
    query: String,
    limit: Option<usize>,
) -> Result<WorkspaceSymbolsDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&project_path)?;
        let query = query.trim().to_owned();
        if query.chars().count() > 200 {
            return Err("workspace symbol query is too long".into());
        }
        cancel_other_builds(&root);
        store::prepare(&root)?;
        let snapshot = store::status(&root)?;
        let current = building(&root);
        if !current
            && ((snapshot.indexed_files == 0 && snapshot.last_build_ms == 0)
                || now_ms().saturating_sub(snapshot.last_build_ms) >= INDEX_TTL_MS)
        {
            start_build(root.clone(), app, false);
        }
        let (symbols, truncated) = store::workspace_symbols(&root, &query, limit.unwrap_or(100))?;
        Ok(WorkspaceSymbolsDto {
            symbols: symbols
                .into_iter()
                .map(|symbol| WorkspaceSymbolDto {
                    name: symbol.name,
                    kind: symbol.kind,
                    path: symbol.path,
                    line: symbol.line,
                    column: symbol.column,
                    end_line: symbol.end_line,
                    end_column: symbol.end_column,
                    exported: symbol.exported,
                })
                .collect(),
            building: building(&root),
            truncated: truncated || snapshot.truncated,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn code_intel_definition(
    app: AppHandle,
    project_path: String,
    path: String,
    line: u32,
    column: u32,
    text: Option<String>,
) -> Result<DefinitionDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&project_path)?;
        let relative = resolve::validate_project_path(&root, &path)?;
        ensure_index(&root, app, &relative)?;
        resolve::definition(&root, relative, line, column, text.as_deref())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn code_intel_references(
    app: AppHandle,
    project_path: String,
    path: String,
    line: u32,
    column: u32,
) -> Result<ReferencesDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&project_path)?;
        let relative = resolve::validate_project_path(&root, &path)?;
        ensure_index(&root, app, &relative)?;
        resolve::references(&root, relative, line, column)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn code_intel_dependency_tree(
    app: AppHandle,
    project_path: String,
    path: String,
    depth: usize,
    direction: String,
) -> Result<DependencyTreeDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = validate_root(&project_path)?;
        let relative = resolve::validate_project_path(&root, &path)?;
        ensure_index(&root, app, &relative)?;
        resolve::dependency_tree(&root, relative, depth.clamp(1, 3), &direction)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn ensure_index(root: &Path, app: AppHandle, relative: &str) -> Result<(), String> {
    cancel_other_builds(root);
    store::prepare(root)?;
    let snapshot = store::status(root)?;
    if snapshot.indexed_files == 0 && snapshot.last_build_ms == 0 && !building(root) {
        start_build(root.to_path_buf(), app, false);
    }
    if !building(root) {
        indexer::refresh_if_changed(root, relative)?;
    }
    Ok(())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(crate) fn startup_cleanup() {
    cleanup::cleanup_stores();
}
