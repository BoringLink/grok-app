# Shortcuts — session number selection and order badges

Covers `Cmd+1…9` (macOS) / `Ctrl+1…9` (Windows & Linux) session selection and
the numeric order badges shown on session rows while the modifier is held.

## Chords

| Action | macOS | Windows / Linux | Implementation |
| --- | --- | --- | --- |
| Select session in slot 1–9 | `⌘1` … `⌘9` (and `⌘Numpad1` … `⌘Numpad9`) | `Ctrl+1` … `Ctrl+9` (and numpad) | `src/hooks/useSessionHotkeyNav.ts` (window capture) |
| Show order badges on sidebar session rows | Hold `⌘` (Cmd) for 350 ms | Hold `Ctrl` for 350 ms | `SidebarSessionRow` reading `sessionHotkeyStore` via `useSyncExternalStore` |
| Switcher MRU cycle (existing) | `⌃Tab` / `⌃⇧Tab` | `Ctrl+Tab` / `Ctrl+Shift+Tab` | `src/hooks/useSessionMruNav.ts` |
| Jump to row in MRU panel | — (Cmd is OS switcher on mac) | `Ctrl+1` … `Ctrl+9` while panel is open (commits immediately) | `useSessionMruNav` |

`Cmd/Ctrl+0` is **intentionally not bound**: `installZoomHotkeys`
(`src/lib/zoomHotkeys.ts`) owns `Cmd/Ctrl+0` for zoom reset on window capture
with `stopImmediatePropagation()`.

`Shift` is never part of session-number selection (top-row `Shift+1` = `!` or
screenshot chords like `⌘⇧3`, and `Ctrl+Shift+Numpad` belongs to terminals / IMEs).
User custom remaps of remappable actions are checked **first** via
`customRemapClaimingNumberChord` (comparing `chordFromKeyboardEvent` +
`normalizeChordString` — the exact format Settings records — against custom
entries), so an explicit user remap such as `mod+shift+@` or `mod+shift+2` still wins.

## Slot order (`sessionNumberSlots`)

One pure function in `src/lib/sessionHotkeys.ts` produces the ordered list of up to
9 session ids. Both the row badges and the key handler read this exact array, so a
badge number and `Cmd+number` always refer to the same chat:

1. Live sessions on mounted sidebar rows in DOM visual order
   (`readVisibleSidebarSessionIds()` on `.tree-l3[data-session-id]`, skipping
   collapsed/closing `.tree-reveal` (`aria-hidden="true"` / `[inert]`),
   `[hidden]` subtrees, archived rows (`data-archived="true"`), and rows being
   renamed (`tree-l3--renaming`)). Because these occupy slots `1..N` first, visible
   badges read `1,2,3…` consecutively from top to bottom and `Cmd+N` opens the row
   badged `N`. Mounted rows scrolled outside the virtual-list viewport keep their
   visual position relative to other mounted rows.
2. Fallback only when no eligible visible sidebar row exists (e.g. sidebar
   hidden): current session, then recently used sessions from `loadSessionMru()`
   filtered to live sessions, then remaining live catalog ids
   (`SessionHotkeyBridge.getLiveIds()` = all non-archived catalog sessions,
   covering collapsed folders or virtualized rows).

IDs are trimmed and deduplicated (first occurrence wins), filtered to non-archived
live catalog ids. Archived rows never render a badge and never consume a slot.
In sidebar multi-select mode (`selectMode`) rows show checkboxes instead of
badges and `Cmd/Ctrl+1…9` keeps its normal selection targets.

## Session opening path

`useSessionHotkeyNav` is mounted by `SessionHotkeyBadges` inside
`src/app/WorkbenchChromeOverlays.tsx` (when `gateReady && !setupOpen`, kept off
`App.tsx` and `AppWorkbench.tsx`).

When `useSessionMruNav` is mounted (inside `useSessionNavigation`), it registers a
`SessionHotkeyBridge` whose `openById` calls the canonical `openSession` pipeline
via `host.catalog.findRow` + `resolveProject` + `revealInSidebar` — working in
Tauri desktop, mirror, and browser preview and recording MRU through `noteOpened`.
Pressing the slot for a session that is **already current** consumes the chord
(preventing the digit in the composer) without re-running full `openSession`
re-hydration.

Without the bridge (isolated hosts / tests), `openSessionNumberSlot` dispatches
only a `grok:open-session-by-id` window `CustomEvent` (`OPEN_SESSION_BY_ID_WINDOW_EVENT`)
after updating `localStorage` MRU — it never double-emits Tauri `tray://open-session`.
If the bridge reports `isEnabled() === false` (secondary session window), the slot
is not consumed and no fallback runs.

## Suppression and cleanup

- **Hold delay (`SESSION_HOTKEY_BADGE_DELAY_MS = 350` ms)**: inline sidebar order
  badges appear only after holding `Cmd`/`Ctrl` cleanly for 350 ms (no other
  non-digit key, no `Shift`/`Alt`/both-modifier chord, and no pointer click or
  wheel scroll during the delay window). Pressing any non-session key or
  pointer/wheel action before the delay elapses cancels badge reveal for that
  hold so routine shortcuts (`Cmd+C`/`V`/`Z`/`K`/`Shift+…`, `Cmd+Click`,
  `Cmd+Scroll`) never flash badges. `Cmd/Ctrl+1…9` session switching itself
  still runs immediately with zero delay.
- Plain modifier hold **never** opens a modal or intercepts letter keys (`Cmd+C`,
  `Cmd+V`, etc. behave normally).
- **Badges** are suppressed when the sidebar is hidden/missing, and **both badges and
  `Cmd/Ctrl+1…9` selection** are suppressed when:
  - for badges only: the sidebar is missing or has `.sidebar--hidden` / `.sidebar--collapsed`
    (`querySidebarEl() === null`) — `Cmd/Ctrl+1…9` selection still works with the sidebar
    hidden (slots then follow current → MRU → live catalog order);
  - a modal/palette overlay (`.overlay:not(.session-mru-overlay)`) or context
    menu (`.context-menu`) is open, or Settings page is shown (`.settings-page`);
  - Settings → Keyboard shortcut recording is active (`isShortcutRecordingActive()`);
  - the window is unfocused (after `blur`) or the document is `hidden`, or
    `bridge.isEnabled()` returns `false`.
- Modifier release (`Meta` or `Control` keyup — left or right side tracked
  independently in a physical code `Set`), any keyup with `metaKey === false`
  (macOS `Cmd+Tab` app switch can swallow Meta keyup), `Escape`, window `blur`,
  and **any** `visibilitychange` transition (both hide and show) reset held flags
  and clear badges. Suppression also clears held flags so closing a modal after a
  swallowed release outside the window never resurrects badges.
- While the MRU panel is open, `Ctrl+1…9` always calls `preventDefault` +
  `stopImmediatePropagation` (out-of-range digits never leak to the composer or
  other handlers) and commits that index immediately when in range.

## Catalog row

`sessionNumberSelect` in `src/lib/shortcuts.ts` is display-only
(`mac: "⌘ 1–9"`, `win: "Ctrl 1–9"`), listed in Navigation and excluded from
`GLOBAL_MOD_SHORTCUT_IDS` and `REMAPPABLE_SHORTCUT_IDS`.

## List-row actions (hover, focus, context menu)

Hovering a row, focusing it, or having a chat as the current session runs the
same chords as that row's context menu, so the open chat can be operated
without moving the pointer. When the menu is open, a chord runs only if that
item is visible and enabled. Duplicate has no chord. Bare letters do nothing.
They yield to row rename, IME, select mode, modal overlays, and typing
outside the composer. Composer focus does not block these chords. Context
menus show the same chords on the trailing edge.

| Action | macOS | Windows / Linux | Scope |
| --- | --- | --- | --- |
| Rename | `⌘⇧R` (F2 still works) | `Ctrl+Shift+R` (F2 still works) | Chat, project, task, remote chat |
| Pin / unpin | `⌘⇧P` | `Ctrl+Shift+P` | Chat, project |
| Archive / unarchive | `⌘⇧E` | `Ctrl+Shift+E` | Chat |
| Fork | `⌘⇧F` | `Ctrl+Shift+F` | Chat |
| Delete / remove | `⌘D` | `Ctrl+D` | Chat (confirm), project remove, task, remote chat |

`⌘P` stays Files, `⌘⇧D` stays Doctor, and `⌘M` stays the OS minimize chord.
Hover chips on a chat row keep Pin and Archive, and their tooltips include the
chord. Delete still confirms.

Catalog rows `sessionRename` / `sessionPin` / `sessionArchive` / `sessionFork` /
`sessionDelete` are display-only.
