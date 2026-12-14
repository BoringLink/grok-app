fn main() {
    // Windows test STATUS_ENTRYPOINT_NOT_FOUND fix lives in CI (post-link mt.exe
    // Common Controls v6 on the test harness). Do NOT add /MANIFESTINPUT here:
    // tauri_build already embeds a Windows app manifest; a second one fails
    // link with CVT1100 "duplicate resource" (v0.1.9 release).

    println!("cargo:rerun-if-env-changed=GROK_UPDATER_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=GROK_UPDATER_ENDPOINT");
    println!("cargo:rerun-if-env-changed=CEF_PATH");
    println!("cargo:rustc-check-cfg=cfg(grok_updater_enabled)");

    // macOS 侧浏览器只有 CEF 引擎：cef-dll-sys 在 CEF_PATH 缺失时会在构建期联网下载整个
    // 分发包，这里直接失败，把「怎么配」说清楚。分发目录见 docs/BUILD.md。
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let cef_path = std::env::var("CEF_PATH").unwrap_or_default();
        let framework =
            std::path::Path::new(&cef_path).join("Chromium Embedded Framework.framework");
        if cef_path.trim().is_empty() || !framework.exists() {
            panic!(
                "macOS builds need CEF_PATH to point at a CEF distribution \
                 (missing {framework:?}); see docs/BUILD.md"
            );
        }
    }

    // Release CI injects both env vars so registration is allowed at runtime.
    // Local `tauri dev` leaves env unset → plugin crate is linked for ACL only,
    // never registered.
    let updater_public_key = std::env::var("GROK_UPDATER_PUBLIC_KEY")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let updater_endpoint = std::env::var("GROK_UPDATER_ENDPOINT")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    if let (Some(_key), Some(endpoint)) = (updater_public_key, updater_endpoint) {
        println!("cargo:rustc-cfg=grok_updater_enabled");
        // Expose non-secret endpoint URL to `option_env!` / status DTO.
        println!("cargo:rustc-env=GROK_UPDATER_ENDPOINT={endpoint}");
    }

    tauri_build::build()
}
