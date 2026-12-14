// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import polyfillSource from "../../scripts/side-browser-download-polyfill.js?raw";

// 宿主用 include_str! 注入同一份脚本，只替换标签占位符。
const source = polyfillSource.replace(
  "__GROK_SBDL_LABEL__",
  JSON.stringify("resource-browser-test"),
);

const fetchMock = vi.fn(async (): Promise<Response> => {
  throw new Error("offline");
});

/** 记录 sbdl:// / http://sbdl.localhost beacon（意图 / 手势上报），不发请求。 */
const beacons: string[] = [];

/**
 * 记录每一次 `document.title` 赋值：标题信号发出 150ms 后会被还原，跨用例的还原定时器还会
 * 互相踩，所以断言只能看赋值记录，不能看某一刻的 `document.title`。
 */
const titles: string[] = [];
const titleDescriptor = Object.getOwnPropertyDescriptor(
  Document.prototype,
  "title",
);
if (titleDescriptor?.get && titleDescriptor.set) {
  Object.defineProperty(document, "title", {
    configurable: true,
    get() {
      return titleDescriptor.get!.call(this);
    },
    set(value: string) {
      titles.push(String(value));
      titleDescriptor.set!.call(this, value);
    },
  });
}

class SilentImage {
  set src(value: string) {
    beacons.push(value);
  }
}

(globalThis as unknown as { Image: unknown }).Image = SilentImage;
(globalThis as unknown as { fetch: unknown }).fetch = fetchMock;
new Function("window", "document", source)(window, document);

/**
 * 模拟一次真实用户手势：直接写 polyfill 在 trusted 事件里记录的时间戳。
 * jsdom 的事件实例把 `isTrusted` 定义成不可重定义的属性，造不出 trusted 事件；
 * 反向（脚本 dispatch 的事件不算手势）由 `scriptEvent` 覆盖。
 */
function trustedGesture() {
  setWindowFlag("__grokSbdlGestureAt", Date.now());
}

/** 页面脚本自己 dispatch 的事件（isTrusted 为 false）。 */
function scriptEvent(type = "pointerdown") {
  window.dispatchEvent(new window.Event(type, { bubbles: true }));
}

function windowFlag(): Record<string, unknown> {
  return window as unknown as Record<string, unknown>;
}

function setWindowFlag(name: string, value: unknown) {
  windowFlag()[name] = value;
}

function clearWindowFlag(name: string) {
  delete windowFlag()[name];
}

function anchor(href: string, download: string) {
  const element = document.createElement("a");
  element.href = href;
  element.setAttribute("download", download);
  document.body.appendChild(element);
  return element;
}

function plainAnchor(href: string) {
  const element = document.createElement("a");
  element.href = href;
  document.body.appendChild(element);
  return element;
}

/** 门槛信号只走标题通道（协议 beacon 会撞 wry 的 url_scheme_handler abort）。 */
function declaredIntent() {
  return document.title.startsWith("__GROK_DL_INTENT__|")
    ? document.title
    : undefined;
}

function gateBeacons() {
  return beacons.filter(
    (beacon) => beacon.includes("/intent?") || beacon.includes("/gesture?"),
  );
}

beforeEach(() => {
  document.body.innerHTML = "";
  document.title = "";
  beacons.length = 0;
  titles.length = 0;
  fetchMock.mockClear();
  // 门槛状态记在 window 上，每个用例从「没有任何手势」开始。
  clearWindowFlag("__grokSbdlGestureAt");
  clearWindowFlag("__grokSbdlAgentAt");
  clearWindowFlag("__GROK_BROWSER_PICKER_ACTIVE__");
  // 放行被拦截以外的普通点击，避免 jsdom 报「未实现导航」。
  document.addEventListener("click", (event) => event.preventDefault());
});

describe("side browser download polyfill", () => {
  it("ignores a download anchor the page appends without a user gesture", () => {
    // bing.com 打开即弹保存框的形状：页面自己 append <a download> 并 click。
    anchor("https://www.bing.com/th?id=OHR.BingWallpaper.jpg", "BingWallpaper").click();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not trust navigator.userActivation", () => {
    // WKWebView 里页面刚加载、没有任何输入时 hasBeenActive / isActive 就已经是 true
    // （2026-12-11 实测），拿它当门槛等于没有门槛：bing 一打开就会把静默登录 iframe
    // 交给下载桥。
    Object.defineProperty(window.navigator, "userActivation", {
      configurable: true,
      value: { hasBeenActive: true, isActive: true },
    });
    const frame = document.createElement("iframe");
    frame.src = "https://api.example.com/jobs/90/download";
    document.body.appendChild(frame);
    expect(fetchMock).not.toHaveBeenCalled();
    Reflect.deleteProperty(window.navigator, "userActivation");
  });

  it("leaves an OAuth iframe alone even after a user gesture", () => {
    trustedGesture();
    const frame = document.createElement("iframe");
    frame.src = "https://login.live.com/oauth20_authorize.srf?client_id=1";
    document.body.appendChild(frame);
    expect(frame.getAttribute("src")).toContain("oauth20_authorize");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes over a download-looking iframe after a user gesture", () => {
    trustedGesture();
    const frame = document.createElement("iframe");
    frame.src = "https://api.example.com/jobs/42/download";
    document.body.appendChild(frame);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.example.com/jobs/42/download",
      expect.objectContaining({ credentials: "include" }),
    );
    expect(frame.getAttribute("src")).toBe("about:blank");
  });

  it("takes over a signed object URL iframe after a user gesture", () => {
    trustedGesture();
    const frame = document.createElement("iframe");
    frame.src =
      "https://bucket.s3.amazonaws.com/out?response-content-disposition=attachment%3B%20filename%3Dclip.mp4";
    document.body.appendChild(frame);
    expect(fetchMock).toHaveBeenCalled();
    expect(frame.getAttribute("src")).toBe("about:blank");
  });

  it("does not save an HTML response fetched in-page", async () => {
    // blob 路径在页面里就落地了，宿主守卫看不到响应头：登录 / 授权页必须在这里拦下。
    trustedGesture();
    fetchMock.mockImplementationOnce(
      async () =>
        new Response("<html>login</html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    const frame = document.createElement("iframe");
    frame.src = "https://api.example.com/jobs/91/download";
    document.body.appendChild(frame);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled(), {
      timeout: 5_000,
    });
    expect(
      titles.some(
        (title) =>
          title.startsWith("__GROK_SBDL__") ||
          title.startsWith("__GROK_DL_URL__"),
      ),
    ).toBe(false);
    expect(
      beacons.some(
        (beacon) => beacon.includes("/ready?") || beacon.includes("/url?"),
      ),
    ).toBe(false);
  });

  it("still delivers a real file response fetched in-page", async () => {
    trustedGesture();
    fetchMock.mockImplementationOnce(async () => {
      const response = new Response("binary", {
        headers: { "content-type": "application/octet-stream" },
      });
      // Node 22 returns an undici Blob that jsdom's FileReader does not accept.
      response.blob = async () =>
        new window.Blob(["binary"], { type: "application/octet-stream" });
      return response;
    });
    const frame = document.createElement("iframe");
    frame.src = "https://api.example.com/jobs/92/download";
    document.body.appendChild(frame);
    await vi.waitFor(
      () => {
        expect(titles.some((title) => title.startsWith("__GROK_SBDL__"))).toBe(
          true,
        );
      },
      { timeout: 5_000 },
    );
  });

  it("takes over a download anchor after the host marks an Agent action", () => {
    // 宿主在 act / eval 前写时间戳：Agent 替用户点下载链接仍然要走下载桥。
    setWindowFlag("__grokSbdlAgentAt", Date.now());
    anchor("https://example.com/agent-clip.mp4", "agent-clip.mp4").click();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://example.com/agent-clip.mp4",
      expect.objectContaining({ credentials: "include" }),
    );
  });

  it("drops a stale user gesture", () => {
    // 手势窗口只有 10s：用户点过别的东西之后，页面自己触发的下载不算手动保存。
    setWindowFlag("__grokSbdlGestureAt", Date.now() - 60_000);
    anchor("https://example.com/stale-gesture.mp4", "stale-gesture.mp4").click();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("no longer hooks window.open", () => {
    // 弹窗由宿主新开浏览器标签（request_popup_tab），手势由宿主带到新标签上。
    expect(source).not.toContain("window.open =");
  });

  it("drops a stale Agent marker", () => {
    setWindowFlag("__grokSbdlAgentAt", Date.now() - 60_000);
    anchor("https://example.com/stale-agent.mp4", "stale-agent.mp4").click();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("downloads a clicked download anchor after a user gesture", () => {
    trustedGesture();
    anchor("https://example.com/clip.mp4", "clip.mp4").click();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://example.com/clip.mp4",
      expect.objectContaining({ credentials: "include" }),
    );
  });

  it("reports the anchor as the download source", async () => {
    // 宿主靠来源决定：响应其实是页面（登录 / 授权页）时，锚点点击退回成普通导航。
    // URL 与其他用例不同：polyfill 对同一 href 有 2.5s 去重。
    trustedGesture();
    anchor("https://example.com/source-anchor.mp4", "source-anchor.mp4").click();
    await vi.waitFor(
      () => {
        expect(titles).toContain(
          "__GROK_DL_URL__|source-anchor.mp4|https://example.com/source-anchor.mp4|anchor",
        );
      },
      { timeout: 5_000 },
    );
    expect(beacons.some((beacon) => beacon.includes("src=anchor"))).toBe(true);
  });

  it("reports the iframe as the download source", async () => {
    trustedGesture();
    const frame = document.createElement("iframe");
    frame.src = "https://api.example.com/jobs/77/download";
    document.body.appendChild(frame);
    await vi.waitFor(
      () => {
        expect(titles.some((title) => title.endsWith("|iframe"))).toBe(true);
      },
      { timeout: 5_000 },
    );
    expect(beacons.some((beacon) => beacon.includes("src=iframe"))).toBe(true);
  });

  it("ignores script-dispatched events", () => {
    // 页面脚本自己 dispatch 的事件不能解锁下载（否则 bing 这类页面又能自弹保存框）。
    scriptEvent();
    anchor("https://example.com/script-unlocked.mp4", "script.mp4").click();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never touches the runtime's own devtools endpoints", () => {
    trustedGesture();
    const frame = document.createElement("iframe");
    frame.setAttribute("data-grok-browser", "1");
    frame.src = "https://dev.example.com/__vue_devtools__/index.js";
    document.body.appendChild(frame);
    expect(frame.getAttribute("src")).toContain("__vue_devtools__");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stays out of the way while the element picker is active", () => {
    trustedGesture();
    setWindowFlag("__GROK_BROWSER_PICKER_ACTIVE__", true);
    anchor("https://example.com/report.pdf", "report.pdf").click();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("declares a plain link navigation to the host after a user gesture", () => {
    // 宿主 on_download 的门槛：没被 polyfill 接管的普通链接可能返回附件，
    // 页面必须先声明「这是用户要的导航」，宿主才放行原生下载。
    trustedGesture();
    plainAnchor("https://example.com/api/export").click();
    expect(declaredIntent()).toBe(
      "__GROK_DL_INTENT__|https://example.com/api/export",
    );
    // 门槛信号只走标题通道，不发自定义协议请求。
    expect(gateBeacons()).toEqual([]);
  });

  it("declares a form submission target after a user gesture", () => {
    trustedGesture();
    const form = document.createElement("form");
    form.setAttribute("action", "https://example.com/api/report");
    document.body.appendChild(form);
    form.dispatchEvent(
      new window.Event("submit", { bubbles: true, cancelable: true }),
    );
    expect(declaredIntent()).toBe(
      "__GROK_DL_INTENT__|https://example.com/api/report",
    );
  });

  it("declares nothing without a user gesture", () => {
    plainAnchor("https://example.com/api/no-gesture").click();
    expect(document.title).toBe("");
    expect(declaredIntent()).toBeUndefined();
  });

  it("declares nothing for the runtime's own elements", () => {
    trustedGesture();
    const element = plainAnchor("https://dev.example.com/__vue_devtools__/export");
    element.setAttribute("data-grok-browser", "1");
    element.click();
    expect(document.title).toBe("");
    expect(declaredIntent()).toBeUndefined();
  });

  it("declares nothing while the element picker is active", () => {
    trustedGesture();
    setWindowFlag("__GROK_BROWSER_PICKER_ACTIVE__", true);
    plainAnchor("https://example.com/api/picker").click();
    expect(declaredIntent()).toBeUndefined();
  });

  it("does not report a gesture for script-dispatched events", () => {
    // 手势窗口只认真实用户事件：页面脚本自己 dispatch 的事件不能解锁宿主下载门槛。
    scriptEvent();
    expect(document.title).toBe("");
    expect(gateBeacons()).toEqual([]);
  });
});
