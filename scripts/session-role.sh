#!/usr/bin/env bash
# Explicit session role marker for Works Admin vs Superintendent sessions.
# Invoking `lock-admin` or `lock-super` is intercepted by Antigravity (.agents/hooks.json)
# and Claude Code (.claude/settings.json) PreToolUse hooks to permanently latch this
# conversation's role, while staying a clean no-op on hosts without hooks (e.g. Codex).
set -euo pipefail

case "${1:-}" in
  lock-admin)
    echo "Session role locked: Works Admin (Superintendent crew-driving blocked in this session)."
    ;;
  lock-super)
    echo "Session role locked: Superintendent (Works backend admin blocked in this session)."
    ;;
  *)
    echo "Usage: scripts/session-role.sh <lock-admin|lock-super>" >&2
    exit 2
    ;;
esac
