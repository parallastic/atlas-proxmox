import { reveal } from './motion.js';
import { hasHostAccess } from './access.js';

function pickerTargets(h, candidates) {
  const targets = candidates.map(({ g, score, label, guide }) => ({
    g,
    guide,
    available: score < 2,
    reason: label,
  }));
  for (const node of h.nodes()) {
    const host = targets.find(({ g }) => g.type === 'node' && g.node === node.node);
    const offline = node.status === 'offline';
    if (!host) {
      const canConnect =
        !offline &&
        h.connectNode &&
        hasHostAccess(h) &&
        h.config().sftpEnabled &&
        h.config().configuredNodes?.includes(node.node);
      targets.push({
        g: { ...node, type: 'node', name: node.node, vmid: 'node:' + node.node },
        available: !!canConnect,
        connect: !!canConnect,
        reason: offline ? 'Offline' : canConnect ? 'Connect' : 'No file access',
      });
    } else if (offline) Object.assign(host, { available: false, reason: 'Offline' });
  }
  for (const item of targets) {
    const { g } = item;
    item.name = g.name || (g.type === 'node' ? g.node : g.type.toUpperCase());
    item.ip = g.ip || h.knownAddresses?.(g)?.[0]?.address;
  }
  return targets;
}

// Every connection gets an independent directory and navigation history.
export async function chooseExplorer(h, panes, onChoose, limit) {
  if (h.overlay.open || panes.length >= limit || !panes.length) return;
  const origin = panes[0];
  const { i, esc } = h;
  let candidates;
  try {
    candidates = await origin.tools.explorerTargets();
  } catch (error) {
    if (panes.includes(origin)) h.toast(error.message);
    return;
  }
  if (!panes.includes(origin) || origin.el.closest('[hidden]') || h.overlay.open || panes.length >= limit)
    return;
  let targets = pickerTargets(h, candidates);
  const kind = g => (g.type === 'node' ? 'Host' : (g.type === 'lxc' ? 'LXC ' : 'VM ') + g.vmid);
  const filters = [
    ['all', 'All'],
    ['lxc', 'Containers'],
    ['qemu', 'VMs'],
    ['node', 'Hosts'],
  ];
  h.modal(
    'Add explorer',
    `<div class="xp-picker">
    <label class="filter finder">${i('Search', 17)}<input autocomplete="off" spellcheck="false" autofocus type="search" aria-label="Search machines for explorer" placeholder="Search by name, ID, node or IP"></label>
    <div class="xp-tools"><div class="xp-toggle" role="group" aria-label="Machine type">${filters.map(([key, title]) => `<button type="button" data-xp-filter="${key}" aria-pressed="${key === 'all'}">${title}</button>`).join('')}</div>
      <small aria-live="polite"></small></div>
    <div class="xp-list" aria-label="Available machines"></div>
    <div class="xp-foot"><span>${panes.length} of ${limit} panes open</span><button class="thin" data-action="close">Cancel</button></div>
    </div>`,
    'xf-picker',
  );
  const panel = h.overlay.querySelector('.xp-picker');
  const search = panel.querySelector('input'),
    list = panel.querySelector('.xp-list');
  let filter = 'all';
  function draw(motion = false) {
    const words = search.value.trim().toLowerCase().split(/\s+/);
    const rows = targets
      .map((item, j) => ({ ...item, j }))
      .filter(({ g, name, ip }) => {
        if (filter !== 'all' && g.type !== filter) return false;
        const info = [name, g.node, ip, kind(g), g.type === 'lxc' ? 'container' : ''].join(' ').toLowerCase();
        return words.every(word => info.includes(word));
      })
      .sort((a, b) => Number(b.available) - Number(a.available));
    panel.querySelector('small').textContent = rows.length + ' found';
    list.innerHTML =
      rows
        .map(({ g, j, name, ip, available, connect, guide, reason }) => {
          const count = panes.filter(p => p.tools.getTarget()?.vmid === g.vmid).length;
          const icon = g.type === 'node' ? 'Server' : g.type === 'lxc' ? 'Box' : 'Monitor';
          const status = !available || connect || guide ? reason : count ? count + ' open' : '';
          return `<button type="button" class="xp-row" data-xp-target="${j}" ${available ? '' : 'disabled'}>
        <span class="xp-icon xp-${g.type}">${i(icon, 17)}</span>
        <span class="xp-name"><strong>${esc(name)}</strong><small>${esc(kind(g))}${ip ? ' · ' + esc(ip) : ''}</small></span>
        ${status ? `<small class="xp-state">${esc(status)}</small>` : ''}
        <span class="xp-host">${g.type === 'node' ? '' : i('Server', 14) + esc(g.node)}</span>${i('ChevronRight', 14)}
      </button>`;
        })
        .join('') || '<p class="empty">No matches. Try another name, ID or node.</p>';
    list.scrollTop = 0;
    if (motion) reveal(list);
  }
  panel.onclick = e => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.xpFilter) {
      if (filter === b.dataset.xpFilter) return;
      filter = b.dataset.xpFilter;
      for (const item of panel.querySelectorAll('[data-xp-filter]'))
        item.setAttribute('aria-pressed', item === b);
      draw(true);
    } else if (b.hasAttribute('data-xp-target')) {
      const target = targets[+b.dataset.xpTarget];
      if (!target?.available || !panes.includes(origin)) return;
      const open = () => {
        if (panes.includes(origin) && panes.length < limit) onChoose(target.g);
      };
      if (target.connect) return h.connectNode(target.g.node, open);
      h.overlay.close();
      open();
    }
  };
  panel.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && e.target === search) {
      e.preventDefault();
      list.querySelector('button:enabled')?.click();
    }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const rows = [...list.querySelectorAll('button:enabled')];
    const index = rows.indexOf(e.target);
    if (index === -1 && e.target !== search) return;
    e.preventDefault();
    if (e.key === 'ArrowUp' && index <= 0) search.focus();
    else rows[index + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
  };
  search.oninput = () => draw();
  draw();
  search.focus({ preventScroll: true });

  // The provisioning task can finish while the user is searching. Update
  // the rows in place and leave their query and type filter intact.
  let revision = 0;
  return async () => {
    const request = ++revision;
    const active = () => request === revision && h.overlay.open && h.overlay.contains(panel) &&
      panes.includes(origin);
    if (!active()) return;
    try {
      const candidates = await origin.tools.explorerTargets();
      if (!active()) return;
      const focused = list.querySelector(':focus');
      const selected = focused && targets[+focused.dataset.xpTarget]?.g;
      const top = list.scrollTop;
      targets = pickerTargets(h, candidates);
      draw();
      list.scrollTop = top;
      if (selected) {
        const index = targets.findIndex(({ g }) =>
          g.node === selected.node && g.type === selected.type && g.vmid === selected.vmid);
        (list.querySelector('[data-xp-target="' + index + '"]:enabled') || search).focus({ preventScroll: true });
      }
    } catch (error) {
      if (active()) h.toast(error.message);
    }
  };
}
