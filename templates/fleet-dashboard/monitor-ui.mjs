/**
 * Live Chat-Style Crew Monitor Page (/monitor and /monitor/:slug) for CC Dispatch Works.
 *
 * Adaptive Bootstrap-style 12-column responsive layout (max 3 columns on desktop):
 *   - 1 crew visible  -> col-12 (single centered chat column, max 960px)
 *   - 2 crews visible -> col-12 col-md-6 (2 columns on >= 768px)
 *   - 3+ crews visible -> col-12 col-md-6 col-lg-4 (3 columns max on >= 1080px, 2 on tablet, 1 on mobile)
 *
 * Every crew pane renders full chat bubbles (Super / Claude Code / Human / Operator Feedback)
 * with live PreToolUse thinking indicator, prominent Barge / Resume Super controls,
 * inline Operator Feedback replies, and 1-click Terminal takeover.
 */

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderMonitorHtml(env = {}, { focusSlug = '' } = {}) {
  const org = env.ROSTER_NAME || env.ORG_NAME || '';
  const domain = String(env.CF_DOMAIN || '').trim().replace(/^\*\./, '').replace(/\/+$/, '');
  const cleanFocus = String(focusSlug || '').trim().toLowerCase();
  const pageTitle = cleanFocus
    ? `Chat Monitor · ${cleanFocus} — CC Dispatch Works`
    : 'Crew Chat Monitor — CC Dispatch Works';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(pageTitle)}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      min-height: 100vh;
    }

    /* Bootstrap-compatible 12-column responsive grid (3 columns max) */
    .container-fluid {
      width: 100%;
      max-width: 1680px;
      margin: 0 auto;
      padding: 14px 16px 28px;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      margin-left: -8px;
      margin-right: -8px;
    }
    .row > [class*="col-"] {
      padding-left: 8px;
      padding-right: 8px;
      margin-bottom: 16px;
      min-width: 0;
    }
    .col-12 { flex: 0 0 100%; max-width: 100%; }
    @media (min-width: 768px) {
      .col-md-6 { flex: 0 0 50%; max-width: 50%; }
    }
    @media (min-width: 1080px) {
      .col-lg-4 { flex: 0 0 33.333333%; max-width: 33.333333%; }
    }
    .single-crew-wrap {
      max-width: 960px;
      margin: 0 auto;
    }

    /* Top bar & controls */
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding-bottom: 10px;
      margin-bottom: 10px;
      border-bottom: 1px solid #21262d;
    }
    .topbar-left {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .topbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    h1 {
      margin: 0;
      font-size: 19px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 999px;
      padding: 3px 10px;
      font-size: 12px;
      color: #c9d1d9;
      white-space: nowrap;
    }
    a.btn, button {
      font: inherit;
      font-size: 12.5px;
      font-weight: 600;
      color: #e6edf3;
      background: #21262d;
      border: 1px solid #30363d;
      border-radius: 8px;
      padding: 6px 11px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: border-color 0.15s, background 0.15s;
    }
    a.btn:hover, button:hover { border-color: #58a6ff; background: #292f37; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    a.btn.primary, button.primary { background: #1f6feb; border-color: #388bfd; color: #fff; }
    a.btn.primary:hover, button.primary:hover { background: #2b7bf7; }

    button.barge-btn {
      background: #3b1d5e;
      border-color: #8957e5;
      color: #e2c5ff;
      font-weight: 700;
    }
    button.barge-btn:hover { background: #4d257a; border-color: #bc8cff; color: #fff; }
    button.resume-btn {
      background: #14432a;
      border-color: #2ea043;
      color: #86efac;
      font-weight: 700;
    }
    button.resume-btn:hover { background: #1c5c39; border-color: #3fb950; color: #fff; }

    select, input[type="text"] {
      font: inherit;
      font-size: 12.5px;
      color: #e6edf3;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 8px;
      padding: 5px 10px;
    }

    /* Crew picker strip */
    .picker-bar {
      display: flex;
      align-items: center;
      gap: 7px;
      flex-wrap: wrap;
      padding: 8px 10px;
      margin-bottom: 14px;
      background: #161b22;
      border: 1px solid #21262d;
      border-radius: 10px;
    }
    .picker-label {
      font-size: 11.5px;
      color: #8b949e;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .crew-chip {
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: #0d1117;
      border: 1px solid #30363d;
      color: #8b949e;
      cursor: pointer;
    }
    .crew-chip.active {
      background: #1f6feb26;
      border-color: #58a6ff;
      color: #e6edf3;
    }
    .crew-chip.barge {
      border-color: #8957e5;
      color: #d2a8ff;
    }
    .crew-chip.attention {
      border-color: #d29922;
      color: #f2cc60;
    }

    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
    .dot.green { background: #3fb950; }
    .dot.amber { background: #e3b341; }
    .dot.purple { background: #bc8cff; }
    .dot.blue { background: #58a6ff; }
    .dot.gray { background: #6e7681; }
    .dot.pulse { animation: pulse 1.6s infinite; }
    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.82); }
    }

    .banner {
      display: none;
      padding: 9px 12px;
      border-radius: 8px;
      margin-bottom: 12px;
      font-size: 12.5px;
    }
    .banner.err { display: block; background: #2c1215; border: 1px solid #f85149; color: #ffb4ae; }
    .banner.info { display: block; background: #0f291a; border: 1px solid #2ea043; color: #86efac; }

    /* Crew Chat Pane */
    .chat-pane {
      display: flex;
      flex-direction: column;
      height: calc(100vh - 178px);
      min-height: 480px;
      max-height: 860px;
      background: #161b22;
      border: 1px solid #30363d;
      border-top: 3px solid #58a6ff;
      border-radius: 12px;
      overflow: hidden;
    }
    .chat-pane.state-working { border-top-color: #3fb950; box-shadow: 0 0 0 1px #2ea04333; }
    .chat-pane.state-barge { border-top-color: #bc8cff; box-shadow: 0 0 0 1px #8957e566; }
    .chat-pane.state-attention { border-top-color: #e3b341; box-shadow: 0 0 0 1px #d2992266; }
    .chat-pane.state-offline { border-top-color: #484f58; opacity: 0.78; }

    .pane-head {
      padding: 10px 12px;
      background: #13171f;
      border-bottom: 1px solid #21262d;
      display: flex;
      flex-direction: column;
      gap: 7px;
      flex-shrink: 0;
    }
    .pane-head-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .pane-title {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 15px;
      font-weight: 700;
      color: #f0f6fc;
      min-width: 0;
    }
    .pane-sub {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      font-size: 11.5px;
      color: #8b949e;
    }
    .state-tag {
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #c9d1d9;
    }
    .state-tag.working { background: #0f291a; border-color: #2ea043; color: #7ee787; }
    .state-tag.barge { background: #2b1847; border-color: #8957e5; color: #d2a8ff; }
    .state-tag.attention { background: #33240a; border-color: #d29922; color: #f2cc60; }
    .state-tag.offline { background: #21262d; border-color: #484f58; color: #8b949e; }
    .proj-tag {
      font-size: 11px;
      padding: 1px 7px;
      border-radius: 999px;
      background: #0d1117;
      border: 1px solid #30363d;
      color: #79c0ff;
    }
    .head-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .head-actions a.btn, .head-actions button {
      padding: 4px 9px;
      font-size: 11.5px;
    }

    /* Chat Message Stream */
    .chat-body {
      flex: 1;
      overflow-y: auto;
      padding: 14px 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      background: #0d1117;
    }
    .msg-row {
      display: flex;
      flex-direction: column;
      max-width: 88%;
    }
    .msg-row.left { align-self: flex-start; align-items: flex-start; }
    .msg-row.right { align-self: flex-end; align-items: flex-end; }
    .msg-row.center { align-self: stretch; max-width: 100%; }

    .msg-meta {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: #8b949e;
      margin-bottom: 3px;
      padding: 0 4px;
    }
    .msg-sender { font-weight: 700; }
    .msg-sender.claude { color: #7ee787; }
    .msg-sender.ag { color: #79c0ff; }
    .msg-sender.human { color: #d2a8ff; }
    .msg-sender.operator_req { color: #f2cc60; }

    .bubble {
      padding: 9px 12px;
      border-radius: 12px;
      font-size: 13px;
      line-height: 1.48;
      white-space: pre-wrap;
      word-break: break-word;
      border: 1px solid #30363d;
    }
    .bubble.claude {
      background: #161b22;
      color: #e6edf3;
      border-top-left-radius: 4px;
    }
    .bubble.ag {
      background: #112640;
      border-color: #1f6feb88;
      color: #e6edf3;
      border-top-right-radius: 4px;
    }
    .bubble.human {
      background: #271740;
      border-color: #8957e588;
      color: #f5ecff;
      border-top-right-radius: 4px;
    }
    .bubble.operator_req {
      background: #2d2109;
      border-color: #d29922;
      color: #fde68a;
    }
    .bubble.thinking {
      background: #112218;
      border-color: #2ea04366;
      color: #a7f3d0;
      border-top-left-radius: 4px;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .chat-empty {
      margin: auto;
      text-align: center;
      color: #8b949e;
      font-size: 13px;
      padding: 24px 14px;
      max-width: 320px;
    }

    /* Sticky Footer / Barge & Feedback Dock */
    .pane-foot {
      padding: 10px 12px;
      background: #13171f;
      border-top: 1px solid #21262d;
      display: flex;
      flex-direction: column;
      gap: 8px;
      flex-shrink: 0;
    }
    .barge-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 8px 10px;
      border-radius: 8px;
      background: #2b1847;
      border: 1px solid #8957e5;
      color: #e2c5ff;
      font-size: 12px;
    }
    .feedback-dock {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 8px 10px;
      border-radius: 8px;
      background: #2d2109;
      border: 1px solid #d29922;
    }
    .feedback-dock-row {
      display: flex;
      gap: 6px;
      align-items: center;
      flex-wrap: wrap;
    }
    .feedback-dock input[type="text"] {
      flex: 1;
      min-width: 140px;
      background: #0d1117;
    }
    .foot-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .order-chip {
      font-size: 11.5px;
      color: #8b949e;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 60%;
    }
    .empty-state {
      padding: 40px 20px;
      text-align: center;
      border: 1px dashed #30363d;
      border-radius: 12px;
      color: #8b949e;
      background: #161b22;
    }
  </style>
</head>
<body>
  <div class="container-fluid">
    <div class="topbar">
      <div class="topbar-left">
        <a class="btn" href="/">← Dashboard</a>
        <h1>💬 Crew Chat Monitor</h1>
        ${org ? `<span class="pill">Works: ${escapeHtml(org)}</span>` : ''}
        ${domain ? `<span class="pill">${escapeHtml(domain)}</span>` : ''}
        <span id="layout-pill" class="pill">Grid: auto (max 3 cols)</span>
      </div>
      <div class="topbar-right">
        <span id="live-pill" class="pill"><span class="dot green pulse"></span>Live</span>
        <button id="refresh-btn" type="button">🔄 Refresh</button>
      </div>
    </div>

    <div id="banner" class="banner"></div>

    <div class="picker-bar">
      <span class="picker-label">Crews:</span>
      <select id="project-filter" aria-label="Filter by Road Project">
        <option value="">All Projects</option>
      </select>
      <button id="select-all-btn" type="button" style="padding:4px 9px;font-size:11.5px">All</button>
      <button id="select-online-btn" type="button" style="padding:4px 9px;font-size:11.5px">Online</button>
      <div id="crew-chips" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center"></div>
    </div>

    <div id="monitor-root">
      <div class="empty-state">Loading live crew conversations...</div>
    </div>
  </div>

  <script>
    const INITIAL_FOCUS = ${JSON.stringify(cleanFocus)};
    const monitorRoot = document.getElementById('monitor-root');
    const crewChipsEl = document.getElementById('crew-chips');
    const projectFilterEl = document.getElementById('project-filter');
    const layoutPillEl = document.getElementById('layout-pill');
    const livePillEl = document.getElementById('live-pill');
    const bannerEl = document.getElementById('banner');
    const refreshBtn = document.getElementById('refresh-btn');

    let latestWorkers = [];
    let latestProjects = [];
    let selectedSlugs = new Set();
    let selectionInitialized = false;
    let pollTimer = null;
    const pinnedScrollBySlug = new Map();
    const feedbackDraftBySlug = new Map();

    function esc(s) {
      return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function showBanner(type, text) {
      if (!text) { bannerEl.className = 'banner'; bannerEl.textContent = ''; return; }
      bannerEl.className = 'banner ' + type;
      bannerEl.textContent = text;
    }

    function fmtElapsed(iso) {
      if (!iso) return '—';
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return '—';
      const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
      if (sec < 60) return sec + 's';
      const min = Math.floor(sec / 60);
      if (min < 60) return min + 'm ' + (sec % 60) + 's';
      const hr = Math.floor(min / 60);
      if (hr < 24) return hr + 'h ' + (min % 60) + 'm';
      return Math.floor(hr / 24) + 'd ' + (hr % 24) + 'h';
    }

    function fmtClockTime(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function roleInfo(sender) {
      switch (sender) {
        case 'ag': return { cls: 'ag', align: 'right', label: '👷 Super' };
        case 'human': return { cls: 'human', align: 'right', label: '👤 YOU (Barge)' };
        case 'claude': return { cls: 'claude', align: 'left', label: '✦ Claude Code' };
        case 'operator_req': return { cls: 'operator_req', align: 'center', label: '🔔 Feedback Needed' };
        default: return { cls: 'claude', align: 'left', label: esc(sender || 'System') };
      }
    }

    function crewStateMeta(w) {
      if (!w.online) return { paneCls: 'state-offline', dotCls: 'gray', tagCls: 'offline', label: 'Offline' };
      if (w.operatorFeedback && w.operatorFeedback.waiting) {
        return { paneCls: 'state-attention', dotCls: 'amber pulse', tagCls: 'attention', label: '🔔 Feedback Needed' };
      }
      if (w.claudeActivity === 'waiting_permission' || w.claudeActivity === 'waiting_input') {
        return { paneCls: 'state-attention', dotCls: 'amber pulse', tagCls: 'attention', label: w.claudeActivity === 'waiting_permission' ? 'Permission Prompt' : 'Waiting Input' };
      }
      if (w.orchestrationPaused) {
        return { paneCls: 'state-barge', dotCls: 'purple', tagCls: 'barge', label: '✋ Barge Active' };
      }
      if (w.claudeActivity === 'working') {
        return { paneCls: 'state-working', dotCls: 'green pulse', tagCls: 'working', label: '⚡ Working' };
      }
      return { paneCls: '', dotCls: 'blue', tagCls: '', label: 'Idle' };
    }

    function getFilteredWorkers() {
      const proj = projectFilterEl.value;
      return latestWorkers.filter((w) => !proj || w.projectSlug === proj);
    }

    function syncQueryParam() {
      if (INITIAL_FOCUS && selectedSlugs.size === 1 && selectedSlugs.has(INITIAL_FOCUS)) return;
      const qs = new URLSearchParams(window.location.search);
      const allFiltered = getFilteredWorkers();
      if (selectedSlugs.size > 0 && selectedSlugs.size < allFiltered.length) {
        qs.set('crews', Array.from(selectedSlugs).join(','));
      } else {
        qs.delete('crews');
      }
      if (projectFilterEl.value) qs.set('project', projectFilterEl.value);
      else qs.delete('project');
      const next = window.location.pathname + (qs.toString() ? '?' + qs.toString() : '');
      window.history.replaceState(null, '', next);
    }

    function initSelectionFromUrl() {
      if (selectionInitialized) return;
      selectionInitialized = true;
      const qs = new URLSearchParams(window.location.search);
      const qProj = (qs.get('project') || '').trim().toLowerCase();
      if (qProj) projectFilterEl.value = qProj;

      const qCrews = (qs.get('crews') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (qCrews.length > 0) {
        selectedSlugs = new Set(qCrews);
        return;
      }
      if (INITIAL_FOCUS) {
        selectedSlugs = new Set([INITIAL_FOCUS]);
        return;
      }
      const visible = getFilteredWorkers();
      const online = visible.filter((w) => w.online);
      const defaults = (online.length > 0 ? online : visible).map((w) => w.slug);
      selectedSlugs = new Set(defaults);
    }

    function renderPicker() {
      const curProj = projectFilterEl.value;
      const projectSlugs = Array.from(new Set(
        latestWorkers.map((w) => w.projectSlug).filter(Boolean).concat((latestProjects || []).map((p) => p.slug).filter(Boolean))
      )).sort();
      projectFilterEl.innerHTML = '<option value="">All Projects</option>' + projectSlugs.map((p) => (
        '<option value="' + esc(p) + '"' + (p === curProj ? ' selected' : '') + '>🛣️ ' + esc(p) + '</option>'
      )).join('');

      const list = getFilteredWorkers();
      crewChipsEl.innerHTML = list.map((w) => {
        const active = selectedSlugs.has(w.slug);
        const st = crewStateMeta(w);
        const extraCls = w.orchestrationPaused ? ' barge' : (st.tagCls === 'attention' ? ' attention' : '');
        return '<button type="button" class="crew-chip' + (active ? ' active' : '') + extraCls + '" data-toggle-crew="' + esc(w.slug) + '">'
          + '<span class="dot ' + st.dotCls + '"></span> ' + esc(w.slug)
          + '</button>';
      }).join('') || '<span style="font-size:12px;color:#8b949e">No crews found</span>';
    }

    function renderMonitorGrid() {
      // Save scroll pin states and open draft inputs before re-rendering
      document.querySelectorAll('.chat-body[data-chat-slug]').forEach((el) => {
        const slug = el.dataset.chatSlug;
        const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        pinnedScrollBySlug.set(slug, distFromBottom < 48);
      });
      document.querySelectorAll('input[data-fb-input]').forEach((inp) => {
        feedbackDraftBySlug.set(inp.dataset.fbInput, inp.value);
      });

      const visible = getFilteredWorkers().filter((w) => selectedSlugs.has(w.slug));
      const count = visible.length;

      // Adaptive Bootstrap 12-column classes (max 3 columns)
      let colClass = 'col-12';
      let layoutDesc = '1 col';
      if (count === 2) {
        colClass = 'col-12 col-md-6';
        layoutDesc = '2 cols (Bootstrap col-md-6)';
      } else if (count >= 3) {
        colClass = 'col-12 col-md-6 col-lg-4';
        layoutDesc = '3 cols max (Bootstrap col-lg-4)';
      }
      layoutPillEl.textContent = count > 0 ? ('Showing ' + count + ' · ' + layoutDesc) : 'No crews selected';

      if (count === 0) {
        monitorRoot.innerHTML = '<div class="empty-state">Select one or more crews above to open their live chat monitors.</div>';
        return;
      }

      const cardsHtml = visible.map((w) => {
        const st = crewStateMeta(w);
        const tel = w.telemetry || {};
        const cc = tel.claude || {};
        const orch = tel.orchestrator || {};
        const fb = w.operatorFeedback || {};
        const msgs = Array.isArray(tel.recentMessages) ? tel.recentMessages : [];
        const isWorking = w.online && w.claudeActivity === 'working';
        const isBarged = Boolean(w.orchestrationPaused);
        const flavorIcon = w.workerFlavor === 'bare' ? '🔧' : '🚧';
        const modelText = [cc.model || '', cc.effort ? '(' + cc.effort + ')' : ''].filter(Boolean).join(' ');
        const ctxPct = Number(cc.contextPct || 0);
        const activeOrder = w.orderbook && w.orderbook.activeOrder;

        const bubblesHtml = msgs.map((m) => {
          const ri = roleInfo(m.sender);
          const timeStr = fmtClockTime(m.ts);
          return '<div class="msg-row ' + ri.align + '">'
            + '<div class="msg-meta">'
              + '<span class="msg-sender ' + ri.cls + '">' + ri.label + '</span>'
              + (timeStr ? '<span>' + esc(timeStr) + '</span>' : '')
              + '<span data-live-ts="' + esc(m.ts) + '">' + fmtElapsed(m.ts) + ' ago</span>'
            + '</div>'
            + '<div class="bubble ' + ri.cls + '">' + esc(m.text) + '</div>'
          + '</div>';
        }).join('');

        const thinkingHtml = isWorking
          ? '<div class="msg-row left">'
              + '<div class="msg-meta"><span class="msg-sender claude">✦ Claude Code</span><span data-live-ts="' + esc(cc.lastTurnStartedAt || orch.lastSentAt) + '">' + fmtElapsed(cc.lastTurnStartedAt || orch.lastSentAt) + '</span></div>'
              + '<div class="bubble thinking"><span class="dot green pulse"></span><span>' + esc(cc.currentTool ? ('⚡ ' + cc.currentTool + (cc.currentToolTarget ? ': ' + cc.currentToolTarget : '')) : 'Thinking...') + '</span></div>'
            + '</div>'
          : '';

        const bodyInner = (bubblesHtml || thinkingHtml)
          ? (bubblesHtml + thinkingHtml)
          : '<div class="chat-empty">' + (w.online ? 'No recent chat turns recorded yet for <strong>' + esc(w.slug) + '</strong>. Live turns will stream here automatically.' : 'Crew <strong>' + esc(w.slug) + '</strong> is currently offline.') + '</div>';

        const headBargeBtn = w.online && w.fullStatusAvailable
          ? (isBarged
              ? '<button type="button" class="resume-btn" data-action="resume" data-slug="' + esc(w.slug) + '" title="Release Barge lock and resume Super automation">▶ Resume</button>'
              : '<button type="button" class="barge-btn" data-action="pause" data-slug="' + esc(w.slug) + '" title="Barge in: immediately pause Super writes so you can steer Claude directly">✋ Barge</button>')
          : '';

        const soloHref = '/monitor/' + encodeURIComponent(w.slug);
        const soloBtn = count > 1
          ? '<a class="btn" href="' + soloHref + '" title="Focus only on ' + esc(w.slug) + '">🔍 Solo</a>'
          : '';

        let footerHtml = '';
        if (fb.waiting) {
          const draft = feedbackDraftBySlug.get(w.slug) || '';
          footerHtml += '<div class="feedback-dock">'
            + '<div style="font-size:12px;color:#fde68a"><strong>🔔 Super asks:</strong> ' + esc(fb.question || 'Input requested') + '</div>'
            + '<div class="feedback-dock-row">'
              + '<input type="text" data-fb-input="' + esc(w.slug) + '" value="' + esc(draft) + '" placeholder="Type reply to Super..." />'
              + '<button type="button" class="primary" data-fb-send="' + esc(w.slug) + '">Send</button>'
              + '<button type="button" data-fb-approve="' + esc(w.slug) + '">✓ Approve</button>'
            + '</div>'
          + '</div>';
        }
        if (isBarged) {
          footerHtml += '<div class="barge-banner">'
            + '<span><strong>✋ Barge Active</strong> — Super paused' + (w.pausedReason ? ' (' + esc(w.pausedReason) + ')' : '') + '</span>'
            + '<div style="display:flex;gap:6px;flex-wrap:wrap">'
              + '<a class="btn primary" href="' + esc(w.urls.terminal) + '" target="_blank" rel="noopener noreferrer">💻 Open Terminal</a>'
              + '<button type="button" class="resume-btn" data-action="resume" data-slug="' + esc(w.slug) + '">▶ Resume Super</button>'
            + '</div>'
          + '</div>';
        } else {
          footerHtml += '<div class="foot-bar">'
            + '<div class="order-chip">' + (activeOrder ? ('📋 ' + esc(activeOrder.title)) : (w.online ? 'Super channel open' : 'Offline')) + '</div>'
            + '<div style="display:flex;gap:6px;align-items:center">'
              + (w.online && w.fullStatusAvailable ? '<button type="button" class="barge-btn" data-action="pause" data-slug="' + esc(w.slug) + '">✋ Barge In</button>' : '')
              + '<a class="btn" href="' + esc(w.urls.terminal) + '" target="_blank" rel="noopener noreferrer">💻 Terminal</a>'
            + '</div>'
          + '</div>';
        }

        return '<div class="' + colClass + '">'
          + '<section class="chat-pane ' + st.paneCls + '">'
            + '<div class="pane-head">'
              + '<div class="pane-head-row">'
                + '<div class="pane-title"><span class="dot ' + st.dotCls + '"></span><span>' + flavorIcon + ' ' + esc(w.slug) + '</span>'
                  + (w.projectSlug ? '<span class="proj-tag">' + esc(w.projectSlug) + '</span>' : '')
                + '</div>'
                + '<div class="head-actions">'
                  + headBargeBtn
                  + soloBtn
                  + '<a class="btn" href="' + esc(w.urls.control) + '" target="_blank" rel="noopener noreferrer" title="Open /control page">🎛️</a>'
                + '</div>'
              + '</div>'
              + '<div class="pane-sub">'
                + '<span class="state-tag ' + st.tagCls + '">' + esc(st.label) + '</span>'
                + (modelText ? '<span>' + esc(modelText) + '</span>' : '')
                + (ctxPct > 0 ? '<span>Ctx ' + ctxPct + '%</span>' : '')
              + '</div>'
            + '</div>'
            + '<div class="chat-body" data-chat-slug="' + esc(w.slug) + '">' + bodyInner + '</div>'
            + '<div class="pane-foot">' + footerHtml + '</div>'
          + '</section>'
        + '</div>';
      }).join('');

      const wrapperClass = count === 1 ? 'single-crew-wrap' : '';
      monitorRoot.innerHTML = '<div class="' + wrapperClass + '"><div class="row">' + cardsHtml + '</div></div>';

      // Restore auto-scroll for pinned panes
      document.querySelectorAll('.chat-body[data-chat-slug]').forEach((el) => {
        const slug = el.dataset.chatSlug;
        const shouldPin = pinnedScrollBySlug.has(slug) ? pinnedScrollBySlug.get(slug) : true;
        if (shouldPin) el.scrollTop = el.scrollHeight;
      });
    }

    async function runWorkerAction(slug, action, payload = {}) {
      showBanner('', '');
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/' + action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }));
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        if (action === 'pause') showBanner('info', '✋ Barged in on ' + slug + ' — Super automation is now paused. Open Terminal to steer Claude directly.');
        else if (action === 'resume') showBanner('info', '▶ Resumed Super automation on ' + slug + '.');
        else if (action === 'feedback-reply') {
          feedbackDraftBySlug.delete(slug);
          showBanner('info', 'Sent Operator reply to ' + slug + '.');
        }
        await loadFleet(true);
      } catch (err) {
        showBanner('err', 'Action failed on ' + slug + ': ' + (err && err.message ? err.message : String(err)));
      }
    }

    function scheduleNextPoll() {
      if (pollTimer) clearTimeout(pollTimer);
      const anyActive = latestWorkers.some((w) => selectedSlugs.has(w.slug) && w.online && (w.claudeActivity === 'working' || (w.operatorFeedback && w.operatorFeedback.waiting)));
      pollTimer = setTimeout(() => loadFleet(false), anyActive ? 3000 : 8000);
    }

    async function loadFleet(forceFresh) {
      if (pollTimer) clearTimeout(pollTimer);
      try {
        const res = await fetch('/api/fleet' + (forceFresh ? '?fresh=1' : ''), { headers: { Accept: 'application/json' } });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        latestWorkers = Array.isArray(data.workers) ? data.workers : [];
        latestProjects = Array.isArray(data.roadProjects) ? data.roadProjects : [];
        initSelectionFromUrl();
        renderPicker();
        renderMonitorGrid();
        livePillEl.innerHTML = '<span class="dot green pulse"></span>Live · ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      } catch (err) {
        livePillEl.innerHTML = '<span class="dot amber"></span>Retrying';
        showBanner('err', 'Failed to refresh monitor: ' + (err && err.message ? err.message : String(err)));
      } finally {
        scheduleNextPoll();
      }
    }

    // Delegated UI interactions
    crewChipsEl.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-toggle-crew]');
      if (!btn) return;
      const slug = btn.dataset.toggleCrew;
      if (selectedSlugs.has(slug)) selectedSlugs.delete(slug);
      else selectedSlugs.add(slug);
      syncQueryParam();
      renderPicker();
      renderMonitorGrid();
    });

    projectFilterEl.addEventListener('change', () => {
      const filtered = getFilteredWorkers();
      selectedSlugs = new Set(filtered.map((w) => w.slug));
      syncQueryParam();
      renderPicker();
      renderMonitorGrid();
    });

    document.getElementById('select-all-btn').addEventListener('click', () => {
      selectedSlugs = new Set(getFilteredWorkers().map((w) => w.slug));
      syncQueryParam();
      renderPicker();
      renderMonitorGrid();
    });

    document.getElementById('select-online-btn').addEventListener('click', () => {
      selectedSlugs = new Set(getFilteredWorkers().filter((w) => w.online).map((w) => w.slug));
      syncQueryParam();
      renderPicker();
      renderMonitorGrid();
    });

    monitorRoot.addEventListener('click', (e) => {
      const actBtn = e.target.closest('button[data-action][data-slug]');
      if (actBtn) {
        actBtn.disabled = true;
        runWorkerAction(actBtn.dataset.slug, actBtn.dataset.action).finally(() => { actBtn.disabled = false; });
        return;
      }
      const sendBtn = e.target.closest('button[data-fb-send]');
      if (sendBtn) {
        const slug = sendBtn.dataset.fbSend;
        const inp = monitorRoot.querySelector('input[data-fb-input="' + slug + '"]');
        const reply = inp ? inp.value.trim() : '';
        if (!reply) return;
        sendBtn.disabled = true;
        runWorkerAction(slug, 'feedback-reply', { reply, approve: false }).finally(() => { sendBtn.disabled = false; });
        return;
      }
      const appBtn = e.target.closest('button[data-fb-approve]');
      if (appBtn) {
        const slug = appBtn.dataset.fbApprove;
        const inp = monitorRoot.querySelector('input[data-fb-input="' + slug + '"]');
        const reply = inp ? inp.value.trim() : '';
        appBtn.disabled = true;
        runWorkerAction(slug, 'feedback-reply', { reply: reply || 'Approved — continue.', approve: true }).finally(() => { appBtn.disabled = false; });
      }
    });

    monitorRoot.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target && e.target.matches('input[data-fb-input]')) {
        e.preventDefault();
        const slug = e.target.dataset.fbInput;
        const reply = e.target.value.trim();
        if (reply) runWorkerAction(slug, 'feedback-reply', { reply, approve: false });
      }
    });

    refreshBtn.addEventListener('click', () => loadFleet(true));

    // 1s live elapsed-time clock ticks
    setInterval(() => {
      document.querySelectorAll('[data-live-ts]').forEach((el) => {
        const ts = el.dataset.liveTs;
        if (!ts) return;
        const suffix = el.closest('.msg-meta') && !el.closest('.msg-row')?.querySelector('.bubble.thinking') ? ' ago' : '';
        el.textContent = fmtElapsed(ts) + suffix;
      });
    }, 1000);

    loadFleet(false);
  </script>
</body>
</html>`;
}
