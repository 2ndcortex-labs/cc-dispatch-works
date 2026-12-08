/**
 * Hippocampus HTTP Client & Unified Hub Adapter for CC Dispatch Works.
 *
 * When `env.HIPPOCAMPUS_URL` and `env.HIPPOCAMPUS_TOKEN` are configured, all
 * Work Orders, Progress Updates, and Ideas calls delegate over HTTPS to the
 * configured standalone Hippocampus instance.
 *
 * When unset, `getHub(env)` transparently falls back to local Cloudflare D1
 * (`./orderbook.mjs`), keeping existing standalone Works installs 100% compatible.
 */
import {
  RETENTION_DAYS,
  claimNextWorkOrder as d1ClaimNextWorkOrder,
  createIdea as d1CreateIdea,
  createWorkOrder as d1CreateWorkOrder,
  getFleetOrderbookSummary as d1GetFleetOrderbookSummary,
  getIdeasInboxCount as d1GetIdeasInboxCount,
  listIdeas as d1ListIdeas,
  listProgressUpdates as d1ListProgressUpdates,
  listWorkOrders as d1ListWorkOrders,
  markIdeasIncorporatedForProject as d1MarkIdeasIncorporatedForProject,
  pruneExpiredRecords as d1PruneExpiredRecords,
  recordProgressUpdate as d1RecordProgressUpdate,
  routeIdeaToNewProject as d1RouteIdeaToNewProject,
  routeIdeaToWorkOrder as d1RouteIdeaToWorkOrder,
  updateIdea as d1UpdateIdea,
  updateWorkOrder as d1UpdateWorkOrder,
} from './orderbook.mjs';

const DEFAULT_TIMEOUT_MS = 6500;

export function cleanHippocampusUrl(raw = '') {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s || !/^https?:\/\//i.test(s)) return '';
  return s;
}

export function getHippocampusNamespace(env = {}) {
  const explicit = String(env.HIPPOCAMPUS_NAMESPACE || '').trim().toLowerCase();
  if (explicit) return explicit;
  return 'default';
}

export function isHippocampusConfigured(env = {}) {
  return Boolean(cleanHippocampusUrl(env.HIPPOCAMPUS_URL) && String(env.HIPPOCAMPUS_TOKEN || '').trim());
}

export function getHippocampusMeta(env = {}) {
  const url = cleanHippocampusUrl(env.HIPPOCAMPUS_URL);
  const tokenConfigured = Boolean(String(env.HIPPOCAMPUS_TOKEN || '').trim());
  const namespace = getHippocampusNamespace(env);
  return {
    configured: Boolean(url && tokenConfigured),
    url,
    namespace,
  };
}

async function hippoFetch(env, method, apiPath, { query = null, body = undefined, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const baseUrl = cleanHippocampusUrl(env.HIPPOCAMPUS_URL);
  const token = String(env.HIPPOCAMPUS_TOKEN || '').trim();
  if (!baseUrl || !token) {
    const err = new Error('Hippocampus is not configured (HIPPOCAMPUS_URL / HIPPOCAMPUS_TOKEN missing).');
    err.status = 503;
    throw err;
  }

  const u = new URL(apiPath, `${baseUrl}/`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') {
        u.searchParams.set(k, String(v));
      }
    }
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const res = await fetch(u.toString(), init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { ok: false, error: `Hippocampus returned non-JSON HTTP ${res.status}` };
  }
  if (res.status === 404) {
    return { status: 404, data };
  }
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.error || `Hippocampus HTTP ${res.status} on ${method} ${apiPath}`);
    err.status = res.status >= 400 && res.status < 600 ? res.status : 502;
    throw err;
  }
  return { status: res.status, data };
}

export function getHub(env = {}) {
  if (isHippocampusConfigured(env)) {
    const ns = getHippocampusNamespace(env);
    const meta = getHippocampusMeta(env);

    return {
      mode: 'hippocampus',
      available: true,
      url: meta.url,
      namespace: ns,

      async getSummary() {
        const { data } = await hippoFetch(env, 'GET', '/api/summary', { query: { namespace: ns } });
        const rawByWorker = data?.orderbook?.byWorker || {};
        const byWorker = new Map(Object.entries(rawByWorker));
        return {
          orderbook: {
            byWorker,
            totalQueued: Number(data?.orderbook?.totalQueued || 0),
            totalActive: Number(data?.orderbook?.totalActive || 0),
          },
          ideasInboxCount: Number(data?.ideas?.inboxCount || 0),
          entries: data?.entries || { total: 0, byKind: {} },
          retentionDays: Number(data?.retentionDays || RETENTION_DAYS),
        };
      },

      async createWorkOrder(input = {}) {
        const { data } = await hippoFetch(env, 'POST', '/api/orders', {
          body: { ...input, namespace: input.namespace || ns },
        });
        return { created: Boolean(data.created), deduplicated: Boolean(data.deduplicated), order: data.order };
      },

      async listWorkOrders({ workerSlug = '', status = '', limit = 50 } = {}) {
        const path = workerSlug ? `/api/workers/${encodeURIComponent(workerSlug)}/orders` : '/api/orders';
        const { data } = await hippoFetch(env, 'GET', path, {
          query: { namespace: ns, status, limit },
        });
        return Array.isArray(data.orders) ? data.orders : [];
      },

      async claimNextWorkOrder(workerSlug, claimedBy = 'orchestrator') {
        const { data } = await hippoFetch(env, 'POST', `/api/workers/${encodeURIComponent(workerSlug)}/orders/claim`, {
          body: { claimed_by: claimedBy, namespace: ns },
        });
        return data.order || null;
      },

      async updateWorkOrder(workerSlug, orderId, updates = {}) {
        const { status, data } = await hippoFetch(
          env,
          'PATCH',
          `/api/workers/${encodeURIComponent(workerSlug)}/orders/${encodeURIComponent(orderId)}`,
          { query: { namespace: ns }, body: updates }
        );
        if (status === 404) return null;
        return data.order || null;
      },

      async recordProgressUpdate(workerSlug, input = {}) {
        const { data } = await hippoFetch(env, 'POST', `/api/workers/${encodeURIComponent(workerSlug)}/progress`, {
          body: { ...input, namespace: input.namespace || ns },
        });
        return data.progress || null;
      },

      async listProgressUpdates({ workerSlug = '', orderId = '', phase = '', since = '', limit = 50 } = {}) {
        const path = workerSlug ? `/api/workers/${encodeURIComponent(workerSlug)}/progress` : '/api/progress';
        const { data } = await hippoFetch(env, 'GET', path, {
          query: { namespace: ns, order_id: orderId, phase, since, limit },
        });
        return Array.isArray(data.progress) ? data.progress : [];
      },

      async createIdea(input = {}) {
        const { data } = await hippoFetch(env, 'POST', '/api/ideas', {
          body: { ...input, namespace: input.namespace || ns },
        });
        return { created: Boolean(data.created), deduplicated: Boolean(data.deduplicated), idea: data.idea };
      },

      async listIdeas({ status = 'inbox', limit = 100 } = {}) {
        const { data } = await hippoFetch(env, 'GET', '/api/ideas', {
          query: { namespace: ns, status, limit },
        });
        return {
          ideas: Array.isArray(data.ideas) ? data.ideas : [],
          counts: data.counts || { inbox: 0, routed: 0, archived: 0, total: 0 },
        };
      },

      async getIdeasInboxCount() {
        const s = await this.getSummary();
        return s.ideasInboxCount;
      },

      async routeIdeaToWorkOrder(ideaId, opts = {}) {
        const { status, data } = await hippoFetch(env, 'POST', `/api/ideas/${encodeURIComponent(ideaId)}/route`, {
          body: {
            worker_slug: opts.workerSlug || opts.worker_slug || '',
            priority: opts.priority,
            title: opts.title,
            notes: opts.notes,
            author: opts.author,
            namespace: ns,
          },
        });
        if (status === 404) return null;
        return { idea: data.idea, order: data.order, deduplicated: Boolean(data.deduplicated) };
      },

      async updateIdea(ideaId, updates = {}) {
        const { status, data } = await hippoFetch(env, 'PATCH', `/api/ideas/${encodeURIComponent(ideaId)}`, {
          query: { namespace: ns },
          body: updates,
        });
        if (status === 404) return null;
        return data.idea || null;
      },

      async routeIdeaToNewProject(ideaId, opts = {}) {
        const { status, data } = await hippoFetch(env, 'POST', `/api/ideas/${encodeURIComponent(ideaId)}/route-project`, {
          body: {
            project_slug: opts.projectSlug || opts.project_slug || '',
            title: opts.title,
            notes: opts.notes,
            ref_id: opts.refId || opts.ref_id || '',
            namespace: ns,
          },
        });
        if (status === 404) return null;
        return data.idea || null;
      },

      async markIdeasIncorporatedForProject(projectSlug, refId) {
        try {
          const { data } = await hippoFetch(env, 'POST', '/api/ideas/incorporate', {
            body: { project_slug: projectSlug, ref_id: refId, namespace: ns },
          });
          return Number(data?.updated || 0);
        } catch {
          return 0;
        }
      },

      async pruneExpired(retentionDays = RETENTION_DAYS) {
        try {
          await hippoFetch(env, 'POST', '/api/admin/prune', { body: { retention_days: retentionDays } });
        } catch {}
        if (env.DB) {
          return d1PruneExpiredRecords(env.DB, retentionDays);
        }
        return null;
      },
    };
  }

  // Fallback: built-in Cloudflare D1 orderbook/ideas tables
  return {
    mode: 'd1',
    available: Boolean(env.DB),
    url: '',
    namespace: 'default',

    async getSummary() {
      if (!env.DB) {
        return {
          orderbook: { byWorker: new Map(), totalQueued: 0, totalActive: 0 },
          ideasInboxCount: 0,
          entries: { total: 0, byKind: {} },
          retentionDays: RETENTION_DAYS,
        };
      }
      const [orderbook, ideasInboxCount] = await Promise.all([
        d1GetFleetOrderbookSummary(env.DB).catch(() => ({ byWorker: new Map(), totalQueued: 0, totalActive: 0 })),
        d1GetIdeasInboxCount(env.DB).catch(() => 0),
      ]);
      return {
        orderbook,
        ideasInboxCount,
        entries: { total: 0, byKind: {} },
        retentionDays: RETENTION_DAYS,
      };
    },

    createWorkOrder: (input) => d1CreateWorkOrder(env.DB, input),
    listWorkOrders: (opts) => d1ListWorkOrders(env.DB, opts),
    claimNextWorkOrder: (slug, claimedBy) => d1ClaimNextWorkOrder(env.DB, slug, claimedBy),
    updateWorkOrder: (slug, orderId, updates) => d1UpdateWorkOrder(env.DB, slug, orderId, updates),
    recordProgressUpdate: (slug, input) => d1RecordProgressUpdate(env.DB, slug, input),
    listProgressUpdates: (opts) => d1ListProgressUpdates(env.DB, opts),
    createIdea: (input) => d1CreateIdea(env.DB, input),
    listIdeas: (opts) => d1ListIdeas(env.DB, opts),
    getIdeasInboxCount: () => d1GetIdeasInboxCount(env.DB),
    routeIdeaToWorkOrder: (ideaId, opts) => d1RouteIdeaToWorkOrder(env.DB, ideaId, opts),
    updateIdea: (ideaId, updates) => d1UpdateIdea(env.DB, ideaId, updates),
    routeIdeaToNewProject: (ideaId, opts) => d1RouteIdeaToNewProject(env.DB, ideaId, opts),
    markIdeasIncorporatedForProject: (projectSlug, refId) => d1MarkIdeasIncorporatedForProject(env.DB, projectSlug, refId),
    pruneExpired: (retentionDays = RETENTION_DAYS) => (env.DB ? d1PruneExpiredRecords(env.DB, retentionDays) : Promise.resolve(null)),
  };
}
