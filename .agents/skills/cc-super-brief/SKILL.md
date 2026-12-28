---
name: cc-super-brief
description: Voice-interactive grilling skill to create or revise a crew's Super-side BRIEF.md (and optional notes/*.md specs) inside <gh-org>/cc-dispatch-super-docs/projects/<project>/crews/<crew-slug>/ (or standalone crews/<slug>/). Captures concrete per-crew operational reality — Crew Type (Roadwork vs Utility), repositories, environments, current horizon, tooling secret key names, and hard constraints — strictly separated from timeless manifesto philosophy, Build-System charter, and playbook policing.
---

# Skill: Super Crew Context Brief (`cc-super-brief`)

Create and evolve the **Super-side per-crew context (`BRIEF.md` and optional `notes/*.md`)** inside **`<gh-org>/cc-dispatch-super-docs/projects/<project>/crews/<crew-slug>/`** (or standalone `crews/<slug>/`). While `northstar.md`, `manifesto.md`, and `geometry.md` govern the Project and `charter.md` seeds the Build System, `BRIEF.md` gives every ephemeral **Super** immediate concrete grounding on *what exists right now for this specific Crew, where its repos and live environments are, what tooling secret keys it requires, and what the current horizon is* — and is the living Super-side context you update whenever upstream project docs evolve.

> **Always read and follow** `../cc-super-docs/references/standup-constitution.md` (single source of truth for Plane A/B secrets boundary & `BRIEF.md` spec) and `../cc-super-docs/references/voice-grill-protocol.md` (1-question-per-turn, voice-interactive grilling cadence).

---

## When to Use

- After `cc-super-charter` (**Stage 3** of `cc-super-docs`) so Super-side operational facts build cleanly on the resolved `northstar.md`, `manifesto.md`, `geometry.md`, and `charter.md`.
- Whenever a Crew's repositories, live URLs, environments, current phase, external constraints, or upstream Project context (`northstar.md`/`manifesto.md`/`geometry.md`) change materially — **update Super-side `BRIEF.md` here rather than silently overwriting the Crew's seeded `charter.md`**.
- Invoked directly by the Operator to scope or refresh `BRIEF.md` for `<crew-slug>`.

---

## Core Boundaries (Non-Negotiable)

1. **Canonical `super-docs` location:** Write strictly to `$(./scripts/super-docs.sh [--project <project>] path <crew-slug>)/BRIEF.md` (and optional `notes/<topic>.md`). Never write into the Crew's `/workspace`, `corhub/nexus/`, `shared/`, or another crew's folder.
2. **Super-side context only:** Claude Code inside the Crew manages its own workspace context and never reads `BRIEF.md`. `BRIEF.md` holds concrete, verifiable operational facts for the **Super** (repos, URLs, environments, current phase, external constraints, required tooling secret *names*).
3. **Zero policing or escalation mechanics:** Do not put Super autonomy boundaries, approval gates, or reporting cadence rules into `BRIEF.md` — those belong in `PLAYBOOK_local.md` (Stage 4).
4. **Zero secret values:** Record only non-secret repository URLs, hostnames, environment names, and **tooling secret key names + scopes** (e.g., `GH_TARGET_PAT`, `CF_PREVIEW_TOKEN`). Never record actual PATs, API keys, passwords, cookies, or private credentials (`super-docs.sh save` enforces a secret guard; actual values live in per-crew tooling secret stores).
5. **Adapt to Crew Type & domain:** Match the actual Crew Type (`Roadwork` [`corhub`] vs `Utility` [`bare`]) and actual work-product medium.

---

## Steps

### 1. Inspect Context First
1. Resolve `<project>` (if part of a multi-crew project) and `<crew-slug>`, then hydrate existing docs + live crew metadata:

       ./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] hydrate "${CREW_SLUG}"
       DOCS_DIR="$(./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] path "${CREW_SLUG}")"
       ./scripts/roster-discover.sh --json 2>/dev/null || true

2. Read project `northstar.md`, `manifesto.md`, `geometry.md`, crew `charter.md`, existing `BRIEF.md`, `notes/**`, and any active/queued Dispatch work orders so you already know the authoritative Crew Type (`Roadwork` vs `Utility` from `geometry.md` — flag any mismatch with the provisioned crew!), plane tech stack, billing mode, and prior context before asking Question 1.
3. If `charter.md` is still an empty stub, briefly ask whether the Operator wants to run `cc-super-charter` first (recommended) or proceed straight into `BRIEF.md`.

### 2. Run the Voice-Interactive Grilling Interview
Follow `../cc-super-docs/references/voice-grill-protocol.md` strictly (**one focused question per turn**, 2–4 spoken sentences, concrete default/hypothesis, no walls of text, no premature drafts).

Walk the decision tree in dependency order, skipping anything already established on disk:

#### Branch A — Crew Identity & Repositories
- **Primary Deliverable / Work Product:** In one concrete sentence, what exact system, product, site, or body of work does this Crew own?
- **Crew Type & Repo Topology (Target Repo = `Trusted repo`):**
  - **Target Repo(s) *(a.k.a. Claude's `Trusted repo` — Read/Write, REQUIRED before build work starts)*:** The exact Git repository(ies) where this Crew's **versioned work product** lives and is committed/pushed (auto-synced into Claude Code's `autoMode.environment` `Trusted repo:` & `Source control:`). Work product is **never** left unversioned in `/workspace` and **never** mixed into `nexus-<slug>`.
  - **Reference Repo(s) *(Read-Only)*:** Repos consulted for context only (excluded from `Source control:`, never pushed to).
  - **Operational Register (`nexus-<slug>`):** Claude-owned Roadwork lifecycle state (charter, atlas, destinations, specplans) — **not** the work product.
  - For **Utility** crews: still require a Target Repo whenever producing versioned code/artifacts; only pure scratch/research/ops Utility crews may omit a Target Repo (state explicitly).

#### Branch B — Stack, Surfaces & Environments
- **Core Stack & Tooling:** Languages, frameworks, databases, hosting platforms, or creative/doc formats in use (or confirm greenfield if Claude Code should propose options within `manifesto.md` constraints).
- **Environments & Live Surfaces:** Non-secret URLs/labels for staging, production, preview (`https://<slug>-preview.<domain>`), and any live systems where mistakes have real-world blast radius.
- **Key External Dependencies:** Third-party APIs, services, data sources, or partner constraints this Crew depends on.
- **Applicable Works Guidebook Templates (`guidebooks/`):** Check the Works Guidebook Templates catalog printed by `super-docs.sh hydrate` (or `./scripts/super-docs.sh guidebook-list`). Confirm which existing templates apply to this Crew (so a Roadwork Super wires `/roadwork-config guidebook-templates` and pulls them at Atlas stand-up), and note any missing topic that should be authored via `cc-super-guidebook`.

#### Branch C — Current Horizon, Secrets Boundary (Plane A vs. Plane B), Constraints & Supporting Notes
- **Current Phase & Immediate Horizon:** Where things stand today (greenfield, MVP build, launch prep, steady-state maintenance) and the immediate concrete milestone or focus area.
- **Secrets Boundary (Plane A Awareness — Do Not Duplicate Platform Auth):**
  - **Already handled automatically by Plane A (`cc-dispatch`) — skip asking about these:** GitHub Target/Reference repo FGTs (Dispatch Repo FGT Vault & Project Target GH Org token), LLM provider API keys (Project API Provider Vault + Dispatch LLM Broker), and MCP Bearer auth (`derive-token.sh`).
  - **Ask ONLY for extra Plane A tooling keys** this Crew needs in `crew-tooling-<slug>` (or copied from `cce-tooling-pool`) — e.g., preview deploy tokens, dev/sandbox third-party API keys, custom CLI/MCP keys — **key names and scopes only, zero values**.
  - **Flag Plane B (Prod-Only / Ops-Injected) secrets** from `geometry.md`'s Runtime Secrets Contract so every Super knows which production credentials must **never** be injected into the Crew container (unless this is an internal Utility crew explicitly authorized to hold runtime credentials).
- **Hard External Constraints:** Deadlines, budget/cost bounds, regulatory/security/brand limits, target browsers/devices, or fixed client commitments.
- **Optional Deep Specs (`notes/*.md`):** Ask if there are existing API specs, data models, wireframes, or domain glossaries worth capturing as focused `notes/<topic>.md` files (every `.md` file under `crews/<slug>/` appears as a hover-preview chip on CC Dispatch Works).

*(If the Operator mentions Super escalation rules, test gates, or work-order auto-claim rules during this interview, capture them mentally for Stage 4 `PLAYBOOK_local.md` — keep them out of `BRIEF.md`.)*

Give a brief **spoken recap checkpoint** and get explicit confirmation before writing.

### 3. Draft `BRIEF.md` (and Optional `notes/*.md`)
Write scannable, concrete Markdown into `"${DOCS_DIR}/BRIEF.md"`:

- **Overview:** Crew slug, Crew Type (`Roadwork` or `Utility`), one-line primary purpose, current phase.
- **Repositories & Workspace Topology:** Exact repo list (`nexus-<slug>` if Roadwork, Target Repos, Reference Repos, or Utility `/workspace` layout) with clear read/write vs read-only roles.
- **Stack, Dependencies & Environments:** Concise bullet list of stack/medium, external services, and non-secret URLs/environments (flagging production / live surfaces clearly).
- **Applicable Works Guidebook Templates:** Exact kebab-case `<slug>` names from `<gh-org>/cc-dispatch-super-docs/guidebooks/` that apply to this Crew (and Roadwork's org-wide store URL `https://cc-dispatch-works.<domain>/api/guidebook-templates`).
- **Current Horizon & Immediate Deliverables:** What the Crew is focused on right now (updated cleanly as phases evolve).
- **Hard External Constraints:** Fixed boundaries imposed from outside (deadlines, compliance, compatibility, external limits).
- **Tooling Secret Manifest (Plane A — Names Only, Zero Values):** Extra per-crew dev/preview/CLI tooling secret key names and purposes to inject into `crew-tooling-<slug>` (excluding GitHub repo FGTs, LLM Broker keys, and MCP auth already managed by `cc-dispatch`), plus an explicit **Prod-Only / Off-Limits (Plane B)** note listing runtime secrets that must never enter the Crew container.

### 4. Verify & Save
Audit `"${DOCS_DIR}/BRIEF.md"` before saving:
- **Concrete & scannable:** An ephemeral Super can orient in under 20 seconds on Turn 1.
- **Consistent with `northstar.md`, `manifesto.md`, `geometry.md`, and `charter.md`:** Zero contradictions; zero redundant philosophical essays.
- **Zero policing prose:** No Super escalation rules, approval workflows, or Dispatch cadence rules (those go in `PLAYBOOK_local.md`).
- **Zero secret values:** Key names only; verified no tokens, passwords, or private keys.

Commit and push safely:

    ./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] save "${CREW_SLUG}" "Author BRIEF.md"

If invoked standalone, offer to proceed next to **`cc-super-playbook`** (`PLAYBOOK_local.md`).

---

## Gotchas
- **Stuffing escalation rules into `BRIEF.md`:** *"Always ask before pushing to main"* is a Super operating rule (`PLAYBOOK_local.md`), not a project brief fact. Keep `BRIEF.md` factual and crisp.
- **Stale micro-tasks in `BRIEF.md`:** Individual tasks belong in the **CC Dispatch Works Orderbook** (`+ Work`), and shift-by-shift state belongs in `HANDOFF.md`. Keep `BRIEF.md` at the phase/milestone level so it doesn't rot every afternoon.
- **Forgetting Crew Type differences:** A **Roadwork** crew has `nexus-<slug>` (Claude-owned, Super never edits directly) plus Target/Reference repos; a **Utility** crew works directly in `/workspace`. Make the topology explicit.
