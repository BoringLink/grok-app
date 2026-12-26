/**
 * Bottom-docked terminal panel inside the Side Workbench (Cursor-style).
 * `open` / `height` are layout; each chat scope owns an ordered set of PTY tabs
 * so hiding the panel or switching chats leaves its shells alive.
 *
 * Pure model only — localStorage / React wiring lives in terminalDockStore.
 */

export const TERMINAL_DOCK_HEIGHT_DEFAULT = 240;
export const TERMINAL_DOCK_HEIGHT_MIN = 120;
/** Cap relative to the side workbench height so the panel never swallows content. */
export const TERMINAL_DOCK_MAX_RATIO = 0.6;
export const TERMINAL_DOCK_HEIGHT_STORAGE_KEY = "grok.terminalDock.height";

export type TerminalDockHostMeta = {
  projectPath: string | null;
  sshAlias: string | null;
};

export type TerminalDockTab = TerminalDockHostMeta & {
  tabId: string;
};

export type TerminalDockScope = {
  tabs: TerminalDockTab[];
  activeTabId: string;
};

export type TerminalDockState = {
  open: boolean;
  height: number;
  /** Keyed by terminal scope (`session:<id>` / `draft:<path>`). */
  scopes: Record<string, TerminalDockScope>;
};

export interface TerminalDockStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function emptyTerminalDockState(): TerminalDockState {
  return {
    open: false,
    height: TERMINAL_DOCK_HEIGHT_DEFAULT,
    scopes: {},
  };
}

export function clampTerminalDockHeight(
  height: number,
  maxPx?: number,
): number {
  const n = Number.isFinite(height)
    ? Math.round(height)
    : TERMINAL_DOCK_HEIGHT_DEFAULT;
  const min = TERMINAL_DOCK_HEIGHT_MIN;
  if (maxPx != null && Number.isFinite(maxPx) && maxPx > 0) {
    // A short aside may leave less than the nominal minimum; honor the cap
    // rather than overflowing the panel.
    const cap = Math.floor(maxPx);
    return Math.min(cap, Math.max(Math.min(min, cap), n));
  }
  return Math.max(min, n);
}

export function loadTerminalDockHeight(
  storage?: TerminalDockStorage | null,
): number {
  if (!storage) return TERMINAL_DOCK_HEIGHT_DEFAULT;
  try {
    const raw = storage.getItem(TERMINAL_DOCK_HEIGHT_STORAGE_KEY);
    if (raw == null || raw === "") return TERMINAL_DOCK_HEIGHT_DEFAULT;
    return clampTerminalDockHeight(Number(raw));
  } catch {
    return TERMINAL_DOCK_HEIGHT_DEFAULT;
  }
}

export function saveTerminalDockHeight(
  height: number,
  storage?: TerminalDockStorage | null,
): void {
  if (!storage) return;
  try {
    storage.setItem(
      TERMINAL_DOCK_HEIGHT_STORAGE_KEY,
      String(clampTerminalDockHeight(height)),
    );
  } catch {
    /* ignore quota / private mode */
  }
}

export function newTerminalDockTabId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return `sd_${c.randomUUID()}`;
  }
  return `sd_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function normalizeMeta(meta: TerminalDockHostMeta): TerminalDockHostMeta {
  return {
    projectPath: (meta.projectPath ?? "").trim() || null,
    sshAlias: (meta.sshAlias ?? "").trim() || null,
  };
}

function ensureScope(
  state: TerminalDockState,
  scope: string,
  meta: TerminalDockHostMeta,
  makeId: () => string,
): TerminalDockState {
  const key = scope.trim();
  if (!key) return state;
  const existing = state.scopes[key];
  if (existing) {
    return syncTerminalDockScopeMeta(state, key, meta);
  }
  const firstTab = { tabId: makeId(), ...normalizeMeta(meta) };
  return {
    ...state,
    scopes: {
      ...state.scopes,
      [key]: {
        tabs: [firstTab],
        activeTabId: firstTab.tabId,
      },
    },
  };
}

/** Open the dock for `scope`, creating its first PTY tab when needed. */
export function openTerminalDock(
  state: TerminalDockState,
  scope: string,
  meta: TerminalDockHostMeta,
  makeId: () => string = newTerminalDockTabId,
): TerminalDockState {
  if (!scope.trim()) return state;
  const withScope = ensureScope(state, scope, meta, makeId);
  if (withScope.open) return withScope;
  return { ...withScope, open: true };
}

/** Add a PTY tab to `scope`, selecting it and opening the dock. */
export function newTerminalDockTab(
  state: TerminalDockState,
  scope: string,
  meta: TerminalDockHostMeta,
  makeId: () => string = newTerminalDockTabId,
): TerminalDockState {
  const key = scope.trim();
  if (!key) return state;
  const current = state.scopes[key];
  if (!current) {
    const firstTab = { tabId: makeId(), ...normalizeMeta(meta) };
    return {
      ...state,
      open: true,
      scopes: {
        ...state.scopes,
        [key]: { tabs: [firstTab], activeTabId: firstTab.tabId },
      },
    };
  }

  const withMeta = syncTerminalDockScopeMeta(state, key, meta);
  const scopeState = withMeta.scopes[key];
  const tab = { tabId: makeId(), ...normalizeMeta(meta) };
  return {
    ...withMeta,
    open: true,
    scopes: {
      ...withMeta.scopes,
      [key]: {
        tabs: [...scopeState.tabs, tab],
        activeTabId: tab.tabId,
      },
    },
  };
}

/** Move a draft scope's tabs onto its new session scope (shells keep running). */
export function adoptTerminalDockScope(
  state: TerminalDockState,
  fromScope: string,
  toScope: string,
): TerminalDockState {
  const from = fromScope.trim();
  const to = toScope.trim();
  if (!from || !to || from === to) return state;
  const source = state.scopes[from];
  if (!source) return state;
  const destination = state.scopes[to];
  const scopes = { ...state.scopes };
  delete scopes[from];
  scopes[to] = destination
    ? {
        tabs: [...source.tabs, ...destination.tabs],
        activeTabId: source.activeTabId,
      }
    : source;
  return { ...state, scopes };
}

/** Select a tab and open the dock for its scope. */
export function selectTerminalDockTab(
  state: TerminalDockState,
  scope: string,
  tabId: string,
): TerminalDockState {
  const key = scope.trim();
  const scopeState = state.scopes[key];
  if (!key || !scopeState?.tabs.some((tab) => tab.tabId === tabId)) {
    return state;
  }
  if (state.open && scopeState.activeTabId === tabId) return state;
  return {
    ...state,
    open: true,
    scopes: {
      ...state.scopes,
      [key]: { ...scopeState, activeTabId: tabId },
    },
  };
}

/** Close one tab; removing its host unmounts the PTY. */
export function closeTerminalDockTab(
  state: TerminalDockState,
  scope: string,
  tabId: string,
): TerminalDockState {
  const key = scope.trim();
  const scopeState = state.scopes[key];
  if (!key || !scopeState) return state;
  const closedIndex = scopeState.tabs.findIndex((tab) => tab.tabId === tabId);
  if (closedIndex < 0) return state;

  const tabs = scopeState.tabs.filter((tab) => tab.tabId !== tabId);
  if (tabs.length === 0) {
    const scopes = { ...state.scopes };
    delete scopes[key];
    return { ...state, open: false, scopes };
  }

  const activeTabId =
    scopeState.activeTabId !== tabId
      ? scopeState.activeTabId
      : (scopeState.tabs[closedIndex + 1]?.tabId ??
        scopeState.tabs[closedIndex - 1]?.tabId ??
        tabs[0].tabId);
  return {
    ...state,
    scopes: {
      ...state.scopes,
      [key]: { tabs, activeTabId },
    },
  };
}

/** Hide the dock; tabs stay mounted so their shells keep running. */
export function closeTerminalDock(state: TerminalDockState): TerminalDockState {
  if (!state.open) return state;
  return { ...state, open: false };
}

/**
 * 判断焦点是否落在当前作用域可见的终端 dock 内：
 * 若焦点在某个终端宿主上，该宿主必须未隐藏且属于当前作用域（避免切会话后旧宿主残留焦点误关新终端）；
 * 若在 dock 标签栏/工具栏上，则要求 dock 本身处于打开状态。
 */
export function isTerminalDockElementFocused(
  dockRoot: Element | null,
  activeElement: Element | null,
  scope: string,
): boolean {
  if (
    !dockRoot ||
    !activeElement ||
    dockRoot.getAttribute("data-open") !== "true" ||
    !dockRoot.contains(activeElement)
  ) {
    return false;
  }
  const host = activeElement.closest("[data-terminal-dock-scope]");
  if (!host || !dockRoot.contains(host)) return true;
  return (
    !host.hasAttribute("hidden") &&
    host.getAttribute("data-terminal-dock-scope") === scope
  );
}

/**
 * ⌘W / Ctrl+W 关闭目标：仅当终端 dock 打开且焦点位于当前作用域 dock 内时，
 * 返回当前作用域的活动终端标签 id 以及关闭后是否应收起整个 aside。
 */
export function resolveFocusedTerminalDockClose(
  state: TerminalDockState,
  scope: string,
  isFocusInScope: boolean,
  hasOtherVisibleSideTabs: boolean,
): { tabId: string; collapseAside: boolean } | null {
  if (!state.open || !isFocusInScope) return null;
  const scopeState = state.scopes[scope.trim()];
  if (!scopeState?.activeTabId) return null;
  const remaining = scopeState.tabs.filter(
    (tab) => tab.tabId !== scopeState.activeTabId,
  ).length;
  return {
    tabId: scopeState.activeTabId,
    collapseAside: remaining === 0 && !hasOtherVisibleSideTabs,
  };
}

export function setTerminalDockHeight(
  state: TerminalDockState,
  height: number,
  maxPx?: number,
): TerminalDockState {
  const next = clampTerminalDockHeight(height, maxPx);
  if (next === state.height) return state;
  return { ...state, height: next };
}

/** Drop tabs for deleted chats (unmounting kills their PTYs). */
export function removeTerminalDockScopes(
  state: TerminalDockState,
  scopesToRemove: Iterable<string>,
  activeScope?: string,
): TerminalDockState {
  const doomed = new Set(
    Array.from(scopesToRemove, (scope) => scope.trim()).filter(Boolean),
  );
  if (!doomed.size) return state;
  const scopes = Object.fromEntries(
    Object.entries(state.scopes).filter(([key]) => !doomed.has(key)),
  );
  return Object.keys(scopes).length === Object.keys(state.scopes).length
    ? state
    : {
        ...state,
        open:
          activeScope && doomed.has(activeScope.trim()) ? false : state.open,
        scopes,
      };
}

/** Keep every tab's cwd/ssh metadata in sync without replacing its tab id. */
export function syncTerminalDockScopeMeta(
  state: TerminalDockState,
  scope: string,
  meta: TerminalDockHostMeta,
): TerminalDockState {
  const key = scope.trim();
  const existing = state.scopes[key];
  if (!existing) return state;
  const nextMeta = normalizeMeta(meta);
  let changed = false;
  const tabs = existing.tabs.map((tab) => {
    if (
      tab.projectPath === nextMeta.projectPath &&
      tab.sshAlias === nextMeta.sshAlias
    ) {
      return tab;
    }
    changed = true;
    return { ...tab, ...nextMeta };
  });
  if (!changed) return state;
  return {
    ...state,
    scopes: { ...state.scopes, [key]: { ...existing, tabs } },
  };
}
