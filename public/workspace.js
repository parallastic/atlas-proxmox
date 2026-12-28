import { ask } from './dialogs.js';

const identity = g => JSON.stringify([g.node, g.type, g.vmid, g.name || '']);
const validName = name => typeof name === 'string' && name.trim() && name.length <= 48;
const folder = path => typeof path === 'string' && path.length <= 4096 &&
  /^\/(?!\/)/.test(path) && !/[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path) &&
  !path.split('/').some(p => p === '.' || p === '..');

export function trendSeries(data, field) {
  const samples = data.filter(r => Number.isFinite(r?.time) && Number.isFinite(r[field]) && r[field] >= 0)
    .sort((a,b) => a.time - b.time);
  const values = samples.map(row => row[field]);
  if (values.length < 2 || samples[0].time === samples.at(-1).time) return null;
  return { values, delta: values.at(-1) - values[0], last: values.at(-1), time: samples.at(-1).time };
}

// Assemble a new document from counts and flags. Never redact arbitrary logs.
export function diagnosticSnapshot(h, ctx) {
  const config = h.config();
  const nodes = h.nodes(), guests = h.guests();
  return {
    version: /^\d+\.\d+\.\d+$/.test(ctx.version) ? ctx.version : 'unknown',
    inventoryLoaded: !!ctx.refreshed(), nodes: nodes.length,
    online: nodes.filter(n => n.status === 'online').length,
    configured: nodes.filter(n => config.configuredNodes?.includes(n.node)).length,
    containers: guests.filter(g => g.type === 'lxc').length,
    virtualMachines: guests.filter(g => g.type === 'qemu').length,
    recentTasks: ctx.tasks().length,
    features: Object.fromEntries(['consoleEnabled','nodeShellEnabled','sftpEnabled','vmExplorerEnabled',
      'powerEnabled','packageBatchEnabled','persistWorkspace'].map(k => [k, config[k] === true])),
  };
}

export function createPersonalWorkspace(h, ctx) {
  const { modal, overlay, esc, toast } = h;
  const cache = new Map();
  const persist = () => h.config().persistWorkspace !== false;
  function load(kind) {
    const key = kind + '.' + h.user();
    if (!cache.has(key)) {
      const data = persist() ? ctx.read(key, []) : [];
      cache.set(key, Array.isArray(data) ? data.filter(row => validName(row?.name) &&
        Array.isArray(row.items) && (kind === 'groups' || row.items.length <= 12)) : []);
    }
    return cache.get(key);
  }
  function save(kind, rows) {
    const key = kind + '.' + h.user();
    cache.set(key, rows);
    if (persist()) {
      ctx.save(key, rows);
      if (JSON.stringify(ctx.read(key, null)) !== JSON.stringify(rows))
        toast('Browser storage unavailable. Changes last until sign-out.');
    }
    if (kind === 'groups') ctx.updateGroups();
  }
  const lifetime = () => persist() ? 'Saved in this browser for this account.' : 'Kept until sign-out or reload.';
  const label = g => g.type === 'node' ? g.node + ' · Host' : (g.name || g.type) + ' · ' + g.vmid + ' · ' + g.node;
  function collection(kind, title, help, form, selected, items, onOpen) {
    const rows = load(kind);
    modal(title, `<section class="collections"><p>${help} ${lifetime()}</p>
      <div class="collection-list">${rows.map((row,i) => `<div><button type="button" data-open="${i}" class="thin">
        ${kind === 'groups' ? 'Edit' : 'Open'} · ${esc(row.name)} <small>${row.items.length}</small></button>
        <button type="button" data-forget="${i}" class="textbtn">Remove</button></div>`).join('')}</div>
      <form><label>${kind === 'groups' ? 'Group' : 'Layout'} name
        <input required name="title" maxlength="48" placeholder="e.g. Media servers" value="${esc(rows[selected]?.name)}"></label>
        ${form}<div role="alert"></div><button class="primary" type="submit">${selected >= 0 ? 'Save changes' :
          kind === 'groups' ? 'Create group' : 'Save open folders'}</button>
        ${selected >= 0 ? '<button type="button" class="thin" data-new>New group</button>' : ''}</form></section>
        ${kind === 'groups' && h.btn ? h.btn('settings', 'Back to preferences', 'textbtn') : ''}`);
    const view = overlay.querySelector('.collections');
    view.querySelectorAll('[data-open]').forEach(b => b.onclick = () => onOpen(+b.dataset.open));
    view.querySelectorAll('[data-forget]').forEach(b => b.onclick = async () => {
      const index = +b.dataset.forget;
      if (!await ask('Remove ' + rows[index].name + ' from this list?', { confirmLabel: 'Remove' }) ||
          !view.isConnected || !overlay.open || load(kind) !== rows) return;
      save(kind, rows.filter((_, i) => i !== index));
      onOpen(-1);
    });
    view.querySelector('form').onsubmit = e => {
      e.preventDefault();
      const name = e.target.elements.title.value.trim();
      const fail = text => { view.querySelector('[role=alert]').textContent = text; };
      if (!validName(name)) return fail('Enter a name.');
      if (rows.some((row,i) => i !== selected && row.name.toLowerCase() === name.toLowerCase()))
        return fail('That name is already in use.');
      const { savedItems = 24, groupSize = 5000 } = h.preferences?.() || {};
      if (selected < 0 && savedItems && rows.length >= savedItems)
        return fail('Remove a saved item or raise the limit of ' + savedItems + ' in Preferences.');
      const result = items(view);
      if (!result.length) return fail(kind === 'groups' ? 'Select at least one machine.' : 'Open a folder first.');
      if (kind === 'groups' && groupSize && result.length > groupSize && result.length > (rows[selected]?.items.length || 0))
        return fail('Choose at most ' + groupSize.toLocaleString() + ' machines or raise the limit in Preferences.');
      const next = rows.slice();
      next[selected < 0 ? next.length : selected] = { name, items: result };
      save(kind, next);
      onOpen(-1);
    };
    return view;
  }
  function groups(index = -1) {
    const guests = h.guests().filter(g => ['lxc','qemu'].includes(g.type));
    const checked = new Set(load('groups')[index]?.items);
    const form = `<div class="collection-members">${guests.map((g,i) =>
      `<label><input type="checkbox" value="${i}" ${checked.has(identity(g)) ? 'checked' : ''}>${esc(label(g))}</label>`).join('')}</div>`;
    const view = collection('groups', 'Machine groups',
      'Filter Overview under All states. Saving keeps only selected, visible machines.', form, index,
      v => [...v.querySelectorAll('input:checked')].map(el => identity(guests[+el.value])), groups);
    const reset = view.querySelector('[data-new]');
    if (reset) reset.onclick = () => groups();
  }
  function layouts(panes, append, limit) {
    function snapshot() {
      return panes.flatMap(p => {
        const g = p.tools.getTarget(), path = p.tools.getDirectory();
        return g && folder(path) ? [{ target: identity(g), path }] : [];
      });
    }
    function open(index) {
      if (index < 0) return layouts(panes, append, limit);
      const inventory = [...h.nodes().filter(n => n.status === 'online').map(n =>
        ({ ...n, name: n.node, vmid: 'node:' + n.node, type: 'node' })),
        ...h.guests().filter(g => h.canMachine(g.vmid, 'files'))];
      const ready = load('layouts')[index].items.flatMap(entry => {
        const g = inventory.find(g => identity(g) === entry?.target);
        return g && folder(entry.path) ? [{ g, path: entry.path }] : [];
      });
      const skipped = load('layouts')[index].items.length - ready.length;
      if (!ready.length) return toast('No matching machines available. Check names, access and power.');
      if (ready.length + panes.length > limit) return toast('Close unused explorers first. A workspace fits 12 panes.');
      overlay.close();
      for (const { g, path } of ready) append(g, path);
      if (skipped) toast(`Skipped ${skipped} unavailable or changed machines.`);
    }
    collection('layouts', 'Explorer layouts', 'Save folder paths and pane order. Open adds new panes without closing your work.',
      `<p>${snapshot().length} open folders · Credentials and file contents are never saved.</p>`, -1, snapshot, open);
  }
  function membership(state) {
    if (!state?.startsWith('group-')) return null;
    const ids = new Set(load('groups')[Number(state.slice(6))]?.items);
    return g => ids.has(identity(g));
  }
  function groupOptions() {
    return Object.fromEntries(load('groups').map((row,i) => ['group-' + i, 'Group · ' + esc(row.name)]));
  }
  function diagnostics() {
    const data = JSON.stringify(diagnosticSnapshot(h, ctx), null, 2);
    modal('Diagnostics', `<p>Only the counts, version and settings shown here are exported. Nothing is sent.</p>
      <pre class="snapshot">${esc(data)}</pre><button type="button" class="primary" data-export>Save JSON</button>
        ${h.btn?.('settings', 'Back to preferences', 'thin') || ''}`);
    overlay.querySelector('[data-export]').onclick = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
      a.download = 'atlas-diagnostics.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    };
  }
  function alerts() { return showAlerts(h); }
  function trends(list) { return showTrends(h, ctx, list); }
  return { groups, groupOptions, membership, layouts, alerts, trends, diagnostics, clear: () => cache.clear() };
}

async function showAlerts(h) {
  const { overlay, modal, esc, request } = h;
  modal('Alerts &amp; maintenance', `<section class="alert-box" aria-live="polite">Checking delivery…</section>
    ${h.btn?.('settings', 'Back to preferences', 'textbtn') || ''}`);
  const view = overlay.querySelector('.alert-box');
  async function reload(body = {}) {
    view.setAttribute('aria-busy', 'true');
    view.querySelectorAll('button,select').forEach(el => { el.disabled = true; });
    try {
      const { nodes, recent, delivery } = await request('/api/alerts', body);
      if (!view.isConnected || !overlay.open) return;
      view.innerHTML = `<div class="personal-tools"><b>Webhook · ${esc(delivery.webhook)}</b><b>Email · ${esc(delivery.email)}</b></div>
        <p>Atlas watches for node outages and task failures when an owner loads the corresponding data. Package failures are reported as they occur.</p>
        <details><summary>Set up optional delivery</summary><p>In the Atlas service environment, set ATLAS_ALERT_WEBHOOK to a trusted HTTPS webhook accepting Discord messages, or ATLAS_ALERT_EMAIL for local sendmail on native installs. Restart Atlas to apply. Only a generic failure message leaves Atlas.</p></details>
        <h3>Maintenance</h3><p>Pause Atlas alerts for one node for all owners. Pauses and this history clear when Atlas restarts.</p>
        ${nodes.map(({node,until}, i) => `<div class="maintenance-row"><strong>${esc(node)}</strong>
          ${until > Date.now() ? `<span>Paused until ${new Date(until).toLocaleTimeString()}</span>` :
            `<select aria-label="Pause duration on ${esc(node)}"><option value="15">15 minutes</option><option value="60">1 hour</option><option value="240">4 hours</option></select>`}
          <button type="button" class="thin" data-maintenance="${i}">${until > Date.now() ? 'Resume now' : 'Pause alerts'}</button></div>`).join('')}
        <h3>Recent alerts</h3>${recent.map(row => `<p>${esc(row.node)} · ${new Date(row.time).toLocaleString()}<br>${esc(row.message)}${row.throttled ? ' · Delivery rate limited' : ''}</p>`).join('') || '<p>No recent alerts observed.</p>'}
        <button class="thin" type="button" data-retry>Refresh</button>`;
      view.querySelectorAll('[data-maintenance]').forEach(b => b.onclick = () => {
        const node = nodes[+b.dataset.maintenance].node;
        const minutes = Number(b.parentElement.querySelector('select')?.value || 0);
        reload({ node, minutes });
      });
    } catch {
      view.innerHTML = '<p>Could not verify alert settings. Refresh to check their current state.</p><button type="button" class="thin" data-retry>Retry</button>';
    } finally {
      view.removeAttribute('aria-busy');
    }
    view.querySelector('[data-retry]').onclick = () => reload();
  }
  await reload();
}

function showTrends(h, ctx, list) {
  const { overlay, modal, esc, bytes } = h;
  const targets = list.filter(g => !g.template && g.status === 'running');
  modal('Resource trends', `<section class="resource-trends"><div class="personal-tools">
    <select aria-label="Rank by"><option value="mem">Memory growth</option><option value="disk">Disk growth</option></select>
    <select aria-label="History period"><option value="hour">Last hour</option><option value="day" selected>Last day</option><option value="week">Last week</option></select></div>
    <p>First to last reported sample for running machines in this view. VM disk usage is unavailable. Charts scale independently.</p>
    <p role="status"></p><div class="trend-list"></div></section>`, 'trend-modal');
  const view = overlay.querySelector('.resource-trends');
  const [order, period] = view.querySelectorAll('select');
  const results = [];
  const change = s => (s.delta < 0 ? '−' : s.delta > 0 ? '+' : '') + bytes(Math.abs(s.delta));
  function render() {
    const field = order.value;
    const rows = results.slice().sort((a,b) => (b[field]?.delta ?? -Infinity) - (a[field]?.delta ?? -Infinity));
    view.querySelector('[role=status]').textContent = targets.length
      ? `${rows.length} of ${targets.length} checked · ${rows.filter(row => !row[field]).length} unavailable`
      : 'No running machines match this view.';
    view.querySelector('.trend-list').innerHTML = rows.map(row => {
      const s = row[field];
      let chart = '';
      if (s) {
        const low = Math.min(...s.values), high = Math.max(...s.values);
        const points = s.values.map((v,i) => `${100 * i / (s.values.length - 1)},${high === low ? 12 : 22 - 20 * (v-low)/(high-low)}`).join(' ');
        chart = `<svg aria-hidden="true" viewBox="0 0 100 24"><polyline points="${points}" stroke="currentColor" stroke-width="1.6" fill="none"/></svg>`;
      }
      return `<div><span>${esc(h.displayName(row.g))}<small>${esc(row.g.node)} · ${row.g.vmid}</small></span>
        ${chart}<span>${s ? change(s) + '<small>' + bytes(s.last) + ' · ' + new Date(s.time*1000).toLocaleString() + '</small>' :
          row.failed ? 'Check failed' : field === 'disk' && row.g.type === 'qemu' ? 'VM disk unavailable' : 'Too few samples'}</span></div>`;
    }).join('');
  }
  let generation = 0;
  async function read() {
    const token = ++generation;
    let index = 0, painted = false;
    results.length = 0;
    render();
    const current = () => token === generation && view.isConnected && overlay.open;
    async function worker() {
      while (current() && index < targets.length) {
        const g = targets[index++];
        let result;
        try {
          const data = await ctx.rawSeries(g, period.value);
          result = { g, mem: trendSeries(data,'mem'), disk: g.type === 'lxc' && trendSeries(data,'disk') };
        } catch { result = { g, failed: true }; }
        if (!current()) return;
        results.push(result);
        if (!painted) {
          painted = true;
          requestAnimationFrame(() => { painted = false; if (current()) render(); });
        }
      }
    }
    await Promise.all(Array.from({ length: 3 }, worker));
    if (current()) render();
  }
  order.onchange = render;
  period.onchange = read;
  return read();
}
