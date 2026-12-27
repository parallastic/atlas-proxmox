import { isOwner } from './access.js';

// Atlas reads local reports and may request a fresh check. A privileged user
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
  if (status === 'pending' && data.helper === 2 && expected === 'available')
    return { installed, checkedAt, latest, status };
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
    (mode !== 'lxc' && target) ||
    (Object.hasOwn(data, 'helper') && data.helper !== 2) ||
    (data.helper === 2 && (data.signed !== true || typeof data.docsOnly !== 'boolean' ||
      (data.docsOnly && mode !== 'lxc'))) ||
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
  function schedule(run) {
    clearTimeout(run.timer);
    if (!current(run) || document.hidden) return;
    const remaining = Math.max(0, every - (Date.now() - run.last));
    if (remaining > 0 && remaining <= every) run.timer = setTimeout(() => schedule(run), remaining);
    else read(run);
  }
  function start() {
    stop();
    if (!isOwner(h)) return;
    const run = (active = { owner: h.user(), hooks: new AbortController(), last: 0 });
    document.addEventListener('visibilitychange', () => schedule(run), { signal: run.hooks.signal });
    schedule(run);
  }
  function stop() {
    active?.hooks.abort();
    clearTimeout(active?.timer);
    active = null;
    paint();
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
        const info = statusOf(data, version);
        run.info = {
          ...info, modern: data?.helper === 2, signed: !!info.latest && data?.helper === 2 && data.signed === true,
          manual: data?.manual === true, docsOnly: data?.docsOnly === true, reason: data?.reason,
        };
        paint();
        schedule(run);
        return run.info;
      });
    return run.pending;
  }

  async function show() {
    const run = active;
    if (!current(run)) return;
    h.modal('Atlas updates', '<div data-ar-result><p role="status">Reading release status…</p></div>' +
      '<div class="ar-actions"><button type="button" class="thin" data-ar-refresh hidden></button>' +
      '<small role="status" data-ar-status></small></div>', 'atlas-release-dialog');
    const body = overlay.querySelector('[data-ar-result]');
    const refresh = overlay.querySelector('[data-ar-refresh]');
    const note = overlay.querySelector('[data-ar-status]');
    const open = () => current(run) && body.isConnected && overlay.open;
    function draw(info) {
      if (!open()) return;
      details(run, body, info);
      refresh.hidden = false;
      refresh.disabled = false;
      refresh.innerHTML = i('RefreshCw', 15) + (info.manual ? ' Check now' : ' Refresh status');
    }
    draw(await read(run));
    refresh.onclick = async () => {
      if (!open() || refresh.disabled) return;
      refresh.disabled = true;
      const { checkedAt, manual } = run.info;
      note.textContent = manual ? 'Checking GitHub…' : 'Reading local status…';
      if (!manual) {
        draw(await read(run));
        note.textContent = 'Local status refreshed.';
        return;
      }
      const result = await h.request('/api/atlas-release/check', {}, run.owner).catch(() => null);
      if (!open()) return;
      if (result?.state === 'queued') {
        // Only a user-requested check polls locally, while this dialog is visible.
        for (const delay of [1, 2, 4, 8, 12, 12, 12, 12, 12, 12, 14]) {
          await new Promise(resolve => setTimeout(resolve, delay * 1000));
          if (!open()) return;
          if (document.hidden) break;
          const info = await read(run);
          if (!open()) return;
          if (info.checkedAt && info.checkedAt !== checkedAt) {
            draw(info);
            note.textContent = 'Check complete.';
            return;
          }
        }
        note.textContent = 'Still waiting. Reopen Atlas updates for the result.';
      } else if (result?.state === 'cooldown') {
        const seconds = Math.min(60, Math.max(1, Math.ceil(Number(result.retryAfter) || 60)));
        note.textContent = 'Try again in ' + seconds + ' seconds.';
      } else {
        note.textContent = 'Request unavailable. Check atlas-release.path on the Atlas server.';
      }
      if (open()) draw(await read(run));
    };
  }

  function details(run, body, info) {
    const { installed, status, latest, checkedAt, command, node, vmid, signed, modern, docsOnly } = info;
    const checked = checkedAt
      ? '<small>Last GitHub check ' + esc(new Date(checkedAt).toLocaleString()) + '</small>' : '';
    const cadence = status === 'disabled' && !info.manual ? '' : '<small>' + (modern
      ? 'Automatic checks run about every 12 minutes.' : 'Refresh status reads the local report. Older helpers check GitHub hourly.') + '</small>';
    const assurance = signed ? '<small>SSH signature verified for v' + latest +
      (docsOnly ? '. Only documentation differs on main.' : '.') + '</small>'
      : !modern && checkedAt ? '<small>Legacy checker. Run setup-release.sh --refresh from a trusted, reviewed checkout for signature checks.</small>'
      : '';
    if (!command) {
      const failure = {
        connection: 'GitHub did not return a release. Check the deploy key, network and release service log.',
        changed: 'The release tag and main differ. Wait for publication to finish, then check again.',
        signature: 'The release signature could not be verified. Review the tag and trusted signer before updating.',
        configuration: 'Check the installed release target and the atlas-release.service log.',
      };
      const detail = {
        current: 'You’re running the latest release.',
        ahead: 'This version is newer than the latest release on GitHub.',
        disabled: 'No release report is available. Check setup-release.sh and the release timer on the Atlas server.',
        unavailable: Object.hasOwn(failure, info.reason) ? failure[info.reason] : 'Atlas could not read a verified release report. Check atlas-release.service.',
        stale: 'The report is out of date. Check atlas-release.timer on the Atlas server.',
        pending: docsOnly ? 'The checkout updater requires main to match the signed tag. Wait for the next matching release.'
          : 'This release predates signed tags. Review the release manually.',
      }[status];
      body.innerHTML = '<div class="ar-version"><strong>Atlas v' + installed + '</strong></div>' +
        '<p>' + detail + '</p>' + checked + assurance + cadence;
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
    body.innerHTML = `
      <div class="ar-version"><strong>v${installed} ${i('ArrowRight', 16)} <span>v${latest}</span></strong>
        <a href="https://github.com/parallastic/atlas-proxmox/releases/tag/v${latest}" target="_blank" rel="noopener noreferrer">Release notes ${i('ExternalLink', 14)}</a></div>
      ${checked}${assurance}
      <p class="ar-impact">${i('TriangleAlert', 17)}<span>Finish transfers and save work first. Restarting Atlas disconnects every console and signs everyone out.</span></p>
      <p>${target} Verify the commit ID against a trusted source before running it.</p>
      <code tabindex="0" aria-label="Update command">${esc(command)}</code>
      <p>${note}</p>
      <div class="ar-actions">
      <button type="button" class="${ready ? 'thin' : 'primary'}" data-ar-copy>${i('Copy', 15)} Copy command</button>
      ${ready ? '<button type="button" class="primary" data-ar-shell>' + i('SquareTerminal', 16) + ' Copy &amp; open Host Shell</button>' : ''}
      </div>${cadence}`;
    const code = overlay.querySelector('code');
    const validAction = () =>
      current(run) && overlay.open && code.isConnected && run.info?.command === command &&
      Date.now() - run.last < every;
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
