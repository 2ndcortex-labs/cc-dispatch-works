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
  if command -v "${bin}" 2>/dev/null; then
    :
  elif [ "${bin}" = "node" ] && [ -e "${HOME}/.local/node/bin/node" ]; then
    echo "${HOME}/.local/node/bin/node (present; sandbox-hidden)"
  else
    echo "MISSING"
  fi
done
echo "--- Existing Works profiles ---"
"${REPO_ROOT}/scripts/org-profile.sh" list || true
```

- Only mention a missing tool if it is **genuinely missing** (do **not** flag `node` as missing if `${HOME}/.local/node/bin/node` exists on disk — the sandbox simply hides `~/.local/node/bin` until Stage 3 runs outside the sandbox).
- Before proposing any CLI install, check host OS/arch (`uname -sm`), Python version (`python3 --version`), and existing binaries — **never overwrite working binaries**. On macOS, prefer official Homebrew installs (`brew install --cask google-cloud-sdk`, `brew install railway`, `brew install jq`) over raw binary downloads (which trigger Gatekeeper) or global `npm i -g` (which can hit `EACCES`), and note `gcloud` requires Python 3.10+ (fails under macOS Python 3.9).
- Note any already-configured Works names silently so the user avoids accidental overwrites.

---

## Step 2: Proactively Automate Everything Possible (Ask As Few Questions As Possible)

**Operating principle:** Assume the operator wants you to do **as much as absolutely possible** automatically, with **minimal prose and zero walls of text**. Do **not** dump a 12-row reference table of every env var or ask *"would you like me to run X?"* when you can just check/do it right now.

1. **Proactively inspect Cloudflare via MCP (if `cloudflare_cloudflare` MCP is available):**
   - Do **not** passively offer `cloudflare-private-tunnels-env` — **just query Cloudflare right now** (`GET /zones?status=active&per_page=50` + inspect existing Access apps & Service Tokens on the account).
   - If the operator hasn't picked a domain yet, ask **ONE short question** printing **all** active zones in a single plain-text numbered list (never split them across a 4-option picker and an "also active" parenthetical!).
   - As soon as they pick a domain, **automatically** verify (or create via Cloudflare MCP **before** publishing the Worker so there is zero unprotected window) the primary Access app (`*.<domain>` or exact `<hostname>`, named `CC Dispatch Works (<works>) — *.<domain>` for clarity on shared accounts) with **two explicit separate policies**:
     1. **Human Allow policy** (e.g., operator email(s) via One-Time PIN), and
     2. **Service Token Service Auth (`non_identity`) policy** (for machine-to-machine requests),
     plus the per-hostname path-scoped Bypass app (`CC Dispatch Works (<hostname>) — Token-Gated Public Endpoints`), and report what's already ready.
   - *(If Cloudflare MCP is not connected, silently fall back to letting `works-setup-gsm.sh`'s built-in zone auto-picker handle it.)*

2. **Give ONLY a Short Plain-English 1-2-3 Checklist (Zero `SCL_*` Variable Soup) + Exact 1-Line Command:**
   Write in plain English — **do NOT list internal `SCL_*` env var names** unless the operator asks for them, and **always mint dedicated tokens for this Works** (never tell the operator to reuse another Works' Cloudflare token). Fill in their real `<account_id>`, `<domain>`, `<gh-org>`, and `<works>` in every link:

   1. **Cloudflare Tokens** *(matching Terminal prompts `1a`, `1b`, and `1c`)*:
      - **1a. Cloudflare API Token:** Open https://dash.cloudflare.com/profile/api-tokens → **Create Token** → **Create Custom Token** → name it `<works>-dispatch` → configure **two separate policies**:
        - **Policy 1 (Account policy):** At the top of the policy, select **Account** and choose your account from the dropdown, then add:
          - **Cloudflare One / Zero Trust → Cloudflare One Connectors: Edit**
          - **Cloudflare One / Zero Trust → Access: Apps and Policies: Edit**
          - **AI → AI Gateway: Edit** and **AI → AI Gateway: Run** *(auto-provisions your Works' 1:1 Cloudflare AI Gateway for BYOK LLM keys)*
        - **Policy 2 (Zone policy):** Click **+ Add policy**, select **Zone / Specified Domains** at the top and choose **`<domain>`** from the domain dropdown, then add:
          - **DNS & Zones → DNS: Edit**
        - Set **TTL / Expiration** to **1 year** (Cloudflare defaults to no expiration), review both policies on the summary screen, then click **Create Token** and copy it.
      - **1b & 1c. Cloudflare Service Token (Client ID & Client Secret):** Open https://one.dash.cloudflare.com/ → select your account → **Access controls → Service credentials → Service Tokens** → **Create Service Token** → name it `<works>-service-token` → **Generate token** and copy both the **Client ID** (ends in `.access`) and **Client Secret** (starts with `cfast_`).
   2. **Railway Workspace Token** *(matching Terminal prompt `2`)*:
      - First confirm whether you want to use an **existing Railway workspace** or **create a new workspace** named **`<works>`** (if this is your first/only Works in Railway, your default workspace is fine).
      - Open https://railway.com/dashboard → use the top-left **workspace switcher** to select or create that workspace.
      - Open **Settings → Tokens** (or https://railway.com/account/tokens), click **New Token**, name it `<works>-dispatch`, **confirm the target `<works>` workspace is selected**, click **Create**, and copy the token.
   3. **GitHub Works API Token** *(matching Terminal prompt `3` — automatically creates `cc-dispatch-super-docs`, `cc-dispatch-guidebooks`, and per-Crew `nexus-*` repos, and gives Commissioners R/W access to docs & guidebooks plus RO access to their Project's `nexus-*` repos)*:
      - Open https://github.com/settings/personal-access-tokens/new.
      - Name it `<works>-github-works`, choose an expiration (e.g. 1 year), and set **Resource owner** to **`<gh-org>`**.
      - Under **Repository access**, select **All repositories** *(required so Works can auto-create `cc-dispatch-super-docs`, `cc-dispatch-guidebooks`, and per-Crew `nexus-*` repos)*.
      - Under **Repository permissions**, set:
        - **Administration:** **Read and write**
        - **Contents:** **Read and write**
      - Click **Generate token** and copy it.

   *(No need to create GitHub repos manually or run `gh auth login` — `works-setup-gsm.sh` uses this token right after prompt `3` to automatically create and seed `<gh-org>/cc-dispatch-super-docs` from `templates/cc-dispatch-super-docs-skeleton/` and create `<gh-org>/cc-dispatch-guidebooks`.)*

   Then tell the operator clearly **how to run it** (do **not** mention `--advanced` or internal flags):
   - Open your computer's **Terminal** app (outside this chat), paste the 1-line command below, and press **Enter**.
   - *(When the script asks for a token, nothing will appear on screen as you paste — that's intentional so secrets stay hidden. Just paste and press **Enter**.)*
   ```bash
   <REPO_ROOT>/scripts/works-setup-gsm.sh --works <works> --gcp-project <gcp-project-id> --github-org <gh-org> --cf-domain <domain> --cf-zone-id <zone-id> --cf-account-id <account-id>
   ```
   *(Always pass `--github-org`, `--cf-domain`, `--cf-zone-id`, and `--cf-account-id` once confirmed in chat so the script never mis-guesses `<gh-org>/cc-dispatch-super-docs` or re-asks for the domain.)*

   End with a single short line: *"Run that in your local Terminal (it keeps secret input hidden and uploads straight to Secret Manager), and reply **done** once it finishes — or name any token above if you want step-by-step instructions."*

   *(Tip for existing Works: to safely update a single key without re-running the whole script — fail-closed, preserving all other keys — run `<REPO_ROOT>/scripts/works-setup-gsm.sh --works <works> --set-shared-key <KEY>` or `--set-admin-key <KEY>`, then re-run `deploy-dispatch.sh`. Guidebooks follow a **3-tier derivation hierarchy**: **Tier 1** optional external RO org templates via `--set-shared-key SCL_ORG_GUIDEBOOKS_REPO` [unset by default — omitting Tier 1 leaves Tiers 2 & 3 operating normally]; **Tier 2** Works templates in `<gh-org>/cc-dispatch-guidebooks` [auto-discovered per Works]; **Tier 3** Commissioner-mandated Project guidebooks in `projects/<project>/guidebooks/<slug>.md`.)*

---

## Step 3: Verify After the User Returns ("done")

Once the user confirms the setup script completed:

1. Verify the non-secret org profile exists (never print or read secret values directly):
   ```bash
   export PATH="/workspace/.onboarding/bin:${HOME}/.local/node/bin:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"
   export SCL_ORG="<org-name>"
   "${REPO_ROOT}/scripts/org-profile.sh" show "${SCL_ORG}"
   ```
2. **Automatically attach the new Service Token to `*.<SCL_CF_DOMAIN>` (if `cloudflare_cloudflare` MCP is available):**
   - Do **not** ask the user what they named the Service Token — read the non-secret `SCL_CF_ACCESS_CLIENT_ID` via `source "${REPO_ROOT}/scripts/load-env.sh" && echo "${SCL_CF_ACCESS_CLIENT_ID}"`, match its `client_id` in `GET /accounts/<account_id>/access/service_tokens`, and automatically ensure that `token_id` is included in the reusable `non_identity` Service Auth policy on `*.<SCL_CF_DOMAIN>`.
3. Run the orchestrator pre-flight check:
   ```bash
   "${REPO_ROOT}/scripts/cc-init.sh" --org "${SCL_ORG}" --mode bootstrap --skip-validate
   ```
3. Confirm:
   - `Organization: <org-name>`
   - `Secret Source: org:<org-name>/gcp-secret-manager:<gcp-project>`
   - `Shared Operator Environment Variables: READY` and `Admin Bootstrap Secrets: READY`
   - `[OK] Railway Workspace Auth` succeeded
4. **Deploy CC Dispatch Works, Configure Path-Scoped Access Bypass, & Set Up Voice Stand-Up (Required Final Step):**
   - Deploy (or refresh) the Works' CC Dispatch Works Worker + D1 database + encrypted secrets (including `SUPER_DOCS_RW_TOKEN` / `SUPER_DOCS_RO_TOKEN`):
     ```bash
     "${REPO_ROOT}/scripts/deploy-dispatch.sh" --works "${SCL_ORG}"
     ```
   - **Ensure Path-Scoped Cloudflare Access Bypass for Token-Gated Public Endpoints:**
     `deploy-dispatch.sh` automatically creates/updates the `CC Dispatch Works — Token-Gated Public Endpoints` Access app if `SCL_CF_API_TOKEN` includes `Access: Apps and Policies: Edit`. If `deploy-dispatch.sh` logs that `SCL_CF_API_TOKEN` lacks Access scope (normal when scoped strictly to Tunnels + DNS), **immediately create/update it yourself via the Cloudflare MCP (`cloudflare_cloudflare:execute`)** against `<SCL_CF_ACCOUNT_ID>` so Gemini Connected Apps (`/mcp/project`), per-stand-up doc webhooks (`/api/standup/ingest/*`), public Bearer webhooks (`/api/orders/ingest`, `/api/ideas/ingest`), and the org-wide Roadwork Guidebook Templates store (`/api/guidebook-templates`, `/api/guidebook-templates/*`) work out of the box while keeping `*.<SCL_CF_DOMAIN>` locked behind Cloudflare Access:
     - App name: `CC Dispatch Works — Token-Gated Public Endpoints` (`type: "self_hosted"`, `app_launcher_visible: false`)
     - `self_hosted_domains`:
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/mcp/project`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/standup/ingest/*`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/orders/ingest`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/ideas/ingest`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/guidebook-templates`
       - `cc-dispatch-works.<SCL_CF_DOMAIN>/api/guidebook-templates/*`
     - Policy: `name: "Bypass (App-Enforced Token Auth)"`, `decision: "bypass"`, `precedence: 1`, `include: [{ everyone: {} }]`
   - Give the Operator a clean **Next Steps** handoff (label it **Next Steps**, never "Optional" — and make clear this is done in the **Gemini app**, not Antigravity, for Gemini Live's voice conversation experience):
     > **Next Steps: Connect the Gemini App (Not Antigravity)**
     > *A **Works Project Commissioner** is designed for initiating projects and working on them on an ongoing basis — especially hands-free by voice. Set this up at `gemini.google.com` (it syncs automatically to your phone) — **Codex, ChatGPT, and Claude may also work, but the Gemini app is preferred** for **Gemini Live** voice. (You can also do this later and create your first project directly from the Dashboard.)*
     > 1. **One-time setup in your Gemini app and/or Codex app *(set up once for all Works)*:**
     >    - **Connector / Custom MCP server:**
     >      - **Gemini app:** Open **Customize → Connectors** (https://gemini.google.com/customize/connectors) → **`+ Custom`** (Cloud, not Local) → enter `https://commissioners.cc-dispatch.app/mcp` → **Next** → review & **Connect** → **Connect** again (no authentication needed; once connected it appears under **Connected apps**).
     >      - **Codex app:** Add a **Custom MCP server** pointing to `https://commissioners.cc-dispatch.app/mcp` (no authentication needed).
     >    - **Gemini Skill:** In **Customize → Skills** (https://gemini.google.com/customize/skills), choose **Create → Create manually**. Set **Name** to `works-project-commissioner` (exact slug only). Copy the **Description** and **Instructions** from the README at https://github.com/2ndcortex-labs/cc-dispatch-commissioners, then choose **Create**. Invoke it as `/works-project-commissioner`.
     > 2. **Once for this Works (`<works>`):**
     >    - **Gemini app:** In **Customize → Connectors**, choose **`+ Custom`** (Cloud, not Local), enter `https://<hostname>/mcp/project`, choose **Next** → review & **Connect** → **Connect** again (no authentication needed; appears under **Connected apps**).
     >    - **Codex app:** Add a **Custom MCP server** pointing to `https://<hostname>/mcp/project` (no authentication needed).
     > 3. **Commission your first Project:**
     >    - Open `https://<hostname>`, click **`🏛️ + Commissioner`**, copy the kickoff prompt (it includes `/works-project-commissioner` and a 1-year project token), paste it into a new Gemini chat, and tap **Gemini Live** to talk hands-free.
     > 4. **When ready for Metered API Crews (1:1 Works AI Gateway BYOK):**
     >    - Add your Anthropic / OpenRouter API key once under **Cloudflare Dashboard → AI → AI Gateway → `cc-dispatch-<works>` → Provider Keys (BYOK)** — raw LLM keys stay at Cloudflare's edge and never enter GSM, D1, or Crew containers.
   - **Post-Deploy Verification (Honest Scope — Check Each Layer Separately):**
     - Check the `deploy-dispatch.sh` **Deployment Summary** (`Worker & D1`, `Access Gate`, and `Access Bypass` are reported separately — never treat Worker deploy success as proof that Access succeeded).
     - **Service Token check:** Verify GSM → Dashboard root returns `HTTP 200` using `CF-Access-Client-Id` + `CF-Access-Client-Secret` (proves the Service Token in GSM authenticates against the primary Access app; true **Worker → Crew** outbound auth is verified once the first Crew exists).
     - **Path-scoped Bypass check:** Verify `POST https://<hostname>/mcp/project` (`initialize`) succeeds **without** Cloudflare Access headers (proves the Bypass app is active).
     - **Human Allow check:** Have each intended human operator sign in at `https://<hostname>` via your configured Cloudflare Access identity provider (e.g., One-Time PIN email). *(If debugging a Service Token `401`, remember Cloudflare Zero Trust Access logs hide Service Auth events by default — see `references/credential-guide.md`.)*
5. Offer to transition straight into **`.agents/skills/cc-dispatch/SKILL.md`** for `<works>` (e.g., **Provision a New Crew** or **Works Crew Discovery & Billing**).
