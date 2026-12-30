/**
 * D1 (SQLite) Orderbook & Periodic Progress Store for CC Orchestrations.
 *
 * Keyed strictly by worker_slug so each orchestration session queries/claims
 * only its own work orders and posts/reads its own progress updates, while
 * admins and the Mission Control dashboard can inspect across all workers.
 *
 * Retention: 60 days for progress_updates and terminal work_orders
 * (completed / failed / cancelled). Active / queued orders are never pruned.
 */

export const RETENTION_DAYS = 60;
export const VALID_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const VALID_ORDER_STATUSES = new Set([
  'queued',
  'claimed',
  'in_progress',
  'waiting_operator',
  'completed',
  'failed',
  'cancelled',
]);
const ACTIVE_ORDER_STATUSES = ['claimed', 'in_progress', 'waiting_operator'];
const TERMINAL_ORDER_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export function redactText(text = '', maxChars = 1000) {
  let clean = String(text || '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .replace(/\b(github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+|sk-ant-[A-Za-z0-9_-]+|cfast_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  if (clean.length > maxChars) {
    clean = `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return clean;
}

function safeParseJson(raw, fallback = {}) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function serializeJsonField(val, maxBytes = 65536) {
  if (val === undefined || val === null || val === '') return '{}';
  let str;
  if (typeof val === 'string') {
    try {
      str = JSON.stringify(JSON.parse(val));
    } catch {
      str = JSON.stringify({ raw: val });
    }
  } else {
    str = JSON.stringify(val);
  }
  if (str.length > maxBytes) {
    throw new Error(`JSON field exceeds maximum size (${maxBytes} bytes)`);
  }
  return str;
}

function formatOrderRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    worker_slug: row.worker_slug,
    title: row.title,
    payload: safeParseJson(row.payload_json, {}),
    priority: Number(row.priority ?? 2),
    status: row.status,
    external_ref: row.external_ref || '',
    claimed_by: row.claimed_by || '',
    claimed_at: row.claimed_at || '',
    started_at: row.started_at || '',
    completed_at: row.completed_at || '',
    result_summary: row.result_summary || '',
    result: safeParseJson(row.result_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function formatProgressRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    worker_slug: row.worker_slug,
    order_id: row.order_id || '',
    phase: row.phase || 'progress',
    percent: row.percent === null || row.percent === undefined ? null : Number(row.percent),
    summary: row.summary || '',
    details: safeParseJson(row.details_json, {}),
    author: row.author || 'orchestrator',
    created_at: row.created_at,
  };
}

function generateOrderId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `ord_${hex}`;
}

export async function createWorkOrder(db, input = {}) {
  const workerSlug = String(input.worker_slug || input.workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(workerSlug)) {
    throw new Error('Invalid worker_slug (must be lowercase alphanumeric with hyphens)');
  }
  const title = redactText(input.title || '', 240);
  if (!title) {
    throw new Error('title is required');
  }
  const rawPrio = input.priority === undefined || input.priority === null || input.priority === ''
    ? 2
    : Number.parseInt(String(input.priority).replace(/^P/i, ''), 10);
  const priority = Number.isFinite(rawPrio) ? Math.max(0, Math.min(3, rawPrio)) : 2;
  const payloadJson = serializeJsonField(input.payload ?? input.payload_json ?? {});
  const externalRef = String(input.external_ref || input.externalRef || '').trim().slice(0, 160);
  const now = new Date().toISOString();

  if (externalRef) {
    const existing = await db.prepare(
      'SELECT * FROM work_orders WHERE worker_slug = ? AND external_ref = ? LIMIT 1'
    ).bind(workerSlug, externalRef).first();
    if (existing) {
      return { created: false, deduplicated: true, order: formatOrderRow(existing) };
    }
  }

  const id = generateOrderId();
  await db.prepare(
    `INSERT INTO work_orders (
      id, worker_slug, title, payload_json, priority, status, external_ref, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`
  ).bind(id, workerSlug, title, payloadJson, priority, externalRef || null, now, now).run();

  const created = await db.prepare('SELECT * FROM work_orders WHERE id = ?').bind(id).first();
  return { created: true, deduplicated: false, order: formatOrderRow(created) };
}

export async function listWorkOrders(db, { workerSlug = '', status = '', limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(Number.parseInt(limit || '50', 10) || 50, 200));
  const where = [];
  const params = [];

  if (workerSlug) {
    where.push('worker_slug = ?');
    params.push(workerSlug);
  }
  if (status && status !== 'all') {
    const parts = String(status).split(',').map((s) => s.trim()).filter((s) => VALID_ORDER_STATUSES.has(s));
    if (parts.length === 1) {
      where.push('status = ?');
      params.push(parts[0]);
    } else if (parts.length > 1) {
      where.push(`status IN (${parts.map(() => '?').join(',')})`);
      params.push(...parts);
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `
    SELECT * FROM work_orders
    ${whereSql}
    ORDER BY
      CASE status
        WHEN 'waiting_operator' THEN 0
        WHEN 'in_progress' THEN 1
        WHEN 'claimed' THEN 2
        WHEN 'queued' THEN 3
        ELSE 4
      END ASC,
      priority ASC,
      created_at DESC
    LIMIT ?
  `;
  params.push(cap);
  const res = await db.prepare(sql).bind(...params).all();
  return (res.results || []).map(formatOrderRow);
}

export async function claimNextWorkOrder(db, workerSlug, claimedBy = 'orchestrator') {
  if (!VALID_SLUG_RE.test(workerSlug)) {
    throw new Error('Invalid worker_slug');
  }
  const now = new Date().toISOString();
  const actor = redactText(claimedBy || 'orchestrator', 120) || 'orchestrator';

  const row = await db.prepare(
    `UPDATE work_orders
     SET status = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ?
     WHERE id = (
       SELECT id FROM work_orders
       WHERE worker_slug = ? AND status = 'queued'
       ORDER BY priority ASC, created_at ASC
       LIMIT 1
     )
     RETURNING *`
  ).bind(actor, now, now, workerSlug).first();

  if (!row) return null;

  await recordProgressUpdate(db, workerSlug, {
    order_id: row.id,
    phase: 'claimed',
    percent: 0,
    summary: `Claimed work order: ${row.title}`,
    author: actor,
  });

  return formatOrderRow(row);
}

export async function updateWorkOrder(db, workerSlug, orderId, updates = {}) {
  const existing = await db.prepare(
    'SELECT * FROM work_orders WHERE id = ? AND worker_slug = ? LIMIT 1'
  ).bind(orderId, workerSlug).first();
  if (!existing) return null;

  const now = new Date().toISOString();
  let nextTitle = existing.title;
  if (updates.title !== undefined) {
    const t = redactText(String(updates.title || '').trim(), 300);
    if (!t) throw new Error('Order title cannot be empty');
    nextTitle = t;
  }

  const nextPayloadJson = updates.payload !== undefined || updates.payload_json !== undefined
    ? serializeJsonField(updates.payload ?? updates.payload_json)
    : existing.payload_json;

  let nextExternalRef = existing.external_ref ?? null;
  if (updates.external_ref !== undefined || updates.externalRef !== undefined) {
    const rawRef = updates.external_ref !== undefined ? updates.external_ref : updates.externalRef;
    const cleanedRef = redactText(String(rawRef || '').trim(), 200);
    nextExternalRef = cleanedRef || null;
  }

  let nextStatus = existing.status;
  if (typeof updates.status === 'string' && updates.status.trim()) {
    const s = updates.status.trim();
    if (!VALID_ORDER_STATUSES.has(s)) {
      throw new Error(`Invalid status '${s}'`);
    }
    nextStatus = s;
  }

  let nextPriority = existing.priority;
  if (updates.priority !== undefined && updates.priority !== null && updates.priority !== '') {
    const p = Number.parseInt(String(updates.priority).replace(/^P/i, ''), 10);
    if (Number.isFinite(p)) nextPriority = Math.max(0, Math.min(3, p));
  }

  const nextSummary = updates.result_summary !== undefined
    ? redactText(updates.result_summary, 2000)
    : existing.result_summary;
  const nextResultJson = updates.result !== undefined || updates.result_json !== undefined
    ? serializeJsonField(updates.result ?? updates.result_json)
    : existing.result_json;

  let startedAt = existing.started_at || '';
  let completedAt = existing.completed_at || '';
  let claimedBy = existing.claimed_by || '';
  let claimedAt = existing.claimed_at || '';

  if (nextStatus === 'in_progress' && !startedAt) startedAt = now;
  if (TERMINAL_ORDER_STATUSES.has(nextStatus)) completedAt = now;
  if (nextStatus === 'queued') {
    claimedBy = '';
    claimedAt = '';
    startedAt = '';
    completedAt = '';
  }

  await db.prepare(
    `UPDATE work_orders
     SET title = ?, payload_json = ?, external_ref = ?, status = ?, priority = ?, claimed_by = ?, claimed_at = ?, started_at = ?, completed_at = ?,
         result_summary = ?, result_json = ?, updated_at = ?
     WHERE id = ? AND worker_slug = ?`
  ).bind(
    nextTitle,
    nextPayloadJson,
    nextExternalRef,
    nextStatus,
    nextPriority,
    claimedBy,
    claimedAt,
    startedAt,
    completedAt,
    nextSummary,
    nextResultJson,
    now,
    orderId,
    workerSlug
  ).run();

  const contentEdited =
    nextTitle !== existing.title ||
    nextPriority !== existing.priority ||
    nextPayloadJson !== existing.payload_json ||
    (nextExternalRef || '') !== (existing.external_ref || '');

  if (nextStatus !== existing.status || updates.result_summary) {
    const phaseMap = {
      queued: 'requeued',
      claimed: 'claimed',
      in_progress: 'building',
      waiting_operator: 'blocked',
      completed: 'done',
      failed: 'failed',
      cancelled: 'cancelled',
    };
    const pct = nextStatus === 'completed' ? 100 : null;
    const msg = nextSummary || `Order status changed: ${existing.status} → ${nextStatus}`;
    await recordProgressUpdate(db, workerSlug, {
      order_id: orderId,
      phase: phaseMap[nextStatus] || nextStatus,
      percent: pct,
      summary: msg,
      author: updates.author || existing.claimed_by || 'orchestrator',
    });
  } else if (contentEdited) {
    await recordProgressUpdate(db, workerSlug, {
      order_id: orderId,
      phase: 'updated',
      summary: `Order updated: ${nextTitle} (P${nextPriority})`,
      author: updates.author || 'operator',
    });
  }

  const refreshed = await db.prepare('SELECT * FROM work_orders WHERE id = ?').bind(orderId).first();
  return formatOrderRow(refreshed);
}

export async function recordProgressUpdate(db, workerSlug, input = {}) {
  if (!VALID_SLUG_RE.test(workerSlug)) {
    throw new Error('Invalid worker_slug');
  }
  const summary = redactText(input.summary || input.message || '', 1000);
  if (!summary) {
    throw new Error('summary is required');
  }
  const orderId = String(input.order_id || input.orderId || '').trim().slice(0, 64);
  const phase = String(input.phase || 'progress').trim().toLowerCase().slice(0, 40) || 'progress';
  let percent = null;
  if (input.percent !== undefined && input.percent !== null && input.percent !== '') {
    const p = Number(input.percent);
    if (Number.isFinite(p)) percent = Math.max(0, Math.min(100, Math.round(p)));
  }
  const detailsJson = serializeJsonField(input.details ?? input.details_json ?? {}, 32768);
  const author = redactText(input.author || 'orchestrator', 64) || 'orchestrator';
  const now = new Date().toISOString();

  const res = await db.prepare(
    `INSERT INTO progress_updates (worker_slug, order_id, phase, percent, summary, details_json, author, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`
  ).bind(workerSlug, orderId, phase, percent, summary, detailsJson, author, now).first();

  if (orderId) {
    await db.prepare(
      `UPDATE work_orders
       SET status = CASE WHEN status = 'claimed' THEN 'in_progress' ELSE status END,
           started_at = CASE WHEN started_at = '' THEN ? ELSE started_at END,
           updated_at = ?
       WHERE id = ? AND worker_slug = ?`
    ).bind(now, now, orderId, workerSlug).run();
  }

  return formatProgressRow(res);
}

export async function listProgressUpdates(db, { workerSlug = '', orderId = '', phase = '', since = '', limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(Number.parseInt(limit || '50', 10) || 50, 200));
  const where = [];
  const params = [];

  if (workerSlug) {
    where.push('worker_slug = ?');
    params.push(workerSlug);
  }
  if (orderId) {
    where.push('order_id = ?');
    params.push(orderId);
  }
  if (phase) {
    where.push('phase = ?');
    params.push(String(phase).trim().toLowerCase());
  }
  if (since) {
    const parsed = Date.parse(String(since));
    if (Number.isFinite(parsed)) {
      where.push('created_at >= ?');
      params.push(new Date(parsed).toISOString());
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `SELECT * FROM progress_updates ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`;
  params.push(cap);
  const res = await db.prepare(sql).bind(...params).all();
  return (res.results || []).map(formatProgressRow);
}

export async function getFleetOrderbookSummary(db) {
  if (!db) return { byWorker: new Map(), totalQueued: 0, totalActive: 0 };

  const [countsRes, openRes, progressRes] = await Promise.all([
    db.prepare(
      `SELECT worker_slug, status, COUNT(*) AS cnt
       FROM work_orders
       WHERE status IN ('queued', 'claimed', 'in_progress', 'waiting_operator')
       GROUP BY worker_slug, status`
    ).all(),
    db.prepare(
      `SELECT * FROM work_orders
       WHERE status IN ('waiting_operator', 'in_progress', 'claimed', 'queued')
       ORDER BY
         CASE status
           WHEN 'waiting_operator' THEN 0
           WHEN 'in_progress' THEN 1
           WHEN 'claimed' THEN 2
           ELSE 3
         END ASC,
         priority ASC,
         created_at ASC
       LIMIT 200`
    ).all(),
    db.prepare(
      `SELECT p.* FROM progress_updates p
       INNER JOIN (
         SELECT worker_slug, MAX(id) AS max_id
         FROM progress_updates
         GROUP BY worker_slug
       ) latest ON p.id = latest.max_id`
    ).all(),
  ]);

  const byWorker = new Map();
  const ensure = (slug) => {
    if (!byWorker.has(slug)) {
      byWorker.set(slug, { queuedCount: 0, activeCount: 0, activeOrder: null, items: [], latestProgress: null });
    }
    return byWorker.get(slug);
  };

  let totalQueued = 0;
  let totalActive = 0;
  for (const row of countsRes.results || []) {
    const entry = ensure(row.worker_slug);
    const cnt = Number(row.cnt || 0);
    if (row.status === 'queued') {
      entry.queuedCount += cnt;
      totalQueued += cnt;
    } else if (ACTIVE_ORDER_STATUSES.includes(row.status)) {
      entry.activeCount += cnt;
      totalActive += cnt;
    }
  }

  for (const row of openRes.results || []) {
    const entry = ensure(row.worker_slug);
    const formatted = formatOrderRow(row);
    if (ACTIVE_ORDER_STATUSES.includes(row.status) && !entry.activeOrder) {
      entry.activeOrder = formatted;
    }
    if (entry.items.length < 5) {
      entry.items.push(formatted);
    }
  }

  for (const row of progressRes.results || []) {
    const entry = ensure(row.worker_slug);
    entry.latestProgress = formatProgressRow(row);
  }

  return { byWorker, totalQueued, totalActive };
}

export async function pruneExpiredRecords(db, retentionDays = RETENTION_DAYS, nowMs = Date.now()) {
  const cutoffIso = new Date(nowMs - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const progDel = await db.prepare(
    'DELETE FROM progress_updates WHERE created_at < ?'
  ).bind(cutoffIso).run();
  const ordDel = await db.prepare(
    `DELETE FROM work_orders
     WHERE status IN ('completed', 'failed', 'cancelled') AND updated_at < ?`
  ).bind(cutoffIso).run();
  let deletedWaits = 0;
  try {
    const waitDel = await db.prepare(
      `DELETE FROM external_waits
       WHERE state = 'cleared' AND updated_at < ?`
    ).bind(cutoffIso).run();
    deletedWaits = Number(waitDel?.meta?.changes ?? waitDel?.changes ?? 0);
  } catch {
    deletedWaits = 0;
  }
  let deletedBundles = 0;
  try {
    const bunDel = await db.prepare(
      `DELETE FROM staged_doc_bundles
       WHERE status IN ('imported', 'discarded') AND updated_at < ?`
    ).bind(cutoffIso).run();
    deletedBundles = Number(bunDel?.meta?.changes ?? bunDel?.changes ?? 0);
  } catch {
    deletedBundles = 0;
  }

  return {
    retentionDays,
    cutoffIso,
    deletedProgress: Number(progDel?.meta?.changes ?? progDel?.changes ?? 0),
    deletedOrders: Number(ordDel?.meta?.changes ?? ordDel?.changes ?? 0),
    deletedWaits,
    deletedBundles,
  };
}

function formatExternalWaitRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    worker_slug: row.worker_slug,
    item: row.item_ref,
    what: row.what,
    who_acts: row.who_acts || '',
    how_observed: row.how_observed || '',
    atlas: row.atlas || '',
    state: row.state === 'cleared' ? 'cleared' : 'open',
    set_date: row.set_date || '',
    cleared_date: row.cleared_date || '',
    cleared_words: row.cleared_words || '',
    third_party_notice_url: row.third_party_notice_url || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function upsertExternalWait(db, workerSlug, input = {}) {
  const cleanSlug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanSlug)) {
    throw new Error('Invalid worker_slug');
  }
  const itemRef = String(input.item || input.item_ref || '').trim().slice(0, 240);
  const what = redactText(String(input.what || '').trim(), 500);
  if (!itemRef) throw new Error('item is required');
  if (!what) throw new Error('what is required');
  const rawState = String(input.state || 'open').trim().toLowerCase();
  if (rawState !== 'open' && rawState !== 'cleared') {
    throw new Error('state must be open or cleared');
  }
  const whoActs = redactText(String(input['who-acts'] ?? input.who_acts ?? '').trim(), 240);
  const howObserved = redactText(String(input['how-observed'] ?? input.how_observed ?? '').trim(), 500);
  const atlas = String(input.atlas || '').trim().slice(0, 120);
  const setDate = String(input['set-date'] ?? input.set_date ?? '').trim().slice(0, 64);
  const clearedDate = String(input['cleared-date'] ?? input.cleared_date ?? '').trim().slice(0, 64);
  const clearedWords = redactText(String(input['cleared-words'] ?? input.cleared_words ?? '').trim(), 500);
  const thirdPartyUrl = String(input['3rdparty-notice-url'] ?? input.third_party_notice_url ?? '').trim().slice(0, 500);
  const now = new Date().toISOString();

  const existing = await db.prepare(
    'SELECT * FROM external_waits WHERE worker_slug = ? AND item_ref = ? AND what = ?'
  ).bind(cleanSlug, itemRef, what).first();

  let waitId;
  if (existing) {
    waitId = existing.id;
    await db.prepare(
      `UPDATE external_waits
       SET who_acts = ?, how_observed = ?, atlas = ?, state = ?, set_date = ?,
           cleared_date = ?, cleared_words = ?, third_party_notice_url = ?, updated_at = ?
       WHERE id = ?`
    ).bind(
      whoActs || existing.who_acts || '',
      howObserved || existing.how_observed || '',
      atlas || existing.atlas || '',
      rawState,
      setDate || existing.set_date || '',
      rawState === 'cleared' ? (clearedDate || now) : '',
      rawState === 'cleared' ? clearedWords : '',
      thirdPartyUrl || existing.third_party_notice_url || '',
      now,
      waitId
    ).run();
  } else {
    waitId = `ext_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    await db.prepare(
      `INSERT INTO external_waits
         (id, worker_slug, item_ref, what, who_acts, how_observed, atlas, state,
          set_date, cleared_date, cleared_words, third_party_notice_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      waitId,
      cleanSlug,
      itemRef,
      what,
      whoActs,
      howObserved,
      atlas,
      rawState,
      setDate || now,
      rawState === 'cleared' ? (clearedDate || now) : '',
      rawState === 'cleared' ? clearedWords : '',
      thirdPartyUrl,
      now,
      now
    ).run();
  }

  try {
    await recordProgressUpdate(db, cleanSlug, {
      phase: rawState === 'open' ? 'blocked' : 'progress',
      summary: rawState === 'open'
        ? `External wait opened (${itemRef}): ${what}`
        : `External wait cleared (${itemRef}): ${what}`,
      author: 'roadwork',
    });
  } catch {
    // Non-fatal if progress log fails
  }

  const saved = await db.prepare('SELECT * FROM external_waits WHERE id = ?').bind(waitId).first();
  return formatExternalWaitRow(saved);
}

export async function listExternalWaits(db, { workerSlug = '', itemRef = '', state = '', limit = 50 } = {}) {
  const clauses = [];
  const binds = [];
  if (workerSlug) {
    clauses.push('worker_slug = ?');
    binds.push(String(workerSlug).trim().toLowerCase());
  }
  if (itemRef) {
    clauses.push('item_ref = ?');
    binds.push(String(itemRef).trim());
  }
  if (state === 'open' || state === 'cleared') {
    clauses.push('state = ?');
    binds.push(state);
  }
  const lim = Math.min(Math.max(Number.parseInt(String(limit || '50'), 10) || 50, 1), 200);
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await db.prepare(
    `SELECT * FROM external_waits ${where} ORDER BY CASE WHEN state = 'open' THEN 0 ELSE 1 END, updated_at DESC LIMIT ?`
  ).bind(...binds, lim).all();
  return (res.results || []).map(formatExternalWaitRow);
}

export async function clearExternalWaitById(db, waitId, { clearedWords = 'Marked cleared via CC Dispatch Works', actor = 'operator' } = {}) {
  const existing = await db.prepare('SELECT * FROM external_waits WHERE id = ?').bind(String(waitId || '').trim()).first();
  if (!existing) return null;
  const now = new Date().toISOString();
  const cleanWords = redactText(String(clearedWords || 'Marked cleared via CC Dispatch Works').trim(), 500);
  await db.prepare(
    `UPDATE external_waits
     SET state = 'cleared', cleared_date = ?, cleared_words = ?, updated_at = ?
     WHERE id = ?`
  ).bind(now, cleanWords, now, existing.id).run();

  try {
    await recordProgressUpdate(db, existing.worker_slug, {
      phase: 'progress',
      summary: `External wait cleared (${existing.item_ref}): ${existing.what} — ${cleanWords}`,
      author: actor || 'operator',
    });
  } catch {
    // Non-fatal
  }
  const refreshed = await db.prepare('SELECT * FROM external_waits WHERE id = ?').bind(existing.id).first();
  return formatExternalWaitRow(refreshed);
}

export async function getFleetExternalWaitsSummary(db) {
  const res = await db.prepare(
    `SELECT * FROM external_waits WHERE state = 'open' ORDER BY updated_at DESC LIMIT 200`
  ).all();
  const byWorker = new Map();
  let totalOpen = 0;
  for (const row of res.results || []) {
    const formatted = formatExternalWaitRow(row);
    if (!byWorker.has(formatted.worker_slug)) byWorker.set(formatted.worker_slug, []);
    byWorker.get(formatted.worker_slug).push(formatted);
    totalOpen += 1;
  }
  return { byWorker, totalOpen };
}

// ============================================================================
// Staged Voice Stand-Up Doc Bundles (Gemini Live -> Dispatch -> super-docs)
// ============================================================================

const BUNDLE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ALLOWED_BUNDLE_PATH_RES = [
  /^projects\/([a-z0-9][a-z0-9-]{0,62})\/(northstar|manifesto|geometry|DECISIONS|COMMISSIONER_NOTES)\.md$/,
  /^projects\/([a-z0-9][a-z0-9-]{0,62})\/crews\/([a-z0-9][a-z0-9-]{0,62})\/(charter|BRIEF|PLAYBOOK_local|HANDOFF|DECISIONS)\.md$/,
  /^projects\/([a-z0-9][a-z0-9-]{0,62})\/crews\/([a-z0-9][a-z0-9-]{0,62})\/notes\/([a-z0-9][a-z0-9._-]{0,62}\.md)$/,
  /^crews\/([a-z0-9][a-z0-9-]{0,62})\/(northstar|manifesto|charter|BRIEF|PLAYBOOK_local|HANDOFF|DECISIONS)\.md$/,
  /^crews\/([a-z0-9][a-z0-9-]{0,62})\/notes\/([a-z0-9][a-z0-9._-]{0,62}\.md)$/,
];

const BUNDLE_SECRET_PATTERNS = [
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'Anthropic API key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'OpenRouter API key', re: /\bsk-or-v1-[A-Za-z0-9]{20,}\b/ },
  { name: 'OpenAI API key', re: /\bsk-proj-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'PEM private key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

const CHARTER_MEMBRANE_TERMS = [
  'northstar.md',
  'manifesto.md',
  'geometry.md',
  'super-docs',
  'PLAYBOOK_local.md',
  'shared/PLAYBOOK.md',
  'cc-dispatch',
  'Superintendent',
];

function stripOuterCodeFence(raw = '') {
  const trimmed = String(raw || '').replace(/\r\n/g, '\n').trim();
  const m = trimmed.match(/^(`{3,4}|~{3,4})(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n\1$/);
  return m ? m[2].trim() : trimmed;
}

export function validateBundleRelPath(relPath) {
  const clean = String(relPath || '').trim().replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.includes('\\') || clean.includes('\0')) return null;
  for (const re of ALLOWED_BUNDLE_PATH_RES) {
    const m = clean.match(re);
    if (m) {
      if (clean.startsWith('projects/')) {
        const project = m[1];
        const crew = clean.includes('/crews/') ? m[2] : '';
        return { path: clean, project, crew };
      }
      return { path: clean, project: '', crew: m[1] };
    }
  }
  return null;
}

export function parseSuperDocsBundle(rawBundle, { fallbackProject = '', fallbackCrew = '' } = {}) {
  const body = stripOuterCodeFence(rawBundle);
  if (!body) {
    throw new Error('Bundle is empty. Paste the output from Gemini ("generate bundle").');
  }
  if (body.length > 260_000) {
    throw new Error('Bundle exceeds 260 KB limit.');
  }

  for (const pat of BUNDLE_SECRET_PATTERNS) {
    if (pat.re.test(body)) {
      throw new Error(`Refused: detected possible raw ${pat.name} in bundle. Remove secret values (use key names only).`);
    }
  }

  const lines = body.split('\n');
  let headerProject = '';
  let headerCrew = '';
  const headerLine = lines.find((l) => l.trim().startsWith('<!--') && l.includes('super-docs-bundle'));
  if (headerLine) {
    const pm = headerLine.match(/\bproject=([a-z0-9][a-z0-9-]{0,62})\b/i);
    const cm = headerLine.match(/\bcrew=([a-z0-9][a-z0-9-]{0,62})\b/i);
    if (pm) headerProject = pm[1].toLowerCase();
    if (cm) headerCrew = cm[1].toLowerCase();
  }

  const cleanFallbackProject = String(fallbackProject || '').trim().toLowerCase();
  const cleanFallbackCrew = String(fallbackCrew || '').trim().toLowerCase();
  if (cleanFallbackProject && !BUNDLE_SLUG_RE.test(cleanFallbackProject)) {
    throw new Error(`Invalid project slug "${cleanFallbackProject}" (use lowercase letters, numbers, and hyphens).`);
  }
  if (cleanFallbackCrew && !BUNDLE_SLUG_RE.test(cleanFallbackCrew)) {
    throw new Error(`Invalid crew slug "${cleanFallbackCrew}" (use lowercase letters, numbers, and hyphens).`);
  }

  const files = [];
  const seen = new Set();
  let currentPath = null;
  let currentBuf = [];

  const flush = () => {
    if (!currentPath) return;
    const content = currentBuf.join('\n').replace(/^\n+/, '').replace(/\s+$/, '') + '\n';
    if (content.trim().length === 0) {
      throw new Error(`File "${currentPath}" is empty.`);
    }
    files.push({ path: currentPath, content });
    currentPath = null;
    currentBuf = [];
  };

  for (const line of lines) {
    const fm = line.match(/^===\s*FILE:\s*(.+?)\s*===\s*$/);
    if (fm) {
      flush();
      const rawRel = fm[1].trim();
      const parsed = validateBundleRelPath(rawRel);
      if (!parsed) {
        throw new Error(`Disallowed file path "${rawRel}". Only projects/<project>/*.md, projects/<project>/crews/<crew>/*.md, or crews/<crew>/*.md are allowed.`);
      }
      if (seen.has(parsed.path)) {
        throw new Error(`Duplicate file path "${parsed.path}" in bundle.`);
      }
      seen.add(parsed.path);
      currentPath = parsed.path;
      currentBuf = [];
      continue;
    }
    if (currentPath) {
      currentBuf.push(line);
    }
  }
  flush();

  if (files.length === 0) {
    throw new Error('No "=== FILE: <path> ===" sections found. Ask Gemini to "generate bundle" first.');
  }

  const detectedProjects = new Set();
  const detectedCrews = new Set();
  for (const f of files) {
    const info = validateBundleRelPath(f.path);
    if (info?.project) detectedProjects.add(info.project);
    if (info?.crew) detectedCrews.add(info.crew);
  }
  if (detectedProjects.size > 1) {
    throw new Error(`Bundle mixes multiple projects (${[...detectedProjects].join(', ')}). Stage one project per bundle.`);
  }

  const projectSlug = cleanFallbackProject || headerProject || [...detectedProjects][0] || '';
  const crewSlug = cleanFallbackCrew || headerCrew || (detectedCrews.size === 1 ? [...detectedCrews][0] : '');

  if (projectSlug && detectedProjects.size === 1 && !detectedProjects.has(projectSlug)) {
    throw new Error(`Project slug mismatch: override/header says "${projectSlug}", but files target "${[...detectedProjects][0]}".`);
  }

  const warnings = [];
  for (const f of files) {
    if (f.path.endsWith('/charter.md')) {
      const hits = CHARTER_MEMBRANE_TERMS.filter((term) => f.content.toLowerCase().includes(term.toLowerCase()));
      if (hits.length > 0) {
        warnings.push(`${f.path} mentions Super-side terms (${hits.join(', ')}) — strip before seeding into Build System.`);
      }
    }
  }

  return {
    projectSlug,
    crewSlug,
    files,
    warnings,
    normalizedBundle: body,
  };
}

function formatStagedBundleRow(row, { includeContent = false } = {}) {
  if (!row) return null;
  let files = [];
  try {
    files = JSON.parse(row.files_json || '[]');
  } catch {
    files = [];
  }
  let warnings = [];
  try {
    warnings = JSON.parse(row.warnings_json || '[]');
  } catch {
    warnings = [];
  }
  return {
    id: row.id,
    project_slug: row.project_slug || '',
    crew_slug: row.crew_slug || '',
    title: row.title || '',
    status: row.status,
    source: row.source || 'gemini-live',
    created_by: row.created_by || 'operator',
    imported_by: row.imported_by || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
    imported_at: row.imported_at || '',
    file_count: files.length,
    file_paths: files.map((f) => f.path),
    warnings,
    ...(includeContent ? { files, raw_bundle: row.raw_bundle || '' } : {}),
  };
}

export async function stageDocBundle(db, input = {}, { actor = 'operator' } = {}) {
  const parsed = parseSuperDocsBundle(input.bundle || input.raw_bundle || '', {
    fallbackProject: input.project_slug || input.projectSlug || '',
    fallbackCrew: input.crew_slug || input.crewSlug || '',
  });
  const now = new Date().toISOString();
  const id = `sdb_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const targetLabel = parsed.projectSlug
    ? (parsed.crewSlug ? `${parsed.projectSlug} / ${parsed.crewSlug}` : parsed.projectSlug)
    : (parsed.crewSlug || 'standup');
  const title = String(input.title || '').trim() || `Stand-up bundle: ${targetLabel} (${parsed.files.length} file${parsed.files.length === 1 ? '' : 's'})`;
  const source = String(input.source || 'gemini-live').trim().slice(0, 64) || 'gemini-live';

  await db.prepare(
    `INSERT INTO staged_doc_bundles (
       id, project_slug, crew_slug, title, files_json, warnings_json, raw_bundle,
       status, source, created_by, imported_by, created_at, updated_at, imported_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, '', ?, ?, '')`
  ).bind(
    id,
    parsed.projectSlug,
    parsed.crewSlug,
    title.slice(0, 160),
    JSON.stringify(parsed.files),
    JSON.stringify(parsed.warnings),
    parsed.normalizedBundle,
    source,
    String(actor || 'operator').slice(0, 80),
    now,
    now,
  ).run();

  const row = await db.prepare('SELECT * FROM staged_doc_bundles WHERE id = ?').bind(id).first();
  return formatStagedBundleRow(row, { includeContent: true });
}

export async function listStagedDocBundles(db, { status = 'pending', projectSlug = '', crewSlug = '', limit = 30, includeContent = false } = {}) {
  const clauses = [];
  const binds = [];
  if (status && status !== 'all') {
    clauses.push('status = ?');
    binds.push(status);
  }
  if (projectSlug) {
    clauses.push('project_slug = ?');
    binds.push(String(projectSlug).trim().toLowerCase());
  }
  if (crewSlug) {
    clauses.push('crew_slug = ?');
    binds.push(String(crewSlug).trim().toLowerCase());
  }
  const lim = Math.min(Math.max(Number.parseInt(String(limit || '30'), 10) || 30, 1), 100);
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await db.prepare(
    `SELECT * FROM staged_doc_bundles ${where} ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT ?`
  ).bind(...binds, lim).all();
  return (res.results || []).map((r) => formatStagedBundleRow(r, { includeContent }));
}

export async function getStagedDocBundle(db, id, { includeContent = true } = {}) {
  const row = await db.prepare('SELECT * FROM staged_doc_bundles WHERE id = ?').bind(String(id || '').trim()).first();
  return formatStagedBundleRow(row, { includeContent });
}

export async function updateStagedDocBundleStatus(db, id, status, { actor = 'super' } = {}) {
  if (status !== 'imported' && status !== 'discarded') {
    throw new Error('Invalid status (expected imported or discarded)');
  }
  const existing = await db.prepare('SELECT * FROM staged_doc_bundles WHERE id = ?').bind(String(id || '').trim()).first();
  if (!existing) return null;
  const now = new Date().toISOString();
  const importedAt = status === 'imported' ? now : existing.imported_at || '';
  const importedBy = status === 'imported' ? String(actor || 'super').slice(0, 80) : existing.imported_by || '';
  await db.prepare(
    `UPDATE staged_doc_bundles
     SET status = ?, imported_by = ?, imported_at = ?, updated_at = ?
     WHERE id = ?`
  ).bind(status, importedBy, importedAt, now, existing.id).run();
  const refreshed = await db.prepare('SELECT * FROM staged_doc_bundles WHERE id = ?').bind(existing.id).first();
  return formatStagedBundleRow(refreshed, { includeContent: false });
}

// =============================================================================
// Suggestion Box (Quick-Capture Ideas Inbox -> Route to Crew Work Orders)
// =============================================================================

export const VALID_IDEA_STATUSES = new Set(['inbox', 'routed', 'archived']);

function generateIdeaId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `idea_${hex}`;
}

function formatIdeaRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    notes: row.notes || '',
    source: row.source || 'manual',
    tags: row.tags || '',
    external_ref: row.external_ref || null,
    status: row.status,
    routed_worker_slug: row.routed_worker_slug || '',
    routed_order_id: row.routed_order_id || '',
    routed_at: row.routed_at || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function createIdea(db, input = {}) {
  let rawTitle = String(input.title || input.idea || '').trim();
  let rawNotes = String(input.notes || input.body || input.details || '').trim();
  // Forgiving shorthand: {"text": "First line title\nOptional extra notes"}
  if (!rawTitle && typeof input.text === 'string' && input.text.trim()) {
    const lines = input.text.replace(/\r\n/g, '\n').trim().split('\n');
    rawTitle = lines[0].trim();
    const rest = lines.slice(1).join('\n').trim();
    if (rest && !rawNotes) rawNotes = rest;
  }
  const title = redactText(rawTitle, 240);
  if (!title) {
    throw new Error('title (or idea/text) is required');
  }
  const notes = redactText(rawNotes, 4000);
  const source = redactText(String(input.source || 'manual').trim(), 80) || 'manual';
  const rawTags = Array.isArray(input.tags) ? input.tags.join(', ') : String(input.tags || '');
  const tags = redactText(rawTags.trim(), 200);
  const externalRef = String(input.external_ref || input.externalRef || '').trim().slice(0, 160);
  const now = new Date().toISOString();

  if (externalRef) {
    const existing = await db.prepare(
      'SELECT * FROM ideas WHERE external_ref = ? LIMIT 1'
    ).bind(externalRef).first();
    if (existing) {
      return { created: false, deduplicated: true, idea: formatIdeaRow(existing) };
    }
  }

  const id = generateIdeaId();
  await db.prepare(
    `INSERT INTO ideas (
      id, title, notes, source, tags, external_ref, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'inbox', ?, ?)`
  ).bind(id, title, notes, source, tags, externalRef || null, now, now).run();

  const created = await db.prepare('SELECT * FROM ideas WHERE id = ?').bind(id).first();
  return { created: true, deduplicated: false, idea: formatIdeaRow(created) };
}

export async function listIdeas(db, { status = 'inbox', limit = 100 } = {}) {
  const lim = Math.min(Math.max(Number.parseInt(String(limit || '100'), 10) || 100, 1), 200);
  const where = [];
  const binds = [];
  if (status && status !== 'all') {
    const parts = String(status).split(',').map((s) => s.trim()).filter((s) => VALID_IDEA_STATUSES.has(s));
    if (parts.length === 1) {
      where.push('status = ?');
      binds.push(parts[0]);
    } else if (parts.length > 1) {
      where.push(`status IN (${parts.map(() => '?').join(', ')})`);
      binds.push(...parts);
    }
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rowsRes, countsRes] = await Promise.all([
    db.prepare(
      `SELECT * FROM ideas ${whereSql} ORDER BY CASE WHEN status = 'inbox' THEN 0 WHEN status = 'routed' THEN 1 ELSE 2 END, created_at DESC LIMIT ?`
    ).bind(...binds, lim).all(),
    db.prepare('SELECT status, COUNT(*) AS cnt FROM ideas GROUP BY status').all(),
  ]);
  const counts = { inbox: 0, routed: 0, archived: 0, total: 0 };
  for (const r of (countsRes.results || [])) {
    const c = Number(r.cnt || 0);
    if (r.status in counts) counts[r.status] = c;
    counts.total += c;
  }
  return {
    ideas: (rowsRes.results || []).map(formatIdeaRow),
    counts,
  };
}

export async function getIdeasInboxCount(db) {
  const row = await db.prepare("SELECT COUNT(*) AS cnt FROM ideas WHERE status = 'inbox'").first();
  return Number(row?.cnt || 0);
}

export async function routeIdeaToWorkOrder(db, ideaId, { workerSlug = '', priority = 2, title = '', notes = '', author = 'operator' } = {}) {
  const existing = await db.prepare('SELECT * FROM ideas WHERE id = ? LIMIT 1').bind(String(ideaId || '').trim()).first();
  if (!existing) return null;

  const targetSlug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(targetSlug)) {
    throw new Error('Invalid worker_slug (must be lowercase alphanumeric with hyphens)');
  }

  const finalTitle = redactText(String(title || '').trim() || existing.title, 240);
  const finalNotes = notes !== undefined && String(notes).trim() !== ''
    ? redactText(String(notes).trim(), 4000)
    : (existing.notes || '');

  const payload = {
    idea_id: existing.id,
    source: existing.source || 'manual',
  };
  if (existing.tags) payload.tags = existing.tags;
  if (finalNotes) payload.notes = finalNotes;

  const orderRes = await createWorkOrder(db, {
    worker_slug: targetSlug,
    title: finalTitle,
    priority,
    external_ref: `idea:${existing.id}`,
    payload,
  });

  if (orderRes.created && orderRes.order) {
    await recordProgressUpdate(db, targetSlug, {
      order_id: orderRes.order.id,
      phase: 'queued',
      summary: `Routed idea ${existing.id}: ${finalTitle}`,
      author: String(author || 'operator').slice(0, 80),
    });
  }

  const now = new Date().toISOString();
  await db.prepare(
    `UPDATE ideas
     SET status = 'routed', title = ?, notes = ?, routed_worker_slug = ?, routed_order_id = ?, routed_at = ?, updated_at = ?
     WHERE id = ?`
  ).bind(finalTitle, finalNotes, targetSlug, orderRes.order.id, now, now, existing.id).run();

  const refreshed = await db.prepare('SELECT * FROM ideas WHERE id = ?').bind(existing.id).first();
  return {
    idea: formatIdeaRow(refreshed),
    order: orderRes.order,
    deduplicated: orderRes.deduplicated,
  };
}

export async function updateIdea(db, ideaId, updates = {}) {
  const existing = await db.prepare('SELECT * FROM ideas WHERE id = ? LIMIT 1').bind(String(ideaId || '').trim()).first();
  if (!existing) return null;

  let nextStatus = existing.status;
  if (typeof updates.status === 'string' && updates.status.trim()) {
    const s = updates.status.trim();
    if (!VALID_IDEA_STATUSES.has(s)) {
      throw new Error(`Invalid idea status '${s}'`);
    }
    nextStatus = s;
  }
  const nextTitle = updates.title !== undefined
    ? redactText(String(updates.title || '').trim(), 240)
    : existing.title;
  if (!nextTitle) throw new Error('Idea title cannot be empty');
  const nextNotes = updates.notes !== undefined
    ? redactText(String(updates.notes || '').trim(), 4000)
    : existing.notes;
  const nextTags = updates.tags !== undefined
    ? redactText(Array.isArray(updates.tags) ? updates.tags.join(', ') : String(updates.tags || '').trim(), 200)
    : existing.tags;

  const now = new Date().toISOString();
  await db.prepare(
    `UPDATE ideas
     SET title = ?, notes = ?, tags = ?, status = ?, updated_at = ?
     WHERE id = ?`
  ).bind(nextTitle, nextNotes, nextTags, nextStatus, now, existing.id).run();

  const refreshed = await db.prepare('SELECT * FROM ideas WHERE id = ?').bind(existing.id).first();
  return formatIdeaRow(refreshed);
}

export async function routeIdeaToNewProject(db, ideaId, { projectSlug = '', title = '', notes = '', refId = '' } = {}) {
  const existing = await db.prepare('SELECT * FROM ideas WHERE id = ? LIMIT 1').bind(String(ideaId || '').trim()).first();
  if (!existing) return null;

  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProject)) {
    throw new Error('Invalid project_slug (must be lowercase alphanumeric with hyphens)');
  }

  const finalTitle = redactText(String(title || '').trim() || existing.title, 240);
  const finalNotes = notes !== undefined && String(notes).trim() !== ''
    ? redactText(String(notes).trim(), 4000)
    : (existing.notes || '');
  const now = new Date().toISOString();

  await db.prepare(
    `UPDATE ideas
     SET status = 'routed', title = ?, notes = ?, routed_worker_slug = ?, routed_order_id = ?, routed_at = ?, updated_at = ?
     WHERE id = ?`
  ).bind(
    finalTitle,
    finalNotes,
    `project:${cleanProject}`,
    String(refId || cleanProject).slice(0, 80),
    now,
    now,
    existing.id
  ).run();

  const refreshed = await db.prepare('SELECT * FROM ideas WHERE id = ?').bind(existing.id).first();
  return formatIdeaRow(refreshed);
}

export async function findExistingProjectSlugUsage(db, slug) {
  const clean = String(slug || '').trim().toLowerCase();
  if (!clean) return '';
  try {
    const rpRow = await db.prepare(
      "SELECT slug FROM road_projects WHERE slug = ? AND status != 'archived' LIMIT 1"
    ).bind(clean).first();
    if (rpRow) return `Already exists as Road Project "${clean}"`;
  } catch {}
  try {
    const sessRow = await db.prepare(
      "SELECT token FROM standup_sessions WHERE project_slug = ? AND status = 'active' LIMIT 1"
    ).bind(clean).first();
    if (sessRow) return `Already reserved by an active Stand-Up session`;
  } catch {}
  try {
    const bundleRow = await db.prepare(
      "SELECT id FROM staged_doc_bundles WHERE project_slug = ? AND status != 'discarded' LIMIT 1"
    ).bind(clean).first();
    if (bundleRow) return `Already used by stand-up bundle ${bundleRow.id}`;
  } catch {}
  try {
    const ideaRow = await db.prepare(
      "SELECT id FROM ideas WHERE routed_worker_slug = ? AND status = 'routed' LIMIT 1"
    ).bind(`project:${clean}`).first();
    if (ideaRow) return `Already reserved for Suggestion Box idea ${ideaRow.id}`;
  } catch {}
  try {
    const orderRow = await db.prepare(
      'SELECT id FROM work_orders WHERE worker_slug = ? LIMIT 1'
    ).bind(clean).first();
    if (orderRow) return `Already used by crew "${clean}"`;
  } catch {}
  return '';
}

export async function markIdeasIncorporatedForProject(db, projectSlug, refId) {
  const clean = String(projectSlug || '').trim().toLowerCase();
  const cleanRef = String(refId || '').trim().slice(0, 80);
  if (!clean || !cleanRef) return 0;
  try {
    const now = new Date().toISOString();
    const res = await db.prepare(
      `UPDATE ideas
       SET routed_order_id = ?, updated_at = ?
       WHERE routed_worker_slug = ? AND status = 'routed' AND (routed_order_id = '' OR routed_order_id = 'standup')`
    ).bind(cleanRef, now, `project:${clean}`).run();
    return Number(res?.meta?.changes || 0);
  } catch {
    return 0;
  }
}

// =============================================================================
// Per-Stand-Up Unique Ingestion Sessions (SQLite token -> project_slug lookup)
// =============================================================================

const VALID_STANDUP_TOKEN_RE = /^su_[a-f0-9]{24,64}$/;

function generateStandupToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `su_${hex}`;
}

function formatStandupSessionRow(row) {
  if (!row) return null;
  return {
    token: row.token,
    project_slug: row.project_slug,
    crew_slug: row.crew_slug || '',
    title: row.title || '',
    idea_id: row.idea_id || '',
    status: row.status,
    post_count: Number(row.post_count || 0),
    last_bundle_id: row.last_bundle_id || '',
    created_by: row.created_by || 'operator',
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_posted_at: row.last_posted_at || '',
    expires_at: row.expires_at || '',
    is_expired: Boolean(row.expires_at && Number.isFinite(Date.parse(row.expires_at)) && Date.parse(row.expires_at) <= Date.now()),
  };
}

export const DEFAULT_STANDUP_TTL_DAYS = 365;

export async function ensureStandupExpiresColumn(db) {
  if (!db) return;
  try {
    await db.prepare("ALTER TABLE standup_sessions ADD COLUMN expires_at TEXT NOT NULL DEFAULT ''").run();
  } catch {
    // Column already exists
  }
}

export async function createStandupSession(db, { projectSlug, crewSlug = '', title = '', ideaId = '', actor = 'operator', ttlDays = DEFAULT_STANDUP_TTL_DAYS } = {}) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProject)) {
    throw new Error('Invalid project_slug (must be lowercase alphanumeric with hyphens)');
  }
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  if (cleanCrew && !VALID_SLUG_RE.test(cleanCrew)) {
    throw new Error('Invalid crew_slug (must be lowercase alphanumeric with hyphens)');
  }
  await ensureStandupExpiresColumn(db);
  const parsedTtl = Number(ttlDays);
  const safeTtlDays = Number.isFinite(parsedTtl) && parsedTtl > 0 ? Math.min(parsedTtl, 3650) : DEFAULT_STANDUP_TTL_DAYS;
  const token = generateStandupToken();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + safeTtlDays * 86400_000).toISOString();
  await db.prepare(
    `INSERT INTO standup_sessions (
       token, project_slug, crew_slug, title, idea_id, status,
       post_count, last_bundle_id, created_by, created_at, updated_at, last_posted_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, 'active', 0, '', ?, ?, ?, '', ?)`
  ).bind(
    token,
    cleanProject,
    cleanCrew,
    redactText(String(title || '').trim(), 200),
    String(ideaId || '').trim().slice(0, 64),
    String(actor || 'operator').slice(0, 80),
    now,
    now,
    expiresAt,
  ).run();
  const row = await db.prepare('SELECT * FROM standup_sessions WHERE token = ?').bind(token).first();
  return formatStandupSessionRow(row);
}

export async function getStandupSession(db, rawToken, { includeRevoked = false, includeExpired = false, nowMs = Date.now() } = {}) {
  const token = String(rawToken || '').trim();
  if (!VALID_STANDUP_TOKEN_RE.test(token)) return null;
  const sql = includeRevoked
    ? 'SELECT * FROM standup_sessions WHERE token = ? LIMIT 1'
    : "SELECT * FROM standup_sessions WHERE token = ? AND status = 'active' LIMIT 1";
  const row = await db.prepare(sql).bind(token).first();
  if (!row) return null;
  if (!includeExpired && row.expires_at) {
    const expMs = Date.parse(row.expires_at);
    if (Number.isFinite(expMs) && expMs <= nowMs) return null;
  }
  return formatStandupSessionRow(row);
}

export async function listStandupSessions(db, { projectSlug = '', status = 'active', limit = 50 } = {}) {
  const clauses = [];
  const binds = [];
  if (status && status !== 'all') {
    clauses.push('status = ?');
    binds.push(status);
  }
  if (projectSlug) {
    clauses.push('project_slug = ?');
    binds.push(String(projectSlug).trim().toLowerCase());
  }
  const lim = Math.min(Math.max(Number.parseInt(String(limit || '50'), 10) || 50, 1), 100);
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await db.prepare(
    `SELECT * FROM standup_sessions ${where} ORDER BY updated_at DESC LIMIT ?`
  ).bind(...binds, lim).all();
  return (res.results || []).map(formatStandupSessionRow);
}

export async function recordStandupSessionPost(db, rawToken, { bundleId = '' } = {}) {
  const token = String(rawToken || '').trim();
  if (!VALID_STANDUP_TOKEN_RE.test(token)) return null;
  const now = new Date().toISOString();
  await db.prepare(
    `UPDATE standup_sessions
     SET post_count = post_count + 1, last_bundle_id = ?, last_posted_at = ?, updated_at = ?
     WHERE token = ? AND status = 'active'`
  ).bind(String(bundleId || '').slice(0, 80), now, now, token).run();
  const row = await db.prepare('SELECT * FROM standup_sessions WHERE token = ?').bind(token).first();
  return formatStandupSessionRow(row);
}

export async function revokeStandupSession(db, rawToken) {
  const token = String(rawToken || '').trim();
  if (!VALID_STANDUP_TOKEN_RE.test(token)) return null;
  const existing = await db.prepare('SELECT * FROM standup_sessions WHERE token = ?').bind(token).first();
  if (!existing) return null;
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE standup_sessions SET status = 'revoked', updated_at = ? WHERE token = ?"
  ).bind(now, token).run();
  const row = await db.prepare('SELECT * FROM standup_sessions WHERE token = ?').bind(token).first();
  return formatStandupSessionRow(row);
}

export async function listKnownProjectSlugs(db) {
  const slugs = new Set();
  if (!db) return [];
  try {
    const r0 = await db.prepare("SELECT slug FROM road_projects WHERE status != 'archived'").all();
    for (const row of r0.results || []) {
      const s = String(row?.slug || '').trim().toLowerCase();
      if (VALID_SLUG_RE.test(s)) slugs.add(s);
    }
  } catch {}
  try {
    const r1 = await db.prepare('SELECT DISTINCT project_slug FROM standup_sessions WHERE project_slug != ""').all();
    for (const row of r1.results || []) {
      const s = String(row?.project_slug || '').trim().toLowerCase();
      if (VALID_SLUG_RE.test(s)) slugs.add(s);
    }
  } catch {}
  try {
    const r2 = await db.prepare("SELECT DISTINCT project_slug FROM staged_doc_bundles WHERE project_slug != '' AND status != 'discarded'").all();
    for (const row of r2.results || []) {
      const s = String(row?.project_slug || '').trim().toLowerCase();
      if (VALID_SLUG_RE.test(s)) slugs.add(s);
    }
  } catch {}
  try {
    const r3 = await db.prepare("SELECT DISTINCT routed_worker_slug FROM ideas WHERE routed_worker_slug LIKE 'project:%' AND status = 'routed'").all();
    for (const row of r3.results || []) {
      const s = String(row?.routed_worker_slug || '').replace(/^project:/, '').trim().toLowerCase();
      if (VALID_SLUG_RE.test(s)) slugs.add(s);
    }
  } catch {}
  return Array.from(slugs).sort();
}

// =============================================================================
// First-Class Road Projects, Supers, & Crews Registry
// =============================================================================

export const VALID_ROAD_PROJECT_STATUSES = new Set(['briefing', 'active', 'paused', 'archived']);

function formatRoadProjectRow(row, { supers = [], crews = [], includeEncrypted = false } = {}) {
  if (!row) return null;
  const out = {
    slug: row.slug,
    name: row.name || row.slug,
    brief: row.brief || '',
    status: row.status || 'briefing',
    super_docs_ready: Boolean(row.super_docs_ready),
    target_gh_org: String(row.target_gh_org || '').trim(),
    hasTargetGhToken: Boolean(row.target_gh_token_enc),
    created_by: row.created_by || 'operator',
    created_at: row.created_at,
    updated_at: row.updated_at,
    supers,
    crews,
  };
  if (includeEncrypted) out._targetGhTokenEnc = row.target_gh_token_enc || '';
  return out;
}

const roadProjectsTargetOrgMigratedDbs = new WeakSet();

export async function ensureRoadProjectsTargetOrgColumns(db) {
  if (!db || roadProjectsTargetOrgMigratedDbs.has(db)) return;
  for (const colSql of [
    "ALTER TABLE road_projects ADD COLUMN target_gh_org TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE road_projects ADD COLUMN target_gh_token_enc TEXT NOT NULL DEFAULT ''",
  ]) {
    try {
      await db.prepare(colSql).run();
    } catch (err) {
      const msg = String(err?.message || err || '');
      if (!/duplicate column|already exists/i.test(msg)) return;
    }
  }
  roadProjectsTargetOrgMigratedDbs.add(db);
}

const projectSupersCrewMigratedDbs = new WeakSet();

export async function ensureProjectSupersCrewColumn(db) {
  if (!db || projectSupersCrewMigratedDbs.has(db)) return;
  try {
    await db.prepare("ALTER TABLE project_supers ADD COLUMN crew_slug TEXT NOT NULL DEFAULT ''").run();
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (!/duplicate column|already exists/i.test(msg)) {
      return;
    }
  }
  try {
    await db.prepare('CREATE INDEX IF NOT EXISTS idx_project_supers_crew ON project_supers(crew_slug, status, created_at DESC)').run();
  } catch {}
  projectSupersCrewMigratedDbs.add(db);
}

function formatProjectSuperRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    project_slug: row.project_slug,
    crew_slug: row.crew_slug || '',
    label: row.label || '',
    machine: row.machine || 'same',
    status: row.status || 'active',
    created_by: row.created_by || 'operator',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const projectCrewsNexusMigratedDbs = new WeakSet();

export async function ensureProjectCrewsNexusColumn(db) {
  if (!db || projectCrewsNexusMigratedDbs.has(db)) return;
  try {
    await db.prepare("ALTER TABLE project_crews ADD COLUMN nexus_repo_url TEXT NOT NULL DEFAULT ''").run();
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (!/duplicate column|already exists/i.test(msg)) {
      // Table may not exist yet or another transient error; don't cache failure
      return;
    }
  }
  projectCrewsNexusMigratedDbs.add(db);
}

function formatProjectCrewRow(row) {
  if (!row) return null;
  return {
    slug: row.slug,
    project_slug: row.project_slug,
    crew_type: row.crew_type || 'roadwork',
    plane_name: row.plane_name || '',
    nexus_repo_url: row.nexus_repo_url || '',
    status: row.status || 'active',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function getRoadProject(db, rawSlug, { includeEncrypted = false } = {}) {
  const slug = String(rawSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug) || !db) return null;
  await ensureRoadProjectsTargetOrgColumns(db);
  const row = await db.prepare('SELECT * FROM road_projects WHERE slug = ? LIMIT 1').bind(slug).first();
  if (!row) return null;
  let supers = [];
  let crews = [];
  try {
    await ensureProjectSupersCrewColumn(db);
    const sRes = await db.prepare('SELECT * FROM project_supers WHERE project_slug = ? ORDER BY created_at DESC').bind(slug).all();
    supers = (sRes.results || []).map(formatProjectSuperRow);
  } catch {}
  try {
    await ensureProjectCrewsNexusColumn(db);
    const cRes = await db.prepare('SELECT * FROM project_crews WHERE project_slug = ? ORDER BY created_at ASC').bind(slug).all();
    crews = (cRes.results || []).map(formatProjectCrewRow);
  } catch {}
  return formatRoadProjectRow(row, { supers, crews, includeEncrypted });
}

export async function updateProjectTargetOrg(
  db,
  vaultSecret,
  { projectSlug, targetGhOrg = '', targetGhToken = '', clearTargetGhToken = false } = {}
) {
  const slug = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug) || !db) {
    const err = new Error('Invalid project_slug');
    err.status = 400;
    throw err;
  }
  await ensureRoadProjectsTargetOrgColumns(db);
  const existing = await db.prepare('SELECT * FROM road_projects WHERE slug = ? LIMIT 1').bind(slug).first();
  if (!existing) {
    const err = new Error(`Road Project "${slug}" not found.`);
    err.status = 404;
    throw err;
  }
  const cleanOrg = String(targetGhOrg || '').trim().replace(/^@/, '');
  if (cleanOrg && !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(cleanOrg)) {
    const err = new Error('Invalid GitHub org/owner name.');
    err.status = 400;
    throw err;
  }
  let tokenEnc = existing.target_gh_token_enc || '';
  const cleanTok = String(targetGhToken || '').trim();
  if (cleanTok) {
    if (!vaultSecret) {
      const err = new Error('Works vault secret (MCP_BASE_SECRET) not configured — cannot encrypt Target Org token.');
      err.status = 503;
      throw err;
    }
    tokenEnc = await encryptVaultToken(vaultSecret, cleanTok);
  } else if (clearTargetGhToken || !cleanOrg) {
    tokenEnc = '';
  }
  const now = new Date().toISOString();
  await db.prepare(
    'UPDATE road_projects SET target_gh_org = ?, target_gh_token_enc = ?, updated_at = ? WHERE slug = ?'
  ).bind(cleanOrg, tokenEnc, now, slug).run();
  return getRoadProject(db, slug);
}

export async function upsertRoadProject(
  db,
  { slug, name = '', brief = '', status = 'briefing', superDocsReady = false, actor = 'operator' } = {}
) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanSlug)) {
    throw new Error('Invalid Road Project slug (must be lowercase alphanumeric with hyphens)');
  }
  const cleanStatus = VALID_ROAD_PROJECT_STATUSES.has(String(status || '').trim())
    ? String(status).trim()
    : 'briefing';
  const cleanName = redactText(String(name || '').trim(), 160);
  const cleanBrief = redactText(String(brief || '').trim(), 2000);
  const now = new Date().toISOString();

  const existing = await db.prepare('SELECT * FROM road_projects WHERE slug = ? LIMIT 1').bind(cleanSlug).first();
  if (!existing) {
    await db.prepare(
      `INSERT INTO road_projects (
         slug, name, brief, status, super_docs_ready, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      cleanSlug,
      cleanName || cleanSlug,
      cleanBrief,
      cleanStatus,
      superDocsReady ? 1 : 0,
      String(actor || 'operator').slice(0, 80),
      now,
      now,
    ).run();
  } else {
    const nextName = cleanName || existing.name || cleanSlug;
    const nextBrief = cleanBrief || existing.brief || '';
    const nextReady = existing.super_docs_ready || superDocsReady ? 1 : 0;
    // Never silently downgrade 'active' back to 'briefing'
    const nextStatus = (existing.status === 'active' && cleanStatus === 'briefing') ? 'active' : cleanStatus;
    await db.prepare(
      `UPDATE road_projects
       SET name = ?, brief = ?, status = ?, super_docs_ready = ?, updated_at = ?
       WHERE slug = ?`
    ).bind(nextName, nextBrief, nextStatus, nextReady, now, cleanSlug).run();
  }
  return getRoadProject(db, cleanSlug);
}

export async function updateRoadProject(db, rawSlug, updates = {}) {
  const slug = String(rawSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug)) return null;
  const existing = await db.prepare('SELECT * FROM road_projects WHERE slug = ? LIMIT 1').bind(slug).first();
  if (!existing) return null;

  let nextStatus = existing.status;
  if (typeof updates.status === 'string' && updates.status.trim()) {
    const s = updates.status.trim();
    if (!VALID_ROAD_PROJECT_STATUSES.has(s)) throw new Error(`Invalid Road Project status '${s}'`);
    nextStatus = s;
  }
  const nextName = updates.name !== undefined ? redactText(String(updates.name || '').trim(), 160) || slug : existing.name;
  const nextBrief = updates.brief !== undefined ? redactText(String(updates.brief || '').trim(), 2000) : existing.brief;
  const nextReady = updates.super_docs_ready !== undefined ? (updates.super_docs_ready ? 1 : 0) : existing.super_docs_ready;
  const now = new Date().toISOString();

  await db.prepare(
    `UPDATE road_projects
     SET name = ?, brief = ?, status = ?, super_docs_ready = ?, updated_at = ?
     WHERE slug = ?`
  ).bind(nextName, nextBrief, nextStatus, nextReady, now, slug).run();
  return getRoadProject(db, slug);
}

export async function listRoadProjects(db, { includeArchived = false } = {}) {
  if (!db) return [];
  await ensureRoadProjectsTargetOrgColumns(db);
  const sql = includeArchived
    ? 'SELECT * FROM road_projects ORDER BY updated_at DESC'
    : "SELECT * FROM road_projects WHERE status != 'archived' ORDER BY updated_at DESC";
  const rows = (await db.prepare(sql).all()).results || [];
  if (!rows.length) return [];

  const supersByProj = new Map();
  const crewsByProj = new Map();
  try {
    await ensureProjectSupersCrewColumn(db);
    const sRes = await db.prepare('SELECT * FROM project_supers ORDER BY created_at DESC').all();
    for (const s of sRes.results || []) {
      const f = formatProjectSuperRow(s);
      if (!supersByProj.has(f.project_slug)) supersByProj.set(f.project_slug, []);
      supersByProj.get(f.project_slug).push(f);
    }
  } catch {}
  try {
    const cRes = await db.prepare('SELECT * FROM project_crews ORDER BY created_at ASC').all();
    for (const c of cRes.results || []) {
      const f = formatProjectCrewRow(c);
      if (!crewsByProj.has(f.project_slug)) crewsByProj.set(f.project_slug, []);
      crewsByProj.get(f.project_slug).push(f);
    }
  } catch {}

  return rows.map((r) => formatRoadProjectRow(r, {
    supers: supersByProj.get(r.slug) || [],
    crews: crewsByProj.get(r.slug) || [],
  }));
}

export async function registerProjectSuper(
  db,
  { projectSlug, crewSlug = '', label = '', machine = 'same', actor = 'operator' } = {}
) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProject)) {
    throw new Error('Invalid project_slug');
  }
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanCrew)) {
    const err = new Error('Valid crew_slug is required — each Superintendent is assigned 1:1 to a specific Crew.');
    err.status = 400;
    throw err;
  }
  await ensureProjectSupersCrewColumn(db);
  const proj = await db.prepare('SELECT slug FROM road_projects WHERE slug = ? LIMIT 1').bind(cleanProject).first();
  if (!proj) {
    const err = new Error(`Road Project "${cleanProject}" does not exist. Create the Road Project first.`);
    err.status = 404;
    throw err;
  }
  const now = new Date().toISOString();

  // Auto-end any prior active Super shift(s) on this Crew (and any legacy unassigned project-level rows)
  // so every Crew has at most 1 active Super shift at a time (zero stale shift pile-up).
  await db.prepare(
    "UPDATE project_supers SET status = 'ended', updated_at = ? WHERE status = 'active' AND (crew_slug = ? OR (project_slug = ? AND crew_slug = ''))"
  ).bind(now, cleanCrew, cleanProject).run();

  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const id = `sup_${cleanCrew.slice(0, 18)}_${hex}`;
  const cleanMachine = machine === 'other' ? 'other' : 'same';
  const cleanLabel = redactText(String(label || '').trim(), 120) || `Super (${cleanCrew})`;

  await db.prepare(
    `INSERT INTO project_supers (
       id, project_slug, crew_slug, label, machine, status, created_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`
  ).bind(id, cleanProject, cleanCrew, cleanLabel, cleanMachine, String(actor || 'operator').slice(0, 80), now, now).run();

  // Promote project from 'briefing' to 'active' when a Super is assigned
  await db.prepare(
    "UPDATE road_projects SET status = CASE WHEN status = 'briefing' THEN 'active' ELSE status END, updated_at = ? WHERE slug = ?"
  ).bind(now, cleanProject).run();

  const row = await db.prepare('SELECT * FROM project_supers WHERE id = ?').bind(id).first();
  return formatProjectSuperRow(row);
}

export async function updateProjectSuperStatus(db, superId, status) {
  await ensureProjectSupersCrewColumn(db);
  const cleanId = String(superId || '').trim();
  const cleanStatus = status === 'ended' ? 'ended' : 'active';
  const existing = await db.prepare('SELECT * FROM project_supers WHERE id = ? LIMIT 1').bind(cleanId).first();
  if (!existing) return null;
  const now = new Date().toISOString();
  if (cleanStatus === 'active' && existing.crew_slug) {
    // Enforce at most 1 active Super per Crew even on reactivation
    await db.prepare(
      "UPDATE project_supers SET status = 'ended', updated_at = ? WHERE crew_slug = ? AND status = 'active' AND id != ?"
    ).bind(now, existing.crew_slug, cleanId).run();
  }
  await db.prepare('UPDATE project_supers SET status = ?, updated_at = ? WHERE id = ?').bind(cleanStatus, now, cleanId).run();
  const row = await db.prepare('SELECT * FROM project_supers WHERE id = ?').bind(cleanId).first();
  return formatProjectSuperRow(row);
}

export async function assignCrewToRoadProject(
  db,
  { crewSlug, projectSlug, crewType = 'roadwork', planeName = '', nexusRepoUrl = '' } = {}
) {
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanCrew)) throw new Error('Invalid crew slug');
  if (!VALID_SLUG_RE.test(cleanProject)) throw new Error('Invalid Road Project slug');
  const proj = await db.prepare('SELECT slug FROM road_projects WHERE slug = ? LIMIT 1').bind(cleanProject).first();
  if (!proj) {
    const err = new Error(`Road Project "${cleanProject}" does not exist.`);
    err.status = 404;
    throw err;
  }
  await ensureProjectCrewsNexusColumn(db);
  const cleanType = crewType === 'utility' ? 'utility' : 'roadwork';
  const cleanPlane = redactText(String(planeName || '').trim(), 80);
  const rawNexus = String(nexusRepoUrl || '').trim();
  const cleanNexus = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/i.test(rawNexus) ? rawNexus : '';
  const now = new Date().toISOString();

  await db.prepare(
    `INSERT INTO project_crews (slug, project_slug, crew_type, plane_name, nexus_repo_url, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
     ON CONFLICT(slug) DO UPDATE SET
       project_slug = excluded.project_slug,
       crew_type = excluded.crew_type,
       plane_name = CASE WHEN excluded.plane_name != '' THEN excluded.plane_name ELSE project_crews.plane_name END,
       nexus_repo_url = CASE WHEN excluded.nexus_repo_url != '' THEN excluded.nexus_repo_url ELSE project_crews.nexus_repo_url END,
       updated_at = excluded.updated_at`
  ).bind(cleanCrew, cleanProject, cleanType, cleanPlane, cleanNexus, now, now).run();

  await db.prepare(
    "UPDATE road_projects SET status = CASE WHEN status = 'briefing' THEN 'active' ELSE status END, updated_at = ? WHERE slug = ?"
  ).bind(now, cleanProject).run();

  const row = await db.prepare('SELECT * FROM project_crews WHERE slug = ?').bind(cleanCrew).first();
  return formatProjectCrewRow(row);
}

export async function getCrewProjectMap(db) {
  const map = {};
  if (!db) return map;
  try {
    await ensureProjectCrewsNexusColumn(db);
    const res = await db.prepare('SELECT * FROM project_crews').all();
    for (const row of res.results || []) {
      const f = formatProjectCrewRow(row);
      map[f.slug] = f;
    }
  } catch {}
  return map;
}

/**
 * Normalize an incoming Stand-Up POST payload (raw Markdown bundle, JSON { bundle / raw_bundle },
 * or structured JSON { files: [{ path, content }] }) and strictly pin every path inside
 * `projects/<projectSlug>/`. Throws an error with `.status = 403` on cross-project attempts.
 */
export function normalizeStandupPayloadForProject(rawText, contentType, projectSlug, { crewSlug = '' } = {}) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProject)) {
    const err = new Error('Invalid bound project_slug');
    err.status = 400;
    throw err;
  }
  const ct = String(contentType || '').toLowerCase();
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    const err = new Error('Empty request body');
    err.status = 400;
    throw err;
  }

  let rawBundle = '';
  let title = '';
  let parsedCrew = String(crewSlug || '').trim().toLowerCase();
  let stageOnly = false;

  const looksJson = ct.includes('application/json') || (trimmed.startsWith('{') && trimmed.endsWith('}'));
  if (looksJson) {
    let bodyObj;
    try {
      bodyObj = JSON.parse(trimmed);
    } catch {
      const err = new Error('Invalid JSON request body');
      err.status = 400;
      throw err;
    }
    if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) {
      const err = new Error('JSON body must be an object');
      err.status = 400;
      throw err;
    }
    title = String(bodyObj.title || '').trim();
    if (bodyObj.crew_slug || bodyObj.crewSlug) {
      parsedCrew = String(bodyObj.crew_slug || bodyObj.crewSlug).trim().toLowerCase();
    }
    stageOnly = bodyObj.stage_only === true;

    if (typeof bodyObj.bundle === 'string' && bodyObj.bundle.trim()) {
      rawBundle = bodyObj.bundle;
    } else if (typeof bodyObj.raw_bundle === 'string' && bodyObj.raw_bundle.trim()) {
      rawBundle = bodyObj.raw_bundle;
    } else if (Array.isArray(bodyObj.files) && bodyObj.files.length > 0) {
      const lines = [
        parsedCrew
          ? `<!-- super-docs-bundle project=${cleanProject} crew=${parsedCrew} -->`
          : `<!-- super-docs-bundle project=${cleanProject} -->`,
      ];
      for (const entry of bodyObj.files) {
        if (!entry || typeof entry !== 'object') {
          const err = new Error('Each item in files must be an object with { path, content }');
          err.status = 400;
          throw err;
        }
        let rel = String(entry.path || entry.filename || entry.name || '').trim().replace(/^\/+/, '');
        if (!rel) {
          const err = new Error('Each file entry must include a non-empty path');
          err.status = 400;
          throw err;
        }
        if (rel.includes('..') || rel.includes('\\') || rel.includes('\0')) {
          const err = new Error(`Unsafe file path "${rel}"`);
          err.status = 400;
          throw err;
        }
        // Reject explicit cross-project attempts immediately with 403
        if (rel.startsWith('projects/')) {
          const targetProj = rel.split('/')[1] || '';
          if (targetProj !== cleanProject) {
            const err = new Error(`Forbidden: stand-up endpoint is pinned strictly to project "${cleanProject}" (got "${targetProj}").`);
            err.status = 403;
            throw err;
          }
        } else if (rel.startsWith('crews/')) {
          rel = `projects/${cleanProject}/${rel}`;
        } else if (!rel.includes('/')) {
          rel = `projects/${cleanProject}/${rel}`;
        } else {
          const err = new Error(`Forbidden or unsupported path "${rel}" for project "${cleanProject}".`);
          err.status = 403;
          throw err;
        }
        const content = String(entry.content ?? '');
        lines.push(`=== FILE: ${rel} ===`);
        lines.push(content.replace(/\r\n/g, '\n').trimEnd());
        lines.push('');
      }
      rawBundle = lines.join('\n');
    } else {
      const err = new Error('JSON body must include "bundle", "raw_bundle", or a non-empty "files" array');
      err.status = 400;
      throw err;
    }
  } else {
    rawBundle = trimmed;
  }

  // Also rewrite bare/relative `=== FILE: northstar.md ===` or `=== FILE: crews/... ===` headers inside raw bundles
  // while rejecting any explicit `projects/<other>/...` path with 403.
  const rewrittenLines = String(rawBundle).replace(/\r\n/g, '\n').split('\n').map((line) => {
    const m = line.match(/^===\s*FILE:\s*(.+?)\s*===\s*$/);
    if (!m) return line;
    let rel = m[1].trim().replace(/^\/+/, '');
    if (rel.startsWith('projects/')) {
      const targetProj = rel.split('/')[1] || '';
      if (targetProj !== cleanProject) {
        const err = new Error(`Forbidden: stand-up endpoint is pinned strictly to project "${cleanProject}" (got "${targetProj}").`);
        err.status = 403;
        throw err;
      }
      return `=== FILE: ${rel} ===`;
    }
    if (rel.startsWith('crews/') || !rel.includes('/')) {
      return `=== FILE: projects/${cleanProject}/${rel} ===`;
    }
    return line;
  });
  const pinnedRaw = rewrittenLines.join('\n');

  const parsed = parseSuperDocsBundle(pinnedRaw, {
    fallbackProject: cleanProject,
    fallbackCrew: parsedCrew,
  });

  for (const f of parsed.files) {
    if (!f.path.startsWith(`projects/${cleanProject}/`)) {
      const err = new Error(`Forbidden: file "${f.path}" is outside bound project "${cleanProject}".`);
      err.status = 403;
      throw err;
    }
  }

  return {
    parsed,
    rawBundle: parsed.normalizedBundle,
    title,
    stageOnly,
  };
}

// ---------------------------------------------------------------------------
// Crew Chat Modes (chat | advised | auto) & Super Advice Cards
// ---------------------------------------------------------------------------

export const VALID_CHAT_MODES = new Set(['chat', 'advised', 'auto']);
export const DEFAULT_CHAT_MODE = 'advised';
export const AUTO_CHAT_DURATION_MINUTES = 60;

function formatChatModeRow(workerSlug, row, nowMs = Date.now()) {
  const slug = String(workerSlug || '').trim().toLowerCase();
  const rawMode = row && VALID_CHAT_MODES.has(row.mode) ? row.mode : DEFAULT_CHAT_MODE;
  const rawExpires = row?.auto_expires_at || '';
  const expMs = rawExpires ? Date.parse(rawExpires) : 0;
  const expired = rawMode === 'auto' && (!Number.isFinite(expMs) || expMs <= nowMs);
  const effectiveMode = expired ? DEFAULT_CHAT_MODE : rawMode;
  const autoRemainingSec = effectiveMode === 'auto' && Number.isFinite(expMs) && expMs > nowMs
    ? Math.max(0, Math.floor((expMs - nowMs) / 1000))
    : 0;
  return {
    workerSlug: slug,
    mode: effectiveMode,
    storedMode: rawMode,
    expired,
    autoExpiresAt: effectiveMode === 'auto' ? rawExpires : '',
    autoRemainingSec,
    autoAcknowledgedAt: row?.auto_acknowledged_at || '',
    autoAcknowledgedBy: row?.auto_acknowledged_by || '',
    updatedAt: row?.updated_at || '',
    updatedBy: row?.updated_by || '',
  };
}

export async function getCrewChatMode(db, workerSlug, nowMs = Date.now()) {
  const slug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug)) {
    throw new Error('Invalid worker_slug');
  }
  try {
    const row = await db.prepare('SELECT * FROM crew_chat_modes WHERE worker_slug = ? LIMIT 1')
      .bind(slug)
      .first();
    return formatChatModeRow(slug, row, nowMs);
  } catch {
    return formatChatModeRow(slug, null, nowMs);
  }
}

export async function getCrewChatModeMap(db, nowMs = Date.now()) {
  const map = {};
  try {
    const res = await db.prepare('SELECT * FROM crew_chat_modes').all();
    for (const row of (res.results || [])) {
      const slug = String(row.worker_slug || '').trim().toLowerCase();
      if (!slug) continue;
      map[slug] = formatChatModeRow(slug, row, nowMs);
    }
  } catch {
    // Table not migrated yet -> fall back to default advised mode
  }
  return map;
}

export async function setCrewChatMode(
  db,
  workerSlug,
  { mode = DEFAULT_CHAT_MODE, acknowledged = false, durationMinutes = AUTO_CHAT_DURATION_MINUTES, actor = 'operator' } = {}
) {
  const slug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug)) {
    throw new Error('Invalid worker_slug');
  }
  const cleanMode = String(mode || '').trim().toLowerCase();
  if (!VALID_CHAT_MODES.has(cleanMode)) {
    throw new Error('mode must be one of: chat, advised, auto');
  }
  if (cleanMode === 'auto' && !acknowledged) {
    const err = new Error('Auto Chat requires explicit operator acknowledgment before enabling.');
    err.status = 400;
    throw err;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const mins = Math.min(Math.max(Number(durationMinutes) || AUTO_CHAT_DURATION_MINUTES, 1), AUTO_CHAT_DURATION_MINUTES);
  const autoExpiresAt = cleanMode === 'auto' ? new Date(nowMs + mins * 60 * 1000).toISOString() : '';
  const autoAckAt = cleanMode === 'auto' ? nowIso : '';
  const autoAckBy = cleanMode === 'auto' ? String(actor || 'operator').slice(0, 80) : '';
  const cleanActor = String(actor || 'operator').slice(0, 80);

  await db.prepare(
    `INSERT INTO crew_chat_modes
       (worker_slug, mode, auto_expires_at, auto_acknowledged_at, auto_acknowledged_by, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(worker_slug) DO UPDATE SET
       mode = excluded.mode,
       auto_expires_at = excluded.auto_expires_at,
       auto_acknowledged_at = CASE WHEN excluded.mode = 'auto' THEN excluded.auto_acknowledged_at ELSE crew_chat_modes.auto_acknowledged_at END,
       auto_acknowledged_by = CASE WHEN excluded.mode = 'auto' THEN excluded.auto_acknowledged_by ELSE crew_chat_modes.auto_acknowledged_by END,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`
  ).bind(slug, cleanMode, autoExpiresAt, autoAckAt, autoAckBy, nowIso, cleanActor).run();

  const row = await db.prepare('SELECT * FROM crew_chat_modes WHERE worker_slug = ? LIMIT 1')
    .bind(slug)
    .first();
  return formatChatModeRow(slug, row, nowMs);
}

function formatSuperAdviceRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    workerSlug: row.worker_slug,
    judgement: row.judgement,
    suggestedPrompt: row.suggested_prompt,
    author: row.author || 'super',
    status: row.status || 'open',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createCrewSuperAdvice(
  db,
  workerSlug,
  { judgement = '', suggestedPrompt = '', author = 'super' } = {}
) {
  const slug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug)) {
    throw new Error('Invalid worker_slug');
  }
  const cleanJudgement = redactText(String(judgement || '').trim(), 1200);
  const cleanPrompt = redactText(String(suggestedPrompt || '').trim(), 6000);
  if (!cleanJudgement) {
    throw new Error('judgement is required (brief judgement call explaining the recommendation)');
  }
  if (!cleanPrompt) {
    throw new Error('suggested_prompt is required');
  }

  const id = `adv_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const nowIso = new Date().toISOString();
  const cleanAuthor = String(author || 'super').trim().slice(0, 80) || 'super';

  await db.prepare(
    `INSERT INTO crew_super_advice
       (id, worker_slug, judgement, suggested_prompt, author, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`
  ).bind(id, slug, cleanJudgement, cleanPrompt, cleanAuthor, nowIso, nowIso).run();

  const created = await db.prepare('SELECT * FROM crew_super_advice WHERE id = ? LIMIT 1')
    .bind(id)
    .first();
  return formatSuperAdviceRow(created);
}

export async function listCrewSuperAdvice(db, { workerSlug = '', status = 'open', limit = 15 } = {}) {
  const slug = String(workerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(slug)) {
    throw new Error('Invalid worker_slug');
  }
  const lim = Math.min(Math.max(Number.parseInt(String(limit || '15'), 10) || 15, 1), 50);
  const cleanStatus = String(status || 'open').trim().toLowerCase();
  try {
    const res = cleanStatus === 'all'
      ? await db.prepare(
          'SELECT * FROM crew_super_advice WHERE worker_slug = ? ORDER BY created_at DESC LIMIT ?'
        ).bind(slug, lim).all()
      : await db.prepare(
          'SELECT * FROM crew_super_advice WHERE worker_slug = ? AND status = ? ORDER BY created_at DESC LIMIT ?'
        ).bind(slug, cleanStatus === 'dismissed' ? 'dismissed' : 'open', lim).all();
    return (res.results || []).map(formatSuperAdviceRow);
  } catch {
    return [];
  }
}

export async function getFleetOpenAdviceMap(db, limitPerCrew = 8) {
  const map = {};
  try {
    const res = await db.prepare(
      "SELECT * FROM crew_super_advice WHERE status = 'open' ORDER BY created_at DESC LIMIT 200"
    ).all();
    for (const row of (res.results || [])) {
      const slug = String(row.worker_slug || '').trim().toLowerCase();
      if (!slug) continue;
      if (!map[slug]) map[slug] = [];
      if (map[slug].length < limitPerCrew) {
        map[slug].push(formatSuperAdviceRow(row));
      }
    }
  } catch {
    // Table not migrated yet
  }
  return map;
}

export async function dismissCrewSuperAdvice(db, workerSlug, adviceId) {
  const slug = String(workerSlug || '').trim().toLowerCase();
  const id = String(adviceId || '').trim();
  if (!VALID_SLUG_RE.test(slug) || !id) return null;
  const nowIso = new Date().toISOString();
  await db.prepare(
    "UPDATE crew_super_advice SET status = 'dismissed', updated_at = ? WHERE id = ? AND worker_slug = ?"
  ).bind(nowIso, id, slug).run();
  const row = await db.prepare('SELECT * FROM crew_super_advice WHERE id = ? AND worker_slug = ? LIMIT 1')
    .bind(id, slug)
    .first();
  return formatSuperAdviceRow(row);
}

// ---------------------------------------------------------------------------
// Road Project Repo Pool (Encrypted FGT Vault) + Crew Target/Reference Seats
// ---------------------------------------------------------------------------

const repoVaultMigratedDbs = new WeakSet();
const VALID_MOUNT_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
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

export async function ensureRepoVaultTables(db) {
  if (!db || repoVaultMigratedDbs.has(db)) return;
  try {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS project_repos (
        id TEXT PRIMARY KEY,
        project_slug TEXT NOT NULL,
        owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        full_name TEXT NOT NULL,
        html_url TEXT NOT NULL,
        clone_url TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main',
        description TEXT NOT NULL DEFAULT '',
        rw_token_enc TEXT NOT NULL DEFAULT '',
        rw_token_name TEXT NOT NULL DEFAULT '',
        rw_token_updated_at TEXT NOT NULL DEFAULT '',
        ro_token_enc TEXT NOT NULL DEFAULT '',
        ro_token_name TEXT NOT NULL DEFAULT '',
        ro_token_updated_at TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'operator',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_slug, full_name)
      )`
    ).run();
    await db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_project_repos_project ON project_repos(project_slug, created_at ASC)'
    ).run();
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS crew_repos (
        id TEXT PRIMARY KEY,
        crew_slug TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'target' CHECK (role IN ('target', 'reference')),
        mount_dir TEXT NOT NULL DEFAULT '',
        scope_paths TEXT NOT NULL DEFAULT '',
        branch_prefix TEXT NOT NULL DEFAULT '',
        secret_key TEXT NOT NULL DEFAULT '',
        last_synced_at TEXT NOT NULL DEFAULT '',
        last_sync_status TEXT NOT NULL DEFAULT '',
        last_sync_error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(crew_slug, repo_id)
      )`
    ).run();
    await db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_crew_repos_crew ON crew_repos(crew_slug, created_at ASC)'
    ).run();
    await db.prepare(
      'CREATE INDEX IF NOT EXISTS idx_crew_repos_repo ON crew_repos(repo_id, crew_slug ASC)'
    ).run();
    repoVaultMigratedDbs.add(db);
  } catch {
    // Allow retry on transient failures
  }
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function deriveVaultAesKey(secretMaterial) {
  const raw = String(secretMaterial || '').trim();
  if (!raw) {
    const err = new Error('Repo FGT vault requires MCP_BASE_SECRET (or REPO_VAULT_KEY) configured on CC Dispatch Works.');
    err.status = 503;
    throw err;
  }
  const enc = new TextEncoder();
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`cc-dispatch-repo-vault-v1:${raw}`));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptVaultToken(secretMaterial, plaintext) {
  const clean = String(plaintext || '').trim();
  if (!clean) return '';
  const key = await deriveVaultAesKey(secretMaterial);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ctBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(clean)
  );
  return `v1:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(ctBuf))}`;
}

export async function decryptVaultToken(secretMaterial, encoded) {
  const raw = String(encoded || '').trim();
  if (!raw) return '';
  const parts = raw.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted vault token format');
  }
  const key = await deriveVaultAesKey(secretMaterial);
  const iv = base64ToBytes(parts[1]);
  const ct = base64ToBytes(parts[2]);
  const ptBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new TextDecoder().decode(ptBuf);
}

export function suggestRepoTokenName(projectSlug, repoName, access = 'rw') {
  const p = String(projectSlug || 'proj').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'proj';
  const r = String(repoName || 'repo').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'repo';
  const suffix = access === 'ro' ? 'ro' : 'rw';
  return `ccw-${p}-${r}-${suffix}`;
}

export function deriveRepoSecretKey(owner, repoName) {
  const norm = `${String(owner || '')}_${String(repoName || '')}`
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const suffix = norm.slice(0, 48) || 'REPO';
  return `GH_REPO_TOKEN_${suffix}`.slice(0, 64);
}

export function sanitizeMountDir(rawMountDir, fallbackRepoName = '') {
  const candidate = String(rawMountDir || fallbackRepoName || '').trim().replace(/^\/+|\/+$/g, '');
  if (!candidate || !VALID_MOUNT_DIR_RE.test(candidate) || RESERVED_MOUNT_DIRS.has(candidate.toLowerCase())) {
    const safeFallback = String(fallbackRepoName || 'repo')
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 64) || 'repo';
    return RESERVED_MOUNT_DIRS.has(safeFallback.toLowerCase()) ? `repo-${safeFallback}` : safeFallback;
  }
  return candidate;
}

function formatProjectRepoRow(row, { seats = [], includeEncrypted = false } = {}) {
  if (!row) return null;
  const suggestedRwTokenName = suggestRepoTokenName(row.project_slug, row.repo_name, 'rw');
  const suggestedRoTokenName = suggestRepoTokenName(row.project_slug, row.repo_name, 'ro');
  const out = {
    id: row.id,
    project_slug: row.project_slug,
    owner: row.owner,
    repo_name: row.repo_name,
    full_name: row.full_name,
    html_url: row.html_url,
    clone_url: row.clone_url,
    default_branch: row.default_branch || 'main',
    description: row.description || '',
    hasRwToken: Boolean(row.rw_token_enc),
    rwTokenName: row.rw_token_name || (row.rw_token_enc ? suggestedRwTokenName : ''),
    rwTokenUpdatedAt: row.rw_token_updated_at || '',
    hasRoToken: Boolean(row.ro_token_enc),
    roTokenName: row.ro_token_name || (row.ro_token_enc ? suggestedRoTokenName : ''),
    roTokenUpdatedAt: row.ro_token_updated_at || '',
    suggestedRwTokenName,
    suggestedRoTokenName,
    secretKey: deriveRepoSecretKey(row.owner, row.repo_name),
    created_by: row.created_by || 'operator',
    created_at: row.created_at,
    updated_at: row.updated_at,
    seats,
  };
  if (includeEncrypted) {
    out._rwTokenEnc = row.rw_token_enc || '';
    out._roTokenEnc = row.ro_token_enc || '';
  }
  return out;
}

function formatCrewRepoSeatRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    crew_slug: row.crew_slug,
    repo_id: row.repo_id,
    role: row.role === 'reference' ? 'reference' : 'target',
    mount_dir: row.mount_dir || row.repo_name || '',
    scope_paths: row.scope_paths || '',
    branch_prefix: row.branch_prefix || '',
    secret_key: row.secret_key || (row.owner && row.repo_name ? deriveRepoSecretKey(row.owner, row.repo_name) : ''),
    last_synced_at: row.last_synced_at || '',
    last_sync_status: row.last_sync_status || '',
    last_sync_error: row.last_sync_error || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(row.full_name ? {
      project_slug: row.project_slug || '',
      owner: row.owner || '',
      repo_name: row.repo_name || '',
      full_name: row.full_name,
      html_url: row.html_url || '',
      clone_url: row.clone_url || '',
      default_branch: row.default_branch || 'main',
      hasRwToken: Boolean(row.rw_token_enc),
      hasRoToken: Boolean(row.ro_token_enc),
      hasToken: row.role === 'reference' ? Boolean(row.ro_token_enc || row.rw_token_enc) : Boolean(row.rw_token_enc),
      tokenMode: row.role === 'reference'
        ? (row.ro_token_enc ? 'ro' : (row.rw_token_enc ? 'rw-fallback' : 'default'))
        : (row.rw_token_enc ? 'rw' : 'default'),
    } : {}),
  };
}

export async function listProjectRepos(db, projectSlug, { includeEncrypted = false } = {}) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!db || !VALID_SLUG_RE.test(cleanProject)) return [];
  await ensureRepoVaultTables(db);
  const rRes = await db.prepare(
    'SELECT * FROM project_repos WHERE project_slug = ? ORDER BY created_at ASC'
  ).bind(cleanProject).all();
  const repoRows = rRes.results || [];
  if (repoRows.length === 0) return [];
  const sRes = await db.prepare(
    `SELECT cr.*, pr.project_slug, pr.owner, pr.repo_name, pr.full_name, pr.html_url, pr.clone_url, pr.default_branch, pr.rw_token_enc, pr.ro_token_enc
     FROM crew_repos cr
     JOIN project_repos pr ON pr.id = cr.repo_id
     WHERE pr.project_slug = ?
     ORDER BY cr.crew_slug ASC`
  ).bind(cleanProject).all();
  const seatsByRepo = new Map();
  for (const s of (sRes.results || [])) {
    if (!seatsByRepo.has(s.repo_id)) seatsByRepo.set(s.repo_id, []);
    seatsByRepo.get(s.repo_id).push(formatCrewRepoSeatRow(s));
  }
  return repoRows.map((r) => formatProjectRepoRow(r, {
    seats: seatsByRepo.get(r.id) || [],
    includeEncrypted,
  }));
}

export async function getProjectRepoById(db, repoId, { includeEncrypted = false } = {}) {
  const cleanId = String(repoId || '').trim();
  if (!db || !cleanId) return null;
  await ensureRepoVaultTables(db);
  const row = await db.prepare('SELECT * FROM project_repos WHERE id = ? LIMIT 1').bind(cleanId).first();
  if (!row) return null;
  const sRes = await db.prepare(
    `SELECT cr.*, pr.project_slug, pr.owner, pr.repo_name, pr.full_name, pr.html_url, pr.clone_url, pr.default_branch, pr.rw_token_enc, pr.ro_token_enc
     FROM crew_repos cr
     JOIN project_repos pr ON pr.id = cr.repo_id
     WHERE cr.repo_id = ?
     ORDER BY cr.crew_slug ASC`
  ).bind(cleanId).all();
  const seats = (sRes.results || []).map(formatCrewRepoSeatRow);
  return formatProjectRepoRow(row, { seats, includeEncrypted });
}

export async function upsertProjectRepo(
  db,
  vaultSecret,
  {
    projectSlug,
    owner,
    repoName,
    fullName,
    htmlUrl,
    cloneUrl,
    defaultBranch = 'main',
    description = '',
    rwToken = '',
    rwTokenName = '',
    clearRwToken = false,
    roToken = '',
    roTokenName = '',
    clearRoToken = false,
    actor = 'operator',
  } = {}
) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProject)) throw new Error('Invalid Road Project slug');
  const cleanOwner = String(owner || '').trim();
  const cleanRepo = String(repoName || '').trim();
  const cleanFull = String(fullName || `${cleanOwner}/${cleanRepo}`).trim();
  if (!cleanOwner || !cleanRepo || !cleanFull.includes('/')) {
    throw new Error('Valid GitHub owner and repository name are required');
  }
  await ensureRepoVaultTables(db);
  const cleanBranch = String(defaultBranch || 'main').trim().replace(/[^A-Za-z0-9._/-]/g, '').slice(0, 80) || 'main';
  const cleanDesc = redactText(String(description || '').trim(), 240);
  const cleanHtml = String(htmlUrl || `https://github.com/${cleanFull}`).trim();
  const cleanClone = String(cloneUrl || `https://github.com/${cleanFull}.git`).trim();
  const now = new Date().toISOString();

  const existing = await db.prepare(
    'SELECT * FROM project_repos WHERE project_slug = ? AND LOWER(full_name) = LOWER(?) LIMIT 1'
  ).bind(cleanProject, cleanFull).first();

  let rwEnc = existing?.rw_token_enc || '';
  let rwName = existing?.rw_token_name || '';
  let rwUpdatedAt = existing?.rw_token_updated_at || '';
  if (clearRwToken) {
    rwEnc = '';
    rwName = '';
    rwUpdatedAt = '';
  } else if (String(rwToken || '').trim()) {
    rwEnc = await encryptVaultToken(vaultSecret, rwToken);
    rwName = String(rwTokenName || '').trim().slice(0, 120) || suggestRepoTokenName(cleanProject, cleanRepo, 'rw');
    rwUpdatedAt = now;
  } else if (String(rwTokenName || '').trim() && rwEnc) {
    rwName = String(rwTokenName).trim().slice(0, 120);
  }

  let roEnc = existing?.ro_token_enc || '';
  let roName = existing?.ro_token_name || '';
  let roUpdatedAt = existing?.ro_token_updated_at || '';
  if (clearRoToken) {
    roEnc = '';
    roName = '';
    roUpdatedAt = '';
  } else if (String(roToken || '').trim()) {
    roEnc = await encryptVaultToken(vaultSecret, roToken);
    roName = String(roTokenName || '').trim().slice(0, 120) || suggestRepoTokenName(cleanProject, cleanRepo, 'ro');
    roUpdatedAt = now;
  } else if (String(roTokenName || '').trim() && roEnc) {
    roName = String(roTokenName).trim().slice(0, 120);
  }

  if (!existing) {
    const id = `repo_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db.prepare(
      `INSERT INTO project_repos (
        id, project_slug, owner, repo_name, full_name, html_url, clone_url,
        default_branch, description,
        rw_token_enc, rw_token_name, rw_token_updated_at,
        ro_token_enc, ro_token_name, ro_token_updated_at,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, cleanProject, cleanOwner, cleanRepo, cleanFull, cleanHtml, cleanClone,
      cleanBranch, cleanDesc,
      rwEnc, rwName, rwUpdatedAt,
      roEnc, roName, roUpdatedAt,
      String(actor || 'operator').slice(0, 80), now, now
    ).run();
    return { created: true, repo: await getProjectRepoById(db, id) };
  }

  await db.prepare(
    `UPDATE project_repos SET
      default_branch = ?,
      description = ?,
      rw_token_enc = ?,
      rw_token_name = ?,
      rw_token_updated_at = ?,
      ro_token_enc = ?,
      ro_token_name = ?,
      ro_token_updated_at = ?,
      updated_at = ?
     WHERE id = ?`
  ).bind(
    cleanBranch,
    cleanDesc || existing.description || '',
    rwEnc, rwName, rwUpdatedAt,
    roEnc, roName, roUpdatedAt,
    now, existing.id
  ).run();
  return { created: false, repo: await getProjectRepoById(db, existing.id) };
}

export async function updateProjectRepoById(
  db,
  vaultSecret,
  repoId,
  {
    defaultBranch,
    description,
    rwToken = '',
    rwTokenName = '',
    clearRwToken = false,
    roToken = '',
    roTokenName = '',
    clearRoToken = false,
  } = {}
) {
  const cleanId = String(repoId || '').trim();
  if (!db || !cleanId) return null;
  await ensureRepoVaultTables(db);
  const existing = await db.prepare('SELECT * FROM project_repos WHERE id = ? LIMIT 1').bind(cleanId).first();
  if (!existing) return null;
  const now = new Date().toISOString();

  const nextBranch = defaultBranch !== undefined
    ? (String(defaultBranch || 'main').trim().replace(/[^A-Za-z0-9._/-]/g, '').slice(0, 80) || 'main')
    : existing.default_branch;
  const nextDesc = description !== undefined
    ? redactText(String(description || '').trim(), 240)
    : existing.description;

  let rwEnc = existing.rw_token_enc || '';
  let rwName = existing.rw_token_name || '';
  let rwUpdatedAt = existing.rw_token_updated_at || '';
  if (clearRwToken) {
    rwEnc = '';
    rwName = '';
    rwUpdatedAt = '';
  } else if (String(rwToken || '').trim()) {
    rwEnc = await encryptVaultToken(vaultSecret, rwToken);
    rwName = String(rwTokenName || '').trim().slice(0, 120) || suggestRepoTokenName(existing.project_slug, existing.repo_name, 'rw');
    rwUpdatedAt = now;
  } else if (String(rwTokenName || '').trim() && rwEnc) {
    rwName = String(rwTokenName).trim().slice(0, 120);
  }

  let roEnc = existing.ro_token_enc || '';
  let roName = existing.ro_token_name || '';
  let roUpdatedAt = existing.ro_token_updated_at || '';
  if (clearRoToken) {
    roEnc = '';
    roName = '';
    roUpdatedAt = '';
  } else if (String(roToken || '').trim()) {
    roEnc = await encryptVaultToken(vaultSecret, roToken);
    roName = String(roTokenName || '').trim().slice(0, 120) || suggestRepoTokenName(existing.project_slug, existing.repo_name, 'ro');
    roUpdatedAt = now;
  } else if (String(roTokenName || '').trim() && roEnc) {
    roName = String(roTokenName).trim().slice(0, 120);
  }

  await db.prepare(
    `UPDATE project_repos SET
      default_branch = ?,
      description = ?,
      rw_token_enc = ?,
      rw_token_name = ?,
      rw_token_updated_at = ?,
      ro_token_enc = ?,
      ro_token_name = ?,
      ro_token_updated_at = ?,
      updated_at = ?
     WHERE id = ?`
  ).bind(
    nextBranch, nextDesc,
    rwEnc, rwName, rwUpdatedAt,
    roEnc, roName, roUpdatedAt,
    now, cleanId
  ).run();
  return getProjectRepoById(db, cleanId);
}

export async function deleteProjectRepo(db, repoId) {
  const cleanId = String(repoId || '').trim();
  if (!db || !cleanId) return null;
  await ensureRepoVaultTables(db);
  const existing = await getProjectRepoById(db, cleanId);
  if (!existing) return null;
  await db.prepare('DELETE FROM crew_repos WHERE repo_id = ?').bind(cleanId).run();
  await db.prepare('DELETE FROM project_repos WHERE id = ?').bind(cleanId).run();
  return existing;
}

export async function upsertCrewRepoSeat(
  db,
  { crewSlug, repoId, role = 'target', mountDir = '', scopePaths = '', branchPrefix = '' } = {}
) {
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  const cleanRepoId = String(repoId || '').trim();
  if (!VALID_SLUG_RE.test(cleanCrew)) throw new Error('Invalid crew slug');
  if (!cleanRepoId) throw new Error('repo_id is required');
  await ensureRepoVaultTables(db);
  const repo = await db.prepare('SELECT * FROM project_repos WHERE id = ? LIMIT 1').bind(cleanRepoId).first();
  if (!repo) {
    const err = new Error(`Project repo "${cleanRepoId}" not found.`);
    err.status = 404;
    throw err;
  }
  const cleanRole = String(role || 'target').trim().toLowerCase() === 'reference' ? 'reference' : 'target';
  const cleanMount = sanitizeMountDir(mountDir, repo.repo_name);
  const cleanScope = redactText(String(scopePaths || '').trim(), 200);
  let cleanBranchPrefix = String(branchPrefix || '').trim().replace(/[^A-Za-z0-9._/-]/g, '').slice(0, 80);

  // Guardrail: when multiple crews share a Target seat on the same repo, auto-suggest crew/<slug>/ branch prefix if blank
  if (cleanRole === 'target' && !cleanBranchPrefix) {
    const otherTargets = await db.prepare(
      "SELECT COUNT(*) AS cnt FROM crew_repos WHERE repo_id = ? AND role = 'target' AND crew_slug != ?"
    ).bind(cleanRepoId, cleanCrew).first();
    if (Number(otherTargets?.cnt || 0) > 0) {
      cleanBranchPrefix = `crew/${cleanCrew}/`;
    }
  }

  const secretKey = deriveRepoSecretKey(repo.owner, repo.repo_name);
  const now = new Date().toISOString();
  const id = `seat_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

  await db.prepare(
    `INSERT INTO crew_repos (
      id, crew_slug, repo_id, role, mount_dir, scope_paths, branch_prefix, secret_key, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(crew_slug, repo_id) DO UPDATE SET
      role = excluded.role,
      mount_dir = excluded.mount_dir,
      scope_paths = excluded.scope_paths,
      branch_prefix = excluded.branch_prefix,
      secret_key = excluded.secret_key,
      updated_at = excluded.updated_at`
  ).bind(id, cleanCrew, cleanRepoId, cleanRole, cleanMount, cleanScope, cleanBranchPrefix, secretKey, now, now).run();

  const row = await db.prepare(
    `SELECT cr.*, pr.project_slug, pr.owner, pr.repo_name, pr.full_name, pr.html_url, pr.clone_url, pr.default_branch, pr.rw_token_enc, pr.ro_token_enc
     FROM crew_repos cr
     JOIN project_repos pr ON pr.id = cr.repo_id
     WHERE cr.crew_slug = ? AND cr.repo_id = ? LIMIT 1`
  ).bind(cleanCrew, cleanRepoId).first();
  return formatCrewRepoSeatRow(row);
}

export async function removeCrewRepoSeat(db, crewSlug, repoId) {
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  const cleanRepoId = String(repoId || '').trim();
  if (!db || !VALID_SLUG_RE.test(cleanCrew) || !cleanRepoId) return null;
  await ensureRepoVaultTables(db);
  const row = await db.prepare(
    `SELECT cr.*, pr.project_slug, pr.owner, pr.repo_name, pr.full_name, pr.html_url, pr.clone_url, pr.default_branch, pr.rw_token_enc, pr.ro_token_enc
     FROM crew_repos cr
     JOIN project_repos pr ON pr.id = cr.repo_id
     WHERE cr.crew_slug = ? AND cr.repo_id = ? LIMIT 1`
  ).bind(cleanCrew, cleanRepoId).first();
  if (!row) return null;
  await db.prepare('DELETE FROM crew_repos WHERE crew_slug = ? AND repo_id = ?').bind(cleanCrew, cleanRepoId).run();
  return formatCrewRepoSeatRow(row);
}

export async function recordCrewRepoSyncResult(db, { crewSlug, repoId, status = 'synced', error = '' } = {}) {
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  const cleanRepoId = String(repoId || '').trim();
  if (!db || !VALID_SLUG_RE.test(cleanCrew) || !cleanRepoId) return;
  await ensureRepoVaultTables(db);
  const now = new Date().toISOString();
  await db.prepare(
    `UPDATE crew_repos SET last_synced_at = ?, last_sync_status = ?, last_sync_error = ?, updated_at = ?
     WHERE crew_slug = ? AND repo_id = ?`
  ).bind(now, String(status || 'synced').slice(0, 40), redactText(String(error || ''), 240), now, cleanCrew, cleanRepoId).run();
}

export async function listCrewRepos(db, crewSlug, { includeEncrypted = false } = {}) {
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  if (!db || !VALID_SLUG_RE.test(cleanCrew)) return [];
  await ensureRepoVaultTables(db);
  const res = await db.prepare(
    `SELECT cr.*, pr.project_slug, pr.owner, pr.repo_name, pr.full_name, pr.html_url, pr.clone_url, pr.default_branch, pr.rw_token_enc, pr.ro_token_enc
     FROM crew_repos cr
     JOIN project_repos pr ON pr.id = cr.repo_id
     WHERE cr.crew_slug = ?
     ORDER BY cr.created_at ASC`
  ).bind(cleanCrew).all();
  return (res.results || []).map((row) => {
    const formatted = formatCrewRepoSeatRow(row);
    if (includeEncrypted) {
      formatted._rwTokenEnc = row.rw_token_enc || '';
      formatted._roTokenEnc = row.ro_token_enc || '';
    }
    return formatted;
  });
}

export async function getFleetReposMaps(db) {
  const byProject = {};
  const byCrew = {};
  if (!db) return { byProject, byCrew };
  try {
    await ensureRepoVaultTables(db);
    const [rRes, sRes] = await Promise.all([
      db.prepare('SELECT * FROM project_repos ORDER BY created_at ASC').all(),
      db.prepare(
        `SELECT cr.*, pr.project_slug, pr.owner, pr.repo_name, pr.full_name, pr.html_url, pr.clone_url, pr.default_branch, pr.rw_token_enc, pr.ro_token_enc
         FROM crew_repos cr
         JOIN project_repos pr ON pr.id = cr.repo_id
         ORDER BY cr.created_at ASC`
      ).all(),
    ]);
    const seatsByRepo = new Map();
    for (const s of (sRes.results || [])) {
      const seat = formatCrewRepoSeatRow(s);
      if (!seatsByRepo.has(seat.repo_id)) seatsByRepo.set(seat.repo_id, []);
      seatsByRepo.get(seat.repo_id).push(seat);
      if (!byCrew[seat.crew_slug]) byCrew[seat.crew_slug] = [];
      byCrew[seat.crew_slug].push(seat);
    }
    for (const r of (rRes.results || [])) {
      const repo = formatProjectRepoRow(r, { seats: seatsByRepo.get(r.id) || [] });
      if (!byProject[repo.project_slug]) byProject[repo.project_slug] = [];
      byProject[repo.project_slug].push(repo);
    }
  } catch {
    // Tables not migrated yet
  }
  return { byProject, byCrew };
}

// ---------------------------------------------------------------------------
// Project-Wide Anthropic-Compatible API Provider Vault + 3-Tier Chief Routing
// ---------------------------------------------------------------------------

export const PROVIDER_PRESETS = Object.freeze({
  anthropic: {
    provider_slug: 'anthropic',
    display_name: 'Anthropic API',
    base_url: 'https://api.anthropic.com',
    auth_scheme: 'x-api-key',
    note: 'Direct Anthropic Messages API (x-api-key).',
  },
  openrouter: {
    provider_slug: 'openrouter',
    display_name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api',
    auth_scheme: 'bearer',
    note: 'OpenRouter Anthropic-compatible endpoint (Bearer).',
  },
  cheaperinference: {
    provider_slug: 'cheaperinference',
    display_name: 'CheaperInference',
    base_url: 'https://api.cheaperinference.com',
    auth_scheme: 'bearer',
    note: 'CheaperInference Anthropic-compatible endpoint (Bearer, no /v1 suffix).',
  },
  openscale: {
    provider_slug: 'openscale',
    display_name: 'OpenScale',
    base_url: 'https://api.openscale.so',
    auth_scheme: 'bearer',
    note: 'OpenScale endpoint (requires Anthropic /v1/messages compatibility for Claude Code).',
  },
});

export const MODEL_TIERS = Object.freeze(['opus', 'sonnet', 'haiku']);

export function classifyModelTier(rawModel = '') {
  const m = String(rawModel || '').trim().toLowerCase();
  if (m.includes('opus')) return 'opus';
  if (m.includes('haiku')) return 'haiku';
  return 'sonnet';
}

function normalizeProviderBaseUrl(raw = '') {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s?#]*)?$/i.test(s)) {
    const err = new Error('Provider Base URL must be a valid https:// URL (without query/fragment).');
    err.status = 400;
    throw err;
  }
  return s;
}

export async function ensureProviderVaultTables(db) {
  if (!db) return;
  try {
    const stmts = [
      `CREATE TABLE IF NOT EXISTS project_api_providers (
        id TEXT PRIMARY KEY,
        project_slug TEXT NOT NULL,
        provider_slug TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        base_url TEXT NOT NULL,
        auth_scheme TEXT NOT NULL DEFAULT 'bearer' CHECK (auth_scheme IN ('bearer', 'x-api-key')),
        api_key_enc TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_slug, provider_slug)
      )`,
      'CREATE INDEX IF NOT EXISTS idx_project_api_providers_project ON project_api_providers(project_slug, created_at ASC)',
      `CREATE TABLE IF NOT EXISTS project_model_routes (
        project_slug TEXT NOT NULL,
        tier TEXT NOT NULL CHECK (tier IN ('opus', 'sonnet', 'haiku')),
        provider_slug TEXT NOT NULL DEFAULT '',
        model_id TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_slug, tier)
      )`,
      `CREATE TABLE IF NOT EXISTS crew_billing_config (
        crew_slug TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'claude-sub' CHECK (mode IN ('claude-sub', 'broker')),
        opus_provider TEXT NOT NULL DEFAULT '',
        opus_model TEXT NOT NULL DEFAULT '',
        sonnet_provider TEXT NOT NULL DEFAULT '',
        sonnet_model TEXT NOT NULL DEFAULT '',
        haiku_provider TEXT NOT NULL DEFAULT '',
        haiku_model TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      )`,
    ];
    for (const sql of stmts) {
      await db.prepare(sql).run();
    }
  } catch {
    // Non-fatal if already migrated
  }
}

function formatProjectProviderRow(row, { includeEncrypted = false } = {}) {
  if (!row) return null;
  const out = {
    id: row.id,
    project_slug: row.project_slug,
    provider_slug: row.provider_slug,
    display_name: row.display_name || PROVIDER_PRESETS[row.provider_slug]?.display_name || row.provider_slug,
    base_url: row.base_url,
    auth_scheme: row.auth_scheme === 'x-api-key' ? 'x-api-key' : 'bearer',
    hasApiKey: Boolean(row.api_key_enc),
    enabled: Number(row.enabled ?? 1) !== 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (includeEncrypted) out._apiKeyEnc = row.api_key_enc || '';
  return out;
}

export async function listProjectApiProviders(db, projectSlug, { includeEncrypted = false } = {}) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!db || !VALID_SLUG_RE.test(cleanProject)) return [];
  await ensureProviderVaultTables(db);
  const res = await db.prepare(
    'SELECT * FROM project_api_providers WHERE project_slug = ? ORDER BY created_at ASC'
  ).bind(cleanProject).all();
  return (res.results || []).map((r) => formatProjectProviderRow(r, { includeEncrypted }));
}

export async function upsertProjectApiProvider(
  db,
  vaultSecret,
  { projectSlug, providerSlug, displayName = '', baseUrl = '', authScheme = '', apiKey = '', clearApiKey = false, enabled = true } = {}
) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  const cleanProvider = String(providerSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProject)) {
    const err = new Error('Invalid project_slug');
    err.status = 400;
    throw err;
  }
  if (!VALID_SLUG_RE.test(cleanProvider)) {
    const err = new Error('Invalid provider_slug (use lowercase letters, digits, hyphens)');
    err.status = 400;
    throw err;
  }
  await ensureProviderVaultTables(db);
  const preset = PROVIDER_PRESETS[cleanProvider] || null;
  const existing = await db.prepare(
    'SELECT * FROM project_api_providers WHERE project_slug = ? AND provider_slug = ? LIMIT 1'
  ).bind(cleanProject, cleanProvider).first();

  const resolvedBaseUrl = normalizeProviderBaseUrl(baseUrl || existing?.base_url || preset?.base_url || '');
  const resolvedScheme = 'bearer';
  const resolvedName = redactText(String(displayName || existing?.display_name || preset?.display_name || cleanProvider).trim(), 80);

  // Exclusively Cloudflare AI Gateway (BYOK): raw provider API keys are never stored in D1
  const keyEnc = '';

  const now = new Date().toISOString();
  const enabledInt = enabled === false ? 0 : 1;
  if (!existing) {
    const id = `prov_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await db.prepare(
      `INSERT INTO project_api_providers (
        id, project_slug, provider_slug, display_name, base_url, auth_scheme, api_key_enc, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, cleanProject, cleanProvider, resolvedName, resolvedBaseUrl, resolvedScheme, keyEnc, enabledInt, now, now).run();
  } else {
    await db.prepare(
      `UPDATE project_api_providers SET
        display_name = ?, base_url = ?, auth_scheme = ?, api_key_enc = ?, enabled = ?, updated_at = ?
       WHERE project_slug = ? AND provider_slug = ?`
    ).bind(resolvedName, resolvedBaseUrl, resolvedScheme, keyEnc, enabledInt, now, cleanProject, cleanProvider).run();
  }

  const row = await db.prepare(
    'SELECT * FROM project_api_providers WHERE project_slug = ? AND provider_slug = ? LIMIT 1'
  ).bind(cleanProject, cleanProvider).first();
  return formatProjectProviderRow(row);
}

export async function deleteProjectApiProvider(db, projectSlug, providerSlug) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  const cleanProvider = String(providerSlug || '').trim().toLowerCase();
  if (!db || !VALID_SLUG_RE.test(cleanProject) || !VALID_SLUG_RE.test(cleanProvider)) return false;
  await ensureProviderVaultTables(db);
  await db.prepare(
    'DELETE FROM project_api_providers WHERE project_slug = ? AND provider_slug = ?'
  ).bind(cleanProject, cleanProvider).run();
  // Clear any project routes referencing the deleted provider
  await db.prepare(
    "UPDATE project_model_routes SET provider_slug = '', model_id = '', updated_at = ? WHERE project_slug = ? AND provider_slug = ?"
  ).bind(new Date().toISOString(), cleanProject, cleanProvider).run();
  return true;
}

export async function getProjectModelRoutes(db, projectSlug) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  const routes = {
    opus: { provider_slug: '', model_id: '' },
    sonnet: { provider_slug: '', model_id: '' },
    haiku: { provider_slug: '', model_id: '' },
  };
  if (!db || !VALID_SLUG_RE.test(cleanProject)) return routes;
  await ensureProviderVaultTables(db);
  const res = await db.prepare(
    'SELECT tier, provider_slug, model_id FROM project_model_routes WHERE project_slug = ?'
  ).bind(cleanProject).all();
  for (const r of (res.results || [])) {
    if (routes[r.tier]) {
      routes[r.tier] = {
        provider_slug: String(r.provider_slug || '').trim().toLowerCase(),
        model_id: String(r.model_id || '').trim(),
      };
    }
  }
  return routes;
}

export async function upsertProjectModelRoutes(db, projectSlug, routesObj = {}) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanProject)) {
    const err = new Error('Invalid project_slug');
    err.status = 400;
    throw err;
  }
  await ensureProviderVaultTables(db);
  const now = new Date().toISOString();
  for (const tier of MODEL_TIERS) {
    const entry = routesObj?.[tier];
    if (!entry || typeof entry !== 'object') continue;
    const prov = String(entry.provider_slug ?? entry.provider ?? '').trim().toLowerCase();
    const modelId = String(entry.model_id ?? entry.model ?? '').trim().slice(0, 120);
    if (prov && !VALID_SLUG_RE.test(prov)) {
      const err = new Error(`Invalid provider_slug for tier ${tier}`);
      err.status = 400;
      throw err;
    }
    await db.prepare(
      `INSERT INTO project_model_routes (project_slug, tier, provider_slug, model_id, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_slug, tier) DO UPDATE SET
         provider_slug = excluded.provider_slug,
         model_id = excluded.model_id,
         updated_at = excluded.updated_at`
    ).bind(cleanProject, tier, prov, modelId, now).run();
  }
  return getProjectModelRoutes(db, cleanProject);
}

export async function getCrewBillingConfig(db, crewSlug) {
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  const def = {
    crew_slug: cleanCrew,
    mode: 'claude-sub',
    opus_provider: '',
    opus_model: '',
    sonnet_provider: '',
    sonnet_model: '',
    haiku_provider: '',
    haiku_model: '',
    updated_at: '',
  };
  if (!db || !VALID_SLUG_RE.test(cleanCrew)) return def;
  await ensureProviderVaultTables(db);
  const row = await db.prepare('SELECT * FROM crew_billing_config WHERE crew_slug = ? LIMIT 1').bind(cleanCrew).first();
  return row ? { ...def, ...row } : def;
}

export async function upsertCrewBillingConfig(db, {
  crewSlug,
  mode = 'claude-sub',
  opusProvider = '',
  opusModel = '',
  sonnetProvider = '',
  sonnetModel = '',
  haikuProvider = '',
  haikuModel = '',
} = {}) {
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  if (!VALID_SLUG_RE.test(cleanCrew)) {
    const err = new Error('Invalid crew_slug');
    err.status = 400;
    throw err;
  }
  const cleanMode = String(mode || 'claude-sub').trim().toLowerCase() === 'broker' ? 'broker' : 'claude-sub';
  const cleanSlugOrEmpty = (v) => {
    const s = String(v || '').trim().toLowerCase();
    return s && VALID_SLUG_RE.test(s) ? s : '';
  };
  const cleanModel = (v) => String(v || '').trim().slice(0, 120);
  await ensureProviderVaultTables(db);
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO crew_billing_config (
      crew_slug, mode, opus_provider, opus_model, sonnet_provider, sonnet_model, haiku_provider, haiku_model, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(crew_slug) DO UPDATE SET
      mode = excluded.mode,
      opus_provider = excluded.opus_provider,
      opus_model = excluded.opus_model,
      sonnet_provider = excluded.sonnet_provider,
      sonnet_model = excluded.sonnet_model,
      haiku_provider = excluded.haiku_provider,
      haiku_model = excluded.haiku_model,
      updated_at = excluded.updated_at`
  ).bind(
    cleanCrew,
    cleanMode,
    cleanSlugOrEmpty(opusProvider),
    cleanModel(opusModel),
    cleanSlugOrEmpty(sonnetProvider),
    cleanModel(sonnetModel),
    cleanSlugOrEmpty(haikuProvider),
    cleanModel(haikuModel),
    now
  ).run();
  return getCrewBillingConfig(db, cleanCrew);
}

/**
 * Resolve the effective upstream provider + model for a Crew + requested Anthropic model string.
 * Precedence: Crew tier override -> Project tier default -> first enabled Project provider with a key.
 */
export async function resolveCrewLlmRoute(db, crewSlug, requestedModel = '') {
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  if (!db || !VALID_SLUG_RE.test(cleanCrew)) {
    return { ok: false, status: 400, error: 'Invalid crew slug' };
  }
  await ensureProviderVaultTables(db);
  const crewRow = await db.prepare('SELECT project_slug FROM project_crews WHERE slug = ? LIMIT 1').bind(cleanCrew).first();
  if (!crewRow?.project_slug) {
    return { ok: false, status: 404, error: `Crew "${cleanCrew}" is not linked to a Project.` };
  }
  const projectSlug = crewRow.project_slug;
  const [providers, projectRoutes, crewCfg] = await Promise.all([
    listProjectApiProviders(db, projectSlug, { includeEncrypted: true }),
    getProjectModelRoutes(db, projectSlug),
    getCrewBillingConfig(db, cleanCrew),
  ]);
  const tier = classifyModelTier(requestedModel);
  const crewProv = String(crewCfg[`${tier}_provider`] || '').trim().toLowerCase();
  const crewMod = String(crewCfg[`${tier}_model`] || '').trim();
  const projProv = String(projectRoutes[tier]?.provider_slug || '').trim().toLowerCase();
  const projMod = String(projectRoutes[tier]?.model_id || '').trim();

  const enabledProviders = providers.filter((p) => p.enabled);
  const bySlug = new Map(enabledProviders.map((p) => [p.provider_slug, p]));

  let selectedProvider = null;
  let upstreamModel = '';
  let source = 'fallback';
  if (crewProv && bySlug.has(crewProv)) {
    selectedProvider = bySlug.get(crewProv);
    upstreamModel = crewMod || (crewProv === projProv ? projMod : '');
    source = 'crew-override';
  } else if (projProv && bySlug.has(projProv)) {
    selectedProvider = bySlug.get(projProv);
    upstreamModel = crewMod || projMod;
    source = 'project-tier';
  } else if (enabledProviders.length > 0) {
    selectedProvider = enabledProviders[0];
    upstreamModel = crewMod || '';
    source = 'project-default';
  }

  if (!selectedProvider) {
    return {
      ok: false,
      status: 503,
      error: `No enabled AI Gateway provider route found on Project "${projectSlug}" (tier: ${tier}).`,
    };
  }

  return {
    ok: true,
    projectSlug,
    tier,
    source,
    provider: selectedProvider,
    upstreamModel: upstreamModel || String(requestedModel || '').trim(),
  };
}

export async function getFleetProviderSummaryMaps(db) {
  const byProject = {};
  const byCrew = {};
  if (!db) return { byProject, byCrew };
  try {
    await ensureProviderVaultTables(db);
    const [pRes, rRes, cRes] = await Promise.all([
      db.prepare('SELECT * FROM project_api_providers ORDER BY created_at ASC').all(),
      db.prepare('SELECT * FROM project_model_routes').all(),
      db.prepare('SELECT * FROM crew_billing_config').all(),
    ]);
    for (const p of (pRes.results || [])) {
      const formatted = formatProjectProviderRow(p);
      if (!byProject[formatted.project_slug]) {
        byProject[formatted.project_slug] = { providers: [], routes: { opus: { provider_slug: '', model_id: '' }, sonnet: { provider_slug: '', model_id: '' }, haiku: { provider_slug: '', model_id: '' } } };
      }
      byProject[formatted.project_slug].providers.push(formatted);
    }
    for (const r of (rRes.results || [])) {
      if (!byProject[r.project_slug]) {
        byProject[r.project_slug] = { providers: [], routes: { opus: { provider_slug: '', model_id: '' }, sonnet: { provider_slug: '', model_id: '' }, haiku: { provider_slug: '', model_id: '' } } };
      }
      if (byProject[r.project_slug].routes[r.tier]) {
        byProject[r.project_slug].routes[r.tier] = { provider_slug: r.provider_slug || '', model_id: r.model_id || '' };
      }
    }
    for (const c of (cRes.results || [])) {
      byCrew[c.crew_slug] = c;
    }
  } catch {
    // Tables not migrated yet
  }
  return { byProject, byCrew };
}

// ---------------------------------------------------------------------------
// Monotonic Subscription Send-Slot Ticket Server (20–120s randomized pacing)
// ---------------------------------------------------------------------------

const subSlotsMigratedDbs = new WeakSet();

export async function ensureSubSendSlotsTable(db) {
  if (!db || subSlotsMigratedDbs.has(db)) return;
  try {
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS sub_send_slots (
        account_key TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL DEFAULT 0,
        last_slot_at_ms INTEGER NOT NULL DEFAULT 0,
        last_crew_slug TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      )`
    ).run();
    subSlotsMigratedDbs.add(db);
  } catch {
    // Non-fatal
  }
}

/**
 * Atomically reserve the next monotonically sequenced send timestamp for a Claude Subscription account.
 * Guarantees two SUB crews on the same account never fire prompts simultaneously; spaces consecutive
 * sends by a randomized human gap between `minGapSec` (default 20s) and `maxGapSec` (default 120s).
 */
export async function reserveSubSendSlot(
  db,
  {
    accountKey = 'sub:default',
    crewSlug = '',
    minGapSec = 20,
    maxGapSec = 120,
    nowMs = Date.now(),
    randomFn = Math.random,
  } = {}
) {
  if (!db) {
    return { ok: false, error: 'D1 database binding not configured' };
  }
  await ensureSubSendSlotsTable(db);
  const cleanAccount = String(accountKey || 'sub:default').trim().toLowerCase().slice(0, 160) || 'sub:default';
  const cleanCrew = String(crewSlug || '').trim().toLowerCase().slice(0, 80);
  const minMs = Math.max(0, Number.isFinite(Number(minGapSec)) ? Number(minGapSec) : 20) * 1000;
  const maxMs = Math.max(minMs, (Number.isFinite(Number(maxGapSec)) ? Number(maxGapSec) : 120) * 1000);

  for (let attempt = 0; attempt < 8; attempt++) {
    const existing = await db.prepare(
      'SELECT account_key, last_seq, last_slot_at_ms, last_crew_slug FROM sub_send_slots WHERE account_key = ? LIMIT 1'
    ).bind(cleanAccount).first();

    const rand = Math.min(0.999999, Math.max(0, Number(randomFn())));
    const gapMs = minMs + Math.floor(rand * (maxMs - minMs + 1));
    const nowIso = new Date(nowMs).toISOString();

    if (!existing) {
      const nextSeq = 1;
      const slotAtMs = nowMs;
      try {
        await db.prepare(
          `INSERT INTO sub_send_slots (account_key, last_seq, last_slot_at_ms, last_crew_slug, updated_at)
           VALUES (?, ?, ?, ?, ?)`
        ).bind(cleanAccount, nextSeq, slotAtMs, cleanCrew, nowIso).run();
        return {
          ok: true,
          accountKey: cleanAccount,
          crewSlug: cleanCrew,
          seq: nextSeq,
          sendAtMs: slotAtMs,
          sendAt: new Date(slotAtMs).toISOString(),
          waitMs: 0,
          gapMs: 0,
          previousCrewSlug: '',
        };
      } catch {
        // Concurrent insert race — retry via UPDATE
        continue;
      }
    }

    const prevSeq = Number(existing.last_seq || 0);
    const prevSlotMs = Number(existing.last_slot_at_ms || 0);
    const nextSeq = prevSeq + 1;
    const minNextMs = prevSlotMs > 0 ? (prevSlotMs + gapMs) : nowMs;
    const slotAtMs = nowMs >= minNextMs ? nowMs : minNextMs;
    const waitMs = Math.max(0, slotAtMs - nowMs);

    const upd = await db.prepare(
      `UPDATE sub_send_slots
       SET last_seq = ?, last_slot_at_ms = ?, last_crew_slug = ?, updated_at = ?
       WHERE account_key = ? AND last_seq = ?`
    ).bind(nextSeq, slotAtMs, cleanCrew, nowIso, cleanAccount, prevSeq).run();

    if (Number(upd?.meta?.changes || 0) > 0) {
      return {
        ok: true,
        accountKey: cleanAccount,
        crewSlug: cleanCrew,
        seq: nextSeq,
        sendAtMs: slotAtMs,
        sendAt: new Date(slotAtMs).toISOString(),
        waitMs,
        gapMs,
        previousCrewSlug: String(existing.last_crew_slug || ''),
      };
    }
  }

  return { ok: false, error: 'Could not reserve subscription send slot after concurrent retries' };
}

// ---------------------------------------------------------------------------
// Native Per-Works Cloudflare Access Members (Operators & Preview Viewers)
// ---------------------------------------------------------------------------
async function ensureWorksAccessTable(db) {
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS works_access_members (
      email TEXT PRIMARY KEY,
      role TEXT NOT NULL DEFAULT 'operator' CHECK (role IN ('operator', 'preview')),
      added_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  ).run();
}

export async function listWorksAccessMembers(db) {
  await ensureWorksAccessTable(db);
  const res = await db.prepare(
    `SELECT email, role, added_by, created_at, updated_at
     FROM works_access_members
     ORDER BY CASE role WHEN 'operator' THEN 0 ELSE 1 END, email ASC`
  ).all();
  return (res?.results || []).map((r) => ({
    email: String(r.email || '').toLowerCase(),
    role: r.role === 'preview' ? 'preview' : 'operator',
    addedBy: String(r.added_by || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  }));
}

export async function upsertWorksAccessMember(db, { email, role = 'operator', addedBy = '' } = {}) {
  await ensureWorksAccessTable(db);
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    const err = new Error('Invalid email address.');
    err.status = 400;
    throw err;
  }
  const cleanRole = (role === 'preview' || role === 'viewer') ? 'preview' : 'operator';
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO works_access_members (email, role, added_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`
  ).bind(cleanEmail, cleanRole, String(addedBy || '').slice(0, 120), now, now).run();
  return { email: cleanEmail, role: cleanRole, addedBy: String(addedBy || ''), updatedAt: now };
}

export async function deleteWorksAccessMember(db, email) {
  await ensureWorksAccessTable(db);
  const cleanEmail = String(email || '').trim().toLowerCase();
  const res = await db.prepare('DELETE FROM works_access_members WHERE email = ?').bind(cleanEmail).run();
  return Number(res?.meta?.changes || 0) > 0;
}
