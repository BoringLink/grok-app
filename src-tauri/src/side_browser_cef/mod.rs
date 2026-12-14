//! 侧浏览器 CEF（Chromium）引擎——macOS 上的唯一引擎。
//!
//! 宿主命令面在 `crate::side_browser_host`，引擎入口函数签名一一对应。引擎没就绪时
//! （框架缺失 / 初始化失败）`require_ready()` 返回明确错误，宿主原样透出给前端；macOS
//! 没有第二套引擎可以回退。背景与取舍见 `docs/adr/0008-side-browser-cef.md`。
//!
//! 线程约定：CEF 对象不是 `Send`，本模块的引擎状态全在主线程（AppKit）上。
//! 对外的函数自己把工作派发回主线程，调用方可以在任意线程调用；只有
//! `eval` / `call` / `snapshot` / `screenshot` / `clear_cookies` 这类要等
//! DevTools 结果的函数必须在非主线程调用（与 wry 版 `eval` 的约束一致）。

mod app;
mod devtools;
mod imp;
mod pump;

pub use imp::*;
