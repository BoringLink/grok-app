# Shortcuts — session number selection and order badges

Covers `Cmd+1…9` (macOS) / `Ctrl+1…9` (Windows & Linux) session selection and
the numeric order badges shown on session rows while the modifier is held.

## Chords

| Action | macOS | Windows / Linux | Implementation |
| --- | --- | --- | --- |
| Select session in slot 1–9 | `⌘1` … `⌘9` (and `⌘Numpad1` … `⌘Numpad9`) | `Ctrl+1` … `Ctrl+9` (and numpad) | `src/hooks/useSessionHotkeyNav.ts` (window capture) |
| Show order badges on sidebar session rows | Hold `⌘` (Cmd) | Hold `Ctrl` | `SidebarSessionRow` reading `sessionHotkeyStore` via `useSyncExternalStore` |
| Switcher MRU cycle (existing) | `⌃Tab` / `⌃⇧Tab` | `Ctrl+Tab` / `Ctrl+Shift+Tab` | `src/hooks/useSessionMruNav.ts` |
| Jump to row in MRU panel | — (Cmd is OS switcher on mac) | `Ctrl+1` … `Ctrl+9` while panel is open (commits immediately) | `useSessionMruNav` |

`Cmd/Ctrl+0` is **intentionally not bound**: `installZoomHotkeys`
(`src/lib/zoomHotkeys.ts`) owns `Cmd/Ctrl+0` for zoom reset on window capture
with `stopImmediatePropagation()`.

## Slot order (`sessionNumberSlots`)

One pure function in `src/lib/sessionHotkeys.ts` produces the ordered list of up to
9 session ids. Both the row badges and the key handler read this exact array, so a
badge number and `Cmd+number` always refer to the same chat:

1. Current session (when live/non-archived).
2. Recently used sessions from `loadSessionMru()` filtered to live sessions.
3. Rendered sidebar session ids in visual order (`readVisibleSidebarSessionIds()`
   on `.tree-l3[data-session-id]`, skipping collapsed/closing `.tree-reveal` and
   `[hidden]`/`[inert]` subtrees).
4. Remaining live catalog ids (`SessionHotkeyBridge.getLiveIds()`, which covers
   chats inside collapsed folders or outside the virtual list window).

IDs are trimmed and deduplicated (first occurrence wins).

## Session opening path

`useSessionHotkeyNav` is mounted by `SessionHotkeyBadges` inside
`src/app/WorkbenchChromeOverlays.tsx` (kept off `App.tsx` and `AppWorkbench.tsx`).
When `useSessionMruNav` is mounted (inside `useSessionNavigation`), it registers a
`SessionHotkeyBridge` whose `openById` calls `AppWorkbench`'s canonical
`openSession` pipeline via `host.catalog.findRow` + `revealInSidebar` — working
identically in Tauri desktop, mirror, and browser preview and recording MRU
through `noteOpened`. Without the bridge (e.g. isolated tests), it falls back to
a `grok:open-session-by-id` window `CustomEvent` (and Tauri `tray://open-session`
emit when in Tauri).

## Suppression and cleanup

- Plain modifier hold **never** opens a modal or intercepts letter keys (`Cmd+C`,
  `Cmd+V`, etc. behave normally).
- Badges and `Cmd/Ctrl+1…9` are suppressed when:
  - the sidebar is missing, hidden, or collapsed (`querySidebarEl() === null`);
  - a modal/palette overlay (`.overlay:not(.session-mru-overlay)`) or context
    menu (`.context-menu`) is open, or Settings page is shown (`.settings-page`);
  - Settings → Keyboard shortcut recording is active (`isShortcutRecordingActive()`);
  - the window is unfocused or the document is hidden.
- User custom remaps of remappable shortcuts onto a specific number chord
  (`customRemapClaimingNumberChord`) take precedence over that chord.
- Modifier release (`Meta` / `Control` keyup), any keyup with `metaKey === false &&
  ctrlKey === false` (macOS `Cmd+Tab` app switch can swallow Meta keyup), `Escape`,
  window `blur`, and `visibilitychange` (`hidden`) all clear badge state immediately.

## Catalog row

`sessionNumberSelect` in `src/lib/shortcuts.ts` is display-only
(`mac: "⌘ 1–9"`, `win: "Ctrl 1–9"`), listed in Navigation and excluded from
`GLOBAL_MOD_SHORTCUT_IDS` and `REMAPPABLE_SHORTCUT_IDS`.
