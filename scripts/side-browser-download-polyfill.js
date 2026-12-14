(function () {
  var LABEL = __GROK_SBDL_LABEL__;
  if (window.__grokSbdlInstalled) {
    window.__grokSbdlLabel = LABEL;
    return;
  }
  window.__grokSbdlData = {};
  window.__grokSbdlBlobMap = new Map();
  window.__grokSbdlSeq = 1;
  window.__grokSbdlRecent = Object.create(null);

  function dedupe(key) {
    var now = Date.now();
    if (window.__grokSbdlRecent[key] && now - window.__grokSbdlRecent[key] < 2500) return true;
    window.__grokSbdlRecent[key] = now;
    return false;
  }

  // --- 接管门槛 -----------------------------------------------------------
  // 只接管「用户明确要下载」的意图。页面自己 append 的 <a download>、OAuth /
  // 广告 / 埋点 iframe 都不是下载意图，接管它们会凭空弹出保存对话框
  // （bing.com 打开即弹两个保存框就是这么来的）。
  // 1) 本文档内最近必须有过**真实**用户手势：只认 isTrusted 的指针 / 键盘 / 点击事件
  //    （记在 window.__grokSbdlGestureAt，10s 窗口），外加宿主在 Agent `act` / `eval`
  //    前打的时间戳。不能用 navigator.userActivation——WKWebView 里页面刚加载、没有任何
  //    输入时 hasBeenActive / isActive 就已经是 true（2026-12-11 实测），拿它当门槛等于
  //    没有门槛；
  // 2) 元素拾取（picker）期间一律不接管，否则「选中一个下载链接」会弹保存框；
  // 3) 我们自己的页面内运行时（DevTools 端点 iframe / script）带标记，豁免。
  var lastGestureSignalAt = 0;
  // 真实用户手势的窗口：用户点过别的东西之后，页面自己触发的下载不算手动保存。
  var GESTURE_WINDOW = 10000;
  // Agent 动作的时间戳窗口：宿主在 `act`（替用户点击 / 提交）前写 window.__grokSbdlAgentAt。
  // `eval` 不写——任意脚本不等于手动保存。
  var AGENT_GESTURE_WINDOW = 10000;

  // 门槛信号只走 document.title：自定义协议（sbdl://）请求会经过 wry 的
  // url_scheme_handler，webview 被销毁时 wry 0.55.1 在那里访问未初始化 ivar
  // 会直接 abort 整个应用（主线程 panic）。手势 / 意图上报频率高，不能走协议。
  function signalGesture() {
    var now = Date.now();
    if (now - lastGestureSignalAt < 1000) return;
    lastGestureSignalAt = now;
    try {
      var prev = document.title;
      document.title = "__GROK_DL_GESTURE__";
      setTimeout(function () { try { document.title = prev; } catch (e) {} }, 150);
    } catch (e) {}
  }

  function noteGesture(ev) {
    if (!ev || ev.isTrusted === false) return;
    // 记在 window 上而不是闭包里：polyfill 会被重复注入，状态要跟着文档走。
    window.__grokSbdlGestureAt = Date.now();
    // 宿主原生下载门槛靠手势窗口放行「按钮里 location.href = …」这类取不到 URL 的跳转；
    // 元素拾取期间不上报（选中一个链接不等于要下载）。
    if (window.__GROK_BROWSER_PICKER_ACTIVE__ === true) return;
    signalGesture();
  }

  // click 也要监听：辅助功能（AX）触发的按下只产生 click，没有 pointerdown / mousedown。
  ["pointerdown", "mousedown", "keydown", "touchend", "click"].forEach(function (type) {
    try {
      window.addEventListener(type, noteGesture, true);
    } catch (e) {}
  });

  function hasUserActivation() {
    var gestureAt = window.__grokSbdlGestureAt;
    if (typeof gestureAt === "number" && Date.now() - gestureAt < GESTURE_WINDOW) {
      return true;
    }
    var agentAt = window.__grokSbdlAgentAt;
    return typeof agentAt === "number" && Date.now() - agentAt < AGENT_GESTURE_WINDOW;
  }

  function isRuntimeElement(node) {
    try {
      return !!(node && node.getAttribute && node.getAttribute("data-grok-browser") === "1");
    } catch (e) {
      return false;
    }
  }

  function interceptionAllowed(node) {
    if (isRuntimeElement(node)) return false;
    if (window.__GROK_BROWSER_PICKER_ACTIVE__ === true) return false;
    return hasUserActivation();
  }

  try {
    var origCreate = URL.createObjectURL.bind(URL);
    var origRevoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = function (obj) {
      var url = origCreate(obj);
      try {
        if (obj && typeof Blob !== "undefined" && obj instanceof Blob) {
          window.__grokSbdlBlobMap.set(url, obj);
        }
      } catch (e) {}
      return url;
    };
    URL.revokeObjectURL = function (url) {
      // Keep map entry until after click handlers; delete async.
      var u = url;
      setTimeout(function () {
        try { window.__grokSbdlBlobMap.delete(u); } catch (e) {}
      }, 3000);
      return origRevoke(url);
    };
  } catch (e) {}

  function guessName(name, blob, href) {
    var n = (name && String(name).trim()) || "";
    if (n) return n;
    if (blob && blob.type) {
      var t = String(blob.type);
      if (t.indexOf("mp4") >= 0) return "download.mp4";
      if (t.indexOf("webm") >= 0) return "download.webm";
      if (t.indexOf("png") >= 0) return "download.png";
      if (t.indexOf("jpeg") >= 0 || t.indexOf("jpg") >= 0) return "download.jpg";
      if (t.indexOf("pdf") >= 0) return "download.pdf";
      if (t.indexOf("zip") >= 0) return "download.zip";
    }
    if (href) {
      try {
        var path = String(href).split("?")[0].split("#")[0];
        var base = path.split("/").pop() || "";
        if (base && base.indexOf(".") > 0) return decodeURIComponent(base);
      } catch (e) {}
    }
    return "download.bin";
  }

  function pingScheme(pathAndQuery) {
    var roots = ["sbdl://localhost", "http://sbdl.localhost"];
    for (var i = 0; i < roots.length; i++) {
      try {
        var img = new Image();
        img.src = roots[i] + pathAndQuery + "&_t=" + Date.now() + "&i=" + i;
      } catch (e) {}
    }
  }

  function signalUrlDownload(name, url, source) {
    var safeName = String(name || "download.bin").replace(/\|/g, "_");
    // 来源跟着信号一起报给宿主：响应其实是页面时，宿主只对锚点点击退回成普通导航。
    var safeSource = source === "anchor" || source === "iframe" ? source : "";
    if (dedupe("url:" + url)) return;
    try {
      var prev = document.title;
      document.title =
        "__GROK_DL_URL__|" + safeName + "|" + url + (safeSource ? "|" + safeSource : "");
      setTimeout(function () { try { document.title = prev; } catch (e) {} }, 150);
    } catch (e) {}
    pingScheme(
      "/url?label=" + encodeURIComponent(LABEL) +
      "&name=" + encodeURIComponent(safeName) +
      "&u=" + encodeURIComponent(url) +
      (safeSource ? "&src=" + safeSource : "")
    );
  }

  // --- 原生下载门槛上报 ---------------------------------------------------
  // 宿主 on_download 只放行「用户明确要下载」的导航。页面在真实手势下把即将发生的
  // 导航目标报给宿主；按钮里 location.href = … 这类取不到 URL 的跳转由手势窗口兜底。
  // 只走 document.title，不发 sbdl:// 协议请求（原因见 signalGesture）。
  function absoluteUrl(raw) {
    try {
      return new URL(String(raw), window.location.href).href;
    } catch (e) {
      return "";
    }
  }

  function signalIntent(url) {
    if (dedupe("intent:" + url)) return;
    var safe = String(url).replace(/\|/g, "%7C");
    // 标题通道有长度上限：超长 URL 声明不了，只能靠手势窗口兜底。
    if (safe.length > 2000) return;
    try {
      var prev = document.title;
      document.title = "__GROK_DL_INTENT__|" + safe;
      setTimeout(function () { try { document.title = prev; } catch (e) {} }, 150);
    } catch (e) {}
  }

  function announceIntent(raw, node) {
    if (!raw || typeof raw !== "string") return;
    var url = absoluteUrl(raw);
    if (!/^https?:/i.test(url)) return;
    // 宿主自己挂的 DevTools 元素、元素拾取期间、没有用户手势的页面脚本都不算意图。
    if (isRuntimeElement(node)) return;
    if (window.__GROK_BROWSER_PICKER_ACTIVE__ === true) return;
    if (!hasUserActivation()) return;
    signalIntent(url);
  }

  function signalBlobReady(id, b64Len, name) {
    var safeName = String(name || "download.bin").replace(/\|/g, "_");
    try {
      var prev = document.title;
      document.title = "__GROK_SBDL__|" + id + "|" + b64Len + "|" + safeName;
      setTimeout(function () { try { document.title = prev; } catch (e) {} }, 150);
    } catch (e) {}
    pingScheme(
      "/ready?label=" + encodeURIComponent(LABEL) +
      "&id=" + encodeURIComponent(id) +
      "&len=" + encodeURIComponent(String(b64Len)) +
      "&name=" + encodeURIComponent(safeName)
    );
  }

  function deliverBlob(blob, filename) {
    if (!blob) return;
    var name = filename || "download.bin";
    var dkey = "blob:" + name + ":" + (blob.size || 0);
    if (dedupe(dkey)) return;
    var id = String(window.__grokSbdlSeq++);
    window.__grokSbdlLast = { id: id, name: name, size: blob.size, at: Date.now(), phase: "reading" };
    try {
      var reader = new FileReader();
      reader.onloadend = function () {
        try {
          var result = reader.result;
          if (typeof result !== "string") {
            window.__grokSbdlLast.phase = "fail";
            return;
          }
          var comma = result.indexOf(",");
          var b64 = comma >= 0 ? result.slice(comma + 1) : result;
          window.__grokSbdlData[id] = b64;
          window.__grokSbdlLast.phase = "signaled";
          window.__grokSbdlLast.b64Len = b64.length;
          signalBlobReady(id, b64.length, name);
        } catch (e) {
          try { console.warn("[grok-sbdl] reader", e); } catch (e2) {}
        }
      };
      reader.onerror = function () {
        try { window.__grokSbdlLast.phase = "fail"; } catch (e) {}
      };
      reader.readAsDataURL(blob);
    } catch (e) {
      try { console.warn("[grok-sbdl] deliver", e); } catch (e2) {}
    }
  }

  function dataUrlToBlob(href) {
    var comma = href.indexOf(",");
    if (comma < 0) return null;
    var meta = href.slice(0, comma);
    var data = href.slice(comma + 1);
    var isB64 = /;base64/i.test(meta);
    var mimeMatch = /^data:([^;,]+)/i.exec(meta);
    var mime = (mimeMatch && mimeMatch[1]) || "application/octet-stream";
    if (isB64) {
      var raw = atob(data);
      var arr = new Uint8Array(raw.length);
      for (var i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
      return new Blob([arr], { type: mime });
    }
    try {
      return new Blob([decodeURIComponent(data)], { type: mime });
    } catch (e) {
      return new Blob([data], { type: mime });
    }
  }

  // HTTP(S): do NOT follow redirects in-page (S3 signed URLs fail CORS with Origin null
  // in WKWebView). Prefer redirect:manual → pass Location to Rust, else Rust + cookies.
  // 页面（HTML / XML）不是文件：登录页、授权页、错误页都属于这一类。
  function isDocumentMime(mime) {
    var m = String(mime || "").split(";")[0].trim().toLowerCase();
    return (
      m === "text/html" ||
      m === "application/xhtml+xml" ||
      m === "text/xml" ||
      m === "application/xml"
    );
  }

  function fetchThenDeliver(href, name, source) {
    if (dedupe("fetch:" + href + ":" + name)) return;
    window.__grokSbdlLast = { name: name, href: href, phase: "fetch", at: Date.now() };
    var done = false;
    function toRust(u) {
      if (done) return;
      done = true;
      signalUrlDownload(name, u || href, source);
    }
    try {
      fetch(href, {
        credentials: "include",
        mode: "cors",
        redirect: "manual",
        cache: "no-store"
      })
        .then(function (r) {
          // Same-origin API often 302 → S3. Location is the signed URL (no CORS on Rust).
          if (r.status >= 300 && r.status < 400) {
            var loc = r.headers.get("Location") || r.headers.get("location");
            if (loc) {
              try { loc = new URL(loc, href).href; } catch (e) {}
              window.__grokSbdlLast.phase = "redirect";
              window.__grokSbdlLast.location = loc;
              toRust(loc);
              return;
            }
          }
          // opaqueredirect / status 0
          if (r.type === "opaqueredirect" || r.status === 0) {
            toRust(href);
            return;
          }
          if (r.ok) {
            var disposition = "";
            try { disposition = (r.headers.get("content-disposition") || "").toLowerCase(); } catch (e) {}
            return r.blob().then(function (b) {
              done = true;
              // 响应其实是页面（登录 / 授权页）时不算下载：blob 路径在页面里就落地了，
              // 宿主守卫看不到响应头，只能在这里拦。锚点来源退回成普通导航。
              if (disposition.indexOf("attachment") < 0 && isDocumentMime(b && b.type)) {
                if (source === "anchor") {
                  try { window.location.assign(href); } catch (e) {}
                }
                return;
              }
              deliverBlob(b, name);
            });
          }
          toRust(href);
        })
        .catch(function (err) {
          try { console.warn("[grok-sbdl] page fetch", err); } catch (e) {}
          toRust(href);
        });
    } catch (e) {
      toRust(href);
    }
  }

  function handleHref(href, filename, force, source) {
    if (!href || typeof href !== "string") return false;
    var name = guessName(filename, null, href);

    if (href.indexOf("blob:") === 0) {
      var blob = window.__grokSbdlBlobMap.get(href);
      name = guessName(filename, blob, href);
      if (blob) {
        deliverBlob(blob, name);
        return true;
      }
      try {
        fetch(href)
          .then(function (r) { return r.blob(); })
          .then(function (b) { deliverBlob(b, name); })
          .catch(function (err) {
            try { console.warn("[grok-sbdl] blob fetch", err); } catch (e) {}
          });
        return true;
      } catch (e) {
        return false;
      }
    }

    if (href.indexOf("data:") === 0) {
      try {
        var b = dataUrlToBlob(href);
        if (!b) return false;
        deliverBlob(b, name);
        return true;
      } catch (e) {
        return false;
      }
    }

    if (href.indexOf("https://") === 0 || href.indexOf("http://") === 0) {
      var low = href.toLowerCase();
      var pathLooksFile =
        low.indexOf(".mp4") >= 0 || low.indexOf(".webm") >= 0 || low.indexOf(".mov") >= 0 ||
        low.indexOf(".zip") >= 0 || low.indexOf(".pdf") >= 0 || low.indexOf(".png") >= 0 ||
        low.indexOf(".jpg") >= 0 || low.indexOf(".jpeg") >= 0 || low.indexOf(".gif") >= 0 ||
        low.indexOf(".webp") >= 0 || low.indexOf(".bin") >= 0 || low.indexOf(".wav") >= 0 ||
        low.indexOf(".mp3") >= 0 || low.indexOf(".m4a") >= 0;
      var looksApiDownload =
        low.indexOf("/download") >= 0 || low.indexOf("/export") >= 0 ||
        low.indexOf("/render") >= 0 || low.indexOf("/jobs/") >= 0 ||
        // 签名对象存储 URL 没有扩展名，但响应头写明是附件。
        low.indexOf("response-content-disposition") >= 0 ||
        low.indexOf("content-disposition=attachment") >= 0;
      if (force || pathLooksFile || looksApiDownload) {
        fetchThenDeliver(href, name, source);
        return true;
      }
    }
    return false;
  }

  function tryAnchor(a) {
    if (!a || !a.tagName || String(a.tagName).toUpperCase() !== "A") return false;
    if (a.getAttribute("data-grok-sbdl") === "1") return true;
    var href = "";
    try { href = a.href || a.getAttribute("href") || ""; } catch (e) {
      href = a.getAttribute("href") || "";
    }
    var name = "";
    try { name = a.getAttribute("download") || a.download || ""; } catch (e) {}
    var hasDl =
      a.hasAttribute("download") ||
      (typeof a.download === "string" && a.download !== "") ||
      href.indexOf("blob:") === 0 ||
      href.indexOf("data:") === 0;
    if (!hasDl) return false;
    if (!interceptionAllowed(a)) return false;
    var ok = handleHref(href, name, true, "anchor");
    if (ok) {
      try { a.setAttribute("data-grok-sbdl", "1"); } catch (e) {}
    }
    return ok;
  }

  function tryIframeSrc(src, frame) {
    if (!src || typeof src !== "string") return false;
    if (src === "about:blank" || src.indexOf("javascript:") === 0) return false;
    if (!interceptionAllowed(frame)) return false;
    // ChatCut Xx() fallback：隐藏 iframe 指向下载 URL。
    // 不再 force —— 只有 URL 本身像文件 / 下载接口才接管，OAuth、埋点、
    // 广告 iframe 一律放行（否则打开 bing.com 就会弹保存框）。
    return handleHref(src, "", false, "iframe");
  }

  // --- hooks ---
  document.addEventListener(
    "click",
    function (ev) {
      try {
        var t = ev.target;
        if (!t || !t.closest) return;
        var a = t.closest("a");
        if (!a) return;
        if (tryAnchor(a)) {
          ev.preventDefault();
          ev.stopPropagation();
          if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
          return;
        }
        // 没被我们接管的普通链接：响应可能是附件，交给宿主原生下载门槛判断。
        announceIntent(a.href || a.getAttribute("href") || "", a);
      } catch (e) {}
    },
    true
  );

  // 表单提交同样可能返回附件（导出 / 报表）。
  document.addEventListener(
    "submit",
    function (ev) {
      try {
        var form = ev.target;
        if (!form || !form.getAttribute) return;
        announceIntent(form.action || form.getAttribute("action") || "", form);
      } catch (e) {}
    },
    true
  );

  try {
    var aProto = HTMLAnchorElement.prototype;
    var origAClick = aProto.click;
    aProto.click = function () {
      try {
        if (tryAnchor(this)) return;
        announceIntent(this.href || this.getAttribute("href") || "", this);
      } catch (e) {}
      return origAClick.apply(this, arguments);
    };
  } catch (e) {}

  // window.open 不在这里声明意图：弹窗由宿主新开浏览器标签（见 side_browser_host
  // 的 request_popup_tab），那次手势由宿主带到新标签上。

  // 只在 iframe 插入 / 赋值时接管隐藏 iframe 下载回退（ChatCut Xx()）。
  // 锚点不在这里接管：页面 append <a download> 不等于用户要下载，插入即下载
  // 会让 bing 这类页面一打开就弹保存框；真实点击由上面的 click 钩子处理，
  // 脚本触发的 a.click() 由下面的原型钩子处理。
  function takeoverIframe(child) {
    var s = "";
    try { s = child.src || child.getAttribute("src") || ""; } catch (e) {}
    if (!s || !tryIframeSrc(s, child)) return;
    try { child.removeAttribute("src"); child.src = "about:blank"; } catch (e2) {}
  }

  try {
    var origAppend = Node.prototype.appendChild;
    Node.prototype.appendChild = function (child) {
      try {
        if (child && child.tagName && String(child.tagName).toUpperCase() === "IFRAME") {
          takeoverIframe(child);
        }
      } catch (e) {}
      return origAppend.apply(this, arguments);
    };
  } catch (e) {}

  try {
    var origInsert = Node.prototype.insertBefore;
    Node.prototype.insertBefore = function (child, ref) {
      try {
        if (child && child.tagName && String(child.tagName).toUpperCase() === "IFRAME") {
          takeoverIframe(child);
        }
      } catch (e) {}
      return origInsert.apply(this, arguments);
    };
  } catch (e) {}

  // iframe.src = url (set after create)
  try {
    var iframeProto = HTMLIFrameElement.prototype;
    var srcDesc = Object.getOwnPropertyDescriptor(iframeProto, "src") ||
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, "src");
    if (srcDesc && srcDesc.set) {
      Object.defineProperty(iframeProto, "src", {
        configurable: true,
        enumerable: true,
        get: srcDesc.get,
        set: function (v) {
          try {
            if (v && tryIframeSrc(String(v), this)) {
              return srcDesc.set.call(this, "about:blank");
            }
          } catch (e) {}
          return srcDesc.set.call(this, v);
        }
      });
    }
  } catch (e) {}

  window.__grokSbdlInstalled = true;
  window.__grokSbdlLabel = LABEL;
  try { console.info("[grok-sbdl] ready v4", LABEL); } catch (e) {}
})();