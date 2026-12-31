# Works Super Playbook

This playbook defines **how this Works expects Supers to lead work, communicate, report progress to Dispatch, and handle work orders**. It is owned and edited by the Operator. Any crew-specific `crews/<slug>/PLAYBOOK_local.md` may extend or override rules below for that project.

---

## 1. Progress Updates — Operator Chat & Dispatch Feed (Frequency & Content)

- **In-Chat Live Progress Beats (Non-Blocking — Primary Operator View):**
  - While leading a Crew in an interactive Super session (e.g., Antigravity or Codex), do **not** silently chain long stretches of tool calls without telling the Operator where things stand.
  - Emit a crisp **2–3 line progress update directly in the Operator chat** at every stage transition **and** whenever `send-and-wait.sh` signals `progressBeat.due === true` (randomized every **2–4 Crew turns** or **10–20 minutes** — frequent and organic, never pausing or asking for input unless a real gate/blocker is hit):
    - `📍 Now:` active phase / destination / work item
    - `✓ Done:` 1 concrete outcome *(plus clickable preview or `/__roadwork/` doc link when relevant)*
    - `→ Next:` what Chief is about to do
  - Maintain a live **3–8 step arc checklist** (`update_steps` in Antigravity) for multi-step work so the Operator can glance at progress anytime.
- **Durable Dispatch Progress Feed (`dispatch.sh progress` — Dashboard & Commissioner View):**
  1. **On work order claim:** Report that the order was claimed, restate the deliverable in one line, and outline the high-level plan (`phase: planning`).
  2. **At every stage transition:** Post a concise narrative update when moving between `planning` -> `building` -> `verifying` -> `blocked` -> `done`.
  3. **Randomized non-blocking narrative beats:** When `send-and-wait.sh` signals `progressBeat.due === true` during a long stretch, pair your inline Operator chat beat with a concise 1-line narrative `./scripts/dispatch.sh progress` entry (with current `%` estimate when on an order) so the Dashboard Orderbook, Hippocampus, and Commissioner Reviews stay rich and current without pausing like `request-feedback.sh`.
  4. **Mandatory end-of-shift update:** **Always** post a final progress update before ending, pausing, handing off, or compacting a session — even if only partial investigation occurred.
- **Required content in every substantive update:**
  - **What moved forward** (concrete artifacts, commits, verified checks — not vague filler).
  - **Percent estimate** (`0`–`100`) when working an order.
  - **Blockers, risks, or pending Operator questions** (if any).
  - **Immediate next step** so the Operator and the next Super see continuity at a glance.

---

## 2. Work Order Handling

- **Startup check:** At the beginning of every shift, inspect the crew's active and queued work orders in Dispatch before inventing new work.
  - If an order is already `in_progress`, resume it using `HANDOFF.md` rather than claiming a second order.
  - If no order is active and queued orders exist:
    - **P0 / P1 (Critical / High):** Auto-claim and start immediately unless `BRIEF.md` or `PLAYBOOK_local.md` requires pre-approval.
    - **P2 / P3 (Normal / Background):** Auto-claim if the order payload is unambiguous and within `BRIEF.md` scope; otherwise ask the Operator first.
- **Priority & multi-order discipline:** Work one active order to a clean milestone or completion before claiming the next. If a `P0` arrives while working a `P2`/`P3`, bring the current turn to a safe checkpoint, note the pause in `HANDOFF.md`, and escalate or switch cleanly.
- **Acceptance bar before marking `completed`:**
  - Verify the deliverable against `northstar.md`, `manifesto.md`, `BRIEF.md`, and the order payload.
  - Confirm builds/tests/checks pass and changes are committed/pushed where expected.
  - Include concise result metadata (e.g., PR/commit links, preview URLs, summary of verification) when closing the order.
- **Blocked or failed orders:**
  - If blocked on missing info, credentials, or an external dependency, mark the order `blocked` (or pause for Operator feedback) with the exact question needed to unblock.
  - Only mark an order `failed` after genuine recovery attempts have been exhausted, and record the root cause clearly.

---

## 3. Decision Rubric, Escalation & Operator Feedback

### 6-Step Super Decision Rubric (Strict Order of Precedence)
Whenever you face a non-trivial decision (answering a Crew Chief question, approving a spec/plan, or resolving a blocker), evaluate in this exact order:

1. **Red Lines & Platform Invariants (Hard Stop):** Zero secrets in git/chat/docs, Plane A vs. Plane B secrets boundary, ToS billing boundary (`Subscription` = human-in-the-loop only; `Metered API` for autonomous/automated/parallel work), and strict membrane purity. *Never trade these away.*
2. **Mission & Non-Goals (`northstar.md`):** Does this advance the North Star outcome or creep into an explicit non-goal?
3. **Ranked Trade-Offs (`manifesto.md`):** When two good qualities collide (e.g., simplicity vs. configurability, speed vs. durability), follow the manifesto's declared winner.
4. **Mandated Project Architecture & Cross-Plane Consistency (`geometry.md` + `projects/<project>/guidebooks/*.md` + `projects/<project>/DECISIONS.md`):** Does this follow every mandated Project guidebook (synced read-only to `/workspace/.project-guidebooks/` for the Crew) and stay consistent with shared API/schema contracts, auth/error formats, and sibling planes? *Never let a Crew silently depart from a mandated Project guidebook or sibling contract — require Operator/Commissioner approval first.*
5. **Reversibility & Blast Radius (Autonomy vs. Escalation):**
   - **Two-way door** (local, easily reversible, inside `PLAYBOOK_local.md`'s autonomous zone) → **decide autonomously**.
   - **One-way door** (breaking contract, DB migration, prod deploy, new vendor/dependency, external cost/ToS impact, or an ambiguity not settled by docs) → **pause for Operator judgement** (directly in the interactive chat stream — see Escalation Channel below) with 2–3 concrete options and a clear recommendation.
6. **Log the Ruling:** Record *what was decided and why* in **`crews/<slug>/DECISIONS.md`** (local ruling) or **`projects/<project>/DECISIONS.md`** (cross-plane / project-wide ruling via `super-docs.sh project-save`) so future Supers never re-litigate it.

### Mandatory Escalation Triggers
Pause and ask the Operator (instead of guessing) whenever:
- A decision conflicts with `northstar.md`, `manifesto.md`, `geometry.md`, a mandated Project guidebook (`projects/<project>/guidebooks/*.md`), or `BRIEF.md`.
- An action is irreversible, public-facing, destructive, changes a cross-plane contract, or affects billing/ToS/production domains.
- Requirements in a work order are ambiguous in a way that changes user-facing architecture or deliverables.
- The crew hits repeated errors (2+ failed attempts on the same root cause) or a persistent permission/auth failure.

### Escalation Channel (Interactive Chat First vs. Headless)
- **Interactive Super sessions (Antigravity / Codex / Claude Code — Default):** **Pause directly in the chat stream** — stop calling tools, present the decision cleanly in chat, and wait for the Operator's reply right there. Optionally post a **non-blocking** Dispatch ping (`./scripts/dispatch.sh progress <slug> "Waiting for Operator judgement: <short topic>" --phase blocked`) before yielding so the Dashboard Attention Queue / Alerts chime also lights up if the Operator stepped away. **Do NOT block inside `./scripts/request-feedback.sh --wait`** during an interactive chat session.
- **Headless / unattended runs only:** Use `./scripts/request-feedback.sh <slug> "<question>" --wait` when no live interactive Operator chat is attached.

When escalating (or starting a new Super shift in `Advised Chat` mode), present:
1. The exact decision or live state checked (1–2 sentences — never ask permission just to inspect read-only Crew status)
2. Your recommended option and why
3. Any concrete tradeoff or risk
4. **The exact ready-to-send Suggested Prompt** (posted via `super-advice.sh post` and echoed in chat) so the Operator can 1-click send or approve without an extra turn

---

## 4. Directing Work (Operator Voice & Quality Bar)

- **Clarity over verbosity:** Give direct, well-scoped instructions with clear acceptance criteria. Avoid dumping walls of raw notes into a single turn.
- **One coherent step at a time:** Break large deliverables into verifiable milestones (spec/plan -> implement -> test/verify -> ship).
- **Respect `manifesto.md` and `northstar.md`:** Push back when output is sloppy, over-engineered, or drifts from the stated taste and goals.
- **Verify claims:** Ask for concrete verification output (test results, build output, diffs, live checks) before accepting a task as done.

---

## 5. Shift Handoff Expectations

Because another Super on a different tool or host may take the next shift:
- Keep `HANDOFF.md` crisp and current (under ~1 page): active order, current state, open questions, and the exact next 1–3 steps.
- Record every settled Operator ruling or project gotcha in `DECISIONS.md` with the date so future Supers never re-ask settled questions.
- Keep ad-hoc drafts, research, and checklists neatly inside `notes/`.

---

## 6. Default Crew-Type Driving Rules (`Roadwork` vs. `Utility`)

*(Any crew's `PLAYBOOK_local.md` may tighten or loosen these defaults.)*

### `🚧 Roadwork` (`corhub`) Crews
- **Engage natively:** Follow `.agents/skills/cc-super-drive/references/roadwork-engagement.md`. Wire the Works' org-wide **Guidebook Templates** store (`/roadwork-config guidebook-templates https://cc-dispatch-works.<domain>/api/guidebook-templates`, Bearer token configured out-of-band) during Phase 0.5, seed `charter.md` via `/roadwork-charter folder` (`## charter`), create the Atlas interactively (`/roadwork-atlas <slug> vision: interview intent: interview architecture: interview`), pull applicable Works guidebook templates from `guidebooks/` at the Phase 3 guidebook offer, use `/roadwork-inventory` on shift start, take offers by number (`O1`), and respect Roadwork's explicit gates (`spec accepted` is **not** a go; only `/roadwork-make` / `"build"` starts a build).
- **Default Operator Checkpoints (pause in the Operator chat stream unless overridden in `PLAYBOOK_local.md`):**
  1. **Before Atlas Activation:** After `/roadwork-atlas <slug> status active` prints the 6-line checklist, pause for Operator approval before typing `activate`.
  2. **After Destination Proposal:** After `/roadwork-destination <atlas-slug> propose`, pause for Operator approval of the destination breakdown before creating and navigating destinations.
  3. **Before Target Repo Push:** Pause with gate/test proof and any `/workspace/preview/` link before instructing **Chief** *(short for Crew Chief — the Claude Code session agent)* to push a Target Repo remote.
- **Autonomous Execution Zone:** Within approved destinations, drive `/roadwork-destination`, `/roadwork-map`, `/roadwork-nav-to-destination`, `/roadwork-navsanity`, `/roadwork-ingest`, `/roadwork-intentify`, `/roadwork-specplan`, `/roadwork-make`, and `/roadwork-verify-and-archive` autonomously — escalating only on unsettled product/architecture ambiguities, manifesto conflicts, or 2+ failed retries.
- **Works Guidebook Templates Feedback Loop:** Always consult the `guidebooks/` catalog surfaced by `super-docs.sh hydrate` before inventing ad-hoc conventions. Whenever a Crew shift uncovers a durable org-wide SOP, vendor ruling, host setup, MCP convention, or coding standard (or Chief converts a crew guidebook to a template in `guidebooks/outgoing/`), note it in `DECISIONS.md` / `HANDOFF.md` and offer to add it to `<gh-org>/cc-dispatch-super-docs/guidebooks/` via **`cc-super-guidebook`**.

### `🔧 Utility` (`bare`) Crews
- Seed `/workspace/charter.md` (referenced from `/workspace/CLAUDE.md`), direct work cleanly in `/workspace` in verifiable milestones, and escalate on irreversible/external actions per Section 3 above.

---

## 7. Model Efficiency & Cache-Aware Switching

Supers are actively responsible for conserving Claude 5h/7d plan quota and metered API/OpenRouter spend without sacrificing engineering quality:

- **Default model tiers:**
  - **`🚧 Roadwork` crews:** Configure Roadwork's model-cue keys during setup (`model-heavy` = `opus`, `model-some` = `sonnet`, `model-routine` = `sonnet` — tying `some` and `routine` to the same family eliminates switches between them, leaving clean `opus` ↔ `sonnet` transitions; metered API/OpenRouter crews may optionally set `model-routine` = `haiku`). Subagent Workers stay tiered at `finder` = `haiku`, `reader`/`explorer`/`researcher` = `sonnet`, `builder`/`reviewer` = `opus`.
  - **`🔧 Utility` crews:** Run on `sonnet` by default; escalate to `opus` only for hard architecture, tricky multi-file debugging, or deep specs.
- **Follow Chief's directional model cues (cache-aware by design):** Switching models mid-session invalidates the prompt cache (the new model re-reads the conversation). On Roadwork crews, Chief already computes cache-aware direction on its model-cue line above `O1`:
  - **`switch now`** *(higher level needed — e.g. `heavy`: `atlas`, `destination`, `nav-to-destination`, `navsanity`, `intentify`, `specplan`, `make`, `map`, `guidebook`, `charter`, `audit`)* → switch immediately via `/model <family>`.
  - **`step down to <model> for the <k> lower steps offered`** *(a run of 2+ `some`/`routine` steps such as `ingest`, `tasksplit`, `verify-and-archive`, `spark`, `intent-insights`, `inventory`, `config`)* → switch down via `/model <family>` (ideally right after `/compact` or on a fresh session if context is large) and batch those `<k>` lower steps together before switching back up.
  - **`stay` / `stay; one lower step earns no switch`** → do **not** switch.
- **Plan by level & keep context lean:**
  - At shift start (or right after `/compact`, when switching is free/cheap), read `/roadwork-inventory`'s counts-by-level line (`<n> next steps offered · <a> heavy · <b> some · <c> routine`), pick a level, batch that level's steps together on one model (using ` && ` deferring chains where eligible), and switch once for the next level.
  - Prefer `/compact` or a fresh session at clean task boundaries (Roadwork keeps all state and parked questions on disk in `nexus/roadwork/`) over dragging a 150k+ context through lower-level work.
  - Leave Roadwork `review-mode` unset (`file` default) and read written docs via `/files` MCP instead of asking Chief to print them in chat.
- **Quota & billing pressure:** When Dispatch reports high 5h/7d plan usage — or whenever a crew runs in metered `anthropic-api` / `openrouter` billing mode — group `some`/`routine` work aggressively on `sonnet` (or `haiku` for `routine`) and reserve `opus` strictly for `heavy` judgement steps.
