/**
 * Process-local store for the docked bottom terminal. Non-React callers
 * (chrome host, session adoption) and the Side Workbench share one snapshot.
 */

import {
  adoptTerminalDockScope,
  closeTerminalDock,
  closeTerminalDockTab,
  emptyTerminalDockState,
  loadTerminalDockHeight,
  newTerminalDockTab,
  openTerminalDock,
  removeTerminalDockScopes,
  restartTerminalDockTab,
  saveTerminalDockHeight,
  selectTerminalDockTab,
  setTerminalDockHeight,
  syncTerminalDockScopeMeta,
  toggleTerminalDock,
  type TerminalDockHostMeta,
  type TerminalDockState,
} from "./terminalDock";

function browserStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function initialState(): TerminalDockState {
  return {
    ...emptyTerminalDockState(),
    height: loadTerminalDockHeight(browserStorage()),
  };
}

let state: TerminalDockState = initialState();
const listeners = new Set<() => void>();

function commit(next: TerminalDockState): TerminalDockState {
  if (next === state) return state;
  state = next;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
  return state;
}

export function getTerminalDockState(): TerminalDockState {
  return state;
}

export function subscribeTerminalDock(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function openTerminalDockFor(
  scope: string,
  meta: TerminalDockHostMeta,
): TerminalDockState {
  return commit(openTerminalDock(state, scope, meta));
}

export function newTerminalDockTabFor(
  scope: string,
  meta: TerminalDockHostMeta,
): TerminalDockState {
  return commit(newTerminalDockTab(state, scope, meta));
}

export function adoptTerminalDockScopeOf(
  fromScope: string,
  toScope: string,
): TerminalDockState {
  return commit(adoptTerminalDockScope(state, fromScope, toScope));
}

export function selectTerminalDockTabFor(
  scope: string,
  tabId: string,
): TerminalDockState {
  return commit(selectTerminalDockTab(state, scope, tabId));
}

export function closeTerminalDockTabFor(
  scope: string,
  tabId: string,
): TerminalDockState {
  return commit(closeTerminalDockTab(state, scope, tabId));
}

export function toggleTerminalDockFor(
  scope: string,
  meta: TerminalDockHostMeta,
): TerminalDockState {
  return commit(toggleTerminalDock(state, scope, meta));
}

export function closeTerminalDockPanel(): TerminalDockState {
  return commit(closeTerminalDock(state));
}

export function setTerminalDockHeightPx(
  height: number,
  maxPx?: number,
): TerminalDockState {
  const next = setTerminalDockHeight(state, height, maxPx);
  if (next.height !== state.height) {
    saveTerminalDockHeight(next.height, browserStorage());
  }
  return commit(next);
}

export function restartActiveTerminalDockTabFor(
  scope: string,
): TerminalDockState {
  return commit(restartTerminalDockTab(state, scope));
}

export function removeTerminalDockScopesOf(
  scopes: Iterable<string>,
  activeScope?: string,
): TerminalDockState {
  return commit(removeTerminalDockScopes(state, scopes, activeScope));
}

export function syncTerminalDockScopeFor(
  scope: string,
  meta: TerminalDockHostMeta,
): TerminalDockState {
  return commit(syncTerminalDockScopeMeta(state, scope, meta));
}

/** Test helper: reset to an empty closed dock. */
export function resetTerminalDockStoreForTests(
  height = 240,
): TerminalDockState {
  state = { ...emptyTerminalDockState(), height };
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* ignore */
    }
  }
  return state;
}
