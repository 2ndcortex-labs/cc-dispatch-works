# Works (Backend)

Infrastructure and Dispatch control plane for an isolated **Works** (secret vault, domain, Dispatch board, and Crew containers).

## Stand Up a New Works

1. Clone this repository and open it in Antigravity, Codex, or Claude Code.
2. Start a session and say:

   > `Set up a new Works.`

   The `cc-dispatch-org-setup` skill leads you through every prerequisite, credential, vault, and Dispatch deployment step by step.

## Provision or Manage Crews

Open this repository in your coding agent and say:

> `Open Dispatch.`

The `cc-dispatch` skill guides you through provisioning, discovering, and managing Crews.

## Verify Locally

```bash
./scripts/validate.sh
```
