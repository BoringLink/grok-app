/**
 * User preference for thinking/reasoning blocks.
 * - `auto-collapse`: live streaming opens; finished blocks collapse (default).
 * - `keep-open`: finished blocks stay expanded.
 * - `hide`: no thinking blocks at all; the Host also drops thought chunks
 *   before decoding so reasoning text never enters the app.
 */

const STORAGE_KEY = "grok.thinkingExpanded";

/** Fired on `window` after a successful save so open Thinking blocks can re-read. */
export const THINKING_PREF_EVENT = "grok-thinking-pref";

export type ThinkingExpandPref = "auto-collapse" | "keep-open" | "hide";

const listeners = new Set<() => void>();
let snapshotCache: ThinkingExpandPref | null = null;

/**
 * Cached snapshot for `useSyncExternalStore`. Read once (and refreshed by
 * `notifyThinkingExpandPrefChanged`) so virtualized transcript rows do not hit
 * localStorage on every streamed token.
 */
export function getThinkingExpandPrefSnapshot(): ThinkingExpandPref {
  if (snapshotCache === null) {
    try {
      snapshotCache = loadThinkingExpandPref();
    } catch {
      snapshotCache = "auto-collapse";
    }
  }
  return snapshotCache;
}

/** Canonicalize a stored/selected value; unknown falls back to auto-collapse. */
export function normalizeThinkingExpandPref(raw: unknown): ThinkingExpandPref {
  if (raw === "keep-open" || raw === "auto-collapse" || raw === "hide") {
    return raw;
  }
  return "auto-collapse";
}

export function loadThinkingExpandPref(
  storage: Storage = localStorage,
): ThinkingExpandPref {
  try {
    return normalizeThinkingExpandPref(storage.getItem(STORAGE_KEY));
  } catch {
    /* private mode */
    return "auto-collapse";
  }
}

function hasTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

let lastSyncedToHost: ThinkingExpandPref | null = null;

/**
 * Mirror the preference to the Host ACP runtime. `hide` makes the ACP reader
 * drop `agent_thought_chunk` updates before decoding. Skips repeated boot /
 * cross-window hydration syncs when the value did not change.
 */
function syncThinkingExpandPrefToHost(pref: ThinkingExpandPref): void {
  if (!hasTauriRuntime() || lastSyncedToHost === pref) return;
  lastSyncedToHost = pref;
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("thinking_display_set", { mode: pref }))
    .catch(() => {
      /* non-fatal: UI keeps its own preference; retry on next sync */
      if (lastSyncedToHost === pref) lastSyncedToHost = null;
    });
}

function notifyListeners(pref: ThinkingExpandPref): void {
  snapshotCache = pref;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore */
    }
  }
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(
        new CustomEvent(THINKING_PREF_EVENT, { detail: pref }),
      );
    } catch {
      /* ignore */
    }
  }
}

/** Notify live UI + Host after storage changed (save or cross-window hydrate). */
export function notifyThinkingExpandPrefChanged(
  pref: ThinkingExpandPref = loadThinkingExpandPref(),
): void {
  syncThinkingExpandPrefToHost(pref);
  notifyListeners(pref);
}

/** Subscribe for `useSyncExternalStore` consumers (transcript rows). */
export function subscribeThinkingExpandPref(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function saveThinkingExpandPref(
  pref: ThinkingExpandPref,
  storage: Storage = localStorage,
): void {
  try {
    storage.setItem(STORAGE_KEY, pref);
  } catch {
    /* ignore */
  }
  // Notify live UI (Settings → Thinking blocks) without a full reload.
  // Only when writing default localStorage — unit tests inject memory Storage.
  if (
    typeof window !== "undefined" &&
    typeof localStorage !== "undefined" &&
    storage === localStorage
  ) {
    notifyThinkingExpandPrefChanged(pref);
  }
}

/** True when thinking blocks (live, history, placeholders) must not render. */
export function isThinkingHidden(
  pref: ThinkingExpandPref = loadThinkingExpandPref(),
): boolean {
  return pref === "hide";
}

/** Whether a finished thought block should start open. */
export function thinkingDefaultOpenWhenDone(
  pref: ThinkingExpandPref = loadThinkingExpandPref(),
): boolean {
  return pref === "keep-open";
}
