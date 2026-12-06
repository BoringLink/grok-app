# Code intelligence: desktop E2E runbook

This is a manual `agent-desktop` runbook for the real Files workbench, editor, rendered preview, settings card, and language-server fallback. It is not an execution record.

## Prerequisites

```bash
pnpm dev
agent-desktop status
agent-desktop skills get desktop
agent-desktop skills get platform
```

- `pnpm dev` must show the dev window. `agent-desktop status` must report Accessibility `granted`; this flow does not require screenshots or Screen Recording. Grant permission to the app that launches `agent-desktop`, not to the shell.
- Turn Stage Manager off before checking window geometry. Do not change shared App settings except the semantic-enhancement toggle, and restore that toggle during cleanup.
- Prepare the controlled TypeScript project below. For the project-LSP branch, the project must be trusted and have a valid `.grok/lsp.json` entry for an already-installed TypeScript language server on `PATH`. Do not install or download a server as part of this flow. A configured server may show `Failed` with a reason if its command is unavailable; index fallback must still work.
- To assert the no-config empty state, ensure the active user-level `~/.grok/lsp.json` does not configure a TypeScript server. Do not edit a pre-existing user config for this test.

## Identifiers

| Target | Value |
|---|---|
| `--app` selector | `grok-app` |
| `list-windows` title | `grok-app` |
| Dev product name in the menu bar | `Grok Dev` |

Use the real English labels below as references; they are localized in the app:

- `Go to definition`, `References`, and `Index`.
- `Dependencies`, `Both`, `Imports`, `Imported by`, `Unresolved`, `Search in project`, `Expand dependencies`, `Expand to 3 layers`, `Collapse to 1 layer`, `Layer 2`, `Layer 3`, and `The dependency results were truncated at the index limit.`
- `Go back` and `Go forward`.
- Workspace symbol search uses `Workspace symbols`, `Search symbols…`, and `No matching symbols found.`
- The settings card is `Code intelligence` in Settings → `General`. Its controls are `Enable symbol index`, `Enable semantic enhancement (language servers)`, and `Rebuild index`; status labels include `Index ready`, `Indexed files: {count}`, `symbols`, `Last build: {date}`, and `Duration: {duration}`. The LSP status area is `Language servers` and includes `Project`, `User`, `Ready`, `Stopped`, `Starting`, `Failed`, and `Reason: {reason}`; an empty configuration is `No language servers are configured.`

Settings persistence keys, for identifying the preference under test (do not edit them directly):

- `grok.codeIntel.symbolIndexEnabled` (`settings.codeIntel.symbolIndex`)
- `grok.codeIntel.semanticEnabled` (`settings.codeIntel.semantic`)

## Prepare a disposable TypeScript project

Run this in a terminal. It creates a temporary folder and prints its path; use that exact path when opening the project in Grok Dev.

```bash
PROJECT="$(mktemp -d "${TMPDIR:-/tmp}/grok-code-intelligence-e2e.XXXXXX")"
mkdir -p "$PROJECT/src" "$PROJECT/.grok"
cat > "$PROJECT/src/shared.ts" <<'TS'
export function sharedTarget() { return 1; }
TS
cat > "$PROJECT/src/ambiguous-a.ts" <<'TS'
export function ambiguousTarget() { return "A"; }
TS
cat > "$PROJECT/src/ambiguous-b.ts" <<'TS'
export function ambiguousTarget() { return "B"; }
TS
cat > "$PROJECT/src/main.ts" <<'TS'
import { sharedTarget } from "./shared";
import { missingDependency } from "./missing-module";
export function jumpProbe() { return sharedTarget(); }
export function referenceProbe() { return sharedTarget(); }
export function indexOnlyProbe() { return ambiguousTarget(); }
TS
for i in $(seq 1 205); do
  id="$(printf '%03d' "$i")"
  printf 'export function dependency%s() { return %s; }\n' "$id" "$i" > "$PROJECT/src/dep-$id.ts"
  printf 'import { dependency%s } from "./dep-%s";\n' "$id" "$id" >> "$PROJECT/src/main.ts"
done
cat > "$PROJECT/src/chain-main.ts" <<'TS'
import "./chain-a";
export const chainRoot = true;
TS
cat > "$PROJECT/src/chain-a.ts" <<'TS'
import "./chain-b";
export const chainA = true;
TS
cat > "$PROJECT/src/chain-b.ts" <<'TS'
import "./chain-c";
export const chainB = true;
TS
cat > "$PROJECT/src/chain-c.ts" <<'TS'
export const chainC = true;
TS
printf 'Open this project in Grok Dev: %s\n' "$PROJECT"
```

For the project-LSP status check, add a project `.grok/lsp.json` entry matching `.ts`, using the installed server's known-good command, args, and language ID; use the same `command`, `args`, and `extensionToLanguage` fields as the existing trusted Grok Build configuration. Do not place an arbitrary or unreviewed executable in this file. Leave `.grok/lsp.json` absent for the no-config pass.

## Procedure

### 1. Open the project and verify the index card

1. Map the running window and retain the current refs only until the next UI change:

   ```bash
   agent-desktop list-apps --app "grok-app"
   agent-desktop list-windows --app "grok-app"
   agent-desktop snapshot --app "grok-app" --skeleton -i --compact
   ```

   The window title must be `grok-app`. Drill into the project/workspace controls with `snapshot --root <ref> -i --compact`, select the open-project action, and choose the printed `$PROJECT` folder in the file dialog. If a sheet or popover appears, snapshot that surface before selecting it. Trust this disposable project only for the controlled language-server configuration described above.

2. Open Settings, select `General`, and inspect `Code intelligence`. Wait for the status to settle. Verify `Index ready`, the indexed file count covers the TypeScript files, a nonzero symbol count, `Last build`, and a database path. Click `Rebuild index`; verify the button changes to `Rebuilding index…`, then `Index rebuilt successfully.` and `Index ready` return. A rebuild failure or timeout is a failure; capture the visible status and stop rather than assuming completion.

3. Return to Files and open `src/main.ts` from the file tree. The source file must open directly in the editor: no read-only preview step and no Edit/Preview toggle (only rendered kinds such as Markdown keep that toggle). Leave the file unchanged.

### 2. Workspace symbol search

1. Select `sharedTarget` in the editor and press Cmd+Shift+O on macOS or Ctrl+Shift+O elsewhere. Verify the `Workspace symbols` picker opens with the selection in `Search symbols…`.
2. Replace the query with `chainRoot`; select the `chainRoot` symbol and verify the editor opens at `src/chain-main.ts`.
3. Search for a nonexistent name and verify `No matching symbols found.` appears. Clear the query and verify the bounded result list and truncation notice when the fixture exceeds the result limit.
4. Press Cmd/Ctrl+Shift+P and verify the current-file `Outline` picker still lists symbols from the active file.

### 3. Editor definition, picker, references, and navigation

1. Focus the editor at `sharedTarget` in `jumpProbe`. Hold Cmd on macOS or Ctrl elsewhere and click the identifier. The target must open at `src/shared.ts` on the `sharedTarget` definition, and the side tab strip, tree selection, and editor content must all show `shared.ts`. Modifier-click is a physical chord: use `agent-desktop --headed mouse-click --xy <x>,<y> --modifiers cmd` on macOS (or `ctrl` elsewhere) only when the operator has authorized physical input and the target position is known. Otherwise perform the chord manually; do not use headed input to work around an unreadable WebView tree.
2. Return to `src/main.ts`, place the editor caret on `ambiguousTarget` in `indexOnlyProbe`, then send F12:

   ```bash
   agent-desktop press --app "grok-app" F12
   ```

   Verify the picker heading `Go to definition` and two candidates for `ambiguousTarget` in `ambiguous-a.ts` and `ambiguous-b.ts`. If semantic enhancement is unavailable or disabled, each candidate should show source `Index`.
3. Place the caret on `sharedTarget` in `referenceProbe`, then send Shift+F12:

   ```bash
   agent-desktop press --app "grok-app" shift+F12
   ```

   Verify the `References` picker lists the import and use sites. Select a result and confirm the file and line change.
4. After a navigation jump, verify `Go back` returns to the prior file and `Go forward` returns to the target. Exercise the toolbar buttons and, on macOS, Cmd+[ / Cmd+]; on other platforms use Alt+Left / Alt+Right outside editable fields. Snapshot again after every navigation change.
5. Leave the pointer on `jumpProbe` and hold Cmd/Ctrl without moving. Exactly one identifier may gain the rounded accent pill with a solid underline; the rest of the file must stay unstyled. Move over `const`/`return`, a string literal, and a comment: the pill must disappear. Hover a predeclared type name (`string`, `number`, `unknown` in a TypeScript file; `str`/`list` in Python; `int` in Java; `i32` in Rust; `string`/`int32` in Go): no pill may appear, while a user-defined type in the same file (`jumpProbe`'s project types) must still gain it. Move to another identifier: one pill follows the pointer. Release the modifier or leave the editor: the pill clears. Undoing this check must leave the file unchanged.
6. Performance guard for the same surface: sweeping the pointer with Cmd/Ctrl held must stay responsive and never show the macOS wait cursor. Dwelling on a keyword, string, or predeclared type must not send a host definition request; the WebView console shows no new `[code-intel]` error for those tokens. Open the unmodified `src/app/AppWorkbench.tsx`, dwell on one of its identifiers, and press Cmd/Ctrl: the pill appears within a frame and the request returns from the index in tens of milliseconds instead of seconds. The same check applies after clicking to a dirty buffer: edits are sent as a draft, parsing happens off the UI thread, and the window keeps repainting.

### 4. Dependency drawer and editor navigation

1. Open `src/chain-main.ts` (it opens directly in the editor). Click `Dependencies`, verify `Imports`, then click `Expand dependencies` and `Expand to 3 layers`. Verify `Layer 2` and `Layer 3` appear; `Collapse to 1 layer` returns to the first layer.
2. Open `src/chain-a.ts` and set the direction to `Imported by`; verify `chain-main.ts` appears. Set the direction to `Both` and verify the imports and imported-by sections are available. On `src/main.ts`, verify the `Unresolved` group contains `./missing-module`; click its `Search in project` action and confirm the Files project search opens with that specifier.
3. On `src/main.ts`, reopen `Dependencies`. Its 205 direct dependency imports exceed the result node limit; verify the visible truncated notice is `The dependency results were truncated at the index limit.`
4. Open `src/main.ts` again and place the pointer over `sharedTarget` in `jumpProbe`, then hold Cmd/Ctrl without moving: the identifier must immediately gain the rounded accent pill with a solid underline. Keywords (`const`, `return`), string literals, comments, bare numbers, and predeclared types (`string`, `number`, `unknown`) must never gain the pill, while project type names do. Cmd/Ctrl+Click the identifier and verify it opens `src/shared.ts` at the definition, with the side tab strip, tree selection, and content in agreement. The definition line must sit near the vertical middle of the editor viewport.
5. Switch back to `src/main.ts` (tab strip or `Go back`). Its editor viewport must start at the top of the file rather than inheriting the scroll offset of `src/shared.ts`; then switch forward again and confirm each file keeps its own view.

### 5. Semantic toggle and LSP status/fallback

1. In Settings → `General` → `Code intelligence`, note the current state of `Enable semantic enhancement (language servers)`. Turn it off using the UI, return to `src/main.ts`, place the caret on `ambiguousTarget` in `indexOnlyProbe`, and send F12. Verify the picker still has both candidates and shows source `Index`; no server result or error dialog should be required for navigation. Restore the original toggle state after testing.
2. For the project-configured pass, put the reviewed `.grok/lsp.json` in the trusted temporary project and reopen the settings card so `lspStatus` is refreshed. With semantic enhancement on, verify the `Language servers` area lists the server with source `Project` and a visible `Starting`, `Ready`, or `Failed` state (and `Reason: {reason}` when failed). When the matching installed server is available, open a TS source file (sources open directly in the editor) and confirm the status advances to `Ready` or remains `Starting` until its startup timeout; a failed/missing server must not prevent index navigation. `typescript-language-server` needs a TypeScript install the workspace can resolve (for example `node_modules/typescript`); without one it answers `initialize` with "Could not find a valid TypeScript installation" and the session stops, so index fallback is the expected result. The card reads `Stopped` whenever no editor holds a session, so confirm the server is live through editor behavior (diagnostics or LSP-sourced definition) rather than the card after leaving the editor.
3. Remove `.grok/lsp.json` from the disposable project and reopen the settings card. Provided there is no matching TS entry in the active user `~/.grok/lsp.json`, verify `No language servers are configured.` With semantic enhancement enabled, repeat the ambiguous F12 query and confirm the `Go to definition` candidates still show `Index`, without an LSP error dialog. If a user-level TypeScript server is present, the empty-state assertion is not isolated; record that condition rather than changing the user's config.

### 6. Observe and verify every action

After each click, key, setting change, or navigation, take a fresh snapshot and use only refs from that snapshot. For a result that opens an overlay, inspect the overlay itself before acting:

```bash
agent-desktop snapshot --root <ref> -i --compact
agent-desktop click <ref>
agent-desktop wait --element <ref> --predicate value --value <expected value>
```

A successful command alone is not evidence that the app changed. Record actual outcomes and any blocked step; do not mark the run passed when a required assertion could not be observed.

## Known limitations

- **WebView accessibility depth:** drilling deeply into the main window's `webarea` can return `APP_UNRESPONSIVE` / `kAXErrorInvalidUIElement`. Retry a safe observation once. If it still fails, stop at the window-level assertion and record the step as unverified; do not switch to headed mode to bypass the unreadable tree.
- **Stage Manager:** it can move an unfocused window into the side strip and report tiny negative-coordinate bounds. Turn Stage Manager off before geometry-based interactions.
- **Permission denial:** Accessibility permission must be granted to the host app that launched `agent-desktop`. `PERM_DENIED` blocks this flow; use `agent-desktop permissions --guide`, get the operator to grant access in System Settings, and rerun the permission check. Do not claim an E2E result while permission is denied.

## Cleanup

1. Restore the prior value of `Enable semantic enhancement (language servers)` and leave `Enable symbol index` unchanged.
2. Remove `.grok/lsp.json` only from the disposable project and close its open file tabs/project in Grok Dev.
3. Stop `pnpm dev` with Ctrl+C in its terminal. Confirm `agent-desktop list-apps --app "grok-app"` no longer lists the dev app if the process was stopped.
4. Remove only the temporary directory printed by the fixture setup (`rm -rf "$PROJECT"` after confirming it is the generated `/tmp` path). Do not delete or edit the repository or the user's `~/.grok/lsp.json`.
