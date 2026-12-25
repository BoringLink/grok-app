import { describe, expect, it, vi } from "vitest";
import type { WorktreeCollectEvent } from "@/lib/gitWorktree";
import {
  WORKTREE_COLLECT_TIMEOUT_MS,
  classifyWorktreeCollectOutcome,
  createWorktreeCollectStore,
  createWorktreeCollectTransition,
  isWorktreeCollectFailure,
  sanitizeCollectDetail,
  WORKTREE_COLLECT_INITIAL_STATE,
} from "./worktreeCollectStatus";

function started(
  collectId: string,
  paths: string[],
  extra?: Partial<WorktreeCollectEvent>,
): WorktreeCollectEvent[] {
  return paths.map((path) => ({
    phase: "started",
    collectId,
    total: paths.length,
    sessionIds: [`s-${path}`],
    path,
    removed: false,
    reason: null,
    detail: null,
    ...extra,
  }));
}

function finished(
  collectId: string | undefined,
  path: string | null,
  extra?: Partial<WorktreeCollectEvent>,
): WorktreeCollectEvent {
  return {
    phase: "finished",
    collectId,
    sessionIds: ["s1"],
    path,
    removed: true,
    reason: null,
    detail: null,
    ...extra,
  };
}

describe("worktreeCollectStatus pure reducer", () => {
  it("classifies removed, remove-failed and silent reasons", () => {
    expect(classifyWorktreeCollectOutcome(finished("b", "/wt/a"))).toBe("removed");
    expect(
      classifyWorktreeCollectOutcome(
        finished("b", "/wt/a", { removed: false, reason: "remove-failed" }),
      ),
    ).toBe("failed");
    for (const reason of ["none", "shared", "main", "unmanaged", "not-a-worktree"]) {
      expect(
        classifyWorktreeCollectOutcome(
          finished("b", "/wt/a", { removed: false, reason }),
        ),
      ).toBe("silent");
      expect(isWorktreeCollectFailure({ ...finished("b", null), removed: false, reason })).toBe(false);
    }
    // Timeout is surfaced via the store's `expire` timer channel (localized);
    // raw machine tokens on host events never become error strings.
    expect(
      isWorktreeCollectFailure(
        finished("b", "/wt/a", { removed: false, reason: "interrupted" }),
      ),
    ).toBe(false);
  });

  it("pairs started with finished per path inside one multi-candidate batch", () => {
    let seq = 1;
    let state = WORKTREE_COLLECT_INITIAL_STATE;
    started("b1", ["/wt/a", "/wt/b"]).forEach((ev) => {
      const res = createWorktreeCollectTransition(state, { type: "host", event: ev, now: 1000 }, () => seq++);
      state = res.state;
    });
    expect(Object.keys(state.items)).toHaveLength(2);

    const res1 = createWorktreeCollectTransition(
      state,
      { type: "host", event: finished("b1", "/wt/a"), now: 2000 },
      () => seq++,
    );
    expect(Object.keys(res1.state.items)).toHaveLength(1);
    // Partial batch completion keeps loading without a premature summary.
    expect(res1.outcomes).toEqual([]);
    expect(res1.state.outcome).toBeNull();
    expect(res1.state.items[Object.keys(res1.state.items)[0]!]!.path).toBe("/wt/b");

    const res2 = createWorktreeCollectTransition(
      res1.state,
      { type: "host", event: finished("b1", "/wt/b"), now: 2500 },
      () => seq++,
    );
    expect(Object.keys(res2.state.items)).toHaveLength(0);
    expect(res2.state.outcome).toMatchObject({ kind: "removed", removedCount: 2, failedCount: 0 });
  });

  it("ignores stale finishes from an older batch on the same path", () => {
    const store = createWorktreeCollectStore();
    store.handleEvent(started("batch-1", ["/wt/a"])[0]!, 1000);
    store.handleEvent(started("batch-2", ["/wt/a"])[0]!, 2000);
    expect(store.getSnapshot().activeCount).toBe(2);

    store.handleEvent(finished("batch-1", "/wt/a"), 3000);
    expect(store.getSnapshot().activeCount).toBe(1);
    expect(store.isPathCollecting("/wt/a")).toBe(true);

    store.handleEvent(finished("batch-1", "/wt/a"), 3500);
    expect(store.getSnapshot().activeCount).toBe(1);

    store.handleEvent(finished("batch-2", "/wt/a"), 4000);
    expect(store.getSnapshot().activeCount).toBe(0);
  });

  it("handles legacy events without phase or collectId (path-matched pairing)", () => {
    const store = createWorktreeCollectStore();
    store.handleEvent(started("b1", ["/wt/Feature"])[0]!, 1000);
    expect(store.isPathCollecting("/wt/feature/")).toBe(true);

    const legacyFinish: WorktreeCollectEvent = {
      sessionIds: ["s1"],
      path: "/wt/feature",
      removed: true,
      reason: null,
      detail: null,
    };
    const outcomes = store.handleEvent(legacyFinish, 2000);
    expect(outcomes).toHaveLength(1);
    expect(store.getSnapshot().activeCount).toBe(0);
  });

  it("never toasts for untracked legacy silent outcomes", () => {
    const store = createWorktreeCollectStore();
    const outcomes = store.handleEvent(
      finished(undefined, null, { removed: false, reason: "none" }),
    );
    expect(outcomes).toEqual([]);
  });

  it("surfaces remove-failed even without a tracked start, with redacted detail", () => {
    const store = createWorktreeCollectStore();
    const outcomes = store.handleEvent(
      finished(undefined, "/Users/me/secret/repo-wt", {
        removed: false,
        reason: "remove-failed",
        detail: "fatal: '/Users/me/secret/repo-wt' contains modified or untracked files\nstack line",
      }),
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.kind).toBe("failed");
    expect(sanitizeCollectDetail(outcomes[0]!.detail)).toBe(
      "fatal: 'repo-wt' contains modified or untracked files",
    );
  });

  it("summarizes mixed batch results honestly: a later success never hides an earlier failure", () => {
    const store = createWorktreeCollectStore();
    store.handleEvent(started("b-mix", ["/wt/a", "/wt/b"])[0]!, 1000);
    store.handleEvent(started("b-mix", ["/wt/a", "/wt/b"])[1]!, 1001);

    // First fails.
    store.handleEvent(
      finished("b-mix", "/wt/a", { removed: false, reason: "remove-failed", detail: "dirty" }),
    );
    expect(store.getSnapshot().activeCount).toBe(1);
    expect(store.getSnapshot().outcome).toBeNull(); // still busy -> no premature green pill

    // Second succeeds -> final summary must still be a failure.
    store.handleEvent(finished("b-mix", "/wt/b"));
    expect(store.getSnapshot().activeCount).toBe(0);
    const out = store.getSnapshot().outcome!;
    expect(out.kind).toBe("failed");
    expect(out.removedCount).toBe(1);
    expect(out.failedCount).toBe(1);
  });

  it("never alerts for cancelled / interrupted pre-teardown exits", () => {
    const store = createWorktreeCollectStore();
    store.handleEvent(started("b-cancel", ["/wt/a"])[0]!, 1000);
    const outcomes = store.handleEvent(
      finished("b-cancel", "/wt/a", { removed: false, reason: "cancelled" }),
    );
    expect(outcomes).toEqual([]);
    expect(store.getSnapshot().outcome).toBeNull();
    expect(store.getSnapshot().activeCount).toBe(0);
  });

  it("keeps silent non-collectable reasons quiet even when tracked", () => {
    const store = createWorktreeCollectStore();
    store.handleEvent(started("b1", ["/wt/unmanaged"])[0]!, 1000);
    const outcomes = store.handleEvent(
      finished("b1", "/wt/unmanaged", { removed: false, reason: "unmanaged" }),
    );
    expect(outcomes).toEqual([]);
    expect(store.getSnapshot().activeCount).toBe(0);
  });

  it("reconciles host active snapshots without dropping newer starts", () => {
    const store = createWorktreeCollectStore();
    // Items A and B started at t=500 (< requestedAt=1000). Snapshot returns only A.
    store.handleEvent(started("b1", ["/wt/a"])[0]!, 500);
    store.handleEvent(started("b2", ["/wt/b"])[0]!, 500);
    // While the query was in flight, a new C started at t=1100 (> requestedAt).
    store.applyActiveSnapshot(started("b1", ["/wt/a"]), 1300, 1000);
    store.handleEvent(started("b3", ["/wt/c"])[0]!, 1100);
    const paths = store.getSnapshot().items.map((i) => i.path);
    expect(paths).toContain("/wt/a");
    expect(paths).toContain("/wt/c");
    expect(paths).not.toContain("/wt/b");
  });

  it("redacts POSIX, spaced, CJK and Windows paths from git detail", () => {
    // 1. Space-containing macOS path with known worktreePath context
    expect(
      sanitizeCollectDetail(
        "fatal: '/Users/zhangsan/My Projects/secret-wt' contains modified files",
        "/Users/zhangsan/My Projects/secret-wt",
      ),
    ).toBe("fatal: 'secret-wt' contains modified files");

    // 2. CJK username without context
    const cjk = sanitizeCollectDetail(
      "fatal: '/Users/张三/private/secret-wt' contains modified files",
    );
    expect(cjk).not.toContain("张三");
    expect(cjk).toContain("secret-wt");

    // 3. Windows backslash path from CLI
    const win = sanitizeCollectDetail(
      "kept: C:\\Users\\zhangsan\\secret-wt  (unsaved work: dirty); pass -f",
    );
    expect(win).not.toContain("zhangsan");
    expect(win).not.toContain("C:\\");
    expect(win).toContain("secret-wt");

    // 4. Windows path in quotes
    const winQuoted = sanitizeCollectDetail(
      "error: 'D:\\work\\other-wt' is locked",
    );
    expect(winQuoted).not.toContain("work");
    expect(winQuoted).toContain("other-wt");
  });

  it("clears stuck collections on timeout and emits timeout outcomes", () => {
    vi.useFakeTimers();
    try {
      const store = createWorktreeCollectStore({ timeoutMs: WORKTREE_COLLECT_TIMEOUT_MS });
      const onOutcomes = vi.fn();
      store.onOutcomes(onOutcomes);
      store.handleEvent(started("b1", ["/wt/stuck"])[0]!);
      expect(store.getSnapshot().activeCount).toBe(1);

      vi.advanceTimersByTime(WORKTREE_COLLECT_TIMEOUT_MS - 1);
      expect(store.getSnapshot().activeCount).toBe(1);

      vi.advanceTimersByTime(2);
      expect(store.getSnapshot().activeCount).toBe(0);
      expect(onOutcomes).toHaveBeenCalledTimes(1);
      expect(onOutcomes.mock.calls[0]![0][0].kind).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears timeout timers as soon as a finish arrives", () => {
    vi.useFakeTimers();
    try {
      const store = createWorktreeCollectStore({ timeoutMs: 1000 });
      const onOutcomes = vi.fn();
      store.onOutcomes(onOutcomes);
      store.handleEvent(started("b1", ["/wt/a"])[0]!);
      store.handleEvent(finished("b1", "/wt/a"));
      onOutcomes.mockClear();
      vi.advanceTimersByTime(5000);
      expect(onOutcomes).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
