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

/** 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
export type TaskPriority = 0 | 1 | 2 | 3 | 4;

/** Menu order for priority pickers. */
export const TASK_PRIORITIES: readonly TaskPriority[] = [0, 1, 2, 3, 4];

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
  priority: TaskPriority;
  assignee: TaskAssignee;
  source: "local";
  externalId: string | null;
  createdBy: TaskActor;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type ProjectTaskList = {
  projectKey: string;
  projectPath: string;
  tasks: ProjectTask[];
};

export type NewProjectTask = {
  title: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  assignee?: TaskAssignee;
};

export type ProjectTaskPatch = {
  title?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  assignee?: TaskAssignee;
};

/** `tasks://changed` payload. */
export type TasksChangedEvent = {
  projectKey: string;
  projectPath: string;
  taskIds: string[];
};

export type TaskErrorCode =
  | "not_found"
  | "version_conflict"
  | "invalid_input"
  | "storage"
  | "unknown";

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  "not_found",
  "version_conflict",
  "invalid_input",
  "storage",
]);

export type TaskStatusGroup = { status: TaskStatus; tasks: ProjectTask[] };

/** Urgent → low, then no priority. */
function priorityRank(priority: TaskPriority): number {
  return priority === 0 ? 5 : priority;
}

/** Every status in workflow order (empty ones included), tasks sorted by priority then key. */
export function groupTasksByStatus(tasks: readonly ProjectTask[]): TaskStatusGroup[] {
  const groups = TASK_STATUSES.map((status) => ({
    status,
    tasks: [] as ProjectTask[],
  }));
  const byStatus = new Map(groups.map((g) => [g.status, g.tasks]));
  for (const task of tasks) byStatus.get(task.status)?.push(task);
  for (const group of groups) {
    group.tasks.sort(
      (a, b) => priorityRank(a.priority) - priorityRank(b.priority) || a.seq - b.seq,
    );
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

const PRIORITY_LABEL_KEYS: Record<TaskPriority, MessageKey> = {
  0: "projectTasks.priority.none",
  1: "projectTasks.priority.urgent",
  2: "projectTasks.priority.high",
  3: "projectTasks.priority.medium",
  4: "projectTasks.priority.low",
};

export function taskStatusLabelKey(status: TaskStatus): MessageKey {
  return STATUS_LABEL_KEYS[status];
}

export function taskPriorityLabelKey(priority: number): MessageKey {
  return PRIORITY_LABEL_KEYS[priority as TaskPriority] ?? PRIORITY_LABEL_KEYS[0];
}

export function taskAssigneeLabel(
  assignee: TaskAssignee,
  tr: (key: MessageKey, vars?: Record<string, string>) => string,
): string {
  switch (assignee.kind) {
    case "none":
      return tr("projectTasks.assignee.none");
    case "human":
      return tr("projectTasks.assignee.human");
    case "session":
      return tr("projectTasks.assignee.session", {
        id: assignee.sessionId.slice(0, 8),
      });
  }
}

export function isTasksChangeForProject(
  event: TasksChangedEvent,
  projectKey: string | null,
): boolean {
  return !!projectKey && event.projectKey === projectKey;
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
