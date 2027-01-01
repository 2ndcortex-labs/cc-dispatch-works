/**
 * Cloudflare Worker: CC Orchestrations Mission Control Fleet Dashboard
 * Hosted at https://cc-orchestrations.<domain> behind wildcard Cloudflare Access (*.<domain>).
 *
 * Features:
 *  - Auto-discovers all active rw-* Cloudflare Tunnels in the org's account
 *  - Probes /health, /orchestration/status, and /github-auth/status in parallel
 *  - Live 1s ticking dual clocks (Orchestrator vs Claude Code), urgency color-coding,
 *    model & effort, per-turn token usage, context fill meter, 24h/48h/7d turn counts,
 *    live PreToolUse activity, icon-tagged back-and-forth chat ticker, Barge-In Pause/Resume,
 *    and inline Operator Feedback replies (waiting_operator)
 *  - Smart adaptive AJAX polling (5s while active/attention, 15s when idle) + (N) tab alert
 */

import {
  AUTO_CHAT_DURATION_MINUTES,
  DEFAULT_CHAT_MODE,
  RETENTION_DAYS,
  assignCrewToRoadProject,
  claimNextWorkOrder,
  clearExternalWaitById,
  createCrewSuperAdvice,
  createIdea,
  createStandupSession,
  createWorkOrder,
  decryptVaultToken,
  deleteProjectRepo,
  dismissCrewSuperAdvice,
  findExistingProjectSlugUsage,
  getCrewChatMode,
  getCrewChatModeMap,
  getCrewProjectMap,
  getFleetExternalWaitsSummary,
  getFleetOpenAdviceMap,
  getFleetOrderbookSummary,
  getFleetReposMaps,
  getIdeasInboxCount,
  getProjectRepoById,
  getRoadProject,
  getStagedDocBundle,
  getStandupSession,
  listCrewRepos,
  listCrewSuperAdvice,
  listExternalWaits,
  listIdeas,
  listKnownProjectSlugs,
  listProgressUpdates,
  listProjectRepos,
  listRoadProjects,
  listStagedDocBundles,
  listStandupSessions,
  listWorkOrders,
  markIdeasIncorporatedForProject,
  normalizeStandupPayloadForProject,
  parseSuperDocsBundle,
  pruneExpiredRecords,
  recordCrewRepoSyncResult,
  recordProgressUpdate,
  recordStandupSessionPost,
  registerProjectSuper,
  removeCrewRepoSeat,
  revokeStandupSession,
  routeIdeaToNewProject,
  routeIdeaToWorkOrder,
  setCrewChatMode,
  stageDocBundle,
  suggestRepoTokenName,
  updateIdea,
  updateProjectRepoById,
  updateProjectSuperStatus,
  updateProjectTargetOrg,
  updateRoadProject,
  updateStagedDocBundleStatus,
  updateWorkOrder,
  PROVIDER_PRESETS,
  deleteProjectApiProvider,
  getCrewBillingConfig,
  getFleetProviderSummaryMaps,
  getProjectModelRoutes,
  listProjectApiProviders,
  reserveSubSendSlot,
  resolveCrewLlmRoute,
  upsertCrewBillingConfig,
  upsertCrewRepoSeat,
  upsertExternalWait,
  upsertProjectApiProvider,
  upsertProjectModelRoutes,
  upsertProjectRepo,
  upsertRoadProject,
  listWorksAccessMembers,
  upsertWorksAccessMember,
  deleteWorksAccessMember,
} from './orderbook.mjs';
import {
  buildWorksHostnames,
  normalizeAccessEmail,
  normalizeAccessRole,
  syncWorksCloudflareAccess,
} from './access.mjs';
import {
  defaultWorkerImage,
  getFleetRailwayUsage,
  provisionCloudflareTunnel,
  provisionRailwayWorker,
} from './railway.mjs';
import {
  canWriteSuperDocs,
  commitFilesToSuperDocs,
  discoverWorksGuidebookTemplatesRepo,
  listOrgGuidebookTemplateSlugs,
  listOrgReferenceGuidebooks,
  listProjectGuidebooks,
  ensureNexusRepo,
  ensureProjectGitHubRepo,
  getGuidebookTemplate,
  getProjectDocContent,
  getSharedDocContent,
  getWorkerDocContent,
  hasGitHubAdminToken,
  isGuidebooksTemplateRepoName,
  listFleetWorkerDocs,
  listGitHubOrgRepos,
  listGuidebookTemplates,
  parseGeometryPlanes,
  parseGitHubRepoInput,
  readCrewNexusRepo,
  readOrgReferenceGuidebook,
  readProjectGuidebook,
  readWorksGuidebookTemplate,
  resolveGitHubOwner,
  resolveNexusRepoPrefix,
  resolveOrgGuidebooksRepo,
  writeProjectGuidebook,
  writeWorksGuidebookTemplate,
} from './docs.mjs';
import {
  getHippocampusMeta,
  getHub,
} from './hippocampus.mjs';
import {
  renderMonitorPickerHtml,
  renderProjectMonitorHtml,
  renderUnassignedChatHtml,
} from './monitor-ui.mjs';
import { STANDUP_CONSTITUTION_MD } from './standup-constitution.mjs';

const RESERVED_SLUGS = new Set(['cc-dispatch', 'dispatch', 'cc-orchestrations', 'www', 'api']);

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const FRAMEABLE_SECURITY_HEADERS = {
  ...SECURITY_HEADERS,
  'X-Frame-Options': 'SAMEORIGIN',
};

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VALID_ORDER_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

function cleanDomain(raw = '') {
  return String(raw || '').trim().replace(/^\*\./, '').replace(/\/+$/, '');
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanSuperDocsRepo(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s) ? s : '';
}

const STALE_ORDER_MS = 15 * 60 * 1000;

function computeStaleOrder(worker, ob, nowMs = Date.now()) {
  const ao = ob?.activeOrder;
  if (!ao || (ao.status !== 'in_progress' && ao.status !== 'claimed')) return null;
  if (worker.claudeActivity === 'working' || worker.orchestrationPaused || worker.operatorFeedback?.waiting) {
    return null;
  }
  const candidates = [
    ao.updated_at,
    ao.claimed_at,
    ao.created_at,
    ob?.latestProgress?.created_at,
    worker.telemetry?.orchestrator?.lastSentAt,
    worker.telemetry?.claude?.lastReplyAt,
  ].map((t) => (t ? Date.parse(t) : NaN)).filter((n) => Number.isFinite(n));
  if (!candidates.length) return null;
  const freshestMs = Math.max(...candidates);
  const silentMs = nowMs - freshestMs;
  if (silentMs < STALE_ORDER_MS) return null;
  return {
    orderId: ao.id,
    title: ao.title,
    silentMinutes: Math.floor(silentMs / 60000),
    lastActivityAt: new Date(freshestMs).toISOString(),
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
    },
  });
}

export async function deriveWorkerToken(baseSecret, slug) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(baseSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(slug));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function timingSafeEqualStr(a = '', b = '') {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ba.length; i += 1) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

function buildSuperKickoffPrompt(env = {}, { projectSlug = '', crewSlug = '', machine = 'same', superId = '' } = {}) {
  const rosterName = String(env.ROSTER_NAME || env.ORG_NAME || '').trim();
  const rawRepo = String(env.SUPER_RUNTIME_REPO || (rosterName ? `${rosterName}/cc-dispatch-super` : '2ndcortex-labs/cc-dispatch-super')).trim();
  const cleanRepo = rawRepo.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const runtimeRepoUrl = /^https?:\/\//i.test(rawRepo) ? rawRepo.replace(/\.git$/i, '').replace(/\/+$/, '') : `https://github.com/${cleanRepo}`;
  const cloneUrl = runtimeRepoUrl.endsWith('.git') ? runtimeRepoUrl : `${runtimeRepoUrl}.git`;
  const targetLabel = crewSlug || projectSlug;
  const targetText = crewSlug
    ? `Crew "${crewSlug}" in Project "${projectSlug}"${rosterName ? ` (Works: ${rosterName})` : ''}`
    : `Road Project "${projectSlug}"${rosterName ? ` (Works: ${rosterName})` : ''}`;
  const idNote = superId ? ` Use source_id "${superId}" for any Super-to-Super Dispatch orders.` : '';

  if (machine === 'other') {
    return {
      stepsHint: `Create a new empty workspace named cc-dispatch-super → new chat renamed to ${targetLabel} → paste:`,
      kickoffPrompt:
        `Set up this workspace as a Superintendent: clone ${cloneUrl} into this project folder (walk me through GitHub sign-in first if needed). `
        + `Once ready, read AGENTS.md, run ./scripts/super-preflight.sh to walk me through any missing machine setup, and then guide me step by step to lead ${targetText}.${idNote}`,
    };
  }
  const worksFolder = rosterName ? `cc-dispatch-${rosterName}` : 'cc-dispatch-<works>';
  return {
    stepsHint: `Open your ${worksFolder} workspace → new chat renamed to ${targetLabel} → paste:`,
    kickoffPrompt:
      `Start a Superintendent session in this workspace. Run git pull --ff-only, read templates/super-runtime/AGENTS.md (or AGENTS.md), and guide me step by step to lead ${targetText}.${idNote}`,
  };
}

function extractBearerToken(request) {
  const auth = request.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function isValidIngestBearer(request, env) {
  const expected = String(env.ORDERBOOK_INGEST_TOKEN || '').trim();
  if (!expected) return false;
  const token = extractBearerToken(request);
  if (!token) return false;
  return timingSafeEqualStr(token, expected);
}

async function isValidIdeasIngestBearer(request, env) {
  const expected = String(env.IDEAS_INGEST_TOKEN || env.ORDERBOOK_INGEST_TOKEN || '').trim();
  if (!expected) return false;
  const token = extractBearerToken(request);
  if (!token) return false;
  return timingSafeEqualStr(token, expected);
}

async function isValidGuidebookTemplatesBearer(request, env) {
  const expected = String(env.GUIDEBOOK_TEMPLATES_TOKEN || '').trim();
  if (!expected) return false;
  const token = extractBearerToken(request);
  if (!token) return false;
  return timingSafeEqualStr(token, expected);
}

async function isValidAdminBearer(request, env) {
  const token = extractBearerToken(request);
  if (!token) return false;
  if (env.MCP_BASE_SECRET) {
    const derived = await deriveWorkerToken(env.MCP_BASE_SECRET, 'orderbook-admin');
    if (await timingSafeEqualStr(token, derived)) return true;
  }
  return false;
}

const VALID_SUPER_SOURCE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,79}$/;
const RESERVED_PROJECT_SLUGS = new Set([
  'cc-dispatch',
  'cc-dispatch-works',
  'cc-super',
  'super-docs',
  'import',
  'standup',
  'standup-import',
  'suggestion-box',
  'ideas',
  'sparks',
  'shared',
  'projects',
  'crews',
  'api',
  'health',
]);

async function checkProjectSlugAvailability(env, rawSlug) {
  const slug = String(rawSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug)) {
    return { slug, available: false, reason: 'Use lowercase letters, numbers, and hyphens only.' };
  }
  if (RESERVED_PROJECT_SLUGS.has(slug)) {
    return { slug, available: false, reason: `"${slug}" is a reserved name.` };
  }
  if (env.DB) {
    const dbReason = await findExistingProjectSlugUsage(env.DB, slug);
    if (dbReason) return { slug, available: false, reason: dbReason };
  }
  if (env.CF_ACCOUNT_ID && env.CF_API_TOKEN) {
    try {
      const tunnels = await listWorkerTunnels(env);
      if (tunnels.some((t) => t.slug === slug)) {
        return { slug, available: false, reason: `Already used by active crew "${slug}".` };
      }
    } catch {
      // Best-effort tunnel check
    }
  }
  try {
    const docsSummary = await listFleetWorkerDocs(env, { forceFresh: false });
    if (docsSummary?.enabled) {
      if (docsSummary.projects && Object.prototype.hasOwnProperty.call(docsSummary.projects, slug)) {
        return { slug, available: false, reason: `Project "${slug}" already exists in super-docs.` };
      }
      if (docsSummary.bySlug && Object.prototype.hasOwnProperty.call(docsSummary.bySlug, slug)) {
        return { slug, available: false, reason: `Crew "${slug}" already exists in super-docs.` };
      }
    }
  } catch {
    // Best-effort docs check
  }
  return { slug, available: true, reason: '' };
}

function buildStandupLaunchPayload(env, { projectSlug, title = '', notes = '', standupToken = '', isRevision = false, convertExistingChat = false, requestOrigin = '' }) {
  const domain = cleanDomain(env.CF_DOMAIN) || 'mytunnels.fyi';
  const baseOrigin = String(requestOrigin || '').replace(/\/+$/, '') || `https://cc-dispatch-works.${domain}`;
  const importUrl = `${baseOrigin}/import`;
  const mcpUrl = `${baseOrigin}/mcp/project`;
  const postUrl = standupToken ? `${baseOrigin}/api/standup/ingest/${standupToken}` : '';
  const cleanTitle = String(title || '').trim();
  const cleanNotes = String(notes || '').trim();

  const buildVariant = (convertMode) => {
    const specsRef = 'Works Project Commissioner Specs connector (`https://commissioners.cc-dispatch.app/mcp` — `standup-constitution.md` and `SKILL.md`; or `https://github.com/2ndcortex-labs/cc-dispatch-commissioners`)';
    const docList = '`northstar.md`, `manifesto.md`, `geometry.md`, mandated Project `guidebooks/<slug>.md`, and per-Crew `charter.md`, `BRIEF.md`, and `PLAYBOOK_local.md`';
    const opener = convertMode
      ? (isRevision
          ? [
              'Convert our existing conversation above into a long-running Works Project Commissioner for existing Project "' + projectSlug + '".',
              '',
              '1. Load your Commissioner instructions & live Project state first: Consult the ' + specsRef + ' to ground yourself in the Commissioner role, scope, membrane rules, and expected output formats, AND call `get_project_standup_context` with `standup_token` to read this Project\'s live docs, progress, work orders, and blockers.',
              '2. Synthesize, reconcile & adapt our thread: Review everything we have already discussed, decided, or drafted above, reconcile it against the live Project state, and adapt our work to conform to the canonical Commissioner output format (' + docList + ', or `COMMISSIONER_NOTES.md`).',
              '3. Clarify & confirm: Share a crisp briefing reconciling our thread with current Project state, and feel free to ask clarifying questions (one at a time) about anything in our earlier discussion that is ambiguous, conflicting, or still open before updating docs or queuing Work Orders.',
            ].join('\n')
          : [
              'Convert our existing conversation above into a long-running Works Project Commissioner for Project "' + projectSlug + '".',
              '',
              '1. Load your Commissioner instructions first: Consult the ' + specsRef + ' so you have the exact scope, purpose, membrane rules, and required output formats for a Commissioner.',
              '2. Synthesize & adapt our thread: Review everything we have already discussed, decided, or drafted above and adapt it to conform to the canonical Commissioner output format (' + docList + ') so we build on our existing work rather than starting over.',
              '3. Clarify & fill gaps: Confirm the project slug briefly, summarize what you absorbed from our thread, and feel free to ask clarifying questions (one at a time) about anything in our earlier discussion that is ambiguous, conflicting, or still missing before generating and saving the Project docs.',
            ].join('\n'))
      : (isRevision
          ? [
              'Start a long-running Works Project Commissioner for existing Project "' + projectSlug + '".',
              '',
              '1. Load your Commissioner instructions & live Project state first: Consult the ' + specsRef + ' to ground yourself in the Commissioner role, scope, membrane rules, and expected output formats, AND call `get_project_standup_context` with `standup_token` to read current docs, recent progress, work orders, and open blockers.',
              '2. Brief & continue: Give me a crisp 20-second briefing on what shipped and what is blocked, then ask me one question at a time on what we should tackle, update, or queue next.',
            ].join('\n')
          : [
              'Start a long-running Works Project Commissioner for Project "' + projectSlug + '".',
              '',
              '1. Load your Commissioner instructions first: Consult the ' + specsRef + ' so you have the exact scope, purpose, membrane rules, and canonical output formats (' + docList + ').',
              '2. Begin initial scoping: Extract the context below first, confirm the project slug briefly, and interview me one question at a time (voice or typed) to shape the Project docs.',
            ].join('\n'));

    const saveFooter = postUrl
      ? 'Whenever docs are ready — and anytime I later ask you to revise or update them — call `post_standup_docs` with `standup_token` (or HTTP POST to `STANDUP_POST_URL`) so they are saved directly to this Project (existing docs are automatically preserved with .r1.md/.r2.md revision suffixes). If neither the MCP tool nor outbound HTTP is available, output a single fenced markdown super-docs-bundle for project=' + projectSlug + ' and put Open Dispatch Import → ' + importUrl + ' directly below the code block.'
      : 'When I later send "generate bundle", output a single fenced markdown super-docs-bundle for project=' + projectSlug + ' and put Open Dispatch Import → ' + importUrl + ' directly below the code block.';

    const lines = [
      opener,
      '',
      saveFooter,
      '',
      '- Project slug: ' + projectSlug,
      ...(convertMode
        ? ['- Mode: Convert existing chat thread into a long-running Commissioner (load Commissioner specs first, adapt prior thread work into canonical Project docs, and ask clarifying questions as needed' + (isRevision ? '; call `get_project_standup_context` to reconcile with live Project docs' : '') + ')']
        : (isRevision ? ['- Mode: Ongoing Project Commissioner (load Commissioner specs & call `get_project_standup_context` first; only post new or updated files)'] : [])),
      ...(standupToken ? ['- STANDUP_TOKEN: ' + standupToken] : []),
      ...(postUrl ? ['- STANDUP_POST_URL: ' + postUrl] : []),
      '- Dispatch import URL (fallback): ' + importUrl,
    ];
    if (cleanTitle) lines.push((isRevision ? '- Revision focus: ' : '- Seed idea: ') + cleanTitle);
    if (cleanNotes) lines.push('- Notes: ' + cleanNotes);

    const plainPrompt = lines.join('\n');
    const geminiPrompt = '/works-project-commissioner\n\n' + plainPrompt;
    const encoded = encodeURIComponent(plainPrompt);
    return {
      plainPrompt,
      geminiPrompt,
      claudeUrl: `https://claude.ai/new?q=${encoded}`,
      chatgptUrl: `https://chatgpt.com/?q=${encoded}`,
    };
  };

  const standard = buildVariant(false);
  const converted = buildVariant(true);
  const active = convertExistingChat ? converted : standard;
  return {
    project_slug: projectSlug,
    isRevision: Boolean(isRevision),
    convertExistingChat: Boolean(convertExistingChat),
    standupToken,
    postUrl,
    mcpUrl,
    importUrl,
    ...active,
    variants: {
      standard,
      convertExistingChat: converted,
    },
  };
}

async function notifyActiveProjectSuperOfStandupDocs(env, projectSlug, filePaths = []) {
  if (!env.DB || !projectSlug || !Array.isArray(filePaths) || filePaths.length === 0) return;
  try {
    const rp = await getRoadProject(env.DB, projectSlug);
    const crews = Array.isArray(rp?.crews) ? rp.crews.map((c) => c.slug || c.crew_slug).filter(Boolean) : [];
    if (crews.length === 0) return;
    const charterPaths = filePaths.filter((p) => /(?:^|\/)charter\.md$/i.test(String(p || '')));
    const pathList = filePaths.slice(0, 8).join(', ') + (filePaths.length > 8 ? ` (+${filePaths.length - 8} more)` : '');
    const charterNote = charterPaths.length > 0
      ? ' Charter revised (' + charterPaths.join(', ') + ') — do NOT silently overwrite a running Crew\'s seeded charter; confirm with the Operator whether to steer via BRIEF.md or explicitly re-seed charter.md.'
      : '';
    const msg = `Stand-Up updated super-docs (${pathList}). Run ./scripts/super-docs.sh hydrate to pull latest.${charterNote}`;
    await Promise.all(crews.map(async (crewSlug) => {
      await recordProgressUpdate(env.DB, crewSlug, {
        phase: 'standup_docs_updated',
        summary: msg,
        author: 'standup-mcp',
      }).catch(() => {});
      await createCrewSuperAdvice(env.DB, crewSlug, {
        judgement: msg,
        suggestedPrompt: `./scripts/super-docs.sh --project ${projectSlug} hydrate ${crewSlug}`,
        author: 'standup-mcp',
      }).catch(() => {});
    }));
  } catch {
    // Non-fatal: doc commit/stage already succeeded
  }
}

async function buildProjectStandupContext(env, rawToken, { includeDocContents = true } = {}) {
  if (!env.DB) {
    const err = new Error('D1 database binding (DB) not configured');
    err.status = 503;
    throw err;
  }
  const token = String(rawToken || '').trim();
  const session = await getStandupSession(env.DB, token, { includeRevoked: false, includeExpired: false });
  if (!session) {
    const err = new Error('Forbidden: Invalid, expired, or revoked Stand-Up token.');
    err.status = 403;
    throw err;
  }

  const projectSlug = session.project_slug;
  const rp = await getRoadProject(env.DB, projectSlug).catch(() => null);
  const crewSlugs = Array.isArray(rp?.crews)
    ? rp.crews.map((c) => c.slug || c.crew_slug).filter(Boolean)
    : (session.crew_slug ? [session.crew_slug] : []);

  const progressUpdates = [];
  const workOrders = [];
  const externalWaits = [];
  for (const slug of crewSlugs.slice(0, 12)) {
    const [progRaw, ordersRaw, waitsRaw] = await Promise.all([
      listProgressUpdates(env.DB, { workerSlug: slug, limit: 8 }).catch(() => []),
      listWorkOrders(env.DB, { workerSlug: slug, limit: 10 }).catch(() => []),
      listExternalWaits(env.DB, { workerSlug: slug, state: 'open', limit: 8 }).catch(() => []),
    ]);
    const prog = Array.isArray(progRaw) ? progRaw : (progRaw?.updates || progRaw?.items || []);
    const orders = Array.isArray(ordersRaw) ? ordersRaw : (ordersRaw?.orders || ordersRaw?.items || []);
    const waits = Array.isArray(waitsRaw) ? waitsRaw : (waitsRaw?.waits || waitsRaw?.items || []);
    for (const p of prog) progressUpdates.push({ crew: slug, phase: p.phase, summary: p.summary, created_at: p.created_at });
    for (const o of orders) workOrders.push({ crew: slug, id: o.id, title: o.title, status: o.status, priority: o.priority, updated_at: o.updated_at });
    for (const w of waits) externalWaits.push({ crew: slug, id: w.id, item_ref: w.item_ref, summary: w.summary || w.waiting_on, state: w.state, updated_at: w.updated_at });
  }
  progressUpdates.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  workOrders.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));

  const allIdeasRaw = await listIdeas(env.DB, { status: 'all', limit: 40 }).catch(() => []);
  const allIdeas = Array.isArray(allIdeasRaw) ? allIdeasRaw : (allIdeasRaw?.ideas || allIdeasRaw?.items || []);
  const projectIdeas = allIdeas
    .filter((i) => String(i.routed_project || i.project_slug || '').toLowerCase() === projectSlug || String(i.title || '').toLowerCase().includes(projectSlug))
    .slice(0, 10)
    .map((i) => ({ id: i.id, title: i.title, status: i.status, notes: String(i.notes || '').slice(0, 300) }));

  const docs = {};
  if (includeDocContents) {
    const cap = (s, max = 4500) => (s && s.length > max ? s.slice(0, max) + '\n... [truncated]' : (s || ''));
    for (const name of ['northstar.md', 'manifesto.md', 'geometry.md', 'DECISIONS.md', 'COMMISSIONER_NOTES.md']) {
      try {
        const res = await getProjectDocContent(env, projectSlug, name);
        if (res?.content) docs[`projects/${projectSlug}/${name}`] = cap(res.content);
      } catch {}
    }
    for (const slug of crewSlugs.slice(0, 6)) {
      for (const name of ['charter.md', 'BRIEF.md', 'PLAYBOOK_local.md', 'HANDOFF.md']) {
        try {
          const res = await getWorkerDocContent(env, slug, name, { projectSlug });
          if (res?.content) docs[`projects/${projectSlug}/crews/${slug}/${name}`] = cap(res.content, 3000);
        } catch {}
      }
    }
  }

  const guidebookInfo = await listOrgGuidebookTemplateSlugs(env).catch(() => ({ repoUrl: '', slugs: [] }));
  const orgGuidebookInfo = await listOrgReferenceGuidebooks(env).catch(() => ({ configured: false, repo: '', repoUrl: '', slugs: [] }));
  const projGuidebookInfo = projectSlug
    ? await listProjectGuidebooks(env, projectSlug, { includeContent: true }).catch(() => ({ ok: false, guidebooks: [] }))
    : { ok: false, guidebooks: [] };
  const projGuidebookSlugs = [];
  for (const gb of (Array.isArray(projGuidebookInfo?.guidebooks) ? projGuidebookInfo.guidebooks : [])) {
    if (!gb?.slug) continue;
    projGuidebookSlugs.push(gb.slug);
    if (gb.content) {
      docs[`projects/${projectSlug}/guidebooks/${gb.slug}.md`] = cap(gb.content, 4000);
    }
  }

  const ghOwner = resolveGitHubOwner(env);
  const nexusPrefix = resolveNexusRepoPrefix(env);
  const resolveCrewNexusRepo = (c) => {
    const slug = c?.slug || c?.crew_slug || '';
    const raw = String(c?.nexus_git_remote || c?.nexus_repo || '').trim();
    if (raw) {
      const parsed = parseGitHubRepoInput(raw, ghOwner);
      if (parsed) return parsed.fullName;
    }
    return ghOwner && slug ? `${ghOwner}/${nexusPrefix}${slug}` : '';
  };

  return {
    project_slug: projectSlug,
    project_status: rp?.status || 'briefing',
    project_brief: rp?.brief || session.title || '',
    session_expires_at: session.expires_at || '',
    guidebook_templates_repo: guidebookInfo.repoUrl || '',
    guidebook_templates: Array.isArray(guidebookInfo.slugs) ? guidebookInfo.slugs : [],
    works_guidebooks_repo: guidebookInfo.repoUrl || '',
    works_guidebooks: Array.isArray(guidebookInfo.slugs) ? guidebookInfo.slugs : [],
    org_guidebooks_configured: Boolean(orgGuidebookInfo?.configured),
    org_guidebooks_repo: orgGuidebookInfo?.repoUrl || '',
    org_guidebooks: Array.isArray(orgGuidebookInfo?.slugs) ? orgGuidebookInfo.slugs : [],
    project_guidebooks: projGuidebookSlugs,
    crews: Array.isArray(rp?.crews)
      ? rp.crews.map((c) => ({
          slug: c.slug || c.crew_slug,
          crew_type: c.crew_type || c.flavor || '',
          status: c.status || '',
          nexus_repo: resolveCrewNexusRepo(c),
        }))
      : crewSlugs.map((s) => ({ slug: s, nexus_repo: resolveCrewNexusRepo({ slug: s }) })),
    recent_progress: progressUpdates.slice(0, 15),
    recent_work_orders: workOrders.slice(0, 15),
    open_external_waits: externalWaits.slice(0, 12),
    related_ideas: projectIdeas,
    doc_paths: Object.keys(docs),
    docs,
  };
}

async function ingestStandupDocsForSession(env, rawToken, rawText, contentType = 'application/json', { source = 'standup-webhook' } = {}) {
  if (!env.DB) {
    const err = new Error('D1 database binding (DB) not configured');
    err.status = 503;
    throw err;
  }
  const token = String(rawToken || '').trim();
  const session = await getStandupSession(env.DB, token, { includeRevoked: false, includeExpired: false });
  if (!session) {
    const err = new Error('Forbidden: Invalid, expired, or revoked Stand-Up token.');
    err.status = 403;
    throw err;
  }

  const { parsed, rawBundle, title, stageOnly } = normalizeStandupPayloadForProject(
    rawText,
    contentType,
    session.project_slug,
    { crewSlug: session.crew_slug }
  );
  const wantDirect = canWriteSuperDocs(env) && !stageOnly;
  const targetLabel = parsed.crewSlug
    ? `project/${session.project_slug}/${parsed.crewSlug}`
    : `project/${session.project_slug}`;

  if (wantDirect) {
    const commit = await commitFilesToSuperDocs(env, parsed.files, {
      message: `super(${targetLabel}): post voice stand-up docs (${parsed.files.length} files, rev #${session.post_count + 1})`,
      preserveRevisions: true,
    });
    let bundle = {
      id: `direct_${commit.shortSha}`,
      project_slug: session.project_slug,
      crew_slug: parsed.crewSlug,
      status: 'imported',
      file_count: parsed.files.length,
      file_paths: parsed.files.map((f) => f.path),
      warnings: parsed.warnings,
    };
    try {
      const stagedRow = await stageDocBundle(
        env.DB,
        {
          raw_bundle: rawBundle,
          project_slug: session.project_slug,
          crew_slug: parsed.crewSlug,
          title: title || session.title || '',
          source,
        },
        { actor: `standup:${session.project_slug}` }
      );
      bundle = await updateStagedDocBundleStatus(env.DB, stagedRow.id, 'imported', {
        actor: `standup-direct:${commit.shortSha}`,
      }) || stagedRow;
    } catch {
      // Non-fatal: GitHub commit already succeeded
    }
    const updatedSession = await recordStandupSessionPost(env.DB, token, { bundleId: commit.shortSha || bundle.id });
    await getHub(env).markIdeasIncorporatedForProject(session.project_slug, commit.shortSha || bundle.id);
    await upsertRoadProject(env.DB, {
      slug: session.project_slug,
      brief: title || session.title || '',
      status: 'active',
      superDocsReady: true,
      actor: `standup:${session.project_slug}`,
    }).catch(() => {});
    await notifyActiveProjectSuperOfStandupDocs(env, session.project_slug, parsed.files.map((f) => f.path));
    return {
      ok: true,
      mode: 'direct_commit',
      project_slug: session.project_slug,
      post_count: updatedSession?.post_count ?? (session.post_count + 1),
      revisions_archived: commit.revisionsArchived || [],
      file_paths: parsed.files.map((f) => f.path),
      warnings: parsed.warnings,
      commit,
      bundle,
    };
  }

  const bundle = await stageDocBundle(
    env.DB,
    {
      raw_bundle: rawBundle,
      project_slug: session.project_slug,
      crew_slug: parsed.crewSlug,
      title: title || session.title || '',
      source,
    },
    { actor: `standup:${session.project_slug}` }
  );
  const updatedSession = await recordStandupSessionPost(env.DB, token, { bundleId: bundle.id });
  await getHub(env).markIdeasIncorporatedForProject(session.project_slug, bundle.id);
  await upsertRoadProject(env.DB, {
    slug: session.project_slug,
    brief: title || session.title || '',
    status: 'active',
    superDocsReady: true,
    actor: `standup:${session.project_slug}`,
  }).catch(() => {});
  await notifyActiveProjectSuperOfStandupDocs(env, session.project_slug, bundle.file_paths || []);
  return {
    ok: true,
    mode: 'staged',
    project_slug: session.project_slug,
    post_count: updatedSession?.post_count ?? (session.post_count + 1),
    revisions_archived: [],
    file_paths: bundle.file_paths,
    warnings: bundle.warnings,
    bundle,
  };
}

const STANDUP_MCP_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

const STANDUP_MCP_SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

const STANDUP_MCP_TOOL_DEF = {
  name: 'post_standup_docs',
  title: 'Post Voice Stand-Up Docs',
  description:
    'Save or update CC Dispatch Works Project/Crew documentation files for an active Voice Stand-Up session. ' +
    'Requires the unique standup_token (su_...) or standup_post_url provided in Turn 1. ' +
    'Safe to call repeatedly anytime docs are updated — existing files in the project super-docs folder are ' +
    'automatically preserved with .r1.md, .r2.md revision suffixes while the canonical filename stays current.',
  inputSchema: {
    type: 'object',
    properties: {
      standup_token: {
        type: 'string',
        description: 'Unique stand-up session token (su_...) from the Turn 1 kickoff message.',
      },
      standup_post_url: {
        type: 'string',
        description: 'Optional full STANDUP_POST_URL (https://.../api/standup/ingest/su_...); token is extracted automatically if standup_token is omitted.',
      },
      files: {
        type: 'array',
        description: 'List of Markdown files to create or update (shorthand paths like "northstar.md", "manifesto.md", "geometry.md", "DECISIONS.md", "COMMISSIONER_NOTES.md", or "crews/<crew>/charter.md" are automatically scoped to the bound project).',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path inside the project (e.g. "northstar.md" or "projects/<slug>/crews/<crew>/charter.md").' },
            content: { type: 'string', description: 'Full Markdown content of the file (never include secret values — key names only).' },
          },
          required: ['path', 'content'],
        },
      },
      bundle: {
        type: 'string',
        description: 'Optional raw super-docs-bundle Markdown string (=== FILE: ... ===) instead of the files array.',
      },
      title: {
        type: 'string',
        description: 'Optional short summary of this post or revision.',
      },
    },
  },
  annotations: {
    title: 'Post Voice Stand-Up Docs',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

const STANDUP_GET_CONTEXT_TOOL_DEF = {
  name: 'get_project_standup_context',
  title: 'Get Project Stand-Up Context',
  description:
    'Read current super-docs (northstar, manifesto, geometry, DECISIONS, COMMISSIONER_NOTES, mandated Project guidebooks, and per-workstream charter/BRIEF/PLAYBOOK_local/HANDOFF), ' +
    'available Works guidebook templates (works_guidebooks) and optional read-only Org templates (org_guidebooks), ' +
    'recent Progress Feed updates, Work Orders, open External Waits, and related Suggestion Box ideas strictly for the single Project ' +
    'bound to standup_token (su_...). Use at the start of a follow-up review Stand-Up before proposing doc or guidebook updates.',
  inputSchema: {
    type: 'object',
    properties: {
      standup_token: {
        type: 'string',
        description: 'Unique stand-up session token (su_...) from the Turn 1 kickoff message.',
      },
      standup_post_url: {
        type: 'string',
        description: 'Optional full STANDUP_POST_URL; token is extracted automatically if standup_token is omitted.',
      },
      include_doc_contents: {
        type: 'boolean',
        description: 'Include current Markdown contents of existing project/workstream docs (default: true).',
      },
    },
  },
  annotations: {
    title: 'Get Project Stand-Up Context',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const STANDUP_CREATE_ORDER_TOOL_DEF = {
  name: 'create_project_work_order',
  title: 'Create Project Work Order (or Triage Idea)',
  description:
    'Queue a Dispatch Work Order for a specific Crew belonging to the single Project bound to standup_token (su_...). ' +
    'Optionally pass idea_id to route an existing Suggestion Box idea directly into this Work Order.',
  inputSchema: {
    type: 'object',
    properties: {
      standup_token: {
        type: 'string',
        description: 'Unique Commissioner / stand-up session token (su_...) from Turn 1.',
      },
      standup_post_url: {
        type: 'string',
        description: 'Optional full STANDUP_POST_URL; token is extracted automatically if standup_token is omitted.',
      },
      crew_slug: {
        type: 'string',
        description: 'Target Crew slug belonging to this Project.',
      },
      title: {
        type: 'string',
        description: 'Short, concrete Work Order title.',
      },
      notes: {
        type: 'string',
        description: 'Optional acceptance criteria, context, or instructions for the Super.',
      },
      priority: {
        type: 'integer',
        description: 'Priority 0 (Critical) to 3 (Background). Defaults to 2.',
      },
      idea_id: {
        type: 'string',
        description: 'Optional Suggestion Box idea ID to route directly into this Work Order.',
      },
    },
    required: ['crew_slug', 'title'],
  },
  annotations: {
    title: 'Create Project Work Order',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

const STANDUP_GET_GUIDEBOOK_TOOL_DEF = {
  name: 'get_works_guidebook',
  title: 'Get Works or Org Guidebook Template (Read-Only)',
  description:
    'Read a reusable guidebook template (<slug>.md) from this Works\' cc-dispatch-guidebooks store (source="works", default) or, when configured on this Works, from the read-only Org guidebook templates reference repo (source="org"). Omit slug to list available slugs. Requires a valid standup_token (su_...).',
  inputSchema: {
    type: 'object',
    properties: {
      standup_token: {
        type: 'string',
        description: 'Unique Commissioner session token (su_...) from Turn 1.',
      },
      standup_post_url: {
        type: 'string',
        description: 'Optional full STANDUP_POST_URL; token is extracted automatically if standup_token is omitted.',
      },
      source: {
        type: 'string',
        enum: ['works', 'org'],
        description: 'Which template store to read: "works" (this Works\' cc-dispatch-guidebooks, default) or "org" (read-only Works-configured org template reference repo, if set).',
      },
      slug: {
        type: 'string',
        description: 'Optional lowercase kebab-case guidebook slug (e.g. "cloudflare-workers"). Omit to list all available guidebooks.',
      },
    },
  },
  annotations: {
    title: 'Get Works or Org Guidebook Template',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const STANDUP_UPSERT_GUIDEBOOK_TOOL_DEF = {
  name: 'upsert_works_guidebook',
  title: 'Create or Update Works Guidebook Template',
  description:
    'Create or update a reusable Works-level Guidebook Template (<slug>.md) in this Works\' cc-dispatch-guidebooks repository. Requires a valid standup_token (su_...). Never include raw secrets — key names only.',
  inputSchema: {
    type: 'object',
    properties: {
      standup_token: {
        type: 'string',
        description: 'Unique Commissioner session token (su_...) from Turn 1.',
      },
      standup_post_url: {
        type: 'string',
        description: 'Optional full STANDUP_POST_URL; token is extracted automatically if standup_token is omitted.',
      },
      slug: {
        type: 'string',
        description: 'Lowercase kebab-case guidebook slug (e.g. "cloudflare-workers", "railway-deploys").',
      },
      content: {
        type: 'string',
        description: 'Full Markdown content for <slug>.md (never include secret values).',
      },
      commit_message: {
        type: 'string',
        description: 'Optional short commit message summarizing the guidebook addition or update.',
      },
    },
    required: ['slug', 'content'],
  },
  annotations: {
    title: 'Create or Update Works Guidebook Template',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const STANDUP_GET_PROJECT_GUIDEBOOK_TOOL_DEF = {
  name: 'get_project_guidebook',
  title: 'Get Mandated Project Guidebook',
  description:
    'Read a mandated Project-level guidebook (projects/<project>/guidebooks/<slug>.md) under Commissioner jurisdiction for this Project, or omit slug to list all mandated Project guidebooks. Requires a valid standup_token (su_...).',
  inputSchema: {
    type: 'object',
    properties: {
      standup_token: {
        type: 'string',
        description: 'Unique Commissioner session token (su_...) from Turn 1.',
      },
      standup_post_url: {
        type: 'string',
        description: 'Optional full STANDUP_POST_URL; token is extracted automatically if standup_token is omitted.',
      },
      slug: {
        type: 'string',
        description: 'Optional lowercase kebab-case guidebook slug. Omit to list all mandated guidebooks on this Project.',
      },
    },
  },
  annotations: {
    title: 'Get Mandated Project Guidebook',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const STANDUP_UPSERT_PROJECT_GUIDEBOOK_TOOL_DEF = {
  name: 'upsert_project_guidebook',
  title: 'Create or Update Mandated Project Guidebook',
  description:
    'Create or update a mandated Project-level guidebook (projects/<project>/guidebooks/<slug>.md) under Commissioner jurisdiction (typically derived from Works/Org template guidebooks). Hydrated and enforced by every 1:1 Crew Super and synced read-only to Crews — MUST be 100% membrane-pure (no Super/Commissioner/Dispatch terms) and contain zero secret values.',
  inputSchema: {
    type: 'object',
    properties: {
      standup_token: {
        type: 'string',
        description: 'Unique Commissioner session token (su_...) from Turn 1.',
      },
      standup_post_url: {
        type: 'string',
        description: 'Optional full STANDUP_POST_URL; token is extracted automatically if standup_token is omitted.',
      },
      slug: {
        type: 'string',
        description: 'Lowercase kebab-case guidebook slug (e.g. "api-architecture", "frontend-standards").',
      },
      content: {
        type: 'string',
        description: 'Full membrane-pure Markdown content for projects/<project>/guidebooks/<slug>.md (never include secret values or Super/Dispatch/Commissioner references).',
      },
      commit_message: {
        type: 'string',
        description: 'Optional short commit message summarizing the guidebook addition or update.',
      },
    },
    required: ['slug', 'content'],
  },
  annotations: {
    title: 'Create or Update Mandated Project Guidebook',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const STANDUP_READ_NEXUS_TOOL_DEF = {
  name: 'read_project_nexus',
  title: 'Read Project Crew Nexus Repo (Read-Only)',
  description:
    'Strictly read-only inspection of a Crew\'s nexus-* repository (list directory or read a file such as roadwork/charter.md, roadwork/atlas.md, or roadwork/progress.md) strictly for a Crew belonging to the single Project bound to standup_token (su_...).',
  inputSchema: {
    type: 'object',
    properties: {
      standup_token: {
        type: 'string',
        description: 'Unique Commissioner session token (su_...) from Turn 1.',
      },
      standup_post_url: {
        type: 'string',
        description: 'Optional full STANDUP_POST_URL; token is extracted automatically if standup_token is omitted.',
      },
      crew_slug: {
        type: 'string',
        description: 'Crew slug belonging to this Project.',
      },
      path: {
        type: 'string',
        description: 'Optional relative path inside the crew\'s nexus-* repo (e.g. "" for root, "roadwork", or "roadwork/charter.md").',
      },
    },
    required: ['crew_slug'],
  },
  annotations: {
    title: 'Read Project Crew Nexus Repo (Read-Only)',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

async function verifyStandupSessionOrThrow(env, rawToken) {
  if (!env.DB) {
    const err = new Error('D1 database binding (DB) not configured');
    err.status = 503;
    throw err;
  }
  const token = String(rawToken || '').trim();
  const session = await getStandupSession(env.DB, token, { includeRevoked: false, includeExpired: false });
  if (!session) {
    const err = new Error('Forbidden: Invalid, expired, or revoked Stand-Up token.');
    err.status = 403;
    throw err;
  }
  return session;
}

async function readStandupProjectNexus(env, rawToken, args = {}) {
  const session = await verifyStandupSessionOrThrow(env, rawToken);
  const projectSlug = session.project_slug;
  const crewSlug = String(args.crew_slug || args.crewSlug || session.crew_slug || '').trim().toLowerCase();
  if (!crewSlug || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(crewSlug)) {
    const err = new Error('Missing or invalid crew_slug.');
    err.status = 400;
    throw err;
  }
  const rp = await getRoadProject(env.DB, projectSlug).catch(() => null);
  const projectCrews = Array.isArray(rp?.crews) ? rp.crews : [];
  const matchedCrew = projectCrews.find((c) => (c.slug || c.crew_slug) === crewSlug);
  const allowed = Boolean(matchedCrew) || session.crew_slug === crewSlug;
  if (!allowed) {
    const err = new Error(`Forbidden: Crew "${crewSlug}" is not assigned to Project "${projectSlug}".`);
    err.status = 403;
    throw err;
  }
  const ghOwner = resolveGitHubOwner(env);
  const nexusPrefix = resolveNexusRepoPrefix(env);
  const rawNexus = String(matchedCrew?.nexus_git_remote || matchedCrew?.nexus_repo || '').trim()
    || (ghOwner ? `${ghOwner}/${nexusPrefix}${crewSlug}` : '');
  if (!rawNexus) {
    const err = new Error(`Cannot determine nexus repository for crew "${crewSlug}".`);
    err.status = 404;
    throw err;
  }
  const relPath = String(args.path || '').trim();
  const res = await readCrewNexusRepo(env, rawNexus, relPath);
  if (!res.ok) {
    const err = new Error(res.error || 'Failed to read nexus repository.');
    err.status = res.status || 502;
    throw err;
  }
  return { ...res, project_slug: projectSlug, crew_slug: crewSlug };
}

async function createStandupProjectWorkOrder(env, rawToken, args = {}) {
  if (!env.DB) {
    const err = new Error('D1 database binding (DB) not configured');
    err.status = 503;
    throw err;
  }
  const token = String(rawToken || '').trim();
  const session = await getStandupSession(env.DB, token, { includeRevoked: false, includeExpired: false });
  if (!session) {
    const err = new Error('Forbidden: Invalid, expired, or revoked Stand-Up token.');
    err.status = 403;
    throw err;
  }
  const projectSlug = session.project_slug;
  const crewSlug = String(args.crew_slug || args.crewSlug || session.crew_slug || '').trim().toLowerCase();
  if (!crewSlug || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(crewSlug)) {
    const err = new Error('Missing or invalid crew_slug.');
    err.status = 400;
    throw err;
  }
  const rp = await getRoadProject(env.DB, projectSlug).catch(() => null);
  const projectCrewSlugs = new Set(
    Array.isArray(rp?.crews) ? rp.crews.map((c) => c.slug || c.crew_slug).filter(Boolean) : []
  );
  if (session.crew_slug) projectCrewSlugs.add(session.crew_slug);
  if (!projectCrewSlugs.has(crewSlug)) {
    const err = new Error(`Forbidden: Crew "${crewSlug}" is not assigned to Project "${projectSlug}".`);
    err.status = 403;
    throw err;
  }
  const title = String(args.title || '').trim();
  if (!title) {
    const err = new Error('Missing required "title" for Work Order.');
    err.status = 400;
    throw err;
  }
  const notes = String(args.notes || args.payload || '').trim();
  const rawPri = Number.parseInt(String(args.priority ?? '2'), 10);
  const priority = Number.isFinite(rawPri) ? Math.min(Math.max(rawPri, 0), 3) : 2;
  const ideaId = String(args.idea_id || args.ideaId || '').trim();
  const hub = getHub(env);

  if (ideaId && hub.available) {
    const routed = await hub.routeIdeaToWorkOrder(ideaId, {
      workerSlug: crewSlug,
      priority,
      title,
      notes,
      author: 'commissioner',
    });
    if (!routed) {
      const err = new Error(`Idea "${ideaId}" not found.`);
      err.status = 404;
      throw err;
    }
    return { ok: true, mode: 'routed_idea', project_slug: projectSlug, crew_slug: crewSlug, order: routed.order || routed, idea: routed.idea || null };
  }

  const order = hub.available
    ? await hub.createWorkOrder({ workerSlug: crewSlug, priority, title, payload: notes, author: 'commissioner' })
    : await createWorkOrder(env.DB, { workerSlug: crewSlug, priority, title, payload: notes, author: 'commissioner' });
  return { ok: true, mode: 'created_order', project_slug: projectSlug, crew_slug: crewSlug, order };
}

function extractStandupTokenFromArgs(args = {}) {
  const direct = String(args.standup_token || args.standupToken || args.token || '').trim();
  if (/^su_[a-f0-9]{24,64}$/.test(direct)) return direct;
  const rawUrl = String(args.standup_post_url || args.standupPostUrl || args.post_url || args.postUrl || direct || '').trim();
  const m = rawUrl.match(/\b(su_[a-f0-9]{24,64})\b/);
  return m ? m[1] : '';
}

function resolveWorksProjectMcpName(env, requestUrl = '') {
  const explicit = String(env.WORKS_MCP_NAME || '').trim();
  if (explicit) return explicit;
  let hostLabel = '';
  try {
    const host = String(requestUrl ? new URL(requestUrl).hostname : '').trim().toLowerCase();
    const first = host.split('.')[0] || '';
    if (first && first !== 'cc-dispatch-works' && first !== 'localhost') {
      hostLabel = first.replace(/^cc-dispatch-/, '') || first;
    }
  } catch {}
  const label = hostLabel || String(env.WORKS_LABEL || env.ORG_NAME || env.ROSTER_NAME || '').trim();
  return label ? `Works Project MCP (${label})` : 'Works Project MCP';
}

async function dispatchStandupMcpMessage(msg, env, requestUrl = '') {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: msg && msg.id !== undefined ? msg.id : null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    };
  }
  const isNotification = msg.id === undefined;
  const method = msg.method;
  const params = (msg.params && typeof msg.params === 'object') ? msg.params : {};

  if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method.startsWith('notifications/')) {
    return null;
  }
  if (method === 'ping') {
    return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result: {} };
  }
  if (method === 'initialize') {
    const requested = String(params.protocolVersion || '').trim();
    const negotiated = STANDUP_MCP_SUPPORTED_VERSIONS.has(requested) ? requested : '2025-03-26';
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: resolveWorksProjectMcpName(env, requestUrl),
          version: '1.1.0',
        },
        instructions:
          'You are the Commissioner for this Project. For follow-up reviews, call get_project_standup_context with the standup_token (su_...) ' +
          'from Turn 1 to read current docs, mandated Project guidebooks, available Works/Org guidebook templates, recent progress, work orders, open blockers, and Suggestion Box ideas. ' +
          'Call post_standup_docs whenever Project/Workstream docs are ready or revised (prior docs are preserved as .r1.md/.r2.md), ' +
          'call get_project_guidebook / upsert_project_guidebook to manage mandated Project-level guidebooks (derived from Works/Org templates; hydrated & enforced by Supers and synced read-only to Crews), ' +
          'call get_works_guidebook (source="works" or "org") / upsert_works_guidebook to browse Org/Works templates or update Works-level templates in cc-dispatch-guidebooks, ' +
          'call read_project_nexus for read-only inspection of a Project Crew\'s nexus-* repo, ' +
          'and call create_project_work_order to queue a Work Order or route a Suggestion Box idea to a Crew in this Project.',
      },
    };
  }
  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          STANDUP_GET_CONTEXT_TOOL_DEF,
          STANDUP_MCP_TOOL_DEF,
          STANDUP_CREATE_ORDER_TOOL_DEF,
          STANDUP_GET_PROJECT_GUIDEBOOK_TOOL_DEF,
          STANDUP_UPSERT_PROJECT_GUIDEBOOK_TOOL_DEF,
          STANDUP_GET_GUIDEBOOK_TOOL_DEF,
          STANDUP_UPSERT_GUIDEBOOK_TOOL_DEF,
          STANDUP_READ_NEXUS_TOOL_DEF,
        ],
      },
    };
  }
  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id: msg.id, result: { resources: [] } };
  }
  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id: msg.id, result: { prompts: [] } };
  }
  if (method === 'tools/call') {
    const toolName = String(params.name || '').trim();
    const args = (params.arguments && typeof params.arguments === 'object') ? params.arguments : {};
    const knownTools = new Set([
      'post_standup_docs',
      'get_project_standup_context',
      'create_project_work_order',
      'get_project_guidebook',
      'upsert_project_guidebook',
      'get_works_guidebook',
      'upsert_works_guidebook',
      'read_project_nexus',
    ]);
    if (!knownTools.has(toolName)) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: `Unknown tool "${toolName}". Available tools: ${Array.from(knownTools).join(', ')}` },
      };
    }
    const token = extractStandupTokenFromArgs(args);
    if (!token) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Error: Missing or invalid standup_token (expected su_... token from Turn 1).' }],
        },
      };
    }
    if (toolName === 'get_project_guidebook') {
      try {
        const session = await verifyStandupSessionOrThrow(env, token);
        const projectSlug = String(session.project_slug || '').trim().toLowerCase();
        if (!projectSlug) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Error: This Commissioner session is not bound to a Project slug yet.' }],
            },
          };
        }
        const slug = String(args.slug || '').trim();
        if (!slug) {
          const list = await listProjectGuidebooks(env, projectSlug, { includeContent: false });
          const payload = {
            ok: true,
            project_slug: projectSlug,
            slugs: (list.guidebooks || []).map((g) => g.slug),
            guidebooks: list.guidebooks || [],
          };
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            },
          };
        }
        const gb = await readProjectGuidebook(env, projectSlug, slug);
        if (!gb.ok) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `Error: ${gb.error || 'Project guidebook not found.'}` }],
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: gb.content }],
            structuredContent: gb,
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          },
        };
      }
    }
    if (toolName === 'upsert_project_guidebook') {
      try {
        const session = await verifyStandupSessionOrThrow(env, token);
        const projectSlug = String(session.project_slug || '').trim().toLowerCase();
        if (!projectSlug) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Error: This Commissioner session is not bound to a Project slug yet.' }],
            },
          };
        }
        const res = await writeProjectGuidebook(env, projectSlug, args.slug, args.content, {
          message: args.commit_message || args.message || '',
        });
        // Notify active 1:1 Crew Supers and best-effort sync read-only /workspace/.project-guidebooks/ to online Crews
        await notifyActiveProjectSuperOfStandupDocs(env, projectSlug, [res.path]).catch(() => {});
        const syncedCrews = [];
        if (env.DB) {
          try {
            const rp = await getRoadProject(env.DB, projectSlug).catch(() => null);
            const projCrews = Array.isArray(rp?.crews) ? rp.crews.map((c) => c.slug || c.crew_slug).filter(Boolean) : [];
            for (const cSlug of projCrews) {
              const syncRes = await syncCrewReposToContainer(env, cSlug, { autoClone: false }).catch(() => ({ ok: false }));
              if (syncRes?.ok) syncedCrews.push(cSlug);
            }
          } catch {}
        }
        const verb = res.created ? 'Created' : 'Updated';
        const syncNote = syncedCrews.length > 0 ? ` Synced read-only to Crew(s): ${syncedCrews.join(', ')}.` : '';
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: `${verb} mandated Project guidebook "${res.slug}" for "${projectSlug}" (${res.path}, commit ${res.shortSha || 'ok'}).${syncNote}` }],
            structuredContent: { ...res, syncedCrews },
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          },
        };
      }
    }
    if (toolName === 'get_works_guidebook') {
      try {
        await verifyStandupSessionOrThrow(env, token);
        const source = String(args.source || 'works').trim().toLowerCase() === 'org' ? 'org' : 'works';
        const slug = String(args.slug || '').trim();
        if (source === 'org') {
          if (!slug) {
            const orgList = await listOrgReferenceGuidebooks(env);
            const payload = { ok: true, source: 'org', configured: orgList.configured, repo_url: orgList.repoUrl || '', slugs: orgList.slugs || [] };
            return {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
                structuredContent: payload,
              },
            };
          }
          const orgGb = await readOrgReferenceGuidebook(env, slug);
          if (!orgGb.ok) {
            return {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                isError: true,
                content: [{ type: 'text', text: `Error: ${orgGb.error || 'Org guidebook template not found.'}` }],
              },
            };
          }
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: orgGb.content }],
              structuredContent: orgGb,
            },
          };
        }
        if (!slug) {
          const list = await listOrgGuidebookTemplateSlugs(env);
          const payload = { ok: true, source: 'works', repo_url: list.repoUrl || '', slugs: list.slugs || [] };
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            },
          };
        }
        const gb = await readWorksGuidebookTemplate(env, slug);
        if (!gb.ok) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `Error: ${gb.error || 'Guidebook not found.'}` }],
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: gb.content }],
            structuredContent: gb,
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          },
        };
      }
    }
    if (toolName === 'upsert_works_guidebook') {
      try {
        await verifyStandupSessionOrThrow(env, token);
        const res = await writeWorksGuidebookTemplate(env, args.slug, args.content, {
          message: args.commit_message || args.message || '',
        });
        const verb = res.created ? 'Created' : 'Updated';
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: `${verb} Works guidebook "${res.slug}" in ${res.repo} (${res.path}, commit ${res.shortSha || 'ok'}).` }],
            structuredContent: res,
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          },
        };
      }
    }
    if (toolName === 'read_project_nexus') {
      try {
        const res = await readStandupProjectNexus(env, token, args);
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: res.type === 'file' ? res.content : JSON.stringify(res, null, 2) }],
            structuredContent: res,
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          },
        };
      }
    }
    if (toolName === 'create_project_work_order') {
      try {
        const res = await createStandupProjectWorkOrder(env, token, args);
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: `Queued P${res.order?.priority ?? 2} Work Order for ${res.crew_slug}: "${res.order?.title || args.title}" (id: ${res.order?.id || 'created'}).` }],
            structuredContent: res,
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          },
        };
      }
    }
    if (toolName === 'get_project_standup_context') {
      try {
        const ctx = await buildProjectStandupContext(env, token, {
          includeDocContents: args.include_doc_contents !== false,
        });
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(ctx, null, 2) }],
            structuredContent: ctx,
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          },
        };
      }
    }
    const payloadObj = {};
    if (Array.isArray(args.files) && args.files.length > 0) {
      payloadObj.files = args.files;
    } else if (typeof args.bundle === 'string' && args.bundle.trim()) {
      payloadObj.bundle = args.bundle;
    } else if (typeof args.raw_bundle === 'string' && args.raw_bundle.trim()) {
      payloadObj.bundle = args.raw_bundle;
    } else {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Error: Provide either "files" (array of {path, content}) or "bundle" (super-docs-bundle string).' }],
        },
      };
    }
    if (typeof args.title === 'string' && args.title.trim()) payloadObj.title = args.title.trim();
    if (typeof args.crew_slug === 'string' && args.crew_slug.trim()) payloadObj.crew_slug = args.crew_slug.trim();

    try {
      const res = await ingestStandupDocsForSession(
        env,
        token,
        JSON.stringify(payloadObj),
        'application/json',
        { source: 'standup-mcp' }
      );
      const revText = res.revisions_archived.length
        ? ` Archived previous revision(s): ${res.revisions_archived.join(', ')}.`
        : '';
      const warnText = res.warnings.length
        ? ` Warnings: ${res.warnings.join('; ')}.`
        : '';
      const summary =
        `Saved ${res.file_paths.length} file(s) to project "${res.project_slug}" ` +
        `(post #${res.post_count}, mode: ${res.mode}). Files: ${res.file_paths.join(', ')}.${revText}${warnText}`;
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: false,
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            ok: true,
            mode: res.mode,
            project_slug: res.project_slug,
            post_count: res.post_count,
            revisions_archived: res.revisions_archived,
            file_paths: res.file_paths,
            warnings: res.warnings,
            bundle_id: res.bundle?.id || '',
            commit_sha: res.commit?.shortSha || '',
          },
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        },
      };
    }
  }

  return isNotification
    ? null
    : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } };
}

async function handleStandupMcpRequest(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: STANDUP_MCP_CORS_HEADERS });
  }
  if (request.method === 'DELETE') {
    return new Response(null, { status: 204, headers: STANDUP_MCP_CORS_HEADERS });
  }
  if (request.method === 'GET') {
    return new Response(JSON.stringify({ ok: false, error: 'Method Not Allowed: use POST with JSON-RPC 2.0 (stateless StreamableHTTP MCP).' }), {
      status: 405,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Allow: 'POST, OPTIONS, DELETE',
        ...STANDUP_MCP_CORS_HEADERS,
        ...SECURITY_HEADERS,
      },
    });
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST, OPTIONS, DELETE', ...STANDUP_MCP_CORS_HEADERS } });
  }

  let parsedBody;
  try {
    parsedBody = JSON.parse(await request.text());
  } catch {
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: invalid JSON' },
    }), {
      status: 400,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        ...STANDUP_MCP_CORS_HEADERS,
        ...SECURITY_HEADERS,
      },
    });
  }

  if (Array.isArray(parsedBody)) {
    if (parsedBody.length === 0) {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: empty batch' },
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...STANDUP_MCP_CORS_HEADERS, ...SECURITY_HEADERS },
      });
    }
    const responses = [];
    for (const item of parsedBody) {
      const r = await dispatchStandupMcpMessage(item, env, request.url);
      if (r !== null) responses.push(r);
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: STANDUP_MCP_CORS_HEADERS });
    }
    return new Response(JSON.stringify(responses), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...STANDUP_MCP_CORS_HEADERS, ...SECURITY_HEADERS },
    });
  }

  const single = await dispatchStandupMcpMessage(parsedBody, env, request.url);
  if (single === null) {
    return new Response(null, { status: 202, headers: STANDUP_MCP_CORS_HEADERS });
  }
  return new Response(JSON.stringify(single), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...STANDUP_MCP_CORS_HEADERS, ...SECURITY_HEADERS },
  });
}

async function isValidWorkerBearer(request, env, slug) {
  if (!VALID_SLUG_RE.test(slug)) return false;
  const token = extractBearerToken(request);
  if (!token || !env.MCP_BASE_SECRET) return false;
  const expected = await deriveWorkerToken(env.MCP_BASE_SECRET, slug);
  return timingSafeEqualStr(token, expected);
}

function hasBrowserAccessSession(request, env) {
  if (env.ALLOW_UNAUTHENTICATED === '1') return true;
  // When a caller sends an explicit Authorization: Bearer header, validate that token
  // rather than falling back to the CF Access Service Token's JWT assertion.
  if (request.headers.get('authorization')) return false;
  return Boolean(request.headers.get('cf-access-jwt-assertion'));
}

function isAuthorizedRequest(request, env) {
  if (env.ALLOW_UNAUTHENTICATED === '1') return true;
  if (request.headers.get('cf-access-jwt-assertion')) return true;
  if (extractBearerToken(request)) return true;
  return false;
}

async function authorizeAdmin(request, env, isMutation = false) {
  if (await isValidAdminBearer(request, env)) {
    return { ok: true, actor: 'api-admin' };
  }
  if (hasBrowserAccessSession(request, env)) {
    if (isMutation && (request.headers.get('x-requested-with') || '').toLowerCase() !== 'fetch') {
      return { ok: false, status: 403, error: 'Missing X-Requested-With: fetch header' };
    }
    return { ok: true, actor: 'dashboard-operator' };
  }
  return { ok: false, status: 403, error: 'Forbidden: Admin Bearer token or Cloudflare Access browser session required.' };
}

async function authorizeWorkerOrAdmin(request, env, slug, isMutation = false) {
  if (await isValidWorkerBearer(request, env, slug)) {
    return { ok: true, actor: `worker:${slug}` };
  }
  if (await isValidAdminBearer(request, env)) {
    return { ok: true, actor: 'api-admin' };
  }
  if (hasBrowserAccessSession(request, env)) {
    if (isMutation && (request.headers.get('x-requested-with') || '').toLowerCase() !== 'fetch') {
      return { ok: false, status: 403, error: 'Missing X-Requested-With: fetch header' };
    }
    return { ok: true, actor: 'dashboard-operator' };
  }
  return { ok: false, status: 403, error: `Forbidden: Bearer token for worker '${slug}' or admin access required.` };
}

async function parseJsonRequest(request) {
  const raw = await request.text();
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

async function fetchJsonWithTimeout(url, headers = {}, method = 'GET', body = undefined, timeoutMs = 5000) {
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    init.body = body;
  }
  const res = await fetch(url, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

export async function listWorkerTunnels(env) {
  const accountId = String(env.CF_ACCOUNT_ID || '').trim();
  const zoneId = String(env.CF_ZONE_ID || '').trim();
  const domain = cleanDomain(env.CF_DOMAIN);
  const apiToken = String(env.CF_API_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
  if (!accountId || !apiToken) {
    throw new Error('Missing required Cloudflare Worker configuration (CF_ACCOUNT_ID or CF_API_TOKEN secret).');
  }

  const cfHeaders = {
    Authorization: `Bearer ${apiToken}`,
    Accept: 'application/json',
  };
  const tunnelUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?is_deleted=false&per_page=100`;
  const dnsUrl = zoneId
    ? `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records?type=CNAME&per_page=1000`
    : '';

  const [res, dnsRes] = await Promise.all([
    fetchJsonWithTimeout(tunnelUrl, cfHeaders, 'GET', undefined, 8000),
    dnsUrl ? fetchJsonWithTimeout(dnsUrl, cfHeaders, 'GET', undefined, 6000).catch(() => null) : Promise.resolve(null),
  ]);

  if (!res.ok || !res.data?.success) {
    const cfMsg = res.data?.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
    throw new Error(`Cloudflare Tunnel API failed: ${cfMsg}`);
  }

  // Multi-Works isolation on a shared Cloudflare account:
  // When CF_ZONE_ID DNS CNAME records are readable, restrict discovery to tunnels bound to THIS Works' zone/domain.
  let zoneTunnelIds = null;
  if (dnsRes && dnsRes.ok && dnsRes.data?.success && Array.isArray(dnsRes.data.result)) {
    const ids = new Set();
    const domainSuffix = domain ? `.${domain.toLowerCase()}` : '';
    for (const rec of dnsRes.data.result) {
      const content = String(rec?.content || '').trim().toLowerCase();
      const recName = String(rec?.name || '').trim().toLowerCase();
      const m = content.match(/^([0-9a-f-]{32,40})\.cfargotunnel\.com$/i);
      if (!m) continue;
      if (!domainSuffix || recName.endsWith(domainSuffix)) {
        ids.add(m[1].toLowerCase());
      }
    }
    // Always trust a successful zone DNS response — an empty Set accurately means 0 Crew tunnels belong to THIS Works' zone.
    zoneTunnelIds = ids;
  }

  const tunnels = Array.isArray(res.data.result) ? res.data.result : [];
  const bySlug = new Map();
  for (const t of tunnels) {
    if (typeof t?.name !== 'string') continue;
    const isCc = t.name.startsWith('cc-');
    const isLegacyRw = t.name.startsWith('rw-');
    if (!isCc && !isLegacyRw) continue;
    if (RESERVED_SLUGS.has(t.name)) continue;
    const slug = t.name.slice(3);
    if (!VALID_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) continue;
    const tid = String(t.id || '').trim().toLowerCase();
    if (zoneTunnelIds && tid && !zoneTunnelIds.has(tid)) continue;
    // Prefer cc-<slug> over legacy rw-<slug> if both exist
    if (!bySlug.has(slug) || isCc) {
      bySlug.set(slug, {
        slug,
        tunnelName: t.name,
        tunnelId: t.id || '',
        tunnelStatus: t.status || 'unknown',
        createdAt: t.created_at || '',
      });
    }
  }
  return [...bySlug.values()];
}

export async function probeWorker(tunnel, env) {
  const domain = cleanDomain(env.CF_DOMAIN);
  const workerBase = `https://${tunnel.slug}.${domain}`;
  const cfHeaders = {};
  if (env.CF_ACCESS_CLIENT_ID) cfHeaders['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID;
  if (env.CF_ACCESS_CLIENT_SECRET) cfHeaders['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET;

  const fullMode = Boolean(env.MCP_BASE_SECRET);
  let authHeaders = cfHeaders;
  if (fullMode) {
    const token = await deriveWorkerToken(env.MCP_BASE_SECRET, tunnel.slug);
    authHeaders = { ...cfHeaders, Authorization: `Bearer ${token}` };
  }

  const [healthRes, orchRes, ghRes] = await Promise.allSettled([
    fetchJsonWithTimeout(`${workerBase}/health`, cfHeaders, 'GET', undefined, 4500),
    fullMode
      ? fetchJsonWithTimeout(`${workerBase}/orchestration/status`, authHeaders, 'GET', undefined, 4500)
      : Promise.resolve(null),
    fullMode
      ? fetchJsonWithTimeout(`${workerBase}/github-auth/status`, authHeaders, 'GET', undefined, 4500)
      : Promise.resolve(null),
  ]);

  const healthOk = healthRes.status === 'fulfilled'
    && healthRes.value?.ok === true
    && healthRes.value?.data?.ok === true;

  const orchData = orchRes.status === 'fulfilled' && orchRes.value?.ok ? orchRes.value.data : null;
  const ghData = ghRes.status === 'fulfilled' && ghRes.value?.ok ? ghRes.value.data : null;

  const operatorFeedback = orchData?.operatorFeedback || {
    waiting: false,
    id: '',
    question: '',
    requestedAt: '',
    requestedBy: '',
    reply: '',
    repliedAt: '',
  };

  const telemetry = orchData?.telemetry || {
    orchestrator: { name: '', model: '', effort: '', lastSentAt: '', lastSender: '' },
    claude: {
      model: '',
      effort: '',
      lastReplyAt: '',
      lastTurnStartedAt: '',
      currentTool: '',
      currentToolTarget: '',
      currentToolAt: '',
      contextLimit: 200000,
      contextUsed: 0,
      contextPct: 0,
      lastTurnTokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 },
    },
    rolling: { turns24h: 0, turns48h: 0, turns7d: 0, tokens24h: 0, tokens48h: 0, tokens7d: 0 },
    recentMessages: [],
  };

  const policy = orchData?.policy || { priority: 'P2', maxTurnsPerHour: 0, maxTokensPerHour: 0, boostUntil: '' };
  const rationing = orchData?.rationing || {
    priority: policy.priority || 'P2',
    planMode: 'normal',
    allowed: true,
    throttled: false,
    retryAfterSec: 0,
    reason: '',
    boosted: false,
    boostUntil: '',
    turns1h: 0,
    tokens1h: 0,
    effectiveMaxTurnsPerHour: 20,
    effectiveMaxTokensPerHour: 0,
    weeklyPace: null,
  };

  const superDocsRepo = cleanSuperDocsRepo(env.SUPER_DOCS_REPO);
  const docsBase = superDocsRepo ? `https://github.com/${superDocsRepo}/tree/main/crews/${encodeURIComponent(tunnel.slug)}` : '';
  const docsBlobBase = superDocsRepo ? `https://github.com/${superDocsRepo}/blob/main/crews/${encodeURIComponent(tunnel.slug)}` : '';

  const billing = orchData?.billing || {
    mode: 'interactive',
    isApiBilled: false,
    providerHost: 'claude.ai',
    defaultModel: '',
    sessionCostUsd: null,
    credentialsPresent: false,
    credentialsParked: false,
  };

  const terminal = orchData?.terminal || null;
  const claudeSettings = orchData?.claudeSettings || null;
  const workerFlavor = (orchData?.workerFlavor || terminal?.workerFlavor) === 'bare' ? 'bare' : 'corhub';
  const previewBase = domain ? `https://${tunnel.slug}-preview.${domain}` : '';
  const rawPreview = orchData?.preview || null;
  const previewFiles = Array.isArray(rawPreview?.files)
    ? rawPreview.files.map((f) => ({
        name: f.name || f.relPath || '',
        relPath: f.relPath || f.name || '',
        ext: f.ext || '',
        isDir: Boolean(f.isDir),
        size: Number(f.size || 0),
        updatedAt: f.updatedAt || '',
        url: previewBase && f.urlPath ? `${previewBase}${f.urlPath}` : '',
      }))
    : [];
  const preview = previewBase
    ? {
        url: previewBase,
        galleryUrl: `${previewBase}/__files/`,
        livePort: Number.isInteger(rawPreview?.livePort) ? rawPreview.livePort : null,
        files: previewFiles,
      }
    : null;

  return {
    slug: tunnel.slug,
    tunnelName: tunnel.tunnelName,
    tunnelStatus: tunnel.tunnelStatus,
    online: healthOk,
    fullStatusAvailable: Boolean(orchData),
    workerFlavor,
    claudeState: orchData?.state || (healthOk ? 'unknown' : 'offline'),
    claudeActivity: orchData?.claudeActivity || (healthOk ? 'unknown' : 'offline'),
    orchestrationPaused: Boolean(orchData?.orchestrationPaused),
    pausedReason: orchData?.pausedReason || '',
    pausedAt: orchData?.pausedAt || '',
    lastSessionId: orchData?.lastSessionId || '',
    lastMessage: orchData?.lastMessage || '',
    updatedAt: orchData?.updatedAt || '',
    promptMessage: orchData?.promptMessage || '',
    operatorFeedback,
    billing,
    terminal,
    preview,
    updates: orchData?.updates || null,
    claudeSettings,
    policy,
    rationing,
    telemetry,
    githubConnected: ghData ? Boolean(ghData.connected) : null,
    githubAccount: ghData?.account || '',
    urls: {
      terminal: `${workerBase}/terminal`,
      control: `${workerBase}/control`,
      githubAuth: `${workerBase}/github-auth`,
      ...(previewBase ? { preview: previewBase, previewGallery: `${previewBase}/__files/` } : {}),
      ...(docsBase ? {
        docs: docsBase,
        handoff: `${docsBlobBase}/HANDOFF.md`,
        northstar: `${docsBlobBase}/northstar.md`,
        playbookLocal: `${docsBlobBase}/PLAYBOOK_local.md`,
      } : {}),
    },
  };
}

function workerUrgencyRank(w) {
  if (!w.online) return 5;
  if (w.operatorFeedback?.waiting || w.claudeState === 'waiting_operator' || w.claudeActivity === 'waiting_permission' || w.claudeActivity === 'waiting_input' || Boolean(w.staleOrder) || (Array.isArray(w.externalWaits) && w.externalWaits.length > 0)) {
    return 0;
  }
  if (w.claudeActivity === 'working' && !w.orchestrationPaused) return 1;
  if (w.orchestrationPaused) return 2;
  if (w.claudeActivity === 'idle') return 3;
  return 4;
}

async function buildMergedRoadProjects(env, { docsSummary = null, includeArchived = false } = {}) {
  const bySlug = new Map();
  const archivedSlugs = new Set();
  if (env.DB) {
    const dbProjects = await listRoadProjects(env.DB, { includeArchived: true }).catch(() => []);
    for (const p of dbProjects) {
      if (p.status === 'archived') {
        archivedSlugs.add(p.slug);
        if (!includeArchived) continue;
      }
      bySlug.set(p.slug, {
        ...p,
        docs: [],
        source: 'road_projects',
      });
    }
    // Include any historical project slugs referenced in standup_sessions/bundles/ideas
    const legacySlugs = await listKnownProjectSlugs(env.DB).catch(() => []);
    for (const slug of legacySlugs) {
      if (!includeArchived && archivedSlugs.has(slug)) continue;
      if (!bySlug.has(slug)) {
        bySlug.set(slug, {
          slug,
          name: slug,
          brief: '',
          status: 'briefing',
          super_docs_ready: false,
          supers: [],
          crews: [],
          docs: [],
          source: 'dispatch',
        });
      }
    }
  }
  const activeDocs = docsSummary || await listFleetWorkerDocs(env, { forceFresh: false }).catch(() => ({ enabled: false, projects: {} }));
  if (activeDocs?.enabled && activeDocs.projects) {
    for (const [slug, info] of Object.entries(activeDocs.projects)) {
      if (!includeArchived && archivedSlugs.has(slug)) continue;
      const docsList = Array.isArray(info?.docs) ? info.docs : [];
      const projGuidebooks = Array.isArray(info?.guidebooks) ? info.guidebooks : [];
      const docCrews = Array.isArray(info?.crews) ? info.crews : [];
      if (bySlug.has(slug)) {
        const cur = bySlug.get(slug);
        cur.docs = docsList;
        cur.guidebooks = projGuidebooks;
        if (docsList.length > 0) cur.super_docs_ready = true;
        const existingCrewSlugs = new Set((cur.crews || []).map((c) => (typeof c === 'string' ? c : c.slug)));
        for (const cs of docCrews) {
          if (!existingCrewSlugs.has(cs)) {
            cur.crews = [...(cur.crews || []), { slug: cs, project_slug: slug, crew_type: 'roadwork', plane_name: '', status: 'active' }];
          }
        }
      } else {
        bySlug.set(slug, {
          slug,
          name: slug,
          brief: '',
          status: docsList.length > 0 ? 'active' : 'briefing',
          super_docs_ready: docsList.length > 0,
          supers: [],
          crews: docCrews.map((cs) => ({ slug: cs, project_slug: slug, crew_type: 'roadwork', plane_name: '', status: 'active' })),
          docs: docsList,
          guidebooks: projGuidebooks,
          source: 'super-docs',
        });
      }
    }
  }
  return Array.from(bySlug.values()).sort((a, b) => a.slug.localeCompare(b.slug));
}

export async function handleFleetApi(env, { forceFresh = false } = {}) {
  const domain = cleanDomain(env.CF_DOMAIN);
  const org = String(env.ORG_NAME || '').trim();
  const missing = [];
  if (!env.CF_ACCOUNT_ID) missing.push('CF_ACCOUNT_ID');
  if (!domain) missing.push('CF_DOMAIN');
  if (!env.CF_API_TOKEN) missing.push('CF_API_TOKEN');
  if (!env.CF_ACCESS_CLIENT_ID) missing.push('CF_ACCESS_CLIENT_ID');
  if (!env.CF_ACCESS_CLIENT_SECRET) missing.push('CF_ACCESS_CLIENT_SECRET');

  if (missing.length > 0) {
    return jsonResponse({
      ok: false,
      error: `Dispatch is missing required bindings/secrets: ${missing.join(', ')}. Run ./scripts/deploy-dispatch.sh to sync secrets from Google Secret Manager.`,
      missing,
      org,
      domain,
      workers: [],
    }, 503);
  }

  try {
    const hub = getHub(env);
    const emptyHubSummary = {
      orderbook: { byWorker: new Map(), totalQueued: 0, totalActive: 0 },
      ideasInboxCount: 0,
      entries: { total: 0, byKind: {} },
      retentionDays: RETENTION_DAYS,
    };
    const [tunnels, hubSummary, waitsSummary, pendingBundles, rwUsage, docsSummary, crewProjectMap, chatModeMap, openAdviceMap, reposMaps, providerMaps] = await Promise.all([
      listWorkerTunnels(env),
      hub.available ? hub.getSummary().catch(() => emptyHubSummary) : Promise.resolve(emptyHubSummary),
      env.DB ? getFleetExternalWaitsSummary(env.DB).catch(() => ({ byWorker: new Map(), totalOpen: 0 })) : Promise.resolve({ byWorker: new Map(), totalOpen: 0 }),
      env.DB ? listStagedDocBundles(env.DB, { status: 'pending', limit: 20, includeContent: false }).catch(() => []) : Promise.resolve([]),
      env.RAILWAY_API_TOKEN
        ? getFleetRailwayUsage(env, { forceFresh }).catch((err) => ({ enabled: true, error: err instanceof Error ? err.message : String(err), bySlug: {} }))
        : Promise.resolve({ enabled: false, error: '', bySlug: {} }),
      listFleetWorkerDocs(env, { forceFresh }).catch((err) => ({ enabled: false, needsToken: false, repo: '', bySlug: {}, error: err instanceof Error ? err.message : String(err) })),
      env.DB ? getCrewProjectMap(env.DB).catch(() => ({})) : Promise.resolve({}),
      env.DB ? getCrewChatModeMap(env.DB).catch(() => ({})) : Promise.resolve({}),
      env.DB ? getFleetOpenAdviceMap(env.DB).catch(() => ({})) : Promise.resolve({}),
      env.DB ? getFleetReposMaps(env.DB).catch(() => ({ byProject: {}, byCrew: {} })) : Promise.resolve({ byProject: {}, byCrew: {} }),
      env.DB ? getFleetProviderSummaryMaps(env.DB).catch(() => ({ byProject: {}, byCrew: {} })) : Promise.resolve({ byProject: {}, byCrew: {} }),
    ]);
    const obSummary = hubSummary.orderbook || emptyHubSummary.orderbook;
    const ideasInboxCount = Number(hubSummary.ideasInboxCount || 0);
    const roadProjectsRaw = await buildMergedRoadProjects(env, { docsSummary });
    const roadProjects = roadProjectsRaw.map((rp) => ({
      ...rp,
      repos: Array.isArray(reposMaps?.byProject?.[rp.slug]) ? reposMaps.byProject[rp.slug] : [],
      apiProviders: Array.isArray(providerMaps?.byProject?.[rp.slug]?.providers) ? providerMaps.byProject[rp.slug].providers : [],
      modelRoutes: providerMaps?.byProject?.[rp.slug]?.routes || { opus: { provider_slug: '', model_id: '' }, sonnet: { provider_slug: '', model_id: '' }, haiku: { provider_slug: '', model_id: '' } },
    }));
    const superDocsRepo = cleanSuperDocsRepo(env.SUPER_DOCS_REPO);
    const activeDocsRepo = docsSummary?.repo || superDocsRepo;
    const workers = await Promise.all(tunnels.map(async (t) => {
      const w = await probeWorker(t, env);
      const ob = obSummary.byWorker.get(w.slug) || { queuedCount: 0, activeCount: 0, activeOrder: null, items: [], latestProgress: null };
      const externalWaits = waitsSummary.byWorker.get(w.slug) || [];
      const staleOrder = computeStaleOrder(w, ob);
      const railway = rwUsage?.bySlug?.[w.slug] || null;
      const slugFiles = Array.isArray(docsSummary?.bySlug?.[w.slug]) ? docsSummary.bySlug[w.slug] : [];
      const rootDir = slugFiles[0]?.rootDir || 'crews';
      const docProjectSlug = slugFiles.find((f) => f && f.project)?.project || '';
      const mappedCrew = crewProjectMap[w.slug] || null;
      const projectSlug = mappedCrew?.project_slug || docProjectSlug || '';
      const nexusRepoUrl = mappedCrew?.nexus_repo_url || '';
      w.urls = {
        ...w.urls,
        secrets: `https://${w.slug}.${domain}/tooling-secrets`,
        ...(nexusRepoUrl ? { nexusRepo: nexusRepoUrl } : {}),
      };
      if (activeDocsRepo) {
        const docsBase = `https://github.com/${activeDocsRepo}/tree/main/${rootDir}/${encodeURIComponent(w.slug)}`;
        const docsBlobBase = `https://github.com/${activeDocsRepo}/blob/main/${rootDir}/${encodeURIComponent(w.slug)}`;
        w.urls = {
          ...w.urls,
          docs: docsBase,
          handoff: `${docsBlobBase}/HANDOFF.md`,
          northstar: `${docsBlobBase}/northstar.md`,
          playbookLocal: `${docsBlobBase}/PLAYBOOK_local.md`,
        };
      }
      const docs = {
        enabled: Boolean(docsSummary?.enabled),
        needsToken: Boolean(docsSummary?.needsToken),
        repo: activeDocsRepo,
        rootDir,
        files: slugFiles,
      };
      let chatMode = chatModeMap[w.slug] || {
        workerSlug: w.slug,
        mode: DEFAULT_CHAT_MODE,
        storedMode: DEFAULT_CHAT_MODE,
        expired: false,
        autoExpiresAt: '',
        autoRemainingSec: 0,
        autoAcknowledgedAt: '',
        autoAcknowledgedBy: '',
        updatedAt: '',
        updatedBy: '',
      };
      // Enforce 1-hour Auto Chat expiry fail-closed on poll: revert to Advised Chat & pause Super on container
      if (chatMode.expired && env.DB) {
        try {
          chatMode = await setCrewChatMode(env.DB, w.slug, { mode: DEFAULT_CHAT_MODE, actor: 'auto-timer-expired' });
        } catch {}
        if (w.online && !w.orchestrationPaused && env.MCP_BASE_SECRET && domain) {
          try {
            const wTok = await deriveWorkerToken(env.MCP_BASE_SECRET, w.slug);
            await fetchJsonWithTimeout(
              `https://${w.slug}.${domain}/orchestration/pause`,
              {
                'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID || '',
                'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET || '',
                Authorization: `Bearer ${wTok}`,
                'Content-Type': 'application/json',
              },
              'POST',
              JSON.stringify({ source: 'auto-chat-expired', reason: 'auto-chat-expired' }),
              4000
            );
            w.orchestrationPaused = true;
            w.pausedReason = 'auto-chat-expired';
          } catch {}
        }
      }
      const superAdvice = Array.isArray(openAdviceMap[w.slug]) ? openAdviceMap[w.slug] : [];
      const attachedRepos = Array.isArray(reposMaps?.byCrew?.[w.slug]) ? reposMaps.byCrew[w.slug] : [];
      const billingConfig = providerMaps?.byCrew?.[w.slug] || null;
      return { ...w, projectSlug, planeName: mappedCrew?.plane_name || '', nexusRepoUrl, attachedRepos, billingConfig, orderbook: ob, externalWaits, staleOrder, railway, docs, chatMode, superAdvice };
    }));
    workers.sort((a, b) => {
      const ra = workerUrgencyRank(a);
      const rb = workerUrgencyRank(b);
      if (ra !== rb) return ra - rb;
      return a.slug.localeCompare(b.slug);
    });

    const attentionCount = workers.filter((w) => w.online && workerUrgencyRank(w) === 0).length;
    const workingCount = workers.filter((w) => w.online && w.claudeActivity === 'working').length;
    const fleetRolling = workers.reduce((acc, w) => {
      const r = w.telemetry?.rolling || {};
      acc.turns24h += Number(r.turns24h || 0);
      acc.turns48h += Number(r.turns48h || 0);
      acc.turns7d += Number(r.turns7d || 0);
      acc.tokens24h += Number(r.tokens24h || 0);
      acc.tokens7d += Number(r.tokens7d || 0);
      return acc;
    }, { turns24h: 0, turns48h: 0, turns7d: 0, tokens24h: 0, tokens7d: 0 });

    // Group Claude subscription planUsage per unique Claude account (supporting multi-account Works)
    // and also keep freshest fleetClaudePlan for backward compatibility.
    let fleetClaudePlan = null;
    let fleetClaudePlanTs = 0;
    let fleetOrchPlan = null;
    let fleetOrchPlanTs = 0;
    let fleetPlanMode = 'normal';
    let fleetWeeklyPace = null;
    const fleetFableStats = { turns7d: 0, tokens7d: 0 };
    const claudeAccountMap = new Map();
    for (const w of workers) {
      if (/fable/i.test(String(w.telemetry?.claude?.model || ''))) {
        fleetFableStats.turns7d += Number(w.telemetry?.rolling?.turns7d || 0);
        fleetFableStats.tokens7d += Number(w.telemetry?.rolling?.tokens7d || 0);
      }
      const cp = w.telemetry?.claude?.planUsage;
      const isApiBilled = Boolean(w.billing?.isApiBilled);
      if (!isApiBilled && cp && (cp.fiveHourPct !== null || cp.sevenDayPct !== null || cp.fableSevenDayPct !== null)) {
        const ts = cp.updatedAt ? Date.parse(cp.updatedAt) : 1;
        if (ts >= fleetClaudePlanTs) {
          fleetClaudePlanTs = ts;
          fleetClaudePlan = cp;
          fleetPlanMode = w.rationing?.planMode || 'normal';
          fleetWeeklyPace = w.rationing?.weeklyPace || null;
        }
        const acct = w.billing?.account || {};
        const acctId = String(acct.id || acct.email || acct.label || 'claude:interactive').trim().toLowerCase();
        const acctLabel = String(acct.label || acct.email || 'Claude Sub').trim();
        let entry = claudeAccountMap.get(acctId);
        if (!entry) {
          entry = {
            id: acctId,
            label: acctLabel,
            email: String(acct.email || ''),
            orgName: String(acct.orgName || ''),
            tier: String(acct.tier || ''),
            crews: [],
            planUsage: cp,
            planMode: w.rationing?.planMode || 'normal',
            weeklyPace: w.rationing?.weeklyPace || null,
            _ts: ts,
          };
          claudeAccountMap.set(acctId, entry);
        }
        if (!entry.crews.includes(w.slug)) entry.crews.push(w.slug);
        if (ts >= entry._ts) {
          entry._ts = ts;
          entry.planUsage = cp;
          entry.planMode = w.rationing?.planMode || 'normal';
          entry.weeklyPace = w.rationing?.weeklyPace || null;
          if (acctLabel && acctLabel !== 'Claude Sub') entry.label = acctLabel;
          if (acct.tier) entry.tier = String(acct.tier);
          if (acct.email) entry.email = String(acct.email);
        }
      }
      const op = w.telemetry?.orchestrator?.planUsage;
      if (op && (op.fiveHourPct !== null || op.sevenDayPct !== null)) {
        const ts = op.updatedAt ? Date.parse(op.updatedAt) : 1;
        if (ts >= fleetOrchPlanTs) {
          fleetOrchPlanTs = ts;
          fleetOrchPlan = { name: w.telemetry?.orchestrator?.name || 'Codex', ...op };
        }
      }
    }
    const claudeAccounts = Array.from(claudeAccountMap.values())
      .map(({ _ts, ...rest }) => rest)
      .sort((a, b) => a.label.localeCompare(b.label));

    return jsonResponse({
      ok: true,
      org,
      works: org,
      roster: org,
      domain,
      superDocsRepo: activeDocsRepo,
      mode: env.MCP_BASE_SECRET ? 'full' : 'lite',
      checkedAt: new Date().toISOString(),
      onlineCount: workers.filter((w) => w.online).length,
      totalCount: workers.length,
      attentionCount,
      workingCount,
      fleetRolling,
      fleetOrderbook: {
        enabled: Boolean(hub.available),
        backend: hub.mode,
        totalQueued: obSummary.totalQueued,
        totalActive: obSummary.totalActive,
        retentionDays: hubSummary.retentionDays || RETENTION_DAYS,
      },
      suggestionBox: {
        enabled: Boolean(hub.available),
        backend: hub.mode,
        inboxCount: ideasInboxCount,
      },
      hippocampus: {
        enabled: hub.mode === 'hippocampus',
        url: hub.url || '',
        namespace: hub.namespace || 'default',
        entriesCount: Number(hubSummary.entries?.total || 0),
        entriesByKind: hubSummary.entries?.byKind || {},
      },
      guidebookTemplates: {
        enabled: Boolean(docsSummary?.enabled),
        tokenConfigured: Boolean(String(env.GUIDEBOOK_TEMPLATES_TOKEN || '').trim()),
        endpointUrl: domain ? `https://cc-dispatch-works.${domain}/api/guidebook-templates` : '',
        count: Array.isArray(docsSummary?.guidebooks) ? docsSummary.guidebooks.length : 0,
        items: Array.isArray(docsSummary?.guidebooks) ? docsSummary.guidebooks : [],
      },
      sharedPlaybook: docsSummary?.sharedPlaybook || null,
      fleetPlan: {
        claude: fleetClaudePlan,
        claudeAccounts,
        planMode: fleetPlanMode,
        weeklyPace: fleetWeeklyPace,
        fableStats: fleetFableStats,
        orchestrator: fleetOrchPlan,
      },
      fleetRailway: rwUsage?.enabled
        ? {
            enabled: true,
            workspaceName: rwUsage.workspaceName || '',
            workerProjectCount: rwUsage.workerProjectCount || 0,
            currentUsd: rwUsage.currentUsd ?? null,
            estimatedUsd: rwUsage.estimatedUsd ?? null,
            breakdown: rwUsage.breakdown || null,
            estimatedBreakdown: rwUsage.estimatedBreakdown || null,
            fetchedAt: rwUsage.fetchedAt || '',
            error: rwUsage.error || '',
          }
        : { enabled: false },
      provisioning: {
        enabled: Boolean(env.RAILWAY_API_TOKEN && env.CF_ZONE_ID && env.MCP_BASE_SECRET),
        defaultImage: defaultWorkerImage(env),
        nexusAutoCreateEnabled: hasGitHubAdminToken(env),
        githubOwner: resolveGitHubOwner(env),
      },
      stagedBundles: {
        pendingCount: Array.isArray(pendingBundles) ? pendingBundles.length : 0,
        items: Array.isArray(pendingBundles) ? pendingBundles : [],
      },
      roadProjects,
      workers,
    });
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      org,
      domain,
      workers: [],
    }, 502);
  }
}

export async function handleWorkerAction(request, env, slug, action) {
  if ((request.headers.get('x-requested-with') || '').toLowerCase() !== 'fetch') {
    return jsonResponse({ ok: false, error: 'Missing X-Requested-With: fetch header' }, 403);
  }
  if (!VALID_SLUG_RE.test(slug)) {
    return jsonResponse({ ok: false, error: 'Invalid worker slug' }, 400);
  }
  if (!env.MCP_BASE_SECRET) {
    return jsonResponse({ ok: false, error: 'Worker actions require Full Live Status mode (MCP_BASE_SECRET).' }, 501);
  }

  let bodyObj = {};
  try {
    const raw = await request.text();
    if (raw.trim()) bodyObj = JSON.parse(raw);
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400);
  }

  const domain = cleanDomain(env.CF_DOMAIN);
  const token = await deriveWorkerToken(env.MCP_BASE_SECRET, slug);
  const endpoint = action === 'feedback-reply'
    ? `https://${slug}.${domain}/orchestration/feedback-reply`
    : (action === 'policy'
        ? `https://${slug}.${domain}/orchestration/policy`
        : (action === 'prompt'
            ? `https://${slug}.${domain}/terminal/prompt`
            : (action === 'launch'
                ? `https://${slug}.${domain}/terminal/launch`
                : `https://${slug}.${domain}/orchestration/${action}`)));

  let payload = { source: 'fleet-dashboard' };
  if (action === 'feedback-reply') {
    payload = {
      reply: typeof bodyObj.reply === 'string' ? bodyObj.reply : '',
      approve: Boolean(bodyObj.approve),
      repliedBy: 'fleet-dashboard',
    };
  } else if (action === 'policy') {
    payload = {
      priority: bodyObj.priority,
      maxTurnsPerHour: bodyObj.maxTurnsPerHour,
      maxTokensPerHour: bodyObj.maxTokensPerHour,
      boostMinutes: bodyObj.boostMinutes,
      clearBoost: Boolean(bodyObj.clearBoost),
    };
  } else if (action === 'prompt') {
    payload = {
      prompt: typeof bodyObj.prompt === 'string' ? bodyObj.prompt : '',
      preserveSuper: bodyObj.preserveSuper === true,
      force: Boolean(bodyObj.force),
    };
  } else if (action === 'launch') {
    payload = {
      mode: typeof bodyObj.mode === 'string' ? bodyObj.mode : 'auto',
      resumeSessionId: typeof bodyObj.resumeSessionId === 'string' ? bodyObj.resumeSessionId : '',
    };
  }

  const res = await fetchJsonWithTimeout(
    endpoint,
    {
      'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID || '',
      'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET || '',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    'POST',
    JSON.stringify(payload),
    6000
  );

  if (!res.ok) {
    return jsonResponse({
      ok: false,
      error: res.data?.error || `Worker '${slug}' returned HTTP ${res.status}`,
    }, res.status || 502);
  }
  if (action === 'pause' && env.DB) {
    try {
      const currentMode = await getCrewChatMode(env.DB, slug);
      if (currentMode.storedMode === 'auto' || currentMode.mode === 'auto') {
        await setCrewChatMode(env.DB, slug, { mode: DEFAULT_CHAT_MODE, actor: 'human-barge' });
      }
    } catch {}
  } else if (action === 'resume' && env.DB) {
    try {
      await setCrewChatMode(env.DB, slug, { mode: 'auto', acknowledged: true, actor: 'dashboard-operator' });
    } catch {}
  }
  return jsonResponse({ ok: true, ...res.data });
}

async function collectWorksCrewSlugs(env, extraSlugs = []) {
  const slugSet = new Set();
  for (const s of (Array.isArray(extraSlugs) ? extraSlugs : [])) {
    const clean = String(s || '').trim().toLowerCase();
    if (clean) slugSet.add(clean);
  }
  try {
    const discovered = await discoverWorkers(env);
    for (const w of (Array.isArray(discovered) ? discovered : [])) {
      if (w?.slug) slugSet.add(String(w.slug).trim().toLowerCase());
    }
  } catch {}
  if (env.DB) {
    try {
      const projects = await listRoadProjects(env.DB);
      for (const p of (Array.isArray(projects) ? projects : [])) {
        for (const c of (Array.isArray(p?.crews) ? p.crews : [])) {
          const s = String(c?.slug || c?.crew_slug || '').trim().toLowerCase();
          if (s) slugSet.add(s);
        }
      }
    } catch {}
  }
  return Array.from(slugSet).sort();
}

async function runWorksAccessSync(env, request, extraSlugs = []) {
  const members = await listWorksAccessMembers(env.DB);
  const crewSlugs = await collectWorksCrewSlugs(env, extraSlugs);
  const reqUrl = new URL(request.url);
  const domain = cleanDomain(env.CF_DOMAIN || '');
  const hostnames = buildWorksHostnames({
    dashboardHost: reqUrl.host,
    domain,
    crewSlugs,
  });
  const cfSync = await syncWorksCloudflareAccess(env, {
    worksLabel: String(env.ROSTER_NAME || env.ORG_NAME || '').trim(),
    dashboardHost: reqUrl.host,
    domain,
    crewSlugs,
    members,
  });
  return { members, hostnames, cfSync };
}

export async function handleProvisionWorker(request, env) {
  const missing = [];
  if (!env.CF_ACCOUNT_ID) missing.push('CF_ACCOUNT_ID');
  if (!env.CF_ZONE_ID) missing.push('CF_ZONE_ID');
  if (!env.CF_API_TOKEN) missing.push('CF_API_TOKEN');
  if (!env.CF_DOMAIN) missing.push('CF_DOMAIN');
  if (!env.MCP_BASE_SECRET) missing.push('MCP_BASE_SECRET');
  if (!env.RAILWAY_API_TOKEN) missing.push('RAILWAY_API_TOKEN');
  if (missing.length) {
    return jsonResponse({
      ok: false,
      error: `Crew provisioning requires: ${missing.join(', ')}. Re-run ./scripts/deploy-dispatch.sh to sync secrets.`,
    }, 503);
  }

  let body;
  try {
    body = await parseJsonRequest(request);
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400);
  }

  const slug = String(body.slug || body.worker_slug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
    return jsonResponse({
      ok: false,
      error: 'Invalid crew slug. Use lowercase letters, digits, and hyphens (e.g. my-app).',
    }, 400);
  }

  const projectSlug = String(body.project_slug || body.projectSlug || '').trim().toLowerCase();
  const planeName = String(body.plane_name || body.planeName || '').trim();
  if (env.DB) {
    if (!VALID_SLUG_RE.test(projectSlug)) {
      return jsonResponse({
        ok: false,
        error: 'A Road Project (project_slug) is required to provision a Crew. Create one via + Project or 🏛️ + Commissioner first.',
      }, 400);
    }
    let existingProj = await getRoadProject(env.DB, projectSlug).catch(() => null);
    if (!existingProj) {
      // Allow known projects from super-docs / standup_sessions to auto-sync into road_projects on first crew provision
      const known = await buildMergedRoadProjects(env).catch(() => []);
      const found = known.find((p) => p.slug === projectSlug);
      if (found) {
        existingProj = await upsertRoadProject(env.DB, {
          slug: projectSlug,
          name: found.name || projectSlug,
          brief: found.brief || '',
          status: found.status || 'active',
          superDocsReady: Boolean(found.super_docs_ready),
        });
      }
    }
    if (!existingProj) {
      return jsonResponse({
        ok: false,
        error: `Road Project "${projectSlug}" was not found. Select an existing Road Project or create it via + Project or 🏛️ + Commissioner first.`,
      }, 400);
    }
  }

  const rawFlavor = String(body.crewType || body.busType || body.workerFlavor || 'roadwork').trim().toLowerCase();
  if (!['roadwork', 'corhub', 'coach', 'utility', 'solo', 'bare', 'express'].includes(rawFlavor)) {
    return jsonResponse({ ok: false, error: 'crewType / workerFlavor must be roadwork (corhub) or utility (bare).' }, 400);
  }
  const workerFlavor = (rawFlavor === 'bare' || rawFlavor === 'utility' || rawFlavor === 'solo' || rawFlavor === 'express') ? 'bare' : 'corhub';
  const crewType = workerFlavor === 'bare' ? 'utility' : 'roadwork';

  const billingMode = String(body.billingMode || 'interactive').trim().toLowerCase();
  if (!['interactive', 'broker', 'anthropic-api', 'openrouter'].includes(billingMode)) {
    return jsonResponse({ ok: false, error: 'billingMode must be interactive, broker, anthropic-api, or openrouter.' }, 400);
  }

  const apiKey = String(body.apiKey || '').trim();
  if ((billingMode === 'anthropic-api' || billingMode === 'openrouter') && !apiKey) {
    return jsonResponse({ ok: false, error: `API key is required for ${billingMode} billing mode.` }, 400);
  }

  const model = String(body.model || '').trim();
  const image = String(body.image || '').trim() || defaultWorkerImage(env);
  const createNexusRepo = body.createNexusRepo !== false;
  const initialWorkTitle = String(body.initialWorkTitle || '').trim();
  const initialWorkDetails = String(body.initialWorkDetails || '').trim();
  const priorityNum = Number.isFinite(Number(body.priority)) ? Math.max(0, Math.min(3, Math.round(Number(body.priority)))) : 2;
  const domain = cleanDomain(env.CF_DOMAIN);

  try {
    let nexusRepo = null;
    if (createNexusRepo) {
      try {
        nexusRepo = await ensureNexusRepo(env, slug, { projectSlug });
      } catch (nxErr) {
        nexusRepo = {
          ok: false,
          skipped: false,
          error: nxErr instanceof Error ? nxErr.message : String(nxErr),
        };
      }
    }
    const nexusRepoUrl = nexusRepo?.ok && nexusRepo.htmlUrl ? nexusRepo.htmlUrl : '';
    const guidebookTemplatesUrl = await discoverWorksGuidebookTemplatesRepo(env).catch(() => '');

    const tunnel = await provisionCloudflareTunnel(env, slug);
    const workerToken = await deriveWorkerToken(env.MCP_BASE_SECRET, slug);
    const railway = await provisionRailwayWorker(env, {
      slug,
      tunnelToken: tunnel.tunnelToken,
      workerToken,
      workerFlavor,
      billingMode,
      guidebookTemplatesUrl,
      apiKey,
      model,
      image,
      nexusRepoUrl,
    });

    let initialOrder = null;
    const attachedRepos = [];
    if (env.DB && projectSlug) {
      await assignCrewToRoadProject(env.DB, {
        crewSlug: slug,
        projectSlug,
        crewType,
        planeName,
        nexusRepoUrl,
      });
      if (billingMode === 'broker') {
        await upsertCrewBillingConfig(env.DB, { crewSlug: slug, mode: 'broker' }).catch(() => {});
      }
      if (Array.isArray(body.repoAttachments)) {
        for (const att of body.repoAttachments) {
          if (!att || typeof att !== 'object' || !att.repoId) continue;
          const role = String(att.role || '').trim().toLowerCase();
          if (role !== 'target' && role !== 'reference') continue;
          try {
            const seat = await upsertCrewRepoSeat(env.DB, {
              crewSlug: slug,
              repoId: att.repoId,
              role,
              mountDir: att.mountDir || '',
              scopePaths: att.scopePaths || '',
              branchPrefix: att.branchPrefix || '',
            });
            attachedRepos.push(seat);
          } catch {}
        }
      }
    }
    const provisionHub = getHub(env);
    if (initialWorkTitle && provisionHub.available) {
      const created = await provisionHub.createWorkOrder({
        worker_slug: slug,
        title: initialWorkTitle,
        priority: priorityNum,
        payload: initialWorkDetails ? { notes: initialWorkDetails } : {},
      });
      initialOrder = created?.order || null;
    }

    const workerBase = `https://${slug}.${domain}`;
    const previewBase = `https://${slug}-preview.${domain}`;
    // Best-effort: if this Works has native Access members configured, add the new Crew's hostnames immediately
    let accessSync = null;
    if (env.DB) {
      try {
        const members = await listWorksAccessMembers(env.DB);
        if (members.length > 0) {
          accessSync = await runWorksAccessSync(env, request, [slug]);
        }
      } catch {}
    }
    return jsonResponse({
      ok: true,
      slug,
      project_slug: projectSlug,
      crewType,
      workerFlavor,
      billingMode,
      ...(accessSync ? { accessSync } : {}),
      urls: {
        terminal: `${workerBase}/terminal`,
        control: `${workerBase}/control`,
        githubAuth: `${workerBase}/github-auth`,
        preview: previewBase,
        railway: railway.projectUrl,
        ...(nexusRepoUrl ? { nexusRepo: nexusRepoUrl } : {}),
      },
      nexusRepo,
      attachedRepos,
      tunnel: {
        id: tunnel.tunnelId,
        name: tunnel.tunnelName,
        hostname: tunnel.hostname,
        previewHostname: tunnel.previewHostname,
        existed: tunnel.existed,
      },
      railway: {
        projectId: railway.projectId,
        serviceId: railway.serviceId,
        image: railway.image,
        deploymentId: railway.deploymentId,
        existed: railway.existed,
      },
      initialOrder,
    }, 201);
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }, 502);
  }
}

function resolveRepoVaultSecret(env) {
  return String(env?.REPO_VAULT_KEY || env?.MCP_BASE_SECRET || '').trim();
}

/**
 * Push decrypted Project FGTs + URL-scoped git credential config + auto-clone instructions
 * over the private Cloudflare Tunnel to a Crew container's `/repos/sync` endpoint.
 * Never throws fatally if the Crew is offline/booting; records per-seat sync state in D1.
 */
async function syncCrewReposToContainer(
  env,
  crewSlug,
  { repoIds = null, revoke = [], autoClone = true } = {}
) {
  const domain = cleanDomain(env.CF_DOMAIN);
  if (!domain || !env.MCP_BASE_SECRET) {
    return { ok: false, skipped: true, error: 'CF_DOMAIN or MCP_BASE_SECRET not configured on Works.' };
  }
  const vaultSecret = resolveRepoVaultSecret(env);
  const allSeats = env.DB ? await listCrewRepos(env.DB, crewSlug, { includeEncrypted: true }) : [];
  let nexusRepoUrl = '';
  let projectSlug = '';
  let projectTargetOrg = '';
  let projectTargetOrgTokenEnc = '';
  if (env.DB) {
    try {
      const crewMap = await getCrewProjectMap(env.DB);
      const crewInfo = crewMap?.[String(crewSlug || '').trim().toLowerCase()] || null;
      nexusRepoUrl = crewInfo?.nexus_repo_url || '';
      projectSlug = crewInfo?.project_slug || '';
      if (projectSlug) {
        const projRow = await getRoadProject(env.DB, projectSlug, { includeEncrypted: true }).catch(() => null);
        projectTargetOrg = String(projRow?.target_gh_org || '').trim().toLowerCase();
        projectTargetOrgTokenEnc = projRow?._targetGhTokenEnc || '';
      }
    } catch {}
  }
  const targetSeats = Array.isArray(repoIds)
    ? allSeats.filter((s) => repoIds.includes(s.repo_id))
    : allSeats;

  const payloadRepos = [];
  for (const seat of targetSeats) {
    let encTok = seat.role === 'reference'
      ? (seat._roTokenEnc || seat._rwTokenEnc || '')
      : (seat._rwTokenEnc || '');
    // Fallback for Target seats: if no per-repo R/W FGT is stored, inherit Project's Target Org token when owner matches
    if (!encTok && seat.role === 'target' && projectTargetOrgTokenEnc && projectTargetOrg && String(seat.owner || '').toLowerCase() === projectTargetOrg) {
      encTok = projectTargetOrgTokenEnc;
    }
    let plainToken = '';
    if (encTok && vaultSecret) {
      try {
        plainToken = await decryptVaultToken(vaultSecret, encTok);
      } catch {
        plainToken = '';
      }
    }
    payloadRepos.push({
      repoId: seat.repo_id,
      fullName: seat.full_name,
      cloneUrl: seat.clone_url,
      htmlUrl: seat.html_url,
      role: seat.role,
      mountDir: seat.mount_dir,
      defaultBranch: seat.default_branch,
      scopePaths: seat.scope_paths,
      branchPrefix: seat.branch_prefix,
      secretKey: seat.secret_key,
      token: plainToken,
      clearToken: !plainToken,
    });
  }

  const revokeEntries = (Array.isArray(revoke) ? revoke : []).map((r) => ({
    fullName: r.fullName || r.full_name || '',
    cloneUrl: r.cloneUrl || r.clone_url || '',
    htmlUrl: r.htmlUrl || r.html_url || '',
    secretKey: r.secretKey || r.secret_key || '',
  })).filter((r) => r.fullName || r.secretKey);

  // Curated read-only delivery of mandated Project-level guidebooks (Option B):
  // Worker fetches membrane-pure projects/<project>/guidebooks/*.md and pushes content read-only
  // into /workspace/.project-guidebooks/ — Crew never receives super-docs or Works/Org repo git tokens.
  let projectGuidebooks = [];
  if (projectSlug) {
    const pgRes = await listProjectGuidebooks(env, projectSlug, { includeContent: true }).catch(() => ({ ok: false, guidebooks: [] }));
    if (pgRes?.ok && Array.isArray(pgRes.guidebooks)) {
      projectGuidebooks = pgRes.guidebooks
        .filter((g) => g?.slug && typeof g.content === 'string' && g.content.trim())
        .map((g) => ({ slug: g.slug, content: g.content }));
    }
  }
  if (payloadRepos.length === 0 && revokeEntries.length === 0 && projectGuidebooks.length === 0) {
    return { ok: true, results: [], revokedCount: 0, projectGuidebooksCount: 0 };
  }

  const workerToken = await deriveWorkerToken(env.MCP_BASE_SECRET, crewSlug);
  const url = `https://${crewSlug}.${domain}/repos/sync`;
  const res = await fetchJsonWithTimeout(
    url,
    {
      'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID || '',
      'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET || '',
      Authorization: `Bearer ${workerToken}`,
      'Content-Type': 'application/json',
    },
    'POST',
    JSON.stringify({ repos: payloadRepos, revoke: revokeEntries, autoClone, nexusRepoUrl, projectGuidebooks }),
    25000
  );

  if (!res.ok) {
    const errMsg = res.data?.error || (res.status ? `Crew returned HTTP ${res.status}` : 'Crew unreachable / offline');
    if (env.DB) {
      for (const s of targetSeats) {
        await recordCrewRepoSyncResult(env.DB, {
          crewSlug,
          repoId: s.repo_id,
          status: res.status ? 'sync_failed' : 'pending_offline',
          error: errMsg,
        }).catch(() => {});
      }
    }
    return { ok: false, offline: !res.status, status: res.status || 0, error: errMsg };
  }

  const results = Array.isArray(res.data?.results) ? res.data.results : [];
  if (env.DB) {
    for (const r of results) {
      if (!r?.repoId) continue;
      await recordCrewRepoSyncResult(env.DB, {
        crewSlug,
        repoId: r.repoId,
        status: r.status || 'synced',
        error: r.error || '',
      }).catch(() => {});
    }
  }
  return {
    ok: true,
    results,
    revokedCount: Number(res.data?.revokedCount || revokeEntries.length),
  };
}

/**
 * Push zero-secret Broker billing mode (`claude-sub` vs `broker`) to a Crew container's `/billing/sync`.
 * Never transmits any upstream provider API key to the container.
 */
async function syncCrewBillingToContainer(env, crewSlug, mode) {
  const domain = cleanDomain(env.CF_DOMAIN);
  if (!domain || !env.MCP_BASE_SECRET) {
    return { ok: false, skipped: true, error: 'CF_DOMAIN or MCP_BASE_SECRET not configured on Works.' };
  }
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  const workerToken = await deriveWorkerToken(env.MCP_BASE_SECRET, cleanCrew);
  const brokerBaseUrl = `https://cc-dispatch-works.${domain}/api/llm/${cleanCrew}`;
  const res = await fetchJsonWithTimeout(
    `https://${cleanCrew}.${domain}/billing/sync`,
    {
      'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID || '',
      'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET || '',
      Authorization: `Bearer ${workerToken}`,
      'Content-Type': 'application/json',
    },
    'POST',
    JSON.stringify({ mode, brokerBaseUrl }),
    15000
  );
  if (!res.ok) {
    return { ok: false, offline: !res.status, status: res.status || 0, error: res.data?.error || 'Crew unreachable / offline' };
  }
  return { ok: true, mode, note: res.data?.note || '' };
}

/**
 * Anthropic-compatible LLM Broker Proxy (`POST /api/llm/:crewSlug/*`).
 * Authenticates the Crew with its deterministic per-crew Bearer/x-api-key token (ignoring CF Access),
 * resolves the 3-tier route (opus/sonnet/haiku) from Crew override -> Project default, decrypts the
 * Project's provider API key in memory, rewrites `body.model` if mapped, and streams the upstream response.
 */
async function handleCrewLlmBrokerProxy(request, env, crewSlug, subPath) {
  if (!env.DB || !env.MCP_BASE_SECRET) {
    return jsonResponse({ type: 'error', error: { type: 'api_error', message: 'LLM Broker is not configured on Works.' } }, 503);
  }
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  const authHeader = request.headers.get('Authorization') || '';
  const bearerTok = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const xApiKeyTok = (request.headers.get('x-api-key') || '').trim();
  const presentedTok = bearerTok || xApiKeyTok;
  const expectedTok = await deriveWorkerToken(env.MCP_BASE_SECRET, cleanCrew);
  if (!presentedTok || !(await timingSafeEqualStr(presentedTok, expectedTok))) {
    return jsonResponse({ type: 'error', error: { type: 'authentication_error', message: 'Invalid crew broker token.' } }, 401);
  }

  let rawBodyText = '';
  let parsedBody = null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    rawBodyText = await request.text();
    if (rawBodyText.trim()) {
      try {
        parsedBody = JSON.parse(rawBodyText);
      } catch {
        return jsonResponse({ type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON request body.' } }, 400);
      }
    }
  }

  const requestedModel = String(parsedBody?.model || '').trim();
  const aigAccountId = String(env.CF_ACCOUNT_ID || '').trim();
  const aigGatewayId = String(env.CF_AI_GATEWAY_ID || '').trim();
  const aigToken = String(env.CF_AIG_TOKEN || env.CF_API_TOKEN || '').trim();
  if (!aigAccountId || !aigGatewayId || !aigToken) {
    return jsonResponse({
      type: 'error',
      error: {
        type: 'api_error',
        message: 'Cloudflare AI Gateway (CF_ACCOUNT_ID / CF_AI_GATEWAY_ID / CF_AIG_TOKEN or CF_API_TOKEN) is not configured on this Works.',
      },
    }, 503);
  }

  const route = await resolveCrewLlmRoute(env.DB, cleanCrew, requestedModel);
  let outgoingBody = rawBodyText;
  const resolvedTier = route.ok ? route.tier : (requestedModel.toLowerCase().includes('haiku') ? 'haiku' : requestedModel.toLowerCase().includes('opus') ? 'opus' : 'sonnet');
  const resolvedModel = (route.ok && route.upstreamModel) ? route.upstreamModel : requestedModel;
  if (parsedBody && typeof parsedBody === 'object' && route.ok && route.upstreamModel && route.upstreamModel !== requestedModel) {
    parsedBody.model = route.upstreamModel;
    outgoingBody = JSON.stringify(parsedBody);
  }

  const cleanSubPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
  const aigProvider = (route.ok && route.provider?.provider_slug && route.provider.provider_slug !== 'cf-aig-byok')
    ? route.provider.provider_slug
    : 'anthropic';
  const resolvedProviderSlug = aigProvider;
  const upstreamUrl = `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(aigAccountId)}/${encodeURIComponent(aigGatewayId)}/${encodeURIComponent(aigProvider)}${cleanSubPath}`;

  const upstreamHeaders = new Headers();
  for (const hName of ['content-type', 'accept', 'anthropic-version', 'anthropic-beta', 'anthropic-dangerous-direct-browser-access']) {
    const val = request.headers.get(hName);
    if (val) upstreamHeaders.set(hName, val);
  }
  if (!upstreamHeaders.has('content-type') && outgoingBody) {
    upstreamHeaders.set('content-type', 'application/json');
  }
  if (!upstreamHeaders.has('anthropic-version')) {
    upstreamHeaders.set('anthropic-version', '2023-06-01');
  }
  // Exclusively Cloudflare AI Gateway BYOK: Cloudflare injects the stored provider key at the edge
  upstreamHeaders.set('cf-aig-authorization', `Bearer ${aigToken}`);
  upstreamHeaders.set('cf-aig-metadata', JSON.stringify({
    works: String(env.ROSTER_NAME || env.ORG_NAME || '').trim(),
    project: String(route.projectSlug || '').trim(),
    crew: cleanCrew,
    tier: resolvedTier,
  }));

  const upstreamRes = await fetch(upstreamUrl, {
    method: request.method,
    headers: upstreamHeaders,
    body: (request.method === 'GET' || request.method === 'HEAD') ? undefined : outgoingBody,
  });

  const respHeaders = new Headers();
  for (const hName of ['content-type', 'cache-control', 'request-id', 'anthropic-ratelimit-requests-remaining', 'anthropic-ratelimit-tokens-remaining', 'retry-after']) {
    const val = upstreamRes.headers.get(hName);
    if (val) respHeaders.set(hName, val);
  }
  respHeaders.set('x-cc-broker-provider', resolvedProviderSlug);
  respHeaders.set('x-cc-broker-tier', resolvedTier);
  respHeaders.set('x-cc-broker-model', resolvedModel);
  respHeaders.set('x-cc-broker-gateway', aigGatewayId);

  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    headers: respHeaders,
  });
}

function renderStandupImportHtml(env) {
  const org = String(env.SCL_ORG || env.ORG_NAME || '').trim();
  const domain = cleanDomain(env.CF_DOMAIN);
  const docsRepo = cleanSuperDocsRepo(env.SUPER_DOCS_REPO);
  const directCommitEnabled = canWriteSuperDocs(env);
  const modePill = directCommitEnabled
    ? `<span class="badge imported">🚀 Direct Commit → ${escapeHtml(docsRepo)}</span>`
    : `<span class="badge pending">📥 D1 Staging (pull via super-docs.sh)</span>`;
  const primaryLabel = directCommitEnabled ? '🚀 Save Directly to super-docs' : '📥 Stage Bundle for Super';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Stand-Up Import — CC Dispatch Works${org ? ` (${escapeHtml(org)})` : ''}</title>
  <style>
    :root {
      --bg: #0b1020; --panel: #121a30; --panel2: #0f162a; --border: #233055;
      --text: #e6ecf8; --muted: #93a4c7; --accent: #38bdf8; --accent2: #0ea5e9;
      --ok: #22c55e; --warn: #f59e0b; --err: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg); color: var(--text); -webkit-font-smoothing: antialiased;
      padding: max(14px, env(safe-area-inset-top)) 14px max(28px, env(safe-area-inset-bottom)) 14px;
    }
    .wrap { max-width: 720px; margin: 0 auto; }
    .topbar { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 14px; }
    .topbar h1 { margin: 0; font-size: 19px; display: flex; align-items: center; gap: 8px; }
    .back { color: var(--accent); text-decoration: none; font-size: 14px; font-weight: 600; padding: 8px 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--panel); }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 14px; margin-bottom: 14px; }
    .lead { margin: 0 0 12px 0; font-size: 14px; color: var(--muted); line-height: 1.45; }
    .lead strong { color: var(--text); }
    .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 12px; }
    button, .btn-link {
      appearance: none; border: 1px solid var(--border); border-radius: 12px;
      background: #1a2544; color: var(--text); font-size: 15px; font-weight: 600;
      padding: 13px 14px; cursor: pointer; min-height: 48px; text-align: center;
      text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    }
    button.primary { background: linear-gradient(180deg, var(--accent), var(--accent2)); color: #051320; border-color: transparent; width: 100%; font-size: 16px; min-height: 52px; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button.danger { background: rgba(239,68,68,.12); border-color: rgba(239,68,68,.4); color: #fca5a5; min-height: 36px; padding: 6px 11px; font-size: 13px; }
    textarea {
      width: 100%; min-height: 190px; border-radius: 12px; border: 1px solid var(--border);
      background: var(--panel2); color: var(--text); padding: 12px; font-size: 13px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; line-height: 1.45; resize: vertical;
    }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 12px 0; }
    @media (max-width: 520px) { .grid2 { grid-template-columns: 1fr; } }
    label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; font-weight: 600; }
    input[type="text"] {
      width: 100%; border-radius: 10px; border: 1px solid var(--border); background: var(--panel2);
      color: var(--text); padding: 11px 12px; font-size: 15px; min-height: 44px;
    }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0; }
    .chip { font-size: 12px; padding: 5px 9px; border-radius: 999px; background: rgba(34,197,94,.13); border: 1px solid rgba(34,197,94,.35); color: #86efac; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .chip.bad { background: rgba(239,68,68,.13); border-color: rgba(239,68,68,.4); color: #fca5a5; }
    .chip.warn { background: rgba(245,158,11,.13); border-color: rgba(245,158,11,.4); color: #fcd34d; }
    .status { display: none; border-radius: 10px; padding: 11px 12px; margin-top: 10px; font-size: 14px; line-height: 1.4; }
    .status.show { display: block; }
    .status.ok { background: rgba(34,197,94,.14); border: 1px solid rgba(34,197,94,.4); color: #bbf7d0; }
    .status.err { background: rgba(239,68,68,.14); border: 1px solid rgba(239,68,68,.45); color: #fecaca; }
    .status.warn { background: rgba(245,158,11,.14); border: 1px solid rgba(245,158,11,.45); color: #fde68a; }
    .bundle-item { border: 1px solid var(--border); border-radius: 12px; padding: 12px; background: var(--panel2); margin-bottom: 10px; }
    .bundle-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
    .bundle-title { font-size: 14px; font-weight: 600; }
    .bundle-meta { font-size: 12px; color: var(--muted); margin-top: 3px; }
    .cmd { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; background: #070b16; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; color: #7dd3fc; margin-top: 8px; overflow-x: auto; }
    .badge { font-size: 11px; font-weight: 700; text-transform: uppercase; padding: 3px 8px; border-radius: 999px; }
    .badge.pending { background: rgba(245,158,11,.18); color: #fcd34d; }
    .badge.imported { background: rgba(34,197,94,.18); color: #86efac; }
    .badge.discarded { background: rgba(148,163,184,.18); color: #cbd5e1; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <h1>🎙️ Stand-Up Import</h1>
      <a class="back" href="/">← Dispatch</a>
    </div>

    <div class="card">
      <div style="margin-bottom:10px">${modePill}</div>
      <p class="lead">
        Finished a <strong>Gemini Live</strong> stand-up on your phone? Type <strong><code>generate bundle</code></strong> in Gemini, tap <strong>Copy</strong>, then paste below${directCommitEnabled ? ` to commit straight into <strong>${escapeHtml(docsRepo)}</strong>.` : ' to stage your docs for Super import.'}
        ${org ? `<br/>Works: <strong>${escapeHtml(org)}</strong>${domain ? ` · ${escapeHtml(domain)}` : ''}` : ''}
      </p>

      <div class="btn-row">
        <button id="paste-btn" type="button">📋 Paste from Clipboard</button>
        <button id="clear-btn" type="button">🧹 Clear</button>
      </div>

      <label for="bundle-input">Gemini Bundle</label>
      <textarea id="bundle-input" placeholder="Paste the fenced bundle from Gemini here (starts with <!-- super-docs-bundle ... --> and === FILE: ... ===)"></textarea>

      <div class="grid2">
        <div>
          <label for="project-slug">Project Slug (auto-detected)</label>
          <input id="project-slug" type="text" placeholder="e.g. acme" autocapitalize="none" autocorrect="off" spellcheck="false" />
        </div>
        <div>
          <label for="crew-slug">Crew Slug (optional / auto-detected)</label>
          <input id="crew-slug" type="text" placeholder="e.g. api-core" autocapitalize="none" autocorrect="off" spellcheck="false" />
        </div>
      </div>

      <div id="preview-chips" class="chips"></div>
      <div id="preview-warn" class="status warn"></div>

      <button id="stage-btn" class="primary" type="button">${primaryLabel}</button>
      <div id="submit-status" class="status"></div>
    </div>

    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <strong style="font-size:15px">${directCommitEnabled ? 'Recent Imports' : 'Staged Bundles'}</strong>
        <button id="refresh-bundles-btn" type="button" style="min-height:36px;padding:6px 12px;font-size:13px">Refresh</button>
      </div>
      ${directCommitEnabled ? '' : '<div class="cmd">./scripts/super-docs.sh pull-staged</div>'}
      <div id="bundles-list" style="margin-top:12px;color:var(--muted);font-size:13px">Loading recent bundles...</div>
    </div>
  </div>

  <script>
    const inputEl = document.getElementById('bundle-input');
    const projEl = document.getElementById('project-slug');
    const crewEl = document.getElementById('crew-slug');
    const chipsEl = document.getElementById('preview-chips');
    const warnEl = document.getElementById('preview-warn');
    const statusEl = document.getElementById('submit-status');
    const stageBtn = document.getElementById('stage-btn');
    const bundlesEl = document.getElementById('bundles-list');

    function esc(s) {
      return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function stripFence(raw) {
      const t = String(raw || '').replace(/\\r\\n/g, '\\n').trim();
      const m = t.match(/^(\`{3,4}|~{3,4})(?:[a-zA-Z0-9_-]+)?\\n([\\s\\S]*?)\\n\\1$/);
      return m ? m[2].trim() : t;
    }

    function previewParse() {
      const text = stripFence(inputEl.value);
      chipsEl.innerHTML = '';
      warnEl.className = 'status warn';
      warnEl.textContent = '';
      if (!text) return;

      const lines = text.split('\\n');
      const hdr = lines.find((l) => l.trim().startsWith('<!--') && l.includes('super-docs-bundle'));
      if (hdr) {
        const pm = hdr.match(/\\bproject=([a-z0-9][a-z0-9-]{0,62})\\b/i);
        const cm = hdr.match(/\\bcrew=([a-z0-9][a-z0-9-]{0,62})\\b/i);
        if (pm && !projEl.dataset.edited) projEl.value = pm[1].toLowerCase();
        if (cm && !crewEl.dataset.edited) crewEl.value = cm[1].toLowerCase();
      }

      const files = [];
      let cur = null;
      let buf = [];
      const pushCur = () => { if (cur) files.push({ path: cur, content: buf.join('\\n') }); };
      for (const line of lines) {
        const m = line.match(/^===\\s*FILE:\\s*(.+?)\\s*===\\s*$/);
        if (m) { pushCur(); cur = m[1].trim(); buf = []; }
        else if (cur) buf.push(line);
      }
      pushCur();

      const warnings = [];
      for (const f of files) {
        const okPath = /^(projects\\/[a-z0-9][a-z0-9-]{0,62}\\/(northstar|manifesto|geometry|DECISIONS|COMMISSIONER_NOTES)\\.md|projects\\/[a-z0-9][a-z0-9-]{0,62}\\/crews\\/[a-z0-9][a-z0-9-]{0,62}\\/(charter|BRIEF|PLAYBOOK_local|HANDOFF|DECISIONS)\\.md|projects\\/[a-z0-9][a-z0-9-]{0,62}\\/crews\\/[a-z0-9][a-z0-9-]{0,62}\\/notes\\/[a-z0-9][a-z0-9._-]{0,62}\\.md|crews\\/[a-z0-9][a-z0-9-]{0,62}\\/(northstar|manifesto|charter|BRIEF|PLAYBOOK_local|HANDOFF|DECISIONS)\\.md|crews\\/[a-z0-9][a-z0-9-]{0,62}\\/notes\\/[a-z0-9][a-z0-9._-]{0,62}\\.md)$/.test(f.path);
        const span = document.createElement('span');
        span.className = 'chip' + (okPath ? '' : ' bad');
        span.textContent = (okPath ? '✓ ' : '✗ ') + f.path + ' (' + Math.max(1, Math.round(f.content.length / 102.4) / 10) + ' KB)';
        chipsEl.appendChild(span);
        if (!okPath) warnings.push('Disallowed path: ' + f.path);
        if (f.path.endsWith('/charter.md')) {
          const leaks = ['northstar.md','manifesto.md','geometry.md','super-docs','PLAYBOOK_local.md','cc-dispatch','Superintendent']
            .filter((t) => f.content.toLowerCase().includes(t.toLowerCase()));
          if (leaks.length) warnings.push('Membrane warning in ' + f.path + ': mentions ' + leaks.join(', '));
        }
      }
      if (!files.length) {
        warnings.push('No "=== FILE: <path> ===" markers found yet.');
      }
      if (warnings.length) {
        warnEl.textContent = warnings.join(' · ');
        warnEl.className = 'status warn show';
      }
    }

    projEl.addEventListener('input', () => { projEl.dataset.edited = projEl.value ? '1' : ''; });
    crewEl.addEventListener('input', () => { crewEl.dataset.edited = crewEl.value ? '1' : ''; });
    inputEl.addEventListener('input', previewParse);

    document.getElementById('paste-btn').addEventListener('click', async () => {
      try {
        const txt = await navigator.clipboard.readText();
        if (txt) {
          inputEl.value = txt;
          projEl.dataset.edited = '';
          crewEl.dataset.edited = '';
          previewParse();
          statusEl.className = 'status ok show';
          statusEl.textContent = 'Pasted from clipboard — review the file chips and tap Stage Bundle.';
        }
      } catch {
        inputEl.focus();
        statusEl.className = 'status warn show';
        statusEl.textContent = 'Browser blocked auto-paste — tap inside the box above and use your phone Paste menu.';
      }
    });

    document.getElementById('clear-btn').addEventListener('click', () => {
      inputEl.value = '';
      projEl.value = '';
      crewEl.value = '';
      projEl.dataset.edited = '';
      crewEl.dataset.edited = '';
      chipsEl.innerHTML = '';
      warnEl.className = 'status warn';
      statusEl.className = 'status';
    });

    stageBtn.addEventListener('click', async () => {
      stageBtn.disabled = true;
      statusEl.className = 'status';
      try {
        const res = await fetch('/api/standup/bundles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({
            bundle: inputEl.value,
            project_slug: projEl.value.trim(),
            crew_slug: crewEl.value.trim(),
            source: 'gemini-live',
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          throw new Error(data.error || ('HTTP ' + res.status));
        }
        statusEl.className = 'status ok show';
        if (data.mode === 'direct_commit' && data.commit) {
          statusEl.innerHTML = '✅ Committed ' + esc(data.commit.fileCount) + ' file(s) directly to <strong>' + esc(data.commit.repo) + '</strong> (' +
            '<a href="' + esc(data.commit.commitUrl) + '" target="_blank" rel="noopener noreferrer" style="color:#7dd3fc">' + esc(data.commit.shortSha) + '</a>). Ready for any Super shift!';
        } else {
          statusEl.textContent = '✅ Staged ' + data.bundle.file_count + ' file(s) as ' + data.bundle.id + '. Run "./scripts/super-docs.sh pull-staged" in Antigravity or cc-super.';
        }
        inputEl.value = '';
        chipsEl.innerHTML = '';
        warnEl.className = 'status warn';
        await loadBundles();
      } catch (err) {
        statusEl.className = 'status err show';
        statusEl.textContent = '❌ ' + (err && err.message ? err.message : String(err));
      } finally {
        stageBtn.disabled = false;
      }
    });

    async function loadBundles() {
      try {
        const res = await fetch('/api/standup/bundles?status=all&limit=15', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        const items = data.bundles || [];
        if (!items.length) {
          bundlesEl.innerHTML = '<div style="color:var(--muted)">No staged stand-up bundles yet.</div>';
          return;
        }
        bundlesEl.innerHTML = items.map((b) => {
          const chips = (b.file_paths || []).map((p) => '<span class="chip">' + esc(p) + '</span>').join('');
          const warnHtml = (b.warnings || []).length
            ? '<div style="color:#fcd34d;font-size:12px;margin-top:6px">⚠️ ' + esc(b.warnings.join(' · ')) + '</div>'
            : '';
          const discardBtn = b.status === 'pending'
            ? '<button type="button" class="danger" data-discard="' + esc(b.id) + '">Discard</button>'
            : '';
          return '<div class="bundle-item">' +
            '<div class="bundle-head">' +
              '<div><div class="bundle-title">' + esc(b.title) + '</div>' +
              '<div class="bundle-meta">' + esc(b.id) + ' · ' + esc(b.created_at) + '</div></div>' +
              '<div style="display:flex;gap:8px;align-items:center"><span class="badge ' + esc(b.status) + '">' + esc(b.status) + '</span>' + discardBtn + '</div>' +
            '</div>' +
            '<div class="chips" style="margin-top:8px;margin-bottom:0">' + chips + '</div>' +
            warnHtml +
          '</div>';
        }).join('');
        bundlesEl.querySelectorAll('[data-discard]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            await fetch('/api/standup/bundles/' + encodeURIComponent(btn.dataset.discard) + '/discard', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
              body: '{}',
            });
            await loadBundles();
          });
        });
      } catch (err) {
        bundlesEl.innerHTML = '<div style="color:#fca5a5">Failed to load bundles: ' + esc(err && err.message ? err.message : String(err)) + '</div>';
      }
    }

    document.getElementById('refresh-bundles-btn').addEventListener('click', loadBundles);
    loadBundles();
  </script>
</body>
</html>`;
}

function renderSuggestionBoxHtml(env) {
  const domain = cleanDomain(env.CF_DOMAIN) || 'mytunnels.fyi';
  const org = String(env.ROSTER_NAME || env.ORG_NAME || '').trim();
  const hasIngestToken = Boolean(String(env.IDEAS_INGEST_TOKEN || env.ORDERBOOK_INGEST_TOKEN || '').trim());
  const ingestUrl = `https://cc-dispatch-works.${domain}/api/ideas/ingest`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Suggestion Box — CC Dispatch Works${org ? ` (${escapeHtml(org)})` : ''}</title>
  <style>
    :root {
      --bg: #0b0e14;
      --panel: #121722;
      --panel-2: #181f2e;
      --border: #253047;
      --text: #e6edf3;
      --muted: #8b949e;
      --green: #22c55e;
      --amber: #f59e0b;
      --red: #ef4444;
      --blue: #3b82f6;
      --purple: #a855f7;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 16px;
      line-height: 1.45;
    }
    .wrap { max-width: 1080px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 16px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 20px; display: flex; align-items: center; gap: 8px; }
    .sub { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 4px; color: var(--muted); font-size: 12px; }
    .pill {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 3px 9px; border-radius: 999px;
      border: 1px solid var(--border); background: var(--panel-2);
      font-size: 12px; color: var(--text);
    }
    a.btn, button {
      display: inline-flex; align-items: center; justify-content: center; gap: 5px;
      background: var(--panel-2); color: var(--text);
      border: 1px solid var(--border); border-radius: 8px;
      padding: 7px 12px; font-size: 13px; font-weight: 600;
      cursor: pointer; text-decoration: none;
    }
    button:hover, a.btn:hover { border-color: #3b4b6b; }
    button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    button.primary:hover { background: #1d4ed8; }
    button.subtle { background: transparent; color: var(--muted); font-weight: 500; padding: 6px 9px; font-size: 12px; }
    button.subtle:hover { color: var(--text); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .card {
      background: var(--panel); border: 1px solid var(--border);
      border-radius: 12px; padding: 14px; margin-bottom: 14px;
    }
    .add-grid {
      display: grid; grid-template-columns: 1fr auto; gap: 8px;
    }
    .add-extra {
      display: grid; grid-template-columns: 1fr 220px; gap: 8px; margin-top: 8px;
    }
    input, select, textarea {
      background: #090c12; color: var(--text);
      border: 1px solid var(--border); border-radius: 8px;
      padding: 8px 10px; font-size: 13px; font-family: inherit;
    }
    input:focus, select:focus, textarea:focus { outline: none; border-color: var(--blue); }
    .tabs {
      display: flex; gap: 8px; flex-wrap: wrap; align-items: center;
      justify-content: space-between; margin-bottom: 10px;
    }
    .tab-group { display: flex; gap: 6px; flex-wrap: wrap; }
    .tab.active { background: #1e3a8a; border-color: #3b82f6; color: #fff; }
    .banner {
      display: none; padding: 9px 12px; border-radius: 9px;
      margin-bottom: 12px; font-size: 13px; border: 1px solid var(--border);
    }
    .banner.show { display: block; }
    .banner.ok { background: #052e16; border-color: #16a34a; color: #bbf7d0; }
    .banner.err { background: #450a0a; border-color: #dc2626; color: #fecaca; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; }
    th, td {
      text-align: left; padding: 11px 10px;
      border-bottom: 1px solid var(--border); vertical-align: top;
    }
    th {
      font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em;
      color: var(--muted); font-weight: 600;
    }
    tr:last-child td { border-bottom: none; }
    .idea-title { font-weight: 600; font-size: 14px; color: var(--text); }
    .idea-notes { color: #b7c2d0; font-size: 13px; margin-top: 4px; white-space: pre-wrap; }
    .idea-meta {
      display: flex; gap: 6px; flex-wrap: wrap; align-items: center;
      margin-top: 6px; font-size: 11px; color: var(--muted);
    }
    .tag {
      padding: 1px 7px; border-radius: 999px;
      background: #1e293b; border: 1px solid #334155; color: #cbd5e1; font-size: 11px;
    }
    .route-col { width: 340px; min-width: 260px; }
    .route-box { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .route-box select.crew-select { flex: 1; min-width: 145px; }
    .route-box select.prio-select { width: 66px; padding: 8px 6px; }
    .routed-pill {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 4px 10px; border-radius: 999px;
      background: #052e16; border: 1px solid #16a34a; color: #86efac;
      font-size: 12px; font-weight: 600;
    }
    .empty { text-align: center; padding: 28px 12px; color: var(--muted); font-size: 13px; }
    .webhook-box {
      font-size: 12px; color: var(--muted);
      display: flex; flex-direction: column; gap: 6px;
    }
    .webhook-box code {
      display: block; background: #090c12; border: 1px solid var(--border);
      border-radius: 8px; padding: 9px 11px; color: #cbd5e1;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px; overflow-x: auto; white-space: pre;
    }
    .modal-backdrop {
      display: none; position: fixed; inset: 0; z-index: 1000;
      background: rgba(0, 0, 0, 0.72); align-items: center; justify-content: center;
      padding: 16px;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 100%; max-width: 560px; background: #232830;
      border: 1px solid #484f58; border-radius: 14px; padding: 18px;
      display: flex; flex-direction: column; gap: 12px;
      max-height: 90vh; overflow-y: auto;
      box-shadow: 0 22px 56px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(255, 255, 255, 0.05);
    }
    .modal-head {
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
      padding-bottom: 10px; border-bottom: 1px solid var(--border);
    }
    .modal-head h2 { margin: 0; font-size: 16px; }
    .field { display: flex; flex-direction: column; gap: 5px; }
    .field label { font-size: 12px; color: var(--muted); font-weight: 600; }
    .field textarea { min-height: 84px; resize: vertical; }
    .result-prompt {
      background: #090c12; border: 1px solid var(--border); border-radius: 8px;
      padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px; color: #cbd5e1; white-space: pre-wrap; word-break: break-word;
    }
    @media (max-width: 720px) {
      .add-grid, .add-extra { grid-template-columns: 1fr; }
      .route-col { width: auto; min-width: 220px; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>💡 Suggestion Box</h1>
        <div class="sub">
          ${org ? `<span class="pill">Works: ${escapeHtml(org)}</span>` : ''}
          <span class="pill" id="ideas-counts-pill">Loading...</span>
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <a class="btn" href="/">← Dashboard</a>
        <button id="refresh-ideas-btn" type="button">Refresh</button>
      </div>
    </header>

    <div id="banner" class="banner" role="status"></div>

    <section class="card">
      <form id="add-idea-form">
        <div class="add-grid">
          <input id="idea-title" type="text" required placeholder="Drop an idea into the Suggestion Box..." autocomplete="off" />
          <button type="submit" class="primary">+ Add Idea</button>
        </div>
        <div class="add-extra">
          <input id="idea-notes" type="text" placeholder="Optional notes or link..." autocomplete="off" />
          <input id="idea-tags" type="text" placeholder="Optional tags (comma-separated)" autocomplete="off" />
        </div>
      </form>
    </section>

    <section class="card">
      <div class="tabs">
        <div class="tab-group">
          <button type="button" class="tab active" data-tab="inbox">Inbox <span id="cnt-inbox"></span></button>
          <button type="button" class="tab" data-tab="routed">Routed <span id="cnt-routed"></span></button>
          <button type="button" class="tab" data-tab="archived">Archived <span id="cnt-archived"></span></button>
          <button type="button" class="tab" data-tab="all">All</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Idea</th>
              <th class="route-col">Route to Project / Crew</th>
            </tr>
          </thead>
          <tbody id="ideas-tbody">
            <tr><td colspan="2" class="empty">Loading ideas...</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="card webhook-box">
      <div><strong>Ingest Webhook</strong> (${hasIngestToken ? 'Bearer token active' : 'Set <code>SCL_ORDERBOOK_INGEST_TOKEN</code> + path-scoped CF Access Bypass on <code>/api/ideas/ingest</code>'})</div>
      <code>curl -X POST ${escapeHtml(ingestUrl)} \\
  -H "Authorization: Bearer &lt;INGEST_TOKEN&gt;" \\
  -H "Content-Type: application/json" \\
  -d '{"title":"Add keyboard shortcuts","notes":"j/k navigation","source":"shortcut"}'</code>
    </section>
  </div>

  <!-- Route Idea to New Project Stand-Up Modal -->
  <div id="new-project-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2 id="np-modal-title">🚀 Start New Project Stand-Up</h2>
        <button type="button" id="np-close-btn">✕</button>
      </div>
      <form id="new-project-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="field">
          <label for="np-slug">New Project Slug (unused, lowercase with hyphens)</label>
          <input id="np-slug" type="text" required pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="e.g. acme-billing" autocomplete="off" />
          <div id="np-slug-status" style="font-size:11.5px;min-height:16px;color:var(--muted)"></div>
        </div>
        <div class="field">
          <label for="np-title">Seed Idea</label>
          <input id="np-title" type="text" required autocomplete="off" />
        </div>
        <div class="field">
          <label for="np-notes">Initial Notes / Brain-Dump (pre-loaded into the Stand-Up interview)</label>
          <textarea id="np-notes" placeholder="Optional context, constraints, or goals..."></textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" id="np-cancel-btn">Cancel</button>
          <button id="np-submit-btn" type="submit" class="primary">Prepare Stand-Up Interview</button>
        </div>
      </form>
      <div id="np-result" style="display:none;flex-direction:column;gap:10px">
        <div id="np-result-msg" class="banner ok show" style="margin:0"></div>
        <div style="font-size:12px;color:var(--muted)">Launch the Stand-Up interview (voice or typed, phone or desktop) with your idea and unique post endpoint pre-loaded. Reposts automatically keep prior doc revisions (<code>.r1.md</code>, <code>.r2.md</code>):</div>
        <div id="np-post-url-wrap" style="display:none;flex-direction:column;gap:4px">
          <div style="font-size:11px;color:var(--muted);font-weight:600">Unique Stand-Up POST URL (scoped to this project only):</div>
          <div style="display:flex;gap:6px;align-items:center">
            <input id="np-post-url" type="text" readonly style="flex:1;font-family:ui-monospace,monospace;font-size:11.5px" />
            <button type="button" id="np-copy-url-btn" class="subtle">Copy URL</button>
          </div>
          <div style="font-size:11px;color:var(--muted)"><strong>MCP setup (No auth):</strong> Once per Gemini/Claude/ChatGPT account (NOT per Works): <code>https://commissioners.cc-dispatch.app/mcp</code> (<em>Works Project Commissioner Specs MCP</em>). Once per Works: <code>https://cc-dispatch-works.${escapeHtml(domain)}/mcp/project</code> (calls require the scoped 1-year token above).</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" id="np-gemini-btn" class="primary">🎙️ Copy &amp; Open Gemini</button>
          <a id="np-claude-link" class="btn" href="#" target="_blank" rel="noopener noreferrer">Open in Claude ↗</a>
          <a id="np-chatgpt-link" class="btn" href="#" target="_blank" rel="noopener noreferrer">Open in ChatGPT ↗</a>
        </div>
        <details style="font-size:12px;color:var(--muted)">
          <summary style="cursor:pointer;color:#93c5fd">View / copy kickoff prompt</summary>
          <div id="np-prompt-box" class="result-prompt" style="margin-top:6px"></div>
          <div style="margin-top:6px"><button type="button" id="np-copy-btn" class="subtle">Copy Prompt</button></div>
        </details>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" id="np-done-btn">Done</button>
        </div>
      </div>
    </div>
  </div>

  <script>
    const tbody = document.getElementById('ideas-tbody');
    const bannerEl = document.getElementById('banner');
    const countsPill = document.getElementById('ideas-counts-pill');
    const addForm = document.getElementById('add-idea-form');
    const npModal = document.getElementById('new-project-modal');
    const npForm = document.getElementById('new-project-form');
    const npResult = document.getElementById('np-result');
    const npResultMsg = document.getElementById('np-result-msg');
    const npPromptBox = document.getElementById('np-prompt-box');
    const npCopyBtn = document.getElementById('np-copy-btn');
    const npGeminiBtn = document.getElementById('np-gemini-btn');
    const npClaudeLink = document.getElementById('np-claude-link');
    const npChatgptLink = document.getElementById('np-chatgpt-link');
    const npSlugInput = document.getElementById('np-slug');
    const npSlugStatus = document.getElementById('np-slug-status');
    const npSubmitBtn = document.getElementById('np-submit-btn');
    let activeTab = 'inbox';
    let crewOptions = [];
    let lastIdeas = [];
    let activeNewProjectIdea = null;
    let lastStandupLaunch = null;
    let slugCheckTimer = null;

    function slugifyIdea(title) {
      return String(title || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'new-project';
    }

    async function verifySlugAvailability() {
      const slug = npSlugInput.value.trim().toLowerCase();
      if (!slug) {
        npSlugStatus.textContent = '';
        npSubmitBtn.disabled = false;
        return;
      }
      npSlugStatus.style.color = 'var(--muted)';
      npSlugStatus.textContent = 'Checking slug availability...';
      try {
        const res = await fetch('/api/projects/check?slug=' + encodeURIComponent(slug), {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json();
        if (npSlugInput.value.trim().toLowerCase() !== slug) return;
        if (data.available) {
          npSlugStatus.style.color = '#86efac';
          npSlugStatus.textContent = '✓ "' + slug + '" is available';
          npSubmitBtn.disabled = false;
        } else {
          npSlugStatus.style.color = '#fca5a5';
          npSlugStatus.textContent = '✗ ' + (data.reason || 'Slug unavailable');
          npSubmitBtn.disabled = true;
        }
      } catch {
        npSlugStatus.textContent = '';
        npSubmitBtn.disabled = false;
      }
    }

    npSlugInput.addEventListener('input', () => {
      clearTimeout(slugCheckTimer);
      slugCheckTimer = setTimeout(verifySlugAvailability, 240);
    });

    function openNewProjectModal(idea) {
      if (!idea) return;
      activeNewProjectIdea = idea;
      lastStandupLaunch = null;
      npForm.style.display = 'flex';
      npResult.style.display = 'none';
      document.getElementById('np-modal-title').textContent = '🚀 Start New Project Stand-Up (' + idea.id + ')';
      npSlugInput.value = slugifyIdea(idea.title);
      document.getElementById('np-title').value = idea.title || '';
      document.getElementById('np-notes').value = idea.notes || '';
      npModal.classList.add('open');
      npSlugInput.focus();
      verifySlugAvailability();
    }

    function closeNewProjectModal() {
      npModal.classList.remove('open');
      activeNewProjectIdea = null;
      lastStandupLaunch = null;
    }

    document.getElementById('np-close-btn').addEventListener('click', closeNewProjectModal);
    document.getElementById('np-cancel-btn').addEventListener('click', closeNewProjectModal);
    document.getElementById('np-done-btn').addEventListener('click', closeNewProjectModal);
    npModal.addEventListener('click', (e) => { if (e.target === npModal) closeNewProjectModal(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && npModal.classList.contains('open')) closeNewProjectModal(); });

    npGeminiBtn.addEventListener('click', async () => {
      if (!lastStandupLaunch) return;
      try {
        await navigator.clipboard.writeText(lastStandupLaunch.geminiPrompt || '');
        const orig = npGeminiBtn.textContent;
        npGeminiBtn.textContent = '✓ Copied — Opening Gemini…';
        setTimeout(() => { npGeminiBtn.textContent = orig; }, 2200);
      } catch {}
      window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
    });

    npCopyBtn.addEventListener('click', async () => {
      if (!lastStandupLaunch) return;
      try {
        await navigator.clipboard.writeText(lastStandupLaunch.geminiPrompt || '');
        const orig = npCopyBtn.textContent;
        npCopyBtn.textContent = '✓ Copied';
        setTimeout(() => { npCopyBtn.textContent = orig; }, 1600);
      } catch {}
    });

    document.getElementById('np-copy-url-btn').addEventListener('click', async () => {
      if (!lastStandupLaunch?.postUrl) return;
      const btn = document.getElementById('np-copy-url-btn');
      try {
        await navigator.clipboard.writeText(lastStandupLaunch.postUrl);
        const orig = btn.textContent;
        btn.textContent = '✓ Copied';
        setTimeout(() => { btn.textContent = orig; }, 1600);
      } catch {}
    });

    npForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!activeNewProjectIdea) return;
      const project_slug = npSlugInput.value.trim().toLowerCase();
      const title = document.getElementById('np-title').value.trim();
      const notes = document.getElementById('np-notes').value.trim();
      npSubmitBtn.disabled = true;
      try {
        const res = await fetch('/api/standup/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ project_slug, title, notes, idea_id: activeNewProjectIdea.id }),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Failed' }));
        if (!res.ok || !data.ok) {
          showBanner('err', data.error || 'Failed to prepare stand-up');
          return;
        }
        lastStandupLaunch = data;
        npForm.style.display = 'none';
        npResult.style.display = 'flex';
        npResultMsg.textContent = '✓ Reserved "' + data.project_slug + '" and routed ' + activeNewProjectIdea.id + ' to Stand-Up.';
        const urlWrap = document.getElementById('np-post-url-wrap');
        const urlInput = document.getElementById('np-post-url');
        if (data.postUrl) {
          urlInput.value = data.postUrl;
          urlWrap.style.display = 'flex';
        } else {
          urlWrap.style.display = 'none';
        }
        npPromptBox.textContent = data.geminiPrompt || '';
        npClaudeLink.href = data.claudeUrl || 'https://claude.ai/new';
        npChatgptLink.href = data.chatgptUrl || 'https://chatgpt.com/';
        showBanner('ok', 'Stand-Up ready for new Project "' + data.project_slug + '"');
        await loadIdeas();
      } finally {
        npSubmitBtn.disabled = false;
      }
    });

    function esc(s) {
      return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function showBanner(cls, msg) {
      bannerEl.className = 'banner show ' + cls;
      bannerEl.textContent = msg;
      clearTimeout(showBanner._t);
      showBanner._t = setTimeout(() => { bannerEl.classList.remove('show'); }, 4500);
    }
    function fmtAgo(iso) {
      if (!iso) return '';
      const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
      if (sec < 60) return sec + 's ago';
      if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
      if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
      return Math.floor(sec / 86400) + 'd ago';
    }

    async function loadCrews() {
      try {
        const res = await fetch('/api/fleet', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json();
        const workers = Array.isArray(data.workers) ? data.workers : [];
        crewOptions = workers.map((w) => ({
          slug: w.slug,
          label: (w.project ? (w.project + ' / ' + w.slug) : w.slug) + (w.online ? '' : ' (offline)'),
        }));
      } catch {
        crewOptions = [];
      }
    }

    function renderCrewSelect(ideaId) {
      const crewOpts = crewOptions.map((c) => '<option value="' + esc(c.slug) + '">' + esc(c.label) + '</option>').join('');
      const opts = '<option value="">Select project / crew...</option>' +
        crewOpts +
        '<option value="__new_project__">🏛️ ＋ New Project (Commissioner)…</option>';
      return '<select class="crew-select" data-idea-crew="' + esc(ideaId) + '">' + opts + '</select>';
    }

    async function loadIdeas() {
      tbody.innerHTML = '<tr><td colspan="2" class="empty">Loading...</td></tr>';
      try {
        const res = await fetch('/api/ideas?status=' + encodeURIComponent(activeTab) + '&limit=150', {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to load ideas');
        const c = data.counts || { inbox: 0, routed: 0, archived: 0, total: 0 };
        countsPill.textContent = c.inbox + ' inbox · ' + c.routed + ' routed · ' + c.archived + ' archived';
        document.getElementById('cnt-inbox').textContent = c.inbox ? '(' + c.inbox + ')' : '';
        document.getElementById('cnt-routed').textContent = c.routed ? '(' + c.routed + ')' : '';
        document.getElementById('cnt-archived').textContent = c.archived ? '(' + c.archived + ')' : '';

        const items = data.ideas || [];
        lastIdeas = items;
        if (!items.length) {
          tbody.innerHTML = '<tr><td colspan="2" class="empty">No ideas in ' + esc(activeTab) + '.</td></tr>';
          return;
        }
        tbody.innerHTML = items.map((item) => {
          const tagsHtml = (item.tags || '').split(',').map((t) => t.trim()).filter(Boolean)
            .map((t) => '<span class="tag">' + esc(t) + '</span>').join('');
          let actionHtml = '';
          if (item.status === 'routed') {
            actionHtml =
              '<div class="route-box">' +
                '<span class="routed-pill">✓ ' + esc(item.routed_worker_slug) + ' · ' + esc(item.routed_order_id) + '</span>' +
              '</div>';
          } else if (item.status === 'archived') {
            actionHtml =
              '<div class="route-box">' +
                '<button type="button" class="subtle" data-idea-status="inbox" data-idea-id="' + esc(item.id) + '">Restore to Inbox</button>' +
              '</div>';
          } else {
            actionHtml =
              '<div class="route-box">' +
                renderCrewSelect(item.id) +
                '<select class="prio-select" data-idea-prio="' + esc(item.id) + '" title="Priority">' +
                  '<option value="0">P0</option>' +
                  '<option value="1">P1</option>' +
                  '<option value="2" selected>P2</option>' +
                  '<option value="3">P3</option>' +
                '</select>' +
                '<button type="button" class="primary" data-route-idea="' + esc(item.id) + '">Route</button>' +
                '<button type="button" class="subtle" data-idea-status="archived" data-idea-id="' + esc(item.id) + '" title="Archive">✕</button>' +
              '</div>';
          }
          return '<tr>' +
            '<td>' +
              '<div class="idea-title">' + esc(item.title) + '</div>' +
              (item.notes ? '<div class="idea-notes">' + esc(item.notes) + '</div>' : '') +
              '<div class="idea-meta">' +
                '<code>' + esc(item.id) + '</code>' +
                '<span class="tag">' + esc(item.source || 'manual') + '</span>' +
                tagsHtml +
                '<span>' + fmtAgo(item.created_at) + '</span>' +
              '</div>' +
            '</td>' +
            '<td class="route-col">' + actionHtml + '</td>' +
          '</tr>';
        }).join('');
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="2" class="empty">Error: ' + esc(err.message || err) + '</td></tr>';
      }
    }

    document.querySelectorAll('.tab[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab[data-tab]').forEach((b) => b.classList.toggle('active', b === btn));
        loadIdeas();
      });
    });

    addForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = document.getElementById('idea-title').value.trim();
      const notes = document.getElementById('idea-notes').value.trim();
      const tags = document.getElementById('idea-tags').value.trim();
      if (!title) return;
      const res = await fetch('/api/ideas', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify({ title, notes, tags, source: 'dashboard' }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Failed' }));
      if (!res.ok || !data.ok) {
        showBanner('err', data.error || 'Failed to add idea');
        return;
      }
      addForm.reset();
      showBanner('ok', 'Added idea ' + data.idea.id);
      if (activeTab !== 'inbox' && activeTab !== 'all') {
        activeTab = 'inbox';
        document.querySelectorAll('.tab[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'inbox'));
      }
      await loadIdeas();
    });

    tbody.addEventListener('click', async (e) => {
      const routeBtn = e.target.closest('button[data-route-idea]');
      if (routeBtn) {
        const id = routeBtn.dataset.routeIdea;
        const crewEl = tbody.querySelector('[data-idea-crew="' + id + '"]');
        const prioEl = tbody.querySelector('[data-idea-prio="' + id + '"]');
        const worker_slug = (crewEl ? crewEl.value : '').trim().toLowerCase();
        const priority = prioEl ? Number(prioEl.value) : 2;
        if (worker_slug === '__new_project__') {
          const ideaObj = lastIdeas.find((x) => x.id === id);
          if (ideaObj) openNewProjectModal(ideaObj);
          return;
        }
        if (!worker_slug) {
          showBanner('err', 'Pick a target project / crew from the dropdown first.');
          if (crewEl) crewEl.focus();
          return;
        }
        routeBtn.disabled = true;
        try {
          const res = await fetch('/api/ideas/' + encodeURIComponent(id) + '/route', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ worker_slug, priority }),
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Failed' }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || 'Failed to route idea');
            return;
          }
          showBanner('ok', 'Routed ' + id + ' → ' + data.order.worker_slug + ' (' + data.order.id + ')');
          await loadIdeas();
        } finally {
          routeBtn.disabled = false;
        }
        return;
      }
      const statusBtn = e.target.closest('button[data-idea-status]');
      if (statusBtn) {
        statusBtn.disabled = true;
        try {
          const res = await fetch('/api/ideas/' + encodeURIComponent(statusBtn.dataset.ideaId), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ status: statusBtn.dataset.ideaStatus }),
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Failed' }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || 'Failed to update idea');
            return;
          }
          await loadIdeas();
        } finally {
          statusBtn.disabled = false;
        }
      }
    });

    document.getElementById('refresh-ideas-btn').addEventListener('click', async () => {
      await loadCrews();
      await loadIdeas();
    });

    (async () => {
      await loadCrews();
      await loadIdeas();
    })();
  </script>
</body>
</html>`;
}

function renderDashboardHtml(env) {
  const domain = cleanDomain(env.CF_DOMAIN) || 'mytunnels.fyi';
  const org = String(env.ROSTER_NAME || env.ORG_NAME || '').trim();
  const gcpProjectId = String(env.GCP_PROJECT_ID || '').trim();
  const rawRuntimeRepo = String(env.SUPER_RUNTIME_REPO || (org ? `${org}/cc-dispatch-super` : '')).trim();
  const cleanRuntimeRepo = rawRuntimeRepo.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const superRuntimeRepoUrl = cleanRuntimeRepo
    ? (/^https?:\/\//i.test(rawRuntimeRepo) ? rawRuntimeRepo.replace(/\.git$/i, '') : `https://github.com/${cleanRuntimeRepo}`)
    : '';
  const dispatchMeta = {
    orgName: org,
    rosterName: org,
    domain,
    gcpProjectId,
    superRuntimeRepo: cleanRuntimeRepo,
    superRuntimeRepoUrl,
    githubOwner: resolveGitHubOwner(env),
    nexusRepoPrefix: resolveNexusRepoPrefix(env),
    nexusAutoCreateEnabled: hasGitHubAdminToken(env),
  };
  const baseTitle = org ? `CC Dispatch Works — ${org}` : 'CC Dispatch Works';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(baseTitle)}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #1f242c;
      color: #e6edf3;
      margin: 0;
      padding: 24px 16px 56px;
    }
    .wrap { max-width: 1250px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 20px;
      padding-bottom: 16px;
      border-bottom: 1px solid #21262d;
    }
    h1 { font-size: 22px; margin: 0 0 8px; letter-spacing: -0.015em; display: flex; align-items: center; gap: 10px; }
    .title-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 0; }
    .title-row h1 { margin: 0; }
    .works-create-bar {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      padding: 4px 6px;
      border: 1px solid #30363d;
      border-radius: 10px;
      background: #161b22;
    }
    .top-live-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .top-live-controls {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      flex-wrap: wrap;
    }
    .this-works-bar {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .this-works-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-radius: 999px;
      background: #161b22;
      border: 1px solid #30363d;
      font-size: 13px;
      color: #8b949e;
      font-weight: 500;
    }
    .this-works-pill strong {
      color: #f0f6fc;
      font-weight: 700;
    }
    .top-info-row {
      font-size: 13px;
      color: #8b949e;
      display: flex;
      gap: 7px;
      flex-wrap: wrap;
      align-items: center;
      padding-bottom: 10px;
      margin-bottom: 12px;
      border-bottom: 1px solid #21262d;
    }
    .sub { font-size: 13px; color: #8b949e; display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
    .controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.5px;
      padding: 3px 9px;
      border-radius: 999px;
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid #30363d;
      white-space: nowrap;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.5px;
      font-weight: 600;
      padding: 3px 9px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .badge.ok { background: #23863626; color: #7ee787; border: 1px solid #2ea043; }
    .badge.blue { background: #1f6feb2e; color: #58a6ff; border: 1px solid #1f6feb; }
    .badge.warn { background: #d2992233; color: #e3b341; border: 1px solid #d29922; }
    .badge.purple { background: #8957e533; color: #d2a8ff; border: 1px solid #8957e5; }
    .badge.muted { background: #21262d; color: #8b949e; border: 1px solid #30363d; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
    .dot.green { background: #3fb950; box-shadow: 0 0 8px #3fb950aa; }
    .dot.amber { background: #e3b341; box-shadow: 0 0 8px #e3b341aa; }
    .dot.purple { background: #bc8cff; box-shadow: 0 0 8px #bc8cffaa; }
    .dot.blue { background: #58a6ff; }
    .dot.off { background: #6e7681; }
    .pulse { animation: pulseAnim 1.7s ease-in-out infinite; }
    @keyframes pulseAnim {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.88); }
    }
    button, a.btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 12px;
      border-radius: 8px;
      font-size: 12.5px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
      border: 1px solid #30363d;
      background: #21262d;
      color: #e6edf3;
      transition: background 0.12s ease;
    }
    button:hover, a.btn:hover { background: #30363d; }
    a.btn.primary, button.primary { background: #238636; border-color: #2ea043; color: #fff; }
    a.btn.primary:hover, button.primary:hover { background: #2ea043; }
    button.pause { background: #b6232426; border-color: #f85149; color: #ff7b72; }
    button.pause:hover { background: #b6232450; }
    button.resume { background: #23863626; border-color: #2ea043; color: #7ee787; }
    button.resume:hover { background: #23863650; }
    button:disabled { opacity: 0.55; cursor: wait; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(360px, 460px));
      justify-content: center;
      gap: 18px;
    }
    .projects-stack {
      display: flex;
      flex-direction: column;
      gap: 20px;
    }
    .road-project-section {
      background: #0f141b;
      border: 1px solid #30363d;
      border-radius: 14px;
      padding: 16px 18px 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .road-project-section.unassigned {
      border-style: dashed;
      border-color: #484f58;
    }
    .rp-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      flex-wrap: wrap;
      padding-bottom: 12px;
      border-bottom: 1px solid #21262d;
    }
    .rp-title-group { display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 1; }
    .rp-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .rp-title { font-size: 16px; font-weight: 700; color: #f0f6fc; margin: 0; letter-spacing: -0.01em; }
    .rp-brief { font-size: 12.5px; color: #9ecbff; line-height: 1.4; font-weight: 500; margin-bottom: 8px; }
    .rp-brief.rp-brief-editable {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 4px 8px;
      margin: -4px -8px 8px;
      border-radius: 7px;
      border: 1px solid transparent;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    .rp-brief.rp-brief-editable:hover {
      background: #1f242c;
      border-color: #30363d;
    }
    .rp-brief.rp-brief-editable .rp-brief-text {
      flex: 1;
      min-width: 0;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .rp-brief.rp-brief-empty .rp-brief-text {
      color: #6e7681;
      font-weight: 400;
      font-style: italic;
    }
    .rp-brief.rp-brief-editable .rp-brief-edit-icon {
      opacity: 0;
      color: #8b949e;
      font-size: 11px;
      flex-shrink: 0;
      transition: opacity 0.12s ease;
    }
    .rp-brief.rp-brief-editable:hover .rp-brief-edit-icon,
    .rp-brief.rp-brief-editable:focus-visible .rp-brief-edit-icon {
      opacity: 1;
    }
    .rp-brief.rp-brief-editing {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 8px;
    }
    .rp-brief-editor-input {
      width: 100%;
      min-height: 54px;
      padding: 7px 10px;
      border-radius: 7px;
      border: 1px solid #388bfd;
      background: #0d1117;
      color: #e6edf3;
      font-family: inherit;
      font-size: 12.5px;
      line-height: 1.45;
      resize: vertical;
    }
    .rp-brief-editor-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .rp-brief-editor-actions button {
      padding: 3px 10px;
      font-size: 11.5px;
      border-radius: 6px;
    }
    .rp-brief-editor-hint {
      font-size: 11px;
      color: #8b949e;
      margin-left: auto;
    }
    .rp-pill-pair { display: inline-flex; align-items: center; gap: 4px; }
    .rp-pill-pair button.rp-inline-btn { padding: 3px 8px; font-size: 11.5px; border-radius: 7px; }
    .rp-docs { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    .rp-repos-bar {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      padding: 8px 12px;
      border-radius: 10px;
      background: #161b22;
      border: 1px solid #21262d;
    }
    .rp-repo-group {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .rp-repo-sep {
      width: 1px;
      height: 18px;
      background: #30363d;
      flex-shrink: 0;
    }
    .rp-repo-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      background: #0d1117;
      border: 1px solid #30363d;
      color: #c9d1d9;
    }
    .rp-repo-pill.target { border-color: #2ea04388; }
    .rp-repo-pill.reference { border-color: #1f6feb88; }
    .rp-repo-pill a {
      color: #79c0ff;
      text-decoration: none;
      font-weight: 600;
    }
    .rp-repo-pill a:hover { text-decoration: underline; }
    .rp-repo-seat {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 600;
      background: #1a2f23;
      color: #7ee787;
      border: 1px solid #2ea04366;
    }
    .rp-repo-seat.unassigned {
      background: #21262d;
      color: #8b949e;
      border-color: #30363d;
      font-weight: 500;
    }
    .rp-super-docs-group { display: inline-flex; gap: 5px; flex-wrap: wrap; align-items: center; padding: 2px 7px; border-radius: 999px; background: #161b22; border: 1px solid #30363d; }
    .rp-super-docs-crew { font-size: 11px; color: #8b949e; font-weight: 600; }
    .rp-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; flex-shrink: 0; }
    .rp-actions button, .rp-actions a.btn { padding: 5px 10px; font-size: 12px; }
    .rp-empty {
      padding: 16px;
      border: 1px dashed #30363d;
      border-radius: 10px;
      color: #8b949e;
      font-size: 12.5px;
      text-align: center;
      background: #161b22;
    }
    .assign-proj-bar {
      display: flex;
      gap: 6px;
      align-items: center;
      padding: 8px 10px;
      border-radius: 8px;
      background: #1c2128;
      border: 1px dashed #484f58;
      font-size: 11.5px;
      color: #c9d1d9;
    }
    .assign-proj-bar select {
      flex: 1;
      padding: 4px 8px;
      font-size: 11.5px;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
    }
    .assign-proj-bar button { padding: 4px 9px; font-size: 11.5px; }
    .card {
      background: #161b22;
      border: 1px solid #30363d;
      border-top: 3px solid #30363d;
      border-radius: 12px;
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.3);
      overflow: hidden;
      min-width: 0;
    }
    .card.state-attention { border-top-color: #e3b341; box-shadow: 0 0 0 1px #d2992255, 0 8px 24px rgba(210, 153, 34, 0.14); }
    .card.state-working { border-top-color: #3fb950; box-shadow: 0 0 0 1px #2ea04344, 0 8px 24px rgba(46, 160, 67, 0.12); }
    .card.state-barge { border-top-color: #bc8cff; box-shadow: 0 0 0 1px #8957e544, 0 8px 24px rgba(137, 87, 229, 0.12); }
    .card.state-idle { border-top-color: #58a6ff; }
    .card.state-offline { opacity: 0.68; border-top-color: #484f58; }

    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: nowrap; min-width: 0; }
    .card-head-left { display: inline-flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
    .worker-name { font-size: 17px; font-weight: 700; display: inline-flex; align-items: center; gap: 8px; white-space: nowrap; flex-shrink: 0; }
    a.card-head-term {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      text-decoration: none;
      white-space: nowrap;
      flex-shrink: 0;
      background: #1f6feb;
      border: 1px solid #388bfd;
      color: #ffffff;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    a.card-head-term:hover { background: #388bfd; border-color: #58a6ff; }
    .card-head-right { display: inline-flex; align-items: center; gap: 6px; flex-wrap: nowrap; min-width: 0; }
    .gh-badge { max-width: 175px; overflow: hidden; text-overflow: ellipsis; display: inline-flex; align-items: center; }
    button.help-circle {
      width: 24px;
      height: 24px;
      padding: 0;
      border-radius: 50%;
      font-size: 12px;
      font-weight: 700;
      flex-shrink: 0;
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid #30363d;
    }
    button.help-circle:hover { background: #30363d; color: #fff; }
    .card-sec {
      display: flex;
      flex-direction: column;
      gap: 9px;
      padding-top: 8px;
      border-top: 1px solid #21262d;
    }
    .card-sec-label {
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: #6e7681;
      text-align: center;
    }
    .crew-usage-strip {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 8px;
      padding: 7px 9px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 11.5px;
    }
    .card-billing-top {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 8px 10px;
      border-radius: 9px;
      background: #0d1117;
      border: 1px solid #21262d;
      font-size: 11.5px;
    }
    .card-billing-top.is-sub { border-color: #2ea04355; }
    .card-billing-top.is-api { border-color: #8957e566; }
    .card-billing-top-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .card-billing-top-left {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .billing-mode-pill {
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.04em;
      padding: 2px 8px;
      border-radius: 999px;
      text-transform: uppercase;
      cursor: pointer;
    }
    .card-billing-models {
      display: flex;
      gap: 5px;
      flex-wrap: wrap;
      align-items: center;
      font-size: 11px;
      color: #c9d1d9;
    }
    .card-billing-model-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 7px;
      border-radius: 6px;
      background: #161b22;
      border: 1px solid #30363d;
      font-size: 10.5px;
      color: #c9d1d9;
    }
    .card-billing-model-chip strong { color: #d2a8ff; font-weight: 700; }
    .crew-usage-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      color: #c9d1d9;
      font-weight: 600;
    }
    .crew-usage-acct {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: #e6edf3;
    }
    .crew-usage-bars {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .crew-usage-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: #8b949e;
      font-variant-numeric: tabular-nums;
    }
    .session-footer {
      padding-top: 8px;
      border-top: 1px solid #21262d;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .update-advisory-row {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .adv-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid #30363d;
      background: #161b22;
      color: #8b949e;
      white-space: nowrap;
    }
    .adv-pill.green {
      background: #052e16;
      border-color: #2ea04388;
      color: #7ee787;
    }
    .adv-pill.red {
      background: #450a0a;
      border-color: #f85149;
      color: #fca5a5;
    }
    button.session-exit-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      width: 100%;
      padding: 6px 12px;
      border-radius: 8px;
      background: #0d1117;
      border: 1px solid #30363d;
      color: #e3b341;
      font-size: 12px;
      font-weight: 600;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    button.session-exit-btn:hover { background: #d2992222; border-color: #e3b341; color: #f5d061; }
    button.session-exit-btn.update-ready { border-color: #f85149aa; color: #fca5a5; background: #450a0a44; }
    button.session-exit-btn.update-ready:hover { background: #b6232444; border-color: #f85149; color: #ffffff; }
    button.session-resume-btn, a.session-resume-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      width: 100%;
      padding: 6px 12px;
      border-radius: 8px;
      background: #0d1117;
      border: 1px solid #30363d;
      color: #79c0ff;
      font-size: 12px;
      font-weight: 600;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      text-decoration: none;
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    button.session-resume-btn:hover, a.session-resume-btn:hover { background: #1f6feb22; border-color: #58a6ff; color: #a5d6ff; }
    .help-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 8px; font-size: 12.5px; color: #c9d1d9; }
    .help-list li { display: flex; gap: 8px; align-items: baseline; }
    .help-key { flex-shrink: 0; font-weight: 600; color: #f0f6fc; background: #21262d; border: 1px solid #30363d; border-radius: 5px; padding: 1px 7px; font-size: 11px; white-space: nowrap; }
    .help-prompt-box { background: #0d1117; border: 1px solid #30363d; border-radius: 8px; padding: 10px 12px; }
    .help-prompt-pre { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; line-height: 1.45; color: #e6edf3; }

    /* Dual Split Panel (Left = Orchestrator, Right = Claude Code) */
    .split {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .side {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 9px 11px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
    }
    .side.active-green { border-color: #2ea04388; background: #23863612; }
    .side.active-amber { border-color: #d2992299; background: #d2992214; }
    .side.active-blue { border-color: #1f6feb88; background: #1f6feb12; }
    .side.active-purple { border-color: #8957e588; background: #8957e514; }
    .side-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #8b949e; }
    .side-model { font-size: 12px; color: #e6edf3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .side-clock { font-size: 12px; font-variant-numeric: tabular-nums; color: #9da7b3; }
    .side-clock.live-green { color: #7ee787; font-weight: 600; }
    .side-clock.live-amber { color: #e3b341; font-weight: 600; }
    .side-clock.live-blue { color: #79c0ff; }
    .side-clock.live-purple { color: #d2a8ff; font-weight: 600; }

    /* Live Tool Activity Strip */
    .tool-strip {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      padding: 6px 10px;
      border-radius: 8px;
      background: #23863618;
      border: 1px solid #2ea04355;
      color: #7ee787;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Operator Feedback Callout */
    .feedback-box {
      background: #d2992218;
      border: 1px solid #d2992288;
      border-radius: 10px;
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .feedback-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; font-weight: 700; color: #e3b341; }
    .feedback-q { font-size: 13px; color: #f0f6fc; line-height: 1.4; }
    .feedback-form { display: flex; gap: 6px; flex-wrap: wrap; }
    .feedback-form input {
      flex: 1 1 160px;
      min-width: 0;
      padding: 7px 10px;
      border-radius: 7px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      font-size: 12.5px;
    }
    .feedback-form input:focus { outline: none; border-color: #e3b341; }

    /* Context & Usage Meter */
    .meter-wrap { display: flex; flex-direction: column; gap: 5px; }
    .meter-row { display: flex; justify-content: space-between; align-items: center; font-size: 11.5px; color: #8b949e; gap: 8px; flex-wrap: wrap; }
    .meter-track { width: 100%; height: 6px; border-radius: 999px; background: #21262d; overflow: hidden; }
    .meter-fill { height: 100%; border-radius: 999px; transition: width 0.3s ease; }
    .meter-fill.low { background: #2ea043; }
    .meter-fill.mid { background: #d29922; }
    .meter-fill.high { background: #f85149; }

    /* Back-and-Forth Mini Chat Ticker with Role Icons */
    .ticker {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .tick-row {
      display: flex;
      align-items: center;
      gap: 7px;
      font-size: 12px;
      line-height: 1.3;
      min-width: 0;
    }
    .tick-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
      font-size: 10.5px;
      font-weight: 700;
      padding: 2px 6px;
      border-radius: 6px;
      flex-shrink: 0;
      min-width: 48px;
    }
    .tick-icon.ag { background: #1f6feb28; color: #79c0ff; border: 1px solid #1f6feb55; }
    .tick-icon.human { background: #8957e528; color: #d2a8ff; border: 1px solid #8957e555; }
    .tick-icon.claude { background: #23863628; color: #7ee787; border: 1px solid #2ea04355; }
    .tick-icon.operator_req { background: #d2992228; color: #e3b341; border: 1px solid #d2992255; }
    .tick-text {
      flex: 1 1 auto;
      color: #c9d1d9;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tick-age {
      font-size: 11px;
      color: #6e7681;
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }
    .tick-empty { font-size: 12px; color: #6e7681; text-align: center; padding: 4px 0; }

    /* Work Section (Button + up to 5 work items box) */
    .work-row {
      display: flex;
      align-items: flex-start;
      gap: 8px;
    }
    .work-add-btn {
      flex-shrink: 0;
      padding: 6px 10px;
      white-space: nowrap;
      font-weight: 600;
    }
    .work-box {
      flex: 1 1 auto;
      min-width: 0;
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 7px;
      padding: 6px 9px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .work-box.clickable { cursor: pointer; }
    .work-box.clickable:hover { border-color: #388bfd; }
    .work-empty {
      font-size: 11.5px;
      line-height: 1.45;
      color: #6e7681;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .work-item {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      line-height: 1.35;
      min-width: 0;
    }
    .work-status {
      flex-shrink: 0;
      font-size: 9.5px;
      font-weight: 700;
      text-transform: uppercase;
      padding: 1px 5px;
      border-radius: 4px;
      letter-spacing: 0.03em;
    }
    .work-status.active { background: #2386362b; color: #7ee787; border: 1px solid #2ea04366; }
    .work-status.waiting { background: #d299222b; color: #e3b341; border: 1px solid #d2992266; }
    .work-status.queued { background: #1f6feb26; color: #79c0ff; border: 1px solid #1f6feb55; }
    .work-title {
      flex: 1 1 auto;
      color: #e6edf3;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .work-prio {
      flex-shrink: 0;
      font-size: 10px;
      font-weight: 700;
      color: #8b949e;
      font-variant-numeric: tabular-nums;
    }
    .work-more {
      font-size: 10.5px;
      color: #79c0ff;
      text-align: right;
    }
    .work-prog {
      font-size: 11px;
      color: #8b949e;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: center;
      cursor: pointer;
    }
    .work-prog:hover { color: #c9d1d9; }

    .meta { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; align-items: center; }
    .actions { display: flex; gap: 7px; flex-wrap: wrap; justify-content: center; align-items: center; margin-top: 2px; }
    .actions-row { display: flex; gap: 6px; flex-wrap: nowrap; justify-content: center; align-items: center; }
    .actions-row button, .actions-row a.btn { padding: 6px 10px; white-space: nowrap; }
    .actions-row .prio-face { padding: 6px 8px; }
    .actions a.btn.primary, .actions-row a.btn.primary { flex: 0 1 auto; }
    .banner {
      padding: 11px 14px;
      border-radius: 8px;
      margin-bottom: 16px;
      font-size: 13px;
      display: none;
    }
    .banner.err { display: block; background: #da363326; border: 1px solid #f85149; color: #ff7b72; }
    .banner.info { display: block; background: #1f6feb22; border: 1px solid #1f6feb; color: #79c0ff; }
    .empty {
      grid-column: 1 / -1;
      text-align: center;
      padding: 48px 20px;
      color: #8b949e;
      background: #161b22;
      border: 1px dashed #30363d;
      border-radius: 12px;
    }
    .empty-welcome {
      grid-column: 1 / -1;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 14px;
      padding: 28px 24px;
      max-width: 780px;
      width: 100%;
      margin: 12px auto 0;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .empty-welcome-head {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .empty-welcome-head h2 {
      margin: 0;
      font-size: 18px;
      color: #f0f6fc;
      font-weight: 700;
    }
    .empty-welcome-head p {
      margin: 0;
      font-size: 13px;
      color: #8b949e;
      line-height: 1.5;
    }
    .empty-actions {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 12px;
    }
    .empty-action-card {
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 10px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 12px;
    }
    .empty-action-card h3 {
      margin: 0 0 6px;
      font-size: 14px;
      color: #f0f6fc;
      font-weight: 600;
    }
    .empty-action-card p {
      margin: 0;
      font-size: 12.5px;
      color: #8b949e;
      line-height: 1.48;
    }
    .empty-action-card button {
      align-self: flex-start;
    }
    .toggle-label { font-size: 12px; color: #8b949e; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }

    /* Fleet Plan Usage & Rationing Bar */
    .plan-bar {
      display: none;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 12px;
      margin-top: 22px;
      margin-bottom: 18px;
      padding: 14px 16px;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
    }
    .plan-bar.visible { display: grid; }
    .plan-cell { display: flex; flex-direction: column; gap: 7px; }
    .plan-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12.5px; font-weight: 700; color: #e6edf3; }
    .plan-sub { font-size: 11.5px; color: #8b949e; display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .plan-bar-group { display: flex; flex-direction: column; gap: 4px; }
    .plan-bar-row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 11.5px; }
    .plan-bar-label { font-weight: 600; color: #c9d1d9; }
    .plan-bar-label.fable { color: #d2a8ff; }
    .plan-bar-meta { color: #8b949e; font-variant-numeric: tabular-nums; }
    .meter-track.muted { opacity: 0.55; }
    .prio-select {
      padding: 3px 7px;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      font-size: 11.5px;
      font-weight: 700;
      cursor: pointer;
    }
    .prio-select.p0 { border-color: #f85149; color: #ff7b72; }
    .prio-select.p1 { border-color: #d29922; color: #e3b341; }
    .prio-select.p2 { border-color: #1f6feb; color: #79c0ff; }
    .prio-select.p3 { border-color: #6e7681; color: #9da7b3; }
    .prio-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #0d1117;
      font-size: 11.5px;
      font-weight: 700;
      color: #e6edf3;
      cursor: pointer;
    }
    .prio-wrap.p0 { border-color: #f85149; color: #ff7b72; }
    .prio-wrap.p1 { border-color: #d29922; color: #e3b341; }
    .prio-wrap.p2 { border-color: #1f6feb; color: #79c0ff; }
    .prio-wrap.p3 { border-color: #6e7681; color: #9da7b3; }
    .prio-face { padding: 2px 7px; pointer-events: none; white-space: nowrap; }
    .prio-native {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      opacity: 0;
      cursor: pointer;
    }
    .mode-strip {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    button.badge-btn {
      font-family: inherit;
      cursor: pointer;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
    }
    button.badge-btn:hover { filter: brightness(1.18); }
    a.badge { text-decoration: none; }
    a.badge:hover { filter: brightness(1.18); }
    #tip-box {
      position: fixed;
      z-index: 90;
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
    .ration-strip {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12px;
      padding: 7px 10px;
      border-radius: 8px;
      background: #1f6feb18;
      border: 1px solid #1f6feb66;
      color: #79c0ff;
    }
    .ration-strip.throttled { background: #d2992218; border-color: #d2992277; color: #e3b341; }
    .ration-strip.boosted { background: #23863618; border-color: #2ea04377; color: #7ee787; }
    .side-sub { font-size: 11px; color: #8b949e; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

    /* Orderbook Strip on Cards & Modal Drawer */
    .ob-strip {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 12px;
    }
    .ob-strip.has-queued { border-color: #1f6feb66; }
    .ob-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-width: 0; }
    .ob-title { color: #e6edf3; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 auto; }
    .ob-prog { color: #8b949e; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(1, 4, 9, 0.78);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 50;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 100%;
      max-width: 720px;
      max-height: 88vh;
      overflow-y: auto;
      background: #232830;
      border: 1px solid #484f58;
      border-radius: 14px;
      padding: 20px 22px;
      box-shadow: 0 22px 56px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(255, 255, 255, 0.05);
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .modal-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid #373e47; padding-bottom: 12px; }
    .modal-head h2 { margin: 0; font-size: 17px; }
    .modal.monitor-modal {
      width: 96vw;
      max-width: 1660px;
      height: 92vh;
      max-height: 92vh;
      padding: 0;
      gap: 0;
      overflow: hidden;
      background: #232830;
      border-color: #484f58;
    }
    .monitor-modal-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      padding: 10px 14px;
      background: #2b313b;
      border-bottom: 1px solid #444c56;
      flex-shrink: 0;
    }
    .monitor-modal-head h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .monitor-modal-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .monitor-modal-frame {
      flex: 1;
      width: 100%;
      height: 100%;
      border: 0;
      background: #232830;
    }
    .field { display: flex; flex-direction: column; gap: 5px; }
    .field label { font-size: 12px; font-weight: 600; color: #c9d1d9; }
    .field input, .field select, .field textarea {
      width: 100%;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      font-size: 13px;
      font-family: inherit;
    }
    .field textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; min-height: 84px; resize: vertical; }
    .form-grid { display: grid; grid-template-columns: 1fr 140px; gap: 10px; }
    .tabs { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .tab-btn.active { background: #1f6feb33; border-color: #1f6feb; color: #79c0ff; }
    .ob-list { display: flex; flex-direction: column; gap: 8px; }
    .ob-item {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 12.5px;
    }
    .ob-item-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .ob-strip.clickable { cursor: pointer; transition: border-color 0.15s, background 0.15s; }
    .ob-strip.clickable:hover { border-color: #388bfd; background: #131c2e; }
    .stale-strip {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      padding: 7px 10px;
      border-radius: 8px;
      background: #2b2111;
      border: 1px solid #d29922;
      color: #f0c674;
      font-size: 12px;
    }
    .ob-details { margin-top: 4px; }
    .ob-details summary { cursor: pointer; color: #79c0ff; font-size: 11.5px; user-select: none; }
    .ob-json {
      margin: 6px 0 0;
      padding: 8px 10px;
      border-radius: 7px;
      background: #090c10;
      border: 1px solid #21262d;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      color: #c9d1d9;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 220px;
      overflow: auto;
    }
    .ob-json a { color: #58a6ff; text-decoration: underline; }
    .docs-links { display: inline-flex; gap: 5px; flex-wrap: wrap; align-items: center; justify-content: center; font-size: 11px; color: #8b949e; }
    .docs-links a.doc-md-link, .docs-links a.preview-chip {
      color: #79c0ff;
      text-decoration: none;
      padding: 2px 7px;
      border-radius: 999px;
      background: #0d1117;
      border: 1px solid #21262d;
      transition: border-color 0.12s ease, background 0.12s ease;
    }
    .docs-links a.doc-md-link:hover, .docs-links a.preview-chip:hover {
      border-color: #58a6ff;
      background: #1f6feb22;
      color: #a5d6ff;
      text-decoration: none;
    }
    .docs-empty { font-size: 11px; color: #6e7681; }
    .docs-help-btn { width: 22px; height: 22px; font-size: 11px; flex-shrink: 0; }
    .docs-help-callout {
      background: #2b2111;
      border: 1px solid #d29922;
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 12.5px;
      line-height: 1.48;
      color: #f0c674;
    }
    .docs-help-callout strong { color: #ffd97d; }
    .doc-preview-modal-box { max-width: 760px; width: 92vw; max-height: 82vh; }
    .doc-preview-head-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .doc-preview-head-actions .btn, .doc-preview-head-actions button { padding: 4px 9px; font-size: 11.5px; }
    .doc-pin-btn.pinned { background: #1f6feb33; border-color: #388bfd; color: #79c0ff; }
    .md-body {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 9px;
      padding: 14px 16px;
      overflow: auto;
      max-height: 62vh;
      font-size: 13px;
      line-height: 1.55;
      color: #e6edf3;
    }
    .md-body h1, .md-body h2, .md-body h3, .md-body h4 { margin: 14px 0 8px; color: #f0f6fc; line-height: 1.3; }
    .md-body h1 { font-size: 18px; border-bottom: 1px solid #21262d; padding-bottom: 5px; margin-top: 2px; }
    .md-body h2 { font-size: 15.5px; border-bottom: 1px solid #21262d; padding-bottom: 4px; }
    .md-body h3 { font-size: 14px; }
    .md-body p { margin: 7px 0; }
    .md-body ul, .md-body ol { margin: 6px 0 10px 20px; padding: 0; }
    .md-body li { margin: 3px 0; }
    .md-body code { background: #21262d; padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: #79c0ff; }
    .md-body pre { background: #090c10; border: 1px solid #21262d; border-radius: 7px; padding: 10px 12px; overflow: auto; margin: 8px 0; }
    .md-body pre code { background: transparent; padding: 0; color: #e6edf3; font-size: 11.5px; }
    .md-body blockquote { margin: 8px 0; padding: 4px 12px; border-left: 3px solid #30363d; color: #8b949e; }
    .md-body hr { border: 0; border-top: 1px solid #21262d; margin: 12px 0; }
    .md-body a { color: #58a6ff; text-decoration: underline; }
    .alert-btn.active { background: #1f6feb33; border-color: #388bfd; color: #79c0ff; }
    a.railway-pill { text-decoration: none; color: #c9d1d9; }
    a.railway-pill:hover { border-color: #58a6ff; color: #f0f6fc; }
    .nw-preview {
      font-size: 11.5px;
      color: #8b949e;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 6px;
      padding: 6px 9px;
    }
    .nw-status {
      display: none;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 12.5px;
      line-height: 1.45;
    }
    .nw-status.info { display: block; background: #1f6feb22; border: 1px solid #1f6feb; color: #79c0ff; }
    .nw-status.ok { display: block; background: #23863626; border: 1px solid #2ea043; color: #7ee787; }
    .nw-status.err { display: block; background: #da363326; border: 1px solid #f85149; color: #ff7b72; }
    .nw-links { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
    .nw-help-panel {
      display: none;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 9px;
      padding: 11px 13px;
    }
    .nw-help-panel.open { display: block; }
    .nw-help-btn.active { border-color: #58a6ff; background: #1f6feb33; color: #79c0ff; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top-live-row">
      <h1>🏗️ CC Dispatch Works</h1>
      <div class="top-live-controls">
        <span id="heartbeat-pill" class="pill"><span class="dot green pulse"></span>Live</span>
        <button id="pause-refresh-btn" type="button" style="padding:3px 10px;font-size:11.5px;border-radius:999px" data-tip="Pause or resume automatic dashboard refresh polling.">⏸ Pause Refresh</button>
        <button id="refresh-btn" type="button" style="padding:3px 10px;font-size:11.5px;border-radius:999px">🔄 Refresh Now</button>
        <button id="live-bar-help-btn" type="button" class="help-circle" data-open-group-help="live-bar" data-tip="Help: Live polling cadence, Pause Refresh, and Refresh Now." aria-label="Live Refresh Controls Help">?</button>
      </div>
    </div>
    <div class="top-info-row sub">
      <span class="pill">Domain: ${escapeHtml(domain)}</span>
      <span id="summary-pill" class="pill">Loading Works...</span>
      <span id="fleet-railway-pill" class="pill" style="display:none"></span>
      <span id="fleet-turns-pill" class="pill" style="display:none"></span>
      <span id="fleet-orders-pill" class="pill" style="display:none"></span>
      <button id="guidebooks-pill-btn" type="button" class="pill" style="cursor:pointer;display:none" title="Works operative Guidebook Templates (cc-dispatch-guidebooks)">📚 Guidebooks (0)</button>
      <a id="shared-playbook-link" href="#" target="_blank" rel="noopener noreferrer" class="pill doc-md-link" data-doc-preview="1" data-doc-shared="PLAYBOOK.md" style="display:none;text-decoration:none;color:#9ecbff" data-tip="Works-wide Shared Super Playbook (shared/PLAYBOOK.md) — click to preview (Cmd/Ctrl-click for GitHub)">📖 Playbook</a>
      <button id="works-access-pill-btn" type="button" class="pill" style="cursor:pointer" data-tip="Manage who can access THIS Works (Dashboard, Crew terminals, and Previews) via Cloudflare Access One-Time PIN — isolated from other Works and tunnels.">👥 Access</button>
      <button id="top-info-help-btn" type="button" class="help-circle" data-open-group-help="works-info" style="margin-left:auto" data-tip="Help: Works telemetry bar — Domain, Crew summary, Railway spend, Turns, Orders, Guidebooks, Shared Playbook, and Works Access." aria-label="Works Info Bar Help">?</button>
    </div>
    <header>
      <div class="title-row">
        <div class="this-works-bar">
          ${org ? `<span class="this-works-pill">This Works: <strong>${escapeHtml(org)}</strong></span>` : ''}
          <span id="active-projects-pill" class="pill" style="display:none;font-size:12px;font-weight:600"></span>
          <button id="attention-badge" type="button" class="badge warn" style="display:none;cursor:pointer" data-tip="Open Unified Attention Queue — Blocked/Waiting crews, Open External Waits, Super Suggested Prompts, and Suggestion Box Inbox."></button>
        </div>
        <div class="works-create-bar" aria-label="Create and help actions">
          <button id="open-quick-project-btn" class="primary" type="button" data-tip="Quickly create a new Road Project stub (ready immediately for Crews, Target Repos, and API Keys).">+ Project</button>
          <button id="open-new-project-btn" type="button" data-tip="Launch Commissioner (New Project Stand-Up or Ongoing Review), or manage active long-lived Commissioner tokens.">🏛️ + Commissioner</button>
          <button id="open-new-worker-btn" type="button" data-tip="Provision an isolated Crew under an existing Road Project (Cloudflare Tunnel + Railway container + /workspace volume).">🛠️ + New Crew</button>
          <button id="open-works-help-btn" type="button" class="help-circle" data-open-group-help="works-create" data-tip="Help: Creating Projects, launching Commissioner, and provisioning Crews (launch Supers directly on each Crew card)." aria-label="Create &amp; Provision Actions Help">?</button>
        </div>
      </div>
      <div class="controls">
        <a id="suggestion-box-link" href="/suggestion-box" class="btn" data-tip="Open Suggestion Box triage to review incoming ideas and route them as Work Orders or new Projects.">💡 Suggestion Box</a>
        <a id="hippocampus-pill-link" href="#" target="_blank" rel="noopener noreferrer" class="btn" style="display:none;color:#9ecbff" title="Connected standalone Hippocampus hub (Work Orders, Ideas, Context &amp; News)">🧠 Hippocampus</a>
        <button id="open-new-order-btn" type="button">📝 + New Order</button>
        <button id="open-orderbook-btn" type="button">📋 Orderbook &amp; Progress</button>
        <button id="alerts-toggle-btn" class="alert-btn" type="button" title="Desktop notifications & subtle chime for Operator Feedback or Stale Orders">🔕 Alerts</button>
        <button id="dispatch-tools-help-btn" type="button" class="help-circle" data-open-group-help="dispatch-tools" style="margin-left:auto" data-tip="Help: Suggestion Box, Hippocampus, Work Orders, Orderbook &amp; Progress, and Desktop Alerts." aria-label="Dispatch Tools Bar Help">?</button>
      </div>
    </header>

    <div id="banner" class="banner" role="status"></div>
    <main id="fleet-grid" class="projects-stack">
      <div class="empty">Loading Road Projects and Crews in this Works...</div>
    </main>
    <section id="plan-bar" class="plan-bar"></section>
  </div>

  <!-- Native Per-Works Cloudflare Access Modal -->
  <div id="works-access-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="wa-modal-title">
    <div class="modal" style="max-width:600px">
      <div class="modal-head">
        <h2 id="wa-modal-title">👥 Works Access (Cloudflare Zero Trust)</h2>
        <button type="button" data-close-modal="works-access-modal">✕</button>
      </div>
      <div style="font-size:12.5px;color:#8b949e;line-height:1.45">
        Grant specific people email One-Time PIN access strictly to <strong>this Works&rsquo; hostnames</strong> (never exposing other Works or tunnels in your Cloudflare account). New Crews are synced automatically.
      </div>
      <div id="wa-status" style="font-size:12px;min-height:16px;color:#8b949e"></div>
      <form id="wa-add-form" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <input id="wa-email-input" type="email" required placeholder="teammate@example.com" autocomplete="off" style="flex:1;min-width:200px" />
        <select id="wa-role-select" style="width:auto">
          <option value="operator">Operator (Dashboard + Terminals + Previews)</option>
          <option value="preview">Preview Only (Crew Previews only)</option>
        </select>
        <button id="wa-add-btn" type="submit" class="primary">+ Grant Access</button>
      </form>
      <div id="wa-members-list" style="display:flex;flex-direction:column;gap:6px;max-height:240px;overflow-y:auto"></div>
      <div id="wa-hosts-box" style="background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:9px 11px;font-size:11.5px;color:#8b949e;line-height:1.5"></div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;border-top:1px solid #21262d">
        <button id="wa-sync-btn" type="button">🔄 Sync to Cloudflare Now</button>
        <button type="button" data-close-modal="works-access-modal">Close</button>
      </div>
    </div>
  </div>

  <!-- Quick Create Road Project Stub Modal -->
  <div id="quick-project-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="qp-modal-title">
    <div class="modal" style="max-width:520px">
      <div class="modal-head">
        <h2 id="qp-modal-title">🛣️ New Road Project</h2>
        <button type="button" data-close-modal="quick-project-modal">✕</button>
      </div>
      <form id="quick-project-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="field">
          <label for="qp-slug">Project Slug (lowercase with hyphens)</label>
          <input id="qp-slug" type="text" required pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="e.g. billing-v2" autocomplete="off" />
          <div id="qp-slug-status" style="font-size:11.5px;min-height:16px;color:#8b949e"></div>
        </div>
        <div class="field">
          <label for="qp-name">Display Name (optional)</label>
          <input id="qp-name" type="text" placeholder="Defaults to slug" autocomplete="off" />
        </div>
        <div class="field">
          <label for="qp-brief">Short Description (optional)</label>
          <textarea id="qp-brief" placeholder="Quick summary of this Road Project (you can launch 🏛️ Commissioner anytime later to scope strategy &amp; docs)..."></textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="quick-project-modal">Cancel</button>
          <button id="qp-submit-btn" type="submit" class="primary">Create Project</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Unified Operator Attention Queue Modal -->
  <div id="attention-queue-modal" class="modal-backdrop">
    <div class="modal" style="max-width:680px">
      <div class="modal-head">
        <h2>🔔 Unified Attention Queue</h2>
        <button type="button" data-close-modal="attention-queue-modal">✕</button>
      </div>
      <div id="attention-queue-body" style="display:flex;flex-direction:column;gap:10px;max-height:70vh;overflow-y:auto">
        <div style="color:var(--muted);font-size:13px">All clear — nothing needs your input right now.</div>
      </div>
    </div>
  </div>

  <!-- Launch / Revise Commissioner Project Brief & Manage Active Links Modal -->
  <div id="new-project-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2>🏛️ Commissioner — Scoping &amp; Review</h2>
        <div style="display:inline-flex;align-items:center;gap:6px">
          <button type="button" class="help-circle" data-open-group-help="commissioner-launch" data-tip="Help: How to launch a Works Project Commissioner, convert an existing chat thread, manage scoped 1-year tokens, and connect Gemini or Codex." aria-label="Launch Commissioner Help">?</button>
          <button type="button" data-close-modal="new-project-modal">✕</button>
        </div>
      </div>
      <div id="dnp-tabs" style="display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid #373e47;padding-bottom:8px">
        <button type="button" class="primary" data-dnp-tab="revise">📋 Existing Project</button>
        <button type="button" data-dnp-tab="new">➕ New Project</button>
        <button type="button" data-dnp-tab="sessions">🔗 Active Tokens <span id="dnp-sessions-count" style="opacity:0.8"></span></button>
      </div>

      <form id="dash-new-project-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="field">
          <label for="dnp-slug">Project Slug (unused, lowercase with hyphens)</label>
          <input id="dnp-slug" type="text" required pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="e.g. acme-billing" autocomplete="off" />
          <div id="dnp-slug-status" style="font-size:11.5px;min-height:16px;color:var(--muted)"></div>
        </div>
        <div class="field">
          <label for="dnp-title">Seed Idea / One-Liner</label>
          <input id="dnp-title" type="text" required placeholder="e.g. Billing portal with usage alerts" autocomplete="off" />
        </div>
        <div class="field">
          <label for="dnp-notes">Context / Notes (optional — pre-loaded into the Commissioner prompt)</label>
          <textarea id="dnp-notes" placeholder="Optional context, constraints, or rough thoughts..."></textarea>
        </div>
        <label class="toggle-label" style="display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border-radius:8px;background:#0d1117;border:1px solid #30363d;color:#e6edf3">
          <input id="dnp-convert-chat" type="checkbox" style="width:auto;margin-top:2px" />
          <span>
            <strong>Convert Existing Chat to a Commissioner</strong>
            <span style="display:block;font-size:11.5px;color:#8b949e;margin-top:2px">Tailors the prompt to paste into an existing brainstorming thread so the Commissioner absorbs what you already discussed instead of starting from scratch.</span>
          </span>
        </label>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="new-project-modal">Cancel</button>
          <button id="dnp-submit-btn" type="submit" class="primary">Create Project &amp; Generate Prompt</button>
        </div>
      </form>

      <form id="dash-revise-project-form" style="display:none;flex-direction:column;gap:12px">
        <div class="field">
          <label for="drp-project-select">Existing Project</label>
          <select id="drp-project-select">
            <option value="">Loading projects...</option>
          </select>
        </div>
        <div class="field" id="drp-custom-wrap" style="display:none">
          <label for="drp-custom-slug">Or Enter Project Slug</label>
          <input id="drp-custom-slug" type="text" pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="e.g. acme-billing" autocomplete="off" />
        </div>
        <div class="field">
          <label for="drp-notes">Starting Context / Notes</label>
          <textarea id="drp-notes" required placeholder="Brief context, goals, or starting instructions for this Project's Commissioner..."></textarea>
        </div>
        <label class="toggle-label" style="display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border-radius:8px;background:#0d1117;border:1px solid #30363d;color:#e6edf3">
          <input id="drp-convert-chat" type="checkbox" style="width:auto;margin-top:2px" />
          <span>
            <strong>Convert Existing Chat to a Commissioner</strong>
            <span style="display:block;font-size:11.5px;color:#8b949e;margin-top:2px">Tailors the prompt to paste into an existing brainstorming thread — synthesizes prior chat context and reconciles it with live Project docs.</span>
          </span>
        </label>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="new-project-modal">Cancel</button>
          <button id="drp-submit-btn" type="submit" class="primary">Generate Commissioner Prompt</button>
        </div>
      </form>

      <div id="dnp-sessions-panel" style="display:none;flex-direction:column;gap:10px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div style="font-size:12px;color:var(--muted)">Each Commissioner prompt embeds a 1-year scoped token pinned strictly to one Project in SQLite. Revoke a token anytime to block further posts.</div>
          <button type="button" id="dnp-sessions-refresh-btn">Refresh</button>
        </div>
        <div id="dnp-sessions-list" style="display:flex;flex-direction:column;gap:8px;max-height:340px;overflow-y:auto"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="new-project-modal">Close</button>
        </div>
      </div>

      <div id="dnp-result" style="display:none;flex-direction:column;gap:10px">
        <div id="dnp-result-msg" style="padding:9px 12px;border-radius:8px;background:#052e16;border:1px solid #16a34a;color:#bbf7d0;font-size:13px"></div>
        <label class="toggle-label" style="display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border-radius:8px;background:#0d1117;border:1px solid #30363d;color:#e6edf3">
          <input id="dnp-result-convert-chat" type="checkbox" style="width:auto;margin-top:2px" />
          <span>
            <strong>Convert Existing Chat to a Commissioner</strong>
            <span style="display:block;font-size:11.5px;color:#8b949e;margin-top:2px">Toggle anytime to switch the kickoff prompt below between a fresh Commissioner chat and converting an existing thread.</span>
          </span>
        </label>
        <div style="font-size:12px;color:var(--muted)">Paste the prompt below into Gemini, Codex, Claude, or ChatGPT — it already includes your scoped 1-year token and Project context. Doc updates automatically preserve prior versions (<code>.r1.md</code>, <code>.r2.md</code>):</div>
        <div id="dnp-post-url-wrap" style="display:none;flex-direction:column;gap:4px">
          <div style="font-size:11px;color:var(--muted);font-weight:600">Scoped Commissioner POST URL (fallback — token is already inside the prompt):</div>
          <div style="display:flex;gap:6px;align-items:center">
            <input id="dnp-post-url" type="text" readonly style="flex:1;font-family:ui-monospace,monospace;font-size:11.5px" />
            <button type="button" id="dnp-copy-url-btn">Copy URL</button>
          </div>
          <div style="font-size:11px;color:var(--muted)"><strong>MCP setup (No auth):</strong> Once per Gemini/Claude/ChatGPT account (NOT per Works): <code>https://commissioners.cc-dispatch.app/mcp</code> (<em>Works Project Commissioner Specs MCP</em>). Once per Works: <code>https://cc-dispatch-works.${escapeHtml(domain)}/mcp/project</code> (calls require the scoped 1-year token above).</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" id="dnp-gemini-btn" class="primary">🎙️ Copy &amp; Open Gemini</button>
          <a id="dnp-claude-link" href="#" target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;padding:7px 12px;border-radius:8px;border:1px solid var(--border);background:var(--panel-2);color:var(--text);text-decoration:none;font-size:13px;font-weight:600">Open in Claude ↗</a>
          <a id="dnp-chatgpt-link" href="#" target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;padding:7px 12px;border-radius:8px;border:1px solid var(--border);background:var(--panel-2);color:var(--text);text-decoration:none;font-size:13px;font-weight:600">Open in ChatGPT ↗</a>
        </div>
        <details style="font-size:12px;color:var(--muted)">
          <summary style="cursor:pointer;color:#79c0ff">View / copy kickoff prompt</summary>
          <pre id="dnp-prompt-box" style="margin:6px 0 0;padding:10px 12px;border-radius:8px;background:#0d1117;border:1px solid #30363d;color:#cbd5e1;font-size:12px;white-space:pre-wrap;word-break:break-word"></pre>
          <div style="margin-top:6px"><button type="button" id="dnp-copy-btn">Copy Prompt</button></div>
        </details>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="new-project-modal">Done</button>
        </div>
      </div>
    </div>
  </div>

  <!-- Crew Superintendent ("Super") Modal — 1:1 per Crew -->
  <div id="new-super-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2 id="ns-title">👷 Crew Super</h2>
        <button type="button" data-close-modal="new-super-modal">✕</button>
      </div>
      <div style="font-size:12.5px;color:#8b949e;line-height:1.45">
        Each Crew has at most <strong>1 active Superintendent (&ldquo;Super&rdquo;)</strong>. Launching a new Super shift automatically ends any prior active shift on this Crew (zero stale shift pile-up).
      </div>
      <div id="ns-current-wrap" style="display:none;flex-direction:column;gap:8px;padding:10px 12px;border-radius:8px;background:#0d1117;border:1px solid #30363d">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="badge ok" style="font-size:10.5px">Active Super</span>
            <strong id="ns-current-label" style="font-size:13px;color:#e6edf3"></strong>
          </div>
          <span id="ns-current-activity" style="font-size:11.5px;color:#8b949e"></span>
        </div>
        <div id="ns-current-id" style="font-family:ui-monospace,monospace;font-size:11px;color:#8b949e"></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" id="ns-current-copy-prompt" style="padding:4px 9px;font-size:11.5px">📋 Copy Active Prompt</button>
          <button type="button" id="ns-current-copy-id" style="padding:4px 9px;font-size:11.5px">📋 Copy ID</button>
          <button type="button" id="ns-current-end-btn" style="padding:4px 9px;font-size:11.5px;border-color:#991b1b;color:#fca5a5">⏹ End Shift (Park Unsupervised)</button>
        </div>
      </div>
      <form id="new-super-form" style="display:flex;flex-direction:column;gap:11px">
        <div class="form-grid">
          <div class="field">
            <label for="ns-project-select">Road Project (required)</label>
            <select id="ns-project-select" required>
              <option value="">Loading Road Projects...</option>
            </select>
            <div id="ns-project-hint" style="font-size:11.5px;min-height:15px;color:#8b949e"></div>
          </div>
          <div class="field">
            <label for="ns-crew-select">Crew (required — 1:1 Super)</label>
            <select id="ns-crew-select" required>
              <option value="">Select a Crew...</option>
            </select>
          </div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="ns-machine-select">Machine Setup</label>
            <select id="ns-machine-select">
              <option value="same">Same Machine (existing Works / cc-dispatch-super workspace)</option>
              <option value="other">Another Machine / First Time (clone cc-dispatch-super)</option>
            </select>
          </div>
          <div class="field">
            <label for="ns-label">Shift Label (optional)</label>
            <input id="ns-label" type="text" placeholder="e.g. Primary Shift, Night Shift, Bug Bash" autocomplete="off" />
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="new-super-modal">Cancel</button>
          <button type="submit" id="ns-register-btn" class="primary">👷 Launch New Super Shift &amp; Generate Prompt</button>
        </div>
      </form>
      <div id="ns-result-wrap" style="display:none;flex-direction:column;gap:8px">
        <div id="ns-registered-msg" style="padding:8px 11px;border-radius:8px;background:#052e16;border:1px solid #16a34a;color:#bbf7d0;font-size:12.5px"></div>
        <div class="help-prompt-box">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11.5px;color:#8b949e;flex-wrap:wrap">
            <span id="ns-steps-label">Open your workspace → new chat renamed to your Crew → paste:</span>
            <button type="button" id="ns-copy-btn" class="primary">📋 Copy Super Prompt</button>
          </div>
          <pre id="ns-prompt-box" class="help-prompt-pre"></pre>
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;border-top:1px solid #21262d">
        <a href="/import" class="btn" style="font-size:12px">📥 Manual Stand-Up Bundle Import (/import)</a>
        <button type="button" data-close-modal="new-super-modal">Done</button>
      </div>
    </div>
  </div>

  <!-- Contextual Pill-Group Help Modal -->
  <div id="works-help-modal" class="modal-backdrop" style="z-index:1200">
    <div class="modal">
      <div class="modal-head">
        <h2 id="works-help-title">❓ CC Dispatch Works Guide</h2>
        <button type="button" data-close-modal="works-help-modal">✕</button>
      </div>
      <div id="works-help-intro" style="font-size:12.5px;color:#8b949e;line-height:1.45;display:none"></div>
      <ul id="works-help-list" class="help-list">
        <li><span class="help-key">🛣️ + Project</span><span>Instantly create an empty <strong>Road Project</strong> stub so you can attach Target/Reference Repos, API Keys, and Crews right away.</span></li>
        <li><span class="help-key">🏛️ + Commissioner</span><span>Launch a voice or text <strong>Commissioner</strong> session (New Project Stand-Up or Ongoing Review) with a long-lived (1-year, revocable anytime) scoped <code>/mcp/project</code> token to audit/author <code>northstar.md</code>, <code>manifesto.md</code>, <code>geometry.md</code>, reusable Guidebooks, and per-crew docs (with automatic <code>.r1.md</code>/<code>.r2.md</code> revisioning).</span></li>
        <li><span class="help-key">🛠️ + New Crew</span><span>Provision an isolated Railway Crew container (<strong>🚧 Roadwork</strong> or <strong>🔧 Utility</strong>) under an existing Road Project &mdash; both get a private <code>nexus-&lt;slug&gt;</code> repo and launch in <code>/workspace/corhub/nexus</code>.</span></li>
        <li><span class="help-key">👷 Crew Super</span><span>Each Crew has its own 1:1 <strong>Superintendent (&ldquo;Super&rdquo;)</strong> launched directly from the <strong>👷 Super</strong> button on its Crew card. Launching a new shift automatically ends any prior shift on that Crew.</span></li>
      </ul>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;border-top:1px solid #21262d">
        <div id="works-help-footer-links" style="display:flex;gap:8px;flex-wrap:wrap">
          <a href="/suggestion-box" class="btn" style="font-size:12px">💡 Suggestion Box</a>
          <a href="/import" class="btn" style="font-size:12px">📥 Stand-Up Import</a>
          ${superRuntimeRepoUrl ? `<a href="${escapeHtml(superRuntimeRepoUrl)}/tree/main/voice-standup" target="_blank" rel="noopener noreferrer" class="btn" style="font-size:12px">🎙️ Commissioner Docs ↗</a>` : ''}
        </div>
        <button type="button" data-close-modal="works-help-modal">Close</button>
      </div>
    </div>
  </div>

  <!-- Edit / Archive Road Project Modal -->
  <div id="rp-edit-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2 id="rp-edit-title">⚙️ Edit Road Project</h2>
        <button type="button" data-close-modal="rp-edit-modal">✕</button>
      </div>
      <form id="rp-edit-form" style="display:flex;flex-direction:column;gap:12px">
        <input id="rpe-slug" type="hidden" />
        <div class="field">
          <label for="rpe-name">Display Name</label>
          <input id="rpe-name" type="text" required autocomplete="off" />
        </div>
        <div class="field">
          <label for="rpe-brief">Project Brief / Summary</label>
          <textarea id="rpe-brief" placeholder="Short summary shown in the Road Project header..."></textarea>
        </div>
        <div class="field">
          <label for="rpe-status">Status</label>
          <select id="rpe-status">
            <option value="briefing">Briefing</option>
            <option value="active">Active</option>
            <option value="paused">Paused</option>
            <option value="archived">Archived (hidden from Dashboard)</option>
          </select>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <button type="button" id="rpe-archive-btn" style="border-color:#991b1b;color:#fca5a5">🗄️ Archive Road Project</button>
          <div style="display:flex;gap:8px">
            <button type="button" data-close-modal="rp-edit-modal">Cancel</button>
            <button type="submit" id="rpe-save-btn" class="primary">Save Changes</button>
          </div>
        </div>
      </form>
    </div>
  </div>

  <!-- Inspect / Manage Road Project Crew Supers Rollup Modal -->
  <div id="rp-supers-modal" class="modal-backdrop">
    <div class="modal" style="max-width:680px;max-height:90vh;overflow-y:auto">
      <div class="modal-head">
        <h2 id="rp-supers-title">👷 Crew Supers</h2>
        <button type="button" data-close-modal="rp-supers-modal">✕</button>
      </div>
      <div style="font-size:12px;color:#8b949e">
        <strong>1 Super per Crew (1:1).</strong> Each Crew has at most 1 active Super shift (launching a new shift automatically ends the prior shift on that Crew). Each Super ID doubles as <code>--source</code> for Super-to-Super Dispatch orders (<code>/api/orders/super</code>).
      </div>
      <div id="rp-supers-list" style="display:flex;flex-direction:column;gap:8px;max-height:440px;overflow-y:auto"></div>
      <div style="display:flex;justify-content:flex-end;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;border-top:1px solid #21262d">
        <button type="button" data-close-modal="rp-supers-modal">Close</button>
      </div>
    </div>
  </div>

  <!-- Road Project Repo Admin & Encrypted FGT Vault Modal -->
  <div id="rp-repos-modal" class="modal-backdrop">
    <div class="modal" style="max-width:800px;max-height:90vh;overflow-y:auto">
      <div class="modal-head">
        <h2 id="rpr-title">📦 Project Repos &amp; Tokens</h2>
        <button type="button" data-close-modal="rp-repos-modal">✕</button>
      </div>
      <div style="font-size:12px;color:#8b949e;line-height:1.45">
        Register repositories once at the Road Project level and administer their optional <strong>AES-256-GCM encrypted Fine-Grained GitHub Tokens (FGT)</strong> — both R/W and RO tokens are optional (reference-only repos need only an RO token). Assign repos to individual crews from each Crew card's <strong>📦 Repos</strong> button.
      </div>
      <div id="rpr-target-org-bar" style="padding:9px 11px;border-radius:9px;background:#0d1117;border:1px solid #30363d;display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span style="color:#8b949e">Ops Org (<code style="font-size:11px">super-docs</code> / <code style="font-size:11px">nexus-*</code>):</span>
            <strong id="rpr-ops-org-label" style="color:#c9d1d9">—</strong>
            <span style="color:#484f58">|</span>
            <span style="color:#8b949e">Target Org:</span>
            <strong id="rpr-target-org-label" style="color:#7ee787">—</strong>
            <span id="rpr-target-org-tok-badge"></span>
          </div>
          <button type="button" id="rpr-toggle-target-org-btn" style="padding:3px 9px;font-size:11px">⚙️ Change Target Org</button>
        </div>
        <form id="rpr-target-org-form" style="display:none;flex-direction:column;gap:8px;padding-top:8px;border-top:1px solid #21262d">
          <div style="font-size:11.5px;color:#8b949e">Leave Target Org blank to inherit the Works Ops Org. Set a separate GitHub org (and optional org-scoped PAT) to keep <code>super-docs</code>/<code>nexus-*</code> separate from Target repos.</div>
          <div class="form-grid">
            <div class="field">
              <label for="rpr-target-org-input">Target GitHub Org / Owner (blank = Works Ops Org)</label>
              <input id="rpr-target-org-input" type="text" placeholder="e.g. acme-prod (or leave blank)" autocomplete="off" />
            </div>
            <div class="field">
              <label for="rpr-target-org-token">Target Org GitHub PAT (optional, AES-256-GCM encrypted)</label>
              <input id="rpr-target-org-token" type="password" placeholder="github_pat_... (blank = keep existing / use Works token)" autocomplete="off" />
            </div>
          </div>
          <div style="display:flex;justify-content:flex-end;gap:6px">
            <button type="button" id="rpr-target-org-cancel" style="padding:4px 9px;font-size:11.5px">Cancel</button>
            <button type="submit" id="rpr-target-org-save" class="primary" style="padding:4px 10px;font-size:11.5px">💾 Save Target Org</button>
          </div>
        </form>
      </div>
      <div id="rpr-status" class="nw-status" role="status"></div>
      <div id="rpr-list" style="display:flex;flex-direction:column;gap:10px"></div>

      <form id="rpr-add-form" style="display:flex;flex-direction:column;gap:10px;padding:12px;border-radius:10px;background:#161b22;border:1px solid #30363d">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:13px;color:#f0f6fc">➕ Add Repository to Road Project</strong>
          <a class="btn" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer" style="padding:4px 10px;font-size:11.5px;border-color:#2ea043;color:#7ee787">↗ Create Fine-Grained Token on GitHub</a>
        </div>
        <div id="rpr-org-repo-wrap" class="field" style="display:none">
          <label for="rpr-org-repo-select" id="rpr-org-repo-label">Pick Existing Target Repo from Target Org</label>
          <select id="rpr-org-repo-select"></select>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="rpr-repo-input">Repository (<code>owner/repo</code> or GitHub URL)</label>
            <input id="rpr-repo-input" name="repo" required placeholder="e.g. 2ndcortex-labs/acme-app" autocomplete="off" />
          </div>
          <div class="field">
            <label for="rpr-branch-input">Default Branch</label>
            <input id="rpr-branch-input" name="defaultBranch" value="main" placeholder="main" autocomplete="off" />
          </div>
        </div>
        <label id="rpr-create-gh-wrap" for="rpr-create-gh" style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;color:#c9d1d9">
          <input id="rpr-create-gh" name="createOnGitHub" type="checkbox" style="width:auto;margin:0;accent-color:#2ea043" />
          <span>Create private repo on GitHub first (seeded with <code>README.md</code> on <code>main</code> via <code>GITHUB_ADMIN_TOKEN</code>)</span>
        </label>

        <div id="rpr-fgt-guide" style="background:#0d1117;border:1px solid #30363d;border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;font-size:11.5px;color:#c9d1d9;line-height:1.45">
          <div style="font-weight:700;color:#79c0ff">🔑 GitHub Fine-Grained Token (FGT) Setup Guide <span style="font-weight:400;color:#8b949e">(both R/W and RO are optional — add only what this repo needs)</span></div>
          <div style="display:flex;flex-direction:column;gap:4px">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong style="color:#f0f6fc">1. Target (R/W) Token Name <span style="color:#8b949e;font-weight:500">(optional — for read/write Target seats)</span>:</strong>
              <code id="rpr-rw-name-preview" style="color:#7ee787;background:#161b22;padding:2px 6px;border-radius:4px">ccw-proj-repo-rw</code>
              <button type="button" id="rpr-copy-rw-name" style="padding:2px 7px;font-size:11px">📋 Copy Name</button>
            </div>
            <div style="color:#8b949e;padding-left:12px">
              Open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer" style="color:#79c0ff">github.com/settings/personal-access-tokens/new</a> → paste Token Name → <strong>Resource owner:</strong> <code id="rpr-owner-preview">2ndcortex-labs</code> → <strong>Repository access:</strong> <em>Only select repositories</em> → pick <code id="rpr-full-preview">owner/repo</code> → <strong>Repository permissions:</strong> <code>Contents: Read and write</code> + <code>Pull requests: Read and write</code> → <strong>Generate token</strong>.
            </div>
          </div>
          <div style="display:flex;flex-direction:column;gap:4px;padding-top:6px;border-top:1px solid #21262d">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong style="color:#f0f6fc">2. Reference (RO) Token Name <span style="color:#fcd34d;font-weight:600">(optional, encouraged — sufficient alone for ref repos)</span>:</strong>
              <code id="rpr-ro-name-preview" style="color:#93c5fd;background:#161b22;padding:2px 6px;border-radius:4px">ccw-proj-repo-ro</code>
              <button type="button" id="rpr-copy-ro-name" style="padding:2px 7px;font-size:11px">📋 Copy Name</button>
            </div>
            <div style="color:#8b949e;padding-left:12px">
              Create an FGT with the RO name scoped to <code id="rpr-full-preview-ro">owner/repo</code> with <strong>Repository permissions:</strong> <code>Contents: Read-only</code> only. Enforces true read-only at GitHub (in addition to the container's local push guard) for Crews holding a Reference seat.
            </div>
          </div>
        </div>

        <div class="form-grid">
          <div class="field">
            <label for="rpr-rw-token">Target FGT (R/W — optional, write-only)</label>
            <input id="rpr-rw-token" name="rwToken" type="password" placeholder="github_pat_... (skip for ref-only repos or /github-auth)" autocomplete="off" />
          </div>
          <div class="field">
            <label for="rpr-ro-token">Reference FGT (RO — optional, encouraged)</label>
            <input id="rpr-ro-token" name="roToken" type="password" placeholder="github_pat_... (sufficient alone for reference repos)" autocomplete="off" />
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="rp-repos-modal">Close</button>
          <button type="submit" id="rpr-add-submit" class="primary">➕ Add Repo to Project</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Crew-Level Repo Assignment Modal (assign Road Project repos to a specific Crew) -->
  <div id="crew-repos-modal" class="modal-backdrop">
    <div class="modal" style="max-width:740px;max-height:90vh;overflow-y:auto">
      <div class="modal-head">
        <h2 id="cr-title">📦 Assign Repos</h2>
        <div style="display:flex;gap:8px;align-items:center">
          <button type="button" id="cr-manage-project-btn" style="padding:4px 10px;font-size:11.5px">⚙️ Manage Project Repos</button>
          <button type="button" data-close-modal="crew-repos-modal">✕</button>
        </div>
      </div>
      <div id="cr-subtitle" style="font-size:12px;color:#8b949e;line-height:1.45">
        Assign Road Project repositories to this Crew as <strong>🛠️ Target (R/W)</strong> or <strong>📖 Reference (RO)</strong>. Saving pushes the matching project FGT over the private tunnel, configures URL-scoped git auth, and clones missing repos into <code>/workspace/&lt;repo&gt;</code>.
      </div>
      <div id="cr-status" class="nw-status" role="status"></div>
      <div id="cr-list" style="display:flex;flex-direction:column;gap:8px"></div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:6px;border-top:1px solid #21262d">
        <button type="button" id="cr-sync-all-btn">🔄 Sync All Attached</button>
        <button type="button" data-close-modal="crew-repos-modal">Close</button>
      </div>
    </div>
  </div>

  <!-- Project-Wide API Provider Vault & 3-Tier Chief Model Routing Modal -->
  <div id="rp-providers-modal" class="modal-backdrop">
    <div class="modal" style="max-width:780px;max-height:90vh;overflow-y:auto">
      <div class="modal-head">
        <h2 id="rpp-title">🔑 Project API Keys &amp; 3-Tier Defaults</h2>
        <div style="display:inline-flex;align-items:center;gap:6px">
          <button type="button" class="help-circle" data-open-group-help="ai-gateway-routing" data-tip="Help: How Project Default API Keys (Cloudflare AI Gateway BYOK) and 3-Tier Model Assignment work for Chief (Main Session Agent) and Workers (Sub-Agents)." aria-label="Project API Keys and 3-Tier Model Assignment Help">?</button>
          <button type="button" data-close-modal="rp-providers-modal">✕</button>
        </div>
      </div>
      <div style="font-size:12px;color:#8b949e;line-height:1.45">
        <strong>Project Defaults</strong> for all Crews in this Project set to <strong>API Keys</strong> billing mode (override any Crew individually via <strong>💳 Billing</strong>). Traffic routes exclusively through this Works&rsquo; 1:1 <strong>Cloudflare AI Gateway (BYOK)</strong> — zero raw LLM API keys are stored in D1, GSM, or Crew containers. Manage keys in Cloudflare AI Gateway and set the default <code>opus</code> / <code>sonnet</code> / <code>haiku</code> tiers for <strong>Chief (Main Session Agent)</strong> and <strong>Workers (Sub-Agents)</strong> below.
      </div>
      ${env.CF_AI_GATEWAY_ID && env.CF_ACCOUNT_ID ? `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:9px 12px;border-radius:8px;background:#0d1a2d;border:1px solid #1f6feb66;font-size:12px;color:#c9d1d9">
        <div><strong>☁️ Works AI Gateway (BYOK):</strong> <code>${escapeHtml(String(env.CF_AI_GATEWAY_ID))}</code> — add Anthropic / OpenRouter keys under <em>Provider Keys</em> in Cloudflare.</div>
        <a href="https://dash.cloudflare.com/${encodeURIComponent(String(env.CF_ACCOUNT_ID))}/ai/ai-gateway/gateways/${encodeURIComponent(String(env.CF_AI_GATEWAY_ID))}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size:11.5px;white-space:nowrap">Manage BYOK Keys &amp; Logs ↗</a>
      </div>` : `
      <div style="padding:9px 12px;border-radius:8px;background:#2b1f0d;border:1px solid #d2992266;font-size:12px;color:#e3b341">
        <strong>⚠ Works AI Gateway not bound yet:</strong> Add <code>AI Gateway: Edit</code> + <code>AI Gateway: Run</code> to your Works Cloudflare API token and re-run <code>deploy-dispatch.sh</code>.
      </div>`}
      <div id="rpp-status" class="nw-status" role="status"></div>

      <div style="display:flex;flex-direction:column;gap:8px">
        <strong style="font-size:12.5px;color:#f0f6fc">1. Available AI Gateway Providers (Multiple Allowed)</strong>
        <div id="rpp-list" style="display:flex;flex-direction:column;gap:6px"></div>
      </div>

      <form id="rpp-add-form" style="display:flex;flex-direction:column;gap:10px;padding-top:10px;border-top:1px solid #21262d">
        <strong style="font-size:12.5px;color:#f0f6fc">2. Enable AI Gateway Provider for this Project</strong>
        <div style="font-size:11.5px;color:#8b949e">Enable one or more providers (e.g. Anthropic + OpenRouter) to make them selectable in Section 3 (Project Defaults) and per-Crew <strong>💳 Billing</strong> overrides. Keys are managed in Cloudflare AI Gateway (BYOK).</div>
        <div class="form-grid">
          <div class="field">
            <label for="rpp-preset">Provider Preset</label>
            <select id="rpp-preset">
              <option value="anthropic">Anthropic (AI Gateway BYOK)</option>
              <option value="openrouter">OpenRouter (AI Gateway BYOK)</option>
              <option value="cheaperinference">CheaperInference</option>
              <option value="openscale">OpenScale</option>
              <option value="custom">Custom AI Gateway Provider Slug</option>
            </select>
          </div>
          <div class="field">
            <label for="rpp-slug">AI Gateway Provider Slug</label>
            <input id="rpp-slug" type="text" required pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="e.g. anthropic or openrouter" autocomplete="off" />
          </div>
        </div>
        <input id="rpp-base-url" type="hidden" value="https://api.anthropic.com" />
        <input id="rpp-auth-scheme" type="hidden" value="cf-aig-byok" />
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="submit" id="rpp-add-submit" class="primary">➕ Enable Provider</button>
        </div>
      </form>

      <form id="rpp-routes-form" style="display:flex;flex-direction:column;gap:10px;padding-top:10px;border-top:1px solid #21262d">
        <strong style="font-size:12.5px;color:#f0f6fc">3. Project Default 3-Tier Model Assignment (<code>/model opus</code> · <code>sonnet</code> · <code>haiku</code>)</strong>
        <div style="font-size:11.5px;color:#8b949e"><code>opus</code> / <code>sonnet</code> / <code>haiku</code> are Claude Code&rsquo;s 3 built-in tier slots (heavy / default / fast) — map each slot to any enabled provider &amp; upstream model (including non-Anthropic models via OpenRouter). Inherited by all Crews in <strong>Project API Keys</strong> mode; leave Upstream Model blank to pass the requested Claude model ID through unchanged.</div>
        <div class="form-grid">
          <div class="field">
            <label for="rpp-route-opus-prov">🧠 Opus Tier — Provider</label>
            <select id="rpp-route-opus-prov"></select>
          </div>
          <div class="field">
            <label for="rpp-route-opus-model-sel">🧠 Opus Tier — Upstream Model</label>
            <select id="rpp-route-opus-model-sel"></select>
            <input id="rpp-route-opus-model" type="text" placeholder="custom model ID (e.g. anthropic/claude-opus-4-6)" autocomplete="off" style="display:none;margin-top:4px" />
          </div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="rpp-route-sonnet-prov">⚡ Sonnet Tier — Provider</label>
            <select id="rpp-route-sonnet-prov"></select>
          </div>
          <div class="field">
            <label for="rpp-route-sonnet-model-sel">⚡ Sonnet Tier — Upstream Model</label>
            <select id="rpp-route-sonnet-model-sel"></select>
            <input id="rpp-route-sonnet-model" type="text" placeholder="custom model ID (e.g. anthropic/claude-sonnet-4-6)" autocomplete="off" style="display:none;margin-top:4px" />
          </div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="rpp-route-haiku-prov">💨 Haiku Tier — Provider</label>
            <select id="rpp-route-haiku-prov"></select>
          </div>
          <div class="field">
            <label for="rpp-route-haiku-model-sel">💨 Haiku Tier — Upstream Model</label>
            <select id="rpp-route-haiku-model-sel"></select>
            <input id="rpp-route-haiku-model" type="text" placeholder="custom model ID (e.g. anthropic/claude-haiku-4-5)" autocomplete="off" style="display:none;margin-top:4px" />
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="rp-providers-modal">Close</button>
          <button type="submit" id="rpp-routes-submit" class="primary">💾 Save Project Defaults</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Crew-Level Billing & 3-Tier Override Modal -->
  <div id="crew-billing-modal" class="modal-backdrop">
    <div class="modal" style="max-width:660px;max-height:90vh;overflow-y:auto">
      <div class="modal-head">
        <h2 id="cb-title">💳 Crew Billing &amp; 3-Tier Overrides</h2>
        <div style="display:flex;gap:8px;align-items:center">
          <button type="button" id="cb-open-proj-btn" style="padding:4px 10px;font-size:11.5px">🔑 Project API Keys (Defaults)</button>
          <button type="button" data-close-modal="crew-billing-modal">✕</button>
        </div>
      </div>
      <div id="cb-subtitle" style="font-size:12px;color:#8b949e;line-height:1.45">
        Switch this Crew between <strong>Claude Sub (OAuth)</strong> and <strong>Project API Keys (AI Gateway BYOK)</strong> with zero Railway restarts (run <code>/exit</code> + <strong>Resume Session</strong> to apply to a running session).
      </div>
      <div id="cb-status" class="nw-status" role="status"></div>
      <form id="cb-form" style="display:flex;flex-direction:column;gap:10px">
        <div class="field">
          <label for="cb-mode">Billing Mode</label>
          <select id="cb-mode">
            <option value="claude-sub">👤 Claude Sub (Interactive OAuth)</option>
            <option value="broker">🔑 Project API Keys (AI Gateway BYOK — 3-Tier Defaults)</option>
          </select>
        </div>
        <div id="cb-overrides-wrap" style="display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:8px;background:#0d1117;border:1px solid #30363d">
          <div class="field" style="padding-bottom:8px;border-bottom:1px solid #21262d">
            <label for="cb-default-prov">Crew Provider Override (Quick-Apply to all 3 tiers, or inherit Project Defaults below)</label>
            <select id="cb-default-prov"></select>
          </div>
          <strong style="font-size:12px;color:#e6edf3">Per-Tier Overrides for Chief (Main Session Agent) &amp; Workers (Sub-Agents)</strong>
          <div style="font-size:11.5px;color:#8b949e"><code>opus</code> / <code>sonnet</code> / <code>haiku</code> are Claude Code&rsquo;s 3 built-in tier slots (heavy / default / fast) — remap any slot to any enabled provider &amp; upstream model, or leave on <em>inherit Project Default</em>.</div>
          <div class="form-grid">
            <div class="field"><label for="cb-opus-prov">🧠 Opus Tier — Provider</label><select id="cb-opus-prov"></select></div>
            <div class="field">
              <label for="cb-opus-model-sel">🧠 Opus Tier — Upstream Model</label>
              <select id="cb-opus-model-sel"></select>
              <input id="cb-opus-model" type="text" placeholder="custom model ID" autocomplete="off" style="display:none;margin-top:4px" />
            </div>
          </div>
          <div class="form-grid">
            <div class="field"><label for="cb-sonnet-prov">⚡ Sonnet Tier — Provider</label><select id="cb-sonnet-prov"></select></div>
            <div class="field">
              <label for="cb-sonnet-model-sel">⚡ Sonnet Tier — Upstream Model</label>
              <select id="cb-sonnet-model-sel"></select>
              <input id="cb-sonnet-model" type="text" placeholder="custom model ID" autocomplete="off" style="display:none;margin-top:4px" />
            </div>
          </div>
          <div class="form-grid">
            <div class="field"><label for="cb-haiku-prov">💨 Haiku Tier — Provider</label><select id="cb-haiku-prov"></select></div>
            <div class="field">
              <label for="cb-haiku-model-sel">💨 Haiku Tier — Upstream Model</label>
              <select id="cb-haiku-model-sel"></select>
              <input id="cb-haiku-model" type="text" placeholder="custom model ID" autocomplete="off" style="display:none;margin-top:4px" />
            </div>
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="crew-billing-modal">Close</button>
          <button type="submit" id="cb-submit" class="primary">💾 Save &amp; Sync to Crew</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Works Guidebook Templates Modal -->
  <div id="guidebooks-modal" class="modal-backdrop">
    <div class="modal" style="max-width:680px">
      <div class="modal-head">
        <h2>📚 Works Guidebook Templates</h2>
        <button type="button" data-close-modal="guidebooks-modal">✕</button>
      </div>
      <div style="font-size:12px;color:#8b949e;line-height:1.45">
        Works-level reusable guidebook templates in <code>cc-dispatch-guidebooks</code> (curated by Commissioners &amp; Operators and drawn upon to create mandated Project-level guidebooks in <code>projects/&lt;project&gt;/guidebooks/</code>).
      </div>
      <div id="gb-org-ref-bar" style="display:none;align-items:center;gap:8px;flex-wrap:wrap;background:#0d1a2d;border:1px solid #1f6feb66;border-radius:8px;padding:8px 10px;font-size:11.5px;color:#c9d1d9"></div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:#0d1117;border:1px solid #30363d;border-radius:8px;padding:8px 10px">
        <span style="font-size:11.5px;color:#8b949e">Org Store URL:</span>
        <code id="gb-endpoint-url" style="font-size:11.5px;color:#79c0ff;flex:1;min-width:180px;word-break:break-all"></code>
        <span id="gb-token-badge" class="pill" style="font-size:11px"></span>
        <button type="button" id="gb-copy-url-btn" style="padding:4px 9px;font-size:11.5px">📋 Copy URL</button>
      </div>
      <div id="gb-templates-list" style="display:flex;flex-direction:column;gap:8px;max-height:360px;overflow-y:auto"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:4px;border-top:1px solid #21262d">
        <button type="button" id="gb-refresh-btn">🔄 Refresh</button>
        <button type="button" data-close-modal="guidebooks-modal">Close</button>
      </div>
    </div>
  </div>

  <!-- Provision New Crew Modal -->
  <div id="new-worker-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2>🚀 Provision New Crew</h2>
        <div style="display:flex;gap:8px;align-items:center">
          <button id="nw-help-btn" type="button" class="help-circle nw-help-btn" data-tip="Show field guide &amp; post-provisioning checklist" aria-label="Provision Crew Help">?</button>
          <button type="button" data-close-modal="new-worker-modal">✕</button>
        </div>
      </div>
      <div id="nw-help-panel" class="nw-help-panel">
        <ul class="help-list">
          <li><span class="help-key">Crew Slug</span><span>Lowercase letters, digits, and hyphens (e.g. <code>client-alpha</code>). Creates Railway project <code>cc-&lt;slug&gt;</code>, a persistent <code>/workspace</code> volume, private preview URL <code>https://&lt;slug&gt;-preview.${escapeHtml(domain)}</code>, and Cloudflare Tunnel <code>https://&lt;slug&gt;.${escapeHtml(domain)}</code>.</span></li>
          <li><span class="help-key">Crew Type</span><span><strong>🚧 Roadwork (Corhub)</strong> installs the full Roadwork framework in <code>/workspace/corhub/nexus</code> (<strong>Chief (Main Session Agent)</strong> + <strong>Workers (Sub-Agents)</strong>). <strong>🔧 Utility</strong> starts in a lightweight stub <code>/workspace/corhub/nexus</code> (plain Claude Code with <code>/workspace</code> access &amp; automatic promotion to Roadwork if upgraded later).</span></li>
          <li><span class="help-key">Nexus Repo</span><span>For both <strong>Roadwork</strong> and <strong>Utility</strong> crews, automatically creates (or idempotently reuses) private GitHub repo <code>&lt;org&gt;/nexus-&lt;slug&gt;</code> seeded with <code>README.md</code> on <code>main</code> and injects <code>NEXUS_GIT_REMOTE</code> into Railway (ready for Corhub init immediately on Roadwork, or clean future promotion on Utility). Requires <code>SCL_GITHUB_ADMIN_TOKEN</code> in GSM (Fine-Grained PAT with <code>Administration</code> + <code>Contents</code> Read &amp; Write).</span></li>
          <li><span class="help-key">Billing Mode</span><span><strong>👤 Claude Sub</strong> is best for interactive, human-guided work (persists OAuth on <code>/workspace</code>; enables Remote Control). <strong>🔑 Project API Keys (AI Gateway BYOK)</strong> is recommended for API-billed crews: crews inherit the Project&rsquo;s 3-Tier Model Assignment defaults (<code>opus</code>/<code>sonnet</code>/<code>haiku</code> for <strong>Chief (Main Session Agent)</strong> and <strong>Workers (Sub-Agents)</strong>), never receive raw upstream keys, route exclusively through this Works&rsquo; 1:1 <strong>Cloudflare AI Gateway (BYOK)</strong>, and can be switched or overridden anytime via <strong>💳 Billing</strong> with zero Railway restarts.</span></li>
          <li><span class="help-key">Initial Work</span><span>Optional first task queued straight into the Dispatch Orderbook so it appears in the crew card's <strong>WORK</strong> section immediately.</span></li>
          <li><span class="help-key">Image (Adv.)</span><span>Pre-built GHCR crew image (defaults to <code>${escapeHtml(defaultWorkerImage(env))}</code>). Make sure the GHCR package is published &amp; Public (or <code>GHCR_TOKEN</code> is synced).</span></li>
          <li><span class="help-key">Next Steps</span><span>Wait ~30–60s for Railway to boot → click <strong>Connect GitHub</strong> (<code>/github-auth</code>) → click <strong>Open Terminal</strong> to sign in (if Claude Sub) &amp; start rolling.</span></li>
        </ul>
      </div>
      <form id="new-worker-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="field">
          <label for="nw-project-select">Road Project (required — Crews always belong to a Road Project)</label>
          <select id="nw-project-select" name="project_slug" required>
            <option value="">Loading Road Projects...</option>
          </select>
          <div id="nw-project-super-hint" style="font-size:11.5px;min-height:16px;color:#8b949e"></div>
        </div>
        <div id="nw-planes-wrap" class="field" style="display:none">
          <label>Planes from <code>geometry.md</code> (click to auto-fill Crew Slug &amp; Type)</label>
          <div id="nw-planes-chips" style="display:flex;gap:6px;flex-wrap:wrap"></div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="nw-slug">Crew Slug</label>
            <input id="nw-slug" name="slug" required pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="e.g. client-alpha" autocomplete="off" />
          </div>
          <div class="field">
            <label for="nw-flavor">Crew Type</label>
            <select id="nw-flavor" name="workerFlavor">
              <option value="roadwork" selected>🚧 Roadwork (Corhub / Full Crew)</option>
              <option value="utility">🔧 Utility (Lightweight / stub corhub/nexus)</option>
            </select>
          </div>
        </div>
        <div id="nw-nexus-wrap" class="field" style="background:#161b22;border:1px solid #30363d;border-radius:8px;padding:9px 11px;gap:4px">
          <label for="nw-create-nexus" style="display:flex;align-items:center;gap:8px;cursor:pointer;color:#e6edf3;font-size:12.5px;font-weight:600;margin:0">
            <input id="nw-create-nexus" name="createNexusRepo" type="checkbox" checked style="width:auto;margin:0;accent-color:#2ea043" />
            <span id="nw-nexus-label">Auto-create private GitHub repo <code>nexus-&lt;slug&gt;</code> (<code>README.md</code> on <code>main</code>)</span>
          </label>
          <div id="nw-nexus-hint" style="font-size:11.5px;color:#8b949e;padding-left:22px"></div>
        </div>
        <div id="nw-repos-wrap" class="field" style="display:none;background:#161b22;border:1px solid #30363d;border-radius:8px;padding:9px 11px;gap:6px">
          <label style="margin:0;color:#e6edf3;font-size:12px;font-weight:600">📦 Attach Road Project Target / Reference Repos (optional)</label>
          <div id="nw-repos-list" style="display:flex;flex-direction:column;gap:6px"></div>
        </div>
        <div class="field">
          <label for="nw-billing">Billing Mode</label>
          <select id="nw-billing" name="billingMode">
            <option value="interactive" selected>👤 Claude Sub (Interactive OAuth)</option>
            <option value="broker">🔑 Project API Keys (AI Gateway BYOK — 3-Tier Defaults)</option>
            <option value="anthropic-api">💳 Anthropic API Key (direct)</option>
            <option value="openrouter">🔀 OpenRouter (direct)</option>
          </select>
        </div>
        <div id="nw-preview" class="nw-preview">Railway: cc-&lt;slug&gt; (Roadwork) · URL: https://&lt;slug&gt;.${escapeHtml(domain)}/terminal</div>
        <div id="nw-api-fields" class="form-grid" style="display:none">
          <div class="field">
            <label for="nw-api-key">API Key (sent directly to Railway env, never stored in D1)</label>
            <input id="nw-api-key" name="apiKey" type="password" placeholder="sk-ant-... or sk-or-..." autocomplete="off" />
          </div>
          <div class="field">
            <label for="nw-model">Model Override (optional)</label>
            <input id="nw-model" name="model" placeholder="e.g. anthropic/claude-sonnet-4" autocomplete="off" />
          </div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="nw-work-title">Initial Work Item (optional)</label>
            <input id="nw-work-title" name="initialWorkTitle" placeholder="e.g. Stand up landing page & CI" />
          </div>
          <div class="field">
            <label for="nw-prio">Initial Work Priority</label>
            <select id="nw-prio" name="priority">
              <option value="0">P0 · Critical</option>
              <option value="1">P1 · High</option>
              <option value="2" selected>P2 · Normal</option>
              <option value="3">P3 · Background</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="nw-work-notes">Initial Work Notes (optional)</label>
          <textarea id="nw-work-notes" name="initialWorkDetails" style="min-height:58px" placeholder="Optional repo URL, acceptance criteria, or brief..."></textarea>
        </div>
        <details class="ob-details">
          <summary>Advanced: Pre-built Crew Container Image</summary>
          <div class="field" style="margin-top:8px">
            <label for="nw-image">GHCR / Docker Image</label>
            <input id="nw-image" name="image" placeholder="${escapeHtml(defaultWorkerImage(env))}" value="${escapeHtml(defaultWorkerImage(env))}" autocomplete="off" />
          </div>
        </details>
        <div id="nw-status" class="nw-status" role="status"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="new-worker-modal">Close</button>
          <button id="nw-submit-btn" type="submit" class="primary">🚀 Provision Crew</button>
        </div>
      </form>
    </div>
  </div>

  <!-- New / Edit Work Order Modal -->
  <div id="new-order-modal" class="modal-backdrop" style="z-index:1100">
    <div class="modal">
      <div class="modal-head">
        <h2 id="new-order-modal-title">Enqueue New Work Order</h2>
        <button type="button" data-close-modal="new-order-modal">✕</button>
      </div>
      <form id="new-order-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="form-grid">
          <div class="field">
            <label for="ord-slug">Target Crew Slug</label>
            <input id="ord-slug" name="worker_slug" list="worker-slugs-list" required placeholder="e.g. test-worker" autocomplete="off" />
            <datalist id="worker-slugs-list"></datalist>
          </div>
          <div class="field">
            <label for="ord-prio">Priority</label>
            <select id="ord-prio" name="priority">
              <option value="0">P0 · Critical</option>
              <option value="1">P1 · High</option>
              <option value="2" selected>P2 · Normal</option>
              <option value="3">P3 · Background</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label for="ord-title">Order Title</label>
          <input id="ord-title" name="title" required placeholder="e.g. Build marketing site for Acme Dental" />
        </div>
        <div class="field">
          <label for="ord-ref">External Ref (optional idempotency key)</label>
          <input id="ord-ref" name="external_ref" placeholder="e.g. stripe-inv-1234" />
        </div>
        <div class="field">
          <label for="ord-payload">Payload JSON (optional spec, repo URL, brief)</label>
          <textarea id="ord-payload" name="payload" placeholder='{"repo":"https://github.com/org/site","brief":"..."}'>{}</textarea>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" data-close-modal="new-order-modal">Cancel</button>
          <button id="ord-submit-btn" type="submit" class="primary">Submit Work Order</button>
        </div>
      </form>
    </div>
  </div>

  <!-- Orderbook & Progress Feed Modal -->
  <div id="orderbook-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2>📋 Dispatch Orderbook &amp; Progress Feed <span class="pill">60d retention</span></h2>
        <button type="button" data-close-modal="orderbook-modal">✕</button>
      </div>
      <div class="tabs">
        <button type="button" id="tab-orders" class="tab-btn active">Work Orders</button>
        <button type="button" id="tab-progress" class="tab-btn">Progress Feed</button>
        <select id="ob-filter-slug" class="prio-select" style="margin-left:auto">
          <option value="">All Crews</option>
        </select>
        <button type="button" id="ob-refresh-btn">Refresh</button>
      </div>
      <div id="ob-modal-body" class="ob-list">
        <div class="tick-empty">Loading...</div>
      </div>
    </div>
  </div>

  <!-- Read-Only Markdown Preview Modal (opens on click over any .md chip) -->
  <div id="doc-preview-modal" class="modal-backdrop" style="z-index:1150">
    <div id="doc-preview-box" class="modal doc-preview-modal-box">
      <div class="modal-head">
        <h2 id="doc-preview-title" style="font-size:14.5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace">📄 Document Preview</h2>
        <div class="doc-preview-head-actions">
          <button id="doc-pin-btn" class="doc-pin-btn" type="button" data-tip="Pin preview open so moving the cursor away does not close it.">📌 Pin</button>
          <a id="doc-view-gh" class="btn" href="#" target="_blank" rel="noopener noreferrer">View on GitHub ↗</a>
          <a id="doc-edit-gh" class="btn primary" href="#" target="_blank" rel="noopener noreferrer">✏️ Edit</a>
          <button type="button" data-close-modal="doc-preview-modal">✕</button>
        </div>
      </div>
      <div id="doc-preview-body" class="md-body">Loading...</div>
    </div>
  </div>

  <!-- Super Docs Concept & Setup Help Modal -->
  <div id="docs-help-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2 id="docs-help-title">📄 Super Docs Guide</h2>
        <button type="button" data-close-modal="docs-help-modal">✕</button>
      </div>
      <div class="docs-help-callout">
        <strong>Complete these docs before assigning a Super!</strong> Super Docs are read by the <strong>Super session</strong> (running in Antigravity or Codex) to define <em>how the Super should lead this crew to its intended destination</em>. Assigning a Super onto empty stubs leaves an ephemeral Super without a destination, quality bar, or escalation boundaries.
      </div>
      <div class="help-prompt-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11.5px;color:#8b949e;flex-wrap:wrap;">
          <span><strong>Guided Setup (Recommended):</strong> Paste into a <code>cc-super</code> session (Antigravity / Codex)</span>
          <div style="display:flex;gap:6px;align-items:center">
            <button id="docs-help-copy-btn" type="button" class="primary" style="padding:3px 9px;font-size:11px;">📋 Copy Prompt</button>
            <a id="docs-help-gh-link" class="btn" href="#" target="_blank" rel="noopener noreferrer" style="padding:3px 9px;font-size:11px;">Open in GitHub ↗</a>
          </div>
        </div>
        <pre id="docs-help-prompt" class="help-prompt-pre"></pre>
      </div>
      <ul class="help-list">
        <li><span class="help-key">Where They Live</span><span id="docs-help-arch">Stored in your Works&rsquo; private <code>super-docs</code> GitHub repo in a 2-tier layout: <strong>Project tier</strong> (<code>projects/&lt;project&gt;/</code>) and <strong>Super crew-plane tier</strong> (<code>projects/&lt;project&gt;/crews/&lt;slug&gt;/</code>) — strictly separate from each crew&rsquo;s <code>nexus-&lt;slug&gt;</code> and Target repos. Works-wide policy lives in <code>shared/PLAYBOOK.md</code>. The Road Project header shows Project docs (<code>northstar</code>, <code>manifesto</code>, <code>geometry</code>, plus cross-plane <code>DECISIONS</code>); Super docs (<code>BRIEF</code>, <code>PLAYBOOK_local</code>, <code>HANDOFF</code>, local <code>DECISIONS</code>) live inside the <strong>👷 Supers modal</strong>; Crew cards display only <strong><code>📜 crew charter</code></strong>.</span></li>
        <li><span class="help-key">How Super Uses Them</span><span>Every Super shift is <strong>ephemeral</strong> (can switch between Antigravity, Codex, or hosts anytime) and leads an entire <strong>Road Project</strong>. On Turn 1 it runs <code>super-docs.sh project-hydrate &lt;project&gt;</code> to load <code>shared/PLAYBOOK.md</code>, Project docs, and all Crew plane docs, directs Chief in the Operator&rsquo;s voice (never revealing <code>super-docs</code>), and saves updated handoff/decisions via <code>super-docs.sh save</code> at shift end.</span></li>
        <li><span class="help-key">Complete Before Leading</span><span><strong>Project tier:</strong> <code>northstar.md</code> (destination &amp; done) · <code>manifesto.md</code> (principles &amp; red lines) · <code>geometry.md</code> (planes, Crew Types &amp; tech stacks). <strong>Crew plane tier:</strong> <code>charter.md</code> (self-contained Build-System contract seeded to the Crew) · <code>BRIEF.md</code> (live operational scope &amp; repos) · <code>PLAYBOOK_local.md</code> (plane-specific overrides to <code>shared/PLAYBOOK.md</code>).</span></li>
        <li><span class="help-key">Auto-Updated by Super</span><span><strong><code>HANDOFF.md</code></strong> (shift-to-shift baton) and <strong><code>DECISIONS.md</code></strong> (running decision log) are maintained automatically by the Super during &amp; at the end of shifts — optional before Shift 1 unless you already have prior state or locked-in decisions to note.</span></li>
        <li><span class="help-key">How to Author</span><span>Run the <strong><code>cc-super-docs</code></strong> router in a Super session (voice-friendly, 1 question/turn): <strong>Project tier</strong> via <code>cc-super-manifesto</code> → <code>cc-super-geometry</code>, then <strong>Crew plane tier</strong> via <code>cc-super-charter</code> → <code>cc-super-brief</code> → <code>cc-super-playbook</code>. Click any <code>.md</code> chip in the Road Project header to preview in-app (Cmd/Ctrl-click to open on GitHub).</span></li>
      </ul>
    </div>
  </div>

  <!-- Crew Card Help Modal -->
  <div id="card-help-modal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-head">
        <h2 id="card-help-title">Crew Guide</h2>
        <button type="button" data-close-modal="card-help-modal">✕</button>
      </div>
      <div id="card-help-snapshot" class="mode-strip" style="background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:8px 10px;"></div>
      <div class="help-prompt-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11.5px;color:#8b949e;">
          <span>Supers are assigned at the Road Project level (👷 + Super) — Cold Fallback Prompt (zero secrets)</span>
          <button type="button" id="card-help-copy-btn" class="primary">📋 Copy Full Prompt</button>
        </div>
        <pre id="card-help-prompt" class="help-prompt-pre"></pre>
      </div>
      <ul class="help-list">
        <li><span class="help-key">Top Billing Banner</span><span>Top-left <strong>SUB</strong> vs <strong>API</strong> pill (click to open <strong>💳 Billing</strong>). Shows Subscription account + <code>5h</code>/<code>7d</code> quota bars (with monotonic 20&ndash;120s Works-wide Sub send-slot spacing) when on Sub, or API provider + mapped <code>opus</code>/<code>sonnet</code>/<code>haiku</code> models when on API/Broker.</span></li>
        <li><span class="help-key">Status</span><span><strong>Super status</strong> (click <strong>✋ Operator Control</strong> to hand control back to the Super), <strong>Chat Mode</strong> (Chat / Advised / Auto), <strong>Crew Type</strong> (Roadwork / Utility), live <strong>State</strong> (Shell Idle / Get On Road / Working / Idle), Claude <strong>CC Mode</strong>, and live Railway cost.</span></li>
        <li><span class="help-key">Conversation</span><span>Side-by-side <strong>Super</strong> vs <strong>Claude Code</strong> liveness, context window fill &amp; turns (use <code>/autocompact 400k</code> in Terminal for ongoing token efficiency), and recent back-and-forth ticker.</span></li>
        <li><span class="help-key">Work</span><span>Click <strong>+ Work</strong> to queue a Dispatch work item for this crew; the box beside it displays up to 5 active/queued work items (click to open the full Orderbook).</span></li>
        <li><span class="help-key">Controls / Docs</span><span><strong>🔑 Secrets</strong> (<code>/tooling-secrets</code>), <strong>📦 Repos</strong> (assign Target/Reference seats), <strong>💳 Billing</strong> (switch Sub vs 3-Tier Broker &amp; pick provider/models), <strong>🔄 Sync Repos</strong>, <strong>Priority (P0–P3)</strong>, <strong>✋ Take Control</strong>, <strong>📜 crew charter</strong> (click to preview; Super-only docs live inside <strong>👷 Supers</strong>), <strong>🔗 nexus-&lt;slug&gt;</strong>, and <strong>🌐 Preview</strong> links.</span></li>
        <li><span class="help-key">Session (Bottom)</span><span><strong>Corhub / CC</strong> update advisory pills, <strong>▶ /exit</strong> (cleanly exit Claude to apply updates or billing changes), and <strong>▶ Resume Session</strong> (opens Terminal and resumes the persisted Claude Code session ID).</span></li>
      </ul>
    </div>
  </div>

  <!-- Single-Open Road Project Monitor / Unassigned Direct Chat Modal -->
  <div id="monitor-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="monitor-modal-title">
    <div class="modal monitor-modal">
      <div class="monitor-modal-head">
        <h2 id="monitor-modal-title">💬 Monitor</h2>
        <div class="monitor-modal-actions">
          <a id="monitor-modal-tab-link" class="btn" href="/monitor" target="_blank" rel="noopener noreferrer" style="padding:5px 10px;font-size:12px">↗ Open in Tab</a>
          <button id="monitor-modal-close" type="button" style="padding:5px 10px;font-size:12px">✕ Close</button>
        </div>
      </div>
      <iframe id="monitor-modal-frame" class="monitor-modal-frame" src="about:blank" title="Crew Monitor / Direct Chat"></iframe>
    </div>
  </div>

  <div id="tip-box" role="tooltip"></div>

  <script>
    const BASE_TITLE = ${JSON.stringify(baseTitle)};
    const DISPATCH_META = ${JSON.stringify(dispatchMeta)};
    const tipBoxEl = document.getElementById('tip-box');
    let tipTimer = null;
    function hideTip() {
      if (tipTimer) clearTimeout(tipTimer);
      tipTimer = null;
      if (tipBoxEl) tipBoxEl.classList.remove('visible');
    }
    function showTipFor(target) {
      const text = target && target.dataset ? target.dataset.tip : '';
      if (!text || !tipBoxEl) { hideTip(); return; }
      tipBoxEl.textContent = text;
      tipBoxEl.classList.add('visible');
      const rect = target.getBoundingClientRect();
      const tipRect = tipBoxEl.getBoundingClientRect();
      let left = rect.left + (rect.width / 2) - (tipRect.width / 2);
      left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));
      let top = rect.bottom + 64;
      if (top + tipRect.height > window.innerHeight - 8) {
        top = Math.max(8, rect.top - tipRect.height - 16);
      }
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
    document.addEventListener('pointerdown', hideTip);
    window.addEventListener('scroll', hideTip, true);
    const gridEl = document.getElementById('fleet-grid');
    const planBarEl = document.getElementById('plan-bar');
    const summaryEl = document.getElementById('summary-pill');
    const fleetRailwayEl = document.getElementById('fleet-railway-pill');
    const fleetTurnsEl = document.getElementById('fleet-turns-pill');
    const fleetOrdersEl = document.getElementById('fleet-orders-pill');
    const attentionEl = document.getElementById('attention-badge');
    const heartbeatEl = document.getElementById('heartbeat-pill');
    const bannerEl = document.getElementById('banner');
    const refreshBtn = document.getElementById('refresh-btn');
    const autoEl = document.getElementById('auto-refresh');
    const newWorkerModal = document.getElementById('new-worker-modal');
    const newWorkerForm = document.getElementById('new-worker-form');
    const openNewWorkerBtn = document.getElementById('open-new-worker-btn');
    const nwSlugEl = document.getElementById('nw-slug');
    const nwFlavorEl = document.getElementById('nw-flavor');
    const nwNexusWrapEl = document.getElementById('nw-nexus-wrap');
    const nwCreateNexusEl = document.getElementById('nw-create-nexus');
    const nwNexusLabelEl = document.getElementById('nw-nexus-label');
    const nwNexusHintEl = document.getElementById('nw-nexus-hint');
    const nwBillingEl = document.getElementById('nw-billing');
    const nwApiFieldsEl = document.getElementById('nw-api-fields');
    const nwApiKeyEl = document.getElementById('nw-api-key');
    const nwPreviewEl = document.getElementById('nw-preview');
    const nwImageEl = document.getElementById('nw-image');
    const nwStatusEl = document.getElementById('nw-status');
    const nwSubmitBtn = document.getElementById('nw-submit-btn');
    const nwHelpBtn = document.getElementById('nw-help-btn');
    const nwHelpPanel = document.getElementById('nw-help-panel');
    const docPreviewModal = document.getElementById('doc-preview-modal');
    const docPreviewBox = document.getElementById('doc-preview-box');
    const docPreviewTitle = document.getElementById('doc-preview-title');
    const docPreviewBody = document.getElementById('doc-preview-body');
    const docViewGh = document.getElementById('doc-view-gh');
    const docEditGh = document.getElementById('doc-edit-gh');
    const docPinBtn = document.getElementById('doc-pin-btn');
    const newOrderModal = document.getElementById('new-order-modal');
    const orderbookModal = document.getElementById('orderbook-modal');
    const newOrderForm = document.getElementById('new-order-form');
    const slugsListEl = document.getElementById('worker-slugs-list');
    const obFilterSlugEl = document.getElementById('ob-filter-slug');
    const obBodyEl = document.getElementById('ob-modal-body');
    const tabOrdersBtn = document.getElementById('tab-orders');
    const tabProgressBtn = document.getElementById('tab-progress');
    const alertsToggleBtn = document.getElementById('alerts-toggle-btn');
    let activeObTab = 'orders';
    let alertsEnabled = false;
    try { alertsEnabled = localStorage.getItem('cc_orch_alerts_enabled') === '1'; } catch {}
    const seenAlertKeys = new Set();
    let hasInitialFleetLoad = false;

    function syncAlertsBtn() {
      if (!alertsToggleBtn) return;
      alertsToggleBtn.classList.toggle('active', alertsEnabled);
      alertsToggleBtn.textContent = alertsEnabled ? '🔔 Alerts: ON' : '🔕 Alerts';
    }
    syncAlertsBtn();

    function playAlertChime() {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(660, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.12);
        gain.gain.setValueAtTime(0.06, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.26);
      } catch {}
    }

    function notifyNewAlerts(workers) {
      const currentKeys = new Set();
      const newMessages = [];
      for (const w of workers) {
        if (w.online && (w.operatorFeedback?.waiting || w.claudeState === 'waiting_operator')) {
          const k = 'fb:' + w.slug + ':' + (w.operatorFeedback?.id || w.operatorFeedback?.requestedAt || '1');
          currentKeys.add(k);
          if (hasInitialFleetLoad && !seenAlertKeys.has(k)) {
            newMessages.push(w.slug + ' needs Operator feedback' + (w.operatorFeedback?.question ? ': ' + w.operatorFeedback.question.slice(0, 80) : ''));
          }
        }
        if (w.online && w.staleOrder) {
          const k = 'stale:' + w.slug + ':' + w.staleOrder.orderId;
          currentKeys.add(k);
          if (hasInitialFleetLoad && !seenAlertKeys.has(k)) {
            newMessages.push(w.slug + ' has a stale order (' + w.staleOrder.orderId + ', silent ' + w.staleOrder.silentMinutes + 'm)');
          }
        }
      }
      seenAlertKeys.clear();
      currentKeys.forEach((k) => seenAlertKeys.add(k));
      hasInitialFleetLoad = true;
      if (!alertsEnabled || newMessages.length === 0) return;
      playAlertChime();
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          new Notification('CC Dispatch Works', { body: newMessages.join(' | ') });
        } catch {}
      }
    }

    function formatJsonWithLinks(obj) {
      if (!obj || (typeof obj === 'object' && Object.keys(obj).length === 0)) return '';
      const raw = esc(JSON.stringify(obj, null, 2));
      return raw.replace(new RegExp('https?://[^\\\\s"&<>]+', 'g'), (u) => '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + '</a>');
    }

    let latestData = null;
    let lastSyncedMs = 0;
    let currentIntervalMs = 15000;
    let pollTimer = null;
    const replyDrafts = new Map();
    const briefDrafts = new Map();
    let editingBriefSlug = '';
    let savingBriefSlug = '';

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtTokens(n) {
      const v = Number(n || 0);
      if (v >= 1_000_000) return (v / 1_000_000).toFixed(1) + 'M';
      if (v >= 1_000) return (v / 1_000).toFixed(1) + 'k';
      return String(v);
    }

    function fmtElapsed(iso) {
      if (!iso) return '—';
      const ms = Date.now() - Date.parse(iso);
      if (!Number.isFinite(ms) || ms < 0) return '0s';
      const sec = Math.floor(ms / 1000);
      if (sec < 60) return sec + 's';
      const min = Math.floor(sec / 60);
      const remS = sec % 60;
      if (min < 60) return min + 'm ' + String(remS).padStart(2, '0') + 's';
      const hr = Math.floor(min / 60);
      const remM = min % 60;
      if (hr < 24) return hr + 'h ' + remM + 'm';
      return Math.floor(hr / 24) + 'd ' + (hr % 24) + 'h';
    }

    function fmtUntil(iso) {
      if (!iso) return '—';
      const ms = Date.parse(iso) - Date.now();
      if (!Number.isFinite(ms)) return '—';
      if (ms <= 0) return 'now';
      const min = Math.floor(ms / 60000);
      if (min < 60) return min + 'm';
      const hr = Math.floor(min / 60);
      const remM = min % 60;
      if (hr < 24) return hr + 'h ' + remM + 'm';
      return Math.floor(hr / 24) + 'd ' + (hr % 24) + 'h';
    }

    function renderPlanBar(data) {
      const fp = data.fleetPlan || {};
      const accounts = Array.isArray(fp.claudeAccounts) && fp.claudeAccounts.length > 0
        ? fp.claudeAccounts
        : (fp.claude && (fp.claude.fiveHourPct !== null || fp.claude.sevenDayPct !== null || fp.claude.fableSevenDayPct !== null)
            ? [{ id: 'claude:default', label: 'Claude Sub', tier: '', crews: [], planUsage: fp.claude, planMode: fp.planMode || 'normal', weeklyPace: fp.weeklyPace || null }]
            : []);
      const op = fp.orchestrator;
      if (accounts.length === 0 && !op) {
        planBarEl.className = 'plan-bar';
        planBarEl.innerHTML = '';
        return;
      }

      const modeMap = {
        sprint: { cls: 'ok', label: '🚀 Reset Sprint' },
        conserve: { cls: 'warn', label: '🛡️ Conserve' },
        hard_cap: { cls: 'warn', label: '⛔ Hard Cap' },
        normal: { cls: 'blue', label: '✓ On Pace' },
      };
      const cells = [];

      for (const acct of accounts) {
        const cp = acct.planUsage || {};
        const pm = modeMap[acct.planMode || 'normal'] || modeMap.normal;
        const bars = [];

        if (cp.fiveHourPct !== null && cp.fiveHourPct !== undefined) {
          const pct = Math.min(100, Math.max(0, Number(cp.fiveHourPct)));
          const rem = Math.max(0, Math.round((100 - pct) * 10) / 10);
          const fill = pct >= 85 ? 'high' : (pct >= 70 ? 'mid' : 'low');
          const meta = pct + '% used · ' + rem + '% left' + (cp.fiveHourResetsAt ? ' · resets ' + fmtUntil(cp.fiveHourResetsAt) : '');
          bars.push(
            '<div class="plan-bar-group">' +
              '<div class="plan-bar-row"><span class="plan-bar-label">5h Window</span><span class="plan-bar-meta">' + esc(meta) + '</span></div>' +
              '<div class="meter-track"><div class="meter-fill ' + fill + '" style="width:' + pct + '%"></div></div>' +
            '</div>'
          );
        }

        if (cp.sevenDayPct !== null && cp.sevenDayPct !== undefined) {
          const allPct = Math.min(100, Math.max(0, Number(cp.sevenDayPct)));
          const allRem = Math.max(0, Math.round((100 - allPct) * 10) / 10);
          const allFill = allPct >= 85 ? 'high' : (allPct >= 70 ? 'mid' : 'low');
          const allMeta = allPct + '% used · ' + allRem + '% left' + (cp.sevenDayResetsAt ? ' · resets ' + fmtUntil(cp.sevenDayResetsAt) : '');
          bars.push(
            '<div class="plan-bar-group">' +
              '<div class="plan-bar-row"><span class="plan-bar-label">7d Usage</span><span class="plan-bar-meta">' + esc(allMeta) + '</span></div>' +
              '<div class="meter-track"><div class="meter-fill ' + allFill + '" style="width:' + allPct + '%"></div></div>' +
            '</div>'
          );
        }

        // Only render Fable bar when Claude Code statusLine actually reports a real Fable quota %
        if (cp.fableSevenDayPct !== null && cp.fableSevenDayPct !== undefined) {
          const fablePct = Math.min(100, Math.max(0, Number(cp.fableSevenDayPct)));
          const fableRem = Math.max(0, Math.round((100 - fablePct) * 10) / 10);
          const fableFill = fablePct >= 85 ? 'high' : (fablePct >= 70 ? 'mid' : 'low');
          const fableResetIso = cp.fableSevenDayResetsAt || cp.sevenDayResetsAt || '';
          const fableMeta = fablePct + '% used · ' + fableRem + '% left' + (fableResetIso ? ' · resets ' + fmtUntil(fableResetIso) : '');
          bars.push(
            '<div class="plan-bar-group">' +
              '<div class="plan-bar-row"><span class="plan-bar-label fable">7d Fable</span><span class="plan-bar-meta">' + esc(fableMeta) + '</span></div>' +
              '<div class="meter-track"><div class="meter-fill ' + fableFill + '" style="width:' + fablePct + '%"></div></div>' +
            '</div>'
          );
        }

        if (bars.length === 0) continue;
        const pace = acct.weeklyPace;
        const paceStr = pace ? ('Pace: ' + (pace.deltaPct >= 0 ? '+' : '') + pace.deltaPct + '% vs week') : 'Subscription quota';
        const crewList = Array.isArray(acct.crews) ? acct.crews : [];
        const crewsLabel = crewList.length > 0
          ? (crewList.length + ' crew' + (crewList.length === 1 ? '' : 's') + ': ' + crewList.join(', '))
          : 'Claude Sub';
        const acctTitle = '👤 ' + (acct.label || 'Claude Sub') + (acct.tier ? ' (' + acct.tier + ')' : '');

        cells.push(
          '<div class="plan-cell">' +
            '<div class="plan-head"><span title="' + esc(acct.email || acct.label || '') + '">' + esc(acctTitle) + '</span><span style="display:inline-flex;align-items:center;gap:6px"><span class="badge ' + pm.cls + '">' + pm.label + '</span><button type="button" class="help-circle" style="width:18px;height:18px;font-size:10px" data-open-group-help="plan-bar" data-tip="Help: Subscription quota windows, pacing modes, priority rationing, and monotonic Sub send-slot spacing." aria-label="Subscription Quota Help">?</button></span></div>' +
            bars.join('') +
            '<div class="plan-sub"><span>' + esc(paceStr) + '</span><span>' + esc(crewsLabel) + '</span></div>' +
          '</div>'
        );
      }

      if (op && (op.fiveHourPct !== null || op.sevenDayPct !== null)) {
        const parts = [];
        if (op.fiveHourPct !== null) parts.push('5h: ' + op.fiveHourPct + '% (' + Math.max(0, Math.round((100 - op.fiveHourPct) * 10) / 10) + '% left)');
        if (op.sevenDayPct !== null) parts.push('7d: ' + op.sevenDayPct + '% (' + Math.max(0, Math.round((100 - op.sevenDayPct) * 10) / 10) + '% left)');
        const primaryPct = Number(op.fiveHourPct ?? op.sevenDayPct ?? 0);
        const fill = primaryPct >= 85 ? 'high' : (primaryPct >= 70 ? 'mid' : 'low');
        cells.push(
          '<div class="plan-cell">' +
            '<div class="plan-head"><span>🧭 ' + esc(op.name || 'Codex') + ' Plan</span><span>' + esc(parts.join(' · ')) + '</span></div>' +
            '<div class="meter-track"><div class="meter-fill ' + fill + '" style="width:' + Math.min(100, primaryPct) + '%"></div></div>' +
            '<div class="plan-sub"><span>Resets in ' + esc(fmtUntil(op.fiveHourResetsAt || op.sevenDayResetsAt)) + '</span><span>Super quota</span></div>' +
          '</div>'
        );
      }

      planBarEl.className = cells.length ? 'plan-bar visible' : 'plan-bar';
      planBarEl.innerHTML = cells.join('');
    }

    function showBanner(type, text) {
      if (!text) {
        bannerEl.className = 'banner';
        bannerEl.textContent = '';
        return;
      }
      bannerEl.className = 'banner ' + type;
      bannerEl.textContent = text;
    }

    function roleMeta(sender) {
      switch (sender) {
        case 'ag': return { cls: 'ag', label: '👷 Super' };
        case 'human': return { cls: 'human', label: '👤 YOU' };
        case 'claude': return { cls: 'claude', label: '✦ CC' };
        case 'operator_req': return { cls: 'operator_req', label: '🔔 ASK' };
        default: return { cls: 'ag', label: '• ' + sender };
      }
    }

    function captureDrafts() {
      gridEl.querySelectorAll('input[data-reply-input]').forEach((inp) => {
        replyDrafts.set(inp.dataset.replyInput, inp.value);
      });
      gridEl.querySelectorAll('textarea[data-rp-brief-input]').forEach((ta) => {
        const slug = ta.dataset.rpBriefInput;
        if (slug) briefDrafts.set(slug, ta.value);
      });
    }

    function getCardStateClass(w) {
      if (!w.online) return { cardCls: 'state-offline', dotCls: 'off', badgeCls: 'muted', badgeText: 'Offline (' + w.tunnelStatus + ')' };
      if (w.operatorFeedback?.waiting || w.claudeState === 'waiting_operator') {
        return { cardCls: 'state-attention', dotCls: 'amber pulse', badgeCls: 'warn', badgeText: 'Needs Operator' };
      }
      if (w.claudeActivity === 'waiting_permission' || w.claudeActivity === 'waiting_input') {
        return { cardCls: 'state-attention', dotCls: 'amber pulse', badgeCls: 'warn', badgeText: w.claudeActivity === 'waiting_permission' ? 'Permission Prompt' : 'Waiting Input' };
      }
      if (w.orchestrationPaused) {
        const reasonSuffix = (w.pausedReason && w.pausedReason !== 'auto-barge' && w.pausedReason !== 'advised-chat' && w.pausedReason !== 'chat-only')
          ? ' (' + w.pausedReason + ')'
          : '';
        return { cardCls: 'state-barge', dotCls: 'purple', badgeCls: 'purple', badgeText: '✋ Operator Control' + reasonSuffix, clickableResume: true };
      }
      if (w.staleOrder) {
        return { cardCls: 'state-attention', dotCls: 'amber pulse', badgeCls: 'warn', badgeText: 'Stale Order · ' + w.staleOrder.silentMinutes + 'm' };
      }
      if (w.claudeActivity === 'working') {
        return { cardCls: 'state-working', dotCls: 'green pulse', badgeCls: 'ok', badgeText: 'Claude Working' };
      }
      return { cardCls: 'state-idle', dotCls: 'blue', badgeCls: 'blue', badgeText: 'Super: Active · ' + (w.claudeActivity || 'idle') };
    }

    function getWorkerModeBadge(w) {
      const term = w.terminal || {};
      const paneStatus = term.paneStatus || '';
      const bil = w.billing || { mode: 'interactive', credentialsPresent: false };
      if (!w.online) return { cls: 'muted', text: '○ State: Offline', tip: 'Crew tunnel is offline.' };
      if (paneStatus === 'shell_idle') {
        if (bil.mode === 'interactive' && bil.credentialsPresent === false) {
          return { cls: 'warn', text: '⚠ State: Login Needed', tip: 'Tmux shell is idle and interactive claude sub is not signed in yet. Open Terminal to log in.' };
        }
        return { cls: 'muted', text: '○ State: Shell Idle', tip: 'Tmux is at an idle bash shell (Claude not running yet). Opening Terminal auto-launches cc-launch.' };
      }
      if (paneStatus === 'busy') {
        return { cls: 'warn', text: '⚙ State: Running ' + (term.foregroundCommand || 'cmd'), tip: 'A non-Claude foreground command is running in tmux.' };
      }
      const isBare = w.workerFlavor === 'bare' || term.workerFlavor === 'bare';
      if (paneStatus === 'claude_running') {
        if (w.claudeActivity === 'working') {
          return { cls: 'ok', text: '● State: Working', tip: 'Claude Code is actively running a turn.' };
        }
        if (!isBare && term.nexusInitialized === false) {
          return { cls: 'warn', text: '🛣️ State: Get On Road', tip: 'Claude is idle and crew init is not complete yet (corhub/nexus is empty). Open Terminal and click Get On Road.' };
        }
        if (!isBare && term.needsResumeChecks) {
          return { cls: 'warn', text: '🔄 State: Get Back On Road', tip: 'Session resumed after restart — corhub expects launch checks L1–L8 before continuing.' };
        }
        return { cls: 'blue', text: '● State: Ready (Idle)', tip: isBare ? 'Utility Claude Code crew is running in /workspace and ready.' : 'Claude Code is running, initialized, and ready for the next instruction.' };
      }
      if (w.claudeActivity === 'working') return { cls: 'ok', text: '● State: Working', tip: 'Claude Code is actively running a turn.' };
      if (w.claudeActivity === 'idle') return { cls: 'blue', text: '● State: Ready (Idle)', tip: 'Claude Code is idle and ready.' };
      return { cls: 'muted', text: '○ State: ' + (w.claudeActivity || 'Standing By'), tip: 'Live crew session state.' };
    }

    function getClaudePermissionModeBadge(w) {
      const cc = (w.telemetry && w.telemetry.claude) || {};
      const cs = w.claudeSettings || {};
      const raw = String(cc.permissionMode || cs.permissionMode || '').trim();
      const key = raw.toLowerCase();
      if (key === 'auto') {
        return { cls: 'ok', text: '⚡ CC Mode: Auto', tip: 'Claude Code permission mode: auto (classifier vets routine actions automatically).' };
      }
      if (key === 'acceptedits') {
        return { cls: 'blue', text: '✏️ CC Mode: Accept Edits', tip: 'Claude Code permission mode: acceptEdits (auto-approves file edits; prompts for other commands).' };
      }
      if (key === 'plan') {
        return { cls: 'purple', text: '📋 CC Mode: Plan', tip: 'Claude Code permission mode: plan (read-only analysis until you approve a plan).' };
      }
      if (key === 'dontask') {
        return { cls: 'muted', text: "🚫 CC Mode: Don't Ask", tip: 'Claude Code permission mode: dontAsk (auto-denies tools that would require prompting).' };
      }
      if (key === 'bypasspermissions') {
        return { cls: 'warn', text: '⚠️ CC Mode: Bypass', tip: 'Claude Code permission mode: bypassPermissions (runs tools without prompting inside isolated container).' };
      }
      if (key === 'default' || key === 'manual') {
        return { cls: 'muted', text: '🔐 CC Mode: Manual', tip: 'Claude Code permission mode: default / manual (asks before running edits or commands).' };
      }
      return { cls: 'muted', text: '🔐 CC Mode: Manual (default)', tip: 'Claude Code permission mode (updates live on every hook turn; switch with Shift+Tab inside Terminal).' };
    }

    function renderWorkers(data) {
      // Preserve active input focus & typed text across live AJAX refreshes
      const activeEl = document.activeElement;
      const focusedSlug = activeEl?.dataset?.replyInput || '';
      const focusedBriefSlug = activeEl?.dataset?.rpBriefInput || '';
      const selStart = activeEl?.selectionStart ?? null;
      const selEnd = activeEl?.selectionEnd ?? selStart;
      captureDrafts();

      const workers = Array.isArray(data.workers) ? data.workers : [];
      summaryEl.textContent = data.onlineCount + ' online / ' + data.totalCount + ' total';

      let openWaitsCount = 0;
      let openAdviceCount = 0;
      for (const w of workers) {
        if (Array.isArray(w.externalWaits)) openWaitsCount += w.externalWaits.length;
        if (Array.isArray(w.superAdvice)) openAdviceCount += w.superAdvice.length;
      }
      const inboxIdeasCount = Number(data.ideasInboxCount || 0);
      const totalAttentionItems = Number(data.attentionCount || 0) + openWaitsCount + openAdviceCount + inboxIdeasCount;
      window.__lastAttentionSnapshot = { workers, attentionCount: Number(data.attentionCount || 0), openWaitsCount, openAdviceCount, inboxIdeasCount };

      if (totalAttentionItems > 0) {
        attentionEl.style.display = 'inline-flex';
        attentionEl.textContent = '🔔 ' + totalAttentionItems + ' Needs Attention';
        document.title = '(' + totalAttentionItems + ') ' + BASE_TITLE;
      } else {
        attentionEl.style.display = 'none';
        document.title = BASE_TITLE;
      }
      if (!attentionEl.dataset.wired) {
        attentionEl.dataset.wired = '1';
        attentionEl.addEventListener('click', () => {
          const snap = window.__lastAttentionSnapshot || { workers: [], inboxIdeasCount: 0 };
          const bodyEl = document.getElementById('attention-queue-body');
          const modalEl = document.getElementById('attention-queue-modal');
          if (!bodyEl || !modalEl) return;
          const waitingItems = [];
          const waitItems = [];
          const adviceItems = [];
          for (const w of snap.workers || []) {
            if (w.state === 'waiting_operator' || w.pendingFeedback) {
              waitingItems.push({ slug: w.slug, project: w.roadProject || '', text: w.pendingFeedback || 'Waiting for Operator ruling', term: w.terminalUrl || ('/terminal/' + encodeURIComponent(w.slug)) });
            }
            for (const ew of (Array.isArray(w.externalWaits) ? w.externalWaits : [])) {
              waitItems.push({ slug: w.slug, project: w.roadProject || '', text: ew.summary || ew.waiting_on || ew.item_ref || 'External wait', term: w.terminalUrl || ('/terminal/' + encodeURIComponent(w.slug)) });
            }
            for (const adv of (Array.isArray(w.superAdvice) ? w.superAdvice : [])) {
              adviceItems.push({ slug: w.slug, project: w.roadProject || '', judgement: adv.judgement || '', prompt: adv.suggestedPrompt || '', mon: w.roadProject ? ('/monitor/' + encodeURIComponent(w.roadProject)) : '/monitor' });
            }
          }
          const parts = [];
          if (waitingItems.length || waitItems.length) {
            parts.push('<div style="font-size:12px;font-weight:700;color:#fca5a5;text-transform:uppercase;letter-spacing:.04em">🔴 Blocked / Waiting for Operator (' + (waitingItems.length + waitItems.length) + ')</div>');
            for (const it of [...waitingItems, ...waitItems]) {
              parts.push('<div style="padding:9px 11px;border-radius:8px;background:#1c1215;border:1px solid #7f1d1d;display:flex;justify-content:space-between;align-items:center;gap:8px"><div><strong style="color:#fecaca">' + esc(it.slug) + '</strong>' + (it.project ? ' <span style="color:var(--muted);font-size:11px">(' + esc(it.project) + ')</span>' : '') + '<div style="font-size:12px;color:#e2e8f0;margin-top:2px">' + esc(it.text) + '</div></div><a class="btn" href="' + esc(it.term) + '" target="_blank" rel="noopener noreferrer" style="flex-shrink:0">Open ↗</a></div>');
            }
          }
          if (adviceItems.length) {
            parts.push('<div style="font-size:12px;font-weight:700;color:#fde68a;text-transform:uppercase;letter-spacing:.04em;margin-top:4px">💡 Super Suggested Prompts (' + adviceItems.length + ')</div>');
            for (const adv of adviceItems) {
              parts.push('<div style="padding:9px 11px;border-radius:8px;background:#171923;border:1px solid #854d0e;display:flex;justify-content:space-between;align-items:flex-start;gap:8px"><div style="min-width:0;flex:1"><strong style="color:#fef08a">' + esc(adv.slug) + '</strong><div style="font-size:12px;color:#cbd5e1;margin-top:2px">' + esc(adv.judgement) + '</div>' + (adv.prompt ? '<pre style="margin:6px 0 0;padding:6px 8px;border-radius:6px;background:#0d1117;border:1px solid #30363d;color:#93c5fd;font-size:11px;white-space:pre-wrap;word-break:break-word">' + esc(adv.prompt) + '</pre>' : '') + '</div><a class="btn" href="' + esc(adv.mon) + '" style="flex-shrink:0">Monitor ↗</a></div>');
            }
          }
          if (snap.inboxIdeasCount > 0) {
            parts.push('<div style="font-size:12px;font-weight:700;color:#93c5fd;text-transform:uppercase;letter-spacing:.04em;margin-top:4px">📥 Suggestion Box Inbox (' + snap.inboxIdeasCount + ')</div>');
            parts.push('<div style="padding:9px 11px;border-radius:8px;background:#0f172a;border:1px solid #1e3a8a;display:flex;justify-content:space-between;align-items:center;gap:8px"><div style="font-size:12.5px;color:#cbd5e1">' + snap.inboxIdeasCount + ' unrouted idea' + (snap.inboxIdeasCount === 1 ? '' : 's') + ' ready to route as Work Orders or Commission as new Projects.</div><a class="btn primary" href="/suggestion-box" style="flex-shrink:0">Triage Ideas →</a></div>');
          }
          bodyEl.innerHTML = parts.length ? parts.join('') : '<div style="color:var(--muted);font-size:13px">All clear — nothing needs your input right now.</div>';
          modalEl.classList.add('open');
        });
      }

      const fr = data.fleetRolling || {};
      if (data.mode === 'full') {
        fleetTurnsEl.style.display = 'inline-flex';
        fleetTurnsEl.textContent = 'Works Turns: 24h ' + (fr.turns24h || 0) + ' · 48h ' + (fr.turns48h || 0) + ' · 7d ' + (fr.turns7d || 0) + (fr.tokens24h ? ' (' + fmtTokens(fr.tokens24h) + ' tok/24h)' : '');
      }
      const rw = data.fleetRailway || {};
      if (fleetRailwayEl) {
        if (rw.enabled && rw.currentUsd !== null && rw.currentUsd !== undefined) {
          fleetRailwayEl.style.display = 'inline-flex';
          fleetRailwayEl.textContent = '🚂 Railway: $' + Number(rw.currentUsd).toFixed(2) + ' · ~$' + Number(rw.estimatedUsd || 0).toFixed(2) + '/mo';
          const b = rw.breakdown || {};
          const eb = rw.estimatedBreakdown || {};
          fleetRailwayEl.dataset.tip = 'Works Railway compute spend across ' + (rw.workerProjectCount || 0) + ' crew(s) — Current: RAM $' + Number(b.memoryUsd || 0).toFixed(2) + ' · CPU $' + Number(b.cpuUsd || 0).toFixed(2) + ' · Disk $' + Number(b.diskUsd || 0).toFixed(2) + ' · Egress $' + Number(b.networkUsd || 0).toFixed(2) + ' | Est/mo: RAM $' + Number(eb.memoryUsd || 0).toFixed(2) + ' · CPU $' + Number(eb.cpuUsd || 0).toFixed(2) + ' (cached 5m; click Refresh for live pull).';
        } else {
          fleetRailwayEl.style.display = 'none';
        }
      }
      if (data.provisioning && data.provisioning.defaultImage && nwImageEl && !nwImageEl.dataset.userEdited) {
        nwImageEl.value = data.provisioning.defaultImage;
      }
      const fob = data.fleetOrderbook || {};
      if (fob.enabled) {
        fleetOrdersEl.style.display = 'inline-flex';
        fleetOrdersEl.textContent = 'Orders: ' + (fob.totalActive || 0) + ' active · ' + (fob.totalQueued || 0) + ' queued';
      }
      const rpList = Array.isArray(data.roadProjects) ? data.roadProjects : [];
      const activeProjectsPill = document.getElementById('active-projects-pill');
      if (activeProjectsPill) {
        const activeProjCount = rpList.filter((rp) => (rp.status || 'active') !== 'archived').length;
        activeProjectsPill.textContent = '🛣️ ' + activeProjCount + ' Active Project' + (activeProjCount === 1 ? '' : 's');
        activeProjectsPill.style.display = 'inline-flex';
      }
      const suggestionLinkEl = document.getElementById('suggestion-box-link');
      if (suggestionLinkEl) {
        const ideaCnt = Number(data.suggestionBox?.inboxCount || 0);
        suggestionLinkEl.textContent = ideaCnt > 0 ? ('💡 Suggestion Box (' + ideaCnt + ')') : '💡 Suggestion Box';
        suggestionLinkEl.style.borderColor = ideaCnt > 0 ? 'rgba(59,130,246,0.7)' : '';
        suggestionLinkEl.style.color = ideaCnt > 0 ? '#93c5fd' : '';
      }
      const gbPillBtn = document.getElementById('guidebooks-pill-btn');
      if (gbPillBtn && data.guidebookTemplates) {
        const gbCnt = Number(data.guidebookTemplates.count || 0);
        gbPillBtn.style.display = 'inline-flex';
        gbPillBtn.textContent = '📚 Guidebooks (' + gbCnt + ')';
      }
      const sharedPbEl = document.getElementById('shared-playbook-link');
      if (sharedPbEl) {
        if (data.sharedPlaybook && data.sharedPlaybook.htmlUrl) {
          sharedPbEl.href = data.sharedPlaybook.htmlUrl;
          sharedPbEl.dataset.docEdit = data.sharedPlaybook.editUrl || data.sharedPlaybook.htmlUrl;
          sharedPbEl.dataset.docPath = 'PLAYBOOK.md';
          sharedPbEl.style.display = 'inline-flex';
        } else {
          sharedPbEl.style.display = 'none';
        }
      }
      const hippoLink = document.getElementById('hippocampus-pill-link');
      if (hippoLink) {
        if (data.hippocampus && data.hippocampus.enabled && data.hippocampus.url) {
          const entCnt = Number(data.hippocampus.entriesCount || 0);
          hippoLink.href = data.hippocampus.url;
          hippoLink.textContent = entCnt > 0 ? ('🧠 Hippocampus (' + entCnt + ')') : '🧠 Hippocampus';
          hippoLink.style.display = 'inline-flex';
        } else {
          hippoLink.style.display = 'none';
        }
      }
      const standupLinkEl = document.getElementById('standup-import-link');
      if (standupLinkEl) {
        const pendingCnt = Number(data.stagedBundles?.pendingCount || 0);
        standupLinkEl.textContent = pendingCnt > 0 ? ('🎙️ Stand-Up (' + pendingCnt + ')') : '🎙️ Stand-Up';
        standupLinkEl.style.borderColor = pendingCnt > 0 ? 'rgba(245,158,11,0.65)' : '';
        standupLinkEl.style.color = pendingCnt > 0 ? '#fcd34d' : '';
      }
      const prevFilter = obFilterSlugEl.value;
      slugsListEl.innerHTML = workers.map((w) => '<option value="' + esc(w.slug) + '"></option>').join('');
      obFilterSlugEl.innerHTML = '<option value="">All Crews</option>' + workers.map((w) => '<option value="' + esc(w.slug) + '"' + (w.slug === prevFilter ? ' selected' : '') + '>' + esc(w.slug) + '</option>').join('');
      renderPlanBar(data);
      notifyNewAlerts(workers);

      const roadProjects = Array.isArray(data.roadProjects) ? data.roadProjects : [];
      if (workers.length === 0 && roadProjects.length === 0) {
        gridEl.innerHTML =
          '<section class="empty-welcome" aria-label="Get started with your first Project">' +
            '<div class="empty-welcome-head">' +
              '<h2>🚀 Ready to Start Your First Project</h2>' +
              '<p>This Works is live and isolated with no Projects or Crews yet. Choose how you want to kick off your first Project:</p>' +
            '</div>' +
            '<div class="empty-actions">' +
              '<div class="empty-action-card">' +
                '<div>' +
                  '<h3>➕ Create Project Stub <span style="font-size:11px;font-weight:500;color:#7ee787">(Recommended First)</span></h3>' +
                  '<p>Create your Project here first to attach Target/Reference repos, configure Project API Keys (AI Gateway BYOK), and spin up Crews — then launch a Commissioner on it anytime.</p>' +
                '</div>' +
                '<button type="button" class="primary" data-empty-action="quick-project">+ Project</button>' +
              '</div>' +
              '<div class="empty-action-card">' +
                '<div>' +
                  '<h3>🏛️ Launch Commissioner</h3>' +
                  '<p>Scope a Project by voice or chat in Gemini or Codex (<code>northstar.md</code>, <code>manifesto.md</code>, <code>geometry.md</code>, and mandated Project guidebooks). You can start here directly, though creating the Project stub first is the best route.</p>' +
                '</div>' +
                '<button type="button" data-empty-action="commissioner">🏛️ + Commissioner</button>' +
              '</div>' +
            '</div>' +
          '</section>';
        return;
      }

      const renderCrewCard = (w) => {
        const st = getCardStateClass(w);
        const tel = w.telemetry || {};
        const orch = tel.orchestrator || {};
        const cc = tel.claude || {};
        const roll = tel.rolling || {};
        const fb = w.operatorFeedback || {};
        const ob = w.orderbook || { queuedCount: 0, activeOrder: null, latestProgress: null };
        const rat = w.rationing || { priority: 'P2', planMode: 'normal', throttled: false, boosted: false, turns1h: 0, effectiveMaxTurnsPerHour: 20 };
        const prio = rat.priority || 'P2';
        const msgs = Array.isArray(tel.recentMessages) ? tel.recentMessages.slice(-4) : [];
        const bil = w.billing || { mode: 'interactive', isApiBilled: false, providerHost: 'claude.ai', sessionCostUsd: null };
        const cs = w.claudeSettings || { model: '', effort: 'default', promptSuggestionEnabled: false };

        // Super (left) vs Claude Code (right) labels & highlight
        const orchLabel = [orch.name || 'Super', orch.model, orch.effort ? '(' + orch.effort + ')' : ''].filter(Boolean).join(' · ');
        const orchSubParts = [];
        if (orch.turnsThisSession > 0) orchSubParts.push(orch.turnsThisSession + ' sends');
        if (orch.sessionTokens?.total > 0) orchSubParts.push(fmtTokens(orch.sessionTokens.total) + ' tok');
        if (orch.contextPct !== null && orch.contextPct !== undefined) orchSubParts.push('ctx ' + orch.contextPct + '%');
        const orchSubText = orchSubParts.join(' · ');

        const rawCcModel = cc.model || cs.model || bil.defaultModel || 'claude';
        const ccModelShort = String(rawCcModel).replace(new RegExp('^anthropic/', 'i'), '').replace(new RegExp('^claude-', 'i'), '');
        const ccEffort = (cs.effort && cs.effort !== 'default') ? cs.effort : (cc.effort && cc.effort !== 'default' ? cc.effort : '');
        const ccLabel = [ccModelShort, ccEffort ? '(' + ccEffort + ')' : ''].filter(Boolean).join(' · ');
        const ccHourlyCapStr = rat.effectiveMaxTurnsPerHour > 0
          ? '1h: ' + (rat.turns1h || 0) + '/' + rat.effectiveMaxTurnsPerHour + ' turns'
          : '1h: ' + (rat.turns1h || 0) + ' turns (unlimited)';

        // Rationing / Boost strip
        let rationStripHtml = '';
        if (w.online && w.fullStatusAvailable) {
          if (rat.throttled) {
            rationStripHtml = '<div class="ration-strip throttled"><span>🛡️ <strong>Rationed (' + esc(prio) + ')</strong>: ' + esc(rat.reason || ('next send in ' + rat.retryAfterSec + 's')) + '</span><button type="button" data-boost-slug="' + esc(w.slug) + '">⚡ Boost 30m</button></div>';
          } else if (rat.boosted) {
            rationStripHtml = '<div class="ration-strip boosted"><span>⚡ <strong>Boosted</strong> (' + esc(fmtUntil(rat.boostUntil)) + ' left)</span><button type="button" data-clear-boost="' + esc(w.slug) + '">Clear</button></div>';
          }
        }

        const prioOptions = [
          { v: 'P0', label: 'Priority 0 — Critical' },
          { v: 'P1', label: 'Priority 1 — High' },
          { v: 'P2', label: 'Priority 2 — Normal' },
          { v: 'P3', label: 'Priority 3 — Low' },
        ];
        const prioSelectHtml = (w.online && w.fullStatusAvailable)
          ? '<span class="prio-wrap ' + esc(prio.toLowerCase()) + '" data-tip="Crew Priority & Quota Rationing (' + esc(prio) + ') — click to choose Priority 0–3.">' +
              '<span class="prio-face">' + esc(prio) + ' ▾</span>' +
              '<select class="prio-native" data-priority-select="' + esc(w.slug) + '" aria-label="Crew priority">' +
                prioOptions.map((o) => '<option value="' + o.v + '"' + (o.v === prio ? ' selected' : '') + '>' + o.label + '</option>').join('') +
              '</select>' +
            '</span>'
          : '';

        const pausedDetail = (w.pausedReason || w.pausedSource)
          ? (' [paused: ' + [w.pausedReason, w.pausedSource].filter(Boolean).join(' via ') + ']')
          : '';
        const statusBadgeHtml = st.clickableResume
          ? '<button type="button" class="badge ' + st.badgeCls + ' badge-btn" data-toggle="resume" data-slug="' + esc(w.slug) + '" data-tip="Operator control is active' + esc(pausedDetail) + ' — the Crew is still running, but Super write access is locked. Click here to hand control back to the Super (same as typing /cc-super-resume inside the Crew Claude Code chat).">' + esc(st.badgeText) + '</button>'
          : '<span class="badge ' + st.badgeCls + '" data-tip="Current Super status for ' + esc(w.slug) + '.">' + esc(st.badgeText) + '</span>';

        // Row 2: Super status + Crew Type + Road/Session State + Claude Permission Mode + Billing
        const modeInfo = getWorkerModeBadge(w);
        const ccPermInfo = getClaudePermissionModeBadge(w);
        const costStr = (bil.sessionCostUsd !== null && bil.sessionCostUsd !== undefined && Number.isFinite(Number(bil.sessionCostUsd)))
          ? ' · $' + Number(bil.sessionCostUsd).toFixed(2)
          : '';
        const acct = bil.account || {};
        const acctLabel = String(acct.label || acct.email || '').trim();
        const acctTier = String(acct.tier || '').trim();
        const crewBilCfg = w.billingConfig || null;
        const isBrokerMode = bil.mode === 'broker' || (!w.fullStatusAvailable && crewBilCfg?.mode === 'broker');
        const isApiBilling = Boolean(bil.isApiBilled || isBrokerMode);
        const crewProj = roadProjects.find((rp) => rp.slug === w.projectSlug) || null;

        // Top-of-card Billing Banner (very top-left SUB vs API pill + Sub account/usage OR API provider/models)
        const billingPillAttrs = w.projectSlug
          ? (' data-crew-billing="' + esc(w.slug) + '" data-crew-project="' + esc(w.projectSlug) + '"')
          : '';
        const modePillHtml = isApiBilling
          ? '<button type="button" class="badge purple billing-mode-pill api"' + billingPillAttrs + ' data-tip="API billing active (pay-as-you-go). Click to switch billing mode or tier routing.">API</button>'
          : '<button type="button" class="badge ok billing-mode-pill sub"' + billingPillAttrs + ' data-tip="Subscription billing active (Claude Sub OAuth). Click to switch billing mode.">SUB</button>';

        let billingTopHtml = '';
        if (!isApiBilling) {
          // Subscription active -> show SUB pill + account info + 5h/7d usage bars
          const subTitle = (acctLabel || 'Claude Sub') + (acctTier ? ' (' + acctTier + ')' : '');
          const wpu = cc.planUsage || {};
          const uBars = [];
          if (w.fullStatusAvailable) {
            if (wpu.fiveHourPct !== null && wpu.fiveHourPct !== undefined) {
              const p5 = Math.min(100, Math.max(0, Number(wpu.fiveHourPct)));
              const f5 = p5 >= 85 ? 'high' : (p5 >= 70 ? 'mid' : 'low');
              uBars.push(
                '<div>' +
                  '<div class="crew-usage-row"><span>5h</span><span>' + p5 + '% used' + (wpu.fiveHourResetsAt ? ' · resets ' + esc(fmtUntil(wpu.fiveHourResetsAt)) : '') + '</span></div>' +
                  '<div class="meter-track"><div class="meter-fill ' + f5 + '" style="width:' + p5 + '%"></div></div>' +
                '</div>'
              );
            }
            if (wpu.sevenDayPct !== null && wpu.sevenDayPct !== undefined) {
              const p7 = Math.min(100, Math.max(0, Number(wpu.sevenDayPct)));
              const f7 = p7 >= 85 ? 'high' : (p7 >= 70 ? 'mid' : 'low');
              uBars.push(
                '<div>' +
                  '<div class="crew-usage-row"><span>7d</span><span>' + p7 + '% used' + (wpu.sevenDayResetsAt ? ' · resets ' + esc(fmtUntil(wpu.sevenDayResetsAt)) : '') + '</span></div>' +
                  '<div class="meter-track"><div class="meter-fill ' + f7 + '" style="width:' + p7 + '%"></div></div>' +
                '</div>'
              );
            }
            if (wpu.fableSevenDayPct !== null && wpu.fableSevenDayPct !== undefined) {
              const pf = Math.min(100, Math.max(0, Number(wpu.fableSevenDayPct)));
              const ff = pf >= 85 ? 'high' : (pf >= 70 ? 'mid' : 'low');
              const fReset = wpu.fableSevenDayResetsAt || wpu.sevenDayResetsAt || '';
              uBars.push(
                '<div>' +
                  '<div class="crew-usage-row"><span style="color:#d2a8ff">7d Fable</span><span>' + pf + '% used' + (fReset ? ' · resets ' + esc(fmtUntil(fReset)) : '') + '</span></div>' +
                  '<div class="meter-track"><div class="meter-fill ' + ff + '" style="width:' + pf + '%"></div></div>' +
                '</div>'
              );
            }
          }
          const wpmMap = {
            sprint: { cls: 'ok', label: 'Sprint' },
            conserve: { cls: 'warn', label: 'Conserve' },
            hard_cap: { cls: 'warn', label: 'Cap' },
            normal: { cls: 'blue', label: 'On Pace' },
          };
          const wpm = wpmMap[rat.planMode || 'normal'] || wpmMap.normal;
          billingTopHtml =
            '<div class="card-billing-top is-sub">' +
              '<div class="card-billing-top-row">' +
                '<div class="card-billing-top-left">' +
                  modePillHtml +
                  '<span class="crew-usage-acct" title="' + esc(acct.email || subTitle) + '">👤 ' + esc(subTitle) + '</span>' +
                '</div>' +
                (w.fullStatusAvailable && uBars.length > 0 ? '<span class="badge ' + wpm.cls + '" style="padding:1px 7px;font-size:10.5px">' + wpm.label + '</span>' : '') +
              '</div>' +
              (uBars.length > 0 ? '<div class="crew-usage-bars">' + uBars.join('') + '</div>' : '') +
            '</div>';
        } else {
          // API active -> show API pill + provider info + mapped/active models (no Sub info)
          const apiSourceLabel = isBrokerMode
            ? '🔑 Project API Keys (AI Gateway)'
            : (bil.mode === 'openrouter'
                ? ('🔀 ' + (acctLabel || 'OpenRouter'))
                : (bil.mode === 'anthropic-api'
                    ? ('💳 ' + (acctLabel || 'Anthropic API'))
                    : ('💳 ' + (acctLabel || bil.providerHost || 'Custom API'))));
          const modelChips = [];
          if (isBrokerMode) {
            const projRoutes = crewProj?.modelRoutes || {};
            for (const tier of ['opus', 'sonnet', 'haiku']) {
              const cProv = String(crewBilCfg?.[tier + '_provider'] || '').trim();
              const cMod = String(crewBilCfg?.[tier + '_model'] || '').trim();
              const pProv = String(projRoutes?.[tier]?.provider_slug || '').trim();
              const pMod = String(projRoutes?.[tier]?.model_id || '').trim();
              const effProv = cProv || pProv || 'auto';
              const effMod = cMod || (cProv && cProv !== pProv ? '' : pMod) || 'default';
              modelChips.push('<span class="card-billing-model-chip"><strong>' + tier + '</strong> ' + esc(effProv) + (effMod !== 'default' ? (' · ' + esc(effMod)) : '') + '</span>');
            }
          } else {
            const activeModel = String(cc.model || bil.defaultModel || '').trim();
            if (bil.providerHost) {
              modelChips.push('<span class="card-billing-model-chip"><strong>host</strong> ' + esc(bil.providerHost) + '</span>');
            }
            if (activeModel) {
              modelChips.push('<span class="card-billing-model-chip"><strong>model</strong> ' + esc(activeModel) + '</span>');
            }
          }
          if (cc.model && isBrokerMode) {
            modelChips.push('<span class="card-billing-model-chip"><strong>active</strong> ' + esc(cc.model) + '</span>');
          }
          billingTopHtml =
            '<div class="card-billing-top is-api">' +
              '<div class="card-billing-top-row">' +
                '<div class="card-billing-top-left">' +
                  modePillHtml +
                  '<span class="crew-usage-acct">' + esc(apiSourceLabel + costStr) + '</span>' +
                '</div>' +
              '</div>' +
              (modelChips.length > 0 ? '<div class="card-billing-models">' + modelChips.join('') + '</div>' : '') +
            '</div>';
        }
        let railwayBadgeHtml = '';
        if (w.railway && w.railway.currentUsd !== null && w.railway.currentUsd !== undefined) {
          const rb = w.railway.breakdown || {};
          const reb = w.railway.estimatedBreakdown || {};
          const rwTip = 'Railway spend for ' + w.slug + ' — Current: $' + Number(w.railway.currentUsd).toFixed(2) + ' (RAM $' + Number(rb.memoryUsd || 0).toFixed(2) + ', CPU $' + Number(rb.cpuUsd || 0).toFixed(2) + ', Disk $' + Number(rb.diskUsd || 0).toFixed(2) + ', Egress $' + Number(rb.networkUsd || 0).toFixed(2) + ') · Est/mo: ~$' + Number(w.railway.estimatedUsd || 0).toFixed(2) + ' (RAM $' + Number(reb.memoryUsd || 0).toFixed(2) + ', CPU $' + Number(reb.cpuUsd || 0).toFixed(2) + '). Click to open in Railway.';
          railwayBadgeHtml = '<a class="pill railway-pill" href="' + esc(w.railway.dashboardUrl || 'https://railway.com') + '" target="_blank" rel="noopener noreferrer" data-tip="' + esc(rwTip) + '">🚂 $' + Number(w.railway.currentUsd).toFixed(2) + ' · ~$' + Number(w.railway.estimatedUsd || 0).toFixed(2) + '/mo</a>';
        }
        const isUtilityCrew = w.workerFlavor === 'bare' || (w.terminal && w.terminal.workerFlavor === 'bare');
        const flavorBadgeHtml = w.fullStatusAvailable
          ? (isUtilityCrew
              ? '<span class="pill" data-tip="Crew Type: Utility (bare empty /workspace; plain Claude Code).">🔧 Utility</span>'
              : '<span class="pill" data-tip="Crew Type: Roadwork (Corhub framework in /workspace/corhub/nexus).">🚧 Roadwork</span>')
          : '';
        const cm = w.chatMode || { mode: 'advised', autoRemainingSec: 0 };
        const chatModeBadgeHtml = cm.mode === 'auto'
          ? '<span class="badge warn" data-tip="Auto Chat active (1-hour Operator-acknowledged Super control). Automatically reverts to Advised Chat on expiry or Barge.">⚡ Auto' + (cm.autoRemainingSec > 0 ? ' · ' + Math.max(1, Math.ceil(cm.autoRemainingSec / 60)) + 'm' : '') + '</span>'
          : (cm.mode === 'chat'
              ? '<span class="badge muted" data-tip="Chat mode: Operator-to-Crew only (Super paused).">💬 Chat Mode</span>'
              : '<span class="badge blue" data-tip="Advised Chat mode: Super posts judgement calls & suggested prompts for you to review and copy (Super cannot auto-send).">🧭 Advised' + (Array.isArray(w.superAdvice) && w.superAdvice.length > 0 ? ' (' + w.superAdvice.length + ')' : '') + '</span>');
        const activeCrewSuper = (Array.isArray(crewProj?.supers) ? crewProj.supers : [])
          .find((s) => s.status !== 'ended' && s.crew_slug === w.slug) || null;
        const lastSuperSentAt = orch.lastSentAt || '';
        const crewSuperBadgeHtml = w.projectSlug
          ? (activeCrewSuper
              ? '<button type="button" class="badge ok badge-btn" data-crew-super="' + esc(w.slug) + '" data-crew-project="' + esc(w.projectSlug) + '" data-tip="Active Super: ' + esc(activeCrewSuper.label || activeCrewSuper.id) + ' (' + esc(activeCrewSuper.id) + '). Last Super send: ' + esc(lastSuperSentAt ? (fmtElapsed(lastSuperSentAt) + ' ago') : 'none yet') + '. Click to copy prompt, replace shift, or end shift.">👷 Super' + (lastSuperSentAt ? (' · <span data-live-ts="' + esc(lastSuperSentAt) + '">' + fmtElapsed(lastSuperSentAt) + '</span>') : '') + '</button>'
              : '<button type="button" class="badge muted badge-btn" data-crew-super="' + esc(w.slug) + '" data-crew-project="' + esc(w.projectSlug) + '" data-tip="No active Super shift on ' + esc(w.slug) + (lastSuperSentAt ? (' (last send ' + fmtElapsed(lastSuperSentAt) + ' ago)') : '') + '. Click to launch a 1:1 Super for this Crew.">👷 Unsupervised</button>')
          : '';
        const modeStripHtml =
          '<div class="mode-strip">' +
            statusBadgeHtml +
            crewSuperBadgeHtml +
            chatModeBadgeHtml +
            flavorBadgeHtml +
            '<span class="badge ' + esc(modeInfo.cls) + '" data-tip="' + esc(modeInfo.tip) + '">' + esc(modeInfo.text) + '</span>' +
            (w.fullStatusAvailable ? '<span class="badge ' + esc(ccPermInfo.cls) + '" data-tip="' + esc(ccPermInfo.tip) + '">' + esc(ccPermInfo.text) + '</span>' : '') +
            railwayBadgeHtml +
          '</div>';

        const isWorking = w.online && w.claudeActivity === 'working';
        const isAttention = w.online && (fb.waiting || w.claudeActivity === 'waiting_permission' || w.claudeActivity === 'waiting_input');
        const leftSideCls = w.orchestrationPaused ? 'active-purple' : (fb.waiting ? 'active-amber' : (!isWorking && w.online && w.claudeActivity === 'idle' ? 'active-blue' : ''));
        const rightSideCls = isWorking ? 'active-green' : (w.claudeActivity === 'waiting_permission' ? 'active-amber' : '');

        const leftClockText = w.orchestrationPaused
          ? 'Paused ' + fmtElapsed(w.pausedAt)
          : (fb.waiting ? 'Waiting on you · ' + fmtElapsed(fb.requestedAt) : (orch.lastSentAt ? 'Sent ' + fmtElapsed(orch.lastSentAt) + ' ago' : 'No sends yet'));
        const leftClockCls = w.orchestrationPaused ? 'live-purple' : (fb.waiting ? 'live-amber' : (orch.lastSentAt ? 'live-blue' : ''));

        const rightClockText = isWorking
          ? 'Thinking · ' + fmtElapsed(cc.lastTurnStartedAt || orch.lastSentAt)
          : (cc.lastReplyAt ? 'Replied ' + fmtElapsed(cc.lastReplyAt) + ' ago' : 'Waiting for 1st turn');
        const rightClockCls = isWorking ? 'live-green' : '';

        // Live tool activity strip
        const toolStripHtml = (isWorking && cc.currentTool)
          ? '<div class="tool-strip"><span class="dot green pulse"></span><span>⚡ <strong>' + esc(cc.currentTool) + '</strong>' + (cc.currentToolTarget ? ': ' + esc(cc.currentToolTarget) : '') + '</span></div>'
          : '';

        // Inline Operator Feedback Box
        const draftVal = replyDrafts.get(w.slug) || '';
        const feedbackBoxHtml = fb.waiting
          ? '<div class="feedback-box">' +
              '<div class="feedback-head"><span>🔔 Operator Feedback Requested</span><span data-live-ts="' + esc(fb.requestedAt) + '" data-live-prefix="Waiting ">Waiting ' + fmtElapsed(fb.requestedAt) + '</span></div>' +
              '<div class="feedback-q">' + esc(fb.question) + '</div>' +
              '<form class="feedback-form" data-feedback-form="' + esc(w.slug) + '">' +
                '<input type="text" data-reply-input="' + esc(w.slug) + '" value="' + esc(draftVal) + '" placeholder="Type reply for Super..." autocomplete="off" />' +
                '<button type="submit" class="primary">Reply</button>' +
                '<button type="button" data-approve-feedback="' + esc(w.slug) + '">Approve</button>' +
              '</form>' +
            '</div>'
          : '';

        // Context meter + token & turn metrics
        const ctxPct = Math.min(100, Math.max(0, Number(cc.contextPct || 0)));
        const meterCls = ctxPct >= 90 ? 'high' : (ctxPct >= 70 ? 'mid' : 'low');
        const lt = cc.lastTurnTokens || {};
        const lastTokStr = lt.total > 0
          ? 'Last turn: ' + fmtTokens(lt.input + (lt.cacheRead || 0)) + ' in · ' + fmtTokens(lt.output) + ' out'
          : 'Last turn: —';

        const meterHtml = w.fullStatusAvailable
          ? '<div class="meter-wrap" data-tip="Context window fill. Open Terminal to run /compact or run /autocompact XXXk on the command line (suggest /autocompact 400k) to set ongoing context efficiency.">' +
              '<div class="meter-row">' +
                '<span>Context <strong>' + ctxPct + '%</strong> (' + fmtTokens(cc.contextUsed || 0) + ' / ' + fmtTokens(cc.contextLimit || 200000) + ')</span>' +
                '<span>' + esc(lastTokStr) + '</span>' +
              '</div>' +
              '<div class="meter-track"><div class="meter-fill ' + meterCls + '" style="width:' + ctxPct + '%"></div></div>' +
              '<div class="meter-row">' +
                '<span>Turns — 24h: <strong>' + (roll.turns24h || 0) + '</strong> · 48h: <strong>' + (roll.turns48h || 0) + '</strong> · 7d: <strong>' + (roll.turns7d || 0) + '</strong></span>' +
                (roll.tokens24h ? '<span>24h: ' + fmtTokens(roll.tokens24h) + ' tok</span>' : '') +
              '</div>' +
            '</div>'
          : '';

        // Back-and-forth mini ticker with role icons
        let tickerRows = msgs.map((m) => {
          const rm = roleMeta(m.sender);
          const rawText = String(m.text || '');
          const tipText = rawText.length > 240 ? (rawText.slice(0, 239).trimEnd() + '…') : rawText;
          return (
            '<div class="tick-row">' +
              '<span class="tick-icon ' + rm.cls + '">' + rm.label + '</span>' +
              '<span class="tick-text" data-tip="' + esc(tipText) + '">' + esc(rawText) + '</span>' +
              '<span class="tick-age" data-live-ts="' + esc(m.ts) + '">' + fmtElapsed(m.ts) + '</span>' +
            '</div>'
          );
        }).join('');
        if (isWorking) {
          tickerRows += '<div class="tick-row"><span class="tick-icon claude">⚡ CC</span><span class="tick-text">' + esc(cc.currentTool ? cc.currentTool + (cc.currentToolTarget ? ': ' + cc.currentToolTarget : '') : 'Thinking...') + '</span><span class="tick-age" data-live-ts="' + esc(cc.lastTurnStartedAt || orch.lastSentAt) + '">' + fmtElapsed(cc.lastTurnStartedAt || orch.lastSentAt) + '</span></div>';
        }
        const tickerHtml = w.fullStatusAvailable
          ? '<div class="ticker">' + (tickerRows || '<div class="tick-empty">No recent back-and-forth turns yet</div>') + '</div>'
          : '';

        // Crew-owned Repos & Charter row (Super-only docs live on the Project header / 👷 Supers modal)
        const docInfo = w.docs || {};
        const docRootDir = docInfo.rootDir || 'crews';
        const isCharterDoc = (f) => /^charter(?:\\.md)?$/i.test(String(f?.relPath || f?.label || '').trim());
        const docsRowParts = [];
        if (w.urls?.nexusRepo || w.nexusRepoUrl) {
          const nxUrl = w.urls?.nexusRepo || w.nexusRepoUrl;
          docsRowParts.push('<a class="btn" href="' + esc(nxUrl) + '" target="_blank" rel="noopener noreferrer" data-tip="Open private nexus repository on GitHub (' + esc(nxUrl) + ')">🔗 nexus-' + esc(w.slug) + '</a>');
        }
        const attachedRepos = Array.isArray(w.attachedRepos) ? w.attachedRepos : [];
        for (const ar of attachedRepos) {
          const isRef = ar.role === 'reference';
          const icon = isRef ? '📖' : '🛠️';
          const roleLabel = isRef ? 'Reference (RO)' : 'Target (R/W)';
          const syncTag = ar.last_sync_status === 'cloned' || ar.last_sync_status === 'present'
            ? ' ✓'
            : (ar.last_sync_status === 'clone_failed' || ar.last_sync_status === 'sync_failed' ? ' ⚠' : '');
          const tip = roleLabel + ': ' + (ar.full_name || '') + ' → /workspace/' + (ar.mount_dir || ar.repo_name || '')
            + (ar.scope_paths ? (' · Scope: ' + ar.scope_paths) : '')
            + (ar.branch_prefix ? (' · Branch: ' + ar.branch_prefix + '*') : '')
            + (ar.last_sync_status ? (' · Sync: ' + ar.last_sync_status) : ' · Not synced yet (click Sync Repos)')
            + (ar.last_sync_error ? (' (' + ar.last_sync_error + ')') : '');
          docsRowParts.push(
            '<a class="btn" href="' + esc(ar.html_url || '#') + '" target="_blank" rel="noopener noreferrer" style="padding:4px 9px;font-size:11.5px;'
              + (isRef ? 'border-color:#1f6feb88;color:#93c5fd' : 'border-color:#2ea04388;color:#7ee787')
              + '" data-tip="' + esc(tip) + '">'
              + icon + ' ' + esc(ar.repo_name || ar.full_name || 'repo') + syncTag
            + '</a>'
          );
        }
        const allMdFiles = docInfo.enabled && Array.isArray(docInfo.files) ? docInfo.files : [];
        if (w.projectSlug) {
          // Project-linked Crew: show ONLY charter.md on the Crew card; Super docs live in Project header & 👷 Supers modal
          const charterFiles = allMdFiles.filter(isCharterDoc);
          if (charterFiles.length) {
            docsRowParts.push(
              '<span class="docs-links">' +
                charterFiles.map((f) => (
                  '<a class="doc-md-link" href="' + esc(f.htmlUrl) + '" target="_blank" rel="noopener noreferrer"' +
                    ' data-doc-preview="1"' +
                    ' data-doc-slug="' + esc(w.slug) + '"' +
                    ' data-doc-path="' + esc(f.relPath) + '"' +
                    ' data-doc-label="' + esc(f.label) + '"' +
                    ' data-doc-edit="' + esc(f.editUrl) + '"' +
                    ' data-tip="Crew Charter — the only contract handed directly to ' + esc(w.slug) + ' (Click to preview, Cmd/Ctrl-click for GitHub)">' +
                    '📜 crew charter' +
                  '</a>'
                )).join('') +
              '</span>'
            );
          }
        } else {
          // Standalone unassigned Crew (no Project header): keep full docs accessible on the card
          if (w.urls?.docs) {
            docsRowParts.push('<a class="btn" href="' + esc(w.urls.docs) + '" target="_blank" rel="noopener noreferrer" data-tip="Open ' + esc(docRootDir) + '/' + esc(w.slug) + ' Super Docs folder in GitHub">📄 Docs</a>');
          }
          docsRowParts.push('<button type="button" class="help-circle docs-help-btn" data-open-docs-help="' + esc(w.slug) + '" data-tip="About Super Docs — where they live, how Super uses them to lead ' + esc(w.slug) + ', and why to complete them before assigning a Super." aria-label="Super Docs Guide for ' + esc(w.slug) + '">?</button>');
          if (docInfo.enabled) {
            if (allMdFiles.length) {
              docsRowParts.push(
                '<span class="docs-links">' +
                  allMdFiles.map((f) => (
                    '<a class="doc-md-link" href="' + esc(f.htmlUrl) + '" target="_blank" rel="noopener noreferrer"' +
                      ' data-doc-preview="1"' +
                      ' data-doc-slug="' + esc(w.slug) + '"' +
                      ' data-doc-path="' + esc(f.relPath) + '"' +
                      ' data-doc-label="' + esc(f.label) + '"' +
                      ' data-doc-edit="' + esc(f.editUrl) + '"' +
                      ' data-tip="Click to preview ' + esc(f.label) + ' (Cmd/Ctrl-click to open on GitHub)">' +
                      esc(f.label) +
                    '</a>'
                  )).join('') +
                '</span>'
              );
            } else {
              docsRowParts.push('<span class="docs-empty">No .md files in ' + esc(docRootDir) + '/' + esc(w.slug) + ' yet</span>');
            }
          } else if (w.urls?.handoff) {
            const fallbackTip = docInfo.needsToken
              ? 'Click to open on GitHub. Add read-only SCL_SUPER_DOCS_RO_TOKEN to auto-list all .md files and enable preview.'
              : 'Click to open on GitHub.';
            const fallbackDocs = [
              { label: 'HANDOFF', url: w.urls.handoff },
              { label: 'northstar', url: w.urls.northstar },
              { label: 'PLAYBOOK_local', url: w.urls.playbookLocal },
            ];
            docsRowParts.push(
              '<span class="docs-links">' +
                fallbackDocs.map((f) => (
                  '<a class="doc-md-link" href="' + esc(f.url) + '" target="_blank" rel="noopener noreferrer" data-tip="' + esc(fallbackTip) + '">' + esc(f.label) + '</a>'
                )).join('') +
              '</span>'
            );
          }
        }
        if (!w.fullStatusAvailable) docsRowParts.push('<span class="pill">Tunnel: ' + esc(w.tunnelStatus) + '</span>');

        // Operator Review Preview row (auto-appears when /workspace/preview/ has files or a live dev server is listening)
        const pv = w.preview || null;
        const pvFiles = Array.isArray(pv?.files) ? pv.files : [];
        const pvLivePort = pv && Number.isInteger(pv.livePort) ? pv.livePort : null;
        const previewRowParts = [];
        if (pv && (pvLivePort || pvFiles.length > 0)) {
          previewRowParts.push(
            '<a class="btn" href="' + esc(pv.galleryUrl || pv.url) + '" target="_blank" rel="noopener noreferrer" data-tip="Open isolated private preview gallery for /workspace/preview/ on ' + esc(w.slug) + ' (' + esc(pv.url) + ').">🌐 Preview</a>'
          );
          if (pvLivePort) {
            previewRowParts.push(
              '<a class="badge ok" href="' + esc(pv.url) + '" target="_blank" rel="noopener noreferrer" data-tip="Live dev server running on 127.0.0.1:' + pvLivePort + ' — opens at root of ' + esc(pv.url) + ' behind Cloudflare Access.">🚀 Live App (:' + pvLivePort + ')</a>'
            );
          }
          if (pvFiles.length > 0) {
            const shown = pvFiles.slice(0, 6);
            const extra = pvFiles.length - shown.length;
            previewRowParts.push(
              '<span class="docs-links">' +
                shown.map((f) => (
                  '<a class="preview-chip" href="' + esc(f.url) + '" target="_blank" rel="noopener noreferrer" data-tip="Open /workspace/preview/' + esc(f.relPath) + ' on private preview domain">' + esc(f.name) + '</a>'
                )).join('') +
                (extra > 0 ? '<a class="preview-chip" href="' + esc(pv.galleryUrl || pv.url) + '" target="_blank" rel="noopener noreferrer" data-tip="View all ' + pvFiles.length + ' preview files in gallery">+' + extra + ' more</a>' : '') +
              '</span>'
            );
          }
        }

        const upd = w.updates || null;
        const advPills = [];
        let anyUpdateReady = false;
        if (w.online && w.fullStatusAvailable && upd) {
          const ch = upd.corhub || null;
          if (ch && ch.applicable !== false) {
            if (ch.status === 'update_available') {
              anyUpdateReady = true;
              advPills.push('<span class="adv-pill red" data-tip="New Corhub commit available (' + esc(ch.localSha || '?') + ' → ' + esc(ch.remoteSha || '?') + '). Click ▶ /exit then ▶ Resume Session to auto-update.">🔴 Corhub Update</span>');
            } else if (ch.status === 'up_to_date') {
              advPills.push('<span class="adv-pill green" data-tip="Corhub is up to date (' + esc(ch.localSha || 'HEAD') + ').">🟢 Corhub</span>');
            } else {
              advPills.push('<span class="adv-pill" data-tip="Checking Corhub upstream status...">⚪ Corhub</span>');
            }
          }
          const ccu = upd.claudeCode || null;
          if (ccu) {
            if (ccu.status === 'update_available') {
              anyUpdateReady = true;
              advPills.push('<span class="adv-pill red" data-tip="Claude Code update ready (v' + esc(ccu.localVersion || '?') + ' → v' + esc(ccu.latestVersion || '?') + '). Click ▶ /exit then ▶ Resume Session to auto-install.">🔴 CC Update</span>');
            } else if (ccu.status === 'up_to_date') {
              advPills.push('<span class="adv-pill green" data-tip="Claude Code is up to date (v' + esc(ccu.localVersion || '?') + ').">🟢 CC v' + esc(ccu.localVersion || '') + '</span>');
            } else {
              advPills.push('<span class="adv-pill" data-tip="Checking Claude Code latest version...">⚪ CC</span>');
            }
          }
        }
        const advisoryRowHtml = advPills.length
          ? '<div class="update-advisory-row">' + advPills.join('') + '</div>'
          : '';
        const exitPillHtml = (w.online && w.fullStatusAvailable)
          ? '<button type="button" class="session-exit-btn' + (anyUpdateReady ? ' update-ready' : '') + '" data-exit-crew="' + esc(w.slug) + '" data-crew-working="' + (isWorking ? '1' : '0') + '" data-tip="' + esc(anyUpdateReady ? 'Updates ready! Send /exit to Claude Code, then click ▶ Resume Session to auto-update and resume.' : 'Send /exit to cleanly exit the running Claude Code session in tmux.') + '">▶ /exit</button>'
          : '';
        const resumePillHtml = (w.online && w.fullStatusAvailable)
          ? '<button type="button" class="session-resume-btn" data-resume-crew="' + esc(w.slug) + '" data-resume-session-id="' + esc(w.lastSessionId || '') + '" data-tip="' + esc(w.lastSessionId ? ('Auto-apply any pending Corhub/CC updates and resume Claude Code session ' + w.lastSessionId + ' directly in tmux (no new tab).') : 'Launch Claude Code directly in tmux (auto-applies any pending Corhub/CC updates first).') + '">▶ Resume Session</button>'
          : '';
        const sessionFooterHtml = (advisoryRowHtml || exitPillHtml || resumePillHtml)
          ? '<div class="session-footer">' +
              advisoryRowHtml +
              exitPillHtml +
              resumePillHtml +
            '</div>'
          : '';

        // Only show Take Control when Super write access is active (when locked, click '✋ Operator Control' badge in card header to hand back)
        const quickToggle = (w.online && w.fullStatusAvailable && !w.orchestrationPaused)
          ? '<button type="button" class="pause" data-toggle="pause" data-slug="' + esc(w.slug) + '" data-tip="Take manual control of this Crew (locks Super write access; Crew keeps running). Click ✋ Operator Control in the header to hand back.">✋ Take Control</button>'
          : '';

        // Stale / Orphaned Order alert strip
        const staleStripHtml = w.staleOrder
          ? '<div class="stale-strip"><span>⚠️ <strong>Stale Order (' + esc(w.staleOrder.orderId) + ')</strong> — CC idle &amp; Super silent for ' + esc(w.staleOrder.silentMinutes) + 'm</span><button type="button" data-copy-pickup="' + esc(w.slug) + '" data-tip="Copy &quot;Super, take the lead on ' + esc(w.slug) + '.&quot; for cc-super">👷 Assign Super</button></div>'
          : '';

        // Roadwork External Waits alert strip (populated by /api/roadwork/notify/:slug)
        const openWaits = Array.isArray(w.externalWaits) ? w.externalWaits : [];
        const externalWaitsStripHtml = openWaits.length
          ? openWaits.slice(0, 3).map((ew) =>
              '<div class="stale-strip"><span>⏳ <strong>External Wait (' + esc(ew.item) + ')</strong> — ' + esc(ew.what) + (ew.who_acts ? ' <em>(' + esc(ew.who_acts) + ')</em>' : '') + '</span><button type="button" data-clear-wait="' + esc(ew.id) + '" data-tip="Mark this external wait cleared so Roadwork status-url sees it as cleared">✓ Cleared</button></div>'
            ).join('')
          : '';

        // Per-crew Work section (up to 5 active/queued work items beside + Work button)
        const rawWorkItems = Array.isArray(ob.items) && ob.items.length
          ? ob.items.slice(0, 5)
          : (ob.activeOrder ? [ob.activeOrder] : []);
        const totalOpenWork = Number(ob.activeCount || 0) + Number(ob.queuedCount || 0);
        const workMoreCount = Math.max(0, totalOpenWork - rawWorkItems.length);
        const workItemsHtml = rawWorkItems.length
          ? rawWorkItems.map((item) => {
              const stCls = item.status === 'waiting_operator'
                ? 'waiting'
                : (item.status === 'queued' ? 'queued' : 'active');
              const stLabel = item.status === 'in_progress'
                ? 'active'
                : (item.status === 'waiting_operator' ? 'waiting' : item.status);
              const prioTag = Number.isFinite(Number(item.priority)) ? ('P' + Number(item.priority)) : '';
              return (
                '<div class="work-item">' +
                  '<span class="work-status ' + stCls + '">' + esc(stLabel) + '</span>' +
                  '<span class="work-title">' + esc(item.title || item.id) + '</span>' +
                  (prioTag ? '<span class="work-prio">' + esc(prioTag) + '</span>' : '') +
                '</div>'
              );
            }).join('') +
            (workMoreCount > 0
              ? '<div class="work-more">+' + workMoreCount + ' more · click to open Orderbook</div>'
              : '')
          : '<div class="work-empty">Use +Work button to add work item</div>';
        const workBoxTip = rawWorkItems.length
          ? ('Click to view all work items & progress for ' + w.slug + ' in Orderbook.')
          : ('No active or queued work items for ' + w.slug + '. Use + Work to add one.');
        const lp = ob.latestProgress;
        const workProgHtml = lp
          ? '<div class="work-prog" data-open-ob-slug="' + esc(w.slug) + '" data-tip="Latest crew progress — click to open Orderbook">📣 [' + esc(lp.phase) + (lp.percent !== null ? ' ' + lp.percent + '%' : '') + '] ' + esc(lp.summary) + ' · ' + fmtElapsed(lp.created_at) + ' ago</div>'
          : '';
        const workSecHtml =
          '<div class="card-sec">' +
            '<div class="card-sec-label">Work</div>' +
            '<div class="work-row">' +
              '<button type="button" class="work-add-btn" data-new-order-slug="' + esc(w.slug) + '" data-tip="Add a new Dispatch work item for ' + esc(w.slug) + '.">+ Work</button>' +
              '<div class="work-box' + (rawWorkItems.length ? ' clickable' : '') + '"' + (rawWorkItems.length ? ' data-open-ob-slug="' + esc(w.slug) + '"' : '') + ' data-tip="' + esc(workBoxTip) + '">' +
                workItemsHtml +
              '</div>' +
            '</div>' +
            workProgHtml +
          '</div>';

        const convBodyHtml = (w.fullStatusAvailable
          ? '<div class="split">' +
              '<div class="side ' + leftSideCls + '">' +
                '<div class="side-top"><span>👷 Super</span></div>' +
                '<div class="side-model" data-tip="' + esc(orchLabel) + '">' + esc(orchLabel) + '</div>' +
                '<div class="side-clock ' + leftClockCls + '" data-live-ts="' + esc(w.orchestrationPaused ? w.pausedAt : (fb.waiting ? fb.requestedAt : orch.lastSentAt)) + '" data-live-prefix="' + esc(w.orchestrationPaused ? 'Paused ' : (fb.waiting ? 'Waiting ' : 'Sent ')) + '" data-live-suffix="' + esc(!w.orchestrationPaused && !fb.waiting && orch.lastSentAt ? ' ago' : '') + '">' + esc(leftClockText) + '</div>' +
                (orchSubText ? '<div class="side-sub">' + esc(orchSubText) + '</div>' : '') +
              '</div>' +
              '<div class="side ' + rightSideCls + '">' +
                '<div class="side-top"><span>✦ Claude Code</span></div>' +
                '<div class="side-model" data-tip="' + esc(ccLabel) + '">' + esc(ccLabel) + '</div>' +
                '<div class="side-clock ' + rightClockCls + '" data-live-ts="' + esc(isWorking ? (cc.lastTurnStartedAt || orch.lastSentAt) : cc.lastReplyAt) + '" data-live-prefix="' + esc(isWorking ? 'Thinking · ' : (cc.lastReplyAt ? 'Replied ' : '')) + '" data-live-suffix="' + esc(!isWorking && cc.lastReplyAt ? ' ago' : '') + '">' + esc(rightClockText) + '</div>' +
                '<div class="side-sub">' + esc(ccHourlyCapStr) + '</div>' +
              '</div>' +
            '</div>'
          : '') +
          meterHtml +
          tickerHtml;

        const assignBarHtml = (!w.projectSlug && roadProjects.length > 0)
          ? '<div class="assign-proj-bar">'
              + '<span>🛣️ Project:</span>'
              + '<select data-assign-select="' + esc(w.slug) + '">'
              + roadProjects.map((rp) => '<option value="' + esc(rp.slug) + '">' + esc(rp.slug) + '</option>').join('')
              + '</select>'
              + '<button type="button" data-assign-crew-btn="' + esc(w.slug) + '" class="primary">Assign</button>'
            + '</div>'
          : '';

        const headTermBtnHtml = '<a class="card-head-term" href="' + esc(w.urls.terminal) + '" target="_blank" rel="noopener noreferrer" data-tip="Open context-aware web terminal (auto-launches Claude if shell is idle).">💻 Terminal</a>';

        return (
          '<section class="card ' + st.cardCls + '">' +
            billingTopHtml +
            '<div class="card-head">' +
              '<div class="card-head-left">' +
                '<div class="worker-name"><span class="dot ' + st.dotCls + '"></span>' + esc(w.slug) + '</div>' +
                headTermBtnHtml +
              '</div>' +
              '<div class="card-head-right">' +
                '<button type="button" class="help-circle" data-open-card-help="' + esc(w.slug) + '" data-tip="Crew card guide & full New-Machine Assign Super prompt for ' + esc(w.slug) + '." aria-label="Help for ' + esc(w.slug) + '">?</button>' +
              '</div>' +
            '</div>' +
            assignBarHtml +
            '<div class="card-sec">' +
              '<div class="card-sec-label">Status</div>' +
              modeStripHtml +
              rationStripHtml +
              staleStripHtml +
              externalWaitsStripHtml +
              toolStripHtml +
              feedbackBoxHtml +
            '</div>' +
            (convBodyHtml
              ? '<div class="card-sec">' +
                  '<div class="card-sec-label">Conversation</div>' +
                  convBodyHtml +
                '</div>'
              : '') +
            workSecHtml +
            '<div class="card-sec">' +
              '<div class="card-sec-label">Controls / Docs</div>' +
              '<div class="actions-row">' +
                (w.projectSlug ? '<button type="button" data-crew-super="' + esc(w.slug) + '" data-crew-project="' + esc(w.projectSlug) + '" data-tip="' + (activeCrewSuper ? ('Manage active Super (' + esc(activeCrewSuper.id) + ') or launch a fresh Super shift on ' + esc(w.slug) + '.') : ('Launch a 1:1 Superintendent (Super) shift for ' + esc(w.slug) + '.')) + '">👷 Super</button>' : '') +
                (w.urls.secrets ? '<a class="btn" href="' + esc(w.urls.secrets) + '" target="_blank" rel="noopener noreferrer" data-tip="Open password-masked /tooling-secrets form (dev/CLI tooling keys only; zero restart).">🔑 Secrets</a>' : '') +
                (w.projectSlug ? '<button type="button" data-crew-repos="' + esc(w.slug) + '" data-crew-project="' + esc(w.projectSlug) + '" data-tip="Assign Target (R/W) or Reference (RO) repos from ' + esc(w.projectSlug) + ' to ' + esc(w.slug) + '.">📦 Repos</button>' : '') +
                (w.projectSlug ? '<button type="button" data-crew-billing="' + esc(w.slug) + '" data-crew-project="' + esc(w.projectSlug) + '" data-tip="Switch ' + esc(w.slug) + ' between Claude Sub (OAuth) and Project API Keys (AI Gateway BYOK) or override Project Defaults per tier.">💳 Billing</button>' : '') +
                (attachedRepos.length > 0 ? '<button type="button" data-sync-crew-repos="' + esc(w.slug) + '" data-tip="Push encrypted repo FGTs, configure URL-scoped git auth, and auto-clone missing repos into /workspace/<repo> on ' + esc(w.slug) + '.">🔄 Sync Repos</button>' : '') +
                prioSelectHtml +
              '</div>' +
              (quickToggle ? '<div class="actions">' + quickToggle + '</div>' : '') +
              (docsRowParts.length ? '<div class="meta">' + docsRowParts.join('') + '</div>' : '') +
              (previewRowParts.length ? '<div class="meta">' + previewRowParts.join('') + '</div>' : '') +
            '</div>' +
            sessionFooterHtml +
          '</section>'
        );
      };

      const workersByProject = new Map();
      const unassignedWorkers = [];
      for (const w of workers) {
        if (w.projectSlug) {
          if (!workersByProject.has(w.projectSlug)) workersByProject.set(w.projectSlug, []);
          workersByProject.get(w.projectSlug).push(w);
        } else {
          unassignedWorkers.push(w);
        }
      }

      const sectionHtmlList = [];
      for (const rp of roadProjects) {
        const rpWorkers = workersByProject.get(rp.slug) || [];
        const activeSupers = (Array.isArray(rp.supers) ? rp.supers : []).filter((s) => s.status !== 'ended' && s.crew_slug);
        const supervisedCrewSlugs = new Set(activeSupers.map((s) => s.crew_slug));
        const supervisedCount = rpWorkers.filter((w) => supervisedCrewSlugs.has(w.slug)).length;
        const rpDocs = Array.isArray(rp.docs) ? rp.docs : [];
        const rpGuidebooks = Array.isArray(rp.guidebooks) ? rp.guidebooks : [];
        const statusBadge = rp.super_docs_ready
          ? '<span class="badge ok">Docs Ready</span>'
          : (rp.status === 'active'
              ? '<span class="badge blue">Active</span>'
              : '<span class="badge warn">Briefing</span>');
        const rpRepos = Array.isArray(rp.repos) ? rp.repos : [];
        const supersRollupLabel = rpWorkers.length > 0
          ? ('👷 ' + supervisedCount + '/' + rpWorkers.length + ' Supervised')
          : '👷 0 Supers';
        const supersPill = '<button type="button" class="pill" style="cursor:pointer" data-rp-supers="' + esc(rp.slug) + '" data-tip="Read-only rollup of active 1:1 Crew Supers, last Super activity, shift history, and Super Docs on ' + esc(rp.slug) + '.">' + supersRollupLabel + '</button>';
        const crewsPill = '<span class="pill">🛠️ ' + rpWorkers.length + ' Crew' + (rpWorkers.length === 1 ? '' : 's') + '</span>';

        // Project-level GitHub auth pill (aggregated from project crews)
        const ghConnectedWorkers = rpWorkers.filter((w) => w.githubConnected === true);
        const ghDisconnectedWorkers = rpWorkers.filter((w) => w.githubConnected === false);
        const ghPrimaryAcct = (ghConnectedWorkers.find((w) => w.githubAccount) || {}).githubAccount || '';
        const ghTargetUrl = (ghDisconnectedWorkers[0]?.urls?.githubAuth)
          || (ghConnectedWorkers[0]?.urls?.githubAuth)
          || (rpWorkers[0]?.urls?.githubAuth)
          || '';
        let ghProjectBadgeHtml = '';
        if (ghDisconnectedWorkers.length > 0) {
          const discList = ghDisconnectedWorkers.map((w) => w.slug).join(', ');
          const ghWarnLabel = ghConnectedWorkers.length > 0
            ? ('GH ⚠ ' + ghConnectedWorkers.length + '/' + (ghConnectedWorkers.length + ghDisconnectedWorkers.length))
            : 'GH ⚠';
          ghProjectBadgeHtml = ghTargetUrl
            ? '<a class="badge warn gh-badge" href="' + esc(ghTargetUrl) + '" target="_blank" rel="noopener noreferrer" data-tip="GitHub auth not connected on: ' + esc(discList) + '. Click to connect at /github-auth.">' + esc(ghWarnLabel) + '</a>'
            : '<span class="badge warn gh-badge" data-tip="GitHub auth not connected on: ' + esc(discList) + '.">' + esc(ghWarnLabel) + '</span>';
        } else if (ghConnectedWorkers.length > 0) {
          const connList = ghConnectedWorkers.map((w) => w.slug).join(', ');
          ghProjectBadgeHtml = ghTargetUrl
            ? '<a class="badge ok gh-badge" href="' + esc(ghTargetUrl) + '" target="_blank" rel="noopener noreferrer" data-tip="GitHub repo access active' + (ghPrimaryAcct ? (' (' + esc(ghPrimaryAcct) + ')') : '') + ' on ' + esc(connList) + '. Click to manage at /github-auth.">GH ✓' + (ghPrimaryAcct ? ' ' + esc(ghPrimaryAcct) : '') + '</a>'
            : '<span class="badge ok gh-badge" data-tip="GitHub repo access active on ' + esc(connList) + '.">GH ✓' + (ghPrimaryAcct ? ' ' + esc(ghPrimaryAcct) : '') + '</span>';
        } else {
          ghProjectBadgeHtml = '<span class="badge muted gh-badge" data-tip="GitHub /github-auth status will appear once a Crew in ' + esc(rp.slug) + ' is online.">GH ○</span>';
        }

        // Split project repos into Target (R/W) and Reference (RO) groups
        const targetRepoEntries = [];
        const refRepoEntries = [];
        for (const r of rpRepos) {
          const seats = Array.isArray(r.seats) ? r.seats : [];
          const tSeats = seats.filter((s) => s.role === 'target');
          const rSeats = seats.filter((s) => s.role === 'reference');
          const roOnly = Boolean(r.hasRoToken && !r.hasRwToken);
          if (tSeats.length > 0 || (seats.length === 0 && !roOnly)) {
            targetRepoEntries.push({ repo: r, seats: tSeats });
          }
          if (rSeats.length > 0 || (seats.length === 0 && roOnly)) {
            refRepoEntries.push({ repo: r, seats: rSeats });
          }
        }
        const targetRepoPillsHtml = targetRepoEntries.map(({ repo: r, seats }) => {
          const seatsHtml = seats.length > 0
            ? seats.map((s) => '<span class="rp-repo-seat" data-tip="Crew ' + esc(s.crew_slug) + ' holds a Target (R/W) seat on ' + esc(r.full_name) + (s.branch_prefix ? ' · branch ' + esc(s.branch_prefix) : '') + '">' + esc(s.crew_slug) + '</span>').join('')
            : '<span class="rp-repo-seat unassigned" data-tip="No Crew assigned a Target seat yet — click 📦 Repos on a Crew card to assign.">unassigned</span>';
          return '<span class="rp-repo-pill target">'
            + '<a href="' + esc(r.html_url || '#') + '" target="_blank" rel="noopener noreferrer" data-tip="Target repo: ' + esc(r.full_name) + ' (branch: ' + esc(r.default_branch || 'main') + ')">' + esc(r.repo_name || r.full_name) + '</a>'
            + seatsHtml
          + '</span>';
        }).join('');
        const refRepoPillsHtml = refRepoEntries.map(({ repo: r, seats }) => {
          const refTip = 'Reference (RO) repo: ' + (r.full_name || r.repo_name) + (seats.length ? (' · used by ' + seats.map((s) => s.crew_slug).join(', ')) : ' · unassigned');
          return '<span class="rp-repo-pill reference">'
            + '<a href="' + esc(r.html_url || '#') + '" target="_blank" rel="noopener noreferrer" data-tip="' + esc(refTip) + '">' + esc(r.repo_name || r.full_name) + '</a>'
          + '</span>';
        }).join('');

        const rpReposAreaHtml =
          '<div class="rp-repos-bar" data-rp-repos-area="' + esc(rp.slug) + '">'
            + ghProjectBadgeHtml
            + '<span class="rp-repo-sep" aria-hidden="true"></span>'
            + '<div class="rp-repo-group">'
              + '<span class="rp-pill-pair">'
                + '<button type="button" class="pill" style="cursor:pointer" data-rp-repos="' + esc(rp.slug) + '" data-rp-repos-mode="target" data-tip="Manage Target (R/W) repos and tokens on ' + esc(rp.slug) + '.">🛠️ ' + targetRepoEntries.length + ' Target</button>'
                + '<button type="button" class="rp-inline-btn" data-rp-repos="' + esc(rp.slug) + '" data-rp-repos-mode="target" data-tip="Add a Target (R/W) repository to ' + esc(rp.slug) + '.">+ Target</button>'
              + '</span>'
              + targetRepoPillsHtml
            + '</div>'
            + '<span class="rp-repo-sep" aria-hidden="true"></span>'
            + '<div class="rp-repo-group">'
              + '<span class="rp-pill-pair">'
                + '<button type="button" class="pill" style="cursor:pointer" data-rp-repos="' + esc(rp.slug) + '" data-rp-repos-mode="reference" data-tip="Manage Reference (RO) repos and tokens on ' + esc(rp.slug) + '.">📖 ' + refRepoEntries.length + ' Reference</button>'
                + '<button type="button" class="rp-inline-btn" data-rp-repos="' + esc(rp.slug) + '" data-rp-repos-mode="reference" data-tip="Add a Reference (RO) repository to ' + esc(rp.slug) + '.">+ Reference</button>'
              + '</span>'
              + refRepoPillsHtml
            + '</div>'
            + '<button type="button" class="help-circle" style="margin-left:auto" data-open-group-help="project-repos" data-help-project="' + esc(rp.slug) + '" data-tip="Help: 2-org GitHub model, Target (R/W) vs Reference (RO) repos, and encrypted FGT Vault on ' + esc(rp.slug) + '." aria-label="Project Repos Help for ' + esc(rp.slug) + '">?</button>'
          + '</div>';
        const docsChips = rpDocs.map((d) => {
          const docLabel = String(d.label || d.relPath || '').replace(new RegExp('\\.md$', 'i'), '');
          return '<a class="doc-link doc-md-link" href="' + esc(d.htmlUrl || '#') + '" target="_blank" rel="noopener noreferrer"'
            + ' data-doc-preview="1"'
            + ' data-doc-project="' + esc(rp.slug) + '"'
            + ' data-doc-path="' + esc(d.relPath || '') + '"'
            + ' data-doc-label="' + esc(docLabel) + '"'
            + ' data-doc-edit="' + esc(d.editUrl || d.htmlUrl || '#') + '"'
            + ' data-tip="Project Doc (' + esc(rp.slug) + '/' + esc(d.relPath || '') + ') — click to preview (Cmd/Ctrl-click for GitHub)">📄 ' + esc(docLabel) + '</a>';
        }).join('') + rpGuidebooks.map((g) => {
          return '<a class="doc-link doc-md-link" href="' + esc(g.htmlUrl || '#') + '" target="_blank" rel="noopener noreferrer"'
            + ' data-doc-preview="1"'
            + ' data-doc-project="' + esc(rp.slug) + '"'
            + ' data-doc-path="' + esc(g.relPath || ('guidebooks/' + g.slug + '.md')) + '"'
            + ' data-doc-label="📚 ' + esc(g.slug) + '"'
            + ' data-doc-edit="' + esc(g.editUrl || g.htmlUrl || '#') + '"'
            + ' data-tip="Mandated Project Guidebook (' + esc(rp.slug) + '/guidebooks/' + esc(g.slug) + '.md) — Commissioner-owned, hydrated by Supers &amp; synced read-only to Crews.">📚 ' + esc(g.slug) + '</a>';
        }).join('');
        const bodyHtml = rpWorkers.length > 0
          ? '<div class="grid">' + rpWorkers.map(renderCrewCard).join('') + '</div>'
          : '<div class="rp-empty">No Crews provisioned under <strong>' + esc(rp.slug) + '</strong> yet — click <strong>🛠️ + Crew</strong> above to spin one up, then launch a <strong>👷 Super</strong> directly on its Crew card.</div>';

        const supersPair = supersPill;
        const crewsPair = '<span class="rp-pill-pair">'
          + crewsPill
          + '<button type="button" class="rp-inline-btn primary" data-rp-new-crew="' + esc(rp.slug) + '" data-tip="Provision a new Crew under ' + esc(rp.slug) + '.">🛠️ + Crew</button>'
        + '</span>';

        const isEditingBrief = editingBriefSlug === rp.slug;
        const briefDraftVal = briefDrafts.has(rp.slug) ? briefDrafts.get(rp.slug) : (rp.brief || '');
        const isSavingBrief = savingBriefSlug === rp.slug;
        const rpBriefHtml = isEditingBrief
          ? '<div class="rp-brief rp-brief-editing" data-rp-brief-wrap="' + esc(rp.slug) + '">'
              + '<textarea class="rp-brief-editor-input" data-rp-brief-input="' + esc(rp.slug) + '" placeholder="Short description of this Road Project..." ' + (isSavingBrief ? 'disabled' : '') + '>' + esc(briefDraftVal) + '</textarea>'
              + '<div class="rp-brief-editor-actions">'
                + '<button type="button" class="primary" data-rp-brief-save="' + esc(rp.slug) + '" ' + (isSavingBrief ? 'disabled' : '') + '>' + (isSavingBrief ? 'Saving…' : 'Save') + '</button>'
                + '<button type="button" data-rp-brief-cancel="' + esc(rp.slug) + '" ' + (isSavingBrief ? 'disabled' : '') + '>Cancel</button>'
                + '<span class="rp-brief-editor-hint">Enter to save · Shift+Enter for newline · Esc to cancel</span>'
              + '</div>'
            + '</div>'
          : '<div class="rp-brief rp-brief-editable' + (rp.brief ? '' : ' rp-brief-empty') + '" role="button" tabindex="0" data-rp-brief-edit="' + esc(rp.slug) + '" data-tip="Click to edit project description inline">'
              + '<span class="rp-brief-text">' + esc(rp.brief || '+ Add project description…') + '</span>'
              + '<span class="rp-brief-edit-icon" aria-hidden="true">✎ Edit</span>'
            + '</div>';

        sectionHtmlList.push(
          '<section class="road-project-section" data-road-project="' + esc(rp.slug) + '">'
            + rpBriefHtml
            + '<div class="rp-header">'
              + '<div class="rp-title-group">'
                + '<div class="rp-title-row">'
                  + '<h2 class="rp-title">🛣️ ' + esc(rp.name && rp.name !== rp.slug ? (rp.name + ' (' + rp.slug + ')') : rp.slug) + '</h2>'
                  + supersPair
                  + crewsPair
                + '</div>'
                + '<div class="rp-docs">' + statusBadge + docsChips + '</div>'
              + '</div>'
              + '<div class="rp-actions">'
                + '<button type="button" data-rp-providers="' + esc(rp.slug) + '" data-tip="Manage Project Default API Keys (Cloudflare AI Gateway BYOK) &amp; 3-Tier Model Assignment (Chief &amp; Workers) on ' + esc(rp.slug) + '.">🔑 API Keys' + ((Array.isArray(rp.apiProviders) && rp.apiProviders.filter((p) => p.enabled).length > 0) ? (' (' + rp.apiProviders.filter((p) => p.enabled).length + ')') : '') + '</button>'
                + '<a class="btn" href="/monitor/' + esc(encodeURIComponent(rp.slug)) + '" data-open-monitor-modal="1" data-modal-title="🛣️ ' + esc(rp.name && rp.name !== rp.slug ? (rp.name + ' (' + rp.slug + ')') : rp.slug) + ' Chats" data-tip="Open live chats for all Crews in ' + esc(rp.slug) + ' in a modal over the Dashboard.">💬 Chats</a>'
                + '<button type="button" data-rp-edit="' + esc(rp.slug) + '" data-tip="Edit brief/status or archive this Road Project.">⚙️ Edit</button>'
                + '<button type="button" data-rp-revise="' + esc(rp.slug) + '" data-tip="Launch Commissioner Review — reads live progress, work orders, ideas &amp; current docs, and posts updates or queues Work Orders (long-lived scoped token, revocable anytime).">🏛️ Commissioner</button>'
                + '<button type="button" class="help-circle" data-open-group-help="project-header" data-help-project="' + esc(rp.slug) + '" data-tip="Help: Road Project controls, Project Docs, Supers, Crews, API Keys, Chats, and Commissioner Review." aria-label="Road Project Controls Help for ' + esc(rp.slug) + '">?</button>'
              + '</div>'
            + '</div>'
            + rpReposAreaHtml
            + bodyHtml
          + '</section>'
        );
      }

      if (unassignedWorkers.length > 0) {
        const hintText = roadProjects.length > 0
          ? 'Existing Crews not yet linked to a Road Project — pick a Road Project on any card to assign it.'
          : 'Existing Crews not yet linked to a Road Project — create a Project via + Project or 🏛️ + Commissioner to assign them.';
        sectionHtmlList.push(
          '<section class="road-project-section unassigned">'
            + '<div class="rp-header">'
              + '<div class="rp-title-group">'
                + '<div class="rp-title-row">'
                  + '<h2 class="rp-title">📦 Unassigned Crews</h2>'
                  + '<span class="pill">🛠️ ' + unassignedWorkers.length + ' Crew' + (unassignedWorkers.length === 1 ? '' : 's') + '</span>'
                + '</div>'
                + '<div class="rp-brief">' + esc(hintText) + '</div>'
              + '</div>'
            + '</div>'
            + '<div class="grid">' + unassignedWorkers.map(renderCrewCard).join('') + '</div>'
          + '</section>'
        );
      }

      gridEl.innerHTML = sectionHtmlList.join('');

      if (focusedSlug) {
        const inp = gridEl.querySelector('input[data-reply-input="' + focusedSlug + '"]');
        if (inp) {
          inp.focus();
          if (selStart !== null) {
            try { inp.setSelectionRange(selStart, selEnd ?? selStart); } catch {}
          }
        }
      } else if (focusedBriefSlug) {
        const ta = gridEl.querySelector('textarea[data-rp-brief-input="' + focusedBriefSlug + '"]');
        if (ta) {
          ta.focus();
          if (selStart !== null) {
            try { ta.setSelectionRange(selStart, selEnd ?? selStart); } catch {}
          }
        }
      }
    }

    function openInlineRpBriefEditor(slug) {
      if (!slug || savingBriefSlug) return;
      const rp = (Array.isArray(latestData?.roadProjects) ? latestData.roadProjects : []).find((p) => p.slug === slug);
      editingBriefSlug = slug;
      briefDrafts.set(slug, rp?.brief || '');
      if (latestData) renderWorkers(latestData);
      const ta = gridEl.querySelector('textarea[data-rp-brief-input="' + slug + '"]');
      if (ta) {
        ta.focus();
        const len = ta.value.length;
        try { ta.setSelectionRange(len, len); } catch {}
      }
    }

    function cancelInlineRpBriefEditor(slug) {
      if (savingBriefSlug && savingBriefSlug === slug) return;
      editingBriefSlug = '';
      if (slug) briefDrafts.delete(slug);
      if (latestData) renderWorkers(latestData);
    }

    async function saveInlineRpBrief(slug) {
      if (!slug || savingBriefSlug) return;
      const ta = gridEl.querySelector('textarea[data-rp-brief-input="' + slug + '"]');
      const nextBrief = (ta ? ta.value : (briefDrafts.get(slug) || '')).trim();
      const rp = (Array.isArray(latestData?.roadProjects) ? latestData.roadProjects : []).find((p) => p.slug === slug);
      const prevBrief = String(rp?.brief || '').trim();
      if (nextBrief === prevBrief) {
        cancelInlineRpBriefEditor(slug);
        return;
      }
      savingBriefSlug = slug;
      briefDrafts.set(slug, nextBrief);
      if (latestData) renderWorkers(latestData);
      try {
        const res = await fetch('/api/projects/' + encodeURIComponent(slug), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ brief: nextBrief }),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Failed to update project description' }));
        if (!res.ok || !data.ok) {
          showBanner('err', data.error || 'Failed to update project description');
          return;
        }
        if (rp) rp.brief = nextBrief;
        editingBriefSlug = '';
        briefDrafts.delete(slug);
        showBanner('info', 'Updated description for "' + slug + '".');
        if (latestData) renderWorkers(latestData);
        loadFleet(true);
      } catch (err) {
        showBanner('err', 'Failed to update project description: ' + (err?.message || err));
      } finally {
        savingBriefSlug = '';
        if (editingBriefSlug === slug && latestData) {
          renderWorkers(latestData);
          const retryTa = gridEl.querySelector('textarea[data-rp-brief-input="' + slug + '"]');
          if (retryTa) retryTa.focus();
        }
      }
    }

    let refreshPaused = false;
    const pauseRefreshBtn = document.getElementById('pause-refresh-btn');

    function updatePauseRefreshUi() {
      if (pauseRefreshBtn) {
        pauseRefreshBtn.textContent = refreshPaused ? '▶ Resume Refresh' : '⏸ Pause Refresh';
        pauseRefreshBtn.classList.toggle('resume', refreshPaused);
      }
      tickClocks();
    }

    function tickClocks() {
      gridEl.querySelectorAll('[data-live-ts]').forEach((el) => {
        const ts = el.dataset.liveTs;
        if (!ts) return;
        const prefix = el.dataset.livePrefix || '';
        const suffix = el.dataset.liveSuffix || '';
        el.textContent = prefix + fmtElapsed(ts) + suffix;
      });
      if (refreshPaused) {
        const secPart = lastSyncedMs > 0 ? (' · ' + Math.max(0, Math.floor((Date.now() - lastSyncedMs) / 1000)) + 's ago') : '';
        heartbeatEl.innerHTML = '<span class="dot amber"></span>Paused' + secPart;
      } else if (lastSyncedMs > 0) {
        const sec = Math.max(0, Math.floor((Date.now() - lastSyncedMs) / 1000));
        const cadence = Math.round(currentIntervalMs / 1000) + 's';
        heartbeatEl.innerHTML = '<span class="dot green pulse"></span>Live (' + cadence + ') · ' + sec + 's ago';
      }
    }

    function scheduleNextPoll() {
      if (pollTimer) clearTimeout(pollTimer);
      if (refreshPaused || (autoEl && !autoEl.checked)) return;
      pollTimer = setTimeout(loadFleet, currentIntervalMs);
    }

    async function loadFleet(forceFresh = false) {
      refreshBtn.disabled = true;
      try {
        const res = await fetch(forceFresh ? '/api/fleet?refresh=1' : '/api/fleet', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json().catch(() => ({ ok: false, error: 'Invalid response from /api/fleet' }));
        if (!res.ok || !data.ok) {
          showBanner('err', data.error || ('Failed to load fleet (HTTP ' + res.status + ')'));
          summaryEl.textContent = 'Error';
          return;
        }
        latestData = data;
        lastSyncedMs = Date.now();
        // Adaptive AJAX cadence: 5s when any worker is working or needs attention, 15s when calm
        currentIntervalMs = (data.workingCount > 0 || data.attentionCount > 0) ? 5000 : 15000;
        showBanner('', '');
        renderWorkers(data);
        tickClocks();
      } catch (err) {
        showBanner('err', 'Failed to refresh fleet: ' + (err && err.message ? err.message : err));
      } finally {
        refreshBtn.disabled = false;
        scheduleNextPoll();
      }
    }

    async function sendFeedbackReply(slug, payload) {
      const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/feedback-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Unexpected response' }));
      if (!res.ok || !data.ok) {
        showBanner('err', data.error || 'Failed to send feedback reply');
      } else {
        replyDrafts.delete(slug);
        showBanner('info', data.message || ('Feedback sent to ' + slug));
      }
      await loadFleet();
    }

    gridEl.addEventListener('submit', async (e) => {
      const form = e.target.closest('form[data-feedback-form]');
      if (!form) return;
      e.preventDefault();
      const slug = form.dataset.feedbackForm;
      const inp = form.querySelector('input[data-reply-input]');
      const reply = (inp?.value || '').trim();
      if (!reply) return;
      await sendFeedbackReply(slug, { reply });
    });

    async function updatePolicy(slug, payload) {
      const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/policy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Unexpected response' }));
      showBanner(res.ok && data.ok ? 'info' : 'err', data.message || data.error || 'Policy updated');
      await loadFleet();
    }

    gridEl.addEventListener('change', async (e) => {
      const sel = e.target.closest('select[data-priority-select]');
      if (!sel) return;
      sel.disabled = true;
      try {
        await updatePolicy(sel.dataset.prioritySelect, { priority: sel.value });
      } finally {
        sel.disabled = false;
      }
    });

    gridEl.addEventListener('keydown', (e) => {
      const briefEditEl = e.target.closest('div[data-rp-brief-edit]');
      if (briefEditEl && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        openInlineRpBriefEditor(briefEditEl.dataset.rpBriefEdit);
        return;
      }
      const briefTa = e.target.closest('textarea[data-rp-brief-input]');
      if (briefTa) {
        const slug = briefTa.dataset.rpBriefInput;
        if (e.key === 'Escape') {
          e.preventDefault();
          cancelInlineRpBriefEditor(slug);
        } else if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          saveInlineRpBrief(slug);
        }
      }
    });

    gridEl.addEventListener('click', async (e) => {
      const rpBriefEditEl = e.target.closest('[data-rp-brief-edit]');
      if (rpBriefEditEl) {
        openInlineRpBriefEditor(rpBriefEditEl.dataset.rpBriefEdit);
        return;
      }
      const rpBriefSaveBtn = e.target.closest('button[data-rp-brief-save]');
      if (rpBriefSaveBtn) {
        await saveInlineRpBrief(rpBriefSaveBtn.dataset.rpBriefSave);
        return;
      }
      const rpBriefCancelBtn = e.target.closest('button[data-rp-brief-cancel]');
      if (rpBriefCancelBtn) {
        cancelInlineRpBriefEditor(rpBriefCancelBtn.dataset.rpBriefCancel);
        return;
      }

      const emptyActionBtn = e.target.closest('button[data-empty-action]');
      if (emptyActionBtn) {
        const act = emptyActionBtn.dataset.emptyAction;
        if (act === 'commissioner') dashNewProjBtn?.click();
        else if (act === 'quick-project') quickProjBtn?.click();
        return;
      }

      const cardHelpBtn = e.target.closest('button[data-open-card-help]');
      if (cardHelpBtn) {
        openCardHelpModal(cardHelpBtn.dataset.openCardHelp);
        return;
      }

      const docsHelpBtn = e.target.closest('button[data-open-docs-help]');
      if (docsHelpBtn) {
        openDocsHelpModal(docsHelpBtn.dataset.openDocsHelp);
        return;
      }

      const clearWaitBtn = e.target.closest('button[data-clear-wait]');
      if (clearWaitBtn) {
        const waitId = clearWaitBtn.dataset.clearWait;
        clearWaitBtn.disabled = true;
        try {
          const res = await fetch('/api/roadwork/waits/' + encodeURIComponent(waitId) + '/clear', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ cleared_words: 'Marked cleared via CC Dispatch Works' }),
          });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.ok) {
            showBanner('error', (data && data.error) || 'Failed to clear external wait');
          } else {
            showBanner('info', 'External wait marked cleared — Roadwork status-url will now report cleared.');
            await fetchFleet(true);
          }
        } catch {
          showBanner('error', 'Network error clearing external wait');
        } finally {
          clearWaitBtn.disabled = false;
        }
        return;
      }

      const rpEditBtn = e.target.closest('button[data-rp-edit]');
      if (rpEditBtn) {
        openRpEditModal(rpEditBtn.dataset.rpEdit);
        return;
      }

      const rpSupersBtn = e.target.closest('button[data-rp-supers]');
      if (rpSupersBtn) {
        openRpSupersModal(rpSupersBtn.dataset.rpSupers);
        return;
      }

      const rpReposBtn = e.target.closest('button[data-rp-repos]');
      if (rpReposBtn) {
        openRpReposModal(rpReposBtn.dataset.rpRepos, rpReposBtn.dataset.rpReposMode || '');
        return;
      }

      const rpProvidersBtn = e.target.closest('button[data-rp-providers]');
      if (rpProvidersBtn) {
        openRpProvidersModal(rpProvidersBtn.dataset.rpProviders);
        return;
      }

      const crewSuperBtn = e.target.closest('button[data-crew-super]');
      if (crewSuperBtn) {
        openNewSuperModalForCrew(crewSuperBtn.dataset.crewProject || '', crewSuperBtn.dataset.crewSuper || '');
        return;
      }

      const crewBillingBtn = e.target.closest('button[data-crew-billing]');
      if (crewBillingBtn) {
        openCrewBillingModal(crewBillingBtn.dataset.crewBilling, crewBillingBtn.dataset.crewProject || '');
        return;
      }

      const crewReposBtn = e.target.closest('button[data-crew-repos]');
      if (crewReposBtn) {
        openCrewReposModal(crewReposBtn.dataset.crewRepos, crewReposBtn.dataset.crewProject || '');
        return;
      }

      const exitCrewBtn = e.target.closest('button[data-exit-crew]');
      if (exitCrewBtn) {
        const crewSlug = exitCrewBtn.dataset.exitCrew;
        const isWorking = exitCrewBtn.dataset.crewWorking === '1';
        if (isWorking && !confirm('Crew "' + crewSlug + '" is currently working. Send /exit to Claude Code anyway?')) {
          return;
        }
        const origLabel = exitCrewBtn.textContent;
        exitCrewBtn.disabled = true;
        exitCrewBtn.textContent = '⏳ Sending /exit...';
        try {
          const res = await fetch('/api/workers/' + encodeURIComponent(crewSlug) + '/prompt', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ prompt: '/exit', preserveSuper: true, force: isWorking }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || ('Failed to send /exit to ' + crewSlug));
          } else {
            showBanner('info', 'Sent /exit to ' + crewSlug + ' — click ▶ Resume Session once Claude exits to apply any pending updates and resume.');
            setTimeout(() => loadFleet(true), 1500);
          }
        } finally {
          exitCrewBtn.disabled = false;
          exitCrewBtn.textContent = origLabel;
        }
        return;
      }

      const resumeCrewBtn = e.target.closest('button[data-resume-crew]');
      if (resumeCrewBtn) {
        const crewSlug = resumeCrewBtn.dataset.resumeCrew;
        const resumeSessionId = (resumeCrewBtn.dataset.resumeSessionId || '').trim();
        const origLabel = resumeCrewBtn.textContent;
        resumeCrewBtn.disabled = true;
        resumeCrewBtn.textContent = '⏳ Resuming...';
        try {
          const res = await fetch('/api/workers/' + encodeURIComponent(crewSlug) + '/launch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ mode: 'auto', resumeSessionId }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || ('Failed to resume session on ' + crewSlug));
          } else {
            showBanner('info', 'Launching cc-launch on ' + crewSlug + ' — applying any pending Corhub/CC updates and resuming session in tmux...');
            setTimeout(() => loadFleet(true), 2500);
            setTimeout(() => loadFleet(true), 16000);
          }
        } finally {
          resumeCrewBtn.disabled = false;
          resumeCrewBtn.textContent = origLabel;
        }
        return;
      }

      const syncCrewReposBtn = e.target.closest('button[data-sync-crew-repos]');
      if (syncCrewReposBtn) {
        const crewSlug = syncCrewReposBtn.dataset.syncCrewRepos;
        const origLabel = syncCrewReposBtn.textContent;
        syncCrewReposBtn.disabled = true;
        syncCrewReposBtn.textContent = '⏳ Syncing...';
        try {
          const res = await fetch('/api/crews/' + encodeURIComponent(crewSlug) + '/repos/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ autoClone: true }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || 'Failed to sync repos to ' + crewSlug);
          } else if (data.sync && data.sync.ok) {
            const cnt = Array.isArray(data.sync.results) ? data.sync.results.length : 0;
            const fails = (data.sync.results || []).filter((r) => r.status === 'clone_failed');
            if (fails.length > 0) {
              showBanner('err', 'Synced ' + cnt + ' repo(s) to ' + crewSlug + ', but clone failed for ' + fails.map((f) => f.fullName + ': ' + f.error).join('; '));
            } else {
              showBanner('info', 'Synced ' + cnt + ' repo(s) + URL-scoped git auth to ' + crewSlug + '.');
            }
          } else {
            showBanner('err', 'Sync to ' + crewSlug + ' did not reach container: ' + (data.sync?.error || 'crew offline'));
          }
          await loadFleet(true);
        } finally {
          syncCrewReposBtn.disabled = false;
          syncCrewReposBtn.textContent = origLabel;
        }
        return;
      }

      const rpReviseBtn = e.target.closest('button[data-rp-revise]');
      if (rpReviseBtn) {
        const targetSlug = rpReviseBtn.dataset.rpRevise;
        if (dashNewProjModal) {
          dnpLastLaunch = null;
          setDnpTab('revise');
          dashNewProjModal.classList.add('open');
          loadExistingProjectsDropdown(targetSlug);
        }
        return;
      }

      const rpNewSuperBtn = e.target.closest('button[data-rp-new-super]');
      if (rpNewSuperBtn) {
        openNewSuperModalForCrew(rpNewSuperBtn.dataset.rpNewSuper, '');
        return;
      }

      const rpNewCrewBtn = e.target.closest('button[data-rp-new-crew]');
      if (rpNewCrewBtn) {
        openNewWorkerModalForProject(rpNewCrewBtn.dataset.rpNewCrew);
        return;
      }

      const assignCrewBtn = e.target.closest('button[data-assign-crew-btn]');
      if (assignCrewBtn) {
        const crewSlug = assignCrewBtn.dataset.assignCrewBtn;
        const sel = gridEl.querySelector('select[data-assign-select="' + crewSlug + '"]');
        const project_slug = (sel?.value || '').trim().toLowerCase();
        if (!project_slug) return;
        assignCrewBtn.disabled = true;
        try {
          const res = await fetch('/api/crews/' + encodeURIComponent(crewSlug) + '/assign-project', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ project_slug }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || 'Failed to assign crew to Road Project');
          } else {
            showBanner('info', 'Assigned crew "' + crewSlug + '" to Road Project "' + project_slug + '".');
            await loadFleet(true);
          }
        } finally {
          assignCrewBtn.disabled = false;
        }
        return;
      }

      const copyBtn = e.target.closest('button[data-copy-pickup]');
      if (copyBtn) {
        const slug = copyBtn.dataset.copyPickup;
        const prompt = 'Super, take the lead on ' + slug + '.';
        try {
          if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(prompt);
          const orig = copyBtn.textContent;
          copyBtn.textContent = '✓ Copied';
          setTimeout(() => { copyBtn.textContent = orig; }, 1400);
          showBanner('info', 'Copied "' + prompt + '" — paste into cc-super (new machine? click ? on the card for the full setup prompt)');
        } catch {
          showBanner('info', 'Assign Super prompt: ' + prompt);
        }
        return;
      }

      const openObStrip = e.target.closest('[data-open-ob-slug]');
      if (openObStrip && !e.target.closest('button, a')) {
        obFilterSlugEl.value = openObStrip.dataset.openObSlug;
        activeObTab = 'orders';
        tabOrdersBtn.classList.add('active');
        tabProgressBtn.classList.remove('active');
        orderbookModal.classList.add('open');
        loadOrderbookModal();
        return;
      }

      const newOrdBtn = e.target.closest('button[data-new-order-slug]');
      if (newOrdBtn) {
        openCreateOrderModal(newOrdBtn.dataset.newOrderSlug);
        return;
      }

      const boostBtn = e.target.closest('button[data-boost-slug]');
      if (boostBtn) {
        boostBtn.disabled = true;
        try { await updatePolicy(boostBtn.dataset.boostSlug, { boostMinutes: 30 }); } finally { boostBtn.disabled = false; }
        return;
      }
      const clearBoostBtn = e.target.closest('button[data-clear-boost]');
      if (clearBoostBtn) {
        clearBoostBtn.disabled = true;
        try { await updatePolicy(clearBoostBtn.dataset.clearBoost, { clearBoost: true }); } finally { clearBoostBtn.disabled = false; }
        return;
      }

      const approveBtn = e.target.closest('button[data-approve-feedback]');
      if (approveBtn) {
        approveBtn.disabled = true;
        try {
          await sendFeedbackReply(approveBtn.dataset.approveFeedback, { approve: true });
        } finally {
          approveBtn.disabled = false;
        }
        return;
      }

      const btn = e.target.closest('button[data-toggle]');
      if (!btn) return;
      const slug = btn.dataset.slug;
      const action = btn.dataset.toggle;
      btn.disabled = true;
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/' + action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: '{}',
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Unexpected response' }));
        if (!res.ok || !data.ok) {
          showBanner('err', data.error || 'Action failed');
        } else {
          showBanner('info', data.message || ('Updated ' + slug));
        }
        await loadFleet();
      } catch (err) {
        showBanner('err', 'Action failed: ' + (err && err.message ? err.message : err));
      } finally {
        btn.disabled = false;
      }
    });

    let lastObOrders = [];
    let editingOrder = null;

    function openCreateOrderModal(prefillSlug = '') {
      editingOrder = null;
      const titleHeading = document.getElementById('new-order-modal-title');
      const submitBtn = document.getElementById('ord-submit-btn');
      const slugInput = document.getElementById('ord-slug');
      if (titleHeading) titleHeading.textContent = 'Enqueue New Work Order';
      if (submitBtn) submitBtn.textContent = 'Submit Work Order';
      newOrderForm.reset();
      if (slugInput) {
        slugInput.readOnly = false;
        slugInput.value = prefillSlug || '';
      }
      document.getElementById('ord-prio').value = '2';
      document.getElementById('ord-payload').value = '{}';
      newOrderModal.classList.add('open');
      document.getElementById('ord-title').focus();
    }

    function openEditOrderModal(order) {
      if (!order) return;
      editingOrder = { id: order.id, worker_slug: order.worker_slug };
      const titleHeading = document.getElementById('new-order-modal-title');
      const submitBtn = document.getElementById('ord-submit-btn');
      const slugInput = document.getElementById('ord-slug');
      if (titleHeading) titleHeading.textContent = 'Edit Work Order — ' + order.id;
      if (submitBtn) submitBtn.textContent = 'Save Changes';
      if (slugInput) {
        slugInput.value = order.worker_slug || '';
        slugInput.readOnly = true;
      }
      document.getElementById('ord-prio').value = String(order.priority ?? 2);
      document.getElementById('ord-title').value = order.title || '';
      document.getElementById('ord-ref').value = order.external_ref || '';
      const payloadObj = order.payload && typeof order.payload === 'object' ? order.payload : {};
      document.getElementById('ord-payload').value = JSON.stringify(payloadObj, null, 2);
      newOrderModal.classList.add('open');
      document.getElementById('ord-title').focus();
    }

    async function loadOrderbookModal() {
      const slug = obFilterSlugEl.value;
      obBodyEl.innerHTML = '<div class="tick-empty">Loading...</div>';
      try {
        if (activeObTab === 'orders') {
          const url = '/api/orders?limit=80' + (slug ? '&worker_slug=' + encodeURIComponent(slug) : '');
          const data = await (await fetch(url, { headers: { 'X-Requested-With': 'fetch' } })).json();
          const orders = data.orders || [];
          lastObOrders = orders;
          if (!orders.length) {
            obBodyEl.innerHTML = '<div class="tick-empty">No work orders found.</div>';
            return;
          }
          obBodyEl.innerHTML = orders.map((o) => {
            const stCls = o.status === 'completed' ? 'ok' : (o.status === 'failed' || o.status === 'cancelled' ? 'muted' : (o.status === 'waiting_operator' ? 'warn' : 'blue'));
            const editBtn = '<button type="button" data-ob-edit-id="' + esc(o.id) + '" data-ob-slug="' + esc(o.worker_slug) + '">Edit</button>';
            const statusBtn = (o.status === 'queued' || o.status === 'claimed' || o.status === 'in_progress')
              ? '<button type="button" data-ob-status="cancelled" data-ob-slug="' + esc(o.worker_slug) + '" data-ob-id="' + esc(o.id) + '">Cancel</button>'
              : (o.status === 'failed' || o.status === 'cancelled'
                  ? '<button type="button" data-ob-status="queued" data-ob-slug="' + esc(o.worker_slug) + '" data-ob-id="' + esc(o.id) + '">Requeue</button>'
                  : '');
            const actBtns = editBtn + statusBtn;
            const payloadHtml = formatJsonWithLinks(o.payload);
            const resultHtml = formatJsonWithLinks(o.result);
            const drawers =
              (payloadHtml ? '<details class="ob-details"><summary>Payload JSON</summary><pre class="ob-json">' + payloadHtml + '</pre></details>' : '') +
              (resultHtml ? '<details class="ob-details"><summary>Result JSON</summary><pre class="ob-json">' + resultHtml + '</pre></details>' : '');
            return '<div class="ob-item">' +
              '<div class="ob-item-head"><strong>📦 ' + esc(o.id) + ' · ' + esc(o.title) + '</strong><div style="display:flex;gap:6px;align-items:center"><span class="pill">' + esc(o.worker_slug) + '</span><span class="pill">P' + esc(o.priority) + '</span><span class="badge ' + stCls + '">' + esc(o.status) + '</span>' + actBtns + '</div></div>' +
              (o.result_summary ? '<div style="color:#9da7b3">' + esc(o.result_summary) + '</div>' : '') +
              '<div style="font-size:11px;color:#6e7681">Created ' + fmtElapsed(o.created_at) + ' ago' + (o.claimed_by ? ' · Claimed by ' + esc(o.claimed_by) : '') + (o.external_ref ? ' · Ref: ' + esc(o.external_ref) : '') + '</div>' +
              drawers +
            '</div>';
          }).join('');
        } else {
          const url = '/api/progress?limit=80' + (slug ? '&worker_slug=' + encodeURIComponent(slug) : '');
          const data = await (await fetch(url, { headers: { 'X-Requested-With': 'fetch' } })).json();
          const items = data.progress || [];
          if (!items.length) {
            obBodyEl.innerHTML = '<div class="tick-empty">No progress updates yet.</div>';
            return;
          }
          obBodyEl.innerHTML = items.map((p) => {
            const detHtml = formatJsonWithLinks(p.details);
            return '<div class="ob-item">' +
              '<div class="ob-item-head"><span>📣 <strong>' + esc(p.worker_slug) + '</strong>' + (p.order_id ? ' · <code>' + esc(p.order_id) + '</code>' : '') + '</span><div style="display:flex;gap:6px"><span class="badge blue">' + esc(p.phase) + (p.percent !== null ? ' ' + p.percent + '%' : '') + '</span><span class="pill">' + esc(p.author) + '</span><span class="tick-age">' + fmtElapsed(p.created_at) + ' ago</span></div></div>' +
              '<div>' + esc(p.summary) + '</div>' +
              (detHtml ? '<details class="ob-details"><summary>Details JSON</summary><pre class="ob-json">' + detHtml + '</pre></details>' : '') +
            '</div>';
          }).join('');
        }
      } catch (err) {
        obBodyEl.innerHTML = '<div class="tick-empty">Error: ' + esc(err && err.message ? err.message : err) + '</div>';
      }
    }

    const cardHelpModal = document.getElementById('card-help-modal');
    const cardHelpTitleEl = document.getElementById('card-help-title');
    const cardHelpSnapshotEl = document.getElementById('card-help-snapshot');
    const cardHelpPromptEl = document.getElementById('card-help-prompt');
    const cardHelpCopyBtn = document.getElementById('card-help-copy-btn');

    function buildDispatchFullHandoffPrompt(w) {
      const slug = w.slug;
      const rosterName = String(DISPATCH_META.rosterName || DISPATCH_META.orgName || '').trim();
      const gcpProject = String(DISPATCH_META.gcpProjectId || '').trim();
      const runtimeRepoUrl = String(DISPATCH_META.superRuntimeRepoUrl || '').trim();
      const crewOrigin = (w.urls && w.urls.terminal) ? w.urls.terminal.replace(new RegExp('/terminal.*$'), '') : '';
      const dispatchOrigin = window.location.origin || '';
      const lines = [];
      lines.push('Super, take the lead on crew "' + slug + '"' + (rosterName ? ' (Works: ' + rosterName + ')' : '') + '.');
      lines.push('');
      lines.push('If this machine is not set up for cc-super yet:');
      lines.push('1. Open an existing local clone of cc-super, or clone ' + (runtimeRepoUrl || "your Works' cc-super repo") + '.');
      lines.push('2. Read its AGENTS.md and .agents/skills/cc-super-drive/SKILL.md.');
      const preflightParts = ['./scripts/super-preflight.sh'];
      if (rosterName) preflightParts.push('--works ' + rosterName);
      if (gcpProject) preflightParts.push('--gcp-project ' + gcpProject);
      preflightParts.push('--slug ' + slug);
      lines.push('3. Run: ' + preflightParts.join(' ') + ' — walk me through any missing prerequisite (node >= 22, gcloud auth login, or GitHub access to super-docs).');
      const coordParts = [];
      if (crewOrigin) coordParts.push('crew: ' + crewOrigin);
      if (dispatchOrigin) coordParts.push('dispatch: ' + dispatchOrigin);
      lines.push('4. Once ready, run: ./scripts/super-docs.sh hydrate ' + slug + ' — check Dispatch orders and live crew state' + (coordParts.length ? ' (' + coordParts.join(', ') + ')' : '') + ', and report readiness before sending anything to Claude.');
      if (w.orchestrationPaused) {
        lines.push('');
        lines.push('Note: Super is currently paused on ' + slug + ' — inspect recent terminal activity first and wait for explicit hand-back before sending anything to Claude.');
      }
      return lines.join('\\n');
    }

    function openCardHelpModal(slug) {
      const w = (latestData && Array.isArray(latestData.workers))
        ? latestData.workers.find((item) => item.slug === slug)
        : null;
      if (!w) return;
      cardHelpTitleEl.textContent = 'Crew Guide — ' + w.slug;
      const modeInfo = getWorkerModeBadge(w);
      const ccPermInfo = getClaudePermissionModeBadge(w);
      const bil = w.billing || { mode: 'interactive' };
      const bilText = bil.mode === 'openrouter' ? 'OpenRouter' : (bil.mode === 'anthropic-api' ? 'Anthropic API' : 'Billing (claude sub)');
      const chips = [modeInfo.text, ccPermInfo.text, bilText];
      if (w.lastSessionId) chips.push('Session: ' + w.lastSessionId.slice(0, 12));
      cardHelpSnapshotEl.innerHTML = chips.map((c) => '<span class="pill">' + esc(c) + '</span>').join('');
      cardHelpPromptEl.textContent = buildDispatchFullHandoffPrompt(w);
      cardHelpModal.classList.add('open');
    }

    if (cardHelpCopyBtn) {
      cardHelpCopyBtn.addEventListener('click', async () => {
        const text = cardHelpPromptEl.textContent || '';
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            const orig = cardHelpCopyBtn.textContent;
            cardHelpCopyBtn.textContent = '✓ Copied';
            setTimeout(() => { cardHelpCopyBtn.textContent = orig; }, 1600);
            showBanner('info', 'Copied full Assign Super prompt for new machine / cold chat.');
          }
        } catch {}
      });
    }
    const docsHelpModal = document.getElementById('docs-help-modal');
    const docsHelpTitleEl = document.getElementById('docs-help-title');
    const docsHelpPromptEl = document.getElementById('docs-help-prompt');
    const docsHelpCopyBtn = document.getElementById('docs-help-copy-btn');
    const docsHelpGhLink = document.getElementById('docs-help-gh-link');
    const docsHelpArchEl = document.getElementById('docs-help-arch');

    function openDocsHelpModal(slug) {
      const w = (latestData && Array.isArray(latestData.workers))
        ? latestData.workers.find((item) => item.slug === slug)
        : null;
      const cleanSlug = (w && w.slug) || slug || '<slug>';
      const repo = (w && w.docs && w.docs.repo) || (latestData && latestData.superDocsRepo) || '<gh-org>/cc-dispatch-super-docs';
      const rootDir = (w && w.docs && w.docs.rootDir) || 'crews';
      const docsUrl = (w && w.urls && w.urls.docs) || ('https://github.com/' + repo + '/tree/main/' + rootDir + '/' + encodeURIComponent(cleanSlug));
      if (docsHelpTitleEl) docsHelpTitleEl.textContent = '📄 Super Docs Guide — ' + cleanSlug;
      if (docsHelpPromptEl) {
        docsHelpPromptEl.textContent = 'Set up or update super-docs for ' + cleanSlug + ' using the cc-super-docs skill (.agents/skills/cc-super-docs/SKILL.md).';
      }
      if (docsHelpGhLink) {
        docsHelpGhLink.href = docsUrl;
        docsHelpGhLink.textContent = 'Open ' + rootDir + '/' + cleanSlug + ' in GitHub ↗';
      }
      if (docsHelpArchEl) {
        docsHelpArchEl.innerHTML =
          'Stored in your Works&rsquo; private <code>' + esc(repo) + '</code> GitHub repo under <code>' + esc(rootDir) + '/' + esc(cleanSlug) + '/</code> — strictly separate from the crew&rsquo;s code repo (<code>nexus-' + esc(cleanSlug) + '</code> or Utility <code>/workspace</code>). Works-wide policy lives in <code>shared/PLAYBOOK.md</code>; every <code>.md</code> file under <code>' + esc(rootDir) + '/' + esc(cleanSlug) + '/</code> (including <code>notes/*.md</code>) appears automatically as a chip on this card.';
      }
      if (docsHelpModal) docsHelpModal.classList.add('open');
    }

    if (docsHelpCopyBtn) {
      docsHelpCopyBtn.addEventListener('click', async () => {
        const text = (docsHelpPromptEl && docsHelpPromptEl.textContent) || '';
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            const orig = docsHelpCopyBtn.textContent;
            docsHelpCopyBtn.textContent = '✓ Copied';
            setTimeout(() => { docsHelpCopyBtn.textContent = orig; }, 1600);
            showBanner('info', 'Copied cc-super-docs prompt — paste into your Super session (Antigravity or Codex).');
          }
        } catch {}
      });
    }
    if (docsHelpModal) {
      docsHelpModal.addEventListener('click', (e) => {
        if (e.target === docsHelpModal) docsHelpModal.classList.remove('open');
      });
    }

    if (cardHelpModal) {
      cardHelpModal.addEventListener('click', (e) => {
        if (e.target === cardHelpModal) cardHelpModal.classList.remove('open');
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (newOrderModal && newOrderModal.classList.contains('open')) {
          newOrderModal.classList.remove('open');
          editingOrder = null;
          return;
        }
        if (orderbookModal && orderbookModal.classList.contains('open')) orderbookModal.classList.remove('open');
        if (cardHelpModal && cardHelpModal.classList.contains('open')) cardHelpModal.classList.remove('open');
        if (docsHelpModal && docsHelpModal.classList.contains('open')) docsHelpModal.classList.remove('open');
      }
    });

    if (alertsToggleBtn) {
      alertsToggleBtn.addEventListener('click', async () => {
        alertsEnabled = !alertsEnabled;
        if (alertsEnabled && typeof Notification !== 'undefined' && Notification.permission === 'default') {
          try { await Notification.requestPermission(); } catch {}
        }
        try { localStorage.setItem('cc_orch_alerts_enabled', alertsEnabled ? '1' : '0'); } catch {}
        syncAlertsBtn();
        if (alertsEnabled) {
          playAlertChime();
          showBanner('info', 'Desktop alerts & chime enabled for Operator Feedback and Stale Orders.');
        }
      });
    }

    document.getElementById('open-new-order-btn').addEventListener('click', () => {
      openCreateOrderModal('');
    });
    document.getElementById('open-orderbook-btn').addEventListener('click', () => {
      orderbookModal.classList.add('open');
      loadOrderbookModal();
    });
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => document.getElementById(btn.dataset.closeModal).classList.remove('open'));
    });
    tabOrdersBtn.addEventListener('click', () => {
      activeObTab = 'orders';
      tabOrdersBtn.classList.add('active');
      tabProgressBtn.classList.remove('active');
      loadOrderbookModal();
    });
    tabProgressBtn.addEventListener('click', () => {
      activeObTab = 'progress';
      tabProgressBtn.classList.add('active');
      tabOrdersBtn.classList.remove('active');
      loadOrderbookModal();
    });
    obFilterSlugEl.addEventListener('change', loadOrderbookModal);
    document.getElementById('ob-refresh-btn').addEventListener('click', loadOrderbookModal);

    obBodyEl.addEventListener('click', async (e) => {
      const editBtn = e.target.closest('button[data-ob-edit-id]');
      if (editBtn) {
        const ord = lastObOrders.find((o) => o.id === editBtn.dataset.obEditId && o.worker_slug === editBtn.dataset.obSlug);
        if (ord) openEditOrderModal(ord);
        return;
      }
      const btn = e.target.closest('button[data-ob-status]');
      if (!btn) return;
      btn.disabled = true;
      try {
        await fetch('/api/workers/' + encodeURIComponent(btn.dataset.obSlug) + '/orders/' + encodeURIComponent(btn.dataset.obId), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ status: btn.dataset.obStatus, author: 'operator' }),
        });
        await loadOrderbookModal();
        await loadFleet();
      } finally {
        btn.disabled = false;
      }
    });

    newOrderForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const slug = document.getElementById('ord-slug').value.trim();
      const title = document.getElementById('ord-title').value.trim();
      const priority = Number(document.getElementById('ord-prio').value);
      const external_ref = document.getElementById('ord-ref').value.trim();
      const rawPayload = document.getElementById('ord-payload').value.trim() || '{}';
      let payload;
      try {
        payload = JSON.parse(rawPayload);
      } catch {
        showBanner('err', 'Payload must be valid JSON.');
        return;
      }
      if (editingOrder) {
        const target = editingOrder;
        const res = await fetch('/api/workers/' + encodeURIComponent(target.worker_slug) + '/orders/' + encodeURIComponent(target.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ title, priority, external_ref, payload, author: 'operator' }),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Failed' }));
        if (!res.ok || !data.ok) {
          showBanner('err', data.error || 'Failed to update work order');
          return;
        }
        editingOrder = null;
        newOrderModal.classList.remove('open');
        newOrderForm.reset();
        showBanner('info', 'Updated ' + data.order.id + ' (' + data.order.title + ')');
        if (orderbookModal && orderbookModal.classList.contains('open')) await loadOrderbookModal();
        await loadFleet();
        return;
      }
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify({ worker_slug: slug, title, priority, external_ref, payload }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Failed' }));
      if (!res.ok || !data.ok) {
        showBanner('err', data.error || 'Failed to create work order');
        return;
      }
      newOrderModal.classList.remove('open');
      newOrderForm.reset();
      showBanner('info', 'Enqueued ' + data.order.id + ' for ' + data.order.worker_slug + (data.deduplicated ? ' (deduplicated)' : ''));
      if (orderbookModal && orderbookModal.classList.contains('open')) await loadOrderbookModal();
      await loadFleet();
    });

    function updateNewWorkerPreview() {
      if (!nwPreviewEl || !nwSlugEl) return;
      const raw = (nwSlugEl.value || '').trim().toLowerCase();
      const s = raw || '<slug>';
      const isUtility = Boolean(nwFlavorEl && (nwFlavorEl.value === 'utility' || nwFlavorEl.value === 'bare' || nwFlavorEl.value === 'solo' || nwFlavorEl.value === 'express'));
      const fl = isUtility ? 'Utility · bare' : 'Roadwork · corhub';
      const ghOwner = (latestData?.provisioning?.githubOwner || DISPATCH_META.githubOwner || '').trim();
      const nxPrefix = (DISPATCH_META.nexusRepoPrefix || 'nexus-');
      const nexusEnabled = Boolean(latestData?.provisioning?.nexusAutoCreateEnabled ?? DISPATCH_META.nexusAutoCreateEnabled);
      const repoRef = ghOwner ? (ghOwner + '/' + nxPrefix + s) : (nxPrefix + s);
      if (nwNexusWrapEl) nwNexusWrapEl.style.display = 'flex';
      if (nwNexusLabelEl) {
        nwNexusLabelEl.innerHTML = 'Auto-create private GitHub repo <code>' + esc(repoRef) + '</code> (<code>README.md</code> on <code>main</code>)';
      }
      if (nwNexusHintEl) {
        if (nexusEnabled) {
          nwNexusHintEl.style.color = '#86efac';
          nwNexusHintEl.textContent = isUtility
            ? ('✓ Ready — reserves ' + repoRef + ' (README.md on main) and passes NEXUS_GIT_REMOTE to Railway for clean future Roadwork promotion.')
            : ('✓ Ready — creates or idempotently reuses ' + repoRef + ' and passes NEXUS_GIT_REMOTE to Railway.');
        } else {
          nwNexusHintEl.style.color = '#fcd34d';
          nwNexusHintEl.textContent = '⚠ SCL_GITHUB_ADMIN_TOKEN not yet configured in GSM — provisioning will still succeed without creating the repo until the token is added.';
        }
      }
      const nexusNote = (nwCreateNexusEl?.checked) ? (' · Repo: ' + repoRef) : '';
      nwPreviewEl.textContent = 'Railway: cc-' + s + ' (' + fl + ')' + nexusNote + ' · URL: https://' + s + '.' + DISPATCH_META.domain + '/terminal';
    }
    function syncNewWorkerBilling() {
      if (!nwBillingEl || !nwApiFieldsEl) return;
      const isApi = nwBillingEl.value === 'anthropic-api' || nwBillingEl.value === 'openrouter';
      nwApiFieldsEl.style.display = isApi ? 'grid' : 'none';
      if (nwApiKeyEl) nwApiKeyEl.required = isApi;
    }
    if (nwSlugEl) nwSlugEl.addEventListener('input', updateNewWorkerPreview);
    if (nwFlavorEl) nwFlavorEl.addEventListener('change', updateNewWorkerPreview);
    if (nwCreateNexusEl) nwCreateNexusEl.addEventListener('change', updateNewWorkerPreview);
    if (nwBillingEl) nwBillingEl.addEventListener('change', syncNewWorkerBilling);
    if (nwImageEl) nwImageEl.addEventListener('input', () => { nwImageEl.dataset.userEdited = '1'; });
    if (nwHelpBtn && nwHelpPanel) {
      nwHelpBtn.addEventListener('click', () => {
        const isOpen = nwHelpPanel.classList.toggle('open');
        nwHelpBtn.classList.toggle('active', isOpen);
      });
    }
    const nwProjectSelect = document.getElementById('nw-project-select');
    const nwProjectSuperHint = document.getElementById('nw-project-super-hint');
    const nwPlanesWrap = document.getElementById('nw-planes-wrap');
    const nwPlanesChips = document.getElementById('nw-planes-chips');
    let nwCachedProjects = [];

    async function loadNewWorkerPlanes(projectSlug) {
      if (!nwPlanesWrap || !nwPlanesChips) return;
      if (!projectSlug) {
        nwPlanesWrap.style.display = 'none';
        nwPlanesChips.innerHTML = '';
        return;
      }
      nwPlanesWrap.style.display = 'none';
      nwPlanesChips.innerHTML = '';
      try {
        const res = await fetch('/api/projects/' + encodeURIComponent(projectSlug) + '/planes', {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json();
        if ((nwProjectSelect?.value || '').trim() !== projectSlug) return;
        const planes = Array.isArray(data?.planes) ? data.planes : [];
        if (planes.length === 0) return;
        nwPlanesChips.innerHTML = planes.map((p) => {
          const icon = p.crewType === 'utility' ? '🔧' : '🚧';
          const dim = p.alreadyProvisioned ? 'opacity:0.55;' : '';
          const tip = (p.owns ? (p.owns + ' · ') : '') + (p.alreadyProvisioned ? 'Already provisioned' : 'Click to fill Crew Slug & Type');
          return '<button type="button" data-plane-slug="' + esc(p.slug) + '" data-plane-type="' + esc(p.crewType) + '" data-tip="' + esc(tip) + '" style="padding:4px 9px;font-size:11.5px;' + dim + '">'
            + icon + ' ' + esc(p.slug) + (p.alreadyProvisioned ? ' ✓' : '')
            + '</button>';
        }).join('');
        nwPlanesWrap.style.display = 'flex';
      } catch {}
    }

    if (nwPlanesChips) {
      nwPlanesChips.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-plane-slug]');
        if (!btn) return;
        if (nwSlugEl) nwSlugEl.value = btn.dataset.planeSlug || '';
        if (nwFlavorEl) nwFlavorEl.value = btn.dataset.planeType === 'utility' ? 'utility' : 'roadwork';
        updateNewWorkerPreview();
      });
    }

    function updateNewWorkerProjectHint() {
      if (!nwProjectSelect || !nwProjectSuperHint) return;
      const slug = (nwProjectSelect.value || '').trim();
      if (!slug) {
        nwProjectSuperHint.style.color = '#fca5a5';
        nwProjectSuperHint.innerHTML = 'No Road Projects exist yet — create one via <strong>+ Project</strong> or <strong>🏛️ + Commissioner</strong> first.';
        if (nwSubmitBtn) nwSubmitBtn.disabled = true;
        loadNewWorkerPlanes('');
        loadNewWorkerRepos('');
        return;
      }
      if (nwSubmitBtn) nwSubmitBtn.disabled = false;
      const proj = nwCachedProjects.find((p) => p.slug === slug);
      const crewCnt = Array.isArray(proj?.crews) ? proj.crews.length : 0;
      nwProjectSuperHint.style.color = '#8b949e';
      nwProjectSuperHint.textContent = crewCnt > 0
        ? ('✓ ' + crewCnt + ' Crew' + (crewCnt === 1 ? '' : 's') + ' currently under "' + slug + '" — launch a 1:1 👷 Super right on the new Crew card once provisioned.')
        : ('✓ Provisioning first Crew under "' + slug + '" — launch its 1:1 👷 Super right on the Crew card once ready.');
      loadNewWorkerPlanes(slug);
      loadNewWorkerRepos(slug);
    }

    const nwReposWrap = document.getElementById('nw-repos-wrap');
    const nwReposList = document.getElementById('nw-repos-list');

    async function loadNewWorkerRepos(projectSlug) {
      if (!nwReposWrap || !nwReposList) return;
      if (!projectSlug) {
        nwReposWrap.style.display = 'none';
        nwReposList.innerHTML = '';
        return;
      }
      try {
        const res = await fetch('/api/projects/' + encodeURIComponent(projectSlug) + '/repos', {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if ((nwProjectSelect?.value || '').trim() !== projectSlug) return;
        const repos = Array.isArray(data?.repos) ? data.repos : [];
        if (repos.length === 0) {
          nwReposWrap.style.display = 'none';
          nwReposList.innerHTML = '';
          return;
        }
        nwReposList.innerHTML = repos.map((r) => {
          const roOnly = r.hasRoToken && !r.hasRwToken;
          const tokHint = roOnly
            ? '🔒 RO FGT only (Reference recommended)'
            : ((r.hasRwToken ? '🔑 R/W' : '') + (r.hasRwToken && r.hasRoToken ? ' · ' : '') + (r.hasRoToken ? '🔒 RO' : '') || 'uses /github-auth');
          return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 8px;background:#0d1117;border:1px solid #30363d;border-radius:6px">'
            + '<div style="min-width:0;flex:1">'
              + '<div style="font-size:12px;font-weight:600;color:#e6edf3">' + esc(r.full_name) + '</div>'
              + '<div style="font-size:11px;color:#8b949e">' + esc(tokHint) + ' · branch <code>' + esc(r.default_branch || 'main') + '</code></div>'
            + '</div>'
            + '<select data-nw-repo-role="' + esc(r.id) + '" style="width:auto;padding:4px 8px;font-size:11.5px">'
              + '<option value="">Off (do not attach)</option>'
              + (roOnly
                ? '<option value="reference">📖 Reference (RO) — recommended</option><option value="target">🛠️ Target (R/W — uses /github-auth)</option>'
                : '<option value="target">🛠️ Target (R/W)</option><option value="reference">📖 Reference (RO)</option>')
            + '</select>'
          + '</div>';
        }).join('');
        nwReposWrap.style.display = 'flex';
      } catch {
        nwReposWrap.style.display = 'none';
      }
    }

    async function loadNewWorkerProjects(preselectSlug = '') {
      if (!nwProjectSelect) return;
      nwProjectSelect.innerHTML = '<option value="">Loading Road Projects...</option>';
      try {
        const res = await fetch('/api/projects', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json();
        nwCachedProjects = Array.isArray(data?.projects) ? data.projects : [];
        nwProjectSelect.innerHTML = '';
        if (nwCachedProjects.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = 'No Road Projects yet — create a Road Project first';
          nwProjectSelect.appendChild(opt);
        } else {
          for (const p of nwCachedProjects) {
            const opt = document.createElement('option');
            opt.value = p.slug;
            const supCnt = (Array.isArray(p.supers) ? p.supers : []).filter((s) => s.status !== 'ended').length;
            opt.textContent = p.slug + ' (' + supCnt + ' super' + (supCnt === 1 ? '' : 's') + ', ' + (p.crews?.length || 0) + ' crew' + ((p.crews?.length || 0) === 1 ? '' : 's') + ')';
            nwProjectSelect.appendChild(opt);
          }
          if (preselectSlug && nwCachedProjects.some((p) => p.slug === preselectSlug)) {
            nwProjectSelect.value = preselectSlug;
          }
        }
      } catch {
        nwProjectSelect.innerHTML = '<option value="">Failed to load Road Projects</option>';
      }
      updateNewWorkerProjectHint();
    }

    function openNewWorkerModalForProject(preselectSlug = '') {
      if (!newWorkerModal) return;
      if (nwStatusEl) { nwStatusEl.className = 'nw-status'; nwStatusEl.innerHTML = ''; }
      if (nwHelpPanel) nwHelpPanel.classList.remove('open');
      if (nwHelpBtn) nwHelpBtn.classList.remove('active');
      syncNewWorkerBilling();
      updateNewWorkerPreview();
      newWorkerModal.classList.add('open');
      loadNewWorkerProjects(preselectSlug);
      if (nwSlugEl) nwSlugEl.focus();
    }

    if (nwProjectSelect) nwProjectSelect.addEventListener('change', updateNewWorkerProjectHint);
    if (openNewWorkerBtn && newWorkerModal) {
      openNewWorkerBtn.addEventListener('click', () => openNewWorkerModalForProject(''));
      newWorkerModal.addEventListener('click', (e) => {
        if (e.target === newWorkerModal) newWorkerModal.classList.remove('open');
      });
    }
    if (newWorkerForm) {
      newWorkerForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const project_slug = (nwProjectSelect?.value || '').trim().toLowerCase();
        if (!project_slug) {
          if (nwStatusEl) {
            nwStatusEl.className = 'nw-status err';
            nwStatusEl.textContent = 'Select a Road Project first (no ad-hoc orphan crews).';
          }
          return;
        }
        const slug = (nwSlugEl?.value || '').trim().toLowerCase();
        const crewType = nwFlavorEl?.value || 'roadwork';
        const workerFlavor = (crewType === 'utility' || crewType === 'bare' || crewType === 'solo' || crewType === 'express') ? 'bare' : 'corhub';
        const billingMode = nwBillingEl?.value || 'interactive';
        const apiKey = (nwApiKeyEl?.value || '').trim();
        const model = (document.getElementById('nw-model')?.value || '').trim();
        const initialWorkTitle = (document.getElementById('nw-work-title')?.value || '').trim();
        const initialWorkDetails = (document.getElementById('nw-work-notes')?.value || '').trim();
        const priority = Number(document.getElementById('nw-prio')?.value ?? 2);
        const image = (nwImageEl?.value || '').trim();
        const createNexusRepo = Boolean(nwCreateNexusEl ? nwCreateNexusEl.checked : true);
        const repoAttachments = [];
        if (nwReposList) {
          nwReposList.querySelectorAll('select[data-nw-repo-role]').forEach((sel) => {
            const role = (sel.value || '').trim();
            if (role === 'target' || role === 'reference') {
              repoAttachments.push({ repoId: sel.dataset.nwRepoRole, role });
            }
          });
        }

        if (nwSubmitBtn) nwSubmitBtn.disabled = true;
        if (nwStatusEl) {
          nwStatusEl.className = 'nw-status info';
          nwStatusEl.textContent = 'Provisioning ' + (createNexusRepo ? 'nexus-' + slug + ' repo, ' : '') + 'Cloudflare Tunnel, DNS CNAMEs, Railway project cc-' + slug + ' (' + crewType + ') under Road Project "' + project_slug + '"...';
        }
        try {
          const res = await fetch('/api/workers/provision', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ slug, project_slug, crewType, workerFlavor, billingMode, apiKey, model, initialWorkTitle, initialWorkDetails, priority, image, createNexusRepo, repoAttachments }),
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Unexpected response from /api/workers/provision' }));
          if (!res.ok || !data.ok) {
            if (nwStatusEl) {
              nwStatusEl.className = 'nw-status err';
              nwStatusEl.textContent = data.error || ('Provisioning failed (HTTP ' + res.status + ')');
            }
            return;
          }
          if (nwApiKeyEl) nwApiKeyEl.value = '';
          if (nwStatusEl) {
            const typeLabel = (data.crewType || crewType) === 'utility' ? '🔧 Utility' : '🚧 Roadwork';
            const nx = data.nexusRepo || null;
            let nexusLine = '';
            if (nx && nx.ok && nx.htmlUrl) {
              const nxVerb = nx.reused ? 'reused existing' : 'created private';
              nexusLine = '<div style="margin-top:4px;font-size:12px;color:#86efac">✓ Nexus repo (' + esc(nxVerb) + '): <a href="' + esc(nx.htmlUrl) + '" target="_blank" rel="noopener noreferrer" style="color:#93c5fd"><code>' + esc(nx.fullName || ('nexus-' + data.slug)) + '</code></a></div>';
            } else if (nx && !nx.ok) {
              nexusLine = '<div style="margin-top:4px;font-size:12px;color:#fcd34d">⚠ Nexus repo not auto-created: ' + esc(nx.reason || nx.error || 'unknown error') + '</div>';
            }
            nwStatusEl.className = 'nw-status ok';
            nwStatusEl.innerHTML =
              '<strong>Crew ' + esc(data.slug) + ' (' + esc(typeLabel) + ') provisioned &amp; deploying!</strong>' +
              ' Image: <code>' + esc(data.railway?.image || image) + '</code>' +
              (data.initialOrder ? (' · Queued initial work <code>' + esc(data.initialOrder.id) + '</code>') : '') +
              nexusLine +
              '<div class="nw-links">' +
                '<a class="btn primary" href="' + esc(data.urls?.terminal || '#') + '" target="_blank" rel="noopener noreferrer">Open Terminal</a>' +
                '<a class="btn" href="' + esc(data.urls?.githubAuth || '#') + '" target="_blank" rel="noopener noreferrer">Connect GitHub</a>' +
                (data.urls?.nexusRepo ? ('<a class="btn" href="' + esc(data.urls.nexusRepo) + '" target="_blank" rel="noopener noreferrer">🔗 Nexus Repo</a>') : '') +
                '<a class="btn" href="' + esc(data.urls?.preview || '#') + '" target="_blank" rel="noopener noreferrer">Preview URL</a>' +
                '<a class="btn" href="' + esc(data.urls?.railway || '#') + '" target="_blank" rel="noopener noreferrer">Open Railway</a>' +
              '</div>';
          }
          showBanner('info', 'Provisioned bus ' + data.slug + ' (cc-' + data.slug + ') — booting on Railway now.');
          await loadFleet(true);
        } catch (err) {
          if (nwStatusEl) {
            nwStatusEl.className = 'nw-status err';
            nwStatusEl.textContent = 'Provisioning request failed: ' + (err && err.message ? err.message : err);
          }
        } finally {
          if (nwSubmitBtn) nwSubmitBtn.disabled = false;
        }
      });
    }

    // Safe read-only Markdown renderer + ~450ms hover-intent preview for worker .md links
    const docContentCache = new Map();
    let docHoverTimer = null;
    let docCloseTimer = null;
    let docPreviewPinned = false;
    let docActiveKey = '';

    const BT = String.fromCharCode(96);
    const MD_FENCE = BT + BT + BT;

    function formatMdInline(escapedText) {
      let s = escapedText;
      s = s.replace(new RegExp(BT + '([^' + BT + ']+)' + BT, 'g'), '<code>$1</code>');
      s = s.replace(new RegExp('[*][*]([^*]+)[*][*]', 'g'), '<strong>$1</strong>');
      s = s.replace(new RegExp('__([^_]+)__', 'g'), '<strong>$1</strong>');
      s = s.replace(new RegExp('\\\\[([^\\\\]]+)\\\\]\\\\((https?://[^\\\\s)]+)\\\\)', 'g'), '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      return s;
    }

    function renderMarkdownSafe(md) {
      const nl = String.fromCharCode(10);
      const lines = String(md || '').replace(new RegExp('\\\\r\\\\n?', 'g'), nl).split(nl);
      const out = [];
      let inCode = false;
      let codeLines = [];
      let listType = '';
      const closeList = () => {
        if (listType) {
          out.push(listType === 'ol' ? '</ol>' : '</ul>');
          listType = '';
        }
      };

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith(MD_FENCE)) {
          closeList();
          if (inCode) {
            out.push('<pre><code>' + esc(codeLines.join(nl)) + '</code></pre>');
            codeLines = [];
            inCode = false;
          } else {
            inCode = true;
          }
          continue;
        }
        if (inCode) {
          codeLines.push(line);
          continue;
        }
        if (!trimmed) {
          closeList();
          continue;
        }
        if (new RegExp('^([-*_])\\\\1{2,}$').test(trimmed)) {
          closeList();
          out.push('<hr />');
          continue;
        }
        const hMatch = trimmed.match(new RegExp('^(#{1,4})\\\\s+(.+)$'));
        if (hMatch) {
          closeList();
          const lvl = hMatch[1].length;
          out.push('<h' + lvl + '>' + formatMdInline(esc(hMatch[2])) + '</h' + lvl + '>');
          continue;
        }
        const bqMatch = trimmed.match(new RegExp('^>\\\\s?(.*)$'));
        if (bqMatch) {
          closeList();
          out.push('<blockquote>' + formatMdInline(esc(bqMatch[1])) + '</blockquote>');
          continue;
        }
        const ulMatch = trimmed.match(new RegExp('^[-*+]\\\\s+(.+)$'));
        if (ulMatch) {
          if (listType !== 'ul') { closeList(); out.push('<ul>'); listType = 'ul'; }
          out.push('<li>' + formatMdInline(esc(ulMatch[1])) + '</li>');
          continue;
        }
        const olMatch = trimmed.match(new RegExp('^\\\\d+\\\\.\\\\s+(.+)$'));
        if (olMatch) {
          if (listType !== 'ol') { closeList(); out.push('<ol>'); listType = 'ol'; }
          out.push('<li>' + formatMdInline(esc(olMatch[1])) + '</li>');
          continue;
        }
        closeList();
        out.push('<p>' + formatMdInline(esc(trimmed)) + '</p>');
      }
      if (inCode) {
        out.push('<pre><code>' + esc(codeLines.join(nl)) + '</code></pre>');
      }
      closeList();
      return out.join('') || '<p style="color:#8b949e">(Empty markdown file)</p>';
    }

    function setDocPin(pinned) {
      docPreviewPinned = Boolean(pinned);
      if (docPinBtn) {
        docPinBtn.classList.toggle('pinned', docPreviewPinned);
        docPinBtn.textContent = docPreviewPinned ? '📌 Pinned' : '📌 Pin';
      }
    }

    function closeDocPreview() {
      if (docHoverTimer) { clearTimeout(docHoverTimer); docHoverTimer = null; }
      if (docCloseTimer) { clearTimeout(docCloseTimer); docCloseTimer = null; }
      docActiveKey = '';
      setDocPin(false);
      if (docPreviewModal) docPreviewModal.classList.remove('open');
    }

    function scheduleCloseDocPreview() {
      if (docPreviewPinned) return;
      if (docCloseTimer) clearTimeout(docCloseTimer);
      docCloseTimer = setTimeout(() => {
        if (!docPreviewPinned) closeDocPreview();
      }, 320);
    }

    async function openDocPreview(target, relPath, htmlUrl, editUrl, kind = 'crew') {
      if (!docPreviewModal || !docPreviewBody) return;
      const scopeKind = kind === 'project' || kind === 'shared' ? kind : 'crew';
      const titlePrefix = scopeKind === 'shared' ? 'shared' : target;
      const key = scopeKind + ':' + titlePrefix + ':' + relPath;
      docActiveKey = key;
      setDocPin(false);
      if (docPreviewTitle) docPreviewTitle.textContent = '📄 ' + titlePrefix + ' / ' + relPath;
      if (docViewGh) docViewGh.href = htmlUrl || '#';
      if (docEditGh) docEditGh.href = editUrl || htmlUrl || '#';
      docPreviewModal.classList.add('open');

      const cached = docContentCache.get(key);
      if (cached && (Date.now() - cached.ts) < 60000) {
        docPreviewBody.innerHTML = renderMarkdownSafe(cached.content);
        return;
      }

      docPreviewBody.innerHTML = '<div class="tick-empty">Loading ' + esc(relPath) + '...</div>';
      try {
        const apiUrl = scopeKind === 'project'
          ? ('/api/projects/' + encodeURIComponent(target) + '/docs/content?path=' + encodeURIComponent(relPath))
          : (scopeKind === 'shared'
              ? ('/api/shared-docs/content?path=' + encodeURIComponent(relPath))
              : ('/api/workers/' + encodeURIComponent(target) + '/docs/content?path=' + encodeURIComponent(relPath)));
        const res = await fetch(apiUrl, {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'Failed to load preview' }));
        if (docActiveKey !== key) return;
        if (!res.ok || !data.ok) {
          docPreviewBody.innerHTML = '<div class="tick-empty" style="color:#ff7b72">' + esc(data.error || 'Could not load document') + '</div>';
          return;
        }
        docContentCache.set(key, { ts: Date.now(), content: data.content || '' });
        docPreviewBody.innerHTML = renderMarkdownSafe(data.content || '');
      } catch (err) {
        if (docActiveKey !== key) return;
        docPreviewBody.innerHTML = '<div class="tick-empty" style="color:#ff7b72">Preview failed: ' + esc(err && err.message ? err.message : err) + '</div>';
      }
    }

    function openGitHubDocPopup(e, href) {
      if (!href || href === '#' || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const w = Math.min(1120, Math.max(760, Math.round(window.screen.availWidth * 0.78)));
      const h = Math.min(840, Math.max(600, Math.round(window.screen.availHeight * 0.82)));
      const left = Math.max(0, Math.round((window.screen.availWidth - w) / 2));
      const top = Math.max(0, Math.round((window.screen.availHeight - h) / 2));
      const win = window.open(href, 'cc_gh_doc', 'popup=yes,width=' + w + ',height=' + h + ',left=' + left + ',top=' + top);
      if (win) {
        try { win.opener = null; win.focus(); } catch {}
        e.preventDefault();
      }
    }

    if (docPinBtn) {
      docPinBtn.addEventListener('click', () => setDocPin(!docPreviewPinned));
    }
    if (docViewGh) {
      docViewGh.addEventListener('click', (e) => openGitHubDocPopup(e, docViewGh.href));
    }
    if (docEditGh) {
      docEditGh.addEventListener('click', (e) => openGitHubDocPopup(e, docEditGh.href));
    }
    if (docPreviewModal) {
      docPreviewModal.addEventListener('click', (e) => {
        if (e.target === docPreviewModal) closeDocPreview();
      });
    }
    if (docPinBtn) {
      docPinBtn.style.display = 'none';
    }
    document.addEventListener('click', (e) => {
      const link = e.target && e.target.closest ? e.target.closest('a.doc-md-link') : null;
      if (!link) return;
      if (link.dataset.docPreview === '1' && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
        e.preventDefault();
        hideTip();
        if (link.dataset.docProject) {
          openDocPreview(link.dataset.docProject, link.dataset.docPath, link.href, link.dataset.docEdit, 'project');
        } else if (link.dataset.docShared) {
          openDocPreview('shared', link.dataset.docShared, link.href, link.dataset.docEdit, 'shared');
        } else {
          openDocPreview(link.dataset.docSlug, link.dataset.docPath, link.href, link.dataset.docEdit, 'crew');
        }
        return;
      }
      openGitHubDocPopup(e, link.href);
    });
    const dashNewProjModal = document.getElementById('new-project-modal');
    const dashNewProjBtn = document.getElementById('open-new-project-btn');
    const dnpForm = document.getElementById('dash-new-project-form');
    const dnpResult = document.getElementById('dnp-result');
    const dnpSlugInput = document.getElementById('dnp-slug');
    const dnpTitleInput = document.getElementById('dnp-title');
    const dnpNotesInput = document.getElementById('dnp-notes');
    const dnpConvertChatInput = document.getElementById('dnp-convert-chat');
    const dnpSlugStatus = document.getElementById('dnp-slug-status');
    const dnpSubmitBtn = document.getElementById('dnp-submit-btn');
    let dnpLastLaunch = null;
    let dnpSlugTimer = null;

    async function verifyDashProjectSlug() {
      const slug = (dnpSlugInput?.value || '').trim().toLowerCase();
      if (!slug) {
        if (dnpSlugStatus) dnpSlugStatus.textContent = '';
        if (dnpSubmitBtn) dnpSubmitBtn.disabled = false;
        return;
      }
      if (dnpSlugStatus) {
        dnpSlugStatus.style.color = 'var(--muted)';
        dnpSlugStatus.textContent = 'Checking slug availability...';
      }
      try {
        const res = await fetch('/api/projects/check?slug=' + encodeURIComponent(slug), {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json();
        if ((dnpSlugInput?.value || '').trim().toLowerCase() !== slug) return;
        if (data.available) {
          dnpSlugStatus.style.color = '#86efac';
          dnpSlugStatus.textContent = '✓ "' + slug + '" is available';
          dnpSubmitBtn.disabled = false;
        } else {
          dnpSlugStatus.style.color = '#fca5a5';
          dnpSlugStatus.textContent = '✗ ' + (data.reason || 'Slug unavailable');
          dnpSubmitBtn.disabled = true;
        }
      } catch {
        if (dnpSlugStatus) dnpSlugStatus.textContent = '';
        if (dnpSubmitBtn) dnpSubmitBtn.disabled = false;
      }
    }

    const drpForm = document.getElementById('dash-revise-project-form');
    const drpSelect = document.getElementById('drp-project-select');
    const drpCustomWrap = document.getElementById('drp-custom-wrap');
    const drpCustomSlug = document.getElementById('drp-custom-slug');
    const drpNotesInput = document.getElementById('drp-notes');
    const drpConvertChatInput = document.getElementById('drp-convert-chat');
    const dnpResultConvertChatInput = document.getElementById('dnp-result-convert-chat');
    const drpSubmitBtn = document.getElementById('drp-submit-btn');
    const dnpSessionsPanel = document.getElementById('dnp-sessions-panel');
    const dnpSessionsList = document.getElementById('dnp-sessions-list');
    const dnpSessionsCount = document.getElementById('dnp-sessions-count');
    const dnpTabsEl = document.getElementById('dnp-tabs');
    let dnpActiveTab = 'new';

    function getActiveDnpVariant() {
      if (!dnpLastLaunch) return null;
      const convertOn = Boolean(dnpResultConvertChatInput?.checked);
      if (dnpLastLaunch.variants) {
        return convertOn ? (dnpLastLaunch.variants.convertExistingChat || dnpLastLaunch) : (dnpLastLaunch.variants.standard || dnpLastLaunch);
      }
      return dnpLastLaunch;
    }

    function applyDnpLaunchVariantUi() {
      if (!dnpLastLaunch) return;
      const convertOn = Boolean(dnpResultConvertChatInput?.checked);
      const variant = getActiveDnpVariant();
      document.getElementById('dnp-prompt-box').textContent = variant?.geminiPrompt || '';
      document.getElementById('dnp-claude-link').href = variant?.claudeUrl || 'https://claude.ai/new';
      document.getElementById('dnp-chatgpt-link').href = variant?.chatgptUrl || 'https://chatgpt.com/';
      const geminiBtn = document.getElementById('dnp-gemini-btn');
      if (geminiBtn) {
        geminiBtn.textContent = convertOn
          ? '📋 Copy Prompt (Paste into Existing Chat)'
          : '🎙️ Copy & Open Gemini';
      }
      const promptDetails = document.getElementById('dnp-prompt-box')?.closest('details');
      if (promptDetails && convertOn) {
        promptDetails.open = true;
      }
    }

    function showDnpLaunchResult(data, msgText) {
      dnpLastLaunch = data;
      dnpForm.style.display = 'none';
      if (drpForm) drpForm.style.display = 'none';
      if (dnpSessionsPanel) dnpSessionsPanel.style.display = 'none';
      dnpResult.style.display = 'flex';
      document.getElementById('dnp-result-msg').textContent = msgText;
      const dUrlWrap = document.getElementById('dnp-post-url-wrap');
      const dUrlInput = document.getElementById('dnp-post-url');
      if (data.postUrl && dUrlWrap && dUrlInput) {
        dUrlInput.value = data.postUrl;
        dUrlWrap.style.display = 'flex';
      } else if (dUrlWrap) {
        dUrlWrap.style.display = 'none';
      }
      if (dnpResultConvertChatInput) {
        dnpResultConvertChatInput.checked = Boolean(data.convertExistingChat);
      }
      applyDnpLaunchVariantUi();
      loadStandupSessionsList();
      loadFleet(true);
    }

    if (dnpResultConvertChatInput) {
      dnpResultConvertChatInput.addEventListener('change', () => {
        if (dnpConvertChatInput) dnpConvertChatInput.checked = dnpResultConvertChatInput.checked;
        if (drpConvertChatInput) drpConvertChatInput.checked = dnpResultConvertChatInput.checked;
        applyDnpLaunchVariantUi();
      });
    }

    async function loadExistingProjectsDropdown(preselectSlug = '') {
      if (!drpSelect) return;
      drpSelect.innerHTML = '<option value="">Loading projects...</option>';
      try {
        const res = await fetch('/api/projects', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json();
        const projects = Array.isArray(data?.projects) ? data.projects : [];
        drpSelect.innerHTML = '';
        if (projects.length === 0) {
          const opt = document.createElement('option');
          opt.value = '__custom__';
          opt.textContent = 'No existing projects found — enter slug manually';
          drpSelect.appendChild(opt);
          if (drpCustomWrap) drpCustomWrap.style.display = 'flex';
          return;
        }
        for (const p of projects) {
          const opt = document.createElement('option');
          opt.value = p.slug;
          const extra = p.crews?.length ? ' (' + p.crews.length + ' crew' + (p.crews.length === 1 ? '' : 's') + ')' : '';
          opt.textContent = p.slug + extra;
          drpSelect.appendChild(opt);
        }
        const manual = document.createElement('option');
        manual.value = '__custom__';
        manual.textContent = 'Other slug (type manually)…';
        drpSelect.appendChild(manual);
        if (preselectSlug && projects.some((p) => p.slug === preselectSlug)) {
          drpSelect.value = preselectSlug;
        }
        if (drpCustomWrap) drpCustomWrap.style.display = 'none';
      } catch {
        drpSelect.innerHTML = '<option value="__custom__">Enter project slug manually</option>';
        if (drpCustomWrap) drpCustomWrap.style.display = 'flex';
      }
    }

    async function loadStandupSessionsList() {
      if (!dnpSessionsList) return;
      try {
        const res = await fetch('/api/standup/sessions?status=all&limit=30', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json();
        const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
        const activeCount = sessions.filter((s) => s.status === 'active').length;
        if (dnpSessionsCount) dnpSessionsCount.textContent = activeCount ? '(' + activeCount + ')' : '';
        if (sessions.length === 0) {
          dnpSessionsList.innerHTML = '<div style="padding:12px;border:1px dashed var(--border);border-radius:8px;color:var(--muted);font-size:12px;text-align:center">No active Commissioner tokens yet.</div>';
          return;
        }
        dnpSessionsList.innerHTML = sessions.map((s) => {
          const isExpired = Boolean(s.is_expired || (s.expires_at && Date.parse(s.expires_at) <= Date.now()));
          const isActive = s.status === 'active' && !isExpired;
          const postUrl = window.location.origin + '/api/standup/ingest/' + s.token;
          const statusLabel = isExpired && s.status === 'active' ? 'expired' : s.status;
          const statusStyle = isActive
            ? 'background:#052e16;border:1px solid #16a34a;color:#86efac'
            : 'background:#2a1618;border:1px solid #991b1b;color:#fca5a5';
          const postsLabel = (s.post_count || 0) + ' post' + (s.post_count === 1 ? '' : 's');
          const lastLabel = s.last_posted_at ? (' · last ' + s.last_posted_at.slice(0, 16).replace('T', ' ') + 'Z') : ' · not posted yet';
          const expLabel = s.expires_at ? (' · exp ' + s.expires_at.slice(0, 10)) : '';
          return '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 11px;border-radius:8px;background:#0d1117;border:1px solid #30363d">'
            + '<div style="min-width:0;flex:1">'
            + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
            + '<strong style="font-size:13px;color:#e6edf3">' + esc(s.project_slug) + '</strong>'
            + '<span style="font-size:10.5px;padding:1px 6px;border-radius:999px;' + statusStyle + '">' + esc(statusLabel) + '</span>'
            + '<span style="font-size:11px;color:var(--muted)">' + esc(postsLabel + lastLabel + expLabel) + '</span>'
            + '</div>'
            + (s.title ? '<div style="font-size:11.5px;color:#94a3b8;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(s.title) + '</div>' : '')
            + '<div style="font-family:ui-monospace,monospace;font-size:10.5px;color:var(--muted);margin-top:2px">' + esc(s.token.slice(0, 14) + '…') + '</div>'
            + '</div>'
            + '<div style="display:flex;gap:6px;flex-shrink:0">'
            + (isActive ? '<button type="button" data-copy-session-url="' + esc(postUrl) + '">Copy URL</button>' : '')
            + (isActive ? '<button type="button" data-revoke-session="' + esc(s.token) + '" style="border-color:#991b1b;color:#fca5a5">Revoke</button>' : '')
            + '</div>'
            + '</div>';
        }).join('');
      } catch {
        dnpSessionsList.innerHTML = '<div style="color:#fca5a5;font-size:12px">Failed to load Stand-Up links.</div>';
      }
    }

    function setDnpTab(tab) {
      dnpActiveTab = tab;
      dnpResult.style.display = 'none';
      dnpForm.style.display = tab === 'new' ? 'flex' : 'none';
      if (drpForm) drpForm.style.display = tab === 'revise' ? 'flex' : 'none';
      if (dnpSessionsPanel) dnpSessionsPanel.style.display = tab === 'sessions' ? 'flex' : 'none';
      if (dnpTabsEl) {
        dnpTabsEl.querySelectorAll('[data-dnp-tab]').forEach((b) => {
          b.classList.toggle('primary', b.getAttribute('data-dnp-tab') === tab);
        });
      }
      if (tab === 'revise') loadExistingProjectsDropdown();
      if (tab === 'sessions') loadStandupSessionsList();
    }

    if (dnpTabsEl) {
      dnpTabsEl.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-dnp-tab]');
        if (btn) setDnpTab(btn.getAttribute('data-dnp-tab'));
      });
    }
    if (drpSelect) {
      drpSelect.addEventListener('change', () => {
        if (drpCustomWrap) drpCustomWrap.style.display = drpSelect.value === '__custom__' ? 'flex' : 'none';
      });
    }
    if (dnpSessionsList) {
      dnpSessionsList.addEventListener('click', async (e) => {
        const copyBtn = e.target.closest('[data-copy-session-url]');
        if (copyBtn) {
          const u = copyBtn.getAttribute('data-copy-session-url');
          try {
            await navigator.clipboard.writeText(u);
            const orig = copyBtn.textContent;
            copyBtn.textContent = '✓ Copied';
            setTimeout(() => { copyBtn.textContent = orig; }, 1400);
          } catch {}
          return;
        }
        const revBtn = e.target.closest('[data-revoke-session]');
        if (revBtn) {
          const tok = revBtn.getAttribute('data-revoke-session');
          revBtn.disabled = true;
          try {
            const res = await fetch('/api/standup/sessions/' + encodeURIComponent(tok) + '/revoke', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
              body: '{}',
            });
            const data = await res.json().catch(() => ({ ok: false }));
            if (res.ok && data.ok) {
              showBanner('ok', 'Revoked Stand-Up link for "' + (data.session?.project_slug || 'project') + '".');
              await loadStandupSessionsList();
            } else {
              showBanner('err', data.error || 'Failed to revoke link');
            }
          } finally {
            revBtn.disabled = false;
          }
        }
      });
    }
    const dnpSessRefreshBtn = document.getElementById('dnp-sessions-refresh-btn');
    if (dnpSessRefreshBtn) dnpSessRefreshBtn.addEventListener('click', loadStandupSessionsList);

    if (dnpSlugInput) {
      dnpSlugInput.addEventListener('input', () => {
        clearTimeout(dnpSlugTimer);
        dnpSlugTimer = setTimeout(verifyDashProjectSlug, 240);
      });
    }
    const quickProjModal = document.getElementById('quick-project-modal');
    const quickProjBtn = document.getElementById('open-quick-project-btn');
    const qpForm = document.getElementById('quick-project-form');
    const qpSlugInput = document.getElementById('qp-slug');
    const qpSlugStatus = document.getElementById('qp-slug-status');
    const qpNameInput = document.getElementById('qp-name');
    const qpBriefInput = document.getElementById('qp-brief');
    const qpSubmitBtn = document.getElementById('qp-submit-btn');
    let qpSlugTimer = null;

    async function verifyQuickProjectSlug() {
      const slug = (qpSlugInput?.value || '').trim().toLowerCase();
      if (!slug) {
        if (qpSlugStatus) qpSlugStatus.textContent = '';
        return;
      }
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) {
        if (qpSlugStatus) {
          qpSlugStatus.style.color = '#fca5a5';
          qpSlugStatus.textContent = 'Use lowercase letters, numbers, and hyphens only.';
        }
        return;
      }
      if (qpSlugStatus) {
        qpSlugStatus.style.color = '#8b949e';
        qpSlugStatus.textContent = 'Checking slug availability…';
      }
      try {
        const res = await fetch('/api/projects/check?slug=' + encodeURIComponent(slug), { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json();
        if ((qpSlugInput?.value || '').trim().toLowerCase() !== slug) return;
        if (qpSlugStatus) {
          qpSlugStatus.style.color = data.available ? '#86efac' : '#fca5a5';
          qpSlugStatus.textContent = data.available ? '✓ Available' : (data.reason || 'Slug unavailable');
        }
      } catch {
        if (qpSlugStatus) qpSlugStatus.textContent = '';
      }
    }

    if (qpSlugInput) {
      qpSlugInput.addEventListener('input', () => {
        clearTimeout(qpSlugTimer);
        qpSlugTimer = setTimeout(verifyQuickProjectSlug, 240);
      });
    }
    if (quickProjBtn && quickProjModal) {
      quickProjBtn.addEventListener('click', () => {
        if (qpForm) qpForm.reset();
        if (qpSlugStatus) qpSlugStatus.textContent = '';
        if (qpSubmitBtn) qpSubmitBtn.disabled = false;
        quickProjModal.classList.add('open');
        if (qpSlugInput) qpSlugInput.focus();
      });
      quickProjModal.addEventListener('click', (e) => {
        if (e.target === quickProjModal) quickProjModal.classList.remove('open');
      });
    }
    if (qpForm) {
      qpForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const slug = (qpSlugInput?.value || '').trim().toLowerCase();
        const name = (qpNameInput?.value || '').trim();
        const brief = (qpBriefInput?.value || '').trim();
        if (!slug) {
          showBanner('err', 'Enter a project slug.');
          return;
        }
        if (qpSubmitBtn) qpSubmitBtn.disabled = true;
        try {
          const res = await fetch('/api/projects', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ slug, name: name || slug, brief, status: 'active' }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || ('Failed to create project (HTTP ' + res.status + ')'));
            return;
          }
          quickProjModal.classList.remove('open');
          showBanner('ok', 'Created Road Project "' + slug + '" — ready for Crews, Supers, or a Commissioner session.');
          await loadFleet(true);
        } catch (err) {
          showBanner('err', 'Failed to create project: ' + (err.message || err));
        } finally {
          if (qpSubmitBtn) qpSubmitBtn.disabled = false;
        }
      });
    }

    if (dashNewProjBtn && dashNewProjModal) {
      dashNewProjBtn.addEventListener('click', () => {
        dnpLastLaunch = null;
        dnpForm.reset();
        if (drpForm) drpForm.reset();
        if (dnpSlugStatus) dnpSlugStatus.textContent = '';
        if (dnpSubmitBtn) dnpSubmitBtn.disabled = false;
        const hasProjects = Array.isArray(latestData?.roadProjects) && latestData.roadProjects.length > 0;
        setDnpTab(hasProjects ? 'revise' : 'new');
        loadStandupSessionsList();
        dashNewProjModal.classList.add('open');
        if (!hasProjects && dnpSlugInput) dnpSlugInput.focus();
      });
      dashNewProjModal.addEventListener('click', (e) => {
        if (e.target === dashNewProjModal) dashNewProjModal.classList.remove('open');
      });
    }
    if (drpForm) {
      drpForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const selected = (drpSelect?.value || '').trim().toLowerCase();
        const project_slug = (selected === '__custom__' ? (drpCustomSlug?.value || '') : selected).trim().toLowerCase();
        if (!project_slug) {
          showBanner('err', 'Choose or enter a project slug.');
          return;
        }
        const notes = (drpNotesInput?.value || '').trim();
        if (!notes) {
          showBanner('err', 'Enter starting context or notes for the Commissioner.');
          if (drpNotesInput) drpNotesInput.focus();
          return;
        }
        const convert_existing_chat = Boolean(drpConvertChatInput?.checked);
        drpSubmitBtn.disabled = true;
        try {
          const res = await fetch('/api/standup/launch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ project_slug, notes, allow_existing: true, convert_existing_chat }),
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Failed' }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || 'Failed to prepare revision stand-up');
            return;
          }
          showDnpLaunchResult(data, '✓ Commissioner prompt & scoped token ready for "' + data.project_slug + '".');
        } finally {
          drpSubmitBtn.disabled = false;
        }
      });
    }
    if (dnpForm) {
      dnpForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const project_slug = (dnpSlugInput.value || '').trim().toLowerCase();
        const title = (dnpTitleInput.value || '').trim();
        const notes = (dnpNotesInput.value || '').trim();
        const convert_existing_chat = Boolean(dnpConvertChatInput?.checked);
        dnpSubmitBtn.disabled = true;
        try {
          const res = await fetch('/api/standup/launch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ project_slug, title, notes, convert_existing_chat }),
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Failed' }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || 'Failed to prepare stand-up');
            return;
          }
          showDnpLaunchResult(data, '✓ Project "' + data.project_slug + '" created — Commissioner prompt & scoped token ready.');
        } finally {
          dnpSubmitBtn.disabled = false;
        }
      });
      document.getElementById('dnp-copy-url-btn').addEventListener('click', async () => {
        if (!dnpLastLaunch?.postUrl) return;
        const btn = document.getElementById('dnp-copy-url-btn');
        try {
          await navigator.clipboard.writeText(dnpLastLaunch.postUrl);
          const orig = btn.textContent;
          btn.textContent = '✓ Copied';
          setTimeout(() => { btn.textContent = orig; }, 1600);
        } catch {}
      });
      document.getElementById('dnp-gemini-btn').addEventListener('click', async () => {
        if (!dnpLastLaunch) return;
        const btn = document.getElementById('dnp-gemini-btn');
        const convertOn = Boolean(dnpResultConvertChatInput?.checked);
        const variant = getActiveDnpVariant();
        try {
          await navigator.clipboard.writeText(variant?.geminiPrompt || '');
          const orig = btn.textContent;
          btn.textContent = convertOn ? '✓ Copied — Paste into Existing Chat' : '✓ Copied — Opening Gemini…';
          setTimeout(() => { btn.textContent = orig; }, 2200);
        } catch {}
        if (!convertOn) {
          window.open('https://gemini.google.com/app', '_blank', 'noopener,noreferrer');
        }
      });
      document.getElementById('dnp-copy-btn').addEventListener('click', async () => {
        if (!dnpLastLaunch) return;
        const btn = document.getElementById('dnp-copy-btn');
        const variant = getActiveDnpVariant();
        try {
          await navigator.clipboard.writeText(variant?.geminiPrompt || '');
          const orig = btn.textContent;
          btn.textContent = '✓ Copied';
          setTimeout(() => { btn.textContent = orig; }, 1600);
        } catch {}
      });
    }

    const newSuperModal = document.getElementById('new-super-modal');
    const nsTitle = document.getElementById('ns-title');
    const nsCurrentWrap = document.getElementById('ns-current-wrap');
    const nsCurrentLabel = document.getElementById('ns-current-label');
    const nsCurrentActivity = document.getElementById('ns-current-activity');
    const nsCurrentId = document.getElementById('ns-current-id');
    const nsCurrentCopyPrompt = document.getElementById('ns-current-copy-prompt');
    const nsCurrentCopyId = document.getElementById('ns-current-copy-id');
    const nsCurrentEndBtn = document.getElementById('ns-current-end-btn');
    const nsForm = document.getElementById('new-super-form');
    const nsProjectSelect = document.getElementById('ns-project-select');
    const nsCrewSelect = document.getElementById('ns-crew-select');
    const nsProjectHint = document.getElementById('ns-project-hint');
    const nsMachineSelect = document.getElementById('ns-machine-select');
    const nsLabelInput = document.getElementById('ns-label');
    const nsRegisterBtn = document.getElementById('ns-register-btn');
    const nsResultWrap = document.getElementById('ns-result-wrap');
    const nsRegisteredMsg = document.getElementById('ns-registered-msg');
    const nsStepsLabel = document.getElementById('ns-steps-label');
    const nsPromptBox = document.getElementById('ns-prompt-box');
    const nsCopyBtn = document.getElementById('ns-copy-btn');
    const worksHelpModal = document.getElementById('works-help-modal');
    const openWorksHelpBtn = document.getElementById('open-works-help-btn');
    let nsCachedProjects = [];
    let nsActiveSuperObj = null;

    function buildNewSuperPromptText(proj, crewSlug, machine, superId = '') {
      const rosterName = String(DISPATCH_META.rosterName || DISPATCH_META.orgName || '').trim();
      const runtimeRepoUrl = String(DISPATCH_META.superRuntimeRepoUrl || 'https://github.com/2ndcortex-labs/cc-dispatch-super').trim().replace(new RegExp('/+$'), '');
      const cloneUrl = runtimeRepoUrl.endsWith('.git') ? runtimeRepoUrl : (runtimeRepoUrl + '.git');
      const targetLabel = crewSlug || proj;
      const targetText = crewSlug
        ? ('Crew "' + crewSlug + '" in Project "' + proj + '"' + (rosterName ? ' (Works: ' + rosterName + ')' : ''))
        : ('Road Project "' + proj + '"' + (rosterName ? ' (Works: ' + rosterName + ')' : ''));
      const idNote = superId ? (' Use source_id "' + superId + '" for any Super-to-Super Dispatch orders.') : '';
      if (machine === 'other') {
        if (nsStepsLabel) {
          nsStepsLabel.innerHTML = 'Create a new empty workspace named <strong>cc-dispatch-super</strong> → new chat renamed to <strong>' + esc(targetLabel) + '</strong> → paste:';
        }
        return (
          'Set up this workspace as a Superintendent: clone ' + cloneUrl + ' into this project folder (walk me through GitHub sign-in first if needed). '
          + 'Once ready, read AGENTS.md, run ./scripts/super-preflight.sh to walk me through any missing machine setup, and then guide me step by step to lead ' + targetText + '.' + idNote
        );
      }
      const worksFolder = rosterName ? ('cc-dispatch-' + rosterName) : 'cc-dispatch-<works>';
      if (nsStepsLabel) {
        nsStepsLabel.innerHTML = 'Open your <strong>' + esc(worksFolder) + '</strong> workspace → new chat renamed to <strong>' + esc(targetLabel) + '</strong> → paste:';
      }
      return (
        'Start a Superintendent session in this workspace. Run git pull --ff-only, read templates/super-runtime/AGENTS.md (or AGENTS.md), and guide me step by step to lead ' + targetText + '.' + idNote
      );
    }

    function refreshNsCurrentSuperBox() {
      const projectSlug = (nsProjectSelect?.value || '').trim().toLowerCase();
      const crewSlug = (nsCrewSelect?.value || '').trim().toLowerCase();
      if (nsTitle) nsTitle.textContent = crewSlug ? ('👷 Crew Super — ' + crewSlug) : '👷 Crew Super';
      const proj = nsCachedProjects.find((p) => p.slug === projectSlug)
        || (Array.isArray(latestData?.roadProjects) ? latestData.roadProjects : []).find((p) => p.slug === projectSlug)
        || null;
      const activeSup = crewSlug
        ? ((Array.isArray(proj?.supers) ? proj.supers : []).find((s) => s.status !== 'ended' && s.crew_slug === crewSlug) || null)
        : null;
      nsActiveSuperObj = activeSup;
      if (nsCurrentWrap) {
        if (activeSup) {
          const w = (Array.isArray(latestData?.workers) ? latestData.workers : []).find((x) => x.slug === crewSlug) || null;
          const lastTs = w?.orchestrator?.lastSentAt || '';
          if (nsCurrentLabel) nsCurrentLabel.textContent = activeSup.label || activeSup.id;
          if (nsCurrentId) nsCurrentId.textContent = activeSup.id + ' · ' + (activeSup.machine === 'other' ? 'other machine' : 'same machine') + ' · started ' + fmtElapsed(activeSup.created_at) + ' ago';
          if (nsCurrentActivity) nsCurrentActivity.textContent = lastTs ? ('Last Super send: ' + fmtElapsed(lastTs) + ' ago') : 'Last Super send: none yet';
          nsCurrentWrap.style.display = 'flex';
        } else {
          nsCurrentWrap.style.display = 'none';
        }
      }
      if (nsRegisterBtn) {
        nsRegisterBtn.disabled = !projectSlug || !crewSlug;
        nsRegisterBtn.textContent = activeSup
          ? '🔄 Replace Shift & Generate New Prompt'
          : '👷 Launch Super Shift & Generate Prompt';
      }
    }

    function populateNsCrewOptions(preselectCrew = '') {
      if (!nsCrewSelect) return;
      const slug = (nsProjectSelect?.value || '').trim().toLowerCase();
      const proj = nsCachedProjects.find((p) => p.slug === slug) || null;
      const crews = Array.isArray(proj?.crews) ? proj.crews : [];
      const liveWorkers = (Array.isArray(latestData?.workers) ? latestData.workers : []).filter((w) => w.projectSlug === slug);
      const crewSlugs = Array.from(new Set([
        ...crews.map((c) => c.slug),
        ...liveWorkers.map((w) => w.slug),
      ])).filter(Boolean);
      nsCrewSelect.innerHTML = '';
      if (crewSlugs.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No Crews in this Project yet — provision a Crew first';
        nsCrewSelect.appendChild(opt);
        if (nsProjectHint) {
          nsProjectHint.style.color = '#fcd34d';
          nsProjectHint.textContent = 'Provision a Crew via 🛠️ + Crew before launching a 1:1 Super.';
        }
      } else {
        if (nsProjectHint) nsProjectHint.textContent = '';
        for (const cSlug of crewSlugs) {
          const opt = document.createElement('option');
          opt.value = cSlug;
          const hasSup = (Array.isArray(proj?.supers) ? proj.supers : []).some((s) => s.status !== 'ended' && s.crew_slug === cSlug);
          opt.textContent = cSlug + (hasSup ? ' (active Super)' : ' (unsupervised)');
          nsCrewSelect.appendChild(opt);
        }
        if (preselectCrew && crewSlugs.includes(preselectCrew)) {
          nsCrewSelect.value = preselectCrew;
        }
      }
      refreshNsCurrentSuperBox();
    }

    async function loadNewSuperProjects(preselectProject = '', preselectCrew = '') {
      if (!nsProjectSelect) return;
      nsProjectSelect.innerHTML = '<option value="">Loading Road Projects...</option>';
      try {
        const res = await fetch('/api/projects', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json();
        const projects = Array.isArray(data?.projects) ? data.projects : [];
        nsCachedProjects = projects;
        nsProjectSelect.innerHTML = '';
        if (projects.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = 'No Road Projects yet — create a Project first';
          nsProjectSelect.appendChild(opt);
        } else {
          for (const p of projects) {
            const opt = document.createElement('option');
            opt.value = p.slug;
            opt.textContent = p.slug + ' (' + (p.crews?.length || 0) + ' crew' + ((p.crews?.length || 0) === 1 ? '' : 's') + ')';
            nsProjectSelect.appendChild(opt);
          }
          if (preselectProject && projects.some((p) => p.slug === preselectProject)) {
            nsProjectSelect.value = preselectProject;
          }
        }
      } catch {
        nsProjectSelect.innerHTML = '<option value="">Failed to load Road Projects</option>';
      }
      populateNsCrewOptions(preselectCrew);
    }

    function openNewSuperModalForCrew(preselectProject = '', preselectCrew = '') {
      if (!newSuperModal) return;
      if (nsForm) nsForm.reset();
      if (nsResultWrap) nsResultWrap.style.display = 'none';
      if (nsProjectHint) nsProjectHint.textContent = '';
      if (nsCurrentWrap) nsCurrentWrap.style.display = 'none';
      newSuperModal.classList.add('open');
      loadNewSuperProjects(preselectProject, preselectCrew);
    }

    if (newSuperModal) {
      newSuperModal.addEventListener('click', (e) => {
        if (e.target === newSuperModal) newSuperModal.classList.remove('open');
      });
    }
    if (nsProjectSelect) nsProjectSelect.addEventListener('change', () => populateNsCrewOptions(''));
    if (nsCrewSelect) nsCrewSelect.addEventListener('change', refreshNsCurrentSuperBox);
    if (nsCurrentCopyPrompt) {
      nsCurrentCopyPrompt.addEventListener('click', async () => {
        if (!nsActiveSuperObj) return;
        const proj = (nsProjectSelect?.value || '').trim().toLowerCase();
        const crew = (nsCrewSelect?.value || '').trim().toLowerCase();
        const promptText = buildNewSuperPromptText(proj, crew, nsActiveSuperObj.machine || 'same', nsActiveSuperObj.id || '');
        if (nsPromptBox) nsPromptBox.textContent = promptText;
        if (nsRegisteredMsg) nsRegisteredMsg.textContent = 'Showing active Super ' + nsActiveSuperObj.id + ' on Crew "' + crew + '".';
        if (nsResultWrap) nsResultWrap.style.display = 'flex';
        try {
          await navigator.clipboard.writeText(promptText);
          const orig = nsCurrentCopyPrompt.textContent;
          nsCurrentCopyPrompt.textContent = '✓ Copied';
          setTimeout(() => { nsCurrentCopyPrompt.textContent = orig; }, 1400);
        } catch {}
      });
    }
    if (nsCurrentCopyId) {
      nsCurrentCopyId.addEventListener('click', async () => {
        if (!nsActiveSuperObj) return;
        try {
          await navigator.clipboard.writeText(nsActiveSuperObj.id || '');
          const orig = nsCurrentCopyId.textContent;
          nsCurrentCopyId.textContent = '✓ Copied';
          setTimeout(() => { nsCurrentCopyId.textContent = orig; }, 1400);
        } catch {}
      });
    }
    if (nsCurrentEndBtn) {
      nsCurrentEndBtn.addEventListener('click', async () => {
        if (!nsActiveSuperObj) return;
        const proj = (nsProjectSelect?.value || '').trim().toLowerCase();
        const crew = (nsCrewSelect?.value || '').trim().toLowerCase();
        nsCurrentEndBtn.disabled = true;
        try {
          const res = await fetch('/api/projects/' + encodeURIComponent(proj) + '/supers/' + encodeURIComponent(nsActiveSuperObj.id), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ status: 'ended' }),
          });
          if (res.ok) {
            showBanner('info', 'Ended Super shift on Crew "' + crew + '" (now parked unsupervised).');
            await loadFleet(true);
            await loadNewSuperProjects(proj, crew);
          } else {
            showBanner('err', 'Failed to end Super shift');
          }
        } finally {
          nsCurrentEndBtn.disabled = false;
        }
      });
    }
    if (nsForm) {
      nsForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const projectSlug = (nsProjectSelect?.value || '').trim().toLowerCase();
        const crewSlug = (nsCrewSelect?.value || '').trim().toLowerCase();
        if (!projectSlug || !crewSlug) {
          showBanner('err', 'Select both a Road Project and a Crew.');
          return;
        }
        const machine = (nsMachineSelect?.value || 'same').trim();
        const label = (nsLabelInput?.value || '').trim();
        if (nsRegisterBtn) nsRegisterBtn.disabled = true;
        try {
          const res = await fetch('/api/projects/' + encodeURIComponent(projectSlug) + '/supers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ crewSlug, label, machine }),
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Failed to launch Super shift' }));
          if (!res.ok || !data.ok) {
            showBanner('err', data.error || 'Failed to launch Super shift');
            return;
          }
          const promptText = buildNewSuperPromptText(projectSlug, crewSlug, machine, data.super?.id || '');
          if (nsPromptBox) nsPromptBox.textContent = promptText;
          if (nsRegisteredMsg) {
            nsRegisteredMsg.textContent = '✓ Launched ' + (data.super?.id || 'Super') + ' on Crew "' + crewSlug + '" (any prior active shift on this Crew was automatically ended).';
          }
          if (nsResultWrap) nsResultWrap.style.display = 'flex';
          try { await navigator.clipboard.writeText(promptText); } catch {}
          showBanner('info', 'Launched Super ' + (data.super?.id || '') + ' on Crew "' + crewSlug + '" (prompt copied).');
          await loadFleet(true);
          await loadNewSuperProjects(projectSlug, crewSlug);
        } finally {
          if (nsRegisterBtn) nsRegisterBtn.disabled = false;
        }
      });
    }
    if (nsCopyBtn) {
      nsCopyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(nsPromptBox?.textContent || '');
          const orig = nsCopyBtn.textContent;
          nsCopyBtn.textContent = '✓ Copied';
          setTimeout(() => { nsCopyBtn.textContent = orig; }, 1600);
        } catch {}
      });
    }
    const worksHelpTitle = document.getElementById('works-help-title');
    const worksHelpIntro = document.getElementById('works-help-intro');
    const worksHelpList = document.getElementById('works-help-list');
    const worksHelpFooterLinks = document.getElementById('works-help-footer-links');

    const GROUP_HELP_CONTENT = {
      'live-bar': {
        title: '🔄 Live Polling & Refresh Controls',
        intro: 'Controls how often the Dashboard polls your Works fleet and worker tunnels for fresh telemetry.',
        items: [
          ['🟢 Live (5s / 15s)', 'Adaptive AJAX heartbeat. Automatically polls every <strong>5 seconds</strong> while any Crew is actively working or needs Operator attention, and relaxes to <strong>15 seconds</strong> when the fleet is calm.'],
          ['⏸ Pause Refresh', 'Temporarily halts background polling (turning the pill amber) so you can inspect cards or copy text without layout shifts. Click <strong>▶ Resume Refresh</strong> anytime.'],
          ['🔄 Refresh Now', 'Triggers an immediate live fleet probe (<code>/api/fleet?refresh=1</code>), bypassing short-lived caches to fetch current tunnel, Railway spend, and orderbook state.'],
        ],
        showFooterLinks: false,
      },
      'works-info': {
        title: '🏗️ Works Telemetry & Shared Standards Bar',
        intro: 'High-level health, spend, and Works-wide shared documentation for this CC Dispatch Works instance.',
        items: [
          ['Domain', 'The Cloudflare domain configured for this Works (e.g. worker tunnels at <code>&lt;slug&gt;.&lt;domain&gt;</code> and previews at <code>&lt;slug&gt;-preview.&lt;domain&gt;</code>).'],
          ['Crews Online / Working', 'Live count of online, working, and idle Crews across all Road Projects in this Works.'],
          ['🚂 Railway Spend', 'Aggregated live Railway compute spend (current billing period + estimated monthly run rate) across all provisioned Crew containers.'],
          ['Turns & Orders', 'Rolling fleet turn activity and open Dispatch Work Order counts across the Works.'],
          ['📚 Guidebooks', 'Works-level reusable <strong>Guidebook Templates</strong> (<code>cc-dispatch-guidebooks</code>, plus any optional Works-configured read-only Org template reference via <code>SCL_ORG_GUIDEBOOKS_REPO</code>). Commissioners draw on these to author mandated <strong>Project-level guidebooks</strong> (<code>projects/&lt;project&gt;/guidebooks/</code>).'],
          ['📖 Playbook', 'The Works-wide <strong>Shared Super Playbook</strong> (<code>shared/PLAYBOOK.md</code>) defining default Superintendent governance, safety invariants, and the 6-step Decision Rubric. Click to preview (Cmd/Ctrl-click for GitHub).'],
          ['👥 Access', 'Native per-Works <strong>Cloudflare Zero Trust Access</strong> manager. Grant email One-Time PIN access (<strong>Operator</strong> = Dashboard + Terminals + Previews, or <strong>Preview Only</strong> = Crew Previews only) scoped strictly to this Works&rsquo; hostnames &mdash; never exposing other Works or personal tunnels.'],
        ],
        showFooterLinks: false,
      },
      'works-create': {
        title: '🛣️ Projects, Commissioner & Crews',
        intro: 'Top-level creation and attention controls for this Works (each Crew gets its own 1:1 Super directly on its Crew card).',
        items: [
          ['This Works & 🔔 Attention', 'Shows the active Works organization and active Road Project count. When items need you (blocked/waiting Crews, open External Waits, Super Suggested Prompts, or Suggestion Box ideas), click the amber <strong>Attention</strong> badge to open the Unified Attention Queue.'],
          ['+ Project', 'Instantly creates an empty <strong>Road Project</strong> stub so you can immediately attach Target/Reference Repos, API Keys, and Crews.'],
          ['🏛️ + Commissioner', 'Launches a voice or text <strong>Commissioner</strong> session (1 per Project) with a long-lived (1-year, revocable anytime) scoped <code>/mcp/project</code> token to audit/author <code>northstar.md</code>, <code>manifesto.md</code>, <code>geometry.md</code>, reusable Guidebooks, and per-crew docs.'],
          ['🛠️ + New Crew', 'Provisions an isolated Railway Crew container (<strong>🚧 Roadwork</strong> or <strong>🔧 Utility</strong>) under an existing Road Project, complete with Cloudflare Tunnel, persistent <code>/workspace</code> volume, and private <code>nexus-&lt;slug&gt;</code> repo.'],
          ['👷 Crew Super (on each Crew card)', 'Each Crew has at most <strong>1 active Superintendent (&ldquo;Super&rdquo;)</strong>. Click <strong>👷 Super</strong> on any Crew card to launch a shift (auto-ends any prior shift on that Crew), copy its prompt, or park it unsupervised.'],
        ],
        showFooterLinks: true,
      },
      'dispatch-tools': {
        title: '📋 Dispatch Tools, Inbox & Alerts',
        intro: 'Cross-project work routing, idea triage, and browser notification controls.',
        items: [
          ['💡 Suggestion Box', 'Quick-capture inbox (<code>/suggestion-box</code> + Bearer-authenticated <code>/api/ideas/ingest</code> webhook) to review incoming ideas and route them directly into a Crew&rsquo;s Orderbook or a new Commissioner session.'],
          ['🧠 Hippocampus', 'Shown when a standalone <strong>Hippocampus</strong> hub is connected &mdash; opens the shared hub for cross-project Work Orders, Ideas, Context, and News.'],
          ['📝 + New Order', 'Queue a new Dispatch Work Order (Priority <code>P0</code>&ndash;<code>P3</code>) directly onto any Crew&rsquo;s Orderbook.'],
          ['📋 Orderbook & Progress', 'Opens the full D1 Orderbook (queued, claimed, blocked, completed orders) alongside the 60-day Progress Feed across all Crews.'],
          ['🔕 / 🔔 Alerts', 'Toggles browser Desktop Notifications and a subtle audio chime whenever a Crew requests Operator Feedback or a Work Order goes stale.'],
        ],
        showFooterLinks: true,
      },
      'ai-gateway-routing': {
        title: '🔑 Project API Keys (AI Gateway BYOK) & 3-Tier Defaults',
        intro: 'How Project Defaults route <strong>Project API Keys</strong> traffic for <strong>Chief (Main Session Agent)</strong> and <strong>Workers (Sub-Agents)</strong> through this Works&rsquo; dedicated 1:1 Cloudflare AI Gateway with zero raw API keys in D1, GSM, or Crew containers.',
        items: [
          ['1:1 Works AI Gateway (BYOK)', 'Every Works has its own authenticated Cloudflare AI Gateway (<code>cc-dispatch-&lt;works&gt;</code>). Add your Anthropic, OpenRouter, or other upstream API keys once in <strong>Cloudflare Dashboard → AI → AI Gateway → Provider Keys (BYOK)</strong>. Raw LLM keys stay at Cloudflare&rsquo;s edge and are never stored in D1, GSM, or Crew containers.'],
          ['How Traffic Flows', 'Crews set to <strong>Project API Keys</strong> mode send requests to <code>/api/llm/&lt;crew&gt;/*</code> using only a per-Crew Bearer token. This Worker authenticates the Crew, applies the Project Default (or Crew override) 3-tier model assignment, and forwards to <code>gateway.ai.cloudflare.com/v1/&lt;acct&gt;/&lt;gateway&gt;/&lt;provider&gt;/...</code> with <code>cf-aig-authorization</code> and <code>cf-aig-metadata</code> (<code>works</code>, <code>project</code>, <code>crew</code>, <code>tier</code>), where Cloudflare injects the stored BYOK key.'],
          ['1 &amp; 2. Available Providers (Multiple Allowed)', 'Enable as many AI Gateway providers as you want for this Project (e.g. <code>anthropic</code> <em>and</em> <code>openrouter</code>). Enabling a provider saves <strong>routing metadata only</strong> (no keys) and adds it to the dropdowns in both Section 3 (Project Defaults) and every Crew&rsquo;s <strong>💳 Billing</strong> modal — it does not set a default by itself. If none are enabled yet, requests default to <code>anthropic</code> on your Works&rsquo; AI Gateway.'],
          ['3. Project Default 3-Tier Model Assignment', '<code>opus</code>, <code>sonnet</code>, and <code>haiku</code> are Claude Code&rsquo;s 3 built-in tier slots (heavy / default / fast) — not hard-coded Anthropic models. Map each slot to any enabled provider &amp; upstream model (including non-Anthropic models via OpenRouter) for both <strong>Chief (Main Session Agent)</strong> and <strong>Workers (Sub-Agents)</strong>. Inherited by all Crews in <strong>Project API Keys</strong> mode; leave Upstream Model blank to pass the requested Claude model ID through unchanged.'],
          ['Per-Crew Overrides (💳 Billing)', 'All Crews in this Project inherit these Project Defaults automatically. Open any Crew&rsquo;s <strong>💳 Billing</strong> modal to switch between <strong>Claude Sub (OAuth)</strong> and <strong>Project API Keys (AI Gateway BYOK)</strong> or override individual tiers for that Crew with zero Railway restarts.'],
          ['Logs, Costs &amp; Fallbacks', 'Click <strong>Manage BYOK Keys &amp; Logs ↗</strong> to view per-request token usage, latency, errors, and costs tagged by <code>works</code>, <code>project</code>, <code>crew</code>, and <code>tier</code>, or configure automatic provider fallbacks and rate limits directly in Cloudflare AI Gateway.'],
        ],
        showFooterLinks: false,
      },
      'commissioner-launch': {
        title: '🏛️ Launch Works Project Commissioner',
        intro: 'A Works Project Commissioner (1 per Project, voice or typed in Gemini, Codex, Claude, or ChatGPT) scopes strategy, writes Project docs & mandated Project guidebooks, tracks progress, and queues Work Orders.',
        items: [
          ['📋 Existing Project (Best Route)', 'Create your Project stub via <strong>+ Project</strong> first, then pick it here to generate a Commissioner prompt with an embedded 1-year scoped token. For a fresh stub with no docs yet, the prompt starts initial scoping; for a Project that already has docs, it pulls live docs, progress, and blockers via <code>get_project_standup_context</code>.'],
          ['➕ New Project', 'Creates a fresh Project slug on the fly and generates its Commissioner prompt &amp; token in one step (creating the Project stub first is still recommended when you want to wire repos or API Keys up front).'],
          ['🔄 Convert Existing Chat to a Commissioner', 'Check this when you already have an active brainstorming or planning chat thread. Instead of starting from scratch, the kickoff prompt instructs the Commissioner to synthesize everything already discussed in that thread, skip re-asking settled questions, and ask only for remaining gaps before saving docs to this Project. You can toggle it before generating or live on the result screen.'],
          ['🔗 Active Tokens (Revocable)', 'Every generated prompt embeds a 1-year <code>STANDUP_TOKEN</code> pinned strictly to one Project in D1. Existing docs are automatically versioned (<code>.r1.md</code>, <code>.r2.md</code>) on updates, and any token can be revoked anytime under <strong>Active Tokens</strong>.'],
          ['🔌 One-Time & Per-Works Connectors', 'One-time setup in Gemini/Codex: add Connector <code>https://commissioners.cc-dispatch.app/mcp</code> (no auth) and install the <code>works-project-commissioner</code> Skill. Once per Works: add Connector <code>https://&lt;works-host&gt;/mcp/project</code> (no auth; the Commissioner reads <code>STANDUP_TOKEN</code> straight from your pasted prompt).'],
        ],
        showFooterLinks: true,
      },
      'project-header': {
        title: '🛣️ Road Project Controls & Project Docs',
        intro: 'Project-level leadership, documentation, API broker keys, live chat monitoring, and Commissioner reviews.',
        items: [
          ['📄 Project Docs', 'Project-tier <code>super-docs</code> (<code>northstar</code>, <code>manifesto</code>, <code>geometry</code>, and cross-plane <code>DECISIONS</code>). Click any chip to preview in-app (Cmd/Ctrl-click for GitHub). Super-only operational docs (<code>BRIEF</code>, <code>PLAYBOOK_local</code>, <code>HANDOFF</code>) live inside <strong>👷 Supers</strong>; each Crew card shows only its own <strong>📜 crew charter</strong>.'],
          ['👷 Supervised Rollup', 'Read-only rollup showing how many Crews in this Project have an active <strong>1:1 Super</strong>. Click to view every Crew&rsquo;s active Super, last Super activity timestamp, shift history, and Super-only operational docs (<code>BRIEF</code>, <code>PLAYBOOK_local</code>, <code>HANDOFF</code>). Launch or replace a Super directly from any Crew card.'],
          ['🛠️ Crews / + Crew', 'Shows how many Crews belong to this Road Project; click <strong>+ Crew</strong> to provision a new Roadwork or Utility Crew directly under it.'],
          ['🔑 API Keys', 'Manage this Project&rsquo;s default <strong>Cloudflare AI Gateway (BYOK)</strong> provider routes and <strong>3-Tier Model Assignment</strong> (<code>opus</code> / <code>sonnet</code> / <code>haiku</code>) for <strong>Chief (Main Session Agent)</strong> and <strong>Workers (Sub-Agents)</strong>, plus a direct link to BYOK keys &amp; logs in Cloudflare. All Crews in <strong>Project API Keys</strong> mode inherit these defaults (and can override them per Crew in <strong>💳 Billing</strong>).'],
          ['💬 Chats', 'Opens a live multi-crew monitor modal showing every Crew&rsquo;s chat under this Road Project side-by-side without leaving the Dashboard.'],
          ['⚙️ Edit', 'Update the Road Project&rsquo;s display name, short brief, lifecycle status, or archive the project.'],
          ['🏛️ Commissioner', 'Starts a Commissioner Review for this Project (mints a long-lived 1-year scoped token, revocable anytime, so the Commissioner reads live progress, open waits, ideas, existing org Guidebook templates, and current docs, and can post revisions or queue Work Orders).'],
        ],
        showFooterLinks: false,
      },
      'project-repos': {
        title: '📦 Project Repositories & 2-Org GitHub Model',
        intro: 'Controls which GitHub repositories this Road Project&rsquo;s Crews can write to or read from, backed by an AES-256-GCM encrypted token vault.',
        items: [
          ['GH Org Badge (2-Org Model)', 'Shows this Project&rsquo;s GitHub Target Org (click to configure). Your Works <strong>Ops Org</strong> holds operational repos (<code>super-docs</code>, <code>nexus-*</code>), while each Project can optionally target a separate <strong>Target Org</strong> for versioned work product.'],
          ['🛠️ Target (R/W) Repos', 'A.k.a. Claude&rsquo;s <strong>Trusted repo</strong> &mdash; the read/write repository(ies) where versioned work product is committed and pushed (required before build work starts). Assigned seats auto-clone into <code>/workspace/&lt;repo&gt;</code> and sync into user-level <code>~/.claude/settings.json</code> (<code>CLAUDE_CONFIG_DIR/settings.json</code>) <code>autoMode.environment</code>.'],
          ['📖 Reference (RO) Repos', 'Read-only repositories consulted for context only. Auto-cloned with a local read-only <code>pushurl</code> guard and strictly excluded from Claude&rsquo;s <code>Source control:</code> list.'],
          ['🔐 Encrypted FGT Vault', 'Fine-Grained GitHub Tokens are encrypted at rest (AES-256-GCM) in Dispatch, pushed only to seated Crews via URL-scoped git credential helpers, and automatically revoked if a Crew seat is removed.'],
        ],
        showFooterLinks: false,
      },
      'plan-bar': {
        title: '📊 Subscription Quota, Rationing & Send-Slot Spacing',
        intro: 'Live Claude Subscription quota tracking and Terms-of-Service safety controls across Subscription-billed Crews.',
        items: [
          ['5h / 7d / 7d Fable Bars', 'Real-time plan utilization reported by Claude Code&rsquo;s official <code>statusLine</code> collector, grouped by Subscription account. (<code>7d Fable</code> appears only when reported by the account.)'],
          ['Pacing Modes', '<strong>✓ On Pace</strong> (normal), <strong>🚀 Reset Sprint</strong> (surplus near window reset), <strong>🛡️ Conserve</strong> (approaching cap &mdash; lower-priority crews yield), and <strong>⛔ Hard Cap</strong> (pause non-critical Sub work).'],
          ['Priority Rationing (P0–P3)', 'Each Crew&rsquo;s priority pill governs who keeps running first when Subscription quota tightens.'],
          ['🎟️ Monotonic Sub Send-Slots', 'All Subscription-billed Crews across the Works coordinate through a monotonic ticket server (20&ndash;120s spacing) so multiple Sub Crews never send prompts simultaneously. Use <strong>Metered API / Broker</strong> for unattended or parallel workloads.'],
        ],
        showFooterLinks: false,
      },
    };

    function openGroupHelpModal(topicKey, projectSlug = '') {
      if (!worksHelpModal) return;
      const spec = GROUP_HELP_CONTENT[topicKey] || GROUP_HELP_CONTENT['works-create'];
      if (worksHelpTitle) {
        worksHelpTitle.textContent = projectSlug ? (spec.title + ' — ' + projectSlug) : spec.title;
      }
      if (worksHelpIntro) {
        if (spec.intro) {
          worksHelpIntro.textContent = spec.intro;
          worksHelpIntro.style.display = 'block';
        } else {
          worksHelpIntro.style.display = 'none';
        }
      }
      if (worksHelpList) {
        worksHelpList.innerHTML = spec.items.map(([k, desc]) =>
          '<li><span class="help-key">' + esc(k) + '</span><span>' + desc + '</span></li>'
        ).join('');
      }
      if (worksHelpFooterLinks) {
        worksHelpFooterLinks.style.display = spec.showFooterLinks ? 'flex' : 'none';
      }
      worksHelpModal.classList.add('open');
    }

    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-open-group-help]');
      if (!btn) return;
      e.preventDefault();
      openGroupHelpModal(btn.dataset.openGroupHelp || 'works-create', btn.dataset.helpProject || '');
    });
    if (worksHelpModal) {
      worksHelpModal.addEventListener('click', (e) => {
        if (e.target === worksHelpModal) worksHelpModal.classList.remove('open');
      });
    }

    // Native Per-Works Cloudflare Access Modal
    const worksAccessModal = document.getElementById('works-access-modal');
    const worksAccessPillBtn = document.getElementById('works-access-pill-btn');
    const waStatusEl = document.getElementById('wa-status');
    const waAddForm = document.getElementById('wa-add-form');
    const waEmailInput = document.getElementById('wa-email-input');
    const waRoleSelect = document.getElementById('wa-role-select');
    const waAddBtn = document.getElementById('wa-add-btn');
    const waMembersListEl = document.getElementById('wa-members-list');
    const waHostsBoxEl = document.getElementById('wa-hosts-box');
    const waSyncBtn = document.getElementById('wa-sync-btn');

    function renderWorksAccessData(data) {
      const members = Array.isArray(data?.members) ? data.members : [];
      const curEmail = String(data?.currentUserEmail || '').toLowerCase();
      if (worksAccessPillBtn) {
        worksAccessPillBtn.textContent = members.length > 0 ? ('👥 Access (' + members.length + ')') : '👥 Access';
      }
      if (waMembersListEl) {
        if (members.length === 0) {
          waMembersListEl.innerHTML = '<div style="font-size:12px;color:#8b949e;padding:6px 0">No Works-specific Access members yet (currently falling back to your account wildcard <code>*.' + esc(DISPATCH_META.domain || '') + '</code> Access app). Adding a member will auto-include your own email' + (curEmail ? (' (<code>' + esc(curEmail) + '</code>)') : '') + ' as an Operator so you never lock yourself out.</div>';
        } else {
          waMembersListEl.innerHTML = members.map((m) => {
            const isSelf = curEmail && m.email === curEmail;
            const roleBadge = m.role === 'preview'
              ? '<span class="badge blue" style="font-size:10.5px">Preview Only</span>'
              : '<span class="badge ok" style="font-size:10.5px">Operator</span>';
            return '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 10px;background:#0d1117;border:1px solid #21262d;border-radius:8px">'
              + '<div style="display:flex;align-items:center;gap:8px;min-width:0">'
                + '<span style="font-size:12.5px;color:#e6edf3;overflow:hidden;text-overflow:ellipsis">' + esc(m.email) + (isSelf ? ' <span style="color:#8b949e">(you)</span>' : '') + '</span>'
                + roleBadge
              + '</div>'
              + '<button type="button" class="wa-remove-btn" data-wa-remove="' + esc(m.email) + '" style="padding:2px 8px;font-size:11px">✕ Remove</button>'
            + '</div>';
          }).join('');
        }
      }
      if (waHostsBoxEl) {
        const h = data?.hostnames || {};
        const dash = h.dashboard ? ('<code>' + esc(h.dashboard) + '</code>') : '<em>none</em>';
        const terms = Array.isArray(h.terminals) && h.terminals.length ? h.terminals.map((x) => '<code>' + esc(x) + '</code>').join(', ') : '<em>none yet</em>';
        const prevs = Array.isArray(h.previews) && h.previews.length ? h.previews.map((x) => '<code>' + esc(x) + '</code>').join(', ') : '<em>none yet</em>';
        waHostsBoxEl.innerHTML =
          '<div><strong>Scoped Hostnames for This Works:</strong></div>'
          + '<div>Dashboard: ' + dash + '</div>'
          + '<div>Crew Terminals: ' + terms + '</div>'
          + '<div>Crew Previews: ' + prevs + '</div>';
      }
    }

    async function loadWorksAccess() {
      if (waStatusEl) { waStatusEl.style.color = '#8b949e'; waStatusEl.textContent = 'Loading Works Access...'; }
      try {
        const res = await fetch('/api/works/access', { headers: { 'X-Requested-With': 'fetch' } });
        const data = await res.json().catch(() => ({ ok: false, error: 'Failed to load Works Access' }));
        if (!res.ok || !data.ok) {
          if (waStatusEl) { waStatusEl.style.color = '#ff7b72'; waStatusEl.textContent = data.error || 'Failed to load Works Access'; }
          return;
        }
        if (waStatusEl) waStatusEl.textContent = '';
        renderWorksAccessData(data);
      } catch (err) {
        if (waStatusEl) { waStatusEl.style.color = '#ff7b72'; waStatusEl.textContent = String(err?.message || err); }
      }
    }

    if (worksAccessPillBtn && worksAccessModal) {
      worksAccessPillBtn.addEventListener('click', () => {
        worksAccessModal.classList.add('open');
        loadWorksAccess();
      });
      worksAccessModal.addEventListener('click', (e) => {
        if (e.target === worksAccessModal) worksAccessModal.classList.remove('open');
      });
    }
    if (waAddForm) {
      waAddForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const email = (waEmailInput?.value || '').trim();
        const role = (waRoleSelect?.value || 'operator').trim();
        if (!email) return;
        if (waAddBtn) waAddBtn.disabled = true;
        if (waStatusEl) { waStatusEl.style.color = '#8b949e'; waStatusEl.textContent = 'Granting access & syncing Cloudflare Zero Trust...'; }
        try {
          const res = await fetch('/api/works/access/members', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ email, role }),
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Failed to update access' }));
          if (!res.ok || !data.ok) {
            if (waStatusEl) { waStatusEl.style.color = '#ff7b72'; waStatusEl.textContent = data.error || 'Failed to grant access'; }
            return;
          }
          if (waEmailInput) waEmailInput.value = '';
          if (waStatusEl) {
            waStatusEl.style.color = '#86efac';
            waStatusEl.textContent = '✓ Granted ' + role + ' access to ' + email + ' and synced to Cloudflare Access.';
          }
          renderWorksAccessData(data);
        } finally {
          if (waAddBtn) waAddBtn.disabled = false;
        }
      });
    }
    if (waMembersListEl) {
      waMembersListEl.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-wa-remove]');
        if (!btn) return;
        const email = btn.dataset.waRemove || '';
        if (!email) return;
        btn.disabled = true;
        if (waStatusEl) { waStatusEl.style.color = '#8b949e'; waStatusEl.textContent = 'Revoking ' + email + ' & syncing Cloudflare Access...'; }
        try {
          const res = await fetch('/api/works/access/members/' + encodeURIComponent(email), {
            method: 'DELETE',
            headers: { 'X-Requested-With': 'fetch' },
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Failed to revoke access' }));
          if (!res.ok || !data.ok) {
            if (waStatusEl) { waStatusEl.style.color = '#ff7b72'; waStatusEl.textContent = data.error || 'Failed to revoke access'; }
            return;
          }
          if (waStatusEl) { waStatusEl.style.color = '#86efac'; waStatusEl.textContent = '✓ Revoked ' + email + ' and updated Cloudflare Access.'; }
          renderWorksAccessData(data);
        } finally {
          btn.disabled = false;
        }
      });
    }
    if (waSyncBtn) {
      waSyncBtn.addEventListener('click', async () => {
        waSyncBtn.disabled = true;
        if (waStatusEl) { waStatusEl.style.color = '#8b949e'; waStatusEl.textContent = 'Syncing all Works hostnames to Cloudflare Zero Trust...'; }
        try {
          const res = await fetch('/api/works/access/sync', {
            method: 'POST',
            headers: { 'X-Requested-With': 'fetch' },
          });
          const data = await res.json().catch(() => ({ ok: false, error: 'Sync failed' }));
          if (!res.ok || !data.ok) {
            if (waStatusEl) { waStatusEl.style.color = '#ff7b72'; waStatusEl.textContent = data.error || 'Sync failed'; }
            return;
          }
          if (waStatusEl) { waStatusEl.style.color = '#86efac'; waStatusEl.textContent = '✓ Synced to Cloudflare Access (' + (data.cfSync?.mode || 'ok') + ').'; }
          renderWorksAccessData(data);
        } finally {
          waSyncBtn.disabled = false;
        }
      });
    }

    const rpEditModal = document.getElementById('rp-edit-modal');
    const rpEditForm = document.getElementById('rp-edit-form');
    const rpeSlugInput = document.getElementById('rpe-slug');
    const rpeNameInput = document.getElementById('rpe-name');
    const rpeBriefInput = document.getElementById('rpe-brief');
    const rpeStatusSelect = document.getElementById('rpe-status');
    const rpeSaveBtn = document.getElementById('rpe-save-btn');
    const rpeArchiveBtn = document.getElementById('rpe-archive-btn');
    const rpSupersModal = document.getElementById('rp-supers-modal');
    const rpSupersTitle = document.getElementById('rp-supers-title');
    const rpSupersList = document.getElementById('rp-supers-list');
    let activeSupersProjectSlug = '';

    function openRpEditModal(slug) {
      if (!rpEditModal) return;
      const rp = (Array.isArray(latestData?.roadProjects) ? latestData.roadProjects : []).find((p) => p.slug === slug);
      if (!rp) return;
      document.getElementById('rp-edit-title').textContent = '⚙️ Edit Road Project — ' + rp.slug;
      rpeSlugInput.value = rp.slug;
      rpeNameInput.value = rp.name || rp.slug;
      rpeBriefInput.value = rp.brief || '';
      rpeStatusSelect.value = rp.status || 'briefing';
      rpEditModal.classList.add('open');
      rpeNameInput.focus();
    }

    async function saveRoadProjectPatch(slug, payload) {
      const res = await fetch('/api/projects/' + encodeURIComponent(slug), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: 'Failed to update Road Project' }));
      if (!res.ok || !data.ok) {
        showBanner('err', data.error || 'Failed to update Road Project');
        return false;
      }
      if (rpEditModal) rpEditModal.classList.remove('open');
      showBanner('info', payload.status === 'archived'
        ? ('Archived Road Project "' + slug + '".')
        : ('Updated Road Project "' + slug + '".'));
      await loadFleet(true);
      return true;
    }

    if (rpEditModal) {
      rpEditModal.addEventListener('click', (e) => { if (e.target === rpEditModal) rpEditModal.classList.remove('open'); });
    }
    if (rpEditForm) {
      rpEditForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const slug = (rpeSlugInput?.value || '').trim();
        if (!slug) return;
        if (rpeSaveBtn) rpeSaveBtn.disabled = true;
        try {
          await saveRoadProjectPatch(slug, {
            name: (rpeNameInput?.value || '').trim() || slug,
            brief: (rpeBriefInput?.value || '').trim(),
            status: (rpeStatusSelect?.value || 'active').trim(),
          });
        } finally {
          if (rpeSaveBtn) rpeSaveBtn.disabled = false;
        }
      });
    }
    if (rpeArchiveBtn) {
      rpeArchiveBtn.addEventListener('click', async () => {
        const slug = (rpeSlugInput?.value || '').trim();
        if (!slug) return;
        rpeArchiveBtn.disabled = true;
        try {
          await saveRoadProjectPatch(slug, { status: 'archived' });
        } finally {
          rpeArchiveBtn.disabled = false;
        }
      });
    }

    function renderRpSupersModalContent(slug) {
      if (!rpSupersList) return;
      const rp = (Array.isArray(latestData?.roadProjects) ? latestData.roadProjects : []).find((p) => p.slug === slug);
      const supers = Array.isArray(rp?.supers) ? rp.supers : [];
      const rpWorkers = (Array.isArray(latestData?.workers) ? latestData.workers : []).filter((w) => w.projectSlug === slug);
      const crewSlugs = Array.from(new Set([
        ...(Array.isArray(rp?.crews) ? rp.crews.map((c) => c.slug) : []),
        ...rpWorkers.map((w) => w.slug),
      ])).filter(Boolean);
      const activeByCrew = new Map();
      for (const s of supers) {
        if (s.status !== 'ended' && s.crew_slug && !activeByCrew.has(s.crew_slug)) {
          activeByCrew.set(s.crew_slug, s);
        }
      }
      if (rpSupersTitle) {
        rpSupersTitle.textContent = '👷 Crew Supers on ' + slug + ' (' + activeByCrew.size + '/' + crewSlugs.length + ' supervised)';
      }
      const crewRowsHtml = crewSlugs.length === 0
        ? '<div style="padding:12px;border:1px dashed #30363d;border-radius:8px;color:#8b949e;font-size:12px;text-align:center">No Crews provisioned under <strong>' + esc(slug) + '</strong> yet. Provision a Crew first, then launch its 1:1 Super.</div>'
        : crewSlugs.map((cSlug) => {
            const sup = activeByCrew.get(cSlug) || null;
            const w = rpWorkers.find((x) => x.slug === cSlug) || null;
            const lastTs = w?.orchestrator?.lastSentAt || '';
            const activityStr = lastTs ? ('Last Super send: ' + fmtElapsed(lastTs) + ' ago') : 'No Super sends yet';
            return '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 11px;border-radius:8px;background:#0d1117;border:1px solid #30363d">'
              + '<div style="min-width:0;flex:1">'
                + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
                  + '<strong style="font-size:13px;color:#e6edf3">🛠️ ' + esc(cSlug) + '</strong>'
                  + (sup
                      ? '<span style="font-size:10.5px;padding:1px 6px;border-radius:999px;background:#052e16;border:1px solid #16a34a;color:#86efac">active Super</span>'
                      : '<span style="font-size:10.5px;padding:1px 6px;border-radius:999px;background:#21262d;border:1px solid #30363d;color:#8b949e">unsupervised</span>')
                  + '<span style="font-size:11px;color:#8b949e">' + esc(activityStr) + '</span>'
                + '</div>'
                + (sup
                    ? '<div style="font-family:ui-monospace,monospace;font-size:11px;color:#8b949e;margin-top:2px">' + esc(sup.label || sup.id) + ' · ' + esc(sup.id) + ' · ' + esc(sup.machine === 'other' ? 'other machine' : 'same machine') + '</div>'
                    : '<div style="font-size:11px;color:#8b949e;margin-top:2px">Click Launch to assign a 1:1 Super shift for this Crew.</div>')
              + '</div>'
              + '<div style="display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap">'
                + '<button type="button" data-launch-crew-super="' + esc(cSlug) + '" style="padding:4px 8px;font-size:11.5px" class="primary">' + (sup ? '🔄 Manage / Replace' : '👷 Launch') + '</button>'
                + (sup ? '<button type="button" data-copy-super-id="' + esc(sup.id) + '" style="padding:4px 8px;font-size:11.5px">📋 Copy ID</button>' : '')
                + (sup ? '<button type="button" data-toggle-super-id="' + esc(sup.id) + '" data-next-status="ended" style="padding:4px 8px;font-size:11.5px;border-color:#991b1b;color:#fca5a5">End Shift</button>' : '')
              + '</div>'
            + '</div>';
          }).join('');
      const pastSupers = supers.filter((s) => s.status === 'ended' || !s.crew_slug);
      const historyHtml = pastSupers.length > 0
        ? '<details style="margin-top:4px;font-size:11.5px;color:#8b949e"><summary style="cursor:pointer">Past / Archived Shifts (' + pastSupers.length + ')</summary><div style="display:flex;flex-direction:column;gap:5px;margin-top:6px">'
            + pastSupers.slice(0, 12).map((s) => (
                '<div style="display:flex;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:6px;background:#0d1117;border:1px solid #21262d">'
                  + '<span><code>' + esc(s.id) + '</code>' + (s.crew_slug ? (' · 🛠️ ' + esc(s.crew_slug)) : ' · legacy') + ' · ' + esc(s.status) + '</span>'
                  + '<span>' + esc(fmtElapsed(s.created_at)) + ' ago</span>'
                + '</div>'
              )).join('')
          + '</div></details>'
        : '';
      const supersHtml = crewRowsHtml + historyHtml;

      const rpDocs = Array.isArray(rp?.docs) ? rp.docs : [];
      const isCharterFile = (f) => /^charter(?:\\.md)?$/i.test(String(f?.relPath || f?.label || '').trim());
      const docRows = [];
      if (rpDocs.length > 0) {
        docRows.push(
          '<div style="display:flex;flex-direction:column;gap:5px">'
            + '<div style="font-size:11px;font-weight:600;color:#8b949e">Project Docs (' + esc(slug) + ')</div>'
            + '<div class="docs-links" style="justify-content:flex-start">'
              + rpDocs.map((d) => {
                  const docLabel = String(d.label || d.relPath || '').replace(new RegExp('\\.md$', 'i'), '');
                  return '<a class="doc-md-link" href="' + esc(d.htmlUrl || '#') + '" target="_blank" rel="noopener noreferrer"'
                    + ' data-doc-preview="1"'
                    + ' data-doc-project="' + esc(slug) + '"'
                    + ' data-doc-path="' + esc(d.relPath || '') + '"'
                    + ' data-doc-label="' + esc(docLabel) + '"'
                    + ' data-doc-edit="' + esc(d.editUrl || d.htmlUrl || '#') + '">📄 ' + esc(docLabel) + '</a>';
                }).join('')
            + '</div>'
          + '</div>'
        );
      }
      for (const w of rpWorkers) {
        const docInfo = w.docs || {};
        const superFiles = (docInfo.enabled && Array.isArray(docInfo.files) ? docInfo.files : [])
          .filter((f) => f.scope !== 'project' && !isCharterFile(f));
        if (superFiles.length === 0 && !w.urls?.docs) continue;
        docRows.push(
          '<div style="display:flex;flex-direction:column;gap:5px;padding-top:6px;border-top:1px solid #21262d">'
            + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
              + '<span style="font-size:11.5px;font-weight:600;color:#c9d1d9">🛠️ ' + esc(w.slug) + ' — Super Docs</span>'
              + (w.urls?.docs ? '<a class="btn" href="' + esc(w.urls.docs) + '" target="_blank" rel="noopener noreferrer" style="padding:2px 7px;font-size:11px">📄 GitHub</a>' : '')
            + '</div>'
            + (superFiles.length > 0
                ? '<div class="docs-links" style="justify-content:flex-start">'
                    + superFiles.map((f) => (
                        '<a class="doc-md-link" href="' + esc(f.htmlUrl) + '" target="_blank" rel="noopener noreferrer"'
                          + ' data-doc-preview="1"'
                          + ' data-doc-slug="' + esc(w.slug) + '"'
                          + ' data-doc-path="' + esc(f.relPath) + '"'
                          + ' data-doc-label="' + esc(f.label) + '"'
                          + ' data-doc-edit="' + esc(f.editUrl) + '">'
                          + esc(f.label)
                        + '</a>'
                      )).join('')
                  + '</div>'
                : '<span class="docs-empty">No Super docs yet</span>')
          + '</div>'
        );
      }
      const docsSectionHtml = docRows.length > 0
        ? '<div style="margin-top:8px;padding:10px 12px;border-radius:8px;background:#0d1117;border:1px solid #30363d;display:flex;flex-direction:column;gap:8px">'
            + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
              + '<strong style="font-size:12.5px;color:#e6edf3">📚 Super Docs</strong>'
              + '<span style="font-size:11px;color:#8b949e">charter.md stays on each Crew card</span>'
            + '</div>'
            + docRows.join('')
          + '</div>'
        : '';

      rpSupersList.innerHTML = supersHtml + docsSectionHtml;
    }

    function openRpSupersModal(slug) {
      if (!rpSupersModal) return;
      activeSupersProjectSlug = slug;
      renderRpSupersModalContent(slug);
      rpSupersModal.classList.add('open');
    }

    if (rpSupersModal) {
      rpSupersModal.addEventListener('click', (e) => { if (e.target === rpSupersModal) rpSupersModal.classList.remove('open'); });
    }
    if (rpSupersList) {
      rpSupersList.addEventListener('click', async (e) => {
        const launchBtn = e.target.closest('button[data-launch-crew-super]');
        if (launchBtn) {
          if (rpSupersModal) rpSupersModal.classList.remove('open');
          openNewSuperModalForCrew(activeSupersProjectSlug, launchBtn.dataset.launchCrewSuper || '');
          return;
        }
        const copyBtn = e.target.closest('button[data-copy-super-id]');
        if (copyBtn) {
          try {
            await navigator.clipboard.writeText(copyBtn.dataset.copySuperId || '');
            const orig = copyBtn.textContent;
            copyBtn.textContent = '✓ Copied';
            setTimeout(() => { copyBtn.textContent = orig; }, 1400);
          } catch {}
          return;
        }
        const togBtn = e.target.closest('button[data-toggle-super-id]');
        if (togBtn) {
          const sid = togBtn.dataset.toggleSuperId;
          const nextStatus = togBtn.dataset.nextStatus || 'ended';
          togBtn.disabled = true;
          try {
            const res = await fetch('/api/projects/' + encodeURIComponent(activeSupersProjectSlug) + '/supers/' + encodeURIComponent(sid), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
              body: JSON.stringify({ status: nextStatus }),
            });
            const data = await res.json().catch(() => ({ ok: false }));
            if (res.ok && data.ok) {
              await loadFleet(true);
              renderRpSupersModalContent(activeSupersProjectSlug);
            } else {
              showBanner('err', data.error || 'Failed to update Super status');
            }
          } finally {
            togBtn.disabled = false;
          }
        }
      });
    }

    // Road Project Target & Reference Repos + Encrypted FGT Vault Modal
    const rpReposModal = document.getElementById('rp-repos-modal');
    const rprTitle = document.getElementById('rpr-title');
    const rprStatus = document.getElementById('rpr-status');
    const rprList = document.getElementById('rpr-list');
    const rprAddForm = document.getElementById('rpr-add-form');
    const rprRepoInput = document.getElementById('rpr-repo-input');
    const rprBranchInput = document.getElementById('rpr-branch-input');
    const rprCreateGhWrap = document.getElementById('rpr-create-gh-wrap');
    const rprCreateGh = document.getElementById('rpr-create-gh');
    const rprRwTokenInput = document.getElementById('rpr-rw-token');
    const rprRoTokenInput = document.getElementById('rpr-ro-token');
    const rprAddSubmit = document.getElementById('rpr-add-submit');
    const rprRwNamePreview = document.getElementById('rpr-rw-name-preview');
    const rprRoNamePreview = document.getElementById('rpr-ro-name-preview');
    const rprCopyRwNameBtn = document.getElementById('rpr-copy-rw-name');
    const rprCopyRoNameBtn = document.getElementById('rpr-copy-ro-name');
    const rprOwnerPreview = document.getElementById('rpr-owner-preview');
    const rprFullPreview = document.getElementById('rpr-full-preview');
    const rprFullPreviewRo = document.getElementById('rpr-full-preview-ro');
    let activeReposProjectSlug = '';
    let activeReposCache = [];

    function setRprStatus(cls, text) {
      if (!rprStatus) return;
      rprStatus.className = cls ? ('nw-status ' + cls) : 'nw-status';
      rprStatus.textContent = text || '';
    }

    function parseClientRepoInput(raw) {
      const defOwner = (latestData?.provisioning?.githubOwner || DISPATCH_META.githubOwner || '2ndcortex-labs').trim();
      let s = String(raw || '').trim()
        .replace(new RegExp('^git@github\\.com:', 'i'), '')
        .replace(new RegExp('^https?://(?:www\\.)?github\\.com/', 'i'), '')
        .replace(new RegExp('\\.git$', 'i'), '')
        .replace(new RegExp('^/+|/+$', 'g'), '');
      const parts = s.split('/').filter(Boolean);
      const owner = parts.length >= 2 ? parts[0] : defOwner;
      const repo = parts.length >= 2 ? parts[1] : (parts[0] || '<repo>');
      const cleanProj = String(activeReposProjectSlug || 'proj').toLowerCase().replace(new RegExp('[^a-z0-9-]+', 'g'), '-').replace(new RegExp('^-+|-+$', 'g'), '').slice(0, 24) || 'proj';
      const cleanRepo = String(repo === '<repo>' ? 'repo' : repo).toLowerCase().replace(new RegExp('[^a-z0-9-]+', 'g'), '-').replace(new RegExp('^-+|-+$', 'g'), '').slice(0, 32) || 'repo';
      return {
        owner,
        repo,
        fullName: owner + '/' + repo,
        rwName: 'ccw-' + cleanProj + '-' + cleanRepo + '-rw',
        roName: 'ccw-' + cleanProj + '-' + cleanRepo + '-ro',
      };
    }

    function updateRprFgtGuide() {
      const info = parseClientRepoInput(rprRepoInput?.value || '');
      if (rprRwNamePreview) rprRwNamePreview.textContent = info.rwName;
      if (rprRoNamePreview) rprRoNamePreview.textContent = info.roName;
      if (rprOwnerPreview) rprOwnerPreview.textContent = info.owner;
      if (rprFullPreview) rprFullPreview.textContent = info.fullName;
      if (rprFullPreviewRo) rprFullPreviewRo.textContent = info.fullName;
      const ghAuto = Boolean(latestData?.provisioning?.nexusAutoCreateEnabled ?? DISPATCH_META.nexusAutoCreateEnabled);
      if (rprCreateGhWrap) rprCreateGhWrap.style.display = ghAuto ? 'flex' : 'none';
    }

    function copyTextWithFeedback(btn, text) {
      if (!btn || !text) return;
      navigator.clipboard.writeText(text).then(() => {
        const orig = btn.textContent;
        btn.textContent = '✓ Copied';
        setTimeout(() => { btn.textContent = orig; }, 1400);
      }).catch(() => {});
    }

    if (rprRepoInput) rprRepoInput.addEventListener('input', updateRprFgtGuide);
    if (rprCopyRwNameBtn) rprCopyRwNameBtn.addEventListener('click', () => copyTextWithFeedback(rprCopyRwNameBtn, rprRwNamePreview?.textContent || ''));
    if (rprCopyRoNameBtn) rprCopyRoNameBtn.addEventListener('click', () => copyTextWithFeedback(rprCopyRoNameBtn, rprRoNamePreview?.textContent || ''));

    function getProjectCrewSlugs(projectSlug) {
      const set = new Set();
      const rp = (Array.isArray(latestData?.roadProjects) ? latestData.roadProjects : []).find((p) => p.slug === projectSlug);
      for (const c of (Array.isArray(rp?.crews) ? rp.crews : [])) {
        if (c && c.slug) set.add(c.slug);
      }
      for (const w of (Array.isArray(latestData?.workers) ? latestData.workers : [])) {
        if (w && w.projectSlug === projectSlug && w.slug) set.add(w.slug);
      }
      return Array.from(set).sort();
    }

    function renderRpReposList() {
      if (!rprList) return;
      if (!Array.isArray(activeReposCache) || activeReposCache.length === 0) {
        rprList.innerHTML = '<div style="padding:12px;border:1px dashed #30363d;border-radius:8px;color:#8b949e;font-size:12px;text-align:center">No repositories registered on <strong>' + esc(activeReposProjectSlug) + '</strong> yet. Add one below.</div>';
        return;
      }
      rprList.innerHTML = activeReposCache.map((r) => {
        const seats = Array.isArray(r.seats) ? r.seats : [];
        const targetCount = seats.filter((s) => s.role === 'target').length;
        const sharedWarn = targetCount > 1
          ? '<span style="font-size:11px;padding:2px 7px;border-radius:999px;background:#451a03;border:1px solid #d97706;color:#fcd34d">⚠ Shared Target (' + targetCount + ' crews)</span>'
          : '';
        const roOnly = r.hasRoToken && !r.hasRwToken;
        const tokenBadgesHtml = roOnly
          ? '<span class="badge blue" data-tip="Encrypted RO FGT stored (' + esc(r.roTokenName || r.suggestedRoTokenName) + ') — Reference-only repo">🔒 RO Only: ' + esc(r.roTokenName || r.suggestedRoTokenName) + '</span>'
          : (
              (r.hasRwToken
                ? '<span class="badge ok" data-tip="Encrypted R/W FGT stored (' + esc(r.rwTokenName || r.suggestedRwTokenName) + ')">🔑 R/W: ' + esc(r.rwTokenName || r.suggestedRwTokenName) + '</span>'
                : '<span class="badge muted" data-tip="No R/W FGT stored (optional — needed only for Target seats if not using /github-auth)">○ R/W (optional)</span>')
              + (r.hasRoToken
                ? '<span class="badge blue" data-tip="Encrypted RO FGT stored (' + esc(r.roTokenName || r.suggestedRoTokenName) + ')">🔒 RO: ' + esc(r.roTokenName || r.suggestedRoTokenName) + '</span>'
                : '<span class="badge muted" data-tip="No RO FGT stored (optional, encouraged for Reference seats)">○ RO (optional)</span>')
            );

        const seatPillsHtml = seats.length === 0
          ? '<span style="font-size:11.5px;color:#8b949e">No crews assigned yet — assign from any Crew card&#39;s <strong>📦 Repos</strong> button.</span>'
          : seats.map((s) => {
              const isRef = s.role === 'reference';
              const pillStyle = isRef
                ? 'background:#0c1d36;border:1px solid #1f6feb88;color:#93c5fd'
                : 'background:#052e16;border:1px solid #2ea04388;color:#7ee787';
              const icon = isRef ? '📖' : '🛠️';
              const roleTxt = isRef ? 'Reference' : 'Target';
              const extra = (s.scope_paths ? (' · ' + s.scope_paths) : '') + (s.branch_prefix ? (' · ' + s.branch_prefix + '*') : '');
              return '<span style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;padding:2px 8px;border-radius:999px;' + pillStyle + '">'
                + icon + ' <strong>' + esc(s.crew_slug) + '</strong> (' + roleTxt + esc(extra) + ')'
              + '</span>';
            }).join('');

        return '<div style="padding:11px 12px;border-radius:9px;background:#0d1117;border:1px solid #30363d;display:flex;flex-direction:column;gap:8px">'
          + '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap">'
            + '<div style="display:flex;flex-direction:column;gap:4px">'
              + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
                + '<a href="' + esc(r.html_url) + '" target="_blank" rel="noopener noreferrer" style="font-size:13.5px;font-weight:700;color:#79c0ff;text-decoration:none">📦 ' + esc(r.full_name) + '</a>'
                + '<span class="pill" style="font-size:11px">branch: ' + esc(r.default_branch || 'main') + '</span>'
                + sharedWarn
              + '</div>'
              + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
                + tokenBadgesHtml
              + '</div>'
            + '</div>'
            + '<div style="display:flex;gap:6px;flex-wrap:wrap">'
              + '<button type="button" data-toggle-rotate-repo="' + esc(r.id) + '" style="padding:4px 9px;font-size:11.5px">🔑 Tokens</button>'
              + '<button type="button" data-delete-repo="' + esc(r.id) + '" data-delete-repo-name="' + esc(r.full_name) + '" style="padding:4px 9px;font-size:11.5px;border-color:#991b1b;color:#fca5a5">🗑️ Remove</button>'
            + '</div>'
          + '</div>'
          + '<div id="rpr-rotate-' + esc(r.id) + '" style="display:none;padding:9px 10px;background:#161b22;border:1px solid #30363d;border-radius:7px;flex-direction:column;gap:8px">'
            + '<div style="font-size:11.5px;color:#c9d1d9;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">'
              + '<span>Set, rotate, or clear optional FGTs &amp; auto-push to assigned crews · Names: <code>' + esc(r.suggestedRwTokenName) + '</code> / <code>' + esc(r.suggestedRoTokenName) + '</code></span>'
              + '<a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer" style="color:#79c0ff">↗ GitHub New FGT</a>'
            + '</div>'
            + '<div class="form-grid">'
              + '<div class="field" style="gap:4px">'
                + '<input type="password" data-rot-rw="' + esc(r.id) + '" placeholder="New Target FGT (R/W — optional)" autocomplete="off" />'
                + (r.hasRwToken ? '<label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#fca5a5;cursor:pointer"><input type="checkbox" data-clear-rw="' + esc(r.id) + '" style="width:auto;margin:0" /> Clear stored R/W FGT</label>' : '')
              + '</div>'
              + '<div class="field" style="gap:4px">'
                + '<input type="password" data-rot-ro="' + esc(r.id) + '" placeholder="New Reference FGT (RO — optional)" autocomplete="off" />'
                + (r.hasRoToken ? '<label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#fca5a5;cursor:pointer"><input type="checkbox" data-clear-ro="' + esc(r.id) + '" style="width:auto;margin:0" /> Clear stored RO FGT</label>' : '')
              + '</div>'
            + '</div>'
            + '<div style="display:flex;justify-content:flex-end;gap:6px">'
              + '<button type="button" data-apply-rotate-repo="' + esc(r.id) + '" class="primary" style="padding:4px 10px;font-size:11.5px">Save &amp; Sync to Crews</button>'
            + '</div>'
          + '</div>'
          + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:2px">'
            + '<span style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#8b949e">Assigned Crews:</span>'
            + seatPillsHtml
          + '</div>'
        + '</div>';
      }).join('');
    }

    async function loadRpRepos(projectSlug) {
      if (!projectSlug) return;
      try {
        const res = await fetch('/api/projects/' + encodeURIComponent(projectSlug) + '/repos', {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (!res.ok || !data.ok) {
          setRprStatus('err', data.error || 'Failed to load Road Project repositories');
          return;
        }
        activeReposCache = Array.isArray(data.repos) ? data.repos : [];
        renderRpReposList();
      } catch (err) {
        setRprStatus('err', 'Failed to load repos: ' + (err?.message || err));
      }
    }

    const rprOpsOrgLabel = document.getElementById('rpr-ops-org-label');
    const rprTargetOrgLabel = document.getElementById('rpr-target-org-label');
    const rprTargetOrgTokBadge = document.getElementById('rpr-target-org-tok-badge');
    const rprToggleTargetOrgBtn = document.getElementById('rpr-toggle-target-org-btn');
    const rprTargetOrgForm = document.getElementById('rpr-target-org-form');
    const rprTargetOrgInput = document.getElementById('rpr-target-org-input');
    const rprTargetOrgToken = document.getElementById('rpr-target-org-token');
    const rprTargetOrgCancel = document.getElementById('rpr-target-org-cancel');
    const rprTargetOrgSave = document.getElementById('rpr-target-org-save');
    const rprOrgRepoWrap = document.getElementById('rpr-org-repo-wrap');
    const rprOrgRepoLabel = document.getElementById('rpr-org-repo-label');
    const rprOrgRepoSelect = document.getElementById('rpr-org-repo-select');
    let activeTargetOrgReposCache = [];
    let activeTargetOrgName = '';
    let activeReposModalMode = '';

    if (rprToggleTargetOrgBtn && rprTargetOrgForm) {
      rprToggleTargetOrgBtn.addEventListener('click', () => {
        rprTargetOrgForm.style.display = rprTargetOrgForm.style.display === 'flex' ? 'none' : 'flex';
      });
    }
    if (rprTargetOrgCancel && rprTargetOrgForm) {
      rprTargetOrgCancel.addEventListener('click', () => { rprTargetOrgForm.style.display = 'none'; });
    }
    if (rprTargetOrgForm) {
      rprTargetOrgForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!activeReposProjectSlug) return;
        if (rprTargetOrgSave) rprTargetOrgSave.disabled = true;
        setRprStatus('info', 'Saving Target Org settings...');
        try {
          const res = await fetch('/api/projects/' + encodeURIComponent(activeReposProjectSlug) + '/target-org', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({
              targetGhOrg: (rprTargetOrgInput?.value || '').trim(),
              targetGhToken: (rprTargetOrgToken?.value || '').trim(),
            }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            setRprStatus('err', data.error || 'Failed to save Target Org');
            return;
          }
          if (rprTargetOrgToken) rprTargetOrgToken.value = '';
          rprTargetOrgForm.style.display = 'none';
          setRprStatus('ok', '✓ Updated Target Org for ' + activeReposProjectSlug + '.');
          await loadRpTargetOrgRepos(activeReposProjectSlug, activeReposModalMode);
          await loadFleet(true);
        } finally {
          if (rprTargetOrgSave) rprTargetOrgSave.disabled = false;
        }
      });
    }
    if (rprOrgRepoSelect) {
      rprOrgRepoSelect.addEventListener('change', () => {
        const v = rprOrgRepoSelect.value;
        if (v === '__create__') {
          if (rprCreateGh) rprCreateGh.checked = true;
          if (rprRepoInput) {
            rprRepoInput.value = activeTargetOrgName ? (activeTargetOrgName + '/') : '';
            rprRepoInput.focus();
          }
          updateRprFgtGuide();
          return;
        }
        const match = activeTargetOrgReposCache.find((r) => r.full_name === v);
        if (match) {
          if (rprCreateGh) rprCreateGh.checked = false;
          if (rprRepoInput) rprRepoInput.value = match.full_name;
          if (rprBranchInput) rprBranchInput.value = match.default_branch || 'main';
          updateRprFgtGuide();
        }
      });
    }

    async function loadRpTargetOrgRepos(slug, mode) {
      const showPicker = mode !== 'reference';
      if (rprOrgRepoWrap) rprOrgRepoWrap.style.display = showPicker ? 'flex' : 'none';
      if (rprOrgRepoSelect && showPicker) {
        rprOrgRepoSelect.innerHTML = '<option value="">Loading repos from Target Org...</option>';
      }
      try {
        const res = await fetch('/api/projects/' + encodeURIComponent(slug) + '/target-org-repos', {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (!res.ok || !data.ok) return;
        activeTargetOrgName = data.targetOrg || data.opsOrg || '';
        if (rprOpsOrgLabel) rprOpsOrgLabel.textContent = data.opsOrg || '—';
        if (rprTargetOrgLabel) {
          rprTargetOrgLabel.textContent = (data.targetOrg || '—') + (data.isSeparateOrg ? ' (separate)' : ' (same as Ops)');
        }
        if (rprTargetOrgTokBadge) {
          rprTargetOrgTokBadge.innerHTML = data.hasTargetGhToken
            ? '<span class="badge ok" style="font-size:10px">🔑 Org PAT set</span>'
            : (data.isSeparateOrg
                ? '<span class="badge warn" style="font-size:10px">⚠ Set Org PAT for auto-pop</span>'
                : '<span class="badge muted" style="font-size:10px">Uses Works token</span>');
        }
        if (rprTargetOrgInput) rprTargetOrgInput.value = data.isSeparateOrg ? (data.targetOrg || '') : '';
        if (rprOrgRepoLabel) rprOrgRepoLabel.textContent = 'Pick Existing Target Repo in ' + (activeTargetOrgName || 'Target Org');
        activeTargetOrgReposCache = Array.isArray(data.repos) ? data.repos : [];
        if (rprOrgRepoSelect && showPicker) {
          const opts = ['<option value="">— pick an existing repo in ' + esc(activeTargetOrgName || 'org') + ' (' + activeTargetOrgReposCache.length + ') —</option>'];
          for (const r of activeTargetOrgReposCache) {
            opts.push('<option value="' + esc(r.full_name) + '">' + (r.private ? '🔒 ' : '🌐 ') + esc(r.full_name) + ' (' + esc(r.default_branch || 'main') + ')</option>');
          }
          opts.push('<option value="__create__">➕ Create new private repo in ' + esc(activeTargetOrgName || 'Target Org') + '...</option>');
          rprOrgRepoSelect.innerHTML = opts.join('');
        }
      } catch {}
    }

    async function openRpReposModal(slug, mode) {
      if (!rpReposModal) return;
      activeReposProjectSlug = slug;
      const cleanMode = mode === 'target' ? 'target' : (mode === 'reference' ? 'reference' : '');
      activeReposModalMode = cleanMode;
      if (rprTitle) {
        rprTitle.textContent = cleanMode === 'target'
          ? ('🛠️ Target Repos & Tokens — ' + slug)
          : (cleanMode === 'reference'
              ? ('📖 Reference Repos & Tokens — ' + slug)
              : ('📦 Project Repos & Tokens — ' + slug));
      }
      if (cleanMode === 'target') {
        setRprStatus('info', 'Adding a Target (R/W) repo: pick an existing repo from your Target Org below (or create a new one), then assign a Crew seat via 📦 Repos on a Crew card.');
      } else if (cleanMode === 'reference') {
        setRprStatus('info', 'Adding a Reference (RO) repo: enter any owner/repo or GitHub URL below with an optional Read-Only FGT, then assign a Reference seat via 📦 Repos on a Crew card.');
      } else {
        setRprStatus('', '');
      }
      if (rprAddForm) rprAddForm.reset();
      if (rprTargetOrgForm) rprTargetOrgForm.style.display = 'none';
      if (rprBranchInput) rprBranchInput.value = 'main';
      updateRprFgtGuide();
      if (rprList) rprList.innerHTML = '<div style="color:#8b949e;font-size:12px">Loading repositories...</div>';
      rpReposModal.classList.add('open');
      if (rprRepoInput && cleanMode === 'reference') setTimeout(() => { try { rprRepoInput.focus(); } catch {} }, 40);
      await Promise.all([loadRpRepos(slug), loadRpTargetOrgRepos(slug, cleanMode)]);
    }

    if (rpReposModal) {
      rpReposModal.addEventListener('click', (e) => { if (e.target === rpReposModal) rpReposModal.classList.remove('open'); });
    }

    if (rprAddForm) {
      rprAddForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!activeReposProjectSlug) return;
        const repo = (rprRepoInput?.value || '').trim();
        if (!repo) return;
        const info = parseClientRepoInput(repo);
        const payload = {
          repo,
          defaultBranch: (rprBranchInput?.value || 'main').trim() || 'main',
          createOnGitHub: Boolean(rprCreateGh?.checked),
          rwToken: (rprRwTokenInput?.value || '').trim(),
          rwTokenName: info.rwName,
          roToken: (rprRoTokenInput?.value || '').trim(),
          roTokenName: info.roName,
        };
        if (rprAddSubmit) rprAddSubmit.disabled = true;
        setRprStatus('info', (payload.createOnGitHub ? 'Creating private repo on GitHub & registering ' : 'Registering ') + info.fullName + '...');
        try {
          const res = await fetch('/api/projects/' + encodeURIComponent(activeReposProjectSlug) + '/repos', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            setRprStatus('err', data.error || 'Failed to add repository');
            return;
          }
          if (rprRepoInput) rprRepoInput.value = '';
          if (rprRwTokenInput) rprRwTokenInput.value = '';
          if (rprRoTokenInput) rprRoTokenInput.value = '';
          if (rprCreateGh) rprCreateGh.checked = false;
          updateRprFgtGuide();
          setRprStatus('ok', '✓ Registered ' + (data.repo?.full_name || info.fullName) + ' on "' + activeReposProjectSlug + '". Assign it to Crews using the 📦 Repos button on any Crew card.');
          await loadRpRepos(activeReposProjectSlug);
          await loadFleet(true);
        } finally {
          if (rprAddSubmit) rprAddSubmit.disabled = false;
        }
      });
    }

    if (rprList) {
      rprList.addEventListener('click', async (e) => {
        const rotToggle = e.target.closest('button[data-toggle-rotate-repo]');
        if (rotToggle) {
          const panel = document.getElementById('rpr-rotate-' + rotToggle.dataset.toggleRotateRepo);
          if (panel) panel.style.display = panel.style.display === 'flex' ? 'none' : 'flex';
          return;
        }

        const applyRot = e.target.closest('button[data-apply-rotate-repo]');
        if (applyRot) {
          const repoId = applyRot.dataset.applyRotateRepo;
          const rwInp = rprList.querySelector('input[data-rot-rw="' + repoId + '"]');
          const roInp = rprList.querySelector('input[data-rot-ro="' + repoId + '"]');
          const clearRw = Boolean(rprList.querySelector('input[data-clear-rw="' + repoId + '"]')?.checked);
          const clearRo = Boolean(rprList.querySelector('input[data-clear-ro="' + repoId + '"]')?.checked);
          const rwToken = (rwInp?.value || '').trim();
          const roToken = (roInp?.value || '').trim();
          if (!rwToken && !roToken && !clearRw && !clearRo) {
            setRprStatus('err', 'Paste a new R/W and/or RO FGT, or check Clear to remove a stored token.');
            return;
          }
          applyRot.disabled = true;
          setRprStatus('info', 'Updating encrypted FGT(s) and syncing to assigned crews...');
          try {
            const res = await fetch('/api/projects/' + encodeURIComponent(activeReposProjectSlug) + '/repos/' + encodeURIComponent(repoId), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
              body: JSON.stringify({ rwToken, roToken, clearRwToken: clearRw, clearRoToken: clearRo, syncAttachedCrews: true }),
            });
            const data = await res.json().catch(() => ({ ok: false }));
            if (!res.ok || !data.ok) {
              setRprStatus('err', data.error || 'Failed to update FGTs');
            } else {
              if (rwInp) rwInp.value = '';
              if (roInp) roInp.value = '';
              const syncedCount = Array.isArray(data.crewSyncs) ? data.crewSyncs.length : 0;
              setRprStatus('ok', '✓ Updated encrypted FGTs' + (syncedCount ? (' and synced to ' + syncedCount + ' crew(s).') : '.'));
              await loadRpRepos(activeReposProjectSlug);
              await loadFleet(true);
            }
          } finally {
            applyRot.disabled = false;
          }
          return;
        }

        const delBtn = e.target.closest('button[data-delete-repo]');
        if (delBtn) {
          const repoId = delBtn.dataset.deleteRepo;
          const repoName = delBtn.dataset.deleteRepoName || repoId;
          if (!confirm('Remove ' + repoName + ' from "' + activeReposProjectSlug + '" and revoke its FGT from all assigned crews?')) return;
          delBtn.disabled = true;
          setRprStatus('info', 'Removing ' + repoName + ' and revoking crew tokens...');
          try {
            const res = await fetch('/api/projects/' + encodeURIComponent(activeReposProjectSlug) + '/repos/' + encodeURIComponent(repoId), {
              method: 'DELETE',
              headers: { 'X-Requested-With': 'fetch' },
            });
            const data = await res.json().catch(() => ({ ok: false }));
            if (!res.ok || !data.ok) {
              setRprStatus('err', data.error || 'Failed to delete repository');
            } else {
              setRprStatus('ok', '✓ Removed ' + repoName + ' and revoked its credentials from assigned crews.');
              await loadRpRepos(activeReposProjectSlug);
              await loadFleet(true);
            }
          } finally {
            delBtn.disabled = false;
          }
        }
      });
    }

    // Crew-Level Repo Assignment Modal (focused strictly on assigning Road Project repos to ONE Crew)
    const crewReposModal = document.getElementById('crew-repos-modal');
    const crTitle = document.getElementById('cr-title');
    const crSubtitle = document.getElementById('cr-subtitle');
    const crStatus = document.getElementById('cr-status');
    const crList = document.getElementById('cr-list');
    const crManageProjectBtn = document.getElementById('cr-manage-project-btn');
    const crSyncAllBtn = document.getElementById('cr-sync-all-btn');
    let activeCrewReposSlug = '';
    let activeCrewReposProjectSlug = '';
    let activeCrewProjectReposCache = [];

    function setCrStatus(cls, text) {
      if (!crStatus) return;
      crStatus.className = cls ? ('nw-status ' + cls) : 'nw-status';
      crStatus.textContent = text || '';
    }

    function renderCrewReposList() {
      if (!crList) return;
      if (!Array.isArray(activeCrewProjectReposCache) || activeCrewProjectReposCache.length === 0) {
        crList.innerHTML = '<div style="padding:14px;border:1px dashed #30363d;border-radius:8px;color:#8b949e;font-size:12px;text-align:center">No repositories registered on Road Project <strong>' + esc(activeCrewReposProjectSlug) + '</strong> yet.<br><button type="button" id="cr-empty-open-proj" class="primary" style="margin-top:8px;padding:5px 11px;font-size:12px">⚙️ Add Repos to ' + esc(activeCrewReposProjectSlug) + '</button></div>';
        const emptyBtn = document.getElementById('cr-empty-open-proj');
        if (emptyBtn) {
          emptyBtn.addEventListener('click', () => {
            if (crewReposModal) crewReposModal.classList.remove('open');
            openRpReposModal(activeCrewReposProjectSlug);
          });
        }
        return;
      }
      crList.innerHTML = activeCrewProjectReposCache.map((r) => {
        const seats = Array.isArray(r.seats) ? r.seats : [];
        const mySeat = seats.find((s) => s.crew_slug === activeCrewReposSlug) || null;
        const otherTargets = seats.filter((s) => s.role === 'target' && s.crew_slug !== activeCrewReposSlug);
        const curRole = mySeat ? mySeat.role : '';
        const roOnly = r.hasRoToken && !r.hasRwToken;
        const tokBadges = roOnly
          ? '<span class="badge blue" style="font-size:10.5px">🔒 RO FGT only — Reference recommended</span>'
          : (
              (r.hasRwToken ? '<span class="badge ok" style="font-size:10.5px">🔑 R/W FGT</span>' : '')
              + (r.hasRoToken ? '<span class="badge blue" style="font-size:10.5px">🔒 RO FGT</span>' : '')
              + (!r.hasRwToken && !r.hasRoToken ? '<span class="badge muted" style="font-size:10.5px">Uses /github-auth</span>' : '')
            );
        const sharedHint = otherTargets.length > 0
          ? '<span style="font-size:11px;color:#fcd34d">⚠ Also Target on ' + esc(otherTargets.map((o) => o.crew_slug).join(', ')) + ' — branch prefix auto-defaults to <code>crew/' + esc(activeCrewReposSlug) + '/</code></span>'
          : '';
        const syncBadge = mySeat && mySeat.last_sync_status
          ? ('<span style="font-size:11px;color:' + ((mySeat.last_sync_status === 'cloned' || mySeat.last_sync_status === 'present') ? '#7ee787' : '#fcd34d') + '">' + esc(mySeat.last_sync_status) + (mySeat.last_sync_error ? (' · ' + esc(mySeat.last_sync_error)) : '') + '</span>')
          : '';

        return '<div style="padding:10px 12px;border-radius:9px;background:#0d1117;border:1px solid ' + (curRole ? (curRole === 'reference' ? '#1f6feb88' : '#2ea04388') : '#30363d') + ';display:flex;flex-direction:column;gap:7px">'
          + '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">'
            + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
              + '<a href="' + esc(r.html_url) + '" target="_blank" rel="noopener noreferrer" style="font-size:13px;font-weight:700;color:#79c0ff;text-decoration:none">📦 ' + esc(r.full_name) + '</a>'
              + '<span class="pill" style="font-size:10.5px">/workspace/' + esc(r.repo_name) + '</span>'
              + tokBadges
            + '</div>'
            + syncBadge
          + '</div>'
          + (sharedHint ? '<div>' + sharedHint + '</div>' : '')
          + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
            + '<select data-cr-role="' + esc(r.id) + '" style="width:auto;padding:5px 8px;font-size:12px">'
              + '<option value=""' + (!curRole ? ' selected' : '') + '>Off (not assigned)</option>'
              + (roOnly
                ? '<option value="reference"' + (curRole === 'reference' ? ' selected' : '') + '>📖 Reference (RO) — recommended</option>'
                  + '<option value="target"' + (curRole === 'target' ? ' selected' : '') + '>🛠️ Target (R/W — uses /github-auth)</option>'
                : '<option value="target"' + (curRole === 'target' ? ' selected' : '') + '>🛠️ Target (R/W)</option>'
                  + '<option value="reference"' + (curRole === 'reference' ? ' selected' : '') + '>📖 Reference (RO)</option>')
            + '</select>'
            + '<input type="text" data-cr-scope="' + esc(r.id) + '" value="' + esc(mySeat?.scope_paths || '') + '" placeholder="scope paths (e.g. apps/web/**)" style="flex:1;min-width:140px;padding:5px 8px;font-size:12px" />'
            + '<input type="text" data-cr-branch="' + esc(r.id) + '" value="' + esc(mySeat?.branch_prefix || '') + '" placeholder="branch prefix (e.g. crew/' + esc(activeCrewReposSlug) + '/)" style="width:165px;padding:5px 8px;font-size:12px" />'
            + '<button type="button" data-cr-save="' + esc(r.id) + '" class="primary" style="padding:5px 10px;font-size:12px">Save &amp; Sync</button>'
          + '</div>'
        + '</div>';
      }).join('');
    }

    async function loadCrewReposModalData() {
      if (!activeCrewReposProjectSlug) return;
      try {
        const res = await fetch('/api/projects/' + encodeURIComponent(activeCrewReposProjectSlug) + '/repos', {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (!res.ok || !data.ok) {
          setCrStatus('err', data.error || 'Failed to load Road Project repositories');
          return;
        }
        activeCrewProjectReposCache = Array.isArray(data.repos) ? data.repos : [];
        renderCrewReposList();
      } catch (err) {
        setCrStatus('err', 'Failed to load repos: ' + (err?.message || err));
      }
    }

    async function openCrewReposModal(crewSlug, projectSlug) {
      if (!crewReposModal) return;
      activeCrewReposSlug = crewSlug;
      activeCrewReposProjectSlug = projectSlug;
      if (crTitle) crTitle.textContent = '📦 Assign Repos — ' + crewSlug;
      if (crSubtitle) {
        crSubtitle.innerHTML = 'Assign repositories from Road Project <strong>' + esc(projectSlug) + '</strong> to <strong>' + esc(crewSlug) + '</strong> as <strong>🛠️ Target (R/W)</strong> or <strong>📖 Reference (RO)</strong>. Saving pushes the matching FGT, configures URL-scoped git auth, and clones into <code>/workspace/&lt;repo&gt;</code>.';
      }
      setCrStatus('', '');
      if (crList) crList.innerHTML = '<div style="color:#8b949e;font-size:12px">Loading Road Project repositories...</div>';
      crewReposModal.classList.add('open');
      await loadCrewReposModalData();
    }

    if (crewReposModal) {
      crewReposModal.addEventListener('click', (e) => { if (e.target === crewReposModal) crewReposModal.classList.remove('open'); });
    }
    if (crManageProjectBtn) {
      crManageProjectBtn.addEventListener('click', () => {
        if (crewReposModal) crewReposModal.classList.remove('open');
        if (activeCrewReposProjectSlug) openRpReposModal(activeCrewReposProjectSlug);
      });
    }
    if (crSyncAllBtn) {
      crSyncAllBtn.addEventListener('click', async () => {
        if (!activeCrewReposSlug) return;
        crSyncAllBtn.disabled = true;
        setCrStatus('info', 'Syncing all assigned repos + FGT credentials to ' + activeCrewReposSlug + '...');
        try {
          const res = await fetch('/api/crews/' + encodeURIComponent(activeCrewReposSlug) + '/repos/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({ autoClone: true }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            setCrStatus('err', data.error || 'Sync failed');
          } else if (data.sync && data.sync.ok) {
            const cnt = Array.isArray(data.sync.results) ? data.sync.results.length : 0;
            setCrStatus('ok', '✓ Synced ' + cnt + ' repo(s) to ' + activeCrewReposSlug + '.');
          } else {
            setCrStatus('err', 'Crew unreachable: ' + (data.sync?.error || 'offline'));
          }
          await loadCrewReposModalData();
          await loadFleet(true);
        } finally {
          crSyncAllBtn.disabled = false;
        }
      });
    }
    if (crList) {
      crList.addEventListener('click', async (e) => {
        const saveBtn = e.target.closest('button[data-cr-save]');
        if (!saveBtn || !activeCrewReposSlug) return;
        const repoId = saveBtn.dataset.crSave;
        const role = (crList.querySelector('select[data-cr-role="' + repoId + '"]')?.value || '').trim();
        const scopePaths = (crList.querySelector('input[data-cr-scope="' + repoId + '"]')?.value || '').trim();
        const branchPrefix = (crList.querySelector('input[data-cr-branch="' + repoId + '"]')?.value || '').trim();
        saveBtn.disabled = true;
        try {
          if (!role) {
            setCrStatus('info', 'Detaching repo from ' + activeCrewReposSlug + ' & revoking its FGT...');
            const res = await fetch('/api/crews/' + encodeURIComponent(activeCrewReposSlug) + '/repos/' + encodeURIComponent(repoId), {
              method: 'DELETE',
              headers: { 'X-Requested-With': 'fetch' },
            });
            const data = await res.json().catch(() => ({ ok: false }));
            if (!res.ok && res.status !== 404) {
              setCrStatus('err', data.error || 'Failed to detach repo');
            } else {
              setCrStatus('ok', '✓ Detached repo from ' + activeCrewReposSlug + ' and revoked its credentials.');
            }
          } else {
            setCrStatus('info', 'Assigning ' + role + ' seat on ' + activeCrewReposSlug + ', pushing FGT & cloning into /workspace/...');
            const res = await fetch('/api/crews/' + encodeURIComponent(activeCrewReposSlug) + '/repos', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
              body: JSON.stringify({ repoId, role, scopePaths, branchPrefix, syncNow: true, autoClone: true }),
            });
            const data = await res.json().catch(() => ({ ok: false }));
            if (!res.ok || !data.ok) {
              setCrStatus('err', data.error || 'Failed to assign repo');
            } else if (data.sync && data.sync.ok) {
              const firstRes = Array.isArray(data.sync.results) ? data.sync.results[0] : null;
              if (firstRes && firstRes.status === 'clone_failed') {
                setCrStatus('err', 'Seat saved & git auth configured, but clone failed: ' + (firstRes.error || 'unknown'));
              } else {
                setCrStatus('ok', '✓ Assigned ' + role + ' seat on ' + activeCrewReposSlug + ' (status: ' + (firstRes?.status || 'synced') + ').');
              }
            } else {
              setCrStatus('info', 'Seat saved in D1 for ' + activeCrewReposSlug + ' (container offline — click 🔄 Sync All Attached once online).');
            }
          }
          await loadCrewReposModalData();
          await loadFleet(true);
        } finally {
          saveBtn.disabled = false;
        }
      });
    }

    // Project-Wide API Providers & 3-Tier Chief Routing Modal
    const rpProvidersModal = document.getElementById('rp-providers-modal');
    const rppTitle = document.getElementById('rpp-title');
    const rppStatus = document.getElementById('rpp-status');
    const rppList = document.getElementById('rpp-list');
    const rppAddForm = document.getElementById('rpp-add-form');
    const rppPreset = document.getElementById('rpp-preset');
    const rppSlug = document.getElementById('rpp-slug');
    const rppBaseUrl = document.getElementById('rpp-base-url');
    const rppAuthScheme = document.getElementById('rpp-auth-scheme');
    const rppApiKey = document.getElementById('rpp-api-key');
    const rppAddSubmit = document.getElementById('rpp-add-submit');
    const rppRoutesForm = document.getElementById('rpp-routes-form');
    const rppRoutesSubmit = document.getElementById('rpp-routes-submit');
    const RPP_PRESET_DEFAULTS = {
      anthropic: { slug: 'anthropic', baseUrl: 'https://api.anthropic.com', authScheme: 'x-api-key' },
      openrouter: { slug: 'openrouter', baseUrl: 'https://openrouter.ai/api', authScheme: 'bearer' },
      cheaperinference: { slug: 'cheaperinference', baseUrl: 'https://api.cheaperinference.com', authScheme: 'bearer' },
      openscale: { slug: 'openscale', baseUrl: 'https://api.openscale.so', authScheme: 'bearer' },
      custom: { slug: '', baseUrl: '', authScheme: 'bearer' },
    };
    let activeProvidersProjectSlug = '';
    let activeProvidersCache = [];

    function setRppStatus(kind, msg) {
      if (!rppStatus) return;
      rppStatus.className = 'nw-status' + (kind ? (' ' + kind) : '');
      rppStatus.textContent = msg || '';
    }
    function applyRppPreset(key) {
      const p = RPP_PRESET_DEFAULTS[key] || RPP_PRESET_DEFAULTS.custom;
      if (rppSlug) rppSlug.value = p.slug;
      if (rppBaseUrl) rppBaseUrl.value = p.baseUrl;
      if (rppAuthScheme) rppAuthScheme.value = p.authScheme;
    }
    if (rppPreset) {
      rppPreset.addEventListener('change', () => applyRppPreset(rppPreset.value));
    }
    function populateProviderSelect(sel, providers, selectedVal, emptyLabel) {
      if (!sel) return;
      const opts = ['<option value="">' + esc(emptyLabel) + '</option>'];
      for (const p of providers) {
        if (!p.enabled || !p.hasApiKey) continue;
        opts.push('<option value="' + esc(p.provider_slug) + '"' + (p.provider_slug === selectedVal ? ' selected' : '') + '>' + esc(p.display_name || p.provider_slug) + ' (' + esc(p.provider_slug) + ')</option>');
      }
      sel.innerHTML = opts.join('');
    }
    function renderRpProvidersList(providers, routes) {
      if (!rppList) return;
      if (!providers.length) {
        rppList.innerHTML = '<div style="padding:10px;border:1px dashed #30363d;border-radius:8px;color:#8b949e;font-size:12px">No AI Gateway providers enabled on <strong>' + esc(activeProvidersProjectSlug) + '</strong> yet. Enable one or more below (e.g. Anthropic, OpenRouter) to select them in Project Defaults or per-Crew Billing overrides.</div>';
      } else {
        rppList.innerHTML = providers.map((p) => {
          return '<div style="padding:8px 10px;border-radius:8px;background:#0d1117;border:1px solid #30363d;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">'
            + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
              + '<strong style="color:#f0f6fc;font-size:12.5px">' + esc(p.display_name || p.provider_slug) + '</strong>'
              + '<code style="font-size:11px;color:#8b949e">' + esc(p.base_url) + '</code>'
              + '<span class="badge ok" style="font-size:10.5px">☁️ AI Gateway BYOK</span>'
            + '</div>'
            + '<div style="display:flex;gap:6px">'
              + '<button type="button" data-rpp-edit="' + esc(p.provider_slug) + '" style="padding:3px 8px;font-size:11px">Edit</button>'
              + '<button type="button" class="danger" data-rpp-del="' + esc(p.provider_slug) + '" style="padding:3px 8px;font-size:11px">Remove</button>'
            + '</div>'
          + '</div>';
        }).join('');
      }
      const r = routes || {};
      populateProviderSelect(document.getElementById('rpp-route-opus-prov'), providers, r.opus?.provider_slug || '', '— auto / fallback —');
      populateProviderSelect(document.getElementById('rpp-route-sonnet-prov'), providers, r.sonnet?.provider_slug || '', '— auto / fallback —');
      populateProviderSelect(document.getElementById('rpp-route-haiku-prov'), providers, r.haiku?.provider_slug || '', '— auto / fallback —');
      for (const tier of ['opus', 'sonnet', 'haiku']) {
        const provSlug = r[tier]?.provider_slug || '';
        const modelVal = r[tier]?.model_id || '';
        refreshModelDropdown(
          activeProvidersProjectSlug,
          provSlug,
          document.getElementById('rpp-route-' + tier + '-model-sel'),
          document.getElementById('rpp-route-' + tier + '-model'),
          modelVal,
          '— pass through requested model —'
        );
      }
    }

    const providerModelsCache = new Map();
    async function fetchProviderModels(projectSlug, providerSlug) {
      if (!projectSlug || !providerSlug) return [];
      const key = projectSlug + ':' + providerSlug;
      if (providerModelsCache.has(key)) return providerModelsCache.get(key);
      try {
        const res = await fetch('/api/projects/' + encodeURIComponent(projectSlug) + '/providers/' + encodeURIComponent(providerSlug) + '/models', {
          headers: { 'X-Requested-With': 'fetch' },
        });
        const data = await res.json().catch(() => ({ ok: false }));
        const list = (res.ok && data.ok && Array.isArray(data.models)) ? data.models : [];
        providerModelsCache.set(key, list);
        return list;
      } catch {
        return [];
      }
    }

    function readModelComboValue(selId, inpId) {
      const sel = document.getElementById(selId);
      const inp = document.getElementById(inpId);
      if (!sel) return (inp?.value || '').trim();
      if (sel.value === '__custom__') return (inp?.value || '').trim();
      return (sel.value || '').trim();
    }

    function bindModelComboSelect(sel, inp) {
      if (!sel || !inp || sel.dataset.boundCombo) return;
      sel.dataset.boundCombo = '1';
      sel.addEventListener('change', () => {
        if (sel.value === '__custom__') {
          inp.style.display = 'block';
          inp.focus();
        } else {
          inp.style.display = 'none';
          inp.value = sel.value || '';
        }
      });
    }

    async function refreshModelDropdown(projectSlug, providerSlug, sel, inp, desiredModel, emptyLabel) {
      if (!sel || !inp) return;
      bindModelComboSelect(sel, inp);
      const cleanDesired = String(desiredModel || '').trim();
      if (!providerSlug) {
        sel.innerHTML = '<option value="">' + esc(emptyLabel) + '</option><option value="__custom__">✏️ Custom model ID...</option>';
        if (cleanDesired) {
          sel.value = '__custom__';
          inp.value = cleanDesired;
          inp.style.display = 'block';
        } else {
          sel.value = '';
          inp.value = '';
          inp.style.display = 'none';
        }
        return;
      }
      sel.innerHTML = '<option value="">Loading models for ' + esc(providerSlug) + '...</option>';
      const models = await fetchProviderModels(projectSlug, providerSlug);
      const opts = ['<option value="">' + esc(emptyLabel) + '</option>'];
      let matched = false;
      for (const m of models) {
        const isSel = cleanDesired && m.id === cleanDesired;
        if (isSel) matched = true;
        opts.push('<option value="' + esc(m.id) + '"' + (isSel ? ' selected' : '') + '>' + esc(m.label || m.id) + '</option>');
      }
      opts.push('<option value="__custom__"' + (cleanDesired && !matched ? ' selected' : '') + '>✏️ Custom model ID...</option>');
      sel.innerHTML = opts.join('');
      if (cleanDesired && !matched) {
        sel.value = '__custom__';
        inp.value = cleanDesired;
        inp.style.display = 'block';
      } else {
        sel.value = matched ? cleanDesired : '';
        inp.value = matched ? cleanDesired : '';
        inp.style.display = 'none';
      }
    }

    for (const tier of ['opus', 'sonnet', 'haiku']) {
      const pSel = document.getElementById('rpp-route-' + tier + '-prov');
      if (pSel) {
        pSel.addEventListener('change', () => {
          refreshModelDropdown(
            activeProvidersProjectSlug,
            pSel.value,
            document.getElementById('rpp-route-' + tier + '-model-sel'),
            document.getElementById('rpp-route-' + tier + '-model'),
            '',
            '— pass through requested model —'
          );
        });
      }
    }
    async function loadRpProviders(slug) {
      const res = await fetch('/api/projects/' + encodeURIComponent(slug) + '/providers', { headers: { 'X-Requested-With': 'fetch' } });
      const data = await res.json().catch(() => ({ ok: false }));
      if (!res.ok || !data.ok) {
        setRppStatus('err', data.error || 'Failed to load providers');
        return;
      }
      activeProvidersCache = Array.isArray(data.providers) ? data.providers : [];
      renderRpProvidersList(activeProvidersCache, data.routes || {});
    }
    async function openRpProvidersModal(slug) {
      if (!rpProvidersModal) return;
      activeProvidersProjectSlug = slug;
      if (rppTitle) rppTitle.textContent = '🔑 Project API Keys & 3-Tier Defaults — ' + slug;
      setRppStatus('', '');
      if (rppAddForm) rppAddForm.reset();
      if (rppPreset) rppPreset.value = 'anthropic';
      applyRppPreset('anthropic');
      if (rppList) rppList.innerHTML = '<div style="color:#8b949e;font-size:12px">Loading providers...</div>';
      rpProvidersModal.classList.add('open');
      await loadRpProviders(slug);
    }
    if (rpProvidersModal) {
      rpProvidersModal.addEventListener('click', (e) => { if (e.target === rpProvidersModal) rpProvidersModal.classList.remove('open'); });
    }
    if (rppList) {
      rppList.addEventListener('click', async (e) => {
        const editBtn = e.target.closest('button[data-rpp-edit]');
        if (editBtn) {
          const p = activeProvidersCache.find((x) => x.provider_slug === editBtn.dataset.rppEdit);
          if (p) {
            if (rppPreset) rppPreset.value = RPP_PRESET_DEFAULTS[p.provider_slug] ? p.provider_slug : 'custom';
            if (rppSlug) rppSlug.value = p.provider_slug;
            if (rppBaseUrl) rppBaseUrl.value = p.base_url;
            if (rppAuthScheme) rppAuthScheme.value = p.auth_scheme || 'bearer';
            if (rppApiKey) { rppApiKey.value = ''; rppApiKey.focus(); }
          }
          return;
        }
        const delBtn = e.target.closest('button[data-rpp-del]');
        if (delBtn && activeProvidersProjectSlug) {
          const pSlug = delBtn.dataset.rppDel;
          if (!confirm('Remove provider "' + pSlug + '" from ' + activeProvidersProjectSlug + '?')) return;
          const res = await fetch('/api/projects/' + encodeURIComponent(activeProvidersProjectSlug) + '/providers/' + encodeURIComponent(pSlug), {
            method: 'DELETE',
            headers: { 'X-Requested-With': 'fetch' },
          });
          if (res.ok) {
            setRppStatus('ok', '✓ Removed provider ' + pSlug + '.');
            await loadRpProviders(activeProvidersProjectSlug);
            await loadFleet(true);
          }
        }
      });
    }
    if (rppAddForm) {
      rppAddForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!activeProvidersProjectSlug) return;
        if (rppAddSubmit) rppAddSubmit.disabled = true;
        setRppStatus('info', 'Saving AI Gateway provider route...');
        try {
          const res = await fetch('/api/projects/' + encodeURIComponent(activeProvidersProjectSlug) + '/providers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({
              providerSlug: (rppSlug?.value || '').trim().toLowerCase(),
              baseUrl: (rppBaseUrl?.value || '').trim(),
              authScheme: 'cf-aig-byok',
              enabled: true,
            }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            setRppStatus('err', data.error || 'Failed to save provider');
            return;
          }
          if (data.provider?.provider_slug) providerModelsCache.delete(activeProvidersProjectSlug + ':' + data.provider.provider_slug);
          setRppStatus('ok', '✓ Saved AI Gateway provider route ' + (data.provider?.provider_slug || '') + ' (BYOK keys managed in Cloudflare).');
          await loadRpProviders(activeProvidersProjectSlug);
          await loadFleet(true);
        } finally {
          if (rppAddSubmit) rppAddSubmit.disabled = false;
        }
      });
    }
    if (rppRoutesForm) {
      rppRoutesForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!activeProvidersProjectSlug) return;
        if (rppRoutesSubmit) rppRoutesSubmit.disabled = true;
        setRppStatus('info', 'Saving 3-Tier Model Assignment defaults...');
        try {
          const val = (id) => (document.getElementById(id)?.value || '').trim();
          const res = await fetch('/api/projects/' + encodeURIComponent(activeProvidersProjectSlug) + '/model-routes', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({
              routes: {
                opus: { provider_slug: val('rpp-route-opus-prov'), model_id: readModelComboValue('rpp-route-opus-model-sel', 'rpp-route-opus-model') },
                sonnet: { provider_slug: val('rpp-route-sonnet-prov'), model_id: readModelComboValue('rpp-route-sonnet-model-sel', 'rpp-route-sonnet-model') },
                haiku: { provider_slug: val('rpp-route-haiku-prov'), model_id: readModelComboValue('rpp-route-haiku-model-sel', 'rpp-route-haiku-model') },
              },
            }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            setRppStatus('err', data.error || 'Failed to save routes');
            return;
          }
          setRppStatus('ok', '✓ Saved 3-Tier Model Assignment defaults for ' + activeProvidersProjectSlug + '.');
          await loadFleet(true);
        } finally {
          if (rppRoutesSubmit) rppRoutesSubmit.disabled = false;
        }
      });
    }

    // Crew-Level Billing & 3-Tier Override Modal
    const crewBillingModal = document.getElementById('crew-billing-modal');
    const cbTitle = document.getElementById('cb-title');
    const cbStatus = document.getElementById('cb-status');
    const cbForm = document.getElementById('cb-form');
    const cbMode = document.getElementById('cb-mode');
    const cbDefaultProv = document.getElementById('cb-default-prov');
    const cbOverridesWrap = document.getElementById('cb-overrides-wrap');
    const cbSubmit = document.getElementById('cb-submit');
    const cbOpenProjBtn = document.getElementById('cb-open-proj-btn');
    let activeBillingCrewSlug = '';
    let activeBillingProjectSlug = '';
    let activeBillingProjectRoutes = {};

    function setCbStatus(kind, msg) {
      if (!cbStatus) return;
      cbStatus.className = 'nw-status' + (kind ? (' ' + kind) : '');
      cbStatus.textContent = msg || '';
    }
    function syncCbOverridesVis() {
      if (cbOverridesWrap && cbMode) {
        cbOverridesWrap.style.display = cbMode.value === 'broker' ? 'flex' : 'none';
      }
    }
    if (cbMode) cbMode.addEventListener('change', syncCbOverridesVis);
    if (cbDefaultProv) {
      cbDefaultProv.addEventListener('change', () => {
        const chosen = cbDefaultProv.value;
        for (const tier of ['opus', 'sonnet', 'haiku']) {
          const tProv = document.getElementById('cb-' + tier + '-prov');
          if (tProv) tProv.value = chosen;
          const effProv = chosen || activeBillingProjectRoutes?.[tier]?.provider_slug || '';
          refreshModelDropdown(
            activeBillingProjectSlug,
            effProv,
            document.getElementById('cb-' + tier + '-model-sel'),
            document.getElementById('cb-' + tier + '-model'),
            '',
            '— inherit Project Default —'
          );
        }
      });
    }
    for (const tier of ['opus', 'sonnet', 'haiku']) {
      const tProv = document.getElementById('cb-' + tier + '-prov');
      if (tProv) {
        tProv.addEventListener('change', () => {
          const effProv = tProv.value || activeBillingProjectRoutes?.[tier]?.provider_slug || '';
          refreshModelDropdown(
            activeBillingProjectSlug,
            effProv,
            document.getElementById('cb-' + tier + '-model-sel'),
            document.getElementById('cb-' + tier + '-model'),
            '',
            '— inherit Project Default —'
          );
        });
      }
    }
    if (cbOpenProjBtn) {
      cbOpenProjBtn.addEventListener('click', () => {
        if (crewBillingModal) crewBillingModal.classList.remove('open');
        if (activeBillingProjectSlug) openRpProvidersModal(activeBillingProjectSlug);
      });
    }
    if (crewBillingModal) {
      crewBillingModal.addEventListener('click', (e) => { if (e.target === crewBillingModal) crewBillingModal.classList.remove('open'); });
    }
    async function openCrewBillingModal(crewSlug, projectSlug) {
      if (!crewBillingModal) return;
      activeBillingCrewSlug = crewSlug;
      activeBillingProjectSlug = projectSlug;
      if (cbTitle) cbTitle.textContent = '💳 Crew Billing — ' + crewSlug;
      setCbStatus('info', 'Loading billing configuration...');
      crewBillingModal.classList.add('open');
      const res = await fetch('/api/crews/' + encodeURIComponent(crewSlug) + '/billing', { headers: { 'X-Requested-With': 'fetch' } });
      const data = await res.json().catch(() => ({ ok: false }));
      if (!res.ok || !data.ok) {
        setCbStatus('err', data.error || 'Failed to load crew billing');
        return;
      }
      setCbStatus('', '');
      const cfg = data.config || {};
      const providers = Array.isArray(data.projectProviders) ? data.projectProviders : [];
      activeBillingProjectRoutes = data.projectRoutes || {};
      if (cbMode) cbMode.value = cfg.mode === 'broker' ? 'broker' : 'claude-sub';
      const sameProv = cfg.opus_provider && cfg.opus_provider === cfg.sonnet_provider && cfg.opus_provider === cfg.haiku_provider
        ? cfg.opus_provider
        : '';
      populateProviderSelect(cbDefaultProv, providers, sameProv, '— inherit Project Default / custom per tier —');
      populateProviderSelect(document.getElementById('cb-opus-prov'), providers, cfg.opus_provider || '', '— inherit Project Default —');
      populateProviderSelect(document.getElementById('cb-sonnet-prov'), providers, cfg.sonnet_provider || '', '— inherit Project Default —');
      populateProviderSelect(document.getElementById('cb-haiku-prov'), providers, cfg.haiku_provider || '', '— inherit Project Default —');
      for (const tier of ['opus', 'sonnet', 'haiku']) {
        const effProv = cfg[tier + '_provider'] || activeBillingProjectRoutes?.[tier]?.provider_slug || '';
        refreshModelDropdown(
          activeBillingProjectSlug,
          effProv,
          document.getElementById('cb-' + tier + '-model-sel'),
          document.getElementById('cb-' + tier + '-model'),
          cfg[tier + '_model'] || '',
          '— inherit Project Default —'
        );
      }
      syncCbOverridesVis();
    }
    if (cbForm) {
      cbForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!activeBillingCrewSlug) return;
        if (cbSubmit) cbSubmit.disabled = true;
        setCbStatus('info', 'Saving billing config & syncing to ' + activeBillingCrewSlug + '...');
        try {
          const val = (id) => (document.getElementById(id)?.value || '').trim();
          const res = await fetch('/api/crews/' + encodeURIComponent(activeBillingCrewSlug) + '/billing', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
            body: JSON.stringify({
              mode: cbMode?.value || 'claude-sub',
              opus_provider: val('cb-opus-prov'),
              opus_model: readModelComboValue('cb-opus-model-sel', 'cb-opus-model'),
              sonnet_provider: val('cb-sonnet-prov'),
              sonnet_model: readModelComboValue('cb-sonnet-model-sel', 'cb-sonnet-model'),
              haiku_provider: val('cb-haiku-prov'),
              haiku_model: readModelComboValue('cb-haiku-model-sel', 'cb-haiku-model'),
              syncNow: true,
            }),
          });
          const data = await res.json().catch(() => ({ ok: false }));
          if (!res.ok || !data.ok) {
            setCbStatus('err', data.error || 'Failed to save crew billing');
            return;
          }
          if (data.sync && data.sync.ok) {
            const modeLabel = data.config?.mode === 'broker' ? 'Project API Keys (AI Gateway BYOK)' : 'Claude Sub (OAuth)';
            setCbStatus('ok', '✓ Synced ' + modeLabel + ' mode to ' + activeBillingCrewSlug + '. Run /exit + Resume Session to apply to an active Claude session.');
          } else {
            setCbStatus('info', 'Saved in D1 (Crew offline or not yet updated: ' + (data.sync?.error || 'pending') + ').');
          }
          await loadFleet(true);
        } finally {
          if (cbSubmit) cbSubmit.disabled = false;
        }
      });
    }

    const monitorModalEl = document.getElementById('monitor-modal');
    const monitorModalTitleEl = document.getElementById('monitor-modal-title');
    const monitorModalTabLinkEl = document.getElementById('monitor-modal-tab-link');
    const monitorModalFrameEl = document.getElementById('monitor-modal-frame');
    const monitorModalCloseBtn = document.getElementById('monitor-modal-close');

    function openMonitorModal(standaloneUrl, title) {
      if (!monitorModalEl || !monitorModalFrameEl) return;
      hideTip();
      const cleanUrl = String(standaloneUrl || '/monitor');
      const embedUrl = cleanUrl + (cleanUrl.includes('?') ? '&' : '?') + 'embed=1';
      if (monitorModalTitleEl) monitorModalTitleEl.textContent = title || '💬 Monitor';
      if (monitorModalTabLinkEl) monitorModalTabLinkEl.href = cleanUrl;
      monitorModalFrameEl.src = embedUrl;
      monitorModalEl.classList.add('open');
    }

    function closeMonitorModal() {
      if (!monitorModalEl || !monitorModalEl.classList.contains('open')) return;
      monitorModalEl.classList.remove('open');
      if (monitorModalFrameEl) monitorModalFrameEl.src = 'about:blank';
      loadFleet();
    }

    if (monitorModalCloseBtn) {
      monitorModalCloseBtn.addEventListener('click', closeMonitorModal);
    }
    if (monitorModalEl) {
      monitorModalEl.addEventListener('click', (e) => {
        if (e.target === monitorModalEl) closeMonitorModal();
      });
    }
    document.addEventListener('click', (e) => {
      const link = e.target && e.target.closest ? e.target.closest('a[data-open-monitor-modal]') : null;
      if (!link) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      openMonitorModal(link.getAttribute('href'), link.dataset.modalTitle || link.textContent.trim());
    });
    window.addEventListener('message', (e) => {
      if (e.origin !== window.location.origin || !e.data || typeof e.data !== 'object') return;
      if (e.data.type === 'close-monitor-modal') {
        closeMonitorModal();
      } else if (e.data.type === 'monitor-modal-nav') {
        if (monitorModalTitleEl && e.data.title) monitorModalTitleEl.textContent = String(e.data.title);
        if (monitorModalTabLinkEl && e.data.url) monitorModalTabLinkEl.href = String(e.data.url);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (monitorModalEl && monitorModalEl.classList.contains('open')) closeMonitorModal();
        if (quickProjModal && quickProjModal.classList.contains('open')) quickProjModal.classList.remove('open');
        if (docPreviewModal && docPreviewModal.classList.contains('open')) closeDocPreview();
        if (newWorkerModal && newWorkerModal.classList.contains('open')) newWorkerModal.classList.remove('open');
        if (dashNewProjModal && dashNewProjModal.classList.contains('open')) dashNewProjModal.classList.remove('open');
        if (newSuperModal && newSuperModal.classList.contains('open')) newSuperModal.classList.remove('open');
        if (worksHelpModal && worksHelpModal.classList.contains('open')) worksHelpModal.classList.remove('open');
        if (rpEditModal && rpEditModal.classList.contains('open')) rpEditModal.classList.remove('open');
        if (rpSupersModal && rpSupersModal.classList.contains('open')) rpSupersModal.classList.remove('open');
        if (guidebooksModal && guidebooksModal.classList.contains('open')) guidebooksModal.classList.remove('open');
      }
    });

    const guidebooksModal = document.getElementById('guidebooks-modal');
    const guidebooksPillBtn = document.getElementById('guidebooks-pill-btn');
    const gbEndpointUrlEl = document.getElementById('gb-endpoint-url');
    const gbTokenBadgeEl = document.getElementById('gb-token-badge');
    const gbCopyUrlBtn = document.getElementById('gb-copy-url-btn');
    const gbTemplatesListEl = document.getElementById('gb-templates-list');
    const gbRefreshBtn = document.getElementById('gb-refresh-btn');

    async function loadGuidebooksModal(forceFresh) {
      if (!gbTemplatesListEl) return;
      gbTemplatesListEl.innerHTML = '<div style="padding:12px;color:#8b949e;font-size:12px">Loading guidebook templates...</div>';
      try {
        const res = await fetch('/api/guidebooks' + (forceFresh ? '?fresh=1' : ''), { headers: { Accept: 'application/json' } });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        if (gbEndpointUrlEl) gbEndpointUrlEl.textContent = data.endpointUrl || '';
        if (gbTokenBadgeEl) {
          gbTokenBadgeEl.textContent = data.tokenConfigured ? '🔑 Bearer token live' : '⚠️ Token unset';
          gbTokenBadgeEl.style.color = data.tokenConfigured ? '#86efac' : '#fde047';
        }
        const gbOrgRefBarEl = document.getElementById('gb-org-ref-bar');
        if (gbOrgRefBarEl) {
          if (data.orgGuidebooks && data.orgGuidebooks.configured) {
            const orgSlugs = Array.isArray(data.orgGuidebooks.slugs) ? data.orgGuidebooks.slugs : [];
            gbOrgRefBarEl.innerHTML = '<strong>Org Reference (RO):</strong> <a href="' + esc(data.orgGuidebooks.repoUrl || '#') + '" target="_blank" rel="noopener noreferrer" style="color:#79c0ff">' + esc(data.orgGuidebooks.repo || '') + '</a>'
              + (orgSlugs.length ? (' · ' + orgSlugs.map((s) => '<code>' + esc(s) + '</code>').join(' ')) : ' · (no templates yet)');
            gbOrgRefBarEl.style.display = 'flex';
          } else {
            gbOrgRefBarEl.style.display = 'none';
          }
        }
        const tpls = Array.isArray(data.templates) ? data.templates : [];
        if (tpls.length === 0) {
          const worksSlugs = Array.isArray(data.worksGuidebookSlugs) ? data.worksGuidebookSlugs : [];
          if (worksSlugs.length > 0) {
            gbTemplatesListEl.innerHTML = worksSlugs.map((s) => (
              '<div style="padding:8px 12px;border-radius:8px;background:#0d1117;border:1px solid #30363d;display:flex;justify-content:space-between;align-items:center">'
                + '<code style="font-size:12px;color:#79c0ff">' + esc(s) + '.md</code>'
                + (data.worksGuidebooksRepoUrl ? '<a class="btn" href="' + esc(data.worksGuidebooksRepoUrl + '/blob/main/' + encodeURIComponent(s) + '.md') + '" target="_blank" rel="noopener noreferrer" style="padding:2px 8px;font-size:11px">GitHub ↗</a>' : '')
              + '</div>'
            )).join('');
            return;
          }
          gbTemplatesListEl.innerHTML = '<div style="padding:14px;border:1px dashed #30363d;border-radius:8px;color:#8b949e;font-size:12px;text-align:center">No Works guidebook templates yet. Author templates in <code>cc-dispatch-guidebooks</code> via a Commissioner (<code>upsert_works_guidebook</code>) or <code>cc-super-guidebook</code>.</div>';
          return;
        }
        gbTemplatesListEl.innerHTML = tpls.map((t) => {
          const secs = Array.isArray(t.itemSections) && t.itemSections.length ? t.itemSections : (Array.isArray(t.sections) ? t.sections : []);
          const secChips = secs.map((s) => '<span style="font-size:10.5px;padding:1px 6px;border-radius:999px;background:#21262d;border:1px solid #30363d;color:#c9d1d9">' + esc(s) + '</span>').join('');
          return '<div style="padding:10px 12px;border-radius:8px;background:#0d1117;border:1px solid #30363d;display:flex;flex-direction:column;gap:5px">'
            + '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">'
              + '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">'
                + '<strong style="font-size:13px;color:#e6edf3">' + esc(t.title || t.slug) + '</strong>'
                + '<code style="font-size:11px;color:#79c0ff">' + esc(t.slug) + '</code>'
              + '</div>'
              + '<span style="font-size:11px;color:#8b949e">Arch: ' + esc(t.architectures || 'none') + '</span>'
            + '</div>'
            + (t.summary ? '<div style="font-size:12px;color:#c9d1d9">' + esc(t.summary) + '</div>' : '')
            + (secChips ? '<div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:2px">' + secChips + '</div>' : '')
          + '</div>';
        }).join('');
      } catch (err) {
        gbTemplatesListEl.innerHTML = '<div style="padding:12px;color:#fca5a5;font-size:12px">Failed to load guidebook templates: ' + esc(err && err.message ? err.message : String(err)) + '</div>';
      }
    }

    if (guidebooksPillBtn && guidebooksModal) {
      guidebooksPillBtn.addEventListener('click', () => {
        guidebooksModal.classList.add('open');
        loadGuidebooksModal(false);
      });
      guidebooksModal.addEventListener('click', (e) => { if (e.target === guidebooksModal) guidebooksModal.classList.remove('open'); });
    }
    if (gbRefreshBtn) gbRefreshBtn.addEventListener('click', () => loadGuidebooksModal(true));
    if (gbCopyUrlBtn && gbEndpointUrlEl) {
      gbCopyUrlBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(gbEndpointUrlEl.textContent || '');
          const orig = gbCopyUrlBtn.textContent;
          gbCopyUrlBtn.textContent = '✓ Copied';
          setTimeout(() => { gbCopyUrlBtn.textContent = orig; }, 1400);
        } catch {}
      });
    }

    if (pauseRefreshBtn) {
      pauseRefreshBtn.addEventListener('click', () => {
        refreshPaused = !refreshPaused;
        updatePauseRefreshUi();
        if (refreshPaused) {
          if (pollTimer) clearTimeout(pollTimer);
        } else {
          loadFleet(false);
        }
      });
    }
    refreshBtn.addEventListener('click', () => loadFleet(true));
    if (autoEl) autoEl.addEventListener('change', scheduleNextPoll);

    setInterval(tickClocks, 1000);
    loadFleet(false);
  </script>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse({ ok: true, service: 'cc-dispatch', d1: Boolean(env.DB), retentionDays: RETENTION_DAYS });
    }

    // Remote StreamableHTTP MCP server for Voice Stand-Up clients (Gemini Connected Apps, Claude, ChatGPT).
    // Safe behind a path-scoped Cloudflare Access Bypass on /mcp/project with "No authentication" because
    // every tool call validates a 128-bit random `su_...` token in D1 `standup_sessions` and strictly pins access to `projects/<bound-project>/`.
    if (url.pathname === '/mcp/project' || url.pathname === '/mcp/project/') {
      return handleStandupMcpRequest(request, env);
    }

    // Per-Stand-Up unique capability URL for posting/reposting docs directly to the bound Project
    // (safe for a path-scoped Cloudflare Access Bypass on /api/standup/ingest/* — ignores CF Access
    // headers and strictly validates the unique token against D1 standup_sessions, pinning all files
    // inside projects/<session.project_slug>/ and preserving prior docs as <stem>.rN.md).
    const standupIngestMatch = url.pathname.match(/^\/api\/standup\/ingest\/([A-Za-z0-9_-]{8,96})$/);
    if (standupIngestMatch && request.method === 'POST') {
      try {
        const rawText = await request.text();
        const result = await ingestStandupDocsForSession(
          env,
          standupIngestMatch[1],
          rawText,
          request.headers.get('content-type') || '',
          { source: 'standup-webhook' }
        );
        return jsonResponse(result, 201);
      } catch (err) {
        const status = err && typeof err.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    // Bearer-only Subscription Send-Slot Ticket Server (/api/sub-ticket/:crewSlug/reserve).
    // Safe behind a path-scoped Cloudflare Access Bypass on /api/sub-ticket/* — ignores CF Access
    // headers and strictly requires the Crew's deterministic per-crew MCP_BEARER_TOKEN.
    const subTicketMatch = url.pathname.match(/^\/api\/sub-ticket\/([a-z0-9][a-z0-9-]{0,62})\/reserve$/);
    if (subTicketMatch && request.method === 'POST') {
      if (!env.DB || !env.MCP_BASE_SECRET) {
        return jsonResponse({ ok: false, error: 'Subscription ticket server not configured.' }, 503);
      }
      const cleanCrew = subTicketMatch[1];
      const authHeader = request.headers.get('Authorization') || '';
      const bearerTok = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const expectedTok = await deriveWorkerToken(env.MCP_BASE_SECRET, cleanCrew);
      if (!bearerTok || !(await timingSafeEqualStr(bearerTok, expectedTok))) {
        return jsonResponse({ ok: false, error: 'Unauthorized: invalid crew ticket token.' }, 401);
      }
      let body = {};
      try { body = await parseJsonRequest(request); } catch {}
      const rawAccountKey = String(body.accountKey || body.account_key || 'sub:default').trim().toLowerCase();
      const isApiBucket = rawAccountKey.startsWith('api:');
      const apiGapSec = Number.isFinite(Number(env.API_TICKET_GAP_SEC)) ? Number(env.API_TICKET_GAP_SEC) : 2;
      const minGapSec = Number.isFinite(Number(body.minGapSec))
        ? Number(body.minGapSec)
        : (isApiBucket ? apiGapSec : Number(env.SUB_TICKET_MIN_GAP_SEC || 20));
      const maxGapSec = Number.isFinite(Number(body.maxGapSec))
        ? Number(body.maxGapSec)
        : (isApiBucket ? minGapSec : Number(env.SUB_TICKET_MAX_GAP_SEC || 120));
      const ticket = await reserveSubSendSlot(env.DB, {
        accountKey: rawAccountKey,
        crewSlug: cleanCrew,
        minGapSec,
        maxGapSec,
      });
      return jsonResponse(ticket, ticket.ok ? 200 : 503);
    }

    // Bearer-only Anthropic-compatible LLM Broker Proxy for Crews (/api/llm/:crewSlug/*).
    // Safe behind a path-scoped Cloudflare Access Bypass on /api/llm/* — ignores CF Access headers
    // and strictly requires the Crew's deterministic per-crew MCP_BEARER_TOKEN.
    const llmProxyMatch = url.pathname.match(/^\/api\/llm\/([a-z0-9][a-z0-9-]{0,62})(\/.*)$/);
    if (llmProxyMatch) {
      return handleCrewLlmBrokerProxy(request, env, llmProxyMatch[1], llmProxyMatch[2] + (url.search || ''));
    }

    // Public-facing Bearer-token-only Guidebook Templates Store for Roadwork Crews.
    // Safe behind a path-scoped Cloudflare Access Bypass on /api/guidebook-templates and
    // /api/guidebook-templates/* — ignores CF Access headers, strictly requires GUIDEBOOK_TEMPLATES_TOKEN,
    // and serves ONLY validated membrane-pure templates from super-docs/guidebooks/<kebab-slug>.md.
    if ((url.pathname === '/api/guidebook-templates' || url.pathname === '/api/guidebook-templates/') && request.method === 'GET') {
      if (!String(env.GUIDEBOOK_TEMPLATES_TOKEN || '').trim()) {
        return jsonResponse({ ok: false, error: 'GUIDEBOOK_TEMPLATES_TOKEN is not configured' }, 503);
      }
      if (!(await isValidGuidebookTemplatesBearer(request, env))) {
        return new Response(JSON.stringify({ ok: false, error: 'Forbidden: Valid guidebook-templates Bearer token required.' }), {
          status: 403,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'WWW-Authenticate': 'Bearer realm="guidebook-templates"',
            ...SECURITY_HEADERS,
          },
        });
      }
      try {
        const q = url.searchParams.get('q') || url.searchParams.get('query') || '';
        const arch = url.searchParams.get('arch') || '';
        const section = url.searchParams.get('section') || '';
        const rawSlugs = url.searchParams.get('slug') || url.searchParams.get('name') || '';
        const slugs = rawSlugs ? rawSlugs.split(',').map((s) => s.trim()).filter(Boolean) : [];
        const fmt = (url.searchParams.get('format') || '').trim().toLowerCase();
        const includeContent = url.searchParams.get('include_content') === '1' || fmt === 'sync';
        const forceFresh = url.searchParams.get('fresh') === '1';
        const baseUrl = `${url.protocol}//${url.host}`;
        const result = await listGuidebookTemplates(env, {
          query: q,
          arch,
          section,
          slugs,
          includeContent,
          forceFresh,
          baseUrl,
        });
        if (!result.ok) {
          return jsonResponse({ ok: false, error: result.error || 'Guidebook templates store unavailable.' }, 503);
        }
        const ifNoneMatch = (request.headers.get('If-None-Match') || '').trim();
        if (ifNoneMatch && result.etag && ifNoneMatch === result.etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: result.etag,
              ...SECURITY_HEADERS,
            },
          });
        }
        return new Response(JSON.stringify({
          ok: true,
          count: result.count,
          etag: result.etag,
          templates: result.templates,
        }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            ETag: result.etag,
            ...SECURITY_HEADERS,
          },
        });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 502);
      }
    }

    const gbTemplateMatch = url.pathname.match(/^\/api\/guidebook-templates\/([^/]+)$/);
    if (gbTemplateMatch && request.method === 'GET') {
      if (!String(env.GUIDEBOOK_TEMPLATES_TOKEN || '').trim()) {
        return jsonResponse({ ok: false, error: 'GUIDEBOOK_TEMPLATES_TOKEN is not configured' }, 503);
      }
      if (!(await isValidGuidebookTemplatesBearer(request, env))) {
        return new Response(JSON.stringify({ ok: false, error: 'Forbidden: Valid guidebook-templates Bearer token required.' }), {
          status: 403,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'WWW-Authenticate': 'Bearer realm="guidebook-templates"',
            ...SECURITY_HEADERS,
          },
        });
      }
      try {
        const slug = decodeURIComponent(gbTemplateMatch[1]);
        const forceFresh = url.searchParams.get('fresh') === '1';
        const tpl = await getGuidebookTemplate(env, slug, { forceFresh });
        if (!tpl) {
          return jsonResponse({ ok: false, error: `Guidebook template "${slug}" not found.` }, 404);
        }
        const etag = `"gb-${tpl.slug}-${tpl.sha || 'v1'}"`;
        const ifNoneMatch = (request.headers.get('If-None-Match') || '').trim();
        if (ifNoneMatch && ifNoneMatch === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              'X-Template-Name': tpl.slug,
              ...SECURITY_HEADERS,
            },
          });
        }
        const fmt = (url.searchParams.get('format') || '').trim().toLowerCase();
        const accept = (request.headers.get('Accept') || '').toLowerCase();
        const wantsRaw = fmt === 'raw' || fmt === 'md' || fmt === 'markdown'
          || ((accept.includes('text/markdown') || accept.includes('text/plain')) && !accept.includes('application/json'));
        if (wantsRaw) {
          return new Response(tpl.content, {
            status: 200,
            headers: {
              'Content-Type': 'text/markdown; charset=utf-8',
              ETag: etag,
              'X-Template-Name': tpl.slug,
              'X-Template-Sha': tpl.sha || '',
              ...SECURITY_HEADERS,
            },
          });
        }
        return new Response(JSON.stringify({ ok: true, ...tpl }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            ETag: etag,
            ...SECURITY_HEADERS,
          },
        });
      } catch (err) {
        const status = err && typeof err.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 502;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    if (!isAuthorizedRequest(request, env)) {
      return jsonResponse({
        ok: false,
        error: 'Forbidden: Cloudflare Access or Bearer token authentication required.',
      }, 403);
    }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return new Response(renderDashboardHtml(env), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS,
        },
      });
    }

    if (request.method === 'GET' && (url.pathname === '/standup-constitution' || url.pathname === '/commissioner-constitution')) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const isDownload = url.searchParams.get('download') === '1';
      return new Response(STANDUP_CONSTITUTION_MD, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `${isDownload ? 'attachment' : 'inline'}; filename="standup-constitution.md"`,
          'Cache-Control': 'no-store',
          ...SECURITY_HEADERS,
        },
      });
    }

    if (request.method === 'GET' && (url.pathname === '/import' || url.pathname === '/standup-import')) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return new Response(renderStandupImportHtml(env), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS,
        },
      });
    }

    if (request.method === 'GET' && (url.pathname === '/suggestion-box' || url.pathname === '/ideas')) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return new Response(renderSuggestionBoxHtml(env), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS,
        },
      });
    }

    if (request.method === 'GET' && (url.pathname === '/monitor' || url.pathname === '/monitor/')) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return new Response(renderMonitorPickerHtml(env), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...FRAMEABLE_SECURITY_HEADERS,
        },
      });
    }

    const monitorProjectMatch = url.pathname.match(/^\/monitor\/([a-z0-9][a-z0-9-]{0,62})\/?$/);
    if (request.method === 'GET' && monitorProjectMatch) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return new Response(renderProjectMonitorHtml(env, { projectSlug: monitorProjectMatch[1] }), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...FRAMEABLE_SECURITY_HEADERS,
        },
      });
    }

    const chatCrewMatch = url.pathname.match(/^\/chat\/([a-z0-9][a-z0-9-]{0,62})\/?$/);
    if (request.method === 'GET' && chatCrewMatch) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return new Response(renderUnassignedChatHtml(env, { crewSlug: chatCrewMatch[1] }), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          ...FRAMEABLE_SECURITY_HEADERS,
        },
      });
    }

    // Public-internet write-only Suggestion Box webhook (safe for a path-scoped Cloudflare Access Bypass —
    // ignores CF Access headers and strictly requires IDEAS_INGEST_TOKEN or ORDERBOOK_INGEST_TOKEN).
    if (url.pathname === '/api/ideas/ingest' && request.method === 'POST') {
      if (!String(env.IDEAS_INGEST_TOKEN || env.ORDERBOOK_INGEST_TOKEN || '').trim()) {
        return jsonResponse({ ok: false, error: 'ORDERBOOK_INGEST_TOKEN (or IDEAS_INGEST_TOKEN) is not configured' }, 503);
      }
      if (!(await isValidIdeasIngestBearer(request, env))) {
        return jsonResponse({ ok: false, error: 'Forbidden: Valid ingest Bearer token required.' }, 403);
      }
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook/Ideas backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const res = await hub.createIdea({ ...body, source: body.source || 'webhook' });
        return jsonResponse({ ok: true, ...res }, res.created ? 201 : 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (url.pathname === '/api/guidebooks' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const forceFresh = url.searchParams.get('fresh') === '1';
      const baseUrl = `${url.protocol}//${url.host}`;
      const [result, worksList, orgGuidebooks] = await Promise.all([
        listGuidebookTemplates(env, {
          query: url.searchParams.get('q') || '',
          arch: url.searchParams.get('arch') || '',
          section: url.searchParams.get('section') || '',
          forceFresh,
          baseUrl,
        }),
        listOrgGuidebookTemplateSlugs(env).catch(() => ({ repoUrl: '', slugs: [] })),
        listOrgReferenceGuidebooks(env).catch(() => ({ configured: false, repo: '', repoUrl: '', slugs: [] })),
      ]);
      return jsonResponse({
        ok: true,
        enabled: result.enabled || Boolean(worksList?.repoUrl),
        tokenConfigured: Boolean(String(env.GUIDEBOOK_TEMPLATES_TOKEN || '').trim()),
        endpointUrl: `${baseUrl}/api/guidebook-templates`,
        worksGuidebooksRepoUrl: worksList?.repoUrl || '',
        worksGuidebookSlugs: Array.isArray(worksList?.slugs) ? worksList.slugs : [],
        orgGuidebooks,
        count: Math.max(result.count || 0, Array.isArray(worksList?.slugs) ? worksList.slugs.length : 0),
        etag: result.etag,
        templates: result.templates,
        error: result.error || '',
      });
    }

    if (url.pathname === '/api/ideas' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook/Ideas backend configured (D1 or Hippocampus)' }, 503);
      const res = await hub.listIdeas({
        status: url.searchParams.get('status') || 'inbox',
        limit: url.searchParams.get('limit') || '100',
      });
      return jsonResponse({ ok: true, ...res });
    }

    if (url.pathname === '/api/ideas' && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook/Ideas backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const res = await hub.createIdea({ ...body, source: body.source || auth.actor });
        return jsonResponse({ ok: true, ...res }, res.created ? 201 : 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const ideaRouteMatch = url.pathname.match(/^\/api\/ideas\/([a-zA-Z0-9_-]{4,64})\/route$/);
    if (ideaRouteMatch && request.method === 'POST') {
      const ideaId = ideaRouteMatch[1];
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook/Ideas backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const res = await hub.routeIdeaToWorkOrder(ideaId, {
          workerSlug: body.worker_slug || body.workerSlug || '',
          priority: body.priority,
          title: body.title,
          notes: body.notes,
          author: body.author || auth.actor,
        });
        if (!res) return jsonResponse({ ok: false, error: 'Idea not found' }, 404);
        return jsonResponse({ ok: true, ...res }, 201);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (url.pathname === '/api/projects' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const includeArchived = url.searchParams.get('include_archived') === '1';
      const projects = await buildMergedRoadProjects(env, { includeArchived });
      return jsonResponse({ ok: true, count: projects.length, projects });
    }

    if (url.pathname === '/api/projects' && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const slug = String(body.slug || body.project_slug || body.projectSlug || '').trim().toLowerCase();
        const check = await checkProjectSlugAvailability(env, slug);
        if (!check.available) {
          const code = VALID_SLUG_RE.test(slug) ? 409 : 400;
          return jsonResponse({ ok: false, error: check.reason || 'Road Project slug unavailable' }, code);
        }
        const project = await upsertRoadProject(env.DB, {
          slug,
          name: body.name || slug,
          brief: body.brief || body.notes || body.title || '',
          status: body.status || 'briefing',
          actor: auth.actor || 'operator',
        });
        return jsonResponse({ ok: true, project }, 201);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const projectPatchMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})$/);
    if (projectPatchMatch && request.method === 'PATCH') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        let updated = await updateRoadProject(env.DB, projectPatchMatch[1], body);
        if (!updated) {
          // If project originated from super-docs before being stored in road_projects, upsert it first
          const merged = await buildMergedRoadProjects(env).catch(() => []);
          const known = merged.find((p) => p.slug === projectPatchMatch[1]);
          if (known) {
            await upsertRoadProject(env.DB, {
              slug: projectPatchMatch[1],
              name: known.name || projectPatchMatch[1],
              brief: known.brief || '',
              status: known.status || 'active',
              superDocsReady: Boolean(known.super_docs_ready),
              actor: auth.actor || 'operator',
            });
            updated = await updateRoadProject(env.DB, projectPatchMatch[1], body);
          }
        }
        if (!updated) return jsonResponse({ ok: false, error: 'Road Project not found' }, 404);
        return jsonResponse({ ok: true, project: updated });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const projectPlanesMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/planes$/);
    if (projectPlanesMatch && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const projectSlug = projectPlanesMatch[1];
      const geomDoc = await getProjectDocContent(env, projectSlug, 'geometry.md', {
        forceFresh: url.searchParams.get('refresh') === '1',
      });
      if (!geomDoc || !geomDoc.content) {
        return jsonResponse({ ok: true, project_slug: projectSlug, hasGeometry: false, planes: [] });
      }
      const crewMap = env.DB ? await getCrewProjectMap(env.DB).catch(() => ({})) : {};
      const planes = parseGeometryPlanes(geomDoc.content).map((p) => ({
        ...p,
        alreadyProvisioned: Boolean(crewMap[p.slug]),
      }));
      return jsonResponse({
        ok: true,
        project_slug: projectSlug,
        hasGeometry: true,
        htmlUrl: geomDoc.htmlUrl || '',
        planes,
      });
    }

    const projectSuperPatchMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/supers\/([A-Za-z0-9_-]{4,80})$/);
    if (projectSuperPatchMatch && request.method === 'PATCH') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const nextStatus = String(body.status || '').trim().toLowerCase();
        if (nextStatus !== 'active' && nextStatus !== 'ended') {
          return jsonResponse({ ok: false, error: 'status must be "active" or "ended"' }, 400);
        }
        const updated = await updateProjectSuperStatus(env.DB, projectSuperPatchMatch[2], nextStatus);
        if (!updated || updated.project_slug !== projectSuperPatchMatch[1]) {
          return jsonResponse({ ok: false, error: 'Super not found on this Road Project' }, 404);
        }
        return jsonResponse({ ok: true, super: updated });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const projectSupersMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/supers$/);
    if (projectSupersMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const projectSlug = projectSupersMatch[1];
        const body = await parseJsonRequest(request);
        let project = await getRoadProject(env.DB, projectSlug);
        if (!project) {
          // Auto-sync if it already exists in super-docs / standup_sessions
          const merged = await buildMergedRoadProjects(env).catch(() => []);
          const known = merged.find((p) => p.slug === projectSlug);
          if (known) {
            project = await upsertRoadProject(env.DB, {
              slug: projectSlug,
              name: known.name || projectSlug,
              brief: known.brief || '',
              status: 'active',
              superDocsReady: Boolean(known.super_docs_ready),
              actor: auth.actor || 'operator',
            });
          } else {
            return jsonResponse({
              ok: false,
              error: `Road Project "${projectSlug}" not found. Create one via + Project or 🏛️ + Commissioner first.`,
            }, 404);
          }
        }
        const sup = await registerProjectSuper(env.DB, {
          projectSlug,
          crewSlug: body.crewSlug || body.crew_slug || '',
          label: body.label || '',
          machine: body.machine || 'same',
          actor: auth.actor || 'operator',
        });
        const refreshed = await getRoadProject(env.DB, projectSlug);
        return jsonResponse({ ok: true, project: refreshed, super: sup }, 201);
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    // Road Project Repo Pool (Encrypted FGT Vault) + Crew Target/Reference Seats
    const projectTargetOrgMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/target-org$/);
    if (projectTargetOrgMatch && (request.method === 'PUT' || request.method === 'POST')) {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const updated = await updateProjectTargetOrg(env.DB, resolveRepoVaultSecret(env), {
          projectSlug: projectTargetOrgMatch[1],
          targetGhOrg: body.targetGhOrg ?? body.target_gh_org ?? '',
          targetGhToken: body.targetGhToken ?? body.target_gh_token ?? '',
          clearTargetGhToken: body.clearTargetGhToken === true,
        });
        return jsonResponse({ ok: true, project: updated });
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    const projectTargetOrgReposMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/target-org-repos$/);
    if (projectTargetOrgReposMatch && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const projectSlug = projectTargetOrgReposMatch[1];
      const opsOrg = resolveGitHubOwner(env);
      const proj = await getRoadProject(env.DB, projectSlug, { includeEncrypted: true }).catch(() => null);
      const targetOrg = String(proj?.target_gh_org || '').trim() || opsOrg;
      const isSeparateOrg = Boolean(proj?.target_gh_org && opsOrg && proj.target_gh_org.toLowerCase() !== opsOrg.toLowerCase());
      let tokenOverride = '';
      if (proj?._targetGhTokenEnc && resolveRepoVaultSecret(env)) {
        try {
          tokenOverride = await decryptVaultToken(resolveRepoVaultSecret(env), proj._targetGhTokenEnc);
        } catch {}
      }
      const listed = await listGitHubOrgRepos(env, {
        orgName: targetOrg,
        tokenOverride: isSeparateOrg ? tokenOverride : (tokenOverride || env.GITHUB_ADMIN_TOKEN || ''),
      });
      return jsonResponse({
        ok: true,
        project_slug: projectSlug,
        opsOrg,
        targetOrg,
        isSeparateOrg,
        hasTargetGhToken: Boolean(proj?.hasTargetGhToken),
        listOk: listed.ok,
        listError: listed.ok ? '' : (listed.error || ''),
        repos: listed.repos || [],
      });
    }

    const projectReposMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/repos$/);
    if (projectReposMatch && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const projectSlug = projectReposMatch[1];
      const [repos, proj] = await Promise.all([
        listProjectRepos(env.DB, projectSlug),
        getRoadProject(env.DB, projectSlug).catch(() => null),
      ]);
      const opsOrg = resolveGitHubOwner(env);
      const targetOrg = String(proj?.target_gh_org || '').trim() || opsOrg;
      return jsonResponse({
        ok: true,
        project_slug: projectSlug,
        vaultReady: Boolean(resolveRepoVaultSecret(env)),
        githubOwner: targetOrg,
        opsOrg,
        targetOrg,
        hasTargetGhToken: Boolean(proj?.hasTargetGhToken),
        githubAutoCreateEnabled: Boolean(proj?.hasTargetGhToken || hasGitHubAdminToken(env)),
        repos,
      });
    }

    if (projectReposMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const projectSlug = projectReposMatch[1];
        const body = await parseJsonRequest(request);
        const proj = await getRoadProject(env.DB, projectSlug, { includeEncrypted: true }).catch(() => null);
        const opsOrg = resolveGitHubOwner(env);
        const defaultOwner = String(proj?.target_gh_org || '').trim() || opsOrg;
        const parsed = parseGitHubRepoInput(body.repo || body.fullName || body.url || body.repoName || '', defaultOwner);
        if (!parsed) {
          return jsonResponse({ ok: false, error: 'Enter a valid GitHub repository (owner/repo or https://github.com/owner/repo).' }, 400);
        }
        if (isGuidebooksTemplateRepoName(parsed.repoName)) {
          return jsonResponse({
            ok: false,
            error: `"${parsed.fullName}" is a Works organizational guidebook template store (starting points only) and cannot be attached directly to a Project or Atlas. Crews copy and tailor templates into their own roadwork/guidebooks/ via /roadwork-guidebook.`,
          }, 400);
        }
        let targetOrgToken = '';
        if (proj?._targetGhTokenEnc && resolveRepoVaultSecret(env) && proj.target_gh_org && parsed.owner.toLowerCase() === proj.target_gh_org.toLowerCase()) {
          try {
            targetOrgToken = await decryptVaultToken(resolveRepoVaultSecret(env), proj._targetGhTokenEnc);
          } catch {}
        }
        let githubCreateResult = null;
        if (body.createOnGitHub === true) {
          githubCreateResult = await ensureProjectGitHubRepo(env, {
            owner: parsed.owner,
            repoName: parsed.repoName,
            description: body.description || `Road Project "${projectSlug}" repository`,
            privateRepo: body.privateRepo !== false,
            autoInit: true,
            tokenOverride: targetOrgToken,
          });
          if (!githubCreateResult.ok) {
            return jsonResponse({
              ok: false,
              error: githubCreateResult.error || githubCreateResult.reason || 'Failed to create repository on GitHub.',
            }, githubCreateResult.status || 400);
          }
        }
        const result = await upsertProjectRepo(env.DB, resolveRepoVaultSecret(env), {
          projectSlug,
          owner: parsed.owner,
          repoName: parsed.repoName,
          fullName: parsed.fullName,
          htmlUrl: githubCreateResult?.htmlUrl || parsed.htmlUrl,
          cloneUrl: githubCreateResult?.cloneUrl || parsed.cloneUrl,
          defaultBranch: body.defaultBranch || githubCreateResult?.defaultBranch || 'main',
          description: body.description || '',
          rwToken: body.rwToken || '',
          rwTokenName: body.rwTokenName || '',
          clearRwToken: body.clearRwToken === true,
          roToken: body.roToken || '',
          roTokenName: body.roTokenName || '',
          clearRoToken: body.clearRoToken === true,
          actor: auth.actor || 'operator',
        });
        return jsonResponse({
          ok: true,
          created: result.created,
          repo: result.repo,
          githubCreate: githubCreateResult,
        }, result.created ? 201 : 200);
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    const projectRepoItemMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/repos\/([A-Za-z0-9_-]{4,64})$/);
    if (projectRepoItemMatch && request.method === 'PATCH') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const [, projectSlug, repoId] = projectRepoItemMatch;
        const existing = await getProjectRepoById(env.DB, repoId);
        if (!existing || existing.project_slug !== projectSlug) {
          return jsonResponse({ ok: false, error: 'Project repository not found' }, 404);
        }
        const body = await parseJsonRequest(request);
        const updated = await updateProjectRepoById(env.DB, resolveRepoVaultSecret(env), repoId, {
          defaultBranch: body.defaultBranch,
          description: body.description,
          rwToken: body.rwToken || '',
          rwTokenName: body.rwTokenName || '',
          clearRwToken: body.clearRwToken === true,
          roToken: body.roToken || '',
          roTokenName: body.roTokenName || '',
          clearRoToken: body.clearRoToken === true,
        });
        const crewSyncs = [];
        const tokenTouched = Boolean(body.rwToken || body.roToken || body.clearRwToken || body.clearRoToken || body.syncAttachedCrews === true);
        if (tokenTouched && body.syncAttachedCrews !== false && Array.isArray(updated?.seats) && updated.seats.length > 0) {
          for (const seat of updated.seats) {
            const syncRes = await syncCrewReposToContainer(env, seat.crew_slug, {
              repoIds: [repoId],
              autoClone: body.autoClone !== false,
            });
            crewSyncs.push({ crew_slug: seat.crew_slug, ...syncRes });
          }
        }
        const refreshed = await getProjectRepoById(env.DB, repoId);
        return jsonResponse({ ok: true, repo: refreshed, crewSyncs });
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    if (projectRepoItemMatch && request.method === 'DELETE') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const [, projectSlug, repoId] = projectRepoItemMatch;
      const existing = await getProjectRepoById(env.DB, repoId);
      if (!existing || existing.project_slug !== projectSlug) {
        return jsonResponse({ ok: false, error: 'Project repository not found' }, 404);
      }
      const deleted = await deleteProjectRepo(env.DB, repoId);
      const crewRevocations = [];
      for (const seat of (deleted?.seats || [])) {
        const rev = await syncCrewReposToContainer(env, seat.crew_slug, {
          repoIds: [],
          revoke: [{
            fullName: deleted.full_name,
            cloneUrl: deleted.clone_url,
            htmlUrl: deleted.html_url,
            secretKey: seat.secret_key || deleted.secretKey,
          }],
          autoClone: false,
        });
        crewRevocations.push({ crew_slug: seat.crew_slug, ...rev });
      }
      return jsonResponse({ ok: true, deleted, crewRevocations });
    }

    const crewReposMatch = url.pathname.match(/^\/api\/crews\/([a-z0-9][a-z0-9-]{0,62})\/repos$/);
    if (crewReposMatch && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const repos = await listCrewRepos(env.DB, crewReposMatch[1]);
      return jsonResponse({ ok: true, crew_slug: crewReposMatch[1], repos });
    }

    if (crewReposMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const crewSlug = crewReposMatch[1];
        const body = await parseJsonRequest(request);
        const seat = await upsertCrewRepoSeat(env.DB, {
          crewSlug,
          repoId: body.repoId || body.repo_id,
          role: body.role || 'target',
          mountDir: body.mountDir || body.mount_dir || '',
          scopePaths: body.scopePaths || body.scope_paths || '',
          branchPrefix: body.branchPrefix || body.branch_prefix || '',
        });
        let sync = null;
        if (body.syncNow !== false) {
          sync = await syncCrewReposToContainer(env, crewSlug, {
            repoIds: [seat.repo_id],
            autoClone: body.autoClone !== false,
          });
        }
        const refreshed = (await listCrewRepos(env.DB, crewSlug)).find((r) => r.repo_id === seat.repo_id) || seat;
        return jsonResponse({ ok: true, seat: refreshed, sync }, 200);
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    const crewRepoSyncMatch = url.pathname.match(/^\/api\/crews\/([a-z0-9][a-z0-9-]{0,62})\/repos\/sync$/);
    if (crewRepoSyncMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      let body = {};
      try { body = await parseJsonRequest(request); } catch {}
      const crewSlug = crewRepoSyncMatch[1];
      const sync = await syncCrewReposToContainer(env, crewSlug, {
        repoIds: Array.isArray(body.repoIds) ? body.repoIds : null,
        autoClone: body.autoClone !== false,
      });
      const repos = await listCrewRepos(env.DB, crewSlug);
      return jsonResponse({ ok: true, crew_slug: crewSlug, sync, repos });
    }

    const crewRepoDeleteMatch = url.pathname.match(/^\/api\/crews\/([a-z0-9][a-z0-9-]{0,62})\/repos\/([A-Za-z0-9_-]{4,64})$/);
    if (crewRepoDeleteMatch && request.method === 'DELETE') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const [, crewSlug, repoId] = crewRepoDeleteMatch;
      const removed = await removeCrewRepoSeat(env.DB, crewSlug, repoId);
      if (!removed) return jsonResponse({ ok: false, error: 'Crew repo seat not found' }, 404);
      const revokeSync = await syncCrewReposToContainer(env, crewSlug, {
        repoIds: [],
        revoke: [{
          fullName: removed.full_name,
          cloneUrl: removed.clone_url,
          htmlUrl: removed.html_url,
          secretKey: removed.secret_key,
        }],
        autoClone: false,
      });
      return jsonResponse({ ok: true, removed, revokeSync });
    }

    // Project-Wide Anthropic-Compatible API Provider Vault + 3-Tier Chief Routing
    const projectProvidersMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/providers$/);
    if (projectProvidersMatch && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const projectSlug = projectProvidersMatch[1];
      const [providers, routes] = await Promise.all([
        listProjectApiProviders(env.DB, projectSlug),
        getProjectModelRoutes(env.DB, projectSlug),
      ]);
      return jsonResponse({
        ok: true,
        project_slug: projectSlug,
        vaultReady: Boolean(resolveRepoVaultSecret(env)),
        presets: PROVIDER_PRESETS,
        providers,
        routes,
      });
    }

    if (projectProvidersMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const projectSlug = projectProvidersMatch[1];
        const body = await parseJsonRequest(request);
        const provider = await upsertProjectApiProvider(env.DB, resolveRepoVaultSecret(env), {
          projectSlug,
          providerSlug: body.providerSlug || body.provider_slug,
          displayName: body.displayName || body.display_name || '',
          baseUrl: body.baseUrl || body.base_url || '',
          authScheme: 'cf-aig-byok',
          apiKey: '',
          clearApiKey: true,
          enabled: body.enabled !== false,
        });
        return jsonResponse({ ok: true, provider });
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    const projectProviderModelsMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/providers\/([a-z0-9][a-z0-9-]{0,62})\/models$/);
    if (projectProviderModelsMatch && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const [, projectSlug, providerSlug] = projectProviderModelsMatch;
      const providers = await listProjectApiProviders(env.DB, projectSlug, { includeEncrypted: true });
      const prov = providers.find((p) => p.provider_slug === providerSlug);
      if (!prov) return jsonResponse({ ok: false, error: 'Provider not found on project' }, 404);

      const FALLBACK_MODELS = {
        anthropic: [
          { id: 'claude-opus-4-6', label: 'claude-opus-4-6' },
          { id: 'claude-sonnet-4-6', label: 'claude-sonnet-4-6' },
          { id: 'claude-haiku-4-5-20251001', label: 'claude-haiku-4-5-20251001' },
        ],
        openrouter: [
          { id: 'anthropic/claude-opus-4.6', label: 'anthropic/claude-opus-4.6' },
          { id: 'anthropic/claude-sonnet-4.6', label: 'anthropic/claude-sonnet-4.6' },
          { id: 'anthropic/claude-haiku-4.5', label: 'anthropic/claude-haiku-4.5' },
        ],
        cheaperinference: [
          { id: 'claude-opus-4-6', label: 'claude-opus-4-6' },
          { id: 'claude-sonnet-4-6', label: 'claude-sonnet-4-6' },
          { id: 'claude-haiku-4-5', label: 'claude-haiku-4-5' },
        ],
        openscale: [
          { id: 'claude-sonnet-4-6', label: 'claude-sonnet-4-6' },
        ],
      };

      let models = [];
      let source = 'fallback';
      const aigAccountId = String(env.CF_ACCOUNT_ID || '').trim();
      const aigGatewayId = String(env.CF_AI_GATEWAY_ID || '').trim();
      const aigToken = String(env.CF_AIG_TOKEN || env.CF_API_TOKEN || '').trim();
      if (aigAccountId && aigGatewayId && aigToken) {
        try {
          const hdrs = {
            Accept: 'application/json',
            'anthropic-version': '2023-06-01',
            'cf-aig-authorization': `Bearer ${aigToken}`,
          };
          const modelsUrl = `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(aigAccountId)}/${encodeURIComponent(aigGatewayId)}/${encodeURIComponent(providerSlug)}/v1/models`;
          const res = await fetchJsonWithTimeout(modelsUrl, hdrs, 'GET', undefined, 5500);
          const rawList = Array.isArray(res.data?.data)
            ? res.data.data
            : (Array.isArray(res.data?.models) ? res.data.models : []);
          if (res.ok && rawList.length > 0) {
            const seen = new Set();
            models = rawList
              .map((m) => {
                const id = String(m?.id || m?.name || '').trim();
                const dn = String(m?.display_name || m?.name || '').trim();
                return { id, label: dn && dn !== id ? `${id} (${dn})` : id };
              })
              .filter((m) => m.id && !seen.has(m.id) && (seen.add(m.id), true))
              .sort((a, b) => {
                const aClaude = /claude/i.test(a.id) ? 0 : 1;
                const bClaude = /claude/i.test(b.id) ? 0 : 1;
                if (aClaude !== bClaude) return aClaude - bClaude;
                return a.id.localeCompare(b.id);
              })
              .slice(0, 250);
            source = 'live';
          }
        } catch {}
      }
      if (models.length === 0) {
        models = FALLBACK_MODELS[providerSlug] || FALLBACK_MODELS.anthropic;
      }
      return jsonResponse({ ok: true, provider_slug: providerSlug, source, count: models.length, models });
    }

    const projectProviderItemMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/providers\/([a-z0-9][a-z0-9-]{0,62})$/);
    if (projectProviderItemMatch && request.method === 'DELETE') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      await deleteProjectApiProvider(env.DB, projectProviderItemMatch[1], projectProviderItemMatch[2]);
      return jsonResponse({ ok: true });
    }

    const projectRoutesMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/model-routes$/);
    if (projectRoutesMatch && (request.method === 'PUT' || request.method === 'POST')) {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const routes = await upsertProjectModelRoutes(env.DB, projectRoutesMatch[1], body.routes || body);
        return jsonResponse({ ok: true, project_slug: projectRoutesMatch[1], routes });
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    const crewBillingMatch = url.pathname.match(/^\/api\/crews\/([a-z0-9][a-z0-9-]{0,62})\/billing$/);
    if (crewBillingMatch && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const crewSlug = crewBillingMatch[1];
      const crewMap = await getCrewProjectMap(env.DB);
      const projectSlug = crewMap?.[crewSlug]?.project_slug || '';
      const [config, projectProviders, projectRoutes] = await Promise.all([
        getCrewBillingConfig(env.DB, crewSlug),
        projectSlug ? listProjectApiProviders(env.DB, projectSlug) : Promise.resolve([]),
        projectSlug ? getProjectModelRoutes(env.DB, projectSlug) : Promise.resolve({ opus: { provider_slug: '', model_id: '' }, sonnet: { provider_slug: '', model_id: '' }, haiku: { provider_slug: '', model_id: '' } }),
      ]);
      return jsonResponse({ ok: true, crew_slug: crewSlug, project_slug: projectSlug, config, projectProviders, projectRoutes });
    }

    if (crewBillingMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const crewSlug = crewBillingMatch[1];
        const body = await parseJsonRequest(request);
        const config = await upsertCrewBillingConfig(env.DB, {
          crewSlug,
          mode: body.mode || 'claude-sub',
          opusProvider: body.opus_provider ?? body.opusProvider ?? '',
          opusModel: body.opus_model ?? body.opusModel ?? '',
          sonnetProvider: body.sonnet_provider ?? body.sonnetProvider ?? '',
          sonnetModel: body.sonnet_model ?? body.sonnetModel ?? '',
          haikuProvider: body.haiku_provider ?? body.haikuProvider ?? '',
          haikuModel: body.haiku_model ?? body.haikuModel ?? '',
        });
        const sync = body.syncNow !== false ? await syncCrewBillingToContainer(env, crewSlug, config.mode) : null;
        return jsonResponse({ ok: true, config, sync });
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    const crewAssignMatch = url.pathname.match(/^\/api\/crews\/([a-z0-9][a-z0-9-]{0,62})\/assign-project$/);
    if (crewAssignMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const projectSlug = String(body.project_slug || body.projectSlug || '').trim().toLowerCase();
        const crewType = String(body.crew_type || body.crewType || 'roadwork').trim().toLowerCase();
        const planeName = String(body.plane_name || body.planeName || '').trim();
        const assigned = await assignCrewToRoadProject(env.DB, {
          crewSlug: crewAssignMatch[1],
          projectSlug,
          crewType,
          planeName,
        });
        return jsonResponse({ ok: true, crew: assigned });
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    if (url.pathname === '/api/projects/check' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const slug = url.searchParams.get('slug') || '';
      const check = await checkProjectSlugAvailability(env, slug);
      return jsonResponse({ ok: true, ...check });
    }

    if (url.pathname === '/api/standup/launch' && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      try {
        const body = await parseJsonRequest(request);
        const projectSlug = String(body.project_slug || body.projectSlug || '').trim().toLowerCase();
        const crewSlug = String(body.crew_slug || body.crewSlug || '').trim().toLowerCase();
        const allowExisting = body.allow_existing === true || body.allowExisting === true;
        if (!allowExisting) {
          const check = await checkProjectSlugAvailability(env, projectSlug);
          if (!check.available) {
            const code = VALID_SLUG_RE.test(projectSlug) ? 409 : 400;
            return jsonResponse({ ok: false, error: check.reason || 'Project slug unavailable' }, code);
          }
        } else if (!VALID_SLUG_RE.test(projectSlug) || RESERVED_PROJECT_SLUGS.has(projectSlug)) {
          return jsonResponse({ ok: false, error: 'Invalid or reserved project_slug' }, 400);
        }

        let idea = null;
        let finalTitle = String(body.title || '').trim();
        let finalNotes = String(body.notes || '').trim();
        const ideaId = String(body.idea_id || body.ideaId || '').trim();
        const standupHub = getHub(env);
        if (ideaId && standupHub.available) {
          idea = await standupHub.routeIdeaToNewProject(ideaId, {
            projectSlug,
            title: finalTitle,
            notes: finalNotes,
            refId: 'standup',
          });
          if (!idea) return jsonResponse({ ok: false, error: 'Idea not found' }, 404);
          if (!finalTitle) finalTitle = idea.title;
          if (!finalNotes) finalNotes = idea.notes;
        }

        let session = null;
        let roadProject = null;
        let hasExistingDocs = false;
        if (allowExisting) {
          const priorProj = env.DB ? await getRoadProject(env.DB, projectSlug).catch(() => null) : null;
          if (priorProj?.super_docs_ready) {
            hasExistingDocs = true;
          }
          if (!hasExistingDocs && env.DB) {
            const priorSessions = await listStandupSessions(env.DB, { projectSlug, status: 'all', limit: 25 }).catch(() => []);
            if (Array.isArray(priorSessions) && priorSessions.some((s) => Number(s.post_count || 0) > 0)) {
              hasExistingDocs = true;
            }
          }
          if (!hasExistingDocs && env.SUPER_DOCS_REPO) {
            try {
              const docsSummary = await getSuperDocsSummary(env);
              const projDocs = docsSummary?.projects?.[projectSlug];
              if (projDocs && Array.isArray(projDocs.files) && projDocs.files.length > 0) {
                hasExistingDocs = true;
              }
            } catch {
              // Best-effort super-docs check
            }
          }
          if (!finalTitle && !finalNotes && priorProj?.brief) {
            finalNotes = priorProj.brief;
          }
          if (env.DB) {
            const briefText = [finalTitle, finalNotes].filter(Boolean).join(' — ');
            roadProject = await upsertRoadProject(env.DB, {
              slug: projectSlug,
              name: priorProj?.name || projectSlug,
              brief: briefText || priorProj?.brief || '',
              status: priorProj?.status || (hasExistingDocs ? 'active' : 'briefing'),
              superDocsReady: Boolean(priorProj?.super_docs_ready || hasExistingDocs),
              actor: auth.actor || 'operator',
            });
            session = await createStandupSession(env.DB, {
              projectSlug,
              crewSlug,
              title: finalTitle,
              ideaId,
              actor: auth.actor || 'operator',
            });
          }
        } else if (env.DB) {
          const briefText = [finalTitle, finalNotes].filter(Boolean).join(' — ');
          roadProject = await upsertRoadProject(env.DB, {
            slug: projectSlug,
            name: projectSlug,
            brief: briefText,
            status: 'briefing',
            actor: auth.actor || 'operator',
          });
          session = await createStandupSession(env.DB, {
            projectSlug,
            crewSlug,
            title: finalTitle,
            ideaId,
            actor: auth.actor || 'operator',
          });
        }

        const isRevision = Boolean(allowExisting && hasExistingDocs);
        const launch = buildStandupLaunchPayload(env, {
          projectSlug,
          title: finalTitle,
          notes: finalNotes,
          standupToken: session?.token || '',
          isRevision,
          convertExistingChat: Boolean(body?.convert_existing_chat ?? body?.convertExistingChat),
          requestOrigin: url.origin,
        });
        return jsonResponse({
          ok: true,
          ...launch,
          ...(roadProject ? { project: roadProject } : {}),
          ...(session ? { session } : {}),
          ...(idea ? { idea } : {}),
        }, 201);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (url.pathname === '/api/standup/sessions' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const sessions = await listStandupSessions(env.DB, {
        projectSlug: url.searchParams.get('project') || '',
        status: url.searchParams.get('status') || 'active',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, count: sessions.length, sessions });
    }

    const standupRevokeMatch = url.pathname.match(/^\/api\/standup\/sessions\/([A-Za-z0-9_-]{8,96})\/revoke$/);
    if (standupRevokeMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const revoked = await revokeStandupSession(env.DB, standupRevokeMatch[1]);
      if (!revoked) return jsonResponse({ ok: false, error: 'Stand-up session not found' }, 404);
      return jsonResponse({ ok: true, session: revoked });
    }

    const ideaItemMatch = url.pathname.match(/^\/api\/ideas\/([a-zA-Z0-9_-]{4,64})$/);
    if (ideaItemMatch && request.method === 'PATCH') {
      const ideaId = ideaItemMatch[1];
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook/Ideas backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const idea = await hub.updateIdea(ideaId, body);
        if (!idea) return jsonResponse({ ok: false, error: 'Idea not found' }, 404);
        return jsonResponse({ ok: true, idea });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (url.pathname === '/api/standup/bundles' && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      try {
        const body = await parseJsonRequest(request);
        const wantDirect = canWriteSuperDocs(env) && body.stage_only !== true;
        if (wantDirect) {
          const parsed = parseSuperDocsBundle(body.bundle || body.raw_bundle || '', {
            fallbackProject: body.project_slug || body.projectSlug || '',
            fallbackCrew: body.crew_slug || body.crewSlug || '',
          });
          const targetLabel = parsed.projectSlug
            ? (parsed.crewSlug ? `project/${parsed.projectSlug}/${parsed.crewSlug}` : `project/${parsed.projectSlug}`)
            : (parsed.crewSlug || 'standup');
          const commit = await commitFilesToSuperDocs(env, parsed.files, {
            message: `super(${targetLabel}): import voice stand-up bundle (${parsed.files.length} files)`,
          });
          let bundle = {
            id: `direct_${commit.shortSha}`,
            project_slug: parsed.projectSlug,
            crew_slug: parsed.crewSlug,
            status: 'imported',
            file_count: parsed.files.length,
            file_paths: parsed.files.map((f) => f.path),
            warnings: parsed.warnings,
          };
          if (env.DB) {
            try {
              const stagedRow = await stageDocBundle(env.DB, body, { actor: auth.actor || 'operator' });
              bundle = await updateStagedDocBundleStatus(env.DB, stagedRow.id, 'imported', {
                actor: `dispatch-direct:${commit.shortSha}`,
              }) || stagedRow;
            } catch {
              // Non-fatal: GitHub commit already succeeded
            }
            if (parsed.projectSlug) {
              await getHub(env).markIdeasIncorporatedForProject(parsed.projectSlug, commit.shortSha || bundle.id);
              await upsertRoadProject(env.DB, {
                slug: parsed.projectSlug,
                status: 'active',
                superDocsReady: true,
                actor: auth.actor || 'operator',
              }).catch(() => {});
            }
          } else if (parsed.projectSlug) {
            await getHub(env).markIdeasIncorporatedForProject(parsed.projectSlug, commit.shortSha || bundle.id);
          }
          return jsonResponse({ ok: true, mode: 'direct_commit', commit, bundle }, 201);
        }

        if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured (and SUPER_DOCS_RW_TOKEN not set)' }, 503);
        const bundle = await stageDocBundle(env.DB, body, { actor: auth.actor || 'operator' });
        if (bundle.project_slug) {
          await getHub(env).markIdeasIncorporatedForProject(bundle.project_slug, bundle.id);
          await upsertRoadProject(env.DB, {
            slug: bundle.project_slug,
            status: 'active',
            superDocsReady: true,
            actor: auth.actor || 'operator',
          }).catch(() => {});
        }
        return jsonResponse({ ok: true, mode: 'staged', bundle }, 201);
      } catch (err) {
        const status = err && typeof err.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    if (url.pathname === '/api/standup/bundles' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const bundles = await listStagedDocBundles(env.DB, {
        status: url.searchParams.get('status') || 'pending',
        projectSlug: url.searchParams.get('project') || '',
        crewSlug: url.searchParams.get('crew') || '',
        limit: url.searchParams.get('limit') || '30',
        includeContent: url.searchParams.get('include_content') === '1',
      });
      return jsonResponse({ ok: true, count: bundles.length, bundles }, 200);
    }

    const standupGetMatch = url.pathname.match(/^\/api\/standup\/bundles\/([A-Za-z0-9_-]{4,64})$/);
    if (standupGetMatch && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const bundle = await getStagedDocBundle(env.DB, standupGetMatch[1], { includeContent: true });
      if (!bundle) return jsonResponse({ ok: false, error: 'Staged bundle not found' }, 404);
      return jsonResponse({ ok: true, bundle }, 200);
    }

    const standupActionMatch = url.pathname.match(/^\/api\/standup\/bundles\/([A-Za-z0-9_-]{4,64})\/(imported|discard)$/);
    if (standupActionMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const nextStatus = standupActionMatch[2] === 'imported' ? 'imported' : 'discarded';
      const updated = await updateStagedDocBundleStatus(env.DB, standupActionMatch[1], nextStatus, {
        actor: auth.actor || 'super',
      });
      if (!updated) return jsonResponse({ ok: false, error: 'Staged bundle not found' }, 404);
      return jsonResponse({ ok: true, bundle: updated }, 200);
    }

    if (request.method === 'GET' && url.pathname === '/api/fleet') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return handleFleetApi(env, { forceFresh: url.searchParams.get('refresh') === '1' });
    }

    if (request.method === 'POST' && url.pathname === '/api/workers/provision') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return handleProvisionWorker(request, env);
    }

    // Native Per-Works Cloudflare Zero Trust Access endpoints
    if (request.method === 'GET' && url.pathname === '/api/works/access') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const currentUserEmail = normalizeAccessEmail(request.headers.get('Cf-Access-Authenticated-User-Email') || '');
        const members = await listWorksAccessMembers(env.DB);
        const crewSlugs = await collectWorksCrewSlugs(env);
        const hostnames = buildWorksHostnames({
          dashboardHost: url.host,
          domain: env.CF_DOMAIN || '',
          crewSlugs,
        });
        return jsonResponse({
          ok: true,
          worksLabel: String(env.ROSTER_NAME || env.ORG_NAME || '').trim(),
          currentUserEmail,
          members,
          hostnames,
        });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, Number(err?.status || 500));
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/works/access/members') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await request.json().catch(() => ({}));
        const email = normalizeAccessEmail(body?.email);
        if (!email) return jsonResponse({ ok: false, error: 'Valid email address is required.' }, 400);
        const role = normalizeAccessRole(body?.role);
        const currentUserEmail = normalizeAccessEmail(request.headers.get('Cf-Access-Authenticated-User-Email') || '');
        const existing = await listWorksAccessMembers(env.DB);
        // Never lock the current signed-in Operator out when initializing Works Access for the first time
        if (existing.length === 0 && currentUserEmail && currentUserEmail !== email) {
          await upsertWorksAccessMember(env.DB, { email: currentUserEmail, role: 'operator', addedBy: 'auto-self' });
        }
        await upsertWorksAccessMember(env.DB, { email, role, addedBy: currentUserEmail || 'operator' });
        const { members, hostnames, cfSync } = await runWorksAccessSync(env, request);
        return jsonResponse({ ok: true, currentUserEmail, members, hostnames, cfSync });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, Number(err?.status || 500));
      }
    }

    const delAccessMatch = url.pathname.match(/^\/api\/works\/access\/members\/([^/]+)$/);
    if (request.method === 'DELETE' && delAccessMatch) {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const targetEmail = normalizeAccessEmail(decodeURIComponent(delAccessMatch[1] || ''));
        if (!targetEmail) return jsonResponse({ ok: false, error: 'Invalid email address.' }, 400);
        const currentUserEmail = normalizeAccessEmail(request.headers.get('Cf-Access-Authenticated-User-Email') || '');
        const existing = await listWorksAccessMembers(env.DB);
        const remainingOps = existing.filter((m) => m.role === 'operator' && m.email !== targetEmail);
        if (currentUserEmail && targetEmail === currentUserEmail && existing.length > 1 && remainingOps.length === 0) {
          return jsonResponse({
            ok: false,
            error: 'Cannot remove yourself while other members remain and no other Operator is configured.',
          }, 400);
        }
        await deleteWorksAccessMember(env.DB, targetEmail);
        const { members, hostnames, cfSync } = await runWorksAccessSync(env, request);
        return jsonResponse({ ok: true, currentUserEmail, members, hostnames, cfSync });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, Number(err?.status || 500));
      }
    }

    if (request.method === 'POST' && url.pathname === '/api/works/access/sync') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const currentUserEmail = normalizeAccessEmail(request.headers.get('Cf-Access-Authenticated-User-Email') || '');
        const { members, hostnames, cfSync } = await runWorksAccessSync(env, request);
        return jsonResponse({ ok: true, currentUserEmail, members, hostnames, cfSync });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, Number(err?.status || 500));
      }
    }

    const docContentMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/docs\/content$/);
    if (request.method === 'GET' && docContentMatch) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      try {
        const doc = await getWorkerDocContent(env, docContentMatch[1], url.searchParams.get('path') || '', {
          forceFresh: url.searchParams.get('refresh') === '1',
        });
        return jsonResponse(doc);
      } catch (err) {
        const status = Number(err?.status || 400);
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    const projDocMatch = url.pathname.match(/^\/api\/projects\/([a-z0-9][a-z0-9-]{0,62})\/docs\/content$/);
    if (request.method === 'GET' && projDocMatch) {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const doc = await getProjectDocContent(env, projDocMatch[1], url.searchParams.get('path') || '', {
        forceFresh: url.searchParams.get('refresh') === '1',
      });
      if (!doc) return jsonResponse({ ok: false, error: 'Project document not found.' }, 404);
      return jsonResponse(doc);
    }

    if (request.method === 'GET' && url.pathname === '/api/shared-docs/content') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const doc = await getSharedDocContent(env, url.searchParams.get('path') || 'PLAYBOOK.md', {
        forceFresh: url.searchParams.get('refresh') === '1',
      });
      if (!doc) return jsonResponse({ ok: false, error: 'Shared document not found.' }, 404);
      return jsonResponse(doc);
    }

    // Cross-fleet Orderbook & Progress endpoints (Admin Bearer / External Ingest / Dashboard UI)
    // Public-internet write-only work-order webhook (ONLY route safe for a path-scoped
    // Cloudflare Access Bypass — ignores CF Access headers and strictly requires ORDERBOOK_INGEST_TOKEN).
    if (url.pathname === '/api/orders/ingest' && request.method === 'POST') {
      if (!String(env.ORDERBOOK_INGEST_TOKEN || '').trim()) {
        return jsonResponse({ ok: false, error: 'ORDERBOOK_INGEST_TOKEN is not configured' }, 503);
      }
      if (!(await isValidIngestBearer(request, env))) {
        return jsonResponse({ ok: false, error: 'Forbidden: Valid ORDERBOOK_INGEST_TOKEN Bearer token required.' }, 403);
      }
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const res = await hub.createWorkOrder(body);
        return jsonResponse({ ok: true, ...res }, res.created ? 201 : 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    // Super-to-Super work-order enqueue (strictly behind Cloudflare Access — NO Bearer token,
    // requires a non-empty source_id so the originating Super is recorded in payload + progress feed).
    if (url.pathname === '/api/orders/super' && request.method === 'POST') {
      const hasAccess = env.ALLOW_UNAUTHENTICATED === '1' || Boolean(request.headers.get('cf-access-jwt-assertion'));
      if (!hasAccess) {
        return jsonResponse({ ok: false, error: 'Forbidden: Cloudflare Access session or Service Token required.' }, 403);
      }
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const sourceId = String(body.source_id || body.sourceId || request.headers.get('x-super-source-id') || '').trim();
        if (!sourceId || !VALID_SUPER_SOURCE_RE.test(sourceId)) {
          return jsonResponse({ ok: false, error: 'Valid source_id is required (2-80 chars: letters, digits, ., _, :, /, -).' }, 400);
        }
        const rawPayload = body.payload !== undefined ? body.payload : (body.payload_json !== undefined ? body.payload_json : {});
        const mergedPayload = (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload))
          ? { source_id: sourceId, ...rawPayload }
          : { source_id: sourceId, data: rawPayload };
        const res = await hub.createWorkOrder({ ...body, payload: mergedPayload });
        if (res.created && res.order) {
          const authorLabel = sourceId.startsWith('super:') ? sourceId : `super:${sourceId}`;
          await hub.recordProgressUpdate(res.order.worker_slug, {
            order_id: res.order.id,
            phase: 'queued',
            summary: `Enqueued by ${sourceId}: ${res.order.title}`,
            author: authorLabel,
          });
        }
        return jsonResponse({ ok: true, source_id: sourceId, ...res }, res.created ? 201 : 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (url.pathname === '/api/orders' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      const orders = await hub.listWorkOrders({
        workerSlug: url.searchParams.get('worker_slug') || '',
        status: url.searchParams.get('status') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, count: orders.length, retentionDays: RETENTION_DAYS, orders });
    }

    if (url.pathname === '/api/orders' && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const res = await hub.createWorkOrder(body);
        return jsonResponse({ ok: true, ...res }, res.created ? 201 : 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    if (url.pathname === '/api/progress' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      const progress = await hub.listProgressUpdates({
        workerSlug: url.searchParams.get('worker_slug') || '',
        orderId: url.searchParams.get('order_id') || '',
        phase: url.searchParams.get('phase') || '',
        since: url.searchParams.get('since') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, count: progress.length, retentionDays: RETENTION_DAYS, progress });
    }

    // Worker-scoped Orderbook & Progress endpoints (strictly isolated per :slug!)
    const workerOrdersMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/orders$/);
    if (workerOrdersMatch && request.method === 'GET') {
      const slug = workerOrdersMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      const orders = await hub.listWorkOrders({
        workerSlug: slug,
        status: url.searchParams.get('status') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, worker_slug: slug, count: orders.length, orders });
    }

    if (workerOrdersMatch && request.method === 'POST') {
      const slug = workerOrdersMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const res = await hub.createWorkOrder({ ...body, worker_slug: slug });
        return jsonResponse({ ok: true, ...res }, res.created ? 201 : 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const claimMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/orders\/claim$/);
    if (claimMatch && request.method === 'POST') {
      const slug = claimMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const order = await hub.claimNextWorkOrder(slug, body.claimed_by || body.claimedBy || auth.actor);
        return jsonResponse({ ok: true, worker_slug: slug, order });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const orderItemMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/orders\/([a-zA-Z0-9_-]{4,64})$/);
    if (orderItemMatch && request.method === 'PATCH') {
      const [, slug, orderId] = orderItemMatch;
      if (!VALID_ORDER_ID_RE.test(orderId)) return jsonResponse({ ok: false, error: 'Invalid orderId' }, 400);
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const order = await hub.updateWorkOrder(slug, orderId, { ...body, author: body.author || auth.actor });
        if (!order) return jsonResponse({ ok: false, error: 'Work order not found for this worker' }, 404);
        return jsonResponse({ ok: true, order });
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const workerProgressMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/progress$/);
    if (workerProgressMatch && request.method === 'GET') {
      const slug = workerProgressMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      const progress = await hub.listProgressUpdates({
        workerSlug: slug,
        orderId: url.searchParams.get('order_id') || '',
        phase: url.searchParams.get('phase') || '',
        since: url.searchParams.get('since') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, worker_slug: slug, count: progress.length, retentionDays: RETENTION_DAYS, progress });
    }

    if (workerProgressMatch && request.method === 'POST') {
      const slug = workerProgressMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      const hub = getHub(env);
      if (!hub.available) return jsonResponse({ ok: false, error: 'No Orderbook backend configured (D1 or Hippocampus)' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const entry = await hub.recordProgressUpdate(slug, { ...body, author: body.author || auth.actor });
        return jsonResponse({ ok: true, progress: entry }, 201);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    // Roadwork External-Wait Hooks (exact contract for roadwork-config/scripts/externality.mjs):
    //   POST /api/roadwork/notify/:slug       -> receives open/cleared external wait notices
    //   GET  /api/roadwork/status/:slug?item= -> returns JSON array [{ what, state }]
    //   GET  /api/roadwork/waits              -> admin/UI fleet wait listing
    //   POST /api/roadwork/waits/:id/clear    -> Operator clears wait from Dispatch UI
    const rwNotifyMatch = url.pathname.match(/^\/api\/roadwork\/notify\/([a-z0-9][a-z0-9-]{0,62})$/);
    if (rwNotifyMatch && request.method === 'POST') {
      const slug = rwNotifyMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const wait = await upsertExternalWait(env.DB, slug, body);
        return jsonResponse({ ok: true, wait }, 200);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const rwStatusMatch = url.pathname.match(/^\/api\/roadwork\/status\/([a-z0-9][a-z0-9-]{0,62})$/);
    if (rwStatusMatch && request.method === 'GET') {
      const slug = rwStatusMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const itemRef = url.searchParams.get('item') || '';
      const waits = await listExternalWaits(env.DB, { workerSlug: slug, itemRef, limit: 100 });
      // externality.mjs requires a top-level JSON array of { what, state: 'open' | 'cleared' }
      return jsonResponse(waits.map((w) => ({ what: w.what, state: w.state })), 200);
    }

    if (url.pathname === '/api/roadwork/waits' && request.method === 'GET') {
      const auth = await authorizeAdmin(request, env, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const waits = await listExternalWaits(env.DB, {
        workerSlug: url.searchParams.get('worker_slug') || '',
        itemRef: url.searchParams.get('item') || '',
        state: url.searchParams.get('state') || '',
        limit: url.searchParams.get('limit') || '50',
      });
      return jsonResponse({ ok: true, count: waits.length, waits }, 200);
    }

    const rwClearMatch = url.pathname.match(/^\/api\/roadwork\/waits\/([A-Za-z0-9_-]{4,64})\/clear$/);
    if (rwClearMatch && request.method === 'POST') {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      let body = {};
      try {
        body = await parseJsonRequest(request);
      } catch {
        body = {};
      }
      const cleared = await clearExternalWaitById(env.DB, rwClearMatch[1], {
        clearedWords: body.cleared_words || body.clearedWords || 'Marked cleared via CC Dispatch Works',
        actor: auth.actor || 'operator',
      });
      if (!cleared) return jsonResponse({ ok: false, error: 'External wait not found' }, 404);
      return jsonResponse({ ok: true, wait: cleared }, 200);
    }

    const workerSuperStatusMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/super-status$/);
    if (workerSuperStatusMatch && request.method === 'GET') {
      const slug = workerSuperStatusMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const crewMap = await getCrewProjectMap(env.DB).catch(() => ({}));
      const mapped = crewMap[slug] || null;
      const projectSlug = mapped?.project_slug || '';
      const project = projectSlug ? await getRoadProject(env.DB, projectSlug).catch(() => null) : null;
      const allSupers = Array.isArray(project?.supers) ? project.supers : [];
      const activeSupers = allSupers.filter((s) => s.status !== 'ended' && s.crew_slug === slug);
      const chatMode = await getCrewChatMode(env.DB, slug).catch(() => ({ mode: DEFAULT_CHAT_MODE, autoExpiresAt: '', autoRemainingSec: 0 }));
      const domain = cleanDomain(env.CF_DOMAIN);
      const dispatchUrl = domain ? `https://cc-dispatch-works.${domain}` : '';
      return jsonResponse({
        ok: true,
        worker_slug: slug,
        project_slug: projectSlug,
        project_name: project?.name || projectSlug,
        hasSuper: activeSupers.length > 0,
        activeSuperCount: activeSupers.length,
        activeSupers,
        chatMode,
        dispatchUrl,
        monitorUrl: dispatchUrl && projectSlug ? `${dispatchUrl}/monitor/${encodeURIComponent(projectSlug)}` : '',
      });
    }

    const workerSupersCreateMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/supers$/);
    if (workerSupersCreateMatch && request.method === 'POST') {
      const slug = workerSupersCreateMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const crewMap = await getCrewProjectMap(env.DB).catch(() => ({}));
        const mapped = crewMap[slug] || null;
        const projectSlug = String(mapped?.project_slug || body.project_slug || body.projectSlug || '').trim().toLowerCase();
        if (!projectSlug) {
          return jsonResponse({
            ok: false,
            error: `Crew "${slug}" is not assigned to a Road Project yet. Assign it to a Road Project on CC Dispatch Works first.`,
          }, 400);
        }
        let project = await getRoadProject(env.DB, projectSlug);
        if (!project) {
          project = await upsertRoadProject(env.DB, {
            slug: projectSlug,
            name: projectSlug,
            status: 'active',
            actor: auth.actor || 'operator',
          });
        }
        const machine = String(body.machine || 'same').trim().toLowerCase() === 'other' ? 'other' : 'same';
        const label = String(body.label || '').trim();
        const sup = await registerProjectSuper(env.DB, {
          projectSlug,
          crewSlug: slug,
          label,
          machine,
          actor: auth.actor || 'operator',
        });
        const refreshed = await getRoadProject(env.DB, projectSlug);
        const activeSupers = (Array.isArray(refreshed?.supers) ? refreshed.supers : []).filter((s) => s.status !== 'ended' && s.crew_slug === slug);
        const promptMeta = buildSuperKickoffPrompt(env, { projectSlug, crewSlug: slug, machine, superId: sup.id });
        return jsonResponse({
          ok: true,
          worker_slug: slug,
          project_slug: projectSlug,
          project_name: refreshed?.name || projectSlug,
          hasSuper: activeSupers.length > 0,
          activeSuperCount: activeSupers.length,
          activeSupers,
          super: sup,
          kickoffPrompt: promptMeta.kickoffPrompt,
          stepsHint: promptMeta.stepsHint,
        }, 201);
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }
    }

    const workerChatModeMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/chat-mode$/);
    if (workerChatModeMatch && request.method === 'GET') {
      const slug = workerChatModeMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      let chatMode = await getCrewChatMode(env.DB, slug);
      if (chatMode.expired) {
        chatMode = await setCrewChatMode(env.DB, slug, { mode: DEFAULT_CHAT_MODE, actor: 'auto-timer-expired' });
        const domain = cleanDomain(env.CF_DOMAIN);
        if (env.MCP_BASE_SECRET && domain) {
          try {
            const wTok = await deriveWorkerToken(env.MCP_BASE_SECRET, slug);
            await fetchJsonWithTimeout(
              `https://${slug}.${domain}/orchestration/pause`,
              {
                'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID || '',
                'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET || '',
                Authorization: `Bearer ${wTok}`,
                'Content-Type': 'application/json',
              },
              'POST',
              JSON.stringify({ source: 'auto-chat-expired', reason: 'auto-chat-expired' }),
              4000
            );
          } catch {}
        }
      }
      const superAdvice = await listCrewSuperAdvice(env.DB, { workerSlug: slug, status: 'open', limit: 15 });
      return jsonResponse({ ok: true, worker_slug: slug, chatMode, superAdvice });
    }

    if (workerChatModeMatch && request.method === 'POST') {
      const slug = workerChatModeMatch[1];
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      let body = {};
      try {
        body = await parseJsonRequest(request);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : 'Invalid JSON body' }, 400);
      }
      let chatMode;
      try {
        chatMode = await setCrewChatMode(env.DB, slug, {
          mode: body.mode,
          acknowledged: Boolean(body.acknowledged),
          durationMinutes: Number(body.durationMinutes || body.duration_minutes || AUTO_CHAT_DURATION_MINUTES),
          actor: auth.actor || 'operator',
        });
      } catch (err) {
        const status = err && typeof err.status === 'number' ? err.status : 400;
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
      }

      // Sync container orchestration lock (best-effort if container is unreachable/offline)
      let workerSynced = false;
      let workerWarning = '';
      const domain = cleanDomain(env.CF_DOMAIN);
      if (env.MCP_BASE_SECRET && domain) {
        try {
          const wTok = await deriveWorkerToken(env.MCP_BASE_SECRET, slug);
          const isAuto = chatMode.mode === 'auto';
          const endpoint = isAuto
            ? `https://${slug}.${domain}/orchestration/resume`
            : `https://${slug}.${domain}/orchestration/pause`;
          const payload = isAuto
            ? { source: 'auto-chat-mode', autoExpiresAt: chatMode.autoExpiresAt }
            : { source: `chat-mode-${chatMode.mode}`, reason: chatMode.mode === 'advised' ? 'advised-chat' : 'chat-only' };
          const wRes = await fetchJsonWithTimeout(
            endpoint,
            {
              'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID || '',
              'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET || '',
              Authorization: `Bearer ${wTok}`,
              'Content-Type': 'application/json',
            },
            'POST',
            JSON.stringify(payload),
            5000
          );
          if (wRes.ok) {
            workerSynced = true;
          } else {
            workerWarning = wRes.data?.error || `Worker '${slug}' returned HTTP ${wRes.status}`;
          }
        } catch (err) {
          workerWarning = err instanceof Error ? err.message : String(err);
        }
      }
      return jsonResponse({ ok: true, worker_slug: slug, chatMode, workerSynced, workerWarning });
    }

    const workerAdviceDismissMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/advice\/([A-Za-z0-9_-]{4,64})\/dismiss$/);
    if (workerAdviceDismissMatch && request.method === 'POST') {
      const slug = workerAdviceDismissMatch[1];
      const adviceId = workerAdviceDismissMatch[2];
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const updated = await dismissCrewSuperAdvice(env.DB, slug, adviceId);
      if (!updated) return jsonResponse({ ok: false, error: 'Advice item not found' }, 404);
      return jsonResponse({ ok: true, advice: updated });
    }

    const workerAdviceMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/advice$/);
    if (workerAdviceMatch && request.method === 'GET') {
      const slug = workerAdviceMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, false);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      const status = url.searchParams.get('status') || 'open';
      const limit = url.searchParams.get('limit') || '15';
      const advice = await listCrewSuperAdvice(env.DB, { workerSlug: slug, status, limit });
      return jsonResponse({ ok: true, worker_slug: slug, count: advice.length, advice });
    }

    if (workerAdviceMatch && request.method === 'POST') {
      const slug = workerAdviceMatch[1];
      const auth = await authorizeWorkerOrAdmin(request, env, slug, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      if (!env.DB) return jsonResponse({ ok: false, error: 'D1 database binding (DB) not configured' }, 503);
      try {
        const body = await parseJsonRequest(request);
        const advice = await createCrewSuperAdvice(env.DB, slug, {
          judgement: body.judgement || body.judgment || body.summary || '',
          suggestedPrompt: body.suggested_prompt || body.suggestedPrompt || body.prompt || '',
          author: body.author || auth.actor || 'super',
        });
        return jsonResponse({ ok: true, advice }, 201);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    const actionMatch = url.pathname.match(/^\/api\/workers\/([a-z0-9][a-z0-9-]{0,62})\/(pause|resume|feedback-reply|policy|prompt|launch)$/);
    if (request.method === 'POST' && actionMatch) {
      const auth = await authorizeAdmin(request, env, true);
      if (!auth.ok) return jsonResponse({ ok: false, error: auth.error }, auth.status);
      return handleWorkerAction(request, env, actionMatch[1], actionMatch[2]);
    }

    return jsonResponse({ ok: false, error: 'Not found' }, 404);
  },

  async scheduled(_event, env, ctx) {
    const hub = getHub(env);
    if (!hub.available && !env.DB) return;
    ctx.waitUntil(hub.pruneExpired(RETENTION_DAYS));
  },
};
