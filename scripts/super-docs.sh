#!/usr/bin/env bash
# Per-slug / per-project sparse-checkout manager for the Works-owned <gh-org>/cc-dispatch-super-docs repo.
# Supports both:
#   - 2-tier multi-crew Projects: projects/<project>/{northstar,manifesto,geometry}.md
#                                 projects/<project>/crews/<crew>/{charter,BRIEF,PLAYBOOK_local,HANDOFF,DECISIONS}.md
#   - Standalone flat Crews:      crews/<slug>/{northstar,manifesto,charter,BRIEF,PLAYBOOK_local,HANDOFF,DECISIONS}.md
#   - Legacy fallback:            workers/<slug>/...
#
# Isolates each crew slug (and project) into its own local working tree so concurrent Supers
# (Antigravity & Codex on the same host) never collide on .git/index.lock.
#
# Usage:
#   # Project-level (northstar.md, manifesto.md, geometry.md)
#   ./scripts/super-docs.sh [--works <works>] project-path <project>
#   ./scripts/super-docs.sh [--works <works>] project-sync <project> [--autostash]
#   ./scripts/super-docs.sh [--works <works>] project-hydrate <project> [--autostash]
#   ./scripts/super-docs.sh [--works <works>] project-save <project> "<commit-summary>"
#   ./scripts/super-docs.sh [--works <works>] project-scaffold <project> [--no-push]
#
#   # Crew-level (auto-detects projects/<project>/crews/<slug> or uses --project <project>, falls back to crews/<slug>)
#   ./scripts/super-docs.sh [--works <works>] [--project <project>] path <slug>
#   ./scripts/super-docs.sh [--works <works>] [--project <project>] sync <slug> [--autostash]
#   ./scripts/super-docs.sh [--works <works>] [--project <project>] hydrate <slug> [--no-live] [--autostash]
#   ./scripts/super-docs.sh [--works <works>] [--project <project>] save <slug> "<commit-summary>"
#   ./scripts/super-docs.sh [--works <works>] [--project <project>] scaffold <slug> [--no-push]
#   # Works-wide Roadwork Guidebook Templates (guidebooks/<slug>.md)
#   ./scripts/super-docs.sh [--works <works>] guidebook-path
#   ./scripts/super-docs.sh [--works <works>] guidebook-list [--autostash]
#   ./scripts/super-docs.sh [--works <works>] guidebook-read <slug> [--autostash]
#   ./scripts/super-docs.sh [--works <works>] guidebook-check <slug-or-file>
#   ./scripts/super-docs.sh [--works <works>] guidebook-save <slug> "<commit-summary>" [--no-push]
#   # Phone-first Voice Stand-Up bundle import (local paste or staged on CC Dispatch Works)
#   ./scripts/super-docs.sh [--works <works>] import-bundle [--file <path>] [--project <project>] [--crew <crew>] [--no-push]
#   ./scripts/super-docs.sh [--works <works>] pull-staged [--id <bundle-id>] [--list] [--no-push]
set -euo pipefail

PROJECT_SLUG="${SCL_PROJECT:-}"

while [ $# -gt 0 ]; do
  case "${1:-}" in
    --works|--roster|--fleet|--org)
      export SCL_ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    --project)
      PROJECT_SLUG="${2:?Missing value for --project}"
      shift 2
      ;;
    *)
      break
      ;;
  esac
done

CMD="${1:?Usage: super-docs.sh [--works <works>] [--project <project>] <path|sync|hydrate|save|scaffold|project-path|project-sync|project-hydrate|project-save|project-scaffold|guidebook-path|guidebook-list|guidebook-read|guidebook-check|guidebook-save|import-bundle|pull-staged> ...}"
shift

if [ "${CMD}" = "-h" ] || [ "${CMD}" = "--help" ]; then
  echo "Usage: super-docs.sh [--works <works>] [--project <project>] <path|sync|hydrate|save|scaffold|project-path|project-sync|project-hydrate|project-save|project-scaffold|guidebook-path|guidebook-list|guidebook-read|guidebook-check|guidebook-save|import-bundle|pull-staged> ..."
  exit 0
fi

# Allow --project immediately after CMD as well
while [ $# -gt 0 ]; do
  case "${1:-}" in
    --project)
      PROJECT_SLUG="${2:?Missing value for --project}"
      shift 2
      ;;
    *)
      break
      ;;
  esac
done

validate_slug() {
  local label="$1"
  local val="$2"
  if ! printf '%s' "${val}" | grep -Eq '^[a-z0-9][a-z0-9-]{0,62}$'; then
    echo "ERROR: Invalid ${label} '${val}' (must match ^[a-z0-9][a-z0-9-]{0,62}$)" >&2
    exit 2
  fi
}

validate_guidebook_slug() {
  local val="$1"
  if ! printf '%s' "${val}" | grep -Eq '^[a-z0-9]+(-[a-z0-9]+)*$'; then
    echo "ERROR: Invalid guidebook slug '${val}' (must be kebab-case ^[a-z0-9]+(-[a-z0-9]+)*$)" >&2
    exit 2
  fi
}

IS_PROJECT_CMD=0
IS_BUNDLE_CMD=0
IS_GUIDEBOOK_CMD=0
GUIDEBOOK_ARG=""
SLUG=""
case "${CMD}" in
  import-bundle|pull-staged)
    IS_BUNDLE_CMD=1
    SLUG="bundle-import"
    if [ -n "${PROJECT_SLUG}" ]; then
      validate_slug "project slug" "${PROJECT_SLUG}"
    fi
    ;;
  guidebook-path|guidebook-list)
    IS_GUIDEBOOK_CMD=1
    SLUG="guidebooks"
    ;;
  guidebook-read|guidebook-save)
    IS_GUIDEBOOK_CMD=1
    SLUG="guidebooks"
    GUIDEBOOK_ARG="${1:?Missing <guidebook-slug> argument}"
    shift
    validate_guidebook_slug "${GUIDEBOOK_ARG}"
    ;;
  guidebook-check)
    IS_GUIDEBOOK_CMD=1
    SLUG="guidebooks"
    GUIDEBOOK_ARG="${1:?Missing <guidebook-slug-or-file> argument}"
    shift
    ;;
  project-path|project-sync|project-hydrate|project-save|project-scaffold)
    SLUG="${1:?Missing <slug> argument}"
    shift
    IS_PROJECT_CMD=1
    PROJECT_SLUG="${SLUG}"
    validate_slug "project slug" "${PROJECT_SLUG}"
    ;;
  *)
    SLUG="${1:?Missing <slug> argument}"
    shift
    validate_slug "crew slug" "${SLUG}"
    if [ -n "${PROJECT_SLUG}" ]; then
      validate_slug "project slug" "${PROJECT_SLUG}"
    fi
    ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

RAW_REPO="${SCL_SUPER_DOCS_REPO:-}"
if [ -z "${RAW_REPO}" ]; then
  echo "ERROR: SCL_SUPER_DOCS_REPO is not configured (set in GSM 'cc-dispatch-shared' or env, e.g. 2ndcortex-labs/super-docs)." >&2
  exit 1
fi

normalize_repo_url() {
  local raw="$1"
  raw="$(printf '%s' "${raw}" | tr -d '\r\n ')"
  case "${raw}" in
    http://*|https://*|ssh://*|git@*|file://*|/*|./*|../*)
      printf '%s' "${raw}"
      ;;
    */*)
      raw="${raw%.git}"
      printf 'https://github.com/%s.git' "${raw}"
      ;;
    *)
      printf '%s' "${raw}"
      ;;
  esac
}

REMOTE_URL="$(normalize_repo_url "${RAW_REPO}")"
ORG_KEY="${SCL_ORG:-default}"
CACHE_BASE="${SCL_SUPER_DOCS_CACHE_DIR:-${HOME}/.local/share/cc-super/super-docs}"
if [ "${IS_PROJECT_CMD}" = "1" ]; then
  WORK_DIR="${CACHE_BASE}/${ORG_KEY}/project--${PROJECT_SLUG}"
elif [ "${IS_GUIDEBOOK_CMD}" = "1" ]; then
  WORK_DIR="${CACHE_BASE}/${ORG_KEY}/guidebooks"
else
  WORK_DIR="${CACHE_BASE}/${ORG_KEY}/${SLUG}"
fi
CREW_REL="crews/${SLUG}"
LEGACY_REL="workers/${SLUG}"

# Optional zero-disk-config token auth via ephemeral GIT_ASKPASS
SUPER_TOKEN="${SCL_SUPER_DOCS_GITHUB_TOKEN:-}"
ASKPASS_SCRIPT=""
cleanup_askpass() {
  if [ -n "${ASKPASS_SCRIPT}" ] && [ -f "${ASKPASS_SCRIPT}" ]; then
    rm -f "${ASKPASS_SCRIPT}"
  fi
}
trap cleanup_askpass EXIT

if [ -n "${SUPER_TOKEN}" ]; then
  export SUPER_TOKEN
  ASKPASS_SCRIPT="$(mktemp)"
  chmod 700 "${ASKPASS_SCRIPT}"
  cat << 'ASKPASS_EOF' > "${ASKPASS_SCRIPT}"
#!/usr/bin/env sh
case "$1" in
  *Username*) printf '%s\n' 'x-access-token' ;;
  *) printf '%s\n' "${SUPER_TOKEN}" ;;
esac
ASKPASS_EOF
  export GIT_ASKPASS="${ASKPASS_SCRIPT}"
  export GIT_TERMINAL_PROMPT=0
fi

resolve_branch() {
  local b=""
  b="$(git -C "${WORK_DIR}" symbolic-ref --short HEAD 2>/dev/null || true)"
  if [ -z "${b}" ]; then
    b="$(git -C "${WORK_DIR}" remote show origin 2>/dev/null | sed -n '/HEAD branch/s/.*: //p' | tr -d '\r\n ' || true)"
  fi
  printf '%s' "${b:-main}"
}

detect_project_for_crew() {
  if [ -n "${PROJECT_SLUG}" ]; then
    printf '%s' "${PROJECT_SLUG}"
    return 0
  fi
  if [ -d "${WORK_DIR}/.git" ]; then
    local found=""
    found="$(git -C "${WORK_DIR}" ls-tree -r --name-only HEAD -- projects 2>/dev/null \
      | awk -F/ -v s="${SLUG}" '$1=="projects" && $3=="crews" && $4==s { print $2; exit }' || true)"
    if [ -n "${found}" ]; then
      printf '%s' "${found}"
      return 0
    fi
  fi
  # Also check untracked/local project crew dir if scaffolded locally
  if [ -d "${WORK_DIR}/projects" ]; then
    local d=""
    for d in "${WORK_DIR}/projects"/*/crews/"${SLUG}"; do
      if [ -d "${d}" ]; then
        basename "$(dirname "$(dirname "${d}")")"
        return 0
      fi
    done
  fi
  return 0
}

apply_sparse_set() {
  if [ "${IS_BUNDLE_CMD}" = "1" ]; then
    git -C "${WORK_DIR}" sparse-checkout set --cone shared guidebooks >/dev/null 2>&1 || true
    return 0
  fi
  if [ "${IS_GUIDEBOOK_CMD}" = "1" ]; then
    git -C "${WORK_DIR}" sparse-checkout set --cone shared guidebooks >/dev/null 2>&1 || true
    return 0
  fi
  if [ "${IS_PROJECT_CMD}" = "1" ]; then
    git -C "${WORK_DIR}" sparse-checkout set --cone shared guidebooks "projects/${PROJECT_SLUG}" >/dev/null 2>&1 || true
    return 0
  fi
  local proj
  proj="$(detect_project_for_crew)"
  if [ -n "${proj}" ]; then
    # In --cone mode, adding projects/<proj>/crews/<slug> + projects/<proj>/guidebooks includes
    # top-level Project docs AND mandated Project guidebooks WITHOUT sibling crews!
    git -C "${WORK_DIR}" sparse-checkout set --cone shared guidebooks "projects/${proj}/guidebooks" "projects/${proj}/crews/${SLUG}" "${CREW_REL}" "${LEGACY_REL}" >/dev/null 2>&1 || true
  else
    git -C "${WORK_DIR}" sparse-checkout set --cone shared guidebooks "${CREW_REL}" "${LEGACY_REL}" >/dev/null 2>&1 || true
  fi
}

resolve_active_rel() {
  if [ "${IS_GUIDEBOOK_CMD}" = "1" ]; then
    printf 'guidebooks'
    return 0
  fi
  if [ "${IS_PROJECT_CMD}" = "1" ]; then
    printf 'projects/%s' "${PROJECT_SLUG}"
    return 0
  fi
  local proj
  proj="$(detect_project_for_crew)"
  if [ -n "${proj}" ]; then
    printf 'projects/%s/crews/%s' "${proj}" "${SLUG}"
  elif [ -d "${WORK_DIR}/${CREW_REL}" ]; then
    printf '%s' "${CREW_REL}"
  elif [ -d "${WORK_DIR}/${LEGACY_REL}" ]; then
    printf '%s' "${LEGACY_REL}"
  else
    printf '%s' "${CREW_REL}"
  fi
}

ensure_clone() {
  if [ -d "${WORK_DIR}/.git" ]; then
    git -C "${WORK_DIR}" remote set-url origin "${REMOTE_URL}" >/dev/null 2>&1 || true
    apply_sparse_set
    return 0
  fi

  mkdir -p "$(dirname "${WORK_DIR}")"
  git clone --no-checkout "${REMOTE_URL}" "${WORK_DIR}" >/dev/null 2>&1
  git -C "${WORK_DIR}" sparse-checkout init --cone >/dev/null 2>&1
  local branch=""
  branch="$(git -C "${WORK_DIR}" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)"
  branch="${branch:-main}"
  git -C "${WORK_DIR}" checkout "${branch}" >/dev/null 2>&1
  apply_sparse_set
}

sync_repo() {
  local autostash="${1:-0}"
  ensure_clone
  local active_rel
  active_rel="$(resolve_active_rel)"
  local dirty=""
  if [ "${IS_PROJECT_CMD}" = "1" ]; then
    dirty="$(git -C "${WORK_DIR}" status --porcelain -- "${active_rel}" ":(exclude)${active_rel}/crews" 2>/dev/null || true)"
  else
    dirty="$(git -C "${WORK_DIR}" status --porcelain -- "${active_rel}" 2>/dev/null || true)"
  fi
  if [ -n "${dirty}" ] && [ "${autostash}" != "1" ]; then
    echo "ERROR: Uncommitted local changes exist in ${WORK_DIR}/${active_rel}:" >&2
    printf '%s\n' "${dirty}" >&2
    echo "Report these to the Operator before pulling, or re-run with --autostash / save them first." >&2
    exit 3
  fi
  local branch
  branch="$(resolve_branch)"
  if [ "${autostash}" = "1" ]; then
    git -C "${WORK_DIR}" pull --rebase --autostash origin "${branch}" >/dev/null
  else
    git -C "${WORK_DIR}" pull --ff-only origin "${branch}" >/dev/null
  fi
  apply_sparse_set
}

push_with_retry() {
  local active_rel="$1"
  local branch
  branch="$(resolve_branch)"
  local attempt=1
  while [ "${attempt}" -le 3 ]; do
    if ! git -C "${WORK_DIR}" pull --rebase origin "${branch}" >/dev/null 2>&1; then
      git -C "${WORK_DIR}" rebase --abort >/dev/null 2>&1 || true
      echo "ERROR: Merge conflict while rebasing ${active_rel} onto origin/${branch}. Alert the Operator; never force-push." >&2
      exit 5
    fi
    if git -C "${WORK_DIR}" push origin "${branch}" >/dev/null 2>&1; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  echo "ERROR: Failed to push ${active_rel} to origin/${branch} after 3 attempts." >&2
  exit 1
}

scan_docs_secrets() {
  local active_rel="$1"
  local exclude_sub="${2:-}"
  node - "${WORK_DIR}" "${active_rel}" "${exclude_sub}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const [workDir, targetRel, excludeSub] = process.argv.slice(2);
const gitArgs = ['-C', workDir, 'status', '--porcelain', '-uall', '--', targetRel];
if (excludeSub) gitArgs.push(`:(exclude)${excludeSub}`);
const statusOut = execFileSync('git', gitArgs, { encoding: 'utf8' });
const files = statusOut
  .split('\n')
  .map((l) => l.trimEnd())
  .filter(Boolean)
  .map((l) => {
    const code = l.slice(0, 2);
    if (code.includes('D')) return null;
    let rel = l.slice(3).trim();
    if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
    return rel;
  })
  .filter(Boolean);

const rules = [
  { name: 'OpenAI/Anthropic API key (sk-)', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: 'GitHub token (ghp_/gho_/github_pat_)', re: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'Google API key (AIza)', re: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { name: 'Cloudflare Access Secret (cfast_)', re: /\bcfast_[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Private Key Block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'Bearer Token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*\b/ },
];

const violations = [];
for (const rel of files) {
  const full = path.join(workDir, rel);
  if (!fs.existsSync(full)) continue;
  const st = fs.statSync(full);
  if (!st.isFile()) continue;
  if (st.size > 512 * 1024) {
    violations.push(`${rel}: exceeds 512KB limit (${st.size} bytes) — keep binaries/large artifacts on /workspace/.super-artifacts/`);
    continue;
  }
  const buf = fs.readFileSync(full);
  if (buf.includes(0)) {
    violations.push(`${rel}: appears to be a binary file — keep binaries out of super-docs`);
    continue;
  }
  const text = buf.toString('utf8');
  for (const rule of rules) {
    if (rule.re.test(text)) {
      violations.push(`${rel}: matched secret guard (${rule.name})`);
    }
  }
}

if (violations.length > 0) {
  console.error('ERROR: Secret/binary guard blocked commit in super-docs:');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(4);
}
NODE_EOF
}

resolve_template_dir() {
  local tpl="${WORK_DIR}/shared/templates"
  if [ ! -d "${tpl}" ] && [ -d "${REPO_ROOT}/templates/cc-dispatch-super-docs-skeleton/shared/templates" ]; then
    tpl="${REPO_ROOT}/templates/cc-dispatch-super-docs-skeleton/shared/templates"
  fi
  printf '%s' "${tpl}"
}

scaffold_project_files() {
  local proj="$1"
  local proj_dir="${WORK_DIR}/projects/${proj}"
  local tpl_dir
  tpl_dir="$(resolve_template_dir)"
  mkdir -p "${proj_dir}/crews"
  [ -f "${proj_dir}/crews/.gitkeep" ] || touch "${proj_dir}/crews/.gitkeep"
  for fname in northstar.md manifesto.md geometry.md; do
    if [ ! -f "${proj_dir}/${fname}" ]; then
      if [ -f "${tpl_dir}/${fname}" ]; then
        sed -e "s/<project>/${proj}/g" -e "s/<slug>/${proj}/g" "${tpl_dir}/${fname}" > "${proj_dir}/${fname}"
      elif [ -f "${REPO_ROOT}/templates/cc-dispatch-super-docs-skeleton/shared/templates/${fname}" ]; then
        sed -e "s/<project>/${proj}/g" -e "s/<slug>/${proj}/g" "${REPO_ROOT}/templates/cc-dispatch-super-docs-skeleton/shared/templates/${fname}" > "${proj_dir}/${fname}"
      fi
    fi
  done
  if [ ! -f "${proj_dir}/DECISIONS.md" ]; then
    cat << DECISIONS_EOF > "${proj_dir}/DECISIONS.md"
# Project Decisions (Cross-Plane Consistency Ledger) — ${proj}

> **Operator + Super only (visible across all Crews in \`${proj}\`).**
> Record **project-wide and cross-plane rulings** here: shared API/schema contracts, auth/error formats, design tokens, vendor rulings, and settled ambiguities affecting more than one workstream. Keep single-crew local rulings in \`crews/<slug>/DECISIONS.md\`.

---

## Settled Rulings

- _None yet. Format: \`- YYYY-MM-DD — [Decision] (Affects: <planes> | Rationale: ...)\`_
DECISIONS_EOF
  fi
}

validate_guidebook_file() {
  local target_file="$1"
  local expected_slug="${2:-}"
  node - "${target_file}" "${expected_slug}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');

const [filePath, expectedSlug] = process.argv.slice(2);
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const KEYS = ['kind', 'atlas', 'destination'];
const SIX = ['Standards', 'Stack', 'Vendors', 'Judgements', 'Sources', 'Changelog'];

if (!fs.existsSync(filePath)) {
  console.error(`ERROR: Guidebook file not found: ${filePath}`);
  process.exit(1);
}

const base = path.basename(filePath);
if (base.endsWith('.source.md')) {
  console.error(`FAULT filename ${base} must not end with .source.md`);
  process.exit(1);
}
const slug = expectedSlug || (base.endsWith('.md') ? base.slice(0, -3) : '');
if (!KEBAB.test(slug)) {
  console.error(`FAULT guidebook slug ${JSON.stringify(slug)} is not kebab-case (^[a-z0-9]+(-[a-z0-9]+)*$)`);
  process.exit(1);
}

const text = fs.readFileSync(filePath, 'utf8');
const lines = text.split(/\r?\n/);
const faults = [];

if (lines[0] !== '---') {
  faults.push('no header block: first line must be "---"');
} else {
  const end = lines.indexOf('---', 1);
  if (end < 0) {
    faults.push('header block has no closing "---" line');
  } else {
    const keys = new Map();
    for (const l of lines.slice(1, end)) {
      const m = l.match(/^([A-Za-z0-9_-]+):[ \t]*(.*?)[ \t]*$/);
      if (!m) {
        faults.push(`header block line ${JSON.stringify(l)} is not "key: value"`);
        continue;
      }
      if (keys.has(m[1])) faults.push(`header block repeats key ${m[1]}`);
      const q = m[2].match(/^"(.*)"$/);
      keys.set(m[1], q ? q[1] : m[2]);
    }
    const keyNames = [...keys.keys()];
    if (keyNames.length !== 3 || !KEYS.every((k) => keys.has(k))) {
      faults.push(`header block keys are ${keyNames.join(', ') || 'none'}, must be exactly kind, atlas, destination`);
    }
    if (keys.get('kind') !== 'template') {
      faults.push(`kind must be "template" for Works guidebook templates (got ${JSON.stringify(keys.get('kind') ?? '')})`);
    }
    if (keys.get('atlas') || keys.get('destination')) {
      faults.push('kind template must leave atlas and destination empty ("")');
    }

    const body = lines.slice(end + 1);
    if (!(body[0] || '').startsWith('# Guidebook: ')) {
      faults.push('first line immediately after closing "---" must start with "# Guidebook: " (no blank line)');
    }
    const headings = body.filter((l) => l.startsWith('## ')).map((l) => l.slice(3).trim());
    let i = 0;
    const take = (name) => (headings[i] === name ? (i++, true) : false);
    let partsOk = take('Standards');
    take('Stack');
    partsOk = partsOk && take('Vendors') && take('Judgements');
    const tail = headings.slice(-2);
    const middle = headings.slice(i, headings.length - 2);
    partsOk = partsOk && headings.length - i >= 2 && tail[0] === 'Sources' && tail[1] === 'Changelog' && middle.every((x) => !SIX.includes(x));
    if (!partsOk) {
      faults.push('headings must be ## Standards, optional ## Stack, ## Vendors, ## Judgements, optional item parts, ## Sources, ## Changelog in that exact order');
    }

    const bodyText = body.join('\n');
    const membraneRules = [
      { label: 'super-docs', re: /\bsuper-docs\b/i },
      { label: 'cc-super', re: /\bcc-super\b/i },
      { label: 'cc-dispatch', re: /\bcc-dispatch\b/i },
      { label: 'northstar.md', re: /\bnorthstar\.md\b/i },
      { label: 'manifesto.md', re: /\bmanifesto\.md\b/i },
      { label: 'geometry.md', re: /\bgeometry\.md\b/i },
      { label: 'BRIEF.md', re: /\bBRIEF\.md\b/ },
      { label: 'PLAYBOOK_local.md', re: /\bPLAYBOOK_local\.md\b/ },
      { label: 'shared/PLAYBOOK.md', re: /shared\/PLAYBOOK\.md/i },
      { label: 'HANDOFF.md', re: /\bHANDOFF\.md\b/ },
      { label: 'DECISIONS.md', re: /\bDECISIONS\.md\b/ },
      { label: 'Superintendent', re: /\bSuperintendent\b/i },
    ];
    for (const rule of membraneRules) {
      if (rule.re.test(bodyText)) {
        faults.push(`membrane leak: mentions Super-side term "${rule.label}"`);
      }
    }
  }
}

const secretRules = [
  { name: 'OpenAI/Anthropic API key (sk-)', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: 'GitHub token (ghp_/gho_/github_pat_)', re: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'Google API key (AIza)', re: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { name: 'Cloudflare Access Secret (cfast_)', re: /\bcfast_[A-Za-z0-9_-]{16,}\b/ },
  { name: 'Private Key Block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'Bearer Token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*\b/ },
];
for (const rule of secretRules) {
  if (rule.re.test(text)) {
    faults.push(`secret guard: matched ${rule.name}`);
  }
}

if (faults.length > 0) {
  for (const f of faults) console.error(`FAULT ${f}`);
  process.exit(1);
}
console.log(`OK guidebook-check (${slug})`);
NODE_EOF
}

case "${CMD}" in
  guidebook-path)
    ensure_clone
    mkdir -p "${WORK_DIR}/guidebooks"
    printf '%s/guidebooks\n' "${WORK_DIR}"
    ;;

  guidebook-list)
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --autostash) AUTOSTASH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"
    node - "${WORK_DIR}" "${RAW_REPO}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');
const [workDir, rawRepo] = process.argv.slice(2);
const gbDir = path.join(workDir, 'guidebooks');
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const files = fs.existsSync(gbDir)
  ? fs.readdirSync(gbDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.endsWith('.source.md') && KEBAB.test(e.name.slice(0, -3)))
      .map((e) => e.name)
      .sort()
  : [];
console.log(`guidebooks: ${files.length} (repo: ${rawRepo})`);
for (const f of files) {
  const slug = f.slice(0, -3);
  const txt = fs.readFileSync(path.join(gbDir, f), 'utf8');
  const titleMatch = txt.match(/^# Guidebook:\s*(.+)$/m);
  const archMatch = txt.match(/^\*\*Architectures:\*\*\s*(.+)$/m);
  const sections = txt.split(/\r?\n/).filter((l) => l.startsWith('## ')).map((l) => l.slice(3).trim());
  const title = titleMatch ? titleMatch[1].trim() : '(untitled)';
  const arch = archMatch ? archMatch[1].trim() : 'none';
  console.log(`${slug} — ${title} — architectures: ${arch} — sections: ${sections.join(', ')}`);
}
NODE_EOF
    ;;

  guidebook-read)
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --autostash) AUTOSTASH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"
    GB_FILE="${WORK_DIR}/guidebooks/${GUIDEBOOK_ARG}.md"
    if [ ! -f "${GB_FILE}" ]; then
      echo "ERROR: Guidebook template '${GUIDEBOOK_ARG}' not found at ${GB_FILE}." >&2
      exit 1
    fi
    cat "${GB_FILE}"
    ;;

  guidebook-check)
    if [ -f "${GUIDEBOOK_ARG}" ]; then
      validate_guidebook_file "${GUIDEBOOK_ARG}" ""
    else
      validate_guidebook_slug "${GUIDEBOOK_ARG}"
      ensure_clone
      validate_guidebook_file "${WORK_DIR}/guidebooks/${GUIDEBOOK_ARG}.md" "${GUIDEBOOK_ARG}"
    fi
    ;;

  guidebook-save)
    MSG=""
    NO_PUSH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --no-push) NO_PUSH=1; shift ;;
        *)
          if [ -z "${MSG}" ]; then
            MSG="$1"; shift
          else
            echo "ERROR: Unexpected argument: $1" >&2; exit 2
          fi
          ;;
      esac
    done
    if [ -z "${MSG}" ]; then
      echo 'Usage: super-docs.sh guidebook-save <slug> "<commit-summary>" [--no-push]' >&2
      exit 2
    fi
    ensure_clone
    GB_REL="guidebooks/${GUIDEBOOK_ARG}.md"
    GB_FILE="${WORK_DIR}/${GB_REL}"
    if [ ! -f "${GB_FILE}" ]; then
      echo "ERROR: Guidebook file '${GB_FILE}' does not exist." >&2
      exit 1
    fi
    validate_guidebook_file "${GB_FILE}" "${GUIDEBOOK_ARG}"
    if [ ! -f "${WORK_DIR}/guidebooks/README.md" ] && [ -f "${REPO_ROOT}/templates/cc-dispatch-super-docs-skeleton/guidebooks/README.md" ]; then
      cp "${REPO_ROOT}/templates/cc-dispatch-super-docs-skeleton/guidebooks/README.md" "${WORK_DIR}/guidebooks/README.md"
      git -C "${WORK_DIR}" add -- "guidebooks/README.md" >/dev/null 2>&1 || true
    fi
    scan_docs_secrets "guidebooks"
    git -C "${WORK_DIR}" add -- "${GB_REL}"
    if git -C "${WORK_DIR}" diff --cached --quiet -- guidebooks; then
      echo "[super-docs] No changes in ${GB_REL} to commit."
      exit 0
    fi
    git -C "${WORK_DIR}" commit -m "super(guidebook/${GUIDEBOOK_ARG}): ${MSG}" -- guidebooks >/dev/null
    if [ "${NO_PUSH}" != "1" ]; then
      push_with_retry "${GB_REL}"
      echo "[super-docs] Committed and pushed ${GB_REL} ('super(guidebook/${GUIDEBOOK_ARG}): ${MSG}')."
    else
      echo "[super-docs] Committed ${GB_REL} locally (--no-push)."
    fi
    ;;

  project-path)
    ensure_clone
    printf '%s/projects/%s\n' "${WORK_DIR}" "${PROJECT_SLUG}"
    ;;

  project-sync)
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --autostash) AUTOSTASH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"
    echo "[super-docs] Synced ${WORK_DIR}/projects/${PROJECT_SLUG}"
    ;;

  project-hydrate)
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --autostash) AUTOSTASH=1; shift ;;
        --no-live)   shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"

    node - "${WORK_DIR}" "${PROJECT_SLUG}" "${RAW_REPO}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');

const [workDir, projSlug, rawRepo] = process.argv.slice(2);
const projDir = path.join(workDir, 'projects', projSlug);
const sharedPlaybook = path.join(workDir, 'shared', 'PLAYBOOK.md');

console.log(`========================================================================`);
console.log(` PROJECT HYDRATE: ${projSlug} (repo: ${rawRepo})`);
console.log(` Local path: ${projDir}`);
console.log(`========================================================================\n`);

console.log(`--- [1] SHARED ROSTER PLAYBOOK: shared/PLAYBOOK.md ---`);
if (fs.existsSync(sharedPlaybook)) {
  console.log(fs.readFileSync(sharedPlaybook, 'utf8').trimEnd());
} else {
  console.log('(shared/PLAYBOOK.md not found)');
}
console.log('');

if (!fs.existsSync(projDir)) {
  console.log(`--- [2] PROJECT FOLDER: projects/${projSlug}/ (NOT FOUND) ---`);
  console.log(`Run './scripts/super-docs.sh project-scaffold ${projSlug}' to create starter stubs.`);
  process.exit(0);
}

const canonicalOrder = ['northstar.md', 'manifesto.md', 'geometry.md', 'DECISIONS.md', 'COMMISSIONER_NOTES.md'];
const entries = fs.readdirSync(projDir, { withFileTypes: true });
const topFiles = entries
  .filter((e) => e.isFile() && !e.name.startsWith('.'))
  .map((e) => ({ rel: e.name, full: path.join(projDir, e.name) }))
  .sort((a, b) => {
    const ia = canonicalOrder.indexOf(a.rel);
    const ib = canonicalOrder.indexOf(b.rel);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.rel.localeCompare(b.rel);
  });

console.log(`--- [2] PROJECT DOCS: projects/${projSlug}/ (${topFiles.length} file(s)) ---`);
for (const f of topFiles) {
  console.log(`\n### FILE: projects/${projSlug}/${f.rel}`);
  const buf = fs.readFileSync(f.full);
  console.log(buf.includes(0) ? `(binary file skipped: ${buf.length} bytes)` : buf.toString('utf8').trimEnd());
}
console.log('');

const projGbDir = path.join(projDir, 'guidebooks');
const projGbFiles = fs.existsSync(projGbDir)
  ? fs.readdirSync(projGbDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('.') && !e.name.endsWith('.source.md'))
      .map((e) => ({ rel: e.name, full: path.join(projGbDir, e.name) }))
      .sort((a, b) => a.rel.localeCompare(b.rel))
  : [];
if (projGbFiles.length > 0) {
  console.log(`--- [2b] MANDATED PROJECT GUIDEBOOKS: projects/${projSlug}/guidebooks/ (${projGbFiles.length} file(s)) ---`);
  for (const f of projGbFiles) {
    console.log(`\n### FILE: projects/${projSlug}/guidebooks/${f.rel}`);
    const buf = fs.readFileSync(f.full);
    console.log(buf.includes(0) ? `(binary file skipped: ${buf.length} bytes)` : buf.toString('utf8').trimEnd());
  }
  console.log('');
}

const crewsRoot = path.join(projDir, 'crews');
const crewSlugs = fs.existsSync(crewsRoot)
  ? fs.readdirSync(crewsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort()
  : [];

console.log(`--- [3] PROJECT CREWS: projects/${projSlug}/crews/ (${crewSlugs.length} crew(s)) ---`);
if (crewSlugs.length === 0) {
  console.log('(no crews scaffolded yet — run ./scripts/super-docs.sh --project <project> scaffold <crew-slug>)');
} else {
  for (const c of crewSlugs) {
    const cDir = path.join(crewsRoot, c);
    const docs = fs.readdirSync(cDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => e.name)
      .sort();
    console.log(`- ${c}: ${docs.join(', ') || '(empty)'}`);
  }
}
console.log('');

const gbDir = path.join(workDir, 'guidebooks');
const KEBAB_GB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const gbFiles = fs.existsSync(gbDir)
  ? fs.readdirSync(gbDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.endsWith('.source.md') && KEBAB_GB.test(e.name.slice(0, -3)))
      .map((e) => e.name)
      .sort()
  : [];
console.log(`--- [4] WORKS GUIDEBOOK TEMPLATES: guidebooks/ (${gbFiles.length} template(s)) ---`);
if (gbFiles.length === 0) {
  console.log('(none yet — author via cc-super-guidebook)');
} else {
  for (const name of gbFiles) {
    const slug = name.slice(0, -3);
    const txt = fs.readFileSync(path.join(gbDir, name), 'utf8');
    const titleMatch = txt.match(/^# Guidebook:\s*(.+)$/m);
    const archMatch = txt.match(/^\*\*Architectures:\*\*\s*(.+)$/m);
    const title = titleMatch ? titleMatch[1].trim() : '(untitled)';
    const arch = archMatch ? archMatch[1].trim() : 'none';
    console.log(`- ${slug} — ${title} (architectures: ${arch})`);
  }
}
console.log('');
NODE_EOF
    ;;

  project-save)
    MSG="${1:?Usage: super-docs.sh project-save <project> \"<commit-summary>\"}"
    ensure_clone
    PROJ_REL="projects/${PROJECT_SLUG}"
    if [ ! -d "${WORK_DIR}/${PROJ_REL}" ]; then
      echo "ERROR: Project directory '${WORK_DIR}/${PROJ_REL}' does not exist." >&2
      exit 1
    fi
    scan_docs_secrets "${PROJ_REL}" "${PROJ_REL}/crews"
    git -C "${WORK_DIR}" add -A -- "${PROJ_REL}" ":(exclude)${PROJ_REL}/crews"
    if git -C "${WORK_DIR}" diff --cached --quiet -- "${PROJ_REL}" ":(exclude)${PROJ_REL}/crews"; then
      echo "[super-docs] No project-level changes in ${PROJ_REL} to commit."
      exit 0
    fi
    git -C "${WORK_DIR}" commit -m "super(project/${PROJECT_SLUG}): ${MSG}" -- "${PROJ_REL}" ":(exclude)${PROJ_REL}/crews" >/dev/null
    push_with_retry "${PROJ_REL}"
    echo "[super-docs] Committed and pushed ${PROJ_REL} ('super(project/${PROJECT_SLUG}): ${MSG}')."
    ;;

  project-scaffold)
    NO_PUSH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --no-push) NO_PUSH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo 0
    PROJ_REL="projects/${PROJECT_SLUG}"
    scaffold_project_files "${PROJECT_SLUG}"
    git -C "${WORK_DIR}" add -A -- "${PROJ_REL}"
    if git -C "${WORK_DIR}" diff --cached --quiet -- "${PROJ_REL}"; then
      echo "[super-docs] Project folder '${PROJ_REL}' is already scaffolded."
      exit 0
    fi
    git -C "${WORK_DIR}" commit -m "super(project/${PROJECT_SLUG}): scaffold project docs from templates" -- "${PROJ_REL}" >/dev/null
    if [ "${NO_PUSH}" != "1" ]; then
      push_with_retry "${PROJ_REL}"
      echo "[super-docs] Scaffolded and pushed ${PROJ_REL}."
    else
      echo "[super-docs] Scaffolded ${PROJ_REL} locally (--no-push)."
    fi
    ;;

  path)
    while [ $# -gt 0 ]; do
      case "$1" in
        --project) PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    ensure_clone
    ACTIVE_REL="$(resolve_active_rel)"
    printf '%s/%s\n' "${WORK_DIR}" "${ACTIVE_REL}"
    ;;

  sync)
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --autostash) AUTOSTASH=1; shift ;;
        --project)   PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"
    ACTIVE_REL="$(resolve_active_rel)"
    echo "[super-docs] Synced ${WORK_DIR}/${ACTIVE_REL}"
    ;;

  hydrate)
    NO_LIVE=0
    AUTOSTASH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --no-live)   NO_LIVE=1; shift ;;
        --autostash) AUTOSTASH=1; shift ;;
        --project)   PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo "${AUTOSTASH}"
    ACTIVE_REL="$(resolve_active_rel)"
    DETECTED_PROJ="$(detect_project_for_crew)"

    node - "${WORK_DIR}" "${SLUG}" "${RAW_REPO}" "${ACTIVE_REL}" "${DETECTED_PROJ}" << 'NODE_EOF'
const fs = require('node:fs');
const path = require('node:path');

const [workDir, slug, rawRepo, activeRel, projectSlug] = process.argv.slice(2);
const crewDir = path.join(workDir, activeRel);
const sharedPlaybook = path.join(workDir, 'shared', 'PLAYBOOK.md');

console.log(`========================================================================`);
console.log(` SUPER HYDRATE: ${slug}${projectSlug ? ` (project: ${projectSlug})` : ''} (repo: ${rawRepo})`);
console.log(` Local path: ${crewDir}`);
console.log(`========================================================================\n`);

console.log(`--- [1] SHARED ROSTER PLAYBOOK: shared/PLAYBOOK.md ---`);
if (fs.existsSync(sharedPlaybook)) {
  console.log(fs.readFileSync(sharedPlaybook, 'utf8').trimEnd());
} else {
  console.log('(shared/PLAYBOOK.md not found)');
}
console.log('');

let sectionIdx = 2;
if (projectSlug) {
  const projDir = path.join(workDir, 'projects', projectSlug);
  const projOrder = ['northstar.md', 'manifesto.md', 'geometry.md', 'DECISIONS.md', 'COMMISSIONER_NOTES.md'];
  const projFiles = fs.existsSync(projDir)
    ? fs.readdirSync(projDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith('.'))
        .map((e) => ({ rel: e.name, full: path.join(projDir, e.name) }))
        .sort((a, b) => {
          const ia = projOrder.indexOf(a.rel);
          const ib = projOrder.indexOf(b.rel);
          if (ia !== -1 && ib !== -1) return ia - ib;
          if (ia !== -1) return -1;
          if (ib !== -1) return 1;
          return a.rel.localeCompare(b.rel);
        })
    : [];
  console.log(`--- [${sectionIdx}] PROJECT CONSTITUTION & GEOMETRY: projects/${projectSlug}/ (${projFiles.length} file(s)) ---`);
  for (const f of projFiles) {
    console.log(`\n### FILE: projects/${projectSlug}/${f.rel}`);
    const buf = fs.readFileSync(f.full);
    console.log(buf.includes(0) ? `(binary file skipped: ${buf.length} bytes)` : buf.toString('utf8').trimEnd());
  }
  console.log('');
  sectionIdx += 1;

  const projGbDir = path.join(projDir, 'guidebooks');
  const projGbFiles = fs.existsSync(projGbDir)
    ? fs.readdirSync(projGbDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('.') && !e.name.endsWith('.source.md'))
        .map((e) => ({ rel: e.name, full: path.join(projGbDir, e.name) }))
        .sort((a, b) => a.rel.localeCompare(b.rel))
    : [];
  if (projGbFiles.length > 0) {
    console.log(`--- [${sectionIdx}] MANDATED PROJECT GUIDEBOOKS: projects/${projectSlug}/guidebooks/ (${projGbFiles.length} file(s)) ---`);
    for (const f of projGbFiles) {
      console.log(`\n### FILE: projects/${projectSlug}/guidebooks/${f.rel}`);
      const buf = fs.readFileSync(f.full);
      console.log(buf.includes(0) ? `(binary file skipped: ${buf.length} bytes)` : buf.toString('utf8').trimEnd());
    }
    console.log('');
    sectionIdx += 1;
  }
}

if (!fs.existsSync(crewDir)) {
  console.log(`--- [${sectionIdx}] CREW FOLDER: ${activeRel}/ (NOT FOUND) ---`);
  console.log(`Run './scripts/super-docs.sh${projectSlug ? ` --project ${projectSlug}` : ''} scaffold ${slug}' to create starter stubs from shared/templates/.`);
  process.exit(0);
}

const canonicalOrder = [
  'charter.md',
  'PLAYBOOK_local.md',
  'northstar.md',
  'manifesto.md',
  'BRIEF.md',
  'HANDOFF.md',
  'DECISIONS.md',
];

function walk(dir, baseRel = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full, rel));
    } else if (entry.isFile()) {
      out.push({ rel, full });
    }
  }
  return out;
}

const allFiles = walk(crewDir);
allFiles.sort((a, b) => {
  const ia = canonicalOrder.indexOf(a.rel);
  const ib = canonicalOrder.indexOf(b.rel);
  if (ia !== -1 && ib !== -1) return ia - ib;
  if (ia !== -1) return -1;
  if (ib !== -1) return 1;
  return a.rel.localeCompare(b.rel);
});

console.log(`--- [${sectionIdx}] ENTIRE CREW FOLDER: ${activeRel}/ (${allFiles.length} file(s)) ---`);
for (const f of allFiles) {
  console.log(`\n### FILE: ${activeRel}/${f.rel}`);
  const buf = fs.readFileSync(f.full);
  if (buf.includes(0)) {
    console.log(`(binary file skipped: ${buf.length} bytes)`);
  } else {
    console.log(buf.toString('utf8').trimEnd());
  }
}
console.log('');

sectionIdx += 1;
const gbDir = path.join(workDir, 'guidebooks');
const KEBAB_GB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const gbFiles = fs.existsSync(gbDir)
  ? fs.readdirSync(gbDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.endsWith('.source.md') && KEBAB_GB.test(e.name.slice(0, -3)))
      .map((e) => e.name)
      .sort()
  : [];
console.log(`--- [${sectionIdx}] WORKS GUIDEBOOK TEMPLATES: guidebooks/ (${gbFiles.length} template(s)) ---`);
if (gbFiles.length === 0) {
  console.log('(none yet — author via cc-super-guidebook)');
} else {
  for (const name of gbFiles) {
    const gslug = name.slice(0, -3);
    const txt = fs.readFileSync(path.join(gbDir, name), 'utf8');
    const titleMatch = txt.match(/^# Guidebook:\s*(.+)$/m);
    const archMatch = txt.match(/^\*\*Architectures:\*\*\s*(.+)$/m);
    const title = titleMatch ? titleMatch[1].trim() : '(untitled)';
    const arch = archMatch ? archMatch[1].trim() : 'none';
    console.log(`- ${gslug} — ${title} (architectures: ${arch})`);
  }
}
console.log('');
NODE_EOF

    if [ "${NO_LIVE}" != "1" ] && [ -n "${SCL_CF_DOMAIN:-}" ]; then
      echo "--- [LIVE] DISPATCH ORDERBOOK & RECENT PROGRESS (${SLUG}) ---"
      "${SCRIPT_DIR}/dispatch.sh" list "${SLUG}" --limit 10 2>/dev/null || echo "(dispatch orderbook unavailable)"
      echo ""
      "${SCRIPT_DIR}/dispatch.sh" feed "${SLUG}" --limit 5 2>/dev/null || echo "(dispatch progress feed unavailable)"
      echo ""
      echo "--- [LIVE] CC CREW STATUS (${SLUG}) ---"
      if ! CREW_STATUS_OUT="$("${SCRIPT_DIR}/wait-for-claude.sh" "${SLUG}" --state 2>&1)"; then
        CREW_STATUS_ERR="$(printf '%s\n' "${CREW_STATUS_OUT}" | grep -v '^$' | head -n 1)"
        if [ -n "${CREW_STATUS_ERR}" ]; then
          echo "(crew status unavailable: ${CREW_STATUS_ERR})"
        else
          echo "(crew status unavailable)"
        fi
      else
        printf '%s\n' "${CREW_STATUS_OUT}"
      fi
      echo ""
    fi
    ;;

  save)
    MSG=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --project) PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        *)
          if [ -z "${MSG}" ]; then
            MSG="$1"; shift
          else
            echo "ERROR: Unexpected argument: $1" >&2; exit 2
          fi
          ;;
      esac
    done
    if [ -z "${MSG}" ]; then
      echo 'Usage: super-docs.sh [--project <project>] save <slug> "<commit-summary>"' >&2
      exit 2
    fi
    ensure_clone
    ACTIVE_REL="$(resolve_active_rel)"
    if [ ! -d "${WORK_DIR}/${ACTIVE_REL}" ]; then
      echo "ERROR: Crew directory '${WORK_DIR}/${ACTIVE_REL}' does not exist." >&2
      exit 1
    fi
    scan_docs_secrets "${ACTIVE_REL}"
    git -C "${WORK_DIR}" add -A -- "${ACTIVE_REL}"
    if git -C "${WORK_DIR}" diff --cached --quiet -- "${ACTIVE_REL}"; then
      echo "[super-docs] No changes in ${ACTIVE_REL} to commit."
      exit 0
    fi
    git -C "${WORK_DIR}" commit -m "super(${SLUG}): ${MSG}" -- "${ACTIVE_REL}" >/dev/null
    push_with_retry "${ACTIVE_REL}"
    echo "[super-docs] Committed and pushed ${ACTIVE_REL} ('super(${SLUG}): ${MSG}')."
    ;;

  scaffold)
    NO_PUSH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --no-push) NO_PUSH=1; shift ;;
        --project) PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done
    sync_repo 0
    DETECTED_PROJ="$(detect_project_for_crew)"
    ACTIVE_REL="$(resolve_active_rel)"
    TARGET_DIR="${WORK_DIR}/${ACTIVE_REL}"
    mkdir -p "${TARGET_DIR}/notes"
    [ -f "${TARGET_DIR}/notes/.gitkeep" ] || touch "${TARGET_DIR}/notes/.gitkeep"

    TPL_DIR="$(resolve_template_dir)"
    FALLBACK_TPL="${REPO_ROOT}/templates/cc-dispatch-super-docs-skeleton/shared/templates"

    if [ -n "${DETECTED_PROJ}" ]; then
      scaffold_project_files "${DETECTED_PROJ}"
      CREW_TEMPLATES=(charter.md BRIEF.md PLAYBOOK_local.md HANDOFF.md DECISIONS.md)
    else
      CREW_TEMPLATES=(northstar.md manifesto.md charter.md BRIEF.md PLAYBOOK_local.md HANDOFF.md DECISIONS.md)
    fi

    for fname in "${CREW_TEMPLATES[@]}"; do
      if [ ! -f "${TARGET_DIR}/${fname}" ]; then
        if [ -f "${TPL_DIR}/${fname}" ]; then
          sed "s/<slug>/${SLUG}/g" "${TPL_DIR}/${fname}" > "${TARGET_DIR}/${fname}"
        elif [ -f "${FALLBACK_TPL}/${fname}" ]; then
          sed "s/<slug>/${SLUG}/g" "${FALLBACK_TPL}/${fname}" > "${TARGET_DIR}/${fname}"
        fi
      fi
    done

    if [ -n "${DETECTED_PROJ}" ]; then
      for pfile in northstar.md manifesto.md geometry.md crews/.gitkeep; do
        if [ -f "${WORK_DIR}/projects/${DETECTED_PROJ}/${pfile}" ]; then
          git -C "${WORK_DIR}" add -- "projects/${DETECTED_PROJ}/${pfile}" >/dev/null 2>&1 || true
        fi
      done
      git -C "${WORK_DIR}" add -A -- "${ACTIVE_REL}"
      if git -C "${WORK_DIR}" diff --cached --quiet; then
        echo "[super-docs] Crew folder '${ACTIVE_REL}' is already scaffolded."
        exit 0
      fi
      git -C "${WORK_DIR}" commit -m "super(${SLUG}): scaffold crew docs under project/${DETECTED_PROJ}" >/dev/null
    else
      git -C "${WORK_DIR}" add -A -- "${ACTIVE_REL}"
      if git -C "${WORK_DIR}" diff --cached --quiet -- "${ACTIVE_REL}"; then
        echo "[super-docs] Crew folder '${ACTIVE_REL}' is already scaffolded."
        exit 0
      fi
      git -C "${WORK_DIR}" commit -m "super(${SLUG}): scaffold crew docs from templates" -- "${ACTIVE_REL}" >/dev/null
    fi

    if [ "${NO_PUSH}" != "1" ]; then
      push_with_retry "${ACTIVE_REL}"
      echo "[super-docs] Scaffolded and pushed ${ACTIVE_REL}."
    else
      echo "[super-docs] Scaffolded ${ACTIVE_REL} locally (--no-push)."
    fi
    ;;

  import-bundle)
    BUNDLE_FILE=""
    BUNDLE_CREW=""
    NO_PUSH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --file|-f) BUNDLE_FILE="${2:?Missing value for $1}"; shift 2 ;;
        --project) PROJECT_SLUG="${2:?Missing value for --project}"; validate_slug "project slug" "${PROJECT_SLUG}"; shift 2 ;;
        --crew) BUNDLE_CREW="${2:?Missing value for --crew}"; validate_slug "crew slug" "${BUNDLE_CREW}"; shift 2 ;;
        --no-push) NO_PUSH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done

    TMP_BUNDLE="$(mktemp)"
    trap 'rm -f "${TMP_BUNDLE}"' EXIT
    if [ -n "${BUNDLE_FILE}" ]; then
      cp "${BUNDLE_FILE}" "${TMP_BUNDLE}"
    else
      cat > "${TMP_BUNDLE}"
    fi

    ensure_clone
    BRANCH="$(resolve_branch)"
    git -C "${WORK_DIR}" fetch origin "${BRANCH}" >/dev/null 2>&1 || true
    if git -C "${WORK_DIR}" rev-parse --verify "origin/${BRANCH}" >/dev/null 2>&1; then
      git -C "${WORK_DIR}" reset --hard "origin/${BRANCH}" >/dev/null 2>&1 || true
    fi

    IFS= read -r -d '' PARSE_SCRIPT << 'NODE_EOF' || true
const fs = require('node:fs');
const path = require('node:path');

const [bundlePath, workDir, fallbackProject, fallbackCrew] = process.argv.slice(1);
const raw = fs.readFileSync(bundlePath, 'utf8').replace(/\r\n/g, '\n').trim();
const fence = raw.match(/^(`{3,4}|~{3,4})(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n\1$/);
const body = fence ? fence[2].trim() : raw;
if (!body) {
  console.error('ERROR: Bundle input is empty.');
  process.exit(1);
}

const secretPatterns = [
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/],
  ['GitHub fine-grained PAT', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
  ['OpenRouter API key', /\bsk-or-v1-[A-Za-z0-9]{20,}\b/],
  ['OpenAI API key', /\bsk-proj-[A-Za-z0-9_-]{20,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{20,}\b/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['PEM private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
];
for (const [label, re] of secretPatterns) {
  if (re.test(body)) {
    console.error(`ERROR: Refused — detected possible raw ${label} in bundle.`);
    process.exit(1);
  }
}

const allowedRes = [
  /^projects\/([a-z0-9][a-z0-9-]{0,62})\/(northstar|manifesto|geometry)\.md$/,
  /^projects\/([a-z0-9][a-z0-9-]{0,62})\/crews\/([a-z0-9][a-z0-9-]{0,62})\/(charter|BRIEF|PLAYBOOK_local|HANDOFF|DECISIONS)\.md$/,
  /^projects\/([a-z0-9][a-z0-9-]{0,62})\/crews\/([a-z0-9][a-z0-9-]{0,62})\/notes\/([a-z0-9][a-z0-9._-]{0,62}\.md)$/,
  /^crews\/([a-z0-9][a-z0-9-]{0,62})\/(northstar|manifesto|charter|BRIEF|PLAYBOOK_local|HANDOFF|DECISIONS)\.md$/,
  /^crews\/([a-z0-9][a-z0-9-]{0,62})\/notes\/([a-z0-9][a-z0-9._-]{0,62}\.md)$/,
  /^guidebooks\/([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/,
];

const lines = body.split('\n');
let hdrProject = '';
let hdrCrew = '';
const hdrLine = lines.find((l) => l.trim().startsWith('<!--') && l.includes('super-docs-bundle'));
if (hdrLine) {
  const pm = hdrLine.match(/\bproject=([a-z0-9][a-z0-9-]{0,62})\b/i);
  const cm = hdrLine.match(/\bcrew=([a-z0-9][a-z0-9-]{0,62})\b/i);
  if (pm) hdrProject = pm[1].toLowerCase();
  if (cm) hdrCrew = cm[1].toLowerCase();
}

const files = [];
const seen = new Set();
let curPath = null;
let buf = [];
const flush = () => {
  if (!curPath) return;
  const content = buf.join('\n').replace(/^\n+/, '').replace(/\s+$/, '') + '\n';
  if (!content.trim()) {
    console.error(`ERROR: Empty file in bundle: ${curPath}`);
    process.exit(1);
  }
  files.push({ path: curPath, content });
  curPath = null;
  buf = [];
};

for (const line of lines) {
  const m = line.match(/^===\s*FILE:\s*(.+?)\s*===\s*$/);
  if (m) {
    flush();
    const rel = m[1].trim().replace(/^\/+/, '');
    if (!rel || rel.includes('..') || rel.includes('\\') || !allowedRes.some((r) => r.test(rel))) {
      console.error(`ERROR: Disallowed bundle file path "${rel}".`);
      process.exit(1);
    }
    if (seen.has(rel)) {
      console.error(`ERROR: Duplicate bundle file path "${rel}".`);
      process.exit(1);
    }
    seen.add(rel);
    curPath = rel;
    buf = [];
    continue;
  }
  if (curPath) buf.push(line);
}
flush();

if (!files.length) {
  console.error('ERROR: No "=== FILE: <path> ===" sections found in bundle.');
  process.exit(1);
}

const sparseDirs = new Set(['shared', 'guidebooks']);
const projects = new Set();
const crews = new Set();
for (const f of files) {
  const parts = f.path.split('/');
  if (parts[0] === 'projects') {
    projects.add(parts[1]);
    sparseDirs.add(`projects/${parts[1]}`);
    if (parts[2] === 'crews') crews.add(parts[3]);
  } else if (parts[0] === 'crews') {
    crews.add(parts[1]);
    sparseDirs.add(`crews/${parts[1]}`);
  } else if (parts[0] === 'guidebooks') {
    sparseDirs.add('guidebooks');
  }
}

const proj = (fallbackProject || hdrProject || [...projects][0] || '').trim();
const crew = (fallbackCrew || hdrCrew || (crews.size === 1 ? [...crews][0] : '')).trim();
if (projects.size > 1) {
  console.error(`ERROR: Bundle mixes multiple projects (${[...projects].join(', ')}).`);
  process.exit(1);
}
if (proj && projects.size === 1 && !projects.has(proj)) {
  console.error(`ERROR: Project slug mismatch ("${proj}" vs "${[...projects][0]}").`);
  process.exit(1);
}

const membraneTerms = ['northstar.md', 'manifesto.md', 'geometry.md', 'super-docs', 'PLAYBOOK_local.md', 'shared/PLAYBOOK.md', 'cc-dispatch', 'Superintendent'];
const warnings = [];
for (const f of files) {
  if (f.path.endsWith('/charter.md') || f.path.startsWith('guidebooks/')) {
    const hits = membraneTerms.filter((t) => f.content.toLowerCase().includes(t.toLowerCase()));
    if (hits.length) warnings.push(`${f.path} mentions Super-side terms (${hits.join(', ')})`);
  }
}

console.log(JSON.stringify({
  project: proj,
  crew,
  sparseDirs: [...sparseDirs],
  files,
  warnings,
}));
NODE_EOF

    PARSED_JSON="$(node -e "${PARSE_SCRIPT}" -- "${TMP_BUNDLE}" "${WORK_DIR}" "${PROJECT_SLUG}" "${BUNDLE_CREW}")"
    SPARSE_DIRS=()
    while IFS= read -r sd; do
      [ -n "${sd}" ] && SPARSE_DIRS+=("${sd}")
    done < <(printf '%s' "${PARSED_JSON}" | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); for (const s of d.sparseDirs) console.log(s);")

    git -C "${WORK_DIR}" sparse-checkout set --cone "${SPARSE_DIRS[@]}" >/dev/null 2>&1 || true

    IFS= read -r -d '' WRITE_SCRIPT << 'NODE_EOF' || true
const fs = require('node:fs');
const path = require('node:path');
const workDir = process.argv[1];
const data = JSON.parse(fs.readFileSync(0, 'utf8'));

function nextRevisionFilename(dirPath, baseName) {
  const extMatch = baseName.match(/(\.[^.]+)$/);
  const ext = extMatch ? extMatch[1] : '.md';
  const stem = extMatch ? baseName.slice(0, -ext.length) : baseName;
  const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedExt = ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const revRe = new RegExp(`^${escapedStem}\\.r(\\d+)${escapedExt}$`);
  let maxRev = 0;
  try {
    for (const entry of fs.readdirSync(dirPath)) {
      const m = entry.match(revRe);
      if (m) {
        const n = Number.parseInt(m[1], 10);
        if (Number.isFinite(n) && n > maxRev) maxRev = n;
      }
    }
  } catch {}
  return `${stem}.r${maxRev + 1}${ext}`;
}

const writtenPaths = [];
for (const f of data.files) {
  const full = path.join(workDir, f.path);
  const dir = path.dirname(full);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(full)) {
    const existing = fs.readFileSync(full, 'utf8');
    if (existing.replace(/\r\n/g, '\n').trimEnd() !== String(f.content || '').replace(/\r\n/g, '\n').trimEnd()) {
      const revName = nextRevisionFilename(dir, path.basename(full));
      const revFull = path.join(dir, revName);
      const revRel = path.posix.join(path.posix.dirname(f.path), revName);
      fs.writeFileSync(revFull, existing, 'utf8');
      writtenPaths.push(revRel);
      console.error(`[super-docs] Archived previous revision: ${revRel}`);
    }
  }
  fs.writeFileSync(full, f.content, 'utf8');
  writtenPaths.push(f.path);
}
for (const w of data.warnings || []) {
  console.error(`[super-docs] WARNING: ${w}`);
}
for (const p of writtenPaths) {
  console.log(p);
}
NODE_EOF

    WRITTEN_PATHS=()
    while IFS= read -r wp; do
      [ -n "${wp}" ] && WRITTEN_PATHS+=("${wp}")
    done < <(printf '%s' "${PARSED_JSON}" | node -e "${WRITE_SCRIPT}" -- "${WORK_DIR}")

    TARGET_LABEL="$(printf '%s' "${PARSED_JSON}" | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.project ? (d.crew ? 'project/' + d.project + '/' + d.crew : 'project/' + d.project) : (d.crew || 'standup'));")"

    git -C "${WORK_DIR}" add -- "${WRITTEN_PATHS[@]}"
    if git -C "${WORK_DIR}" diff --cached --quiet -- "${WRITTEN_PATHS[@]}"; then
      echo "[super-docs] Bundle files already match super-docs (${TARGET_LABEL})."
      exit 0
    fi
    git -C "${WORK_DIR}" commit -m "super(${TARGET_LABEL}): import voice stand-up bundle (${#WRITTEN_PATHS[@]} files)" -- "${WRITTEN_PATHS[@]}" >/dev/null
    if [ "${NO_PUSH}" != "1" ]; then
      push_with_retry "${WRITTEN_PATHS[0]}"
      echo "[super-docs] Imported and pushed ${#WRITTEN_PATHS[@]} file(s) for ${TARGET_LABEL}:"
    else
      echo "[super-docs] Imported ${#WRITTEN_PATHS[@]} file(s) locally (--no-push) for ${TARGET_LABEL}:"
    fi
    for wp in "${WRITTEN_PATHS[@]}"; do
      echo "  - ${wp}"
    done
    ;;

  pull-staged)
    BUNDLE_ID=""
    LIST_ONLY=0
    NO_PUSH=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --id) BUNDLE_ID="${2:?Missing value for --id}"; shift 2 ;;
        --list) LIST_ONLY=1; shift ;;
        --no-push) NO_PUSH=1; shift ;;
        *) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
      esac
    done

    DISPATCH_BASE="${SCL_DISPATCH_URL:-}"
    if [ -z "${DISPATCH_BASE}" ]; then
      if [ -z "${SCL_CF_DOMAIN:-}" ]; then
        echo "ERROR: SCL_CF_DOMAIN (or SCL_DISPATCH_URL) is required for pull-staged." >&2
        exit 1
      fi
      DISPATCH_BASE="https://cc-dispatch-works.${SCL_CF_DOMAIN}"
    fi
    DISPATCH_BASE="${DISPATCH_BASE%/}"

    AUTH_TOKEN="${SCL_ORDERBOOK_ADMIN_TOKEN:-}"
    if [ -z "${AUTH_TOKEN}" ] && [ -x "${SCRIPT_DIR}/derive-token.sh" ]; then
      AUTH_TOKEN="$("${SCRIPT_DIR}/derive-token.sh" orderbook-admin 2>/dev/null || true)"
    fi
    if [ -z "${AUTH_TOKEN}" ]; then
      echo "ERROR: Could not derive orderbook-admin Bearer token (check SCL_MCP_BASE_SECRET / GSM)." >&2
      exit 1
    fi

    CURL_HDRS=(-H "Authorization: Bearer ${AUTH_TOKEN}" -H "Accept: application/json")
    if [ -n "${SCL_CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${SCL_CF_ACCESS_CLIENT_SECRET:-}" ]; then
      CURL_HDRS+=(-H "CF-Access-Client-Id: ${SCL_CF_ACCESS_CLIENT_ID}" -H "CF-Access-Client-Secret: ${SCL_CF_ACCESS_CLIENT_SECRET}")
    fi

    if [ -n "${BUNDLE_ID}" ]; then
      RESP="$(curl -fsS "${CURL_HDRS[@]}" "${DISPATCH_BASE}/api/standup/bundles/${BUNDLE_ID}")"
      BUNDLES_JSON="$(printf '%s' "${RESP}" | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); if (!d.ok || !d.bundle) process.exit(1); console.log(JSON.stringify([d.bundle]));")"
    else
      RESP="$(curl -fsS "${CURL_HDRS[@]}" "${DISPATCH_BASE}/api/standup/bundles?status=pending&include_content=1")"
      BUNDLES_JSON="$(printf '%s' "${RESP}" | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); if (!d.ok) process.exit(1); console.log(JSON.stringify(d.bundles || []));")"
    fi

    COUNT="$(printf '%s' "${BUNDLES_JSON}" | node -e "const arr = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(arr.length);")"
    if [ "${COUNT}" = "0" ]; then
      echo "[super-docs] No pending staged stand-up bundles on CC Dispatch Works."
      exit 0
    fi

    if [ "${LIST_ONLY}" = "1" ]; then
      printf '%s' "${BUNDLES_JSON}" | node -e "
        const arr = JSON.parse(require('fs').readFileSync(0,'utf8'));
        for (const b of arr) {
          console.log(b.id + ' | ' + b.status + ' | ' + b.title + ' | ' + (b.file_paths || []).join(', '));
        }
      "
      exit 0
    fi

    TMP_PULL_DIR="$(mktemp -d)"
    trap 'rm -rf "${TMP_PULL_DIR}"' EXIT
    printf '%s' "${BUNDLES_JSON}" | node -e "
      const fs = require('fs');
      const path = require('path');
      const outDir = process.argv[1];
      const arr = JSON.parse(fs.readFileSync(0,'utf8'));
      for (const b of arr) {
        fs.writeFileSync(path.join(outDir, b.id + '.md'), b.raw_bundle || '', 'utf8');
        console.log(b.id);
      }
    " -- "${TMP_PULL_DIR}" > "${TMP_PULL_DIR}/ids.txt"

    while IFS= read -r bid; do
      [ -z "${bid}" ] && continue
      echo "[super-docs] Importing staged bundle ${bid}..."
      if [ "${NO_PUSH}" = "1" ]; then
        "${BASH_SOURCE[0]}" import-bundle --file "${TMP_PULL_DIR}/${bid}.md" --no-push
      else
        "${BASH_SOURCE[0]}" import-bundle --file "${TMP_PULL_DIR}/${bid}.md"
      fi
      curl -fsS -X POST "${CURL_HDRS[@]}" -H "Content-Type: application/json" -d '{}' "${DISPATCH_BASE}/api/standup/bundles/${bid}/imported" >/dev/null
      echo "[super-docs] Marked ${bid} as imported on CC Dispatch Works."
    done < "${TMP_PULL_DIR}/ids.txt"
    ;;

  *)
    echo "ERROR: Unknown command '${CMD}'. Expected: path, sync, hydrate, save, scaffold, project-path, project-sync, project-hydrate, project-save, project-scaffold, guidebook-path, guidebook-list, guidebook-read, guidebook-check, guidebook-save, import-bundle, pull-staged" >&2
    exit 2
    ;;
esac
