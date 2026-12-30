# CC Dispatch Works — Superintendent (`cc-dispatch-super`)

> **Part of CC Dispatch:** See **[`2ndcortex-labs/cc-dispatch`](https://github.com/2ndcortex-labs/cc-dispatch)** for the full system overview, roles, and repository map.

Lightweight, runtime-only workspace for running **Superintendent** sessions in **CC Dispatch Works** (skills, bootloader, and crew-driving scripts — no backend infrastructure or admin credentials).

> System-managed mirror auto-synced from `cc-dispatch-works`. Do not edit this repository directly.

## Same Machine (`cc-dispatch-<works>` Already Exists)

1. Open your **`cc-dispatch-<works>`** workspace in **Antigravity**, **Codex**, or the **Code** tab of the **Claude** app.
2. Start a new chat session and rename it after your **Crew**.
3. Click **`👷 Super`** on that Crew's card in your Works Dashboard to copy its tailored prompt — or paste:

```text
Start a Superintendent session in this workspace. Read templates/super-runtime/AGENTS.md (or AGENTS.md) and guide me step by step to lead Crew "<crew-slug>" (Project "<project-slug>").
```

## Another Machine (Run Superintendents from a Different Machine Than Works Admin)

1. Open **Antigravity**, **Codex**, or the **Code** tab of the **Claude** app and create a new empty workspace named **`cc-dispatch-super`**.
2. Start a new chat session and rename it after your **Crew**.
3. Paste this prompt into the chat:

```text
Set up this workspace as a Superintendent: clone https://github.com/2ndcortex-labs/cc-dispatch-super.git into this project folder (walk me through GitHub sign-in first if needed). Once ready, read AGENTS.md, run ./scripts/super-preflight.sh to walk me through any missing machine setup, and then guide me step by step to lead Crew "<crew-slug>" (Project "<project-slug>").
```

Run **one Superintendent session per Crew (1:1)** — each Super hydrates the shared Project docs plus that Crew's own `BRIEF.md`, `HANDOFF.md`, `PLAYBOOK_local.md`, and `charter.md`, and steers that Crew without colliding with or blocking on other Crews.

## Voice Commissioning

To initiate or review a Project by phone-first voice in Gemini (or Codex/Claude/ChatGPT) alongside your Superintendent session, see **[`cc-dispatch-commissioners`](https://github.com/2ndcortex-labs/cc-dispatch-commissioners#readme)**.
