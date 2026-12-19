#!/bin/bash
# Install credentials, launchd services, and the native menu bar app.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$ROOT/bin/language.sh"
echo_select_language "$ROOT"

NODE="$(command -v node || true)"
WITH_MENUBAR=1
[ "${1:-}" = "--no-menubar" ] && WITH_MENUBAR=0

ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
info() { printf '\033[36m·\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

[ -n "$NODE" ] || die "$(msg need_node)"
"$NODE" -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(major>22||(major===22&&minor>=13)?0:1)' || die "$(msg node_version)"
info "node: $NODE"
info "$(msg project_dir "$ROOT")"

NPM="$(dirname "$NODE")/npm"
[ -x "$NPM" ] || NPM="$(command -v npm || true)"
[ -n "$NPM" ] || die "$(msg need_npm)"
[ -f "$ROOT/package-lock.json" ] || die "$(msg missing_lock)"
AUTH="$("$NODE" "$ROOT/bin/install.mjs" check "$ROOT")" || die "$(msg damaged_profile)"
# npm ci removes node_modules first, so build dependencies away from a working service.
WORK="$(mktemp -d "$ROOT/.echo-install.XXXXXXXX")"
trap 'if [ ! -d "$WORK/previous" ]; then rm -rf "$WORK"; fi' EXIT
NEXT="$WORK/next"
mkdir -p "$NEXT/data" "$ROOT/data/logs"
cp "$ROOT/package.json" "$ROOT/package-lock.json" "$NEXT/"
info "$(msg install_sdk)"
( cd "$NEXT" && PATH="$(dirname "$NODE"):$PATH" "$NPM" ci --omit=dev --ignore-scripts ) || die "$(msg install_failed)"
rm "$NEXT/package.json" "$NEXT/package-lock.json"

# 1. Credentials
KEY=""
if [ -f "$ROOT/data/echo.env" ]; then
  ok "$(msg existing_env)"
else
  info "$(msg read_credentials)"
  KEY="$(zsh -ic 'printf "%s" "${OPENAI_API_KEY:-}"' 2>/dev/null || true)"
  BASEURL="$(zsh -ic 'printf "%s" "${OPENAI_BASE_URL:-}"' 2>/dev/null || true)"
  if [ -z "$BASEURL" ]; then
    echo "$(msg endpoints)"
    echo "  1) OpenAI                https://api.openai.com/v1"
    echo "$(msg dashscope)"
    echo "  3) DeepSeek              https://api.deepseek.com/v1"
    echo "  4) Moonshot(Kimi)        https://api.moonshot.cn/v1"
    echo "  5) OpenRouter            https://openrouter.ai/api/v1"
    echo "$(msg ollama)"
    printf '%s' "$(msg endpoint_prompt)"
    read -r BASEURL
  fi
  if [ -z "$KEY" ]; then
    printf '%s' "$(msg key_prompt)"
    read -rs KEY; echo
  fi
  if [ -n "$KEY" ]; then
    {
      echo "$(msg local_creds)"
      printf 'OPENAI_API_KEY=%s\n' "$KEY"
      printf 'OPENAI_BASE_URL=%s\n' "$BASEURL"
    } > "$NEXT/data/echo.env"
  else
    info "$(msg key_missing)"
  fi
fi

# 2. Optional access password. The shared installer activates login with the new hash.
PW="${ECHO_PASSWORD:-}"
if [ "$AUTH" = existing ]; then
  ok "$(msg password_exists)"
elif [ -z "$PW" ]; then
  printf '%s' "$(msg password_prompt)"
  read -rs PW; echo
  if [ "${#PW}" -lt 6 ]; then PW=""; warn "$(msg password_skipped)"; fi
fi

# 3. Prefer this installation's bundle. A different profile may have an older app.
MENUBAR_BIN=""
if [ "$WITH_MENUBAR" = "1" ] && [ -x "$ROOT/Echo.app/Contents/MacOS/EchoBar" ]; then
  MENUBAR_BIN="$ROOT/Echo.app/Contents/MacOS/EchoBar"
  ok "$(msg existing_app "$ROOT/Echo.app")"
elif [ "$WITH_MENUBAR" = "1" ] && [ "${ECHO_SKIP_MENUBAR_BUILD:-0}" = "0" ]; then
  if command -v swiftc >/dev/null 2>&1; then
    info "$(msg build_menu)"
    # Compile into the staging directory, leaving a running menu and helper untouched.
    cp -R "$ROOT/menubar" "$NEXT/"
    cp "$ROOT/package.json" "$NEXT/"
    if ( cd "$NEXT" && PATH="$(dirname "$NODE"):$PATH" "$NPM" --silent --ignore-scripts run menubar:build && [ -x build/EchoBar ] ) 2>"$ROOT/data/logs/swiftc.log"; then
      MENUBAR_BIN="$ROOT/build/EchoBar"
      ok "$(msg built_menu)"
    else
      rm -rf "$NEXT/build"
      warn "$(msg build_failed)"
    fi
    rm -rf "$NEXT/menubar" "$NEXT/package.json"
  else
    warn "$(msg need_swift)"
  fi
fi

# 4. Replace dependencies only once setup and launch agent generation succeed.
PORT="$(ECHO_PASSWORD="$PW" ECHO_INSTALL_NODE="$NODE" ECHO_DISPLAY_LANGUAGE="$ECHO_DISPLAY_LANGUAGE" "$NODE" "$ROOT/bin/install.mjs" install "$ROOT" "$WORK" "$MENUBAR_BIN")" || die "$(msg activation_failed)"
if [ -n "${KEY:-}" ]; then ok "$(msg env_written "$BASEURL")"; fi
if [ "$AUTH" = new ] && [ -n "$PW" ]; then ok "$(msg password_saved)"; fi
sleep 2

echo
if curl -sf -m 5 "http://127.0.0.1:$PORT/api/health" >/dev/null; then
  ok "$(msg installed_service)"
  ECHO_PORT="$PORT" "$ROOT/bin/echo" status
  echo
  echo "$(msg commands)"
else
  warn "$(msg check_log "$ROOT")"
fi
