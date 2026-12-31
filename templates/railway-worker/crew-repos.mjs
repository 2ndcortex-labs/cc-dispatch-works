/**
 * Per-Crew Target & Reference Repository Manager (URL-scoped Git FGT auth + auto-clone).
 *
 * Manages sibling repositories under `${WORKSPACE_DIR}/<mountDir>` (beside `/workspace/corhub/`):
 *  - Syncs decrypted Fine-Grained GitHub Tokens pushed from CC Dispatch Works into the
 *    existing 0600 per-crew tooling secret store (`crew-secrets.env`), NEVER into git repos
 *    or manifest files.
 *  - Installs a 0700 Node-based git credential helper (`git-repo-cred-helper.mjs`) and wires
 *    URL-scoped `credential.https://github.com/<owner>/<repo>.helper` entries (with
 *    `credential.https://github.com.useHttpPath = true`) so each repo uses its exact R/W or RO
 *    token without conflicting with `/github-auth` or other orgs.
 *  - Auto-clones missing repos into `/workspace/<mountDir>` and applies a local read-only
 *    pushurl guard on Reference (`role === 'reference'`) repos.
 *  - Revokes tokens & URL-scoped git credential entries cleanly when a crew seat is removed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  readCrewSecretsStatus,
  resolveCrewSecretsFile,
  syncCrewSecrets,
  validateSecretKey,
} from './crew-secrets.mjs';

const VALID_MOUNT_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const VALID_GH_FULL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const RESERVED_MOUNT_DIRS = new Set([
  'corhub',
  'preview',
  'node_modules',
  '.config',
  '.secrets',
  '.claude',
  '.git',
  '.onboarding',
]);
const RO_PUSHURL_SENTINEL = 'DISABLED_REFERENCE_REPO_READ_ONLY';

export function resolveConfigDir(options = {}) {
  if (options.configDir) return options.configDir;
  return process.env.XDG_CONFIG_HOME || path.join(resolveWorkspaceDir(options), '.config');
}

export function resolveWorkspaceDir(options = {}) {
  if (options.workspaceDir) return options.workspaceDir;
  return process.env.WORKSPACE_DIR || '/workspace';
}

export function resolveGitConfigFile(options = {}) {
  if (options.gitConfigFile) return options.gitConfigFile;
  return process.env.GIT_CONFIG_GLOBAL || path.join(resolveConfigDir(options), 'git', 'config');
}

export function resolveReposManifestFile(options = {}) {
  if (options.manifestFile) return options.manifestFile;
  return path.join(resolveConfigDir(options), 'crew-repos.json');
}

export function resolveCredHelperPath(options = {}) {
  if (options.credHelperPath) return options.credHelperPath;
  return path.join(resolveConfigDir(options), 'git-repo-cred-helper.mjs');
}

function normalizeFullName(raw = '') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  return VALID_GH_FULL_RE.test(cleaned) ? cleaned : '';
}

function normalizeCloneUrl(raw = '', fullName = '') {
  const s = String(raw || '').trim();
  if (/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\.git)?$/i.test(s)) {
    return s.endsWith('.git') ? s : `${s}.git`;
  }
  if (fullName) return `https://github.com/${fullName}.git`;
  return '';
}

function safeMountDir(rawMount, fallbackName = '') {
  const candidate = String(rawMount || fallbackName || '').trim().replace(/^\/+|\/+$/g, '');
  if (!candidate || !VALID_MOUNT_DIR_RE.test(candidate) || RESERVED_MOUNT_DIRS.has(candidate.toLowerCase())) {
    const err = new Error(`Invalid or reserved mount directory '${candidate || rawMount}'`);
    err.status = 400;
    throw err;
  }
  return candidate;
}

function writeAtomicFile(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, { mode });
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);
}

export function readReposManifest(options = {}) {
  const manifestPath = resolveReposManifestFile(options);
  if (!fs.existsSync(manifestPath)) {
    return { updatedAt: null, repos: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const repos = Array.isArray(parsed?.repos) ? parsed.repos : [];
    return {
      updatedAt: parsed?.updatedAt || null,
      repos,
    };
  } catch {
    return { updatedAt: null, repos: [] };
  }
}

export function ensureGitCredHelperScript(options = {}) {
  const helperPath = resolveCredHelperPath(options);
  const manifestPath = resolveReposManifestFile(options);
  const secretsFile = options.secretsFile || resolveCrewSecretsFile();

  // Standalone 0700 Node script implementing git's credential helper protocol (`get`).
  // Reads repo -> secretKey mapping from crew-repos.json and token from 0600 crew-secrets.env.
  const script = `#!/usr/bin/env node
import fs from 'node:fs';

const action = process.argv[2] || '';
if (action !== 'get') process.exit(0);

const MANIFEST_PATH = ${JSON.stringify(manifestPath)};
const SECRETS_FILE = ${JSON.stringify(secretsFile)};

function parseSecrets(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\\r?\\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(?:export\\s+)?([A-Z][A-Z0-9_]{1,63})=(.*)$/);
    if (!m) continue;
    let val = m[2];
    if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      val = val.slice(1, -1).replace(/'\\\\''/g, "'");
    }
    map.set(m[1], val);
  }
  return map;
}

let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch { process.exit(0); }
const attrs = {};
for (const line of input.split(/\\r?\\n/)) {
  const idx = line.indexOf('=');
  if (idx <= 0) continue;
  attrs[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
}
if ((attrs.host || '').toLowerCase() !== 'github.com') process.exit(0);
const reqPath = String(attrs.path || '').replace(/^\\/+|\\/+$/g, '').replace(/\\.git$/i, '').toLowerCase();
if (!reqPath) process.exit(0);

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
} catch {
  process.exit(0);
}
const repos = Array.isArray(manifest?.repos) ? manifest.repos : [];
let match = repos.find((r) => String(r?.fullName || '').toLowerCase() === reqPath);
if (!match && manifest?.guidebookAuth && String(manifest.guidebookAuth.fullName || '').toLowerCase() === reqPath) {
  match = manifest.guidebookAuth;
}
if (!match || !match.secretKey) process.exit(0);

let secretsText = '';
try {
  secretsText = fs.readFileSync(SECRETS_FILE, 'utf8');
} catch {
  process.exit(0);
}
const secretMap = parseSecrets(secretsText);
const token = secretMap.get(match.secretKey);
if (!token) process.exit(0);

process.stdout.write('username=x-access-token\\npassword=' + token + '\\n');
`;
  writeAtomicFile(helperPath, script, 0o700);
  return helperPath;
}

function runGit(args, { cwd = undefined, gitConfigFile = '', timeout = 45000 } = {}) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...(gitConfigFile ? { GIT_CONFIG_GLOBAL: gitConfigFile } : {}),
  };
  return spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
  });
}

function configureGitUrlHelper(gitConfigFile, fullName, helperPath, enabled) {
  fs.mkdirSync(path.dirname(gitConfigFile), { recursive: true });
  const urls = [
    `https://github.com/${fullName}`,
    `https://github.com/${fullName}.git`,
  ];
  runGit(['config', '--file', gitConfigFile, 'credential.https://github.com.useHttpPath', 'true'], { gitConfigFile, timeout: 5000 });
  for (const u of urls) {
    const key = `credential.${u}.helper`;
    runGit(['config', '--file', gitConfigFile, '--unset-all', key], { gitConfigFile, timeout: 5000 });
    if (enabled && helperPath) {
      // Clear inherited helpers for this specific repo URL first so RO repos never fall back to global gh auth
      runGit(['config', '--file', gitConfigFile, '--add', key, ''], { gitConfigFile, timeout: 5000 });
      runGit(['config', '--file', gitConfigFile, '--add', key, helperPath], { gitConfigFile, timeout: 5000 });
    }
  }
}

function applyRepoPushGuard(repoDir, role, gitConfigFile) {
  if (!fs.existsSync(path.join(repoDir, '.git'))) return;
  if (role === 'reference') {
    runGit(['-C', repoDir, 'config', 'remote.origin.pushurl', RO_PUSHURL_SENTINEL], { gitConfigFile, timeout: 5000 });
  } else {
    const current = runGit(['-C', repoDir, 'config', '--get', 'remote.origin.pushurl'], { gitConfigFile, timeout: 5000 });
    if (current.status === 0 && String(current.stdout || '').trim() === RO_PUSHURL_SENTINEL) {
      runGit(['-C', repoDir, 'config', '--unset', 'remote.origin.pushurl'], { gitConfigFile, timeout: 5000 });
    }
  }
}

function cloneRepoIfMissing(destDir, cloneUrl, defaultBranch, gitConfigFile, options = {}) {
  if (fs.existsSync(path.join(destDir, '.git'))) {
    return { status: 'present', error: '' };
  }
  if (fs.existsSync(destDir)) {
    const entries = fs.readdirSync(destDir);
    if (entries.length > 0) {
      return { status: 'dir_exists_not_git', error: `Directory ${destDir} exists and is not empty (skipped clone to avoid overwrite).` };
    }
  }
  if (options.skipClone) {
    return { status: 'configured', error: '' };
  }
  const cleanBranch = String(defaultBranch || '').trim().replace(/[^A-Za-z0-9._/-]/g, '');
  const cloneArgs = cleanBranch
    ? ['clone', '--branch', cleanBranch, cloneUrl, destDir]
    : ['clone', cloneUrl, destDir];
  let res = runGit(cloneArgs, { gitConfigFile, timeout: 90000 });
  if (res.status !== 0 && cleanBranch) {
    // Fallback to remote's default branch if named branch wasn't found
    if (fs.existsSync(destDir) && !fs.existsSync(path.join(destDir, '.git'))) {
      try { fs.rmSync(destDir, { recursive: true, force: true }); } catch {}
    }
    res = runGit(['clone', cloneUrl, destDir], { gitConfigFile, timeout: 90000 });
  }
  if (res.status === 0) {
    return { status: 'cloned', error: '' };
  }
  const stderr = String(res.stderr || res.stdout || 'git clone failed').trim().slice(0, 260);
  // Redact any accidental token-like strings
  const safeErr = stderr.replace(/(gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)/g, '[REDACTED]');
  return { status: 'clone_failed', error: safeErr };
}

export function resolveAutoModeSettingsFile(options = {}) {
  if (options.autoModeSettingsFile) return options.autoModeSettingsFile;
  if (options.claudeConfigDir) {
    return path.join(path.resolve(options.claudeConfigDir), 'settings.json');
  }
  if (options.configDir) {
    return path.join(path.resolve(options.configDir), 'claude', 'settings.json');
  }
  const claudeConfigDir = String(process.env.CLAUDE_CONFIG_DIR || '').trim() || path.join(os.homedir(), '.claude');
  return path.join(path.resolve(claudeConfigDir), 'settings.json');
}

export function resolveProjectLocalSettingsFile(options = {}) {
  if (options.projectLocalSettingsFile) return options.projectLocalSettingsFile;
  return path.join(path.resolve(resolveWorkspaceDir(options)), 'corhub', '.claude', 'settings.local.json');
}

/**
 * Sync Claude Code `autoMode.environment` ("Trusted repo:" and "Source control:") and
 * `env.ROADWORK_CONFIG` (e.g. `guidebook-templates`) into user-level `${CLAUDE_CONFIG_DIR}/settings.json`
 * (i.e. `~/.claude/settings.json`), keeping `<workspace>/corhub/.claude/settings.local.json`
 * untouched as a verbatim copy of `corhub/skeleton/settings/settings.local.json` (and stripping
 * any legacy ignored `autoMode` block from `settings.local.json` on older containers).
 * Preserves `$defaults` and every other key/entry in user-level `settings.json`.
 * Reference (RO) repos are intentionally excluded from `Source control:`.
 */
export function syncClaudeAutoModeEnvironment(reposList = [], options = {}) {
  const userSettingsPath = resolveAutoModeSettingsFile(options);
  const localSettingsPath = resolveProjectLocalSettingsFile(options);
  const nexusFullName = normalizeFullName(
    options.nexusRepoUrl !== undefined ? options.nexusRepoUrl : (process.env.NEXUS_GIT_REMOTE || '')
  );

  const seen = new Set();
  const targetFullNames = [];
  for (const r of (Array.isArray(reposList) ? reposList : [])) {
    if (!r || String(r.role || 'target').toLowerCase() !== 'target') continue;
    const fn = normalizeFullName(r.fullName || r.htmlUrl || r.cloneUrl || '');
    if (!fn) continue;
    const key = fn.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    targetFullNames.push(fn);
  }

  const sourceControlRepos = [...targetFullNames];
  if (nexusFullName && !seen.has(nexusFullName.toLowerCase())) {
    seen.add(nexusFullName.toLowerCase());
    sourceControlRepos.push(nexusFullName);
  }

  const trustedRepo = targetFullNames[0] || nexusFullName || '';
  const rawGuidebookUrl = String(
    options.guidebookTemplatesUrl !== undefined
      ? options.guidebookTemplatesUrl
      : (process.env.ROADWORK_GUIDEBOOK_TEMPLATES_URL || '')
  ).trim();
  const guidebookTemplatesUrl = /^https?:\/\/\S+$/i.test(rawGuidebookUrl) ? rawGuidebookUrl : '';

  const userExists = fs.existsSync(userSettingsPath);
  const localExists = fs.existsSync(localSettingsPath);
  if (!userExists && !localExists && sourceControlRepos.length === 0 && !guidebookTemplatesUrl) {
    return {
      updated: false,
      path: userSettingsPath,
      localSettingsPath,
      trustedRepo: '',
      sourceControlRepos: [],
      guidebookTemplatesUrl: '',
    };
  }

  let userUpdated = false;
  let localUpdated = false;

  // 1. Write `autoMode.environment` and `env.ROADWORK_CONFIG` into user-level `${CLAUDE_CONFIG_DIR}/settings.json`
  if (sourceControlRepos.length > 0 || guidebookTemplatesUrl || userExists) {
    let userCfg = {};
    if (userExists) {
      try {
        const parsed = JSON.parse(fs.readFileSync(userSettingsPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) userCfg = parsed;
      } catch {
        userCfg = {};
      }
    }

    let userDirty = false;
    const hadAuto = Boolean(userCfg.autoMode && typeof userCfg.autoMode === 'object' && !Array.isArray(userCfg.autoMode));
    if (sourceControlRepos.length > 0 || hadAuto) {
      const prevAuto = hadAuto ? { ...userCfg.autoMode } : {};
      const prevEnv = Array.isArray(prevAuto.environment) ? prevAuto.environment : [];
      const preserved = prevEnv.filter((entry) => {
        const s = String(entry || '').trim();
        if (!s) return false;
        if (/^Trusted repo:/i.test(s)) return false;
        if (/^Source control:/i.test(s)) return false;
        return true;
      });

      const nextEnv = [];
      if (!preserved.includes('$defaults')) {
        nextEnv.push('$defaults');
      }
      for (const item of preserved) {
        if (!nextEnv.includes(item)) nextEnv.push(item);
      }
      if (trustedRepo) {
        nextEnv.push(`Trusted repo: github.com/${trustedRepo}`);
      }
      if (sourceControlRepos.length > 0) {
        nextEnv.push(`Source control: ${sourceControlRepos.map((n) => `github.com/${n}`).join(', ')}`);
      }

      userCfg.autoMode = { ...prevAuto, environment: nextEnv };
      userDirty = true;
    }

    if (guidebookTemplatesUrl) {
      const prevEnvObj = (userCfg.env && typeof userCfg.env === 'object' && !Array.isArray(userCfg.env)) ? { ...userCfg.env } : {};
      let rwCfg = {};
      if (typeof prevEnvObj.ROADWORK_CONFIG === 'string' && prevEnvObj.ROADWORK_CONFIG.trim()) {
        try {
          const parsedRw = JSON.parse(prevEnvObj.ROADWORK_CONFIG);
          if (parsedRw && typeof parsedRw === 'object' && !Array.isArray(parsedRw)) rwCfg = parsedRw;
        } catch {}
      }
      rwCfg['guidebook-templates'] = guidebookTemplatesUrl;
      userCfg.env = { ...prevEnvObj, ROADWORK_CONFIG: JSON.stringify(rwCfg) };
      userDirty = true;
    }

    if (userDirty) {
      writeAtomicFile(userSettingsPath, JSON.stringify(userCfg, null, 2) + '\n', 0o600);
      userUpdated = true;
    }
  }

  // 2. Keep `corhub/.claude/settings.local.json` untouched per Directive 2 — only strip
  //    a legacy ignored `autoMode` block if an older container still has one.
  if (localExists) {
    let localCfg = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(localSettingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) localCfg = parsed;
    } catch {
      localCfg = null;
    }
    if (localCfg && Object.prototype.hasOwnProperty.call(localCfg, 'autoMode')) {
      delete localCfg.autoMode;
      writeAtomicFile(localSettingsPath, JSON.stringify(localCfg, null, 2) + '\n', 0o644);
      localUpdated = true;
    }
  }

  return {
    updated: userUpdated || localUpdated,
    path: userSettingsPath,
    localSettingsPath,
    trustedRepo,
    sourceControlRepos,
    guidebookTemplatesUrl,
  };
}

export function syncCrewRepos(payload = {}, options = {}) {
  const workspaceDir = path.resolve(resolveWorkspaceDir(options));
  const gitConfigFile = resolveGitConfigFile(options);
  const manifestFile = resolveReposManifestFile(options);
  const secretsFile = options.secretsFile || resolveCrewSecretsFile();
  const autoClone = payload.autoClone !== false;
  const incomingRepos = Array.isArray(payload.repos) ? payload.repos : [];
  const revokeList = Array.isArray(payload.revoke) ? payload.revoke : [];
  const replaceManifest = payload.replace === true;

  const existingManifest = readReposManifest(options);
  const repoMap = new Map();
  if (!replaceManifest) {
    for (const r of existingManifest.repos) {
      if (r && r.fullName) repoMap.set(r.fullName.toLowerCase(), r);
    }
  }

  const secretUpdates = {};
  const secretUnsets = new Set();

  // 1. Handle revocations first
  const revokedNames = new Set();
  for (const rev of revokeList) {
    if (!rev || typeof rev !== 'object') continue;
    const fullName = normalizeFullName(rev.fullName || rev.htmlUrl || rev.cloneUrl || '');
    const keyCheck = rev.secretKey ? validateSecretKey(rev.secretKey) : { ok: false };
    if (keyCheck.ok) secretUnsets.add(keyCheck.key);
    if (fullName) {
      revokedNames.add(fullName.toLowerCase());
      repoMap.delete(fullName.toLowerCase());
      configureGitUrlHelper(gitConfigFile, fullName, '', false);
    }
  }

  // 2. Validate & prepare incoming repos + secret updates
  const prepared = [];
  for (const item of incomingRepos) {
    if (!item || typeof item !== 'object') continue;
    const fullName = normalizeFullName(item.fullName || item.htmlUrl || item.cloneUrl || '');
    if (!fullName) {
      const err = new Error('Each repo entry must include a valid GitHub fullName (owner/repo).');
      err.status = 400;
      throw err;
    }
    const repoShort = fullName.split('/')[1];
    const mountDir = safeMountDir(item.mountDir, repoShort);
    const destDir = path.resolve(workspaceDir, mountDir);
    if (!destDir.startsWith(`${workspaceDir}${path.sep}`)) {
      const err = new Error(`Mount directory '${mountDir}' escapes workspace root.`);
      err.status = 400;
      throw err;
    }
    const role = String(item.role || 'target').trim().toLowerCase() === 'reference' ? 'reference' : 'target';
    const cloneUrl = normalizeCloneUrl(item.cloneUrl, fullName);
    const htmlUrl = `https://github.com/${fullName}`;
    const defaultBranch = String(item.defaultBranch || 'main').trim().replace(/[^A-Za-z0-9._/-]/g, '') || 'main';
    const scopePaths = String(item.scopePaths || '').trim().slice(0, 200);
    const branchPrefix = String(item.branchPrefix || '').trim().replace(/[^A-Za-z0-9._/-]/g, '').slice(0, 80);

    let secretKey = '';
    if (item.secretKey) {
      const check = validateSecretKey(item.secretKey);
      if (!check.ok) {
        const err = new Error(check.error);
        err.status = 400;
        throw err;
      }
      secretKey = check.key;
    }

    const tokenVal = typeof item.token === 'string' ? item.token.trim() : '';
    if (secretKey) {
      if (tokenVal) {
        secretUpdates[secretKey] = tokenVal;
        secretUnsets.delete(secretKey);
      } else if (item.clearToken === true) {
        secretUnsets.add(secretKey);
      }
    }

    prepared.push({
      repoId: String(item.repoId || ''),
      fullName,
      cloneUrl,
      htmlUrl,
      role,
      mountDir,
      destDir,
      defaultBranch,
      scopePaths,
      branchPrefix,
      secretKey,
      providedToken: Boolean(tokenVal),
      clearToken: item.clearToken === true,
    });
  }

  // 2b. Optional URL-scoped RO git auth for private Works cc-dispatch-guidebooks repo
  const rawGbUrl = String(payload.guidebookTemplatesUrl !== undefined ? payload.guidebookTemplatesUrl : (options.guidebookTemplatesUrl || '')).trim();
  const rawGbToken = typeof payload.guidebookTemplatesToken === 'string' ? payload.guidebookTemplatesToken.trim() : '';
  const gbFullName = normalizeFullName(rawGbUrl);
  let guidebookAuth = (existingManifest && existingManifest.guidebookAuth && typeof existingManifest.guidebookAuth === 'object')
    ? existingManifest.guidebookAuth
    : null;
  if (gbFullName && rawGbToken) {
    secretUpdates.CREW_REPO_TOKEN_GUIDEBOOKS = rawGbToken;
    secretUnsets.delete('CREW_REPO_TOKEN_GUIDEBOOKS');
    guidebookAuth = { fullName: gbFullName, secretKey: 'CREW_REPO_TOKEN_GUIDEBOOKS' };
  }

  // 3. Apply per-crew tooling secret changes (merge mode — preserves all other crew secrets!)
  if (Object.keys(secretUpdates).length > 0 || secretUnsets.size > 0) {
    syncCrewSecrets(
      { mode: 'merge', secrets: secretUpdates, unset: Array.from(secretUnsets) },
      { filePath: secretsFile, skipTmux: Boolean(options.skipTmux) }
    );
  }

  const secretStatus = readCrewSecretsStatus(secretsFile);
  const presentSecretKeys = new Set(secretStatus.keys || []);

  // 4. Write manifest (metadata only — ZERO raw tokens) and 0700 credential helper
  for (const r of prepared) {
    repoMap.set(r.fullName.toLowerCase(), {
      repoId: r.repoId,
      fullName: r.fullName,
      cloneUrl: r.cloneUrl,
      htmlUrl: r.htmlUrl,
      role: r.role,
      mountDir: r.mountDir,
      defaultBranch: r.defaultBranch,
      scopePaths: r.scopePaths,
      branchPrefix: r.branchPrefix,
      secretKey: r.secretKey,
      updatedAt: new Date().toISOString(),
    });
  }

  const updatedAt = new Date().toISOString();
  const nextRepos = Array.from(repoMap.values());
  const manifestObj = { updatedAt, repos: nextRepos, ...(guidebookAuth ? { guidebookAuth } : {}) };
  writeAtomicFile(manifestFile, JSON.stringify(manifestObj, null, 2) + '\n', 0o600);
  const helperPath = ensureGitCredHelperScript({ ...options, secretsFile });
  if (guidebookAuth && guidebookAuth.fullName && presentSecretKeys.has(guidebookAuth.secretKey)) {
    configureGitUrlHelper(gitConfigFile, guidebookAuth.fullName, helperPath, true);
  }

  // 5. Configure URL-scoped git helpers + auto-clone missing repos + apply RO push guard
  const results = [];
  for (const r of prepared) {
    const hasToken = Boolean(r.secretKey && presentSecretKeys.has(r.secretKey));
    configureGitUrlHelper(gitConfigFile, r.fullName, helperPath, hasToken);

    let cloneOutcome = { status: 'configured', error: '' };
    if (autoClone) {
      cloneOutcome = cloneRepoIfMissing(r.destDir, r.cloneUrl, r.defaultBranch, gitConfigFile, options);
    } else if (fs.existsSync(path.join(r.destDir, '.git'))) {
      cloneOutcome = { status: 'present', error: '' };
    }

    applyRepoPushGuard(r.destDir, r.role, gitConfigFile);

    results.push({
      repoId: r.repoId,
      fullName: r.fullName,
      role: r.role,
      mountDir: r.mountDir,
      path: r.destDir,
      secretKey: r.secretKey,
      hasToken,
      status: cloneOutcome.status,
      error: cloneOutcome.error,
    });
  }

  // 6. Sync Claude Code autoMode.environment (Trusted repo + tight per-crew Source control)
  const autoMode = syncClaudeAutoModeEnvironment(nextRepos, {
    ...options,
    workspaceDir,
    nexusRepoUrl: payload.nexusRepoUrl !== undefined ? payload.nexusRepoUrl : options.nexusRepoUrl,
    guidebookTemplatesUrl: payload.guidebookTemplatesUrl !== undefined ? payload.guidebookTemplatesUrl : options.guidebookTemplatesUrl,
  });

  // 7. Curated read-only Project-level mandated guidebooks (/workspace/.project-guidebooks/<slug>.md)
  const projectGuidebooksSync = Array.isArray(payload.projectGuidebooks)
    ? syncProjectGuidebooksToWorkspace(workspaceDir, payload.projectGuidebooks)
    : { synced: false, count: 0, dir: '' };

  return {
    ok: true,
    updatedAt,
    revokedCount: revokedNames.size,
    results,
    autoMode,
    projectGuidebooks: projectGuidebooksSync,
  };
}

const PROJECT_GUIDEBOOK_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function syncProjectGuidebooksToWorkspace(workspaceDir, projectGuidebooks) {
  if (!Array.isArray(projectGuidebooks)) return { synced: false, count: 0, dir: '' };
  const dir = path.join(path.resolve(workspaceDir), '.project-guidebooks');
  const desired = new Map();
  for (const item of projectGuidebooks) {
    if (!item || typeof item !== 'object') continue;
    const slug = String(item.slug || '').trim().toLowerCase().replace(/\.md$/i, '');
    const content = String(item.content || '');
    if (!slug || !PROJECT_GUIDEBOOK_SLUG_RE.test(slug) || !content.trim()) continue;
    desired.set(`${slug}.md`, content.endsWith('\n') ? content : `${content}\n`);
  }
  if (desired.size === 0 && !fs.existsSync(dir)) {
    return { synced: true, count: 0, dir };
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  // Remove stale files no longer in the Project's mandated guidebooks
  for (const existing of fs.readdirSync(dir)) {
    if (!desired.has(existing)) {
      const full = path.join(dir, existing);
      try { fs.chmodSync(full, 0o600); } catch {}
      try { fs.unlinkSync(full); } catch {}
    }
  }
  for (const [fileName, body] of desired.entries()) {
    const full = path.join(dir, fileName);
    try { fs.chmodSync(full, 0o600); } catch {}
    writeAtomicFile(full, body, 0o444);
  }
  return { synced: true, count: desired.size, dir };
}

export function readCrewReposStatus(options = {}) {
  const workspaceDir = path.resolve(resolveWorkspaceDir(options));
  const gitConfigFile = resolveGitConfigFile(options);
  const secretsFile = options.secretsFile || resolveCrewSecretsFile();
  const manifest = readReposManifest(options);
  const presentKeys = new Set((readCrewSecretsStatus(secretsFile).keys) || []);

  const repos = manifest.repos.map((r) => {
    const destDir = path.resolve(workspaceDir, r.mountDir || r.fullName.split('/')[1] || 'repo');
    const isGitRepo = fs.existsSync(path.join(destDir, '.git'));
    let branch = '';
    if (isGitRepo) {
      const br = runGit(['-C', destDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { gitConfigFile, timeout: 3000 });
      if (br.status === 0) branch = String(br.stdout || '').trim();
    }
    return {
      ...r,
      path: destDir,
      exists: fs.existsSync(destDir),
      isGitRepo,
      branch,
      hasToken: Boolean(r.secretKey && presentKeys.has(r.secretKey)),
    };
  });

  return {
    ok: true,
    updatedAt: manifest.updatedAt,
    count: repos.length,
    repos,
  };
}
