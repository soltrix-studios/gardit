/**
 * Embedded zero-CDN single-page Web Dashboard for the Gardit Control Plane.
 * Authenticates exclusively via HttpOnly session cookie + X-Gardit-CSRF header (never localStorage).
 */
export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>gardit | Self-Hosted Control Plane</title>
  <style>
    :root {
      --bg: #0b0e14;
      --surface: #131922;
      --border: #243044;
      --text: #e6edf3;
      --muted: #8b9bb4;
      --accent: #38bdf8;
      --danger: #ef4444;
      --warn: #f59e0b;
      --ok: #22c55e;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); line-height: 1.5; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 24px; border-bottom: 1px solid var(--border); background: var(--surface);
    }
    .brand { font-weight: 700; font-size: 18px; letter-spacing: -0.02em; }
    .brand span { color: var(--accent); }
    .badge {
      display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px;
      border: 1px solid var(--border); color: var(--muted);
    }
    .badge.ok { border-color: var(--ok); color: var(--ok); }
    .badge.danger { border-color: var(--danger); color: var(--danger); background: rgba(239,68,68,.12); }
    .badge.warn { border-color: var(--warn); color: var(--warn); }
    main { max-width: 1120px; margin: 24px auto; padding: 0 20px; }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 10px; padding: 18px; margin-bottom: 16px;
    }
    .tabs { display: flex; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
    .tab {
      background: var(--surface); color: var(--muted); border: 1px solid var(--border);
      padding: 8px 14px; border-radius: 8px; cursor: pointer; font-weight: 600;
    }
    .tab.active { color: var(--text); border-color: var(--accent); }
    button {
      background: var(--accent); color: #05101c; border: none; border-radius: 7px;
      padding: 8px 14px; font-weight: 600; cursor: pointer;
    }
    button.danger { background: var(--danger); color: #fff; }
    button.ghost { background: transparent; color: var(--text); border: 1px solid var(--border); }
    input, select {
      background: #0d121b; color: var(--text); border: 1px solid var(--border);
      border-radius: 7px; padding: 8px 10px; font-size: 14px;
    }
    .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .errBanner {
      display: none; background: rgba(239,68,68,.12); border: 1px solid var(--danger);
      border-radius: 8px; padding: 12px 14px; margin-bottom: 16px; font-size: 13px;
    }
    .errBanner.show { display: block; }
    .muted { color: var(--muted); font-size: 13px; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <header>
    <div class="row">
      <div class="brand">gardit <span>control plane</span></div>
      <span id="chainBadge" class="badge">checking chain...</span>
      <span id="globalKillBadge" class="badge ok">SYSTEM ACTIVE</span>
    </div>
    <div class="row">
      <button id="refreshBtn" class="ghost hidden" onclick="refreshAll()">Refresh</button>
      <button id="logoutBtn" class="ghost hidden" onclick="logout()">Sign out</button>
    </div>
  </header>

  <main>
    <div id="errBanner" class="errBanner"></div>

    <section id="loginView" class="card" style="max-width:440px;margin:48px auto;">
      <h2 style="margin-top:0">Control Plane Sign-In</h2>
      <p class="muted">Authenticates via HttpOnly session cookie + CSRF token (zero credentials in localStorage).</p>
      <form onsubmit="login(event)" class="row" style="flex-direction:column;align-items:stretch;">
        <input id="pwInput" type="password" placeholder="GARDIT_ADMIN_PASSWORD" required />
        <button type="submit">Sign In</button>
      </form>
    </section>

    <section id="appView" class="hidden">
      <div class="tabs">
        <button class="tab active" onclick="showTab('kills', this)">Kill Switches</button>
        <button class="tab" onclick="showTab('approvals', this)">Approval Queue</button>
        <button class="tab" onclick="showTab('ledger', this)">Live Ledger & Audit</button>
        <button class="tab" onclick="showTab('policies', this)">Policies & API Keys</button>
      </div>

      <div id="tab-kills" class="card">
        <h3 style="margin-top:0">Emergency Kill Switches</h3>
        <p class="muted">Enforced atomically inside Redis Lua / Postgres transactions before budget reservation or approval resumption.</p>
        <div class="row" style="margin-bottom:14px;">
          <input id="killScope" placeholder="global or agent:billing-bot or rail:stripe" value="global" style="min-width:260px;" />
          <input id="killReason" placeholder="Reason (mandatory for audit log)" value="Emergency halt" style="min-width:240px;" />
          <button class="danger" onclick="toggleKill(true)">ACTIVATE KILL SWITCH</button>
          <button class="ghost" onclick="toggleKill(false)">Clear Scope</button>
        </div>
        <table><thead><tr><th>Scope</th><th>Status</th><th>Reason</th><th>Updated By</th><th>Action</th></tr></thead><tbody id="killsBody"></tbody></table>
      </div>

      <div id="tab-approvals" class="card hidden">
        <h3 style="margin-top:0">Human Approval Queue</h3>
        <p class="muted">Pending approvals reserve zero budget until an approved single-use approvalId is redeemed.</p>
        <table><thead><tr><th>ID</th><th>Agent</th><th>Action</th><th>Amount</th><th>Recipient</th><th>Status</th><th>Actions</th></tr></thead><tbody id="approvalsBody"></tbody></table>
      </div>

      <div id="tab-ledger" class="card hidden">
        <h3 style="margin-top:0">Hash-Chained Receipts & Admin Audit Log</h3>
        <table><thead><tr><th>Receipt ID</th><th>Decision</th><th>Action / Rail</th><th>Amount</th><th>Actor / Dimensions</th><th>Intent Hash</th><th>Reconcile</th></tr></thead><tbody id="ledgerBody"></tbody></table>
      </div>

      <div id="tab-policies" class="card hidden">
        <h3 style="margin-top:0">Runtime Policy Limits & Scoped API Keys</h3>
        <div class="row" style="margin-bottom:14px;">
          <label class="muted">Per-Action Cap (USD):</label>
          <input id="perActionInput" placeholder="100.00" style="width:120px;" />
          <button onclick="savePerAction()">Update Cap</button>
        </div>
        <hr style="border:none;border-top:1px solid var(--border);margin:16px 0;" />
        <h4>Mint Scoped API Key</h4>
        <div class="row" style="margin-bottom:10px;">
          <select id="keyRole"><option value="agent">agent (grdt_agent_*)</option><option value="admin">admin (grdt_admin_*)</option></select>
          <input id="keyLabel" placeholder="Label (e.g. prod-billing)" />
          <input id="keyAgentId" placeholder="Bound agentId (required for agent)" />
          <button onclick="mintKey()">Mint Key</button>
        </div>
        <div id="mintedBox" class="card hidden" style="border-color:var(--ok);">
          <strong>Copy key now (shown once, stored HMAC-hashed at rest):</strong>
          <div><code id="mintedRaw"></code></div>
        </div>
        <table><thead><tr><th>ID</th><th>Role</th><th>Label</th><th>Bound Agent</th><th>Prefix</th><th>Action</th></tr></thead><tbody id="keysBody"></tbody></table>
      </div>
    </section>
  </main>

  <script>
    function getCookie(name) {
      const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
      return m ? decodeURIComponent(m[1]) : '';
    }
    function showError(err) {
      const el = document.getElementById('errBanner');
      if (!err) { el.classList.remove('show'); el.textContent = ''; return; }
      const code = err.code || 'ERROR';
      const msg = err.message || String(err);
      const hint = err.hint ? ' Hint: ' + err.hint : '';
      el.textContent = '[' + code + '] ' + msg + hint;
      el.classList.add('show');
    }
    async function api(path, opts) {
      showError(null);
      const headers = Object.assign({ 'content-type': 'application/json' }, (opts && opts.headers) || {});
      const method = (opts && opts.method) || 'GET';
      if (method !== 'GET') headers['x-gardit-csrf'] = getCookie('gardit_csrf');
      const res = await fetch(path, Object.assign({}, opts, { headers }));
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showError(data.error || { code: 'HTTP_' + res.status, message: res.statusText });
        throw data;
      }
      return data;
    }
    function showTab(name, btn) {
      ['kills','approvals','ledger','policies'].forEach(t => document.getElementById('tab-' + t).classList.add('hidden'));
      document.getElementById('tab-' + name).classList.remove('hidden');
      document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
      if (btn) btn.classList.add('active');
    }
    async function login(e) {
      e.preventDefault();
      await api('/auth/login', { method: 'POST', body: JSON.stringify({ password: document.getElementById('pwInput').value }) });
      document.getElementById('pwInput').value = '';
      await checkSession();
    }
    async function logout() {
      await api('/auth/logout', { method: 'POST', body: '{}' });
      await checkSession();
    }
    async function checkSession() {
      try {
        await api('/auth/me');
        document.getElementById('loginView').classList.add('hidden');
        document.getElementById('appView').classList.remove('hidden');
        document.getElementById('refreshBtn').classList.remove('hidden');
        document.getElementById('logoutBtn').classList.remove('hidden');
        await refreshAll();
      } catch {
        showError(null);
        document.getElementById('loginView').classList.remove('hidden');
        document.getElementById('appView').classList.add('hidden');
        document.getElementById('refreshBtn').classList.add('hidden');
        document.getElementById('logoutBtn').classList.add('hidden');
      }
    }
    async function refreshAll() {
      const [kills, apprs, rcpts, verify, pol, keys] = await Promise.all([
        api('/v1/kill-switches'),
        api('/v1/approvals'),
        api('/v1/receipts'),
        api('/v1/receipts/verify'),
        api('/v1/policies'),
        api('/v1/keys'),
      ]);
      const globalKilled = (kills.killSwitches || []).some(k => k.active && k.scope === 'global');
      const kb = document.getElementById('globalKillBadge');
      kb.textContent = globalKilled ? 'GLOBAL KILL ACTIVE' : 'SYSTEM ACTIVE';
      kb.className = 'badge ' + (globalKilled ? 'danger' : 'ok');

      const cb = document.getElementById('chainBadge');
      cb.textContent = verify.ok ? ('chain verified (' + verify.count + ')') : 'CHAIN BROKEN';
      cb.className = 'badge ' + (verify.ok ? 'ok' : 'danger');

      document.getElementById('killsBody').innerHTML = (kills.killSwitches || []).map(k =>
        '<tr><td><code>' + k.scope + '</code></td><td><span class="badge danger">ACTIVE</span></td><td>' + (k.reason || '') + '</td><td>' + (k.updatedBy || '') + '</td><td><button class="ghost" onclick="clearKill(\\'' + k.scope + '\\')">Clear</button></td></tr>'
      ).join('') || '<tr><td colspan="5" class="muted">No active kill switches.</td></tr>';

      document.getElementById('approvalsBody').innerHTML = (apprs.approvals || []).map(a =>
        '<tr><td><code>' + a.approvalId.slice(0,14) + '...</code></td><td>' + (a.agentId || '-') + '</td><td>' + a.action + '</td><td>' + (Number(a.amountMicro)/1e6).toFixed(2) + ' ' + a.currency + '</td><td><code>' + (a.recipient || '-') + '</code></td><td><span class="badge ' + (a.status === 'PENDING' ? 'warn' : (a.status === 'APPROVED' ? 'ok' : '')) + '">' + a.status + '</span></td><td>' +
        (a.status === 'PENDING' ? '<button onclick="decideAppr(\\'' + a.approvalId + '\\',\\'approve\\')">Approve</button> <button class="danger" onclick="decideAppr(\\'' + a.approvalId + '\\',\\'reject\\')">Reject</button>' : (a.decidedBy || '-')) +
        '</td></tr>'
      ).join('') || '<tr><td colspan="7" class="muted">No approvals recorded.</td></tr>';

      document.getElementById('ledgerBody').innerHTML = (rcpts.receipts || []).slice().reverse().map(r =>
        '<tr><td><code>' + r.receiptId.slice(0,14) + '</code></td><td><span class="badge">' + r.decision + '</span></td><td>' + r.action + ' <span class="muted">(' + r.rail + ')</span></td><td>' + r.formatted + ' ' + r.currency + '</td><td><code>' + (r.actorId || JSON.stringify(r.dimensions)) + '</code></td><td><code>' + r.intentHash.slice(0,12) + '...</code></td><td>' +
        (r.idempotencyState === 'AMBIGUOUS' && r.idempotencyKey ? '<button onclick="reconcileKey(\\'' + r.idempotencyKey + '\\',\\'COMMITTED\\')">Mark Settled</button> <button class="ghost" onclick="reconcileKey(\\'' + r.idempotencyKey + '\\',\\'RELEASED\\')">Release</button>' : (r.lateSettlement ? '<span class="badge warn">LATE</span>' : '-')) +
        '</td></tr>'
      ).join('') || '<tr><td colspan="7" class="muted">No receipts yet.</td></tr>';

      if (pol.limits && pol.limits.perAction) {
        document.getElementById('perActionInput').value = pol.limits.perAction.formatted || '';
      }

      document.getElementById('keysBody').innerHTML = (keys.keys || []).map(k =>
        '<tr><td><code>' + k.id + '</code></td><td>' + k.role + '</td><td>' + k.label + '</td><td>' + (k.agentId || '-') + '</td><td><code>' + k.prefix + '</code></td><td>' +
        (k.revokedAtMs ? '<span class="muted">Revoked</span>' : '<button class="danger" onclick="revokeKey(\\'' + k.id + '\\')">Revoke</button>') + '</td></tr>'
      ).join('') || '<tr><td colspan="6" class="muted">No API keys minted.</td></tr>';
    }
    async function toggleKill(active) {
      await api('/v1/kill-switches', { method: 'POST', body: JSON.stringify({ scope: document.getElementById('killScope').value, active, reason: document.getElementById('killReason').value }) });
      await refreshAll();
    }
    async function clearKill(scope) {
      await api('/v1/kill-switches', { method: 'POST', body: JSON.stringify({ scope, active: false, reason: 'Cleared from dashboard' }) });
      await refreshAll();
    }
    async function decideAppr(id, action) {
      await api('/v1/approvals/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: JSON.stringify({ reason: action + ' via UI' }) });
      await refreshAll();
    }
    async function reconcileKey(key, resolution) {
      await api('/v1/reconcile', { method: 'POST', body: JSON.stringify({ idempotencyKey: key, resolution }) });
      await refreshAll();
    }
    async function savePerAction() {
      await api('/v1/policies', { method: 'PUT', body: JSON.stringify({ perActionUsd: document.getElementById('perActionInput').value }) });
      await refreshAll();
    }
    async function mintKey() {
      const res = await api('/v1/keys', { method: 'POST', body: JSON.stringify({ role: document.getElementById('keyRole').value, label: document.getElementById('keyLabel').value, agentId: document.getElementById('keyAgentId').value || undefined }) });
      document.getElementById('mintedRaw').textContent = res.rawKey;
      document.getElementById('mintedBox').classList.remove('hidden');
      await refreshAll();
    }
    async function revokeKey(id) {
      await api('/v1/keys/' + encodeURIComponent(id), { method: 'DELETE' });
      await refreshAll();
    }
    checkSession();
  </script>
</body>
</html>`;
}
