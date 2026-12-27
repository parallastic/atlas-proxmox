import { reveal } from './motion.js';
import { isOwner, canReadErrors, hasHostAccess, hostName, canUseSudo } from './access.js';
import { ask } from './dialogs.js';

const GiB = 1024 ** 3;
const now = () => Math.floor(Date.now() / 1000);
const stamp = (t) => (t ? new Date(t * 1000).toLocaleString() : '—');
const machine = (g) => (g.type === 'qemu' ? 'VM ' : 'LXC ') + g.vmid;
const name = (g) => g.name || machine(g);
const clip = (str, max) => (str.length > max ? str.slice(0, max) + '…' : str);
const formatLevel = (warning) => (warning ? 'Warning' : 'Error');
const severity = (warning) => (warning ? 'amber' : 'red');
const machineName = (g, h) =>
  `<button type="button" class="hr-name" data-detail="${g.vmid}">${h.i(g.type === 'qemu' ? 'Monitor' : 'Box', 17)}<span>${h.esc(name(g))}<small>${machine(g)} · ${h.esc(g.status)}</small></span></button>`;
const action = (act, html, attr = '') =>
  `<button type="button" class="thin" data-hr="${act}" ${attr}>${html}</button>`;

async function copy(text, h, where) {
  try {
    await navigator.clipboard.writeText(text);
    h.toast('Copied to clipboard');
  } catch {
    if (!where.isConnected) return;
    where.querySelector('.hr-copy')?.remove();
    const box = document.createElement('textarea');
    box.readOnly = true;
    box.className = 'hr-copy';
    box.setAttribute('aria-label', 'Select and copy text');
    box.value = text;
    where.prepend(box);
    box.focus();
    box.select();
    h.toast('Press Ctrl+C to copy the selected text.');
  }
}
export function showAddresses(el, g, h) {
  const { i, esc, request } = h;
  const panel = el.closest('#detail');
  const box = panel.querySelector('.machine-addresses');
  const running = g.status === 'running';
  el.innerHTML = `<div class="machine-ip"></div>${h.canMachine(g.vmid, 'ports') ? action('ports', i('Cable', 15) + 'Ports') : ''}`;
  const first = el.querySelector('.machine-ip');
  box.innerHTML = `<div class="machine-ip-head"><h3>IP addresses</h3>${running ? action('ips', i('RefreshCw', 14) + 'Refresh') : ''}</div><div class="hr-addresses"></div>`;
  const out = box.lastElementChild,
    button = box.querySelector('[data-hr=ips]');
  const cached = h
    .knownAddresses(g)
    .map((r) => ({
      name: r.iface,
      ip: r.address,
      source: r.source === 'configured' ? 'Configured' : 'Last seen',
    }));
  const copyButton = (ip, label) =>
    action(
      'copy',
      esc(ip) + i('Copy', 13),
      'data-ip="' + esc(ip) + '" title="' + esc(label) + ' · Copy IP address"',
    );
  function paint(rows, empty) {
    const key = (r) => (/^(eth\d|en|ens|net\d|bond\d)/.test(r.name) ? 0 : 2) + Number(r.ip.includes(':'));
    const sorted = rows.slice().sort((a, b) => key(a) - key(b));
    const r = sorted[0];
    first.innerHTML = r
      ? copyButton(r.ip, [r.name, r.source].filter(Boolean).join(' · ')) +
        (sorted.length > 1 ? action('more', '+' + (sorted.length - 1), 'title="All IP addresses"') : '')
      : action('more', i('Network', 14) + (running ? 'IP addresses' : 'Network'));
    out.innerHTML =
      sorted
        .map(
          ({ name, ip, source }) =>
            `<div><span>${esc(name)}<small>${esc(source || 'Reported')}</small></span>${copyButton(ip, name)}</div>`,
        )
        .join('') || esc(empty);
  }
  paint(cached, running ? 'No addresses loaded yet.' : 'No configured addresses in the current view.');
  async function load() {
    if (!button || button.disabled) return;
    button.disabled = true;
    if (!out.firstElementChild) out.textContent = 'Reading network interfaces…';
    try {
      const { addresses } = await request('/api/interfaces', h.target(g));
      if (el.isConnected) paint(addresses, 'No usable addresses reported.');
    } catch (err) {
      if (!el.isConnected) return;
      paint(cached, err.message);
      if (cached.length) out.prepend(document.createTextNode(err.message + ' Showing earlier readings.'));
    } finally {
      button.disabled = false;
      if (el.isConnected) reveal(box.closest('[hidden]') ? first : out);
    }
  }
  const click = (e) => {
    const b = e.target.closest('[data-hr]');
    if (!b) return;
    switch (b.dataset.hr) {
      case 'copy':
        return copy(b.dataset.ip, h, b.closest('.machine-ip') || out);
      case 'ports':
        return h.openMachine(g.vmid, 'ports');
      case 'more':
        return panel.querySelector('[data-section=links]').click();
      case 'ips':
        return load();
    }
  };
  box.onclick = el.onclick = click;
  if (!cached.length && running) load();
}
const metric = (icon, label, value, sub, color = 'fg', fraction) =>
  `<div class="card hr-stat"><div>${icon}${label}</div><strong class="hr-${color}">${value}</strong><small>${sub}</small>
   <span class="hr-stat-meter" aria-hidden="true" ${Number.isFinite(fraction) ? '' : 'hidden'}><b style="width:${Math.min(100, Math.max(0, (fraction || 0) * 100))}%;background:var(--${color === 'amber' ? 'orange' : color})"></b></span></div>`;
const find = (h, placeholder) =>
  `<label class="filter">${h.i('Search', 16)}<input type="search" autocomplete="off" placeholder="${placeholder}" aria-label="${placeholder}"></label>`;
const refresh = (h) => action('refresh', h.i('RefreshCw', 15) + 'Refresh');
const note = (h, msg) => `<div class="hr-note">${h.i('Info', 15)}<span>${msg}</span></div>`;
const empty = (msg) => `<div class="hr-empty">${msg}</div>`;
function overview(data, h) {
  const { i, bytes, esc } = h;
  const { root, machines, names, schedules, partial } = data;
  const available = root?.avail,
    used = root?.used;
  const pct =
    Number.isFinite(available) && Number.isFinite(used) && used + available > 0
      ? Math.ceil((100 * used) / (used + available))
      : null;
  const count = machines.filter((g) => g.backup).length,
    enabled = schedules?.filter((s) => s.enabled).length;
  const vms = machines.filter((g) => g.type === 'qemu');
  const agents = vms.filter((g) => g.access?.agent).length;
  return `<div class="hr-stats">
 ${metric(i('HardDrive', 17), 'Host root disk', pct === null ? 'Unknown' : pct + '% used', pct === null ? 'Capacity unavailable' : bytes(available) + ' available · ' + bytes(root.total) + ' total', pct >= 90 ? 'red' : pct >= 80 ? 'amber' : 'fg', pct === null ? null : pct / 100)}
 ${metric(i('Archive', 17), 'Backup found', count + ' / ' + machines.length, partial ? 'Some stores unavailable' : names.length ? 'Checked ' + esc(names.join(', ')) : 'No backup stores', count === machines.length && !partial ? 'green' : 'amber', names.length && !partial && machines.length ? count / machines.length : null)}
 ${metric(i('Clock', 17), 'Backup jobs', schedules ? enabled + ' enabled' : 'Unknown', schedules ? schedules.length + ' configured for this node' : 'Schedules unavailable', enabled ? 'fg' : 'amber', schedules ? enabled / (schedules.length || 1) : null)}
 ${metric(i('Monitor', 17), 'VM guest agent', agents + ' / ' + vms.length, 'Enabled in VM settings', 'fg', agents / vms.length)}
 </div>${pct >= 85 ? note(h, 'Low root disk space. Available space excludes reserved blocks. ' + action('space', 'Find large folders')) : ''}
 ${schedules?.length ? `<details class="card hr-jobs"><summary>Backup schedules · ${schedules.length}</summary>${schedules.map((s) => `<div class="hr-row"><strong>${esc(s.schedule) || 'Custom schedule'}</strong><span>${esc(s.scope)}</span><span>${esc(s.storage)}</span><span>${!s.enabled ? 'Disabled' : s.next ? 'Next ' + esc(stamp(s.next)) : 'Enabled'}</span></div>`).join('')}</details>` : ''}`;
}
const bootFields = {
  onboot: 'Start at boot',
  startupOrder: 'Order',
  startupDelay: 'Delay',
  shutdownTimeout: 'Stop timeout',
};
const valueLabel = (k, v) =>
  k === 'onboot'
    ? v
      ? 'On'
      : 'Off'
    : v == null
      ? k === 'startupOrder'
        ? 'Last'
        : 'Default'
      : String(v) + (k === 'startupOrder' ? '' : 's');
function startupView(root, h, data, reload, active) {
  const { i, esc, select, config } = h,
    node = h.currentNode();
  const items = data.machines.map((g) => {
    const boot = g.boot;
    const fixed = !boot
      ? 'Unavailable'
      : boot.ha
        ? 'HA managed'
        : !boot.parsed
          ? 'Custom settings'
          : config().protectedIds?.includes(+g.vmid)
            ? 'Protected'
            : boot.locked
              ? 'Locked'
              : !h.canMachine(g.vmid, 'edit') || !boot.digest
                ? 'Read only'
                : '';
    const saved = {
      onboot: !!boot?.on,
      startupOrder: boot?.parsed?.startupOrder ?? null,
      startupDelay: boot?.parsed?.startupDelay ?? null,
      shutdownTimeout: boot?.parsed?.shutdownTimeout ?? null,
    };
    return { g, fixed, saved, draft: { ...saved } };
  });
  const keyOf = ({ g, draft }) =>
    !g.boot
      ? 'unknown'
      : g.boot.ha
        ? 'ha'
        : !draft.onboot
          ? 'manual'
          : !g.boot.parsed
            ? 'custom'
            : (draft.startupOrder ?? 'last');
  const rank = (k) => ({ last: 1, manual: 2, ha: 3, custom: 4, unknown: 5 })[k] ?? 0;
  const compare = (a, b) =>
    rank(keyOf(a)) - rank(keyOf(b)) ||
    (a.draft.onboot && b.draft.onboot
      ? (a.draft.startupOrder ?? Infinity) - (b.draft.startupOrder ?? Infinity)
      : 0) ||
    a.g.vmid - b.g.vmid;
  const title = (k) =>
    ({
      last: 'Last · no order',
      manual: 'Manual start',
      unknown: 'Unavailable',
      ha: 'High availability',
      custom: 'Custom settings',
    })[k] ?? 'Priority ' + k;
  const changed = ({ saved, draft }) => Object.keys(bootFields).filter((k) => saved[k] !== draft[k]);
  const pending = () => items.filter((r) => changed(r).length);
  const byId = (id) => items.find((r) => r.g.vmid === Number(id));
  const editable = items.some((r) => !r.fixed);
  // A refresh can replace the entire report. Keep only the draft startup
  // fields in this signed-in tab, never restore them to a changed machine.
  const plans = h.startupDrafts;
  const stored = plans?.get(node);
  if (stored?.sending) {
    root.innerHTML = note(h, 'A save is in progress on this node. ' + action('reload', 'Check again'));
    root.querySelector('button').onclick = () => reload();
    return;
  }
  let stale = 0;
  for (const change of stored?.changes || []) {
    const r = byId(change.vmid);
    if (
      !r ||
      r.fixed ||
      r.g.type !== change.type ||
      change.digest !== r.g.boot.digest ||
      Object.keys(bootFields).some((k) => change.saved[k] !== r.saved[k])
    ) {
      stale++;
      continue;
    }
    r.draft = { ...change.draft };
  }
  root.innerHTML = `<section class="card hr-section hr-plan">
    <div class="panelhead"><div class="controls"><h2>Boot order</h2><span class="hr-host">${esc(node)}</span></div>
    <div class="controls">${find(h, 'Machine or ID')}${select('reportFilter', 'All machines', { auto: 'Start at boot', manual: 'Manual start', changed: 'Pending changes', ha: 'High availability', unknown: 'Unavailable' }, 'all')}${refresh(h)}</div></div>
    <div class="hr-counts"></div>
    ${stale ? note(h, '<span class="hr-amber">Skipped ' + stale + ' stale or unavailable draft' + (stale === 1 ? '' : 's') + '. Check the current settings before editing.</span>') : ''}
    ${note(h, 'Lower numbers start first. For ties, the lowest machine ID goes first. Blank priorities start last. Shutdown runs in reverse. High availability has its own rules.' + (editable ? ' Drag a machine by its handle or use the arrows. Delay sets how long to wait after it starts.' : ''))}
    <div class="hr-list hr-boot"></div></section>
    <div class="hr-apply card" hidden><span role="status"></span><div class="controls">${action('discard', 'Reset')}<button type="button" class="primary" data-hr="review">Review changes</button></div></div>`;
  const el = (s) => root.querySelector(s),
    input = el('input'),
    filter = el('select'),
    list = el('.hr-list'),
    bar = el('.hr-apply'),
    status = el('[role=status]');
  let busy = false,
    dragging;
  function summary() {
    const changedRows = pending();
    const n = changedRows.length;
    if (active() && !busy) {
      if (n)
        plans?.set(node, {
          changes: changedRows.map(({ g, saved, draft }) => ({
            vmid: g.vmid,
            type: g.type,
            digest: g.boot.digest,
            saved: { ...saved },
            draft: { ...draft },
          })),
        });
      else plans?.delete(node);
    }
    bar.hidden = !n;
    status.textContent = n + ' machine' + (n === 1 ? '' : 's') + ' changed · Unsaved draft for ' + node;
    const auto = items.filter((r) => rank(keyOf(r)) < 2);
    const delay = auto.reduce((n, r) => n + (r.draft.startupDelay ?? 0), 0);
    el('.hr-counts').innerHTML = [
      ['Start at boot', auto.length],
      ['Manual', items.filter((r) => keyOf(r) === 'manual').length],
      ['Priorities', new Set(auto.map(keyOf)).size],
      ['Configured delays', delay + 's'],
    ]
      .map(([label, count]) => `<span><b>${count}</b>${label}</span>`)
      .join('');
  }
  function draw(focus, key) {
    if (!active()) return;
    const q = input.value.toLowerCase().trim();
    const groups = new Map();
    for (const r of [...items].sort(compare)) {
      const { g, draft } = r,
        k = keyOf(r);
      if (![name(g), machine(g), g.vmid, title(k)].join(' ').toLowerCase().includes(q)) continue;
      if (
        !{
          all: true,
          auto: draft.onboot && !g.boot?.ha,
          manual: k === 'manual',
          ha: k === 'ha',
          changed: changed(r).length,
          unknown: k === 'unknown',
        }[filter.value]
      )
        continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    list.innerHTML =
      [...groups.entries()]
        .map(
          ([k, rows]) => `<section class="hr-priority" data-tier="${k}">
      <div class="hr-row hr-band"><strong>${title(k)} <span>${rows.length}</span></strong><span>At boot</span><span>Order</span><span>Delay (s)</span><span>Stop timeout (s)</span><span>Settings</span></div>
      ${rows.map(row).join('')}</section>`,
        )
        .join('') || empty('No matching machines.');
    summary();
    if (focus)
      list.querySelector(`[data-vmid="${focus}"] [data-boot="${key}"]`)?.focus({ preventScroll: false });
  }
  function row(r) {
    const { g, draft: d, fixed } = r;
    const control = (key, label, html, extra = '') =>
      `<button type="button" class="ib" data-boot="${key}" title="${label}" aria-label="${label} · ${esc(name(g))}" ${extra}>${html}</button>`;
    const field = (key) =>
      `<span data-label="${bootFields[key]}${key === 'startupOrder' ? '' : ' (s)'}">${fixed ? (!g.boot?.parsed ? '—' : valueLabel(key, d[key])) : `<input type="number" min="0" max="2147483647" step="1" inputmode="numeric" aria-label="${bootFields[key]} · ${esc(name(g))}" data-field="${key}" value="${d[key] ?? ''}" placeholder="${valueLabel(key, null)}"><span class="hr-print-value">${valueLabel(key, d[key])}</span>`}</span>`;
    const grip = control(
      'grip',
      'Drag to a priority or press ↑ / ↓',
      '<span aria-hidden="true">⠿</span>',
      'draggable="true"',
    );
    const controls =
      control('earlier', 'Earlier priority', i('ArrowUp', 14), d.startupOrder === 0 ? 'disabled' : '') +
      control('later', 'Later priority', i('ArrowDown', 14), d.startupOrder == null ? 'disabled' : '');
    const toggle = control(
      'toggle',
      d.onboot ? 'Disable automatic startup' : 'Enable automatic startup',
      d.onboot ? 'Auto' : 'Manual',
      'aria-pressed="' + d.onboot + '"',
    );
    return `<div class="hr-row${changed(r).length ? ' hr-dirty' : ''}" data-vmid="${g.vmid}">
      <div class="hr-identity">${fixed ? i('LockKeyhole', 15) : grip}${machineName(g, h)}${!fixed && d.onboot ? controls : ''}</div>
      <span data-label="At boot">${fixed ? `<span class="hr-readonly">${g.boot ? (d.onboot ? 'Auto' : 'Manual') : '—'}<small>${fixed}</small></span>` : toggle}</span>
      ${field('startupOrder')}${field('startupDelay')}${field('shutdownTimeout')}
      ${changed(r).length ? control('undo', 'Undo pending changes', i('RotateCw', 14) + 'Undo') : h.canMachine(g.vmid, 'edit') ? action('edit', i('SlidersHorizontal', 14) + 'Edit', 'data-id="' + g.vmid + '" aria-label="Edit ' + esc(name(g)) + '"') : '<span></span>'}
    </div>`;
  }
  function move(r, dir, focus) {
    if (!r || r.fixed || !r.draft.onboot || busy) return;
    const current = r.draft.startupOrder ?? Infinity;
    const ranks = items.filter((item) => typeof keyOf(item) === 'number').map(keyOf);
    const lower = ranks.filter((k) => k < current),
      higher = ranks.filter((k) => k > current);
    r.draft.startupOrder =
      dir < 0
        ? lower.length
          ? Math.max(...lower)
          : current === Infinity
            ? 1
            : Math.max(0, current - 1)
        : higher.length
          ? Math.min(...higher)
          : null;
    draw(r.g.vmid, focus);
  }
  const identify = (e) => byId(e.target.closest('[data-vmid]')?.dataset.vmid);
  list.onkeydown = (e) => {
    if (e.target.dataset.boot === 'grip' && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      move(identify(e), e.key === 'ArrowUp' ? -1 : 1, 'grip');
    }
    if (e.target.dataset.field && e.key === 'Enter') e.target.blur();
  };
  list.oninput = list.onchange = (e) => {
    const r = identify(e),
      key = e.target.dataset.field;
    if (!r || r.fixed || busy || !Object.hasOwn(bootFields, key)) return;
    if (!e.target.validity.valid) {
      if (e.type === 'input') return;
      e.target.value = r.saved[key] ?? '';
      h.toast('Invalid number. The saved value was restored.');
    }
    r.draft[key] = e.target.value === '' ? null : e.target.valueAsNumber;
    e.target.nextElementSibling.textContent = valueLabel(key, r.draft[key]);
    const line = e.target.closest('[data-vmid]');
    const dirty = !!changed(r).length;
    if (line.classList.toggle('hr-dirty', dirty) !== !!line.querySelector('[data-boot=undo]')) {
      const t = document.createElement('template');
      t.innerHTML = row(r);
      line.lastElementChild.replaceWith(t.content.firstElementChild.lastElementChild);
    }
    summary();
    // Keep focus and selection intact when tabbing between time fields.
    if (key === 'startupOrder' && e.type === 'change') {
      const source = e.target;
      // Let the browser transfer focus first, then restore the same field after reordering.
      setTimeout(() => {
        if (!active() || busy || !source.isConnected) return;
        const next = document.activeElement;
        const row = next?.closest('.hr-boot [data-vmid]');
        const field = next?.dataset.field;
        draw();
        if (row && field)
          list
            .querySelector(`[data-vmid="${row.dataset.vmid}"] [data-field="${field}"]`)
            ?.focus({ preventScroll: true });
      }, 0);
    }
  };
  input.oninput = filter.onchange = () => draw();
  list.ondragstart = (e) => {
    if (!e.target.closest('[data-boot=grip]') || busy) return;
    dragging = identify(e);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(dragging.g.vmid));
  };
  function clearDrop() {
    list.querySelector('.hr-drop')?.classList.remove('hr-drop');
  }
  list.ondragover = (e) => {
    if (!dragging || busy) return;
    const group = e.target.closest('[data-tier]');
    clearDrop();
    if (!group || !/^(?:manual|last|[0-9]+)$/.test(group.dataset.tier)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    group.classList.add('hr-drop');
  };
  list.ondragend = () => {
    dragging = null;
    clearDrop();
  };
  list.ondrop = (e) => {
    const to = e.target.closest('.hr-drop')?.dataset.tier;
    if (!to || !dragging || dragging.fixed || busy) return;
    e.preventDefault();
    dragging.draft.onboot = to !== 'manual';
    if (dragging.draft.onboot) dragging.draft.startupOrder = to === 'last' ? null : Number(to);
    const { vmid } = dragging.g;
    dragging = null;
    draw(vmid, 'grip');
  };
  async function review() {
    const plan = pending().sort(compare);
    if (list.querySelector('[data-field]:invalid'))
      return h.toast('Check the invalid time or order before saving.');
    if (!plan.length || busy) return;
    const lines = plan.map(
      (r) =>
        name(r.g) +
        ' · ' +
        machine(r.g) +
        '\n' +
        changed(r)
          .map((k) => bootFields[k] + ' ' + valueLabel(k, r.saved[k]) + ' → ' + valueLabel(k, r.draft[k]))
          .join('   '),
    );
    const yes = await ask(
      'Save on ' +
        node +
        '? ' +
        'Changes take effect at the next boot. Running machines stay up. Saves stop on the first error and earlier changes remain.' +
        '\n\n' +
        lines.join('\n\n'),
      { title: 'Review startup changes', confirmLabel: 'Save changes', cancelLabel: 'Keep editing' },
    );
    if (!yes || !active() || busy) return;
    busy = true;
    const sending = plans?.get(node);
    if (sending) sending.sending = true;
    function finish() {
      if (!sending || plans.get(node) !== sending) return;
      sending.sending = false;
      if (!sending.changes.length) plans.delete(node);
    }
    root.querySelectorAll('button,select,input').forEach((b) => (b.disabled = true));
    let saved = 0;
    for (const r of plan) {
      if (!active()) {
        finish();
        h.toast(
          node + ' · ' + saved + ' of ' + plan.length + ' startup changes saved. Reload Startup to verify.',
        );
        return;
      }
      const { g, draft } = r;
      status.textContent = 'Saving ' + name(g) + ' · ' + (saved + 1) + ' of ' + plan.length;
      try {
        {
          const changes = Object.fromEntries(changed(r).map((k) => [k, draft[k]]));
          const result = await h.request('/api/machine/save', {
            node,
            type: g.type,
            vmid: g.vmid,
            digest: g.boot.digest,
            changes,
          });
          if (!result?.ok) throw Error('Save was not confirmed. Check Proxmox before retrying.');
        }
        saved++;
        if (sending) sending.changes = sending.changes.filter((c) => c.vmid !== g.vmid);
        if (active()) {
          const row = list.querySelector('[data-vmid="' + g.vmid + '"]');
          row?.classList.remove('hr-dirty');
          row?.classList.add('hr-saved');
          const undo = row?.querySelector('[data-boot=undo]');
          if (undo) undo.textContent = 'Saved';
        }
      } catch (err) {
        finish();
        if (!active()) return;
        status.textContent =
          saved +
          ' of ' +
          plan.length +
          ' confirmed. Stopped at ' +
          name(g) +
          ' (' +
          g.vmid +
          '). ' +
          err.message;
        status.classList.add('hr-red');
        bar.querySelector('.controls').innerHTML = action('reload', 'Reload from ' + esc(node));
        return;
      }
    }
    finish();
    h.toast(node + ' · Startup saved for ' + saved + (saved === 1 ? ' machine' : ' machines'));
    if (active()) return reload();
  }
  root.onclick = async (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !active()) return;
    const act = b.dataset.hr,
      key = b.dataset.boot;
    if (act === 'reload') return reload();
    if (busy) return;
    if (act === 'review') return review();
    if (act === 'refresh' || act === 'discard') {
      if (
        pending().length &&
        !(await ask('Discard pending startup changes on ' + node + '?', { confirmLabel: 'Discard changes' }))
      )
        return;
      if (!active()) return;
      if (act === 'refresh') {
        plans?.delete(node);
        return reload();
      }
      for (const r of items) r.draft = { ...r.saved };
      return draw();
    }
    if (act === 'edit' || b.dataset.detail) {
      if (pending().length) return h.toast('Save or reset startup changes before opening machine settings.');
      return h.openMachine(b.dataset.id || b.dataset.detail, act === 'edit' ? 'edit' : 'details');
    }
    const r = identify(e);
    if (!r || r.fixed) return;
    if (key === 'toggle') {
      r.draft.onboot = !r.draft.onboot;
      draw(r.g.vmid, key);
    }
    if (key === 'undo') {
      r.draft = { ...r.saved };
      draw(r.g.vmid, 'toggle');
    }
    if (key === 'earlier' || key === 'later') move(r, key === 'earlier' ? -1 : 1, 'grip');
  };
  draw();
}
// Compact and Inspector share a single report, including its partial-read
// state. Changing layout or selection must never trigger a storage scan.
function backupViews(root, h, data, initial) {
  const { i, esc, bytes } = h;
  const chooser = root.querySelector('#backupView');
  const list = root.querySelector('.hr-list');
  const missing = data.partial || !data.names.length ? 'Unverified' : 'None found';
  let selected = initial?.selected ?? null;
  let visible = [];
  const inspector = root.querySelector('.hr-inspector');
  const layout = initial?.layout ?? h.backupLayout?.();
  chooser.value = ['table', 'compact', 'inspector'].includes(layout) ? layout : 'inspector';
  const resource = (g) =>
    h.guests?.().find((r) => r.node === h.currentNode() && r.type === g.type && Number(r.vmid) === g.vmid);
  function permitted(g, op) {
    return !!h.canMachine?.(g.vmid, op) && (!h.guests || !!resource(g));
  }
  function backup(g, full = false) {
    return permitted(g, 'backup')
      ? action(
          'backupNow',
          i('Archive', full ? 18 : 14) + (full ? 'Back up now' : 'Back up…'),
          'data-id="' + g.vmid + '" aria-label="Back up ' + esc(name(g)) + '"',
        )
      : '';
  }
  function renderSide(g) {
    const b = g.backup,
      r = resource(g);
    const row = (icon, key, value) => `<div><dt>${i(icon, 16)}${key}</dt><dd>${esc(value)}</dd></div>`;
    const usage = (icon, label, pct, value) => {
      if (!Number.isFinite(pct)) return '';
      const amount = Math.max(0, Math.min(100, Math.round(pct)));
      const color = amount >= 90 ? 'red' : amount >= 80 ? 'orange' : 'green';
      return `<div class="hr-gauge" title="${esc(value)}">${i(icon, 17)}<span>${label}</span><div><b style="width:${amount}%;background:var(--${color})"></b></div><strong>${amount}%</strong></div>`;
    };
    const gauges =
      r?.status === 'running'
        ? [
            usage(
              'Cpu',
              'CPU',
              Number.isFinite(r.cpu) ? r.cpu * 100 : NaN,
              r.maxcpu ? r.maxcpu + ' vCPU' : 'CPU',
            ),
            usage(
              'MemoryStick',
              'Memory',
              Number.isFinite(r.mem) && r.maxmem > 0 ? (100 * r.mem) / r.maxmem : NaN,
              bytes(r.mem) + ' / ' + bytes(r.maxmem),
            ),
            // A VM's allocated virtual disk is not its filesystem use.
            g.type === 'lxc' && Number.isFinite(r.disk) && r.maxdisk > 0
              ? usage(
                  'HardDrive',
                  'Root disk',
                  (100 * r.disk) / r.maxdisk,
                  bytes(r.disk) + ' / ' + bytes(r.maxdisk),
                )
              : '',
          ].join('')
        : '';
    const healthy = b && now() - b.time <= 604800;
    const label = b
      ? 'Latest backup · ' + h.age(b.time)
      : missing === 'Unverified'
        ? 'Backup status unverified'
        : 'No backup found';
    const jobs = data.schedules;
    const links = [
      ['console', 'openShell', 'SquareTerminal', 'Console'],
      ['files', 'openFiles', 'Folder', 'Files'],
      ['errors', 'openLogs', 'FileText', 'Logs'],
    ]
      .filter(([op]) => permitted(g, op))
      .map(([, key, icon, label]) => action(key, i(icon, 19) + label, 'data-id="' + g.vmid + '"'))
      .join('');
    return `<div class="hr-machine-head">${i(g.type === 'lxc' ? 'Box' : 'Monitor', 42)}
      <div><strong>${esc(name(g))}</strong><small><span class="${g.status === 'running' ? 'hr-green' : ''}">${esc(g.status)}</span> · ${machine(g)} · ${esc(h.currentNode())}</small></div>
      ${action('detail', i('Info', 17), 'title="Machine details" aria-label="Machine details" data-id="' + g.vmid + '"')}</div>
      <div class="hr-backup-result"><strong class="${healthy ? 'hr-green' : 'hr-amber'}">${i(healthy ? 'CircleCheck' : 'TriangleAlert', 18)}${esc(label)}</strong>
        <dl>${b ? row('Clock', 'Created', stamp(b.time)) + row('Database', 'Storage', b.store) + row('HardDrive', 'Size', bytes(b.size)) : row('Database', 'Checked stores', data.names.join(', ') || 'None available')}
          ${row('History', 'Node schedules', jobs ? (jobs.length ? jobs.filter((j) => j.enabled).length + ' of ' + jobs.length + ' enabled' : 'None configured') : 'Unavailable')}</dl>
        ${backup(g, true)}</div>
      ${gauges ? '<div class="hr-gauges">' + gauges + '</div>' : ''}
      ${links ? '<div class="hr-machine-actions">' + links + '</div>' : ''}`;
  }
  function inspect(g) {
    selected = g.vmid;
    list
      .querySelectorAll('[data-hr=inspect]')
      .forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.id === String(g.vmid))));
    inspector.innerHTML = renderSide(g);
  }
  function paint(rows) {
    const compact = chooser.value === 'compact';
    visible = rows;
    list.className = 'hr-list ' + (compact ? 'hr-compact' : 'hr-inspecting');
    if (!rows.length) {
      list.innerHTML = empty('No matching machines.');
      return;
    }
    const canSummarize = rows.every((g) => !g.backup);
    const body = rows
      .map((g) => {
        const b = g.backup;
        const status = canSummarize
          ? ''
          : `<span class="hr-last ${!b || now() - b.time > 604800 ? 'hr-amber' : 'hr-green'}" title="${b ? esc(stamp(b.time) + ' · ' + b.store + ' · ' + bytes(b.size)) : missing}">${b ? esc(h.age(b.time)) : missing}</span>`;
        const detail = compact ? `data-detail="${g.vmid}"` : `data-hr="inspect" data-id="${g.vmid}"`;
        return `<div class="hr-row" data-vmid="${g.vmid}"><button type="button" class="hr-name" ${detail} title="${esc(name(g) + ' · ' + g.status)}">${i(g.type === 'lxc' ? 'Box' : 'Monitor', 16)}<span>${esc(name(g))}</span><small>${machine(g)}</small>${status}${compact ? '' : i('ChevronRight', 14)}</button>${compact ? backup(g) || action('detail', 'Details', 'data-id="' + g.vmid + '"') : ''}</div>`;
      })
      .join('');
    list.innerHTML = `<div class="hr-list-summary">${rows.length} ${rows.length === 1 ? 'machine' : 'machines'}${canSummarize ? (missing === 'Unverified' ? ' · Backup status unverified' : ' · No matching backups on ' + esc(data.names.join(', '))) : ''}</div>
    <div class="${compact ? 'hr-pairs' : 'hr-machine-list'}">${body}</div>`;
    if (!compact) {
      inspect(rows.find((g) => g.vmid === selected) || rows[0]);
      const current = list.querySelector('[aria-pressed=true]');
      if (current)
        current.parentElement.parentElement.scrollTop = Math.max(0, current.parentElement.offsetTop - 40);
    }
  }
  return {
    chooser,
    paint,
    change(b) {
      const g = visible.find((g) => String(g.vmid) === b.dataset.id);
      if (!g) return;
      if (b.dataset.hr === 'inspect') inspect(g);
      else {
        const op = { backupNow: 'backup', openShell: 'console', openFiles: 'files', openLogs: 'errors' }[
          b.dataset.hr
        ];
        if (permitted(g, op)) h.openMachine(g.vmid, op);
      }
    },
    state: () => ({ layout: chooser.value, selected }),
  };
}

function machinesView(root, h, data, reload, initial) {
  const { i, esc, bytes, select } = h,
    all = data.machines;
  const filters = { missing: 'No visible backup', old: 'Over 7 days old', found: 'Backup found' };
  root.innerHTML = `${overview(data, h)}<div class="hr-backup-layout"><section class="card hr-section">
 <div class="panelhead"><div class="controls">${action('backup', 'Backups', 'aria-pressed="true"') + action('access', 'VM access', 'aria-pressed="false"')}</div>
 <div class="controls">${find(h, 'Machine or ID')}${select('reportFilter', 'All machines', filters, 'all')}<div class="select"><select id="backupView" aria-label="Backup layout"><option value="table">Table</option><option value="compact">Compact</option><option value="inspector">Inspector</option></select>${i('ChevronDown', 14)}</div>${refresh(h)}</div></div>
 <div class="hr-explain"></div><div class="hr-list"></div></section>
  <section hidden class="card hr-inspector" aria-label="Selected machine" aria-live="polite"></section></div>`;
  const input = root.querySelector('input'),
    filter = root.querySelector('select'),
    list = root.querySelector('.hr-list');
  const views = backupViews(root, h, data, initial);
  const inspector = root.querySelector('.hr-inspector');
  let access = !!initial?.access;
  if (initial) {
    input.value = initial.query;
    filter.value = initial.filter;
  }
  function draw() {
    views.chooser.parentElement.hidden = filter.parentElement.hidden = access;
    root.querySelector('[data-hr=backup]').setAttribute('aria-pressed', String(!access));
    root.querySelector('[data-hr=access]').setAttribute('aria-pressed', String(access));
    root.backupState = () => ({ ...views.state(), access, filter: filter.value, query: input.value });
    const text = input.value.trim().toLowerCase();
    const rows = all.filter((g) => {
      if (![name(g), machine(g), g.backup?.store].join(' ').toLowerCase().includes(text)) return false;
      if (access) return g.type === 'qemu';
      return Boolean(
        {
          all: true,
          missing: !g.backup,
          old: g.backup && now() - g.backup.time > 604800,
          found: g.backup,
        }[filter.value],
      );
    });
    const dual = !access && views.chooser.value === 'inspector' && rows.length > 0;
    root.querySelector('.hr-backup-layout').classList.toggle('hr-dual', dual);
    root
      .querySelector('.hr-stats')
      .classList.toggle('hr-show-meters', !access && views.chooser.value === 'compact');
    inspector.hidden = !dual;
    if (!dual) inspector.replaceChildren();
    const titles = access
      ? ['Virtual machine', 'Agent', 'VNC clipboard', 'File access', '']
      : ['Machine', 'Latest visible backup', 'Storage', 'Size', ''];
    root.querySelector('.hr-explain').innerHTML = note(
      h,
      access
        ? 'These are VM settings. File browsing requires a running QEMU agent and guest tools. Clipboard sync requires a compatible guest agent.'
        : (data.partial ? 'Some stores could not be checked. ' : '') +
            'Shows the latest backup for each machine ID on storage you can access. Restores haven’t been tested.',
    );
    if (!access && views.chooser.value !== 'table') return views.paint(rows);
    list.className = 'hr-list ' + (access ? 'hr-access' : 'hr-backup');
    list.innerHTML =
      `<div class="hr-row hr-columns">${titles.map((t) => '<span>' + t + '</span>').join('')}</div>` +
      (rows
        .map((g) => {
          const a = g.access,
            b = g.backup;
          const cell = (idx, html) => `<span data-label="${titles[idx]}">${html}</span>`;
          let content = '';
          if (access) {
            const ways = [];
            if (a?.direct) ways.push('SFTP');
            if (a?.agent && h.config().vmExplorerEnabled) ways.push('Browse VM');
            if (a?.agent && h.config().agentFilesEnabled && !h.config().vmExplorerEnabled)
              ways.push('By path');
            if (a?.emptyDrive && h.config().discsEnabled) ways.push('Data disc');
            content =
              cell(1, !a ? 'Unknown' : a.agent ? 'Enabled' : 'Off') +
              cell(2, !a ? 'Unknown' : a.clipboard ? 'Enabled' : 'Off') +
              cell(
                3,
                !a ? 'Unknown' : a.protected ? 'Protected' : esc(ways.join(' · ') || 'No method configured'),
              ) +
              action('detail', 'Details', 'data-id="' + g.vmid + '"');
          } else
            content =
              cell(
                1,
                b
                  ? `<time class="${now() - b.time > 604800 ? 'hr-amber' : ''}">${esc(stamp(b.time))}<small>${h.age(b.time)}</small></time>`
                  : `<span class="hr-amber">${data.partial || !data.names.length ? 'Unverified' : 'None found'}</span>`,
              ) +
              cell(2, esc(b?.store || '—')) +
              cell(3, b ? bytes(b.size) : '—') +
              action('detail', 'Details', 'data-id="' + g.vmid + '"');
          return `<div class="hr-row" data-vmid="${g.vmid}">${machineName(g, h)}${content}</div>`;
        })
        .join('') || empty('No matching machines.'));
  }
  input.oninput = filter.onchange = draw;
  views.chooser.onchange = () => {
    h.setBackupLayout?.(views.chooser.value);
    draw();
  };
  root.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (['inspect', 'backupNow', 'openShell', 'openFiles', 'openLogs'].includes(b.dataset.hr))
      return views.change(b);
    if (b.dataset.detail) return h.openMachine(b.dataset.detail, 'details');
    const act = b.dataset.hr;
    if (act === 'refresh') return reload();
    if (act === 'space') return h.examineSpace({ node: h.currentNode(), type: 'node' });
    if (['edit', 'detail'].includes(act))
      return h.openMachine(b.dataset.id, act === 'edit' ? 'edit' : 'details');
    if (!['backup', 'access'].includes(act)) return;
    access = act === 'access';

    draw();
  };
  draw();
}
const httpReason = {
  400: 'Invalid request',
  403: 'Access denied',
  404: 'Resource unavailable',
  409: 'State changed or resource busy',
  413: 'Transfer exceeds limit',
  422: 'Unsupported operation',
  429: 'Too many requests',
  500: 'Server error',
  502: 'Upstream operation failed',
  503: 'Service unavailable',
  504: 'Operation timed out',
  507: 'Insufficient storage',
};
function scopePicker(h, scope, id, base, includeVM = true) {
  const options = {};
  for (const g of h
    .guests()
    .filter(
      (g) =>
        !g.template &&
        g.node === h.currentNode() &&
        (includeVM || (g.type === 'lxc' && g.status === 'running')),
    )
    .sort((a, b) => a.vmid - b.vmid))
    options[g.vmid] = h.esc(machine(g) + ' · ' + name(g));
  return h.select(id, base, options, scope?.vmid ?? 'all');
}
const lookup = (h, id) => h.guests().find((g) => g.node === h.currentNode() && g.vmid === Number(id));

// The server permits one in-flight scan per report type. A fast node change
// waits only for that scan, skipping intervening views already closed.
// Docked and full-page errors share a queue and keep their own node targets.
const pendingReports = new WeakMap();
let nextLogPanel = 0;
async function readReport(h, page, target, active) {
  let scans = pendingReports.get(h.request);
  if (!scans) pendingReports.set(h.request, (scans = new Map()));
  const previous = scans.get(page);
  const work = async () => {
    if (previous) await previous.catch(() => {});
    if (active()) return h.request('/api/' + page, target);
  };
  const current = work();
  scans.set(page, current);
  try {
    return await current;
  } finally {
    if (scans.get(page) === current) scans.delete(page);
  }
}

export function clearConsoleErrors(el) {
  if (!el) return;
  el.reportToken = null;
  el.logMachine = null;
  el.openLogGroups = null;
  el.onclick = null;
  el.removeAttribute('aria-busy');
  el.replaceChildren();
}

export async function showConsoleErrors(el, h, g) {
  if (!el) return;
  const { esc, user } = h;
  const account = user();
  if (
    !g?.node ||
    !['lxc', 'qemu'].includes(g.type) ||
    !Number.isSafeInteger(+g.vmid) ||
    +g.vmid < 100 ||
    !canReadErrors(h, g)
  ) {
    clearConsoleErrors(el);
    return;
  }
  const scope = { node: g.node, type: g.type, vmid: Number(g.vmid) };
  const key = JSON.stringify([account, scope.node, scope.type, scope.vmid]);
  if (el.logMachine !== key) clearConsoleErrors(el);
  el.logMachine = key;
  const token = (el.reportToken = Symbol());
  const active = () => el.isConnected && el.reportToken === token && user() === account;
  // A failed recheck leaves the previous toolbar mounted, so its retry
  // handler belongs to the scope, rather than to the prior request.
  const reload = () =>
    el.isConnected && el.logMachine === key && user() === account && showConsoleErrors(el, h, g);
  el.classList.add('hr', 'hr-docked');
  el.setAttribute('aria-busy', 'true');
  const button = el.querySelector('[data-hr="refresh"]');
  const previous = el.querySelector('.hr-log-state');
  if (button && previous) {
    button.setAttribute('aria-disabled', 'true');
    previous.textContent = 'Checking for new errors…';
  } else {
    el.onclick = null;
    el.innerHTML =
      '<div class="hr-placeholder" role="status">Checking ' + esc(machine(scope)) + ' for errors…</div>';
  }
  try {
    const data = await readReport(h, 'errors', scope, active);
    if (!active()) return;
    errorsView(el, h, data, scope, reload, true);
  } catch (e) {
    if (!active()) return;
    if (previous) {
      previous.textContent = 'Showing earlier results. ' + e.message;
      return;
    }
    el.innerHTML = note(h, esc(machine(scope) + ' · ' + e.message) + ' ' + action('retry', 'Retry'));
    el.querySelector('button').onclick = reload;
  } finally {
    if (active()) {
      el.removeAttribute('aria-busy');
      button?.removeAttribute('aria-disabled');
    }
  }
}

function errorsView(root, h, data, scope, reload, docked = false) {
  const { i, esc, select, age } = h;
  const notices = [];
  const node = scope?.node || h.currentNode();
  const machineFor = (id) => h.guests().find((g) => g.node === node && g.vmid === Number(id));
  const title = scope
    ? [node, machine(scope), machineFor(scope.vmid)?.name].filter(Boolean).join(' · ')
    : node + ' · Host and tasks';
  const events = [];
  if (!data.tasks) notices.push('Proxmox task history unavailable.');
  for (const t of data.tasks || []) {
    if ((t.node && t.node !== node) || (scope && Number(scope.vmid) !== Number(t.id))) continue;
    const g = machineFor(t.id);
    events.push({
      time: t.endtime || t.starttime,
      warning: t.status.startsWith('WARN'),
      source: h.taskName(t) + (g ? ' · ' + name(g) + ' (' + g.vmid + ')' : t.id ? ' · ' + t.id : ''),
      message: t.status,
      group: 'task',
      task: t,
    });
  }
  if (!scope && !data.journal) notices.push('Host journal unavailable.');
  if (scope?.type === 'lxc' && !data.container)
    notices.push(
      'Can’t read the container journal. Check your host connection and make sure the container is running with systemd.',
    );
  for (const item of (!scope && data.journal) || []) events.push({ ...item, group: 'host' });
  for (const item of (scope?.type === 'lxc' && data.container) || []) events.push({ ...item, group: 'lxc' });
  for (const err of (!scope && data.atlas) || [])
    events.push({
      group: 'atlas',
      time: err.time,
      warning: err.status < 500,
      message: 'HTTP ' + err.status + ' · ' + (httpReason[err.status] || 'Request failed'),
      source: 'Atlas · ' + err.operation,
      count: err.count,
    });
  const sources = scope
    ? scope.type === 'lxc'
      ? { lxc: 'Container', task: 'Proxmox tasks' }
      : { task: 'Proxmox tasks' }
    : { host: 'Host journal', task: 'Proxmox tasks', atlas: 'Atlas · all nodes' };
  const labels = {
    host: 'Host journal',
    task: 'Proxmox task',
    lxc: 'Container journal',
    atlas: 'Atlas · all nodes',
  };
  const grouped = new Map();
  for (const row of events.sort((a, b) => b.time - a.time)) {
    const k = JSON.stringify([row.group, row.source, row.message, row.warning, row.task?.upid]);
    if (grouped.has(k)) {
      const prev = grouped.get(k);
      prev.count += row.count || 1;
      prev.times.push(row.time);
    } else grouped.set(k, { ...row, key: k, count: row.count || 1, times: [row.time] });
  }
  const rows = Array.from(grouped.values());
  if (docked && !root.logPrefix) {
    root.logPrefix = nextLogPanel ? 'consoleLog' + nextLogPanel : 'consoleLog';
    nextLogPanel++;
  }
  const prefix = docked ? root.logPrefix : 'log';
  const keep = docked && root.querySelector('.hr-log-state');
  // Keep the inputs and their keyboard focus in place on an in-pane refresh.
  if (!keep)
    root.innerHTML = `<section class="card hr-section">
 <div class="panelhead"><div><h2>${esc(title)}</h2><small class="hr-log-state" aria-live="polite"></small></div><div class="controls">${docked ? '' : isOwner(h) ? scopePicker(h, scope, 'logScope', 'Host and tasks') : scopePicker(h, scope, 'logScope', 'Choose a container', false)}${refresh(h)}</div></div>
 <div class="hr-toolbar">${find(h, docked ? 'Search logs' : 'Search errors or services')}${select(prefix + 'Severity', 'All levels', { error: 'Errors only', warning: 'Warnings only' }, 'all')}${select(prefix + 'Source', 'All sources', sources, 'all')}${select(prefix + 'Age', 'All loaded', { 3600: 'Last hour', 86400: 'Last 24 hours', 604800: 'Last 7 days' }, 'all')}${action('copyAll', i('Copy', 15) + 'Copy filtered')}</div>
 <div class="hr-log-notices"></div>
 <div class="hr-summary" role="status"></div><div class="hr-events"></div>
 ${note(h, scope ? (scope.type === 'lxc' ? 'Up to 120 journal entries and 100 tasks with warnings or errors. Repeated entries are grouped.' : 'Only Proxmox tasks appear here. Check logs inside the VM for operating system errors.') : 'Up to 200 journal entries and 100 tasks from this node. Atlas shows up to 100 failed requests across all nodes since restart.')}
 </section>`;
  const $ = (s) => root.querySelector(s),
    source = $('#' + prefix + 'Source'),
    severityFilter = $('#' + prefix + 'Severity'),
    ageFilter = $('#' + prefix + 'Age'),
    list = $('.hr-events'),
    query = $('input');
  if (keep) $('.panelhead h2').textContent = title;
  $('.hr-log-state').textContent = 'Checked ' + new Date().toLocaleTimeString();
  $('.hr-log-notices').innerHTML = notices.map((s) => note(h, s)).join('');
  let filtered = [];
  const expanded = keep ? root.openLogGroups?.() : null;
  if (docked)
    root.openLogGroups = () =>
      new Set([...list.querySelectorAll('.hr-event[open]')].map((el) => filtered[el.dataset.index]?.key));
  function describe(row) {
    const t = row.task;
    return [
      [stamp(row.time), formatLevel(row.warning), labels[row.group], row.group === 'atlas' ? '' : title]
        .filter(Boolean)
        .join(' · '),
      row.source + ' · ' + row.message,
      row.count > 1
        ? 'Occurrences: ' + row.count + (row.times.length > 1 ? ' · ' + row.times.map(stamp).join(', ') : '')
        : '',
      t ? 'Task ID: ' + t.upid + '\nStarted: ' + stamp(t.starttime) + '\nFinished: ' + stamp(t.endtime) : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  function draw(openGroups) {
    const text = query.value.toLowerCase().trim();
    const cutoff = ageFilter.value === 'all' ? 0 : now() - Number(ageFilter.value);
    filtered = rows
      .map((r) => {
        if (!cutoff || r.times.length < 2) return r;
        const times = r.times.filter((t) => t >= cutoff);
        return { ...r, times, count: r.group === 'atlas' ? r.count : times.length };
      })
      .filter(
        (r) =>
          (source.value === 'all' || source.value === r.group) &&
          (severityFilter.value === 'all' || r.warning === (severityFilter.value === 'warning')) &&
          (ageFilter.value === 'all' || now() - r.time <= Number(ageFilter.value)) &&
          (!text || describe(r).toLowerCase().includes(text)),
      );
    const errors = filtered.reduce((n, r) => n + (r.warning ? 0 : r.count), 0),
      warnings = filtered.reduce((n, r) => n + (r.warning ? r.count : 0), 0);
    $('.hr-summary').innerHTML =
      `<button type="button" data-hr="errorOnly" aria-pressed="${severityFilter.value === 'error'}"><b class="hr-red">${errors} errors</b></button><button type="button" data-hr="warningOnly" aria-pressed="${severityFilter.value === 'warning'}"><b class="hr-amber">${warnings} warnings</b></button><span>${filtered.length} groups · newest first</span>` +
      (text || [severityFilter, source, ageFilter].some((field) => field.value !== 'all')
        ? action('clearLogFilters', 'Clear filters')
        : '');
    $('[data-hr="copyAll"]').disabled = !filtered.length;
    list.innerHTML =
      filtered
        .map(
          (
            row,
            idx,
          ) => `<details class="hr-event" data-index="${idx}"${openGroups?.has(row.key) ? ' open' : ''}><summary>
 <span class="hr-${severity(row.warning)}">${i(row.warning ? 'TriangleAlert' : 'CircleAlert', 16)} ${formatLevel(row.warning)}</span>
 <span><strong>${esc(row.source)}</strong> <small>${esc(labels[row.group])}</small><span class="hr-brief">${esc(clip(row.message, 195))}</span></span>
 <span>${row.count > 1 ? '×' + row.count : ''}</span><time title="${esc(stamp(row.time))}">${age(row.time)}</time>${i('ChevronDown', 14)}</summary>
 <div class="hr-body"><pre>${esc(describe(row))}</pre><div class="controls">${action('copy', i('Copy', 14) + 'Copy details')}${row.task ? action('task', 'View task output') : ''}</div></div></details>`,
        )
        .join('') ||
      empty(
        notices.length ? 'No matching events in the available logs.' : 'No matching events in this sample.',
      );
  }
  query.oninput = severityFilter.onchange = source.onchange = ageFilter.onchange = () => draw();
  if (!docked) $('#logScope').onchange = (e) => reload(lookup(h, e.target.value) || null);
  root.onclick = (e) => {
    const btn = e.target.closest('[data-hr]');
    if (!btn) return;
    const row = filtered[btn.closest('[data-index]')?.dataset.index];
    switch (btn.dataset.hr) {
      case 'errorOnly':
      case 'warningOnly': {
        const level = btn.dataset.hr === 'errorOnly' ? 'error' : 'warning';
        severityFilter.value = severityFilter.value === level ? 'all' : level;
        return draw();
      }
      case 'clearLogFilters':
        query.value = '';
        severityFilter.value = source.value = ageFilter.value = 'all';
        return draw();
      case 'copyAll':
        return copy(filtered.map(describe).join('\n\n'), h, root);
      case 'copy':
        return copy(describe(row), h, btn.closest('.hr-body'));
      case 'task':
        return h.taskDetail(row.task);
      case 'refresh':
        if (btn.getAttribute('aria-disabled') !== 'true') return reload(scope);
    }
  };
  draw(expanded);
}
export async function showReport(el, page, h, scope, setScope, filters) {
  const { user, currentNode, esc } = h;
  const node = currentNode(),
    account = user();
  const token = (el.reportToken = Symbol());
  const active = () =>
    el.isConnected && el.reportToken === token && user() === account && currentNode() === node;
  const guest = page === 'errors' && scope?.node === node ? scope : null;
  const reload = (g = guest) => {
    if (!active()) return;
    if (page === 'errors') setScope(g);
    // Keep a user's filters when rechecking this report. A different target
    // starts clear so a previous machine's filter cannot hide its errors.
    const keep =
      page === 'errors' && g === guest && el.querySelector('input[type=search]')
        ? {
            text: el.querySelector('input[type=search]').value,
            choices: Array.from(el.querySelectorAll('select[id]:not(#logScope)'), (s) => [s.id, s.value]),
          }
        : null;
    return showReport(el, page, h, g, setScope, keep);
  };
  el.className = 'hr';
  if (!isOwner(h) && !(hasHostAccess(h) && ['updates', 'errors'].includes(page))) {
    el.textContent = 'This report requires administrator access.';
    return;
  }
  if (page === 'updates') return updatePage(el, h, active);
  el.onclick = null;
  // A scoped operator never requests the global node or Atlas logs.
  if (page === 'errors' && !canReadErrors(h, guest)) {
    el.innerHTML = `<section class="card hr-section"><div class="panelhead"><h2>Container errors</h2>${scopePicker(h, null, 'logScope', 'Choose a container', false)}</div>${note(h, 'Choose a running container to see its journal and recent tasks.')}</section>`;
    el.querySelector('#logScope').onchange = (e) => reload(lookup(h, e.target.value) || null);
    return;
  }
  el.innerHTML =
    '<div class="hr-placeholder" role="status">' +
    { startup: 'Reading boot order…', errors: 'Reading logs…', health: 'Checking storage and backups…' }[
      page
    ] +
    '</div>';
  try {
    const data = await readReport(h, page, guest ? h.target(guest) : { node }, active);
    if (!active()) return;
    if (page === 'errors') errorsView(el, h, data, guest, reload);
    else if (page === 'startup') startupView(el, h, data, reload, active);
    else machinesView(el, h, data, reload, el.backupState?.());
    if (filters) {
      for (const [id, value] of filters.choices) {
        const field = el.querySelector('#' + id);
        if (field && Array.from(field.options).some((o) => o.value === value)) field.value = value;
      }
      const query = el.querySelector('input[type=search]');
      if (query) {
        query.value = filters.text;
        query.oninput?.();
      }
    }
  } catch (e) {
    if (!active()) return;
    el.innerHTML = note(h, esc(e.message) + ' ' + action('retry', 'Retry'));
    el.querySelector('button').onclick = () => reload();
  }
}

export function showSpace(g, h) {
  const { esc, i, modal, overlay, bytes, request } = h;
  modal(
    'Folder sizes',
    `<div class="hr hr-space"><div class="sub">${esc(g.type === 'node' ? g.node + ' · Host' + (hostName(h) && hostName(h) !== 'root' ? ' · As ' + hostName(h) : '') : name(g) + ' · ' + machine(g) + ' · ' + g.node)}</div><section></section></div>`,
    'drawer',
  );
  const root = overlay.querySelector('.hr-space section');
  const seen = new Map();
  const active = () => root.isConnected && overlay.open;
  let wake;
  function open(path, force = false) {
    if (!active()) return;
    clearTimeout(wake);
    const parent = path.split('/').slice(0, -1).join('/') || '/';
    const bar = `<div class="hr-path">${action('up', i('ArrowUp', 15), 'title="Parent folder" aria-label="Parent folder" ' + (path === '/' ? 'disabled' : ''))}<code>${esc(path)}</code>${action('copy', i('Copy', 15), 'title="Copy path" aria-label="Copy path"')}</div>`;
    const key = (root.key = Symbol());
    const current = () => active() && root.key === key;
    root.innerHTML = bar + '<div data-progress></div><div data-results></div>';
    const progress = root.querySelector('[data-progress]'),
      results = root.querySelector('[data-results]');
    let items = [];
    root.onclick = (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.hr === 'up') return open(parent);
      if (b.dataset.hr === 'copy') return copy(path, h, root);
      if (b.dataset.hr === 'refresh') return open(path, true);
      const entry = items[b.dataset.slot];
      if (!entry) return;
      const target = (path === '/' ? '' : path) + '/' + entry.name;
      return entry.directory ? open(target) : copy(target, h, root);
    };
    function render(data) {
      const pending = (data.pending || []).map((name) => ({ name, directory: true, size: null }));
      const measured = data.items;
      const max = Number(data.total) || Math.max(...measured.map((x) => x.size), 1);
      const age = data.measuredAt ? new Date(data.measuredAt).toLocaleTimeString() : '';
      const header = data.waiting
        ? 'Waiting for another scan'
        : data.running
          ? 'Measuring…'
          : data.total === null
            ? 'Partial results'
            : (data.partial ? '≥ ' : '') + bytes(data.total);
      const hint = data.running
        ? data.waiting
          ? 'The scan will start automatically.'
          : (data.measured || 0) + ' items measured · ' + Math.floor((data.elapsed || 0) / 1000) + 's'
        : 'Largest items by allocated space' + (age ? ' · ' + esc(age) : '');
      progress.innerHTML =
        `<div class="panelhead"><div role="status"><strong>${header}</strong><small>${hint}</small></div>${data.running ? '' : refresh(h)}</div>` +
        (data.running
          ? ''
          : data.timedOut
            ? note(
                h,
                pending.length
                  ? 'Scan limit reached. Select a folder with no size to scan it separately.'
                  : 'Scan limit reached. Some items may be missing.',
              )
            : data.partial
              ? note(h, 'Incomplete scan. Some entries could not be measured.')
              : '');
      const next = measured.concat(pending);
      // Preserve the focused row during progress updates. Pending folders are
      // usable immediately, even when a large sibling takes the whole budget.
      const focused = results.contains(document.activeElement)
        ? items[document.activeElement.dataset.slot]?.name
        : null;
      const html =
        next
          .map((item, j) => {
            const meter =
              item.size === null
                ? ''
                : `<span class="meter"><b style="background:var(--blue);width:${Math.min(100, (item.size * 100) / max)}%"></b></span>`;
            const label = item.size === null ? (data.running ? 'Pending' : 'Unmeasured') : bytes(item.size);
            return `<button type="button" class="hr-item" data-slot="${j}" title="${item.directory ? 'Measure folder' : 'Copy file path'}">${i(item.directory ? 'Folder' : 'File', 16)}<span>${esc(item.name)}${meter}</span>${label}${i(item.directory ? 'ChevronRight' : 'Copy', 14)}</button>`;
          })
          .join('') ||
        (data.running
          ? '<div class="hr-placeholder">Reading folder entries…</div>'
          : empty('No measurable items.'));
      items = next;
      const display =
        html +
        note(
          h,
          'Open a folder to see what’s inside. Select a file to copy its path. Refresh rescans this folder and skips other mounts.',
        );
      if (display === results.last) return;
      results.innerHTML = results.last = display;
      if (focused)
        results
          .querySelector('[data-slot="' + items.findIndex((item) => item.name === focused) + '"]')
          ?.focus({ preventScroll: true });
    }
    const recent = seen.get(path);
    if (recent) {
      render(recent);
      if (!force && Date.now() - recent.received < 15000) return;
    }
    progress.innerHTML = '<div class="hr-placeholder" role="status">Reading folder entries…</div>';
    async function read(restart = false) {
      if (!current()) return;
      if (document.hidden) {
        wake = setTimeout(() => read(restart), 1000);
        return;
      }
      try {
        const data = await request('/api/space', {
          ...h.target(g),
          path,
          watch: true,
          ...(restart ? { refresh: true } : {}),
        });
        if (!current()) return;
        render(data);
        if (data.running) {
          wake = setTimeout(
            () => read(restart && data.waiting),
            data.waiting ? 900 : data.elapsed < 1000 ? 340 : 850,
          );
          return;
        }
        if (seen.size >= 16) seen.delete(seen.keys().next().value);
        seen.set(path, { ...data, received: Date.now() });
      } catch (error) {
        if (current()) progress.innerHTML = note(h, esc(error.message) + ' ' + refresh(h));
      }
    }
    void read(force);
  }
  open('/');
}

const lastUpdates = new Map();
export function clearUpdates(node) {
  if (node) lastUpdates.delete(node);
  else lastUpdates.clear();
}

function verification(r) {
  const list = [];
  if (!r.metadata || r.metadataState === 'missing')
    list.push('Can’t tell when APT last updated its lists. Check the package lists and the machine’s clock.');
  else if (r.metadataState === 'stale' || now() - r.metadata > 172800)
    list.push(
      'The APT index is ' +
        Math.max(48, Math.floor((now() - r.metadata) / 3600)) +
        ' hours old. Refresh package lists on this machine.',
    );
  if (now() - r.checked > 86400) list.push('Last checked over 24 hours ago. Select “Check now” to refresh.');
  if (r.issues?.length) list.push(...r.issues);
  if (!list.length && !r.verified)
    list.push('APT could not verify the local package versions. Check the machine’s package database.');
  return list;
}

// Compact, local-only probe reports stay in memory for this sign-in.
const reportStale = (r) =>
  !r.metadata ||
  r.metadataState !== 'fresh' ||
  now() - r.metadata > 172800 ||
  !r.checked ||
  now() - r.checked > 86400;
const reportIssue = (r) => !!r && (r.error || reportStale(r) || !r.verified || r.partial);
const sourceName = (s) => [s.origin, s.archive].filter(Boolean).join(' · ') || 'Unnamed repository';
function packageDetails(r) {
  const held = new Set(r.holds || []);
  const updates = new Map();
  const sources = new Map();
  const issues = new Map();
  for (const msg of r.issues || []) {
    const [pkg, description] = msg.split(' · ');
    if (description) issues.set(pkg, description);
  }
  for (const p of r.packages) {
    if (p.held) held.add(p.name);
    const repos = (r.provenance?.[p.name] || []).map((n) => r.sources?.[n]).filter(Boolean);
    // An older host helper only knows whether an issue was detected. It
    // cannot report repository details, so avoid inventing a source or trust.
    const trust = repos.some((s) => s.trusted) ? 'Trusted' : repos.length ? 'Untrusted' : 'Unknown';
    const note = [
      p.security ? 'Security' : '',
      p.held ? 'Held' : '',
      issues.has(p.name) || trust === 'Untrusted' ? 'Verify' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const source = repos.map(sourceName).join(', ');
    const entry = {
      name: p.name,
      security: !!p.security,
      held: !!p.held,
      verify: issues.has(p.name) || trust === 'Untrusted',
      update: true,
      source,
      trust,
      notes: note,
    };
    updates.set(p.name, { ...entry, cells: [p.name, p.installed, p.candidate, note || '—'] });
    sources.set(p.name, { ...entry, cells: [p.name, p.candidate, source || 'Not reported', trust] });
  }
  const installed = (r.inventory || []).map(([pkg, v]) => {
    const update = updates.get(pkg);
    const state = [
      held.has(pkg) ? 'Held' : '',
      update?.security ? 'Security' : '',
      update?.cells[2],
      issues.has(pkg) ? 'Verify' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    return {
      name: pkg,
      update: !!update,
      security: !!update?.security,
      held: held.has(pkg),
      verify: issues.has(pkg),
      cells: [pkg, v, state || '—'],
    };
  });
  const history = (r.history || []).map((p) => ({
    name: p.name,
    install: p.from === '<none>',
    cells: [p.name, p.from === '<none>' ? 'New install' : p.from, p.to, p.date],
  }));
  return { available: [...updates.values()], installed, history, sources: [...sources.values()] };
}

function updatePage(root, h, active) {
  const { i, esc, currentNode, target } = h;
  const node = currentNode(),
    includeContainers = canUseSudo(h);
  const machines = [
    { type: 'node', node },
    ...h
      .guests()
      .filter(
        (g) =>
          includeContainers && g.type === 'lxc' && g.node === node && !g.template && g.status === 'running',
      )
      .sort((a, b) => a.vmid - b.vmid),
  ];
  const label = (g) => (g.vmid ? name(g) + ' · ' + machine(g) : node + ' · Host');
  const key = (g) => JSON.stringify([h.user(), g.vmid || null, g.name]);
  const results = (g) => lastUpdates.get(node)?.get(key(g));
  const headings = {
    available: ['Package', 'Installed', 'Available', 'Notes'],
    installed: ['Package and architecture', 'Installed version', 'Candidate / status'],
    history: ['Package', 'Previous', 'Installed then', 'Machine time'],
    sources: ['Package', 'Candidate', 'APT source', 'Trust'],
  };
  const tabs = {
    available: 'Available',
    installed: 'Installed',
    history: 'Update history',
    sources: 'Sources',
  };
  const modes = Object.keys(tabs);
  const $ = (s) => root.querySelector(s);
  const picker = (id, title, options) =>
    `<div class="select"><select id="${id}" aria-label="${title}">${Object.entries(options)
      .map(([key, value]) => `<option value="${esc(key)}">${esc(value)}</option>`)
      .join('')}</select>${i('ChevronDown', 14)}</div>`;
  let pending = null,
    selected = 0,
    stop = false,
    mode = 'available',
    progress = '',
    shown = [],
    visible = [],
    report = null,
    rows = null,
    detailsKey = '',
    generation = 0;
  root.innerHTML = `<section class="card hr-section hr-plan hr-updates">
    <div class="panelhead">
     <div class="controls"><h2>Package updates</h2><span class="hr-host">${esc(node)}</span></div>
     <div class="controls">${action('stop', 'Stop after this machine', 'hidden')}${action('checkRemaining', 'Check unchecked')}<button type="button" data-hr="checkAll" class="primary">${i('RefreshCw', 15)}Check all</button></div>
    </div>
    <div class="hr-counts hr-coverage" aria-label="Filter machines by package status"></div>
    <div class="hr-summary hr-check-status" role="status"></div>
    <div class="hr-update-grid">
     <div class="hr-targets">
      <div class="hr-target-controls">${find(h, 'Machine or ID')}${picker('updateScope', 'Machine status', { all: 'All machines', updates: 'Updates found', security: 'Security updates', held: 'Held packages', verify: 'Needs verification', failed: 'Check failed', unchecked: 'Not checked' })}</div>
      <div class="hr-machines" aria-label="Machines">
       ${machines.map((g, idx) => `<button type="button" class="hr-check" data-machine="${idx}" data-check-id="${g.vmid || 0}">${i(g.vmid ? 'Box' : 'Server', 16)}<span>${esc(label(g))}<small></small></span></button>`).join('')}
       <div class="hr-empty" hidden>No matching machines.</div>
      </div>
     </div>
     <div class="hr-update-main">
      <div class="panelhead"><h2></h2><div class="controls">${action('inspect', 'Details')}${action('terminal', i('SquareTerminal', 15) + 'Console')}${action('checkOne', i('RefreshCw', 14) + 'Check now')}</div></div>
      <div class="hr-info"></div>
      <div class="hr-toolbar hr-pkg-tabs">${modes.map((tab) => action(tab, tabs[tab])).join('')}</div>
      <div class="hr-toolbar hr-pkg-filters">${find(h, 'Package, version or source')}<span class="hr-pkg-options"></span>${picker('updateSort', 'Sort packages', { default: 'Recommended', name: 'Name A–Z', reverse: 'Name Z–A' })}${action('copyPkgs', i('Copy', 14) + 'Copy filtered')}</div>
      <div class="hr-scroll"><div class="hr-versions" tabindex="0" aria-label="Package list"></div><input type="range" class="hr-jump" min="0" max="10000" value="0" aria-label="Scroll through packages" hidden></div>
      <details class="hr-commands"><summary>${i('SquareTerminal', 15)}Commands for <span></span></summary>
       <p>Atlas only copies these commands. Run them on the selected machine. Refreshing package lists requires root access and a network connection. Then select “Check now”.</p>
       ${[
         ['Refresh package lists', 'apt-get update'],
         ['Preview upgrades and removals', 'apt-get -s dist-upgrade'],
         ['Inspect source priorities', 'apt-cache policy'],
         ['Show held packages', 'apt-mark showhold'],
       ]
         .map(
           ([title, cmd]) =>
             `<div><span>${title}</span><code>${cmd}</code>${action('copyCommand', i('Copy', 15), 'aria-label="Copy ' + cmd + '"')}</div>`,
         )
         .join('')}
      </details>
     </div>
    </div>
   </section>`;
  const cards = [...root.querySelectorAll('.hr-check')],
    machineSearch = $('.hr-targets input'),
    scope = $('#updateScope'),
    search = $('.hr-pkg-filters input'),
    sort = $('#updateSort'),
    list = $('.hr-versions'),
    jump = $('.hr-jump');
  const button = (act) => $('[data-hr="' + act + '"]');
  const brief = (r) => {
    if (!r) return 'Not checked';
    if (r.error) return 'Check failed';
    if (reportIssue(r))
      return 'Needs verification' + (r.packageCount ? ' · ' + r.packageCount + ' found' : '');
    const security = r.packages.filter((p) => p.security).length;
    return r.packageCount + ' available' + (security ? ' · ' + security + ' security' : '');
  };
  const matches = (r, filter) => {
    if (filter === 'all') return true;
    if (filter === 'unchecked') return !r;
    if (filter === 'failed') return !!r?.error;
    if (filter === 'verify') return !!reportIssue(r);
    if (!r || r.error) return false;
    if (filter === 'updates') return r.packageCount > 0;
    if (filter === 'held') return !!r.holds?.length || r.packages.some((p) => p.held);
    return r.packages.some((p) => p.security);
  };
  function targets() {
    const reports = machines.map(results),
      checked = reports.filter((r) => r && !r.error).length;
    const machineQuery = machineSearch.value.toLowerCase().trim();
    visible = [];
    for (const [idx, g] of machines.entries()) {
      const b = cards[idx],
        r = reports[idx];
      b.hidden = !matches(r, scope.value) || !label(g).toLowerCase().includes(machineQuery);
      if (!b.hidden) visible.push(idx);
      b.setAttribute('aria-pressed', String(idx === selected));
      b.classList.toggle('hr-checking', idx === pending);
      const state = b.querySelector('small');
      state.className = r?.error
        ? 'hr-red'
        : reportIssue(r) || r?.packageCount
          ? 'hr-amber'
          : r
            ? 'hr-green'
            : '';
      state.textContent = idx === pending ? 'Checking…' : brief(r);
    }
    $('.hr-machines .hr-empty').hidden = !!visible.length;
    const totals = [
      ['all', 'Checked', checked + ' / ' + machines.length],
      ['updates', 'With updates'],
      ['security', 'Security updates'],
      ['held', 'With holds'],
      ['verify', 'Needs verification'],
    ];
    $('.hr-coverage').innerHTML = totals
      .map(
        ([id, text, count]) =>
          `<button type="button" data-scope="${id}" aria-pressed="${scope.value === id}"><b>${count ?? reports.filter((r) => matches(r, id)).length}</b>${text}</button>`,
      )
      .join('');
    $('.hr-check-status').textContent =
      progress ||
      (visible.length < cards.length ? 'Showing ' + visible.length + ' of ' + cards.length + ' · ' : '') +
        (includeContainers ? 'Host and running LXCs' : 'Host only') +
        ' · Local Debian and Ubuntu APT lists. No downloads or installations.';
    button('checkAll').disabled = pending != null || !visible.length;
    button('checkAll').lastChild.textContent =
      visible.length === machines.length ? 'Check all' : 'Check filtered';
    button('checkRemaining').hidden =
      pending != null || !visible.some((idx) => !reports[idx]) || !reports.some(Boolean);
    button('stop').hidden = pending == null;
    button('stop').disabled = stop;
    button('checkOne').disabled = pending != null;
  }
  function info(g, r) {
    $('.hr-update-main h2').textContent = label(g);
    $('.hr-commands summary span').textContent = label(g);
    button('inspect').hidden = !g.vmid;
    button('terminal').hidden = g.vmid ? !h.canMachine?.(g.vmid, 'console') : !h.canHostShell?.(node);
    const box = $('.hr-info');
    if (!r || r.error) {
      box.innerHTML = r?.error
        ? `<div class="hr-why"><strong>Check failed</strong><p>${esc(r.error)}</p>${h.go ? action('cluster', 'Check host connection') : ''}</div>`
        : note(
            h,
            selected === pending
              ? 'Comparing installed versions with APT lists…'
              : 'Use “Check now” to compare installed versions with this machine’s APT lists. “Check all” scans one machine at a time.',
          );
      return;
    }
    const review = reportIssue(r);
    const title =
      r.metadataState === 'missing'
        ? 'Package index missing'
        : r.packageCount
          ? r.packageCount + (review ? ' candidates in cached lists' : ' available')
          : review
            ? 'Update status uncertain'
            : 'No newer versions in local lists';
    const why = verification(r);
    if (r.packageCount > r.packages.length)
      why.push(
        'Showing ' +
          r.packages.length +
          ' of ' +
          r.packageCount +
          ' candidates. Check this machine directly for the rest.',
      );
    box.innerHTML = `<div class="hr-meta"><strong class="${review ? 'hr-amber' : r.packageCount ? '' : 'hr-green'}">${title}</strong><small>Checked ${esc(stamp(r.checked))} · ${r.metadataBasis === 'index' ? 'Newest package index' : 'Index estimate'} ${esc(stamp(r.metadata))}</small></div>
      ${why.length ? `<div class="hr-why"><strong>Needs verification</strong><ul>${why.map((msg) => '<li>' + esc(msg) + '</li>').join('')}</ul>${action('showCommands', 'View commands')}${action('copyIssues', 'Copy reasons')}</div>` : ''}`;
  }
  function syncScroll() {
    const span = list.scrollHeight - list.clientHeight;
    jump.hidden = span <= 1;
    jump.value = span > 0 ? Math.round((10000 * list.scrollTop) / span) : 0;
    jump.setAttribute('aria-valuetext', Math.round(jump.value / 100) + '%');
  }
  list.onscroll = syncScroll;
  jump.oninput = () => {
    list.scrollTop = (jump.value / 10000) * (list.scrollHeight - list.clientHeight);
    syncScroll();
  };
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(syncScroll).observe(list);
  function resetFilters() {
    const opts = {
      available: { all: 'All updates', security: 'Security', held: 'Held', verify: 'Needs verification' },
      installed: {
        all: 'All installed',
        update: 'Update found',
        held: 'Held',
        security: 'Security',
        verify: 'Needs verification',
      },
      history: { all: 'All changes', install: 'New installs', upgrade: 'Upgrades' },
      sources: { all: 'All sources', Trusted: 'Trusted', Untrusted: 'Untrusted', Unknown: 'Unknown' },
    }[mode];
    $('.hr-pkg-options').innerHTML = picker('packageFilter', 'Package filter', opts);
    $('#packageFilter').onchange = renderList;
    search.value = '';
    sort.value = 'default';
  }

  function renderList() {
    const version = ++generation;
    const all = rows?.[mode] || [];
    for (const tab of modes) {
      const tabButton = button(tab);
      tabButton.setAttribute('aria-pressed', String(mode === tab));
      tabButton.textContent = tabs[tab] + (rows && tab !== 'sources' ? ' · ' + rows[tab].length : '');
    }
    $('.hr-pkg-filters').hidden = !rows;
    list.classList.toggle('hr-installed', mode === 'installed');
    list.dataset.mode = mode;
    list.scrollTop = 0;
    shown = [];
    if (!rows) {
      list.replaceChildren();
      jump.hidden = true;
      return;
    }
    const query = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean),
      filter = $('#packageFilter').value;
    shown = all.filter((row) => {
      if (
        filter !== 'all' &&
        !(mode === 'sources' ? row.trust === filter : filter === 'upgrade' ? !row.install : row[filter])
      )
        return false;
      if (!query.length) return true;
      const text = (row.cells.join(' ') + ' ' + (row.source || '') + ' ' + (row.notes || '')).toLowerCase();
      return query.every((term) => text.includes(term));
    });
    if (sort.value !== 'default') {
      const direction = sort.value === 'reverse' ? -1 : 1;
      shown.sort((a, b) => direction * a.name.localeCompare(b.name));
    }
    button('copyPkgs').disabled = !shown.length;
    const labels = headings[mode];
    let caption =
      shown.length +
      ' of ' +
      all.length +
      ' ' +
      {
        installed: 'installed packages',
        available: 'candidates',
        history: 'recorded changes',
        sources: 'candidates',
      }[mode] +
      '. ';
    if (mode === 'history')
      caption +=
        'Times use the machine’s clock. A dpkg log entry alone doesn’t confirm success.' +
        (report.historyTruncated ? ' Only the latest entries are shown.' : '');
    if (mode === 'installed' && report.installedCount > all.length)
      caption += 'Missing ' + (report.installedCount - all.length) + ' unreadable entries.';
    if (mode === 'available' && report.packageCount > all.length)
      caption += 'Only ' + all.length + ' of ' + report.packageCount + ' returned.';
    if (mode === 'sources')
      caption +=
        report.metadataBasis !== 'index'
          ? 'Source details are unavailable from this host. Run apt-cache policy on the machine to check them.'
          : 'Source trust comes from APT. Even trusted package lists can be out of date.';
    const emptyText = all.length
      ? 'No matches. Clear the search or change the filter.'
      : mode === 'history'
        ? report.historyAvailable
          ? 'No recent installations or upgrades.'
          : 'The dpkg log is unavailable.'
        : mode === 'installed'
          ? 'Couldn’t read the list of installed packages.'
          : reportIssue(report)
            ? 'No newer versions appeared in the local lists. Check that the lists are up to date.'
            : 'No newer versions in the local lists.';
    list.innerHTML =
      `<div class="hr-result-count">${esc(caption)}</div><div class="hr-row hr-columns">${labels.map((label) => '<span>' + label + '</span>').join('')}</div>` +
      (shown.length ? '' : empty(emptyText));
    // Keep the full inventory searchable and copyable immediately. Spread very
    // large DOM insertions over frames, cancelling if the target or filter changes.
    const batch = shown.length > 4000 ? 500 : 4000;
    function append(start) {
      if (generation !== version || !active()) return;
      const end = Math.min(start + batch, shown.length);
      const html = shown
        .slice(start, end)
        .map((row, index) => {
          const tone = row.verify || row.trust === 'Untrusted' ? 'hr-red' : row.security ? 'hr-amber' : '';
          const cells = row.cells.map((value, j) => {
            const markup =
              j === 0 && mode !== 'installed'
                ? `<button type="button" title="Inspect package" class="hr-package" data-package="${start + index}">${esc(value)}</button>`
                : esc(value);
            return `<span data-label="${labels[j]}" class="${j === row.cells.length - 1 ? tone : ''}">${markup}</span>`;
          });
          return `<div class="hr-row">${cells.join('')}</div>`;
        })
        .join('');
      list.insertAdjacentHTML('beforeend', html);
      syncScroll();
      if (end < shown.length) requestAnimationFrame(() => append(end));
    }
    append(0);
  }
  function draw() {
    if (!active()) return;
    targets();
    const g = machines[selected],
      r = results(g);
    info(g, r);
    // Progress on another machine must not rebuild a large, scrolled list.
    if (detailsKey === key(g) && report === r) return;
    detailsKey = key(g);
    report = r;
    rows = r && !r.error ? packageDetails(r) : null;
    renderList();
  }
  async function run(indices) {
    if (pending !== null) return;
    stop = false;
    if (!lastUpdates.has(node)) lastUpdates.set(node, new Map());
    const cache = lastUpdates.get(node);
    let step = 0;
    for (const idx of indices) {
      if (stop || !active()) break;
      const g = machines[idx];
      pending = idx;
      progress = `Checking ${label(g)} · ${++step} of ${indices.length}`;
      draw();
      let data;
      try {
        data = await readReport(h, 'updates', target(g), active);
      } catch (e) {
        data = { error: e.message || 'This check did not complete.' };
      }
      if (!active()) return;
      if (lastUpdates.get(node) !== cache) break;
      cache.set(key(g), data);
    }
    pending = null;
    progress = '';
    draw();
  }
  function choose(idx) {
    selected = idx;
    resetFilters();
    detailsKey = '';
    if (!results(machines[idx]) && pending === null) return run([idx]);
    draw();
  }
  function narrow() {
    targets();
    if (visible.length && !visible.includes(selected)) {
      selected = visible[0];
      detailsKey = '';
      resetFilters();
      draw();
    }
  }
  search.oninput = sort.onchange = renderList;
  machineSearch.oninput = scope.onchange = narrow;
  root.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !active()) return;
    if (b.dataset.machine != null) return choose(Number(b.dataset.machine));
    if (b.dataset.scope) {
      scope.value = b.dataset.scope;
      machineSearch.value = '';
      return narrow();
    }
    if (b.dataset.package != null) {
      const row = shown[Number(b.dataset.package)];
      if (!row) return;
      // Jump directly between a candidate and the source details for it.
      mode = mode === 'available' ? 'sources' : 'installed';
      resetFilters();
      search.value = row.name;
      return renderList();
    }
    const a = b.dataset.hr,
      g = machines[selected];
    if (a === 'checkAll') return run([...visible]);
    if (a === 'checkRemaining') return run(visible.filter((idx) => !results(machines[idx])));
    if (a === 'checkOne') return run([selected]);
    if (a === 'stop') {
      stop = true;
      progress = 'Stopping after this machine…';
      return targets();
    }
    if (a === 'inspect') return h.showGuest(g);
    if (a === 'terminal') return g.vmid ? h.openMachine(g.vmid, 'console') : h.hostShell(node);
    if (a === 'cluster')
      return h.connectNode && h.config?.().configuredNodes?.includes(node)
        ? h.connectNode(node)
        : h.go('cluster', { node });
    if (a === 'showCommands') {
      const el = $('.hr-commands');
      el.open = true;
      el.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (a === 'copyCommand')
      return copy(b.parentElement.querySelector('code').textContent, h, b.parentElement);
    if (a === 'copyIssues')
      return copy(
        label(g) +
          ' · ' +
          stamp(report.checked) +
          '\n' +
          [...$('.hr-why').querySelectorAll('li')].map((el) => el.textContent).join('\n'),
        h,
        root,
      );
    if (modes.includes(a)) {
      mode = a;
      resetFilters();
      if (!results(g) && pending == null) return run([selected]);
      return renderList();
    }
    if (a === 'copyPkgs' && rows) {
      const details = reportIssue(report) ? ' (unverified)\n' + verification(report).join('\n') : '';
      return copy(
        node +
          ' · ' +
          label(g) +
          ' · ' +
          tabs[mode] +
          ' · ' +
          stamp(report.checked) +
          ' · Index ' +
          stamp(report.metadata) +
          details +
          '\n' +
          headings[mode].join('\t') +
          '\n' +
          shown.map((row) => row.cells.join('\t')).join('\n'),
        h,
        root,
      );
    }
  };
  resetFilters();
  draw();
}
