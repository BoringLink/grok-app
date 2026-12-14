//! CEF 外部消息泵（macOS）。
//!
//! 移植自 `tauri-apps/tauri` `crates/tauri-runtime-cef/src/external_message_pump`
//! （Copyright 2019-2024 Tauri Programme within The Commons Conservancy，
//! Apache-2.0 OR MIT），其上游是 cefclient 的 `main_message_loop_external_pump`。
//!
//! 打开 `cef::Settings::external_message_pump` 后 CEF 不再自跑消息循环，而是通过
//! `OnScheduleMessagePumpWork(delay)` 让宿主调用 `cef::do_message_loop_work()`。
//! 这里用 `NSTimer` 挂 common 与 event-tracking 两种 run-loop 模式，保证 AppKit
//! 在菜单 / 页面右键菜单这类 nested tracking loop 里时 CEF 仍然继续绘制与处理 IPC。

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, Weak,
};

use objc2::{define_class, msg_send, rc::Retained, sel, AnyThread, DefinedClass};
use objc2_app_kit::NSEventTrackingRunLoopMode;
use objc2_foundation::{
    NSNumber, NSObject, NSObjectNSThreadPerformAdditions, NSObjectProtocol, NSRunLoop,
    NSRunLoopCommonModes, NSThread, NSTimer,
};

/// 定时器延迟占位值，刻意保持 32 位以兼容平台 API。
const K_TIMER_DELAY_PLACEHOLDER: i64 = i32::MAX as i64;

/// 两次 `do_message_loop_work()` 之间愿意等待的上限（30fps）。
const K_MAX_TIMER_DELAY: i64 = 1000 / 30;

/// 外部消息泵句柄。克隆共享同一份状态；最后一个克隆释放时才释放平台资源。
#[derive(Clone)]
pub struct CefExternalPump {
    state: Arc<PumpState>,
}

impl CefExternalPump {
    pub fn new() -> Self {
        let state = Arc::new_cyclic(|weak| PumpState {
            is_active: AtomicBool::new(false),
            reentrancy_detected: AtomicBool::new(false),
            platform: Mutex::new(PlatformPump::new(weak.clone())),
        });

        Self { state }
    }

    /// CEF 的 `OnScheduleMessagePumpWork` 回调，可能在任意线程。
    pub fn on_schedule_message_pump_work(&self, delay_ms: i64) {
        self.state.on_schedule_message_pump_work(delay_ms);
    }

    /// 显式驱动一次，用于宿主事件循环启动前。必须在创建泵的线程上调用。
    pub fn do_work(&self) {
        self.state.do_work();
    }
}

impl Default for CefExternalPump {
    fn default() -> Self {
        Self::new()
    }
}

struct PumpState {
    is_active: AtomicBool,
    reentrancy_detected: AtomicBool,
    platform: Mutex<PlatformPump>,
}

impl PumpState {
    /// 把调度请求投递回宿主线程，由平台后端负责送达，再落到
    /// [`Self::on_schedule_work`]。
    fn on_schedule_message_pump_work(&self, delay_ms: i64) {
        if let Ok(mut platform) = self.platform.lock() {
            platform.on_schedule_message_pump_work(delay_ms);
        }
    }

    /// 在宿主线程上执行，调度请求送达后调用。
    fn on_schedule_work(&self, mut delay_ms: i64) {
        {
            let Ok(mut platform) = self.platform.lock() else {
                return;
            };

            if delay_ms == K_TIMER_DELAY_PLACEHOLDER && platform.is_timer_pending() {
                // 已有定时器在排队时，不要再塞一个最大延迟的定时器。
                return;
            }

            platform.kill_timer();
        }

        if delay_ms <= 0 {
            self.do_work();
        } else if let Ok(mut platform) = self.platform.lock() {
            if delay_ms > K_MAX_TIMER_DELAY {
                delay_ms = K_MAX_TIMER_DELAY;
            }

            platform.set_timer(delay_ms);
        }
    }

    /// 平台定时器触发（宿主线程）。
    fn on_timer_timeout(&self) {
        if let Ok(mut platform) = self.platform.lock() {
            platform.kill_timer();
        }
        self.do_work();
    }

    fn do_work(&self) {
        let was_reentrant = self.perform_message_loop_work();
        if was_reentrant {
            // 尽快执行剩余工作。
            self.on_schedule_message_pump_work(0);
        } else if !self.is_timer_pending() {
            // 排一个最大延迟的定时器兜底；若已有定时器在飞，
            // `on_schedule_work` 会丢弃它。
            self.on_schedule_message_pump_work(K_TIMER_DELAY_PLACEHOLDER);
        }
    }

    fn is_timer_pending(&self) -> bool {
        self.platform
            .lock()
            .map(|platform| platform.is_timer_pending())
            .unwrap_or(true)
    }

    fn perform_message_loop_work(&self) -> bool {
        if self.is_active.load(Ordering::SeqCst) {
            // `do_message_loop_work()` 期间的回调（绘制 / IPC）可能再次触发本方法。
            // 检测到重入时把这次调用重新投递到宿主线程，避免丢活。
            self.reentrancy_detected.store(true, Ordering::SeqCst);
            return false;
        }

        self.reentrancy_detected.store(false, Ordering::SeqCst);

        self.is_active.store(true, Ordering::SeqCst);
        cef::do_message_loop_work();
        self.is_active.store(false, Ordering::SeqCst);

        self.reentrancy_detected.load(Ordering::SeqCst)
    }
}

// 宿主线程上的事件回调对象。
define_class! {
    #[unsafe(super(NSObject))]
    #[ivars = Weak<PumpState>]
    struct EventHandler;

    impl EventHandler {
        #[unsafe(method(scheduleWork:))]
        fn handle_schedule_work(&self, delay_ms: &NSNumber) {
            let Some(state) = self.ivars().upgrade() else {
                return;
            };
            state.on_schedule_work(delay_ms.as_i64());
        }

        #[unsafe(method(timerTimeout:))]
        fn handle_timer_timeout(&self, _: &NSTimer) {
            let Some(state) = self.ivars().upgrade() else {
                return;
            };
            state.on_timer_timeout();
        }
    }

    unsafe impl NSObjectProtocol for EventHandler {}
}

impl EventHandler {
    fn new(state: Weak<PumpState>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(state);
        unsafe { msg_send![super(this), init] }
    }
}

struct PlatformPump {
    // 运行事件回调的宿主线程。
    owner_thread: Retained<NSThread>,

    // 宿主线程上的事件回调对象。
    event_handler: Retained<EventHandler>,

    // 待触发的定时器。
    timer: Option<Retained<NSTimer>>,
}

// SAFETY: 宿主线程与定时器只在创建泵的 AppKit 线程上被触碰；
// `on_schedule_message_pump_work` 会先切回该线程再使用。
unsafe impl Send for PlatformPump {}

impl PlatformPump {
    fn new(state: Weak<PumpState>) -> Self {
        Self {
            owner_thread: NSThread::currentThread(),
            event_handler: EventHandler::new(state),
            timer: None,
        }
    }

    fn on_schedule_message_pump_work(&mut self, delay_ms: i64) {
        // 可能在任意线程被调用。
        let delay_ms = NSNumber::new_i32(delay_ms as i32);
        unsafe {
            self.event_handler
                .performSelector_onThread_withObject_waitUntilDone(
                    sel!(scheduleWork:),
                    &self.owner_thread,
                    Some(&delay_ms),
                    false,
                );
        }
    }

    fn set_timer(&mut self, delay_ms: i64) {
        debug_assert!(delay_ms > 0);
        debug_assert!(self.timer.is_none());

        let timer = unsafe {
            NSTimer::timerWithTimeInterval_target_selector_userInfo_repeats(
                delay_ms as f64 / 1000.0,
                &self.event_handler,
                sel!(timerTimeout:),
                None,
                false,
            )
        };

        // 同时挂 default 与 tracking 模式。
        let run_loop = NSRunLoop::currentRunLoop();
        unsafe {
            run_loop.addTimer_forMode(&timer, NSRunLoopCommonModes);
            run_loop.addTimer_forMode(&timer, NSEventTrackingRunLoopMode);
        }

        self.timer = Some(timer);
    }

    fn kill_timer(&mut self) {
        if let Some(timer) = self.timer.take() {
            timer.invalidate();
        }
    }

    fn is_timer_pending(&self) -> bool {
        self.timer.is_some()
    }
}
