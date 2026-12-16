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
- Note any already-configured Works names silently so the user avoids accidental overwrites.

---

## Step 2: Proactively Automate Everything Possible (Ask As Few Questions As Possible)

**Operating principle:** Assume the operator wants you to do **as much as absolutely possible** automatically, with **minimal prose and zero walls of text**. Do **not** dump a 12-row reference table of every env var or ask *"would you like me to run X?"* when you can just check/do it right now.

1. **Proactively inspect Cloudflare via MCP (if `cloudflare_cloudflare` MCP is available):**
   - Do **not** passively offer `cloudflare-private-tunnels-env` — **just query Cloudflare right now** (`GET /zones?status=active` + inspect existing Access apps & Service Tokens on the account).
   - If the operator hasn't picked a domain yet, ask **ONE short question** listing their actual active Cloudflare zones (e.g., *"Which Cloudflare domain should `<works>` use? (1) `domain-a.com`, (2) `domain-b.app`"*).
   - As soon as they pick a domain, **automatically** verify (or create via Cloudflare MCP) the `*.<domain>` wildcard Access app + Service Auth policy + path-scoped Bypass app (`/mcp/project`, `/mcp/standup`, `/api/standup/ingest/*`, `/api/orders/ingest`, `/api/ideas/ingest`, `/api/guidebook-templates*`, `/api/llm/*`, `/api/sub-ticket/*`), and report what's already ready vs. what still needs a browser token.
   - *(If Cloudflare MCP is not connected, silently fall back to letting `works-setup-gsm.sh`'s built-in zone auto-picker handle it.)*

2. **Proactively check GitHub `super-docs` (if `gh` is authenticated):**
   - Silently check whether `<gh-org>/super-docs` (or `<gh-org>/super-docs-<works>` if sharing a GH Org) already exists; if missing, offer a 1-click command (or create it from `2ndcortex-labs/super-docs-skeleton` once approved).

3. **Give ONLY the Minimal Browser Checklist + Exact Terminal Command (Zero Wall of Text):**
   Keep your message crisp — list **only** the tokens the operator actually needs to paste into `works-setup-gsm.sh` (everything else — `SCL_CF_DOMAIN`, `SCL_CF_ZONE_ID`, `SCL_CF_ACCOUNT_ID`, `SCL_MCP_BASE_SECRET`, and ingest tokens — is **auto-filled or auto-generated** by the script):
   - **Cloudflare:** `SCL_CF_API_TOKEN` + `SCL_CF_ACCESS_CLIENT_ID` / `SCL_CF_ACCESS_CLIENT_SECRET` *(note if you already verified/created the Access app via MCP)*.
   - **Railway (`1 Railway Workspace = 1 Works`):** Dedicated Railway Workspace named `<works>` at https://railway.com/dashboard *(or default workspace if first/only Works)* → Workspace ID (`SCL_RAILWAY_WORKSPACE_ID`) + Workspace API Token (`SCL_RAILWAY_API_TOKEN`).
   - **GitHub `super-docs` *(recommended)*:** Fine-grained PAT scoped to `<gh-org>/super-docs` (`Contents: Read & Write` → `SCL_SUPER_DOCS_RW_TOKEN`).
   - *(Press **Enter** to skip/auto-generate `SCL_CLAUDE_CODE_OAUTH_TOKEN`, `SCL_MCP_BASE_SECRET`, and optional keys. Only pull detailed step-by-step instructions from `.agents/skills/cc-dispatch-works-setup/references/credential-guide.md` if the operator asks how to get a specific key.)*

   Then give the **exact 1-line command** to run in their local Terminal (never paste secrets in chat):
   ```bash
   <REPO_ROOT>/scripts/works-setup-gsm.sh --works <works> --gcp-project <gcp-project-id>
   ```
   *(Omit `--works` / `--gcp-project` only if not yet known.)*

   End with a single short line: *"Run that in your local Terminal (it keeps secret input hidden and uploads straight to Secret Manager), and reply **done** once it finishes — or name any token above if you want step-by-step instructions."*

   *(Tip for existing Works: to add or rotate a single key like `SCL_SUPER_DOCS_RW_TOKEN` without re-running the whole setup script, run `<REPO_ROOT>/scripts/works-setup-gsm.sh --works <works> --set-admin-key SCL_SUPER_DOCS_RW_TOKEN`, then re-run `deploy-dispatch.sh`.)*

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
