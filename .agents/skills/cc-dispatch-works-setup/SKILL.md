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
   - Do **not** passively offer `cloudflare-private-tunnels-env` — **just query Cloudflare right now** (`GET /zones?status=active&per_page=50` + inspect existing Access apps & Service Tokens on the account).
   - If the operator hasn't picked a domain yet, ask **ONE short question** printing **all** active zones in a single plain-text numbered list (never split them across a 4-option picker and an "also active" parenthetical!).
   - As soon as they pick a domain, **automatically** verify (or create via Cloudflare MCP) the `*.<domain>` wildcard Access app + Service Auth policy + path-scoped Bypass app (`/mcp/project`, `/mcp/standup`, `/api/standup/ingest/*`, `/api/orders/ingest`, `/api/ideas/ingest`, `/api/guidebook-templates*`, `/api/llm/*`, `/api/sub-ticket/*`), and report what's already ready.
   - *(If Cloudflare MCP is not connected, silently fall back to letting `works-setup-gsm.sh`'s built-in zone auto-picker handle it.)*

2. **Proactively check/create GitHub `super-docs` (if `gh` is authenticated):**
   - Silently check whether `<gh-org>/super-docs` (or `<gh-org>/super-docs-<works>` if sharing a GH Org) already exists; if missing, offer to create it immediately from `2ndcortex-labs/super-docs-skeleton` via `gh repo create`.

3. **Give ONLY the Minimal 1-Click Deep-Linked Checklist + Exact Terminal Command (Zero Wall of Text):**
   Keep your message crisp and fill in the operator's real `<account_id>` and `<gh-org>` in every link:
   - **Cloudflare (Shared CF Account Shortcut):** If another Works profile already exists on this Mac on the same Cloudflare account (e.g. `2ndcortex-test`), pass **`--copy-cf-from <existing-works>`** in the terminal command below — `works-setup-gsm.sh` copies `SCL_CF_API_TOKEN`, `SCL_CF_ACCESS_CLIENT_ID`, and `SCL_CF_ACCESS_CLIENT_SECRET` directly in memory from the existing GSM vault (zero browser clicks, zero secrets in chat) and still lets you pick the new domain (`<domain>`).
     - Otherwise (first Works on this CF account), link directly to:
       - API Token: `https://dash.cloudflare.com/profile/api-tokens` *(Account → `Cloudflare One Connectors: Write` + `Access: Apps and Policies: Edit`, Zone `<domain>` → `DNS: Edit`)*
       - Service Token: `https://one.dash.cloudflare.com/<account_id>/access/service-auth/service-tokens`
   - **Railway (`1 Railway Workspace = 1 Works`):** Open https://railway.com/dashboard → create workspace `<works>` (or use default if first/only Works) → **Workspace Settings → Tokens** (https://railway.com/account/tokens) → mint `SCL_RAILWAY_API_TOKEN`. *(`works-setup-gsm.sh` auto-lists and selects `SCL_RAILWAY_WORKSPACE_ID` from the token — no need to copy the UUID!)*
   - **GitHub `super-docs` *(recommended)*:** Open https://github.com/settings/personal-access-tokens/new → Resource owner `<gh-org>` → repo `super-docs` → `Contents: Read and write` → `SCL_SUPER_DOCS_RW_TOKEN`.
   - *(Everything else — `SCL_CF_DOMAIN`, `SCL_CF_ZONE_ID`, `SCL_CF_ACCOUNT_ID`, `SCL_RAILWAY_WORKSPACE_ID`, `SCL_MCP_BASE_SECRET`, and ingest tokens — is auto-filled or auto-generated. Press **Enter** on optional keys.)*

   Then give the **exact 1-line command** to run in their local Terminal (including `--copy-cf-from <existing-works>` whenever sharing a CF account with an existing local Works profile):
   ```bash
   <REPO_ROOT>/scripts/works-setup-gsm.sh --works <works> --gcp-project <gcp-project-id>
   ```
   *(Example when sharing a CF account with `2ndcortex-test`: add `--copy-cf-from 2ndcortex-test`.)*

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
