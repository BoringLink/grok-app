use super::now_ms;
use super::store;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const RETENTION_MS: u64 = 90 * 24 * 60 * 60 * 1000;

pub(super) fn cleanup_stores() {
    let Ok(paths) = store::all_database_paths() else {
        tracing::warn!("unable to list code intelligence databases for cleanup");
        return;
    };
    let mut records = paths
        .into_iter()
        .filter_map(|path| match store::cleanup_metadata(&path) {
            Some((root, last_access, size)) => {
                Some((path, PathBuf::from(root), last_access, size))
            }
            None => {
                tracing::warn!(path = %path.display(), "removing unreadable code intelligence database");
                remove_database(&path);
                None
            }
        })
        .collect::<Vec<_>>();
    let now = now_ms();
    let mut keep_by_root: HashMap<PathBuf, (usize, u64)> = HashMap::new();
    records
        .iter()
        .enumerate()
        .for_each(|(index, (_, root, accessed, _))| {
            if root.is_dir() && now.saturating_sub(*accessed) <= RETENTION_MS {
                keep_by_root
                    .entry(root.clone())
                    .and_modify(|current| {
                        if *accessed > current.1 {
                            *current = (index, *accessed);
                        }
                    })
                    .or_insert((index, *accessed));
            }
        });

    let mut retained = Vec::new();
    records.drain(..).enumerate().for_each(|(index, record)| {
        let (path, root, accessed, size) = record;
        let stale = !root.is_dir() || now.saturating_sub(accessed) > RETENTION_MS;
        let duplicate = keep_by_root
            .get(&root)
            .is_some_and(|(keep, _)| *keep != index);
        if stale || duplicate {
            remove_database(&path);
        } else {
            retained.push((path, accessed, size));
        }
    });

    let total = retained.iter().map(|(_, _, size)| *size).sum::<u64>();
    let limit = store::database_limit_bytes();
    if total <= limit {
        return;
    }
    let target = limit * 80 / 100;
    retained.sort_by_key(|(_, accessed, _)| *accessed);
    let mut remaining = total;
    retained.into_iter().for_each(|(path, _, size)| {
        if remaining > target {
            remove_database(&path);
            remaining = remaining.saturating_sub(size);
        }
    });
}

fn remove_database(path: &Path) {
    [path.to_path_buf(), sidecar(path, "-wal"), sidecar(path, "-shm")]
        .into_iter()
        .for_each(|file| {
            if let Err(error) = std::fs::remove_file(&file) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(path = %file.display(), error = %error, "unable to remove stale code intelligence database");
                }
            }
        });
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(suffix);
    PathBuf::from(value)
}
