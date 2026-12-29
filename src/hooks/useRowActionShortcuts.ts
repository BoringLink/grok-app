/**
 * Shared capture-phase chords for the hovered, focused, or current row.
 * The same actions as that row's context menu. One window listener; each
 * surface registers a handler.
 */

import { useEffect, useRef } from "react";
import { isTypingTarget } from "@/lib/a11yFocus";
import { matchGlobalShortcut } from "@/lib/shortcuts";
import { isShortcutRecordingActive } from "@/lib/shortcutRemap";
import {
  matchRowActionKey,
  resolveRowActionTarget,
  resolveRowTarget,
  rowActionAllowed,
  rowChordBlocked,
  type RowActionId,
  type RowActionTarget,
} from "@/lib/rowActionShortcuts";

export type RowActionShortcutHost = {
  enabled?: boolean;
  selectMode?: boolean;
  onAction: (target: RowActionTarget, action: RowActionId) => boolean;
};

type Handler = () => RowActionShortcutHost;

const handlers = new Set<Handler>();
let hover: RowActionTarget | null = null;
let listening = false;

function closestEl(el: EventTarget | null | undefined, sel: string): boolean {
  return Boolean(
    el &&
      typeof (el as HTMLElement).closest === "function" &&
      (el as HTMLElement).closest(sel),
  );
}

function inComposer(el: EventTarget | null | undefined): boolean {
  return closestEl(el, ".composer-editor-tiptap, .composer-editor-wrap");
}

function typingBlocksRowChord(e: KeyboardEvent): boolean {
  const typing =
    isTypingTarget(e.target) || isTypingTarget(document.activeElement);
  if (!typing) return false;
  // Composer keeps chords so the current chat can be operated. Other fields
  // (editor, find, terminal, row rename) own the keyboard.
  return !(inComposer(e.target) || inComposer(document.activeElement));
}

function onPointer(e: PointerEvent) {
  hover = resolveRowTarget(e.target);
}

function onKey(e: KeyboardEvent) {
  if (e.repeat) return;
  if (isShortcutRecordingActive()) return;
  if (rowChordBlocked()) return;
  if (typingBlocksRowChord(e)) return;

  const action = matchRowActionKey(e);
  if (!action) return;
  if (
    matchGlobalShortcut({
      key: e.key.toLowerCase(),
      mod: Boolean(e.metaKey || e.ctrlKey),
      shift: e.shiftKey,
      alt: e.altKey,
      typing: isTypingTarget(e.target) || isTypingTarget(document.activeElement),
    })
  ) {
    return;
  }

  const target = resolveRowActionTarget(hover, document.activeElement);
  if (!target || !rowActionAllowed(target.kind, action)) return;

  for (const read of handlers) {
    const host = read();
    if (host.enabled === false) continue;
    if (
      host.selectMode &&
      (target.kind === "session" || target.kind === "remote-session")
    ) {
      continue;
    }
    if (!host.onAction(target, action)) continue;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    return;
  }
}

function setListening(on: boolean) {
  if (on === listening) return;
  listening = on;
  if (on) {
    document.addEventListener("pointerover", onPointer, true);
    window.addEventListener("keydown", onKey, true);
    return;
  }
  document.removeEventListener("pointerover", onPointer, true);
  window.removeEventListener("keydown", onKey, true);
  hover = null;
}

export function useRowActionShortcuts(host: RowActionShortcutHost): void {
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(() => {
    const read = () => hostRef.current;
    handlers.add(read);
    setListening(true);
    return () => {
      handlers.delete(read);
      if (handlers.size === 0) setListening(false);
    };
  }, []);
}
