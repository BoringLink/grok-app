//! Interactive PTY host for Side Workbench terminal tabs.
//! Spawns user `$SHELL -l -i` and streams I/O to the UI via Tauri events.
//!
//! Session ids are always unique UUIDs. Reusing ids is unsafe: an old reader
//! thread can `remove()` a newer session with the same key and kill it.
//!
//! ## Locking
//! The global sessions map only stores [`SessionHandle`] (`Arc`) values. Callers
//! clone the handle under the map lock, then release the map before any
//! `write_all` / flush / resize / kill syscall. Each session serializes its own
//! writes via a per-session mutex so one backpressured PTY cannot block other tabs.
//!
//! ## Windows write backpressure
//! `portable-pty` ConPTY writers are plain pipe handles with no cancellable
//! mid-write timeout. We therefore bound only the wait to *acquire* the
//! per-session write lock ([`PTY_WRITE_LOCK_TIMEOUT`]); if another write is
//! already stuck in `write_all`, new writes fail fast with a recoverable error
//! instead of queueing forever. The map lock is never held during pipe I/O.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(not(target_os = "macos"))]
use portable_pty::CommandBuilder;
use portable_pty::{native_pty_system, Child, ChildKiller, MasterPty, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

const EVENT_DATA: &str = "terminal://data";
const EVENT_EXIT: &str = "terminal://exit";

/// Coalesce window for `terminal://data` (flood of 8KiB reads).
pub const PTY_DATA_FLUSH_MS: u64 = 16;
/// Flush once the batch reaches this many UTF-8 bytes.
pub const PTY_DATA_FLUSH_CHARS: usize = 4096;

/// Max wait to acquire a per-session write lock when another write may be stuck.
/// Applies on Windows (ConPTY pipe backpressure); other platforms block on the
/// session lock as usual because local PTYs rarely wedge the same way.
#[cfg(windows)]
pub const PTY_WRITE_LOCK_TIMEOUT: Duration = Duration::from_secs(8);

pub fn should_flush_pty_data(pending_chars: usize, force: bool) -> bool {
    if pending_chars == 0 {
        return false;
    }
    force || pending_chars >= PTY_DATA_FLUSH_CHARS
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySpawnResult {
    pub session_id: String,
    pub shell: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyDataPayload {
    session_id: String,
    data: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyExitPayload {
    session_id: String,
    code: Option<u32>,
}

/// Shared child-exit state so `kill` can wait until the process is reaped.
struct PtyExitState {
    done: bool,
    code: Option<u32>,
}

type PtyExitSlot = Arc<(Mutex<PtyExitState>, Condvar)>;

struct PtySession {
    /// Per-session write gate — never acquired while holding the global map lock.
    writer: parking_lot::Mutex<Box<dyn Write + Send>>,
    /// Mutex so `SessionHandle` is `Sync` (`MasterPty` is only `Send`).
    master: parking_lot::Mutex<Box<dyn MasterPty + Send>>,
    killer: parking_lot::Mutex<Box<dyn ChildKiller + Send + Sync>>,
    /// Owner scope key (e.g. `session:<id>` / `draft:<path>`) for session cleanup.
    owner: Option<String>,
    /// Spawned shell cwd, used to stop terminals inside a worktree being collected.
    cwd: String,
    /// Unix process-group kill only; Windows uses `ChildKiller`.
    #[cfg(unix)]
    pid: Option<u32>,
    /// Set once the child waiter thread reaps the shell.
    exit: Option<PtyExitSlot>,
}

type SessionHandle = Arc<PtySession>;

fn wait_exit_slot(slot: &PtyExitSlot, timeout: Duration) -> Option<PtyExitState> {
    let (lock, cv) = &**slot;
    let deadline = Instant::now() + timeout;
    let mut guard = lock.lock().ok()?;
    loop {
        if guard.done {
            return Some(PtyExitState {
                done: true,
                code: guard.code,
            });
        }
        let now = Instant::now();
        if now >= deadline {
            return None;
        }
        let (next, _) = cv.wait_timeout(guard, deadline - now).ok()?;
        guard = next;
    }
}

/// True when `cwd` is `root` or a descendant folder.
fn path_is_within(cwd: &str, root: &str) -> bool {
    let cwd = Path::new(cwd.trim());
    let root = Path::new(root.trim());
    if cwd.as_os_str().is_empty() || root.as_os_str().is_empty() {
        return false;
    }
    let resolved_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let resolved_cwd = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    resolved_cwd == resolved_root || resolved_cwd.starts_with(&resolved_root)
}

fn sessions() -> &'static Mutex<HashMap<String, SessionHandle>> {
    static S: OnceLock<Mutex<HashMap<String, SessionHandle>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lookup_session(session_id: &str) -> Result<SessionHandle, String> {
    let g = sessions()
        .lock()
        .map_err(|e| format!("sessions lock: {e}"))?;
    g.get(session_id)
        .cloned()
        .ok_or_else(|| format!("pty session not found: {session_id}"))
}

fn lock_writer<'a>(
    handle: &'a SessionHandle,
) -> Result<parking_lot::MutexGuard<'a, Box<dyn Write + Send>>, String> {
    #[cfg(windows)]
    {
        handle
            .writer
            .try_lock_for(PTY_WRITE_LOCK_TIMEOUT)
            .ok_or_else(|| {
                "pty write timed out waiting for session lock (backpressured); retry".to_string()
            })
    }
    #[cfg(not(windows))]
    {
        Ok(handle.writer.lock())
    }
}

#[cfg(test)]
type WriteEnterHook = Arc<dyn Fn(&str) + Send + Sync>;
#[cfg(test)]
static WRITE_ENTER_HOOK: parking_lot::Mutex<Option<WriteEnterHook>> = parking_lot::Mutex::new(None);

fn resolve_shell() -> String {
    if let Ok(s) = std::env::var("SHELL") {
        let t = s.trim().to_string();
        if !t.is_empty() {
            return t;
        }
    }
    #[cfg(windows)]
    {
        "powershell.exe".into()
    }
    #[cfg(not(windows))]
    {
        if Path::new("/bin/zsh").exists() {
            return "/bin/zsh".into();
        }
        "/bin/bash".into()
    }
}

fn resolve_cwd(project_path: Option<&str>) -> String {
    if let Some(p) = project_path.map(str::trim).filter(|s| !s.is_empty()) {
        if Path::new(p).is_dir() {
            return p.to_string();
        }
    }
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".into())
}

fn env_map_key(key: OsString) -> OsString {
    #[cfg(windows)]
    {
        key.to_str()
            .map(str::to_lowercase)
            .map(OsString::from)
            .unwrap_or(key)
    }
    #[cfg(not(windows))]
    {
        key
    }
}

#[derive(Debug, Clone)]
struct PtyCommandSpec {
    program: OsString,
    args: Vec<OsString>,
    cwd: Option<OsString>,
    env: BTreeMap<OsString, (OsString, OsString)>,
    env_remove: BTreeMap<OsString, OsString>,
}

impl PtyCommandSpec {
    fn new(program: impl AsRef<OsStr>) -> Self {
        Self {
            program: program.as_ref().to_owned(),
            args: Vec::new(),
            cwd: None,
            env: BTreeMap::new(),
            env_remove: BTreeMap::new(),
        }
    }

    fn arg(&mut self, arg: impl AsRef<OsStr>) {
        self.args.push(arg.as_ref().to_owned());
    }

    fn args<I, S>(&mut self, args: I)
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        args.into_iter().for_each(|arg| self.arg(arg));
    }

    fn cwd(&mut self, cwd: impl AsRef<OsStr>) {
        self.cwd = Some(cwd.as_ref().to_owned());
    }

    fn env(&mut self, key: impl AsRef<OsStr>, value: impl AsRef<OsStr>) {
        let preferred_key = key.as_ref().to_owned();
        let key = env_map_key(preferred_key.clone());
        self.env_remove.remove(&key);
        self.env
            .insert(key, (preferred_key, value.as_ref().to_owned()));
    }

    fn env_remove(&mut self, key: impl AsRef<OsStr>) {
        let preferred_key = key.as_ref().to_owned();
        let key = env_map_key(preferred_key.clone());
        self.env.remove(&key);
        self.env_remove.insert(key, preferred_key);
    }

    #[cfg(test)]
    fn get_env(&self, key: &OsStr) -> Option<OsString> {
        let preferred_key = key.to_owned();
        let key = env_map_key(preferred_key.clone());
        if self.env_remove.contains_key(&key) {
            return None;
        }
        self.env
            .get(&key)
            .map(|(_, value)| value.clone())
            .or_else(|| std::env::var_os(preferred_key))
    }

    #[cfg(target_os = "macos")]
    fn process_environment(&self) -> BTreeMap<OsString, OsString> {
        let mut env: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
        self.env_remove.values().for_each(|key| {
            env.remove(key);
        });
        self.env.iter().for_each(|(_, (key, value))| {
            env.insert(key.clone(), value.clone());
        });
        env
    }

    #[cfg(not(target_os = "macos"))]
    fn into_portable_builder(&self) -> CommandBuilder {
        let mut cmd = CommandBuilder::new(&self.program);
        cmd.args(&self.args);
        if let Some(cwd) = &self.cwd {
            cmd.cwd(cwd);
        }
        self.env_remove.values().for_each(|key| cmd.env_remove(key));
        self.env
            .values()
            .for_each(|(key, value)| cmd.env(key, value));
        cmd
    }
}

/// TERM / truecolor so Starship powerline + 24-bit palettes emit SGR.
fn apply_interactive_term_env(cmd: &mut PtyCommandSpec) {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "grok-app");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
}

/// Force CLI color. Empty `NO_COLOR` still disables themes — must remove it.
fn apply_cli_color_env(cmd: &mut PtyCommandSpec) {
    cmd.env_remove("NO_COLOR");
    cmd.env("CLICOLOR", "1");
    cmd.env("CLICOLOR_FORCE", "1");
    cmd.env("FORCE_COLOR", "1");
}

/// Apply the owning chat's in-memory env vars to a local shell spawn.
/// Values may be secrets — never log keys or values.
fn apply_session_env(cmd: &mut PtyCommandSpec, owner_key: Option<&str>) {
    for (key, value) in crate::session_env::pairs_for_owner_key(owner_key) {
        cmd.env(key, value);
    }
}

/// macOS PTY launch via `posix_spawn`.
///
/// `portable-pty` sets `pre_exec`, which forces Rust std onto `fork()+exec`.
/// Grok App loads CEF/ObjC/XPC; forking it from a worker thread can crash in
/// the child's atfork handlers before exec. `posix_spawn` avoids those handlers
/// and still gives the shell a session, controlling tty and process group.
#[cfg(target_os = "macos")]
mod macos_spawn {
    use super::PtyCommandSpec;
    use portable_pty::{Child, ChildKiller, ExitStatus};
    use std::collections::BTreeMap;
    use std::ffi::{CString, OsStr, OsString};
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::ptr;

    /// Darwin's `POSIX_SPAWN_SETSID` is not exposed by the libc crate.
    const POSIX_SPAWN_SETSID: libc::c_short = 0x0400;

    extern "C" {
        fn posix_spawn_file_actions_addchdir_np(
            actions: *mut libc::posix_spawn_file_actions_t,
            path: *const libc::c_char,
        ) -> libc::c_int;
    }

    struct SpawnFileActions(libc::posix_spawn_file_actions_t);

    impl SpawnFileActions {
        fn new() -> io::Result<Self> {
            let mut actions = ptr::null_mut();
            let result = unsafe { libc::posix_spawn_file_actions_init(&mut actions) };
            if result != 0 {
                return Err(io::Error::from_raw_os_error(result));
            }
            Ok(Self(actions))
        }

        fn add_chdir(&mut self, path: &CString) -> io::Result<()> {
            let result =
                unsafe { posix_spawn_file_actions_addchdir_np(&mut self.0, path.as_ptr()) };
            check_spawn_result(result)
        }

        fn add_tty(&mut self, path: &CString) -> io::Result<()> {
            [libc::STDIN_FILENO, libc::STDOUT_FILENO, libc::STDERR_FILENO]
                .into_iter()
                .try_for_each(|fd| {
                    let result = unsafe {
                        libc::posix_spawn_file_actions_addopen(
                            &mut self.0,
                            fd,
                            path.as_ptr(),
                            libc::O_RDWR,
                            0,
                        )
                    };
                    check_spawn_result(result)
                })
        }
    }

    impl Drop for SpawnFileActions {
        fn drop(&mut self) {
            unsafe {
                libc::posix_spawn_file_actions_destroy(&mut self.0);
            }
        }
    }

    struct SpawnAttributes(libc::posix_spawnattr_t);

    impl SpawnAttributes {
        fn new() -> io::Result<Self> {
            let mut attributes = ptr::null_mut();
            let result = unsafe { libc::posix_spawnattr_init(&mut attributes) };
            if result != 0 {
                return Err(io::Error::from_raw_os_error(result));
            }
            Ok(Self(attributes))
        }

        fn configure_terminal_signals(&mut self) -> io::Result<()> {
            let mut defaults: libc::sigset_t = unsafe { std::mem::zeroed() };
            let mut mask: libc::sigset_t = unsafe { std::mem::zeroed() };
            if unsafe { libc::sigemptyset(&mut defaults) } == -1
                || unsafe { libc::sigemptyset(&mut mask) } == -1
            {
                return Err(io::Error::last_os_error());
            }
            [
                libc::SIGCHLD,
                libc::SIGHUP,
                libc::SIGINT,
                libc::SIGQUIT,
                libc::SIGTERM,
                libc::SIGALRM,
                // GUI apps may ignore SIGPIPE; a shell must inherit the default.
                libc::SIGPIPE,
            ]
            .into_iter()
            .try_for_each(|signal| {
                if unsafe { libc::sigaddset(&mut defaults, signal) } == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            })?;

            let result = unsafe { libc::posix_spawnattr_setsigdefault(&mut self.0, &defaults) };
            if result != 0 {
                return Err(io::Error::from_raw_os_error(result));
            }
            let result = unsafe { libc::posix_spawnattr_setsigmask(&mut self.0, &mask) };
            if result != 0 {
                return Err(io::Error::from_raw_os_error(result));
            }
            let flags = (libc::POSIX_SPAWN_SETSIGDEF
                | libc::POSIX_SPAWN_SETSIGMASK
                | libc::POSIX_SPAWN_CLOEXEC_DEFAULT) as libc::c_short
                | POSIX_SPAWN_SETSID;
            let result = unsafe { libc::posix_spawnattr_setflags(&mut self.0, flags) };
            check_spawn_result(result)
        }
    }

    impl Drop for SpawnAttributes {
        fn drop(&mut self) {
            unsafe {
                libc::posix_spawnattr_destroy(&mut self.0);
            }
        }
    }

    #[derive(Debug)]
    struct MacChild {
        pid: libc::pid_t,
        status: Option<ExitStatus>,
    }

    impl MacChild {
        fn reap(&mut self, options: libc::c_int) -> io::Result<Option<ExitStatus>> {
            if let Some(status) = &self.status {
                return Ok(Some(status.clone()));
            }
            loop {
                let mut raw_status = 0;
                let result = unsafe { libc::waitpid(self.pid, &mut raw_status, options) };
                if result == self.pid {
                    let status = exit_status(raw_status);
                    self.status = Some(status.clone());
                    return Ok(Some(status));
                }
                if result == 0 {
                    return Ok(None);
                }
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::Interrupted {
                    return Err(error);
                }
            }
        }
    }

    #[derive(Debug, Clone, Copy)]
    struct MacChildKiller {
        pid: libc::pid_t,
    }

    impl ChildKiller for MacChildKiller {
        fn kill(&mut self) -> io::Result<()> {
            signal_child(self.pid)
        }

        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(*self)
        }
    }

    impl ChildKiller for MacChild {
        fn kill(&mut self) -> io::Result<()> {
            if self.status.is_some() {
                return Ok(());
            }
            signal_child(self.pid)
        }

        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(MacChildKiller { pid: self.pid })
        }
    }

    impl Child for MacChild {
        fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            self.reap(libc::WNOHANG)
        }

        fn wait(&mut self) -> io::Result<ExitStatus> {
            loop {
                if let Some(status) = self.reap(0)? {
                    return Ok(status);
                }
            }
        }

        fn process_id(&self) -> Option<u32> {
            Some(self.pid as u32)
        }
    }

    fn signal_child(pid: libc::pid_t) -> io::Result<()> {
        if unsafe { libc::kill(pid, libc::SIGHUP) } == -1 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn exit_status(status: libc::c_int) -> ExitStatus {
        if libc::WIFEXITED(status) {
            return ExitStatus::with_exit_code(libc::WEXITSTATUS(status) as u32);
        }
        if libc::WIFSIGNALED(status) {
            return ExitStatus::with_signal(&format!("signal {}", libc::WTERMSIG(status)));
        }
        ExitStatus::with_exit_code(1)
    }

    fn check_spawn_result(result: libc::c_int) -> io::Result<()> {
        if result == 0 {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(result))
        }
    }

    fn invalid_cstring_error() -> io::Error {
        io::Error::new(io::ErrorKind::InvalidInput, "spawn argument contains NUL")
    }

    fn resolve_program(program: &OsStr, path: Option<&OsStr>, cwd: &Path) -> io::Result<PathBuf> {
        let requested = Path::new(program);
        if requested.is_absolute() {
            return Ok(requested.to_path_buf());
        }
        if program.as_bytes().contains(&b'/') {
            return Ok(cwd.join(requested));
        }

        let path = path.unwrap_or_else(|| OsStr::new("/usr/bin:/bin"));
        let mut permission_denied = false;
        for directory in std::env::split_paths(path) {
            let candidate = if directory.is_absolute() {
                directory.join(program)
            } else {
                cwd.join(directory).join(program)
            };
            if candidate.is_dir() {
                permission_denied = true;
                continue;
            }
            let c_candidate = CString::new(candidate.as_os_str().as_bytes())
                .map_err(|_| invalid_cstring_error())?;
            if unsafe { libc::access(c_candidate.as_ptr(), libc::X_OK) } == 0 {
                return Ok(candidate);
            }
            permission_denied |=
                io::Error::last_os_error().kind() == io::ErrorKind::PermissionDenied;
        }

        let (kind, message) = if permission_denied {
            (io::ErrorKind::PermissionDenied, "program is not executable")
        } else {
            (io::ErrorKind::NotFound, "program not found in child PATH")
        };
        Err(io::Error::new(kind, message))
    }

    fn spawn_cstring(value: &OsStr) -> io::Result<CString> {
        CString::new(value.as_bytes()).map_err(|_| invalid_cstring_error())
    }

    fn environment_entry(key: &OsStr, value: &OsStr) -> io::Result<CString> {
        if key.is_empty() || key.as_bytes().contains(&b'=') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid environment variable name",
            ));
        }
        let mut entry = Vec::with_capacity(key.as_bytes().len() + value.as_bytes().len() + 1);
        entry.extend_from_slice(key.as_bytes());
        entry.push(b'=');
        entry.extend_from_slice(value.as_bytes());
        CString::new(entry).map_err(|_| invalid_cstring_error())
    }

    fn spawn_working_directory(
        spec: &PtyCommandSpec,
        environment: &BTreeMap<OsString, OsString>,
    ) -> PathBuf {
        spec.cwd
            .as_deref()
            .map(PathBuf::from)
            .filter(|cwd| cwd.is_dir())
            .or_else(|| {
                environment
                    .get(OsStr::new("HOME"))
                    .or_else(|| environment.get(OsStr::new("USERPROFILE")))
                    .map(|value| PathBuf::from(value.as_os_str()))
            })
            .unwrap_or_else(crate::process_util::user_home)
    }

    pub(super) fn spawn_pty_command(
        spec: &PtyCommandSpec,
        tty_path: &Path,
    ) -> io::Result<Box<dyn Child + Send + Sync>> {
        let environment = spec.process_environment();
        let cwd = spawn_working_directory(spec, &environment);
        let path = environment.get(OsStr::new("PATH")).map(OsString::as_os_str);
        let executable = resolve_program(&spec.program, path, &cwd)?;
        let executable_c = spawn_cstring(executable.as_os_str())?;
        let cwd_c = spawn_cstring(cwd.as_os_str())?;
        let tty_c = spawn_cstring(tty_path.as_os_str())?;

        let argv_strings = std::iter::once(spec.program.as_os_str())
            .chain(spec.args.iter().map(OsString::as_os_str))
            .map(spawn_cstring)
            .collect::<io::Result<Vec<_>>>()?;
        let mut argv = argv_strings
            .iter()
            .map(|value| value.as_ptr() as *mut libc::c_char)
            .collect::<Vec<_>>();
        argv.push(ptr::null_mut());

        let env_strings = environment
            .iter()
            .map(|(key, value)| environment_entry(key, value))
            .collect::<io::Result<Vec<_>>>()?;
        let mut envp = env_strings
            .iter()
            .map(|value| value.as_ptr() as *mut libc::c_char)
            .collect::<Vec<_>>();
        envp.push(ptr::null_mut());

        let mut actions = SpawnFileActions::new()?;
        actions.add_chdir(&cwd_c)?;
        actions.add_tty(&tty_c)?;

        let mut attributes = SpawnAttributes::new()?;
        attributes.configure_terminal_signals()?;

        let mut pid = 0;
        let result = unsafe {
            libc::posix_spawn(
                &mut pid,
                executable_c.as_ptr(),
                &actions.0,
                &attributes.0,
                argv.as_ptr(),
                envp.as_ptr(),
            )
        };
        check_spawn_result(result)?;

        Ok(Box::new(MacChild { pid, status: None }))
    }
}

/// Spawn an interactive login shell in a PTY; stream output on `terminal://data`.
///
/// `session_id` from the client is **ignored** for identity — we always allocate
/// a fresh UUID so remounts / Strict Mode cannot collide with a dying reader.
///
/// When `ssh_alias` is set, spawn `ssh -tt` (ControlMaster) instead of a local
/// `$SHELL`. The remote path is not a local `std::fs` cwd. Local shells inherit
/// the owning chat's in-memory env vars (`owner_key = session:<id>`).
pub fn spawn(
    app: AppHandle,
    _session_id: Option<String>,
    owner_key: Option<String>,
    project_path: Option<String>,
    ssh_alias: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<PtySpawnResult, String> {
    let sid = format!("pty_{}", Uuid::new_v4());
    let alias = ssh_alias
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let cols = cols.max(20);
    let rows = rows.max(5);

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty: {e}"))?;

    let (shell, cwd, mut cmd) = if let Some(alias) = alias {
        if !crate::ssh_remote::is_safe_ssh_alias(alias) {
            return Err("invalid SSH host alias".into());
        }
        let remote_cwd = project_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let argv = crate::ssh_remote::ssh_pty_argv(alias, remote_cwd)?;
        let mut cmd = PtyCommandSpec::new(&argv[0]);
        cmd.args(argv.iter().skip(1));
        // GUI Windows processes often have USERPROFILE but no HOME. Git's
        // OpenSSH reads ~/.ssh/config from HOME.
        let home = crate::process_util::user_home();
        if !home.as_os_str().is_empty() && home != *std::path::Path::new(".") {
            cmd.env("HOME", home.as_os_str());
        }
        if let Some(path) = crate::process_util::enriched_path_env() {
            cmd.env("PATH", path);
        }
        let cwd = remote_cwd.unwrap_or("").to_string();
        (format!("ssh {alias}"), cwd, cmd)
    } else {
        let shell = resolve_shell();
        let cwd = resolve_cwd(project_path.as_deref());
        let mut cmd = PtyCommandSpec::new(&shell);
        let lower = shell.to_lowercase();
        if !lower.contains("powershell") && !lower.ends_with("cmd.exe") {
            // Login + interactive so user rc / oh-my-zsh load (PLAN).
            cmd.arg("-l");
            cmd.arg("-i");
        }
        cmd.cwd(&cwd);
        cmd.env("SHELL", &shell);
        (shell, cwd, cmd)
    };
    apply_interactive_term_env(&mut cmd);
    // UTF-8 locale so multi-byte / OMZ glyphs render correctly.
    let lang = std::env::var("LANG")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "en_US.UTF-8".into());
    cmd.env("LANG", &lang);
    if std::env::var("LC_ALL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .is_none()
    {
        cmd.env("LC_ALL", &lang);
    }
    if std::env::var("LC_CTYPE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .is_none()
    {
        cmd.env("LC_CTYPE", &lang);
    }
    apply_cli_color_env(&mut cmd);
    // Session env applies after app defaults so user values win. `ssh -tt`
    // runs on the remote host and cannot receive local env.
    if alias.is_none() {
        apply_session_env(&mut cmd, owner_key.as_deref());
    }

    let mut child: Box<dyn Child + Send + Sync> = {
        #[cfg(target_os = "macos")]
        {
            let tty_path = pair
                .master
                .tty_name()
                .ok_or_else(|| "spawn shell: PTY slave path unavailable".to_string())?;
            macos_spawn::spawn_pty_command(&cmd, &tty_path)
                .map_err(|e| format!("spawn shell: {e}"))?
        }
        #[cfg(not(target_os = "macos"))]
        {
            pair.slave
                .spawn_command(cmd.into_portable_builder())
                .map_err(|e| format!("spawn shell: {e}"))?
        }
    };

    // Drop slave after spawn so the child is the only holder of the slave fd
    // (portable-pty / Unix convention).
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("clone reader: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("take writer: {e}"))?;

    // Waiter owns Child; kill() uses clone_killer so we can signal while wait() blocks.
    let killer = child.clone_killer();
    #[cfg(unix)]
    let pid = child.process_id();
    let exit_state: PtyExitSlot = Arc::new((
        Mutex::new(PtyExitState {
            done: false,
            code: None,
        }),
        Condvar::new(),
    ));
    let waiter_state = Arc::clone(&exit_state);
    thread::Builder::new()
        .name(format!("pty-child-{sid}"))
        .spawn(move || {
            let code = child.wait().ok().map(|st| st.exit_code());
            let (lock, cv) = &*waiter_state;
            if let Ok(mut state) = lock.lock() {
                state.code = code;
                state.done = true;
            }
            cv.notify_all();
        })
        .map_err(|e| format!("spawn child waiter: {e}"))?;

    let owner = owner_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    {
        let mut g = sessions()
            .lock()
            .map_err(|e| format!("sessions lock: {e}"))?;
        g.insert(
            sid.clone(),
            Arc::new(PtySession {
                writer: parking_lot::Mutex::new(writer),
                master: parking_lot::Mutex::new(pair.master),
                killer: parking_lot::Mutex::new(killer),
                owner,
                cwd: cwd.clone(),
                #[cfg(unix)]
                pid,
                exit: Some(Arc::clone(&exit_state)),
            }),
        );
    }

    let app_r = app.clone();
    let sid_r = sid.clone();
    let app_emit = app_r.clone();
    let sid_emit = sid_r.clone();
    let (tx, rx) = mpsc::channel::<String>();
    thread::Builder::new()
        .name(format!("pty-emit-{sid}"))
        .spawn(move || {
            let mut batch = String::new();
            let flush = |batch: &mut String, force: bool| {
                if !should_flush_pty_data(batch.len(), force) {
                    return;
                }
                if batch.is_empty() {
                    return;
                }
                let data = std::mem::take(batch);
                let _ = app_emit.emit(
                    EVENT_DATA,
                    &PtyDataPayload {
                        session_id: sid_emit.clone(),
                        data,
                    },
                );
            };
            loop {
                match rx.recv_timeout(Duration::from_millis(PTY_DATA_FLUSH_MS)) {
                    Ok(chunk) => {
                        batch.push_str(&chunk);
                        flush(&mut batch, false);
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => flush(&mut batch, true),
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        flush(&mut batch, true);
                        break;
                    }
                }
            }
        })
        .map_err(|e| format!("spawn pty emit: {e}"))?;
    thread::Builder::new()
        .name(format!("pty-read-{sid}"))
        .spawn(move || {
            let mut buf = [0u8; 8192];
            // Hold incomplete UTF-8 sequences across reads so CJK/emoji stay intact.
            let mut pending: Vec<u8> = Vec::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        pending.extend_from_slice(&buf[..n]);
                        let data = match String::from_utf8(pending.clone()) {
                            Ok(s) => {
                                pending.clear();
                                s
                            }
                            Err(e) => {
                                let valid = e.utf8_error().valid_up_to();
                                if valid == 0 {
                                    if pending.len() > 16 {
                                        let s = String::from_utf8_lossy(&pending).into_owned();
                                        pending.clear();
                                        s
                                    } else {
                                        continue;
                                    }
                                } else {
                                    let s = String::from_utf8_lossy(&pending[..valid]).into_owned();
                                    pending.drain(..valid);
                                    s
                                }
                            }
                        };
                        if data.is_empty() {
                            continue;
                        }
                        if tx.send(data).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            if !pending.is_empty() {
                let data = String::from_utf8_lossy(&pending).into_owned();
                let _ = tx.send(data);
            }
            // Only remove *this* id — never a later remount (unique UUID).
            // Dropping the map entry releases one Arc; in-flight writers may still
            // hold another until their write finishes (no use-after-remove).
            if let Ok(mut g) = sessions().lock() {
                g.remove(&sid_r);
            }
            let code = wait_exit_slot(&exit_state, Duration::from_millis(800))
                .and_then(|state| state.code);
            let _ = app_r.emit(
                EVENT_EXIT,
                &PtyExitPayload {
                    session_id: sid_r,
                    code,
                },
            );
        })
        .map_err(|e| format!("spawn reader: {e}"))?;

    Ok(PtySpawnResult {
        session_id: sid,
        shell,
        cwd,
        cols,
        rows,
    })
}

pub fn write_bytes(session_id: &str, data: &str) -> Result<(), String> {
    let handle = lookup_session(session_id)?;
    let mut writer = lock_writer(&handle)?;
    #[cfg(test)]
    {
        let hook = WRITE_ENTER_HOOK.lock().clone();
        if let Some(hook) = hook {
            hook(session_id);
        }
    }
    writer
        .write_all(data.as_bytes())
        .map_err(|e| format!("pty write failed (closed or backpressured): {e}"))?;
    // Flush is best-effort; some PTY backends treat it as a no-op.
    let _ = writer.flush();
    Ok(())
}

pub fn resize(session_id: &str, cols: u16, rows: u16) -> Result<(), String> {
    let handle = lookup_session(session_id)?;
    let master = handle.master.lock();
    master
        .resize(PtySize {
            rows: rows.max(5),
            cols: cols.max(20),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("pty resize: {e}"))?;
    Ok(())
}

/// Max time a killed shell may take to be reaped before cleanup continues.
const KILL_EXIT_WAIT: Duration = Duration::from_millis(1500);

pub fn kill(session_id: &str) -> Result<(), String> {
    let handle = {
        let mut g = sessions()
            .lock()
            .map_err(|e| format!("sessions lock: {e}"))?;
        match g.remove(session_id) {
            Some(h) => h,
            None => return Ok(()),
        }
    };
    // Signal outside the map lock. In-flight writers may still hold an Arc;
    // their write will error once the pipe closes, and resources drop with the
    // last handle (reader remove is then a no-op).
    {
        let mut killer = handle.killer.lock();
        let _ = killer.kill();
    }
    #[cfg(unix)]
    if let Some(pid) = handle.pid {
        if pid > 1 {
            // SIGHUP + closed PTY is not enough for jobs that ignore hangup.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
                libc::kill(pid as i32, libc::SIGKILL);
            }
        }
    }
    // Session deletion collects the chat's worktree right after this; waiting
    // for the shell to be reaped means the worktree's in-use scan cannot see a
    // dying terminal process still holding its cwd.
    if let Some(exit) = handle.exit.as_ref() {
        let _ = wait_exit_slot(exit, KILL_EXIT_WAIT);
    }
    drop(handle);
    Ok(())
}

/// Kill every PTY whose owner scope key is in `owner_keys`.
pub fn kill_by_owners(owner_keys: &[String]) -> usize {
    let doomed: HashSet<&str> = owner_keys
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if doomed.is_empty() {
        return 0;
    }
    let mut killed = 0;
    // Two passes: a spawn racing the first snapshot still gets stopped.
    for _ in 0..2 {
        let ids: Vec<String> = {
            let Ok(g) = sessions().lock() else {
                return killed;
            };
            g.iter()
                .filter(|(_, h)| {
                    h.owner
                        .as_deref()
                        .is_some_and(|owner| doomed.contains(owner))
                })
                .map(|(id, _)| id.clone())
                .collect()
        };
        if ids.is_empty() {
            break;
        }
        for id in ids {
            if kill(&id).is_ok() {
                killed += 1;
            }
        }
    }
    killed
}

/// Kill every PTY spawned inside any of `roots` (file worktree collection).
pub fn kill_under_paths(roots: &[String]) -> usize {
    let roots: Vec<&str> = roots
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if roots.is_empty() {
        return 0;
    }
    let ids: Vec<String> = {
        let Ok(g) = sessions().lock() else { return 0 };
        g.iter()
            .filter(|(_, h)| roots.iter().any(|root| path_is_within(&h.cwd, root)))
            .map(|(id, _)| id.clone())
            .collect()
    };
    let mut killed = 0;
    for id in ids {
        if kill(&id).is_ok() {
            killed += 1;
        }
    }
    killed
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;

    fn env_str(cmd: &PtyCommandSpec, key: &str) -> Option<String> {
        cmd.get_env(OsStr::new(key))
            .map(|value| value.to_string_lossy().into_owned())
    }

    #[derive(Debug)]
    struct NopKiller;

    impl ChildKiller for NopKiller {
        fn kill(&mut self) -> io::Result<()> {
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(NopKiller)
        }
    }

    struct SinkWriter;

    impl Write for SinkWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn insert_test_session(id: &str, writer: Box<dyn Write + Send>) {
        insert_test_session_with(id, writer, None, "");
    }

    fn insert_test_session_with(
        id: &str,
        writer: Box<dyn Write + Send>,
        owner: Option<&str>,
        cwd: &str,
    ) {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty for test session");
        drop(pair.slave);
        let _ = pair.master.take_writer();
        let mut g = sessions().lock().unwrap();
        g.insert(
            id.to_string(),
            Arc::new(PtySession {
                writer: parking_lot::Mutex::new(writer),
                master: parking_lot::Mutex::new(pair.master),
                killer: parking_lot::Mutex::new(Box::new(NopKiller)),
                owner: owner.map(str::to_string),
                cwd: cwd.to_string(),
                #[cfg(unix)]
                pid: None,
                exit: None,
            }),
        );
    }

    fn remove_test_session(id: &str) {
        let _ = sessions().lock().unwrap().remove(id);
    }

    #[test]
    fn pty_data_flushes_on_size_or_force() {
        assert!(!should_flush_pty_data(0, false));
        assert!(!should_flush_pty_data(0, true));
        assert!(!should_flush_pty_data(16, false));
        assert!(should_flush_pty_data(16, true));
        assert!(should_flush_pty_data(PTY_DATA_FLUSH_CHARS, false));
        assert!(should_flush_pty_data(PTY_DATA_FLUSH_CHARS + 1, false));
    }

    #[test]
    fn interactive_term_env_advertises_truecolor() {
        let mut cmd = PtyCommandSpec::new("zsh");
        apply_interactive_term_env(&mut cmd);
        assert_eq!(env_str(&cmd, "TERM").as_deref(), Some("xterm-256color"));
        assert_eq!(env_str(&cmd, "COLORTERM").as_deref(), Some("truecolor"));
        assert_eq!(env_str(&cmd, "TERM_PROGRAM").as_deref(), Some("grok-app"));
    }

    #[test]
    fn kill_unknown_session_is_ok() {
        assert!(kill("pty_missing").is_ok());
        assert!(kill("pty_missing").is_ok());
    }

    #[test]
    fn kill_by_owners_kills_only_matching_scopes() {
        let owner_a = "session:test-owner-a";
        let owner_b = "session:test-owner-b";
        insert_test_session_with("pty_owner_a", Box::new(SinkWriter), Some(owner_a), "/tmp");
        insert_test_session_with("pty_owner_b", Box::new(SinkWriter), Some(owner_b), "/tmp");
        assert_eq!(kill_by_owners(&[owner_a.to_string()]), 1);
        assert!(lookup_session("pty_owner_a").is_err());
        assert!(lookup_session("pty_owner_b").is_ok());
        remove_test_session("pty_owner_b");
    }

    #[test]
    fn kill_under_paths_matches_descendant_cwds() {
        let root = std::env::temp_dir().join(format!("grok-pty-root-{}", Uuid::new_v4()));
        let nested = root.join("sub");
        std::fs::create_dir_all(&nested).expect("create nested temp dir");
        let root_str = root.to_string_lossy().to_string();
        let nested_str = nested.to_string_lossy().to_string();
        insert_test_session_with(
            "pty_under_root",
            Box::new(SinkWriter),
            Some("draft:moved"),
            &nested_str,
        );
        insert_test_session_with(
            "pty_outside_root",
            Box::new(SinkWriter),
            None,
            std::env::temp_dir().to_string_lossy().as_ref(),
        );
        assert_eq!(kill_under_paths(&[root_str]), 1);
        assert!(lookup_session("pty_under_root").is_err());
        assert!(lookup_session("pty_outside_root").is_ok());
        remove_test_session("pty_outside_root");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn path_within_requires_boundary() {
        let root = std::env::temp_dir().join(format!("grok-path-root-{}", Uuid::new_v4()));
        let same_prefix = root.with_file_name(format!(
            "{}-sibling",
            root.file_name().unwrap().to_string_lossy()
        ));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&same_prefix).unwrap();
        assert!(path_is_within(
            &root.to_string_lossy(),
            &root.to_string_lossy()
        ));
        assert!(!path_is_within(
            &same_prefix.to_string_lossy(),
            &root.to_string_lossy()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&same_prefix);
    }

    #[test]
    fn cli_color_env_removes_no_color() {
        let mut cmd = PtyCommandSpec::new("zsh");
        cmd.env("NO_COLOR", "1");
        apply_cli_color_env(&mut cmd);
        assert_eq!(env_str(&cmd, "NO_COLOR"), None);
        assert_eq!(env_str(&cmd, "CLICOLOR").as_deref(), Some("1"));
        assert_eq!(env_str(&cmd, "CLICOLOR_FORCE").as_deref(), Some("1"));
        assert_eq!(env_str(&cmd, "FORCE_COLOR").as_deref(), Some("1"));
    }

    #[test]
    fn session_env_overrides_terminal_defaults() {
        let id = format!("pty-env-{}", Uuid::new_v4());
        crate::session_env::set(
            &id,
            vec![
                crate::session_env::SessionEnvVar {
                    key: "TERM".into(),
                    value: "xterm-ghostty".into(),
                },
                crate::session_env::SessionEnvVar {
                    key: "TEST_API_KEY".into(),
                    value: "secret value".into(),
                },
                crate::session_env::SessionEnvVar {
                    key: "NO_COLOR".into(),
                    value: "1".into(),
                },
            ],
        )
        .expect("set session env");
        let mut cmd = PtyCommandSpec::new("zsh");
        apply_interactive_term_env(&mut cmd);
        apply_cli_color_env(&mut cmd);
        apply_session_env(&mut cmd, Some(&format!("session:{id}")));
        assert_eq!(env_str(&cmd, "TERM").as_deref(), Some("xterm-ghostty"));
        assert_eq!(
            env_str(&cmd, "TEST_API_KEY").as_deref(),
            Some("secret value")
        );
        assert_eq!(env_str(&cmd, "NO_COLOR").as_deref(), Some("1"));
        assert_eq!(env_str(&cmd, "TERM_PROGRAM").as_deref(), Some("grok-app"));
        crate::session_env::remove(&id);
    }

    /// One session holding its write lock must not block resize/write on another.
    #[test]
    fn blocked_session_write_does_not_block_other_session() {
        let blocked_id = "pty_test_blocked_write";
        let free_id = "pty_test_free_peer";
        insert_test_session(blocked_id, Box::new(SinkWriter));
        insert_test_session(free_id, Box::new(SinkWriter));

        let (entered_tx, entered_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let entered_tx = Mutex::new(Some(entered_tx));
        let release_rx = Mutex::new(Some(release_rx));

        *WRITE_ENTER_HOOK.lock() = Some(Arc::new(move |id: &str| {
            if id != blocked_id {
                return;
            }
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = release_rx.lock().unwrap().take() {
                let _ = rx.recv();
            }
        }));

        let blocked = thread::spawn(move || write_bytes(blocked_id, "x"));
        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("blocked writer should enter per-session lock");

        let started = Instant::now();
        write_bytes(free_id, "y").expect("peer write while other session blocked");
        resize(free_id, 100, 40).expect("peer resize while other session blocked");
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "peer ops must not wait on another session's write lock"
        );

        let _ = release_tx.send(());
        blocked
            .join()
            .expect("blocked writer thread")
            .expect("blocked write completes after release");

        *WRITE_ENTER_HOOK.lock() = None;
        remove_test_session(blocked_id);
        remove_test_session(free_id);
    }

    #[test]
    fn reader_remove_while_handle_held_is_safe() {
        let id = "pty_test_remove_race";
        insert_test_session(id, Box::new(SinkWriter));
        let handle = lookup_session(id).expect("session present");
        {
            let mut g = sessions().lock().unwrap();
            g.remove(id);
        }
        assert!(lookup_session(id).is_err());
        // Stale Arc still usable for a final write (pipe/session resources alive).
        {
            let mut writer = handle.writer.lock();
            writer.write_all(b"z").expect("stale handle write");
        }
        drop(handle);
        assert!(kill(id).is_ok());
    }

    #[test]
    fn write_unknown_session_errors_clearly() {
        let err = write_bytes("pty_missing_write", "a").unwrap_err();
        assert!(err.contains("not found"), "{err}");
    }

    #[test]
    fn concurrent_lookup_count_stays_independent() {
        // Sanity: two handles from the map are distinct Arcs for distinct keys.
        let a = "pty_test_arc_a";
        let b = "pty_test_arc_b";
        insert_test_session(a, Box::new(SinkWriter));
        insert_test_session(b, Box::new(SinkWriter));
        let ha = lookup_session(a).unwrap();
        let hb = lookup_session(b).unwrap();
        assert!(!Arc::ptr_eq(&ha, &hb));
        let writes = Arc::new(AtomicUsize::new(0));
        {
            let mut wa = ha.writer.lock();
            wa.write_all(b"a").unwrap();
            writes.fetch_add(1, Ordering::SeqCst);
        }
        {
            let mut wb = hb.writer.lock();
            wb.write_all(b"b").unwrap();
            writes.fetch_add(1, Ordering::SeqCst);
        }
        assert_eq!(writes.load(Ordering::SeqCst), 2);
        remove_test_session(a);
        remove_test_session(b);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod macos_spawn_tests {
    use super::*;
    use std::io;

    fn open_test_pty() -> portable_pty::PtyPair {
        native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("open PTY for posix_spawn test")
    }

    #[test]
    fn posix_spawn_connects_pty_and_preserves_cwd_env_and_process_group() {
        let cwd = std::env::temp_dir().join(format!("grok-pty-spawn-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&cwd).expect("create PTY spawn cwd");
        let pair = open_test_pty();
        let tty_path = pair.master.tty_name().expect("PTY slave path");
        let mut reader = pair.master.try_clone_reader().expect("PTY reader");
        let mut spec = PtyCommandSpec::new("sh");
        spec.args([
            "-c",
            "printf 'env=%s\\n' \"$PTY_SPAWN_TEST\"; /bin/pwd; printf 'tpgid='; /bin/ps -o tpgid= -p $$; sleep 0.1; exit 7",
        ]);
        spec.cwd(&cwd);
        spec.env("PATH", "/bin");
        spec.env("PTY_SPAWN_TEST", "pty-test-value");

        let mut child = macos_spawn::spawn_pty_command(&spec, &tty_path).expect("posix_spawn PTY");
        drop(pair.slave);
        let output_reader = thread::spawn(move || {
            let mut output = String::new();
            reader.read_to_string(&mut output).expect("read PTY output");
            output
        });

        let pid = child.process_id().expect("spawned process") as libc::pid_t;
        assert_eq!(unsafe { libc::getpgid(pid) }, pid);
        assert_eq!(unsafe { libc::getsid(pid) }, pid);

        let status = child.wait().expect("wait for PTY child");
        let output = output_reader.join().expect("PTY reader thread");
        let foreground_group = output
            .lines()
            .find_map(|line| line.strip_prefix("tpgid="))
            .map(str::trim);
        assert_eq!(
            foreground_group,
            Some(pid.to_string().as_str()),
            "{output:?}"
        );
        assert_eq!(status.exit_code(), 7);
        assert!(output.contains("env=pty-test-value"), "{output:?}");
        assert!(
            output.contains(cwd.to_string_lossy().as_ref()),
            "{output:?}"
        );

        std::fs::remove_dir_all(cwd).expect("remove PTY spawn cwd");
    }

    #[test]
    fn try_wait_reaps_exited_process() {
        let pair = open_test_pty();
        let tty_path = pair.master.tty_name().expect("PTY slave path");
        let mut spec = PtyCommandSpec::new("/bin/sh");
        spec.args(["-c", "/bin/sleep 0.05; exit 9"]);
        let mut child = macos_spawn::spawn_pty_command(&spec, &tty_path).expect("posix_spawn PTY");
        drop(pair.slave);

        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if let Some(status) = child.try_wait().expect("poll PTY child") {
                assert_eq!(status.exit_code(), 9);
                break;
            }
            assert!(Instant::now() < deadline, "PTY child did not exit");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn posix_spawn_reports_missing_program_without_leaking_child() {
        let pair = open_test_pty();
        let tty_path = pair.master.tty_name().expect("PTY slave path");
        let spec = PtyCommandSpec::new("/definitely/not/a/pty-program");

        let error = macos_spawn::spawn_pty_command(&spec, &tty_path)
            .expect_err("missing executable must fail");
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn cloned_killer_sends_sighup_and_child_can_be_reaped() {
        let pair = open_test_pty();
        let tty_path = pair.master.tty_name().expect("PTY slave path");
        let mut spec = PtyCommandSpec::new("/bin/sleep");
        spec.arg("30");
        let mut child = macos_spawn::spawn_pty_command(&spec, &tty_path).expect("posix_spawn PTY");
        drop(pair.slave);

        child.clone_killer().kill().expect("send SIGHUP to child");
        let status = child.wait().expect("reap signaled child");
        assert!(!status.success());
    }
}
