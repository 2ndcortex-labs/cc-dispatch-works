# cc-super

Lightweight, read-only runtime workspace for **Super** (Superintendent) sessions (**Antigravity**, **Codex**, or **Claude Code**) that stand up **Projects** (`northstar.md`, `manifesto.md`, `geometry.md`), configure per-Crew **Charters**, **Super-side context**, and **tooling secret stores**, and lead isolated Railway Claude Code **Crews** (`🚧 Roadwork` or `🔧 Utility`) across a **Works**.

> **Do not edit this repository directly.** It is automatically synced from `2ndcortex-labs/labs-cc-dispatch`.

## Quick Start

1. Clone this repo once on your machine (open in **Antigravity**, **Codex**, or **Claude Code** — `CLAUDE.md` imports `AGENTS.md` and `.claude/skills` symlinks to `.agents/skills`).
2. Run preflight once on a fresh machine:
   ```bash
   ./scripts/super-preflight.sh --works <works> --gcp-project <gcp-project-id> --slug <crew-slug>
   ```
3. Choose how you want to start:
   - **Phone-first Project / Crew stand-up *(recommended)*:**
     1. Talk through your Project/Crew in your **Super Stand-Up** Gemini Live Gem → type **`generate bundle`** → tap **Copy** → tap your **`https://cc-dispatch.<domain>/import`** link → **Paste** → **Save**.
     2. *(If Dispatch is read-only and staged to D1, pull it here with `./scripts/super-docs.sh pull-staged`.)*
     3. Provision the Crew(s) (`./scripts/project-factory.sh --works <works> provision <project>` from `labs-cc-dispatch`, or **`+ New Crew`** on Dispatch), then start leading below.
   - **Stand up a Project directly in chat:**
     > `Let's stand up project <project-slug> — grill me through northstar, manifesto, and geometry.`
   - **Stand up a Crew directly in chat:**
     > `Set up super-docs and tooling secrets for crew <crew-slug> under project <project-slug>.`
   - **Lead an existing Crew:**
     > `Super, take the lead on <crew-slug>.`

The Super automatically checks whether you are in **Project stand-up (Mode A)**, **Crew stand-up (Mode B)**, or **Shift resume (Mode C)**, hydrates `<works>/super-docs` (`shared/PLAYBOOK.md`, parent `projects/<project>/` docs, and the crew's isolated folder), verifies Dispatch work orders and live crew status, and reports readiness before sending anything to Claude Code.
