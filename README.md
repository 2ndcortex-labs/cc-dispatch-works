# CC Dispatch Works (`cc-dispatch-works`)

> **New to CC Dispatch?** Start at **[`2ndcortex-labs/cc-dispatch`](https://github.com/2ndcortex-labs/cc-dispatch)** for the full system overview, 3-plane architecture, component relationships, and implementation roadmap.

Control plane, infrastructure, and **Master Works Admin** skills for standing up and administering a **CC Dispatch Works** — provisioning an isolated Cloudflare Worker + D1 Dispatch Dashboard, a 1:1 Cloudflare AI Gateway (BYOK), a per-Works Google Cloud Secret Manager vault, Cloudflare Access & Tunnels, and containerized Claude Code Crews in a dedicated Railway Workspace.

> **Preferred SOP (`1 : 1 : 1 : 1`):** **1 GitHub Organization → 1 Works → 1 dedicated Railway Workspace → 1 Cloudflare AI Gateway (BYOK)** (plus 1 isolated GCP Secret Manager vault). *(Sharing a single GitHub Org via `SCL_GITHUB_ORG` or a single Cloudflare account via `--multi-works` is also supported while keeping each Works' vault, Railway Workspace, Worker, D1 database, AI Gateway, and Access roster strictly isolated.)*

## Scope of This Repository

This repository owns **Plane 1 — Works Backend Administration** only:
- **Works Stand-Up & Secret Rotation:** Isolated GCP Secret Manager vault (`works-setup-gsm.sh`), auto-creation of `<org>/cc-dispatch-super-docs` and `<org>/cc-dispatch-guidebooks` (`init-works-repos.sh`), and Dashboard + D1 + Access + 1:1 AI Gateway deployment (`deploy-dispatch.sh`).
- **Works Dashboard (`https://<works-host>`):** Live fleet status, Work Orders & Suggestion Box, `🏛️ + Commissioner` launcher, Project Default `🔑 API Keys` (Cloudflare AI Gateway BYOK + 3-Tier Model Assignment for **Chief** and **Workers**), per-Crew `💳 Billing` overrides, Target/Reference repo FGT Vault, and native `👥 Access`.
- **Crew Provisioning & Runtime (`templates/railway-worker`):** Isolated Railway containers (`Roadwork` or `Utility`) with persistent `/workspace` volumes, auto-created `nexus-<crew>` repos, Cloudflare Tunnel `/terminal` & `-preview` endpoints, and masked `/tooling-secrets`.
- **Works Admin Skills (`.agents/skills/`):** Interactive workflows for standing up a new Works (`new-works`), managing an existing Works (`cc-dispatch`), and provisioning Crews (`cc-dispatch-bootstrap`).

*(Never run Superintendent shifts inside a Master Works Admin session — see [`cc-dispatch-super`](https://github.com/2ndcortex-labs/cc-dispatch-super#readme) for Project & Crew supervision.)*

## Getting Started (Master Works Admin)

> **What is a "workspace" called in your desktop tool?**
> - **Antigravity *(preferred)*:** a **Project** *(or workspace folder selected in the composer)*
> - **VS Code / Cursor / Windsurf:** a **Workspace** or **Folder**
> - **Claude Desktop (Code tab) / Codex:** a **Project** or **Local Folder**
> - **Claude Code CLI / Gemini CLI:** your **Working Directory**

1. **Create AND select a dedicated workspace named for your Works:** Choose a short lowercase slug for your Works — under the preferred SOP, **use the same slug as your GitHub Organization** (e.g. if your GitHub org is `acme-labs`, use `acme-labs`; if your Works slug differs from your GitHub org — e.g. Works `einsteinian` on GitHub org `einsteinian-dev` — you'll confirm the GitHub org separately during setup). Create a new empty folder named **`cc-dispatch-<works>`** inside a permanent parent directory (e.g., `~/antiG-projects/cc-dispatch-acme-labs` — **don't leave it in `~/Downloads` or `~/Desktop`**), **and make sure you actually open/select that folder as your active workspace in Antigravity** *(creating a folder in Finder/Terminal does not automatically switch your active Antigravity workspace)*.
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

Use this **Master Works Admin** session for all ongoing Works-level administration. When you are ready to supervise a Crew, click **`👷 Super`** on its Crew card (or open a **separate Superintendent chat session** per Crew inside this same `cc-dispatch-<works>` workspace or on a separate Supervision-Only machine) following [`cc-dispatch-super`](https://github.com/2ndcortex-labs/cc-dispatch-super#readme).

## Related Guides

- **System Overview & Implementation Hub (`cc-dispatch`):** https://github.com/2ndcortex-labs/cc-dispatch
- **Superintendent (`cc-dispatch-super`):** https://github.com/2ndcortex-labs/cc-dispatch-super#readme
- **Works Project Commissioner (`cc-dispatch-commissioners`):** https://github.com/2ndcortex-labs/cc-dispatch-commissioners#readme
- **Organizational Guidebook Templates (`organizational-guidebooks`):** https://github.com/2ndcortex-labs/organizational-guidebooks#readme
