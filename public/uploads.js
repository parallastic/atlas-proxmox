import { disabledAttrs, setDisabled } from './page-help.js';
import { ask } from './dialogs.js';

// Keep transfer and filter state separate from the app's periodic page renders.
const kinds = {
  iso: ['ISO image', 'CircleDot', '.iso'],
  vztmpl: ['LXC template', 'Box', '.tar.gz,.tar.xz,.tar.zst'],
  import: ['VM import', 'Monitor', '.ova,.qcow2,.raw,.vmdk'],
  backup: ['Backup', 'Archive'],
  images: ['Disk image', 'HardDrive'],
  rootdir: ['Container volume', 'Container'],
  snippets: ['Snippet', 'Layers'],
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Stage an ordinary ISO through the same authenticated transfer endpoint used
// for installer images. A task ID alone does not imply the media is ready.
export async function uploadDisc(request, { node, storage, vmid, blob, progress = () => {} }) {
  const filename = 'atlas-files-' + vmid + '-' + crypto.randomUUID().replaceAll('-', '') + '.iso';
  const volid = storage + ':iso/' + filename;
  const { id, chunkSize } = await request('/api/upload/start', {
    node,
    storage,
    filename,
    content: 'iso',
    size: blob.size,
  });
  let sent = 0,
    finished = false;
  try {
    while (sent < blob.size) {
      const part = blob.slice(sent, sent + chunkSize, 'application/octet-stream');
      const result = await request('/api/upload/chunk?' + new URLSearchParams({ id, offset: sent }), part);
      if (result.received !== sent + part.size) throw Error('Unexpected upload offset.');
      sent = result.received;
      progress(sent, blob.size * 2);
    }
    await request('/api/upload/finish', { id });
    for (;;) {
      const info = await request('/api/upload/status?' + new URLSearchParams({ id }));
      if (info.state === 'failed') throw Error(info.error || 'Proxmox rejected the file disc.');
      progress(sent + (info.sent || 0), blob.size * 2);
      if (info.state === 'done') {
        finished = true;
        break;
      }
      await delay(850);
    }
    for (let attempt = 0; attempt < 30; attempt++) {
      const items = await request('/api/manage/content', { node, storage });
      if (items.some((f) => f.volid === volid && f.size === blob.size)) return volid;
      await delay(1000);
    }
    throw Error('Disc upload not confirmed. Check ' + volid + ' in storage before retrying.');
  } catch (error) {
    if (!finished)
      await Promise.resolve()
        .then(() => request('/api/upload/cancel', { id }))
        .catch(() => {});
    throw error;
  }
}
const fileName = (row) => row.volid?.split('/').at(-1) || '—';
const kind = (k) => (Object.hasOwn(kinds, k) ? kinds[k][0] : k || 'Other');
const fileKind = (row) =>
  row.content === 'iso' && /\.img$/i.test(row.volid) ? 'Disk image (.img)' : kind(row.content);
const allowed = (store) =>
  (store?.content || '').split(',').filter((k) => Object.hasOwn(kinds, k) && kinds[k][2]);
const matchType = (name, store) =>
  allowed(store).find((k) => kinds[k][2].split(',').some((ext) => name.toLowerCase().endsWith(ext)));
const available = (s) => ['active', 'available'].includes(s?.status);
const date = (t, full = false) =>
  t
    ? new Date(t * 1000).toLocaleString([], full ? {} : { month: 'short', day: 'numeric', year: 'numeric' })
    : '—';

export function createUploads({
  i,
  esc,
  bytes,
  toast,
  request,
  config,
  stores,
  preferences,
  currentNode,
  refresh,
  modal,
  overlay,
  empty,
}) {
  const pageSize = () => preferences?.().storagePageSize ?? 50;
  let section,
    node = '',
    storage = '',
    signature = '',
    query = '',
    type = '',
    files = [],
    visible = [],
    shown = pageSize();
  let epoch = 0,
    loading = false,
    lastLoad = 0,
    loadError = '',
    transfer = null,
    note = '',
    noteError = false,
    removal = null;

  const find = (selector) => section?.querySelector(selector);
  const localStores = () => stores().filter((s) => !s.node || s.node === currentNode());
  const activeStore = () => node === currentNode() && localStores().find((s) => s.storage === storage);
  const here = (item) => item.node === node && item.node === currentNode() && item.storage === storage;
  const cap = () => config().uploadMaxBytes;
  const enabled = () => config().uploadEnabled;
  const action = (name, label, cls = 'thin', attrs = '') =>
    `<button type="button" class="${cls}" data-upload="${name}" ${attrs}>${label}</button>`;
  const option = (value, label, chosen) =>
    `<option value="${esc(value)}" ${value === chosen ? 'selected' : ''}>${esc(label)}</option>`;
  const select = (key, title, opts) =>
    `<label class="select"><select aria-label="${title}" data-field="${key}">${opts}</select>${i('ChevronDown', 14)}</label>`;

  function render(element) {
    if (!element) return;
    if (!section) {
      section = document.createElement('section');
      section.className = 'card uploads';
      section.addEventListener('click', onClick);
      section.addEventListener('change', onChange);
      section.addEventListener('input', onInput);
      section.addEventListener('dragover', (event) => {
        event.preventDefault();
        find('.up-drop')?.classList.add('over');
      });
      section.addEventListener('dragleave', (event) => {
        if (!section.contains(event.relatedTarget)) find('.up-drop')?.classList.remove('over');
      });
      section.addEventListener('drop', (event) => {
        event.preventDefault();
        find('.up-drop')?.classList.remove('over');
        if (find('.up-drop')) choose(event.dataTransfer.files);
      });
    }
    // Reattach the same controls, including any selected File, across polling and navigation.
    element.replaceChildren(section);
    const all = localStores();
    const next = JSON.stringify([
      currentNode(),
      all.map((s) => [s.storage, s.content, s.status]),
      enabled(),
      config().mediaDeleteEnabled,
      cap(),
    ]);
    if (signature !== next) {
      signature = next;
      const same = node === currentNode() && all.some((s) => s.storage === storage);
      node = currentNode();
      if (!same) {
        storage =
          (all.find((s) => available(s) && allowed(s).length) || all.find(available) || all[0])?.storage ||
          '';
        resetView();
      }
      section.innerHTML = `<div class="panelhead">
        <h2>Storage files <span class="total">0</span></h2>
        ${
          all.length
            ? `<div class="controls">
          ${select('storage', 'Storage location', all.map((s) => option(s.storage, s.storage, storage)).join(''))}
          <label class="filter">${i('Search', 16)}<input aria-label="Filter storage files" type="search" value="${esc(query)}" placeholder="Name or ID"></label>
          ${select('type', 'Filter by file type', option('', 'All types', ''))}
          ${action('reload', i('RefreshCw', 16), 'ib', 'aria-label="Refresh files" title="Refresh files"')}
        </div>`
            : ''
        }
      </div><div class="up-work"></div><div class="up-table"></div>`;
      paintTransfer();
      load();
    } else if (!loading && Date.now() - lastLoad >= 30000) load();
  }

  function resetView() {
    epoch++;
    files = [];
    visible = [];
    shown = pageSize();
    type = '';
    query = '';
    lastLoad = 0;
    loading = false;
    loadError = '';
    if (transfer?.stage === 'ready') transfer = null;
    note = '';
  }
  async function load() {
    if (!section || node !== currentNode()) return;
    const store = activeStore(),
      version = ++epoch;
    loadError = '';
    loading = !!store && available(store);
    const button = find('[data-upload=reload]');
    if (button) {
      button.disabled = loading;
      button.classList.toggle('spinning', loading);
    }
    if (!loading) {
      files = [];
      loadError = store ? 'This storage is offline.' : 'No visible storage';
      paintRows();
      return;
    }
    paintRows();
    try {
      const result = await request('/api/manage/content', { node, storage });
      if (version !== epoch) return;
      if (!Array.isArray(result)) throw Error('Unable to read this storage.');
      files = result.filter((r) => (!r.node || r.node === node) && r.volid?.startsWith(storage + ':'));
      const options = Array.from(new Set(files.map((f) => f.content).filter(Boolean))).sort();
      if (!options.includes(type)) type = '';
      find('[data-field=type]').innerHTML =
        option('', 'All types', type) + options.map((k) => option(k, kind(k), type)).join('');
    } catch (error) {
      if (version !== epoch) return;
      files = [];
      loadError = error.message;
    } finally {
      if (version === epoch) {
        loading = false;
        lastLoad = Date.now();
        if (button) {
          button.disabled = false;
          button.classList.remove('spinning');
        }
        paintRows();
      }
    }
  }
  function removable(row) {
    return (
      config().mediaDeleteEnabled &&
      ['iso', 'vztmpl'].includes(row?.content) &&
      row.vmid == null &&
      !Number(row.protected) &&
      row.vmid == null && typeof row.volid === 'string' && row.volid.length <= 255 && !row.volid.includes('..') &&
      row.volid.startsWith(storage + ':' + row.content + '/') &&
      (row.content === 'iso' ? /:iso\/[a-z0-9_][\w.+~-]*\.(?:iso|img)$/i : /:vztmpl\/[a-z0-9_][\w.+~-]*\.tar(?:\.(?:gz|xz|zst|bz2))?$/i).test(row.volid) &&
      row.size != null &&
      Number.isSafeInteger(Number(row.size)) &&
      Number(row.size) >= 0 &&
      Number.isSafeInteger(Number(row.ctime)) &&
      Number(row.ctime) > 0
    );
  }
  const deleteWait = () => removal ? 'Wait for the current deletion to finish.'
    : transfer ? 'Finish or cancel the current upload first.'
    : loading ? 'Wait for the storage list to load.' : '';
  function deleteRestriction(row) {
    if (!['iso', 'vztmpl'].includes(row.content)) return 'Atlas only deletes ISO images and LXC templates here.';
    if (Number(row.protected) || row.vmid != null) return 'Atlas cannot delete protected files or machine volumes here.';
    if (!config().mediaDeleteEnabled) return 'Deleting media requires an Atlas owner and the Delete media setting.';
    return removable(row) ? deleteWait() : 'Atlas cannot verify the volume ID, file size or creation time for safe deletion.';
  }
  function deleteButton(row) {
    if (!removable(row)) return '';
    const pending = removal && here(removal) && removal.volid === row.volid;
    return action(
      'remove',
      i(pending ? 'RefreshCw' : 'Trash2', 15) + '<span>' + (pending ? 'Deleting…' : 'Delete') + '</span>',
      'thin up-remove',
      'aria-label="Delete ' +
        esc(fileName(row)) +
        '" title="Delete file" ' +
        disabledAttrs(deleteWait(), esc),
    );
  }
  function paintRows() {
    if (!section) return;
    const needle = query.toLowerCase().trim();
    visible = files.filter(
      (f) =>
        (!type || type === f.content) &&
        [f.volid, f.vmid, f.format, kind(f.content)].join(' ').toLowerCase().includes(needle),
    );
    find('.total').textContent = visible.length;
    const rows = visible
      .slice(0, shown)
      .map((f, j) => {
        const icon = Object.hasOwn(kinds, f.content) ? kinds[f.content][1] : 'Layers';
        return `<tr data-row="${j}"><td><button type="button" title="${esc(f.volid)}">
        <span class="type ${f.content === 'vztmpl' || f.content === 'rootdir' ? 'lxc' : ''}">${i(icon, 16)}</span>
        <span class="up-file">${esc(fileName(f))}<small>${esc(fileKind(f))}${f.vmid ? ' · ' + esc(f.vmid) : ''}</small></span>
        ${f.protected ? '<span aria-label="Protected" title="Protected">' + i('ShieldCheck', 15) + '</span>' : ''}</button></td>
        <td>${esc(fileKind(f))}</td><td>${esc(f.vmid || '—')}</td><td>${bytes(f.size)}</td>
        <td>${esc(date(f.ctime))}</td><td><div class="up-row-actions">${deleteButton(f)}${i('ChevronRight', 15)}</div></td></tr>`;
      })
      .join('');
    find('.up-table').innerHTML = !rows
      ? empty(
          loadError ||
            (loading ? 'Loading files…' : files.length ? 'No matching files' : 'This storage has no files'),
        )
      : `
      <div class="scroll"><table><thead><tr><th>Name</th><th>Type</th><th>VM or LXC ID</th><th>Size</th><th>Created</th><th aria-label="Actions"></th></tr></thead>
      <tbody>${rows}</tbody></table></div>
      ${visible.length > shown ? action('more', 'Show more files', 'textbtn up-more') : ''}`;
  }
  function details(row) {
    const facts = [
      ['Node', node],
      ['Storage', storage],
      ['Volume ID', row.volid],
      ['Content', fileKind(row)],
      ['Format', row.format],
      ['Deletion', deleteRestriction(row) || undefined],
      ['VM or LXC ID', row.vmid],
      ['Size', bytes(row.size)],
      ['Created', date(row.ctime, true)],
      ['Protected', row.protected == null ? undefined : row.protected ? 'Yes' : 'No'],
    ];
    modal(
      esc(fileName(row)),
      `<dl>${facts
        .filter(([, v]) => v != null)
        .map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`)
        .join('')}</dl>
      <div class="up-row-actions"><button type="button" class="thin up-copy">${i('Copy', 16)}Copy volume ID</button>${deleteButton(row)}</div>`,
    );
    const remove = overlay.querySelector('.up-remove');
    if (remove) remove.onclick = () => deleteFile(row, remove);
    const copy = overlay.querySelector('.up-copy');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(row.volid);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Select the ID above to copy';
      }
    };
  }
  async function deleteFile(row, inDialog) {
    if (!removable(row) || removal || loading || transfer) return;
    const file = {
      node,
      storage,
      volid: row.volid,
      size: Number(row.size),
      ctime: Number(row.ctime),
      confirm: row.volid,
    };
    const current = () =>
      here(file) &&
      section?.isConnected &&
      files.includes(row) &&
      available(activeStore()) &&
      removable(row) &&
      (!inDialog || (overlay.open && inDialog.isConnected));
    if (!current()) return toast('This listing changed. Refresh storage and select the file again.');
    const yes = await ask(
      'Permanently delete “' +
        fileName(row) +
        '” (' +
        bytes(file.size) +
        ') from ' +
        node +
        ' / ' +
        storage +
        '?\n\n' +
        'If this storage is shared, the file will disappear from every node using it. This cannot be undone.',
      { title: 'Delete ' + kind(row.content) + '?', confirmLabel: 'Delete file', danger: true },
    );
    if (!yes || removal || loading || transfer || !current()) return;
    if (inDialog) overlay.close();
    removal = file;
    paintRows();
    tell('');
    let message,
      failed = true;
    try {
      const result = await request('/api/library/remove', file);
      if (removal !== file) return;
      if (!result?.ok) throw Error('Deletion was not confirmed. Refresh storage and check Task history.');
      if (result.upid) {
        const until = Date.now() + 30000;
        while (removal === file) {
          const task = await request('/api/library/status', { node: file.node, upid: result.upid });
          if (task?.status === 'stopped') {
            if (task.exitstatus !== 'OK') throw Error('Deletion failed. Check Task history for details.');
            break;
          }
          if (task?.status !== 'running' || Date.now() >= until)
            throw Error('Deletion is not confirmed yet. Check Task history before retrying.');
          await delay(1000);
        }
      }
      message = 'Deleted ' + fileName(row) + '.';
      failed = false;
    } catch (err) {
      message = err.message || 'Deletion was not confirmed. Check Task history.';
    }
    if (removal !== file) return;
    removal = null;
    const visibleHere = here(file) && section?.isConnected;
    tell(visibleHere ? message : '', failed);
    if (visibleHere) {
      await load();
      if (!failed && section?.isConnected && here(file)) refresh();
    } else {
      toast(file.node + ' / ' + file.storage + ' · ' + message);
      lastLoad = 0;
    }
  }
  function paintTransfer() {
    const box = find('.up-work');
    if (!box) return;
    const store = activeStore(),
      types = allowed(store),
      t = transfer;
    let content = '';
    if (t) {
      const ready = t.stage === 'ready';
      content = `<div class="up-stage">${i('ArrowUpFromLine', 20)}
        <div class="up-info">${ready ? `<label>Save as<input data-field="filename" spellcheck="false" maxlength="240" value="${esc(t.filename)}"></label>` : `<strong>${esc(t.filename)}</strong>`}
        <small>${esc(t.node)} / ${esc(t.storage)} · ${esc(kind(t.content))} · ${bytes(t.file.size)}</small>
        ${ready ? '' : '<progress aria-label="Transfer progress" max="100"></progress><small class="up-progress" role="status"></small>'}</div>
        <div class="up-actions">${action('cancel', ready ? 'Remove' : 'Cancel', 'thin')}${ready ? action('send', 'Upload', 'primary') : ''}</div>
      </div>`;
    } else if (!removal && store && enabled() && available(store) && types.length) {
      const extensions = types.map((k) => kinds[k][2]).join(',');
      content = `<div class="up-drop">${i('ArrowUpFromLine', 20)}<div class="up-info"><strong>Drop a file to ${esc(storage)}</strong>
        <small>${types.map(kind).join(' · ')} · ${cap() === 0 ? 'No Atlas size cap' : 'Up to ' + bytes(cap())}</small></div>
        <input type="file" aria-label="Upload file" hidden accept="${extensions}">
        ${action('browse', 'Choose file', 'thin')}</div>`;
    } else if (!removal && store && available(store)) {
      content = `<p class="up-muted">${i('Info', 15)}${enabled() ? 'This storage does not accept file uploads.' : 'Uploads are disabled on this installation.'}</p>`;
    }
    box.innerHTML =
      content +
      `<div class="up-note ${noteError ? 'bad' : ''}" role="${noteError ? 'alert' : 'status'}">${esc(removal ? 'Deleting ' + removal.volid + ' on ' + removal.node + '…' : note)}</div>`;
    for (const button of section.querySelectorAll('.up-remove'))
      setDisabled(button, deleteWait());
    if (t && !['ready'].includes(t.stage)) progress(t);
  }
  function progress(t) {
    if (transfer !== t) return;
    const label = find('.up-progress'),
      bar = find('progress');
    if (!label) return;
    const pct = Math.min(100, Math.floor((100 * t.sent) / t.file.size));
    label.textContent =
      t.stage === 'checking'
        ? 'Checking destination…'
        : t.stage === 'cancel'
          ? 'Cancelling…'
          : `${t.stage === 'sending' ? 'Sending to Proxmox' : 'Uploading to Atlas'} · ${pct}% · ${bytes(t.sent)} of ${bytes(t.file.size)}`;
    if (['checking', 'cancel'].includes(t.stage)) bar.removeAttribute('value');
    else bar.value = pct;
  }
  function tell(text, bad = false) {
    note = text;
    noteError = bad;
    paintTransfer();
  }
  function choose(list) {
    if (!list.length || transfer || removal || !available(activeStore())) return;
    const file = list[0],
      store = activeStore();
    if (list.length !== 1) return tell('Choose one file at a time.', true);
    const content = matchType(file.name, store);
    if (!content)
      return tell(
        'Choose a file ending in ' +
          allowed(store)
            .map((k) => kinds[k][2])
            .join(',')
            .replaceAll(',', ', ') +
          '.',
        true,
      );
    if (!file.size) return tell('Select a nonempty file.', true);
    if (cap() !== 0 && file.size > cap())
      return tell('Select a nonempty file up to ' + bytes(cap()) + '.', true);
    if (file.size + 256 * 1024 ** 2 > (store.avail ?? store.maxdisk - store.disk))
      return tell('Leave at least 256 MiB available on this storage after upload.', true);
    const filename = file.name
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .replace(/^[^A-Za-z0-9]+/, '')
      .replace(/\.{2,}/g, '.');
    transfer = { stage: 'ready', file, filename, content, node, storage, sent: 0 };
    tell(filename === file.name ? '' : 'Review the new filename before uploading.');
  }
  async function send(t) {
    if (t.stage !== 'ready' || removal || !here(t) || !available(activeStore())) return;
    const { node, storage, content, filename, file } = t;
    if (
      !/^[A-Za-z0-9][\w.-]{1,239}$/.test(filename) ||
      filename.includes('..') ||
      matchType(filename, activeStore()) !== content
    )
      return tell(
        'Use letters, numbers, hyphens, underscores or dots and keep the original file type.',
        true,
      );
    if (cap() !== 0 && file.size > cap())
      return tell('The upload limit changed. Choose a file up to ' + bytes(cap()) + '.', true);
    if (files.some((f) => fileName(f).toLowerCase() === filename.toLowerCase()))
      return tell('That name already exists. Choose another filename.', true);
    t.stage = 'checking';
    tell('');
    try {
      {
        const { id, chunkSize } = await request('/api/upload/start', {
          node,
          storage,
          content,
          filename,
          size: file.size,
        });
        t.id = id;
        if (transfer !== t || t.stage === 'cancel') {
          if (!t.destroyed) await cancel(t);
          return;
        }
        t.stage = 'receiving';
        while (t.sent < file.size) {
          const blob = file.slice(t.sent, t.sent + chunkSize, 'application/octet-stream');
          const data = await request(
            '/api/upload/chunk?' + new URLSearchParams({ id, offset: t.sent }),
            blob,
          );
          if (transfer !== t || t.stage === 'cancel') return;
          if (data.received !== t.sent + blob.size) throw Error('Unexpected upload offset.');
          t.sent = data.received;
          progress(t);
        }
        await request('/api/upload/finish', { id });
        if (transfer !== t || t.stage === 'cancel') return;
        t.stage = 'sending';
        t.sent = 0;
        progress(t);
        while (transfer === t && t.stage === 'sending') {
          await delay(950);
          if (transfer !== t || t.stage === 'cancel') return;
          const info = await request('/api/upload/status?' + new URLSearchParams({ id }));
          if (transfer !== t || t.stage === 'cancel') return;
          if (info.state === 'failed') throw Error(info.error || 'Proxmox rejected this upload.');
          t.sent = info.sent;
          progress(t);
          if (info.state === 'done') break;
        }
      }
      if (transfer !== t) return;
      transfer = null;
      const message = t.node + ' / ' + t.storage + ' · Upload accepted. Check Task history for the final result.';
      tell(here(t) ? message : '');
      toast(message);
      if (here(t) && section?.isConnected) {
        load();
        refresh();
      } else lastLoad = 0;
    } catch (error) {
      if (transfer !== t) return;
      if (t.stage === 'cancel' && t.id) return;
      if (t.stage === 'receiving' && t.id) await request('/api/upload/cancel', { id: t.id }).catch(() => {});
      if (transfer !== t) return;
      const canRename = t.stage === 'checking' && here(t) && available(activeStore());
      if (canRename) t.stage = 'ready';
      else transfer = null;
      tell(here(t) ? error.message : '', true);
      if (!section?.isConnected || !here(t)) toast(node + ' / ' + storage + ' · ' + error.message);
    }
  }
  async function cancel(t) {
    if (transfer !== t) return;
    if (t.stage === 'ready') {
      transfer = null;
      tell('');
      return;
    }
    t.stage = 'cancel';
    progress(t);
    const button = find('[data-upload=cancel]');
    if (button) button.disabled = true;
    if (!t.id) return;
    let failed = false;
    try {
      await request('/api/upload/cancel', { id: t.id });
    } catch {
      failed = true;
    }
    if (transfer !== t) return;
    transfer = null;
    const message = failed ? 'Cancellation could not be confirmed. Check Task history.' : 'Upload cancelled.';
    tell(here(t) ? message : '', failed);
    if (!here(t)) toast(t.node + ' / ' + t.storage + ' · ' + message);
  }
  function onClick(event) {
    const trigger = event.target.closest('[data-upload]');
    if (!trigger) {
      const row = event.target.closest('[data-row]');
      if (row) details(visible[Number(row.dataset.row)]);
      return;
    }
    switch (trigger.dataset.upload) {
      case 'remove':
        return deleteFile(visible[Number(trigger.closest('[data-row]').dataset.row)]);
      case 'more':
        shown += pageSize();
        paintRows();
        break;
      case 'reload':
        load();
        break;
      case 'browse':
        find('input[type=file]').click();
        break;
      case 'cancel':
        if (transfer) cancel(transfer);
        break;
      case 'send':
        if (transfer) send(transfer);
        break;
    }
  }
  function onInput({ target }) {
    if (target.type === 'search') {
      query = target.value;
      shown = pageSize();
      paintRows();
    }
    if (target.dataset.field === 'filename' && transfer?.stage === 'ready') transfer.filename = target.value;
  }
  function onChange({ target }) {
    if (target.type === 'file') choose(target.files);
    if (target.dataset.field === 'type') {
      type = target.value;
      shown = pageSize();
      paintRows();
    }
    if (target.dataset.field === 'storage') {
      storage = target.value;
      resetView();
      find('input[type=search]').value = '';
      find('[data-field=type]').innerHTML = option('', 'All types', '');
      paintTransfer();
      load();
    }
  }
  function destroy() {
    removal = null;
    if (transfer) transfer.destroyed = true;
    transfer = null;
    resetView();
    section?.remove();
    section = null;
    node = storage = signature = '';
  }
  function browse(targetNode, name) {
    const picker = find('[data-field=storage]');
    if (!picker?.isConnected || targetNode !== node || currentNode() !== node ||
        !localStores().some((s) => s.storage === name)) return;
    if (name !== storage) {
      if (transfer?.stage === 'ready') return toast('Finish or remove the staged upload before switching storage.');
      picker.value = name;
      onChange({ target: picker });
    } else {
      const search = find('input[type=search]');
      search.value = '';
      query = type = '';
      find('[data-field=type]').value = '';
      paintRows();
      if (!loading && !transfer && Date.now() - lastLoad >= 30000) load();
    }
    section.scrollIntoView({ block: 'start' });
    picker.focus({ preventScroll: true });
  }
  return { render, destroy, browse, busy: () => !!(transfer || removal), limitsChanged() {
    if (section?.isConnected) paintTransfer();
  } };
}
