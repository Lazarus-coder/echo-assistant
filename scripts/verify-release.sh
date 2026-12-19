#!/bin/bash
# Inspect the actual distributables. The default public check never submits or publishes them.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-}" in
  --local) public=0 ;;
  "") public=1 ;;
  *) echo "Usage: $0 [--local]" >&2; exit 2 ;;
esac
fail() { printf 'Release check failed: %s\n' "$*" >&2; exit 1; }
version="$(node -p 'require("./package.json").version')"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Expected a stable version"
out="${ECHO_DIST:-$PWD/dist}"
out="$(cd "$out" && pwd)"
mac="Echo-$version-macos"
source="echo-assistant-$version"
tmp="$(mktemp -d)"
mounted=""
cleanup() {
  if [ -n "$mounted" ]; then hdiutil detach "$mounted" -quiet || return 1; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
(cd "$out" && shasum -a 256 "$source.tar.gz" | cmp -s - SHA256SUMS) || fail "Source checksum mismatch"
(cd "$out" && shasum -a 256 "$mac.dmg" "$mac.zip" | cmp -s - SHA256SUMS-macos) || fail "Mac checksum mismatch"
git archive --format=tar.gz --prefix="$source/" HEAD -o "$tmp/source.tar.gz"
cmp -s "$out/$source.tar.gz" "$tmp/source.tar.gz" || fail "Source archive is not this commit"
mkdir "$tmp/source" "$tmp/disk" "$tmp/zip"
tar -xf "$tmp/source.tar.gz" --strip-components 1 -C "$tmp/source"
ditto -x -k "$out/$mac.zip" "$tmp/zip"
hdiutil attach -readonly -nobrowse -quiet -mountpoint "$tmp/disk" "$out/$mac.dmg"
mounted="$tmp/disk"
for bundle in "$mounted" "$tmp/zip/$mac"; do
  app="$bundle/Echo.app"
  [ -x "$bundle/Install Echo.command" ] && [ -x "$bundle/Uninstall Echo.command" ] || fail "Missing installer"
  for path in server.mjs install.sh package.json package-lock.json lib public bin tests docs CHANGELOG.md README.md README.zh-CN.md; do
    diff -qr "$tmp/source/$path" "$bundle/$path" || fail "Unexpected $path"
  done
  for action in Install Uninstall; do
    cmp "$tmp/source/scripts/macos/$action Echo.command" "$bundle/$action Echo.command"
  done
  for private in config.json data .env .git; do [ ! -e "$bundle/$private" ] || fail "Unexpected $private"; done
  [ "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" = "$version" ] || fail "Wrong app version"
  codesign --verify --strict --deep --all-architectures "$app"
  for path in MacOS/EchoBar Helpers/EchoNoteModel; do
    lipo "$app/Contents/$path" -verify_arch arm64 x86_64
  done
  for cpu in arm64 x64; do
    native="$bundle/node_modules/@napi-rs/canvas-darwin-$cpu/skia.darwin-$cpu.node"
    lipo "$native" -verify_arch "${cpu/x64/x86_64}"
  done
done
diff -qr -x .fseventsd -x .Trashes -x .DS_Store "$mounted" "$tmp/zip/$mac" || fail "DMG and ZIP contents differ"
if [ "$public" = 0 ]; then
  echo "Local candidate verified. Apple distribution checks were not run."
  exit 0
fi
app="$mounted/Echo.app"
for target in "$app" "$app/Contents/Helpers/EchoNoteModel" "$mounted"/node_modules/@napi-rs/canvas-darwin-*/*.node; do
  codesign --verify --strict --all-architectures "$target"
  details="$(codesign -dv --verbose=4 "$target" 2>&1)"
  grep -q '^Authority=Developer ID Application:' <<< "$details" || fail "Developer ID Application signature required for $(basename "$target")"
  grep -q 'flags=.*runtime' <<< "$details" || fail "Missing hardened runtime"
  grep -q '^Timestamp=' <<< "$details" || fail "Missing trusted timestamp"
done
codesign --verify --strict "$out/$mac.dmg"
codesign -dv --verbose=4 "$out/$mac.dmg" 2>&1 | grep '^Authority=Developer ID Application:' || fail "Developer ID disk signature required"
xcrun stapler validate "$app"
xcrun stapler validate "$out/$mac.dmg"
spctl --assess --type execute --verbose "$app"
spctl --assess --type open --context context:primary-signature --verbose "$out/$mac.dmg"
echo "Public distribution checks passed for Echo $version. Nothing was uploaded."
