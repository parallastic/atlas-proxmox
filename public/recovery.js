import { isOwner } from './access.js';
import { ask } from './dialogs.js';

const demoData = new Map();
export const clearRecoveryDemo = () => demoData.clear();
export function canRecover(g, kind, h) {
  if (!g || !['lxc', 'qemu'].includes(g.type) || g.template) return false;
  if (kind === 'restore') return true;
  const config = h.config();
  if (config.protectedIds?.includes(+g.vmid)) return false;
  if (kind === 'snapshot') return h.demo || !!config.snapshotEnabled;
  return kind === 'backup' && (h.demo || (!!config.backupEnabled && isOwner(h)));
}

export function demoRecoverySnapshots(g) {
  if (!demoData.has(g.vmid))
    demoData.set(g.vmid, [
      {
        name: 'before_update',
        description: 'Before the last package update',
        snaptime: Math.floor(Date.now() / 1000) - 86400,
        ready: true,
      },
    ]);
  return demoData.get(g.vmid);
}

function demoAction(g, b) {
  const snapshots = demoRecoverySnapshots(g);
  if (b.action === 'review')
    return {
      status: g.status,
      name: g.name,
      snapshots,
      allocated: g.maxdisk,
      stores: [{ id: 'lab-backups', kind: 'dir', free: 268435456000 }],
    };
  if (b.action === 'snapshot' || b.action === 'safety') {
    const name = b.action === 'safety' ? 'AtlasBefore_' + Date.now().toString(36) : b.snapname;
    if (snapshots.some((s) => s.name === name)) throw Error('This snapshot name already exists.');
    snapshots.unshift({
      name,
      description: b.description || 'Before restoring ' + b.snapname,
      snaptime: Math.floor(Date.now() / 1000),
      ready: true,
    });
    return { state: 'complete', safety: name };
  }
  return { state: 'complete' };
}

export async function showRecovery(g, kind, h) {
  if (!canRecover(g, kind, h)) return;
  const { modal, overlay, i, esc, bytes, demo } = h;
  const account = h.user(),
    target = h.target(g);
  const request = (b) => (demo ? demoAction(g, b) : h.request('/api/recovery', { ...target, ...b }));
  const labels = {
    snapshot: 'Take snapshot',
    backup: 'Back up',
    restore: 'Snapshots & restore',
    safety: 'Take safety snapshot',
  };
  modal(
    labels[kind],
    '<section class="rc-body"><p role="status">Checking the machine…</p></section>',
    'rc-dialog',
  );
  const root = overlay.querySelector('.rc-body');
  const valid = () => overlay.open && overlay.contains(root) && h.user() === account;
  const q = (selector) => root.querySelector(selector);
  const when = (s) => (s.snaptime ? new Date(s.snaptime * 1000).toLocaleString() : 'Time unavailable');
  const button = (id, text, cls = 'thin', disabled = false) =>
    `<button type="button" class="${cls}" data-rc="${id}" ${disabled ? 'disabled' : ''}>${text}</button>`;
  const bind = (id, fn) => {
    const b = q('[data-rc="' + id + '"]');
    if (b) b.onclick = fn;
    return b;
  };
  let info,
    token,
    inFlight = false;
  const name = () =>
    (info?.name || g.name || 'Machine') + ' · ' + (g.type === 'qemu' ? 'VM ' : 'LXC ') + g.vmid + ' · ' + g.node;
  function draw(html) {
    if (!valid()) return;
    overlay.scrollTop = 0;
    root.innerHTML = `<div class="rc-id"><strong>${esc(name())}</strong><span>${esc(info?.status || '')}${demo ? ' · Demo' : ''}</span></div>${html}`;
    bind('close', () => overlay.close());
    bind('reload', () => showRecovery(g, kind, h));
    bind('list', () => showRecovery(g, 'restore', h));
  }
  function failed(e, changed = false) {
    draw(`<div role="alert" class="rc-danger"><strong>${changed ? 'Verify the task in Task history' : 'Review unavailable'}</strong><p>${esc(e.message)}</p>${changed ? '<p>Check the outcome before trying again. Atlas will not repeat the request.</p>' : ''}</div>
      <div class="rc-buttons">${button('close', 'Close')}${button('reload', 'Review again')}</div>`);
  }
  async function run(action, body = {}, selected) {
    if (!valid() || inFlight) return;
    inFlight = true;
    try {
      draw(`<p role="status">Requesting ${esc(labels[action].toLowerCase())}…</p>`);
      let r = await request({ action, token, confirm: true, ...body });
      if (!valid()) return;
      const safety = action === 'safety';
      if (r.state === 'running') {
        draw(`<p role="status">Proxmox is running this task. You can follow it in Task history.</p>
        <p>${safety ? 'Closing this dialog ends the restore workflow. No rollback has started.' : 'Closing this dialog leaves the task running.'}</p>
        <div class="rc-buttons">${button('close', 'Close')}</div>`);
        for (let count = 0; count < 180 && r.state === 'running'; count++) {
          await new Promise((res) => setTimeout(res, count < 5 ? 1250 : count < 25 ? 3000 : 8000));
          if (!valid()) return;
          const outcome = await request({ action: 'status', token: r.token });
          if (!valid()) return;
          r = { ...r, ...outcome };
        }
      }
      if (r.state !== 'complete')
        throw Error(
          (r.state === 'failed'
            ? 'Proxmox reported a task failure.'
            : 'The task is taking longer than expected.') + (safety ? ' No rollback was started.' : ''),
        );
      if (safety) {
        if (!r.safety || (!demo && !r.token))
          throw Error('Safety snapshot could not be verified. No rollback was started.');
        token = r.token;
        return warning(selected, r.safety);
      }
      draw(`<p class="rc-ok" role="status">${i('CircleCheck', 18)}${demo ? 'Simulation complete' : { restore: 'Snapshot restored', backup: 'Backup completed', snapshot: 'Snapshot created' }[action]}</p>
      <p>${action === 'restore' ? 'Check the power state, connections and services before resuming work.' : action === 'backup' ? 'Check the archive and test restores before relying on this backup.' : 'This snapshot uses the same storage as your machine.'}</p>
      <div class="rc-buttons">${action !== 'backup' ? button('list', 'View snapshots') : ''}${button('close', 'Done', 'primary')}</div>`);
      if (!demo && action === 'restore') void h.refresh?.();
    } catch (e) {
      if (valid()) failed(e, true);
    } finally {
      inFlight = false;
    }
  }
  function take() {
    draw(`<p>Save the current configuration and supported disks. Running workloads may pause briefly. This snapshot excludes RAM and uses the same underlying storage.</p>
      <label class="rc-field">Snapshot name<input name="snapname" maxlength="40" placeholder="before_update" autocomplete="off" spellcheck="false"></label>
      <label class="rc-field">Description <textarea rows="3" maxlength="500" placeholder="What are you about to change?"></textarea></label>
      <p class="rc-hint" role="status"></p>
      <div class="rc-buttons">${button('close', 'Cancel')}${button('snapshot', 'Take snapshot', 'primary', true)}</div>`);
    const input = q('input');
    const submit = bind('snapshot', async () => {
      const snapname = input.value.trim(),
        description = q('textarea').value.trim();
      if (
        await ask(name() + '\n\nSave the current configuration and supported disks as ' + snapname + '?', {
          title: 'Take snapshot?',
          confirmLabel: 'Take snapshot',
        })
      )
        await run('snapshot', { snapname, description });
    });
    input.oninput = () => {
      const text = input.value.trim();
      const issue = !/^[A-Za-z][A-Za-z0-9_-]{1,39}$/.test(text)
        ? 'Use 2–40 letters, numbers, underscores or hyphens. Start with a letter.'
        : text === 'current'
          ? 'Proxmox reserves this name.'
          : info.snapshots.some((s) => s.name === text)
            ? 'That name is already taken.'
            : '';
      q('.rc-hint').textContent = issue;
      submit.disabled = !!issue;
    };
    input.focus();
  }
  function backup() {
    if (!info.stores.length)
      return draw(
        '<p>No active backup storage on this node. Check Storage for a destination that accepts backups.</p>' +
          button('close', 'Close'),
      );
    const space = (s) => (s.free == null ? 'Free space unknown' : bytes(s.free) + ' free');
    draw(`<p>Save this machine on backup storage using Proxmox snapshot mode. A running container may pause. Excluded disks and bind mounts are omitted. This job leaves older backups in place.</p>
    <label class="rc-field">Backup destination<div class="select"><select aria-label="Backup destination"><option value="">Choose a destination</option>
    ${info.stores.map((s) => `<option value="${esc(s.id)}" ${s.free === 0 ? 'disabled' : ''}>${esc(s.id)} · ${esc(space(s))}</option>`).join('')}</select>${i('ChevronDown', 15)}</div></label>
    <p>Estimated disk allocation · ${info.allocated ? bytes(info.allocated) : 'Unknown'}. Actual archive size depends on included data and compression.</p>
    <div class="rc-risk"></div><div class="rc-buttons">${button('close', 'Cancel')}${button('backup', 'Back up now', 'primary', true)}</div>`);
    const pick = q('select'),
      choose = () => info.stores.find((s) => s.id === pick.value);
    const submit = bind('backup', async () => {
      const s = choose();
      if (!s) return;
      if (
        await ask(
          name() +
            '\n\nBack up to ' +
            s.id +
            ' (' +
            space(s) +
            ')?' +
            (s.low ? ' A full disk could interrupt other services.' : ''),
          { title: 'Start backup?', confirmLabel: 'Back up now', danger: !!s.low },
        )
      )
        await run('backup', { storage: s.id, acceptSpaceRisk: !!s.low });
    });
    pick.onchange = () => {
      const s = choose();
      submit.disabled = !s || !!s.low || s.free === 0;
      q('.rc-risk').innerHTML = s?.low
        ? `<div role="alert" class="rc-danger"><strong>Check available space</strong><p>Capacity is unknown, below 10 GiB or below the estimated disk allocation. Filling a shared or system disk can interrupt other services. Choose a larger destination if possible.</p><label><input type="checkbox"> I verified there is room for this backup and other workloads.</label></div>`
        : '';
      if (s?.low) q('.rc-risk input').onchange = (e) => (submit.disabled = !e.target.checked || s.free === 0);
    };
  }
  function warning(s, safety = '') {
    const phrase = 'RESTORE ' + g.vmid + ' ' + s.name;
    draw(`<div role="alert" class="rc-danger">
      <h3>${i('TriangleAlert', 22)} Restore will overwrite current data</h3>
      <p>Return <strong>${esc(name())}</strong> to <strong>${esc(s.name)}</strong> from ${esc(when(s))}. All later changes on included disks and in machine settings will be lost.</p>
      <p>${info.status === 'running' ? 'This machine can be forcibly stopped. Unsaved work and active connections can be lost. Shut it down cleanly first if possible. ' : ''}${s.ram ? 'This snapshot contains RAM. The VM will automatically start with its saved memory.' : 'Atlas will leave the machine stopped unless Proxmox resumes saved RAM or a high availability policy starts it.'}</p>
      <p>External storage and bind mounts may retain newer data. Services using that data can become inconsistent. Verify an independent backup before proceeding.</p>
    </div>
    ${
      safety
        ? `<p class="rc-ok">${i('CircleCheck', 18)} Safety snapshot verified · ${esc(safety)}</p>`
        : `<div class="rc-safety"><strong>Keep a way back</strong><p>Take a disk snapshot of the current state first. Some storage, including ZFS, may then block rollback to an older snapshot. Atlas never removes newer snapshots to force a restore.</p>
      ${button('safety', 'Take safety snapshot', 'primary')}
      <label><input type="checkbox" name="skip"> I accept the loss of current data without a new safety snapshot.</label></div>`
    }
      <div class="rc-gate" ${safety ? '' : 'hidden'}><label class="rc-field">Type <strong>${esc(phrase)}</strong> to confirm<input name="phrase" autocomplete="off" spellcheck="false" autocapitalize="off"></label></div>
      <div class="rc-buttons">${button('list', 'Back to snapshots')}${button('restore', 'Overwrite and restore', 'restart-confirm', true)}</div>`);
    const input = q('input[name=phrase]'),
      skip = q('[name=skip]');
    const restore = bind('restore', () => {
      if (input.value === phrase && (safety || skip.checked))
        run('restore', { snapname: s.name, skipSafety: !safety, confirmation: input.value });
    });
    const protect = bind('safety', () => run('safety', { snapname: s.name }, s));
    input.oninput = () => (restore.disabled = input.value !== phrase);
    if (skip)
      skip.onchange = () => {
        protect.disabled = skip.checked;
        q('.rc-gate').hidden = !skip.checked;
        restore.disabled = true;
        input.value = '';
        if (skip.checked) input.focus();
      };
  }
  function list() {
    const cfg = h.config();
    const allowed =
      !info.unavailable &&
      !cfg.protectedIds?.includes(+g.vmid) &&
      (demo || (cfg.rollbackEnabled && cfg.snapshotEnabled && cfg.powerEnabled && isOwner(h)));
    draw(`<div class="rc-buttons">${canRecover(g, 'snapshot', h) ? button('new', 'Take snapshot') : ''}${canRecover(g, 'backup', h) ? button('backup', 'Back up') : ''}</div>
      ${allowed ? '' : '<p>Snapshot restore is locked. Check the machine state, protection and administrator settings.</p>'}
      <p>${info.snapshots.length ? info.snapshots.length + ' snapshot' + (info.snapshots.length === 1 ? '' : 's') + ' · Newest first' : 'No snapshots yet.'}</p>
      ${info.snapshots
        .map(
          (
            s,
            j,
          ) => `<article class="rc-item"><div><strong>${esc(s.name)}</strong><small>${esc(when(s))}${s.ram ? ' · Includes RAM' : ''}${s.pending ? ' · In progress' : !s.ready ? ' · Review in Proxmox' : ''}</small>
        ${s.description ? `<p>${esc(s.description)}</p>` : ''}</div>
        ${allowed && s.ready ? button('review' + j, 'Restore…', 'restart-confirm') : ''}</article>`,
        )
        .join('')}`);
    bind('new', () => showRecovery(g, 'snapshot', h));
    bind('backup', () => showRecovery(g, 'backup', h));
    info.snapshots.forEach((s, j) => bind('review' + j, () => warning(s)));
  }
  try {
    info = await request({ action: 'review', kind });
    if (!valid()) return;
    token = info.token;
    if (info.unavailable && kind !== 'restore')
      throw Error('This machine is locked or its current state could not be verified.');
    ({ snapshot: take, backup, restore: list })[kind]();
  } catch (e) {
    if (valid()) failed(e);
  }
}
