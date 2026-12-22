/**
 * Project tasks — wire types of the host task store and pure view helpers for
 * the Tasks side tab. No Tauri / DOM / i18n side effects.
 */

import type { MessageKey } from "@/i18n";

/** Workflow order; the Tasks tab renders one section per status in this order. */
export const TASK_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "canceled",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export type TaskAssignee =
  | { kind: "none" }
  | { kind: "human" }
  | { kind: "session"; sessionId: string };

export type TaskActor = { kind: "user" } | { kind: "session"; sessionId: string };

export type ProjectTask = {
  id: string;
  /** Project-scoped short key, `T-{seq}`. */
  key: string;
  seq: number;
  title: string;
  status: TaskStatus;
  assignee: TaskAssignee;
  source: "local";
  externalId: string | null;
  createdBy: TaskActor;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** One level only: a task with a parent has no children. */
  parentId: string | null;
  /** Every blocker id, finished or not. */
  blockedBy: string[];
  /** Host-derived: some blocker is neither done nor canceled. */
  blocked: boolean;
  claim: TaskClaim | null;
  /** `landed` once `task_land` fast-forwarded the base branch to the task branch. */
  landState: "landed" | null;
  /** What finishing the task left behind for the user to look at. */
  cleanup: "kept_worktree" | "failed" | null;
  /** The task session's worktree branch, while one is recorded. */
  worktree: TaskWorktreeBranch | null;
  /** Handoff note written at land time (BOR-239). */
  handoffNote?: TaskHandoffNote | null;
  /** Spec section ids this task cites (BOR-238). */
  specRefs?: string[];
  /** Spec revision this task was written against or last acknowledged. */
  specRevision?: number | null;
  /** True when a landed spec change modified a cited section. */
  specDrift?: boolean;
  /** A session said this task's breakdown is wrong (BOR-241). */
  breakdownFlag?: TaskBreakdownFlag | null;
  /** What this task expects from each blocker that has a contract (BOR-242). */
  contracts?: TaskEdgeContract[];
  /** Id of the done task this one fixes (BOR-246). */
  fixes?: string | null;
};

/** A defect in a done (or landed) task gets a fix task; done tasks are never reopened (BOR-246). */
export function canOpenFix(task: ProjectTask): boolean {
  return task.status === "done" || task.landState === "landed";
}

export type TaskEdgeContract = {
  blockerId: string;
  contract: string;
  /** Set when the blocker's session changed the contract in a handoff; cleared by a user edit. */
  changedAt?: string | null;
};

export type TaskBreakdownFlag = {
  reason: string;
  /** Key of the re-plan task the flag created. */
  replanKey: string;
  at: string;
};

export type TaskHandoffNote = {
  commit?: string | null;
  interfaces: string;
  decisions: string;
  touchedFiles: string[];
  followUps: string;
  summary?: string;
  at: string;
};

/** The session executing a task. `stale`: that session's agent process is gone. */
export type TaskClaim = { sessionId: string; claimedAt: string; stale: boolean };

export type TaskWorktreeBranch = { sessionId: string; branch: string; baseBranch: string };

export type TaskHistoryAction =
  | "created"
  | "updated"
  | "deleted"
  | "claimed"
  | "released"
  | "landed"
  | "archived";

export type TaskFieldChange = { field: string; from: unknown; to: unknown };

export type TaskHistoryEntry = {
  id: number;
  taskId: string;
  action: TaskHistoryAction;
  actor: TaskActor;
  changes: TaskFieldChange[];
  at: string;
};

/** A running session's announced intent to edit files; blocks nothing. */
export type TaskSoftClaim = {
  task: string;
  mine: boolean;
  files: string[];
  note: string;
  expiresAt: string;
};

export type ProjectTaskList = {
  projectKey: string;
  projectPath: string;
  tasks: ProjectTask[];
};

export type NewProjectTask = {
  title: string;
  status?: TaskStatus;
  assignee?: TaskAssignee;
};

export type ProjectTaskPatch = {
  title?: string;
  status?: TaskStatus;
  assignee?: TaskAssignee;
};

/** `tasks://changed` payload. */
export type TasksChangedEvent = {
  projectKey: string;
  projectPath: string;
  taskIds: string[];
};

/** `tasks_start_session` result: the new session, its worktree and claim. */
export type StartedTaskSession = {
  task: ProjectTask;
  sessionId: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  /** The opening prompt waits behind a running turn. */
  queued: boolean;
};

export type AssignedTaskSession = {
  task: ProjectTask;
  sessionId: string;
  queued: boolean;
};

/** One row of the "Assign to session…" picker. */
export type TaskSessionOption = {
  id: string;
  title: string;
  worktreeBranch: string | null;
  updatedAt: string;
};

/** A claimed, unfinished task and the session executing it (sidebar chips). */
export type SessionTaskClaim = {
  projectPath: string;
  sessionId: string;
  taskId: string;
  key: string;
  title: string;
  status: TaskStatus;
};

/**
 * Host `TaskError` codes the Tasks tab can receive. The agent-only codes (Done
 * gate, land) are left out; a Rust guard test keeps this list in step.
 */
export const TASK_ERROR_CODES = [
  "not_found",
  "version_conflict",
  "invalid_input",
  "already_claimed",
  "not_ready",
  "storage",
  "forbidden",
  "no_git",
  "retry_later",
  "start_failed",
] as const;

export type TaskErrorCode = (typeof TASK_ERROR_CODES)[number] | "unknown";

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set(TASK_ERROR_CODES);

export type TaskStatusGroup = { status: TaskStatus; tasks: ProjectTask[] };

/** Every status in workflow order (empty ones included), tasks sorted by key. */
export function groupTasksByStatus(tasks: readonly ProjectTask[]): TaskStatusGroup[] {
  const groups = TASK_STATUSES.map((status) => ({
    status,
    tasks: [] as ProjectTask[],
  }));
  const byStatus = new Map(groups.map((g) => [g.status, g.tasks]));
  for (const task of tasks) byStatus.get(task.status)?.push(task);
  for (const group of groups) {
    group.tasks.sort((a, b) => a.seq - b.seq);
  }
  return groups;
}

const STATUS_LABEL_KEYS: Record<TaskStatus, MessageKey> = {
  backlog: "projectTasks.status.backlog",
  todo: "projectTasks.status.todo",
  in_progress: "projectTasks.status.inProgress",
  in_review: "projectTasks.status.inReview",
  done: "projectTasks.status.done",
  canceled: "projectTasks.status.canceled",
};

export function taskStatusLabelKey(status: TaskStatus): MessageKey {
  return STATUS_LABEL_KEYS[status] ?? STATUS_LABEL_KEYS.todo;
}

type Translate = (key: MessageKey, vars?: Record<string, string>) => string;

/** Session ids are UUIDs; the first block is enough to tell sessions apart. */
export function shortSessionId(sessionId: string): string {
  return sessionId.slice(0, 8);
}

export function taskAssigneeLabel(assignee: TaskAssignee, tr: Translate): string {
  switch (assignee.kind) {
    case "none":
      return tr("projectTasks.assignee.none");
    case "human":
      return tr("projectTasks.assignee.human");
    case "session":
      return tr("projectTasks.assignee.session", {
        id: shortSessionId(assignee.sessionId),
      });
  }
}

export function taskActorLabel(actor: TaskActor, tr: Translate): string {
  return actor.kind === "user"
    ? tr("projectTasks.actor.user")
    : tr("projectTasks.actor.session", { id: shortSessionId(actor.sessionId) });
}

function isFinished(status: TaskStatus): boolean {
  return status === "done" || status === "canceled";
}

function bySeq(a: ProjectTask, b: ProjectTask): number {
  return a.seq - b.seq;
}

/** Blockers that still keep `task` blocked, by key. */
export function unfinishedBlockers(
  task: ProjectTask,
  tasks: readonly ProjectTask[],
): ProjectTask[] {
  const blockers = new Set(task.blockedBy);
  return tasks.filter((t) => blockers.has(t.id) && !isFinished(t.status)).sort(bySeq);
}

/** Every task `id` waits on, directly or through other blockers. */
function transitiveBlockers(id: string, byId: ReadonlyMap<string, ProjectTask>): Set<string> {
  const seen = new Set<string>();
  const stack = [...(byId.get(id)?.blockedBy ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(byId.get(next)?.blockedBy ?? []));
  }
  return seen;
}

/**
 * Tasks the picker may offer as a new blocker of `task`: not itself, not
 * already a blocker, and not waiting on `task` (that would be a cycle).
 */
export function blockerCandidates(
  task: ProjectTask,
  tasks: readonly ProjectTask[],
): ProjectTask[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const existing = new Set(task.blockedBy);
  return tasks
    .filter(
      (t) =>
        t.id !== task.id &&
        !existing.has(t.id) &&
        !transitiveBlockers(t.id, byId).has(task.id),
    )
    .sort(bySeq);
}

export function taskChildren(task: ProjectTask, tasks: readonly ProjectTask[]): ProjectTask[] {
  return tasks.filter((t) => t.parentId === task.id).sort(bySeq);
}

/**
 * Tasks the picker may offer as `task`'s parent. Parents are one level deep:
 * a task with children gets none, and children are never offered.
 */
export function parentCandidates(
  task: ProjectTask,
  tasks: readonly ProjectTask[],
): ProjectTask[] {
  if (tasks.some((t) => t.parentId === task.id)) return [];
  return tasks
    .filter((t) => t.id !== task.id && t.id !== task.parentId && t.parentId === null)
    .sort(bySeq);
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function claimSession(value: unknown): string {
  if (value && typeof value === "object" && "sessionId" in value) {
    return shortSessionId(asText((value as { sessionId: unknown }).sessionId));
  }
  return "";
}

function isAssignee(value: unknown): value is TaskAssignee {
  return !!value && typeof value === "object" && "kind" in value;
}

function describeChange(change: TaskFieldChange, tr: Translate): string {
  const { field, from, to } = change;
  switch (field) {
    case "title":
      return tr("projectTasks.history.title", { from: asText(from), to: asText(to) });
    case "status":
      return tr("projectTasks.history.status", {
        from: tr(taskStatusLabelKey(from as TaskStatus)),
        to: tr(taskStatusLabelKey(to as TaskStatus)),
      });
    case "assignee":
      if (isAssignee(from) && isAssignee(to)) {
        return tr("projectTasks.history.assignee", {
          from: taskAssigneeLabel(from, tr),
          to: taskAssigneeLabel(to, tr),
        });
      }
      break;
    case "parent":
      if (from == null) return tr("projectTasks.history.parentSet", { key: asText(to) });
      if (to == null) return tr("projectTasks.history.parentCleared", { key: asText(from) });
      return tr("projectTasks.history.parentChanged", { from: asText(from), to: asText(to) });
    case "blocker":
      return from == null
        ? tr("projectTasks.history.blockerAdded", { key: asText(to) })
        : tr("projectTasks.history.blockerRemoved", { key: asText(from) });
    case "claim":
      return to == null
        ? tr("projectTasks.history.released", { id: claimSession(from) })
        : tr("projectTasks.history.claimed", { id: claimSession(to) });
    case "branch":
      if (to && typeof to === "object" && "branch" in to) {
        const { branch, base } = to as { branch: unknown; base: unknown };
        return tr("projectTasks.history.branch", { branch: asText(branch), base: asText(base) });
      }
      break;
    // The agent Done gate's record: the declared review and the tasks it started.
    case "review":
      if (to === "passed") return tr("projectTasks.history.reviewPassed");
      break;
    case "started":
      if (Array.isArray(to)) {
        const keys = to.map(asText).filter(Boolean);
        return keys.length === 0
          ? tr("projectTasks.history.startedNone")
          : tr("projectTasks.history.started", { keys: keys.join(", ") });
      }
      break;
    case "land":
      if (to && typeof to === "object" && "commit" in to) {
        const { commit, branch, base } = to as { commit: unknown; branch: unknown; base: unknown };
        return tr("projectTasks.history.landed", {
          branch: asText(branch),
          base: asText(base),
          commit: asText(commit).slice(0, 8),
        });
      }
      break;
    case "archive":
      if (to && typeof to === "object" && "branch" in to) {
        return tr("projectTasks.history.archived", {
          id: claimSession(to),
          branch: asText((to as { branch: unknown }).branch),
        });
      }
      break;
    case "cleanup":
      if (to === "kept_worktree") return tr("projectTasks.history.cleanupKept");
      if (to === "failed") return tr("projectTasks.history.cleanupFailed");
      break;
    case "cleanupDetail":
      if (typeof to === "string" && to) {
        return tr("projectTasks.history.cleanupDetail", { detail: to });
      }
      break;
    case "contract":
      if (to && typeof to === "object" && "blocker" in to) {
        const { blocker, contract } = to as { blocker: unknown; contract: unknown };
        const text = asText(contract);
        return text
          ? tr("projectTasks.history.contractSet", { key: asText(blocker), contract: text })
          : tr("projectTasks.history.contractCleared", { key: asText(blocker) });
      }
      break;
    case "fixes":
      if (to) return tr("projectTasks.history.fixes", { key: asText(to) });
      break;
    case "fixedBy":
      if (to) return tr("projectTasks.history.fixedBy", { key: asText(to) });
      break;
  }
  return tr("projectTasks.history.fieldChanged", { field });
}

/** Fields the store no longer has; history rows written before keep them. */
const RETIRED_HISTORY_FIELDS: ReadonlySet<string> = new Set(["priority"]);

/** History without changes of retired fields; rows left with none are dropped. */
export function visibleTaskHistory(entries: readonly TaskHistoryEntry[]): TaskHistoryEntry[] {
  return entries.flatMap((entry) => {
    const changes = entry.changes.filter((c) => !RETIRED_HISTORY_FIELDS.has(c.field));
    if (changes.length === 0 && entry.changes.length > 0 && entry.action === "updated") {
      return [];
    }
    return [changes.length === entry.changes.length ? entry : { ...entry, changes }];
  });
}

/** One readable line per change; creation and deletion collapse to one line. */
export function describeTaskHistory(entry: TaskHistoryEntry, tr: Translate): string[] {
  if (entry.action === "created") return [tr("projectTasks.history.created")];
  if (entry.action === "deleted") return [tr("projectTasks.history.deleted")];
  return entry.changes.map((change) => describeChange(change, tr));
}

export function isTasksChangeForProject(
  event: TasksChangedEvent,
  projectKey: string | null,
): boolean {
  return !!projectKey && event.projectKey === projectKey;
}

/**
 * Whether the Tasks tab offers Start session / Assign to session for `task`:
 * ready (unfinished, not the user's, no unfinished blocker) and not held by
 * a live session. The host re-checks; this only hides offers that would fail.
 */
export function canStartTaskSession(task: ProjectTask): boolean {
  return (
    !isFinished(task.status) &&
    task.assignee.kind !== "human" &&
    !task.blocked &&
    (task.claim === null || task.claim.stale)
  );
}

export type TaskLandBadgeKind = "landed" | "not_landed" | "kept_worktree" | "cleanup_failed";

export type TaskLandBadge = {
  kind: TaskLandBadgeKind;
  label: string;
  title: string;
  /** Kept or uncleaned worktrees link to the session that still holds them. */
  sessionId: string | null;
};

/**
 * Land and cleanup badges of `task`. *Not landed*: done while a task worktree
 * is recorded but its branch never landed (nothing was cleaned up).
 */
export function taskLandBadges(task: ProjectTask, tr: Translate): TaskLandBadge[] {
  const badges: TaskLandBadge[] = [];
  if (task.landState === "landed") {
    badges.push({
      kind: "landed",
      label: tr("projectTasks.badge.landed"),
      title: tr("projectTasks.badge.landedHint"),
      sessionId: null,
    });
  } else if (task.status === "done" && task.worktree) {
    badges.push({
      kind: "not_landed",
      label: tr("projectTasks.badge.notLanded"),
      title: tr("projectTasks.badge.notLandedHint", {
        branch: task.worktree.branch,
        base: task.worktree.baseBranch,
      }),
      sessionId: null,
    });
  }
  if (task.cleanup === "kept_worktree") {
    badges.push({
      kind: "kept_worktree",
      label: tr("projectTasks.badge.keptWorktree"),
      title: tr("projectTasks.badge.keptWorktreeHint"),
      sessionId: task.worktree?.sessionId ?? task.claim?.sessionId ?? null,
    });
  } else if (task.cleanup === "failed") {
    badges.push({
      kind: "cleanup_failed",
      label: tr("projectTasks.badge.cleanupFailed"),
      title: tr("projectTasks.badge.cleanupFailedHint"),
      sessionId: task.worktree?.sessionId ?? null,
    });
  }
  return badges;
}

/** Sidebar chip of one session: its task key and full title for the hover. */
export type TaskSessionChip = { label: string; title: string; ariaLabel: string };

/**
 * Session id → chip. A session executing several tasks shows the lowest key
 * plus a count; the hover lists every task.
 */
export function buildTaskSessionChips(
  claims: readonly SessionTaskClaim[],
  tr: Translate,
): Map<string, TaskSessionChip> {
  const bySession = new Map<string, SessionTaskClaim[]>();
  for (const claim of claims) {
    const list = bySession.get(claim.sessionId) ?? [];
    list.push(claim);
    bySession.set(claim.sessionId, list);
  }
  const seq = (key: string) => Number(key.replace(/^T-/, "")) || 0;
  const chips = new Map<string, TaskSessionChip>();
  for (const [sessionId, list] of bySession) {
    list.sort((a, b) => seq(a.key) - seq(b.key));
    const [first] = list;
    const lines = list.map((c) => `${c.key} ${c.title}`);
    chips.set(sessionId, {
      label: list.length > 1 ? `${first.key} +${list.length - 1}` : first.key,
      title: lines.join("\n"),
      ariaLabel: tr("projectTasks.sessionChip", { tasks: lines.join(", ") }),
    });
  }
  return chips;
}

/** Stable identity for a chip map, so unchanged claims do not re-render rows. */
export function taskSessionChipsSignature(chips: ReadonlyMap<string, TaskSessionChip>): string {
  return [...chips]
    .map(([id, chip]) => `${id}\u0000${chip.label}\u0000${chip.title}\u0000${chip.ariaLabel}`)
    .sort()
    .join("\u0001");
}

/** Host errors arrive as `{ code, … }`; anything else (IPC, no host) is unknown. */
export function taskErrorCode(error: unknown): TaskErrorCode {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === "string" && KNOWN_ERROR_CODES.has(code)) {
      return code as TaskErrorCode;
    }
  }
  return "unknown";
}
