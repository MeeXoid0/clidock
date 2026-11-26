#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

SOURCE_CANDIDATE="${1:-${HOME}/.local/bin/claude}"
if [[ ! -e "$SOURCE_CANDIDATE" ]]; then
  echo "error: source claude binary not found at: $SOURCE_CANDIDATE" >&2
  echo "usage: bash scripts/pin-claude.sh [/path/to/claude]" >&2
  exit 1
fi

# Resolve symlinks using Node stdlib (no python3 dependency required on Linux/macOS)
REAL_SOURCE="$(node -e 'const fs = require("node:fs"); console.log(fs.realpathSync(process.argv[1]));' "$SOURCE_CANDIDATE")"
if [[ ! -f "$REAL_SOURCE" || ! -x "$REAL_SOURCE" ]]; then
  echo "error: resolved source is not an executable file: $REAL_SOURCE" >&2
  exit 1
fi

DEFAULT_HOME="${CLIDOCK_HOME:-}"
BIN_ROOT="${CLIDOCK_BIN_DIR:-${DEFAULT_HOME:+$DEFAULT_HOME/bin}}"
BIN_ROOT="${BIN_ROOT:-$PROJECT_ROOT/bin}"
STATE_ROOT="${CLIDOCK_STATE_DIR:-${DEFAULT_HOME:+$DEFAULT_HOME/state}}"
STATE_ROOT="${STATE_ROOT:-$PROJECT_ROOT/.state}"

mkdir -p "$BIN_ROOT"
mkdir -p "$STATE_ROOT/claude-home" "$STATE_ROOT/workdir" "$STATE_ROOT/tmp"
chmod 0700 "$STATE_ROOT" "$STATE_ROOT/claude-home" "$STATE_ROOT/workdir" "$STATE_ROOT/tmp"

TARGET_BIN="$BIN_ROOT/claude"
TMP_BIN="$BIN_ROOT/.claude.pin.tmp.$$"
trap 'rm -f "$TMP_BIN"' EXIT

# Use APFS copy-on-write clone (-c) when available (~5ms); fallback to cp -p
if cp -c "$REAL_SOURCE" "$TMP_BIN" 2>/dev/null; then
  CLONE_MODE="APFS cp -c"
else
  cp -p "$REAL_SOURCE" "$TMP_BIN"
  CLONE_MODE="cp -p"
fi

chmod 0755 "$TMP_BIN"
mv -f "$TMP_BIN" "$TARGET_BIN"
trap - EXIT

VERSION_OUT="$(
  env -u ANTHROPIC_BASE_URL \
      CLAUDE_CONFIG_DIR="$STATE_ROOT/claude-home" \
      DISABLE_AUTOUPDATER=1 \
      "$TARGET_BIN" --version 2>&1
)"

echo "Pinned standalone binary ($CLONE_MODE):"
echo "  source:  $REAL_SOURCE"
echo "  target:  $TARGET_BIN"
echo "  version: $VERSION_OUT"
echo "  state:   $STATE_ROOT/{claude-home,workdir,tmp} (0700)"
