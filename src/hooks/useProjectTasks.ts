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
} from "@/lib/projectTasks";

export type UseProjectTasksResult = {
  /** A project is bound and the desktop host can reach its store. */
  available: boolean;
  /** First read for this project finished. */
  ready: boolean;
  tasks: ProjectTask[];
  /** Last failed read or write; cleared by the next success or {@link clearError}. */
  error: TaskErrorCode | null;
  clearError: () => void;
  create: (title: string) => Promise<boolean>;
  update: (task: ProjectTask, patch: ProjectTaskPatch) => Promise<boolean>;
  remove: (task: ProjectTask) => Promise<boolean>;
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
  const [error, setError] = useState<TaskErrorCode | null>(null);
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
    (e: unknown) => {
      const code = taskErrorCode(e);
      setError(code);
      if (code === "version_conflict" || code === "not_found") void reload();
      return false;
    },
    [reload],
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
    async (task: ProjectTask, patch: ProjectTaskPatch) => {
      if (!available || !path) return false;
      try {
        const next = await api.tasksUpdate(path, task.id, task.version, patch);
        setTasks((prev) => upsert(prev, next));
        setError(null);
        return true;
      } catch (e) {
        return fail(e);
      }
    },
    [available, fail, path],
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

  return { available, ready, tasks, error, clearError, create, update, remove };
}
