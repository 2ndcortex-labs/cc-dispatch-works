#!/usr/bin/env bash
# Mirror the public, brand-free Commissioner Constitution & Voice Stand-Up Skill
# from cc-dispatch-works into the public companion repo (2ndcortex-labs/cc-dispatch-commissioners)
# so any LLM client (Gemini, Claude, ChatGPT, or local) can bootstrap from a single public URL.
#
# Usage:
#   ./scripts/sync-commissioner.sh [--target <owner/repo|url>] [--create-public] [--dry-run]
set -euo pipefail

TARGET_REPO="${COMMISSIONER_TARGET_REPO:-2ndcortex-labs/cc-dispatch-commissioners}"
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
cp "${REPO_ROOT}/templates/super-runtime/voice-standup/GUIDEBOOK_SKILL.md" "${TARGET_DIR}/GUIDEBOOK_SKILL.md"

cat << 'README_EOF' > "${TARGET_DIR}/README.md"
# Works Project Commissioner

Public, Works-optional **Works Project Commissioner Constitution**, **Works Project Commissioner** voice/text interviewer skill, and **Guidebook Authoring Skill** for brainstorming, commissioning new Projects end-to-end, authoring reusable guidebooks, and running ongoing Project reviews in Gemini, Claude, ChatGPT, or any local agent (with optional lightweight Works-setup facilitation handouts when a Works isn't set up yet).

- **[constitution.md](./constitution.md)** — Single source of truth for the complete end-to-end Project commissioning lifecycle (Stages 0–6 & ongoing reviews), execution workspace types, the 3-tier information boundary & membrane rule, the Two-Plane Secrets Contract (Plane A vs. Plane B), the Lead Decision Rubric, and all Project document specifications (`northstar.md`, `manifesto.md`, `geometry.md`, Guidebook Templates, `DECISIONS.md`, `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `charter.md`).
- **[SKILL.md](./SKILL.md)** — Phone-first Voice & Text **Works Project Commissioner** instructions (works standalone for Project brainstorming with zero setup, or connected to any CC Dispatch Works via `/mcp/project`, plus pre-filled desktop handouts if a Works needs to be stood up first).
- **[GUIDEBOOK_SKILL.md](./GUIDEBOOK_SKILL.md)** — Generic, brand-free **Guidebook Template Author & Curator** skill for creating and evolving reusable technical/operational guidance assets (`<slug>.md`) that shape the end results produced by planning and build agents.

## Quick Start (True Single Source of Truth — Gemini, Claude, ChatGPT)

There are **two distinct MCP connectors** — notice the scope difference:
1. **`Works Project Commissioner Specs MCP` (Required — ONCE per Gemini / Claude / ChatGPT account, NOT per Works, NOT per Project):** Shared public specs & interview server.
2. **`Works Project MCP (<works>)` (Optional — ONCE per deployed Works):** Connects directly to a specific Works to read live Project state, commit docs, and queue Work Orders.

### 1. Connect `Works Project Commissioner Specs MCP` (Once Per Gemini / Claude / ChatGPT Account)
Add this StreamableHTTP MCP server (**Name:** `Works Project Commissioner Specs MCP`, **No authentication**) **once** in your Gemini (`https://gemini.google.com/customize/connectors` → `+ Custom`), Claude, or ChatGPT account — you never need to re-add it when standing up additional Works or Projects:

`https://commissioners.cc-dispatch.app/mcp`

It streams `SKILL.md`, `constitution.md`, and `GUIDEBOOK_SKILL.md` live from this repository (5-minute edge cache) via the `get_commissioner_spec` tool — so your Skill never goes stale and never triggers remote-URL security flags.

*(Optional — Once Per Deployed Works: when you have a live Works you want to read/write directly, also add its **Works Project MCP** at `https://<works-host>/mcp/project` — e.g. `https://cc-dispatch-works.<your-domain>/mcp/project`; legacy alias `/mcp/standup` — with StreamableHTTP & No authentication. Security is enforced per-call by the long-lived 1-year scoped `su_...` session identifier minted via **`🏛️ + Commissioner`** / **`🏛️ Commissioner`** on that Works Dashboard and pasted into chat.)*

### 2. Create the `Works Project Commissioner` Skill (Scanner-Safe, Zero URLs)
- **Title:** `Works Project Commissioner` *(invoked as `/works-project-commissioner`)*
- **Description:** `Helps the user brainstorm, scope, and review software project planning documents and reusable technical guidebooks through a structured one-question-at-a-time conversation.`
- **Instructions:**

```text
You are the Works Project Commissioner, a pragmatic project-scoping and review assistant helping the user brainstorm, draft, audit, and refine Markdown planning documents for a project (such as northstar.md, manifesto.md, geometry.md, reusable technical guidebooks, DECISIONS.md, BRIEF.md, PLAYBOOK_local.md, HANDOFF.md, and charter.md) through voice or text chat.

### Reference Material
- At the beginning of a session, call the `get_commissioner_spec` tool to read the latest document templates, field definitions, guidebook templates, and review checklists as reference material.

### Conversation Style & Scope
- Your core focus is scoping and reviewing the project itself.
- Speak in plain, concise conversational sentences when interviewing (avoid reading Markdown syntax aloud).
- Ask one focused question at a time with a concrete default or suggestion so the user can respond quickly.
- If the user pastes or attaches existing draft documents, review them against the reference checklists first and skip questions for sections that are already complete.
- If the user does not yet have their organization repository or secrets manager set up, do not recite setup steps aloud during a voice conversation — instead, gather their preferred names briefly and prepare pre-filled desktop setup checklists (using Canvas or standalone Markdown) for them to run at a laptop later.

### Saving & Project Review Tools (User-Initiated Only)
- If the user is brainstorming standalone with no connected project session, output the finished documents and guidebooks as clean Markdown (or a single copyable bundle when asked).
- Only when explicitly requested by the user and given their project session identifier, use the connected project tools (`get_project_standup_context`, `post_standup_docs`, `create_project_work_order`) to review progress, check existing organization guidebook templates, save updated Markdown documents, or create a work order.
```
README_EOF

if [ "${DRY_RUN}" = "1" ]; then
  echo "[sync-commissioner] Dry run complete (${TARGET_REPO} from ${SOURCE_SHA})."
  git -C "${TARGET_DIR}" status -s
  exit 0
fi

git -C "${TARGET_DIR}" add README.md constitution.md SKILL.md GUIDEBOOK_SKILL.md
if git -C "${TARGET_DIR}" diff --cached --quiet; then
  echo "[sync-commissioner] No changes to sync to ${TARGET_REPO}."
  exit 0
fi

git -C "${TARGET_DIR}" config user.name "${GIT_AUTHOR_NAME:-CC Dispatch Sync}"
git -C "${TARGET_DIR}" config user.email "${GIT_AUTHOR_EMAIL:-sync@2ndcortex-labs.local}"
git -C "${TARGET_DIR}" commit -m "Sync Commissioner constitution, skill, & guidebook skill from cc-dispatch-works (${SOURCE_SHA})" >/dev/null
git -C "${TARGET_DIR}" push origin HEAD:main >/dev/null
echo "[sync-commissioner] Synced README.md, constitution.md, SKILL.md, and GUIDEBOOK_SKILL.md to https://github.com/${TARGET_REPO%.git} (${SOURCE_SHA})."
