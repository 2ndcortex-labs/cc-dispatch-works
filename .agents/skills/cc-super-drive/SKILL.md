---
name: cc-super-drive
description: Lead an existing isolated Railway Claude Code crew (<project-slug>) as a Super over its Cloudflare Tunnel MCP endpoints (/tmux, /files, /terminal), Dispatch orderbook, and super-docs context.
---

# Skill: Lead Claude Crew (`cc-super-drive` · `<project-slug>`)

> **Shared Workspace Role Guard:** When running from the shared **CC Dispatch Works** (`cc-dispatch-works`) checkout (where `./scripts/deploy-dispatch.sh` exists), `send-and-wait.sh`, `wait-for-claude.sh`, and `mcp-call.sh <slug> tmux ...` require `CC_SESSION_ROLE=super` (otherwise they exit `44`). Run `./scripts/session-role.sh lock-super` once at shift start if present, and prefix those commands with `CC_SESSION_ROLE=super`. Inside lightweight `cc-super`, no prefix is required.

## 1. Bind Chat Session to `<project-slug>`
Verify operator credentials and save the session parameters to `/tmp/cc-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env`:

    export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
    export PROJECT_SLUG="<project-slug>"
    # If operating across multiple orgs, also set: export SCL_ORG="<org>"
    source ./scripts/load-env.sh
    ./scripts/cc-init.sh --mode operate --skip-cli --skip-validate

    SESSION_FILE="/tmp/cc-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env"
    if [ -f "${SESSION_FILE}" ]; then
      source "${SESSION_FILE}"
    fi

    CLEAN_DOMAIN=$(printf '%s' "${SCL_CF_DOMAIN}" | tr -d '\r\n ' | sed -E 's/^\*\.//')
    export WORKER_HOST="${PROJECT_SLUG}.${CLEAN_DOMAIN}"
    export WORKER_URL="https://${WORKER_HOST}"

    if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
      export WORKER_TOKEN="$(./scripts/derive-token.sh "${PROJECT_SLUG}")"
    else
      export WORKER_TOKEN="${SCL_MCP_BEARER_TOKEN}"
    fi

    cat <<EOF2 > "${SESSION_FILE}"
    export SCL_ORG="${SCL_ORG:-}"
    export PROJECT_SLUG="${PROJECT_SLUG}"
    export WORKER_HOST="${WORKER_HOST}"
    export WORKER_URL="${WORKER_URL}"
    export WORKER_TOKEN="${WORKER_TOKEN}"
    export NEXUS_GIT_REMOTE="${NEXUS_GIT_REMOTE:-}"
    EOF2

## 2. Verify Worker Health & Active Chat Mode (`Chat` | `Advised Chat` | `Auto Chat`)
Check that the worker container and Cloudflare Tunnel are online:

    source "/tmp/cc-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env"
    curl -fsSL "${WORKER_URL}/health" \
      -H "CF-Access-Client-Id: ${SCL_CF_ACCESS_CLIENT_ID}" \
      -H "CF-Access-Client-Secret: ${SCL_CF_ACCESS_CLIENT_SECRET}"

If `/health` is unreachable (`530` / `404`), stop and hand off provisioning to the Operator's **Works Admin** session (or the **`+ New Crew`** button on `https://cc-dispatch-works.<domain>`). Never provision Railway services or run `cc-dispatch-bootstrap` inside a Superintendent session.

**Check the Crew's active Chat Mode BEFORE sending any prompt to `/tmux`:**

    ./scripts/super-advice.sh mode "${PROJECT_SLUG}"

Respect the returned `chatMode.mode` strictly:
- **`advised` (Default — Advised Chat):** Super is **read-only advisor** (tmux writes are locked with HTTP `423`). Inspect the Crew's transcript, `/files`, and status, form a concise judgement call and exact suggested prompt, and post it to the floating **Super Advice** card over the Crew's chat window in the Road Project Monitor so the Operator can review, copy, or send it:

      ./scripts/super-advice.sh post "${PROJECT_SLUG}" \
        --judgement "Tests failed in auth middleware due to missing mock; fix test setup before continuing." \
        --prompt "Inspect tests/auth.spec.ts, fix the missing token mock, re-run npm test, and report the result."

  NEVER write directly to `/tmux` while in `advised` mode.
- **Turn-1 Startup, Target-Repo Gate & Suggested-Prompt Rule (Applies to Every New Super Shift):**
  - **Never end Turn 1 by asking *"Would you like me to check…?"*** — reading `/health`, `tmux status`, `/orchestration/status`, `/files`, and `super-advice.sh mode` is read-only; inspect live Crew state immediately on Turn 1.
  - **Hard Pre-Work Gate — Target Repo (`Trusted repo`) Required:** All versioned work product must live in an assigned **Target Repo** *(a.k.a. `Trusted repo`, never unversioned in `/workspace` and never inside `nexus-<slug>`)*. On every **Roadwork** crew (and any code/deliverable **Utility** crew), verify at least one Target Repo is assigned in Dispatch / `BRIEF.md` **before allowing build work to start** — if none is assigned, **HALT** and ask the Operator to add & seat a Target Repo in Dispatch (`+ Target`) first.
  - Whenever the Crew is in **`advised` mode** (the default) OR whenever you pause for Operator sign-off before a first-launch/gate action (such as launching Claude Code or seeding `charter.md` via `/roadwork-charter`), **always return a concrete, ready-to-send Suggested Prompt** — post it via `./scripts/super-advice.sh post "${PROJECT_SLUG}" --judgement "..." --prompt "..."` **and** print the exact Suggested Prompt in your reply so the Operator can copy or 1-click send it without an extra back-and-forth turn.
- **`chat` (Chat — Operator Only):** Operator is chatting directly with the Crew (tmux writes locked with HTTP `423`). Do NOT send to `/tmux` and do NOT post unsolicited advice cards unless asked.
- **`auto` (Auto Chat — 1-Hour Operator-Acknowledged Window):** Full Super control via `send-and-wait.sh` is enabled ONLY until `chatMode.autoExpiresAt` (automatically reverts to `advised` and locks `/tmux` with `423` after 60 minutes or immediately if the Operator clicks **✋ Barge**). If `/tmux` returns `423`, immediately stop sending and switch to `advised` behavior.

## 3. Crew Runtime Layout (`Roadwork` vs. `Utility`) & Launching Claude Code

Check `workerFlavor` from `GET ${WORKER_URL}/orchestration/status` (or `./scripts/roster-discover.sh --json`):
- **`🔧 Utility` (`bare`):** Works directly in `/workspace` (no `corhub/`, no `nexus/`, no Launch Checks L1–L8). Skip `corhub`-specific steps below; launch Claude with `cc-launch` in `/workspace`, then run **Step 6 (Charter Seeding & Tooling Secrets Check)** below.
- **`🚧 Roadwork` (`corhub`):** Runs a strict structured lifecycle led by **Chief** *(short for Crew Chief — the Claude Code session agent)*. **Always read and follow `references/roadwork-engagement.md`** once Claude Code is launched! Every volume (`/workspace`) is structured according to Directive 2 and `corhub`:
  - `/workspace/CLAUDE.md` — Root beacon (`# Root beacon`, byte-identical to `corhub/skeleton/beacon/CLAUDE.md`) that stops Claude if launched outside `corhub/nexus/` and checks that `corhub/CLAUDE.md` loaded in full.
  - `/workspace/corhub/` — Full clone of `2ndcortex-labs/corhub`.
  - `/workspace/corhub/.claude/settings.local.json` — Machine settings copied from `skeleton/settings/settings.local.json` at container boot (gitignored by `corhub`; selects the `"Terse bullets"` output style and stores Claude Code folder approvals).
  - `/workspace/corhub/nexus/` — The project folder where `claude-work` tmux starts and where Claude Code MUST be launched.
  - `/workspace/<target-repo>/` — Sibling target repositories added via `/corhub-target-repo-setup` (repositories this project works on).
  - `/workspace/reference/<ref-repo>/` — Read-only shallow clones added via `/corhub-reference-repo-setup`.
  - `/workspace/.config/` — Persistent `XDG_CONFIG_HOME` + `GIT_CONFIG_GLOBAL` (`0700`) storing `gh` auth and `corhub-git-credential` per-owner tokens across container restarts.
  - `/workspace/.config/claude/` — Persistent `CLAUDE_CONFIG_DIR` (`0700`) storing interactive Claude Code OAuth credentials (`.credentials.json`), session transcripts, `last-session.json` (persisted `lastSessionId` for `--resume` across restarts), `orchestration-lock.json`, user-level barge/resume skills, and observational `settings.json` hooks across redeploys—enabling Claude Code Remote Control (`/remote-control`).
  - `/workspace/.corhub-instance-report.txt` — Verification report generated on first container boot.

**Pre-Launch Readiness (Before First Run of Claude Code) & Launch Command:**
1. **Verify Directive 2 layout:** Inspect `/workspace/.corhub-instance-report.txt` via `/files` MCP to confirm all 7 Directive 2 checks passed (including machine settings and `gh` CLI availability).
2. **Pre-Launch GitHub Project FGT Check (`GET /github-auth/status` — Prior to Launching Claude!):**
   - Check whether primary GitHub auth is already connected on the worker before launching Claude:

         curl -fsSL "${WORKER_URL}/github-auth/status" \
           -H "CF-Access-Client-Id: ${SCL_CF_ACCESS_CLIENT_ID}" \
           -H "CF-Access-Client-Secret: ${SCL_CF_ACCESS_CLIENT_SECRET}" \
           -H "Authorization: Bearer ${WORKER_TOKEN}"

   - If `"connected": false` (either `ghLoggedIn` or `gitHookedUp` is false), **complete Case A below right now BEFORE launching `claude`** (first resolving `NEXUS_GIT_REMOTE` if not already known).
   - **Why this is 100% consistent with `corhub`:** `/github-auth` writes strictly to `/workspace/.config/` (`gh auth login --with-token`, `corhub-github-auth --hookup`, and `git ls-remote`) without touching `/workspace/corhub/`, `/workspace/corhub/nexus/`, or `.nexus-git/`. As long as the token is scoped **only** to `<owner>/nexus-<project-slug>` (`Contents: Read and write`, with an expiry — never adding Target Repos during stand-up), `corhub`'s Launch Checks L1–L8 and Initialization Step 1(b) pass cleanly on the first run with zero credential halt.
3. **One-time Persistent Claude Code Login (Default — Remote Control Ready):**
   - Workers default to persistent interactive Claude OAuth (`CLAUDE_CONFIG_DIR=/workspace/.config/claude`) rather than `CLAUDE_CODE_OAUTH_TOKEN`, so credentials survive redeploys and **`/remote-control`** works from the Claude mobile app or `claude.ai/code`.
   - Before launching Claude Code (or if Claude prompts to sign in), check if `/workspace/.config/claude/.credentials.json` exists via `/files` MCP (or see if Claude asks for login in `/tmux`). If not signed in yet, guide the user:
     1. Open **`https://${WORKER_HOST}/terminal`** in your browser.
     2. Run `claude auth login` and choose **claude.ai** subscription.
     3. Open the printed OAuth URL in your browser, approve sign-in, copy the one-time verification code, and paste it back into `/terminal`.
     4. Return here and say **`done`** (the login is now persisted in `/workspace/.config/claude/` across future restarts and redeploys).
   - *(Optional Remote Control: Once Claude Code is running interactively in `claude-work`, the user can run `/remote-control` (or `/rc`) in `/terminal` or via the orchestrator to mirror the live session to their phone or `claude.ai/code`.)*
4. **Launch or Resume Claude Code (`cc-launch` — Auto-Resumes & Auto-Enables `--remote-control`):**
   - Always launch from `/workspace/corhub/nexus` (required by `corhub` L2). The worker ships `/usr/local/bin/cc-launch` and defaults `"remoteControlAtStartup": true` in `/workspace/.config/claude/settings.json`:
     - **Normal launch / restart recovery (Default):** Run **`cc-launch`** inside the `claude-work` tmux session.
       - Automatically passes **`--remote-control`** whenever persistent OAuth credentials exist (`CLAUDE_CONFIG_DIR/.credentials.json`) and `CLAUDE_CODE_OAUTH_TOKEN` is unset (pass `cc-launch --no-rc` to opt out).
       - On a **brand-new worker** (no `lastSessionId`), it runs `claude --remote-control` from `/workspace/corhub/nexus`.
       - After a **container restart, Railway redeploy, or `corhub` restart-only stop** (I5 existing project, L4 R2 pull, L7 `nexus/CLAUDE.md` changed), it automatically runs `claude --remote-control --resume <lastSessionId>` (never bare `claude --resume`, which opens a TUI picker menu!), bringing **both** the session and Remote Control back online automatically.
       - You can also inspect `lastSessionId` directly from `GET ${WORKER_URL}/claude-state` (or `GET ${WORKER_URL}/orchestration/status`).
     - **Explicit fresh session (clean slate):** Only if the user asks for a brand-new conversation, run **`cc-launch --fresh`**.
   - **After any `--resume` launch:** Send a first message immediately (e.g. `"Resumed after restart — please run launch checks L1–L8 and report status."`) because `corhub` requires L1–L8 to re-run in full on every `--resume` launch.

5. **First-Run `corhub` Initialization & Ongoing GitHub Repo Access:**
   - Send any first message to Claude Code to trigger `corhub`'s 8 launch checks (L1–L8).
   - **Project repository URL (`nexus-<project-slug>`):** When `corhub` reaches Initialization Step 1(a), supply `NEXUS_GIT_REMOTE` (already verified via `/github-auth` in Step 2 above, so Initialization Step 1(b) passes immediately and I1(c)–I5 run straight through!). If `NEXUS_GIT_REMOTE` was not yet collected, check GitHub access (`gh auth status`, connected GitHub MCP/tool, or `git credential fill` verified against `https://api.github.com/user`) to offer creating a new `nexus-<project-slug>` repo (only `README.md` on `main`) or ask the user for the URL.
   - **Interactive GitHub Auth (NEVER paste tokens into chat or Claude Code — use the `/github-auth` browser page!):**
     Use the worker's password-masked **`/github-auth`** web page during Step 2 pre-launch stand-up (Case A), whenever a token expires/needs re-scoping, or later when `corhub` adds Target or Reference Repos (Cases B & C):

     **Case A — Granting worker `<project-slug>` primary access to `<owner>/nexus-<project-slug>` (Pre-Launch Stand-Up or Recovery):**
     Give the user these exact steps (filling in real `<owner>`, `<project-slug>`, and the pre-filled link):
     1. **Create a Fine-Grained GitHub Token scoped ONLY to `<owner>/nexus-<project-slug>`** *(per `corhub`'s Credentials rule, do not add Target Repos yet—they are added later via `/corhub-target-repo-setup`)*:
        - Open https://github.com/settings/personal-access-tokens/new
        - **Token name:** `corhub-nexus-<project-slug>`
        - **Resource owner:** `<owner>` (e.g. `2ndcortex-labs`)
        - **Expiration:** Pick an expiry (e.g. 90 days)
        - **Repository access:** Choose **Only select repositories** → select **`<owner>/nexus-<project-slug>`**
        - **Repository permissions:** Set **Contents** → **Read and write** *(Metadata: Read-only is auto-selected)*
        - Click **Generate token** and copy the `github_pat_...` token *(never paste it into chat)*.
     2. **Grant `<project-slug>` access via its pre-filled repo-access page:**
        - Open **`https://${WORKER_HOST}/github-auth?mode=primary&purpose=nexus&repo=https://github.com/<owner>/nexus-<project-slug>`** in your browser (Cloudflare Access will verify your login).
        - Confirm the page shows **Worker: `<project-slug>`** and **Repo: `<owner>/nexus-<project-slug>`**, paste the token into the masked **GitHub Fine-Grained Token** box, and click **Grant `<project-slug>` access to `<owner>/nexus-<project-slug>`**.
        - Wait for the green banner confirming **`Worker '<project-slug>' now has verified access to <owner>/nexus-<project-slug>`**.
     3. **Come back here and say `done`** — re-verify `GET ${WORKER_URL}/github-auth/status` returns `"connected": true`, then launch Claude (if during pre-launch stand-up) or send `done` via `./scripts/send-and-wait.sh "${PROJECT_SLUG}" "done"` (if recovering a running session).

     **Case B — Granting `<project-slug>` access to a Target or private Reference repo under the SAME GitHub owner:**
     - Tell the user to open their existing fine-grained token on GitHub (**Settings → Developer settings → Personal access tokens → Fine-grained tokens → Edit**), add `<owner>/<repo>` under **Repository access**, and save. **No re-entry on `/github-auth` is needed**—just say `done`!

     **Case C — Granting `<project-slug>` access to a Target or private Reference repo under a DIFFERENT GitHub owner:**
     1. Guide the user to create a fine-grained token at https://github.com/settings/personal-access-tokens/new with **Resource owner** set to `<other-owner>`, **Repository access** limited to `<other-owner>/<repo>`, and **Contents** set to **Read and write** (for a Target Repo) or **Read-only** (for a Reference Repo).
     2. Give them the **pre-filled link**:
        - Target repo: **`https://${WORKER_HOST}/github-auth?mode=owner&purpose=target&repo=<plain-repo-url>`**
        - Reference repo: **`https://${WORKER_HOST}/github-auth?mode=owner&purpose=reference&repo=<plain-repo-url>`**
        They confirm the worker & repo pills, paste the token, click **Grant `<project-slug>` access to `<other-owner>/<repo>`**, wait for the green verified banner, and say `done`.

     *(Optional CLI fallback: the user can still open `https://${WORKER_HOST}/terminal`, press `Ctrl-b c`, and run `/workspace/corhub/bin/corhub-github-auth` if they prefer a terminal.)*
   - **Target & Reference Repos:** After `nexus/` initializes, `corhub` notes the `"Terse bullets"` output style and prompts to add a **Target Repository** (`/corhub-target-repo-setup`, which also runs `git push --dry-run` to verify write access) and any **Reference Repositories** (`/corhub-reference-repo-setup`, read-only clones under `/workspace/reference/`).
   - **Out-of-folder permissions:** Claude Code will ask permission the first time the session reaches a folder outside `nexus/` (such as a target or reference repo), which the operator/human approves.

6. **First-Stand-Up Charter Seeding, Tooling Secrets & Roadwork Engagement (`Roadwork` & `Utility`):**
   - **Check Charter seeding via `/files` MCP:**
     - `🚧 Roadwork`: check whether `/workspace/corhub/nexus/roadwork/charter.md` exists (after `nexus/` is initialized).
     - `🔧 Utility`: check whether `/workspace/charter.md` exists.
   - If the Build System does **not** have `charter.md` yet AND the crew's `super-docs` folder contains a compiled, non-stub `charter.md`:
     - Verify membrane purity first (zero mentions of `super-docs`, `Super`, `northstar.md`, `manifesto.md`, `geometry.md`, or `cc-dispatch`).
     - Hand the contents of `charter.md` to Claude Code in **natural Operator voice** via `./scripts/send-and-wait.sh`:
       - *Roadwork:* Use Roadwork's native zero-interview receive command so Chief saves it verbatim to `nexus/roadwork/charter.md` and commits cleanly via `nexus-git` *(never write directly into `/workspace/corhub/nexus/` via `/files`)*:
         ```text
         /roadwork-charter folder
         ## charter
         <verbatim charter.md content>
         ```
       - *Utility:* Ask Claude Code to save it at `/workspace/charter.md` and reference it from `/workspace/CLAUDE.md`.
   - **Roadwork Crews — Configure Guidebook Templates & Continue via `references/roadwork-engagement.md`:** Wire the Works' org-wide guidebook template store (`/roadwork-config guidebook-templates https://cc-dispatch-works.<domain>/api/guidebook-templates`, with Bearer auth configured out-of-band) in Phase 0.5, then follow `references/roadwork-engagement.md` through the interactive **`/roadwork-atlas`** interview (`vision: interview intent: interview architecture: interview`), pulling applicable Works guidebook templates (listed in `super-docs.sh hydrate` and `BRIEF.md`) at the Phase 3 guidebook offer, Atlas activation checkpoint, destination proposal checkpoint, navigation/sanity check, and the per-item lifecycle (`/roadwork-inventory`, `O1` offers, `spec accepted`, `/roadwork-make`, `/roadwork-verify-and-archive`).
   - **Check per-crew tooling secrets:** Run `./scripts/crew-secrets.sh list "${PROJECT_SLUG}"` and compare loaded key names against any tooling secret names declared in the crew's `BRIEF.md`. Inject approved pool keys via `copy-from` or ask the Operator for any missing third-party tooling keys (never paste values in chat).

## 4. Execute Remote MCP Tools (`/tmux` & `/files`)

### Option A: Shell helper (`scripts/mcp-call.sh` — works in both Codex Cloud and Antigravity / Gemini CLI)
Use `./scripts/mcp-call.sh` to list or call MCP tools on the worker over SSE/JSON-RPC:

- **List available tools on `/tmux` or `/files`:**

      ./scripts/mcp-call.sh "${PROJECT_SLUG}" tmux tools/list '{}'
      ./scripts/mcp-call.sh "${PROJECT_SLUG}" files tools/list '{}'

- **Inspect tmux sessions, panes, or terminal output read-only (works even while paused; note: 3rd arg is an MCP JSON-RPC method like `tools/list` or `tools/call`, never `status` — use `./scripts/wait-for-claude.sh "${PROJECT_SLUG}" --state` for live Claude/pause state):**

      ./scripts/mcp-call.sh "${PROJECT_SLUG}" tmux tools/call '{"name":"list-sessions","arguments":{}}'
      ./scripts/mcp-call.sh "${PROJECT_SLUG}" tmux tools/call '{"name":"list-panes","arguments":{}}'
      ./scripts/mcp-call.sh "${PROJECT_SLUG}" tmux tools/call '{"name":"capture-pane","arguments":{"paneId":"%0"}}'

- **Read the Directive 2 verification report via `/files`:**

      ./scripts/mcp-call.sh "${PROJECT_SLUG}" files tools/call '{"name":"read_file","arguments":{"path":"/workspace/.corhub-instance-report.txt"}}'

- **Call a mutating tool on `/tmux` (e.g., launch/auto-resume Claude or run a shell command in pane `%0` — exits `42` immediately on HTTP `423 Locked` if `paused_by_human`):**

      ./scripts/mcp-call.sh "${PROJECT_SLUG}" tmux tools/call '{"name":"execute-command","arguments":{"paneId":"%0","command":"cc-launch","rawMode":true}}'

### Option B: Native MCP Servers in Antigravity / Gemini CLI (Zero Secrets on Disk)
Register the worker's `/tmux` and `/files` endpoints in `~/.gemini/config/mcp_config.json` via `scripts/mcp-bridge.sh` (which loads `SCL_*` live from Google Secret Manager or shell env and derives the bearer token in memory):

    ./scripts/mcp-config.sh "${PROJECT_SLUG}" --write

*(Run without `--write` to preview the JSON snippet first.)*

## 5. Event-Driven Turn Loop (Knowing When Claude Code Finishes or Needs Input)
Every worker container installs non-blocking Claude Code lifecycle hooks in `/workspace/.config/claude/settings.json` (`CLAUDE_CONFIG_DIR`, outside `/workspace/corhub/` so `corhub` stays clean) and exposes authenticated `GET /claude-state` and `GET /claude-state/wait` endpoints on `gateway.mjs`.

**Recommended single-step interactive loop (1 agent call per turn, zero polling):**
1. **First-launch note:** Right after launching `cd /workspace/corhub/nexus && claude`, wait ~5 seconds and capture the tmux pane once to clear any one-time startup/trust dialog before hooks take over.
2. **Send a prompt AND wait for Claude's reply in one step:**

       ./scripts/send-and-wait.sh "${PROJECT_SLUG}" "Your next prompt for Claude Code" --max-wait 300

   *(For prompts with quotes or special characters, pipe via `--stdin`. Multiline newlines are collapsed to spaces by default so tmux does not submit prematurely; pass `--keep-newlines` only if needed.)*
   - **When `state` is `"idle"` (`Stop` hook, exit `0`):** `lastMessage` contains Claude Code's clean final reply directly from its transcript—read it and decide your next prompt!
   - **When `state` is `"waiting_permission"` or `"waiting_input"` (`PermissionRequest` / `Notification` hook, exit `0`):** Capture the `claude-work` tmux pane via `/tmux` MCP to view the exact interactive dialog (e.g., folder permission or question) and either respond or notify the human.
   - **When exit code is `42` (`state: "paused_by_human"` / `orchestrationPaused: true`) or `/tmux` returns `423 Locked`:** **STOP sending prompts immediately!** The Crew (Claude Code) is still running, but **Super write access is locked** because Operator control (Barge) or Chat/Advised mode is active.
     - **Never call `POST /orchestration/resume` on your own** or try to bypass the lock.
     - Report clearly to the Operator (never say bare *"release the pause via /control, Dispatch, or /cc-super-resume"* — assume the Operator is not inside Claude Code):
       > *"✋ Super write access on `<project-slug>` is locked (Operator control / Barge is active; the Crew itself is still running). Standing by — to hand control back to me, do any one of:*
       > - ***Dispatch (`https://cc-dispatch-works.${SCL_CF_DOMAIN}`):** click the purple **`Super: Paused`** pill on `<project-slug>`'s card (or switch `<project-slug>` to **⚡ Auto** in **💬 Chats**).*
       > - ***Crew control page (`https://${WORKER_HOST}/control`):** click **`Resume Super on <project-slug>`** (or click the purple **`⏸ Super Paused`** pill in `/terminal`).*
       > - ***Inside the Crew's Claude Code chat** (`/terminal` or Claude Remote Control — not this Super chat): send `/cc-super-resume`.*
       > *Let me know once you've handed control back!"*
     - Read-only inspection (`capture-pane`, `/files`, `GET /claude-state`) remains allowed while paused. If the user asks you to wait automatically for them to finish, run `./scripts/wait-for-claude.sh "${PROJECT_SLUG}" --wait-for-resume --max-wait 300`.
   - **When exit code is `43` (`RATION_COOLDOWN`):** The crew's priority/quota governor throttled the automated send (e.g., Conservation mode on P2/P3 or hourly turn/token cap). Report the `reason` and `retryAfterSec` to the user — they can wait, change priority (`P0`–`P3`), or click **⚡ Boost 30m** on `https://cc-dispatch-works.${SCL_CF_DOMAIN}`. *(Short cooldowns <= 120s are auto-waited by `send-and-wait.sh` unless `--no-ration-wait` is passed.)*
   - **If exit code is `124` (timeout):** The prompt **was already sent**—do **not** re-run `send-and-wait.sh` (that would double-send). Instead, capture the tmux pane or resume waiting with `./scripts/wait-for-claude.sh "${PROJECT_SLUG}" --after-seq <seq>`.

*(Fine-grained control: `./scripts/wait-for-claude.sh "${PROJECT_SLUG}" --state`, `--after-seq <N>`, and `--wait-for-resume` remain available whenever you send input manually or pause for operator intervention. **How to pause for Operator judgement:** in an interactive chat session like Antigravity or Codex, pause **directly in the chat stream** — optionally posting a non-blocking `./scripts/dispatch.sh progress "${PROJECT_SLUG}" "Waiting for Operator judgement: ..." --phase blocked` ping before yielding — instead of blocking in a shell call. Reserve `./scripts/request-feedback.sh "${PROJECT_SLUG}" "<question>" --wait --max-wait 600` strictly for headless/unattended runs with no interactive Operator chat attached.)*

### Model Efficiency & Cache-Aware Switching
Be actively mindful of Claude 5h/7d plan quota and metered API/OpenRouter spend on every shift:
- **Act on directional cues & group by level (no cache thrashing):** Switching models mid-session forces the new model to re-read the conversation (breaking the prompt cache). On Roadwork crews, follow Chief's model cue above `O1` directly: **`switch now`** → send `/model <family>` immediately (for `heavy` skills: `atlas`, `destination`, `nav-to-destination`, `navsanity`, `intentify`, `specplan`, `make`, `map`, `guidebook`, `charter`, `audit`); **`step down to <model> for the <k> lower steps offered`** → switch down (e.g. `sonnet` for runs of `some`/`routine` skills: `ingest`, `tasksplit`, `verify-and-archive`, `spark`, `intent-insights`, `inventory`, `config`) and work those steps together; **`stay` / `stay; one lower step earns no switch`** → stay put. On Utility crews, run `sonnet` by default and switch to `opus` only for hard architecture/debugging streaks.
- **Plan by level & keep context lean:** Switching is free at session start and cheap right after `/compact`. Read `/roadwork-inventory`'s counts-by-level line at shift start to group same-level steps on one model, run `/compact` or start fresh at clean task boundaries, and read written docs via `/files` MCP instead of asking CC/Chief to print them.
- **Respond to quota & billing mode:** On crews showing high 5h/7d usage in Dispatch — or metered `anthropic-api` / `openrouter` crews — batch `some`/`routine` work aggressively on `sonnet` (or `haiku` for `routine`) and reserve `opus` strictly for `heavy` steps (see `shared/PLAYBOOK.md` §7 and `references/roadwork-engagement.md`).

## 6. Human Web Terminal (`/terminal`) & Super Control (`/control`)
- Share **`https://${WORKER_HOST}/terminal`** when the user wants to view or type in the live `claude-work` tmux session in their browser.
- Share **`https://${WORKER_HOST}/control`** when the user wants a one-tap mobile/browser toggle to pause or resume Super writes (even while Claude is mid-turn). Direct prompts sent from Claude Remote Control or `/terminal` also trigger **Auto-Pause** automatically (announcing `⏸ Super paused` in chat), and the user can send `/cc-super-pause` or `/cc-super-resume` directly in Claude chat.

## 7. Dispatch Orderbook & Periodic Progress Protocol (`scripts/dispatch.sh`)
Every Works has a persistent Cloudflare D1 (SQLite, 60-day retention) Dispatch Orderbook & Progress Hub at **`https://cc-dispatch-works.${SCL_CF_DOMAIN}`** keyed strictly by `<project-slug>`:
- **Pulling Work (In Due Course):** When ready for the next task, atomically claim the highest-priority queued order for this crew:

      ./scripts/dispatch.sh claim "${PROJECT_SLUG}"

  If an order is returned (`order != null`), `export SCL_ACTIVE_ORDER_ID="<order.id>"` and lead the build on Claude Code using the order's `title` and `payload`.
- **Periodic Progress Updates (Live In-Chat Beats + Durable Feed + Auto-Heartbeat):**
  1. **In-Chat Live Progress Beats (Non-Blocking):** Never cook silently for 10+ turns while the Operator is watching in Antigravity/Codex. Maintain a live 3–8 step arc checklist (`update_steps` in Antigravity) and whenever a stage changes **or** `send-and-wait.sh` returns `progressBeat.due === true` (randomized every **2–4 Crew turns** or **10–20 minutes**), write a crisp **2–3 line update right in the Operator chat** (`📍 Now`, `✓ Done` + preview/doc link if relevant, `→ Next`) *without pausing for input* unless a real gate/blocker is hit.
  2. **Narrative & Milestone updates to Dispatch (standing rule):** Post a concise narrative progress update at every Roadwork stage or key transition (`planning`, `building`, `verifying`, `blocked`, `done`), on `progressBeat.due` during long stretches (non-blocking — never use `request-feedback.sh` for routine status), and at the end of every shift:

         ./scripts/dispatch.sh progress "${PROJECT_SLUG}" "Finished API routes and running test suite" --order "${SCL_ACTIVE_ORDER_ID}" --phase verifying --percent 80

  3. **Automatic turn heartbeats:** With `SCL_ACTIVE_ORDER_ID` exported (or `--order <id>` passed to `send-and-wait.sh`), every completed Claude turn automatically posts a `heartbeat` entry to `/api/workers/${PROJECT_SLUG}/progress`.
- **Completing or Failing an Order:**

      ./scripts/dispatch.sh complete "${PROJECT_SLUG}" "${SCL_ACTIVE_ORDER_ID}" "Deployed preview site" --result '{"url":"https://..."}'

- **Querying Progress (Single Crew or Entire Works):**
  - This crew: `./scripts/dispatch.sh feed "${PROJECT_SLUG}" --limit 25` (`GET /api/workers/<slug>/progress`)
  - All Works work: `./scripts/dispatch.sh feed --limit 50` (`GET /api/progress`)

## 8. Ephemeral Super Context (`scripts/super-docs.sh`), Works Crew Discovery & Operator Persona
- **Works Crew Discovery:** Run `./scripts/roster-discover.sh` (or `--json`) to list all provisioned `cc-*` / `rw-*` crews from Dispatch, with live statuses, pause/feedback flags, and queued/active order counts.
- **Hydrate on Shift Start:** When `SCL_SUPER_DOCS_REPO` is configured, run `./scripts/super-docs.sh hydrate "${PROJECT_SLUG}"` on Turn 1 to pull the Works' `shared/PLAYBOOK.md`, parent Project docs (`northstar.md`, `manifesto.md`, `geometry.md`, cross-plane `projects/<project>/DECISIONS.md`, and Commissioner-owned `projects/<project>/COMMISSIONER_NOTES.md`), the entire `crews/${PROJECT_SLUG}/` folder (`PLAYBOOK_local.md`, `BRIEF.md`, `HANDOFF.md`, local `DECISIONS.md`, and `notes/**`), list the Works-wide **Guidebook Templates** catalog (`guidebooks/*.md` — read any full template via `./scripts/super-docs.sh guidebook-read <slug>`), and fetch live Dispatch orders + CC status.
- **Commissioner ↔ Super Handshake:** Check `projects/<project>/COMMISSIONER_NOTES.md` (read-only for Supers), `author: commissioner` Work Orders, and any `standup_docs_updated` Super Advice on Turn 1. If a Commissioner revised `charter.md` on a running Crew, obey the **Charter Guard** (do not silently overwrite the Crew's seeded charter — ask the Operator first). Report outcomes back via `HANDOFF.md`, `DECISIONS.md`, and `dispatch.sh progress` so the Commissioner sees them on its next review. Never mention `COMMISSIONER_NOTES.md` or the Commissioner to CC.
- **6-Step Super Decision Rubric (Strict Precedence on Every Non-Trivial Ruling):**
  1. *Red Lines & Invariants* (zero secrets, Plane A/B secrets boundary, ToS billing boundary, membrane purity — never trade away).
  2. *Mission & Non-Goals* (`northstar.md`).
  3. *Ranked Trade-Offs* (`manifesto.md`).
  4. *Cross-Plane Consistency* (`geometry.md` + `projects/<project>/DECISIONS.md` — check contract ownership before any shared schema/API/auth/UX change).
  5. *Reversibility & Blast Radius* (two-way local door → decide autonomously; one-way door / contract break / prod / ToS / unsettled ambiguity → pause directly in Operator chat with 2–3 options + recommendation, plus optional non-blocking `dispatch.sh progress --phase blocked` ping; use `request-feedback.sh --wait` only when headless).
  6. *Log the Ruling* (local → `crews/<slug>/DECISIONS.md`; cross-plane/project-wide → `projects/<project>/DECISIONS.md` via `./scripts/super-docs.sh project-save`).
- **Guidebook Template Awareness:** Know which Works guidebook templates exist (`guidebooks/*.md`), wire `/roadwork-config guidebook-templates https://cc-dispatch-works.<domain>/api/guidebook-templates` on every Roadwork crew standup, pull relevant org templates natively via `/roadwork-guidebook` during Atlas/Destination setup, and when a shift surfaces a durable org-wide SOP, vendor ruling, MCP rule, or coding convention, flag it to the Operator so it can be added to `<gh-org>/cc-dispatch-super-docs/guidebooks/` via **`cc-super-guidebook`**.
- **Strict Operator Persona:** When sending prompts via `send-and-wait.sh`, always speak directly **as the Operator** in natural human phrasing. Never reveal to CC that you are an AI agent/Super acting on the Operator's behalf, and never mention `super-docs`, `cc-super`, `PLAYBOOK.md`, `HANDOFF.md`, or Dispatch order IDs in CC prompts.
- **End-of-Shift Handoff:** Always post a final progress update (`./scripts/dispatch.sh progress "${PROJECT_SLUG}" ...`), update `HANDOFF.md` and local `DECISIONS.md` inside `./scripts/super-docs.sh path "${PROJECT_SLUG}"`, save via `./scripts/super-docs.sh save "${PROJECT_SLUG}" "<short summary>"` (and `./scripts/super-docs.sh project-save "<project>" "<summary>"` if any cross-plane ruling was added to `projects/<project>/DECISIONS.md`).
- **Operator Visual Review (`/workspace/preview/` & Live App Preview):** Every crew has a dedicated private preview origin (`https://${PROJECT_SLUG}-preview.${SCL_CF_DOMAIN}`) served from `127.0.0.1:8081` behind Cloudflare Access:
  - **Saved files (`/workspace/preview/`):** Ask CC naturally (in Operator persona) to save HTML reports, interactive mockups, diagrams, screenshots, PDFs, or static bundles into `/workspace/preview/` → served at `/__files/<name>` (and linked automatically on the crew's Dispatch card and `/terminal` bar).
  - **Live dev server:** Ask CC to run a local web app on `127.0.0.1` port `3000`, `5173`, `4321`, `8000`, `4000`, or `8088` → auto-proxied (HTTP + WebSocket HMR) at the root of `https://${PROJECT_SLUG}-preview.${SCL_CF_DOMAIN}` and shown as a **`🚀 Live App`** badge on the crew's Dispatch card and `/terminal` bar.
  - Include the private preview URL in `request-feedback.sh`, Dispatch progress updates, or `HANDOFF.md` whenever requesting Operator visual review.

## Per-Crew Tooling Secret Stores (`crew-secrets.sh`)

Each Crew has its own isolated **tooling secret store** in the Works' GCP Secret Manager (`crew-tooling-<slug>`) for dev/build/CLI tooling credentials (e.g., scoped GitHub PATs, Wrangler preview tokens, npm/GHCR registry tokens, MCP/browser tooling keys) — **strictly distinct** from any project app/production operational secret stores.

- **List key names only (never values):** `./scripts/crew-secrets.sh list <slug>`
- **Copy an Operator-approved tooling secret into a Crew (zero values printed to chat):**
  `./scripts/crew-secrets.sh copy-from <slug> cce-tooling-pool <KEY> [--as <TARGET_KEY>]`
- **Inject a newly generated/piped tooling secret (never pass raw values as CLI args):**
  `printf '%s' "$VAL" | ./scripts/crew-secrets.sh set <slug> <KEY> --from-stdin`
- **Remove a tooling secret:** `./scripts/crew-secrets.sh unset <slug> <KEY>`
- **Re-sync GSM → live container (`POST /secrets/sync`, zero restart via `0600` env file + `tmux set-environment`) + Railway vars:**
  `./scripts/crew-secrets.sh sync <slug>`
- **Operator zero-transcript browser drop-in:** When a brand-new third-party tooling secret must come from the human Operator, hand them the crew's password-masked link **`https://${WORKER_HOST}/tooling-secrets?key=<KEY_NAME>`** (persists `0600` on `/workspace/.config/crew-secrets.env` + hot-injects live into `tmux` with zero restart — never ask the Operator to paste secrets in chat).
- **Hard guardrails:** Never copy from `cce-orchestrator-admin` or `cce-orchestrator-shared`; never overwrite reserved platform/billing keys (`SCL_*`, `MCP_BEARER_TOKEN`, `ANTHROPIC_*`, `CF_TUNNEL_TOKEN`); never record secret values in `super-docs` (names/scopes only in `BRIEF.md`).
