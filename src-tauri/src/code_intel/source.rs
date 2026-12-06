use cap_std::fs::Dir;
use std::io::Read;
use std::path::{Component, Path};
use std::time::UNIX_EPOCH;

pub(super) const MAX_FILE_BYTES: u64 = 1024 * 1024;

pub(super) struct ProjectFs {
    dir: Dir,
}

pub(super) struct SourceFile {
    pub content: String,
    pub size: usize,
    pub mtime_ms: u64,
    pub is_file: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ReadError {
    Unavailable,
    TooLarge,
    Binary,
    InvalidUtf8,
}

impl ProjectFs {
    pub(super) fn open(root: &Path) -> Result<Self, String> {
        let dir = Dir::open_ambient_dir(root, cap_std::ambient_authority())
            .map_err(|_| "project root is unavailable")?;
        Ok(Self { dir })
    }

    /// 打开操作始终相对项目根目录，避免 canonicalize 与读取之间被 symlink 掉包到根目录外。
    pub(super) fn read_source_limited(&self, relative: &Path) -> Result<SourceFile, ReadError> {
        if !is_project_relative(relative) {
            return Err(ReadError::Unavailable);
        }
        let mut file = self
            .dir
            .open(relative)
            .map_err(|_| ReadError::Unavailable)?;
        let initial_metadata = file.metadata().map_err(|_| ReadError::Unavailable)?;
        if !initial_metadata.is_file() {
            return Err(ReadError::Unavailable);
        }
        if initial_metadata.len() > MAX_FILE_BYTES {
            return Err(ReadError::TooLarge);
        }

        let mut bytes = Vec::with_capacity(initial_metadata.len() as usize);
        file.by_ref()
            .take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| ReadError::Unavailable)?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(ReadError::TooLarge);
        }
        if bytes.contains(&0) {
            return Err(ReadError::Binary);
        }
        let content = String::from_utf8(bytes).map_err(|_| ReadError::InvalidUtf8)?;
        let metadata = file.metadata().map_err(|_| ReadError::Unavailable)?;
        let mtime_ms = metadata
            .modified()
            .ok()
            .and_then(|time| time.into_std().duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or_default();

        Ok(SourceFile {
            size: content.len(),
            content,
            mtime_ms,
            is_file: metadata.is_file(),
        })
    }
}

fn is_project_relative(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && !path.is_absolute()
        && path.components().all(|component| {
            !matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
}
