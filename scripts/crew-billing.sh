#!/usr/bin/env bash
# Inspect or switch the billing/auth mode of an isolated Railway Claude Code crew (cc-<slug> or legacy rw-<slug>).
# Admin-only script (lives in cc-dispatch-works; NOT synced to cc-super).
#
# Supported modes:
#   interactive    Persistent claude.ai OAuth (Remote Control enabled; restores parked .credentials.json)
#   anthropic-api  Direct Anthropic API key (pay-as-you-go; pulls SCL_ANTHROPIC_API_KEY from GSM; parks OAuth)
#   openrouter     OpenRouter Anthropic-compatible API (pulls SCL_OPENROUTER_API_KEY from GSM; parks OAuth)
#
# Usage:
#   ./scripts/crew-billing.sh [--works <works>] status <slug>
#   ./scripts/crew-billing.sh [--works <works>] set <slug> <interactive|anthropic-api|openrouter> [--model <model-id>] [--base-url <url>] [--no-wait]
set -euo pipefail

case "${1:-}" in
  --works|--roster|--fleet|--org)
    export SCL_ORG="${2:?Missing value for $1}"
    shift 2
    ;;
esac

CMD="${1:?Usage: crew-billing.sh [--works <works>] <status|set> <slug> ...}"
shift
if [ "${CMD}" = "-h" ] || [ "${CMD}" = "--help" ]; then
  echo "Usage: crew-billing.sh [--works <works>] <status|set> <slug> [interactive|anthropic-api|openrouter] [--model <id>] [--base-url <url>] [--no-wait]"
  exit 0
fi

SLUG="${1:?Missing <slug> argument}"
shift

if ! printf '%s' "${SLUG}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then
  echo "ERROR: Invalid crew slug '${SLUG}'" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
WORKER_URL="https://${SLUG}.${CLEAN_DOMAIN}"
if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
  WORKER_TOKEN="$("${SCRIPT_DIR}/derive-token.sh" "${SLUG}")"
else
  WORKER_TOKEN="${SCL_MCP_BEARER_TOKEN:?SCL_MCP_BASE_SECRET or SCL_MCP_BEARER_TOKEN required}"
fi

show_live_status() {
  node - "${WORKER_URL}/orchestration/status" "${WORKER_TOKEN}" "${SLUG}" << 'NODE_EOF'
const [url, token, slug] = process.argv.slice(2);
const headers = {
  'CF-Access-Client-Id': process.env.SCL_CF_ACCESS_CLIENT_ID || '',
  'CF-Access-Client-Secret': process.env.SCL_CF_ACCESS_CLIENT_SECRET || '',
  Authorization: `Bearer ${token}`,
};
fetch(url, { headers, signal: AbortSignal.timeout(10000) })
  .then(async (res) => {
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      console.error(`[crew-billing] HTTP ${res.status} from ${url}`);
      process.exit(1);
    }
    const b = data.billing || { mode: 'interactive', isApiBilled: false, providerHost: 'claude.ai', sessionCostUsd: null };
    console.log(JSON.stringify({
      crew: slug,
      billing: b,
      claudeActivity: data.claudeActivity || data.state || 'unknown',
      planMode: data.rationing?.planMode || 'normal',
    }, null, 2));
  })
  .catch((err) => {
    console.error(`[crew-billing] ERROR: ${err.message || err}`);
    process.exit(1);
  });
NODE_EOF
}

case "${CMD}" in
  status)
    show_live_status
    ;;

  set)
    MODE="${1:?Usage: crew-billing.sh set <slug> <interactive|anthropic-api|openrouter> [--model <id>] [--base-url <url>] [--no-wait]}"
    shift
    MODEL=""
    BASE_URL="https://openrouter.ai/api"
    WAIT_HEALTH=1
    while [ $# -gt 0 ]; do
      case "$1" in
        --model)    MODEL="${2:?Missing value for --model}"; shift 2 ;;
        --base-url) BASE_URL="${2:?Missing value for --base-url}"; shift 2 ;;
        --no-wait)  WAIT_HEALTH=0; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done

    RAILWAY_TOK="${SCL_RAILWAY_API_TOKEN:?SCL_RAILWAY_API_TOKEN required to update Railway variables}"
    UPSERT_JSON="{}"
    DELETE_KEYS=""

    case "${MODE}" in
      interactive)
        echo "[crew-billing] Switching 'cc-${SLUG}' -> interactive (claude.ai OAuth, Remote Control enabled)..."
        DELETE_KEYS="ANTHROPIC_API_KEY,ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN,ANTHROPIC_DEFAULT_SONNET_MODEL,ANTHROPIC_DEFAULT_OPUS_MODEL,ANTHROPIC_DEFAULT_HAIKU_MODEL,CLAUDE_CODE_OAUTH_TOKEN"
        ;;

      anthropic-api)
        API_KEY="${SCL_ANTHROPIC_API_KEY:-}"
        if [ -z "${API_KEY}" ]; then
          echo "ERROR: SCL_ANTHROPIC_API_KEY is not set (add to GSM 'cc-dispatch-admin' or export it in your shell)." >&2
          exit 1
        fi
        echo "[crew-billing] Switching 'cc-${SLUG}' -> anthropic-api (pay-as-you-go; Remote Control disabled; consumer OAuth parked)..."
        DELETE_KEYS="ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN,CLAUDE_CODE_OAUTH_TOKEN"
        if [ -n "${MODEL}" ]; then
          UPSERT_JSON="$(API_KEY_ENV="${API_KEY}" MODEL_ENV="${MODEL}" node -e 'console.log(JSON.stringify({ ANTHROPIC_API_KEY: process.env.API_KEY_ENV, ANTHROPIC_DEFAULT_SONNET_MODEL: process.env.MODEL_ENV }))')"
        else
          DELETE_KEYS="${DELETE_KEYS},ANTHROPIC_DEFAULT_SONNET_MODEL"
          UPSERT_JSON="$(API_KEY_ENV="${API_KEY}" node -e 'console.log(JSON.stringify({ ANTHROPIC_API_KEY: process.env.API_KEY_ENV }))')"
        fi
        unset API_KEY
        ;;

      openrouter)
        OR_KEY="${SCL_OPENROUTER_API_KEY:-}"
        if [ -z "${OR_KEY}" ]; then
          echo "ERROR: SCL_OPENROUTER_API_KEY is not set (add to GSM 'cc-dispatch-admin' or export it in your shell)." >&2
          exit 1
        fi
        echo "[crew-billing] Switching 'cc-${SLUG}' -> openrouter (${BASE_URL}; Remote Control disabled; consumer OAuth parked)..."
        DELETE_KEYS="CLAUDE_CODE_OAUTH_TOKEN"
        if [ -n "${MODEL}" ]; then
          UPSERT_JSON="$(BASE_URL_ENV="${BASE_URL}" OR_KEY_ENV="${OR_KEY}" MODEL_ENV="${MODEL}" node -e 'console.log(JSON.stringify({ ANTHROPIC_BASE_URL: process.env.BASE_URL_ENV, ANTHROPIC_AUTH_TOKEN: process.env.OR_KEY_ENV, ANTHROPIC_API_KEY: "", ANTHROPIC_DEFAULT_SONNET_MODEL: process.env.MODEL_ENV }))')"
        else
          DELETE_KEYS="${DELETE_KEYS},ANTHROPIC_DEFAULT_SONNET_MODEL"
          UPSERT_JSON="$(BASE_URL_ENV="${BASE_URL}" OR_KEY_ENV="${OR_KEY}" node -e 'console.log(JSON.stringify({ ANTHROPIC_BASE_URL: process.env.BASE_URL_ENV, ANTHROPIC_AUTH_TOKEN: process.env.OR_KEY_ENV, ANTHROPIC_API_KEY: "" }))')"
        fi
        unset OR_KEY
        ;;

      *)
        echo "ERROR: Unsupported billing mode '${MODE}'. Expected: interactive, anthropic-api, openrouter" >&2
        exit 2
        ;;
    esac

    RAILWAY_PROJ="$(RW_TOK="${RAILWAY_TOK}" RW_WS="${SCL_RAILWAY_WORKSPACE_ID:-}" RW_SLUG="${SLUG}" RW_UPSERT="${UPSERT_JSON}" RW_DELETE="${DELETE_KEYS}" node - << 'NODE_EOF'
const token = String(process.env.RW_TOK || '').trim().replace(/^Bearer\s+/i, '');
const expectedWs = String(process.env.RW_WS || '').trim();
const slug = String(process.env.RW_SLUG || '').trim();
const upsert = JSON.parse(process.env.RW_UPSERT || '{}');
const deleteKeys = String(process.env.RW_DELETE || '').split(',').map((s) => s.trim()).filter(Boolean);
const url = (process.env.SCL_RAILWAY_GRAPHQL_URL || 'https://backboard.railway.com/graphql/v2').trim();

async function gql(query, variables = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || (Array.isArray(data.errors) && data.errors.length)) {
    throw new Error(data?.errors?.[0]?.message || `Railway GraphQL HTTP ${res.status}`);
  }
  return data.data || {};
}

(async () => {
  let workspaces = [];
  try {
    const d = await gql('query { apiToken { workspaces { id name } } }');
    if (Array.isArray(d?.apiToken?.workspaces)) workspaces = d.apiToken.workspaces;
  } catch {}
  if (!workspaces.length) {
    const d = await gql('query { me { workspaces { id name } } }');
    if (Array.isArray(d?.me?.workspaces)) workspaces = d.me.workspaces;
  }
  const ws = expectedWs ? workspaces.find((w) => w.id === expectedWs) : workspaces[0];
  if (!ws?.id) throw new Error('No accessible Railway workspace found for SCL_RAILWAY_API_TOKEN.');

  const wsData = await gql(
    `query($workspaceId: String!) {
      workspace(workspaceId: $workspaceId) {
        projects { edges { node { id name environments { edges { node { id name } } } services { edges { node { id name } } } } } }
      }
    }`,
    { workspaceId: ws.id }
  );
  const nodes = (wsData?.workspace?.projects?.edges || []).map((e) => e?.node).filter(Boolean);
  const proj = nodes.find((p) => p.name === `cc-${slug}`) || nodes.find((p) => p.name === `rw-${slug}`);
  if (!proj) throw new Error(`Railway project cc-${slug} / rw-${slug} not found in workspace ${ws.name} (${ws.id}).`);

  const envNode = (proj.environments?.edges || []).map((e) => e?.node).find((e) => e?.name === 'production')
    || (proj.environments?.edges || [])[0]?.node;
  const svcNode = (proj.services?.edges || []).map((e) => e?.node).find((s) => s?.name === 'worker')
    || (proj.services?.edges || [])[0]?.node;
  if (!envNode || !svcNode) throw new Error(`Missing environment/service on ${proj.name}.`);

  for (const key of deleteKeys) {
    try {
      await gql(
        `mutation($input: VariableDeleteInput!) { variableDelete(input: $input) }`,
        { input: { projectId: proj.id, environmentId: envNode.id, serviceId: svcNode.id, name: key } }
      );
    } catch {}
  }
  if (Object.keys(upsert).length > 0) {
    await gql(
      `mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }`,
      { input: { projectId: proj.id, environmentId: envNode.id, serviceId: svcNode.id, variables: upsert } }
    );
  }
  process.stdout.write(proj.name);
})();
NODE_EOF
    )"
    unset RAILWAY_TOK UPSERT_JSON DELETE_KEYS

    echo "[crew-billing] Railway variables updated for '${RAILWAY_PROJ}' (container will redeploy automatically)."
    if [ "${WAIT_HEALTH}" = "1" ]; then
      echo "[crew-billing] Waiting up to 90s for live billing mode '${MODE}' on ${WORKER_URL}..."
      for _ in $(seq 1 18); do
        sleep 5
        LIVE_MODE="$(node - "${WORKER_URL}/orchestration/status" "${WORKER_TOKEN}" << 'NODE_EOF' 2>/dev/null || true
const [url, token] = process.argv.slice(2);
fetch(url, {
  headers: {
    'CF-Access-Client-Id': process.env.SCL_CF_ACCESS_CLIENT_ID || '',
    'CF-Access-Client-Secret': process.env.SCL_CF_ACCESS_CLIENT_SECRET || '',
    Authorization: `Bearer ${token}`,
  },
  signal: AbortSignal.timeout(5000),
}).then((r) => r.json()).then((d) => {
  if (d?.billing?.mode) process.stdout.write(String(d.billing.mode));
}).catch(() => {});
NODE_EOF
        )"
        if [ "${LIVE_MODE}" = "${MODE}" ] || { [ "${MODE}" = "openrouter" ] && [ "${LIVE_MODE}" = "custom-api" ]; }; then
          echo "[crew-billing] Verified live billing mode: ${LIVE_MODE}"
          show_live_status
          exit 0
        fi
      done
      echo "[crew-billing] Timed out waiting for redeploy; check live status with: ./scripts/crew-billing.sh status ${SLUG}" >&2
    fi
    ;;

  *)
    echo "ERROR: Unknown command '${CMD}'. Expected: status, set" >&2
    exit 2
    ;;
esac
