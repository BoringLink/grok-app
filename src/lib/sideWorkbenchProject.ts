/**
 * Per-project Side Workbench tab groups (session-local).
 * Switching projects stashes tabs/active/tree and restores the next group.
 * `expanded` is layout, not part of the project slice.
 *
 * Terminal tabs are app-level: the shell process outlives the active project,
 * so they stay out of the per-project slices and remain mounted while a
 * session switch changes the project (otherwise the PTY is killed).
 */

import {
  emptySideWorkbenchState,
  isSideWorkbenchGlobalTab,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";

export const SIDE_WORKBENCH_ORPHAN_KEY = "__orphan__";

export type SideWorkbenchProjectSlice = {
  tabs: SideWorkbenchState["tabs"];
  activeId: SideWorkbenchState["activeId"];
  treeVisible: SideWorkbenchState["treeVisible"];
};

export function sideWorkbenchProjectKey(
  projectId: string | null | undefined,
): string {
  const id = (projectId ?? "").trim();
  return id || SIDE_WORKBENCH_ORPHAN_KEY;
}

export function emptySideWorkbenchProjectSlice(): SideWorkbenchProjectSlice {
  const empty = emptySideWorkbenchState();
  return {
    tabs: empty.tabs,
    activeId: empty.activeId,
    treeVisible: empty.treeVisible,
  };
}

export function takeSideWorkbenchProjectSlice(
  state: SideWorkbenchState,
): SideWorkbenchProjectSlice {
  const tabs = state.tabs.filter((t) => !isSideWorkbenchGlobalTab(t));
  const activeId = tabs.some((t) => t.id === state.activeId)
    ? state.activeId
    : null;
  return {
    tabs,
    activeId,
    treeVisible: state.treeVisible,
  };
}

/**
 * Restore a project slice while keeping the live terminal tabs from `state`.
 * A terminal that is already on screen stays the active tab.
 */
export function applySideWorkbenchProjectSlice(
  state: SideWorkbenchState,
  slice: SideWorkbenchProjectSlice | undefined,
): SideWorkbenchState {
  const next = slice ?? emptySideWorkbenchProjectSlice();
  const scopedTabs = next.tabs.filter((t) => !isSideWorkbenchGlobalTab(t));
  const scopedIds = new Set(scopedTabs.map((t) => t.id));
  const globalTabs = state.tabs.filter(
    (t) => isSideWorkbenchGlobalTab(t) && !scopedIds.has(t.id),
  );
  const tabs = [...scopedTabs, ...globalTabs];
  const activeIsGlobal = globalTabs.some((t) => t.id === state.activeId);
  const activeId = activeIsGlobal
    ? state.activeId
    : next.activeId && tabs.some((t) => t.id === next.activeId)
      ? next.activeId
      : (tabs[0]?.id ?? null);
  return {
    ...state,
    tabs,
    activeId,
    treeVisible: next.treeVisible,
  };
}

/**
 * Stash `fromKey`, restore `toKey` (empty group if first visit).
 * Same key is a no-op. `expanded` is preserved.
 */
export function switchSideWorkbenchProject(
  state: SideWorkbenchState,
  store: ReadonlyMap<string, SideWorkbenchProjectSlice>,
  fromKey: string,
  toKey: string,
): {
  state: SideWorkbenchState;
  store: Map<string, SideWorkbenchProjectSlice>;
} {
  const nextStore = new Map(store);
  if (fromKey === toKey) {
    return { state, store: nextStore };
  }
  nextStore.set(fromKey, takeSideWorkbenchProjectSlice(state));
  return {
    state: applySideWorkbenchProjectSlice(state, nextStore.get(toKey)),
    store: nextStore,
  };
}
