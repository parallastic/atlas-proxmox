import { isOwner, canReadErrors, hasHostAccess, hostName, canUseSudo } from './access.js';
import { ask } from './dialogs.js';
import { sampleMachineSettings } from './machine.js';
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
function samples(page, h, scope) {
  const machines = h
    .guests()
    .filter((g) => g.node === h.currentNode() && !g.template)
    .map((g) => ({ ...g }));
  if (page === 'startup')
    return {
      machines: machines.map((g) => ({
        ...g,
        boot: {
          on: g.machineSettings?.onboot ?? g.status === 'running',
          parsed: sampleMachineSettings(g, h.bytes).values,
        },
      })),
    };
  if (page === 'health') {
    for (const g of machines) {
      if ([101, 103].includes(g.vmid))
        g.backup = {
          store: 'local',
          time: now() - (g.vmid === 101 ? 5 : 6) * 86400,
          size: (g.vmid === 101 ? 13.4 : 0.56) * GiB,
        };
      if (g.type === 'qemu')
        g.access = {
          agent: g.vmid !== 115,
          clipboard: g.vmid === 109,
          direct: false,
          emptyDrive: g.vmid === 101,
          serial: g.vmid === 102,
        };
    }
    return {
      machines,
      root: { used: 57 * GiB, total: 112 * GiB, avail: 55 * GiB },
      names: ['local'],
      schedules: [{ scope: '101,103', storage: 'local', enabled: true, schedule: 'Sun 02:00' }],
    };
  }
  const record = {
    id: String(scope?.vmid || 108),
    node: h.currentNode(),
    user: 'admin@pve',
    type: 'vzdump',
    status: 'WARNINGS: 1',
    starttime: now() - 28344,
    endtime: now() - 28202,
    upid: 'Demo backup task',
  };
  const line = {
    source: 'systemd',
    message: 'A scheduled service could not start. See the service journal for details.',
    time: now() - 318,
    warning: false,
  };
  return {
    tasks: [record],
    atlas: [],
    journal: scope
      ? []
      : [
          line,
          { ...line, time: now() - 400 },
          {
            ...line,
            source: 'kernel',
            message: 'Storage response exceeded the expected time.',
            time: now() - 950,
            warning: true,
          },
        ],
    container: scope?.type === 'lxc' ? [line] : [],
  };
}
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
  const { i, esc, request, demo } = h;
  el.innerHTML = `<div class="controls">${g.status === 'running' ? action('ips', i('Network', 15) + 'IP addresses') : ''}${action('errors', i('TriangleAlert', 15) + 'Error logs')}${g.type === 'lxc' && g.status === 'running' ? action('space', i('HardDrive', 15) + 'Folder sizes') : ''}</div><div class="hr-addresses"></div>`;
  const out = el.lastElementChild;
  el.onclick = async (e) => {
    const btn = e.target.closest('[data-hr]');
    if (!btn) return;
    const act = btn.dataset.hr;
    if (act === 'errors') return h.openErrors(g);
    if (act === 'space') return h.examineSpace(g);
    if (act === 'copy') return copy(btn.dataset.ip, h, out);
    btn.disabled = true;
    out.textContent = 'Reading network interfaces…';
    try {
      const { addresses } = demo
        ? { addresses: [{ name: 'eth0', ip: '192.0.2.' + g.vmid }] }
        : await request('/api/interfaces', h.target(g));
      if (el.isConnected)
        out.innerHTML =
          addresses
            .map(
              ({ ip, name }) =>
                `<div>${esc(name)} ${action('copy', esc(ip) + i('Copy', 14), 'data-ip="' + esc(ip) + '" title="Copy address"')}</div>`,
            )
            .join('') || 'No usable IP addresses reported.';
    } catch (err) {
      out.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
}
const metric = (icon, label, value, sub, color = 'fg') =>
  `<div class="card hr-stat"><div>${icon}${label}</div><strong class="hr-${color}">${value}</strong><small>${sub}</small></div>`;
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
  return `<div class="hr-stats">
 ${metric(i('HardDrive', 17), 'Host root disk', pct === null ? 'Unknown' : pct + '% used', pct === null ? 'Capacity unavailable' : bytes(available) + ' available · ' + bytes(root.total) + ' total', pct >= 90 ? 'red' : pct >= 80 ? 'amber' : 'fg')}
 ${metric(i('Archive', 17), 'Backup found', count + ' / ' + machines.length, partial ? 'Some stores unavailable' : names.length ? 'Checked ' + esc(names.join(', ')) : 'No backup stores', count === machines.length && !partial ? 'green' : 'amber')}
 ${metric(i('Clock', 17), 'Backup jobs', schedules ? enabled + ' enabled' : 'Unknown', schedules ? schedules.length + ' configured for this node' : 'Schedules unavailable', enabled ? 'fg' : 'amber')}
 ${metric(i('Monitor', 17), 'VM guest agent', vms.filter((g) => g.access?.agent).length + ' / ' + vms.length, 'Enabled in VM settings')}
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
  const { i, esc, select, config, demo } = h,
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
              : !h.canMachine(g.vmid, 'edit') || (!demo && !boot.digest)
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
    ${note(h, 'Lower numbers start first. Ties follow ascending machine ID. Unnumbered machines start last. Shutdown reverses this order. HA follows its own policy.' + (editable ? ' Drag a grip to a priority group or use the arrows. Delay is the wait after that machine starts.' : ''))}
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
    if (focus) list.querySelector(`[data-vmid="${focus}"] [data-boot="${key}"]`)?.focus({ preventScroll: false });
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
        (demo
          ? 'Only demo data will change.'
          : 'Changes take effect at the next boot. Running machines stay up. Saves stop on the first error and earlier changes remain.') +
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
        h.toast(saved + ' of ' + plan.length + ' startup changes saved. Reload Startup to verify.');
        return;
      }
      const { g, draft } = r;
      status.textContent = 'Saving ' + name(g) + ' · ' + (saved + 1) + ' of ' + plan.length;
      try {
        if (demo) {
          const live = h.guests().find((m) => m.node === node && m.vmid === g.vmid && m.type === g.type);
          const machineSettings = { ...sampleMachineSettings(live, h.bytes).values, ...draft };
          h.updateDemoMachine(g.vmid, { machineSettings });
          live.machineSettings = machineSettings;
        } else {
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
          saved + ' of ' + plan.length + ' confirmed. Stopped at ' + name(g) + ' (' + g.vmid + '). ' + err.message;
        status.classList.add('hr-red');
        bar.querySelector('.controls').innerHTML = action('reload', 'Reload from ' + esc(node));
        return;
      }
    }
    finish();
    h.toast('Startup saved for ' + saved + (saved === 1 ? ' machine' : ' machines'));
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
      if (pending().length) return h.toast('Save or reset the startup plan before opening machine settings.');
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
function machinesView(root, h, data, reload) {
  const { i, esc, bytes, select } = h,
    all = data.machines;
  const filters = { missing: 'No visible backup', old: 'Over 7 days old', found: 'Backup found' };
  root.innerHTML = `${overview(data, h)}<section class="card hr-section">
 <div class="panelhead"><div class="controls">${action('backup', 'Backups', 'aria-pressed="true"') + action('access', 'VM access', 'aria-pressed="false"')}</div>
 <div class="controls">${find(h, 'Machine or ID')}${select('reportFilter', 'All machines', filters, 'all')}${refresh(h)}</div></div>
 <div class="hr-explain"></div><div class="hr-list"></div></section>`;
  const input = root.querySelector('input'),
    filter = root.querySelector('select'),
    list = root.querySelector('.hr-list');
  let access = false;
  function draw() {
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
    const titles = access
      ? ['Virtual machine', 'Agent', 'VNC clipboard', 'File access', '']
      : ['Machine', 'Latest visible backup', 'Storage', 'Size', ''];
    root.querySelector('.hr-explain').innerHTML = note(
      h,
      access
        ? 'Settings only. VM file browsing needs a running QEMU agent and guest tools. Clipboard sync needs a compatible guest agent.'
        : (data.partial ? 'Some stores could not be checked. ' : '') +
            'Latest matching machine ID on visible stores only. Restore has not been tested.',
    );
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
            if (a?.agent && h.config().agentFilesEnabled && !h.config().vmExplorerEnabled) ways.push('By path');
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
  root.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.detail) return h.openMachine(b.dataset.detail, 'details');
    const act = b.dataset.hr;
    if (act === 'refresh') return reload();
    if (act === 'space') return h.examineSpace({ node: h.currentNode(), type: 'node' });
    if (['edit', 'detail'].includes(act)) return h.openMachine(b.dataset.id, act === 'edit' ? 'edit' : 'details');
    if (!['backup', 'access'].includes(act)) return;
    access = act === 'access';
    filter.parentElement.hidden = access;
    for (const a of root.querySelectorAll('[aria-pressed]')) a.setAttribute('aria-pressed', String(a === b));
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
        !g.template && g.node === h.currentNode() && (includeVM || (g.type === 'lxc' && g.status === 'running')),
    )
    .sort((a, b) => a.vmid - b.vmid))
    options[g.vmid] = h.esc(machine(g) + ' · ' + name(g));
  return h.select(id, base, options, scope?.vmid ?? 'all');
}
const lookup = (h, id) => h.guests().find((g) => g.node === h.currentNode() && g.vmid === Number(id));

// Proxmox log queries occupy one slot per Atlas session. Keep full and
// docked views in the same queue and skip targets that are no longer visible.
const pendingLogs = new WeakMap();
let nextLogPanel = 0;
async function readLogs(h, target, active) {
  const previous = pendingLogs.get(h.request);
  const work = async () => {
    if (previous) await previous.catch(() => {});
    if (active()) return h.request('/api/errors', target);
  };
  const current = work();
  pendingLogs.set(h.request, current);
  try {
    return await current;
  } finally {
    if (pendingLogs.get(h.request) === current) pendingLogs.delete(h.request);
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
  const { esc, demo, user } = h;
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
    const data = demo ? samples('errors', h, scope) : await readLogs(h, scope, active);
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
  const machineFor = (id) =>
    h.guests().find((g) => g.node === (scope?.node || h.currentNode()) && g.vmid === Number(id));
  const title = scope
    ? machine(scope) + ' · ' + (machineFor(scope.vmid)?.name || scope.node)
    : h.currentNode() + ' · Host and tasks';
  const events = [];
  if (!data.tasks) notices.push('Proxmox task history unavailable.');
  for (const t of data.tasks || []) {
    if (scope && (Number(scope.vmid) !== Number(t.id) || (t.node && t.node !== scope.node))) continue;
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
      'Container journal unavailable. Check that the container is running, host access is active and systemd is installed.',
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
    : { host: 'Host journal', task: 'Proxmox tasks', atlas: 'Atlas' };
  const labels = { host: 'Host journal', task: 'Proxmox task', lxc: 'Container journal', atlas: 'Atlas' };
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
 ${note(h, scope ? (scope.type === 'lxc' ? 'Up to 120 journal entries and 100 failed or warning tasks. Matching entries are grouped.' : 'Proxmox task history only. VM operating system logs are not connected.') : 'Up to 200 host journal warnings and errors, 100 failed or warning tasks and 100 Atlas request failures since restart. Select an LXC for its own journal.')}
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
      stamp(row.time) + ' · ' + formatLevel(row.warning) + ' · ' + labels[row.group] + ' · ' + title,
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
      `<b class="hr-red">${errors} errors</b><b class="hr-amber">${warnings} warnings</b><span>${filtered.length} groups · newest first</span>`;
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
      empty(notices.length ? 'No matching events from available sources.' : 'No matching events in this sample.');
  }
  query.oninput = severityFilter.onchange = source.onchange = ageFilter.onchange = () => draw();
  if (!docked) $('#logScope').onchange = (e) => reload(lookup(h, e.target.value) || null);
  root.onclick = (e) => {
    const btn = e.target.closest('[data-hr]');
    if (!btn) return;
    const row = filtered[btn.closest('[data-index]')?.dataset.index];
    switch (btn.dataset.hr) {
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
export async function showReport(el, page, h, scope, setScope) {
  const { user, demo, currentNode, request, esc } = h;
  const node = currentNode(),
    account = user();
  const token = (el.reportToken = Symbol());
  const active = () => el.isConnected && el.reportToken === token && user() === account && currentNode() === node;
  const guest = page === 'errors' && scope?.node === node ? scope : null;
  const reload = (g = guest) => {
    if (!active()) return;
    if (page === 'errors') setScope(g);
    return showReport(el, page, h, g, setScope);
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
    el.innerHTML = `<section class="card hr-section"><div class="panelhead"><h2>Container errors</h2>${scopePicker(h, null, 'logScope', 'Choose a container', false)}</div>${note(h, 'Choose a running container to inspect its journal and recent tasks.')}</section>`;
    el.querySelector('#logScope').onchange = (e) => reload(lookup(h, e.target.value) || null);
    return;
  }
  el.innerHTML =
    '<div class="hr-placeholder" role="status">' +
    { startup: 'Reading boot order…', errors: 'Reading logs…', health: 'Checking storage and backups…' }[page] +
    '</div>';
  try {
    const data = demo
      ? samples(page, h, guest)
      : page === 'errors'
        ? await readLogs(h, guest ? h.target(guest) : { node }, active)
        : await request('/api/' + page, { node });
    if (!active()) return;
    if (page === 'errors') errorsView(el, h, data, guest, reload);
    else if (page === 'startup') startupView(el, h, data, reload, active);
    else machinesView(el, h, data, reload);
  } catch (e) {
    if (!active()) return;
    el.innerHTML = note(h, esc(e.message) + ' ' + action('retry', 'Retry'));
    el.querySelector('button').onclick = () => reload();
  }
}
function demoSpace(path) {
  const folders = {
    '/': [
      ['var', 18],
      ['usr', 5],
      ['home', 2],
      ['opt', 0.75],
    ],
    '/var': [
      ['lib', 15],
      ['log', 2],
      ['cache', 1],
    ],
    '/var/lib': [
      ['containers', 10],
      ['data', 5],
    ],
  };
  const entries = folders[path] || [
    ['sample.log', 0.15],
    ['app.conf', 0.00003],
  ];
  const items = entries.map(([name, n]) => ({ name, size: Math.round(n * GiB), directory: !!folders[path] }));
  return { items, total: items.reduce((n, item) => n + item.size, 0), path };
}
export function showSpace(g, h) {
  const { esc, i, modal, overlay, bytes, request, demo } = h;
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
                  ? 'Scan limit reached. Select an unmeasured folder to check it separately.'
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
          'Select a folder to inspect it or a file to copy its path. Separate mounts are excluded. Refresh checks the current folder again.',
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
      if (document.hidden && !demo) {
        wake = setTimeout(() => read(restart), 1000);
        return;
      }
      try {
        const data = demo
          ? demoSpace(path)
          : await request('/api/space', {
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
export function clearUpdates() {
  lastUpdates.clear();
}
function packageSample(g) {
  const packages =
    g.vmid === 103
      ? []
      : [
          { name: 'openssl:amd64', installed: '3.0.15-1', candidate: '3.0.16-1', security: true },
          { name: 'curl:amd64', installed: '7.88.1-10', candidate: '7.88.1-11', held: true },
        ];
  return {
    checked: now(),
    inventory: [['apt:amd64', '2.6.1'], ['tar:amd64', '1.34-2'], ...packages.map((p) => [p.name, p.installed])],
    installedCount: packages.length + 2,
    metadata: now() - (g.vmid === 103 ? 275000 : 9300),
    metadataState: g.vmid === 103 ? 'stale' : 'fresh',
    verified: g.vmid !== 103,
    packageCount: packages.length,
    packages,
    history: [
      {
        name: 'tar:amd64',
        date: new Date(Date.now() - 86400000).toISOString().slice(0, 19).replace('T', ' '),
        from: '1.34-1',
        to: '1.34-2',
      },
    ],
    historyAvailable: true,
    historyCount: 1,
  };
}
function verification(r) {
  const list = [];
  if (!r.metadata || r.metadataState === 'missing')
    list.push('No reliable APT index timestamp. Check the package lists and machine clock.');
  else if (r.metadataState === 'stale' || now() - r.metadata > 172800)
    list.push(
      'The APT index is ' +
        Math.max(48, Math.floor((now() - r.metadata) / 3600)) +
        ' hours old. Refresh package lists on this machine.',
    );
  if (now() - r.checked > 86400)
    list.push('This check is more than 24 hours old. Choose Check now for a new reading.');
  if (r.issues?.length) list.push(...r.issues);
  if (!list.length && !r.verified)
    list.push('APT could not verify the local package versions. Check the machine’s package database.');
  return list;
}
function updatePage(root, h, active) {
  const { i, esc, currentNode, demo, request, target } = h;
  const node = currentNode();
  const includeContainers = canUseSudo(h);
  const machines = [
    { type: 'node', node },
    ...h
      .guests()
      .filter(
        (g) => includeContainers && g.type === 'lxc' && g.node === node && !g.template && g.status === 'running',
      )
      .sort((a, b) => a.vmid - b.vmid),
  ];
  const label = (g) => (g.vmid ? name(g) + ' · ' + machine(g) : node + ' · Host');
  const key = (g) => JSON.stringify([h.user(), demo, node, g.vmid || null, g.name]);
  let pending = null,
    selected = 0,
    stop = false,
    mode = 'available',
    progress = '',
    shown = [];
  const $ = (s) => root.querySelector(s);
  root.innerHTML = `<section class="card hr-section">
 <div class="panelhead"><div><h2>Package updates</h2><small>${includeContainers ? 'Host and running containers' : 'Host only'} · Debian and Ubuntu</small></div><div class="controls">
 ${action('checkAll', i('RefreshCw', 15) + 'Check all')}${action('stop', 'Stop after this machine', 'hidden')}</div></div>
 ${note(h, 'Reads each machine’s local APT index and compares it with installed packages. No downloads or installations. Index times are estimates.')}
 <div class="hr-summary" role="status"></div><div class="hr-update-grid"><div class="hr-machines"></div><div class="hr-update-main">
 <div class="panelhead"><h2></h2>${action('checkOne', 'Check now')}</div>
 <div class="hr-info"></div>
 <div class="hr-toolbar">${action('available', 'Available', 'aria-pressed="true"')}${action('installed', 'Installed', 'aria-pressed="false"')}${action('history', 'Update history', 'aria-pressed="false"')}${find(h, 'Search packages')}${action('copyPkgs', i('Copy', 14) + 'Copy')}</div>
 <div class="hr-scroll"><div class="hr-versions" tabindex="0" aria-label="Package list"></div>
 <input type="range" class="hr-jump" min="0" max="10000" value="0" aria-label="Scroll through packages" hidden></div>
 </div></div></section>`;
  const search = $('input');
  const jump = $('.hr-jump'),
    list = $('.hr-versions');
  // Linux overlay scrollbars can be very thin and disappear when idle.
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
  const stale = (r) => r.metadataState !== 'fresh' || now() - r.metadata > 172800 || now() - r.checked > 86400;
  const count = (r) => (r?.packageCount === 1 ? '1 available' : r?.packageCount + ' available');
  function draw() {
    if (!active()) return;
    const current = machines[selected],
      r = lastUpdates.get(key(current));
    const checks = machines.map((g) => lastUpdates.get(key(g)));
    const checked = checks.filter((r) => r && !r.error).length;
    $('.hr-summary').textContent = progress || checked + ' of ' + machines.length + ' checked in this session';
    $('[data-hr="checkAll"]').disabled = pending != null;
    $('[data-hr="stop"]').hidden = pending == null;
    $('[data-hr="checkOne"]').disabled = pending != null;
    $('.hr-machines').innerHTML = machines
      .map((g, idx) => {
        const result = checks[idx];
        const desc =
          idx === pending
            ? 'Checking…'
            : !result
              ? 'Not checked'
              : result.error
                ? 'Unavailable'
                : stale(result) || !result.verified
                  ? 'Needs verification'
                  : count(result);
        return `<button type="button" class="hr-check" data-machine="${idx}" data-check-id="${g.vmid || 0}" aria-pressed="${selected === idx}">${i(g.vmid ? 'Box' : 'Server', 15)}<span>${esc(label(g))}<small class="${result && (result.error || !result.verified || stale(result) || result.packageCount) ? 'hr-amber' : ''}">${desc}</small></span></button>`;
      })
      .join('');
    $('.hr-update-main h2').textContent = label(current);
    const valid = r && !r.error;
    $('.hr-info').innerHTML = !valid
      ? note(
          h,
          esc(
            r?.error ||
              (pending === selected ? 'Checking versions…' : 'Choose Check now to inspect this machine.'),
          ),
        )
      : `<div class="hr-meta"><strong>${r.metadataState === 'missing' ? 'Package index missing' : r.packageCount ? count(r) + (stale(r) || !r.verified ? ' in cached lists' : '') : stale(r) || !r.verified ? 'Update status uncertain' : 'No newer versions in local lists'}</strong>
 <small>Checked ${esc(stamp(r.checked))} · Index ${esc(stamp(r.metadata))}</small></div>
 ${
   stale(r) || !r.verified
     ? '<div class="hr-why"><strong>Needs verification</strong><ul>' +
       verification(r)
         .map((v) => '<li>' + esc(v) + '</li>')
         .join('') +
       '</ul></div>'
     : ''
 }`;
    const history = mode === 'history',
      installed = mode === 'installed';
    for (const tab of ['available', 'installed', 'history'])
      $('[data-hr="' + tab + '"]').setAttribute('aria-pressed', String(mode === tab));
    $('[data-hr="installed"]').textContent = 'Installed' + (valid ? ' · ' + (r.inventory || []).length : '');
    $('[data-hr="copyPkgs"]').disabled = !valid;
    search.disabled = !valid;
    const section = $('.hr-versions');
    if (!valid) {
      section.report = null;
      section.replaceChildren();
      jump.hidden = true;
      return;
    }
    if (section.report === r && section.mode === mode && section.query === search.value) {
      $('[data-hr="copyPkgs"]').disabled = !shown.length;
      return;
    }
    section.mode = mode;
    section.report = r;
    section.query = search.value;
    section.scrollTop = 0;
    const data = installed ? r.inventory || [] : history ? r.history : r.packages;
    section.classList.toggle('hr-installed', installed);
    const titles = installed
      ? ['Package and architecture', 'Installed version']
      : history
        ? ['Package', 'Previous', 'Installed then', 'Machine time']
        : ['Package', 'Installed', 'Available', 'Notes'];
    shown = installed
      ? data.filter((row) => row.join(' ').toLowerCase().includes(search.value.toLowerCase().trim()))
      : data
          .map((p) =>
            history
              ? [p.name, p.from, p.to, p.date]
              : [
                  p.name,
                  p.installed,
                  p.candidate,
                  [p.security ? 'Security' : '', p.held ? 'Held' : ''].filter(Boolean).join(' · ') || '—',
                ],
          )
          .filter((row) => row.join(' ').toLowerCase().includes(search.value.toLowerCase().trim()));
    $('[data-hr="copyPkgs"]').disabled = !shown.length;
    section.innerHTML =
      `<div class="hr-row hr-columns">${titles.map((v) => '<span>' + v + '</span>').join('')}</div>` +
      (shown
        .slice(0, installed ? shown.length : 200)
        .map(
          (row) =>
            `<div class="hr-row">${row.map((v, j) => `<span data-label="${titles[j]}">${esc(v)}</span>`).join('')}</div>`,
        )
        .join('') ||
        empty(
          history && !r.historyAvailable
            ? 'The dpkg log is unavailable.'
            : search.value
              ? 'No matching packages.'
              : history
                ? 'No recent upgrades in the current log.'
                : 'No available versions to display.',
        )) +
      (installed
        ? note(
            h,
            'Showing ' +
              shown.length +
              ' of ' +
              data.length +
              ' installed packages. Search by name or version. ' +
              (r.installedCount > data.length
                ? 'Inventory limited to ' + data.length + ' of ' + r.installedCount + ' installed packages.'
                : ''),
          )
        : history
          ? note(
              h,
              'Recent upgrades from the current dpkg log. ' +
                (r.historyTruncated ? 'Showing the newest ' + data.length + ' entries.' : ''),
            )
          : r.packageCount > data.length
            ? note(h, 'Showing ' + data.length + ' of ' + r.packageCount + ' candidates.')
            : '');
    syncScroll();
  }
  async function run(targets) {
    if (pending != null) return;
    stop = false;
    for (const idx of targets) {
      if (stop || !active()) break;
      const g = machines[idx];
      pending = idx;
      progress = 'Checking ' + label(g) + '…';
      draw();
      let data;
      try {
        data = demo ? packageSample(g) : await request('/api/updates', target(g));
      } catch (e) {
        data = { error: e.message };
      }
      if (!active()) return;
      lastUpdates.set(key(g), data);
    }
    pending = null;
    progress = '';
    draw();
  }
  search.oninput = () => {
    $('.hr-versions').scrollTop = 0;
    draw();
  };
  root.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.machine != null) {
      selected = Number(b.dataset.machine);
      search.value = '';
      if (mode === 'installed' && !lastUpdates.has(key(machines[selected])) && pending == null)
        return run([selected]);
      draw();
      return;
    }
    const a = b.dataset.hr;
    if (a === 'checkOne') return run([selected]);
    if (a === 'checkAll') return run(machines.map((_, idx) => idx));
    if (a === 'stop') {
      stop = true;
      progress = 'Stopping after this machine…';
      draw();
      return;
    }
    if (['installed', 'history', 'available'].includes(a)) {
      mode = a;
      $('.hr-versions').scrollTop = 0;
      search.value = '';
      if (!lastUpdates.get(key(machines[selected])) && pending == null) return run([selected]);
      draw();
      return;
    }
    if (a === 'copyPkgs') {
      const g = machines[selected],
        data = lastUpdates.get(key(g));
      return copy(
        label(g) +
          ' · ' +
          mode +
          ' · ' +
          stamp(data.checked) +
          ' · Index ' +
          stamp(data.metadata) +
          (stale(data) || !data.verified ? ' (unverified)\n' + verification(data).join('\n') : '') +
          '\n' +
          shown.map((row) => row.join('\t')).join('\n'),
        h,
        root,
      );
    }
  };
  draw();
}
