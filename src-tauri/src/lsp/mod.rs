mod config;
mod framing;

use config::{LoadedConfig, ServerConfig};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::{self, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const MAX_SERVERS_PER_PROJECT: usize = 4;
const STDERR_BUFFER_BYTES: usize = 8 * 1024;
const SHUTDOWN_RESPONSE_GRACE: Duration = Duration::from_millis(150);
const SHUTDOWN_EXIT_GRACE: Duration = Duration::from_millis(750);
const MONITOR_INTERVAL: Duration = Duration::from_millis(40);

type EventSink = Arc<dyn Fn(&str, Value) + Send + Sync + 'static>;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LspServerStatusDto {
    id: String,
    name: String,
    source: String,
    command: Option<String>,
    args: Vec<String>,
    extension_to_language: BTreeMap<String, String>,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LspStatusDto {
    project_path: String,
    project_config_used: bool,
    servers: Vec<LspServerStatusDto>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    config_errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LspSessionDto {
    session_id: String,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct ServerKey {
    root: PathBuf,
    name: String,
}

#[derive(Debug, Clone)]
struct RuntimeStatus {
    state: &'static str,
    reason: Option<String>,
}

impl RuntimeStatus {
    fn stopped() -> Self {
        Self {
            state: "stopped",
            reason: None,
        }
    }

    fn failed(reason: impl Into<String>) -> Self {
        Self {
            state: "failed",
            reason: Some(reason.into()),
        }
    }
}

#[derive(Default)]
struct Registry {
    sessions: HashMap<String, Arc<ProcessSession>>,
    statuses: HashMap<ServerKey, RuntimeStatus>,
    starting: HashSet<ServerKey>,
    selected_root: Option<PathBuf>,
}

fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(Registry::default()))
}

fn lock_registry() -> Result<MutexGuard<'static, Registry>, String> {
    registry().lock().map_err(|_| {
        tracing::error!("LSP process registry lock poisoned");
        "LSP process registry unavailable".to_string()
    })
}

fn recover_registry() -> MutexGuard<'static, Registry> {
    registry().lock().unwrap_or_else(|error| {
        tracing::error!("LSP process registry lock poisoned during cleanup");
        error.into_inner()
    })
}

struct ProcessSession {
    id: String,
    key: ServerKey,
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    stdout: Mutex<Option<ChildStdout>>,
    stderr: Mutex<Option<ChildStderr>>,
    state: Mutex<RuntimeStatus>,
    started_at: Instant,
    startup_timeout: Duration,
    #[cfg(test)]
    test_harness_server: bool,
    stop_requested: AtomicBool,
    exit_emitted: AtomicBool,
    events: EventSink,
}

fn validate_project_root(raw: &str) -> Result<PathBuf, String> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err("project root must be an absolute path".into());
    }
    let root = path
        .canonicalize()
        .map_err(|_| "project root is unavailable".to_string())?;
    if !root.is_dir() {
        return Err("project root must be a directory".into());
    }
    Ok(root)
}

fn project_is_trusted(root: &Path) -> bool {
    projects_trust_root(root, &crate::store::load_projects())
}

fn projects_trust_root(root: &Path, projects: &[crate::store::Project]) -> bool {
    projects.iter().any(|project| {
        project.trusted
            && project.path_ok
            && !project.is_ssh_remote()
            && Path::new(&project.path)
                .canonicalize()
                .is_ok_and(|project_path| project_path == root)
    })
}

fn switch_project(root: &Path) -> Result<(), String> {
    let sessions_to_stop = {
        let mut registry = lock_registry()?;
        if registry.selected_root.as_deref() == Some(root) {
            return Ok(());
        }
        registry.selected_root = Some(root.to_path_buf());
        registry
            .sessions
            .iter()
            .filter(|(_, session)| session.key.root != root)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>()
    };
    sessions_to_stop.iter().for_each(|session_id| {
        stop_session(session_id);
    });
    Ok(())
}

fn load_for_root(root: &Path) -> LoadedConfig {
    config::load_project_config(root, project_is_trusted(root))
}

fn status_for_config(root: &Path, loaded: LoadedConfig) -> Result<LspStatusDto, String> {
    let servers = loaded
        .servers
        .into_iter()
        .map(|mut config| -> Result<LspServerStatusDto, String> {
            let mut resolved = None;
            if config.reason.is_none() {
                match config::resolve_command(config.command.as_deref().unwrap_or_default()) {
                    Ok(command) => resolved = Some(command),
                    Err(reason) => config.reason = Some(reason),
                }
            }
            let key = ServerKey {
                root: root.to_path_buf(),
                name: config.name.clone(),
            };
            let runtime = lock_registry()?
                .statuses
                .get(&key)
                .cloned()
                .unwrap_or_else(|| {
                    config
                        .reason
                        .clone()
                        .map(RuntimeStatus::failed)
                        .unwrap_or_else(RuntimeStatus::stopped)
                });
            Ok(LspServerStatusDto {
                id: config.name.clone(),
                name: config.name,
                source: config.source.as_str().to_string(),
                command: resolved.map(|command| command.to_string_lossy().into_owned()),
                args: config.args,
                extension_to_language: config.extension_to_language,
                state: runtime.state.to_string(),
                reason: runtime.reason.or(config.reason),
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(LspStatusDto {
        project_path: root.to_string_lossy().into_owned(),
        project_config_used: loaded.project_config_used,
        servers,
        config_errors: loaded.errors,
    })
}

#[tauri::command]
pub(crate) fn lsp_status(project_path: String) -> Result<LspStatusDto, String> {
    let root = validate_project_root(&project_path)?;
    switch_project(&root)?;
    status_for_config(&root, load_for_root(&root))
}

#[tauri::command]
pub(crate) fn lsp_start(
    app: AppHandle,
    project_path: String,
    server_id: String,
) -> Result<LspSessionDto, String> {
    let root = validate_project_root(&project_path)?;
    switch_project(&root)?;
    let loaded = load_for_root(&root);
    let mut server = loaded
        .servers
        .into_iter()
        .find(|server| server.name == server_id)
        .ok_or_else(|| "language server is not configured".to_string())?;
    if let Some(reason) = server.reason.clone() {
        set_status(
            ServerKey {
                root: root.clone(),
                name: server.name,
            },
            RuntimeStatus::failed(reason.clone()),
        );
        return Err(reason);
    }
    let command = match config::resolve_command(server.command.as_deref().unwrap_or_default()) {
        Ok(command) => command,
        Err(reason) => {
            set_status(
                ServerKey {
                    root: root.clone(),
                    name: server.name,
                },
                RuntimeStatus::failed(reason.clone()),
            );
            return Err(reason);
        }
    };
    server.command = Some(command.to_string_lossy().into_owned());
    let key = ServerKey {
        root: root.clone(),
        name: server.name.clone(),
    };

    {
        let mut registry = lock_registry()?;
        if registry.selected_root.as_deref() != Some(root.as_path()) {
            return Err("project changed before language server startup".into());
        }
        if let Some((session_id, _)) = registry
            .sessions
            .iter()
            .find(|(_, session)| session.key == key)
        {
            return Ok(LspSessionDto {
                session_id: session_id.clone(),
            });
        }
        if registry.starting.contains(&key) {
            return Err("language server is already starting".into());
        }
        if !has_server_capacity(&registry, &root) {
            return Err("project language server limit reached".into());
        }
        registry.starting.insert(key.clone());
    }

    let events: EventSink = Arc::new(move |event, payload| {
        let _ = app.emit(event, payload);
    });
    let session = match spawn_process(&key, &server, command, events) {
        Ok(session) => session,
        Err(reason) => {
            finish_start_failure(&key, reason.clone());
            tracing::warn!("LSP server failed to spawn");
            return Err(reason);
        }
    };
    let session_id = session.id.clone();
    let inserted = {
        let mut registry = match lock_registry() {
            Ok(registry) => registry,
            Err(reason) => {
                terminate_child(&session);
                return Err(reason);
            }
        };
        registry.starting.remove(&key);
        if registry.selected_root.as_deref() == Some(root.as_path()) {
            registry.statuses.insert(
                key.clone(),
                RuntimeStatus {
                    state: "starting",
                    reason: None,
                },
            );
            registry
                .sessions
                .insert(session_id.clone(), session.clone());
            true
        } else {
            false
        }
    };
    if !inserted {
        terminate_child(&session);
        return Err("project changed before language server startup".into());
    }
    if let Err(reason) = start_workers(&session) {
        terminate_child(&session);
        remove_session(&session, RuntimeStatus::failed(reason.clone()), None);
        return Err(reason);
    }
    Ok(LspSessionDto { session_id })
}

#[tauri::command]
pub(crate) fn lsp_stop(session_id: String) -> Result<(), String> {
    if !stop_session(&session_id) {
        return Err("language server session was not found".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn lsp_send(session_id: String, message: Value) -> Result<(), String> {
    let session = lock_registry()?
        .sessions
        .get(&session_id)
        .cloned()
        .ok_or_else(|| "language server session was not found".to_string())?;
    send_message(&session, &message)
        .map_err(|_| "failed to send language server message".to_string())
}

fn active_server_count(registry: &Registry, root: &Path) -> usize {
    registry
        .sessions
        .values()
        .filter(|session| session.key.root == root)
        .count()
        + registry
            .starting
            .iter()
            .filter(|key| key.root == root)
            .count()
}

fn has_server_capacity(registry: &Registry, root: &Path) -> bool {
    active_server_count(registry, root) < MAX_SERVERS_PER_PROJECT
}

fn set_status(key: ServerKey, status: RuntimeStatus) {
    recover_registry().statuses.insert(key, status);
}

fn finish_start_failure(key: &ServerKey, reason: String) {
    let mut registry = recover_registry();
    registry.starting.remove(key);
    registry
        .statuses
        .insert(key.clone(), RuntimeStatus::failed(reason));
}

fn spawn_process(
    key: &ServerKey,
    config: &ServerConfig,
    command: PathBuf,
    events: EventSink,
) -> Result<Arc<ProcessSession>, String> {
    let mut child_command = Command::new(command);
    child_command
        .args(&config.args)
        .current_dir(&key.root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_clear();
    config::filtered_env(std::env::vars_os(), &config.env)
        .into_iter()
        .for_each(|(name, value)| {
            child_command.env(name, value);
        });
    crate::process_util::apply_process_group_no_window_std(&mut child_command);
    let mut child = child_command
        .spawn()
        .map_err(|_| "language server failed to start".to_string())?;
    let Some(stdin) = child.stdin.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("language server stdio setup failed".into());
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("language server stdio setup failed".into());
    };
    let Some(stderr) = child.stderr.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("language server stdio setup failed".into());
    };
    Ok(Arc::new(ProcessSession {
        id: uuid::Uuid::new_v4().to_string(),
        key: key.clone(),
        child: Mutex::new(child),
        stdin: Mutex::new(stdin),
        stdout: Mutex::new(Some(stdout)),
        stderr: Mutex::new(Some(stderr)),
        state: Mutex::new(RuntimeStatus {
            state: "starting",
            reason: None,
        }),
        started_at: Instant::now(),
        startup_timeout: Duration::from_millis(config.startup_timeout_ms),
        #[cfg(test)]
        test_harness_server: config.env.contains_key("LSP_HOST_TEST_SERVER"),
        stop_requested: AtomicBool::new(false),
        exit_emitted: AtomicBool::new(false),
        events,
    }))
}

fn start_workers(session: &Arc<ProcessSession>) -> Result<(), String> {
    let stdout = session
        .stdout
        .lock()
        .unwrap_or_else(|error| {
            tracing::error!("LSP stdout handle lock poisoned");
            error.into_inner()
        })
        .take()
        .ok_or_else(|| "language server stdio setup failed".to_string())?;
    let stderr = session
        .stderr
        .lock()
        .unwrap_or_else(|error| {
            tracing::error!("LSP stderr handle lock poisoned");
            error.into_inner()
        })
        .take()
        .ok_or_else(|| "language server stdio setup failed".to_string())?;

    let output_session = session.clone();
    thread::Builder::new()
        .name(format!("lsp-stdout-{}", session.id))
        .spawn(move || read_server_messages(output_session, stdout))
        .map_err(|_| "language server reader could not start".to_string())?;

    let stderr_session = session.clone();
    thread::Builder::new()
        .name(format!("lsp-stderr-{}", session.id))
        .spawn(move || drain_stderr(stderr_session, stderr))
        .map_err(|_| "language server stderr reader could not start".to_string())?;

    let monitor_session = session.clone();
    thread::Builder::new()
        .name(format!("lsp-monitor-{}", session.id))
        .spawn(move || monitor_process(monitor_session))
        .map_err(|_| "language server monitor could not start".to_string())?;
    Ok(())
}

fn read_server_messages(session: Arc<ProcessSession>, stdout: ChildStdout) {
    let stdout = BufReader::new(stdout);
    #[cfg(test)]
    let mut stdout: Box<dyn Read> = if session.test_harness_server {
        Box::new(TestHarnessOutput::new(stdout))
    } else {
        Box::new(stdout)
    };
    #[cfg(not(test))]
    let mut stdout: Box<dyn Read> = Box::new(stdout);
    loop {
        match framing::read_message(&mut stdout) {
            Ok(Some(message)) => {
                mark_ready(&session);
                (session.events)(&format!("lsp://message/{}", session.id), message);
            }
            Ok(None) => return,
            Err(_) => {
                mark_failed(&session, "invalid server message");
                kill_child(&session);
                return;
            }
        }
    }
}

fn drain_stderr(session: Arc<ProcessSession>, mut stderr: ChildStderr) {
    let mut buffer = [0_u8; 1024];
    let mut tail = VecDeque::with_capacity(STDERR_BUFFER_BYTES);
    let mut total_bytes = 0_u64;
    loop {
        match stderr.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                total_bytes = total_bytes.saturating_add(read as u64);
                buffer[..read].iter().for_each(|byte| {
                    if tail.len() == STDERR_BUFFER_BYTES {
                        tail.pop_front();
                    }
                    tail.push_back(*byte);
                });
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    tracing::debug!(
        session_id = %session.id,
        stderr_bytes = total_bytes,
        buffered_bytes = tail.len(),
        "LSP stderr drained"
    );
}

fn monitor_process(session: Arc<ProcessSession>) {
    loop {
        if session.stop_requested.load(Ordering::Acquire) {
            return;
        }
        let status = child_try_wait(&session);
        match status {
            Ok(Some(status)) => {
                finish_process(&session, status.code());
                return;
            }
            Ok(None) => {}
            Err(_) => {
                mark_failed(&session, "language server process could not be monitored");
                kill_child(&session);
            }
        }
        let is_starting = session_state(&session).state == "starting";
        if is_starting && session.started_at.elapsed() >= session.startup_timeout {
            mark_failed(&session, "language server startup timed out");
            kill_child(&session);
        }
        thread::sleep(MONITOR_INTERVAL);
    }
}

fn child_try_wait(session: &ProcessSession) -> io::Result<Option<std::process::ExitStatus>> {
    match session.child.lock() {
        Ok(mut child) => child.try_wait(),
        Err(error) => {
            tracing::error!("LSP child process lock poisoned");
            error.into_inner().try_wait()
        }
    }
}

fn session_state(session: &ProcessSession) -> RuntimeStatus {
    match session.state.lock() {
        Ok(state) => state.clone(),
        Err(error) => {
            tracing::error!("LSP session state lock poisoned");
            error.into_inner().clone()
        }
    }
}

fn set_session_state(session: &ProcessSession, status: RuntimeStatus) {
    match session.state.lock() {
        Ok(mut current) => *current = status.clone(),
        Err(error) => {
            tracing::error!("LSP session state lock poisoned");
            *error.into_inner() = status.clone();
        }
    }
    recover_registry()
        .statuses
        .insert(session.key.clone(), status);
}

fn mark_ready(session: &ProcessSession) {
    let mut state = session.state.lock().unwrap_or_else(|error| {
        tracing::error!("LSP session state lock poisoned");
        error.into_inner()
    });
    if state.state == "starting" {
        *state = RuntimeStatus {
            state: "ready",
            reason: None,
        };
        recover_registry()
            .statuses
            .insert(session.key.clone(), state.clone());
    }
}

fn mark_failed(session: &ProcessSession, reason: &str) {
    set_session_state(session, RuntimeStatus::failed(reason));
}

fn finish_process(session: &ProcessSession, code: Option<i32>) {
    let mut state = session_state(session);
    if !session.stop_requested.load(Ordering::Acquire)
        && matches!(state.state, "starting" | "ready")
    {
        state = RuntimeStatus::failed("language server exited unexpectedly");
    } else if state.state != "failed" {
        state = RuntimeStatus::stopped();
    }
    remove_session(session, state.clone(), code);
}

fn remove_session(session: &ProcessSession, status: RuntimeStatus, code: Option<i32>) {
    {
        let mut registry = recover_registry();
        registry.sessions.remove(&session.id);
        registry
            .statuses
            .insert(session.key.clone(), status.clone());
        registry.starting.remove(&session.key);
    }
    if !session.exit_emitted.swap(true, Ordering::AcqRel) {
        (session.events)(
            &format!("lsp://exit/{}", session.id),
            serde_json::json!({"code": code, "reason": status.reason}),
        );
    }
}

fn send_message(session: &ProcessSession, message: &Value) -> io::Result<()> {
    let mut stdin = match session.stdin.lock() {
        Ok(stdin) => stdin,
        Err(error) => {
            tracing::error!("LSP stdin lock poisoned");
            error.into_inner()
        }
    };
    framing::write_message(&mut *stdin, message)
}

fn stop_session(session_id: &str) -> bool {
    let session = recover_registry().sessions.get(session_id).cloned();
    let Some(session) = session else {
        return false;
    };
    session.stop_requested.store(true, Ordering::Release);
    set_session_state(&session, RuntimeStatus::stopped());

    let shutdown_id = format!("grok-app-shutdown-{}", session.id);
    let _ = send_message(
        &session,
        &serde_json::json!({"jsonrpc":"2.0","id":shutdown_id,"method":"shutdown"}),
    );
    thread::sleep(SHUTDOWN_RESPONSE_GRACE);
    let _ = send_message(
        &session,
        &serde_json::json!({"jsonrpc":"2.0","method":"exit"}),
    );

    let deadline = Instant::now() + SHUTDOWN_EXIT_GRACE;
    let mut exit_code = None;
    while Instant::now() < deadline {
        match child_try_wait(&session) {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => thread::sleep(MONITOR_INTERVAL),
            Err(_) => break,
        }
    }
    if exit_code.is_none() {
        terminate_child(&session);
        exit_code = child_try_wait(&session)
            .ok()
            .flatten()
            .and_then(|status| status.code());
    }
    remove_session(&session, RuntimeStatus::stopped(), exit_code);
    true
}

fn terminate_child(session: &ProcessSession) {
    let mut child = session.child.lock().unwrap_or_else(|error| {
        tracing::error!("LSP child process lock poisoned during cleanup");
        error.into_inner()
    });
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
    }
    let _ = child.wait();
}

fn kill_child(session: &ProcessSession) {
    let mut child = session.child.lock().unwrap_or_else(|error| {
        tracing::error!("LSP child process lock poisoned during kill");
        error.into_inner()
    });
    let _ = child.kill();
}

pub(crate) fn shutdown_all() {
    let sessions = {
        let mut registry = recover_registry();
        registry.selected_root = None;
        registry.sessions.keys().cloned().collect::<Vec<_>>()
    };
    sessions.iter().for_each(|session_id| {
        let _ = stop_session(session_id);
    });
}

#[cfg(test)]
struct TestHarnessOutput<R> {
    inner: R,
    prefix: Vec<u8>,
    synchronized: bool,
}

#[cfg(test)]
impl<R> TestHarnessOutput<R> {
    fn new(inner: R) -> Self {
        Self {
            inner,
            prefix: Vec::new(),
            synchronized: false,
        }
    }
}

#[cfg(test)]
impl<R: Read> Read for TestHarnessOutput<R> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if !self.synchronized {
            const HEADER_PREFIX: &[u8] = b"Content-Length: ";
            loop {
                let mut byte = [0];
                let read = self.inner.read(&mut byte)?;
                if read == 0 {
                    return Ok(0);
                }
                self.prefix.push(byte[0]);
                if self.prefix.ends_with(HEADER_PREFIX) {
                    self.synchronized = true;
                    let prefix_len = self.prefix.len();
                    let start = prefix_len - HEADER_PREFIX.len();
                    self.prefix.drain(..start);
                    break;
                }
                if self.prefix.len() > 256 {
                    self.prefix.drain(..self.prefix.len() - HEADER_PREFIX.len());
                }
            }
        }
        if !self.prefix.is_empty() {
            let count = output.len().min(self.prefix.len());
            output[..count].copy_from_slice(&self.prefix[..count]);
            self.prefix.drain(..count);
            return Ok(count);
        }
        self.inner.read(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lsp::config::ConfigSource;
    use std::sync::mpsc;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("grok-lsp-process-{label}-{suffix}"));
        std::fs::create_dir_all(&path).expect("temp dir");
        path
    }

    fn config(command: String, args: Vec<String>) -> ServerConfig {
        ServerConfig {
            name: "mock".into(),
            source: ConfigSource::User,
            command: Some(command),
            args,
            extension_to_language: BTreeMap::from([("rs".into(), "rust".into())]),
            startup_timeout_ms: 5_000,
            env: BTreeMap::from([("LSP_HOST_TEST_SERVER".into(), "1".into())]),
            reason: None,
        }
    }

    #[test]
    fn project_config_gate_uses_saved_trust_state() {
        let root = temp_dir("trust").canonicalize().expect("canonical root");
        let project = crate::store::Project {
            id: "lsp-test".into(),
            name: "LSP test".into(),
            path: root.to_string_lossy().into_owned(),
            trusted: true,
            last_opened_at: chrono::Utc::now(),
            path_ok: true,
            pinned: false,
            system: false,
            model_id: None,
            effort: None,
            mode: None,
            permission_policy: None,
            sandbox_profile: None,
            color: None,
            ssh_alias: None,
        };
        assert!(projects_trust_root(&root, std::slice::from_ref(&project)));
        let mut untrusted = project;
        untrusted.trusted = false;
        assert!(!projects_trust_root(&root, &[untrusted]));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn server_limit_is_four_per_project() {
        let root_a = PathBuf::from("/project-a");
        let root_b = PathBuf::from("/project-b");
        let mut registry = Registry::default();
        (0..4).for_each(|index| {
            registry.starting.insert(ServerKey {
                root: root_a.clone(),
                name: format!("server-{index}"),
            });
        });
        assert_eq!(
            active_server_count(&registry, &root_a),
            MAX_SERVERS_PER_PROJECT
        );
        assert!(!has_server_capacity(&registry, &root_a));
        assert!(has_server_capacity(&registry, &root_b));
        assert_eq!(active_server_count(&registry, &root_b), 0);
    }

    #[test]
    fn mock_stdio_server() {
        if std::env::var("LSP_HOST_TEST_SERVER").as_deref() != Ok("1") {
            return;
        }
        let stdin = std::io::stdin();
        let stdout = std::io::stdout();
        let mut input = stdin.lock();
        let mut output = stdout.lock();
        loop {
            match framing::read_message(&mut input) {
                Ok(Some(message)) if message["method"] == "exit" => std::process::exit(0),
                Ok(Some(message)) => {
                    if message.get("id").is_some() {
                        let response = serde_json::json!({
                            "jsonrpc":"2.0",
                            "id":message["id"],
                            "result": if message["method"] == "initialize" {
                                serde_json::json!({"capabilities":{}})
                            } else {
                                Value::Null
                            }
                        });
                        framing::write_message(&mut output, &response).expect("write response");
                    }
                }
                Ok(None) | Err(_) => std::process::exit(0),
            }
        }
    }

    #[test]
    fn mock_initialize_round_trip_and_project_switch_reaps_child() {
        let root = temp_dir("lifecycle");
        let other_root = temp_dir("switch");
        let executable = std::env::current_exe().expect("current test executable");
        let test_args = vec![
            "--exact".into(),
            "lsp::tests::mock_stdio_server".into(),
            "--quiet".into(),
        ];
        let server = config(executable.to_string_lossy().into_owned(), test_args);
        let key = ServerKey {
            root: root.clone(),
            name: server.name.clone(),
        };
        let (event_tx, event_rx) = mpsc::channel();
        let events: EventSink = Arc::new(move |event, payload| {
            let _ = event_tx.send((event.to_string(), payload));
        });
        let command = PathBuf::from(server.command.as_deref().expect("mock binary"));
        let session = spawn_process(&key, &server, command, events).expect("spawn mock server");
        let session_id = session.id.clone();
        {
            let mut registry = recover_registry();
            registry.selected_root = Some(root.clone());
            registry.statuses.insert(
                key.clone(),
                RuntimeStatus {
                    state: "starting",
                    reason: None,
                },
            );
            registry
                .sessions
                .insert(session_id.clone(), session.clone());
        }
        start_workers(&session).expect("start workers");
        let request =
            serde_json::json!({"jsonrpc":"2.0","id":42,"method":"initialize","params":{}});
        send_message(&session, &request).expect("send initialize");
        let deadline = Instant::now() + Duration::from_secs(4);
        let (message_event, response) = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let event = event_rx
                .recv_timeout(remaining)
                .expect("server response event");
            if event.0.starts_with("lsp://message/") {
                break event;
            }
        };
        assert_eq!(message_event, format!("lsp://message/{session_id}"));
        assert_eq!(response["id"], 42);
        assert!(response["result"]["capabilities"].is_object());
        assert_eq!(session_state(&session).state, "ready");

        switch_project(&other_root).expect("switch project");
        assert!(session
            .child
            .lock()
            .expect("child lock")
            .try_wait()
            .expect("child wait")
            .is_some());
        assert!(!recover_registry().sessions.contains_key(&session_id));
        let deadline = Instant::now() + Duration::from_secs(1);
        let exit = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let event = event_rx.recv_timeout(remaining).expect("server exit event");
            if event.0 == format!("lsp://exit/{session_id}") {
                break event;
            }
        };
        assert!(exit.1["code"].is_number());
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(other_root);
    }
}
