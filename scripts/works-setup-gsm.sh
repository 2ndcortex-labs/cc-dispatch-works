#!/usr/bin/env bash
# Interactive setup script for onboarding a Works onto Google Cloud Secret Manager.
# Run directly in your local terminal (never inside an AI chat session).
# Secret values are read with echo disabled and piped straight to Secret Manager —
# nothing is printed or written to disk.
#
# Usage:
#   ./scripts/works-setup-gsm.sh [works-slug] [gcp-project-id] [--github-org <gh-org>] [--cf-domain <domain>] [--cf-zone-id <id>] [--cf-account-id <id>] [--copy-cf-from <existing-works>] [--advanced]
#   ./scripts/works-setup-gsm.sh --works <works-slug> --set-shared-key <KEY_NAME>
#   ./scripts/works-setup-gsm.sh --works <works-slug> --set-admin-key <KEY_NAME>
set -euo pipefail

export PATH="/workspace/.onboarding/bin:${HOME}/.local/node/bin:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ ! -t 0 ]; then
  echo "ERROR: Run this script directly in an interactive terminal (not piped or inside chat)." >&2
  exit 1
fi

if ! command -v gcloud >/dev/null 2>&1; then
  echo "ERROR: 'gcloud' CLI is not on PATH. Install Google Cloud CLI first." >&2
  exit 1
fi

restore_tty() {
  stty echo 2>/dev/null || true
}
trap restore_tty EXIT INT TERM

validate_org_name() {
  local name="$1"
  case "${name}" in
    ''|-*|*[!a-z0-9-]*)
      echo "ERROR: Org name must use lowercase letters, numbers, and hyphens only (got: '${name}')" >&2
      exit 2
      ;;
  esac
}

trim_ws() {
  local s="$1"
  s="${s%$'\r'}"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "${s}"
}

prompt_plain() {
  local label="$1"
  local default_val="${2:-}"
  local reply=""
  if [ -n "${default_val}" ]; then
    printf "%s [%s]: " "${label}" "${default_val}" >&2
  else
    printf "%s: " "${label}" >&2
  fi
  IFS= read -r reply
  reply="$(trim_ws "${reply}")"
  if [ -z "${reply}" ]; then
    reply="${default_val}"
  fi
  printf '%s' "${reply}"
}

prompt_secret() {
  local label="$1"
  local allow_empty="${2:-0}"
  local reply=""
  while true; do
    printf "%s (hidden): " "${label}" >&2
    stty -echo
    IFS= read -r reply
    stty echo 2>/dev/null || true
    printf "\n" >&2
    reply="$(trim_ws "${reply}")"
    if [ -n "${reply}" ] || [ "${allow_empty}" = "1" ]; then
      printf '%s' "${reply}"
      return 0
    fi
    echo "  Value cannot be empty. Please try again." >&2
  done
}

upsert_secret() {
  local project="$1"
  local cfg="$2"
  local name="$3"
  local payload="$4"

  if gcloud secrets describe "${name}" --project="${project}" --configuration="${cfg}" >/dev/null 2>&1; then
    printf '%s\n' "${payload}" | gcloud secrets versions add "${name}" \
      --project="${project}" \
      --configuration="${cfg}" \
      --data-file=- >/dev/null
    echo "[OK] Added new version to Secret Manager secret '${name}' in project '${project}'."
  else
    printf '%s\n' "${payload}" | gcloud secrets create "${name}" \
      --project="${project}" \
      --configuration="${cfg}" \
      --replication-policy="automatic" \
      --data-file=- >/dev/null
    echo "[OK] Created Secret Manager secret '${name}' in project '${project}'."
  fi
}

echo "========================================================================"
echo " CC Dispatch Works — Works Google Secret Manager Setup"
echo "========================================================================"

ORG=""
GCP_PROJECT=""
SET_ADMIN_KEY=""
SET_SHARED_KEY=""
COPY_CF_FROM=""
ARG_GITHUB_ORG=""
ARG_CF_DOMAIN=""
ARG_CF_ZONE_ID=""
ARG_CF_ACCT_ID=""
ADVANCED_MODE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --works|--roster|--fleet|--org)
      ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    --gcp-project)
      GCP_PROJECT="${2:?Missing value for --gcp-project}"
      shift 2
      ;;
    --github-org)
      ARG_GITHUB_ORG="${2:?Missing value for --github-org}"
      shift 2
      ;;
    --set-shared-key)
      SET_SHARED_KEY="${2:?Missing value for --set-shared-key}"
      shift 2
      ;;
    --set-admin-key)
      SET_ADMIN_KEY="${2:?Missing value for --set-admin-key}"
      shift 2
      ;;
    --copy-cf-from)
      COPY_CF_FROM="${2:?Missing value for --copy-cf-from}"
      shift 2
      ;;
    --cf-domain)
      ARG_CF_DOMAIN="${2:?Missing value for --cf-domain}"
      shift 2
      ;;
    --cf-zone-id)
      ARG_CF_ZONE_ID="${2:?Missing value for --cf-zone-id}"
      shift 2
      ;;
    --cf-account-id)
      ARG_CF_ACCT_ID="${2:?Missing value for --cf-account-id}"
      shift 2
      ;;
    --advanced)
      ADVANCED_MODE=1
      shift
      ;;
    -h|--help)
      echo "Usage:"
      echo "  ./scripts/works-setup-gsm.sh [works-slug] [gcp-project-id] [--github-org <gh-org>] [--cf-domain <domain>] [--cf-zone-id <id>] [--cf-account-id <id>] [--copy-cf-from <existing-works>] [--advanced]"
      echo "  ./scripts/works-setup-gsm.sh --works <works-slug> --set-shared-key <KEY_NAME>"
      echo "  ./scripts/works-setup-gsm.sh --works <works-slug> --set-admin-key <KEY_NAME>"
      exit 0
      ;;
    *)
      if [ -z "${ORG}" ]; then
        ORG="$1"
      elif [ -z "${GCP_PROJECT}" ]; then
        GCP_PROJECT="$1"
      else
        echo "ERROR: Unexpected argument: $1" >&2
        exit 2
      fi
      shift
      ;;
  esac
done

if [ -z "${ORG}" ]; then
  ORG="$(prompt_plain "Works slug (lowercase, e.g. 2ndcortex or acme-prod)")"
fi
validate_org_name "${ORG}"
# gcloud configuration names must start with a lowercase letter [a-z]
GCLOUD_CFG="cce-${ORG}"

validate_cf_service_token_id() {
  local cid="${1:-}"
  [[ "${cid}" =~ ^[0-9a-fA-F]{32}\.access$ ]]
}

validate_cf_service_token_secret() {
  local csec="${1:-}"
  [ "${#csec}" -ge 20 ]
}

# Fail-closed targeted single-key updater for either shared or admin GSM secret.
# Reads existing secret payload as JSON base64 (exact byte preservation), refuses to
# write if the existing secret read fails or returns empty, deduplicates target key,
# and preserves all unrelated keys verbatim.
update_single_gsm_key() {
  local secret_kind="${1:?}"   # shared | admin
  local key_name="${2:?}"
  case "${key_name}" in
    ''|[0-9]*|*[!A-Z0-9_]*)
      echo "ERROR: Key name must be uppercase letters, numbers, and underscores (got: '${key_name}')" >&2
      exit 2
      ;;
  esac
  if [ -z "${GCP_PROJECT}" ]; then
    GCP_PROJECT="$(gcloud config get-value project --configuration="${GCLOUD_CFG}" 2>/dev/null | tr -d '\r\n ' || true)"
    [ "${GCP_PROJECT}" = "(unset)" ] && GCP_PROJECT=""
  fi
  if [ -z "${GCP_PROJECT}" ]; then
    echo "ERROR: Could not resolve GCP project for gcloud config '${GCLOUD_CFG}'. Pass --gcp-project <id>." >&2
    exit 1
  fi
  local secret_name=""
  local legacy_name=""
  if [ "${secret_kind}" = "shared" ]; then
    secret_name="${SCL_GSM_SHARED_SECRET:-cc-dispatch-shared}"
    legacy_name="cce-orchestrator-shared"
  else
    secret_name="${SCL_GSM_ADMIN_SECRET:-cc-dispatch-admin}"
    legacy_name="cce-orchestrator-admin"
  fi
  if ! gcloud secrets describe "${secret_name}" --project="${GCP_PROJECT}" --configuration="${GCLOUD_CFG}" >/dev/null 2>&1 \
    && gcloud secrets describe "${legacy_name}" --project="${GCP_PROJECT}" --configuration="${GCLOUD_CFG}" >/dev/null 2>&1; then
    secret_name="${legacy_name}"
  fi

  echo "Updating single key '${key_name}' in '${secret_name}' (works: ${ORG}, project: ${GCP_PROJECT})..."
  local new_val=""
  if [ "${key_name}" = "SCL_CF_ACCESS_CLIENT_ID" ]; then
    while true; do
      new_val="$(prompt_plain "${key_name} (32 hex chars + .access)")"
      if validate_cf_service_token_id "${new_val}"; then
        break
      fi
      echo "  [WARN] Expected 32 hex characters followed by '.access' (got ${#new_val} chars). Check for a missing leading/trailing character and try again." >&2
    done
  elif [ "${key_name}" = "SCL_ORG_GUIDEBOOKS_REPO" ]; then
    new_val="$(prompt_plain "${key_name} (<org>/<repo>, optional Tier-1 RO org guidebook template ref)")"
    new_val="$(printf '%s' "${new_val}" | tr -d '\r\n ' | sed -E 's#^https?://github\.com/##; s#\.git$##; s#/*$##')"
  elif [ "${key_name}" = "SCL_CF_ACCESS_CLIENT_SECRET" ]; then
    while true; do
      new_val="$(prompt_secret "${key_name}")"
      if validate_cf_service_token_secret "${new_val}"; then
        break
      fi
      echo "  [WARN] Service Token Secret looks truncated (${#new_val} chars). Paste the full secret and try again." >&2
    done
  else
    new_val="$(prompt_secret "${key_name}")"
  fi

  # Fail-closed read of existing secret as JSON base64 payload.data
  local existing_json=""
  if ! existing_json="$(gcloud secrets versions access latest --secret="${secret_name}" --project="${GCP_PROJECT}" --configuration="${GCLOUD_CFG}" --format=json)"; then
    echo "ERROR (fail-closed): Failed to read existing secret '${secret_name}' from '${GCP_PROJECT}'. Aborting without creating a new version." >&2
    exit 1
  fi

  local merged=""
  if ! merged="$(EXISTING_JSON="${existing_json}" KEY_NAME="${key_name}" NEW_VAL="${new_val}" node - << 'NODE_EOF'
const rawJson = String(process.env.EXISTING_JSON || '').trim();
if (!rawJson) {
  console.error('ERROR (fail-closed): Empty JSON response reading existing secret.');
  process.exit(1);
}
let parsed;
try {
  parsed = JSON.parse(rawJson);
} catch (err) {
  console.error('ERROR (fail-closed): Invalid JSON reading existing secret:', err.message);
  process.exit(1);
}
const b64 = parsed?.payload?.data;
if (typeof b64 !== 'string' || !b64.trim()) {
  console.error('ERROR (fail-closed): Existing secret payload.data is empty — refusing to overwrite.');
  process.exit(1);
}
const existing = Buffer.from(b64, 'base64').toString('utf8').replace(/\r\n?/g, '\n');
if (!existing.trim()) {
  console.error('ERROR (fail-closed): Decoded existing secret is empty — refusing to overwrite.');
  process.exit(1);
}
const key = String(process.env.KEY_NAME || '');
const val = String(process.env.NEW_VAL || '');
const lines = existing.split('\n').filter((l) => l.trim() !== '');
const next = [];
let replaced = false;
for (const line of lines) {
  if (line.startsWith(key + '=')) {
    if (!replaced) {
      next.push(`${key}=${val}`);
      replaced = true;
    }
  } else {
    next.push(line);
  }
}
if (!replaced) next.push(`${key}=${val}`);
process.stdout.write(next.join('\n'));
NODE_EOF
  )"; then
    unset new_val existing_json merged
    exit 1
  fi
  upsert_secret "${GCP_PROJECT}" "${GCLOUD_CFG}" "${secret_name}" "${merged}"
  unset new_val existing_json merged
  echo "Done! Updated '${key_name}' in '${secret_name}' (preserved all other keys). Re-run './scripts/deploy-dispatch.sh --works ${ORG}' to sync to CC Dispatch Works."
  exit 0
}

if [ -n "${SET_SHARED_KEY}" ]; then
  update_single_gsm_key "shared" "${SET_SHARED_KEY}"
fi

if [ -n "${SET_ADMIN_KEY}" ]; then
  update_single_gsm_key "admin" "${SET_ADMIN_KEY}"
fi

echo ""
echo "--- Step 1: Isolated gcloud configuration ('${GCLOUD_CFG}') & Google Sign-In ---"
if gcloud config configurations describe "${GCLOUD_CFG}" >/dev/null 2>&1; then
  echo "[OK] Reusing existing gcloud configuration '${GCLOUD_CFG}'."
else
  gcloud config configurations create "${GCLOUD_CFG}" --no-activate >/dev/null
  echo "[OK] Created gcloud configuration '${GCLOUD_CFG}'."
fi

ACTIVE_ACCT="$(gcloud auth list --configuration="${GCLOUD_CFG}" --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -n 1 || true)"
if [ -n "${ACTIVE_ACCT}" ]; then
  USE_EXISTING="$(prompt_plain "Signed in as ${ACTIVE_ACCT}. Keep this Google account? (Y/n)" "Y")"
  case "${USE_EXISTING}" in
    n|N|no|NO)
      gcloud auth login --configuration="${GCLOUD_CFG}"
      ;;
  esac
else
  echo "Opening browser for Google Cloud login (configuration: '${GCLOUD_CFG}')..."
  gcloud auth login --configuration="${GCLOUD_CFG}"
fi

echo ""
echo "--- Step 2: Select GCP Project & Enable Secret Manager API ---"
CURRENT_PROJ="$(gcloud config get-value project --configuration="${GCLOUD_CFG}" 2>/dev/null | tr -d '\r\n ' || true)"
[ "${CURRENT_PROJ}" = "(unset)" ] && CURRENT_PROJ=""

if [ -z "${GCP_PROJECT}" ]; then
  echo "Available GCP projects for this account:"
  gcloud projects list --configuration="${GCLOUD_CFG}" --format='table(projectId,name)' || true
  echo ""
  GCP_PROJECT="$(prompt_plain "Enter GCP Project ID for org '${ORG}'" "${CURRENT_PROJ}")"
fi

if [ -z "${GCP_PROJECT}" ]; then
  echo "ERROR: GCP Project ID is required." >&2
  exit 1
fi

gcloud config set project "${GCP_PROJECT}" --configuration="${GCLOUD_CFG}" >/dev/null
echo "Enabling Secret Manager API on '${GCP_PROJECT}'..."
gcloud services enable secretmanager.googleapis.com --project="${GCP_PROJECT}" --configuration="${GCLOUD_CFG}"
echo "[OK] Secret Manager API enabled on '${GCP_PROJECT}'."

PREFILL_CF_API_TOK=""
PREFILL_CF_ACCESS_ID=""
PREFILL_CF_ACCESS_SECRET=""
PREFILL_CF_DOMAIN="${ARG_CF_DOMAIN}"
PREFILL_CF_ZONE_ID="${ARG_CF_ZONE_ID}"
PREFILL_CF_ACCT_ID="${ARG_CF_ACCT_ID}"
PREFILL_RAILWAY_WS_ID=""

load_cf_from_existing_works() {
  local src_works="${1:-}"
  [ -n "${src_works}" ] || return 0
  local prof_path=""
  prof_path="$("${SCRIPT_DIR}/org-profile.sh" path "${src_works}" 2>/dev/null || true)"
  if [ -z "${prof_path}" ] || [ ! -f "${prof_path}" ]; then
    echo "WARNING: Existing Works profile '${src_works}' not found; skipping --copy-cf-from." >&2
    return 0
  fi
  local src_proj="" src_cfg="" src_shared="" src_admin=""
  src_proj="$(grep -E '^SCL_GCP_PROJECT=' "${prof_path}" | tail -n 1 | cut -d= -f2- | tr -d "\"'\r\n " || true)"
  src_cfg="$(grep -E '^SCL_GCLOUD_CONFIG=' "${prof_path}" | tail -n 1 | cut -d= -f2- | tr -d "\"'\r\n " || true)"
  src_shared="$(grep -E '^SCL_GSM_SHARED_SECRET=' "${prof_path}" | tail -n 1 | cut -d= -f2- | tr -d "\"'\r\n " || true)"
  src_admin="$(grep -E '^SCL_GSM_ADMIN_SECRET=' "${prof_path}" | tail -n 1 | cut -d= -f2- | tr -d "\"'\r\n " || true)"
  [ -n "${src_proj}" ] || return 0
  local -a cfg_args=()
  [ -n "${src_cfg}" ] && cfg_args=(--configuration="${src_cfg}")
  local shared_blob="" admin_blob=""
  for sname in "${src_shared}" "cc-dispatch-shared" "cce-orchestrator-shared"; do
    [ -n "${sname}" ] || continue
    shared_blob="$(gcloud secrets versions access latest --secret="${sname}" --project="${src_proj}" ${cfg_args[@]+"${cfg_args[@]}"} 2>/dev/null || true)"
    [ -n "${shared_blob}" ] && break
  done
  for aname in "${src_admin}" "cc-dispatch-admin" "cce-orchestrator-admin"; do
    [ -n "${aname}" ] || continue
    admin_blob="$(gcloud secrets versions access latest --secret="${aname}" --project="${src_proj}" ${cfg_args[@]+"${cfg_args[@]}"} 2>/dev/null || true)"
    [ -n "${admin_blob}" ] && break
  done
  if [ -n "${shared_blob}" ]; then
    PREFILL_CF_ACCESS_ID="$(printf '%s\n' "${shared_blob}" | grep -E '^SCL_CF_ACCESS_CLIENT_ID=' | tail -n 1 | cut -d= -f2- | tr -d '\r\n ' || true)"
    PREFILL_CF_ACCESS_SECRET="$(printf '%s\n' "${shared_blob}" | grep -E '^SCL_CF_ACCESS_CLIENT_SECRET=' | tail -n 1 | cut -d= -f2- | tr -d '\r\n ' || true)"
  fi
  if [ -n "${admin_blob}" ]; then
    PREFILL_CF_API_TOK="$(printf '%s\n' "${admin_blob}" | grep -E '^SCL_CF_API_TOKEN=' | tail -n 1 | cut -d= -f2- | tr -d '\r\n ' || true)"
  fi
  unset shared_blob admin_blob
  if [ -n "${PREFILL_CF_API_TOK}" ] || [ -n "${PREFILL_CF_ACCESS_ID}" ]; then
    echo "  [OK] Copied Cloudflare API & Service Token credentials in memory from '${src_works}' (zero secrets written to disk)."
  fi
}

pick_railway_workspace_from_token() {
  local tok="${1:-}"
  [ -n "${tok}" ] || return 0
  command -v curl >/dev/null 2>&1 || return 0
  command -v node >/dev/null 2>&1 || return 0

  local raw=""
  local parsed=""
  for gql in \
    '{"query":"query { apiToken { workspaces { id name } } }"}' \
    '{"query":"query { me { workspaces { id name } } }"}'; do
    raw="$(curl -fsSL --max-time 8 -X POST "https://backboard.railway.com/graphql/v2" \
      -H "Authorization: Bearer ${tok}" \
      -H "Content-Type: application/json" \
      -d "${gql}" 2>/dev/null || true)"
    [ -n "${raw}" ] || continue
    parsed="$(RW_WS_JSON="${raw}" node - << 'NODE_EOF'
try {
  const data = JSON.parse(process.env.RW_WS_JSON || '{}');
  const list = data?.data?.apiToken?.workspaces || data?.data?.me?.workspaces;
  if (!Array.isArray(list) || list.length === 0) process.exit(0);
  for (const w of list) {
    if (!w || !w.id) continue;
    process.stdout.write(`${w.id}\t${w.name || 'default'}\n`);
  }
} catch {}
NODE_EOF
    )"
    [ -n "${parsed}" ] && break
  done
  [ -n "${parsed}" ] || return 0

  local -a w_ids=() w_names=()
  while IFS=$'\t' read -r wid wname; do
    [ -n "${wid}" ] || continue
    w_ids+=("${wid}")
    w_names+=("${wname}")
  done <<< "${parsed}"

  local count="${#w_ids[@]}"
  [ "${count}" -gt 0 ] || return 0
  if [ "${count}" -eq 1 ]; then
    PREFILL_RAILWAY_WS_ID="${w_ids[0]}"
    echo "  [OK] Auto-selected Railway workspace '${w_names[0]}' (${PREFILL_RAILWAY_WS_ID})."
    return 0
  fi

  local default_idx="1"
  local i=0
  echo ""
  echo "  Railway workspaces found for this token (1 Railway Workspace = 1 Works):"
  while [ "${i}" -lt "${count}" ]; do
    local lower_w=""
    lower_w="$(printf '%s' "${w_names[$i]}" | tr '[:upper:]' '[:lower:]')"
    if [ "${lower_w}" = "${ORG}" ]; then
      default_idx="$((i + 1))"
    fi
    printf '    %d) %s  (%s)\n' "$((i + 1))" "${w_names[$i]}" "${w_ids[$i]}"
    i=$((i + 1))
  done
  echo "    0) Skip / enter manually"
  local pick=""
  pick="$(prompt_plain "Select Railway workspace for '${ORG}' [1-${count} or 0]" "${default_idx}")"
  if [[ "${pick}" =~ ^[0-9]+$ ]] && [ "${pick}" -ge 1 ] && [ "${pick}" -le "${count}" ]; then
    local idx=$((pick - 1))
    PREFILL_RAILWAY_WS_ID="${w_ids[$idx]}"
    echo "  [OK] Selected Railway workspace '${w_names[$idx]}' (${PREFILL_RAILWAY_WS_ID})."
  fi
}

pick_cf_domain_from_token() {
  local tok="${1:-}"
  [ -n "${tok}" ] || return 0
  command -v curl >/dev/null 2>&1 || return 0
  command -v node >/dev/null 2>&1 || return 0

  local raw=""
  raw="$(curl -fsSL --max-time 8 "https://api.cloudflare.com/client/v4/zones?status=active&per_page=50" \
    -H "Authorization: Bearer ${tok}" \
    -H "Accept: application/json" 2>/dev/null || true)"
  [ -n "${raw}" ] || return 0

  local parsed=""
  parsed="$(CF_ZONES_JSON="${raw}" node - << 'NODE_EOF'
try {
  const data = JSON.parse(process.env.CF_ZONES_JSON || '{}');
  if (!data.success || !Array.isArray(data.result)) process.exit(0);
  for (const z of data.result) {
    if (!z || !z.name || !z.id) continue;
    const acct = z.account && z.account.id ? z.account.id : '';
    process.stdout.write(`${z.name}\t${z.id}\t${acct}\n`);
  }
} catch {}
NODE_EOF
  )"
  [ -n "${parsed}" ] || return 0

  local -a z_names=() z_ids=() z_accts=()
  while IFS=$'\t' read -r zn zi za; do
    [ -n "${zn}" ] || continue
    z_names+=("${zn}")
    z_ids+=("${zi}")
    z_accts+=("${za}")
  done <<< "${parsed}"

  [ "${#z_names[@]}" -gt 0 ] || return 0

  # If --cf-domain was explicitly provided, auto-match it without re-asking!
  if [ -n "${ARG_CF_DOMAIN}" ]; then
    local target_dom=""
    target_dom="$(printf '%s' "${ARG_CF_DOMAIN}" | tr '[:upper:]' '[:lower:]' | sed -E 's#^https?://##; s#^\*\.##; s#/*$##')"
    local m=0
    while [ "${m}" -lt "${#z_names[@]}" ]; do
      if [ "$(printf '%s' "${z_names[$m]}" | tr '[:upper:]' '[:lower:]')" = "${target_dom}" ]; then
        PREFILL_CF_DOMAIN="${z_names[$m]}"
        PREFILL_CF_ZONE_ID="${z_ids[$m]}"
        PREFILL_CF_ACCT_ID="${z_accts[$m]}"
        echo "  [OK] Verified token access to '${PREFILL_CF_DOMAIN}' (Zone ID & Account ID auto-filled)."
        return 0
      fi
      m=$((m + 1))
    done
    echo "  [WARN] This Cloudflare API token does NOT have access to '${target_dom}' (it only sees: ${z_names[*]})." >&2
    if [ -n "${COPY_CF_FROM}" ]; then
      echo "  [INFO] Either add '${target_dom}' to that token at https://dash.cloudflare.com/profile/api-tokens and re-run, OR paste a token with DNS: Edit on '${target_dom}' when prompted below." >&2
      PREFILL_CF_API_TOK=""
    fi
    return 0
  fi

  if [ "${#z_names[@]}" -eq 1 ]; then
    PREFILL_CF_DOMAIN="${z_names[0]}"
    PREFILL_CF_ZONE_ID="${z_ids[0]}"
    PREFILL_CF_ACCT_ID="${z_accts[0]}"
    echo "  [OK] Selected ${PREFILL_CF_DOMAIN} (account: ${PREFILL_CF_ACCT_ID}, zone: ${PREFILL_CF_ZONE_ID})."
    return 0
  fi

  echo ""
  echo "  Active Cloudflare domains found for this token:"
  local i=0
  while [ "${i}" -lt "${#z_names[@]}" ]; do
    printf '    %d) %s  (zone: %s, account: %s)\n' "$((i + 1))" "${z_names[$i]}" "${z_ids[$i]}" "${z_accts[$i]}"
    i=$((i + 1))
  done
  echo "    0) Enter domain/IDs manually"
  # Require explicit selection when multiple zones exist (never default to option 1 on a shared account)
  local pick=""
  while true; do
    pick="$(prompt_plain "Select Cloudflare domain [1-${#z_names[@]} or 0]")"
    if [[ "${pick}" =~ ^[0-9]+$ ]] && [ "${pick}" -ge 0 ] && [ "${pick}" -le "${#z_names[@]}" ]; then
      break
    fi
    echo "  [WARN] Enter a number from 1 to ${#z_names[@]} (or 0 to enter manually)." >&2
  done
  if [ "${pick}" -ge 1 ]; then
    local idx=$((pick - 1))
    PREFILL_CF_DOMAIN="${z_names[$idx]}"
    PREFILL_CF_ZONE_ID="${z_ids[$idx]}"
    PREFILL_CF_ACCT_ID="${z_accts[$idx]}"
    echo "  [OK] Selected ${PREFILL_CF_DOMAIN} (account: ${PREFILL_CF_ACCT_ID}, zone: ${PREFILL_CF_ZONE_ID})."
  fi
}

SHARED_SECRET_NAME="${SCL_GSM_SHARED_SECRET:-cc-dispatch-shared}"
ADMIN_SECRET_NAME="${SCL_GSM_ADMIN_SECRET:-cc-dispatch-admin}"

if [ -n "${COPY_CF_FROM}" ]; then
  load_cf_from_existing_works "${COPY_CF_FROM}"
fi

echo ""
echo "--- Step 3: Enter Your Works Credentials (1 -> 2 -> 3) ---"

# 1a. Cloudflare API Token (+ domain auto-match/picker)
if [ -n "${PREFILL_CF_API_TOK}" ]; then
  pick_cf_domain_from_token "${PREFILL_CF_API_TOK}"
fi
if [ -n "${PREFILL_CF_API_TOK}" ]; then
  CF_API_TOK="${PREFILL_CF_API_TOK}"
else
  CF_API_TOK="$(prompt_secret "1a. Cloudflare API Token")"
  pick_cf_domain_from_token "${CF_API_TOK}"
fi

if [ -n "${PREFILL_CF_DOMAIN}" ] && [ "${ADVANCED_MODE}" = "0" ]; then
  CF_DOMAIN="${PREFILL_CF_DOMAIN}"
else
  CF_DOMAIN="$(prompt_plain "    Cloudflare domain (e.g. example.com)" "${PREFILL_CF_DOMAIN}")"
fi
CF_DOMAIN="$(printf '%s' "${CF_DOMAIN}" | tr -d '\r\n ' | sed -E 's#^https?://##; s#^\*\.##; s#/*$##')"

if [ -n "${PREFILL_CF_ACCT_ID}" ] && [ -n "${PREFILL_CF_ZONE_ID}" ] && [ "${ADVANCED_MODE}" = "0" ]; then
  CF_ACCT_ID="${PREFILL_CF_ACCT_ID}"
  CF_ZONE_ID="${PREFILL_CF_ZONE_ID}"
else
  CF_ACCT_ID="$(prompt_plain "    Cloudflare Account ID (32-char)" "${PREFILL_CF_ACCT_ID}")"
  CF_ZONE_ID="$(prompt_plain "    Cloudflare Zone ID (32-char)" "${PREFILL_CF_ZONE_ID}")"
fi

# 1b & 1c. Cloudflare Service Token (Client ID & Client Secret — validated before upload)
if [ -n "${PREFILL_CF_ACCESS_ID}" ] && [ -n "${PREFILL_CF_ACCESS_SECRET}" ] && [ "${ADVANCED_MODE}" = "0" ]; then
  CF_ACCESS_ID="${PREFILL_CF_ACCESS_ID}"
  CF_ACCESS_SECRET="${PREFILL_CF_ACCESS_SECRET}"
  echo "  [OK] Using Cloudflare domain '${CF_DOMAIN}' + Service Token copied from '${COPY_CF_FROM}'."
else
  while true; do
    CF_ACCESS_ID="$(prompt_plain "1b. Cloudflare Service Token — Client ID (32 hex chars + .access)" "${PREFILL_CF_ACCESS_ID}")"
    if validate_cf_service_token_id "${CF_ACCESS_ID}"; then
      break
    fi
    echo "  [WARN] Client ID should be 32 hex characters ending in '.access' (got ${#CF_ACCESS_ID} chars). Check for a missing leading/trailing character and re-paste." >&2
    PREFILL_CF_ACCESS_ID=""
  done
  if [ -n "${PREFILL_CF_ACCESS_SECRET}" ]; then
    CF_ACCESS_SECRET="${PREFILL_CF_ACCESS_SECRET}"
  else
    while true; do
      CF_ACCESS_SECRET="$(prompt_secret "1c. Cloudflare Service Token — Client Secret (starts with cfast_)")"
      if validate_cf_service_token_secret "${CF_ACCESS_SECRET}"; then
        break
      fi
      echo "  [WARN] Service Token Secret looks truncated (${#CF_ACCESS_SECRET} chars). Re-paste the full secret." >&2
    done
  fi
fi

# 2. Railway Workspace Token (+ workspace auto-picker)
RAILWAY_TOK="$(prompt_secret "2.  Railway Workspace Token")"
pick_railway_workspace_from_token "${RAILWAY_TOK}"
RAILWAY_WS_ID="${PREFILL_RAILWAY_WS_ID}"
if [ -z "${RAILWAY_WS_ID}" ] && [ "${ADVANCED_MODE}" = "1" ]; then
  RAILWAY_WS_ID="$(prompt_plain "    Railway Workspace ID" "" "1")"
fi

# 3. GitHub Org & Works API Token (All repos: Administration + Contents R/W)
# Used to auto-create cc-dispatch-super-docs, cc-dispatch-guidebooks, and per-Crew nexus-* repos,
# plus grant Commissioners R/W on docs/guidebooks and RO on project nexus-* repos.
GITHUB_ORG="${ARG_GITHUB_ORG:-${ORG}}"
if [ "${ADVANCED_MODE}" = "1" ] && [ -z "${ARG_GITHUB_ORG}" ]; then
  GITHUB_ORG="$(prompt_plain "    GitHub Organization for Works repos" "${ORG}")"
fi
DEFAULT_SUPER_DOCS_REPO="${GITHUB_ORG}/cc-dispatch-super-docs"
if [ "${ADVANCED_MODE}" = "1" ]; then
  SUPER_DOCS_REPO="$(prompt_plain "    Super docs repo (<gh-org>/cc-dispatch-super-docs)" "${DEFAULT_SUPER_DOCS_REPO}")"
else
  SUPER_DOCS_REPO="${DEFAULT_SUPER_DOCS_REPO}"
  echo "  [OK] Using GitHub Org '${GITHUB_ORG}' (will auto-create/verify ${SUPER_DOCS_REPO} and ${GITHUB_ORG}/cc-dispatch-guidebooks)."
fi
SUPER_DOCS_REPO="$(printf '%s' "${SUPER_DOCS_REPO}" | tr -d '\r\n ' | sed -E 's#^https?://github\.com/##; s#\.git$##; s#/*$##')"
SUPER_DOCS_RW_TOK="$(prompt_secret "3.  GitHub Works API Token for '${GITHUB_ORG}' (All repos: Administration + Contents R/W)")"
GITHUB_ADMIN_TOK="${SUPER_DOCS_RW_TOK}"

if [ -n "${GITHUB_ADMIN_TOK}" ] && [ -x "${SCRIPT_DIR}/init-works-repos.sh" ]; then
  echo ""
  echo "  Ensuring '${SUPER_DOCS_REPO}' and '${GITHUB_ORG}/cc-dispatch-guidebooks' exist on GitHub..."
  if ! GITHUB_TOKEN="${GITHUB_ADMIN_TOK}" "${SCRIPT_DIR}/init-works-repos.sh" \
    --github-org "${GITHUB_ORG}" \
    --works "${ORG}" \
    --super-docs-repo "${SUPER_DOCS_REPO#*/}"; then
    echo "  [WARN] Auto-creating/seeding Works GitHub repos failed — check token permissions (Administration + Contents: Read and write on '${GITHUB_ORG}'). Continuing GSM setup..." >&2
  fi
fi

MCP_BASE=""
INGEST_TOK=""
GB_TEMPLATES_TOK=""
ORG_GUIDEBOOKS_REPO=""
HIPPO_URL=""
HIPPO_TOK=""
CLAUDE_TOK=""
ANTHROPIC_KEY=""
OPENROUTER_KEY=""
SUPER_DOCS_RO_TOK=""

if [ "${ADVANCED_MODE}" = "1" ]; then
  MCP_BASE="$(prompt_secret "SCL_MCP_BASE_SECRET (Enter to auto-generate)" "1")"
  INGEST_TOK="$(prompt_secret "SCL_ORDERBOOK_INGEST_TOKEN (Enter to auto-generate)" "1")"
  GB_TEMPLATES_TOK="$(prompt_secret "SCL_GUIDEBOOK_TEMPLATES_TOKEN (Enter to auto-generate)" "1")"
  ORG_GUIDEBOOKS_REPO="$(prompt_plain "SCL_ORG_GUIDEBOOKS_REPO (optional Tier-1 RO external org templates <org>/<repo>; Enter to skip)" "" "1")"
  ORG_GUIDEBOOKS_REPO="$(printf '%s' "${ORG_GUIDEBOOKS_REPO}" | tr -d '\r\n ' | sed -E 's#^https?://github\.com/##; s#\.git$##; s#/*$##')"
  HIPPO_URL="$(prompt_plain "SCL_HIPPOCAMPUS_URL (Enter to skip)" "" "1")"
  HIPPO_URL="$(printf '%s' "${HIPPO_URL}" | tr -d '\r\n ' | sed -E 's#/*$##')"
  if [ -n "${HIPPO_URL}" ]; then
    HIPPO_TOK="$(prompt_secret "SCL_HIPPOCAMPUS_TOKEN")"
  fi
  CLAUDE_TOK="$(prompt_secret "SCL_CLAUDE_CODE_OAUTH_TOKEN (Enter to skip)" "1")"
  ANTHROPIC_KEY="$(prompt_secret "SCL_ANTHROPIC_API_KEY (Enter to skip)" "1")"
  OPENROUTER_KEY="$(prompt_secret "SCL_OPENROUTER_API_KEY (Enter to skip)" "1")"
  if [ -z "${SUPER_DOCS_RW_TOK}" ]; then
    SUPER_DOCS_RO_TOK="$(prompt_secret "SCL_SUPER_DOCS_RO_TOKEN (Enter to skip)" "1")"
  fi
  ADV_GH_ADMIN_TOK="$(prompt_secret "Override SCL_GITHUB_ADMIN_TOKEN (Enter to reuse prompt 3 token)" "1")"
  if [ -n "${ADV_GH_ADMIN_TOK}" ]; then
    GITHUB_ADMIN_TOK="${ADV_GH_ADMIN_TOK}"
  fi
  unset ADV_GH_ADMIN_TOK
fi

[ -z "${MCP_BASE}" ] && MCP_BASE="$(openssl rand -hex 32)"
[ -z "${INGEST_TOK}" ] && INGEST_TOK="ccw_$(openssl rand -hex 32)"
[ -z "${GB_TEMPLATES_TOK}" ] && GB_TEMPLATES_TOK="gbt_$(openssl rand -hex 32)"

echo ""
echo "--- Step 4: Uploading Secrets to Google Secret Manager (${GCP_PROJECT}) ---"
SHARED_PAYLOAD="$(printf 'SCL_CF_DOMAIN=%s\nSCL_CF_ACCESS_CLIENT_ID=%s\nSCL_CF_ACCESS_CLIENT_SECRET=%s' \
  "${CF_DOMAIN}" "${CF_ACCESS_ID}" "${CF_ACCESS_SECRET}")"
if [ -n "${SUPER_DOCS_REPO}" ]; then
  SHARED_PAYLOAD="$(printf '%s\nSCL_SUPER_DOCS_REPO=%s' "${SHARED_PAYLOAD}" "${SUPER_DOCS_REPO}")"
fi
if [ -n "${GITHUB_ORG}" ] && [ "${GITHUB_ORG}" != "${ORG}" ]; then
  SHARED_PAYLOAD="$(printf '%s\nSCL_GITHUB_ORG=%s' "${SHARED_PAYLOAD}" "${GITHUB_ORG}")"
fi
if [ -n "${ORG_GUIDEBOOKS_REPO}" ]; then
  SHARED_PAYLOAD="$(printf '%s\nSCL_ORG_GUIDEBOOKS_REPO=%s' "${SHARED_PAYLOAD}" "${ORG_GUIDEBOOKS_REPO}")"
fi
upsert_secret "${GCP_PROJECT}" "${GCLOUD_CFG}" "${SHARED_SECRET_NAME}" "${SHARED_PAYLOAD}"
unset CF_DOMAIN CF_ACCESS_ID CF_ACCESS_SECRET SUPER_DOCS_REPO GITHUB_ORG ORG_GUIDEBOOKS_REPO SHARED_PAYLOAD

VERIFY_MODE="bootstrap"
ADMIN_PAYLOAD="$(printf 'SCL_RAILWAY_API_TOKEN=%s\nSCL_CF_API_TOKEN=%s\nSCL_CF_ACCOUNT_ID=%s\nSCL_CF_ZONE_ID=%s\nSCL_MCP_BASE_SECRET=%s\nSCL_ORDERBOOK_INGEST_TOKEN=%s\nSCL_GUIDEBOOK_TEMPLATES_TOKEN=%s' \
  "${RAILWAY_TOK}" "${CF_API_TOK}" "${CF_ACCT_ID}" "${CF_ZONE_ID}" "${MCP_BASE}" "${INGEST_TOK}" "${GB_TEMPLATES_TOK}")"
if [ -n "${RAILWAY_WS_ID}" ]; then
  ADMIN_PAYLOAD="$(printf '%s\nSCL_RAILWAY_WORKSPACE_ID=%s' "${ADMIN_PAYLOAD}" "${RAILWAY_WS_ID}")"
fi
if [ -n "${CLAUDE_TOK}" ]; then
  ADMIN_PAYLOAD="$(printf '%s\nSCL_CLAUDE_CODE_OAUTH_TOKEN=%s' "${ADMIN_PAYLOAD}" "${CLAUDE_TOK}")"
fi
if [ -n "${ANTHROPIC_KEY}" ]; then
  ADMIN_PAYLOAD="$(printf '%s\nSCL_ANTHROPIC_API_KEY=%s' "${ADMIN_PAYLOAD}" "${ANTHROPIC_KEY}")"
fi
if [ -n "${OPENROUTER_KEY}" ]; then
  ADMIN_PAYLOAD="$(printf '%s\nSCL_OPENROUTER_API_KEY=%s' "${ADMIN_PAYLOAD}" "${OPENROUTER_KEY}")"
fi
if [ -n "${SUPER_DOCS_RW_TOK}" ]; then
  ADMIN_PAYLOAD="$(printf '%s\nSCL_SUPER_DOCS_RW_TOKEN=%s' "${ADMIN_PAYLOAD}" "${SUPER_DOCS_RW_TOK}")"
fi
if [ -n "${SUPER_DOCS_RO_TOK}" ]; then
  ADMIN_PAYLOAD="$(printf '%s\nSCL_SUPER_DOCS_RO_TOKEN=%s' "${ADMIN_PAYLOAD}" "${SUPER_DOCS_RO_TOK}")"
fi
if [ -n "${GITHUB_ADMIN_TOK}" ]; then
  ADMIN_PAYLOAD="$(printf '%s\nSCL_GITHUB_ADMIN_TOKEN=%s' "${ADMIN_PAYLOAD}" "${GITHUB_ADMIN_TOK}")"
fi
if [ -n "${HIPPO_URL}" ]; then
  ADMIN_PAYLOAD="$(printf '%s\nSCL_HIPPOCAMPUS_URL=%s' "${ADMIN_PAYLOAD}" "${HIPPO_URL}")"
fi
if [ -n "${HIPPO_TOK}" ]; then
  ADMIN_PAYLOAD="$(printf '%s\nSCL_HIPPOCAMPUS_TOKEN=%s' "${ADMIN_PAYLOAD}" "${HIPPO_TOK}")"
fi
upsert_secret "${GCP_PROJECT}" "${GCLOUD_CFG}" "${ADMIN_SECRET_NAME}" "${ADMIN_PAYLOAD}"
unset RAILWAY_TOK RAILWAY_WS_ID CF_API_TOK CF_ACCT_ID CF_ZONE_ID MCP_BASE INGEST_TOK GB_TEMPLATES_TOK HIPPO_URL HIPPO_TOK CLAUDE_TOK ANTHROPIC_KEY OPENROUTER_KEY SUPER_DOCS_RW_TOK SUPER_DOCS_RO_TOK GITHUB_ADMIN_TOK ADMIN_PAYLOAD

echo ""
echo "--- Step 5: Save Non-Secret Org Profile & Verify ---"
"${SCRIPT_DIR}/org-profile.sh" init "${ORG}" \
  --gcp-project "${GCP_PROJECT}" \
  --gcloud-config "${GCLOUD_CFG}"

echo ""
echo "Running pre-flight check (mode: ${VERIFY_MODE})..."
"${SCRIPT_DIR}/cc-init.sh" --org "${ORG}" --mode "${VERIFY_MODE}" --skip-validate

echo ""
echo "========================================================================"
echo " Done! Org '${ORG}' is configured and verified."
echo " Use in any session with: export SCL_ORG=${ORG}   (or --org ${ORG})"
echo "========================================================================"
