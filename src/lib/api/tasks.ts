/** API domain: project tasks (host-owned per-project task store). */

import type {
  NewProjectTask,
  ProjectTask,
  ProjectTaskList,
  ProjectTaskPatch,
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

/** Subscribe to task writes in any project. Returns an unlisten function. */
export async function onTasksChanged(
  handler: (payload: TasksChangedEvent) => void,
): Promise<() => void> {
  if (!isDesktopHost()) return () => {};
  return listen<TasksChangedEvent>(TASKS_CHANGED_EVENT, handler);
}
