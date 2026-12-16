# CC Dispatch Works

Control plane and infrastructure for **CC Dispatch Works** — an isolated multi-Crew AI engineering system that coordinates containerized Claude Code **Crews** (`Roadwork` and `Utility`) behind Cloudflare Access & Tunnels, a Cloudflare Workers + D1 Dispatch Dashboard, per-Works Google Cloud Secret Manager vaults, and dedicated Railway Workspaces (`1 Railway Workspace = 1 Works`).

> **Preferred SOP (`1 : 1 : 1`):** **1 GitHub Organization → 1 Works → 1 dedicated Railway Workspace** (plus 1 isolated GCP Secret Manager vault). *(Sharing a single GitHub Org via `SCL_GITHUB_ORG` or a single Cloudflare account via `--multi-works` is also supported when needed, while keeping each Works' GSM vault, Railway Workspace, Worker, D1 database, and Access roster strictly isolated.)*

## Architecture (Three Planes)

CC Dispatch Works separates backend administration, live project operations, and phone-first commissioning into three distinct planes:

1. **Works (Backend Admin)** *(this repository)* — Stand up an isolated Works (GCP Secret Manager vault, dedicated Railway Workspace, Cloudflare Access & domain, Dispatch Dashboard + D1 Orderbook) and provision, bill, and manage isolated Crews.
2. **Superintendent (Project & Crew Operations)** — Orchestrate a Project and all of its Crews from Antigravity, Codex, or the Claude Desktop app (one Superintendent session per Project).
3. **Works Project Commissioner (Phone-First Voice & Text — 1:1 per Project)** — There is a **1:1 relationship between each Works Project and its Commissioner** (one ongoing Commissioner thread & scoped `su_...` session link per Project, from initial brainstorming/commissioning through Day 30+ reviews and guidebook updates) in Gemini, Claude, or ChatGPT. Uses two distinct MCP connectors:
   - **`Works Project Commissioner Specs MCP`** (`https://commissioner.cc-dispatch.app/mcp`) — added **once per Gemini / Claude / ChatGPT account (NOT per Works, NOT per Project)** alongside the `/works-project-commissioner` Skill.
   - **`Works Project MCP (<works>)`** (`https://<works-host>/mcp/project`) — optional, added **once per deployed Works** for live read/write Project context, doc commits, and Work Orders (secured per call by that Project's dedicated 1-year, revocable `su_...` session prompt minted from **`🏛️ + Commissioner`** / **`🏛️ Commissioner`** on the Dashboard).

## Getting Started (Works Admin)

> **What is a "workspace" called in your tool?**
> Depending on the environment you use, your local workspace folder may be called:
> - **Antigravity:** a **Project** *(or workspace folder selected in the composer)*
> - **VS Code / Cursor / Windsurf:** a **Workspace** or **Folder**
> - **Claude Desktop (Code tab) / Codex:** a **Project** or **Local Folder**
> - **Claude Code CLI / Gemini CLI:** your **Working Directory**

1. **Create / open a dedicated workspace named for your Works:** Choose a short lowercase slug for your Works (e.g. `acme`, `2cl`, `client-alpha`) and create/open a new empty workspace folder named **`cc-dispatch-<works>`** (for example, `cc-dispatch-acme`). Naming the workspace after your Works keeps multiple Works cleanly separated.
2. **Start a new chat session** in that `cc-dispatch-<works>` workspace (rename the chat **`Works Admin — <works>`** if your tool supports renaming).
3. **Paste this kickoff prompt** into the chat (replacing `<works>` with your Works slug):

```text
Set up this workspace as Works Admin for the "<works>" Works: clone https://github.com/2ndcortex-labs/cc-dispatch-works.git into this workspace folder (if not already cloned; walk me through GitHub sign-in first if needed) and ensure .agents is linked at the workspace root so skills load automatically. Once ready:
- If I am standing up a brand-new Works, read .agents/skills/new-works/SKILL.md and guide me step by step.
- If this Works is already deployed, read .agents/skills/cc-dispatch/SKILL.md and show me the Works Admin options.
Never run a Superintendent shift in this session — if asked to lead a Project or Crew, refuse and tell me to open a separate Superintendent session following https://github.com/2ndcortex-labs/cc-super/blob/main/README.md.
```

You will administer your `<works>` backend from this **Works Admin** session on an ongoing basis. Do not run Superintendent sessions here — each Project's Superintendent runs in its own separate session following [`cc-super`](https://github.com/2ndcortex-labs/cc-super/blob/main/README.md).

## Related Guides

- **Works Project Commissioner** *(one-time-per-Gemini MCP + Skill setup)*: https://github.com/2ndcortex-labs/commissioner
- **Superintendent (`cc-super`):** https://github.com/2ndcortex-labs/cc-super/blob/main/README.md
