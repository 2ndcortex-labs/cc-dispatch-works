#!/usr/bin/env bash
# Idempotently create and seed a Works' two core GitHub repos on <gh-org>:
#   1. <gh-org>/cc-dispatch-super-docs  (seeded from templates/cc-dispatch-super-docs-skeleton/)
#   2. <gh-org>/organizational-guidebooks  (reusable Guidebook Templates store)
#
# Uses GITHUB_TOKEN / SCL_GITHUB_ADMIN_TOKEN via GitHub REST API directly when set
# (no `gh` CLI required); falls back to `gh` CLI if no token is provided.
#
# Usage:
#   GITHUB_TOKEN=<pat> ./scripts/init-works-repos.sh --github-org <gh-org> [--works <works>] [--super-docs-repo <name>] [--guidebooks-repo <name>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SKELETON_DIR="${REPO_ROOT}/templates/cc-dispatch-super-docs-skeleton"

GH_ORG=""
WORKS=""
SUPER_DOCS_NAME="cc-dispatch-super-docs"
GUIDEBOOKS_NAME="organizational-guidebooks"
GH_API_BASE="${GITHUB_API_BASE:-https://api.github.com}"

while [ $# -gt 0 ]; do
  case "$1" in
    --github-org|--org)
      GH_ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    --works)
      WORKS="${2:?Missing value for --works}"
      shift 2
      ;;
    --super-docs-repo)
      SUPER_DOCS_NAME="${2:?Missing value for --super-docs-repo}"
      shift 2
      ;;
    --guidebooks-repo)
      GUIDEBOOKS_NAME="${2:?Missing value for --guidebooks-repo}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: GITHUB_TOKEN=<pat> ./scripts/init-works-repos.sh --github-org <gh-org> [--works <works>] [--super-docs-repo <name>] [--guidebooks-repo <name>]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

GH_ORG="$(printf '%s' "${GH_ORG}" | tr -d '\r\n ' | sed -E 's#^@##; s#/*$##')"
if [ -z "${GH_ORG}" ]; then
  echo "ERROR: --github-org <gh-org> is required." >&2
  exit 2
fi

if [ ! -d "${SKELETON_DIR}" ]; then
  echo "ERROR: Missing skeleton directory: ${SKELETON_DIR}" >&2
  exit 1
fi

TOKEN="${GITHUB_TOKEN:-${SCL_GITHUB_ADMIN_TOKEN:-}}"
USE_API=0
if [ -n "${TOKEN}" ]; then
  USE_API=1
else
  if ! command -v gh >/dev/null 2>&1; then
    echo "ERROR: Set GITHUB_TOKEN (Fine-Grained PAT with Administration + Contents R/W) or install/login with 'gh' CLI." >&2
    exit 1
  fi
  if ! gh auth status >/dev/null 2>&1; then
    echo "ERROR: 'gh' CLI is not authenticated and GITHUB_TOKEN is unset." >&2
    exit 1
  fi
fi

DOCS_FULL="${GH_ORG}/${SUPER_DOCS_NAME}"
GB_FULL="${GH_ORG}/${GUIDEBOOKS_NAME}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

# Create a private repo via GitHub REST API (org endpoint with personal-account fallback)
api_repo_exists() {
  local full="$1"
  local code=""
  code="$(curl -s -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer ${TOKEN}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "${GH_API_BASE%/}/repos/${full}")"
  [ "${code}" = "200" ]
}

api_create_private_repo() {
  local repo_name="$1"
  local desc="$2"
  local auto_init="${3:-false}"
  local payload=""
  payload="$(printf '{"name":"%s","description":"%s","private":true,"auto_init":%s}' \
    "${repo_name}" "${desc}" "${auto_init}")"
  local resp_file="${TMP_DIR}/gh-create-resp.json"
  local code=""
  code="$(curl -s -o "${resp_file}" -w '%{http_code}' \
    -X POST \
    -H "Authorization: Bearer ${TOKEN}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    -H "Content-Type: application/json" \
    -d "${payload}" \
    "${GH_API_BASE%/}/orgs/${GH_ORG}/repos")"
  if [ "${code}" = "404" ]; then
    # Personal GitHub account (not an Organization)
    code="$(curl -s -o "${resp_file}" -w '%{http_code}' \
      -X POST \
      -H "Authorization: Bearer ${TOKEN}" \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      -H "Content-Type: application/json" \
      -d "${payload}" \
      "${GH_API_BASE%/}/user/repos")"
  fi
  if [ "${code}" != "201" ] && [ "${code}" != "200" ] && [ "${code}" != "422" ]; then
    echo "ERROR: Failed to create '${GH_ORG}/${repo_name}' via GitHub API (HTTP ${code}). Ensure your GitHub token has Repository Administration: Read and write on '${GH_ORG}'." >&2
    cat "${resp_file}" >&2 || true
    return 1
  fi
  return 0
}

# Helper for authenticated git commands without leaking token into remote URL or logs
AUTH_HEADER=""
if [ "${USE_API}" = "1" ]; then
  AUTH_B64="$(printf 'x-access-token:%s' "${TOKEN}" | base64 | tr -d '\r\n')"
  AUTH_HEADER="AUTHORIZATION: basic ${AUTH_B64}"
fi

git_authed() {
  if [ "${USE_API}" = "1" ]; then
    git -c "http.https://github.com/.extraHeader=${AUTH_HEADER}" "$@"
  else
    git "$@"
  fi
}

# 1. Create & seed <gh-org>/cc-dispatch-super-docs from local templates/cc-dispatch-super-docs-skeleton/
DOCS_DESC="CC Dispatch Works Super-side documentation & playbooks${WORKS:+ (${WORKS})}"
if [ "${USE_API}" = "1" ]; then
  if api_repo_exists "${DOCS_FULL}"; then
    echo "[init-works-repos] Repo '${DOCS_FULL}' already exists — checking skeleton seed..."
  else
    echo "[init-works-repos] Creating private repo '${DOCS_FULL}' via GitHub API..."
    api_create_private_repo "${SUPER_DOCS_NAME}" "${DOCS_DESC}" "false"
    sleep 1
  fi
else
  if gh repo view "${DOCS_FULL}" >/dev/null 2>&1; then
    echo "[init-works-repos] Repo '${DOCS_FULL}' already exists — checking skeleton seed..."
  else
    echo "[init-works-repos] Creating private repo '${DOCS_FULL}'..."
    gh repo create "${DOCS_FULL}" --private --description "${DOCS_DESC}" >/dev/null
  fi
fi

DOCS_WORK="${TMP_DIR}/super-docs"
CLONE_OK=0
if [ "${USE_API}" = "1" ]; then
  if git_authed clone "https://github.com/${DOCS_FULL}.git" "${DOCS_WORK}" >/dev/null 2>&1; then
    CLONE_OK=1
  fi
else
  if gh repo clone "${DOCS_FULL}" "${DOCS_WORK}" >/dev/null 2>&1; then
    CLONE_OK=1
  fi
fi

if [ "${CLONE_OK}" = "1" ]; then
  if [ ! -f "${DOCS_WORK}/shared/PLAYBOOK.md" ]; then
    echo "[init-works-repos] Seeding '${DOCS_FULL}' from templates/cc-dispatch-super-docs-skeleton/..."
    (cd "${SKELETON_DIR}" && find . -mindepth 1 -maxdepth 4 -type d | while IFS= read -r d; do mkdir -p "${DOCS_WORK}/${d}"; done)
    (cd "${SKELETON_DIR}" && find . -mindepth 1 -type f | while IFS= read -r f; do
      if [ ! -f "${DOCS_WORK}/${f}" ] || [ "${f}" = "./README.md" ]; then
        cp "${SKELETON_DIR}/${f}" "${DOCS_WORK}/${f}"
      fi
    done)
    (
      cd "${DOCS_WORK}"
      git checkout -B main >/dev/null 2>&1 || true
      if ! git config user.name >/dev/null 2>&1; then git config user.name "CC Dispatch Works"; fi
      if ! git config user.email >/dev/null 2>&1; then git config user.email "cc-dispatch@users.noreply.github.com"; fi
      git add -A
      if ! git diff --cached --quiet; then
        git commit -m "Seed ${SUPER_DOCS_NAME} from templates/cc-dispatch-super-docs-skeleton" >/dev/null
        git_authed push -u origin main >/dev/null
        echo "[init-works-repos] [OK] Seeded '${DOCS_FULL}' with cc-dispatch-super-docs-skeleton (shared/PLAYBOOK.md, shared/templates/, guidebooks/)."
      else
        echo "[init-works-repos] [OK] '${DOCS_FULL}' already contains skeleton files."
      fi
    )
  else
    echo "[init-works-repos] [OK] '${DOCS_FULL}' already seeded (shared/PLAYBOOK.md present)."
  fi
else
  echo "ERROR: Could not clone '${DOCS_FULL}' to seed skeleton. Ensure your GitHub token has Contents: Read and write on '${GH_ORG}'." >&2
  exit 1
fi

# 2. Create & seed <gh-org>/organizational-guidebooks (with self-exclusion README.md + CLAUDE.md)
GB_DESC="Organizational Guidebook Templates (starting points only — never reference directly from a Project or Atlas)${WORKS:+ (${WORKS})}"
GB_CREATED=0
if [ "${USE_API}" = "1" ]; then
  if api_repo_exists "${GB_FULL}"; then
    echo "[init-works-repos] Repo '${GB_FULL}' already exists — checking self-exclusion docs..."
  else
    echo "[init-works-repos] Creating private repo '${GB_FULL}' via GitHub API..."
    api_create_private_repo "${GUIDEBOOKS_NAME}" "${GB_DESC}" "false"
    GB_CREATED=1
    sleep 1
  fi
else
  if gh repo view "${GB_FULL}" >/dev/null 2>&1; then
    echo "[init-works-repos] Repo '${GB_FULL}' already exists — checking self-exclusion docs..."
  else
    echo "[init-works-repos] Creating private repo '${GB_FULL}'..."
    gh repo create "${GB_FULL}" --private --description "${GB_DESC}" >/dev/null
    GB_CREATED=1
  fi
fi

GB_WORK="${TMP_DIR}/org-guidebooks"
GB_CLONE_OK=0
if [ "${USE_API}" = "1" ]; then
  if git_authed clone "https://github.com/${GB_FULL}.git" "${GB_WORK}" >/dev/null 2>&1; then
    GB_CLONE_OK=1
  fi
else
  if gh repo clone "${GB_FULL}" "${GB_WORK}" >/dev/null 2>&1; then
    GB_CLONE_OK=1
  fi
fi

if [ "${GB_CLONE_OK}" = "1" ]; then
  if [ ! -f "${GB_WORK}/CLAUDE.md" ]; then
    cat << 'GB_CLAUDE_EOF' > "${GB_WORK}/CLAUDE.md"
# Organizational Guidebook Templates — Self-Exclusion Rule

**STOP — Template Store Only (Not a Project or Atlas Guidebook):**
- Every `<slug>.md` file in this repository is an organization-level **starting-point template** (`kind: template`, `atlas: ""`, `destination: ""`).
- **NEVER reference this repository or its files directly as a live Project or Atlas guidebook, and NEVER attach this repository as a Project Target or Reference repository.**
- To use a template on a Project or Atlas, copy and tailor it into that Project/Crew's own `roadwork/guidebooks/<slug>.md` via `/roadwork-guidebook` (which saves the template as `<slug>.source.md` and binds the tailored guidebook to that Atlas).
GB_CLAUDE_EOF
  fi
  if [ ! -f "${GB_WORK}/README.md" ] || [ "${GB_CREATED}" = "1" ]; then
    cat << GB_README_EOF > "${GB_WORK}/README.md"
# ${GH_ORG} — Organizational Guidebook Templates

> **Template Store Only — Do Not Reference Directly From Any Project or Atlas**
> Every \`<slug>.md\` file in this repository is an organization-level **starting-point template** (\`kind: template\`, \`atlas: ""\`, \`destination: ""\`).
> **Never reference this repository directly as a live Project or Atlas guidebook, and never attach it as a Project Target or Reference repo.**
> Instead, copy and tailor templates into each Project/Crew's own \`roadwork/guidebooks/<slug>.md\` via \`/roadwork-guidebook\`.

## How Roadwork Uses This Store

Point \`guidebook-templates\` (configured automatically by CC Dispatch Works via \`ROADWORK_CONFIG\`) to this repository, then copy and tailor a template into the Project's own \`roadwork/guidebooks/\` folder:

\`\`\`text
/roadwork-guidebook
/roadwork-guidebook template: <slug>
\`\`\`
GB_README_EOF
  fi
  (
    cd "${GB_WORK}"
    git checkout -B main >/dev/null 2>&1 || true
    if ! git config user.name >/dev/null 2>&1; then git config user.name "CC Dispatch Works"; fi
    if ! git config user.email >/dev/null 2>&1; then git config user.email "cc-dispatch@users.noreply.github.com"; fi
    git add README.md CLAUDE.md
    if ! git diff --cached --quiet; then
      git commit -m "Seed ${GUIDEBOOKS_NAME} with self-exclusion README.md and CLAUDE.md" >/dev/null
      git_authed push -u origin main >/dev/null
      echo "[init-works-repos] [OK] Seeded '${GB_FULL}' with self-exclusion README.md and CLAUDE.md."
    else
      echo "[init-works-repos] [OK] '${GB_FULL}' already has self-exclusion docs."
    fi
  )
else
  echo "  [WARN] Could not clone '${GB_FULL}' to seed README.md/CLAUDE.md." >&2
fi

echo "[init-works-repos] Done! Both '${DOCS_FULL}' and '${GB_FULL}' are ready."
