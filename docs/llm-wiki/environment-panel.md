# Environment panel — duty blocks, agent runtime env vars, PR state, subagents, running terminals

Entry: the **Environment** button in the main top-right chrome (`EnvInfoButton`).
It is also rendered in the phone top bar so the blocks below stay reachable on
small screens. It opens as a dropdown by default and can be pinned into the
chat-column dock (`grok.envInfoPinned`); the dock parks while the right rail is
open. A count badge on the entry (`data-testid="env-active-badge"`) shows when
this chat has saved agent environment variables.

## Duty blocks

The panel shell owns only trigger / pin / dock / floating positioning and the
active-env badge. Each duty lives in `src/components/side-workbench/env/`:

| Block | File | Duty |
| --- | --- | --- |
| Workspace | `EnvOverviewBlock.tsx` + `EnvComputerSelector.tsx` | Changes (opens Review), **Local** computer selector (Local or an SSH host from `ssh_list_hosts`; hover folder icon opens the workspace Files tree), Branch (copies the branch name), Commit or push (opens the in-app ship modal via `grok:open-ship-flow`) |
| Pull request | `EnvChangeRequestBlock.tsx` + `EnvPrList.tsx` | Repository open PR list (`usePrMonitor`), expandable rows with state + CI detail (`git_pr_checks`) and inline watch bells — the single UI authority for PR monitoring |
| Agent environment | `EnvVarsBlock.tsx` | Per-chat env var editor injected into the agent runtime |
| Subagents | `EnvSubagentsBlock.tsx` | Current chat's subagent runs; click a row to open the right-rail subagent viewer |
| Running terminals | `EnvBackgroundTasksBlock.tsx` | Agent-started background commands across chats (current chat first); open the owning chat or terminate one/all |

`useGitEnvSnapshot.ts` loads branch + dirty count on open for local projects
only. `EnvInfoJump` lives in `env/types.ts`; `WorkbenchMain` wires review /
local / branch / push handlers.

### Local / SSH computer selector (`side.env.local`)

The **Local** item (`data-testid="env-row-local"`, label `side.env.local`) is a
computer selector instead of a plain files-tab button. Its right side shows the
current computer context (`Remote {alias}` on an SSH project, project name
locally) with `title` `alias:path` (remote) or full path (local). A small folder
button (`env-local-open-files`, `side.env.computerOpenFolder`) opens the current
workspace's Files tree in the right rail without switching computers.

- **Menu surface**: clicking the row opens a portaled solid
  `menu-panel context-menu` (`env-computer-menu`) via `useFloatingMenu`, listed
  in `envPanelRef` roots so clicks inside the Env panel do not count as
  outside clicks for the computer menu.
- **Data source**: while the panel is open and visible, `useEnvComputers`
  calls `ssh_list_hosts` (`api.sshListHosts`) — all concrete aliases from
  `~/.ssh/config`, **not** only watched aliases. No remote connections are
  made to render the list.
- **States**:
  - *Loading*: `env-computer-loading` with `role="status"` and `aria-busy`.
  - *Empty / setup*: `env-computer-empty` distinguishes missing `ssh` binary
    (`settings.ssh.sshBinaryMissing`), missing `~/.ssh/config`
    (`settings.ssh.configMissing` with `configPath`), and config present with
    no concrete Host aliases (`settings.ssh.noHosts`); each offers a link to
    Settings → Runtime → SSH (`#/settings/runtime/ssh`). A header refresh
    button (`env-computer-refresh`) re-reads `ssh_list_hosts` on demand.
  - *Error*: rejected `ssh_list_hosts` renders `env-computer-error`
    (`role="alert"`, includes reason + Retry button); soft-fail `list.error`
    renders inline. Non-desktop (`!isDesktopHost()`) shows
    `env-computer-desktop-only` and does not call `ssh_list_hosts`.
- **Switching**:
  - *SSH host*: clicking an alias closes the Env dropdown (a pinned dock stays
    open) and opens `SshPathPickerModal` (`ssh_list_dir` browse, home / parent /
    go). Browse requests are generation-guarded: late responses from a previous
    click never clobber a newer folder, and text typed while the initial load
    is in flight is never overwritten. Browse failures (thrown or soft-fail
    `listing.ok === false`) show an inline alert (`composer.remote.loadError` or
    the host error) and disable **Open** until a browse succeeds or the user
    edits and re-submits the path. Confirming runs
    `project_add_ssh(alias, path, false)` and moves/binds the workspace. Opening
    the currently active alias + unchanged path simply closes the menu/panel.
  - *Local*: shown as an action when currently on an SSH project; runs the
    native directory picker (`pick_directory`) then `project_add(path, false)`.
    Selecting it while already on Local simply closes the menu.
  - *Commit path*: draft chats (no persisted session row) bind
    `activeProject` directly — untrusted folders confirm trust first via
    `project_trust` so a draft is never left bound to an unconnectable
    untrusted project. Persisted chats confirm trust first when untrusted,
    then always confirm `session.move.confirm` before `session_move_to_project`
    resets the agent process and worktree/agent identity. Cancelled dialogs do
    not move the chat and leave `switching` false. Failures surface as a
    localized `side.env.computer*` toast and never close silently.
  - *Menu keyboard / dismissal*: Escape on the computer menu is handled in
    capture phase on `document`, closing only the computer menu and keeping
    the Env panel open. Clicking outside both menus closes both in one click.
  - *Workspace Files button*: `env-local-open-files` opens a `file` Side Workbench
    tab at `path = effectiveProjectPath` (`FilesWorkspace` skips reading a path
    equal to its own root and renders the Files tree) with `treeVisible: true`.
- **Remote context honesty**:
  - Branch, dirty count, PR list, and Commit/push are local-disk / local `gh`
    features today: for an `sshAlias` project, `useGitEnvSnapshot` and
    `useGitDirtyStatus` skip `git_status`, `useGitWorktreeChrome` and
    `useSideWorkbenchChrome` skip local worktree/git probes, Changes / Branch
    (server icon) / Commit-or-push rows are disabled with a remote-hint tooltip,
    and the Pull request block shows `env-pr-remote` (`side.env.computerRemotePr`:
    PRs are not checked for the SSH host here) instead of running `gh` against
    a nonexistent local path. `EnvVarsBlock` already shows its local-only
    notice (`env-vars-remote`).

### Subagents and running terminals blocks

The title bar keeps only the single Environment entry; subagents and running
terminals live in the panel as blocks.

- **Subagents** follows the current chat: it appears only while that chat has
  runs and hides when it has none. The block head counts running subagents
  (hidden at 0); rows show only a status dot (running/completed/failed/
  cancelled/finished styles; the localized status text is exposed through the
  dot's tooltip and accessible name, never as a visible label), description,
  `type · model` identity (only CLI-supplied fields, model without the
  `provider__` prefix; child session ids stay internal) and a counter line.
  Clicking a row closes the
  dropdown (a pinned dock stays open) and opens the right-rail Subagents viewer
  on that child. Output stays in the viewer.
- **Running terminals** lists only commands the agent moved to the background
  (`session://background_task`), never user-started Side Workbench shells. It
  appears while at least one task is live, sorts the current chat's tasks
  first, shows description/cwd, owning chat title and command, and keeps the
  block head count. Clicking a row closes the dropdown and jumps to the owning
  chat; each row has a terminate control and multiple rows add "Terminate all"
  (`session_kill_background_task`, removing finished tasks from the store).

## Active-env indicator

`EnvInfoButton` fetches `session_env_get` when the active chat changes and
shows the saved variable count on the chrome entry; `EnvVarsBlock` reports its
load/save count through `onCountChange` so the badge updates without closing the
panel. The badge is hidden for drafts without a session and for SSH projects
(local env is not injected remotely).

## Agent runtime environment variables (session-scoped)

Users can inject key/value env vars into one chat's agent runtime — for example
a test `*_API_KEY` + `*_BASE_URL` while debugging an agent that runs with only
a small inherited environment. The **agent runtime is the primary target**;
local terminals opened in the same workspace inherit the same values as a side
benefit because they open in the workspace the agent runs in.

- **Scope & lifetime**: host memory keyed by App session id
  (`src-tauri/src/session_env.rs`); never written to disk, never logged, cleared
  on `session_delete` and app quit. Forked sessions start empty.
- **Agent runtime**: `SpawnOptions.extra_env` applies the pairs after the
  app-managed env (`GROK_HOME`, proxy, sandbox, MCP toggles) on local spawns.
  WSL forwards the extra keys through `WSLENV`. SSH cannot forward local env
  and an ACP TCP server has no local process env (the panel shows the
  local-only notice in both modes). Warm-reused processes are only reused when
  their spawn-time env
  digest matches; a prewarmed process is never reused for a session that has
  env vars. Changing vars calls
  `soft_respawn_with_reason("session_env")` when the session is the live slot
  (deferred if mid-turn), so a parked process with the old digest cold-spawns.
- **Terminal shells (side benefit)**: `pty_host::spawn` resolves
  `owner_key = session:<id>` to the same vars; new shells created after saving
  see them. Existing shells keep their spawn env until restarted. SSH terminals
  cannot receive local env.
- **Validation** (`src/lib/sessionEnv.ts` + `session_env.rs` keep the same
  rules): max 64 vars; key `[A-Za-z_][A-Za-z0-9_]*` ≤ 128 chars, unique
  case-insensitively; value ≤ 16 KiB UTF-8 bytes, no NUL; total block ≤ 32 KiB;
  reserved names `GROK_HOME`, `GROK_SESSION_ID`, `WSLENV`, `GROK_APP_*`.
  Values stay masked in the UI until revealed.
- **Commands**: `session_env_get(id)` → `{ sessionId, vars }`;
  `session_env_set(id, vars)` → `{ sessionId, vars, agentRestart }`
  (`"requested"` when this chat has a tracked agent process — live, background
  or parked — and a soft respawn was queued/flushed; `"none"` when nothing is
  running, so the next spawn reads the new env; a deferred respawn finishes
  when the chat goes idle).

## Pull request list and PR monitor

The **Pull request** block lists the repository's open PRs through
`usePrMonitor` (`git_pr_list` → `gh pr list --json`), up to 30, newest update
first; there is no separate "Open pull requests" block and no current-branch
card:

- **Compact rows**: collapsed rows show a status dot, `#number title` and
  trailing open-in-browser + watch bell buttons. Clicking a PR row unfolds /
  folds it in place. The unfolded detail shows localized state / draft /
  conflict / watching badges, relative update time, and expanded CI detail
  fetched from `git_pr_checks(project_path, number)`: every check, failures /
  pending / cancelled prioritized first, in a bounded scroll area; linked
  check rows open the CI job. Clicking a row never navigates to Settings →
  PR hub.
- **Inline PR watch**: each row's bell mounts / unmounts a host watch for this
  chat (`pr_monitor_watch` / `pr_monitor_unwatch`). Watched state, the header
  `{count} watching` chip, pending wakes, last delivered change and poll/watch
  errors show inline. Watched PRs missing from a failed `gh pr list` read stay
  visible from their host watch snapshot.
- **Live list**: while the panel is enabled (visible, desktop host, git
  project), `usePrMonitor` polls `git_pr_list` every 30 s and on visibility
  return; each repo-list refresh also re-reads any unfolded CI detail, and the
  header refresh button additionally re-reads the watches. Hidden documents
  stay quiet. The `pr_monitor_state` watch read stays push-driven (subscribe,
  panel open, bell click) — no timer.
- **Honest empty / error states**: no open PRs → "No open pull requests". No
  `gh` / no git / not a repo / read failure maps the host's soft-fail reason to
  a localized hint (watched rows still render when present). The app never
  invents a PR.
- Watching and the PR list are GitHub-only (`gh`); the old
  `git_vcs_status` / GitLab `glab` card and its client hook were removed end to
  end.
- **No app notifications for CI/comment changes**: the host still delivers the
  follow-up turn into the watching chat, and the client ignores
  `pr-monitor://wake` — no toast, no OS notification, no UI interruption.

The composer branch menu no longer hosts PR monitoring; the environment entry is
the single authoritative source of PR state, watches and the repo PR list.

## Tests

- `src/lib/sessionEnv.test.ts`, `src/lib/prMonitor.test.ts` — pure
  models/validation.
- `src/components/side-workbench/env/EnvVarsBlock.test.tsx`,
  `env/EnvChangeRequestBlock.test.tsx`, `env/EnvSubagentsBlock.test.tsx`,
  `env/EnvBackgroundTasksBlock.test.tsx`, `env/envComputerModel.test.ts`,
  `EnvInfoButton.test.tsx` (includes computer selector loading / empty / error /
  retry / non-Tauri states, SSH path picker, trust + move confirmation and SSH
  remote context honesty) — UI behavior.
- `src/hooks/usePrMonitor.test.tsx` — host-push/watch reconcile behavior.
- `src-tauri/src/session_env.rs`, `src-tauri/src/pty_host.rs` — Rust
  validation/env wiring tests.
