# Works Super Docs (`super-docs`)

This repository stores **Works-owned** operating policies and per-crew working context for ephemeral **Super** (Superintendent) sessions (Antigravity and Codex).

## Layout

```text
super-docs/
├── shared/
│   ├── PLAYBOOK.md                # Works-wide operating policy (Operator-owned)
│   └── templates/                 # Starter stubs copied when scaffolding a project or crew
│       ├── northstar.md
│       ├── manifesto.md
│       ├── geometry.md
│       ├── charter.md
│       ├── BRIEF.md
│       ├── PLAYBOOK_local.md
│       ├── HANDOFF.md
│       └── DECISIONS.md
├── guidebooks/                    # Works-wide Roadwork Guidebook Templates (served read-only via /api/guidebook-templates)
│   ├── README.md
│   └── <slug>.md                  # Membrane-pure template (kind: template) authored & evolved via cc-super-guidebook
├── projects/
│   └── <project-slug>/            # 1 Project -> N Crews (Super + Operator only)
│       ├── northstar.md           # Timeless project mission & strategic non-goals
│       ├── manifesto.md           # Timeless craft philosophy, trade-offs & red lines
│       ├── geometry.md            # Plane breakdown (= crews), contracts & per-plane tech stacks
│       └── crews/
│           └── <crew-slug>/       # Isolated Super-side context per Crew
│               ├── charter.md     # Compiled self-contained Build-System contract (seeded into Crew)
│               ├── BRIEF.md       # Live operational ground truth (repos, envs, horizon, secret names)
│               ├── PLAYBOOK_local.md  # Crew-specific Super overrides to shared/PLAYBOOK.md
│               ├── HANDOFF.md     # Living shift handoff (Super-writable)
│               ├── DECISIONS.md   # Append-only Operator rulings & gotchas (Super-writable)
│               └── notes/         # Crew-specific working specs & drafts (Super-writable)
└── crews/                         # Optional flat layout for standalone 1-off Utility crews
    └── <slug>/
        ├── northstar.md
        ├── manifesto.md
        ├── charter.md
        ├── BRIEF.md
        ├── PLAYBOOK_local.md
        ├── HANDOFF.md
        ├── DECISIONS.md
        └── notes/
```

## Ownership & Safety

- **Operator-owned files** (`shared/PLAYBOOK.md`, `guidebooks/*.md`, `northstar.md`, `manifesto.md`, `geometry.md`, `charter.md`, `BRIEF.md`, `PLAYBOOK_local.md`) are edited by humans in GitHub or authored via the `cc-super-docs` / `cc-super-guidebook` grilling skill suite.
- **Membrane rule:** Only `charter.md` (seeded per crew) and `guidebooks/<slug>.md` templates (served read-only via CC Dispatch Works' Bearer-token-gated `/api/guidebook-templates` endpoint) cross into the Build System. Both MUST stay 100% membrane-pure (zero mentions of `super-docs`, `Super`, `PLAYBOOK_local.md`, `northstar.md`, etc.). All other files stay strictly Super + Operator only.
- **Super-writable files** (`HANDOFF.md`, `DECISIONS.md`, `notes/**`, and crew-side context updates in `BRIEF.md` when upstream docs evolve) are updated during a shift so another tool or host can pick up seamlessly on the next shift.
- **Never commit secrets or binaries** into this repo (record tooling secret *names* only; values live in per-crew GSM secret stores).
