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
  /** Number of worktrees removed in this settled pass. */
  removedCount?: number;
  /** Number of worktrees that failed or timed out in this settled pass. */
  failedCount?: number;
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

type BatchAccumulator = {
  total: number;
  settled: number;
  removed: number;
  failed: number;
  lastFailure: WorktreeCollectOutcome | null;
};

export type WorktreeCollectState = {
  items: Record<string, InFlightWorktreeCollect>;
  revision: number;
  /** Latest settled outcome since the last clear; drives brief feedback. */
  outcome: WorktreeCollectOutcome | null;
  /** In-flight per-batch tallies so mixed results are summarized honestly. */
  batches: Record<string, BatchAccumulator>;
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
};

export const WORKTREE_COLLECT_INITIAL_STATE: WorktreeCollectState = {
  items: {},
  revision: 0,
  outcome: null,
  batches: {},
};

export type WorktreeCollectReducerEvent =
  | { type: "host"; event: WorktreeCollectEvent; now: number }
  | {
      type: "active-snapshot";
      events: WorktreeCollectEvent[];
      now: number;
      requestedAt?: number;
    }
  | { type: "expire"; keys: string[] }
  | { type: "dismiss-outcome" };

/**
 * Reasons that mean nothing needed collecting or the pass was cancelled before
 * removal — never show a toast or error alert for them.
 */
const SILENT_REASONS = new Set([
  "none",
  "shared",
  "not-a-worktree",
  "main",
  "unmanaged",
  "cancelled",
  "interrupted",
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

function withoutBatch(
  batches: Record<string, BatchAccumulator>,
  collectId: string,
): Record<string, BatchAccumulator> {
  if (!(collectId in batches)) return batches;
  const next = { ...batches };
  delete next[collectId];
  return next;
}

export type WorktreeCollectTransition = {
  state: WorktreeCollectState;
  /** New one-shot outcomes produced by this transition (for notifications). */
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
    if (!state.outcome) {
      return { state, outcomes: [], addedKeys: [], removedKeys: [] };
    }
    return {
      state: { ...state, outcome: null, revision: state.revision + 1 },
      outcomes: [],
      addedKeys: [],
      removedKeys: [],
    };
  }

  if (event.type === "expire") {
    const expired = event.keys
      .map((key) => state.items[key])
      .filter((item): item is InFlightWorktreeCollect => !!item);
    if (!expired.length) {
      return { state, outcomes: [], addedKeys: [], removedKeys: [] };
    }
    const items = { ...state.items };
    let batches = { ...state.batches };
    const outcomes: WorktreeCollectOutcome[] = [];

    // Group expired keys by batch so each affected batch summarizes once.
    const byBatch = new Map<string, InFlightWorktreeCollect[]>();
    expired.forEach((item) => {
      delete items[item.key];
      const list = byBatch.get(item.collectId) ?? [];
      list.push(item);
      byBatch.set(item.collectId, list);
    });

    byBatch.forEach((batchItems, collectId) => {
      const acc = batches[collectId] ?? {
        total: batchItems.length,
        settled: 0,
        removed: 0,
        failed: 0,
        lastFailure: null,
      };
      const failCount = batchItems.length;
      const nextSettled = acc.settled + failCount;
      const nextFailed = acc.failed + failCount;
      const lastItem = batchItems[batchItems.length - 1]!;
      const isBatchDone = nextSettled >= acc.total;
      const failureOutcome: WorktreeCollectOutcome = {
        seq: nextSeq(),
        kind: "timeout",
        path: lastItem.path,
        removedCount: acc.removed,
        failedCount: nextFailed,
        reason: "timeout",
        detail: null,
      };
      outcomes.push(failureOutcome);
      if (isBatchDone) {
        batches = withoutBatch(batches, collectId);
      } else {
        batches = {
          ...batches,
          [collectId]: {
            ...acc,
            settled: nextSettled,
            failed: nextFailed,
            lastFailure: failureOutcome,
          },
        };
      }
    });

    return {
      state: {
        items,
        batches,
        revision: state.revision + 1,
        outcome: outcomes[outcomes.length - 1]!,
      },
      outcomes,
      addedKeys: [],
      removedKeys: expired.map((item) => item.key),
    };
  }

  if (event.type === "active-snapshot") {
    const items: Record<string, InFlightWorktreeCollect> = { ...state.items };
    const addedKeys: string[] = [];
    const removedKeys: string[] = [];
    const snapshotKeys = new Set<string>();

    event.events
      .filter(isWorktreeCollectStartedEvent)
      .forEach((ev) => {
        const item = makeItem(ev, "snapshot", event.now);
        if (!item) return;
        snapshotKeys.add(item.key);
        if (!items[item.key]) {
          items[item.key] = item;
          addedKeys.push(item.key);
        }
      });
    Object.keys(items).forEach((key) => {
      // Never drop items started after the snapshot query began (newer events).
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
    // Drop tallies for batches that no longer have any active items.
    const batches: Record<string, BatchAccumulator> = {};
    Object.keys(state.batches).forEach((collectId) => {
      if (Object.values(items).some((item) => item.collectId === collectId)) {
        batches[collectId] = state.batches[collectId]!;
      }
    });
    return {
      state: { ...state, items, batches, revision: state.revision + 1 },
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
    const prevBatch = state.batches[item.collectId];
    const nextBatch: BatchAccumulator = prevBatch
      ? { ...prevBatch, total: Math.max(prevBatch.total, item.total) }
      : { total: item.total, settled: 0, removed: 0, failed: 0, lastFailure: null };
    return {
      state: {
        ...state,
        items: { ...state.items, [item.key]: item },
        batches: { ...state.batches, [item.collectId]: nextBatch },
        outcome: null,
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

  const outcomeKind = classifyWorktreeCollectOutcome(hostEvent);
  const isFailure = outcomeKind === "failed";
  // Untracked silent / cancelled finishes must never produce alerts. Real
  // `remove-failed` from a non-loading pass still surfaces once.
  const shouldReport =
    outcomeKind !== "silent" &&
    (tracked !== null || (isFailure && hostEvent.reason === "remove-failed"));

  if (!tracked) {
    if (shouldReport && isFailure) {
      const failure: WorktreeCollectOutcome = {
        seq: nextSeq(),
        kind: "failed",
        path: hostEvent.path,
        removedCount: 0,
        failedCount: 1,
        reason: hostEvent.reason,
        detail: hostEvent.detail,
      };
      return {
        state: { ...state, outcome: failure, revision: state.revision + 1 },
        outcomes: [failure],
        addedKeys: [],
        removedKeys,
      };
    }
    return { state, outcomes: [], addedKeys: [], removedKeys };
  }

  // Update this batch's tally.
  const collectId = tracked.collectId;
  const acc = state.batches[collectId] ?? {
    total: tracked.total,
    settled: 0,
    removed: 0,
    failed: 0,
    lastFailure: null,
  };
  const nextRemoved = acc.removed + (outcomeKind === "removed" ? 1 : 0);
  const nextFailed = acc.failed + (isFailure ? 1 : 0);
  const nextSettled = acc.settled + 1;
  const failureItem: WorktreeCollectOutcome | null = isFailure
    ? {
        seq: nextSeq(),
        kind: "failed",
        path: hostEvent.path ?? tracked.path,
        removedCount: nextRemoved,
        failedCount: nextFailed,
        reason: hostEvent.reason,
        detail: hostEvent.detail,
      }
    : acc.lastFailure;

  const remainingInBatch = Object.values(items).filter(
    (item) => item.collectId === collectId,
  ).length;
  const batchDone = remainingInBatch === 0 || nextSettled >= acc.total;

  if (batchDone) {
    const batches = withoutBatch(state.batches, collectId);
    // Purely silent batch (all unmanaged/shared/cancelled): no new outcome,
    // and keep any prior pill outcome untouched.
    if (!failureItem && nextRemoved === 0) {
      return {
        state: {
          items,
          batches,
          outcome: state.outcome,
          revision: state.revision + 1,
        },
        outcomes: [],
        addedKeys: [],
        removedKeys,
      };
    }
    // Only set a pill outcome once the whole batch settles; prefer failures
    // over green success when a multi-worktree batch had mixed results.
    const summary: WorktreeCollectOutcome = failureItem
      ? {
          ...failureItem,
          removedCount: nextRemoved,
          failedCount: nextFailed,
          seq: nextSeq(),
        }
      : {
          seq: nextSeq(),
          kind: "removed",
          path: hostEvent.path ?? tracked.path,
          removedCount: nextRemoved,
          failedCount: 0,
          reason: null,
          detail: null,
        };
    return {
      state: {
        items,
        batches,
        outcome: summary,
        revision: state.revision + 1,
      },
      outcomes: [summary],
      addedKeys: [],
      removedKeys,
    };
  }

  return {
    state: {
      ...state,
      items,
      batches: {
        ...state.batches,
        [collectId]: {
          total: acc.total,
          settled: nextSettled,
          removed: nextRemoved,
          failed: nextFailed,
          lastFailure: failureItem,
        },
      },
      revision: state.revision + 1,
    },
    outcomes: [],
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
  };
}

export function pathBasename(path: string | null | undefined): string {
  if (!path) return "";
  const normalized = path.trim().replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/**
 * Redact internal filesystem paths from git / CLI error details:
 * - Replaces the target worktree path (and its parent directories) with its basename.
 * - Replaces quoted paths, Windows `C:\...` paths and multi-segment POSIX paths
 *   (including spaces and non-ASCII usernames) with only their last segment.
 */
export function sanitizeCollectDetail(
  detail: string | null | undefined,
  worktreePath?: string | null,
): string | null {
  if (!detail) return null;
  let text =
    detail
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean) ?? "";
  if (!text) return null;

  const target = worktreePath?.trim().replace(/[\\/]+$/, "") ?? "";
  const targetBase = pathBasename(target);
  if (target && targetBase) {
    // Strip the target path's directory prefix so '/Users/x/My Projects/wt'
    // becomes just 'wt' (keeps no parent folder segments).
    const parent = target.slice(0, target.length - targetBase.length);
    const separators = new Set([parent, parent.replace(/\\/g, "/")].filter(Boolean));
    separators.forEach((prefix) => {
      const trimmed = prefix.replace(/[\\/]+$/, "");
      const needles = new Set([
        prefix,
        trimmed + "/",
        trimmed + "\\",
        parent.replace(/\//g, "\\"),
      ].filter(Boolean));
      needles.forEach((n) => {
        text = text.split(n).join("");
      });
    });
    text = text.split(target).join(targetBase);
    text = text.split(target.replace(/\\/g, "/")).join(targetBase);
  }

  // CLI `kept: <path>  (reason)` lines often carry unquoted paths with spaces.
  text = text.replace(
    /\b(kept|removed|would keep):\s+(.+?)\s{2,}\(/g,
    (_m, verb: string, p: string) => `${verb}: ${pathBasename(p) || "[path]"}  (`,
  );
  // Quoted absolute paths (spaces, CJK, mixed slashes).
  text = text.replace(
    /(['"])((?:[A-Za-z]:[\\/]|\/|\\)[^'"]+)\1/g,
    (_m, quote: string, p: string) => {
      const base = pathBasename(p);
      return `${quote}${base}${quote}`;
    },
  );
  // Windows absolute paths: C:\Users\foo\wt
  text = text.replace(
    /[A-Za-z]:\\[^\s:'"`,;()]+/g,
    (m) => pathBasename(m) || "[path]",
  );
  // Remaining unquoted multi-segment POSIX paths.
  text = text.replace(
    /(?:\/[^\s/:'"`,;()]+){2,}\/?/g,
    (m) => pathBasename(m) || m,
  );

  return text.slice(0, 180);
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
