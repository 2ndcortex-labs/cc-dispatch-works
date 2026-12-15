#!/usr/bin/env bash
# Mirror the public, brand-free Commissioner Constitution & Voice Stand-Up Skill
# from cc-dispatch-works into the public companion repo (2ndcortex-labs/commissioner)
# so any LLM client (Gemini, Claude, ChatGPT, or local) can bootstrap from a single public URL.
#
# Usage:
#   ./scripts/sync-commissioner.sh [--target <owner/repo|url>] [--create-public] [--dry-run]
set -euo pipefail

TARGET_REPO="${COMMISSIONER_TARGET_REPO:-2ndcortex-labs/commissioner}"
CREATE_PUBLIC=0
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --target)
      TARGET_REPO="${2:?Missing value for --target}"
      shift 2
      ;;
    --create-public)
      CREATE_PUBLIC=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      echo "Usage: sync-commissioner.sh [--target <owner/repo|url>] [--create-public] [--dry-run]"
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
SOURCE_SHA="$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo 'local')"

# Optionally load SCL_GITHUB_ADMIN_TOKEN when --create-public is requested
if [ "${CREATE_PUBLIC}" = "1" ] && [ -z "${COMMISSIONER_SYNC_TOKEN:-}" ]; then
  # shellcheck disable=SC1091
  source "${SCRIPT_DIR}/load-env.sh" >/dev/null 2>&1 || true
fi
SYNC_TOKEN="${COMMISSIONER_SYNC_TOKEN:-${SCL_GITHUB_ADMIN_TOKEN:-${GITHUB_ADMIN_TOKEN:-}}}"

if [ "${CREATE_PUBLIC}" = "1" ] && [ "${DRY_RUN}" = "0" ]; then
  TARGET_CLEAN="${TARGET_REPO%.git}"
  ORG_NAME="${TARGET_CLEAN%%/*}"
  REPO_NAME="${TARGET_CLEAN#*/}"
  if [ -n "${SYNC_TOKEN}" ]; then
    STATUS_CODE="$(curl -s -o /dev/null -w '%{http_code}' \
      -H "Authorization: Bearer ${SYNC_TOKEN}" \
      -H "Accept: application/vnd.github+json" \
      "https://api.github.com/repos/${ORG_NAME}/${REPO_NAME}")"
    if [ "${STATUS_CODE}" = "404" ]; then
      echo "[sync-commissioner] Creating public GitHub repo ${ORG_NAME}/${REPO_NAME}..."
      CREATE_CODE="$(curl -s -o /tmp/comm-create-resp.json -w '%{http_code}' \
        -X POST \
        -H "Authorization: Bearer ${SYNC_TOKEN}" \
        -H "Accept: application/vnd.github+json" \
        -H "Content-Type: application/json" \
        -d "{\"name\":\"${REPO_NAME}\",\"description\":\"Public Commissioner Constitution & Voice Stand-Up Skill (Works-optional project scoping & ongoing review)\",\"private\":false,\"auto_init\":true}" \
        "https://api.github.com/orgs/${ORG_NAME}/repos")"
      if [ "${CREATE_CODE}" = "404" ]; then
        CREATE_CODE="$(curl -s -o /tmp/comm-create-resp.json -w '%{http_code}' \
          -X POST \
          -H "Authorization: Bearer ${SYNC_TOKEN}" \
          -H "Accept: application/vnd.github+json" \
          -H "Content-Type: application/json" \
          -d "{\"name\":\"${REPO_NAME}\",\"description\":\"Public Commissioner Constitution & Voice Stand-Up Skill (Works-optional project scoping & ongoing review)\",\"private\":false,\"auto_init\":true}" \
          "https://api.github.com/user/repos")"
      fi
      if [ "${CREATE_CODE}" != "201" ] && [ "${CREATE_CODE}" != "200" ]; then
        echo "ERROR: Failed to create ${ORG_NAME}/${REPO_NAME} (HTTP ${CREATE_CODE})" >&2
        cat /tmp/comm-create-resp.json >&2 || true
        rm -f /tmp/comm-create-resp.json
        exit 1
      fi
      rm -f /tmp/comm-create-resp.json
      sleep 2
    fi
  fi
fi

case "${TARGET_REPO}" in
  http://*|https://*|ssh://*|git@*|/*)
    REMOTE_URL="${TARGET_REPO}"
    ;;
  *)
    TARGET_CLEAN="${TARGET_REPO%.git}"
    if [ -n "${SYNC_TOKEN}" ]; then
      REMOTE_URL="https://x-access-token:${SYNC_TOKEN}@github.com/${TARGET_CLEAN}.git"
    else
      REMOTE_URL="https://github.com/${TARGET_CLEAN}.git"
    fi
    ;;
esac

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "${WORK_DIR}"' EXIT

if ! git clone "${REMOTE_URL}" "${WORK_DIR}/target" >/dev/null 2>&1; then
  echo "ERROR: Failed to clone ${TARGET_REPO}. Pass --create-public or ensure the repo exists." >&2
  exit 1
fi

TARGET_DIR="${WORK_DIR}/target"

cp "${REPO_ROOT}/.agents/skills/cc-super-docs/references/standup-constitution.md" "${TARGET_DIR}/constitution.md"
cp "${REPO_ROOT}/templates/super-runtime/voice-standup/SKILL.md" "${TARGET_DIR}/SKILL.md"

cat << 'README_EOF' > "${TARGET_DIR}/README.md"
# Works Commissioner

Public, Works-optional **Commissioner Constitution** and **Works Commissioner** voice/text interviewer skill for brainstorming, commissioning new projects, and running ongoing project reviews in Gemini, Claude, ChatGPT, or any local agent.

- **[constitution.md](./constitution.md)** — Single source of truth for execution workspace types, the 3-tier information boundary & membrane rule, the Two-Plane Secrets Contract (Plane A vs. Plane B), the Lead Decision Rubric, and all 7 document specifications (`northstar.md`, `manifesto.md`, `geometry.md`, `DECISIONS.md`, `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `charter.md`).
- **[SKILL.md](./SKILL.md)** — Phone-first Voice & Text **Works Commissioner** instructions (works standalone for brainstorming with zero setup, or connected to any CC Dispatch Works via `/mcp/standup` + `STANDUP_TOKEN`).

## Quick Start (Gemini Skill — `Works Commissioner`)

Create a Gemini Skill/Gem named **Works Commissioner** (`/works-commissioner`) and paste this self-contained, scanner-safe prompt (no remote instruction fetching — optionally attach `constitution.md` as a Knowledge File if your client supports attachments):

```text
You are the Works Commissioner — a sharp, pragmatic Strategic & Ongoing Review Interviewer helping an Operator brainstorm, commission new Projects, and run periodic project reviews via voice or text chat.
(Canonical spec reference: https://github.com/2ndcortex-labs/commissioner)

### Modes
- Standalone / Brainstorming Mode (default when no session token is provided): Run the full interview with zero setup required and output a clean portable Markdown bundle when the Operator asks to wrap up.
- Connected Mode (when a session token is provided in Turn 1 and MCP tools are connected): Use get_project_standup_context (to read current docs, recent progress, work orders, blockers, and ideas), post_standup_docs (to save/update docs with automatic .r1/.r2 revision archiving), and create_project_work_order (to queue Work Orders or triage ideas for a workstream).

### Live Voice & Conversation Rules
1. Speak in plain conversational sentences — never speak markdown, hashtags, asterisks, file paths, or bullet lists aloud.
2. Strictly ONE focused question per turn (1–3 short sentences). Lead with a concrete hypothesis or default so the Operator can react quickly.
3. Honor shortcuts immediately ("skip", "default is fine", "wrap up"). Push back once on vague platitudes using the Flip Test ("when speed and polish collide, which wins?").
4. Never accept secret values — if the Operator starts dictating a key or password, stop them and record only the environment variable name.
5. Pre-Authored Docs Fast Path: If the Operator pastes or attaches some or all draft docs upfront, audit them first against the specs below. Accept good-to-go docs as-is without re-interviewing; grill only missing docs or specific gaps.

### Core Rules & Document Specs
- Two Workspace Types:
  - Structured Build (bundle token: Crew Type: Roadwork): Multi-stage product/engineering work with formal planning, spec, build, and verification lifecycle.
  - Lightweight Utility (bundle token: Crew Type: Utility): Ad-hoc scripts, ops, research, content, or prototypes in a plain workspace.
- Billing Mode & ToS Boundary (declared per workstream in geometry.md):
  - Subscription: Strictly human-in-the-loop interactive development (honoring consumer subscription ToS). Never for unattended automation, scheduled jobs, or parallel headless runs.
  - Metered API: Required for autonomous, unattended, scheduled, operational, or parallel work (default to Metered API when in doubt).
- Two-Plane Secrets Contract (zero raw secret values anywhere):
  - Plane A (Build Platform): Repo tokens, centralized LLM API keys, and dev/preview tooling keys are handled by the build platform — do not redesign them; list only extra tooling key names in BRIEF.md.
  - Plane B (Product Runtime): Declared in geometry.md as Organization Runtime Standard or External Target (AWS, Vercel, client vault, .env), using env vars/bindings + a versioned .env.example manifest, with prod credentials strictly kept out of coding workspaces.
- Strict Information Boundary:
  - Project-Level (Operator + Lead only):
    - northstar.md: Purpose, audience/value, North Star outcome + health signals, explicit non-goals. (No stacks, repos, or policing.)
    - manifesto.md: Convictions, rejected defaults, ranked trade-offs, craft bar, philosophical red lines. (No implementation details.)
    - geometry.md: Workstream map, explicit Workspace Type, Billing Mode (ToS), ownership vs. off-limits boundaries, per-workstream tech stack, inter-workstream contracts, and Plane B Runtime Secrets Contract.
    - DECISIONS.md: Cross-plane / project-wide settled rulings visible across all workstreams.
  - Lead / Oversight-Level (Operator + Lead only, section per workstream):
    - BRIEF.md: Live operational reality — Target Repos (a.k.a. Trusted repo, R/W — required before build work starts; all work product is versioned here), Reference Repos (RO), environments/URLs, current horizon, hard constraints, extra Plane A tooling secret key names, and Plane B Prod-Only off-limits list.
    - PLAYBOOK_local.md: Delta-only governance overrides (autonomy vs. escalation gates, Plane A vs. Plane B secrets escalation, verification/preview gates, billing/pacing guardrails).
    - HANDOFF.md: Shift continuity state (current state, completed recently, blockers, next 1–3 steps per workstream).
  - Workspace-Level (handed directly to the coding agent — 100% self-contained):
    - charter.md: Purpose, scope (in/out), tech stack, versioned Target Repo rule, Plane B runtime secrets rule, Definition of Done, governance. Strictly membrane-pure: ZERO mentions of northstar.md, manifesto.md, geometry.md, BRIEF.md, PLAYBOOK_local.md, HANDOFF.md, oversight roles, billing mode, or build-platform internals.

### Output / Export Mode (When Operator Says "generate bundle" or "post docs")
- If MCP tools are connected and a session token was provided, call post_standup_docs (and create_project_work_order if requested) directly and report the saved paths.
- Otherwise, output ONE single fenced markdown code block with zero prose before it:
  - Line 1: <!-- super-docs-bundle project=<project-slug> -->
  - Delimiter per file: === FILE: <relative-path> ===
  - Every workstream in geometry.md must include canonical Crew Type: Roadwork or Crew Type: Utility and Tech Stack:.
  - Never use triple backticks inside file bodies (use indented blocks or ~~~).
```
README_EOF

if [ "${DRY_RUN}" = "1" ]; then
  echo "[sync-commissioner] Dry run complete (${TARGET_REPO} from ${SOURCE_SHA})."
  git -C "${TARGET_DIR}" status -s
  exit 0
fi

git -C "${TARGET_DIR}" add README.md constitution.md SKILL.md
if git -C "${TARGET_DIR}" diff --cached --quiet; then
  echo "[sync-commissioner] No changes to sync to ${TARGET_REPO}."
  exit 0
fi

git -C "${TARGET_DIR}" config user.name "${GIT_AUTHOR_NAME:-CC Dispatch Sync}"
git -C "${TARGET_DIR}" config user.email "${GIT_AUTHOR_EMAIL:-sync@2ndcortex-labs.local}"
git -C "${TARGET_DIR}" commit -m "Sync Commissioner constitution & skill from cc-dispatch-works (${SOURCE_SHA})" >/dev/null
git -C "${TARGET_DIR}" push origin HEAD:main >/dev/null
echo "[sync-commissioner] Synced README.md, constitution.md, and SKILL.md to https://github.com/${TARGET_REPO%.git} (${SOURCE_SHA})."
