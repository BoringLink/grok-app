/**
 * Worktree collection progress store (session archive / delete).
 *
 * The host broadcasts `started` on `worktree://collected` before slow agent /
 * PTY / git teardown and one `finished` per candidate afterwards. Pure reducer
 * logic lives apart from timers and host I/O so pairing, timeout and silent
 * reason rules are unit-testable without React or Tauri.
 */

import {
  pathsEqual,
  type WorktreeCollectEvent,
} from "@/lib/gitWorktree";

/** Frontend safety net: clear a stuck collection after 30s and tell the user. */
export const WORKTREE_COLLECT_TIMEOUT_MS = 30_000;
/** Brief completion feedback auto-dismiss duration. */
export const WORKTREE_COLLECT_DONE_VISIBLE_MS = 2_500;

export type WorktreeCollectOutcomeKind = "removed" | "failed" | "timeout";

export type WorktreeCollectOutcome = {
  /** Monotonic sequence so consumers can deduplicate one-shot notifications. */
  seq: number;
  kind: WorktreeCollectOutcomeKind;
  path: string | null;
  reason: string | null;
  detail: string | null;
};

export type InFlightWorktreeCollect = {
  /** Key `${collectId}::${normalizedPath}`. */
  key: string;
  collectId: string;
  path: string;
  sessionIds: string[];
  startedAt: number;
  total: number;
};

export type WorktreeCollectState = {
  items: Record<string, InFlightWorktreeCollect>;
  revision: number;
  /** Latest settled outcome since the last clear; drives brief feedback. */
  outcome: WorktreeCollectOutcome | null;
  /** Totals of the batch that just finished (for "Worktree collected" count). */
  lastBatch: { removedCount: number; failedCount: number } | null;
};

export type WorktreeCollectStateSnapshot = {
  revision: number;
  items: InFlightWorktreeCollect[];
  activeCount: number;
  /** Sum of batch totals for distinct active batches (for "1/2" labels). */
  batchTotal: number;
  /** Completed in current active batches (`batchTotal - activeCount`). */
  batchDone: number;
  busyPaths: string[];
  outcome: WorktreeCollectOutcome | null;
  lastBatch: { removedCount: number; failedCount: number } | null;
};

export const WORKTREE_COLLECT_INITIAL_STATE: WorktreeCollectState = {
  items: {},
  revision: 0,
  outcome: null,
  lastBatch: null,
};

export type WorktreeCollectReducerEvent =
  | { type: "host"; event: WorktreeCollectEvent; now: number }
  | { type: "active-snapshot"; events: WorktreeCollectEvent[]; now: number; requestedAt?: number }
  | { type: "expire"; keys: string[] }
  | { type: "dismiss-outcome" };

/** Reasons that mean nothing was collectable — never show a toast for them. */
const SILENT_REASONS = new Set([
  "none",
  "shared",
  "not-a-worktree",
  "main",
  "unmanaged",
]);

export function isSilentWorktreeCollectReason(
  reason: string | null | undefined,
): boolean {
  return !reason || SILENT_REASONS.has(reason);
}

export function isWorktreeCollectFailure(event: WorktreeCollectEvent): boolean {
  if (event.removed) return false;
  return !isSilentWorktreeCollectReason(event.reason);
}

export function isWorktreeCollectFinishedEvent(
  event: WorktreeCollectEvent,
): boolean {
  return event.phase !== "started";
}

export function isWorktreeCollectStartedEvent(
  event: WorktreeCollectEvent,
): boolean {
  return event.phase === "started";
}

/**
 * Pure helper: classify what feedback a finished host event deserves.
 */
export function classifyWorktreeCollectOutcome(
  event: WorktreeCollectEvent,
): WorktreeCollectOutcomeKind | "silent" {
  if (event.removed) return "removed";
  if (isWorktreeCollectFailure(event)) return "failed";
  return "silent";
}

function collectItemKey(collectId: string, path: string): string {
  return `${collectId}::${path.trim().toLowerCase()}`;
}

function makeItem(
  event: WorktreeCollectEvent,
  fallbackCollectId: string,
  now: number,
): InFlightWorktreeCollect | null {
  const path = event.path?.trim() ?? "";
  if (!path) return null;
  const collectId = event.collectId || fallbackCollectId;
  return {
    key: collectItemKey(collectId, path),
    collectId,
    path,
    sessionIds: event.sessionIds ?? [],
    startedAt: now,
    total: Math.max(1, event.total ?? 1),
  };
}

export type WorktreeCollectTransition = {
  state: WorktreeCollectState;
  /** New one-shot outcomes produced by this transition (for toasts). */
  outcomes: WorktreeCollectOutcome[];
  /** Active keys added by this transition (need timeout timers). */
  addedKeys: string[];
  /** Active keys removed by this transition (clear timeout timers). */
  removedKeys: string[];
};

export function createWorktreeCollectTransition(
  state: WorktreeCollectState,
  event: WorktreeCollectReducerEvent,
  nextSeq: () => number,
): WorktreeCollectTransition {
  if (event.type === "dismiss-outcome") {
    if (!state.outcome && !state.lastBatch) {
      return { state, outcomes: [], addedKeys: [], removedKeys: [] };
    }
    return {
      state: { ...state, outcome: null, lastBatch: null, revision: state.revision + 1 },
      outcomes: [],
      addedKeys: [],
      removedKeys: [],
    };
  }

  if (event.type === "expire") {
    const expired = event.keys.filter((key) => state.items[key]);
    if (!expired.length) {
      return { state, outcomes: [], addedKeys: [], removedKeys: [] };
    }
    const items = { ...state.items };
    const outcomes: WorktreeCollectOutcome[] = [];
    expired.forEach((key) => {
      const item = items[key];
      if (!item) return;
      delete items[key];
      outcomes.push({
        seq: nextSeq(),
        kind: "timeout",
        path: item.path,
        reason: "timeout",
        detail: null,
      });
    });
    const last = outcomes[outcomes.length - 1]!;
    return {
      state: {
        items,
        revision: state.revision + 1,
        outcome: last,
        lastBatch: null,
      },
      outcomes,
      addedKeys: [],
      removedKeys: expired,
    };
  }

  if (event.type === "active-snapshot") {
    const items: Record<string, InFlightWorktreeCollect> = { ...state.items };
    const addedKeys: string[] = [];
    const removedKeys: string[] = [];
    const snapshotKeys = new Set<string>();

    event.events.filter(isWorktreeCollectStartedEvent).forEach((ev) => {
      const item = makeItem(ev, "snapshot", event.now);
      if (!item) return;
      snapshotKeys.add(item.key);
      if (!items[item.key]) {
        items[item.key] = item;
        addedKeys.push(item.key);
      }
    });
    Object.keys(items).forEach((key) => {
      // Only prune items that already existed when the host snapshot was
      // requested; newer `started` events that arrived while the query was in
      // flight are ahead of the snapshot and must not be dropped.
      if (
        !snapshotKeys.has(key) &&
        items[key].startedAt <= (event.requestedAt ?? event.now)
      ) {
        delete items[key];
        removedKeys.push(key);
      }
    });

    if (!addedKeys.length && !removedKeys.length) {
      return { state, outcomes: [], addedKeys: [], removedKeys: [] };
    }
    return {
      state: { ...state, items, revision: state.revision + 1 },
      outcomes: [],
      addedKeys,
      removedKeys,
    };
  }

  const hostEvent = event.event;
  if (isWorktreeCollectStartedEvent(hostEvent)) {
    const item = makeItem(hostEvent, "legacy", event.now);
    if (!item || state.items[item.key]) {
      return { state, outcomes: [], addedKeys: [], removedKeys: [] };
    }
    // If a legacy/duplicate start arrives for a path already in flight under
    // the same collectId, don't double count; distinct collectIds track separately.
    return {
      state: {
        ...state,
        items: { ...state.items, [item.key]: item },
        outcome: null,
        lastBatch: null,
        revision: state.revision + 1,
      },
      outcomes: [],
      addedKeys: [item.key],
      removedKeys: [],
    };
  }

  // `finished` (or legacy payload without phase).
  const items = { ...state.items };
  const candidates = hostEvent.path
    ? Object.values(items).filter((item) => pathsEqual(item.path, hostEvent.path))
    : [];
  const tracked = hostEvent.collectId
    ? (candidates.find((item) => item.collectId === hostEvent.collectId) ?? null)
    : (candidates[0] ?? null);
  const removedKeys: string[] = [];
  if (tracked) {
    delete items[tracked.key];
    removedKeys.push(tracked.key);
  }

  const outcomes: WorktreeCollectOutcome[] = [];
  const outcomeKind = classifyWorktreeCollectOutcome(hostEvent);
  // Only surface outcomes for tracked work (or explicit remove-failed from a
  // non-loading pass, which still means git refused removal).
  const shouldReport =
    tracked !== null ||
    (outcomeKind === "failed" && hostEvent.reason === "remove-failed");
  if (shouldReport && outcomeKind !== "silent") {
    outcomes.push({
      seq: nextSeq(),
      kind: outcomeKind,
      path: hostEvent.path ?? tracked?.path ?? null,
      reason: hostEvent.reason,
      detail: hostEvent.detail,
    });
  }

  const activeCount = Object.keys(items).length;
  const lastOutcome = outcomes.length ? outcomes[outcomes.length - 1]! : null;
  const lastBatch =
    activeCount === 0
      ? lastOutcome
        ? {
            removedCount: lastOutcome.kind === "removed" ? 1 : 0,
            failedCount: lastOutcome.kind === "removed" ? 0 : 1,
          }
        : null
      : state.lastBatch;

  if (!removedKeys.length && !outcomes.length) {
    return { state, outcomes, addedKeys: [], removedKeys };
  }

  return {
    state: {
      items,
      revision: state.revision + 1,
      outcome: lastOutcome ?? state.outcome,
      lastBatch: lastOutcome ? lastBatch : state.lastBatch,
    },
    outcomes,
    addedKeys: [],
    removedKeys,
  };
}

export function buildWorktreeCollectSnapshot(
  state: WorktreeCollectState,
): WorktreeCollectStateSnapshot {
  const items = Object.values(state.items);
  const batchTotals = new Map<string, number>();
  const busyPaths: string[] = [];
  items.forEach((item) => {
    if (!batchTotals.has(item.collectId)) {
      batchTotals.set(item.collectId, item.total);
    }
    busyPaths.push(item.path);
  });
  const batchTotal = Array.from(batchTotals.values()).reduce((a, b) => a + b, 0);
  const activeCount = items.length;
  const batchDone = Math.max(0, batchTotal - activeCount);
  return {
    revision: state.revision,
    items,
    activeCount,
    batchTotal,
    batchDone,
    busyPaths,
    outcome: state.outcome,
    lastBatch: state.lastBatch,
  };
}

export function pathBasename(path: string | null | undefined): string {
  if (!path) return "";
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/** Redact absolute internal paths from git detail: replace them with basenames. */
export function sanitizeCollectDetail(
  detail: string | null | undefined,
): string | null {
  if (!detail) return null;
  const line =
    detail
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean) ?? "";
  if (!line) return null;
  return line
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, (m) => pathBasename(m) || m)
    .slice(0, 180);
}

type Listener = () => void;

export type WorktreeCollectStore = {
  getState: () => WorktreeCollectState;
  getSnapshot: () => WorktreeCollectStateSnapshot;
  subscribe: (listener: Listener) => () => void;
  handleEvent: (event: WorktreeCollectEvent, now?: number) => WorktreeCollectOutcome[];
  applyActiveSnapshot: (
    events: WorktreeCollectEvent[],
    now?: number,
    requestedAt?: number,
  ) => void;
  expireKeys: (keys: string[]) => WorktreeCollectOutcome[];
  dismissOutcome: () => void;
  reset: () => void;
  isPathCollecting: (path: string | null | undefined) => boolean;
  isSessionCollecting: (sessionId: string | null | undefined) => boolean;
  onOutcomes: (listener: (outcomes: WorktreeCollectOutcome[]) => void) => () => void;
};

export function createWorktreeCollectStore(options?: {
  timeoutMs?: number;
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}): WorktreeCollectStore {
  const timeoutMs = options?.timeoutMs ?? WORKTREE_COLLECT_TIMEOUT_MS;
  const setTimer = options?.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options?.clearTimer ?? ((id) => clearTimeout(id));

  let state = WORKTREE_COLLECT_INITIAL_STATE;
  let snapshot: WorktreeCollectStateSnapshot = buildWorktreeCollectSnapshot(state);
  let seq = 1;
  const nextSeq = () => seq++;
  const listeners = new Set<Listener>();
  const outcomeListeners = new Set<(outcomes: WorktreeCollectOutcome[]) => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const syncTimers = (added: string[], removed: string[]) => {
    removed.forEach((key) => {
      const t = timers.get(key);
      if (t !== undefined) {
        clearTimer(t);
        timers.delete(key);
      }
    });
    added.forEach((key) => {
      if (timers.has(key)) return;
      const id = setTimer(() => {
        timers.delete(key);
        applyTransition({ type: "expire", keys: [key] });
      }, timeoutMs);
      timers.set(key, id);
    });
  };

  const applyTransition = (action: WorktreeCollectReducerEvent) => {
    const res = createWorktreeCollectTransition(state, action, nextSeq);
    if (res.state === state && !res.outcomes.length) return res.outcomes;
    state = res.state;
    snapshot = buildWorktreeCollectSnapshot(state);
    syncTimers(res.addedKeys, res.removedKeys);
    listeners.forEach((fn) => fn());
    if (res.outcomes.length) {
      outcomeListeners.forEach((fn) => fn(res.outcomes));
    }
    return res.outcomes;
  };

  return {
    getState: () => state,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    handleEvent: (event, now = Date.now()) =>
      applyTransition({ type: "host", event, now }),
    applyActiveSnapshot: (events, now = Date.now(), requestedAt) => {
      applyTransition({ type: "active-snapshot", events, now, requestedAt });
    },
    expireKeys: (keys) => applyTransition({ type: "expire", keys }),
    dismissOutcome: () => {
      applyTransition({ type: "dismiss-outcome" });
    },
    reset: () => {
      timers.forEach((id) => clearTimer(id));
      timers.clear();
      state = WORKTREE_COLLECT_INITIAL_STATE;
      snapshot = buildWorktreeCollectSnapshot(state);
      listeners.forEach((fn) => fn());
    },
    isPathCollecting: (path) => {
      if (!path?.trim()) return false;
      return Object.values(state.items).some((item) =>
        pathsEqual(item.path, path),
      );
    },
    isSessionCollecting: (sessionId) => {
      if (!sessionId) return false;
      return Object.values(state.items).some((item) =>
        item.sessionIds.includes(sessionId),
      );
    },
    onOutcomes: (listener) => {
      outcomeListeners.add(listener);
      return () => {
        outcomeListeners.delete(listener);
      };
    },
  };
}

/** Process-wide singleton shared by hooks, indicator and imperative guards. */
export const worktreeCollectStore = createWorktreeCollectStore();
