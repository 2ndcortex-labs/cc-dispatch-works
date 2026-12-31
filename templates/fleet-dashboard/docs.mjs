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
  ['@project/commissioner_notes.md', 2],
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
  return cleanToken(env.SUPER_DOCS_RO_TOKEN || env.SUPER_DOCS_RW_TOKEN || env.GITHUB_ADMIN_TOKEN);
}

function resolveDocsWriteToken(env = {}) {
  return cleanToken(env.SUPER_DOCS_RW_TOKEN || env.GITHUB_ADMIN_TOKEN);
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
    return { enabled: false, needsToken: false, repo: '', bySlug: {}, projects: {}, guidebooks: [], error: '' };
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
      guidebooks: [],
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
  const projectGuidebooks = {};
  const projectCrews = {};
  const guidebookEntries = [];
  let sharedPlaybook = null;

  for (const item of tree) {
    if (!item || item.type !== 'blob' || typeof item.path !== 'string') continue;

    // 0a. Works-wide Shared Playbook: shared/PLAYBOOK.md
    if (item.path === 'shared/PLAYBOOK.md') {
      sharedPlaybook = {
        relPath: 'PLAYBOOK.md',
        path: 'shared/PLAYBOOK.md',
        label: 'PLAYBOOK',
        htmlUrl: `https://github.com/${activeRepo}/blob/main/shared/PLAYBOOK.md`,
        editUrl: `https://github.com/${activeRepo}/edit/main/shared/PLAYBOOK.md`,
      };
      continue;
    }

    // 0. Works-wide Guidebook Templates: guidebooks/<kebab-slug>.md (strictly top-level, never .source.md)
    const gbMatch = item.path.match(/^guidebooks\/([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/);
    if (gbMatch) {
      const slug = gbMatch[1];
      const fullPath = `guidebooks/${slug}.md`;
      const encodedFull = encodePathSegments(fullPath);
      guidebookEntries.push({
        slug,
        name: slug,
        path: fullPath,
        sha: String(item.sha || ''),
        htmlUrl: `https://github.com/${activeRepo}/blob/main/${encodedFull}`,
        editUrl: `https://github.com/${activeRepo}/edit/main/${encodedFull}`,
      });
      continue;
    }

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

    // 1b. Project-level mandated guidebooks (Commissioner jurisdiction): projects/<project>/guidebooks/<slug>.md
    const projGbMatch = item.path.match(/^projects\/([a-z0-9][a-z0-9-]{0,62})\/guidebooks\/([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/);
    if (projGbMatch) {
      const project = projGbMatch[1].toLowerCase();
      const slug = projGbMatch[2];
      const relPath = `guidebooks/${slug}.md`;
      const fullPath = `projects/${project}/${relPath}`;
      if (!projectGuidebooks[project]) projectGuidebooks[project] = new Map();
      projectGuidebooks[project].set(slug, {
        slug,
        relPath,
        path: fullPath,
        label: slug,
        sha: String(item.sha || ''),
        htmlUrl: `https://github.com/${activeRepo}/blob/main/${encodePathSegments(fullPath)}`,
        editUrl: `https://github.com/${activeRepo}/edit/main/${encodePathSegments(fullPath)}`,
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

  // Drop stale legacy flat crews/<slug>/* or workers/<slug>/* files whenever a crew
  // already exists in the 2-tier projects/<project>/crews/<slug>/ hierarchy.
  for (const slug of Object.keys(slugProject)) {
    const map = bySlugMap[slug];
    if (!map) continue;
    for (const [k, entry] of map.entries()) {
      if (!entry.project) {
        map.delete(k);
      }
    }
  }

  // Attach parent project's northstar/manifesto/geometry docs to each nested crew's index
  // (used by getWorkerDocContent('@project/...'); UI renders project docs at the Project tier only)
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
  for (const project of new Set([...Object.keys(projectTopDocs), ...Object.keys(projectGuidebooks), ...Object.keys(projectCrews)])) {
    projects[project] = {
      crews: Array.from(projectCrews[project] || []).sort(),
      docs: Array.from((projectTopDocs[project] || new Map()).values())
        .sort((a, b) => docSortKey(`@project/${a.fileName}`).localeCompare(docSortKey(`@project/${b.fileName}`)))
        .map((d) => ({
          relPath: d.fileName,
          path: d.fullPath,
          label: d.fileName.replace(/\.md$/i, ''),
          htmlUrl: `https://github.com/${activeRepo}/blob/main/${encodePathSegments(d.fullPath)}`,
          editUrl: `https://github.com/${activeRepo}/edit/main/${encodePathSegments(d.fullPath)}`,
        })),
      guidebooks: Array.from((projectGuidebooks[project] || new Map()).values())
        .sort((a, b) => a.slug.localeCompare(b.slug)),
    };
  }

  guidebookEntries.sort((a, b) => a.slug.localeCompare(b.slug));

  const summary = {
    enabled: true,
    needsToken: false,
    repo: activeRepo,
    fetchedAt: new Date(nowMs).toISOString(),
    bySlug,
    projects,
    guidebooks: guidebookEntries,
    sharedPlaybook,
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
  if (!VALID_SLUG_RE.test(cleanProj) || !/^(?:guidebooks\/)?[A-Za-z0-9._-]+\.md$/i.test(cleanFile)) return null;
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
      relPath: cleanFile,
      path: fullPath,
      htmlUrl: `https://github.com/${repo}/blob/main/${encodePathSegments(fullPath)}`,
      editUrl: `https://github.com/${repo}/edit/main/${encodePathSegments(fullPath)}`,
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

export async function getSharedDocContent(env = {}, fileName = 'PLAYBOOK.md', { forceFresh = false, nowMs = Date.now() } = {}) {
  const cleanFile = String(fileName || '').trim().replace(/^\/+/, '');
  if (!/^[A-Za-z0-9._-]+\.md$/i.test(cleanFile)) return null;
  const candidates = resolveDocsRepoCandidates(env);
  if (!candidates.length) return null;
  const repo = candidates[0];
  const token = resolveDocsToken(env);
  const fullPath = `shared/${cleanFile}`;
  const cacheKey = `shared:${repo}:${fullPath}`;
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
      relPath: cleanFile,
      path: fullPath,
      htmlUrl: `https://github.com/${repo}/blob/main/${encodePathSegments(fullPath)}`,
      editUrl: `https://github.com/${repo}/edit/main/${encodePathSegments(fullPath)}`,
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

// ---------------------------------------------------------------------------
// Works-Wide Roadwork Guidebook Templates Store (Membrane-Pure Read-Only)
// Reads strictly top-level `guidebooks/<kebab-slug>.md` files from super-docs.
// Never exposes projects/, crews/, shared/, or any file failing Roadwork form.
// ---------------------------------------------------------------------------

const VALID_GUIDEBOOK_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const GUIDEBOOK_CORE_HEADINGS = ['Standards', 'Vendors', 'Judgements', 'Sources', 'Changelog'];
const GUIDEBOOK_ALL_CORE = new Set(['Standards', 'Stack', 'Vendors', 'Judgements', 'Sources', 'Changelog']);

export function validateGuidebookTemplateForm(text = '') {
  const lines = String(text || '').split(/\r?\n/);
  let body = lines;
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end < 0) return 'header block has no closing "---" line';
    const keys = new Map();
    for (const l of lines.slice(1, end)) {
      const m = l.match(/^([A-Za-z0-9_-]+):[ \t]*(.*?)[ \t]*$/);
      if (!m) return `header block line is not "key: value"`;
      const q = m[2].match(/^"(.*)"$/);
      keys.set(m[1], q ? q[1] : m[2]);
    }
    const kind = keys.get('kind');
    if (kind !== undefined && kind !== '' && kind !== 'template') {
      return `template kind must be "template" or empty (got "${kind}")`;
    }
    body = lines.slice(end + 1);
  }
  if (!(body[0] || '').startsWith('# Guidebook: ')) {
    return 'first line after header block must start with "# Guidebook: "';
  }
  const headings = body.filter((l) => l.startsWith('## ')).map((l) => l.slice(3).trim());
  const core = headings.filter((x) => GUIDEBOOK_ALL_CORE.has(x));
  if (core.filter((x) => x !== 'Stack').join('\n') !== GUIDEBOOK_CORE_HEADINGS.join('\n')) {
    return 'headings are not ## Standards, ## Vendors, ## Judgements, ## Sources and ## Changelog, in that order';
  }
  const ji = headings.indexOf('Judgements');
  const si = headings.indexOf('Sources');
  const stray = headings.findIndex((x, idx) => !GUIDEBOOK_ALL_CORE.has(x) && (idx < ji || idx > si));
  if (stray >= 0) {
    return `heading ## ${headings[stray]} does not stand between ## Judgements and ## Sources`;
  }
  if (core.includes('Stack') && (core.length !== 6 || headings[1] !== 'Stack')) {
    return '## Stack does not stand once between ## Standards and ## Vendors';
  }
  return null;
}

export function parseGuidebookTemplateMeta(slug, text = '', sha = '') {
  const lines = String(text || '').split(/\r?\n/);
  let body = lines;
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) body = lines.slice(end + 1);
  }
  const titleLine = body.find((l) => l.startsWith('# Guidebook: ')) || '';
  const title = titleLine.slice('# Guidebook: '.length).trim() || slug;
  const archLine = body.find((l) => /^\*\*Architectures:\*\*/i.test(l)) || '';
  const architectures = archLine.replace(/^\*\*Architectures:\*\*\s*/i, '').trim() || 'none';
  const sections = body.filter((l) => l.startsWith('## ')).map((l) => l.slice(3).trim());
  const itemSections = sections.filter((s) => !GUIDEBOOK_ALL_CORE.has(s));

  // Extract first non-metadata prose line between title and first ## section as summary
  let summary = '';
  for (const l of body.slice(1)) {
    const t = l.trim();
    if (!t) continue;
    if (t.startsWith('## ')) break;
    if (/^_Guidebook\b/i.test(t) || /^\*\*Architectures:\*\*/i.test(t)) continue;
    summary = t.replace(/^[-*]\s+/, '').trim();
    break;
  }

  return {
    name: slug,
    slug,
    title,
    architectures,
    summary,
    sections,
    itemSections,
    sha: String(sha || ''),
  };
}

async function fetchGuidebookRawContent(env, repo, slug, sha = '', { forceFresh = false, nowMs = Date.now() } = {}) {
  const token = resolveDocsToken(env);
  const cacheKey = `${repo}:guidebooks/${slug}.md:${sha || 'latest'}`;
  const cached = contentCache.get(cacheKey);
  if (!forceFresh && cached && (nowMs - cached.fetchedAtMs) < CONTENT_CACHE_TTL_MS) {
    return cached.content;
  }

  const encodedPath = encodePathSegments(`guidebooks/${slug}.md`);
  const url = `${GITHUB_API_BASE}/repos/${repo}/contents/${encodedPath}?ref=main`;
  const res = await fetch(url, {
    headers: githubHeaders(token, 'application/vnd.github.raw+json'),
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`GitHub raw fetch returned HTTP ${res.status} for guidebooks/${slug}.md`);
  }
  const raw = await res.text();
  if (raw.length > MAX_PREVIEW_BYTES) {
    throw new Error(`Guidebook template "${slug}" exceeds maximum size (${MAX_PREVIEW_BYTES} bytes).`);
  }
  contentCache.set(cacheKey, { fetchedAtMs: nowMs, content: raw });
  return raw;
}

async function computeTemplatesEtag(items = []) {
  const payload = items.map((t) => `${t.slug}:${t.sha || ''}`).join('|');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 24);
  return `"gb-${items.length}-${hex}"`;
}

export async function listGuidebookTemplates(
  env = {},
  { query = '', arch = '', section = '', slugs = [], includeContent = false, forceFresh = false, baseUrl = '', nowMs = Date.now() } = {}
) {
  const summary = await listFleetWorkerDocs(env, { forceFresh, nowMs });
  if (!summary.enabled) {
    return {
      ok: false,
      enabled: false,
      error: summary.error || 'SUPER_DOCS_REPO is not configured or unreadable.',
      count: 0,
      etag: '"gb-0"',
      templates: [],
    };
  }

  const repo = summary.repo;
  const entries = Array.isArray(summary.guidebooks) ? summary.guidebooks : [];
  const requestedSlugs = Array.isArray(slugs)
    ? new Set(slugs.map((s) => String(s || '').trim().toLowerCase()).filter((s) => VALID_GUIDEBOOK_SLUG_RE.test(s)))
    : new Set();

  const candidateEntries = requestedSlugs.size > 0
    ? entries.filter((e) => requestedSlugs.has(e.slug))
    : entries;

  const loaded = await Promise.all(candidateEntries.map(async (entry) => {
    try {
      const content = await fetchGuidebookRawContent(env, repo, entry.slug, entry.sha, { forceFresh, nowMs });
      if (content === null) return null;
      const fault = validateGuidebookTemplateForm(content);
      if (fault) return null;
      const meta = parseGuidebookTemplateMeta(entry.slug, content, entry.sha);
      return {
        ...meta,
        content,
        htmlUrl: entry.htmlUrl,
        editUrl: entry.editUrl,
      };
    } catch {
      return null;
    }
  }));

  const q = String(query || '').trim().toLowerCase();
  const archFilter = String(arch || '').trim().toLowerCase();
  const sectionFilter = String(section || '').trim().toLowerCase();
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');

  const filtered = loaded
    .filter(Boolean)
    .filter((item) => {
      if (archFilter && !item.architectures.toLowerCase().includes(archFilter)) return false;
      if (sectionFilter && !item.sections.some((s) => s.toLowerCase().includes(sectionFilter))) return false;
      if (q) {
        const hay = `${item.slug}\n${item.title}\n${item.architectures}\n${item.summary}\n${item.sections.join(' ')}\n${item.content}`.toLowerCase();
        const terms = q.split(/\s+/).filter(Boolean);
        if (!terms.every((t) => hay.includes(t))) return false;
      }
      return true;
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));

  const etag = await computeTemplatesEtag(filtered);
  const templates = filtered.map((item) => {
    const out = {
      name: item.name,
      slug: item.slug,
      title: item.title,
      architectures: item.architectures,
      summary: item.summary,
      sections: item.sections,
      itemSections: item.itemSections,
      sha: item.sha,
    };
    if (cleanBase) {
      out.url = `${cleanBase}/api/guidebook-templates/${encodeURIComponent(item.slug)}`;
      out.rawUrl = `${cleanBase}/api/guidebook-templates/${encodeURIComponent(item.slug)}?format=raw`;
    }
    if (includeContent) {
      out.content = item.content;
    }
    return out;
  });

  return {
    ok: true,
    enabled: true,
    count: templates.length,
    etag,
    templates,
  };
}

export async function getGuidebookTemplate(env = {}, rawSlug = '', { forceFresh = false, nowMs = Date.now() } = {}) {
  const slug = String(rawSlug || '').trim().toLowerCase();
  if (!VALID_GUIDEBOOK_SLUG_RE.test(slug)) {
    const err = new Error('Invalid guidebook template slug (must be kebab-case).');
    err.status = 400;
    throw err;
  }
  const summary = await listFleetWorkerDocs(env, { forceFresh, nowMs });
  if (!summary.enabled) {
    const err = new Error(summary.error || 'SUPER_DOCS_REPO is not configured or unreadable.');
    err.status = 503;
    throw err;
  }
  const entry = (Array.isArray(summary.guidebooks) ? summary.guidebooks : []).find((g) => g.slug === slug);
  if (!entry) return null;

  const content = await fetchGuidebookRawContent(env, summary.repo, slug, entry.sha, { forceFresh, nowMs });
  if (content === null) return null;
  const fault = validateGuidebookTemplateForm(content);
  if (fault) return null;
  const meta = parseGuidebookTemplateMeta(slug, content, entry.sha);
  return {
    ...meta,
    content,
  };
}

export function resolveGitHubOwner(env = {}) {
  const explicit = String(env.GITHUB_ORG || '').trim().replace(/^\/+|\/+$/g, '');
  if (explicit && !explicit.includes('/')) return explicit;
  const docsRepo = cleanDocsRepo(env.SUPER_DOCS_REPO);
  if (docsRepo && docsRepo.includes('/')) {
    return docsRepo.split('/')[0].trim();
  }
  const fallback = String(env.ROSTER_NAME || env.ORG_NAME || '').trim().replace(/^\/+|\/+$/g, '');
  return fallback && !fallback.includes('/') ? fallback : '';
}

/**
 * Resolve the prefix for auto-created private nexus repositories (`<owner>/<prefix><crewSlug>`).
 * - Always begins with `nexus-` (per Corhub Directive 2) and ends with `-`.
 * - If `NEXUS_REPO_PREFIX` is explicitly set, honors it (normalizing to `nexus-...-`).
 * - If multiple Works share the same GitHub Org (`ORG_NAME`/`ROSTER_NAME` differs from `GITHUB_ORG`),
 *   auto-scopes to `nexus-<worksSlug>-` so two Works on the same GH org never collide on `nexus-<crewSlug>`.
 * - When single Works matches the GitHub Org (legacy/default), returns `nexus-`.
 */
export function resolveNexusRepoPrefix(env = {}) {
  const explicit = String(env.NEXUS_REPO_PREFIX || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (explicit) {
    const withStart = explicit.startsWith('nexus-') ? explicit : `nexus-${explicit.replace(/^-+/, '')}`;
    return withStart.endsWith('-') ? withStart : `${withStart}-`;
  }
  const ghOwner = resolveGitHubOwner(env).toLowerCase();
  const worksName = String(env.ROSTER_NAME || env.ORG_NAME || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  if (ghOwner && worksName && worksName !== ghOwner) {
    return `nexus-${worksName}-`;
  }
  return 'nexus-';
}

export function hasGitHubAdminToken(env = {}) {
  return Boolean(cleanToken(env.GITHUB_ADMIN_TOKEN));
}

function formatNexusRepoResult(data, { owner, repo, created, reused }) {
  const fullName = String(data?.full_name || `${owner}/${repo}`);
  return {
    ok: true,
    created: Boolean(created),
    reused: Boolean(reused),
    owner,
    repo,
    fullName,
    htmlUrl: String(data?.html_url || `https://github.com/${fullName}`),
    cloneUrl: String(data?.clone_url || `https://github.com/${fullName}.git`),
    private: data?.private !== false,
    defaultBranch: String(data?.default_branch || 'main'),
  };
}

/**
 * Idempotently ensure private `<owner>/nexus-<crewSlug>` exists with an initial `README.md` on `main`
 * (the exact empty-seed state Corhub / Roadwork requires on first launch).
 *
 * Non-fatal when `GITHUB_ADMIN_TOKEN` is unset: returns `{ ok: false, skipped: true, reason }`.
 */
export async function ensureNexusRepo(
  env = {},
  rawSlug = '',
  { projectSlug = '', apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}
) {
  const slug = String(rawSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug)) {
    return { ok: false, skipped: false, error: 'Invalid crew slug for nexus repo creation.' };
  }
  const token = cleanToken(env.GITHUB_ADMIN_TOKEN);
  if (!token) {
    return {
      ok: false,
      skipped: true,
      reason: 'GITHUB_ADMIN_TOKEN is not configured on CC Dispatch Works (add SCL_GITHUB_ADMIN_TOKEN in GSM and re-run deploy-dispatch.sh).',
    };
  }
  const owner = resolveGitHubOwner(env);
  if (!owner) {
    return {
      ok: false,
      skipped: true,
      reason: 'Could not determine GitHub owner/org (set SUPER_DOCS_REPO or ORG_NAME).',
    };
  }

  const prefix = resolveNexusRepoPrefix(env);
  const repo = `${prefix}${slug}`;
  const fullName = `${owner}/${repo}`;
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const repoUrl = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  // 1. Check if repo already exists (idempotent reuse)
  const checkRes = await fetchImpl(repoUrl, {
    method: 'GET',
    headers: githubHeaders(token),
  });
  if (checkRes.ok) {
    const existing = await checkRes.json().catch(() => ({}));
    return formatNexusRepoResult(existing, { owner, repo, created: false, reused: true });
  }
  if (checkRes.status !== 404) {
    const errBody = await checkRes.json().catch(() => ({}));
    return {
      ok: false,
      skipped: false,
      status: checkRes.status,
      owner,
      repo,
      fullName,
      error: `GitHub lookup for ${fullName} failed (HTTP ${checkRes.status}): ${errBody.message || 'unexpected error'}`,
    };
  }

  // 2. Create private repo initialized with README.md on main
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  const payload = {
    name: repo,
    description: cleanProject
      ? `Roadwork nexus repo for Crew "${slug}" (Road Project: ${cleanProject})`
      : `Roadwork nexus repo for Crew "${slug}"`,
    private: true,
    auto_init: true,
  };
  const createHeaders = {
    ...githubHeaders(token),
    'Content-Type': 'application/json',
  };

  let createRes = await fetchImpl(`${base}/orgs/${encodeURIComponent(owner)}/repos`, {
    method: 'POST',
    headers: createHeaders,
    body: JSON.stringify(payload),
  });

  // Personal GitHub accounts return 404 on /orgs/<owner>/repos; fall back to /user/repos
  if (createRes.status === 404) {
    createRes = await fetchImpl(`${base}/user/repos`, {
      method: 'POST',
      headers: createHeaders,
      body: JSON.stringify(payload),
    });
  }

  if (createRes.ok) {
    const created = await createRes.json().catch(() => ({}));
    return formatNexusRepoResult(created, { owner, repo, created: true, reused: false });
  }

  // Handle race condition if repo already exists (HTTP 422)
  if (createRes.status === 422) {
    const recheckRes = await fetchImpl(repoUrl, {
      method: 'GET',
      headers: githubHeaders(token),
    });
    if (recheckRes.ok) {
      const existing = await recheckRes.json().catch(() => ({}));
      return formatNexusRepoResult(existing, { owner, repo, created: false, reused: true });
    }
  }

  const errBody = await createRes.json().catch(() => ({}));
  return {
    ok: false,
    skipped: false,
    status: createRes.status,
    owner,
    repo,
    fullName,
    error: `GitHub create for ${fullName} failed (HTTP ${createRes.status}): ${errBody.message || 'check SCL_GITHUB_ADMIN_TOKEN permissions (Administration + Contents: Read & Write)'}`,
  };
}

const VALID_GH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Parse a GitHub repository reference (`https://github.com/owner/repo(.git)`, `owner/repo`, or bare `repo`
 * when `defaultOwner` is provided) into normalized GitHub fields.
 */
export function parseGitHubRepoInput(raw = '', defaultOwner = '') {
  let s = String(raw || '').trim();
  if (!s) return null;
  s = s.replace(/^git@github\.com:/i, '');
  s = s.replace(/^https?:\/\/(?:www\.)?github\.com\//i, '');
  s = s.replace(/\.git$/i, '');
  s = s.replace(/^\/+|\/+$/g, '');
  const parts = s.split('/').filter(Boolean);
  let owner = '';
  let repoName = '';
  if (parts.length === 1) {
    owner = String(defaultOwner || '').trim();
    repoName = parts[0];
  } else if (parts.length >= 2) {
    owner = parts[0];
    repoName = parts[1];
  } else {
    return null;
  }
  if (!VALID_GH_SEGMENT_RE.test(owner) || !VALID_GH_SEGMENT_RE.test(repoName)) {
    return null;
  }
  if (repoName === '.' || repoName === '..' || owner === '.' || owner === '..') {
    return null;
  }
  const fullName = `${owner}/${repoName}`;
  return {
    owner,
    repoName,
    fullName,
    htmlUrl: `https://github.com/${fullName}`,
    cloneUrl: `https://github.com/${fullName}.git`,
  };
}

/**
 * Idempotently ensure a private GitHub repository (`owner/repoName`) exists for a Road Project,
 * initialized with `README.md` on `main` when newly created.
 */
export async function ensureProjectGitHubRepo(
  env = {},
  {
    owner = '',
    repoName = '',
    description = '',
    privateRepo = true,
    autoInit = true,
    tokenOverride = '',
    apiBase = GITHUB_API_BASE,
    fetchImpl = fetch,
  } = {}
) {
  const parsed = parseGitHubRepoInput(owner ? `${owner}/${repoName}` : repoName, resolveGitHubOwner(env));
  if (!parsed) {
    return { ok: false, skipped: false, error: 'Invalid GitHub owner/repo name.' };
  }
  const token = cleanToken(tokenOverride || env.GITHUB_ADMIN_TOKEN);
  if (!token) {
    return {
      ok: false,
      skipped: true,
      reason: 'No GitHub org token configured (set Project Target Org token or SCL_GITHUB_ADMIN_TOKEN on Works).',
    };
  }
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const repoUrl = `${base}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repoName)}`;

  const checkRes = await fetchImpl(repoUrl, {
    method: 'GET',
    headers: githubHeaders(token),
  });
  if (checkRes.ok) {
    const existing = await checkRes.json().catch(() => ({}));
    return formatNexusRepoResult(existing, { owner: parsed.owner, repo: parsed.repoName, created: false, reused: true });
  }
  if (checkRes.status !== 404) {
    const errBody = await checkRes.json().catch(() => ({}));
    return {
      ok: false,
      skipped: false,
      status: checkRes.status,
      owner: parsed.owner,
      repo: parsed.repoName,
      fullName: parsed.fullName,
      error: `GitHub lookup for ${parsed.fullName} failed (HTTP ${checkRes.status}): ${errBody.message || 'unexpected error'}`,
    };
  }

  const payload = {
    name: parsed.repoName,
    description: String(description || '').trim().slice(0, 300),
    private: privateRepo !== false,
    auto_init: autoInit !== false,
  };
  const createHeaders = {
    ...githubHeaders(token),
    'Content-Type': 'application/json',
  };
  let createRes = await fetchImpl(`${base}/orgs/${encodeURIComponent(parsed.owner)}/repos`, {
    method: 'POST',
    headers: createHeaders,
    body: JSON.stringify(payload),
  });
  if (createRes.status === 404) {
    createRes = await fetchImpl(`${base}/user/repos`, {
      method: 'POST',
      headers: createHeaders,
      body: JSON.stringify(payload),
    });
  }
  if (createRes.ok) {
    const created = await createRes.json().catch(() => ({}));
    return formatNexusRepoResult(created, { owner: parsed.owner, repo: parsed.repoName, created: true, reused: false });
  }
  if (createRes.status === 422) {
    const recheckRes = await fetchImpl(repoUrl, {
      method: 'GET',
      headers: githubHeaders(token),
    });
    if (recheckRes.ok) {
      const existing = await recheckRes.json().catch(() => ({}));
      return formatNexusRepoResult(existing, { owner: parsed.owner, repo: parsed.repoName, created: false, reused: true });
    }
  }
  const errBody = await createRes.json().catch(() => ({}));
  return {
    ok: false,
    skipped: false,
    status: createRes.status,
    owner: parsed.owner,
    repo: parsed.repoName,
    fullName: parsed.fullName,
    error: `GitHub create for ${parsed.fullName} failed (HTTP ${createRes.status}): ${errBody.message || 'check SCL_GITHUB_ADMIN_TOKEN permissions'}`,
  };
}

const INTERNAL_WORKS_REPO_NAMES = new Set([
  'cc-dispatch-super-docs',
  'cc-dispatch-guidebooks',
  'roadwork-guidebook-templates',
  'super-docs',
  'cc-dispatch-works',
  'cc-dispatch-super',
  'cc-dispatch-commissioners',
  'cc-super',
  'corhub',
]);

export function isGuidebooksTemplateRepoName(repoName = '') {
  const n = String(repoName || '').trim().toLowerCase();
  if (!n) return false;
  return (
    n === 'cc-dispatch-guidebooks' ||
    n.startsWith('cc-dispatch-guidebooks-') ||
    n === 'roadwork-guidebook-templates' ||
    n.startsWith('roadwork-guidebook-templates-')
  );
}

/**
 * List existing repositories in a GitHub org (or personal user account) for Target repo auto-population.
 * Filters out internal Works repos (`nexus-*`, `super-docs`, `cc-dispatch-works`, `cc-super`, `corhub`).
 */
export async function listGitHubOrgRepos(
  env = {},
  {
    orgName = '',
    tokenOverride = '',
    includeInternal = false,
    apiBase = GITHUB_API_BASE,
    fetchImpl = fetch,
  } = {}
) {
  const owner = String(orgName || resolveGitHubOwner(env) || '').trim().replace(/^@/, '');
  if (!owner) {
    return { ok: false, owner: '', repos: [], error: 'No GitHub org configured.' };
  }
  const token = cleanToken(tokenOverride || env.GITHUB_ADMIN_TOKEN);
  if (!token) {
    return { ok: false, skipped: true, owner, repos: [], error: 'No GitHub token configured for ' + owner };
  }
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const headers = githubHeaders(token);

  let res = await fetchImpl(
    `${base}/orgs/${encodeURIComponent(owner)}/repos?per_page=100&sort=updated&direction=desc`,
    { method: 'GET', headers }
  );
  if (res.status === 404) {
    // Personal user account fallback: use /user/repos?affiliation=owner to include private repos owned by this user
    res = await fetchImpl(
      `${base}/user/repos?per_page=100&sort=updated&direction=desc&affiliation=owner`,
      { method: 'GET', headers }
    );
  }
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    return {
      ok: false,
      owner,
      status: res.status,
      repos: [],
      error: `GitHub repo list for ${owner} failed (HTTP ${res.status}): ${errBody.message || 'check token permissions'}`,
    };
  }
  const raw = await res.json().catch(() => []);
  const items = Array.isArray(raw) ? raw : [];
  const ownerLower = owner.toLowerCase();
  const repos = items
    .filter((r) => r && r.name && !r.archived)
    .filter((r) => String(r.owner?.login || owner).toLowerCase() === ownerLower)
    .filter((r) => {
      if (includeInternal) return true;
      const n = String(r.name).toLowerCase();
      if (n.startsWith('nexus-')) return false;
      if (n.startsWith('cc-dispatch-super-docs-') || n.startsWith('cc-dispatch-guidebooks-') || n.startsWith('super-docs-')) return false;
      if (INTERNAL_WORKS_REPO_NAMES.has(n)) return false;
      return true;
    })
    .map((r) => ({
      name: String(r.name),
      owner: String(r.owner?.login || owner),
      full_name: String(r.full_name || `${owner}/${r.name}`),
      html_url: String(r.html_url || `https://github.com/${owner}/${r.name}`),
      default_branch: String(r.default_branch || 'main'),
      private: Boolean(r.private),
      description: String(r.description || '').slice(0, 140),
    }));

  return { ok: true, owner, count: repos.length, repos };
}

/**
 * Dynamically check the Works' GitHub org/owner for its Works-level guidebook template store:
 * prefers `cc-dispatch-guidebooks` (and `cc-dispatch-guidebooks-<works>` when multi-Works),
 * falling back to legacy `roadwork-guidebook-templates` patterns for backward compatibility.
 * Returns its canonical `https://github.com/<owner>/<repo>` URL if present, else `''`.
 */
export async function discoverWorksGuidebookTemplatesRepo(env, { apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}) {
  const owner = resolveGitHubOwner(env);
  if (!owner) return '';
  const token = cleanToken(env.GITHUB_ADMIN_TOKEN || env.SUPER_DOCS_RW_TOKEN || env.SUPER_DOCS_RO_TOKEN || '');
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const headers = token
    ? githubHeaders(token)
    : { Accept: 'application/vnd.github+json', 'User-Agent': 'cc-dispatch-works' };

  const worksName = String(env.ROSTER_NAME || env.ORG_NAME || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  const exactCandidates = [];
  if (worksName && worksName !== owner.toLowerCase()) {
    exactCandidates.push(`cc-dispatch-guidebooks-${worksName}`);
  }
  exactCandidates.push('cc-dispatch-guidebooks');
  if (worksName && worksName !== owner.toLowerCase()) {
    exactCandidates.push(`roadwork-guidebook-templates-${worksName}`);
  }
  exactCandidates.push('roadwork-guidebook-templates');

  for (const candidate of exactCandidates) {
    try {
      const exactRes = await fetchImpl(`${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(candidate)}`, {
        method: 'GET',
        headers,
      });
      if (exactRes.ok) {
        const data = await exactRes.json().catch(() => ({}));
        if (data && !data.archived) {
          return String(data.html_url || `https://github.com/${owner}/${candidate}`);
        }
      }
    } catch {}
  }

  try {
    const listed = await listGitHubOrgRepos(env, { orgName: owner, tokenOverride: token, includeInternal: true, apiBase: base, fetchImpl });
    if (listed?.ok && Array.isArray(listed.repos)) {
      const matched = listed.repos.find((r) => /cc-dispatch-guidebooks|roadwork-guidebook-templates/i.test(String(r.name || '')));
      if (matched) return String(matched.html_url || `https://github.com/${owner}/${matched.name}`);
    }
  } catch {}

  return '';
}

/**
 * List existing organization guidebook template slugs from:
 *  1) The Works GH org's discovered `roadwork-guidebook-templates` repository (root `*.md` kebab-case files), and
 *  2) `<gh-org>/cc-dispatch-super-docs/guidebooks/` (if configured).
 * Returns `{ repoUrl, slugs }` (always non-fatal).
 */
export async function listOrgGuidebookTemplateSlugs(env, { apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}) {
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const token = cleanToken(env.GITHUB_ADMIN_TOKEN || env.SUPER_DOCS_RW_TOKEN || env.SUPER_DOCS_RO_TOKEN || '');
  const headers = token
    ? githubHeaders(token)
    : { Accept: 'application/vnd.github+json', 'User-Agent': 'cc-dispatch-works' };
  const slugSet = new Set();

  let repoUrl = '';
  try {
    repoUrl = await discoverWorksGuidebookTemplatesRepo(env, { apiBase: base, fetchImpl });
    if (repoUrl) {
      const m = repoUrl.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
      if (m) {
        const res = await fetchImpl(`${base}/repos/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}/contents`, {
          method: 'GET',
          headers,
        });
        if (res.ok) {
          const items = await res.json().catch(() => []);
          if (Array.isArray(items)) {
            for (const item of items) {
              if (!item || item.type !== 'file') continue;
              const name = String(item.name || '');
              if (/\.source\.md$/i.test(name)) continue;
              const sm = name.match(/^([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/);
              if (sm) slugSet.add(sm[1]);
            }
          }
        }
      }
    }
  } catch {}

  try {
    const storeRes = await listGuidebookTemplates(env, { includeContent: false });
    if (Array.isArray(storeRes?.templates)) {
      for (const t of storeRes.templates) {
        if (t?.slug) slugSet.add(String(t.slug));
      }
    }
  } catch {}

  return {
    repoUrl,
    slugs: Array.from(slugSet).sort(),
  };
}

const GUIDEBOOK_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function encodeUtf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function decodeBase64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  if (!clean) return '';
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/**
 * Read a single Works Guidebook Template (`<slug>.md`) from the Works' discovered
 * `cc-dispatch-guidebooks` repository, falling back to `cc-dispatch-super-docs/guidebooks/<slug>.md`.
 */
export async function readWorksGuidebookTemplate(env = {}, rawSlug = '', { apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}) {
  const slug = String(rawSlug || '').trim().toLowerCase().replace(/\.md$/i, '');
  if (!slug || slug.length > 80 || !GUIDEBOOK_SLUG_RE.test(slug)) {
    return { ok: false, status: 400, error: 'Invalid guidebook slug (expected lowercase kebab-case, e.g. "cloudflare-workers").' };
  }
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const token = cleanToken(env.GITHUB_ADMIN_TOKEN || env.SUPER_DOCS_RW_TOKEN || env.SUPER_DOCS_RO_TOKEN || '');
  const rawHeaders = token
    ? githubHeaders(token, 'application/vnd.github.raw+json')
    : { Accept: 'application/vnd.github.raw+json', 'User-Agent': 'cc-dispatch-works' };

  try {
    const repoUrl = await discoverWorksGuidebookTemplatesRepo(env, { apiBase: base, fetchImpl });
    if (repoUrl) {
      const m = repoUrl.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
      if (m) {
        const owner = m[1];
        const repo = m[2];
        const path = `${slug}.md`;
        const res = await fetchImpl(`${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePathSegments(path)}`, {
          method: 'GET',
          headers: rawHeaders,
        });
        if (res.ok) {
          const content = await res.text();
          return {
            ok: true,
            slug,
            repo: `${owner}/${repo}`,
            path,
            htmlUrl: `https://github.com/${owner}/${repo}/blob/main/${path}`,
            content,
          };
        }
      }
    }
  } catch {}

  // Fallback to cc-dispatch-super-docs/guidebooks/<slug>.md
  try {
    const fallback = await getGuidebookTemplate(env, slug, { forceFresh: true });
    if (fallback && fallback.content) {
      return {
        ok: true,
        slug,
        repo: fallback.repo || cleanDocsRepo(env.SUPER_DOCS_REPO),
        path: fallback.path || `guidebooks/${slug}.md`,
        htmlUrl: fallback.htmlUrl || '',
        content: fallback.content,
      };
    }
  } catch {}

  return { ok: false, status: 404, error: `Guidebook "${slug}" not found in Works guidebooks store.` };
}

/**
 * Create or update a Works Guidebook Template (`<slug>.md`) in the Works' `cc-dispatch-guidebooks`
 * repository (auto-creating `<owner>/cc-dispatch-guidebooks` if missing and GITHUB_ADMIN_TOKEN is set).
 */
export async function writeWorksGuidebookTemplate(
  env = {},
  rawSlug = '',
  rawContent = '',
  { message = '', apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}
) {
  const slug = String(rawSlug || '').trim().toLowerCase().replace(/\.md$/i, '');
  if (!slug || slug.length > 80 || !GUIDEBOOK_SLUG_RE.test(slug)) {
    const err = new Error('Invalid guidebook slug (expected lowercase kebab-case, e.g. "cloudflare-workers").');
    err.status = 400;
    throw err;
  }
  const content = String(rawContent || '');
  if (!content.trim()) {
    const err = new Error('Guidebook content must be non-empty Markdown.');
    err.status = 400;
    throw err;
  }
  const secretLeakRe = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-|or-v1-)?[A-Za-z0-9_-]{20,}|cfast_[A-Za-z0-9_-]{20,})\b/;
  if (secretLeakRe.test(content)) {
    const err = new Error('Refusing to commit guidebook: detected raw secret/token value. Use key names only.');
    err.status = 400;
    throw err;
  }

  const token = cleanToken(env.GITHUB_ADMIN_TOKEN || env.SUPER_DOCS_RW_TOKEN || '');
  if (!token) {
    const err = new Error('GitHub write token (GITHUB_ADMIN_TOKEN / SUPER_DOCS_RW_TOKEN) is not configured on this Works.');
    err.status = 503;
    throw err;
  }

  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  let owner = '';
  let repo = '';

  const discoveredUrl = await discoverWorksGuidebookTemplatesRepo(env, { apiBase: base, fetchImpl }).catch(() => '');
  if (discoveredUrl) {
    const m = discoveredUrl.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
    if (m) {
      owner = m[1];
      repo = m[2];
    }
  }

  if (!owner || !repo) {
    owner = resolveGitHubOwner(env);
    repo = 'cc-dispatch-guidebooks';
    if (!owner) {
      const err = new Error('Cannot resolve Works GitHub organization for cc-dispatch-guidebooks.');
      err.status = 503;
      throw err;
    }
    // Attempt to auto-create private cc-dispatch-guidebooks repo if missing
    const createPayload = JSON.stringify({
      name: repo,
      description: 'Reusable Guidebook Templates (<slug>.md) for CC Dispatch Works',
      private: true,
      auto_init: true,
    });
    const createHeaders = { ...githubHeaders(token), 'Content-Type': 'application/json' };
    let createRes = await fetchImpl(`${base}/orgs/${encodeURIComponent(owner)}/repos`, {
      method: 'POST',
      headers: createHeaders,
      body: createPayload,
    });
    if (createRes.status === 404) {
      createRes = await fetchImpl(`${base}/user/repos`, {
        method: 'POST',
        headers: createHeaders,
        body: createPayload,
      });
    }
    if (!createRes.ok && createRes.status !== 422) {
      const errBody = await createRes.json().catch(() => ({}));
      const err = new Error(`Failed to create ${owner}/${repo} (HTTP ${createRes.status}): ${errBody.message || 'check GITHUB_ADMIN_TOKEN permissions'}`);
      err.status = createRes.status;
      throw err;
    }
  }

  const path = `${slug}.md`;
  const fileUrl = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePathSegments(path)}`;

  // Check if file already exists to obtain its SHA for updates
  let existingSha = '';
  try {
    const getRes = await fetchImpl(fileUrl, { method: 'GET', headers: githubHeaders(token) });
    if (getRes.ok) {
      const existing = await getRes.json().catch(() => ({}));
      if (existing && typeof existing.sha === 'string') existingSha = existing.sha;
    }
  } catch {}

  const commitMsg = String(message || '').trim() || `guidebooks(${slug}): ${existingSha ? 'update' : 'create'} guidebook template`;
  const putBody = {
    message: commitMsg,
    content: encodeUtf8ToBase64(content.endsWith('\n') ? content : `${content}\n`),
    ...(existingSha ? { sha: existingSha } : {}),
  };

  const putRes = await fetchImpl(fileUrl, {
    method: 'PUT',
    headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(putBody),
  });
  if (!putRes.ok) {
    const errBody = await putRes.json().catch(() => ({}));
    const err = new Error(`Failed to write ${owner}/${repo}/${path} (HTTP ${putRes.status}): ${errBody.message || 'check GitHub token Contents: Read & Write permission'}`);
    err.status = putRes.status;
    throw err;
  }
  const putJson = await putRes.json().catch(() => ({}));
  const commitSha = String(putJson?.commit?.sha || '');
  return {
    ok: true,
    slug,
    repo: `${owner}/${repo}`,
    path,
    created: !existingSha,
    commitSha,
    shortSha: commitSha ? commitSha.slice(0, 7) : '',
    htmlUrl: String(putJson?.content?.html_url || `https://github.com/${owner}/${repo}/blob/main/${path}`),
  };
}

/**
 * Resolve optional Works-level Org Guidebook Templates reference repo (`env.ORG_GUIDEBOOKS_REPO`).
 * Strictly read-only reference for Commissioners/Operators at the Works level; unset by default.
 */
export function resolveOrgGuidebooksRepo(env = {}) {
  const raw = String(env.ORG_GUIDEBOOKS_REPO || '').trim();
  if (!raw) return '';
  const parsed = parseGitHubRepoInput(raw, resolveGitHubOwner(env));
  return parsed ? parsed.fullName : '';
}

/**
 * List read-only org-level guidebook template slugs from the Works-configured `ORG_GUIDEBOOKS_REPO`.
 * Returns `{ configured, repo, repoUrl, slugs }`.
 */
export async function listOrgReferenceGuidebooks(env = {}, { apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}) {
  const fullName = resolveOrgGuidebooksRepo(env);
  if (!fullName) {
    return { configured: false, repo: '', repoUrl: '', slugs: [] };
  }
  const [owner, repo] = fullName.split('/');
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const token = cleanToken(env.GITHUB_ADMIN_TOKEN || env.SUPER_DOCS_RO_TOKEN || env.SUPER_DOCS_RW_TOKEN || '');
  const headers = token
    ? githubHeaders(token)
    : { Accept: 'application/vnd.github+json', 'User-Agent': 'cc-dispatch-works' };
  const slugs = [];
  try {
    const res = await fetchImpl(`${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents`, {
      method: 'GET',
      headers,
    });
    if (res.ok) {
      const items = await res.json().catch(() => []);
      if (Array.isArray(items)) {
        for (const item of items) {
          if (!item || item.type !== 'file') continue;
          const name = String(item.name || '');
          if (/\.source\.md$/i.test(name)) continue;
          const sm = name.match(/^([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/);
          if (sm) slugs.push(sm[1]);
        }
      }
    }
  } catch {}
  return {
    configured: true,
    repo: fullName,
    repoUrl: `https://github.com/${fullName}`,
    slugs: Array.from(new Set(slugs)).sort(),
  };
}

/**
 * Strictly READ-ONLY fetch of a single org-level guidebook template from `ORG_GUIDEBOOKS_REPO`.
 */
export async function readOrgReferenceGuidebook(env = {}, rawSlug = '', { apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}) {
  const fullName = resolveOrgGuidebooksRepo(env);
  if (!fullName) {
    return { ok: false, status: 404, error: 'ORG_GUIDEBOOKS_REPO is not configured on this Works.' };
  }
  const slug = String(rawSlug || '').trim().toLowerCase().replace(/\.md$/i, '');
  if (!slug || slug.length > 80 || !GUIDEBOOK_SLUG_RE.test(slug)) {
    return { ok: false, status: 400, error: 'Invalid guidebook slug (expected lowercase kebab-case).' };
  }
  const [owner, repo] = fullName.split('/');
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const token = cleanToken(env.GITHUB_ADMIN_TOKEN || env.SUPER_DOCS_RO_TOKEN || env.SUPER_DOCS_RW_TOKEN || '');
  const rawHeaders = token
    ? githubHeaders(token, 'application/vnd.github.raw+json')
    : { Accept: 'application/vnd.github.raw+json', 'User-Agent': 'cc-dispatch-works' };
  const path = `${slug}.md`;
  try {
    const res = await fetchImpl(`${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodePathSegments(path)}`, {
      method: 'GET',
      headers: rawHeaders,
    });
    if (res.ok) {
      const content = await res.text();
      return {
        ok: true,
        slug,
        source: 'org',
        repo: fullName,
        path,
        htmlUrl: `https://github.com/${fullName}/blob/main/${path}`,
        content,
      };
    }
  } catch {}
  return { ok: false, status: 404, error: `Org guidebook template "${slug}" not found in ${fullName}.` };
}

/**
 * List mandated Project-level guidebooks (`projects/<project>/guidebooks/<slug>.md` in `SUPER_DOCS_REPO`).
 */
export async function listProjectGuidebooks(
  env = {},
  projectSlug = '',
  { includeContent = false, forceFresh = false, apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}
) {
  const cleanProj = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProj)) {
    return { ok: false, projectSlug: cleanProj, repo: '', guidebooks: [] };
  }
  const candidates = resolveDocsRepoCandidates(env);
  if (!candidates.length) {
    return { ok: false, projectSlug: cleanProj, repo: '', guidebooks: [] };
  }
  const repo = candidates[0];
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const token = resolveDocsToken(env);
  const headers = token
    ? githubHeaders(token)
    : { Accept: 'application/vnd.github+json', 'User-Agent': 'cc-dispatch-works' };
  const dirPath = `projects/${cleanProj}/guidebooks`;
  let items = [];
  try {
    const res = await fetchImpl(`${base}/repos/${repo}/contents/${encodePathSegments(dirPath)}?ref=main`, {
      method: 'GET',
      headers,
    });
    if (res.ok) {
      const raw = await res.json().catch(() => []);
      if (Array.isArray(raw)) items = raw;
    }
  } catch {}

  const entries = [];
  for (const item of items) {
    if (!item || item.type !== 'file') continue;
    const name = String(item.name || '');
    if (/\.source\.md$/i.test(name)) continue;
    const sm = name.match(/^([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/);
    if (!sm) continue;
    const slug = sm[1];
    const relPath = `guidebooks/${slug}.md`;
    const fullPath = `projects/${cleanProj}/${relPath}`;
    let content = '';
    if (includeContent) {
      const readRes = await readProjectGuidebook(env, cleanProj, slug, { apiBase: base, fetchImpl }).catch(() => null);
      if (readRes?.ok) content = readRes.content || '';
    }
    entries.push({
      slug,
      relPath,
      path: fullPath,
      sha: String(item.sha || ''),
      htmlUrl: `https://github.com/${repo}/blob/main/${encodePathSegments(fullPath)}`,
      editUrl: `https://github.com/${repo}/edit/main/${encodePathSegments(fullPath)}`,
      ...(includeContent ? { content } : {}),
    });
  }
  entries.sort((a, b) => a.slug.localeCompare(b.slug));
  return { ok: true, projectSlug: cleanProj, repo, guidebooks: entries };
}

/**
 * Read a single mandated Project-level guidebook (`projects/<project>/guidebooks/<slug>.md`).
 */
export async function readProjectGuidebook(env = {}, projectSlug = '', rawSlug = '', { apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}) {
  const cleanProj = String(projectSlug || '').trim().toLowerCase();
  const slug = String(rawSlug || '').trim().toLowerCase().replace(/\.md$/i, '');
  if (!VALID_SLUG_RE.test(cleanProj)) {
    return { ok: false, status: 400, error: 'Invalid project slug.' };
  }
  if (!slug || slug.length > 80 || !GUIDEBOOK_SLUG_RE.test(slug)) {
    return { ok: false, status: 400, error: 'Invalid guidebook slug (expected lowercase kebab-case).' };
  }
  const candidates = resolveDocsRepoCandidates(env);
  if (!candidates.length) {
    return { ok: false, status: 503, error: 'SUPER_DOCS_REPO is not configured.' };
  }
  const repo = candidates[0];
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const token = resolveDocsToken(env);
  const fullPath = `projects/${cleanProj}/guidebooks/${slug}.md`;
  try {
    const res = await fetchImpl(`${base}/repos/${repo}/contents/${encodePathSegments(fullPath)}?ref=main`, {
      method: 'GET',
      headers: githubHeaders(token, 'application/vnd.github.raw+json'),
    });
    if (res.ok) {
      const content = await res.text();
      return {
        ok: true,
        projectSlug: cleanProj,
        slug,
        repo,
        path: fullPath,
        htmlUrl: `https://github.com/${repo}/blob/main/${encodePathSegments(fullPath)}`,
        content,
      };
    }
  } catch {}
  return { ok: false, status: 404, error: `Project guidebook "${slug}" not found on project "${cleanProj}".` };
}

const PROJECT_GUIDEBOOK_MEMBRANE_RE = /\b(northstar\.md|manifesto\.md|geometry\.md|super-docs|PLAYBOOK_local\.md|shared\/PLAYBOOK\.md|COMMISSIONER_NOTES\.md|cc-dispatch|Superintendent|Commissioner)\b/i;

/**
 * Create or update a mandated Project-level guidebook (`projects/<project>/guidebooks/<slug>.md`)
 * under Commissioner/Operator jurisdiction. Enforces secret-redaction and membrane-purity so it is
 * safe to sync read-only to Crews.
 */
export async function writeProjectGuidebook(
  env = {},
  projectSlug = '',
  rawSlug = '',
  rawContent = '',
  { message = '', apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}
) {
  const cleanProj = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProj)) {
    const err = new Error('Invalid project slug.');
    err.status = 400;
    throw err;
  }
  const slug = String(rawSlug || '').trim().toLowerCase().replace(/\.md$/i, '');
  if (!slug || slug.length > 80 || !GUIDEBOOK_SLUG_RE.test(slug)) {
    const err = new Error('Invalid guidebook slug (expected lowercase kebab-case, e.g. "api-standards").');
    err.status = 400;
    throw err;
  }
  const content = String(rawContent || '');
  if (!content.trim()) {
    const err = new Error('Guidebook content must be non-empty Markdown.');
    err.status = 400;
    throw err;
  }
  const secretLeakRe = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant-|or-v1-)?[A-Za-z0-9_-]{20,}|cfast_[A-Za-z0-9_-]{20,})\b/;
  if (secretLeakRe.test(content)) {
    const err = new Error('Refusing to commit Project guidebook: detected raw secret/token value. Use key names only.');
    err.status = 400;
    throw err;
  }
  const memHit = content.match(PROJECT_GUIDEBOOK_MEMBRANE_RE);
  if (memHit) {
    const err = new Error(`Refusing to commit Project guidebook: contains Super/Dispatch-side term "${memHit[1]}". Project guidebooks cross the membrane to Crews and must remain 100% membrane-pure.`);
    err.status = 400;
    throw err;
  }
  const candidates = resolveDocsRepoCandidates(env);
  if (!candidates.length) {
    const err = new Error('SUPER_DOCS_REPO is not configured on this Works.');
    err.status = 503;
    throw err;
  }
  const repo = candidates[0];
  const token = cleanToken(env.SUPER_DOCS_RW_TOKEN || env.GITHUB_ADMIN_TOKEN || '');
  if (!token) {
    const err = new Error('GitHub write token (SUPER_DOCS_RW_TOKEN / GITHUB_ADMIN_TOKEN) is not configured.');
    err.status = 503;
    throw err;
  }
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const fullPath = `projects/${cleanProj}/guidebooks/${slug}.md`;
  const fileUrl = `${base}/repos/${repo}/contents/${encodePathSegments(fullPath)}`;
  let existingSha = '';
  try {
    const getRes = await fetchImpl(fileUrl, { method: 'GET', headers: githubHeaders(token) });
    if (getRes.ok) {
      const existing = await getRes.json().catch(() => ({}));
      if (existing && typeof existing.sha === 'string') existingSha = existing.sha;
    }
  } catch {}
  const commitMsg = String(message || '').trim() || `project-guidebooks(${cleanProj}/${slug}): ${existingSha ? 'update' : 'create'} mandated project guidebook`;
  const putBody = {
    message: commitMsg,
    content: encodeUtf8ToBase64(content.endsWith('\n') ? content : `${content}\n`),
    ...(existingSha ? { sha: existingSha } : {}),
  };
  const putRes = await fetchImpl(fileUrl, {
    method: 'PUT',
    headers: { ...githubHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(putBody),
  });
  if (!putRes.ok) {
    const errBody = await putRes.json().catch(() => ({}));
    const err = new Error(`Failed to write ${repo}/${fullPath} (HTTP ${putRes.status}): ${errBody.message || 'check token permissions'}`);
    err.status = putRes.status;
    throw err;
  }
  const putJson = await putRes.json().catch(() => ({}));
  const commitSha = String(putJson?.commit?.sha || '');
  treeCache = { key: '', fetchedAtMs: 0, data: null };
  return {
    ok: true,
    projectSlug: cleanProj,
    slug,
    repo,
    path: fullPath,
    created: !existingSha,
    commitSha,
    shortSha: commitSha ? commitSha.slice(0, 7) : '',
    htmlUrl: String(putJson?.content?.html_url || `https://github.com/${repo}/blob/main/${encodePathSegments(fullPath)}`),
  };
}

/**
 * Strictly READ-ONLY inspection of a Crew's `nexus-*` repository (directory listing or file read).
 * Callers MUST verify that the requested crew belongs to the session's bound Project before calling.
 */
export async function readCrewNexusRepo(
  env = {},
  rawRepo = '',
  rawPath = '',
  { maxChars = 12000, apiBase = GITHUB_API_BASE, fetchImpl = fetch } = {}
) {
  const parsed = parseGitHubRepoInput(rawRepo, resolveGitHubOwner(env));
  if (!parsed) {
    return { ok: false, status: 400, error: 'Invalid or missing nexus repository identifier.' };
  }
  const cleanPath = String(rawPath || '').trim().replace(/^\/+|\/+$/g, '');
  if (cleanPath.includes('..') || cleanPath.includes('\\') || cleanPath.includes('//')) {
    return { ok: false, status: 400, error: 'Invalid path inside nexus repository.' };
  }

  const token = cleanToken(env.GITHUB_ADMIN_TOKEN || env.SUPER_DOCS_RW_TOKEN || env.SUPER_DOCS_RO_TOKEN || '');
  const base = String(apiBase || GITHUB_API_BASE).replace(/\/+$/, '');
  const headers = token
    ? githubHeaders(token)
    : { Accept: 'application/vnd.github+json', 'User-Agent': 'cc-dispatch-works' };

  const suffix = cleanPath ? `/${encodePathSegments(cleanPath)}` : '';
  const url = `${base}/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repoName)}/contents${suffix}`;
  const res = await fetchImpl(url, { method: 'GET', headers });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    return {
      ok: false,
      status: res.status,
      repo: parsed.fullName,
      path: cleanPath,
      error: res.status === 404
        ? `Path "${cleanPath || '/'}" not found in ${parsed.fullName}.`
        : `GitHub read failed for ${parsed.fullName} (HTTP ${res.status}): ${errBody.message || 'check token permissions'}`,
    };
  }
  const data = await res.json().catch(() => null);
  if (Array.isArray(data)) {
    return {
      ok: true,
      type: 'dir',
      repo: parsed.fullName,
      path: cleanPath || '/',
      entries: data
        .map((item) => ({
          name: String(item.name || ''),
          path: String(item.path || ''),
          type: String(item.type || ''),
          size: Number(item.size || 0),
        }))
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1)),
    };
  }
  if (data && data.type === 'file') {
    let content = '';
    if (data.encoding === 'base64' && typeof data.content === 'string') {
      content = decodeBase64ToUtf8(data.content);
    } else if (typeof data.content === 'string') {
      content = data.content;
    }
    const truncated = content.length > maxChars;
    return {
      ok: true,
      type: 'file',
      repo: parsed.fullName,
      path: String(data.path || cleanPath),
      size: Number(data.size || content.length),
      htmlUrl: String(data.html_url || `https://github.com/${parsed.fullName}/blob/main/${cleanPath}`),
      truncated,
      content: truncated ? content.slice(0, maxChars) + '\n... [truncated]' : content,
    };
  }
  return { ok: false, status: 500, repo: parsed.fullName, path: cleanPath, error: 'Unexpected GitHub contents response.' };
}
