#!/usr/bin/env bash
# Check a Crew's active Chat Mode (chat | advised | auto) or post a Super Advice card
# (brief judgement call + copyable suggested prompt) to CC Dispatch Works.
#
# Usage:
#   super-advice.sh [--org <org>] mode <crew-slug>
#   super-advice.sh [--org <org>] list <crew-slug> [--status open|dismissed|all] [--limit 15]
#   super-advice.sh [--org <org>] post <crew-slug> --judgement "<brief judgement>" --prompt "<suggested prompt>" [--author "<name>"]
#   super-advice.sh [--org <org>] post <crew-slug> --judgement "<brief judgement>" --prompt-file <path> [--author "<name>"]
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

CMD="${1:?Usage: super-advice.sh [--org <org>] <mode|list|post> <crew-slug> ...}"
shift
SLUG="${1:?Missing <crew-slug>}"
shift

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
HUB_URL="${SCL_DISPATCH_URL:-${SCL_ORDERBOOK_URL:-https://cc-dispatch-works.${CLEAN_DOMAIN}}}"

if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
  WORKER_TOKEN="$("${SCRIPT_DIR}/derive-token.sh" "${SLUG}")"
elif [ -n "${SCL_MCP_BEARER_TOKEN:-}" ]; then
  WORKER_TOKEN="${SCL_MCP_BEARER_TOKEN}"
else
  echo "ERROR: Missing SCL_MCP_BASE_SECRET or SCL_MCP_BEARER_TOKEN" >&2
  exit 1
fi

AUTH_HEADERS=(
  -H "CF-Access-Client-Id: ${SCL_CF_ACCESS_CLIENT_ID:-}"
  -H "CF-Access-Client-Secret: ${SCL_CF_ACCESS_CLIENT_SECRET:-}"
  -H "Authorization: Bearer ${WORKER_TOKEN}"
)

case "${CMD}" in
  mode)
    curl -fsSL "${HUB_URL}/api/workers/${SLUG}/chat-mode" "${AUTH_HEADERS[@]}"
    printf '\n'
    ;;
  list)
    STATUS="open"
    LIMIT="15"
    while [ $# -gt 0 ]; do
      case "$1" in
        --status) STATUS="${2:?Missing value for --status}"; shift 2 ;;
        --limit) LIMIT="${2:?Missing value for --limit}"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    curl -fsSL "${HUB_URL}/api/workers/${SLUG}/advice?status=${STATUS}&limit=${LIMIT}" "${AUTH_HEADERS[@]}"
    printf '\n'
    ;;
  post)
    JUDGEMENT=""
    PROMPT=""
    PROMPT_FILE=""
    AUTHOR="Super"
    while [ $# -gt 0 ]; do
      case "$1" in
        --judgement|--judgment) JUDGEMENT="${2:?Missing value for $1}"; shift 2 ;;
        --prompt) PROMPT="${2:?Missing value for --prompt}"; shift 2 ;;
        --prompt-file) PROMPT_FILE="${2:?Missing value for --prompt-file}"; shift 2 ;;
        --author) AUTHOR="${2:?Missing value for --author}"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    if [ -n "${PROMPT_FILE}" ]; then
      PROMPT="$(cat "${PROMPT_FILE}")"
    fi
    if [ -z "${JUDGEMENT}" ] || [ -z "${PROMPT}" ]; then
      echo "ERROR: Both --judgement and --prompt (or --prompt-file) are required." >&2
      exit 2
    fi
    PAYLOAD="$(JUDGEMENT="${JUDGEMENT}" PROMPT="${PROMPT}" AUTHOR="${AUTHOR}" node -e 'process.stdout.write(JSON.stringify({ judgement: process.env.JUDGEMENT, suggested_prompt: process.env.PROMPT, author: process.env.AUTHOR }))')"
    curl -fsSL -X POST "${HUB_URL}/api/workers/${SLUG}/advice" \
      "${AUTH_HEADERS[@]}" \
      -H "Content-Type: application/json" \
      -d "${PAYLOAD}"
    printf '\n'
    ;;
  *)
    echo "ERROR: Unknown command '${CMD}'. Expected: mode | list | post" >&2
    exit 2
    ;;
esac
