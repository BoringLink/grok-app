use super::languages::{language_for_path, parse_file, ParsedFile};
use super::store;
use crate::project_walk;
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

const MAX_FILES: usize = 50_000;
const MAX_FILE_BYTES: u64 = 1024 * 1024;

pub(super) fn build(
    root: &Path,
    _force: bool,
    cancel: &AtomicBool,
    mut progress: impl FnMut(usize, usize, usize, bool),
) -> Result<bool, String> {
    let files = enumerate(root, cancel);
    let truncated = files.truncated;
    let file_paths = files.paths;
    let total = file_paths.len();
    if files.cancelled {
        progress(0, 0, total, true);
        return Ok(true);
    }
    let mut parsed = Vec::new();
    let mut scanned = 0usize;
    file_paths
        .into_iter()
        .take_while(|_| !cancel.load(Ordering::Relaxed))
        .for_each(|(path, metadata)| {
            scanned += 1;
            if let Some(file) = index_file(root, path, metadata) {
                parsed.push(file);
            }
            if scanned.is_multiple_of(200) || scanned == total {
                progress(scanned, parsed.len(), total, false);
            }
        });
    if cancel.load(Ordering::Relaxed) {
        progress(scanned, parsed.len(), total, true);
        return Ok(true);
    }
    if store::replace_index(root, &parsed, truncated, cancel)? {
        progress(scanned, parsed.len(), total, true);
        return Ok(true);
    }
    progress(scanned, parsed.len(), total, false);
    Ok(false)
}

struct WalkResult {
    paths: Vec<(PathBuf, fs::Metadata)>,
    truncated: bool,
    cancelled: bool,
}

fn enumerate(root: &Path, cancel: &AtomicBool) -> WalkResult {
    let mut pending = VecDeque::from([root.to_path_buf()]);
    let mut visited_dirs = HashSet::new();
    let mut paths = Vec::new();
    let mut truncated = false;
    while let Some(directory) = pending.pop_front() {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let Ok(canonical_dir) = directory.canonicalize() else {
            continue;
        };
        if !canonical_dir.starts_with(root) || !visited_dirs.insert(canonical_dir) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&directory) else {
            continue;
        };
        entries.filter_map(Result::ok).for_each(|entry| {
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            // 先检查链接目标，避免项目内符号链接把遍历带出根目录。
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                return;
            };
            if metadata.file_type().is_symlink() {
                let Ok(canonical) = path.canonicalize() else {
                    return;
                };
                if !canonical.starts_with(root) {
                    return;
                }
                if canonical.is_dir() {
                    if !skip_directory(&name) {
                        pending.push_back(path);
                    }
                } else if canonical.is_file() {
                    add_file(path, metadata, &mut paths, &mut truncated);
                }
                return;
            }
            if metadata.is_dir() {
                if !skip_directory(&name) {
                    pending.push_back(path);
                }
            } else if metadata.is_file() {
                add_file(path, metadata, &mut paths, &mut truncated);
            }
        });
        if truncated || cancel.load(Ordering::Relaxed) {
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
    metadata: fs::Metadata,
    paths: &mut Vec<(PathBuf, fs::Metadata)>,
    truncated: &mut bool,
) {
    if paths.len() >= MAX_FILES {
        *truncated = true;
        return;
    }
    paths.push((path, metadata));
}

pub(super) fn refresh_if_changed(root: &Path, relative: &str) -> Result<(), String> {
    let path = root.join(relative);
    let canonical = match path.canonicalize() {
        Ok(path) if path.starts_with(root) && path.is_file() => path,
        _ => return store::replace_file(root, relative, None),
    };
    let metadata = fs::metadata(&canonical).map_err(|_| "project file is unavailable")?;
    let current = store::file_metadata(root, relative)?;
    if current.is_some_and(|(size, mtime)| {
        size == metadata.len() && mtime == crate::project_walk::mtime_ms(&metadata)
    }) {
        return Ok(());
    }
    let indexed = index_file(root, canonical, metadata);
    store::replace_file(root, relative, indexed.as_ref())
}

fn index_file(root: &Path, path: PathBuf, metadata: fs::Metadata) -> Option<ParsedFile> {
    if metadata.len() > MAX_FILE_BYTES || skip_file(path.file_name()?.to_str()?) {
        return None;
    }
    let canonical = path.canonicalize().ok()?;
    if !canonical.starts_with(root) {
        return None;
    }
    let kind = language_for_path(&canonical)?;
    let bytes = fs::read(&canonical).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    let source = std::str::from_utf8(&bytes).ok()?;
    let relative = canonical
        .strip_prefix(root)
        .ok()?
        .to_string_lossy()
        .replace('\\', "/");
    let hash = hex::encode(Sha256::digest(&bytes));
    parse_file(
        root,
        relative,
        kind,
        source,
        bytes.len(),
        crate::project_walk::mtime_ms(&metadata),
        hash,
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
