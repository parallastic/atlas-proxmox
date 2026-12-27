import { showInfrastructure } from './infrastructure.js';
import { isOwner, hasHostAccess, hostName, canUseSudo } from './access.js';
const inspect = (h, view, node = h.currentNode(), extra = {}) =>
  h.request('/api/operations', { view, node, ...extra });
const modalActive = (h, el) => h.overlay.open && h.overlay.contains(el);
const time = (t) => new Date(t).toLocaleTimeString();
const gb = 2 ** 30;
function fill(h, used, total, color = 'blue') {
  const value = h.pct(used, total);
  return Number.isFinite(value)
    ? `<span class="op-fill" role="meter" aria-label="Usage" aria-valuenow="${Math.max(0, Math.min(100, value))}" aria-valuemin="0" aria-valuemax="100"><b style="width:${Math.max(0, Math.min(100, value))}%;background:var(--${color})"></b></span>`
    : '';
}
const value = (h, k, v) =>
  `<div class="op-stat"><small>${h.esc(k)}</small><strong>${h.esc(v ?? '—')}</strong></div>`;
const jump = (el, h) =>
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-jump]');
    if (!b) return;
    if (h.overlay.open) h.overlay.close();
    h.go(b.dataset.jump, { node: b.dataset.origin || h.currentNode() });
  });
export async function showMetric(key, h) {
  const { nodes, guests, currentNode, esc, bytes, fmtPct, pct, i, modal, overlay, facts, displayName, uptime } = h;
  const node = currentNode(),
    base = nodes().find((v) => v.node === node);
  const label = { Cpu: 'CPU usage', MemoryStick: 'Memory', HardDrive: 'Root disk', Boxes: 'Running now' }[key];
  if (!base || !label) return;
  const cpu = key === 'Cpu',
    ram = key === 'MemoryStick',
    disk = key === 'HardDrive';
  const account = h.user();
  modal(
    label,
    `<section class="op-metric"><div class="op-caption"><span>${i('Server', 16)} ${esc(node)}</span><button type="button" class="thin" data-sample>${i('RefreshCw', 14)} Refresh</button></div><div class="op-readout"></div><p role="status"></p></section>`,
    'op-dialog',
  );
  const root = overlay.querySelector('.op-metric');
  const output = root.querySelector('.op-readout'),
    status = root.querySelector('[role=status]'),
    refresh = root.querySelector('[data-sample]');
  const active = () => modalActive(h, root) && h.user() === account && h.currentNode() === node;
  function draw(data, live = {}) {
    const n = data.find((g) => g.type === 'node' && g.node === node) || base;
    const gs = data.filter((g) => g.node === node && ['lxc', 'qemu'].includes(g.type) && !g.template);
    const run = gs.filter((g) => g.status === 'running');
    const top = cpu
      ? run.slice().sort((a, b) => (b.cpu * b.maxcpu || 0) - (a.cpu * a.maxcpu || 0))
      : ram
        ? run.slice().sort((a, b) => b.mem - a.mem)
        : run.slice().sort((a, b) => b.uptime - a.uptime);
    const mem = live.memory || {},
      fs = live.rootfs || {},
      ci = live.cpuinfo || {};
    const used = disk ? (fs.used ?? n.disk) : (mem.used ?? n.mem),
      total = disk ? (fs.total ?? n.maxdisk) : (mem.total ?? n.maxmem);
    const sub = cpu
      ? [
          ['Node load', fmtPct((live.cpu ?? n.cpu) * 100)],
          ['Logical CPUs', ci.cpus || n.maxcpu],
          ['I/O wait', fmtPct(live.wait * 100)],
        ]
      : ram || disk
        ? [
            ['Used', bytes(used)],
            ['Total', bytes(total)],
            [
              'Available',
              disk ? bytes(fs.avail ?? fs.free ?? undefined) : bytes(mem.available ?? mem.free ?? total - used),
            ],
          ]
        : [
            ['Running', run.length],
            ['Containers', run.filter((g) => g.type === 'lxc').length],
            ['VMs', run.filter((g) => g.type === 'qemu').length],
          ];
    output.innerHTML =
      `<div class="op-stats">${sub.map((v) => value(h, ...v)).join('')}</div>` +
      (cpu
        ? facts([
            ['Processor', ci.model],
            ['Cores / sockets', ci.cores ? ci.cores + ' / ' + ci.sockets : '—'],
            ['Load · 1 / 5 / 15 min', live.loadavg?.join(' / ') || '—'],
          ])
        : ram
          ? fill(h, used, total, 'purple') +
            facts([
              ['Swap used', bytes(live.swap?.used)],
              ['Swap total', bytes(live.swap?.total)],
            ])
          : disk
            ? fill(h, used, total) +
              `<p>Proxmox and any folders on this filesystem share the same disk space. Several storage names can refer to that space.</p>` +
              facts(
                h
                  .stores()
                  .map((s) => [
                    s.storage + ' · ' + (s.plugintype || 'storage'),
                    bytes(s.disk) + ' / ' + bytes(s.maxdisk),
                  ]),
              )
            : '') +
      (disk
        ? `<div class="op-caption"><button type="button" class="thin" data-jump="storage">View storage</button>${hasHostAccess(h) ? '<button type="button" class="primary" data-folders>Top folders</button>' : ''}</div>`
        : `<h3>${cpu ? 'CPU use by machine' : ram ? 'Memory use by machine' : 'Running machines · uptime'}</h3><div class="op-list">${
            top
              .map((g) => {
                const u = cpu ? g.cpu : g.mem,
                  max = cpu ? 1 : g.maxmem;
                const right = cpu
                  ? Number.isFinite(u * g.maxcpu)
                    ? (u * g.maxcpu).toFixed(2) + ' cores · ' + fmtPct(u * 100)
                    : '—'
                  : ram
                    ? bytes(u) + ' / ' + bytes(max)
                    : uptime(g.uptime);
                return `<button type="button" data-action="guest" data-id="${g.vmid}" class="op-line">${i(g.type === 'lxc' ? 'Box' : 'Monitor', 16)}<span class="name">${esc(displayName(g))}<small> ${g.vmid}</small></span><span>${esc(right)}${cpu || ram ? fill(h, u, max, cpu ? 'orange' : 'purple') : ''}</span></button>`;
              })
              .join('') || h.empty('No running machines')
          }</div>${cpu ? '<p>Each percentage is relative to the CPUs assigned to that machine. Host services use CPU too.</p>' : ''}`);
    const folders = output.querySelector('[data-folders]');
    if (folders) folders.onclick = () => h.examineSpace({ node, type: 'node' });
  }
  draw([base, ...guests()]);
  jump(root, h);
  const sample = async () => {
    refresh.disabled = true;
    status.textContent = 'Checking current readings…';
    const [inventory, details] = await Promise.allSettled([
      h.request('/api/resources'),
      isOwner(h) ? inspect(h, 'status', node) : {},
    ]);
    if (!active()) return;
    refresh.disabled = false;
    if (inventory.status === 'fulfilled') draw(inventory.value, details.value);
    status.textContent =
      inventory.status === 'rejected'
        ? 'Refresh failed. Showing the previous readings.'
        : details.status === 'rejected'
          ? 'Extra node readings unavailable.'
          : 'Read at ' + time(Date.now());
  };
  refresh.onclick = sample;
  await sample();
}

export async function showOperations(el, view, h) {
  if (view !== 'cluster') return showInfrastructure(el, view, h);
  const { i, esc, currentNode, nodes, guests, bytes, pct, fmtPct, btn } = h;
  const node = currentNode(),
    account = h.user();
  const active = () => el.isConnected && account === h.user() && node === currentNode();
  const summaries = {
    cluster: 'Node capacity and cluster membership',
    network: 'Interfaces, addresses and bridge ports',
    system: 'Proxmox services on ' + node,
    firewall: 'Datacenter and node policy on ' + node,
  };
  const nav = (label, key, n) =>
    `<button class="thin" type="button" data-jump="${key}" data-origin="${esc(n)}">${label}</button>`;
  const cards = nodes()
    .map((n) => {
      const running = guests().filter((g) => g.node === n.node && g.status === 'running').length;
      const meter = (title, used, total, color) =>
        `<div class="op-line"><small>${title}</small><span>${fmtPct(pct(used, total))}</span></div>${fill(h, used, total, color)}`;
      return `<section class="card op-node" data-node-card="${esc(n.node)}"><div class="op-caption">${btn('node', i('Server', 16) + esc(n.node), 'thin', 'data-node="' + esc(n.node) + '"')}${h.stateBadge(n.status)}</div>
    ${meter('CPU · ' + (n.maxcpu || '—') + ' logical', n.cpu, 1, 'orange')}${meter('RAM · ' + bytes(n.mem) + ' / ' + bytes(n.maxmem), n.mem, n.maxmem, 'purple')}${meter('Root disk · ' + bytes(n.disk) + ' / ' + bytes(n.maxdisk), n.disk, n.maxdisk, 'blue')}
    <div class="op-caption"><small>${running} running</small><small>${h.uptime(n.uptime)}</small></div>
    <div class="op-links">${nav('Overview', 'overview', n.node)}${nav('Machines', 'guests', n.node)}${nav('Storage', 'storage', n.node)}${isOwner(h) ? nav('Network', 'network', n.node) + nav('Firewall', 'firewall', n.node) + nav('Services', 'system', n.node) : ''}${h.canHostShell?.(n.node) ? btn('openHost', 'Host Shell', 'thin', 'data-node="' + esc(n.node) + '"') : ''}${(h.config().configuredNodes || []).includes(n.node) && n.status === 'online' ? btn('hostSession', 'Host access', 'thin', 'data-node="' + esc(n.node) + '"') : ''}</div></section>`;
    })
    .join('');
  el.innerHTML = `${view === 'cluster' ? '<div class="op-cards">' + cards + '</div>' : ''}<section class="card op-panel"><div class="panelhead"><h2>${esc(summaries[view])}</h2><label class="filter">${i('Search', 15)}<input aria-label="Filter report" placeholder="Filter rows" type="search"></label></div><div data-report><p class="loading">Checking Proxmox…</p></div></section>`;
  jump(el, h);
  const box = el.querySelector('[data-report]');
  function table(title, rows, cols) {
    if (!rows) return '<h3>' + title + '</h3><p>Proxmox didn’t return data for this section.</p>';
    if (!rows.length) return '<h3>' + title + '</h3><p>No entries.</p>';
    return `<h3>${title} · ${rows.length}</h3><div class="scroll"><table><thead><tr>${Object.values(cols)
      .map((v) => '<th>' + v + '</th>')
      .join('')}</tr></thead><tbody>${rows
      .map(
        (r) =>
          '<tr data-copy-row>' +
          Object.keys(cols)
            .map((k) => {
              let v = r[k];
              if (['active', 'autostart', 'enable', 'online', 'disable', 'quorate'].includes(k) && v != null)
                v = Number(v) ? 'Yes' : 'No';
              return '<td>' + esc(v ?? '—') + '</td>';
            })
            .join('') +
          '</tr>',
      )
      .join('')}</tbody></table></div>`;
  }
  try {
    const r = await inspect(h, view, node);
    if (!active()) return;
    box.innerHTML =
      table('Membership', r.membership, {
        name: 'Name',
        type: 'Type',
        ip: 'Address',
        nodeid: 'ID',
        online: 'Online',
        quorate: 'Quorate',
      }) +
      table('High availability', r.ha, {
        sid: 'Machine',
        group: 'Group',
        state: 'Requested state',
        max_restart: 'Restart limit',
        max_relocate: 'Relocation limit',
      }) +
      table('Replication', r.replication, {
        id: 'Job',
        guest: 'Machine',
        source: 'From',
        target: 'To',
        schedule: 'Schedule',
        rate: 'Rate',
        disable: 'Disabled',
      });
    box.insertAdjacentHTML(
      'beforeend',
      '<p>Read at ' +
        time(Date.now()) +
        ' · Right-click a row to copy it. A dash means the value is missing or unavailable.</p>',
    );
    const search = el.querySelector('input');
    search.oninput = () => {
      for (const row of box.querySelectorAll('tbody tr'))
        row.hidden = ![...row.cells].some((c) =>
          c.textContent.toLowerCase().includes(search.value.trim().toLowerCase()),
        );
    };
    search.oninput();
  } catch (e) {
    if (active()) box.textContent = e.message;
  }
}
export async function connectHost(node, h) {
  if (!h.config().configuredNodes?.includes(node) || !hasHostAccess(h)) return;
  const { overlay, esc } = h;
  const account = h.user(),
    name = hostName(h);
  h.modal('Host access · ' + esc(node), '<div class="op-host"><p>Checking this session…</p></div>');
  const el = overlay.querySelector('.op-host');
  const post = (password) => h.request('/api/host-session', { node, password });
  try {
    const state = await post();
    if (!modalActive(h, el)) return;
    if (state.connected) {
      el.textContent = 'Connected as ' + name + ' for this sign-in.';
      return;
    }
    el.innerHTML = `<form><p>Enter the password for <strong>${esc(name)}</strong> on ${esc(node)}. The connection lasts until you sign out.${name !== 'root' && canUseSudo(h) ? ' Approved container actions use sudo.' : ''}</p><label>Host password<input type="password" autocomplete="off" required maxlength="4096"></label><button type="submit" class="primary">Connect</button><p role="alert"></p></form>`;
    const input = el.querySelector('input'),
      button = el.querySelector('button');
    input.focus();
    el.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      if (button.disabled || h.user() !== account || !modalActive(h, el)) return;
      button.disabled = true;
      try {
        const response = post(input.value);
        input.value = '';
        await response;
        h.hostConnected();
        if (modalActive(h, el)) {
          el.textContent = 'Connected as ' + name + ' for this session.';
        }
      } catch (error) {
        if (modalActive(h, el)) {
          button.disabled = false;
          el.querySelector('[role=alert]').textContent = error.message;
        }
      }
    };
  } catch (e) {
    if (modalActive(h, el)) el.textContent = e.message;
  }
}
export async function showCapacity(s, h) {
  if (!s || !isOwner(h)) return;
  const { esc, overlay, bytes, facts } = h;
  const node = s.node,
    storage = s.storage;
  h.modal(
    'Storage capacity',
    `<section class="op-cap"><h3>${esc(storage)} · ${esc(node)}</h3>${facts([
      ['Backend', s.plugintype],
      ['Used', bytes(s.disk)],
      ['Total', bytes(s.maxdisk)],
    ])}<div class="op-volume">Inspecting the backing volume…</div></section>`,
    'op-dialog',
  );
  const el = overlay.querySelector('.op-volume');
  if (s.plugintype !== 'dir' || s.shared === 1) {
    el.textContent =
      'Expand this pool in its storage manager. Atlas can only expand local directories on ext4 filesystems backed by linear LVM volumes.';
    return;
  }
  try {
    const info = await inspect(h, 'capacity', node, { storage });
    if (!modalActive(h, el)) return;
    el.innerHTML = facts([
      ['Backing volume', info.device],
      ['Mounted at', info.mount],
      ['Filesystem available', bytes(info.available)],
      ['Volume group free', bytes(info.free)],
      ['Maximum increase', info.limit + ' GiB'],
    ]);
    if (!info.limit || !h.config().growEnabled) {
      el.insertAdjacentHTML(
        'beforeend',
        '<p>' +
          (!info.limit
            ? 'No room to grow while keeping 8 GiB in reserve.'
            : 'Growth is disabled in the server settings.') +
          '</p>',
      );
      return;
    }
    el.insertAdjacentHTML(
      'beforeend',
      `<form><label>Increase by (GiB)<input name="amount" type="number" min="1" max="${info.limit}" step="1" required value="1"></label><div class="op-danger"><strong>Permanent change to ${esc(info.device)}</strong><p>This expands the filesystem mounted at ${esc(info.mount)}, including all storage directories sharing it. A failure can interrupt the host. Verify your backup first. Atlas cannot undo the change.</p><p class="op-plan"></p><label>Type <code></code> to confirm<input name="check" autocomplete="off" required></label></div><button class="primary" type="submit" disabled>${'Extend filesystem'}</button><p role="alert"></p></form>`,
    );
    const form = el.querySelector('form'),
      amount = form.elements.amount,
      confirm = form.elements.check,
      b = form.querySelector('button');
    function plan() {
      const n = amount.valueAsNumber;
      const phrase = 'GROW ' + node + '/' + storage + ' +' + n + ' GiB';
      form.querySelector('.op-plan').textContent = amount.validity.valid
        ? bytes(info.size) +
          ' → ' +
          bytes(info.size + n * gb) +
          ' · ' +
          bytes(info.free - n * gb) +
          ' left in volume group'
        : 'Enter a whole number from 1 to ' + info.limit + '.';
      form.querySelector('code').textContent = phrase;
      b.disabled = !amount.validity.valid || confirm.value !== phrase;
    }
    form.oninput = plan;
    plan();
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (b.disabled) return;
      form.oninput = null;
      b.disabled = amount.disabled = confirm.disabled = true;
      b.textContent = 'Checking volume…';
      try {
        const result = await inspect(h, 'grow', node, {
          storage,
          token: info.token,
          amount: amount.valueAsNumber,
          confirmation: confirm.value,
        });
        if (modalActive(h, el)) el.textContent = 'Verified growth to ' + bytes(result.size) + '.';
        h.refresh();
      } catch (error) {
        form.querySelector('[role=alert]').textContent = error.message;
        b.textContent = 'Reopen to review';
      }
    };
  } catch (e) {
    if (modalActive(h, el)) el.textContent = e.message;
  }
}
