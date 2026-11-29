#!/usr/bin/env bash
# claude-github-prs bootstrap for Linux, macOS, WSL and Git Bash.
# Finds a usable node (18+) and hands over to src/installer.mjs, which holds all the logic.
# Usage: ./install.sh [--language <code>] | --status | --uninstall [--purge]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="$(command -v node || command -v nodejs || true)"
if [ -z "$NODE_BIN" ] && [ -d "${HOME}/.nvm/versions/node" ]; then
    NODE_BIN="$(find "${HOME}/.nvm/versions/node" -maxdepth 3 -type f -name node 2>/dev/null | sort -V | tail -1 || true)"
fi
if [ -z "$NODE_BIN" ]; then
    echo "✖ node not found. Claude Code ships with npm, so node should exist; install node 18+ from https://nodejs.org" >&2
    exit 1
fi
MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [ "$MAJOR" -lt 18 ]; then
    echo "✖ node $("$NODE_BIN" -v) is too old; 18+ is required." >&2
    exit 1
fi
exec "$NODE_BIN" "$SCRIPT_DIR/src/installer.mjs" "$@"
