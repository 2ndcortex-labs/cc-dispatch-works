# CC Dispatch Works

Control plane and infrastructure for **CC Dispatch Works** — an isolated multi-Crew AI engineering system that coordinates containerized Claude Code **Crews** (`Roadwork` and `Utility`) behind Cloudflare Access & Tunnels, a Cloudflare Workers + D1 Dispatch Dashboard, per-Works Google Cloud Secret Manager vaults, and dedicated Railway Workspaces.

> **Preferred SOP (`1 : 1 : 1`):** **1 GitHub Organization → 1 Works → 1 dedicated Railway Workspace** (plus 1 isolated GCP Secret Manager vault). *(Sharing a single GitHub Org via `SCL_GITHUB_ORG` or a single Cloudflare account via `--multi-works` is also supported when needed, while keeping each Works' GSM vault, Railway Workspace, Worker, D1 database, and Access roster strictly isolated.)*

## Architecture: Hierarchy, Planes & Tools

### Hierarchy & Relationships (Where Everything Lives)
- **Works** *(1 per org/environment — Preferred SOP: `1 GitHub Org → 1 Works → 1 dedicated Railway Workspace` + 1 isolated GCP Secret Manager vault + 1 Cloudflare Worker/D1 Dashboard)*
  - **Master Works Admin session** *(1 per Works — lives in your `cc-dispatch-<works>` desktop workspace in Antigravity/Codex/Claude)* — administers the Works backend (vault, Dashboard deploy, Crew provisioning & billing). Never runs Superintendent shifts.
  - **Works Project** *(1..N per Works — docs in `cc-dispatch-super-docs/projects/<project>/`, state in the Works Dashboard)*
    - **Works Project Commissioner session** *(1:1 per Project — lives in the Gemini app for phone voice, or Claude/ChatGPT)* — brainstorms, commissions Project docs & reusable guidebooks, and runs Day 30+ reviews; reads/writes live Project state via `Works Project MCP (<works>)`.
    - **Superintendent session** *(1:1 per Project — lives as a separate chat session in `cc-dispatch-<works>`, or in a Supervision-Only workspace on another machine without Works Admin)* — leads the Project day-to-day, steers its Crews, reviews previews, and manages Work Orders & handoffs.
    - **Crew** *(1..N per Project, one per plane — each lives in its own isolated Railway container + persistent `/workspace` volume + Cloudflare Tunnel `/terminal` & `-preview` endpoints)* — containerized Claude Code execution unit (`Roadwork` or `Utility`) that builds and commits versioned work product into assigned Target repos.

### Planes, Sessions & Preferred Tools

| Plane | Session Role | How Many? | Preferred Tool / Environment | Where It Lives |
|---|---|---|---|---|
| **1. Works (Backend Admin)** *(this repo)* | **Master Works Admin session** — stand up/rotate a Works (GSM vault, domain, Dispatch board) and provision, bill, and manage Crews | **1 per Works** | **Antigravity** *(preferred)*, Codex app, Claude Desktop (Code tab), or CLI | Inside your **`cc-dispatch-<works>`** desktop workspace *(never runs Superintendent shifts)* |
| **2. Supervision (Project & Crew Orchestration)** | **Superintendent session** — orchestrate a Project and all of its Crews (shifts, verification, work orders, handoffs) | **1 per Works Project** *(1:1)* | **Antigravity** *(preferred)*, Codex app, Claude Desktop (Code tab), or CLI | A separate chat session in **`cc-dispatch-<works>`**, **or** a **Supervision-Only workspace** on another machine (no admin session) |
| **3. Commissioning (Phone-First Voice & Text)** | **Works Project Commissioner session** — brainstorm, commission new Projects, author reusable guidebooks, and run Day 30+ ongoing Project reviews | **1 per Works Project** *(1:1)* | **Gemini app** *(preferred for phone voice)*, Claude, or ChatGPT | Your Gemini / Claude / ChatGPT account via two MCP connectors (see below) |

### Key Relationships to Keep Straight
- **Per Works:** **1 Master Works Admin session** manages the Works backend.
- **Per Works Project:** **1 Superintendent session** (desktop) + **1 Commissioner session** (phone/voice) — a strict **1:1** relationship for each Project.
- **Desktop Workspace Topologies:**
  - **Primary Operator Machine (`cc-dispatch-<works>` workspace):** Hosts **both** your **Master Works Admin session** and all of your **Superintendent sessions** (each in its own dedicated chat session inside that same workspace — never run a Superintendent shift inside the Works Admin chat).
  - **Supervision-Only Machine *(optional — second laptop or teammate)*:** You can also set up a **Supervision-Only workspace** on a completely different machine (using [`cc-dispatch-super`](https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md) with read-only Works credentials and **no** Master Works Admin session) strictly for running Superintendent sessions.
- **Phone / Voice Commissioner MCPs (Two Distinct Scopes):**
  - **`Works Project Commissioner Specs MCP`** (`https://commissioners.cc-dispatch.app/mcp`) — added **once per Gemini / Claude / ChatGPT account (NOT per Works, NOT per Project)** alongside the `/works-project-commissioner` Skill.
  - **`Works Project MCP (<works>)`** (`https://<works-host>/mcp/project`) — added **once per deployed Works** for live read/write Project context, doc commits, and Work Orders (secured per call by that Project's dedicated 1-year, revocable `su_...` session prompt minted from **`🏛️ + Commissioner`** / **`🏛️ Commissioner`** on the Dashboard).

## What Gets Created (Dashboard & Crew Terminals)

Standing up a Works provisions two Cloudflare Access–protected web surfaces (accessible from desktop or phone):

### 1. Works Dashboard (`https://<works-host>`)
Your central control plane for the entire Works (Cloudflare Worker + D1 SQLite database):
- **Live Fleet & Mission Control:** Monitor every Project and Crew in real time — active turns, context window usage, billing mode (`Subscription` vs. `Metered API`), Plan/API utilization, and 1-click **Pause / Resume** controls.
- **Work Orders, Progress Feed & Suggestion Box:** Queue prioritized Work Orders, track shipped milestones and open blockers/external waits, and capture ideas in the Suggestion Box to route directly into Work Orders or new Projects.
- **Commissioner Session Launcher (`🏛️ + Commissioner` / `🏛️ Commissioner`):** Mint long-lived (1-year, revocable anytime) project-scoped `su_...` prompts to connect a Project's Gemini/Claude/ChatGPT Commissioner to live state, and manage active links in **`🔗 Active Links`**.
- **1:1 Cloudflare AI Gateway (BYOK) & Repo Topology:** Route Metered API Crews exclusively through each Works' dedicated **Cloudflare AI Gateway** (`cc-dispatch-<works>`) so raw LLM provider keys live only at Cloudflare's edge (never in GSM, D1, or Crew containers), configure **3-Tier Model Assignment** for **Chief (Main Session Agent)** and **Workers (Sub-Agents)** (`🔑 API Keys`), and attach **Target (R/W)** and **Reference (RO)** GitHub repos via the encrypted FGT Vault.
- **Native Team Access (`👥 Access`):** Grant other people scoped Cloudflare Zero Trust access to your Works as **Operator** (full Dashboard + Terminals + Previews) or **Preview Only** (live preview URLs only), without sharing your Cloudflare account.

### 2. Per-Crew Browser Terminals & Live Previews (`https://<crew>.<domain>/terminal`)
Every provisioned Crew gets its own isolated Railway container, persistent `/workspace` volume, and Cloudflare Tunnel endpoints:
- **Interactive Browser Terminal (`/terminal`):** Watch the Crew's Claude Code session live from any browser and jump in directly whenever you want — typing in the terminal automatically pauses the Superintendent so you never collide, with 1-click resume, `/exit`, and Remote Control controls.
- **Target Repo & Masked Secrets Bar (`📦 Target`, `🔑 Secrets`):** See attached Target repos at a glance and enter per-Crew dev/preview tooling keys through the masked `/tooling-secrets` form (zero secrets in chat, git, or logs).
- **Live App & Docs Previews (`🌐 Preview ▾`):** Open the Crew's live dev server (`https://<crew>-preview.<domain>`) or its Roadwork planning docs (`/__roadwork/`) in one click — shareable with **Preview Only** stakeholders via `👥 Access`.

## Getting Started (Master Works Admin)

> **What is a "workspace" called in your desktop tool?**
> - **Antigravity *(preferred)*:** a **Project** *(or workspace folder selected in the composer)*
> - **VS Code / Cursor / Windsurf:** a **Workspace** or **Folder**
> - **Claude Desktop (Code tab) / Codex:** a **Project** or **Local Folder**
> - **Claude Code CLI / Gemini CLI:** your **Working Directory**

1. **Create AND select a dedicated workspace named for your Works:** Choose a short lowercase slug for your Works — under the preferred `1 : 1 : 1` SOP, **use the same slug as your GitHub Organization** (e.g. if your GitHub org is `acme-labs`, use `acme-labs`; if your Works slug differs from your GitHub org — e.g. Works `einsteinian` on GitHub org `einsteinian-dev` — you'll confirm the GitHub org separately in setup). Create a new empty folder named **`cc-dispatch-<works>`** inside a permanent parent directory (e.g., `~/antiG-projects/cc-dispatch-acme-labs` — **don't leave it in `~/Downloads` or `~/Desktop`**), **and make sure you actually open/select that folder as your active workspace in Antigravity** *(creating a folder in Finder/Terminal does not automatically switch your active Antigravity workspace)*.
2. **Start a new chat session** in that `cc-dispatch-<works>` workspace (rename it **`Works Admin — <works>`** if your tool supports renaming).
3. **Paste this kickoff prompt** into the chat — replace `<works>` **once** on the first line (or leave it as-is and the agent will infer it from your folder name or ask you):

```text
WORKS_SLUG: <works>

Set up this workspace as Works Admin for the Works slug above (if WORKS_SLUG is still "<works>" or blank, infer it from this workspace folder name or ask me for it first): clone https://github.com/2ndcortex-labs/cc-dispatch-works.git into this workspace folder (or run git pull if already cloned; walk me through GitHub sign-in first if needed) and ensure .agents is linked at the workspace root so skills load automatically. Once ready, ask me one simple question before showing any menus:
"Will I be mastering a new Works or taking over an existing Works?" (referencing that Works slug).
- If I say new Works, read .agents/skills/new-works/SKILL.md and guide me step by step (using that slug as the default and confirming it with me).
- If I say existing Works, read .agents/skills/cc-dispatch/SKILL.md and show me the Works Admin options.
Never run a Superintendent shift in this session — if asked to lead a Project or Crew, refuse and tell me to open a separate Superintendent session in this workspace (or on a Supervision-Only machine) following https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md.
```

Use this **Master Works Admin** session for all ongoing Works-level administration. When you are ready to supervise a Project, open a **separate Superintendent chat session** inside this same `cc-dispatch-<works>` workspace (or on a separate Supervision-Only machine) following [`cc-dispatch-super`](https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md).

## Related Guides

- **Works Project Commissioner** *(one-time-per-Gemini MCP + Skill setup)*: https://github.com/2ndcortex-labs/cc-dispatch-commissioners
- **Superintendent (`cc-dispatch-super`):** https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md
