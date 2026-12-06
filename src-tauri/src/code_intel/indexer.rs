use super::languages::{language_for_path, ParsedFile};
use super::source::{ProjectFs, MAX_FILE_BYTES};
use super::store;
use crate::project_walk;
use ignore::WalkBuilder;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

const MAX_FILES: usize = 50_000;
const PARSE_BATCH_SIZE: usize = 200;
const PARSE_BATCH_INTERVAL: Duration = Duration::from_secs(2);

pub(super) fn build(
    root: &Path,
    _force: bool,
    cancel: &AtomicBool,
    mut progress: impl FnMut(usize, usize, usize, bool),
) -> Result<bool, String> {
    let project_fs = ProjectFs::open(root)?;
    let files = enumerate(root, cancel);
    let truncated = files.truncated;
    let file_paths = files.paths;
    let total = file_paths.len();
    if files.cancelled || cancel.load(Ordering::Relaxed) {
        progress(0, 0, total, true);
        return Ok(true);
    }
    let ts_config = super::languages::TypeScriptConfig::load(root);
    store::begin_index_replacement(root)?;
    let worker_count = thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(2)
        .clamp(2, 4);
    let build_result = thread::scope(|scope| -> Result<(usize, usize, bool), String> {
        // 有界结果队列提供背压，解析 worker 不会把整份项目的 AST 留在内存。
        let (sender, receiver) = mpsc::sync_channel::<Option<ParsedFile>>(worker_count * 2);
        let next_path = Arc::new(AtomicUsize::new(0));
        let workers = (0..worker_count).try_for_each(|worker| {
            let sender = sender.clone();
            let paths = &file_paths;
            let next_path = Arc::clone(&next_path);
            let ts_config = &ts_config;
            let project_fs = &project_fs;
            thread::Builder::new()
                .name(format!("code-intel-parser-{worker}"))
                .spawn_scoped(scope, move || loop {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let index = next_path.fetch_add(1, Ordering::Relaxed);
                    let Some(path) = paths.get(index) else {
                        break;
                    };
                    if sender
                        .send(index_file(root, project_fs, path.clone(), ts_config))
                        .is_err()
                    {
                        break;
                    }
                })
                .map(|_| ())
                .map_err(|_| "unable to start code index parser".to_string())
        });
        drop(sender);
        workers?;

        let mut batch = Vec::with_capacity(PARSE_BATCH_SIZE);
        let mut scanned = 0usize;
        let mut indexed = 0usize;
        let mut last_commit = Instant::now();
        let mut cancelled = false;
        for file in receiver {
            if cancel.load(Ordering::Relaxed) {
                cancelled = true;
                break;
            }
            scanned += 1;
            if let Some(file) = file {
                indexed += 1;
                batch.push(file);
            }
            if !batch.is_empty()
                && (batch.len() >= PARSE_BATCH_SIZE
                    || last_commit.elapsed() >= PARSE_BATCH_INTERVAL)
            {
                if store::append_index_batch(root, &batch, cancel)? {
                    cancelled = true;
                    break;
                }
                batch.clear();
                last_commit = Instant::now();
            }
            if scanned.is_multiple_of(PARSE_BATCH_SIZE) {
                progress(scanned, indexed, total, false);
            }
        }
        if cancelled || cancel.load(Ordering::Relaxed) {
            return Ok((scanned, indexed, true));
        }
        if !batch.is_empty() && store::append_index_batch(root, &batch, cancel)? {
            return Ok((scanned, indexed, true));
        }
        let cancelled = store::finish_index_replacement(root, truncated, cancel)?;
        Ok((scanned, indexed, cancelled))
    });

    match build_result {
        Ok((scanned, indexed, true)) => {
            store::abort_index_replacement(root)?;
            progress(scanned, indexed, total, true);
            Ok(true)
        }
        Ok((scanned, indexed, false)) => {
            progress(scanned, indexed, total, false);
            Ok(false)
        }
        Err(error) => {
            if let Err(cleanup_error) = store::abort_index_replacement(root) {
                tracing::error!(error = %cleanup_error, "unable to discard code index staging tables");
            }
            Err(error)
        }
    }
}

struct WalkResult {
    paths: Vec<PathBuf>,
    truncated: bool,
    cancelled: bool,
}

fn enumerate(root: &Path, cancel: &AtomicBool) -> WalkResult {
    let mut walker = WalkBuilder::new(root)
        .hidden(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            match entry.file_type() {
                Some(file_type) if file_type.is_dir() => {
                    !skip_directory(&entry.file_name().to_string_lossy())
                }
                _ => true,
            }
        })
        .build();
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    let mut truncated = false;
    for entry in &mut walker {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                tracing::warn!(error = %error, "code intelligence file enumeration skipped an entry");
                continue;
            }
        };
        if entry.depth() == 0 {
            continue;
        }
        let path = entry.path();
        if entry.path_is_symlink() {
            let Ok(canonical) = path.canonicalize() else {
                continue;
            };
            if !canonical.starts_with(root) {
                continue;
            }
            let Ok(metadata) = fs::metadata(&canonical) else {
                continue;
            };
            if metadata.is_file() {
                add_file(canonical, &mut paths, &mut seen, &mut truncated);
            }
        } else if entry
            .file_type()
            .is_some_and(|file_type| file_type.is_file())
        {
            let Ok(canonical) = path.canonicalize() else {
                continue;
            };
            if canonical.starts_with(root) {
                add_file(canonical, &mut paths, &mut seen, &mut truncated);
            }
        }
        if truncated {
            break;
        }
    }
    WalkResult {
        paths,
        truncated,
        cancelled: cancel.load(Ordering::Relaxed),
    }
}

fn skip_directory(name: &str) -> bool {
    name.starts_with('.') || project_walk::skip_dir_name(name)
}

fn add_file(
    path: PathBuf,
    paths: &mut Vec<PathBuf>,
    seen: &mut HashSet<PathBuf>,
    truncated: &mut bool,
) {
    if !seen.insert(path.clone()) {
        return;
    }
    if paths.len() >= MAX_FILES {
        *truncated = true;
        return;
    }
    paths.push(path);
}

pub(super) fn refresh_if_changed(root: &Path, relative: &str) -> Result<(), String> {
    let project_fs = ProjectFs::open(root)?;
    let path = root.join(relative);
    let canonical = match path.canonicalize() {
        Ok(path) if path.starts_with(root) => path,
        _ => return store::replace_file(root, relative, None),
    };
    let relative_path = canonical
        .strip_prefix(root)
        .map_err(|_| "project file is unavailable")?;
    let Some(file_name) = canonical.file_name().and_then(|name| name.to_str()) else {
        return store::replace_file(root, relative, None);
    };
    if skip_file(file_name) {
        return store::replace_file(root, relative, None);
    }
    let Ok(source) = project_fs.read_source_limited(relative_path) else {
        return store::replace_file(root, relative, None);
    };
    if !source.is_file {
        return store::replace_file(root, relative, None);
    }
    let current = store::file_metadata(root, relative)?;
    if current.is_some_and(|(size, mtime)| size == source.size as u64 && mtime == source.mtime_ms) {
        return Ok(());
    }
    let ts_config = super::languages::TypeScriptConfig::load(root);
    let indexed = index_opened_file(root, canonical, source, &ts_config);
    store::replace_file(root, relative, indexed.as_ref())
}

fn index_file(
    root: &Path,
    project_fs: &ProjectFs,
    canonical: PathBuf,
    ts_config: &super::languages::TypeScriptConfig,
) -> Option<ParsedFile> {
    if !canonical.starts_with(root) || skip_file(canonical.file_name()?.to_str()?) {
        return None;
    }
    let relative = canonical.strip_prefix(root).ok()?;
    let source = project_fs.read_source_limited(relative).ok()?;
    index_opened_file(root, canonical, source, ts_config)
}

fn index_opened_file(
    root: &Path,
    canonical: PathBuf,
    source_file: super::source::SourceFile,
    ts_config: &super::languages::TypeScriptConfig,
) -> Option<ParsedFile> {
    if !source_file.is_file || source_file.size as u64 > MAX_FILE_BYTES {
        return None;
    }
    let kind = language_for_path(&canonical)?;
    let source = source_file.content;
    let relative = canonical
        .strip_prefix(root)
        .ok()?
        .to_string_lossy()
        .replace('\\', "/");
    let hash = hex::encode(Sha256::digest(source.as_bytes()));
    super::languages::parse_file_with_config(
        root,
        relative,
        kind,
        &source,
        super::languages::FileMetadata {
            size: source.len(),
            mtime_ms: source_file.mtime_ms,
            content_hash: hash,
        },
        ts_config,
    )
    .ok()
}

fn skip_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".min.js")
        || lower.ends_with(".map")
        || matches!(
            lower.as_str(),
            "package-lock.json"
                | "yarn.lock"
                | "pnpm-lock.yaml"
                | "bun.lock"
                | "bun.lockb"
                | "cargo.lock"
                | "go.sum"
                | "pipfile.lock"
                | "poetry.lock"
        )
}
