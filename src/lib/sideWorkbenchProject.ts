/**
 * Per-project Side Workbench tab groups (session-local).
 * Switching projects stashes tabs/active/tree and restores the next group.
 * `expanded` is layout, not part of the project slice.
 *
 * Terminal tabs are app-level processes grouped by chat session: the shell
 * outlives the active project, so terminals stay out of the per-project slices
 * and remain mounted while a session switch changes the project (otherwise the
 * PTY is killed). Only the active session's terminals are shown.
 */

import {
  emptySideWorkbenchState,
  isSideWorkbenchGlobalTab,
  isSideTabVisibleInScope,
  resolveSideSplitTab,
  type SideWorkbenchState,
} from "@/lib/sideWorkbench";

export const SIDE_WORKBENCH_ORPHAN_KEY = "__orphan__";

export type SideWorkbenchProjectSlice = {
  tabs: SideWorkbenchState["tabs"];
  activeId: SideWorkbenchState["activeId"];
  treeVisible: SideWorkbenchState["treeVisible"];
  splitId: string | null;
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
    splitId: empty.splitId ?? null,
  };
}

export function takeSideWorkbenchProjectSlice(
  state: SideWorkbenchState,
): SideWorkbenchProjectSlice {
  const tabs = state.tabs.filter((t) => !isSideWorkbenchGlobalTab(t));
  const activeId = tabs.some((t) => t.id === state.activeId)
    ? state.activeId
    : null;
  const splitId =
    state.splitId && tabs.some((t) => t.id === state.splitId)
      ? state.splitId
      : null;
  return {
    tabs,
    activeId,
    treeVisible: state.treeVisible,
    splitId,
  };
}

/**
 * Restore a project slice while keeping the live terminal tabs from `state`.
 * Only terminals owned by the active scope stay active; other sessions'
 * terminals remain mounted but hidden.
 */
export function applySideWorkbenchProjectSlice(
  state: SideWorkbenchState,
  slice: SideWorkbenchProjectSlice | undefined,
  scope?: string,
): SideWorkbenchState {
  const next = slice ?? emptySideWorkbenchProjectSlice();
  const scopedTabs = next.tabs.filter((t) => !isSideWorkbenchGlobalTab(t));
  const scopedIds = new Set(scopedTabs.map((t) => t.id));
  const globalTabs = state.tabs.filter(
    (t) => isSideWorkbenchGlobalTab(t) && !scopedIds.has(t.id),
  );
  const tabs = [...scopedTabs, ...globalTabs];
  const activeIsGlobal = globalTabs.some(
    (t) => t.id === state.activeId && isSideTabVisibleInScope(t, scope),
  );
  const preferred = next.activeId
    ? tabs.find((t) => t.id === next.activeId)
    : undefined;
  // No stashed active tab: focus this session's shell before a file tab, so
  // returning to a project lands on the terminal the user left running.
  const scopeTerminal = tabs.find(
    (t) => t.kind === "terminal" && isSideTabVisibleInScope(t, scope),
  );
  const activeId = activeIsGlobal
    ? state.activeId
    : preferred && isSideTabVisibleInScope(preferred, scope)
      ? preferred.id
      : (scopeTerminal?.id ??
        tabs.find((t) => isSideTabVisibleInScope(t, scope))?.id ??
        null);
  const candidate: SideWorkbenchState = {
    ...state,
    tabs,
    activeId,
    treeVisible: next.treeVisible,
    splitId: next.splitId ?? null,
  };
  return {
    ...candidate,
    splitId: resolveSideSplitTab(candidate, scope) ? candidate.splitId : null,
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
  scope?: string,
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
    state: applySideWorkbenchProjectSlice(state, nextStore.get(toKey), scope),
    store: nextStore,
  };
}
