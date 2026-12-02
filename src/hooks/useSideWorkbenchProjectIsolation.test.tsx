/**
 * @vitest-environment jsdom
 *
 * Session switches can change the active project. Terminal tabs must stay in
 * the visible tab list so their mounted TerminalTab (and PTY) is not killed.
 */
import { describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { useState } from "react";
import {
  emptySideWorkbenchState,
  openSideTab,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";
import { useSideWorkbenchProjectIsolation } from "./useSideWorkbenchProjectIsolation";

function useHarness(projectId: string) {
  const [state, setState] = useState<SideWorkbenchState>(() => {
    let next = openSideTab(emptySideWorkbenchState(), "file", {
      id: "file-a",
      path: "/A/a.ts",
      name: "a.ts",
    });
    next = openSideTab(next, "terminal", { id: "term-1" });
    return next;
  });
  useSideWorkbenchProjectIsolation(projectId, state, setState);
  return state;
}

describe("useSideWorkbenchProjectIsolation", () => {
  it("keeps the terminal tab mounted across project switches", () => {
    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string }) => useHarness(projectId),
      { initialProps: { projectId: "proj-a" } },
    );
    expect(result.current.tabs.map((t) => t.id)).toEqual([
      "term-1",
      "file-a",
    ]);

    rerender({ projectId: "proj-b" });
    expect(result.current.tabs.map((t) => t.id)).toEqual(["term-1"]);
    expect(result.current.activeId).toBe("term-1");

    rerender({ projectId: "proj-a" });
    expect(result.current.tabs.map((t) => t.id)).toEqual([
      "file-a",
      "term-1",
    ]);
    expect(result.current.tabs.filter((t) => t.kind === "terminal")).toHaveLength(
      1,
    );
  });
});
