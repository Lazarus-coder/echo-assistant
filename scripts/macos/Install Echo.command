#!/bin/bash
# Echo installer for Finder or the terminal.
#   ./Install\ Echo.command [--target DIR] [--no-launchd] [--no-open] [--yes]
# Optional unattended setup: OPENAI_BASE_URL, OPENAI_API_KEY, ECHO_PASSWORD, ECHO_FORCE.
set -euo pipefail
umask 077
SRC="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${ECHO_HOME:-$HOME/Library/Application Support/Echo}"
DO_LAUNCHD=1
DO_OPEN=1
ASSUME_YES="${ECHO_FORCE:-0}"

while [ $# -gt 0 ]; do
  case "$1" in
    --target) [ -n "${2:-}" ] || exit 2; TARGET="$2"; shift 2 ;;
    --no-launchd) DO_LAUNCHD=0; DO_OPEN=0; shift ;;
    --no-open) DO_OPEN=0; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    *) exit 2 ;;
  esac
done

source "$SRC/bin/language.sh"
echo_select_language "$TARGET"
ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
info() { printf '\033[36m·\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
die()  {
  printf '\033[31m✗ %s\033[0m\n' "$*" >&2
  if [ -t 0 ] && [ "$ASSUME_YES" = "0" ]; then echo "$(msg enter_close)"; read -r _ || true; fi
  exit 1
}

printf '\n\033[1m%s\033[0m\n' "$(msg installer_title)"
echo "$(msg install_target "$TARGET")"
echo "$(msg data_location)"
echo

# 1. Locate Node.js 22.13 or newer.
NODE=""
for cand in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.nvm/versions/node"/*/bin/node; do
  [ -n "$cand" ] && [ -x "$cand" ] || continue
  if "$cand" -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(major>22||(major===22&&minor>=13)?0:1)' 2>/dev/null; then NODE="$cand"; break; fi
done
if [ -z "$NODE" ]; then
  warn "$(msg node_missing)"
  echo "$(msg install_node_options)"
  echo "$(msg brew_node)"
  echo "$(msg download_node)"
  die "$(msg node_required)"
fi
ok "Node: $NODE ($("$NODE" -v))"

# 2. Check the complete offline payload before replacing any installed file.
while [ "$TARGET" != "/" ] && [ "${TARGET%/}" != "$TARGET" ]; do TARGET="${TARGET%/}"; done
[ ! -L "$TARGET" ] || die "$(msg unsafe_target)"
mkdir -p -- "$TARGET"
TARGET="$(cd -P -- "$TARGET" && pwd)"
case "$TARGET" in /|"$(cd -P "$HOME" && pwd)"|"$SRC"|"$SRC/"*) die "$(msg unsafe_target)" ;; esac
[ ! -e "$TARGET/.git" ] && [ ! -e "$TARGET/menubar/main.swift" ] || die "$(msg unsafe_target)"
case "$SRC/" in "$TARGET/"*) die "$(msg unsafe_target)" ;; esac
ITEMS=(server.mjs install.sh package.json package-lock.json node_modules bin lib public tests docs CHANGELOG.md README.md README.zh-CN.md Echo.app)
if ! "$NODE" -e 'try {process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).name === "echo-assistant" ? 0 : 1)} catch {process.exit(1)}' "$TARGET/package.json"; then
  for item in "${ITEMS[@]}"; do
    [ ! -e "$TARGET/$item" ] && [ ! -L "$TARGET/$item" ] || die "$(msg unsafe_target)"
  done
fi
AUTH="$("$NODE" "$SRC/bin/install.mjs" check "$TARGET")" || die "$(msg damaged_profile)"
WORK="$(mktemp -d "$TARGET/.echo-install.XXXXXXXX")"
trap 'if [ ! -d "$WORK/previous" ]; then rm -rf "$WORK"; fi' EXIT
NEXT="$WORK/next"
mkdir -p "$NEXT/data"
for item in "${ITEMS[@]}"; do
  [ -e "$SRC/$item" ] && [ ! -L "$SRC/$item" ] || die "$(msg missing_files)"
  if [ "$item" = Echo.app ]; then
    ditto "$SRC/$item" "$NEXT/$item" || die "$(msg copy_failed "$item")"
  else
    cp -R "$SRC/$item" "$NEXT/$item" || die "$(msg copy_failed "$item")"
  fi
done
[ -f "$NEXT/bin/echo" ] && [ -f "$NEXT/public/index.html" ] && [ -d "$NEXT/node_modules/@modelcontextprotocol/sdk" ] || die "$(msg missing_files)"
for cpu in arm64 x64; do
  [ -f "$NEXT/node_modules/@napi-rs/canvas-darwin-$cpu/skia.darwin-$cpu.node" ] || die "$(msg missing_files)"
done
chmod +x "$NEXT/bin/echo"
( cd "$NEXT" && "$NODE" --check server.mjs && "$NODE" --input-type=module -e "await import('./lib/mcp.mjs')" ) || die "$(msg mcp_incomplete)"
[ -x "$NEXT/Echo.app/Contents/MacOS/EchoBar" ] && [ -x "$NEXT/Echo.app/Contents/Helpers/EchoNoteModel" ] || die "$(msg app_incomplete)"
codesign --verify --deep --strict --all-architectures "$NEXT/Echo.app" || die "$(msg signature_invalid)"

# 3. Keep saved credentials and an existing password on upgrades.
KEY=""
ENV_FILE="$TARGET/data/echo.env"
if [ -f "$ENV_FILE" ]; then
  ok "$(msg keep_creds "$ENV_FILE")"
else
  BASE="${OPENAI_BASE_URL:-}"
  KEY="${OPENAI_API_KEY:-}"
  if [ -z "$KEY" ] && [ "$ASSUME_YES" = "0" ]; then
    echo
    echo "$(msg byok)"
    echo "$(msg endpoint_examples)"
    printf '%s' "$(msg base_url)"; read -r BASE || true
    if [ -n "$BASE" ]; then
      printf '%s' "$(msg hidden_key)"; read -rs KEY || true; echo
    fi
  fi
  if [ -n "$KEY" ]; then
    {
      echo "$(msg creds_comment)"
      printf 'OPENAI_API_KEY=%s\n' "$KEY"
      if [ -n "$BASE" ]; then printf 'OPENAI_BASE_URL=%s\n' "$BASE"; fi
    } > "$NEXT/data/echo.env"
  else
    info "$(msg setup_later)"
  fi
fi

# 4. Commit the prepared files and launch agents together. Keep the original signature.
MODE=install
if [ "$DO_LAUNCHD" = "0" ]; then MODE=offline; fi
APP_PATH="$TARGET/Echo.app"
PORT="$(ECHO_INSTALL_NODE="$NODE" ECHO_DISPLAY_LANGUAGE="$ECHO_DISPLAY_LANGUAGE" "$NODE" "$SRC/bin/install.mjs" "$MODE" "$TARGET" "$WORK" "$APP_PATH/Contents/MacOS/EchoBar")" || die "$(msg activation_failed)"
ok "$(msg installed_app "$TARGET")"
if [ -n "${KEY:-}" ]; then ok "$(msg wrote_creds "$ENV_FILE")"; fi
if [ "$AUTH" = new ] && [ -n "${ECHO_PASSWORD:-}" ]; then ok "$(msg password_set)"; fi
if [ "$DO_LAUNCHD" = "1" ]; then ok "$(msg registered)"; else info "$(msg skip_launchd)"; fi

# 5. Only an explicit interactive choice can remove the quarantine flag.
if xattr -p com.apple.quarantine "$APP_PATH" >/dev/null 2>&1; then
  echo
  warn "$(msg quarantine_found)"
  ans=""
  if [ "$ASSUME_YES" = "0" ]; then printf '%s' "$(msg remove_quarantine)"; read -r ans || true; fi
  case "$ans" in
    y|Y) xattr -dr com.apple.quarantine "$APP_PATH" 2>/dev/null && ok "$(msg quarantine_removed)"
         if [ "$DO_LAUNCHD" = "1" ]; then
           launchctl kickstart -k "gui/$(id -u)/com.echo.menubar" 2>/dev/null || true
         fi ;;
    *) info "$(msg keep_quarantine "$APP_PATH")" ;;
  esac
fi

echo
if [ "$DO_LAUNCHD" = "0" ]; then
  info "$(msg no_service)"
else
  sleep 2
  if curl -sf -m 5 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    ECHO_PORT="$PORT" PATH="$(dirname "$NODE"):$PATH" "$TARGET/bin/echo" status || true
  else
    warn "$(msg service_log "$TARGET")"
  fi
fi
info "$(msg installed_commands "$TARGET")"
if [ "$DO_OPEN" = "1" ]; then open "http://127.0.0.1:$PORT"; fi
echo
echo "$(msg install_done)"
if [ -t 0 ] && [ "$ASSUME_YES" = "0" ]; then read -r _ || true; fi
