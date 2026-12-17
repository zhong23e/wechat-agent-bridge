#!/usr/bin/env bash
# setup.sh — One-command bootstrap & launch for wechat-agent-bridge.
# Zero external npm dependencies required; uses Node.js built-ins only.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 18, recommended >= 20) is required." >&2
  exit 1
fi

exec node "$SCRIPT_DIR/scripts/setup.mjs" "$@"
