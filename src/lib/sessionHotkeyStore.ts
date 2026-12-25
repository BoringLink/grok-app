/**
 * External store for Cmd/Ctrl-held session order badges and hotkey bridge.
 * Kept outside App / AppWorkbench so modifier tracking never re-renders the shell.
 */

import { normalizeSessionMru } from "@/lib/sessionMru";

export type SessionHotkeyState = {
  /** Primary modifier (Cmd on macOS, Ctrl elsewhere) is currently held. */
  active: boolean;
  /** True when badges must reflect the modifier currently held (always true for active state). */
  modifier: "meta" | "ctrl" | null;
  /** Ordered session ids for slots 1..9. Shared by badges and Cmd+number targets. */
  slots: string[];
};

export type SessionHotkeyBridge = {
  getCurrentId: () => string | null | undefined;
  getLiveIds: () => readonly string[];
  openById: (id: string) => void;
  isEnabled?: () => boolean;
};

type Listener = () => void;

const IDLE_STATE: SessionHotkeyState = {
  active: false,
  modifier: null,
  slots: [],
};

let state: SessionHotkeyState = IDLE_STATE;
let bridge: SessionHotkeyBridge | null = null;
const listeners = new Set<Listener>();

function sameSlots(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function emit(next: SessionHotkeyState): void {
  if (
    state.active === next.active &&
    state.modifier === next.modifier &&
    sameSlots(state.slots, next.slots)
  ) {
    return;
  }
  state = next.active
    ? next
    : {
        active: false,
        modifier: null,
        slots: next.slots.length > 0 ? next.slots : state.slots,
      };
  for (const listener of listeners) listener();
}

export function getSessionHotkeyState(): SessionHotkeyState {
  return state;
}

export function subscribeSessionHotkeyState(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Show badges for `modifier` with precomputed slots; `active: false` hides them. */
export function setSessionHotkeyBadgeState(next: {
  active: boolean;
  modifier: "meta" | "ctrl" | null;
  slots?: readonly string[];
}): void {
  const slots = normalizeSessionMru(next.slots ?? state.slots, 9);
  emit({
    active: next.active && (next.modifier === "meta" || next.modifier === "ctrl"),
    modifier: next.active ? next.modifier : null,
    slots,
  });
}

export function clearSessionHotkeyBadges(): void {
  emit({
    active: false,
    modifier: null,
    slots: state.slots,
  });
}

/** Registered by `useSessionMruNav` (lives inside `useSessionNavigation`). */
export function registerSessionHotkeyBridge(next: SessionHotkeyBridge | null): void {
  bridge = next;
}

export function getSessionHotkeyBridge(): SessionHotkeyBridge | null {
  return bridge;
}

/** Reset singleton state between unit tests. */
export function resetSessionHotkeyStoreForTests(): void {
  bridge = null;
  state = IDLE_STATE;
  for (const listener of listeners) listener();
}
