/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NEW_SESSION_WORKTREE_STORAGE_KEY } from "@/lib/newSessionWorktree";
import { useNewSessionWorktree } from "./useNewSessionWorktree";

describe("useNewSessionWorktree", () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    localStorage.clear();
  });

  it("defaults to off and persists the per-workspace choice", () => {
    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string | null }) =>
        useNewSessionWorktree({ projectId }),
      { initialProps: { projectId: "p1" as string | null } },
    );
    expect(result.current.createWorktree).toBe(false);

    act(() => {
      result.current.setCreateWorktree(true);
    });
    expect(result.current.createWorktree).toBe(true);
    expect(result.current.getOption().createWorktree).toBe(true);
    expect(
      JSON.parse(localStorage.getItem(NEW_SESSION_WORKTREE_STORAGE_KEY) || "{}"),
    ).toEqual({ p1: true });

    // 另一个 workspace 仍然是关闭状态。
    rerender({ projectId: "p2" });
    expect(result.current.createWorktree).toBe(false);
  });

  it("drops the draft worktree binding when the workspace changes", () => {
    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string | null }) =>
        useNewSessionWorktree({ projectId }),
      { initialProps: { projectId: "p1" as string | null } },
    );
    act(() => {
      result.current.setDraftWorktree("/wt/feat", "feat");
    });
    expect(result.current.draftWorktree).toEqual({
      path: "/wt/feat",
      branch: "feat",
    });

    rerender({ projectId: "p2" });
    expect(result.current.draftWorktree).toBeNull();
  });

  it("clears the draft binding only for the matching path", () => {
    const { result } = renderHook(() =>
      useNewSessionWorktree({ projectId: "p1" }),
    );
    act(() => {
      result.current.setDraftWorktree("/wt/feat", "feat");
      result.current.clearDraftWorktree("/wt/other");
    });
    expect(result.current.draftWorktree).toEqual({
      path: "/wt/feat",
      branch: "feat",
    });
    act(() => {
      result.current.clearDraftWorktree("/wt/feat");
    });
    expect(result.current.draftWorktree).toBeNull();
  });

  it("remembers the session a failed draft send materialized until it is cleared", () => {
    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string | null }) =>
        useNewSessionWorktree({ projectId }),
      { initialProps: { projectId: "p1" as string | null } },
    );
    expect(result.current.getOption().pendingSessionId).toBeNull();

    act(() => {
      result.current.rememberPendingSession(" session-a ");
    });
    expect(result.current.getOption().pendingSessionId).toBe("session-a");

    // 换 workspace：那个会话不属于当前草稿。
    rerender({ projectId: "p2" });
    expect(result.current.getOption().pendingSessionId).toBeNull();
    act(() => {
      result.current.clearPendingSession();
    });
    rerender({ projectId: "p1" });
    expect(result.current.getOption().pendingSessionId).toBe("session-a");

    act(() => {
      result.current.clearPendingSession();
    });
    expect(result.current.getOption().pendingSessionId).toBeNull();
  });

  it("ignores a blank materialized session id", () => {
    const { result } = renderHook(() =>
      useNewSessionWorktree({ projectId: "p1" }),
    );
    act(() => {
      result.current.rememberPendingSession("   ");
    });
    expect(result.current.getOption().pendingSessionId).toBeNull();
  });
});
