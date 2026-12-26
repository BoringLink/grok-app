# ADR 0008 — 侧浏览器改用 CEF（Chromium），应用外壳保持 Tauri + wry

- 状态：已采纳并实施（macOS 单一引擎；旧实现在 macOS 不再编译）
- 日期：2026-12-12
- Spike：`spike/cef-side-browser` 分支的 `spikes/cef-host/`（结论见其中的 `FINDINGS.md`）

## 背景

侧浏览器当前是 Tauri 子 WebView：macOS 上是 WKWebView，Windows 上是 WebView2（Chromium），
Linux 上是 webkit2gtk。引擎本身完整，缺的是**浏览器产品层**：标签页、弹窗策略、下载管理器、
权限提示、DevTools——wry/Tauri 都不提供。

于是我们自己在 WKWebView 之上补了这些能力，代价是三层各自猜测「这是不是下载」：

1. 页面 polyfill 用启发式猜「像不像下载」；
2. 宿主 `on_download` 用手势窗口和声明表推断意图；
3. 宿主下载桥用 reqwest 自己跟 302、按跳取 cookie 重取响应。

任何一层猜错就偏离浏览器行为，真实后果已经出现：

- bing 静默登录 iframe 被交给下载桥，宿主一路跟到 `login.live.com` 的授权页 HTML 并当文件弹保存框；
- `on_new_window` 返回 `Allow` 时 wry 自建普通 `WKWebView` 并放进与宿主窗口等大的 `NSWindow`，
  页面盖满应用，随后主线程 panic 退出；
- WKWebView 里 `navigator.userActivation` 在页面刚加载时恒为 `true`，手势门槛形同虚设。

现有 workaround 代码约 3,000 行（下载桥 1,354 行、polyfill 542 行、自绘 DevTools 749 行，
加上意图/手势门槛、暂存目录、保存框、弹窗 Deny + `side-browser://popup-open`）。
这些能力在 Chromium 里都是引擎原生行为。

## 决策

**侧浏览器在 macOS 改用 CEF（Chromium）；应用外壳保持 Tauri 2.11.5 + wry/WKWebView。**

- **唯一引擎**：macOS 上 CEF 是侧浏览器的唯一实现——没有 cargo feature、没有运行时开关、没有降级路径。
  引擎没就绪（framework 解析不到 / `cef::initialize` 失败）时侧浏览器直接不可用并给出明确原因，
  应用其余功能照常。Windows / Linux 各自只有 wry 引擎，引擎按平台在编译期选定。
- **范围**：只换侧浏览器的引擎，不动应用外壳。Tauri 官方的 CEF 支持（`tauri-runtime-cef`）
  是**应用级**运行时（`tauri::Builder::runtime(tauri_runtime_cef::Cef)`），没有「只给某个子 WebView
  换引擎」的入口；把整个产品迁到 Tauri v3 alpha 的回归面不可接受。
- **平台**：macOS 先上 CEF；Windows 继续用 WebView2（本身就是 Chromium）；Linux 暂不动。
- **权限**：调试用浏览器直接授予全部权限——`on_show_permission_prompt` 与
  `on_request_media_access_permission` 一律放行；**保留 Chromium 渲染进程沙箱**。
- **共享存储**：所有标签共用同一个 request context（创建浏览器时传 `None` 即全局 context），
  cookie 与存储天然共享。
- **下载**：只用 `CefDownloadHandler`；macOS 上调用 `callback.cont(None, 1)` 弹系统「存储为」对话框
  （`NSSavePanel` 由系统独立的 `openAndSavePanelService` 运行并落盘），避免后台写入 `~/Downloads`
  触发 TCC Downloads 文件夹权限弹窗。`on_download_updated` 完成后对落盘文件
  `grant_path`，方便在应用内预览。原 spike 的「落系统下载目录不弹框」在 macOS TCC 下会触发
  Downloads 授权提示，已改回原生保存框；Windows / Linux 的 wry 下载策略保持不变。
- **弹窗**：`on_before_popup` 里把 `CefWindowInfo.parent_view` 改写成标签容器并仍然返回「创建」，CEF 保留自己的创建路径（`window.opener` 因此保留），只是把浏览器托管成同窗口的子视图；保留 Chromium 默认的弹窗拦截策略（无手势弹窗在 `on_before_popup` 之前就被拦掉）。
- **弹窗关闭**：`DoClose()` 必须返回 true。默认的 false 会让 CEF 向浏览器的顶层父窗口发 `performClose:`，也就是宿主窗口，页面一次 `window.close()` 就会退出整个应用。返回 true 之后由宿主完成关闭：把标签视图从容器摘掉，再调用一次 `CloseBrowser(true)`，并按 browser id 去重（只调 `CloseBrowser` 会无限重入 `DoClose`）。
- **DevTools**：用 Chromium 原生 DevTools（`CefBrowserHost::show_dev_tools`），删除自绘面板。
- **保留**：页面内运行时（Agent 的 snapshot / act / eval / 元素拾取）、MCP 工具族、标签壳与地址栏。
- **Design Mode（0.2.21 / #636）已移除**：元素拾取只把选中元素加入输入框（tiptap 档为 chip，内置档为纯文本），不再提供快照与样式备注。

### 共存机制（spike 已验证）

1. **tao 的 `TaoApp` 必须实现 CEF 事件协议**：在主线程、事件循环创建之后、`cef::initialize` 之前，
   给 `TaoApp` 运行时补 `isHandlingSendEvent` / `setHandlingSendEvent:`、包一层它现有的
   `sendEvent:` 以维护标志位，并声明 `CrAppProtocol` / `CrAppControlProtocol`。
   `CefAppProtocol` 在 patch 时尚未注册到 runtime，需在 `cef::initialize` 之后补声明。
2. **CEF 不自跑消息循环**：`Settings.external_message_pump = 1` + 外部消息泵
   （`NSTimer` 挂 common 与 event-tracking 模式，驱动 `cef::do_message_loop_work()`；
   实现移植自 `tauri-runtime-cef`，Apache-2.0/MIT）。
3. **子进程分流在 Tauri 之前**：主进程 `main()` 先 `cef::execute_process`；另出 helper 二进制
   （沙箱初始化 + `LibraryLoader` + `api_hash` + `execute_process`），打包成 `Helper*.app`。
4. **必须从 `.app` 内运行**：`LibraryLoader` 按 bundle 相对路径解析 framework。
5. **几何**：浏览器视图由 `CefBrowserHost::window_handle()` 取得，用 `setFrame` 定位；
   父视图非 flipped 时翻转 Y。

## 影响

- **新增**：CEF 宿主模块（初始化、消息泵、client handlers、几何同步）、打包与签名脚本、
  CI 依赖（`cmake` + `ninja`、CEF 分发缓存：约 1 GB 下载，macOS arm64 minimal 解压 358 MB）。
- **签名**：Chromium 沙箱要求带 JIT entitlements（`allow-jit`、`allow-unsigned-executable-memory`、
  `disable-library-validation`）的正规签名，且由内到外签（helpers → framework → app）。
  `codesign --deep` 的 ad-hoc 签名会让沙箱初始化失败（GPU 进程不可用 → 应用退出），
  带 entitlements 由内到外签名后正常。
- **删除（已执行）**：macOS 不再编译下载桥 `side_browser_blob.rs`、`sbdl://` 协议、polyfill、
  意图/手势门槛、暂存目录与保存框、弹窗 Deny、WKWebView 的 cookie/截图与自绘 DevTools 工具栏。
  这些能力在 Windows / Linux 仍然需要，整套 wry 实现搬进 `side_browser_wry.rs`（按 `not(target_os = "macos")` 编译）。
- **dev**：`pnpm dev` 必须跑同一套引擎。CEF 只在真正的 `.app` 里能解析 framework / ICU / helper
  （裸二进制会报 `icudtl.dat not found in bundle`，helper 进程还会被自己的沙箱挡住 framework），
  所以 dev 用 cargo runner（`scripts/cef-dev-run.sh`）把 debug 二进制装进
  `src-tauri/target/cef-dev/Grok Dev.app` 并用同一个 `cef-bundle.sh` 注入 framework 与 helper。
- **体积与内存**：应用包增加约 350 MB；同一进程内两个引擎共存，内存开销上升。
- **运行参数**：侧栏常年被遮挡，需要 `--disable-backgrounding-occluded-windows`、
  `--disable-renderer-backgrounding`、`--disable-background-timer-throttling`。
  即便带上这些开关，宿主窗口被完全盖住时导航也不会提交（spike 的首屏加载是激活窗口之后才提交的）；
  同一窗口里隐藏的标签视图照常提交，所以侧栏折叠没问题，整窗被遮挡才是问题。
- **弹窗标签的 URL**：`OnAfterCreated` 早于弹窗首次提交，主 frame URL 还是空的（spike 事件里是 `"url":""`）。
  用 `OnBeforePopup` 拿到的 `target_url`，或让标签壳从 `OnAddressChange` / `OnTitleChange` 更新。
- **证书**：调试浏览器建议直接开 `CefSettings.ignore_certificate_errors`；只实现 `OnCertificateError` 时
  导航能放行，但子资源 fetch 要等该主机已有例外（spike 首轮 fetch 失败、导航放行之后才返回 200）。
- **标签壳能力**：`core:event`（或 `core:default`）必须进 capability，否则宿主事件到不了标签壳，
  弹窗标签会被创建却没人接管（spike 补上 capability 后才出现 `tabs=1,2,3(popup)`）。
- **Local Network Access**：Chromium 会门控非本地来源到 loopback/内网的请求，而侧浏览器正是用来调
  `localhost` 的。权限 handler 放行 `LOOPBACK_NETWORK`（`1 << 27`）/ `LOCAL_NETWORK`（`1 << 26`）
  即可，不需要 feature flag（两者都已验证）。
- **地理位置**：CEF 侧放行之后，macOS 还需要 bundle 的 `NSLocationUsageDescription` 与 TCC 授权；
  本轮因为缺 macOS 开发者计划授权跳过端到端验证，留到产品包上验证。
- **升级节奏**：CEF 跟随 Chromium（约每 4 周一个版本），每次升级都要重跑签名与回归。

## 验证门槛

删除旧实现之前必须完成：

| 项 | 状态 |
|---|---|
| CEF 在 tao/wry 主循环里初始化，辅助进程与消息泵正常 | 已验证 |
| 窗口化子 `NSView` 嵌入与几何同步 | 已验证 |
| 原生下载落系统下载目录、不弹保存框 | 已验证 |
| OAuth 式静默 iframe 渲染为页面、零下载 | 已验证 |
| 权限全部放行（通知 / 摄像头 / loopback / 内网段） | 已验证 |
| 地理位置端到端（macOS TCC） | 放弃验证：缺 macOS 开发者计划授权 |
| HTTP 导航全链路（含锁定后的复测） | 已验证 |
| 弹窗：`on_before_popup` 在真实手势下触发 | 已验证 |
| 弹窗：在标签壳新开标签（保留 `window.opener`） | 已验证 |
| 弹窗关闭（页面 `window.close()`）不关闭宿主窗口 | 已验证 |
| 无手势弹窗按 Chromium 默认拦截 | 已验证 |
| 两个浏览器共享 cookie 与存储 | 已验证 |
| 原生 DevTools 可用 | 已验证 |
| 正规签名下 Chromium 沙箱可用 | 已验证 |
| Local Network Access 放行（loopback + 内网段） | 已验证 |
| 自签名证书放行 | 已验证（导航；子资源 fetch 需该主机已有例外） |

解锁复测（屏幕解锁、bundle 用 JIT entitlements 由内到外签名）已跑完上表全部「已验证」项；第三轮补齐了弹窗标签、弹窗关闭、无手势弹窗、内网段 LNA 与证书：

- **弹窗成为标签**：`on_before_popup` 把 `window_info.parent_view` 改写成标签容器后 `on_after_created id=3 popup=true`，
  弹窗视图的 `superview` 就是容器、`same_window=true`，页面自报 `opener=true openerHref=http://127.0.0.1:8765/popup.html`，
  标签壳日志 `tabs=1,2,3(popup) active=3`；`target="_blank"` 链接走同一条路径，`opener=false` 是 Chromium 的隐式 noopener。
- **弹窗关闭**：页面 `window.close()` → `do_close id=3` → 宿主摘掉标签视图 → `on_before_close id=3`，
  标签壳日志 `tabs=1,2 active=2`，应用继续运行。不改 `DoClose()` 时同一操作会退出整个应用。
- **无手势弹窗**：`window.open()` 返回 `null`，`on_before_popup` 根本没被调用，没有浏览器被创建。
- **Local Network Access**：`https://example.com` 触发 `LOCAL_NETWORK`（`0x4000000`）与 `LOOPBACK_NETWORK`（`0x8000000`）
  两个 prompt，放行后 `fetch('https://10.18.117.233:8766/cookie.html')` 与 loopback 同地址都返回 `status=200`。
- **证书**：`certificate error ERR_CERT_AUTHORITY_INVALID … (accepted)`，导航 `load_end status=200`。
- **签名**：`codesign --deep` 的 ad-hoc 签名会让沙箱初始化失败（GPU 进程不可用 → 应用退出），
  由内到外带 entitlements 签名后正常。

## 分阶段执行（已完成）

1. **宿主接入**：CEF 宿主模块（初始化、消息泵、client handlers、几何同步）+ 打包/签名脚本 +
   CI 依赖（`cmake`、`ninja`、CEF 分发缓存）。macOS 侧浏览器走 CEF，标签壳、地址栏、页面内运行时不变。
2. **行为切换**：下载、弹窗、权限、DevTools 改用 CEF 原生能力；Agent 的 MCP 工具族保持不变。
3. **删除旧实现**：macOS 不再编译下载桥、polyfill、意图/手势门槛、暂存目录与保存框、弹窗 hack、
   WKWebView 的 cookie/截图；wry 实现整体搬进 `side_browser_wry.rs` 供 Windows / Linux 使用。
4. **回归与文档**：更新 `docs/llm-wiki/side-browser.md`、`docs/BUILD.md` 与本 ADR；Windows（WebView2）与
   Linux（webkit2gtk）路径回归。

阶段 3 的准入条件是「验证门槛」表里除地理位置外的全部项。地理位置端到端依赖 macOS 的 bundle 描述与 TCC
授权，本轮缺开发者计划授权，**放弃验证**——它与下载桥、弹窗 hack、自绘 DevTools 都无关。

## 实施记录（分支 `feat/side-browser-cef`）

引擎是**唯一**的：macOS 上 `cef` 是普通依赖（没有 cargo feature），宿主命令面按平台在编译期选引擎，
没有 `GROK_SIDE_BROWSER_ENGINE` 之类的开关，也没有回退。引擎没就绪时
`side_browser_cef::require_ready()` 返回明确原因，命令面原样透出给前端。

| 部分 | 位置 | 说明 |
|---|---|---|
| 引擎模块 | `src-tauri/src/side_browser_cef/` | `imp.rs`（标签注册表、handlers、对外 API、`require_ready`）、`app.rs`（tao `TaoApp` 补丁）、`pump.rs`（外部消息泵）、`devtools.rs`（进程内 DevTools 协议） |
| 子进程 | `src-tauri/cef-helper/` | 独立 crate（`grok-app-cef-helper`），渲染进程在 `on_context_created` 注入 `scripts/side-browser-runtime.js` |
| 宿主命令面 | `src-tauri/src/side_browser_host.rs` | 校验、事件、payload、`call_with_eval` / `save_screenshot` / 下载路径助手等引擎无关部分；末尾按平台 `use … as engine`，公开函数一律 `engine::X(...)` |
| wry 引擎 | `src-tauri/src/side_browser_wry.rs` + `side_browser_blob.rs` + `side_browser_google_auth.rs` | 只在非 macOS 编译：下载门槛/暂存/保存框、弹窗 Deny、polyfill 与下载桥、Google 登录外部窗口交接 |
| 前端 | `EmbeddedBrowser.tsx` / `useSideWorkbenchChrome.ts` / `useBrowserDevtoolsPanel.ts` | 几何与显隐改走 `side_browser_set_bounds` / `side_browser_set_visible`；弹窗标签用宿主给的 label；监听 `side-browser://closed`；DevTools 工具栏按平台分两条路（`detectAppPlatform()`，mac = 原生 DevTools） |
| 打包 | `scripts/cef-bundle.sh` + `src-tauri/entitlements.cef.plist` + `docs/BUILD.md` | 往已构建的 `Grok.app` 注入 framework 与五个 helper，由内到外签名；`pnpm build:mac` 始终执行 |
| dev | `scripts/cef-dev-run.sh` + `scripts/dev-isolated.mjs` | cargo runner 把 debug 二进制装进 `target/cef-dev/Grok Dev.app` 再启动，dev 与发布共用 `cef-bundle.sh` |

实施中与 spike 不同的几个决定：

- **取 eval 返回值走进程内 DevTools 协议**：`CefBrowserHost::execute_dev_tools_method` +
  `CefDevToolsMessageObserver`（CEF 头文件明确说明不需要 DevTools 前端或远程调试端口）。
  `CefFrame::execute_java_script` 没有返回值，开远程调试端口又会把页面暴露给本机其它进程。
  同一通道还负责整页截图（`Page.captureScreenshot`）与清 cookie（`Network.clearBrowserCookies`）。
  `userGesture` 只在 Agent 的 `act` 第一次调用上打开（替用户动手），查询类调用（`info` / `snapshot` /
  `eval` / `poll`）不带手势，语义与 wry 引擎「eval 不等于手动动作」一致。
- **证书**：CEF 158 的 `CefSettings` / `CefBrowserSettings` 都没有 `ignore_certificate_errors` 字段，
  改为在 `on_before_command_line_processing` 里追加 `--ignore-certificate-errors` 开关，
  并保留 `on_certificate_error` 直接放行。这是调试用浏览器「全部放行」决定的一部分。
- **Keychain**：CEF 默认让 Chromium OSCrypt 读写 macOS Keychain 的 `Chromium Safe Storage` 条目，
  触发系统授权框（重签名后每次启动都会再弹）。在 browser process 的
  `on_before_command_line_processing` 里追加 `--use-mock-keychain`，改用 Chromium mock keychain；
  cookie 仍在 profile 里持久化，但不再访问系统 Keychain。
- **下载**：一律落系统下载目录并去重，不弹保存框（浏览器自然行为）；仍发 `side-browser://download`
  事件给状态条。
- **弹窗**：只有 http(s) 目标会被创建（空目标 / `about:blank` / `javascript:` / `data:` 一律取消，
  与 wry 引擎丢弃这类弹窗一致）。宿主在 `on_before_popup` 记下目标 URL，浏览器创建后**先隐藏**并登记成
  `resource-browser-popup-<id>`，把 label 一起发给前端；前端建标签时沿用这个 label，宿主的 create 走
  复用路径并把它标记为已接管。10 秒后仍没被接管的弹窗由孤儿清理任务关掉。页面 `window.close()` 走
  `DoClose() → true` + 宿主摘视图 + `CloseBrowser(true)`，关闭后发 `side-browser://closed`。
- **关闭与重建**：`close` 立刻把标签从注册表摘掉再请求关闭，`create` 不会复用正在关闭的浏览器
  （前端重建只等 150ms，关闭回调可能还没到）。
- **DevTools**：macOS 工具栏按钮打开 Chromium 原生 DevTools，`side_browser_devtools_open` /
  `side_browser_close_devtools` 提供状态与关闭（用户自己关窗口后按钮状态会跟着变）；页面内自绘面板的
  注册脚本仍在 `on_load_start` 注入，Agent 的 `browser_devtools` 工具不受影响（其他平台继续用页面内面板）。
- **Google 登录**：CEF 引擎不做外部窗口交接（Chromium 自己能登）。

仍未验证：透明窗口 + Overlay 标题栏下的视图叠放与 IME/焦点、整窗被遮挡时的导航提交；
地理位置端到端已放弃（缺 macOS 开发者计划授权）。

## 备选方案

- **整个应用迁 Tauri v3 alpha + `tauri-runtime-cef`**：工具链负责 CEF 打包与签名，收益是全应用
  单一 Chromium；但运行时是应用级、仍是 alpha（`3.0.0-alpha.7`，2026-11-06），有 20 余个 open
  CEF issue（Linux 键盘/焦点、Windows 子 WebView 退出崩溃、macOS 12.7 构建失败），且外壳依赖
  wry 细节（`macos-private-api` 透明窗 + Overlay 标题栏、`with_webview`、IME 桥、webview recovery）。
- **CEF 离屏渲染（OSR）**：避开原生视图嵌入，但需要自己转发输入、IME、焦点与无障碍。
- **保留 WKWebView 继续打补丁**：维持现有三层猜测结构，意外下载与崩溃的根因仍在。
