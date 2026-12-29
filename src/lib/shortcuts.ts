/** Keyboard shortcut catalog + global chord matchers (help, Settings, App keydown). */

import { loadComposerEnterInsertsLive } from "@/lib/composerEnterInsertsLive";
import {
  loadComposerSendKeyPref,
  type ComposerSendKeyPref,
} from "@/lib/composerSendKey";
import {
  DEFAULT_SHORTCUT_CHORDS,
  UNBOUND_CHORD,
  buildEffectiveChordMap,
  chordMatchesContext,
  effectiveShortcutChord,
  formatChordDisplay,
  loadShortcutRemaps,
  type ShortcutRemapMap,
} from "@/lib/shortcutRemap";
import {
  SHORTCUT_KEYS_OFF,
  loadVoiceHotkeyEnabled,
  shouldFireLiveVoiceHotkey,
} from "@/lib/voiceHotkeyPref";

export type ShortcutGroup =
  | "workbench"
  | "navigation"
  | "view"
  | "diagnostics"
  | "input";

/**
 * When a remappable chord may fire:
 * - `global` — app shell / workbench (palette, settings, sidebar, doctor, …)
 * - `chat-focus` — conversation surface (find-in-chat, copy last reply, send, stop)
 *
 * Used for Settings scope column and optional cross-scope conflict ignoring.
 * Does not change App capture matching by itself.
 */
export type ShortcutScope = "global" | "chat-focus";

export type ShortcutId =
  | "search"
  | "findInChat"
  | "newChat"
  | "send"
  | "newline"
  | "steer"
  | "stop"
  | "copyLastReply"
  | "toggleSidebar"
  | "toggleRightPane"
  | "sideFiles"
  | "sideBrowser"
  | "sideTasks"
  | "sideTerminal"
  | "closeSideTab"
  | "quit"
  | "sidebarSessionNav"
  | "recentSessionMru"
  | "sessionNumberSelect"
  | "settings"
  | "help"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "doctor"
  | "liveVoice"
  | "promptHistory"
  | "typeToFocus"
  | "sessionRename"
  | "sessionPin"
  | "sessionArchive"
  | "sessionFork"
  | "sessionDelete";

export type ShortcutRow = {
  id: ShortcutId;
  /** i18n message key for the action label */
  labelKey: string;
  group: ShortcutGroup;
  /** Where the action applies (Settings column + conflict scope). */
  scope: ShortcutScope;
  /** Display keys for mac (⌘ is replaced at render time if needed) */
  mac: string;
  /** Display keys for win/linux */
  win: string;
};

/**
 * Stable catalog id order — same as SHORTCUTS.
 * Includes display-only rows (send, newline, steer, stop, quit,
 * sidebarSessionNav, recentSessionMru, sessionNumberSelect, zoom*,
 * promptHistory, typeToFocus, session row actions)
 * that are not matched by {@link matchGlobalShortcut}.
 */
export const SHORTCUT_IDS: readonly ShortcutId[] = [
  "search",
  "findInChat",
  "newChat",
  "send",
  "newline",
  "steer",
  "stop",
  "copyLastReply",
  "toggleSidebar",
  "toggleRightPane",
  "sideFiles",
  "sideBrowser",
  "sideTasks",
  "sideTerminal",
  "closeSideTab",
  "quit",
  "sidebarSessionNav",
  "recentSessionMru",
  "sessionNumberSelect",
  "settings",
  "help",
  "zoomIn",
  "zoomOut",
  "zoomReset",
  "doctor",
  "liveVoice",
  "promptHistory",
  "typeToFocus",
  "sessionRename",
  "sessionPin",
  "sessionArchive",
  "sessionFork",
  "sessionDelete",
];

/**
 * Catalog of shortcuts shown in Settings → Keyboard / help.
 *
 * `send` display strings are patched via {@link sendShortcutDisplay} / optional
 * send pref args (Settings → Composer Enter vs mod-enter).
 */
export const SHORTCUTS: ShortcutRow[] = [
  {
    id: "search",
    labelKey: "shortcuts.search",
    group: "workbench",
    scope: "global",
    mac: "⌘ K",
    win: "Ctrl K",
  },
  {
    id: "findInChat",
    labelKey: "shortcuts.findInChat",
    group: "workbench",
    scope: "chat-focus",
    mac: "⌘ F",
    win: "Ctrl F",
  },
  {
    id: "newChat",
    labelKey: "shortcuts.newChat",
    group: "workbench",
    scope: "global",
    mac: "⌘ N",
    win: "Ctrl N",
  },
  {
    id: "send",
    labelKey: "shortcuts.send",
    group: "workbench",
    scope: "chat-focus",
    // Product default: plain Enter (mod-enter only when Settings → Composer pref is set).
    mac: "↵",
    win: "Enter",
  },
  {
    // Inverse of send (Settings → Composer). Display patched via send pref.
    id: "newline",
    labelKey: "shortcuts.newline",
    group: "workbench",
    scope: "chat-focus",
    mac: "⇧ ↵",
    win: "Shift Enter",
  },
  {
    // Composer-local. Matches Grok Build CLI default mid-turn chord (Ctrl+Enter).
    id: "steer",
    labelKey: "shortcuts.steer",
    group: "workbench",
    scope: "chat-focus",
    mac: "⌃ ↵",
    win: "Ctrl Enter",
  },
  {
    id: "stop",
    labelKey: "shortcuts.stop",
    group: "workbench",
    scope: "chat-focus",
    mac: "Esc",
    win: "Esc",
  },
  {
    id: "copyLastReply",
    labelKey: "shortcuts.copyLastReply",
    group: "workbench",
    scope: "chat-focus",
    mac: "⌘ ⇧ C",
    win: "Ctrl Shift C",
  },
  {
    id: "toggleSidebar",
    labelKey: "shortcuts.toggleSidebar",
    group: "navigation",
    scope: "global",
    mac: "⌘ B",
    win: "Ctrl B",
  },
  {
    id: "toggleRightPane",
    labelKey: "shortcuts.toggleRightPane",
    group: "navigation",
    scope: "global",
    mac: "⌥ ⌘ B",
    win: "Alt Ctrl B",
  },
  {
    id: "sideFiles",
    labelKey: "shortcuts.sideFiles",
    group: "navigation",
    scope: "global",
    mac: "⌘ P",
    win: "Ctrl P",
  },
  {
    id: "sideBrowser",
    labelKey: "shortcuts.sideBrowser",
    group: "navigation",
    scope: "global",
    mac: UNBOUND_CHORD,
    win: UNBOUND_CHORD,
  },
  {
    id: "sideTasks",
    labelKey: "shortcuts.sideTasks",
    group: "navigation",
    scope: "global",
    mac: "⌘ T",
    win: "Ctrl T",
  },
  {
    /** Open a terminal tab in the Side Workbench (⌘` / Ctrl `). */
    id: "sideTerminal",
    labelKey: "shortcuts.sideTerminal",
    group: "navigation",
    scope: "global",
    mac: "⌘ `",
    win: "Ctrl `",
  },
  {
    // Display-only: SideWorkbench capture handler. When side tabs exist →
    // close active tab; when empty → host closes the window (⌘W default).
    id: "closeSideTab",
    labelKey: "shortcuts.closeSideTab",
    group: "navigation",
    scope: "global",
    mac: "⌘ W",
    win: "Ctrl W",
  },
  {
    // Display-only: Ctrl+Q twice (toast, then quit). Not remappable.
    id: "quit",
    labelKey: "shortcuts.quit",
    group: "workbench",
    scope: "global",
    mac: "⌃ Q",
    win: "Ctrl Q",
  },
  {
    // Sidebar-local j/k (not global mod). App handles when focus is in the
    // session list / sidebar; never steals from inputs. Display-only here.
    id: "sidebarSessionNav",
    labelKey: "shortcuts.sidebarSessionNav",
    group: "navigation",
    scope: "global",
    mac: "J / K · ↑ / ↓",
    win: "J / K · ↑ / ↓",
  },
  {
    // Ctrl+Tab on every OS (Cmd+Tab is the macOS app switcher). App handles
    // it ctrl-only, not the remappable mod matcher.
    id: "recentSessionMru",
    labelKey: "shortcuts.recentSessionMru",
    group: "navigation",
    scope: "global",
    mac: "⌃ Tab · ⌃ ⇧ Tab",
    win: "Ctrl Tab · Ctrl Shift Tab",
  },
  {
    // Display-only: Cmd+1…9 on macOS / Ctrl+1…9 elsewhere handled by
    // useSessionHotkeyNav; Cmd/Ctrl+0 stays on zoom reset.
    id: "sessionNumberSelect",
    labelKey: "shortcuts.sessionNumberSelect",
    group: "navigation",
    scope: "global",
    mac: "⌘ 1–9",
    win: "Ctrl 1–9",
  },
  {
    id: "settings",
    labelKey: "shortcuts.settings",
    group: "navigation",
    scope: "global",
    mac: "⌘ ,",
    win: "Ctrl ,",
  },
  {
    id: "help",
    labelKey: "shortcuts.help",
    group: "navigation",
    scope: "global",
    mac: "⌘ /",
    win: "Ctrl /",
  },
  {
    id: "zoomIn",
    labelKey: "shortcuts.zoomIn",
    group: "view",
    scope: "global",
    mac: "⌘ +",
    win: "Ctrl +",
  },
  {
    id: "zoomOut",
    labelKey: "shortcuts.zoomOut",
    group: "view",
    scope: "global",
    mac: "⌘ -",
    win: "Ctrl -",
  },
  {
    id: "zoomReset",
    labelKey: "shortcuts.zoomReset",
    group: "view",
    scope: "global",
    mac: "⌘ 0",
    win: "Ctrl 0",
  },
  {
    id: "doctor",
    labelKey: "shortcuts.doctor",
    group: "diagnostics",
    scope: "global",
    mac: "⌘ ⇧ D",
    win: "Ctrl Shift D",
  },
  {
    id: "liveVoice",
    labelKey: "shortcuts.liveVoice",
    group: "input",
    scope: "global",
    mac: "⌘ ⇧ V",
    win: "Ctrl Shift V",
  },
  {
    // Composer-local: ↑/↓ on empty draft or while browsing prompt history.
    id: "promptHistory",
    labelKey: "shortcuts.promptHistory",
    group: "input",
    scope: "chat-focus",
    mac: "↑ / ↓",
    win: "↑ / ↓",
  },
  {
    // Printable keys outside inputs focus the composer (type-to-focus).
    id: "typeToFocus",
    labelKey: "shortcuts.typeToFocus",
    group: "input",
    scope: "global",
    mac: "A-Z …",
    win: "A-Z …",
  },
  {
    id: "sessionRename",
    labelKey: "shortcuts.sessionRename",
    group: "navigation",
    scope: "global",
    mac: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionRename, "mac"),
    win: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionRename, "win"),
  },
  {
    id: "sessionPin",
    labelKey: "shortcuts.sessionPin",
    group: "navigation",
    scope: "global",
    mac: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionPin, "mac"),
    win: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionPin, "win"),
  },
  {
    id: "sessionArchive",
    labelKey: "shortcuts.sessionArchive",
    group: "navigation",
    scope: "global",
    mac: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionArchive, "mac"),
    win: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionArchive, "win"),
  },
  {
    id: "sessionFork",
    labelKey: "shortcuts.sessionFork",
    group: "navigation",
    scope: "global",
    mac: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionFork, "mac"),
    win: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionFork, "win"),
  },
  {
    id: "sessionDelete",
    labelKey: "shortcuts.sessionDelete",
    group: "navigation",
    scope: "global",
    mac: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionDelete, "mac"),
    win: formatChordDisplay(DEFAULT_SHORTCUT_CHORDS.sessionDelete, "win"),
  },
];

/** Resolve catalog scope for an id (defaults to `global` for unknown ids). */
export function shortcutScope(id: ShortcutId): ShortcutScope {
  const row = SHORTCUTS.find((s) => s.id === id);
  return row?.scope ?? "global";
}

/**
 * Catalog ids handled by {@link matchGlobalShortcut} (mod-based App capture handler).
 * Not included: `send` / `newline` / `steer` (composer-local), `stop` (Esc
 * special-cased in App for order vs overlays), `sidebarSessionNav`
 * (plain j/k when focus is in the sidebar
 * session list), `recentSessionMru` (Ctrl+Tab / Ctrl+Shift+Tab, ctrl-only),
 * `sessionNumberSelect` (Cmd/Ctrl+1…9 via useSessionHotkeyNav),
 * `closeSideTab` (⌘W / Ctrl+W handled in SideWorkbench — only
 * steals when tabs are open), `quit` (Ctrl+Q twice via `useDoublePressQuit`),
 * `zoomIn` / `zoomOut` / `zoomReset` (`installZoomHotkeys` in main),
 * `promptHistory` (composer ↑/↓), `typeToFocus` (printable-key capture).
 */
export const GLOBAL_MOD_SHORTCUT_IDS = [
  "search",
  "findInChat",
  "newChat",
  "settings",
  "help",
  "doctor",
  "liveVoice",
  "copyLastReply",
  "toggleSidebar",
  "toggleRightPane",
  "sideFiles",
  "sideBrowser",
  "sideTasks",
  "sideTerminal",
] as const satisfies readonly ShortcutId[];

export type GlobalModShortcutId = (typeof GLOBAL_MOD_SHORTCUT_IDS)[number];

/** Normalized chord state for pure global matching (no DOM). */
export type ShortcutChordContext = {
  /** Lowercased `KeyboardEvent.key` (e.g. "k", ",", "/") */
  key: string;
  /** metaKey || ctrlKey */
  mod: boolean;
  shift: boolean;
  alt: boolean;
  /** True when focus is input / textarea / contenteditable */
  typing: boolean;
};

/** Optional gates for {@link matchGlobalShortcut} / catalog display. */
export type MatchGlobalShortcutOpts = {
  /**
   * When false, the Live Voice catalog chord does not match
   * (composer / slash / menus stay available). Defaults to loaded pref / true.
   */
  voiceHotkeyEnabled?: boolean;
};

function resolveVoiceHotkeyEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (typeof localStorage !== "undefined") {
    try {
      return loadVoiceHotkeyEnabled();
    } catch {
      /* private mode / non-browser */
    }
  }
  return true;
}

/**
 * Match mod-based global shortcuts that App handles in the capture-phase keydown.
 *
 * Esc-stop stays special-cased in App (handler order / non-mod semantics).
 * See comment on {@link GLOBAL_MOD_SHORTCUT_IDS}.
 *
 * Effective chords come from catalog defaults + optional user remaps
 * ({@link loadShortcutRemaps}). Pass `remaps` explicitly in tests; runtime
 * loads from localStorage when omitted.
 *
 * Behavior (mod chords — safe while the composer or other fields own focus):
 * - findInChat / newChat / settings / search / help / doctor / copyLastReply /
 *   liveVoice / toggleSidebar / sideFiles / sideBrowser / sideTasks / sideTerminal all
 *   match while typing (⌘/Ctrl required; does not steal plain keystrokes)
 * - liveVoice is suppressed when {@link shouldFireLiveVoiceHotkey} is false
 * - App still toggles Settings open/closed from the matched id (leave Settings
 *   from a focused settings field via the same chord)
 */
export function matchGlobalShortcut(
  ctx: ShortcutChordContext,
  remaps?: ShortcutRemapMap | null,
  opts?: MatchGlobalShortcutOpts,
): GlobalModShortcutId | null {
  const map =
    remaps !== undefined && remaps !== null
      ? remaps
      : typeof localStorage !== "undefined"
        ? loadShortcutRemaps()
        : {};
  const voiceHotkeyEnabled = resolveVoiceHotkeyEnabled(opts?.voiceHotkeyEnabled);

  // Default catalog chords never use Alt; reject Alt unless a remap includes it.
  // (Bare OS/browser Alt chords stay unclaimed.)

  for (const id of GLOBAL_MOD_SHORTCUT_IDS) {
    const chord = effectiveShortcutChord(id, map);
    if (
      !chordMatchesContext(chord, {
        key: ctx.key,
        mod: ctx.mod,
        shift: ctx.shift,
        alt: ctx.alt,
      })
    ) {
      continue;
    }
    // Live Voice hotkey can be disabled in Settings (composer / menus still work).
    if (id === "liveVoice" && !shouldFireLiveVoiceHotkey(voiceHotkeyEnabled)) {
      continue;
    }
    return id;
  }

  return null;
}

/** Group order for Settings → Keyboard (and optional help grouping). */
export const SHORTCUT_GROUP_ORDER: ShortcutGroup[] = [
  "workbench",
  "navigation",
  "view",
  "diagnostics",
  "input",
];

/** Scope order for Settings / help when grouping by {@link ShortcutScope}. */
export const SHORTCUT_SCOPE_ORDER: ShortcutScope[] = ["global", "chat-focus"];

/** Display keys for the Send catalog row from the composer send-key preference. */
export function sendShortcutDisplay(pref: ComposerSendKeyPref): {
  mac: string;
  win: string;
} {
  if (pref === "mod-enter") {
    return { mac: "⌘ ↵", win: "Ctrl Enter" };
  }
  return { mac: "↵", win: "Enter" };
}

/** Inverse of {@link sendShortcutDisplay} — newline chord for the same pref. */
export function newlineShortcutDisplay(pref: ComposerSendKeyPref): {
  mac: string;
  win: string;
} {
  if (pref === "mod-enter") {
    return { mac: "↵", win: "Enter" };
  }
  return { mac: "⇧ ↵", win: "Shift Enter" };
}

const STEER_CHORD = { mac: "⌃ ↵", win: "Ctrl Enter" } as const;

/**
 * Steer row in the shortcut list.
 * Off: Ctrl+Enter only (Grok Build CLI chord).
 * On: the send key also inserts into a live turn, so the hint lists both.
 */
export function steerShortcutDisplay(opts: {
  enterInsertsLive: boolean;
  sendPref: ComposerSendKeyPref;
}): { mac: string; win: string } {
  if (!opts.enterInsertsLive) return { ...STEER_CHORD };
  const send = sendShortcutDisplay(opts.sendPref);
  const mac =
    send.mac === STEER_CHORD.mac ? STEER_CHORD.mac : `${send.mac} / ${STEER_CHORD.mac}`;
  const win =
    send.win === STEER_CHORD.win ? STEER_CHORD.win : `${send.win} / ${STEER_CHORD.win}`;
  return { mac, win };
}

function resolveSendPref(pref?: ComposerSendKeyPref): ComposerSendKeyPref {
  if (pref !== undefined) return pref;
  if (typeof localStorage !== "undefined") {
    try {
      return loadComposerSendKeyPref();
    } catch {
      /* private mode / non-browser */
    }
  }
  return "enter";
}

function resolveEnterInsertsLive(flag?: boolean): boolean {
  if (flag !== undefined) return flag;
  if (typeof localStorage !== "undefined") {
    try {
      return loadComposerEnterInsertsLive();
    } catch {
      /* private mode / non-browser */
    }
  }
  return false;
}

function withSendPref(
  row: ShortcutRow,
  pref: ComposerSendKeyPref,
  enterInsertsLive: boolean,
): ShortcutRow {
  if (row.id === "send") {
    const keys = sendShortcutDisplay(pref);
    return { ...row, mac: keys.mac, win: keys.win };
  }
  if (row.id === "newline") {
    const keys = newlineShortcutDisplay(pref);
    return { ...row, mac: keys.mac, win: keys.win };
  }
  if (row.id === "steer") {
    const keys = steerShortcutDisplay({ enterInsertsLive, sendPref: pref });
    return { ...row, mac: keys.mac, win: keys.win };
  }
  return row;
}

/** Apply user remaps (and send / Live Voice hotkey prefs) to a catalog row for display. */
export function withEffectiveBindings(
  row: ShortcutRow,
  opts?: {
    sendPref?: ComposerSendKeyPref;
    remaps?: ShortcutRemapMap | null;
    voiceHotkeyEnabled?: boolean;
    /** Settings → Composer. When on, the Steer hint includes the send key. */
    enterInsertsLive?: boolean;
  },
): ShortcutRow {
  const pref = resolveSendPref(opts?.sendPref);
  let next = withSendPref(row, pref, resolveEnterInsertsLive(opts?.enterInsertsLive));
  // Live Voice hotkey disabled → show Off (composer / menus still work).
  if (
    row.id === "liveVoice" &&
    !shouldFireLiveVoiceHotkey(resolveVoiceHotkeyEnabled(opts?.voiceHotkeyEnabled))
  ) {
    return { ...next, mac: SHORTCUT_KEYS_OFF, win: SHORTCUT_KEYS_OFF };
  }
  const remaps =
    opts?.remaps !== undefined
      ? opts.remaps
      : typeof localStorage !== "undefined"
        ? loadShortcutRemaps()
        : {};
  if (!remaps || !remaps[row.id]) return next;
  const chord = effectiveShortcutChord(row.id, remaps);
  // Prefer formatChordDisplay so remapped rows stay consistent across platforms.
  // Keep send / newline / steer rows composer-owned (not remappable).
  if (row.id === "send" || row.id === "newline" || row.id === "steer") {
    return next;
  }
  return {
    ...next,
    mac: formatChordDisplay(chord, "mac"),
    win: formatChordDisplay(chord, "win"),
  };
}

export function shortcutsForPlatform(
  platform: "mac" | "win" | "other",
  sendPref?: ComposerSendKeyPref,
  remaps?: ShortcutRemapMap | null,
  voiceHotkeyEnabled?: boolean,
  enterInsertsLive?: boolean,
): Array<{
  id: ShortcutId;
  labelKey: string;
  keys: string;
  group: ShortcutGroup;
}> {
  const map =
    remaps !== undefined
      ? remaps
      : typeof localStorage !== "undefined"
        ? loadShortcutRemaps()
        : {};
  return SHORTCUTS.map((s) => {
    const row = withEffectiveBindings(s, {
      sendPref,
      remaps: map,
      voiceHotkeyEnabled,
      enterInsertsLive,
    });
    return {
      id: row.id,
      labelKey: row.labelKey,
      group: row.group,
      keys: platform === "mac" ? row.mac : row.win,
    };
  });
}

/** Detect host OS for highlighting the active column in Settings. */
export function detectShortcutPlatform(): "mac" | "win" | "other" {
  if (typeof navigator === "undefined") return "other";
  const ua = navigator.userAgent || "";
  const p = navigator.platform || "";
  if (/Mac|iPhone|iPad|iPod/i.test(p) || /Mac OS X|Macintosh/i.test(ua)) {
    return "mac";
  }
  if (/Win/i.test(p) || /Windows/i.test(ua)) return "win";
  return "other";
}

/** Visible chord for a catalog id (remap-aware, current OS). */
export function formatShortcutHint(
  id: ShortcutId,
  remaps?: ShortcutRemapMap | null,
  platform: "mac" | "win" | "other" = detectShortcutPlatform(),
): string {
  const map =
    remaps !== undefined
      ? remaps
      : typeof localStorage !== "undefined"
        ? loadShortcutRemaps()
        : {};
  const plat = platform === "mac" ? "mac" : "win";
  return formatChordDisplay(effectiveShortcutChord(id, map), plat);
}

export function shortcutsByGroup(
  sendPref?: ComposerSendKeyPref,
  remaps?: ShortcutRemapMap | null,
  voiceHotkeyEnabled?: boolean,
  enterInsertsLive?: boolean,
): Array<{ group: ShortcutGroup; rows: ShortcutRow[] }> {
  const map =
    remaps !== undefined
      ? remaps
      : typeof localStorage !== "undefined"
        ? loadShortcutRemaps()
        : {};
  return SHORTCUT_GROUP_ORDER.map((group) => ({
    group,
    rows: SHORTCUTS.filter((s) => s.group === group).map((s) =>
      withEffectiveBindings(s, {
        sendPref,
        remaps: map,
        voiceHotkeyEnabled,
        enterInsertsLive,
      }),
    ),
  }));
}

/**
 * Group catalog rows by {@link ShortcutScope} (global vs chat-focus).
 * Preserves {@link SHORTCUT_SCOPE_ORDER}; drops empty scopes.
 * Does not apply remaps / send pref — pass pre-bound rows when needed.
 */
export function shortcutsByScope(
  rows: readonly ShortcutRow[] = SHORTCUTS,
): Array<{ scope: ShortcutScope; rows: ShortcutRow[] }> {
  return SHORTCUT_SCOPE_ORDER.map((scope) => ({
    scope,
    rows: rows.filter((s) => s.scope === scope),
  })).filter((g) => g.rows.length > 0);
}

/** Visible text of a row's keys: localized for the Off and unbound rows. */
export function shortcutKeysLabel(
  keys: string,
  tr: (key: "shortcuts.off" | "shortcuts.unset") => string,
): string {
  if (keys === SHORTCUT_KEYS_OFF) return tr("shortcuts.off");
  if (keys === UNBOUND_CHORD) return tr("shortcuts.unset");
  return keys;
}

/** Re-export remap types/helpers used by Settings / App. */
export type { ShortcutRemapMap };
export {
  DEFAULT_SHORTCUT_CHORDS,
  buildEffectiveChordMap,
  loadShortcutRemaps,
};

/** Normalize catalog key glyphs for free-text search (⌘ → cmd, etc.). */
function keySearchExtra(keys: string): string {
  return keys
    .replace(/⌘/g, "cmd command")
    .replace(/⇧/g, "shift")
    .replace(/⌃/g, "ctrl control")
    .replace(/⌥/g, "alt option")
    .replace(/↵|Return/gi, "enter return")
    .replace(/Esc/gi, "escape esc")
    .replace(/↑/g, "up arrow")
    .replace(/↓/g, "down arrow")
    .replace(/\+/g, " plus ")
    .toLowerCase();
}

/**
 * Filter catalog rows by free-text query against id, translated label, and key chords.
 * Empty / whitespace query returns all rows (same reference order).
 */
export function filterShortcutRows(
  query: string,
  rows: ShortcutRow[],
  t: (key: string) => string,
): ShortcutRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((row) => {
    const label = t(row.labelKey);
    const haystack = [
      row.id,
      row.group,
      t(`settings.shortcuts.group.${row.group}`),
      label,
      row.scope,
      row.scope === "chat-focus" ? "chat focus" : "global",
      row.mac,
      row.win,
      keySearchExtra(row.mac),
      keySearchExtra(row.win),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

/**
 * Apply {@link filterShortcutRows} per group and drop empty groups.
 * Preserves {@link SHORTCUT_GROUP_ORDER}.
 */
export function filterShortcutGroups(
  query: string,
  groups: Array<{ group: ShortcutGroup; rows: ShortcutRow[] }>,
  t: (key: string) => string,
): Array<{ group: ShortcutGroup; rows: ShortcutRow[] }> {
  return groups
    .map(({ group, rows }) => ({
      group,
      rows: filterShortcutRows(query, rows, t),
    }))
    .filter((g) => g.rows.length > 0);
}
