/**
 * @vitest-environment jsdom
 *
 * Session switches can change the active project. Terminal tabs stay in state
 * (so their mounted TerminalTab and PTY survive) and only the terminals that
 * belong to the active chat session are visible.
 */
import { describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { useState } from "react";
import {
  emptySideWorkbenchState,
  openSideTab,
  terminalScopeKey,
  visibleSideTabs,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";
import { useSideWorkbenchProjectIsolation } from "./useSideWorkbenchProjectIsolation";

const SCOPE_A = terminalScopeKey({ sessionId: "session-a" });
const SCOPE_B = terminalScopeKey({ sessionId: "session-b" });

function useHarness(projectId: string, scope: string) {
  const [state, setState] = useState<SideWorkbenchState>(() => {
    let next = openSideTab(emptySideWorkbenchState(), "file", {
      id: "file-a",
      path: "/A/a.ts",
      name: "a.ts",
    });
    next = openSideTab(next, "terminal", {
      id: "term-a",
      ownerKey: SCOPE_A,
    });
    return next;
  });
  useSideWorkbenchProjectIsolation(projectId, scope, state, setState);
  return state;
}

const visibleIds = (state: SideWorkbenchState, scope: string) =>
  visibleSideTabs(state.tabs, scope).map((t) => t.id);

describe("useSideWorkbenchProjectIsolation", () => {
  it("keeps another session's terminal mounted but out of the strip", () => {
    const { result, rerender } = renderHook(
      ({ projectId, scope }: { projectId: string; scope: string }) =>
        useHarness(projectId, scope),
      { initialProps: { projectId: "proj-a", scope: SCOPE_A } },
    );
    expect(visibleIds(result.current, SCOPE_A)).toEqual(["term-a", "file-a"]);

    rerender({ projectId: "proj-b", scope: SCOPE_B });
    // The PTY stays in state; session B's strip is empty.
    expect(result.current.tabs.map((t) => t.id)).toEqual(["term-a"]);
    expect(visibleIds(result.current, SCOPE_B)).toEqual([]);
    expect(result.current.activeId).toBeNull();

    rerender({ projectId: "proj-a", scope: SCOPE_A });
    expect(visibleIds(result.current, SCOPE_A)).toEqual(["file-a", "term-a"]);
    expect(result.current.activeId).toBe("term-a");
    expect(
      result.current.tabs.filter((t) => t.kind === "terminal"),
    ).toHaveLength(1);
  });

  it("swaps terminals between chats of the same project", () => {
    const { result, rerender } = renderHook(
      ({ scope }: { scope: string }) =>
        useHarness("proj-a", scope),
      { initialProps: { scope: SCOPE_A } },
    );
    expect(visibleIds(result.current, SCOPE_A)).toEqual(["term-a", "file-a"]);

    rerender({ scope: SCOPE_B });
    expect(visibleIds(result.current, SCOPE_B)).toEqual(["file-a"]);
    expect(result.current.tabs.map((t) => t.id)).toEqual(["term-a", "file-a"]);

    rerender({ scope: SCOPE_A });
    expect(result.current.activeId).toBe("term-a");
  });
});
