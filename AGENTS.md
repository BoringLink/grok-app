# Agent notes — Grok App

## Read first

1. **`docs/llm-wiki/`** — product rules for agents (i18n, Grok Build catalog).  
   - [media-delivery.md](docs/llm-wiki/media-delivery.md) — local file previews: loopback HTTP + path resolve (not raw `media://` in product paths)  
   - [mcp-icons.md](docs/llm-wiki/mcp-icons.md) — **MCP 厂商标识**: registrable domain → vendor site icon → monogram; host cache; no third-party favicon services  
   - [i18n.md](docs/llm-wiki/i18n.md) — all UI strings via `src/i18n/`  
   - [settings-ia.md](docs/llm-wiki/settings-ia.md) — **settings IA**: tabs, search registry (`settingsCatalog`), deep links; every new setting must be registered  
   - [ssh-remote.md](docs/llm-wiki/ssh-remote.md) — **SSH remote hosts** (wave 1: list/test/probe; no tmux; later waves open folders / remote agent)  
   - [dialogs.md](docs/llm-wiki/dialogs.md) — **no `window.confirm` / `prompt` / `alert`**; **no OS-default controls**; reuse `Select` / `ContextMenu` / panel CSS; **no transparent menus**; **no stacking bugs**
   - [composer-markdown.md](docs/llm-wiki/composer-markdown.md) — **Markdown composer**: paste decision (HTML vs Markdown source), closing markers, leading/trailing newlines
   - [code-intelligence.md](docs/llm-wiki/code-intelligence.md) — code intelligence index, LSP fallback, language extensions, and test constraints
   - [catalog.md](docs/llm-wiki/catalog.md) — models / effort / YOLO  
   - [automations.md](docs/llm-wiki/automations.md) — automation design (Build `/loop` / scheduler; non-blocking)  
   - [account.md](docs/llm-wiki/account.md) — official login, membership, quota, heatmap  
   - [providers.md](docs/llm-wiki/providers.md) — custom relays, agent `GROK_HOME`, editors  
   - [model-routing.md](docs/llm-wiki/model-routing.md) — **official tool inject for custom main only** (never official subscription; MCP `official-aux` tools-first; Host vision for text-only custom)
   - [session-continuity.md](docs/llm-wiki/session-continuity.md) — load/bootstrap; **pasted UUIDs default to Grok App session ids** (not CLI agent ids)
   - [session-api.md](docs/llm-wiki/session-api.md) — **local session API**: list + continue-by-id (#626); create in a trusted project + one-session status + optional existing worktree (#1356, no badge); `createWorktree` + per-session model/effort/permission; `task_start_session` (worktree + session + claim, all or nothing)
   - [tasks.md](docs/llm-wiki/tasks.md) — **project tasks**: host-owned per-project store, claims / stale claims / pre-claim, task sessions in worktrees (`task_start_session`), local ff-only land (`task_land`, never pushes; stays in_review), agent Done gate (`review` + `started`, `ready_unclaimed`), finish cleanup + startup resume, `tasks` MCP tools and `/v1/tasks` routes
   - [setup.md](docs/llm-wiki/setup.md) — first-run gate (CLI required, account optional)  
   - [icons.md](docs/llm-wiki/icons.md) — app dock icons vs tray/status-bar icons (never mix)  
   - [remote-im.md](docs/llm-wiki/remote-im.md) — **Remote IM** GUI 配置飞书 / Lark · Bridge · Grok Build；本条目即现行规格
   - [maintain.md](docs/llm-wiki/maintain.md) — **open-source maintenance**: Issues triage, PR review, community intake, ship loop, **branch hygiene**, commit-then-push, **no remote-ahead after merge**, local CI before PR
   - [chatcut.md](docs/llm-wiki/chatcut.md) — **ChatCut Codex plugin**: adapter, MCP surface header, Resources browser handoff, re-pull migration
   - [website.md](docs/llm-wiki/website.md) — **官网**: `site/` source, xAI DESIGN.md style contract, GitHub Pages deploy, domain cutover
   - [desktop-e2e.md](docs/llm-wiki/desktop-e2e.md) — **desktop E2E**: `agent-desktop` drives the real app's accessibility tree (`Grok Dev` under `pnpm dev`); permissions, snapshot/ref loop, verification
   - [testing.md](docs/llm-wiki/testing.md) — **测试结构**: 任务验收 vs 产品回归；unit / guard / integration / e2e 位置与命令；验收用例验收后销毁
   - [pr-monitor.md](docs/llm-wiki/pr-monitor.md) — **PR monitor**: session-owned watches over the repo's open PRs (one row per PR, inline bell, chip count), host poll + fingerprint dedup, the host delivers the localized follow-up into the chat; **the agent gets its own MCP tools** (`pr_watch` / `pr_unwatch` / `pr_watches` over loopback `/v1/pr-monitor/watches`) so it watches the PR it just opened and stops when the PR is done; process-lifetime, watches not persisted (ADR 0005)
   - [subagent-activity.md](docs/llm-wiki/subagent-activity.md) — **子代理实时活动**：ACP 文本分块聚合、工具活动与兼容降级
   - [side-browser.md](docs/llm-wiki/side-browser.md) — **应用内浏览器**：页面内运行时 `__GROK_BROWSER__`（snapshot / act / console / network / picker / 页面内 DevTools 面板）、宿主命令、Agent 的 `browser_*` MCP 工具族、dev server DevTools 端点注入、元素 chip；本条目即现行规格

1b. **Release (AI handoff)** — **[docs/llm-wiki/release.md](docs/llm-wiki/release.md)** is the single source for ship steps. Platforms / local build: [docs/BUILD.md](docs/BUILD.md). Window chrome: `tauri.macos.conf.json` (Overlay) vs `tauri.windows.conf.json` (frameless).  
   - Never tag without `## [X.Y.Z]` in `CHANGELOG.md`.  
   - GitHub Release body = `scripts/changelog-for-release.py` (**version changes only**; install/`xattr` live in README).  
   - Do not hand-edit Release notes only on GitHub; change the script + CHANGELOG.  
   - **What's New popup / CHANGELOG copy**: popup shows **one short sentence per bullet** (added / fixed / improved — no paths, no implementation, no issue piles). **First sentence ≤ 90 characters** (`src/lib/whatsNew.test.ts`). CHANGELOG may add **at most one extra sentence**. Do **not** rewrite already-shipped `## [X.Y.Z]` sections. Details: [release.md](docs/llm-wiki/release.md).  
   - **Contributors**: every release refresh circular-avatar galleries via `python3 scripts/update-contributors.py` (README.md / README_EN.md / README_ZH.md / README_RU.md markers). No square table + contrib.rocks dual track.

1c. **Open-source surface** — public docs: `README.md` / `README_EN.md`, `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`. Do not commit secrets, `auth.json`, or local agent homes.

2. Do **not** hardcode user-facing copy in any language. Use `createT(locale)` / `t()`. Sixteen locales ship (`de` `en` `es` `fil` `fr` `id` `it` `ja` `ko` `pt-BR` `ru` `ta` `tr` `uk` `zh` `zh-TW`); `en` is the key authority. Complete catalogs must stay in lockstep with `en`. Never fork a date or number format on `locale === "zh"` — use `intlLocale()` / `isTightScript()`. See [i18n.md](docs/llm-wiki/i18n.md).

2b. **Dialogs & overlays** — never use `window.confirm` / `window.prompt` / `window.alert` in Tauri UI. Use App `setAppDialog`, `GlassModal`, or the same in-app portal + modal/menu CSS. Prefer existing panel styles (`.cmm__pop`, solid context `.menu-panel`, `.modal`); frosted glass is **not** required. Details: [docs/llm-wiki/dialogs.md](docs/llm-wiki/dialogs.md).

2c. **No system-default UI chrome** — do **not** ship native `<select>`, OS-default dropdowns, or browser context menus for product actions. Reuse project components: `Select`, `ContextMenu`, `Composer*Menu`, `OpenLocationButton`, existing `.cmm__pop` / glass / context surfaces. Bare `.menu-panel` has **layout only and no background** — always attach a solid context class, a glass-listed class, or an already-styled panel variant. **Forbidden**: fully transparent dropdown/context panels; content stacking bugs (missing portal, wrong z-index, click-through, clipped menus). See [docs/llm-wiki/dialogs.md](docs/llm-wiki/dialogs.md).

3. When adding models or permission modes, update `src/lib/grokCatalog.ts` **and** `docs/llm-wiki/catalog.md`.

3b. Default `session_data_mode` is **shared** (`GROK_HOME` base = `~/.grok`, same as terminal Grok Build, for both official and custom routes). Custom provider sections live only in App `agent-home/config.toml` and are overlaid into a private sealed `agent-proc/<id>` `GROK_HOME` on top of `~/.grok/config.toml` (without `auth.json` for custom routes); shared mode never rewrites `~/.grok`. **Independent** mode uses App `agent-home` and is where App rewrites agent `config.toml` directly. Do not leave relay keys only in App secrets.

4. Prefer real Grok Build CLI behavior (`grok models`, `--always-approve`, `--effort`).

5. Assistant messages: render markdown (`MarkdownBody`); user messages: gray bubble, no role labels, and render Markdown the same way the composer showed it (defensive escapes decoded, typed newlines kept as line breaks).

6. **Branch hygiene** — after work lands on `main` (merge, squash, or batch integrate), promptly and safely delete finished remote/local branches and idle worktrees. Confirm with `git fetch --prune`, ancestor / `gh pr` / feature-on-main checks; never delete open-PR heads, unique WIP, or worktree-checked-out branches without removing the worktree first. Details: [docs/llm-wiki/maintain.md](docs/llm-wiki/maintain.md#branch-hygiene-merged--finished-work).

6b. **No remote-ahead** — `gh pr merge` is not done until local `main` fast-forwards to `origin/main` in the same turn. Ending with `origin/main` ahead of local `main` is forbidden. `git rev-list --count main..origin/main` must be 0. Details: [docs/llm-wiki/maintain.md](docs/llm-wiki/maintain.md#merge-then-match-local-to-remote).

7. **App shell + AppWorkbench growth freeze** — do **not** add new `useState` / large feature blocks to `src/App.tsx` or `src/app/AppWorkbench.tsx`. Combined line count of App shell + AppWorkbench may only decrease. New product state and UI must land in domain modules (`src/providers/`, `src/hooks/`, `src/components/`, `src/lib/`).

8. **Change / new-feature bar** — when asked to add or change product behavior, finish all three. Shipping a button or a stub that does not actually work is not done.

   1. **Interaction Logic** — the full click/keyboard/busy/error/empty path, not only the visible control.
   2. **Visual Consistency** — same chrome, spacing, menus, and states as the rest of the app. Do not invent a parallel skin.
   3. **Feature Parity** — same capability as the existing product surface it sits next to (local session, CLI, the other row in the same list). A control that looks like rewind/rollback/fork but does nothing is a Feature Parity miss — same class as the current rewind bug.

9. **Tests** — every case has one scenario: product regression (long-lived, ships in `pnpm test`) or task acceptance (proves one task, destroyed after verification). Unit and guard tests stay next to their source under `src/`; integration tests go in `tests/integration/`; acceptance tests go in `tests/acceptance/<date>-<task>/` and never into the default suite. See [testing.md](docs/llm-wiki/testing.md).

## Agent skills

### Issue tracker

Internal requirements live in Linear (team Boring Link) with one Project per requirement; public issues live upstream in `RongleCat/grok-app`.

### Triage labels

Five canonical roles: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`.

### Domain docs

Single-context: product vocabulary lives in `CONTEXT.md`; decisions live in `docs/adr/`.

### Desktop E2E

Use `agent-desktop` to see and operate the real desktop app. Before the first use, run
`agent-desktop status`, `agent-desktop skills get desktop`, and `agent-desktop skills get platform`, and follow them.
Verify UI-facing changes in the running `Grok Dev` app (`pnpm dev`) when the flow is reachable, and report what you exercised.
Setup, permissions, and the snapshot/ref loop: [docs/llm-wiki/desktop-e2e.md](docs/llm-wiki/desktop-e2e.md).
