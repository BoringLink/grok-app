//! 进程内 DevTools 协议通道。
//!
//! `CefBrowserHost::execute_dev_tools_method` + `CefDevToolsMessageObserver` 可以在
//! **不打开 DevTools 前端、不开远程调试端口**的前提下直接走 DevTools 协议（CEF 头文件
//! 明确说明这一点）。宿主用它补齐 `CefFrame::execute_java_script` 拿不到的东西：
//! eval 的返回值、整页截图、清 cookie。
//!
//! 消息 id 由宿主自己分配并在发送前登记，因此结果回调不会因为竞态丢失；所有回调都在
//! 浏览器进程的 UI 线程上，发送方也在 UI 线程上执行。

use std::collections::HashMap;
use std::os::raw::c_int;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use cef::*;
use serde_json::Value;

type Pending = Sender<Result<Value, String>>;

static PENDING: LazyLock<Mutex<HashMap<(i32, i32), Pending>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_MESSAGE_ID: AtomicI32 = AtomicI32::new(1);

wrap_dev_tools_message_observer! {
    struct EngineDevToolsObserver {}

    impl DevToolsMessageObserver {
        fn on_dev_tools_method_result(
            &self,
            browser: Option<&mut Browser>,
            message_id: ::std::os::raw::c_int,
            success: ::std::os::raw::c_int,
            result: Option<&[u8]>,
        ) {
            let Some(browser) = browser else {
                return;
            };
            resolve(browser.identifier(), message_id, success != 0, result);
        }

        fn on_dev_tools_agent_detached(&self, browser: Option<&mut Browser>) {
            let Some(browser) = browser else {
                return;
            };
            fail_all(browser.identifier(), "devtools agent detached");
        }
    }
}

/// 给一个浏览器挂上结果观察者。返回的 `Registration` 必须与浏览器同生命周期保存，
/// 否则回调会被注销。
pub fn attach(host: &BrowserHost) -> Option<Registration> {
    host.add_dev_tools_message_observer(Some(&mut EngineDevToolsObserver::new()))
}

/// 发送一次 `Runtime.evaluate` 并把结果（`result` 字典）交回 `tx`。
///
/// `user_gesture` 只在宿主替用户动手（Agent 的 `act`）时为 true：它让页面获得一次
/// 用户激活，弹窗 / 下载这些手势门槛因此和用户亲手点的一致。查询类调用（`info` /
/// `snapshot` / `eval` / `poll`）不带手势，语义与 wry 引擎「eval 不等于手动动作」一致。
pub fn evaluate(
    host: &BrowserHost,
    browser_id: i32,
    expression: &str,
    user_gesture: bool,
    tx: Pending,
) -> Result<(), String> {
    let mut params = dictionary_value_create()
        .ok_or_else(|| "could not allocate devtools params".to_string())?;
    params.set_string(
        Some(&CefString::from("expression")),
        Some(&CefString::from(expression)),
    );
    params.set_bool(Some(&CefString::from("returnByValue")), 1);
    params.set_bool(Some(&CefString::from("awaitPromise")), 1);
    params.set_bool(Some(&CefString::from("userGesture")), user_gesture as c_int);
    send(host, browser_id, "Runtime.evaluate", Some(&mut params), tx)
}

/// 发送一次 `Page.captureScreenshot`（PNG）。
pub fn capture_screenshot(host: &BrowserHost, browser_id: i32, tx: Pending) -> Result<(), String> {
    let mut params = dictionary_value_create()
        .ok_or_else(|| "could not allocate devtools params".to_string())?;
    params.set_string(
        Some(&CefString::from("format")),
        Some(&CefString::from("png")),
    );
    send(
        host,
        browser_id,
        "Page.captureScreenshot",
        Some(&mut params),
        tx,
    )
}

/// 发送一次 `Network.clearBrowserCookies`。
pub fn clear_cookies(host: &BrowserHost, browser_id: i32, tx: Pending) -> Result<(), String> {
    send(host, browser_id, "Network.clearBrowserCookies", None, tx)
}

/// 等待结果；`timeout_message` 是调用方语义上的超时文案（eval 路径要求 `eval timeout`）。
pub fn wait(
    rx: Receiver<Result<Value, String>>,
    timeout: Duration,
    timeout_message: &str,
) -> Result<Value, String> {
    rx.recv_timeout(timeout)
        .map_err(|_| timeout_message.to_string())?
}

/// `Runtime.evaluate` 的 `result` 字典 → 与 wry `eval_with_callback` 一致的 JSON 文本：
/// 成功时是返回值的 JSON 序列化，脚本抛错时是 `Err`。
pub fn eval_result_to_string(result: &Value) -> Result<String, String> {
    if let Some(exception) = result.get("exceptionDetails") {
        let description = exception
            .get("exception")
            .and_then(|value| value.get("description"))
            .and_then(Value::as_str)
            .or_else(|| exception.get("text").and_then(Value::as_str))
            .unwrap_or("script exception");
        return Err(format!("eval exception: {description}"));
    }
    let Some(inner) = result.get("result") else {
        return Ok("null".to_string());
    };
    match inner.get("value") {
        Some(value) => {
            serde_json::to_string(value).map_err(|error| format!("eval result: {error}"))
        }
        // undefined / function / symbol 没有可序列化的值。
        None => Ok("null".to_string()),
    }
}

fn send(
    host: &BrowserHost,
    browser_id: i32,
    method: &str,
    params: Option<&mut DictionaryValue>,
    tx: Pending,
) -> Result<(), String> {
    let message_id = NEXT_MESSAGE_ID.fetch_add(1, Ordering::Relaxed);
    let key = (browser_id, message_id);
    PENDING
        .lock()
        .map_err(|_| "devtools pending map is poisoned".to_string())?
        .insert(key, tx);

    let assigned =
        host.execute_dev_tools_method(message_id, Some(&CefString::from(method)), params);
    if assigned == 0 {
        remove(key);
        return Err(format!("devtools method {method} was rejected"));
    }
    Ok(())
}

fn resolve(browser_id: i32, message_id: i32, success: bool, result: Option<&[u8]>) {
    let Some(tx) = remove((browser_id, message_id)) else {
        return;
    };
    let raw = result
        .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
        .unwrap_or_default();
    let outcome = if !success {
        Err(format!("devtools method failed: {raw}"))
    } else {
        // 成功响应解析不出来就是协议错误，不能伪装成 `null` 让调用方继续。
        serde_json::from_str(&raw)
            .map_err(|error| format!("devtools result is not valid JSON ({error}): {raw}"))
    };
    let _ = tx.send(outcome);
}

fn fail_all(browser_id: i32, reason: &str) {
    let Ok(mut pending) = PENDING.lock() else {
        return;
    };
    let keys: Vec<(i32, i32)> = pending
        .keys()
        .filter(|(id, _)| *id == browser_id)
        .copied()
        .collect();
    for key in keys {
        if let Some(tx) = pending.remove(&key) {
            let _ = tx.send(Err(reason.to_string()));
        }
    }
}

fn remove(key: (i32, i32)) -> Option<Pending> {
    PENDING
        .lock()
        .ok()
        .and_then(|mut pending| pending.remove(&key))
}
