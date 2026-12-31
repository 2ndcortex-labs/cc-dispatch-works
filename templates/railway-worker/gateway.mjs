import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import {
  detectWorkerBilling,
  evaluateRationing,
  getClaudeStateFile,
  getOrchestrationLockFile,
  getTelemetryFile,
  readMergedClaudeState,
  readOrchestrationLock,
  readRationPolicy,
  readTelemetry,
  registerAgPromptTicket,
  requestOperatorFeedback,
  setOrchestrationPaused,
  submitOperatorFeedback,
  summarizeTelemetry,
  updateTelemetry,
  writeAtomicJson,
  writeRationPolicy,
} from './orchestration-control.mjs';
import {
  createPreviewServer,
  getPreviewSummary,
} from './preview-server.mjs';
import {
  readCrewSecretsStatus,
  renderToolingSecretsPage,
  syncCrewSecrets,
} from './crew-secrets.mjs';
import {
  readCrewReposStatus,
  syncCrewRepos,
} from './crew-repos.mjs';

const PORT = Number(process.env.PORT ?? 8080);
const PREVIEW_PORT = Number(process.env.PREVIEW_PORT ?? 8081);
const HOST = process.env.HOST || '127.0.0.1';
const EXPECTED_TOKEN = process.env.MCP_BEARER_TOKEN || '';

const TMUX_READ_ONLY_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'resources/list',
  'resources/read',
  'prompts/list',
]);

const TMUX_READ_ONLY_TOOLS = new Set([
  'list-sessions',
  'find-session',
  'list-windows',
  'list-panes',
  'capture-pane',
  'get-command-result',
]);

export function readClaudeState(stateFile = getClaudeStateFile()) {
  return readMergedClaudeState(stateFile, getOrchestrationLockFile());
}

const UPDATES_CACHE_TTL_MS = 10 * 60 * 1000;
let updatesCache = {
  checkedAtMs: 0,
  inFlight: false,
  data: null,
};

export function compareSemver(aRaw = '', bRaw = '') {
  const parse = (s) => {
    const m = String(s || '').match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const a = parse(aRaw);
  const b = parse(bRaw);
  if (!a || !b) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return 1;
    if (a[i] < b[i]) return -1;
  }
  return 0;
}

export function buildUpdatesSummary({
  workerFlavor = 'corhub',
  corhubLocalSha = '',
  corhubRemoteSha = '',
  claudeLocalVersion = '',
  claudeLatestVersion = '',
  checkedAt = new Date().toISOString(),
} = {}) {
  const isBare = workerFlavor === 'bare' || workerFlavor === 'utility' || workerFlavor === 'solo' || workerFlavor === 'express';
  const localShort = String(corhubLocalSha || '').trim().slice(0, 7);
  const remoteShort = String(corhubRemoteSha || '').trim().slice(0, 7);
  const corhubUpdateAvailable = !isBare && Boolean(localShort && remoteShort && localShort !== remoteShort);
  const corhubStatus = isBare
    ? 'not_applicable'
    : (localShort && remoteShort ? (corhubUpdateAvailable ? 'update_available' : 'up_to_date') : 'unknown');

  const ccLocal = String(claudeLocalVersion || '').trim();
  const ccLatest = String(claudeLatestVersion || '').trim();
  const ccUpdateAvailable = Boolean(ccLocal && ccLatest && compareSemver(ccLatest, ccLocal) > 0);
  const ccStatus = ccLocal && ccLatest ? (ccUpdateAvailable ? 'update_available' : 'up_to_date') : 'unknown';

  return {
    checkedAt,
    corhub: {
      applicable: !isBare,
      localSha: localShort,
      remoteSha: remoteShort,
      updateAvailable: corhubUpdateAvailable,
      status: corhubStatus,
    },
    claudeCode: {
      localVersion: ccLocal,
      latestVersion: ccLatest,
      updateAvailable: ccUpdateAvailable,
      status: ccStatus,
    },
  };
}

function execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 5000, ...options }, (err, stdout) => {
      if (err) resolve('');
      else resolve(String(stdout || '').trim());
    });
  });
}

async function refreshUpdatesInBackground() {
  if (updatesCache.inFlight || process.env.DISABLE_UPDATE_CHECKS === '1') return;
  updatesCache.inFlight = true;
  try {
    const rawFlavor = String(process.env.WORKER_FLAVOR || 'roadwork').trim().toLowerCase();
    const workerFlavor = (rawFlavor === 'bare' || rawFlavor === 'utility' || rawFlavor === 'solo' || rawFlavor === 'express') ? 'bare' : 'corhub';
    const wsDir = process.env.WORKSPACE_DIR || '/workspace';
    const corhubDir = path.join(wsDir, 'corhub');
    const claudeBin = process.env.CLAUDE_BIN || 'claude';

    let corhubLocalSha = '';
    let corhubRemoteSha = '';
    if (workerFlavor !== 'bare' && fs.existsSync(path.join(corhubDir, '.git'))) {
      [corhubLocalSha, corhubRemoteSha] = await Promise.all([
        execFileAsync('git', ['-C', corhubDir, 'rev-parse', 'HEAD'], { timeout: 3000 }),
        execFileAsync('git', ['-C', corhubDir, 'ls-remote', 'origin', 'HEAD'], {
          timeout: 5000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        }).then((out) => (out.split(/\s+/)[0] || '').trim()),
      ]);
    }

    const [ccVerRaw, ccLatest] = await Promise.all([
      execFileAsync(claudeBin, ['--version'], { timeout: 3000 }),
      fetch('https://registry.npmjs.org/@anthropic-ai/claude-code/latest', {
        signal: AbortSignal.timeout(4000),
        headers: { Accept: 'application/json' },
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => (d && typeof d.version === 'string' ? d.version.trim() : ''))
        .catch(() => ''),
    ]);
    const ccMatch = String(ccVerRaw || '').match(/(\d+\.\d+\.\d+)/);
    const claudeLocalVersion = ccMatch ? ccMatch[1] : '';

    updatesCache.data = buildUpdatesSummary({
      workerFlavor,
      corhubLocalSha,
      corhubRemoteSha,
      claudeLocalVersion,
      claudeLatestVersion: ccLatest,
      checkedAt: new Date().toISOString(),
    });
    updatesCache.checkedAtMs = Date.now();
  } catch {
    // Non-fatal advisory check
  } finally {
    updatesCache.inFlight = false;
  }
}

export function getUpdatesSummary({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (forceRefresh || !updatesCache.data || (now - updatesCache.checkedAtMs) > UPDATES_CACHE_TTL_MS) {
    refreshUpdatesInBackground().catch(() => {});
  }
  return updatesCache.data || buildUpdatesSummary({
    workerFlavor: String(process.env.WORKER_FLAVOR || 'roadwork').trim().toLowerCase(),
    checkedAt: '',
  });
}

function isClaudeReadyForInput(st, afterSeq, mode = 'turn') {
  if (mode === 'resume') {
    return st.orchestrationPaused === false;
  }
  if (mode === 'feedback') {
    return st.operatorFeedback?.waiting === false;
  }
  if (st.orchestrationPaused === true || st.operatorFeedback?.waiting === true) {
    return true;
  }
  return Number(st.seq || 0) > afterSeq && st.state !== 'working';
}

function handleClaudeStateWait(req, res, urlObj) {
  const afterSeq = Number.parseInt(urlObj.searchParams.get('afterSeq') || '0', 10) || 0;
  const rawMode = urlObj.searchParams.get('mode') || 'turn';
  const mode = rawMode === 'resume' || rawMode === 'feedback' ? rawMode : 'turn';
  const rawTimeout = Number.parseInt(urlObj.searchParams.get('timeout') || '45', 10);
  // Cap at 55s so long-polls never hit Cloudflare's 100s proxy idle timeout
  const timeoutSec = Math.min(Math.max(Number.isFinite(rawTimeout) ? rawTimeout : 45, 1), 55);
  const stateFile = getClaudeStateFile();

  const initial = readClaudeState(stateFile);
  if (isClaudeReadyForInput(initial, afterSeq, mode)) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ...initial, timedOut: false }));
  }

  let finished = false;
  let watcher = null;
  let pollInterval = null;
  let timeoutTimer = null;

  const cleanup = () => {
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
    }
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };

  const finish = (st, timedOut) => {
    if (finished) return;
    finished = true;
    cleanup();
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...st, timedOut }));
    }
  };

  const checkNow = () => {
    const cur = readClaudeState(stateFile);
    if (isClaudeReadyForInput(cur, afterSeq, mode)) {
      finish(cur, false);
    }
  };

  const dir = path.dirname(stateFile);
  const base = path.basename(stateFile);
  try {
    fs.mkdirSync(dir, { recursive: true });
    watcher = fs.watch(dir, (_eventType, filename) => {
      if (!filename || filename === base) {
        checkNow();
      }
    });
    watcher.on('error', () => {
      // Fallback pollInterval remains active
    });
  } catch {
    // Fallback pollInterval remains active
  }

  pollInterval = setInterval(checkNow, 500);
  timeoutTimer = setTimeout(() => {
    finish(readClaudeState(stateFile), true);
  }, timeoutSec * 1000);

  res.on('close', () => {
    if (!finished) {
      finished = true;
      cleanup();
    }
  });
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseGitHubRepoUrl(rawUrl = '') {
  const cleaned = String(rawUrl)
    .trim()
    .replace(/^https:\/\/[^/]*github\.com\//i, '')
    .replace(/^git@github\.com:/i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const parts = cleaned.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) return null;
  return { owner: parts[0], repo: parts[1] };
}

function getGitHubAuthPaths() {
  const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return {
    ghBin: process.env.GH_BIN || 'gh',
    gitBin: process.env.GIT_BIN || 'git',
    corhubAuthScript: process.env.CORHUB_AUTH_SCRIPT || path.join(workspaceDir, 'corhub/bin/corhub-github-auth'),
    credHelper: path.join(xdgConfigHome, 'corhub/corhub-git-credential'),
  };
}

function getWorkerFlavor() {
  const raw = String(process.env.WORKER_FLAVOR || 'roadwork').trim().toLowerCase();
  return (raw === 'bare' || raw === 'utility' || raw === 'solo' || raw === 'express') ? 'bare' : 'corhub';
}

function getGitHubStatusSummary() {
  const { ghBin, corhubAuthScript } = getGitHubAuthPaths();
  const isBare = getWorkerFlavor() === 'bare';
  const ghRes = spawnSync(ghBin, ['auth', 'status'], { encoding: 'utf8', timeout: 10000 });
  const ghOk = ghRes.status === 0;
  let hookOk = false;
  if (isBare) {
    hookOk = ghOk;
  } else if (fs.existsSync(corhubAuthScript)) {
    const hookRes = spawnSync(corhubAuthScript, ['--check'], { encoding: 'utf8', timeout: 10000 });
    hookOk = hookRes.status === 0;
  }
  const combined = `${ghRes.stdout || ''}\n${ghRes.stderr || ''}`;
  const acctMatch = combined.match(/account\s+([A-Za-z0-9_.-]+)/i);
  return {
    connected: ghOk && hookOk,
    ghLoggedIn: ghOk,
    gitHookedUp: hookOk,
    account: acctMatch ? acctMatch[1] : '',
  };
}

function renderGitHubAuthPage(prefillRepo = '', rawMode = '', rawPurpose = '') {
  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const status = getGitHubStatusSummary();
  const parsedRepo = prefillRepo ? parseGitHubRepoUrl(prefillRepo) : null;
  const repoLabel = parsedRepo ? `${parsedRepo.owner}/${parsedRepo.repo}` : '';
  const mode = rawMode === 'owner' || rawMode === 'primary'
    ? rawMode
    : (parsedRepo && !parsedRepo.repo.startsWith('nexus-') ? 'owner' : 'primary');
  const purpose = rawPurpose === 'target' || rawPurpose === 'reference' || rawPurpose === 'nexus'
    ? rawPurpose
    : (mode === 'primary' ? 'nexus' : 'target');

  const badgeText = status.connected
    ? (status.account ? `Primary Token Active (${status.account})` : 'Primary Token Active')
    : 'No Primary Token Saved';
  const statusBadge = status.connected
    ? `<span id="status-badge" class="badge ok">${escapeHtml(badgeText)}</span>`
    : `<span id="status-badge" class="badge warn">${escapeHtml(badgeText)}</span>`;

  const scopeLabel = purpose === 'reference' ? 'read-only access' : 'read/write access';
  const headingText = repoLabel
    ? `Grant ${slug} access to ${repoLabel}`
    : `Grant ${slug} GitHub repository access`;
  const introHtml = repoLabel
    ? `Paste a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">GitHub Fine-Grained Token</a> to grant Claude Code worker <strong>${escapeHtml(slug)}</strong> scoped ${escapeHtml(scopeLabel)} to <strong>${escapeHtml(repoLabel)}</strong>. Stored only on this worker's private disk—never logged, shared with other workers, or placed in chat.`
    : `Paste a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">GitHub Fine-Grained Token</a> to grant Claude Code worker <strong>${escapeHtml(slug)}</strong> scoped access to a specific GitHub repository. Stored only on this worker's private disk—never logged, shared with other workers, or placed in chat.`;
  const buttonLabel = repoLabel
    ? `Grant ${slug} access to ${repoLabel}`
    : `Save Scoped Token for ${slug}`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(slug)} — Repo Access${repoLabel ? ` (${escapeHtml(repoLabel)})` : ''}</title>
  <style>
    :root { color-scheme: dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0d1117; color: #e6edf3; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
    .card { width: 100%; max-width: 560px; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px 28px; box-shadow: 0 8px 24px rgba(0,0,0,0.4); }
    h1 { font-size: 19px; margin: 0 0 10px; line-height: 1.35; }
    .meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .badge { font-size: 12px; font-weight: 600; padding: 3px 9px; border-radius: 999px; }
    .badge.ok { background: #1f6feb33; color: #58a6ff; border: 1px solid #1f6feb; }
    .badge.warn { background: #d2992233; color: #e3b341; border: 1px solid #d29922; }
    .pill { font-size: 12px; padding: 3px 9px; border-radius: 999px; background: #21262d; color: #c9d1d9; border: 1px solid #30363d; }
    p, li { font-size: 14px; line-height: 1.5; color: #9da7b3; }
    strong { color: #e6edf3; }
    a { color: #58a6ff; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 16px 0 6px; color: #e6edf3; }
    input, select { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; font-size: 14px; }
    input:focus, select:focus { outline: none; border-color: #58a6ff; }
    .hint { font-size: 12px; color: #8b949e; margin-top: 4px; }
    button { margin-top: 20px; width: 100%; padding: 11px 16px; border-radius: 8px; border: none; background: #238636; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #2ea043; }
    button:disabled { opacity: 0.6; cursor: wait; }
    #result { margin-top: 16px; padding: 12px 14px; border-radius: 8px; font-size: 14px; display: none; white-space: pre-wrap; }
    #result.ok { display: block; background: #23863626; border: 1px solid #2ea043; color: #7ee787; }
    #result.err { display: block; background: #da363326; border: 1px solid #f85149; color: #ff7b72; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(headingText)}</h1>
    <div class="meta">
      <span class="pill">Worker: ${escapeHtml(slug)}</span>
      ${repoLabel ? `<span class="pill">Repo: ${escapeHtml(repoLabel)}</span>` : ''}
      ${statusBadge}
    </div>
    <p>${introHtml}</p>
    <form id="auth-form">
      <label for="mode">Access Scope</label>
      <select id="mode" name="mode">
        <option value="primary"${mode === 'primary' ? ' selected' : ''}>${getWorkerFlavor() === 'bare' ? 'Primary GitHub token (gh CLI &amp; git)' : `Primary project token (nexus-${escapeHtml(slug)} &amp; same-owner repos)`}</option>
        <option value="owner"${mode === 'owner' ? ' selected' : ''}>Additional GitHub owner token (target or private reference repo)</option>
      </select>

      <label for="repoUrl">Target Repository URL${mode === 'primary' ? ' (optional — verifies access to this exact repo)' : ' (required for additional owner)'}</label>
      <input id="repoUrl" name="repoUrl" type="url" autocomplete="off" value="${escapeHtml(prefillRepo)}" placeholder="${getWorkerFlavor() === 'bare' ? 'https://github.com/owner/repo' : `https://github.com/owner/nexus-${escapeHtml(slug)}`}" />
      <div class="hint">When filled in, this worker immediately verifies the token can access that exact repository.</div>

      <label for="token">GitHub Fine-Grained Token</label>
      <input id="token" name="token" type="password" autocomplete="off" required placeholder="github_pat_..." />
      <div class="hint">Never shown or logged. Contents: Read &amp; write for nexus/target repos; Read-only for reference repos.</div>

      <button id="submit-btn" type="submit">${escapeHtml(buttonLabel)}</button>
    </form>
    <div id="result" role="status"></div>
  </main>
  <script>
    const form = document.getElementById('auth-form');
    const modeEl = document.getElementById('mode');
    const tokenEl = document.getElementById('token');
    const repoEl = document.getElementById('repoUrl');
    const btn = document.getElementById('submit-btn');
    const badgeEl = document.getElementById('status-badge');
    const resultEl = document.getElementById('result');
    const defaultBtnLabel = btn.textContent;

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const token = tokenEl.value.trim();
      const repoUrl = repoEl.value.trim();
      const mode = modeEl.value;
      if (!token) return;

      btn.disabled = true;
      btn.textContent = repoUrl ? 'Verifying repo access & saving token...' : 'Verifying & saving token...';
      resultEl.className = '';
      resultEl.textContent = '';
      tokenEl.value = '';

      try {
        const res = await fetch(window.location.pathname, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ token, repoUrl, mode }),
        });
        const data = await res.json().catch(() => ({ error: 'Unexpected server response' }));
        if (res.ok && data.ok) {
          resultEl.className = 'ok';
          resultEl.textContent = '✓ ' + (data.message || 'Access verified and token saved! Return to your session and say: done');
          if (badgeEl && data.mode === 'primary') {
            badgeEl.className = 'badge ok';
            badgeEl.textContent = data.repo ? 'Verified: ' + data.repo : 'Primary Token Active';
          }
        } else {
          resultEl.className = 'err';
          resultEl.textContent = '✕ ' + (data.error || 'Token verification failed.');
        }
      } catch (err) {
        resultEl.className = 'err';
        resultEl.textContent = '✕ Request failed: ' + (err && err.message ? err.message : err);
      } finally {
        btn.disabled = false;
        btn.textContent = defaultBtnLabel;
      }
    });
  </script>
</body>
</html>`;
}

function handleGitHubAuthPost(req, res) {
  const sendJson = (statusCode, payload) => {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  };

  if ((req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    return sendJson(403, { ok: false, error: 'Missing X-Requested-With: fetch header' });
  }

  let body = '';
  let aborted = false;
  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 8192) {
      aborted = true;
      sendJson(413, { ok: false, error: 'Payload too large' });
      req.destroy();
    }
  });

  req.on('end', () => {
    if (aborted) return;
    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return sendJson(400, { ok: false, error: 'Invalid JSON body' });
    }

    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    const repoUrl = typeof parsed.repoUrl === 'string' ? parsed.repoUrl.trim() : '';
    const explicitMode = parsed.mode === 'primary' || parsed.mode === 'owner' ? parsed.mode : '';
    const mode = explicitMode || (repoUrl ? 'owner' : 'primary');
    const slug = process.env.PROJECT_SLUG || 'claude-worker';

    if (!token) {
      return sendJson(400, { ok: false, error: 'Token is required' });
    }

    const { ghBin, gitBin, corhubAuthScript, credHelper } = getGitHubAuthPaths();

    if (mode === 'primary') {
      const targetRepo = repoUrl ? parseGitHubRepoUrl(repoUrl) : null;
      if (repoUrl && !targetRepo) {
        return sendJson(400, {
          ok: false,
          error: `That does not look like a GitHub repository URL: ${repoUrl}`,
        });
      }

      // Primary project owner login -> gh auth login --with-token + corhub-github-auth --hookup
      const loginRes = spawnSync(ghBin, ['auth', 'login', '--with-token'], {
        input: `${token}\n`,
        encoding: 'utf8',
        timeout: 20000,
      });
      if (loginRes.status !== 0) {
        return sendJson(422, {
          ok: false,
          error: `GitHub rejected this token for worker '${slug}'. Check that you copied the full github_pat_... value and try again.`,
        });
      }

      if (fs.existsSync(corhubAuthScript)) {
        const hookRes = spawnSync(corhubAuthScript, ['--hookup'], {
          encoding: 'utf8',
          timeout: 20000,
        });
        if (hookRes.status !== 0) {
          return sendJson(500, {
            ok: false,
            error: `Token was accepted by GitHub, but connecting git credentials on worker '${slug}' (--hookup) failed.`,
          });
        }
      } else {
        // Bare worker: wire standard gh git credential helper
        spawnSync(ghBin, ['auth', 'setup-git'], { encoding: 'utf8', timeout: 20000 });
      }

      // If a target repo URL was provided, immediately verify access to that exact repository
      if (targetRepo) {
        const repoSlug = `${targetRepo.owner}/${targetRepo.repo}`;
        const verifyUrl = `https://github.com/${repoSlug}.git`;
        const verifyRes = spawnSync(gitBin, ['ls-remote', verifyUrl], {
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          encoding: 'utf8',
          timeout: 20000,
        });
        if (verifyRes.status !== 0) {
          return sendJson(422, {
            ok: false,
            error: `Token was accepted by GitHub, but worker '${slug}' could NOT access ${repoSlug}. Check Resource owner (${targetRepo.owner}) and Repository access (${repoSlug}) on GitHub, then try again.`,
          });
        }
        return sendJson(200, {
          ok: true,
          mode: 'primary',
          worker: slug,
          repo: repoSlug,
          message: `Worker '${slug}' now has verified access to ${repoSlug} (saved to this worker's private store). Return to your Super session and say: done`,
        });
      }

      return sendJson(200, {
        ok: true,
        mode: 'primary',
        worker: slug,
        message: `Primary GitHub token saved and verified on worker '${slug}'. Return to your Super session and say: done`,
      });
    }

    // Additional owner login -> corhub-github-auth --hookup + corhub-git-credential store + verify
    if (!repoUrl) {
      return sendJson(400, {
        ok: false,
        error: 'Target Repository URL is required when adding a token for an additional GitHub owner.',
      });
    }
    const targetRepo = parseGitHubRepoUrl(repoUrl);
    if (!targetRepo) {
      return sendJson(400, {
        ok: false,
        error: `That does not look like a GitHub repository URL: ${repoUrl}`,
      });
    }
    const repoSlug = `${targetRepo.owner}/${targetRepo.repo}`;

    if (fs.existsSync(corhubAuthScript)) {
      const hookRes = spawnSync(corhubAuthScript, ['--hookup'], {
        encoding: 'utf8',
        timeout: 20000,
      });
      if (hookRes.status !== 0) {
        return sendJson(500, {
          ok: false,
          error: `Connecting git credentials on worker '${slug}' failed (make sure the primary nexus-${slug} token is saved first).`,
        });
      }
    }

    const storePayload = `protocol=https\nhost=github.com\nusername=corhub.${targetRepo.owner}\npassword=${token}\n\n`;
    const storeRes = spawnSync(credHelper, ['store'], {
      input: storePayload,
      encoding: 'utf8',
      timeout: 15000,
    });
    if (storeRes.status !== 0) {
      return sendJson(500, { ok: false, error: `Failed to store credential for owner '${targetRepo.owner}' on worker '${slug}'.` });
    }

    const verifyUrl = `https://corhub.${targetRepo.owner}@github.com/${repoSlug}.git`;
    const verifyRes = spawnSync(gitBin, ['ls-remote', verifyUrl], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      timeout: 20000,
    });
    if (verifyRes.status !== 0) {
      const erasePayload = `protocol=https\nhost=github.com\nusername=corhub.${targetRepo.owner}\n\n`;
      spawnSync(credHelper, ['erase'], { input: erasePayload, encoding: 'utf8', timeout: 10000 });
      return sendJson(422, {
        ok: false,
        error: `Worker '${slug}' could NOT read ${repoSlug} with that token, so it was not kept. Check Resource owner (${targetRepo.owner}) and Repository access (${repoSlug}).`,
      });
    }

    return sendJson(200, {
      ok: true,
      mode: 'owner',
      worker: slug,
      owner: targetRepo.owner,
      repo: repoSlug,
      message: `Worker '${slug}' now has verified access to ${repoSlug} (saved under owner '${targetRepo.owner}'). Return to your Super session and say: done`,
    });
  });
}

function readJsonBody(req, res, maxBytes, onJson) {
  let body = '';
  let aborted = false;
  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > maxBytes) {
      aborted = true;
      res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
      req.destroy();
    }
  });
  req.on('end', () => {
    if (aborted) return;
    let parsed = {};
    if (body.trim()) {
      try {
        parsed = JSON.parse(body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }
    }
    onJson(parsed);
  });
}

function resolveDispatchBaseUrl(req) {
  const explicit = String(process.env.DISPATCH_URL || process.env.SCL_DISPATCH_URL || '').trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  const envDomain = String(process.env.CF_DOMAIN || '').trim().replace(/^\*\./, '').replace(/\/+$/, '');
  if (envDomain) return `https://cc-dispatch-works.${envDomain}`;
  const hostHeader = String(req?.headers?.host || '').split(':')[0].trim().toLowerCase();
  const dotIdx = hostHeader.indexOf('.');
  if (dotIdx > 0 && hostHeader.indexOf('.', dotIdx + 1) > 0) {
    const parentDomain = hostHeader.slice(dotIdx + 1);
    return `https://cc-dispatch-works.${parentDomain}`;
  }
  return '';
}

async function proxyDispatchControlRequest(req, res, { method = 'GET', pathSuffix = '', bodyObj = null } = {}) {
  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const baseUrl = resolveDispatchBaseUrl(req);
  if (!baseUrl) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'CC Dispatch Works URL is not configured (set CF_DOMAIN or DISPATCH_URL).' }));
  }

  const targetUrl = `${baseUrl}/api/workers/${encodeURIComponent(slug)}${pathSuffix}`;
  const headers = {
    Accept: 'application/json',
    'X-Requested-With': 'fetch',
  };
  const workerToken = String(process.env.MCP_BEARER_TOKEN || '').trim();
  if (workerToken) headers.Authorization = `Bearer ${workerToken}`;
  if (req.headers.cookie) headers.Cookie = req.headers.cookie;
  const cfId = req.headers['cf-access-client-id'] || process.env.CF_ACCESS_CLIENT_ID || '';
  const cfSecret = req.headers['cf-access-client-secret'] || process.env.CF_ACCESS_CLIENT_SECRET || '';
  if (cfId && cfSecret) {
    headers['CF-Access-Client-Id'] = String(cfId);
    headers['CF-Access-Client-Secret'] = String(cfSecret);
  }
  if (bodyObj !== null) {
    headers['Content-Type'] = 'application/json';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const upstream = await fetch(targetUrl, {
      method,
      headers,
      body: bodyObj !== null ? JSON.stringify(bodyObj) : undefined,
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await upstream.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object') {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({
        ok: false,
        error: `CC Dispatch Works returned HTTP ${upstream.status} (non-JSON response). Open ${baseUrl} once to refresh Cloudflare Access.`,
        dispatchUrl: baseUrl,
      }));
    }
    res.writeHead(upstream.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(parsed));
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      ok: false,
      error: `Unable to reach CC Dispatch Works (${err && err.message ? err.message : err}).`,
      dispatchUrl: baseUrl,
    }));
  } finally {
    clearTimeout(timer);
  }
}

function handleControlSuperStatus(req, res) {
  proxyDispatchControlRequest(req, res, { method: 'GET', pathSuffix: '/super-status' });
}

function handleControlCreateSuper(req, res) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }
  readJsonBody(req, res, 4096, (parsed) => {
    const label = typeof parsed.label === 'string' ? parsed.label.trim() : '';
    const machine = parsed.machine === 'other' ? 'other' : 'same';
    const projectSlug = typeof parsed.project_slug === 'string' ? parsed.project_slug.trim() : '';
    proxyDispatchControlRequest(req, res, {
      method: 'POST',
      pathSuffix: '/supers',
      bodyObj: { label, machine, ...(projectSlug ? { project_slug: projectSlug } : {}) },
    });
  });
}

function renderControlPage() {
  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const st = readClaudeState();
  const paused = Boolean(st.orchestrationPaused);
  const activity = st.claudeActivity || st.state || 'unknown';
  const billing = st.billing || { mode: 'interactive', providerHost: 'claude.ai', sessionCostUsd: null };
  const billingPillText = billing.mode === 'openrouter'
    ? `🔀 OpenRouter${billing.sessionCostUsd !== null && billing.sessionCostUsd !== undefined ? ` · $${Number(billing.sessionCostUsd).toFixed(2)}` : ''}`
    : (billing.mode === 'anthropic-api' || billing.mode === 'custom-api'
        ? `💳 ${billing.mode === 'anthropic-api' ? 'Anthropic API' : billing.providerHost}${billing.sessionCostUsd !== null && billing.sessionCostUsd !== undefined ? ` · $${Number(billing.sessionCostUsd).toFixed(2)}` : ''}`
        : '🔑 Billing (claude sub)');
  const badgeClass = paused ? 'badge warn' : 'badge ok';
  const badgeText = paused ? 'Super Paused (Operator Control Active)' : 'Super Active';
  const btnClass = paused ? 'btn-resume' : 'btn-pause';
  const btnText = paused
    ? `Resume Super on ${slug}`
    : `Pause Super on ${slug}`;
  const lastSessionId = st.lastSessionId || '';
  const sessionPillText = lastSessionId ? `Session: ${lastSessionId.slice(0, 12)}` : 'Session: none yet';
  const detailLine = paused
    ? `Paused${st.pausedReason ? ` (${st.pausedReason})` : ''}${st.pausedAt ? ` since ${st.pausedAt}` : ''}. Super writes to /tmux are locked until resumed.`
    : `Super can lead this crew normally. Any direct operator prompt (Remote Control or /terminal) automatically pauses Super until resumed.`;
  const resumeHintHtml = lastSessionId
    ? `After a restart, run <code>cc-launch</code> (auto-resumes <code>claude --resume ${escapeHtml(lastSessionId)}</code>) or <code>cc-launch --fresh</code> for a new session.`
    : `Run <code>cc-launch</code> in <code>/terminal</code> to start Claude Code (automatically resumes the last session after future restarts).`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(slug)} — Super Control</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0d1117; color: #e6edf3; margin: 0; padding: 32px 16px; display: flex; justify-content: center; }
    .card { width: 100%; max-width: 600px; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px 28px; box-shadow: 0 8px 24px rgba(0,0,0,0.4); }
    h1 { font-size: 19px; margin: 0 0 10px; line-height: 1.35; }
    h2 { font-size: 14px; margin: 0; color: #f0f6fc; }
    .meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    .badge { font-size: 12px; font-weight: 600; padding: 3px 9px; border-radius: 999px; }
    .badge.ok { background: #1f6feb33; color: #58a6ff; border: 1px solid #1f6feb; }
    .badge.green { background: #23863633; color: #7ee787; border: 1px solid #2ea043; }
    .badge.warn { background: #d2992233; color: #e3b341; border: 1px solid #d29922; }
    .badge.muted { background: #30363d66; color: #8b949e; border: 1px solid #30363d; }
    .pill { font-size: 12px; padding: 3px 9px; border-radius: 999px; background: #21262d; color: #c9d1d9; border: 1px solid #30363d; }
    p { font-size: 14px; line-height: 1.5; color: #9da7b3; margin: 8px 0; }
    code { background: #21262d; padding: 2px 6px; border-radius: 5px; font-size: 12.5px; color: #e6edf3; }
    .super-box {
      margin: 14px 0 16px;
      padding: 14px 16px;
      border-radius: 10px;
      background: #1c222b;
      border: 1px solid #30363d;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .super-box.missing { border-color: #d2992288; background: #241f14; }
    .super-box-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .super-list { display: flex; flex-direction: column; gap: 6px; }
    .super-row {
      display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      background: #0d1117; border: 1px solid #30363d; border-radius: 8px; padding: 8px 10px; font-size: 12.5px;
    }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field label { font-size: 12px; font-weight: 600; color: #c9d1d9; }
    .field input, .field select {
      width: 100%; padding: 8px 10px; border-radius: 7px; border: 1px solid #30363d;
      background: #0d1117; color: #e6edf3; font-size: 13px;
    }
    .create-super-form { display: none; flex-direction: column; gap: 10px; padding-top: 6px; border-top: 1px solid #30363d; }
    .create-super-form.open { display: flex; }
    .prompt-wrap {
      display: none; flex-direction: column; gap: 8px;
      padding: 10px 12px; border-radius: 8px; background: #0d1117; border: 1px solid #2ea04388;
    }
    .prompt-wrap.open { display: flex; }
    .prompt-pre {
      margin: 0; white-space: pre-wrap; word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; line-height: 1.48; color: #e6edf3;
    }
    .actions { display: flex; flex-direction: column; gap: 10px; margin-top: 14px; }
    button { width: 100%; padding: 11px 16px; border-radius: 8px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; color: #fff; }
    button.btn-sm { width: auto; padding: 5px 11px; font-size: 12px; border-radius: 6px; }
    button.btn-pause { background: #b62324; }
    button.btn-pause:hover { background: #da3633; }
    button.btn-resume { background: #238636; }
    button.btn-resume:hover { background: #2ea043; }
    button.btn-secondary { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; }
    button.btn-secondary:hover { background: #30363d; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    #result { margin-top: 14px; padding: 12px 14px; border-radius: 8px; font-size: 13.5px; display: none; white-space: pre-wrap; }
    #result.ok { display: block; background: #23863626; border: 1px solid #2ea043; color: #7ee787; }
    #result.warn { display: block; background: #d2992226; border: 1px solid #d29922; color: #e3b341; }
    #result.err { display: block; background: #da363326; border: 1px solid #f85149; color: #ff7b72; }
    .links { margin-top: 18px; padding-top: 14px; border-top: 1px solid #21262d; display: flex; gap: 16px; flex-wrap: wrap; font-size: 13px; }
    a { color: #58a6ff; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Super Control — ${escapeHtml(slug)}</h1>
    <div class="meta">
      <span class="pill">Crew: ${escapeHtml(slug)}</span>
      <span id="project-pill" class="pill" style="display:none"></span>
      <span id="billing-pill" class="pill">${escapeHtml(billingPillText)}</span>
      <span id="activity-pill" class="pill">Claude: ${escapeHtml(activity)}</span>
      <span id="session-pill" class="pill">${escapeHtml(sessionPillText)}</span>
      <span id="status-badge" class="${badgeClass}">${escapeHtml(badgeText)}</span>
    </div>

    <section id="super-box" class="super-box" aria-live="polite">
      <div class="super-box-head">
        <h2>👷 Superintendent (Super)</h2>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span id="super-status-badge" class="badge muted">Checking…</span>
          <button id="show-create-super-btn" type="button" class="btn-secondary btn-sm" style="display:none">👷 + Add Super</button>
        </div>
      </div>
      <div id="super-summary-text" style="font-size:13px;color:#9da7b3">Checking CC Dispatch Works for assigned Supers…</div>
      <div id="super-list" class="super-list" style="display:none"></div>

      <form id="create-super-form" class="create-super-form">
        <div class="field">
          <label for="cs-machine">Where will this Super run?</label>
          <select id="cs-machine">
            <option value="same">Same machine (CC Dispatch Works already set up)</option>
            <option value="other">Different / new machine (fresh cc-dispatch-super setup)</option>
          </select>
        </div>
        <div class="field">
          <label for="cs-label">Super Label (optional)</label>
          <input id="cs-label" type="text" placeholder="e.g. Primary Super, Night Shift" autocomplete="off" />
        </div>
        <button id="cs-submit-btn" type="submit" class="btn-resume">👷 + Create Super &amp; Generate Prompt</button>
      </form>

      <div id="super-prompt-wrap" class="prompt-wrap">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <span id="super-steps-hint" style="font-size:12px;color:#7ee787;font-weight:600"></span>
          <button id="copy-super-prompt-btn" type="button" class="btn-resume btn-sm">📋 Copy Super Prompt</button>
        </div>
        <pre id="super-prompt-box" class="prompt-pre"></pre>
      </div>
    </section>

    <p id="detail-line">${escapeHtml(detailLine)}</p>
    <p>In Claude Remote Control or <code>/terminal</code>, you can also send <code>/cc-super-pause</code> or <code>/cc-super-resume</code> directly in chat.</p>
    <p id="resume-hint">${resumeHintHtml}</p>
    <div class="actions">
      <button id="toggle-btn" class="${btnClass}" data-paused="${paused ? '1' : '0'}">${escapeHtml(btnText)}</button>
      <button id="refresh-btn" class="btn-secondary" type="button">Refresh Live Status</button>
    </div>
    <div id="result" role="status"></div>
    <div class="links">
      <a href="/terminal">Open Web Terminal</a>
      <a href="/github-auth">GitHub Repo Access</a>
      <a href="/tooling-secrets">Tooling Secrets</a>
      <a id="monitor-link" href="#" style="display:none">Road Project Monitor</a>
      <a id="dispatch-link" href="#" style="display:none">CC Dispatch Works</a>
    </div>
  </main>
  <script>
    const slug = ${JSON.stringify(slug)};
    const toggleBtn = document.getElementById('toggle-btn');
    const refreshBtn = document.getElementById('refresh-btn');
    const badgeEl = document.getElementById('status-badge');
    const projectPillEl = document.getElementById('project-pill');
    const activityEl = document.getElementById('activity-pill');
    const sessionEl = document.getElementById('session-pill');
    const detailEl = document.getElementById('detail-line');
    const resultEl = document.getElementById('result');
    const superBoxEl = document.getElementById('super-box');
    const superStatusBadgeEl = document.getElementById('super-status-badge');
    const superSummaryEl = document.getElementById('super-summary-text');
    const superListEl = document.getElementById('super-list');
    const showCreateSuperBtn = document.getElementById('show-create-super-btn');
    const createSuperForm = document.getElementById('create-super-form');
    const csMachineEl = document.getElementById('cs-machine');
    const csLabelEl = document.getElementById('cs-label');
    const csSubmitBtn = document.getElementById('cs-submit-btn');
    const superPromptWrap = document.getElementById('super-prompt-wrap');
    const superStepsHint = document.getElementById('super-steps-hint');
    const superPromptBox = document.getElementById('super-prompt-box');
    const copySuperPromptBtn = document.getElementById('copy-super-prompt-btn');
    const monitorLinkEl = document.getElementById('monitor-link');
    const dispatchLinkEl = document.getElementById('dispatch-link');

    let superInfo = null; // null = unknown/loading, object = loaded from Works

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function applySuperGating() {
      const currentlyPaused = toggleBtn.dataset.paused === '1';
      if (superInfo && superInfo.ok && !superInfo.hasSuper) {
        if (currentlyPaused) {
          toggleBtn.style.display = 'none';
          toggleBtn.disabled = true;
        } else {
          toggleBtn.style.display = '';
          toggleBtn.disabled = false;
        }
        badgeEl.className = 'badge muted';
        badgeEl.textContent = 'No Super Assigned';
      } else {
        toggleBtn.style.display = '';
        toggleBtn.disabled = false;
      }
    }

    function applyState(st) {
      const paused = Boolean(st.orchestrationPaused ?? st.paused);
      const activity = st.claudeActivity || st.state || 'unknown';
      const sid = st.lastSessionId || '';
      toggleBtn.dataset.paused = paused ? '1' : '0';
      toggleBtn.className = paused ? 'btn-resume' : 'btn-pause';
      toggleBtn.textContent = paused
        ? 'Resume Super on ' + slug
        : 'Pause Super on ' + slug;
      badgeEl.className = paused ? 'badge warn' : 'badge ok';
      badgeEl.textContent = paused ? 'Super Paused (Operator Control Active)' : 'Super Active';
      activityEl.textContent = 'Claude: ' + activity;
      if (sessionEl) {
        sessionEl.textContent = sid ? 'Session: ' + sid.slice(0, 12) : 'Session: none yet';
      }
      detailEl.textContent = paused
        ? 'Paused' + (st.pausedReason ? ' (' + st.pausedReason + ')' : '') + (st.pausedAt ? ' since ' + st.pausedAt : '') + '. Super writes to /tmux are locked until resumed.'
        : 'Super can lead this crew normally. Any direct operator prompt (Remote Control or /terminal) automatically pauses Super until resumed.';
      applySuperGating();
    }

    function renderSuperStatus(info) {
      superInfo = info;
      if (!info || !info.ok) {
        superBoxEl.className = 'super-box';
        superStatusBadgeEl.className = 'badge muted';
        superStatusBadgeEl.textContent = 'Unavailable';
        superSummaryEl.textContent = (info && info.error) ? info.error : 'Could not query CC Dispatch Works for Super status.';
        superListEl.style.display = 'none';
        createSuperForm.classList.remove('open');
        showCreateSuperBtn.style.display = 'none';
        if (info && info.dispatchUrl && dispatchLinkEl) {
          dispatchLinkEl.href = info.dispatchUrl;
          dispatchLinkEl.style.display = 'inline';
        }
        applySuperGating();
        return;
      }

      if (info.project_slug && projectPillEl) {
        projectPillEl.textContent = '🛣️ Project: ' + info.project_slug;
        projectPillEl.style.display = 'inline-block';
      }
      if (info.monitorUrl && monitorLinkEl) {
        monitorLinkEl.href = info.monitorUrl;
        monitorLinkEl.style.display = 'inline';
      }
      if (info.dispatchUrl && dispatchLinkEl) {
        dispatchLinkEl.href = info.dispatchUrl;
        dispatchLinkEl.style.display = 'inline';
      }

      const active = Array.isArray(info.activeSupers) ? info.activeSupers : [];
      if (!info.project_slug) {
        superBoxEl.className = 'super-box missing';
        superStatusBadgeEl.className = 'badge warn';
        superStatusBadgeEl.textContent = 'No Road Project';
        superSummaryEl.textContent = 'This Crew is not assigned to a Road Project yet. Assign it on CC Dispatch Works before creating a Super.';
        superListEl.style.display = 'none';
        createSuperForm.classList.remove('open');
        showCreateSuperBtn.style.display = 'none';
      } else if (active.length === 0) {
        superBoxEl.className = 'super-box missing';
        superStatusBadgeEl.className = 'badge warn';
        superStatusBadgeEl.textContent = 'No Super Assigned';
        superSummaryEl.textContent = 'No Superintendent (Super) exists for Road Project "' + info.project_slug + '" yet. Create one below to generate its kickoff prompt.';
        superListEl.style.display = 'none';
        createSuperForm.classList.add('open');
        showCreateSuperBtn.style.display = 'none';
      } else {
        superBoxEl.className = 'super-box';
        superStatusBadgeEl.className = 'badge green';
        superStatusBadgeEl.textContent = active.length + ' Active Super' + (active.length === 1 ? '' : 's');
        superSummaryEl.textContent = 'Active Superintendent(s) on Road Project "' + info.project_slug + '":';
        superListEl.style.display = 'flex';
        superListEl.innerHTML = active.map((s) => (
          '<div class="super-row">' +
            '<span><strong>👷 ' + esc(s.label || 'Super') + '</strong> <span style="color:#8b949e">(' + esc(s.machine === 'other' ? 'other machine' : 'same machine') + ')</span></span>' +
            '<code>' + esc(s.id) + '</code>' +
          '</div>'
        )).join('');
        createSuperForm.classList.remove('open');
        showCreateSuperBtn.style.display = 'inline-block';
      }
      applySuperGating();
    }

    async function loadSuperStatus() {
      try {
        const res = await fetch('/control/super-status', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json().catch(() => ({ ok: false, error: 'Invalid response from /control/super-status' }));
        renderSuperStatus(data);
      } catch (err) {
        renderSuperStatus({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    }

    showCreateSuperBtn.addEventListener('click', () => {
      createSuperForm.classList.toggle('open');
    });

    createSuperForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      csSubmitBtn.disabled = true;
      resultEl.className = '';
      resultEl.textContent = '';
      try {
        const res = await fetch('/control/supers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({
            machine: csMachineEl.value || 'same',
            label: (csLabelEl.value || '').trim(),
          }),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Unexpected server response' }));
        if (!res.ok || !data.ok) {
          resultEl.className = 'err';
          resultEl.textContent = '✕ ' + (data.error || ('Failed to create Super (HTTP ' + res.status + ')'));
          return;
        }
        csLabelEl.value = '';
        renderSuperStatus(data);
        if (data.kickoffPrompt) {
          superStepsHint.textContent = data.stepsHint || 'Copy and paste this Super kickoff prompt:';
          superPromptBox.textContent = data.kickoffPrompt;
          superPromptWrap.classList.add('open');
        }
        resultEl.className = 'ok';
        resultEl.textContent = '✓ Registered Super ' + (data.super && data.super.id ? data.super.id : '') + ' on Road Project "' + (data.project_slug || '') + '".';
      } catch (err) {
        resultEl.className = 'err';
        resultEl.textContent = '✕ Request failed: ' + (err && err.message ? err.message : err);
      } finally {
        csSubmitBtn.disabled = false;
      }
    });

    copySuperPromptBtn.addEventListener('click', () => {
      const text = superPromptBox.textContent || '';
      if (!text) return;
      const done = () => {
        copySuperPromptBtn.textContent = '✓ Copied';
        setTimeout(() => { copySuperPromptBtn.textContent = '📋 Copy Super Prompt'; }, 2000);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => {});
      }
    });

    toggleBtn.addEventListener('click', async () => {
      const currentlyPaused = toggleBtn.dataset.paused === '1';
      const endpoint = currentlyPaused ? '/orchestration/resume' : '/orchestration/pause';
      toggleBtn.disabled = true;
      resultEl.className = '';
      resultEl.textContent = '';
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ source: 'web-control' }),
        });
        const data = await res.json().catch(() => ({ error: 'Unexpected server response' }));
        if (res.ok && data.ok) {
          applyState(data);
          resultEl.className = data.paused ? 'warn' : 'ok';
          resultEl.textContent = (data.paused ? '⏸ ' : '▶ ') + (data.message || 'Updated.');
        } else {
          resultEl.className = 'err';
          resultEl.textContent = '✕ ' + (data.error || 'Request failed.');
        }
      } catch (err) {
        resultEl.className = 'err';
        resultEl.textContent = '✕ Request failed: ' + (err && err.message ? err.message : err);
      } finally {
        toggleBtn.disabled = false;
        applySuperGating();
      }
    });

    refreshBtn.addEventListener('click', async () => {
      refreshBtn.disabled = true;
      try {
        const [orchRes] = await Promise.all([
          fetch('/orchestration/status', { headers: { 'X-Requested-With': 'fetch' } }),
          loadSuperStatus(),
        ]);
        const data = await orchRes.json();
        if (orchRes.ok && data.ok) {
          applyState(data);
        }
      } finally {
        refreshBtn.disabled = false;
      }
    });

    loadSuperStatus();
  </script>
</body>
</html>`;
}

function handleOrchestrationToggle(req, res, paused) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 4096, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
      ? parsed.reason.trim()
      : (paused ? 'manual-control' : '');
    const source = typeof parsed.source === 'string' && parsed.source.trim()
      ? parsed.source.trim()
      : (isValidToken(req) ? 'api' : 'web-control');
    const autoExpiresAt = !paused && typeof parsed.autoExpiresAt === 'string' ? parsed.autoExpiresAt.trim() : '';
    const result = setOrchestrationPaused(paused, { reason, source, autoExpiresAt, syncState: true });
    const merged = readClaudeState();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      paused: result.lock.paused,
      orchestrationPaused: result.lock.paused,
      pausedAt: result.lock.pausedAt,
      pausedReason: result.lock.pausedReason,
      resumedAt: result.lock.resumedAt,
      autoExpiresAt: result.lock.autoExpiresAt || '',
      state: merged.state,
      claudeActivity: merged.claudeActivity,
      seq: merged.seq,
      message: paused
        ? `Super paused on crew '${slug}'. Automated /tmux writes are now blocked until resumed.`
        : `Super resumed on crew '${slug}'. Super can now lead this session again.`,
    }));
  });
}

function handleExpectPrompt(req, res) {
  if (!isValidToken(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Unauthorized (Bearer token required)' }));
  }

  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const lock = readOrchestrationLock();
  if (lock.paused) {
    const merged = readClaudeState();
    res.writeHead(423, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({
      ok: false,
      error: 'ORCHESTRATION_PAUSED',
      worker: slug,
      state: 'paused_by_human',
      orchestrationPaused: true,
      pausedAt: lock.pausedAt,
      pausedReason: lock.pausedReason,
      seq: merged.seq,
      message: `Super write access is locked on crew '${slug}' (Operator control active${lock.pausedReason ? `: ${lock.pausedReason}` : ''}; the Crew itself is still running). To hand control back: click the purple 'Super: Paused' pill on the Dispatch card, click 'Resume Super' on the Crew's /control web page, or send /cc-super-resume inside the Crew's Claude Code chat.`,
    }));
  }

  readJsonBody(req, res, 65536, (parsed) => {
    const promptText = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : '';
    if (!promptText) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'prompt is required' }));
    }

    // Enforce priority & plan-quota rationing on automated orchestrator sends
    if (!parsed.bypassRationing) {
      const policy = readRationPolicy();
      const tel = summarizeTelemetry();
      const ration = evaluateRationing({ policy, telemetry: tel });
      if (!ration.allowed) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Retry-After': String(ration.retryAfterSec || 60),
        });
        return res.end(JSON.stringify({
          ok: false,
          error: 'RATION_COOLDOWN',
          worker: slug,
          priority: ration.priority,
          planMode: ration.planMode,
          retryAfterSec: ration.retryAfterSec,
          reason: ration.reason,
          rationing: ration,
          message: `Worker '${slug}' is currently rationed (${ration.priority}, ${ration.planMode}): ${ration.reason}`,
        }));
      }
    }

    const ttlMs = Number.isFinite(Number(parsed.ttlMs)) ? Number(parsed.ttlMs) : undefined;
    const ticket = registerAgPromptTicket(promptText, { ttlMs });
    const orchName = typeof parsed.orchestratorName === 'string' ? parsed.orchestratorName.trim() : '';
    const orchModel = typeof parsed.orchestratorModel === 'string' ? parsed.orchestratorModel.trim() : '';
    const orchEffort = typeof parsed.orchestratorEffort === 'string' ? parsed.orchestratorEffort.trim() : '';
    const orchUsage = parsed.orchestratorUsage && typeof parsed.orchestratorUsage === 'object' ? parsed.orchestratorUsage : null;

    updateTelemetry((t) => {
      if (orchName) t.orchestrator.name = orchName;
      if (orchModel) t.orchestrator.model = orchModel;
      if (orchEffort) t.orchestrator.effort = orchEffort;
      t.orchestrator.turnsThisSession = Number(t.orchestrator.turnsThisSession || 0) + 1;
      if (orchUsage) {
        if (orchUsage.sessionTokens && typeof orchUsage.sessionTokens === 'object') {
          t.orchestrator.sessionTokens = {
            input: Number(orchUsage.sessionTokens.input || 0),
            output: Number(orchUsage.sessionTokens.output || 0),
            total: Number(orchUsage.sessionTokens.total || 0),
          };
        }
        if (Number.isFinite(Number(orchUsage.contextPct)) && orchUsage.contextPct !== null) {
          t.orchestrator.contextPct = Math.max(0, Math.min(100, Math.round(Number(orchUsage.contextPct))));
        }
        if (orchUsage.planUsage && typeof orchUsage.planUsage === 'object') {
          const pu = orchUsage.planUsage;
          if (Number.isFinite(Number(pu.fiveHourPct)) && pu.fiveHourPct !== null) {
            t.orchestrator.planUsage.fiveHourPct = Math.round(Number(pu.fiveHourPct) * 10) / 10;
          }
          if (typeof pu.fiveHourResetsAt === 'string' && pu.fiveHourResetsAt) {
            t.orchestrator.planUsage.fiveHourResetsAt = pu.fiveHourResetsAt;
          }
          if (Number.isFinite(Number(pu.sevenDayPct)) && pu.sevenDayPct !== null) {
            t.orchestrator.planUsage.sevenDayPct = Math.round(Number(pu.sevenDayPct) * 10) / 10;
          }
          if (typeof pu.sevenDayResetsAt === 'string' && pu.sevenDayResetsAt) {
            t.orchestrator.planUsage.sevenDayResetsAt = pu.sevenDayResetsAt;
          }
          t.orchestrator.planUsage.updatedAt = new Date().toISOString();
        }
      }
      return t;
    });

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, worker: slug, ...ticket }));
  });
}

function handlePolicyUpdate(req, res) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 8192, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const nextPolicy = writeRationPolicy({
      priority: parsed.priority,
      maxTurnsPerHour: parsed.maxTurnsPerHour,
      maxTokensPerHour: parsed.maxTokensPerHour,
      boostMinutes: parsed.boostMinutes,
      clearBoost: Boolean(parsed.clearBoost),
    });
    const rationing = evaluateRationing({ policy: nextPolicy, telemetry: summarizeTelemetry() });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      policy: nextPolicy,
      rationing,
      message: rationing.boosted
        ? `Boost enabled on '${slug}' (${nextPolicy.priority}) until ${rationing.boostUntil}.`
        : `Updated '${slug}' rationing policy to ${nextPolicy.priority}.`,
    }));
  });
}

function handleRequestFeedback(req, res) {
  if (!isValidToken(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Unauthorized (Bearer token required)' }));
  }

  readJsonBody(req, res, 16384, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const question = typeof parsed.question === 'string' ? parsed.question.trim() : '';
    if (!question) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'question is required' }));
    }
    const result = requestOperatorFeedback({
      question,
      requestedBy: typeof parsed.requestedBy === 'string' ? parsed.requestedBy.trim() : 'orchestrator',
      orchestratorName: typeof parsed.orchestratorName === 'string' ? parsed.orchestratorName.trim() : '',
      orchestratorModel: typeof parsed.orchestratorModel === 'string' ? parsed.orchestratorModel.trim() : '',
      orchestratorEffort: typeof parsed.orchestratorEffort === 'string' ? parsed.orchestratorEffort.trim() : '',
    });
    const merged = readClaudeState();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      feedback: result.feedback,
      state: merged.state,
      seq: merged.seq,
      message: `Worker '${slug}' is now waiting for operator feedback.`,
    }));
  });
}

function handleFeedbackReply(req, res) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 16384, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
    const approve = Boolean(parsed.approve);
    if (!reply && !approve) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'reply or approve=true is required' }));
    }
    const repliedBy = typeof parsed.repliedBy === 'string' && parsed.repliedBy.trim()
      ? parsed.repliedBy.trim()
      : (isValidToken(req) ? 'api' : 'web-control');
    const result = submitOperatorFeedback({ reply, approve, repliedBy });
    const merged = readClaudeState();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      feedback: result.feedback,
      state: merged.state,
      seq: merged.seq,
      message: `Operator feedback sent to worker '${slug}'.`,
    }));
  });
}

const SHELL_PROCESS_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', '-bash', '-sh', '-zsh']);
const GATEWAY_STARTED_AT_MS = Date.now();
let lastAutoLaunchAtMs = 0;
let lastResumeLaunchAtMs = 0;

export function resetAutoLaunchDebounce() {
  lastAutoLaunchAtMs = 0;
}

function computeNeedsResumeChecks(pane, st) {
  if (getWorkerFlavor() === 'bare') return false;
  if (!pane?.ok || pane.paneStatus !== 'claude_running' || !pane.nexusInitialized) return false;
  const tel = st?.telemetry?.claude || {};
  const lastTurnMs = Math.max(
    Date.parse(tel.lastTurnStartedAt || '') || 0,
    Date.parse(tel.lastReplyAt || '') || 0
  );
  const envBoot = Number(process.env.TERMINAL_BOOT_MS || 0);
  const bootOrResumeMs = Math.max(Number.isFinite(envBoot) && envBoot > 0 ? envBoot : GATEWAY_STARTED_AT_MS, lastResumeLaunchAtMs);
  return lastTurnMs < bootOrResumeMs;
}

function listProcessDescendants(rootPid) {
  const pidNum = Number.parseInt(String(rootPid || ''), 10);
  if (!Number.isFinite(pidNum) || pidNum <= 0) return [];
  const psBin = process.env.PS_BIN || 'ps';
  const psRes = spawnSync(psBin, ['-eo', 'pid=,ppid=,comm=,args='], { encoding: 'utf8', timeout: 2000 });
  if (psRes.error || psRes.status !== 0 || !psRes.stdout) return [];

  const byParent = new Map();
  for (const rawLine of psRes.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/);
    if (!match) continue;
    const entry = {
      pid: Number.parseInt(match[1], 10),
      ppid: Number.parseInt(match[2], 10),
      comm: match[3] || '',
      args: match[4] || match[3] || '',
    };
    if (!byParent.has(entry.ppid)) byParent.set(entry.ppid, []);
    byParent.get(entry.ppid).push(entry);
  }

  const descendants = [];
  const queue = [pidNum];
  const seen = new Set([pidNum]);
  while (queue.length > 0) {
    const cur = queue.shift();
    const children = byParent.get(cur) || [];
    for (const child of children) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      descendants.push(child);
      queue.push(child.pid);
    }
  }
  return descendants;
}

function isNexusInitialized() {
  const workspaceDir = process.env.WORKSPACE_DIR || '/workspace';
  const nexusDir = path.join(workspaceDir, 'corhub/nexus');
  try {
    if (!fs.existsSync(nexusDir)) return false;
    const entries = fs.readdirSync(nexusDir).filter((name) => name !== '.gitkeep');
    return entries.length > 0;
  } catch {
    return false;
  }
}

export function inspectTerminalPane() {
  const tmuxBin = process.env.TMUX_BIN || 'tmux';
  const session = process.env.TMUX_SESSION || 'claude-work';
  const listRes = spawnSync(
    tmuxBin,
    ['list-panes', '-t', session, '-F', '#{pane_id}|#{pane_active}|#{pane_current_command}|#{pane_current_path}|#{pane_pid}'],
    { encoding: 'utf8', timeout: 2000 }
  );

  if (listRes.error || listRes.status !== 0 || !listRes.stdout.trim()) {
    return {
      ok: false,
      session,
      paneId: '',
      paneStatus: listRes.error ? 'unavailable' : 'no_session',
      currentCommand: '',
      foregroundCommand: '',
      currentPath: '',
      panePid: null,
      hasPartialInput: false,
      workerFlavor: getWorkerFlavor(),
      nexusInitialized: isNexusInitialized(),
    };
  }

  const panes = listRes.stdout
    .trim()
    .split('\n')
    .map((line) => line.split('|'))
    .filter((parts) => parts.length >= 5)
    .map(([paneId, active, cmd, cwd, pid]) => ({
      paneId: paneId || '',
      active: active === '1',
      currentCommand: (cmd || '').trim(),
      currentPath: (cwd || '').trim(),
      panePid: Number.parseInt(pid || '', 10) || null,
    }));

  const pane = panes.find((p) => p.active) || panes[0];
  if (!pane) {
    return {
      ok: false,
      session,
      paneId: '',
      paneStatus: 'no_session',
      currentCommand: '',
      foregroundCommand: '',
      currentPath: '',
      panePid: null,
      hasPartialInput: false,
      workerFlavor: getWorkerFlavor(),
      nexusInitialized: isNexusInitialized(),
    };
  }

  const descendants = pane.panePid ? listProcessDescendants(pane.panePid) : [];
  const cmdLower = pane.currentCommand.toLowerCase();
  const claudeDescendant = descendants.find((p) => (
    /(?:^|\/)claude(?:\s|$)/i.test(p.args)
    || /(?:^|\/)cc-launch(?:\s|$)/i.test(p.args)
    || /@anthropic-ai\/claude-code/i.test(p.args)
    || p.comm.toLowerCase() === 'claude'
  ));
  const isClaudeRunning = cmdLower === 'claude' || Boolean(claudeDescendant);
  const isShell = SHELL_PROCESS_NAMES.has(cmdLower);

  let paneStatus = 'busy';
  let foregroundCommand = pane.currentCommand;
  if (isClaudeRunning) {
    paneStatus = 'claude_running';
    foregroundCommand = 'claude';
  } else if (isShell && descendants.length === 0) {
    paneStatus = 'shell_idle';
    foregroundCommand = pane.currentCommand;
  } else if (descendants.length > 0) {
    foregroundCommand = descendants[descendants.length - 1].comm || pane.currentCommand;
  }

  let hasPartialInput = false;
  if (paneStatus === 'shell_idle') {
    const capRes = spawnSync(tmuxBin, ['capture-pane', '-t', pane.paneId || session, '-p', '-S', '-6'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    if (!capRes.error && capRes.status === 0 && capRes.stdout) {
      const lines = capRes.stdout
        .split('\n')
        .map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trimEnd())
        .filter((l) => l.trim().length > 0);
      const lastLine = lines.length > 0 ? lines[lines.length - 1] : '';
      if (lastLine && !/[#$%>]\s*$/.test(lastLine)) {
        hasPartialInput = true;
      }
    }
  }

  return {
    ok: true,
    session,
    paneId: pane.paneId,
    paneStatus,
    currentCommand: pane.currentCommand,
    foregroundCommand,
    currentPath: pane.currentPath,
    panePid: pane.panePid,
    hasPartialInput,
    workerFlavor: getWorkerFlavor(),
    nexusInitialized: isNexusInitialized(),
  };
}

export function maybeLaunchClaudeInTerminal({ mode = 'auto', trigger = 'auto-open', resumeSessionId = '' } = {}) {
  const pane = inspectTerminalPane();
  if (!pane.ok || pane.paneStatus !== 'shell_idle') {
    return {
      launched: false,
      reason: pane.paneStatus || 'unavailable',
      action: '',
      command: '',
      terminal: pane,
    };
  }

  if (trigger === 'auto-open' && pane.hasPartialInput) {
    return {
      launched: false,
      reason: 'partial_input',
      action: '',
      command: '',
      terminal: pane,
    };
  }

  const debounceMs = Number.parseInt(process.env.TERMINAL_AUTOLAUNCH_DEBOUNCE_MS || '8000', 10);
  const now = Date.now();
  if (trigger === 'auto-open' && Number.isFinite(debounceMs) && debounceMs > 0 && (now - lastAutoLaunchAtMs) < debounceMs) {
    return {
      launched: false,
      reason: 'debounced',
      action: '',
      command: '',
      terminal: pane,
    };
  }

  const st = readClaudeState();
  const billing = st.billing || { mode: 'interactive', isApiBilled: false, credentialsPresent: false };
  const lastSessionId = String(st.lastSessionId || '').trim();
  const cleanResumeId = typeof resumeSessionId === 'string' && /^[A-Za-z0-9._-]+$/.test(resumeSessionId.trim())
    ? resumeSessionId.trim()
    : '';
  const needsInteractiveLogin = billing.mode === 'interactive' && !billing.credentialsPresent;

  let command = 'cc-launch';
  let action = (cleanResumeId || lastSessionId) ? 'resume' : 'launch';
  if (mode === 'login' || (mode === 'auto' && needsInteractiveLogin)) {
    command = cleanResumeId ? `claude auth login && cc-launch --id ${cleanResumeId}` : 'claude auth login && cc-launch';
    action = 'login-and-launch';
  } else if (mode === 'fresh') {
    command = 'cc-launch --fresh';
    action = 'fresh';
  } else if (cleanResumeId) {
    command = `cc-launch --id ${cleanResumeId}`;
    action = 'resume';
  }

  const tmuxBin = process.env.TMUX_BIN || 'tmux';
  const targetPane = pane.paneId || pane.session;
  const sendText = spawnSync(tmuxBin, ['send-keys', '-t', targetPane, '-l', command], { encoding: 'utf8', timeout: 2000 });
  const sendEnter = sendText.status === 0
    ? spawnSync(tmuxBin, ['send-keys', '-t', targetPane, 'Enter'], { encoding: 'utf8', timeout: 2000 })
    : sendText;

  if (sendText.error || sendText.status !== 0 || sendEnter.error || sendEnter.status !== 0) {
    return {
      launched: false,
      reason: 'tmux_send_failed',
      action,
      command,
      terminal: pane,
    };
  }

  if (trigger === 'auto-open') {
    lastAutoLaunchAtMs = now;
  }
  if (action === 'resume') {
    lastResumeLaunchAtMs = now;
  }
  // Invalidate update-check cache shortly after launch so cc-launch auto-updates show up green on next poll
  setTimeout(() => {
    updatesCache.checkedAtMs = 0;
  }, 15000).unref?.();

  return {
    launched: true,
    reason: 'sent',
    action,
    command,
    lastSessionId,
    terminal: { ...pane, paneStatus: 'launching' },
  };
}

function handleTerminalLaunch(req, res) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 4096, (parsed) => {
    const rawMode = typeof parsed.mode === 'string' ? parsed.mode.trim() : 'auto';
    const mode = rawMode === 'fresh' || rawMode === 'login' ? rawMode : 'auto';
    const resumeSessionId = typeof parsed.resumeSessionId === 'string' ? parsed.resumeSessionId.trim() : '';
    const result = maybeLaunchClaudeInTerminal({ mode, trigger: 'manual-button', resumeSessionId });
    if (!result.launched) {
      const slug = process.env.PROJECT_SLUG || 'claude-worker';
      const status = result.reason === 'claude_running' || result.reason === 'busy' ? 409 : 500;
      const msg = result.reason === 'claude_running'
        ? `Claude Code is already running on '${slug}'.`
        : (result.reason === 'busy'
            ? `Another command (${result.terminal?.foregroundCommand || 'process'}) is running in the shell on '${slug}'.`
            : `Unable to launch Claude on '${slug}' (${result.reason}).`);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: msg, ...result }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      message: result.action === 'login-and-launch'
        ? 'Started Claude login + launch in terminal.'
        : (result.action === 'resume'
            ? 'Resuming last Claude Code session via cc-launch.'
            : (result.action === 'fresh'
                ? 'Starting fresh Claude Code session via cc-launch --fresh.'
                : 'Launching Claude Code via cc-launch.')),
      ...result,
    }));
  });
}

const VALID_CLAUDE_EFFORTS = new Set(['default', 'low', 'medium', 'high', 'max']);

function getClaudeSettingsPath() {
  const configDir = process.env.CLAUDE_CONFIG_DIR
    || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude');
  return path.join(configDir, 'settings.json');
}

export function readClaudeSettings() {
  const settingsPath = getClaudeSettingsPath();
  let parsed = {};
  try {
    if (fs.existsSync(settingsPath)) {
      const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (raw && typeof raw === 'object') parsed = raw;
    }
  } catch {
    parsed = {};
  }
  const envObj = parsed.env && typeof parsed.env === 'object' ? parsed.env : {};
  const effort = (
    (typeof process.env.CLAUDE_CODE_EFFORT_LEVEL === 'string' && process.env.CLAUDE_CODE_EFFORT_LEVEL.trim())
    || (typeof parsed.effortLevel === 'string' && parsed.effortLevel.trim())
    || (typeof parsed.thinkingEffort === 'string' && parsed.thinkingEffort.trim())
    || 'default'
  );
  const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
  const promptSuggestionEnabled = typeof parsed.promptSuggestionEnabled === 'boolean'
    ? parsed.promptSuggestionEnabled
    : false;
  const autoCompactPct = Number(envObj.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || 0) || null;
  const autoCompactWindow = Number(parsed.autoCompactWindow || 0) || null;
  const permissionMode = typeof parsed?.permissions?.defaultMode === 'string'
    ? parsed.permissions.defaultMode.trim()
    : '';

  return {
    model,
    effort,
    permissionMode,
    promptSuggestionEnabled,
    autoCompactPct,
    autoCompactWindow,
  };
}

export function readOrgMeta() {
  const orgName = String(process.env.ROSTER_NAME || process.env.ORG_NAME || process.env.SCL_ORG || '').trim();
  const gcpProject = String(process.env.GCP_PROJECT_ID || process.env.SCL_GCP_PROJECT || '').trim();
  const rawRuntimeRepo = String(
    process.env.SUPER_RUNTIME_REPO
      || process.env.SCL_SUPER_RUNTIME_REPO
      || (orgName ? `${orgName}/cc-dispatch-super` : '')
  ).trim();
  const cleanRepo = rawRuntimeRepo.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const superRuntimeRepoUrl = cleanRepo
    ? (/^https?:\/\//i.test(rawRuntimeRepo) ? rawRuntimeRepo.replace(/\.git$/i, '') : `https://github.com/${cleanRepo}`)
    : '';
  return {
    orgName,
    rosterName: orgName,
    gcpProject,
    superRuntimeRepo: cleanRepo,
    superRuntimeRepoUrl,
  };
}

function sendTmuxLiteralLine(targetPane, line) {
  const tmuxBin = process.env.TMUX_BIN || 'tmux';
  const sendText = spawnSync(tmuxBin, ['send-keys', '-t', targetPane, '-l', line], { encoding: 'utf8', timeout: 2000 });
  if (sendText.error || sendText.status !== 0) return false;
  // Give interactive TUI (Ink/Claude Code) a short tick to flush literal text before Enter
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  const sendEnter = spawnSync(tmuxBin, ['send-keys', '-t', targetPane, 'Enter'], { encoding: 'utf8', timeout: 2000 });
  return !sendEnter.error && sendEnter.status === 0;
}

let lastTerminalActivityAtMs = 0;

export function recordTerminalActivity(nowMs = Date.now(), { throttleMs = 0 } = {}) {
  if (!Number.isFinite(nowMs) || nowMs <= 0) return lastTerminalActivityAtMs;
  if (throttleMs > 0 && lastTerminalActivityAtMs > 0 && (nowMs - lastTerminalActivityAtMs) < throttleMs) {
    return lastTerminalActivityAtMs;
  }
  if (nowMs > lastTerminalActivityAtMs) {
    lastTerminalActivityAtMs = nowMs;
  }
  return lastTerminalActivityAtMs;
}

export function resolveIdleLogoutHours(raw = process.env.CLAUDE_IDLE_LOGOUT_HOURS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 26;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

/**
 * Automatically sign out idle interactive Claude Sub sessions after CLAUDE_IDLE_LOGOUT_HOURS (default 26h)
 * so stale OAuth sessions do not remain signed in indefinitely.
 * Never touches Metered API / AI Gateway broker Crews, and never interrupts an active turn.
 */
export function checkAndPerformIdleClaudeLogout(options = {}) {
  const env = options.env || process.env;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const idleHours = options.idleHours !== undefined
    ? resolveIdleLogoutHours(options.idleHours)
    : resolveIdleLogoutHours(env.CLAUDE_IDLE_LOGOUT_HOURS);

  if (!Number.isFinite(idleHours) || idleHours <= 0) {
    return { loggedOut: false, reason: 'disabled', idleHours: 0 };
  }

  const configDir = options.configDir
    || env.CLAUDE_CONFIG_DIR
    || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'claude');
  const billing = detectWorkerBilling(env, configDir);
  if (billing.mode !== 'interactive' || billing.isApiBilled) {
    return { loggedOut: false, reason: 'not_interactive', mode: billing.mode };
  }

  const credsPath = path.join(configDir, '.credentials.json');
  if (!fs.existsSync(credsPath)) {
    return { loggedOut: false, reason: 'no_credentials' };
  }

  const stateFile = options.stateFile || getClaudeStateFile();
  const lockFile = options.lockFile || getOrchestrationLockFile();
  const telemetryFile = options.telemetryFile || getTelemetryFile();
  const st = readMergedClaudeState(stateFile, lockFile);
  const activity = st.claudeActivity || st.state || 'unknown';
  if (activity === 'working') {
    return { loggedOut: false, reason: 'claude_working' };
  }

  const telemetry = readTelemetry(telemetryFile);
  let credsMtimeMs = 0;
  try {
    credsMtimeMs = fs.statSync(credsPath).mtimeMs || 0;
  } catch {
    credsMtimeMs = 0;
  }

  const terminalActivityMs = options.terminalActivityAtMs !== undefined
    ? Number(options.terminalActivityAtMs || 0)
    : lastTerminalActivityAtMs;

  const parseIsoMs = (iso) => {
    const ms = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  };

  const candidates = [
    parseIsoMs(telemetry?.claude?.lastTurnStartedAt),
    parseIsoMs(telemetry?.claude?.lastReplyAt),
    parseIsoMs(telemetry?.orchestrator?.lastSentAt),
    parseIsoMs(st?.updatedAt),
    Number.isFinite(terminalActivityMs) && terminalActivityMs > 0 ? terminalActivityMs : 0,
    Number.isFinite(credsMtimeMs) && credsMtimeMs > 0 ? credsMtimeMs : 0,
  ];
  const lastActivityMs = Math.max(0, ...candidates);
  const thresholdMs = idleHours * 3600_000;
  const idleMs = Math.max(0, nowMs - lastActivityMs);

  if (lastActivityMs > 0 && idleMs < thresholdMs) {
    return {
      loggedOut: false,
      reason: 'active_within_window',
      idleMs,
      thresholdMs,
      lastActivityMs,
    };
  }

  const inspectPaneFn = options.inspectPane || inspectTerminalPane;
  const sendExitFn = options.sendExit || ((targetPane) => sendTmuxLiteralLine(targetPane, '/exit'));
  const runLogoutFn = options.runLogout || ((cfgDir) => spawnSync(
    env.CLAUDE_BIN || 'claude',
    ['auth', 'logout'],
    { encoding: 'utf8', timeout: 8000, env: { ...env, CLAUDE_CONFIG_DIR: cfgDir } }
  ));

  let exitedPane = false;
  try {
    const pane = inspectPaneFn();
    if (pane?.ok && pane.paneStatus === 'claude_running') {
      const targetPane = pane.paneId || pane.session;
      if (targetPane) {
        exitedPane = Boolean(sendExitFn(targetPane));
      }
    }
  } catch {
    // Non-fatal: continue with credential cleanup
  }

  try {
    runLogoutFn(configDir);
  } catch {
    // Best-effort CLI logout; direct credentials cleanup below guarantees sign-out
  }

  const credsPausedPath = path.join(configDir, '.credentials.json.paused');
  for (const p of [credsPath, credsPausedPath]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // Ignore cleanup race
    }
  }

  const idleLogoutAt = new Date(nowMs).toISOString();
  try {
    updateTelemetry((t) => {
      t.claude.idleLogoutAt = idleLogoutAt;
      t.claude.idleLogoutReason = 'idle_timeout';
      return t;
    }, telemetryFile);
  } catch {
    // Non-fatal telemetry write error
  }

  console.log(`[gateway] Auto-logged out idle Claude Sub session after ${(idleMs / 3600_000).toFixed(1)}h idle (threshold ${idleHours}h).`);
  return {
    loggedOut: true,
    reason: 'idle_timeout',
    idleMs,
    thresholdMs,
    idleLogoutAt,
    exitedPane,
  };
}

function handleTerminalPrompt(req, res) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 16384, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const rawPrompt = typeof parsed.prompt === 'string' ? parsed.prompt : '';
    const prompt = rawPrompt.replace(/[\r\n]+/g, ' ').trim();
    if (!prompt || prompt.length > 4000) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'prompt is required (max 4000 chars)' }));
    }

    const pane = inspectTerminalPane();
    const st = readClaudeState();
    const activity = st.claudeActivity || st.state || 'unknown';
    if (!pane.ok || pane.paneStatus !== 'claude_running') {
      res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({
        ok: false,
        error: `Claude Code is not currently running on '${slug}' (pane: ${pane.paneStatus}).`,
        terminal: pane,
      }));
    }
    const isForcedExit = prompt === '/exit' && parsed.force === true;
    if (activity === 'working' && !isForcedExit) {
      res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({
        ok: false,
        error: `Claude Code is currently working on '${slug}'. Wait for the turn to finish before sending a quick prompt.`,
        terminal: pane,
      }));
    }

    const preserveSuper = parsed.preserveSuper !== false;
    if (preserveSuper) {
      registerAgPromptTicket(prompt);
    }

    const targetPane = pane.paneId || pane.session;
    if (isForcedExit && activity === 'working') {
      spawnSync('tmux', ['send-keys', '-t', targetPane, 'Escape'], { encoding: 'utf8', timeout: 2000 });
    }
    if (!sendTmuxLiteralLine(targetPane, prompt)) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: `Failed to send prompt to tmux pane on '${slug}'.` }));
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      prompt,
      preserveSuper,
      message: `Sent prompt to Claude on '${slug}'.`,
    }));
  });
}

function handleTerminalClaudeSettings(req, res) {
  if (!isValidToken(req) && (req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
  }

  readJsonBody(req, res, 8192, (parsed) => {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const settingsPath = getClaudeSettingsPath();
    let cfg = {};
    try {
      if (fs.existsSync(settingsPath)) {
        const existing = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        if (existing && typeof existing === 'object') cfg = existing;
      }
    } catch {
      cfg = {};
    }

    const prevSettings = readClaudeSettings();
    let modelChanged = false;
    let nextModelValue = prevSettings.model;
    if (Object.prototype.hasOwnProperty.call(parsed, 'model')) {
      const rawModel = typeof parsed.model === 'string' ? parsed.model.trim() : '';
      if (rawModel && rawModel !== 'default' && !/^[A-Za-z0-9._:/[\]-]{1,120}$/.test(rawModel)) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'Invalid model identifier' }));
      }
      nextModelValue = rawModel === 'default' ? '' : rawModel;
      modelChanged = nextModelValue !== prevSettings.model;
      if (nextModelValue) {
        cfg.model = nextModelValue;
      } else {
        delete cfg.model;
      }
    }

    let effortChanged = false;
    let nextEffortValue = prevSettings.effort;
    if (Object.prototype.hasOwnProperty.call(parsed, 'effort')) {
      const rawEffort = typeof parsed.effort === 'string' ? parsed.effort.trim().toLowerCase() : 'default';
      const normalized = rawEffort || 'default';
      if (!VALID_CLAUDE_EFFORTS.has(normalized)) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'Effort must be default, low, medium, high, or max' }));
      }
      nextEffortValue = normalized;
      effortChanged = nextEffortValue !== prevSettings.effort;
      if (nextEffortValue === 'default') {
        delete cfg.effortLevel;
      } else {
        cfg.effortLevel = nextEffortValue;
      }
    }

    let suggChanged = false;
    if (Object.prototype.hasOwnProperty.call(parsed, 'promptSuggestionEnabled')) {
      const nextSugg = Boolean(parsed.promptSuggestionEnabled);
      suggChanged = nextSugg !== prevSettings.promptSuggestionEnabled;
      cfg.promptSuggestionEnabled = nextSugg;
    }

    writeAtomicJson(settingsPath, cfg);

    updateTelemetry((t) => {
      if (Object.prototype.hasOwnProperty.call(parsed, 'effort')) {
        t.claude.effort = nextEffortValue;
      }
      if (Object.prototype.hasOwnProperty.call(parsed, 'model') && nextModelValue) {
        t.claude.model = nextModelValue;
      }
      return t;
    });

    const pane = inspectTerminalPane();
    const st = readClaudeState();
    const activity = st.claudeActivity || st.state || 'unknown';
    const canApplyLive = parsed.applyLive !== false && pane.ok && pane.paneStatus === 'claude_running' && activity !== 'working';
    const liveCommands = [];

    if (canApplyLive) {
      if (modelChanged) {
        liveCommands.push(`/model ${nextModelValue || 'default'}`);
      }
      if (effortChanged && nextEffortValue !== 'default') {
        liveCommands.push(`/effort ${nextEffortValue}`);
      }
    }

    const sendLiveCommands = () => {
      const targetPane = pane.paneId || pane.session;
      liveCommands.forEach((cmd, idx) => {
        const dispatch = () => {
          registerAgPromptTicket(cmd);
          sendTmuxLiteralLine(targetPane, cmd);
        };
        if (idx === 0) {
          dispatch();
        } else {
          setTimeout(dispatch, idx * 300);
        }
      });
    };

    if (liveCommands.length > 0) {
      sendLiveCommands();
    }

    const updated = readClaudeSettings();
    const msgParts = [];
    if (liveCommands.length > 0) {
      msgParts.push(`Applied live (${liveCommands.join(' & ')}) & saved`);
    } else if (modelChanged || effortChanged) {
      msgParts.push(pane.paneStatus === 'claude_running' && activity === 'working'
        ? 'Saved to settings.json (Claude is mid-turn; applies on restart or once idle)'
        : 'Saved model/effort to settings.json');
    }
    if (suggChanged) {
      msgParts.push(updated.promptSuggestionEnabled
        ? 'Prompt suggestions ON (costs extra tokens; applies on next launch or via /config)'
        : 'Prompt suggestions OFF (applies on next launch or via /config)');
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      worker: slug,
      claudeSettings: updated,
      appliedLive: liveCommands.length > 0,
      liveCommands,
      message: msgParts.join(' · ') || 'Settings saved.',
    }));
  });
}

function renderTerminalWrapperPage(initialLaunch = null) {
  const slug = process.env.PROJECT_SLUG || 'claude-worker';
  const stForBanner = readClaudeState();
  const idleLogoutAt = (
    stForBanner?.billing?.mode === 'interactive'
    && !stForBanner?.billing?.credentialsPresent
    && stForBanner?.telemetry?.claude?.idleLogoutAt
  ) ? String(stForBanner.telemetry.claude.idleLogoutAt) : '';

  const initialNotice = initialLaunch?.launched
    ? (initialLaunch.action === 'login-and-launch'
        ? (idleLogoutAt
            ? 'Signed out after idle timeout — starting Claude login & session resume…'
            : 'Auto-starting Claude login & launch…')
        : (initialLaunch.action === 'resume'
            ? 'Auto-resuming last Claude session…'
            : 'Auto-launching Claude Code…'))
    : (idleLogoutAt
        ? 'Signed out after idle timeout — click Login & Launch to sign back in and resume.'
        : '');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(slug)} — Terminal</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      overflow: hidden;
      background: #0d1117;
      color: #e6edf3;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    body {
      display: flex;
      flex-direction: column;
    }
    #bar {
      min-height: 36px;
      padding: 4px 10px;
      background: #161b22;
      border-bottom: 1px solid #30363d;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12px;
      flex-shrink: 0;
    }
    #bar.collapsed { display: none; }
    .group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .slug {
      font-weight: 700;
      color: #f0f6fc;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      display: inline-block;
      flex-shrink: 0;
      background: #6e7681;
    }
    .dot.green { background: #3fb950; box-shadow: 0 0 7px #3fb950aa; animation: pulseDot 1.7s ease-in-out infinite; }
    .dot.blue { background: #58a6ff; }
    .dot.purple { background: #bc8cff; box-shadow: 0 0 7px #bc8cffaa; }
    .dot.amber { background: #e3b341; box-shadow: 0 0 7px #e3b341aa; animation: pulseDot 1.7s ease-in-out infinite; }
    @keyframes pulseDot {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.85); }
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      background: #21262d;
      border: 1px solid #30363d;
      color: #c9d1d9;
      font-size: 11px;
      white-space: nowrap;
      text-decoration: none;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pill.ok { background: #23863626; border-color: #2ea043; color: #7ee787; }
    .pill.blue { background: #1f6feb26; border-color: #1f6feb; color: #79c0ff; }
    .pill.warn { background: #d299222e; border-color: #d29922; color: #e3b341; }
    .pill.err { background: #da36332e; border-color: #f85149; color: #ff7b72; }
    .pill.purple { background: #8957e52e; border-color: #8957e5; color: #d2a8ff; }
    .pill.hidden { display: none; }
    a.pill:hover { filter: brightness(1.15); }
    button.btn, a.btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid #30363d;
      background: #21262d;
      color: #e6edf3;
      cursor: pointer;
      text-decoration: none;
      white-space: nowrap;
      line-height: 1.3;
    }
    button.btn:hover, a.btn:hover { background: #30363d; }
    button.btn.primary { background: #238636; border-color: #2ea043; color: #fff; }
    button.btn.primary:hover { background: #2ea043; }
    button.btn.pause { background: #b6232426; border-color: #f85149; color: #ff7b72; }
    button.btn.pause:hover { background: #b623244d; }
    button.btn.resume { background: #23863626; border-color: #2ea043; color: #7ee787; }
    button.btn.resume:hover { background: #2386364d; }
    button.btn.subtle, a.btn.subtle { background: transparent; color: #8b949e; border-color: #30363d; }
    button.btn.subtle:hover, a.btn.subtle:hover { color: #e6edf3; background: #21262d; }
    button.btn:disabled { opacity: 0.55; cursor: wait; }
    .hidden { display: none !important; }
    #feedback-strip {
      display: none;
      padding: 6px 10px;
      background: #2a2110;
      border-bottom: 1px solid #d29922;
      color: #f2cc60;
      font-size: 12px;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    #feedback-strip.open { display: flex; }
    #feedback-form {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: 1;
      min-width: 220px;
      max-width: 520px;
    }
    #feedback-input {
      flex: 1;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid #d2992288;
      background: #0d1117;
      color: #e6edf3;
      font-size: 12px;
    }
    #term-frame {
      flex: 1;
      width: 100%;
      height: 100%;
      border: none;
      background: #000;
      display: block;
    }
    #expand-pill {
      position: fixed;
      top: 6px;
      right: 10px;
      z-index: 20;
      display: none;
      padding: 3px 9px;
      border-radius: 999px;
      background: #161b22e6;
      border: 1px solid #30363d;
      color: #c9d1d9;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      backdrop-filter: blur(4px);
    }
    #expand-pill.visible { display: inline-flex; align-items: center; gap: 5px; }
    #expand-pill:hover { background: #21262d; color: #fff; }
    #help-btn {
      width: 22px;
      height: 22px;
      padding: 0;
      border-radius: 50%;
      justify-content: center;
      font-weight: 700;
    }
    #help-backdrop {
      position: fixed;
      inset: 0;
      z-index: 40;
      display: none;
      align-items: flex-start;
      justify-content: flex-end;
      padding: 44px 12px 16px;
      background: rgba(1, 4, 9, 0.58);
      backdrop-filter: blur(2px);
    }
    #help-backdrop.open { display: flex; }
    #help-card {
      width: 100%;
      max-width: 470px;
      max-height: calc(100vh - 64px);
      overflow-y: auto;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 10px;
      padding: 16px 18px;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
      font-size: 12.5px;
      line-height: 1.5;
      color: #c9d1d9;
    }
    .help-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 10px;
      padding-bottom: 8px;
      border-bottom: 1px solid #21262d;
    }
    .help-head h2 {
      margin: 0;
      font-size: 14px;
      color: #f0f6fc;
    }
    .help-sec {
      margin-top: 12px;
    }
    .help-sec h3 {
      margin: 0 0 6px;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #8b949e;
    }
    .help-list {
      margin: 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .help-list li {
      display: flex;
      gap: 8px;
      align-items: baseline;
    }
    .help-key {
      flex-shrink: 0;
      font-weight: 600;
      color: #f0f6fc;
      background: #21262d;
      border: 1px solid #30363d;
      border-radius: 5px;
      padding: 1px 6px;
      font-size: 11px;
      white-space: nowrap;
    }
    #help-card code {
      background: #21262d;
      padding: 1px 5px;
      border-radius: 4px;
      font-size: 11.5px;
      color: #e6edf3;
    }
    #tip-box {
      position: fixed;
      z-index: 60;
      display: none;
      max-width: 320px;
      padding: 7px 10px;
      border-radius: 7px;
      background: #0d1117f5;
      border: 1px solid #30363d;
      box-shadow: 0 10px 26px rgba(0, 0, 0, 0.6);
      color: #e6edf3;
      font-size: 11.5px;
      line-height: 1.45;
      pointer-events: none;
      white-space: normal;
    }
    #tip-box.visible { display: block; }
    .popover {
      position: fixed;
      z-index: 45;
      display: none;
      width: 280px;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 10px;
      padding: 12px 14px;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.6);
      font-size: 12px;
      color: #e6edf3;
    }
    .popover.open { display: block; }
    .pop-title {
      font-size: 12px;
      font-weight: 700;
      color: #f0f6fc;
      margin: 0 0 8px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .pop-label {
      display: block;
      font-size: 11px;
      color: #8b949e;
      margin: 8px 0 4px;
      font-weight: 600;
    }
    .pop-select, .pop-input {
      width: 100%;
      padding: 6px 8px;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      font-size: 12px;
    }
    .pop-input { margin-top: 6px; }
    .effort-row {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
    }
    .effort-opt {
      flex: 1;
      min-width: 46px;
      padding: 4px 6px;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #21262d;
      color: #c9d1d9;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
    }
    .effort-opt:hover { background: #30363d; }
    .effort-opt.active {
      background: #1f6feb33;
      border-color: #58a6ff;
      color: #79c0ff;
    }
    .pop-actions {
      display: flex;
      justify-content: flex-end;
      gap: 6px;
      margin-top: 12px;
    }
    .pop-note {
      font-size: 11px;
      color: #8b949e;
      margin-top: 8px;
      line-height: 1.4;
    }
    .prompt-item {
      width: 100%;
      text-align: left;
      padding: 7px 9px;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #21262d;
      color: #e6edf3;
      font-size: 11.5px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 2px;
      margin-bottom: 6px;
    }
    .prompt-item:last-child { margin-bottom: 0; }
    .prompt-item:hover { background: #30363d; }
    .prompt-item.highlight { border-color: #2ea043; background: #23863626; }
    .prompt-item small { color: #8b949e; font-size: 10.5px; }
    button.pill-btn {
      cursor: pointer;
      font-family: inherit;
    }
    button.pill-btn:hover { filter: brightness(1.15); }
    button.btn.sugg-on { background: #d299222e; border-color: #d29922; color: #f2cc60; }
    button.btn.sugg-on:hover { background: #d2992248; }
    button.btn.preview-live { background: #23863626; border-color: #2ea043; color: #7ee787; }
    button.btn.preview-live:hover { background: #23863648; }
    button.btn.preview-ready { background: #1f6feb26; border-color: #388bfd; color: #79c0ff; }
    button.btn.preview-ready:hover { background: #1f6feb45; }
    .preview-popover { width: 320px; max-height: 70vh; overflow-y: auto; }
    .preview-live-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 10px;
      border-radius: 7px;
      border: 1px solid #2ea043;
      background: #23863626;
      color: #7ee787;
      text-decoration: none;
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 8px;
    }
    .preview-live-card:hover { background: #23863642; }
    .preview-file-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
      max-height: 260px;
      overflow-y: auto;
    }
    .preview-file-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      text-decoration: none;
      font-size: 11.5px;
    }
    .preview-file-item:hover { background: #21262d; border-color: #58a6ff; }
    .preview-file-name {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .preview-file-meta {
      flex-shrink: 0;
      font-size: 10.5px;
      color: #8b949e;
    }
    .preview-empty {
      padding: 10px;
      border-radius: 7px;
      border: 1px dashed #30363d;
      background: #0d1117;
      color: #8b949e;
      font-size: 11.5px;
      line-height: 1.45;
    }
    .preview-empty code {
      background: #21262d;
      padding: 1px 4px;
      border-radius: 4px;
      color: #c9d1d9;
      font-size: 11px;
    }
    #help-snapshot {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin: 8px 0 10px;
      padding: 8px 10px;
      border-radius: 8px;
      background: #0d1117;
      border: 1px solid #21262d;
      font-size: 11px;
    }
    .help-prompt-box {
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 8px;
      padding: 10px 12px;
      margin-top: 6px;
    }
    .help-prompt-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;
      font-size: 11px;
      color: #8b949e;
    }
    #help-full-prompt {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      line-height: 1.45;
      color: #e6edf3;
    }
  </style>
</head>
<body>
  <header id="bar">
    <div class="group">
      <span class="slug"><span id="state-dot" class="dot"></span><span id="slug-label">${escapeHtml(slug)}</span></span>
      <span id="flavor-pill" class="pill hidden" data-tip="Crew Type (Roadwork vs. Utility)."></span>
      <a id="gh-pill" class="pill hidden" href="/github-auth" target="_blank" rel="noopener noreferrer" data-tip="GitHub repo access status. Click to open /github-auth."></a>
      <span id="repos-pill" class="pill hidden" data-tip="Seated Target (R/W) and Reference (RO) repositories."></span>
      <button id="state-pill" class="pill" type="button" style="cursor:default;font-family:inherit;" data-tip="Live tmux pane & Claude Code activity (auto-refreshes every 5s).">Connecting…</button>
      <span id="billing-pill" class="pill hidden" data-tip="Active Claude billing mode for this crew."></span>
      <button id="model-effort-btn" class="pill pill-btn" type="button" data-tip="Active Claude model & thinking effort. Click to switch model or effort level live (and save to settings.json).">⚙ Model · default ▾</button>
      <button id="ctx-pill" class="pill pill-btn hidden" type="button" data-tip="Context window fill (amber ≥70%, red ≥85%). Click to run /compact or to compact and set ongoing context efficiency run /autocompact XXXk on the command line (suggest /autocompact 400k).">Ctx 0% ▾</button>
      <span id="quota-pill" class="pill hidden" data-tip="Rolling 5-hour and 7-day claude.ai subscription quota usage (shown only in claude sub mode)."></span>
      <span id="upd-corhub-pill" class="pill hidden"></span>
      <span id="upd-cc-pill" class="pill hidden"></span>
      <span id="tool-pill" class="pill hidden" data-tip="Tool Claude Code is currently executing."></span>
      <span id="notice-pill" class="pill blue${initialNotice ? '' : ' hidden'}">${escapeHtml(initialNotice)}</span>
    </div>
    <div class="group">
      <button id="launch-primary-btn" class="btn primary hidden" type="button" data-tip="Launch or resume Claude Code in the idle tmux shell via cc-launch (auto-applies pending Corhub/CC updates).">▶ Launch Claude</button>
      <button id="launch-fresh-btn" class="btn hidden" type="button" data-tip="Start a brand-new Claude Code session via cc-launch --fresh (ignores previous session ID).">✨ Fresh</button>
      <button id="exit-claude-btn" class="btn hidden" type="button" data-tip="Send /exit to cleanly exit Claude Code in tmux (then click ▶ Resume Claude to auto-apply any pending updates and resume).">▶ /exit</button>
      <button id="prompt-primary-btn" class="btn primary hidden" type="button" data-tip="Context-aware 1-click prompt for idle Claude Code."></button>
      <button id="prompts-menu-btn" class="btn hidden" type="button" data-tip="Context-aware 1-click quick prompts to send when Claude Code is idle.">⚡ ▾</button>
      <button id="sugg-btn" class="btn subtle" type="button" data-tip="Claude's greyed-out next-prompt suggestions are OFF by default to save tokens. Click to turn ON (costs extra background tokens on every turn).">💡 Sugg: Off</button>
      <button id="toggle-super-btn" class="btn pause" type="button" data-paused="0" data-tip="Take manual control of this Crew (locks Super write access; Crew keeps running). Click '✋ Operator Control' on the left to hand control back.">✋ Take Control</button>
      <button id="preview-btn" class="btn subtle" type="button" data-tip="Private operator previews (/workspace/preview/ files, Roadwork /__roadwork/ docs &amp; auto-detected live dev servers). Click to open or copy links.">🌐 Preview ▾</button>
      <a class="btn subtle" href="/tooling-secrets" target="_blank" rel="noopener noreferrer" data-tip="Browser-masked Plane A tooling secret drop-in form (/tooling-secrets).">🔑 Secrets</a>
      <a id="dispatch-link" class="btn subtle" href="#" target="_blank" rel="noopener noreferrer" data-tip="Open the Works-wide CC Dispatch Works dashboard.">Dispatch</a>
      <a class="btn subtle" href="/terminal/?raw=1" data-tip="Escape hatch (/terminal/?raw=1): opens plain ttyd with no status bar and no auto-launch.">Raw</a>
      <button id="collapse-btn" class="btn subtle" type="button" data-tip="Collapse status bar into a corner pill for full-screen terminal space.">▴</button>
      <button id="help-btn" class="btn subtle" type="button" data-tip="Live crew guide and terminal bar legend." aria-label="Terminal bar help">?</button>
    </div>
  </header>

  <div id="tip-box" role="tooltip"></div>

  <div id="me-popover" class="popover" role="dialog" aria-label="Model and Effort Switcher">
    <div class="pop-title">
      <span>Model &amp; Effort</span>
      <button id="me-close-btn" class="btn subtle" type="button" aria-label="Close">✕</button>
    </div>
    <label class="pop-label" for="me-model-select">Model</label>
    <select id="me-model-select" class="pop-select">
      <option value="default">Default (plan / env default)</option>
      <option value="sonnet">sonnet</option>
      <option value="opus">opus</option>
      <option value="haiku">haiku</option>
      <option value="opus[1m]">opus[1m] (1M context)</option>
      <option value="sonnet[1m]">sonnet[1m] (1M context)</option>
      <option value="__custom__">Custom model ID…</option>
    </select>
    <input id="me-model-custom" class="pop-input hidden" type="text" placeholder="e.g. anthropic/claude-sonnet-4.6" autocomplete="off" />
    <label class="pop-label">Thinking Effort</label>
    <div id="me-effort-row" class="effort-row">
      <button type="button" class="effort-opt" data-effort="default">default</button>
      <button type="button" class="effort-opt" data-effort="low">low</button>
      <button type="button" class="effort-opt" data-effort="medium">medium</button>
      <button type="button" class="effort-opt" data-effort="high">high</button>
      <button type="button" class="effort-opt" data-effort="max">max</button>
    </div>
    <div id="me-note" class="pop-note">Saves to settings.json and applies live via <code>/model</code> &amp; <code>/effort</code> when Claude is idle.</div>
    <div class="pop-actions">
      <button id="me-cancel-btn" class="btn subtle" type="button">Cancel</button>
      <button id="me-apply-btn" class="btn primary" type="button">Apply</button>
    </div>
  </div>

  <div id="ctx-popover" class="popover" role="dialog" aria-label="Context and Compaction">
    <div class="pop-title">
      <span>Context &amp; Compaction</span>
      <button id="ctx-close-btn" class="btn subtle" type="button" aria-label="Close">✕</button>
    </div>
    <button id="ctx-compact-btn" class="btn primary" type="button" style="width:100%;justify-content:center;">🧹 Run /compact now</button>
    <button id="ctx-autocompact-400k-btn" class="btn" type="button" style="width:100%;justify-content:center;margin-top:6px;">⚡ Run /autocompact 400k (Suggested)</button>
    <div id="ctx-compact-note" class="pop-note">Runs directly in Claude Code when idle (keeps Super active).</div>
    <label class="pop-label" style="margin-top:12px;">Ongoing Context Efficiency (/autocompact)</label>
    <div id="ctx-autocompact-status" class="pop-note" style="margin-top:0;color:#c9d1d9;">Current: default</div>
    <div class="pop-note">
      To compact and set ongoing context efficiency, run <code>/autocompact XXXk</code> on the Claude command line (suggest <code>/autocompact 400k</code>), or set <code>CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=40</code> / <code>"autoCompactWindow": 400000</code> in <code>settings.json</code>.
    </div>
    <div class="help-prompt-box" style="margin-top:6px;padding:7px 9px;">
      <pre id="ctx-autocompact-snippet" style="margin:0;font-size:10.5px;color:#e6edf3;white-space:pre-wrap;">/autocompact 400k</pre>
    </div>
    <div class="pop-actions" style="margin-top:8px;">
      <button id="ctx-copy-snippet-btn" class="btn subtle" type="button">📋 Copy /autocompact 400k</button>
    </div>
  </div>

  <div id="prompts-popover" class="popover" role="dialog" aria-label="Context-Aware Quick Prompts">
    <div class="pop-title">
      <span>Quick Prompts</span>
      <button id="prompts-close-btn" class="btn subtle" type="button" aria-label="Close">✕</button>
    </div>
    <div id="prompts-list"></div>
    <div class="pop-note">Sends only while Claude is idle (preserves Super active state).</div>
  </div>

  <div id="preview-popover" class="popover preview-popover" role="dialog" aria-label="Operator Previews">
    <div class="pop-title">
      <span>🌐 Operator Previews</span>
      <div style="display:flex;gap:4px;">
        <button id="preview-refresh-btn" class="btn subtle" type="button" title="Refresh preview files &amp; dev server check" aria-label="Refresh previews">↻</button>
        <button id="preview-close-btn" class="btn subtle" type="button" aria-label="Close">✕</button>
      </div>
    </div>
    <div id="preview-body"></div>
    <div class="pop-actions" style="justify-content:space-between;align-items:center;">
      <button id="preview-copy-btn" class="btn subtle" type="button">📋 Copy URL</button>
      <div style="display:flex;gap:6px;align-items:center;">
        <a id="preview-docs-link" class="btn hidden" href="#" target="_blank" rel="noopener noreferrer" data-tip="Read-only Roadwork Markdown docs viewer (/__roadwork/).">📄 Docs ↗</a>
        <a id="preview-gallery-link" class="btn" href="#" target="_blank" rel="noopener noreferrer">Open Gallery ↗</a>
      </div>
    </div>
  </div>

  <div id="help-backdrop" role="dialog" aria-modal="true" aria-labelledby="help-title">
    <div id="help-card">
      <div class="help-head">
        <h2 id="help-title">Terminal Bar Guide — ${escapeHtml(slug)}</h2>
        <button id="help-close-btn" class="btn subtle" type="button" aria-label="Close help">✕</button>
      </div>
      <div id="help-snapshot"></div>
      <div class="help-sec">
        <h3>Assigning a Super (Road Project Level)</h3>
        <div class="help-prompt-box">
          <div class="help-prompt-head">
            <span>Supers lead an entire Road Project (1 Super → N Crews) — assign one from <strong>Dispatch → Road Project → 👷 + Super</strong>, or copy this fallback prompt for a standalone/cold session:</span>
            <button id="help-copy-full-btn" class="btn primary" type="button">📋 Copy Fallback Prompt</button>
          </div>
          <pre id="help-full-prompt">Loading live prompt…</pre>
        </div>
      </div>
      <div class="help-sec">
        <h3>Left — Live Status Indicators</h3>
        <ul class="help-list">
          <li><span class="help-key">🚧 Roadwork / 🔧 Utility</span><span>This Crew's type (structured Roadwork lifecycle vs. lightweight Utility workspace).</span></li>
          <li><span class="help-key">GH ✓ / GH ⚠</span><span>Whether this crew has a verified GitHub token connected. Click to manage tokens at <code>/github-auth</code>.</span></li>
          <li><span class="help-key">📦 N Target</span><span>Seated Target (R/W, a.k.a. Claude&rsquo;s <code>Trusted repo</code>) &amp; Reference (RO) repos from Dispatch. Shows amber <strong>📦 0 Target</strong> if no Target repo is assigned yet. Target repos &amp; <code>ROADWORK_CONFIG</code> auto-sync into user-level <code>~/.claude/settings.json</code> (<code>CLAUDE_CONFIG_DIR/settings.json</code>).</span></li>
          <li><span class="help-key">State Pill</span><span>Shows live tmux &amp; Claude state: <strong>Working</strong>, <strong>Claude Idle</strong>, <strong>✋ Operator Control</strong> (Crew is running; Super write access is locked — click to hand back!), <strong>Needs Input</strong>, <strong>Shell Idle</strong>, or a running command.</span></li>
          <li><span class="help-key">🔑 Billing (claude sub)</span><span><strong>Billing mode:</strong> interactive claude.ai Pro/Max <strong>subscription</strong> (OAuth persisted on <code>/workspace</code>; enables Claude Remote Control, Works-wide Sub pacing, and automatic sign-out after 26h idle via <code>CLAUDE_IDLE_LOGOUT_HOURS</code>).</span></li>
          <li><span class="help-key">💳 API / 🔀 Broker / OpenRouter</span><span><strong>Billing mode:</strong> pay-as-you-go via <strong>Project Broker (3-Tier Vault)</strong> (zero raw upstream keys on container; routes <code>opus</code>/<code>sonnet</code>/<code>haiku</code> via Dispatch), direct Anthropic API, or OpenRouter with live session spend (<code>$x.xx</code>). Consumer OAuth is automatically parked so it can never fall back silently.</span></li>
          <li><span class="help-key">⚙ Model · effort ▾</span><span>Shows active Claude model &amp; thinking effort. <strong>Click to switch</strong> model or effort live (applies via <code>/model</code> &amp; <code>/effort</code> when idle and persists to <code>settings.json</code>).</span></li>
          <li><span class="help-key">Ctx % ▾</span><span>Context window fill (amber ≥70%, red ≥85%). <strong>Click</strong> to run <code>/compact</code> or <code>/autocompact 400k</code>, or run <code>/autocompact XXXk</code> on the command line to set ongoing context efficiency and save tokens.</span></li>
          <li><span class="help-key">5h % · 7d %</span><span>Rolling 5-hour and 7-day subscription quota usage (shown only in <code>claude sub</code> mode).</span></li>
          <li><span class="help-key">🔴/🟢 Corhub · CC</span><span>Live update advisory pills. When red, click <strong>▶ /exit</strong> then <strong>▶ Resume Claude</strong> to auto-apply updates.</span></li>
        </ul>
      </div>
      <div class="help-sec">
        <h3>Right — Context-Aware Controls</h3>
        <ul class="help-list">
          <li><span class="help-key">▶ Launch / Resume</span><span>Appears when tmux is at an idle bash shell. Runs <code>cc-launch</code> (auto-applies pending Corhub/CC updates and passes <code>--resume</code> if a prior session exists).</span></li>
          <li><span class="help-key">▶ /exit</span><span>Cleanly exits the running Claude Code session in tmux (turns red when Corhub or CC updates are ready to install on next resume).</span></li>
          <li><span class="help-key">✨ Fresh</span><span>Starts a brand-new Claude session via <code>cc-launch --fresh</code> (ignoring the previous session ID).</span></li>
          <li><span class="help-key">🛣️ Get On Road / 🔄 Get Back On Road</span><span>Road-readiness button (shown only when Claude is idle): <strong>Get On Road</strong> when crew init is not complete yet (fresh <code>corhub/nexus</code>), <strong>Get Back On Road</strong> right after a restart/resume to re-run <code>corhub</code> L1–L8 launch checks, and hidden once rolling.</span></li>
          <li><span class="help-key">⚡ ▾</span><span>Quick-prompts menu (status update, checkpoint/handoff summary, or launch checks) when Claude is idle.</span></li>
          <li><span class="help-key">💡 Sugg: Off / On</span><span>Toggles Claude Code's greyed-out next-prompt suggestions in <code>settings.json</code>. <strong>Off by default</strong> — turning it on costs extra background tokens on every turn.</span></li>
          <li><span class="help-key">✋ Take Control</span><span>Locks Super write access so you can steer this Crew manually (same as <code>/cc-super-pause</code> in Claude Code; the Crew keeps running). Click the purple <strong>✋ Operator Control</strong> pill on the left (or send <code>/cc-super-resume</code> in Claude Code) to hand control back.</span></li>
          <li><span class="help-key">🌐 Preview ▾</span><span>Opens private operator previews (files in <code>/workspace/preview/</code>, read-only Roadwork docs at <code>/__roadwork/</code>, and auto-detected live dev servers on ports 3000/5173/4321/8000/4000/8088) at <code>https://${escapeHtml(slug)}-preview.&lt;domain&gt;</code>.</span></li>
          <li><span class="help-key">🔑 Secrets / Dispatch</span><span>Quick links to this crew's browser-masked Plane A secret drop-in form (<code>/tooling-secrets</code>) and the Works-wide CC Dispatch Works dashboard (legacy <code>/control</code> page remains available directly).</span></li>
          <li><span class="help-key">Raw</span><span>Escape hatch (<code>/terminal/?raw=1</code>): opens plain <code>ttyd</code> with no status bar and no auto-launch.</span></li>
          <li><span class="help-key">▴ / ?</span><span>Collapse the bar into a corner pill, or open this live guide.</span></li>
        </ul>
      </div>
    </div>
  </div>
  <div id="feedback-strip">
    <span id="feedback-question">⚠ Super needs input</span>
    <form id="feedback-form">
      <input id="feedback-input" type="text" placeholder="Type reply for Super…" autocomplete="off" />
      <button id="feedback-send-btn" class="btn primary" type="submit">Send</button>
      <button id="feedback-approve-btn" class="btn" type="button">✓ Approve</button>
    </form>
  </div>
  <button id="expand-pill" type="button" data-tip="Show terminal status bar">▾ ${escapeHtml(slug)}</button>
  <iframe id="term-frame" src="/terminal/?embed=1" title="${escapeHtml(slug)} terminal"></iframe>
  <script>
    const SLUG = ${JSON.stringify(slug)};
    const barEl = document.getElementById('bar');
    const expandPill = document.getElementById('expand-pill');
    const collapseBtn = document.getElementById('collapse-btn');
    const helpBtn = document.getElementById('help-btn');
    const helpBackdrop = document.getElementById('help-backdrop');
    const helpCloseBtn = document.getElementById('help-close-btn');
    const helpSnapshotEl = document.getElementById('help-snapshot');
    const helpFullPromptEl = document.getElementById('help-full-prompt');
    const helpCopyFullBtn = document.getElementById('help-copy-full-btn');
    const tipBoxEl = document.getElementById('tip-box');
    const frameEl = document.getElementById('term-frame');
    const stateDotEl = document.getElementById('state-dot');
    const flavorPillEl = document.getElementById('flavor-pill');
    const statePillEl = document.getElementById('state-pill');
    const billingPillEl = document.getElementById('billing-pill');
    const modelEffortBtn = document.getElementById('model-effort-btn');
    const ctxPillEl = document.getElementById('ctx-pill');
    const quotaPillEl = document.getElementById('quota-pill');
    const updCorhubPillEl = document.getElementById('upd-corhub-pill');
    const updCcPillEl = document.getElementById('upd-cc-pill');
    const toolPillEl = document.getElementById('tool-pill');
    const ghPillEl = document.getElementById('gh-pill');
    const reposPillEl = document.getElementById('repos-pill');
    const noticePillEl = document.getElementById('notice-pill');
    const launchPrimaryBtn = document.getElementById('launch-primary-btn');
    const launchFreshBtn = document.getElementById('launch-fresh-btn');
    const exitClaudeBtn = document.getElementById('exit-claude-btn');
    const promptPrimaryBtn = document.getElementById('prompt-primary-btn');
    const promptsMenuBtn = document.getElementById('prompts-menu-btn');
    const suggBtn = document.getElementById('sugg-btn');
    const toggleSuperBtn = document.getElementById('toggle-super-btn');
    const dispatchLinkEl = document.getElementById('dispatch-link');
    const feedbackStripEl = document.getElementById('feedback-strip');
    const feedbackQuestionEl = document.getElementById('feedback-question');
    const feedbackFormEl = document.getElementById('feedback-form');
    const feedbackInputEl = document.getElementById('feedback-input');
    const feedbackApproveBtn = document.getElementById('feedback-approve-btn');

    const mePopover = document.getElementById('me-popover');
    const meCloseBtn = document.getElementById('me-close-btn');
    const meCancelBtn = document.getElementById('me-cancel-btn');
    const meApplyBtn = document.getElementById('me-apply-btn');
    const meModelSelect = document.getElementById('me-model-select');
    const meModelCustom = document.getElementById('me-model-custom');
    const meEffortRow = document.getElementById('me-effort-row');

    const ctxPopover = document.getElementById('ctx-popover');
    const ctxCloseBtn = document.getElementById('ctx-close-btn');
    const ctxCompactBtn = document.getElementById('ctx-compact-btn');
    const ctxAutoCompact400kBtn = document.getElementById('ctx-autocompact-400k-btn');
    const ctxCompactNoteEl = document.getElementById('ctx-compact-note');
    const ctxAutoCompactStatusEl = document.getElementById('ctx-autocompact-status');
    const ctxCopySnippetBtn = document.getElementById('ctx-copy-snippet-btn');

    const promptsPopover = document.getElementById('prompts-popover');
    const promptsCloseBtn = document.getElementById('prompts-close-btn');
    const promptsListEl = document.getElementById('prompts-list');

    const previewBtn = document.getElementById('preview-btn');
    const previewPopover = document.getElementById('preview-popover');
    const previewRefreshBtn = document.getElementById('preview-refresh-btn');
    const previewCloseBtn = document.getElementById('preview-close-btn');
    const previewBodyEl = document.getElementById('preview-body');
    const previewCopyBtn = document.getElementById('preview-copy-btn');
    const previewDocsLinkEl = document.getElementById('preview-docs-link');
    const previewGalleryLinkEl = document.getElementById('preview-gallery-link');

    let latestStatus = null;
    let noticeTimer = null;
    let tipTimer = null;
    let selectedEffort = 'default';
    let previewOrigin = '';

    function focusTerminal() {
      try {
        if (frameEl && frameEl.contentWindow) frameEl.contentWindow.focus();
      } catch {}
    }

    frameEl.addEventListener('load', () => {
      setTimeout(focusTerminal, 120);
    });

    // Instant hover tooltips (works reliably even while #term-frame has keyboard focus)
    function hideTip() {
      if (tipTimer) clearTimeout(tipTimer);
      tipTimer = null;
      tipBoxEl.classList.remove('visible');
    }
    function showTipFor(target) {
      const text = target && target.dataset ? target.dataset.tip : '';
      if (!text) { hideTip(); return; }
      tipBoxEl.textContent = text;
      tipBoxEl.classList.add('visible');
      const rect = target.getBoundingClientRect();
      const tipRect = tipBoxEl.getBoundingClientRect();
      let left = rect.left + (rect.width / 2) - (tipRect.width / 2);
      left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));
      const top = Math.min(Math.max(rect.bottom + 64, 100), window.innerHeight - tipRect.height - 8);
      tipBoxEl.style.left = Math.round(left) + 'px';
      tipBoxEl.style.top = Math.round(top) + 'px';
    }
    document.addEventListener('pointerover', (e) => {
      const target = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (!target) { hideTip(); return; }
      if (tipTimer) clearTimeout(tipTimer);
      tipTimer = setTimeout(() => showTipFor(target), 120);
    });
    document.addEventListener('pointerout', (e) => {
      const from = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      const to = e.relatedTarget && e.relatedTarget.closest ? e.relatedTarget.closest('[data-tip]') : null;
      if (from && from !== to) hideTip();
    });
    barEl.addEventListener('pointerleave', hideTip);
    document.addEventListener('pointerdown', hideTip);

    function closeAllPopovers(refocus = false) {
      mePopover.classList.remove('open');
      ctxPopover.classList.remove('open');
      promptsPopover.classList.remove('open');
      previewPopover.classList.remove('open');
      helpBackdrop.classList.remove('open');
      hideTip();
      if (refocus) focusTerminal();
    }

    function positionPopover(popEl, anchorEl, alignRight = false) {
      const rect = anchorEl.getBoundingClientRect();
      popEl.classList.add('open');
      const popRect = popEl.getBoundingClientRect();
      let left = alignRight ? (rect.right - popRect.width) : rect.left;
      left = Math.max(8, Math.min(left, window.innerWidth - popRect.width - 8));
      const top = Math.min(rect.bottom + 6, window.innerHeight - popRect.height - 8);
      popEl.style.left = Math.round(left) + 'px';
      popEl.style.top = Math.round(top) + 'px';
    }

    (function initDispatchLink() {
      const host = window.location.hostname || '';
      const dotIdx = host.indexOf('.');
      if (dotIdx > 0 && host.indexOf('.', dotIdx + 1) > 0) {
        dispatchLinkEl.href = window.location.protocol + '//cc-dispatch-works.' + host.slice(dotIdx + 1);
        previewOrigin = window.location.protocol + '//' + host.slice(0, dotIdx) + '-preview.' + host.slice(dotIdx + 1);
      } else {
        dispatchLinkEl.classList.add('hidden');
        if (host === 'localhost' || host === '127.0.0.1') {
          previewOrigin = window.location.protocol + '//' + host + ':8081';
        }
      }
      if (previewOrigin) {
        previewGalleryLinkEl.href = previewOrigin + '/__files/';
      } else {
        previewGalleryLinkEl.classList.add('hidden');
      }
    })();

    function showNotice(text, cls = 'blue', durationMs = 5500) {
      if (noticeTimer) clearTimeout(noticeTimer);
      if (!text) {
        noticePillEl.className = 'pill hidden';
        noticePillEl.textContent = '';
        return;
      }
      noticePillEl.className = 'pill ' + cls;
      noticePillEl.textContent = text;
      noticeTimer = setTimeout(() => {
        noticePillEl.className = 'pill hidden';
      }, durationMs);
    }

    if (noticePillEl.textContent.trim()) {
      noticeTimer = setTimeout(() => { noticePillEl.className = 'pill hidden'; }, 6000);
    }

    function fmtElapsed(iso) {
      if (!iso) return '';
      const ms = Date.now() - Date.parse(iso);
      if (!Number.isFinite(ms) || ms < 0) return '';
      const sec = Math.floor(ms / 1000);
      if (sec < 60) return sec + 's';
      const min = Math.floor(sec / 60);
      if (min < 60) return min + 'm ' + (sec % 60) + 's';
      return Math.floor(min / 60) + 'h ' + (min % 60) + 'm';
    }

    function shortModel(name) {
      const s = String(name || '').trim();
      if (!s) return '';
      return s.replace(new RegExp('^anthropic/', 'i'), '').replace(new RegExp('^claude-', 'i'), '');
    }

    function setEffortButtons(val) {
      selectedEffort = val || 'default';
      meEffortRow.querySelectorAll('.effort-opt').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.effort === selectedEffort);
      });
    }

    function syncModelEffortPopover(st) {
      const cs = (st && st.claudeSettings) || {};
      const modelVal = cs.model || 'default';
      const known = Array.from(meModelSelect.options).some((o) => o.value === modelVal);
      if (known) {
        meModelSelect.value = modelVal;
        meModelCustom.classList.add('hidden');
        meModelCustom.value = '';
      } else {
        meModelSelect.value = '__custom__';
        meModelCustom.classList.remove('hidden');
        meModelCustom.value = modelVal;
      }
      setEffortButtons(cs.effort || 'default');
    }

    function renderQuickPromptsList(st) {
      const term = (st && st.terminal) || {};
      const isBare = term.workerFlavor === 'bare';
      const nexusInit = Boolean(term.nexusInitialized);
      const items = [];
      if (!isBare && !nexusInit) {
        items.push({
          label: '🛣️ Get On Road',
          desc: 'Crew init incomplete — kick off corhub L1–L8 setup',
          prompt: 'Run launch checks',
          highlight: true,
        });
      } else if (!isBare && term.needsResumeChecks) {
        items.push({
          label: '🔄 Get Back On Road',
          desc: 'Re-run corhub L1–L8 launch checks after restart/resume',
          prompt: 'Resumed after restart — please run launch checks L1–L8 and report status.',
          highlight: true,
        });
      }
      items.push(
        {
          label: '🧭 Status & next step',
          desc: 'Ask Claude where things stand and what is next',
          prompt: 'Give me a concise status update: where are we and what is the next step?',
        },
        {
          label: '📝 Checkpoint & handoff summary',
          desc: 'Summarize progress, git state, and blockers for handoff',
          prompt: 'Summarize current progress, git status, and any open blockers for handoff.',
        }
      );
      promptsListEl.innerHTML = '';
      items.forEach((item) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'prompt-item' + (item.highlight ? ' highlight' : '');
        const strong = document.createElement('strong');
        strong.textContent = item.label;
        const sm = document.createElement('small');
        sm.textContent = item.desc;
        b.appendChild(strong);
        b.appendChild(sm);
        b.addEventListener('click', () => {
          closeAllPopovers(false);
          sendQuickPrompt(item.prompt);
        });
        promptsListEl.appendChild(b);
      });
    }

    function applyStatus(st) {
      latestStatus = st;
      const term = st.terminal || {};
      const paneStatus = term.paneStatus || 'unknown';
      const paused = Boolean(st.orchestrationPaused);
      const feedback = st.operatorFeedback || {};
      const activity = st.claudeActivity || st.state || 'unknown';
      const billing = st.billing || { mode: 'interactive', isApiBilled: false, credentialsPresent: false, providerHost: 'claude.ai', sessionCostUsd: null };
      const cs = st.claudeSettings || { model: '', effort: 'default', promptSuggestionEnabled: false };
      const tel = st.telemetry || {};
      const claudeTel = tel.claude || {};
      const planUsage = claudeTel.planUsage || {};
      const gh = st.github || {};
      const lastSid = String(st.lastSessionId || '').trim();
      const ctxPct = Number(claudeTel.contextPct || 0);
      const claudeIdle = paneStatus === 'claude_running' && activity !== 'working';

      // 0. Crew Type pill (Roadwork vs. Utility)
      const isBareFlavor = (term.workerFlavor || st.workerFlavor) === 'bare';
      flavorPillEl.className = isBareFlavor ? 'pill' : 'pill blue';
      flavorPillEl.textContent = isBareFlavor ? '🔧 Utility' : '🚧 Roadwork';
      flavorPillEl.dataset.tip = isBareFlavor
        ? 'Utility Crew (lightweight direct /workspace mode)'
        : 'Roadwork Crew (structured corhub lifecycle)';

      // 1. Live state dot + pill
      let dotCls = 'dot';
      let pillCls = 'pill';
      let label = 'Unknown';
      if (feedback.waiting) {
        dotCls = 'dot amber';
        pillCls = 'pill warn';
        label = '⚠ Needs Input';
      } else if (paused) {
        dotCls = 'dot purple';
        pillCls = 'pill purple';
        label = '✋ Operator Control';
      } else if (paneStatus === 'claude_running') {
        if (activity === 'working') {
          dotCls = 'dot green';
          pillCls = 'pill ok';
          const elapsed = fmtElapsed(claudeTel.lastTurnStartedAt || st.updatedAt);
          label = 'Working' + (elapsed ? ' ' + elapsed : '');
        } else {
          dotCls = 'dot blue';
          pillCls = 'pill blue';
          label = 'Claude Idle';
        }
      } else if (paneStatus === 'shell_idle') {
        const wasIdleLogout = billing.mode === 'interactive' && !billing.credentialsPresent && Boolean(claudeTel.idleLogoutAt);
        dotCls = wasIdleLogout ? 'dot amber' : 'dot';
        pillCls = wasIdleLogout ? 'pill warn' : 'pill';
        label = wasIdleLogout
          ? '⚠ Idle Sign-Out · Login Needed'
          : ((billing.mode === 'interactive' && !billing.credentialsPresent)
              ? '⚠ Shell Idle · Login Needed'
              : '○ Shell Idle');
      } else if (paneStatus === 'busy') {
        dotCls = 'dot amber';
        pillCls = 'pill warn';
        label = '⚙ Running: ' + (term.foregroundCommand || term.currentCommand || 'cmd');
      } else if (paneStatus === 'no_session') {
        dotCls = 'dot';
        pillCls = 'pill err';
        label = 'No tmux session';
      }
      stateDotEl.className = dotCls;
      statePillEl.className = paused ? (pillCls + ' pill-btn') : pillCls;
      statePillEl.style.cursor = paused ? 'pointer' : 'default';
      statePillEl.dataset.paused = paused ? '1' : '0';
      statePillEl.dataset.tip = paused
        ? "Operator control is active — this Crew is still running, but Super write access is locked. Click here to hand control back to the Super (same as typing /cc-super-resume in Claude Code)."
        : 'Live tmux pane & Claude Code activity (auto-refreshes every 5s).';
      statePillEl.textContent = label;

      // 2. Billing & Spend pill
      const costSuffix = (billing.sessionCostUsd !== null && billing.sessionCostUsd !== undefined && Number.isFinite(Number(billing.sessionCostUsd)))
        ? ' · $' + Number(billing.sessionCostUsd).toFixed(2)
        : '';
      if (billing.mode === 'openrouter') {
        billingPillEl.className = 'pill purple';
        billingPillEl.textContent = '🔀 OpenRouter' + costSuffix;
        billingPillEl.dataset.tip = 'Billing: Pay-as-you-go via OpenRouter (' + (billing.providerHost || 'openrouter.ai') + '). Consumer OAuth is parked.';
      } else if (billing.mode === 'anthropic-api' || billing.mode === 'custom-api') {
        billingPillEl.className = 'pill warn';
        billingPillEl.textContent = '💳 ' + (billing.mode === 'anthropic-api' ? 'Anthropic API' : (billing.providerHost || 'API')) + costSuffix;
        billingPillEl.dataset.tip = 'Billing: Pay-as-you-go API (' + (billing.providerHost || 'api.anthropic.com') + '). Consumer OAuth is parked.';
      } else {
        billingPillEl.className = 'pill blue';
        billingPillEl.textContent = '🔑 Billing (claude sub)';
        billingPillEl.dataset.tip = 'Billing: Interactive claude.ai Pro/Max subscription (OAuth persisted on /workspace; Remote Control enabled).';
      }

      // 3. Model & Effort Switcher pill
      const activeModel = shortModel(claudeTel.model || cs.model || billing.defaultModel) || 'Model';
      const activeEffort = cs.effort || claudeTel.effort || 'default';
      modelEffortBtn.textContent = '⚙ ' + activeModel + ' · ' + activeEffort + ' ▾';
      modelEffortBtn.dataset.tip = 'Active model (' + activeModel + ') & thinking effort (' + activeEffort + '). Click to switch live via /model & /effort or save to settings.json.';

      // 4. Context % pill button (click for /compact + auto-compact instructions)
      if (paneStatus === 'claude_running' || ctxPct > 0) {
        ctxPillEl.textContent = (ctxPct >= 75 ? '🧹 ' : '') + 'Ctx ' + ctxPct + '% ▾';
        ctxPillEl.className = 'pill pill-btn' + (ctxPct >= 85 ? ' err' : (ctxPct >= 70 ? ' warn' : ''));
        const curAuto = cs.autoCompactWindow
          ? (' Current autoCompactWindow: ' + Math.round(cs.autoCompactWindow / 1000) + 'k.')
          : (cs.autoCompactPct ? (' Current CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: ' + cs.autoCompactPct + '%.') : '');
        ctxPillEl.dataset.tip = 'Context window fill (amber ≥70%, red ≥85%).' + curAuto + ' Click to run /compact or to compact and set ongoing context efficiency run /autocompact XXXk on the command line (suggest /autocompact 400k).';
        ctxAutoCompactStatusEl.textContent = cs.autoCompactWindow
          ? ('Current: autoCompactWindow = ' + cs.autoCompactWindow + ' (' + Math.round(cs.autoCompactWindow / 1000) + 'k)')
          : (cs.autoCompactPct
              ? ('Current: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = ' + cs.autoCompactPct + '%')
              : 'Current: default (not overridden)');
        ctxCompactBtn.disabled = !claudeIdle;
        ctxAutoCompact400kBtn.disabled = !claudeIdle;
        ctxCompactNoteEl.textContent = claudeIdle
          ? 'Runs directly in Claude Code when idle (keeps Super active).'
          : 'Available once Claude Code is running and idle.';
      } else {
        ctxPillEl.className = 'pill pill-btn hidden';
      }

      // 5. Plan Usage (interactive mode only)
      const has5h = planUsage.fiveHourPct !== null && planUsage.fiveHourPct !== undefined;
      const has7d = planUsage.sevenDayPct !== null && planUsage.sevenDayPct !== undefined;
      if (!billing.isApiBilled && (has5h || has7d)) {
        const qParts = [];
        if (has5h) qParts.push('5h ' + Math.round(Number(planUsage.fiveHourPct)) + '%');
        if (has7d) qParts.push('7d ' + Math.round(Number(planUsage.sevenDayPct)) + '%');
        const maxPct = Math.max(has5h ? Number(planUsage.fiveHourPct) : 0, has7d ? Number(planUsage.sevenDayPct) : 0);
        quotaPillEl.textContent = qParts.join(' · ');
        quotaPillEl.className = 'pill' + (maxPct >= 85 ? ' err' : (maxPct >= 70 ? ' warn' : ''));
      } else {
        quotaPillEl.className = 'pill hidden';
      }

      // 6. Current tool snippet when Claude is actively working
      if (paneStatus === 'claude_running' && activity === 'working' && claudeTel.currentTool) {
        const target = claudeTel.currentToolTarget ? ': ' + claudeTel.currentToolTarget : '';
        toolPillEl.textContent = '⚙ ' + claudeTel.currentTool + target;
        toolPillEl.className = 'pill ok';
      } else {
        toolPillEl.className = 'pill hidden';
      }

      // 7. GitHub auth badge
      if (gh && typeof gh.connected === 'boolean') {
        ghPillEl.textContent = gh.connected ? ('GH ✓' + (gh.account ? ' ' + gh.account : '')) : 'GH ⚠';
        ghPillEl.className = 'pill ' + (gh.connected ? 'ok' : 'warn');
        ghPillEl.dataset.tip = gh.connected
          ? ('GitHub repo access active' + (gh.account ? ' (' + gh.account + ')' : '') + '. Click to manage at /github-auth.')
          : 'GitHub repo token not connected yet. Click to connect at /github-auth.';
      }

      // 7b. Seated Target & Reference repos badge
      if (reposPillEl && st.repos && Array.isArray(st.repos.repos)) {
        const allRepos = st.repos.repos;
        const targets = allRepos.filter((r) => String(r.role || 'target').toLowerCase() === 'target');
        const refs = allRepos.filter((r) => String(r.role || '').toLowerCase() === 'reference');
        reposPillEl.textContent = '📦 ' + targets.length + ' Target' + (refs.length > 0 ? (' · ' + refs.length + ' Ref') : '');
        reposPillEl.className = 'pill ' + (targets.length > 0 ? 'ok' : 'warn');
        const tipLines = [];
        if (targets.length > 0) {
          tipLines.push('Target (R/W): ' + targets.map((r) => r.fullName || r.mountDir).join(', '));
        } else {
          tipLines.push('No Target (R/W) repo seated yet — assign one on Dispatch before starting build work.');
        }
        if (refs.length > 0) {
          tipLines.push('Reference (RO): ' + refs.map((r) => r.fullName || r.mountDir).join(', '));
        }
        reposPillEl.dataset.tip = tipLines.join(' | ');
      }

      // 8. Prompt Suggestions toggle (default Off)
      const suggOn = Boolean(cs.promptSuggestionEnabled);
      suggBtn.dataset.enabled = suggOn ? '1' : '0';
      suggBtn.textContent = suggOn ? '💡 Sugg: On' : '💡 Sugg: Off';
      suggBtn.className = suggOn ? 'btn sugg-on' : 'btn subtle';
      suggBtn.dataset.tip = suggOn
        ? "Claude's greyed-out next-prompt suggestions are ON (warning: costs extra background tokens on every turn). Click to turn OFF."
        : "Claude's greyed-out next-prompt suggestions are OFF by default to save tokens. Click to turn ON (warning: costs extra background tokens on every turn).";

      // 9. Context-aware launch, 1-click prompt, & pickup buttons
      const isBare = term.workerFlavor === 'bare';
      if (paneStatus === 'shell_idle') {
        launchPrimaryBtn.classList.remove('hidden');
        if (billing.mode === 'interactive' && !billing.credentialsPresent) {
          launchPrimaryBtn.textContent = '🔑 Login & Launch';
          launchPrimaryBtn.dataset.launchMode = 'login';
          launchPrimaryBtn.dataset.tip = claudeTel.idleLogoutAt
            ? 'Session was automatically signed out after being idle. Click to run claude auth login && cc-launch and resume your previous session.'
            : 'Interactive claude sub not signed in yet. Runs claude auth login && cc-launch.';
          launchFreshBtn.classList.add('hidden');
        } else {
          launchPrimaryBtn.textContent = lastSid ? '▶ Resume Claude' : '▶ Launch Claude';
          launchPrimaryBtn.dataset.launchMode = 'auto';
          launchPrimaryBtn.dataset.tip = lastSid
            ? 'Runs cc-launch (auto-resumes last Claude session via --resume).'
            : (isBare ? 'Runs cc-launch to start Claude Code in /workspace/corhub/nexus (utility stub).' : 'Runs cc-launch to start Claude Code in /workspace/corhub/nexus.');
          if (lastSid) {
            launchFreshBtn.classList.remove('hidden');
          } else {
            launchFreshBtn.classList.add('hidden');
          }
        }
        promptPrimaryBtn.classList.add('hidden');
        promptsMenuBtn.classList.add('hidden');
        exitClaudeBtn.classList.add('hidden');
      } else if (paneStatus === 'claude_running') {
        launchPrimaryBtn.classList.add('hidden');
        launchFreshBtn.classList.add('hidden');
        exitClaudeBtn.classList.remove('hidden');

        if (claudeIdle) {
          promptsMenuBtn.classList.remove('hidden');
          if (!isBare && !term.nexusInitialized) {
            promptPrimaryBtn.classList.remove('hidden');
            promptPrimaryBtn.textContent = '🛣️ Get On Road';
            promptPrimaryBtn.dataset.prompt = 'Run launch checks';
            promptPrimaryBtn.dataset.tip = 'Crew initialization is not complete yet (corhub/nexus is empty). Click to send the opening message and run corhub launch checks L1–L8 (keeps Super active).';
          } else if (!isBare && term.needsResumeChecks) {
            promptPrimaryBtn.classList.remove('hidden');
            promptPrimaryBtn.textContent = '🔄 Get Back On Road';
            promptPrimaryBtn.dataset.prompt = 'Resumed after restart — please run launch checks L1–L8 and report status.';
            promptPrimaryBtn.dataset.tip = 'Session resumed after a restart — corhub expects launch checks L1–L8 to re-run before continuing (keeps Super active).';
          } else {
            promptPrimaryBtn.classList.add('hidden');
          }
        } else {
          promptPrimaryBtn.classList.add('hidden');
          promptsMenuBtn.classList.add('hidden');
        }
      } else {
        launchPrimaryBtn.classList.add('hidden');
        launchFreshBtn.classList.add('hidden');
        exitClaudeBtn.classList.add('hidden');
        promptPrimaryBtn.classList.add('hidden');
        promptsMenuBtn.classList.add('hidden');
      }

      // 9b. Corhub & Claude Code update advisory pills + /exit highlight
      const upd = st.updates || null;
      const chUpd = upd && upd.corhub;
      const ccUpd = upd && upd.claudeCode;
      let anyUpdateReady = false;
      if (chUpd && chUpd.applicable && chUpd.status !== 'unknown') {
        const chReady = Boolean(chUpd.updateAvailable);
        if (chReady) anyUpdateReady = true;
        updCorhubPillEl.className = chReady ? 'pill err' : 'pill ok';
        updCorhubPillEl.textContent = chReady ? '🔴 Corhub Update' : '🟢 Corhub';
        updCorhubPillEl.dataset.tip = chReady
          ? ('New Corhub commit ready (' + (chUpd.localSha || '?') + ' → ' + (chUpd.remoteSha || '?') + '). Click ▶ /exit then ▶ Resume Claude to auto-update.')
          : ('Corhub up to date (' + (chUpd.localSha || 'current') + ').');
      } else {
        updCorhubPillEl.className = 'pill hidden';
      }
      if (ccUpd && ccUpd.status !== 'unknown') {
        const ccReady = Boolean(ccUpd.updateAvailable);
        if (ccReady) anyUpdateReady = true;
        updCcPillEl.className = ccReady ? 'pill err' : 'pill ok';
        updCcPillEl.textContent = ccReady ? '🔴 CC Update' : ('🟢 CC' + (ccUpd.localVersion ? ' v' + ccUpd.localVersion : ''));
        updCcPillEl.dataset.tip = ccReady
          ? ('Claude Code update ready (v' + (ccUpd.localVersion || '?') + ' → v' + (ccUpd.latestVersion || '?') + '). Click ▶ /exit then ▶ Resume Claude to auto-install.')
          : ('Claude Code up to date' + (ccUpd.localVersion ? ' (v' + ccUpd.localVersion + ')' : '') + '.');
      } else {
        updCcPillEl.className = 'pill hidden';
      }
      exitClaudeBtn.style.borderColor = anyUpdateReady ? '#f85149' : '';
      exitClaudeBtn.style.color = anyUpdateReady ? '#ffa198' : '';
      exitClaudeBtn.dataset.tip = anyUpdateReady
        ? 'Updates ready! Click ▶ /exit, then click ▶ Resume Claude to auto-apply updates and resume.'
        : 'Send /exit to cleanly exit the running Claude Code session in tmux.';

      // 10. Take Control button (hidden when Operator Control is already active — click '✋ Operator Control' pill on the left to hand back)
      toggleSuperBtn.dataset.paused = paused ? '1' : '0';
      toggleSuperBtn.className = paused ? 'btn pause hidden' : 'btn pause';
      toggleSuperBtn.textContent = '✋ Take Control';
      toggleSuperBtn.dataset.tip = "Take manual control of this Crew (locks Super write access; Crew keeps running). Click '✋ Operator Control' on the left to hand control back.";

      // 11. Operator feedback strip (only if Super is waiting on human input)
      if (feedback.waiting) {
        feedbackQuestionEl.textContent = '⚠ Super asks: ' + (feedback.question || 'Input needed');
        feedbackStripEl.classList.add('open');
      } else {
        feedbackStripEl.classList.remove('open');
      }

      // 12. Operator Previews button badge (/workspace/preview/ files & live dev server)
      const pv = st.preview || { livePort: null, files: [] };
      const pvFiles = Array.isArray(pv.files) ? pv.files : [];
      const pvLivePort = pv.livePort || null;
      if (pvLivePort && pvFiles.length > 0) {
        previewBtn.textContent = '🚀 Live + ' + pvFiles.length + ' ▾';
        previewBtn.className = 'btn preview-live';
        previewBtn.dataset.tip = 'Live dev server on :' + pvLivePort + ' and ' + pvFiles.length + ' saved file' + (pvFiles.length === 1 ? '' : 's') + ' in /workspace/preview/. Click to open.';
      } else if (pvLivePort) {
        previewBtn.textContent = '🚀 Live :' + pvLivePort + ' ▾';
        previewBtn.className = 'btn preview-live';
        previewBtn.dataset.tip = 'Live dev server detected on port ' + pvLivePort + '. Click to open ' + (previewOrigin || 'preview') + '.';
      } else if (pvFiles.length > 0) {
        previewBtn.textContent = '🌐 Preview (' + pvFiles.length + ') ▾';
        previewBtn.className = 'btn preview-ready';
        previewBtn.dataset.tip = pvFiles.length + ' saved preview file' + (pvFiles.length === 1 ? '' : 's') + ' in /workspace/preview/. Click to open.';
      } else {
        previewBtn.textContent = '🌐 Preview ▾';
        previewBtn.className = 'btn subtle';
        previewBtn.dataset.tip = 'Private operator previews (/workspace/preview/ files & auto-detected live dev servers). Click to open gallery or copy link.';
      }
      if (previewPopover.classList.contains('open')) {
        renderPreviewPopover(st);
      }

      if (helpBackdrop.classList.contains('open')) {
        renderDynamicHelp(st);
      }
    }

    function previewIconFor(file) {
      if (file && file.isDir) return '📁';
      const ext = String((file && file.ext) || '').toLowerCase();
      if (ext === '.html' || ext === '.htm') return '🌐';
      if (ext === '.pdf') return '📕';
      if (ext === '.md') return '📝';
      if (ext === '.svg' || ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif' || ext === '.webp') return '🖼️';
      if (ext === '.json' || ext === '.csv') return '📊';
      return '📄';
    }

    function fmtPreviewSize(bytes) {
      const n = Number(bytes || 0);
      if (!Number.isFinite(n) || n <= 0) return '';
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      return (n / 1048576).toFixed(1) + ' MB';
    }

    function renderPreviewPopover(st) {
      const pv = (st && st.preview) || { livePort: null, files: [] };
      const pvFiles = Array.isArray(pv.files) ? pv.files : [];
      const pvLivePort = pv.livePort || null;
      previewBodyEl.innerHTML = '';

      if (pvLivePort && previewOrigin) {
        const liveA = document.createElement('a');
        liveA.className = 'preview-live-card';
        liveA.href = previewOrigin + '/';
        liveA.target = '_blank';
        liveA.rel = 'noopener noreferrer';
        const leftSpan = document.createElement('span');
        leftSpan.textContent = '🚀 Live App (port :' + pvLivePort + ')';
        const rightSpan = document.createElement('span');
        rightSpan.textContent = 'Open ↗';
        liveA.appendChild(leftSpan);
        liveA.appendChild(rightSpan);
        previewBodyEl.appendChild(liveA);
      }

      if (pvFiles.length > 0) {
        const lbl = document.createElement('div');
        lbl.className = 'pop-label';
        lbl.style.marginTop = pvLivePort ? '6px' : '0';
        lbl.textContent = '/workspace/preview/ (' + pvFiles.length + ')';
        previewBodyEl.appendChild(lbl);

        const list = document.createElement('div');
        list.className = 'preview-file-list';
        pvFiles.forEach((f) => {
          const a = document.createElement('a');
          a.className = 'preview-file-item';
          a.href = previewOrigin ? (previewOrigin + (f.urlPath || '/__files/')) : '#';
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          const nameWrap = document.createElement('span');
          nameWrap.className = 'preview-file-name';
          nameWrap.textContent = previewIconFor(f) + ' ' + (f.name || f.relPath || 'file');
          const meta = document.createElement('span');
          meta.className = 'preview-file-meta';
          meta.textContent = fmtPreviewSize(f.size) || '↗';
          a.appendChild(nameWrap);
          a.appendChild(meta);
          list.appendChild(a);
        });
        previewBodyEl.appendChild(list);
      } else if (!pvLivePort) {
        const empty = document.createElement('div');
        empty.className = 'preview-empty';
        empty.innerHTML = 'No preview files or running dev servers detected yet.<br /><br />Save HTML/PDF/images/MD into <code>/workspace/preview/</code>, or start a dev server on port <code>3000</code>, <code>5173</code>, <code>4321</code>, <code>8000</code>, <code>4000</code>, or <code>8088</code> (or ask Claude to run <code>/preview</code>).';
        previewBodyEl.appendChild(empty);
      }

      if (previewOrigin) {
        previewGalleryLinkEl.href = pvLivePort ? (previewOrigin + '/__files/') : (previewOrigin + '/');
        previewGalleryLinkEl.textContent = pvLivePort ? 'Saved Files ↗' : 'Open Gallery ↗';
        previewGalleryLinkEl.classList.remove('hidden');
        if (previewDocsLinkEl) {
          if (!isBare) {
            previewDocsLinkEl.href = previewOrigin + '/__roadwork/';
            previewDocsLinkEl.classList.remove('hidden');
          } else {
            previewDocsLinkEl.classList.add('hidden');
          }
        }
        previewCopyBtn.dataset.url = pvLivePort ? (previewOrigin + '/') : (previewOrigin + '/__files/');
      } else {
        if (previewDocsLinkEl) previewDocsLinkEl.classList.add('hidden');
        previewGalleryLinkEl.classList.add('hidden');
        previewCopyBtn.dataset.url = '';
      }
    }

    function buildFullHandoffPrompt(st) {
      const meta = (st && st.orgMeta) || {};
      const rosterName = String(meta.rosterName || meta.orgName || '').trim();
      const gcpProject = String(meta.gcpProject || '').trim();
      const runtimeRepoUrl = String(meta.superRuntimeRepoUrl || '').trim();
      const crewOrigin = window.location.origin || '';
      const dispatchHref = dispatchLinkEl && dispatchLinkEl.href && !dispatchLinkEl.classList.contains('hidden')
        ? dispatchLinkEl.href
        : '';
      const paused = Boolean(st && st.orchestrationPaused);

      const lines = [];
      lines.push('Super, take the lead on crew "' + SLUG + '"' + (rosterName ? ' (roster: ' + rosterName + ')' : '') + '.');
      lines.push('');
      lines.push('If this machine is not set up for cc-dispatch-super yet:');
      lines.push('1. Open an existing local clone of cc-dispatch-super, or clone ' + (runtimeRepoUrl || "your roster's cc-dispatch-super repo") + '.');
      lines.push('2. Read its AGENTS.md and .agents/skills/cc-super-drive/SKILL.md.');
      const preflightParts = ['./scripts/super-preflight.sh'];
      if (rosterName) preflightParts.push('--roster ' + rosterName);
      if (gcpProject) preflightParts.push('--gcp-project ' + gcpProject);
      preflightParts.push('--slug ' + SLUG);
      lines.push('3. Run: ' + preflightParts.join(' ') + ' — walk me through any missing prerequisite (node >= 22, gcloud auth login, or GitHub access to super-docs).');
      const coordParts = [];
      if (crewOrigin) coordParts.push('crew: ' + crewOrigin);
      if (dispatchHref) coordParts.push('dispatch: ' + dispatchHref);
      lines.push('4. Once ready, run: ./scripts/super-docs.sh hydrate ' + SLUG + ' — check Dispatch orders and live crew state' + (coordParts.length ? ' (' + coordParts.join(', ') + ')' : '') + ', and report readiness before sending anything to Claude.');
      if (paused) {
        lines.push('');
        lines.push('Note: Super is currently paused on ' + SLUG + ' — inspect recent terminal activity first and wait for explicit hand-back before sending anything to Claude.');
      }
      return lines.join('\\n');
    }

    function renderDynamicHelp(st) {
      const term = (st && st.terminal) || {};
      const billing = (st && st.billing) || { mode: 'interactive' };
      const cs = (st && st.claudeSettings) || { model: '', effort: 'default', promptSuggestionEnabled: false };
      const tel = (st && st.telemetry && st.telemetry.claude) || {};
      const gh = (st && st.github) || {};
      const pv = (st && st.preview) || { livePort: null, files: [] };
      const sid = String((st && st.lastSessionId) || '').trim();

      const chips = [];
      const bText = billing.mode === 'openrouter'
        ? 'Billing: OpenRouter'
        : (billing.mode === 'anthropic-api' ? 'Billing: Anthropic API' : 'Billing: claude sub');
      chips.push(bText);
      const mText = shortModel(tel.model || cs.model || billing.defaultModel) || 'default';
      chips.push('Model: ' + mText + ' · Effort: ' + (cs.effort || tel.effort || 'default'));
      const acText = cs.autoCompactWindow
        ? ('Auto-compact: ' + Math.round(cs.autoCompactWindow / 1000) + 'k')
        : (cs.autoCompactPct ? ('Auto-compact: ' + cs.autoCompactPct + '%') : 'Auto-compact: default');
      chips.push(acText);
      chips.push('Suggestions: ' + (cs.promptSuggestionEnabled ? 'On' : 'Off'));
      chips.push(term.workerFlavor === 'bare' ? 'Crew Type: 🔧 Utility (Bare)' : ('Crew Type: 🚧 Roadwork · Nexus: ' + (term.nexusInitialized ? 'Initialized' : 'Fresh (.gitkeep)')));
      if (pv.livePort || (Array.isArray(pv.files) && pv.files.length > 0)) {
        const pvParts = [];
        if (pv.livePort) pvParts.push('Live :' + pv.livePort);
        if (Array.isArray(pv.files) && pv.files.length > 0) pvParts.push(pv.files.length + ' file' + (pv.files.length === 1 ? '' : 's'));
        chips.push('Preview: ' + pvParts.join(' · '));
      }
      if (typeof gh.connected === 'boolean') {
        chips.push('GitHub: ' + (gh.connected ? ('✓ ' + (gh.account || 'connected')) : '⚠ not connected'));
      }
      if (sid) {
        chips.push('Session: ' + sid.slice(0, 12));
      }

      helpSnapshotEl.innerHTML = '';
      chips.forEach((txt) => {
        const sp = document.createElement('span');
        sp.className = 'pill';
        sp.textContent = txt;
        helpSnapshotEl.appendChild(sp);
      });

      helpFullPromptEl.textContent = buildFullHandoffPrompt(st);
    }

    async function pollStatus(forceFresh = false) {
      try {
        const url = forceFresh ? '/terminal/status?refresh=1' : '/terminal/status';
        const res = await fetch(url, { headers: { 'X-Requested-With': 'fetch' } });
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.ok) applyStatus(data);
      } catch {}
    }

    async function triggerLaunch(mode) {
      launchPrimaryBtn.disabled = true;
      launchFreshBtn.disabled = true;
      try {
        const res = await fetch('/terminal/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ mode }),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Launch failed' }));
        if (res.ok && data.ok) {
          showNotice(data.message || 'Launched Claude Code.', 'ok', 5000);
        } else {
          showNotice(data.error || 'Could not launch Claude.', 'warn', 5000);
        }
      } catch (err) {
        showNotice('Launch error: ' + (err && err.message ? err.message : err), 'err', 5000);
      } finally {
        launchPrimaryBtn.disabled = false;
        launchFreshBtn.disabled = false;
        setTimeout(pollStatus, 800);
        focusTerminal();
      }
    }

    async function sendQuickPrompt(prompt) {
      if (!prompt) return;
      promptPrimaryBtn.disabled = true;
      promptsMenuBtn.disabled = true;
      try {
        const res = await fetch('/terminal/prompt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ prompt, preserveSuper: true }),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Prompt failed' }));
        if (res.ok && data.ok) {
          showNotice('Sent: ' + prompt.slice(0, 42), 'ok', 4000);
        } else {
          showNotice(data.error || 'Could not send prompt.', 'warn', 5000);
        }
      } catch (err) {
        showNotice('Prompt error: ' + (err && err.message ? err.message : err), 'err', 5000);
      } finally {
        promptPrimaryBtn.disabled = false;
        promptsMenuBtn.disabled = false;
        setTimeout(pollStatus, 700);
        focusTerminal();
      }
    }

    async function saveClaudeSettings(payload) {
      const res = await fetch('/terminal/claude-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Failed to update settings' }));
      if (res.ok && data.ok) {
        showNotice(data.message || 'Settings updated.', 'ok', 5000);
      } else {
        showNotice(data.error || 'Could not update settings.', 'warn', 5000);
      }
      pollStatus();
      return res.ok && data.ok;
    }

    launchPrimaryBtn.addEventListener('click', () => {
      triggerLaunch(launchPrimaryBtn.dataset.launchMode || 'auto');
    });
    launchFreshBtn.addEventListener('click', () => {
      triggerLaunch('fresh');
    });
    promptPrimaryBtn.addEventListener('click', () => {
      sendQuickPrompt(promptPrimaryBtn.dataset.prompt || '');
    });

    promptsMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (promptsPopover.classList.contains('open')) {
        closeAllPopovers(true);
        return;
      }
      closeAllPopovers(false);
      renderQuickPromptsList(latestStatus);
      positionPopover(promptsPopover, promptsMenuBtn, true);
    });
    promptsCloseBtn.addEventListener('click', () => closeAllPopovers(true));

    modelEffortBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (mePopover.classList.contains('open')) {
        closeAllPopovers(true);
        return;
      }
      closeAllPopovers(false);
      syncModelEffortPopover(latestStatus);
      positionPopover(mePopover, modelEffortBtn, false);
    });
    meCloseBtn.addEventListener('click', () => closeAllPopovers(true));
    meCancelBtn.addEventListener('click', () => closeAllPopovers(true));

    ctxPillEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (ctxPopover.classList.contains('open')) {
        closeAllPopovers(true);
        return;
      }
      closeAllPopovers(false);
      positionPopover(ctxPopover, ctxPillEl, false);
    });
    ctxCloseBtn.addEventListener('click', () => closeAllPopovers(true));
    ctxCompactBtn.addEventListener('click', () => {
      closeAllPopovers(false);
      sendQuickPrompt('/compact');
    });
    ctxAutoCompact400kBtn.addEventListener('click', () => {
      closeAllPopovers(false);
      sendQuickPrompt('/autocompact 400k');
    });
    ctxCopySnippetBtn.addEventListener('click', async () => {
      const snippet = '/autocompact 400k';
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(snippet);
          const orig = ctxCopySnippetBtn.textContent;
          ctxCopySnippetBtn.textContent = '✓ Copied';
          setTimeout(() => { ctxCopySnippetBtn.textContent = orig; }, 1400);
          showNotice('Copied "/autocompact 400k"', 'ok', 3000);
        }
      } catch {}
    });
    meModelSelect.addEventListener('change', () => {
      if (meModelSelect.value === '__custom__') {
        meModelCustom.classList.remove('hidden');
        meModelCustom.focus();
      } else {
        meModelCustom.classList.add('hidden');
      }
    });
    meEffortRow.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('.effort-opt') : null;
      if (!btn) return;
      setEffortButtons(btn.dataset.effort || 'default');
    });
    meApplyBtn.addEventListener('click', async () => {
      meApplyBtn.disabled = true;
      try {
        const model = meModelSelect.value === '__custom__'
          ? meModelCustom.value.trim()
          : meModelSelect.value;
        await saveClaudeSettings({ model, effort: selectedEffort, applyLive: true });
        closeAllPopovers(true);
      } finally {
        meApplyBtn.disabled = false;
      }
    });

    suggBtn.addEventListener('click', async () => {
      suggBtn.disabled = true;
      try {
        const nextEnabled = suggBtn.dataset.enabled !== '1';
        await saveClaudeSettings({ promptSuggestionEnabled: nextEnabled, applyLive: false });
      } finally {
        suggBtn.disabled = false;
        focusTerminal();
      }
    });

    exitClaudeBtn.addEventListener('click', async () => {
      const activity = latestStatus && (latestStatus.claudeActivity || latestStatus.state);
      if (activity === 'working' && !confirm('Claude Code is currently working. Send /exit anyway?')) {
        return;
      }
      exitClaudeBtn.disabled = true;
      try {
        const res = await fetch('/terminal/prompt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ prompt: '/exit', force: true, preserveSuper: true }),
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (res.ok && data.ok) {
          showNotice('Sent /exit — click ▶ Resume Claude once idle to apply updates', 'blue', 4500);
        } else {
          showNotice(data.error || 'Failed to send /exit', 'warn', 4000);
        }
      } finally {
        exitClaudeBtn.disabled = false;
        setTimeout(pollStatus, 900);
        focusTerminal();
      }
    });

    helpCopyFullBtn.addEventListener('click', async () => {
      const fullPrompt = buildFullHandoffPrompt(latestStatus);
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(fullPrompt);
          const orig = helpCopyFullBtn.textContent;
          helpCopyFullBtn.textContent = '✓ Copied';
          setTimeout(() => { helpCopyFullBtn.textContent = orig; }, 1600);
          showNotice('Copied fallback Super prompt', 'ok', 3500);
        } else {
          showNotice('Select & copy prompt from Help box', 'blue', 3500);
        }
      } catch {
        showNotice('Select & copy prompt from Help box', 'blue', 3500);
      }
    });

    async function setSuperPaused(nextPaused) {
      toggleSuperBtn.disabled = true;
      statePillEl.disabled = true;
      try {
        const res = await fetch(nextPaused ? '/orchestration/pause' : '/orchestration/resume', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ source: 'terminal-bar' }),
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (res.ok && data.ok) {
          showNotice(data.paused ? '✋ Operator control active (Super locked)' : '▶ Handed control back to Super', data.paused ? 'purple' : 'ok', 3500);
        }
      } finally {
        toggleSuperBtn.disabled = false;
        statePillEl.disabled = false;
        pollStatus();
        focusTerminal();
      }
    }

    toggleSuperBtn.addEventListener('click', () => {
      const currentlyPaused = toggleSuperBtn.dataset.paused === '1';
      setSuperPaused(!currentlyPaused);
    });
    statePillEl.addEventListener('click', () => {
      if (statePillEl.dataset.paused === '1') {
        setSuperPaused(false);
      }
    });

    async function sendFeedback(payload) {
      const res = await fetch('/orchestration/feedback-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify({ ...payload, repliedBy: 'terminal-bar' }),
      });
      if (res.ok) {
        feedbackInputEl.value = '';
        showNotice('Reply sent to Super', 'ok', 3500);
        pollStatus();
        focusTerminal();
      }
    }

    feedbackFormEl.addEventListener('submit', (e) => {
      e.preventDefault();
      const reply = feedbackInputEl.value.trim();
      if (!reply) return;
      sendFeedback({ reply });
    });
    feedbackApproveBtn.addEventListener('click', () => {
      sendFeedback({ approve: true });
    });

    collapseBtn.addEventListener('click', () => {
      closeAllPopovers(false);
      barEl.classList.add('collapsed');
      expandPill.classList.add('visible');
      focusTerminal();
    });
    expandPill.addEventListener('click', () => {
      barEl.classList.remove('collapsed');
      expandPill.classList.remove('visible');
      focusTerminal();
    });

    previewBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (previewPopover.classList.contains('open')) {
        closeAllPopovers(true);
        return;
      }
      closeAllPopovers(false);
      renderPreviewPopover(latestStatus);
      positionPopover(previewPopover, previewBtn, true);
      pollStatus(true);
    });
    previewCloseBtn.addEventListener('click', () => closeAllPopovers(true));
    previewRefreshBtn.addEventListener('click', async () => {
      previewRefreshBtn.disabled = true;
      try {
        await pollStatus(true);
      } finally {
        previewRefreshBtn.disabled = false;
      }
    });
    previewCopyBtn.addEventListener('click', async () => {
      const targetUrl = previewCopyBtn.dataset.url || (previewOrigin ? (previewOrigin + '/__files/') : '');
      if (!targetUrl) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(targetUrl);
          const orig = previewCopyBtn.textContent;
          previewCopyBtn.textContent = '✓ Copied';
          setTimeout(() => { previewCopyBtn.textContent = orig; }, 1400);
          showNotice('Copied ' + targetUrl, 'ok', 3200);
        }
      } catch {}
    });

    helpBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (helpBackdrop.classList.contains('open')) {
        closeAllPopovers(true);
      } else {
        closeAllPopovers(false);
        renderDynamicHelp(latestStatus);
        helpBackdrop.classList.add('open');
      }
    });
    helpCloseBtn.addEventListener('click', () => closeAllPopovers(true));
    helpBackdrop.addEventListener('click', (e) => {
      if (e.target === helpBackdrop) closeAllPopovers(true);
    });
    document.addEventListener('click', (e) => {
      if (mePopover.classList.contains('open') && !mePopover.contains(e.target) && !modelEffortBtn.contains(e.target)) {
        mePopover.classList.remove('open');
      }
      if (ctxPopover.classList.contains('open') && !ctxPopover.contains(e.target) && !ctxPillEl.contains(e.target)) {
        ctxPopover.classList.remove('open');
      }
      if (promptsPopover.classList.contains('open') && !promptsPopover.contains(e.target) && !promptsMenuBtn.contains(e.target)) {
        promptsPopover.classList.remove('open');
      }
      if (previewPopover.classList.contains('open') && !previewPopover.contains(e.target) && !previewBtn.contains(e.target)) {
        previewPopover.classList.remove('open');
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && (helpBackdrop.classList.contains('open') || mePopover.classList.contains('open') || ctxPopover.classList.contains('open') || promptsPopover.classList.contains('open') || previewPopover.classList.contains('open'))) {
        closeAllPopovers(true);
      }
    });

    setInterval(() => {
      if (latestStatus && latestStatus.terminal && latestStatus.terminal.paneStatus === 'claude_running' && latestStatus.claudeActivity === 'working' && !latestStatus.orchestrationPaused && !(latestStatus.operatorFeedback && latestStatus.operatorFeedback.waiting)) {
        const claudeTel = (latestStatus.telemetry && latestStatus.telemetry.claude) || {};
        const elapsed = fmtElapsed(claudeTel.lastTurnStartedAt || latestStatus.updatedAt);
        statePillEl.textContent = 'Working' + (elapsed ? ' ' + elapsed : '');
      }
    }, 1000);

    pollStatus();
    setInterval(pollStatus, 5000);
  </script>
</body>
</html>`;
}

function inspectTmuxJsonRpc(bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    if (!parsed || typeof parsed !== 'object') return { allowedReadOnly: false, id: null, promptText: '' };
    const id = parsed.id ?? null;
    if (TMUX_READ_ONLY_METHODS.has(parsed.method)) {
      return { allowedReadOnly: true, id, promptText: '' };
    }
    if (parsed.method === 'tools/call') {
      const toolName = parsed.params?.name;
      if (TMUX_READ_ONLY_TOOLS.has(toolName)) {
        return { allowedReadOnly: true, id, promptText: '' };
      }
      if (toolName === 'execute-command' || toolName === 'send-keys') {
        const args = parsed.params?.arguments || {};
        const raw = args.command ?? args.keys ?? args.text ?? '';
        const promptText = typeof raw === 'string' ? raw.trim() : '';
        if (args.noEnter === true && /^(?:Enter|Up|Down|Left|Right|Escape|Tab|Space|BSpace|Delete|Home|End|PageUp|PageDown|C-[a-z])$/i.test(promptText)) {
          return { allowedReadOnly: false, id, promptText: '' };
        }
        return { allowedReadOnly: false, id, promptText };
      }
    }
    return { allowedReadOnly: false, id, promptText: '' };
  } catch {
    return { allowedReadOnly: false, id: null, promptText: '' };
  }
}

function proxyRequest(req, res, target, bufferedBody = null) {
  const headers = { ...req.headers };
  if (bufferedBody !== null) {
    headers['content-length'] = String(Buffer.byteLength(bufferedBody));
    delete headers['transfer-encoding'];
  }

  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: target.port,
      path: target.path,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    }
  );

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    } else {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      proxyReq.destroy();
    }
  });

  if (bufferedBody !== null) {
    proxyReq.end(bufferedBody);
  } else {
    req.pipe(proxyReq, { end: true });
  }
}

export function isValidToken(req) {
  if (!EXPECTED_TOKEN) return false;
  const auth = req.headers['authorization'] || '';
  const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
  const queryToken = urlObj.searchParams.get('token');
  const candidate = queryToken ? `Bearer ${queryToken}` : auth;
  const expected = `Bearer ${EXPECTED_TOKEN}`;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function isAuthorized(req) {
  if (isValidToken(req)) return true;
  const url = req.url || '';
  const pathname = new URL(url || '/', 'http://127.0.0.1').pathname;
  const cfBrowserPaths = new Set([
    '/github-auth',
    '/github-auth/status',
    '/tooling-secrets',
    '/secrets/keys',
    '/repos/status',
    '/control',
    '/control/super-status',
    '/control/supers',
    '/orchestration/status',
    '/orchestration/pause',
    '/orchestration/resume',
    '/orchestration/feedback-reply',
    '/orchestration/policy',
  ]);
  if ((url.startsWith('/terminal') || cfBrowserPaths.has(pathname)) && req.headers['cf-access-jwt-assertion']) {
    return true;
  }
  return false;
}

export function resolveTarget(url = '') {
  if (url === '/tmux' || url.startsWith('/tmux/') || url.startsWith('/tmux?')) {
    return { port: Number(process.env.TMUX_MCP_PORT || 8001), path: url };
  }
  if (url === '/files' || url.startsWith('/files/') || url.startsWith('/files?')) {
    return { port: Number(process.env.FILES_MCP_PORT || 8002), path: url };
  }
  if (url === '/terminal' || url.startsWith('/terminal/') || url.startsWith('/terminal?')) {
    return { port: Number(process.env.TTYD_PORT || 7681), path: url };
  }
  return null;
}

export const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, status: 'ok' }));
  }

  if (!isAuthorized(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Unauthorized' }));
  }

  const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && urlObj.pathname === '/claude-state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(readClaudeState()));
  }
  if (req.method === 'GET' && urlObj.pathname === '/claude-state/wait') {
    return handleClaudeStateWait(req, res, urlObj);
  }
  if (req.method === 'GET' && urlObj.pathname === '/control') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(renderControlPage());
  }
  if (req.method === 'GET' && urlObj.pathname === '/control/super-status') {
    return handleControlSuperStatus(req, res);
  }
  if (req.method === 'POST' && urlObj.pathname === '/control/supers') {
    return handleControlCreateSuper(req, res);
  }
  if (req.method === 'GET' && urlObj.pathname === '/orchestration/status') {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const pane = inspectTerminalPane();
    const claudeState = readClaudeState();
    const updates = getUpdatesSummary({ forceRefresh: urlObj.searchParams.get('refresh') === '1' });
    getPreviewSummary().then((preview) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        worker: slug,
        workerFlavor: pane.workerFlavor,
        terminal: {
          paneStatus: pane.paneStatus,
          foregroundCommand: pane.foregroundCommand,
          workerFlavor: pane.workerFlavor,
          nexusInitialized: pane.nexusInitialized,
          needsResumeChecks: computeNeedsResumeChecks(pane, claudeState),
        },
        preview,
        updates,
        claudeSettings: readClaudeSettings(),
        ...claudeState,
      }));
    }).catch(() => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        worker: slug,
        workerFlavor: pane.workerFlavor,
        terminal: {
          paneStatus: pane.paneStatus,
          foregroundCommand: pane.foregroundCommand,
          workerFlavor: pane.workerFlavor,
          nexusInitialized: pane.nexusInitialized,
          needsResumeChecks: computeNeedsResumeChecks(pane, claudeState),
        },
        preview: { dir: '', livePort: null, files: [] },
        updates,
        claudeSettings: readClaudeSettings(),
        ...claudeState,
      }));
    });
    return;
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/pause') {
    return handleOrchestrationToggle(req, res, true);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/resume') {
    return handleOrchestrationToggle(req, res, false);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/expect-prompt') {
    return handleExpectPrompt(req, res);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/request-feedback') {
    return handleRequestFeedback(req, res);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/feedback-reply') {
    return handleFeedbackReply(req, res);
  }
  if (req.method === 'POST' && urlObj.pathname === '/orchestration/policy') {
    return handlePolicyUpdate(req, res);
  }
  if (req.method === 'GET' && urlObj.pathname === '/github-auth/status') {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const status = getGitHubStatusSummary();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, worker: slug, ...status }));
  }
  if (req.method === 'GET' && urlObj.pathname === '/tooling-secrets') {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const prefillKey = urlObj.searchParams.get('key') || '';
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(renderToolingSecretsPage(slug, prefillKey));
  }
  if (req.method === 'POST' && urlObj.pathname === '/tooling-secrets') {
    if ((req.headers['x-requested-with'] || '').toLowerCase() !== 'fetch') {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'Missing X-Requested-With: fetch header' }));
    }
    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes <= 128 * 1024) chunks.push(chunk);
      else tooLarge = true;
    });
    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
      }
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
      }
      const action = body.action === 'unset' ? 'unset' : 'set';
      const key = typeof body.key === 'string' ? body.key.trim().toUpperCase() : '';
      try {
        let result;
        if (action === 'unset') {
          result = syncCrewSecrets({ mode: 'merge', unset: [key] });
        } else {
          const val = typeof body.value === 'string' ? body.value : '';
          if (!val) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify({ ok: false, error: 'Secret value is required' }));
          }
          result = syncCrewSecrets({ mode: 'merge', secrets: { [key]: val } });
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({
          ok: true,
          worker: process.env.PROJECT_SLUG || 'claude-worker',
          action,
          key,
          count: result.count,
          keys: result.keys,
          removed: result.removed,
          updatedAt: result.updatedAt,
        }));
      } catch (err) {
        const status = Number(err?.status) || 400;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: err?.message || 'Failed to update tooling secret' }));
      }
    });
    return;
  }
  if (req.method === 'GET' && urlObj.pathname === '/secrets/keys') {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const status = readCrewSecretsStatus();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, worker: slug, ...status }));
  }
  if (req.method === 'POST' && urlObj.pathname === '/secrets/sync') {
    if (!isValidToken(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'Bearer token required for /secrets/sync' }));
    }
    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes <= 512 * 1024) chunks.push(chunk);
      else tooLarge = true;
    });
    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
      }
      let body = {};
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        body = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'Invalid JSON payload' }));
      }
      try {
        const result = syncCrewSecrets(body);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ worker: process.env.PROJECT_SLUG || 'claude-worker', ...result }));
      } catch (err) {
        const status = Number(err?.status) || 400;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: err?.message || 'Failed to sync tooling secrets' }));
      }
    });
    return;
  }
  if (req.method === 'GET' && urlObj.pathname === '/repos/status') {
    const status = readCrewReposStatus();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ worker: process.env.PROJECT_SLUG || 'claude-worker', ...status }));
  }
  if (req.method === 'POST' && urlObj.pathname === '/billing/sync') {
    if (!isValidToken(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'Unauthorized: /billing/sync requires Bearer MCP_BEARER_TOKEN' }));
    }
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 64 * 1024) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      let body = {};
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        body = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'Invalid JSON payload' }));
      }
      try {
        const wsDir = process.env.WORKSPACE_DIR || '/workspace';
        const xdgDir = process.env.XDG_CONFIG_HOME || path.join(wsDir, '.config');
        const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(xdgDir, 'claude');
        const brokerEnvPath = path.join(xdgDir, 'billing-broker.env');
        const credsPath = path.join(claudeDir, '.credentials.json');
        const credsPausedPath = path.join(claudeDir, '.credentials.json.paused');
        fs.mkdirSync(xdgDir, { recursive: true });
        fs.mkdirSync(claudeDir, { recursive: true });

        const mode = String(body.mode || 'claude-sub').trim().toLowerCase() === 'broker' ? 'broker' : 'claude-sub';
        if (mode === 'broker') {
          const brokerUrl = String(body.brokerBaseUrl || '').trim().replace(/\/+$/, '');
          if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/api\/llm\/[a-z0-9-]+$/i.test(brokerUrl)) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            return res.end(JSON.stringify({ ok: false, error: 'Valid brokerBaseUrl (https://.../api/llm/<slug>) is required for broker mode.' }));
          }
          const shQ = (v) => `'${String(v || '').replace(/'/g, "'\\''")}'`;
          const envLines = [
            '# Managed by CC Dispatch Works (/billing/sync) — zero raw upstream API keys stored here.',
            "export CC_BILLING_MODE='broker'",
            `export ANTHROPIC_BASE_URL=${shQ(brokerUrl)}`,
            `export ANTHROPIC_AUTH_TOKEN=${shQ(EXPECTED_TOKEN)}`,
            "export ANTHROPIC_API_KEY=''",
            '',
          ].join('\n');
          fs.writeFileSync(brokerEnvPath, envLines, { mode: 0o600 });
          try { fs.chmodSync(brokerEnvPath, 0o600); } catch {}
          if (fs.existsSync(credsPath)) {
            try { fs.renameSync(credsPath, credsPausedPath); } catch {}
          }
        } else {
          if (fs.existsSync(brokerEnvPath)) {
            try { fs.unlinkSync(brokerEnvPath); } catch {}
          }
          if (!fs.existsSync(credsPath) && fs.existsSync(credsPausedPath)) {
            try { fs.renameSync(credsPausedPath, credsPath); } catch {}
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({
          ok: true,
          mode,
          worker: process.env.PROJECT_SLUG || 'claude-worker',
          note: 'Applied — run /exit and Resume Session (cc-launch) for the active Claude session to switch billing mode.',
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: err?.message || 'Failed to sync billing config' }));
      }
    });
    return;
  }
  if (req.method === 'POST' && urlObj.pathname === '/repos/sync') {
    if (!isValidToken(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'Unauthorized: /repos/sync requires Bearer MCP_BEARER_TOKEN' }));
    }
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 512 * 1024) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      let body = {};
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        body = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: 'Invalid JSON payload' }));
      }
      try {
        const result = syncCrewRepos(body);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ worker: process.env.PROJECT_SLUG || 'claude-worker', ...result }));
      } catch (err) {
        const status = Number(err?.status) || 400;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: false, error: err?.message || 'Failed to sync crew repositories' }));
      }
    });
    return;
  }
  if (req.method === 'GET' && urlObj.pathname === '/github-auth') {
    const prefillRepo = urlObj.searchParams.get('repo') || '';
    const rawMode = urlObj.searchParams.get('mode') || '';
    const rawPurpose = urlObj.searchParams.get('purpose') || '';
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(renderGitHubAuthPage(prefillRepo, rawMode, rawPurpose));
  }
  if (req.method === 'POST' && urlObj.pathname === '/github-auth') {
    return handleGitHubAuthPost(req, res);
  }
  if (req.method === 'GET' && urlObj.pathname === '/terminal/status') {
    const slug = process.env.PROJECT_SLUG || 'claude-worker';
    const pane = inspectTerminalPane();
    const claudeState = readClaudeState();
    const forceFresh = urlObj.searchParams.get('refresh') === '1';
    let reposSummary = { ok: true, count: 0, repos: [] };
    try { reposSummary = readCrewReposStatus(); } catch {}
    getPreviewSummary({ forceFresh }).then((preview) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        worker: slug,
        terminal: { ...pane, needsResumeChecks: computeNeedsResumeChecks(pane, claudeState) },
        github: getGitHubStatusSummary(),
        repos: reposSummary,
        claudeSettings: readClaudeSettings(),
        orgMeta: readOrgMeta(),
        preview,
        ...claudeState,
      }));
    }).catch(() => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        worker: slug,
        terminal: { ...pane, needsResumeChecks: computeNeedsResumeChecks(pane, claudeState) },
        github: getGitHubStatusSummary(),
        repos: reposSummary,
        claudeSettings: readClaudeSettings(),
        orgMeta: readOrgMeta(),
        preview: { dir: '', livePort: null, files: [] },
        ...claudeState,
      }));
    });
    return;
  }
  if (req.method === 'POST' && urlObj.pathname === '/terminal/launch') {
    recordTerminalActivity();
    return handleTerminalLaunch(req, res);
  }
  if (req.method === 'POST' && urlObj.pathname === '/terminal/prompt') {
    recordTerminalActivity();
    return handleTerminalPrompt(req, res);
  }
  if (req.method === 'POST' && urlObj.pathname === '/terminal/claude-settings') {
    return handleTerminalClaudeSettings(req, res);
  }
  if (req.method === 'GET' && (urlObj.pathname === '/terminal' || urlObj.pathname === '/terminal/')) {
    recordTerminalActivity();
    const isRaw = urlObj.searchParams.get('raw') === '1';
    const isEmbed = urlObj.searchParams.get('embed') === '1';
    const ttydPort = Number(process.env.TTYD_PORT || 7681);
    if (isRaw) {
      if (urlObj.pathname === '/terminal') {
        res.writeHead(302, { Location: '/terminal/?raw=1', 'Cache-Control': 'no-store' });
        return res.end();
      }
      return proxyRequest(req, res, { port: ttydPort, path: '/terminal/' });
    }
    if (isEmbed) {
      return proxyRequest(req, res, { port: ttydPort, path: '/terminal/' });
    }
    const resumeSessionId = urlObj.searchParams.get('resume') || '';
    const autoLaunch = maybeLaunchClaudeInTerminal({
      mode: 'auto',
      trigger: resumeSessionId ? 'explicit-resume' : 'auto-open',
      resumeSessionId,
    });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'SAMEORIGIN',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(renderTerminalWrapperPage(autoLaunch));
  }

  const target = resolveTarget(req.url);
  if (!target) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Use /tmux, /files, /terminal, /claude-state, /control, or /github-auth' }));
  }

  // Tmux MCP POST interceptor:
  //  - When paused: hard-blocks mutating writes with 423 Locked while allowing read-only calls.
  //  - When active: auto-registers a single-use AG prompt ticket for execute-command / send-keys
  //    so native MCP and mcp-call.sh prompts are recognized as AG (and never trip Auto-Barge).
  const tmuxPort = Number(process.env.TMUX_MCP_PORT || 8001);
  if (target.port === tmuxPort && req.method === 'POST') {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 1048576) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload too large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const bodyBuf = Buffer.concat(chunks);
      const info = inspectTmuxJsonRpc(bodyBuf.toString('utf8'));
      const lock = readOrchestrationLock();
      if (lock.paused) {
        if (!info.allowedReadOnly) {
          const slug = process.env.PROJECT_SLUG || 'claude-worker';
          res.writeHead(423, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: info.id,
            error: {
              code: -32001,
              message: `ORCHESTRATION_PAUSED: Super write access is locked on crew '${slug}' (Operator control active${lock.pausedReason ? `: ${lock.pausedReason}` : ''}${lock.pausedAt ? ` since ${lock.pausedAt}` : ''}; the Crew itself is still running). Read-only inspection is allowed; to hand control back, click the purple 'Super: Paused' pill on Dispatch, click 'Resume Super' on the Crew's /control web page, or send /cc-super-resume inside the Crew's Claude Code chat.`,
            },
          }));
        }
        return proxyRequest(req, res, target, bodyBuf);
      }

const SUB_TICKET_INLINE_MAX_WAIT_MS = 60000;

async function acquireSubSendTicketIfNeeded(req) {
  if (process.env.SUB_TICKET_DISABLED === '1') return { action: 'proceed' };
  const bil = detectWorkerBilling();

  const ticketUrl = String(process.env.SUB_TICKET_URL || '').trim()
    || (process.env.CF_DOMAIN && process.env.PROJECT_SLUG
      ? `https://cc-dispatch-works.${String(process.env.CF_DOMAIN).trim().replace(/^\*\./, '')}/api/sub-ticket/${encodeURIComponent(process.env.PROJECT_SLUG)}/reserve`
      : '');
  if (!ticketUrl || !EXPECTED_TOKEN) return { action: 'proceed' };

  // If caller already reserved a ticket and waited until sendAtMs, honor it without double-reserving
  const existingSendAtMs = Number(req.headers['x-sub-ticket-send-at'] || 0);
  const existingSeq = Number(req.headers['x-sub-ticket-seq'] || 0);
  if (existingSeq > 0 && existingSendAtMs > 0) {
    const remainingMs = existingSendAtMs - Date.now();
    if (remainingMs <= 500) return { action: 'proceed', seq: existingSeq };
    if (remainingMs <= SUB_TICKET_INLINE_MAX_WAIT_MS) {
      await new Promise((r) => setTimeout(r, remainingMs));
      return { action: 'proceed', seq: existingSeq };
    }
    return {
      action: 'retry_later',
      seq: existingSeq,
      sendAtMs: existingSendAtMs,
      sendAt: new Date(existingSendAtMs).toISOString(),
      waitMs: remainingMs,
      retryAfterSec: Math.ceil(remainingMs / 1000),
    };
  }

  let accountKey = 'sub:default';
  if (bil.isApiBilled) {
    // API / Broker crews use minimal fixed-interval pacing (no jitter) keyed by provider bucket
    const apiBucket = String(
      bil.mode === 'broker'
        ? 'broker'
        : (bil.providerHost || bil.mode || 'default')
    ).trim().toLowerCase();
    accountKey = apiBucket.startsWith('api:') ? apiBucket : `api:${apiBucket}`;
  } else {
    const acctId = String(bil.account?.id || bil.account?.email || 'default').trim().toLowerCase();
    accountKey = acctId.startsWith('sub:') ? acctId : `sub:${acctId}`;
  }
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const resp = await fetch(ticketUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${EXPECTED_TOKEN}`,
      },
      body: JSON.stringify({ accountKey }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!resp.ok) return { action: 'proceed' }; // fail-open on transient Dispatch outage
    const data = await resp.json().catch(() => null);
    if (!data || !data.ok) return { action: 'proceed' };

    const waitMs = Math.max(0, Number(data.waitMs || 0));
    if (waitMs === 0) return { action: 'proceed', seq: data.seq };
    if (waitMs <= SUB_TICKET_INLINE_MAX_WAIT_MS) {
      await new Promise((r) => setTimeout(r, waitMs));
      return { action: 'proceed', seq: data.seq };
    }
    return {
      action: 'retry_later',
      seq: data.seq,
      sendAtMs: Number(data.sendAtMs || (Date.now() + waitMs)),
      sendAt: data.sendAt || new Date(Date.now() + waitMs).toISOString(),
      waitMs,
      retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)),
    };
  } catch {
    return { action: 'proceed' }; // fail-open if Dispatch ticket server is unreachable
  }
}

      if (info.promptText) {
        acquireSubSendTicketIfNeeded(req).then((ticket) => {
          if (ticket.action === 'retry_later') {
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'Retry-After': String(ticket.retryAfterSec),
            });
            return res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: info.id,
              error: {
                code: -32029,
                message: `SUB_TICKET_WAIT: Subscription send-pacing ticket #${ticket.seq} reserved for ${ticket.sendAt} (wait ${ticket.retryAfterSec}s).`,
                data: {
                  seq: ticket.seq,
                  sendAtMs: ticket.sendAtMs,
                  sendAt: ticket.sendAt,
                  waitMs: ticket.waitMs,
                  retryAfterSec: ticket.retryAfterSec,
                },
              },
            }));
          }
          registerAgPromptTicket(info.promptText);
          return proxyRequest(req, res, target, bodyBuf);
        });
        return;
      }
      return proxyRequest(req, res, target, bodyBuf);
    });
    return;
  }

  return proxyRequest(req, res, target);
});

server.on('upgrade', (req, socket, head) => {
  if (!isAuthorized(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const target = resolveTarget(req.url);
  if (!target) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const ttydPort = Number(process.env.TTYD_PORT || 7681);
  if (target.port === ttydPort) {
    recordTerminalActivity();
    socket.on('data', () => {
      recordTerminalActivity(Date.now(), { throttleMs: 15_000 });
    });
  }

  const proxySocket = net.connect(target.port, '127.0.0.1', () => {
    let rawReq = `${req.method} ${target.path} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      rawReq += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    rawReq += '\r\n';
    proxySocket.write(rawReq);
    if (head && head.length) proxySocket.write(head);
    socket.pipe(proxySocket).pipe(socket);
  });

  proxySocket.on('error', () => socket.destroy());
  socket.on('error', () => proxySocket.destroy());
});

export const previewServer = createPreviewServer({
  isAuthorized: (req) => isValidToken(req) || Boolean(req.headers['cf-access-jwt-assertion']),
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, HOST, () => {
    console.log(`MCP Auth Gateway listening on ${HOST}:${PORT}`);
  });
  previewServer.listen(PREVIEW_PORT, HOST, () => {
    console.log(`Operator Preview Server listening on ${HOST}:${PREVIEW_PORT}`);
  });
  const idleCheckMs = Math.max(10_000, Number.parseInt(process.env.CLAUDE_IDLE_LOGOUT_CHECK_MS || '600000', 10) || 600_000);
  setInterval(() => {
    try {
      checkAndPerformIdleClaudeLogout();
    } catch (err) {
      console.error('[gateway] idle logout check error:', err?.message || err);
    }
  }, idleCheckMs).unref?.();
}
