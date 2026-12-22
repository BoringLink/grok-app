/**
 * useProjectTasks — one project's tasks from the host task store.
 *
 * The host owns the tasks and announces every committed write as
 * `tasks://changed`; this hook reads the list once per project and again on
 * each announcement for the same store key. A write's own result is applied
 * immediately so the row does not wait for the push, and a stale-version write
 * (`version_conflict`) reloads so the next edit starts from the current row.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "@/lib/api";
import {
  isTasksChangeForProject,
  taskErrorCode,
  type ProjectTask,
  type ProjectTaskPatch,
  type TaskErrorCode,
  type TaskHistoryEntry,
  type TaskSessionOption,
  type TaskSoftClaim,
} from "@/lib/projectTasks";

/**
 * A host error code, or `invalid_relation` when a blocker / parent edit was
 * rejected as `invalid_input` (cycle, self-reference, parent depth).
 */
export type TaskViewError = TaskErrorCode | "invalid_relation";

export type UseProjectTasksResult = {
  /** A project is bound and the desktop host can reach its store. */
  available: boolean;
  /** First read for this project finished. */
  ready: boolean;
  tasks: ProjectTask[];
  /** Last failed read or write; cleared by the next success or {@link clearError}. */
  error: TaskViewError | null;
  clearError: () => void;
  create: (title: string) => Promise<boolean>;
  update: (task: ProjectTask, patch: ProjectTaskPatch) => Promise<boolean>;
  remove: (task: ProjectTask) => Promise<boolean>;
  addBlocker: (task: ProjectTask, blockerId: string) => Promise<boolean>;
  removeBlocker: (task: ProjectTask, blockerId: string) => Promise<boolean>;
  /** `contract: null` (or blank) clears the edge's contract. */
  setContract: (task: ProjectTask, blockerId: string, contract: string | null) => Promise<boolean>;
  setParent: (task: ProjectTask, parentId: string | null) => Promise<boolean>;
  /** Opens a fix task for a done task; resolves to the fix, or null on failure. */
  createFix: (task: ProjectTask) => Promise<ProjectTask | null>;
  release: (task: ProjectTask) => Promise<boolean>;
  /** New worktree + session for the task; the failure code lands in {@link error}. */
  startSession: (task: ProjectTask) => Promise<boolean>;
  /** Hands the task to an existing session of the project. */
  assignSession: (task: ProjectTask, sessionId: string) => Promise<boolean>;
  /** The project's open sessions for the assign picker; empty on failure. */
  projectSessions: () => Promise<TaskSessionOption[]>;
  /** Rejects on host failure; the caller shows its own state. */
  history: (taskId: string) => Promise<TaskHistoryEntry[]>;
  /** Live soft claims of one task's session; empty on failure. */
  softClaims: (taskId: string) => Promise<TaskSoftClaim[]>;
};

function upsert(tasks: ProjectTask[], next: ProjectTask): ProjectTask[] {
  const idx = tasks.findIndex((t) => t.id === next.id);
  if (idx < 0) return [...tasks, next];
  if (tasks[idx]!.version > next.version) return tasks;
  const copy = tasks.slice();
  copy[idx] = next;
  return copy;
}

export function useProjectTasks(projectPath: string | null): UseProjectTasksResult {
  const path = (projectPath ?? "").trim() || null;
  const available = !!path && api.isDesktopHost();
  const [tasks, setTasks] = useState<ProjectTask[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<TaskViewError | null>(null);
  const keyRef = useRef<string | null>(null);
  /** Only the newest read for the current project may land. */
  const readSeq = useRef(0);
  const readFailedRef = useRef(false);

  const reload = useCallback(async () => {
    if (!available || !path) return;
    const seq = ++readSeq.current;
    try {
      const list = await api.tasksList(path);
      if (seq !== readSeq.current) return;
      keyRef.current = list.projectKey;
      setTasks(list.tasks);
      // A conflict's reload must not hide the conflict notice it follows.
      if (readFailedRef.current) setError(null);
      readFailedRef.current = false;
    } catch (e) {
      if (seq !== readSeq.current) return;
      readFailedRef.current = true;
      setError(taskErrorCode(e));
    } finally {
      if (seq === readSeq.current) setReady(true);
    }
  }, [available, path]);

  useEffect(() => {
    keyRef.current = null;
    readFailedRef.current = false;
    setTasks([]);
    setReady(false);
    setError(null);
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!available) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void api
      .onTasksChanged((event) => {
        if (isTasksChangeForProject(event, keyRef.current)) void reload();
      })
      .then((un) => {
        if (disposed) un();
        else unlisten = un;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [available, reload]);

  const fail = useCallback(
    (e: unknown, relation = false) => {
      const code = taskErrorCode(e);
      setError(relation && code === "invalid_input" ? "invalid_relation" : code);
      if (code === "version_conflict" || code === "not_found") void reload();
      return false;
    },
    [reload],
  );

  /** One write that returns the task's new row. */
  const write = useCallback(
    async (op: (path: string) => Promise<ProjectTask>, relation = false) => {
      if (!available || !path) return false;
      try {
        const next = await op(path);
        setTasks((prev) => upsert(prev, next));
        setError(null);
        return true;
      } catch (e) {
        return fail(e, relation);
      }
    },
    [available, fail, path],
  );

  const create = useCallback(
    async (title: string) => {
      if (!available || !path) return false;
      try {
        const task = await api.tasksCreate(path, { title });
        setTasks((prev) => upsert(prev, task));
        setError(null);
        return true;
      } catch (e) {
        return fail(e);
      }
    },
    [available, fail, path],
  );

  const update = useCallback(
    (task: ProjectTask, patch: ProjectTaskPatch) =>
      write((p) => api.tasksUpdate(p, task.id, task.version, patch)),
    [write],
  );

  const addBlocker = useCallback(
    (task: ProjectTask, blockerId: string) =>
      write((p) => api.tasksAddBlocker(p, task.id, task.version, blockerId), true),
    [write],
  );

  const removeBlocker = useCallback(
    (task: ProjectTask, blockerId: string) =>
      write((p) => api.tasksRemoveBlocker(p, task.id, task.version, blockerId), true),
    [write],
  );

  const setContract = useCallback(
    (task: ProjectTask, blockerId: string, contract: string | null) =>
      write(
        (p) => api.tasksSetContract(p, task.id, task.version, blockerId, contract?.trim() || null),
        true,
      ),
    [write],
  );

  const setParent = useCallback(
    (task: ProjectTask, parentId: string | null) =>
      write((p) => api.tasksSetParent(p, task.id, task.version, parentId), true),
    [write],
  );

  const createFix = useCallback(
    async (task: ProjectTask) => {
      if (!available || !path) return null;
      try {
        const fix = await api.tasksCreateFix(path, task.id);
        setTasks((prev) => upsert(prev, fix));
        setError(null);
        return fix;
      } catch (e) {
        fail(e);
        return null;
      }
    },
    [available, fail, path],
  );

  const release = useCallback(
    (task: ProjectTask) => write((p) => api.tasksRelease(p, task.id)),
    [write],
  );

  const startSession = useCallback(
    (task: ProjectTask) => write(async (p) => (await api.tasksStartSession(p, task.id)).task),
    [write],
  );

  const assignSession = useCallback(
    (task: ProjectTask, sessionId: string) =>
      write(async (p) => (await api.tasksAssignSession(p, task.id, sessionId)).task),
    [write],
  );

  const projectSessions = useCallback(async () => {
    if (!available || !path) return [];
    try {
      return await api.tasksProjectSessions(path);
    } catch {
      return [];
    }
  }, [available, path]);

  const history = useCallback(
    async (taskId: string) => {
      if (!available || !path) return [];
      return api.tasksHistory(path, taskId);
    },
    [available, path],
  );

  const softClaims = useCallback(
    async (taskId: string) => {
      if (!available || !path) return [];
      try {
        return await api.tasksSoftClaims(path, taskId);
      } catch {
        return [];
      }
    },
    [available, path],
  );

  const remove = useCallback(
    async (task: ProjectTask) => {
      if (!available || !path) return false;
      try {
        await api.tasksDelete(path, task.id, task.version);
        setTasks((prev) => prev.filter((t) => t.id !== task.id));
        setError(null);
        return true;
      } catch (e) {
        return fail(e);
      }
    },
    [available, fail, path],
  );

  const clearError = useCallback(() => setError(null), []);

  return {
    available,
    ready,
    tasks,
    error,
    clearError,
    create,
    update,
    remove,
    addBlocker,
    removeBlocker,
    setContract,
    setParent,
    createFix,
    release,
    startSession,
    assignSession,
    projectSessions,
    history,
    softClaims,
  };
}
