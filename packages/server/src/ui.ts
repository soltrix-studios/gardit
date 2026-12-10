/**
 * Embedded zero-CDN single-page Web Dashboard for the Gardit Control Plane.
 * Supports Carbon (Dark, default) and Paper (Light) themes with zero credentials in localStorage.
 * Authenticates exclusively via HttpOnly session cookie + X-Gardit-CSRF header.
 */
export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>gardit | Self-Hosted Control Plane</title>
  <script>
    (function(){
      try {
        var t = localStorage.getItem('gardit_ui_theme');
        if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
      } catch (e) {}
    })();
  </script>
  <style>
    :root,
    :root[data-theme="dark"] {
      color-scheme: dark;
      --bg: #09090b;
      --surface: #111216;
      --elevated: #16181f;
      --border: #23262f;
      --border-strong: #323746;
      --text: #f4f4f5;
      --muted: #8b92a0;
      --grid-line: rgba(35, 38, 47, 0.36);
      --ok: #10b981;
      --ok-bg: rgba(16, 185, 129, 0.12);
      --ok-border: rgba(16, 185, 129, 0.45);
      --warn: #f59e0b;
      --warn-bg: rgba(245, 158, 11, 0.12);
      --warn-border: rgba(245, 158, 11, 0.45);
      --danger: #ef4444;
      --danger-bg: rgba(239, 68, 68, 0.12);
      --danger-border: rgba(239, 68, 68, 0.48);
      --primary-btn-bg: #10b981;
      --primary-btn-fg: #09090b;
      --input-bg: #09090b;
      --row-hover: rgba(255, 255, 255, 0.02);
    }

    :root[data-theme="light"] {
      color-scheme: light;
      --bg: #f6f6f3;
      --surface: #ffffff;
      --elevated: #efefe9;
      --border: #d4d6de;
      --border-strong: #b4b9c7;
      --text: #111318;
      --muted: #555c6b;
      --grid-line: rgba(212, 214, 222, 0.55);
      --ok: #047857;
      --ok-bg: rgba(4, 120, 87, 0.09);
      --ok-border: rgba(4, 120, 87, 0.4);
      --warn: #b45309;
      --warn-bg: rgba(180, 83, 9, 0.09);
      --warn-border: rgba(180, 83, 9, 0.4);
      --danger: #b91c1c;
      --danger-bg: rgba(185, 28, 28, 0.08);
      --danger-border: rgba(185, 28, 28, 0.42);
      --primary-btn-bg: #111318;
      --primary-btn-fg: #f6f6f3;
      --input-bg: #f6f6f3;
      --row-hover: rgba(17, 19, 24, 0.025);
    }

    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); }
    body {
      min-height: 100vh;
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      line-height: 1.48;
      -webkit-font-smoothing: antialiased;
      background-image:
        linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
        linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
      background-size: 48px 48px;
    }

    .mono, code, pre {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .tabular { font-variant-numeric: tabular-nums; }
    .hidden { display: none !important; }

    /* Sticky Top Telemetry Header */
    header {
      position: sticky;
      top: 0;
      z-index: 30;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    .header-inner {
      max-width: 1280px;
      margin: 0 auto;
      padding: 12px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .brand-cluster {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-weight: 700;
      font-size: 16px;
      letter-spacing: -0.02em;
    }
    .brand-pip {
      width: 9px;
      height: 9px;
      border-radius: 1px;
      background: var(--ok);
      flex-shrink: 0;
    }
    .brand-tag {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
      border: 1px solid var(--border);
      background: var(--elevated);
      padding: 2px 7px;
      border-radius: 2px;
      white-space: nowrap;
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    /* Main Frame */
    main {
      max-width: 1280px;
      margin: 0 auto;
      padding: 22px 20px 44px;
    }

    /* Status Badges */
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 2px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      border: 1px solid var(--border);
      background: var(--elevated);
      color: var(--muted);
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .badge.ok { border-color: var(--ok-border); color: var(--ok); background: var(--ok-bg); }
    .badge.warn { border-color: var(--warn-border); color: var(--warn); background: var(--warn-bg); }
    .badge.danger { border-color: var(--danger-border); color: var(--danger); background: var(--danger-bg); }

    /* Mechanical Theme Switch */
    .theme-switch {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: 3px;
      background: var(--input-bg);
      overflow: hidden;
    }
    .theme-opt {
      border: none;
      background: transparent;
      color: var(--muted);
      padding: 5px 9px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      border-radius: 0;
      cursor: pointer;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .theme-opt.active {
      background: var(--elevated);
      color: var(--text);
    }

    /* Buttons & Inputs */
    button, .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      background: var(--primary-btn-bg);
      color: var(--primary-btn-fg);
      border: 1px solid var(--primary-btn-bg);
      border-radius: 3px;
      padding: 7px 13px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.03em;
      cursor: pointer;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      transition: opacity 120ms ease, border-color 120ms ease, background-color 120ms ease;
    }
    button:hover { opacity: 0.9; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.danger { background: var(--danger); border-color: var(--danger); color: #ffffff; }
    button.ok-btn { background: var(--ok); border-color: var(--ok); color: #09090b; }
    :root[data-theme="light"] button.ok-btn { color: #ffffff; }
    button.ghost {
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border);
    }
    button.ghost:hover { border-color: var(--border-strong); background: var(--elevated); opacity: 1; }
    button.sm { padding: 4px 9px; font-size: 11px; }
    button.live-on { border-color: var(--ok-border); color: var(--ok); background: var(--ok-bg); }

    input, select {
      background: var(--input-bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 3px;
      padding: 7px 10px;
      font-size: 13px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      min-width: 0;
    }
    input:focus, select:focus { outline: none; border-color: var(--ok); }

    /* Structural Panels & Telemetry Grid */
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 4px;
      margin-bottom: 18px;
      overflow: hidden;
    }
    .panel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      padding: 13px 18px;
      border-bottom: 1px solid var(--border);
      background: var(--elevated);
    }
    .panel-title {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    .panel-sub {
      margin: 3px 0 0;
      color: var(--muted);
      font-size: 12.5px;
    }
    .panel-body { padding: 18px; }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 1px;
      background: var(--border);
      border: 1px solid var(--border);
      border-radius: 4px;
      overflow: hidden;
      margin-bottom: 18px;
    }
    .kpi-cell {
      background: var(--surface);
      padding: 13px 16px;
      text-align: left;
      border: none;
      border-radius: 0;
      display: block;
      width: 100%;
      cursor: pointer;
      font-family: inherit;
    }
    .kpi-cell:hover { background: var(--elevated); opacity: 1; }
    .kpi-label {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .kpi-val {
      margin-top: 6px;
      font-size: 22px;
      font-weight: 700;
      color: var(--text);
      font-variant-numeric: tabular-nums;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .kpi-val.ok { color: var(--ok); }
    .kpi-val.warn { color: var(--warn); }
    .kpi-val.danger { color: var(--danger); }
    .kpi-meta {
      margin-top: 3px;
      font-size: 11px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    /* Segmented Console Navigation */
    .tabs {
      display: flex;
      gap: 0;
      border: 1px solid var(--border);
      border-radius: 4px;
      background: var(--surface);
      margin-bottom: 18px;
      overflow-x: auto;
    }
    .tab {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: transparent;
      color: var(--muted);
      border: none;
      border-right: 1px solid var(--border);
      border-radius: 0;
      padding: 11px 16px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.04em;
      cursor: pointer;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .tab:last-child { border-right: none; }
    .tab:hover { color: var(--text); background: var(--elevated); opacity: 1; }
    .tab.active {
      color: var(--text);
      background: var(--elevated);
      box-shadow: inset 0 -2px 0 var(--ok);
    }
    .tab-pill {
      padding: 1px 6px;
      border-radius: 2px;
      font-size: 10px;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .tab-pill.warn { border-color: var(--warn-border); color: var(--warn); background: var(--warn-bg); }
    .tab-pill.danger { border-color: var(--danger-border); color: var(--danger); background: var(--danger-bg); }

    /* Tables: Always Scroll-Contained */
    .table-wrap {
      width: 100%;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      border: 1px solid var(--border);
      border-radius: 3px;
      background: var(--input-bg);
    }
    table {
      width: 100%;
      min-width: 720px;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    th, td {
      text-align: left;
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
    }
    th.num, td.num {
      text-align: right;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .nowrap { white-space: nowrap; }
    tbody tr:last-child td { border-bottom: none; }
    tbody tr:hover td { background: var(--row-hover); }
    th {
      background: var(--elevated);
      color: var(--muted);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      white-space: nowrap;
    }

    /* Breaker & Toolbar Controls */
    .breaker-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      flex-wrap: wrap;
      padding: 14px 16px;
      border: 1px solid var(--border);
      border-radius: 3px;
      background: var(--input-bg);
      margin-bottom: 16px;
    }
    .breaker-bar.tripped {
      border-color: var(--danger-border);
      background: var(--danger-bg);
    }
    .controls-row {
      display: flex;
      gap: 10px;
      align-items: center;
      flex-wrap: wrap;
      margin-bottom: 14px;
    }
    .chip-row {
      display: flex;
      gap: 6px;
      align-items: center;
      flex-wrap: wrap;
      margin-bottom: 14px;
    }
    .chip {
      border: 1px solid var(--border);
      background: var(--elevated);
      color: var(--muted);
      padding: 3px 8px;
      border-radius: 2px;
      font-size: 11px;
      cursor: pointer;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .chip:hover { color: var(--text); border-color: var(--border-strong); opacity: 1; }
    .chip.active { color: var(--ok); border-color: var(--ok-border); background: var(--ok-bg); }

    .actor-line {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
    }
    .actor-arrow { color: var(--muted); }
    .dim-extra {
      margin-top: 5px;
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .dim-chip {
      display: inline-block;
      padding: 1px 6px;
      border: 1px solid var(--border);
      background: var(--surface);
      border-radius: 2px;
      font-size: 11px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      white-space: nowrap;
    }
    .req-tag {
      display: inline-block;
      margin-left: 5px;
      padding: 0 4px;
      border: 1px solid var(--border);
      background: var(--elevated);
      border-radius: 2px;
      font-size: 10px;
      font-weight: 600;
      letter-spacing: 0.04em;
      color: var(--muted);
      text-transform: uppercase;
      vertical-align: middle;
    }
    .copy-id {
      background: transparent;
      border: 1px solid transparent;
      padding: 2px 5px;
      color: var(--text);
      font-size: 12px;
      font-weight: 500;
      border-radius: 2px;
    }
    .copy-id:hover { border-color: var(--border-strong); background: var(--elevated); opacity: 1; }

    /* Error Banner & Toast */
    .errBanner {
      display: none;
      background: var(--danger-bg);
      border: 1px solid var(--danger-border);
      color: var(--text);
      border-radius: 3px;
      padding: 11px 14px;
      margin-bottom: 16px;
      font-size: 12.5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .errBanner.show { display: block; }
    .toast {
      position: fixed;
      right: 18px;
      bottom: 18px;
      z-index: 50;
      border: 1px solid var(--ok-border);
      background: var(--surface);
      color: var(--text);
      padding: 9px 14px;
      border-radius: 3px;
      font-size: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      opacity: 0;
      pointer-events: none;
      transform: translateY(8px);
      transition: opacity 150ms ease, transform 150ms ease;
    }
    .toast.show { opacity: 1; transform: translateY(0); }

    .muted { color: var(--muted); font-size: 12.5px; }

    @media (max-width: 900px) {
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 560px) {
      .header-inner { padding: 10px 14px; }
      main { padding: 16px 14px 36px; }
      .kpi-grid { grid-template-columns: 1fr; }
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; }
    }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="brand-cluster">
        <div class="brand">
          <span class="brand-pip" aria-hidden="true"></span>
          <span class="mono">gardit</span>
        </div>
        <span class="brand-tag">Control Plane</span>
        <span id="chainBadge" class="badge">checking chain...</span>
        <span id="globalKillBadge" class="badge ok">SYSTEM ACTIVE</span>
      </div>

      <div class="header-actions">
        <div class="theme-switch" role="group" aria-label="Color theme">
          <button id="themeDarkBtn" type="button" class="theme-opt active" data-action="set-theme" data-theme-val="dark">Carbon</button>
          <button id="themeLightBtn" type="button" class="theme-opt" data-action="set-theme" data-theme-val="light">Paper</button>
        </div>
        <button id="liveBtn" type="button" class="ghost sm hidden live-on" data-action="toggle-live">Live 5s: ON</button>
        <button id="refreshBtn" type="button" class="ghost sm hidden" data-action="refresh">Refresh</button>
        <button id="logoutBtn" type="button" class="ghost sm hidden" data-action="logout">Sign out</button>
      </div>
    </div>
  </header>

  <main>
    <div id="errBanner" class="errBanner" role="alert"></div>

    <!-- Sign-in View -->
    <section id="loginView" class="panel" style="max-width:440px;margin:48px auto;">
      <div class="panel-head">
        <div>
          <h1 class="panel-title">Control Plane Sign-In</h1>
          <p class="panel-sub">HttpOnly session cookie + X-Gardit-CSRF (zero credentials in localStorage)</p>
        </div>
      </div>
      <div class="panel-body">
        <form id="loginForm" style="display:flex;flex-direction:column;gap:12px;">
          <label class="muted mono" for="pwInput" style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;">Operator Password (GARDIT_ADMIN_PASSWORD)</label>
          <input id="pwInput" type="password" placeholder="Enter admin password" required autocomplete="current-password" />
          <button type="submit">Authenticate Session</button>
        </form>
      </div>
    </section>

    <!-- Authenticated Console -->
    <section id="appView" class="hidden">
      <!-- 4-Cell Live Telemetry Strip -->
      <div class="kpi-grid">
        <button type="button" class="kpi-cell" data-action="switch-tab" data-tab="kills">
          <div class="kpi-label">Active Kill Switches</div>
          <div id="kpiKills" class="kpi-val ok">0</div>
          <div id="kpiKillsSub" class="kpi-meta">All rails enforcing</div>
        </button>
        <button type="button" class="kpi-cell" data-action="switch-tab" data-tab="approvals">
          <div class="kpi-label">Pending Approvals</div>
          <div id="kpiPending" class="kpi-val">0</div>
          <div id="kpiPendingSub" class="kpi-meta">Zero budget held while pending</div>
        </button>
        <button type="button" class="kpi-cell" data-action="switch-tab" data-tab="ledger">
          <div class="kpi-label">Verified Receipts</div>
          <div id="kpiReceipts" class="kpi-val ok">0</div>
          <div id="kpiSpent" class="kpi-meta">$0.00 settled total</div>
        </button>
        <button type="button" class="kpi-cell" data-action="switch-tab" data-tab="policies">
          <div class="kpi-label">Per-Action Cap</div>
          <div id="kpiCap" class="kpi-val">-</div>
          <div id="kpiKeys" class="kpi-meta">0 active keys</div>
        </button>
      </div>

      <!-- Segmented Navigation Rail -->
      <div class="tabs" role="tablist" aria-label="Control plane sections">
        <button id="tabBtn-kills" type="button" class="tab active" data-action="switch-tab" data-tab="kills">
          <span>01 Kill Switches</span>
          <span id="pill-kills" class="tab-pill">0</span>
        </button>
        <button id="tabBtn-approvals" type="button" class="tab" data-action="switch-tab" data-tab="approvals">
          <span>02 Approval Queue</span>
          <span id="pill-approvals" class="tab-pill">0</span>
        </button>
        <button id="tabBtn-ledger" type="button" class="tab" data-action="switch-tab" data-tab="ledger">
          <span>03 Live Ledger &amp; Audit</span>
          <span id="pill-ledger" class="tab-pill">0</span>
        </button>
        <button id="tabBtn-policies" type="button" class="tab" data-action="switch-tab" data-tab="policies">
          <span>04 Policies &amp; API Keys</span>
          <span id="pill-keys" class="tab-pill">0</span>
        </button>
      </div>

      <!-- Tab 1: Emergency Kill Switches -->
      <div id="tab-kills" class="panel">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">Emergency Kill Switches</h2>
            <p class="panel-sub">Evaluated atomically inside Redis Lua / Postgres transactions before reservation or approval redemption.</p>
          </div>
        </div>
        <div class="panel-body">
          <div id="globalBreakerBar" class="breaker-bar">
            <div>
              <div class="mono" style="font-size:12px;font-weight:700;">GLOBAL MASTER CIRCUIT BREAKER</div>
              <div id="globalBreakerDesc" class="muted" style="margin-top:2px;">Halts all agent calls and pending approval resumes across every rail immediately.</div>
            </div>
            <button id="globalMasterBtn" type="button" class="danger" data-action="toggle-global-kill">HALT ALL AGENTS</button>
          </div>

          <div class="chip-row">
            <span class="muted mono" style="font-size:11px;">QUICK SCOPE:</span>
            <button type="button" class="chip" data-action="fill-scope" data-scope="global">global</button>
            <button type="button" class="chip" data-action="fill-scope" data-scope="agent:refund-agent">agent:refund-agent</button>
            <button type="button" class="chip" data-action="fill-scope" data-scope="rail:stripe">rail:stripe</button>
            <button type="button" class="chip" data-action="fill-scope" data-scope="rail:x402">rail:x402</button>
          </div>

          <div class="controls-row">
            <input id="killScope" placeholder="global | agent:<id> | rail:<rail> | merchant:<id>" value="global" style="flex:1;min-width:220px;" />
            <input id="killReason" placeholder="Mandatory audit reason" value="Emergency halt" style="flex:1;min-width:200px;" />
            <button type="button" class="danger" data-action="kill-set" data-active="true">Activate Switch</button>
            <button type="button" class="ghost" data-action="kill-set" data-active="false">Clear Scope</button>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Scope</th><th>Status</th><th>Reason</th><th>Updated By</th><th>Action</th></tr>
              </thead>
              <tbody id="killsBody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Tab 2: Human Approval Queue -->
      <div id="tab-approvals" class="panel hidden">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">Human Approval Queue</h2>
            <p class="panel-sub">Pending challenges hold zero spend capacity until a single-use approvalId is consumed at execution.</p>
          </div>
          <div class="chip-row" style="margin:0;">
            <button type="button" class="chip active" data-action="filter-appr" data-filter="all">All</button>
            <button type="button" class="chip" data-action="filter-appr" data-filter="PENDING">Pending</button>
            <button type="button" class="chip" data-action="filter-appr" data-filter="decided">Decided</button>
          </div>
        </div>
        <div class="panel-body">
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Time</th><th>Approval ID</th><th>Agent</th><th>Action</th><th class="num">Amount</th><th>Recipient</th><th>Status</th><th>Actions</th></tr>
              </thead>
              <tbody id="approvalsBody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Tab 3: Live Ledger & Audit -->
      <div id="tab-ledger" class="panel hidden">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">Hash-Chained Receipts &amp; Admin Audit Log</h2>
            <p class="panel-sub">Tamper-evident ledger with SHA-256 chain verification and AMBIGUOUS timeout reconciliation.</p>
          </div>
          <input id="ledgerSearch" placeholder="Filter ID, action, rail, hash..." style="width:240px;" />
        </div>
        <div class="panel-body">
          <div class="chip-row">
            <span class="muted mono" style="font-size:11px;">FILTER:</span>
            <button type="button" class="chip active" data-action="filter-ledger" data-filter="all">All</button>
            <button type="button" class="chip" data-action="filter-ledger" data-filter="COMMITTED">Committed</button>
            <button type="button" class="chip" data-action="filter-ledger" data-filter="BLOCKED">Blocked / Denied</button>
            <button type="button" class="chip" data-action="filter-ledger" data-filter="APPROVAL">Approvals</button>
            <button type="button" class="chip" data-action="filter-ledger" data-filter="AMBIGUOUS">Ambiguous</button>
            <button type="button" class="chip" data-action="filter-ledger" data-filter="ADMIN">Admin</button>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>Time</th><th>Receipt ID</th><th>Decision</th><th>Action / Rail</th><th class="num">Amount</th><th>Actor / Recipient</th><th>Intent Hash</th><th>Reconcile</th></tr>
              </thead>
              <tbody id="ledgerBody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Tab 4: Policies & Scoped API Keys -->
      <div id="tab-policies" class="panel hidden">
        <div class="panel-head">
          <div>
            <h2 class="panel-title">Runtime Policy Limits &amp; Scoped API Keys</h2>
            <p class="panel-sub">grdt_agent_* keys bind agentId server-side and are stored solely as HMAC-SHA256 digests.</p>
          </div>
        </div>
        <div class="panel-body">
          <div class="controls-row">
            <label class="muted mono" for="perActionInput" style="font-size:12px;">Per-Action Cap (USD):</label>
            <input id="perActionInput" placeholder="100.00" style="width:140px;" />
            <button type="button" data-action="save-cap">Update Cap</button>
          </div>

          <hr style="border:none;border-top:1px solid var(--border);margin:18px 0;" />

          <h3 class="panel-title" style="margin-bottom:10px;">Mint Scoped API Key</h3>
          <div class="controls-row">
            <select id="keyRole">
              <option value="agent">agent (grdt_agent_*)</option>
              <option value="admin">admin (grdt_admin_*)</option>
            </select>
            <input id="keyLabel" placeholder="Label (e.g. prod-billing)" style="flex:1;min-width:160px;" />
            <input id="keyAgentId" placeholder="Bound agentId (required for agent)" style="flex:1;min-width:190px;" />
            <button type="button" data-action="mint-key">Mint Key</button>
          </div>

          <div id="mintedBox" class="panel hidden" style="border-color:var(--ok-border);margin-bottom:14px;">
            <div class="panel-body" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 16px;">
              <div>
                <div class="mono" style="font-size:11px;color:var(--ok);font-weight:700;">COPY KEY NOW (SHOWN ONCE, STORED HMAC-HASHED AT REST):</div>
                <code id="mintedRaw" style="font-size:13px;word-break:break-all;"></code>
              </div>
              <button type="button" class="ghost sm" data-action="copy-minted">Copy Key</button>
            </div>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>ID</th><th>Role</th><th>Label</th><th>Bound Agent</th><th>Prefix</th><th>Action</th></tr>
              </thead>
              <tbody id="keysBody"></tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  </main>

  <div id="toast" class="toast" role="status" aria-live="polite"></div>

  <script>
    var state = {
      activeTab: 'kills',
      apprFilter: 'all',
      ledgerFilter: 'all',
      ledgerQuery: '',
      livePoll: true,
      authenticated: false,
      globalKilled: false,
      expandedDims: {},
      data: { kills: [], apprs: [], rcpts: [], verify: { ok: true, count: 0 }, pol: {}, keys: [] }
    };

    function trimFrac(fracSix) {
      var trimmed = fracSix.replace(/0+$/, '');
      while (trimmed.length < 2) trimmed += '0';
      return trimmed;
    }

    function fmtMicroNumber(microVal) {
      var raw = String(microVal == null ? '0' : microVal).trim();
      if (!raw) return '0.00';
      var neg = raw.charAt(0) === '-';
      var digits = neg ? raw.slice(1) : raw;
      if (!/^[0-9]+$/.test(digits)) return '0.00';
      var padded = digits.length <= 6 ? ('0000000' + digits).slice(-7) : digits;
      var whole = padded.slice(0, padded.length - 6);
      var frac = trimFrac(padded.slice(-6));
      return (neg ? '-' : '') + whole + '.' + frac;
    }

    function fmtCurrency(microVal, currency) {
      var cur = currency || 'USD';
      var prefix = cur === 'USD' ? '$' : '';
      return prefix + fmtMicroNumber(microVal) + ' ' + cur;
    }

    function fmtCapValue(formatted) {
      var s = String(formatted == null ? '' : formatted).trim();
      if (!s || s === '-') return '-';
      var parts = s.split('.');
      if (parts.length !== 2) return s;
      return parts[0] + '.' + trimFrac((parts[1] + '000000').slice(0, 6));
    }

    function fmtTime(ms) {
      var n = Number(ms || 0);
      if (!n) return { label: '-', iso: '' };
      var d = new Date(n);
      var iso = isNaN(d.getTime()) ? '' : d.toISOString();
      var diffSec = Math.max(0, Math.floor((Date.now() - n) / 1000));
      var label;
      if (diffSec < 5) label = 'just now';
      else if (diffSec < 60) label = diffSec + 's ago';
      else if (diffSec < 3600) label = Math.floor(diffSec / 60) + 'm ago';
      else if (diffSec < 86400) label = Math.floor(diffSec / 3600) + 'h ago';
      else label = iso ? iso.slice(11, 19) : '-';
      return { label: label, iso: iso };
    }

    function renderLedgerAmount(r) {
      var cur = r.currency || 'USD';
      var settled = String(r.settledMicro || '0');
      var reserved = String(r.reservedMicro || '0');
      var requested = String(r.requestedMicro || '0');
      if (settled !== '0') {
        return esc(fmtCurrency(settled, cur));
      }
      if (reserved !== '0') {
        return esc(fmtCurrency(reserved, cur)) + '<span class="req-tag">res</span>';
      }
      if (requested !== '0') {
        return '<span class="muted">' + esc(fmtCurrency(requested, cur)) + '</span><span class="req-tag">req</span>';
      }
      return '<span class="muted">-</span>';
    }

    function esc(v) {
      return String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/\`/g, '&#96;');
    }

    function getCookie(name) {
      var m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
      return m ? decodeURIComponent(m[1]) : '';
    }

    var toastTimer = null;
    function showToast(msg) {
      var el = document.getElementById('toast');
      if (!el) return;
      el.textContent = msg;
      el.classList.add('show');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function() { el.classList.remove('show'); }, 2000);
    }

    function copyText(text) {
      if (!text) return;
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(function() {
          showToast('Copied: ' + (text.length > 26 ? text.slice(0, 26) + '...' : text));
        }).catch(function() {});
        return;
      }
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showToast('Copied to clipboard');
      } finally {
        document.body.removeChild(ta);
      }
    }

    function setTheme(mode) {
      var t = mode === 'light' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', t);
      document.getElementById('themeDarkBtn').classList.toggle('active', t === 'dark');
      document.getElementById('themeLightBtn').classList.toggle('active', t === 'light');
      try { localStorage.setItem('gardit_ui_theme', t); } catch (e) {}
    }

    (function syncInitialThemeBtn() {
      var cur = document.documentElement.getAttribute('data-theme') || 'dark';
      setTheme(cur);
    })();

    function showError(err) {
      var el = document.getElementById('errBanner');
      if (!err) { el.classList.remove('show'); el.textContent = ''; return; }
      var code = err.code || 'ERROR';
      var msg = err.message || String(err);
      var hint = err.hint ? ' | Hint: ' + err.hint : '';
      el.textContent = '[' + code + '] ' + msg + hint;
      el.classList.add('show');
    }

    async function api(path, opts) {
      showError(null);
      var headers = Object.assign({ 'content-type': 'application/json' }, (opts && opts.headers) || {});
      var method = (opts && opts.method) || 'GET';
      if (method !== 'GET') headers['x-gardit-csrf'] = getCookie('gardit_csrf');
      var res = await fetch(path, Object.assign({}, opts, { headers: headers }));
      var data = await res.json().catch(function() { return {}; });
      if (!res.ok) {
        showError(data.error || { code: 'HTTP_' + res.status, message: res.statusText });
        throw data;
      }
      return data;
    }

    function switchTab(name) {
      state.activeTab = name;
      ['kills', 'approvals', 'ledger', 'policies'].forEach(function(t) {
        document.getElementById('tab-' + t).classList.toggle('hidden', t !== name);
        document.getElementById('tabBtn-' + t).classList.toggle('active', t === name);
      });
    }

    function decisionTone(dec, isAmbiguous) {
      if (isAmbiguous || dec === 'AMBIGUOUS' || dec === 'APPROVAL_REQUIRED') return 'warn';
      if (dec === 'COMMITTED' || dec === 'ALLOWED' || dec === 'RESERVED' || dec === 'APPROVED' || dec === 'ADMIN_APPROVE' || dec === 'ADMIN_POLICY_UPDATE') return 'ok';
      if (dec.indexOf('DENIED') !== -1 || dec.indexOf('BLOCKED') !== -1 || dec.indexOf('KILL') !== -1 || dec.indexOf('REJECT') !== -1 || dec.indexOf('REVOKE') !== -1) return 'danger';
      return '';
    }

    function renderDimensions(r) {
      if (r.actorId) {
        return '<span class="mono">actor:' + esc(r.actorId) + '</span>';
      }
      var dims = r.dimensions || {};
      var primaryKey = '';
      var primaryVal = '';
      if (dims.agent) { primaryKey = 'agent'; primaryVal = dims.agent; }
      else if (dims.user) { primaryKey = 'user'; primaryVal = dims.user; }
      else if (dims.merchant) { primaryKey = 'merchant'; primaryVal = dims.merchant; }
      else if (dims.tool) { primaryKey = 'tool'; primaryVal = dims.tool; }

      var extraKeys = Object.keys(dims).filter(function(k) {
        if (k === 'global' || k === 'rail') return false;
        if (k === primaryKey) return false;
        if (k === 'user' && r.recipient && dims[k] === r.recipient) return false;
        return dims[k] != null && dims[k] !== '';
      });

      var mainHtml = '';
      if (primaryVal && r.recipient) {
        mainHtml = '<span class="mono">' + esc(primaryVal) + '</span> <span class="actor-arrow">-&gt;</span> <code>' + esc(r.recipient) + '</code>';
      } else if (r.recipient) {
        mainHtml = '<span class="actor-arrow">-&gt;</span> <code>' + esc(r.recipient) + '</code>';
      } else if (primaryVal) {
        mainHtml = '<span class="mono">' + esc(primaryVal) + '</span>';
      } else if (!extraKeys.length) {
        return '<span class="muted">-</span>';
      }

      if (!extraKeys.length) {
        return '<div class="actor-line">' + mainHtml + '</div>';
      }

      var tooltip = extraKeys.map(function(k) { return k + ':' + dims[k]; }).join(' | ');
      var isOpen = !!state.expandedDims[r.receiptId];
      var toggleBtn = '<button type="button" class="chip" data-action="toggle-dims" data-rid="' + esc(r.receiptId) + '" title="' + esc(tooltip) + '">+' + extraKeys.length + '</button>';
      var extraHtml = isOpen
        ? '<div class="dim-extra">' + extraKeys.map(function(k) {
            return '<span class="dim-chip">' + esc(k) + ':' + esc(dims[k]) + '</span>';
          }).join('') + '</div>'
        : '';

      return '<div class="actor-line">' + mainHtml + toggleBtn + '</div>' + extraHtml;
    }

    function renderAll() {
      var d = state.data;
      var activeKills = (d.kills || []).filter(function(k) { return k.active; });
      state.globalKilled = activeKills.some(function(k) { return k.scope === 'global'; });

      var kb = document.getElementById('globalKillBadge');
      kb.textContent = state.globalKilled ? 'GLOBAL KILL ACTIVE' : 'SYSTEM ACTIVE';
      kb.className = 'badge ' + (state.globalKilled ? 'danger' : 'ok');

      var cb = document.getElementById('chainBadge');
      cb.textContent = d.verify.ok ? ('CHAIN VERIFIED (' + d.verify.count + ')') : 'CHAIN BROKEN';
      cb.className = 'badge ' + (d.verify.ok ? 'ok' : 'danger');

      var pendingApprs = (d.apprs || []).filter(function(a) { return a.status === 'PENDING'; });
      var settledUsdMicro = (d.rcpts || []).reduce(function(sum, r) {
        return r.decision === 'COMMITTED' && r.currency === 'USD' ? sum + Number(r.settledMicro || 0) : sum;
      }, 0);
      var capRaw = (d.pol && d.pol.limits && d.pol.limits.perAction && d.pol.limits.perAction.formatted) || '-';
      var capClean = fmtCapValue(capRaw);
      var activeKeysCount = (d.keys || []).filter(function(k) { return !k.revokedAtMs; }).length;

      var kpiKills = document.getElementById('kpiKills');
      kpiKills.textContent = String(activeKills.length);
      kpiKills.className = 'kpi-val ' + (activeKills.length > 0 ? 'danger' : 'ok');
      document.getElementById('kpiKillsSub').textContent = state.globalKilled
        ? 'Master breaker tripped'
        : (activeKills.length > 0 ? activeKills.map(function(k) { return k.scope; }).slice(0, 2).join(', ') : 'All rails enforcing');

      var kpiPending = document.getElementById('kpiPending');
      kpiPending.textContent = String(pendingApprs.length);
      kpiPending.className = 'kpi-val ' + (pendingApprs.length > 0 ? 'warn' : '');
      document.getElementById('kpiPendingSub').textContent = pendingApprs.length > 0 ? 'Awaiting operator click' : 'Zero budget held while pending';

      document.getElementById('kpiReceipts').textContent = String((d.rcpts || []).length);
      document.getElementById('kpiSpent').textContent = fmtCurrency(Math.round(settledUsdMicro), 'USD') + ' settled';
      document.getElementById('kpiCap').textContent = capClean === '-' ? '-' : ('$' + capClean);
      document.getElementById('kpiKeys').textContent = activeKeysCount + ' active keys';

      var pk = document.getElementById('pill-kills');
      pk.textContent = String(activeKills.length);
      pk.className = 'tab-pill ' + (activeKills.length > 0 ? 'danger' : '');

      var pa = document.getElementById('pill-approvals');
      pa.textContent = String(pendingApprs.length);
      pa.className = 'tab-pill ' + (pendingApprs.length > 0 ? 'warn' : '');

      document.getElementById('pill-ledger').textContent = String((d.rcpts || []).length);
      document.getElementById('pill-keys').textContent = String(activeKeysCount);

      // Master breaker bar
      var bar = document.getElementById('globalBreakerBar');
      var mBtn = document.getElementById('globalMasterBtn');
      bar.classList.toggle('tripped', state.globalKilled);
      if (state.globalKilled) {
        mBtn.textContent = 'RE-ARM SYSTEM';
        mBtn.className = 'ok-btn';
        document.getElementById('globalBreakerDesc').textContent = 'GLOBAL KILL ACTIVE: every agent authorization and pending approval resume is blocked.';
      } else {
        mBtn.textContent = 'HALT ALL AGENTS';
        mBtn.className = 'danger';
        document.getElementById('globalBreakerDesc').textContent = 'Halts all agent calls and pending approval resumes across every rail immediately.';
      }

      document.getElementById('killsBody').innerHTML = activeKills.map(function(k) {
        return '<tr>' +
          '<td><code>' + esc(k.scope) + '</code></td>' +
          '<td><span class="badge danger">ACTIVE</span></td>' +
          '<td>' + esc(k.reason || '-') + '</td>' +
          '<td>' + esc(k.updatedBy || '-') + '</td>' +
          '<td><button type="button" class="ghost sm" data-action="clear-kill" data-scope="' + esc(k.scope) + '">Clear</button></td>' +
          '</tr>';
      }).join('') || '<tr><td colspan="5" class="muted">No active kill switches.</td></tr>';

      var filteredApprs = (d.apprs || []).slice().reverse().filter(function(a) {
        if (state.apprFilter === 'PENDING') return a.status === 'PENDING';
        if (state.apprFilter === 'decided') return a.status !== 'PENDING';
        return true;
      });
      document.getElementById('approvalsBody').innerHTML = filteredApprs.map(function(a) {
        var tone = a.status === 'PENDING' ? 'warn' : (a.status === 'APPROVED' || a.status === 'CONSUMED' ? 'ok' : 'danger');
        var t = fmtTime(a.createdAtMs);
        return '<tr>' +
          '<td class="mono tabular nowrap muted" title="' + esc(t.iso) + '">' + esc(t.label) + '</td>' +
          '<td><button type="button" class="copy-id mono" data-action="copy" data-copy="' + esc(a.approvalId) + '" title="Copy full approvalId">' + esc(a.approvalId.slice(0, 14)) + '...</button></td>' +
          '<td>' + esc(a.agentId || '-') + '</td>' +
          '<td class="mono">' + esc(a.action) + '</td>' +
          '<td class="num mono tabular">' + esc(fmtCurrency(a.amountMicro, a.currency)) + '</td>' +
          '<td><code>' + esc(a.recipient || '-') + '</code></td>' +
          '<td><span class="badge ' + tone + '">' + esc(a.status) + '</span></td>' +
          '<td>' + (a.status === 'PENDING'
            ? '<div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="ok-btn sm" data-action="decide-appr" data-id="' + esc(a.approvalId) + '" data-decision="approve">Approve</button><button type="button" class="danger sm" data-action="decide-appr" data-id="' + esc(a.approvalId) + '" data-decision="reject">Reject</button></div>'
            : '<span class="muted">' + esc(a.decidedBy || '-') + '</span>') + '</td>' +
          '</tr>';
      }).join('') || '<tr><td colspan="8" class="muted">No approvals match the selected filter.</td></tr>';

      var q = state.ledgerQuery.trim().toLowerCase();
      var filteredRcpts = (d.rcpts || []).slice().reverse().filter(function(r) {
        var f = state.ledgerFilter;
        var dec = String(r.decision || '');
        if (f === 'COMMITTED' && dec !== 'COMMITTED') return false;
        if (f === 'BLOCKED' && dec.indexOf('BLOCKED') === -1 && dec.indexOf('DENIED') === -1 && dec.indexOf('KILL') === -1) return false;
        if (f === 'APPROVAL' && dec.indexOf('APPROV') === -1) return false;
        if (f === 'AMBIGUOUS' && r.idempotencyState !== 'AMBIGUOUS' && dec !== 'AMBIGUOUS') return false;
        if (f === 'ADMIN' && dec.indexOf('ADMIN') === -1 && !r.actorId) return false;
        if (q) {
          var hay = (r.receiptId + ' ' + dec + ' ' + r.action + ' ' + r.rail + ' ' + r.intentHash + ' ' + (r.recipient || '') + ' ' + (r.actorId || '') + ' ' + JSON.stringify(r.dimensions || {})).toLowerCase();
          if (hay.indexOf(q) === -1) return false;
        }
        return true;
      });

      document.getElementById('ledgerBody').innerHTML = filteredRcpts.map(function(r) {
        var tone = decisionTone(String(r.decision || ''), r.idempotencyState === 'AMBIGUOUS');
        var t = fmtTime(r.timestampMs);
        return '<tr>' +
          '<td class="mono tabular nowrap muted" title="' + esc(t.iso) + '">' + esc(t.label) + '</td>' +
          '<td><button type="button" class="copy-id mono" data-action="copy" data-copy="' + esc(r.receiptId) + '" title="Copy full receiptId">' + esc(r.receiptId.slice(0, 14)) + '</button></td>' +
          '<td><span class="badge ' + tone + '">' + esc(r.decision) + '</span></td>' +
          '<td><span class="mono">' + esc(r.action) + '</span> <span class="muted">(' + esc(r.rail) + ')</span></td>' +
          '<td class="num mono tabular">' + renderLedgerAmount(r) + '</td>' +
          '<td>' + renderDimensions(r) + '</td>' +
          '<td><button type="button" class="copy-id mono" data-action="copy" data-copy="' + esc(r.intentHash) + '" title="Copy full intentHash">' + esc(r.intentHash.slice(0, 12)) + '...</button></td>' +
          '<td>' + (r.idempotencyState === 'AMBIGUOUS' && r.idempotencyKey
            ? '<div style="display:flex;gap:6px;flex-wrap:wrap;"><button type="button" class="ok-btn sm" data-action="reconcile" data-key="' + esc(r.idempotencyKey) + '" data-res="COMMITTED">Mark Settled</button><button type="button" class="ghost sm" data-action="reconcile" data-key="' + esc(r.idempotencyKey) + '" data-res="RELEASED">Release</button></div>'
            : (r.lateSettlement ? '<span class="badge warn">LATE</span>' : '<span class="muted">-</span>')) + '</td>' +
          '</tr>';
      }).join('') || '<tr><td colspan="8" class="muted">No ledger receipts match filter.</td></tr>';

      var capInput = document.getElementById('perActionInput');
      if (document.activeElement !== capInput && capClean !== '-') {
        capInput.value = capClean;
      }

      document.getElementById('keysBody').innerHTML = (d.keys || []).map(function(k) {
        return '<tr>' +
          '<td><code>' + esc(k.id) + '</code></td>' +
          '<td><span class="badge">' + esc(k.role) + '</span></td>' +
          '<td>' + esc(k.label) + '</td>' +
          '<td class="mono">' + esc(k.agentId || '-') + '</td>' +
          '<td><code>' + esc(k.prefix) + '</code></td>' +
          '<td>' + (k.revokedAtMs
            ? '<span class="muted">Revoked</span>'
            : '<button type="button" class="danger sm" data-action="revoke-key" data-id="' + esc(k.id) + '">Revoke</button>') + '</td>' +
          '</tr>';
      }).join('') || '<tr><td colspan="6" class="muted">No API keys minted.</td></tr>';
    }

    async function refreshAll(silent) {
      if (!state.authenticated && !silent) return;
      var results = await Promise.all([
        api('/v1/kill-switches'),
        api('/v1/approvals'),
        api('/v1/receipts'),
        api('/v1/receipts/verify'),
        api('/v1/policies'),
        api('/v1/keys')
      ]);
      state.data = {
        kills: results[0].killSwitches || [],
        apprs: results[1].approvals || [],
        rcpts: results[2].receipts || [],
        verify: results[3] || { ok: true, count: 0 },
        pol: results[4] || {},
        keys: results[5].keys || []
      };
      renderAll();
    }

    async function checkSession() {
      try {
        await api('/auth/me');
        state.authenticated = true;
        document.getElementById('loginView').classList.add('hidden');
        document.getElementById('appView').classList.remove('hidden');
        document.getElementById('liveBtn').classList.remove('hidden');
        document.getElementById('refreshBtn').classList.remove('hidden');
        document.getElementById('logoutBtn').classList.remove('hidden');
        await refreshAll();
      } catch (e) {
        state.authenticated = false;
        showError(null);
        document.getElementById('loginView').classList.remove('hidden');
        document.getElementById('appView').classList.add('hidden');
        document.getElementById('liveBtn').classList.add('hidden');
        document.getElementById('refreshBtn').classList.add('hidden');
        document.getElementById('logoutBtn').classList.add('hidden');
      }
    }

    document.getElementById('loginForm').addEventListener('submit', async function(e) {
      e.preventDefault();
      var pw = document.getElementById('pwInput');
      await api('/auth/login', { method: 'POST', body: JSON.stringify({ password: pw.value }) });
      pw.value = '';
      await checkSession();
    });

    document.getElementById('ledgerSearch').addEventListener('input', function(e) {
      state.ledgerQuery = e.target.value || '';
      renderAll();
    });

    document.getElementById('keyRole').addEventListener('change', function(e) {
      var role = e.target.value;
      var agentInput = document.getElementById('keyAgentId');
      if (role === 'admin') {
        agentInput.placeholder = 'Optional for admin key';
      } else {
        agentInput.placeholder = 'Bound agentId (required for agent)';
      }
    });

    document.addEventListener('click', async function(e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      var action = btn.getAttribute('data-action');

      if (action === 'set-theme') {
        setTheme(btn.getAttribute('data-theme-val'));
        return;
      }
      if (action === 'copy') {
        copyText(btn.getAttribute('data-copy'));
        return;
      }
      if (action === 'copy-minted') {
        copyText(document.getElementById('mintedRaw').textContent);
        return;
      }
      if (action === 'toggle-live') {
        state.livePoll = !state.livePoll;
        var lb = document.getElementById('liveBtn');
        lb.textContent = state.livePoll ? 'Live 5s: ON' : 'Live 5s: PAUSED';
        lb.classList.toggle('live-on', state.livePoll);
        showToast(state.livePoll ? 'Live 5s polling resumed' : 'Live polling paused');
        return;
      }
      if (action === 'refresh') {
        await refreshAll();
        showToast('Telemetry refreshed');
        return;
      }
      if (action === 'logout') {
        await api('/auth/logout', { method: 'POST', body: '{}' });
        await checkSession();
        return;
      }
      if (action === 'switch-tab') {
        switchTab(btn.getAttribute('data-tab'));
        return;
      }
      if (action === 'toggle-dims') {
        var rid = btn.getAttribute('data-rid');
        if (rid) {
          state.expandedDims[rid] = !state.expandedDims[rid];
          renderAll();
        }
        return;
      }
      if (action === 'fill-scope') {
        document.getElementById('killScope').value = btn.getAttribute('data-scope') || 'global';
        return;
      }
      if (action === 'filter-appr') {
        state.apprFilter = btn.getAttribute('data-filter') || 'all';
        btn.parentElement.querySelectorAll('.chip').forEach(function(c) { c.classList.remove('active'); });
        btn.classList.add('active');
        renderAll();
        return;
      }
      if (action === 'filter-ledger') {
        state.ledgerFilter = btn.getAttribute('data-filter') || 'all';
        btn.parentElement.querySelectorAll('.chip').forEach(function(c) { c.classList.remove('active'); });
        btn.classList.add('active');
        renderAll();
        return;
      }
      if (action === 'toggle-global-kill') {
        var nextActive = !state.globalKilled;
        await api('/v1/kill-switches', {
          method: 'POST',
          body: JSON.stringify({
            scope: 'global',
            active: nextActive,
            reason: nextActive ? (document.getElementById('killReason').value || 'Master halt via Control Plane') : 'Master re-arm via Control Plane'
          })
        });
        await refreshAll();
        showToast(nextActive ? 'GLOBAL KILL SWITCH ACTIVATED' : 'Global switch cleared');
        return;
      }
      if (action === 'kill-set') {
        var isActive = btn.getAttribute('data-active') === 'true';
        var scope = document.getElementById('killScope').value;
        var reason = document.getElementById('killReason').value;
        await api('/v1/kill-switches', { method: 'POST', body: JSON.stringify({ scope: scope, active: isActive, reason: reason }) });
        await refreshAll();
        showToast((isActive ? 'Activated ' : 'Cleared ') + scope);
        return;
      }
      if (action === 'clear-kill') {
        var cs = btn.getAttribute('data-scope');
        await api('/v1/kill-switches', { method: 'POST', body: JSON.stringify({ scope: cs, active: false, reason: 'Cleared from dashboard' }) });
        await refreshAll();
        showToast('Cleared ' + cs);
        return;
      }
      if (action === 'decide-appr') {
        var id = btn.getAttribute('data-id');
        var dec = btn.getAttribute('data-decision');
        await api('/v1/approvals/' + encodeURIComponent(id) + '/' + dec, { method: 'POST', body: JSON.stringify({ reason: dec + ' via Control Plane UI' }) });
        await refreshAll();
        showToast('Approval ' + dec + 'd');
        return;
      }
      if (action === 'reconcile') {
        var key = btn.getAttribute('data-key');
        var resolution = btn.getAttribute('data-res');
        await api('/v1/reconcile', { method: 'POST', body: JSON.stringify({ idempotencyKey: key, resolution: resolution }) });
        await refreshAll();
        showToast('Reconciled -> ' + resolution);
        return;
      }
      if (action === 'save-cap') {
        var val = document.getElementById('perActionInput').value;
        await api('/v1/policies', { method: 'PUT', body: JSON.stringify({ perActionUsd: val }) });
        await refreshAll();
        showToast('Per-action cap updated to $' + val);
        return;
      }
      if (action === 'mint-key') {
        var role = document.getElementById('keyRole').value;
        var label = document.getElementById('keyLabel').value;
        var agentId = document.getElementById('keyAgentId').value || undefined;
        var res = await api('/v1/keys', { method: 'POST', body: JSON.stringify({ role: role, label: label, agentId: agentId }) });
        document.getElementById('mintedRaw').textContent = res.rawKey;
        document.getElementById('mintedBox').classList.remove('hidden');
        await refreshAll();
        showToast('API key minted');
        return;
      }
      if (action === 'revoke-key') {
        var kid = btn.getAttribute('data-id');
        await api('/v1/keys/' + encodeURIComponent(kid), { method: 'DELETE' });
        await refreshAll();
        showToast('Revoked ' + kid);
      }
    });

    setInterval(function() {
      if (state.authenticated && state.livePoll && !document.hidden) {
        refreshAll(true).catch(function() {});
      }
    }, 5000);

    checkSession();
  </script>
</body>
</html>`;
}
