import { isIP, SocketAddress } from 'node:net';

// Use one bucket for equivalent IPv6 spellings and mapped IPv4 sockets.
function address(value) {
  if (typeof value !== 'string' || value.includes('%')) return;
  const family = isIP(value);
  if (family === 4) return value;
  if (family === 6) {
    const ip = new SocketAddress({ address: value, family: 'ipv6' }).address;
    return ip.startsWith('::ffff:') && ip.includes('.') ? ip.slice(7) : ip;
  }
}

function proxyAddress(localProxy, value = '') {
  if (value === '') return '';
  const ip = address(value);
  if (!ip || /^(?:0\.|127\.|22[4-9]\.|2[3-5]\d\.|ff[\da-f]{2}:|::1?$)/.test(ip))
    throw Error('ATLAS_TRUSTED_PROXY_IP requires one non-loopback unicast IPv4 or IPv6 address.');
  if (localProxy) throw Error('Choose either ATLAS_LOCAL_PROXY=1 or ATLAS_TRUSTED_PROXY_IP.');
  return ip;
}

// Trust exactly one directly connected proxy which appends its client IP.
// Only the last entry comes from that proxy. Never scan left on bad input.
export function loginSource(req, localProxy, trustedProxy = '') {
  const peer = address(req.socket.remoteAddress);
  if (!peer) return req.socket.remoteAddress;
  const trusted = localProxy ? peer === '127.0.0.1' || peer === '::1' : peer === trustedProxy;
  if (!trusted) return peer;
  const list = req.headers['x-forwarded-for'];
  if (typeof list !== 'string') return peer;
  return address(list.slice(list.lastIndexOf(',') + 1).trim()) || peer;
}

export function createLimit(localProxy, trustedProxyIP) {
  const proxy = proxyAddress(localProxy, trustedProxyIP);
  const attempts = new Map();
  return (req, username) => {
    const now = Date.now();
    const source = loginSource(req, localProxy, proxy);
    const user = username.toLowerCase();
    for (const [key, budget] of attempts) if (budget.until <= now) attempts.delete(key);
    // Leave room for someone at a different address to sign in while retaining
    // caps on a single account, a whole source and the upstream ticket service.
    const limits = [
      ['pair:' + source + '|' + user, 6],
      ['source:' + source, 40],
      ['user:' + user, 8],
      ['all', 120],
    ];
    let wait = 0;
    for (const [key, cap] of limits) {
      const slot = attempts.get(key);
      if (slot && slot.count >= cap) wait = Math.max(wait, slot.until - now);
    }
    // Throttled attempts spend no other budget and cannot extend the window.
    if (wait) return Math.ceil(wait / 1000);
    for (const [key] of limits) {
      const slot = attempts.get(key) || { count: 0, until: now + 60000 };
      slot.count++;
      attempts.set(key, slot);
    }
    return 0;
  };
}
