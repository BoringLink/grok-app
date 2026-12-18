/** API domain: project tasks (host-owned per-project task store). */

import type {
  NewProjectTask,
  ProjectTask,
  ProjectTaskList,
  ProjectTaskPatch,
  TaskHistoryEntry,
  TasksChangedEvent,
} from "../projectTasks";
import { invoke, isDesktopHost, listen } from "./host";

/** The host pushes this after every committed task write. */
export const TASKS_CHANGED_EVENT = "tasks://changed";

/**
 * Desktop-only: the store lives in the desktop host's app data, and a mirror
 * (phone) client has no route to it.
 */
function requireDesktop(cmd: string): void {
  if (!isDesktopHost()) throw new Error(`desktop host required: ${cmd}`);
}

export async function tasksList(projectPath: string): Promise<ProjectTaskList> {
  requireDesktop("tasks_list");
  return invoke<ProjectTaskList>("tasks_list", { projectPath });
}

export async function tasksCreate(
  projectPath: string,
  input: NewProjectTask,
): Promise<ProjectTask> {
  requireDesktop("tasks_create");
  return invoke<ProjectTask>("tasks_create", { projectPath, input });
}

/** Rejects with `{ code: "version_conflict" }` when the task moved past `expectedVersion`. */
export async function tasksUpdate(
  projectPath: string,
  id: string,
  expectedVersion: number,
  patch: ProjectTaskPatch,
): Promise<ProjectTask> {
  requireDesktop("tasks_update");
  return invoke<ProjectTask>("tasks_update", {
    projectPath,
    id,
    expectedVersion,
    patch,
  });
}

export async function tasksDelete(
  projectPath: string,
  id: string,
  expectedVersion: number,
): Promise<void> {
  requireDesktop("tasks_delete");
  await invoke<null>("tasks_delete", { projectPath, id, expectedVersion });
}

/** History rows of one task, oldest first. */
export async function tasksHistory(
  projectPath: string,
  id: string,
): Promise<TaskHistoryEntry[]> {
  requireDesktop("tasks_history");
  return invoke<TaskHistoryEntry[]>("tasks_history", { projectPath, id });
}

/** Rejects with `invalid_input` for a self-block or a cycle. */
export async function tasksAddBlocker(
  projectPath: string,
  id: string,
  expectedVersion: number,
  blockerId: string,
): Promise<ProjectTask> {
  requireDesktop("tasks_add_blocker");
  return invoke<ProjectTask>("tasks_add_blocker", {
    projectPath,
    id,
    expectedVersion,
    blockerId,
  });
}

export async function tasksRemoveBlocker(
  projectPath: string,
  id: string,
  expectedVersion: number,
  blockerId: string,
): Promise<ProjectTask> {
  requireDesktop("tasks_remove_blocker");
  return invoke<ProjectTask>("tasks_remove_blocker", {
    projectPath,
    id,
    expectedVersion,
    blockerId,
  });
}

/** `parentId: null` clears. Rejects with `invalid_input` past one level. */
export async function tasksSetParent(
  projectPath: string,
  id: string,
  expectedVersion: number,
  parentId: string | null,
): Promise<ProjectTask> {
  requireDesktop("tasks_set_parent");
  return invoke<ProjectTask>("tasks_set_parent", {
    projectPath,
    id,
    expectedVersion,
    parentId,
  });
}

/** The user ends a session's claim (live or stale). */
export async function tasksRelease(projectPath: string, id: string): Promise<ProjectTask> {
  requireDesktop("tasks_release");
  return invoke<ProjectTask>("tasks_release", { projectPath, id });
}

/** Subscribe to task writes in any project. Returns an unlisten function. */
export async function onTasksChanged(
  handler: (payload: TasksChangedEvent) => void,
): Promise<() => void> {
  if (!isDesktopHost()) return () => {};
  return listen<TasksChangedEvent>(TASKS_CHANGED_EVENT, handler);
}
