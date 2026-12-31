---
name: cc-super-guidebook
description: Voice-interactive interview skill to create and incrementally evolve Works-level Guidebook Templates inside <gh-org>/cc-dispatch-guidebooks/<slug>.md or mandated Project-level guidebooks inside projects/<project>/guidebooks/<slug>.md. Produces membrane-pure architectural and SOP guidebooks (hosts, MCPs, coding standards, SOPs, best practices, stack, vendors, judgements).
---

# Skill: Guidebook Template Author & Curator (`cc-super-guidebook`)

Create and incrementally evolve **Works-level Guidebook Templates** inside **`<gh-org>/cc-dispatch-guidebooks/<slug>.md`** or **mandated Project-level guidebooks** inside **`projects/<project>/guidebooks/<slug>.md`**.

> **Guidebook Hierarchy:**
> - **Optional Org Template Reference (`SCL_ORG_GUIDEBOOKS_REPO` at the Works level):** Read-only org-wide starting templates (when configured on a Works) that Commissioners and Operators can draw upon when authoring Works or Project guidebooks.
> - **`<gh-org>/cc-dispatch-guidebooks`** *(Works-level templates)*: Reusable architectural and SOP templates for this Works, curated by Commissioners (`upsert_works_guidebook`) and Operators/Supers (`cc-super-guidebook`).
> - **`projects/<project>/guidebooks/<slug>.md`** *(mandated Project-level guidebooks, Commissioner jurisdiction)*: Tailored architectural & SOP mandates for a specific Project — auto-hydrated & enforced by every 1:1 Crew Super and synced read-only to Crews at `/workspace/.project-guidebooks/`.

A **Guidebook** is a reusable building block for architecture and execution — capturing **standards, preferred stack, vendors, human judgements, hosts, MCPs, coding standards per language, SOPs, and best practices**. Because mandated Project guidebooks are synced read-only to Crews, they must stay 100% membrane-pure (zero secrets, zero Super/Commissioner/Dispatch references).

Because knowledge compounds over time, this skill is designed for **both**:
1. **Creating brand-new Guidebook Templates** from scratch or from pasted notes/SOPs (`<new-slug>`), and
2. **Adding to and evolving existing Guidebook Templates over time** (`<existing-slug>`) as new hosts, MCPs, vendor rulings, coding conventions, or Crew shift lessons emerge.

> **Always read and follow** `../cc-super-docs/references/voice-grill-protocol.md` for the 1-question-per-turn, voice-interactive grilling cadence, and read `references/guidebook-template-format.md` for the exact Roadwork fixed form.

---

## When to Use

- The Operator asks to *"create a guidebook"*, *"make a guidebook template"*, *"add to our `<topic>` guidebook"*, *"update our guidebooks"*, or *"capture how we do `<topic>` across projects"*.
- A **Super** finishes a shift (or Chief converts a crew guidebook via `/roadwork-guidebook convert <slug> to template`) and surfaces a durable org-wide SOP, vendor ruling, MCP pattern, host setup, or coding convention worth preserving for future Crews.
- Setting up a new Road Project or Roadwork Crew and discovering that a recurring domain (e.g., `cloudflare-workers`, `typescript-standards`, `github-mcps`, `design-system`, `postgres-ops`) does not yet have a Works-wide guidebook template.

---

## Core Boundaries (Non-Negotiable)

1. **Canonical Works-wide location:** Write strictly to `$(./scripts/super-docs.sh guidebook-path)/<slug>.md` (which maps to `<gh-org>/cc-dispatch-super-docs/guidebooks/<slug>.md`). Never write inside `projects/`, `crews/`, `shared/`, or a Crew's `/workspace/corhub/nexus/`.
2. **Exact kebab-case slug:** Filenames MUST match `^[a-z0-9]+(-[a-z0-9]+)*\.md$` (e.g., `cloudflare-workers.md`, `python-backend.md`, `internal-sops.md`). Never create `*.source.md`, uppercase names, or subdirectories inside `guidebooks/`.
3. **Exact Roadwork Fixed Form (`kind: template`):** Every file MUST pass `./scripts/super-docs.sh guidebook-check <slug>` (which enforces the exact YAML frontmatter `kind: template`, `atlas: ""`, `destination: ""`, `# Guidebook: <Title>`, `**Architectures:**`, exact heading order `## Standards`, optional `## Stack`, `## Vendors`, `## Judgements`, optional item parts strictly between `## Judgements` and `## Sources`, then `## Sources` and `## Changelog`).
4. **Strict Membrane & Org-Generality Purity:** Guidebook Templates cross the membrane into Roadwork Build Systems via `/api/guidebook-templates`. They MUST contain:
   - **Zero Super-side references:** Never mention `super-docs`, `cc-super`, `cc-dispatch`, `northstar.md`, `manifesto.md`, `geometry.md`, `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `DECISIONS.md`, or `Super` / `Superintendent`.
   - **Zero project-specific instance leaks:** No single project's atlas/destination/work-item slugs, local filesystem paths, personal machine paths, or one-off client/account IDs (replace with general phrasing or placeholders).
   - **Zero raw secrets:** Never record API keys, PATs, passwords, cookies, bearer tokens, or private keys (record environment variable / tooling secret *key names* only, e.g. `CLOUDFLARE_API_TOKEN`).
5. **Preserve prior knowledge on updates:** When adding to an existing guidebook over time, NEVER silently delete or rewrite settled sections unless the Operator explicitly says a rule is deprecated or superseded. Merge cleanly into the right section and append a dated `## Changelog` bullet.

---

## Steps

### 1. Ground Yourself in the Existing Library First

Before asking Question 1, load Works env and inspect every existing guidebook template on disk:

```bash
export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
source ./scripts/load-env.sh
./scripts/super-docs.sh guidebook-list
GB_DIR="$(./scripts/super-docs.sh guidebook-path)"
```

Determine which mode fits the Operator's request:
- **Mode A — Create New Template (`<new-slug>`):** Check `guidebook-list` first. If an existing template already covers overlapping territory (e.g., `cloudflare-workers` already exists when the Operator asks about D1), ask in 1 short sentence whether to **add to the existing guidebook** or create a distinct template.
- **Mode B — Evolve / Add to Existing Template (`<existing-slug>`):** Run `./scripts/super-docs.sh guidebook-read <existing-slug>` and read the ENTIRE file before asking Question 1. Never re-ask anything already settled in the file.
- **Mode C — Harvest from Notes / Crew Lesson / Roadwork Outgoing Template:** If the Operator pasted notes, an SOP, a `DECISIONS.md` ruling, or a file from `nexus/roadwork/guidebooks/outgoing/<name>.md`, read it completely first, strip any project-specific paths/names, map what already fits an existing guidebook vs a new one, and interview ONLY on what is missing, ambiguous, or in tension.

---

### 2. Run the Voice-Interactive Grilling Interview

Follow `../cc-super-docs/references/voice-grill-protocol.md` strictly:
- **Strictly ONE focused question per turn** (2–4 spoken sentences max, zero markdown tables or question lists during the interview).
- **Lead with a concrete hypothesis or default** grounded in what you already read/heard.
- **Run the Flip Test** on every standard or best practice: if the opposite sounds absurd (*"write clean code"*, *"test things well"*), push back warmly for the concrete threshold, rule, or trade-off (*"What's the concrete rule a builder can check — e.g., strict TypeScript with zero `any`, or unit tests required on every auth route?"*).
- **Distill messy voice transcripts** into one crisp declarative sentence and confirm before locking in.

#### If Mode A (Creating a New Guidebook Template)

Walk the branches in dependency order, skipping anything already supplied by the Operator:

1. **Identity & Scope (`slug`, `Title`, `Architectures`, `What it covers`):**
   - Confirm the kebab-case `<slug>`, plain-English title, 1-line scope, and which application architectures this fits (or `none` if cross-cutting / non-application, e.g., general Git SOPs or MCP tooling).
2. **Optional Item Parts Selection (1 quick turn):**
   - Propose the subset of Roadwork's standard item parts that fits this topic and let the Operator add or drop any:
     - **`Hosts`** (`## Hosts`) — cloud/hosting targets, DNS, tunnels, preview environments, deploy topology
     - **`MCPs`** (`## MCPs`) — MCP servers, endpoints, transport, allowed tools, auth patterns (secret *names* only)
     - **`Coding standards per language`** (`## Coding standards: <Language>`) — one section per language (e.g., `## Coding standards: TypeScript`, `## Coding standards: Python`)
     - **`SOPs`** (`## SOPs`) — repeatable step-by-step operating procedures (deploys, migrations, incident checks, PR checks)
     - **`Best practices`** (`## Best practices`) — proven org patterns, pitfalls to avoid, gotchas
     - **Custom item part(s)** — any extra `## <Name>` the Operator wants (never colliding with `Standards`, `Stack`, `Vendors`, `Judgements`, `Sources`, `Changelog`).
   - *Rule:* Only chosen items get headings; unchosen items leave no heading at all.
3. **Core Roadwork Parts (1 branch at a time):**
   - **`## Standards`:** Conventions, formats, rules, and thresholds that must hold — **each paired with its reason**.
   - **`## Stack` *(optional)*:** Ask whether this guidebook carries a preferred stack at all. If **no**, omit `## Stack` completely (and set `**Architectures:** none` if it fits no application architecture). If **yes**, capture preferred environments, frameworks, tooling, assets, and services — **with why AND what they are preferred over**.
   - **`## Vendors`:** Providers/platforms used and on what terms (pricing tier, lock-in bounds, fallback stance, compliance/access constraints). If none apply, record `- None — vendor-neutral.`
   - **`## Judgements`:** The non-mechanical calls a human or Chief makes in this field, and on what basis (e.g., *"When to split a Worker vs keep a monolith"*, *"When to add a new dependency vs write 30 lines inline"*).
4. **Chosen Item Parts (1 branch per chosen item):**
   - Grill concretely on each item chosen in Step 2 (exact host topology, exact MCP usage rules, language-specific style/lint rules, numbered SOP steps, concrete gotchas).
5. **Sources (`## Sources`):**
   - Capture where the knowledge comes from (official docs, internal specs, lived production incidents, key people/teams) so downstream Roadwork maps can go further.

#### If Mode B (Adding To / Evolving an Existing Guidebook Template)

1. Give a **2–3 sentence spoken summary** of what `<slug>.md` currently covers and which sections exist.
2. Ask **what is being added, tightened, or retired** (if not already stated).
3. Interview **only on the delta** — one question per turn:
   - Clarify exact rules, reasons, edge cases, and whether any new optional item part (e.g., `## MCPs`, `## SOPs`, `## Coding standards: <Lang>`) should be added between `## Judgements` and `## Sources`.
   - Flag any **conflict or overlap** with existing bullets in `<slug>.md` and ask whether to **replace, refine, or keep both** with a clearer boundary.
   - Check whether `**Architectures:**` or the opening scope paragraph needs a tweak to reflect the expansion.

---

### 3. Spoken Recap Checkpoint (Before Writing)

Once all open questions are settled:
1. Give a concise **spoken recap** (4–6 plain sentences): `<slug>`, target file `guidebooks/<slug>.md`, new or updated sections, and the headline rules locked in.
2. Ask: *"Does that capture it cleanly — ready for me to write, validate, and save `guidebooks/<slug>.md`?"*
3. **Do not write the file until the Operator confirms.**

---

### 4. Draft, Validate (`guidebook-check`) & Save (`guidebook-save`)

1. Write the complete file to `"${GB_DIR}/<slug>.md"` following `references/guidebook-template-format.md` **verbatim**:
   - Header block:
     ```yaml
     ---
     kind: template
     atlas: ""
     destination: ""
     ---
     ```
   - Immediate next line (no blank line!): `# Guidebook: <Title>`
   - Status line: `_Guidebook template, made <YYYY-MM-DD>; open until retired._` *(preserve the original made date on updates!)*
   - `**Architectures:** <words or none>`
   - Scope paragraph (1 line + optional bullets)
   - Required & optional sections in **exact Roadwork order**:
     1. `## Standards`
     2. `## Stack` *(optional — omit heading entirely if no stack)*
     3. `## Vendors`
     4. `## Judgements`
     5. `## <Chosen item part 1>`, `## <Chosen item part 2>`, ... *(strictly between `## Judgements` and `## Sources`)*
     6. `## Sources`
     7. `## Changelog`
        - On create: `- <YYYY-MM-DD>: made.`
        - On update: keep all prior lines untouched and append `- <YYYY-MM-DD>: <concise summary of what was added/changed>.`
2. Run the built-in Roadwork form, membrane, and secret validator:

   ```bash
   ./scripts/super-docs.sh guidebook-check "<slug>"
   ```

   - If `guidebook-check` reports any fault (bad heading order, missing header key, Super-side membrane leak, raw secret), fix the draft, tell the Operator what changed, and re-confirm before saving.
3. Commit and push to `<gh-org>/cc-dispatch-super-docs`:

   ```bash
   ./scripts/super-docs.sh guidebook-save "<slug>" "<concise summary, e.g. Create cloudflare-workers template or Add D1 migration SOP>"
   ```

4. Confirm to the Operator briefly:
   - Saved & pushed at `guidebooks/<slug>.md` in `<gh-org>/cc-dispatch-super-docs`.
   - Live immediately on the Works org-wide template store (`https://cc-dispatch-works.<domain>/api/guidebook-templates`) for every Roadwork Crew configured with `/roadwork-config guidebook-templates`.
   - Ask if they want to add to another guidebook, create a second one, or mention which active Roadwork Crews should pull this template on their next shift.

---

## Gotchas

- **Putting an item part before `## Judgements` or after `## Sources`:** Roadwork's `templates.mjs` and `guidebooks.mjs` strictly reject any extra `##` heading outside the window between `## Judgements` and `## Sources`. Always run `guidebook-check` before saving.
- **Blank line between closing `---` and `# Guidebook:`:** Roadwork's `guidebooks.mjs` requires the **very first line** after closing `---` to start with `# Guidebook: `. Zero blank lines between `---` and `# Guidebook: `.
- **Leaking project-specific names or Super-side docs:** A template is served to Roadwork Crews via `/api/guidebook-templates`. Never name `super-docs`, `PLAYBOOK_local.md`, `northstar.md`, `Super`, or one specific project's private slugs/accounts inside the template.
- **Platitude bullets:** *"Follow security best practices"* helps nobody. Always capture the concrete standard, threshold, tool, or judgement call AND its reason.
- **Creating duplicate overlapping guidebooks:** Always run `guidebook-list` first — a curated set of 5–12 rich, living guidebooks beats 40 fragmented micro-files.
