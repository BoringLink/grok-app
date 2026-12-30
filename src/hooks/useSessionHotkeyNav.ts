/**
 * Window-level Cmd (macOS) / Ctrl (Windows & Linux) + 1…9 session selection and
 * order badges while the modifier is held.
 *
 * - Badges show only while the sidebar is visible and only after holding the
 *   modifier cleanly for `SESSION_HOTKEY_BADGE_DELAY_MS` (350 ms) so everyday
 *   shortcuts (Cmd+C/V/K/Click/Shift+…) never flash hint tags. Cmd/Ctrl+1…9
 *   session selection still executes immediately with zero delay, including
 *   when the sidebar is hidden (slots then follow current → MRU → catalog order).
 * - Plain modifier hold only sets inline row badges (never opens a modal, so
 *   Cmd+C / Cmd+V stay untouched).
 * - Cmd/Ctrl+0 is never claimed, leaving zoom reset intact; Shift+digit is also
 *   left alone (screenshots, IME chords, user remaps).
 * - Custom user remaps of remappable shortcuts onto a number chord win over it.
 * - Physical modifier codes are tracked in a Set: keyup of either side, `!e.metaKey`
 *   on keyup (macOS Cmd+Tab swallowed keyup), Escape, window blur, and any
 *   `visibilitychange` transition clear badges so they never stick or resurrect.
 */

import { useEffect, useRef } from "react";
import { querySidebarEl } from "@/lib/dragZone";
import { isShortcutRecordingActive } from "@/lib/shortcutRemap";
import {
  loadSessionMru,
  saveSessionMru,
  touchSessionMru,
} from "@/lib/sessionMru";
import { getSessionMruPanelState } from "@/lib/sessionMruPanelStore";
import {
  clearSessionHotkeyBadges,
  getSessionHotkeyBridge,
  setSessionHotkeyBadgeState,
} from "@/lib/sessionHotkeyStore";
import {
  OPEN_SESSION_BY_ID_WINDOW_EVENT,
  SESSION_HOTKEY_BADGE_DELAY_MS,
  ctrlHeldFromCodes,
  customRemapClaimingNumberChord,
  isPrimarySessionModifierKey,
  isSessionHotkeySuppressed,
  matchSessionNumberSlot,
  metaHeldFromCodes,
  sessionNumberSlots,
  updateHeldModifierCodes,
  type SessionHotkeyEvent,
} from "@/lib/sessionHotkeys";

const OVERLAY_OR_MENU_SELECTOR = ".overlay:not(.session-mru-overlay), .context-menu";
const CLOSED_REVEAL_SELECTOR = ".tree-reveal[aria-hidden='true'], [hidden], [inert]";

/**
 * Sidebar session ids in DOM visual order that render an inline hotkey badge.
 * Skips collapsed/closing reveals, archived rows, and rows being renamed so
 * consecutive slots 1..N land on consecutive visible badges without gaps.
 */
export function readVisibleSidebarSessionIds(
  root: ParentNode = document,
): string[] {
  const sidebar = querySidebarEl(root as Document);
  if (!sidebar) return [];
  const ids: string[] = [];
  sidebar.querySelectorAll<HTMLElement>(".tree-l3[data-session-id]").forEach((el) => {
    if (el.closest(CLOSED_REVEAL_SELECTOR)) return;
    if (el.dataset.archived === "true") return;
    if (el.classList.contains("tree-l3--renaming")) return;
    const id = (el.getAttribute("data-session-id") ?? "").trim();
    if (id) ids.push(id);
  });
  return ids;
}

export function isSessionOverlayOrMenuOpen(root: ParentNode = document): boolean {
  return root.querySelector(OVERLAY_OR_MENU_SELECTOR) !== null;
}

export function isSessionSettingsPageOpen(root: ParentNode = document): boolean {
  return root.querySelector(".settings-page") !== null;
}

export function computeSessionHotkeySlots(): string[] {
  const bridge = getSessionHotkeyBridge();
  const visibleIds = readVisibleSidebarSessionIds();
  if (!bridge) {
    return sessionNumberSlots(loadSessionMru(), visibleIds, null, visibleIds);
  }
  let liveIds: readonly string[] = [];
  let currentId: string | null | undefined = null;
  try {
    liveIds = bridge.getLiveIds();
    currentId = bridge.getCurrentId();
  } catch {
    return [];
  }
  return sessionNumberSlots(loadSessionMru(), visibleIds, currentId, liveIds);
}

export type OpenSessionBySlotOptions = {
  onOpened?: (sessionId: string) => void;
};

/**
 * Open a 1-based number slot. Returns `true` when the chord was consumed
 * (target existed and bridge enabled, or slot dispatched via fallback event).
 */
export function openSessionNumberSlot(
  slot: number,
  opts?: OpenSessionBySlotOptions,
): boolean {
  if (slot < 1 || slot > 9) return false;
  const bridge = getSessionHotkeyBridge();
  if (bridge?.isEnabled) {
    try {
      if (!bridge.isEnabled()) return false;
    } catch {
      return false;
    }
  }

  const targetId = computeSessionHotkeySlots()[slot - 1];
  if (!targetId) return false;

  if (bridge) {
    const current = (bridge.getCurrentId() ?? "").trim();
    try {
      // Skip redundant full open re-hydration when slot already targets current.
      if (targetId !== current) bridge.openById(targetId);
      opts?.onOpened?.(targetId);
      return true;
    } catch (err) {
      console.warn("session hotkey open failed", err);
      return true;
    }
  }

  saveSessionMru(touchSessionMru(loadSessionMru(), targetId));
  try {
    window.dispatchEvent(
      new CustomEvent<{ sessionId: string }>(
        OPEN_SESSION_BY_ID_WINDOW_EVENT,
        { detail: { sessionId: targetId } },
      ),
    );
    opts?.onOpened?.(targetId);
  } catch (err) {
    console.warn("session hotkey fallback open failed", err);
  }
  return true;
}

export function useSessionHotkeyNav(opts?: { enabled?: boolean }): void {
  const enabled = opts?.enabled !== false;
  const heldCodesRef = useRef<Set<string>>(new Set());
  const windowFocusedRef = useRef(true);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      clearSessionHotkeyBadges();
      return;
    }

    heldCodesRef.current = new Set();
    windowFocusedRef.current = true;
    let badgePhase: "pending" | "revealed" | "cancelled" = "pending";
    let badgeTimer: number | null = null;

    const clearBadgeTimer = () => {
      if (badgeTimer !== null) {
        window.clearTimeout(badgeTimer);
        badgeTimer = null;
      }
    };

    const suppressed = (opts?: { forBadge?: boolean }) => {
      let bridgeDisabled = false;
      const checkEnabled = getSessionHotkeyBridge()?.isEnabled;
      if (checkEnabled) {
        try {
          bridgeDisabled = !checkEnabled();
        } catch {
          bridgeDisabled = true;
        }
      }
      return (
        bridgeDisabled ||
        isSessionHotkeySuppressed({
          // Cmd+1…9 session selection still works while the sidebar is hidden;
          // only the inline row badges require a visible sidebar.
          sidebarHidden:
            opts?.forBadge !== false && querySidebarEl() === null,
          overlayOpen: isSessionOverlayOrMenuOpen(),
          recording: isShortcutRecordingActive(),
          settingsOpen: isSessionSettingsPageOpen(),
          windowFocused:
            windowFocusedRef.current &&
            document.visibilityState !== "hidden",
        })
      );
    };

    const activeModifier = (): "meta" | "ctrl" | null => {
      if (metaHeldFromCodes(heldCodesRef.current)) return "meta";
      if (ctrlHeldFromCodes(heldCodesRef.current)) return "ctrl";
      return null;
    };

    const resetModifiers = () => {
      clearBadgeTimer();
      badgePhase = "pending";
      heldCodesRef.current = new Set();
      clearSessionHotkeyBadges();
    };

    const cancelPendingBadgeReveal = () => {
      if (badgePhase === "revealed") return;
      clearBadgeTimer();
      badgePhase = "cancelled";
    };

    const syncBadges = () => {
      const mod = activeModifier();
      if (!mod || suppressed()) {
        // Clear held flags too when suppressed so releasing the modifier outside
        // the window while a modal is open cannot resurrect badges later.
        resetModifiers();
        return;
      }
      if (badgePhase === "cancelled") {
        clearBadgeTimer();
        clearSessionHotkeyBadges();
        return;
      }
      if (badgePhase === "pending") {
        if (badgeTimer === null) {
          badgeTimer = window.setTimeout(() => {
            badgeTimer = null;
            if (badgePhase === "cancelled") return;
            badgePhase = "revealed";
            syncBadges();
          }, SESSION_HOTKEY_BADGE_DELAY_MS);
        }
        return;
      }
      setSessionHotkeyBadgeState({
        active: true,
        modifier: mod,
        slots: computeSessionHotkeySlots(),
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      heldCodesRef.current = updateHeldModifierCodes(heldCodesRef.current, {
        type: "keydown",
        key: e.key,
        code: e.code,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
      });

      if (e.isComposing) return;
      if (isShortcutRecordingActive()) {
        resetModifiers();
        return;
      }

      const eventShape: SessionHotkeyEvent = {
        key: e.key,
        code: e.code,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        repeat: e.repeat,
        isComposing: e.isComposing,
      };

      // Custom user remaps win even when they include Shift (e.g. mod+shift+@).
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.repeat &&
        customRemapClaimingNumberChord(eventShape)
      ) {
        cancelPendingBadgeReveal();
        syncBadges();
        return;
      }

      const slot = matchSessionNumberSlot(eventShape);
      if (
        slot !== null &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        !e.repeat
      ) {
        // While the Ctrl+Tab MRU panel is open, useSessionMruNav owns Ctrl+digit.
        if (getSessionMruPanelState() !== null && !e.metaKey) return;
        if (suppressed({ forBadge: false })) return;
        // A real digit keydown carrying metaKey/ctrlKey is ground truth (covers
        // Cmd+Tab app switch into Grok where Meta keydown is not re-delivered).
        // Passive MutationObserver ticks only use heldCodesRef, so badges never
        // resurrect from a swallowed keyup.
        if (e.metaKey) {
          heldCodesRef.current = new Set(heldCodesRef.current);
          heldCodesRef.current.add("MetaLeft");
        }
        if (e.ctrlKey) {
          heldCodesRef.current = new Set(heldCodesRef.current);
          heldCodesRef.current.add("ControlLeft");
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        openSessionNumberSlot(slot, { onOpened: () => syncBadges() });
        return;
      }

      if (e.key === "Escape") {
        resetModifiers();
        return;
      }

      if (e.key === "Meta" || e.code === "MetaLeft" || e.code === "MetaRight") {
        windowFocusedRef.current = true;
      }

      // Any non-session key (e.g. Cmd+C/V/Z/K), extra modifier (Shift/Alt), or
      // simultaneous Meta+Control chord (e.g. Cmd+Ctrl+F/Space) means the user
      // is operating something else; cancel pending badge reveal for this hold.
      const bothPrimaryModsHeld =
        metaHeldFromCodes(heldCodesRef.current) &&
        ctrlHeldFromCodes(heldCodesRef.current);
      if (
        heldCodesRef.current.size > 0 &&
        (!isPrimarySessionModifierKey(e) ||
          e.shiftKey ||
          e.altKey ||
          bothPrimaryModsHeld)
      ) {
        cancelPendingBadgeReveal();
      }

      syncBadges();
    };

    const onKeyUp = (e: KeyboardEvent) => {
      heldCodesRef.current = updateHeldModifierCodes(heldCodesRef.current, {
        type: "keyup",
        key: e.key,
        code: e.code,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
      });
      syncBadges();
    };

    const onPointerOrWheel = () => {
      // Cmd+Click / Cmd+Scroll during the delay window is a non-session action.
      if (heldCodesRef.current.size > 0) {
        cancelPendingBadgeReveal();
      }
    };

    const onWindowBlur = () => {
      windowFocusedRef.current = false;
      resetModifiers();
    };
    const onWindowFocus = () => {
      windowFocusedRef.current = true;
      resetModifiers();
    };
    const onVisibilityChange = () => {
      // Always reset on visibility transitions (both hide and show): macOS tab
      // switcher / occlusion transitions do not guarantee a matching keyup.
      resetModifiers();
    };

    const sidebarRoot = document.body;
    let syncRaf: number | null = null;
    const scheduleSync = () => {
      if (heldCodesRef.current.size === 0) return;
      if (syncRaf !== null) return;
      const run = () => {
        syncRaf = null;
        syncBadges();
      };
      if (typeof window.requestAnimationFrame === "function") {
        syncRaf = window.requestAnimationFrame(run);
      } else {
        syncBadges();
      }
    };
    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(scheduleSync)
        : null;
    observer?.observe(sidebarRoot, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "aria-hidden", "inert", "data-session-id", "data-archived"],
    });

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("pointerdown", onPointerOrWheel, {
      capture: true,
      passive: true,
    });
    window.addEventListener("wheel", onPointerOrWheel, {
      capture: true,
      passive: true,
    });
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      clearBadgeTimer();
      observer?.disconnect();
      if (syncRaf !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(syncRaf);
      }
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("pointerdown", onPointerOrWheel, true);
      window.removeEventListener("wheel", onPointerOrWheel, true);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearSessionHotkeyBadges();
    };
  }, [enabled]);
}
