/**
 * Per-Road-Project Live Chat Monitor (/monitor/:projectSlug),
 * Road Project Monitor Picker (/monitor), and
 * Exclusive Unassigned Crew Direct Chat (/chat/:crewSlug)
 * for CC Dispatch Works.
 *
 * Adaptive Bootstrap-style 12-column responsive layout (max 2 columns on desktop):
 *   - 1 crew visible  -> col-12 (single centered chat column, max 1020px)
 *   - 2+ crews visible -> col-12 col-md-6 (2 columns max on >= 768px, 1 on mobile)
 *
 * Scope rules:
 *   - /monitor               -> Road Project picker only (no cross-project crew grid)
 *   - /monitor/:projectSlug  -> Strictly scoped to that Road Project's crews, with per-crew
 *                               Barge / Resume Super controls and project-wide Barge All / Resume All
 *   - /chat/:crewSlug        -> Exclusive direct chat interface for an unassigned crew (no Super / no Barge).
 *                               If the crew is assigned to a Road Project, links straight to /monitor/:projectSlug.
 *   - ?embed=1               -> Compact chrome for embedding inside the single-open Dashboard modal overlay.
 */

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const SHARED_BASE_CSS = `
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      min-height: 100vh;
    }
    body.embed-mode {
      background: #232830;
    }
    body.embed-mode .hide-in-embed { display: none !important; }
    body.embed-mode .container-fluid { padding: 10px 14px 14px; }
    body.embed-mode .topbar { border-bottom-color: #3b434f; }
    body.embed-mode .selector-bar { background: #2b313b; border-color: #444c56; }
    body.embed-mode .chat-pane {
      height: calc(100vh - 134px);
      min-height: 420px;
      max-height: none;
      background: #2b313b;
      border-color: #444c56;
    }
    body.embed-mode .chat-pane.unassigned-pane { height: calc(100vh - 86px); }
    body.embed-mode .pane-header,
    body.embed-mode .pane-footer { background: #303742; border-color: #444c56; }
    body.embed-mode .chat-feed { background: #080a0e; }
    body.embed-mode .picker-card,
    body.embed-mode .empty-state { background: #2b313b; border-color: #444c56; }

    /* Bootstrap-compatible 12-column responsive grid (2 columns max) */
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
    .single-crew-wrap {
      max-width: 1020px;
      margin: 0 auto;
    }

    /* 3-Mode Segmented Switcher (Chat | Advised Chat | Auto Chat) */
    .mode-switch {
      display: inline-flex;
      align-items: center;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 999px;
      padding: 2px;
      gap: 2px;
    }
    .mode-switch button.mode-opt {
      background: transparent;
      border: 1px solid transparent;
      border-radius: 999px;
      padding: 3px 9px;
      font-size: 11.5px;
      font-weight: 600;
      color: #8b949e;
      cursor: pointer;
    }
    .mode-switch button.mode-opt:hover {
      color: #e6edf3;
      background: #21262d;
    }
    .mode-switch button.mode-opt.active-chat {
      background: #30363d;
      border-color: #6e7681;
      color: #f0f6fc;
    }
    .mode-switch button.mode-opt.active-advised {
      background: #1f6feb33;
      border-color: #388bfd;
      color: #9ecbff;
    }
    .mode-switch button.mode-opt.active-auto {
      background: #9e6a0344;
      border-color: #d29922;
      color: #f2cc60;
    }

    /* Pane body: full-width almost-black chat stream + floating Super Advice overlay (Advised Chat) */
    .pane-body {
      position: relative;
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .advice-overlay {
      position: absolute;
      top: 10px;
      left: 12px;
      right: 12px;
      z-index: 20;
      pointer-events: none;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
    }
    .advice-reopen-pill {
      pointer-events: auto;
      background: #1f6febdd;
      border: 1px solid #58a6ff;
      color: #ffffff;
      border-radius: 999px;
      padding: 5px 12px;
      font-size: 12px;
      font-weight: 600;
      box-shadow: 0 8px 22px rgba(0, 0, 0, 0.55);
    }
    .advice-reopen-pill:hover {
      background: #388bfd;
      border-color: #9ecbff;
    }
    .advice-float-card {
      pointer-events: auto;
      width: 100%;
      background: rgba(35, 40, 48, 0.96);
      backdrop-filter: blur(8px);
      border: 1px solid #388bfd99;
      border-radius: 12px;
      padding: 12px 14px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.78), 0 0 0 1px rgba(255, 255, 255, 0.05);
      display: flex;
      flex-direction: column;
      gap: 9px;
      max-height: calc(100% - 20px);
      overflow-y: auto;
    }
    .advice-float-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .advice-float-title {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 12px;
      font-weight: 700;
      color: #9ecbff;
    }
    .advice-float-head-right {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .advice-stepper {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      color: #c9d1d9;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 999px;
      padding: 1px 6px;
    }
    .advice-stepper button {
      background: transparent;
      border: 0;
      color: #9ecbff;
      padding: 1px 4px;
      font-size: 12px;
      line-height: 1;
    }
    .advice-stepper button:hover { background: #30363d; border-radius: 4px; }
    .advice-close-btn {
      background: #2b313b;
      border: 1px solid #484f58;
      color: #e6edf3;
      padding: 2px 7px;
      font-size: 12px;
      border-radius: 6px;
      line-height: 1.2;
    }
    .advice-close-btn:hover { background: #3b434f; color: #ffffff; }
    .advice-label {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #8b949e;
      margin-bottom: 3px;
    }
    .advice-judgement {
      font-size: 12.5px;
      line-height: 1.45;
      color: #f2cc60;
      background: #9e6a0322;
      border-left: 3px solid #d29922;
      padding: 6px 9px;
      border-radius: 0 6px 6px 0;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .advice-prompt-box {
      background: #080a0e;
      border: 1px solid #30363d;
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 12px;
      line-height: 1.45;
      color: #e6edf3;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      max-height: 180px;
      overflow-y: auto;
    }
    .advice-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      flex-wrap: wrap;
      padding-top: 2px;
    }
    .copy-advice-btn {
      padding: 5px 11px;
      font-size: 12px;
      border-radius: 6px;
      background: #1f6feb26;
      border: 1px solid #388bfd88;
      color: #a5d6ff;
      font-weight: 600;
    }
    .copy-advice-btn:hover { background: #1f6feb44; color: #fff; border-color: #58a6ff; }
    .copy-advice-btn.copied {
      background: #23863655;
      border-color: #2ea043;
      color: #7ee787;
    }
    .send-advice-btn {
      padding: 5px 12px;
      font-size: 12px;
      border-radius: 6px;
      background: #238636;
      border: 1px solid #2ea043;
      color: #ffffff;
      font-weight: 600;
    }
    .send-advice-btn:hover { background: #2ea043; border-color: #3fb950; }

    .auto-banner {
      background: #9e6a0328;
      border-bottom: 1px solid #d2992288;
      padding: 7px 13px;
      font-size: 12px;
      color: #f2cc60;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }

    /* Auto Chat 1-Hour Warning Confirmation Modal */
    .warn-modal-backdrop {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(1, 4, 9, 0.78);
      z-index: 1200;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .warn-modal-backdrop.open { display: flex; }
    .warn-modal {
      width: 100%;
      max-width: 520px;
      background: #232830;
      border: 1px solid #d29922aa;
      border-radius: 14px;
      padding: 18px 20px;
      box-shadow: 0 22px 56px rgba(0, 0, 0, 0.75);
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .warn-modal h2 {
      margin: 0;
      font-size: 16px;
      color: #f2cc60;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .warn-modal p {
      margin: 0;
      font-size: 13px;
      line-height: 1.5;
      color: #d0d7de;
    }
    .warn-callout {
      background: #9e6a0322;
      border: 1px solid #d2992277;
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 12.5px;
      line-height: 1.5;
      color: #f8e3a1;
    }
    .warn-check-label {
      display: flex;
      align-items: flex-start;
      gap: 9px;
      font-size: 12.5px;
      line-height: 1.45;
      color: #e6edf3;
      cursor: pointer;
      user-select: none;
    }
    .warn-check-label input { margin-top: 2px; flex-shrink: 0; }
    .warn-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      padding-top: 4px;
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
      min-width: 0;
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
    .project-brief-line {
      margin: -4px 0 12px;
      font-size: 12.5px;
      color: #8b949e;
      line-height: 1.45;
    }
    button, a.btn, select.ctrl-select {
      background: #21262d;
      color: #e6edf3;
      border: 1px solid #30363d;
      border-radius: 6px;
      padding: 6px 11px;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    button:hover, a.btn:hover, select.ctrl-select:hover {
      background: #30363d;
      border-color: #8b949e;
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    button.primary, a.btn.primary {
      background: #1f6feb;
      border-color: #388bfd;
      color: #ffffff;
    }
    button.primary:hover, a.btn.primary:hover {
      background: #388bfd;
    }
    button.barge-btn {
      background: #b623242b;
      border-color: #f85149;
      color: #ff7b72;
      font-weight: 700;
    }
    button.barge-btn:hover {
      background: #b6232455;
      border-color: #ff7b72;
    }
    button.resume-btn {
      background: #2386362b;
      border-color: #2ea043;
      color: #7ee787;
      font-weight: 700;
    }
    button.resume-btn:hover {
      background: #23863655;
      border-color: #7ee787;
    }

    .dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
    .dot.green { background: #3fb950; box-shadow: 0 0 6px #3fb95088; }
    .dot.blue { background: #58a6ff; }
    .dot.amber { background: #d29922; box-shadow: 0 0 6px #d2992288; }
    .dot.purple { background: #a371f7; box-shadow: 0 0 6px #a371f788; }
    .dot.red { background: #f85149; }
    .dot.gray { background: #6e7681; }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid transparent;
      white-space: nowrap;
    }
    .badge.ok { background: #23863633; color: #7ee787; border-color: #2ea04366; }
    .badge.blue { background: #1f6feb33; color: #79c0ff; border-color: #388bfd66; }
    .badge.warn { background: #9e6a0333; color: #f2cc60; border-color: #d2992266; }
    .badge.purple { background: #8957e533; color: #d2a8ff; border-color: #a371f766; }
    .badge.err { background: #da363333; color: #ff7b72; border-color: #f8514966; }
    .badge.muted { background: #30363d66; color: #8b949e; border-color: #30363d; }

    /* Crew selector bar (scoped to crews within this Road Project) */
    .selector-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 12px;
      padding: 8px 12px;
      background: #161b22;
      border: 1px solid #21262d;
      border-radius: 10px;
    }
    .selector-label {
      font-size: 11.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #8b949e;
      margin-right: 2px;
    }
    .crew-chips {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      flex: 1;
    }
    .crew-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      background: #0d1117;
      border: 1px solid #30363d;
      color: #8b949e;
      cursor: pointer;
      user-select: none;
    }
    .crew-chip:hover { border-color: #58a6ff; color: #c9d1d9; }
    .crew-chip.active {
      background: #1f6feb26;
      border-color: #388bfd;
      color: #e6edf3;
      font-weight: 600;
    }
    .crew-chip.barged { border-color: #a371f7; }
    .crew-chip.attention { border-color: #d29922; }
    .grid-layout-pill {
      font-size: 11px;
      color: #8b949e;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 999px;
      padding: 2px 9px;
      white-space: nowrap;
    }

    /* Chat pane card */
    .chat-pane {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      display: flex;
      flex-direction: column;
      height: calc(100vh - 180px);
      min-height: 480px;
      max-height: 920px;
      overflow: hidden;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    .chat-pane.unassigned-pane {
      height: calc(100vh - 120px);
    }
    .chat-pane.state-working { border-color: #2ea043aa; }
    .chat-pane.state-barge { border-color: #a371f7; box-shadow: 0 0 0 1px #a371f733; }
    .chat-pane.state-attention { border-color: #d29922; box-shadow: 0 0 0 1px #d2992244; }
    .chat-pane.state-offline { opacity: 0.72; }

    .pane-header {
      padding: 11px 13px 10px;
      background: #12171e;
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
    .pane-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .pane-slug {
      font-size: 15px;
      font-weight: 700;
      color: #f0f6fc;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pane-meta {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 11.5px;
      color: #8b949e;
    }
    .pane-meta code {
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 4px;
      padding: 1px 5px;
      font-size: 11px;
      color: #c9d1d9;
    }

    .barge-banner {
      background: #8957e522;
      border-bottom: 1px solid #a371f766;
      padding: 7px 13px;
      font-size: 12px;
      color: #e2caff;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .feedback-banner {
      background: #9e6a0322;
      border-bottom: 1px solid #d2992288;
      padding: 8px 13px;
      font-size: 12px;
      color: #f2cc60;
      flex-shrink: 0;
    }

    /* Chat message stream */
    .chat-feed {
      flex: 1;
      overflow-y: auto;
      padding: 14px 13px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      background: #080a0e;
      scroll-behavior: smooth;
    }
    .chat-empty {
      margin: auto;
      text-align: center;
      color: #8b949e;
      font-size: 13px;
      max-width: 360px;
      line-height: 1.5;
    }

    .msg-row {
      display: flex;
      flex-direction: column;
      max-width: 90%;
      gap: 3px;
    }
    .msg-row.left { align-self: flex-start; }
    .msg-row.right { align-self: flex-end; align-items: flex-end; }
    .msg-row.center { align-self: center; max-width: 96%; width: 100%; }

    .msg-sender {
      font-size: 11px;
      font-weight: 600;
      color: #8b949e;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 0 4px;
    }
    .msg-sender.claude { color: #7ee787; }
    .msg-sender.super { color: #79c0ff; }
    .msg-sender.human { color: #d2a8ff; }
    .msg-sender.feedback { color: #f2cc60; }

    .msg-bubble {
      padding: 9px 12px;
      border-radius: 12px;
      font-size: 13px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
      border: 1px solid #30363d;
      background: #161b22;
      color: #e6edf3;
    }
    .msg-row.left .msg-bubble { border-top-left-radius: 4px; }
    .msg-row.right .msg-bubble { border-top-right-radius: 4px; }
    .msg-bubble.claude {
      background: #122119;
      border-color: #23863666;
    }
    .msg-bubble.super {
      background: #122036;
      border-color: #1f6feb88;
    }
    .msg-bubble.human {
      background: #221633;
      border-color: #8957e588;
    }
    .msg-bubble.feedback {
      background: #2b2109;
      border-color: #d2992288;
      color: #f8e3a1;
    }
    .msg-bubble.optimistic {
      opacity: 0.78;
      border-style: dashed;
    }

    .live-thinking {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      border-radius: 12px;
      border-top-left-radius: 4px;
      background: #0f2419;
      border: 1px dashed #2ea043aa;
      color: #7ee787;
      font-size: 12.5px;
      align-self: flex-start;
      max-width: 92%;
    }
    .pulse-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #3fb950;
      animation: pulse 1.3s infinite ease-in-out;
      flex-shrink: 0;
    }
    @keyframes pulse {
      0%, 100% { opacity: 0.35; transform: scale(0.85); }
      50% { opacity: 1; transform: scale(1.15); }
    }

    /* Pane footer: Barge / Reply / Direct Chat composer */
    .pane-footer {
      padding: 10px 12px;
      background: #12171e;
      border-top: 1px solid #21262d;
      display: flex;
      flex-direction: column;
      gap: 8px;
      flex-shrink: 0;
    }
    .pane-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .pane-actions-left, .pane-actions-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .reply-form, .chat-composer {
      display: flex;
      gap: 6px;
      align-items: center;
      flex-wrap: nowrap;
    }
    .reply-form input, .chat-composer input {
      flex: 1;
      min-width: 0;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 6px;
      color: #e6edf3;
      padding: 7px 10px;
      font-size: 12.5px;
    }
    .reply-form input { border-color: #d2992288; }
    .reply-form input:focus { outline: none; border-color: #f2cc60; }
    .chat-composer input:focus { outline: none; border-color: #58a6ff; }
    .composer-hint {
      font-size: 11.5px;
      color: #8b949e;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .composer-err { color: #ff7b72; font-size: 11.5px; }
    .composer-ok { color: #7ee787; font-size: 11.5px; }

    /* Picker & empty states */
    .empty-state {
      background: #161b22;
      border: 1px dashed #30363d;
      border-radius: 12px;
      padding: 36px 20px;
      text-align: center;
      color: #8b949e;
      max-width: 680px;
      margin: 28px auto;
    }
    .empty-state h2 { margin: 0 0 8px; font-size: 16px; color: #e6edf3; }
    .empty-state p { margin: 0 0 14px; font-size: 13px; line-height: 1.5; }

    .picker-section-title {
      font-size: 13px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #8b949e;
      margin: 18px 0 10px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .picker-card {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 14px 16px;
      height: 100%;
      display: flex;
      flex-direction: column;
      gap: 10px;
      justify-content: space-between;
    }
    .picker-card:hover { border-color: #58a6ff88; }
    .picker-card h2 {
      margin: 0;
      font-size: 15.5px;
      color: #f0f6fc;
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .picker-brief {
      font-size: 12.5px;
      color: #8b949e;
      line-height: 1.45;
      margin: 0;
    }
    .picker-pills {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    .picker-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-top: 8px;
      border-top: 1px solid #21262d;
      flex-wrap: wrap;
    }

    .toast {
      position: fixed;
      bottom: 18px;
      right: 18px;
      background: #161b22;
      border: 1px solid #30363d;
      color: #e6edf3;
      padding: 9px 14px;
      border-radius: 8px;
      font-size: 12.5px;
      box-shadow: 0 8px 24px #00000088;
      z-index: 999;
      display: none;
    }
    .toast.show { display: block; }
    .toast.err { border-color: #f85149; color: #ff7b72; }
    .toast.ok { border-color: #2ea043; color: #7ee787; }
`;

const SHARED_CLIENT_HELPERS = `
    const IS_EMBED = new URLSearchParams(window.location.search).get('embed') === '1';
    if (IS_EMBED) {
      document.body.classList.add('embed-mode');
      window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          const warnModal = document.getElementById('auto-chat-modal');
          if (warnModal && warnModal.classList.contains('open')) {
            warnModal.classList.remove('open');
            return;
          }
          try { window.parent.postMessage({ type: 'close-monitor-modal' }, window.location.origin); } catch {}
        }
      });
    }

    function embedHref(path) {
      if (!IS_EMBED) return path;
      return path + (path.includes('?') ? '&' : '?') + 'embed=1';
    }

    function notifyParentNav(title, standaloneUrl) {
      if (!IS_EMBED) return;
      try {
        window.parent.postMessage({ type: 'monitor-modal-nav', title, url: standaloneUrl }, window.location.origin);
      } catch {}
    }

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtDur(sec) {
      if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
      const s = Math.floor(sec);
      if (s < 60) return s + 's';
      const m = Math.floor(s / 60);
      if (m < 60) return m + 'm ' + (s % 60) + 's';
      const h = Math.floor(m / 60);
      return h + 'h ' + (m % 60) + 'm';
    }

    function fmtRelTime(iso) {
      if (!iso) return '';
      const ms = typeof iso === 'number' ? iso : Date.parse(iso);
      if (!Number.isFinite(ms)) return '';
      const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
      if (diff < 60) return diff + 's ago';
      if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
      if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
      return new Date(ms).toLocaleDateString();
    }

    function fmtTokens(n) {
      const v = Number(n || 0);
      if (!Number.isFinite(v) || v <= 0) return '0';
      if (v >= 1000000) return (v / 1000000).toFixed(1) + 'M';
      if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
      return String(Math.round(v));
    }

    let toastTimer = null;
    function showToast(msg, kind) {
      const el = document.getElementById('toast');
      if (!el) return;
      el.textContent = msg;
      el.className = 'toast show ' + (kind || '');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { el.className = 'toast'; }, 3600);
    }

    function roleInfo(sender, isUnassignedChat) {
      switch (sender) {
        case 'claude':
          return { align: 'left', cls: 'claude', label: '✦ Claude Code' };
        case 'human':
          return { align: 'right', cls: 'human', label: isUnassignedChat ? '👤 YOU' : '👤 YOU (Barge)' };
        case 'operator_feedback':
          return { align: 'right', cls: 'feedback', label: '💬 Operator Reply' };
        case 'feedback_request':
          return { align: 'center', cls: 'feedback', label: '🔔 Feedback Requested' };
        case 'ag':
        case 'super':
          return { align: 'right', cls: isUnassignedChat ? 'human' : 'super', label: isUnassignedChat ? '👤 Prompt' : '👷 Super' };
        default:
          return { align: 'right', cls: 'super', label: '• ' + (sender || 'Message') };
      }
    }

    // Track recently sent local prompts so the user sees immediate feedback while hooks settle
    const pendingLocalPrompts = new Map();

    function extractWorkerTelemetry(w) {
      const tel = (w && w.telemetry && typeof w.telemetry === 'object') ? w.telemetry : {};
      const cc = (tel.claude && typeof tel.claude === 'object') ? tel.claude : {};
      const orch = (tel.orchestrator && typeof tel.orchestrator === 'object') ? tel.orchestrator : {};
      const roll = (tel.rolling && typeof tel.rolling === 'object') ? tel.rolling : {};
      const cs = (w && w.claudeSettings && typeof w.claudeSettings === 'object') ? w.claudeSettings : {};

      const rawRecent = Array.isArray(tel.recentMessages)
        ? tel.recentMessages
        : (Array.isArray(w && w.recentMessages) ? w.recentMessages : []);
      const messages = rawRecent.map((m) => ({
        sender: m.sender || 'ag',
        text: String(m.text || ''),
        ts: m.ts || '',
      }));

      // Enrich the latest Claude reply with the full untruncated lastMessage from /api/fleet
      const fullLast = String((w && w.lastMessage) || '').trim();
      if (fullLast) {
        let lastClaudeIdx = -1;
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].sender === 'claude') { lastClaudeIdx = i; break; }
        }
        if (lastClaudeIdx >= 0) {
          if (fullLast.length >= messages[lastClaudeIdx].text.length) {
            messages[lastClaudeIdx] = { ...messages[lastClaudeIdx], text: fullLast };
          }
        } else {
          messages.push({
            sender: 'claude',
            text: fullLast,
            ts: cc.lastReplyAt || (w && w.updatedAt) || '',
          });
        }
      }

      // Merge local optimistic prompt if the worker hook hasn't echoed it yet
      const slug = (w && w.slug) || '';
      const pending = slug ? pendingLocalPrompts.get(slug) : null;
      if (pending) {
        const prefix = pending.text.slice(0, 32).toLowerCase();
        const echoed = messages.some((m) => {
          const tsMs = Date.parse(m.ts || '') || 0;
          return m.sender !== 'claude'
            && tsMs >= (pending.sentAtMs - 10000)
            && String(m.text || '').toLowerCase().includes(prefix);
        });
        if (echoed || (Date.now() - pending.sentAtMs > 45000)) {
          pendingLocalPrompts.delete(slug);
        } else {
          messages.push({
            sender: 'human',
            text: pending.text,
            ts: pending.ts,
            optimistic: true,
          });
        }
      }

      const model = cc.model || cs.model || (w && w.billing && w.billing.defaultModel) || '';
      const effort = (cc.effort && cc.effort !== 'default')
        ? cc.effort
        : ((cs.effort && cs.effort !== 'default') ? cs.effort : '');
      const ctxPct = Number.isFinite(cc.contextPct) && (cc.contextUsed > 0 || cc.contextPct > 0)
        ? Math.round(cc.contextPct)
        : null;
      const turns24h = Number(roll.turns24h || orch.turnsThisSession || 0);
      const tokens24h = Number(roll.tokens24h || (cc.lastTurnTokens && cc.lastTurnTokens.total) || 0);
      const currentTool = cc.currentTool || '';
      const currentToolTarget = cc.currentToolTarget || '';
      const sinceRaw = cc.currentToolAt || cc.lastTurnStartedAt || (w && w.updatedAt) || '';
      const sinceMs = Date.parse(sinceRaw) || Date.now();

      return {
        messages,
        model,
        effort,
        ctxPct,
        turns24h,
        tokens24h,
        currentTool,
        currentToolTarget,
        sinceMs,
      };
    }

    function computeChatFeedSignature(w, isUnassignedChat) {
      const info = extractWorkerTelemetry(w);
      const isWorking = Boolean(w && w.online && w.claudeActivity === 'working');
      const hasPending = Boolean(w && pendingLocalPrompts.get(w.slug));
      return JSON.stringify({
        u: Boolean(isUnassignedChat),
        on: Boolean(w && w.online),
        wk: isWorking,
        pd: hasPending,
        tl: isWorking ? info.currentTool : '',
        td: isWorking ? info.currentToolTarget : '',
        ms: info.messages.map((m) => [m.sender, m.text, m.ts, Boolean(m.optimistic)]),
      });
    }

    function renderChatBubblesHtml(w, isUnassignedChat) {
      const info = extractWorkerTelemetry(w);
      const messages = info.messages;
      const isWorking = w.online && w.claudeActivity === 'working';
      const hasPending = Boolean(pendingLocalPrompts.get(w.slug));

      let html = '';
      if (messages.length === 0) {
        const emptyHint = !w.online
          ? 'This crew is currently offline.'
          : (isUnassignedChat
              ? 'No messages yet. Type a message below to talk directly with Claude Code.'
              : 'No chat turns recorded yet. Turns between Super and Claude Code will appear here live.');
        html += '<div class="chat-empty">' + esc(emptyHint) + '</div>';
      } else {
        for (const m of messages) {
          const r = roleInfo(m.sender, isUnassignedChat);
          const ts = fmtRelTime(m.ts);
          html +=
            '<div class="msg-row ' + r.align + '">' +
              '<div class="msg-sender ' + r.cls + '">' +
                '<span>' + esc(r.label) + '</span>' +
                (m.optimistic ? '<span style="font-weight:400;opacity:0.75">sending…</span>' : (ts ? '<span class="msg-ts" data-msg-ts="' + esc(m.ts) + '" style="font-weight:400;opacity:0.75">' + esc(ts) + '</span>' : '')) +
              '</div>' +
              '<div class="msg-bubble ' + r.cls + (m.optimistic ? ' optimistic' : '') + '">' + esc(m.text || '') + '</div>' +
            '</div>';
        }
      }

      if (w.online && (isWorking || hasPending)) {
        const toolLabel = isWorking
          ? (info.currentTool ? (info.currentTool + (info.currentToolTarget ? ': ' + info.currentToolTarget : '')) : 'Thinking / working…')
          : 'Waiting for Claude Code…';
        const sinceMs = isWorking ? info.sinceMs : (pendingLocalPrompts.get(w.slug)?.sentAtMs || Date.now());
        html +=
          '<div class="live-thinking" data-live-since="' + esc(sinceMs) + '">' +
            '<span class="pulse-dot"></span>' +
            '<span><strong>⚡ Claude Code:</strong> ' + esc(toolLabel) + ' <span class="live-elapsed">(' + esc(fmtDur((Date.now() - sinceMs) / 1000)) + ')</span></span>' +
          '</div>';
      }
      return html;
    }

    function captureDrafts(container) {
      const draftState = new Map();
      let focusedKey = null;
      let selStart = null;
      const activeEl = document.activeElement;

      if (activeEl && activeEl.dataset && activeEl.dataset.draftKey && container.contains(activeEl)) {
        focusedKey = activeEl.dataset.draftKey;
        try { selStart = activeEl.selectionStart; } catch {}
      }
      container.querySelectorAll('[data-draft-key]').forEach((inp) => {
        draftState.set(inp.dataset.draftKey, inp.value);
      });
      return { draftState, focusedKey, selStart };
    }

    function restoreDrafts(container, snap) {
      container.querySelectorAll('[data-draft-key]').forEach((inp) => {
        const key = inp.dataset.draftKey;
        if (snap.draftState.has(key)) inp.value = snap.draftState.get(key);
        if (snap.focusedKey && key === snap.focusedKey) {
          inp.focus();
          if (snap.selStart != null) {
            try { inp.setSelectionRange(snap.selStart, snap.selStart); } catch {}
          }
        }
      });
    }

    function patchFeedIfChanged(feedEl, newHtml, prevSig, nextSig) {
      if (!feedEl || prevSig === nextSig) return false;
      const wasAtBottom = (feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight) <= 44;
      const prevScrollTop = feedEl.scrollTop;
      feedEl.innerHTML = newHtml;
      if (wasAtBottom || prevSig == null) {
        feedEl.scrollTop = feedEl.scrollHeight;
      } else {
        feedEl.scrollTop = prevScrollTop;
      }
      return true;
    }

    function computeAdvisorSignature(w, { mode = 'advised', isOpen = false, index = 0, busy = false, isWorking = false } = {}) {
      const items = Array.isArray(w && w.superAdvice) ? w.superAdvice : [];
      return JSON.stringify({
        m: mode,
        o: Boolean(isOpen),
        i: index,
        b: Boolean(busy),
        wk: Boolean(isWorking),
        on: Boolean(w && w.online),
        items: items.map((a) => [a.id, a.judgement, a.suggestedPrompt, a.author, a.createdAt]),
      });
    }

    function renderAdviceOverlayHtml(w, { mode = 'advised', isOpen = false, index = 0, busy = false, isWorking = false } = {}) {
      if (mode !== 'advised') return '';
      const items = Array.isArray(w && w.superAdvice) ? w.superAdvice : [];
      if (items.length === 0) return '';

      if (!isOpen) {
        return (
          '<button type="button" class="advice-reopen-pill" data-reopen-advice="' + esc(w.slug) + '">' +
            '🧭 Super Advice (' + items.length + ')' +
          '</button>'
        );
      }

      const safeIdx = Math.min(Math.max(0, Number(index) || 0), items.length - 1);
      const a = items[safeIdx];
      const ts = fmtRelTime(a.createdAt);
      const stepperHtml = items.length > 1
        ? '<span class="advice-stepper">' +
            '<button type="button" data-advice-step="-1" data-slug="' + esc(w.slug) + '" title="Newer advice">‹</button>' +
            '<span>' + (safeIdx + 1) + ' / ' + items.length + '</span>' +
            '<button type="button" data-advice-step="1" data-slug="' + esc(w.slug) + '" title="Older advice">›</button>' +
          '</span>'
        : '';

      const sendDisabled = busy || !w.online || isWorking;
      const sendTitle = !w.online
        ? 'Crew is offline'
        : (isWorking ? 'Wait for Claude Code to finish the current turn' : 'Send suggested prompt to ' + w.slug + ' and dismiss advice');

      return (
        '<div class="advice-float-card" data-advice-id="' + esc(a.id) + '">' +
          '<div class="advice-float-head">' +
            '<div class="advice-float-title">' +
              '<span>🧭 Super Advice</span>' +
              '<span style="font-weight:400;color:#8b949e">· 👷 ' + esc(a.author || 'Super') + (ts ? ' · <span class="msg-ts" data-msg-ts="' + esc(a.createdAt) + '">' + esc(ts) + '</span>' : '') + '</span>' +
            '</div>' +
            '<div class="advice-float-head-right">' +
              stepperHtml +
              '<button type="button" class="advice-close-btn" data-close-advice="' + esc(w.slug) + '" title="Close advice card (reopen anytime via 🧭 Super Advice)">✕</button>' +
            '</div>' +
          '</div>' +
          '<div>' +
            '<div class="advice-label">Advice</div>' +
            '<div class="advice-judgement">' + esc(a.judgement || '') + '</div>' +
          '</div>' +
          '<div>' +
            '<div class="advice-label">Suggested Prompt</div>' +
            '<div class="advice-prompt-box">' + esc(a.suggestedPrompt || '') + '</div>' +
          '</div>' +
          '<div class="advice-actions">' +
            '<button type="button" class="copy-advice-btn" data-copy-advice="' + esc(a.id) + '" data-slug="' + esc(w.slug) + '" title="Copy suggested prompt to clipboard and close">📋 Copy</button>' +
            '<button type="button" class="send-advice-btn" data-send-advice="' + esc(a.id) + '" data-slug="' + esc(w.slug) + '" title="' + esc(sendTitle) + '"' + (sendDisabled ? ' disabled' : '') + '>📨 Send</button>' +
          '</div>' +
        '</div>'
      );
    }

    let autoExpiryFired = false;
    function tickLiveTimers() {
      document.querySelectorAll('.live-thinking[data-live-since]').forEach((el) => {
        const since = Number(el.dataset.liveSince || 0);
        if (!since) return;
        const span = el.querySelector('.live-elapsed');
        const next = '(' + fmtDur((Date.now() - since) / 1000) + ')';
        if (span && span.textContent !== next) span.textContent = next;
      });
      document.querySelectorAll('.msg-ts[data-msg-ts]').forEach((el) => {
        const next = fmtRelTime(el.dataset.msgTs);
        if (next && el.textContent !== next) el.textContent = next;
      });
      let anyExpiredNow = false;
      document.querySelectorAll('[data-auto-expires]').forEach((el) => {
        const expMs = Date.parse(el.dataset.autoExpires || '');
        if (!Number.isFinite(expMs)) return;
        const remSec = Math.max(0, Math.floor((expMs - Date.now()) / 1000));
        const prefix = el.dataset.autoPrefix || '';
        const suffix = el.dataset.autoSuffix || '';
        const next = prefix + (remSec > 0 ? fmtDur(remSec) : '0s') + suffix;
        if (el.textContent !== next) el.textContent = next;
        if (remSec <= 0) anyExpiredNow = true;
      });
      if (anyExpiredNow && !autoExpiryFired) {
        autoExpiryFired = true;
        if (typeof window.__onAutoChatExpired === 'function') {
          window.__onAutoChatExpired();
        }
        setTimeout(() => { autoExpiryFired = false; }, 5000);
      }
    }
`;

/**
 * GET /monitor — Road Project Monitor Picker (NO cross-project crew grid).
 */
export function renderMonitorPickerHtml(env = {}) {
  const org = env.ROSTER_NAME || env.ORG_NAME || '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Road Project Monitors — CC Dispatch Works</title>
  <style>${SHARED_BASE_CSS}</style>
</head>
<body>
  <div class="container-fluid">
    <div class="topbar">
      <div class="topbar-left">
        <a href="/" class="btn hide-in-embed">← Dashboard</a>
        <h1>🛣️ Road Project Monitors</h1>
        ${org ? `<span class="pill">🏢 ${escapeHtml(org)}</span>` : ''}
      </div>
      <div class="topbar-right">
        <span class="pill" id="poll-status">⏳ Loading…</span>
        <button type="button" id="refresh-btn">🔄 Refresh</button>
      </div>
    </div>

    <p class="project-brief-line">
      Select a Road Project below to open its scoped Crew Monitor (adaptive up to 2 columns with per-crew Chat / Advised Chat / Auto Chat modes). Unassigned crews have no Super and use an exclusive direct chat interface instead.
    </p>

    <div id="picker-root">
      <div class="empty-state">
        <h2>Loading Road Projects…</h2>
        <p>Fetching Road Projects and Crew status from CC Dispatch Works.</p>
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    ${SHARED_CLIENT_HELPERS}
    notifyParentNav('🛣️ Road Project Monitors', '/monitor');

    let refreshTimer = null;

    function colClassFor(count) {
      if (count <= 1) return 'col-12';
      return 'col-12 col-md-6';
    }

    function renderPicker(data) {
      const root = document.getElementById('picker-root');
      const roadProjects = Array.isArray(data.roadProjects) ? data.roadProjects : [];
      const workers = Array.isArray(data.workers) ? data.workers : [];
      const byProject = new Map();
      const unassigned = [];

      for (const w of workers) {
        if (w.projectSlug) {
          if (!byProject.has(w.projectSlug)) byProject.set(w.projectSlug, []);
          byProject.get(w.projectSlug).push(w);
        } else {
          unassigned.push(w);
        }
      }

      let html = '';
      if (roadProjects.length === 0) {
        html +=
          '<div class="empty-state">' +
            '<h2>No Road Projects yet</h2>' +
            '<p>Create a Road Project on the Dashboard to launch a supervised Road Project Monitor.</p>' +
            '<a href="/" class="btn primary hide-in-embed">← Back to Dashboard</a>' +
          '</div>';
      } else {
        const colCls = colClassFor(roadProjects.length);
        html += '<div class="picker-section-title">🛣️ Road Projects (' + roadProjects.length + ')</div>';
        html += '<div class="row">';
        for (const rp of roadProjects) {
          const rpWorkers = byProject.get(rp.slug) || [];
          const onlineCount = rpWorkers.filter((w) => w.online).length;
          const workingCount = rpWorkers.filter((w) => w.online && w.claudeActivity === 'working').length;
          const bargedCount = rpWorkers.filter((w) => w.online && w.orchestrationPaused).length;
          const attnCount = rpWorkers.filter((w) => w.online && w.operatorFeedback && w.operatorFeedback.waiting).length;
          const title = rp.name && rp.name !== rp.slug ? (rp.name + ' (' + rp.slug + ')') : rp.slug;
          const statusBadge = rp.super_docs_ready
            ? '<span class="badge ok">Docs Ready</span>'
            : (rp.status === 'active'
                ? '<span class="badge blue">Active</span>'
                : '<span class="badge warn">Briefing</span>');

          html +=
            '<div class="' + colCls + '">' +
              '<div class="picker-card">' +
                '<div style="display:flex;flex-direction:column;gap:8px">' +
                  '<h2>🛣️ ' + esc(title) + ' ' + statusBadge + '</h2>' +
                  (rp.brief ? '<p class="picker-brief">' + esc(rp.brief) + '</p>' : '') +
                  '<div class="picker-pills">' +
                    '<span class="pill">🛠️ ' + rpWorkers.length + ' Crew' + (rpWorkers.length === 1 ? '' : 's') + '</span>' +
                    '<span class="pill"><span class="dot ' + (onlineCount > 0 ? 'green' : 'gray') + '"></span>' + onlineCount + ' Online</span>' +
                    (workingCount > 0 ? '<span class="badge ok">⚡ ' + workingCount + ' Working</span>' : '') +
                    (bargedCount > 0 ? '<span class="badge purple">✋ ' + bargedCount + ' Barged</span>' : '') +
                    (attnCount > 0 ? '<span class="badge warn">🔔 ' + attnCount + ' Attention</span>' : '') +
                  '</div>' +
                '</div>' +
                '<div class="picker-footer">' +
                  '<span style="font-size:11.5px;color:#8b949e">' + esc('/monitor/' + rp.slug) + '</span>' +
                  '<a class="btn primary" href="' + esc(embedHref('/monitor/' + encodeURIComponent(rp.slug))) + '">💬 Open Monitor</a>' +
                '</div>' +
              '</div>' +
            '</div>';
        }
        html += '</div>';
      }

      if (unassigned.length > 0) {
        const uCol = colClassFor(unassigned.length);
        html += '<div class="picker-section-title">📦 Unassigned Crews — Exclusive Direct Chat (No Super)</div>';
        html += '<div class="row">';
        for (const w of unassigned) {
          const isWorking = w.online && w.claudeActivity === 'working';
          html +=
            '<div class="' + uCol + '">' +
              '<div class="picker-card">' +
                '<div style="display:flex;flex-direction:column;gap:8px">' +
                  '<h2><span class="dot ' + (w.online ? (isWorking ? 'green' : 'blue') : 'red') + '"></span>' + esc(w.slug) + ' <span class="badge muted">Unassigned · No Super</span></h2>' +
                  '<div class="picker-pills">' +
                    '<span class="badge ' + (w.online ? (isWorking ? 'ok' : 'blue') : 'err') + '">' + esc(w.online ? (isWorking ? 'Working' : 'Idle') : 'Offline') + '</span>' +
                  '</div>' +
                '</div>' +
                '<div class="picker-footer">' +
                  '<span style="font-size:11.5px;color:#8b949e">' + esc('/chat/' + w.slug) + '</span>' +
                  '<a class="btn" href="' + esc(embedHref('/chat/' + encodeURIComponent(w.slug))) + '">💬 Open Direct Chat</a>' +
                '</div>' +
              '</div>' +
            '</div>';
        }
        html += '</div>';
      }

      root.innerHTML = html;
    }

    async function loadPicker() {
      const pollEl = document.getElementById('poll-status');
      try {
        const res = await fetch('/api/fleet', { headers: { 'X-Requested-With': 'fetch' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        renderPicker(data);
        if (pollEl) pollEl.textContent = '🟢 Live · ' + new Date().toLocaleTimeString();
      } catch (err) {
        if (pollEl) pollEl.textContent = '🔴 Error: ' + (err.message || err);
      } finally {
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(loadPicker, 10000);
      }
    }

    document.getElementById('refresh-btn').addEventListener('click', () => loadPicker());
    loadPicker();
  </script>
</body>
</html>`;
}

/**
 * GET /monitor/:projectSlug — Strictly scoped Road Project Monitor.
 */
export function renderProjectMonitorHtml(env = {}, { projectSlug = '' } = {}) {
  const org = env.ROSTER_NAME || env.ORG_NAME || '';
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  const pageTitle = `Monitor · ${cleanProject} — CC Dispatch Works`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(pageTitle)}</title>
  <style>${SHARED_BASE_CSS}</style>
</head>
<body>
  <div class="container-fluid">
    <div class="topbar">
      <div class="topbar-left">
        <a href="/" class="btn hide-in-embed">← Dashboard</a>
        <a href="/monitor" id="all-projects-link" class="btn">🛣️ Projects</a>
        <h1 id="project-heading">🛣️ ${escapeHtml(cleanProject)} Monitor</h1>
        <span id="project-status-slot"></span>
        ${org ? `<span class="pill">🏢 ${escapeHtml(org)}</span>` : ''}
      </div>
      <div class="topbar-right">
        <select id="project-switcher" class="ctrl-select" title="Switch to another Road Project monitor">
          <option value="${escapeHtml(cleanProject)}">🛣️ ${escapeHtml(cleanProject)}</option>
        </select>
        <span id="project-barge-all-slot" style="display:inline-flex;gap:6px;align-items:center"></span>
        <span class="pill" id="poll-status">⏳ Loading…</span>
        <button type="button" id="refresh-btn">🔄 Refresh</button>
      </div>
    </div>

    <div id="project-brief-slot"></div>

    <div class="selector-bar" id="selector-bar" style="display:none">
      <span class="selector-label">Crews</span>
      <div class="crew-chips" id="crew-chips"></div>
      <button type="button" id="select-all-btn" style="padding:4px 9px;font-size:11.5px">All</button>
      <button type="button" id="select-online-btn" style="padding:4px 9px;font-size:11.5px">Online</button>
      <span class="grid-layout-pill" id="grid-layout-pill">1 col</span>
    </div>

    <div id="monitor-root">
      <div class="empty-state">
        <h2>Loading ${escapeHtml(cleanProject)} Crews…</h2>
        <p>Fetching live chat transcripts and Super status for Road Project <strong>${escapeHtml(cleanProject)}</strong>.</p>
      </div>
    </div>
  </div>

  <!-- Auto Chat (1-Hour) Acknowledgment Warning Modal -->
  <div id="auto-chat-modal" class="warn-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="auto-modal-title">
    <div class="warn-modal">
      <h2 id="auto-modal-title">⚠️ Enable Auto Chat (1 Hour)</h2>
      <p>You are about to enable <strong>Auto Chat</strong> (full unattended Superintendent orchestration) for <strong id="auto-modal-slug"></strong>.</p>
      <div class="warn-callout">
        • <strong>Time-boxed to 1 hour:</strong> Auto Chat automatically expires after 60 minutes, reverting to <strong>Advised Chat</strong> and re-engaging the Super tmux write lock.<br />
        • <strong>Interrupt anytime:</strong> Click <strong>✋ Barge</strong> (or switch back to Chat / Advised) to pause Super immediately.<br />
        • <strong>Terms &amp; Usage:</strong> Confirm that unattended orchestration aligns with your Claude Terms of Service and account billing configuration before proceeding.
      </div>
      <label class="warn-check-label">
        <input type="checkbox" id="auto-modal-ack" />
        <span>I acknowledge this warning and want to enable Auto Chat for <strong id="auto-modal-slug-ack"></strong> for 1 hour.</span>
      </label>
      <div class="warn-actions">
        <button type="button" id="auto-modal-cancel">Cancel</button>
        <button type="button" id="auto-modal-confirm" class="barge-btn" disabled>⚡ Enable Auto Chat (1 hr)</button>
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    ${SHARED_CLIENT_HELPERS}

    const PROJECT_SLUG = ${JSON.stringify(cleanProject)};
    const allProjectsLink = document.getElementById('all-projects-link');
    if (allProjectsLink) allProjectsLink.href = embedHref('/monitor');
    notifyParentNav('🛣️ ' + PROJECT_SLUG + ' Monitor', '/monitor/' + encodeURIComponent(PROJECT_SLUG));

    let fleetData = { workers: [], roadProjects: [] };
    let hiddenSlugs = new Set();
    let refreshTimer = null;
    let pendingActions = new Set();
    let projectActionBusy = false;
    let lastGridLayoutKey = '';
    let pendingAutoSlug = '';
    const lastChromeSigs = new Map();
    const lastFeedSigs = new Map();
    const lastAdvisorSigs = new Map();
    const closedAdviceLatestId = new Map();
    const adviceCursor = new Map();

    function getAdviceUiState(w) {
      const cm = getWorkerChatMode(w);
      const items = Array.isArray(w && w.superAdvice) ? w.superAdvice : [];
      const latestId = items.length > 0 ? items[0].id : '';
      const isOpen = cm.mode === 'advised' && items.length > 0 && closedAdviceLatestId.get(w.slug) !== latestId;
      const rawIdx = adviceCursor.get(w.slug) || 0;
      const index = items.length > 0 ? Math.min(Math.max(0, rawIdx), items.length - 1) : 0;
      return { mode: cm.mode, isOpen, index, latestId };
    }

    function getWorkerChatMode(w) {
      const cm = (w && w.chatMode && typeof w.chatMode === 'object') ? w.chatMode : {};
      const m = cm.mode === 'chat' || cm.mode === 'auto' || cm.mode === 'advised' ? cm.mode : 'advised';
      return {
        mode: m,
        autoExpiresAt: m === 'auto' ? (cm.autoExpiresAt || '') : '',
        autoRemainingSec: m === 'auto' ? Number(cm.autoRemainingSec || 0) : 0,
      };
    }

    function getProjectMeta() {
      const list = Array.isArray(fleetData.roadProjects) ? fleetData.roadProjects : [];
      return list.find((rp) => rp.slug === PROJECT_SLUG) || null;
    }

    function getProjectWorkers() {
      const workers = Array.isArray(fleetData.workers) ? fleetData.workers : [];
      return workers.filter((w) => w.projectSlug === PROJECT_SLUG);
    }

    function getVisibleProjectWorkers() {
      const pw = getProjectWorkers();
      return pw.filter((w) => !hiddenSlugs.has(w.slug));
    }

    function colClassForCount(n) {
      if (n <= 1) return 'col-12';
      return 'col-12 col-md-6';
    }

    function statusMeta(w) {
      const cm = getWorkerChatMode(w);
      if (!w.online) {
        return { paneCls: 'state-offline', dotCls: 'red', badgeCls: 'err', label: 'Offline' };
      }
      if (w.operatorFeedback && w.operatorFeedback.waiting) {
        return { paneCls: 'state-attention', dotCls: 'amber', badgeCls: 'warn', label: 'Feedback Needed' };
      }
      if (cm.mode === 'auto') {
        return {
          paneCls: w.claudeActivity === 'working' ? 'state-working' : 'state-attention',
          dotCls: w.claudeActivity === 'working' ? 'green' : 'amber',
          badgeCls: 'warn',
          label: w.claudeActivity === 'working' ? 'Auto Chat · Working' : 'Auto Chat Active',
        };
      }
      if (w.claudeActivity === 'working') {
        return { paneCls: 'state-working', dotCls: 'green', badgeCls: 'ok', label: 'Claude Working' };
      }
      if (cm.mode === 'chat') {
        return { paneCls: '', dotCls: 'blue', badgeCls: 'muted', label: 'Chat · Ready' };
      }
      return { paneCls: '', dotCls: 'blue', badgeCls: 'blue', label: 'Advised Chat · Ready' };
    }

    function renderProjectHeader() {
      const rp = getProjectMeta();
      const pw = getProjectWorkers();
      const headingEl = document.getElementById('project-heading');
      const statusSlot = document.getElementById('project-status-slot');
      const briefSlot = document.getElementById('project-brief-slot');
      const switcher = document.getElementById('project-switcher');
      const bargeAllSlot = document.getElementById('project-barge-all-slot');

      if (rp) {
        const displayTitle = rp.name && rp.name !== rp.slug ? (rp.name + ' (' + rp.slug + ')') : rp.slug;
        headingEl.textContent = '🛣️ ' + displayTitle;
        notifyParentNav('🛣️ ' + displayTitle + ' Monitor', '/monitor/' + encodeURIComponent(rp.slug));
        const badge = rp.super_docs_ready
          ? '<span class="badge ok">Docs Ready</span>'
          : (rp.status === 'active'
              ? '<span class="badge blue">Active</span>'
              : '<span class="badge warn">Briefing</span>');
        statusSlot.innerHTML = badge + ' <span class="pill">🛠️ ' + pw.length + ' Crew' + (pw.length === 1 ? '' : 's') + '</span>';
        briefSlot.innerHTML = rp.brief ? '<p class="project-brief-line">' + esc(rp.brief) + '</p>' : '';
      } else {
        headingEl.textContent = '🛣️ ' + PROJECT_SLUG;
        statusSlot.innerHTML = '<span class="badge err">Unknown Road Project</span>';
        briefSlot.innerHTML = '';
      }

      const roadProjects = Array.isArray(fleetData.roadProjects) ? fleetData.roadProjects : [];
      if (switcher) {
        if (roadProjects.length <= 1) {
          switcher.style.display = 'none';
        } else {
          switcher.style.display = 'inline-flex';
          switcher.innerHTML = roadProjects.map((p) => {
            const label = p.name && p.name !== p.slug ? (p.name + ' (' + p.slug + ')') : p.slug;
            return '<option value="' + esc(p.slug) + '"' + (p.slug === PROJECT_SLUG ? ' selected' : '') + '>🛣️ ' + esc(label) + '</option>';
          }).join('');
        }
      }

      if (bargeAllSlot) {
        const onlineWorkers = pw.filter((w) => w.online);
        const autoOrUnpaused = onlineWorkers.filter((w) => getWorkerChatMode(w).mode === 'auto' || !w.orchestrationPaused);
        if (autoOrUnpaused.length === 0) {
          bargeAllSlot.innerHTML = '';
        } else {
          bargeAllSlot.innerHTML = '<button type="button" class="barge-btn" data-project-barge="pause"' + (projectActionBusy ? ' disabled' : '') + '>✋ Barge All (' + autoOrUnpaused.length + ')</button>';
        }
      }
    }

    function renderSelectorBar() {
      const bar = document.getElementById('selector-bar');
      const chipsEl = document.getElementById('crew-chips');
      const layoutPill = document.getElementById('grid-layout-pill');
      const pw = getProjectWorkers();

      if (pw.length <= 1) {
        bar.style.display = 'none';
        return;
      }

      bar.style.display = 'flex';
      const visible = getVisibleProjectWorkers();
      chipsEl.innerHTML = pw.map((w) => {
        const isActive = !hiddenSlugs.has(w.slug);
        const st = statusMeta(w);
        const extra = (w.orchestrationPaused ? ' barged' : '') + (w.operatorFeedback && w.operatorFeedback.waiting ? ' attention' : '');
        return (
          '<button type="button" class="crew-chip' + (isActive ? ' active' : '') + extra + '" data-toggle-crew="' + esc(w.slug) + '">' +
            '<span class="dot ' + st.dotCls + '"></span>' +
            '<span>' + esc(w.slug) + '</span>' +
          '</button>'
        );
      }).join('');

      if (layoutPill) {
        const cols = visible.length <= 1 ? 1 : 2;
        layoutPill.textContent = visible.length + ' of ' + pw.length + ' shown · ' + cols + ' col' + (cols === 1 ? '' : 's') + ' max';
      }
    }

    function buildCrewPaneParts(w) {
      const st = statusMeta(w);
      const cm = getWorkerChatMode(w);
      const info = extractWorkerTelemetry(w);
      const fb = w.operatorFeedback || { waiting: false, question: '' };
      const busy = pendingActions.has(w.slug) || projectActionBusy;
      const isWorking = w.online && w.claudeActivity === 'working';
      const termUrl = (w.urls && w.urls.terminal) ? w.urls.terminal : '#';
      const showAdvisor = cm.mode === 'advised';

      const modelParts = [];
      if (info.model) modelParts.push(info.model);
      if (info.effort) modelParts.push(info.effort);
      if (info.ctxPct != null) modelParts.push('ctx ' + info.ctxPct + '%');
      if (info.turns24h > 0) modelParts.push(info.turns24h + ' turns (24h)');
      if (info.tokens24h > 0) modelParts.push(fmtTokens(info.tokens24h) + ' tok');

      const autoRemText = cm.autoExpiresAt
        ? fmtDur(Math.max(0, Math.floor((Date.parse(cm.autoExpiresAt) - Date.now()) / 1000)))
        : '';
      const modeSwitchHtml =
        '<div class="mode-switch" role="group" aria-label="Chat mode for ' + esc(w.slug) + '">' +
          '<button type="button" class="mode-opt' + (cm.mode === 'chat' ? ' active-chat' : '') + '" data-set-mode="chat" data-slug="' + esc(w.slug) + '"' + (busy ? ' disabled' : '') + ' title="Operator-to-Crew direct chat only (Super paused)">💬 Chat</button>' +
          '<button type="button" class="mode-opt' + (cm.mode === 'advised' ? ' active-advised' : '') + '" data-set-mode="advised" data-slug="' + esc(w.slug) + '"' + (busy ? ' disabled' : '') + ' title="Super floats advice + suggested prompt over chat (Copy or Send)">🧭 Advised</button>' +
          '<button type="button" class="mode-opt' + (cm.mode === 'auto' ? ' active-auto' : '') + '" data-set-mode="auto" data-slug="' + esc(w.slug) + '"' + (busy ? ' disabled' : '') + ' title="Full Super orchestration for 1 hour (requires acknowledgment)">' +
            (cm.mode === 'auto' && cm.autoExpiresAt
              ? ('⚡ <span data-auto-expires="' + esc(cm.autoExpiresAt) + '" data-auto-prefix="Auto · ">Auto · ' + esc(autoRemText) + '</span>')
              : '⚡ Auto') +
          '</button>' +
        '</div>';

      const autoBanner = cm.mode === 'auto'
        ? '<div class="auto-banner">' +
            '<span>⚡ <strong>Auto Chat Active</strong> — Super has orchestration control (<strong data-auto-expires="' + esc(cm.autoExpiresAt) + '" data-auto-suffix=" remaining">' + esc(autoRemText || '60m') + ' remaining</strong>). Reverts to Advised Chat on expiry.</span>' +
            '<button type="button" class="barge-btn" style="padding:3px 9px;font-size:11.5px" data-barge-action="pause" data-slug="' + esc(w.slug) + '"' + (busy ? ' disabled' : '') + '>✋ Barge</button>' +
          '</div>'
        : '';

      const fbBanner = fb.waiting
        ? '<div class="feedback-banner">🔔 <strong>Operator Feedback Requested:</strong> ' + esc(fb.question || 'Waiting for your input below.') + '</div>'
        : '';

      const bargeBtnHtml = !w.online
        ? '<button type="button" disabled>Offline</button>'
        : (cm.mode === 'auto' || !w.orchestrationPaused
            ? '<button type="button" class="barge-btn" data-barge-action="pause" data-slug="' + esc(w.slug) + '"' + (busy ? ' disabled' : '') + '>✋ Barge</button>'
            : '<span class="pill" style="font-size:11.5px">' + (cm.mode === 'advised' ? '🧭 Super Advised Only (tmux locked)' : '💬 Operator Chat Only (tmux locked)') + '</span>');

      const replyFormHtml = fb.waiting
        ? '<form class="reply-form" data-reply-form="' + esc(w.slug) + '">' +
            '<input type="text" data-draft-key="reply:' + esc(w.slug) + '" placeholder="Type Operator reply for ' + esc(w.slug) + '…" autocomplete="off" />' +
            '<button type="submit" class="primary"' + (busy ? ' disabled' : '') + '>Send Reply</button>' +
          '</form>'
        : '';

      const canDirectChat = w.online && (cm.mode === 'chat' || cm.mode === 'advised' || w.orchestrationPaused);
      const chatComposerHtml = canDirectChat
        ? '<form class="chat-composer" data-prompt-form="' + esc(w.slug) + '">' +
            '<input type="text" data-draft-key="prompt:' + esc(w.slug) + '" placeholder="' + (isWorking ? 'Claude is working… wait for turn to finish' : (cm.mode === 'advised' ? ('Paste Super suggestion or message ' + esc(w.slug) + '…') : ('Send message to ' + esc(w.slug) + '…'))) + '" autocomplete="off" />' +
            '<button type="submit" class="primary"' + (busy || isWorking ? ' disabled' : '') + '>Send ↵</button>' +
          '</form>'
        : '';

      const topHtml =
        '<div class="pane-header">' +
          '<div class="pane-head-row">' +
            '<div class="pane-title-wrap">' +
              '<span class="dot ' + st.dotCls + '"></span>' +
              '<span class="pane-slug">' + esc(w.slug) + '</span>' +
              '<span class="badge ' + st.badgeCls + '">' + esc(st.label) + '</span>' +
            '</div>' +
            modeSwitchHtml +
          '</div>' +
          '<div class="pane-meta">' +
            (modelParts.length ? modelParts.map((p) => '<code>' + esc(p) + '</code>').join('') : '<span>No session telemetry yet</span>') +
          '</div>' +
        '</div>' +
        autoBanner +
        fbBanner;

      const footerHtml =
        replyFormHtml +
        chatComposerHtml +
        '<div class="pane-actions">' +
          '<div class="pane-actions-left">' +
            bargeBtnHtml +
          '</div>' +
          '<div class="pane-actions-right">' +
            '<a class="btn" href="' + esc(termUrl) + '" target="_blank" rel="noopener noreferrer">💻 Terminal</a>' +
            (w.urls && w.urls.control ? '<a class="btn" href="' + esc(w.urls.control) + '" target="_blank" rel="noopener noreferrer">🎛️ Control</a>' : '') +
          '</div>' +
        '</div>';

      const chromeSig = JSON.stringify({
        cls: st.paneCls,
        mode: cm.mode,
        exp: cm.autoExpiresAt,
        adv: showAdvisor,
        online: Boolean(w.online),
        working: isWorking,
        paused: Boolean(w.orchestrationPaused),
        fbW: Boolean(fb.waiting),
        fbQ: fb.question || '',
        busy,
        meta: modelParts,
      });

      const advState = { ...getAdviceUiState(w), busy, isWorking };

      return {
        paneCls: st.paneCls,
        advState,
        topHtml,
        footerHtml,
        chromeSig,
        feedSig: computeChatFeedSignature(w, false),
        advisorSig: computeAdvisorSignature(w, advState),
      };
    }

    function renderCrewPaneShell(w, parts) {
      return (
        '<section class="chat-pane ' + parts.paneCls + '" data-pane-slug="' + esc(w.slug) + '">' +
          '<div class="pane-chrome-top" data-chrome-top="' + esc(w.slug) + '">' + parts.topHtml + '</div>' +
          '<div class="pane-body" data-pane-body="' + esc(w.slug) + '">' +
            '<div class="advice-overlay" data-advice-overlay="' + esc(w.slug) + '">' +
              renderAdviceOverlayHtml(w, parts.advState) +
            '</div>' +
            '<div class="chat-feed" data-feed-slug="' + esc(w.slug) + '">' +
              renderChatBubblesHtml(w, false) +
            '</div>' +
          '</div>' +
          '<div class="pane-footer" data-chrome-footer="' + esc(w.slug) + '">' + parts.footerHtml + '</div>' +
        '</section>'
      );
    }

    function renderMonitorGrid() {
      const root = document.getElementById('monitor-root');
      const rp = getProjectMeta();
      const allWorkers = Array.isArray(fleetData.workers) ? fleetData.workers : [];
      const pw = getProjectWorkers();

      renderProjectHeader();
      renderSelectorBar();

      if (!rp) {
        const key = 'missing:' + PROJECT_SLUG;
        if (lastGridLayoutKey === key) return;
        lastGridLayoutKey = key;
        lastChromeSigs.clear();
        lastFeedSigs.clear();
        const matchingUnassigned = allWorkers.find((w) => w.slug === PROJECT_SLUG && !w.projectSlug);
        const matchingAssigned = allWorkers.find((w) => w.slug === PROJECT_SLUG && w.projectSlug);
        const projects = Array.isArray(fleetData.roadProjects) ? fleetData.roadProjects : [];
        root.innerHTML =
          '<div class="empty-state">' +
            '<h2>Road Project &ldquo;' + esc(PROJECT_SLUG) + '&rdquo; not found</h2>' +
            '<p>Monitors are strictly scoped per Road Project. Pick a Road Project below or return to the Dashboard.</p>' +
            '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
              (matchingUnassigned
                ? '<a class="btn primary" href="' + esc(embedHref('/chat/' + encodeURIComponent(matchingUnassigned.slug))) + '">💬 Open Unassigned Direct Chat for ' + esc(matchingUnassigned.slug) + '</a>'
                : '') +
              (matchingAssigned
                ? '<a class="btn primary" href="' + esc(embedHref('/monitor/' + encodeURIComponent(matchingAssigned.projectSlug))) + '">🛣️ Open ' + esc(matchingAssigned.projectSlug) + ' Monitor</a>'
                : '') +
              projects.map((p) => '<a class="btn" href="' + esc(embedHref('/monitor/' + encodeURIComponent(p.slug))) + '">🛣️ ' + esc(p.slug) + '</a>').join('') +
              '<a class="btn hide-in-embed" href="/">← Dashboard</a>' +
            '</div>' +
          '</div>';
        return;
      }

      if (pw.length === 0) {
        const key = 'empty:' + rp.slug;
        if (lastGridLayoutKey === key) return;
        lastGridLayoutKey = key;
        lastChromeSigs.clear();
        lastFeedSigs.clear();
        root.innerHTML =
          '<div class="empty-state">' +
            '<h2>No Crews assigned to &ldquo;' + esc(rp.slug) + '&rdquo;</h2>' +
            '<p>Provision or assign a Crew under <strong>' + esc(rp.slug) + '</strong> on the Dashboard to monitor it here.</p>' +
            '<a class="btn primary hide-in-embed" href="/">← Back to Dashboard</a>' +
          '</div>';
        return;
      }

      const visible = getVisibleProjectWorkers();
      if (visible.length === 0) {
        const key = 'hidden:' + rp.slug;
        if (lastGridLayoutKey === key) return;
        lastGridLayoutKey = key;
        lastChromeSigs.clear();
        lastFeedSigs.clear();
        root.innerHTML =
          '<div class="empty-state">' +
            '<h2>All Crews hidden in view</h2>' +
            '<p>Select one or more Crews above, or click <strong>All</strong> to show every Crew in ' + esc(rp.slug) + '.</p>' +
            '<button type="button" class="primary" id="show-all-empty-btn">Show All Crews</button>' +
          '</div>';
        const showBtn = document.getElementById('show-all-empty-btn');
        if (showBtn) showBtn.addEventListener('click', () => { hiddenSlugs.clear(); renderMonitorGrid(); });
        return;
      }

      const colCls = colClassForCount(visible.length);
      const layoutKey = 'grid:' + rp.slug + ':' + colCls + ':' + visible.map((w) => w.slug).join(',');

      if (layoutKey !== lastGridLayoutKey) {
        const drafts = captureDrafts(root);
        lastGridLayoutKey = layoutKey;
        lastChromeSigs.clear();
        lastFeedSigs.clear();
        lastAdvisorSigs.clear();

        const innerHtml = visible.map((w) => {
          const parts = buildCrewPaneParts(w);
          lastChromeSigs.set(w.slug, parts.chromeSig);
          lastFeedSigs.set(w.slug, parts.feedSig);
          lastAdvisorSigs.set(w.slug, parts.advisorSig);
          const pane = renderCrewPaneShell(w, parts);
          return '<div class="' + colCls + '">' + (visible.length === 1 ? '<div class="single-crew-wrap">' + pane + '</div>' : pane) + '</div>';
        }).join('');

        root.innerHTML = '<div class="row">' + innerHtml + '</div>';
        restoreDrafts(root, drafts);
        root.querySelectorAll('.chat-feed[data-feed-slug]').forEach((feed) => {
          feed.scrollTop = feed.scrollHeight;
        });
        return;
      }

      // Same crew layout: patch ONLY panes/feeds/advisor rails whose content actually changed on this poll
      for (const w of visible) {
        const parts = buildCrewPaneParts(w);
        const paneEl = root.querySelector('section.chat-pane[data-pane-slug="' + w.slug + '"]');
        if (!paneEl) continue;

        if (parts.chromeSig !== lastChromeSigs.get(w.slug)) {
          const drafts = captureDrafts(paneEl);
          paneEl.className = 'chat-pane ' + parts.paneCls;
          const topEl = paneEl.querySelector('[data-chrome-top]');
          const footEl = paneEl.querySelector('[data-chrome-footer]');
          if (topEl) topEl.innerHTML = parts.topHtml;
          if (footEl) footEl.innerHTML = parts.footerHtml;
          restoreDrafts(paneEl, drafts);
          lastChromeSigs.set(w.slug, parts.chromeSig);
        }

        const prevFeedSig = lastFeedSigs.get(w.slug);
        if (parts.feedSig !== prevFeedSig) {
          const feedEl = paneEl.querySelector('.chat-feed[data-feed-slug]');
          patchFeedIfChanged(feedEl, renderChatBubblesHtml(w, false), prevFeedSig, parts.feedSig);
          lastFeedSigs.set(w.slug, parts.feedSig);
        }

        const prevAdvSig = lastAdvisorSigs.get(w.slug);
        if (parts.advisorSig !== prevAdvSig) {
          const advEl = paneEl.querySelector('.advice-overlay[data-advice-overlay]');
          if (advEl) advEl.innerHTML = renderAdviceOverlayHtml(w, parts.advState);
          lastAdvisorSigs.set(w.slug, parts.advisorSig);
        }
      }
    }

    const autoModalEl = document.getElementById('auto-chat-modal');
    const autoModalSlugEl = document.getElementById('auto-modal-slug');
    const autoModalSlugAckEl = document.getElementById('auto-modal-slug-ack');
    const autoModalAckEl = document.getElementById('auto-modal-ack');
    const autoModalCancelBtn = document.getElementById('auto-modal-cancel');
    const autoModalConfirmBtn = document.getElementById('auto-modal-confirm');

    function openAutoChatWarning(slug) {
      pendingAutoSlug = slug;
      if (autoModalSlugEl) autoModalSlugEl.textContent = slug;
      if (autoModalSlugAckEl) autoModalSlugAckEl.textContent = slug;
      if (autoModalAckEl) autoModalAckEl.checked = false;
      if (autoModalConfirmBtn) autoModalConfirmBtn.disabled = true;
      if (autoModalEl) autoModalEl.classList.add('open');
    }

    function closeAutoChatWarning() {
      pendingAutoSlug = '';
      if (autoModalEl) autoModalEl.classList.remove('open');
    }

    if (autoModalAckEl && autoModalConfirmBtn) {
      autoModalAckEl.addEventListener('change', () => {
        autoModalConfirmBtn.disabled = !autoModalAckEl.checked;
      });
    }
    if (autoModalCancelBtn) autoModalCancelBtn.addEventListener('click', closeAutoChatWarning);
    if (autoModalEl) {
      autoModalEl.addEventListener('click', (e) => {
        if (e.target === autoModalEl) closeAutoChatWarning();
      });
    }
    if (autoModalConfirmBtn) {
      autoModalConfirmBtn.addEventListener('click', async () => {
        const slug = pendingAutoSlug;
        if (!slug || !autoModalAckEl || !autoModalAckEl.checked) return;
        closeAutoChatWarning();
        await doSetChatMode(slug, 'auto', true);
      });
    }

    async function doSetChatMode(slug, mode, acknowledged) {
      pendingActions.add(slug);
      renderMonitorGrid();
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/chat-mode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ mode, acknowledged: Boolean(acknowledged), durationMinutes: 60 }),
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        const label = mode === 'auto'
          ? ('⚡ Enabled Auto Chat on ' + slug + ' for 1 hour')
          : (mode === 'advised' ? ('🧭 Switched ' + slug + ' to Advised Chat (Super tmux locked)') : ('💬 Switched ' + slug + ' to Chat (Operator only)'));
        showToast(label, 'ok');
        await loadFleet();
      } catch (err) {
        showToast('Failed to switch mode for ' + slug + ': ' + (err.message || err), 'err');
      } finally {
        pendingActions.delete(slug);
        renderMonitorGrid();
      }
    }

    async function doDismissAdvice(slug, adviceId) {
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/advice/' + encodeURIComponent(adviceId) + '/dismiss', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: '{}',
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        await loadFleet();
      } catch (err) {
        showToast('Dismiss failed: ' + (err.message || err), 'err');
      }
    }

    window.__onAutoChatExpired = () => { loadFleet(); };

    async function doWorkerBarge(slug, action) {
      pendingActions.add(slug);
      renderMonitorGrid();
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/' + action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ source: 'project-monitor', project: PROJECT_SLUG }),
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        showToast(action === 'pause' ? ('✋ Barged into ' + slug + ' (Super paused)') : ('▶ Resumed Super on ' + slug), 'ok');
        await loadFleet();
      } catch (err) {
        showToast('Failed to ' + action + ' ' + slug + ': ' + (err.message || err), 'err');
      } finally {
        pendingActions.delete(slug);
        renderMonitorGrid();
      }
    }

    async function doProjectBargeAll(action) {
      const pw = getProjectWorkers().filter((w) => w.online);
      const targets = action === 'pause'
        ? pw.filter((w) => !w.orchestrationPaused)
        : pw.filter((w) => w.orchestrationPaused);
      if (targets.length === 0) return;

      projectActionBusy = true;
      renderMonitorGrid();
      try {
        const results = await Promise.all(targets.map(async (w) => {
          try {
            const res = await fetch('/api/workers/' + encodeURIComponent(w.slug) + '/' + action, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
              body: JSON.stringify({ source: 'project-monitor-all', project: PROJECT_SLUG }),
            });
            const data = await res.json().catch(() => ({ ok: false }));
            return { slug: w.slug, ok: res.ok && data.ok, error: data.error || '' };
          } catch (err) {
            return { slug: w.slug, ok: false, error: err.message || String(err) };
          }
        }));
        const okCount = results.filter((r) => r.ok).length;
        const failCount = results.length - okCount;
        if (failCount === 0) {
          showToast(
            action === 'pause'
              ? ('✋ Barged all ' + okCount + ' Crew' + (okCount === 1 ? '' : 's') + ' in ' + PROJECT_SLUG)
              : ('▶ Resumed Super on all ' + okCount + ' Crew' + (okCount === 1 ? '' : 's') + ' in ' + PROJECT_SLUG),
            'ok'
          );
        } else {
          showToast('Updated ' + okCount + '/' + results.length + ' Crews (' + failCount + ' failed)', 'err');
        }
        await loadFleet();
      } finally {
        projectActionBusy = false;
        renderMonitorGrid();
      }
    }

    async function doFeedbackReply(slug, text) {
      const reply = String(text || '').trim();
      if (!reply) return;
      pendingActions.add(slug);
      renderMonitorGrid();
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/feedback-reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ reply, approve: true }),
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        const inp = document.querySelector('input[data-draft-key="reply:' + slug + '"]');
        if (inp) inp.value = '';
        showToast('💬 Sent reply to ' + slug, 'ok');
        await loadFleet();
      } catch (err) {
        showToast('Reply failed for ' + slug + ': ' + (err.message || err), 'err');
      } finally {
        pendingActions.delete(slug);
        renderMonitorGrid();
      }
    }

    async function doDirectPrompt(slug, text) {
      const prompt = String(text || '').trim();
      if (!prompt) return false;
      pendingActions.add(slug);
      renderMonitorGrid();
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(slug) + '/prompt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ prompt, preserveSuper: false }),
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        const inp = document.querySelector('input[data-draft-key="prompt:' + slug + '"]');
        if (inp) inp.value = '';
        pendingLocalPrompts.set(slug, { text: prompt, ts: new Date().toISOString(), sentAtMs: Date.now() });
        showToast('📨 Sent message to ' + slug, 'ok');
        renderMonitorGrid();
        setTimeout(loadFleet, 1200);
        return true;
      } catch (err) {
        showToast('Send failed for ' + slug + ': ' + (err.message || err), 'err');
        return false;
      } finally {
        pendingActions.delete(slug);
        renderMonitorGrid();
      }
    }

    async function loadFleet() {
      const pollEl = document.getElementById('poll-status');
      try {
        const res = await fetch('/api/fleet', { headers: { 'X-Requested-With': 'fetch' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        fleetData = await res.json();
        renderMonitorGrid();

        const pw = getProjectWorkers();
        const anyPending = pw.some((w) => pendingLocalPrompts.has(w.slug));
        const anyActive = pw.some((w) => w.online && (w.claudeActivity === 'working' || w.orchestrationPaused || (w.operatorFeedback && w.operatorFeedback.waiting)));
        const intervalMs = anyPending ? 2500 : (anyActive ? 4000 : 10000);
        if (pollEl) pollEl.textContent = '🟢 Live · ' + new Date().toLocaleTimeString();
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(loadFleet, intervalMs);
      } catch (err) {
        if (pollEl) pollEl.textContent = '🔴 Error: ' + (err.message || err);
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(loadFleet, 8000);
      }
    }

    document.getElementById('refresh-btn').addEventListener('click', () => loadFleet());
    document.getElementById('project-switcher').addEventListener('change', (e) => {
      const next = e.target.value;
      if (next && next !== PROJECT_SLUG) {
        window.location.href = embedHref('/monitor/' + encodeURIComponent(next));
      }
    });
    document.getElementById('select-all-btn').addEventListener('click', () => {
      hiddenSlugs.clear();
      renderMonitorGrid();
    });
    document.getElementById('select-online-btn').addEventListener('click', () => {
      hiddenSlugs.clear();
      for (const w of getProjectWorkers()) {
        if (!w.online) hiddenSlugs.add(w.slug);
      }
      renderMonitorGrid();
    });

    document.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-toggle-crew]');
      if (chip) {
        const slug = chip.dataset.toggleCrew;
        if (hiddenSlugs.has(slug)) hiddenSlugs.delete(slug);
        else hiddenSlugs.add(slug);
        renderMonitorGrid();
        return;
      }
      const bargeAllBtn = e.target.closest('[data-project-barge]');
      if (bargeAllBtn) {
        doProjectBargeAll(bargeAllBtn.dataset.projectBarge);
        return;
      }
      const bargeBtn = e.target.closest('[data-barge-action]');
      if (bargeBtn) {
        doWorkerBarge(bargeBtn.dataset.slug, bargeBtn.dataset.bargeAction);
        return;
      }
      const modeBtn = e.target.closest('[data-set-mode]');
      if (modeBtn) {
        const slug = modeBtn.dataset.slug;
        const nextMode = modeBtn.dataset.setMode;
        const w = getProjectWorkers().find((x) => x.slug === slug);
        const currentMode = w ? getWorkerChatMode(w).mode : 'advised';
        if (nextMode === currentMode) return;
        if (nextMode === 'auto') {
          openAutoChatWarning(slug);
        } else {
          doSetChatMode(slug, nextMode, false);
        }
        return;
      }
      const closeAdvBtn = e.target.closest('[data-close-advice]');
      if (closeAdvBtn) {
        const slug = closeAdvBtn.dataset.closeAdvice;
        const w = getProjectWorkers().find((x) => x.slug === slug);
        const latestId = (w && Array.isArray(w.superAdvice) && w.superAdvice[0]) ? w.superAdvice[0].id : '';
        if (latestId) closedAdviceLatestId.set(slug, latestId);
        renderMonitorGrid();
        return;
      }
      const reopenAdvBtn = e.target.closest('[data-reopen-advice]');
      if (reopenAdvBtn) {
        const slug = reopenAdvBtn.dataset.reopenAdvice;
        closedAdviceLatestId.delete(slug);
        renderMonitorGrid();
        return;
      }
      const stepBtn = e.target.closest('[data-advice-step]');
      if (stepBtn) {
        const slug = stepBtn.dataset.slug;
        const delta = Number(stepBtn.dataset.adviceStep || 0);
        const w = getProjectWorkers().find((x) => x.slug === slug);
        const total = (w && Array.isArray(w.superAdvice)) ? w.superAdvice.length : 0;
        if (total > 1) {
          const cur = adviceCursor.get(slug) || 0;
          adviceCursor.set(slug, (cur + delta + total) % total);
          renderMonitorGrid();
        }
        return;
      }
      const copyBtn = e.target.closest('[data-copy-advice]');
      if (copyBtn) {
        const slug = copyBtn.dataset.slug;
        const advId = copyBtn.dataset.copyAdvice;
        const w = getProjectWorkers().find((x) => x.slug === slug);
        const item = (w && Array.isArray(w.superAdvice)) ? w.superAdvice.find((a) => a.id === advId) : null;
        const latestId = (w && Array.isArray(w.superAdvice) && w.superAdvice[0]) ? w.superAdvice[0].id : '';
        if (item && item.suggestedPrompt) {
          const finishCopy = () => {
            copyBtn.textContent = '✓ Copied';
            copyBtn.classList.add('copied');
            showToast('✓ Copied suggested prompt', 'ok');
            setTimeout(() => {
              if (latestId) closedAdviceLatestId.set(slug, latestId);
              renderMonitorGrid();
            }, 220);
          };
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(item.suggestedPrompt).then(finishCopy).catch(() => {
              showToast('Clipboard copy blocked — select text manually.', 'err');
            });
          } else {
            showToast('Clipboard unavailable — select text manually.', 'err');
          }
        }
        return;
      }
      const sendAdvBtn = e.target.closest('[data-send-advice]');
      if (sendAdvBtn) {
        const slug = sendAdvBtn.dataset.slug;
        const advId = sendAdvBtn.dataset.sendAdvice;
        const w = getProjectWorkers().find((x) => x.slug === slug);
        const item = (w && Array.isArray(w.superAdvice)) ? w.superAdvice.find((a) => a.id === advId) : null;
        if (item && item.suggestedPrompt) {
          const latestId = (w && Array.isArray(w.superAdvice) && w.superAdvice[0]) ? w.superAdvice[0].id : '';
          if (latestId) closedAdviceLatestId.set(slug, latestId);
          renderMonitorGrid();
          (async () => {
            const sent = await doDirectPrompt(slug, item.suggestedPrompt);
            if (sent) {
              await doDismissAdvice(slug, advId);
            } else {
              closedAdviceLatestId.delete(slug);
              renderMonitorGrid();
            }
          })();
        }
      }
    });

    document.addEventListener('submit', (e) => {
      const replyForm = e.target.closest('form[data-reply-form]');
      if (replyForm) {
        e.preventDefault();
        const slug = replyForm.dataset.replyForm;
        const inp = replyForm.querySelector('input');
        if (inp) doFeedbackReply(slug, inp.value);
        return;
      }
      const promptForm = e.target.closest('form[data-prompt-form]');
      if (promptForm) {
        e.preventDefault();
        const slug = promptForm.dataset.promptForm;
        const inp = promptForm.querySelector('input');
        if (inp) doDirectPrompt(slug, inp.value);
      }
    });

    setInterval(tickLiveTimers, 1000);
    loadFleet();
  </script>
</body>
</html>`;
}

/**
 * GET /chat/:crewSlug — Exclusive Scoped Direct Chat Interface for an Unassigned Crew (no Super / no Barge).
 */
export function renderUnassignedChatHtml(env = {}, { crewSlug = '' } = {}) {
  const org = env.ROSTER_NAME || env.ORG_NAME || '';
  const cleanCrew = String(crewSlug || '').trim().toLowerCase();
  const pageTitle = `Direct Chat · ${cleanCrew} — CC Dispatch Works`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(pageTitle)}</title>
  <style>${SHARED_BASE_CSS}</style>
</head>
<body>
  <div class="container-fluid">
    <div class="topbar">
      <div class="topbar-left">
        <a href="/" class="btn hide-in-embed">← Dashboard</a>
        <h1>💬 ${escapeHtml(cleanCrew)}</h1>
        <span class="badge muted">Unassigned Crew · Direct Chat</span>
        ${org ? `<span class="pill">🏢 ${escapeHtml(org)}</span>` : ''}
      </div>
      <div class="topbar-right">
        <span class="pill" id="poll-status">⏳ Loading…</span>
        <button type="button" id="refresh-btn">🔄 Refresh</button>
      </div>
    </div>

    <div id="chat-root">
      <div class="empty-state">
        <h2>Connecting to ${escapeHtml(cleanCrew)}…</h2>
        <p>Loading direct chat session for unassigned Crew <strong>${escapeHtml(cleanCrew)}</strong>.</p>
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    ${SHARED_CLIENT_HELPERS}

    const CREW_SLUG = ${JSON.stringify(cleanCrew)};
    notifyParentNav('💬 ' + CREW_SLUG + ' — Direct Chat', '/chat/' + encodeURIComponent(CREW_SLUG));

    let fleetData = { workers: [], roadProjects: [] };
    let refreshTimer = null;
    let sending = false;
    let lastStatusMsg = '';
    let lastStatusKind = '';
    let lastChatViewKey = '';
    let lastChatChromeSig = '';
    let lastChatFeedSig = null;

    function renderUnassignedChat() {
      const root = document.getElementById('chat-root');
      const workers = Array.isArray(fleetData.workers) ? fleetData.workers : [];
      const w = workers.find((item) => item.slug === CREW_SLUG) || null;

      if (!w) {
        const key = 'missing:' + CREW_SLUG;
        if (lastChatViewKey === key) return;
        lastChatViewKey = key;
        lastChatChromeSig = '';
        lastChatFeedSig = null;
        root.innerHTML =
          '<div class="empty-state">' +
            '<h2>Crew &ldquo;' + esc(CREW_SLUG) + '&rdquo; not found</h2>' +
            '<p>No active Crew tunnel matched <strong>' + esc(CREW_SLUG) + '</strong>.</p>' +
            '<a class="btn primary hide-in-embed" href="/">← Back to Dashboard</a>' +
          '</div>';
        return;
      }

      // Enforce exclusive unassigned scope: assigned crews belong to their Road Project Monitor.
      if (w.projectSlug) {
        const key = 'assigned:' + w.slug + ':' + w.projectSlug;
        if (lastChatViewKey === key) return;
        lastChatViewKey = key;
        lastChatChromeSig = '';
        lastChatFeedSig = null;
        root.innerHTML =
          '<div class="empty-state">' +
            '<h2>&ldquo;' + esc(w.slug) + '&rdquo; belongs to Road Project &ldquo;' + esc(w.projectSlug) + '&rdquo;</h2>' +
            '<p>Direct Chat is exclusive to unassigned Crews (no Super). Supervised Crews are monitored inside their Road Project Monitor.</p>' +
            '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
              '<a class="btn primary" href="' + esc(embedHref('/monitor/' + encodeURIComponent(w.projectSlug))) + '">🛣️ Open ' + esc(w.projectSlug) + ' Monitor</a>' +
              '<a class="btn hide-in-embed" href="/">← Dashboard</a>' +
            '</div>' +
          '</div>';
        return;
      }

      const info = extractWorkerTelemetry(w);
      const isWorking = w.online && w.claudeActivity === 'working';
      const paneCls = !w.online ? 'state-offline' : (isWorking ? 'state-working' : '');
      const dotCls = !w.online ? 'red' : (isWorking ? 'green' : 'blue');
      const stateBadge = !w.online
        ? '<span class="badge err">Offline</span>'
        : (isWorking ? '<span class="badge ok">Claude Working</span>' : '<span class="badge blue">Ready</span>');

      const termUrl = (w.urls && w.urls.terminal) ? w.urls.terminal : '#';
      const modelParts = [];
      if (info.model) modelParts.push(info.model);
      if (info.effort) modelParts.push(info.effort);
      if (info.ctxPct != null) modelParts.push('ctx ' + info.ctxPct + '%');
      if (info.turns24h > 0) modelParts.push(info.turns24h + ' turns (24h)');
      if (info.tokens24h > 0) modelParts.push(fmtTokens(info.tokens24h) + ' tok');

      const placeholder = !w.online
        ? 'Crew is offline…'
        : (isWorking ? 'Claude Code is currently working… wait for turn to finish' : ('Message ' + w.slug + ' directly…'));

      const statusLine = lastStatusMsg
        ? '<span class="' + (lastStatusKind === 'err' ? 'composer-err' : 'composer-ok') + '">' + esc(lastStatusMsg) + '</span>'
        : '<span>Direct chat with unassigned Crew (no Super oversight)</span>';

      const topHtml =
        '<div class="pane-header">' +
          '<div class="pane-head-row">' +
            '<div class="pane-title-wrap">' +
              '<span class="dot ' + dotCls + '"></span>' +
              '<span class="pane-slug">' + esc(w.slug) + '</span>' +
            '</div>' +
            '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
              stateBadge +
              '<a class="btn" style="padding:4px 9px;font-size:12px" href="' + esc(termUrl) + '" target="_blank" rel="noopener noreferrer">💻 Terminal</a>' +
            '</div>' +
          '</div>' +
          '<div class="pane-meta">' +
            (modelParts.length ? modelParts.map((p) => '<code>' + esc(p) + '</code>').join('') : '<span>No session telemetry yet</span>') +
          '</div>' +
        '</div>';

      const footerHtml =
        '<form class="chat-composer" id="unassigned-chat-form">' +
          '<input type="text" data-draft-key="chat:' + esc(w.slug) + '" placeholder="' + esc(placeholder) + '" autocomplete="off"' + (!w.online ? ' disabled' : '') + ' />' +
          '<button type="submit" class="primary"' + (sending || !w.online || isWorking ? ' disabled' : '') + '>' + (sending ? 'Sending…' : 'Send ↵') + '</button>' +
        '</form>' +
        '<div class="composer-hint">' +
          statusLine +
          '<span>Need to launch Claude Code or run shell commands? <a href="' + esc(termUrl) + '" target="_blank" rel="noopener noreferrer" style="color:#79c0ff">Open Terminal</a></span>' +
        '</div>';

      const chromeSig = JSON.stringify({ cls: paneCls, top: topHtml, foot: footerHtml });
      const feedSig = computeChatFeedSignature(w, true);
      const viewKey = 'chat:' + w.slug;

      if (lastChatViewKey !== viewKey) {
        const drafts = captureDrafts(root);
        lastChatViewKey = viewKey;
        lastChatChromeSig = chromeSig;
        lastChatFeedSig = feedSig;

        root.innerHTML =
          '<div class="single-crew-wrap">' +
            '<section class="chat-pane unassigned-pane ' + paneCls + '" data-pane-slug="' + esc(w.slug) + '">' +
              '<div class="pane-chrome-top" data-chrome-top="' + esc(w.slug) + '">' + topHtml + '</div>' +
              '<div class="chat-feed" data-feed-slug="' + esc(w.slug) + '">' +
                renderChatBubblesHtml(w, true) +
              '</div>' +
              '<div class="pane-footer" data-chrome-footer="' + esc(w.slug) + '">' + footerHtml + '</div>' +
            '</section>' +
          '</div>';

        restoreDrafts(root, drafts);
        const feedEl = root.querySelector('.chat-feed[data-feed-slug]');
        if (feedEl) feedEl.scrollTop = feedEl.scrollHeight;
        return;
      }

      const paneEl = root.querySelector('section.chat-pane[data-pane-slug="' + w.slug + '"]');
      if (!paneEl) return;

      if (chromeSig !== lastChatChromeSig) {
        const drafts = captureDrafts(paneEl);
        paneEl.className = 'chat-pane unassigned-pane ' + paneCls;
        const topEl = paneEl.querySelector('[data-chrome-top]');
        const footEl = paneEl.querySelector('[data-chrome-footer]');
        if (topEl) topEl.innerHTML = topHtml;
        if (footEl) footEl.innerHTML = footerHtml;
        restoreDrafts(paneEl, drafts);
        lastChatChromeSig = chromeSig;
      }

      if (feedSig !== lastChatFeedSig) {
        const feedEl = paneEl.querySelector('.chat-feed[data-feed-slug]');
        patchFeedIfChanged(feedEl, renderChatBubblesHtml(w, true), lastChatFeedSig, feedSig);
        lastChatFeedSig = feedSig;
      }
    }

    async function sendChatPrompt(text) {
      const prompt = String(text || '').trim();
      if (!prompt || sending) return;
      sending = true;
      lastStatusMsg = '';
      lastStatusKind = '';
      renderUnassignedChat();
      try {
        const res = await fetch('/api/workers/' + encodeURIComponent(CREW_SLUG) + '/prompt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ prompt, preserveSuper: false }),
        });
        const data = await res.json().catch(() => ({ ok: false }));
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        const inp = document.querySelector('input[data-draft-key="chat:' + CREW_SLUG + '"]');
        if (inp) inp.value = '';
        pendingLocalPrompts.set(CREW_SLUG, { text: prompt, ts: new Date().toISOString(), sentAtMs: Date.now() });
        lastStatusMsg = 'Sent to ' + CREW_SLUG + ' — waiting for reply…';
        lastStatusKind = 'ok';
        renderUnassignedChat();
        setTimeout(loadChatFleet, 1200);
      } catch (err) {
        lastStatusMsg = err.message || String(err);
        lastStatusKind = 'err';
        showToast('Send failed: ' + lastStatusMsg, 'err');
      } finally {
        sending = false;
        renderUnassignedChat();
      }
    }

    async function loadChatFleet() {
      const pollEl = document.getElementById('poll-status');
      try {
        const res = await fetch('/api/fleet', { headers: { 'X-Requested-With': 'fetch' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        fleetData = await res.json();
        renderUnassignedChat();

        const w = (Array.isArray(fleetData.workers) ? fleetData.workers : []).find((item) => item.slug === CREW_SLUG);
        const hasPending = pendingLocalPrompts.has(CREW_SLUG);
        const intervalMs = hasPending ? 2500 : ((w && w.online && w.claudeActivity === 'working') ? 4000 : 10000);
        if (pollEl) pollEl.textContent = '🟢 Live · ' + new Date().toLocaleTimeString();
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(loadChatFleet, intervalMs);
      } catch (err) {
        if (pollEl) pollEl.textContent = '🔴 Error: ' + (err.message || err);
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(loadChatFleet, 8000);
      }
    }

    document.getElementById('refresh-btn').addEventListener('click', () => loadChatFleet());
    document.addEventListener('submit', (e) => {
      const form = e.target.closest('#unassigned-chat-form');
      if (!form) return;
      e.preventDefault();
      const inp = form.querySelector('input');
      if (inp) sendChatPrompt(inp.value);
    });

    setInterval(tickLiveTimers, 1000);
    loadChatFleet();
  </script>
</body>
</html>`;
}
