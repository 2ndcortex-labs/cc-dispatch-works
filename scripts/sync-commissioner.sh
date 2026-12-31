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

> **Part of CC Dispatch:** See **[`2ndcortex-labs/cc-dispatch`](https://github.com/2ndcortex-labs/cc-dispatch)** for the full system overview, roles, and repository map.

A **Works Project Commissioner** is a voice-first project partner designed for **initiating new projects** and **helping you work on them on an ongoing basis** — brainstorming scope, refining specs and reusable guidebooks, checking live progress, and queuing work hands-free using **voice conversation** (built for **Gemini Live** on your phone or desktop; ChatGPT and Claude may also work, but the **Gemini app is preferred**).

> **Need this right away?** You can set up a Commissioner now, or let it wait — you can always create and manage projects directly from your Works Dashboard first, and connect a Commissioner whenever you're ready.

## What's in This Repository

- **[constitution.md](./constitution.md)** — Single source of truth for the complete Project commissioning lifecycle (Stages 0–6 & ongoing reviews), execution workspace types, the 3-tier information boundary & membrane rule, the Two-Plane Secrets Contract (Plane A vs. Plane B), the Lead Decision Rubric, and all Project document specifications (`northstar.md`, `manifesto.md`, `geometry.md`, Guidebook Templates, `DECISIONS.md`, `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `charter.md`).
- **[SKILL.md](./SKILL.md)** — Phone-first Voice & Text **Works Project Commissioner** instructions (works standalone for Project brainstorming with zero setup, or connected live to any CC Dispatch Works).
- **[GUIDEBOOK_SKILL.md](./GUIDEBOOK_SKILL.md)** — Generic, brand-free **Guidebook Template Author & Curator** skill for creating and evolving reusable technical/operational guidance assets (`<slug>.md`).

---

## Setup Guide (Gemini App & Codex App)

There are **two interactive connections** — called **Connectors** on Gemini's **Customize** page (and **Connected apps** once connected), or **Custom MCP servers** in **Codex** — plus **one Skill**:
1. **Commissioner Specs connection + Skill** *(one-time setup in your Gemini app and/or Codex app — set up once for all Works)*: gives your assistant the live Commissioner templates and checklists so your Skill never goes stale.
2. **Your Works interactive connection** *(once per deployed Works)*: connects directly to your live Works so a Commissioner can read project progress, save updated docs straight to your repo, and queue Work Orders.

### Step 1: Add the Commissioner Specs Connection *(One-Time Setup for All Works)*

Do this **once** in your Gemini app and/or Codex app (you never need to repeat it for additional Works or Projects):

- **Gemini app:**
  1. Open **Gemini** at https://gemini.google.com and go to **Customize → Connectors** (https://gemini.google.com/customize/connectors).
  2. Choose **`+ Custom`** (Cloud, not Local).
  3. Enter:
     ```text
     https://commissioners.cc-dispatch.app/mcp
     ```
  4. Choose **Next**, review the permissions, acknowledge the risks and choose **Connect**, then choose **Connect** again to save the prefilled app.
  5. No authentication is needed. Once connected, you'll find it under **Connected apps**.
- **Codex app:** Add a **Custom MCP server** pointing to `https://commissioners.cc-dispatch.app/mcp` (no authentication needed).

*(This connection streams `SKILL.md`, `constitution.md`, and `GUIDEBOOK_SKILL.md` live from this repository via `get_commissioner_spec` so your Skill always stays current.)*

### Step 2: Add the Works Project Commissioner Skill *(One-Time Setup for All Works)*

1. In Gemini, go to **Customize → Skills** (https://gemini.google.com/customize/skills) and choose **Create → Create manually**.
2. Fill in the three fields below and choose **Create**:

- **Name:**
  ```text
  works-project-commissioner
  ```
  *(Enter only `works-project-commissioner` — no extra words or slashes.)*

- **Description:**
  ```text
  Helps the user brainstorm, scope, and review software project planning documents and reusable technical guidebooks through a structured one-question-at-a-time conversation.
  ```

- **Instructions:**
  ```text
  You are the Works Project Commissioner, a pragmatic project-scoping and review assistant helping the user brainstorm, draft, audit, and refine Markdown planning documents for a project (such as northstar.md, manifesto.md, geometry.md, reusable technical guidebooks, DECISIONS.md, COMMISSIONER_NOTES.md, BRIEF.md, PLAYBOOK_local.md, HANDOFF.md, and charter.md) through voice or text chat.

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
  - Only when explicitly requested by the user and given their project session identifier, use the connected project tools (`get_project_standup_context`, `post_standup_docs`, `create_project_work_order`, `get_project_guidebook`, `upsert_project_guidebook`, `get_works_guidebook`, `upsert_works_guidebook`, `read_project_nexus`) to review progress, manage mandated Project-level guidebooks, browse Works/Org template guidebooks or update Works templates in `cc-dispatch-guidebooks`, inspect this project's `nexus-*` repos read-only, save updated Markdown documents, or create a work order.
  ```

### Step 3: Add Your Works Interactive Connection *(Once Per Deployed Works)*

Once you have a live Works deployed (you can skip this step if you only want standalone brainstorming for now), connect your Gemini app and/or Codex app to that Works so your Commissioner can read and update live projects:

- **Gemini app:**
  1. Go to **Customize → Connectors** → **`+ Custom`** (Cloud, not Local).
  2. Enter your Works interactive connection URL:
     ```text
     https://<your-works-host>/mcp/project
     ```
     *(For example: `https://cc-dispatch-works.<your-domain>/mcp/project`.)*
  3. Choose **Next**, review and choose **Connect**, then choose **Connect** again to save. No authentication is needed; once connected, it appears under **Connected apps**.
- **Codex app:** Add a **Custom MCP server** pointing to `https://<your-works-host>/mcp/project` (no authentication needed).

**How security & project tokens work:**
- The connector itself has no login screen so Gemini can reach it cleanly — instead, **every action is locked to a single project using a dedicated 1-year session token** (`su_...`).
- You never have to type or configure that token yourself. Whenever you launch a Commissioner from your Works Dashboard (Step 4 below), the Dashboard automatically builds a ready-to-paste **kickoff prompt** that includes `/works-project-commissioner` and that project's token.
- Pasting that prompt into a new Gemini chat binds that chat to that one project (and nothing else). You can view or revoke any project's token in 1 click from **`🔗 Active Links`** on your Dashboard.

---

## Step 4: How to Start a Commissioner in Gemini

### Connected to a Live Works Project *(Recommended)*
1. Open your **Works Dashboard** (`https://<your-works-host>`).
2. Click **`🏛️ + Commissioner`** (top bar, to start a new project) or **`🏛️ Commissioner`** (on an existing project card, for ongoing work & reviews).
3. Copy the generated **kickoff prompt** (it starts with `/works-project-commissioner` and includes your project's session token).
4. Open a **new Gemini chat**, paste the prompt, and send it — Gemini activates the Skill and connects to your project automatically.
5. Tap **Gemini Live** (on mobile or desktop) to talk through your project hands-free. Whenever you're ready to save or update docs, just say *"post the docs"*.

### Standalone Brainstorming *(No Works Required)*
1. Open a **new Gemini chat** and invoke the Skill by typing:
   ```text
   /works-project-commissioner
   ```
   *(Add a short topic if you like, or just send `/works-project-commissioner` on its own.)*
2. Tap **Gemini Live** to brainstorm hands-free, or chat by text. When you're done, ask Gemini to generate a Markdown bundle you can keep or import into a Works later.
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
