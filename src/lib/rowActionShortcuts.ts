/**
 * List-row action chords (sessions, projects, tasks, remote chats).
 * Display-only — not remappable. Hover, row focus, or the current chat can
 * run the same chords as that row's context menu.
 * Letter actions need Cmd/Ctrl so a stray key cannot pin, archive, or delete.
 */

import type { ContextMenuItem } from "@/components/ContextMenu";
import { detectAppPlatform, type AppPlatform } from "@/lib/appPlatform";
import {
  DEFAULT_SHORTCUT_CHORDS,
  formatChordDisplay,
} from "@/lib/shortcutRemap";

export type RowActionId =
  | "rename"
  | "pin"
  | "archive"
  | "delete"
  | "fork";

export type RowActionKind = "session" | "project" | "task" | "remote-session";

export type RowActionTarget = {
  kind: RowActionKind;
  id: string;
};

const CHORDS: Record<RowActionId, string> = {
  rename: DEFAULT_SHORTCUT_CHORDS.sessionRename,
  pin: DEFAULT_SHORTCUT_CHORDS.sessionPin,
  archive: DEFAULT_SHORTCUT_CHORDS.sessionArchive,
  fork: DEFAULT_SHORTCUT_CHORDS.sessionFork,
  delete: DEFAULT_SHORTCUT_CHORDS.sessionDelete,
};

function chordForLetter(letter: string, shift: boolean): RowActionId | null {
  const chord = shift ? `mod+shift+${letter}` : `mod+${letter}`;
  for (const action of Object.keys(CHORDS) as RowActionId[]) {
    if (CHORDS[action] === chord) return action;
  }
  return null;
}

export function rowActionShortcutDisplay(
  action: RowActionId,
  platform: AppPlatform = detectAppPlatform(),
): string {
  const plat = platform === "mac" ? "mac" : "win";
  return formatChordDisplay(CHORDS[action], plat);
}

export function withMenuShortcut(
  item: ContextMenuItem,
  action: RowActionId,
  platform?: AppPlatform,
): ContextMenuItem {
  return {
    ...item,
    shortcut: rowActionShortcutDisplay(action, platform),
    shortcutAction: action,
  };
}

export function findMenuShortcutItem(
  items: readonly ContextMenuItem[],
  action: RowActionId,
): ContextMenuItem | null {
  for (const item of items) {
    if (item.shortcutAction === action && !item.disabled && item.onClick) {
      return item;
    }
  }
  return null;
}

export function matchRowActionKey(e: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}): RowActionId | null {
  if (e.isComposing || e.keyCode === 229) return null;
  const mod = Boolean(e.metaKey || e.ctrlKey);
  const key = e.key;

  if (!mod || e.altKey || key.length !== 1) return null;
  return chordForLetter(key.toLowerCase(), Boolean(e.shiftKey));
}

export function rowActionAllowed(
  kind: RowActionKind,
  action: RowActionId,
): boolean {
  if (kind === "session") return true;
  if (kind === "project") {
    return action === "rename" || action === "pin" || action === "delete";
  }
  return action === "rename" || action === "delete";
}

export function rowChordBlocked(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector(
      ".context-menu, .overlay, .modal, .search-panel, .settings-page, .slash-palette",
    ),
  );
}

function rowTargetSelector(target: RowActionTarget): string {
  const id = CSS.escape(target.id);
  if (target.kind === "session") return `.tree-l3[data-session-id="${id}"]`;
  if (target.kind === "remote-session") {
    return `[data-remote-session-key="${id}"]`;
  }
  if (target.kind === "project") {
    return `.tree-l2[data-project-reorder-id="${id}"]`;
  }
  return `[data-task-id="${id}"]`;
}

function liveHover(hover: RowActionTarget | null): RowActionTarget | null {
  if (!hover || typeof document === "undefined") return null;
  return document.querySelector(rowTargetSelector(hover)) ? hover : null;
}

/** Hovered row, else the focused row, else the current chat. */
export function resolveRowActionTarget(
  hover: RowActionTarget | null,
  activeEl: EventTarget | null | undefined,
): RowActionTarget | null {
  const live = liveHover(hover);
  if (live) return live;
  const focused = resolveRowTarget(activeEl);
  if (focused) return focused;
  if (typeof document === "undefined") return null;
  return resolveRowTarget(
    document.querySelector(".tree-l3--active[data-session-id]"),
  );
}

export function resolveRowTarget(
  el: EventTarget | null | undefined,
): RowActionTarget | null {
  if (!el || typeof (el as HTMLElement).closest !== "function") return null;
  const node = el as HTMLElement;
  const session = node.closest<HTMLElement>(".tree-l3[data-session-id]");
  if (session?.dataset.sessionId) {
    return { kind: "session", id: session.dataset.sessionId };
  }
  const remote = node.closest<HTMLElement>("[data-remote-session-key]");
  if (remote?.dataset.remoteSessionKey) {
    return { kind: "remote-session", id: remote.dataset.remoteSessionKey };
  }
  const project = node.closest<HTMLElement>(".tree-l2[data-project-reorder-id]");
  if (project?.dataset.projectReorderId) {
    return { kind: "project", id: project.dataset.projectReorderId };
  }
  const task = node.closest<HTMLElement>("[data-task-id]");
  if (task?.dataset.taskId) {
    return { kind: "task", id: task.dataset.taskId };
  }
  return null;
}

export function tipWithShortcut(label: string, action: RowActionId): string {
  return `${label}  ${rowActionShortcutDisplay(action)}`;
}
