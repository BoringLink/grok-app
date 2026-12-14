//! CEF 子进程（renderer / GPU / utility / plugin / alerts）。
//!
//! 与 cef-rs 的 `cefsimple_helper` 同构，另外在渲染进程里把页面内运行时
//! （`scripts/side-browser-runtime.js`）注入每个主 frame 的 V8 context：
//! wry 引擎用 initialization script 做的事，CEF 这边由渲染进程在
//! `on_context_created` 做，早于页面自己的脚本，因此 console / network 钩子
//! 能覆盖页面最早期的行为。

use cef::*;

/// 页面内运行时（snapshot / act / eval / 拾取），与 wry 引擎注入的是同一份。
const RUNTIME_JS: &str = include_str!("../../../scripts/side-browser-runtime.js");

wrap_render_process_handler! {
    struct HelperRenderProcessHandler {}

    impl RenderProcessHandler {
        fn on_context_created(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _context: Option<&mut V8Context>,
        ) {
            let Some(frame) = frame else {
                return;
            };
            if frame.is_main() == 0 {
                return;
            }
            frame.execute_java_script(
                Some(&CefString::from(RUNTIME_JS)),
                Some(&CefString::from("grok://side-browser-runtime")),
                0,
            );
        }
    }
}

wrap_app! {
    struct HelperApp {}

    impl App {
        fn render_process_handler(&self) -> Option<RenderProcessHandler> {
            Some(HelperRenderProcessHandler::new())
        }
    }
}

fn main() {
    let args = cef::args::Args::new();

    // Chromium 渲染进程沙箱：保留（调试用浏览器授予的是页面权限，不是去掉沙箱）。
    let _sandbox = {
        let mut sandbox = cef::sandbox::Sandbox::new();
        sandbox.initialize(args.as_main_args());
        sandbox
    };

    let _loader = {
        let loader = cef::library_loader::LibraryLoader::new(
            &std::env::current_exe().expect("current executable"),
            true,
        );
        assert!(loader.load(), "failed to load Chromium Embedded Framework");
        loader
    };

    let _ = cef::api_hash(cef::sys::CEF_API_VERSION_LAST, 0);

    let mut app = HelperApp::new();
    cef::execute_process(
        Some(args.as_main_args()),
        Some(&mut app),
        std::ptr::null_mut(),
    );
}
