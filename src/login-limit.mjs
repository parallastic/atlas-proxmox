import { isIP } from 'node:net';

// Trust only an explicitly enabled, same-host proxy which APPENDS its peer.
// The left side of X-Forwarded-For may have been supplied by the caller.
export function loginSource(req, localProxy) {
  const peer = req.socket.remoteAddress;
  if (!localProxy || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return peer;
  const value = req.headers['x-forwarded-for']?.split(',').at(-1)?.trim();
  return value && isIP(value) ? value : peer;
}

export function createLimit(localProxy) {
  const attempts = new Map();
  return (req, username) => {
    const now = Date.now();
    const source = loginSource(req, localProxy);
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
