#!/usr/bin/env bash
# Runtime role guard for Superintendent crew-driving scripts.
# Blocks crew driving (tmux / send-and-wait / wait-for-claude) from a Works Admin
# session or an unflagged call inside the cc-dispatch-works admin repository.
#
# Exit code 44: blocked by Works Admin / Superintendent session boundary.

cc_require_super_session() {
  local script_dir="${1:?script_dir required}"
  local role="${CC_SESSION_ROLE:-}"

  if [ "${role}" = "admin" ]; then
    echo "ERROR [session-role-guard]: Superintendent crew-driving commands are blocked in a Works Admin session. Open a separate Superintendent chat session in CC Dispatch Works (https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md)." >&2
    exit 44
  fi

  # Inside the cc-dispatch-works admin checkout (deploy-dispatch.sh present),
  # callers must explicitly declare CC_SESSION_ROLE=super (set only by Superintendent sessions).
  # Inside the lightweight cc-super runtime repo (no deploy-dispatch.sh), all calls are Super by default.
  if [ -f "${script_dir}/deploy-dispatch.sh" ] && [ "${role}" != "super" ]; then
    echo "ERROR [session-role-guard]: Refusing to drive a Crew from the Works Admin checkout without CC_SESSION_ROLE=super. If you are in a Works Admin session, stop and open a separate Superintendent chat session (https://github.com/2ndcortex-labs/cc-dispatch-super/blob/main/README.md)." >&2
    exit 44
  fi
}
