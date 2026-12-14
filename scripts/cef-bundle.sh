#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
APP_INPUT=""
HELPER_INPUT=""
IDENTITY="-"
CEF_PATH="${CEF_PATH:-$HOME/.local/share/cef}"
NO_SIGN=0

usage() {
  cat <<'USAGE'
Usage: scripts/cef-bundle.sh --app <path/to/Grok.app> [--helper <path>] [--identity <codesign-id>] [--cef-path <dir>] [--no-sign]
USAGE
}

fail() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

while (($#)); do
  case "$1" in
    --app|--helper|--identity|--cef-path)
      (($# >= 2)) || { usage >&2; fail "missing value for $1"; }
      case "$1" in
        --app) APP_INPUT="$2" ;;
        --helper) HELPER_INPUT="$2" ;;
        --identity) IDENTITY="$2" ;;
        --cef-path) CEF_PATH="$2" ;;
      esac
      shift 2
      ;;
    --no-sign)
      NO_SIGN=1
      shift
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
APP_INPUT="${APP_INPUT%/}"
[[ -d "$APP_INPUT" ]] || fail "app bundle not found: $APP_INPUT"
APP_PATH="$(cd "$(dirname "$APP_INPUT")" && pwd -P)/$(basename "$APP_INPUT")"
INFO_PLIST="$APP_PATH/Contents/Info.plist"
[[ -f "$INFO_PLIST" ]] || fail "app Info.plist not found: $INFO_PLIST"

APP_EXECUTABLE="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$INFO_PLIST" 2>/dev/null || true)"
APP_IDENTIFIER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$INFO_PLIST" 2>/dev/null || true)"
[[ -n "$APP_EXECUTABLE" && "$APP_EXECUTABLE" != */* ]] || fail "CFBundleExecutable is missing or invalid in $INFO_PLIST"
[[ -n "$APP_IDENTIFIER" ]] || fail "CFBundleIdentifier is missing in $INFO_PLIST"
[[ -x "$APP_PATH/Contents/MacOS/$APP_EXECUTABLE" ]] || fail "app executable not found or not executable: $APP_PATH/Contents/MacOS/$APP_EXECUTABLE"

if [[ -n "$HELPER_INPUT" ]]; then
  case "$HELPER_INPUT" in
    /*) HELPER_BINARY="$HELPER_INPUT" ;;
    *) HELPER_BINARY="$PWD/$HELPER_INPUT" ;;
  esac
else
  if [[ "$APP_PATH" =~ /target/([^/]+)/([^/]+)/bundle/macos/[^/]+\.app$ ]]; then
    TARGET_TRIPLE="${BASH_REMATCH[1]}"
    PROFILE="${BASH_REMATCH[2]}"
    # helper 是独立的 crate（src-tauri/cef-helper），自己的 target 目录。
    for CANDIDATE in \
      "$ROOT/src-tauri/cef-helper/target/$TARGET_TRIPLE/$PROFILE/grok-app-cef-helper" \
      "$ROOT/src-tauri/cef-helper/target/$PROFILE/grok-app-cef-helper"; do
      if [[ -x "$CANDIDATE" ]]; then
        HELPER_BINARY="$CANDIDATE"
        break
      fi
    done
    HELPER_BINARY="${HELPER_BINARY:-$ROOT/src-tauri/cef-helper/target/$TARGET_TRIPLE/$PROFILE/grok-app-cef-helper}"
  else
    fail "cannot infer the Cargo target/profile from --app; pass --helper <path>"
  fi
fi
[[ -f "$HELPER_BINARY" && -x "$HELPER_BINARY" ]] || fail "helper binary not found or not executable: $HELPER_BINARY"

[[ -d "$CEF_PATH" ]] || fail "CEF distribution directory not found: $CEF_PATH"
CEF_PATH="$(cd "$CEF_PATH" && pwd -P)"
CEF_FRAMEWORK="$CEF_PATH/Chromium Embedded Framework.framework"
[[ -d "$CEF_FRAMEWORK" ]] || fail "CEF framework not found: $CEF_FRAMEWORK"
[[ -f "$CEF_FRAMEWORK/Chromium Embedded Framework" ]] || fail "CEF framework executable not found: $CEF_FRAMEWORK/Chromium Embedded Framework"

CEF_ENTITLEMENTS="$ROOT/src-tauri/entitlements.cef.plist"
APP_ENTITLEMENTS="$ROOT/src-tauri/Entitlements.plist"
[[ -f "$CEF_ENTITLEMENTS" ]] || fail "CEF entitlements not found: $CEF_ENTITLEMENTS"
[[ -f "$APP_ENTITLEMENTS" ]] || fail "app entitlements not found: $APP_ENTITLEMENTS"

FRAMEWORKS_PATH="$APP_PATH/Contents/Frameworks"
FRAMEWORK_DEST="$FRAMEWORKS_PATH/Chromium Embedded Framework.framework"
mkdir -p "$FRAMEWORKS_PATH"
rm -rf "$FRAMEWORK_DEST"
ditto "$CEF_FRAMEWORK" "$FRAMEWORK_DEST"

# 框架仅暴露通用 Chromium Helper 路径；角色后缀沿用 spike 使用的 cef crate bundler。
HELPER_LABELS=("Helper" "Helper (GPU)" "Helper (Renderer)" "Helper (Plugin)" "Helper (Alerts)")
HELPER_COUNT=0
for LABEL in "${HELPER_LABELS[@]}"; do
  HELPER_NAME="$APP_EXECUTABLE $LABEL"
  case "$LABEL" in
    Helper) HELPER_ID_SUFFIX="helper" ;;
    'Helper (GPU)') HELPER_ID_SUFFIX="helper.GPU" ;;
    'Helper (Renderer)') HELPER_ID_SUFFIX="helper.Renderer" ;;
    'Helper (Plugin)') HELPER_ID_SUFFIX="helper.Plugin" ;;
    'Helper (Alerts)') HELPER_ID_SUFFIX="helper.Alerts" ;;
  esac
  HELPER_APP="$FRAMEWORKS_PATH/$HELPER_NAME.app"
  rm -rf "$HELPER_APP"
  mkdir -p "$HELPER_APP/Contents/MacOS"
  cp -p "$HELPER_BINARY" "$HELPER_APP/Contents/MacOS/$HELPER_NAME"
  python3 - "$HELPER_APP/Contents/Info.plist" "$APP_IDENTIFIER.$HELPER_ID_SUFFIX" "$HELPER_NAME" <<'PY'
import plistlib
import sys

plist_path, bundle_identifier, executable = sys.argv[1:]
info = {
    "CFBundleExecutable": executable,
    "CFBundleIdentifier": bundle_identifier,
    "CFBundleName": executable,
    "CFBundlePackageType": "APPL",
    "LSMinimumSystemVersion": "11.0",
    "LSUIElement": "1",
    "LSEnvironment": {"MallocNanoZone": "0"},
}
with open(plist_path, "wb") as plist_file:
    plistlib.dump(info, plist_file, fmt=plistlib.FMT_XML, sort_keys=True)
PY
  HELPER_COUNT=$((HELPER_COUNT + 1))
done

if ((NO_SIGN)); then
  printf 'CEF bundled: framework=%s helpers=%s identity=not-signed (--no-sign)\n' "$FRAMEWORK_DEST" "$HELPER_COUNT"
  exit 0
fi

TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cef-bundle.XXXXXX")"
trap 'rm -rf "$TEMP_DIR"' EXIT
MERGED_ENTITLEMENTS="$TEMP_DIR/app-entitlements.plist"
python3 - "$APP_ENTITLEMENTS" "$CEF_ENTITLEMENTS" "$MERGED_ENTITLEMENTS" <<'PY'
import plistlib
import sys

app_path, cef_path, output_path = sys.argv[1:]
with open(app_path, "rb") as app_file:
    app_entitlements = plistlib.load(app_file)
with open(cef_path, "rb") as cef_file:
    cef_entitlements = plistlib.load(cef_file)
if not isinstance(app_entitlements, dict) or not isinstance(cef_entitlements, dict):
    raise SystemExit("entitlements must be plist dictionaries")
app_entitlements.update(cef_entitlements)
with open(output_path, "wb") as output_file:
    plistlib.dump(app_entitlements, output_file, fmt=plistlib.FMT_XML, sort_keys=True)
PY

sign_code() {
  # 第二个参数可选：只有进程主可执行文件（helper / app）需要 entitlements，
  # framework 里的嵌套 dylib 只做 hardened runtime 签名。
  if [[ -n "${2:-}" ]]; then
    codesign --force --options runtime --entitlements "$2" --sign "$IDENTITY" "$1"
  else
    codesign --force --options runtime --sign "$IDENTITY" "$1"
  fi
}

# 由内到外签名：framework 内的嵌套 dylib → helper app → framework → app。
# 公证要求每个可执行文件都带 Developer ID 签名，而 CEF 分发包里的 dylib 只有 ad-hoc 签名，
# 所以必须逐个重签；`codesign --deep` 会把嵌套代码一起重签并破坏 Chromium 沙箱初始化，因此不用。
while IFS= read -r -d '' NESTED; do
  sign_code "$NESTED"
done < <(find "$FRAMEWORK_DEST/Libraries" -type f \( -name '*.dylib' -o -name '*.so' \) -print0 2>/dev/null || true)

for LABEL in "${HELPER_LABELS[@]}"; do
  sign_code "$FRAMEWORKS_PATH/$APP_EXECUTABLE $LABEL.app" "$CEF_ENTITLEMENTS"
done
sign_code "$FRAMEWORK_DEST" "$CEF_ENTITLEMENTS"
sign_code "$APP_PATH" "$MERGED_ENTITLEMENTS"
codesign --verify --strict "$FRAMEWORK_DEST"
codesign --verify --deep --strict "$APP_PATH"
printf 'CEF bundled: framework=%s helpers=%s identity=%s\n' "$FRAMEWORK_DEST" "$HELPER_COUNT" "$IDENTITY"
