# CC Dispatch Works — Agent Operating Directives (`AGENTS.md`)

This repository (`cc-dispatch-works`) is the **Works Backend / Admin** control plane. Inside the shared **CC Dispatch Works** workspace, two strictly separated session roles can run in **separate chat sessions**:

1. **Works Admin Session** *(default when opened via `README.md`, `cc-dispatch`, `cc-dispatch-works-setup`, or `cc-dispatch-bootstrap`)*
2. **Superintendent Session** *(only when explicitly started in a separate chat session via `templates/super-runtime/AGENTS.md` / https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md)*

---

## Hard Session Boundary (Enforced in Hooks & Scripts)

- **A Works Admin session MUST NEVER run a Superintendent shift.**
  - On Turn 1 of any Works Admin session, run `./scripts/session-role.sh lock-admin` (permanently latches the session role in Antigravity and Claude Code `PreToolUse` hooks).
  - Works Admin owns: Works onboarding & Secret Manager (`cc-dispatch-works-setup`, `cc-dispatch-gcp-setup`), Dispatch deployment (`deploy-dispatch.sh`), Crew provisioning & teardown (`cc-dispatch-bootstrap`, `project-factory.sh`), Crew billing (`crew-billing.sh`), and Works Crew discovery (`roster-discover.sh`).
  - Works Admin is **FORBIDDEN** from reading or invoking `cc-super-drive`, `cc-super-docs`, `templates/super-runtime/AGENTS.md`, `send-and-wait.sh`, `wait-for-claude.sh`, `/tmux` MCP writes, or setting `CC_SESSION_ROLE=super`.
  - If asked to lead a Project or Crew, or to author Project/Crew Super docs, **refuse immediately** and tell the Operator to open a separate chat session in **CC Dispatch Works** and follow https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md.

- **A Superintendent session MUST NEVER mutate Works backend infrastructure.**
  - When a separate Superintendent chat session runs inside this checkout, it runs `./scripts/session-role.sh lock-super` on Turn 1, follows `templates/super-runtime/AGENTS.md`, and passes `CC_SESSION_ROLE=super` when invoking crew-driving scripts (`send-and-wait.sh`, `wait-for-claude.sh`, `mcp-call.sh <slug> tmux ...`).
  - Any request to deploy Dispatch, rotate vaults, or provision Railway Crews must be handed back to the **Works Admin** session (or the Dispatch browser UI).

---

## Fast Works Admin Entry Points

- **Interactive Works Admin Router:** Read and follow `.agents/skills/cc-dispatch/SKILL.md`.
- **Standing Works Upgrade List:** Fetch `https://raw.githubusercontent.com/2ndcortex-labs/cc-dispatch/main/WORKS_UPGRADES.md` (rendered: https://github.com/2ndcortex-labs/cc-dispatch/blob/main/WORKS_UPGRADES.md) whenever checking if this Works needs platform updates, comparing against `git rev-parse --short HEAD` and `origin/main` before applying upgrades.
- **Works Onboarding / Secret Rotation:** `.agents/skills/cc-dispatch-works-setup/SKILL.md` (and `.agents/skills/cc-dispatch-gcp-setup/SKILL.md`).
- **Provision a New Crew:** `.agents/skills/cc-dispatch-bootstrap/SKILL.md` (or batch-provision all planes from `geometry.md` with `./scripts/project-factory.sh provision <project>`).
- **Local Verification:** `./scripts/validate.sh`.

**Strict Non-Mutation Rule:** Never clone user application code or write application project files into `cc-dispatch-works`. Always stage Railway deployments in `mktemp -d` and never run `railway domain` (all Crew ingress flows exclusively through Cloudflare Tunnels).
