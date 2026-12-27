// A session is shared by tabs. Only deliberate input posts activity. On a
// local deadline ask the server whether a different tab extended the session.
const values = new Set([5, 10, 15, 30, 45, 60, 90, 120, 240, 480, 720, 1440, 0]);
export function trackActivity({ request, login, read, save, demo }) {
  let active;
  const key = (name) => 'idle.' + name;
  const preference = (name) => {
    const value = read(key(name), 60);
    return values.has(value) ? value : 60;
  };
  function stop() {
    if (!active) return;
    active.hooks.abort();
    clearTimeout(active.timer);
    clearTimeout(active.delayed);
    active = null;
  }
  function schedule(run, response) {
    if (run !== active || !values.has(response?.minutes)) return;
    run.minutes = response.minutes;
    clearTimeout(run.timer);
    if (!run.minutes) {
      run.until = Infinity;
      return;
    }
    run.until = Date.now() + response.remainingMs;
    run.timer = setTimeout(() => verify(run), Math.max(1, response.remainingMs));
  }
  async function verify(run) {
    if (active !== run || run.checking) return;
    run.checking = true;
    const version = run.version;
    try {
      const state = await request('/api/idle', undefined, run.name);
      if (run.version === version) schedule(run, state);
    } catch {
      if (run === active && Date.now() >= run.until) login('Session expired. Sign in again.');
    } finally {
      run.checking = false;
    }
  }
  async function signal(run, minutes) {
    if (run !== active) return;
    clearTimeout(run.delayed);
    run.delayed = null;
    const version = ++run.version;
    run.sent = Date.now();
    const state = await request('/api/activity', { minutes }, run.name);
    if (active === run && version === run.version) schedule(run, state);
  }
  function start(name, fresh = false) {
    stop();
    const run = (active = {
      name,
      hooks: new AbortController(),
      version: 0,
      minutes: preference(name),
      sent: 0,
      until: Date.now() + 3600000,
    });
    if (demo) return;
    if (fresh) signal(run, run.minutes).catch(() => verify(run));
    else verify(run);
    const options = { capture: true, passive: true, signal: run.hooks.signal };
    function input(event) {
      if (!event.isTrusted || document.hidden || run !== active || run.minutes === 0) return;
      const now = Date.now();
      if (now >= run.until) {
        verify(run);
        return;
      }
      // Throttle long scrolls and key repeats, flush one final event after a burst.
      if (now - run.sent >= 20000) signal(run, run.minutes).catch(() => {});
      else {
        clearTimeout(run.delayed);
        run.delayed = setTimeout(() => signal(run, run.minutes).catch(() => {}), 1200);
      }
    }
    for (const kind of [
      'pointerdown',
      'pointermove',
      'keydown',
      'wheel',
      'paste',
      'drop',
      'touchstart',
      'beforeinput',
    ])
      document.addEventListener(kind, input, options);
    document.addEventListener(
      'visibilitychange',
      () => {
        if (!document.hidden) verify(run);
      },
      options,
    );
    window.addEventListener('pageshow', () => verify(run), options);
    window.addEventListener(
      'storage',
      (e) => {
        if (e.key === 'atlas.' + key(name)) {
          clearTimeout(run.delayed);
          verify(run);
        }
      },
      options,
    );
  }
  async function set(minutes) {
    const run = active;
    if (!run || !values.has(minutes)) throw Error('Choose a supported timeout.');
    if (!demo) await signal(run, minutes);
    if (run !== active) return;
    run.minutes = minutes;
    save(key(run.name), minutes);
  }
  return { start, stop, set, get: () => active?.minutes ?? 60 };
}
