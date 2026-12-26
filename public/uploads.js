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
const allowed = (store) => (store?.content || '').split(',').filter((k) => Object.hasOwn(kinds, k) && kinds[k][2]);
const matchType = (name, store) =>
  allowed(store).find((k) => kinds[k][2].split(',').some((ext) => name.toLowerCase().endsWith(ext)));
const available = (s) => ['active', 'available'].includes(s?.status);
const date = (t, full = false) =>
  t ? new Date(t * 1000).toLocaleString([], full ? {} : { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
function samples(storage) {
  const files =
    storage === 'local'
      ? [
          ['iso', 'debian-13.0.0-amd64-netinst.iso', 0.76],
          ['iso', 'ubuntu-24.04-live-server-amd64.iso', 2.72],
          ['vztmpl', 'alpine-3.21-default_amd64.tar.xz', 0.006],
          ['vztmpl', 'debian-12-standard_12.7-1_amd64.tar.zst', 0.122],
          ['backup', 'vzdump-qemu-101.vma.zst', 13.4, 101, true],
          ['backup', 'vzdump-lxc-103.tar.zst', 0.56, 103],
        ]
      : storage === 'local-lvm'
        ? [
            ['images', 'vm-101-disk-0', 64, 101],
            ['images', 'vm-102-disk-0', 128, 102],
            ['rootdir', 'vm-103-disk-0', 8, 103],
            ['images', 'vm-105-disk-0', 128, 105],
          ]
        : [
            ['rootdir', 'subvol-100-disk-0', 32, 100],
            ['rootdir', 'subvol-104-disk-0', 32, 104],
            ['images', 'vm-108-disk-0', 64, 108],
          ];
  return files.map(([content, name, size, vmid, protectedFile], index) => ({
    volid: storage + ':' + (vmid && content !== 'backup' ? '' : content + '/') + name,
    content,
    vmid,
    size: Math.round(size * 1024 ** 3),
    protected: protectedFile,
    ctime: Math.floor(Date.now() / 1000) - (index + 1) * 86400,
    format: name.includes('.') ? name.split('.').at(-1) : 'raw',
  }));
}

export function createUploads({
  i,
  esc,
  bytes,
  toast,
  request,
  config,
  demo,
  stores,
  currentNode,
  refresh,
  modal,
  overlay,
  empty,
}) {
  let section,
    node = '',
    storage = '',
    signature = '',
    query = '',
    type = '',
    files = [],
    visible = [],
    shown = 50;
  let epoch = 0,
    loading = false,
    lastLoad = 0,
    loadError = '',
    transfer = null,
    note = '',
    noteError = false,
    selected;
  const examples = new Map();
  const find = (selector) => section?.querySelector(selector);
  const activeStore = () => stores().find((s) => s.storage === storage);
  const cap = () => (demo ? 4 * 1024 ** 3 : config().uploadMaxBytes);
  const enabled = () => demo || config().uploadEnabled;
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
    const all = stores();
    const next = JSON.stringify([
      currentNode(),
      all.map((s) => [s.storage, s.content, s.status]),
      enabled(),
      cap(),
    ]);
    if (signature !== next) {
      signature = next;
      const same = node === currentNode() && all.some((s) => s.storage === storage);
      node = currentNode();
      if (!same) {
        storage =
          (all.find((s) => available(s) && allowed(s).length) || all.find(available) || all[0])?.storage || '';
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
    shown = 50;
    type = '';
    query = '';
    lastLoad = 0;
    loading = false;
    loadError = '';
    if (transfer?.stage === 'ready') transfer = null;
    note = '';
  }
  async function load() {
    if (!section) return;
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
      if (demo && !examples.has(storage)) examples.set(storage, samples(storage));
      const result = demo ? examples.get(storage) : await request('/api/manage/content', { node, storage });
      if (version !== epoch) return;
      if (!Array.isArray(result)) throw Error('Unable to read this storage.');
      files = result;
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
        <span class="up-file">${esc(fileName(f))}<small>${esc(kind(f.content))}${f.vmid ? ' · ' + esc(f.vmid) : ''}</small></span>
        ${f.protected ? '<span aria-label="Protected" title="Protected">' + i('ShieldCheck', 15) + '</span>' : ''}</button></td>
        <td>${esc(kind(f.content))}</td><td>${esc(f.vmid || '—')}</td><td>${bytes(f.size)}</td>
        <td>${esc(date(f.ctime))}</td><td>${i('ChevronRight', 15)}</td></tr>`;
      })
      .join('');
    find('.up-table').innerHTML = !rows
      ? empty(
          loadError ||
            (loading ? 'Loading files…' : files.length ? 'No matching files' : 'This storage has no files'),
        )
      : `
      <div class="scroll"><table><thead><tr><th>Name</th><th>Type</th><th>VM or LXC ID</th><th>Size</th><th>Created</th><th aria-label="Details"></th></tr></thead>
      <tbody>${rows}</tbody></table></div>
      ${visible.length > shown ? action('more', 'Show more files', 'textbtn up-more') : ''}`;
  }
  function details(row) {
    const facts = [
      ['Volume ID', row.volid],
      ['Content', kind(row.content)],
      ['Format', row.format],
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
      <button type="button" class="thin up-copy">${i('Copy', 16)}Copy volume ID</button>`,
    );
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
        <small>${esc(t.node)} / ${esc(t.storage)} · ${esc(kind(t.content))} · ${bytes(t.file.size)}${demo ? ' · Simulation' : ''}</small>
        ${ready ? '' : '<progress aria-label="Transfer progress" max="100"></progress><small class="up-progress" role="status"></small>'}</div>
        <div class="up-actions">${action('cancel', ready ? 'Remove' : 'Cancel', 'thin')}${ready ? action('send', demo ? 'Simulate upload' : 'Upload', 'primary') : ''}</div>
      </div>`;
    } else if (store && enabled() && available(store) && types.length) {
      const extensions = types.map((k) => kinds[k][2]).join(',');
      content = `<div class="up-drop">${i('ArrowUpFromLine', 20)}<div class="up-info"><strong>Drop a file to ${esc(storage)}</strong>
        <small>${types.map(kind).join(' · ')} · Up to ${bytes(cap())}${demo ? ' · Demo only' : ''}</small></div>
        <input type="file" aria-label="Upload file" hidden accept="${extensions}">
        ${action('browse', 'Choose file', 'thin')}</div>`;
    } else if (store && available(store)) {
      content = `<p class="up-muted">${i('Info', 15)}${enabled() ? 'This storage does not accept file uploads.' : 'Uploads are disabled on this installation.'}</p>`;
    }
    box.innerHTML =
      content +
      `<div class="up-note ${noteError ? 'bad' : ''}" role="${noteError ? 'alert' : 'status'}">${esc(note)}</div>`;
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
    if (!list.length || transfer) return;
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
    if (!file.size || file.size > cap()) return tell('Select a nonempty file up to ' + bytes(cap()) + '.', true);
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
    if (t.stage !== 'ready') return;
    const { node, storage, content, filename, file } = t;
    if (
      !/^[A-Za-z0-9][\w.-]{1,239}$/.test(filename) ||
      filename.includes('..') ||
      matchType(filename, activeStore()) !== content
    )
      return tell('Use letters, numbers, hyphens, underscores or dots and keep the original file type.', true);
    if (files.some((f) => fileName(f).toLowerCase() === filename.toLowerCase()))
      return tell('That name already exists. Choose another filename.', true);
    t.stage = 'checking';
    tell('');
    try {
      if (demo) {
        for (const stage of ['receiving', 'sending']) {
          t.stage = stage;
          for (let n = 0; n <= 10; n++) {
            if (transfer !== t) return;
            t.sent = Math.floor((file.size * n) / 10);
            progress(t);
            await delay(100);
          }
        }
        if (transfer !== t) return;
        examples.get(storage).unshift({
          content,
          volid: storage + ':' + content + '/' + filename,
          size: file.size,
          ctime: Date.now() / 1000,
          format: filename.split('.').at(-1),
        });
      } else {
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
          const data = await request('/api/upload/chunk?' + new URLSearchParams({ id, offset: t.sent }), blob);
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
      tell(
        demo
          ? 'Added to the demo inventory.'
          : 'Proxmox accepted the upload. Check Task history for the final result.',
      );
      toast(note);
      if (section?.isConnected && storage === activeStore()?.storage) load();
      refresh();
    } catch (error) {
      if (transfer !== t) return;
      if (t.stage === 'cancel' && t.id) return;
      if (t.stage === 'receiving' && t.id) await request('/api/upload/cancel', { id: t.id }).catch(() => {});
      if (transfer !== t) return;
      const canRename = t.stage === 'checking' && t.storage === activeStore()?.storage && t.node === currentNode();
      if (canRename) t.stage = 'ready';
      else transfer = null;
      tell(error.message, true);
      if (!section?.isConnected) toast(note);
    }
  }
  async function cancel(t) {
    if (transfer !== t) return;
    if (t.stage === 'ready' || demo) {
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
    tell(failed ? 'Cancellation could not be confirmed. Check Task history.' : 'Upload cancelled.', failed);
  }
  function onClick(event) {
    const trigger = event.target.closest('[data-upload]');
    if (!trigger) {
      const row = event.target.closest('[data-row]');
      if (row) details(visible[Number(row.dataset.row)]);
      return;
    }
    switch (trigger.dataset.upload) {
      case 'more':
        shown += 50;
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
      shown = 50;
      paintRows();
    }
    if (target.dataset.field === 'filename' && transfer?.stage === 'ready') transfer.filename = target.value;
  }
  function onChange({ target }) {
    if (target.type === 'file') choose(target.files);
    if (target.dataset.field === 'type') {
      type = target.value;
      shown = 50;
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
    if (transfer) transfer.destroyed = true;
    transfer = null;
    resetView();
    section?.remove();
    section = null;
    node = storage = signature = '';
    examples.clear();
  }
  return { render, destroy };
}
