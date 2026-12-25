/**
 * Side Workbench pure model — multi-kind tabs, picker catalog, open/close/activate.
 * No DOM / Tauri / i18n side effects. Plan and subagents are process-created only.
 *
 * Terminal tabs are app-level processes grouped by chat session: every terminal
 * stays in `tabs` (so it remains mounted and its PTY keeps running) while only
 * the tabs owned by the active session are shown in the strip.
 */

import { normalizeTerminalCwd } from "@/lib/sideTerminal";

export const SIDE_TABS_MAX = 24;

/** User-creatable kinds via empty state / `+` picker. */
export type SidePickerKind =
  | "file"
  | "browser"
  | "terminal"
  | "tasks"
  | "review"
  | "skills";

/** All tab kinds including process-only plan. */
export type SideTabKind = SidePickerKind | "plan" | "subagents";

export type SideTab =
  | {
      id: string;
      kind: "file";
      path?: string;
      name: string;
      /** 1-based line from path:line open (soft-fail if out of range). */
      line?: number | null;
      column?: number | null;
    }
  | {
      id: string;
      kind: "browser";
      url?: string;
      title?: string;
      name: string;
      /** Exact host label for popup tabs that already exist natively. */
      webviewLabel?: string;
    }
  | {
      id: string;
      kind: "terminal";
      /**
       * Chat-session scope that owns this shell ({@link terminalScopeKey}).
       * Missing on legacy tabs, which stay visible in every scope.
       */
      ownerKey?: string;
      name: string;
    }
  | { id: string; kind: "review"; name: string }
  | { id: string; kind: "skills"; name: string }
  | { id: string; kind: "tasks"; name: string }
  | { id: string; kind: "plan"; planRef?: string; name: string }
  | { id: string; kind: "subagents"; name: string };

export type SideWorkbenchState = {
  tabs: SideTab[];
  activeId: string | null;
  /** File tree visible inside files workspace (Phase 1). */
  treeVisible: boolean;
  /** Expand side workbench into chat area. */
  expanded: boolean;
  /** Secondary tab shown beside the active one in the dynamic split layout. */
  splitId?: string | null;
};

/**
 * Kinds the dynamic split layout may squeeze. Browser webviews break when
 * squeezed and terminal/subagent views own persistent full-pane hosts, so they
 * always stay solo.
 */
const SIDE_SPLIT_KINDS: readonly SideTabKind[] = [
  "file",
  "review",
  "plan",
  "tasks",
  "skills",
];

/** True when `tab` may share the side pane with another panel. */
export function isSideTabSplittable(
  tab: Pick<SideTab, "kind"> | null | undefined,
): boolean {
  return !!tab && SIDE_SPLIT_KINDS.includes(tab.kind);
}

function splitPairValid(a: SideTab, b: SideTab): boolean {
  if (a.id === b.id) return false;
  if (!isSideTabSplittable(a) || !isSideTabSplittable(b)) return false;
  // All file tabs share one FilesWorkspace editor instance; one file pane max.
  if (a.kind === "file" && b.kind === "file") return false;
  return true;
}

/** The secondary tab that is actually shown beside the active tab, or null. */
export function resolveSideSplitTab(
  state: SideWorkbenchState,
  scope?: string,
): SideTab | null {
  const splitId = state.splitId ?? null;
  if (!splitId) return null;
  const active = activeSideTab(state);
  const split = state.tabs.find((t) => t.id === splitId) ?? null;
  if (!active || !split) return null;
  if (scope && !isSideTabVisibleInScope(split, scope)) return null;
  return splitPairValid(active, split) ? split : null;
}

/** Tabs that can be placed beside the active tab right now. */
export function sideSplitCandidates(
  state: SideWorkbenchState,
  scope?: string,
): SideTab[] {
  const active = activeSideTab(state);
  if (!active || !isSideTabSplittable(active)) return [];
  return visibleSideTabs(state.tabs, scope).filter(
    (tab) => tab.id !== active.id && splitPairValid(active, tab),
  );
}

/** Open `tabId` beside the active tab, or close the split with `null`. */
export function setSideSplitTab(
  state: SideWorkbenchState,
  tabId: string | null,
  scope?: string,
): SideWorkbenchState {
  const nextId = (tabId ?? "").trim() || null;
  const current = state.splitId ?? null;
  if (!nextId) {
    return current ? { ...state, splitId: null } : state;
  }
  const active = activeSideTab(state);
  const split = state.tabs.find((t) => t.id === nextId) ?? null;
  if (!active || !split || !splitPairValid(active, split)) return state;
  if (scope && !isSideTabVisibleInScope(split, scope)) return state;
  if (current === nextId) return state;
  return { ...state, splitId: nextId };
}

export function clearSideSplit(state: SideWorkbenchState): SideWorkbenchState {
  return (state.splitId ?? null) ? { ...state, splitId: null } : state;
}

/** Drop a stale/incompatible split reference after tabs or active changed. */
function reconcileSideSplit<T extends SideWorkbenchState>(state: T): T {
  const current = state.splitId ?? null;
  if (!current) return state;
  const active = activeSideTab(state);
  const split = state.tabs.find((t) => t.id === current) ?? null;
  if (!active || !split || !splitPairValid(active, split)) {
    return { ...state, splitId: null } as T;
  }
  return state;
}

/**
 * Terminal tabs own a host PTY and span projects (process lifetime, not
 * session lifetime). They stay mounted across project switches and must not
 * be dropped to make room for a cheaper project-scoped tab.
 */
export function isSideWorkbenchGlobalTab(tab: SideTab): boolean {
  return tab.kind === "terminal";
}

/** Terminal scope key owned by one chat session. */
export function sessionTerminalScopeKey(sessionId: string): string {
  return `session:${sessionId.trim()}`;
}

/**
 * Scope key for terminal tabs: one group per open chat session, with drafts
 * (no session row yet) grouped per project path.
 */
export function terminalScopeKey(opts: {
  sessionId?: string | null;
  projectPath?: string | null;
}): string {
  const sessionId = (opts.sessionId ?? "").trim();
  if (sessionId) return sessionTerminalScopeKey(sessionId);
  return `draft:${normalizeTerminalCwd(opts.projectPath)}`;
}

/**
 * Visible in the strip for `scope`: every project-scoped tab, plus terminals
 * owned by that session (legacy terminals without an owner stay visible).
 */
export function isSideTabVisibleInScope(
  tab: SideTab,
  scope: string | undefined,
): boolean {
  if (tab.kind !== "terminal") return true;
  if (!scope) return true;
  return !tab.ownerKey || tab.ownerKey === scope;
}

export function visibleSideTabs(
  tabs: readonly SideTab[],
  scope: string | undefined,
): SideTab[] {
  return tabs.filter((tab) => isSideTabVisibleInScope(tab, scope));
}

/** Terminals of other sessions: kept in state (mounted) but hidden. */
export function hiddenSideTabs(
  tabs: readonly SideTab[],
  scope: string | undefined,
): SideTab[] {
  return tabs.filter((tab) => !isSideTabVisibleInScope(tab, scope));
}

/**
 * Keep the active tab inside `scope` after a session change. Prefers the
 * scope's own terminal, then the first visible tab; no-op when already valid.
 */
export function focusSideWorkbenchScope(
  state: SideWorkbenchState,
  scope: string,
): SideWorkbenchState {
  const visible = visibleSideTabs(state.tabs, scope);
  const activeVisible =
    !!state.activeId && visible.some((t) => t.id === state.activeId);
  if (activeVisible) return state;
  const ownTerminal = visible.find((t) => t.kind === "terminal");
  const nextActive = ownTerminal?.id ?? visible[0]?.id ?? null;
  if (nextActive === state.activeId) return state;
  return reconcileSideSplit({ ...state, activeId: nextActive });
}

/**
 * Move terminals from a draft scope onto the session that the draft turned
 * into, so a shell opened before the first send stays on screen afterwards.
 */
export function adoptTerminalOwner(
  state: SideWorkbenchState,
  fromScope: string,
  toScope: string,
): SideWorkbenchState {
  if (!fromScope || !toScope || fromScope === toScope) return state;
  let changed = false;
  const tabs = state.tabs.map((tab) => {
    if (tab.kind !== "terminal" || tab.ownerKey !== fromScope) return tab;
    changed = true;
    return { ...tab, ownerKey: toScope };
  });
  return changed ? { ...state, tabs } : state;
}

/**
 * Close every terminal owned by the given sessions. Deleting/archiving a chat
 * ends that chat's lifetime, so its shells must go with it (removing the tab
 * unmounts the terminal, which kills the PTY). Project-scoped tabs and other
 * sessions' terminals are untouched.
 */
export function closeSessionTerminalTabs(
  state: SideWorkbenchState,
  sessionIds: Iterable<string>,
): SideWorkbenchState {
  const doomed = new Set<string>();
  for (const id of sessionIds) {
    const sid = (id ?? "").trim();
    if (sid) doomed.add(sessionTerminalScopeKey(sid));
  }
  if (!doomed.size) return state;
  const tabs = state.tabs.filter(
    (tab) => !(tab.kind === "terminal" && !!tab.ownerKey && doomed.has(tab.ownerKey)),
  );
  if (tabs.length === state.tabs.length) return state;
  const activeId = tabs.some((t) => t.id === state.activeId)
    ? state.activeId
    : (tabs[0]?.id ?? null);
  return { ...state, tabs, activeId };
}

export type SidePickerOption = {
  kind: SidePickerKind;
  /** i18n key for label */
  labelKey: string;
  /** Optional shortcut display key (i18n or raw chord) */
  shortcutKey?: string;
};

export type CreateSideTabMeta = {
  id?: string;
  name?: string;
  path?: string;
  url?: string;
  title?: string;
  planRef?: string;
  /** Owning chat-session scope for a terminal tab. */
  ownerKey?: string;
  /** 1-based line for file path:line open. */
  line?: number | null;
  column?: number | null;
};

export type OpenSideTabResult = SideWorkbenchState & {
  activeId: string;
  created: boolean;
  droppedIds: string[];
};

/**
 * Catalog shortcut id per picker kind (wired in App global keydown).
 * Display chords come from the shortcut registry (defaults + remaps).
 */
export const SIDE_PICKER_SHORTCUT_IDS = {
  file: "sideFiles",
  browser: "sideBrowser",
  terminal: "sideTerminal",
  tasks: "sideTasks",
} as const;

type SidePickerShortcutId =
  (typeof SIDE_PICKER_SHORTCUT_IDS)[keyof typeof SIDE_PICKER_SHORTCUT_IDS];

/** Picker kind each side shortcut opens (inverse of {@link SIDE_PICKER_SHORTCUT_IDS}). */
export const SIDE_PICKER_KIND_BY_SHORTCUT: Record<SidePickerShortcutId, SidePickerKind> = {
  sideFiles: "file",
  sideBrowser: "browser",
  sideTerminal: "terminal",
  sideTasks: "tasks",
};

const PICKER_BASE: SidePickerOption[] = [
  {
    kind: "file",
    labelKey: "side.picker.file",
    shortcutKey: "side.picker.fileShortcut",
  },
  {
    kind: "browser",
    labelKey: "side.picker.browser",
  },
  {
    kind: "terminal",
    labelKey: "side.picker.terminal",
  },
  {
    kind: "tasks",
    labelKey: "side.picker.tasks",
    shortcutKey: "side.picker.tasksShortcut",
  },
  {
    kind: "skills",
    labelKey: "side.picker.skills",
  },
  {
    kind: "review",
    labelKey: "side.picker.review",
  },
];

/** Kinds never offered in empty state / `+` menus. */
export const SIDE_PICKER_EXCLUDED: readonly SideTabKind[] = ["plan", "subagents"];

export function emptySideWorkbenchState(): SideWorkbenchState {
  return {
    tabs: [],
    activeId: null,
    // File preview is full-width. Picker「文件」/ env jump still reveal the tree.
    treeVisible: false,
    expanded: false,
    splitId: null,
  };
}

/**
 * Picker options for empty state and `+` menu.
 * Review only when `isGitProject`; never includes plan or side-chat.
 */
export function sidePickerOptions(opts: {
  isGitProject: boolean;
}): SidePickerOption[] {
  return PICKER_BASE.filter((o) => {
    if (o.kind === "review") return !!opts.isGitProject;
    return true;
  });
}

/** True when kind may be created from the user picker. */
export function isPickerCreatableKind(
  kind: SideTabKind,
  opts: { isGitProject: boolean },
): boolean {
  if (kind === "plan" || kind === "subagents") return false;
  if (kind === "review") return !!opts.isGitProject;
  return (
    kind === "file" ||
    kind === "browser" ||
    kind === "terminal" ||
    kind === "tasks" ||
    kind === "skills"
  );
}

function newTabId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return `side_${c.randomUUID()}`;
  }
  return `side_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function clampMax(max: number | undefined): number {
  if (max == null || !Number.isFinite(max)) return SIDE_TABS_MAX;
  return Math.max(1, Math.floor(max));
}

/**
 * Oldest project-scoped tab (reverse index because the tail holds the oldest).
 * Returns -1 when every tab is a terminal: a shell is never dropped silently —
 * the visible strip may exceed the cap instead of killing a running process.
 */
function dropIndexForCap(tabs: readonly SideTab[]): number {
  for (let i = tabs.length - 1; i >= 0; i -= 1) {
    if (!isSideWorkbenchGlobalTab(tabs[i]!)) return i;
  }
  return -1;
}

function countVisibleTabs(
  tabs: readonly SideTab[],
  scope: string | undefined,
): number {
  if (!scope) return tabs.length;
  return visibleSideTabs(tabs, scope).length;
}

/**
 * Default tab chip labels are **i18n keys** (not English prose).
 * UI resolves via `createT` / `resolveSideTabLabel`. Custom path/title
 * names stay as plain display strings.
 */
export const SIDE_TAB_DEFAULT_NAME_KEYS: Record<SideTabKind, string> = {
  file: "side.tab.file",
  browser: "side.tab.browser",
  terminal: "side.tab.terminal",
  review: "side.tab.review",
  skills: "side.tab.skills",
  tasks: "side.tab.tasks",
  plan: "side.tab.plan",
  subagents: "side.tab.subagents",
};

/** True when `name` is a Side Workbench i18n label key (not a path/title). */
export function isSideTabNameKey(name: string): boolean {
  const n = (name || "").trim();
  return n.startsWith("side.tab.") || n.startsWith("side.picker.");
}

/** Pathless picker「文件」chip — not a real preview target. */
export function isPlaceholderFileTab(tab: SideTab): boolean {
  return tab.kind === "file" && !(tab.path || "").trim();
}

function dropPlaceholderFileTabs(
  tabs: SideTab[],
  keepId?: string,
): SideTab[] {
  return tabs.filter((t) => !isPlaceholderFileTab(t) || t.id === keepId);
}

function defaultName(kind: SideTabKind, meta?: CreateSideTabMeta): string {
  if (meta?.name?.trim()) return meta.name.trim();
  if (kind === "file" && meta?.path) {
    const parts = meta.path.replace(/\\/g, "/").split("/");
    return parts[parts.length - 1] || meta.path;
  }
  if (kind === "browser") {
    const titled = meta?.title?.trim() || meta?.url?.trim();
    if (titled) return titled;
  }
  return SIDE_TAB_DEFAULT_NAME_KEYS[kind];
}

function buildTab(kind: SideTabKind, meta?: CreateSideTabMeta): SideTab {
  const id = meta?.id || newTabId();
  const name = defaultName(kind, meta);
  switch (kind) {
    case "file":
      return {
        id,
        kind,
        path: meta?.path,
        name,
        line: meta?.line ?? null,
        column: meta?.column ?? null,
      };
    case "browser":
      return {
        id,
        kind,
        url: meta?.url,
        title: meta?.title,
        name,
      };
    case "terminal":
      return {
        id,
        kind,
        ownerKey: meta?.ownerKey?.trim() || undefined,
        name,
      };
    case "review":
      return { id, kind, name };
    case "skills":
      return { id, kind, name };
    case "tasks":
      return { id, kind, name };
    case "plan":
      return { id, kind, planRef: meta?.planRef, name };
    case "subagents":
      return { id, kind, name };
  }
}

/**
 * Create or focus a tab of the given kind.
 * - file: dedupe by path when path provided
 * - browser: dedupe by url when url provided
 * - review / plan / skills / tasks: single instance (focus existing)
 * - terminal: **always create a new tab** unless meta.id matches an existing
 *   tab (shortcut / picker = new shell; never focus-reuse another terminal)
 */
export function openSideTab(
  state: SideWorkbenchState,
  kind: SideTabKind,
  meta?: CreateSideTabMeta,
  max: number = SIDE_TABS_MAX,
  scope?: string,
): OpenSideTabResult {
  const tabs = Array.isArray(state.tabs) ? state.tabs : [];
  const cap = clampMax(max);

  let existingIdx = -1;
  if (meta?.id) {
    existingIdx = tabs.findIndex((t) => t.id === meta.id);
  }
  if (existingIdx < 0 && kind === "file" && meta?.path) {
    const p = meta.path.trim().replace(/\\/g, "/");
    existingIdx = tabs.findIndex(
      (t) =>
        t.kind === "file" &&
        (t.path || "").trim().replace(/\\/g, "/") === p,
    );
    // Consume the empty「文件」workspace chip instead of leaving it beside
    // the real file (clicking that chip has no path and feels frozen).
    if (existingIdx < 0) {
      existingIdx = tabs.findIndex(isPlaceholderFileTab);
    }
  }
  if (existingIdx < 0 && kind === "browser" && meta?.url) {
    const u = meta.url.trim().replace(/\/+$/, "");
    existingIdx = tabs.findIndex(
      (t) =>
        t.kind === "browser" &&
        (t.url || "").trim().replace(/\/+$/, "") === u,
    );
  }
  if (
    existingIdx < 0 &&
    (kind === "review" ||
      kind === "plan" ||
      kind === "skills" ||
      kind === "tasks" ||
      kind === "subagents")
  ) {
    existingIdx = tabs.findIndex((t) => t.kind === kind);
  }
  // Picker「文件」: reuse a placeholder, or focus an already-open file tab.
  // Never mint a second pathless chip next to Cargo.lock / etc.
  if (existingIdx < 0 && kind === "file" && !meta?.path?.trim()) {
    existingIdx = tabs.findIndex(isPlaceholderFileTab);
    if (existingIdx < 0) {
      existingIdx = tabs.findIndex((t) => t.kind === "file");
    }
  }

  if (existingIdx >= 0) {
    const hit = tabs[existingIdx]!;
    // Refresh path:line focus when re-opening the same file citation.
    const refreshed: SideTab =
      hit.kind === "file" && kind === "file"
        ? {
            ...hit,
            line: meta?.line ?? null,
            column: meta?.column ?? null,
            name: meta?.name?.trim() || hit.name,
            path: meta?.path?.trim() || hit.path,
          }
        : hit;
    const rest = tabs.filter((_, i) => i !== existingIdx);
    const keepPlaceholder = isPlaceholderFileTab(refreshed);
    const nextTabs = dropPlaceholderFileTabs(
      [refreshed, ...rest],
      keepPlaceholder ? refreshed.id : undefined,
    );
    return reconcileSideSplit({
      ...state,
      tabs: nextTabs,
      activeId: refreshed.id,
      created: false,
      droppedIds: [],
    });
  }

  const tab = buildTab(kind, meta);
  const keepNewPlaceholder = isPlaceholderFileTab(tab);
  let next = dropPlaceholderFileTabs(
    [tab, ...tabs],
    keepNewPlaceholder ? tab.id : undefined,
  );
  const droppedIds: string[] = [];
  while (countVisibleTabs(next, scope) > cap) {
    const dropIdx = dropIndexForCap(next);
    if (dropIdx < 0) break;
    droppedIds.push(next[dropIdx]!.id);
    next = [...next.slice(0, dropIdx), ...next.slice(dropIdx + 1)];
  }
  return reconcileSideSplit({
    ...state,
    tabs: next,
    activeId: tab.id,
    created: true,
    droppedIds,
  });
}

/** Open from picker — rejects non-creatable kinds. */
export function openSideTabFromPicker(
  state: SideWorkbenchState,
  kind: SideTabKind,
  opts: { isGitProject: boolean },
  meta?: CreateSideTabMeta,
  scope?: string,
): OpenSideTabResult | SideWorkbenchState {
  if (!isPickerCreatableKind(kind, opts)) {
    return state;
  }
  const next = openSideTab(state, kind, meta, SIDE_TABS_MAX, scope);
  // Picking「文件」always reveals the tree — hiding it is a later toggle.
  if (kind === "file") {
    return { ...next, treeVisible: true };
  }
  return next;
}

export function closeSideTab(
  state: SideWorkbenchState,
  tabId: string,
): SideWorkbenchState {
  const tabs = state.tabs.filter((t) => t.id !== tabId);
  if (tabs.length === state.tabs.length) return state;
  let activeId = state.activeId;
  let splitId = state.splitId ?? null;
  if (splitId === tabId) splitId = null;
  if (activeId === tabId) {
    if (splitId && tabs.some((t) => t.id === splitId)) {
      // Closing the left pane promotes the right pane instead of flashing
      // some unrelated first tab.
      activeId = splitId;
      splitId = null;
    } else {
      activeId = tabs[0]?.id ?? null;
    }
  }
  return reconcileSideSplit({ ...state, tabs, activeId, splitId });
}

/**
 * Close the active side tab (falls back to the first tab).
 * No-op when the strip is empty.
 */
export function closeActiveSideTab(
  state: SideWorkbenchState,
): SideWorkbenchState {
  const id = state.activeId ?? state.tabs[0]?.id;
  if (!id) return state;
  return closeSideTab(state, id);
}

/**
 * What Close / ⌘W should do next for the side workbench strip.
 * - `side-tab` — close that tab id (active, or first when active is missing)
 * - `window` — fall through to window close (empty strip or collapsed aside)
 *
 * Collapsed leftover tabs must not steal ⌘W from the window.
 */
export type SideStripCloseTarget =
  | { kind: "side-tab"; tabId: string }
  | { kind: "window" };

export type SideStripCloseOpts = {
  /** When true, side chrome is hidden — never prefer leftover strip tabs. */
  asideCollapsed?: boolean;
  /** Active chat-session scope; terminals of other sessions are not closable. */
  scope?: string;
  /**
   * Optional dirty side-tab ids. When the chosen tab is dirty, callers should
   * confirm discard before applying the close (middle-click / × / ⌘W share this).
   */
  dirtyTabIds?: ReadonlySet<string> | readonly string[];
};

function dirtySideTabIdSet(
  dirtyTabIds?: SideStripCloseOpts["dirtyTabIds"],
): ReadonlySet<string> | null {
  if (!dirtyTabIds) return null;
  if (dirtyTabIds instanceof Set) return dirtyTabIds;
  return new Set(dirtyTabIds);
}

function isDirtySideTabId(
  tabId: string,
  dirtyTabIds?: SideStripCloseOpts["dirtyTabIds"],
): boolean {
  const set = dirtySideTabIdSet(dirtyTabIds);
  return set ? set.has(tabId) : false;
}

/**
 * Pure decision: close active side tab vs fall through to window close.
 * Does not mutate state — pair with {@link applySideStripClose} or
 * {@link closeSideTab} after any discard confirm.
 */
export function resolveSideStripCloseTarget(
  state: Pick<SideWorkbenchState, "tabs" | "activeId">,
  opts?: SideStripCloseOpts,
): SideStripCloseTarget {
  if (opts?.asideCollapsed) return { kind: "window" };
  const tabs = visibleSideTabs(state.tabs, opts?.scope);
  if (!tabs.length) return { kind: "window" };
  const tabId = state.activeId ?? tabs[0]?.id;
  if (!tabId) return { kind: "window" };
  // Guard: activeId can lag behind a removed tab — fall back to first strip entry.
  if (!tabs.some((t) => t.id === tabId)) {
    const first = tabs[0]?.id;
    if (!first) return { kind: "window" };
    return { kind: "side-tab", tabId: first };
  }
  return { kind: "side-tab", tabId };
}

/**
 * Whether closing `tabId` (× / middle-click / ⌘W) needs an unsaved-discard prompt.
 */
export function sideTabCloseNeedsConfirm(
  tabId: string,
  opts?: Pick<SideStripCloseOpts, "dirtyTabIds">,
): boolean {
  return isDirtySideTabId(tabId, opts?.dirtyTabIds);
}

/**
 * Apply browser-like Close / ⌘W against the strip.
 * Returns next state and whether the host should close the window instead.
 * Does **not** auto-discard dirty tabs — when `dirtyTabIds` marks the target,
 * returns the prior state with `needsConfirm: true` and no mutation.
 */
export function applySideStripClose(
  state: SideWorkbenchState,
  opts?: SideStripCloseOpts,
): {
  state: SideWorkbenchState;
  closeWindow: boolean;
  closedTabId: string | null;
  needsConfirm: boolean;
} {
  const target = resolveSideStripCloseTarget(state, opts);
  if (target.kind === "window") {
    return {
      state,
      closeWindow: true,
      closedTabId: null,
      needsConfirm: false,
    };
  }
  if (isDirtySideTabId(target.tabId, opts?.dirtyTabIds)) {
    return {
      state,
      closeWindow: false,
      closedTabId: target.tabId,
      needsConfirm: true,
    };
  }
  const next = closeSideTab(state, target.tabId);
  return {
    state: next,
    closeWindow: false,
    closedTabId: target.tabId,
    needsConfirm: false,
  };
}

/**
 * ⌘W / Ctrl+W — close the active side tab when the strip has tabs
 * (browser-style; empty strip leaves the chord for window close).
 */
export function isCloseSideTabChord(e: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return false;
  return e.key === "w" || e.key === "W";
}

/**
 * Middle mouse button (button === 1) on a tab chip — browser-style close.
 */
export function isSideTabMiddleClick(e: {
  button: number;
}): boolean {
  return e.button === 1;
}

/**
 * Keep only `tabId`; close every other visible tab. Terminals of other chat
 * sessions stay in state (hidden) so their PTYs keep running.
 * No-op when tab missing or already alone.
 */
export function closeOtherSideTabs(
  state: SideWorkbenchState,
  tabId: string,
  scope?: string,
): SideWorkbenchState {
  const hit = state.tabs.find((t) => t.id === tabId);
  if (!hit) return state;
  const visible = visibleSideTabs(state.tabs, scope);
  if (visible.length <= 1) {
    return state.activeId === tabId ? state : { ...state, activeId: tabId };
  }
  return reconcileSideSplit({
    ...state,
    tabs: [hit, ...hiddenSideTabs(state.tabs, scope)],
    activeId: tabId,
  });
}

export type BulkCloseAction = "others" | "all" | "left" | "right";

/**
 * Plan Close Others / All / Left / Right. `dirtyClosing` is the subset of
 * tabs that would be discarded while marked dirty (caller confirms).
 */
export function planBulkClose(
  state: SideWorkbenchState,
  action: BulkCloseAction,
  targetId: string,
  dirtyTabIds: readonly string[] = [],
  scope?: string,
): { next: SideWorkbenchState; dirtyClosing: SideTab[] } {
  let next: SideWorkbenchState;
  switch (action) {
    case "others":
      next = closeOtherSideTabs(state, targetId, scope);
      break;
    case "all":
      next = closeAllSideTabs(state, scope);
      break;
    case "left":
      next = closeSideTabsToLeft(state, targetId, scope);
      break;
    case "right":
      next = closeSideTabsToRight(state, targetId, scope);
      break;
  }
  const remaining = new Set(next.tabs.map((t) => t.id));
  const dirty = new Set(dirtyTabIds);
  const dirtyClosing = state.tabs.filter(
    (t) => !remaining.has(t.id) && dirty.has(t.id),
  );
  return { next, dirtyClosing };
}

/** Close every visible tab (hidden terminals of other sessions are kept). */
export function closeAllSideTabs(
  state: SideWorkbenchState,
  scope?: string,
): SideWorkbenchState {
  const hidden = hiddenSideTabs(state.tabs, scope);
  if (!hidden.length) {
    if (state.tabs.length === 0 && state.activeId == null && !state.splitId) {
      return state;
    }
    return reconcileSideSplit({ ...state, tabs: [], activeId: null });
  }
  return reconcileSideSplit({ ...state, tabs: hidden, activeId: null });
}

/**
 * Close all visible tabs strictly to the left of `tabId` in strip order
 * (lower index = left in the tab bar). Hidden terminals are preserved.
 */
export function closeSideTabsToLeft(
  state: SideWorkbenchState,
  tabId: string,
  scope?: string,
): SideWorkbenchState {
  const visible = visibleSideTabs(state.tabs, scope);
  const idx = visible.findIndex((t) => t.id === tabId);
  if (idx <= 0) return state;
  return rebindActiveAfterClose(state, [
    ...visible.slice(idx),
    ...hiddenSideTabs(state.tabs, scope),
  ], tabId);
}

/**
 * Close all visible tabs strictly to the right of `tabId` in strip order
 * (higher index = right in the tab bar). Hidden terminals are preserved.
 */
export function closeSideTabsToRight(
  state: SideWorkbenchState,
  tabId: string,
  scope?: string,
): SideWorkbenchState {
  const visible = visibleSideTabs(state.tabs, scope);
  const idx = visible.findIndex((t) => t.id === tabId);
  if (idx < 0 || idx >= visible.length - 1) return state;
  return rebindActiveAfterClose(state, [
    ...visible.slice(0, idx + 1),
    ...hiddenSideTabs(state.tabs, scope),
  ], tabId);
}

/** Prefer `preferredId` when still present; otherwise first remaining / null. */
function rebindActiveAfterClose(
  state: SideWorkbenchState,
  tabs: SideTab[],
  preferredId: string,
): SideWorkbenchState {
  let activeId = state.activeId;
  if (!tabs.some((t) => t.id === activeId)) {
    activeId = tabs.some((t) => t.id === preferredId)
      ? preferredId
      : (tabs[0]?.id ?? null);
  }
  return reconcileSideSplit({ ...state, tabs, activeId });
}

/** True for POSIX/Windows absolute filesystem paths (not bare filenames). */
export function isFsAbsolutePath(p: string): boolean {
  const s = (p || "").trim();
  if (!s) return false;
  if (s.startsWith("/")) return true;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  if (s.startsWith("\\\\")) return true;
  return false;
}

/** Join project root + relative path using the root's path style. */
export function joinProjectPath(projectRoot: string, relative: string): string {
  const root = projectRoot.replace(/[/\\]+$/, "");
  const rel = relative.replace(/^[/\\]+/, "");
  if (!root) return rel;
  if (!rel) return root;
  const useWin = /\\/.test(root) || /^[A-Za-z]:/.test(root);
  if (useWin) {
    return `${root}\\${rel.replace(/\//g, "\\")}`;
  }
  return `${root.replace(/\\/g, "/")}/${rel.replace(/\\/g, "/")}`;
}

/**
 * Absolute filesystem path for “复制路径” — **file preview tabs only**.
 * - Requires `kind === "file"` and a non-empty `path` (never `name`/basename).
 * - Absolute paths returned as stored.
 * - Relative paths resolved against `projectRoot`; without root → null
 *   (do not copy a bare relative segment or filename).
 * - Browser / terminal / review / plan → null (menu item hidden).
 */
export function sideTabCopyPath(
  tab: SideTab,
  projectRoot?: string | null,
): string | null {
  if (tab.kind !== "file") return null;
  const p = (tab.path || "").trim();
  if (!p) return null;
  if (isFsAbsolutePath(p)) return p;
  const root = (projectRoot || "").trim();
  if (!root) return null;
  return joinProjectPath(root, p);
}

/** @deprecated Use {@link sideTabCopyPath} (file absolute only). */
export function sideTabCopyText(
  tab: SideTab,
  projectRoot?: string | null,
): string | null {
  return sideTabCopyPath(tab, projectRoot);
}

/** Whether the tab bar has any neighbor left/right of `tabId`. */
export function sideTabNeighborFlags(
  tabs: SideTab[],
  tabId: string,
): { hasLeft: boolean; hasRight: boolean; hasOthers: boolean } {
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) {
    return { hasLeft: false, hasRight: false, hasOthers: false };
  }
  return {
    hasLeft: idx > 0,
    hasRight: idx < tabs.length - 1,
    hasOthers: tabs.length > 1,
  };
}

export function setActiveSideTab(
  state: SideWorkbenchState,
  tabId: string,
): SideWorkbenchState {
  const hit = state.tabs.find((t) => t.id === tabId);
  if (!hit) return state;
  if (state.activeId === tabId) return state;
  const splitId = state.splitId ?? null;
  const split = splitId
    ? (state.tabs.find((t) => t.id === splitId) ?? null)
    : null;
  // Clicking the split (right) tab promotes it to primary and moves the old
  // primary to the right, so both panes stay one click apart.
  if (splitId && splitId === tabId) {
    const prev = activeSideTab(state);
    if (prev && splitPairValid(prev, hit)) {
      return { ...state, activeId: tabId, splitId: prev.id };
    }
  }
  // File pane on the right + choosing another file tab replaces the file pane
  // instead of closing the split (two file tabs cannot share one editor).
  if (split && split.kind === "file" && hit.kind === "file") {
    return { ...state, splitId: hit.id };
  }
  return reconcileSideSplit({ ...state, activeId: tabId });
}

export function setSideExpanded(
  state: SideWorkbenchState,
  expanded: boolean,
): SideWorkbenchState {
  if (state.expanded === expanded) return state;
  return { ...state, expanded };
}

export function toggleSideExpanded(
  state: SideWorkbenchState,
): SideWorkbenchState {
  return setSideExpanded(state, !state.expanded);
}

export function setTreeVisible(
  state: SideWorkbenchState,
  treeVisible: boolean,
): SideWorkbenchState {
  if (state.treeVisible === treeVisible) return state;
  return { ...state, treeVisible };
}

export function activeSideTab(
  state: SideWorkbenchState,
): SideTab | null {
  if (!state.activeId) return null;
  return state.tabs.find((t) => t.id === state.activeId) ?? null;
}

/**
 * Raw chip label (may be an i18n key). Prefer {@link resolveSideTabLabel}
 * in UI so keys become localized strings.
 */
export function sideTabLabel(tab: SideTab): string {
  return (tab.name || SIDE_TAB_DEFAULT_NAME_KEYS[tab.kind] || tab.kind).trim();
}

/**
 * Localize tab chip text. Pass `tr` from createT(locale).
 * Path/title custom names pass through unchanged.
 */
export function resolveSideTabLabel(
  tab: SideTab,
  tr: (key: string) => string,
): string {
  const raw = sideTabLabel(tab);
  if (isSideTabNameKey(raw)) return tr(raw);
  return raw;
}

/** Whether env「变更」may jump to review (git-only). */
export function envReviewJumpEnabled(isGitProject: boolean): boolean {
  return !!isGitProject;
}
