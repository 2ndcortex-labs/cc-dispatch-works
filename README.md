# CC Dispatch Works

Control plane and infrastructure for **CC Dispatch Works** — an isolated multi-Crew AI engineering system that coordinates containerized Claude Code **Crews** (`Roadwork` and `Utility`) behind Cloudflare Access & Tunnels, a Cloudflare Workers + D1 Dispatch board, and per-Works Google Cloud Secret Manager vaults.

## Architecture (Three Planes)

CC Dispatch Works separates backend administration, live operations, and voice stand-up into three distinct planes:

1. **Works (Backend Admin)** *(this repository)* — Stand up an isolated Works (secret vault, domain, Dispatch board) and provision, bill, and manage isolated Crews.
2. **Superintendent (Project & Crew Operations)** — Orchestrate a Project and all of its Crews from Antigravity, Codex, or the Claude desktop app (one Superintendent session per Project).
3. **Voice Stand-Up (Phone-First)** — Stand up a new Project or Crew by voice in Gemini, ChatGPT, or Claude and export the Markdown doc bundle straight into Dispatch `/import`.

## Getting Started (Works Admin)

1. Open **Antigravity**, **Codex**, or the **Code** tab of the **Claude** app and create a new empty project named **CC Dispatch Works**.
2. Start a new chat session in that project and rename it **Works Admin**.
3. Paste this prompt into the chat:

```text
Set up this workspace as Works Admin: clone https://github.com/2ndcortex-labs/cc-dispatch-works.git into this project folder (if not already cloned; walk me through GitHub sign-in first if needed). Once ready, read .agents/skills/cc-dispatch/SKILL.md and guide me step by step. Never run a Superintendent shift in this session — if asked to lead a Project or Crew, refuse and tell me to open a separate chat session in this project instead and follow https://github.com/2ndcortex-labs/cc-super/blob/main/README.md.
```

You will administer your entire Works backend using this **Works Admin** session on an ongoing basis. Do not run Superintendent sessions here — each Project's Superintendent runs in its own separate session in the **CC Dispatch Works** project you just set up.

## Related READMEs

- **Superintendent (`cc-super`):** https://github.com/2ndcortex-labs/cc-super/blob/main/README.md
- **Voice Stand-Up:** https://github.com/2ndcortex-labs/cc-super/tree/main/voice-standup
