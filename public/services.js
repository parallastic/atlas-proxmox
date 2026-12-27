import { setDisabled } from './page-help.js';
import { canUseSudo, isOwner } from './access.js';
// One small request budget across fast page switches. Each mounted page only
// retains its own snapshot and releases it when its section is replaced.
let active = 0;
const waiting = [];
async function withSlot(work) {
  if (active < 3) active++;
  else await new Promise((resolve) => waiting.push(resolve));
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

const isNumber = (value) => Number.isFinite(value) && value >= 0;
const duration = (value) => (isNumber(value) ? value + ' s' : 'Default');
const group = (data) => (data?.onboot === true ? 0 : data?.onboot === false ? 1 : 2);
const order = (data) => (data?.onboot && isNumber(data.order) ? data.order : Infinity);

function scopeOf(address) {
  if (['*', '0.0.0.0', '::', '[::]'].includes(address)) return 'All interfaces';
  if (/^(127\.|::1$|\[::1\]$|::ffff:127\.)/i.test(address)) return 'Loopback only';
  return 'Specific address';
}

export async function showServices(el, helpers, focusId = null, showPorts = false) {
  if (!el) return;
  const { i, esc, guests, currentNode, user, request, canMachine, openMachine } = helpers;
  const account = user(),
    node = currentNode();
  const mapped = helpers.config?.()?.configuredNodes?.includes(node) ?? true;
  const owner = helpers.config?.()?.atlasOwner === true;
  const manage = isOwner(helpers) && helpers.go;
  const nodeActions = manage
    ? `<button type="button" class="thin" data-sv="system">${i('Server', 15)}Node services</button><button type="button" class="thin" data-sv="startup">${i('Clock', 15)}Startup</button>`
    : '';
  if (!canUseSudo(helpers)) {
    el.innerHTML =
      '<div class="empty">You need host access and permission to list services inside containers.</div>';
    return;
  }
  const list = guests()
    .filter((g) => g.node === node && g.type === 'lxc' && !g.template)
    .map((g) => ({
      id: Number(g.vmid),
      name: g.name || 'LXC ' + g.vmid,
      running: g.status === 'running',
      machine: g,
    }))
    .filter((g) => Number.isSafeInteger(g.id) && g.id > 0)
    .sort((a, b) => a.id - b.id);
  const key = JSON.stringify([
    account,
    node,
    mapped,
    owner,
    helpers.hostRevision?.(node),
    list.map((g) => {
      const s = g.machine.machineSettings;
      return [g.id, g.name, g.running, s?.onboot, s?.startupOrder, s?.startupDelay, s?.shutdownTimeout];
    }),
  ]);
  const existing = el.querySelector('.sv-board');
  if (existing?.snapshotKey === key) return existing.revisit(focusId, showPorts);
  if (!list.length) {
    el.innerHTML = `<div class="card empty">No containers on this node.<div class="controls">${nodeActions}</div></div>`;
    el.querySelectorAll('[data-sv]').forEach((b) => (b.onclick = () => helpers.go(b.dataset.sv, { node })));
    return;
  }
  el.innerHTML = `<section class="card sv-board${owner && mapped ? ' sv-with-ports' : ''}" aria-label="Container services">
    <div class="panelhead"><div><h2>Container services <span class="sv-host">${esc(node)}</span></h2><small class="sv-progress" role="status"></small></div>
      <div class="controls">
        <label class="filter">${i('Search', 16)}<input type="search" autocomplete="off" aria-label="Search names, IDs${owner ? ', IP addresses' : ''} and services" placeholder="${owner ? 'Container, IP or service' : 'Container or service'}"></label>
        <label class="select"><select aria-label="Filter containers">
          <option value="all">All containers</option><option value="running">Running</option><option value="stopped">Stopped</option>
          <option value="boot">Start at boot</option><option value="manual">Manual start</option><option value="unavailable">Unavailable</option>
        </select>${i('ChevronDown', 15)}</label>
        <label class="select"><select aria-label="Sort containers" data-sv-sort>
         <option value="boot">Startup order</option><option value="count">Most services</option><option value="name">Name</option><option value="id">Container ID</option>
        </select>${i('ChevronDown', 15)}</label>
        <button class="thin" type="button" data-sv="refresh">${i('RefreshCw', 15)}Refresh</button>
      </div>
    </div>
    <div class="sv-shortcuts"><div class="controls">${nodeActions}</div>
      <div class="controls"><button type="button" class="textbtn" data-sv="issues"></button>
      <button type="button" class="thin" data-sv="copy">${i('Copy', 15)}Copy filtered</button></div>
    </div>
    <div class="sv-note" role="status"></div>
    <div class="sv-address-status" role="status"></div>
    <div class="sv-line sv-columns"><span>Start order</span><span>Container</span><span>Start delay</span><span>Stop timeout</span><span>System services</span>
    <button type="button" class="textbtn" data-sv="all">Expand all</button></div>
    <div class="sv-list"></div>
  </section>`;
  const board = el.querySelector('.sv-board');
  board.snapshotKey = key;
  const find = (s) => board.querySelector(s);
  const search = find('input'),
    filter = find('select'),
    sort = find('[data-sv-sort]'),
    body = find('.sv-list'),
    refresh = find('[data-sv=refresh]'),
    toggle = find('[data-sv=all]');
  const valid = () =>
    board.isConnected &&
    account === user() &&
    node === currentNode() &&
    owner === (helpers.config?.()?.atlasOwner === true);
  const expanded = new Set(),
    folded = new Set();
  let visible = [],
    busy = false,
    checked = 0,
    hostIssue = '',
    focus = Number(focusId),
    updated = '',
    generation = 0,
    work;
  const focused = list.find((r) => r.id === focus);
  if (focused) {
    expanded.add(focus);
    focused.portsOpen = !!showPorts;
  }

  async function loadAddresses(refresh) {
    if (!owner) return;
    const status = find('.sv-address-status');
    status.textContent = '';
    try {
      const data = await request('/api/addresses', refresh ? { node, refresh: true } : { node });
      if (!valid()) return;
      const byId = new Map();
      for (const ip of data.rows) {
        if (ip.node !== node || ip.type !== 'lxc' || !ip.address) continue;
        const id = Number(ip.vmid);
        if (!byId.has(id)) byId.set(id, new Map());
        const ips = byId.get(id);
        if (!ips.has(ip.address) || ip.source !== 'configured') ips.set(ip.address, ip);
      }
      for (const row of list)
        row.ips = [...(byId.get(row.id)?.values() || [])].sort(
          (a, b) => Number(a.address.includes(':')) - Number(b.address.includes(':')),
        );
      if (data.partial) status.textContent = 'Some addresses could not be checked. See Network for details.';
    } catch {
      if (!valid()) return;
      status.textContent = 'IP addresses unavailable. Refresh to retry.';
      for (const row of list) row.ips = undefined;
    }
    render();
  }

  function ipChips(row) {
    if (!owner || !row.ips) return '';
    if (!row.ips.length) return '<small>No IP reported</small>';
    return row.ips
      .map((ip) => {
        const label = [ip.iface, ip.bridge, ip.source === 'configured' ? 'Configured' : 'Reported']
          .filter(Boolean)
          .join(' · ');
        return `<button type="button" class="sv-ip" data-sv="ip" data-ip="${esc(ip.address)}" title="Copy ${esc(ip.address)} · ${esc(label)}">
        <span>${esc(ip.address)}</span>${i('Copy', 12)}</button>`;
      })
      .join('');
  }

  const canList = (row) =>
    owner && mapped && !hostIssue && row.running && ['ok', 'unsupported'].includes(row.data?.status);
  function portsButton(row, detail = false) {
    if (!canList(row)) return '';
    const shown = !!(row.open && row.portsOpen);
    return `<button type="button" class="thin sv-port-toggle" data-sv="ports" aria-expanded="${shown}"
      aria-controls="sv-panel-${row.id}" aria-label="${shown ? 'Hide' : 'Show'} ports for ${esc(row.name)}">
      ${i('Cable', 15)}${detail && shown ? 'Hide ports' : 'Ports'}</button>`;
  }

  async function loadPorts(row, reload = false) {
    if (!canList(row) || !row.portsOpen || row.reading || (row.listeners && !reload)) return;
    const current = generation;
    const live = () => valid() && current === generation && canList(row);
    row.reading = true;
    render(row.id, true);
    try {
      const data = await withSlot(() => (live() ? request('/api/ports', { node, vmid: row.id }) : null));
      if (!live()) return;
      row.listeners =
        data?.status === 'ok' && Array.isArray(data.ports)
          ? data
          : { status: data?.status === 'unsupported' ? 'unsupported' : 'unavailable' };
    } catch {
      if (live()) row.listeners = { status: 'unavailable' };
    } finally {
      if (live()) {
        row.reading = false;
        render(row.portsOpen ? row.id : null, true);
      }
    }
  }

  function portList(row) {
    if (!row.portsOpen || !canList(row)) return '';
    const data = row.listeners,
      ports = data?.ports || [];
    const pending = row.reading || !data;
    const message = pending
      ? 'Reading TCP and UDP sockets…'
      : data.status === 'unsupported'
        ? 'Port inspection needs ss in the container and a current Atlas helper for named owners.'
        : data.status !== 'ok'
          ? 'Couldn’t read ports. Check host access and try again.'
          : !ports.length
            ? 'No TCP listeners or bound UDP sockets reported.'
            : '';
    return `<section class="sv-ports" aria-label="Ports for ${esc(row.name)}">
      <div class="sv-port-head"><strong>Listening ports${pending || !ports.length ? '' : ' · ' + ports.length}</strong>
      ${!pending && ports.length ? `<button type="button" class="textbtn" data-sv="copy-ports">${i('Copy', 14)} Copy list</button>` : ''}
      <button type="button" class="ib" data-sv="refresh-ports" title="Refresh ports" aria-label="Refresh ports" ${pending ? 'disabled aria-description="Atlas is already checking listening ports."' : ''}>${i('RefreshCw', 15)}</button></div>
      ${
        message
          ? `<div class="sv-message" role="status">${esc(message)}</div>`
          : `
      <small>Bindings inside this container. Network and firewall rules determine reachability.</small>
      <div class="sv-port-list" tabindex="0" aria-label="TCP listeners and bound UDP sockets">
        <div class="sv-port-row sv-port-columns"><span>Protocol</span><span>Port</span><span>Bound address</span><span>Scope</span><span>Process</span></div>
        ${ports
          .map(
            (p) => `<div class="sv-port-row">
          <span class="sv-proto">${esc(p.protocol.toUpperCase())}</span>
          <button type="button" data-sv="port" title="Copy port ${esc(p.port)}" aria-label="Copy port ${esc(p.port)}"><code>${esc(p.port)}</code>${i('Copy', 12)}</button>
          <code>${esc(p.address)}</code>
          <small>${scopeOf(p.address)}</small>
          <span class="sv-process">${esc(p.process || 'Unknown process')}</span>
        </div>`,
          )
          .join('')}
      </div>`
      }
    </section>`;
  }

  function accepted(row) {
    switch (filter.value) {
      case 'running':
        return row.running;
      case 'stopped':
        return !row.running;
      case 'manual':
        return row.data?.onboot === false;
      case 'boot':
        return row.data?.onboot === true;
      case 'unavailable':
        return ['unsupported', 'unavailable'].includes(row.data?.status);
      default:
        return true;
    }
  }
  const button = (id, action, icon, label) =>
    canMachine(id, action)
      ? `<button type="button" class="ib" data-sv="${action}" title="${label}" aria-label="${label}">${i(icon, 16)}</button>`
      : '';
  function panel(row) {
    const status = row.data?.status;
    const message = !row.data
      ? 'Reading services…'
      : status === 'stopped'
        ? 'Start this container to see its running services.'
        : hostIssue
          ? hostIssue
          : status === 'unsupported'
            ? 'Couldn’t list services. Check host access and make sure systemd is running in the container.'
            : status !== 'ok'
              ? 'Check the container mapping and permissions on ' + node + ', then refresh.'
              : !row.matches.length
                ? 'No running system services reported.'
                : '';
    const actions = `<div class="sv-unit-actions">
       ${portsButton(row, true)}
       ${canMachine(row.id, 'errors') ? '<button type="button" class="thin" data-sv="errors">' + i('TriangleAlert', 15) + 'Container errors</button>' : ''}
       ${row.running && canMachine(row.id, 'checkUpdates') ? '<button type="button" class="thin" data-sv="checkUpdates">' + i('ArrowDownToLine', 15) + 'Package updates</button>' : ''}
       ${!hostIssue && mapped && row.running && helpers.connectNode && status === 'unavailable' ? '<button type="button" class="thin" data-sv="connect">Host connection</button>' : ''}
     </div>${portList(row)}`;
    if (message) return actions + `<div class="sv-message">${esc(message)}</div>`;
    return (
      actions +
      `<ul>${row.matches
        .map(
          (s) => `<li>
      <span class="status ${['running', 'active'].includes(s.state) ? 'ok' : ''}"><b></b>${esc(s.state || 'running')}</span>
      <button type="button" class="sv-unit" data-sv="unit" title="Copy unit name"><code>${esc(s.name)}</code>${i('Copy', 13)}</button><small>${esc(s.description || '')}</small>
      </li>`,
        )
        .join('')}</ul>`
    );
  }
  function render(entered = null, portsOnly = false) {
    if (!valid()) return;
    // Measure only the row the user opened, never the entire scrolling list.
    const selector = '[data-vmid="' + entered + '"]';
    const before =
      entered && body.animate && globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches
        ? body.querySelector(selector)?.getBoundingClientRect().height
        : null;
    const q = search.value.trim().toLowerCase();
    const total = list.reduce((n, g) => n + (g.data?.services?.length || 0), 0);
    const auto = list.filter((g) => g.data?.onboot === true).length;
    const unavailable = list.filter((g) => ['unsupported', 'unavailable'].includes(g.data?.status)).length;
    const issues = find('[data-sv=issues]');
    issues.hidden = !unavailable;
    issues.textContent = unavailable + ' unavailable';
    issues.setAttribute('aria-pressed', String(filter.value === 'unavailable'));
    const previous = body.contains(document.activeElement) && document.activeElement;
    const scroll = new Map(
      [...body.querySelectorAll('.sv-port-list')].map((l) => [l.closest('article').dataset.vmid, l.scrollTop]),
    );
    visible = [];
    for (const row of list) {
      if (!accepted(row)) continue;
      const items = row.data?.services || [];
      const own =
        !q ||
        (row.name + ' ' + row.id).toLowerCase().includes(q) ||
        row.ips?.some((ip) => ip.address.toLowerCase().includes(q));
      row.matches = own ? items : items.filter((s) => (s.name + ' ' + s.description).toLowerCase().includes(q));
      if (!own && !row.matches.length) continue;
      row.open = expanded.has(row.id) || (!own && !folded.has(row.id));
      visible.push(row);
    }
    if (sort.value === 'name') visible.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
    if (sort.value === 'count') visible.sort((a, b) => b.matches.length - a.matches.length || a.id - b.id);
    if (sort.value === 'id') visible.sort((a, b) => a.id - b.id);
    setDisabled(find('[data-sv=copy]'), busy ? 'Wait for the service check to finish.'
      : !visible.some(row => row.matches.length) && 'There are no visible services to copy.');
    const allOpen = visible.length && visible.every((g) => g.open);
    toggle.textContent = allOpen ? 'Collapse all' : 'Expand all';
    setDisabled(toggle, !visible.length && 'No containers match the current filters.');
    const progress = hostIssue
      ? 'Service check unavailable'
      : busy
        ? 'Checking ' + checked + ' of ' + list.length
        : auto + ' at boot · ' + total + (total === 1 ? ' service' : ' services') + ' · ' + updated;
    const count = visible.length === list.length ? list.length : visible.length + ' of ' + list.length;
    find('.sv-progress').textContent = count + (list.length === 1 ? ' container · ' : ' containers · ') + progress;
    body.innerHTML =
      visible
        .map((row) => {
          const { id, data, running, open } = row;
          const boot =
            data?.onboot === true
              ? isNumber(data.order)
                ? String(data.order)
                : 'Last'
              : data?.onboot === false
                ? 'Manual'
                : '—';
          const services = !data
            ? 'Checking…'
            : data.status === 'stopped'
              ? 'Stopped'
              : data.status === 'unsupported'
                ? 'Unsupported'
                : data.status !== 'ok'
                  ? 'Unavailable'
                  : row.matches.length === data.services.length
                    ? data.services.length + ' running'
                    : row.matches.length + ' matched';
          const hint = running ? 'Running' : 'Stopped';
          const motion = open && entered === id ? (portsOnly ? ' sv-ports-enter' : ' sv-enter') : '';
          return `<article class="sv-item${open ? ' sv-open' : ''}${motion}" data-vmid="${id}">
        <div class="sv-line">
          <div class="sv-summary">
            <button class="sv-boot ${data?.onboot ? 'sv-auto' : ''}" type="button" data-sv="expand" aria-expanded="${open}" aria-controls="sv-panel-${id}" aria-label="${esc(row.name)}, start order ${boot}, ${services}">${i('ChevronRight', 15)}<span>${boot}</span></button>
            <span class="sv-machine"><strong>${esc(row.name)}</strong><span class="sv-meta"><small>LXC ${id} · <span class="${running ? 'sv-live' : ''}">${hint}</span></small>${ipChips(row)}</span></span>
            <span class="sv-duration"><small>Start delay</small>${data?.onboot ? duration(data.up) : '—'}</span>
            <span class="sv-duration"><small>Stop timeout</small>${data?.onboot ? duration(data.down) : '—'}</span>
            <span class="sv-total">${services}</span>
          </div>
          <div class="sv-actions" role="group" aria-label="${esc(row.name)} controls">
            ${portsButton(row)}
            ${button(id, 'details', 'Info', 'Open details')}
            ${button(id, 'console', 'SquareTerminal', 'Open console')}
            ${button(id, 'files', 'FolderOpen', 'Open files')}
            ${button(id, 'errors', 'TriangleAlert', 'View container errors')}
            ${button(id, 'edit', 'Settings', 'Edit settings')}
            ${helpers.machinePowerButton?.(row.machine) || ''}
          </div>
        </div>
        <div class="sv-expanded" id="sv-panel-${id}" ${open ? '' : 'hidden'}>${open ? panel(row) : ''}</div>
      </article>`;
        })
        .join('') ||
      `<div class="empty">${busy ? 'Checking remaining containers…' : 'No matches.'}<button type="button" class="textbtn" data-sv="clear">Clear filters</button></div>`;
    if (before) {
      const target = body.querySelector(selector);
      const after = target?.getBoundingClientRect().height;
      if (after && Math.abs(after - before) > 1) {
        target.animate(
          { height: [before + 'px', after + 'px'], overflow: ['clip', 'clip'] },
          { duration: 160, easing: 'cubic-bezier(.2,.78,.24,1)' },
        );
      }
    }
    for (const panel of body.querySelectorAll('.sv-port-list')) {
      const top = scroll.get(panel.closest('article').dataset.vmid);
      if (top) panel.scrollTop = top;
    }
    if (previous) {
      const id = previous.closest('[data-vmid]')?.dataset.vmid;
      if (id)
        [...body.querySelectorAll(`[data-vmid="${id}"] [data-sv="${previous.dataset.sv}"]`)]
          .find(
            (b) =>
              b.textContent === previous.textContent ||
              (b.title && b.title === previous.title) ||
              previous.dataset.sv === 'expand',
          )
          ?.focus({ preventScroll: true });
    }
  }
  function reveal(id) {
    if (!id || !valid()) return;
    focus = Number(id);
    search.value = '';
    filter.value = 'all';
    folded.clear();
    expanded.add(focus);
    render();
    const target = body.querySelector(`[data-vmid="${focus}"]`);
    target?.scrollIntoView?.({ block: 'nearest' });
    target?.querySelector('[data-sv=expand]')?.focus({ preventScroll: true });
  }
  async function load(force = false) {
    if (busy || !valid()) return;
    checked = 0;
    busy = true;
    setDisabled(refresh, 'A service check is already running.');
    hostIssue = '';
    generation++;
    for (const row of list) {
      row.data = row.listeners = null;
      row.reading = false;
    }
    const addresses = loadAddresses(force);
    const note = find('.sv-note');
    note.textContent = 'Checking host access on ' + node + '…';
    render();
    // Every running container on this node uses the same pinned host connection.
    // Check it once rather than running a failed scan for every container.
    if (list.some((row) => row.running)) {
      if (!mapped) hostIssue = 'Add ' + node + ' to the Atlas host map to read its container services.';
      else if (helpers.isNodeConnected) {
        try {
          if (!(await helpers.isNodeConnected(node)))
            hostIssue = 'Connect to ' + node + ' to read its container services.';
        } catch {
          hostIssue = 'Could not verify host access on ' + node + '. Check your permissions and refresh.';
        }
      }
    }
    if (!valid()) return;
    note.innerHTML = hostIssue
      ? i('Server', 16) +
        '<span>' +
        esc(hostIssue) +
        '</span>' +
        (mapped && helpers.connectNode
          ? '<button type="button" class="thin" data-sv="connect">Connect host</button>'
          : '')
      : i('Info', 15) +
        '<span>Expand a container to see running systemd services.' +
        (owner ? ' Select Ports to check TCP and UDP bindings.' : ' Check the error log for failures.') +
        '</span>';
    if (hostIssue) {
      for (const row of list) row.data = { status: row.running ? 'unavailable' : 'stopped', services: [] };
    }
    const queue = hostIssue ? [] : list.slice().sort((a, b) => Number(b.id === focus) - Number(a.id === focus));
    async function worker() {
      while (queue.length && valid()) {
        const row = queue.shift();
        try {
          const result = await withSlot(() => (valid() ? request('/api/services', { node, vmid: row.id }) : null));
          if (!valid()) return;
          row.data = { ...result, services: Array.isArray(result?.services) ? result.services : [] };
          if (['ok', 'unsupported', 'stopped'].includes(row.data.status))
            row.running = row.data.status !== 'stopped';
        } catch {
          if (!valid()) return;
          row.data = { status: 'unavailable', services: [] };
        }
        checked++;
        if (row.portsOpen && expanded.has(row.id)) await loadPorts(row);
        // Keep the list stable while checking a large inventory.
        if (row.id === focus || checked % 3 === 0) render();
      }
    }
    await Promise.all([worker(), worker(), worker(), addresses]);
    if (!valid()) return;
    busy = false;
    setDisabled(refresh, '');
    list.sort((a, b) => group(a.data) - group(b.data) || order(a.data) - order(b.data) || a.id - b.id);
    updated = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    render();
    if (focus) reveal(focus);
  }
  board.revisit = (id, ports) => {
    if (id && (Number(id) !== focus || ports)) {
      const row = list.find((r) => r.id === Number(id));
      if (ports && row) row.portsOpen = true;
      reveal(id);
      if (ports && row) return Promise.all([work, loadPorts(row)]);
    }
    return work;
  };
  const filterChanged = () => {
    focus = 0;
    folded.clear();
    render();
  };
  search.oninput = filterChanged;
  filter.onchange = filterChanged;
  sort.onchange = filterChanged;
  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      if (valid()) helpers.toast?.('Copied to clipboard');
    } catch {
      if (!valid()) return;
      find('.sv-clipboard')?.remove();
      const field = document.createElement('textarea');
      field.className = 'sv-clipboard';
      field.readOnly = true;
      field.value = text;
      field.setAttribute('aria-label', 'Select and copy service information');
      find('.sv-shortcuts').after(field);
      field.focus();
      field.select();
      helpers.toast?.('Press Ctrl+C to copy the selection.');
    }
  }
  board.onclick = (e) => {
    const button =
      e.target.closest('button[data-sv]') || e.target.closest('.sv-summary')?.querySelector('[data-sv=expand]');
    if (!button || button.disabled || !valid()) return;
    focus = 0;
    const op = button.dataset.sv;
    if (op === 'unit' || op === 'port') return copy(button.querySelector('code').textContent);
    if (op === 'ip') return copy(button.dataset.ip);
    if (op === 'copy')
      return copy(
        [
          'Node\tID\tContainer\tUnit\tState',
          ...visible.flatMap((row) =>
            row.matches.map((s) => [node, row.id, row.name, s.name, s.state].join('\t')),
          ),
        ].join('\n'),
      );
    if (op === 'connect' && !busy)
      return helpers.connectNode(node, () => {
        if (valid()) work = load();
      });
    if (manage && ['system', 'startup'].includes(op)) return helpers.go(op, { node });
    if (op === 'issues') {
      filter.value = filter.value === 'unavailable' ? 'all' : 'unavailable';
      search.value = '';
      return filterChanged();
    }
    if (op === 'refresh') {
      work = load(true);
      return;
    }
    if (op === 'clear') {
      search.value = '';
      filter.value = 'all';
      filterChanged();
      return;
    }
    if (op === 'all') {
      const expand = !visible.every((g) => g.open);
      for (const row of visible) {
        expanded.delete(row.id);
        folded.delete(row.id);
        if (!expand) row.portsOpen = false;
        (expand ? expanded : folded).add(row.id);
      }
      render();
      return;
    }
    const id = Number(button.closest('[data-vmid]')?.dataset.vmid);
    const row = visible.find((r) => r.id === id);
    if (!row) return;
    if (op === 'ports' && canList(row)) {
      row.portsOpen = !(row.open && row.portsOpen);
      expanded.add(id);
      folded.delete(id);
      if (row.portsOpen && !row.listeners && !row.reading) return loadPorts(row);
      render(id, true);
      return;
    }
    if (op === 'refresh-ports' && canList(row)) return loadPorts(row, true);
    if (op === 'copy-ports' && canList(row) && row.listeners?.ports)
      return copy(
        [
          'Protocol\tPort\tBound address\tScope\tProcess',
          ...row.listeners.ports.map((p) =>
            [p.protocol.toUpperCase(), p.port, p.address, scopeOf(p.address), p.process || ''].join('\t'),
          ),
        ].join('\n'),
      );
    if (op === 'expand') {
      expanded.delete(id);
      folded.delete(id);
      (row.open ? folded : expanded).add(id);
      if (row.open) row.portsOpen = false;
      render(id);
    } else if (
      ['edit', 'details', 'files', 'console', 'errors', 'checkUpdates'].includes(op) &&
      canMachine(id, op)
    )
      openMachine(id, op);
  };
  work = load();
  return work;
}
