import { describe, expect, it } from "vitest";
import {
  emptySideWorkbenchState,
  openSideTab,
  terminalScopeKey,
} from "./sideWorkbench";
import {
  SIDE_WORKBENCH_ORPHAN_KEY,
  sideWorkbenchProjectKey,
  switchSideWorkbenchProject,
} from "./sideWorkbenchProject";

describe("sideWorkbenchProjectKey", () => {
  it("maps empty / null to the orphan bucket", () => {
    expect(sideWorkbenchProjectKey(null)).toBe(SIDE_WORKBENCH_ORPHAN_KEY);
    expect(sideWorkbenchProjectKey("")).toBe(SIDE_WORKBENCH_ORPHAN_KEY);
    expect(sideWorkbenchProjectKey("  ")).toBe(SIDE_WORKBENCH_ORPHAN_KEY);
    expect(sideWorkbenchProjectKey("proj-a")).toBe("proj-a");
  });
});

describe("switchSideWorkbenchProject", () => {
  it("hides project A file tabs in B and restores them on return", () => {
    let state = emptySideWorkbenchState();
    state = openSideTab(state, "file", {
      path: "/A/a.ts",
      name: "a.ts",
      id: "file-a",
    });
    state = { ...state, expanded: true, treeVisible: true };

    const first = switchSideWorkbenchProject(state, new Map(), "proj-a", "proj-b");
    expect(first.state.tabs).toEqual([]);
    expect(first.state.activeId).toBeNull();
    expect(first.state.treeVisible).toBe(false);
    expect(first.state.expanded).toBe(true);
    expect(first.store.get("proj-a")?.tabs.map((t) => t.id)).toEqual([
      "file-a",
    ]);

    const back = switchSideWorkbenchProject(
      first.state,
      first.store,
      "proj-b",
      "proj-a",
    );
    expect(back.state.tabs.map((t) => t.id)).toEqual(["file-a"]);
    expect(back.state.tabs[0]).toMatchObject({
      kind: "file",
      path: "/A/a.ts",
    });
    expect(back.state.treeVisible).toBe(true);
    expect(back.state.expanded).toBe(true);
  });

  it("keeps another chat's terminal mounted while swapping project tabs", () => {
    const scopeB = terminalScopeKey({ sessionId: "session-b" });
    let a = emptySideWorkbenchState();
    a = openSideTab(a, "file", { path: "/A/a.ts", id: "file-a" });

    const toB = switchSideWorkbenchProject(a, new Map(), "proj-a", "proj-b");
    let b = openSideTab(toB.state, "file", { path: "/B/b.ts", id: "file-b" });
    b = openSideTab(b, "terminal", { id: "term-b", ownerKey: scopeB });

    const backA = switchSideWorkbenchProject(
      b,
      toB.store,
      "proj-b",
      "proj-a",
      terminalScopeKey({ sessionId: "session-a" }),
    );
    // The terminal stays in state (PTY survives) but is not session A's tab.
    expect(backA.state.tabs.map((t) => t.id)).toEqual(["file-a", "term-b"]);
    expect(backA.state.activeId).toBe("file-a");
    expect(backA.store.get("proj-b")?.tabs.map((t) => t.id)).toEqual([
      "file-b",
    ]);

    const backB = switchSideWorkbenchProject(
      backA.state,
      backA.store,
      "proj-a",
      "proj-b",
      scopeB,
    );
    expect(backB.state.tabs.map((t) => t.id)).toEqual(["file-b", "term-b"]);
    expect(backB.state.activeId).toBe("term-b");
  });

  it("focuses the session's terminal when returning to a project", () => {
    const scopeA = terminalScopeKey({ sessionId: "session-a" });
    let state = emptySideWorkbenchState();
    state = openSideTab(state, "file", { path: "/A/a.ts", id: "file-a" });
    state = openSideTab(state, "terminal", {
      id: "term-a",
      ownerKey: scopeA,
    });

    const toB = switchSideWorkbenchProject(
      state,
      new Map(),
      "proj-a",
      "proj-b",
      terminalScopeKey({ sessionId: "session-b" }),
    );
    expect(toB.state.tabs.map((t) => t.id)).toEqual(["term-a"]);

    const backA = switchSideWorkbenchProject(
      toB.state,
      toB.store,
      "proj-b",
      "proj-a",
      scopeA,
    );
    expect(backA.state.tabs.map((t) => t.id)).toEqual(["file-a", "term-a"]);
    expect(backA.state.activeId).toBe("term-a");
    expect(backA.state.tabs.filter((t) => t.kind === "terminal")).toHaveLength(
      1,
    );
  });

  it("still stashes and restores the active project-scoped tab", () => {
    let state = emptySideWorkbenchState();
    state = openSideTab(state, "file", { path: "/A/a.ts", id: "file-a" });
    state = openSideTab(state, "review", { id: "review-a" });

    const toB = switchSideWorkbenchProject(state, new Map(), "proj-a", "proj-b");
    expect(toB.state.activeId).toBeNull();

    const backA = switchSideWorkbenchProject(
      toB.state,
      toB.store,
      "proj-b",
      "proj-a",
    );
    expect(backA.state.activeId).toBe("review-a");
  });

  it("keeps terminals when the merged tab list is over the cap", () => {
    let a = emptySideWorkbenchState();
    a = openSideTab(a, "file", { id: "a-1", path: "/A/1.ts" });
    a = openSideTab(a, "file", { id: "a-2", path: "/A/2.ts" });
    a = openSideTab(a, "file", { id: "a-3", path: "/A/3.ts" });
    a = openSideTab(a, "terminal", { id: "term-a" });

    const toB = switchSideWorkbenchProject(a, new Map(), "proj-a", "proj-b");
    let b = toB.state;
    b = openSideTab(b, "file", { id: "b-1", path: "/B/1.ts" });
    b = openSideTab(b, "file", { id: "b-2", path: "/B/2.ts" });
    b = openSideTab(b, "file", { id: "b-3", path: "/B/3.ts" });

    const backA = switchSideWorkbenchProject(b, toB.store, "proj-b", "proj-a");
    const next = openSideTab(
      backA.state,
      "file",
      { id: "a-4", path: "/A/4.ts" },
      4,
    );
    expect(next.tabs.filter((t) => t.kind === "terminal")).toHaveLength(1);
    expect(next.droppedIds).toEqual(["a-1"]);
  });

  it("is a no-op when the project key does not change", () => {
    let state = emptySideWorkbenchState();
    state = openSideTab(state, "file", { path: "/A/a.ts", id: "file-a" });
    const next = switchSideWorkbenchProject(state, new Map(), "proj-a", "proj-a");
    expect(next.state).toBe(state);
    expect(next.store.size).toBe(0);
  });
});
