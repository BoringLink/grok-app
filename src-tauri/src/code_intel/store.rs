use super::{now_ms, SCHEMA_VERSION};
use crate::code_intel::languages::{ParsedFile, SymbolRecord};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

const DB_LIMIT_BYTES: u64 = 1024 * 1024 * 1024;

#[derive(Clone, Copy)]
struct IndexTables {
    files: &'static str,
    symbols: &'static str,
    imports: &'static str,
}

const LIVE_TABLES: IndexTables = IndexTables {
    files: "files",
    symbols: "symbols",
    imports: "imports",
};
const BUILD_TABLES: IndexTables = IndexTables {
    files: "files_build",
    symbols: "symbols_build",
    imports: "imports_build",
};

#[derive(Debug, Default)]
pub(super) struct Snapshot {
    pub indexed_files: usize,
    pub symbol_count: usize,
    pub import_count: usize,
    pub last_build_ms: u64,
    pub last_access_ms: u64,
    pub truncated: bool,
    pub languages: Vec<String>,
}

#[derive(Debug, Clone)]
pub(super) struct StoredSymbol {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub container: Option<String>,
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
    pub exported: bool,
}

#[derive(Debug, Clone)]
pub(super) struct StoredImport {
    pub from_path: String,
    pub specifier: String,
    pub resolved_path: Option<String>,
    pub kind: String,
    pub line: u32,
    pub names: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub(super) struct StoredFile {
    pub path: String,
    pub language: String,
}

pub(super) fn database_path(root: &Path) -> PathBuf {
    let digest = Sha256::digest(root.to_string_lossy().as_bytes());
    crate::paths::app_data_root()
        .join("code-intel")
        .join(format!("{}.sqlite", hex::encode(digest)))
}

fn open(root: &Path) -> Result<Connection, String> {
    static CHECKED_DATABASES: std::sync::OnceLock<std::sync::Mutex<HashSet<PathBuf>>> =
        std::sync::OnceLock::new();
    let checked_databases = CHECKED_DATABASES.get_or_init(|| std::sync::Mutex::new(HashSet::new()));
    let path = database_path(root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "unable to create code index directory")?;
    }
    let mut checked = checked_databases
        .lock()
        .map_err(|_| "code index validation state unavailable")?;
    let validate_integrity = !checked.contains(&path);
    let result = match open_initialized(&path, root, validate_integrity) {
        Err(error) if error == "corrupt code index" => {
            remove_corrupt_database(&path)?;
            open_initialized(&path, root, true)
        }
        result => result,
    }?;
    checked.insert(path);
    Ok(result)
}

fn open_initialized(
    path: &Path,
    root: &Path,
    validate_integrity: bool,
) -> Result<Connection, String> {
    let mut connection = Connection::open(path).map_err(|error| {
        if is_corrupt_error(&error.to_string()) {
            "corrupt code index"
        } else {
            "unable to open code index"
        }
    })?;
    connection
        .busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|_| "unable to configure code index")?;
    if validate_integrity {
        let integrity =
            connection.query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0));
        match integrity {
            Ok(result) if result == "ok" => {}
            Ok(_) => return Err("corrupt code index".into()),
            Err(error) if is_corrupt_error(&error.to_string()) => {
                return Err("corrupt code index".into())
            }
            Err(_) => return Err("unable to verify code index".into()),
        }
    }
    connection
        .pragma_update(None, "journal_mode", "WAL")
        .map_err(|_| "unable to enable code index WAL")?;
    initialize(&mut connection, root)?;
    Ok(connection)
}

fn is_corrupt_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("malformed") || lower.contains("not a database") || lower.contains("corrupt")
}

fn remove_corrupt_database(path: &Path) -> Result<(), String> {
    [
        path.to_path_buf(),
        sidecar_path(path, "-wal"),
        sidecar_path(path, "-shm"),
    ]
    .into_iter()
    .try_for_each(|file| match std::fs::remove_file(file) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("unable to remove corrupt code index".to_string()),
    })
}

fn initialize(connection: &mut Connection, root: &Path) -> Result<(), String> {
    let has_meta: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta')",
            [],
            |row| row.get(0),
        )
        .map_err(|_| "unable to inspect code index")?;
    let version = if has_meta {
        connection
            .query_row(
                "SELECT value FROM meta WHERE key='schema_version'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|_| "unable to read code index version")?
            .and_then(|value| value.parse::<i64>().ok())
    } else {
        None
    };
    if version == Some(SCHEMA_VERSION) {
        return Ok(());
    }

    let tx = connection
        .transaction()
        .map_err(|_| "unable to migrate code index")?;
    tx.execute_batch(
        "DROP TABLE IF EXISTS imports;
         DROP TABLE IF EXISTS symbols;
         DROP TABLE IF EXISTS files;
         DROP TABLE IF EXISTS meta;
         CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE files (
           path TEXT PRIMARY KEY,
           language TEXT NOT NULL,
           size INTEGER NOT NULL,
           mtime_ms INTEGER NOT NULL,
           content_hash TEXT NOT NULL,
           parsed_at_ms INTEGER NOT NULL,
           symbol_count INTEGER NOT NULL,
           import_count INTEGER NOT NULL
         );
         CREATE TABLE symbols (
           id INTEGER PRIMARY KEY,
           path TEXT NOT NULL,
           name TEXT NOT NULL,
           kind TEXT NOT NULL,
           container TEXT,
           start_line INTEGER NOT NULL,
           start_col INTEGER NOT NULL,
           end_line INTEGER NOT NULL,
           end_col INTEGER NOT NULL,
           exported INTEGER NOT NULL DEFAULT 0
         );
         CREATE INDEX symbols_name ON symbols(name COLLATE NOCASE);
         CREATE INDEX symbols_path ON symbols(path, start_line);
         CREATE TABLE imports (
           id INTEGER PRIMARY KEY,
           from_path TEXT NOT NULL,
           specifier TEXT NOT NULL,
           resolved_path TEXT,
           kind TEXT NOT NULL,
           line INTEGER NOT NULL,
           names TEXT NOT NULL
         );
         CREATE INDEX imports_from ON imports(from_path);
         CREATE INDEX imports_resolved ON imports(resolved_path);",
    )
    .map_err(|_| "unable to initialize code index")?;
    tx.execute(
        "INSERT INTO meta(key, value) VALUES ('schema_version', ?1)",
        [SCHEMA_VERSION.to_string()],
    )
    .map_err(|_| "unable to initialize code index version")?;
    tx.execute(
        "INSERT INTO meta(key, value) VALUES ('root', ?1)",
        [root.to_string_lossy().as_ref()],
    )
    .map_err(|_| "unable to record code index root")?;
    tx.execute(
        "INSERT INTO meta(key, value) VALUES ('last_build_ms', '0'), ('last_access_ms', '0'), ('truncated', 'false')",
        [],
    )
    .map_err(|_| "unable to initialize code index metadata")?;
    tx.commit()
        .map_err(|_| "unable to commit code index schema")?;
    Ok(())
}

pub(super) fn prepare(root: &Path) -> Result<(), String> {
    open(root).map(drop)
}

pub(super) fn status(root: &Path) -> Result<Snapshot, String> {
    let connection = open(root)?;
    touch_connection(&connection)?;
    let indexed_files = count(&connection, "files")?;
    let symbol_count = count(&connection, "symbols")?;
    let import_count = count(&connection, "imports")?;
    let last_build_ms = read_meta(&connection, "last_build_ms")?
        .and_then(|value| value.parse().ok())
        .unwrap_or_default();
    let last_access_ms = read_meta(&connection, "last_access_ms")?
        .and_then(|value| value.parse().ok())
        .unwrap_or_default();
    let truncated = read_meta(&connection, "truncated")?.is_some_and(|value| value == "true");
    let mut statement = connection
        .prepare("SELECT DISTINCT language FROM files ORDER BY language")
        .map_err(|_| "unable to query code index languages")?;
    let languages = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| "unable to query code index languages")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "unable to read code index languages")?;
    Ok(Snapshot {
        indexed_files,
        symbol_count,
        import_count,
        last_build_ms,
        last_access_ms,
        truncated,
        languages,
    })
}

fn count(connection: &Connection, table: &str) -> Result<usize, String> {
    let query = match table {
        "files" => "SELECT COUNT(*) FROM files",
        "symbols" => "SELECT COUNT(*) FROM symbols",
        "imports" => "SELECT COUNT(*) FROM imports",
        _ => return Err("unsupported code index table".into()),
    };
    connection
        .query_row(query, [], |row| row.get::<_, i64>(0))
        .map(|value| value as usize)
        .map_err(|_| "unable to query code index counts".into())
}

fn read_meta(connection: &Connection, key: &str) -> Result<Option<String>, String> {
    connection
        .query_row("SELECT value FROM meta WHERE key=?1", [key], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|_| "unable to read code index metadata".into())
}

fn touch_connection(connection: &Connection) -> Result<(), String> {
    connection
        .execute(
            "UPDATE meta SET value=?1 WHERE key='last_access_ms'",
            [now_ms().to_string()],
        )
        .map(|_| ())
        .map_err(|_| "unable to update code index access time".into())
}

pub(super) fn touch(root: &Path) -> Result<(), String> {
    let connection = open(root)?;
    touch_connection(&connection)
}

// 暂存表保留上一份完整索引，直到最终事务原子切换。
pub(super) fn begin_index_replacement(root: &Path) -> Result<(), String> {
    let mut connection = open(root)?;
    let tx = connection
        .transaction()
        .map_err(|_| "unable to start code index transaction")?;
    tx.execute_batch(
        "DROP TABLE IF EXISTS imports_build;
         DROP TABLE IF EXISTS symbols_build;
         DROP TABLE IF EXISTS files_build;
         CREATE TABLE files_build (
           path TEXT PRIMARY KEY,
           language TEXT NOT NULL,
           size INTEGER NOT NULL,
           mtime_ms INTEGER NOT NULL,
           content_hash TEXT NOT NULL,
           parsed_at_ms INTEGER NOT NULL,
           symbol_count INTEGER NOT NULL,
           import_count INTEGER NOT NULL
         );
         CREATE TABLE symbols_build (
           id INTEGER PRIMARY KEY,
           path TEXT NOT NULL,
           name TEXT NOT NULL,
           kind TEXT NOT NULL,
           container TEXT,
           start_line INTEGER NOT NULL,
           start_col INTEGER NOT NULL,
           end_line INTEGER NOT NULL,
           end_col INTEGER NOT NULL,
           exported INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE imports_build (
           id INTEGER PRIMARY KEY,
           from_path TEXT NOT NULL,
           specifier TEXT NOT NULL,
           resolved_path TEXT,
           kind TEXT NOT NULL,
           line INTEGER NOT NULL,
           names TEXT NOT NULL
         );",
    )
    .map_err(|_| "unable to create code index staging tables")?;
    tx.commit()
        .map_err(|_| "unable to commit code index staging tables")?;
    Ok(())
}

pub(super) fn append_index_batch(
    root: &Path,
    parsed: &[ParsedFile],
    cancel: &AtomicBool,
) -> Result<bool, String> {
    if cancel.load(Ordering::Relaxed) {
        return Ok(true);
    }
    let mut connection = open(root)?;
    let tx = connection
        .transaction()
        .map_err(|_| "unable to start code index batch")?;
    parsed
        .iter()
        .try_for_each(|file| insert_file_into(&tx, file, BUILD_TABLES))?;
    if cancel.load(Ordering::Relaxed) {
        return Ok(true);
    }
    tx.commit()
        .map_err(|_| "unable to commit code index batch")?;
    Ok(false)
}

pub(super) fn finish_index_replacement(
    root: &Path,
    truncated: bool,
    cancel: &AtomicBool,
) -> Result<bool, String> {
    if cancel.load(Ordering::Relaxed) {
        return Ok(true);
    }
    let mut connection = open(root)?;
    let tx = connection
        .transaction()
        .map_err(|_| "unable to start code index replacement")?;
    if cancel.load(Ordering::Relaxed) {
        return Ok(true);
    }
    tx.execute_batch(
        "DROP TABLE imports;
         DROP TABLE symbols;
         DROP TABLE files;
         ALTER TABLE files_build RENAME TO files;
         ALTER TABLE symbols_build RENAME TO symbols;
         ALTER TABLE imports_build RENAME TO imports;
         CREATE INDEX symbols_name ON symbols(name COLLATE NOCASE);
         CREATE INDEX symbols_path ON symbols(path, start_line);
         CREATE INDEX imports_from ON imports(from_path);
         CREATE INDEX imports_resolved ON imports(resolved_path);",
    )
    .map_err(|_| "unable to replace code index tables")?;
    let build_time = now_ms().to_string();
    tx.execute(
        "UPDATE meta SET value=?1 WHERE key='last_build_ms'",
        [&build_time],
    )
    .and_then(|_| {
        tx.execute(
            "UPDATE meta SET value=?1 WHERE key='last_access_ms'",
            [&build_time],
        )
    })
    .and_then(|_| {
        tx.execute(
            "UPDATE meta SET value=?1 WHERE key='truncated'",
            [if truncated { "true" } else { "false" }],
        )
    })
    .map_err(|_| "unable to update code index metadata")?;
    if cancel.load(Ordering::Relaxed) {
        return Ok(true);
    }
    tx.commit().map_err(|_| "unable to commit code index")?;
    Ok(false)
}

pub(super) fn abort_index_replacement(root: &Path) -> Result<(), String> {
    let connection = open(root)?;
    connection
        .execute_batch(
            "DROP TABLE IF EXISTS imports_build;
             DROP TABLE IF EXISTS symbols_build;
             DROP TABLE IF EXISTS files_build;",
        )
        .map_err(|_| "unable to discard code index staging tables")?;
    Ok(())
}

pub(super) fn file_metadata(root: &Path, path: &str) -> Result<Option<(u64, u64)>, String> {
    let connection = open(root)?;
    touch_connection(&connection)?;
    connection
        .query_row(
            "SELECT size, mtime_ms FROM files WHERE path=?1",
            [path],
            |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64)),
        )
        .optional()
        .map_err(|_| "unable to query indexed file metadata".into())
}

pub(super) fn replace_file(
    root: &Path,
    path: &str,
    file: Option<&ParsedFile>,
) -> Result<(), String> {
    let mut connection = open(root)?;
    let tx = connection
        .transaction()
        .map_err(|_| "unable to start code index transaction")?;
    tx.execute("DELETE FROM imports WHERE from_path=?1", [path])
        .and_then(|_| tx.execute("DELETE FROM symbols WHERE path=?1", [path]))
        .and_then(|_| tx.execute("DELETE FROM files WHERE path=?1", [path]))
        .map_err(|_| "unable to invalidate indexed file")?;
    if let Some(file) = file {
        insert_file(&tx, file)?;
    }
    let timestamp = now_ms().to_string();
    tx.execute(
        "UPDATE meta SET value=?1 WHERE key='last_build_ms'",
        [&timestamp],
    )
    .and_then(|_| {
        tx.execute(
            "UPDATE meta SET value=?1 WHERE key='last_access_ms'",
            [&timestamp],
        )
    })
    .map_err(|_| "unable to update code index metadata")?;
    tx.commit()
        .map_err(|_| "unable to commit code index update")?;
    Ok(())
}

fn insert_file(tx: &Transaction<'_>, file: &ParsedFile) -> Result<(), String> {
    insert_file_into(tx, file, LIVE_TABLES)
}

fn insert_file_into(
    tx: &Transaction<'_>,
    file: &ParsedFile,
    tables: IndexTables,
) -> Result<(), String> {
    let file_insert = format!(
        "INSERT INTO {}(path, language, size, mtime_ms, content_hash, parsed_at_ms, symbol_count, import_count)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        tables.files,
    );
    tx.execute(
        &file_insert,
        params![
            file.path,
            file.language,
            file.size as i64,
            file.mtime_ms as i64,
            file.content_hash,
            now_ms() as i64,
            file.symbols.len() as i64,
            file.imports.len() as i64,
        ],
    )
    .map_err(|_| "unable to insert indexed file")?;
    let symbol_insert_sql = format!(
        "INSERT INTO {}(path, name, kind, container, start_line, start_col, end_line, end_col, exported)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        tables.symbols,
    );
    let mut symbol_insert = tx
        .prepare(&symbol_insert_sql)
        .map_err(|_| "unable to prepare symbol insertion")?;
    file.symbols.iter().try_for_each(|symbol: &SymbolRecord| {
        symbol_insert
            .execute(params![
                file.path,
                symbol.name,
                symbol.kind,
                symbol.container,
                symbol.line as i64,
                symbol.column as i64,
                symbol.end_line as i64,
                symbol.end_column as i64,
                symbol.exported,
            ])
            .map(|_| ())
            .map_err(|_| "unable to insert indexed symbol".to_string())
    })?;
    drop(symbol_insert);
    let import_insert_sql = format!(
        "INSERT INTO {}(from_path, specifier, resolved_path, kind, line, names)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        tables.imports,
    );
    let mut import_insert = tx
        .prepare(&import_insert_sql)
        .map_err(|_| "unable to prepare import insertion")?;
    file.imports.iter().try_for_each(|import| {
        import_insert
            .execute(params![
                file.path,
                import.specifier,
                import.resolved_path,
                import.kind,
                import.line as i64,
                serde_json::to_string(&import.names).unwrap_or_else(|_| "{}".into()),
            ])
            .map(|_| ())
            .map_err(|_| "unable to insert indexed import".to_string())
    })
}

pub(super) fn symbols_for_path(root: &Path, path: &str) -> Result<Vec<StoredSymbol>, String> {
    let connection = open(root)?;
    touch_connection(&connection)?;
    let mut statement = connection
        .prepare(
            "SELECT path, name, kind, container, start_line, start_col, end_line, end_col, exported
             FROM symbols WHERE path=?1 ORDER BY start_line, start_col",
        )
        .map_err(|_| "unable to query code index symbols")?;
    let rows = statement
        .query_map([path], row_symbol)
        .map_err(|_| "unable to query code index symbols")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "unable to read code index symbols")?;
    Ok(rows)
}

pub(super) fn symbols_named(root: &Path, name: &str) -> Result<Vec<StoredSymbol>, String> {
    let connection = open(root)?;
    touch_connection(&connection)?;
    let mut statement = connection
        .prepare(
            "SELECT path, name, kind, container, start_line, start_col, end_line, end_col, exported
             FROM symbols WHERE name=?1 COLLATE NOCASE ORDER BY path, start_line",
        )
        .map_err(|_| "unable to query code index symbols")?;
    let rows = statement
        .query_map([name], row_symbol)
        .map_err(|_| "unable to query code index symbols")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "unable to read code index symbols")?;
    Ok(rows
        .into_iter()
        .filter(|symbol| symbol.name == name)
        .collect())
}

pub(super) fn workspace_symbols(
    root: &Path,
    query: &str,
    limit: usize,
) -> Result<(Vec<StoredSymbol>, bool), String> {
    let connection = open(root)?;
    touch_connection(&connection)?;
    let query = query.trim();
    let limit = limit.clamp(1, 200);
    let fetch_limit = limit + 1;
    let mut statement = connection
        .prepare(
            "SELECT path, name, kind, container, start_line, start_col, end_line, end_col, exported
             FROM symbols
             WHERE (?1 = '' OR instr(lower(name), lower(?1)) > 0)
             ORDER BY CASE
               WHEN lower(name) = lower(?1) THEN 0
               WHEN lower(name) LIKE lower(?1) || '%' THEN 1
               ELSE 2
             END, path, start_line, start_col
             LIMIT ?2",
        )
        .map_err(|_| "unable to query workspace symbols")?;
    let mut symbols = statement
        .query_map(params![query, fetch_limit as i64], row_symbol)
        .map_err(|_| "unable to query workspace symbols")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "unable to read workspace symbols")?;
    let truncated = symbols.len() > limit;
    symbols.truncate(limit);
    Ok((symbols, truncated))
}

fn row_symbol(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredSymbol> {
    Ok(StoredSymbol {
        path: row.get(0)?,
        name: row.get(1)?,
        kind: row.get(2)?,
        container: row.get(3)?,
        line: row.get::<_, i64>(4)? as u32,
        column: row.get::<_, i64>(5)? as u32,
        end_line: row.get::<_, i64>(6)? as u32,
        end_column: row.get::<_, i64>(7)? as u32,
        exported: row.get::<_, i64>(8)? != 0,
    })
}

pub(super) fn imports_from(root: &Path, path: &str) -> Result<Vec<StoredImport>, String> {
    let connection = open(root)?;
    touch_connection(&connection)?;
    let mut statement = connection
        .prepare(
            "SELECT from_path, specifier, resolved_path, kind, line, names
             FROM imports WHERE from_path=?1 ORDER BY line, id",
        )
        .map_err(|_| "unable to query code index imports")?;
    let rows = statement
        .query_map([path], row_import)
        .map_err(|_| "unable to query code index imports")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "unable to read code index imports")?;
    Ok(rows)
}

fn row_import(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredImport> {
    let names_json: String = row.get(5)?;
    let names = serde_json::from_str::<BTreeMap<String, String>>(&names_json).unwrap_or_default();
    Ok(StoredImport {
        from_path: row.get(0)?,
        specifier: row.get(1)?,
        resolved_path: row.get(2)?,
        kind: row.get(3)?,
        line: row.get::<_, i64>(4)? as u32,
        names,
    })
}

pub(super) fn imports_touching(root: &Path, path: &str) -> Result<Vec<StoredImport>, String> {
    let connection = open(root)?;
    touch_connection(&connection)?;
    let mut statement = connection
        .prepare(
            "SELECT from_path, specifier, resolved_path, kind, line, names
             FROM imports WHERE resolved_path=?1 ORDER BY from_path, line, id",
        )
        .map_err(|_| "unable to query code index imports")?;
    let rows = statement
        .query_map([path], row_import)
        .map_err(|_| "unable to query code index imports")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| "unable to read code index imports")?;
    Ok(rows)
}

pub(super) fn file(root: &Path, path: &str) -> Result<Option<StoredFile>, String> {
    let connection = open(root)?;
    touch_connection(&connection)?;
    connection
        .query_row(
            "SELECT path, language FROM files WHERE path=?1",
            [path],
            |row| {
                Ok(StoredFile {
                    path: row.get(0)?,
                    language: row.get(1)?,
                })
            },
        )
        .optional()
        .map_err(|_| "unable to query indexed file".into())
}

pub(super) fn all_database_paths() -> Result<Vec<PathBuf>, String> {
    let dir = crate::paths::app_data_root().join("code-intel");
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("unable to enumerate code indexes".into()),
    };
    Ok(entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "sqlite")
        })
        .collect())
}

pub(super) fn cleanup_metadata(path: &Path) -> Option<(String, u64, u64)> {
    let connection = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let root = connection
        .query_row("SELECT value FROM meta WHERE key='root'", [], |row| {
            row.get::<_, String>(0)
        })
        .optional()
        .ok()??;
    let last_access = connection
        .query_row(
            "SELECT value FROM meta WHERE key='last_access_ms'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .ok()?
        .and_then(|value| value.parse().ok())
        .unwrap_or_default();
    let size = [
        path.to_path_buf(),
        sidecar_path(path, "-wal"),
        sidecar_path(path, "-shm"),
    ]
    .iter()
    .filter_map(|file| std::fs::metadata(file).ok())
    .map(|metadata| metadata.len())
    .sum();
    Some((root, last_access, size))
}

fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(suffix);
    PathBuf::from(value)
}

pub(super) fn database_limit_bytes() -> u64 {
    DB_LIMIT_BYTES
}

#[cfg(test)]
pub(super) fn reset_schema_for_test(root: &Path, version: i64) -> Result<(), String> {
    let path = database_path(root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "unable to create test index")?;
    }
    let connection = Connection::open(path).map_err(|_| "unable to create test index")?;
    connection
        .execute_batch("DROP TABLE IF EXISTS meta; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
        .map_err(|_| "unable to create test schema")?;
    connection
        .execute(
            "INSERT INTO meta(key, value) VALUES ('schema_version', ?1)",
            [version],
        )
        .map_err(|_| "unable to set test schema version")?;
    Ok(())
}

#[cfg(test)]
pub(super) fn read_schema_version(root: &Path) -> Result<i64, String> {
    let connection = open(root)?;
    read_meta(&connection, "schema_version")?
        .and_then(|value| value.parse().ok())
        .ok_or_else(|| "code index version is missing".into())
}
