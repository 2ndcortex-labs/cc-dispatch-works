#!/usr/bin/env bash
# Idempotently create and seed a Works' two core GitHub repos on <gh-org>:
#   1. <gh-org>/cc-dispatch-super-docs  (seeded from templates/super-docs-skeleton/)
#   2. <gh-org>/cc-dispatch-guidebooks  (reusable Guidebook Templates store)
#
# Usage:
#   ./scripts/init-works-repos.sh --github-org <gh-org> [--works <works>] [--super-docs-repo <name>] [--guidebooks-repo <name>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SKELETON_DIR="${REPO_ROOT}/templates/super-docs-skeleton"

GH_ORG=""
WORKS=""
SUPER_DOCS_NAME="cc-dispatch-super-docs"
GUIDEBOOKS_NAME="cc-dispatch-guidebooks"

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
      echo "Usage: ./scripts/init-works-repos.sh --github-org <gh-org> [--works <works>] [--super-docs-repo <name>] [--guidebooks-repo <name>]"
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

if ! command -v gh >/dev/null 2>&1; then
  echo "ERROR: 'gh' CLI is required (install via 'brew install gh' and run 'gh auth login')." >&2
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "ERROR: 'gh' CLI is not authenticated. Run 'gh auth login' first." >&2
  exit 1
fi

DOCS_FULL="${GH_ORG}/${SUPER_DOCS_NAME}"
GB_FULL="${GH_ORG}/${GUIDEBOOKS_NAME}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

# 1. Create & seed <gh-org>/cc-dispatch-super-docs from local templates/super-docs-skeleton/
if gh repo view "${DOCS_FULL}" >/dev/null 2>&1; then
  echo "[init-works-repos] Repo '${DOCS_FULL}' already exists — checking skeleton seed..."
else
  echo "[init-works-repos] Creating private repo '${DOCS_FULL}'..."
  gh repo create "${DOCS_FULL}" --private --description "CC Dispatch Works Super-side documentation & playbooks${WORKS:+ (${WORKS})}" >/dev/null
fi

DOCS_WORK="${TMP_DIR}/super-docs"
if gh repo clone "${DOCS_FULL}" "${DOCS_WORK}" >/dev/null 2>&1; then
  # Empty repo clone succeeds with no commits yet; detect whether shared/PLAYBOOK.md exists
  if [ ! -f "${DOCS_WORK}/shared/PLAYBOOK.md" ]; then
    echo "[init-works-repos] Seeding '${DOCS_FULL}' from templates/super-docs-skeleton/..."
    # Copy skeleton files without overwriting any existing files (e.g. existing README.md if non-default)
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
        git commit -m "Seed ${SUPER_DOCS_NAME} from templates/super-docs-skeleton" >/dev/null
        git push -u origin main >/dev/null
        echo "[init-works-repos] [OK] Seeded '${DOCS_FULL}' with super-docs-skeleton (shared/PLAYBOOK.md, shared/templates/, guidebooks/)."
      else
        echo "[init-works-repos] [OK] '${DOCS_FULL}' already contains skeleton files."
      fi
    )
  else
    echo "[init-works-repos] [OK] '${DOCS_FULL}' already seeded (shared/PLAYBOOK.md present)."
  fi
else
  echo "ERROR: Could not clone '${DOCS_FULL}' to seed skeleton." >&2
  exit 1
fi

# 2. Create & initialize <gh-org>/cc-dispatch-guidebooks
if gh repo view "${GB_FULL}" >/dev/null 2>&1; then
  echo "[init-works-repos] [OK] Repo '${GB_FULL}' already exists."
else
  echo "[init-works-repos] Creating private repo '${GB_FULL}'..."
  gh repo create "${GB_FULL}" --private --add-readme --description "Reusable Guidebook Templates (<slug>.md) for CC Dispatch Works${WORKS:+ (${WORKS})}" >/dev/null
  echo "[init-works-repos] [OK] Created '${GB_FULL}'."
fi

echo "[init-works-repos] Done! Both '${DOCS_FULL}' and '${GB_FULL}' are ready."
