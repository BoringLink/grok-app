/** API domain: project tasks (host-owned per-project task store). */

import type {
  AssignedTaskSession,
  NewProjectTask,
  ProjectTask,
  ProjectTaskList,
  ProjectTaskPatch,
  SessionTaskClaim,
  StartedTaskSession,
  TaskHistoryEntry,
  TaskSoftClaim,
  TaskSessionOption,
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

/** Live soft claims announced by one task's session, oldest first. */
export async function tasksSoftClaims(
  projectPath: string,
  id: string,
): Promise<TaskSoftClaim[]> {
  requireDesktop("tasks_soft_claims");
  return invoke<TaskSoftClaim[]>("tasks_soft_claims", { projectPath, id });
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

/** `contract: null` clears. Rejects with `invalid_input` when `blockerId` does not block `id`. */
export async function tasksSetContract(
  projectPath: string,
  id: string,
  expectedVersion: number,
  blockerId: string,
  contract: string | null,
): Promise<ProjectTask> {
  requireDesktop("tasks_set_contract");
  return invoke<ProjectTask>("tasks_set_contract", {
    projectPath,
    id,
    expectedVersion,
    blockerId,
    contract,
  });
}

/**
 * Opens a fix task for done (or landed) `id`; returns the fix. By default the
 * fix blocks `id`'s unstarted dependents. Rejects with `invalid_input` when
 * `id` is not done.
 */
export async function tasksCreateFix(
  projectPath: string,
  id: string,
  title?: string,
): Promise<ProjectTask> {
  requireDesktop("tasks_create_fix");
  return invoke<ProjectTask>("tasks_create_fix", {
    projectPath,
    id,
    title: title ?? null,
    blockDependents: true,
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

/**
 * Worktree + session + claim + opening prompt, all or nothing, with the
 * project / app default settings. Rejects with `no_git`, `not_ready`,
 * `already_claimed`, `retry_later` or `start_failed`.
 */
export async function tasksStartSession(
  projectPath: string,
  id: string,
): Promise<StartedTaskSession> {
  requireDesktop("tasks_start_session");
  return invoke<StartedTaskSession>("tasks_start_session", { projectPath, id });
}

/** Hands the task to an existing session of the project (claim + opening prompt). */
export async function tasksAssignSession(
  projectPath: string,
  id: string,
  sessionId: string,
): Promise<AssignedTaskSession> {
  requireDesktop("tasks_assign_session");
  return invoke<AssignedTaskSession>("tasks_assign_session", { projectPath, id, sessionId });
}

/** The project's open (non-archived) sessions, newest first. */
export async function tasksProjectSessions(projectPath: string): Promise<TaskSessionOption[]> {
  requireDesktop("tasks_project_sessions");
  return invoke<TaskSessionOption[]>("tasks_project_sessions", { projectPath });
}

/** Claimed, unfinished tasks of these projects by session (sidebar chips). */
export async function tasksSessionClaims(projectPaths: string[]): Promise<SessionTaskClaim[]> {
  if (!isDesktopHost() || projectPaths.length === 0) return [];
  return invoke<SessionTaskClaim[]>("tasks_session_claims", { projectPaths });
}

/** Opens the session's chat in the main window. */
export async function tasksOpenSession(sessionId: string): Promise<void> {
  requireDesktop("tasks_open_session");
  await invoke<null>("tasks_open_session", { sessionId });
}

/** Subscribe to task writes in any project. Returns an unlisten function. */
export async function onTasksChanged(
  handler: (payload: TasksChangedEvent) => void,
): Promise<() => void> {
  if (!isDesktopHost()) return () => {};
  return listen<TasksChangedEvent>(TASKS_CHANGED_EVENT, handler);
}
