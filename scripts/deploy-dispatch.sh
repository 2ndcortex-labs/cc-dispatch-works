#!/usr/bin/env bash
# Deploy the CC Dispatch Works Dashboard + D1 Orderbook/Progress Cloudflare Worker
# and sync its encrypted Worker secrets directly from Google Secret Manager (zero secrets on disk).
#
# Usage:
#   ./scripts/deploy-dispatch.sh [--works <works>] [--subdomain <name>] [--d1-name <db>] [--lite]
#
# Defaults:
#   --subdomain cc-dispatch-works   -> https://cc-dispatch-works.<SCL_CF_DOMAIN>
#   --d1-name   cc-orchestrations-db (auto-discovered or created, schema.sql applied)
#   Daily Cron Trigger (03:00 UTC) prunes progress updates & terminal orders > 60 days old.
set -euo pipefail
export PATH="/workspace/.onboarding/bin:${HOME}/.local/node/bin:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"

SUBDOMAIN="${SCL_DISPATCH_SUBDOMAIN:-cc-dispatch-works}"
CUSTOM_HOSTNAME="${SCL_DISPATCH_HOSTNAME:-}"
D1_NAME="${SCL_D1_NAME:-cc-orchestrations-db}"
D1_ID=""
LITE_MODE=0
NAMESPACE_BY_WORKS=0
SUBDOMAIN_EXPLICIT=0
D1_NAME_EXPLICIT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --works|--roster|--fleet|--org)
      export SCL_ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    --subdomain)
      SUBDOMAIN="${2:?Missing value for --subdomain}"
      SUBDOMAIN_EXPLICIT=1
      shift 2
      ;;
    --hostname)
      CUSTOM_HOSTNAME="${2:?Missing value for --hostname}"
      shift 2
      ;;
    --d1-name)
      D1_NAME="${2:?Missing value for --d1-name}"
      D1_NAME_EXPLICIT=1
      shift 2
      ;;
    --d1-id)
      D1_ID="${2:?Missing value for --d1-id}"
      shift 2
      ;;
    --namespace|--multi-works)
      NAMESPACE_BY_WORKS=1
      shift
      ;;
    --lite)
      LITE_MODE=1
      shift
      ;;
    -h|--help)
      echo "Usage: deploy-dispatch.sh [--works <works>] [--subdomain <name>] [--d1-name <db>] [--d1-id <uuid>] [--multi-works] [--lite]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

# Allow multi-Works deployments on a single Cloudflare account without Worker/D1 collisions
if [ "${NAMESPACE_BY_WORKS}" -eq 1 ] && [ -n "${SCL_ORG:-}" ]; then
  WORKS_SAFE="$(printf '%s' "${SCL_ORG}" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9-]+/-/g; s/^-+|-+$//g' | cut -c1-36)"
  if [ -n "${WORKS_SAFE}" ]; then
    [ "${SUBDOMAIN_EXPLICIT}" -eq 0 ] && [ -z "${SCL_DISPATCH_SUBDOMAIN:-}" ] && SUBDOMAIN="cc-dispatch-${WORKS_SAFE}"
    [ "${D1_NAME_EXPLICIT}" -eq 0 ] && [ -z "${SCL_D1_NAME:-}" ] && D1_NAME="cc-orders-${WORKS_SAFE}-db"
  fi
fi

CLEAN_DOMAIN="$(printf '%s' "${SCL_CF_DOMAIN:?SCL_CF_DOMAIN required}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
HOSTNAME="${CUSTOM_HOSTNAME:-${SUBDOMAIN}.${CLEAN_DOMAIN}}"
ACCOUNT_ID="${SCL_CF_ACCOUNT_ID:?SCL_CF_ACCOUNT_ID required}"
CLEAN_CF_API_TOKEN="$(printf '%s' "${SCL_CF_API_TOKEN:?SCL_CF_API_TOKEN required}" | tr -d '\r\n' | sed -E 's/^[[:space:]"'"'"']+//; s/[[:space:]"'"'"']+$//; s/^[Bb][Ee][Aa][Rr][Ee][Rr][[:space:]]+//')"
ORG_LABEL="${SCL_ORG:-}"
WORKS_SAFE="$(printf '%s' "${ORG_LABEL}" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9-' '-' | sed -E 's/^-+//; s/-+$//')"
# Support multiple Works sharing a single GitHub Org:
# SCL_GITHUB_ORG (or owner extracted from SCL_SUPER_DOCS_REPO) identifies the GitHub owner/org,
# while SCL_ORG identifies this distinct Works instance.
EXPLICIT_DOCS_CLEAN="$(printf '%s' "${SCL_SUPER_DOCS_REPO:-}" | tr -d '\r\n ' | sed -E 's#^https?://github\.com/##; s#\.git$##; s#/*$##')"
DOCS_OWNER_HINT=""
case "${EXPLICIT_DOCS_CLEAN}" in
  */*) DOCS_OWNER_HINT="${EXPLICIT_DOCS_CLEAN%%/*}" ;;
esac
GH_ORG_LABEL="$(printf '%s' "${SCL_GITHUB_ORG:-${DOCS_OWNER_HINT:-${ORG_LABEL}}}" | tr -d '\r\n ' | sed -E 's#^@##; s#/*$##')"
GH_ORG_LOWER="$(printf '%s' "${GH_ORG_LABEL}" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9._-')"
if [ -n "${EXPLICIT_DOCS_CLEAN}" ]; then
  CLEAN_SUPER_DOCS_REPO="${EXPLICIT_DOCS_CLEAN}"
elif [ -n "${GH_ORG_LABEL}" ] && [ -n "${WORKS_SAFE}" ] && [ "${WORKS_SAFE}" != "${GH_ORG_LOWER}" ]; then
  CLEAN_SUPER_DOCS_REPO="${GH_ORG_LABEL}/cc-dispatch-super-docs-${WORKS_SAFE}"
else
  CLEAN_SUPER_DOCS_REPO="${GH_ORG_LABEL:+${GH_ORG_LABEL}/cc-dispatch-super-docs}"
fi
GCP_PROJECT_LABEL="${SCL_GCP_PROJECT:-}"
SUPER_RUNTIME_REPO_LABEL="$(printf '%s' "${SCL_SUPER_RUNTIME_REPO:-${GH_ORG_LABEL:+${GH_ORG_LABEL}/cc-dispatch-super}}" | tr -d '\r\n ' | sed -E 's#^https?://github\.com/##; s#\.git$##; s#/*$##')"
SUPER_DOCS_RO_TOKEN_VAL="${SCL_SUPER_DOCS_RO_TOKEN:-}"
SUPER_DOCS_RW_TOKEN_VAL="${SCL_SUPER_DOCS_RW_TOKEN:-}"
GITHUB_ADMIN_TOKEN_VAL="${SCL_GITHUB_ADMIN_TOKEN:-}"
ZONE_ID="${SCL_CF_ZONE_ID:-}"
WORKER_IMAGE_LABEL="${SCL_RAILWAY_WORKER_IMAGE:-${GH_ORG_LOWER:+ghcr.io/${GH_ORG_LOWER}/cc-railway-worker:latest}}"
NEXUS_PREFIX_LABEL="$(printf '%s' "${SCL_NEXUS_REPO_PREFIX:-}" | tr -d '\r\n ')"
RAILWAY_WORKSPACE_LABEL="${SCL_RAILWAY_WORKSPACE_ID:-}"
HIPPOCAMPUS_URL_LABEL="$(printf '%s' "${SCL_HIPPOCAMPUS_URL:-}" | tr -d '\r\n ' | sed -E 's#/*$##')"
HIPPOCAMPUS_NS_LABEL="$(printf '%s' "${SCL_HIPPOCAMPUS_NAMESPACE:-}" | tr -d '\r\n ')"

STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGE_DIR}"' EXIT
cp "${REPO_ROOT}/templates/fleet-dashboard/worker.mjs" "${STAGE_DIR}/worker.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/orderbook.mjs" "${STAGE_DIR}/orderbook.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/hippocampus.mjs" "${STAGE_DIR}/hippocampus.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/monitor-ui.mjs" "${STAGE_DIR}/monitor-ui.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/railway.mjs" "${STAGE_DIR}/railway.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/docs.mjs" "${STAGE_DIR}/docs.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/access.mjs" "${STAGE_DIR}/access.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/standup-constitution.mjs" "${STAGE_DIR}/standup-constitution.mjs"
cp "${REPO_ROOT}/templates/fleet-dashboard/schema.sql" "${STAGE_DIR}/schema.sql"

resolve_d1_id() {
  local raw=""
  raw="$(CLOUDFLARE_ACCOUNT_ID="${ACCOUNT_ID}" npx -y wrangler d1 list --json 2>/dev/null || true)"
  local id=""
  id="$(D1_RAW_JSON="${raw}" node - "${D1_NAME}" << 'NODE_EOF'
const target = process.argv[2];
const raw = String(process.env.D1_RAW_JSON || '').replace(/\x1b\[[0-9;]*m/g, '');
const start = raw.indexOf('[');
const end = raw.lastIndexOf(']');
if (start >= 0 && end > start) {
  try {
    const arr = JSON.parse(raw.slice(start, end + 1));
    const found = (Array.isArray(arr) ? arr : []).find((d) => d && d.name === target);
    const uuid = found?.uuid || found?.database_id || found?.id || '';
    if (uuid) process.stdout.write(String(uuid));
  } catch {
    // Ignore parse error and fall back
  }
}
NODE_EOF
  )"
  if [ -n "${id}" ]; then
    printf '%s' "${id}"
    return 0
  fi
  raw="$(CLOUDFLARE_ACCOUNT_ID="${ACCOUNT_ID}" npx -y wrangler d1 info "${D1_NAME}" --json 2>/dev/null || true)"
  D1_RAW_JSON="${raw}" node - << 'NODE_EOF'
const raw = String(process.env.D1_RAW_JSON || '').replace(/\x1b\[[0-9;]*m/g, '');
const start = raw.indexOf('{');
const end = raw.lastIndexOf('}');
if (start >= 0 && end > start) {
  try {
    const obj = JSON.parse(raw.slice(start, end + 1));
    const uuid = obj?.uuid || obj?.database_id || obj?.id || '';
    if (uuid) process.stdout.write(String(uuid));
  } catch {
    // Ignore
  }
}
NODE_EOF
}

echo "[deploy-dispatch] Pre-flight: verifying Wrangler authentication (uses 'wrangler login' OAuth or CLOUDFLARE_API_TOKEN, not SCL_CF_API_TOKEN)..."
if ! npx -y wrangler whoami >/dev/null 2>&1; then
  echo "ERROR: Wrangler is not authenticated. Run 'npx wrangler login' (or export CLOUDFLARE_API_TOKEN with Workers/D1 scope) and re-run deploy-dispatch.sh." >&2
  exit 1
fi

ACCESS_GATE_STATUS="UNKNOWN"
echo "[deploy-dispatch] Pre-flight: verifying Cloudflare Access gate covers https://${HOSTNAME} before touching D1 or Worker..."
ACCESS_GATE_OUT="$(CF_API_TOKEN_ENV="${CLEAN_CF_API_TOKEN}" node - "${ACCOUNT_ID}" "${HOSTNAME}" "${CLEAN_DOMAIN}" << 'NODE_EOF' || true
const [accountId, hostname, domain] = process.argv.slice(2);
const token = String(process.env.CF_API_TOKEN_ENV || '').trim();
if (!accountId || !hostname || !domain || !token) {
  console.log('GATE_STATUS=SKIPPED');
  process.exit(0);
}

async function listAllApps() {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/access/apps?per_page=100&page=${page}`, {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) return { error: `HTTP ${res.status}` };
    const chunk = Array.isArray(data.result) ? data.result : [];
    all.push(...chunk);
    const totalPages = Number(data.result_info?.total_pages || 1);
    if (page >= totalPages || chunk.length === 0) break;
  }
  return { apps: all };
}

function appHostEntries(a) {
  const out = new Set();
  if (a?.domain) out.add(String(a.domain).toLowerCase());
  for (const d of (Array.isArray(a?.self_hosted_domains) ? a.self_hosted_domains : [])) {
    if (d) out.add(String(d).toLowerCase());
  }
  for (const dest of (Array.isArray(a?.destinations) ? a.destinations : [])) {
    if (dest?.uri) out.add(String(dest.uri).toLowerCase());
  }
  return [...out];
}

(async () => {
  const res = await listAllApps();
  if (res.error) {
    console.log(`[deploy-dispatch] Pre-flight Note: Could not inspect Cloudflare Access apps (${res.error}).`);
    console.log(`GATE_STATUS=UNVERIFIED (${res.error})`);
    process.exit(0);
  }
  const wildcard = `*.${domain.toLowerCase()}`;
  const exactHost = hostname.toLowerCase();
  const gate = res.apps.find((a) => {
    if (!a || a.type !== 'self_hosted') return false;
    const entries = appHostEntries(a);
    return entries.includes(wildcard) || entries.includes(exactHost);
  });
  if (gate) {
    console.log(`[deploy-dispatch] Pre-flight OK: Access gate "${gate.name}" (${gate.id}) protects ${wildcard} / ${exactHost}.`);
    console.log(`GATE_STATUS=OK (${gate.name})`);
  } else {
    console.log(`[deploy-dispatch] WARNING: No Cloudflare Access self-hosted gate found covering ${wildcard} or ${exactHost} yet — ensure ${wildcard} or ${exactHost} is gated in Zero Trust Access!`);
    console.log(`GATE_STATUS=MISSING (no gate for ${wildcard} or ${exactHost})`);
  }
})().catch((e) => {
  console.log(`GATE_STATUS=ERROR (${e?.message || 'unknown'})`);
});
NODE_EOF
)"
printf '%s\n' "${ACCESS_GATE_OUT}" | grep -v '^GATE_STATUS=' || true
ACCESS_GATE_STATUS="$(printf '%s\n' "${ACCESS_GATE_OUT}" | grep '^GATE_STATUS=' | tail -n 1 | cut -d= -f2- || echo "UNKNOWN")"

echo "[deploy-dispatch] Ensuring D1 SQLite database '${D1_NAME}' exists..."
if [ -z "${D1_ID}" ]; then
  D1_ID="$(resolve_d1_id)"
fi

if [ -z "${D1_ID}" ]; then
  echo "[deploy-dispatch] Creating D1 database '${D1_NAME}'..."
  CLOUDFLARE_ACCOUNT_ID="${ACCOUNT_ID}" npx -y wrangler d1 create "${D1_NAME}" >/dev/null
  D1_ID="$(resolve_d1_id)"
fi

if [ -z "${D1_ID}" ]; then
  echo "ERROR: Could not resolve D1 database UUID for '${D1_NAME}'" >&2
  exit 1
fi
echo "[deploy-dispatch] Using D1 database '${D1_NAME}' (${D1_ID})."

AI_GATEWAY_ID_LABEL="${SCL_CF_AI_GATEWAY_ID:-}"
if [ -z "${AI_GATEWAY_ID_LABEL}" ] && [ -n "${ORG_LABEL}" ]; then
  AI_GATEWAY_ID_LABEL="$(printf 'cc-dispatch-%s' "${ORG_LABEL}" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9-]+/-/g; s/-+/-/g; s/^-+|-+$//g')"
fi
CF_AIG_TOKEN_VAL="${SCL_CF_AIG_TOKEN:-}"
ORG_GUIDEBOOKS_REPO_LABEL="${SCL_ORG_GUIDEBOOKS_REPO:-}"

node - "${STAGE_DIR}/wrangler.jsonc" "${SUBDOMAIN}" "${ACCOUNT_ID}" "${CLEAN_DOMAIN}" "${HOSTNAME}" "${ORG_LABEL}" "${D1_NAME}" "${D1_ID}" "${CLEAN_SUPER_DOCS_REPO}" "${GCP_PROJECT_LABEL}" "${SUPER_RUNTIME_REPO_LABEL}" "${ZONE_ID}" "${WORKER_IMAGE_LABEL}" "${RAILWAY_WORKSPACE_LABEL}" "${HIPPOCAMPUS_URL_LABEL}" "${HIPPOCAMPUS_NS_LABEL}" "${GH_ORG_LABEL}" "${NEXUS_PREFIX_LABEL}" "${AI_GATEWAY_ID_LABEL}" "${ORG_GUIDEBOOKS_REPO_LABEL}" << 'NODE_EOF'
const fs = require('node:fs');
const [outPath, name, accountId, domain, hostname, orgName, d1Name, d1Id, superDocsRepo, gcpProjectId, superRuntimeRepo, zoneId, workerImage, railwayWorkspaceId, hippocampusUrl, hippocampusNs, githubOrg, nexusRepoPrefix, aiGatewayId, orgGuidebooksRepo] = process.argv.slice(2);
const cfg = {
  name,
  main: 'worker.mjs',
  compatibility_date: '2026-11-24',
  account_id: accountId,
  workers_dev: false,
  observability: {
    enabled: true,
    traces: { enabled: true },
  },
  triggers: {
    crons: ['0 3 * * *'],
  },
  routes: [
    { pattern: hostname, custom_domain: true },
  ],
  d1_databases: [
    {
      binding: 'DB',
      database_name: d1Name,
      database_id: d1Id,
    },
  ],
  vars: {
    CF_ACCOUNT_ID: accountId,
    CF_DOMAIN: domain,
    ROSTER_NAME: orgName,
    ORG_NAME: orgName,
    ...(githubOrg ? { GITHUB_ORG: githubOrg } : {}),
    ...(nexusRepoPrefix ? { NEXUS_REPO_PREFIX: nexusRepoPrefix } : {}),
    ...(zoneId ? { CF_ZONE_ID: zoneId } : {}),
    ...(superDocsRepo ? { SUPER_DOCS_REPO: superDocsRepo } : {}),
    ...(gcpProjectId ? { GCP_PROJECT_ID: gcpProjectId } : {}),
    ...(superRuntimeRepo ? { SUPER_RUNTIME_REPO: superRuntimeRepo } : {}),
    ...(workerImage ? { RAILWAY_WORKER_IMAGE: workerImage } : {}),
    ...(railwayWorkspaceId ? { RAILWAY_WORKSPACE_ID: railwayWorkspaceId } : {}),
    ...(hippocampusUrl ? { HIPPOCAMPUS_URL: hippocampusUrl } : {}),
    ...(hippocampusNs ? { HIPPOCAMPUS_NAMESPACE: hippocampusNs } : {}),
    ...(aiGatewayId ? { CF_AI_GATEWAY_ID: aiGatewayId } : {}),
    ...(orgGuidebooksRepo ? { ORG_GUIDEBOOKS_REPO: orgGuidebooksRepo } : {}),
  },
};
fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
NODE_EOF

echo "[deploy-dispatch] Applying D1 schema.sql (idempotent)..."
(cd "${STAGE_DIR}" && npx -y wrangler d1 execute "${D1_NAME}" --remote --yes --file "${STAGE_DIR}/schema.sql" --config "${STAGE_DIR}/wrangler.jsonc" >/dev/null)

echo "[deploy-dispatch] Deploying Cloudflare Worker '${SUBDOMAIN}' to https://${HOSTNAME}..."
(cd "${STAGE_DIR}" && npx -y wrangler deploy --config "${STAGE_DIR}/wrangler.jsonc")

echo "[deploy-dispatch] Syncing encrypted Worker secrets in memory (never written to disk)..."
SECRETS_JSON="$(node - "${CLEAN_CF_API_TOKEN}" "${SCL_CF_ACCESS_CLIENT_ID:?SCL_CF_ACCESS_CLIENT_ID required}" "${SCL_CF_ACCESS_CLIENT_SECRET:?SCL_CF_ACCESS_CLIENT_SECRET required}" "${SCL_MCP_BASE_SECRET:-}" "${SCL_ORDERBOOK_INGEST_TOKEN:-}" "${SCL_GUIDEBOOK_TEMPLATES_TOKEN:-}" "${SCL_HIPPOCAMPUS_TOKEN:-}" "${SCL_RAILWAY_API_TOKEN:-}" "${SCL_GHCR_TOKEN:-}" "${SCL_GHCR_USERNAME:-}" "${SUPER_DOCS_RO_TOKEN_VAL}" "${SUPER_DOCS_RW_TOKEN_VAL}" "${GITHUB_ADMIN_TOKEN_VAL}" "${CF_AIG_TOKEN_VAL}" "${LITE_MODE}" << 'NODE_EOF'
const [cfToken, cid, csec, baseSecret, ingestTok, gbTemplatesTok, hippoTok, railwayTok, ghcrTok, ghcrUser, docsRoTok, docsRwTok, ghAdminTok, aigTok, liteRaw] = process.argv.slice(2);
const payload = {
  CF_API_TOKEN: cfToken,
  CF_ACCESS_CLIENT_ID: cid,
  CF_ACCESS_CLIENT_SECRET: csec,
};
if (liteRaw !== '1' && baseSecret) {
  payload.MCP_BASE_SECRET = baseSecret;
}
if (ingestTok) {
  payload.ORDERBOOK_INGEST_TOKEN = ingestTok;
}
if (gbTemplatesTok) {
  payload.GUIDEBOOK_TEMPLATES_TOKEN = gbTemplatesTok;
}
if (hippoTok) {
  payload.HIPPOCAMPUS_TOKEN = hippoTok;
}
if (railwayTok) {
  payload.RAILWAY_API_TOKEN = railwayTok;
}
if (ghcrTok) {
  payload.GHCR_TOKEN = ghcrTok;
}
if (ghcrUser) {
  payload.GHCR_USERNAME = ghcrUser;
}
if (docsRoTok) {
  payload.SUPER_DOCS_RO_TOKEN = docsRoTok;
}
if (docsRwTok) {
  payload.SUPER_DOCS_RW_TOKEN = docsRwTok;
}
if (ghAdminTok) {
  payload.GITHUB_ADMIN_TOKEN = ghAdminTok;
}
if (aigTok) {
  payload.CF_AIG_TOKEN = aigTok;
}
process.stdout.write(JSON.stringify(payload));
NODE_EOF
)"

printf '%s' "${SECRETS_JSON}" | (cd "${STAGE_DIR}" && npx -y wrangler secret bulk --config "${STAGE_DIR}/wrangler.jsonc")

echo "[deploy-dispatch] Ensuring per-Works Cloudflare Access path-scoped Bypass app for ${HOSTNAME}..."
ACCESS_BYPASS_OUT="$(CF_API_TOKEN_ENV="${CLEAN_CF_API_TOKEN}" node - "${ACCOUNT_ID}" "${HOSTNAME}" << 'NODE_EOF' || true
const [accountId, hostname] = process.argv.slice(2);
const token = String(process.env.CF_API_TOKEN_ENV || '').trim();
if (!accountId || !hostname || !token) {
  console.log('BYPASS_STATUS=SKIPPED');
  process.exit(0);
}

const hostLower = hostname.toLowerCase();
const appName = `CC Dispatch Works (${hostname}) — Token-Gated Public Endpoints`;
const domains = [
  `${hostname}/mcp/project`,
  `${hostname}/api/standup/ingest/*`,
  `${hostname}/api/orders/ingest`,
  `${hostname}/api/ideas/ingest`,
  `${hostname}/api/guidebook-templates`,
  `${hostname}/api/guidebook-templates/*`,
  `${hostname}/api/llm/*`,
  `${hostname}/api/sub-ticket/*`,
];

async function cfReq(method, path, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data = {};
  try { data = await res.json(); } catch {}
  return { ok: res.ok && data.success !== false, status: res.status, data };
}

function collectAppDomains(app) {
  const set = new Set();
  if (app?.domain) set.add(String(app.domain).trim().toLowerCase());
  for (const d of (Array.isArray(app?.self_hosted_domains) ? app.self_hosted_domains : [])) {
    if (d) set.add(String(d).trim().toLowerCase());
  }
  for (const dest of (Array.isArray(app?.destinations) ? app.destinations : [])) {
    if (dest?.uri) set.add(String(dest.uri).trim().toLowerCase());
  }
  return [...set];
}

function hostOfEntry(entry) {
  return String(entry || '').toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
}

(async () => {
  const apps = [];
  for (let page = 1; page <= 20; page++) {
    const listed = await cfReq('GET', `/accounts/${accountId}/access/apps?per_page=100&page=${page}`);
    if (!listed.ok) {
      if (listed.status === 401 || listed.status === 403) {
        console.log('[deploy-dispatch] Note: SCL_CF_API_TOKEN does not include Access Apps write scope — ensure the path-scoped Bypass app exists via Cloudflare MCP (see cc-dispatch-works-setup Step 3.4).');
      } else {
        console.log(`[deploy-dispatch] Note: Could not inspect Cloudflare Access apps (HTTP ${listed.status}).`);
      }
      console.log(`BYPASS_STATUS=WARNING (inspect failed: HTTP ${listed.status})`);
      process.exit(0);
    }
    const chunk = Array.isArray(listed.data?.result) ? listed.data.result : [];
    apps.push(...chunk);
    const totalPages = Number(listed.data?.result_info?.total_pages || 1);
    if (page >= totalPages || chunk.length === 0) break;
  }

  // Match strictly by hostname-scoped Bypass paths (or exact per-hostname appName) — NEVER by legacy global appName alone!
  const matching = apps.filter((a) => {
    if (!a || a.type !== 'self_hosted') return false;
    const entries = collectAppDomains(a);
    const hasOurBypassPath = entries.some((e) => e.startsWith(`${hostLower}/`));
    return hasOurBypassPath || a.name === appName;
  });

  if (matching.length > 1) {
    const summary = matching.map((a) => `"${a.name}" (${a.id})`).join(', ');
    console.log(`[deploy-dispatch] ERROR (fail-closed): Found ${matching.length} Cloudflare Access Bypass apps matching ${hostname}: ${summary}. Deduplicate them before re-running.`);
    console.log(`BYPASS_STATUS=FAILED (duplicate Bypass apps: ${matching.length})`);
    process.exit(0);
  }

  const existing = matching[0] || null;
  if (existing) {
    const entries = collectAppDomains(existing);
    const foreignHosts = [...new Set(entries.map(hostOfEntry).filter((h) => h && h !== hostLower))];
    if (foreignHosts.length > 0) {
      console.log(`[deploy-dispatch] ERROR (fail-closed): Access app "${existing.name}" (${existing.id}) also owns other Works host(s): ${foreignHosts.join(', ')}. Refusing to overwrite it!`);
      console.log(`BYPASS_STATUS=FAILED (cross-Works collision with ${foreignHosts.join(', ')})`);
      process.exit(0);
    }
  }

  const appBody = {
    name: appName,
    type: 'self_hosted',
    domain: domains[0],
    self_hosted_domains: domains,
    session_duration: '24h',
    app_launcher_visible: false,
  };

  let app = null;
  if (existing) {
    const upd = await cfReq('PUT', `/accounts/${accountId}/access/apps/${existing.id}`, appBody);
    if (!upd.ok) {
      console.log(`[deploy-dispatch] Note: Could not update Access Bypass app (HTTP ${upd.status}).`);
      console.log(`BYPASS_STATUS=WARNING (update failed: HTTP ${upd.status})`);
      process.exit(0);
    }
    app = upd.data.result;
  } else {
    const crt = await cfReq('POST', `/accounts/${accountId}/access/apps`, appBody);
    if (!crt.ok) {
      console.log(`[deploy-dispatch] Note: Could not create Access Bypass app (HTTP ${crt.status}).`);
      console.log(`BYPASS_STATUS=WARNING (create failed: HTTP ${crt.status})`);
      process.exit(0);
    }
    app = crt.data.result;
  }

  const pols = await cfReq('GET', `/accounts/${accountId}/access/apps/${app.id}/policies`);
  const hasBypass = Array.isArray(pols.data?.result) && pols.data.result.some((p) => p && p.decision === 'bypass');
  if (!hasBypass) {
    const crtPol = await cfReq('POST', `/accounts/${accountId}/access/apps/${app.id}/policies`, {
      name: 'Bypass (App-Enforced Token Auth)',
      decision: 'bypass',
      precedence: 1,
      include: [{ everyone: {} }],
    });
    if (!crtPol.ok) {
      console.log(`[deploy-dispatch] Note: Could not attach Bypass policy (HTTP ${crtPol.status}).`);
      console.log(`BYPASS_STATUS=WARNING (policy attach failed: HTTP ${crtPol.status})`);
      process.exit(0);
    }
  }
  console.log(`[deploy-dispatch] Verified Cloudflare Access Bypass app "${app.name}" (${app.id}) for ${domains.length} token-gated paths.`);
  console.log(`BYPASS_STATUS=OK (${domains.length} paths on ${app.id})`);
})().catch((e) => {
  console.log(`BYPASS_STATUS=ERROR (${e?.message || 'unknown'})`);
});
NODE_EOF
)"
printf '%s\n' "${ACCESS_BYPASS_OUT}" | grep -v '^BYPASS_STATUS=' || true
ACCESS_BYPASS_STATUS="$(printf '%s\n' "${ACCESS_BYPASS_OUT}" | grep '^BYPASS_STATUS=' | tail -n 1 | cut -d= -f2- || echo "UNKNOWN")"

echo "[deploy-dispatch] Ensuring 1:1 Cloudflare AI Gateway (${AI_GATEWAY_ID_LABEL:-none}) with authentication enabled..."
AI_GATEWAY_OUT="$(CF_API_TOKEN_ENV="${CLEAN_CF_API_TOKEN}" node - "${ACCOUNT_ID}" "${AI_GATEWAY_ID_LABEL}" << 'NODE_EOF' || true
const [accountId, gwId] = process.argv.slice(2);
const token = String(process.env.CF_API_TOKEN_ENV || '').trim();
if (!accountId || !gwId || !token) {
  console.log('AIG_STATUS=SKIPPED');
  process.exit(0);
}
async function cfReq(method, path, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && data.success !== false, status: res.status, data };
}
(async () => {
  const existing = await cfReq('GET', `/accounts/${accountId}/ai-gateway/gateways/${encodeURIComponent(gwId)}`);
  if (existing.ok && existing.data?.result?.id) {
    console.log(`[deploy-dispatch] Verified Cloudflare AI Gateway "${gwId}" (authentication=${Boolean(existing.data.result.authentication)}).`);
    console.log(`AIG_STATUS=OK (${gwId} — BYOK ready)`);
    process.exit(0);
  }
  if (existing.status === 401 || existing.status === 403) {
    console.log(`[deploy-dispatch] Note: Cloudflare API token lacks AI Gateway: Edit scope (HTTP ${existing.status}); create "${gwId}" manually in Cloudflare AI Gateway or add AI Gateway: Edit + Run.`);
    console.log(`AIG_STATUS=SKIPPED (token lacks AI Gateway: Edit)`);
    process.exit(0);
  }
  const crt = await cfReq('POST', `/accounts/${accountId}/ai-gateway/gateways`, {
    id: gwId,
    authentication: true,
    collect_logs: true,
    cache_invalidate_on_update: true,
    cache_ttl: 0,
    rate_limiting_interval: 0,
    rate_limiting_limit: 0,
    rate_limiting_technique: 'fixed',
  });
  if (!crt.ok) {
    console.log(`[deploy-dispatch] Note: Could not create AI Gateway "${gwId}" (HTTP ${crt.status}).`);
    console.log(`AIG_STATUS=WARNING (create failed: HTTP ${crt.status})`);
    process.exit(0);
  }
  console.log(`[deploy-dispatch] Created Cloudflare AI Gateway "${gwId}" (authenticated, logging enabled).`);
  console.log(`AIG_STATUS=OK (${gwId} — created, add BYOK keys in Cloudflare Dashboard)`);
})().catch((e) => {
  console.log(`AIG_STATUS=ERROR (${e?.message || 'unknown'})`);
});
NODE_EOF
)"
printf '%s\n' "${AI_GATEWAY_OUT}" | grep -v '^AIG_STATUS=' || true
AI_GATEWAY_STATUS="$(printf '%s\n' "${AI_GATEWAY_OUT}" | grep '^AIG_STATUS=' | tail -n 1 | cut -d= -f2- || echo "UNKNOWN")"

unset SECRETS_JSON CLEAN_CF_API_TOKEN SUPER_DOCS_RO_TOKEN_VAL SUPER_DOCS_RW_TOKEN_VAL GITHUB_ADMIN_TOKEN_VAL CF_AIG_TOKEN_VAL

echo ""
echo "[deploy-dispatch] Deployment Summary:"
echo "  - Worker & D1:     OK (https://${HOSTNAME})"
echo "  - Access Gate:     ${ACCESS_GATE_STATUS}"
echo "  - Access Bypass:   ${ACCESS_BYPASS_STATUS}"
echo "  - AI Gateway:      ${AI_GATEWAY_STATUS}"
