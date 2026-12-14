#!/usr/bin/env bash
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

PROJECT_SLUG="${1:?Usage: mcp-call.sh [--org <org>] <project-slug> <tmux|files> <method> [params-json]}"
SERVICE="${2:?Usage: mcp-call.sh [--org <org>] <project-slug> <tmux|files> <method> [params-json]}"
METHOD="${3:?Usage: mcp-call.sh [--org <org>] <project-slug> <tmux|files> <method> [params-json]}"
PARAMS_JSON="${4-}"
[ -n "${PARAMS_JSON}" ] || PARAMS_JSON="{}"

if [ "${METHOD}" = "status" ]; then
  echo "ERROR: 'status' is not an MCP JSON-RPC method. Use './scripts/wait-for-claude.sh ${PROJECT_SLUG} --state' for Claude/pause state, or './scripts/mcp-call.sh ${PROJECT_SLUG} ${SERVICE} tools/list {}' / 'tools/call' (e.g. list-sessions, capture-pane)." >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ "${SERVICE}" = "tmux" ] && [ -f "${SCRIPT_DIR}/session-role-guard.sh" ]; then
  # shellcheck disable=SC1091
  source "${SCRIPT_DIR}/session-role-guard.sh"
  cc_require_super_session "${SCRIPT_DIR}"
fi
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

SESSION_FILE="/tmp/cc-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env"
if [ -f "${SESSION_FILE}" ]; then
  # shellcheck disable=SC1090
  source "${SESSION_FILE}"
elif [ -z "${SCL_ORG:-}" ] && [ -f "/tmp/cc-session-${PROJECT_SLUG}.env" ]; then
  # shellcheck disable=SC1090
  source "/tmp/cc-session-${PROJECT_SLUG}.env"
else
  CLEAN_DOMAIN=$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required}" | tr -d '\r\n ' | sed -E 's/^\*\.//')
  export WORKER_URL="https://${PROJECT_SLUG}.${CLEAN_DOMAIN}"
  if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
    export WORKER_TOKEN="$("${SCRIPT_DIR}/derive-token.sh" "${PROJECT_SLUG}")"
  else
    export WORKER_TOKEN="${SCL_MCP_BEARER_TOKEN:?SCL_MCP_BEARER_TOKEN or SCL_MCP_BASE_SECRET required}"
  fi
fi

node - "${WORKER_URL}" "${SERVICE}" "${METHOD}" "${PARAMS_JSON}" << 'NODE_EOF'
const [workerUrl, service, method, paramsRaw] = process.argv.slice(2);
const params = JSON.parse(paramsRaw || "{}");

const headers = {
  "CF-Access-Client-Id": process.env.SCL_CF_ACCESS_CLIENT_ID || "",
  "CF-Access-Client-Secret": process.env.SCL_CF_ACCESS_CLIENT_SECRET || "",
  "Authorization": `Bearer ${process.env.WORKER_TOKEN}`
};

const sseUrl = `${workerUrl}/${service}/sse`;
const controller = new AbortController();
const timeoutSec = Math.max(15, Number(process.env.MCP_CALL_TIMEOUT_SEC || 75));
let timeout = setTimeout(() => {
  console.error(`ERROR: MCP SSE request timed out after ${timeoutSec}s`);
  controller.abort();
  process.exit(1);
}, timeoutSec * 1000);

async function postJsonRpc(postUrl, payload, extraHeaders = {}) {
  const postRes = await fetch(postUrl, {
    method: "POST",
    headers: { ...headers, ...extraHeaders, "Content-Type": "application/json" },
    signal: controller.signal,
    body: JSON.stringify(payload)
  });
  if (postRes.ok) return;

  const errText = await postRes.text();
  let parsedErr = null;
  let detail = errText;
  try {
    parsedErr = JSON.parse(errText);
    detail = parsedErr?.error?.message || parsedErr?.error || parsedErr?.message || errText;
  } catch {}
  if (postRes.status === 429 && parsedErr?.error?.code === -32029 && parsedErr?.error?.data?.sendAtMs) {
    const td = parsedErr.error.data;
    const waitSec = Math.max(1, Number(td.retryAfterSec || Math.ceil(Number(td.waitMs || 20000) / 1000)));
    console.error(`[mcp-call] Subscription pacing ticket #${td.seq}: waiting ${waitSec}s until ${td.sendAt}...`);
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      controller.abort();
      console.error(`ERROR: MCP SSE request timed out after ${waitSec + timeoutSec}s`);
      process.exit(124);
    }, (waitSec + timeoutSec + 15) * 1000);
    await new Promise((r) => setTimeout(r, waitSec * 1000));
    return postJsonRpc(postUrl, payload, {
      "X-Sub-Ticket-Seq": String(td.seq),
      "X-Sub-Ticket-Send-At": String(td.sendAtMs),
    });
  }
  clearTimeout(timeout);
  controller.abort();
  if (postRes.status === 423) {
    console.error(`[mcp-call] HTTP 423 Locked (${payload.method}): ${detail}`);
    process.exit(42);
  }
  throw new Error(`MCP POST ${payload.method} failed (${postRes.status}): ${detail}`);
}

async function main() {
  const res = await fetch(sseUrl, { headers, signal: controller.signal });
  if (!res.ok) {
    throw new Error(`SSE connect failed (${res.status}): ${await res.text()}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let postUrl = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith("data: ")) {
        const data = line.slice(6).trim();
        if (!postUrl && (data.startsWith("/") || data.startsWith("http"))) {
          postUrl = data.startsWith("http") ? data : new URL(data, workerUrl).toString();
          await postJsonRpc(postUrl, {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "cc-orchestrator", version: "1.0.0" }
            }
          });
        } else if (data.startsWith("{")) {
          const msg = JSON.parse(data);
          if (msg.id === 1 && postUrl) {
            await postJsonRpc(postUrl, { jsonrpc: "2.0", method: "notifications/initialized" });
            await postJsonRpc(postUrl, { jsonrpc: "2.0", id: 2, method, params });
          } else if (msg.id === 2) {
            clearTimeout(timeout);
            console.log(JSON.stringify(msg.result ?? msg, null, 2));
            controller.abort();
            process.exit(msg.error ? 1 : 0);
          }
        }
      }
    }
  }
}

main().catch((err) => {
  if (err.name !== "AbortError") {
    console.error(err.message || err);
    process.exit(1);
  }
});
NODE_EOF
