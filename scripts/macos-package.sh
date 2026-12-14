#!/usr/bin/env bash
# macOS 打包：公证 + staple + dmg + updater 归档。
#
# 必须晚于 `scripts/cef-bundle.sh` 运行：CEF framework 与五个 helper app 注入并签名之后，
# 这里产出的每一个产物（dmg / .app.tar.gz）才是完整可用的应用。`tauri build` 自己生成的
# dmg 与 updater 归档是在注入之前打的，必须丢弃并在这里重建。
#
# Usage:
#   scripts/macos-package.sh --app <Grok.app> --arch <aarch64|x64> [--version <x.y.z>] [--bundle-dir <dir>]
#
# 环境变量：
#   GROK_CEF_IDENTITY            签名身份（默认 "-"）；ad-hoc 时跳过公证
#   APPLE_API_KEY_PATH / APPLE_API_KEY / APPLE_API_ISSUER   App Store Connect API key 公证凭据
#   APPLE_ID / APPLE_PASSWORD / APPLE_TEAM_ID               Apple ID 公证凭据
#   TAURI_SIGNING_PRIVATE_KEY / TAURI_SIGNING_PRIVATE_KEY_PASSWORD   updater 归档签名
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
APP_INPUT=""
ARCH=""
VERSION=""
BUNDLE_DIR=""
IDENTITY="${GROK_CEF_IDENTITY:--}"
NOTARIZE="${GROK_MACOS_NOTARIZE:-auto}"
CREDENTIAL_ARGS=()

usage() {
  cat <<'USAGE'
Usage: scripts/macos-package.sh --app <path/to/Grok.app> --arch <aarch64|x64> [--version <x.y.z>] [--bundle-dir <dir>] [--notarize auto|always|never]
USAGE
}

fail() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

while (($#)); do
  case "$1" in
    --app|--arch|--version|--bundle-dir|--notarize)
      (($# >= 2)) || { usage >&2; fail "missing value for $1"; }
      case "$1" in
        --app) APP_INPUT="$2" ;;
        --arch) ARCH="$2" ;;
        --version) VERSION="$2" ;;
        --bundle-dir) BUNDLE_DIR="$2" ;;
        --notarize) NOTARIZE="$2" ;;
      esac
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "unknown option: $1"
      ;;
  esac
done

[[ -n "$APP_INPUT" ]] || { usage >&2; fail "--app is required"; }
[[ "$ARCH" == "aarch64" || "$ARCH" == "x64" ]] || { usage >&2; fail "--arch must be aarch64 or x64"; }
[[ "$(uname -s)" == "Darwin" ]] || fail "macOS packaging requires a macOS host"

APP_INPUT="${APP_INPUT%/}"
[[ -d "$APP_INPUT" ]] || fail "app bundle not found: $APP_INPUT"
APP_PATH="$(cd "$(dirname "$APP_INPUT")" && pwd -P)/$(basename "$APP_INPUT")"
APP_NAME="$(basename "$APP_PATH")"
APP_PARENT="$(dirname "$APP_PATH")"

if [[ -z "$VERSION" ]]; then
  VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT/package.json")"
fi

if [[ -z "$BUNDLE_DIR" ]]; then
  # <bundle>/macos/Grok.app → <bundle>
  BUNDLE_DIR="$(dirname "$APP_PARENT")"
fi
mkdir -p "$BUNDLE_DIR/dmg" "$BUNDLE_DIR/macos"

FRAMEWORK_REL="$APP_NAME/Contents/Frameworks/Chromium Embedded Framework.framework"
[[ -d "$APP_PARENT/$FRAMEWORK_REL" ]] || fail "CEF framework missing in $APP_PATH — run scripts/cef-bundle.sh first"
count_helpers() {
  find "$1/Contents/Frameworks" -maxdepth 1 -name '*.app' | wc -l | tr -d ' '
}
[[ "$(count_helpers "$APP_PATH")" == "5" ]] || fail "expected 5 CEF helper apps in $APP_PATH, found $(count_helpers "$APP_PATH")"

codesign --verify --deep --strict "$APP_PATH" || fail "code signature verification failed: $APP_PATH"

# 填充 notarytool 凭据；没有任何凭据时返回非零。
load_credentials() {
  CREDENTIAL_ARGS=()
  if [[ -n "${APPLE_API_KEY_PATH:-}" && -n "${APPLE_API_KEY:-}" && -n "${APPLE_API_ISSUER:-}" ]]; then
    CREDENTIAL_ARGS=(--key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" --issuer "$APPLE_API_ISSUER")
  elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
    CREDENTIAL_ARGS=(--apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID")
  else
    return 1
  fi
}

# auto：ad-hoc 签名没有 Developer ID，公证没有意义；有凭据才公证。
NOTARIZE_ENABLED=0
case "$NOTARIZE" in
  never) NOTARIZE_ENABLED=0 ;;
  always) NOTARIZE_ENABLED=1 ;;
  auto)
    if load_credentials && [[ "$IDENTITY" != "-" ]]; then
      NOTARIZE_ENABLED=1
    fi
    ;;
  *) fail "--notarize must be auto, always or never" ;;
esac
if ((NOTARIZE_ENABLED)); then
  load_credentials || fail "notarization requested but no Apple credentials are set"
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/macos-package.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

submit_notarization() {
  local target="$1" label="$2"
  local response status id
  if ! response="$(xcrun notarytool submit "$target" "${CREDENTIAL_ARGS[@]}" --wait --output-format json 2>"$WORK_DIR/notarytool.err")"; then
    cat "$WORK_DIR/notarytool.err" >&2
    fail "notarization submission failed for $label"
  fi
  status="$(printf '%s' "$response" | python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("status", ""))
except Exception:
    print("")')"
  id="$(printf '%s' "$response" | python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("id", ""))
except Exception:
    print("")')"
  if [[ "$status" != "Accepted" ]]; then
    echo "notarization status: ${status:-unknown}" >&2
    if [[ -n "$id" ]]; then
      xcrun notarytool log "$id" "${CREDENTIAL_ARGS[@]}" >&2 || true
    fi
    fail "notarization rejected for $label"
  fi
  echo "notarization accepted: $label"
}

# 1) 公证 .app：updater 归档要带着 stapled ticket 一起发出去。
if ((NOTARIZE_ENABLED)); then
  APP_ZIP="$WORK_DIR/$APP_NAME.zip"
  ditto -c -k --keepParent "$APP_PATH" "$APP_ZIP"
  submit_notarization "$APP_ZIP" "$APP_NAME"
  xcrun stapler staple "$APP_PATH" >/dev/null
  xcrun stapler validate "$APP_PATH" >/dev/null || fail "stapled ticket missing on $APP_PATH"
  spctl --assess --type exec --verbose=2 "$APP_PATH" || fail "Gatekeeper assessment failed for $APP_PATH"
else
  echo "warn: notarization skipped (identity=$IDENTITY, credentials=$(load_credentials && echo present || echo missing))" >&2
fi

# 2) dmg：从签名（并已 staple）的 app 现场制作，保证包内带 CEF。
STAGE="$WORK_DIR/dmg-stage"
mkdir -p "$STAGE"
ditto "$APP_PATH" "$STAGE/$APP_NAME"
ln -s /Applications "$STAGE/Applications"
ICON="$ROOT/src-tauri/icons/icon.icns"
if [[ -f "$ICON" ]] && command -v SetFile >/dev/null 2>&1; then
  cp "$ICON" "$STAGE/.VolumeIcon.icns"
  SetFile -a C "$STAGE" || true
fi
DMG_PATH="$BUNDLE_DIR/dmg/Grok_${VERSION}_${ARCH}.dmg"
rm -f "$DMG_PATH"
hdiutil create -quiet -volname "Grok" -srcfolder "$STAGE" -ov -format UDZO "$DMG_PATH"

# 3) updater 归档：丢弃 tauri build 在注入前打的旧包，重新打并签名。
UPDATER_TAR="$BUNDLE_DIR/macos/$APP_NAME.tar.gz"
rm -f "$UPDATER_TAR" "$UPDATER_TAR.sig"
tar -czf "$UPDATER_TAR" -C "$APP_PARENT" "$APP_NAME"
if [[ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" || -n "${TAURI_SIGNING_PRIVATE_KEY_PATH:-}" ]]; then
  (cd "$ROOT" && pnpm exec tauri signer sign "$UPDATER_TAR") >/dev/null
  [[ -f "$UPDATER_TAR.sig" ]] || fail "updater signature missing: $UPDATER_TAR.sig"
else
  echo "warn: TAURI_SIGNING_PRIVATE_KEY not set — updater archive left unsigned" >&2
fi

# 4) dmg 公证：容器自己也要有 ticket，离线挂载后 Gatekeeper 才认。
if ((NOTARIZE_ENABLED)); then
  submit_notarization "$DMG_PATH" "$(basename "$DMG_PATH")"
  xcrun stapler staple "$DMG_PATH" >/dev/null
fi

# 5) 自检：两个产物都必须真的带 CEF，否则宁可失败也不发残包。
MOUNT_DIR="$WORK_DIR/dmg-mount"
mkdir -p "$MOUNT_DIR"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$MOUNT_DIR" "$DMG_PATH"
if [[ ! -d "$MOUNT_DIR/$FRAMEWORK_REL" || "$(count_helpers "$MOUNT_DIR/$APP_NAME")" != "5" ]]; then
  hdiutil detach "$MOUNT_DIR" -quiet || true
  fail "dmg does not contain the CEF framework and helpers: $DMG_PATH"
fi
hdiutil detach "$MOUNT_DIR" -quiet

TAR_LIST="$WORK_DIR/updater-list.txt"
tar -tzf "$UPDATER_TAR" >"$TAR_LIST"
if ! grep -q "^$APP_NAME/Contents/Frameworks/Chromium Embedded Framework.framework/Chromium Embedded Framework\$" "$TAR_LIST"; then
  fail "updater archive does not contain the CEF framework: $UPDATER_TAR"
fi

printf 'macOS package ready:\n  %s\n  %s%s\n' \
  "$DMG_PATH" \
  "$UPDATER_TAR" \
  "$([[ -f "$UPDATER_TAR.sig" ]] && printf ' (+ .sig)' || printf '')"
