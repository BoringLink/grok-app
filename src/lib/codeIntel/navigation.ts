/**
 * Navigation history for code-intelligence jumps (back / forward).
 *
 * Pure reducer so the hook and tests share one implementation. Pushing a new
 * location truncates the forward branch, and the cap keeps long sessions from
 * growing without bound.
 */

export type NavLocation = {
  path: string;
  line: number;
  column: number;
};

export type NavigationHistory = {
  entries: readonly NavLocation[];
  /** Index of the current entry; -1 when the history is empty. */
  index: number;
};

export const NAV_HISTORY_LIMIT = 100;

export function createNavigationHistory(): NavigationHistory {
  return { entries: [], index: -1 };
}

function sameLocation(a: NavLocation, b: NavLocation): boolean {
  return a.path === b.path && a.line === b.line && a.column === b.column;
}

export function currentLocation(state: NavigationHistory): NavLocation | null {
  return state.index >= 0 ? state.entries[state.index] ?? null : null;
}

export function pushLocation(
  state: NavigationHistory,
  location: NavLocation,
): NavigationHistory {
  const current = currentLocation(state);
  // Re-clicking the symbol already on screen must not add a duplicate entry.
  if (current && sameLocation(current, location)) return state;

  const kept = state.entries.slice(0, state.index + 1);
  kept.push(location);
  const entries =
    kept.length > NAV_HISTORY_LIMIT
      ? kept.slice(kept.length - NAV_HISTORY_LIMIT)
      : kept;
  return { entries, index: entries.length - 1 };
}

export function back(state: NavigationHistory): NavigationHistory {
  return state.index > 0 ? { entries: state.entries, index: state.index - 1 } : state;
}

export function forward(state: NavigationHistory): NavigationHistory {
  return state.index >= 0 && state.index < state.entries.length - 1
    ? { entries: state.entries, index: state.index + 1 }
    : state;
}

export function canGoBack(state: NavigationHistory): boolean {
  return state.index > 0;
}

export function canGoForward(state: NavigationHistory): boolean {
  return state.index >= 0 && state.index < state.entries.length - 1;
}
