#!/usr/bin/env node
/**
 * Side Browser MCP —— 让 Agent 操作应用内浏览器的 stdio 工具族。
 *
 * 传输与 pr-monitor 的 MCP 脚本同构：stdin/stdout 上的 JSON-RPC，宿主端点
 * （URL + token）从 `GROK_APP_BROWSER_ENDPOINT` 指向的 JSON 文件读取，
 * 每次请求带 `x-grok-token`。会话 id 来自 `GROK_APP_SESSION_ID`。
 *
 * 路由契约见 `docs/llm-wiki/side-browser.md` §4；改动工具名或路由时，
 * `src-tauri/src/side_browser_mcp.rs` 的守卫用例会同步失败。
 */

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const ENDPOINT_ENV = "GROK_APP_BROWSER_ENDPOINT";
const SESSION_ENV = "GROK_APP_SESSION_ID";

/** 宿主 loopback 路由（与 `session_api.rs` 的常量一一对应）。 */
const ROUTES = [
  "/v1/browser/tabs",
  "/v1/browser/open",
  "/v1/browser/navigate",
  "/v1/browser/call",
  "/v1/browser/screenshot",
  "/v1/browser/cookies/clear",
  "/v1/browser/devtools/registry",
];

const NO_TAB_HINT =
  " Open a tab with browser_open, or pass a tab label.";

function env(name) {
  return String(process.env[name] ?? "").trim();
}

/** 宿主端点（URL + token）；会话或端点缺失时抛可读错误。 */
function endpoint() {
  if (!env(SESSION_ENV)) {
    throw new Error(`${SESSION_ENV} is not set: this session has no browser MCP context`);
  }
  const file = env(ENDPOINT_ENV);
  if (!file) {
    throw new Error(`${ENDPOINT_ENV} is not set: this session has no Grok App host`);
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`cannot read the host endpoint file (${file}): ${error.message}`);
  }
  const url = String(raw?.url ?? "").trim().replace(/\/+$/, "");
  const token = String(raw?.token ?? "").trim();
  if (!url || !token) {
    throw new Error(`host endpoint file (${file}) has no url/token`);
  }
  return { url, token };
}

/** 调宿主路由；非 2xx 一律抛错，由调用方转成 MCP `isError`。 */
async function call(method, path, body) {
  const { url, token } = endpoint();
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-grok-token": token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let result = null;
  if (text) {
    try {
      result = JSON.parse(text);
    } catch {
      result = null;
    }
  }
  if (!response.ok) {
    const message = String(
      result?.message || result?.error || text.trim() || `HTTP ${response.status}`,
    );
    const error = new Error(message);
    // 「没有活动标签」是 Agent 能自己修的错误：补一句怎么修。
    if (/No browser tab is active/.test(message)) error.message += NO_TAB_HINT;
    throw error;
  }
  return result;
}

function tabArg(args) {
  const tab = String(args?.tab ?? "").trim();
  return tab || undefined;
}

function requiredString(args, key) {
  const value = String(args?.[key] ?? "").trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}

/** 走 `/v1/browser/call` 的工具 → 运行时方法名。 */
const RUNTIME_METHODS = {
  browser_snapshot: "snapshot",
  browser_act: "act",
  browser_eval: "eval",
  browser_inspect: "inspect",
  browser_console: "console",
  browser_network: "network",
  browser_devtools: "devtools",
};

const tools = [
  {
    name: "browser_tabs",
    description:
      "List in-app browser tabs with labels, URLs, titles, and active state.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_open",
    description:
      "Open a URL in the in-app browser, or navigate an existing tab by label. If a tab is missing, open one here first.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "http, https, about, file, or data URL" },
        tab: {
          type: "string",
          description: "Existing tab label; omit to open/select a tab",
        },
        new_tab: {
          type: "boolean",
          description: "Open a new tab when tab is omitted",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_navigate",
    description:
      "Navigate, reload, hard-reload, or move backward/forward in a tab. Omit tab to use the active tab.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        url: { type: "string" },
        action: {
          type: "string",
          enum: ["reload", "hard_reload", "back", "forward"],
        },
      },
    },
  },
  {
    name: "browser_snapshot",
    description:
      "Read an accessibility-oriented page snapshot. Use returned ref values in subsequent browser_act, browser_inspect, and browser_screenshot calls; refs are valid only until the next snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        maxNodes: { type: "integer" },
        rootSelector: { type: "string" },
        interactiveOnly: { type: "boolean" },
        includeText: { type: "boolean" },
      },
    },
  },
  {
    name: "browser_act",
    description:
      "Interact with a page using an action and optional ref from the latest browser_snapshot, selector, text, key, or value.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        action: {
          type: "string",
          description:
            "click | dblclick | hover | focus | blur | type | press | scroll | select | check | waitForSelector | waitForText | waitForIdle",
        },
        ref: { type: "string", description: "ref from the latest browser_snapshot" },
        selector: { type: "string" },
        text: { type: "string" },
        key: { type: "string" },
        value: {},
        clear: { type: "boolean" },
        timeoutMs: { type: "integer" },
        deltaX: { type: "number" },
        deltaY: { type: "number" },
      },
      required: ["action"],
    },
  },
  {
    name: "browser_eval",
    description:
      "Run arbitrary page JavaScript; this is the escape hatch for page operations not covered by browser_snapshot or browser_act. A single expression is evaluated as-is; a multi-statement script runs as a function body, so use `return` to produce a value.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        expression: { type: "string" },
        awaitPromise: { type: "boolean" },
      },
      required: ["expression"],
    },
  },
  {
    name: "browser_inspect",
    description:
      "Inspect an element and its styles, attributes, and properties using a ref from the latest browser_snapshot or a selector.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        ref: { type: "string", description: "ref from the latest browser_snapshot" },
        selector: { type: "string" },
      },
    },
  },
  {
    name: "browser_console",
    description:
      "Read captured page console entries, optionally from a cursor and filtered by level.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        since: { type: "integer" },
        level: { type: "string" },
        limit: { type: "integer" },
        clear: { type: "boolean" },
      },
    },
  },
  {
    name: "browser_network",
    description:
      "Read captured fetch/XHR entries with optional cursor, URL filter, and request/response bodies.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        since: { type: "integer" },
        limit: { type: "integer" },
        filter: { type: "string" },
        includeBodies: { type: "boolean" },
        clear: { type: "boolean" },
      },
    },
  },
  {
    name: "browser_screenshot",
    description:
      "Capture the page or an element selected by a ref from the latest browser_snapshot or CSS selector. Returns an image when available and always reports the saved path.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        ref: { type: "string", description: "ref from the latest browser_snapshot" },
        selector: { type: "string" },
        max_size: { type: "integer" },
      },
    },
  },
  {
    name: "browser_devtools",
    description:
      "Inspect or control the in-page browser DevTools panel (console / network / elements). Framework DevTools are registered separately with browser_devtools_register.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: "string" },
        action: {
          type: "string",
          enum: ["status", "open", "close"],
        },
      },
      required: ["action"],
    },
  },
  {
    name: "browser_devtools_register",
    description: [
      "Register a frontend framework's DevTools into the in-app browser, or manage what is already registered. The app ships no framework DevTools of its own — this tool is the only way React / Vue / Svelte / … DevTools get in.",
      "",
      "Manifest (action=register):",
      "- id: stable slug — lowercase letters, digits, '-' and '_', starting with a letter or digit (max 64). Re-registering the same id replaces it.",
      "- name: optional display name (max 80).",
      "- origins: 1–8 exact origins, e.g. [\"http://localhost:5173\"] — http/https only, no wildcards; paths and query are dropped. A document is covered only when its location.origin equals one of them exactly, port included.",
      "- documentStart: up to 8 steps that run at document start, in order, before the page's own scripts. kind=\"script\" takes an http(s) url the host fetches (3s timeout, 2MB cap; a failed or empty fetch fails the whole register) and inlines; kind=\"code\" takes inline source. Both run as classic script source.",
      "- ui: how the DevTools interface is shown inside the page — { kind: \"iframe\" | \"script\", url, width?, height? }. iframe is pinned bottom-right (width/height clamped to 200–1600, default 420×320); script only appends <script src=url>. Omit ui when the DevTools renders its own interface — open then fails with \"has no ui\".",
      "- documentStart and ui: at least one is required.",
      "",
      "Why documentStart: most frameworks read their DevTools hook once while booting, so a hook installed later is ignored. The host inlines fetched scripts instead of letting the page load them, because an external script inserted at document start races the framework's own bundle.",
      "",
      "Three traps that fail silently:",
      "- Module builds. Inlined documentStart source and ui.kind=\"script\" are classic scripts: import / export / top-level await make that registration fail to parse and it never runs. Use a classic (IIFE / UMD) build; if only ESM exists, load it from a kind=\"code\" step with a dynamic import() — that resolves asynchronously, so a hook it installs can land after the framework booted.",
      "- Libraries that need an explicit init call (eruda and friends). ui.kind=\"script\" inserts the script tag and nothing else — no init is called. Put the init call in a documentStart kind=\"code\" step, then apply and open.",
      "- Iframe UIs the page side must accept. Some DevTools talk to the page over a channel keyed to the iframe their own page-side code registered (Vue DevTools only accepts the iframe listed in window[\"iframe:server-context\"]). ui.iframe alone mounts an iframe the page side ignores: blank panel, no connection. Register that page-side bridge in documentStart as well.",
      "",
      "Lifecycle: the registry lives in memory for this app run only, so a restart clears it. documentStart code is baked into a tab's webview when that webview is built, so registering never touches an open tab: the response lists pendingTabs (open tabs whose current document is on a declared origin) and those need action=apply, which rebuilds the tab at the same URL — in-page state is lost and the in-page runtime is re-injected. A failure inside one documentStart step only logs a console warning (\"grok devtools <id> documentStart failed\"); the remaining steps still run.",
      "",
      "Actions: register (manifest) → { registration, pendingTabs } · unregister (id) · list (registrations, without inlined source) · apply (tab) rebuild one tab · open / close (id, tab) mount or unmount a registration's ui in the live page. Mounting is idempotent per id and reads the ui from the registry, so it also works in a tab built before the registration; it mounts into whatever document the tab shows now, so keep it to tabs on the declared origins. After unregister, pendingTabs lists the tabs still running its documentStart code — apply to drop it.",
      "",
      "Security: origins outside loopback (localhost / 127.0.0.1 / ::1 / *.localhost) always reach the user's tool-permission prompt — the host never auto-approves them, and it asks as well when it cannot read the scope. Nothing here blocks or rewrites what the user does in the browser.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["register", "unregister", "list", "apply", "open", "close"],
        },
        tab: {
          type: "string",
          description: "Tab label; omit to use the active tab (apply / open / close)",
        },
        id: {
          type: "string",
          description: "Registration id (unregister / open / close)",
        },
        manifest: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            origins: { type: "array", items: { type: "string" } },
            documentStart: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  kind: { type: "string", enum: ["script", "code"] },
                  url: { type: "string", description: "kind=script: source the host fetches and inlines" },
                  source: { type: "string", description: "kind=code: inline source" },
                },
                required: ["kind"],
              },
            },
            ui: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["iframe", "script"] },
                url: { type: "string" },
                width: { type: "integer" },
                height: { type: "integer" },
              },
              required: ["kind", "url"],
            },
          },
          required: ["id", "origins"],
        },
      },
      required: ["action"],
    },
  },
];

async function runTool(name, args) {
  if (name === "browser_tabs") return call("GET", ROUTES[0]);
  if (name === "browser_open") {
    return call("POST", ROUTES[1], {
      url: requiredString(args, "url"),
      tab: tabArg(args),
      new_tab: args?.new_tab,
    });
  }
  if (name === "browser_navigate") {
    return call("POST", ROUTES[2], {
      tab: tabArg(args),
      url: args?.url,
      action: args?.action,
    });
  }
  if (name === "browser_screenshot") {
    return call("POST", ROUTES[4], {
      tab: tabArg(args),
      ref: args?.ref,
      selector: args?.selector,
      max_size: args?.max_size,
    });
  }
  if (name === "browser_devtools_register") {
    return call("POST", ROUTES[6], {
      action: requiredString(args, "action"),
      tab: tabArg(args),
      id: args?.id,
      manifest: args?.manifest,
    });
  }
  const methodName = RUNTIME_METHODS[name];
  if (!methodName) throw new Error(`unknown tool: ${name}`);
  if (name === "browser_eval") requiredString(args, "expression");
  if (name === "browser_act" || name === "browser_devtools") {
    requiredString(args, "action");
  }
  const { tab, ...params } = args || {};
  return call("POST", ROUTES[3], {
    tab: tabArg(args),
    method: methodName,
    params,
  });
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, content, isError = false) {
  send({ jsonrpc: "2.0", id, result: { content, isError } });
}

/** 截图结果 → MCP content（文本路径 + 图片）。宿主字段是 camelCase。 */
function screenshotContent(value) {
  const content = [{ type: "text", text: `Saved screenshot: ${value?.path ?? ""}` }];
  const dataUrl = String(value?.dataUrl ?? "");
  if (dataUrl.startsWith("data:")) {
    const mimeType = dataUrl.match(/^data:([^;,]+)/)?.[1] || "image/png";
    content.push({
      type: "image",
      data: dataUrl.replace(/^data:[^,]*,/, ""),
      mimeType,
    });
  }
  return content;
}

async function handle(message) {
  if (!message || typeof message !== "object") return;
  const { id, method, params } = message;
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "side-browser", version: "1.0.0" },
      },
    });
  }
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools } });
  if (method === "tools/call") {
    const name = params?.name;
    try {
      const value = await runTool(name, params?.arguments || {});
      if (name === "browser_screenshot") return result(id, screenshotContent(value));
      return result(id, [{ type: "text", text: JSON.stringify(value) }]);
    } catch (error) {
      return result(id, [{ type: "text", text: error?.message || String(error) }], true);
    }
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (id !== undefined && id !== null) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    void handle(JSON.parse(trimmed));
  } catch {
    // 保持 stdio 传输存活：单行坏 JSON 不应终止整个 MCP 进程。
  }
});
