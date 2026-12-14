#!/usr/bin/env bash
# Cargo runner for `tauri dev` (see scripts/dev-isolated.mjs).
#
# The side browser on macOS is CEF, and CEF only resolves its framework, ICU data and helper
# apps inside a real `.app` bundle. So instead of running `target/debug/grok-app` bare, copy it
# into a staged bundle, inject the framework + helpers with the same script the release build
# uses, and launch from there. Dev and release therefore run the same engine and the same
# bundle layout.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
BINARY="${1:?usage: cef-dev-run.sh <binary> [args...]}"
shift

# Only the app binary needs the bundle; `cargo test` / benches run as-is.
if [[ "$(basename "$BINARY")" != "grok-app" ]]; then
  exec "$BINARY" "$@"
fi

CEF_PATH="${CEF_PATH:-$HOME/.local/share/cef}"
APP="$ROOT/src-tauri/target/cef-dev/Grok Dev.app"
HELPER="$ROOT/src-tauri/cef-helper/target/debug/grok-app-cef-helper"
APP_EXECUTABLE="grok-app"
APP_IDENTIFIER="com.grokapp.desktop.dev"

[[ -x "$HELPER" ]] || cargo build --manifest-path "$ROOT/src-tauri/cef-helper/Cargo.toml" >&2

mkdir -p "$APP/Contents/MacOS"
cp -f "$BINARY" "$APP/Contents/MacOS/$APP_EXECUTABLE"
python3 - "$APP/Contents/Info.plist" "$APP_IDENTIFIER" "$APP_EXECUTABLE" <<'PY'
import plistlib
import sys

plist_path, bundle_identifier, executable = sys.argv[1:]
info = {
    "CFBundleExecutable": executable,
    "CFBundleIdentifier": bundle_identifier,
    "CFBundleName": "Grok Dev",
    "CFBundlePackageType": "APPL",
    "LSMinimumSystemVersion": "11.0",
}
with open(plist_path, "wb") as plist_file:
    plistlib.dump(info, plist_file, fmt=plistlib.FMT_XML, sort_keys=True)
PY

BUNDLE_ARGS=(--app "$APP" --helper "$HELPER" --cef-path "$CEF_PATH")
# Signing a 200 MB debug binary on every rebuild costs seconds; GROK_CEF_DEV_SIGN=1 turns the
# inside-out ad-hoc signature back on when a flow needs it (notarization never applies here).
if [[ "${GROK_CEF_DEV_SIGN:-0}" != "1" ]]; then
  BUNDLE_ARGS+=(--no-sign)
fi
"$ROOT/scripts/cef-bundle.sh" "${BUNDLE_ARGS[@]}" >&2

exec "$APP/Contents/MacOS/$APP_EXECUTABLE" "$@"
