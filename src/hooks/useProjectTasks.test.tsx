/**
 * @vitest-environment jsdom
 *
 * useProjectTasks — the Tasks tab's view of one project's host task store.
 * Only the host transport is stubbed; pushes come through the real listener.
 */
import "@/test/jsdomStubs";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectTask, TasksChangedEvent } from "@/lib/projectTasks";

const tasksList = vi.hoisted(() => vi.fn());
const tasksCreate = vi.hoisted(() => vi.fn());
const tasksUpdate = vi.hoisted(() => vi.fn());
const tasksDelete = vi.hoisted(() => vi.fn());
const tasksHistory = vi.hoisted(() => vi.fn());
const tasksAddBlocker = vi.hoisted(() => vi.fn());
const tasksRemoveBlocker = vi.hoisted(() => vi.fn());
const tasksSetParent = vi.hoisted(() => vi.fn());
const tasksRelease = vi.hoisted(() => vi.fn());
const onTasksChanged = vi.hoisted(() => vi.fn());
const isDesktopHost = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/lib/api", () => ({
  tasksList,
  tasksCreate,
  tasksUpdate,
  tasksDelete,
  tasksHistory,
  tasksAddBlocker,
  tasksRemoveBlocker,
  tasksSetParent,
  tasksRelease,
  onTasksChanged,
  isDesktopHost,
}));

import { useProjectTasks } from "@/hooks/useProjectTasks";

const PROJECT = "/Users/me/repo";
const KEY = "p-abc";

let push: ((payload: TasksChangedEvent) => void) | null = null;

function task(seq: number, over: Partial<ProjectTask> = {}): ProjectTask {
  return {
    id: `id-${seq}`,
    key: `T-${seq}`,
    seq,
    title: `Task ${seq}`,
    status: "todo",
    priority: 0,
    assignee: { kind: "none" },
    source: "local",
    externalId: null,
    createdBy: { kind: "user" },
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    version: 1,
    parentId: null,
    blockedBy: [],
    blocked: false,
    claim: null,
    landState: null,
    cleanup: null,
    worktree: null,
    ...over,
  };
}

function listing(tasks: ProjectTask[]) {
  return { projectKey: KEY, projectPath: PROJECT, tasks };
}

beforeEach(() => {
  push = null;
  isDesktopHost.mockReturnValue(true);
  onTasksChanged.mockImplementation(async (handler: (p: TasksChangedEvent) => void) => {
    push = handler;
    return () => {
      push = null;
    };
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useProjectTasks", () => {
  it("loads the project's tasks", async () => {
    tasksList.mockResolvedValue(listing([task(1), task(2)]));
    const { result } = renderHook(() => useProjectTasks(PROJECT));

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(tasksList).toHaveBeenCalledWith(PROJECT);
    expect(result.current.tasks.map((t) => t.key)).toEqual(["T-1", "T-2"]);
  });

  it("stays empty without a project or desktop host", async () => {
    const { result } = renderHook(() => useProjectTasks(null));
    expect(result.current.tasks).toEqual([]);
    expect(result.current.available).toBe(false);
    isDesktopHost.mockReturnValue(false);
    renderHook(() => useProjectTasks(PROJECT));
    expect(tasksList).not.toHaveBeenCalled();
  });

  it("reloads when the host announces a change to this project only", async () => {
    tasksList.mockResolvedValueOnce(listing([task(1)]));
    const { result } = renderHook(() => useProjectTasks(PROJECT));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await waitFor(() => expect(push).not.toBeNull());

    act(() => push!({ projectKey: "p-other", projectPath: "/other", taskIds: ["x"] }));
    expect(tasksList).toHaveBeenCalledTimes(1);

    tasksList.mockResolvedValueOnce(listing([task(1), task(2)]));
    act(() => push!({ projectKey: KEY, projectPath: PROJECT, taskIds: ["id-2"] }));
    await waitFor(() => expect(result.current.tasks).toHaveLength(2));
  });

  it("applies a successful update without waiting for the push", async () => {
    tasksList.mockResolvedValue(listing([task(1)]));
    tasksUpdate.mockResolvedValue(task(1, { title: "Renamed", version: 2 }));
    const { result } = renderHook(() => useProjectTasks(PROJECT));
    await waitFor(() => expect(result.current.ready).toBe(true));

    let ok = false;
    await act(async () => {
      ok = await result.current.update(result.current.tasks[0]!, { title: "Renamed" });
    });

    expect(ok).toBe(true);
    expect(tasksUpdate).toHaveBeenCalledWith(PROJECT, "id-1", 1, { title: "Renamed" });
    expect(result.current.tasks[0]!.title).toBe("Renamed");
  });

  it("reports a version conflict and reloads the current task", async () => {
    tasksList.mockResolvedValueOnce(listing([task(1)]));
    tasksUpdate.mockRejectedValue({ code: "version_conflict", id: "id-1", expected: 1, actual: 2 });
    const { result } = renderHook(() => useProjectTasks(PROJECT));
    await waitFor(() => expect(result.current.ready).toBe(true));

    tasksList.mockResolvedValueOnce(listing([task(1, { title: "Theirs", version: 2 })]));
    let ok = true;
    await act(async () => {
      ok = await result.current.update(result.current.tasks[0]!, { priority: 1 });
    });

    expect(ok).toBe(false);
    expect(result.current.error).toBe("version_conflict");
    await waitFor(() => expect(result.current.tasks[0]!.title).toBe("Theirs"));
  });

  it("creates and deletes through the host", async () => {
    tasksList.mockResolvedValue(listing([task(1)]));
    tasksCreate.mockResolvedValue(task(2, { title: "New" }));
    tasksDelete.mockResolvedValue(undefined);
    const { result } = renderHook(() => useProjectTasks(PROJECT));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.create("New");
    });
    expect(tasksCreate).toHaveBeenCalledWith(PROJECT, { title: "New" });
    expect(result.current.tasks.map((t) => t.key)).toEqual(["T-1", "T-2"]);

    await act(async () => {
      await result.current.remove(result.current.tasks[0]!);
    });
    expect(tasksDelete).toHaveBeenCalledWith(PROJECT, "id-1", 1);
    expect(result.current.tasks.map((t) => t.key)).toEqual(["T-2"]);
  });

  it("applies relation edits and releases through the host", async () => {
    tasksList.mockResolvedValue(listing([task(1), task(2)]));
    tasksAddBlocker.mockResolvedValue(task(1, { blockedBy: ["id-2"], blocked: true, version: 2 }));
    tasksSetParent.mockResolvedValue(task(2, { parentId: "id-1", version: 2 }));
    tasksRelease.mockResolvedValue(task(1, { blockedBy: ["id-2"], blocked: true, version: 3 }));
    const { result } = renderHook(() => useProjectTasks(PROJECT));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.addBlocker(result.current.tasks[0]!, "id-2");
      await result.current.setParent(result.current.tasks[1]!, "id-1");
    });
    expect(tasksAddBlocker).toHaveBeenCalledWith(PROJECT, "id-1", 1, "id-2");
    expect(tasksSetParent).toHaveBeenCalledWith(PROJECT, "id-2", 1, "id-1");
    expect(result.current.tasks[0]!.blocked).toBe(true);
    expect(result.current.tasks[1]!.parentId).toBe("id-1");

    await act(async () => {
      await result.current.release(result.current.tasks[0]!);
    });
    expect(tasksRelease).toHaveBeenCalledWith(PROJECT, "id-1");
    expect(result.current.tasks[0]!.version).toBe(3);
  });

  it("reports a rejected relation as invalid_relation, other invalid input as is", async () => {
    tasksList.mockResolvedValue(listing([task(1), task(2)]));
    tasksAddBlocker.mockRejectedValue({ code: "invalid_input", message: "cycle" });
    tasksUpdate.mockRejectedValue({ code: "invalid_input", message: "title" });
    const { result } = renderHook(() => useProjectTasks(PROJECT));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.addBlocker(result.current.tasks[0]!, "id-2");
    });
    expect(result.current.error).toBe("invalid_relation");
    await act(async () => {
      await result.current.update(result.current.tasks[0]!, { title: " " });
    });
    expect(result.current.error).toBe("invalid_input");
  });

  it("reads one task's history", async () => {
    tasksList.mockResolvedValue(listing([task(1)]));
    tasksHistory.mockResolvedValue([]);
    const { result } = renderHook(() => useProjectTasks(PROJECT));
    await waitFor(() => expect(result.current.ready).toBe(true));

    await expect(result.current.history("id-1")).resolves.toEqual([]);
    expect(tasksHistory).toHaveBeenCalledWith(PROJECT, "id-1");
  });
});
