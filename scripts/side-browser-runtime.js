(function () {
  "use strict";

  var VERSION = "2.2.0";
  var GLOBAL_KEY = "__GROK_BROWSER__";
  var existing = window[GLOBAL_KEY];
  if (existing && compareVersions(existing.version, VERSION) >= 0) return;

  var elementRefs = Object.create(null);
  var consoleEntries = [];
  var networkEntries = [];
  var pending = Object.create(null);
  var sequence = 0;
  var frameworkCache = null;
  var picker = { enabled: false, selection: null, version: 0, hover: null, root: null };
  var devtools = { open: false, tab: "console", root: null, timer: null };
  var inFlight = 0;
  var lastNetworkEnd = Date.now();

  function compareVersions(leftValue, rightValue) {
    var left = String(leftValue || "0").split(".").map(Number);
    var right = String(rightValue || "0").split(".").map(Number);
    for (var index = 0; index < Math.max(left.length, right.length); index += 1) {
      var difference = (left[index] || 0) - (right[index] || 0);
      if (difference) return difference;
    }
    return 0;
  }

  function errorResult(error) {
    return { ok: false, error: String(error && error.message || error || "Runtime error") };
  }

  function stringify(result) {
    try {
      return JSON.stringify(result);
    } catch (error) {
      return JSON.stringify(errorResult(error));
    }
  }

  function addSequence() {
    sequence += 1;
    return sequence;
  }

  function pushRing(buffer, entry) {
    buffer.push(entry);
    if (buffer.length > 500) buffer.shift(); // 环形缓冲上限避免长期页面占用过多内存。
  }

  function safeText(value) {
    if (typeof value === "string") return value;
    if (value instanceof window.Error) return value.stack || value.message;
    try {
      return JSON.stringify(value);
    } catch (_) {
      return String(value);
    }
  }

  function recordConsole(level, values) {
    var args = Array.prototype.map.call(values, safeText);
    pushRing(consoleEntries, {
      seq: addSequence(),
      ts: Date.now(),
      level: level,
      text: args.join(" "),
      args: args,
    });
  }

  function installConsole() {
    ["log", "info", "warn", "error", "debug"].forEach(function (level) {
      var original = window.console[level];
      if (typeof original !== "function" || original.__grokWrapped) return;
      var wrapped = function () {
        recordConsole(level, arguments);
        return original.apply(this, arguments);
      };
      wrapped.__grokWrapped = true;
      window.console[level] = wrapped;
    });

    var originalOnError = window.onerror;
    window.onerror = function () {
      recordConsole("error", Array.prototype.slice.call(arguments, 0, 5));
      if (typeof originalOnError === "function") {
        return originalOnError.apply(this, arguments);
      }
      return false;
    };

    window.addEventListener("unhandledrejection", function (event) {
      recordConsole("error", ["Unhandled rejection", event.reason]);
    });
  }

  function previewBody(body) {
    if (typeof body === "string") return body.slice(0, 2048);
    if (window.URLSearchParams && body instanceof window.URLSearchParams) {
      return body.toString().slice(0, 2048);
    }
    if ((window.FormData && body instanceof window.FormData) ||
        (window.Blob && body instanceof window.Blob) ||
        (window.ArrayBuffer && body instanceof window.ArrayBuffer)) return undefined;
    return body == null ? undefined : String(body).slice(0, 2048);
  }

  function recordNetwork(entry) {
    entry.seq = addSequence();
    entry.ts = Date.now();
    pushRing(networkEntries, entry);
  }

  function finishNetwork(entry) {
    inFlight = Math.max(0, inFlight - 1);
    lastNetworkEnd = Date.now();
    recordNetwork(entry);
  }

  function installNetwork() {
    if (typeof window.fetch === "function" && !window.fetch.__grokWrapped) {
      var originalFetch = window.fetch;
      var fetchWrapper = function (input, init) {
        var started = Date.now();
        var url = typeof input === "string" ? input : input && input.url || String(input);
        var method = String(init && init.method || input && input.method || "GET").toUpperCase();
        var requestBody = previewBody(init && init.body);
        inFlight += 1;
        var request;
        try {
          request = originalFetch.apply(this, arguments);
        } catch (error) {
          finishNetwork({ type: "fetch", method: method, url: url, status: 0,
            ok: false, durationMs: Date.now() - started, requestBody: requestBody });
          throw error;
        }
        return request.then(function (response) {
          var entry = { type: "fetch", method: method, url: url, status: response.status,
            ok: response.ok, durationMs: Date.now() - started, requestBody: requestBody };
          return response.clone().text().then(function (body) {
            entry.responseBody = body.slice(0, 2048);
          }).catch(function () {}).then(function () {
            finishNetwork(entry);
            return response;
          });
        }, function (error) {
          finishNetwork({ type: "fetch", method: method, url: url, status: 0,
            ok: false, durationMs: Date.now() - started, requestBody: requestBody });
          throw error;
        });
      };
      fetchWrapper.__grokWrapped = true;
      window.fetch = fetchWrapper;
    }

    if (!window.XMLHttpRequest || window.XMLHttpRequest.prototype.__grokWrapped) return;
    var XHR = window.XMLHttpRequest;
    var originalOpen = XHR.prototype.open;
    var originalSend = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      this.__grokRequest = { method: String(method || "GET").toUpperCase(), url: String(url) };
      return originalOpen.apply(this, arguments);
    };
    XHR.prototype.send = function (body) {
      var xhr = this;
      var request = xhr.__grokRequest || { method: "GET", url: "" };
      var started = Date.now();
      inFlight += 1;
      xhr.addEventListener("loadend", function () {
        var entry = { type: "xhr", method: request.method, url: request.url,
          status: xhr.status || 0, ok: xhr.status >= 200 && xhr.status < 400,
          durationMs: Date.now() - started, requestBody: previewBody(body) };
        try {
          if (typeof xhr.responseText === "string") entry.responseBody = xhr.responseText.slice(0, 2048);
        } catch (_) {}
        finishNetwork(entry);
      }, { once: true });
      try {
        return originalSend.apply(this, arguments);
      } catch (error) {
        finishNetwork({ type: "xhr", method: request.method, url: request.url, status: 0,
          ok: false, durationMs: Date.now() - started, requestBody: previewBody(body) });
        throw error;
      }
    };
    XHR.prototype.__grokWrapped = true;
  }

  function invalidateFramework() {
    frameworkCache = null;
  }

  function scriptsHave(fragment) {
    return Array.prototype.some.call(document.scripts || [], function (script) {
      return (script.src || "").indexOf(fragment) >= 0;
    });
  }

  function frameworkInfo() {
    if (frameworkCache) return frameworkCache;
    var name = "unknown";
    var evidence = [];
    var devServerKind;
    var version;

    if (window.ReactNativeWebView || window.nativeModuleProxy || window.__fbBatchedBridge) {
      name = "react-native";
      evidence.push("React Native bridge");
    } else if (window.Taro || window.__taroAppConfig) {
      name = "taro";
      evidence.push("Taro global");
    } else if (window.uni || window.__uniConfig) {
      name = "uni-app";
      evidence.push("uni-app global");
    } else if (window.__VUE__ || window.__VUE_DEVTOOLS_GLOBAL_HOOK__) {
      name = "vue";
      evidence.push("Vue global");
    } else if (window.__REACT_DEVTOOLS_GLOBAL_HOOK__) {
      name = "react";
      evidence.push("React devtools hook");
    } else if (window.ng || document.querySelector("[ng-version], app-root")) {
      name = "angular";
      evidence.push("Angular marker");
    } else if (window.__SVELTE) {
      name = "svelte";
      evidence.push("Svelte global");
    } else if (window.Expo || window.__expo) {
      name = "expo";
      evidence.push("Expo global");
    } else if (document.querySelector("flt-glass-pane, flutter-view")) {
      name = "flutter";
      evidence.push("Flutter element");
    }

    if (name === "unknown") {
      var candidates = document.querySelectorAll("*");
      Array.prototype.some.call(candidates, function (element, index) {
        if (index >= 150) return true;
        var keys = Object.keys(element);
        if (keys.some(function (key) { return key.indexOf("__reactFiber$") === 0 ||
            key.indexOf("__reactContainer$") === 0 || key.indexOf("_reactInternals") === 0; })) {
          name = "react";
          evidence.push("React fiber");
          return true;
        }
        if (element.__vueParentComponent || element.__vue__) {
          name = "vue";
          evidence.push("Vue component");
          return true;
        }
        return false;
      });
    }
    if (name === "react" && window.React && window.React.version) version = window.React.version;
    if (name === "vue" && window.Vue && window.Vue.version) version = window.Vue.version;

    if (scriptsHave("/@vite/client")) {
      devServerKind = "vite";
      evidence.push("Vite client");
    } else if (window.__webpack_dev_server__ || document.documentElement &&
        document.documentElement.innerHTML.indexOf("sockjs-node") >= 0) {
      devServerKind = "webpack";
      evidence.push("webpack dev server");
    } else if (name === "react-native" || name === "expo") {
      devServerKind = "metro";
      evidence.push("Metro runtime");
    } else if (/^(localhost|127\.0\.0\.1)$/.test(window.location.hostname)) {
      devServerKind = "unknown";
    }

    frameworkCache = { name: name, version: version, devServer: Boolean(devServerKind),
      devServerKind: devServerKind, evidence: evidence };
    return frameworkCache;
  }

  function fiberFor(element) {
    var keys = Object.keys(element);
    var key = keys.find(function (name) {
      return name.indexOf("__reactFiber$") === 0 || name.indexOf("_reactInternals") === 0 ||
        name.indexOf("__reactContainer$") === 0;
    });
    return key ? element[key] : null;
  }

  function componentDetails(element) {
    var current = element;
    while (current) {
      var vue = current.__vueParentComponent || current.__vue__;
      if (vue) {
        var vueType = vue.type || vue.$options || {};
        var vueName = vueType.name || vueType.__name || vue.$options && vue.$options.name;
        if (vueName) {
          return { name: vueName, source: vueType.__file ? { file: vueType.__file } : undefined };
        }
      }
      var fiber = fiberFor(current);
      while (fiber) {
        var type = fiber.type || fiber.elementType;
        if (typeof type === "function") {
          var source = fiber._debugSource ? {
            file: fiber._debugSource.file,
            line: fiber._debugSource.lineNumber,
            column: fiber._debugSource.columnNumber,
          } : undefined;
          return { name: type.displayName || type.name || current.tagName.toLowerCase(), source: source };
        }
        fiber = fiber.return;
      }
      current = current.parentElement;
    }
    return { name: element.tagName.toLowerCase() };
  }

  function elementRect(element) {
    var rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
  }

  function cssEscape(value) {
    if (window.CSS && window.CSS.escape) return window.CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  function cssPath(element) {
    var parts = [];
    var node = element;
    while (node && node.nodeType === 1 && parts.length < 8) {
      var part = node.tagName.toLowerCase();
      if (node.id) {
        parts.unshift(part + "#" + cssEscape(node.id));
        break;
      }
      if (node.classList.length) {
        part += "." + Array.prototype.slice.call(node.classList, 0, 2).map(cssEscape).join(".");
      }
      var siblings = node.parentElement ? Array.prototype.filter.call(node.parentElement.children,
        function (sibling) { return sibling.tagName === node.tagName; }) : [];
      if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")";
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(" > ");
  }

  function describe(element) {
    var component = componentDetails(element);
    var text = (element.innerText || element.textContent || "").trim().slice(0, 200);
    return {
      v: 1,
      componentName: component.name,
      tag: element.tagName.toLowerCase(),
      id: element.id || undefined,
      classes: Array.prototype.slice.call(element.classList, 0, 5),
      cssPath: cssPath(element),
      text: text || undefined,
      html: element.outerHTML.slice(0, 1200),
      rect: elementRect(element),
      dpr: window.devicePixelRatio || 1,
      url: window.location.href,
      title: document.title || undefined,
      framework: frameworkInfo(),
      source: component.source,
    };
  }

  function resolveElement(params) {
    if (params.ref) return elementRefs[params.ref] || null;
    return params.selector ? document.querySelector(params.selector) : null;
  }

  function isVisible(element) {
    if (!element || !element.getBoundingClientRect || element.hidden) return false;
    var style = window.getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0;
  }

  function accessibleRole(element) {
    var explicit = element.getAttribute("role");
    if (explicit) return explicit;
    var tag = element.tagName.toLowerCase();
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "a") return "link";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "img") return "img";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "input") {
      return element.type === "checkbox" || element.type === "radio" ? element.type : "textbox";
    }
    return "generic";
  }

  function accessibleName(element) {
    return (element.getAttribute("aria-label") || element.getAttribute("alt") || element.innerText ||
      element.textContent || element.value || element.getAttribute("title") || "").trim().slice(0, 300);
  }

  function snapshot(params) {
    elementRefs = Object.create(null);
    var root = params.rootSelector ? document.querySelector(params.rootSelector) :
      document.body || document.documentElement;
    if (!root) throw new Error("Snapshot root not found");
    var maxNodes = Math.max(1, Math.min(5000, Number(params.maxNodes) || 500));
    var nodes = [];
    var truncated = false;
    Array.prototype.some.call(root.querySelectorAll("*"), function (element) {
      if (!isVisible(element)) return false;
      var role = accessibleRole(element);
      var interactive = /^(button|link|textbox|checkbox|radio|combobox|switch|menuitem)$/.test(role) ||
        element.tabIndex >= 0;
      if (params.interactiveOnly && !interactive) return false;
      if (nodes.length >= maxNodes) {
        truncated = true;
        return true;
      }
      var ref = "e" + (nodes.length + 1);
      elementRefs[ref] = element;
      var depth = 0;
      var ancestor = element;
      while (ancestor && ancestor !== root) {
        depth += 1;
        ancestor = ancestor.parentElement;
      }
      var item = { ref: ref, role: role, name: accessibleName(element), tag: element.tagName.toLowerCase(),
        depth: depth, rect: elementRect(element) };
      if ("value" in element && String(element.value)) item.value = String(element.value);
      if ("checked" in element) item.checked = Boolean(element.checked);
      if ("disabled" in element) item.disabled = Boolean(element.disabled);
      if (element.hasAttribute("aria-expanded")) {
        item.expanded = element.getAttribute("aria-expanded") === "true";
      }
      if (typeof element.href === "string" && element.href) item.href = element.href;
      if (params.includeText !== false) {
        var text = (element.innerText || "").trim().slice(0, 200);
        if (text) item.text = text;
      }
      nodes.push(item);
      return false;
    });
    return { url: window.location.href, title: document.title, nodes: nodes, count: nodes.length,
      truncated: truncated };
  }

  function dispatch(element, type, init) {
    var eventInit = Object.assign({ bubbles: true, cancelable: true }, init);
    element.dispatchEvent(new window.MouseEvent(type, eventInit));
  }

  function focusIfFocusable(element) {
    var focusableTag = /^(INPUT|BUTTON|SELECT|TEXTAREA|A)$/.test(element.tagName);
    if (typeof element.focus === "function" && (element.tabIndex >= 0 || focusableTag)) {
      element.focus();
    }
  }

  function clickElement(element, doubleClick) {
    if (element.scrollIntoView) element.scrollIntoView({ block: "center" });
    dispatch(element, "pointerdown", { button: 0, buttons: 1, pointerId: 1, pointerType: "mouse" });
    dispatch(element, "mousedown", { button: 0, buttons: 1 });
    focusIfFocusable(element);
    dispatch(element, "mouseup", { button: 0, buttons: 0 });
    var finalType = doubleClick ? "dblclick" : "click";
    dispatch(element, finalType, { button: 0, buttons: 0, detail: doubleClick ? 2 : 1 });
  }

  function nativeValueSetter(element, value) {
    var prototype = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype :
      element.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    var descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    if (descriptor && descriptor.set) descriptor.set.call(element, value);
    else element.value = value;
  }

  function emitInputChange(element, inputEvent) {
    if (inputEvent) {
      element.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText" }));
    }
    element.dispatchEvent(new window.Event("change", { bubbles: true }));
  }

  function typeInto(element, params) {
    var clear = params.clear !== false; // clear 默认清空字段；clear:false 表示追加文本。
    var value = String(params.text || "");
    var editable = element.isContentEditable || element.hasAttribute("contenteditable") ||
      element.closest("[contenteditable='true']");
    if (editable) {
      var previous = clear ? "" : element.textContent || "";
      element.textContent = previous + value;
      element.dispatchEvent(new window.InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: value,
      }));
      return;
    }
    if (!("value" in element)) throw new Error("Target is not editable");
    var nextValue = (clear ? "" : String(element.value || "")) + value;
    nativeValueSetter(element, nextValue);
    emitInputChange(element, true);
  }

  function keyCodeFor(key) {
    if (key.length === 1) return key.toUpperCase().charCodeAt(0);
    return ({ Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, Space: 32 })[key] || 0;
  }

  function pressKey(element, key) {
    var code = key.length === 1 ? (/^[a-z]$/i.test(key) ? "Key" + key.toUpperCase() : "Digit" + key) : key;
    var codeValue = keyCodeFor(key);
    var init = { key: key, code: code, keyCode: codeValue, which: codeValue,
      bubbles: true, cancelable: true };
    element.dispatchEvent(new window.KeyboardEvent("keydown", init));
    element.dispatchEvent(new window.KeyboardEvent("keypress", init));
    element.dispatchEvent(new window.KeyboardEvent("keyup", init));
    if (key === "Enter") {
      var form = element.form || element.closest("form");
      if (form) {
        if (form.requestSubmit) form.requestSubmit();
        else form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      }
    }
  }

  function waitFor(params) {
    var limit = Math.max(0, Math.min(12000, Number(params.timeoutMs) || 3000));
    var started = Date.now();
    return new Promise(function (resolve, reject) {
      function poll() {
        var found = params.action === "waitForSelector" ? document.querySelector(params.selector) :
          params.action === "waitForText" ? Boolean(document.body &&
            (document.body.innerText || document.body.textContent || "").indexOf(params.text || "") >= 0) :
          document.readyState === "complete" && inFlight === 0 && Date.now() - lastNetworkEnd >= 300;
        if (found) return resolve({ action: params.action, found: true });
        if (Date.now() - started >= limit) return reject(new Error("Timed out"));
        window.setTimeout(poll, 50);
      }
      poll();
    });
  }

  function act(params) {
    if (!params || typeof params.action !== "string") throw new Error("action required");
    if (["waitForSelector", "waitForText", "waitForIdle"].indexOf(params.action) >= 0) {
      if (params.action === "waitForSelector" && typeof params.selector !== "string") {
        throw new Error("selector required");
      }
      return waitFor(params);
    }
    var element = resolveElement(params);
    if (params.action === "scroll" && !params.ref && !params.selector) {
      if (params.deltaY == null) {
        window.scrollTo({ left: Number(params.deltaX) || 0, top: Number(params.deltaY) || 0 });
      }
      else window.scrollBy(Number(params.deltaX) || 0, Number(params.deltaY) || 0);
      return { action: "scroll" };
    }
    if (!element) throw new Error("Element not found");
    var action = params.action;
    if (action === "click" || action === "dblclick") clickElement(element, action === "dblclick");
    else if (action === "hover") {
      dispatch(element, "mousemove", { buttons: 0 });
      dispatch(element, "mouseover", { buttons: 0 });
      dispatch(element, "mouseenter", { buttons: 0 });
    } else if (action === "focus") element.focus();
    else if (action === "blur") element.blur();
    else if (action === "type") typeInto(element, params);
    else if (action === "press") pressKey(element, String(params.key || "Enter"));
    else if (action === "scroll") {
      if (params.deltaY == null && element.scrollIntoView) element.scrollIntoView({ block: "center" });
      else element.scrollBy(Number(params.deltaX) || 0, Number(params.deltaY) || 0);
    } else if (action === "select") {
      if (element.tagName !== "SELECT") throw new Error("Target is not a select element");
      nativeValueSetter(element, String(params.value == null ? params.text || "" : params.value));
      emitInputChange(element, false);
    } else if (action === "check") {
      if (!("checked" in element)) throw new Error("Target is not checkable");
      var checked = params.value === undefined ? !element.checked : Boolean(params.value);
      if (Boolean(element.checked) !== checked) {
        var checkedSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "checked");
        if (checkedSetter && checkedSetter.set) checkedSetter.set.call(element, checked);
        else element.checked = checked;
        element.dispatchEvent(new window.Event("change", { bubbles: true }));
      }
    } else throw new Error("Unknown action");
    return { action: action, ref: params.ref, tag: element.tagName.toLowerCase() };
  }

  function inspect(params) {
    var element = resolveElement(params || {});
    if (!element) throw new Error("Element not found");
    var computed = window.getComputedStyle(element);
    var styleNames = ["color", "backgroundColor", "fontSize", "fontFamily", "fontWeight", "lineHeight",
      "letterSpacing", "textAlign", "display", "position", "width", "height", "padding", "margin",
      "border", "borderRadius", "gap", "opacity", "boxShadow"];
    var styles = {};
    styleNames.forEach(function (name) { styles[name] = computed[name]; });
    var attributes = {};
    Array.prototype.forEach.call(element.attributes, function (attribute) {
      attributes[attribute.name] = attribute.value;
    });
    var props = {};
    var keys = Object.keys(element);
    var reactProps = keys.find(function (key) { return key.indexOf("__reactProps$") === 0; });
    if (reactProps) {
      Object.keys(element[reactProps] || {}).slice(0, 30).forEach(function (key) {
        if (typeof element[reactProps][key] !== "function") {
          props[key] = safeText(element[reactProps][key]).slice(0, 200);
        }
      });
    }
    var component = componentDetails(element);
    return { element: describe(element), styles: styles, attributes: attributes, props: props,
      source: component.source };
  }

  function queryBuffer(buffer, params, kind) {
    var entries = buffer.filter(function (entry) {
      var matchesSince = entry.seq > (Number(params.since) || 0);
      var matchesLevel = !params.level || entry.level === params.level;
      var searchable = kind === "network" ? entry.url : entry.text;
      var matchesFilter = !params.filter || String(searchable || "").indexOf(params.filter) >= 0;
      return matchesSince && matchesLevel && matchesFilter;
    });
    var limit = Math.max(1, Math.min(500, Number(params.limit) || 100));
    entries = entries.slice(-limit).map(function (entry) { return Object.assign({}, entry); });
    if (kind === "network" && !params.includeBodies) {
      entries.forEach(function (entry) { delete entry.requestBody; delete entry.responseBody; });
    }
    var result = { cursor: sequence, entries: entries };
    if (params.clear) buffer.length = 0;
    return result;
  }

  function nextPendingId() {
    return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function addPending(operation) {
    Object.keys(pending).forEach(function (id) {
      if (Date.now() - pending[id].createdAt > 30000) delete pending[id];
    });
    if (Object.keys(pending).length >= 16) throw new Error("Too many pending operations");
    var id = nextPendingId();
    pending[id] = { createdAt: Date.now(), settled: false, result: null, error: null };
    Promise.resolve().then(operation).then(function (result) {
      if (pending[id]) {
        pending[id].settled = true;
        pending[id].result = result;
      }
    }, function (error) {
      if (pending[id]) {
        pending[id].settled = true;
        pending[id].error = String(error && error.message || error);
      }
    });
    return { ok: true, pending: id, pollMs: 100 };
  }

  function poll(params) {
    var item = params && pending[params.id];
    if (!item || Date.now() - item.createdAt > 30000) {
      if (params && params.id) delete pending[params.id];
      return { ok: false, error: "unknown pending id" };
    }
    if (!item.settled) return { ok: true, done: false };
    delete pending[params.id];
    if (item.error) return { ok: false, error: item.error };
    return { ok: true, done: true, result: item.result };
  }

  function jsonSafe(value) {
    var json;
    try {
      json = JSON.stringify(value);
    } catch (error) {
      throw new Error("Result is not JSON-safe: " + String(error && error.message || error));
    }
    if (json === undefined) return null;
    if (json.length > 204800) {
      return { truncated: true, preview: json.slice(0, 204000) };
    }
    return JSON.parse(json);
  }

  function evaluate(params) {
    if (!params || typeof params.expression !== "string") throw new Error("expression required");
    var source = params.expression;
    // 表达式形态优先；Agent 也常写多语句脚本，因此先**只解析**判断形态，
    // 再决定用 `(expr)` 还是函数体（函数体里可以 `return`）——不能靠「执行失败
    // 再重试」，那会让带副作用的脚本跑两遍。
    var isExpression = true;
    try {
      new window.Function("return (" + source + ")");
    } catch (parseError) {
      isExpression = false;
    }
    var value = isExpression
      ? window.eval("(" + source + ")")
      : new window.Function(source)();
    if (params.awaitPromise && value && typeof value.then === "function") {
      return Promise.resolve(value).then(function (result) { return { value: jsonSafe(result) }; });
    }
    return Promise.resolve({ value: jsonSafe(value) });
  }

  function ensureOverlay() {
    if (picker.root || !document.documentElement) return;
    var host = document.createElement("div");
    host.id = "__grok_browser_picker";
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none";
    // Shadow DOM 隔离覆盖层样式，避免污染网页。
    var shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = "<style>:host{all:initial}.box{position:fixed;border:2px solid #4c9ffe;" +
      "background:#4c9ffe22;pointer-events:none}.selected{border-color:#ff9d42;" +
      "background:#ff9d4222}</style><div class='box hover'></div><div class='box selected'></div>";
    document.documentElement.appendChild(host);
    picker.root = host;
  }

  function paintBox(box, element) {
    if (!element) {
      box.style.display = "none";
      return;
    }
    var bounds = elementRect(element);
    box.style.display = "block";
    box.style.left = bounds.x + "px";
    box.style.top = bounds.y + "px";
    box.style.width = bounds.w + "px";
    box.style.height = bounds.h + "px";
  }

  function pickerMove(event) {
    var target = event.composedPath ? event.composedPath()[0] : event.target;
    if (!(target instanceof window.Element) || target === picker.root) return;
    picker.hover = target;
    ensureOverlay();
    paintBox(picker.root.shadowRoot.querySelector(".hover"), picker.hover);
    paintBox(picker.root.shadowRoot.querySelector(".selected"), picker.selection &&
      document.querySelector(picker.selection.cssPath));
  }

  function pickerClick(event) {
    if (!picker.enabled) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    var target = event.composedPath ? event.composedPath()[0] : event.target;
    if (!(target instanceof window.Element) || target === picker.root) return;
    picker.selection = describe(target);
    picker.version += 1;
    stopPicker(false);
    renderPanel();
  }

  function pickerKey(event) {
    if (event.key === "Escape") stopPicker(true);
  }

  function stopPicker(clearSelection) {
    picker.enabled = false;
    window.__GROK_BROWSER_PICKER_ACTIVE__ = false;
    document.removeEventListener("mousemove", pickerMove, true);
    document.removeEventListener("click", pickerClick, true);
    document.removeEventListener("keydown", pickerKey, true);
    if (picker.root) picker.root.remove();
    picker.root = null;
    if (clearSelection && picker.selection) {
      picker.selection = null;
      picker.version += 1;
    }
  }

  function startPicker() {
    if (picker.enabled) return;
    picker.enabled = true;
    // 下载 polyfill 读这个标志：拾取期间点中下载链接也不能弹保存框。
    window.__GROK_BROWSER_PICKER_ACTIVE__ = true;
    ensureOverlay();
    // 捕获阶段确保页面遮挡层无法抢先截走拾取事件。
    document.addEventListener("mousemove", pickerMove, true);
    document.addEventListener("click", pickerClick, true);
    document.addEventListener("keydown", pickerKey, true);
  }

  function renderPanelMarkup(root) {
    root.innerHTML = "<style>:host{all:initial}#panel{pointer-events:auto;height:260px;background:#181a20;" +
      "color:#eee;font:12px/1.45 system-ui;box-shadow:0 -2px 12px #0008;display:flex;flex-direction:column}" +
      "nav{display:flex;gap:14px;padding:8px;border-bottom:1px solid #444}" +
      "button{all:unset;cursor:pointer;color:inherit}" +
      "main{padding:8px;overflow:auto;white-space:pre-wrap;flex:1}.line{padding:2px 0}.error{color:#ff7777}" +
      ".warn{color:#ffd166}.info{color:#83c9ff}" +
      ".row{display:grid;grid-template-columns:70px 58px 65px 1fr;gap:8px}" +
      "pre{margin:3px 0;max-height:100px;overflow:auto;color:#bbb}</style>" +
      "<section id='panel'><nav><button data-tab='console'>Console</button>" +
      "<button data-tab='network'>Network</button><button data-tab='elements'>Elements</button>" +
      "<button data-clear>Clear</button>" +
      "<button data-close>×</button></nav><main></main></section>";
    root.querySelectorAll("[data-tab]").forEach(function (button) {
      button.addEventListener("click", function () {
        devtools.tab = button.getAttribute("data-tab");
        renderPanel();
      });
    });
    root.querySelector("[data-close]").addEventListener("click", closePanel);
    root.querySelector("[data-clear]").addEventListener("click", function () {
      if (devtools.tab === "network") networkEntries.length = 0;
      else if (devtools.tab === "console") consoleEntries.length = 0;
      renderPanel();
    });
  }

  function renderConsole(root) {
    consoleEntries.slice(-100).forEach(function (entry) {
      var line = document.createElement("div");
      line.className = "line " + entry.level;
      line.textContent = new Date(entry.ts).toLocaleTimeString() + " " + entry.level + " " + entry.text;
      root.appendChild(line);
    });
  }

  function renderNetwork(root) {
    networkEntries.slice(-100).forEach(function (entry) {
      var row = document.createElement("div");
      row.className = "line row";
      [entry.method, String(entry.status), entry.durationMs + "ms", entry.url].forEach(function (value) {
        var cell = document.createElement("span");
        cell.textContent = value;
        row.appendChild(cell);
      });
      root.appendChild(row);
    });
  }

  function renderElements(root) {
    if (!picker.selection) return;
    var selected = picker.selection;
    var heading = document.createElement("strong");
    heading.textContent = selected.componentName;
    root.appendChild(heading);
    [selected.cssPath, JSON.stringify(selected.rect), selected.html || ""].forEach(function (value) {
      var line = document.createElement("pre");
      line.textContent = value;
      root.appendChild(line);
    });
  }

  function renderPanel() {
    if (!devtools.root) return;
    var main = devtools.root.shadowRoot.querySelector("main");
    main.replaceChildren();
    if (devtools.tab === "network") renderNetwork(main);
    else if (devtools.tab === "elements") renderElements(main);
    else renderConsole(main);
  }

  function createPanel() {
    if (devtools.root || !document.documentElement) return;
    var host = document.createElement("div");
    host.id = "__grok_browser_devtools";
    host.style.cssText = "all:initial;position:fixed;left:0;right:0;bottom:0;" +
      "z-index:2147483646;pointer-events:none";
    // 面板样式封装在影子树，固定定位不改变页面布局。
    var shadow = host.attachShadow({ mode: "open" });
    renderPanelMarkup(shadow);
    document.documentElement.appendChild(host);
    devtools.root = host;
  }

  function closePanel() {
    devtools.open = false;
    if (devtools.timer) window.clearInterval(devtools.timer);
    devtools.timer = null;
    if (devtools.root) devtools.root.remove();
    devtools.root = null;
  }

  // Agent 注册的框架 DevTools UI：宿主给出 id / kind / url，这里只负责把元素
  // 插进当前文档并记住它。运行时不知道任何具体框架，也不预置任何端点。
  function uiElementId(id) {
    return "__grok_devtools_ui_" + String(id).replace(/[^a-z0-9_-]/gi, "_");
  }

  function mountedUiIds() {
    return Array.prototype.map.call(
      document.querySelectorAll("[data-grok-devtools-id]"),
      function (element) { return element.getAttribute("data-grok-devtools-id"); }
    );
  }

  function mountUi(params) {
    var id = String(params.id || "").trim();
    if (!id) throw new Error("id required");
    var kind = params.kind === "script" ? "script" : params.kind === "iframe" ? "iframe" : null;
    if (!kind) throw new Error("Invalid ui kind");
    var url = String(params.url || "").trim();
    if (!/^https?:/i.test(url)) throw new Error("Invalid ui url");
    var elementId = uiElementId(id);
    if (document.getElementById(elementId)) return;
    var element = document.createElement(kind);
    element.id = elementId;
    element.setAttribute("data-grok-devtools-id", id);
    // 标记必须先于 src 赋值与插入：下载 polyfill 的 iframe 钩子会读它，
    // 否则框架 DevTools 的 iframe 会被当成下载并弹出保存对话框。
    element.setAttribute("data-grok-browser", "1");
    element.src = url;
    if (kind === "iframe") {
      var width = Math.max(200, Math.min(1600, Number(params.width) || 420));
      var height = Math.max(200, Math.min(1600, Number(params.height) || 320));
      element.style.cssText = "position:fixed;right:8px;bottom:8px;width:" + width + "px;height:" +
        height + "px;z-index:2147483645;border:0";
    }
    var parent = document.documentElement || document.head || document.body;
    if (!parent) throw new Error("Document not ready");
    parent.appendChild(element);
  }

  function unmountUi(params) {
    var id = String(params.id || "").trim();
    if (!id) throw new Error("id required");
    var element = document.getElementById(uiElementId(id));
    if (element) element.remove();
  }

  function devtoolsCall(params) {
    var action = params.action;
    var snapshot = function () {
      return { open: devtools.open, tab: devtools.tab, framework: frameworkInfo(),
        mounted: mountedUiIds() };
    };
    // status 是只读查询：前端轮询它来镜像面板开关，重绘会重置面板滚动位置
    // 和按下的按钮。
    if (action === "status") return snapshot();
    if (action === "open") {
      devtools.open = true;
      createPanel();
      renderPanel();
      if (!devtools.timer) devtools.timer = window.setInterval(renderPanel, 500);
    } else if (action === "close") closePanel();
    else if (action === "mount") mountUi(params);
    else if (action === "unmount") unmountUi(params);
    else throw new Error("Unknown action");
    return snapshot();
  }

  function computedClone(element) {
    var clone = element.cloneNode(true);
    var originals = [element].concat(Array.prototype.slice.call(element.querySelectorAll("*")));
    var copies = [clone].concat(Array.prototype.slice.call(clone.querySelectorAll("*")));
    originals.forEach(function (original, index) {
      var computed = window.getComputedStyle(original);
      var css = Array.prototype.map.call(computed, function (name) {
        return name + ":" + computed.getPropertyValue(name);
      }).join(";");
      copies[index].setAttribute("style", css);
    });
    return clone;
  }

  function screenshot(params) {
    var element = resolveElement(params);
    if (!element) throw new Error("Element not found");
    if (element.tagName === "IMG" && element.src) {
      return Promise.resolve({ dataUrl: element.src, width: element.naturalWidth || element.width,
        height: element.naturalHeight || element.height });
    }
    var bounds = element.getBoundingClientRect();
    var maxSize = Math.max(1, Math.min(4096, Number(params.maxSize) || 1024));
    var ratio = Math.min(2, window.devicePixelRatio || 1, maxSize / Math.max(bounds.width, bounds.height, 1));
    var width = Math.max(1, Math.round(bounds.width * ratio));
    var height = Math.max(1, Math.round(bounds.height * ratio));
    var clone = computedClone(element);
    var markup = new window.XMLSerializer().serializeToString(clone);
    var svg = "<svg xmlns='http://www.w3.org/2000/svg' width='" + width + "' height='" + height +
      "'><foreignObject width='100%' height='100%'>" + markup + "</foreignObject></svg>";
    var image = new window.Image();
    return new Promise(function (resolve, reject) {
      image.onload = function () {
        var canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        var context = canvas.getContext("2d");
        if (!context) return reject(new Error("Canvas unavailable"));
        context.drawImage(image, 0, 0);
        var dataUrl = canvas.toDataURL("image/png");
        if (dataUrl.length > 2048000) dataUrl = canvas.toDataURL("image/jpeg", 0.82);
        resolve({ dataUrl: dataUrl, width: width, height: height });
      };
      image.onerror = function () { reject(new Error("Screenshot unavailable")); };
      image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    });
  }

  function methods() {
    return {
      info: function () {
        return { version: VERSION, url: window.location.href, title: document.title,
          readyState: document.readyState, framework: frameworkInfo(),
          devtools: { open: devtools.open, tab: devtools.tab, mounted: mountedUiIds() } };
      },
      detect: frameworkInfo,
      snapshot: snapshot,
      act: act,
      eval: evaluate,
      inspect: inspect,
      console: function (params) { return queryBuffer(consoleEntries, params, "console"); },
      network: function (params) { return queryBuffer(networkEntries, params, "network"); },
      picker: function (params) {
        if (!params || typeof params.action !== "string") throw new Error("action required");
        if (params.action === "start") startPicker();
        else if (params.action === "stop") stopPicker(false);
        else if (params.action === "clear") {
          if (picker.selection) picker.version += 1;
          picker.selection = null;
        } else if (params.action !== "read") throw new Error("Unknown action");
        if (params.action === "read") return { enabled: picker.enabled, version: picker.version,
          selection: picker.selection };
        return { enabled: picker.enabled };
      },
      devtools: devtoolsCall,
      screenshot: screenshot,
    };
  }

  installConsole();
  installNetwork();
  window.addEventListener("DOMContentLoaded", function () {
    invalidateFramework();
    if (window.MutationObserver && document.documentElement) {
      var observer = new window.MutationObserver(invalidateFramework);
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  });
  window.addEventListener("pageshow", invalidateFramework);

  var api = {
    version: VERSION,
    call: function (method, params) {
      try {
        params = params || {};
        if (method === "poll") return stringify(poll(params));
        var handler = methods()[method];
        if (typeof handler !== "function") return stringify({ ok: false, error: "Unknown method" });
        var result = handler(params);
        if (result && typeof result.then === "function") {
          return stringify(addPending(function () { return result; }));
        }
        return stringify(Object.assign({ ok: true }, result || {}));
      } catch (error) {
        return stringify(errorResult(error));
      }
    },
  };
  window[GLOBAL_KEY] = api;
})();
