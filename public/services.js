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

export async function showServices(el, helpers, focusId = null) {
  if (!el) return;
  const { i, esc, guests, currentNode, user, request, canMachine, openMachine } = helpers;
  const account = user(),
    node = currentNode();
  const mapped = helpers.config?.()?.configuredNodes?.includes(node) ?? true;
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
    helpers.hostRevision?.(node),
    list.map((g) => {
      const s = g.machine.machineSettings;
      return [g.id, g.name, g.running, s?.onboot, s?.startupOrder, s?.startupDelay, s?.shutdownTimeout];
    }),
  ]);
  const existing = el.querySelector('.sv-board');
  if (existing?.snapshotKey === key) return existing.revisit(focusId);
  if (!list.length) {
    el.innerHTML = `<div class="card empty">No containers on this node.<div class="controls">${nodeActions}</div></div>`;
    el.querySelectorAll('[data-sv]').forEach((b) => (b.onclick = () => helpers.go(b.dataset.sv, { node })));
    return;
  }
  el.innerHTML = `<section class="card sv-board" aria-label="Container services">
    <div class="panelhead"><div><h2>Container services <span class="sv-host">${esc(node)}</span></h2><small class="sv-progress" role="status"></small></div>
      <div class="controls">
        <label class="filter">${i('Search', 16)}<input type="search" autocomplete="off" aria-label="Search names, IDs and services" placeholder="Container or service"></label>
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
  const valid = () => board.isConnected && account === user() && node === currentNode();
  const expanded = new Set(),
    folded = new Set();
  let visible = [],
    busy = false,
    checked = 0,
    hostIssue = '',
    focus = Number(focusId),
    updated = '',
    work;
  if (focus) expanded.add(focus);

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
       ${canMachine(row.id, 'errors') ? '<button type="button" class="thin" data-sv="errors">' + i('TriangleAlert', 15) + 'Container errors</button>' : ''}
       ${row.running && canMachine(row.id, 'checkUpdates') ? '<button type="button" class="thin" data-sv="checkUpdates">' + i('ArrowDownToLine', 15) + 'Package updates</button>' : ''}
       ${!hostIssue && mapped && row.running && helpers.connectNode && status === 'unavailable' ? '<button type="button" class="thin" data-sv="connect">Host connection</button>' : ''}
     </div>`;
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
  function render() {
    if (!valid()) return;
    const q = search.value.trim().toLowerCase();
    const total = list.reduce((n, g) => n + (g.data?.services?.length || 0), 0);
    const auto = list.filter((g) => g.data?.onboot === true).length;
    const unavailable = list.filter((g) => ['unsupported', 'unavailable'].includes(g.data?.status)).length;
    const issues = find('[data-sv=issues]');
    issues.hidden = !unavailable;
    issues.textContent = unavailable + ' unavailable';
    issues.setAttribute('aria-pressed', String(filter.value === 'unavailable'));
    const previous = body.contains(document.activeElement) && document.activeElement;
    visible = [];
    for (const row of list) {
      if (!accepted(row)) continue;
      const items = row.data?.services || [];
      const own = !q || (row.name + ' ' + row.id).toLowerCase().includes(q);
      row.matches = own ? items : items.filter((s) => (s.name + ' ' + s.description).toLowerCase().includes(q));
      if (!own && !row.matches.length) continue;
      row.open = expanded.has(row.id) || (!own && !folded.has(row.id));
      visible.push(row);
    }
    if (sort.value === 'name') visible.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
    if (sort.value === 'count') visible.sort((a, b) => b.matches.length - a.matches.length || a.id - b.id);
    if (sort.value === 'id') visible.sort((a, b) => a.id - b.id);
    find('[data-sv=copy]').disabled = busy || !visible.some((row) => row.matches.length);
    const allOpen = visible.length && visible.every((g) => g.open);
    toggle.textContent = allOpen ? 'Collapse all' : 'Expand all';
    toggle.disabled = !visible.length;
    const progress = hostIssue
      ? 'Service check unavailable'
      : busy
        ? 'Checking ' + checked + ' of ' + list.length
        : auto + ' at boot · ' + total + (total === 1 ? ' service' : ' services') + ' · ' + updated;
    const count = visible.length === list.length ? list.length : visible.length + ' of ' + list.length;
    find('.sv-progress').textContent =
      count + (list.length === 1 ? ' container · ' : ' containers · ') + progress;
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
          return `<article class="sv-item${open ? ' sv-open' : ''}" data-vmid="${id}">
        <div class="sv-line">
          <button class="sv-summary" type="button" data-sv="expand" aria-expanded="${open}" aria-controls="sv-panel-${id}">
            <span class="sv-boot ${data?.onboot ? 'sv-auto' : ''}">${i('ChevronRight', 15)}<span>${boot}</span></span>
            <span class="sv-machine"><strong>${esc(row.name)}</strong><small>LXC ${id} · <span class="${running ? 'sv-live' : ''}">${hint}</span></small></span>
            <span class="sv-duration"><small>Start delay</small>${data?.onboot ? duration(data.up) : '—'}</span>
            <span class="sv-duration"><small>Stop timeout</small>${data?.onboot ? duration(data.down) : '—'}</span>
            <span class="sv-total">${services}</span>
          </button>
          <div class="sv-actions" role="group" aria-label="${esc(row.name)} controls">
            ${button(id, 'details', 'Info', 'Open details')}
            ${button(id, 'console', 'SquareTerminal', 'Open console')}
            ${button(id, 'files', 'FolderOpen', 'Open files')}
            ${button(id, 'errors', 'TriangleAlert', 'View container errors')}
            ${button(id, 'edit', 'Settings', 'Edit settings')}
          </div>
        </div>
        <div class="sv-expanded" id="sv-panel-${id}" ${open ? '' : 'hidden'}>${open ? panel(row) : ''}</div>
      </article>`;
        })
        .join('') ||
      `<div class="empty">${busy ? 'Checking remaining containers…' : 'No matches.'}<button type="button" class="textbtn" data-sv="clear">Clear filters</button></div>`;
    if (previous) {
      const id = previous.closest('[data-vmid]')?.dataset.vmid;
      if (id)
        body
          .querySelector(`[data-vmid="${id}"] [data-sv="${previous.dataset.sv}"]`)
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
  async function load() {
    if (busy || !valid()) return;
    checked = 0;
    busy = refresh.disabled = true;
    hostIssue = '';
    for (const row of list) row.data = null;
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
        '<span>Expand a container to see its running systemd services. Check the error log for failures.</span>';
    if (hostIssue) {
      for (const row of list) row.data = { status: row.running ? 'unavailable' : 'stopped', services: [] };
    }
    const queue = hostIssue
      ? []
      : list.slice().sort((a, b) => Number(b.id === focus) - Number(a.id === focus));
    async function worker() {
      while (queue.length && valid()) {
        const row = queue.shift();
        try {
          const result = await withSlot(() =>
            valid() ? request('/api/services', { node, vmid: row.id }) : null,
          );
          if (!valid()) return;
          row.data = { ...result, services: Array.isArray(result?.services) ? result.services : [] };
          if (['ok', 'unsupported', 'stopped'].includes(row.data.status))
            row.running = row.data.status !== 'stopped';
        } catch {
          if (!valid()) return;
          row.data = { status: 'unavailable', services: [] };
        }
        checked++;
        // Keep the list stable while checking a large inventory.
        if (row.id === focus || checked % 3 === 0) render();
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    if (!valid()) return;
    busy = refresh.disabled = false;
    list.sort((a, b) => group(a.data) - group(b.data) || order(a.data) - order(b.data) || a.id - b.id);
    updated = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    render();
    if (focus) reveal(focus);
  }
  board.revisit = (id) => {
    if (id && Number(id) !== focus) reveal(id);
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
    const button = e.target.closest('button[data-sv]');
    if (!button || button.disabled || !valid()) return;
    focus = 0;
    const op = button.dataset.sv;
    if (op === 'unit') return copy(button.querySelector('code').textContent);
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
      work = load();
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
        (expand ? expanded : folded).add(row.id);
      }
      render();
      return;
    }
    const id = Number(button.closest('[data-vmid]')?.dataset.vmid);
    const row = visible.find((r) => r.id === id);
    if (!row) return;
    if (op === 'expand') {
      expanded.delete(id);
      folded.delete(id);
      (row.open ? folded : expanded).add(id);
      render();
    } else if (
      ['edit', 'details', 'files', 'console', 'errors', 'checkUpdates'].includes(op) &&
      canMachine(id, op)
    )
      openMachine(id, op);
  };
  work = load();
  return work;
}
