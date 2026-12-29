---
name: new-works
description: Top-level interactive walkthrough to stand up a brand-new CC Dispatch Works from scratch — orchestrates GCP project setup (cc-dispatch-gcp-setup), isolated GSM vault & Cloudflare domain setup (cc-dispatch-works-setup), and deploying the Works Dashboard + D1 Orderbook (deploy-dispatch.sh). Use when the user asks to create a new Works, onboard a new org/Works, or invokes /new-works.
---

# `/new-works` — Stand Up a New CC Dispatch Works

End-to-end interactive router for provisioning a brand-new **CC Dispatch Works** (isolated GCP Secret Manager store, Cloudflare domain/Access, GitHub Ops Org, and Cloudflare Worker + D1 Dashboard).

> **Expectation Setting for the Operator (~5–6 minutes of manual setup, then automated):**
> The **only** manual steps are:
> 1. Creating the dedicated **GCP Project + Billing** in your browser (~2 min, Stage 1),
> 2. Creating a dedicated **Railway Workspace** named `<works>` in https://railway.com/dashboard (~1 min — or using your default account-level workspace if this is the first/only Works in your Railway account), and
> 3. Entering your API tokens into our local terminal script `works-setup-gsm.sh` (~2–3 min, Stage 2).
>
> These stay manual strictly so passwords, billing info, and raw secrets **never** touch chat. Once Secret Manager is populated, the Works Admin agent automates everything else (Dashboard deploy, D1 database, encrypted secret sync, tunnels, DNS, and Crew provisioning).

## Session Boundary (Works Admin Only)
- This skill is strictly a **Works Admin** operation — run it from the `labs-cc-dispatch` Works Admin workspace, never from a Superintendent (`cc-super`) session.
- Never print raw secret values or commit secret files to any repository.

## Step 0 — Quick Discovery
Infer the default **Works slug** from the user's kickoff prompt or the workspace folder name (e.g. `cc-dispatch-<works>` → `<works>`), and confirm 4 short items:
1. **Works slug & GitHub Organization (confirm both separately):** Assume `<works>` matches the workspace folder name, and confirm whether the **GitHub Organization** matches `<works>` or has a different name (e.g., Works `einsteinian` on GitHub org `einsteinian-dev`). Pass `--github-org <gh-org>` to `works-setup-gsm.sh` whenever they differ. Stage 2 automatically creates **`<gh-org>/cc-dispatch-super-docs`** and **`<gh-org>/cc-dispatch-guidebooks`**.
2. **Dedicated GCP Project & GSM vault (1 per Works — never shared with another Works):** Ask *"Every Works gets its own dedicated GCP Project & Secret Manager vault (never shared with another Works). Have you already pre-created a dedicated empty GCP Project (with Billing enabled) for `<works>`, or should we create a brand-new one now?"*
   - **Create a brand-new one / No / unsure** → run **Stage 1 (`cc-dispatch-gcp-setup`)** first.
   - **Already pre-created a dedicated empty GCP Project for `<works>`** → skip straight to **Stage 2 (`cc-dispatch-works-setup`)**.
3. **Will this Works share an existing Cloudflare account with another Works?**
   - **Yes** → tell the operator explicitly: *"Got it — we'll pass `--multi-works` in Stage 3 so Worker & D1 names stay isolated, and you'll pick which Cloudflare domain (zone) to use from a live numbered list automatically in Stage 2."*
   - **No (dedicated Cloudflare account)** → tell the operator standard `deploy-dispatch.sh` defaults will work out of the box and they'll pick their domain automatically in Stage 2.

## Stage 1 — Dedicated GCP Project & Billing (`cc-dispatch-gcp-setup`)
If the operator does not yet have a GCP Project ID with Billing enabled:
- Read and follow [cc-dispatch-gcp-setup/SKILL.md](../cc-dispatch-gcp-setup/SKILL.md) step-by-step until `gcloud` is authenticated, the GCP project exists, billing is linked, and Secret Manager can be enabled.

## Stage 2 — Isolated GSM Vault & Cloudflare / Railway / GitHub Secrets (`cc-dispatch-works-setup`)
Once the GCP Project ID is ready:
- Read and follow [cc-dispatch-works-setup/SKILL.md](../cc-dispatch-works-setup/SKILL.md) (which runs `./scripts/works-setup-gsm.sh --works <works> --gcp-project <project-id>`).
- Note the built-in conveniences:
  - **Cloudflare Domain Auto-Picker (Step 2b):** Entering `SCL_CF_API_TOKEN` lists active domains via `GET /zones` and auto-fills `SCL_CF_DOMAIN`, `SCL_CF_ZONE_ID`, and `SCL_CF_ACCOUNT_ID`.
  - **Default GSM secret names:** `cc-dispatch-shared` (Supers / read-only) and `cc-dispatch-admin` (Works Admins only).
  - **Local profile:** Saved to `~/.config/cc-dispatch/orgs/<works>.env` with its own isolated `gcloud` configuration (`cc-org-<works>`).

## Stage 3 — Deploy CC Dispatch Works Dashboard & Verify
1. Verify operator + admin credentials:
   ```bash
   SCL_ORG=<works> ./scripts/cc-init.sh --mode bootstrap
   ```
2. Deploy the Cloudflare Worker + D1 database + encrypted Worker secrets:
   - Dedicated CF account:
     ```bash
     ./scripts/deploy-dispatch.sh --works <works>
     ```
   - Shared CF account (multiple Works on one CF account):
     ```bash
     ./scripts/deploy-dispatch.sh --works <works> --multi-works
     ```
3. Confirm the Cloudflare Access path-scoped Bypass app includes:
   - `/mcp/project`, `/api/standup/ingest/*`, `/api/orders/ingest`, `/api/ideas/ingest`, `/api/guidebook-templates`, `/api/guidebook-templates/*`, and `/api/llm/*`.
4. Confirm the live Dashboard opens at `https://<subdomain>.<SCL_CF_DOMAIN>`, then present this clear **Next Steps** block (labeled **Next Steps**, never "Optional" — and explicitly explaining this happens in the **Gemini app**, not Antigravity, because Gemini Live provides hands-free voice conversation):
   > **Next Steps: Connect the Gemini App (Not Antigravity)**
   > *A **Works Project Commissioner** is designed for initiating projects and working on them on an ongoing basis — especially hands-free by voice. Set this up at `gemini.google.com` (it syncs automatically to your phone) — **Codex, ChatGPT, and Claude may also work, but the Gemini app is preferred** for **Gemini Live** voice. (You can also do this later and create your first project directly from the Dashboard.)*
   > 1. **One-time setup in your Gemini app and/or Codex app *(set up once for all Works)*:**
   >    - **Connector / Custom MCP server:**
   >      - **Gemini app:** Open **Customize → Connectors** (https://gemini.google.com/customize/connectors) → **`+ Custom`** (Cloud, not Local) → enter `https://commissioners.cc-dispatch.app/mcp` → **Next** → review & **Connect** → **Connect** again (no authentication needed; once connected it appears under **Connected apps**).
   >      - **Codex app:** Add a **Custom MCP server** pointing to `https://commissioners.cc-dispatch.app/mcp` (no authentication needed).
   >    - **Gemini Skill:** In **Customize → Skills** (https://gemini.google.com/customize/skills), choose **Create → Create manually**. Set **Name** to `works-project-commissioner` (exact slug only). Copy the **Description** and **Instructions** from the README at https://github.com/2ndcortex-labs/cc-dispatch-commissioners, then choose **Create**. Invoke it as `/works-project-commissioner`.
   > 2. **Once for this Works (`<works>`):**
   >    - **Gemini app:** In **Customize → Connectors**, choose **`+ Custom`** (Cloud, not Local), enter `https://<subdomain>.<SCL_CF_DOMAIN>/mcp/project`, choose **Next** → review & **Connect** → **Connect** again (no authentication needed; appears under **Connected apps**).
   >    - **Codex app:** Add a **Custom MCP server** pointing to `https://<subdomain>.<SCL_CF_DOMAIN>/mcp/project` (no authentication needed).
   > 3. **Commission your first Project:**
   >    - Open `https://<subdomain>.<SCL_CF_DOMAIN>`, click **`🏛️ + Commissioner`**, copy the kickoff prompt (it includes `/works-project-commissioner` and a 1-year project token), paste it into a new Gemini chat, and tap **Gemini Live** to talk hands-free.
   > 4. **When ready for Metered API Crews (1:1 Works AI Gateway BYOK):**
   >    - Add your Anthropic / OpenRouter API key once under **Cloudflare Dashboard → AI → AI Gateway → `cc-dispatch-<works>` → Provider Keys (BYOK)** — raw LLM keys stay at Cloudflare's edge and never enter GSM, D1, or Crew containers.
5. Then offer to:
   - Configure Project-wide API Provider Keys (`🔑 API Keys`) and Target GitHub Org (`+ Target → ⚙️ Change Target Org`), or
   - Provision the first Road Project & Crew (`/cc-dispatch-bootstrap`).
