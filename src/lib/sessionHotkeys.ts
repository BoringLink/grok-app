/**
 * Pure helpers for Cmd (macOS) / Ctrl (Windows & Linux) + 1–9 session selection
 * and the order badges shown while that modifier is held.
 *
 * Cmd/Ctrl+0 is deliberately excluded so zoom reset (`installZoomHotkeys`) keeps
 * working untouched. Shift+digit (and Shift+numpad) is never claimed so screenshot,
 * IME, and custom remapped Shift chords keep working.
 */

import { filterSessionMru, normalizeSessionMru } from "@/lib/sessionMru";
import {
  chordFromKeyboardEvent,
  isRemappableShortcutId,
  normalizeChordString,
} from "@/lib/shortcutRemap";
import { loadShortcutRemaps, type ShortcutRemapMap } from "@/lib/shortcuts";

export const SESSION_NUMBER_SLOT_COUNT = 9;
export const OPEN_SESSION_BY_ID_WINDOW_EVENT = "grok:open-session-by-id";

/**
 * Delay (ms) before showing sidebar session number hint badges after pressing
 * Cmd / Ctrl.
 *
 * Calibrated for normal human timing:
 * - Above routine shortcut chord onset (~100–280 ms for Cmd+C/V/K/Tab/Click
 *   and brief hesitations) so everyday non-session shortcuts never flash badges.
 * - Just past human eye saccade latency to the sidebar (~230–270 ms) and well
 *   below the ~500 ms threshold where intentional hold starts feeling sluggish.
 */
export const SESSION_HOTKEY_BADGE_DELAY_MS = 350;

/** Digits 1–9 mapped to 1-based slot numbers. */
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
 * Rejects Shift uniformly (top-row Shift+digit produces `!`/`@`/screenshots on macOS,
 * and Ctrl+Shift+Numpad chords belong to terminals / IMEs).
 */
export function matchSessionNumberSlot(
  e: Pick<SessionHotkeyEvent, "key" | "code" | "shiftKey"> & {
    altKey?: boolean;
    isComposing?: boolean;
    repeat?: boolean;
  },
): number | null {
  if (e.isComposing || e.repeat || e.altKey || e.shiftKey) return null;
  const code = e.code ?? "";
  if (/^Numpad[1-9]$/.test(code)) {
    return Number(code.slice("Numpad".length));
  }
  if (/^Digit[1-9]$/.test(code)) {
    return Number(code.slice("Digit".length));
  }
  if (e.key.length === 1 && SESSION_NUMBER_DIGITS.includes(e.key)) {
    return Number(e.key);
  }
  return null;
}

/** True when the chord is Cmd (metaKey) or Ctrl (ctrlKey) + 1..9 without Shift or Alt. */
export function isSessionNumberChord(e: SessionHotkeyEvent): boolean {
  if (!(e.metaKey || e.ctrlKey)) return false;
  if (e.altKey || e.shiftKey || e.isComposing || e.repeat) return false;
  return matchSessionNumberSlot(e) !== null;
}

/**
 * Ordered target list for Cmd/Ctrl+1…9:
 * 1. live visible sidebar ids in DOM visual order (1,2,3… down the sidebar),
 * 2. only when no visible sidebar row is eligible (e.g. sidebar hidden):
 *    current session, then MRU entries that are still live, then remaining
 *    live catalog ids (covers collapsed folders / virtualized rows).
 * Deduplicated, capped at 9. Sidebar badges are assigned from the leading
 * slots, so badges on visible rows read 1,2,3… consecutively.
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
  const limit = Math.min(max, SESSION_NUMBER_SLOT_COUNT);
  if (limit <= 0 || live.length === 0) return [];
  const liveSet = new Set(live);
  const visibleLive = normalizeSessionMru(visibleSidebarIds, Number.MAX_SAFE_INTEGER)
    .filter((id) => liveSet.has(id))
    .slice(0, limit);
  if (visibleLive.length > 0) return visibleLive;

  const mruLive = filterSessionMru(normalizeSessionMru(mruIds), live);
  return normalizeSessionMru(
    [(currentId ?? "").trim(), ...mruLive, ...live].filter((id) => liveSet.has(id)),
    limit,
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

function isMetaKey(e: Pick<SessionHotkeyKeyupInput, "key" | "code">): boolean {
  return e.key === "Meta" || e.code === "MetaLeft" || e.code === "MetaRight";
}

function isCtrlKey(e: Pick<SessionHotkeyKeyupInput, "key" | "code">): boolean {
  return (
    e.key === "Control" ||
    e.code === "ControlLeft" ||
    e.code === "ControlRight"
  );
}

export function isPrimarySessionModifierKey(
  e: Pick<SessionHotkeyKeyupInput, "key" | "code">,
): boolean {
  return isMetaKey(e) || isCtrlKey(e);
}

/**
 * Physical modifier key tracking for badge visibility.
 * Only real Meta/Control keydown events add to the set — a non-modifier keydown
 * carrying `metaKey: true` never creates a badge state on its own, and keyup of
 * either side (or any keyup with `metaKey === false` after a swallowed Cmd+Tab)
 * removes it.
 */
export function updateHeldModifierCodes(
  prev: ReadonlySet<string>,
  e: SessionHotkeyKeyupInput & { type: "keydown" | "keyup" },
): Set<string> {
  const next = new Set(prev);
  const isMeta = isMetaKey(e);
  const isCtrl = isCtrlKey(e);

  if (e.type === "keydown") {
    if (isMeta) {
      next.add(e.code === "MetaRight" ? "MetaRight" : "MetaLeft");
    } else if (!e.metaKey) {
      next.delete("MetaLeft");
      next.delete("MetaRight");
    }

    if (isCtrl) {
      next.add(e.code === "ControlRight" ? "ControlRight" : "ControlLeft");
    } else if (!e.ctrlKey) {
      next.delete("ControlLeft");
      next.delete("ControlRight");
    }
    return next;
  }

  // keyup: remove the specific physical key if identified, and mirror released flags.
  if (isMeta) {
    if (e.code === "MetaRight") next.delete("MetaRight");
    else if (e.code === "MetaLeft") next.delete("MetaLeft");
    else {
      next.delete("MetaLeft");
      next.delete("MetaRight");
    }
  }
  if (!e.metaKey) {
    next.delete("MetaLeft");
    next.delete("MetaRight");
  }

  if (isCtrl) {
    if (e.code === "ControlRight") next.delete("ControlRight");
    else if (e.code === "ControlLeft") next.delete("ControlLeft");
    else {
      next.delete("ControlLeft");
      next.delete("ControlRight");
    }
  }
  if (!e.ctrlKey) {
    next.delete("ControlLeft");
    next.delete("ControlRight");
  }
  return next;
}

export function metaHeldFromCodes(codes: ReadonlySet<string>): boolean {
  return codes.has("MetaLeft") || codes.has("MetaRight");
}

export function ctrlHeldFromCodes(codes: ReadonlySet<string>): boolean {
  return codes.has("ControlLeft") || codes.has("ControlRight");
}

export type CustomRemapConflict = {
  actionId: string;
  chord: string;
};

/**
 * A user's custom remap of a *remappable* shortcut onto a Cmd/Ctrl number chord
 * takes precedence over session-number selection for that exact chord.
 * Uses `chordFromKeyboardEvent` + `normalizeChordString` — the exact conversion
 * Settings uses when recording a remap — so Shift flags and `ctrl` vs `mod`
 * tokens never disagree.
 */
export function customRemapClaimingNumberChord(
  e: SessionHotkeyEvent,
  remaps: ShortcutRemapMap = loadShortcutRemaps(),
): CustomRemapConflict | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.isComposing || e.repeat) {
    return null;
  }
  const code = e.code ?? "";
  const isNumberKey =
    matchSessionNumberSlot(e) !== null ||
    /^Digit[1-9]$/.test(code) ||
    /^Numpad[1-9]$/.test(code);
  if (!isNumberKey) return null;

  const customEntries = Object.entries(remaps).filter(
    ([id, chord]) => Boolean(chord) && isRemappableShortcutId(id),
  ) as Array<[string, string]>;
  if (customEntries.length === 0) return null;

  const fromEvent = chordFromKeyboardEvent(e);
  if (!fromEvent) return null;
  for (const [id, chord] of customEntries) {
    if (normalizeChordString(chord) === fromEvent) {
      return { actionId: id, chord };
    }
  }
  return null;
}
