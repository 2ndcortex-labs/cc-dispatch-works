# CC Dispatch — Isolated Claude Code Works Platform

Control plane for standing up and operating isolated **Claude Code** Crews on **Railway** behind **Cloudflare Zero Trust Access** and **Google Cloud Secret Manager**, led by ephemeral **Super** sessions in **Antigravity**, **Codex**, or **Claude Code**.

### Terminology
- **Operator** — the human owner
- **Works** — one isolated environment (its own GCP Secret Manager vault, Cloudflare domain, Railway workspace, Dispatch board, private `super-docs` repo, and Crews)
- **Dispatch** (`https://cc-dispatch.<domain>`) — the Works' Mission Control dashboard, D1 orderbook/progress hub, external-wait receiver, and `/import` landing pad
- **Super** — Superintendent (`cc-super` runtime in Antigravity, Codex, or Claude Code) leading shifts on the Operator's behalf
- **Project** (`projects/<project>/`) — a multi-plane build effort spanning 1 or more Crews
- **Crew** — an isolated Railway container (`<crew-slug>`) with a persistent `/workspace` volume, zero public Railway ports, and a private Cloudflare Tunnel (`🚧 Roadwork` [`corhub`] or `🔧 Utility` [`bare`])
- **Fore** — Foreman (the Claude Code session agent inside a Crew)
- **Workers** — the 6 Roadwork subagents (`reader`, `finder`, `explorer`, `researcher`, `builder`, `reviewer`)

---

## 1. Stand Up a New Works *(One-Time Per Environment / Org)*

Run these steps once from `labs-cc-dispatch` to stand up an isolated Works:

1. **Google Cloud Vault (GCP Project with billing):**
   - Create or choose a dedicated GCP Project for this Works' Secret Manager vault.
   - *(Need a step-by-step walkthrough? Run `/cc-dispatch-gcp-setup`.)*
2. **Create your Works' private `super-docs` repository:**
   - Create a private GitHub repo `<works>/super-docs` from the public template **`2ndcortex-labs/super-docs-skeleton`**.
   - Create a Fine-Grained GitHub PAT scoped **only** to `<works>/super-docs` with **`Contents: Read and write`** (`SCL_SUPER_DOCS_RW_TOKEN` — powers both Dispatch `.md` previews and 1-tap phone commits from `/import`; or `Read-only` as `SCL_SUPER_DOCS_RO_TOKEN` if you prefer D1 staging).
3. **Run the interactive Secret Manager wizard in your local terminal (outside AI chat):**
   ```bash
   ./scripts/org-setup-gsm.sh <works>
   ```
   *(Or invoke `/cc-dispatch-org-setup` in chat for guided credential help — including Cloudflare Zero Trust setup via `cloudflare-private-tunnels-env` — before running the terminal wizard.)*
   - Uploads `cce-orchestrator-shared` (`SCL_CF_DOMAIN`, `SCL_CF_ACCESS_CLIENT_ID`, `SCL_CF_ACCESS_CLIENT_SECRET`, `SCL_SUPER_DOCS_REPO`) and `cce-orchestrator-admin` (`SCL_RAILWAY_API_TOKEN`, `SCL_CF_API_TOKEN`, `SCL_CF_ACCOUNT_ID`, `SCL_CF_ZONE_ID`, auto-generated `SCL_MCP_BASE_SECRET`, `SCL_SUPER_DOCS_RW_TOKEN`, optional API/OAuth keys) with hidden input (`stty -echo`) and zero secrets written to disk.
   - To add or rotate a single admin key later: `./scripts/org-setup-gsm.sh --works <works> --set-admin-key <KEY_NAME>`.
4. **Deploy CC Dispatch + D1 database:**
   ```bash
   ./scripts/deploy-dispatch.sh --works <works>
   ```
   - Provisions/migrates D1 (`cc-orchestrations-db`), deploys the Worker to **`https://cc-dispatch.<domain>`**, and syncs encrypted Worker secrets directly from GSM.
5. **Set up your Phone-First Stand-Up Gemini Gem *(2 minutes, zero secrets)*:**
   - Open https://gemini.google.com → **Gems → New Gem** → name it **Super Stand-Up**.
   - Paste everything below `---` from https://raw.githubusercontent.com/2ndcortex-labs/super-docs-skeleton/main/VOICE_STANDUP_GEM.md into **Instructions**.
   - Replace `<your-domain>` in line 1 (`DISPATCH_IMPORT_URL`) with your Works' domain:
     `DISPATCH_IMPORT_URL: https://cc-dispatch.<domain>/import`
   - Save.
6. **Prepare your Super machine *(once per laptop)*:**
   - Clone `2ndcortex-labs/cc-super` (automatically synced from `labs-cc-dispatch` with `AGENTS.md`, `CLAUDE.md`, `.agents/skills/`, `.claude/skills/`, and runtime scripts) and run:
     ```bash
     ./scripts/super-preflight.sh --works <works> --gcp-project <gcp-project-id>
     ```

---

## 2. Stand Up a New Project *(Starting with Seeding a Super)*

Once your Works is live, launching a new Project follows 4 steps:

### Step 1 — Seed the Super's Docs (`super-docs`)
Choose either phone-first voice or laptop chat:

- **Path A — Phone-First Gemini Live Gem *(recommended)*:**
  1. Open your **Super Stand-Up** Gem on your phone → tap **Gemini Live**.
  2. Walk and talk through **Project Tier** (`northstar.md`, `manifesto.md`, `geometry.md` with explicit `Roadwork` vs `Utility` Crew Types and per-plane tech stacks) and **Crew Tier** (`charter.md`, `BRIEF.md`, `PLAYBOOK_local.md`).
  3. Hang up Live → in the **same Gemini chat**, type **`generate bundle`** → tap **Copy** → tap the clickable **`https://cc-dispatch.<domain>/import`** link right below the block → tap **Paste** → tap **Save**.
  4. With `SCL_SUPER_DOCS_RW_TOKEN` configured, Dispatch validates the bundle (path allowlist, secret guard, `charter.md` membrane check) and commits all files atomically straight to `<works>/super-docs`. *(If read-only, Dispatch stages the bundle in D1; pull it from `cc-super` with `./scripts/super-docs.sh pull-staged`.)*

- **Path B — In `cc-super` on Laptop (Antigravity, Codex, or Claude Code):**
  - Open `cc-super` and say: *"Stand up project `<project-slug>` — grill me through northstar, manifesto, and geometry."*
  - Super runs the 5-skill `cc-super-docs` pipeline (`cc-super-manifesto` → `cc-super-geometry` → `cc-super-charter` → `cc-super-brief` → `cc-super-playbook`) and pushes directly to `<works>/super-docs`.

### Step 2 — Provision the Crew Container(s)
- **Batch every plane from `geometry.md` (from `labs-cc-dispatch`):**
  ```bash
  ./scripts/project-factory.sh --works <works> plan <project-slug>
  ./scripts/project-factory.sh --works <works> provision <project-slug>
  ```
- **Or spin up a single Crew in the browser/phone:** Click **`+ New Crew`** on **`https://cc-dispatch.<domain>`** (creates Cloudflare Tunnel + DNS + Railway project + `/workspace` volume in one click).

### Step 3 — First-Boot Auth & Per-Crew Tooling Secrets *(Zero Chat Transcripts)*
- **Claude login (persistent + Remote Control):** Open `https://<crew>.<domain>/terminal` and run `claude auth login` once (persists in `/workspace/.config/claude`; `cc-launch` automatically resumes with `--remote-control`).
- **GitHub repo access (`🚧 Roadwork`):** Open `https://<crew>.<domain>/github-auth` to attach a scoped Fine-Grained PAT for `nexus-<crew>` (and Target/Reference repos) directly into `/workspace/.config/` without touching `/workspace/corhub/`.
- **Per-Crew tooling secrets (isolated GSM `crew-tooling-<crew>`):** Drop new third-party keys at `https://<crew>.<domain>/tooling-secrets?key=<KEY>` or manage via `./scripts/crew-secrets.sh` (persisted `0600` at `/workspace/.config/crew-secrets.env` and hot-injected into `tmux` with zero restart).

### Step 4 — Start the Super Shift
- Open **`cc-super`** (Antigravity, Codex, or Claude Code) and say:
  > `Super, take the lead on <crew-slug>.`
- Because `<works>/super-docs` is already seeded, the Super skips all grilling, hydrates `shared/PLAYBOOK.md` + parent project docs + crew docs + Dispatch orders, seeds `charter.md` into Fore (`/roadwork-charter folder` for Roadwork, `/workspace/charter.md` for Utility), configures Roadwork settings (`model-heavy/some/routine`, external-wait hooks), and starts leading natively.

---

## 3. Crew & Dispatch Architecture

Every Crew container runs behind Cloudflare Zero Trust Access (`*.<domain>`) with zero public Railway ports (`railway domain` is never used):

| Endpoint | Purpose | Auth |
| :--- | :--- | :--- |
| `https://cc-dispatch.<domain>` | Works Mission Control dashboard, D1 orderbook/progress feed, `+ New Crew`, live Railway spend, External Waits | CF Access (`Cf-Access-Jwt-Assertion`) or Admin Bearer |
| `https://cc-dispatch.<domain>/import` | Phone-first Gemini Live bundle importer (direct atomic commit to `super-docs` when `SUPER_DOCS_RW_TOKEN` is set, or D1 staging) | CF Access or Admin Bearer |
| `https://cc-dispatch.<domain>/api/roadwork/*` | Roadwork `externality.mjs` hooks (`POST /notify/:slug`, `GET /status/:slug?item=`, `GET /waits`, `POST /waits/:id/clear`) | Crew-scoped or Admin Bearer |
| `https://<crew>.<domain>/health` | Container & gateway health check | CF Access Service Token |
| `https://<crew>.<domain>/claude-state` | Event-driven Claude hook state & `/claude-state/wait` long-poll | CF Access + Crew Bearer |
| `https://<crew>.<domain>/tmux`, `/files` | Authenticated MCP endpoints (`tmux-mcp`, filesystem `/workspace`) | CF Access + Crew Bearer |
| `https://<crew>.<domain>/terminal` | Live browser terminal (`ttyd` + context-aware status bar, model/effort switcher, `?raw=1`) | CF Access or Bearer |
| `https://<crew>.<domain>/control` | Mobile/browser Super Pause/Resume toggle + Auto-Pause lock (`423 Locked` on human barge-in) | CF Access or Bearer |
| `https://<crew>.<domain>/github-auth` | Password-masked per-Crew GitHub PAT form (`primary` & per-owner `corhub.<owner>` tokens) | CF Access or Bearer |
| `https://<crew>.<domain>/tooling-secrets` | Password-masked per-Crew tooling secret drop-in (`0600` `/workspace/.config/crew-secrets.env` + live `tmux`) | CF Access or Bearer |
| `https://<crew>-preview.<domain>` | Private Operator review server: live dev-server proxy (HTTP + WS HMR), `/__files/` gallery & Markdown renderer, and read-only `/__roadwork/` Markdown viewer (`config.json` hard-blocked) | CF Access |

---

## 4. Multi-Works Profiles, Codex Cloud, & Validation

### Switching Between Multiple Works
Each Works has its own non-secret routing profile at `~/.config/cce-orchestrator/orgs/<works>.env` (`chmod 600`):
```bash
./scripts/org-profile.sh list
export SCL_ORG=<works>           # select for current shell
./scripts/deploy-dispatch.sh --works <works>
./scripts/project-factory.sh --works <works> plan <project>
```
Works share zero secrets, containers, or data.

### Codex Cloud / Headless Super Environments
`scripts/load-env.sh` resolves `SCL_*` variables in order: shell env → Works profile → Google Secret Manager (`scripts/gsm-fetch.mjs` zero-dependency REST fetcher using `SCL_GCP_SA_KEY_B64` / `SCL_GCP_SA_KEY_JSON` without needing `gcloud`, or `gcloud` locally) → optional `~/.config/cc-dispatch/.env`.

In Codex Cloud, add `oauth2.googleapis.com, secretmanager.googleapis.com, api.cloudflare.com, backboard.railway.com, *.railway.com, *.railway.app, *.<domain>` to `ALLOWLIST_PROXY`, store `SCL_GCP_SA_KEY_B64` (or explicit `SCL_*` keys) as **Environment variables** (never Network secrets), and run `./scripts/cc-init.sh`.

### Local Validation Suite
Run the full offline validation suite (31 end-to-end checks covering `gateway.mjs`, hooks, D1 orderbook, `super-docs.sh`, `project-factory.sh`, `/tooling-secrets`, Roadwork external waits, preview server, and `/import`):
```bash
./scripts/validate.sh
```
