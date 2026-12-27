import { isOwner } from './access.js';
import { ask } from './dialogs.js';

const endpoint = '/api/file-access';
const writes = new WeakMap();
const access = (writable) => (writable ? 'Read/write' : 'Read only');
const effective = (row, mode) => (mode === 'default' ? row.defaultWritable : mode === 'write');
const identity = (row) => 'LXC ' + row.vmid + ' · ' + row.node;
const policy = (row, mode) => (mode === 'default' ? 'Default · ' : '') + access(effective(row, mode));

function demoSnapshot(h, change) {
  const saved = h.fileClipboard.demoFilePermissions;
  if (saved && !change) return saved;
  const rows = saved
    ? saved.rows.map((row) =>
        row.vmid === change.vmid && row.node === change.node
          ? { ...row, mode: change.mode, writable: effective(row, change.mode) }
          : row,
      )
    : h
        .guests()
        .filter((g) => g.type === 'lxc' && !g.template)
        .map(({ vmid, node }) => {
          const protectedLxc = !!h.config().protectedIds?.includes(vmid);
          return {
            vmid,
            node,
            mode: 'default',
            writable: !protectedLxc,
            defaultWritable: !protectedLxc,
            locked: false,
            protected: protectedLxc,
          };
        });
  const snapshot = { revision: String(Number(saved?.revision || 0) + 1), rows };
  h.fileClipboard.demoFilePermissions = snapshot;
  return snapshot;
}

export async function showFilePermissions(h, onChange, back) {
  const { modal, overlay, i, esc, request, user, demo } = h;
  const account = user();
  if (!isOwner(h)) return;
  modal(
    'File permissions',
    `<section class="fp">
    <p>These settings apply to <strong>Via host</strong> in File explorer. Power controls stay unchanged.</p>
    <div class="fp-controls">
      <label class="filter">${i('Search', 16)}<input type="search" aria-label="Find a container" placeholder="Name, ID or node" autocomplete="off"></label>
      <button type="button" class="ib" aria-label="Reload permissions" title="Reload permissions">${i('RefreshCw', 16)}</button>
    </div>
    <div class="fp-status" role="status"></div>
    <div class="fp-list" role="list"></div>
  </section>`,
    'fp-dialog',
    `<button type="button" class="textbtn" data-fp-back>${i('ArrowLeft', 15)}Preferences</button>`,
  );
  overlay.scrollTop = 0;
  const root = overlay.querySelector('.fp');
  const valid = () => overlay.open && overlay.contains(root) && account === user();
  const filter = root.querySelector('input'),
    reload = root.querySelector('button');
  const list = root.querySelector('.fp-list'),
    status = root.querySelector('.fp-status');
  let snapshot,
    busy = false;
  overlay.querySelector('[data-fp-back]').onclick = () => {
    if (valid()) back();
  };
  function lock(value) {
    busy = value;
    reload.disabled = value;
    filter.disabled = value || !snapshot;
    for (const select of list.querySelectorAll('select')) select.disabled = value || !snapshot;
  }
  function search() {
    if (!snapshot) return;
    const query = filter.value.trim().toLowerCase();
    let count = 0;
    for (const el of list.children) {
      el.hidden = !el.querySelector('.fp-name').textContent.toLowerCase().includes(query);
      if (!el.hidden) count++;
    }
    status.textContent = !snapshot.rows.length
      ? 'No containers configured for Via host.'
      : count
        ? count + (count === 1 ? ' container' : ' containers')
        : 'No matching containers.';
  }
  function render(data) {
    const names = new Map(
      h
        .guests()
        .filter((g) => g.type === 'lxc')
        .map((g) => [identity(g), g.name]),
    );
    const offset = list.scrollTop;
    list.innerHTML = data.rows
      .map((row, index) => {
        const name = names.get(identity(row)) || 'Container';
        const who = name + ' · ' + identity(row);
        const control = row.locked
          ? `<span class="fp-locked">${i('LockKeyhole', 15)}Read only<small>Host reader cannot write</small></span>`
          : `<div class="select"><select aria-label="File access for ${esc(who)}" data-index="${index}">
           ${['default', 'read', 'write'].map((mode) => `<option value="${mode}"${mode === row.mode ? ' selected' : ''}>${policy(row, mode)}</option>`).join('')}
           </select>${i('ChevronDown', 15)}</div>`;
        return `<div role="listitem" class="fp-row" data-vmid="${esc(row.vmid)}">
          <div class="fp-name"><strong>${esc(name)}</strong><small>${esc(identity(row))}${row.protected ? ' · Protected' : ''}</small></div>
          ${control}</div>`;
      })
      .join('');
    snapshot = data;
    status.classList.remove('fp-error');
    search();
    list.scrollTop = offset;
  }
  function failed(error) {
    snapshot = null;
    status.classList.add('fp-error');
    status.textContent = error.message + ' Reload permissions to try again.';
  }
  async function load() {
    if (busy || !valid()) return;
    lock(true);
    status.classList.remove('fp-error');
    status.textContent = 'Reading permissions…';
    try {
      // A previous dialog may have closed while its change was still being saved.
      if (writes.has(h)) await writes.get(h).catch(() => {});
      if (!valid()) return;
      const data = demo ? demoSnapshot(h) : await request(endpoint, {});
      if (valid()) render(data);
    } catch (e) {
      if (valid()) failed(e);
    } finally {
      if (valid()) lock(false);
    }
  }
  filter.oninput = search;
  reload.onclick = load;
  list.onchange = async (e) => {
    const select = e.target,
      mode = select.value;
    const row = snapshot?.rows[select.dataset.index];
    if (!valid() || !row || !select.matches('select')) return;
    select.value = row.mode;
    if (busy || row.locked || mode === row.mode || !['default', 'read', 'write'].includes(mode)) return;
    const who = select.closest('.fp-row').querySelector('strong').textContent + ' · ' + identity(row);
    const writable = effective(row, mode);
    const reason = writable
      ? 'Atlas can upload, edit, move and delete files inside this container.'
      : 'Atlas can browse and download files only.';
    lock(true);
    try {
      const ok = await ask(
        who +
          '\n\n' +
          (mode === 'default' ? 'Restore the Via host default' : 'Set Via host access') +
          ' to ' +
          access(writable) +
          '? ' +
          reason +
          (row.protected ? ' Power controls stay locked.' : ''),
        {
          title: 'Change file permissions?',
          confirmLabel: mode === 'default' ? 'Restore default' : writable ? 'Allow changes' : 'Set read only',
        },
      );
      if (!ok || !valid()) return;
      const { vmid, node } = row;
      const body = { revision: snapshot.revision, vmid, node, mode, confirm: true };
      status.textContent = 'Saving permissions for LXC ' + vmid + '…';
      const write = demo ? Promise.resolve(demoSnapshot(h, body)) : request(endpoint, body);
      writes.set(h, write);
      const data = await write;
      if (user() !== account) return;
      if (valid()) {
        render(data);
        const saved = data.rows.find((r) => r.vmid === vmid && r.node === node);
        if (saved) status.textContent = 'Saved · LXC ' + vmid + ' · ' + access(saved.writable);
      }
      onChange(data, vmid);
    } catch (e) {
      if (valid()) failed(e);
    } finally {
      writes.delete(h);
      if (valid()) {
        lock(false);
        list.querySelector('[data-vmid="' + row.vmid + '"] select')?.focus({ preventScroll: true });
      }
    }
  };
  await load();
}
