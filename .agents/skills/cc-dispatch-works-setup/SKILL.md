---
name: cc-dispatch-works-setup
description: >-
  Guides a user step-by-step through onboarding a new organization (or rotating an existing
  organization's secrets) onto its own isolated Google Cloud Secret Manager and gcloud config
  for cc-dispatch-works. Use when the user asks to set up a new organization,
  onboard an org, configure Secret Manager for an org, or invokes /cc-dispatch-works-setup.
---

# Skill: Works Setup & Secret Manager Onboarding (`cc-dispatch-works-setup`)

Use this skill in a new or existing session to set the stage for onboarding a Works onto its own isolated Google Cloud Secret Manager, direct the user to run our secret-safe interactive terminal setup script (`works-setup-gsm.sh`) outside chat, and verify readiness once they return.

---

## Hard Security Rule
- **NEVER ask the user to paste secret values into chat** (`SCL_RAILWAY_API_TOKEN`, `SCL_CF_API_TOKEN`, `SCL_CLAUDE_CODE_OAUTH_TOKEN`, `SCL_CF_ACCESS_CLIENT_SECRET`, `SCL_MCP_BASE_SECRET`, `SCL_SUPER_DOCS_RW_TOKEN`, `SCL_SUPER_DOCS_RO_TOKEN`).
- **NEVER run `scripts/works-setup-gsm.sh` inside the agent terminal** — it requires an interactive local terminal (`-t 0`) so secret values stay hidden (`stty -echo`) and never enter chat transcripts.

---

## Step 1: Pre-Flight Context Check (Run Immediately)

Locate the repository root (`REPO_ROOT`) and check local tool readiness and any already-configured organizations:

```bash
export PATH="/workspace/.onboarding/bin:${HOME}/.local/node/bin:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"
if [ -x "./scripts/works-setup-gsm.sh" ]; then
  REPO_ROOT="$(pwd)"
elif [ -x "./cc-dispatch-works/scripts/works-setup-gsm.sh" ]; then
  REPO_ROOT="$(pwd)/cc-dispatch-works"
elif [ -x "./labs-cc-dispatch/scripts/works-setup-gsm.sh" ]; then
  REPO_ROOT="$(pwd)/labs-cc-dispatch"
else
  REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
fi
echo "REPO_ROOT=${REPO_ROOT}"
for bin in gcloud node railway jq; do
  printf "%-10s " "${bin}:"
  command -v "${bin}" 2>/dev/null || echo "MISSING"
done
echo "--- Existing org profiles ---"
"${REPO_ROOT}/scripts/org-profile.sh" list || true
```

- If `gcloud`, `node` (`>=22`), `railway`, or `jq` is `MISSING`, report which tool is missing and offer to install it before proceeding.
- Note any already-configured Works names so the user avoids accidental overwrites (or knows they can re-run the setup script on an existing Works name to rotate secrets).

---

## Step 2: Set the Stage & Direct the User to the Local Setup Script

Present the following clearly to the user (substituting the real `<REPO_ROOT>` path from Step 1, and `<org-name>` if the user already gave one):

1. **Context, Mental Model & Security Boundary (Plain Language — No Jargon):**
   Tell the user clearly and simply how the pieces fit together (so the word "project" is never confusing):
   - **How the system is organized (one org, two kinds of chat threads):**
     - **Organization Works:** The one-time foundation we are setting up right now for this organization (its isolated Google Cloud Secret Manager vault, Google login, Railway account, Cloudflare domain, and Claude subscription).
     - **Works Admin Session *(what you're doing now)*:** The session that manages the **Organization Works**—onboarding the org, setting up or rotating secrets, checking environment health, provisioning Crews, and managing Dispatch.
     - **Superintendent (Super) Sessions *(separate sessions)*:** Once the Works is set up, you open a **separate Super session** for each Project and its isolated Claude Code Crews on Railway (`<crew-slug>`).
     - **Google Cloud Vault (GCP Project):** Google Cloud calls its billing/Secret Manager container a "Project." You only need **one** GCP Project for this entire organization's Works—it serves both Works Admin and all of this org's Super sessions (not one per app).
   - **Complete isolation:** No secrets, workspaces, containers, or project data are ever shared between organizations—and every Managed Worker runs in its own isolated container with its own private disk.
   - **Secret safety:** To keep your keys out of chat history and off your hard drive, you'll enter them directly in your local Terminal with hidden input; the script sends them straight to this organization's Google Secret Manager.
   *(Do not dump internal implementation jargon like `corhub`, `namespaced sessions/MCP entries`, or `CLOUDSDK_ACTIVE_CONFIG_NAME` in this intro.)*

2. **Explain Every Setting Needed & Offer Interactive Help:**
   Present a clean, plain-English table so a first-time user understands *what* each value does before running the setup script:

   - **Prerequisite — Google Cloud Vault:**
     - **Google account + GCP Project ID** *(billing enabled)* — Holds this Works' Secret Manager vault (one per Works).
     - Always explicitly include this callout: *"Don't have a Google Cloud vault (GCP Project with billing) set up yet? Start a separate session (or ask right here) to run **`cc-dispatch-gcp-setup`** (`.agents/skills/cc-dispatch-gcp-setup/SKILL.md`) for a step-by-step walkthrough before running the terminal command below."*
     - If the user asks for help setting up their Google account or GCP project right here, immediately read and follow **`.agents/skills/cc-dispatch-gcp-setup/SKILL.md`**, then return to this skill.

   - **Helper Skill — Cloudflare Setup (`cloudflare-private-tunnels-env`):**
     - Always explicitly include this callout: *"Need to set up, audit, or retrieve the 6 Cloudflare values (`SCL_CF_*`)? Run the **`cloudflare-private-tunnels-env`** skill (in this session or a separate one)—it uses the Cloudflare MCP plugin to inspect your account, create/attach your Zero Trust Service Token automatically, and guide you through `SCL_CF_API_TOKEN`."*
     - If the user asks for help with the Cloudflare values right here, activate the **`cloudflare-private-tunnels-env`** skill if it is available in your skills list; otherwise fall back to `.agents/skills/cc-dispatch-works-setup/references/credential-guide.md`.

   - **Shared Operator Settings** *(used by anyone operating Crews in this Works)*:
     | Setting | Description |
     | :--- | :--- |
     | `SCL_CF_DOMAIN` | Bare Cloudflare domain (e.g. `mytunnels.fyi`) under which private Crew/tunnel subdomains are routed (`<crew>.mytunnels.fyi`). Must be an active zone protected by a wildcard Cloudflare Access self-hosted app (`*.<domain>`). |
     | `SCL_CF_ACCESS_CLIENT_ID` | Client ID (ends in `.access`) of a Cloudflare Zero Trust Service Token (`Zero Trust → Access → Service Auth → Service Tokens`). Must be included in a **Service Auth (`non_identity`)** policy on the `*.<SCL_CF_DOMAIN>` Access app — an `Allow` policy is not sufficient. Sent via `CF-Access-Client-Id`. |
     | `SCL_CF_ACCESS_CLIENT_SECRET` | Matching Client Secret (prefixed `cfast_`) for `SCL_CF_ACCESS_CLIENT_ID`, sent via `CF-Access-Client-Secret`. Shown only once at creation/rotation; distinct from a Cloudflare API token. |
     | `SCL_SUPER_DOCS_REPO` | *(Recommended)* Private GitHub repo holding this Works' Super-side docs (e.g. `<gh-org>/super-docs`, or `<gh-org>/super-docs-<works>` when multiple Works share one GitHub org; created from `2ndcortex-labs/super-docs-skeleton`). |
     | `SCL_GITHUB_ORG` | *(Optional — Multi-Works per GH Org)* Set when multiple Works share the same GitHub org so `SCL_ORG` stays a unique Works name while `SCL_GITHUB_ORG` names the shared GitHub org. Automatically scopes `super-docs-<works>` and `nexus-<works>-<crew>` to prevent repo name collisions. |
     | `SCL_NEXUS_REPO_PREFIX` | *(Optional)* Override prefix for auto-created private nexus repos (must start with `nexus-`; defaults to `nexus-`, or `nexus-<works>-` when `SCL_GITHUB_ORG` differs from `SCL_ORG`). |
     | `SCL_RAILWAY_WORKSPACE_ID` | *(Recommended — 1 Railway Workspace = 1 Works)* Pins this Works to its own dedicated Railway Workspace ID so Crew provisioning and spend never bleed into another Works' workspace (required whenever your `SCL_RAILWAY_API_TOKEN` has access to multiple Railway workspaces). |

   - **Admin Dispatch Settings** *(needed to deploy Dispatch & spin up new Crews; operate-only teammates can skip)*:
     | Setting | Description |
     | :--- | :--- |
     | `SCL_RAILWAY_API_TOKEN` | Railway Account/Workspace API token so Dispatch can create & deploy isolated Crew containers. |
     | `SCL_CF_API_TOKEN` | Scoped Cloudflare API Token (User or Account-owned) with two policy blocks: (1) **Account** → **Cloudflare One Connectors: Write** (or **Cloudflare One Connector: cloudflared: Write** / **Cloudflare Tunnel: Edit** — *not* `Argo Tunnel (Legacy)`); (2) **Specified Domains (`SCL_CF_DOMAIN`)** → **DNS & Zones → DNS: Edit** (*not* `Zone DNS Settings` or `Account DNS Settings`). Shown only once at creation. |
     | `SCL_CF_ACCOUNT_ID` | 32-character Cloudflare Account ID owning the tunnels and Zero Trust Access config (visible in `dash.cloudflare.com/<account_id>` or on the domain's Overview page). |
     | `SCL_CF_ZONE_ID` | 32-character Cloudflare Zone ID for `SCL_CF_DOMAIN`, used to manage its DNS records (found on the domain's Overview page under **API**). |
     | `SCL_SUPER_DOCS_RW_TOKEN` | *(Recommended — optional)* Fine-grained GitHub PAT scoped **strictly to `<works>/super-docs`** with **`Contents: Read and write`**. Powers **both** Dispatch `.md` doc previews AND 1-tap direct GitHub commits from the phone stand-up importer (`https://cc-dispatch-works.<domain>/import`). |
     | `SCL_SUPER_DOCS_RO_TOKEN` | *(Optional fallback if you skip `RW`)* Fine-grained GitHub PAT scoped strictly to `<works>/super-docs` with **`Contents: Read-only`**. Powers Dispatch `.md` doc previews; phone `/import` falls back to D1 staging (`super-docs.sh pull-staged`). |
     | `SCL_CLAUDE_CODE_OAUTH_TOKEN` | *(Optional — press Enter to skip)* Headless Claude Code token (`claude setup-token`). Crews default to persistent interactive `claude auth login` in `CLAUDE_CONFIG_DIR=/workspace/.config/claude` (which enables Remote Control); only needed if you explicitly want headless-only Crews. |
     | `SCL_MCP_BASE_SECRET` | Master secret used to derive unique per-Crew auth tokens — **press Enter in the setup script to auto-generate**. |

   - **Interactive Help Offer (Always Include):**
     Tell the user clearly:
     > *"Need help finding or creating any of these values? Just tell me which one(s) (for example, 'walk me through Cloudflare Access', 'how do I scope the super-docs GitHub token?', or 'walk me through all of them one by one') and I'll guide you step-by-step right here—keeping the actual secret values in your password manager until you run the terminal command."*
   - Whenever the user asks where or how to get any setting(s), read **`.agents/skills/cc-dispatch-works-setup/references/credential-guide.md`** and guide them interactively one item (or group) at a time!
   - *(Tip for existing Works: to add or rotate a single key like `SCL_SUPER_DOCS_RW_TOKEN` without re-running the whole setup script, run `<REPO_ROOT>/scripts/works-setup-gsm.sh --works <works> --set-admin-key SCL_SUPER_DOCS_RW_TOKEN` in your local terminal, then re-run `deploy-dispatch.sh`.)*

3. **Exact Command to Run in Local Terminal (Outside Chat):**
   ```bash
   <REPO_ROOT>/scripts/works-setup-gsm.sh
   ```
   *(If the user already named an org, include it: `<REPO_ROOT>/scripts/works-setup-gsm.sh <org-name>`.)*

4. **Print "What it walks you through":**
   1. Sets up a separate Google Cloud login for this organization and opens your browser to sign in.
   2. Lists your Google Cloud vaults (GCP Projects), lets you pick the one for this organization's orchestrator, and turns on Secret Manager for it.
   3. Prompts for your Cloudflare, Railway, and Claude tokens with **hidden input** (auto-generating `SCL_MCP_BASE_SECRET` if you hit Enter) and uploads them straight to Google Secret Manager without saving them to disk (re-running later safely rotates/updates them).
   4. Saves a small non-secret routing config for this org and runs a quick check confirming Secret Manager and Railway connect cleanly.

5. **Wait for Handoff:**
   Tell the user: *"Once your terminal prints `Done! Org '<name>' is configured and verified.`, come back here and say **done** (with the org name) so I can verify everything from this session and get you rolling."*

---

## Step 3: Verify After the User Returns ("done")

Once the user confirms the setup script completed:

1. Verify the non-secret org profile exists (never print or read secret values directly):
   ```bash
   export PATH="/workspace/.onboarding/bin:${HOME}/.local/node/bin:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"
   export SCL_ORG="<org-name>"
   "${REPO_ROOT}/scripts/org-profile.sh" show "${SCL_ORG}"
   ```
2. Run the orchestrator pre-flight check (use `--mode operate` if the user skipped admin secrets):
   ```bash
   "${REPO_ROOT}/scripts/cc-init.sh" --org "${SCL_ORG}" --mode bootstrap --skip-validate
   ```
3. Confirm:
   - `Organization: <org-name>`
   - `Secret Source: org:<org-name>/gcp-secret-manager:<gcp-project>`
   - `Shared Operator Environment Variables: READY` and `Admin Bootstrap Secrets: READY`
   - `railway whoami` succeeded
4. **Deploy CC Dispatch Works, Configure Path-Scoped Access Bypass, & Set Up Voice Stand-Up (Required Final Step):**
   - Deploy (or refresh) the Works' CC Dispatch Works Worker + D1 database + encrypted secrets (including `SUPER_DOCS_RW_TOKEN` / `SUPER_DOCS_RO_TOKEN`):
     ```bash
     "${REPO_ROOT}/scripts/deploy-dispatch.sh" --works "${SCL_ORG}"
     ```
   - **Ensure Path-Scoped Cloudflare Access Bypass for Token-Gated Public Endpoints:**
     `deploy-dispatch.sh` automatically creates/updates the `CC Dispatch Works — Token-Gated Public Endpoints` Access app if `SCL_CF_API_TOKEN` includes `Access: Apps and Policies: Edit`. If `deploy-dispatch.sh` logs that `SCL_CF_API_TOKEN` lacks Access scope (normal when scoped strictly to Tunnels + DNS), **immediately create/update it yourself via the Cloudflare MCP (`cloudflare_cloudflare:execute`)** against `<SCL_CF_ACCOUNT_ID>` so Gemini Connected Apps (`/mcp/project` + legacy `/mcp/standup`), per-stand-up doc webhooks (`/api/standup/ingest/*`), public Bearer webhooks (`/api/orders/ingest`, `/api/ideas/ingest`), and the org-wide Roadwork Guidebook Templates store (`/api/guidebook-templates`, `/api/guidebook-templates/*`) work out of the box while keeping `*.<SCL_CF_DOMAIN>` locked behind Cloudflare Access:
     - App name: `CC Dispatch Works — Token-Gated Public Endpoints` (`type: "self_hosted"`, `app_launcher_visible: false`)
     - `self_hosted_domains`:
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/mcp/project`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/mcp/standup`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/standup/ingest/*`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/orders/ingest`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/ideas/ingest`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/guidebook-templates`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/guidebook-templates/*`
     - Policy: `name: "Bypass (App-Enforced Token Auth)"`, `decision: "bypass"`, `precedence: 1`, `include: [{ everyone: {} }]`
   - Give the Operator their Works Project Commissioner details so they can commission & review Projects by voice from phone or desktop:
     - **Dashboard Launch Point:** `https://cc-dispatch-works.<SCL_CF_DOMAIN>` (**`🏛️ + Commissioner`** or **`🏛️ Commissioner`** on a Project card — mints a 1-year project-scoped `su_...` prompt)
     - **Once Per Gemini / Claude / ChatGPT Account *(NOT per Works)*:** `Works Project Commissioner Specs MCP` → `https://commissioner.cc-dispatch.app/mcp` (`No authentication`) + `/works-project-commissioner` Skill (see https://github.com/2ndcortex-labs/commissioner)
     - **Once Per Deployed Works (Gemini: `https://gemini.google.com/customize/connectors` → `+ Custom`, Claude, or ChatGPT — `No authentication`):** `Works Project MCP` → `https://cc-dispatch-works.<SCL_CF_DOMAIN>/mcp/project`
     - **Commissioner Setup README:** https://github.com/2ndcortex-labs/commissioner
     *(When `SCL_SUPER_DOCS_RW_TOKEN` is configured, posting via MCP or `/import` commits straight to `<works>/super-docs` with automatic `.r1.md`/`.r2.md` revision archiving; otherwise it stages in D1 for `./scripts/super-docs.sh pull-staged`.)*
5. Offer to transition straight into **`.agents/skills/cc-dispatch/SKILL.md`** for `<works>` (e.g., **Provision a New Crew** or **Works Crew Discovery & Billing**).
