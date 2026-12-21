/**
 * @vitest-environment jsdom
 *
 * useTaskSessionChips — sidebar `T-n` chips from the host's claimed tasks.
 * Only the host transport is stubbed; pushes come through the real listener.
 */
import "@/test/jsdomStubs";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionTaskClaim, TasksChangedEvent } from "@/lib/projectTasks";

const tasksSessionClaims = vi.hoisted(() => vi.fn());
const onTasksChanged = vi.hoisted(() => vi.fn());
const isDesktopHost = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/lib/api", () => ({ tasksSessionClaims, onTasksChanged, isDesktopHost }));

import { useTaskSessionChips } from "@/hooks/useTaskSessionChips";

let push: ((payload: TasksChangedEvent) => void) | null = null;

function claim(sessionId: string, seq: number, title: string): SessionTaskClaim {
  return {
    projectPath: "/repo",
    sessionId,
    taskId: `id-${seq}`,
    key: `T-${seq}`,
    title,
    status: "in_progress",
  };
}

beforeEach(() => {
  isDesktopHost.mockReturnValue(true);
  onTasksChanged.mockImplementation(async (cb: (p: TasksChangedEvent) => void) => {
    push = cb;
    return () => {
      push = null;
    };
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  push = null;
});

describe("useTaskSessionChips", () => {
  it("reads the projects' claims and chips each session", async () => {
    tasksSessionClaims.mockResolvedValue([claim("s-1", 12, "Add login")]);
    const { result } = renderHook(() => useTaskSessionChips(["/repo", " /repo ", "/b"], "en"));

    await waitFor(() => expect(result.current.get("s-1")?.label).toBe("T-12"));
    expect(result.current.get("s-1")?.title).toBe("T-12 Add login");
    expect(result.current.get("s-1")?.ariaLabel).toBe("Task: T-12 Add login");
    expect(tasksSessionClaims).toHaveBeenCalledWith(["/b", "/repo"]);
  });

  it("refreshes on tasks://changed and keeps the map while chips are unchanged", async () => {
    tasksSessionClaims.mockResolvedValue([claim("s-1", 1, "A")]);
    const { result } = renderHook(() => useTaskSessionChips(["/repo"], "en"));
    await waitFor(() => expect(result.current.size).toBe(1));
    const first = result.current;

    await act(async () => {
      push?.({ projectKey: "p", projectPath: "/repo", taskIds: ["id-1"] });
    });
    await waitFor(() => expect(tasksSessionClaims).toHaveBeenCalledTimes(2));
    expect(result.current).toBe(first);

    tasksSessionClaims.mockResolvedValue([]);
    await act(async () => {
      push?.({ projectKey: "p", projectPath: "/repo", taskIds: ["id-1"] });
    });
    await waitFor(() => expect(result.current.size).toBe(0));
  });

  it("stays empty without projects or outside the desktop host", async () => {
    const { result } = renderHook(() => useTaskSessionChips([], "en"));
    expect(result.current.size).toBe(0);
    isDesktopHost.mockReturnValue(false);
    renderHook(() => useTaskSessionChips(["/repo"], "en"));
    expect(tasksSessionClaims).not.toHaveBeenCalled();
  });
});
