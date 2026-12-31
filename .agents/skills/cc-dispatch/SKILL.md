---
name: cc-dispatch
description: Interactive Works Admin entry-point router for CC Dispatch Works backend administration. Locks the session to Works Admin and routes between standing up/rotating a Works, provisioning/bootstrapping Crews, and Works Crew Discovery & Billing. Never runs Superintendent shifts.
---

# Skill: CC Dispatch Works — Works Admin (`cc-dispatch`)

## Hard Boundary (Works Admin Only)

This skill is strictly for **Works backend administration**.
- **NEVER run a Superintendent shift in this session.**
- **NEVER read or run** `cc-super-drive`, `cc-super-docs`, `templates/super-runtime/AGENTS.md`, `send-and-wait.sh`, `wait-for-claude.sh`, `/tmux` MCP writes, or `CC_SESSION_ROLE=super`.
- If the user asks to lead a Project or Crew (or author Project/Crew Super docs), **refuse** and tell them to open a separate chat session in **CC Dispatch Works** and follow https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md.

---

## Immediate Action on Invocation

1. **Latch this session as Works Admin** (enforces the harness boundary in Antigravity and Claude Code):

       ./scripts/session-role.sh lock-admin

2. **Check configured Works profiles** (`./scripts/org-profile.sh list`) against the workspace folder name (`cc-dispatch-<works>` → `<works>`):
   - If the workspace slug `<works>` does **not** match any configured Works profile (or no Works profiles exist yet), **do NOT dump the 3-item menu yet** — ask one simple question first:
     > *"Will I be mastering a **new Works** (assuming slug `<works>`), or taking over an **existing Works**?"*
     - If **new Works** → read and follow **`.agents/skills/new-works/SKILL.md`** (confirming `<works>` as the Works slug).
     - If **existing Works** → list the existing profiles (or help link the existing Works profile) and proceed to Step 3.
   - If a local profile named `<works>` **already exists** on this machine and this is a fresh workspace setup, **explicitly note it** before showing any menus: *"I see an existing local profile `<works>` on this machine — are we taking over that existing Works, or standing up a brand-new Works under a different slug?"*
   - If **multiple Works profiles** exist and `SCL_ORG` is not already set (or named in the user's message), ask the user **which Works** they are administering alongside the 3 workflows below (and `export SCL_ORG="<works>"` once chosen).
   - If **1 Works profile** exists and matches an already-initialized workspace, `scripts/load-env.sh` auto-selects it automatically.

3. When invoked without an explicit workflow choice, **immediately present the Works Admin workflows**:

> **How would you like to proceed in Works Admin?**
> 1. **Stand Up or Rotate a Works (`new-works` / `cc-dispatch-works-setup`)** — Create a brand-new isolated Works (GCP project, Secret Manager vault, Cloudflare domain, GitHub `super-docs`, and Dispatch board) or rotate credentials / redeploy Dispatch.
> 2. **Provision a New Crew or Project (`bootstrap <crew-slug>` / `project-factory`)** — Provision a Cloudflare Tunnel (`cc-<crew-slug>`), DNS CNAME, and standalone Railway Crew (`Roadwork` or `Utility`) with its own persistent `/workspace` volume, or batch-provision all planes from a Project's `geometry.md`.
> 3. **Works Crew Discovery & Billing (`list`)** — Query CC Dispatch Works (`./scripts/roster-discover.sh`) to list active Crews, live health, queued orders, and manage Crew billing (`./scripts/crew-billing.sh`).
> 4. **Check & Apply Platform Upgrades (`upgrades`)** — Fetch the standing upgrade list (`2ndcortex-labs/cc-dispatch/WORKS_UPGRADES.md`), compare against this Works' local commit & live deployment, and walk through any pending token, Dashboard, Railway Crew, or Gemini Skill updates.
>
> *(To lead a Project and its Crews as a Superintendent, open a separate chat session in **CC Dispatch Works** and follow https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md.)*
>
> *Reply with **1**, **2**, **3**, or **4** (plus `<crew-slug>` or `<project-slug>` if choosing **2**).*

*(If the user already provided their choice in the same message that triggered this skill, skip the prompt and proceed directly to the matching option below.)*

---

## Option 1: Stand Up or Rotate a Works (`new-works` / `cc-dispatch-works-setup`)

- For a **brand-new Works**, read and follow **`.agents/skills/new-works/SKILL.md`** step by step.
- To **rotate credentials or update GSM secrets** on an existing Works, read and follow **`.agents/skills/cc-dispatch-works-setup/SKILL.md`**.

---

## Pre-Check (Run Before Executing Options 2 or 3)

Ensure the Railway CLI path and secrets (`SCL_*` from Google Secret Manager or shell env) are loaded in the current shell without running full validation:

    export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
    source ./scripts/load-env.sh
    command -v railway >/dev/null 2>&1 || ./scripts/cc-init.sh --skip-validate

---

## Option 2: Provision a New Crew or Project (`bootstrap <crew-slug>`)

- If batch-provisioning all planes of an existing Project defined in `geometry.md`, run `./scripts/project-factory.sh plan <project>` followed by `./scripts/project-factory.sh provision <project>`.
- For a single Crew (`<crew-slug>`):
  1. **Ask for `<crew-slug>` first** (if not already provided): lowercase letters, numbers, and hyphens.
  2. **Resolve the `nexus-<crew-slug>` GitHub repository** (for `Roadwork` crews, if not already supplied):
     Check authenticated GitHub access (`gh auth status`, connected GitHub MCP, or `git credential fill` verified against `https://api.github.com/user` — never print tokens):
     - **If GitHub access IS available:** Ask whether to create a private `nexus-<crew-slug>` repo initialized with **only `README.md`** on `main` (no `.gitignore`, no licence, since `corhub` refuses empty repos), or ask for the existing repo URL.
     - **If GitHub access is NOT available:** Inform the user and ask for the repo URL for `nexus-<crew-slug>`.
  3. Proceed with **`.agents/skills/cc-dispatch-bootstrap/SKILL.md`** through `/health` + pre-launch GitHub/Claude auth + `super-docs` stub scaffolding, then **STOP** and hand the Crew over to a separate **Superintendent** chat session (`https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md`).

---

## Option 3: Works Crew Discovery & Billing (`list`)

1. Run `./scripts/roster-discover.sh` (and optionally `railway list`):

       source ./scripts/load-env.sh
       ./scripts/roster-discover.sh || true
       if [ -n "${SCL_RAILWAY_API_TOKEN:-}" ]; then
         echo "=== Railway Projects ==="
         RAILWAY_API_TOKEN="${SCL_RAILWAY_API_TOKEN}" railway list || true
       fi

2. Present the table of discovered Crews, health, billing mode, and queued orders. Remind the user that any live Project/Crew driving happens in a separate **Superintendent** session (`https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md`).

---

## Option 4: Check & Apply Platform Upgrades (`upgrades`)

1. Fetch the canonical standing change list from `cc-dispatch`:
   - `https://raw.githubusercontent.com/2ndcortex-labs/cc-dispatch/main/WORKS_UPGRADES.md`
2. Check how far behind this local `cc-dispatch-works` checkout is:
   ```bash
   git fetch origin main --quiet
   git rev-parse --short HEAD
   git log --oneline HEAD..origin/main
   ```
3. Compare this Works against every entry in `WORKS_UPGRADES.md` (including entries whose commits are already pulled locally if `deploy-dispatch.sh`, token updates, or Railway Crew redeploys haven't been run yet).
4. Present a concise **Pending vs. Applied** summary to the Operator, confirm before running mutating steps, and follow the exact **Apply Instructions** and **Verify** steps in `WORKS_UPGRADES.md`.
