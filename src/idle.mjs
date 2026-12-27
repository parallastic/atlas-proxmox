// The idle deadline and the upstream Proxmox ticket have separate lifetimes.
// Neither a background refresh nor a successful renewal counts as interaction.
const minute = 60_000;
const choices = new Set([0, 5, 10, 15, 30, 45, 60, 90, 120, 240, 480, 720, 1440]);

export function hasOwnerRights(rights) {
  return ['Sys.Console', 'Sys.Modify', 'Permissions.Modify', 'VM.Console'].every((right) =>
    Object.hasOwn(rights?.['/'] || {}, right),
  );
}

export function createIdle({ sessions, check, pve, sweep }) {
  const timers = new WeakMap();
  const current = (s, now) => !!s && sessions.get(s.key) === s && s.expires > now && s.ticketUntil > now;
  const isActive = (s) => !!s?.ticket && current(s, Date.now());

  function remove(key) {
    const s = sessions.get(key);
    if (!s) return;
    sessions.delete(key);
    clearTimeout(timers.get(s));
    timers.delete(s);
    s.expires = 0;
    delete s.ticket;
    delete s.csrf;
    delete s.challenge;
  }

  // Close raw VM streams at the deadline, even if no further HTTP request
  // arrives. The existing periodic sweep also covers clock jumps and sleep.
  function arm(s) {
    clearTimeout(timers.get(s));
    const delay = Math.min(s.expires, s.ticketUntil) - Date.now();
    const timer = setTimeout(
      () => {
        if (sessions.get(s.key) !== s) return;
        if (current(s, Date.now())) return arm(s);
        remove(s.key);
        sweep();
      },
      Math.max(1, delay),
    );
    timer.unref();
    timers.set(s, timer);
  }

  function start(key, auth) {
    const now = Date.now();
    const limits = auth.challenge
      ? { expires: now + 2 * minute, ticketUntil: Infinity }
      : {
          minutes: 60,
          expires: now + 60 * minute,
          renewAt: now + 90 * minute,
          ticketUntil: now + 120 * minute,
        };
    const session = { ...auth, key, ...limits, hardStop: now + 1440 * minute };
    sessions.set(key, session);
    arm(session);
    return session;
  }

  function report(s, body) {
    const now = Date.now();
    check(!!s?.ticket && current(s, now), 401, 'Session expired. Sign in again.');
    if (body !== undefined) {
      check(
        Object.keys(body).length === 1 && choices.has(body.minutes),
        400,
        'Choose a supported idle timeout.',
      );
      s.minutes = body.minutes;
      s.expires = Math.min(s.hardStop, s.minutes === 0 ? Infinity : now + s.minutes * minute);
      arm(s);
    }
    return { minutes: s.minutes, remainingMs: s.expires - now };
  }

  async function renew(s, now) {
    // Claim the slot before awaiting the TLS request. At most one renewal can
    // be in flight for this session, even if the upstream takes several ticks.
    s.renewAt = Infinity;
    try {
      const auth = await pve('/access/ticket', null, {
        username: s.username,
        password: s.ticket,
        'new-format': '1',
      });
      if (!isActive(s)) return;
      check(
        auth?.username === s.username &&
          !auth.NeedTFA &&
          typeof auth.ticket === 'string' &&
          auth.ticket.startsWith('PVE:') &&
          !auth.ticket.startsWith('PVE:!') &&
          auth.ticket !== s.ticket &&
          typeof auth.CSRFPreventionToken === 'string' &&
          auth.CSRFPreventionToken.length > 0,
        401,
      );
      const next = { ticket: auth.ticket, csrf: auth.CSRFPreventionToken };
      if (s.atlasOwner) {
        const rights = await pve('/access/permissions?path=%2F', next);
        check(hasOwnerRights(rights), 403);
      }
      if (!isActive(s)) return;
      // Retain object identity for the open consoles, SSH and file channels.
      Object.assign(s, next, { renewAt: now + 90 * minute, ticketUntil: now + 120 * minute });
      arm(s);
    } catch {
      if (sessions.get(s.key) !== s) return;
      remove(s.key);
      sweep();
    }
  }

  function prune() {
    const now = Date.now();
    for (const [key, s] of sessions) {
      if (!current(s, now)) remove(key);
      else if (s.ticket && s.renewAt <= now) void renew(s, now);
    }
    sweep();
  }

  return { start, remove, isActive, report, prune };
}
