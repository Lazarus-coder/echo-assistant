#!/bin/bash
# Confirm deletion of an installed copy, never a source checkout or the containing folder.
set -euo pipefail
TARGET="${ECHO_HOME:-$HOME/Library/Application Support/Echo}"
if [ "$#" -ne 0 ]; then
  [ "$#" -eq 2 ] && [ "$1" = --target ] && [ -n "$2" ] || exit 2
  TARGET="$2"
fi
SRC="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SRC/bin/language.sh" ]; then
  source "$SRC/bin/language.sh"
else
  source "$SRC/../../bin/language.sh"
fi
echo_select_language "$TARGET"
refuse() { printf '%s\n' "$(msg unsafe_uninstall)" >&2; exit 1; }
while [ "$TARGET" != "/" ] && [ "${TARGET%/}" != "$TARGET" ]; do TARGET="${TARGET%/}"; done
[ -d "$TARGET" ] && [ ! -L "$TARGET" ] || refuse
TARGET="$(cd -P -- "$TARGET" && pwd)"
case "$TARGET" in /|"$(cd -P "$HOME" && pwd)") refuse ;; esac
case "$SRC/" in "$TARGET/"*) refuse ;; esac
[ ! -e "$TARGET/.git" ] && [ ! -e "$TARGET/menubar/main.swift" ] && [ ! -e "$TARGET/scripts/macos-package.sh" ] || refuse
for item in package.json server.mjs bin/echo Echo.app/Contents/MacOS/EchoBar; do
  [ -f "$TARGET/$item" ] && [ ! -L "$TARGET/$item" ] || refuse
done
[ "$(/usr/bin/plutil -extract name raw -o - -- "$TARGET/package.json" 2>/dev/null)" = echo-assistant ] || refuse

echo "$(msg uninstall_target "$TARGET")"
printf '%s' "$(msg confirm_delete)"
read -r ans || ans=""
case "$ans" in y|Y) ;; *) echo "$(msg canceled)"; exit 0 ;; esac

# A newer install may own the same launchd labels. Leave its agents untouched.
for label in com.echo.menubar com.echo.chat; do
  plist="$HOME/Library/LaunchAgents/$label.plist"
  [ -f "$plist" ] && [ ! -L "$plist" ] || continue
  owner="$(/usr/bin/plutil -extract EnvironmentVariables.ECHO_ROOT raw -o - -- "$plist" 2>/dev/null || true)"
  [ -d "$owner" ] && [ "$(cd -P -- "$owner" && pwd)" = "$TARGET" ] || continue
  job="gui/$(id -u)/$label"
  if launchctl print "$job" >/dev/null 2>&1; then launchctl bootout "$job"; fi
  rm -f -- "$plist"
done

# Keep unrelated files and any manual recovery copies in the installation folder.
for item in server.mjs install.sh package.json package-lock.json node_modules bin lib public tests docs CHANGELOG.md README.md README.zh-CN.md Echo.app config.json data; do
  rm -rf -- "$TARGET/$item"
done
rmdir "$TARGET" 2>/dev/null || echo "$(msg kept_unrelated "$TARGET")"
echo "$(msg uninstalled)"
if [ -t 0 ]; then echo "$(msg close)"; read -r _ || true; fi
