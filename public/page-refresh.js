// An available release on GitHub says nothing about the code running here.
// Only the authenticated gateway can tell a signed-in tab to replace its page.
export const validVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);
export function freshPage(version) {
  const url = new URL(location.href);
  url.searchParams.set('atlasRefresh', version + '-' + Date.now());
  return url;
}

export function watchPage({ version, readConfig, sync, blocked, notice }) {
  const hooks = new AbortController();
  const { signal } = hooks;
  let checking = false, retry;
  function stop() {
    hooks.abort();
    window.clearInterval(timer);
    window.clearTimeout(retry);
    notice.hidden = true;
    notice.textContent = '';
  }
  function refresh(pending) {
    if (signal.aborted || document.hidden) return;
    const reason = blocked();
    if (reason) {
      const message = 'Atlas v' + pending + ' is installed. ' + reason + ' This tab will refresh automatically.';
      if (notice.textContent !== message) notice.textContent = message;
      notice.hidden = false;
      retry = window.setTimeout(() => refresh(pending), 2000);
      return;
    }
    stop();
    location.replace(freshPage(pending).href);
  }
  async function check(event) {
    if (document.hidden || checking || signal.aborted) return;
    checking = true;
    window.clearTimeout(retry);
    try {
      const data = await readConfig().catch(() => null);
      // Keep the workspace in place during a gateway restart or network outage.
      if (!data || signal.aborted || document.hidden) return;
      if (validVersion(version) && validVersion(data?.atlasVersion) && data.atlasVersion !== version) {
        refresh(data.atlasVersion);
      } else {
        notice.hidden = true;
        sync(data, !!event);
      }
    } finally {
      checking = false;
    }
  }
  // Keep this independent of dashboard polling, which may be set to Manual.
  const timer = window.setInterval(check, 60000);
  document.addEventListener('visibilitychange', check, { signal });
  window.addEventListener('focus', check, { signal });
  window.addEventListener('online', check, { signal });
  window.addEventListener('pageshow', event => { if (event.persisted) check(event); }, { signal });
  return stop;
}
