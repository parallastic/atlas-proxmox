const GiB = 1024 ** 3;
const now = () => Math.floor(Date.now() / 1000);
const stamp = (t) => (t ? new Date(t * 1000).toLocaleString() : '—');
const machine = (g) => (g.type === 'qemu' ? 'VM ' : 'LXC ') + g.vmid;
const name = (g) => g.name || machine(g);
const sortBoot = (g) => (!g.boot ? 3 : !g.boot.on ? 2 : g.boot.parsed?.startupOrder == null ? 1 : 0);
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
          parsed: g.machineSettings || {
            startupOrder: { 103: 1, 113: 2, 110: 2, 100: 3, 104: 3 }[g.vmid],
            startupDelay: g.vmid === 103 ? 15 : null,
          },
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
function machinesView(root, page, h, data, reload) {
  const { i, esc, bytes, select } = h,
    boot = page === 'startup',
    all = data.machines;
  const allowed = (g) => h.canMachine(g.vmid, 'edit');
  if (boot)
    all.sort(
      (a, b) =>
        sortBoot(a) - sortBoot(b) ||
        (a.boot?.parsed?.startupOrder ?? Infinity) - (b.boot?.parsed?.startupOrder ?? Infinity) ||
        a.vmid - b.vmid,
    );
  const filters = boot
    ? { auto: 'Start at boot', manual: 'Manual start', unknown: 'Unavailable' }
    : { missing: 'No visible backup', old: 'Over 7 days old', found: 'Backup found' };
  root.innerHTML = `${boot ? '' : overview(data, h)}<section class="card hr-section">
 <div class="panelhead"><div class="controls">${boot ? '<h2>Boot order</h2>' : action('backup', 'Backups', 'aria-pressed="true"') + action('access', 'VM access', 'aria-pressed="false"')}</div>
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
          auto: g.boot?.on,
          manual: g.boot?.on === false,
          unknown: !g.boot,
        }[filter.value],
      );
    });
    const titles = boot
      ? ['Machine', 'At boot', 'Order', 'Delay', 'Stop timeout', '']
      : access
        ? ['Virtual machine', 'Agent', 'VNC clipboard', 'File access', '']
        : ['Machine', 'Latest visible backup', 'Storage', 'Size', ''];
    root.querySelector('.hr-explain').innerHTML = note(
      h,
      boot
        ? 'Lower numbers start first. Unnumbered machines start last. Shutdown reverses the order. HA-managed machines follow their HA policy.'
        : access
          ? 'Settings only. VM file browsing needs a running QEMU agent and guest tools. Clipboard sync needs a compatible guest agent.'
          : (data.partial ? 'Some stores could not be checked. ' : '') +
            'Latest matching machine ID on visible stores only. Restore has not been tested.',
    );
    list.className = 'hr-list ' + (boot ? 'hr-boot' : access ? 'hr-access' : 'hr-backup');
    list.innerHTML =
      `<div class="hr-row hr-columns">${titles.map((t) => '<span>' + t + '</span>').join('')}</div>` +
      (rows
        .map((g) => {
          const a = g.access,
            p = g.boot?.parsed,
            b = g.backup;
          const edit = allowed(g)
            ? action(
                'edit',
                i('SlidersHorizontal', 15) + 'Edit',
                'data-id="' + g.vmid + '" aria-label="Edit ' + esc(name(g)) + '"',
              )
            : '';
          const cell = (idx, html) => `<span data-label="${titles[idx]}">${html}</span>`;
          let content = '';
          if (boot)
            content =
              cell(1, !g.boot ? 'Unavailable' : g.boot.on ? '<b class="hr-green">Yes</b>' : 'Manual') +
              cell(2, !g.boot?.on ? '—' : p ? (p.startupOrder ?? 'Last') : 'Custom') +
              cell(3, p?.startupDelay != null ? p.startupDelay + 's' : p ? 'Default' : '—') +
              cell(4, p?.shutdownTimeout != null ? p.shutdownTimeout + 's' : p ? 'Default' : '—') +
              edit;
          else if (access) {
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
    (!demo && account !== 'root@pam')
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
 <div class="panelhead"><div><h2>${esc(title)}</h2><small class="hr-log-state" aria-live="polite"></small></div><div class="controls">${docked ? '' : scopePicker(h, scope, 'logScope', 'Host and tasks')}${refresh(h)}</div></div>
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
  if (page === 'updates') return updatePage(el, h, active);
  el.onclick = null;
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
    else machinesView(el, page, h, data, reload);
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
    `<div class="hr hr-space"><div class="sub">${esc(g.type === 'node' ? g.node + ' · Host' : name(g) + ' · ' + machine(g))}</div><section></section></div>`,
    'drawer',
  );
  const root = overlay.querySelector('.hr-space section');
  const seen = new Map();
  const active = () => root.isConnected && overlay.open;
  async function open(path, force = false) {
    if (!active()) return;
    const parent = path.split('/').slice(0, -1).join('/') || '/';
    const bar = `<div class="hr-path">${action('up', i('ArrowUp', 15), 'title="Parent folder" aria-label="Parent folder" ' + (path === '/' ? 'disabled' : ''))}<code>${esc(path)}</code>${action('copy', i('Copy', 15), 'title="Copy path" aria-label="Copy path"')}</div>`;
    const key = (root.key = Symbol());
    root.innerHTML =
      bar + '<div class="hr-placeholder" role="status">Measuring this folder at low priority…</div>';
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
    try {
      const data =
        !force && seen.has(path)
          ? seen.get(path)
          : demo
            ? demoSpace(path)
            : await request('/api/space', { ...h.target(g), path });
      if (!active() || root.key !== key) return;
      seen.set(path, data);
      items = data.items;
      const max = Number(data.total) || Math.max(...items.map((x) => x.size), 1);
      root.innerHTML =
        bar +
        `<div class="panelhead"><div><strong>${bytes(data.total)}</strong><small>Largest items · up to 60</small></div>${refresh(h)}</div>` +
        (data.partial ? note(h, 'This scan was incomplete. Some folders could not be measured.') : '') +
        (items
          .map(
            (item, j) =>
              `<button type="button" class="hr-item" data-slot="${j}" title="${item.directory ? 'Measure folder' : 'Copy file path'}">${i(item.directory ? 'Folder' : 'File', 16)}<span>${esc(item.name)}<span class="meter"><b style="background:var(--blue);width:${Math.min(100, (item.size * 100) / max)}%"></b></span></span>${bytes(item.size)}${i(item.directory ? 'ChevronRight' : 'Copy', 14)}</button>`,
          )
          .join('') || empty('No measurable items.')) +
        note(
          h,
          'Select a folder to measure its contents or a file to copy its path. A scan stays on one filesystem. Results are kept while this panel is open.',
        );
    } catch (e) {
      if (active() && root.key === key) root.innerHTML = bar + note(h, esc(e.message) + ' ' + refresh(h));
    }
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
function updatePage(root, h, active) {
  const { i, esc, currentNode, demo, request, target } = h;
  const node = currentNode();
  const machines = [
    { type: 'node', node },
    ...h
      .guests()
      .filter((g) => g.type === 'lxc' && g.node === node && !g.template && g.status === 'running')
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
 <div class="panelhead"><div><h2>Package updates</h2><small>Host and running containers · Debian and Ubuntu</small></div><div class="controls">
 ${action('checkAll', i('RefreshCw', 15) + 'Check all')}${action('stop', 'Stop after this machine', 'hidden')}</div></div>
 ${note(h, 'Reads each machine’s local APT index and compares it with installed packages. No downloads or installations. Index times are estimates.')}
 <div class="hr-summary" role="status"></div><div class="hr-update-grid"><div class="hr-machines"></div><div class="hr-update-main">
 <div class="panelhead"><h2></h2>${action('checkOne', 'Check now')}</div>
 <div class="hr-info"></div>
 <div class="hr-toolbar">${action('available', 'Available', 'aria-pressed="true"')}${action('installed', 'Installed', 'aria-pressed="false"')}${action('history', 'Update history', 'aria-pressed="false"')}${find(h, 'Search packages')}${action('copyPkgs', i('Copy', 14) + 'Copy')}</div>
 <div class="hr-versions"></div>
 </div></div></section>`;
  const search = $('input');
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
        return `<button type="button" class="hr-check" data-machine="${idx}" aria-pressed="${selected === idx}">${i(g.vmid ? 'Box' : 'Server', 15)}<span>${esc(label(g))}<small class="${result && (result.error || !result.verified || stale(result) || result.packageCount) ? 'hr-amber' : ''}">${desc}</small></span></button>`;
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
 ${stale(r) || !r.verified ? note(h, 'The index is older than 48 hours, the check is over a day old, or some versions could not be verified. Refresh package lists on this machine before relying on the results.') : ''}`;
    const history = mode === 'history',
      installed = mode === 'installed';
    for (const tab of ['available', 'installed', 'history'])
      $('[data-hr="' + tab + '"]').setAttribute('aria-pressed', String(mode === tab));
    $('.hr-update-main .hr-toolbar').hidden = !valid;
    const section = $('.hr-versions');
    if (!valid) {
      section.replaceChildren();
      return;
    }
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
        .slice(0, installed ? 100 : 200)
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
              Math.min(100, shown.length) +
              ' of ' +
              shown.length +
              ' matches. Search by package name or version. ' +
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
  search.oninput = draw;
  root.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.machine != null) {
      selected = Number(b.dataset.machine);
      search.value = '';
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
          (stale(data) || !data.verified ? ' (unverified)' : '') +
          '\n' +
          shown.map((row) => row.join('\t')).join('\n'),
        h,
        root,
      );
    }
  };
  draw();
}
