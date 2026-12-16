# Side browser — 应用内浏览器（重构后的规格）

本条目即现行规格。侧工作台浏览器 = React 外壳（地址栏 / 工具栏 / 选择面板）
+ Tauri 子 WebView（真正的网页）+ **页面内运行时**（注入脚本，Agent 与用户共用）
+ 宿主命令 / loopback API / MCP 工具族。

§1–§8 描述的是 wry 引擎（Windows WebView2 / Linux webkit2gtk）；macOS 的侧浏览器只有 CEF（Chromium）
引擎，见 §9。

## 1. 分层

```text
AppWorkbench → useSideWorkbenchChrome（标签状态 + agent-open 监听）
└─ SideWorkbench（标签栏 + 持久挂载内容区）
   └─ SideTabBody(kind=browser)
      └─ BrowserTab（地址栏 / 强制刷新 / 选择元素 / 清除 Cookie / DevTools / 外开）
         └─ EmbeddedBrowser（子 WebView 生命周期 + 几何同步；无 URL 时不创建）
            └─ Tauri child WebView `resource-browser-<tabId>`
               └─ 页面内运行时 window.__GROK_BROWSER__（initialization_script）
                  ├─ console / network 环形缓冲
                  ├─ snapshot / act / inspect / eval
                  ├─ 选择元素 overlay（用户与 Agent 共用）
                  ├─ 页面内 DevTools 面板（Shadow DOM：console / network / elements）
                  └─ Agent 注册的框架 DevTools（宿主初始化脚本 + 运行时 mount / unmount）
```

- 标签**不活跃也保持挂载**（`sw__persist-host` 隐藏容器），切换只 hide/show。
- **打开浏览器容器默认不开启任何 URL**：标签 `url` 为空时不创建子 WebView，
  只渲染空态（提示 + 地址栏）。首次提交 URL 才 `side_browser_create`。
- 页面内运行时由宿主 `include_str!("../../../scripts/side-browser-runtime.js")`
  作为 `initialization_script` 注入（文档开始时执行，早于页面脚本），
  与下载 polyfill（`scripts/side-browser-download-polyfill.js`）串联注入；重复注入幂等。
  Agent 注册的框架 DevTools（§5）追加在最后，每段自带源守卫。
- **下载 polyfill 只接管「用户明确要下载」的意图**（否则页面一打开就弹保存框）：
  本文档最近 10s 内必须有过**真实**用户手势——只认 `isTrusted` 的指针 / 键盘 / 点击事件（记在
  `window.__grokSbdlGestureAt`），外加宿主在 Agent `act` / `eval` 前写入的
  `window.__grokSbdlAgentAt`（同样 10s 窗口）；**不能用 `navigator.userActivation`**：
  WKWebView 里页面刚加载、没有任何输入时 `hasBeenActive` / `isActive` 就已经是 true
  （2026-12-11 实测），拿它当门槛等于没有门槛；
  元素拾取期间不接管（`window.__GROK_BROWSER_PICKER_ACTIVE__`）；
  运行时自己插入的 DevTools 端点元素带 `data-grok-browser="1"` 豁免；
  iframe 只在 URL 像文件 / 下载接口时接管（OAuth、埋点、广告 iframe 原样放行）；
  锚点只在点击 / `a.click()` 时接管，插入 DOM 不再触发下载。
- **只有「用户手动保存 / Agent 的保存动作」弹保存框**，其余遵循浏览器自然行为：
  浏览器把「响应 MIME 不可显示」的导航直接转成下载（注册 `on_download` 即开启这条转换），
  宿主按意图分两档（`side_browser_host.rs` 的 `DownloadTier`）：
  1. **保存框**（`Dialog`）：页面在真实用户手势下声明过这个导航目标（polyfill 走
     `__GROK_DL_INTENT__` 标题；锚点点击、表单提交、`a.click()` 都上报，命中即消费、20s 过期）、
     该 WebView 最近 10s 内有过真实用户手势（polyfill 上报 `__GROK_DL_GESTURE__` 标题，Agent 的
     `act` 也算——`eval` 是任意脚本，不算手动保存）、或用户点开的弹窗在新标签里继承到的那次手势。
     URL 超过 2000 字符时标题通道装不下，只能靠手势窗口兜底。
  2. **浏览器自然行为**（`Browser`）：没有保存意图的下载**不弹保存框**，文件落进系统下载目录
     （唯一文件名），状态行照常提示。地址栏 / Agent `open` / `navigate` / `reload` 打开的 URL
     属于这一档——打开附件不等于用户要选保存位置。
  宿主自己的请求（下载桥 `sbdl://` / `sbdl.localhost`、注册表里由宿主挂载的框架 DevTools UI URL）
  一律取消，不进 staging。
- **下载桥（`sbdl` → 宿主 reqwest）同样只在有保存意图时执行**：页面自己也能写 `document.title`
  或直接请求 `sbdl://`，所以宿主不只信信号——标题信号、`/ready`、`/url`、POST 都要过
  `has_explicit_save_intent`（该 WebView 最近 10s 内的真实手势 / Agent `act`），否则丢弃。
  协议端点只认**发起请求的 WebView 标签**，不信页面自报的 `label`。
  最终响应是 HTML / XML 文档且没有 `Content-Disposition: attachment` 时不算下载——登录 / 授权页
  被当文件保存，就是 bing OAuth 保存框的来源。来源是锚点点击且没有被重定向时仍然尊重下载意图；
  其余情况一律放弃，锚点来源改为在当前子 WebView 里按普通导航打开最终 URL，用户看到登录页而不是
  一个 HTML 文件。每一跳按**当前**目标重新取 cookie，不把第一跳的会话 cookie 跨站转发给登录 /
  授权域。
- **门槛信号只走 `document.title`，不发 `sbdl://` 协议请求**：`sbdl://` 请求会经过 wry 的
  `url_scheme_handler::start_task`，它对收到的 WebView 直接读 wry ivar；任何不是 wry 自己
  初始化出来的 WebView（例如弹窗）都会在那里 panic，主线程 abort 整个应用
  （2026-12-11 17:12 实测崩溃，见下一条）。手势 / 意图上报频率高，不能走协议；
  下载 polyfill 自己的 `/url` / `/ready` beacon 是既有行为，仍在用。
- **弹窗（`target="_blank"` / `window.open`）一律 `Deny`，改为新开一个浏览器标签并切过去**：
  wry 0.55.1 在 `NewWindowResponse::Allow` 时自己新建一个普通 `WKWebView`（没有 wry ivar），
  放进一个与宿主窗口等大的 `NSWindow`——页面直接盖住整个应用 UI；它还继承了 `sbdl` 协议
  处理器，页面里任何 `sbdl://` 请求都会在 `start_task` 里 abort 整个应用。
  宿主发 `side-browser://popup-open` `{ url, sourceLabel }`，前端（`useSideWorkbenchChrome`）
  新建浏览器标签并把它设为当前标签；没有近期用户手势的弹窗按浏览器默认拦截（不开标签）；
  `about:blank` / `javascript:` / `data:` 弹窗直接丢弃。用户点开的弹窗如果自己变成下载，
  新标签继承那次手势（`create` 时消费 `PENDING_POPUP_NAVIGATIONS`），仍算用户手动保存。
- **所有浏览器标签共享同一份存储（Cookie / localStorage / 缓存）**：每个子 WebView 都用同一个
  `data_directory`（`side_browser_data_directory()`）与同一个 `data_store_identifier`
  （`SIDE_BROWSER_DATA_STORE`，macOS 14+ 走 `WKWebsiteDataStore::dataStoreForIdentifier`），
  与 Google 登录窗口也共享；新开的标签、弹窗标签、Agent 标签一视同仁。

## 2. 页面内运行时契约（`window.__GROK_BROWSER__`）

唯一入口，宿主与前端都只通过它操作页面：

```js
__GROK_BROWSER__.call(method, params) // → JSON.stringify(result)，异常一律捕获
__GROK_BROWSER__.version             // 运行时版本，宿主重注入时比对
```

所有返回都形如 `{ ok: true, ... }` 或 `{ ok: false, error: "<message>" }`。
`call` 必须**在脚本内捕获全部异常**（Windows WebView2 不回传异常）。

| method | params | 返回（ok 时） |
|---|---|---|
| `info` | — | `{ version, url, title, readyState, framework, devtools }` |
| `detect` | — | `FrameworkInfo`（见 §5） |
| `snapshot` | `{ maxNodes?, rootSelector?, interactiveOnly?, includeText? }` | `{ url, title, nodes: SnapshotNode[], count, truncated }` |
| `act` | `{ action, ref?, selector?, text?, key?, value?, clear?, timeoutMs?, deltaX?, deltaY? }` | `{ action, ref?, tag?, ... }` |
| `eval` | `{ expression, awaitPromise? }` | `{ value }`（JSON-safe，截断到 200KB） |
| `inspect` | `{ ref?, selector? }` | `{ element: BrowserElementDescriptor, styles, attributes, props? }` |
| `console` | `{ since?, level?, limit?, clear? }` | `{ cursor, entries: ConsoleEntry[] }` |
| `network` | `{ since?, limit?, filter?, includeBodies?, clear? }` | `{ cursor, entries: NetworkEntry[] }` |
| `picker` | `{ action: "start" \| "stop" \| "read" \| "clear" }` | `start/stop/clear` → `{ enabled }`；`read` → `{ enabled, version, selection }` |
| `devtools` | `{ action: "status" \| "open" \| "close" \| "mount" \| "unmount", id?, kind?, url?, width?, height? }` | `{ open, tab, framework, mounted }` |
| `screenshot` | `{ ref?, selector?, maxSize? }` | `{ dataUrl, width, height }`（元素级，foreignObject→canvas） |

- `devtools` 的 `status` 是**只读查询**（前端轮询它镜像面板开关）：不重绘面板，
  避免把面板滚动位置和按下的按钮重置掉。
- `devtools` 的 `mount` / `unmount` 只负责把 Agent 注册的 DevTools UI 元素插进当前文档
  （`id` 幂等，元素带 `data-grok-devtools-id` 与 `data-grok-browser="1"`，后者先于赋值 `src`
  与插入 DOM，下载 polyfill 见到标记就放行）。运行时不知道任何具体框架，也不预置任何端点。
- 页面内面板只有 console / network / elements 三页；框架 DevTools 不进面板。

- `SnapshotNode = { ref, role, name, tag, depth, rect, value?, checked?, disabled?, expanded?, href?, text? }`，
  `ref` 形如 `e12`，**每次 snapshot 重建** ref→element 映射。
- `act.action ∈ click | dblclick | hover | focus | blur | type | press | scroll | select | check | waitForSelector | waitForText | waitForIdle`。
  `type` 用 native value setter + `input`/`change`（React/Vue 安全）；
  `waitFor*` 轮询，`timeoutMs` 上限 12000（宿主 eval 硬超时 15s）。
- `ConsoleEntry = { seq, ts, level, text, args? }`（`level ∈ log|info|warn|error|debug`，
  捕获 `console.*` + `window.onerror` + `unhandledrejection`，环形上限 500）。
- `NetworkEntry = { seq, ts, type: "fetch"|"xhr", method, url, status, ok, durationMs, requestBody?, responseBody? }`
  （patch `fetch` / `XMLHttpRequest`，body 预览各 ≤ 2KB 文本，环形上限 500）。
- `BrowserElementDescriptor` 定义在 `src/lib/sideBrowser/types.ts`（前端与 chip 共用）。

## 3. 宿主命令（Tauri）

新增（`commands/terminal.rs` + `command_registry.rs`，阻塞型一律 `spawn_blocking`）：

| 命令 | 参数 | 返回 |
|---|---|---|
| `side_browser_call` | `label, method, params?: String(JSON)` | `String`（运行时 `call` 的原始 JSON 字符串） |
| `side_browser_hard_reload` | `label` | `()` — 忽略缓存重载（macOS CEF `reload_ignore_cache()`；Windows CDP `Page.reload {ignoreCache:true}`；其余降级 `reload()`） |
| `side_browser_clear_cookies` | `label` | `{ cleared: bool, scope: "cookies" \| "all", note?: String }` |
| `side_browser_screenshot` | `label, ref?, selector?, maxSize?` | `{ path, dataUrl?, width, height, source: "native" \| "element" }` |
| `side_browser_report_active` | `label` | `()` — 前端在标签激活时上报，宿主记住「当前标签」 |

保留：`create / close / list / navigate / reload / url / eval / snapshot`；`install_download_hook` 只在非 macOS 存在（见 §9）。

- **清除 Cookie 只清 cookie**（macOS 走 CEF 的 `Network.clearBrowserCookies`；
  Windows `ClearBrowsingData(COOKIES)`；Linux 无精确接口时降级为全部浏览数据并在
  `note` 里说明）。cookie 与 Google 登录窗口共享同一 data store，清除即退出登录。
- **截图**：视口截图走平台原生（macOS 走 CEF 的 `Page.captureScreenshot`、Windows `CapturePreview`），
  不可用时返回元素级截图（运行时 `screenshot`）并在 `source` 标注。
- 框架 DevTools 注册表**没有 Tauri 命令**：它只走 loopback（§4 / §5），前端不读注册表。

## 4. Agent 接入（MCP + loopback）

沿用 pr-monitor 模式：`scripts/browser-mcp.mjs`（stdio JSON-RPC，工具名 `browser_*`）
+ `src-tauri/src/side_browser_mcp.rs`（`include_str!` 写脚本 + ACP entry）
+ `extensions.rs::build_session_mcp_servers_with_opts` 追加 entry
+ `session_api.rs` token 门控路由（`x-grok-token`）。

| 路由 | 方法 | 说明 |
|---|---|---|
| `/v1/browser/tabs` | GET | `{ tabs: [{ label, url, title, active }] }` |
| `/v1/browser/open` | POST | `{ url, tab?, new_tab? }` → 打开/导航，返回 `{ label, url }` |
| `/v1/browser/navigate` | POST | `{ tab?, url?, action?: "reload" \| "hard_reload" \| "back" \| "forward" }` |
| `/v1/browser/call` | POST | `{ tab?, method, params? }` → 运行时 RPC 透传 |
| `/v1/browser/screenshot` | POST | `{ tab?, ref?, selector?, max_size? }` |
| `/v1/browser/cookies/clear` | POST | `{ tab? }` |
| `/v1/browser/devtools/registry` | POST | `{ action, tab?, id?, manifest? }` — 框架 DevTools 注册表（§5） |

- `tab` 缺省 = 宿主记录的当前标签；无标签时返回 400 + 可读错误（不猜）。
- 浏览器是**应用级共享面**：工具按 label 定位标签，不做会话隔离。
- Agent 打开标签：宿主发 `side-browser://agent-open` `{ requestId, url, newTab }`，
  前端（`useSideWorkbenchChrome`）打开标签，宿主轮询新出现的子 WebView（≤ 8s）。
- Agent 显式 `apply` 时：宿主发 `side-browser://rebuild` `{ label }`，前端（`EmbeddedBrowser`）
  关掉并按正常 boot 流程重建该标签页的子 WebView，宿主轮询新建计数（≤ 8s）。

MCP 工具：`browser_tabs` `browser_open` `browser_navigate` `browser_snapshot`
`browser_act` `browser_eval` `browser_inspect` `browser_console` `browser_network`
`browser_screenshot` `browser_devtools`（页面内面板）`browser_devtools_register`（框架 DevTools 注册表）
（截图以 MCP image content 返回）。

**工具描述是运行时 Agent 的唯一说明书**：spec 面向本仓库的编程 Agent，运行时 Agent 看不到它，
所以 `browser_devtools_register` 的 description 必须自带 manifest 字段、生命周期与安全边界；
spec 里不写框架配方。

## 5. 框架 DevTools 注册（Agent 驱动）

Grok App **不预置任何框架 DevTools 环境**：没有端点表、没有探测、面板里也没有「已注册 DevTools」区。
框架 DevTools 只有一条入口：Agent 的 `browser_devtools_register` → 宿主 loopback
`POST /v1/browser/devtools/registry` → 进程内注册表（`src-tauri/src/side_browser_devtools.rs`）。

### Manifest

| 字段 | 必填 | 语义 |
|---|---|---|
| `id` | 是 | 稳定 slug（`[a-z0-9][a-z0-9_-]*`，≤ 64）；同 id 重新注册即替换 |
| `name` | 否 | 展示名（默认 = `id`，≤ 80 字符） |
| `origins` | 是 | 精确源列表（`scheme://host[:port]`，1–8 条）；**不接受通配符**，注册时归一化（路径 / 查询丢弃） |
| `documentStart` | 否 | 文档开始时执行的步骤（≤ 8 条，按顺序）：`{kind:"script", url}` 由宿主抓取后内联，`{kind:"code", source}` 原样内联 |
| `ui` | 否 | 在页面里展示 DevTools 界面的方式：`{kind:"iframe"\|"script", url, width?, height?}`；框架自带界面时省略 |

`documentStart` 与 `ui` 至少要有一个，否则注册被拒（拒绝空注册）。

三类**静默无效**（工具 description 里逐条写明——运行时 Agent 只有那一份说明书）：

- **模块构建**：`documentStart` 内联源码与 `ui.kind:"script"` 都是经典脚本；`import` / `export` / 顶层 `await`
  会让这条注册的初始化脚本解析失败、整条不生效（每条注册独立成段，所以不连带页面内运行时）。
- **需要显式初始化的库**（eruda 之类）：`ui.kind:"script"` 只插 `<script src>`，宿主不替 Agent 调 `init()`；
  初始化调用要写进 `documentStart` 的 `kind:"code"`。
- **页面侧只认自己登记过的 iframe**（Vue DevTools 认 `window["iframe:server-context"]`）：`ui.iframe` 单独用会
  挂上一个页面侧忽略的 iframe（面板空白、连不上），页面侧桥接同样要写进 `documentStart`。

### 生命周期

- **注册表只在进程内存里，不落盘**：App 重启即清空。
- `documentStart` 随子 WebView 创建写进初始化脚本，因此：
  - 只对**声明的源**生效——每段注册代码自带守卫（覆盖它声明的全部源；初始化脚本对该 WebView 的
    **每个**文档都执行，不加守卫就会注入用户后来打开的别的站点）；
  - 只有「创建时 URL 的源」命中声明的注册才会被内联（控制初始化脚本体积）；在别的源上创建的标签页
    要 `apply` 之后才会带上；
  - **注册本身从不碰已打开的标签页**：返回 `pendingTabs`（当前文档落在这些源上的标签页），
    Agent 显式 `apply` 才重建该标签页的子 WebView（同 URL 重载）。
  - **每条注册各自一段初始化脚本**（运行时、下载 polyfill、各条注册分开注入）：一条注册源码解析失败
    只影响它自己，不会连带把页面内运行时（snapshot / eval / 面板）一起带走。注册代码里拼进 JS 字符串
    的内容一律走 JSON 编码——引号嵌套会让整段脚本解析失败。
- `ui` 由运行时 `devtools {action:"mount"\|"unmount"}` 插进当前文档。
- 宿主抓 `documentStart` 脚本（3s 超时、2MB 上限、失败即注册失败）：页面内插入外链脚本会与
  框架自身的 bundle 竞态，而多数框架只在启动时读一次 DevTools 钩子，迟到安装无效。

### 动作

| action | 参数 | 返回 |
|---|---|---|
| `register` | `manifest` | `{ registration, pendingTabs }` |
| `unregister` | `id` | `{ id, removed, pendingTabs }` |
| `list` | — | `{ registrations }` |
| `apply` | `tab?` | `{ label, url, rebuilt }` — 重建该标签页子 WebView |
| `open` / `close` | `id`, `tab?` | `{ label, id, result }` — 挂载 / 卸载注册表里的 `ui` |

### 安全边界

- **只拦 Agent 的权限**：目标源含非 loopback（`localhost` / `127.0.0.1` / `::1` / `*.localhost` 之外）时，
  这个工具调用必须走用户的权限提示——`permission` 层的 `requires_user_approval`
  （会话 allow 缓存与 YOLO 都不自动放行；读不到作用域时同样问）。除此之外没有任何拦截。
  门槛依赖 Agent 把 MCP 工具调用交给权限系统（`session/request_permission`）；宿主不再加第二道拦截。
- **绝不拦截用户**：注册只往它声明的源的文档里加代码，从不阻断、改写或过滤导航、请求、下载与输入，
  用户主动访问任何 URL 都不受影响。宿主挂载的 `ui` 元素属于宿主自己的请求，因此永远不会被
  原生下载门槛当成用户下载（§1 第 4 条）；门槛只取消「没有用户意图」的原生下载，与注册表无关。
- 框架 DevTools 若取代浏览器 DevTools（接管 `console`、自绘面板等），宿主不拦截——那是框架侧行为。

### 框架检测（只读）

`FrameworkInfo = { name, version?, devServer: boolean, devServerKind?, evidence: string[] }`，
`name ∈ react | vue | react-native | expo | taro | uni-app | flutter | angular | svelte | unknown`。
证据：React（`__REACT_DEVTOOLS_GLOBAL_HOOK__` / DOM 上的 `__reactFiber$*`）、
Vue（`__VUE__` / `__VUE_DEVTOOLS_GLOBAL_HOOK__` / `__vueParentComponent`）、
RN/Expo（`ReactNativeWebView` / `nativeModuleProxy` / `__fbBatchedBridge`）、
Taro（`window.Taro` / `__taroAppConfig`）、uni-app（`window.uni` / `__uniConfig`）、
Flutter（`flt-glass-pane` / `flutter-view`）、Vite（`/@vite/client`）、
webpack-dev-server（`__webpack_dev_server__` / `sockjs-node`）。
检测只产出信息（`info` / `detect`），不触发任何注入，面板也不展示它。

## 6. 用户侧行为

- **地址栏**：普通 `<input>`，点击即全选（`select()`），可 `⌘/Ctrl+C` 复制；
  CSS 必须显式 `user-select: text`（shell 默认 `user-select: none`）。
  空态显示 placeholder（`side.browser.urlPlaceholder`，16 个 locale lockstep），
  颜色走 `.rp-tree-search input::placeholder` 的 `--text-tertiary`。
  回车提交；URL 未变时等价于强制刷新。
- **工具栏**：强制刷新 / 选择元素 / 清除 Cookie / DevTools 面板 / 外开。
- **选择元素**：overlay 高亮 + 点击选中；选中后弹出选择面板（组件名、CSS 路径、
  尺寸、文本），可选「添加到输入框」。面板**没有**框架检测 / 端点探测 / Connect：
  框架 DevTools 由 Agent 注册（§5），用户侧不出现任何预置 DevTools 入口。
- **Design Mode（0.2.21 / #636）已移除**：元素拾取只把选中元素加入输入框（tiptap 档为 chip，内置档为纯文本），不再提供快照与样式备注。
- **DevTools 面板**是传统浏览器面板（console / network / elements），与框架 DevTools 并存不冲突；
  框架 DevTools 取代它时宿主不拦截。
- **Chip**：命名 = 组件名。解析规则——React 取选中节点 fiber 向上第一个
  函数/类组件的 `displayName || name`；Vue 取 `__vueParentComponent` 链上第一个
  `type.name || type.__name`；都没有则用小写标签名（`<div><img/></div>` → `div`，
  `<ReactComponent><img/></ReactComponent>` → `ReactComponent`）。
- **Chip 落地（Markdown/TipTap 编辑器侧）**：新增引用类型 `el`，存储态
  `[[el:<escapeRefValue(JSON.stringify(descriptor))>]]`；编辑器内是行内原子 chip，
  样式复用 `file-path-card file-path-card--editor`（+ `file-path-card--el` 修饰类）；
  发送给 Agent 时由 `refAgentText("el", …)` 展开成结构化元素描述。
  内置（legacy）编辑器不承载 chip：改为把同一段描述以纯文本追加进草稿，并在面板提示。
- **清除 Cookie / DevTools** 的结果用既有状态行（`sw-terminal__notice`）
  或 `embedded-browser__download-status` 同款样式反馈，不新增皮肤。
- **强制刷新不弹提示**：刷新本身在页面上足够明显，只有失败才走状态行。
- **DevTools 面板状态以页面为准**（面板自带 ×、Agent 也能开关、导航会销毁它）：
  工具栏点击前先 `devtools status` 再发相反动作（任何时候点一次都生效），
  标签可见且页面已加载时每秒把页面状态镜像回按钮（`useBrowserDevtoolsPanel`）。

## 7. i18n

新 key 全部落 `src/i18n/messages/<locale>/workspace.ts` 的 `side.browser.*`，
英文为权威，16 个 locale 必须 lockstep（`src/i18n/messages.test.ts` 会校验）。

## 8. 测试

- 运行时：`src/lib/sideBrowserRuntime.test.ts`（jsdom，加载 `scripts/side-browser-runtime.js`
  原文后 eval；覆盖 snapshot / act / console / network / picker / 组件名解析 /
  注册 UI 的 mount / unmount 与非法参数）。
- 下载 polyfill：`src/lib/sideBrowserDownloadPolyfill.test.ts`（jsdom，覆盖接管门槛：
  无手势不接管、手势过期不接管、OAuth iframe 放行、运行时元素豁免、picker 期间不接管；以及原生下载门槛的
  意图 / 手势上报：无手势不上报、运行时元素不上报、picker 期间不上报、脚本事件不算手势，
  且门槛信号不发 `sbdl://` 协议请求、不再 hook `window.open`）。
- 注册表：`side_browser_devtools.rs` 单测（源归一化、通配符拒绝、loopback 判定、
  初始化脚本的 origin 守卫与 `</script` 转义、审批门槛 fail-closed、注册表隔离、`ui_urls`）。
- 宿主：`side_browser_host.rs` 单测（URL/label 规则、cookie 范围、原生下载分档：
  无意图走浏览器行为、声明命中即消费、过期丢弃、手势窗口、宿主桥与挂载的 DevTools UI URL 取消、
  弹窗目标与弹窗手势继承）；`side_browser_blob.rs` 单测（polyfill 原文契约 + 接管门槛断言 +
  意图 / 手势信号标题 + 门槛信号不走协议 beacon）。
- MCP：`side_browser_mcp.rs` 单测（脚本内工具名与路由契约一致）。
- 前端：地址栏全选、chip token 往返、agent-open 监听、弹窗新开标签并切换、空态不创建 WebView、
  DevTools 面板状态（`src/hooks/useBrowserDevtoolsPanel.test.tsx`）、
  选择面板不含框架 DevTools 控件（`BrowserElementPanel.test.tsx`）。
- 验收：`tests/acceptance/<date>-side-browser/`（真实 app，验完销毁）。

## 9. 引擎：macOS = CEF（Chromium），Windows / Linux = wry

引擎按平台在**编译期**选定（`side_browser_host.rs` 末尾的 `engine` 别名），没有运行时切换，也没有降级路径：

| 平台 | 引擎 | 模块 |
|---|---|---|
| macOS | CEF（Chromium） | `src-tauri/src/side_browser_cef/` + 子进程 crate `src-tauri/cef-helper/` |
| Windows | wry（WebView2） | `src-tauri/src/side_browser_wry.rs` |
| Linux | wry（webkit2gtk） | 同上 |

- macOS 上 `cef` 是普通依赖（没有 cargo feature 开关），`build.rs` 要求 `CEF_PATH` 指向 CEF 分发目录。
- browser process 追加 `--use-mock-keychain`：Chromium OSCrypt 默认会读写 macOS Keychain 的
  `Chromium Safe Storage` 条目来加密 cookie，触发系统授权框；mock keychain 改用固定测试密钥，
  cookie 仍在 profile 里持久化，但完全不访问系统 Keychain。
- 引擎没就绪（framework 解析不到 / `cef::initialize` 失败）时 `side_browser_cef::require_ready()` 返回明确错误，
  宿主命令面原样透出：侧浏览器不可用，应用其余功能照常。
- 下载桥（`side_browser_blob.rs` + `sbdl://` 协议 + polyfill）、意图/手势门槛、暂存目录与保存框、弹窗 Deny、
  WKWebView 的 cookie/截图、以及 Google 登录外部窗口交接都只属于 wry 引擎，macOS 不编译。
- 宿主命令名、事件名与 payload 两个引擎一致，Agent 侧（loopback API / MCP）不感知引擎差异。
- 前端不再直接操作 Tauri `Webview`：几何与显隐走 `side_browser_set_bounds` / `side_browser_set_visible`；
  DevTools 工具栏按平台分两条路（mac = Chromium 原生 DevTools，其他 = §1–§8 的页面内面板）。
  `side_browser_engine` 命令已删除；`side_browser_install_download_hook` 只在非 macOS 存在。

与 wry 引擎的差异都在引擎原生能力上：

| 能力 | wry 引擎（§1–§8） | CEF 引擎（macOS） |
|---|---|---|
| 下载 | `on_download` + 意图 / 手势门槛 + staging + 保存框 + 下载桥 + polyfill | `CefDownloadHandler`：一律落系统下载目录并去重，不弹保存框；仍发 `side-browser://download` |
| 弹窗 | 一律 Deny，前端按 `side-browser://popup-open` 新开标签 | `on_before_popup` 改写 `parent_view` 路由进标签容器并仍然创建（保留 `window.opener`）；只有 http(s) 目标会创建，新标签先隐藏、label 由宿主给（`resource-browser-popup-<id>`），前端建标签时沿用；10 秒没被接管就关掉 |
| 页面关闭自己 | 不适用（弹窗被 Deny） | `DoClose()` 返回 true，宿主摘视图 + `CloseBrowser(true)`，再发 `side-browser://closed` 让前端摘标签 |
| 权限 | 平台默认 | `on_show_permission_prompt` / `on_request_media_access_permission` 一律放行（含 Local Network Access） |
| 证书 | 平台默认 | `--ignore-certificate-errors` + `on_certificate_error` 放行 |
| DevTools | 页面内自绘面板 | 工具栏按钮切换 Chromium 原生 DevTools（`side_browser_devtools_open` / `side_browser_close_devtools`）；面板注册脚本仍在 `on_load_start` 注入，Agent 的 `browser_devtools` 不变 |
| Google 登录 | 外部共享 cookie 窗口交接 | 不交接，Chromium 自己登 |
| 运行时注入 | `initialization_script` | helper 进程在 `on_context_created` 注入同一份 `scripts/side-browser-runtime.js` |
| eval 返回值 | `eval_with_callback` | 进程内 DevTools 协议（`execute_dev_tools_method` + observer）；`userGesture` 只在 Agent 的 `act` 第一次调用上打开 |
| 截图 / 清 cookie | 平台 WebView 原生接口 | DevTools 协议 `Page.captureScreenshot` / `Network.clearBrowserCookies` |

打包与 dev（详见 `docs/BUILD.md`）：

- **打包**：`pnpm build:mac`（以及 `release.yml` 的两个 macOS leg）走同一条 `scripts/build-local.sh`：
  `tauri build --bundles app` → helper crate → `scripts/cef-bundle.sh` 注入 framework 与五个 helper 并由内到外签名
  （Chromium 沙箱需要 JIT entitlements，`codesign --deep` 的 ad-hoc 签名会让沙箱初始化失败）→
  `scripts/macos-package.sh` 公证 + staple + dmg + updater 归档。dmg 与 `.app.tar.gz` 必须在注入之后做，
  脚本会丢弃 `tauri build` 在注入前打的包并重建。
- **dev**：`pnpm dev` 通过 cargo runner（`scripts/cef-dev-run.sh`）把 debug 二进制装进
  `src-tauri/target/cef-dev/Grok Dev.app`，用同一个 `cef-bundle.sh` 注入 framework 与 helper，再从 bundle 内启动——
  CEF 只在真正的 `.app` 里能解析 framework / ICU / helper，裸二进制跑不起来。`GROK_CEF_DEV_SIGN=1` 打开由内到外签名（默认不签）。
- 背景、验证门槛与取舍见 `docs/adr/0008-side-browser-cef.md`。
