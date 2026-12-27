// Report only what Proxmox knows. Bridge names are local to a node.
export const addressLabel = (r) => (r.address ? r.address + (r.prefix == null ? '' : '/' + r.prefix) : 'Unknown');
export const networkLabel = (r) =>
  r.bridge ? r.bridge + (r.tag ? ' · VLAN ' + r.tag : ' · Untagged') : 'Unknown bridge';
export const ipv4 = (value) => {
  const parts = String(value).split('.');
  return parts.length === 4 && parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && +p <= 255);
};
const numeric = (ip) => ip.split('.').reduce((n, b) => n * 256 + Number(b), 0);
const dotted = (n) => [24, 16, 8, 0].map((b) => (n >>> b) & 255).join('.');
const matchSegment = (r, s) => !!s.bridge && s.bridge === r.bridge && +(r.tag || 0) === +(s.vlan || 0);

export function addressConflicts(rows) {
  const seen = new Map(),
    dup = new Set();
  for (const row of rows) {
    if (!row.address || !row.bridge || !row.node) continue;
    const key = JSON.stringify([row.node, row.bridge, Number(row.tag || 0), row.address.toLowerCase()]);
    const first = seen.get(key);
    if (!first) seen.set(key, row);
    else if (first.type !== row.type || first.vmid !== row.vmid || first.iface !== row.iface) {
      dup.add(first);
      dup.add(row);
    }
  }
  return dup;
}

function assignable(ip) {
  return ipv4(ip) && !/^(?:0[.]|127[.]|169[.]254[.]|22[4-9][.]|23\d[.]|24\d[.]|25\d[.])/.test(ip);
}

// Stay within one observed subnet on this node. Refuse to choose between
// competing prefixes. A suggestion is only an editable draft, never a lease.
export function candidateIPv4({ rows, gateways = [] }, node, values) {
  const own = (r) => matchSegment(r, values) && r.node === node;
  const input = values.ip?.trim() || '';
  const [address, prefix, ...other] = input.split('/');
  const gateway = values.gateway?.trim() || '';
  if (other.length || (input && !assignable(address)) || (gateway && !assignable(gateway))) return '';
  const used = new Set([gateway, ...rows.map((r) => r.address), ...gateways.map((r) => r.address)]);
  const ranges = new Map();
  // An off-link gateway can inherit its adapter's prefix. It is reserved,
  // but only the adapter itself tells us which subnet to suggest.
  for (const row of rows) {
    if (
      !own(row) ||
      !assignable(row.address) ||
      !Number.isInteger(row.prefix) ||
      row.prefix < 8 ||
      row.prefix > 30
    )
      continue;
    const size = 2 ** (32 - row.prefix),
      start = Math.floor(numeric(row.address) / size) * size;
    if (address && (numeric(address) < start || numeric(address) >= start + size)) continue;
    if (prefix && String(row.prefix) !== prefix) continue;
    if (gateway && (numeric(gateway) <= start || numeric(gateway) >= start + size - 1)) continue;
    ranges.set(start + '/' + row.prefix, { start, size, bits: row.prefix });
  }
  if (ranges.size !== 1) return '';
  const [{ start, size, bits }] = ranges.values();
  // Skip the network, first host (often the router), and broadcast.
  const low = start + 2,
    count = size - 3;
  const after = address ? numeric(address) + 1 : low;
  const first = after >= low && after < low + count ? after : low;
  for (let i = 0; i < Math.min(count, used.size + 2); i++) {
    const ip = dotted(low + ((first - low + i) % count));
    if (ip !== address && !used.has(ip) && assignable(ip)) return ip + '/' + bits;
  }
  return '';
}

export function addressAdvice(data, node, values) {
  if (!values.bridge || values.addressMode !== 'static') return '';
  const [ip, prefix] = values.ip.trim().split('/');
  if (!ipv4(ip)) return '';
  if (!assignable(ip)) return 'This address is reserved. Choose a unicast address for this network.';
  const matching = (r) => r.address === ip && matchSegment(r, values);
  const local = data?.rows.filter((r) => matching(r) && r.node === node) || [];
  const who = (r) =>
    r.name +
    ' (' +
    (r.type === 'node' ? 'host' : (r.type === 'lxc' ? 'LXC ' : 'VM ') + r.vmid) +
    (r.node !== node ? ' · ' + r.node : '') +
    ')';
  if (local.length) return 'Already listed for ' + local.slice(0, 3).map(who).join(', ') + '. Choose another IP.';
  if (ip === values.gateway?.trim() || data?.gateways?.some((r) => matching(r) && r.node === node))
    return 'This is a gateway address. Choose another IP.';
  if (/^([0-9]|[12][0-9]|30)$/.test(prefix)) {
    const size = 2 ** (32 - Number(prefix)),
      offset = numeric(ip) % size;
    if (!offset || offset === size - 1)
      return (
        'This is the ' + (!offset ? 'network' : 'broadcast') + ' address for /' + prefix + '. Choose a host IP.'
      );
  }
  const remote = data?.rows.filter((r) => matching(r) && r.node !== node) || [];
  if (remote.length)
    return (
      'Also reported by ' + remote.slice(0, 2).map(who).join(', ') + '. Check whether these nodes share a network.'
    );
  const router = data?.gateways?.find((r) => matching(r) && r.node !== node);
  if (router) return 'Listed as a gateway on ' + router.node + '. Check whether these nodes share a network.';
  return '';
}

export function wizardAddresses(h, form, active, values, currentNode) {
  const { esc, i } = h;
  const find = (s) => form.querySelector(s);
  const sortIp = new Intl.Collator('en', { numeric: true });
  let data,
    pending = false,
    error = '',
    search = '',
    fetched = 0;
  const context = () => ({ bridge: values.bridge, tag: values.vlan || null });
  const view = () => `<section class="pv-ips" data-pv-addresses aria-label="Known IP addresses">
    <div class="pv-ip-heading">${i('Network', 17)}<strong>Known addresses</strong><span class="pv-ip-count"></span>
    <button class="ib" type="button" data-pv="refresh-addresses" aria-label="Refresh addresses" title="Refresh addresses">${i('RefreshCw', 15)}</button></div>
    <div class="pv-ip-scope"></div>
    <label class="filter">${i('Search', 15)}<input type="search" aria-label="Find IP address or machine" placeholder="IP, name or ID" value="${esc(search)}"></label>
    <div class="pv-ip-list" role="list" aria-label="Addresses on this bridge"></div>
    <small class="pv-ip-footer"></small>
  </section>`;

  function paint() {
    if (!active()) return;
    const node = currentNode(),
      panel = find('[data-pv-addresses]'),
      warning = find('[data-pv-conflict]');
    const message = addressAdvice(data, node, values);
    if (warning) {
      warning.textContent = message;
      warning.hidden = !message;
    }
    if (!panel) return;
    const refresh = find('[data-pv="refresh-addresses"]');
    refresh.disabled = pending;
    const needle = search.trim().toLowerCase();
    const matches = data?.rows.filter((r) => matchSegment(r, values) && r.address) || [];
    const visible = matches.filter(
      (r) => !needle || [r.name, r.node, r.vmid, r.address, r.iface].join(' ').toLowerCase().includes(needle),
    );
    const current = values.addressMode === 'static' ? values.ip.split('/')[0] : '';
    visible.sort(
      (a, b) =>
        Number(b.address === current) - Number(a.address === current) ||
        Number(a.node !== node) - Number(b.node !== node) ||
        sortIp.compare(a.address, b.address),
    );
    find('.pv-ip-count').textContent = data ? matches.length : '';
    find('.pv-ip-scope').textContent = networkLabel(context()) + (h.nodes().length > 1 ? ' · All nodes' : '');
    const list = find('.pv-ip-list');
    const row = (r) => `<div role="listitem" class="pv-ip-item${current === r.address ? ' same-ip' : ''}">
      <div><b>${esc(r.name || r.node)}</b><small>${esc([r.type === 'node' ? 'Host' : (r.type === 'lxc' ? 'LXC ' : 'VM ') + r.vmid, r.node !== node ? r.node : '', r.source === 'configured' ? 'Configured' : ''].filter(Boolean).join(' · '))}</small></div>
      <span title="${esc(r.iface || '')}">${esc(r.address)}</span></div>`;
    const empty =
      error ||
      (pending
        ? 'Reading Proxmox addresses…'
        : needle
          ? 'No matches.'
          : 'No addresses reported for this network.');
    const html = visible.length ? visible.map(row).join('') : `<div class="pv-ip-empty">${esc(empty)}</div>`;
    if (list._html !== html) {
      list.innerHTML = html;
      list._html = html;
    }
    const footer = find('.pv-ip-footer');
    footer.textContent =
      (error && data ? 'Refresh failed. Showing earlier data. ' : data?.partial ? 'Partial list. ' : '') +
      'Check DHCP leases and devices outside Proxmox before assigning an IP.';
    const suggestion = find('[data-pv="suggest-ip"]');
    if (suggestion) {
      const candidate = data && !error && !pending ? candidateIPv4(data, node, values) : '';
      suggestion.hidden = !candidate;
      suggestion.dataset.candidate = candidate;
      suggestion.textContent = candidate ? 'Try ' + candidate : '';
      suggestion.title = 'Unlisted in Proxmox. Verify this address before using it.';
    }
  }
  async function load(refresh = false) {
    if (pending || (!refresh && data && Date.now() - fetched < 20000)) {
      paint();
      return;
    }
    pending = true;
    error = '';
    paint();
    try {
      const result = await h.request('/api/addresses', { node: '*', refresh });
      if (!active()) return;
      if (!Array.isArray(result?.rows)) throw Error();
      data = result;
      fetched = Date.now();
    } catch {
      error = 'Couldn’t load addresses. Refresh to retry.';
    } finally {
      pending = false;
      paint();
    }
  }
  return {
    view,
    paint,
    load,
    search(value) {
      search = value;
      paint();
    },
    reset() {
      search = '';
    },
  };
}
