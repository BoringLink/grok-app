/**
 * Pure helpers for Cmd (macOS) / Ctrl (Windows & Linux) + 1–9 session selection
 * and the order badges shown while that modifier is held.
 *
 * Cmd/Ctrl+0 is deliberately excluded so zoom reset (`installZoomHotkeys`) keeps
 * working untouched.
 */

import { filterSessionMru, normalizeSessionMru } from "@/lib/sessionMru";
import { isRemappableShortcutId } from "@/lib/shortcutRemap";
import {
  loadShortcutRemaps,
  matchGlobalShortcut,
  type ShortcutRemapMap,
} from "@/lib/shortcuts";

export const SESSION_NUMBER_SLOT_COUNT = 9;
export const OPEN_SESSION_BY_ID_WINDOW_EVENT = "grok:open-session-by-id";
export const OPEN_SESSION_TAURI_EVENT = "tray://open-session";

/** Digits 1–9 mapped to zero-based slot indices (1..9 in 1-based labels). */
export const SESSION_NUMBER_DIGITS = "123456789";

export type SessionHotkeyEvent = {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
};

/**
 * 1-based slot index (1..9) for a number key event, or null.
 * Accepts top-row `Digit1`–`Digit9` / key `"1"`–`"9"` and `Numpad1`–`Numpad9`.
 * Numpad keys ignore Shift (macOS keypad Shift is never a number modifier);
 * top-row digits require Shift to be false so Cmd+Shift+3 (screenshot) etc. pass through.
 */
export function matchSessionNumberSlot(
  e: Pick<SessionHotkeyEvent, "key" | "code" | "shiftKey"> & {
    altKey?: boolean;
    isComposing?: boolean;
    repeat?: boolean;
  },
): number | null {
  if (e.isComposing || e.repeat || e.altKey) return null;
  const code = e.code ?? "";
  if (/^Numpad[1-9]$/.test(code)) {
    return Number(code.slice("Numpad".length));
  }
  if (e.shiftKey) return null;
  if (/^Digit[1-9]$/.test(code)) {
    return Number(code.slice("Digit".length));
  }
  if (e.key.length === 1 && SESSION_NUMBER_DIGITS.includes(e.key)) {
    return Number(e.key);
  }
  return null;
}

/** True when the chord is Cmd (metaKey) or Ctrl (ctrlKey) + 1..9 without Alt. */
export function isSessionNumberChord(e: SessionHotkeyEvent): boolean {
  if (!(e.metaKey || e.ctrlKey)) return false;
  if (e.altKey || e.isComposing || e.repeat) return false;
  return matchSessionNumberSlot(e) !== null;
}

/**
 * Ordered target list for Cmd/Ctrl+1…9:
 * 1. current session (when live), then MRU entries that are still live,
 * 2. visible sidebar ids (visual order) for live sessions not already listed,
 * 3. remaining live catalog ids (covers collapsed / space-hidden chats),
 * deduplicated, capped at 9.
 *
 * Both the badges and the key handler MUST use this one function so the badge
 * number on a row and the Cmd+number target are always identical.
 */
export function sessionNumberSlots(
  mruIds: readonly string[],
  visibleSidebarIds: readonly string[],
  currentId: string | null | undefined,
  liveIds: readonly string[],
  max = SESSION_NUMBER_SLOT_COUNT,
): string[] {
  const live = normalizeSessionMru(liveIds, Number.MAX_SAFE_INTEGER);
  if (max <= 0 || live.length === 0) return [];
  const liveSet = new Set(live);
  const mruLive = filterSessionMru(normalizeSessionMru(mruIds), live);
  return normalizeSessionMru(
    [
      (currentId ?? "").trim(),
      ...mruLive,
      ...normalizeSessionMru(visibleSidebarIds, Number.MAX_SAFE_INTEGER),
      ...live,
    ].filter((id) => liveSet.has(id)),
    Math.min(max, SESSION_NUMBER_SLOT_COUNT),
  );
}

/** Map session id → 1-based badge number (1..9). Sessions without a slot have no entry. */
export function sessionNumberBadgeMap(slots: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  slots.slice(0, SESSION_NUMBER_SLOT_COUNT).forEach((id, index) => {
    map.set(id, index + 1);
  });
  return map;
}

export type SessionHotkeySuppressionInput = {
  /** True when the sidebar element is not rendered or hidden/collapsed. */
  sidebarHidden: boolean;
  /** True when an app modal, palette overlay, or context menu is open. */
  overlayOpen: boolean;
  /** Settings → Keyboard shortcut recorder active. */
  recording: boolean;
  /** Settings page open (`mainPane === "settings"` or `.settings-page` in DOM). */
  settingsOpen: boolean;
  /** Window/document not focused (e.g. after Cmd+Tab app switch). */
  windowFocused: boolean;
};

/** Whether modifier-held badges and Cmd+number selection are suppressed. */
export function isSessionHotkeySuppressed(s: SessionHotkeySuppressionInput): boolean {
  return (
    s.sidebarHidden ||
    s.overlayOpen ||
    s.recording ||
    s.settingsOpen ||
    !s.windowFocused
  );
}

export type SessionHotkeyKeyupInput = {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

/**
 * Modifier release clears badge visibility:
 * - releasing Meta clears `metaHeld`;
 * - releasing Control clears `ctrlHeld`;
 * - any keyup whose snapshot already has `!metaKey && !ctrlKey` (macOS swallowed
 *   the Meta keyup during Cmd+Tab) clears both.
 */
export function nextModifierHeldAfterKeyup(
  prev: { metaHeld: boolean; ctrlHeld: boolean },
  e: SessionHotkeyKeyupInput,
): { metaHeld: boolean; ctrlHeld: boolean } {
  const isMetaRelease = e.key === "Meta" || e.code === "MetaLeft" || e.code === "MetaRight";
  const isCtrlRelease =
    e.key === "Control" || e.code === "ControlLeft" || e.code === "ControlRight";
  if (!e.metaKey && !e.ctrlKey) return { metaHeld: false, ctrlHeld: false };
  return {
    metaHeld: isMetaRelease || !e.metaKey ? false : prev.metaHeld,
    ctrlHeld: isCtrlRelease || !e.ctrlKey ? false : prev.ctrlHeld,
  };
}

export type CustomRemapConflict = {
  actionId: string;
  chord: string;
};

/**
 * A user's custom remap of a *remappable* shortcut onto Cmd/Ctrl+1..9 takes
 * precedence over session-number selection for that exact chord (checked with
 * `matchGlobalShortcut` so modifier semantics match App's handler).
 * `Cmd+0` is excluded from session slots anyway.
 */
export function customRemapClaimingNumberChord(
  e: SessionHotkeyEvent,
  remaps: ShortcutRemapMap = loadShortcutRemaps(),
): CustomRemapConflict | null {
  const slot = matchSessionNumberSlot(e);
  if (!slot || !(e.metaKey || e.ctrlKey) || e.altKey) return null;
  const customEntries = Object.entries(remaps).filter(
    ([id, chord]) => Boolean(chord) && isRemappableShortcutId(id),
  ) as Array<[string, string]>;
  if (customEntries.length === 0) return null;
  const keyLower = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const isNumpad = /^Numpad[1-9]$/.test(e.code ?? "");
  // For Numpad digits with Shift, matchGlobalShortcut uses e.key anyway; pass real flags.
  const matched = matchGlobalShortcut(
    {
      key: isNumpad ? String(slot) : keyLower,
      mod: true,
      shift: e.shiftKey,
      alt: e.altKey,
      typing: false,
    },
    remaps,
  );
  if (!matched) return null;
  // Only yield when the matched action's effective chord actually uses the
  // number key and comes from a custom remap.
  const owner = customEntries.find(([id]) => id === matched);
  if (!owner) return null;
  return { actionId: owner[0], chord: owner[1] };
}
