/**
 * 侧工作台浏览器（side browser）的共享类型。
 *
 * 三个消费方共用同一份契约：
 * - 页面内运行时 `scripts/side-browser-runtime.js`（宿主注入，产出这些结构）；
 * - 前端外壳（BrowserTab / 选择面板 / DevTools 面板）；
 * - composer 的元素 chip（`[[el:…]]` token 的负载）。
 *
 * 规格见 `docs/llm-wiki/side-browser.md`。
 */

/** 元素在页面视口里的矩形（CSS 像素）。 */
export type BrowserElementRect = { x: number; y: number; w: number; h: number };

/** 框架给出的源码位置（React fiber `_debugSource` / Vue SFC `__file`）。 */
export type BrowserElementSource = {
  file?: string;
  line?: number;
  column?: number;
};

/**
 * 选中元素的结构化描述：选择面板、chip token、Agent 提示共用。
 *
 * `componentName` 是 chip 的显示名（组件名；无框架时是小写标签名）。
 */
export type BrowserElementDescriptor = {
  /** 结构版本，演进时递增。 */
  v: 1;
  /** chip 显示名：`div` / `ReactComponent` / `MyVueComp`。 */
  componentName: string;
  /** 小写标签名。 */
  tag: string;
  id?: string;
  /** 前 5 个 class。 */
  classes?: string[];
  /** 唯一定位用的 CSS 路径。 */
  cssPath: string;
  /** 元素可见文本，≤ 200 字符。 */
  text?: string;
  /** outerHTML，≤ 1200 字符。 */
  html?: string;
  rect: BrowserElementRect;
  dpr: number;
  /** 页面 URL。 */
  url: string;
  title?: string;
  framework?: { name: FrameworkName; version?: string };
  source?: BrowserElementSource;
  /** 已保存的元素截图附件路径（可选）。 */
  screenshotPath?: string;
};

/** 运行时识别出的前端框架。 */
export type FrameworkName =
  | "react"
  | "vue"
  | "react-native"
  | "expo"
  | "taro"
  | "uni-app"
  | "flutter"
  | "angular"
  | "svelte"
  | "unknown";

/** snapshot 的一个节点；`ref` 在每次 snapshot 时重建。 */
export type SnapshotNode = {
  ref: string;
  role: string;
  name: string;
  tag: string;
  depth: number;
  rect: BrowserElementRect;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  href?: string;
  text?: string;
};

export type ConsoleLevel = "log" | "info" | "warn" | "error" | "debug";

export type ConsoleEntry = {
  seq: number;
  ts: number;
  level: ConsoleLevel;
  text: string;
  args?: string[];
};

export type NetworkEntry = {
  seq: number;
  ts: number;
  type: "fetch" | "xhr";
  method: string;
  url: string;
  status: number;
  ok: boolean;
  durationMs: number;
  requestBody?: string;
  responseBody?: string;
};

/** 运行时所有 `call` 的统一返回外壳。 */
export type RuntimeResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string };

/** 宿主截图命令的返回。 */
export type SideBrowserScreenshot = {
  path: string;
  dataUrl?: string;
  width: number;
  height: number;
  source: "native" | "element";
};

/** 宿主清除 Cookie 的返回。 */
export type SideBrowserClearCookies = {
  cleared: boolean;
  scope: "cookies" | "all";
  note?: string;
};
