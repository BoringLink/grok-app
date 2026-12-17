# Permissions: desktop E2E runbook

This is a manual `agent-desktop` runbook for the single permission control in the composer, the deep permission select in Settings → General → Permissions, the two-step Bypass Permissions confirmation, and persistence across relaunch.

## Prerequisites

```bash
CEF_PATH="$HOME/.local/share/cef/<version>/cef_macos_aarch64" pnpm dev
agent-desktop status
agent-desktop skills get desktop
agent-desktop skills get platform
```

- The dev bundle is named `Grok Dev` in the window list (`pid` of `src-tauri/target/cef-dev/Grok Dev.app`); the window title is `Grok`. Use `--app "Grok Dev"`.
- Narrow (fresh isolated) profile starts with an empty project list; no login is needed to open the composer permission menu.
- Stage Manager moves unfocused windows offscreen. Bring the dev window to the front with `agent-desktop focus-window --app "Grok Dev" --headed` before opening popovers.
- Composer and Settings permission menus are popovers that take focus when opened, so opening them requires `--headed` or `mouse-click --headed --window-id <id> --window-xy <x>,<y>`.
- Select option items are `button` in the composer menu (semantic `click` works) and `statictext` in the Settings select (use `click --headed`).

## Identifiers

| Target | Value |
|---|---|
| `--app` selector | `Grok Dev` |
| Window title | `Grok` |
| Composer access trigger | accessible name `访问` (label text is overridden by `aria-label`, read the visible label from a screenshot) |
| Composer menu options | `默认`, `自动`, `计划`, `接受编辑`, `绕过权限` |
| Settings permission select | combobox in `常规` → `权限`, same five labels |
| Persisted preference | `.grok-app-dev/app-data/settings.json` → `permissionPolicy` |

The isolated dev profile stores preferences under the worktree's `.grok-app-dev/` directory. Values written are the CLI names: `default`, `auto`, `plan`, `acceptEdits`, `bypassPermissions`.

## Steps and assertions

1. Snapshot the dev window, locate the composer `访问` combobox, get its `bounds`, and `mouse-click --headed --window-id <id> --window-xy` at its centre. The menu must list exactly five options: `默认`, `自动`, `计划`, `接受编辑`, `绕过权限`. There is no separate session-mode (Agent/Plan/Ask) trigger in the composer.
2. Click `自动`. Screenshot: the trigger reads `自动`. Assert `permissionPolicy` is `"auto"`.
3. Repeat the menu, choose `计划`. Screenshot: trigger reads `计划`; `permissionPolicy` is `"plan"`.
4. Repeat the menu, choose `接受编辑`. Screenshot: trigger reads `接受编辑`; `permissionPolicy` is `"acceptEdits"`.
5. Repeat the menu, choose `绕过权限`. A confirm dialog titled `绕过权限` appears; clicking `确认` opens a second dialog whose confirm button is `绕过`. Confirming sets `permissionPolicy` to `"bypassPermissions"`; the trigger shows `绕过权限` in the danger (red) style.
6. Open Settings → `常规` → `权限`. The deep permission select shows `绕过权限`, matching the composer. Open it: the five options are `默认`, `自动`, `计划`, `接受编辑`, `绕过权限`. Pick `接受编辑` (headed click). `permissionPolicy` becomes `"acceptEdits"`; return to the composer and confirm the trigger reads `接受编辑`.
7. Quit the dev app (`agent-desktop close-app --app "Grok Dev"`), relaunch with `pnpm dev`, and confirm the composer trigger still reads `接受编辑` and `permissionPolicy` is still `"acceptEdits"`.
8. Restore `默认` in the composer menu (`permissionPolicy` is `"default"`).

## Cleanup

- Leave the permission at `默认`.
- Remove any temporary screenshots under `/tmp/`.
- Quit the dev app when finished.
