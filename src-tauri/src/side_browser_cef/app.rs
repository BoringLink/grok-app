//! 让 tao 的 `NSApplication` 子类能被 Chromium 使用。
//!
//! macOS 上的 CEF 要求应用对象实现 `CefAppProtocol`（`CrAppProtocol` +
//! `CrAppControlProtocol`）：Chromium 读 `isHandlingSendEvent`、写
//! `setHandlingSendEvent:`，用来判断自己是否已经处在一次 AppKit 事件派发之中，
//! cefclient 在 `-[NSApplication sendEvent:]` 前后维护这个标志位。
//!
//! tao 注册了自己的 `TaoApp` 子类并覆写 `sendEvent:`，它并不了解 CEF。这里不去替换
//! 应用对象（tao 的覆写负责设备事件队列与 Cmd+keyUp 修正），而是给 `TaoApp` 补上
//! 两个协议方法、包一层它现有的 `sendEvent:`，并声明协议一致性。
//!
//! 必须在主线程、事件循环创建之后、`cef::initialize` 之前调用。

use std::ffi::c_char;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use objc2::ffi::{
    class_addMethod, class_addProtocol, class_getInstanceMethod, class_replaceMethod,
    method_getImplementation, method_getTypeEncoding, objc_getProtocol,
};
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::sel;

static HANDLING_SEND_EVENT: AtomicBool = AtomicBool::new(false);
static ORIGINAL_SEND_EVENT: OnceLock<Imp> = OnceLock::new();

type SendEventFn = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject);

unsafe extern "C-unwind" fn is_handling_send_event(_this: *mut AnyObject, _sel: Sel) -> Bool {
    Bool::new(HANDLING_SEND_EVENT.load(Ordering::SeqCst))
}

unsafe extern "C-unwind" fn set_handling_send_event(_this: *mut AnyObject, _sel: Sel, value: Bool) {
    HANDLING_SEND_EVENT.store(value.as_bool(), Ordering::SeqCst);
}

unsafe extern "C-unwind" fn send_event(this: *mut AnyObject, sel: Sel, event: *mut AnyObject) {
    let previous = HANDLING_SEND_EVENT.swap(true, Ordering::SeqCst);
    if let Some(original) = ORIGINAL_SEND_EVENT.get() {
        let original: SendEventFn = unsafe { std::mem::transmute(*original) };
        unsafe { original(this, sel, event) };
    }
    HANDLING_SEND_EVENT.store(previous, Ordering::SeqCst);
}

/// 读取 AppKit 既有方法的类型编码，让 BOOL 的编码与平台一致
/// （arm64 是 `B`，x86_64 是 `c`），而不是靠猜。
unsafe fn encoding_of(cls: &AnyClass, sel: Sel) -> *const c_char {
    unsafe {
        let method = class_getInstanceMethod(cls as *const AnyClass as *mut AnyClass, sel);
        if method.is_null() {
            tracing::warn!(?sel, class = %cls.name().to_string_lossy(), "CEF: no method to copy encoding from");
            return std::ptr::null();
        }
        method_getTypeEncoding(method)
    }
}

/// 给 `TaoApp` 补协议方法并包住 `sendEvent:`。
pub fn install() {
    unsafe {
        let Some(cls) = AnyClass::get(c"TaoApp") else {
            tracing::warn!("CEF: tao application class TaoApp is not registered yet");
            return;
        };
        let cls_ptr = cls as *const AnyClass as *mut AnyClass;

        let Some(ns_view) = AnyClass::get(c"NSView") else {
            tracing::warn!("CEF: NSView class missing");
            return;
        };
        let bool_return = encoding_of(ns_view, sel!(isHidden));
        let bool_argument = encoding_of(ns_view, sel!(setHidden:));

        let added_query = class_addMethod(
            cls_ptr,
            sel!(isHandlingSendEvent),
            std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel) -> Bool, Imp>(
                is_handling_send_event,
            ),
            bool_return,
        );
        let added_setter = class_addMethod(
            cls_ptr,
            sel!(setHandlingSendEvent:),
            std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel, Bool), Imp>(
                set_handling_send_event,
            ),
            bool_argument,
        );

        let send_event_method = class_getInstanceMethod(cls_ptr, sel!(sendEvent:));
        if send_event_method.is_null() {
            tracing::warn!("CEF: TaoApp has no sendEvent:");
            return;
        }
        let send_event_types = method_getTypeEncoding(send_event_method);
        let Some(original) = method_getImplementation(send_event_method) else {
            tracing::warn!("CEF: sendEvent: has no implementation");
            return;
        };
        let _ = ORIGINAL_SEND_EVENT.set(original);
        class_replaceMethod(
            cls_ptr,
            sel!(sendEvent:),
            std::mem::transmute::<SendEventFn, Imp>(send_event),
            send_event_types,
        );

        tracing::info!(
            query_added = added_query.as_bool(),
            setter_added = added_setter.as_bool(),
            "CEF: patched TaoApp for Chromium event protocol"
        );
    }

    add_protocols();
}

/// Chromium 的 `ScopedSendingEvent` 看的是协议一致性，而不只是选择子是否有响应，
/// 所以协议也要声明到类上。
pub fn add_protocols() {
    for name in [c"CefAppProtocol", c"CrAppProtocol", c"CrAppControlProtocol"] {
        unsafe {
            let protocol = objc_getProtocol(name.as_ptr());
            if protocol.is_null() {
                // `CefAppProtocol` 在 `cef::initialize` 之前尚未注册到 runtime，
                // 初始化之后由调用方再调一次本函数补上。
                tracing::debug!(protocol = %name.to_string_lossy(), "CEF: protocol not registered in the runtime");
                continue;
            }
            let Some(cls) = AnyClass::get(c"TaoApp") else {
                return;
            };
            let added = class_addProtocol(cls as *const AnyClass as *mut AnyClass, protocol);
            tracing::debug!(
                protocol = %name.to_string_lossy(),
                added = added.as_bool(),
                "CEF: declared app protocol"
            );
        }
    }
}
