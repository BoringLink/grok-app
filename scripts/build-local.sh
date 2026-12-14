#!/usr/bin/env bash
# Local release-style builds for supported desktop targets.
#
# Usage:
#   ./scripts/build-local.sh                 # current machine (auto target)
#   ./scripts/build-local.sh mac             # current Mac CPU (arm64 / x86_64)
#   ./scripts/build-local.sh mac-arm         # Apple Silicon .app + .dmg
#   ./scripts/build-local.sh mac-intel       # Intel Mac .app + .dmg
#   ./scripts/build-local.sh win             # Windows NSIS (native or cargo-xwin)
#   ./scripts/build-local.sh linux           # Linux AppImage/deb/rpm (Linux host)
#   ./scripts/build-local.sh all-mac         # arm + intel (macOS only)
#   ./scripts/build-local.sh all             # mac-arm + mac-intel + win (macOS)
#   ./scripts/build-local.sh help
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

TARGET_ALIAS="${1:-host}"

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "error: missing command: $1" >&2
    exit 1
  }
}

# Homebrew LLVM (clang-cl) for cargo-xwin RC / C toolchain on Apple Silicon.
prepend_homebrew_llvm() {
  if [[ -d /opt/homebrew/opt/llvm/bin ]]; then
    export PATH="/opt/homebrew/opt/llvm/bin:$PATH"
  elif [[ -d /usr/local/opt/llvm/bin ]]; then
    export PATH="/usr/local/opt/llvm/bin:$PATH"
  fi
}

need_cmd pnpm
need_cmd rustc
need_cmd cargo

OS="$(uname -s)"
ARCH="$(uname -m)"

# Map host arch → Rust triple for "build for this machine".
host_mac_triple() {
  case "$ARCH" in
    arm64 | aarch64) echo "aarch64-apple-darwin" ;;
    x86_64) echo "x86_64-apple-darwin" ;;
    *)
      echo "error: unsupported Darwin arch: $ARCH" >&2
      exit 1
      ;;
  esac
}

list_artifacts() {
  local triple="$1"
  local base="src-tauri/target/${triple}/release/bundle"
  echo ""
  echo "-------- Artifacts ($triple) --------"
  if [[ ! -d "$base" ]]; then
    echo "(no bundle dir yet: $base)"
    return 0
  fi
  # Prefer concrete installers over raw trees.
  local found=0
  while IFS= read -r -d '' f; do
    found=1
    ls -lah "$f"
  done < <(find "$base" \( \
    -name '*.dmg' -o -name '*.app' -o -name '*-setup.exe' -o -name '*.AppImage' \
    -o -name '*.deb' -o -name '*.rpm' -o -name '*.msi' \
  \) -print0 2>/dev/null || true)
  if [[ "$found" -eq 0 ]]; then
    echo "Bundle root: $base"
    find "$base" -maxdepth 3 -type f 2>/dev/null | head -40 || true
  fi
  echo "Open folder: $ROOT/$base"
}

print_help() {
  cat <<'EOF'
Grok App — local platform builds

  pnpm build                 Current host default (same as: build-local.sh host)
  pnpm build:mac             This Mac only (Apple Silicon or Intel auto-detect)
  pnpm build:mac-arm         macOS aarch64-apple-darwin (.app + .dmg)
  pnpm build:mac-intel       macOS x86_64-apple-darwin (.app + .dmg)
  pnpm build:mac-all         Both Mac targets
  pnpm build:win             Windows x64 NSIS (cargo-xwin on Mac/Linux)
  pnpm build:linux           Linux x64 (must run on Linux)
  pnpm build:all             mac-arm + mac-intel + win (macOS host)

  ./scripts/build-local.sh [host|mac|mac-arm|mac-intel|win|linux|all-mac|all|help]

Apple Silicon install package (your machine):
  pnpm build:mac
  # → src-tauri/target/aarch64-apple-darwin/release/bundle/dmg/
  # → src-tauri/target/aarch64-apple-darwin/release/bundle/macos/Grok.app

First-time deps: pnpm install && pnpm setup:cross

macOS builds always bundle the CEF (Chromium) side-browser engine:
  python3 scripts/cef_fetch.py --target aarch64-apple-darwin   # → ~/.local/share/cef
  pnpm build:mac        # needs CEF_PATH (default ~/.local/share/cef), cmake, ninja
EOF
}

build_target() {
  local triple="$1"
  echo ""
  echo "======== Building target: $triple ========"
  rustup target add "$triple" >/dev/null 2>&1 || true
  # Frontend is built via beforeBuildCommand in tauri.conf.json
  if [[ "$OS" == "Darwin" ]]; then
    build_target_macos "$triple"
    return
  fi
  pnpm exec tauri build --target "$triple"
  list_artifacts "$triple"
}

# macOS 构建：侧浏览器只有 CEF（Chromium）引擎，没有开关。
#
#   pnpm build:mac
#   GROK_CEF_IDENTITY="Developer ID Application: …" pnpm build:mac
#
# 顺序固定：tauri 只产出 .app → 构建子进程 crate → 注入 framework/helper 并由内到外签名 →
# 公证 + dmg + updater 归档。dmg 与 .app.tar.gz 必须在注入之后做，`tauri build` 自己打的包不带 CEF。
build_target_macos() {
  local triple="$1"
  local expected_platform="macosarm64"
  [[ "$triple" == "x86_64-apple-darwin" ]] && expected_platform="macosx64"

  need_cmd cmake
  need_cmd ninja
  export CEF_PATH="${CEF_PATH:-$HOME/.local/share/cef}"
  if [[ ! -d "$CEF_PATH" ]]; then
    echo "error: CEF distribution not found at CEF_PATH=$CEF_PATH (see docs/BUILD.md)" >&2
    echo "       fetch it: python3 scripts/cef_fetch.py --target $triple --dest \"\$CEF_PATH\"" >&2
    exit 1
  fi
  if [[ -f "$CEF_PATH/archive.json" ]] && ! grep -q "_${expected_platform}_" "$CEF_PATH/archive.json"; then
    echo "error: CEF_PATH=$CEF_PATH is not the $expected_platform distribution needed by $triple" >&2
    echo "       fetch it: python3 scripts/cef_fetch.py --target $triple --dest \"\$CEF_PATH\"" >&2
    exit 1
  fi

  local tauri_args=(--target "$triple" --bundles app)
  # CI 发布时带 updater 配置（createUpdaterArtifacts + pubkey/endpoint）。
  [[ -n "${GROK_TAURI_CONFIG:-}" ]] && tauri_args+=(--config "$GROK_TAURI_CONFIG")
  # Tauri 自己的签名 / 公证发生在注入之前，产出的包会被丢弃，所以把 Apple 凭据从 tauri build
  # 的环境里摘掉；签名与公证交给 cef-bundle.sh + macos-package.sh。
  env -u APPLE_CERTIFICATE -u APPLE_CERTIFICATE_PASSWORD -u APPLE_SIGNING_IDENTITY -u APPLE_TEAM_ID \
    -u APPLE_API_KEY -u APPLE_API_KEY_P8 -u APPLE_API_KEY_PATH -u APPLE_API_ISSUER \
    -u APPLE_ID -u APPLE_PASSWORD \
    pnpm exec tauri build "${tauri_args[@]}"

  # CEF 子进程是独立 crate，必须单独构建一次。
  cargo build --release --manifest-path src-tauri/cef-helper/Cargo.toml --target "$triple"

  local app="src-tauri/target/$triple/release/bundle/macos/Grok.app"
  local arch="aarch64"
  [[ "$triple" == "x86_64-apple-darwin" ]] && arch="x64"
  scripts/cef-bundle.sh --app "$app" --identity "${GROK_CEF_IDENTITY:--}"
  scripts/macos-package.sh --app "$app" --arch "$arch"
  list_artifacts "$triple"
}

# Windows: on Darwin/Linux use Tauri + cargo-xwin runner (NSIS installer).
# On Windows host, native MSVC toolchain (no runner).
build_windows() {
  local triple="x86_64-pc-windows-msvc"
  echo ""
  echo "======== Building target: $triple ========"
  rustup target add "$triple" >/dev/null 2>&1 || true

  if [[ "$OS" == "Darwin" ]] || [[ "$OS" == "Linux" ]]; then
    prepend_homebrew_llvm
    need_cmd cargo-xwin
    if ! command -v makensis >/dev/null 2>&1; then
      echo "error: makensis not found (NSIS installer)." >&2
      echo "       macOS: brew install makensis" >&2
      echo "       Then re-run: pnpm setup:cross && ./scripts/build-local.sh win" >&2
      exit 1
    fi
    if ! command -v clang-cl >/dev/null 2>&1; then
      echo "warn: clang-cl not on PATH — install brew llvm and ensure PATH includes it" >&2
      echo "      brew install llvm && export PATH=\"\$(brew --prefix llvm)/bin:\$PATH\"" >&2
    fi
    echo "Using runner: cargo-xwin (cross-compile from $OS)"
    # Official Tauri path: https://v2.tauri.app/distribute/windows-installer/
    pnpm exec tauri build --runner cargo-xwin --target "$triple"
  else
    echo "Using native Windows MSVC toolchain"
    pnpm exec tauri build --target "$triple"
  fi

  list_artifacts "$triple"
}

case "$TARGET_ALIAS" in
  help | -h | --help)
    print_help
    exit 0
    ;;
  host | "")
    if [[ "$OS" == "Darwin" ]]; then
      triple="$(host_mac_triple)"
      echo "======== Building for this Mac ($ARCH → $triple) ========"
      build_target "$triple"
    else
      echo "======== Building host default ========"
      pnpm exec tauri build
      # Host default without --target often lands under target/release/bundle
      if [[ -d src-tauri/target/release/bundle ]]; then
        echo "Artifacts under: src-tauri/target/release/bundle/"
        find src-tauri/target/release/bundle \( -name '*.dmg' -o -name '*.app' -o -name '*.AppImage' -o -name '*.deb' -o -name '*-setup.exe' \) -exec ls -lah {} \; 2>/dev/null || true
      fi
    fi
    ;;
  mac | mac-current | current-mac | this-mac)
    if [[ "$OS" != "Darwin" ]]; then
      echo "error: mac builds require macOS" >&2
      exit 1
    fi
    triple="$(host_mac_triple)"
    echo "======== Building for this Mac ($ARCH → $triple) ========"
    build_target "$triple"
    ;;
  mac-arm | mac-arm64 | aarch64 | aarch64-apple-darwin)
    if [[ "$OS" != "Darwin" ]]; then
      echo "error: mac-arm builds require macOS" >&2
      exit 1
    fi
    build_target "aarch64-apple-darwin"
    ;;
  mac-intel | mac-x64 | x86_64-apple-darwin)
    if [[ "$OS" != "Darwin" ]]; then
      echo "error: mac-intel builds require macOS" >&2
      exit 1
    fi
    build_target "x86_64-apple-darwin"
    ;;
  win | windows | x86_64-pc-windows-msvc)
    build_windows
    ;;
  linux | x86_64-unknown-linux-gnu)
    if [[ "$OS" != "Linux" ]]; then
      echo "error: linux builds require a Linux host (or CI ubuntu-latest)" >&2
      echo "       deps: libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf" >&2
      exit 1
    fi
    build_target "x86_64-unknown-linux-gnu"
    ;;
  all-mac)
    if [[ "$OS" != "Darwin" ]]; then
      echo "error: all-mac requires macOS" >&2
      exit 1
    fi
    build_target "aarch64-apple-darwin"
    build_target "x86_64-apple-darwin"
    ;;
  all)
    if [[ "$OS" != "Darwin" ]]; then
      echo "error: 'all' (mac + win cross) requires macOS currently" >&2
      exit 1
    fi
    build_target "aarch64-apple-darwin"
    build_target "x86_64-apple-darwin"
    build_windows
    ;;
  *)
    print_help >&2
    echo "" >&2
    echo "error: unknown target: $TARGET_ALIAS" >&2
    exit 1
    ;;
esac
