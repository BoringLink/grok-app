import { describe, expect, it } from "vitest";
import {
  closeAllSideTabs,
  closeOtherSideTabs,
  closeSideTab,
  emptySideWorkbenchState,
  isSideTabSplittable,
  openSideTab,
  resolveSideSplitTab,
  setActiveSideTab,
  setSideSplitTab,
  sideSplitCandidates,
} from "./sideWorkbench";
import {
  SIDE_SPLIT_RATIO_DEFAULT,
  SIDE_SPLIT_RATIO_MAX,
  SIDE_SPLIT_RATIO_MIN,
  SIDE_SPLIT_RATIO_STORAGE_KEY,
  clampSideSplitRatio,
  loadSideSplitRatio,
  saveSideSplitRatio,
  sideSplitRatioFromPointer,
} from "./sideWorkbenchSplit";

function withTabs() {
  let state = emptySideWorkbenchState();
  state = openSideTab(state, "file", { id: "f1", path: "/repo/a.ts", name: "a.ts" });
  state = openSideTab(state, "tasks", { id: "t1" });
  state = openSideTab(state, "skills", { id: "s1" });
  return state; // active = s1 (skills), file + tasks are candidates
}

describe("side split model", () => {
  it("allows squeezing document/list panels but keeps browser and terminal solo", () => {
    const state = openSideTab(emptySideWorkbenchState(), "browser", { id: "b1" });
    expect(isSideTabSplittable({ kind: "tasks" })).toBe(true);
    expect(isSideTabSplittable({ kind: "file" })).toBe(true);
    expect(isSideTabSplittable({ kind: "browser" })).toBe(false);
    expect(isSideTabSplittable({ kind: "terminal" })).toBe(false);
    expect(sideSplitCandidates(state)).toEqual([]);
    expect(setSideSplitTab(state, "b1")).toBe(state);
  });

  it("lists compatible candidates for the active tab and never pairs two file tabs", () => {
    let state = withTabs();
    expect(sideSplitCandidates(state).map((t) => t.id)).toEqual(["t1", "f1"]);
    state = openSideTab(state, "file", { id: "f2", path: "/repo/b.ts", name: "b.ts" });
    // f2 is active; another file (f1) cannot share the single FilesWorkspace.
    expect(sideSplitCandidates(state).map((t) => t.id)).toEqual(["s1", "t1"]);
    expect(setSideSplitTab(state, "f1")).toBe(state);
  });

  it("opens a split beside the active tab and clears stale pairs on activation", () => {
    let state = withTabs();
    state = setSideSplitTab(state, "f1");
    expect(resolveSideSplitTab(state)?.id).toBe("f1");

    // Activating the split tab swaps panes instead of collapsing the split.
    const swapped = setActiveSideTab(state, "f1");
    expect(swapped.activeId).toBe("f1");
    expect(swapped.splitId).toBe("s1");

    // Activating a browser tab cannot squeeze it, so the split closes.
    let withBrowser = withTabs();
    withBrowser = setSideSplitTab(setActiveSideTab(withBrowser, "t1"), "f1");
    withBrowser = openSideTab(withBrowser, "browser", { id: "b1" });
    expect(withBrowser.activeId).toBe("b1");
    expect(withBrowser.splitId).toBeNull();
    expect(resolveSideSplitTab(withBrowser)).toBeNull();

    withBrowser = setActiveSideTab(withBrowser, "t1");
    withBrowser = setSideSplitTab(withBrowser, "f1");
    expect(withBrowser.splitId).toBe("f1");
    const onBrowser = setActiveSideTab(withBrowser, "b1");
    expect(onBrowser.activeId).toBe("b1");
    expect(onBrowser.splitId).toBeNull();
    expect(resolveSideSplitTab(onBrowser)).toBeNull();
  });

  it("switches the file pane in place when the right pane is a file", () => {
    let state = withTabs();
    state = openSideTab(state, "file", {
      id: "f2",
      path: "/repo/b.ts",
      name: "b.ts",
    });
    state = setActiveSideTab(state, "t1");
    state = setSideSplitTab(state, "f1");
    const switched = setActiveSideTab(state, "f2");
    expect(switched.activeId).toBe("t1");
    expect(switched.splitId).toBe("f2");
    expect(resolveSideSplitTab(switched)?.id).toBe("f2");
  });

  it("promotes the remaining pane when closing the active tab in a split", () => {
    let state = withTabs();
    state = setActiveSideTab(state, "t1");
    state = setSideSplitTab(state, "f1");
    expect(state.splitId).toBe("f1");

    const closedActive = closeSideTab(state, "t1");
    expect(closedActive.activeId).toBe("f1");
    expect(closedActive.splitId).toBeNull();

    const closedSplit = closeSideTab(state, "f1");
    expect(closedSplit.activeId).toBe("t1");
    expect(closedSplit.splitId).toBeNull();
  });

  it("drops the split when a bulk close removes the secondary tab", () => {
    let state = withTabs();
    state = setActiveSideTab(state, "t1");
    state = setSideSplitTab(state, "f1");
    expect(closeOtherSideTabs(state, "t1").splitId).toBeNull();
    expect(closeAllSideTabs(state).splitId).toBeNull();
  });
});

describe("side split ratio", () => {
  it("clamps the ratio and derives it from the pointer", () => {
    expect(clampSideSplitRatio(Number.NaN)).toBe(SIDE_SPLIT_RATIO_DEFAULT);
    expect(clampSideSplitRatio(0)).toBe(SIDE_SPLIT_RATIO_MIN);
    expect(clampSideSplitRatio(1)).toBe(SIDE_SPLIT_RATIO_MAX);
    expect(clampSideSplitRatio(0.6)).toBe(0.6);
    expect(sideSplitRatioFromPointer(350, 100, 500)).toBe(0.5);
    expect(sideSplitRatioFromPointer(100, 100, 0)).toBe(SIDE_SPLIT_RATIO_DEFAULT);
  });

  it("loads and saves through storage safely", () => {
    const mem = new Map<string, string>();
    const storage = {
      getItem: (key: string) => mem.get(key) ?? null,
      setItem: (key: string, value: string) => {
        mem.set(key, value);
      },
    };
    expect(loadSideSplitRatio(storage)).toBe(SIDE_SPLIT_RATIO_DEFAULT);
    saveSideSplitRatio(0.62, storage);
    expect(mem.get(SIDE_SPLIT_RATIO_STORAGE_KEY)).toBe("0.62");
    expect(loadSideSplitRatio(storage)).toBe(0.62);
    mem.set(SIDE_SPLIT_RATIO_STORAGE_KEY, "not-a-number");
    expect(loadSideSplitRatio(storage)).toBe(SIDE_SPLIT_RATIO_DEFAULT);
    expect(loadSideSplitRatio(null)).toBe(SIDE_SPLIT_RATIO_DEFAULT);
  });
});
