# Works Guidebook Templates (`guidebooks/`)

This folder holds the Works-wide library of **Roadwork Guidebook Templates** (`<slug>.md`) — reusable organizational building blocks covering standards, preferred stacks, vendors, judgements, hosts, MCPs, coding standards per language, SOPs, and best practices.

## How Templates Work

1. **Author & Evolve via `cc-super-guidebook`:**
   - Run the voice-interactive `cc-super-guidebook` skill in any Super session to interview, create new templates, or incrementally add new SOPs/rules/lessons to existing templates over time.
   - Validate and commit via `./scripts/super-docs.sh guidebook-check <slug>` and `./scripts/super-docs.sh guidebook-save <slug> "<summary>"`.
2. **Served Read-Only to Every Roadwork Crew:**
   - CC Dispatch Works exposes **only** valid top-level `<slug>.md` templates from this folder at the public-facing, Bearer-token-authenticated endpoint:
     `https://cc-dispatch-works.<domain>/api/guidebook-templates`
   - Roadwork Crews reference this org-wide URL in their `guidebook-templates` setting (with the read-only `GUIDEBOOK_TEMPLATES_TOKEN` Bearer token) and pull templates natively via `/roadwork-guidebook`.
3. **Strict Membrane & Format Rules:**
   - Filenames MUST be kebab-case (`^[a-z0-9]+(-[a-z0-9]+)*\.md$`). Files like `README.md` or `*.source.md` are ignored by the endpoint.
   - Every template MUST open with the Roadwork template header (`kind: template`, `atlas: ""`, `destination: ""`), `# Guidebook: <Title>`, and required sections in exact order (`## Standards`, optional `## Stack`, `## Vendors`, `## Judgements`, optional item parts, `## Sources`, `## Changelog`).
   - **Zero Super-side leaks & zero secrets:** Templates cross into Build Systems — never mention `super-docs`, `PLAYBOOK_local.md`, `northstar.md`, `manifesto.md`, `geometry.md`, `Super`, or raw credentials.
