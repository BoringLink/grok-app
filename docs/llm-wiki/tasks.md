# Tasks — the project task store, task sessions, land and the Done gate

A project's tasks are its requirements, shared by the user and every session
in the project. The host owns them (ADR 0009): one SQLite store per project,
written only through host functions that the Tasks tab (actor = user) and the
agent's `tasks` MCP tools (actor = the calling session) both call. A session
**claims** a task to execute it, usually in its own **task worktree**; when
the work is done it **lands** the branch (a local fast-forward of the base
branch), passes the **Done gate**, and — for a task session started by
`task_start_session` — the host collects the worktree, then archives the session.

Vocabulary: `CONTEXT.md` → 任务系统. Code: `src-tauri/src/tasks/`,
`src-tauri/src/task_sessions.rs`, `scripts/tasks-mcp.mjs`,
`src/components/side-workbench/TasksTab.tsx`, `src/lib/projectTasks.ts`.

## Store

- `{app_data}/tasks/{key}.sqlite`, `key = p-` + 24 hex chars of the SHA-256
  of the canonical project path (`/repo` and `/repo/` share one store).
  Nothing is written into the project folder. Read-only callers (sidebar chips,
  startup cleanup) skip projects that never had a task and create no file.
- Every write is an IMMEDIATE transaction: two writers (two processes, two
  sessions) serialize on the SQLite write lock; the loser waits up to 5 s.
- Writes that take a version are checked: a stale `version` is refused with
  `version_conflict` (`expected`, `actual`), never overwritten.
- Every committed write emits `tasks://changed` `{ projectKey, projectPath,
  taskIds }`; the Tasks tab and the sidebar chips reload on it.
- History is append-only and outlives a deleted task. Actions: `created`,
  `updated`, `deleted`, `claimed`, `released`, `landed`, `archived`.

## Task

| Field | Meaning |
| --- | --- |
| `id` | UUID |
| `key` / `seq` | `T-{seq}`, project-scoped, never reused |
| `title` | 1–500 characters, trimmed. There is no description field |
| `status` | see below |
| `assignee` | `none` · `human` · `session` (`sessionId`). Assignment is not a claim |
| `parentId` | one level only: a parent has no parent, a child has no children |
| `blockedBy` | ids of every blocker, finished or not; self-blocks and cycles are refused |
| `blocked` | derived: some blocker is neither done nor canceled |
| `claim` | `{ sessionId, claimedAt, stale }`; `stale` is computed at read time |
| `landState` | `landed` after a successful `task_land`, else `null` |
| `cleanup` | `kept_worktree` · `failed` · `null`; cleared when the task is reopened |
| `worktree` | `{ sessionId, branch, baseBranch }` while a task worktree is recorded |
| `source` / `externalId` | `local` / `null` (see Tracker source) |
| `createdBy`, `createdAt`, `updatedAt`, `version` | bookkeeping; every write bumps `version` |

### Statuses

`backlog` · `todo` (default) · `in_progress` · `in_review` · `done` ·
`canceled`. Done and canceled are **finished**: they block nothing and cannot
be claimed. **Blocked** is not a status; it is derived from unfinished
blockers and shown as a badge.

### Ready rule

A task is **ready** when it is unfinished, not assigned to `human`, and has
no unfinished blocker. Whether it is claimed is separate: `task_list
readyOnly` returns ready tasks claimed or not; `task_next` returns the ready
task with no live claim, oldest first (`createdAt`, then `seq`). Tasks
have no priority: ready tasks are picked up in parallel as soon as they are
unblocked.

## Claims

- A claim makes one session the task's executing session **and** its
  assignee, in one transaction: of two racing claims exactly one wins, the
  other gets `already_claimed`.
- Only ready tasks can be claimed (`not_ready`, with the reason: finished,
  assigned to the user, or unfinished blockers) — except for **pre-claim**,
  below. Claiming a task you already hold changes nothing.
- A task assigned to `human` is the user's to hand over: agents can neither
  claim it nor change its assignee (`task_update` with `patch.assignee` →
  `not_ready`, nothing written). Its other fields stay editable.
- **Stale claim**: the claiming session has no live agent process (the session
  manager's liveness query, installed at startup). A stale claim counts as
  absent and is taken over by the next claim. Until the query is installed
  every session counts as live, so nothing is taken over on missing
  information.
- A takeover (or any claim) keeps the task worktree recorded for an earlier
  claimant, so finish cleanup still handles it; only a claim that records a
  new task worktree (`task_start_session`, *Assign to session…* in a linked
  worktree) replaces it, and its `branch` history change names the replaced
  one (`branch`, `base`, `sessionId`). That session and its worktree then stay
  as ordinary sidebar items.
- Release: the claimant or the user; another session gets `already_claimed`.
  Releasing clears a session assignee equal to the claimant and forgets that
  session's task worktree record. No claim → no write.
- Assigning the task to anyone but the claimant ends the claim.
- **Pre-claim**: one predicate (`tasks::store::blocker_released_for`). A
  finished blocker never holds a dependent back. For a claim made on behalf of
  a session (agent claim, agent `task_start_session`), an unfinished blocker
  also counts as released when it is `in_review`, claimed by **that** session,
  and — if it has a task worktree of that session — already landed. A blocker
  without one (assigned through *Assign to session…* outside a linked
  worktree, or whose recorded worktree belongs to an earlier claimant) has no
  branch of the caller to land, so `in_review` + own claim suffices. User (UI) claims never pre-claim.

## Task session (`task_start_session`)

One call, all or nothing (`tasks/session_start.rs`):

1. Check the task is claimable by a new session (ready, not live-claimed;
   pre-claim applies for an agent caller). These refusals create nothing.
2. Require a local git repository with a commit (`no_git`; SSH projects
   included). The base is the main checkout's current branch, or its HEAD
   commit when detached.
3. Create a worktree on a new branch `<type>/t-<seq>-<clean-ascii-slug>` (`<type>` ∈ `feat` / `fix` / `refactor` / `chore` chosen from the task title by `branch_type_for` — see `git-worktrees.md` for the exact keyword table): the task title is
   cleaned by `clean_ascii_slug` (strip leading list markers `- ` / `* ` / `1. ` and `T-n` / `#n` refs,
   `Refactor the` / `Fix the` filler, drop stop words, lowercase ASCII kebab-case only, ≤ 5 words;
   leading `<type>-` stripped from the slug)
   and cut at **word boundaries** so the slug (`t-<seq>-` plus task slug) fits in **48 characters**
   (full branch well under the 120-byte cap, e.g. `feat/t-12-add-login`); `<type>/t-<seq>-<8 hex of SHA-256(title)>`
   when the title yields no ASCII slug (e.g. CJK-only, deterministic and pure ASCII); `-2`…`-5` on a name clash
   (applied to both the branch leaf and the flat worktree directory name `<type>-t-<seq>-…`, since branch
   names may contain `/` while directory names do not). Every task branch passes `is_valid_session_branch`
   (strict git ref rules + 120-byte cap) and `git check-ref-format --branch`. Placed
   like the sidebar's *New worktree session* for the current session data mode.
4. Create a session bound to that worktree: title `T-12 <clean-task-title>`
   (leading list markers stripped, original task wording preserved), `source`
   `task`, in the task's project.
5. Claim the task for the new session (history actor: the calling session, or
   the user from the UI) and record `task_worktrees` (path, branch, base) —
   history adds a `branch` change.
6. Send the opening prompt in the app language (origin `task_session`): the
   task, that it is claimed, the branch and base, the **context block**, the
   tasks tools, and the finishing flow.

**Context block** (`tasks/pull.rs`, BOR-243), read right after the claim, so
it matches the snapshot N the worktree was cut from:

- the spec sections the task cites, quoted (each ≤ 1500 chars; a cited id
  missing from the recorded spec is named as missing);
- each blocker as `T-n title (status)`, the contract on that edge, and its
  handoff as `interfaces` / `decisions` / `followUps` / `summary` / `files`
  lines (≤ 1200 chars);
- up to 5 lands at or before N whose touched files hit the declared area
  (only the files inside it). A fresh task has no area yet; a session that
  takes over a dead session's claim keeps the area that session declared
  (a release drops it with the worktree row).

Spec bodies, contracts and handoffs are quoted as written; the headings are
localized. The block is cut at 6000 chars, then a pull hint names
`task_spec`, `task_handoff_read` and `task_changes` (after `#N`) instead of
scanning the repository. Nothing else is indexed or attached.

A failing step undoes the earlier ones in reverse (release the claim, delete
the session, safely remove the worktree and its branch — never forced); what
the rollback could not undo is appended to the error `message`.

| Error | When |
| --- | --- |
| `not_found` | no such task |
| `not_ready` / `already_claimed` | step 1 |
| `no_git` | step 2 |
| `start_failed` | worktree, session row or prompt delivery failed (rolled back) |
| `retry_later` | agent process pool full, or the first turn did not start within 15 s (rolled back) |

Settings: an agent caller's new session inherits the caller's effective
model, provider, effort and permission mode; the Tasks tab uses project / app
defaults. A prompt queued behind a running turn counts as success
(`turn: "queued"`). Reply: `{ ok, task, sessionId, worktreePath, branch,
baseBranch, turn: "started" | "queued" }`.

**Assign to session…** (Tasks tab): the user picks one of the project's open
sessions; the host claims the task for it (actor user, no pre-claim) and sends
the same opening prompt. When that session works in a linked worktree, its
branch and the main checkout's branch are recorded as the task worktree —
for land only: the record is not `owned`, so finish cleanup and the startup
resume never archive that session or collect its worktree (only what
`task_start_session` created is `owned`). Otherwise nothing is recorded and
the prompt omits the branch sentence. A prompt that cannot be delivered
releases a claim made by this call.

The sidebar shows a `T-n` chip on sessions that claim an unfinished task
(lowest key plus a count for several; hover lists the titles).

## Land (`task_land`)

`tasks/land.rs`. The caller must hold the claim (`already_claimed` when
another session does, `forbidden` when nobody does), the task must be
`in_review`, and a task worktree of **the caller** must be recorded (both
`invalid_input`). Lands of one project run one at a time (a call that would
wait is queued, see [Land queue](#land-queue)); projects never wait on each
other, and the store lock is never held during git.

Checks, in the main checkout, in order:

| Refusal | Condition |
| --- | --- |
| `conflict` | not a git repository, no main checkout, the base is not a local branch, or the task branch is missing |
| `main_dirty` | uncommitted changes to tracked files (untracked files do not count); the message lists up to 10 |
| `base_moved` | the task branch does not contain the base branch's current HEAD: merge the base into the task branch, commit, call again |
| `conflict` | the base is checked out in another (non-main) worktree, or git refused (git's message included) |

Then fast-forward only: base checked out in the main checkout → re-check
right before the merge that the main checkout is still on the base
(`symbolic-ref HEAD`; switched → `conflict`) at the checked commit (moved →
`base_moved`), then `git merge --ff-only` there (its files follow); checked out nowhere → `git update-ref`
with the old value as guard. Never a push, never a force. The result is
verified (base == task branch HEAD, else `conflict`).

Success sets `landState = landed`, appends a `landed` history row (`land:
{ commit, branch, base }`, actor the session) and emits `tasks://changed`.
**The task stays `in_review`**; done is the agent's next step. Reply: `{ ok,
task, landedCommit, branch, baseBranch }`.

## Land queue

`tasks/land_queue.rs` (BOR-247). Landing is the one hard mutual exclusion,
and the host orders it. A `task_land` that passes the claim / status /
worktree / spec checks is admitted or queued at once — it never blocks:

- **Queued** when another land of the project runs or sessions are already
  waiting: `land_queued` (409) with `position` (1 = next) and `behind` (the
  task landing now or queued just ahead). The ledger gets `land_queued`
  (task, position, behind) the first time; asking again keeps the place.
- **First come, first served**: while sessions wait, only the head may land.
  A second call for a task whose land is running gets `retry_later`.
- **After a land**: every queued session is told the new base commit —
  the head `land_queue_turn` ("your turn: merge the base, call task_land
  again; task_handoff_read shows what landed"), the rest `land_queue_wait`
  with their position. A failed land does not move the base: the head is
  told `land_queue_next`. Failing sessions are not requeued; they call again.
- **Lifetime**: entries live in memory with their session process. Dead
  sessions are dropped (ledger `land_dequeued`, reason `dead`); a head that
  does not land within 15 minutes of being told loses its turn (`expired`).
  The notice loop sweeps each project every tick, so a dead head never
  stalls the line.

## Dry merges

`tasks/dry_merge.rs` (BOR-249). From the notice loop, the host merges the
committed heads of running task branches with `git merge-tree --write-tree`
(no checkout is touched): each branch against its base branch, then each
pair. It catches conflicts neither session declared in its scope.

- **Told before landing**: a pair that conflicts tells both sessions
  `dry_merge_pair` (the other task and the files); a branch that conflicts
  with its base tells its session `dry_merge_base`. The ledger gets one
  `dry_merge_conflict` (task, other or null, files) per new conflict.
- **Bounded**: at most one pass per project per 60 s, at most 40 merges per
  pass, and a pair (or branch and base) is merged again only after one of
  its heads moved. A conflict is told once per pair of heads, and again
  after either branch moves while it still conflicts.
- **Scope**: only running sessions with a live process and a task worktree;
  uncommitted edits are not seen until they are committed.

## Done gate (agents only)

`task_update` with `patch.status = done` (from any other status), checked in
the same transaction as the write — a refusal leaves the task exactly as it
was:

1. `review` must be `"passed"` → else `review_required`.
2. `started: string[]` must be present (keys or ids of the tasks this session
   started sessions for; `[]` is fine) → else `invalid_input`. `review` /
   `started` without a done patch are `invalid_input` too.
3. The task must not be claimed by another live session → `already_claimed`.
4. Every task that becomes ready only because this one finishes (a dependent
   whose other blockers are all finished, itself unfinished and not assigned
   to `human` — `task_get → unblocksOnDone`) must be claimed by a live
   session → else `ready_unclaimed` with `keys`.

The agent passes step 4 by starting those tasks first: once its own task is
`in_review` and landed, pre-claim lets `task_start_session` claim the
dependents for new sessions. On success the history row records `review` and
`started` (as keys), and the reply carries `newlyReady` with their claims.

The user is not gated: the Tasks tab sets any status. Agents cannot create a
task as done and cannot delete (they cancel).

## Finish cleanup and badges

`tasks/finish.rs`, triggered after a committed write moves a task to done or
canceled (agent route or Tasks tab). Runs in the background, off the store
lock; it never fails or rolls back the status write. Only tasks with a
recorded, `owned` task worktree (created by `task_start_session`) are touched:

| Finished as | Cleanup | Tasks tab |
| --- | --- | --- |
| done, landed | wait for the claimant's turn to end, safely collect the worktree and branch, then archive the session, release the claim, forget the worktree, `archived` history row; emits `tasks://changed` and `sessions://changed` | **Landed** |
| done, not landed | nothing | **Not landed** (hover: branch → base) |
| canceled, no commits beyond the base | same as done + landed | — |
| canceled with unlanded commits | keep worktree, branch, claim and session; `cleanup = kept_worktree` | **Worktree kept** (click opens the session) |
| collection failed (the session is not archived), archive failed, or the turn never ended | task stays finished; `cleanup = failed`, reason in history (`cleanupDetail`) | **Cleanup failed** (click opens the session) |

- The turn wait polls `session_turn_busy` from 0.5 s doubling to 15 s, 250
  polls (a bit over an hour), then fails. A task reopened (or re-started)
  meanwhile is left alone.
- Collection is never forced: a dirty or locked worktree stays and is named in
  the reason. A task branch is deleted when the base contains it, also after a
  ref-only land.
- Reopening a task clears `cleanup`.
- **Resume at startup**: once the app starts, a background pass over every
  local, trusted project with a task store runs the same cleanup (as the user)
  for finished tasks that still record an `owned` task worktree — done and landed, or
  canceled — skipping cancels already flagged `kept_worktree`. It never blocks
  startup. It is idempotent: an archived task forgets its worktree and a kept
  one is flagged; a failure stays *Cleanup failed* and is retried on the next
  start.

## Finishing flow (what the agent is told)

The opening prompt gives steps 1–5; the MCP instructions give the same
steps plus step 6:

1. `task_claim` (task sessions start claimed), set `in_progress`, work.
2. Set `in_review`; run a Reviewer subagent on the changes; fix what it finds.
3. Merge the base branch into the task branch, commit, `task_land`. On
   `base_moved` merge again; on `main_dirty` the user must commit or stash.
4. `task_get` → `unblocksOnDone`; `task_start_session` for each.
5. `task_update` status `done`, `review: "passed"`, `started: [...]`.
6. Once the turn ends the host removes the worktree, then archives the session.

## Task notices (host push)

`tasks/relevance.rs` (rules), `tasks/notify.rs` (inbox, scope, cursor,
composition), `tasks/notice_i18n.rs` (16 locales), `task_notices.rs` (loop).
A running task session = an unfinished task claimed by the session recorded
on its task worktree.

- **Relevant** (never the session's own writes): its task edited (not
  `review` / `started` / `handoff` / spec ack fields), canceled, deleted,
  split or released; its blocker set changed, or a blocker changed status,
  landed or was deleted; a contract on one of its edges changed; a fix task
  was opened for one of its blockers (`fix_opened`); another
  session's land touched its **effective scope**. Anything else is no push.
- **Effective scope** = declared area (`task_scope`) ∪ files the worktree
  changed since its start commit plus untracked files (refreshed at each turn
  boundary) ∪ spec sections read. New files outside a declared area prompt
  the session once (`scope_growth`); new files inside another running
  session's scope tell that session once (`scope_overlap`).
- **Inbox** (`task_inbox`, unique `(session, dedup)`): scope notices, one
  spec-revision notice per revision, land queue and mailbox notices, and later
  dry-merge notices.
- **Delivery**: every 6 s the host visits each running task session whose
  process is alive and whose turn is not busy, refreshes its scope, and sends
  at most one host turn (origin `task_notice`, localized, ≤ 8 lines + "…and N
  more", ≤ 2400 chars). A busy session waits for the next tick, so a notice
  never lands mid-tool. Delivery (started or queued) advances the session's
  cursor and marks the inbox rows delivered; with nothing relevant the cursor
  advances silently.
- **Catch-up points** (same lines, same cursor): the turn runner puts the
  summary ahead of a running task session's prompt at **turn start** (not on
  the host's own notice turns); `task_land` replies carry `catchUp`, and so
  does its `base_moved` refusal; a `task_update` to done carries `catchUp`.
  Nothing relevant → no `catchUp` at all. Summaries are capped and point to
  `task_changes` for the rest.

## Edge contracts

`tasks/contracts.rs`. A blocker edge (`task_blockers`) may carry a
**contract**: what the dependent expects from the blocker (an API shape, a
file, a behavior). Rows carry `contracts: [{ blocker, contract, changedAt }]`
(UI: `blockerId`), and the Tasks tab shows each one under its blocker with an
inline editor.

- **Set** by the user (Tasks tab, `tasks_set_contract`) or any session
  (`task_contract`) on the dependent. Clears `changedAt`, bumps the
  dependent, writes a `contract` history row.
- **Changed by the blocker**: `task_handoff` may list
  `contracts: [{ dependent, contract }]` for dependents whose contract the
  work changed. Each sets `changedAt` (UI badge "Changed") and bumps the
  dependent.
- Either way the ledger gets a `contract_changed` entry (task = blocker,
  `payload.dependentId`, `previous`, `contract`, `source: set|handoff`), and
  only the dependent's running task session is told (`contract_changed`
  notice). The `contract` history field never triggers a "task edited" notice.

## Session mailbox

`tasks/mailbox.rs` (BOR-248). Running sessions send each other short
messages through the host; nobody waits for an answer. Kinds: `intent`
("I will change `addNote` in `src/store.js`"), `notice` (default), `question`.
Each message is stored (`task_messages` + `task_message_recipients`), becomes
an inbox line per recipient (delivered by the notice loop at the recipient's
next turn boundary: `mail_intent` / `mail_notice` / `mail_question` /
`mail_reply`, text clipped to 400 chars), and the ledger gets a `message`
entry (task = the sender's task; id, kind, from, to keys, broadcast,
replyTo, text clipped to 300, files, expiresAt).

- **Default recipients**: live running task sessions on a dependency edge
  with the sender's running task (either direction), plus those whose
  effective scope overlaps the sender's (declared areas and observed files;
  an intent's files count as the sender's). A session that runs no task must
  address tasks.
- **`to: [keys]`**: those tasks' running sessions (`not_found` for an unknown
  key, `invalid_input` when the task has no running session).
- **`all: true`**: every running session of the project; at most 1 per
  session per 30 minutes (`retry_later`), recorded with `broadcast`.
- **`replyTo: id`**: only to the original sender, and only by a recipient of
  that message (`not_found` otherwise).
- **Limits**: text ≤ 1000 chars; ≤ 8 messages per session per 10 minutes
  (`retry_later`); the same kind + text from the same session within 30
  minutes is not resent (`duplicate: true`, the earlier id).
- **Soft claims**: an `intent` with `files` (≤ 50) stands for `ttlMinutes`
  (default 30, 1–120). `task_inbox` lists live soft claims to everyone; one
  lapses on expiry, when its session dies, or when its task is no longer
  claimed by that session or is finished. It blocks nothing. A task's own
  live soft claims also show in `task_get` (`softClaims`) and in its detail
  in the Tasks tab (`tasks_soft_claims`, polled every 30 s).

## Fix tasks

`tasks/fixes.rs`. A done task is never reopened. A defect found after it
finished (status `done`, or `landState: landed`) gets a **fix task** whose
`fixes` column names the defective task. Opened by the user (Tasks tab:
*New fix task* in the row menu or the detail's *Fixed by* section,
`tasks_create_fix`) or any session (`task_fix`), in one transaction:

- The fix is created in `todo`, titled `Fix T-n: <title>` unless a title is
  given, with a `fixes` history row.
- With `blockDependents` (default true) the fix becomes a blocker of the
  defective task's **unstarted** dependents (`backlog`/`todo`, no claim), so
  they wait for the fix.
- Started dependents are not touched. The ledger gets a `fix_opened` entry
  (task = the defective task, `payload.fix`, `fixed`, `title`, `blocked`,
  `started`), and every running dependent session is told (`fix_opened`
  notice).
- The defective task is bumped with a `fixedBy` history row (quiet: never a
  "task edited" notice). `task_get` lists `fixedBy` keys; rows carry `fixes`.

## Steps and plan

- **Steps** are the agent's own ACP `plan` entries, never tasks. The chat
  shows them as a step card at the live end of the thread while any step is
  pending or in progress (unless the user closed it); a fully finished list
  disappears and is never written into the transcript (`src/lib/stepCard.ts`).
- The Host injects an always-on **Steps** rule into every local session's
  `grok --rules` (`steps_session_rules` → `merge_extra_rules` in
  `official_aux.rs`): keep Steps consistent with the real work process as it
  happens, and check/correct mismatches silently — never tell the user that it
  will check or that it checked.
- **Plan** is plan mode's Markdown file. The Plan panel reads it through
  `session_plan_file_read`, which only reads the `plan.md` the host resolves
  for the session's agent session directory (symlinks are not followed;
  unchanged reads skip the body by fingerprint). The panel polls every 2 s
  while visible and falls back to the plan body received over the session when
  the file is missing or unreadable (`src/lib/planFile.ts`).

## Agent MCP tools

The `tasks` MCP (`scripts/tasks-mcp.mjs`, injected per session by
`tasks/mcp.rs`; env `GROK_APP_TASKS_ENDPOINT`, `GROK_APP_SESSION_ID`) calls the
loopback routes as its session. Every tool takes a key (`T-12`, any case) or
an id. A failed call returns `code: message` (plus `ready_unclaimed: [keys]`).

Errors every tool can return: `invalid_input` (missing `session_id`, bad
body), `forbidden` (unknown session, or its project is not trusted),
`not_found`, `storage`, and `unauthorized` (bad token).

| Tool | Does | Specific errors |
| --- | --- | --- |
| `task_list` | rows; filter `status[]`, `readyOnly` | `invalid_input` (unknown status) |
| `task_get` | row + `children`, `unblocksOnDone`, `fixedBy`, `softClaims`, `createdAt`, `updatedAt`, newest 10 history rows | — |
| `task_create` | `title`, `status?` (not done), `parent?`, `blockedBy?` in one transaction | `invalid_input` (title, status done, nested parent) |
| `task_update` | `version` + `patch{title,status,assignee: none\|me,parent (null clears),addBlockers,removeBlockers}`, `review?`, `started?`; reply `{ task, newlyReady }` | `version_conflict`, `invalid_input`, `not_ready` (assignee change on a task assigned to `human`), `review_required`, `already_claimed`, `ready_unclaimed` |
| `task_claim` | claim for this session (pre-claim applies) | `not_ready`, `already_claimed` |
| `task_release` | end this session's own claim | `already_claimed` (someone else's) |
| `task_land` | fast-forward the base to the task branch; queued when another land runs | `forbidden`, `already_claimed`, `invalid_input`, `main_dirty`, `base_moved`, `conflict`, `land_queued`, `retry_later` |
| `task_next` | the next ready, unclaimed task, or none (read only) | — |
| `task_start_session` | worktree + session + claim + opening prompt | `not_ready`, `already_claimed`, `no_git`, `start_failed`, `retry_later` |
| `task_split` | split own task into subtasks (parent keeps the claim; subtasks inherit unfinished blockers) | `version_conflict`, `not_ready`, `invalid_input` |
| `task_follow_up` | new task blocked by this one | `version_conflict`, `not_ready`, `invalid_input` |
| `task_flag_breakdown` | flag the breakdown; creates a re-plan task that blocks unstarted dependents | `version_conflict`, `not_ready`, `invalid_input` |
| `task_handoff` | write the handoff note (host fills commit and touched files from the land diff); required before done on a landed worktree task; `contracts?` updates edge contracts to dependents | `version_conflict`, `not_ready`, `invalid_input` |
| `task_ack_spec` | acknowledge the current spec revision: `unaffected` / `adjusted` / `needs_replan` | `version_conflict`, `not_ready`, `invalid_input` |
| `task_scope` | declare the area (paths, `dir/`, `prefix*`) the task expects to change; replaces the previous one | `not_ready`, `already_claimed`, `invalid_input` |
| `task_contract` | set (or with no `contract`, clear) what the task expects from one of its blockers; restating the same text is a no-op | `version_conflict`, `invalid_input` (not an edge, over 2000 chars) |
| `task_fix` | open a fix task for a done or landed task (`title?`, `blockDependents?` default true); reply `{ fix, fixes, blocked, told }` | `invalid_input` (task not done or landed) |
| `task_send` | message other running sessions: `kind` (`intent` / `notice` / `question`), `text`, and `to` / `all` / `replyTo` (or default routing), `files` + `ttlMinutes` for an intent's soft claim; reply `{ id, recipients, broadcast, duplicate, softClaim }` | `invalid_input`, `not_found`, `retry_later` (rate limited) |
| `task_inbox` | messages to this session after `after` (≤ 50, oldest first) and the project's live soft claims | — |
| `task_changes` | change-record entries after `after` (default: the session's earliest snapshot), `relevant` (default: true when the session runs a task; same rules as notices), `limit` ≤ 200 (default 50); reply `{ head, scannedTo, relevant, entries: [{ seq, kind, task, actor, at, payload }] }`, continue from `scannedTo` (one call reads ≤ 2000 entries) | `invalid_input` (`relevant: true` without a running task) |
| `task_spec` | no `section`: `{ revision, sections: [ids] }`; with `section`: its text — and the section joins the scope of the session's running tasks | `not_found` (unknown section) |
| `task_handoff_read` | a task's handoff note, land state, and the contracts its dependents hold it to | — |

There is no delete tool. Rows are compact: relations as keys, `assignee` as
`none` / `human` / `me` / `session:<id>`, `claim` with `mine` and `stale`,
`landState`, `version`.

## HTTP routes

Same listener and token as the [session API](./session-api.md)
(`Authorization: Bearer` or `x-grok-token`). Every route requires
`?session_id=`; the host resolves that session's `projectId` to the project
**root** (worktree sessions too) and acts as that session.

| Method | Path | Tool |
| --- | --- | --- |
| GET | `/v1/tasks?status=a,b&ready_only=` | `task_list` |
| POST | `/v1/tasks` | `task_create` |
| GET | `/v1/tasks/next` | `task_next` |
| GET | `/v1/tasks/changes?after=&relevant=&limit=` | `task_changes` |
| GET | `/v1/tasks/spec?section=` | `task_spec` |
| POST | `/v1/tasks/messages` | `task_send` |
| GET | `/v1/tasks/messages?after=` | `task_inbox` |
| GET | `/v1/tasks/{task}` | `task_get` |
| PATCH | `/v1/tasks/{task}` | `task_update` |
| DELETE | `/v1/tasks/{task}` | none — always 403 `forbidden` |
| POST | `/v1/tasks/{task}/claim` | `task_claim` |
| POST | `/v1/tasks/{task}/release` | `task_release` |
| POST | `/v1/tasks/{task}/land` | `task_land` (no body) |
| POST | `/v1/tasks/{task}/session` | `task_start_session` (no body) |
| POST | `/v1/tasks/{task}/split` | `task_split` |
| POST | `/v1/tasks/{task}/follow-up` | `task_follow_up` |
| POST | `/v1/tasks/{task}/flag-breakdown` | `task_flag_breakdown` |
| POST | `/v1/tasks/{task}/handoff` | `task_handoff` |
| GET | `/v1/tasks/{task}/handoff` | `task_handoff_read` |
| POST | `/v1/tasks/{task}/ack-spec` | `task_ack_spec` |
| POST | `/v1/tasks/{task}/scope` | `task_scope` |
| POST | `/v1/tasks/{task}/contract` | `task_contract` |
| POST | `/v1/tasks/{task}/fix` | `task_fix` |

Errors: `{ ok: false, code, message, …fields }`.

| HTTP | Codes |
| --- | --- |
| 400 | `invalid_input` |
| 401 | `unauthorized` |
| 403 | `forbidden` |
| 404 | `not_found` |
| 409 | `version_conflict`, `already_claimed`, `not_ready`, `review_required`, `ready_unclaimed`, `no_git`, `main_dirty`, `base_moved`, `conflict`, `spec_changed`, `land_queued` |
| 500 | `storage`, `start_failed` |
| 503 | `retry_later` |

## Tasks tab (user)

⌘T / Ctrl+T (`sideTasks`, remappable in Settings → Shortcuts) opens the
Tasks tab, or focuses it when it is already open. The side browser has no
default chord; users can bind one.

Create, rename, status, *Assign to me* / *Unassign* (assignee
`human` / `none`), parent, blockers, delete (detaches children and
dependents, each with a history row; history is kept), *Release claim*,
*Start session*, *Assign to session…*, *Open session*, history, and the land /
cleanup badges above. Field and relation writes (update, delete, blockers,
parent) are version-checked like agent writes; *Release claim*, *Start
session* and *Assign to session…* are not — they act on the current claim
(release ends whatever claim is there, live or stale; start and assign go
through the claim checks). Tauri commands are `tasks_*` in
`src-tauri/src/tasks/mod.rs` and `src-tauri/src/task_sessions.rs`.

## Tracker source

`tasks/source.rs` defines the interface only: a `TrackerSource` names its
`TaskSource` and maps statuses to a tracker-neutral category (`Backlog`,
`Unstarted`, `Started` = in progress + in review, `Completed`, `Canceled`).
Tasks carry `source` and `externalId`. Only the local source exists; no
external tracker is synced.
