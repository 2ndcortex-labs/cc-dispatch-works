/**
 * Native Per-Works Cloudflare Zero Trust Access Manager
 *
 * Scopes access strictly to THIS Works' hostnames (Dashboard + Crew terminals + Crew previews)
 * using Cloudflare Access multi-hostname `destinations` so invited individuals NEVER gain access
 * to other Works or personal tunnels on the same Cloudflare account/domain.
 *
 * Two tiers:
 *  - `operator`: Full Works access (Dashboard + all Crew `<slug>.<domain>` + `<slug>-preview.<domain>`)
 *  - `preview`:  Read-only Preview access (`<slug>-preview.<domain>` only)
 *
 * Always attaches the Works' existing reusable `non_identity` (Service Auth) policy alongside
 * email One-Time PIN `allow` policies so Dispatch & Super scripts keep authenticating seamlessly.
 */

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeAccessEmail(raw = '') {
  const clean = String(raw || '').trim().toLowerCase();
  return EMAIL_RE.test(clean) ? clean : '';
}

export function normalizeAccessRole(raw = '') {
  const r = String(raw || 'operator').trim().toLowerCase();
  if (r === 'preview' || r === 'viewer' || r === 'previews') return 'preview';
  return 'operator';
}

function cleanToken(val = '') {
  return String(val || '').trim().replace(/^["']+|["']+$/g, '').replace(/^Bearer\s+/i, '');
}

function cleanDomain(raw = '') {
  return String(raw || '').trim().replace(/^\*\./, '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
}

export function buildWorksHostnames({ dashboardHost = '', domain = '', crewSlugs = [] } = {}) {
  const dom = cleanDomain(domain);
  const dash = String(dashboardHost || '').trim().toLowerCase();
  const terminals = [];
  const previews = [];
  const seen = new Set();

  for (const raw of (Array.isArray(crewSlugs) ? crewSlugs : [])) {
    const slug = String(raw || '').trim().toLowerCase();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    if (dom) {
      terminals.push(`${slug}.${dom}`);
      previews.push(`${slug}-preview.${dom}`);
    }
  }
  terminals.sort();
  previews.sort();

  const operatorHosts = [];
  if (dash) operatorHosts.push(dash);
  for (const h of terminals) operatorHosts.push(h);
  // Note: when preview-only viewers exist, previews are owned by the dedicated Previews app
  // (which includes BOTH operators and preview viewers) so Cloudflare Access never has duplicate
  // destinations across two apps. When no preview viewers exist, previews stay on the Operators app.
  return {
    dashboard: dash,
    terminals,
    previews,
    allOperatorHosts: [...operatorHosts, ...previews],
    operatorOnlyHosts: operatorHosts,
  };
}

async function cfRequest(env, method, apiPath, body = undefined, { apiBase = CF_API_BASE, fetchImpl = fetch } = {}) {
  const token = cleanToken(env.CF_API_TOKEN);
  const accountId = String(env.CF_ACCOUNT_ID || '').trim();
  if (!token || !accountId) {
    throw new Error('CF_API_TOKEN and CF_ACCOUNT_ID are required for Works Access management.');
  }
  const url = `${String(apiBase || CF_API_BASE).replace(/\/+$/, '')}/accounts/${encodeURIComponent(accountId)}${apiPath}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  const res = await fetchImpl(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ success: false, errors: [{ message: `HTTP ${res.status}` }] }));
  if (!res.ok || data?.success === false) {
    const msg = Array.isArray(data?.errors) && data.errors.length
      ? data.errors.map((e) => e.message || String(e.code || '')).join('; ')
      : `HTTP ${res.status}`;
    const err = new Error(`Cloudflare Access API ${method} ${apiPath} failed: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data.result;
}

async function findServiceAuthPolicyId(env, opts) {
  const policies = await cfRequest(env, 'GET', '/access/policies', undefined, opts).catch(() => []);
  const list = Array.isArray(policies) ? policies : [];
  const nonId = list.filter((p) => p && p.decision === 'non_identity' && p.reusable !== false);
  if (nonId.length === 0) return '';
  // Prefer a policy explicitly matching our configured CF_ACCESS_CLIENT_ID's service token if possible
  const clientId = String(env.CF_ACCESS_CLIENT_ID || '').trim();
  if (clientId) {
    try {
      const tokens = await cfRequest(env, 'GET', '/access/service_tokens', undefined, opts);
      const matchedTok = (Array.isArray(tokens) ? tokens : []).find((t) => String(t?.client_id || '').trim() === clientId);
      if (matchedTok?.id) {
        const exact = nonId.find((p) =>
          Array.isArray(p.include) && p.include.some((rule) => rule?.service_token?.token_id === matchedTok.id)
        );
        if (exact?.id) return exact.id;
      }
    } catch {}
  }
  return nonId[0].id || '';
}

async function upsertEmailAllowPolicy(env, existingPolicies, policyName, emails, opts) {
  const include = emails.map((email) => ({ email: { email } }));
  const found = (Array.isArray(existingPolicies) ? existingPolicies : []).find(
    (p) => p && p.name === policyName && p.decision === 'allow'
  );
  const payload = {
    name: policyName,
    decision: 'allow',
    include,
    exclude: [],
    require: [],
  };
  if (found?.id) {
    const updated = await cfRequest(env, 'PUT', `/access/policies/${encodeURIComponent(found.id)}`, payload, opts);
    return updated?.id || found.id;
  }
  const created = await cfRequest(env, 'POST', '/access/policies', payload, opts);
  return created?.id || '';
}

async function upsertMultiHostAccessApp(env, existingApps, appName, hostnames, policyIds, opts) {
  const found = (Array.isArray(existingApps) ? existingApps : []).find(
    (a) => a && a.name === appName && a.type === 'self_hosted'
  );
  if (!hostnames.length || !policyIds.length) {
    if (found?.id) {
      await cfRequest(env, 'DELETE', `/access/apps/${encodeURIComponent(found.id)}`, undefined, opts).catch(() => {});
    }
    return { appId: '', deleted: Boolean(found?.id), hostnames: [] };
  }
  const destinations = hostnames.map((uri) => ({ type: 'public', uri }));
  const payload = {
    name: appName,
    type: 'self_hosted',
    domain: hostnames[0],
    destinations,
    session_duration: '24h',
    auto_redirect_to_identity: false,
    policies: policyIds.map((id, idx) => ({ id, precedence: idx + 1 })),
  };
  if (found?.id) {
    const updated = await cfRequest(env, 'PUT', `/access/apps/${encodeURIComponent(found.id)}`, payload, opts);
    return { appId: updated?.id || found.id, updated: true, hostnames };
  }
  const created = await cfRequest(env, 'POST', '/access/apps', payload, opts);
  return { appId: created?.id || '', created: true, hostnames };
}

/**
 * Synchronize this Works' Cloudflare Zero Trust Access Apps & Email Policies.
 *
 * - When `members` is empty: removes any Works-specific Access apps so hostnames fall cleanly back
 *   to the account's wildcard `*.<domain>` Access app.
 * - When `operators` exist (and no `preview` viewers): creates/updates 1 Works Access App covering
 *   Dashboard + all Crew terminals + all Crew previews.
 * - When `preview` viewers also exist: splits previews into a dedicated `CC Dispatch Previews — <works>`
 *   app (allowing Operators + Preview Viewers) while keeping Dashboard + Crew terminals on
 *   `CC Dispatch Works — <works>` (allowing Operators only).
 */
export async function syncWorksCloudflareAccess(
  env,
  {
    worksLabel = '',
    dashboardHost = '',
    domain = '',
    crewSlugs = [],
    members = [],
    apiBase = CF_API_BASE,
    fetchImpl = fetch,
  } = {}
) {
  const opts = { apiBase, fetchImpl };
  const label = String(worksLabel || env.ROSTER_NAME || env.ORG_NAME || 'default').trim();
  const operators = [];
  const previewOnly = [];
  const seenOp = new Set();
  const seenPv = new Set();

  for (const m of (Array.isArray(members) ? members : [])) {
    const email = normalizeAccessEmail(m?.email);
    if (!email) continue;
    const role = normalizeAccessRole(m?.role);
    if (role === 'operator') {
      if (!seenOp.has(email)) { seenOp.add(email); operators.push(email); }
    } else {
      if (!seenPv.has(email)) { seenPv.add(email); previewOnly.push(email); }
    }
  }
  // Anyone who is already an operator does not need to be duplicated in previewOnly
  const purePreview = previewOnly.filter((e) => !seenOp.has(e));
  const previewAllowedEmails = [...operators, ...purePreview];

  const hosts = buildWorksHostnames({ dashboardHost, domain, crewSlugs });
  const opsAppName = `CC Dispatch Works — ${label}`;
  const pvAppName = `CC Dispatch Previews — ${label}`;
  const opsPolicyName = `Works Operators — ${label}`;
  const pvPolicyName = `Works Preview Viewers — ${label}`;

  const [existingApps, existingPolicies, serviceAuthPolicyId] = await Promise.all([
    cfRequest(env, 'GET', '/access/apps', undefined, opts),
    cfRequest(env, 'GET', '/access/policies', undefined, opts),
    findServiceAuthPolicyId(env, opts),
  ]);

  if (operators.length === 0 && purePreview.length === 0) {
    const rOps = await upsertMultiHostAccessApp(env, existingApps, opsAppName, [], [], opts);
    const rPv = await upsertMultiHostAccessApp(env, existingApps, pvAppName, [], [], opts);
    return {
      ok: true,
      mode: 'wildcard_fallback',
      operatorsCount: 0,
      previewViewersCount: 0,
      serviceAuthAttached: Boolean(serviceAuthPolicyId),
      operatorsApp: rOps,
      previewsApp: rPv,
      syncedAt: new Date().toISOString(),
    };
  }

  let opsAppResult = { appId: '', hostnames: [] };
  let pvAppResult = { appId: '', hostnames: [] };

  const hasSeparatePreviewTier = purePreview.length > 0 && hosts.previews.length > 0;
  const opsHostnames = hasSeparatePreviewTier ? hosts.operatorOnlyHosts : hosts.allOperatorHosts;

  if (operators.length > 0 && opsHostnames.length > 0) {
    const opsPolicyId = await upsertEmailAllowPolicy(env, existingPolicies, opsPolicyName, operators, opts);
    const policyIds = [opsPolicyId, ...(serviceAuthPolicyId ? [serviceAuthPolicyId] : [])].filter(Boolean);
    opsAppResult = await upsertMultiHostAccessApp(env, existingApps, opsAppName, opsHostnames, policyIds, opts);
  } else {
    opsAppResult = await upsertMultiHostAccessApp(env, existingApps, opsAppName, [], [], opts);
  }

  if (hasSeparatePreviewTier) {
    const pvPolicyId = await upsertEmailAllowPolicy(env, existingPolicies, pvPolicyName, previewAllowedEmails, opts);
    const policyIds = [pvPolicyId, ...(serviceAuthPolicyId ? [serviceAuthPolicyId] : [])].filter(Boolean);
    pvAppResult = await upsertMultiHostAccessApp(env, existingApps, pvAppName, hosts.previews, policyIds, opts);
  } else {
    pvAppResult = await upsertMultiHostAccessApp(env, existingApps, pvAppName, [], [], opts);
  }

  return {
    ok: true,
    mode: hasSeparatePreviewTier ? 'split_operator_and_preview' : 'unified_works',
    operatorsCount: operators.length,
    previewViewersCount: purePreview.length,
    serviceAuthAttached: Boolean(serviceAuthPolicyId),
    operatorsApp: opsAppResult,
    previewsApp: pvAppResult,
    syncedAt: new Date().toISOString(),
  };
}
