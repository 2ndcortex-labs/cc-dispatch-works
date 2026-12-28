# Roadwork Guidebook Template — Exact Fixed Form Reference

Every file in `<gh-org>/cc-dispatch-super-docs/guidebooks/<slug>.md` MUST match Roadwork's exact fixed form (verified identically by `corhub`'s `roadwork-guidebook/scripts/guidebooks.mjs`, `templates.mjs`, and `./scripts/super-docs.sh guidebook-check`).

## Filename Rules

- Must sit directly at `<gh-org>/cc-dispatch-super-docs/guidebooks/<slug>.md` (no subdirectories).
- `<slug>` MUST be kebab-case matching `^[a-z0-9]+(-[a-z0-9]+)*$` (lowercase letters, digits, single hyphens).
- Never end with `.source.md`. Never use uppercase names like `README.md` for a template (`README.md` is ignored by the store indexer).

## Exact Document Skeleton

> **Critical:** No blank line between the closing `---` and `# Guidebook: <Title>`.

```markdown
---
kind: template
atlas: ""
destination: ""
---
# Guidebook: <Title in the Operator's words>
_Guidebook template, made <YYYY-MM-DD>; open until retired._

**Architectures:** <free words in the Operator's terms, or none>

<One crisp sentence stating what field this guidebook covers and how broadly it applies.>
- <Optional clarifying scope bullet>

## Standards
- **<Rule / convention / threshold>:** <What must hold> — *Reason:* <Why it holds>.

## Stack
- **<Layer / role>:** <Preferred tool/framework/service> over <rejected alternative> — *Reason:* <Why>.

## Vendors
- **<Vendor>:** <What we use them for and on what terms/constraints>.

## Judgements
- **<Decision area>:** <How a human/builder decides and what signals tip the call>.

## Hosts
- <Concrete hosting, DNS, tunnel, or environment topology rules>

## MCPs
- <Approved MCP servers, endpoints, transports, usage rules, and env var key NAMES only>

## Coding standards: TypeScript
- <Concrete language-specific conventions, typing rules, lint/format expectations>

## SOPs
- **<Procedure name>:** <Step-by-step repeatable checklist>

## Best practices
- <Proven patterns, anti-patterns, and field-tested gotchas>

## Sources
- <Official docs, internal specs, people, or lived experience that back this guidebook>

## Changelog
- <YYYY-MM-DD>: made.
```

## Heading & Order Invariants (Enforced by `guidebook-check` & Roadwork)

1. **Header block:** First line is `---`, closing `---` follows, containing **exact 3 keys**:
   - `kind: template`
   - `atlas: ""`
   - `destination: ""`
2. **Title line:** Immediately after closing `---` (line 0 of body), starts with `# Guidebook: `.
3. **Required core headings in exact order:**
   - `## Standards`
   - `## Stack` *(OPTIONAL — omit the heading completely if the guidebook carries no stack; if present, it MUST appear once immediately after `## Standards` and before `## Vendors`)*
   - `## Vendors`
   - `## Judgements`
   - *(Optional chosen item parts — zero or more `## <Item>` headings strictly between `## Judgements` and `## Sources`, never duplicating any of the 6 core heading names)*
   - `## Sources`
   - `## Changelog`
4. **Standard Roadwork item part names (include ONLY what applies):**
   - `## Hosts`
   - `## MCPs`
   - `## Coding standards: <Language>` *(one section per language)*
   - `## SOPs`
   - `## Best practices`
   - `## <Custom Operator Item>` *(any other non-core name chosen by the Operator)*

## Membrane & Hygiene Checks (Also Enforced by `guidebook-check`)

- **Zero Super-side leaks:** Must not mention `super-docs`, `cc-super`, `cc-dispatch`, `northstar.md`, `manifesto.md`, `geometry.md`, `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `DECISIONS.md`, or `Superintendent`.
- **Zero raw secrets:** No tokens (`ghp_`, `github_pat_`, `sk-`, `AIza`, `cfast_`, `Bearer ...`, PEM blocks). Record secret *key names* only.
- **Org-general:** No single project's private atlas/destination/work-item slugs or machine-local paths.
