import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { isOwner } from './authority.mjs';

const text = (v, max = 128) => (typeof v === 'string' ? v.slice(0, max) : '');
const flag = (v) => v === 1 || v === '1' || v === true;
const tag = (v) => (/^\d{1,4}$/.test(v) && Number(v) >= 1 && Number(v) <= 4094 ? Number(v) : null);
const mac = (v) => (typeof v === 'string' && /^(?:[\da-f]{2}:){5}[\da-f]{2}$/i.test(v) ? v.toLowerCase() : '');
const fields = (s) =>
  Object.fromEntries(
    text(s, 4096)
      .split(',')
      .map((part) => part.split('=')),
  );
const canonical = (s) => new URL('http://[' + s + ']').hostname.slice(1, -1);
function address(value, length) {
  if (typeof value !== 'string' || value.length > 80 || value.includes('%')) return;
  const [raw, bits = length, extra] = value.split('/');
  const family = isIP(raw);
  if (!family || extra !== undefined) return;
  const ip = family === 6 ? canonical(raw) : raw;
  if (
    /^(?:0\.|127\.|169\.254\.|22[4-9]\.|23\d\.|24\d\.|25\d\.|::1?$|::ffff:|fe[89ab][\da-f]:|ff[\da-f]{2}:)/i.test(
      ip,
    )
  )
    return;
  if (bits != null && (!/^\d{1,3}$/.test(bits) || Number(bits) > (family === 4 ? 32 : 128))) return;
  return { address: ip, prefix: bits == null ? null : Number(bits) };
}

function netmask(value) {
  if (isIP(value) !== 4) return value;
  const bits = value
    .split('.')
    .map((n) => (+n).toString(2).padStart(8, '0'))
    .join('');
  return /^1*0*$/.test(bits) ? bits.replace(/0/g, '').length : null;
}

// Keep credentials, MACs and other machine settings out of the result and the cache.
function collect(target, nic, iface, warn) {
  const addresses = new Map();
  const base = { ...target, iface, bridge: nic.bridge, tag: nic.tag };
  function add(source, value, bits) {
    const parsed = address(value, bits);
    if (!parsed) return;
    const old = addresses.get(parsed.address);
    if (old) {
      if (old.source !== source) old.source = 'both';
      if (parsed.prefix != null && (source === 'live' || old.prefix === null)) old.prefix = parsed.prefix;
    } else if (addresses.size < 64) {
      addresses.set(parsed.address, { ...base, ...parsed, source });
    } else warn('Some interfaces reported more than 64 addresses.');
  }
  return {
    add,
    finish(reason) {
      const rows = [...addresses.values()];
      if (reason && (!rows.length || (nic.ip === 'dhcp' && !rows.some((r) => isIP(r.address) === 4)))) {
        rows.push({ ...base, address: '', prefix: null, source: 'unknown', reason });
      }
      const gateways = [];
      for (const value of [nic.gw, nic.gw6]) {
        const gw = address(value);
        if (!gw) continue;
        const link = rows.find(
          (r) => r.source !== 'unknown' && isIP(r.address) === isIP(gw.address) && r.prefix != null,
        );
        gateways.push({
          node: base.node,
          bridge: nic.bridge,
          tag: nic.tag,
          address: gw.address,
          prefix: gw.prefix ?? link?.prefix ?? null,
        });
      }
      return { rows, gateways };
    },
  };
}

function nodeLinks(node, links, warn) {
  const reports = [];
  for (const link of links) {
    const iface = text(link?.iface, 64);
    if (!iface || iface === 'lo') continue;
    const vlan = /^(.+)\.(\d+)$/.exec(iface);
    const bridge = ['bridge', 'OVSBridge'].includes(link.type)
      ? iface
      : text(link['vlan-raw-device'] || link.ovs_bridge || vlan?.[1], 64);
    const nic = {
      bridge,
      tag: tag(link['vlan-id'] ?? link.ovs_tag ?? vlan?.[2]),
      gw: link.gateway,
      gw6: link.gateway6,
    };
    const row = collect(
      { node, type: 'node', name: node, vmid: null, status: flag(link.active) ? 'active' : 'inactive' },
      nic,
      iface,
      warn,
    );
    row.add('configured', link.cidr || link.address, netmask(link.netmask));
    row.add('configured', link.cidr6 || link.address6, link.netmask6);
    reports.push(row.finish());
  }
  return reports;
}

function adapters(cfg, vm) {
  return Object.keys(cfg)
    .filter((k) => /^net\d+$/.test(k) && typeof cfg[k] === 'string')
    .map((key) => {
      const f = fields(cfg[key]);
      const ip = vm ? fields(cfg['ipconfig' + key.slice(3)]) : f;
      return {
        iface: vm ? key : text(f.name, 64) || key,
        bridge: text(f.bridge, 64),
        tag: tag(f.tag),
        mac: mac(vm ? f.macaddr || Object.values(f)[0] : f.hwaddr),
        ip: ip.ip,
        ip6: ip.ip6,
        gw: ip.gw,
        gw6: ip.gw6,
      };
    });
}

async function machine(target, path, read, warn) {
  const vm = target.type === 'qemu';
  const cfg = await read(path + '/config');
  const known = cfg && typeof cfg === 'object' && !Array.isArray(cfg);
  if (known && flag(cfg.template)) return [];
  const nics = known ? adapters(cfg, vm) : [];
  if (!nics.length) {
    if (!known) warn('Some machine configurations could not be read.');
    return [
      collect(target, { bridge: '', tag: null }, '', warn).finish(
        known ? 'No network adapter' : 'Configuration unavailable',
      ),
    ];
  }

  let live = [],
    reason = '';
  if (target.status !== 'running') reason = target.status === 'stopped' ? 'Stopped' : 'Machine offline';
  else if (vm && !/(?:^|,)(?:enabled=)?1(?:,|$)/.test(String(cfg.agent))) reason = 'Guest agent disabled';
  else {
    const response = await read(path + (vm ? '/agent/network-get-interfaces' : '/interfaces'));
    const entries = vm ? response?.result : response;
    if (Array.isArray(entries)) live = entries;
    else {
      reason = vm ? 'Guest agent unavailable' : 'Interfaces unavailable';
      warn('Some running machines did not return interface data.');
    }
  }

  // Only adapters from Proxmox are relevant to bridge conflicts. Containers
  // often have unrelated Docker, VPN and loopback addresses inside them.
  const groups = new Map(nics.map((n) => [n, []]));
  for (const link of live) {
    if (!link) continue;
    const hw = mac(link['hardware-address'] || link.hwaddr);
    const nic =
      (hw && nics.find((n) => n.mac === hw)) ||
      (!vm && nics.find((n) => n.iface === link.name && (!n.mac || !hw)));
    if (nic) groups.get(nic).push(link);
  }
  const reports = [];
  for (const [nic, entries] of groups) {
    const row = collect(target, nic, text(entries[0]?.name, 64) || nic.iface, warn);
    row.add('configured', nic.ip);
    row.add('configured', nic.ip6);
    for (const link of entries) {
      row.add('live', link.inet);
      row.add('live', link.inet6);
      const ips = link['ip-addresses'];
      if (Array.isArray(ips)) for (const ip of ips) row.add('live', ip?.['ip-address'], ip?.prefix);
    }
    const missing = nic.ip === 'dhcp' ? 'DHCP address unknown' : 'No address reported';
    reports.push(row.finish(reason || missing));
  }
  return reports;
}

// The wizard and network page share short-lived per-node results. Reuse an
// in-flight read even on explicit refresh. No timers or background requests.
function cached(cache, key, force, load) {
  const prior = cache.get(key);
  if (prior && (prior.busy || (!force && prior.until > Date.now()))) return prior.promise;
  const slot = { busy: true };
  slot.promise = load().then(
    (value) => {
      slot.busy = false;
      slot.until = Date.now() + 20000;
      return value;
    },
    (err) => {
      if (cache.get(key) === slot) cache.delete(key);
      throw err;
    },
  );
  cache.set(key, slot);
  return slot.promise;
}

export function createAddresses({ check, only, guestPath, pve, isActive, authority }) {
  const sessions = new WeakMap();
  const waiting = [];
  let pending = 0;
  return async (session, body) => {
    const active = () => {
      check(isActive(session), 401, 'Sign in again.');
      check(isOwner(session), 403, 'Atlas owner access required.');
    };
    active();
    only(body, ['node', 'refresh']);
    const { node, refresh = false } = body;
    check(typeof refresh === 'boolean');
    if (node !== '*') guestPath({ node, type: 'node' }, true);

    if (!sessions.has(session)) sessions.set(session, new Map());
    const cache = sessions.get(session);
    async function read(path) {
      if (pending < 6) pending++;
      else await new Promise((resolve) => waiting.push(resolve));
      try {
        active();
        return await pve(path, session);
      } catch (err) {
        if (err.status === 401) throw err;
        return null;
      } finally {
        if (waiting.length) waiting.shift()();
        else pending--;
        active();
      }
    }
    const hosts = await cached(cache, '', refresh, async () => {
      const list = await read('/cluster/resources');
      check(Array.isArray(list), 502, 'Could not read cluster inventory.');
      const result = new Map();
      for (const g of list)
        if (g?.type === 'node' && g.node) {
          guestPath({ type: 'node', node: g.node }, true);
          result.set(g.node, { node: g.node, online: g.status === 'online', guests: [] });
        }
      for (const g of list) {
        if (
          !['lxc', 'qemu'].includes(g?.type) ||
          !result.has(g.node) ||
          flag(g.template) ||
          !/^[1-9]\d{2,8}$/.test(g.vmid)
        )
          continue;
        if (authority && !authority.canTarget(session, Number(g.vmid))) continue;
        result.get(g.node).guests.push({
          node: g.node,
          type: g.type,
          vmid: Number(g.vmid),
          name: text(g.name) || g.type + ' ' + g.vmid,
          status: text(g.status, 24),
        });
      }
      // A migration or ACL change can move a machine out of a previously
      // cached scope. Never combine those old rows with the new inventory.
      for (const [key, slot] of cache) {
        if (key && !isDeepStrictEqual(slot.inventory, result.get(key))) cache.delete(key);
      }
      return result;
    });
    active();
    check(node === '*' || hosts.has(node), 404, 'Node unavailable. Refresh the cluster inventory.');
    const selected = node === '*' ? [...hosts.values()] : [hosts.get(node)];
    const reports = await Promise.all(
      selected.map((host) => {
        const report = cached(cache, host.node, refresh, async () => {
          const warnings = new Set();
          const warn = (message) => warnings.add(message);
          const checkedAt = Date.now();
          if (!host.online) {
            warn('An offline node could not be checked.');
            const rows = host.guests.map((g) => ({
              ...g,
              iface: '',
              bridge: '',
              tag: null,
              address: '',
              prefix: null,
              source: 'unknown',
              reason: 'Node offline',
            }));
            return { checkedAt, warnings, rows, gateways: [] };
          }
          const groups = await Promise.all([
            read(guestPath({ node: host.node, type: 'node' }, true) + '/network').then((links) => {
              if (Array.isArray(links)) return nodeLinks(host.node, links, warn);
              warn('Some host addresses could not be read.');
              return [];
            }),
            ...host.guests.map((g) => machine(g, guestPath(g), read, warn)),
          ]);
          const parts = groups.flat();
          return {
            checkedAt,
            warnings,
            rows: parts.flatMap((p) => p.rows),
            gateways: parts.flatMap((p) => p.gateways),
          };
        });
        cache.get(host.node).inventory = host;
        return report;
      }),
    );
    active();
    const rows = reports.flatMap((r) => r.rows);
    const routers = new Map();
    for (const gw of reports.flatMap((r) => r.gateways)) {
      const key = JSON.stringify([gw.node, gw.bridge, gw.tag, gw.address]);
      if (!routers.has(key) || routers.get(key).prefix == null) routers.set(key, gw);
    }
    const warnings = [...new Set(reports.flatMap((r) => [...r.warnings]))];
    return {
      rows,
      gateways: [...routers.values()],
      partial: !!warnings.length || rows.some((r) => r.source === 'unknown'),
      warnings,
      checkedAt: Math.min(Date.now(), ...reports.map((r) => r.checkedAt)),
    };
  };
}
