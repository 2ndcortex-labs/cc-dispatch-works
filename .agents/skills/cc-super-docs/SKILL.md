---
name: cc-super-docs
description: Formalized 2-tier voice-interactive router for creating, auditing, and updating super-docs in <gh-org>/cc-dispatch-super-docs. Orchestrates Works-wide Guidebook Templates (cc-super-guidebook in guidebooks/), Project-level docs (cc-super-manifesto -> cc-super-geometry in projects/<project>/), and per-Crew docs (cc-super-charter -> cc-super-brief -> cc-super-playbook in projects/<project>/crews/<crew-slug>/ or standalone crews/<slug>/).
---

# Skill: Super Docs Router (`cc-super-docs`)

Use this skill inside a **Super session** (Antigravity, Codex, or Claude Code running in `cc-super`) whenever:
- The Operator wants to create or incrementally evolve a **Works-wide Roadwork Guidebook Template** (`guidebooks/<slug>.md`) capturing org-wide standards, preferred stacks, vendors, judgements, hosts, MCPs, coding standards, SOPs, or best practices.
- A new **Project** (1 Super → N Crews) needs its constitutional documents (`northstar.md`, `manifesto.md`, `geometry.md`) authored before splitting into Crews.
- A **Crew** (`Roadwork` or `Utility`) was provisioned via **`+ New Crew`** on CC Dispatch Works and needs its compiled `charter.md`, Super-side `BRIEF.md`, and `PLAYBOOK_local.md` created before assigning a Super.
- The Operator asks to *"set up super-docs"*, *"create/update a guidebook"*, *"scope `<project>` or `<crew>`"*, *"grill me on `<project>`"*, or *"update the docs for `<crew>`"*.
- `super-docs.sh hydrate <slug>` reveals empty or placeholder stubs — **never start leading a crew until its core docs are completed.**

---

## 0. Two-System, Two-Tier Architecture

All Orchestration-System docs live in the Works' private **`<gh-org>/cc-dispatch-super-docs`** GitHub repo — strictly separate from every Crew's Build System (`/workspace` or `corhub/nexus/`):

```text
super-docs/
  shared/PLAYBOOK.md                       # Works-wide Super defaults
  guidebooks/                              # WORKS-WIDE GUIDEBOOK TEMPLATES (Membrane-pure; served read-only to Roadwork Crews)
    <slug>.md                              # Roadwork fixed-form template (kind: template) — hosts, MCPs, stack, SOPs, standards
  projects/<project>/                      # PROJECT TIER (Super + Operator only)
    northstar.md                           # Timeless mission, North Star signal, non-goals
    manifesto.md                           # Timeless craft philosophy, trade-offs, red lines
    geometry.md                            # Plane breakdown (= Crews), contracts & per-plane tech stacks
    crews/<crew-slug>/                     # CREW TIER (Separate Super-side folder per Crew)
      charter.md                           # Transition Layer: compiled Build-System contract
      BRIEF.md                             # Super-side per-crew live context (repos, envs, horizon, guidebooks, secret names)
      PLAYBOOK_local.md                    # Super-only local overrides to shared/PLAYBOOK.md
      HANDOFF.md                           # Per-crew shift handoff (Super-writable)
      DECISIONS.md                         # Per-crew rulings & gotchas (Super-writable)
      notes/                               # Per-crew deep specs (Super-writable)
  crews/<standalone-slug>/                 # Optional flat fallback for 1-off Utility crews
```

**Strict Membrane Rule:**
- **Only two curated artifacts cross into the Build System** (both MUST be 100% membrane-pure with zero mentions of `super-docs`, `Super`, `PLAYBOOK_local.md`, `northstar.md`, etc.):
  1. Per-crew **`charter.md`** — seeded at `<root>/corhub/nexus/roadwork/charter.md` (Roadwork, written by **Chief** via `/roadwork-charter folder`) or `/workspace/charter.md` (Utility).
  2. Works-wide **`guidebooks/<slug>.md`** templates — served read-only via CC Dispatch Works' Bearer-token-gated `/api/guidebook-templates` endpoint and pulled natively by Roadwork Crews via `/roadwork-guidebook`.
- Claude Code inside a Crew **never sees** `northstar.md`, `manifesto.md`, `geometry.md`, `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `DECISIONS.md`, or `super-docs`.
- **Upstream Evolution Rule:** When `northstar.md`, `manifesto.md`, or `geometry.md` evolve later, do **not** silently overwrite active crews' `charter.md` files — update each affected crew's **Super-side context** (`BRIEF.md` / `DECISIONS.md`) instead, and only recompile `charter.md` on explicit Operator request.

### The 6-Skill Voice-Interactive Pipeline
Every skill follows **`references/standup-constitution.md`** (single source of truth for workspace types, the 3-tier information boundary, the Plane A vs. Plane B secrets contract, and all 7 document specifications) and **`references/voice-grill-protocol.md`** (1 sharp question per turn, 2–4 spoken sentences, concrete defaults, Flip-Test pushback):

| Tier & Stage | Skill | Produces | Audience |
|---|---|---|---|
| **Works-Wide (Anytime)** | **`cc-super-guidebook`** | `guidebooks/<slug>.md` *(Roadwork `kind: template` — create & evolve over time)* | **Served to Roadwork Crews** (`/api/guidebook-templates`) + Super awareness |
| **Project 1a** | **`cc-super-manifesto`** | `northstar.md` + `manifesto.md` | Super + Operator only |
| **Project 1b** | **`cc-super-geometry`** | `geometry.md` *(planes = crews + per-plane tech stacks)* | Super + Operator only |
| **Crew 2** | **`cc-super-charter`** | `charter.md` *(compiled snapshot + reprised tech stack)* | **Seeded into Build System** (`nexus/roadwork/charter.md` or `/workspace/charter.md`) |
| **Crew 3** | **`cc-super-brief`** | `BRIEF.md` *(+ optional `notes/*.md`)* | Super + Operator only |
| **Crew 4** | **`cc-super-playbook`** | `PLAYBOOK_local.md` *(delta over `shared/PLAYBOOK.md`)* | Super + Operator only |

*(For a standalone 1-off Utility crew with no multi-plane project, you may skip `cc-super-geometry` and work under flat `crews/<slug>/`: `cc-super-manifesto` → `cc-super-charter` → `cc-super-brief` → `cc-super-playbook`.)*

---

## 1. Preflight, Hydrate & Audit Readiness

1. Load Works environment and confirm access (run `./scripts/super-preflight.sh` first if on a fresh machine):

       export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
       source ./scripts/load-env.sh

2. Determine whether the Operator is setting up/updating a **Project** (`<project>`) or a specific **Crew** (`<crew-slug>`, optionally under `--project <project>`). Run `./scripts/roster-discover.sh` if the slug is unclear.
   - **Phone-first Gemini Live shortcut:** If the Operator already ran the **Super Stand-Up** Gemini Gem on their phone and pasted the bundle at `https://cc-dispatch-works.<domain>/import` (commits directly to `super-docs` when `SUPER_DOCS_RW_TOKEN` is set, or stages in D1), pull any staged bundles via `./scripts/super-docs.sh pull-staged` (or pipe a pasted bundle into `./scripts/super-docs.sh import-bundle`), then run the consistency/membrane audit in §3.
3. Hydrate existing docs from disk:
   - **Project tier:** `./scripts/super-docs.sh project-hydrate "${PROJECT_SLUG}"` (scaffold with `project-scaffold` if missing)
   - **Crew tier:** `./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] hydrate "${CREW_SLUG}"` (scaffold with `scaffold` if missing)
4. **Pre-Authored Docs Fast Path (`references/standup-constitution.md` §5):** If the Operator provides some or all docs already drafted (or existing files on disk are already complete), audit them against §3 & `standup-constitution.md` first. Accept good-to-go docs as-is without re-grilling; if all docs pass, confirm and save/commit directly — otherwise give a **brief spoken-friendly status check** (3–4 lines max) listing only the missing stages or specific flagged gaps, and start with the earliest gap.

---

## 2. Execute Focused Grilling Skills in Order

Read `references/voice-grill-protocol.md` and run **only the needed stages** in dependency order:

- **Works-Wide Guidebook Templates (`guidebooks/`):**
  - `../cc-super-guidebook/SKILL.md` → create or incrementally add to `guidebooks/<slug>.md` (anytime — independent of individual project/crew order)
- **Project Tier (`projects/<project>/`):**
  1. `../cc-super-manifesto/SKILL.md` → `northstar.md` + `manifesto.md`
  2. `../cc-super-geometry/SKILL.md` → `geometry.md`
- **Crew Tier (`projects/<project>/crews/<crew-slug>/` or `crews/<slug>/`):**
  3. `../cc-super-charter/SKILL.md` → `charter.md`
  4. `../cc-super-brief/SKILL.md` → `BRIEF.md` (+ optional `notes/*.md`)
  5. `../cc-super-playbook/SKILL.md` → `PLAYBOOK_local.md`

*(If the Operator asked to revise one specific doc — e.g., "compile the charter for `api-core`" or "update `geometry.md` for `acme`" — jump straight to that skill after reading its upstream dependencies.)*

---

## 3. Cross-Document Consistency & Membrane Audit

Once the requested stages are written:
1. Verify across all touched files:
   - **Constitutional purity:** `northstar.md` & `manifesto.md` contain zero downstream doc references, zero tech stack details, and zero policing prose.
   - **Geometry alignment:** Every plane in `geometry.md` has crisp ownership boundaries and a complete tech stack faithfully reprised in that crew's `charter.md`.
   - **Membrane purity:** `charter.md` is 100% self-contained and contains **zero** mentions of `northstar.md`, `manifesto.md`, `geometry.md`, `super-docs`, `PLAYBOOK_local.md`, `Super`, or `cc-dispatch`.
   - **Playbook delta purity:** `PLAYBOOK_local.md` contains only Super-side overrides to `shared/PLAYBOOK.md` (zero duplicated boilerplate).
   - **Zero secrets** anywhere in `super-docs` (names only; values live in per-crew tooling secret stores).
2. Confirm all changes are saved via `project-save` / `save` and visible on CC Dispatch Works.
3. Check `./scripts/roster-discover.sh` and summarize the exact next step briefly:
   - **If the Crew(s) are not provisioned yet:** Give the Operator the exact admin provisioning handoff — batch all planes from `geometry.md` via `./scripts/project-factory.sh provision <project>` (run from `cc-dispatch-works`), or spin up a single crew via **`+ New Crew`** on `https://cc-dispatch-works.<domain>`.
   - **Once provisioned:** Point to per-crew tooling secrets (`crew-secrets.sh` / `/tooling-secrets`), Charter seeding (`/roadwork-charter folder` or `/workspace/charter.md`), and starting a shift (*"Super, take the lead on `<crew-slug>`."*).
