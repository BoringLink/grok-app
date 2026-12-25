/**
 * Window-level Cmd (macOS) / Ctrl (Windows & Linux) + 1…9 session selection and
 * order badges while the modifier is held.
 *
 * - Plain modifier hold only sets inline row badges (never opens a modal, so
 *   Cmd+C / Cmd+V stay untouched).
 * - Cmd/Ctrl+0 is never claimed, leaving zoom reset intact.
 * - Custom user remaps of remappable shortcuts onto a number chord win over it.
 * - `Cmd+Tab` app-switch swallows Meta keyup on macOS: window blur,
 *   `visibilitychange`, Escape, and modifier-less keyups all clear badges.
 */

import { useEffect, useRef } from "react";
import * as api from "@/lib/api";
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
  customRemapClaimingNumberChord,
  isSessionHotkeySuppressed,
  matchSessionNumberSlot,
  nextModifierHeldAfterKeyup,
  sessionNumberSlots,
  type SessionHotkeyEvent,
} from "@/lib/sessionHotkeys";

const OVERLAY_OR_MENU_SELECTOR = ".overlay:not(.session-mru-overlay), .context-menu";
const CLOSED_REVEAL_SELECTOR = ".tree-reveal[aria-hidden='true'], [hidden], [inert]";

function isMetaKeyEvent(e: { key: string; code?: string }): boolean {
  return e.key === "Meta" || e.code === "MetaLeft" || e.code === "MetaRight";
}

function isCtrlKeyEvent(e: { key: string; code?: string }): boolean {
  return (
    e.key === "Control" || e.code === "ControlLeft" || e.code === "ControlRight"
  );
}

/** Visible sidebar session ids in visual order (expanded, non-closing rows). */
export function readVisibleSidebarSessionIds(
  root: ParentNode = document,
): string[] {
  const sidebar = querySidebarEl(root as Document);
  if (!sidebar) return [];
  const ids: string[] = [];
  sidebar.querySelectorAll<HTMLElement>(".tree-l3[data-session-id]").forEach((el) => {
    if (el.closest(CLOSED_REVEAL_SELECTOR)) return;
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
    return sessionNumberSlots(
      loadSessionMru(),
      visibleIds,
      null,
      visibleIds,
    );
  }
  let liveIds: readonly string[] = [];
  let currentId: string | null | undefined = null;
  try {
    liveIds = bridge.getLiveIds();
    currentId = bridge.getCurrentId();
  } catch {
    return [];
  }
  return sessionNumberSlots(
    loadSessionMru(),
    visibleIds,
    currentId,
    liveIds,
  );
}

export type OpenSessionBySlotOptions = {
  /** Called after opening via bridge (keeps badges in sync). */
  onOpened?: (sessionId: string) => void;
};

/**
 * Open a 1-based number slot. Returns `true` only when a live target existed
 * and was dispatched (so callers know whether to preventDefault).
 */
export function openSessionNumberSlot(
  slot: number,
  opts?: OpenSessionBySlotOptions,
): boolean {
  if (slot < 1 || slot > 9) return false;
  const targetId = computeSessionHotkeySlots()[slot - 1];
  if (!targetId) return false;

  saveSessionMru(touchSessionMru(loadSessionMru(), targetId));

  const bridge = getSessionHotkeyBridge();
  try {
    if (bridge) {
      bridge.openById(targetId);
    } else if (typeof window !== "undefined") {
      // Fallback for isolated hosts where the MRU hook is not mounted.
      window.dispatchEvent(
        new CustomEvent<{ sessionId: string }>(
          "grok:open-session-by-id",
          { detail: { sessionId: targetId } },
        ),
      );
      if (api.isTauri()) {
        void import("@tauri-apps/api/event")
          .then(({ emit }) =>
            emit("tray://open-session", { sessionId: targetId }),
          )
          .catch((err: unknown) => {
            console.warn("session hotkey open emit failed", err);
          });
      }
    }
  } catch (err) {
    console.warn("session hotkey open failed", err);
  }
  opts?.onOpened?.(targetId);
  return true;
}

export function useSessionHotkeyNav(opts?: {
  /** Gate hook on/off (default true). */
  enabled?: boolean;
}): void {
  const enabled = opts?.enabled !== false;
  const metaHeldRef = useRef(false);
  const ctrlHeldRef = useRef(false);
  const windowFocusedRef = useRef(true);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      clearSessionHotkeyBadges();
      return;
    }

    windowFocusedRef.current =
      document.visibilityState !== "hidden";

    const suppressed = () => {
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
          sidebarHidden: querySidebarEl() === null,
          overlayOpen: isSessionOverlayOrMenuOpen(),
          recording: isShortcutRecordingActive(),
          settingsOpen: isSessionSettingsPageOpen(),
          windowFocused:
            windowFocusedRef.current && document.visibilityState !== "hidden",
        })
      );
    };

    const activeModifier = (): "meta" | "ctrl" | null => {
      if (metaHeldRef.current) return "meta";
      if (ctrlHeldRef.current) return "ctrl";
      return null;
    };

    const syncBadges = () => {
      const mod = activeModifier();
      if (!mod || suppressed()) {
        clearSessionHotkeyBadges();
        return;
      }
      setSessionHotkeyBadgeState({
        active: true,
        modifier: mod,
        slots: computeSessionHotkeySlots(),
      });
    };

    const resetModifiers = () => {
      metaHeldRef.current = false;
      ctrlHeldRef.current = false;
      clearSessionHotkeyBadges();
    };

    const onKeyDown = (e: KeyboardEvent) => {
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

      // Number chord is checked before flag tracking so swallowed Meta keyup
      // never blocks a real Cmd+number press.
      const slot = matchSessionNumberSlot(eventShape);
      if (
        slot !== null &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.repeat
      ) {
        // While the Ctrl+Tab MRU panel is open, useSessionMruNav owns Ctrl+digit.
        if (getSessionMruPanelState() !== null && !e.metaKey) {
          syncBadges();
          return;
        }
        if (suppressed()) return;
        if (customRemapClaimingNumberChord(eventShape)) return;
        // Only top-row Shift+number (e.g. Cmd+!) is excluded; Numpad1..9 with Shift is fine.
        const isNumpad = /^Numpad[1-9]$/.test(e.code);
        if (e.shiftKey && !isNumpad) return;

        e.preventDefault();
        e.stopImmediatePropagation();
        openSessionNumberSlot(slot, { onOpened: () => syncBadges() });
        return;
      }

      if (e.key === "Escape") {
        resetModifiers();
        return;
      }

      if (isMetaKeyEvent(e)) {
        windowFocusedRef.current = true;
        metaHeldRef.current = true;
      } else if (e.metaKey) metaHeldRef.current = true;
      else metaHeldRef.current = false;

      if (isCtrlKeyEvent(e)) ctrlHeldRef.current = true;
      else if (e.ctrlKey) ctrlHeldRef.current = true;
      else ctrlHeldRef.current = false;

      syncBadges();
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const next = nextModifierHeldAfterKeyup(
        { metaHeld: metaHeldRef.current, ctrlHeld: ctrlHeldRef.current },
        {
          key: e.key,
          code: e.code,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
        },
      );
      metaHeldRef.current = next.metaHeld;
      ctrlHeldRef.current = next.ctrlHeld;
      syncBadges();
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
      if (document.visibilityState === "hidden") {
        resetModifiers();
      } else {
        syncBadges();
      }
    };

    const sidebarRoot = document.body;
    let syncRaf: number | null = null;
    const scheduleSync = () => {
      if (!metaHeldRef.current && !ctrlHeldRef.current) return;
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
      attributeFilter: ["class", "aria-hidden", "inert", "data-session-id"],
    });

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      observer?.disconnect();
      if (syncRaf !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(syncRaf);
      }
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearSessionHotkeyBadges();
    };
  }, [enabled]);
}
