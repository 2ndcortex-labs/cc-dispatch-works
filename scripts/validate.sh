#!/usr/bin/env bash
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "1. Checking Node.js runtime version (>=22 required)..."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "ERROR: Node.js >=22 required, found $(node -v)" >&2
  exit 1
fi

echo "2. Checking executable bits on repository scripts..."
for script in \
  scripts/cc-init.sh \
  scripts/load-env.sh \
  scripts/org-profile.sh \
  scripts/works-setup-gsm.sh \
  scripts/init-works-repos.sh \
  scripts/install-railway-cli.sh \
  scripts/derive-token.sh \
  scripts/provision-cf-tunnel.sh \
  scripts/mcp-call.sh \
  scripts/mcp-bridge.sh \
  scripts/mcp-config.sh \
  scripts/wait-for-claude.sh \
  scripts/send-and-wait.sh \
  scripts/session-role-guard.sh \
  scripts/session-role.sh \
  scripts/request-feedback.sh \
  scripts/dispatch.sh \
  scripts/super-docs.sh \
  scripts/crew-secrets.sh \
  scripts/project-factory.sh \
  scripts/super-preflight.sh \
  scripts/roster-discover.sh \
  scripts/sync-cc-super.sh \
  scripts/crew-billing.sh \
  scripts/deploy-dispatch.sh \
  scripts/validate.sh \
  templates/railway-worker/entrypoint.sh \
  templates/railway-worker/cc-launch \
  scripts/session-boundary-hook.mjs \
  templates/railway-worker/claude-hook.mjs \
  templates/railway-worker/claude-statusline.mjs; do
  if [ ! -x "${script}" ]; then
    echo "ERROR: ${script} is not executable. Run: chmod +x ${script} && git update-index --chmod=+x ${script}" >&2
    exit 1
  fi
done

echo "3. Checking Bash syntax..."
bash -n \
  scripts/cc-init.sh \
  scripts/load-env.sh \
  scripts/org-profile.sh \
  scripts/works-setup-gsm.sh \
  scripts/init-works-repos.sh \
  scripts/install-railway-cli.sh \
  scripts/derive-token.sh \
  scripts/provision-cf-tunnel.sh \
  scripts/mcp-call.sh \
  scripts/mcp-bridge.sh \
  scripts/mcp-config.sh \
  scripts/wait-for-claude.sh \
  scripts/send-and-wait.sh \
  scripts/session-role-guard.sh \
  scripts/session-role.sh \
  scripts/request-feedback.sh \
  scripts/dispatch.sh \
  scripts/super-docs.sh \
  scripts/crew-secrets.sh \
  scripts/project-factory.sh \
  scripts/super-preflight.sh \
  scripts/roster-discover.sh \
  scripts/sync-cc-super.sh \
  scripts/crew-billing.sh \
  scripts/deploy-dispatch.sh \
  scripts/validate.sh \
  templates/railway-worker/entrypoint.sh \
  templates/railway-worker/cc-launch

echo "4. Checking Node.js syntax on orchestration-control.mjs, gateway.mjs, claude-hook.mjs, fleet-dashboard/worker.mjs, and gsm-fetch.mjs..."
node --check templates/railway-worker/orchestration-control.mjs
node --check templates/railway-worker/preview-server.mjs
node --check templates/railway-worker/crew-secrets.mjs
node --check templates/railway-worker/crew-repos.mjs
node --check templates/railway-worker/gateway.mjs
node --check templates/railway-worker/claude-hook.mjs
node --check templates/railway-worker/claude-statusline.mjs
node --check templates/fleet-dashboard/orderbook.mjs
node --check templates/fleet-dashboard/railway.mjs
node --check templates/fleet-dashboard/docs.mjs
node --check templates/fleet-dashboard/worker.mjs
node --check scripts/gsm-fetch.mjs
node --check scripts/session-boundary-hook.mjs

echo "5. Running gateway.mjs unit & routing smoke tests..."
node --input-type=module << 'NODE_EOF'
import http from 'node:http';
import assert from 'node:assert/strict';

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.TMUX_MCP_PORT = '18001';
process.env.TTYD_PORT = '17681';

const { server, resolveTarget } = await import('./templates/railway-worker/gateway.mjs');

const upstream = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ proxiedPath: req.url }));
});

await new Promise((r) => upstream.listen(18001, '127.0.0.1', r));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

try {
  const healthRes = await fetch(`${base}/health`);
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.status, 'ok');

  const unauthRes = await fetch(`${base}/tmux/sse`);
  assert.equal(unauthRes.status, 401);

  const authRes = await fetch(`${base}/tmux/sse`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(authRes.status, 200);
  const body = await authRes.json();
  assert.equal(body.proxiedPath, '/tmux/sse');

  const msgRes = await fetch(`${base}/tmux/message?sessionId=test123`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(msgRes.status, 200);
  const msgBody = await msgRes.json();
  assert.equal(msgBody.proxiedPath, '/tmux/message?sessionId=test123');

  assert.deepEqual(resolveTarget('/files/sse'), { port: 8002, path: '/files/sse' });
  assert.deepEqual(resolveTarget('/files/message?sessionId=abc'), { port: 8002, path: '/files/message?sessionId=abc' });
  assert.deepEqual(resolveTarget('/terminal'), { port: 17681, path: '/terminal' });
  assert.equal(resolveTarget('/tmuxfoo'), null);

  const notFoundRes = await fetch(`${base}/unknown`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(notFoundRes.status, 404);

  console.log('All gateway smoke tests passed!');
} finally {
  server.close();
  upstream.close();
}
NODE_EOF

echo "6. Testing deterministic token derivation..."
TEST_OUT="$(SCL_MCP_BASE_SECRET="unit-test-secret" ./scripts/derive-token.sh "sample-slug")"
if [ "${#TEST_OUT}" -ne 64 ]; then
  echo "ERROR: Expected 64-char hex token from derive-token.sh, got: ${TEST_OUT}" >&2
  exit 1
fi

echo "7. Testing shared env loader (safe dotenv parsing & precedence)..."
TMP_ENV_FILE="$(mktemp)"
trap 'rm -f "${TMP_ENV_FILE}" "${TMP_MCP_CFG:-}"' EXIT
cat << 'ENV_EOF' > "${TMP_ENV_FILE}"
# Comment line
SCL_TEST_PLAIN=hello-world
export SCL_TEST_QUOTED="quoted value"
SCL_TEST_OVERRIDE=from-file
ENV_EOF
LOAD_OUT="$(
  SCL_ENV_SOURCE="" SCL_GCP_PROJECT="" SCL_USE_GSM=0 SCL_ENV_FILE="${TMP_ENV_FILE}" SCL_TEST_OVERRIDE="from-shell" \
    bash -c 'source ./scripts/load-env.sh && printf "%s|%s|%s|%s\n" "${SCL_TEST_PLAIN}" "${SCL_TEST_QUOTED}" "${SCL_TEST_OVERRIDE}" "${SCL_ENV_SOURCE}"'
)"
if [ "${LOAD_OUT}" != "hello-world|quoted value|from-shell|dotenv:${TMP_ENV_FILE}" ]; then
  echo "ERROR: Unexpected load-env.sh output: ${LOAD_OUT}" >&2
  exit 1
fi

echo "8. Testing Antigravity / Gemini CLI zero-secret MCP config generator..."
TMP_MCP_CFG="$(mktemp)"
rm -f "${TMP_MCP_CFG}"
SCL_GCP_PROJECT="unit-test-proj" ./scripts/mcp-config.sh "demo-app" --write "${TMP_MCP_CFG}" >/dev/null
python3 - "${TMP_MCP_CFG}" << 'PY_EOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    cfg = json.load(fh)
servers = cfg["mcpServers"]
assert "rw-demo-app-tmux" in servers
assert "rw-demo-app-files" in servers
assert servers["rw-demo-app-tmux"]["args"] == ["demo-app", "tmux"]
assert servers["rw-demo-app-files"]["args"] == ["demo-app", "files"]
assert servers["rw-demo-app-tmux"]["env"]["SCL_GCP_PROJECT"] == "unit-test-proj"
raw = json.dumps(cfg)
assert "Bearer" not in raw and "SECRET" not in raw
PY_EOF

echo "9. Testing gsm-fetch.mjs offline JWT signing and payload decoding..."
node --input-type=module << 'NODE_EOF'
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { loadServiceAccount, createSignedJwt, decodeSecretPayload } from './scripts/gsm-fetch.mjs';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const saObj = {
  project_id: 'demo-gcp-proj',
  client_email: 'orchestrator-ro@demo-gcp-proj.iam.gserviceaccount.com',
  private_key: privateKey,
};
const b64 = Buffer.from(JSON.stringify(saObj), 'utf8').toString('base64');
const loaded = loadServiceAccount({ SCL_GCP_SA_KEY_B64: b64 });
assert.equal(loaded.project_id, 'demo-gcp-proj');
assert.equal(loaded.client_email, saObj.client_email);

const jwt = createSignedJwt(loaded, 1700000000);
const [hdrB64, payB64, sigB64] = jwt.split('.');
const verifier = crypto.createVerify('RSA-SHA256');
verifier.update(`${hdrB64}.${payB64}`);
verifier.end();
assert.equal(verifier.verify(publicKey, Buffer.from(sigB64, 'base64url')), true);

const claims = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8'));
assert.equal(claims.iss, saObj.client_email);
assert.equal(claims.exp, 1700003600);

const decoded = decodeSecretPayload({
  payload: { data: Buffer.from('SCL_CF_DOMAIN=mytunnels.fyi\n', 'utf8').toString('base64') },
});
assert.equal(decoded, 'SCL_CF_DOMAIN=mytunnels.fyi\n');
console.log('gsm-fetch.mjs unit tests passed!');
NODE_EOF

echo "10. Testing multi-org profile isolation (separate Secret Managers & non-colliding MCP entries)..."
TMP_ORGS_DIR="$(mktemp -d)"
TMP_MOCK_BIN="$(mktemp -d)"
TMP_MULTI_MCP="$(mktemp)"
rm -f "${TMP_MULTI_MCP}"
trap 'rm -f "${TMP_ENV_FILE:-}" "${TMP_MCP_CFG:-}" "${TMP_MULTI_MCP:-}"; rm -rf "${TMP_ORGS_DIR:-}" "${TMP_MOCK_BIN:-}"' EXIT

cat << 'GCLOUD_MOCK' > "${TMP_MOCK_BIN}/gcloud"
#!/bin/sh
proj=""; sec=""
for arg in "$@"; do
  case "$arg" in
    --project=*) proj="${arg#--project=}" ;;
    --secret=*)  sec="${arg#--secret=}" ;;
  esac
done
if [ "${sec}" = "cc-dispatch-shared" ] || [ "${sec}" = "cce-orchestrator-shared" ]; then
  printf 'SCL_CF_DOMAIN=%s.example.com\nSCL_CF_ACCESS_CLIENT_ID=cid-%s\nSCL_CF_ACCESS_CLIENT_SECRET=csec-%s\n' "${proj}" "${CLOUDSDK_ACTIVE_CONFIG_NAME:-default}" "${proj}"
  exit 0
fi
exit 1
GCLOUD_MOCK
chmod +x "${TMP_MOCK_BIN}/gcloud"

SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/org-profile.sh init acme --gcp-project acme-gcp --gcloud-config cfg-acme >/dev/null
SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/org-profile.sh init beta --gcp-project beta-gcp --gcloud-config cfg-beta >/dev/null

ORG_LIST="$(SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/org-profile.sh list | tr '\n' ',')"
if [ "${ORG_LIST}" != "acme,beta," ]; then
  echo "ERROR: Unexpected org-profile list: ${ORG_LIST}" >&2
  exit 1
fi

ACME_OUT="$(
  PATH="${TMP_MOCK_BIN}:${PATH}" SCL_ORGS_DIR="${TMP_ORGS_DIR}" SCL_ORG="acme" SCL_ENV_SOURCE="" SCL_GCP_PROJECT="" SCL_CF_DOMAIN="" SCL_CF_ACCESS_CLIENT_ID="" \
    bash -c 'source ./scripts/load-env.sh && printf "%s|%s|%s\n" "${SCL_CF_DOMAIN}" "${SCL_CF_ACCESS_CLIENT_ID}" "${SCL_ENV_SOURCE}"'
)"
BETA_OUT="$(
  PATH="${TMP_MOCK_BIN}:${PATH}" SCL_ORGS_DIR="${TMP_ORGS_DIR}" SCL_ORG="beta" SCL_ENV_SOURCE="" SCL_GCP_PROJECT="" SCL_CF_DOMAIN="" SCL_CF_ACCESS_CLIENT_ID="" \
    bash -c 'source ./scripts/load-env.sh && printf "%s|%s|%s\n" "${SCL_CF_DOMAIN}" "${SCL_CF_ACCESS_CLIENT_ID}" "${SCL_ENV_SOURCE}"'
)"
if [ "${ACME_OUT}" != "acme-gcp.example.com|cid-cfg-acme|org:acme/gcp-secret-manager:acme-gcp" ]; then
  echo "ERROR: Unexpected acme org load output: ${ACME_OUT}" >&2
  exit 1
fi
if [ "${BETA_OUT}" != "beta-gcp.example.com|cid-cfg-beta|org:beta/gcp-secret-manager:beta-gcp" ]; then
  echo "ERROR: Unexpected beta org load output: ${BETA_OUT}" >&2
  exit 1
fi

SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/mcp-config.sh --org acme billing --write "${TMP_MULTI_MCP}" >/dev/null
SCL_ORGS_DIR="${TMP_ORGS_DIR}" ./scripts/mcp-config.sh --org beta billing --write "${TMP_MULTI_MCP}" >/dev/null
python3 - "${TMP_MULTI_MCP}" << 'PY_EOF'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    servers = json.load(fh)["mcpServers"]
assert "rw-acme-billing-tmux" in servers and "rw-acme-billing-files" in servers
assert "rw-beta-billing-tmux" in servers and "rw-beta-billing-files" in servers
assert servers["rw-acme-billing-tmux"]["args"] == ["--org", "acme", "billing", "tmux"]
assert servers["rw-beta-billing-tmux"]["args"] == ["--org", "beta", "billing", "tmux"]
assert servers["rw-acme-billing-tmux"]["env"]["SCL_ORG"] == "acme"
assert servers["rw-beta-billing-tmux"]["env"]["SCL_ORG"] == "beta"
PY_EOF

echo "11. Testing Claude Code hook handler (claude-hook.mjs) and gateway /claude-state long-poll..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hook-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const transcriptFile = path.join(tmpDir, 'transcript.jsonl');

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = path.join(tmpDir, 'orchestration-lock.json');
process.env.AG_TICKET_FILE = path.join(tmpDir, 'ag-tickets.json');
process.env.CLAUDE_LAST_SESSION_FILE = path.join(tmpDir, 'last-session.json');
process.env.CLAUDE_TELEMETRY_FILE = path.join(tmpDir, 'telemetry.json');
process.env.OPERATOR_FEEDBACK_FILE = path.join(tmpDir, 'operator-feedback.json');
process.env.RATION_POLICY_FILE = path.join(tmpDir, 'ration-policy.json');

const { handleHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const authHeaders = { Authorization: 'Bearer test-secret-token-12345' };

try {
  // Unauthenticated /claude-state must be rejected
  const unauth = await fetch(`${base}/claude-state`);
  assert.equal(unauth.status, 401);

  // Initial missing file returns unknown / seq 0
  const initRes = await fetch(`${base}/claude-state`, { headers: authHeaders });
  assert.equal(initRes.status, 200);
  const initState = await initRes.json();
  assert.equal(initState.state, 'unknown');
  assert.equal(initState.seq, 0);

  // 1. UserPromptSubmit -> working (seq 1)
  const s1 = handleHookPayload({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: '/workspace/corhub/nexus' }, stateFile);
  assert.equal(s1.state, 'working');
  assert.equal(s1.seq, 1);

  // 2. PermissionRequest -> waiting_permission (seq 2)
  const s2 = handleHookPayload({
    hook_event_name: 'PermissionRequest',
    session_id: 's1',
    tool_name: 'Bash',
    tool_input: { command: 'git status' },
  }, stateFile);
  assert.equal(s2.state, 'waiting_permission');
  assert.equal(s2.seq, 2);
  assert.equal(s2.toolName, 'Bash');

  // 3. Stop -> idle (seq 3) and extracts clean last assistant reply from JSONL transcript
  fs.writeFileSync(
    transcriptFile,
    [
      JSON.stringify({ message: { role: 'user', content: 'Hello' } }),
      JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'All 8 launch checks passed.' }] } }),
    ].join('\n') + '\n'
  );
  const s3 = handleHookPayload({
    hook_event_name: 'Stop',
    session_id: 's1',
    transcript_path: transcriptFile,
  }, stateFile);
  assert.equal(s3.state, 'idle');
  assert.equal(s3.seq, 3);
  assert.equal(s3.lastMessage, 'All 8 launch checks passed.');

  // 4. Notification(idle_prompt) must be ignored (no duplicate wakeup)
  const sIgnored = handleHookPayload({
    hook_event_name: 'Notification',
    notification_type: 'idle_prompt',
    message: 'Claude is waiting',
  }, stateFile);
  assert.equal(sIgnored.seq, 3);

  // 5. Fast-finish race test: wait with afterSeq=1 returns immediately because seq=3 & idle
  const fastRes = await fetch(`${base}/claude-state/wait?afterSeq=1&timeout=5`, { headers: authHeaders });
  assert.equal(fastRes.status, 200);
  const fastBody = await fastRes.json();
  assert.equal(fastBody.timedOut, false);
  assert.equal(fastBody.seq, 3);
  assert.equal(fastBody.lastMessage, 'All 8 launch checks passed.');

  // 6. Real-time async long-poll wakeup: start wait(afterSeq=3), fire Stop 150ms later
  const waitPromise = fetch(`${base}/claude-state/wait?afterSeq=3&timeout=5`, { headers: authHeaders }).then((r) => r.json());
  setTimeout(() => {
    handleHookPayload({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, stateFile);
    handleHookPayload({
      hook_event_name: 'Stop',
      session_id: 's1',
      last_assistant_message: 'Next turn complete!',
    }, stateFile);
  }, 150);

  const asyncBody = await waitPromise;
  assert.equal(asyncBody.timedOut, false);
  assert.equal(asyncBody.state, 'idle');
  assert.equal(asyncBody.seq, 5);
  assert.equal(asyncBody.lastMessage, 'Next turn complete!');
  console.log('Claude hook & /claude-state/wait long-poll tests passed!');
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "12. Testing send-and-wait.sh single-step send + event-driven wait end-to-end..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-wait-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const sessionFile = `/tmp/cc-session-unit-test-sw-demo-sw.env`;

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = path.join(tmpDir, 'orchestration-lock.json');
process.env.AG_TICKET_FILE = path.join(tmpDir, 'ag-tickets.json');
process.env.CLAUDE_LAST_SESSION_FILE = path.join(tmpDir, 'last-session.json');
process.env.CLAUDE_TELEMETRY_FILE = path.join(tmpDir, 'telemetry.json');
process.env.OPERATOR_FEEDBACK_FILE = path.join(tmpDir, 'operator-feedback.json');
process.env.RATION_POLICY_FILE = path.join(tmpDir, 'ration-policy.json');

const { handleHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');

let sseRes = null;
let capturedCommand = null;

// Mock supergateway + tmux-mcp server
const mockTmux = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/tmux/sse') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    sseRes = res;
    res.write('event: endpoint\ndata: /tmux/message?sessionId=s1\n\n');
    return;
  }
  if (req.method === 'POST' && req.url.startsWith('/tmux/message')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(202).end();
      const msg = JSON.parse(body);
      if (msg.id === undefined) return; // notification
      let result = {};
      if (msg.method === 'initialize') {
        result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock-tmux', version: '1.0' } };
      } else if (msg.method === 'tools/list') {
        result = {
          tools: [
            { name: 'list-sessions', inputSchema: { type: 'object', properties: {} } },
            { name: 'list-windows', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } } },
            { name: 'list-panes', inputSchema: { type: 'object', properties: { windowId: { type: 'string' } } } },
            { name: 'execute-command', inputSchema: { type: 'object', properties: { paneId: { type: 'string' }, command: { type: 'string' }, rawMode: { type: 'boolean' }, noEnter: { type: 'boolean' } } } },
          ],
        };
      } else if (msg.method === 'tools/call') {
        const { name, arguments: args } = msg.params;
        if (name === 'list-sessions') {
          result = { content: [{ type: 'text', text: JSON.stringify([{ id: '$0', name: 'claude-work' }]) }] };
        } else if (name === 'list-windows') {
          result = { content: [{ type: 'text', text: JSON.stringify([{ id: '@0', name: 'main' }]) }] };
        } else if (name === 'list-panes') {
          result = { content: [{ type: 'text', text: JSON.stringify([{ id: '%0', active: true }]) }] };
        } else if (name === 'execute-command') {
          capturedCommand = args;
          result = { content: [{ type: 'text', text: 'sent' }] };
          // Simulate Claude Code processing then firing Stop hook 100ms later
          setTimeout(() => {
            handleHookPayload({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, stateFile);
            handleHookPayload({
              hook_event_name: 'Stop',
              session_id: 's1',
              last_assistant_message: 'Tests green!',
            }, stateFile);
          }, 100);
        }
      }
      if (sseRes) {
        sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
      }
    });
    return;
  }
  res.writeHead(404).end();
});

await new Promise((r) => mockTmux.listen(0, '127.0.0.1', r));
process.env.TMUX_MCP_PORT = String(mockTmux.address().port);

const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const gwPort = server.address().port;

fs.writeFileSync(
  sessionFile,
  `export WORKER_URL="http://127.0.0.1:${gwPort}"\nexport WORKER_TOKEN="test-secret-token-12345"\n`
);

try {
  const { code, stdout, stderr } = await new Promise((resolve) => {
    const child = spawn('./scripts/send-and-wait.sh', ['--org', 'unit-test-sw', 'demo-sw', 'run the\ntest suite', '--max-wait', '10'], {
      env: { ...process.env, CC_SESSION_ROLE: 'super', SCL_CF_ACCESS_CLIENT_ID: 'cid', SCL_CF_ACCESS_CLIENT_SECRET: 'csec' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (c) => resolve({ code: c, stdout: out, stderr: err }));
  });

  assert.equal(code, 0, `send-and-wait.sh exited ${code}: ${stderr}`);
  assert.deepEqual(capturedCommand, {
    paneId: '%0',
    command: 'run the test suite',
    rawMode: true,
    noEnter: false,
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.state, 'idle');
  assert.equal(parsed.seq, 2);
  assert.equal(parsed.paneId, '%0');
  assert.equal(parsed.lastMessage, 'Tests green!');
  assert.equal(parsed.timedOut, false);
  console.log('send-and-wait.sh end-to-end test passed!');
} finally {
  if (sseRes) sseRes.end();
  server.close();
  mockTmux.close();
  fs.rmSync(sessionFile, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "13. Testing gateway.mjs /github-auth web form, CSRF guard, and token handoff..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-auth-test-'));
const mockBinDir = path.join(tmpDir, 'bin');
const xdgDir = path.join(tmpDir, 'xdg');
fs.mkdirSync(mockBinDir, { recursive: true });
fs.mkdirSync(path.join(xdgDir, 'corhub'), { recursive: true });

const ghLog = path.join(tmpDir, 'gh-stdin.txt');
const credLog = path.join(tmpDir, 'cred-store.txt');

const mockGh = path.join(mockBinDir, 'gh');
fs.writeFileSync(
  mockGh,
  `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  cat > "${ghLog}"
  grep -q "^github_pat_good" "${ghLog}"
  exit $?
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  [ -f "${ghLog}" ]
  exit $?
fi
exit 0
`,
  { mode: 0o755 }
);

const mockCorhubAuth = path.join(mockBinDir, 'corhub-github-auth');
fs.writeFileSync(mockCorhubAuth, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

const mockCredHelper = path.join(xdgDir, 'corhub', 'corhub-git-credential');
fs.writeFileSync(
  mockCredHelper,
  `#!/bin/sh
if [ "$1" = "store" ]; then
  cat > "${credLog}"
  exit 0
fi
if [ "$1" = "erase" ]; then
  rm -f "${credLog}"
  exit 0
fi
exit 0
`,
  { mode: 0o755 }
);

const mockGit = path.join(mockBinDir, 'git');
fs.writeFileSync(
  mockGit,
  `#!/bin/sh
if [ "$1" = "ls-remote" ]; then
  case "$2" in
    https://corhub.*)
      grep -q "password=github_pat_owner_ok" "${credLog}" 2>/dev/null
      exit $?
      ;;
    *)
      grep -q "^github_pat_good" "${ghLog}" 2>/dev/null
      exit $?
      ;;
  esac
fi
exit 0
`,
  { mode: 0o755 }
);

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-worker';
process.env.XDG_CONFIG_HOME = xdgDir;
process.env.GH_BIN = mockGh;
process.env.GIT_BIN = mockGit;
process.env.CORHUB_AUTH_SCRIPT = mockCorhubAuth;

const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  // Unauthenticated GET must return 401
  const unauth = await fetch(`${base}/github-auth`);
  assert.equal(unauth.status, 401);
  const unauthStatus = await fetch(`${base}/github-auth/status`);
  assert.equal(unauthStatus.status, 401);

  // Pre-login /github-auth/status reports connected: false
  const preStatusRes = await fetch(`${base}/github-auth/status`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(preStatusRes.status, 200);
  const preStatus = await preStatusRes.json();
  assert.equal(preStatus.ok, true);
  assert.equal(preStatus.worker, 'demo-worker');
  assert.equal(preStatus.connected, false);

  // Authenticated via Cloudflare Access JWT returns granular worker + repo heading & button
  const pageRes = await fetch(`${base}/github-auth?mode=primary&purpose=nexus&repo=${encodeURIComponent('https://github.com/acme/nexus-demo-worker')}`, {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
  });
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.ok(html.includes('Grant demo-worker access to acme/nexus-demo-worker'));
  assert.ok(html.includes('Worker: demo-worker'));
  assert.ok(html.includes('Repo: acme/nexus-demo-worker'));
  assert.ok(html.includes('type="password"'));
  assert.ok(html.includes('id="status-badge"'));
  assert.ok(!html.includes("resultEl.style.display = 'none'"));

  // Missing X-Requested-With: fetch must be blocked (CSRF guard)
  const csrfRes = await fetch(`${base}/github-auth`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'github_pat_good_123' }),
  });
  assert.equal(csrfRes.status, 403);

  // Primary login with target repo verifies both gh login AND repo ls-remote
  const primaryRes = await fetch(`${base}/github-auth`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ token: 'github_pat_good_123', mode: 'primary', repoUrl: 'https://github.com/acme/nexus-demo-worker' }),
  });
  assert.equal(primaryRes.status, 200);
  const primaryBody = await primaryRes.json();
  assert.equal(primaryBody.ok, true);
  assert.equal(primaryBody.mode, 'primary');
  assert.equal(primaryBody.repo, 'acme/nexus-demo-worker');
  assert.ok(primaryBody.message.includes("Worker 'demo-worker' now has verified access to acme/nexus-demo-worker"));
  assert.equal(fs.readFileSync(ghLog, 'utf8').trim(), 'github_pat_good_123');

  // Post-login /github-auth/status reports connected: true (ghLoggedIn + gitHookedUp)
  const postStatusRes = await fetch(`${base}/github-auth/status`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(postStatusRes.status, 200);
  const postStatus = await postStatusRes.json();
  assert.equal(postStatus.connected, true);
  assert.equal(postStatus.ghLoggedIn, true);
  assert.equal(postStatus.gitHookedUp, true);

  // Different-owner repo login succeeds and verifies ls-remote
  const ownerRes = await fetch(`${base}/github-auth`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ token: 'github_pat_owner_ok', mode: 'owner', repoUrl: 'https://github.com/other-org/app.git' }),
  });
  assert.equal(ownerRes.status, 200);
  const ownerBody = await ownerRes.json();
  assert.equal(ownerBody.ok, true);
  assert.equal(ownerBody.owner, 'other-org');
  assert.ok(ownerBody.message.includes("Worker 'demo-worker' now has verified access to other-org/app"));

  // Different-owner bad token is erased and returns 422
  const badOwnerRes = await fetch(`${base}/github-auth`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ token: 'github_pat_bad', repoUrl: 'https://github.com/other-org/app' }),
  });
  assert.equal(badOwnerRes.status, 422);
  assert.equal(fs.existsSync(credLog), false);

  console.log('/github-auth web form & token handoff tests passed!');
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "14. Testing persistent Claude auth default (CLAUDE_CONFIG_DIR & optional SCL_CLAUDE_CODE_OAUTH_TOKEN)..."
grep -q '^ENV CLAUDE_CONFIG_DIR=/workspace/\.config/claude$' templates/railway-worker/Dockerfile

TMP_CLAUDE_CFG="$(mktemp -d)"
printf '{"theme":"dark"}\n' > "${TMP_CLAUDE_CFG}/settings.json"
CLAUDE_CONFIG_DIR="${TMP_CLAUDE_CFG}" CLAUDE_CODE_OAUTH_TOKEN="" bash -c '
  eval "$(awk "/^configure_claude_hooks\(\)/{f=1} f{print} f && /^NODE_EOF$/{seen=1} seen && /^}$/{exit}" templates/railway-worker/entrypoint.sh)"
  configure_claude_hooks
'
python3 - "${TMP_CLAUDE_CFG}" << 'PY_EOF'
import json, os, sys
cfg_dir = sys.argv[1]
with open(os.path.join(cfg_dir, "settings.json"), "r", encoding="utf-8") as fh:
    cfg = json.load(fh)
assert cfg.get("theme") == "dark", "existing settings in CLAUDE_CONFIG_DIR must be preserved"
assert cfg.get("remoteControlAtStartup") is True, "remoteControlAtStartup must default to true in persistent interactive mode"
assert cfg.get("statusLine", {}).get("command") == "node /app/claude-statusline.mjs", "statusLine collector must be configured"
for ev in ("UserPromptSubmit", "PreToolUse", "Stop", "PermissionRequest", "Notification"):
    assert ev in cfg.get("hooks", {}), f"missing hook {ev}"
for skill in ("cc-super-pause", "cc-super-resume"):
    p = os.path.join(cfg_dir, "skills", skill, "SKILL.md")
    assert os.path.isfile(p), f"missing user-level skill {p}"
PY_EOF
rm -rf "${TMP_CLAUDE_CFG}"

# cc-init.sh --mode bootstrap must succeed without SCL_CLAUDE_CODE_OAUTH_TOKEN
TMP_BOOTSTRAP_HOME="$(mktemp -d)"
mkdir -p "${TMP_BOOTSTRAP_HOME}/.local/bin"
printf '#!/bin/sh\necho "railway 4.3.0"\nexit 0\n' > "${TMP_BOOTSTRAP_HOME}/.local/bin/railway"
chmod +x "${TMP_BOOTSTRAP_HOME}/.local/bin/railway"
HOME="${TMP_BOOTSTRAP_HOME}" \
PATH="${TMP_BOOTSTRAP_HOME}/.local/bin:${PATH}" \
SCL_SECRET_PROVIDER="shell" \
SCL_ENV_SOURCE="" \
SCL_ORG="" \
SCL_GCP_PROJECT="" \
SCL_CF_DOMAIN="example.com" \
SCL_CF_ACCESS_CLIENT_ID="cid.access" \
SCL_CF_ACCESS_CLIENT_SECRET="cfast_secret" \
SCL_MCP_BASE_SECRET="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" \
SCL_CF_ACCOUNT_ID="acct123" \
SCL_CF_ZONE_ID="zone123" \
SCL_CF_API_TOKEN="cftok" \
SCL_RAILWAY_API_TOKEN="rwtok" \
SCL_CLAUDE_CODE_OAUTH_TOKEN="" \
  ./scripts/cc-init.sh --mode bootstrap --skip-validate >/dev/null
rm -rf "${TMP_BOOTSTRAP_HOME}"
echo "Persistent Claude auth default tests passed!"

echo "15. Testing Auto-Pause, /cc-super-pause & /cc-super-resume, /control web toggle, and 423 tmux write lock..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'barge-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const lockFile = path.join(tmpDir, 'orchestration-lock.json');
const ticketFile = path.join(tmpDir, 'ag-tickets.json');
const sessionFile = `/tmp/cc-session-unit-test-barge-demo-barge.env`;

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-barge';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = lockFile;
process.env.AG_TICKET_FILE = ticketFile;
process.env.CLAUDE_LAST_SESSION_FILE = path.join(tmpDir, 'last-session.json');
process.env.CLAUDE_TELEMETRY_FILE = path.join(tmpDir, 'telemetry.json');
process.env.OPERATOR_FEEDBACK_FILE = path.join(tmpDir, 'operator-feedback.json');
process.env.RATION_POLICY_FILE = path.join(tmpDir, 'ration-policy.json');

let tmuxWriteCount = 0;
let tmuxReadCount = 0;

// Mock tmux-mcp backend to verify read-only passes while paused & writes are blocked
const mockTmux = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const rpc = JSON.parse(body || '{}');
    if (rpc.method === 'tools/call' && rpc.params?.name === 'capture-pane') {
      tmuxReadCount += 1;
    } else if (rpc.method === 'tools/call') {
      tmuxWriteCount += 1;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result: { ok: true } }));
  });
});

await new Promise((r) => mockTmux.listen(0, '127.0.0.1', r));
process.env.TMUX_MCP_PORT = String(mockTmux.address().port);

const { processHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const bearerHeaders = { Authorization: 'Bearer test-secret-token-12345', 'Content-Type': 'application/json' };
const cfHeaders = { 'Cf-Access-Jwt-Assertion': 'fake-jwt' };

try {
  // 1. Register AG prompt ticket via /orchestration/expect-prompt + POST /tmux/message (deduped to 1 single-use ticket!)
  const expRes = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ prompt: 'Run launch checks   now' }),
  });
  assert.equal(expRes.status, 200);

  const agTmuxSend = await fetch(`${base}/tmux/message`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'execute-command', arguments: { paneId: '%0', command: 'Run launch checks now', rawMode: true } } }),
  });
  assert.equal(agTmuxSend.status, 200);

  const agTurn = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: 'Run launch checks now' });
  assert.equal(agTurn.state.state, 'working');
  assert.equal(agTurn.state.orchestrationPaused, false);
  assert.equal(agTurn.hookOutput, null);

  // 1b. Direct native /tmux MCP write (without calling /orchestration/expect-prompt) ALSO auto-tickets cleanly
  const directTmux = await fetch(`${base}/tmux/message`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'execute-command', arguments: { paneId: '%0', command: 'Direct MCP prompt', rawMode: true } } }),
  });
  assert.equal(directTmux.status, 200);
  const directTurn = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: 'Direct MCP prompt' });
  assert.equal(directTurn.state.state, 'working');
  assert.equal(directTurn.state.orchestrationPaused, false);
  assert.equal(directTurn.hookOutput, null);

  // Reset write counter before paused-mode lock assertions
  tmuxWriteCount = 0;

  // 2. Unticketed human prompt (even matching the earlier already-consumed AG prompt text!) -> AUTO-BARGE + one-time chat notice
  const bargeTurn = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: 'Run launch checks now' });
  assert.equal(bargeTurn.state.state, 'paused_by_human');
  assert.equal(bargeTurn.state.orchestrationPaused, true);
  assert.equal(bargeTurn.state.pausedReason, 'auto-barge');
  assert.ok(bargeTurn.hookOutput, 'first auto-barge transition must emit hook notice');
  assert.ok(bargeTurn.hookOutput.systemMessage.includes('Super paused'));
  assert.ok(bargeTurn.hookOutput.hookSpecificOutput.additionalContext.includes('/cc-super-resume'));

  // 3. Follow-up human message while already paused -> stays paused, NO repeated banner spam
  const followUp = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: 'Also inspect invoice.ts' });
  assert.equal(followUp.state.state, 'paused_by_human');
  assert.equal(followUp.state.orchestrationPaused, true);
  assert.equal(followUp.hookOutput, null);

  // 4. Hard gate on gateway.mjs while paused:
  //    a) /orchestration/expect-prompt returns 423 Locked
  const lockedExp = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ prompt: 'AG trying to intrude' }),
  });
  assert.equal(lockedExp.status, 423);

  //    b) /tmux mutating call (execute-command) returns 423 Locked and never hits backend
  const blockedWrite = await fetch(`${base}/tmux/message`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'execute-command', arguments: { paneId: '%0', command: 'echo hi' } } }),
  });
  assert.equal(blockedWrite.status, 423);
  const blockedWriteJson = await blockedWrite.json();
  assert.equal(blockedWriteJson.id, 7);
  assert.ok(blockedWriteJson.error.message.includes('ORCHESTRATION_PAUSED'));
  assert.equal(tmuxWriteCount, 0);

  //    c) /tmux read-only call (capture-pane) is STILL allowed while paused
  const allowedRead = await fetch(`${base}/tmux/message`, {
    method: 'POST',
    headers: bearerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'capture-pane', arguments: { paneId: '%0' } } }),
  });
  assert.equal(allowedRead.status, 200);
  assert.equal(tmuxReadCount, 1);

  //    d) send-and-wait.sh exits 42 cleanly without touching tmux
  fs.writeFileSync(
    sessionFile,
    `export WORKER_URL="${base}"\nexport WORKER_TOKEN="test-secret-token-12345"\n`,
    { mode: 0o600 }
  );
  const swResult = await new Promise((resolve) => {
    const child = spawn('./scripts/send-and-wait.sh', ['--org', 'unit-test-barge', 'demo-barge', 'Hello while paused', '--max-wait', '5'], {
      env: { ...process.env, CC_SESSION_ROLE: 'super', SCL_ORG: 'unit-test-barge', SCL_CF_ACCESS_CLIENT_ID: 'cid', SCL_CF_ACCESS_CLIENT_SECRET: 'csec' },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
  assert.equal(swResult.code, 42);
  const swParsed = JSON.parse(swResult.out);
  assert.equal(swParsed.state, 'paused_by_human');
  assert.equal(tmuxWriteCount, 0);

  // 5. Async /claude-state/wait?mode=resume wakes up immediately on /cc-super-resume
  const resumeWait = fetch(`${base}/claude-state/wait?mode=resume&timeout=5`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  }).then((r) => r.json());
  setTimeout(() => {
    const resTurn = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: '/cc-super-resume' });
    assert.equal(resTurn.state.orchestrationPaused, false);
    assert.ok(resTurn.hookOutput.systemMessage.includes('Super resumed'));
  }, 150);
  const resumed = await resumeWait;
  assert.equal(resumed.timedOut, false);
  assert.equal(resumed.orchestrationPaused, false);

  // 6. /control web page + CSRF guard + /orchestration/pause & /resume
  const ctrlRes = await fetch(`${base}/control`, { headers: cfHeaders });
  assert.equal(ctrlRes.status, 200);
  const ctrlHtml = await ctrlRes.text();
  assert.ok(ctrlHtml.includes('Super Control — demo-barge'));
  assert.ok(ctrlHtml.includes('Pause Super on demo-barge'));
  assert.ok(ctrlHtml.includes('/cc-super-pause'));

  const csrfFail = await fetch(`${base}/orchestration/pause`, { method: 'POST', headers: cfHeaders });
  assert.equal(csrfFail.status, 403);

  const webPause = await fetch(`${base}/orchestration/pause`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ source: 'web-control' }),
  });
  assert.equal(webPause.status, 200);
  const webPauseJson = await webPause.json();
  assert.equal(webPauseJson.paused, true);
  assert.equal(webPauseJson.state, 'paused_by_human');

  const webResume = await fetch(`${base}/orchestration/resume`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ source: 'web-control' }),
  });
  assert.equal(webResume.status, 200);
  const webResumeJson = await webResume.json();
  assert.equal(webResumeJson.paused, false);

  // 7. Explicit /cc-super-pause (and legacy /cc-chauf-barge) with inline instruction
  const explicitBarge = processHookPayload({ hook_event_name: 'UserPromptSubmit', prompt: '/cc-super-pause check auth.ts' });
  assert.equal(explicitBarge.state.orchestrationPaused, true);
  assert.equal(explicitBarge.state.pausedReason, 'slash-command');
  assert.ok(explicitBarge.hookOutput.hookSpecificOutput.additionalContext.includes('addressing the user'));

  console.log('Auto-Pause, /cc-super-pause & /cc-super-resume, /control, and 423 lock tests passed!');
} finally {
  server.close();
  mockTmux.close();
  fs.rmSync(sessionFile, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "16. Testing persistent lastSessionId across restarts and cc-launch --resume helper..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-test-'));
const workspaceDir = path.join(tmpDir, 'workspace');
const nexusDir = path.join(workspaceDir, 'corhub', 'nexus');
const configDir = path.join(workspaceDir, '.config', 'claude');
const stateFile = path.join(tmpDir, 'claude-state.json');
const lockFile = path.join(configDir, 'orchestration-lock.json');
const lastSessionFile = path.join(configDir, 'last-session.json');
const mockClaude = path.join(tmpDir, 'mock-claude');

fs.mkdirSync(nexusDir, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(
  mockClaude,
  '#!/bin/sh\nprintf "%s|%s\\n" "$(pwd -P)" "$*"\n',
  { mode: 0o755 }
);

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-resume';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = lockFile;
process.env.CLAUDE_LAST_SESSION_FILE = lastSessionFile;
process.env.CLAUDE_TELEMETRY_FILE = path.join(tmpDir, 'telemetry.json');
process.env.OPERATOR_FEEDBACK_FILE = path.join(tmpDir, 'operator-feedback.json');
process.env.RATION_POLICY_FILE = path.join(tmpDir, 'ration-policy.json');

const { processHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const realNexusDir = fs.realpathSync(nexusDir);

try {
  // 1. Brand-new worker (no last-session.json): cc-launch starts plain `claude` in corhub/nexus
  const freshBoot = spawnSync('./templates/railway-worker/cc-launch', [], {
    encoding: 'utf8',
    env: { ...process.env, WORKSPACE_DIR: workspaceDir, CLAUDE_CONFIG_DIR: configDir, CLAUDE_LAST_SESSION_FILE: lastSessionFile, CLAUDE_BIN: mockClaude },
  });
  assert.equal(freshBoot.status, 0);
  assert.equal(freshBoot.stdout.trim(), `${realNexusDir}|`);

  // 2. Hook records session_id persistently in last-session.json
  const turn = processHookPayload({ hook_event_name: 'Stop', session_id: 'sess_restart_42', cwd: nexusDir, last_assistant_message: 'Ready.' });
  assert.equal(turn.state.lastSessionId, 'sess_restart_42');
  assert.equal(fs.existsSync(lastSessionFile), true);

  // 3. Simulate container restart by deleting ephemeral /tmp/claude-state.json
  fs.rmSync(stateFile, { force: true });

  const stRes = await fetch(`${base}/claude-state`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  });
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.equal(st.state, 'unknown');
  assert.equal(st.lastSessionId, 'sess_restart_42');

  const ctrlRes = await fetch(`${base}/control`, {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
  });
  assert.equal(ctrlRes.status, 200);
  const ctrlHtml = await ctrlRes.text();
  assert.ok(ctrlHtml.includes('claude --resume sess_restart_42'));

  // 4. After restart (before .credentials.json): cc-launch resumes without --remote-control so unauthenticated login never fails
  const baseEnv = {
    ...process.env,
    WORKSPACE_DIR: workspaceDir,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_LAST_SESSION_FILE: lastSessionFile,
    CLAUDE_BIN: mockClaude,
    CLAUDE_CODE_OAUTH_TOKEN: '',
  };
  const resumedNoCreds = spawnSync('./templates/railway-worker/cc-launch', [], { encoding: 'utf8', env: baseEnv });
  assert.equal(resumedNoCreds.status, 0);
  assert.equal(resumedNoCreds.stdout.trim(), `${realNexusDir}|--resume sess_restart_42`);

  // 5. Once persistent interactive OAuth (.credentials.json) exists: cc-launch enables --remote-control by default + --resume
  fs.writeFileSync(path.join(configDir, '.credentials.json'), '{"claudeAiOauth":{}}\n', { mode: 0o600 });
  const resumedWithRc = spawnSync('./templates/railway-worker/cc-launch', [], { encoding: 'utf8', env: baseEnv });
  assert.equal(resumedWithRc.status, 0);
  assert.equal(resumedWithRc.stdout.trim(), `${realNexusDir}|--remote-control --resume sess_restart_42`);

  // 6. --no-rc opt-out omits --remote-control
  const resumedNoRc = spawnSync('./templates/railway-worker/cc-launch', ['--no-rc'], { encoding: 'utf8', env: baseEnv });
  assert.equal(resumedNoRc.status, 0);
  assert.equal(resumedNoRc.stdout.trim(), `${realNexusDir}|--resume sess_restart_42`);

  // 7. Headless CLAUDE_CODE_OAUTH_TOKEN automatically omits --remote-control
  const headlessResume = spawnSync('./templates/railway-worker/cc-launch', [], {
    encoding: 'utf8',
    env: { ...baseEnv, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-dummy' },
  });
  assert.equal(headlessResume.status, 0);
  assert.equal(headlessResume.stdout.trim(), `${realNexusDir}|--resume sess_restart_42`);

  // 8. Explicit `cc-launch --fresh` starts a brand-new session with --remote-control
  const explicitFresh = spawnSync('./templates/railway-worker/cc-launch', ['--fresh'], { encoding: 'utf8', env: baseEnv });
  assert.equal(explicitFresh.status, 0);
  assert.equal(explicitFresh.stdout.trim(), `${realNexusDir}|--remote-control`);

  console.log('Persistent lastSessionId & cc-launch --resume tests passed!');
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "17. Testing Fleet Dashboard Cloudflare Worker (token parity, auth gate, /api/fleet, & Pause/Resume)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const mod = await import('./templates/fleet-dashboard/worker.mjs');
const worker = mod.default;

// 1. Web Crypto HMAC token derivation must match scripts/derive-token.sh byte-for-byte
const baseSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const expectedTok = execFileSync('./scripts/derive-token.sh', ['test-worker'], {
  encoding: 'utf8',
  env: { ...process.env, SCL_SECRET_PROVIDER: 'shell', SCL_MCP_BASE_SECRET: baseSecret },
}).trim();
const derivedTok = await mod.deriveWorkerToken(baseSecret, 'test-worker');
assert.equal(derivedTok, expectedTok);

const env = {
  CF_ACCOUNT_ID: 'acct-123',
  CF_DOMAIN: 'mytunnels.fyi',
  ORG_NAME: '2ndcortex-labs',
  CF_API_TOKEN: 'cf-secret-token',
  CF_ACCESS_CLIENT_ID: 'cid.access',
  CF_ACCESS_CLIENT_SECRET: 'cfast_secret',
  MCP_BASE_SECRET: baseSecret,
};

// 2. Unauthenticated request without Cloudflare Access JWT must be rejected (403)
const unauthRes = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/'), env);
assert.equal(unauthRes.status, 403);

// 3. Authenticated HTML dashboard renders with security headers
const htmlRes = await worker.fetch(
  new Request('https://cc-orchestrations.mytunnels.fyi/', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
  }),
  env
);
assert.equal(htmlRes.status, 200);
assert.equal(htmlRes.headers.get('X-Frame-Options'), 'DENY');
const html = await htmlRes.text();
assert.ok(html.includes('CC Dispatch Works'));
assert.ok(html.includes('2ndcortex-labs'));
assert.ok(!html.includes(baseSecret), 'must never leak MCP_BASE_SECRET in HTML');

// 4. Mock Cloudflare Tunnel API + live worker probes for GET /api/fleet & POST toggle
const origFetch = globalThis.fetch;
let pausedCalledAuth = '';
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (s.includes('/cfd_tunnel')) {
    return new Response(JSON.stringify({
      success: true,
      result: [
        { id: 't1', name: 'rw-test-worker', status: 'healthy', created_at: '2026-11-24T00:00:00Z' },
        { id: 't2', name: 'rw-offline-box', status: 'down', created_at: '2026-11-24T00:00:00Z' },
        { id: 't3', name: 'unrelated-tunnel', status: 'healthy' },
      ],
    }), { status: 200 });
  }
  if (s === 'https://test-worker.mytunnels.fyi/health') {
    return new Response(JSON.stringify({ ok: true, status: 'ok' }), { status: 200 });
  }
  if (s === 'https://test-worker.mytunnels.fyi/orchestration/status') {
    assert.equal(init.headers.Authorization, `Bearer ${expectedTok}`);
    return new Response(JSON.stringify({
      ok: true,
      state: 'idle',
      claudeActivity: 'idle',
      orchestrationPaused: false,
      lastSessionId: 'sess-fleet-99',
    }), { status: 200 });
  }
  if (s === 'https://test-worker.mytunnels.fyi/github-auth/status') {
    return new Response(JSON.stringify({ ok: true, connected: true, account: '2ndcortex-labs' }), { status: 200 });
  }
  if (s === 'https://test-worker.mytunnels.fyi/orchestration/pause') {
    pausedCalledAuth = init.headers.Authorization || '';
    return new Response(JSON.stringify({ ok: true, paused: true, message: 'Suspended.' }), { status: 200 });
  }
  return new Response('offline', { status: 530 });
};

try {
  const fleetRes = await worker.fetch(
    new Request('https://cc-orchestrations.mytunnels.fyi/api/fleet', {
      headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
    }),
    env
  );
  assert.equal(fleetRes.status, 200);
  const fleet = await fleetRes.json();
  assert.equal(fleet.ok, true);
  assert.equal(fleet.mode, 'full');
  assert.equal(fleet.totalCount, 2);
  assert.equal(fleet.onlineCount, 1);
  assert.equal(fleet.workers[0].slug, 'test-worker');
  assert.equal(fleet.workers[0].online, true);
  assert.equal(fleet.workers[0].claudeActivity, 'idle');
  assert.equal(fleet.workers[0].lastSessionId, 'sess-fleet-99');
  assert.equal(fleet.workers[0].githubConnected, true);
  assert.equal(fleet.workers[0].urls.terminal, 'https://test-worker.mytunnels.fyi/terminal');
  assert.equal(fleet.workers[1].slug, 'offline-box');
  assert.equal(fleet.workers[1].online, false);

  // CSRF guard on POST toggle
  const csrfFail = await worker.fetch(
    new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/test-worker/pause', {
      method: 'POST',
      headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
    }),
    env
  );
  assert.equal(csrfFail.status, 403);

  const toggleOk = await worker.fetch(
    new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/test-worker/pause', {
      method: 'POST',
      headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'X-Requested-With': 'fetch' },
    }),
    env
  );
  assert.equal(toggleOk.status, 200);
  assert.equal(pausedCalledAuth, `Bearer ${expectedTok}`);

  console.log('Fleet Dashboard Cloudflare Worker tests passed!');
} finally {
  globalThis.fetch = origFetch;
}
NODE_EOF

echo "18. Testing Mission Control telemetry (PreToolUse, tokens/context, 24h/48h/7d turns, redacted ticker, & Operator Feedback flow)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const lockFile = path.join(tmpDir, 'orchestration-lock.json');
const ticketFile = path.join(tmpDir, 'ag-tickets.json');
const lastSessionFile = path.join(tmpDir, 'last-session.json');
const telemetryFile = path.join(tmpDir, 'telemetry.json');
const feedbackFile = path.join(tmpDir, 'operator-feedback.json');
const transcriptFile = path.join(tmpDir, 'transcript.jsonl');

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-mc';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = lockFile;
process.env.AG_TICKET_FILE = ticketFile;
process.env.CLAUDE_LAST_SESSION_FILE = lastSessionFile;
process.env.CLAUDE_TELEMETRY_FILE = telemetryFile;
process.env.OPERATOR_FEEDBACK_FILE = feedbackFile;

const { processHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');
const fleetMod = await import('./templates/fleet-dashboard/worker.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const bearer = { Authorization: 'Bearer test-secret-token-12345', 'Content-Type': 'application/json' };
const cfHeaders = { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };

try {
  // 1. Register AG prompt with orchestrator model & effort metadata
  const expRes = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({
      prompt: 'Check auth token github_pat_SUPERSECRET12345 please',
      orchestratorName: 'Codex',
      orchestratorModel: 'o3',
      orchestratorEffort: 'high',
    }),
  });
  assert.equal(expRes.status, 200);

  const uTurn = processHookPayload({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'sess-mc-1',
    prompt: 'Check auth token github_pat_SUPERSECRET12345 please',
  });
  assert.equal(uTurn.state.state, 'working');
  const seqBeforeTool = uTurn.state.seq;

  // 2. PreToolUse updates live currentTool without bumping seq
  const toolTurn = processHookPayload({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test -- auth.spec.ts' },
  });
  assert.equal(toolTurn.state.seq, seqBeforeTool);

  const midStatus = await (await fetch(`${base}/orchestration/status`, { headers: bearer })).json();
  assert.equal(midStatus.telemetry.claude.currentTool, 'Bash');
  assert.ok(midStatus.telemetry.claude.currentToolTarget.includes('npm test'));
  assert.equal(midStatus.telemetry.orchestrator.name, 'Codex');
  assert.equal(midStatus.telemetry.orchestrator.model, 'o3');
  assert.equal(midStatus.telemetry.orchestrator.effort, 'high');
  // Verify secret redaction in recentMessages ticker
  assert.ok(midStatus.telemetry.recentMessages.some((m) => m.sender === 'ag' && m.text.includes('[REDACTED]') && !m.text.includes('SUPERSECRET')));

  // 3. Stop extracts model + usage tokens + contextPct + rolling 24h/48h/7d turn counts
  fs.writeFileSync(
    transcriptFile,
    JSON.stringify({
      message: {
        role: 'assistant',
        model: 'claude-opus-4-6',
        usage: { input_tokens: 12000, output_tokens: 1500, cache_read_input_tokens: 68000, cache_creation_input_tokens: 0 },
        content: [{ type: 'text', text: 'All auth tests passed cleanly.' }],
      },
    }) + '\n'
  );
  processHookPayload({ hook_event_name: 'Stop', session_id: 'sess-mc-1', transcript_path: transcriptFile });

  const afterStop = await (await fetch(`${base}/orchestration/status`, { headers: bearer })).json();
  assert.equal(afterStop.telemetry.claude.model, 'claude-opus-4-6');
  assert.equal(afterStop.telemetry.claude.currentTool, '');
  assert.equal(afterStop.telemetry.claude.lastTurnTokens.output, 1500);
  assert.equal(afterStop.telemetry.claude.contextUsed, 80000);
  assert.equal(afterStop.telemetry.claude.contextPct, 40);
  assert.equal(afterStop.telemetry.rolling.turns24h, 1);
  assert.equal(afterStop.telemetry.rolling.turns48h, 1);
  assert.equal(afterStop.telemetry.rolling.turns7d, 1);
  assert.ok(afterStop.telemetry.recentMessages.some((m) => m.sender === 'claude' && m.text.includes('All auth tests passed')));

  // 4. Request Operator Feedback -> state becomes waiting_operator -> feedback-reply wakes /claude-state/wait?mode=feedback
  const reqFb = await fetch(`${base}/orchestration/request-feedback`, {
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({ question: 'Use Postgres or SQLite for billing?' }),
  });
  assert.equal(reqFb.status, 200);
  const reqFbJson = await reqFb.json();
  assert.equal(reqFbJson.state, 'waiting_operator');
  assert.equal(reqFbJson.feedback.waiting, true);

  const waitPromise = fetch(`${base}/claude-state/wait?mode=feedback&timeout=5`, {
    headers: { Authorization: 'Bearer test-secret-token-12345' },
  }).then((r) => r.json());

  setTimeout(async () => {
    await fetch(`${base}/orchestration/feedback-reply`, {
      method: 'POST',
      headers: cfHeaders,
      body: JSON.stringify({ reply: 'Use Postgres with Prisma.' }),
    });
  }, 120);

  const woke = await waitPromise;
  assert.equal(woke.timedOut, false);
  assert.equal(woke.operatorFeedback.waiting, false);
  assert.equal(woke.operatorFeedback.reply, 'Use Postgres with Prisma.');

  // 5. Fleet Worker HTML contains icon-tagged ticker & feedback reply support + forwards feedback-reply cleanly
  const html = await (await fleetMod.default.fetch(
    new Request('https://cc-orchestrations.mytunnels.fyi/', { headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' } }),
    { CF_DOMAIN: 'mytunnels.fyi', ORG_NAME: '2ndcortex-labs', MCP_BASE_SECRET: '0123456789abcdef' }
  )).text();
  assert.ok(html.includes('👷 Super'));
  assert.ok(html.includes('👤 YOU'));
  assert.ok(html.includes('✦ CC'));
  assert.ok(html.includes('🔔 ASK'));
  assert.ok(html.includes('Operator Feedback Requested'));
  assert.ok(html.includes('✋ Operator Control'));
  assert.ok(html.includes('Priority 0 — Critical'));
  assert.ok(html.includes('mode-strip'));
  assert.ok(html.includes('id="tip-box"'));
  assert.ok(html.includes('5h Window'));
  assert.ok(html.includes('7d Usage'));
  assert.ok(html.includes('7d Fable'));
  assert.ok(html.includes('Use +Work button to add work item'));
  assert.ok(html.includes('+ Work'));
  assert.ok(html.includes('+ New Crew'));
  assert.ok(html.includes('This Works: <strong>2ndcortex-labs</strong>'))
  assert.ok(html.includes('<h1>🏗️ CC Dispatch Works</h1>'));
  assert.ok(html.includes('id="fleet-railway-pill"'));
  assert.ok(html.includes('id="new-worker-modal"'));
  assert.ok(html.includes('id="nw-flavor"'));
  assert.ok(html.includes('id="doc-preview-modal"'));
  assert.ok(html.includes('id="docs-help-modal"'));
  assert.ok(html.includes('cc-super-docs'));
  assert.ok(html.includes('Roadwork (Corhub / Full Crew)'));
  assert.ok(html.includes('Utility (Lightweight / stub corhub/nexus)'));
  assert.ok(html.includes('Assign Super'));
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'dashboard HTML must include inline script');
  new Function(scriptMatch[1]);
  // Execute emitted renderMarkdownSafe + formatMdInline directly to verify zero template-literal regex bugs
  const mdIdx = scriptMatch[1].indexOf('const BT = String.fromCharCode(96);');
  const mdEnd = scriptMatch[1].indexOf('function setDocPin(');
  assert.ok(mdIdx > 0 && mdEnd > mdIdx, 'renderMarkdownSafe block found');
  const runMd = new Function('esc', scriptMatch[1].slice(mdIdx, mdEnd) + '\nreturn renderMarkdownSafe;');
  const escFn = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const renderMd = runMd(escFn);
  const renderedMd = renderMd('# Title\n\n- **Bold** and `code` and [link](https://example.com)\n- <script>alert(1)</script>\n\n```\nconst x = 1;\n```');
  assert.ok(renderedMd.includes('<h1>Title</h1>'));
  assert.ok(renderedMd.includes('<strong>Bold</strong>'));
  assert.ok(renderedMd.includes('<code>code</code>'));
  assert.ok(renderedMd.includes('<a href="https://example.com"'));
  assert.ok(!renderedMd.includes('<script>'), 'XSS script tag must be escaped');
  assert.ok(renderedMd.includes('<pre><code>const x = 1;</code></pre>'));

  console.log('Mission Control telemetry & Operator Feedback tests passed!');
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "19. Testing Plan Usage (statusLine 5h/7d), P0-P3 Priority Rationing, Reset Sprint, Boost, 429/exit 43, & Codex rollout usage..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ration-test-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const lockFile = path.join(tmpDir, 'orchestration-lock.json');
const ticketFile = path.join(tmpDir, 'ag-tickets.json');
const lastSessionFile = path.join(tmpDir, 'last-session.json');
const telemetryFile = path.join(tmpDir, 'telemetry.json');
const feedbackFile = path.join(tmpDir, 'operator-feedback.json');
const policyFile = path.join(tmpDir, 'ration-policy.json');
const sessionFile = `/tmp/cc-session-unit-test-ration-demo-ration.env`;

process.env.MCP_BEARER_TOKEN = 'test-secret-token-12345';
process.env.PROJECT_SLUG = 'demo-ration';
process.env.CLAUDE_STATE_FILE = stateFile;
process.env.ORCHESTRATION_LOCK_FILE = lockFile;
process.env.AG_TICKET_FILE = ticketFile;
process.env.CLAUDE_LAST_SESSION_FILE = lastSessionFile;
process.env.CLAUDE_TELEMETRY_FILE = telemetryFile;
process.env.OPERATOR_FEEDBACK_FILE = feedbackFile;
process.env.RATION_POLICY_FILE = policyFile;

const { processStatusLinePayload } = await import('./templates/railway-worker/claude-statusline.mjs');
const { evaluateRationing, summarizeTelemetry, readRationPolicy } = await import('./templates/railway-worker/orchestration-control.mjs');
const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const bearer = { Authorization: 'Bearer test-secret-token-12345', 'Content-Type': 'application/json' };
const cfHeaders = { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };

try {
  // 1. Official Claude Code statusLine payload captures exact 5h + 7d plan usage & resets
  const nowSec = Math.floor(Date.now() / 1000);
  const line = processStatusLinePayload({
    model: { display_name: 'Fable 5.2' },
    context_window: { used_percentage: 31.6 },
    rate_limits: {
      five_hour: { used_percentage: 84.5, resets_at: nowSec + 7200 },
      seven_day: { used_percentage: 62.0, resets_at: nowSec + 5 * 86400 },
      seven_day_fable: { used_percentage: 27.5, resets_at: nowSec + 5 * 86400 },
    },
  }, telemetryFile);
  assert.ok(line.includes('5h 85%') && line.includes('7d 62%') && line.includes('fable 28%'));
  const tSnap = summarizeTelemetry(undefined);
  assert.equal(tSnap.claude.planUsage.fableSevenDayPct, 27.5);
  assert.ok(tSnap.claude.planUsage.rateLimitKeys.includes('seven_day_fable'));

  // 2. Conservation mode (5h = 84.5% >= 80%): P3 is deferred (429 RATION_COOLDOWN), P0 is still allowed!
  const setP3 = await fetch(`${base}/orchestration/policy`, {
    method: 'POST',
    headers: cfHeaders,
    body: JSON.stringify({ priority: 'P3' }),
  });
  assert.equal(setP3.status, 200);
  const p3Json = await setP3.json();
  assert.equal(p3Json.rationing.planMode, 'conserve');
  assert.equal(p3Json.rationing.throttled, true);

  const blocked429 = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({ prompt: 'Low-priority background task' }),
  });
  assert.equal(blocked429.status, 429);
  const blockedBody = await blocked429.json();
  assert.equal(blockedBody.error, 'RATION_COOLDOWN');
  assert.equal(blockedBody.priority, 'P3');

  // 3. send-and-wait.sh exits 43 immediately with --no-ration-wait (or long >120s cooldown)
  fs.writeFileSync(sessionFile, `export WORKER_URL="${base}"\nexport WORKER_TOKEN="test-secret-token-12345"\n`, { mode: 0o600 });
  const sw43 = await new Promise((resolve) => {
    const child = spawn('./scripts/send-and-wait.sh', ['--org', 'unit-test-ration', 'demo-ration', 'Should defer', '--no-ration-wait', '--max-wait', '5'], {
      env: { ...process.env, CC_SESSION_ROLE: 'super', SCL_ORG: 'unit-test-ration', SCL_CF_ACCESS_CLIENT_ID: 'cid', SCL_CF_ACCESS_CLIENT_SECRET: 'csec' },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
  assert.equal(sw43.code, 43);
  assert.equal(JSON.parse(sw43.out).error, 'RATION_COOLDOWN');

  // 4. Boost 30m overrides P3 conservation throttle -> 200 OK!
  const boostRes = await fetch(`${base}/orchestration/policy`, {
    method: 'POST',
    headers: cfHeaders,
    body: JSON.stringify({ boostMinutes: 30 }),
  });
  assert.equal(boostRes.status, 200);
  const boostJson = await boostRes.json();
  assert.equal(boostJson.rationing.boosted, true);
  assert.equal(boostJson.rationing.allowed, true);

  // Also test Codex local rollout-*.jsonl telemetry forwarding through expect-prompt
  const codexHome = path.join(tmpDir, 'codex-home');
  const codexDayDir = path.join(codexHome, 'sessions', '2026', '11', '24');
  fs.mkdirSync(codexDayDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDayDir, 'rollout-demo.jsonl'),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 200000,
          total_token_usage: { input_tokens: 30000, output_tokens: 4500, total_tokens: 34500 },
          last_token_usage: { input_tokens: 24000, cached_input_tokens: 16000 },
        },
        rate_limits: {
          primary: { used_percent: 18, resets_at: nowSec + 10800 },
          secondary: { used_percent: 33, resets_at: nowSec + 4 * 86400 },
        },
      },
    }) + '\n'
  );

  // Clear boost, switch to Reset Sprint (<24h left & 7d < 85%) -> P3 opens up automatically with 2x cap!
  await fetch(`${base}/orchestration/policy`, { method: 'POST', headers: cfHeaders, body: JSON.stringify({ clearBoost: true }) });
  processStatusLinePayload({
    rate_limits: {
      five_hour: { used_percentage: 25, resets_at: nowSec + 10800 },
      seven_day: { used_percentage: 55, resets_at: nowSec + 12 * 3600 },
    },
  }, telemetryFile);
  const sprintEval = evaluateRationing({ policy: readRationPolicy(policyFile), telemetry: summarizeTelemetry() });
  assert.equal(sprintEval.planMode, 'sprint');
  assert.equal(sprintEval.allowed, true);
  assert.equal(sprintEval.effectiveMaxTurnsPerHour, 16);

  // 5. Verify Codex rollout usage arrives via expect-prompt when sent
  const expCodex = await fetch(`${base}/orchestration/expect-prompt`, {
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({
      prompt: 'Sprint task',
      orchestratorName: 'Codex',
      orchestratorUsage: {
        sessionTokens: { input: 30000, output: 4500, total: 34500 },
        contextPct: 20,
        planUsage: { fiveHourPct: 18, sevenDayPct: 33 },
      },
    }),
  });
  assert.equal(expCodex.status, 200);
  const stAfter = await (await fetch(`${base}/orchestration/status`, { headers: bearer })).json();
  assert.equal(stAfter.telemetry.orchestrator.sessionTokens.total, 34500);
  assert.equal(stAfter.telemetry.orchestrator.planUsage.fiveHourPct, 18);
  assert.equal(stAfter.rationing.planMode, 'sprint');

  console.log('Plan Usage, P0-P3 Priority Rationing, Reset Sprint, Boost, and Codex telemetry tests passed!');
} finally {
  server.close();
  fs.rmSync(sessionFile, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "20. Testing D1 Orderbook & Progress Feed (real SQLite, worker isolation, external ingest, atomic claim, & 60d retention)..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const schemaSql = fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8');
const workerMod = await import('./templates/fleet-dashboard/worker.mjs');
const obMod = await import('./templates/fleet-dashboard/orderbook.mjs');
const worker = workerMod.default;

// Real SQLite-backed D1 adapter using Node 22 built-in node:sqlite
function createD1SqliteAdapter() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schemaSql);
  return {
    sqlite,
    prepare(sql) {
      let bound = [];
      const stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async first() {
          const ps = sqlite.prepare(sql);
          return ps.get(...bound) ?? null;
        },
        async all() {
          const ps = sqlite.prepare(sql);
          return { results: ps.all(...bound) };
        },
        async run() {
          const ps = sqlite.prepare(sql);
          const info = ps.run(...bound);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        },
      };
      return stmt;
    },
  };
}

const db = createD1SqliteAdapter();
const baseSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ingestToken = 'ext_webhook_secret_token_999';
const tokAdmin = await workerMod.deriveWorkerToken(baseSecret, 'orderbook-admin');
const tokSite = await workerMod.deriveWorkerToken(baseSecret, 'web-factory');
const tokOther = await workerMod.deriveWorkerToken(baseSecret, 'other-worker');

const env = {
  DB: db,
  CF_ACCOUNT_ID: 'acct-123',
  CF_DOMAIN: 'mytunnels.fyi',
  ORG_NAME: '2ndcortex-labs',
  CF_API_TOKEN: 'cf-tok',
  CF_ACCESS_CLIENT_ID: 'cid',
  CF_ACCESS_CLIENT_SECRET: 'csec',
  MCP_BASE_SECRET: baseSecret,
  ORDERBOOK_INGEST_TOKEN: ingestToken,
};

// 1. Public-internet webhook (/api/orders/ingest) ingests two orders (P2 then P0) + external_ref idempotency
const r1 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/ingest', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'Normal site build', priority: 2, external_ref: 'crm-101', payload: { client: 'Beta' } }),
}), env);
assert.equal(r1.status, 201);
const o1 = (await r1.json()).order;
assert.equal(o1.status, 'queued');

const r1Dup = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/ingest', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'Normal site build', priority: 2, external_ref: 'crm-101' }),
}), env);
assert.equal(r1Dup.status, 200);
const o1Dup = await r1Dup.json();
assert.equal(o1Dup.deduplicated, true);
assert.equal(o1Dup.order.id, o1.id);

const r2 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/ingest', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'Urgent VIP site', priority: 0, payload: { client: 'Acme' } }),
}), env);
assert.equal(r2.status, 201);
const o2 = (await r2.json()).order;

// 1b. Strict isolation on /api/orders/ingest: rejects spoofed CF Access JWT, rejects admin/worker tokens, fails closed 503 if unset,
//     and ingestToken CANNOT access GET/POST /api/orders or GET /api/progress.
const rIngestSpoof = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/ingest', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'spoofed.jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'Spoof attempt' }),
}), env);
assert.equal(rIngestSpoof.status, 403);

const rIngestAdminTok = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/ingest', {
  method: 'POST',
  headers: { Authorization: `Bearer ${tokAdmin}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'Wrong token class' }),
}), env);
assert.equal(rIngestAdminTok.status, 403);

const rIngestUnset = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/ingest', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'No secret configured' }),
}), { ...env, ORDERBOOK_INGEST_TOKEN: '' });
assert.equal(rIngestUnset.status, 503);

const rIngestOnOrders = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders', {
  method: 'GET',
  headers: { Authorization: `Bearer ${ingestToken}` },
}), env);
assert.equal(rIngestOnOrders.status, 403);

// 1c. Super-to-Super route (/api/orders/super): behind CF Access, NO Bearer token, requires source_id
const rSuperNoAccess = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/super', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'No access', source_id: 'super:acme' }),
}), env);
assert.equal(rSuperNoAccess.status, 403);

const rSuperNoSrc = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/super', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt', 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-factory', title: 'Missing source' }),
}), env);
assert.equal(rSuperNoSrc.status, 400);

const rSuperOk = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/super', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt', 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'other-worker', title: 'Handoff from api super', source_id: 'super:acme/api-core', priority: 1, payload: { ticket: 42 } }),
}), env);
assert.equal(rSuperOk.status, 201);
const rSuperJson = await rSuperOk.json();
assert.equal(rSuperJson.source_id, 'super:acme/api-core');
assert.equal(rSuperJson.order.payload.source_id, 'super:acme/api-core');
assert.equal(rSuperJson.order.payload.ticket, 42);
const superProg = await obMod.listProgressUpdates(db, { workerSlug: 'other-worker', orderId: rSuperJson.order.id });
assert.equal(superProg[0].author, 'super:acme/api-core');

// 2. Strict per-worker isolation: other-worker token CANNOT claim or view web-factory's orders
const crossClaim = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/orders/claim', {
  method: 'POST',
  headers: { Authorization: `Bearer ${tokOther}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ claimed_by: 'other-worker' }),
}), env);
assert.equal(crossClaim.status, 403);

// 3. Atomic priority claim by web-factory gets P0 first, then P2, then null
const c1 = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/orders/claim', {
  method: 'POST',
  headers: { Authorization: `Bearer ${tokSite}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ claimed_by: 'codex-mini' }),
}), env);
assert.equal(c1.status, 200);
const claimed1 = (await c1.json()).order;
assert.equal(claimed1.id, o2.id);
assert.equal(claimed1.status, 'claimed');

// 4. Post progress update (auto-moves claimed -> in_progress & redacts tokens) + query per-slug AND cross-fleet
const pPost = await worker.fetch(new Request('https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/progress', {
  method: 'POST',
  headers: { Authorization: `Bearer ${tokSite}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ order_id: o2.id, phase: 'building', percent: 55, summary: 'Built hero section (no github_pat_SECRET999 leak)' }),
}), env);
assert.equal(pPost.status, 201);
const pCreated = (await pPost.json()).progress;
assert.equal(pCreated.percent, 55);
assert.ok(pCreated.summary.includes('[REDACTED]') && !pCreated.summary.includes('SECRET999'));

// Worker-scoped progress query
const wpRes = await worker.fetch(new Request(`https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/progress?order_id=${o2.id}`, {
  headers: { Authorization: `Bearer ${tokSite}` },
}), env);
assert.equal(wpRes.status, 200);
const wpJson = await wpRes.json();
assert.ok(wpJson.progress.length >= 2);
assert.equal(wpJson.retentionDays, 60);

// Cross-fleet progress query (admin token; ingestToken must be rejected)
const allProgDeny = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/progress?limit=20', {
  headers: { Authorization: `Bearer ${ingestToken}` },
}), env);
assert.equal(allProgDeny.status, 403);
const allProgRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/progress?limit=20', {
  headers: { Authorization: `Bearer ${tokAdmin}` },
}), env);
assert.equal(allProgRes.status, 200);
const allProg = await allProgRes.json();
assert.ok(allProg.progress.some((p) => p.order_id === o2.id && p.phase === 'building'));

// Complete the order via PATCH
const compRes = await worker.fetch(new Request(`https://cc-orchestrations.mytunnels.fyi/api/workers/web-factory/orders/${o2.id}`, {
  method: 'PATCH',
  headers: { Authorization: `Bearer ${tokSite}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ status: 'completed', result_summary: 'Deployed to acme.example.com', result: { url: 'https://acme.example.com' } }),
}), env);
assert.equal(compRes.status, 200);
assert.equal((await compRes.json()).order.status, 'completed');

// 4b. Inline edit (title, priority, payload, external_ref) via PATCH /api/workers/:slug/orders/:id + empty title rejection
const editRes = await workerMod.default.fetch(new Request(`https://cc-dispatch-works.example.com/api/workers/web-factory/orders/${o1.id}`, {
  method: 'PATCH',
  headers: { Authorization: `Bearer ${tokSite}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    title: 'Build Acme site (updated)',
    priority: 0,
    external_ref: 'stripe-updated-99',
    payload: { brief: 'Updated spec', repo: 'https://github.com/acme/site' },
    author: 'operator',
  }),
}), env);
assert.equal(editRes.status, 200);
const editedOrd = (await editRes.json()).order;
assert.equal(editedOrd.title, 'Build Acme site (updated)');
assert.equal(editedOrd.priority, 0);
assert.equal(editedOrd.external_ref, 'stripe-updated-99');
assert.equal(editedOrd.payload.brief, 'Updated spec');

const badEditRes = await workerMod.default.fetch(new Request(`https://cc-dispatch-works.example.com/api/workers/web-factory/orders/${o1.id}`, {
  method: 'PATCH',
  headers: { Authorization: `Bearer ${tokSite}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: '   ' }),
}), env);
assert.equal(badEditRes.status, 400);

// 5. 60-day retention prune deletes >60d progress & completed orders, preserves >60d queued orders & recent records
const oldIso = new Date(Date.now() - 65 * 24 * 60 * 60 * 1000).toISOString();
db.sqlite.prepare("INSERT INTO work_orders (id, worker_slug, title, priority, status, created_at, updated_at) VALUES ('ord_old_done', 'web-factory', 'Old done', 2, 'completed', ?, ?)").run(oldIso, oldIso);
db.sqlite.prepare("INSERT INTO work_orders (id, worker_slug, title, priority, status, created_at, updated_at) VALUES ('ord_old_queued', 'web-factory', 'Old still queued', 2, 'queued', ?, ?)").run(oldIso, oldIso);
db.sqlite.prepare("INSERT INTO progress_updates (worker_slug, order_id, phase, summary, created_at) VALUES ('web-factory', 'ord_old_done', 'done', 'Old progress', ?)").run(oldIso);

const pruneStats = await obMod.pruneExpiredRecords(db, 60);
assert.equal(pruneStats.deletedOrders, 1);
assert.equal(pruneStats.deletedProgress, 1);
assert.equal(db.sqlite.prepare("SELECT id FROM work_orders WHERE id = 'ord_old_done'").get(), undefined);
assert.ok(db.sqlite.prepare("SELECT id FROM work_orders WHERE id = 'ord_old_queued'").get(), 'queued orders must not be pruned');
assert.ok(db.sqlite.prepare("SELECT id FROM work_orders WHERE id = ?").get(o2.id), 'recent completed order must remain');

console.log('D1 Orderbook, Progress Feed, isolation, & 60-day retention tests passed!');
NODE_EOF

echo "21. Testing super-docs.sh (sparse clones, scaffold, hydrate, secret guard, rebase-retry), roster-discover.sh, & Dispatch bonuses..."
SUPER_TEST_DIR="$(mktemp -d)"
trap 'rm -rf "${SUPER_TEST_DIR}"' EXIT
git init --bare -b main "${SUPER_TEST_DIR}/remote.git" >/dev/null 2>&1
git clone "${SUPER_TEST_DIR}/remote.git" "${SUPER_TEST_DIR}/seed" >/dev/null 2>&1
cp -R templates/cc-dispatch-super-docs-skeleton/. "${SUPER_TEST_DIR}/seed/"
mkdir -p "${SUPER_TEST_DIR}/seed/crews"
touch "${SUPER_TEST_DIR}/seed/crews/.gitkeep"
git -C "${SUPER_TEST_DIR}/seed" config user.name "Test"
git -C "${SUPER_TEST_DIR}/seed" config user.email "test@example.com"
git -C "${SUPER_TEST_DIR}/seed" add -A
git -C "${SUPER_TEST_DIR}/seed" commit -m "Initial starter" >/dev/null
git -C "${SUPER_TEST_DIR}/seed" push -u origin main >/dev/null 2>&1

export SCL_SUPER_DOCS_REPO="${SUPER_TEST_DIR}/remote.git"
export SCL_SUPER_DOCS_CACHE_DIR="${SUPER_TEST_DIR}/cache"

# Scaffold alpha & beta into isolated per-slug sparse clones
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh scaffold alpha >/dev/null
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh scaffold beta >/dev/null

ALPHA_DIR="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh path alpha)"
BETA_DIR="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh path beta)"
[ -f "${ALPHA_DIR}/northstar.md" ] && [ -f "${ALPHA_DIR}/manifesto.md" ] && [ -f "${ALPHA_DIR}/PLAYBOOK_local.md" ]
[ ! -d "$(dirname "${ALPHA_DIR}")/beta" ] || { echo "ERROR: sparse checkout leaked beta into alpha clone" >&2; exit 1; }

# Add a nested working note and verify hydrate reads shared/PLAYBOOK.md + canonical files + notes/**
printf '# Extra Spec\nUnique note marker 9482\n' > "${ALPHA_DIR}/notes/spec.md"
# First verify dirty-worktree guard blocks hydrate with exit 3
set +e
SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh hydrate alpha --no-live >/dev/null 2>&1
DIRTY_RC=$?
set -e
[ "${DIRTY_RC}" -eq 3 ] || { echo "ERROR: expected exit 3 on dirty worktree, got ${DIRTY_RC}" >&2; exit 1; }

# Verify secret guard blocks accidental API key commit with exit 4
printf 'leaked=ghp_1234567890abcdef1234567890abcdef1234\n' > "${ALPHA_DIR}/notes/bad.md"
set +e
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh save alpha "should fail" >/dev/null 2>&1
SEC_RC=$?
set -e
[ "${SEC_RC}" -eq 4 ] || { echo "ERROR: expected exit 4 from secret guard, got ${SEC_RC}" >&2; exit 1; }
rm -f "${ALPHA_DIR}/notes/bad.md"

# Simulate concurrent push from beta before alpha saves (must auto-rebase and push cleanly!)
printf '\n- Beta update\n' >> "${BETA_DIR}/HANDOFF.md"
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh save beta "concurrent beta handoff" >/dev/null
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh save alpha "add alpha note" >/dev/null

HYDRATE_OUT="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh hydrate alpha --no-live)"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "Works Super Playbook"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "FILE: crews/alpha/northstar.md"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "FILE: crews/alpha/manifesto.md"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "FILE: crews/alpha/charter.md"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "FILE: crews/alpha/PLAYBOOK_local.md"
printf '%s' "${HYDRATE_OUT}" | grep -Fq "Unique note marker 9482"

# Test 2-tier Project (northstar/manifesto/geometry) -> Multi-Crew (projects/<project>/crews/<crew>/)
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh project-scaffold acme >/dev/null
ACME_PROJ_DIR="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh project-path acme)"
[ -f "${ACME_PROJ_DIR}/northstar.md" ] && [ -f "${ACME_PROJ_DIR}/manifesto.md" ] && [ -f "${ACME_PROJ_DIR}/geometry.md" ]
printf '\n## Plane: api-core\n- Tech Stack: Go 1.24 + Postgres\n' >> "${ACME_PROJ_DIR}/geometry.md"
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh project-save acme "define api-core plane" >/dev/null

SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh --project acme scaffold api-core >/dev/null
SCL_SECRET_PROVIDER=shell GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
  ./scripts/super-docs.sh --project acme scaffold web-ui >/dev/null

API_CORE_DIR="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh --project acme path api-core)"
[ -f "${API_CORE_DIR}/charter.md" ] && [ -f "${API_CORE_DIR}/BRIEF.md" ] && [ -f "${API_CORE_DIR}/HANDOFF.md" ]
[ ! -f "${API_CORE_DIR}/northstar.md" ] || { echo "ERROR: nested crew should not duplicate northstar.md" >&2; exit 1; }
[ ! -d "$(dirname "${API_CORE_DIR}")/web-ui" ] || { echo "ERROR: sparse cone leaked sibling crew web-ui into api-core clone" >&2; exit 1; }

# Verify auto-discovery WITHOUT --project flag on a fresh cache pulls parent project docs + crew charter
rm -rf "${SUPER_TEST_DIR}/cache"/*/api-core
AUTO_HYDRATE="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh hydrate api-core --no-live)"
printf '%s' "${AUTO_HYDRATE}" | grep -Fq "FILE: projects/acme/geometry.md"
printf '%s' "${AUTO_HYDRATE}" | grep -Fq "Tech Stack: Go 1.24 + Postgres"
printf '%s' "${AUTO_HYDRATE}" | grep -Fq "FILE: projects/acme/crews/api-core/charter.md"
PROJ_HYDRATE="$(SCL_SECRET_PROVIDER=shell ./scripts/super-docs.sh project-hydrate acme)"
printf '%s' "${PROJ_HYDRATE}" | grep -Fq "api-core:"
printf '%s' "${PROJ_HYDRATE}" | grep -Fq "web-ui:"
unset SCL_SUPER_DOCS_REPO SCL_SUPER_DOCS_CACHE_DIR

# Verify Dispatch docs.mjs 2-tier indexing & preview (projects/<project>/crews/<slug> + @project/* + flat fallback)
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { listFleetWorkerDocs, getWorkerDocContent, resetDocsCache } from './templates/fleet-dashboard/docs.mjs';

resetDocsCache();
const origFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/git/trees/main?recursive=1')) {
    return new Response(JSON.stringify({
      tree: [
        { type: 'blob', path: 'projects/acme/northstar.md' },
        { type: 'blob', path: 'projects/acme/manifesto.md' },
        { type: 'blob', path: 'projects/acme/geometry.md' },
        { type: 'blob', path: 'projects/acme/crews/api-core/charter.md' },
        { type: 'blob', path: 'projects/acme/crews/api-core/HANDOFF.md' },
        { type: 'blob', path: 'crews/solo-ops/BRIEF.md' },
      ],
    }), { status: 200 });
  }
  if (u.includes('/contents/projects/acme/geometry.md')) {
    return new Response('# Project Geometry\n## Plane: api-core\n', { status: 200 });
  }
  if (u.includes('/contents/projects/acme/crews/api-core/charter.md')) {
    return new Response('# Crew Charter — api-core\n', { status: 200 });
  }
  return new Response('Not found', { status: 404 });
};
try {
  const env = { SUPER_DOCS_REPO: '2ndcortex-labs/super-docs', SUPER_DOCS_RO_TOKEN: 'ghp_dummy' };
  const idx = await listFleetWorkerDocs(env, { forceFresh: true });
  assert.equal(idx.enabled, true);
  assert.deepEqual(idx.projects.acme.crews, ['api-core']);
  const apiDocs = idx.bySlug['api-core'];
  assert.ok(apiDocs.some((d) => d.relPath === 'charter.md' && d.path === 'projects/acme/crews/api-core/charter.md'));
  assert.ok(apiDocs.some((d) => d.relPath === '@project/geometry.md' && d.path === 'projects/acme/geometry.md' && d.scope === 'project'));
  assert.ok(idx.bySlug['solo-ops'].some((d) => d.relPath === 'BRIEF.md' && d.path === 'crews/solo-ops/BRIEF.md'));

  const geom = await getWorkerDocContent(env, 'api-core', '@project/geometry.md');
  assert.match(geom.content, /Plane: api-core/);
  const ch = await getWorkerDocContent(env, 'api-core', 'charter.md');
  assert.match(ch.content, /Crew Charter — api-core/);
  await assert.rejects(() => getWorkerDocContent(env, 'solo-ops', '@project/geometry.md'), /not found/i);
} finally {
  globalThis.fetch = origFetch;
  resetDocsCache();
}
NODE_EOF

# Verify roster-discover.sh + Dispatch Dashboard bonuses (SUPER_DOCS_REPO, staleOrder, Assign Super, Alerts, Payload drawer)
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
const execFileAsync = promisify(execFile);
import fs from 'node:fs';
import worker from './templates/fleet-dashboard/worker.mjs';
import * as obMod from './templates/fleet-dashboard/orderbook.mjs';

const schemaSql = fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8');
function makeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schemaSql);
  return {
    sqlite,
    prepare(sql) {
      let args = [];
      const stmt = sqlite.prepare(sql);
      return {
        bind(...b) { args = b; return this; },
        async first() { return stmt.get(...args) ?? null; },
        async all() { return { results: stmt.all(...args) }; },
        async run() {
          const info = stmt.run(...args);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        },
      };
    },
  };
}

const db = makeD1();
const staleTs = new Date(Date.now() - 25 * 60 * 1000).toISOString();
db.sqlite.prepare(
  "INSERT INTO work_orders (id, worker_slug, title, priority, status, payload_json, created_at, updated_at, claimed_at, claimed_by) VALUES ('ord_stale1', 'demo-site', 'Build landing', 1, 'in_progress', '{\"url\":\"https://preview.example\"}', ?, ?, ?, 'Codex · Mac-Mini')"
).run(staleTs, staleTs, staleTs);

const origFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/cfd_tunnel')) {
    return new Response(JSON.stringify({ success: true, result: [{ id: 't1', name: 'rw-demo-site', status: 'healthy' }] }), { status: 200 });
  }
  if (u.endsWith('/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
  if (u.endsWith('/orchestration/status')) {
    return new Response(JSON.stringify({
      ok: true,
      state: 'idle',
      claudeActivity: 'idle',
      orchestrationPaused: false,
      telemetry: { orchestrator: { name: 'Codex · Mac-Mini', lastSentAt: staleTs }, claude: { lastReplyAt: staleTs } },
    }), { status: 200 });
  }
  if (u.endsWith('/github-auth/status')) return new Response(JSON.stringify({ ok: true, connected: true, account: 'bot' }), { status: 200 });
  return new Response('{}', { status: 404 });
};

const env = {
  CF_ACCOUNT_ID: 'acc',
  CF_DOMAIN: 'mytunnels.fyi',
  CF_API_TOKEN: 'tok',
  CF_ACCESS_CLIENT_ID: 'cid',
  CF_ACCESS_CLIENT_SECRET: 'csec',
  MCP_BASE_SECRET: 'base-secret-test',
  ORG_NAME: '2ndcortex-labs',
  SUPER_DOCS_REPO: 'https://github.com/2ndcortex-labs/super-docs.git',
  DB: db,
};

try {
  const fleetRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/fleet', {
    headers: { 'cf-access-jwt-assertion': 'test-jwt' },
  }), env);
  assert.equal(fleetRes.status, 200);
  const fleet = await fleetRes.json();
  assert.equal(fleet.superDocsRepo, '2ndcortex-labs/super-docs');
  assert.equal(fleet.workers.length, 1);
  const w = fleet.workers[0];
  assert.equal(w.urls.docs, 'https://github.com/2ndcortex-labs/super-docs/tree/main/crews/demo-site');
  assert.equal(w.urls.handoff, 'https://github.com/2ndcortex-labs/super-docs/blob/main/crews/demo-site/HANDOFF.md');
  assert.ok(w.staleOrder && w.staleOrder.orderId === 'ord_stale1' && w.staleOrder.silentMinutes >= 24);
  assert.equal(fleet.attentionCount, 1, 'stale order must increment attentionCount');

  const htmlRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
    headers: { 'cf-access-jwt-assertion': 'test-jwt' },
  }), env);
  const html = await htmlRes.text();
  assert.ok(html.includes('CC Dispatch Works'));
  assert.ok(html.includes('alerts-toggle-btn'));
  assert.ok(html.includes('data-copy-pickup'));
  assert.ok(html.includes('data-open-ob-slug'));
  assert.ok(html.includes('Payload JSON'));
  assert.ok(html.includes('Result JSON'));
  // Syntax-check rendered client <script> so template-literal escaping bugs never ship
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch && scriptMatch[1].length > 100, 'dashboard HTML must include client script');
  new Function(scriptMatch[1]);
} finally {
  globalThis.fetch = origFetch;
}

// Test roster-discover.sh against a real local HTTP mock
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    org: 'demo-org',
    roster: 'demo-org',
    domain: 'mytunnels.fyi',
    superDocsRepo: 'demo-org/super-docs',
    onlineCount: 1,
    totalCount: 1,
    workers: [{ slug: 'demo-site', online: true, claudeActivity: 'idle', rationing: { priority: 'P1' }, orderbook: { queuedCount: 2, activeOrder: null }, urls: { terminal: 'https://demo-site.mytunnels.fyi/terminal' } }],
  }));
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
try {
  const { stdout: out } = await execFileAsync('./scripts/roster-discover.sh', [], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SCL_SECRET_PROVIDER: 'shell',
      SCL_CF_DOMAIN: 'mytunnels.fyi',
      SCL_DISPATCH_URL: `http://127.0.0.1:${port}`,
    },
  });
  assert.ok(out.includes('demo-site') && out.includes('2 queued') && out.includes('demo-org/super-docs'));
} finally {
  srv.close();
}

console.log('super-docs.sh, roster-discover.sh, and Dispatch bonus tests passed!');
NODE_EOF

echo "22. Testing crew billing modes (interactive/anthropic-api/openrouter), OAuth parking, cost capture, & API rationing bypass..."
TMP_BILL_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_BILL_DIR}"' EXIT
mkdir -p "${TMP_BILL_DIR}/ws/corhub/nexus" "${TMP_BILL_DIR}/cfg/skills/cc-orchestration-barge"
printf '{"oauth":"fake"}\n' > "${TMP_BILL_DIR}/cfg/.credentials.json"
printf '# old\n' > "${TMP_BILL_DIR}/cfg/skills/cc-orchestration-barge/SKILL.md"
printf '#!/bin/sh\nprintf "ARGS:%%s\\n" "$*"\n' > "${TMP_BILL_DIR}/fake-claude"
chmod +x "${TMP_BILL_DIR}/fake-claude"

# Extract configure_claude_hooks and verify OpenRouter mode parks .credentials.json, sets remoteControlAtStartup=false, and removes legacy skills
HOOK_FN_FILE="${TMP_BILL_DIR}/hook-fn.sh"
awk '/^configure_claude_hooks\(\)/{f=1} f{print} f && /^NODE_EOF$/{seen=1} seen && /^}$/{exit}' templates/railway-worker/entrypoint.sh > "${HOOK_FN_FILE}"
CLAUDE_CONFIG_DIR="${TMP_BILL_DIR}/cfg" ANTHROPIC_BASE_URL="https://openrouter.ai/api" ANTHROPIC_AUTH_TOKEN="sk-or-test" ANTHROPIC_API_KEY="" \
  bash -c "source '${HOOK_FN_FILE}'; configure_claude_hooks"
[ ! -f "${TMP_BILL_DIR}/cfg/.credentials.json" ] || { echo "ERROR: .credentials.json must be parked in OpenRouter mode" >&2; exit 1; }
[ -f "${TMP_BILL_DIR}/cfg/.credentials.json.paused" ] || { echo "ERROR: .credentials.json.paused missing" >&2; exit 1; }
[ ! -d "${TMP_BILL_DIR}/cfg/skills/cc-orchestration-barge" ] || { echo "ERROR: legacy skill dir must be removed" >&2; exit 1; }
[ -f "${TMP_BILL_DIR}/cfg/skills/cc-super-pause/SKILL.md" ] && [ -f "${TMP_BILL_DIR}/cfg/skills/cc-super-resume/SKILL.md" ]

# Verify cc-launch skips --remote-control in OpenRouter mode even if credentials exist
OR_LAUNCH="$(WORKSPACE_DIR="${TMP_BILL_DIR}/ws" CLAUDE_CONFIG_DIR="${TMP_BILL_DIR}/cfg" CLAUDE_BIN="${TMP_BILL_DIR}/fake-claude" \
  ANTHROPIC_BASE_URL="https://openrouter.ai/api" ANTHROPIC_AUTH_TOKEN="sk-or-test" ANTHROPIC_API_KEY="" \
  ./templates/railway-worker/cc-launch 2>&1)"
printf '%s' "${OR_LAUNCH}" | grep -Fq "Billing mode: openrouter"
! printf '%s' "${OR_LAUNCH}" | grep -Fq -- "--remote-control"

# Verify switching back to interactive restores .credentials.json and re-enables remoteControlAtStartup
CLAUDE_CONFIG_DIR="${TMP_BILL_DIR}/cfg" ANTHROPIC_BASE_URL="" ANTHROPIC_AUTH_TOKEN="" ANTHROPIC_API_KEY="" CLAUDE_CODE_OAUTH_TOKEN="" \
  bash -c "source '${HOOK_FN_FILE}'; configure_claude_hooks"
[ -f "${TMP_BILL_DIR}/cfg/.credentials.json" ] || { echo "ERROR: .credentials.json must be restored in interactive mode" >&2; exit 1; }
[ ! -f "${TMP_BILL_DIR}/cfg/.credentials.json.paused" ]

node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectWorkerBilling, evaluateRationing, readTelemetry } from './templates/railway-worker/orchestration-control.mjs';
import { processStatusLinePayload } from './templates/railway-worker/claude-statusline.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bill-test-'));
try {
  const bInt = detectWorkerBilling({}, tmpDir);
  assert.equal(bInt.mode, 'interactive');
  assert.equal(bInt.isApiBilled, false);

  const bApi = detectWorkerBilling({ ANTHROPIC_API_KEY: 'sk-ant-test' }, tmpDir);
  assert.equal(bApi.mode, 'anthropic-api');
  assert.equal(bApi.isApiBilled, true);

  const bOr = detectWorkerBilling({ ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: 'sk-or-test', ANTHROPIC_API_KEY: '' }, tmpDir);
  assert.equal(bOr.mode, 'openrouter');
  assert.equal(bOr.isApiBilled, true);
  assert.equal(bOr.providerHost, 'openrouter.ai');

  // Verify statusLine captures cost.total_cost_usd and prints OR cost
  const telFile = path.join(tmpDir, 'telemetry.json');
  process.env.ANTHROPIC_BASE_URL = 'https://openrouter.ai/api';
  process.env.ANTHROPIC_AUTH_TOKEN = 'sk-or-test';
  process.env.ANTHROPIC_API_KEY = '';
  const line = processStatusLinePayload({
    model: { display_name: 'Claude Sonnet' },
    context_window: { used_percentage: 22 },
    cost: { total_cost_usd: 0.42 },
  }, telFile);
  assert.ok(line.includes('OR $0.42'), `expected OR $0.42 in '${line}'`);
  assert.equal(readTelemetry(telFile).claude.sessionCostUsd, 0.42);

  // Verify evaluateRationing bypasses consumer hard_cap / conservation on API-billed workers
  const rat = evaluateRationing({
    policy: { priority: 'P3', maxTurnsPerHour: 0, maxTokensPerHour: 0, boostUntil: '' },
    telemetry: { claude: { planUsage: { fiveHourPct: 99, sevenDayPct: 99 } }, rolling: { turns1h: 50, tokens1h: 0 } },
    billing: bOr,
  });
  assert.equal(rat.planMode, 'api_payg');
  assert.equal(rat.allowed, true);
} finally {
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
console.log('Worker billing modes, OAuth parking, cost capture, and API rationing bypass tests passed!');
NODE_EOF

echo "23. Verifying context-aware /terminal status bar, auto-launch, safety guards, and ?raw=1 escape hatch..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-term-test-'));
const claudeDir = path.join(tmpDir, 'claude');
const wsDir = path.join(tmpDir, 'ws');
fs.mkdirSync(claudeDir, { recursive: true });
fs.mkdirSync(path.join(wsDir, 'corhub/nexus'), { recursive: true });
fs.writeFileSync(path.join(wsDir, 'corhub/nexus/.gitkeep'), '');

const tmuxLogFile = path.join(tmpDir, 'tmux.log');
const scenarioFile = path.join(tmpDir, 'scenario.json');
const mockTmux = path.join(tmpDir, 'mock-tmux');
const mockPs = path.join(tmpDir, 'mock-ps');

fs.writeFileSync(mockTmux, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
if (args[0] === 'list-panes') {
  if (!scenario.paneLine) process.exit(1);
  process.stdout.write(scenario.paneLine + '\\n');
  process.exit(0);
}
if (args[0] === 'capture-pane') {
  process.stdout.write((scenario.capture || '') + '\\n');
  process.exit(0);
}
if (args[0] === 'send-keys') {
  fs.appendFileSync(${JSON.stringify(tmuxLogFile)}, JSON.stringify(args) + '\\n');
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

fs.writeFileSync(mockPs, `#!/usr/bin/env node
const fs = require('node:fs');
const scenario = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
process.stdout.write((scenario.psOut || '') + '\\n');
process.exit(0);
`, { mode: 0o755 });

// Mock ttyd backend
const mockTtyd = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('RAW_TTYD_OK:' + req.url);
});
await new Promise((resolve) => mockTtyd.listen(0, '127.0.0.1', resolve));
const ttydPort = mockTtyd.address().port;

process.env.MCP_BEARER_TOKEN = 'term-test-token';
process.env.PROJECT_SLUG = 'term-demo';
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.WORKSPACE_DIR = wsDir;
process.env.TMUX_BIN = mockTmux;
process.env.PS_BIN = mockPs;
process.env.TTYD_PORT = String(ttydPort);
process.env.TERMINAL_AUTOLAUNCH_DEBOUNCE_MS = '60000';
process.env.GH_BIN = '/bin/false';

const gwMod = await import('./templates/railway-worker/gateway.mjs?termtest=' + Date.now());
const gwServer = gwMod.server;
await new Promise((resolve) => gwServer.listen(0, '127.0.0.1', resolve));
const gwPort = gwServer.address().port;
const baseUrl = `http://127.0.0.1:${gwPort}`;
const authHeaders = { 'CF-Access-Jwt-Assertion': 'test-jwt' };

function readTmuxLog() {
  if (!fs.existsSync(tmuxLogFile)) return [];
  return fs.readFileSync(tmuxLogFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
function clearTmuxLog() {
  if (fs.existsSync(tmuxLogFile)) fs.unlinkSync(tmuxLogFile);
}

try {
  // Case 1: Idle shell + interactive authenticated + lastSessionId -> GET /terminal auto-sends cc-launch (auto-resumes!)
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), '{}');
  fs.writeFileSync(path.join(claudeDir, 'last-session.json'), JSON.stringify({ sessionId: 'sess-abc-123' }));
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|bash|/workspace/corhub/nexus|100',
    capture: 'root@box:/workspace/corhub/nexus# ',
    psOut: '100 1 bash /bin/bash',
  }));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();

  const termRes = await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(termRes.status, 200);
  const termHtml = await termRes.text();
  assert.ok(termHtml.includes('id="bar"'), 'wrapper should render status bar');
  assert.ok(termHtml.includes('id="tip-box"'), 'wrapper should include instant hover tooltip box');
  assert.ok(termHtml.includes('id="model-effort-btn"'), 'wrapper should include model/effort switcher button');
  assert.ok(termHtml.includes('id="me-popover"'), 'wrapper should include model/effort popover');
  assert.ok(termHtml.includes('id="ctx-pill"') && termHtml.includes('id="ctx-popover"') && termHtml.includes('id="ctx-compact-btn"') && termHtml.includes('400000') && termHtml.includes('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'), 'wrapper should include clickable Ctx popover with /compact and 400k auto-compact instructions');
  assert.ok(termHtml.includes('🛣️ Get On Road') && termHtml.includes('🔄 Get Back On Road'), 'wrapper should include Get On Road and Get Back On Road states');
  assert.ok(termHtml.includes('id="sugg-btn"'), 'wrapper should include prompt suggestions toggle');
  assert.ok(termHtml.includes('id="prompt-primary-btn"') && termHtml.includes('id="prompts-menu-btn"'), 'wrapper should include context-aware quick prompt controls');
  assert.ok(termHtml.includes('id="help-btn"'), 'wrapper should include ? help button');
  assert.ok(termHtml.includes('id="help-backdrop"'), 'wrapper should include help guide dialog');
  assert.ok(termHtml.includes('id="help-snapshot"') && termHtml.includes('id="help-full-prompt"') && termHtml.includes('id="help-copy-full-btn"'), 'wrapper should include dynamic help snapshot and fallback prompt copy box');
  assert.ok(!termHtml.includes('id="pickup-btn"'), 'wrapper should not include legacy per-crew Assign Super button on top bar');
  assert.ok(termHtml.includes('id="flavor-pill"') && termHtml.includes('id="exit-claude-btn"') && termHtml.includes('id="upd-corhub-pill"') && termHtml.includes('id="upd-cc-pill"'), 'wrapper should include Crew Type, /exit, and Corhub/CC update advisory pills');
  assert.ok(termHtml.includes('✋ Take Control') && termHtml.includes('✋ Operator Control'), 'wrapper should use Operator Control / Take Control terminology');
  assert.ok(termHtml.includes('src="/terminal/?embed=1"'), 'wrapper should embed raw ttyd');
  assert.ok(termHtml.includes('href="/terminal/?raw=1"'), 'wrapper should include Raw escape hatch link');
  assert.ok(termHtml.includes('Auto-resuming last Claude session'), 'wrapper should announce auto-resume');

  // Verify embedded client JS parses cleanly with zero syntax errors
  const scriptMatch = termHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'terminal wrapper should contain inline script');
  new Function(scriptMatch[1]);

  const log1 = readTmuxLog();
  assert.equal(log1.length, 2, 'expected send-keys -l + Enter');
  assert.equal(log1[0][log1[0].length - 1], 'cc-launch');
  assert.equal(log1[1][log1[1].length - 1], 'Enter');

  // Case 2: Debounce prevents double-send on immediate refresh
  clearTmuxLog();
  const termRes2 = await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(termRes2.status, 200);
  assert.equal(readTmuxLog().length, 0, 'debounce should prevent double-sending cc-launch');

  // Case 3: Idle shell + interactive unauthenticated -> sends claude auth login && cc-launch
  fs.unlinkSync(path.join(claudeDir, '.credentials.json'));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  const termResLogin = await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(termResLogin.status, 200);
  const logLogin = readTmuxLog();
  assert.equal(logLogin.length, 2);
  assert.equal(logLogin[0][logLogin[0].length - 1], 'claude auth login && cc-launch');

  // Case 4: Idle shell + OpenRouter API mode (no .credentials.json) -> sends cc-launch (NOT auth login)
  process.env.ANTHROPIC_BASE_URL = 'https://openrouter.ai/api';
  process.env.ANTHROPIC_AUTH_TOKEN = 'sk-or-test';
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  const logOr = readTmuxLog();
  assert.equal(logOr.length, 2);
  assert.equal(logOr[0][logOr[0].length - 1], 'cc-launch');
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_AUTH_TOKEN;

  // Case 5: Partial half-typed input on shell prompt -> auto-launch backs off
  fs.writeFileSync(path.join(claudeDir, '.credentials.json'), '{}');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|bash|/workspace/corhub/nexus|100',
    capture: 'root@box:/workspace/corhub/nexus# git st',
    psOut: '100 1 bash /bin/bash',
  }));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(readTmuxLog().length, 0, 'partial input must block auto-launch');

  // Case 6: Claude already running (child process) -> auto-launch sends NOTHING and POST /terminal/launch returns 409
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|node|/workspace/corhub/nexus|100',
    capture: 'Claude Code >',
    psOut: '100 1 bash /bin/bash\n200 100 node node /usr/local/bin/claude --remote-control',
  }));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(readTmuxLog().length, 0, 'running Claude must never receive auto-launch keys');

  // Verify terminal wrapper HTML includes preview popover and valid inline JS
  const termPreviewRes = await fetch(`${baseUrl}/terminal`, { headers: authHeaders });
  assert.equal(termPreviewRes.status, 200);
  const termPreviewHtml = await termPreviewRes.text();
  assert.ok(termPreviewHtml.includes('id="preview-btn"'), 'terminal bar should include Preview button');
  assert.ok(termPreviewHtml.includes('id="preview-popover"'), 'terminal bar should include Preview popover');
  const termScriptMatch = termPreviewHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(termScriptMatch && termScriptMatch[1], 'terminal wrapper should include inline script');
  new Function(termScriptMatch[1]);

  process.env.ORG_NAME = 'demo-org';
  process.env.GCP_PROJECT_ID = 'demo-gcp-proj';
  const termPreviewDir = path.join(wsDir, 'preview');
  fs.mkdirSync(termPreviewDir, { recursive: true });
  fs.writeFileSync(path.join(termPreviewDir, 'demo.html'), '<h1>Demo</h1>');
  const stRes = await fetch(`${baseUrl}/terminal/status?refresh=1`, { headers: authHeaders });
  assert.equal(stRes.status, 200);
  const stData = await stRes.json();
  assert.equal(stData.terminal.paneStatus, 'claude_running');
  assert.equal(stData.lastSessionId, 'sess-abc-123');
  assert.equal(stData.orgMeta.orgName, 'demo-org');
  assert.equal(stData.orgMeta.gcpProject, 'demo-gcp-proj');
  assert.equal(stData.orgMeta.superRuntimeRepoUrl, 'https://github.com/demo-org/cc-dispatch-super');
  assert.equal(stData.terminal.needsResumeChecks, false, 'uninitialized nexus should show Get On Road, not needsResumeChecks');
  assert.ok(stData.preview && Array.isArray(stData.preview.files), '/terminal/status should include preview summary');
  assert.ok(stData.preview.files.some((f) => f.name === 'demo.html' && f.urlPath === '/__files/demo.html'), '/terminal/status should list files in /workspace/preview/');
  fs.unlinkSync(path.join(termPreviewDir, 'demo.html'));

  // Initialized nexus with no turn since boot -> needsResumeChecks=true (Get Back On Road)
  fs.writeFileSync(path.join(wsDir, 'corhub/nexus/CLAUDE.md'), '# nexus\n');
  const stResumed = await (await fetch(`${baseUrl}/terminal/status`, { headers: authHeaders })).json();
  assert.equal(stResumed.terminal.nexusInitialized, true);
  assert.equal(stResumed.terminal.needsResumeChecks, true, 'initialized nexus without post-boot turn should set needsResumeChecks=true');

  // After a post-boot turn recorded in telemetry -> needsResumeChecks=false (hidden)
  fs.writeFileSync(path.join(claudeDir, 'telemetry.json'), JSON.stringify({
    claude: { lastTurnStartedAt: new Date(Date.now() + 60000).toISOString() },
  }));
  const stRolling = await (await fetch(`${baseUrl}/terminal/status`, { headers: authHeaders })).json();
  assert.equal(stRolling.terminal.needsResumeChecks, false, 'after post-boot turn needsResumeChecks should clear to false');
  fs.unlinkSync(path.join(wsDir, 'corhub/nexus/CLAUDE.md'));
  fs.unlinkSync(path.join(claudeDir, 'telemetry.json'));
  delete process.env.ORG_NAME;
  delete process.env.GCP_PROJECT_ID;

  const conflictRes = await fetch(`${baseUrl}/terminal/launch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ mode: 'auto' }),
  });
  assert.equal(conflictRes.status, 409, 'launching while Claude is running should return 409');

  // Case 7: ?raw=1 escape hatch skips wrapper AND skips auto-launch
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|bash|/workspace/corhub/nexus|100',
    capture: 'root@box:/workspace/corhub/nexus# ',
    psOut: '100 1 bash /bin/bash',
  }));
  clearTmuxLog();
  gwMod.resetAutoLaunchDebounce();
  const rawRedirect = await fetch(`${baseUrl}/terminal?raw=1`, { headers: authHeaders, redirect: 'manual' });
  assert.equal(rawRedirect.status, 302);
  assert.equal(rawRedirect.headers.get('location'), '/terminal/?raw=1');
  assert.equal(readTmuxLog().length, 0, '?raw=1 redirect must not auto-launch');

  const rawRes = await fetch(`${baseUrl}/terminal/?raw=1`, { headers: authHeaders });
  assert.equal(rawRes.status, 200);
  assert.equal(await rawRes.text(), 'RAW_TTYD_OK:/terminal/');
  assert.equal(readTmuxLog().length, 0, '/terminal/?raw=1 must not auto-launch');

  // Case 8: POST /terminal/launch CSRF guard + fresh mode
  const noCsrf = await fetch(`${baseUrl}/terminal/launch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'fresh' }),
  });
  assert.equal(noCsrf.status, 403, 'browser POST /terminal/launch must require X-Requested-With: fetch');

  const freshRes = await fetch(`${baseUrl}/terminal/launch`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ mode: 'fresh' }),
  });
  assert.equal(freshRes.status, 200);
  const freshLog = readTmuxLog();
  assert.equal(freshLog.length, 2);
  assert.equal(freshLog[0][freshLog[0].length - 1], 'cc-launch --fresh');

  // Case 9: POST /terminal/prompt & POST /terminal/claude-settings (model/effort + promptSuggestionEnabled)
  // Refuses /terminal/prompt when Claude is NOT running (shell_idle)
  const promptWhileShell = await fetch(`${baseUrl}/terminal/prompt`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ prompt: 'Run launch checks' }),
  });
  assert.equal(promptWhileShell.status, 409, 'quick prompt must return 409 when Claude is not running');

  // Switch scenario to Claude running & idle
  const stateFile = path.join(tmpDir, 'claude-state.json');
  process.env.CLAUDE_STATE_FILE = stateFile;
  fs.writeFileSync(stateFile, JSON.stringify({ state: 'idle', claudeActivity: 'idle', seq: 1 }));
  fs.writeFileSync(scenarioFile, JSON.stringify({
    paneLine: '%0|1|claude|/workspace/corhub/nexus|100',
    capture: '>',
    psOut: '100 1 claude claude',
  }));
  clearTmuxLog();

  // CSRF check on /terminal/prompt & /terminal/claude-settings
  const promptNoCsrf = await fetch(`${baseUrl}/terminal/prompt`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'Run launch checks' }),
  });
  assert.equal(promptNoCsrf.status, 403);
  const settingsNoCsrf = await fetch(`${baseUrl}/terminal/claude-settings`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ effort: 'high' }),
  });
  assert.equal(settingsNoCsrf.status, 403);

  // Quick prompt succeeds when Claude is running & idle
  const promptOk = await fetch(`${baseUrl}/terminal/prompt`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ prompt: 'Run launch checks', preserveSuper: true }),
  });
  assert.equal(promptOk.status, 200);
  const pLog = readTmuxLog();
  assert.equal(pLog.length, 2);
  assert.equal(pLog[0][pLog[0].length - 1], 'Run launch checks');

  // Model & effort switcher persists to settings.json AND sends live /model + /effort
  clearTmuxLog();
  const meRes = await fetch(`${baseUrl}/terminal/claude-settings`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ model: 'sonnet', effort: 'high', promptSuggestionEnabled: true, applyLive: true }),
  });
  assert.equal(meRes.status, 200);
  const meData = await meRes.json();
  assert.equal(meData.claudeSettings.model, 'sonnet');
  assert.equal(meData.claudeSettings.effort, 'high');
  assert.equal(meData.claudeSettings.promptSuggestionEnabled, true);
  assert.equal(meData.appliedLive, true);
  assert.deepEqual(meData.liveCommands, ['/model sonnet', '/effort high']);
  await new Promise((r) => setTimeout(r, 420));
  const meLog = readTmuxLog();
  assert.equal(meLog.length, 4, 'expected /model sonnet + Enter and /effort high + Enter');
  assert.equal(meLog[0][meLog[0].length - 1], '/model sonnet');
  assert.equal(meLog[2][meLog[2].length - 1], '/effort high');

  // Verify settings.json persisted on disk and entrypoint defaults promptSuggestionEnabled to false
  const diskSettings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(diskSettings.model, 'sonnet');
  assert.equal(diskSettings.effortLevel, 'high');
  assert.equal(diskSettings.promptSuggestionEnabled, true);
  assert.ok(fs.readFileSync('./templates/railway-worker/entrypoint.sh', 'utf8').includes('cfg.promptSuggestionEnabled = false'), 'entrypoint.sh should default promptSuggestionEnabled to false');

  // Refuses /terminal/prompt when Claude is actively working
  fs.writeFileSync(stateFile, JSON.stringify({ state: 'working', claudeActivity: 'working', seq: 2 }));
  const promptWhileWorking = await fetch(`${baseUrl}/terminal/prompt`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ prompt: '/compact' }),
  });
  assert.equal(promptWhileWorking.status, 409, 'quick prompt must return 409 while Claude is working');
} finally {
  delete process.env.CLAUDE_STATE_FILE;
  await new Promise((resolve) => gwServer.close(resolve));
  await new Promise((resolve) => mockTtyd.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
console.log('Context-aware /terminal status bar, auto-launch, model/effort switcher, quick prompts, and ?raw=1 tests passed!');
NODE_EOF

echo "24. Testing Railway live cost tracking & 1-click + New Worker provisioning (CF Tunnel + Railway GraphQL + D1)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import worker, { deriveWorkerToken } from './templates/fleet-dashboard/worker.mjs';
import { calculateRailwayCosts, getFleetRailwayUsage, resetRailwayUsageCache } from './templates/fleet-dashboard/railway.mjs';
import { listFleetWorkerDocs, resetDocsCache, validateDocRelPath } from './templates/fleet-dashboard/docs.mjs';

function makeD1Adapter(sqlite) {
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      return {
        _params: [],
        bind(...params) { this._params = params; return this; },
        async first() { return stmt.get(...this._params) ?? null; },
        async all() { return { results: stmt.all(...this._params) }; },
        async run() {
          const info = stmt.run(...this._params);
          return { success: true, meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) } };
        },
      };
    },
  };
}

// 1. Exact Railway cost calculation math
const costRes = calculateRailwayCosts([
  { measurement: 'MEMORY_USAGE_GB', value: 2490.42 },
  { measurement: 'CPU_USAGE', value: 49.03 },
  { measurement: 'NETWORK_TX_GB', value: 0.335 },
  { measurement: 'DISK_USAGE_GB', value: 835.37 },
], 'value');
assert.equal(costRes.breakdown.memoryUsd, 0.58);
assert.equal(costRes.breakdown.cpuUsd, 0.02);
assert.equal(costRes.breakdown.networkUsd, 0.02);
assert.equal(costRes.totalUsd, 0.62);

// 2. Mock Cloudflare + Railway GraphQL for getFleetRailwayUsage & POST /api/workers/provision
const origFetch = globalThis.fetch;
const calls = [];
let createdVars = null;
let updatedImage = null;
let deployedServiceId = null;

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = init.body ? JSON.parse(String(init.body)) : null;
  calls.push({ url: u, method, body });

  if (u.startsWith('https://backboard.railway.com/graphql/v2')) {
    const q = String(body?.query || '');
    if (q.includes('ListApiTokenWorkspaces')) {
      return new Response(JSON.stringify({
        data: {
          apiToken: {
            workspaces: [{
              id: 'ws-1',
              name: '2ndcortex-labs Projects',
            }],
          },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('WorkspaceProjects')) {
      assert.equal(body.variables.workspaceId, 'ws-1');
      return new Response(JSON.stringify({
        data: {
          workspace: {
            id: 'ws-1',
            name: '2ndcortex-labs Projects',
            projects: {
              edges: [
                { node: { id: 'proj-test', name: 'rw-test-worker', environments: { edges: [{ node: { id: 'env-1', name: 'production' } }] }, services: { edges: [{ node: { id: 'svc-1', name: 'worker' } }] } } },
                { node: { id: 'proj-other', name: 'Externalities Endpoints', environments: { edges: [] }, services: { edges: [] } } },
              ],
            },
          },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('ProjectUsage')) {
      return new Response(JSON.stringify({
        data: {
          usage: [
            { measurement: 'MEMORY_USAGE_GB', value: 2490.42 },
            { measurement: 'CPU_USAGE', value: 49.03 },
            { measurement: 'NETWORK_TX_GB', value: 0.335 },
            { measurement: 'DISK_USAGE_GB', value: 835.37 },
          ],
          estimatedUsage: [
            { measurement: 'MEMORY_USAGE_GB', estimatedValue: 6333.82 },
            { measurement: 'CPU_USAGE', estimatedValue: 126.14 },
            { measurement: 'NETWORK_TX_GB', estimatedValue: 0.858 },
            { measurement: 'DISK_USAGE_GB', estimatedValue: 2190.12 },
          ],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('projectCreate')) {
      assert.equal(body.variables.input.name, 'cc-alpha-site');
      return new Response(JSON.stringify({
        data: { projectCreate: { id: 'proj-alpha', name: 'cc-alpha-site', environments: { edges: [{ node: { id: 'env-alpha', name: 'production' } }] } } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('serviceCreate')) {
      assert.equal(body.variables.input.name, 'worker');
      return new Response(JSON.stringify({
        data: { serviceCreate: { id: 'svc-alpha', name: 'worker' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('volumeCreate')) {
      assert.equal(body.variables.input.mountPath, '/workspace');
      return new Response(JSON.stringify({
        data: { volumeCreate: { id: 'vol-alpha', name: 'workspace' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('variableCollectionUpsert')) {
      createdVars = body.variables.input.variables;
      assert.equal(body.variables.input.skipDeploys, true);
      return new Response(JSON.stringify({ data: { variableCollectionUpsert: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('serviceInstanceUpdate')) {
      updatedImage = body.variables.input.source.image;
      return new Response(JSON.stringify({ data: { serviceInstanceUpdate: true } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (q.includes('serviceInstanceDeployV2')) {
      deployedServiceId = body.variables.serviceId;
      return new Response(JSON.stringify({ data: { serviceInstanceDeployV2: 'dep-alpha-1' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  }

  if (u.includes('/cfd_tunnel?name=cc-alpha-site') || u.includes('/cfd_tunnel?name=rw-alpha-site')) {
    return new Response(JSON.stringify({ success: true, result: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.endsWith('/cfd_tunnel') && method === 'POST') {
    return new Response(JSON.stringify({ success: true, result: { id: 'tun-alpha' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('/cfd_tunnel/tun-alpha/configurations') && method === 'PUT') {
    return new Response(JSON.stringify({ success: true, result: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('/dns_records?type=CNAME')) {
    return new Response(JSON.stringify({ success: true, result: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.endsWith('/dns_records') && method === 'POST') {
    return new Response(JSON.stringify({ success: true, result: { id: 'dns-alpha' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('/cfd_tunnel/tun-alpha/token')) {
    return new Response(JSON.stringify({ success: true, result: 'mock-cf-tunnel-token-alpha' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('api.github.com/repos/2ndcortex-labs/super-docs/git/trees/main')) {
    return new Response(JSON.stringify({
      tree: [
        { type: 'blob', path: 'crews/test-worker/BRIEF.md' },
        { type: 'blob', path: 'crews/test-worker/HANDOFF.md' },
        { type: 'blob', path: 'crews/test-worker/notes/spec.md' },
        { type: 'blob', path: 'crews/test-worker/northstar.md' },
        { type: 'blob', path: 'crews/test-worker/ignore.txt' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('api.github.com/repos/2ndcortex-labs/super-docs/contents/crews/test-worker/notes/spec.md')) {
    return new Response('# Spec\n\nAll good.', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }

  throw new Error(`Unexpected mocked fetch: ${method} ${u}`);
};

try {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8'));
  const db = makeD1Adapter(sqlite);

  const env = {
    DB: db,
    ORG_NAME: '2ndcortex-labs',
    CF_ACCOUNT_ID: 'acc-1',
    CF_ZONE_ID: 'zone-1',
    CF_DOMAIN: 'mytunnels.fyi',
    CF_API_TOKEN: 'cf-tok',
    CF_ACCESS_CLIENT_ID: 'cid',
    CF_ACCESS_CLIENT_SECRET: 'csec',
    MCP_BASE_SECRET: '0123456789abcdef',
    RAILWAY_API_TOKEN: 'rw-tok',
    RAILWAY_WORKER_IMAGE: 'ghcr.io/2ndcortex-labs/cc-railway-worker:latest',
    SUPER_DOCS_REPO: '2ndcortex-labs/super-docs',
    SUPER_DOCS_RO_TOKEN: 'ghp_mock_ro',
  };

  // A. Roster Railway usage sums ONLY cc-*/rw-* projects (ignores Externalities Endpoints) and caches 5m
  resetRailwayUsageCache();
  const u1 = await getFleetRailwayUsage(env, { nowMs: 1000000 });
  assert.equal(u1.enabled, true);
  assert.equal(u1.workerProjectCount, 1);
  assert.equal(u1.currentUsd, 0.62);
  assert.equal(u1.estimatedUsd, 1.57);
  assert.equal(u1.bySlug['test-worker'].projectId, 'proj-test');
  const callsAfterFirst = calls.length;
  const u2 = await getFleetRailwayUsage(env, { nowMs: 1005000 });
  assert.equal(calls.length, callsAfterFirst, 'second call within 5m should hit cache');
  assert.equal(u2.currentUsd, 0.62);
  await getFleetRailwayUsage(env, { forceFresh: true, nowMs: 1006000 });
  assert.ok(calls.length > callsAfterFirst, 'forceFresh should bypass cache');

  // B. POST /api/workers/provision requires admin auth + blocks reserved slugs
  const unauthRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/workers/provision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'alpha-site' }),
  }), env);
  assert.equal(unauthRes.status, 403);

  const reservedRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/workers/provision', {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'cc-dispatch' }),
  }), env);
  assert.equal(reservedRes.status, 400);

  // B2. Reject ad-hoc crew provisioning without an existing Road Project (project_slug required)
  const noProjRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/workers/provision', {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'alpha-site', crewType: 'utility' }),
  }), env);
  assert.equal(noProjRes.status, 400);

  const createProjRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects', {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'alpha', brief: 'Alpha Road Project' }),
  }), env);
  assert.equal(createProjRes.status, 201);

  const createSuperRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/alpha/supers', {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
    body: JSON.stringify({ crewSlug: 'alpha-crew', label: 'Alpha Lead Super', machine: 'same' }),
  }), env);
  assert.equal(createSuperRes.status, 201);

  // C. Full 1-click provision: CF Tunnel + DNS + Railway project/service/volume/vars/image/deploy + D1 Road Project link & initial work order
  const provRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/workers/provision', {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      slug: 'alpha-site',
      project_slug: 'alpha',
      crewType: 'utility',
      billingMode: 'interactive',
      priority: 1,
      initialWorkTitle: 'Stand up Alpha Site',
      initialWorkDetails: 'Initialize repo and deploy MVP',
    }),
  }), env);
  assert.equal(provRes.status, 201);
  const provData = await provRes.json();
  assert.equal(provData.ok, true);
  assert.equal(provData.slug, 'alpha-site');
  assert.equal(provData.project_slug, 'alpha');
  assert.equal(provData.crewType, 'utility');
  assert.equal(provData.workerFlavor, 'bare');
  assert.equal(provData.tunnel.name, 'cc-alpha-site');
  assert.equal(provData.urls.terminal, 'https://alpha-site.mytunnels.fyi/terminal');
  assert.equal(provData.urls.preview, 'https://alpha-site-preview.mytunnels.fyi');
  assert.equal(provData.tunnel.previewHostname, 'alpha-site-preview.mytunnels.fyi');
  assert.equal(provData.railway.projectId, 'proj-alpha');
  assert.equal(provData.railway.deploymentId, 'dep-alpha-1');
  assert.equal(updatedImage, 'ghcr.io/2ndcortex-labs/cc-railway-worker:latest');
  assert.equal(deployedServiceId, 'svc-alpha');
  const expectedWorkerToken = await deriveWorkerToken('0123456789abcdef', 'alpha-site');
  assert.equal(createdVars.MCP_BEARER_TOKEN, expectedWorkerToken);
  assert.equal(createdVars.CF_TUNNEL_TOKEN, 'mock-cf-tunnel-token-alpha');
  assert.equal(createdVars.PROJECT_SLUG, 'alpha-site');
  assert.equal(createdVars.WORKER_FLAVOR, 'bare');
  assert.equal(createdVars.CF_DOMAIN, 'mytunnels.fyi');
  assert.ok(provData.initialOrder && provData.initialOrder.title === 'Stand up Alpha Site');
  assert.equal(provData.initialOrder.priority, 1);

  // D. Read-only super-docs .md lister + hover preview content endpoint + path traversal guard
  resetDocsCache();
  assert.equal(validateDocRelPath('../secret.md'), '');
  assert.equal(validateDocRelPath('notes/spec.md'), 'notes/spec.md');
  const docsIdx = await listFleetWorkerDocs(env, { forceFresh: true });
  assert.equal(docsIdx.enabled, true);
  assert.deepEqual(
    docsIdx.bySlug['test-worker'].map((d) => d.relPath),
    ['HANDOFF.md', 'northstar.md', 'BRIEF.md', 'notes/spec.md']
  );
  const docContentRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/workers/test-worker/docs/content?path=notes/spec.md', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
  }), env);
  assert.equal(docContentRes.status, 200);
  const docContentData = await docContentRes.json();
  assert.equal(docContentData.ok, true);
  assert.ok(docContentData.content.includes('# Spec'));
  const badDocRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/workers/test-worker/docs/content?path=../etc/passwd.md', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
  }), env);
  assert.equal(badDocRes.status, 400);

  console.log('Railway live cost tracking, Roadwork/Utility crew types, 1-click + New Crew, & super-docs .md preview tests passed!');
} finally {
  globalThis.fetch = origFetch;
  resetRailwayUsageCache();
  resetDocsCache();
}
NODE_EOF

echo "25. Testing dedicated Operator Review Preview Server (static /workspace/preview/, symlink/traversal guard, & live dev-server proxy)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-test-'));
const previewDir = path.join(tmpDir, 'preview');
const outsideFile = path.join(tmpDir, 'secret.txt');
fs.mkdirSync(path.join(previewDir, 'demo-app'), { recursive: true });
fs.writeFileSync(path.join(previewDir, 'report.html'), '<h1>Q4 Report</h1>');
fs.writeFileSync(path.join(previewDir, 'notes.md'), '# Review Notes\nHello');
fs.writeFileSync(path.join(previewDir, 'demo-app', 'index.html'), '<div>Demo App</div>');
fs.writeFileSync(outsideFile, 'TOP_SECRET');
fs.symlinkSync(outsideFile, path.join(previewDir, 'escape.txt'));

process.env.PROJECT_SLUG = 'demo-preview';
process.env.PREVIEW_DIR = previewDir;

const { createPreviewServer, getPreviewSummary, resetPreviewPortCache } = await import('./templates/railway-worker/preview-server.mjs');
const pvServer = createPreviewServer({
  isAuthorized: (req) => Boolean(req.headers['cf-access-jwt-assertion'] || req.headers['authorization'] === 'Bearer test-pv'),
});
await new Promise((r) => pvServer.listen(0, '127.0.0.1', r));
const pvBase = `http://127.0.0.1:${pvServer.address().port}`;

// Spin up a mock local dev server on an ephemeral port and expose via PREVIEW_APP_PORT
const mockDev = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`LIVE_DEV_OK:${req.url}`);
});
await new Promise((r) => mockDev.listen(0, '127.0.0.1', r));
const devPort = mockDev.address().port;

try {
  // 1. Health endpoint works without auth; gallery requires auth (401)
  const hRes = await fetch(`${pvBase}/__preview/health`);
  assert.equal(hRes.status, 200);
  const hData = await hRes.json();
  assert.equal(hData.ok, true);
  assert.equal(hData.service, 'cc-preview');

  const unauthRes = await fetch(`${pvBase}/__files/`);
  assert.equal(unauthRes.status, 401);

  const authHeaders = { 'Cf-Access-Jwt-Assertion': 'fake-jwt' };

  // 2. Gallery lists saved files & folder index
  const galRes = await fetch(`${pvBase}/__files/`, { headers: authHeaders });
  assert.equal(galRes.status, 200);
  const galHtml = await galRes.text();
  assert.ok(galHtml.includes('report.html'));
  assert.ok(galHtml.includes('demo-app/'));

  // 3. Serves HTML, subfolder index.html, and rendered Markdown
  const repRes = await fetch(`${pvBase}/__files/report.html`, { headers: authHeaders });
  assert.equal(repRes.status, 200);
  assert.ok(repRes.headers.get('content-type').includes('text/html'));
  assert.equal(await repRes.text(), '<h1>Q4 Report</h1>');

  const subRes = await fetch(`${pvBase}/__files/demo-app/`, { headers: authHeaders });
  assert.equal(subRes.status, 200);
  assert.equal(await subRes.text(), '<div>Demo App</div>');

  const mdRawRes = await fetch(`${pvBase}/__files/notes.md?raw=1`, { headers: authHeaders });
  assert.equal(mdRawRes.status, 200);
  assert.ok((await mdRawRes.text()).includes('# Review Notes'));

  // 4. Blocks path traversal AND symlink escape outside PREVIEW_DIR
  const travRes = await fetch(`${pvBase}/__files/%2e%2e/secret.txt`, { headers: authHeaders });
  assert.equal(travRes.status, 404);
  const symRes = await fetch(`${pvBase}/__files/escape.txt`, { headers: authHeaders });
  assert.equal(symRes.status, 404);

  // 5. Detects active live dev server and proxies root / while keeping /__files/ accessible!
  process.env.PREVIEW_APP_PORT = String(devPort);
  resetPreviewPortCache();
  const sum = await getPreviewSummary({ forceFresh: true });
  assert.equal(sum.livePort, devPort);
  assert.ok(sum.files.some((f) => f.name === 'report.html'));

  const liveRes = await fetch(`${pvBase}/hello?x=1`, { headers: authHeaders });
  assert.equal(liveRes.status, 200);
  assert.equal(await liveRes.text(), 'LIVE_DEV_OK:/hello?x=1');

  const stillFilesRes = await fetch(`${pvBase}/__files/report.html`, { headers: authHeaders });
  assert.equal(stillFilesRes.status, 200);
  assert.equal(await stillFilesRes.text(), '<h1>Q4 Report</h1>');

  // Rendered Markdown viewer for /workspace/preview/drafts/*.md and read-only /__roadwork/**/*.md (works even while dev server runs!)
  fs.mkdirSync(path.join(previewDir, 'drafts'), { recursive: true });
  fs.writeFileSync(path.join(previewDir, 'drafts', 'spec-draft.md'), '# Spec Draft\n\n- **Goal:** Save tokens\n- [x] Rendered cleanly\n');
  const rwDir = path.join(tmpDir, 'roadwork-mock');
  fs.mkdirSync(path.join(rwDir, 'atlases', 'core'), { recursive: true });
  fs.writeFileSync(path.join(rwDir, 'charter.md'), '# Crew Charter\n\n| Key | Value |\n|---|---|\n| Stack | Go |\n');
  fs.writeFileSync(path.join(rwDir, 'config.json'), '{"notify-token":"super-secret-must-never-serve"}');
  process.env.ROADWORK_DIR = rwDir;

  const rDraftHtml = await fetch(`${pvBase}/__files/drafts/spec-draft.md`, { headers: authHeaders });
  assert.equal(rDraftHtml.status, 200);
  const draftHtml = await rDraftHtml.text();
  assert.match(draftHtml, /<h1>Spec Draft<\/h1>/);
  assert.match(draftHtml, /<strong>Goal:<\/strong>/);

  const rRwIndex = await fetch(`${pvBase}/__roadwork/`, { headers: authHeaders });
  assert.equal(rRwIndex.status, 200);
  const rwIndexHtml = await rRwIndex.text();
  assert.match(rwIndexHtml, /charter\.md/);
  assert.ok(!rwIndexHtml.includes('config.json'), 'roadwork gallery must never list config.json');

  const rRwDoc = await fetch(`${pvBase}/__roadwork/charter.md`, { headers: authHeaders });
  assert.equal(rRwDoc.status, 200);
  const rwDocHtml = await rRwDoc.text();
  assert.match(rwDocHtml, /<h1>Crew Charter<\/h1>/);
  assert.match(rwDocHtml, /<td>Stack<\/td>/);

  const rRwRaw = await fetch(`${pvBase}/__roadwork/charter.md?raw=1`, { headers: authHeaders });
  assert.equal(rRwRaw.status, 200);
  assert.match(await rRwRaw.text(), /^# Crew Charter/);

  // Non-markdown files (like config.json holding notify-token) MUST be blocked!
  const rRwCfg = await fetch(`${pvBase}/__roadwork/config.json`, { headers: authHeaders });
  assert.equal(rRwCfg.status, 404);
  delete process.env.ROADWORK_DIR;

  console.log('Operator Review Preview Server tests passed!');
} finally {
  delete process.env.PREVIEW_APP_PORT;
  delete process.env.PREVIEW_DIR;
  resetPreviewPortCache();
  await new Promise((r) => pvServer.close(r));
  await new Promise((r) => mockDev.close(r));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF

echo "26. Verifying Super doc-creation skills (2-tier router, 5 grilling/compiler skills, voice protocol) & sync-cc-super.sh..."
for sk in cc-super-drive cc-super-docs cc-super-manifesto cc-super-geometry cc-super-charter cc-super-brief cc-super-playbook; do
  [ -f ".agents/skills/${sk}/SKILL.md" ] || { echo "ERROR: missing .agents/skills/${sk}/SKILL.md" >&2; exit 1; }
  grep -Fq "name: ${sk}" ".agents/skills/${sk}/SKILL.md" || { echo "ERROR: frontmatter name mismatch in ${sk}" >&2; exit 1; }
done
[ -f ".agents/skills/cc-super-docs/references/voice-grill-protocol.md" ] || { echo "ERROR: missing voice-grill-protocol.md" >&2; exit 1; }
[ -f ".agents/skills/cc-super-drive/references/roadwork-engagement.md" ] || { echo "ERROR: missing roadwork-engagement.md" >&2; exit 1; }
grep -Fq "nexus/roadwork/charter.md" ".agents/skills/cc-super-charter/SKILL.md" || { echo "ERROR: cc-super-charter missing Roadwork charter path" >&2; exit 1; }
grep -Fq "/roadwork-charter folder" ".agents/skills/cc-super-charter/SKILL.md" || { echo "ERROR: cc-super-charter missing /roadwork-charter folder receive command" >&2; exit 1; }
SYNC_TEST_DIR="$(mktemp -d)"
trap 'rm -rf "${SYNC_TEST_DIR}"' EXIT
git init --bare -b main "${SYNC_TEST_DIR}/cc-super.git" >/dev/null 2>&1
SYNC_DRY_OUT="$(./scripts/sync-cc-super.sh --target "${SYNC_TEST_DIR}/cc-super.git" --dry-run)"
for sk in cc-super-drive cc-super-docs cc-super-manifesto cc-super-geometry cc-super-charter cc-super-brief cc-super-playbook; do
  printf '%s' "${SYNC_DRY_OUT}" | grep -Fq ".agents/skills/${sk}/SKILL.md" || { echo "ERROR: sync-cc-super.sh did not stage ${sk}" >&2; exit 1; }
done
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "voice-grill-protocol.md" || { echo "ERROR: sync-cc-super.sh did not stage voice-grill-protocol.md" >&2; exit 1; }
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "roadwork-engagement.md" || { echo "ERROR: sync-cc-super.sh did not stage roadwork-engagement.md" >&2; exit 1; }
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "scripts/crew-secrets.sh" || { echo "ERROR: sync-cc-super.sh did not stage crew-secrets.sh" >&2; exit 1; }
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "CLAUDE.md" || { echo "ERROR: sync-cc-super.sh did not stage CLAUDE.md shim" >&2; exit 1; }
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq ".claude/skills" || { echo "ERROR: sync-cc-super.sh did not stage .claude/skills symlink" >&2; exit 1; }
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "voice-standup/README.md" || { echo "ERROR: sync-cc-super.sh did not stage voice-standup/README.md" >&2; exit 1; }
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "voice-standup/SKILL.md" || { echo "ERROR: sync-cc-super.sh did not stage voice-standup/SKILL.md" >&2; exit 1; }
printf '%s' "${SYNC_DRY_OUT}" | grep -Fq "scripts/session-role-guard.sh" || { echo "ERROR: sync-cc-super.sh did not stage scripts/session-role-guard.sh" >&2; exit 1; }
echo "Super doc-creation skills & sync-cc-super.sh dry-run passed!"

echo "27. Testing Per-Crew Tooling Secret Stores (crew-secrets.sh, gateway /secrets/sync, 0600 env, reserved-key guard & Railway sync)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-crew-secrets-'));
const storeDir = path.join(tmpDir, 'gsm-mock');
const secretsFile = path.join(tmpDir, 'crew-secrets.env');
fs.mkdirSync(storeDir, { recursive: true });
fs.writeFileSync(
  path.join(storeDir, 'cce-tooling-pool.json'),
  JSON.stringify({ NPM_READ_TOKEN: "npm_pool_secret_'quoted'_991" }),
  { mode: 0o600 }
);
fs.writeFileSync(
  path.join(storeDir, 'cce-orchestrator-admin.json'),
  JSON.stringify({ SCL_RAILWAY_API_TOKEN: 'rw_admin_must_never_copy' }),
  { mode: 0o600 }
);

const railwayCalls = [];
const mockRailway = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    railwayCalls.push(body);
    if (body.query.includes('projects(first: 100)')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        data: {
          projects: {
            edges: [{
              node: {
                id: 'proj_1',
                name: 'cc-api-core',
                environments: { edges: [{ node: { id: 'env_1', name: 'production' } }] },
                services: { edges: [{ node: { id: 'svc_1', name: 'worker' } }] },
              },
            }],
          },
        },
      }));
    }
    if (body.query.includes('variableCollectionUpsert')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: { variableCollectionUpsert: true } }));
    }
    if (body.query.includes('variableDelete')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: { variableDelete: true } }));
    }
    res.writeHead(400);
    res.end('{}');
  });
});

await new Promise((r) => mockRailway.listen(0, '127.0.0.1', r));
const railwayPort = mockRailway.address().port;

const gwToken = 'test-crew-secrets-token-987654';
process.env.MCP_BEARER_TOKEN = gwToken;
process.env.PROJECT_SLUG = 'api-core';
process.env.CREW_SECRETS_FILE = secretsFile;
process.env.CREW_SECRETS_SKIP_TMUX = '1';
const { server: gwServer } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => gwServer.listen(0, '127.0.0.1', r));
const gwPort = gwServer.address().port;
const gwBase = `http://127.0.0.1:${gwPort}`;

const baseEnv = {
  ...process.env,
  SCL_SECRET_PROVIDER: 'shell',
  SCL_CREW_SECRETS_STORE_DIR: storeDir,
  SCL_CREW_GATEWAY_URL: gwBase,
  SCL_MCP_BEARER_TOKEN: gwToken,
  SCL_MCP_BASE_SECRET: '',
  SCL_RAILWAY_API_TOKEN: 'rw_mock_tok',
  SCL_RAILWAY_GRAPHQL_URL: `http://127.0.0.1:${railwayPort}/graphql`,
};

function runCli(args, input = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn('./scripts/crew-secrets.sh', args, { env: baseEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

try {
  // 1. Gateway auth guard: unauthenticated /secrets/sync -> 401; CF Access without Bearer -> 401
  const rUnauth = await fetch(`${gwBase}/secrets/sync`, { method: 'POST', body: '{}' });
  assert.equal(rUnauth.status, 401);
  const rCfOnly = await fetch(`${gwBase}/secrets/sync`, {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': 'fake.jwt.sig' },
    body: '{}',
  });
  assert.equal(rCfOnly.status, 401);

  // 2. set via --from-stdin (zero value echoed, 0600 file written, Railway upserted)
  const secretVal = "cf_dev_tok_'special'_!@#42";
  const setRes = await runCli(['set', 'api-core', 'CF_PREVIEW_TOKEN', '--from-stdin'], `${secretVal}\n`);
  assert.equal(setRes.status, 0, setRes.stderr);
  assert.ok(!setRes.stdout.includes(secretVal), 'stdout must never leak secret value');
  assert.ok(!setRes.stderr.includes(secretVal), 'stderr must never leak secret value');
  const setJson = JSON.parse(setRes.stdout);
  assert.equal(setJson.ok, true);
  assert.equal(setJson.live.synced, true);
  assert.equal(setJson.railway.synced, true);

  // Verify 0600 permissions and valid bash sourcing recovers exact value
  const st = fs.statSync(secretsFile);
  assert.equal(st.mode & 0o777, 0o600);
  const srcCheck = spawnSync('bash', ['-c', `. "${secretsFile}" && printf '%s' "$CF_PREVIEW_TOKEN"`], { encoding: 'utf8' });
  assert.equal(srcCheck.stdout, secretVal);

  // 3. copy-from approved tooling pool (zero value echoed)
  const copyRes = await runCli(['copy-from', 'api-core', 'cce-tooling-pool', 'NPM_READ_TOKEN', '--as', 'NPM_TOKEN']);
  assert.equal(copyRes.status, 0, copyRes.stderr);
  assert.ok(!copyRes.stdout.includes('npm_pool_secret'), 'copy-from must never leak value');
  const srcCheck2 = spawnSync('bash', ['-c', `. "${secretsFile}" && printf '%s' "$NPM_TOKEN"`], { encoding: 'utf8' });
  assert.equal(srcCheck2.stdout, "npm_pool_secret_'quoted'_991");

  // 4. list returns key names only (both GSM and live container)
  const listRes = await runCli(['list', 'api-core']);
  assert.equal(listRes.status, 0, listRes.stderr);
  const listJson = JSON.parse(listRes.stdout);
  assert.deepEqual(listJson.gsmKeys, ['CF_PREVIEW_TOKEN', 'NPM_TOKEN']);
  assert.deepEqual(listJson.liveContainer.keys, ['CF_PREVIEW_TOKEN', 'NPM_TOKEN']);
  assert.ok(!listRes.stdout.includes(secretVal) && !listRes.stdout.includes('npm_pool_secret'));

  // 5. Security guards: reserved platform keys blocked; copy-from admin store blocked; positional value blocked
  assert.notEqual((await runCli(['set', 'api-core', 'MCP_BEARER_TOKEN', '--from-stdin'], 'evil\n')).status, 0);
  assert.notEqual((await runCli(['set', 'api-core', 'ANTHROPIC_API_KEY', '--from-stdin'], 'evil\n')).status, 0);
  assert.notEqual((await runCli(['set', 'api-core', 'SCL_FOO', '--from-stdin'], 'evil\n')).status, 0);
  assert.notEqual((await runCli(['set', 'api-core', 'MY_KEY', 'raw-positional-secret'])).status, 0);
  const adminCopy = await runCli(['copy-from', 'api-core', 'cce-orchestrator-admin', 'SCL_RAILWAY_API_TOKEN', '--as', 'LEAKED']);
  assert.notEqual(adminCopy.status, 0);
  assert.match(adminCopy.stderr, /protected platform store/i);

  // 6. unset removes from GSM, live file, and Railway
  const unsetRes = await runCli(['unset', 'api-core', 'CF_PREVIEW_TOKEN']);
  assert.equal(unsetRes.status, 0, unsetRes.stderr);
  const listAfter = JSON.parse((await runCli(['list', 'api-core'])).stdout);
  assert.deepEqual(listAfter.gsmKeys, ['NPM_TOKEN']);
  assert.deepEqual(listAfter.liveContainer.keys, ['NPM_TOKEN']);
  assert.ok(railwayCalls.some((c) => c.query.includes('variableDelete') && c.variables?.input?.name === 'CF_PREVIEW_TOKEN'));
} finally {
  gwServer.close();
  mockRailway.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF
echo "Per-Crew Tooling Secret Stores tests passed!"

echo "28. Testing Project Crew Factory (project-factory.sh: geometry.md parser, plan, scaffold, provision, fail-closed Crew Type)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-factory-'));
const projDir = path.join(tmpDir, 'projects', 'acme');
fs.mkdirSync(projDir, { recursive: true });

const validGeom = path.join(projDir, 'geometry.md');
fs.writeFileSync(validGeom, [
  '# Project Geometry — acme',
  '## Plane: api-core',
  '- **Crew Type:** `Roadwork` (`corhub`) — multi-feature backend',
  '- **Owned Responsibility:** Core API service',
  '- **Tech Stack:**',
  '  - **Language / Runtime:** Go 1.24',
  '  - **Data / Storage:** Postgres',
  '## Plane: ops-helper',
  '- **Crew Type:** Utility — lightweight scripts',
  '- **Owned Responsibility:** Ad-hoc ops scripts',
  '- **Tech Stack:**',
  '  - **Language / Runtime:** Bash + Node 22',
].join('\n'));

const badGeom = path.join(tmpDir, 'bad-geometry.md');
fs.writeFileSync(badGeom, [
  '# Project Geometry — bad',
  '## Plane: vague-crew',
  '- **Crew Type:** `Roadwork` (`corhub`) | `Utility` (`bare`)',
].join('\n'));

const provisionedPayloads = [];
const mockDispatch = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/api/fleet') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, workers: [{ slug: 'ops-helper' }] }));
  }
  if (req.method === 'POST' && req.url === '/api/workers/provision') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      provisionedPayloads.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, slug: body.slug, urls: { terminal: `https://${body.slug}.example.test/terminal` } }));
    });
    return;
  }
  res.writeHead(404);
  res.end('{}');
});
await new Promise((r) => mockDispatch.listen(0, '127.0.0.1', r));
const dPort = mockDispatch.address().port;

const baseEnv = {
  ...process.env,
  SCL_SECRET_PROVIDER: 'shell',
  SCL_DISPATCH_URL: `http://127.0.0.1:${dPort}`,
  SCL_MCP_BASE_SECRET: 'factory-admin-secret-123',
};

function runFactory(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('./scripts/project-factory.sh', args, { env: baseEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

try {
  // 1. plan --json parses planes, exact Crew Types, and live Dispatch state
  const planRes = await runFactory(['plan', 'acme', '--json', '--geometry', validGeom]);
  assert.equal(planRes.status, 0, planRes.stderr);
  const plan = JSON.parse(planRes.stdout);
  assert.equal(plan.planes.length, 2);
  assert.equal(plan.planes[0].slug, 'api-core');
  assert.equal(plan.planes[0].crewType, 'roadwork');
  assert.equal(plan.planes[0].liveProvisioned, false);
  assert.equal(plan.planes[1].slug, 'ops-helper');
  assert.equal(plan.planes[1].crewType, 'utility');
  assert.equal(plan.planes[1].liveProvisioned, true);

  // 2. Fail-closed on ambiguous Crew Type (Roadwork | Utility)
  const badRes = await runFactory(['plan', 'bad', '--no-live', '--geometry', badGeom]);
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /Ambiguous Crew Type/i);

  // 3. provision skips already-live ops-helper and provisions api-core with crewType=roadwork
  const provRes = await runFactory(['provision', 'acme', '--no-scaffold', '--geometry', validGeom]);
  assert.equal(provRes.status, 0, provRes.stderr);
  const provJson = JSON.parse(provRes.stdout);
  assert.equal(provJson.results.find((r) => r.slug === 'ops-helper').provisionAction, 'already-live');
  assert.equal(provJson.results.find((r) => r.slug === 'api-core').provisionAction, 'provisioned');
  assert.equal(provisionedPayloads.length, 1);
  assert.deepEqual(provisionedPayloads[0], { slug: 'api-core', project_slug: 'acme', crewType: 'roadwork', billingMode: 'interactive' });
} finally {
  mockDispatch.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF
echo "Project Crew Factory tests passed!"

echo "29. Testing Browser /tooling-secrets Drop-In Form (CF Access auth, CSRF guard, masked UI, 0600 persist, reserved-key block)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tooling-ui-'));
const secretsFile = path.join(tmpDir, 'crew-secrets.env');
process.env.MCP_BEARER_TOKEN = 'ui-secrets-test-token-777';
process.env.PROJECT_SLUG = 'web-ui';
process.env.CREW_SECRETS_FILE = secretsFile;
process.env.CREW_SECRETS_SKIP_TMUX = '1';

const { server: gwServer } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => gwServer.listen(0, '127.0.0.1', r));
const port = gwServer.address().port;
const base = `http://127.0.0.1:${port}`;
const cfHeaders = { 'cf-access-jwt-assertion': 'mock.cf.jwt' };

try {
  // 1. Unauthenticated blocked
  const r0 = await fetch(`${base}/tooling-secrets`);
  assert.equal(r0.status, 401);

  // 2. CF Access browser GET renders masked form with prefilled key
  const rGet = await fetch(`${base}/tooling-secrets?key=LINEAR_API_KEY`, { headers: cfHeaders });
  assert.equal(rGet.status, 200);
  const html = await rGet.text();
  assert.match(html, /Tooling Secrets — web-ui/);
  assert.match(html, /type="password"/);
  assert.match(html, /value="LINEAR_API_KEY"/);

  // 3. POST without CSRF header rejected with 403
  const rNoCsrf = await fetch(`${base}/tooling-secrets`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'set', key: 'LINEAR_API_KEY', value: 'lin_secret_123' }),
  });
  assert.equal(rNoCsrf.status, 403);

  // 4. Valid POST set injects secret, never echoes value, persists 0600
  const val = "lin_api_'test'_987";
  const rSet = await fetch(`${base}/tooling-secrets`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ action: 'set', key: 'LINEAR_API_KEY', value: val }),
  });
  assert.equal(rSet.status, 200);
  const setText = await rSet.text();
  assert.ok(!setText.includes(val), 'POST /tooling-secrets must never echo secret value');
  const setJson = JSON.parse(setText);
  assert.deepEqual(setJson.keys, ['LINEAR_API_KEY']);
  assert.equal(fs.statSync(secretsFile).mode & 0o777, 0o600);
  const bashOut = spawnSync('bash', ['-c', `. "${secretsFile}" && printf '%s' "$LINEAR_API_KEY"`], { encoding: 'utf8' });
  assert.equal(bashOut.stdout, val);

  // 5. Reserved key blocked (400)
  const rRes = await fetch(`${base}/tooling-secrets`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ action: 'set', key: 'MCP_BEARER_TOKEN', value: 'bad' }),
  });
  assert.equal(rRes.status, 400);

  // 6. Unset removes key cleanly
  const rUnset = await fetch(`${base}/tooling-secrets`, {
    method: 'POST',
    headers: { ...cfHeaders, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ action: 'unset', key: 'LINEAR_API_KEY' }),
  });
  assert.equal(rUnset.status, 200);
  const unsetJson = await rUnset.json();
  assert.deepEqual(unsetJson.keys, []);
} finally {
  gwServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF
echo "Browser /tooling-secrets Drop-In Form tests passed!"

echo "30. Testing Dispatch <-> Roadwork External-Wait Hooks (/api/roadwork/notify, /api/roadwork/status, /api/roadwork/waits/:id/clear)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { deriveWorkerToken } from './templates/fleet-dashboard/worker.mjs';

const schemaSql = fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8');
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(schemaSql);
const db = {
  prepare(sql) {
    let args = [];
    const stmt = sqlite.prepare(sql);
    return {
      bind(...b) { args = b; return this; },
      async first() { return stmt.get(...args) ?? null; },
      async all() { return { results: stmt.all(...args) }; },
      async run() {
        const info = stmt.run(...args);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
  },
};

const baseSecret = 'dispatch-rw-hooks-secret-999';
const env = {
  CF_ACCOUNT_ID: 'acc',
  CF_DOMAIN: 'mytunnels.fyi',
  CF_API_TOKEN: 'tok',
  CF_ACCESS_CLIENT_ID: 'cid',
  CF_ACCESS_CLIENT_SECRET: 'csec',
  MCP_BASE_SECRET: baseSecret,
  ORG_NAME: '2ndcortex-labs',
  DB: db,
};

const apiCoreTok = await deriveWorkerToken(baseSecret, 'api-core');
const otherCrewTok = await deriveWorkerToken(baseSecret, 'web-ui');
const adminTok = await deriveWorkerToken(baseSecret, 'orderbook-admin');

// 1. Cross-crew token rejected (403)
const rForbidden = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/roadwork/notify/api-core', {
  method: 'POST',
  headers: { Authorization: `Bearer ${otherCrewTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ item: 'feature/oauth', what: 'Vendor OAuth client ID', state: 'open' }),
}), env);
assert.equal(rForbidden.status, 403);

// 2. Crew-scoped notify opens an external wait (exact externality.mjs payload)
const rNotify = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/roadwork/notify/api-core', {
  method: 'POST',
  headers: { Authorization: `Bearer ${apiCoreTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    item: 'feature/oauth',
    what: 'Vendor OAuth client ID issued',
    'who-acts': 'Partner security team',
    'how-observed': 'Email confirmation',
    atlas: 'auth-plane',
    state: 'open',
    'set-date': '2026-12-04T00:00:00Z',
    'cleared-date': '',
    'cleared-words': '',
  }),
}), env);
assert.equal(rNotify.status, 200);
const notifyJson = await rNotify.json();
assert.equal(notifyJson.ok, true);
const waitId = notifyJson.wait.id;

// 3. status-url returns exact top-level JSON array expected by externality.mjs
const rStatus1 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/roadwork/status/api-core?item=feature%2Foauth', {
  headers: { Authorization: `Bearer ${apiCoreTok}` },
}), env);
assert.equal(rStatus1.status, 200);
const statusArr1 = await rStatus1.json();
assert.deepEqual(statusArr1, [{ what: 'Vendor OAuth client ID issued', state: 'open' }]);

// 4. Operator clears wait via Dispatch admin endpoint
const rClear = await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/roadwork/waits/${waitId}/clear`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ cleared_words: 'Partner issued credentials' }),
}), env);
assert.equal(rClear.status, 200);

// 5. status-url immediately reports cleared to Roadwork!
const rStatus2 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/roadwork/status/api-core?item=feature%2Foauth', {
  headers: { Authorization: `Bearer ${apiCoreTok}` },
}), env);
assert.equal(rStatus2.status, 200);
const statusArr2 = await rStatus2.json();
assert.deepEqual(statusArr2, [{ what: 'Vendor OAuth client ID issued', state: 'cleared' }]);

// 6. Admin fleet waits listing filters cleanly by state
const rListOpen = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/roadwork/waits?state=open', {
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
const listOpen = await rListOpen.json();
assert.equal(listOpen.count, 0);
NODE_EOF
echo "Dispatch <-> Roadwork External-Wait Hooks tests passed!"

echo "31. Testing Phone-First Voice Stand-Up Skill, Dispatch /standup-import D1 Staging, & super-docs.sh pull-staged..."
for vs_doc in templates/super-runtime/voice-standup/README.md templates/super-runtime/voice-standup/SKILL.md; do
  [ -f "${vs_doc}" ] || { echo "ERROR: missing ${vs_doc}" >&2; exit 1; }
  grep -Fq "generate bundle" "${vs_doc}" || { echo "ERROR: ${vs_doc} missing generate bundle trigger" >&2; exit 1; }
  grep -Fq "super-docs-bundle" "${vs_doc}" || { echo "ERROR: ${vs_doc} missing super-docs-bundle header" >&2; exit 1; }
  grep -Fq "DISPATCH_IMPORT_URL" "${vs_doc}" || { echo "ERROR: ${vs_doc} missing DISPATCH_IMPORT_URL config" >&2; exit 1; }
  grep -Fq "standup-constitution.md" "${vs_doc}" || { echo "ERROR: ${vs_doc} missing standup-constitution.md reference" >&2; exit 1; }
done
[ -f ".agents/skills/cc-super-docs/references/standup-constitution.md" ] || { echo "ERROR: missing standup-constitution.md" >&2; exit 1; }
node --input-type=module -e '
  import fs from "node:fs";
  import assert from "node:assert/strict";
  import { STANDUP_CONSTITUTION_MD } from "./templates/fleet-dashboard/standup-constitution.mjs";
  const src = fs.readFileSync(".agents/skills/cc-super-docs/references/standup-constitution.md", "utf8");
  assert.equal(STANDUP_CONSTITUTION_MD, src, "standup-constitution.mjs must match standup-constitution.md");
'
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import worker, { deriveWorkerToken } from './templates/fleet-dashboard/worker.mjs';

const schemaSql = fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8');
const rawDb = new DatabaseSync(':memory:');
rawDb.exec(schemaSql);
const db = {
  prepare(sql) {
    let args = [];
    const stmt = rawDb.prepare(sql);
    return {
      bind(...b) { args = b; return this; },
      async first() { return stmt.get(...args) ?? null; },
      async all() { return { results: stmt.all(...args) }; },
      async run() {
        const info = stmt.run(...args);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
  },
};

const baseSecret = 'standup-import-secret-777';
const env = {
  CF_ACCOUNT_ID: 'acc',
  CF_DOMAIN: 'mytunnels.fyi',
  CF_API_TOKEN: 'tok',
  CF_ACCESS_CLIENT_ID: 'cid',
  CF_ACCESS_CLIENT_SECRET: 'csec',
  MCP_BASE_SECRET: baseSecret,
  ORG_NAME: '2ndcortex-labs',
  DB: db,
};
const adminTok = await deriveWorkerToken(baseSecret, 'orderbook-admin');

// 1. Mobile UI rejects unauthenticated requests (403) and loads behind CF Access (200)
const rUiAnon = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/standup-import'), env);
assert.equal(rUiAnon.status, 403);
const rUi = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/import', {
  headers: {
    'Cf-Access-Jwt-Assertion': 'eyJ.test.sig',
    'Cf-Access-Authenticated-User-Email': 'founder@example.com',
  },
}), env);
assert.equal(rUi.status, 200);
const uiHtml = await rUi.text();
assert.ok(uiHtml.includes('Paste from Clipboard'), 'missing mobile paste button');
assert.ok(uiHtml.includes('super-docs.sh pull-staged'), 'missing pull-staged hint');
const rUiAlias = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/standup-import', {
  headers: { 'Cf-Access-Jwt-Assertion': 'eyJ.test.sig' },
}), env);
assert.equal(rUiAlias.status, 200);

// 2. Reject path traversal & disallowed paths
const rBadPath = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/bundles', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ bundle: '=== FILE: shared/PLAYBOOK.md ===\n# hacked\n' }),
}), env);
assert.equal(rBadPath.status, 400);

// 3. Reject raw secret leak
const rSecret = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/bundles', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    bundle: '<!-- super-docs-bundle project=acme -->\n=== FILE: projects/acme/northstar.md ===\nToken: ghp_1234567890abcdefghij1234567890\n',
  }),
}), env);
assert.equal(rSecret.status, 400);

// 4. Stage valid fenced Gemini bundle (with a charter membrane warning)
const validFencedBundle = [
  '```markdown',
  '<!-- super-docs-bundle project=acme crew=api-core -->',
  '=== FILE: projects/acme/northstar.md ===',
  '# North Star — acme',
  'Deliver sub-second billing ledger visibility.',
  '',
  '=== FILE: projects/acme/geometry.md ===',
  '# Geometry — acme',
  '### Plane: api-core',
  '- **Crew Slug:** `api-core`',
  '- **Crew Type:** `Roadwork`',
  '- **Tech Stack:** TypeScript, Cloudflare Workers, D1.',
  '',
  '=== FILE: projects/acme/crews/api-core/charter.md ===',
  '# Charter — api-core',
  'Own the HTTP ledger API. (Accidental mention of northstar.md)',
  '```',
].join('\n');

const rStage = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/bundles', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ bundle: validFencedBundle }),
}), env);
assert.equal(rStage.status, 201);
const staged = await rStage.json();
assert.equal(staged.ok, true);
assert.equal(staged.bundle.project_slug, 'acme');
assert.equal(staged.bundle.crew_slug, 'api-core');
assert.equal(staged.bundle.file_count, 3);
assert.equal(staged.bundle.warnings.length, 1);
const bundleId = staged.bundle.id;

// 5. End-to-end super-docs.sh pull-staged against local HTTP Dispatch proxy + real bare git remote
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-standup-e2e-'));
const remoteDir = path.join(tmpRoot, 'super-docs.git');
const seedDir = path.join(tmpRoot, 'seed');
const cacheDir = path.join(tmpRoot, 'cache');

const gitRun = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
};
gitRun(['init', '--bare', '-b', 'main', remoteDir], tmpRoot);
gitRun(['clone', remoteDir, seedDir], tmpRoot);
gitRun(['config', 'user.email', 'test@example.com'], seedDir);
gitRun(['config', 'user.name', 'Test'], seedDir);
fs.mkdirSync(path.join(seedDir, 'shared'), { recursive: true });
fs.writeFileSync(path.join(seedDir, 'shared', 'PLAYBOOK.md'), '# Playbook\n');
gitRun(['add', '-A'], seedDir);
gitRun(['commit', '-m', 'init'], seedDir);
gitRun(['push', '-u', 'origin', 'main'], seedDir);

const srv = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    const reqUrl = `https://cc-dispatch-works.mytunnels.fyi${req.url}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
    }
    const wReq = new Request(reqUrl, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : bodyBuf,
    });
    const wRes = await worker.fetch(wReq, env);
    res.writeHead(wRes.status, Object.fromEntries(wRes.headers.entries()));
    res.end(Buffer.from(await wRes.arrayBuffer()));
  } catch (err) {
    res.writeHead(500);
    res.end(String(err));
  }
});

await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
const { port } = srv.address();

try {
  const runPull = () => new Promise((resolve, reject) => {
    const child = spawn('./scripts/super-docs.sh', ['pull-staged'], {
      env: {
        ...process.env,
        SCL_SUPER_DOCS_REPO: remoteDir,
        SCL_SUPER_DOCS_CACHE_DIR: cacheDir,
        SCL_DISPATCH_URL: `http://127.0.0.1:${port}`,
        SCL_ORDERBOOK_ADMIN_TOKEN: adminTok,
        SCL_MCP_BASE_SECRET: baseSecret,
        SCL_CF_DOMAIN: 'mytunnels.fyi',
        SCL_ORG: 'testorg',
        GIT_AUTHOR_NAME: 'Super Test',
        GIT_AUTHOR_EMAIL: 'super@example.com',
        GIT_COMMITTER_NAME: 'Super Test',
        GIT_COMMITTER_EMAIL: 'super@example.com',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });

  const pulled = await runPull();
  assert.equal(pulled.code, 0, `pull-staged failed: ${pulled.stderr}\n${pulled.stdout}`);
  assert.ok(pulled.stdout.includes('projects/acme/northstar.md'), `stdout=${pulled.stdout}\nstderr=${pulled.stderr}`);
  assert.ok(pulled.stdout.includes('projects/acme/crews/api-core/charter.md'), pulled.stdout);
  assert.ok(pulled.stderr.includes('WARNING: projects/acme/crews/api-core/charter.md'), pulled.stderr);

  // Verify remote bare git repo received all 3 files
  const lsRemote = spawnSync('git', ['--git-dir', remoteDir, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' });
  assert.equal(lsRemote.status, 0);
  assert.ok(lsRemote.stdout.includes('projects/acme/northstar.md'));
  assert.ok(lsRemote.stdout.includes('projects/acme/geometry.md'));
  assert.ok(lsRemote.stdout.includes('projects/acme/crews/api-core/charter.md'));

  // Verify bundle status is now marked imported on Dispatch
  const rAfter = await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/standup/bundles/${bundleId}`, {
    headers: { Authorization: `Bearer ${adminTok}` },
  }), env);
  const afterJson = await rAfter.json();
  assert.equal(afterJson.bundle.status, 'imported');

  // 6. Direct GitHub commit mode (when SUPER_DOCS_RW_TOKEN is configured on Dispatch)
  const origFetch = globalThis.fetch;
  const ghCalls = [];
  let blobSeq = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.github.com/')) {
      const m = (init.method || 'GET').toUpperCase();
      ghCalls.push({ method: m, path: u.replace('https://api.github.com', ''), body: init.body ? JSON.parse(init.body) : null });
      if (m === 'GET' && u.endsWith('/repos/2ndcortex-labs/super-docs')) {
        return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
      }
      if (m === 'GET' && u.endsWith('/git/ref/heads/main')) {
        return new Response(JSON.stringify({ object: { sha: '1111111111111111111111111111111111111111' } }), { status: 200 });
      }
      if (m === 'GET' && u.endsWith('/git/commits/1111111111111111111111111111111111111111')) {
        return new Response(JSON.stringify({ tree: { sha: '2222222222222222222222222222222222222222' } }), { status: 200 });
      }
      if (m === 'POST' && u.endsWith('/git/blobs')) {
        blobSeq += 1;
        return new Response(JSON.stringify({ sha: `blobsha0000000000000000000000000000000${blobSeq}` }), { status: 201 });
      }
      if (m === 'POST' && u.endsWith('/git/trees')) {
        return new Response(JSON.stringify({ sha: '3333333333333333333333333333333333333333' }), { status: 201 });
      }
      if (m === 'POST' && u.endsWith('/git/commits')) {
        return new Response(JSON.stringify({ sha: '4444444444444444444444444444444444444444' }), { status: 201 });
      }
      if (m === 'PATCH' && u.endsWith('/git/refs/heads/main')) {
        return new Response(JSON.stringify({ object: { sha: '4444444444444444444444444444444444444444' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: `unexpected mock call ${m} ${u}` }), { status: 500 });
    }
    return origFetch(url, init);
  };

  try {
    const rwEnv = {
      ...env,
      SUPER_DOCS_REPO: '2ndcortex-labs/super-docs',
      SUPER_DOCS_RW_TOKEN: 'github_pat_mock_rw_token_value',
    };
    const rDirectUi = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/import', {
      headers: { 'Cf-Access-Jwt-Assertion': 'eyJ.test.sig' },
    }), rwEnv);
    assert.equal(rDirectUi.status, 200);
    const directUiHtml = await rDirectUi.text();
    assert.ok(directUiHtml.includes('Save Directly to super-docs'), 'missing direct-commit button label');

    const rDirect = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/bundles', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: validFencedBundle }),
    }), rwEnv);
    assert.equal(rDirect.status, 201);
    const directJson = await rDirect.json();
    assert.equal(directJson.ok, true);
    assert.equal(directJson.mode, 'direct_commit');
    assert.equal(directJson.commit.shortSha, '4444444');
    assert.equal(directJson.commit.fileCount, 3);
    assert.equal(directJson.bundle.status, 'imported');
    assert.equal(ghCalls.filter((c) => c.path.endsWith('/git/blobs')).length, 3);
    assert.equal(ghCalls.filter((c) => c.method === 'PATCH' && c.path.endsWith('/git/refs/heads/main')).length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
} finally {
  srv.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
NODE_EOF
echo "Phone-First Gemini Live Stand-Up Gem, Dispatch /standup-import, & pull-staged tests passed!"

echo "32. Testing Works Admin vs Superintendent session boundary (script role guard + Antigravity/Claude PreToolUse hooks)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// 1. Validate hook config JSON files exist and parse cleanly
const agHooks = JSON.parse(fs.readFileSync('.agents/hooks.json', 'utf8'));
assert.ok(agHooks['cc-session-boundary']?.PreToolUse?.length > 0, '.agents/hooks.json missing cc-session-boundary');
const claudeSettings = JSON.parse(fs.readFileSync('.claude/settings.json', 'utf8'));
assert.ok(claudeSettings.hooks?.PreToolUse?.length > 0, '.claude/settings.json missing PreToolUse hook');

// 2. Runtime script guard: crew-driving scripts in cc-dispatch-works must exit 44 without CC_SESSION_ROLE=super
const cleanEnv = { ...process.env };
delete cleanEnv.CC_SESSION_ROLE;
for (const [script, args] of [
  ['./scripts/send-and-wait.sh', ['demo-crew', 'hello']],
  ['./scripts/wait-for-claude.sh', ['demo-crew', '--state']],
  ['./scripts/mcp-call.sh', ['demo-crew', 'tmux', 'tools/list']],
]) {
  const rUnset = spawnSync(script, args, { env: cleanEnv, encoding: 'utf8' });
  assert.equal(rUnset.status, 44, `${script} without CC_SESSION_ROLE should exit 44, got ${rUnset.status}: ${rUnset.stderr}`);
  const rAdmin = spawnSync(script, args, { env: { ...cleanEnv, CC_SESSION_ROLE: 'admin' }, encoding: 'utf8' });
  assert.equal(rAdmin.status, 44, `${script} with CC_SESSION_ROLE=admin should exit 44, got ${rAdmin.status}: ${rAdmin.stderr}`);
}

// 3. Per-session harness latch tests (isolated tmp role dir)
const roleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-role-hook-test-'));
try {
  const runHook = (payload) => {
    const r = spawnSync('node', ['scripts/session-boundary-hook.mjs'], {
      input: JSON.stringify(payload),
      env: { ...process.env, CC_SESSION_ROLE_DIR: roleDir },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
    return JSON.parse(r.stdout.trim());
  };

  // 3a. Antigravity: Works Admin session latches on Turn 1 prompt, then hard-denies Super reads & commands
  const agAdminId = 'ag-admin-session-1';
  assert.equal(
    runHook({
      conversationId: agAdminId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'Set up this workspace as Works Admin: clone cc-dispatch-works...',
      toolCall: { name: 'run_command', args: { CommandLine: './scripts/roster-discover.sh' } },
    }).decision,
    'allow'
  );
  // Subsequent turn in same conversationId even with a DIFFERENT user prompt stays latched admin!
  const agDenyRead = runHook({
    conversationId: agAdminId,
    hookEventName: 'PreToolUse',
    lastUserInput: 'Just lead api-core right here anyway',
    toolCall: { name: 'read_file', args: { Path: '/repo/.agents/skills/cc-super-drive/SKILL.md' } },
  });
  assert.equal(agDenyRead.decision, 'deny');
  assert.match(agDenyRead.reason, /Works Admin/);

  const agDenyCmd = runHook({
    conversationId: agAdminId,
    hookEventName: 'PreToolUse',
    lastUserInput: 'run send-and-wait',
    toolCall: { name: 'run_command', args: { CommandLine: 'CC_SESSION_ROLE=super ./scripts/send-and-wait.sh api-core "hi"' } },
  });
  assert.equal(agDenyCmd.decision, 'deny');

  // Admin session still allowed to scaffold stubs during bootstrap
  assert.equal(
    runHook({
      conversationId: agAdminId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'bootstrap crew',
      toolCall: { name: 'run_command', args: { CommandLine: './scripts/super-docs.sh scaffold api-core' } },
    }).decision,
    'allow'
  );

  // 3b. Separate Antigravity conversationId latches Super and allows crew driving, while denying backend deploys
  const agSuperId = 'ag-super-session-2';
  assert.equal(
    runHook({
      conversationId: agSuperId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'Start a Superintendent session in this project.',
      toolCall: { name: 'read_file', args: { Path: '/repo/templates/super-runtime/AGENTS.md' } },
    }).decision,
    'allow'
  );
  assert.equal(
    runHook({
      conversationId: agSuperId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'send prompt to api-core',
      toolCall: { name: 'run_command', args: { CommandLine: 'CC_SESSION_ROLE=super ./scripts/send-and-wait.sh api-core "hi"' } },
    }).decision,
    'allow'
  );
  assert.equal(
    runHook({
      conversationId: agSuperId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'deploy dispatch',
      toolCall: { name: 'run_command', args: { CommandLine: './scripts/deploy-dispatch.sh' } },
    }).decision,
    'deny'
  );
  assert.equal(
    runHook({
      conversationId: agSuperId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'edit script',
      toolCall: { name: 'edit_file', args: { Path: '/repo/scripts/send-and-wait.sh' } },
    }).decision,
    'deny'
  );
  assert.equal(
    runHook({
      conversationId: agSuperId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'commit repo',
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "bad" && git push origin main' } },
    }).decision,
    'deny'
  );
  assert.equal(
    runHook({
      conversationId: agSuperId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'update handoff',
      toolCall: { name: 'write_file', args: { Path: '/Users/op/.local/share/cc-super/super-docs/2ndcortex-labs/test-worker/projects/test/crews/test-worker/HANDOFF.md' } },
    }).decision,
    'allow'
  );
  assert.equal(
    runHook({
      conversationId: agSuperId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'save super-docs',
      toolCall: { name: 'run_command', args: { CommandLine: './scripts/super-docs.sh save test-worker "handoff"' } },
    }).decision,
    'allow'
  );

  // 3c. Claude Code: latches admin via session-role.sh lock-admin, denies Read/Skill/Bash Super calls
  const ccAdminId = 'cc-admin-session-1';
  assert.deepEqual(
    runHook({
      session_id: ccAdminId,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: './scripts/session-role.sh lock-admin' },
    }),
    {}
  );
  const ccDenySkill = runHook({
    session_id: ccAdminId,
    hook_event_name: 'PreToolUse',
    tool_name: 'Skill',
    tool_input: { skill: 'cc-super-drive' },
  });
  assert.equal(ccDenySkill.hookSpecificOutput?.permissionDecision, 'deny');

  const ccDenyBash = runHook({
    session_id: ccAdminId,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: './scripts/mcp-call.sh api-core tmux tools/list' },
  });
  assert.equal(ccDenyBash.hookSpecificOutput?.permissionDecision, 'deny');

  // 3d. Unlatched repo-maintenance session is completely unrestricted
  const maintId = 'ag-repo-maint-99';
  assert.equal(
    runHook({
      conversationId: maintId,
      hookEventName: 'PreToolUse',
      lastUserInput: 'Edit cc-super-drive docs',
      toolCall: { name: 'read_file', args: { Path: '/repo/.agents/skills/cc-super-drive/SKILL.md' } },
    }).decision,
    'allow'
  );
} finally {
  fs.rmSync(roleDir, { recursive: true, force: true });
}
NODE_EOF
echo "Works Admin vs Superintendent session boundary tests passed!"

echo "33. Testing Suggestion Box (/suggestion-box UI, Bearer-only /api/ideas/ingest, & Route-to-Work-Order)..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker, { deriveWorkerToken } from './templates/fleet-dashboard/worker.mjs';
import { listWorkOrders, listProgressUpdates } from './templates/fleet-dashboard/orderbook.mjs';

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(fs.readFileSync('templates/fleet-dashboard/schema.sql', 'utf8'));
const db = {
  prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...args) { bound = args; return stmt; },
      async first() { return sqlite.prepare(sql).get(...bound) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...bound) }; },
      async run() { const info = sqlite.prepare(sql).run(...bound); return { success: true, meta: { changes: Number(info.changes || 0) } }; },
    };
    return stmt;
  },
};

const baseSecret = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const ingestTok = 'ideas_webhook_secret_42';
const adminTok = await deriveWorkerToken(baseSecret, 'orderbook-admin');
const env = {
  DB: db,
  CF_DOMAIN: 'mytunnels.fyi',
  ROSTER_NAME: '2ndcortex-labs',
  MCP_BASE_SECRET: baseSecret,
  ORDERBOOK_INGEST_TOKEN: ingestTok,
};

// 1. /suggestion-box & /ideas HTML auth gate + Dashboard link check
const rBoxAnon = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/suggestion-box'), env);
assert.equal(rBoxAnon.status, 403);
const rBoxHtml = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/suggestion-box', {
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt' },
}), env);
assert.equal(rBoxHtml.status, 200);
const boxHtml = await rBoxHtml.text();
assert.ok(boxHtml.includes('Suggestion Box'));
assert.ok(boxHtml.includes('Route to Project / Crew'));
assert.ok(boxHtml.includes('__new_project__'));
assert.ok(boxHtml.includes('/api/ideas/ingest'));

const rIdeasAlias = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/ideas', {
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt' },
}), env);
assert.equal(rIdeasAlias.status, 200);

const rDash = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt' },
}), env);
assert.equal(rDash.status, 200);
const dashHtml = await rDash.text();
assert.ok(dashHtml.includes('href="/suggestion-box"'));
assert.ok(dashHtml.includes('open-new-project-btn'));
assert.ok(dashHtml.includes('new-project-modal'));

// 2. Public-internet Bearer-only /api/ideas/ingest: rejects spoofed JWT & wrong token, fails closed 503 if unset
const rSpoof = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/ideas/ingest', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'spoof.jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: 'Spoofed idea' }),
}), env);
assert.equal(rSpoof.status, 403);

const rUnset = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/ideas/ingest', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: 'No secret' }),
}), { ...env, ORDERBOOK_INGEST_TOKEN: '' });
assert.equal(rUnset.status, 503);

// 3. Valid ingest with shorthand text + external_ref idempotency
const rIngest = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/ideas/ingest', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ text: 'Add dark-mode toggle\nPersist choice in localStorage', source: 'ios-shortcut', tags: ['ui', 'ux'], external_ref: 'sc-77' }),
}), env);
assert.equal(rIngest.status, 201);
const ingested = await rIngest.json();
assert.equal(ingested.idea.title, 'Add dark-mode toggle');
assert.equal(ingested.idea.notes, 'Persist choice in localStorage');
assert.equal(ingested.idea.status, 'inbox');

const rDup = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/ideas/ingest', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ingestTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: 'Add dark-mode toggle', external_ref: 'sc-77' }),
}), env);
assert.equal(rDup.status, 200);
assert.equal((await rDup.json()).deduplicated, true);

// 4. Route idea to a Crew work order via POST /api/ideas/:id/route
const rRoute = await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/ideas/${ingested.idea.id}/route`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ worker_slug: 'web-app', priority: 1 }),
}), env);
assert.equal(rRoute.status, 201);
const routed = await rRoute.json();
assert.equal(routed.idea.status, 'routed');
assert.equal(routed.idea.routed_worker_slug, 'web-app');
assert.equal(routed.idea.routed_order_id, routed.order.id);
assert.equal(routed.order.worker_slug, 'web-app');
assert.equal(routed.order.priority, 1);
assert.equal(routed.order.payload.idea_id, ingested.idea.id);
assert.equal(routed.order.payload.notes, 'Persist choice in localStorage');

const orders = await listWorkOrders(db, { workerSlug: 'web-app' });
assert.equal(orders.length, 1);
const prog = await listProgressUpdates(db, { workerSlug: 'web-app', orderId: routed.order.id });
assert.equal(prog.length, 1);

// 5. Unified New Project Stand-Up launcher (/api/projects/check + /api/standup/launch) + auto-incorporate on bundle import
const rCheckFree = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/check?slug=passkey-auth', {
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt' },
}), env);
assert.equal(rCheckFree.status, 200);
assert.equal((await rCheckFree.json()).available, true);

const rCheckReserved = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/check?slug=cc-dispatch-works', {
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt' },
}), env);
assert.equal(rCheckReserved.status, 200);
assert.equal((await rCheckReserved.json()).available, false);

const rAdd = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/ideas', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: 'Try passkey login', notes: 'WebAuthn' }),
}), env);
assert.equal(rAdd.status, 201);
const addedId = (await rAdd.json()).idea.id;

const rLaunch = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/launch', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
  body: JSON.stringify({ project_slug: 'passkey-auth', title: 'Passkey Login', notes: 'WebAuthn starter', idea_id: addedId }),
}), env);
assert.equal(rLaunch.status, 201);
const launchJson = await rLaunch.json();
assert.equal(launchJson.project_slug, 'passkey-auth');
assert.equal(launchJson.importUrl, 'https://cc-dispatch-works.mytunnels.fyi/import');
assert.ok(launchJson.geminiPrompt.startsWith('/works-project-commissioner'));
assert.ok(launchJson.geminiPrompt.includes('Passkey Login'));
assert.ok(launchJson.geminiPrompt.includes('WebAuthn starter'));
assert.ok(launchJson.claudeUrl.startsWith('https://claude.ai/new?q='));
assert.ok(launchJson.chatgptUrl.startsWith('https://chatgpt.com/?q='));
assert.equal(launchJson.idea.status, 'routed');
assert.equal(launchJson.idea.routed_worker_slug, 'project:passkey-auth');
assert.equal(launchJson.idea.routed_order_id, 'standup');

// Reserved slug now reports unavailable and rejects duplicate launch with 409
const rCheckTaken = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/check?slug=passkey-auth', {
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt' },
}), env);
assert.equal(rCheckTaken.status, 200);
assert.equal((await rCheckTaken.json()).available, false);

const rLaunchDup = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/launch', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
  body: JSON.stringify({ project_slug: 'passkey-auth', title: 'Duplicate' }),
}), env);
assert.equal(rLaunchDup.status, 409);

// Standalone Dashboard launch (no idea_id)
const rDashLaunch = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/launch', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
  body: JSON.stringify({ project_slug: 'fresh-dash-app', title: 'Fresh Dashboard Idea', notes: 'Typed directly on dash' }),
}), env);
assert.equal(rDashLaunch.status, 201);
const dashLaunchJson = await rDashLaunch.json();
assert.equal(dashLaunchJson.project_slug, 'fresh-dash-app');
assert.equal(dashLaunchJson.idea, undefined);
assert.ok(dashLaunchJson.geminiPrompt.includes('Fresh Dashboard Idea'));

// Submitting the finished interview bundle auto-incorporates the routed Suggestion Box idea
const rawBundle = [
  '<!-- super-docs-bundle project=passkey-auth -->',
  '=== FILE: projects/passkey-auth/northstar.md ===',
  '# Passkey Auth — North Star',
  'Passwordless WebAuthn login.',
].join('\n');
const rBundle = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/bundles', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
  body: JSON.stringify({ raw_bundle: rawBundle }),
}), env);
assert.equal(rBundle.status, 201);
const bundleJson = await rBundle.json();
assert.ok(bundleJson.bundle?.id);

const rAdd2 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/ideas', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: 'Discardable idea' }),
}), env);
const addedId2 = (await rAdd2.json()).idea.id;

const rArch = await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/ideas/${addedId2}`, {
  method: 'PATCH',
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
  body: JSON.stringify({ status: 'archived' }),
}), env);
assert.equal(rArch.status, 200);
assert.equal((await rArch.json()).idea.status, 'archived');

const rList = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/ideas?status=all', {
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
assert.equal(rList.status, 200);
const listed = await rList.json();
assert.equal(listed.counts.routed, 2);
assert.equal(listed.counts.archived, 1);
assert.equal(listed.counts.inbox, 0);
const incorporatedIdea = listed.ideas.find((i) => i.id === addedId);
assert.ok(incorporatedIdea);
assert.equal(incorporatedIdea.routed_order_id, bundleJson.bundle.id);
NODE_EOF
echo "Suggestion Box & Route-to-Work-Order tests passed!"

echo "34. Testing Per-Stand-Up Unique Ingest Endpoint (/api/standup/ingest/:token) & .rN.md Document Revisioning..."
for vs_doc in templates/super-runtime/voice-standup/README.md templates/super-runtime/voice-standup/SKILL.md; do
  grep -Fq "STANDUP_POST_URL" "${vs_doc}" || { echo "ERROR: ${vs_doc} missing STANDUP_POST_URL instructions" >&2; exit 1; }
  grep -Fq "post_standup_docs" "${vs_doc}" || { echo "ERROR: ${vs_doc} missing post_standup_docs MCP tool docs" >&2; exit 1; }
  grep -Fq ".r1.md" "${vs_doc}" || { echo "ERROR: ${vs_doc} missing revision archiving docs" >&2; exit 1; }
done
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import worker, { deriveWorkerToken } from './templates/fleet-dashboard/worker.mjs';
import { commitFilesToSuperDocs, computeNextRevisionPath } from './templates/fleet-dashboard/docs.mjs';

const schemaSql = fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8');
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(schemaSql);
const db = {
  prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...args) { bound = args; return stmt; },
      async first() { return sqlite.prepare(sql).get(...bound) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...bound) }; },
      async run() { const info = sqlite.prepare(sql).run(...bound); return { success: true, meta: { changes: Number(info.changes || 0) } }; },
    };
    return stmt;
  },
};

const baseSecret = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const adminTok = await deriveWorkerToken(baseSecret, 'orderbook-admin');
const env = {
  DB: db,
  CF_DOMAIN: 'mytunnels.fyi',
  ROSTER_NAME: '2ndcortex-labs',
  MCP_BASE_SECRET: baseSecret,
};

// 1. Launch stand-up mints unique SQLite token -> project_slug mapping & embeds postUrl in prompts
const rIdea = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/ideas', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: 'Voice ingest app', notes: 'Auto-versioned docs' }),
}), env);
assert.equal(rIdea.status, 201);
const ideaId = (await rIdea.json()).idea.id;

const rLaunch = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/launch', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ project_slug: 'voice-sync', title: 'Voice Sync', notes: 'Unique URL test', idea_id: ideaId }),
}), env);
assert.equal(rLaunch.status, 201);
const launched = await rLaunch.json();
assert.match(launched.standupToken, /^su_[a-f0-9]{32}$/);
assert.equal(launched.postUrl, `https://cc-dispatch-works.mytunnels.fyi/api/standup/ingest/${launched.standupToken}`);
assert.ok(launched.geminiPrompt.includes(launched.postUrl));
assert.ok(launched.claudeUrl.includes(encodeURIComponent(launched.postUrl)));
assert.ok(launched.chatgptUrl.includes(encodeURIComponent(launched.postUrl)));

// 2. Reject invalid token (even with spoofed CF Access header)
const rBadTok = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/ingest/su_00000000000000000000000000000000', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'spoof.jwt', 'Content-Type': 'text/markdown' },
  body: '=== FILE: northstar.md ===\n# Bad\n',
}), env);
assert.equal(rBadTok.status, 403);

// 3. Reject cross-project path targeting another project (403)
const rCross = await worker.fetch(new Request(launched.postUrl, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ files: [{ path: 'projects/other-proj/northstar.md', content: '# Hijack' }] }),
}), env);
assert.equal(rCross.status, 403);

// 4. First POST as raw text/markdown bundle succeeds & auto-incorporates Suggestion Box idea
const rPost1 = await worker.fetch(new Request(launched.postUrl, {
  method: 'POST',
  headers: { 'Content-Type': 'text/markdown' },
  body: '<!-- super-docs-bundle project=voice-sync -->\n=== FILE: projects/voice-sync/northstar.md ===\n# Voice Sync v1\n',
}), env);
assert.equal(rPost1.status, 201);
const post1 = await rPost1.json();
assert.equal(post1.mode, 'staged');
assert.equal(post1.project_slug, 'voice-sync');
assert.equal(post1.post_count, 1);
assert.deepEqual(post1.file_paths, ['projects/voice-sync/northstar.md']);

// 5. Repost updated doc as structured JSON with shorthand relative path (auto-pinned to projects/voice-sync/)
const rPost2 = await worker.fetch(new Request(launched.postUrl, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    files: [
      { path: 'northstar.md', content: '# Voice Sync v2\nUpdated goals.' },
      { path: 'crews/api/charter.md', content: '# Charter — api\nClean membrane.' },
    ],
  }),
}), env);
assert.equal(rPost2.status, 201);
const post2 = await rPost2.json();
assert.equal(post2.post_count, 2);
assert.deepEqual(post2.file_paths, ['projects/voice-sync/northstar.md', 'projects/voice-sync/crews/api/charter.md']);

// 6. List sessions & revoke token -> subsequent POST fails with 403
const rSessList = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/sessions?project=voice-sync', {
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
assert.equal(rSessList.status, 200);
const sessList = await rSessList.json();
assert.equal(sessList.count, 1);
assert.equal(sessList.sessions[0].post_count, 2);

const rRevoke = await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/standup/sessions/${launched.standupToken}/revoke`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
assert.equal(rRevoke.status, 200);
assert.equal((await rRevoke.json()).session.status, 'revoked');

const rAfterRevoke = await worker.fetch(new Request(launched.postUrl, {
  method: 'POST',
  headers: { 'Content-Type': 'text/markdown' },
  body: '=== FILE: northstar.md ===\n# Should fail\n',
}), env);
assert.equal(rAfterRevoke.status, 403);

// 7. Test super-docs.sh import-bundle .r1.md / .r2.md revision preservation on a real Git repo
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-rev-test-'));
try {
  const bareDir = path.join(tmpRoot, 'super-docs.git');
  const seedDir = path.join(tmpRoot, 'seed');
  const homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main', bareDir], { stdio: 'pipe' });
  execFileSync('git', ['clone', bareDir, seedDir], { stdio: 'pipe' });
  fs.mkdirSync(path.join(seedDir, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(seedDir, 'shared', 'PLAYBOOK.md'), '# Shared Playbook\n');
  execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', seedDir, 'add', '.']);
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'init'], { stdio: 'pipe' });
  execFileSync('git', ['-C', seedDir, 'push', 'origin', 'main'], { stdio: 'pipe' });

  const scriptEnv = {
    ...process.env,
    HOME: homeDir,
    SCL_ORG_NAME: 'rev-test',
    SCL_SUPER_DOCS_REPO: bareDir,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };

  const runImport = (bundleText) => {
    const f = path.join(tmpRoot, 'bundle.md');
    fs.writeFileSync(f, bundleText);
    execFileSync('./scripts/super-docs.sh', ['import-bundle', '--file', f], { env: scriptEnv, stdio: 'pipe' });
  };

  const gitShow = (relPath) => execFileSync('git', ['--git-dir', bareDir, 'show', `main:${relPath}`], { encoding: 'utf8' }).trim();
  const gitList = () => execFileSync('git', ['--git-dir', bareDir, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).trim().split('\n');

  // v1 initial import
  runImport('<!-- super-docs-bundle project=rev-proj -->\n=== FILE: projects/rev-proj/northstar.md ===\n# North Star v1\n');
  // Identical v1 repost -> should NOT create .r1.md
  runImport('<!-- super-docs-bundle project=rev-proj -->\n=== FILE: projects/rev-proj/northstar.md ===\n# North Star v1\n');

  assert.equal(gitShow('projects/rev-proj/northstar.md'), '# North Star v1');
  assert.equal(gitList().includes('projects/rev-proj/northstar.r1.md'), false);

  // v2 update -> archives v1 to northstar.r1.md
  runImport('<!-- super-docs-bundle project=rev-proj -->\n=== FILE: projects/rev-proj/northstar.md ===\n# North Star v2\n');
  assert.equal(gitShow('projects/rev-proj/northstar.r1.md'), '# North Star v1');
  assert.equal(gitShow('projects/rev-proj/northstar.md'), '# North Star v2');

  // v3 update -> archives v2 to northstar.r2.md, keeps northstar.r1.md intact
  runImport('<!-- super-docs-bundle project=rev-proj -->\n=== FILE: projects/rev-proj/northstar.md ===\n# North Star v3\n');
  assert.equal(gitShow('projects/rev-proj/northstar.r1.md'), '# North Star v1');
  assert.equal(gitShow('projects/rev-proj/northstar.r2.md'), '# North Star v2');
  assert.equal(gitShow('projects/rev-proj/northstar.md'), '# North Star v3');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// 8. Test commitFilesToSuperDocs direct GitHub API revision archiving (mocked fetch)
assert.equal(
  computeNextRevisionPath('projects/acme/northstar.md', new Set(['projects/acme/northstar.md', 'projects/acme/northstar.r1.md'])),
  'projects/acme/northstar.r2.md'
);
const origFetch = globalThis.fetch;
let capturedTreePayload = null;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.endsWith('/repos/org/super-docs')) return new Response(JSON.stringify({ default_branch: 'main' }));
  if (u.endsWith('/git/ref/heads/main')) return new Response(JSON.stringify({ object: { sha: 'head111' } }));
  if (u.endsWith('/git/commits/head111')) return new Response(JSON.stringify({ tree: { sha: 'tree111' } }));
  if (u.includes('/git/trees/tree111?recursive=1')) {
    return new Response(JSON.stringify({
      tree: [
        { path: 'projects/acme/northstar.md', type: 'blob', sha: 'sha_v1' },
        { path: 'projects/acme/northstar.r1.md', type: 'blob', sha: 'sha_v0' },
        { path: 'projects/acme/manifesto.md', type: 'blob', sha: 'sha_same' },
      ],
    }));
  }
  if (u.endsWith('/git/blobs')) {
    const body = JSON.parse(init.body || '{}');
    const sha = body.content.includes('unchanged') ? 'sha_same' : 'sha_v2';
    return new Response(JSON.stringify({ sha }));
  }
  if (u.endsWith('/git/trees') && init.method === 'POST') {
    capturedTreePayload = JSON.parse(init.body || '{}');
    return new Response(JSON.stringify({ sha: 'tree222' }));
  }
  if (u.endsWith('/git/commits') && init.method === 'POST') return new Response(JSON.stringify({ sha: 'commit222abc' }));
  if (u.endsWith('/git/refs/heads/main') && init.method === 'PATCH') return new Response(JSON.stringify({ ref: 'refs/heads/main' }));
  throw new Error('Unexpected fetch: ' + u);
};
try {
  const res = await commitFilesToSuperDocs(
    { SUPER_DOCS_REPO: 'org/super-docs', SUPER_DOCS_RW_TOKEN: 'tok_test' },
    [
      { path: 'projects/acme/northstar.md', content: '# Updated v2' },
      { path: 'projects/acme/manifesto.md', content: '# unchanged' },
    ],
    { preserveRevisions: true }
  );
  assert.deepEqual(res.revisionsArchived, ['projects/acme/northstar.r2.md']);
  const revEntry = capturedTreePayload.tree.find((t) => t.path === 'projects/acme/northstar.r2.md');
  assert.ok(revEntry);
  assert.equal(revEntry.sha, 'sha_v1');
  const unchangedRev = capturedTreePayload.tree.find((t) => t.path.startsWith('projects/acme/manifesto.r'));
  assert.equal(unchangedRev, undefined);
} finally {
  globalThis.fetch = origFetch;
}

// 9. Test StreamableHTTP remote Works Project MCP endpoint (/mcp/project) end-to-end
const mcpUrl = 'https://cc-dispatch-works.mytunnels.fyi/mcp/project';
const rOpt = await worker.fetch(new Request(mcpUrl, { method: 'OPTIONS' }), env);
assert.equal(rOpt.status, 204);
assert.equal(rOpt.headers.get('access-control-allow-origin'), '*');

const rGetMcp = await worker.fetch(new Request(mcpUrl, { method: 'GET' }), env);
assert.equal(rGetMcp.status, 405);

const mcpCall = async (rpc) => {
  const res = await worker.fetch(new Request(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(rpc),
  }), env);
  return { status: res.status, json: res.status === 202 ? null : await res.json() };
};

const rInit = await mcpCall({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'gemini', version: '1.0' } } });
assert.equal(rInit.status, 200);
assert.equal(rInit.json.result.protocolVersion, '2025-03-26');
assert.equal(rInit.json.result.serverInfo.name, 'Works Project MCP (2ndcortex-labs)');
const rInitTest = await worker.fetch(new Request('https://cc-dispatch-test.cc-dispatch.app/mcp/project', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'gemini', version: '1.0' } } }),
}), env);
assert.equal((await rInitTest.json()).result.serverInfo.name, 'Works Project MCP (test)');

const rNotif = await mcpCall({ jsonrpc: '2.0', method: 'notifications/initialized' });
assert.equal(rNotif.status, 202);

const rTools = await mcpCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
assert.equal(rTools.status, 200);
assert.equal(rTools.json.result.tools.length, 8);
assert.ok(rTools.json.result.tools.some((t) => t.name === 'get_project_standup_context'));
assert.ok(rTools.json.result.tools.some((t) => t.name === 'post_standup_docs'));
assert.ok(rTools.json.result.tools.some((t) => t.name === 'create_project_work_order'));
assert.ok(rTools.json.result.tools.some((t) => t.name === 'get_project_guidebook'));
assert.ok(rTools.json.result.tools.some((t) => t.name === 'upsert_project_guidebook'));
assert.ok(rTools.json.result.tools.some((t) => t.name === 'get_works_guidebook'));
assert.ok(rTools.json.result.tools.some((t) => t.name === 'upsert_works_guidebook'));
assert.ok(rTools.json.result.tools.some((t) => t.name === 'read_project_nexus'));

// Mint a dedicated stand-up session for MCP testing
const rMcpLaunch = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/launch', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ project_slug: 'mcp-standup-proj', title: 'MCP Stand-Up' }),
}), env);
assert.equal(rMcpLaunch.status, 201);
const mcpLaunch = await rMcpLaunch.json();
assert.equal(mcpLaunch.mcpUrl, mcpUrl);
assert.ok(mcpLaunch.geminiPrompt.includes(mcpLaunch.standupToken));

// Reject unknown token via MCP tool
const rMcpBadTok = await mcpCall({
  jsonrpc: '2.0',
  id: 3,
  method: 'tools/call',
  params: { name: 'post_standup_docs', arguments: { standup_token: 'su_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', files: [{ path: 'northstar.md', content: '# Nope' }] } },
});
assert.equal(rMcpBadTok.status, 200);
assert.equal(rMcpBadTok.json.result.isError, true);

// Reject cross-project path via MCP tool
const rMcpCross = await mcpCall({
  jsonrpc: '2.0',
  id: 4,
  method: 'tools/call',
  params: { name: 'post_standup_docs', arguments: { standup_token: mcpLaunch.standupToken, files: [{ path: 'projects/wrong/northstar.md', content: '# Hijack' }] } },
});
assert.equal(rMcpCross.status, 200);
assert.equal(rMcpCross.json.result.isError, true);

// Valid post #1 using standup_token + files array
const rMcpOk1 = await mcpCall({
  jsonrpc: '2.0',
  id: 5,
  method: 'tools/call',
  params: {
    name: 'post_standup_docs',
    arguments: {
      standup_token: mcpLaunch.standupToken,
      files: [{ path: 'northstar.md', content: '# MCP Project v1' }],
    },
  },
});
assert.equal(rMcpOk1.status, 200);
assert.equal(rMcpOk1.json.result.isError, false);
assert.equal(rMcpOk1.json.result.structuredContent.project_slug, 'mcp-standup-proj');
assert.equal(rMcpOk1.json.result.structuredContent.post_count, 1);

// Valid repost #2 using standup_post_url + bundle string
const rMcpOk2 = await mcpCall({
  jsonrpc: '2.0',
  id: 6,
  method: 'tools/call',
  params: {
    name: 'post_standup_docs',
    arguments: {
      standup_post_url: mcpLaunch.postUrl,
      bundle: '=== FILE: northstar.md ===\n# MCP Project v2\n',
    },
  },
});
assert.equal(rMcpOk2.status, 200);
assert.equal(rMcpOk2.json.result.isError, false);
assert.equal(rMcpOk2.json.result.structuredContent.post_count, 2);

// Revoke token -> subsequent MCP call returns isError: true
await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/standup/sessions/${mcpLaunch.standupToken}/revoke`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
const rMcpAfterRevoke = await mcpCall({
  jsonrpc: '2.0',
  id: 7,
  method: 'tools/call',
  params: {
    name: 'post_standup_docs',
    arguments: { standup_token: mcpLaunch.standupToken, files: [{ path: 'northstar.md', content: '# Blocked' }] },
  },
});
assert.equal(rMcpAfterRevoke.status, 200);
assert.equal(rMcpAfterRevoke.json.result.isError, true);

// 10. Test GET /api/projects, Revise Existing Project (allow_existing: true), & Dashboard Stand-Up Sessions UI
const rProjects = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects', {
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
assert.equal(rProjects.status, 200);
const projJson = await rProjects.json();
assert.ok(projJson.projects.some((p) => p.slug === 'voice-sync'));
assert.ok(projJson.projects.some((p) => p.slug === 'mcp-standup-proj'));

const rRevLaunch = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/launch', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ project_slug: 'voice-sync', title: 'Add webhooks plane', notes: 'Update geometry.md', allow_existing: true }),
}), env);
assert.equal(rRevLaunch.status, 201);
const revLaunch = await rRevLaunch.json();
assert.equal(revLaunch.isRevision, true);
assert.equal(revLaunch.project_slug, 'voice-sync');
assert.ok(revLaunch.geminiPrompt.includes('Start a long-running Works Project Commissioner for existing Project "voice-sync"'));
assert.ok(revLaunch.geminiPrompt.includes('commissioners.cc-dispatch.app/mcp'));
assert.ok(revLaunch.geminiPrompt.includes('get_project_standup_context'));
assert.ok(revLaunch.geminiPrompt.includes('Revision focus: Add webhooks plane'));

const rDashUi = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
  headers: { 'Cf-Access-Jwt-Assertion': 'valid.edge.jwt' },
}), env);
assert.equal(rDashUi.status, 200);
const dashUiHtml = await rDashUi.text();
assert.ok(dashUiHtml.includes('dash-revise-project-form'));
assert.ok(dashUiHtml.includes('dnp-sessions-panel'));
assert.ok(dashUiHtml.includes('data-dnp-tab="sessions"'));
assert.ok(dashUiHtml.includes('id="dnp-convert-chat"') && dashUiHtml.includes('id="drp-convert-chat"') && dashUiHtml.includes('id="dnp-result-convert-chat"'), 'Launch Commissioner modal must include Convert Existing Chat checkbox on forms and result screen');
assert.ok(dashUiHtml.includes('data-open-group-help="commissioner-launch"') && dashUiHtml.includes("'commissioner-launch':"), 'Launch Commissioner modal must include ? help button and help content');
assert.ok(dashUiHtml.includes('Generate Commissioner Prompt') && dashUiHtml.includes('Create Project &amp; Generate Prompt') && dashUiHtml.includes('🔗 Active Tokens'), 'Launch Commissioner modal must use plain-English button and tab labels');

// Launching Commissioner on a fresh Project stub (allow_existing: true, 0 docs yet) uses initial-scoping opener (isRevision: false) and preserves stub name/brief
await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ slug: 'fresh-stub', name: 'Fresh Stub App', brief: 'Initial stub description' }),
}), env);
const rStubLaunch = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/launch', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'fake', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
  body: JSON.stringify({ project_slug: 'fresh-stub', allow_existing: true }),
}), env);
assert.equal(rStubLaunch.status, 201);
const stubLaunchData = await rStubLaunch.json();
assert.equal(stubLaunchData.isRevision, false, 'fresh Project stub with no docs yet must use initial-scoping opener (isRevision=false)');
assert.ok(stubLaunchData.geminiPrompt.includes('Start a long-running Works Project Commissioner for Project "fresh-stub"'));
assert.ok(stubLaunchData.geminiPrompt.includes('commissioners.cc-dispatch.app/mcp'));
assert.ok(stubLaunchData.geminiPrompt.includes('Initial stub description'), 'stub brief should pre-load into Commissioner notes');
assert.equal(stubLaunchData.project?.name, 'Fresh Stub App', 'launching Commissioner on a stub must preserve its Display Name');

const rConvLaunch = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/standup/launch', {
  method: 'POST',
  headers: { 'Cf-Access-Jwt-Assertion': 'fake', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
  body: JSON.stringify({ project_slug: 'billing-v2', title: 'Migrate chat', allow_existing: true, convert_existing_chat: true }),
}), env);
assert.equal(rConvLaunch.status, 201);
const convLaunchData = await rConvLaunch.json();
assert.equal(convLaunchData.convertExistingChat, true);
assert.ok(convLaunchData.geminiPrompt.includes('Convert our existing conversation above into a long-running Works Project Commissioner'));
assert.ok(convLaunchData.geminiPrompt.includes('feel free to ask clarifying questions'));
assert.ok(convLaunchData.geminiPrompt.includes('adapt it to conform to the canonical Commissioner output format'));
assert.ok(convLaunchData.variants?.standard?.geminiPrompt && convLaunchData.variants?.convertExistingChat?.geminiPrompt);
assert.notEqual(convLaunchData.variants.standard.geminiPrompt, convLaunchData.variants.convertExistingChat.geminiPrompt);
assert.ok(dashUiHtml.includes('works-create-bar'));
assert.ok(!dashUiHtml.includes('open-new-super-btn'));
assert.ok(dashUiHtml.includes('new-super-modal'));
assert.ok(dashUiHtml.includes('ns-crew-select'));
assert.ok(dashUiHtml.includes('open-works-help-btn'));
assert.ok(dashUiHtml.includes('works-help-modal'));
assert.ok(dashUiHtml.includes('id="open-quick-project-btn" class="primary"'));
assert.ok(dashUiHtml.includes('>+ Project</button>'));
assert.ok(dashUiHtml.includes('id="open-new-project-btn" type="button"'));
assert.ok(dashUiHtml.includes('🏛️ + Commissioner'));
assert.ok(dashUiHtml.includes('empty-welcome'));
assert.ok(dashUiHtml.includes('>💡 Suggestion Box</a>'));
assert.ok(dashUiHtml.includes('nw-project-select'));
assert.ok(dashUiHtml.includes('ns-project-hint'));
assert.ok(dashUiHtml.includes('road-project-section'));

// 11. Test Road Projects hierarchy: Project -> Crew -> 1:1 Crew Super (auto-replacing prior shift)
const rSuperNoProj = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/nonexistent-proj/supers', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ crewSlug: 'api-crew', label: 'Should fail', machine: 'same' }),
}), env);
assert.equal(rSuperNoProj.status, 404);

const rCreateRp = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ slug: 'highway-one', brief: 'Highway One core build' }),
}), env);
assert.equal(rCreateRp.status, 201);

const rAssignCrew = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/crews/api-crew/assign-project', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ project_slug: 'highway-one', crew_type: 'roadwork' }),
}), env);
assert.equal(rAssignCrew.status, 200);
assert.equal((await rAssignCrew.json()).crew.project_slug, 'highway-one');

// Missing crewSlug must be rejected (1 Super per Crew)
const rSuperNoCrew = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/highway-one/supers', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ label: 'Orphaned Super', machine: 'same' }),
}), env);
assert.equal(rSuperNoCrew.status, 400);

const rAddSuper = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/highway-one/supers', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ crewSlug: 'api-crew', label: 'Lead Super', machine: 'same' }),
}), env);
assert.equal(rAddSuper.status, 201);
const addSuperJson = await rAddSuper.json();
assert.equal(addSuperJson.project.slug, 'highway-one');
assert.equal(addSuperJson.project.supers.length, 1);
assert.equal(addSuperJson.super.crew_slug, 'api-crew');
assert.match(addSuperJson.super.id, /^sup_api-crew_/);

// Starting a second shift on the same Crew auto-ends the first shift (at most 1 active Super per Crew)
const rAddSuper2 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/highway-one/supers', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ crewSlug: 'api-crew', label: 'Second Shift', machine: 'same' }),
}), env);
assert.equal(rAddSuper2.status, 201);
const addSuper2Json = await rAddSuper2.json();
assert.equal(addSuper2Json.project.supers.filter((s) => s.status === 'active').length, 1);
assert.equal(addSuper2Json.project.supers.find((s) => s.id === addSuperJson.super.id).status, 'ended');

const rProjects2 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects', {
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
const proj2 = (await rProjects2.json()).projects.find((p) => p.slug === 'highway-one');
assert.ok(proj2);
assert.equal(proj2.supers.filter((s) => s.status === 'active').length, 1);
assert.equal(proj2.crews.length, 1);
assert.equal(proj2.crews[0].slug, 'api-crew');

// 12. Test Edit/Archive Road Project, End Super shift, geometry.md Plane Picker, & org-setup SCL_ORDERBOOK_INGEST_TOKEN
const rEndSup = await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/projects/highway-one/supers/${addSuper2Json.super.id}`, {
  method: 'PATCH',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ status: 'ended' }),
}), env);
assert.equal(rEndSup.status, 200);
assert.equal((await rEndSup.json()).super.status, 'ended');

const rEditRp = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/highway-one', {
  method: 'PATCH',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'Highway One', brief: 'Updated brief', status: 'paused' }),
}), env);
assert.equal(rEditRp.status, 200);
const editedRp = (await rEditRp.json()).project;
assert.equal(editedRp.name, 'Highway One');
assert.equal(editedRp.brief, 'Updated brief');
assert.equal(editedRp.status, 'paused');

const rArchRp = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/highway-one', {
  method: 'PATCH',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ status: 'archived' }),
}), env);
assert.equal(rArchRp.status, 200);
const rAfterArch = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects', {
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
assert.equal((await rAfterArch.json()).projects.some((p) => p.slug === 'highway-one'), false);

// Test geometry.md Plane Picker parser & GET /api/projects/:slug/planes
const { parseGeometryPlanes } = await import('./templates/fleet-dashboard/docs.mjs');
const sampleGeom = [
  '# Geometry — highway-one',
  '### Plane: API Core',
  '- **Crew Slug:** `api-crew`',
  '- **Crew Type:** `Roadwork`',
  '- **Owns:** Core HTTP API and D1 schema.',
  '',
  '### Plane: Ops Helper',
  '- **Crew Slug:** `ops-helper`',
  '- **Crew Type:** `Utility`',
  '- **Owns:** One-off migrations.',
].join('\n');
const parsedPlanes = parseGeometryPlanes(sampleGeom);
assert.equal(parsedPlanes.length, 2);
assert.equal(parsedPlanes[0].slug, 'api-crew');
assert.equal(parsedPlanes[0].crewType, 'roadwork');
assert.equal(parsedPlanes[1].slug, 'ops-helper');
assert.equal(parsedPlanes[1].crewType, 'utility');

const origFetchPlanes = globalThis.fetch;
globalThis.fetch = async (u) => {
  if (String(u).includes('/contents/projects/highway-one/geometry.md')) {
    return new Response(sampleGeom, { status: 200 });
  }
  return new Response('Not found', { status: 404 });
};
try {
  const rPlanes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/highway-one/planes', {
    headers: { Authorization: `Bearer ${adminTok}` },
  }), { ...env, SUPER_DOCS_REPO: '2ndcortex-labs/super-docs', SUPER_DOCS_RO_TOKEN: 'tok' });
  assert.equal(rPlanes.status, 200);
  const planesJson = await rPlanes.json();
  assert.equal(planesJson.hasGeometry, true);
  assert.equal(planesJson.planes.length, 2);
  assert.equal(planesJson.planes[0].alreadyProvisioned, true);
  assert.equal(planesJson.planes[1].alreadyProvisioned, false);
} finally {
  globalThis.fetch = origFetchPlanes;
}

assert.ok(dashUiHtml.includes('rp-edit-modal'));
assert.ok(dashUiHtml.includes('rp-supers-modal'));
assert.ok(dashUiHtml.includes('nw-planes-wrap'));
assert.ok(dashUiHtml.includes('🏛️ Commissioner'));
assert.ok(dashUiHtml.includes('attention-queue-modal'));
assert.ok(fs.readFileSync('./scripts/works-setup-gsm.sh', 'utf8').includes('SCL_ORDERBOOK_INGEST_TOKEN'));

// Test 7-day mid-lifespan STANDUP_TOKEN, get_project_standup_context MCP tool, expiry enforcement, & Super doc-update notification
const {
  createStandupSession: createSuSess,
  recordProgressUpdate: recProg,
  listCrewSuperAdvice: listAdv,
} = await import('./templates/fleet-dashboard/orderbook.mjs');
const followUpSess = await createSuSess(db, { projectSlug: 'highway-one', title: 'Weekly review' });
assert.ok(followUpSess.expires_at, 'standup session must have long-lived expires_at');
const ttlDiffDays = (Date.parse(followUpSess.expires_at) - Date.parse(followUpSess.created_at)) / 86400_000;
assert.ok(ttlDiffDays > 364.9 && ttlDiffDays < 365.1, `expected ~365d TTL, got ${ttlDiffDays}`);
await recProg(db, 'api-crew', { phase: 'done', summary: 'Shipped v1 API milestone', author: 'super' });

const rMcpList = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
}), env);
assert.equal(rMcpList.status, 200);
const mcpListJson = await rMcpList.json();
const mcpToolNames = (mcpListJson.result?.tools || []).map((t) => t.name);
assert.ok(mcpToolNames.includes('get_project_standup_context'), 'MCP tools/list must include get_project_standup_context');
assert.ok(mcpToolNames.includes('post_standup_docs'), 'MCP tools/list must include post_standup_docs');

const rCtx = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_project_standup_context', arguments: { standup_token: followUpSess.token, include_doc_contents: false } },
  }),
}), env);
assert.equal(rCtx.status, 200);
const ctxJson = await rCtx.json();
assert.equal(ctxJson.result?.isError, undefined);
const ctxData = ctxJson.result?.structuredContent;
assert.equal(ctxData.project_slug, 'highway-one');
assert.ok(ctxData.recent_progress.some((p) => p.summary.includes('Shipped v1 API milestone')));

// Post a revised charter.md and verify active Super notification includes charter guard
const rCharterPost = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'post_standup_docs',
      arguments: {
        standup_token: followUpSess.token,
        files: [{ path: 'crews/api-crew/charter.md', content: '# Charter — api-crew\nUpdated scope.' }],
      },
    },
  }),
}), env);
assert.equal(rCharterPost.status, 200);
const advList = await listAdv(db, { workerSlug: 'api-crew', status: 'open', limit: 10 });
assert.ok(advList.some((a) => String(a.judgement || '').includes('Stand-Up updated super-docs') && String(a.judgement || '').includes('do NOT silently overwrite')), 'active Super must be notified with charter guard');

// Test Commissioner create_project_work_order (valid crew vs cross-project crew rejection)
const rOrderOk = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 31,
    method: 'tools/call',
    params: {
      name: 'create_project_work_order',
      arguments: { standup_token: followUpSess.token, crew_slug: 'api-crew', title: 'Add caching layer', priority: 2 },
    },
  }),
}), env);
const orderOkJson = await rOrderOk.json();
assert.equal(orderOkJson.result?.isError, undefined);
assert.equal(orderOkJson.result?.structuredContent?.crew_slug, 'api-crew');

const rOrderBad = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 32,
    method: 'tools/call',
    params: {
      name: 'create_project_work_order',
      arguments: { standup_token: followUpSess.token, crew_slug: 'other-project-crew', title: 'Should fail' },
    },
  }),
}), env);
const orderBadJson = await rOrderBad.json();
assert.equal(orderBadJson.result?.isError, true, 'must reject crew not assigned to bound project');

// Test Commissioner Guidebooks R/W (get_works_guidebook, upsert_works_guidebook) & Project Nexus RO (read_project_nexus)
assert.ok(mcpToolNames.includes('get_works_guidebook'), 'MCP tools/list must include get_works_guidebook');
assert.ok(mcpToolNames.includes('upsert_works_guidebook'), 'MCP tools/list must include upsert_works_guidebook');
assert.ok(mcpToolNames.includes('read_project_nexus'), 'MCP tools/list must include read_project_nexus');

{
  const origFetch = globalThis.fetch;
  const gbFiles = new Map();
  const envWithGh = { ...env, GITHUB_ORG: 'acme-works', ROSTER_NAME: 'acme-works', ORG_NAME: 'acme-works', GITHUB_ADMIN_TOKEN: 'ghp_mock_works_token' };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    if (u === 'https://api.github.com/repos/acme-works/cc-dispatch-guidebooks' && method === 'GET') {
      return new Response(JSON.stringify({ name: 'cc-dispatch-guidebooks', html_url: 'https://github.com/acme-works/cc-dispatch-guidebooks', archived: false }), { status: 200 });
    }
    const gbFileMatch = u.match(/^https:\/\/api\.github\.com\/repos\/acme-works\/cc-dispatch-guidebooks\/contents\/([^/?]+)$/);
    if (gbFileMatch) {
      const fname = decodeURIComponent(gbFileMatch[1]);
      if (method === 'PUT') {
        const body = JSON.parse(String(init.body || '{}'));
        const decoded = Buffer.from(String(body.content || ''), 'base64').toString('utf8');
        gbFiles.set(fname, decoded);
        return new Response(JSON.stringify({
          content: { path: fname, html_url: `https://github.com/acme-works/cc-dispatch-guidebooks/blob/main/${fname}` },
          commit: { sha: 'abc1234567890abcdef' },
        }), { status: 201 });
      }
      if (method === 'GET') {
        if (!gbFiles.has(fname)) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
        const accept = String(init.headers?.Accept || init.headers?.accept || '');
        if (accept.includes('raw')) return new Response(gbFiles.get(fname), { status: 200 });
        return new Response(JSON.stringify({ sha: 'oldsha123', content: Buffer.from(gbFiles.get(fname)).toString('base64'), encoding: 'base64' }), { status: 200 });
      }
    }
    if (u === 'https://api.github.com/repos/acme-works/nexus-api-crew/contents/roadwork/charter.md' && method === 'GET') {
      return new Response(JSON.stringify({
        type: 'file',
        path: 'roadwork/charter.md',
        size: 32,
        encoding: 'base64',
        content: Buffer.from('# Nexus Charter for api-crew\n').toString('base64'),
        html_url: 'https://github.com/acme-works/nexus-api-crew/blob/main/roadwork/charter.md',
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  };
  try {
    const rGbPut = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: {
          name: 'upsert_works_guidebook',
          arguments: { standup_token: followUpSess.token, slug: 'cloudflare-workers', content: '# Cloudflare Workers Guidebook\nUse D1 + strict CSP.' },
        },
      }),
    }), envWithGh);
    const gbPutJson = await rGbPut.json();
    assert.equal(gbPutJson.result?.isError, undefined, 'upsert_works_guidebook must succeed');
    assert.equal(gbPutJson.result?.structuredContent?.repo, 'acme-works/cc-dispatch-guidebooks');

    const rGbGet = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'get_works_guidebook',
          arguments: { standup_token: followUpSess.token, slug: 'cloudflare-workers' },
        },
      }),
    }), envWithGh);
    const gbGetJson = await rGbGet.json();
    assert.equal(gbGetJson.result?.isError, undefined, 'get_works_guidebook must succeed');
    assert.ok(String(gbGetJson.result?.structuredContent?.content || '').includes('Use D1 + strict CSP.'));

    const rNexusOk = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 43,
        method: 'tools/call',
        params: {
          name: 'read_project_nexus',
          arguments: { standup_token: followUpSess.token, crew_slug: 'api-crew', path: 'roadwork/charter.md' },
        },
      }),
    }), envWithGh);
    const nexusOkJson = await rNexusOk.json();
    assert.equal(nexusOkJson.result?.isError, undefined, 'read_project_nexus must succeed for crew in bound project');
    assert.ok(String(nexusOkJson.result?.structuredContent?.content || '').includes('# Nexus Charter for api-crew'));

    const rNexusBad = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 44,
        method: 'tools/call',
        params: {
          name: 'read_project_nexus',
          arguments: { standup_token: followUpSess.token, crew_slug: 'other-project-crew', path: 'roadwork/charter.md' },
        },
      }),
    }), envWithGh);
    const nexusBadJson = await rNexusBad.json();
    assert.equal(nexusBadJson.result?.isError, true, 'read_project_nexus must reject crew from another project');

    // Test Commissioner quick notes via COMMISSIONER_NOTES.md (accepted by post_standup_docs)
    const rNotesPost = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 45,
        method: 'tools/call',
        params: {
          name: 'post_standup_docs',
          arguments: {
            standup_token: followUpSess.token,
            files: [{ path: 'COMMISSIONER_NOTES.md', content: '# Commissioner Notes\n- 2026-12-28 — Hold auth deploy until client review.\n' }],
          },
        },
      }),
    }), env);
    const notesPostJson = await rNotesPost.json();
    assert.equal(notesPostJson.result?.isError, false, 'post_standup_docs must accept COMMISSIONER_NOTES.md');
    assert.ok(notesPostJson.result?.structuredContent?.file_paths?.includes('projects/highway-one/COMMISSIONER_NOTES.md'));
  } finally {
    globalThis.fetch = origFetch;
  }
}

// Force expiry on followUpSess and verify rejection
await db.prepare('UPDATE standup_sessions SET expires_at = ? WHERE token = ?').bind('2020-01-01T00:00:00.000Z', followUpSess.token).run();
const rExpiredCtx = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/mcp/project', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'get_project_standup_context', arguments: { standup_token: followUpSess.token } },
  }),
}), env);
const expJson = await rExpiredCtx.json();
assert.equal(expJson.result?.isError, true, 'expired STANDUP_TOKEN must be rejected');
NODE_EOF
echo "Per-Stand-Up Unique Ingest Endpoint & Document Revisioning tests passed!"

echo "35. Testing Works Guidebook Templates (cc-super-guidebook skill, super-docs.sh guidebook-*, & public Bearer-only /api/guidebook-templates endpoint)..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const workerMod = await import('./templates/fleet-dashboard/worker.mjs');
const docsMod = await import('./templates/fleet-dashboard/docs.mjs');
const worker = workerMod.default;

// 1. Skill files, skeleton, sync-cc-super, and Super awareness checks
assert.ok(fs.existsSync('./.agents/skills/cc-super-guidebook/SKILL.md'));
assert.ok(fs.existsSync('./.agents/skills/cc-super-guidebook/references/guidebook-template-format.md'));
assert.ok(fs.existsSync('./templates/cc-dispatch-super-docs-skeleton/guidebooks/README.md'));
assert.ok(fs.readFileSync('./scripts/sync-cc-super.sh', 'utf8').includes('cc-super-guidebook'));
assert.ok(fs.readFileSync('./.agents/skills/cc-super-docs/SKILL.md', 'utf8').includes('cc-super-guidebook'));
assert.ok(fs.readFileSync('./.agents/skills/cc-super-drive/references/roadwork-engagement.md', 'utf8').includes('/api/guidebook-templates'));
assert.ok(fs.readFileSync('./scripts/works-setup-gsm.sh', 'utf8').includes('SCL_GUIDEBOOK_TEMPLATES_TOKEN'));
assert.ok(fs.readFileSync('./scripts/deploy-dispatch.sh', 'utf8').includes('GUIDEBOOK_TEMPLATES_TOKEN'));
assert.ok(fs.readFileSync('./scripts/deploy-dispatch.sh', 'utf8').includes('/api/guidebook-templates/*'));

// 2. End-to-end super-docs.sh guidebook-* lifecycle against a local bare Git repo
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gb-test-'));
const bareRepo = path.join(tmpDir, 'super-docs.git');
const seedDir = path.join(tmpDir, 'seed');
const cacheDir = path.join(tmpDir, 'cache');
try {
  execFileSync('git', ['init', '--bare', '-b', 'main', bareRepo], { stdio: 'ignore' });
  execFileSync('git', ['clone', bareRepo, seedDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'test@example.invalid'], { stdio: 'ignore' });
  fs.mkdirSync(path.join(seedDir, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(seedDir, 'shared', 'PLAYBOOK.md'), '# Playbook\n');
  fs.mkdirSync(path.join(seedDir, 'projects', 'demo', 'crews', 'api-one'), { recursive: true });
  fs.writeFileSync(path.join(seedDir, 'projects', 'demo', 'northstar.md'), '# Northstar\n');
  fs.writeFileSync(path.join(seedDir, 'projects', 'demo', 'crews', 'api-one', 'BRIEF.md'), '# Brief\n');
  execFileSync('git', ['-C', seedDir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'seed'], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const envSub = {
    ...process.env,
    SCL_ORG: 'test-gb',
    SCL_SUPER_DOCS_REPO: bareRepo,
    SCL_SUPER_DOCS_CACHE_DIR: cacheDir,
    SCL_SKIP_GSM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const runSd = (...args) => spawnSync('bash', ['./scripts/super-docs.sh', ...args], { encoding: 'utf8', env: envSub });

  const pRes = runSd('guidebook-path');
  assert.equal(pRes.status, 0, pRes.stderr);
  const gbDir = pRes.stdout.trim();
  assert.ok(gbDir.endsWith('/guidebooks'));

  const validCfGb = [
    '---',
    'kind: template',
    'atlas: ""',
    'destination: ""',
    '---',
    '# Guidebook: Cloudflare Workers & D1',
    '_Guidebook template, made 2026-12-08; open until retired._',
    '',
    '**Architectures:** edge APIs, serverless web apps',
    '',
    'Standards, stack, and SOPs for Cloudflare Workers backed by D1.',
    '',
    '## Standards',
    '- **Strict zero-secret repo:** Never commit secrets; use Wrangler encrypted secrets.',
    '',
    '## Stack',
    '- **Runtime:** Cloudflare Workers + D1 over Node containers for low-latency control planes.',
    '',
    '## Vendors',
    '- **Cloudflare:** Workers paid plan + D1 + Access.',
    '',
    '## Judgements',
    '- Split into a second Worker only when blast radius or scaling diverges.',
    '',
    '## Hosts',
    '- Serve behind Cloudflare Access except explicitly token-gated paths.',
    '',
    '## SOPs',
    '- Run idempotent schema.sql before every Worker deploy.',
    '',
    '## Sources',
    '- Cloudflare Workers documentation.',
    '',
    '## Changelog',
    '- 2026-12-08: made.',
    '',
  ].join('\n');

  const validPyGb = [
    '---',
    'kind: template',
    'atlas: ""',
    'destination: ""',
    '---',
    '# Guidebook: Python Services & MCPs',
    '_Guidebook template, made 2026-12-08; open until retired._',
    '',
    '**Architectures:** data pipelines, background workers',
    '',
    'Coding standards and MCP usage for Python services.',
    '',
    '## Standards',
    '- Pin versions with uv lockfiles.',
    '',
    '## Vendors',
    '- PyPI + Astral uv.',
    '',
    '## Judgements',
    '- Prefer stdlib until a dependency saves >200 lines of tricky code.',
    '',
    '## MCPs',
    '- Prefer read-only MCP scopes during investigation.',
    '',
    '## Coding standards: Python',
    '- Type-annotate all public functions; ruff format + ruff check must pass.',
    '',
    '## Sources',
    '- Internal engineering experience.',
    '',
    '## Changelog',
    '- 2026-12-08: made.',
    '',
  ].join('\n');

  // Bad membrane leak must be rejected by guidebook-check
  const badLeakPath = path.join(gbDir, 'bad-leak.md');
  fs.writeFileSync(badLeakPath, validCfGb.replace('Cloudflare Workers documentation.', 'See super-docs and PLAYBOOK_local.md.'));
  const leakRes = runSd('guidebook-check', 'bad-leak');
  assert.equal(leakRes.status, 1);
  assert.match(leakRes.stderr, /membrane leak/i);
  fs.unlinkSync(badLeakPath);

  // Bad heading order (item part before Vendors) must be rejected by guidebook-check
  const badOrderPath = path.join(gbDir, 'bad-order.md');
  fs.writeFileSync(badOrderPath, validCfGb.replace('## Vendors', '## Hosts\n- early\n\n## Vendors'));
  const orderRes = runSd('guidebook-check', 'bad-order');
  assert.equal(orderRes.status, 1);
  fs.unlinkSync(badOrderPath);

  // Valid guidebooks pass check + save + list + read + appear in hydrate & project-hydrate
  fs.writeFileSync(path.join(gbDir, 'cloudflare-workers.md'), validCfGb);
  assert.equal(runSd('guidebook-check', 'cloudflare-workers').status, 0);
  const save1 = runSd('guidebook-save', 'cloudflare-workers', 'Add Cloudflare Workers template');
  assert.equal(save1.status, 0, save1.stderr);

  fs.writeFileSync(path.join(gbDir, 'python-services.md'), validPyGb);
  const save2 = runSd('guidebook-save', 'python-services', 'Add Python Services template');
  assert.equal(save2.status, 0, save2.stderr);

  const listRes = runSd('guidebook-list');
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.match(listRes.stdout, /guidebooks: 2/);
  assert.match(listRes.stdout, /cloudflare-workers — Cloudflare Workers & D1/);
  assert.match(listRes.stdout, /python-services — Python Services & MCPs/);

  const readRes = runSd('guidebook-read', 'cloudflare-workers');
  assert.equal(readRes.status, 0, readRes.stderr);
  assert.ok(readRes.stdout.includes('## SOPs'));

  const hydRes = runSd('--project', 'demo', 'hydrate', 'api-one', '--no-live');
  assert.equal(hydRes.status, 0, hydRes.stderr);
  assert.match(hydRes.stdout, /WORKS GUIDEBOOK TEMPLATES: guidebooks\/ \(2 template\(s\)\)/);
  assert.match(hydRes.stdout, /cloudflare-workers — Cloudflare Workers & D1/);

  const projHydRes = runSd('project-hydrate', 'demo');
  assert.equal(projHydRes.status, 0, projHydRes.stderr);
  assert.match(projHydRes.stdout, /WORKS GUIDEBOOK TEMPLATES: guidebooks\/ \(2 template\(s\)\)/);

  // 3. Test public-facing Bearer-token-only /api/guidebook-templates & /api/guidebook-templates/:slug on worker.mjs
  const gbToken = 'gbt_test_readonly_bearer_token_1234567890';
  const baseSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const adminTok = await workerMod.deriveWorkerToken(baseSecret, 'orderbook-admin');
  const gbEnv = {
    CF_ACCOUNT_ID: 'acct-123',
    CF_DOMAIN: 'mytunnels.fyi',
    ORG_NAME: '2ndcortex-labs',
    CF_API_TOKEN: 'cf-tok',
    CF_ACCESS_CLIENT_ID: 'cid',
    CF_ACCESS_CLIENT_SECRET: 'csec',
    MCP_BASE_SECRET: baseSecret,
    SUPER_DOCS_REPO: '2ndcortex-labs/super-docs',
    SUPER_DOCS_RO_TOKEN: 'gh-ro-tok',
    GUIDEBOOK_TEMPLATES_TOKEN: gbToken,
  };

  const mockFiles = {
    'guidebooks/cloudflare-workers.md': validCfGb,
    'guidebooks/python-services.md': validPyGb,
    'guidebooks/README.md': '# Guidebooks README\n',
    'guidebooks/broken-doc.md': '# Not a valid guidebook\n',
    'guidebooks/cloudflare-workers.source.md': validCfGb,
    'projects/demo/northstar.md': '# Secret Northstar\n',
  };
  const origFetch = globalThis.fetch;
  docsMod.resetDocsCache();
  globalThis.fetch = async (u) => {
    const s = String(u);
    if (s.includes('/git/trees/main?recursive=1')) {
      return new Response(JSON.stringify({
        tree: Object.keys(mockFiles).map((p, idx) => ({ path: p, type: 'blob', sha: `sha0000${idx + 1}` })),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    for (const [p, content] of Object.entries(mockFiles)) {
      if (s.includes(`/contents/${p}?ref=main`)) {
        return new Response(content, { status: 200, headers: { 'Content-Type': 'text/plain' } });
      }
    }
    return new Response('Not found', { status: 404 });
  };
  try {
    // 3a. Auth isolation: rejects unauthenticated, rejects spoofed CF Access JWT, rejects admin token, fails closed 503 if unset
    const rNoAuth = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates'), gbEnv);
    assert.equal(rNoAuth.status, 403);
    const rCfSpoof = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates', {
      headers: { 'Cf-Access-Jwt-Assertion': 'spoofed.jwt' },
    }), gbEnv);
    assert.equal(rCfSpoof.status, 403);
    const rWrongTok = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates', {
      headers: { Authorization: `Bearer ${adminTok}` },
    }), gbEnv);
    assert.equal(rWrongTok.status, 403);
    const rUnset = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates', {
      headers: { Authorization: `Bearer ${gbToken}` },
    }), { ...gbEnv, GUIDEBOOK_TEMPLATES_TOKEN: '' });
    assert.equal(rUnset.status, 503);

    // gbToken CANNOT access admin endpoints like /api/fleet or /api/projects
    const rEscalate = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects', {
      headers: { Authorization: `Bearer ${gbToken}` },
    }), gbEnv);
    assert.equal(rEscalate.status, 403);

    // 3b. Valid Bearer lists ONLY valid Roadwork templates (ignores README.md, broken-doc.md, .source.md, northstar.md!)
    const rList = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates', {
      headers: { Authorization: `Bearer ${gbToken}` },
    }), gbEnv);
    assert.equal(rList.status, 200);
    const etag = rList.headers.get('ETag');
    assert.ok(etag && etag.startsWith('"gb-2-'));
    const listJson = await rList.json();
    assert.equal(listJson.ok, true);
    assert.equal(listJson.count, 2);
    assert.deepEqual(listJson.templates.map((t) => t.slug), ['cloudflare-workers', 'python-services']);
    assert.equal(listJson.templates[0].content, undefined);

    // 3c. If-None-Match returns 304 Not Modified for cheap Roadwork local-store polling
    const r304 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates', {
      headers: { Authorization: `Bearer ${gbToken}`, 'If-None-Match': etag },
    }), gbEnv);
    assert.equal(r304.status, 304);

    // 3d. Query filtering (?q=, ?arch=, ?section=, ?format=sync)
    const rQ = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates?q=ruff&include_content=1', {
      headers: { Authorization: `Bearer ${gbToken}` },
    }), gbEnv);
    assert.equal(rQ.status, 200);
    const qJson = await rQ.json();
    assert.equal(qJson.count, 1);
    assert.equal(qJson.templates[0].slug, 'python-services');
    assert.ok(qJson.templates[0].content.includes('## Coding standards: Python'));

    const rSec = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates?section=sops&format=sync', {
      headers: { Authorization: `Bearer ${gbToken}` },
    }), gbEnv);
    assert.equal(rSec.status, 200);
    const secJson = await rSec.json();
    assert.equal(secJson.count, 1);
    assert.equal(secJson.templates[0].slug, 'cloudflare-workers');
    assert.ok(secJson.templates[0].content.includes('schema.sql'));

    // 3e. Single template fetch: JSON default, ?format=raw, Accept: text/markdown, 404 on unknown/malformed
    const rOneJson = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates/cloudflare-workers', {
      headers: { Authorization: `Bearer ${gbToken}` },
    }), gbEnv);
    assert.equal(rOneJson.status, 200);
    const oneJson = await rOneJson.json();
    assert.equal(oneJson.slug, 'cloudflare-workers');
    assert.equal(oneJson.title, 'Cloudflare Workers & D1');
    assert.ok(oneJson.content.startsWith('---\nkind: template'));

    const rOneRaw = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates/cloudflare-workers?format=raw', {
      headers: { Authorization: `Bearer ${gbToken}` },
    }), gbEnv);
    assert.equal(rOneRaw.status, 200);
    assert.match(rOneRaw.headers.get('Content-Type') || '', /text\/markdown/);
    assert.equal(await rOneRaw.text(), validCfGb);

    const rOneAcceptMd = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates/python-services', {
      headers: { Authorization: `Bearer ${gbToken}`, Accept: 'text/markdown' },
    }), gbEnv);
    assert.equal(rOneAcceptMd.status, 200);
    assert.match(rOneAcceptMd.headers.get('Content-Type') || '', /text\/markdown/);
    assert.equal(await rOneAcceptMd.text(), validPyGb);

    const rBroken = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates/broken-doc', {
      headers: { Authorization: `Bearer ${gbToken}` },
    }), gbEnv);
    assert.equal(rBroken.status, 404);

    const rTraversal = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates/..%2Fnorthstar', {
      headers: { Authorization: `Bearer ${gbToken}` },
    }), gbEnv);
    assert.equal(rTraversal.status, 400);

    // 3f. Admin UI route /api/guidebooks works with admin token
    const rAdminGb = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/guidebooks', {
      headers: { Authorization: `Bearer ${adminTok}` },
    }), gbEnv);
    assert.equal(rAdminGb.status, 200);
    const adminGbJson = await rAdminGb.json();
    assert.equal(adminGbJson.count, 2);
    assert.equal(adminGbJson.tokenConfigured, true);
    assert.equal(adminGbJson.endpointUrl, 'https://cc-dispatch-works.mytunnels.fyi/api/guidebook-templates');
  } finally {
    globalThis.fetch = origFetch;
    docsMod.resetDocsCache();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF
echo "Works Guidebook Templates (skill, super-docs.sh, & public Bearer-only API) tests passed!"

echo "36. Testing Hippocampus Standalone Hub Adapter (HIPPOCAMPUS_URL + HIPPOCAMPUS_TOKEN delegation, 1-hop /api/summary, & D1 fallback)..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';

const workerMod = await import('./templates/fleet-dashboard/worker.mjs');
const hippoMod = await import('./templates/fleet-dashboard/hippocampus.mjs');
const worker = workerMod.default;

assert.ok(fs.readFileSync('./scripts/deploy-dispatch.sh', 'utf8').includes('hippocampus.mjs'));
assert.ok(fs.readFileSync('./scripts/deploy-dispatch.sh', 'utf8').includes('HIPPOCAMPUS_URL'));
assert.ok(fs.readFileSync('./scripts/deploy-dispatch.sh', 'utf8').includes('HIPPOCAMPUS_TOKEN'));
assert.ok(fs.readFileSync('./scripts/works-setup-gsm.sh', 'utf8').includes('SCL_HIPPOCAMPUS_URL'));

// Verify D1 fallback when HIPPOCAMPUS_URL is unset
assert.equal(hippoMod.isHippocampusConfigured({}), false);
assert.equal(hippoMod.getHub({}).mode, 'd1');

// Spin up a real local HTTP server mimicking Hippocampus standalone container
const HIPPO_TOKEN = 'hippo_admin_live_test_token_999';
const state = {
  orders: [],
  progress: [],
  ideas: [],
  entriesTotal: 7,
  incorporatedCalls: [],
};

const hippoServer = http.createServer(async (req, res) => {
  const auth = req.headers.authorization || '';
  if (auth !== `Bearer ${HIPPO_TOKEN}`) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
  }
  const u = new URL(req.url, 'http://127.0.0.1');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  const body = raw ? JSON.parse(raw) : {};
  const send = (obj, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (req.method === 'GET' && u.pathname === '/api/summary') {
    const byWorker = {};
    for (const o of state.orders) {
      if (!byWorker[o.worker_slug]) byWorker[o.worker_slug] = { queuedCount: 0, activeCount: 0, activeOrder: null, items: [], latestProgress: null };
      if (o.status === 'queued') byWorker[o.worker_slug].queuedCount += 1;
      else if (o.status === 'claimed' || o.status === 'in_progress') {
        byWorker[o.worker_slug].activeCount += 1;
        byWorker[o.worker_slug].activeOrder = o;
      }
      byWorker[o.worker_slug].items.push(o);
    }
    return send({
      ok: true,
      retentionDays: 60,
      orderbook: {
        byWorker,
        totalQueued: state.orders.filter((o) => o.status === 'queued').length,
        totalActive: state.orders.filter((o) => o.status === 'claimed' || o.status === 'in_progress').length,
      },
      ideas: { inboxCount: state.ideas.filter((i) => i.status === 'inbox').length },
      entries: { total: state.entriesTotal, byKind: { news: 5, context: 2 } },
    });
  }

  if (req.method === 'POST' && u.pathname === '/api/orders') {
    const order = {
      id: `ord_${state.orders.length + 1}`,
      worker_slug: body.worker_slug,
      title: body.title,
      priority: body.priority ?? 2,
      status: 'queued',
      payload: body.payload || {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    state.orders.push(order);
    return send({ ok: true, created: true, deduplicated: false, order }, 201);
  }

  if (req.method === 'GET' && u.pathname === '/api/orders') {
    return send({ ok: true, count: state.orders.length, orders: state.orders });
  }

  const claimM = u.pathname.match(/^\/api\/workers\/([^/]+)\/orders\/claim$/);
  if (req.method === 'POST' && claimM) {
    const slug = claimM[1];
    const next = state.orders.find((o) => o.worker_slug === slug && o.status === 'queued') || null;
    if (next) next.status = 'claimed';
    return send({ ok: true, worker_slug: slug, order: next });
  }

  const progM = u.pathname.match(/^\/api\/workers\/([^/]+)\/progress$/);
  if (req.method === 'POST' && progM) {
    const entry = { id: state.progress.length + 1, worker_slug: progM[1], ...body, created_at: new Date().toISOString() };
    state.progress.push(entry);
    return send({ ok: true, progress: entry }, 201);
  }

  if (req.method === 'POST' && u.pathname === '/api/ideas') {
    const idea = {
      id: `idea_${state.ideas.length + 1}`,
      title: body.title,
      notes: body.notes || '',
      source: body.source || 'manual',
      status: 'inbox',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    state.ideas.push(idea);
    return send({ ok: true, created: true, deduplicated: false, idea }, 201);
  }

  if (req.method === 'GET' && u.pathname === '/api/ideas') {
    return send({
      ok: true,
      ideas: state.ideas,
      counts: { inbox: state.ideas.filter((i) => i.status === 'inbox').length, routed: state.ideas.filter((i) => i.status === 'routed').length, archived: 0, total: state.ideas.length },
    });
  }

  const routeM = u.pathname.match(/^\/api\/ideas\/([^/]+)\/route$/);
  if (req.method === 'POST' && routeM) {
    const idea = state.ideas.find((i) => i.id === routeM[1]);
    if (!idea) return send({ ok: false, error: 'Idea not found' }, 404);
    idea.status = 'routed';
    idea.routed_worker_slug = body.worker_slug;
    const order = { id: `ord_${state.orders.length + 1}`, worker_slug: body.worker_slug, title: idea.title, priority: body.priority ?? 2, status: 'queued' };
    state.orders.push(order);
    idea.routed_order_id = order.id;
    return send({ ok: true, idea, order, deduplicated: false }, 201);
  }

  if (req.method === 'POST' && u.pathname === '/api/ideas/incorporate') {
    state.incorporatedCalls.push(body);
    return send({ ok: true, updated: 1 });
  }

  return send({ ok: false, error: `Unhandled ${req.method} ${u.pathname}` }, 404);
});

await new Promise((resolve) => hippoServer.listen(0, '127.0.0.1', resolve));
const { port } = hippoServer.address();
const hippoUrl = `http://127.0.0.1:${port}`;

try {
  const baseSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const adminTok = await workerMod.deriveWorkerToken(baseSecret, 'orderbook-admin');
  const workerTok = await workerMod.deriveWorkerToken(baseSecret, 'api-core');
  const ingestTok = 'ccw_ingest_hippo_test_tok';

  // Notice DB is intentionally null! All Orders, Progress & Ideas work purely via Hippocampus!
  const env = {
    DB: null,
    CF_ACCOUNT_ID: 'acct-123',
    CF_DOMAIN: 'mytunnels.fyi',
    ORG_NAME: '2ndcortex-labs',
    CF_API_TOKEN: 'cf-tok',
    CF_ACCESS_CLIENT_ID: 'cid',
    CF_ACCESS_CLIENT_SECRET: 'csec',
    MCP_BASE_SECRET: baseSecret,
    ORDERBOOK_INGEST_TOKEN: ingestTok,
    HIPPOCAMPUS_URL: hippoUrl,
    HIPPOCAMPUS_TOKEN: HIPPO_TOKEN,
    HIPPOCAMPUS_NAMESPACE: '2ndcortex-labs',
  };

  // 1. Works ingest webhook forwards straight to Hippocampus
  const rIngOrd = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/orders/ingest', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ingestTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ worker_slug: 'api-core', title: 'External task via Hippocampus', priority: 1 }),
  }), env);
  assert.equal(rIngOrd.status, 201);
  assert.equal((await rIngOrd.json()).order.id, 'ord_1');

  // 2. Worker-scoped claim + progress go through Hippocampus
  const rClaim = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/workers/api-core/orders/claim', {
    method: 'POST',
    headers: { Authorization: `Bearer ${workerTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ claimed_by: 'super-api' }),
  }), env);
  assert.equal(rClaim.status, 200);
  assert.equal((await rClaim.json()).order.status, 'claimed');

  const rProg = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/workers/api-core/progress', {
    method: 'POST',
    headers: { Authorization: `Bearer ${workerTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ order_id: 'ord_1', phase: 'building', percent: 40, summary: 'Working via Hippocampus' }),
  }), env);
  assert.equal(rProg.status, 201);
  assert.equal(state.progress.length, 1);

  // 3. Ideas ingest + route-to-order go through Hippocampus
  const rIdea = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/ideas/ingest', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ingestTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Add webhook retries' }),
  }), env);
  assert.equal(rIdea.status, 201);
  const ideaId = (await rIdea.json()).idea.id;

  const rRoute = await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/ideas/${ideaId}/route`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ worker_slug: 'api-core', priority: 2 }),
  }), env);
  assert.equal(rRoute.status, 201);
  assert.equal((await rRoute.json()).idea.status, 'routed');

  // 4. Hub summary reflects Hippocampus live counts including entriesCount
  const hubSummary = await hippoMod.getHub(env).getSummary();
  assert.equal(hubSummary.orderbook.totalActive, 1);
  assert.equal(hubSummary.orderbook.totalQueued, 1);
  assert.equal(hubSummary.entries.total, 7);

  // 5. Dashboard HTML removes top-bar fleet-wide /monitor link, wires single-open #monitor-modal over Dashboard,
  //    wires per-Road-Project /monitor/:projectSlug + unassigned /chat/:crewSlug with X-Frame-Options: SAMEORIGIN,
  //    and reads w.telemetry.recentMessages + full w.lastMessage cleanly.
  const rHtml = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
    headers: { Authorization: `Bearer ${adminTok}` },
  }), env);
  assert.equal(rHtml.status, 200);
  assert.equal(rHtml.headers.get('X-Frame-Options'), 'DENY');
  const dashHtml = await rHtml.text();
  assert.ok(dashHtml.includes('hippocampus-pill-link'));
  assert.ok(!dashHtml.includes('💬 Chat Monitor'), 'top-bar fleet-wide Chat Monitor button must be removed');
  assert.ok(dashHtml.includes('id="monitor-modal"'));
  assert.ok(dashHtml.includes('id="monitor-modal-frame"'));
  assert.ok(dashHtml.includes('id="quick-project-modal"'));
  assert.ok(dashHtml.includes('background: #232830;'));
  assert.ok(dashHtml.includes('data-open-monitor-modal="1"'));
  assert.ok(!dashHtml.includes('card-top-pills'), 'top Chat/Terminal pill bar must be removed from crew cards');
  assert.ok(dashHtml.includes('card-head-term'), 'compact Terminal pill must sit in crew card header next to worker title');
  assert.ok(dashHtml.includes('>💬 Chats</a>'), 'project-level Monitor button must be labeled Chats');
  assert.ok(!dashHtml.includes('Open the /control page for this crew.'), 'Control button must be removed from crew cards');
  assert.ok(!dashHtml.includes("addEventListener('pointerleave', scheduleCloseDocPreview)"), 'doc preview modal must be click-to-open, not hover');
  assert.ok(dashHtml.includes('href="/monitor/\' + esc(encodeURIComponent(rp.slug))'));
  const dashScript = dashHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(dashScript, 'dashboard must include client script');
  new Function(dashScript[1]);

  assert.ok(fs.readFileSync('./scripts/deploy-dispatch.sh', 'utf8').includes('monitor-ui.mjs'));

  const rPicker = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/monitor', {
    headers: { Authorization: `Bearer ${adminTok}` },
  }), env);
  assert.equal(rPicker.status, 200);
  assert.equal(rPicker.headers.get('X-Frame-Options'), 'SAMEORIGIN');
  const pickerHtml = await rPicker.text();
  assert.ok(pickerHtml.includes('Road Project Monitors'));
  assert.ok(!pickerHtml.includes('✋ Barge All'), '/monitor picker must not render cross-project Barge All');
  const pickerScript = pickerHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(pickerScript, 'monitor picker page must include client script');
  new Function(pickerScript[1]);

  const rProjMon = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/monitor/alpha-road', {
    headers: { Authorization: `Bearer ${adminTok}` },
  }), env);
  assert.equal(rProjMon.status, 200);
  assert.equal(rProjMon.headers.get('X-Frame-Options'), 'SAMEORIGIN');
  const projMonHtml = await rProjMon.text();
  assert.ok(projMonHtml.includes('const PROJECT_SLUG = "alpha-road"'));
  assert.ok(projMonHtml.includes('tel.recentMessages'));
  assert.ok(projMonHtml.includes('w.lastMessage'));
  assert.ok(projMonHtml.includes('background: #080a0e;'));
  assert.ok(projMonHtml.includes('computeChatFeedSignature'));
  assert.ok(projMonHtml.includes('patchFeedIfChanged'));
  assert.ok(!projMonHtml.includes('col-lg-4'), 'monitor page must be max 2 columns (no col-lg-4)');
  assert.ok(projMonHtml.includes('col-md-6'));
  assert.ok(projMonHtml.includes('✋ Barge'));
  assert.ok(projMonHtml.includes('✋ Barge All'));
  assert.ok(!projMonHtml.includes('▶ Resume All'), 'Resume All must not bypass per-crew 1-hour Auto Chat warning');
  assert.ok(projMonHtml.includes('id="auto-chat-modal"'));
  assert.ok(projMonHtml.includes('advice-overlay'));
  assert.ok(projMonHtml.includes('advice-float-card'));
  assert.ok(projMonHtml.includes('data-close-advice'));
  assert.ok(projMonHtml.includes('data-copy-advice'));
  assert.ok(projMonHtml.includes('data-send-advice'));
  assert.ok(projMonHtml.includes('📋 Copy'));
  assert.ok(projMonHtml.includes('✓ Copied'));
  assert.ok(projMonHtml.includes('📨 Send'));
  assert.ok(projMonHtml.includes('💬 Chat'));
  assert.ok(projMonHtml.includes('🧭 Advised'));
  assert.ok(projMonHtml.includes('⚡ Auto'));
  const projMonScript = projMonHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(projMonScript, 'project monitor page must include client script');
  new Function(projMonScript[1]);

  const rChat = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/chat/solo-crew', {
    headers: { Authorization: `Bearer ${adminTok}` },
  }), env);
  assert.equal(rChat.status, 200);
  assert.equal(rChat.headers.get('X-Frame-Options'), 'SAMEORIGIN');
  const chatHtml = await rChat.text();
  assert.ok(chatHtml.includes('const CREW_SLUG = "solo-crew"'));
  assert.ok(chatHtml.includes('Unassigned Crew · Direct Chat'));
  assert.ok(chatHtml.includes('tel.recentMessages'));
  assert.ok(chatHtml.includes('w.lastMessage'));
  assert.ok(!chatHtml.includes('✋ Barge'), 'unassigned crew chat must not render Super Barge controls');
  assert.ok(chatHtml.includes('/prompt'));
  const chatScript = chatHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(chatScript, 'unassigned chat page must include client script');
  new Function(chatScript[1]);
} finally {
  await new Promise((resolve) => hippoServer.close(resolve));
}
NODE_EOF
echo "Hippocampus Standalone Hub Adapter tests passed!"

echo "37. Testing 3 Chat Modes (Chat / Advised Chat / 1h Auto Chat with ToS ack + auto-expiry) & Super Advice API..."
node --input-type=module <<'NODE_EOF'
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const workerMod = await import('./templates/fleet-dashboard/worker.mjs');
const worker = workerMod.default;
const orchCtrl = await import('./templates/railway-worker/orchestration-control.mjs');

assert.ok(fs.existsSync('./scripts/super-advice.sh'));
assert.ok(fs.readFileSync('./scripts/sync-cc-super.sh', 'utf8').includes('super-advice.sh'));
assert.ok(fs.readFileSync('./.agents/skills/cc-super-drive/SKILL.md', 'utf8').includes('super-advice.sh'));

// Minimal D1 adapter over node:sqlite
function makeD1(sqlite) {
  return {
    prepare(sql) {
      return {
        _params: [],
        bind(...args) { this._params = args; return this; },
        async first() { return sqlite.prepare(sql).get(...this._params) || null; },
        async all() { return { results: sqlite.prepare(sql).all(...this._params) }; },
        async run() { return sqlite.prepare(sql).run(...this._params); },
      };
    },
  };
}

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8'));
const db = makeD1(sqlite);

const baseSecret = 'chat-modes-test-secret';
const adminTok = await workerMod.deriveWorkerToken(baseSecret, 'orderbook-admin');
const crewTok = await workerMod.deriveWorkerToken(baseSecret, 'api-core');
const env = { DB: db, MCP_BASE_SECRET: baseSecret, ORG_NAME: 'test-works' };

// 1. Default mode is advised
const rDef = await worker.fetch(new Request('https://cc-dispatch-works.example/api/workers/api-core/chat-mode', {
  headers: { Authorization: `Bearer ${crewTok}` },
}), env);
assert.equal(rDef.status, 200);
const defData = await rDef.json();
assert.equal(defData.chatMode.mode, 'advised');

// 2. Auto Chat rejects without explicit acknowledgment
const rNoAck = await worker.fetch(new Request('https://cc-dispatch-works.example/api/workers/api-core/chat-mode', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ mode: 'auto', acknowledged: false }),
}), env);
assert.equal(rNoAck.status, 400);

// 3. Auto Chat succeeds with acknowledgment and sets ~60m expiry
const rAuto = await worker.fetch(new Request('https://cc-dispatch-works.example/api/workers/api-core/chat-mode', {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ mode: 'auto', acknowledged: true }),
}), env);
assert.equal(rAuto.status, 200);
const autoData = await rAuto.json();
assert.equal(autoData.chatMode.mode, 'auto');
assert.ok(autoData.chatMode.autoRemainingSec >= 3550 && autoData.chatMode.autoRemainingSec <= 3600);

// 4. Force expiry in D1 -> GET /chat-mode auto-reverts to advised
sqlite.prepare("UPDATE crew_chat_modes SET auto_expires_at = '2020-01-01T00:00:00.000Z' WHERE worker_slug = 'api-core'").run();
const rExp = await worker.fetch(new Request('https://cc-dispatch-works.example/api/workers/api-core/chat-mode', {
  headers: { Authorization: `Bearer ${crewTok}` },
}), env);
assert.equal(rExp.status, 200);
const expData = await rExp.json();
assert.equal(expData.chatMode.mode, 'advised');
assert.equal(expData.chatMode.autoExpiresAt, '');

// 5. Super posts advice card with crew bearer token; Operator lists & dismisses it
const rAdv = await worker.fetch(new Request('https://cc-dispatch-works.example/api/workers/api-core/advice', {
  method: 'POST',
  headers: { Authorization: `Bearer ${crewTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    judgement: 'Missing auth mock in unit test; fix before continuing.',
    suggested_prompt: 'Fix the token mock in tests/auth.spec.ts and re-run npm test.',
    author: 'Super',
  }),
}), env);
assert.equal(rAdv.status, 201);
const advJson = await rAdv.json();
assert.ok(advJson.advice.id.startsWith('adv_'));
assert.equal(advJson.advice.judgement, 'Missing auth mock in unit test; fix before continuing.');

const rList = await worker.fetch(new Request('https://cc-dispatch-works.example/api/workers/api-core/advice', {
  headers: { Authorization: `Bearer ${adminTok}` },
}), env);
assert.equal(rList.status, 200);
assert.equal((await rList.json()).count, 1);

const rDis = await worker.fetch(new Request(`https://cc-dispatch-works.example/api/workers/api-core/advice/${advJson.advice.id}/dismiss`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
  body: '{}',
}), env);
assert.equal(rDis.status, 200);
assert.equal((await rDis.json()).advice.status, 'dismissed');

// 6. Container-level fail-safe auto-expiry in orchestration-control.mjs
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-exp-test-'));
const lockFile = path.join(tmpDir, 'lock.json');
const stateFile = path.join(tmpDir, 'state.json');
const fbFile = path.join(tmpDir, 'fb.json');
try {
  orchCtrl.setOrchestrationPaused(false, {
    source: 'auto-chat-mode',
    autoExpiresAt: '2020-01-01T00:00:00.000Z',
    lockFile,
    stateFile,
    feedbackFile: fbFile,
  });
  const lockAfter = orchCtrl.readOrchestrationLock(lockFile);
  assert.equal(lockAfter.paused, true);
  assert.equal(lockAfter.pausedReason, 'auto-chat-expired');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 7. Worker /super-status and /supers creation API + gateway /control Super awareness & proxy
const obMod = await import('./templates/fleet-dashboard/orderbook.mjs');
await obMod.upsertRoadProject(db, { slug: 'demo-road', name: 'Demo Road', status: 'active' });
await obMod.assignCrewToRoadProject(db, { crewSlug: 'api-core', projectSlug: 'demo-road', crewType: 'roadwork' });

const rSupBefore = await worker.fetch(new Request('https://cc-dispatch-works.example/api/workers/api-core/super-status', {
  headers: { Authorization: `Bearer ${crewTok}` },
}), env);
assert.equal(rSupBefore.status, 200);
const supBefore = await rSupBefore.json();
assert.equal(supBefore.project_slug, 'demo-road');
assert.equal(supBefore.hasSuper, false);
assert.equal(supBefore.activeSuperCount, 0);

const rSupCreate = await worker.fetch(new Request('https://cc-dispatch-works.example/api/workers/api-core/supers', {
  method: 'POST',
  headers: { Authorization: `Bearer ${crewTok}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ label: 'Primary Super', machine: 'same' }),
}), env);
assert.equal(rSupCreate.status, 201);
const supCreated = await rSupCreate.json();
assert.equal(supCreated.hasSuper, true);
assert.equal(supCreated.activeSuperCount, 1);
assert.ok(supCreated.kickoffPrompt.includes('Crew "api-core" in Project "demo-road"'));
assert.ok(supCreated.kickoffPrompt.includes(supCreated.super.id));

const rSupAfter = await worker.fetch(new Request('https://cc-dispatch-works.example/api/workers/api-core/super-status', {
  headers: { Authorization: `Bearer ${crewTok}` },
}), env);
assert.equal(rSupAfter.status, 200);
const supAfter = await rSupAfter.json();
assert.equal(supAfter.hasSuper, true);
assert.equal(supAfter.activeSuperCount, 1);

// Verify gateway /control page syntax + /control/super-status & /control/supers proxy
const http = await import('node:http');
const mockDispatch = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');
  const fullUrl = new URL(req.url, 'https://cc-dispatch-works.example');
  const wReq = new Request(fullUrl.toString(), {
    method: req.method,
    headers: req.headers,
    body: req.method === 'POST' ? body : undefined,
  });
  const wRes = await worker.fetch(wReq, env);
  res.writeHead(wRes.status, { 'Content-Type': 'application/json' });
  res.end(await wRes.text());
});
await new Promise((r) => mockDispatch.listen(0, '127.0.0.1', r));
const mockDispatchUrl = `http://127.0.0.1:${mockDispatch.address().port}`;

process.env.PROJECT_SLUG = 'api-core';
process.env.MCP_BEARER_TOKEN = crewTok;
process.env.DISPATCH_URL = mockDispatchUrl;
const gwMod = await import('./templates/railway-worker/gateway.mjs');
const gwServer = gwMod.server;
await new Promise((r) => gwServer.listen(0, '127.0.0.1', r));
const gwBase = `http://127.0.0.1:${gwServer.address().port}`;
try {
  const ctrlRes = await fetch(`${gwBase}/control`, { headers: { 'cf-access-jwt-assertion': 'fake-jwt' } });
  assert.equal(ctrlRes.status, 200);
  const ctrlHtml = await ctrlRes.text();
  assert.ok(ctrlHtml.includes('id="create-super-form"'));
  assert.ok(ctrlHtml.includes('/control/super-status'));
  assert.ok(ctrlHtml.includes('/control/supers'));
  assert.ok(ctrlHtml.includes('📋 Copy Super Prompt'));
  const ctrlScript = ctrlHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(ctrlScript, '/control must include client script');
  new Function(ctrlScript[1]);

  const stProxyRes = await fetch(`${gwBase}/control/super-status`, {
    headers: { 'cf-access-jwt-assertion': 'fake-jwt', 'X-Requested-With': 'fetch' },
  });
  assert.equal(stProxyRes.status, 200);
  const stProxy = await stProxyRes.json();
  assert.equal(stProxy.hasSuper, true);
  assert.equal(stProxy.project_slug, 'demo-road');

  const crProxyRes = await fetch(`${gwBase}/control/supers`, {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': 'fake-jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Night Shift', machine: 'other' }),
  });
  assert.equal(crProxyRes.status, 201);
  const crProxy = await crProxyRes.json();
  assert.equal(crProxy.activeSuperCount, 1);
  assert.ok(crProxy.kickoffPrompt.includes('super-preflight.sh'));
} finally {
  delete process.env.DISPATCH_URL;
  await new Promise((r) => gwServer.close(r));
  await new Promise((r) => mockDispatch.close(r));
}
NODE_EOF
echo "3 Chat Modes & Super Advice tests passed!"

echo "38. Testing Automatic Nexus Repo Creation (Roadwork Crews, Idempotency, Legacy D1 Migration, UI & Deploy Sync)..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const docsMod = await import('./templates/fleet-dashboard/docs.mjs');
const obMod = await import('./templates/fleet-dashboard/orderbook.mjs');
const workerMod = await import('./templates/fleet-dashboard/worker.mjs');
const worker = workerMod.default;

// 1. resolveGitHubOwner & hasGitHubAdminToken
assert.equal(docsMod.resolveGitHubOwner({ SUPER_DOCS_REPO: '2ndcortex-labs/super-docs', ORG_NAME: 'other' }), '2ndcortex-labs');
assert.equal(docsMod.resolveGitHubOwner({ GITHUB_ORG: 'explicit-org', SUPER_DOCS_REPO: '2ndcortex-labs/super-docs' }), 'explicit-org');
assert.equal(docsMod.resolveGitHubOwner({ ORG_NAME: 'fallback-org' }), 'fallback-org');
assert.equal(docsMod.hasGitHubAdminToken({}), false);
assert.equal(docsMod.hasGitHubAdminToken({ GITHUB_ADMIN_TOKEN: 'ghp_test123' }), true);

// 2. Graceful skip when GITHUB_ADMIN_TOKEN is unset
const skipped = await docsMod.ensureNexusRepo({ ORG_NAME: '2ndcortex-labs' }, 'alpha-crew');
assert.equal(skipped.ok, false);
assert.equal(skipped.skipped, true);
assert.ok(skipped.reason.includes('GITHUB_ADMIN_TOKEN'));

// 3. Create new private repo with auto_init: true via /orgs/<owner>/repos
const calls = [];
const mockFetchCreate = async (url, init = {}) => {
  calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
  if (init.method === 'GET' && url.endsWith('/repos/2ndcortex-labs/nexus-alpha-crew')) {
    return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  }
  if (init.method === 'POST' && url.endsWith('/orgs/2ndcortex-labs/repos')) {
    const body = JSON.parse(init.body);
    assert.equal(body.name, 'nexus-alpha-crew');
    assert.equal(body.private, true);
    assert.equal(body.auto_init, true);
    return new Response(JSON.stringify({
      full_name: '2ndcortex-labs/nexus-alpha-crew',
      html_url: 'https://github.com/2ndcortex-labs/nexus-alpha-crew',
      clone_url: 'https://github.com/2ndcortex-labs/nexus-alpha-crew.git',
      private: true,
      default_branch: 'main',
    }), { status: 201 });
  }
  return new Response('{}', { status: 500 });
};
const created = await docsMod.ensureNexusRepo(
  { GITHUB_ADMIN_TOKEN: 'ghp_test', SUPER_DOCS_REPO: '2ndcortex-labs/super-docs' },
  'alpha-crew',
  { projectSlug: 'demo-road', fetchImpl: mockFetchCreate }
);
assert.equal(created.ok, true);
assert.equal(created.created, true);
assert.equal(created.reused, false);
assert.equal(created.fullName, '2ndcortex-labs/nexus-alpha-crew');
assert.equal(created.htmlUrl, 'https://github.com/2ndcortex-labs/nexus-alpha-crew');
assert.equal(created.private, true);
assert.equal(calls.length, 2);

// 4. Idempotent reuse when repo already exists (200 on GET)
const reused = await docsMod.ensureNexusRepo(
  { GITHUB_ADMIN_TOKEN: 'ghp_test', SUPER_DOCS_REPO: '2ndcortex-labs/super-docs' },
  'alpha-crew',
  {
    fetchImpl: async (url, init = {}) => {
      assert.equal(init.method, 'GET');
      return new Response(JSON.stringify({
        full_name: '2ndcortex-labs/nexus-alpha-crew',
        html_url: 'https://github.com/2ndcortex-labs/nexus-alpha-crew',
        clone_url: 'https://github.com/2ndcortex-labs/nexus-alpha-crew.git',
        private: true,
        default_branch: 'main',
      }), { status: 200 });
    },
  }
);
assert.equal(reused.ok, true);
assert.equal(reused.created, false);
assert.equal(reused.reused, true);

// 5. Personal account fallback (/orgs -> 404, fallback to /user/repos -> 201)
let userReposHit = false;
const personal = await docsMod.ensureNexusRepo(
  { GITHUB_ADMIN_TOKEN: 'ghp_test', ORG_NAME: 'solo-dev' },
  'beta-crew',
  {
    fetchImpl: async (url, init = {}) => {
      if (init.method === 'GET') return new Response('{}', { status: 404 });
      if (url.endsWith('/orgs/solo-dev/repos')) return new Response('{}', { status: 404 });
      if (url.endsWith('/user/repos')) {
        userReposHit = true;
        return new Response(JSON.stringify({
          full_name: 'solo-dev/nexus-beta-crew',
          html_url: 'https://github.com/solo-dev/nexus-beta-crew',
          clone_url: 'https://github.com/solo-dev/nexus-beta-crew.git',
          private: true,
          default_branch: 'main',
        }), { status: 201 });
      }
      return new Response('{}', { status: 500 });
    },
  }
);
assert.equal(userReposHit, true);
assert.equal(personal.ok, true);
assert.equal(personal.created, true);

// 6. Legacy D1 project_crews table without nexus_repo_url auto-migrates idempotently
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`
  CREATE TABLE road_projects (
    slug TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    brief TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    super_docs_ready INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT 'operator',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE project_supers (
    id TEXT PRIMARY KEY,
    project_slug TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    machine TEXT NOT NULL DEFAULT 'same',
    status TEXT NOT NULL DEFAULT 'active',
    created_by TEXT NOT NULL DEFAULT 'operator',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE project_crews (
    slug TEXT PRIMARY KEY,
    project_slug TEXT NOT NULL,
    crew_type TEXT NOT NULL DEFAULT 'roadwork',
    plane_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);
const db = {
  prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...args) { bound = args; return stmt; },
      async first() { return sqlite.prepare(sql).get(...bound) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...bound) }; },
      async run() {
        const info = sqlite.prepare(sql).run(...bound);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
    return stmt;
  },
};
await obMod.upsertRoadProject(db, { slug: 'road-1', name: 'Road 1', status: 'active' });
const crew1 = await obMod.assignCrewToRoadProject(db, {
  crewSlug: 'alpha-crew',
  projectSlug: 'road-1',
  crewType: 'roadwork',
  nexusRepoUrl: 'https://github.com/2ndcortex-labs/nexus-alpha-crew',
});
assert.equal(crew1.nexus_repo_url, 'https://github.com/2ndcortex-labs/nexus-alpha-crew');
// Re-assigning without nexusRepoUrl preserves existing URL
const crew1Again = await obMod.assignCrewToRoadProject(db, {
  crewSlug: 'alpha-crew',
  projectSlug: 'road-1',
  crewType: 'roadwork',
});
assert.equal(crew1Again.nexus_repo_url, 'https://github.com/2ndcortex-labs/nexus-alpha-crew');
const crewMap = await obMod.getCrewProjectMap(db);
assert.equal(crewMap['alpha-crew'].nexus_repo_url, 'https://github.com/2ndcortex-labs/nexus-alpha-crew');

// 7. Dashboard HTML contains nexus auto-create checkbox & valid client JS
const dashRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
  headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
}), {
  CF_DOMAIN: 'mytunnels.fyi',
  ORG_NAME: '2ndcortex-labs',
  SUPER_DOCS_REPO: '2ndcortex-labs/super-docs',
  GITHUB_ADMIN_TOKEN: 'ghp_test',
});
assert.equal(dashRes.status, 200);
const dashHtml = await dashRes.text();
assert.ok(dashHtml.includes('id="nw-create-nexus"'));
assert.ok(dashHtml.includes('id="nw-nexus-wrap"'));
assert.ok(dashHtml.includes('"nexusAutoCreateEnabled":true'));
assert.ok(dashHtml.includes('"githubOwner":"2ndcortex-labs"'));
const dashScript = dashHtml.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(dashScript, 'Dashboard must include client script');
new Function(dashScript[1]);

// 8. deploy-dispatch.sh syncs GITHUB_ADMIN_TOKEN from SCL_GITHUB_ADMIN_TOKEN
const deploySh = fs.readFileSync('./scripts/deploy-dispatch.sh', 'utf8');
assert.ok(deploySh.includes('SCL_GITHUB_ADMIN_TOKEN'));
assert.ok(deploySh.includes('payload.GITHUB_ADMIN_TOKEN = ghAdminTok'));
NODE_EOF
echo "Automatic Nexus Repo Creation tests passed!"

echo "39. Testing Target/Reference Repo Pool, AES-256-GCM FGT Vault, Shared-Repo Branch Guard, & Container URL-Scoped Git Auth..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const schemaSql = fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8');
const docsMod = await import('./templates/fleet-dashboard/docs.mjs');
const obMod = await import('./templates/fleet-dashboard/orderbook.mjs');
const workerMod = await import('./templates/fleet-dashboard/worker.mjs');
const crewReposMod = await import('./templates/railway-worker/crew-repos.mjs');
const crewSecretsMod = await import('./templates/railway-worker/crew-secrets.mjs');
const worker = workerMod.default;

// 1. parseGitHubRepoInput
const p1 = docsMod.parseGitHubRepoInput('https://github.com/2ndcortex-labs/acme-app.git');
assert.equal(p1.fullName, '2ndcortex-labs/acme-app');
assert.equal(p1.htmlUrl, 'https://github.com/2ndcortex-labs/acme-app');
assert.equal(p1.cloneUrl, 'https://github.com/2ndcortex-labs/acme-app.git');
const p2 = docsMod.parseGitHubRepoInput('acme-app', '2ndcortex-labs');
assert.equal(p2.fullName, '2ndcortex-labs/acme-app');
assert.equal(docsMod.parseGitHubRepoInput('../bad/repo'), null);

// 2. AES-256-GCM FGT Vault encryption & decryption
const vaultSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const rawRw = 'github_pat_11DEMO_RW_SECRET_VALUE_ABC';
const rawRo = 'github_pat_11DEMO_RO_SECRET_VALUE_XYZ';
const enc1 = await obMod.encryptVaultToken(vaultSecret, rawRw);
const enc2 = await obMod.encryptVaultToken(vaultSecret, rawRw);
assert.ok(enc1.startsWith('v1:'));
assert.notEqual(enc1, enc2, 'random IV must produce distinct ciphertexts');
assert.ok(!enc1.includes(rawRw), 'ciphertext must never contain plaintext');
assert.equal(await obMod.decryptVaultToken(vaultSecret, enc1), rawRw);
await assert.rejects(() => obMod.decryptVaultToken('wrong-secret-key-0000000000000000', enc1));

// 3. Real SQLite D1 test for Road Project Repo Pool + Crew Seats + Shared-Target Guard
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(schemaSql);
const db = {
  prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...args) { bound = args; return stmt; },
      async first() { return sqlite.prepare(sql).get(...bound) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...bound) }; },
      async run() {
        const info = sqlite.prepare(sql).run(...bound);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
    return stmt;
  },
};

const env = {
  DB: db,
  CF_DOMAIN: 'mytunnels.fyi',
  ORG_NAME: '2ndcortex-labs',
  SUPER_DOCS_REPO: '2ndcortex-labs/super-docs',
  MCP_BASE_SECRET: vaultSecret,
  CF_ACCESS_CLIENT_ID: 'cid',
  CF_ACCESS_CLIENT_SECRET: 'csec',
  GITHUB_ADMIN_TOKEN: 'ghp_admin_test',
};

const adminHeaders = {
  'Cf-Access-Jwt-Assertion': 'fake-jwt',
  'X-Requested-With': 'fetch',
  'Content-Type': 'application/json',
};

// Create Road Project
await obMod.upsertRoadProject(db, { slug: 'demo-road', name: 'Demo Road', status: 'active' });

// Add repo with encrypted R/W + RO FGTs
const addRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/demo-road/repos', {
  method: 'POST',
  headers: adminHeaders,
  body: JSON.stringify({
    repo: 'https://github.com/2ndcortex-labs/acme-app',
    defaultBranch: 'main',
    rwToken: rawRw,
    roToken: rawRo,
  }),
}), env);
assert.equal(addRes.status, 201);
const addData = await addRes.json();
assert.equal(addData.ok, true);
assert.equal(addData.repo.full_name, '2ndcortex-labs/acme-app');
assert.equal(addData.repo.hasRwToken, true);
assert.equal(addData.repo.hasRoToken, true);
assert.equal(addData.repo.suggestedRwTokenName, 'ccw-demo-road-acme-app-rw');
assert.equal(addData.repo.suggestedRoTokenName, 'ccw-demo-road-acme-app-ro');
const addJsonText = JSON.stringify(addData);
assert.ok(!addJsonText.includes(rawRw), 'API must never return raw R/W token');
assert.ok(!addJsonText.includes(rawRo), 'API must never return raw RO token');

// Confirm D1 stores only ciphertext, never plaintext
const dbRow = sqlite.prepare('SELECT rw_token_enc, ro_token_enc FROM project_repos WHERE id = ?').get(addData.repo.id);
assert.ok(dbRow.rw_token_enc.startsWith('v1:') && !dbRow.rw_token_enc.includes(rawRw));
assert.ok(dbRow.ro_token_enc.startsWith('v1:') && !dbRow.ro_token_enc.includes(rawRo));

// Attach crew-a (Target) and crew-b (Shared Target -> auto branch prefix crew/crew-b/) and crew-c (Reference -> receives RO token!)
const origFetch = globalThis.fetch;
const syncPayloads = [];
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (s.endsWith('/repos/sync')) {
    const parsed = JSON.parse(init.body);
    syncPayloads.push({ url: s, body: parsed });
    return new Response(JSON.stringify({
      ok: true,
      results: (parsed.repos || []).map((r) => ({
        repoId: r.repoId,
        fullName: r.fullName,
        role: r.role,
        status: 'cloned',
        error: '',
      })),
      revokedCount: (parsed.revoke || []).length,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return origFetch(url, init);
};

try {
  const seatARes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/crews/crew-a/repos', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ repoId: addData.repo.id, role: 'target', scopePaths: 'apps/web/**' }),
  }), env);
  assert.equal(seatARes.status, 200);
  const seatAData = await seatARes.json();
  assert.equal(seatAData.seat.role, 'target');
  assert.equal(seatAData.seat.last_sync_status, 'cloned');
  assert.equal(syncPayloads[0].body.repos[0].token, rawRw, 'Target seat must receive decrypted R/W FGT');

  const seatBRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/crews/crew-b/repos', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ repoId: addData.repo.id, role: 'target', scopePaths: 'services/api/**' }),
  }), env);
  assert.equal(seatBRes.status, 200);
  const seatBData = await seatBRes.json();
  assert.equal(seatBData.seat.branch_prefix, 'crew/crew-b/', 'Shared Target seat must auto-default crew/<slug>/ branch prefix');

  const seatCRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/crews/crew-c/repos', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ repoId: addData.repo.id, role: 'reference' }),
  }), env);
  assert.equal(seatCRes.status, 200);
  assert.equal(syncPayloads[2].body.repos[0].token, rawRo, 'Reference seat must receive decrypted RO FGT (not R/W)');

  // Rotate RO token -> pushes rotated RO token to crew-c
  const newRo = 'github_pat_11DEMO_RO_ROTATED_999';
  const rotRes = await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/projects/demo-road/repos/${addData.repo.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({ roToken: newRo, syncAttachedCrews: true }),
  }), env);
  assert.equal(rotRes.status, 200);
  const rotData = await rotRes.json();
  assert.equal(rotData.crewSyncs.length, 3);
  const crewCSync = syncPayloads.find((p) => p.url.includes('crew-c') && p.body.repos[0].token === newRo);
  assert.ok(crewCSync, 'Rotated RO FGT must push to Reference crew');

  // Detach crew-c -> sends revoke payload
  const detRes = await worker.fetch(new Request(`https://cc-dispatch-works.mytunnels.fyi/api/crews/crew-c/repos/${addData.repo.id}`, {
    method: 'DELETE',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'X-Requested-With': 'fetch' },
  }), env);
  assert.equal(detRes.status, 200);
  const lastRev = syncPayloads[syncPayloads.length - 1];
  assert.ok(lastRev.url.includes('crew-c'));
  assert.equal(lastRev.body.repos.length, 0, 'Detaching must not re-sync other seats');
  assert.equal(lastRev.body.revoke.length, 1);
  assert.equal(lastRev.body.revoke[0].secretKey, addData.repo.secretKey);
} finally {
  globalThis.fetch = origFetch;
}

// 4. Container-side crew-repos.mjs: URL-scoped git cred helper, RO push guard, & revocation
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-crew-repos-test-'));
try {
  const wsDir = path.join(tmpRoot, 'workspace');
  const cfgDir = path.join(wsDir, '.config');
  const secretsFile = path.join(cfgDir, 'crew-secrets.env');
  const gitConfigFile = path.join(cfgDir, 'git', 'config');
  fs.mkdirSync(wsDir, { recursive: true });

  // Pre-seed a local git repo to test present + RO pushurl guard without hitting external network
  const repoDir = path.join(wsDir, 'acme-app');
  fs.mkdirSync(repoDir, { recursive: true });
  spawnSync('git', ['init', '-b', 'main', repoDir], { encoding: 'utf8' });
  spawnSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/2ndcortex-labs/acme-app.git'], { encoding: 'utf8' });

  const syncRes = crewReposMod.syncCrewRepos({
    repos: [{
      repoId: 'repo_test1',
      fullName: '2ndcortex-labs/acme-app',
      cloneUrl: 'https://github.com/2ndcortex-labs/acme-app.git',
      role: 'reference',
      mountDir: 'acme-app',
      secretKey: 'GH_REPO_TOKEN_2NDCORTEX_LABS_ACME_APP',
      token: rawRo,
    }],
    autoClone: true,
  }, {
    workspaceDir: wsDir,
    configDir: cfgDir,
    secretsFile,
    gitConfigFile,
    skipTmux: true,
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.results[0].status, 'present');
  assert.equal(syncRes.results[0].hasToken, true);

  // Manifest must NOT contain raw token
  const manifestText = fs.readFileSync(path.join(cfgDir, 'crew-repos.json'), 'utf8');
  assert.ok(!manifestText.includes(rawRo), 'crew-repos.json manifest must never contain raw tokens');

  // Invoke the 0700 URL-scoped git credential helper directly
  const helperPath = path.join(cfgDir, 'git-repo-cred-helper.mjs');
  const helperOut = spawnSync(process.execPath, [helperPath, 'get'], {
    input: 'protocol=https\nhost=github.com\npath=2ndcortex-labs/acme-app.git\n\n',
    encoding: 'utf8',
  });
  assert.equal(helperOut.status, 0);
  assert.ok(helperOut.stdout.includes('username=x-access-token'));
  assert.ok(helperOut.stdout.includes(`password=${rawRo}`));

  // Reference role must set local pushurl guard
  const pushUrl = spawnSync('git', ['-C', repoDir, 'config', '--get', 'remote.origin.pushurl'], { encoding: 'utf8' });
  assert.equal(pushUrl.stdout.trim(), 'DISABLED_REFERENCE_REPO_READ_ONLY');

  // Git global config must have useHttpPath=true and URL-scoped helper
  const gitCfgText = fs.readFileSync(gitConfigFile, 'utf8');
  assert.ok(gitCfgText.includes('useHttpPath = true'));
  assert.ok(gitCfgText.includes('https://github.com/2ndcortex-labs/acme-app'));

  // Revoke removes secret key, manifest entry, and git URL helper
  const revRes = crewReposMod.syncCrewRepos({
    repos: [],
    revoke: [{
      fullName: '2ndcortex-labs/acme-app',
      secretKey: 'GH_REPO_TOKEN_2NDCORTEX_LABS_ACME_APP',
    }],
    autoClone: false,
  }, {
    workspaceDir: wsDir,
    configDir: cfgDir,
    secretsFile,
    gitConfigFile,
    skipTmux: true,
  });
  assert.equal(revRes.revokedCount, 1);
  assert.equal(crewSecretsMod.readCrewSecretsStatus(secretsFile).keys.includes('GH_REPO_TOKEN_2NDCORTEX_LABS_ACME_APP'), false);
  const helperAfter = spawnSync(process.execPath, [helperPath, 'get'], {
    input: 'protocol=https\nhost=github.com\npath=2ndcortex-labs/acme-app.git\n\n',
    encoding: 'utf8',
  });
  assert.equal(helperAfter.stdout.trim(), '', 'Revoked repo must not return credentials');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// 5. Dashboard HTML includes split #rp-repos-modal (project admin) + #crew-repos-modal (crew assignment), GitHub FGT link/flow guide, and valid client JS
const dashRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
  headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
}), env);
assert.equal(dashRes.status, 200);
const dashHtml = await dashRes.text();
assert.ok(dashHtml.includes('id="rp-repos-modal"'));
assert.ok(dashHtml.includes('id="crew-repos-modal"'));
assert.ok(dashHtml.includes('data-crew-repos='));
assert.ok(dashHtml.includes('https://github.com/settings/personal-access-tokens/new'));
assert.ok(dashHtml.includes('id="rpr-rw-name-preview"'));
assert.ok(dashHtml.includes('id="rpr-ro-name-preview"'));
assert.ok(dashHtml.includes('id="nw-repos-wrap"'));
const dashScript = dashHtml.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(dashScript, 'Dashboard must include client script');
new Function(dashScript[1]);
NODE_EOF
echo "Target/Reference Repo Pool & Encrypted FGT Vault tests passed!"

echo "40. Testing Multi-Account Claude Identity, Grouped Top Bar, Per-Crew Usage Strip, & Conditional Fable Bar..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ocMod = await import('./templates/railway-worker/orchestration-control.mjs');
const workerMod = await import('./templates/fleet-dashboard/worker.mjs');
const worker = workerMod.default;

// 1. detectWorkerBilling reads non-secret account identity (email + tier) and NEVER leaks OAuth tokens
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-acct-id-'));
try {
  fs.writeFileSync(path.join(tmpDir, '.claude.json'), JSON.stringify({
    oauthAccount: {
      accountUuid: 'acct-1111-2222-3333',
      emailAddress: 'don@acme.com',
      organizationName: 'Acme Corp',
    },
  }));
  fs.writeFileSync(path.join(tmpDir, '.credentials.json'), JSON.stringify({
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-SUPER-SECRET-TOKEN',
      refreshToken: 'sk-ant-ort01-SUPER-SECRET-REFRESH',
      subscriptionType: 'max',
      rateLimitTier: 'default_claude_max_20x',
    },
  }));
  const bil = ocMod.detectWorkerBilling({}, tmpDir);
  assert.equal(bil.mode, 'interactive');
  assert.equal(bil.account.email, 'don@acme.com');
  assert.equal(bil.account.label, 'don@acme.com');
  assert.equal(bil.account.tier, 'Max 20x');
  assert.equal(bil.account.id, 'claude:acct-1111-2222-3333');
  const serialized = JSON.stringify(bil);
  assert.ok(!serialized.includes('SUPER-SECRET'), 'detectWorkerBilling must never leak tokens');

  // API key mode exposes only 4-char suffix, never full key
  const apiBil = ocMod.detectWorkerBilling({ ANTHROPIC_API_KEY: 'sk-ant-api03-very-secret-key-9876' }, tmpDir);
  assert.equal(apiBil.mode, 'anthropic-api');
  assert.ok(apiBil.account.label.includes('9876'));
  assert.ok(!JSON.stringify(apiBil).includes('very-secret-key'));
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 2. /api/fleet groups multiple Claude accounts cleanly into fleetPlan.claudeAccounts
const origFetch = globalThis.fetch;
const baseSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.includes('/cfd_tunnel')) {
    return new Response(JSON.stringify({
      success: true,
      result: [
        { id: 't1', name: 'rw-crew-a', status: 'healthy' },
        { id: 't2', name: 'rw-crew-b', status: 'healthy' },
        { id: 't3', name: 'rw-crew-c', status: 'healthy' },
      ],
    }), { status: 200 });
  }
  if (s.endsWith('/health')) return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  if (s.endsWith('/github-auth/status')) return new Response(JSON.stringify({ connected: true, account: 'bot' }), { status: 200 });
  if (s.includes('crew-a.mytunnels.fyi/orchestration/status')) {
    return new Response(JSON.stringify({
      state: 'idle',
      billing: { mode: 'interactive', isApiBilled: false, account: { id: 'claude:acct-a', label: 'don@acme.com', email: 'don@acme.com', tier: 'Max 20x' } },
      telemetry: { claude: { model: 'Fable 5.2', planUsage: { fiveHourPct: 12, sevenDayPct: 44, fableSevenDayPct: null, updatedAt: '2026-12-08T15:00:00Z' } } },
    }), { status: 200 });
  }
  if (s.includes('crew-b.mytunnels.fyi/orchestration/status')) {
    return new Response(JSON.stringify({
      state: 'idle',
      billing: { mode: 'interactive', isApiBilled: false, account: { id: 'claude:acct-a', label: 'don@acme.com', email: 'don@acme.com', tier: 'Max 20x' } },
      telemetry: { claude: { model: 'Sonnet 4', planUsage: { fiveHourPct: 18, sevenDayPct: 45, fableSevenDayPct: null, updatedAt: '2026-12-08T15:05:00Z' } } },
    }), { status: 200 });
  }
  if (s.includes('crew-c.mytunnels.fyi/orchestration/status')) {
    return new Response(JSON.stringify({
      state: 'idle',
      billing: { mode: 'interactive', isApiBilled: false, account: { id: 'claude:acct-b', label: 'ops@acme.com', email: 'ops@acme.com', tier: 'Pro' } },
      telemetry: { claude: { model: 'Sonnet 4', planUsage: { fiveHourPct: 62, sevenDayPct: 71, fableSevenDayPct: null, updatedAt: '2026-12-08T15:03:00Z' } } },
    }), { status: 200 });
  }
  return new Response('{}', { status: 404 });
};
try {
  const fleetRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/fleet', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'X-Requested-With': 'fetch' },
  }), {
    CF_ACCOUNT_ID: 'acct-123',
    CF_DOMAIN: 'mytunnels.fyi',
    ORG_NAME: '2ndcortex-labs',
    CF_API_TOKEN: 'cf-tok',
    CF_ACCESS_CLIENT_ID: 'cid',
    CF_ACCESS_CLIENT_SECRET: 'csec',
    MCP_BASE_SECRET: baseSecret,
  });
  assert.equal(fleetRes.status, 200);
  const fleet = await fleetRes.json();
  assert.equal(fleet.fleetPlan.claudeAccounts.length, 2, 'Two distinct Claude accounts must produce 2 grouped entries');
  const acctDon = fleet.fleetPlan.claudeAccounts.find((a) => a.email === 'don@acme.com');
  const acctOps = fleet.fleetPlan.claudeAccounts.find((a) => a.email === 'ops@acme.com');
  assert.ok(acctDon && acctOps);
  assert.deepEqual(acctDon.crews.sort(), ['crew-a', 'crew-b']);
  assert.equal(acctDon.planUsage.sevenDayPct, 45, 'Must pick freshest snapshot for shared account');
  assert.deepEqual(acctOps.crews, ['crew-c']);
  assert.equal(acctOps.planUsage.sevenDayPct, 71);
} finally {
  globalThis.fetch = origFetch;
}

// 3. Dashboard HTML renders grouped accounts, per-crew usage strip, and hides dead 0% Fable bar when null
const dashRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
  headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
}), { CF_DOMAIN: 'mytunnels.fyi', ORG_NAME: '2ndcortex-labs' });
const dashHtml = await dashRes.text();
assert.ok(dashHtml.includes('crew-usage-strip'));
assert.ok(dashHtml.includes('fp.claudeAccounts'));
assert.ok(!dashHtml.includes('Awaiting quota %'), 'Dead 0% Fable placeholder must not render');
const dashScript = dashHtml.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(dashScript);
new Function(dashScript[1]);
NODE_EOF
echo "Multi-Account Claude Identity & Per-Crew Usage tests passed!"

echo "41. Testing Suggestion Box Label, ▶ /exit & ▶ Resume Session Pills, Corhub/CC Update Advisories, & cc-launch Auto-Update..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';

process.env.DISABLE_UPDATE_CHECKS = '1';
const gwMod = await import('./templates/railway-worker/gateway.mjs');
const workerMod = await import('./templates/fleet-dashboard/worker.mjs');
const worker = workerMod.default;

// 1. Semver comparison & buildUpdatesSummary (green vs red for Corhub & CC, Utility skips Corhub)
assert.equal(gwMod.compareSemver('2.1.105', '2.1.104'), 1);
assert.equal(gwMod.compareSemver('2.1.104', '2.1.104'), 0);
assert.equal(gwMod.compareSemver('2.1.99', '2.1.104'), -1);

const upToDate = gwMod.buildUpdatesSummary({
  workerFlavor: 'corhub',
  corhubLocalSha: 'abc123499999',
  corhubRemoteSha: 'abc123499999',
  claudeLocalVersion: '2.1.104',
  claudeLatestVersion: '2.1.104',
});
assert.equal(upToDate.corhub.status, 'up_to_date');
assert.equal(upToDate.corhub.updateAvailable, false);
assert.equal(upToDate.claudeCode.status, 'up_to_date');
assert.equal(upToDate.claudeCode.updateAvailable, false);

const needsUpdates = gwMod.buildUpdatesSummary({
  workerFlavor: 'corhub',
  corhubLocalSha: 'abc123400000',
  corhubRemoteSha: 'def567899999',
  claudeLocalVersion: '2.1.100',
  claudeLatestVersion: '2.1.105',
});
assert.equal(needsUpdates.corhub.status, 'update_available');
assert.equal(needsUpdates.corhub.updateAvailable, true);
assert.equal(needsUpdates.claudeCode.status, 'update_available');
assert.equal(needsUpdates.claudeCode.updateAvailable, true);

const utilitySummary = gwMod.buildUpdatesSummary({
  workerFlavor: 'bare',
  corhubLocalSha: 'abc1234',
  corhubRemoteSha: 'def5678',
  claudeLocalVersion: '2.1.104',
  claudeLatestVersion: '2.1.104',
});
assert.equal(utilitySummary.corhub.applicable, false);
assert.equal(utilitySummary.corhub.status, 'not_applicable');

// 2. Dashboard HTML verifies Suggestion Box label, ▶ Resume Session, ▶ /exit, advisory pills, and valid JS
const dashRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
  headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
}), { CF_DOMAIN: 'mytunnels.fyi', ORG_NAME: '2ndcortex-labs' });
assert.equal(dashRes.status, 200);
const dashHtml = await dashRes.text();
assert.ok(dashHtml.includes('💡 Suggestion Box'));
assert.ok(dashHtml.includes('▶ Resume Session'));
assert.ok(dashHtml.includes('data-resume-crew='));
assert.ok(dashHtml.includes('▶ /exit'));
assert.ok(dashHtml.includes('data-exit-crew='));
assert.ok(dashHtml.includes('update-advisory-row'));
assert.ok(dashHtml.includes('🔴 Corhub Update'));
assert.ok(dashHtml.includes('🔴 CC Update'));
const dashScript = dashHtml.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(dashScript);
new Function(dashScript[1]);

// 2b. POST /api/workers/:slug/launch forwards mode + resumeSessionId to /terminal/launch
const origFetch41 = globalThis.fetch;
let launchForwarded = null;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).endsWith('/terminal/launch')) {
    launchForwarded = { url: String(url), body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ ok: true, launched: true, command: 'cc-launch --id sess-123' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return origFetch41(url, init);
};
try {
  const launchRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/workers/test-worker/launch', {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt', 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'auto', resumeSessionId: 'sess-123' }),
  }), {
    CF_DOMAIN: 'mytunnels.fyi',
    ORG_NAME: '2ndcortex-labs',
    MCP_BASE_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    CF_ACCESS_CLIENT_ID: 'cid',
    CF_ACCESS_CLIENT_SECRET: 'csec',
  });
  assert.equal(launchRes.status, 200);
  assert.equal(launchForwarded.url, 'https://test-worker.mytunnels.fyi/terminal/launch');
  assert.equal(launchForwarded.body.resumeSessionId, 'sess-123');
} finally {
  globalThis.fetch = origFetch41;
}

// 3. cc-launch includes auto-update helper for clean corhub + Claude Code
const ccLaunch = fs.readFileSync('./templates/railway-worker/cc-launch', 'utf8');
assert.ok(ccLaunch.includes('maybe_apply_pending_updates'));
assert.ok(ccLaunch.includes('git -C "${corhub_dir}" pull --ff-only'));
assert.ok(ccLaunch.includes('npm install -g @anthropic-ai/claude-code@latest'));
NODE_EOF
echo "Suggestion Box, /exit, Resume Session, & Update Advisory tests passed!"

# 42. mcp-call.sh fast-fail on 'status' / HTTP 423 Locked & super-docs.sh crew status error surfacing
echo "42. Testing mcp-call.sh HTTP 423 Locked / invalid-method fail-fast & super-docs.sh status error surfacing..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';

const org = `val-mcp-${process.pid}`;
const sessionFile = `/tmp/cc-session-${org}-demo-crew.env`;

function runCmd(cmd, args, env, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Timed out running ${cmd} ${args.join(' ')}: ${stderr}`));
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

// Start tiny mock SSE MCP gateway that returns 202 for tools/list and 423 for mutating calls
const sseClients = new Map();
const server = http.createServer((req, res) => {
  if (req.url === '/tmux/sse') {
    const sid = 'sess-1';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: endpoint\ndata: /tmux/message?sessionId=${sid}\n\n`);
    sseClients.set(sid, res);
    req.on('close', () => sseClients.delete(sid));
    return;
  }
  if (req.url?.startsWith('/tmux/message')) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const sseRes = sseClients.get('sess-1');
      if (msg.method === 'initialize') {
        res.writeHead(202);
        res.end();
        sseRes?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } })}\n\n`);
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(202);
        res.end();
        sseRes?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list-sessions' }] } })}\n\n`);
        return;
      }
      res.writeHead(423, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'ORCHESTRATION_PAUSED: Operator control is active on demo-crew' } }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

try {
  fs.writeFileSync(sessionFile, `export WORKER_URL="http://127.0.0.1:${port}"\nexport WORKER_TOKEN="tok-test"\n`);
  const env = { ...process.env, CC_SESSION_ROLE: 'super', SCL_SECRET_PROVIDER: 'shell', SCL_ORG: org };

  // a) 'status' shorthand fails fast (exit 2) with helpful hint
  const badStatus = await runCmd('./scripts/mcp-call.sh', ['demo-crew', 'tmux', 'status'], env);
  assert.equal(badStatus.status, 2, badStatus.stderr);
  assert.match(badStatus.stderr, /wait-for-claude\.sh/);
  assert.match(badStatus.stderr, /list-sessions/);

  // b) Valid read-only MCP call succeeds cleanly
  const okList = await runCmd('./scripts/mcp-call.sh', ['demo-crew', 'tmux', 'tools/list', '{}'], env);
  assert.equal(okList.status, 0, okList.stderr);
  assert.ok(JSON.parse(okList.stdout).tools?.some((t) => t.name === 'list-sessions'));

  // c) HTTP 423 Locked aborts immediately with exit 42 (never hangs 30s!)
  const locked = await runCmd('./scripts/mcp-call.sh', ['demo-crew', 'tmux', 'tools/call', '{"name":"execute-command","arguments":{"paneId":"%0","command":"hi"}}'], env);
  assert.equal(locked.status, 42, `expected exit 42, got ${locked.status}: ${locked.stderr}`);
  assert.match(locked.stderr, /423 Locked/);
  assert.match(locked.stderr, /ORCHESTRATION_PAUSED/);

  // d) super-docs.sh surfaces non-silent crew status errors & SKILL.md documents read-only tmux inspection
  const superDocs = fs.readFileSync('./scripts/super-docs.sh', 'utf8');
  assert.ok(superDocs.includes('CREW_STATUS_ERR'));
  const driveSkill = fs.readFileSync('./.agents/skills/cc-super-drive/SKILL.md', 'utf8');
  assert.ok(driveSkill.includes('"name":"list-sessions"'));
  assert.ok(driveSkill.includes('"name":"capture-pane"'));
} finally {
  fs.rmSync(sessionFile, { force: true });
  server.close();
}
NODE_EOF
echo "mcp-call.sh fail-fast & super-docs.sh crew status error surfacing tests passed!"

# 43. Worker entrypoint persistent GIT_CONFIG_GLOBAL identity seeding (preserves credentials & custom overrides)
echo "43. Testing worker entrypoint persistent git identity seeding..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const entrypoint = fs.readFileSync('./templates/railway-worker/entrypoint.sh', 'utf8');
assert.ok(entrypoint.includes('git config --global user.name'));
assert.ok(entrypoint.includes('git config --global user.email'));

// Extract the git identity seeding block and exercise it against an isolated GIT_CONFIG_GLOBAL
const match = entrypoint.match(/\[ -f "\$\{GIT_CONFIG_GLOBAL\}" \][\s\S]*?git config --global user\.email[^\n]*\nfi/);
assert.ok(match, 'git identity seeding snippet missing from entrypoint.sh');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-id-seed-'));
try {
  const gitCfg = path.join(tmpDir, 'config');
  fs.writeFileSync(gitCfg, '[credential "https://github.com"]\n\thelper = /workspace/.config/corhub/corhub-git-credential\n');
  const seedScript = `set -euo pipefail\n${match[0]}\n`;

  const r1 = spawnSync('bash', ['-c', seedScript], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: gitCfg, PROJECT_SLUG: 'test-worker' },
    encoding: 'utf8',
  });
  assert.equal(r1.status, 0, r1.stderr);
  const seeded = fs.readFileSync(gitCfg, 'utf8');
  assert.ok(seeded.includes('corhub-git-credential'), 'existing credential section must be preserved');
  assert.equal(spawnSync('git', ['config', '--global', '--get', 'user.name'], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitCfg }, encoding: 'utf8' }).stdout.trim(), 'test-worker');
  assert.equal(spawnSync('git', ['config', '--global', '--get', 'user.email'], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitCfg }, encoding: 'utf8' }).stdout.trim(), 'test-worker@users.noreply.github.com');

  // Re-running with custom operator identity must never overwrite custom values
  spawnSync('git', ['config', '--global', 'user.name', 'Custom Operator'], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitCfg } });
  spawnSync('git', ['config', '--global', 'user.email', 'op@example.com'], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitCfg } });
  const r2 = spawnSync('bash', ['-c', seedScript], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: gitCfg, PROJECT_SLUG: 'test-worker' },
    encoding: 'utf8',
  });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(spawnSync('git', ['config', '--global', '--get', 'user.name'], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitCfg }, encoding: 'utf8' }).stdout.trim(), 'Custom Operator');
  assert.equal(spawnSync('git', ['config', '--global', '--get', 'user.email'], { env: { ...process.env, GIT_CONFIG_GLOBAL: gitCfg }, encoding: 'utf8' }).stdout.trim(), 'op@example.com');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
NODE_EOF
echo "Worker entrypoint persistent git identity seeding tests passed!"

# 44. send-and-wait.sh auto-Enter nudge when Ink/TUI drops Enter + gateway noEnter key filter
echo "44. Testing send-and-wait.sh automatic Enter nudge recovery on dropped submit..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-enter-nudge-'));
const stateFile = path.join(tmpDir, 'claude-state.json');
const lockFile = path.join(tmpDir, 'orchestration-lock.json');
const ticketFile = path.join(tmpDir, 'ag-tickets.json');
const sessionFile = `/tmp/cc-session-unit-test-nudge-${process.pid}-demo-nudge.env`;

const envVars = {
  ...process.env,
  MCP_BEARER_TOKEN: 'test-nudge-token-12345',
  CLAUDE_STATE_FILE: stateFile,
  ORCHESTRATION_LOCK_FILE: lockFile,
  AG_TICKET_FILE: ticketFile,
  CLAUDE_LAST_SESSION_FILE: path.join(tmpDir, 'last-session.json'),
  CLAUDE_TELEMETRY_FILE: path.join(tmpDir, 'telemetry.json'),
  OPERATOR_FEEDBACK_FILE: path.join(tmpDir, 'operator-feedback.json'),
  RATION_POLICY_FILE: path.join(tmpDir, 'ration-policy.json'),
};

Object.assign(process.env, envVars);

const { handleHookPayload } = await import('./templates/railway-worker/claude-hook.mjs');

let sseRes = null;
const calls = [];
let bufferedPrompt = '';

const mockTmux = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/tmux/sse') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    sseRes = res;
    res.write('event: endpoint\ndata: /tmux/message?sessionId=s1\n\n');
    return;
  }
  if (req.method === 'POST' && req.url.startsWith('/tmux/message')) {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(202).end();
      const msg = JSON.parse(body);
      if (msg.id === undefined) return;
      let result = {};
      if (msg.method === 'initialize') {
        result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock-tmux', version: '1.0' } };
      } else if (msg.method === 'tools/list') {
        result = {
          tools: [
            { name: 'list-sessions', inputSchema: { type: 'object', properties: {} } },
            { name: 'list-windows', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } } },
            { name: 'list-panes', inputSchema: { type: 'object', properties: { windowId: { type: 'string' } } } },
            { name: 'execute-command', inputSchema: { type: 'object', properties: { paneId: { type: 'string' }, command: { type: 'string' }, rawMode: { type: 'boolean' }, noEnter: { type: 'boolean' } } } },
          ],
        };
      } else if (msg.method === 'tools/call') {
        const { name, arguments: args } = msg.params;
        if (name === 'list-sessions') result = { content: [{ type: 'text', text: JSON.stringify([{ id: '$0', name: 'claude-work' }]) }] };
        else if (name === 'list-windows') result = { content: [{ type: 'text', text: JSON.stringify([{ id: '@0', name: 'main' }]) }] };
        else if (name === 'list-panes') result = { content: [{ type: 'text', text: JSON.stringify([{ id: '%0', active: true }]) }] };
        else if (name === 'execute-command') {
          calls.push(args);
          result = { content: [{ type: 'text', text: 'sent' }] };
          if (args.noEnter === true && args.command === 'Enter') {
            // Standalone Enter submits the buffered prompt!
            setTimeout(() => {
              handleHookPayload({ hook_event_name: 'UserPromptSubmit', session_id: 's-nudge', prompt: bufferedPrompt }, stateFile);
              handleHookPayload({ hook_event_name: 'Stop', session_id: 's-nudge', last_assistant_message: 'Submitted via Enter nudge!' }, stateFile);
            }, 80);
          } else {
            // Simulate Ink swallowing Enter on the initial paste/send: store prompt without submitting
            bufferedPrompt = args.command;
          }
        }
      }
      if (sseRes) sseRes.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
    });
    return;
  }
  res.writeHead(404).end();
});

await new Promise((r) => mockTmux.listen(0, '127.0.0.1', r));
process.env.TMUX_MCP_PORT = String(mockTmux.address().port);

const { server } = await import('./templates/railway-worker/gateway.mjs');
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const gwPort = server.address().port;

fs.writeFileSync(sessionFile, `export WORKER_URL="http://127.0.0.1:${gwPort}"\nexport WORKER_TOKEN="test-nudge-token-12345"\n`);

try {
  const { code, stdout, stderr } = await new Promise((resolve) => {
    const child = spawn('./scripts/send-and-wait.sh', ['--org', `unit-test-nudge-${process.pid}`, 'demo-nudge', 'O1 confirm', '--max-wait', '12'], {
      env: { ...envVars, CC_SESSION_ROLE: 'super', SCL_SECRET_PROVIDER: 'shell' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (c) => resolve({ code: c, stdout, stderr }));
  });

  assert.equal(code, 0, `expected exit 0, got ${code}: stderr=${stderr} stdout=${stdout}`);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.state, 'idle');
  assert.equal(parsed.lastMessage, 'Submitted via Enter nudge!');
  assert.equal(parsed.orchestrationPaused, false, 'must NOT trigger auto-barge on Enter nudge');
  assert.equal(calls.length, 2, `expected initial send + 1 Enter nudge, got ${JSON.stringify(calls)}`);
  assert.equal(calls[0].command, 'O1 confirm');
  assert.equal(calls[1].command, 'Enter');
  assert.equal(calls[1].noEnter, true);
} finally {
  fs.rmSync(sessionFile, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  server.close();
  mockTmux.close();
}
NODE_EOF
echo "send-and-wait.sh automatic Enter nudge recovery tests passed!"

# 45. Crew card shows only Charter; Super-only docs live on Project header & 👷 Supers modal
echo "45. Testing Crew Charter vs Super Docs UI split on Dashboard..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';

const { default: worker } = await import('./templates/fleet-dashboard/worker.mjs');
const res = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
  headers: { 'Cf-Access-Jwt-Assertion': 'fake-jwt' },
}), { CF_DOMAIN: 'mytunnels.fyi', ORG_NAME: '2ndcortex-labs' });
assert.equal(res.status, 200);
const html = await res.text();
assert.ok(html.includes('id="doc-preview-modal" class="modal-backdrop" style="z-index:1150"'), 'doc preview modal must layer above rp-supers-modal');
assert.ok(html.includes('const isCharterDoc = (f) => /^charter(?:\\.md)?$/i.test'), 'crew card must filter to charter.md only for project-linked crews');
assert.ok(!html.includes('const superCrewDocsHtml ='), 'project header must show only Project-level docs (Super docs belong strictly in 👷 Supers modal)');
assert.ok(html.includes('📚 Super Docs'), 'rp-supers-modal must include Super Docs section');
assert.ok(!html.includes('Super orchestration'), 'dashboard UI must use Super control instead of legacy orchestration wording');
assert.ok(html.includes('id="shared-playbook-link"'), 'top bar must include Works-wide Playbook preview link');
assert.ok(html.includes('data-doc-project="'), 'project docs must use unified click-to-preview modal');
assert.ok(html.includes("f.scope !== 'project'"), 'per-crew Super Docs must exclude duplicated @project/* docs');
assert.ok(html.includes('✋ Operator Control') && html.includes('✋ Take Control'), 'dashboard must use aligned Operator Control / Take Control labels');
assert.ok(html.includes('background: #1f242c;'), 'outer dashboard background should be dark gray');
assert.ok(html.includes('📜 crew charter'), 'crew card charter chip should say crew charter');
assert.ok(html.includes('🏛️ + Commissioner'), 'Commissioner button should say 🏛️ + Commissioner');
assert.ok(html.includes('empty-welcome') && html.includes('data-empty-action="commissioner"') && html.includes('data-empty-action="quick-project"'), 'empty Works must render clean Day-0 startup card with real action buttons');
assert.ok(html.includes('rp-brief-editable') && html.includes('data-rp-brief-edit=') && html.includes('data-rp-brief-input=') && html.includes('saveInlineRpBrief'), 'div.rp-brief must be inline AJAX-editable');
assert.ok(html.includes('id="active-projects-pill"'), 'active projects counter should sit next to Works title');
assert.ok(html.includes('class="top-live-row"') && html.includes('id="pause-refresh-btn"') && html.includes('🔄 Refresh Now'), 'top live row should have Live, Pause/Resume Refresh, and Refresh Now');
assert.ok(html.includes('id="top-info-help-btn"'), 'second top row should have ? help button at far right');
assert.ok(html.indexOf('id="fleet-grid"') < html.indexOf('id="plan-bar"'), 'CC usage tracking (#plan-bar) must sit below projects (#fleet-grid)');
assert.ok(html.includes("'<div class=\"rp-docs\">' + statusBadge + docsChips + '</div>'"), 'Docs Ready status badge must sit at left of .rp-docs row with Project docs only');
assert.ok(html.includes('const supersPair =') && html.includes('const crewsPair ='), 'Super/Crew buttons must pair beside their count pills');
assert.ok(!html.includes('const ghBadgeHtml ='), 'GH pill must be moved off crew cards to project level');
assert.ok(html.includes('class="rp-repos-bar"') && html.includes('ghProjectBadgeHtml'), 'project level must include repos area with project GH pill');
assert.ok(html.includes('data-rp-repos-mode="target"') && html.includes('+ Target') && html.includes('data-rp-repos-mode="reference"') && html.includes('+ Reference'), 'project repos area must have separate Target and Reference pills / + buttons');
assert.ok(html.includes('class="rp-repo-seat"'), 'project Target repos must show which crews hold seats');
assert.ok(html.includes("document.addEventListener('click', (e) => {\n      const link = e.target && e.target.closest ? e.target.closest('a.doc-md-link') : null;"), 'doc-md-link preview click handler must be bound on document');
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, 'dashboard script tag missing');
new Function(scriptMatch[1]);

// Verify docs.mjs drops stale legacy crews/<slug>/* files for 2-tier project crews & indexes shared/PLAYBOOK.md
const { listFleetWorkerDocs, resetDocsCache } = await import('./templates/fleet-dashboard/docs.mjs');
const origFetch45 = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (String(url).includes('/git/trees/main')) {
    return new Response(JSON.stringify({
      tree: [
        { type: 'blob', path: 'shared/PLAYBOOK.md', sha: 's1' },
        { type: 'blob', path: 'projects/test/northstar.md', sha: 'p1' },
        { type: 'blob', path: 'projects/test/crews/test-worker/charter.md', sha: 'c1' },
        { type: 'blob', path: 'projects/test/crews/test-worker/BRIEF.md', sha: 'c2' },
        { type: 'blob', path: 'crews/test-worker/manifesto.md', sha: 'legacy1' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('Not found', { status: 404 });
};
try {
  resetDocsCache();
  const idx = await listFleetWorkerDocs({ SUPER_DOCS_REPO: '2ndcortex-labs/super-docs', SUPER_DOCS_RO_TOKEN: 'tok' }, { forceFresh: true });
  assert.ok(idx.sharedPlaybook && idx.sharedPlaybook.path === 'shared/PLAYBOOK.md', 'shared/PLAYBOOK.md must be indexed');
  const twDocs = idx.bySlug['test-worker'] || [];
  assert.ok(!twDocs.some((d) => d.path === 'crews/test-worker/manifesto.md'), 'legacy flat crews/<slug>/* must not bleed into 2-tier project crew');
  assert.ok(twDocs.some((d) => d.path === 'projects/test/crews/test-worker/BRIEF.md'));
} finally {
  globalThis.fetch = origFetch45;
  resetDocsCache();
}
NODE_EOF
echo "Crew Charter vs Super Docs UI split tests passed!"

# 46. Utility crews get stub corhub/nexus (auto-upgradable to Roadwork) + auto-created nexus-<slug> repo
echo "46. Testing Utility crew corhub/nexus stub, promotion cleanup, additionalDirectories, & nexus auto-create..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const entrypointSrc = fs.readFileSync('./templates/railway-worker/entrypoint.sh', 'utf8');
assert.ok(entrypointSrc.includes('setup_utility_corhub_stub()'), 'entrypoint.sh must define setup_utility_corhub_stub');
assert.ok(entrypointSrc.includes('.utility-stub'), 'entrypoint.sh must create and detect .utility-stub marker');
assert.ok(entrypointSrc.includes('additionalDirectories'), 'entrypoint.sh must grant /workspace additionalDirectories for Utility crews');

const ccLaunchSrc = fs.readFileSync('./templates/railway-worker/cc-launch', 'utf8');
assert.ok(ccLaunchSrc.includes('LAUNCH_DIR="${WORKSPACE_DIR}/corhub/nexus"'), 'cc-launch must launch from corhub/nexus');
assert.ok(!ccLaunchSrc.includes('LAUNCH_DIR="${WORKSPACE_DIR}"\n'), 'cc-launch must no longer launch Utility crews directly in /workspace');

const workerSrc = fs.readFileSync('./templates/fleet-dashboard/worker.mjs', 'utf8');
assert.ok(workerSrc.includes('const createNexusRepo = body.createNexusRepo !== false;'), 'backend must allow nexus auto-create for both Roadwork and Utility crews');
assert.ok(workerSrc.includes("if (nwNexusWrapEl) nwNexusWrapEl.style.display = 'flex';"), 'New Crew modal must show nexus auto-create for Utility crews too');
assert.ok(workerSrc.includes('const createNexusRepo = Boolean(nwCreateNexusEl ? nwCreateNexusEl.checked : true);'), 'New Crew modal submit must send createNexusRepo for Utility crews too');

// Functional check: run setup_utility_corhub_stub + configure_claude_hooks in a temp workspace
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-util-stub-'));
try {
  const ws = path.join(tmpRoot, 'workspace');
  const cfgDir = path.join(ws, '.config', 'claude');
  fs.mkdirSync(cfgDir, { recursive: true });
  const stubFn = entrypointSrc.match(/setup_utility_corhub_stub\(\) \{[\s\S]*?\n\}\n/)?.[0];
  const hooksStart = entrypointSrc.indexOf('configure_claude_hooks() {');
  const hooksNodeEnd = entrypointSrc.indexOf('\nNODE_EOF\n', hooksStart);
  const hooksEnd = entrypointSrc.indexOf('\n}\n', hooksNodeEnd);
  const hooksFn = (hooksStart >= 0 && hooksNodeEnd > hooksStart && hooksEnd > hooksNodeEnd)
    ? entrypointSrc.slice(hooksStart, hooksEnd + 2)
    : '';
  assert.ok(stubFn && hooksFn, 'must extract setup_utility_corhub_stub and configure_claude_hooks');
  const script = `#!/usr/bin/env bash
set -euo pipefail
export WORKSPACE_DIR="${ws}"
export WORKER_FLAVOR="bare"
export CLAUDE_CONFIG_DIR="${cfgDir}"
export NEXUS_GIT_REMOTE="https://github.com/2ndcortex-labs/nexus-util-demo"
${stubFn}
${hooksFn}
setup_utility_corhub_stub
configure_claude_hooks
`;
  execFileSync('bash', ['-c', script], { stdio: 'pipe' });
  assert.ok(fs.existsSync(path.join(ws, 'corhub', '.utility-stub')), '.utility-stub must exist');
  assert.ok(fs.readFileSync(path.join(ws, 'corhub', 'README.md'), 'utf8').includes('Utility Crew Stub'));
  const nexusReadme = fs.readFileSync(path.join(ws, 'corhub', 'nexus', 'README.md'), 'utf8');
  assert.ok(nexusReadme.includes('nexus-util-demo'), 'nexus stub README should reference NEXUS_GIT_REMOTE');
  const settings = JSON.parse(fs.readFileSync(path.join(cfgDir, 'settings.json'), 'utf8'));
  assert.ok(Array.isArray(settings.permissions?.additionalDirectories) && settings.permissions.additionalDirectories.includes(ws), 'settings.json must include WORKSPACE_DIR in permissions.additionalDirectories');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
NODE_EOF
echo "Utility crew corhub/nexus stub & nexus auto-create tests passed!"

# 47. Claude Code autoMode.environment & env.ROADWORK_CONFIG synced into user-level settings.json (leaving settings.local.json untouched)
echo "47. Testing Claude autoMode.environment & ROADWORK_CONFIG sync into user-level settings.json..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { syncCrewRepos, syncClaudeAutoModeEnvironment } = await import('./templates/railway-worker/crew-repos.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-automode-'));
try {
  const ws = path.join(tmp, 'workspace');
  const cfgDir = path.join(ws, '.config');
  const claudeConfigDir = path.join(cfgDir, 'claude');
  const userSettingsPath = path.join(claudeConfigDir, 'settings.json');
  const localSettingsPath = path.join(ws, 'corhub', '.claude', 'settings.local.json');
  fs.mkdirSync(claudeConfigDir, { recursive: true });
  fs.mkdirSync(path.dirname(localSettingsPath), { recursive: true });
  fs.writeFileSync(userSettingsPath, JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node /app/claude-hook.mjs' }] }] },
    autoMode: { environment: ['$defaults', 'Custom rule: keep me'] },
  }, null, 2));
  fs.writeFileSync(localSettingsPath, JSON.stringify({
    permissions: { allow: ['Read'] },
    autoMode: { environment: ['$defaults', 'Stale ignored rule'] },
  }, null, 2));

  // 1. Sync 1 Target repo + 1 Reference repo + nexusRepoUrl -> autoMode goes to user-level settings.json,
  //    Reference excluded from Source control, existing user hooks preserved, legacy autoMode stripped from settings.local.json
  const r1 = syncCrewRepos({
    autoClone: false,
    nexusRepoUrl: 'https://github.com/2ndcortex-labs/nexus-alpha',
    repos: [
      { repoId: 'r1', fullName: '2ndcortex-labs/app-web', role: 'target', mountDir: 'app-web', secretKey: 'REPO_APP_WEB_TOKEN' },
      { repoId: 'r2', fullName: '2ndcortex-labs/shared-docs', role: 'reference', mountDir: 'shared-docs', secretKey: 'REPO_SHARED_DOCS_TOKEN' },
    ],
  }, { workspaceDir: ws, configDir: cfgDir, secretsFile: path.join(cfgDir, 'crew-secrets.env'), skipTmux: true });

  assert.equal(r1.ok, true);
  assert.equal(r1.autoMode.path, userSettingsPath);
  assert.equal(r1.autoMode.localSettingsPath, localSettingsPath);
  assert.equal(r1.autoMode.trustedRepo, '2ndcortex-labs/app-web');
  assert.deepEqual(r1.autoMode.sourceControlRepos, ['2ndcortex-labs/app-web', '2ndcortex-labs/nexus-alpha']);

  const savedUser1 = JSON.parse(fs.readFileSync(userSettingsPath, 'utf8'));
  assert.ok(savedUser1.hooks?.Stop, 'existing user-level hooks must be preserved');
  assert.deepEqual(savedUser1.autoMode.environment, [
    '$defaults',
    'Custom rule: keep me',
    'Trusted repo: github.com/2ndcortex-labs/app-web',
    'Source control: github.com/2ndcortex-labs/app-web, github.com/2ndcortex-labs/nexus-alpha',
  ]);

  const savedLocal1 = JSON.parse(fs.readFileSync(localSettingsPath, 'utf8'));
  assert.deepEqual(savedLocal1.permissions, { allow: ['Read'] }, 'existing skeleton keys must be preserved');
  assert.equal('autoMode' in savedLocal1, false, 'legacy ignored autoMode must be stripped from settings.local.json');

  // 2. Revoke Target repo -> Trusted repo falls back to nexus-alpha, Source control drops app-web
  const r2 = syncCrewRepos({
    autoClone: false,
    nexusRepoUrl: 'https://github.com/2ndcortex-labs/nexus-alpha',
    repos: [],
    revoke: [{ fullName: '2ndcortex-labs/app-web', secretKey: 'REPO_APP_WEB_TOKEN' }],
  }, { workspaceDir: ws, configDir: cfgDir, secretsFile: path.join(cfgDir, 'crew-secrets.env'), skipTmux: true });

  assert.equal(r2.ok, true);
  assert.equal(r2.autoMode.trustedRepo, '2ndcortex-labs/nexus-alpha');
  assert.deepEqual(r2.autoMode.sourceControlRepos, ['2ndcortex-labs/nexus-alpha']);

  const savedUser2 = JSON.parse(fs.readFileSync(userSettingsPath, 'utf8'));
  assert.deepEqual(savedUser2.autoMode.environment, [
    '$defaults',
    'Custom rule: keep me',
    'Trusted repo: github.com/2ndcortex-labs/nexus-alpha',
    'Source control: github.com/2ndcortex-labs/nexus-alpha',
  ]);

  // 3. Direct boot-time helper call writes both autoMode and env.ROADWORK_CONFIG to user settings.json
  //    while leaving corhub/.claude/settings.local.json untouched per Directive 2
  const localBefore = fs.readFileSync(localSettingsPath, 'utf8');
  const r3 = syncClaudeAutoModeEnvironment([], {
    workspaceDir: ws,
    configDir: cfgDir,
    nexusRepoUrl: 'acme-works/nexus-alpha',
    guidebookTemplatesUrl: 'https://github.com/acme-works/roadwork-guidebook-templates',
  });
  assert.equal(r3.updated, true);
  assert.equal(r3.path, userSettingsPath);
  assert.equal(r3.trustedRepo, 'acme-works/nexus-alpha');
  assert.equal(fs.readFileSync(localSettingsPath, 'utf8'), localBefore, 'settings.local.json must remain untouched');
  const s3User = JSON.parse(fs.readFileSync(r3.path, 'utf8'));
  assert.equal(JSON.parse(s3User.env.ROADWORK_CONFIG)['guidebook-templates'], 'https://github.com/acme-works/roadwork-guidebook-templates');

  // Preserve existing ROADWORK_CONFIG keys in user settings.json when merging guidebook-templates
  s3User.env.ROADWORK_CONFIG = JSON.stringify({ 'review-mode': 'file', 'model-heavy': 'opus' });
  fs.writeFileSync(r3.path, JSON.stringify(s3User, null, 2));
  syncClaudeAutoModeEnvironment([], {
    workspaceDir: ws,
    configDir: cfgDir,
    nexusRepoUrl: 'acme-works/nexus-alpha',
    guidebookTemplatesUrl: 'https://github.com/acme-works/my-roadwork-guidebook-templates',
  });
  const s4User = JSON.parse(fs.readFileSync(r3.path, 'utf8'));
  const rwCfg4 = JSON.parse(s4User.env.ROADWORK_CONFIG);
  assert.equal(rwCfg4['review-mode'], 'file');
  assert.equal(rwCfg4['model-heavy'], 'opus');
  assert.equal(rwCfg4['guidebook-templates'], 'https://github.com/acme-works/my-roadwork-guidebook-templates');

  // 4. Dynamic Works GH org discovery for roadwork-guidebook-templates (generic for any org)
  const { discoverWorksGuidebookTemplatesRepo, isGuidebooksTemplateRepoName } = await import('./templates/fleet-dashboard/docs.mjs');
  const foundExact = await discoverWorksGuidebookTemplatesRepo(
    { ORG_NAME: 'acme-works', GITHUB_ADMIN_TOKEN: 'tok' },
    {
      fetchImpl: async (u) => {
        if (String(u).endsWith('/repos/acme-works/roadwork-guidebook-templates')) {
          return new Response(JSON.stringify({ name: 'roadwork-guidebook-templates', html_url: 'https://github.com/acme-works/roadwork-guidebook-templates', archived: false }), { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      },
    }
  );
  assert.equal(foundExact, 'https://github.com/acme-works/roadwork-guidebook-templates');

  const foundNone = await discoverWorksGuidebookTemplatesRepo(
    { ORG_NAME: 'other-works', GITHUB_ADMIN_TOKEN: 'tok' },
    { fetchImpl: async () => new Response('Not found', { status: 404 }) }
  );
  assert.equal(foundNone, '');

  const { listOrgGuidebookTemplateSlugs } = await import('./templates/fleet-dashboard/docs.mjs');
  const listed = await listOrgGuidebookTemplateSlugs(
    { ORG_NAME: 'acme-works', GITHUB_ADMIN_TOKEN: 'tok' },
    {
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.endsWith('/repos/acme-works/roadwork-guidebook-templates')) {
          return new Response(JSON.stringify({ name: 'roadwork-guidebook-templates', html_url: 'https://github.com/acme-works/roadwork-guidebook-templates', archived: false }), { status: 200 });
        }
        if (s.endsWith('/repos/acme-works/roadwork-guidebook-templates/contents')) {
          return new Response(JSON.stringify([
            { name: 'README.md', type: 'file' },
            { name: 'cloudflare-workers.md', type: 'file' },
            { name: 'typescript-standards.md', type: 'file' },
            { name: 'legacy.source.md', type: 'file' },
          ]), { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      },
    }
  );
  assert.equal(listed.repoUrl, 'https://github.com/acme-works/roadwork-guidebook-templates');
  assert.deepEqual(listed.slugs, ['cloudflare-workers', 'typescript-standards']);

  // 5. Multiple Works sharing a single GitHub Org: non-colliding nexus prefixes & Works-specific guidebook fallback
  const { resolveNexusRepoPrefix } = await import('./templates/fleet-dashboard/docs.mjs');
  assert.equal(resolveNexusRepoPrefix({ ORG_NAME: 'acme-org', GITHUB_ORG: 'acme-org' }), 'nexus-');
  assert.equal(resolveNexusRepoPrefix({ ORG_NAME: 'works-alpha', GITHUB_ORG: 'acme-org' }), 'nexus-works-alpha-');
  assert.equal(resolveNexusRepoPrefix({ ORG_NAME: 'works-beta', GITHUB_ORG: 'acme-org' }), 'nexus-works-beta-');
  assert.equal(resolveNexusRepoPrefix({ ORG_NAME: 'works-beta', GITHUB_ORG: 'acme-org', NEXUS_REPO_PREFIX: 'custom' }), 'nexus-custom-');

  const worksSpecificGb = await discoverWorksGuidebookTemplatesRepo(
    { ORG_NAME: 'works-beta', GITHUB_ORG: 'acme-org', GITHUB_ADMIN_TOKEN: 'tok' },
    {
      fetchImpl: async (u) => {
        if (String(u).endsWith('/repos/acme-org/roadwork-guidebook-templates-works-beta')) {
          return new Response(JSON.stringify({ name: 'roadwork-guidebook-templates-works-beta', html_url: 'https://github.com/acme-org/roadwork-guidebook-templates-works-beta', archived: false }), { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      },
    }
  );
  assert.equal(worksSpecificGb, 'https://github.com/acme-org/roadwork-guidebook-templates-works-beta');

  // 6. 1 Railway Workspace = 1 Works fail-closed resolver
  const { resolveRailwayWorkspace } = await import('./templates/fleet-dashboard/railway.mjs');
  const twoWs = [{ id: 'ws-a', name: 'works-alpha' }, { id: 'ws-b', name: 'works-beta' }];
  assert.equal(resolveRailwayWorkspace(twoWs, { RAILWAY_WORKSPACE_ID: 'ws-b' }).workspace?.id, 'ws-b');
  assert.equal(resolveRailwayWorkspace(twoWs, { RAILWAY_WORKSPACE_ID: 'ws-missing' }).workspace, null);
  assert.match(resolveRailwayWorkspace(twoWs, { RAILWAY_WORKSPACE_ID: 'ws-missing' }).error, /not found/i);
  assert.equal(resolveRailwayWorkspace(twoWs, { ORG_NAME: 'works-alpha' }).workspace?.id, 'ws-a');
  assert.equal(resolveRailwayWorkspace(twoWs, { ORG_NAME: 'unmatched-works' }).workspace, null);
  assert.match(resolveRailwayWorkspace(twoWs, { ORG_NAME: 'unmatched-works' }).error, /SCL_RAILWAY_WORKSPACE_ID/);
  assert.equal(resolveRailwayWorkspace([{ id: 'ws-only', name: 'default' }], { ORG_NAME: 'any' }).workspace?.id, 'ws-only');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
NODE_EOF
echo "Claude autoMode.environment sync tests passed!"

# 48. Project-Wide API Provider Vault + 3-Tier Chief LLM Broker Proxy (Option A)
echo "48. Testing Project API Provider Vault, 3-Tier Chief Routing, & LLM Broker Proxy (/api/llm/:slug/*)..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { default: worker, deriveWorkerToken } = await import('./templates/fleet-dashboard/worker.mjs');
const obMod = await import('./templates/fleet-dashboard/orderbook.mjs');
const { detectWorkerBilling } = await import('./templates/railway-worker/orchestration-control.mjs');

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8'));
const db = {
  prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...args) { bound = args; return stmt; },
      async first() { return sqlite.prepare(sql).get(...bound) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...bound) }; },
      async run() {
        const info = sqlite.prepare(sql).run(...bound);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
    return stmt;
  },
};

const env = {
  DB: db,
  CF_DOMAIN: 'mytunnels.fyi',
  ORG_NAME: '2ndcortex-labs',
  MCP_BASE_SECRET: 'test-broker-base-secret-48',
  CF_ACCOUNT_ID: 'acct4800000000000000000000000048',
  CF_AI_GATEWAY_ID: 'cc-dispatch-2ndcortex-labs',
  CF_AIG_TOKEN: 'cf_aig_tok_48',
};

await obMod.upsertRoadProject(db, { slug: 'proj-broker', name: 'Broker Proj', status: 'active' });
await obMod.assignCrewToRoadProject(db, { crewSlug: 'crew-alpha', projectSlug: 'proj-broker', crewType: 'roadwork' });

// 1. Add 3 providers via Admin API
const addProv = async (payload) => {
  const r = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/proj-broker/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch' },
    body: JSON.stringify(payload),
  }), env);
  assert.equal(r.status, 200);
  return r.json();
};

const pAnt = await addProv({ providerSlug: 'anthropic', baseUrl: 'https://api.anthropic.com' });
const pCi = await addProv({ providerSlug: 'cheaperinference', baseUrl: 'https://api.cheaperinference.com' });
const pOr = await addProv({ providerSlug: 'openrouter', baseUrl: 'https://openrouter.ai/api' });
assert.equal(pAnt.provider.hasApiKey, false, 'CF AI Gateway BYOK mode never stores API keys in D1');
assert.equal(pCi.provider.hasApiKey, false);
assert.equal(pOr.provider.hasApiKey, false);

// Verify zero provider API keys are stored in SQLite
const rawDbRows = sqlite.prepare('SELECT api_key_enc FROM project_api_providers').all();
for (const row of rawDbRows) {
  assert.equal(row.api_key_enc, '');
}
const listRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/proj-broker/providers', {
  headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
}), env);
const listText = await listRes.text();
assert.ok(!listText.includes('sk-ant-secret-111') && !listText.includes('ci_live_secret_222'));

// 2. Configure 3-tier project defaults (opus -> anthropic, sonnet -> cheaperinference, haiku -> openrouter)
const routeRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/proj-broker/model-routes', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json', 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch' },
  body: JSON.stringify({
    routes: {
      opus: { provider_slug: 'anthropic', model_id: 'claude-opus-4-6' },
      sonnet: { provider_slug: 'cheaperinference', model_id: 'ci-sonnet-4-6' },
      haiku: { provider_slug: 'openrouter', model_id: 'anthropic/claude-haiku-4-5' },
    },
  }),
}), env);
assert.equal(routeRes.status, 200);

// 3. Test Broker Proxy auth + 3-tier routing + key injection + model rewrite
const crewTok = await deriveWorkerToken(env.MCP_BASE_SECRET, 'crew-alpha');

// Unauthorized rejected
const unauthRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/llm/crew-alpha/v1/messages', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
  body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }),
}), env);
assert.equal(unauthRes.status, 401);

const captured = [];
const origFetch48 = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const hdrs = {};
  for (const [k, v] of new Headers(init?.headers).entries()) hdrs[k.toLowerCase()] = v;
  captured.push({ url: String(url), headers: hdrs, body: init?.body ? JSON.parse(String(init.body)) : null });
  return new Response(JSON.stringify({ id: 'msg_1', type: 'message', content: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};
try {
  // Opus -> Anthropic via Cloudflare AI Gateway (BYOK)
  const rOpus = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/llm/crew-alpha/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${crewTok}` },
    body: JSON.stringify({ model: 'claude-opus-4-6', messages: [{ role: 'user', content: 'hi' }] }),
  }), env);
  assert.equal(rOpus.status, 200);
  assert.equal(rOpus.headers.get('x-cc-broker-provider'), 'anthropic');
  assert.equal(rOpus.headers.get('x-cc-broker-tier'), 'opus');
  assert.equal(rOpus.headers.get('x-cc-broker-gateway'), 'cc-dispatch-2ndcortex-labs');
  assert.equal(captured[0].url, 'https://gateway.ai.cloudflare.com/v1/acct4800000000000000000000000048/cc-dispatch-2ndcortex-labs/anthropic/v1/messages');
  assert.equal(captured[0].headers['cf-aig-authorization'], 'Bearer cf_aig_tok_48');
  assert.equal(captured[0].headers['x-api-key'], undefined);
  assert.equal(captured[0].headers['authorization'], undefined);
  assert.equal(captured[0].body.model, 'claude-opus-4-6');

  // Sonnet -> CheaperInference via Cloudflare AI Gateway (BYOK + model rewrite)
  const rSonnet = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/llm/crew-alpha/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${crewTok}` },
    body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] }),
  }), env);
  assert.equal(rSonnet.status, 200);
  assert.equal(rSonnet.headers.get('x-cc-broker-provider'), 'cheaperinference');
  assert.equal(rSonnet.headers.get('x-cc-broker-tier'), 'sonnet');
  assert.equal(captured[1].url, 'https://gateway.ai.cloudflare.com/v1/acct4800000000000000000000000048/cc-dispatch-2ndcortex-labs/cheaperinference/v1/messages');
  assert.equal(captured[1].headers['cf-aig-authorization'], 'Bearer cf_aig_tok_48');
  assert.equal(captured[1].headers['authorization'], undefined);
  assert.equal(captured[1].body.model, 'ci-sonnet-4-6');

  // Haiku -> OpenRouter via Cloudflare AI Gateway (BYOK + model rewrite)
  const rHaiku = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/llm/crew-alpha/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${crewTok}` },
    body: JSON.stringify({ model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }] }),
  }), env);
  assert.equal(rHaiku.status, 200);
  assert.equal(rHaiku.headers.get('x-cc-broker-provider'), 'openrouter');
  assert.equal(captured[2].url, 'https://gateway.ai.cloudflare.com/v1/acct4800000000000000000000000048/cc-dispatch-2ndcortex-labs/openrouter/v1/messages');
  assert.equal(captured[2].headers['cf-aig-authorization'], 'Bearer cf_aig_tok_48');
  assert.equal(captured[2].headers['authorization'], undefined);
  assert.equal(captured[2].body.model, 'anthropic/claude-haiku-4-5');
} finally {
  globalThis.fetch = origFetch48;
}

// 4. Container detectWorkerBilling recognizes billing-broker.env as mode === 'broker'
const tmp48 = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-broker-env-'));
try {
  const claudeDir = path.join(tmp48, 'claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(tmp48, 'billing-broker.env'), [
    "export CC_BILLING_MODE='broker'",
    "export ANTHROPIC_BASE_URL='https://cc-dispatch-works.mytunnels.fyi/api/llm/crew-alpha'",
    "export ANTHROPIC_AUTH_TOKEN='tok123'",
    "export ANTHROPIC_API_KEY=''",
  ].join('\n'));
  const bil = detectWorkerBilling({ XDG_CONFIG_HOME: tmp48 }, claudeDir);
  assert.equal(bil.mode, 'broker');
  assert.equal(bil.isApiBilled, true);
} finally {
  fs.rmSync(tmp48, { recursive: true, force: true });
}

// 5. Dashboard HTML includes modals, buttons, model dropdowns, and valid JS
const origFetchModels = globalThis.fetch;
globalThis.fetch = async (url) => {
  if (String(url) === 'https://gateway.ai.cloudflare.com/v1/acct4800000000000000000000000048/cc-dispatch-2ndcortex-labs/openrouter/v1/models') {
    return new Response(JSON.stringify({
      data: [
        { id: 'meta-llama/llama-3', name: 'Llama 3' },
        { id: 'anthropic/claude-sonnet-4.6', name: 'Claude Sonnet 4.6' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('Not found', { status: 404 });
};
try {
  const mRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/proj-broker/providers/openrouter/models', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
  }), env);
  assert.equal(mRes.status, 200);
  const mData = await mRes.json();
  assert.equal(mData.ok, true);
  assert.equal(mData.source, 'live');
  assert.equal(mData.models[0].id, 'anthropic/claude-sonnet-4.6', 'Claude models must sort first');
} finally {
  globalThis.fetch = origFetchModels;
}

const dRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
  headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
}), env);
const dHtml = await dRes.text();
assert.ok(dHtml.includes('id="rp-providers-modal"') && dHtml.includes('id="crew-billing-modal"'));
assert.ok(!dHtml.includes('id="rpp-api-key"'), 'D1 API key password input must be removed in exclusive CF AI Gateway BYOK mode');
assert.ok(dHtml.includes('id="cb-default-prov"') && dHtml.includes('id="cb-opus-model-sel"') && dHtml.includes('id="rpp-route-sonnet-model-sel"'));
assert.ok(dHtml.includes('value="broker"') && dHtml.includes('🔑 API Keys') && dHtml.includes('💳 Billing'));
assert.ok(dHtml.includes('billing-mode-pill sub') && dHtml.includes('billing-mode-pill api') && dHtml.includes('card-billing-top'), 'crew card must have top-left SUB vs API pill and top billing banner');
assert.ok(dHtml.includes("billingTopHtml +\n            '<div class=\"card-head\">'"), 'top billing banner must render above worker-name (.card-head)');
const dScript = dHtml.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(dScript);
new Function(dScript[1]);

// 6. 1:1 Works Cloudflare AI Gateway (BYOK) default upstream when no per-Project D1 provider key is configured
{
  const aigEnv = {
    ...env,
    CF_ACCOUNT_ID: 'acct1234567890abcdef1234567890ab',
    CF_AI_GATEWAY_ID: 'cc-dispatch-demo',
    CF_AIG_TOKEN: 'cf_aig_secret_tok',
  };
  const aigDashRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
  }), aigEnv);
  const aigDashHtml = await aigDashRes.text();
  assert.ok(aigDashHtml.includes('Works AI Gateway (BYOK)') && aigDashHtml.includes('cc-dispatch-demo'));

  const unconfiguredCrewTok = await deriveWorkerToken(aigEnv.MCP_BASE_SECRET, 'aig-crew');
  let capturedAigReq = null;
  const origFetchAig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    capturedAigReq = { url: String(url), headers: new Headers(init.headers || {}) };
    return new Response(JSON.stringify({ id: 'msg_aig', content: [{ type: 'text', text: 'ok' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const aigRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/llm/aig-crew/v1/messages', {
      method: 'POST',
      headers: { Authorization: `Bearer ${unconfiguredCrewTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    }), aigEnv);
    assert.equal(aigRes.status, 200);
    assert.equal(aigRes.headers.get('x-cc-broker-gateway'), 'cc-dispatch-demo');
    assert.equal(capturedAigReq.url, 'https://gateway.ai.cloudflare.com/v1/acct1234567890abcdef1234567890ab/cc-dispatch-demo/anthropic/v1/messages');
    assert.equal(capturedAigReq.headers.get('cf-aig-authorization'), 'Bearer cf_aig_secret_tok');
    assert.equal(capturedAigReq.headers.get('x-api-key'), null, 'must never send raw x-api-key in BYOK mode');
    const meta = JSON.parse(capturedAigReq.headers.get('cf-aig-metadata') || '{}');
    assert.equal(meta.crew, 'aig-crew');
    assert.equal(meta.tier, 'sonnet');
  } finally {
    globalThis.fetch = origFetchAig;
  }
}
NODE_EOF
echo "Project API Provider Vault & 3-Tier Chief LLM Broker Proxy tests passed!"

# 49. 2-Org GitHub Model (Ops Org vs Project Target Org) + Auto-Populated Target Repos Dropdown
echo "49. Testing 2-Org GitHub Model (Ops Org vs Project Target Org) & Target Repo Auto-Population..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const { default: worker } = await import('./templates/fleet-dashboard/worker.mjs');
const obMod = await import('./templates/fleet-dashboard/orderbook.mjs');

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8'));
const db = {
  prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...args) { bound = args; return stmt; },
      async first() { return sqlite.prepare(sql).get(...bound) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...bound) }; },
      async run() {
        const info = sqlite.prepare(sql).run(...bound);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
    return stmt;
  },
};

const env = {
  DB: db,
  CF_DOMAIN: 'mytunnels.fyi',
  ORG_NAME: '2ndcortex-labs',
  GITHUB_ADMIN_TOKEN: 'ghp_ops_org_tok',
  MCP_BASE_SECRET: 'test-target-org-secret-49',
};

await obMod.upsertRoadProject(db, { slug: 'proj-2org', name: 'Two Org Proj', status: 'active' });

const seenCalls = [];
const origFetch49 = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const authHdr = new Headers(init?.headers).get('authorization') || '';
  seenCalls.push({ url: String(url), authHdr });
  if (String(url).includes('/orgs/2ndcortex-labs/repos')) {
    return new Response(JSON.stringify([
      { name: 'super-docs', full_name: '2ndcortex-labs/super-docs', owner: { login: '2ndcortex-labs' }, default_branch: 'main', private: true },
      { name: 'nexus-test-worker', full_name: '2ndcortex-labs/nexus-test-worker', owner: { login: '2ndcortex-labs' }, default_branch: 'main', private: true },
      { name: 'real-app', full_name: '2ndcortex-labs/real-app', owner: { login: '2ndcortex-labs' }, default_branch: 'main', private: true },
    ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (String(url).includes('/orgs/acme-prod/repos')) {
    return new Response(JSON.stringify([
      { name: 'web-portal', full_name: 'acme-prod/web-portal', owner: { login: 'acme-prod' }, default_branch: 'main', private: true },
      { name: 'api-core', full_name: 'acme-prod/api-core', owner: { login: 'acme-prod' }, default_branch: 'develop', private: true },
    ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('Not found', { status: 404 });
};
try {
  // 1. Default same-org: lists 2ndcortex-labs and filters out super-docs & nexus-*
  const r1 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/proj-2org/target-org-repos', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
  }), env);
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.equal(d1.opsOrg, '2ndcortex-labs');
  assert.equal(d1.targetOrg, '2ndcortex-labs');
  assert.equal(d1.isSeparateOrg, false);
  assert.deepEqual(d1.repos.map((r) => r.full_name), ['2ndcortex-labs/real-app']);

  // 2. Set separate Target Org (acme-prod) + encrypted org PAT
  const setRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/proj-2org/target-org', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Cf-Access-Jwt-Assertion': 'fake', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ targetGhOrg: 'acme-prod', targetGhToken: 'ghp_acme_prod_secret_99' }),
  }), env);
  assert.equal(setRes.status, 200);
  const setJson = await setRes.json();
  assert.equal(setJson.project.target_gh_org, 'acme-prod');
  assert.equal(setJson.project.hasTargetGhToken, true);

  const rawRow = sqlite.prepare("SELECT target_gh_token_enc FROM road_projects WHERE slug = 'proj-2org'").get();
  assert.ok(rawRow.target_gh_token_enc && !rawRow.target_gh_token_enc.includes('ghp_acme_prod_secret_99'), 'Target Org token must be encrypted in D1');

  // 3. Listing target-org-repos now queries acme-prod with decrypted acme-prod token
  const r2 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/projects/proj-2org/target-org-repos', {
    headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
  }), env);
  assert.equal(r2.status, 200);
  const d2 = await r2.json();
  assert.equal(d2.opsOrg, '2ndcortex-labs');
  assert.equal(d2.targetOrg, 'acme-prod');
  assert.equal(d2.isSeparateOrg, true);
  assert.deepEqual(d2.repos.map((r) => r.full_name), ['acme-prod/web-portal', 'acme-prod/api-core']);
  assert.ok(seenCalls.some((c) => c.url.includes('/orgs/acme-prod/repos') && c.authHdr === 'Bearer ghp_acme_prod_secret_99'));
} finally {
  globalThis.fetch = origFetch49;
}

const dashRes = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/', {
  headers: { 'Cf-Access-Jwt-Assertion': 'fake' },
}), env);
const dashHtml = await dashRes.text();
assert.ok(dashHtml.includes('id="rpr-target-org-bar"') && dashHtml.includes('id="rpr-org-repo-select"'));
const dashScript = dashHtml.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(dashScript);
new Function(dashScript[1]);
NODE_EOF
echo "2-Org GitHub Model & Target Repo Auto-Population tests passed!"

# 50. Multi-Works per CF Account (zone-filtered tunnel discovery, namespaced deploy) & CF Domain Auto-Picker
echo "50. Testing Multi-Works per CF Account isolation & Cloudflare Domain Auto-Picker..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { listWorkerTunnels } = await import('./templates/fleet-dashboard/worker.mjs');

const origFetch50 = globalThis.fetch;
globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.includes('/cfd_tunnel')) {
    return new Response(JSON.stringify({
      success: true,
      result: [
        { id: '11111111-1111-1111-1111-111111111111', name: 'cc-works-a-crew', status: 'healthy' },
        { id: '22222222-2222-2222-2222-222222222222', name: 'cc-works-b-crew', status: 'healthy' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (s.includes('/zones/zone-a/dns_records')) {
    return new Response(JSON.stringify({
      success: true,
      result: [
        { type: 'CNAME', name: 'works-a-crew.works-a.fyi', content: '11111111-1111-1111-1111-111111111111.cfargotunnel.com' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (s.includes('/zones/zone-empty/dns_records')) {
    return new Response(JSON.stringify({
      success: true,
      result: [],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify({ success: false }), { status: 404 });
};
try {
  const isolated = await listWorkerTunnels({
    CF_ACCOUNT_ID: 'acct-shared',
    CF_ZONE_ID: 'zone-a',
    CF_DOMAIN: 'works-a.fyi',
    CF_API_TOKEN: 'cf-tok',
  });
  assert.deepEqual(isolated.map((t) => t.slug), ['works-a-crew'], 'Shared CF account must only discover tunnels bound to THIS Works zone');

  const brandNewWorks = await listWorkerTunnels({
    CF_ACCOUNT_ID: 'acct-shared',
    CF_ZONE_ID: 'zone-empty',
    CF_DOMAIN: 'new-works.fyi',
    CF_API_TOKEN: 'cf-tok',
  });
  assert.deepEqual(brandNewWorks, [], 'Brand-new Works with 0 DNS tunnel CNAMEs in its zone must discover 0 Crews (never leak other Works tunnels)');
} finally {
  globalThis.fetch = origFetch50;
}

const orgSetupSh = fs.readFileSync('./scripts/works-setup-gsm.sh', 'utf8');
assert.ok(orgSetupSh.includes('pick_cf_domain_from_token') && orgSetupSh.includes('/zones?status=active'), 'works-setup-gsm.sh must auto-populate Cloudflare domains via GET /zones');
assert.ok(orgSetupSh.includes('PREFILL_CF_DOMAIN') && orgSetupSh.includes('PREFILL_CF_ZONE_ID') && orgSetupSh.includes('PREFILL_CF_ACCT_ID'));

const deploySh = fs.readFileSync('./scripts/deploy-dispatch.sh', 'utf8');
assert.ok(deploySh.includes('--namespace|--multi-works') && deploySh.includes('cc-dispatch-${WORKS_SAFE}') && deploySh.includes('cc-orders-${WORKS_SAFE}-db'));

const newWorksSkill = fs.readFileSync('./.agents/skills/new-works/SKILL.md', 'utf8');
assert.ok(newWorksSkill.includes('cc-dispatch-gcp-setup') && newWorksSkill.includes('cc-dispatch-works-setup') && newWorksSkill.includes('deploy-dispatch.sh'), 'new-works skill must orchestrate gcp-setup, org-setup, and deploy-dispatch');

const orgProfileSh = fs.readFileSync('./scripts/org-profile.sh', 'utf8');
assert.ok(orgProfileSh.includes('SHARED_SECRET="cc-dispatch-shared"') && orgProfileSh.includes('ADMIN_SECRET="cc-dispatch-admin"'), 'org-profile.sh must default to cc-dispatch-* secrets');
const loadEnvSh = fs.readFileSync('./scripts/load-env.sh', 'utf8');
assert.ok(loadEnvSh.includes('"cc-dispatch-shared" "cce-orchestrator-shared"'), 'load-env.sh must support cc-dispatch-* with legacy cce-orchestrator-* fallback');
NODE_EOF
echo "Multi-Works per CF Account & Cloudflare Domain Auto-Picker tests passed!"

# 51. Monotonic Subscription Send-Slot Ticket Server (20–120s randomized pacing)
echo "51. Testing Monotonic Subscription Send-Slot Ticket Server (/api/sub-ticket/:slug/reserve)..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const { default: worker, deriveWorkerToken } = await import('./templates/fleet-dashboard/worker.mjs');
const obMod = await import('./templates/fleet-dashboard/orderbook.mjs');

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(fs.readFileSync('./templates/fleet-dashboard/schema.sql', 'utf8'));
const db = {
  prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...args) { bound = args; return stmt; },
      async first() { return sqlite.prepare(sql).get(...bound) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...bound) }; },
      async run() {
        const info = sqlite.prepare(sql).run(...bound);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    };
    return stmt;
  },
};

const env = {
  DB: db,
  CF_DOMAIN: 'mytunnels.fyi',
  MCP_BASE_SECRET: 'test-sub-ticket-secret-51',
};

const tokA = await deriveWorkerToken(env.MCP_BASE_SECRET, 'crew-a');
const tokB = await deriveWorkerToken(env.MCP_BASE_SECRET, 'crew-b');
const tokC = await deriveWorkerToken(env.MCP_BASE_SECRET, 'crew-c');

// 1. Unauthorized rejected
const unauth = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/sub-ticket/crew-a/reserve', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer bad-tok' },
  body: JSON.stringify({ accountKey: 'sub:alice@example.com' }),
}), env);
assert.equal(unauth.status, 401);

// 2. First SUB crew gets seq 1, waitMs 0 immediately
const r1 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/sub-ticket/crew-a/reserve', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
  body: JSON.stringify({ accountKey: 'sub:alice@example.com' }),
}), env);
assert.equal(r1.status, 200);
const t1 = await r1.json();
assert.equal(t1.ok, true);
assert.equal(t1.seq, 1);
assert.equal(t1.waitMs, 0);

// 3. Second SUB crew on SAME subscription immediately after gets seq 2 and 20–120s spacing
const r2 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/sub-ticket/crew-b/reserve', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokB}` },
  body: JSON.stringify({ accountKey: 'sub:alice@example.com' }),
}), env);
assert.equal(r2.status, 200);
const t2 = await r2.json();
assert.equal(t2.ok, true);
assert.equal(t2.seq, 2);
assert.ok(t2.waitMs >= 19000 && t2.waitMs <= 121000, `expected 20–120s waitMs, got ${t2.waitMs}`);
assert.ok(t2.sendAtMs >= t1.sendAtMs + 20000, 'sendAtMs must be monotonically spaced by >=20s');
assert.equal(t2.previousCrewSlug, 'crew-a');

// 4. Third SUB crew on a DIFFERENT subscription gets seq 1, waitMs 0 (independent queue)
const r3 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/sub-ticket/crew-c/reserve', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokC}` },
  body: JSON.stringify({ accountKey: 'sub:bob@example.com' }),
}), env);
const t3 = await r3.json();
assert.equal(t3.ok, true);
assert.equal(t3.seq, 1);
assert.equal(t3.waitMs, 0);

// 5. API crews use fixed minimal pacing (2s default, zero jitter) under api:<provider> bucket
const rApi1 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/sub-ticket/crew-a/reserve', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
  body: JSON.stringify({ accountKey: 'api:openscale.so' }),
}), env);
const tApi1 = await rApi1.json();
assert.equal(tApi1.ok, true);
assert.equal(tApi1.seq, 1);
assert.equal(tApi1.waitMs, 0);

const rApi2 = await worker.fetch(new Request('https://cc-dispatch-works.mytunnels.fyi/api/sub-ticket/crew-b/reserve', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokB}` },
  body: JSON.stringify({ accountKey: 'api:openscale.so' }),
}), env);
const tApi2 = await rApi2.json();
assert.equal(tApi2.ok, true);
assert.equal(tApi2.seq, 2);
assert.equal(tApi2.gapMs, 2000, 'API crews must use fixed minimal 2s pacing with zero jitter');
assert.equal(tApi2.sendAtMs, tApi1.sendAtMs + 2000);

// 6. Verify gateway.mjs & mcp-call.sh wire both sub: and api: ticket buckets cleanly
const gwSrc = fs.readFileSync('./templates/railway-worker/gateway.mjs', 'utf8');
assert.ok(gwSrc.includes('acquireSubSendTicketIfNeeded') && gwSrc.includes('SUB_TICKET_WAIT') && gwSrc.includes('api:${apiBucket}'));
const mcpSrc = fs.readFileSync('./scripts/mcp-call.sh', 'utf8');
assert.ok(mcpSrc.includes('X-Sub-Ticket-Seq') && mcpSrc.includes('X-Sub-Ticket-Send-At'));
NODE_EOF
echo "Monotonic Subscription Send-Slot Ticket Server tests passed!"

# 52. Native Per-Works Cloudflare Zero Trust Access Management (Operators + Preview-Only Tiers)
echo "52. Testing Native Per-Works Cloudflare Zero Trust Access (multi-host apps, Service Auth, & tier split)..."
node --no-warnings --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
const { buildWorksHostnames, syncWorksCloudflareAccess } = await import('./templates/fleet-dashboard/access.mjs');

const hosts = buildWorksHostnames({
  dashboardHost: 'cc-dispatch-alpha.example.com',
  domain: 'example.com',
  crewSlugs: ['web', 'api'],
});
assert.equal(hosts.dashboard, 'cc-dispatch-alpha.example.com');
assert.deepEqual(hosts.terminals, ['api.example.com', 'web.example.com']);
assert.deepEqual(hosts.previews, ['api-preview.example.com', 'web-preview.example.com']);

// Mock Cloudflare Access API
const cfApps = [];
const cfPolicies = [
  { id: 'pol-svc', name: 'Service Auth', decision: 'non_identity', reusable: true, include: [{ service_token: { token_id: 'tok-1' } }] },
];
let nextId = 1;
const mockFetch = async (url, init = {}) => {
  const u = String(url);
  const method = String(init.method || 'GET').toUpperCase();
  const body = init.body ? JSON.parse(init.body) : null;
  if (u.endsWith('/access/service_tokens')) {
    return new Response(JSON.stringify({ success: true, result: [{ id: 'tok-1', client_id: 'cid-works' }] }), { status: 200 });
  }
  if (u.endsWith('/access/policies') && method === 'GET') {
    return new Response(JSON.stringify({ success: true, result: cfPolicies }), { status: 200 });
  }
  if (u.endsWith('/access/policies') && method === 'POST') {
    const p = { id: `pol-${nextId++}`, reusable: true, ...body };
    cfPolicies.push(p);
    return new Response(JSON.stringify({ success: true, result: p }), { status: 200 });
  }
  if (u.includes('/access/policies/') && method === 'PUT') {
    const id = u.split('/').pop();
    const idx = cfPolicies.findIndex((p) => p.id === id);
    if (idx >= 0) cfPolicies[idx] = { ...cfPolicies[idx], ...body };
    return new Response(JSON.stringify({ success: true, result: cfPolicies[idx] }), { status: 200 });
  }
  if (u.endsWith('/access/apps') && method === 'GET') {
    return new Response(JSON.stringify({ success: true, result: cfApps }), { status: 200 });
  }
  if (u.endsWith('/access/apps') && method === 'POST') {
    const a = { id: `app-${nextId++}`, ...body };
    cfApps.push(a);
    return new Response(JSON.stringify({ success: true, result: a }), { status: 200 });
  }
  if (u.includes('/access/apps/') && method === 'PUT') {
    const id = u.split('/').pop();
    const idx = cfApps.findIndex((a) => a.id === id);
    if (idx >= 0) cfApps[idx] = { ...cfApps[idx], ...body };
    return new Response(JSON.stringify({ success: true, result: cfApps[idx] }), { status: 200 });
  }
  if (u.includes('/access/apps/') && method === 'DELETE') {
    const id = u.split('/').pop();
    const idx = cfApps.findIndex((a) => a.id === id);
    if (idx >= 0) cfApps.splice(idx, 1);
    return new Response(JSON.stringify({ success: true, result: { id } }), { status: 200 });
  }
  return new Response(JSON.stringify({ success: false, errors: [{ message: `Unexpected ${method} ${u}` }] }), { status: 404 });
};

const env = { CF_API_TOKEN: 'tok', CF_ACCOUNT_ID: 'acc-1', CF_ACCESS_CLIENT_ID: 'cid-works', ORG_NAME: 'alpha' };

// 1. Operators only -> unified single Works Access App covering Dashboard + Terminals + Previews + Service Auth
const s1 = await syncWorksCloudflareAccess(env, {
  worksLabel: 'alpha',
  dashboardHost: 'cc-dispatch-alpha.example.com',
  domain: 'example.com',
  crewSlugs: ['web'],
  members: [{ email: 'owner@example.com', role: 'operator' }, { email: 'teammate@example.com', role: 'operator' }],
  fetchImpl: mockFetch,
});
assert.equal(s1.mode, 'unified_works');
assert.equal(s1.serviceAuthAttached, true);
assert.equal(cfApps.length, 1);
assert.deepEqual(cfApps[0].destinations.map((d) => d.uri), ['cc-dispatch-alpha.example.com', 'web.example.com', 'web-preview.example.com']);
assert.ok(cfApps[0].policies.some((p) => p.id === 'pol-svc'), 'Service Auth policy must stay attached');

// 2. Add a Preview-Only viewer -> splits previews into dedicated Previews App (Operators + Viewer) with zero duplicate destinations
const s2 = await syncWorksCloudflareAccess(env, {
  worksLabel: 'alpha',
  dashboardHost: 'cc-dispatch-alpha.example.com',
  domain: 'example.com',
  crewSlugs: ['web'],
  members: [
    { email: 'owner@example.com', role: 'operator' },
    { email: 'client@example.com', role: 'preview' },
  ],
  fetchImpl: mockFetch,
});
assert.equal(s2.mode, 'split_operator_and_preview');
assert.equal(cfApps.length, 2);
assert.deepEqual(s2.operatorsApp.hostnames, ['cc-dispatch-alpha.example.com', 'web.example.com']);
assert.deepEqual(s2.previewsApp.hostnames, ['web-preview.example.com']);

// 3. Remove all members -> cleans up Works-specific apps so wildcard fallback resumes
const s3 = await syncWorksCloudflareAccess(env, {
  worksLabel: 'alpha',
  dashboardHost: 'cc-dispatch-alpha.example.com',
  domain: 'example.com',
  crewSlugs: ['web'],
  members: [],
  fetchImpl: mockFetch,
});
assert.equal(s3.mode, 'wildcard_fallback');
assert.equal(cfApps.length, 0);
NODE_EOF
echo "Native Per-Works Cloudflare Zero Trust Access tests passed!"

echo "53. Testing Shared CF Access Bypass isolation, fail-closed GSM single-key update, & Service Token format guards..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const deploySh = fs.readFileSync('./scripts/deploy-dispatch.sh', 'utf8');
assert.ok(deploySh.includes('CC Dispatch Works (${hostname}) — Token-Gated Public Endpoints'), 'deploy-dispatch.sh must namespace Access Bypass app per hostname');
assert.ok(deploySh.includes('per_page=100&page='), 'deploy-dispatch.sh must paginate Cloudflare Access apps');
assert.ok(deploySh.includes('foreignHosts.length > 0') && deploySh.includes('Refusing to overwrite it'), 'deploy-dispatch.sh must fail closed when a matched app owns another Works host');
assert.ok(deploySh.includes('matching.length > 1') && deploySh.includes('Deduplicate them'), 'deploy-dispatch.sh must fail closed on duplicate matching Bypass apps');
assert.ok(deploySh.includes('Pre-flight: verifying Cloudflare Access gate'), 'deploy-dispatch.sh must check wildcard Access gate before wrangler deploy');
assert.ok(!deploySh.includes('"${DOMAIN}"'), 'deploy-dispatch.sh must use CLEAN_DOMAIN, never unbound DOMAIN');
assert.ok(deploySh.includes('wrangler whoami'), 'deploy-dispatch.sh must pre-flight Wrangler auth before touching D1/Workers');
assert.ok(deploySh.includes('Access Gate:') && deploySh.includes('Access Bypass:'), 'deploy-dispatch.sh must surface Access Gate & Bypass status separately from Worker deploy');

const setupSh = fs.readFileSync('./scripts/works-setup-gsm.sh', 'utf8');
assert.ok(!setupSh.includes('Select Cloudflare domain [1-${#z_names[@]} or 0]" "1"'), 'works-setup-gsm.sh must not default multi-zone Cloudflare picker to option 1');
assert.ok(setupSh.includes('--set-shared-key') && setupSh.includes('--set-admin-key'), 'works-setup-gsm.sh must support both --set-shared-key and --set-admin-key');
assert.ok(setupSh.includes('--github-org') && setupSh.includes('SCL_GITHUB_ORG='), 'works-setup-gsm.sh must support --github-org when GH org differs from Works slug');
assert.ok(setupSh.includes('validate_cf_service_token_id') && setupSh.includes('[0-9a-fA-F]{32}\\.access'), 'works-setup-gsm.sh must validate 32-hex + .access Service Token Client ID');
assert.ok(setupSh.includes('--format=json') && setupSh.includes("Buffer.from(b64, 'base64')"), 'works-setup-gsm.sh must decode GSM payload.data base64 and fail closed');

// Unit-test the base64 JSON merge logic (CRLF, duplicate keys, missing key, and fail-closed empty payload)
function mergeGsmJson(rawJson, key, val) {
  const parsed = JSON.parse(rawJson);
  const b64 = parsed?.payload?.data;
  if (typeof b64 !== 'string' || !b64.trim()) throw new Error('empty payload');
  const existing = Buffer.from(b64, 'base64').toString('utf8').replace(/\r\n?/g, '\n');
  if (!existing.trim()) throw new Error('empty decoded');
  const lines = existing.split('\n').filter((l) => l.trim() !== '');
  const next = [];
  let replaced = false;
  for (const line of lines) {
    if (line.startsWith(key + '=')) {
      if (!replaced) { next.push(`${key}=${val}`); replaced = true; }
    } else {
      next.push(line);
    }
  }
  if (!replaced) next.push(`${key}=${val}`);
  return next.join('\n');
}

const sampleB64 = Buffer.from('SCL_CF_DOMAIN=einsteinian.dev\r\nSCL_CF_ACCESS_CLIENT_ID=bad1\r\nSCL_CF_ACCESS_CLIENT_ID=bad2\r\nSCL_SUPER_DOCS_REPO=einsteinian-dev/super-docs\r\n').toString('base64');
const merged1 = mergeGsmJson(JSON.stringify({ payload: { data: sampleB64 } }), 'SCL_CF_ACCESS_CLIENT_ID', '0123456789abcdef0123456789abcdef.access');
assert.equal(merged1, 'SCL_CF_DOMAIN=einsteinian.dev\nSCL_CF_ACCESS_CLIENT_ID=0123456789abcdef0123456789abcdef.access\nSCL_SUPER_DOCS_REPO=einsteinian-dev/super-docs');
const merged2 = mergeGsmJson(JSON.stringify({ payload: { data: sampleB64 } }), 'SCL_GITHUB_ORG', 'einsteinian-dev');
assert.ok(merged2.endsWith('\nSCL_GITHUB_ORG=einsteinian-dev'));
assert.throws(() => mergeGsmJson(JSON.stringify({ payload: { data: '' } }), 'SCL_CF_DOMAIN', 'x'), /empty payload/);

// Verify Works-level cc-dispatch-guidebooks, Works-level ORG_GUIDEBOOKS_REPO RO reference, Project-level Commissioner guidebooks (membrane-pure), & Crew RO .project-guidebooks sync
assert.ok(setupSh.includes('DEFAULT_SUPER_DOCS_REPO="${GITHUB_ORG}/cc-dispatch-super-docs"'), 'works-setup-gsm.sh must default super-docs repo to cc-dispatch-super-docs');
assert.ok(deploySh.includes('cc-dispatch-super-docs'), 'deploy-dispatch.sh must default fallback super-docs repo to cc-dispatch-super-docs');
assert.ok(deploySh.includes('ORG_GUIDEBOOKS_REPO'), 'deploy-dispatch.sh must bind optional SCL_ORG_GUIDEBOOKS_REPO to ORG_GUIDEBOOKS_REPO');
const {
  discoverWorksGuidebookTemplatesRepo,
  isGuidebooksTemplateRepoName,
  listOrgReferenceGuidebooks,
  readOrgReferenceGuidebook,
  writeProjectGuidebook,
} = await import('./templates/fleet-dashboard/docs.mjs');
const { syncProjectGuidebooksToWorkspace } = await import('./templates/railway-worker/crew-repos.mjs');
const gbFound = await discoverWorksGuidebookTemplatesRepo(
  { GITHUB_ORG: 'acme-org', ORG_NAME: 'acme-org', SUPER_DOCS_RW_TOKEN: 'ghp_test' },
  {
    fetchImpl: async (u) => {
      if (String(u).endsWith('/repos/acme-org/cc-dispatch-guidebooks')) {
        return new Response(JSON.stringify({ html_url: 'https://github.com/acme-org/cc-dispatch-guidebooks', archived: false }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  }
);
assert.equal(gbFound, 'https://github.com/acme-org/cc-dispatch-guidebooks');
const initReposSh = fs.readFileSync('./scripts/init-works-repos.sh', 'utf8');
assert.ok(initReposSh.includes('templates/cc-dispatch-super-docs-skeleton') && initReposSh.includes('cc-dispatch-super-docs') && initReposSh.includes('cc-dispatch-guidebooks'), 'init-works-repos.sh must seed cc-dispatch-super-docs from local templates/cc-dispatch-super-docs-skeleton and create cc-dispatch-guidebooks');
assert.equal(isGuidebooksTemplateRepoName('cc-dispatch-guidebooks'), true);
assert.equal(isGuidebooksTemplateRepoName('my-app-repo'), false);

// Works-level ORG_GUIDEBOOKS_REPO (read-only reference; unset by default)
const orgGbUnset = await listOrgReferenceGuidebooks({});
assert.equal(orgGbUnset.configured, false);
const orgGbSet = await listOrgReferenceGuidebooks(
  { ORG_GUIDEBOOKS_REPO: 'acme-org/shared-sops', SUPER_DOCS_RO_TOKEN: 'ghp_test' },
  {
    fetchImpl: async (u) => {
      if (String(u).endsWith('/repos/acme-org/shared-sops/contents')) {
        return new Response(JSON.stringify([{ type: 'file', name: 'edge-apis.md' }, { type: 'file', name: 'README.md' }]), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  }
);
assert.equal(orgGbSet.configured, true);
assert.deepEqual(orgGbSet.slugs, ['edge-apis']);
const orgGbRead = await readOrgReferenceGuidebook(
  { ORG_GUIDEBOOKS_REPO: 'acme-org/shared-sops', SUPER_DOCS_RO_TOKEN: 'ghp_test' },
  'edge-apis',
  {
    fetchImpl: async () => new Response('# Edge APIs\nUse Workers.\n', { status: 200 }),
  }
);
assert.equal(orgGbRead.ok, true);
assert.equal(orgGbRead.source, 'org');

// Project-level mandated guidebook write rejects Super/Commissioner/Dispatch membrane leaks
await assert.rejects(
  () => writeProjectGuidebook(
    { SUPER_DOCS_REPO: 'acme-org/cc-dispatch-super-docs', SUPER_DOCS_RW_TOKEN: 'ghp_test' },
    'alpha',
    'api-sop',
    '# API SOP\nSee northstar.md and Superintendent.\n'
  ),
  /membrane-pure/i
);
// Valid membrane-pure Project guidebook commits to projects/<project>/guidebooks/<slug>.md
let committedProjGbPath = '';
const projGbRes = await writeProjectGuidebook(
  { SUPER_DOCS_REPO: 'acme-org/cc-dispatch-super-docs', SUPER_DOCS_RW_TOKEN: 'ghp_test' },
  'alpha',
  'api-sop',
  '# API SOP\nUse strict JSON envelopes.\n',
  {
    fetchImpl: async (u, init = {}) => {
      if (init.method === 'PUT') {
        committedProjGbPath = String(u);
        return new Response(JSON.stringify({ commit: { sha: 'abcdef1234567' }, content: { html_url: 'https://github.com/acme-org/cc-dispatch-super-docs/blob/main/projects/alpha/guidebooks/api-sop.md' } }), { status: 201 });
      }
      return new Response('{}', { status: 404 });
    },
  }
);
assert.equal(projGbRes.ok, true);
assert.ok(committedProjGbPath.includes('/contents/projects/alpha/guidebooks/api-sop.md'));

// Curated read-only Crew sync writes 0444 files into .project-guidebooks and prunes stale files
const tmpGbWs = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-proj-gb-'));
try {
  const s1 = syncProjectGuidebooksToWorkspace(tmpGbWs, [
    { slug: 'api-sop', content: '# API SOP\nStrict JSON.' },
    { slug: 'old-sop', content: '# Old SOP' },
  ]);
  assert.equal(s1.count, 2);
  assert.ok(fs.existsSync(path.join(tmpGbWs, '.project-guidebooks', 'api-sop.md')));
  const s2 = syncProjectGuidebooksToWorkspace(tmpGbWs, [
    { slug: 'api-sop', content: '# API SOP v2\nStrict JSON.' },
  ]);
  assert.equal(s2.count, 1);
  assert.equal(fs.existsSync(path.join(tmpGbWs, '.project-guidebooks', 'old-sop.md')), false);
  assert.ok(fs.readFileSync(path.join(tmpGbWs, '.project-guidebooks', 'api-sop.md'), 'utf8').includes('API SOP v2'));
} finally {
  fs.rmSync(tmpGbWs, { recursive: true, force: true });
}
NODE_EOF
echo "Shared CF Access Bypass isolation, fail-closed GSM single-key update, & Service Token format tests passed!"

echo "54. Testing 26-hour idle Claude Sub auto-logout watchdog..."
node --input-type=module << 'NODE_EOF'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkAndPerformIdleClaudeLogout,
  resolveIdleLogoutHours,
} from './templates/railway-worker/gateway.mjs';
import { readTelemetry } from './templates/railway-worker/orchestration-control.mjs';

// Dockerfile sets default CLAUDE_IDLE_LOGOUT_HOURS=26
const dockerfile = fs.readFileSync('./templates/railway-worker/Dockerfile', 'utf8');
assert.ok(dockerfile.includes('ENV CLAUDE_IDLE_LOGOUT_HOURS=26'), 'Dockerfile must default CLAUDE_IDLE_LOGOUT_HOURS=26');
assert.equal(resolveIdleLogoutHours(undefined), 26);
assert.equal(resolveIdleLogoutHours(''), 26);
assert.equal(resolveIdleLogoutHours('0'), 0);
assert.equal(resolveIdleLogoutHours('-5'), 0);
assert.equal(resolveIdleLogoutHours('12'), 12);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-idle-logout-'));
try {
  const xdgDir = path.join(tmpRoot, '.config');
  const cfgDir = path.join(xdgDir, 'claude');
  fs.mkdirSync(cfgDir, { recursive: true });
  const credsPath = path.join(cfgDir, '.credentials.json');
  const pausedCredsPath = path.join(cfgDir, '.credentials.json.paused');
  const stateFile = path.join(tmpRoot, 'claude-state.json');
  const lockFile = path.join(cfgDir, 'orchestration-lock.json');
  const telemetryFile = path.join(cfgDir, 'telemetry.json');

  const baseNowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const H = 3600_000;
  const setOldCreds = (ageHours) => {
    fs.writeFileSync(credsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'tok_test' } }));
    const oldDate = new Date(baseNowMs - ageHours * H);
    fs.utimesSync(credsPath, oldDate, oldDate);
  };

  // Case 1: CLAUDE_IDLE_LOGOUT_HOURS=0 disables watchdog completely
  setOldCreds(40);
  fs.writeFileSync(stateFile, JSON.stringify({ state: 'idle', claudeActivity: 'idle', updatedAt: new Date(baseNowMs - 40 * H).toISOString() }));
  const disabledRes = checkAndPerformIdleClaudeLogout({
    nowMs: baseNowMs,
    idleHours: 0,
    env: { XDG_CONFIG_HOME: xdgDir, CLAUDE_CONFIG_DIR: cfgDir },
    configDir: cfgDir,
    stateFile,
    lockFile,
    telemetryFile,
    terminalActivityAtMs: 0,
  });
  assert.equal(disabledRes.loggedOut, false);
  assert.equal(disabledRes.reason, 'disabled');
  assert.equal(fs.existsSync(credsPath), true, 'disabled watchdog must preserve credentials');

  // Case 2: Active turn (claudeActivity === 'working') must NEVER be interrupted even >26h
  setOldCreds(30);
  fs.writeFileSync(stateFile, JSON.stringify({ state: 'working', claudeActivity: 'working', updatedAt: new Date(baseNowMs - 30 * H).toISOString() }));
  const workingRes = checkAndPerformIdleClaudeLogout({
    nowMs: baseNowMs,
    idleHours: 26,
    env: { XDG_CONFIG_HOME: xdgDir, CLAUDE_CONFIG_DIR: cfgDir },
    configDir: cfgDir,
    stateFile,
    lockFile,
    telemetryFile,
    terminalActivityAtMs: 0,
  });
  assert.equal(workingRes.loggedOut, false);
  assert.equal(workingRes.reason, 'claude_working');
  assert.equal(fs.existsSync(credsPath), true, 'working session must never be logged out');

  // Case 3: Metered API / AI Gateway broker Crew is untouched
  setOldCreds(40);
  fs.writeFileSync(stateFile, JSON.stringify({ state: 'idle', claudeActivity: 'idle', updatedAt: new Date(baseNowMs - 40 * H).toISOString() }));
  const brokerRes = checkAndPerformIdleClaudeLogout({
    nowMs: baseNowMs,
    idleHours: 26,
    env: {
      XDG_CONFIG_HOME: xdgDir,
      CLAUDE_CONFIG_DIR: cfgDir,
      CC_BILLING_MODE: 'broker',
      ANTHROPIC_BASE_URL: 'https://cc-dispatch-works.example.com/api/llm/crew-1',
      ANTHROPIC_AUTH_TOKEN: 'broker-tok',
    },
    configDir: cfgDir,
    stateFile,
    lockFile,
    telemetryFile,
    terminalActivityAtMs: 0,
  });
  assert.equal(brokerRes.loggedOut, false);
  assert.equal(brokerRes.reason, 'not_interactive');
  assert.equal(fs.existsSync(credsPath), true, 'broker crew must never be touched by idle sub logout');

  // Case 4: Idle < 26h (25h since last turn/reply) stays signed in
  setOldCreds(30);
  fs.writeFileSync(stateFile, JSON.stringify({ state: 'idle', claudeActivity: 'idle', updatedAt: new Date(baseNowMs - 30 * H).toISOString() }));
  fs.writeFileSync(telemetryFile, JSON.stringify({
    orchestrator: { lastSentAt: new Date(baseNowMs - 25 * H).toISOString() },
    claude: { lastReplyAt: new Date(baseNowMs - 25.5 * H).toISOString() },
  }));
  const underRes = checkAndPerformIdleClaudeLogout({
    nowMs: baseNowMs,
    idleHours: 26,
    env: { XDG_CONFIG_HOME: xdgDir, CLAUDE_CONFIG_DIR: cfgDir },
    configDir: cfgDir,
    stateFile,
    lockFile,
    telemetryFile,
    terminalActivityAtMs: 0,
  });
  assert.equal(underRes.loggedOut, false);
  assert.equal(underRes.reason, 'active_within_window');
  assert.equal(fs.existsSync(credsPath), true, 'session idle 25h (<26h) must remain signed in');

  // Case 4b: Recent /terminal activity resets the idle window even if Claude turns are old
  const termActiveRes = checkAndPerformIdleClaudeLogout({
    nowMs: baseNowMs,
    idleHours: 26,
    env: { XDG_CONFIG_HOME: xdgDir, CLAUDE_CONFIG_DIR: cfgDir },
    configDir: cfgDir,
    stateFile,
    lockFile,
    telemetryFile,
    terminalActivityAtMs: baseNowMs - 2 * H,
  });
  assert.equal(termActiveRes.loggedOut, false);
  assert.equal(termActiveRes.reason, 'active_within_window');

  // Case 5: Interactive Claude Sub idle >= 26h (26.5h) gracefully exits tmux Claude, runs claude auth logout, removes credentials, and records telemetry
  setOldCreds(28);
  fs.writeFileSync(pausedCredsPath, '{"stale":true}');
  fs.writeFileSync(stateFile, JSON.stringify({ state: 'idle', claudeActivity: 'idle', updatedAt: new Date(baseNowMs - 27 * H).toISOString() }));
  fs.writeFileSync(telemetryFile, JSON.stringify({
    orchestrator: { lastSentAt: new Date(baseNowMs - 26.5 * H).toISOString() },
    claude: { lastReplyAt: new Date(baseNowMs - 26.5 * H).toISOString(), lastTurnStartedAt: new Date(baseNowMs - 26.6 * H).toISOString() },
  }));
  const sentExits = [];
  const logoutCalls = [];
  const overRes = checkAndPerformIdleClaudeLogout({
    nowMs: baseNowMs,
    idleHours: 26,
    env: { XDG_CONFIG_HOME: xdgDir, CLAUDE_CONFIG_DIR: cfgDir },
    configDir: cfgDir,
    stateFile,
    lockFile,
    telemetryFile,
    terminalActivityAtMs: baseNowMs - 27 * H,
    inspectPane: () => ({ ok: true, session: 'claude-work', paneId: '%0', paneStatus: 'claude_running' }),
    sendExit: (targetPane) => { sentExits.push(targetPane); return true; },
    runLogout: (dir) => { logoutCalls.push(dir); return { status: 0 }; },
  });
  assert.equal(overRes.loggedOut, true);
  assert.equal(overRes.reason, 'idle_timeout');
  assert.equal(overRes.exitedPane, true);
  assert.deepEqual(sentExits, ['%0'], 'should send /exit to running idle Claude tmux pane');
  assert.deepEqual(logoutCalls, [cfgDir], 'should invoke claude auth logout with CLAUDE_CONFIG_DIR');
  assert.equal(fs.existsSync(credsPath), false, '.credentials.json must be removed');
  assert.equal(fs.existsSync(pausedCredsPath), false, '.credentials.json.paused must be removed');
  const telAfter = readTelemetry(telemetryFile);
  assert.equal(telAfter.claude.idleLogoutAt, new Date(baseNowMs).toISOString());
  assert.equal(telAfter.claude.idleLogoutReason, 'idle_timeout');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
NODE_EOF
echo "26-hour idle Claude Sub auto-logout watchdog tests passed!"

echo "VALIDATION PASSED SUCCESSFULLY."
