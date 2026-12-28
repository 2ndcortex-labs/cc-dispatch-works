# Roadwork Crew Engagement Guide (Super → Chief)

Use this guide whenever driving a **`🚧 Roadwork`** (`corhub`) Crew. Unlike a `🔧 Utility` crew (where you can give free-form commands directly in `/workspace`), a Roadwork crew runs a strict, structured lifecycle inside `/workspace/corhub/nexus/` led by **Chief** *(short for Crew Chief — the Claude Code session agent)* and its 6 subagent Workers (`reader`, `finder`, `explorer`, `researcher`, `builder`, `reviewer`).

**Golden Rule:** Never fight the Roadwork lifecycle. Engage it natively in **natural Operator voice** using Roadwork's exact commands, shorthand (`O1`, `go with recos`, `confirm`, `activate`, `spec accepted`, `build`), and gates — while silently grounding every answer in your Super-side context (`northstar.md`, `manifesto.md`, `geometry.md`, `BRIEF.md`, `DECISIONS.md`) without ever naming those files to Chief.

---

## Phase 0 — Boot, Startup Checks & `corhub` Init Notes

1. **Launch & 8 Startup Checks (`L1–L8`):**
   - Launch via `cc-launch` in `/workspace/corhub/nexus/`.
   - On every launch (`--resume` included), send an opening message so Chief runs `L1–L8` before answering anything.
   - If `L4 (R2)` pulled changes to `corhub/CLAUDE.md` or `corhub/.claude/`, Chief stops and asks for a restart — simply run `cc-launch` again and send an opening message to re-run `L1–L8`.
   - On existing crews upgrading to newer `corhub`, `L8` automatically refreshes `roadwork/docs/{teachme,facts,settings}.md` (`air: refresh ...`) and may report missing optional keys in `roadwork/config.json` (harmless; report-only).
2. **Handle Once-Per-Init Notes Cleanly (Brand-New Crew):**
   After `L8` completes on a brand-new `nexus-<slug>`, Chief walks through:
   - **Output style note:** Verify `/output-style` reads `Terse bullets`.
   - **Settings note:** Reply `"none for now"` unless `BRIEF.md` / `PLAYBOOK_local.md` specifies `/roadwork-config` overrides (see Phase 0.5).
   - **Target Repository setup (`/corhub-target-repo-setup` — HARD PRE-WORK GATE):**
     - A **Target Repo** *(a.k.a. Claude's `Trusted repo`, auto-synced into user-level `${CLAUDE_CONFIG_DIR}/settings.json` / `~/.claude/settings.json`)* is the read/write Git repository where **all versioned work product** lives — never leave deliverables unversioned in `/workspace` and never mix work product into `nexus-<slug>`.
     - **DO NOT allow build work to start without an assigned Target Repo.** If `BRIEF.md` and Dispatch (`roster-discover.sh --json`) show zero Target Repos seated on this Crew, **STOP immediately** and ask the Operator to assign a Target Repo on Dispatch (**`+ Target`** in the Project's Repos bar → seat this Crew) before running `/corhub-target-repo-setup` or starting Atlas/build work.
     - Once assigned, seat every read/write Target Repo via `/corhub-target-repo-setup` (Chief verifies write access via `git push --dry-run`; widen GitHub FGT via Operator if prompted).
   - **Reference Repository setup (`/corhub-reference-repo-setup`):** Install any read-only Reference Repos listed in `BRIEF.md` (or reply `"none"`).
   - **Remote Control note:** Acknowledge/skip — `cc-launch` already enables `--remote-control` on interactive OAuth crews.

---

## Phase 0.5 — `/roadwork-config` Setup (Before Atlas)

No setting in `nexus/roadwork/config.json` is strictly required, **except** wiring the Works' org-wide **Guidebook Templates** store is recommended on **every** Roadwork Crew stand-up (plus any overrides declared in `BRIEF.md` or `PLAYBOOK_local.md`):

- **Org-wide Guidebook Templates store *(recommended on every Roadwork Crew stand-up)*:**
  - Set the org-wide CC Dispatch Works endpoint URL:
    `/roadwork-config guidebook-templates https://cc-dispatch-works.<domain>/api/guidebook-templates`
  - **Bearer token *(NEVER paste in chat)*:** The public endpoint authenticates strictly via `Authorization: Bearer <GUIDEBOOK_TEMPLATES_TOKEN>` (read-only access to validated `super-docs/guidebooks/<slug>.md` templates only; zero access to Super-side docs). Configure Roadwork's bearer-token setting out-of-band via `config.mjs set-from-env` (same pattern as `notify-token`/`status-token` below, using `SCL_GUIDEBOOK_TEMPLATES_TOKEN` copied into `crew-tooling-<slug>` via `crew-secrets.sh` if the Crew's Roadwork version reads a token key or local synced cache).
  - Verify available templates anytime with `/roadwork-guidebook` (bare call).
  - *(Note: `GET /api/guidebook-templates` supports `?q=<query>`, `?arch=<arch>`, `?section=<name>`, `?include_content=1` / `?format=sync` with `ETag` for local syncing, and `GET /api/guidebook-templates/<slug>?format=raw` for verbatim Markdown.)*
- **Project standards folders:** `/roadwork-config standards-folders <path1> [<path2> ...]` *(paths relative to project root)*.
- **Worker model overrides:** `/roadwork-config subagent-<worker> <family>` *(defaults: `reader`/`explorer`/`researcher` = `sonnet`, `finder` = `haiku`, `builder`/`reviewer` = `opus`; `fable` is reserved for Chief and refused for workers)*.
- **Model cue defaults (recommended on setup):** Configure `/roadwork-config model-heavy opus`, `/roadwork-config model-some sonnet`, `/roadwork-config model-routine sonnet` (tying `some` and `routine` to `sonnet` removes switches between them, leaving clean `opus` ↔ `sonnet` transitions; metered API/OpenRouter crews may optionally set `model-routine haiku`; optional `/roadwork-config task-ratings <skill>=<level> [...]`). Chief then emits directional cues (`switch now`, `step down to <model> for the <k> lower steps offered`, or `stay`) above `O1` *(Chief never switches models itself)*.
- **Token-saving file review (`review-mode` + read-only Preview Viewer):**
  - Roadwork's `review-mode` defaults to **`file`** (when unset in `config.json`), so Chief cites written register paths in `nexus/roadwork/` instead of printing entire authored docs verbatim in chat — leave it unset (never set `review-mode chat` unless explicitly requested).
  - **Never** ask Chief to print existing Roadwork docs (`charter.md`, `atlas.md`, `vision.md`, `spec.md`, `plan.md`, `GATES.md`, `ordering.md`) into chat — always read them directly via `/files` MCP to save Crew output tokens and context window.
  - **Always inspect cited files before accepting:** When Chief returns a `review-mode: file` hand-back (path + 1-line summary after `/roadwork-specplan`, `/roadwork-atlas`, `/roadwork-destination`, `/roadwork-map`, `/roadwork-guidebook`, or a deferring chain), read the written `nexus/roadwork/...` file(s) via `/files` MCP before replying `spec accepted` / `O1` — never rubber-stamp from the 1-line summary.
  - Every Crew's private preview origin renders **all Roadwork Markdown docs read-only** directly from `nexus/roadwork/` at **`https://<slug>-preview.<domain>/__roadwork/<relPath>`** (and index sorted newest-first at `/__roadwork/`, with `config.json` hard-blocked). Attach those links in Operator chat checkpoints (or `request-feedback.sh` when headless) so the human Operator reviews cleanly rendered docs in the browser instead of chat walls.
- **External-wait webhooks to CC Dispatch Works (`notify-url` / `status-url`):** To surface Roadwork `external` waits directly on CC Dispatch Works (with 1-click Operator clearing), configure:
  - `/roadwork-config notify-url https://cc-dispatch-works.<domain>/api/roadwork/notify/<slug>`
  - `/roadwork-config status-url https://cc-dispatch-works.<domain>/api/roadwork/status/<slug>`
- **Secret settings (`notify-token`, `status-token`) — NEVER type in chat:** Roadwork refuses both in conversation. Set them out-of-band in `/workspace/corhub/nexus/` (using the crew's derived worker token so zero shared admin secrets ever touch the crew!) via:
  `CONFIG_KEY=<key> CONFIG_VALUE="$V" node /workspace/corhub/.claude/skills/roadwork-config/scripts/config.mjs set-from-env` (or `set-from-file`), keeping `nexus-<slug>` strictly private.

---

## Phase 1 — Seed the Crew Charter Natively (`/roadwork-charter folder`)

Once `nexus/` is initialized, check via `/files` MCP whether `/workspace/corhub/nexus/roadwork/charter.md` exists. If absent and your crew's `super-docs` folder has a compiled, membrane-pure `charter.md`:

Send this exact native receive invocation via `./scripts/send-and-wait.sh` *(zero interview — Roadwork saves the document byte-for-byte to `nexus/roadwork/charter.md` and commits via `nexus-git`)*:

```text
/roadwork-charter folder
## charter
<exact verbatim contents of super-docs/.../charter.md>
```

> **Membrane check before sending:** Confirm zero mentions of `northstar.md`, `manifesto.md`, `geometry.md`, `super-docs`, `PLAYBOOK_local.md`, `Super`, or `cc-dispatch`. Never write directly into `/workspace/corhub/nexus/` via `/files` MCP.

---

## Phase 2 — First Interactive Step: Make & Validate the Atlas (`/roadwork-atlas`)

An **Atlas** (`atlases/<atlas-slug>/`) is the highest-order container above destinations and holds three Operator documents (`vision.md`, `intent.md`, `architecture.md`) plus `atlas.md`.

1. **Start the interactive Atlas interview (default Super flow):**

   ```text
   /roadwork-atlas <atlas-slug> vision: interview intent: interview architecture: interview
   ```

   *(Use a clean kebab-case `<atlas-slug>` for the major capability or product plane — never reuse a destination slug.)*
2. **Walk Chief's 3 Document Interviews (`vision` → `intent` → `architecture`):**
   - Chief reads `nexus/roadwork/charter.md` first, then asks one structured round per required part:
     - `vision.md`: **the problem**, **the target user**, **the desired future outcome**
     - `intent.md`: **the design principles**, **the trade-offs**, **the explicit non-goals**
     - `architecture.md`: **languages**, **frameworks**, **hosting**, **data layers**, **operational baselines**
   - Answer each round concisely in **natural Operator voice** using `go with recos` or `go with recos except: <overrides>` (grounded in `northstar.md`, `manifesto.md`, `geometry.md`, and `BRIEF.md`).
   - Pause in Operator chat (or `./scripts/request-feedback.sh` when headless) **only** if a question surfaces a genuine decision not settled by `super-docs`.
   - Review each printed document whole and reply **`confirm`** (or request edits before confirming).
3. **Automatic Validation + Scoping & Kind Round (`Q1–Q6`):**
   - After all 3 documents are confirmed, Chief automatically validates all 11 parts, plain contradictions, and boundaries against `roadwork/charter.md`. If any finding appears, resolve it cleanly.
   - Answer the single scoping round (`Q1 One outcome?`, `Q2 One way of working?`, `Q3 One job or several?`, `Q4 Already housed?`, `Q5 Repeating work expected? [Yes/No/not known yet]`, `Q6 Which kind? [project-build, recurring-work, maintenance, dev-ops, audit, accounting, or custom]`) using `go with recos` or `go with recos except: ...`.
   - Chief writes `atlases/<atlas-slug>/` in **`Status: pending`**. *(Nothing can be filed or built under a `pending` atlas yet!)*

---

## Phase 3 — Answer Guidebook Offer & Activate the Atlas

1. **Answer the Guidebook Offer explicitly *(silence is never a skip!)*:**
   - **Check Works Guidebook Templates first:** Your `super-docs.sh hydrate` output already lists every template in `<gh-org>/cc-dispatch-super-docs/guidebooks/` (and `BRIEF.md` notes which ones apply to this Crew). Never answer `skip` blindly or reinvent org standards from scratch when a matching Works template exists!
   - Pull each applicable Works template natively: `/roadwork-guidebook <guidebook-slug> template: <template-name>` (complete Chief's short adaptation interview grounded in `BRIEF.md` / `geometry.md`, confirm, and attach it), **OR**
   - Make a project-specific guidebook from scratch: `/roadwork-guidebook <guidebook-slug> <description>` (hosts, MCPs, coding standards, SOPs, stack), **OR**
   - Name existing held guidebooks: `/roadwork-atlas <atlas-slug> guidebooks <slug> [...]`, **OR**
   - Explicitly skip *(only when genuinely no org or project guidebook applies)*: `/roadwork-atlas <atlas-slug> guidebooks skip`.
2. **Repeating Work Hard Gate (`Q5 = Yes`):**
   - If `Repeating work expected?` was answered `Yes`, Roadwork **refuses** activation until at least one pre-mapped destination naming this atlas is created (`/roadwork-destination <slug> pre-mapped <desc>`), mapped (`/roadwork-map <slug>`), and approved (`/roadwork-destination <slug> approve`).
3. **Default Operator Checkpoint #1 — Before Activating the Atlas:**
   - Run `/roadwork-atlas <atlas-slug> status active` so Chief validates and prints the 6-line activation checklist (`core documents present and validated`, `kind recorded`, `scoping answers recorded`, `folder charter read`, `repeating work defined`, `guidebook offer answered`) and waits for `activate` or `stop`.
   - **Unless `PLAYBOOK_local.md` overrides this gate:** Pause directly in Operator chat (with optional non-blocking `dispatch.sh progress --phase blocked` ping; use `request-feedback.sh --wait` only when headless) summarizing the Atlas (`vision`/`intent`/`architecture` highlights + 6-line checklist + `/__roadwork/` link) and get the Operator's go-ahead before replying **`activate`**.

---

## Phase 4 — Destinations, Maps, Navigation & Group Sanity Check

1. **Propose Destinations from the Atlas:**
   - Send `/roadwork-destination <atlas-slug> propose` (or take offer **`O1`** from the Atlas hand-back).
   - **Default Operator Checkpoint #2 (unless overridden in `PLAYBOOK_local.md`):** Pause directly in Operator chat presenting the proposed destinations and asking the Operator to approve/adjust the breakdown before creating and navigating them.
2. **Create Destinations & Optional Maps:**
   - For each approved destination, run `/roadwork-destination <dest-slug> ...` (interview → `intent.md` + `<dest-slug>.prd.md` + guidebooks drawn on).
   - Where process steps, stack details, or named waypoints add clarity, run `/roadwork-map <dest-slug>`.
3. **Navigate & Sanity Check Before Building:**
   - Run `/roadwork-nav-to-destination <dest-slug>` to cut the destination into `feature/` and `todo/` items + a group sanity todo.
   - Run `/roadwork-navsanity <group>` and resolve any gaps before building any item in the group.

---

## Phase 5 — Ongoing Roadwork Execution Loop (Shift-by-Shift)

1. **Orient & Plan by Level on Shift Start / Resume:**
   - Run **`/roadwork-inventory`** (read-only) to inspect every open Atlas, Destination, waypoint progress, open Work Item, and the **counts-by-level line** (`<n> next steps offered · <a> heavy judgement · <b> some judgement · <c> routine judgement`, with each offer tagged by level).
   - **Plan by level while context is fresh (free switch) or right after `/compact` (cheap switch):** pick a level from the inventory counts, switch Chief once to that level's model, batch that level's steps together (e.g. `some` steps like `ingest`, `tasksplit`, `verify-and-archive` on `sonnet`, or `heavy` steps like `intentify`, `specplan`, `make`, `nav-to-destination` on `opus`), then switch once for the next level.
2. **Use Native Roadwork Shorthand & Chains:**
   - **Offers:** Take any offer from Chief's **latest** reply by sending its number alone (`O1`, `O2`, ...). Older offer numbers expire on the next reply.
   - **Deferring chains (`&&`) & parked questions:** Join independent invocations on one line with ` && ` (e.g. `/roadwork-specplan feature/a && /roadwork-specplan feature/b` or `/roadwork-make feature/a given spec accepted && /roadwork-make feature/b given spec accepted`) to run multiple items in a single `send-and-wait.sh` turn. Chief runs each unit as far as it can without stopping, **parks** approvals (`spec accepted` and Operator review gates `G<n> accepted`), skips units that depend on a parked/failed/held unit, holds interviews to the end (one at a time), and hands back once with an answer-all `O1` chain + `except:` twin. Parked questions persist on disk in `nexus/roadwork/` and re-appear in back offers (9 states, surviving restarts/compactions).
   - **Directional model cue & cache-aware switching:** Chief prints an advisory model-cue line above `O1` with built-in anti-thrashing (**nothing waits on it** — never treat it as a question). Act on its exact verdict:
     - **`switch now`** *(next step asks a higher level — `heavy`: `atlas`, `destination`, `nav-to-destination`, `navsanity`, `subagentifygroup`, `intentify`, `specplan`, `make`, `map`, `guidebook`, `charter`, `audit`, or a per-item raise)* → switch immediately via `/model <family>`.
     - **`step down to <model> for the <k> lower steps offered`** *(a run of 2+ `some`/`routine` steps: `ingest`, `tasksplit`, `verify-and-archive`, `spark`, `intent-insights`, `inventory`, `help`, `config`)* → switch down via `/model <family>` (run `/compact` first or start a fresh session if context is large, since switching breaks the prompt cache) and group/chain those `<k>` lower steps together before switching back up.
     - **`stay` / `stay; one lower step earns no switch`** → stay on the current model.
   - **Interview rounds:** Reply with `go with recos` or `go with recos except: <short-name>: <answer>`.
   - **Plain instructions:** Sending a plain work instruction automatically triggers `/roadwork-ingest` and stops with an interview offer — never expect Chief to jump straight into editing code.
   - **Questions / lookups / reports:** Not work — ask freely without filing anything.
   - **Explicit overrides (rare):** Size is never an exception. Only say *"outside the lifecycle, for this one change"* when genuinely warranted and allowed by `PLAYBOOK_local.md`.
3. **Follow the Exact Per-Item Chain (Autonomous Within Approved Destinations):**
   - `/roadwork-ingest` *(files item, stops)* →
   - `/roadwork-intentify <ref>` *(interview rounds → `confirm`)* →
   - `/roadwork-specplan <ref>` *(writes `spec.md` + `plan.md` + runs multi-reviewer pass → read both files via `/files` MCP against `northstar.md`/`manifesto.md`/`charter.md`, then reply **`spec accepted`** or `/roadwork-make <ref> given spec accepted` — **accepting a spec alone is NOT a go!**)* →
   - `/roadwork-make <ref>` *(or `"build"` — explicit go; runs build under `/unlazy` and `GATES.md`)* →
   - `/roadwork-verify-and-archive <ref>` *(inspect verified gate output & `/workspace/preview/` artifacts, then confirm archive as `shipped`)*.
4. **Default Operator Checkpoint #3 — Target Repo Push:**
   - `corhub` **never** pushes a Target Repo without explicit Operator instruction (`nexus/` pushes happen automatically at task boundaries).
   - **Unless `PLAYBOOK_local.md` explicitly delegates Target Repo push authority:** Pause directly in Operator chat (attaching test/gate results and any `/workspace/preview/` link) before instructing Chief to push the Target Repo.
5. **Feed Durable Org Lessons Back Into Works Guidebook Templates:**
   - Whenever a shift uncovers a reusable cross-project SOP, host setup, MCP quirk, vendor ruling, or coding standard — or whenever Chief writes an outgoing template to `nexus/roadwork/guidebooks/outgoing/<name>.md` via `/roadwork-guidebook convert <slug> to template` — record it in `DECISIONS.md` / `HANDOFF.md` and offer to promote or merge it into `<gh-org>/cc-dispatch-super-docs/guidebooks/` via **`cc-super-guidebook`** (remember: never mention `super-docs` or `cc-super-guidebook` inside prompts sent to Chief!).

---

## Understanding `/unlazy` During `/roadwork-make`

Every `/roadwork-make` build runs under **`unlazy`** (completion-discipline gate ledger). Know its 5 behaviors so you never misread pauses, handoffs, or multi-wave runs:

1. **Gate Ledger (`GATES.md`) & Re-Verification:** Chief copies `plan.md`'s gates into `<item>/GATES.md`, lints them (`gate-lint.mjs`), and proves every runnable gate via digest-bound `CHECK:` / `EXPECT:` commands, 4 refinement passes, and parent `--reverify`. Do not accept a done claim unless `GATES.md` shows all required gates met.
2. **Oracle Approval (`--approve`) & Restarts:** `unlazy` treats `CHECK:` lines as untrusted code and refuses to execute unapproved commands until Chief inspects and approves them (`gate-check.mjs --approve`; subagents never approve oracles). Approvals live under `~/.unlazy/approved` bound to command, `cwd`, and `PATH` — after a container restart or `PATH` change, Chief will re-inspect/re-approve oracles normally.
3. **Three Distinct Stop States (Never Treat as "Done"):**
   - **`ABANDON: <id> <reason>` → `HANDOFF REQUIRED` (exit `1`):** Impossible gates are never silently deleted; abandonment halts as a required handoff, **never** completion. Resolve the blocker or pause in Operator chat for a disposition decision.
   - **`gated: "<date>: G<n> — <reason>"`:** A runnable gate stopped on something **outside the build** (missing tooling secret, unreachable service, Operator-supplied file). First check whether injecting a tooling secret via `./scripts/crew-secrets.sh` or fixing an environment prerequisite unblocks it; otherwise pause in Operator chat.
   - **Manual review gates:** Outcomes no command can verify (e.g., visual UI/UX check via `/workspace/preview/`) pause for explicit review — verify against `northstar.md`/`manifesto.md` or escalate with the preview URL.
4. **Optional Stop Hook Offer (`install-hooks.mjs`):** `unlazy` may offer once to install a Claude Code Stop hook that returns `decision: "block"` while unmet gates remain (with a 6-block progress guard; removable with `--uninstall`; kept untracked alongside `.unlazy/` and `.unlazy-hook-state.json`). If Chief continues working after a Stop-hook block during `/roadwork-make`, that is `unlazy` enforcing completion — not a hang.
5. **Orchestrated Cohort Waves (`.unlazy/<cm-name>/`):** On a Cohortmeister (`feature/cm-...`), `unlazy` fans out per-leaf ledgers (`gates/leaf-<member>.md`) in rolling waves with parent `--reverify`. Expect longer build turns, post 15m Dispatch heartbeats, and do not interrupt Chief mid-wave.

---

## Quick Reference: Super Autonomy vs. Operator Escalation (Default)

| Stage / Event | Default Super Action *(overridable in `PLAYBOOK_local.md`)* |
|---|---|
| `L1–L8` checks, `L4` restart-stop, `/output-style`, init notes | **Autonomous** |
| `/corhub-target-repo-setup` & `/corhub-reference-repo-setup` | **Autonomous** (escalate only if a GitHub FGT needs Operator creation/widening via `/github-auth`) |
| `/roadwork-charter folder` (`## charter` receive) | **Autonomous** (once `charter.md` is finalized in `super-docs`) |
| `/roadwork-atlas` interviews (`vision`, `intent`, `architecture`, `Q1–Q6`, guidebooks) | **Autonomous** using `super-docs` (escalate only on unsettled product/arch ambiguities) |
| **`/roadwork-atlas <slug> status active` (`activate`)** | **Pause in Operator chat** with 6-line checklist & `/__roadwork/` link before typing `activate` |
| **`/roadwork-destination <atlas> propose` breakdown** | **Pause in Operator chat** to confirm destination split before creating/navigating |
| `/roadwork-destination`, `/roadwork-map`, `/roadwork-nav-to-destination`, `/roadwork-navsanity` | **Autonomous** within approved destination list |
| `/roadwork-ingest` → `/roadwork-intentify` → `/roadwork-specplan` → `/roadwork-make` → `/roadwork-verify-and-archive` | **Autonomous** within approved destinations (pause in chat on manifesto conflict, ambiguity, or 2+ failed retries) |
| **`unlazy` stop: `ABANDON` (`HANDOFF REQUIRED`), unresolved `gated:`, or visual manual gate** | **Check tooling secrets (`crew-secrets.sh`) first; otherwise pause in Operator chat** with gate evidence / preview URL |
| **Target Repo `git push`** | **Pause in Operator chat** unless `PLAYBOOK_local.md` explicitly grants push authority |
