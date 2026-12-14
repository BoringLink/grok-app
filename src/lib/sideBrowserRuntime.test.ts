// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import runtimeSource from "../../scripts/side-browser-runtime.js?raw";

type Result = Record<string, any>;
const install = () => new Function("window", "document", runtimeSource)(window, document) as void;
const call = (method: string, params: Record<string, unknown> = {}): Result =>
  JSON.parse(window.__GROK_BROWSER__.call(method, params)) as Result;
const pendingResult = async (result: Result): Promise<Result> => {
  expect(result).toMatchObject({ ok: true, pollMs: 100 });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const poll = call("poll", { id: result.pending });
    if (poll.done || !poll.ok) return poll;
    await new Promise((resolve) => window.setTimeout(resolve, 5));
  }
  throw new Error("Pending operation did not settle");
};

let fetchHandler: typeof fetch = async () => new Response("response body", { status: 200 });
window.fetch = ((...args: Parameters<typeof fetch>) => fetchHandler(...args)) as typeof fetch;
install();

beforeEach(() => {
  document.body.innerHTML = "";
  fetchHandler = async () => new Response("response body", { status: 200 });
});

describe("side browser runtime", () => {
  it("is idempotent on re-injection", () => {
    const api = window.__GROK_BROWSER__;
    install();
    expect(window.__GROK_BROWSER__).toBe(api);
  });

  it("reports page info", () => {
    expect(call("info")).toMatchObject({ ok: true, url: window.location.href, version: "2.2.0" });
  });

  it("detects React from its devtools hook", () => {
    (window as any).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {};
    window.dispatchEvent(new Event("DOMContentLoaded"));
    expect(call("detect")).toMatchObject({ name: "react", evidence: ["React devtools hook"] });
    delete (window as any).__REACT_DEVTOOLS_GLOBAL_HOOK__;
  });

  it("detects Vue from its global marker", () => {
    (window as any).__VUE__ = true;
    window.dispatchEvent(new Event("DOMContentLoaded"));
    expect(call("detect").name).toBe("vue");
    delete (window as any).__VUE__;
    window.dispatchEvent(new Event("DOMContentLoaded"));
  });

  it("detects an unmarked page as unknown", () => {
    expect(call("detect").name).toBe("unknown");
  });

  it("detects a Vite development server", () => {
    const script = document.createElement("script");
    script.src = "/@vite/client";
    document.head.appendChild(script);
    window.dispatchEvent(new Event("DOMContentLoaded"));
    expect(call("detect")).toMatchObject({ devServer: true, devServerKind: "vite" });
    script.remove();
  });

  it("assigns snapshot refs and rebuilds them on subsequent calls", () => {
    document.body.innerHTML = "<button>One</button><a href='/two'>Two</a>";
    const first = call("snapshot");
    expect(first.nodes.map((node: Result) => node.ref)).toEqual(["e1", "e2"]);
    expect(call("snapshot").nodes[0].ref).toBe("e1");
  });

  it("filters hidden snapshot nodes", () => {
    document.body.innerHTML = "<button>Visible</button><button hidden>Hidden</button>";
    expect(call("snapshot").nodes).toHaveLength(1);
  });

  it("limits snapshots to interactive nodes", () => {
    document.body.innerHTML = "<div>Plain</div><button>Action</button>";
    const nodes = call("snapshot", { interactiveOnly: true }).nodes;
    expect(nodes.map((node: Result) => node.tag)).toEqual(["button"]);
  });

  it("marks a maxNodes-limited snapshot truncated", () => {
    document.body.innerHTML = "<button>A</button><button>B</button>";
    expect(call("snapshot", { maxNodes: 1 })).toMatchObject({ count: 1, truncated: true });
  });

  it("clicks with pointer, mouse, focus, and click events", () => {
    document.body.innerHTML = "<button id='target'>Go</button>";
    const target = document.querySelector("button")!;
    const events: string[] = [];
    ["pointerdown", "mousedown", "focus", "mouseup", "click"].forEach((type) =>
      target.addEventListener(type, () => events.push(type)));
    expect(call("act", { action: "click", selector: "button" }).ok).toBe(true);
    expect(events).toEqual(["pointerdown", "mousedown", "focus", "mouseup", "click"]);
  });

  it("types after clearing by default and emits input and change", () => {
    document.body.innerHTML = "<input value='old'>";
    const input = document.querySelector("input")!;
    const events: string[] = [];
    input.addEventListener("input", () => events.push("input"));
    input.addEventListener("change", () => events.push("change"));
    call("act", { action: "type", selector: "input", text: "new" });
    expect(input.value).toBe("new");
    expect(events).toEqual(["input", "change"]);
  });

  it("appends typed text with clear false", () => {
    document.body.innerHTML = "<input value='old'>";
    call("act", { action: "type", selector: "input", text: "!", clear: false });
    expect(document.querySelector("input")!.value).toBe("old!");
  });

  it("types into contenteditable elements", () => {
    document.body.innerHTML = "<div contenteditable='true'>old</div>";
    const target = document.querySelector("div")!;
    let inputCount = 0;
    target.addEventListener("input", () => { inputCount += 1; });
    call("act", { action: "type", selector: "div", text: "new" });
    expect(target.textContent).toBe("new");
    expect(inputCount).toBe(1);
  });

  it("presses Enter and submits the containing form", () => {
    document.body.innerHTML = "<form><input></form>";
    const form = document.querySelector("form")!;
    let submissions = 0;
    form.addEventListener("submit", (event) => { event.preventDefault(); submissions += 1; });
    call("act", { action: "press", selector: "input", key: "Enter" });
    expect(submissions).toBe(1);
  });

  it("waits for a selector using the pending poll protocol", async () => {
    const pending = call("act", { action: "waitForSelector", selector: "#later", timeoutMs: 1000 });
    window.setTimeout(() => { document.body.innerHTML = "<div id='later'></div>"; }, 10);
    expect(await pendingResult(pending)).toMatchObject({ ok: true, done: true,
      result: { action: "waitForSelector", found: true } });
  });

  it("polls an unknown pending token as an error", () => {
    expect(call("poll", { id: "invalid" })).toEqual({ ok: false, error: "unknown pending id" });
  });

  it("waits for ready state and in-flight network idle", async () => {
    let finishFetch!: (response: Response) => void;
    fetchHandler = (() => new Promise<Response>((resolve) => { finishFetch = resolve; })) as typeof fetch;
    const request = window.fetch("/delayed");
    const pending = call("act", { action: "waitForIdle", timeoutMs: 1000 });
    window.setTimeout(() => finishFetch(new Response("done")), 30);
    await request;
    expect(await pendingResult(pending)).toMatchObject({ ok: true, done: true,
      result: { action: "waitForIdle", found: true } });
  });

  it("captures console calls and honors since cursors", () => {
    const before = call("console").cursor;
    window.console.warn("runtime warning");
    const entries = call("console", { since: before, level: "warn" }).entries;
    expect(entries.some((entry: Result) => entry.text.includes("runtime warning"))).toBe(true);
    expect(call("console", { since: entries[entries.length - 1].seq }).entries).toEqual([]);
  });

  it("captures window.onerror", () => {
    const before = call("console").cursor;
    window.onerror!("test error", "test.js", 1, 1, new Error("test error"));
    const entries = call("console", { since: before }).entries;
    expect(entries.some((entry: Result) => entry.level === "error")).toBe(true);
  });

  it("captures unhandled rejections", () => {
    const before = call("console").cursor;
    const rejection = new PromiseRejectionEvent("unhandledrejection", {
      promise: Promise.resolve(),
      reason: "rejected",
    });
    window.dispatchEvent(rejection);
    const entries = call("console", { since: before }).entries;
    expect(entries.some((entry: Result) => entry.text.includes("rejected"))).toBe(true);
  });

  it("captures fetch requests and optional body previews", async () => {
    await window.fetch("/fetch-test", { method: "POST", body: "request body" });
    const entries = call("network", { filter: "/fetch-test", includeBodies: true }).entries;
    expect(entries[0]).toMatchObject({ type: "fetch", method: "POST", status: 200,
      requestBody: "request body", responseBody: "response body" });
  });

  it("captures XMLHttpRequest requests", () => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/xhr-test");
    xhr.send();
    xhr.dispatchEvent(new Event("loadend"));
    expect(call("network", { filter: "/xhr-test" }).entries[0]).toMatchObject({ type: "xhr", method: "GET" });
  });

  it("keeps network bodies out of default results", async () => {
    await window.fetch("/body-hidden");
    expect(call("network", { filter: "/body-hidden" }).entries[0]).not.toHaveProperty("responseBody");
  });

  it("picker selection increases its version and preserves plain component names", () => {
    document.body.innerHTML = "<div id='plain'><img></div>";
    const initialVersion = call("picker", { action: "read" }).version;
    call("picker", { action: "start" });
    document.querySelector("#plain")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const selected = call("picker", { action: "read" });
    expect(selected).toMatchObject({ enabled: false, version: initialVersion + 1,
      selection: { componentName: "div", tag: "div" } });
  });

  it("picker resolves fake React fibers and stop preserves selection", () => {
    document.body.innerHTML = "<div id='react'></div>";
    function ReactComponent() {}
    (document.querySelector("#react") as any)["__reactFiber$test"] = { type: ReactComponent, return: null };
    call("picker", { action: "start" });
    document.querySelector("#react")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    call("picker", { action: "stop" });
    expect(call("picker", { action: "read" }).selection.componentName).toBe("ReactComponent");
  });

  it("clears picker selection and increases its version", () => {
    document.body.innerHTML = "<div>Pick</div>";
    call("picker", { action: "start" });
    document.querySelector("div")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const version = call("picker", { action: "read" }).version;
    call("picker", { action: "clear" });
    expect(call("picker", { action: "read" })).toMatchObject({ version: version + 1, selection: null });
  });

  it("opens, switches tabs, and closes the devtools panel", () => {
    expect(call("devtools", { action: "open" }).open).toBe(true);
    const root = document.querySelector("#__grok_browser_devtools")!.shadowRoot!;
    (root.querySelector("[data-tab='network']") as HTMLButtonElement).click();
    expect(call("devtools", { action: "status" }).tab).toBe("network");
    expect(call("devtools", { action: "close" }).open).toBe(false);
  });

  it("mounts a registered DevTools ui once per id", () => {
    const params = {
      action: "mount",
      id: "vue-devtools",
      kind: "iframe",
      url: "http://localhost:5173/__devtools__/",
    };
    call("devtools", params);
    call("devtools", params);
    expect(document.querySelectorAll("#__grok_devtools_ui_vue-devtools")).toHaveLength(1);
    expect(call("devtools", { action: "status" }).mounted).toContain("vue-devtools");
    call("devtools", { action: "unmount", id: "vue-devtools" });
  });

  it("marks mounted DevTools ui so the download polyfill skips it", () => {
    call("devtools", {
      action: "mount",
      id: "marked-frame",
      kind: "iframe",
      url: "http://localhost:5173/tools",
    });
    call("devtools", {
      action: "mount",
      id: "marked-script",
      kind: "script",
      url: "http://localhost:8097/backend.js",
    });
    expect(
      document.querySelector("#__grok_devtools_ui_marked-frame")?.getAttribute("data-grok-browser"),
    ).toBe("1");
    expect(
      document.querySelector("#__grok_devtools_ui_marked-script")?.getAttribute("data-grok-browser"),
    ).toBe("1");
    expect(call("devtools", { action: "status" }).mounted).toEqual(
      expect.arrayContaining(["marked-frame", "marked-script"]),
    );
    call("devtools", { action: "unmount", id: "marked-frame" });
    call("devtools", { action: "unmount", id: "marked-script" });
  });

  it("unmounts a registered DevTools ui", () => {
    call("devtools", {
      action: "mount",
      id: "svelte-devtools",
      kind: "iframe",
      url: "http://localhost:5173/.svelte-devtools/",
    });
    call("devtools", { action: "unmount", id: "svelte-devtools" });
    expect(document.querySelector("#__grok_devtools_ui_svelte-devtools")).toBeNull();
    expect(call("devtools", { action: "status" }).mounted).not.toContain("svelte-devtools");
  });

  it("rejects invalid ui mounts and the removed connect action", () => {
    expect(call("devtools", { action: "mount", id: "x", kind: "overlay", url: "http://localhost/x" }))
      .toMatchObject({ ok: false });
    expect(call("devtools", { action: "mount", id: "x", kind: "iframe", url: "javascript:alert(1)" }))
      .toMatchObject({ ok: false });
    expect(call("devtools", { action: "mount", id: "", kind: "iframe", url: "http://localhost/x" }))
      .toMatchObject({ ok: false });
    expect(call("devtools", { action: "connect", endpointId: "x" })).toMatchObject({ ok: false });
  });

  it("keeps the devtools panel DOM across status polls", () => {
    call("devtools", { action: "open" });
    const main = document.querySelector("#__grok_browser_devtools")!.shadowRoot!.querySelector("main")!;
    const marker = document.createElement("div");
    main.appendChild(marker);
    // status 是只读查询：前端轮询它镜像面板开关，不能把面板重绘掉。
    call("devtools", { action: "status" });
    expect(main.contains(marker)).toBe(true);
    call("devtools", { action: "open" });
    expect(main.contains(marker)).toBe(false);
    call("devtools", { action: "close" });
  });

  it("flags picker activity for the download polyfill", () => {
    call("picker", { action: "start" });
    expect((window as any).__GROK_BROWSER_PICKER_ACTIVE__).toBe(true);
    call("picker", { action: "stop" });
    expect((window as any).__GROK_BROWSER_PICKER_ACTIVE__).toBe(false);
  });

  it("renders screenshot as a pending data URL result", async () => {
    document.body.innerHTML = "<div style='color: red'>Capture</div>";
    const originalImage = window.Image;
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
    class MockImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { window.setTimeout(() => this.onload?.(), 0); }
    }
    (window as any).Image = MockImage;
    HTMLCanvasElement.prototype.getContext = (() => ({ drawImage: () => {} })) as any;
    HTMLCanvasElement.prototype.toDataURL = (() => "data:image/png;base64,ZmFrZQ==") as any;
    const result = await pendingResult(call("screenshot", { selector: "div", maxSize: 128 }));
    expect(result).toMatchObject({ ok: true, done: true,
      result: { dataUrl: "data:image/png;base64,ZmFrZQ==" } });
    (window as any).Image = originalImage;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
  });

  it("resolves eval through pending poll", async () => {
    const pending = call("eval", { expression: "Promise.resolve({ answer: 42 })", awaitPromise: true });
    expect(await pendingResult(pending)).toMatchObject({
      ok: true,
      done: true,
      result: { value: { answer: 42 } },
    });
  });

  it("evaluates multi-statement scripts as a function body", async () => {
    const pending = call("eval", {
      expression: "var total = 1; total += 2; return total;",
    });
    expect(await pendingResult(pending)).toMatchObject({
      ok: true,
      done: true,
      result: { value: 3 },
    });
  });

  it("keeps non-string href values out of snapshot nodes", () => {
    document.body.innerHTML =
      '<a id="link" href="https://example.com/x">x</a><svg id="icon"><use href="#sym"></use></svg>';
    const nodes = call("snapshot", {}).nodes as Result[];
    const link = nodes.find((node) => node.tag === "a");
    const use = nodes.find((node) => node.tag === "use");
    expect(link?.href).toBe("https://example.com/x");
    // SVG 的 `href` 是 SVGAnimatedString，序列化成 `{}` 只会污染 Agent 的快照。
    expect(use?.href).toBeUndefined();
  });

  it("returns structured errors for unknown methods and malformed calls", () => {
    expect(call("missing")).toMatchObject({ ok: false, error: expect.any(String) });
    expect(call("act", { action: "unknown" })).toMatchObject({ ok: false, error: expect.any(String) });
    expect(call("act", { action: "click", selector: "#missing" })).toMatchObject({ ok: false });
    expect(call("inspect")).toMatchObject({ ok: false });
    expect(call("screenshot")).toMatchObject({ ok: false });
  });
});

declare global {
  interface Window {
    __GROK_BROWSER__: { version: string; call: (method: string, params?: unknown) => string };
  }
}
