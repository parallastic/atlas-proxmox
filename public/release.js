import { isOwner } from './access.js';

// The only Atlas request here reads release metadata. A privileged user
// runs the reviewed command in a terminal, never through a web endpoint.
const version = /^(?:0|[1-9]\d{0,15})(?:\.(?:0|[1-9]\d{0,15})){2}$/;
const valid = (v) =>
  typeof v === 'string' && version.test(v) && v.split('.').every((n) => Number.isSafeInteger(Number(n)));
const newer = (a, b) => {
  const parts = b.split('.').map(Number);
  return (
    a
      .split('.')
      .map((n, k) => Number(n) - parts[k])
      .find(Boolean) > 0
  );
};

function statusOf(data, fallback) {
  const installed = valid(data?.installed) ? data.installed : fallback;
  const checkedAt =
    Number.isSafeInteger(data?.checkedAt) && data.checkedAt > 0 && data.checkedAt < 8640000000000000
      ? data.checkedAt
      : null;
  const unknown = { installed, checkedAt, status: 'unavailable' };
  if (!valid(data?.installed)) return unknown;
  const { latest, status, mode, vmid, node, commit } = data;
  if (['disabled', 'stale', 'unavailable'].includes(status)) return { ...unknown, status };
  if (!valid(latest) || !checkedAt) return unknown;
  const expected = latest === installed ? 'current' : newer(latest, installed) ? 'available' : 'ahead';
  if (status !== expected) return unknown;
  if (status !== 'available') return { installed, checkedAt, latest, status };
  const target =
    typeof node === 'string' &&
    /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(node) &&
    Number.isInteger(vmid) &&
    vmid >= 100 &&
    vmid <= 999999999;
  if (
    !['lxc', 'native', 'compose'].includes(mode) ||
    (!target && (node != null || vmid != null)) ||
    typeof commit !== 'string' ||
    !/^[a-f\d]{40}$/.test(commit) ||
    /^0+$/.test(commit)
  )
    return unknown;

  const prefix = mode === 'lxc' && target ? 'pct exec ' + vmid + ' -- ' : '';
  // The source updater exits successfully on cancellation, too. Launch the
  // native wizard only if the checkout is actually at the reviewed commit.
  const command =
    mode === 'lxc'
      ? prefix + '/usr/local/sbin/atlas-upgrade --expect ' + commit
      : mode === 'native'
        ? `bash update.sh --source-only --expect ${commit} && test "$(git rev-parse HEAD)" = ${commit} && bash setup.sh --update-lxc`
        : 'bash update.sh --expect ' + commit;
  return { installed, checkedAt, latest, status, command, node: prefix ? node : null, vmid };
}

export function createReleaseNotice(h, desk, version) {
  const { i, btn, overlay, esc } = h;
  const every = 5 * 60_000;
  let active;

  function paint() {
    const latest = active?.info?.status === 'available' && isOwner(h) && active.info.latest;
    const prior = document.querySelector('header .atlas-upgrade');
    if (prior && prior.dataset.release === latest) return;
    prior?.remove();
    if (!latest) return;
    const label = 'Atlas v' + latest + ' update available';
    document
      .querySelector('header .searchbar')
      ?.insertAdjacentHTML(
        'beforebegin',
        btn(
          'atlasRelease',
          i('ArrowDownToLine', 15) + '<span>Update available</span><b>v' + latest + '</b>',
          'atlas-upgrade',
          'aria-label="' + label + '" title="' + label + '" data-release="' + latest + '"',
        ),
      );
  }
  function start() {
    stop();
    if (!isOwner(h)) return;
    const run = (active = { owner: h.user(), hooks: new AbortController() });
    function poll() {
      if (active === run && !document.hidden && (!run.last || Date.now() - run.last >= every)) read(run);
    }
    document.addEventListener('visibilitychange', poll, { signal: run.hooks.signal });
    poll();
  }
  function stop() {
    active?.hooks.abort();
    clearTimeout(active?.timer);
    active = null;
  }
  function current(run) {
    return !!run && active === run && run.owner === h.user() && isOwner(h);
  }
  function read(run) {
    if (run.pending) return run.pending;
    clearTimeout(run.timer);
    run.pending = h
      .request('/api/atlas-release', undefined, run.owner)
      .catch(() => null)
      .then((data) => {
        if (!current(run)) return;
        run.pending = null;
        run.last = Date.now();
        run.info = statusOf(data, version);
        paint();
        run.timer = setTimeout(() => {
          if (current(run) && !document.hidden) read(run);
        }, every);
        return run.info;
      });
    return run.pending;
  }

  async function show() {
    const run = active;
    if (!current(run)) return;
    h.modal('Atlas updates', '<p role="status">Checking for updates…</p>', 'atlas-release-dialog');
    const loading = overlay.querySelector('[role=status]');
    const info = await read(run);
    if (!current(run) || !loading?.isConnected || !overlay.open) return;
    const { installed, status, latest, checkedAt, command, node, vmid } = info;
    const checked = checkedAt
      ? '<small>Last checked ' + esc(new Date(checkedAt).toLocaleString()) + '</small>'
      : '';
    if (!command) {
      const detail = {
        current: 'You’re running the latest release.',
        ahead: 'This version is newer than the latest release on GitHub.',
        disabled:
          'Release checks are off. An administrator can enable them with setup-release.sh from a trusted Atlas checkout.',
        unavailable:
          'Atlas could not verify the latest release. Check the release service and its GitHub access.',
        stale: 'The last GitHub check is out of date. Check the release timer before updating.',
      }[status];
      loading.parentElement.innerHTML =
        '<div class="ar-version"><strong>Atlas v' +
        installed +
        '</strong>' +
        checked +
        '</div><p>' +
        detail +
        '</p>';
      return;
    }
    const canOpen = () => node && h.canHostShell(node) && desk.slots() < 12;
    const target = node
      ? 'Run as root on <strong>' + esc(node) + '</strong> to update Atlas in LXC ' + vmid + '.'
      : command.startsWith('/')
        ? 'Run as root inside the Atlas container.'
        : 'Run in your trusted Atlas Git checkout with administrator privileges.';
    const ready = canOpen();
    const note = ready
      ? 'Paste the command in the new shell and confirm the update. Use sudo only if authorized.'
      : node
        ? 'Paste the command in an authorized host terminal and confirm the update.'
        : 'Review the terminal prompts before confirming.';
    loading.parentElement.innerHTML = `
      <div class="ar-version"><strong>v${installed} ${i('ArrowRight', 16)} <span>v${latest}</span></strong>
        <a href="https://github.com/parallastic/atlas-proxmox/releases/tag/v${latest}" target="_blank" rel="noopener noreferrer">Release notes ${i('ExternalLink', 14)}</a></div>
      ${checked}
      <p class="ar-impact">${i('TriangleAlert', 17)}<span>Finish transfers and save work first. Restarting Atlas disconnects every console and signs everyone out.</span></p>
      <p>${target} Verify the commit ID against a trusted source before running it.</p>
      <code tabindex="0" aria-label="Update command">${esc(command)}</code>
      <p>${note}</p>
      <div class="ar-actions">
      <button type="button" class="${ready ? 'thin' : 'primary'}" data-ar-copy>${i('Copy', 15)} Copy command</button>
      ${ready ? '<button type="button" class="primary" data-ar-shell>' + i('SquareTerminal', 16) + ' Copy &amp; open Host Shell</button>' : ''}
      </div>`;
    const code = overlay.querySelector('code');
    const validAction = () =>
      current(run) && overlay.open && code.isConnected && run.info?.command === command;
    async function copy(open) {
      if (!validAction()) return show();
      try {
        await navigator.clipboard.writeText(command);
      } catch {
        if (validAction()) {
          code.focus();
          window.getSelection()?.selectAllChildren(code);
          h.toast('Use Ctrl+C or ⌘C to copy the selected command.');
        }
        return;
      }
      if (!validAction()) return;
      if (!open || !canOpen()) return h.toast('Update command copied.');
      overlay.close();
      h.go('consoles', { node });
      const id = desk.add({ vmid: 'node:' + node }, { duplicate: true });
      if (id != null) h.consoleSelected(id);
      h.toast('Command copied. Check the host and paste when ready.');
    }
    overlay.querySelector('[data-ar-copy]').onclick = () => copy(false);
    if (ready) overlay.querySelector('[data-ar-shell]').onclick = () => copy(true);
  }
  return { start, stop, paint, show };
}
