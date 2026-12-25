# Side Workbench — bottom terminal dock and dynamic split layout

## Bottom terminal dock

`TerminalDock.tsx` sits below `.sw__content` inside the Side Workbench, under
the open panel (Cursor-style). State lives in `src/lib/terminalDock.ts` +
`terminalDockStore.ts` (shared snapshot; height persisted in
`grok.terminalDock.height`); styles live in `src/styles/side-workbench-terminal.css`
(imported from `side-workbench.css`):

- **Entry and layout**: the Terminal entry in the side picker (`+` → Terminal,
  empty-state picker, and `sideTerminal` shortcut) is the only entry point.
  Each pick adds a fresh tab and opens the dock; there is no terminal toggle in
  the Side Workbench tab bar and no add or restart button in the dock header.
  With another panel open (files / browser / tasks / review / …), the dock
  splits below it; with no side panel open, it fills the pane
  (`.sw--terminal-only`, `data-fill="true"`, no empty picker above it).
  Hiding the dock collapses the aside only when no side tabs are visible. There
  is no terminal block in the Environment panel.
- **Tabs and lifecycle**: each chat scope (`session:<id>` / `draft:<path>`) owns
  an ordered set of tabs, each with a persistent `tabId`/PTY and the scope's
  active tab id. The strip labels tabs by position, exposes `projectPath` on
  hover, and supports selection and close; the close control lives inside the
  tab chip. Selection opens the dock; closing a tab unmounts and kills its PTY,
  and closing the last tab removes the scope and closes the dock.
- Hiding the dock or switching chats keeps all scopes mounted but shows only the
  active chat's tab set; metadata changes sync across that scope's tabs.
  Deleting a chat (`closeSessionTerminals`) drops its scope and kills every PTY.
  When a draft chat gets its session row, its draft-scope tabs move onto the
  session scope (`adoptTerminalDockScope`), so shells opened before the first
  send survive.
- Shells spawn in the current workspace path (`projectPath`), and carry the chat
  scope as `ownerKey` so they stay grouped with the owning chat.
- Resizable by dragging the top edge or with ↑/↓ on the focused separator (min
  120 px, max 60% of the aside; height persisted on pointer-up); the header
  holds the tab strip and hide control. Hidden state is `inert` and
  `visibility: hidden` so its controls leave the tab order.
- Opening the picker's Terminal entry while the aside is collapsed opens the
  aside with the dock visible.
- Spawns through the same `TerminalTab` PTY path.

## Dynamic split layout

Side Workbench panels can share the pane side by side with a draggable divider
(`src/lib/sideWorkbench.ts` split helpers + `SideSplitResizer.tsx`; ratio stored
in `grok.sideWorkbench.splitRatio`, clamped 28–72%):

- The tab bar's Split view button (`side-split-button`) opens a menu listing
  compatible tabs; choosing one shows it beside the active tab. The split tab
  chip carries a split marker; clicking it swaps the two panes. Closing the
  active tab promotes the remaining pane; closing the split tab clears the
  split.
- Squeezable panels: `file`, `tasks`, `review`, `plan`, `skills`. `browser`,
  `terminal` and `subagents` are fixed full-width — their UI must not be
  squeezed — so activating one clears any active split. Only one file pane is
  allowed at a time (all file tabs share one `FilesWorkspace` instance).
- Keyboard: focus the separator and use ←/→ (4% steps), Home/End, Enter or
  double-click to reset to 50%. The terminal dock remains a separate vertically
  resizable panel below both split panes.

## Tests

- `src/lib/terminalDock.test.ts`, `src/lib/sideWorkbenchSplit.test.ts` — pure
  models/validation.
- `src/components/side-workbench/TerminalDock.test.tsx`,
  `SideWorkbench.split.test.tsx` — UI behavior.
- `src/hooks/useSideWorkbenchChrome.test.ts` — picker opens a fresh dock tab.
