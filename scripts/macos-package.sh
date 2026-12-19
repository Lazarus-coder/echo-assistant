#!/bin/bash
# 构建 macOS 发行包：Echo.app（状态栏应用）+ 安装器 → .dmg / .zip
# 用法：bash scripts/macos-package.sh [--no-verify]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
source "$ROOT/bin/language.sh"
ECHO_CONFIG=/dev/null ECHO_DATA_DIR=/dev/null echo_select_language "$ROOT"
VER="$(node -p "require('./package.json').version")"
NAME="Echo-$VER-macos"
OUT="$ROOT/dist"
VERIFY=1

ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
info() { printf '\033[36m·\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

ALLOW_DIRTY=0
for arg in "$@"; do
  case "$arg" in --allow-dirty) ALLOW_DIRTY=1 ;; --no-verify) VERIFY=0 ;; *) exit 2 ;; esac
done
if [ -n "$(git status --porcelain)" ] && [ "$ALLOW_DIRTY" = "0" ]; then
  printf '\033[31m✗ %s\033[0m\n' "$(msg dirty_dmg)"
  git status --short | head -12 | sed 's/^/    /'
  printf '  %s\n' "$(msg dirty_hint)"
  exit 1
fi

command -v swiftc >/dev/null || die "$(msg pack_swift)"
command -v hdiutil >/dev/null || die "$(msg pack_hdiutil)"
command -v npm >/dev/null || die "$(msg pack_npm)"
[ -f "$ROOT/package-lock.json" ] || die "$(msg pack_lock)"
# Use one immutable snapshot for Swift, scripts, server and dependencies, even with --allow-dirty.
mkdir -p "$OUT"
WORK="$(mktemp -d "$OUT/.echo-package.XXXXXXXX")"
STAGE="$WORK/$NAME"
BUILD="$WORK/build"
MOUNT=""
cleanup() {
  if [ -n "$MOUNT" ]; then hdiutil detach "$MOUNT" -quiet || return 1; fi
  rm -rf "$WORK"
}
trap cleanup EXIT
mkdir -p "$WORK/source" "$BUILD" "$STAGE"
git archive HEAD -- server.mjs install.sh package.json package-lock.json bin lib public tests docs CHANGELOG.md README.md README.zh-CN.md menubar scripts/macos scripts/macos-package.sh | tar -x -C "$WORK/source"
cd "$WORK/source"
ARCHIVED_VER="$(node -p "require('./package.json').version")"
[ "$ARCHIVED_VER" = "$VER" ] || die "$(msg archive_mismatch "$ARCHIVED_VER" "$VER")"
if ! installer_checks="$(node tests/installer-regressions.mjs 2>&1)"; then
  printf '%s\n' "$installer_checks" >&2
  die "$(msg installer_tests_failed)"
fi

# 1) 编译状态栏 App（通用二进制：Apple Silicon + Intel）+ 图标
info "$(msg compile_universal)"
SWIFT_SRC=(menubar/main.swift menubar/EchoBar.swift menubar/CompanionOverlay.swift menubar/ReturnNotes.swift)
for arch in arm64 x86_64; do
  swiftc -O -target "$arch-apple-macos13.0" -o "$BUILD/EchoBar.$arch" "${SWIFT_SRC[@]}"
  # Intel and older SDKs get the helper's explicit "unavailable" implementation.
  swiftc -O -parse-as-library -target "$arch-apple-macos13.0" -o "$BUILD/EchoNoteModel.$arch" menubar/NoteModel.swift
done
mkdir -p "$BUILD/icons"
swiftc -O -o "$BUILD/makeicon" menubar/make-icon.swift
"$BUILD/makeicon" "$BUILD/icons" >/dev/null

# 2) Assemble the universal app. Sign nested code before sealing the bundle.
APP="$STAGE/Echo.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Helpers"
iconutil -c icns -o "$APP/Contents/Resources/Echo.icns" "$BUILD/icons/Echo.iconset"
lipo -create "$BUILD/EchoBar.arm64" "$BUILD/EchoBar.x86_64" -output "$APP/Contents/MacOS/EchoBar"
lipo -create "$BUILD/EchoNoteModel.arm64" "$BUILD/EchoNoteModel.x86_64" -output "$APP/Contents/Helpers/EchoNoteModel"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Echo</string>
  <key>CFBundleDisplayName</key><string>Echo</string>
  <key>CFBundleIdentifier</key><string>com.echoassistant.menubar</string>
  <key>CFBundleExecutable</key><string>EchoBar</string>
  <key>CFBundleIconFile</key><string>Echo</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VER</string>
  <key>CFBundleVersion</key><string>$VER</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHumanReadableCopyright</key><string>Local-first personal assistant</string>
  <key>NSSupportsAutomaticTermination</key><false/>
</dict>
</plist>
PLIST
printf 'APPL????' > "$APP/Contents/PkgInfo"
plutil -lint "$APP/Contents/Info.plist" >/dev/null || die "$(msg plist_invalid)"
verify_bundle() {
  local app="$1" binary
  for binary in "$app/Contents/MacOS/EchoBar" "$app/Contents/Helpers/EchoNoteModel"; do
    [ -x "$binary" ] || die "$(msg app_incomplete)"
    lipo "$binary" -verify_arch arm64 x86_64 || die "$(msg app_incomplete)"
  done
  codesign --verify --deep --strict --all-architectures "$app" || die "$(msg signature_invalid)"
}
SIGN_ARGS=(--force --sign -)
if [ "${ECHO_SIGN_IDENTITY+x}" = x ]; then
  [ -n "$ECHO_SIGN_IDENTITY" ] && [ "$ECHO_SIGN_IDENTITY" != "-" ] || die "$(msg signature_invalid)"
  SIGN_ARGS=(--force --sign "$ECHO_SIGN_IDENTITY" --options runtime --timestamp)
fi
codesign "${SIGN_ARGS[@]}" --identifier com.echoassistant.notemodel "$APP/Contents/Helpers/EchoNoteModel"
codesign "${SIGN_ARGS[@]}" "$APP"
verify_bundle "$APP"
if [ -n "${ECHO_SIGN_IDENTITY:-}" ]; then
  for signed in "$APP" "$APP/Contents/Helpers/EchoNoteModel"; do
    details="$(codesign --display --verbose=2 "$signed" 2>&1)"
    grep -q '^Authority=Developer ID Application:' <<< "$details" || die "$(msg signature_invalid)"
  done
  ok "$(msg developer_signed)"
else
  info "$(msg local_signed)"
fi
ok "$(msg assembled "$(du -sh "$APP" | awk '{print $1}')")"

# 3) Bundle only runtime files from the same snapshot.
mv server.mjs install.sh package.json package-lock.json bin lib public tests docs CHANGELOG.md README.md README.zh-CN.md "$STAGE/"
info "$(msg bundle_deps)"
# npm normally installs the PDF renderer for the build host alone. Resolve both
# Mac variants from the lockfile so Intel installations work without npm or a network.
mkdir "$WORK/intel"
cp "$STAGE/package.json" "$STAGE/package-lock.json" "$WORK/intel/"
NPM_ARGS=(ci --omit=dev --include=optional --ignore-scripts --no-audit --no-fund --os=darwin)
( cd "$STAGE" && npm "${NPM_ARGS[@]}" --cpu=arm64 ) || die "$(msg deps_failed)"
( cd "$WORK/intel" && npm "${NPM_ARGS[@]}" --cpu=x64 ) || die "$(msg deps_failed)"
mv "$WORK/intel/node_modules/@napi-rs/canvas-darwin-x64" "$STAGE/node_modules/@napi-rs/"
for cpu in arm64 x64; do
  native="$STAGE/node_modules/@napi-rs/canvas-darwin-$cpu/skia.darwin-$cpu.node"
  lipo "$native" -verify_arch "${cpu/x64/x86_64}" || die "$(msg deps_failed)"
  if [ -n "${ECHO_SIGN_IDENTITY:-}" ]; then
    codesign "${SIGN_ARGS[@]}" --identifier "com.echoassistant.canvas.$cpu" "$native"
    codesign --verify --strict "$native" || die "$(msg signature_invalid)"
  fi
done
( cd "$STAGE" && DISABLE_SYSTEM_FONTS_LOAD=1 node --input-type=module -e "await import('./lib/mcp.mjs'); await import('pdfjs-dist/legacy/build/pdf.mjs')" ) || die "$(msg deps_failed)"
rm -rf "$STAGE/tests/last-report.json"
cp "scripts/macos/Install Echo.command" "$STAGE/"
cp "scripts/macos/Uninstall Echo.command" "$STAGE/"
cp scripts/macos/README.txt "$STAGE/README.en.txt"
cp scripts/macos/README.zh-CN.txt "$STAGE/README.zh-CN.txt"
chmod +x "$STAGE/Install Echo.command" "$STAGE/Uninstall Echo.command" "$STAGE/bin/echo"

# 4) DMG + ZIP
info "$(msg create_dmg)"
hdiutil create -volname "Echo $VER" -srcfolder "$STAGE" -ov -format UDZO -quiet "$WORK/$NAME.dmg"
if [ -n "${ECHO_SIGN_IDENTITY:-}" ]; then
  codesign --force --sign "$ECHO_SIGN_IDENTITY" --timestamp "$WORK/$NAME.dmg"
  codesign --verify --strict "$WORK/$NAME.dmg"
fi
( cd "$WORK" && ditto -c -k --sequesterRsrc --keepParent "$NAME" "$NAME.zip" )
( cd "$WORK" && { shasum -a 256 "$NAME.dmg" "$NAME.zip" | awk '{print $1"  "$2}'; } > "SHA256SUMS-macos" )
ok "DMG: $(du -h "$WORK/$NAME.dmg" | awk '{print $1}')  ZIP: $(du -h "$WORK/$NAME.zip" | awk '{print $1}')"
printf '  sha256 %s\n' "$(awk '/dmg/{print $1}' "$WORK/SHA256SUMS-macos")"

# 5) 验证：挂载 DMG → 在临时目标目录试装 → 用装出来的副本跑自测
if [ "$VERIFY" = "1" ]; then
  INSTALL_TEST_ROOT="$WORK/profile"
  mkdir -p "$INSTALL_TEST_ROOT/tmp"
  info "$(msg mount_dmg)"
  mkdir -p "$WORK/mount"
  hdiutil attach -nobrowse -readonly -mountpoint "$WORK/mount" "$WORK/$NAME.dmg" -quiet || die "$(msg mount_failed)"
  MOUNT="$WORK/mount"
  [ -d "$MOUNT" ] || die "$(msg mount_failed)"
  ls "$MOUNT" | sed 's/^/    /'
  [ -x "$MOUNT/Install Echo.command" ] || die "$(msg not_executable)"
  verify_bundle "$MOUNT/Echo.app"

  info "$(msg test_install)"
  INST="$INSTALL_TEST_ROOT/Library/Application Support/Echo"
  CLEAN_ENV=(env -i PATH="$PATH" HOME="$INSTALL_TEST_ROOT" TMPDIR="$INSTALL_TEST_ROOT/tmp" ECHO_LANGUAGE="$ECHO_DISPLAY_LANGUAGE")
  if "${CLEAN_ENV[@]}" \
     ECHO_FORCE=1 OPENAI_API_KEY=sk-installer-selftest OPENAI_BASE_URL=https://example.invalid/v1 \
     ECHO_PORT=0 "$MOUNT/Install Echo.command" --no-launchd --no-open --target "$INST" <<< "" >"$INSTALL_TEST_ROOT/install.log" 2>&1; then
    ok "$(msg install_passed)"
  else
    tail -20 "$INSTALL_TEST_ROOT/install.log"
    die "$(msg test_install_failed)"
  fi
  [ -f "$INST/server.mjs" ] && [ -f "$INST/package-lock.json" ] && [ -d "$INST/node_modules/@modelcontextprotocol/sdk" ] && [ -f "$INST/Echo.app/Contents/MacOS/EchoBar" ] && [ -x "$INST/Echo.app/Contents/Helpers/EchoNoteModel" ] && [ -x "$INST/bin/echo" ] || die "$(msg missing_files)"
  verify_bundle "$INST/Echo.app"
  ok "$(msg required_files)"

  info "$(msg test_copy)"
  if ( cd "$INST" && "${CLEAN_ENV[@]}" node tests/selftest.mjs --json >"$INSTALL_TEST_ROOT/selftest.json" 2>&1 ); then
    cp "$INST/tests/last-report.json" "$WORK/$NAME.selftest.json"
    ok "$(msg copy_passed)"
  else
    tail -12 "$INSTALL_TEST_ROOT/selftest.json"
    die "$(msg copy_failed_tests)"
  fi

  # 隔离/凭据检查
  [ -f "$INST/data/echo.env" ] || die "$(msg missing_files)"
  perm=$(stat -f '%Lp' "$INST/data/echo.env")
  [ "$perm" = "600" ] || die "$(msg wrong_mode "$perm")"
  ok "$(msg creds_mode)"
  hdiutil detach "$MOUNT" -quiet
  MOUNT=""
  ok "$(msg dmg_passed)"
fi

# Publish the new files locally only after verification has succeeded.
cd "$ROOT"
mv "$WORK/$NAME.dmg" "$WORK/$NAME.zip" "$WORK/SHA256SUMS-macos" "$OUT/"
if [ "$VERIFY" = "1" ]; then
  mv "$WORK/$NAME.selftest.json" "$OUT/"
else
  rm -f "$OUT/$NAME.selftest.json"
fi
