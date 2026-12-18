# Model selection: desktop E2E runbook

Manual `agent-desktop` flow for workspace-scoped model / effort / permission preferences and per-session overrides in the composer. Proves the real window, popover menus, and persisted JSON agree.

## Prerequisites

```bash
CEF_PATH="$HOME/.local/share/cef/<version>/cef_macos_aarch64" pnpm dev
agent-desktop status
agent-desktop skills get desktop
agent-desktop skills get platform
```

- Start from the isolated dev profile (`pnpm dev` redirects `HOME` to `.grok-app-dev/`). `projectId` workspaces persist to `{app-data}/projects.json`; the default workspace persists to `{app-data}/settings.json`; session overrides persist to `{app-data}/sessions_index.json`.
- Have one project workspace (add a directory from the sidebar `+` / `addProject`) and at least one saved chat in it. The default workspace alone also works for the inheritance step.
- Focus the dev window before opening popovers: `agent-desktop focus-window --app "Grok Dev" --headed`. Stage Manager can move an unfocused window offscreen.
- The composer model trigger and 访问 trigger are popovers (`POLICY_DENIED` headless); open them with a headed click. Session rows in the sidebar are `div[role=button]`; click them with `--headed` physical clicks (semantic `AXPress` does not fire the row handler).
- Identifiers below use the Chinese UI; on an English system the trigger names are `Model` / `Permission` and the options `Default` / `Auto` / `Plan` / `Accept Edits` / `Bypass Permissions`.

## Steps and assertions

1. In a default-workspace new chat, open `模型`, open the `模型 <current>` row, and pick `Grok 4.6`. Assert `settings.json` has `modelId: "grok-4.6"` and `providerId: "official"`. Click `新建会话`, reopen `模型`: the dialog row reads `模型 Grok 4.6` (new chat inherits the workspace preference instead of falling back to the default).
2. Open a saved chat in the project workspace. Open `模型` and pick `Grok 4.5`. Assert `projects.json` project row has `modelId: "grok-4.5"`, `sessions_index.json` row for this chat has `modelId: "grok-4.5"`, and `settings.json` (default workspace) is unchanged.
3. Click `新建会话` in the same project. Open `模型`: the dialog row reads `模型 Grok 4.5` (workspace preference seeded new chat).
4. In that new chat pick `Grok 4.7 Fast`. Assert the project row in `projects.json` has `modelId: "grok-4.7-build-fast"` and the saved chat from step 2 still has `modelId: "grok-4.5"`. Reopen the saved chat: `模型` shows `Grok 4.5` (session keeps its own selection). Click `新建会话`: `模型` shows `Grok 4.7 Fast` (workspace preference moved forward).
5. Permission follows the same split. In a project draft open `访问` and pick `自动`: `projects.json` has `permissionPolicy: "auto"`, `settings.json` keeps `"default"`, and session rows stay `permissionPolicy: null`. Open the saved chat, pick `计划`: both the project row and `sessions_index.json` row for that chat become `"plan"`; `settings.json` stays `"default"`.
6. Open Settings → `常规` → `对话偏好`. The removed `模型与权限记忆范围` and `可用模型` rows must be absent; the card starts with `输入框高度`.

## Cleanup

- Restore the default permission to `默认` and the default workspace model to `Grok 4.7` if needed.
- Quit the dev app (`agent-desktop close-app --app "Grok Dev"`).
- Remove temporary screenshots under `/tmp/`.
- Test project/session rows written into `.grok-app-dev/app-data/` are disposable dev-profile state.
