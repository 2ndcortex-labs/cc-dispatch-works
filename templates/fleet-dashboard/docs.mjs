/**
 * Read-only GitHub `super-docs` Markdown Indexer & Content Fetcher for CC Dispatch Works.
 *
 * Capabilities:
 *  1. listFleetWorkerDocs(env)           — Lists all `.md` files across:
 *       - 2-tier Projects: `projects/<project>/crews/<slug>/**` + parent `projects/<project>/*.md`
 *       - Standalone Crews: `crews/<slug>/**` (and legacy `workers/<slug>/**`)
 *     in a SINGLE GitHub Git Tree API call (cached 2m).
 *  2. getWorkerDocContent(env, slug, relPath) — Fetches raw markdown content for a single
 *     `.md` file strictly scoped to that crew (or its parent project `@project/<file>.md`)
 *     (cached 60s) for read-only hover preview.
 *
 * Uses a minimal read-only Fine-Grained GitHub PAT (`SUPER_DOCS_RO_TOKEN`,
 * scoped ONLY to `super-docs` with `Contents: Read-only`). Never writes to GitHub.
 */

const GITHUB_API_BASE = 'https://api.github.com';
const TREE_CACHE_TTL_MS = 2 * 60 * 1000;
const CONTENT_CACHE_TTL_MS = 60 * 1000;
const MAX_PREVIEW_BYTES = 128 * 1024;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PRIORITY_DOCS = new Map([
  ['handoff.md', 0],
  ['charter.md', 1],
  ['@project/northstar.md', 2],
  ['northstar.md', 2],
  ['@project/manifesto.md', 3],
  ['@project/geometry.md', 4],
  ['playbook_local.md', 5],
  ['brief.md', 6],
]);

let treeCache = { key: '', fetchedAtMs: 0, data: null };
const contentCache = new Map();

export function resetDocsCache() {
  treeCache = { key: '', fetchedAtMs: 0, data: null };
  contentCache.clear();
}

export function cleanDocsRepo(raw) {
  return String(raw || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
}

function cleanToken(raw) {
  return String(raw || '').trim().replace(/^Bearer\s+/i, '');
}

function resolveDocsRepoCandidates(env = {}) {
  const primary = cleanDocsRepo(env.SUPER_DOCS_REPO);
  if (!primary || !primary.includes('/')) return [];
  return [primary];
}

function resolveDocsToken(env = {}) {
  return cleanToken(env.SUPER_DOCS_RO_TOKEN || env.SUPER_DOCS_RW_TOKEN);
}

function resolveDocsWriteToken(env = {}) {
  return cleanToken(env.SUPER_DOCS_RW_TOKEN);
}

export function canWriteSuperDocs(env = {}) {
  return Boolean(resolveDocsWriteToken(env) && resolveDocsRepoCandidates(env).length > 0);
}

function encodePathSegments(relPath) {
  return String(relPath || '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function validateDocRelPath(raw) {
  const cleaned = String(raw || '').trim().replace(/^\/+/, '');
  if (!cleaned || cleaned.length > 240) return '';
  if (cleaned.includes('..') || cleaned.includes('\\') || cleaned.includes('//')) return '';
  if (cleaned.startsWith('@project/')) {
    return /^@project\/[A-Za-z0-9._-]+\.md$/i.test(cleaned) ? cleaned : '';
  }
  if (!/^[A-Za-z0-9._/-]+\.md$/i.test(cleaned)) return '';
  return cleaned;
}

function docSortKey(relPath) {
  const lower = relPath.toLowerCase();
  if (PRIORITY_DOCS.has(lower)) {
    return `0_${PRIORITY_DOCS.get(lower)}_${lower}`;
  }
  const isNested = lower.includes('/');
  return `${isNested ? '2' : '1'}_${lower}`;
}

function formatDocEntry(repo, slug, relPath, rootDir = 'crews', { project = '', scope = 'crew', fullPathOverride = '' } = {}) {
  const fullPath = fullPathOverride || `${rootDir}/${slug}/${relPath}`;
  const encodedFull = encodePathSegments(fullPath);
  const label = scope === 'project'
    ? `${project}/${relPath.replace(/^@project\//, '').replace(/\.md$/i, '')}`
    : relPath.replace(/\.md$/i, '');
  const entry = {
    relPath,
    path: fullPath,
    rootDir,
    scope,
    label,
    htmlUrl: `https://github.com/${repo}/blob/main/${encodedFull}`,
    editUrl: `https://github.com/${repo}/edit/main/${encodedFull}`,
  };
  if (project) entry.project = project;
  return entry;
}

function githubHeaders(token, accept = 'application/vnd.github+json') {
  const headers = {
    Accept: accept,
    'User-Agent': 'cc-dispatch-worker',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export async function listFleetWorkerDocs(env = {}, { forceFresh = false, nowMs = Date.now() } = {}) {
  const candidates = resolveDocsRepoCandidates(env);
  if (candidates.length === 0) {
    return { enabled: false, needsToken: false, repo: '', bySlug: {}, projects: {}, error: '' };
  }

  const primaryRepo = candidates[0];
  const token = resolveDocsToken(env);
  const cacheKey = `${primaryRepo}:${token ? 'auth' : 'anon'}`;
  if (!forceFresh && treeCache.data && treeCache.key === cacheKey && (nowMs - treeCache.fetchedAtMs) < TREE_CACHE_TTL_MS) {
    return treeCache.data;
  }

  let activeRepo = primaryRepo;
  let res = null;
  for (let i = 0; i < candidates.length; i += 1) {
    activeRepo = candidates[i];
    const url = `${GITHUB_API_BASE}/repos/${activeRepo}/git/trees/main?recursive=1`;
    res = await fetch(url, {
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) break;
    if (res.status !== 404) break;
  }

  if (!res || res.status === 401 || res.status === 403 || res.status === 404) {
    const needsToken = !token;
    const summary = {
      enabled: false,
      needsToken,
      repo: primaryRepo,
      bySlug: {},
      projects: {},
      error: needsToken
        ? 'Private super-docs repo requires SUPER_DOCS_RO_TOKEN (read-only GitHub PAT) to list & preview all .md files.'
        : `GitHub API returned HTTP ${res ? res.status : 'error'} for ${primaryRepo}.`,
    };
    if (needsToken) {
      treeCache = { key: cacheKey, fetchedAtMs: nowMs, data: summary };
    }
    return summary;
  }

  if (!res.ok) {
    throw new Error(`GitHub tree API returned HTTP ${res.status} for ${activeRepo}`);
  }

  const data = await res.json();
  const tree = Array.isArray(data?.tree) ? data.tree : [];
  const bySlugMap = {};
  const slugProject = {};
  const projectTopDocs = {};
  const projectCrews = {};

  for (const item of tree) {
    if (!item || item.type !== 'blob' || typeof item.path !== 'string') continue;

    // 1. Project-level constitutional/geometry docs: projects/<project>/<file>.md
    const projTopMatch = item.path.match(/^projects\/([a-z0-9][a-z0-9-]{0,62})\/([^/]+\.md)$/i);
    if (projTopMatch) {
      const project = projTopMatch[1].toLowerCase();
      const fileName = projTopMatch[2];
      const virtualRel = validateDocRelPath(`@project/${fileName}`);
      if (!virtualRel) continue;
      if (!projectTopDocs[project]) projectTopDocs[project] = new Map();
      projectTopDocs[project].set(virtualRel, {
        fileName,
        virtualRel,
        fullPath: `projects/${project}/${fileName}`,
      });
      continue;
    }

    // 2. 2-tier nested crew docs: projects/<project>/crews/<slug>/<relPath>
    const nestedCrewMatch = item.path.match(/^projects\/([a-z0-9][a-z0-9-]{0,62})\/crews\/([a-z0-9][a-z0-9-]{0,62})\/(.+\.md)$/i);
    if (nestedCrewMatch) {
      const project = nestedCrewMatch[1].toLowerCase();
      const slug = nestedCrewMatch[2].toLowerCase();
      const relPath = validateDocRelPath(nestedCrewMatch[3]);
      if (!relPath) continue;
      if (!bySlugMap[slug]) bySlugMap[slug] = new Map();
      slugProject[slug] = project;
      if (!projectCrews[project]) projectCrews[project] = new Set();
      projectCrews[project].add(slug);
      bySlugMap[slug].set(
        relPath,
        formatDocEntry(activeRepo, slug, relPath, `projects/${project}/crews`, { project, scope: 'crew' })
      );
      continue;
    }

    // 3. Standalone flat crews/<slug>/... or legacy workers/<slug>/...
    const flatMatch = item.path.match(/^(crews|workers)\/([a-z0-9][a-z0-9-]{0,62})\/(.+\.md)$/i);
    if (!flatMatch) continue;
    const rootDir = flatMatch[1].toLowerCase();
    const slug = flatMatch[2].toLowerCase();
    const relPath = validateDocRelPath(flatMatch[3]);
    if (!relPath) continue;
    if (!bySlugMap[slug]) bySlugMap[slug] = new Map();
    const existing = bySlugMap[slug].get(relPath);
    // Prefer projects/<p>/crews/ > crews/ > legacy workers/
    const rank = (e) => (!e ? 0 : e.project ? 3 : e.rootDir === 'crews' ? 2 : 1);
    const nextRank = rootDir === 'crews' ? 2 : 1;
    if (nextRank > rank(existing)) {
      bySlugMap[slug].set(relPath, formatDocEntry(activeRepo, slug, relPath, rootDir, { scope: 'crew' }));
    }
  }

  // Attach parent project's northstar/manifesto/geometry docs to each nested crew's chip list
  for (const [slug, project] of Object.entries(slugProject)) {
    const topMap = projectTopDocs[project];
    if (!topMap) continue;
    for (const info of topMap.values()) {
      bySlugMap[slug].set(
        info.virtualRel,
        formatDocEntry(activeRepo, slug, info.virtualRel, `projects/${project}`, {
          project,
          scope: 'project',
          fullPathOverride: info.fullPath,
        })
      );
    }
  }

  const bySlug = {};
  for (const slug of Object.keys(bySlugMap)) {
    bySlug[slug] = Array.from(bySlugMap[slug].values())
      .sort((a, b) => docSortKey(a.relPath).localeCompare(docSortKey(b.relPath)))
      .slice(0, 40);
  }

  const projects = {};
  for (const project of new Set([...Object.keys(projectTopDocs), ...Object.keys(projectCrews)])) {
    projects[project] = {
      crews: Array.from(projectCrews[project] || []).sort(),
      docs: Array.from((projectTopDocs[project] || new Map()).values()).map((d) => ({
        relPath: d.fileName,
        path: d.fullPath,
        htmlUrl: `https://github.com/${activeRepo}/blob/main/${encodePathSegments(d.fullPath)}`,
      })),
    };
  }

  const summary = {
    enabled: true,
    needsToken: false,
    repo: activeRepo,
    fetchedAt: new Date(nowMs).toISOString(),
    bySlug,
    projects,
    error: '',
  };
  treeCache = { key: cacheKey, fetchedAtMs: nowMs, data: summary };
  return summary;
}

export async function getWorkerDocContent(env = {}, slug = '', rawRelPath = '', { forceFresh = false, nowMs = Date.now() } = {}) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanSlug)) {
    throw new Error('Invalid crew slug.');
  }
  const relPath = validateDocRelPath(rawRelPath);
  if (!relPath) {
    throw new Error('Invalid markdown document path.');
  }
  const candidates = resolveDocsRepoCandidates(env);
  if (candidates.length === 0) {
    throw new Error('SUPER_DOCS_REPO is not configured.');
  }

  const primaryRepo = candidates[0];
  const token = resolveDocsToken(env);
  const cacheKey = `${primaryRepo}:${cleanSlug}:${relPath}`;
  const cached = contentCache.get(cacheKey);
  if (!forceFresh && cached && (nowMs - cached.fetchedAtMs) < CONTENT_CACHE_TTL_MS) {
    return cached.data;
  }

  // First try resolving exact path via indexed tree (handles nested projects/<project>/crews/<slug> and @project/*)
  let indexedEntry = null;
  try {
    const index = await listFleetWorkerDocs(env, { forceFresh: false, nowMs });
    if (index?.enabled && Array.isArray(index.bySlug?.[cleanSlug])) {
      indexedEntry = index.bySlug[cleanSlug].find((d) => d.relPath === relPath) || null;
    }
  } catch {
    indexedEntry = null;
  }

  const attempts = [];
  if (indexedEntry) {
    attempts.push({
      repo: primaryRepo,
      rootDir: indexedEntry.rootDir,
      fullPath: indexedEntry.path,
      entry: indexedEntry,
    });
  } else if (!relPath.startsWith('@project/')) {
    for (const repo of candidates) {
      attempts.push({ repo, rootDir: 'crews', fullPath: `crews/${cleanSlug}/${relPath}`, entry: null });
      attempts.push({ repo, rootDir: 'workers', fullPath: `workers/${cleanSlug}/${relPath}`, entry: null });
    }
  }

  let matched = null;
  let lastStatus = 404;
  for (const attempt of attempts) {
    const encodedFull = encodePathSegments(attempt.fullPath);
    const url = `${GITHUB_API_BASE}/repos/${attempt.repo}/contents/${encodedFull}?ref=main`;
    const res = await fetch(url, {
      headers: githubHeaders(token, 'application/vnd.github.raw+json'),
      signal: AbortSignal.timeout(8000),
    });
    lastStatus = res.status;
    if (res.ok) {
      matched = { ...attempt, res };
      break;
    }
    if (res.status !== 404) {
      const err = new Error(`GitHub contents API returned HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
  }

  if (!matched) {
    const err = new Error(token ? `Document not found: ${cleanSlug}/${relPath}` : 'SUPER_DOCS_RO_TOKEN is required to preview private super-docs files.');
    err.status = token ? lastStatus : 401;
    throw err;
  }

  let content = await matched.res.text();
  let truncated = false;
  if (content.length > MAX_PREVIEW_BYTES) {
    content = content.slice(0, MAX_PREVIEW_BYTES) + '\n\n...(truncated for preview — open on GitHub to view full file)';
    truncated = true;
  }

  const entry = matched.entry || formatDocEntry(matched.repo, cleanSlug, relPath, matched.rootDir);
  const result = {
    ok: true,
    slug: cleanSlug,
    ...entry,
    content,
    truncated,
  };

  if (contentCache.size > 100) {
    const firstKey = contentCache.keys().next().value;
    if (firstKey) contentCache.delete(firstKey);
  }
  contentCache.set(cacheKey, { fetchedAtMs: nowMs, data: result });
  return result;
}

/**
 * Fetch a project-level Markdown doc (`projects/<projectSlug>/<fileName>`) from `SUPER_DOCS_REPO`.
 * Returns `null` cleanly if not configured or 404.
 */
export async function getProjectDocContent(env = {}, projectSlug = '', fileName = 'geometry.md', { forceFresh = false, nowMs = Date.now() } = {}) {
  const cleanProj = String(projectSlug || '').trim().toLowerCase();
  const cleanFile = String(fileName || '').trim().replace(/^\/+/, '');
  if (!VALID_SLUG_RE.test(cleanProj) || !/^[A-Za-z0-9._-]+\.md$/i.test(cleanFile)) return null;
  const candidates = resolveDocsRepoCandidates(env);
  if (!candidates.length) return null;
  const repo = candidates[0];
  const token = resolveDocsToken(env);
  const fullPath = `projects/${cleanProj}/${cleanFile}`;
  const cacheKey = `proj:${repo}:${fullPath}`;
  const cached = contentCache.get(cacheKey);
  if (!forceFresh && cached && (nowMs - cached.fetchedAtMs) < CONTENT_CACHE_TTL_MS) {
    return cached.data;
  }
  try {
    const res = await fetch(`${GITHUB_API_BASE}/repos/${repo}/contents/${encodePathSegments(fullPath)}?ref=main`, {
      headers: githubHeaders(token, 'application/vnd.github.raw+json'),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const content = await res.text();
    const result = {
      ok: true,
      projectSlug: cleanProj,
      path: fullPath,
      htmlUrl: `https://github.com/${repo}/blob/main/${encodePathSegments(fullPath)}`,
      content,
    };
    if (contentCache.size > 100) {
      const firstKey = contentCache.keys().next().value;
      if (firstKey) contentCache.delete(firstKey);
    }
    contentCache.set(cacheKey, { fetchedAtMs: nowMs, data: result });
    return result;
  } catch {
    return null;
  }
}

function normalizePlaneCrewType(raw) {
  const s = String(raw || '').toLowerCase();
  if (/\b(utility|bare|solo|express)\b/.test(s)) return 'utility';
  if (/\b(roadwork|corhub|coach)\b/.test(s)) return 'roadwork';
  return 'roadwork';
}

/**
 * Parse plane definitions (`slug`, `name`, `crewType`, `owns`) from a project's `geometry.md`.
 * Supports `### Plane: <name>` sections (matching voice-standup & project-factory.sh) as well
 * as summary Markdown tables.
 */
export function parseGeometryPlanes(markdown = '') {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const bySlug = new Map();

  // 1. Parse `### Plane: <name>` sections
  const sectionRe = /^#{2,4}\s+Plane:\s*(.+?)\s*$/gim;
  const matches = [];
  let m;
  while ((m = sectionRe.exec(text)) !== null) {
    matches.push({ name: m[1].trim(), start: m.index + m[0].length, headerStart: m.index });
  }
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const end = i + 1 < matches.length ? matches[i + 1].headerStart : text.length;
    const block = text.slice(cur.start, end);
    const slugMatch = block.match(/^\s*[-*]\s*\*?\*?Crew\s+Slug:?\*?\*?\s*`?([a-z0-9][a-z0-9-]{0,62})`?/im);
    const rawSlug = slugMatch ? slugMatch[1].toLowerCase() : cur.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!VALID_SLUG_RE.test(rawSlug)) continue;
    const typeMatch = block.match(/^\s*[-*]\s*\*?\*?Crew\s+Type:?\*?\*?\s*(.+)$/im);
    const ownsMatch = block.match(/^\s*[-*]\s*\*?\*?Owns:?\*?\*?\s*(.+)$/im);
    bySlug.set(rawSlug, {
      slug: rawSlug,
      name: cur.name.replace(/`/g, ''),
      crewType: normalizePlaneCrewType(typeMatch ? typeMatch[1] : ''),
      owns: ownsMatch ? ownsMatch[1].trim().slice(0, 140) : '',
    });
  }

  // 2. Fallback: parse Markdown tables containing a `Crew Slug` column
  if (bySlug.size === 0) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length - 2; i++) {
      if (!lines[i].includes('|') || !/crew\s*slug/i.test(lines[i])) continue;
      const headers = lines[i].split('|').map((c) => c.trim().toLowerCase()).filter(Boolean);
      const slugIdx = headers.findIndex((h) => h.includes('slug'));
      const typeIdx = headers.findIndex((h) => h.includes('type'));
      const nameIdx = headers.findIndex((h) => h.includes('plane') || h.includes('name'));
      const ownsIdx = headers.findIndex((h) => h.includes('own') || h.includes('scope'));
      if (slugIdx < 0) continue;
      for (let j = i + 2; j < lines.length; j++) {
        if (!lines[j].includes('|')) break;
        const cells = lines[j].split('|').map((c) => c.trim()).filter((_, idx, arr) => !(idx === 0 && arr[0] === '') && !(idx === arr.length - 1 && arr[arr.length - 1] === ''));
        const rawSlug = String(cells[slugIdx] || '').replace(/`/g, '').trim().toLowerCase();
        if (!VALID_SLUG_RE.test(rawSlug)) continue;
        bySlug.set(rawSlug, {
          slug: rawSlug,
          name: String((nameIdx >= 0 ? cells[nameIdx] : '') || rawSlug).replace(/`/g, '').trim(),
          crewType: normalizePlaneCrewType(typeIdx >= 0 ? cells[typeIdx] : ''),
          owns: String((ownsIdx >= 0 ? cells[ownsIdx] : '') || '').slice(0, 140),
        });
      }
      break;
    }
  }

  return Array.from(bySlug.values());
}

/**
 * Compute the next unused `<dir>/<stem>.r<N>.md` archive path for a doc
 * being superseded, given the set of currently existing paths in the tree.
 */
export function computeNextRevisionPath(filePath, existingPaths = new Set()) {
  const clean = String(filePath || '').trim().replace(/^\/+/, '');
  const slashIdx = clean.lastIndexOf('/');
  const dir = slashIdx >= 0 ? clean.slice(0, slashIdx) : '';
  const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  const extMatch = base.match(/(\.[^.]+)$/);
  const ext = extMatch ? extMatch[1] : '.md';
  const stem = extMatch ? base.slice(0, -ext.length) : base;
  const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedExt = ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = dir ? `${dir}/` : '';
  const revRe = new RegExp(`^${escapedStem}\\.r(\\d+)${escapedExt}$`);

  let maxRev = 0;
  for (const p of existingPaths) {
    if (prefix && !p.startsWith(prefix)) continue;
    const rel = prefix ? p.slice(prefix.length) : p;
    if (rel.includes('/')) continue;
    const m = rel.match(revRe);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n > maxRev) maxRev = n;
    }
  }
  const nextPath = `${prefix}${stem}.r${maxRev + 1}${ext}`;
  if (existingPaths instanceof Set) existingPaths.add(nextPath);
  return nextPath;
}

/**
 * Atomically commit one or more validated Markdown files into `SUPER_DOCS_REPO`
 * using the GitHub Git Data API (1 single commit for the whole bundle).
 * When `preserveRevisions` is true (default), any existing file whose content
 * changes is preserved alongside the new file as `<stem>.r1.md`, `<stem>.r2.md`,
 * etc., using its existing Git blob SHA in the same atomic commit.
 * Requires `SUPER_DOCS_RW_TOKEN` (fine-grained PAT scoped strictly to `super-docs`
 * with Contents: Read & Write).
 */
export async function commitFilesToSuperDocs(
  env = {},
  files = [],
  { message = 'super: import voice stand-up bundle', preserveRevisions = true } = {}
) {
  const token = resolveDocsWriteToken(env);
  const candidates = resolveDocsRepoCandidates(env);
  if (!token) {
    const err = new Error('SUPER_DOCS_RW_TOKEN is not configured on CC Dispatch Works.');
    err.status = 503;
    throw err;
  }
  if (!candidates.length) {
    const err = new Error('SUPER_DOCS_REPO is not configured on CC Dispatch Works.');
    err.status = 503;
    throw err;
  }
  if (!Array.isArray(files) || files.length === 0) {
    const err = new Error('No files to commit.');
    err.status = 400;
    throw err;
  }

  const repo = candidates[0];
  const ghJson = async (urlPath, { method = 'GET', body } = {}) => {
    const res = await fetch(`${GITHUB_API_BASE}${urlPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'cc-dispatch-super-docs-writer',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { message: text };
    }
    if (!res.ok) {
      const err = new Error(`GitHub API ${method} ${urlPath} failed (${res.status}): ${parsed?.message || text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return parsed;
  };

  // 1. Resolve default branch & current HEAD commit
  const repoInfo = await ghJson(`/repos/${repo}`);
  const branch = String(repoInfo?.default_branch || 'main').trim() || 'main';
  const refData = await ghJson(`/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
  const headSha = String(refData?.object?.sha || '').trim();
  if (!headSha) throw new Error(`Could not resolve HEAD sha for ${repo}@${branch}`);

  const headCommit = await ghJson(`/repos/${repo}/git/commits/${headSha}`);
  const baseTreeSha = String(headCommit?.tree?.sha || '').trim();
  if (!baseTreeSha) throw new Error(`Could not resolve base tree sha for ${repo}@${headSha}`);

  // 1b. Fetch existing recursive tree when preserving prior revisions
  const existingBlobShas = new Map();
  const existingPaths = new Set();
  if (preserveRevisions) {
    try {
      const treeData = await ghJson(`/repos/${repo}/git/trees/${baseTreeSha}?recursive=1`);
      for (const item of Array.isArray(treeData?.tree) ? treeData.tree : []) {
        if (item && item.type === 'blob' && typeof item.path === 'string' && typeof item.sha === 'string') {
          existingBlobShas.set(item.path, item.sha);
          existingPaths.add(item.path);
        }
      }
    } catch {
      // Best-effort: if tree inspection fails, proceed without archiving
    }
  }

  // 2. Create blobs for each file in parallel and archive any superseded existing docs
  const createdBlobs = await Promise.all(files.map(async (f) => {
    const content = String(f.content || '');
    const blob = await ghJson(`/repos/${repo}/git/blobs`, {
      method: 'POST',
      body: { content, encoding: 'utf-8' },
    });
    return { path: f.path, sha: blob.sha };
  }));

  const treeEntries = [];
  const revisionsArchived = [];
  for (const item of createdBlobs) {
    if (preserveRevisions && existingBlobShas.has(item.path)) {
      const prevSha = existingBlobShas.get(item.path);
      if (prevSha && prevSha !== item.sha) {
        const revPath = computeNextRevisionPath(item.path, existingPaths);
        treeEntries.push({
          path: revPath,
          mode: '100644',
          type: 'blob',
          sha: prevSha,
        });
        revisionsArchived.push(revPath);
      }
    }
    treeEntries.push({
      path: item.path,
      mode: '100644',
      type: 'blob',
      sha: item.sha,
    });
  }

  // 3. Create new tree & commit, then fast-forward branch ref
  const newTree = await ghJson(`/repos/${repo}/git/trees`, {
    method: 'POST',
    body: { base_tree: baseTreeSha, tree: treeEntries },
  });
  const newCommit = await ghJson(`/repos/${repo}/git/commits`, {
    method: 'POST',
    body: {
      message: String(message || 'super: import voice stand-up bundle').slice(0, 200),
      tree: newTree.sha,
      parents: [headSha],
    },
  });
  await ghJson(`/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    body: { sha: newCommit.sha, force: false },
  });

  resetDocsCache();
  return {
    repo,
    branch,
    commitSha: newCommit.sha,
    shortSha: String(newCommit.sha || '').slice(0, 7),
    commitUrl: `https://github.com/${repo}/commit/${newCommit.sha}`,
    fileCount: files.length,
    filePaths: files.map((f) => f.path),
    revisionsArchived,
  };
}
