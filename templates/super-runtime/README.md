# CC Dispatch Works — Superintendent (`cc-dispatch-super`)

> **Part of CC Dispatch:** See **[`2ndcortex-labs/cc-dispatch`](https://github.com/2ndcortex-labs/cc-dispatch)** for the full system overview, roles, and repository map.

Lightweight, runtime-only workspace for running **Superintendent** sessions in **CC Dispatch Works** (skills, bootloader, and crew-driving scripts — no backend infrastructure or admin credentials).

> System-managed mirror auto-synced from `cc-dispatch-works`. Do not edit this repository directly.

## Same Machine (`CC Dispatch Works` Already Exists)

1. Open your **CC Dispatch Works** project in **Antigravity**, **Codex**, or the **Code** tab of the **Claude** app.
2. Start a new chat session and rename it after your Project.
3. Paste this prompt into the chat:

```text
Start a Superintendent session in this project. Read templates/super-runtime/AGENTS.md (or AGENTS.md) and guide me step by step to set up or lead a Project and its Crews.
```

## Another Machine (Run Superintendents from a Different Machine Than Works Admin)

1. Open **Antigravity**, **Codex**, or the **Code** tab of the **Claude** app and create a new empty project named **CC Dispatch Works**.
2. Start a new chat session and rename it after your Project.
3. Paste this prompt into the chat:

```text
Set up this workspace as a Superintendent: clone https://github.com/2ndcortex-labs/cc-dispatch-super.git into this project folder (walk me through GitHub sign-in first if needed). Once ready, read AGENTS.md, run ./scripts/super-preflight.sh to walk me through any missing machine setup, and then guide me step by step to set up or lead a Project and its Crews.
```

Run one Superintendent session per Project inside **CC Dispatch Works** — that session orchestrates all of the Project's Crews.

## Voice Commissioning

To initiate or review a Project by phone-first voice in Gemini (or Codex/Claude/ChatGPT) alongside your Superintendent session, see **[`cc-dispatch-commissioners`](https://github.com/2ndcortex-labs/cc-dispatch-commissioners#readme)**.
