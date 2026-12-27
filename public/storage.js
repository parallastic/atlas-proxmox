import { isOwner } from './access.js';
// Disk readings and disclosure state belong to the current sign-in only.
const snapshots = new Map();
const pending = new Map();
let generation = 0;

export function clearStorage() {
  generation++;
  snapshots.clear();
  pending.clear();
}

function total(items, field) {
  let amount = 0,
    count = 0;
  for (const item of items)
    if (measured(item[field])) {
      amount += item[field];
      count++;
    }
  return { amount: count ? amount : null, partial: count > 0 && count < items.length };
}

function byMachine(volumes, machines) {
  const groups = new Map();
  for (const volume of volumes) {
    const id = Number(volume.vmid);
    if (!groups.has(id)) groups.set(id, { id, g: machines.get(id), volumes: [] });
    groups.get(id).volumes.push(volume);
  }
  return Array.from(groups.values(), (group) => ({
    ...group,
    used: total(group.volumes, 'used'),
    size: total(group.volumes, 'size'),
    stores: [...new Set(group.volumes.map((v) => v.storage))],
  }));
}

function largestFirst(field) {
  const compare = (a, b, key) => (b[key].amount ?? -1) - (a[key].amount ?? -1);
  return (a, b) => compare(a, b, field) || compare(a, b, field === 'size' ? 'used' : 'size') || a.id - b.id;
}
const measured = (n) => Number.isFinite(n) && n >= 0;
const ratio = (n, size) => (measured(n) && measured(size) && size > 0 ? Math.min(100, (n / size) * 100) : null);

function sample(machines) {
  const gib = (n) => Math.round(n * 2 ** 30);
  const volumes = machines.map((g) => ({
    storage: 'local-lvm',
    vmid: g.vmid,
    name: 'vm-' + g.vmid + '-disk-0',
    size: g.maxdisk,
    used: g.type === 'lxc' ? g.disk : Math.round(g.maxdisk * 0.62),
  }));
  const pool = {
    name: 'pve/data',
    kind: 'LVM thin',
    size: gib(896),
    used: gib(482),
    available: gib(414),
    stores: ['local-lvm'],
    allocated: volumes.reduce((n, v) => n + v.size, 0),
    metadataUsed: gib(0.25),
    metadataSize: gib(8),
  };
  return {
    capacity: [
      { storage: 'local', used: gib(57), avail: gib(55), total: gib(112) },
      { storage: 'local-lvm', used: gib(482), avail: gib(414), total: gib(896) },
      { storage: 'media', used: gib(2456), avail: gib(1230), total: gib(3686) },
    ],
    volumes,
    drives: [
      {
        path: '/dev/nvme0n1',
        model: 'System SSD',
        type: 'nvme',
        health: 'PASSED',
        size: gib(1024),
        assigned: gib(1020),
        unallocated: gib(4),
        used: gib(539),
        parts: [
          pool,
          { name: '/', kind: 'ext4', stores: ['local'], size: gib(112), used: gib(57), available: gib(55) },
          { name: 'Swap', kind: 'swap', stores: [], size: gib(4) },
        ],
      },
      {
        path: '/dev/sda',
        model: 'Media drive',
        type: 'hdd',
        health: 'PASSED',
        size: gib(4096),
        assigned: gib(4096),
        unallocated: 0,
        used: gib(2456),
        parts: [
          {
            name: '/media',
            kind: 'ZFS',
            stores: ['media'],
            size: gib(3686),
            used: gib(2456),
            available: gib(1230),
          },
        ],
      },
    ],
  };
}

export async function showStorage(el, helpers) {
  const { i, esc, bytes, request, currentNode, user, demo, guests, toast } = helpers;
  if (!el) return;
  const token = (el.storageRequest = Symbol());
  const node = currentNode(),
    account = user();
  if (!node || !isOwner(helpers)) {
    if (!isOwner(helpers)) clearStorage();
    el.replaceChildren();
    return;
  }
  const session = generation;
  const active = () =>
    generation === session &&
    el.isConnected &&
    el.storageRequest === token &&
    user() === account &&
    currentNode() === node;
  const key = JSON.stringify([account, node, demo]);
  const machineMap = new Map(
    guests()
      .filter((g) => g.node === node)
      .map((g) => [Number(g.vmid), g]),
  );
  const fmt = (n) => (measured(n) ? bytes(n) : '—');
  const pct = (n) => (n == null ? '' : n > 0 && n < 0.1 ? '<0.1%' : Number(n.toFixed(1)) + '%');
  const bar = (used, total, label) => {
    const p = ratio(used, total);
    return p === null
      ? ''
      : `<div class="st-meter" role="img" aria-label="${esc(label)} · ${esc(pct(p))} used"><b style="width:${p}%;background:var(--${p >= 90 ? 'red' : 'blue'})"></b></div>`;
  };
  const stores = (part) =>
    (part.stores || [])
      .map(
        (store) =>
          `<button type="button" data-store="${esc(store)}" aria-label="Open ${esc(store)} files">${esc(store)}${i('ChevronRight', 13)}</button>`,
      )
      .join('');
  function partition(p) {
    const shared = p.stores?.length > 1;
    const usage = `${fmt(p.used)} of ${fmt(p.size)} used`;
    const thin = p.kind === 'LVM thin';
    return `<div class="st-part">
      <div class="st-row"><strong>${esc(p.name)}</strong><small>${esc(p.kind)}</small>${stores(p)}</div>
      ${
        thin
          ? `<div class="st-row st-pool"><span>${usage}</span><span>${fmt(p.available)} available</span></div>
        ${bar(p.used, p.size, p.name)}
        <div class="st-row st-fine"><span>${fmt(p.allocated)} provisioned</span><span>Metadata ${fmt(p.metadataUsed)} of ${fmt(p.metadataSize)} used</span></div>`
          : p.kind === 'swap'
            ? `<small>${fmt(p.size)} reserved</small>`
            : `<div class="st-row st-fine"><span>${usage}</span><span>${fmt(p.available)} available</span></div>`
      }
      ${shared ? `<small class="st-shared">${esc(p.stores.join(' and '))} share this space. The available capacity counts once.</small>` : ''}
    </div>`;
  }
  const displayTotal = (n) => (n.partial ? '≥ ' : '') + fmt(n.amount);
  const statusTime = (at) => {
    const when = new Date(at);
    return when.toDateString() === new Date().toDateString() ? when.toLocaleTimeString() : when.toLocaleString();
  };
  function drive(d, groups, index) {
    const p = ratio(d.used, d.size);
    const health = d.health || 'Unknown';
    const condition = /^(ok|passed|healthy|good)$/i.test(health)
      ? 'ok'
      : /fail|bad|critical/i.test(health)
        ? 'bad'
        : '';
    const available = total(
      (d.parts ?? []).filter((part) => part.kind !== 'swap'),
      'available',
    );
    const top = groups.sort(largestFirst('used'))[0];
    const field = top?.used.amount == null ? 'size' : 'used';
    const leader = top
      ? `Largest · <span>${esc(top.g?.name || 'ID ' + top.id)}</span> · ${displayTotal(top[field])} ${field === 'size' ? 'allocated' : 'mapped'}`
      : 'No linked virtual disks';
    return `<section class="card st-drive">
      <div class="st-row st-id">${i('HardDrive', 21)}<div><h3>${esc(d.path)}</h3><small>${esc([d.type?.toUpperCase(), d.model].filter(Boolean).join(' · '))}</small></div>
      <span class="status ${condition}" aria-label="Drive health ${esc(health)}"><b></b>${esc(health)}</span></div>
      <div class="st-row st-usage"><strong>${fmt(d.used)}</strong><span>used of ${fmt(d.size)}</span><em>${esc(pct(p))}</em></div>
      ${bar(d.used, d.size, d.path)}
      <div class="st-row st-fine"><span>${displayTotal(available)} available</span><span>${fmt(d.assigned)} assigned · ${fmt(d.unallocated)} unallocated</span></div>
      <button type="button" class="st-inspect" data-drive="${index}" aria-controls="st-allocation" aria-label="View containers and VMs on ${esc(d.path)}">
        ${i('Layers', 17)}<span><strong>${groups.length === 1 ? '1 machine' : groups.length + ' machines'}</strong><small>${leader}</small></span>${i('ChevronRight', 17)}
      </button>
      ${d.parts?.map(partition).join('') || '<small class="st-missing">No mapped filesystems or pools.</small>'}
    </section>`;
  }

  const cached = snapshots.get(key);
  const state = cached?.state || { open: false, drive: null, by: 'used', filter: '' };
  const header = `<div class="st-row st-head"><h2>Physical drives</h2><small role="status"></small>
    ${helpers.examineSpace ? `<button type="button" class="thin" data-host-space>${i('FolderOpen', 16)}Host folders</button>` : ''}</div>`;
  const skeleton =
    '<div class="card st-drive st-placeholder" aria-hidden="true"><b></b><b></b><b></b><b></b><b></b><b></b></div>';
  el.innerHTML = `${header}<div class="st-error"></div><div class="st-report"></div>`;
  const heading = el.querySelector('.st-head small');
  const output = el.querySelector('.st-report');
  const host = el.querySelector('[data-host-space]');
  if (host)
    host.onclick = () => {
      if (active()) helpers.examineSpace({ node, type: 'node' });
    };
  const stamp = (at, suffix = '') => {
    heading.textContent = [node, at && 'Read ' + statusTime(at), suffix].filter(Boolean).join(' · ');
  };
  function apply(report, at, refreshing = false) {
    if (!active()) return;
    helpers.setCapacity?.(report.capacity);
    stamp(at, refreshing ? 'Refreshing…' : '');
    // A refresh that only changes available capacity must leave an open disk
    // breakdown, keyboard focus and scroll position intact.
    if (
      !refreshing &&
      cached &&
      cached.report.partial === report.partial &&
      JSON.stringify(cached.report.drives) === JSON.stringify(report.drives) &&
      JSON.stringify(cached.report.volumes) === JSON.stringify(report.volumes)
    )
      return;
    const { drives, volumes, partial } = report;
    const focus = output.querySelector('input:focus');
    const position = focus?.selectionStart;
    const scroll = output.querySelector('.st-scroll')?.scrollTop || 0;
    // Link by store, never by machine ID alone. A VM may have disks on different drives.
    const perDrive = drives.map((drive) => {
      const stores = new Set(drive.parts?.flatMap((part) => part.stores || []));
      return byMachine(
        volumes.filter((v) => stores.has(v.storage)),
        machineMap,
      );
    });
    const all = byMachine(volumes, machineMap);
    if (!drives.some((d) => d.path === state.drive)) state.drive = null;
    output.innerHTML = `${partial ? '<div class="st-note">Some storage information is unavailable. Measured totals may be incomplete.</div>' : ''}
      ${
        drives.length
          ? `<div class="st-drives">${drives.map((d, k) => drive(d, perDrive[k], k)).join('')}</div>
        <small>Measured usage excludes swap and unmeasured space. Available space belongs to individual pools and filesystems.</small>`
          : '<small>No physical drives could be mapped on this node.</small>'
      }
      <details class="card st-alloc" id="st-allocation" ${state.open ? 'open' : ''}>
        <summary>${i('Layers', 18)}Containers &amp; VMs <small></small>${i('ChevronDown', 16)}</summary>
        <div class="st-controls">
          <button class="thin" type="button" data-drive="all">${i('ArrowLeft', 14)}All drives</button>
          <div class="st-totals" aria-live="polite"></div>
          <label class="filter">${i('Search', 16)}<input type="search" placeholder="Name, ID or storage" aria-label="Filter virtual disks"></label>
        </div>
        <div class="st-scroll" role="region" aria-label="Virtual disks" tabindex="0"><table><thead><tr>
          <th>Machine</th><th>Storage</th><th>Root filesystem</th>
          <th><button type="button" data-order="used">Mapped${i('ArrowDown', 14)}</button></th>
          <th><button type="button" data-order="size">Allocated${i('ArrowDown', 14)}</button></th>
          ${helpers.examineSpace ? '<th>Inside LXC</th>' : ''}
          </tr></thead><tbody></tbody></table></div>
        <small class="st-help">Root usage comes from running containers. Mapped blocks can include deleted data and overlap snapshots or clones. Allocated is the configured disk size. A dash means unknown, ≥ means some measurements are missing.</small>
      </details>`;

    const details = output.querySelector('.st-alloc');
    const summary = details.querySelector('summary');
    const search = details.querySelector('input');
    const tbody = details.querySelector('tbody');
    search.value = state.filter;
    function renderRows() {
      if (!active() || !details.isConnected) return;
      const index = drives.findIndex((d) => d.path === state.drive);
      const groups = perDrive[index] ?? all;
      summary.querySelector('small').textContent =
        (state.drive || 'All storage') + ' · ' + groups.length + (groups.length === 1 ? ' machine' : ' machines');
      output
        .querySelectorAll('.st-inspect')
        .forEach((btn, k) => btn.setAttribute('aria-expanded', String(details.open && index === k)));
      if (!details.open) return;
      details.querySelector('[data-drive=all]').hidden = index < 0;
      const q = state.filter.trim().toLowerCase();
      const filtered = groups
        .filter(
          ({ g, id, stores, volumes }) =>
            !q || [g?.name, id, ...stores, ...volumes.map((v) => v.name)].join(' ').toLowerCase().includes(q),
        )
        .sort(largestFirst(state.by));
      const selected = filtered.flatMap((g) => g.volumes);
      details.querySelector('.st-totals').textContent = !selected.length
        ? 'No volumes'
        : `${displayTotal(total(selected, 'used'))} mapped · ${displayTotal(total(selected, 'size'))} allocated · ${selected.length} ${selected.length === 1 ? 'volume' : 'volumes'}`;
      for (const button of details.querySelectorAll('[data-order]')) {
        button.parentElement.setAttribute('aria-sort', button.dataset.order === state.by ? 'descending' : 'none');
      }
      const amount = (row, field) => '<td>' + displayTotal(row[field]) + '</td>';
      function actual(g) {
        if (g?.type !== 'lxc' || g.status !== 'running' || !Number.isFinite(g.disk) || !(g.maxdisk > 0))
          return '<td>—</td>';
        const percent = ratio(g.disk, g.maxdisk);
        return (
          '<td class="st-real"><span>' +
          fmt(g.disk) +
          ' / ' +
          fmt(g.maxdisk) +
          ' · ' +
          pct(percent) +
          '</span>' +
          bar(g.disk, g.maxdisk, 'Root filesystem') +
          '</td>'
        );
      }
      tbody.innerHTML =
        filtered
          .map((group) => {
            const { g, id, volumes, stores } = group;
            const title = esc(g?.name || 'Machine') + ' · ' + esc(id);
            const disks =
              volumes.length === 1
                ? `<small>${esc(volumes[0].name)}</small>`
                : `<details class="st-disks"><summary>${volumes.length} disks</summary>${volumes.map((v) => `<small>${esc(v.storage)} · ${esc(v.name)} · ${fmt(v.used)} mapped / ${fmt(v.size)} allocated</small>`).join('')}</details>`;
            const folders =
              g?.type !== 'lxc'
                ? '—'
                : g.status === 'running'
                  ? `<button type="button" data-lxc-space="${id}" class="thin" aria-label="Top folders in ${title}">${i('FolderOpen', 14)}Top folders</button>`
                  : 'Stopped';
            return `<tr ${g ? `data-action="guest" data-id="${id}"` : ''}>
        <td>${g ? `<button type="button">${i(g.type === 'lxc' ? 'Box' : 'Monitor', 16)}<span class="name">${title}</span></button>` : title}${disks}</td>
        <td>${stores.map(esc).join('<br>')}</td>${actual(g)}${amount(group, 'used')}${amount(group, 'size')}
        ${helpers.examineSpace ? `<td>${folders}</td>` : ''}</tr>`;
          })
          .join('') ||
        `<tr><td colspan="${helpers.examineSpace ? 6 : 5}">${q ? 'No matching machines' : 'No linked virtual disks. Check the storage files or host folders.'}</td></tr>`;
    }
    tbody.onclick = (event) => {
      if (event.target.closest('.st-disks')) event.stopPropagation();
      const button = event.target.closest('[data-lxc-space]');
      if (!button) return;
      event.stopPropagation();
      const g = machineMap.get(Number(button.dataset.lxcSpace));
      if (active() && button.isConnected && g?.type === 'lxc' && g.status === 'running') helpers.examineSpace(g);
    };
    for (const button of output.querySelectorAll('[data-drive]'))
      button.onclick = () => {
        if (!active() || !button.isConnected) return;
        state.drive = drives[Number(button.dataset.drive)]?.path ?? null;
        state.filter = search.value = '';
        state.open = details.open = true;
        renderRows();
        details.querySelector('.st-scroll').scrollTop = 0;
        summary.focus({ preventScroll: true });
        details.scrollIntoView({ block: 'start' });
      };
    for (const button of details.querySelectorAll('[data-order]'))
      button.onclick = () => {
        if (!active() || !button.isConnected) return;
        state.by = button.dataset.order;
        renderRows();
        details.querySelector('.st-scroll').scrollTop = 0;
      };
    details.ontoggle = () => {
      if (!active() || !details.isConnected || state.open === details.open) return;
      state.open = details.open;
      renderRows();
    };
    search.oninput = () => {
      state.filter = search.value;
      renderRows();
      details.querySelector('.st-scroll').scrollTop = 0;
    };
    renderRows();
    details.querySelector('.st-scroll').scrollTop = scroll;
    if (focus) {
      search.focus({ preventScroll: true });
      search.setSelectionRange(position, position);
    }
    for (const button of el.querySelectorAll('button[data-store]'))
      button.onclick = () => {
        if (!active() || !button.isConnected) return;
        const uploads = document.querySelector('#uploads'),
          select = uploads?.querySelector('select[data-field=storage]');
        if (!select || ![...select.options].some((o) => o.value === button.dataset.store))
          return toast('This storage is unavailable. Refresh the page.');
        if (select.value !== button.dataset.store) {
          if (uploads.querySelector('.up-stage') || select.disabled)
            return toast('Finish or remove the current upload before switching storage.');
          select.value = button.dataset.store;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        uploads.scrollIntoView({ block: 'start' });
        select.focus({ preventScroll: true });
      };
  }

  if (cached) apply(cached.report, cached.at, true);
  else {
    stamp(null, 'Reading drives…');
    output.innerHTML = `<div class="st-drives">${skeleton}${skeleton}</div><div class="card st-pending-disks" aria-hidden="true"></div>`;
  }
  output.setAttribute('aria-busy', 'true');
  let reading = pending.get(key);
  try {
    if (!reading) {
      reading = demo ? Promise.resolve(sample([...machineMap.values()])) : request('/api/storage', { node });
      pending.set(key, reading);
    }
    const report = await reading;
    if (!active()) return;
    if (!Array.isArray(report?.drives) || !Array.isArray(report?.volumes))
      throw Error('Physical drive details are unavailable.');
    const at = Date.now();
    apply(report, at);
    if (active()) snapshots.set(key, { report, at, state });
  } catch (err) {
    if (!active()) return;
    if (!cached) output.replaceChildren();
    stamp(cached?.at, cached ? 'Last reading' : 'Unavailable');
    const message = el.querySelector('.st-error');
    message.innerHTML = `<div class="st-row st-note" role="status">${i('Info', 16)}${esc(err.message)} <button class="thin" type="button">Retry</button></div>`;
    message.querySelector('button').onclick = () => {
      if (active()) showStorage(el, helpers);
    };
  } finally {
    if (pending.get(key) === reading) pending.delete(key);
    if (active()) output.removeAttribute('aria-busy');
  }
}
