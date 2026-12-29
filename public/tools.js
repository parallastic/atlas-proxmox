import { droppedItems, pickedFolders } from './local-folders.js';
import { filePlan, samePlan, countItems, reviewPaths, safeComponent, under, groupPlan, checkDestination, entryCount, tooLarge } from './file-tree.js';
import { pageHelp, setDisabled } from './page-help.js';
import { hasHostAccess, hostName, isOwner, canUseSudo, featureShortcut } from './access.js';
import { directoryState, makeExplorer } from './explorer.js';
import { defaults, personalSettings } from './personal-settings.js';
import { checkEntryCount, formatLimit, maxDepth, maxEntries, maxBytes as maxUnpacked } from './archive-limits.js';
import { archiveJob, archiveOptions, readArchiveStream } from './packing.js';
import { buildDisc } from './disc.js';
import { createManagement } from './management.js';
import { ask } from './dialogs.js';
import { attachCodeEditor, codeControls, reviewSave } from './code-editor.js';

function createTools(helpers) {
  const { i, esc, bytes, toast, request, config, guests, target, empty } = helpers;
  const manage = helpers.management || createManagement(helpers);
  const clipboard = helpers.fileClipboard || {};
  clipboard.listeners ??= new Set();
  clipboard.deletions ??= new Set();
  const button = (a, text, css = 'thin', attrs = '') =>
    `<button type="button" data-f="${a}" class="${css}" ${attrs}>${text}</button>`;
  const icon = (a, symbol, label, attrs = '') =>
    button(a, i(symbol, 16), 'ib', `title="${esc(label)}" aria-label="${esc(label)}" ${attrs}`);
  let hosts = [],
    inventoryStamp = '',
    pendingAccess,
    reopen = false,
    lastRequest;
  const mapped = node => config().configuredNodes?.includes(node) || hosts.some(h => h.node === node);
  const online = node => !helpers.nodes || helpers.nodes().some(n => n.node === node && n.status === 'online');
  const hostRows = () => {
    const names = new Set(hosts.map(h => h.node));
    for (const { node } of helpers.nodes?.() || []) {
      if ((mapped(node) && hasHostAccess(helpers)) || (isOwner(helpers) && helpers.setupNode)) names.add(node);
    }
    return [...names].filter(online).map(node => ({
      vmid: 'node:' + node, name: node, node, type: 'node', status: 'online',
    }));
  };
  const running = () => [...hostRows(), ...guests().filter((g) => g.status === 'running' && !g.template)];
  const bridge = (g) =>
    g?.type === 'lxc' && hosts.find((h) => h.node === g.node && h.containers.includes(+g.vmid));
  const hostSession = (g) =>
    (g?.type === 'node' ? hosts.find((h) => h.node === g.node) : bridge(g))?.session === true;
  const viaHost = () => backend === 'bridge';
  const elevated = () => backend === 'elevated';
  const allowElevation = (g) =>
    g?.type === 'node' &&
    isOwner(helpers) &&
    canUseSudo(helpers) &&
    helpers.user?.() !== 'root@pam' &&
    hostSession(g) &&
    hosts.some((host) => host.node === g.node && host.elevatedAvailable === true);
  const usingSession = () => (viaHost() || current?.type === 'node') && hostSession(current);

  const bridgeLabel = (g) => {
    const host = bridge(g);
    if (host?.readOnly?.includes(+g.vmid)) return 'Via host · Read only';
    return host?.writableProtected?.includes(+g.vmid) ? 'Via host · Read/write' : 'Via host';
  };
  const loginLabel = (g) => {
    if (g.type === 'node') return hostSession(g) ? 'Host files' : 'Host SFTP';
    return g.type === 'lxc' ? 'Container login' : 'VM login';
  };
  const readOnly = () => {
    if (reopen || !viaHost()) return !!reopen;
    const host = bridge(current);
    return !host || !!host.readOnly?.includes(+current.vmid);
  };
  const ssh = () => backend === 'sftp' || viaHost() || elevated();
  const browsing = () => ssh() || backend === 'vm';
  const MiB = 1024 ** 2;
  const vmLimit = MiB;
  const pythonReader = () => viaHost() && bridge(current)?.pythonReadOnly?.includes(+current.vmid);
  const helperReadOnly = () => viaHost() && bridge(current)?.helperReadOnly?.includes(+current.vmid);
  function readReason() {
    if (reopen) return 'Reconnect to continue.';
    if (atlasLxc(current)) return 'This container runs Atlas. Changes could interrupt the service.';
    if (pythonReader()) return 'The Python file reader can only browse and download files.';
    if (helperReadOnly()) return 'The host helper allows this account to browse and download files only.';
    if (protectedGuest(current)) return 'This container is protected against changes.';
    return 'Your host connection allows browsing and downloads only.';
  }
  const largeFiles = () => ssh() && !pythonReader();
  const needsStream = (file) => largeFiles() && (file?.size == null || file.size > MiB);
  const optionalLimit = (value, fallback) =>
    value === 0 ? Number.MAX_SAFE_INTEGER : Number.isSafeInteger(value) && value > 0 ? value : fallback;
  const uploadLimit = () => optionalLimit(config().uploadMaxBytes, 64 * 1024 ** 3);
  const clipboardLimit = () => optionalLimit(helpers.preferences?.()?.clipboardBytes, defaults.clipboardBytes);
  const maxFile = () =>
    largeFiles() ? uploadLimit() : pythonReader() ? 32768 : backend === 'vm' ? vmLimit : agent() ? 40960 : 8 * MiB;
  const sizeLabel = () => formatLimit(maxFile(), 'bytes');
  const vmBrowser = (g) =>
    g.type === 'qemu' &&
    config().vmExplorerEnabled &&
    isOwner(helpers) &&
    !config().protectedIds?.includes(g.vmid);
  const windowsRoot = () =>
    backend === 'vm' && cwd === '/' && listing?.some((f) => /^[A-Za-z]:$/.test(f.name) && f.type === 'dir');
  const stamp = () =>
    (helpers.hostRevision?.() || 0) +
    '|' +
    guests()
      .map((g) => [g.node, g.vmid, g.status].join('/'))
      .sort()
      .join(',');
  async function access() {
    const gen = version;
    // A create or migration can finish while the landing page is waiting.
    // Recheck the current inventory before leaving the picker in a loading state.
    while (gen === version && root && (!ids || inventoryStamp !== stamp())) {
      const key = stamp();
      try {
        await accessFor(key, gen);
      } catch (error) {
        if (gen === version && key === stamp()) throw error;
      }
    }
  }
  async function accessFor(key, gen, change) {
    if (!change && lastRequest?.key === key && lastRequest.gen === gen) return lastRequest.task;
    // A confirmed save invalidates an in-flight discovery, even if the
    // inventory itself did not change. Share one fresh lookup across panes.
    const lookup = lastRequest = { key, gen };
    lookup.task = (async () => {
      const query = change ? key + '/' + change.revision : key;
      const result = config().sftpEnabled ? await request('/api/sftp/targets', {}, query) : { ids: [] };
      if (gen !== version || key !== stamp() || lastRequest !== lookup) return;
      const previous = bridgeMode();
      hosts = result.hosts || [];
      ids = result.ids || [];
      inventoryStamp = key;
      options();
      return reconcileAccess(previous, change);
    })();
    try {
      await lookup.task;
    } finally {
      if (lastRequest === lookup) lastRequest = null;
    }
  }

  const discCopies = new WeakSet();
  let root,
    ids,
    current,
    backend,
    connectedAs,
    terminalFolder,
    cwd,
    doc,
    listing,
    lock,
    dragging,
    sending,
    media,
    pendingISO,
    lastISO,
    queue = [],
    version = 0;
  const suffix = helpers.fileSuffix || '';
  const part = (name) => `id="${name}${suffix}" data-part="${name}"`;
  const $ = (s) => root?.querySelector(s);
  const join = (d, name) => d.replace(/\/$/, '') + '/' + name;
  const base = (p) => p.split(/[\\/]/).at(-1);
  const parent = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
  const disc = () => backend === 'disc';
  const agent = () => backend === 'agent';
  const guestName = () =>
    current.type === 'node'
      ? 'Proxmox host · ' + current.node + (elevated() ? ' · Administrator' : '')
      : (current.name || current.type) + ' · ' + kind(current) + ' ' + current.vmid;
  const plainName = (name) =>
    name.trim() && name !== '.' && name !== '..' && !/[\\/\x00-\x1f\x7f\uFFFD]/.test(name);
  const encode = (buf) => {
    let str = '';
    for (let j = 0; j < buf.length; j += 16384) str += String.fromCharCode(...buf.subarray(j, j + 16384));
    return btoa(str);
  };
  const decode = (data) => {
    const raw = atob(data);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  };

  const decodeText = (b) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b);

  const newDirectory = () => directoryState(undefined, helpers.preferences?.());
  const limitStamp = () => {
    const prefs = helpers.preferences?.();
    return [maxEntries, uploadLimit(), clipboardLimit(), prefs?.discFiles, prefs?.discBytes, prefs?.folderHistory].join('/');
  };
  let view = directoryState(),
    paneLimits,
    tiles = false,
    pageLength = defaults.filePageSize,
    selectable = [],
    discovering = false;
  const canDelete = (f) =>
    ['dir', 'file'].includes(f?.type) &&
    safeComponent(f.name) &&
    !!cwd &&
    browsing() &&
    !windowsRoot() && !(cwd === '/' && /^[A-Za-z]:$/.test(f.name)) &&
    !readOnly() &&
    (!config().protectedIds?.includes(+current.vmid) ||
      (viaHost() && bridge(current)?.writableProtected?.includes(+current.vmid))) &&
    !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\uFFFD]/.test(cwd + f.name);
  const explorer = makeExplorer({
    button,
    icon,
    i,
    esc,
    bytes,
    empty,
    join,
    parent,
    readOnly,
    canDelete,
    windowsRoot,
    multi: !!helpers.isActivePane,
    machineRoot: () => (current.type === 'node' ? current.node : kind(current) + ' ' + current.vmid),
    part,
    suffix,
  });
  const kind = (g) => (g.type === 'node' ? 'Host' : g.type === 'qemu' ? 'VM' : 'LXC');
  function fileOptions() {
    const showNode = (helpers.nodes?.().length || 0) > 1;
    const groups = [
      ['node', 'Proxmox hosts'],
      ['lxc', 'Containers'],
      ['qemu', 'Virtual machines'],
    ];
    return groups
      .map(([type, label]) => {
        const opts = running()
          .filter((g) => g.type === type)
          .sort((a, b) => a.vmid - b.vmid)
          .map(
            (g) =>
              `<option value="${esc(g.vmid)}">${esc(g.name || g.type)} · ${kind(g)}${g.type === 'node' ? '' : ' ' + esc(g.vmid) + (showNode ? ' · ' + esc(g.node) : '')}</option>`,
          )
          .join('');
        return opts ? `<optgroup label="${label}">${opts}</optgroup>` : '';
      })
      .join('');
  }
  function connectionHelp(message) {
    return `<details class="card ex-help" ${message ? 'open' : ''}>
      <summary>${i('Info', 16)}${message ? esc(message) : 'Missing a connection?'}</summary>
      <p>Select a running machine to see how to connect. Check again after changing access or signing in to a host.</p>
      ${button('refreshAccess', i('RefreshCw', 15) + 'Check connections')}</details>`;
  }
  const checkButton = () => button('refreshAccess', i('RefreshCw', 15) + 'Check connections');
  const blocked = g => config().consoleBlockedIds?.includes(+g.vmid);
  const protectedGuest = g => config().protectedIds?.includes(+g.vmid);
  const atlasLxc = g => g?.type === 'lxc' && isOwner(helpers) && config().atlasServiceIds?.includes(+g.vmid);
  const canSetUp = g => isOwner(helpers) && helpers.setupNode && !blocked(g) &&
    (g.type === 'node' ? !mapped(g.node) : g.type === 'lxc' && !bridge(g) && (!protectedGuest(g) || atlasLxc(g)));
  const setupButton = (g, label = 'Set up file access', style = 'primary') => canSetUp(g)
    ? button('setupNode', i('KeyRound', 15) + label, style)
    : '';
  const connectButton = g => mapped(g.node) && hasHostAccess(helpers) && helpers.connectNode
    ? button('connectNode', i('KeyRound', 15) + 'Connect to ' + esc(g.node), 'primary')
    : '';
  function vmInstructions(g) {
    const setup = config().vmExplorerEnabled ? '' :
      '<p>In the Atlas LXC, run <code>bash setup.sh --features</code> as root from the Atlas repository. Turn on <strong>Browse VM</strong> (<code>ENABLE_VM_EXPLORER</code>), save and sign back in after Atlas restarts. For Docker Compose, set <code>ENABLE_VM_EXPLORER=1</code> in <code>.env</code> and recreate the Atlas service.</p>';
    return setup + (setup ? featureShortcut(helpers) : '') + `<p>Enable the QEMU guest agent in Proxmox for VM ${esc(g.vmid)} and start its service inside the VM. Browsing requires Python 3 on Linux or PowerShell on Windows. File operations run with the agent’s permissions, often root or SYSTEM.</p>`;
  }
  const vmBrowseHelp = () => isOwner(helpers) && !vmBrowser(current) && !ids?.includes(current.vmid)
    ? `<details class="card ex-help"><summary>How to browse files on this VM</summary>${vmInstructions(current)}</details>`
    : '';
  function machineHelp(g, error = '') {
    const node = esc(g.node);
    const container = g.type === 'lxc';
    let title, details, action = '';
    if (blocked(g) || (protectedGuest(g) && !bridge(g) && !atlasLxc(g))) {
      title = 'File access is restricted';
      details = '<p>This machine is protected. Ask the Atlas owner to review the permitted file access for this machine.</p>';
    } else if (!online(g.node) || (g.type !== 'node' && (g.template || g.status !== 'running'))) {
      title = 'Machine unavailable';
      details = '<p>Choose an online host or a running machine, then check connections again.</p>';
    } else if (g.type === 'qemu') {
      title = isOwner(helpers) ? 'Set up VM browsing' : 'VM login required';
      details = isOwner(helpers) ? vmInstructions(g) : '<p>Browsing through the guest agent requires an Atlas owner. Ask the owner to configure direct SFTP for this VM and verify your VM.Console permission.</p>';
    } else if (atlasLxc(g) && !bridge(g)) {
      title = 'Set up read-only access to Atlas';
      details = `<p>LXC ${esc(g.vmid)} runs Atlas. Only Atlas owners can browse its files. Enable read-only access for this container on <strong>${node}</strong> in setup, then sign back in after Atlas restarts.</p>`;
      const manual = mapped(g.node) && !hosts.find(h => h.node === g.node)?.session;
      if (manual) details += '<p>If access is already set up, connect to the host first to check your permissions.</p>';
      action = (manual ? connectButton(g) : '') + setupButton(g, 'Set up file access', manual ? 'thin' : 'primary');
    } else if (!mapped(g.node)) {
      title = 'Set up host access on ' + node;
      details = '<p>' + (isOwner(helpers) ? 'Register' : 'Ask the Atlas owner to register') +
        ' the SSH identity of ' + node + (container ? ' and include LXC ' + esc(g.vmid) + ' in its file map' : '') +
        '. After Atlas restarts, sign back in and connect to this host.</p>';
      action = setupButton(g, 'Set up host access');
    } else if (!hasHostAccess(helpers) || (container && !canUseSudo(helpers))) {
      title = 'Host permissions required';
      action = setupButton(g);
      if (action) details = `<p>To browse LXC ${esc(g.vmid)} via ${node}, include it in setup and verify the sudo helper allows this account to access the container.</p>`;
      else details = container
        ? '<p>Ask the Atlas owner for a direct container SFTP login or approved host access with sudo permission for this container.</p>'
        : '<p>Use an approved PAM account with Sys.Console permission on this host.</p>';
    } else {
      const connected = hosts.find(h => h.node === g.node)?.session;
      title = connected && container && !bridge(g) ? 'Check container access on ' + node : 'Connect to ' + node;
      details = `<p>Use your approved PAM account on ${node}. Proxmox requires Sys.Console on this host${container ? ' and VM.Console on this container' : ''}.</p>`;
      if (container) details += `<p>${connected ? 'Check' : 'After connecting, check'} that ${node} allows access to LXC ${esc(g.vmid)}. Named accounts also need permission through the sudo helper on ${node}.</p>`;
      if (!connected) action = connectButton(g);
      action += setupButton(g, 'Set up file access', connected ? 'primary' : 'thin');
    }
    return `<section class="card ex-access-guide"><small>${esc(guestName())} · ${node}</small><h2>${title}</h2>
      ${error ? '<p role="alert">' + esc(error) + '</p>' : ''}${details}
      <div>${action}${checkButton()}</div></section>`;
  }
  // The landing page and Add explorer share the full permitted inventory.
  function connections() {
    return [...running(), ...guests().filter((g) => !g.template && g.status !== 'running')]
      .map((g) => {
        if (g.type === 'node') {
          const guide = !hosts.some(h => h.node === g.node);
          return { g, score: -1, guide, label: !mapped(g.node) ? 'Set up host access'
            : guide ? 'Connect' : loginLabel(g) };
        }
        if (g.status !== 'running') return { g, score: 4, label: 'Stopped' };
        if (blocked(g)) return { g, score: 2, label: 'Restricted' };
        if (bridge(g)?.readOnly?.includes(+g.vmid)) return { g, score: 1, label: 'Read only' };
        if (atlasLxc(g) && canSetUp(g)) return { g, score: 1, guide: true, label: 'Set up file access' };
        const locked = config().protectedIds?.includes(g.vmid);
        const direct = !locked && ids.includes(g.vmid);
        if (hostSession(g) || (!direct && bridge(g))) return { g, score: 0, label: 'Via host' };
        const vm =
          !locked && g.type === 'qemu' && (config().discsEnabled || config().agentFilesEnabled || vmBrowser(g));
        return {
          g,
          guide: !direct && !vm,
          score: direct ? 0 : locked ? 2 : 1,
          label: vmBrowser(g)
            ? 'Browse VM'
            : direct
              ? loginLabel(g)
              : vm
                ? 'VM options'
                : locked
                  ? 'Protected'
                  : 'Access options',
        };
      })
      .sort((a, b) => a.score - b.score || a.g.vmid - b.g.vmid);
  }
  async function explorerTargets() {
    const gen = version;
    await access();
    if (!root || gen !== version || !ids || stamp() !== inventoryStamp) return [];
    return connections();
  }
  async function landing() {
    if (!root || current || discovering) return;
    const gen = version;
    const body = $('[data-part=fileBody]');
    if (!ids || stamp() !== inventoryStamp) {
      discovering = true;
      body._landing = null;
      body.innerHTML = empty('Checking file access…');
      try {
        await access();
      } catch (e) {
        if (gen === version) body.innerHTML = connectionHelp(e.message);
        return;
      } finally {
        if (gen === version) discovering = false;
      }
    }
    if (gen !== version || !root || current || !ids) return;
    const options = connections();
    const markup = options.length
      ? `<section class="card ex-landing"><div class="ex-head"><h2>Choose a connection</h2><small>Select a machine to browse files, or drop files onto its console to upload.</small></div>
      <div class="ex-machines">${options.map(({ g, score, label }) => button('machine', i(g.type === 'node' ? 'Server' : g.type === 'qemu' ? 'Monitor' : 'Box', 19) + '<span>' + esc(g.name || kind(g)) + '<small>' + (g.type === 'node' ? 'Proxmox VE' : kind(g) + ' ' + esc(g.vmid) + ' · ' + esc(g.node)) + '</small></span><small>' + label + '</small>', 'ex-machine', `data-id="${esc(g.vmid)}" ${score === 2 ? 'disabled' : ''}`)).join('')}</div></section>`
      : empty('No running machines are visible.');
    if (body._landing !== markup) {
      const missing = !hosts.length || options.some(({ score, guide }) => score === 2 || guide);
      body.innerHTML = markup + (missing ? connectionHelp() : '');
      body._landing = markup;
    }
  }

  const connectionFailures = {
    SFTP_PANE_CHANGED: 'Another tab changed this file connection. Reconnect here and review the selection again.',
    SFTP_PANE_CLOSED: 'File connection closed. Connections expire after 10 idle minutes.',
    SFTP_HOST_REQUIRED: 'Host sign-in expired. Sign in to the node again.',
    SFTP_INTERRUPTED: 'Connection interrupted. Check the folder before retrying. Changes may have reached the machine.',
  };
  async function fileRequest(url, body, retryRead = false) {
    const gen = version;
    try {
      return await request(url, body);
    } catch (error) {
      if (gen !== version || !cwd || !Object.hasOwn(connectionFailures, error.code)) throw error;
      // Only a missing channel BEFORE a safe read can be restored silently.
      // Keep credentials, elevated access and writes out of this retry path.
      if (error.code === 'SFTP_PANE_CLOSED' && retryRead && usingSession() && !connectedAs && !elevated()) {
        try {
          await request('/api/sftp/connect', { vmid: body.vmid });
        } catch (failure) {
          if (gen === version) promptReconnect(failure.code === 'SFTP_HOST_REQUIRED' ? failure.code : error.code);
          throw failure;
        }
        if (gen !== version) throw error;
        return fileRequest(url, body);
      }
      promptReconnect(error.code);
      throw error;
    }
  }
  async function remote(a, extra = {}) {
    if (reopen && a !== 'connect') throw Error('Reconnect to continue.');
    if (readOnly() && !['connect', 'list', 'read', 'preview', 'download'].includes(a))
      throw Error('This container is read only.');

    if (backend === 'vm') return request('/api/vmfiles/' + a, { ...target(current), ...extra });
    if (agent()) return request('/api/manage/' + a, { ...target(current), ...extra });
    const vmid = viaHost() ? 'lxc:' + current.vmid : current.vmid;
    // Every call identifies its scope so a second tab cannot accidentally use
    // another file pane's administrator channel.
    if (elevated() && !allowElevation(current))
      throw Error('Use an approved owner account and connect to this host first.');
    return fileRequest('/api/sftp/' + a, { vmid, ...extra, ...(elevated() ? { elevated: true } : {}) },
      ['list', 'read', 'preview', 'download'].includes(a));
  }

  // Dragged row paths are always resolved from this guest's listing. A file
  // dropped from the computer is staged locally until the user approves it.
  function clearHover() {
    root?.querySelectorAll('.fileover').forEach((el) => el.classList.remove('fileover'));
  }
  function dragFile(e) {
    const data = e.dataTransfer;
    if (!root?.isConnected || root.closest('[hidden]') || !data || e.defaultPrevented) return;
    const receiver = e.target.closest?.('.file-root');
    if (receiver && receiver !== root) return;
    const incoming = data.types.includes('Files') || data.files.length;
    if (!incoming && !dragging) return;
    e.preventDefault();
    clearHover();
    const folder = e.target.closest?.('[data-folder]');
    const area = $('.filelist, .filelogin, .filedisc') || $('.filequeue');
    const ready = !lock && !doc && !document.querySelector('dialog[open]') && root.contains(e.target);
    if (!incoming) {
      const accept = !readOnly() && ready && folder && dragging.entries === listing &&
        !dragging.items.some(f => under(folder.dataset.folder, join(cwd, f.name), backend === 'vm' && /^\/[a-z]:/i.test(cwd)));
      if (e.type === 'dragover') {
        if (accept) folder.classList.add('fileover');
        data.dropEffect = accept ? 'move' : 'none';
        return;
      }
      const item = dragging;
      dragging = null;
      if (accept) run(() => localTransfer(item.items, 'move', cwd, folder.dataset.folder));
      return;
    }
    const accept = ready && area && !readOnly() && !windowsRoot();
    if (e.type === 'dragover') {
      if (accept) area.classList.add('fileover');
      data.dropEffect = accept ? 'copy' : 'none';
      return;
    }
    if (!accept)
      return toast(
        reopen ? 'Reconnect to upload files.' : readOnly() ? 'This container is read only.' : 'Open a folder or the file connection screen first.',
      );
    run(() => captureUpload(data));
  }
  async function captureUpload(data) {
    const gen = version, machine = current;
    const job = (sending = { stopped: false });
    const tray = $('[data-part=fileQueue]');
    tray.innerHTML = '<div class="filebar"><strong role="status">Checking files…</strong>' +
      button('stop', 'Cancel', 'thin') + '</div>';
    const check = () => {
      if (job.stopped) throw Error('Cancelled.');
      if (gen !== version || current !== machine || pendingAccess || readOnly() || windowsRoot())
        throw Error('Open a writable folder first.');
    };
    try {
      // Capture handles before the browser releases the drag or paste event.
      const files = await droppedItems(data, check, n => {
        tray.querySelector('strong').textContent = 'Checking files and folders · ' + n;
      });
      check();
      stage(files);
      closeClipboard();
    } catch (error) {
      if (!job.stopped) throw error;
    } finally {
      if (gen === version) {
        sending = null;
        showQueue();
      }
    }
  }
  function guardUnload(e) {
    if (doc?.dirty || sending) {
      e.preventDefault();
      e.returnValue = '';
    }
  }

  function mount(el) {
    root = el;
    // A pane keeps its own controls until it closes. Newly opened panes
    // take their initial values from the current account.
    const prefs = personalSettings(helpers.preferences?.());
    paneLimits = limitStamp();
    pageLength = prefs.filePageSize;
    tiles = prefs.fileView === 'grid';
    if (prefs.fileView === 'remember') {
      try { tiles = localStorage.getItem('atlas.fileView') === 'grid'; } catch {}
    }
    root.addEventListener('atlas-archive', onArchive);
    window.addEventListener('beforeunload', guardUnload);
    window.addEventListener('dragover', dragFile);
    window.addEventListener('drop', dragFile);
    clipboard.listeners.add(transferChanged);
    clipboard.deletions.add(receiveDeletion);
    version++;
    root.innerHTML = `<div class="title ex-title"><div><div class="page-label"><h1>File explorer</h1>${pageHelp('files')}</div><div class="sub">${'Browse and transfer files on your host, containers and VMs.'}</div></div>
    <div class="ex-connection"><div class="select"><select ${part('fileGuest')} aria-label="Select a host, container or VM"></select>${i('ChevronDown', 16)}</div><div ${part('methods')}></div></div></div>
    <div ${part('fileError')} role="alert"></div><div ${part('fileReopen')} hidden></div><div ${part('fileTransfer')}></div><div ${part('fileQueue')}></div><div ${part('fileBody')}></div>`;
    root.onpaste = (e) => {
      const target = e.target.closest('[data-part=exPasteTarget]');
      if (target) e.preventDefault();
      if (
        !$('.filelist') ||
        lock ||
        root.hidden ||
        (!target && e.target.closest('input:not([type=checkbox]),textarea,[contenteditable]'))
      )
        return;
      if (e.clipboardData?.files?.length) {
        e.preventDefault();
        run(() => captureUpload(e.clipboardData));
      } else if (target) {
        $('[data-part=fileError]').textContent =
          'Your browser did not provide files. Choose Upload or drag files here.';
      }
    };
    root.onclick = (e) => {
      const b = e.target.closest('button[data-f]');
      if (e.target.closest('.ex-path') && (!b || b.matches('.ex-crumbs [aria-current]')))
        return run(() => address(true));
      if (b?.dataset.f === 'chooseTarget') {
        if (lock) return;
        const menu = $('[data-part=fileGuest]');
        menu.focus();
        menu.click();
        return;
      }
      if (b?.dataset.f === 'reopen' && reopen === 'SFTP_HOST_REQUIRED') {
        if (lock) return;
        const g = current, gen = version, account = helpers.user?.();
        if (!helpers.connectNode || !hasHostAccess(helpers) || !mapped(g.node))
          return toast('Check host access for ' + g.node + ' before reconnecting.');
        return helpers.connectNode(g.node, () => {
          if (gen === version && account === helpers.user?.() && current === g && reopen && root?.contains(b))
            run(() => reopenHost());
        });
      }
      if (b?.dataset.f === 'machine') {
        const g = running().find((row) => String(row.vmid) === b.dataset.id);
        if (g) pick(g);
        else {
          const offline = guests().find((row) => String(row.vmid) === b.dataset.id);
          if (offline) helpers.showGuest?.(offline);
        }
        return;
      }
      if (current && ['setupNode', 'connectNode', 'refreshAccess'].includes(b?.dataset.f)) {
        if (lock || doc || cwd || reopen) return;
        const g = current, gen = version, account = helpers.user?.();
        const live = () => !lock && gen === version && account === helpers.user?.() &&
          current === g && root?.contains(b) && !doc && !cwd && !reopen;
        const find = () => running().find(row =>
          row.type === g.type && row.vmid === g.vmid && row.node === g.node && online(row.node));
        const retry = () => {
          if (!live()) return;
          const machine = find();
          if (!machine) return toast('This machine moved or stopped. Choose it again.');
          ids = null;
          backend = null;
          return pick(machine, [], terminalFolder);
        };
        if (!find()) return toast('This machine moved or stopped. Choose it again.');
        if (b.dataset.f === 'setupNode') {
          if (canSetUp(g)) helpers.setupNode(g.node, g.type === 'lxc' ? g.vmid : undefined);
        } else if (b.dataset.f === 'connectNode') {
          if (hasHostAccess(helpers) && mapped(g.node)) helpers.connectNode?.(g.node, retry);
        } else retry();
        return;
      }
      if (b?.dataset.f === 'stop' && sending) {
        sending.stopped = true;
        sending.controller?.abort();
        b.textContent = 'Stopping…';
        b.disabled = true;
      } else if (b) run(() => action(b.dataset.f, b.dataset));
    };
    root.ondragstart = (e) => {
      const row = e.target.closest('.filerow[draggable="true"]');
      if (!row || lock || readOnly()) return;
      const f = listing[row.dataset.key];
      dragging = { entries: listing, items: view.selected.has(+row.dataset.key) ? selection() : [f] };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-atlas-file', String(row.dataset.key));
    };
    root.ondragend = () => {
      dragging = null;
      clearHover();
    };
    root.ondragleave = (e) => {
      if (!e.relatedTarget || !e.target.closest('.fileover')?.contains(e.relatedTarget)) clearHover();
    };
    root.onchange = (e) => {
      const box = e.target;
      if (box.dataset.part === 'exAll' || box.hasAttribute('data-pick')) {
        if (lock) {
          refreshSelection();
          return;
        }
        if (box.dataset.part === 'exAll') {
          if (box.checked && selectable.length > maxEntries) {
            refreshSelection();
            toast('Filter the folder or choose up to ' + formatLimit(maxEntries) + '.');
            return;
          }
          view.selected = box.checked ? new Set(selectable) : new Set();
        } else if (box.checked && view.selected.size >= maxEntries) {
          box.checked = false;
          toast('Choose up to ' + formatLimit(maxEntries) + '.');
          return;
        } else if (box.checked) view.selected.add(+box.dataset.pick);
        else view.selected.delete(+box.dataset.pick);
        refreshSelection();
        return;
      }
      if (e.target.dataset.part === 'fileGuest') {
        if (!e.target.value) {
          run(() => home(false));
          return;
        }
        const g = running().find((g) => String(g.vmid) === e.target.value);
        if (g) pick(g);
        else e.target.value = current?.vmid || '';
      }
      if (e.target.dataset.part === 'folderIn' || (e.target.dataset.part === 'fileIn' && e.target.files?.length)) {
        const selected = Array.from(e.target.files);
        e.target.value = '';
        run(() => stage(e.target.dataset.part === 'folderIn' ? pickedFolders(selected) : selected));
      }
    };
    root.onsubmit = (e) => {
      e.preventDefault();
      const f = e.target,
        data = Object.fromEntries(new FormData(f));
      if (f.dataset.part === 'guestLogin') {
        f.elements.password.value = '';
        const gen = version;
        run(async () => {
          if (reopen) {
            if (connectedAs && data.username !== connectedAs) throw Error('Reconnect with the original account.');
            return reopenHost(data);
          }
          const { cwd: path } = await remote('connect', data);
          if (gen === version) {
            connectedAs = data.username;
            await firstFolder(path);
          }
        });
      } else if (f.dataset.part === 'browse') run(() => (agent() ? openFile(data.path) : list(data.path)));
      else if (readOnly()) return;
      else if (f.dataset.part === 'create') run(() => createItem(f.dataset.mode, data.name));
      else if (f.dataset.part === 'relocate')
        run(() => relocate(f.dataset.mode, f.dataset.path, data.destination));
    };
    root.oninput = (e) => {
      if (e.target.dataset.part === 'fileQuery') {
        if (lock) {
          e.target.value = view.query;
          return;
        }
        view.selected.clear();
        displayList(e.target.value);
      }
    };
    root.onkeydown = (e) => {
      if (e.target.closest('[data-part=exPasteTarget]')) {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeClipboard();
        }
        return;
      }
      if (
        e.key === 'Escape' &&
        e.target.closest('[data-part=browse]') &&
        !agent() &&
        !$('[data-part=browse] input').hidden
      ) {
        e.preventDefault();
        address(false);
        return;
      }
      if (
        $('.filelist') &&
        !lock &&
        !e.target.closest('textarea,input:not([type=checkbox]),select,[contenteditable]')
      ) {
        if (
          e.key === 'Delete' &&
          e.target.closest('.filelist') &&
          !e.repeat &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.shiftKey
        ) {
          const row = e.target.closest('.filerow');
          if (view.selected.size && [...view.selected].every((k) => canDelete(listing[k]))) {
            e.preventDefault();
            run(() => action('deleteSelected'));
          } else if (!view.selected.size && row && canDelete(listing[row.dataset.key])) {
            e.preventDefault();
            run(() => action('delete', row.dataset));
          }
          return;
        }
        if (e.key === 'Escape') {
          view.selected.clear();
          refreshSelection();
          return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
          const key = e.key.toLowerCase();
          if (key === 'l' && e.target.closest('.filelist')) {
            e.preventDefault();
            address(true);
            return;
          }
          if (key === 'a') {
            e.preventDefault();
            if (!$('[data-part=exAll]').checked) $('[data-part=exAll]').click();
            return;
          }
          if (
            ((key === 'x' && !readOnly()) || key === 'c') &&
            view.selected.size &&
            !window.getSelection()?.toString()
          ) {
            e.preventDefault();
            const share = readOnly() || helpers.multipleExplorers?.();
            run(() => action(key === 'x' ? 'cut' : share ? 'transfer' : 'duplicate'));
            return;
          }
          if (key === 'v' && (view.basket || clipboard.data)) {
            e.preventDefault();
            run(() => action('paste'));
            return;
          }
        }
      }
      if (!e.target.closest('.fileedit') || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      if (!e.repeat && $('[data-part=save]') && !$('[data-part=save]').disabled) run(() => action('save'));
    };
  }

  function options() {
    const opts = '<option value="">All machines</option>' + fileOptions();
    const select = $('[data-part=fileGuest]');
    if (select._html !== opts) {
      select.innerHTML = opts;
      select._html = opts;
      select.value = current?.vmid || '';
    }
  }
  async function home(disconnect = true) {
    const gen = version;
    if ((queue.length && !(await approved('Clear queued files and return to all machines?'))) || (await dirty())) {
      if (gen !== version) return;
      $('[data-part=fileGuest]').value = current?.vmid || '';
      return;
    }
    if (gen !== version) return;
    if (!disconnect && !(await prepareSwitch())) return;
    if (gen !== version) return;
    if (ssh() && (cwd || elevated())) await request('/api/sftp/close', {});
    if (gen !== version) return;
    if (disconnect) clearTransfer();
    resetReopen();
    view = newDirectory();
    current = backend = connectedAs = terminalFolder = cwd = doc = listing = dragging = pendingISO = lastISO = media = null;
    queue = [];
    ids = null;
    $('[data-part=methods]').replaceChildren();
    $('[data-part=fileQueue]').replaceChildren();
    $('[data-part=fileBody]')._landing = null;
    options();
    $('[data-part=fileGuest]').value = '';
    await landing();
  }
  function files() {
    if (!root) return;
    if (clipboard.data && clipboard.data.user !== helpers.user?.()) clearTransfer();
    if (!lock && paneLimits !== limitStamp()) {
      paneLimits = limitStamp();
      view.historyLimit(helpers.preferences?.()?.folderHistory);
      if ($('.filelist')) {
        $('.ex-places').innerHTML = explorer.places(cwd, view);
        if (view.selected.size > maxEntries) {
          view.selected.clear();
          refreshSelection();
          toast('Selection cleared. Choose up to ' + formatLimit(maxEntries) + '.');
        }
        folderHint();
      }
      if (disc() && $('[data-part=discHint]')) $('[data-part=discHint]').textContent = discHint();
      if (queue.length && !agent()) showQueue();
      showTransfer();
    }
    if (clipboard.data && !lock && !$('.ex-transfer')) showTransfer();
    options();
    if (!current) landing();
    if (current && !running().some((g) => g.vmid === current.vmid && g.node === current.node && g.type === current.type))
      $('[data-part=fileError]').textContent =
        'This machine is no longer running or visible. Save a local copy of any edits.';
  }

  function destroy() {
    root?.removeEventListener('atlas-archive', onArchive);
    sending?.controller?.abort();
    window.removeEventListener('beforeunload', guardUnload);
    window.removeEventListener('dragover', dragFile);
    window.removeEventListener('drop', dragFile);
    version++;
    clipboard.listeners.delete(transferChanged);
    clipboard.deletions.delete(receiveDeletion);
    if (!suffix && !helpers.multipleExplorers) clearTransfer();
    view = directoryState();
    selectable = [];
    discovering = false;
    if (!helpers.management) manage.destroy?.();
    root?.replaceChildren();
    hosts = [];
    reopen = false;
    pendingAccess = null;
    lastRequest = null;
    inventoryStamp = '';
    root = ids = current = backend = connectedAs = terminalFolder = cwd = doc = listing = sending = dragging = null;
    queue = [];
    pendingISO = lastISO = media = null;
    lock = false;
  }
  async function approved(message) {
    const gen = version;
    return (await ask(message)) && gen === version && !!root;
  }
  async function dirty() {
    return doc?.dirty && !(await approved('Discard your unsaved changes?'));
  }
  async function run(fn, preserveError = false) {
    if (lock || !root) return;
    const gen = version;
    lock = true;
    root.classList.add('filebusy');
    if (!preserveError) $('[data-part=fileError]').textContent = '';
    $('[data-part=fileGuest]').disabled = true;
    try {
      await fn();
    } catch (e) {
      if (root && gen === version && !(reopen && e.code === reopen)) $('[data-part=fileError]').textContent = e.message;
    } finally {
      if (root && gen === version) {
        lock = false;
        root.classList.remove('filebusy');
        $('[data-part=fileGuest]').disabled = false;
        $('[data-part=fileGuest]').value = current?.vmid || '';
        showTransfer();
        helpers.fileNavChanged?.();
        if (pendingAccess) {
          const changed = pendingAccess;
          pendingAccess = null;
          if (changed === current) await updateAccess(true);
        }
      }
    }
  }
  // A terminal location is a one-shot hint for this machine, never shell input.
  // Keep it through a manual login but discard it when switching targets.
  async function firstFolder(home) {
    const folder = terminalFolder, gen = version;
    terminalFolder = null;
    if (!folder || home === folder) return list(home);
    try {
      await list(folder, undefined, home);
    } catch (error) {
      if (gen !== version) return;
      await list(home);
      if (gen === version)
        $('[data-part=fileError]').textContent = 'Could not open the terminal folder. ' + error.message;
    }
  }
  async function pick(g, incoming = [], directory) {
    if (!root || !g) return;
    const selected = Array.from(incoming);
    const hint = !selected.length && typeof directory === 'string' && directory.startsWith('/') &&
      directory.length <= 4096 && !/[\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ufffd]/u.test(directory) &&
      (directory === '/' || directory.slice(1).split('/').every(plainName)) ? directory : null;
    const same = current?.vmid === g.vmid && current.node === g.node && current.type === g.type;
    if (lock) {
      $('[data-part=fileGuest]').value = current?.vmid || '';
      if (selected.length) toast('Wait for the current transfer to finish before dropping files.');
      return;
    }
    const gen = version;
    await run(async () => {
      if (
        !same &&
        ((queue.length && !(await approved('Clear the files queued for ' + guestName() + '?'))) || (await dirty()))
      ) {
        if (gen === version) $('[data-part=fileGuest]').value = current?.vmid || '';
        return;
      }
      if (gen !== version) return;
      if (same && hint && browsing() && cwd) {
        if (queue.length || doc?.dirty) return toast('Finish the current edits or uploads before changing folders.');
        return list(hint);
      }
      if (same && hint) terminalFolder = hint;
      if (!same || !backend) {
        if (!same && !(await prepareSwitch())) return;
        if (gen !== version) return;
        if (ssh() && (cwd || elevated())) await request('/api/sftp/close', {});
        if (gen !== version) return;
        resetReopen();
        if (!same) queue = [];
        current = g;
        terminalFolder = hint;
        options();
        view = newDirectory();
        pendingISO = lastISO = media = null;
        cwd = doc = listing = backend = connectedAs = dragging = null;
        $('[data-part=fileGuest]').value = g.vmid;
        $('[data-part=methods]').replaceChildren();
        $('[data-part=fileQueue]').replaceChildren();
        $('[data-part=fileBody]').innerHTML = empty('Checking file access…');
        try {
          await access();
        } catch (error) {
          if (gen !== version) return;
          $('[data-part=fileBody]').innerHTML = machineHelp(g, error.message);
          return;
        }
        if (gen !== version) return;
        if (!ids || inventoryStamp !== stamp() ||
            !running().some(row => row.node === g.node && row.type === g.type && row.vmid === g.vmid)) {
          $('[data-part=fileBody]').innerHTML = machineHelp(g,
            'Inventory changed. Check connections and choose the machine again.',
          );
          return;
        }
        const host = g.type === 'node';
        const via = bridge(g);
        const vmBrowse = vmBrowser(g);
        if (blocked(g) || !online(g.node) || (protectedGuest(g) && !via)) {
          $('[data-part=fileBody]').innerHTML = machineHelp(g);
          return;
        }
        const sftp = host ? hosts.some(h => h.node === g.node) : !protectedGuest(g) && ids.includes(g.vmid),
          canDisc = filesForDisc();
        const qga = g.type === 'qemu' && config().agentFilesEnabled && !config().protectedIds?.includes(g.vmid);
        const directButton = sftp ? button('sftp', loginLabel(g)) : '';
        const viaButton = via ? button('bridge', bridgeLabel(g)) : '';
        const preferBridge = via && (!sftp || hostSession(g));
        $('[data-part=methods]').innerHTML =
          (preferBridge ? viaButton + directButton : directButton + viaButton) +
          (allowElevation(g)
            ? button(
                'elevated',
                i('ShieldCheck', 14) + 'Administrator files',
                'thin',
                'aria-pressed="false" title="Open this host as root with sudo"',
              )
            : '') +
          (vmBrowse ? button('vm', 'Browse VM') : '') +
          (canDisc ? button('disc', 'Data disc') : '') +
          (qga ? button('agent', 'By path') : '');
        if (!sftp && !via && !vmBrowse && !qga && !canDisc) {
          $('[data-part=fileBody]').innerHTML = machineHelp(g);
          return;
        }
        if (selected.some(f => f.tree) && !sftp && !via && !vmBrowse) {
          $('[data-part=fileBody]').innerHTML = machineHelp(g, 'Folder uploads need Browse VM or SFTP. Compress folders before using a data disc.');
          return;
        }
        const preferVm = vmBrowse && (!sftp || selected.every(f => !tooLarge(f, vmLimit)));
        const preferDisc =
          canDisc && !selected.some(f => f.tree) && ((!sftp && !vmBrowse) || selected.some((f) => f.size > (sftp ? uploadLimit() : vmLimit)));
        try {
          await choose(preferDisc ? 'disc' : preferBridge ? 'bridge' : preferVm ? 'vm' : sftp ? 'sftp' : 'agent');
        } catch (error) {
          if (gen !== version) return;
          if (backend !== 'vm' || !canDisc || !selected.length || selected.some(f => f.tree)) throw error;
          toast('VM browser unavailable. Checking for an empty disc drive.');
          await choose('disc');
        }
        if (gen !== version) return;
        if (
          disc() &&
          !canMount() &&
          !media?.mounted.length &&
          qga &&
          selected.length === 1 &&
          selected[0].size <= 40960
        ) {
          await choose('agent');
          if (gen === version) toast('No empty data disc is available. Choose an existing VM file to replace.');
        }
      }
      if (gen === version && backend && selected.length) {
        if (
          same &&
          filesForDisc() &&
          !doc &&
          !queue.length &&
          !selected.some(f => f.tree) &&
          !disc() &&
          ((agent() && (selected.length > 1 || selected[0].size > 40960)) ||
            (browsing() && selected.some((f) => f.size > maxFile())))
        )
          await choose('disc');
        if (gen === version) stage(selected);
      }
    });
  }

  async function choose(method) {
    if (method === backend && ssh() && cwd && !elevated()) return;
    const gen = version;
    const changeScope = method === 'elevated' || elevated();
    if (method === 'elevated' && !allowElevation(current)) return;
    if (['agent', 'disc'].includes(method) && queue.some(f => f.tree))
      throw Error('Clear queued folders before switching to a file-only method.');
    if (changeScope && queue.length && !(await approved('Clear the upload queue before switching host access?')))
      return;
    if (gen !== version || (await dirty()) || gen !== version) return;
    if (ssh() && (cwd || elevated())) await request('/api/sftp/close', {});
    if (gen !== version) return;
    resetReopen();
    if (changeScope) {
      queue = [];
      $('[data-part=fileQueue]').replaceChildren();
    }
    backend = method;
    connectedAs = elevated() ? 'root via sudo' : null;
    view = newDirectory();
    cwd = doc = listing = dragging = null;
    root.querySelectorAll('[data-part=methods] button').forEach((b) => {
      b.classList.toggle('chosen', b.dataset.f === backend);
      if (b.dataset.f === 'elevated') b.setAttribute('aria-pressed', String(elevated()));
    });
    if (disc()) return loadMedia();
    if (backend === 'vm') {
      $('[data-part=fileBody]').innerHTML = empty('Opening the VM file system…');
      showQueue();
      try {
        await firstFolder('/');
      } catch (err) {
        if (gen === version)
          $('[data-part=fileBody]').innerHTML =
            `<div class="card filelogin"><h2>VM file access</h2><p>Enable the QEMU guest agent in the VM’s Proxmox options, then make sure its service is running inside the VM. Use PowerShell on Windows or Python 3 on Linux.</p>
            <p>${ids.includes(current.vmid) ? 'VM login uses an account inside the machine. ' : ''}${filesForDisc() ? 'To send files without the agent, use Data disc with an empty CD/DVD drive.' : ''}</p>
            ${button('vm', 'Retry', 'primary')} ${ids.includes(current.vmid) ? button('sftp', loginLabel(current)) : ''} ${filesForDisc() ? button('disc', 'Data disc') : ''}</div>`;
        throw err;
      }
      return;
    }

    if (usingSession()) {
      $('[data-part=fileBody]').innerHTML = empty('Opening files on ' + esc(guestName()) + '…');
      showQueue();
      try {
        const { cwd: path } = await remote('connect');
        if (gen === version) await firstFolder(path);
      } catch (err) {
        if (gen !== version) return;
        const fallback = viaHost() && !readOnly() && ids.includes(current.vmid);
        $('[data-part=fileError]').textContent = err.message;
        $('[data-part=fileBody]').innerHTML =
          `<section class="card filelogin"><h2>Couldn’t open ${esc(guestName())}</h2>
          <p>Reconnect to ${esc(current.node)} for this session, then retry.${fallback ? ' You can also use an account inside this container.' : ''}</p>
          <div class="ex-access-buttons">${connectButton(current)}${checkButton()}${fallback ? button('sftp', loginLabel(current)) : ''}</div></section>`;
      }
      return;
    }
    if (agent()) {
      $('[data-part=fileBody]').innerHTML =
        `<section class="card filelogin fileagent"><h2>VM file by path</h2><p>The QEMU guest agent can open an existing file up to 40 KiB. ${'To add files, use a connected file browser or Data disc.'}</p>
        <form ${part('browse')}><input name="path" aria-label="Full path inside the VM" placeholder="Full path inside the VM" required><button class="primary">Open file</button></form>
        <div class="fileagent-upload">${button('upload', i('ArrowUpFromLine', 16) + 'Choose file')}<input type="file" hidden ${part('fileIn')} aria-label="Choose a replacement file"><small>Or drop a file to replace an existing VM file</small></div></section>${vmBrowseHelp()}`;
    } else {
      $('[data-part=fileBody]').innerHTML = loginForm();
    }
    showQueue();
  }

  function loginForm() {
    const host = current.type === 'node';
    const account = hostName(helpers) || 'root';
    const identity =
      reopen && connectedAs
        ? 'value="' + esc(connectedAs) + '" readonly'
        : viaHost() || host
        ? 'value="' + esc(account) + '"' + (viaHost() || account !== 'root' ? ' readonly' : '')
        : '';
    const form = `<form ${part('guestLogin')} method="post">
        <label>Username<input name="username" ${identity} required autocomplete="off" autocapitalize="none" spellcheck="false"></label>
        <label>Password<input name="password" type="password" required autocomplete="off"></label>
        <button class="primary">${reopen ? 'Reconnect' : viaHost() ? 'Connect via host' : 'Open files'}</button></form>`;
    if (reopen) return form;
    const heading = host || viaHost() ? 'Host login' : loginLabel(current);
    const instructions = viaHost()
        ? 'Sign in as ' + esc(account) + ' on ' + esc(current.node) + ' to browse this container.'
        : host
          ? 'Use a host account. Changes here affect the Proxmox server itself.'
          : 'Use an account inside this ' + (current.type === 'lxc' ? 'container' : 'VM') + ' with file access.';
    const hostActions = (host || viaHost()) && connectButton(current);
    return `<section class="card filelogin"><h2>${heading}</h2><p><strong>${esc(guestName())}</strong><br>${instructions} The connection closes after 10 idle minutes.</p>
        ${readOnly() ? `<p>Read only · ${readReason()}</p>` : ''}
        ${hostActions ? `<div class="ex-access-buttons">${hostActions}${checkButton()}</div><p>Or sign in for this file pane only.</p>` : ''}
        ${form}</section>`;
  }

  // The installation setting is only one of the two permission checks.
  // Discover the actual rights for this account, including the host helper.
  function bridgeMode() {
    const host = bridge(current);
    if (!host) return 'unavailable';
    if (helperReadOnly()) return 'helper';
    if (pythonReader()) return 'python';
    return bridgeLabel(current);
  }
  function applyFileAccess(snapshot, vmid) {
    if (!Array.isArray(snapshot?.rows) || !isOwner(helpers)) return;
    const row = snapshot.rows.find(r => r.vmid === +vmid);
    if (row) return refreshFileAccess({ node: row.node, vmid: row.vmid, revision: snapshot.revision });
  }
  async function refreshFileAccess(change) {
    if (!root || !config().sftpEnabled || (!ids && !lastRequest)) return;
    const gen = version;
    try {
      await accessFor(stamp(), gen, change);
    } catch (error) {
      if (gen !== version || !root || !viaHost() || !cwd) return;
      // A saved change has already closed this channel. Never display a
      // writable editor against an unverified replacement connection.
      if (change?.node === current.node && change.vmid === +current.vmid) promptReconnect();
      $('[data-part=fileError]').textContent = 'Could not refresh file permissions. ' + error.message;
      return false;
    }
  }
  function reconcileAccess(previous, change) {
    if (!current) return $('.ex-landing') ? landing() : undefined;
    if (current.type !== 'lxc') return;
    const badge = $('[data-part=methods] [data-f=bridge]');
    if (badge) badge.textContent = bridgeLabel(current);
    if (!viaHost()) return;
    const invalidated = change?.node === current.node && change.vmid === +current.vmid;
    if (previous === bridgeMode() && !invalidated) return;
    if (reopen) return renderAccess();
    if (lock) {
      pendingAccess = current;
      if (sending && readOnly()) sending.stopped = true;
      return;
    }
    return updateAccess();
  }
  function resetReopen() {
    reopen = false;
    const panel = $('[data-part=fileReopen]');
    panel.replaceChildren();
    panel.hidden = true;
  }
  function promptReconnect(reason = reopen || 'permissions') {
    if (reason === reopen) return;
    reopen = reason;
    const panel = $('[data-part=fileReopen]');
    const copy = sending && sending === clipboard.job;
    const label = copy ? (sending.writing ? 'Copy paused at destination' : 'Copy stopped at source') : 'Disconnected';
    const message = connectionFailures[reason] || 'File permissions changed. Reconnect to apply them.';
    const shared = usingSession() || reason === 'SFTP_HOST_REQUIRED';
    panel.innerHTML = `<div role="alert"><strong>${label} · ${esc(guestName())}</strong><small>${message}</small></div>
      ${shared ? button('reopen', i('RefreshCw', 14) + 'Reconnect', 'primary') : loginForm()}`;
    panel.hidden = false;
    renderAccess();
    if (copy) toast(label + ' · ' + guestName() + '. Reconnect to continue.');
    panel.scrollIntoView?.({ block: 'nearest' });
  }
  function renderAccess() {
    if ($('.filelist')) {
      // Replace only the action controls. Keep the folder, search, selection,
      // scrolling and navigation history without recording another visit.
      const template = document.createElement('template');
      template.innerHTML = explorer.frame(cwd, view);
      $('.ex-device')?.remove();
      $('.ex-actions').replaceWith(template.content.querySelector('.ex-actions'));
      folderHint();
      const scrollTop = $('.ex-main').scrollTop;
      displayList(view.query, folderPage);
      $('.ex-main').scrollTop = scrollTop;
    }
    doc?.updateAccess?.();
    for (const b of root.querySelectorAll(':is([data-part=create],[data-part=relocate]) .primary'))
      b.disabled = readOnly();
    showQueue();
    showTransfer();
  }
  function updateAccess(preserveError = false) {
    if (!cwd || !viaHost()) return;
    if (!bridge(current)) return promptReconnect('SFTP_HOST_REQUIRED');
    if (!usingSession() || connectedAs) return promptReconnect();
    renderAccess();
    return run(() => reopenHost(), preserveError);
  }
  async function reopenHost(data = {}) {
    const gen = version;
    if (reopen && viaHost()) {
      const refreshed = await refreshFileAccess();
      if (gen !== version || refreshed === false) return;
    }
    let home;
    if (!online(current.node) || !running().some(g =>
        g.vmid === current.vmid && g.node === current.node && g.type === current.type))
      throw Error('This machine moved or stopped. Save a local copy of any edits.');
    try {
      // The server closed only this container's channel. Reopen it before
      // allowing any new saves, and never retry an interrupted write.
      ({ cwd: home } = await remote('connect', data));
    } catch (err) {
      if (gen === version) promptReconnect();
      throw err;
    }
    if (gen !== version) return;
    // A write might have arrived despite a lost response. Check for new
    // conflicts against a fresh listing before offering Paste or Upload again.
    const restoring = reopen;
    if (restoring) resetReopen();
    if ($('.filelist')) {
      let info;
      try {
        info = await remote('list', { path: cwd });
        if (info.cwd !== cwd) throw Error('The folder redirects elsewhere. Check the path before reconnecting.');
      } catch (error) {
        // The channel may be healthy even though the previous folder is gone.
        // Keep open editors intact and never replay a transfer in another folder.
        if (gen === version && restoring && !reopen && !doc && home && home !== cwd &&
            [403, 404].includes(error.status)) {
          const previous = cwd;
          try {
            await list(home);
            if (gen === version)
              $('[data-part=fileError]').textContent =
                `Reconnected, but couldn’t reopen ${previous}. ${error.message} Opened ${home}. Check the destination before retrying.`;
            return;
          } catch (fallback) {
            error = fallback;
          }
        }
        if (gen === version && restoring && !reopen) promptReconnect(restoring);
        throw error;
      }
      if (gen !== version) return;
      replaceEntries(info.entries);
    }
    renderAccess();
  }

  function canMount() {
    return media?.empty.length && media.stores.length;
  }
  const filesForDisc = () =>
    current?.type === 'qemu' && config().discsEnabled && !config().protectedIds?.includes(current.vmid);
  function discLimits() {
    const prefs = helpers.preferences?.();
    return {
      files: Math.min(maxEntries, optionalLimit(prefs?.discFiles, defaults.discFiles)),
      bytes: optionalLimit(prefs?.discBytes, defaults.discBytes),
    };
  }
  function discIssue(files) {
    const limits = discLimits();
    if (files.length > limits.files) return 'Data discs accept up to ' + formatLimit(limits.files, 'files') + '.';
    if (files.some(f => f.size >= 4 * 1024 ** 3)) return 'Each data disc file must be smaller than 4 GiB.';
    if (files.reduce((n, f) => n + f.size, 0) > limits.bytes)
      return 'Data discs accept up to ' + formatLimit(limits.bytes, 'bytes') + ' in total.';
    return '';
  }
  function discHint() {
    const limits = discLimits();
    const count = limits.files === Number.MAX_SAFE_INTEGER ? 'Unlimited file count' : 'Up to ' + formatLimit(limits.files, 'files');
    return count + ' · ' + formatLimit(limits.bytes, 'bytes') + ' total';
  }
  const mediaCall = (action, fields = {}) => request('/api/manage/' + action, { ...target(current), ...fields });
  const keepNotice =
    'The ISO stays on Proxmox storage after ejection. Anyone with access to the ISO can read it. Delete it manually in Proxmox when finished.';

  async function loadMedia() {
    const gen = version;
    media = null;
    $('[data-part=fileBody]').innerHTML = empty('Checking the VM’s optical drives…');
    showQueue();
    let problem = '';
    try {
      const result = await mediaCall('discs');
      if (gen !== version) return;
      media = result;
      if (pendingISO && media.mounted.some((m) => m.volid === pendingISO)) {
        queue = [];
        pendingISO = null;
      }
    } catch (e) {
      if (gen !== version) return;
      problem = e.message || 'Could not read the optical drives.';
    }
    const chooser = (label, id, options) =>
      `<label>${label}<span class="select"><select ${part(id)}>${options.map((value) => `<option>${esc(value)}</option>`).join('')}</select>${i('ChevronDown', 16)}</span></label>`;
    const ready = canMount();
    const fallback = $('[data-part=methods] [data-f="agent"]')
      ? ' For an existing file up to 40 KiB, choose By path.'
      : '';
    const note =
      problem ||
      (!media.empty.length
        ? 'This VM needs an empty CD/DVD drive. Occupied drives are left alone.'
        : !media.stores.length
          ? 'No compatible ISO storage is available.'
          : '');
    $('[data-part=fileBody]').innerHTML = `<section class="card filedisc">
      <div class="filebar"><strong>${i('CircleDot', 17)} Data disc · ${esc(guestName())}</strong>${icon('disc', 'RefreshCw', 'Refresh drives')}</div>
      <div class="filediscbody">
      ${(media?.mounted || []).map((item, n) => `<div class="mountediso"><div><strong>${esc(item.drive)} · Mounted</strong><small>${esc(item.volid)}</small></div>${button('eject', 'Eject', 'thin', `data-key="${n}"`)}</div>`).join('')}
      ${media?.mounted.length ? '<p>Open the CD/DVD drive inside the VM and copy the files out before ejecting.</p>' : ''}
      ${lastISO && !media?.mounted.some((m) => m.volid === lastISO) ? `<p>Last uploaded ISO on this VM<br><code>${esc(lastISO)}</code></p>` : ''}
      ${
        ready
          ? `<div class="disccontrols">
      ${chooser('Empty drive', 'discDrive', media.empty)}
      ${chooser('ISO storage', 'discStore', media.stores)}
      ${button('upload', i('ArrowUpFromLine', 16) + 'Choose files')}<input type="file" hidden multiple ${part('fileIn')} aria-label="Choose data disc files">
      </div><p>Drop files here. <span ${part('discHint')}>${discHint()}</span>. Open <strong>ATLAS_FILES</strong> inside the VM to copy the files from the read-only disc.</p>`
          : `<p>${esc(note + fallback)}</p>`
      }
      <small>${keepNotice}</small></div></section>${vmBrowseHelp()}`;
    showQueue();
  }
  async function eject(n) {
    const { drive, volid } = media.mounted[n];
    if (
      !(await approved(
        `Eject ${drive} on ${guestName()}?\n\n${volid}\n\nFinish copying files in the VM first. The ISO will remain on storage.`,
      ))
    )
      return;
    const gen = version;
    try {
      await mediaCall('eject', { digest: media.digest, drive, volid });
      if (gen === version) {
        lastISO = volid;
        toast('Disc ejected. The ISO remains on Proxmox storage.');
      }
    } finally {
      if (gen === version) await loadMedia();
    }
  }
  async function sendDisc() {
    if (!filesForDisc() || !canMount() || !queue.length) return;
    const gen = version,
      { node, vmid } = current,
      { digest } = media;
    const drive = $('[data-part=discDrive]').value,
      storage = pendingISO?.split(':')[0] || $('[data-part=discStore]').value;
    if (!media.empty.includes(drive) || !media.stores.includes(storage))
      throw Error('Refresh drives and confirm the storage is still available.');
    if (
      !(await approved(
        `${pendingISO ? 'Mount the uploaded data disc' : 'Upload and mount ' + queue.length + ' file' + (queue.length === 1 ? '' : 's')} on ${guestName()}?\n\nNode ${node} · Drive ${drive} · Storage ${storage}${pendingISO ? '\n' + pendingISO : ''}\n\n${keepNotice}`,
      ))
    )
      return;
    sending = {};
    $('[data-part=fileQueue]').innerHTML =
      `<section class="card filequeue"><div class="filebar"><strong role="status">Preparing data disc…</strong></div><progress aria-label="Disc upload"></progress></section>`;
    const status = $('[data-part=fileQueue] strong'),
      meter = $('[data-part=fileQueue] progress');
    root.querySelectorAll('.filedisc select').forEach((el) => (el.disabled = true));
    try {
      if (!pendingISO) {
        const blob = await buildDisc(queue, helpers.preferences?.());
        if (gen !== version) return;
        const progress = (sent, total) => {
          if (gen !== version) return;
          meter.max = total || blob.size;
          meter.value = sent;
          status.textContent =
            sent >= meter.max ? 'Verifying upload…' : `Uploading disc · ${bytes(sent)} of ${bytes(meter.max)}`;
        };
        progress(0, blob.size);
        const volid = await helpers.uploadDisc({ node, storage, vmid, blob, progress });
        if (gen !== version) return;
        pendingISO = lastISO = volid;
      }
      status.textContent = `Mounting ${drive} on ${guestName()}…`;
      await mediaCall('mount', { drive, digest, volid: pendingISO });
      if (gen !== version) return;
      queue = [];
      pendingISO = null;
      toast('Data disc mounted. Open the VM’s CD/DVD drive to copy the files.');
    } finally {
      if (gen === version) {
        sending = null;
        await loadMedia();
      }
    }
  }

  function normalizePath(path) {
    if (backend === 'vm' && /^[a-z]:(?:[\\/]|$)/i.test(path)) path = '/' + path.replaceAll('\\', '/');
    return path;
  }
  async function list(path, index, home) {
    const gen = version;
    if ((await dirty()) || gen !== version) return;
    path = normalizePath(path);
    const folder = path.replace(/\/+$/, '') || '/';
    let info;
    try {
      info = await remote('list', { path: folder });
    } catch (error) {
      if (error.status !== 403 || !['The filesystem denied access to this folder.', 'SSH account lacks permission.'].includes(error.message)) throw error;
      const hint = viaHost() && folder === '/lost+found'
        ? 'This filesystem recovery folder can belong to an unmapped host account, even for container root.'
        : 'Check the folder owner and permissions, including access to each parent folder.';
      throw Error(`Can’t open ${folder}. ${hint}`);
    }
    if (gen !== version) return;
    const same = cwd === info.cwd && !!$('.filelist');
    const previousPage = same ? folderPage : 0, previousQuery = same ? view.query : '';
    const scrollTop = same ? $('.ex-main').scrollTop : 0;
    doc = dragging = null;
    cwd = info.cwd;
    listing = info.entries;
    await view.visit(cwd, index, {
      home,
      account: config().persistWorkspace === false ? null : helpers.user?.(),
      node: current.node,
      type: current.type,
      vmid: current.vmid,
      backend,
      connectedAs,
    });
    if (gen !== version) return;
    $('[data-part=fileBody]').innerHTML = explorer.frame(cwd, view);
    folderHint();
    const crumbs = $('.ex-crumbs');
    crumbs.scrollLeft = crumbs.scrollWidth;
    $('[data-part=fileQuery]').value = previousQuery;
    displayList(previousQuery, previousPage);
    $('.ex-main').scrollTop = scrollTop;
    showQueue();
    helpers.folderShown?.($('.ex-body'));
    focusFiles();
  }
  function folderHint() {
    $('.filelist').classList.toggle('ex-readonly', !!readOnly());
    $('.ex-read-reason')?.remove();
    if (readOnly() && !reopen) {
      const canManage = isOwner(helpers) && config().filePermissionsEnabled && bridge(current) &&
        !atlasLxc(current) && !pythonReader() && !helperReadOnly();
      const manage = canManage
        ? `<button type="button" class="textbtn" data-action="filePermissions" data-access-id="${+current.vmid}">Manage access</button>`
        : '';
      $('.ex-actions').insertAdjacentHTML('afterbegin',
        `<small class="ex-read-reason" role="status">${i('LockKeyhole', 14)}<span><strong>Read only</strong> · ${readReason()}</span>${manage}</small>`);
    }
    if (windowsRoot()) {
      for (const b of root.querySelectorAll('.ex-actions :is([data-f=mkdir],[data-f=new])')) b.disabled = true;
    }
    if (!ssh()) $('.filelist [data-f="disconnect"]')?.remove();
    $('[data-part=fileDropHint]').textContent = reopen
      ? 'Reconnect to continue.'
      : windowsRoot()
        ? 'Choose a drive, then open a folder · 1 MiB per file · Edit existing files up to 32 KiB'
        : readOnly()
          ? largeFiles()
            ? 'Read only · Open large logs in sections or download the full file'
            : 'Read only · Download files up to ' + sizeLabel() + ' each'
          : (elevated() ? 'Administrator · root via sudo · ' : current.type === 'node' ? 'Proxmox host · ' : '') +
            'Drop files or folders to upload · ' +
            (maxFile() === Number.MAX_SAFE_INTEGER ? 'Upload size unlimited' : sizeLabel() + ' each') +
            (backend === 'vm'
              ? ' · Edit existing files up to 32 KiB'
              : ' · Drag items into folders to move them');
  }
  function focusFiles() {
    if (helpers.isActivePane && !helpers.isActivePane()) return;
    if (root?.isConnected && !root.closest('[hidden]') && !document.querySelector('dialog[open]'))
      $('.filelist')?.focus({ preventScroll: true });
  }
  function closeClipboard() {
    if (!$('[data-part=exPasteTarget]')) return;
    $('.ex-device').remove();
    focusFiles();
  }
  function openClipboard() {
    if ($('[data-part=exPasteTarget]')) return closeClipboard();
    $('.ex-actions').insertAdjacentHTML(
      'afterend',
      `<div class="ex-device">
        <div ${part('exPasteTarget')} role="textbox" contenteditable="true" tabindex="0" aria-label="Paste files from your device" spellcheck="false" data-hint="Paste a file or screenshot here · Ctrl+V / ⌘V"></div>
        ${button('upload', 'Choose files', 'thin')}${icon('closeClipboard', 'X', 'Close paste area')}
      </div>`,
    );
    const box = $('[data-part=exPasteTarget]');
    box.onbeforeinput = (e) => e.preventDefault();
    box.focus();
  }
  function address(show) {
    const input = $('[data-part=browse] input');
    $('[data-part=browse] .ex-path').hidden = show;
    input.hidden =
      $('[data-part=browse] button.thin').hidden =
      $('[data-part=browse] [data-f=cancelAddress]').hidden =
        !show;
    input.value = cwd;
    if (show) {
      input.focus({ preventScroll: true });
      input.select();
    } else {
      $('[data-part=browse] [data-f=address]').focus({ preventScroll: true });
    }
  }
  async function copyPath() {
    const gen = version;
    try {
      await navigator.clipboard.writeText(cwd);
    } catch {
      if (gen === version) {
        address(true);
        toast('Path selected. Press Ctrl+C or ⌘C to copy.');
      }
      return;
    }
    if (gen === version) toast('Folder path copied.');
  }
  let folderPage = 0, queuePage = 0, transferPage = 0;
  function pageButtons(action, page, total) {
    const first = page * pageLength, last = Math.min(first + pageLength, total);
    const control = (n, name, symbol) => icon(action, symbol, name, `data-page="${n}" ${n < 0 || n * pageLength >= total ? 'disabled' : ''}`);
    return `<span class="ex-paging">${control(page - 1, 'Previous page', 'ChevronLeft')}<span>${first + 1}–${last} of ${total}</span>${control(page + 1, 'Next page', 'ChevronRight')}</span>`;
  }
  const clampPage = (page, total) => Math.max(0, Math.min(page, Math.ceil(total / pageLength) - 1));
  function refreshSelection() {
    if (!$('[data-part=entries]')) return;
    const all = $('[data-part=exAll]');
    all.checked = !!selectable.length && selectable.length === view.selected.size;
    all.indeterminate = !all.checked && !!view.selected.size;
    all.disabled = !selectable.length;
    for (const input of root.querySelectorAll('[data-pick]')) {
      input.checked = view.selected.has(+input.dataset.pick);
      input.closest('.filerow').classList.toggle('picked', input.checked);
    }
    $('[data-part=exSelection]').dataset.count = view.selected.size;
    const trash = $('.ex-actions [data-f=trash]');
    if (trash) {
      const issue = !view.selected.size
        ? 'Select files or folders to delete'
        : [...view.selected].some((k) => !canDelete(listing[k]))
          ? 'Choose files or folders on a writable connection'
          : '';
      trash.disabled = !!issue || !!sending;
      trash.title = issue || 'Delete selected items (Delete)';
    }
    if (!sending) {
      $('[data-part=exSelection]').innerHTML = explorer.selection(view, listing);
      const paste = $('.ex-clipboard [data-f=paste]');
      if (paste) paste.disabled = readOnly() || windowsRoot();
    }
  }
  function displayList(q, page = 0) {
    view.query = q;
    const rows = view.rows(listing);
    // Select all matching rows across pages, never filtered-out entries.
    // Recursive folder jobs independently fetch the complete listing.
    selectable = [];
    if (!windowsRoot()) {
      for (const { f, k } of rows) if (f.type === 'file' || f.type === 'dir') selectable.push(k);
    }
    const hiddenCount = view.showHidden ? 0 : listing.reduce((n, f) => n + Number(f.name.startsWith('.')), 0);
    const toggle = $('[data-f=toggleHidden]');
    if (toggle) {
      const label = view.showHidden ? 'Hide dotfiles' : 'Show hidden' + (hiddenCount ? ' (' + hiddenCount + ')' : '');
      toggle.innerHTML = i(view.showHidden ? 'Eye' : 'EyeOff', 16) + label;
      toggle.setAttribute('aria-label', label);
      toggle.title = label + '. Folder actions include hidden files and folders.';
    }
    $('.filelist').classList.toggle('ex-tiles', tiles);
    for (const mode of ['listview', 'gridview'])
      root
        .querySelector('[data-f="' + mode + '"]')
        .setAttribute('aria-pressed', String((mode === 'gridview') === tiles));
    $('[data-part=exHeader]').innerHTML = explorer.heading(view, rows);
    folderPage = clampPage(page, rows.length);
    const start = folderPage * pageLength;
    const grid = $('[data-part=entries]');
    grid.innerHTML = explorer.items(view, rows.slice(start, start + pageLength), cwd, tiles, hiddenCount);
    $('.ex-main').scrollTop = 0;
    $('[data-part=exCount]').innerHTML = rows.length > pageLength
      ? pageButtons('folderPage', folderPage, rows.length)
      : rows.length + (rows.length === 1 ? ' item' : ' items');
    refreshSelection();
  }
  function selection() {
    const files = [...view.selected].map((k) => listing[k]);
    if (!files.length) throw Error('Select a file or folder.');
    checkEntryCount(files.length);
    return files;
  }
  const folderNotice = items => !view.showHidden && items.some(f => f.type === 'dir' || f.tree)
    ? ' Folder actions include hidden files and folders.' : '';

  const sameEntry = (a, b) => !!a && !!b &&
    a.type === b.type && a.size === b.size && a.mtime === b.mtime;
  function replaceEntries(entries) {
    const selected = new Map([...view.selected].map(k => [listing[k].name, listing[k]]));
    listing = entries;
    view.selected = new Set(listing.flatMap((entry, index) =>
      sameEntry(selected.get(entry.name), entry) ? [index] : []));
  }
  function redrawEntries(entries) {
    const scroll = $('.ex-main').scrollTop;
    replaceEntries(entries);
    displayList(view.query, folderPage);
    $('.ex-main').scrollTop = scroll;
  }
  // Share only the paths the server acknowledged, with idle views of this filesystem.
  // Updating local rows avoids racing a second guest-agent request and keeps
  // focus, drafts and unrelated selections in the other panes intact.
  const fileScope = () => JSON.stringify([helpers.user?.(), current.node, current.type, current.vmid, backend, connectedAs]);
  function receiveDeletion(scope, gone) {
    if (!current || !cwd || lock || doc || sending || reopen || dragging || !$('.filelist') ||
        fileScope() !== scope) return;
    view.removed(gone);
    if (gone.has(cwd)) {
      $('[data-part=fileError]').textContent = 'This folder was deleted in another pane. Open its parent to continue.';
      redrawEntries([]);
    } else if (listing.some(item => gone.has(join(cwd, item.name)))) {
      redrawEntries(listing.filter(item => !gone.has(join(cwd, item.name))));
    } else refreshSelection();
    $('.ex-places').innerHTML = explorer.places(cwd, view);
  }

  async function deleteFiles(files) {
    if (!$('[data-part=entries]') || !files.length || !files.every(canDelete))
      throw Error('Select files or folders on a writable connection.');
    const gen = version, folder = cwd, account = helpers.user?.(), machine = current;
    const page = folderPage, query = view.query, scrollTop = $('.ex-main').scrollTop;
    const job = (sending = { stopped: false });
    const bar = $('[data-part=exSelection]');
    bar.innerHTML = '<strong role="status"></strong>' + button('stop', 'Cancel', 'thin');
    const progress = msg => { bar.querySelector('strong').textContent = msg; };
    const check = () => {
      if (job.stopped) throw Error('Stopped.');
      if (gen !== version || machine !== current || cwd !== folder || account !== helpers.user?.() ||
          readOnly() || pendingAccess || !canDelete(files[0]))
        throw Error('File access changed. Reopen this folder.');
    };
    const scan = () => filePlan(folder, files, {
      check, progress, deleting: true, list: async path => {
        try {
          return await remote('list', { path, forDelete: true });
        } catch (error) {
          if (reopen) throw error;
          throw Error('Cannot review ' + path + '. ' + error.message);
        }
      },
    });
    const removed = [];
    let attempted = false, issue = '', plan;
    try {
      // Read before asking for approval, even for a single file. This safe
      // operation can reopen an idle host channel. A delete is never replayed.
      progress('Checking the selection…');
      const fresh = await remote('list', { path: folder });
      check();
      if (fresh.cwd !== folder || !Array.isArray(fresh.entries))
        throw Error('The folder changed. Reopen it before deleting.');
      const currentItems = new Map(fresh.entries.map(item => [item.name, item]));
      const changed = files.find(item => !sameEntry(item, currentItems.get(item.name)));
      if (changed || currentItems.size !== fresh.entries.length) {
        redrawEntries(fresh.entries);
        throw Error((changed ? join(folder, changed.name) : folder) +
          ' changed since the last listing. Review the refreshed folder and select again.');
      }
      plan = await scan();
      const folders = files.some(f => f.type === 'dir');
      const label = countItems(plan);
      const warning = folders && ssh()
        ? ' SFTP cannot identify mount points. Check that these folders contain no mounted storage.' : '';
      if (!(await ask('Permanently delete ' + label + ' from ' + connectionLabel() +
          '? This cannot be undone.' + folderNotice(files) + warning, {
        danger: true, title: 'Delete ' + label + '?', confirmLabel: 'Delete permanently', form: reviewPaths(plan),
      }))) return;
      check();
      if (folders && !samePlan(plan, await scan()))
        throw Error('Folder contents changed. Refresh and review the selection again.');
      check();
      bar.querySelector('button').textContent = 'Stop after item';
      // Reverse the reviewed order so we always remove children
      // before the parent. The server only accepts an empty folder at rmdir.
      const order = folders ? plan.slice().reverse() : plan;
      for (const { path, item, directory } of order) {
        if (job.stopped) break;
        check();
        progress('Deleting ' + (removed.length + 1) + ' of ' + plan.length + ' · ' + path);
        attempted = true;
        try {
          const details = directory ? { kind: 'dir' } : { expected: { size: item.size, mtime: item.mtime } };
          const result = await remote('delete', { path, confirm: true, ...details });
          if (gen !== version) return;
          if (result?.ok !== true) throw Error('The machine did not confirm deletion.');
          removed.push(path);
        } catch (error) {
          throw Error('Could not confirm deletion of ' + path + '. ' + error.message);
        }
      }
    } catch (error) {
      if (!attempted && job.stopped) return;
      issue = error.message;
    } finally {
      if (gen === version) {
        sending = null;
        refreshSelection();
      }
    }
    if (gen !== version) return;
    if (!attempted) {
      if (reopen) return;
      throw Error(issue);
    }
    const gone = new Set(removed);
    // A dropped response may still mean success. Never retry a delete.
    try {
      await list(folder);
      if (gen !== version) return;
      const remaining = listing.filter(item => gone.has(join(folder, item.name)));
      if (remaining.length) {
        for (const item of remaining) gone.delete(join(folder, item.name));
        issue += ' ' + join(folder, remaining[0].name) +
          ' is still present or was recreated. Check the refreshed folder before trying again.';
      }
    } catch (error) {
      if (gen !== version) return;
      listing = listing.filter(f => !gone.has(join(folder, f.name)));
      view.selected.clear();
      issue += ' Refresh failed. ' + error.message;
    }
    if (gen !== version) return;
    if (gone.size) {
      view.removed(gone);
      refreshSelection();
      $('.ex-places').innerHTML = explorer.places(cwd, view);
      for (const notify of clipboard.deletions) notify(fileScope(), gone);
    }
    if (cwd === folder && $('[data-part=entries]') && issue) {
      $('[data-part=fileQuery]').value = query;
      displayList(query, page);
      $('.ex-main').scrollTop = scrollTop;
    }
    const summary = 'Deleted ' + gone.size + ' of ' + plan.length + ' items.';
    if (issue) throw Error(summary + ' ' + issue.trim());
    toast(removed.length === plan.length ? 'Deleted ' + countItems(plan) + '.' : 'Stopped. ' + summary);
  }
  function onArchive(event) {
    const row = event.target.closest('.filerow');
    const item = listing?.[row?.dataset.key];
    if (!item || !row || !root.contains(row) || !['compress', 'extract'].includes(event.detail)) return;
    run(() => processArchive([item], event.detail === 'extract'));
  }

  async function processArchive(items, extract, downloadZip = false) {
    if (!browsing() || !$('.filelist') || windowsRoot()) throw Error('Open a folder on a machine or drive first.');
    if (extract && readOnly()) throw Error(readReason());
    const gen = version, folder = cwd, machine = current, account = helpers.user?.();
    const source = items.length === 1 ? items[0].name : items.length + ' selected items';
    const prompt = archiveOptions(items, extract, listing, readOnly());
    const hint = extract ? 'Files will be extracted to a new folder. Existing items are kept.'
      : readOnly() ? readReason() + ' Choose a format to download a copy.'
      : 'Folders include their contents. The originals will stay here.';
    const limits = [
      maxEntries < Number.MAX_SAFE_INTEGER && formatLimit(maxEntries),
      maxUnpacked < Number.MAX_SAFE_INTEGER && formatLimit(maxUnpacked, 'bytes') + ' unpacked',
    ].filter(Boolean);
    const summary = (limits.length ? ' Up to ' + limits.join(' and ') + '.' : '') +
      (maxDepth < Number.MAX_SAFE_INTEGER ? ' Paths can be up to ' + formatLimit(maxDepth, 'levels') + ' deep.' : '') +
      (maxFile() >= maxUnpacked ? '' : !largeFiles() ? ' This connection supports ' + sizeLabel() + ' per file.'
        : readOnly() ? '' : ' Files saved here can be up to ' + sizeLabel() + ' each.');
    if (!downloadZip && !(await ask(`${source} · ${connectionLabel()}\n\n${folder}\n\n${hint}${folderNotice(items)}${summary}`,
      { form: prompt.form, title: extract ? 'Extract archive' : 'Compress files', confirmLabel: extract ? 'Extract' : 'Compress' }))) return;
    const options = downloadZip ? { download: true, format: 'zip', name: 'Atlas-' + current.vmid + '-files' } : prompt.values();
    const job = { stopped: false, controller: new AbortController() };
    function check() {
      if (job.stopped) throw Error('Cancelled.');
      if (version !== gen || account !== helpers.user?.() || machine !== current || folder !== cwd || pendingAccess)
        throw Error('Connection or permissions changed. Reopen the folder.');
      if (!options.download && readOnly()) throw Error(readReason());
    }
    check();
    sending = job;
    const bar = $('[data-part=exSelection]');
    bar.innerHTML = '<strong role="status"></strong>' + button('stop', 'Cancel', 'thin');
    const progress = text => { bar.querySelector('strong').textContent = text; };
    let changed = false;
    const full = name => {
      const path = join(folder, name);
      if (backend === 'vm' ? path.length > (/^\/[A-Za-z]:\//.test(path) ? 248 : 1024)
        : new TextEncoder().encode(path).length > 4096)
        throw Error('A destination path is too long. Choose a shorter folder name.');
      return path;
    };
    try {
      await archiveJob(items, options, {
        listing, check, progress, limit: maxFile(), validate: full, download,
        async list(name) {
          const path = full(name);
          const result = await remote('list', { path });
          if (result.incomplete) throw Error('A folder contains unsupported names. No archive was created.');
          if (result.cwd !== path) throw Error('A folder moved or redirects elsewhere. Refresh before compressing.');
          return result.entries;
        },
        async read(name, size) {
          const path = full(name);
          // SFTP limits writes, not source containers. Archive readers enforce
          // the browser limits and validate extracted files before any mkdir.
          if (!largeFiles() && size > maxFile()) throw Error('This connection can read files up to ' + sizeLabel() + '.');
          if (largeFiles() && size > 8 * MiB) {
            const { token } = await remote('download', { path });
            check();
            return readArchiveStream(token, size, check, job.controller.signal, received =>
              progress(`Reading ${name} · ${bytes(received)} of ${bytes(size)}`));
          }
          return new Blob([decode((await remote('read', { path })).data)]);
        },
        async mkdir(name) {
          check();
          changed = true;
          await remote('mkdir', { path: full(name) });
        },
        writeBatch: largeFiles() ? async (folder, batch) => {
          const files = [];
          for (const {name, blob} of batch) {
            check();
            files.push({name, data: encode(new Uint8Array(await blob.arrayBuffer()))});
          }
          check();
          changed = true;
          const result = await remote('create-files', { path: full(folder), files });
          if (result?.created !== files.length) throw Error('Check the extracted files before retrying.');
        } : undefined,
        async write(name, blob) {
          check();
          const path = full(name);
          changed = true;
          if (largeFiles() && blob.size > MiB) {
            if (!await uploadLarge(path, blob, job, sent => {
              check();
              progress(`Saving ${name} · ${bytes(sent)} of ${bytes(blob.size)}`);
            })) throw Error('Upload cancelled.');
          } else {
            const data = encode(new Uint8Array(await blob.arrayBuffer()));
            check();
            await remote('write', { path, data, revision: null });
          }
        },
      });
      if (version === gen) toast(options.download ? 'Archive download started.' :
        extract ? 'Extracted to ' + options.name + '.' : 'Created ' + options.name + '.' + options.format);
    } finally {
      if (version === gen) {
        sending = null;
        refreshSelection();
        if (changed && !pendingAccess) await list(folder).catch(() => toast('Refresh this folder to see changes.'));
      }
    }
  }

  async function takeSelection() {
    const files = selection(),
      gen = version;
    if (files.length > 1 || files[0].type === 'dir') return processArchive(files, false, true);
    const [file] = files;
    if (file.type === 'file' && needsStream(file)) return streamDownload(join(cwd, file.name));
    if (file.type !== 'file') throw Error('Choose a regular file.');
    // SFTP downloads do not use the upload cap, including small files
    // served directly. Other readers have their own hard limits.
    if (!Number.isSafeInteger(file.size) || file.size < 0 || (!largeFiles() && file.size > maxFile()))
      throw Error('Choose a file with a known size within the connection limit.');
    const job = (sending = { stopped: false });
    try {
      $('[data-part=exSelection]').innerHTML =
        '<strong role="status">Reading file…</strong>' + button('stop', 'Cancel', 'thin');
      const info = await remote('read', { path: join(cwd, file.name) });
      if (gen === version && !job.stopped) download(file.name, decode(info.data));
    } finally {
      if (gen === version) {
        sending = null;
        refreshSelection();
      }
    }
  }
  // Same-machine cut/copy continues to use remote paths. Before leaving a
  // source we read one file at a time. Nothing in the transfer is persisted.
  const connectionLabel = () => guestName() + (connectedAs ? ' (' + connectedAs + ')' : '');
  function transferChanged() {
    if (!root) return;
    if (clipboard.data && view.basket) {
      view.basket = null;
      refreshSelection();
    }
    if (!lock) showTransfer();
  }
  function publishTransfer(data) {
    clipboard.data = data;
    for (const listener of clipboard.listeners) listener();
  }
  function clearTransfer() {
    if (clipboard.job) {
      clipboard.job.stopped = true;
      clipboard.job.controller?.abort();
    }
    view.basket = null;
    publishTransfer(null);
    if (!sending && queue.some((f) => discCopies.has(f))) {
      queue = queue.filter((f) => !discCopies.has(f));
      pendingISO = null;
      if ($('[data-part=fileQueue]')) showQueue();
    }
    if (!sending) refreshSelection();
  }
  async function prepareSwitch() {
    const basket = view.basket;
    if (basket?.mode === 'copy') return copyAcross(basket.items, basket.folder);
    if (basket) toast('Cut works on one machine. Use Copy across machines to transfer files.');
    return true;
  }
  function transferProgress(job, message) {
    if (!job.status) {
      $('[data-part=fileTransfer]').innerHTML = `<div class="ex-transfer"><strong role="status"></strong>
        ${button('stop', job.writing ? 'Stop after file' : 'Cancel', 'thin')}</div>`;
      job.status = $('[data-part=fileTransfer] strong');
      job.status.scrollIntoView?.({ block: 'nearest' });
    }
    job.status.textContent = message;
  }
  async function copyAcross(items, folder) {
    const gen = version,
      user = helpers.user?.(),
      source = connectionLabel();
    if (clipboard.job) throw Error('Finish the copy in the other file pane first.');
    publishTransfer(null);
    $('.ex-transfer')?.remove();
    const job = (sending = clipboard.job = { controller: new AbortController() });
    const check = () => {
      if (gen !== version || job.stopped || helpers.user?.() !== user || pendingAccess)
        throw Error('Copy stopped. Check your source connection.');
    };
    try {
      const plan = await filePlan(folder, items, {
        list: path => remote('list', { path }), check,
        progress: text => transferProgress(job, text),
      });
      // The clipboard buffers reads locally. The destination applies its
      // own per-file write limit before paste, including after a policy change.
      const files = groupPlan(plan, largeFiles() ? Number.MAX_SAFE_INTEGER : maxFile(), clipboardLimit());
      let done = 0;
      for (const item of files) for (const row of item.tree || [item]) {
        if (row.directory) continue;
        check();
        const { path, size } = row;
        const label = 'Reading ' + (++done) + ' · ' + path;
        transferProgress(job, label);
        if (needsStream(row)) {
          const { token } = await remote('download', { path });
          check();
          row.contents = await readArchiveStream(token, size, check, job.controller.signal, received =>
            transferProgress(job, label + ' · ' + bytes(received) + ' of ' + bytes(size)));
        } else {
          const { data } = await remote('read', { path });
          row.contents = new Blob([decode(data)]);
        }
        if (gen !== version || job.stopped || helpers.user?.() !== user) return false;
        check();
        if (row.contents.size !== size)
          throw Error('File size changed. Refresh the folder before copying again.');
      }
      check();
      publishTransfer({ user, source, folder, files, machine: machineKey(current) });
      view.basket = null;
      view.selected.clear();
      focusFiles();
      return true;
    } finally {
      if (clipboard.job === job) clipboard.job = null;
      if (gen === version) {
        sending = null;
        refreshSelection();
      }
    }
  }
  // A drag contains no file data or credentials. Only the pane that started
  // it can read the captured entries, while that exact listing is still open.
  function dragSource(key) {
    if (lock || !$('.filelist') || !listing?.[key] || reopen || windowsRoot()) return;
    const entries = listing;
    const items = view.selected.has(+key) ? selection() : [entries[key]];
    const folder = cwd;
    const account = helpers.user?.();
    return {
      async copy() {
        if (entries !== listing || folder !== cwd || account !== helpers.user?.() || !$('.filelist'))
          throw Error('The source changed. Select the files again.');
        let copied;
        await run(async () => {
          if (await copyAcross(items, folder)) copied = clipboard.data;
        });
        return copied;
      },
    };
  }
  function acceptsDrop(folder) {
    return !!(!lock && !readOnly() && !doc && $('.filelist') && (!windowsRoot() || folder));
  }
  function dropFiles(source, folder) {
    if (!acceptsDrop(folder)) return;
    const gen = version;
    return run(async () => {
      if (folder && folder !== cwd) await list(folder);
      if (!root || gen !== version || readOnly() || !$('.filelist')) return;
      const basket = await source.copy();
      if (gen !== version || !basket || basket !== clipboard.data) return;
      await pasteAcross();
    });
  }
  const machineKey = g => JSON.stringify([g.node, g.type, String(g.vmid)]);
  const fileKey = name => backend === 'vm' && /^\/[A-Za-z]:/.test(cwd) ? name.toLowerCase() : name;
  function transferIssue(files) {
    if (reopen) return 'Reconnect, check this folder, then choose Paste here.';
    if (readOnly()) return 'This destination is read only.';
    if (agent()) return 'By path only replaces existing files. Choose a writable folder to add copies.';
    if (disc() && files.some(f => f.tree)) return 'Use a writable folder or compress folders first for a data disc.';
    if (entryCount(files) > maxEntries) return 'Choose up to ' + formatLimit(maxEntries) + ' including folder contents.';
    if (files.reduce((n, f) => n + f.size, 0) > clipboardLimit())
      return 'These items exceed the clipboard limit of ' + formatLimit(clipboardLimit(), 'bytes') + '.';
    if (disc())
      return discIssue([...queue, ...files]) || (canMount()
        ? 'Queue these files for a data disc, then choose Upload & mount.'
        : 'Data disc needs an empty optical drive and writable ISO storage.');
    if (!current) return 'Choose a destination machine.';
    if (!$('.filelist')) return 'Open a writable folder to paste.';
    if (windowsRoot()) return 'Open a drive to choose a destination folder.';
    if (clipboard.data?.machine === machineKey(current) &&
        files.some(f => f.tree && under(cwd, join(clipboard.data.folder, f.name), backend === 'vm' && /^\/[a-z]:/i.test(cwd))))
      return 'Choose a destination outside the selected folder.';
    if (files.some(f => tooLarge(f, maxFile())))
      return (
        'This connection accepts ' +
        sizeLabel() +
        ' per file.' +
        (filesForDisc() ? ' Choose Data disc for larger files.' : ' Choose another connection.')
      );
    try { checkDestination(cwd, files, backend === 'vm'); } catch (error) { return error.message; }
    const names = new Set(listing.map(f => fileKey(f.name)));
    for (const f of files) {
      const name = fileKey(f.name);
      if (names.has(name))
        return f.name + ' already exists. Choose another folder or remove the duplicate from this copy.';
      names.add(name);
    }
    return '';
  }
  function showTransfer() {
    const reviewing = $('.ex-transfer details')?.open;
    $('.ex-transfer')?.remove();
    if (!clipboard.data || clipboard.data.user !== helpers.user?.()) return;
    const { files, source, folder } = clipboard.data;
    transferPage = clampPage(transferPage, files.length);
    const sourceFolder = current && $('.filelist') && source === connectionLabel() && cwd === folder;
    const issue = sourceFolder
      ? 'Choose another machine or folder, then paste. Copies stay in this tab until cleared.'
      : transferIssue(files);
    const count = files.length === 1 ? files[0].name : files.some(f => f.tree) ? entryCount(files) + ' items' : files.length + ' files';
    const destination = !issue ? connectionLabel() + ' → ' + cwd : issue;
    const html = `<section class="ex-transfer" aria-label="Copy across machines">
      ${i('FolderInput', 18)}
      <div><strong>${esc(count)} · ${bytes(files.reduce((sum, f) => sum + f.size, 0))} from ${esc(source)}</strong>
      <small role="status">${esc(destination)}</small>
      ${files.length > 1 ? `<details${reviewing ? ' open' : ''}><summary>Review files</summary>${files.length > pageLength ? pageButtons('transferPage', transferPage, files.length) : ''}<div class="fileitems">${files.slice(transferPage * pageLength, (transferPage + 1) * pageLength).map((f, k) => `<div><span>${esc(f.name)}</span><small>${bytes(f.size)}</small>${icon('omit', 'X', 'Remove ' + f.name, 'data-key="' + (transferPage * pageLength + k) + '"')}</div>`).join('')}</div></details>` : ''}
      </div>
      ${button('chooseTarget', 'Choose machine', 'thin')}
      ${issue ? '' : button('paste', i('ClipboardPaste', 15) + 'Paste here', 'primary')}
      ${disc() && canMount() && !pendingISO && !files.some(f => f.tree) && !discIssue([...queue, ...files]) ? button('queueDisc', 'Queue for data disc', 'primary') : ''}
      ${icon('release', 'X', 'Clear copied files')}
    </section>`;
    const bar = $('.ex-actions');
    if (bar) bar.insertAdjacentHTML('afterend', html);
    else $('[data-part=fileTransfer]').innerHTML = html;
  }
  async function pasteAcross() {
    if (clipboard.job) throw Error('Finish the copy in the other file pane first.');
    const basket = clipboard.data;
    const { files, user, source, folder } = basket;
    const issue = transferIssue(files);
    if (issue) throw Error(issue);
    const gen = version,
      destination = current,
      method = backend,
      path = cwd;
    const unchanged = () => {
      if (gen !== version || clipboard.data !== basket || user !== helpers.user?.()) return false;
      if (
        pendingAccess || current !== destination ||
        method !== backend ||
        cwd !== path ||
        readOnly() ||
        $('[data-part=fileGuest]').value !== String(destination.vmid) ||
        !running().some(
          (g) => g.vmid === destination.vmid && g.node === destination.node && g.type === destination.type,
        )
      )
        throw Error('The destination changed. Open a writable folder and try again.');
      return true;
    };
    if (!unchanged()) return;
    const total = files.length;
    if (
      !(await approved(
        `Copy ${entryCount(files)} ${files.some(f => f.tree) ? 'items including folders' : total === 1 ? 'file' : 'files'}?${folderNotice(files)}\n\nFrom ${source} · ${folder}\nTo ${connectionLabel()} · ${path}\n\n${files.slice(0, 100).map(f => f.name + (f.tree ? '/' : '')).join('\n')}${total > 100 ? '\n… and ' + (total - 100) + ' more' : ''}\n\nThe originals and any existing destination files will be kept.`,
      )) ||
      !unchanged()
    )
      return;
    $('.ex-transfer')?.remove();
    const job = (sending = clipboard.job = { writing: true });
    try {
      while (files.length && !job.stopped && unchanged()) {
        const f = files[0];
        transferProgress(job, `Copying ${total - files.length + 1} of ${total} · ${f.name}`);
        const targetPath = join(path, f.name);
        await copyItem(f, targetPath, job, () => {
          if (job.stopped || !unchanged()) throw Error('Copy stopped. Check the destination before retrying.');
        }, text => transferProgress(job, text));
        if (gen !== version || clipboard.data !== basket) return;
        files.shift();
      }
      if (!files.length) {
        publishTransfer(null);
        toast('Copy complete');
      }
    } finally {
      if (clipboard.job === job) {
        clipboard.job = null;
        if (clipboard.data === basket) publishTransfer(basket);
      }
      if (gen === version) {
        sending = null;
        if (
          !reopen && (files.length < total || files[0]?.tree) &&
          current === destination &&
          path === cwd &&
          method === backend &&
          user === helpers.user?.()
        )
          await list(path).catch(() => toast('Refresh this folder to check the copied items.'));
      }
    }
  }
  function collect(mode) {
    const items = selection();
    if (readOnly()) throw Error('This container is read only.');
    if (windowsRoot()) throw Error('Open a drive first.');
    if (clipboard.job) throw Error('Finish the copy in the other file pane first.');
    publishTransfer(null);
    view.basket = { items, mode, folder: cwd };
    view.selected.clear();
    refreshSelection();
    focusFiles();
    toast(
      mode === 'copy'
        ? 'Open another folder or switch machines, then choose Paste.'
        : 'Open a destination folder and choose Paste.',
    );
  }
  // All folder creation is exclusive. Stop on any failure, even a lost
  // response. Never roll back by deleting an uncertain destination.
  async function copyItem(item, path, job, check, progress) {
    const create = async (entry, dest) => {
      check();
      if (entry.directory) {
        const result = await remote('mkdir', { path: dest });
        if (result?.ok !== true) throw Error('Could not confirm folder creation.');
      } else if (entry.contents) {
        if (largeFiles() && entry.size > MiB) {
          const complete = await uploadLarge(dest, entry.contents, job, sent => {
            check();
            progress(dest + ' · ' + bytes(sent) + ' of ' + bytes(entry.size));
          });
          if (!complete) throw Error('Transfer stopped.');
        } else {
          const data = encode(new Uint8Array(await entry.contents.arrayBuffer()));
          check();
          await remote('write', { path: dest, data, revision: null });
        }
      } else {
        const result = await remote('copy', { path: entry.path, destination: dest });
        if (result?.ok !== true) throw Error('Could not confirm the copy.');
      }
    };
    if (!item.tree) return create(item, path);
    let done = 0;
    try {
      await create({ directory: true }, path);
      for (const child of item.tree) {
        progress((done + 1) + ' of ' + item.tree.length + ' · ' + child.relative, done + 1);
        await create(child, join(path, child.relative));
        done++;
      }
    } catch (error) {
      throw Error('Folder transfer stopped. Check ' + path + ' for partial results. ' + error.message);
    }
  }

  async function localTransfer(items, mode, folder, destination, renamed, basket) {
    const gen = version, account = helpers.user?.(), machine = current, start = cwd;
    checkEntryCount(items.length);
    if (windowsRoot() || !browsing() || readOnly()) throw Error('Open a writable destination folder first.');
    const windows = backend === 'vm' && /^\/[a-z]:/i.test(start);
    if (windows && (destination[1]?.toLowerCase() !== folder[1]?.toLowerCase() || !/^\/[a-z]:(?:\/|$)/i.test(destination)))
      throw Error('Choose a folder on the same drive.');
    const key = name => windows ? name.toLowerCase() : name;
    const existing = new Set(destination === cwd ? listing.map(f => key(f.name)) : []);
    for (const f of items) {
      const name = renamed || f.name;
      if (!safeComponent(name) || !safeComponent(f.name)) throw Error('Choose files or folders with plain names.');
      if (existing.has(key(name))) throw Error('A name already exists in this folder. Choose another destination.');
      existing.add(key(name));
      if (under(join(destination, name), join(folder, f.name), windows))
        throw Error('Choose a destination outside the selected folder.');
    }
    const verb = mode === 'copy' ? 'Copy' : 'Move';
    const job = (sending = { stopped: false });
    const check = () => {
      if (job.stopped || gen !== version || account !== helpers.user?.() || machine !== current ||
          start !== cwd || readOnly() || pendingAccess || (basket && basket !== view.basket))
        throw Error('Transfer stopped. Check the source and destination before retrying.');
    };
    const bar = $('[data-part=exSelection]') || $('[data-part=fileTransfer]');
    bar.innerHTML = '<strong role="status"></strong>' + button('stop', 'Cancel', 'thin');
    const progress = text => { bar.querySelector('strong').textContent = text; };
    let attempted = false, completed = 0;
    const totalRoots = items.length;
    try {
      if (destination !== cwd && (items.length > 1 || items.some(f => f.type === 'dir'))) {
        const info = await remote('list', { path: destination });
        check();
        if (info.cwd !== destination || info.incomplete)
          throw Error('Open the destination folder directly and check it before continuing.');
        if (info.entries.some(f => existing.has(key(f.name))))
          throw Error('A name already exists in this folder. Choose another destination.');
      }
      const groups = mode === 'copy'
        ? groupPlan(await filePlan(folder, items, {
          list: path => remote('list', { path }), check, progress,
        }), maxFile())
        : items.map(item => ({ name: item.name, path: join(folder, item.name) }));
      const targets = groups.map(item => ({ ...item, name: renamed || item.name }));
      checkDestination(destination, targets, backend === 'vm');
      const total = entryCount(targets);
      const description = total === 1 ? '1 item' : total + ' items';
      const message = verb + ' ' + description + ' on ' + connectionLabel() + '?' + folderNotice(items) + '\n\n' +
        (renamed ? groups[0].path + '\n→ ' + join(destination, renamed)
          : folder + ' → ' + destination + '\n\n' + groups.slice(0, 100).map(f => f.name).join('\n') +
            (groups.length > 100 ? '\n… and ' + (groups.length - 100) + ' more' : ''));
      if (!(await approved(message))) return;
      check();
      bar.querySelector('button').textContent = 'Stop after item';
      for (const [index, item] of targets.entries()) {
        if (job.stopped) break;
        check();
        const path = join(destination, item.name);
        progress(verb + ' ' + (index + 1) + ' of ' + targets.length + ' · ' + item.name);
        attempted = true;
        if (mode === 'copy') await copyItem(item, path, job, check, progress);
        else await remote('move', { path: item.path, destination: path });
        if (gen !== version) return;
        completed++;
        if (basket && basket === view.basket) basket.items.shift();
        if (mode === 'move') view.moved(item.path, path, !!basket);
      }
      if (basket && !basket.items.length) view.basket = null;
      toast(job.stopped ? 'Stopped after ' + completed + ' of ' + totalRoots + ' items.' :
        mode === 'move' ? 'Move complete' : 'Copy complete');
    } catch (error) {
      if (attempted && totalRoots > 1)
        throw Error(verb + ' stopped. Confirmed ' + completed + ' of ' + totalRoots + ' selected items. ' + error.message);
      throw error;
    } finally {
      if (gen === version) {
        sending = null;
        bar.replaceChildren();
        refreshSelection();
        if (attempted && !reopen) await list(start).catch(() => toast('Refresh to check the destination.'));
      }
    }
  }
  async function putSelection() {
    const basket = view.basket;
    if (!basket?.items.length) return;
    if (basket.folder === cwd) throw Error('Open another folder to paste here.');
    return localTransfer(basket.items, basket.mode, basket.folder, cwd, null, basket);
  }
  function createForm(mode) {
    const folder = mode === 'mkdir';
    $('[data-part=fileBody]').innerHTML =
      `<section class="card filelogin"><h2>New ${folder ? 'folder' : 'file'}</h2><p>${esc(cwd)}</p>
      <form ${part('create')} data-mode="${mode}"><input name="name" required placeholder="Name" aria-label="Name" autocomplete="off">${button('back', 'Cancel')}<button class="primary">${folder ? 'Create folder' : 'Open editor'}</button></form></section>`;
    $('[data-part=create] input').focus();
    showQueue();
  }
  async function createItem(mode, name) {
    if (!plainName(name)) throw Error('Enter a plain name.');
    if (listing.some((f) => fileKey(f.name) === fileKey(name))) throw Error('A file or folder already has that name.');
    if (mode === 'new') return editor(join(cwd, name), { data: '', revision: null });
    const gen = version;
    await remote('mkdir', { path: join(cwd, name) });
    if (gen === version) await list(cwd);
  }
  function relocateForm(mode, f) {
    const path = join(cwd, f.name),
      copy = mode === 'copy';
    $('[data-part=fileBody]').innerHTML =
      `<section class="card filelogin"><h2>${copy ? (f.type === 'dir' ? 'Copy folder' : 'Copy file') : 'Rename or move'}</h2>
    <p>${esc(path)} · ${esc(guestName())}</p>
    <form ${part('relocate')} data-mode="${mode}" data-path="${esc(path)}"><label>Full destination path, including the name
    <input name="destination" value="${esc(path)}" autocomplete="off" required></label>
    <small>Existing files and folders will be kept.${copy && maxFile() < Number.MAX_SAFE_INTEGER ? ' Up to ' + sizeLabel() + ' per file.' : ''}</small>
    <div>${button('back', 'Cancel')} <button class="primary">${copy ? 'Copy' : 'Move'}</button></div></form></section>`;
    const input = $('[data-part=relocate] input');
    input.focus();
    input.setSelectionRange(path.length - f.name.length, path.length);
    showQueue();
  }
  async function relocate(mode, path, destination) {
    destination = normalizePath(destination);
    if (
      !destination.startsWith('/') ||
      destination
        .split('/')
        .slice(1)
        .some((s) => !plainName(s)) ||
      path === destination ||
      destination.startsWith(path + '/')
    )
      throw Error('Choose a different absolute path in an existing folder.');
    const item = listing.find(f => join(cwd, f.name) === path);
    if (!item) throw Error('The source changed. Refresh and try again.');
    return localTransfer([item], mode, cwd, parent(destination), base(destination));
  }

  // Recheck existing queues when changing connections or limits. In particular,
  // an SFTP queue may have been assembled before selecting a data disc.
  function queueIssue(files) {
    if ((disc() || agent()) && files.some(f => f.tree))
      return 'Choose a writable folder or compress your folders into a file first.';
    if (disc()) return discIssue(files);
    if (entryCount(files) > maxEntries) return 'Queue up to ' + formatLimit(maxEntries) + ' including folder contents.';
    if (agent() && files.length > 1) return 'Choose one VM replacement at a time.';
    const over = files.find(file => tooLarge(file, maxFile()));
    return over ? over.name + ' exceeds the ' + sizeLabel() + ' per-file limit.' : '';
  }
  function stage(files) {
    if (!files.length) return;
    if (readOnly()) throw Error('This container is read only.');
    const issue = queueIssue([...queue, ...files]);
    if (issue) throw Error(issue);
    const names = new Set(queue.map(f => fileKey(f.name)));
    for (const file of files) {
      if (!plainName(file.name)) throw Error('Choose files with plain filenames.');
      if (names.has(fileKey(file.name))) throw Error(file.name + ' is already in the queue.');
      names.add(fileKey(file.name));
    }
    pendingISO = null;
    for (const file of files) queue.push(file);
    showQueue();
    $('[data-part=fileQueue]').scrollIntoView?.({ block: 'nearest' });
  }
  function showQueue() {
    queuePage = clampPage(queuePage, queue.length);
    const tray = $('[data-part=fileQueue]');
    const store = $('[data-part=discStore]');
    if (store) {
      store.disabled = !!pendingISO;
      if (pendingISO) store.value = pendingISO.split(':')[0];
      else if (!store.value) store.selectedIndex = 0;
    }
    if (!queue.length) {
      tray.replaceChildren();
      return;
    }
    const ready = disc()
      ? canMount()
      : agent()
        ? !!$('.fileagent')
        : !!$('.filelist') && !windowsRoot() && !readOnly();
    const existing = new Set(browsing() && ready ? listing.map(f => fileKey(f.name)) : []);
    const conflicts = f => existing.has(fileKey(f.name));
    const issue = disc() && pendingISO ? '' : queueIssue(queue);
    const canSend = ready && !issue && !queue.some(conflicts);
    const hint = reopen
      ? 'Reconnect to keep working with your queued files.'
      : readOnly()
        ? 'Your queue is paused until write access is restored.'
        : windowsRoot()
          ? 'Open a drive, then choose a destination folder.'
          : doc
            ? 'Return from the editor to send files.'
            : issue || (disc()
              ? pendingISO
                ? 'Already uploaded. Retry mounting without uploading again.'
                : 'Use an empty CD/DVD drive to access these files in the VM.'
              : agent()
                ? 'Replace one existing VM file up to 40 KiB.'
                : !cwd
                  ? 'Connect to choose a destination folder.'
                  : queue.some(conflicts)
                    ? 'Remove duplicate names or choose another folder.'
                    : 'Open the destination folder, then choose Upload here.');
    tray.innerHTML = `<section class="card filequeue" aria-label="Upload queue">
      <div class="filebar"><strong>${entryCount(queue)} queued · ${bytes(queue.reduce((sum, f) => sum + f.size, 0))}</strong>
      ${button('clear', 'Clear', 'textbtn')}${button('send', disc() ? (pendingISO ? 'Retry mount' : 'Upload & mount') : agent() ? 'Replace file' : 'Upload here', 'primary', canSend ? '' : 'disabled')}</div>
      ${queue.length > pageLength ? pageButtons('queuePage', queuePage, queue.length) : ''}
      <div class="fileitems">${queue.slice(queuePage * pageLength, (queuePage + 1) * pageLength).map((f, k) => `<div><span>${esc(f.name)}${f.tree ? '/ · ' + f.tree.length + ' inside' : ''}</span><small>${conflicts(f) ? 'Already exists' : bytes(f.size)}</small>${icon('remove', 'X', 'Remove ' + f.name, `data-key="${queuePage * pageLength + k}"`)}</div>`).join('')}</div>
      <div class="filequeuefoot"><small>${esc(hint)}</small>
      ${ready && agent() ? `<input ${part('vmDestination')} aria-label="Existing VM file to replace" placeholder="Full path to the existing VM file" autocomplete="off">` : ''}
      ${ready && browsing() ? `<strong>${esc(guestName())} → ${esc(cwd)}</strong>` : ''}</div></section>`;
  }
  async function send() {
    if (!queue.length || doc || readOnly()) return;
    const issue = disc() && pendingISO ? '' : queueIssue(queue);
    if (issue) throw Error(issue);
    if (disc()) return sendDisc();
    if (windowsRoot()) throw Error('Open a drive to choose a destination folder.');
    if (!agent() && (!browsing() || !$('.filelist'))) throw Error('Choose a writable folder first.');
    const gen = version;
    const dest = agent() ? $('[data-part=vmDestination]')?.value : cwd;
    if (!dest || (agent() && !/^(\/|[a-zA-Z]:[\\/])/.test(dest)))
      throw Error('Enter the absolute path of an existing VM file.');
    if (!agent()) checkDestination(dest, queue, backend === 'vm');
    let revision = null;
    if (agent()) {
      const previous = await remote('read', { path: dest });
      if (gen !== version) return;
      if (
        !(await approved(
          `Replace ${dest} on ${guestName()} with ${queue[0].name}?\n\nThe existing contents will be overwritten. Keep a backup first.`,
        ))
      )
        return;
      revision = previous.revision;
    } else if (
      !(await approved(
        `Upload ${entryCount(queue)} ${queue.some(f => f.tree) ? 'items including folders' : queue.length === 1 ? 'file' : 'files'} to ${guestName()}?${folderNotice(queue)}\n\n${dest}\n\nExisting files will be kept.`,
      ))
    )
      return;
    const total = queue.length, trees = queue.some(f => f.tree), count = entryCount(queue);
    let completed = 0;
    const job = (sending = { stopped: false });
    $('[data-part=fileQueue]').innerHTML =
      `<section class="card filequeue"><div class="filebar"><strong role="status"></strong>${largeFiles() ? button('stop', 'Cancel', 'thin') : total > 1 || trees ? button('stop', 'Stop after item', 'thin') : ''}</div>
      <progress aria-label="Items transferred" max="${count}" value="0"></progress></section>`;
    try {
      while (queue.length && !job.stopped) {
        const file = queue[0],
          path = agent() ? dest : join(dest, file.name);
        $('[data-part=fileQueue] strong').textContent = `${completed + 1} of ${count} · ${file.name}`;
        if (file.tree) {
          await copyItem(file, path, job, () => {
            if (gen !== version || job.stopped || readOnly() || pendingAccess || cwd !== dest)
              throw Error('Upload stopped. Check your destination.');
          }, (text, inside) => {
            if (gen !== version) return;
            $('[data-part=fileQueue] strong').textContent = text;
            if (inside) $('[data-part=fileQueue] progress').value = completed + inside;
          });
        } else if (largeFiles() && file.size > MiB) {
          const done = await uploadLarge(path, file, job, (sent) => {
            if (job.stopped) return;
            $('[data-part=fileQueue] strong').textContent =
              `${file.name} · ${bytes(sent)} of ${bytes(file.size)} · ${Math.floor((100 * sent) / file.size)}%`;
            $('[data-part=fileQueue] progress').value = completed + sent / file.size;
          });
          if (!done) break;
        } else {
          const data = encode(new Uint8Array(await file.arrayBuffer()));
          if (gen !== version || job.stopped) break;
          await remote('write', { path, data, revision });
        }
        if (gen !== version) return;
        pendingISO = null;
        queue.shift();
        completed += 1 + (file.tree?.length || 0);
        $('[data-part=fileQueue] progress').value = completed;
      }
      if (gen !== version) return;
      toast(
        queue.length
          ? `${completed} uploaded · ${entryCount(queue)} queued`
          : trees ? 'Upload complete' : total === 1
            ? 'File uploaded'
            : `${total} files uploaded`,
      );
    } finally {
      if (gen === version) {
        sending = null;
        showQueue();
        if (!reopen && !agent() && (trees || total > queue.length))
          await list(dest).catch(() => toast('Refresh this folder to check the uploaded items.'));
      }
    }
  }
  function download(path, data) {
    const el = document.createElement('a');
    el.href = URL.createObjectURL(
      data instanceof Blob ? data : new Blob([data], { type: 'application/octet-stream' }),
    );
    el.download = base(path);
    el.click();
    setTimeout(() => URL.revokeObjectURL(el.href), 10000);
  }
  async function streamDownload(path) {
    const gen = version;
    const { token } = await remote('download', { path });
    if (gen !== version) return;
    const el = document.createElement('a');
    el.href = '/api/file-download/' + token;
    el.download = base(path);
    el.click();
    toast('Track progress or cancel in your browser’s downloads. Keep this file connection open.');
  }
  async function uploadLarge(path, file, job, progress) {
    const gen = version;
    const { token, chunkSize } = await remote('begin', { path, size: file.size });
    let sent = 0,
      committed = false;
    try {
      while (sent < file.size) {
        if (gen !== version || job.stopped) return false;
        const part = file.slice(sent, sent + chunkSize, 'application/octet-stream');
        const { received } = await fileRequest('/api/file-chunk/' + token + '/' + sent, part);
        if (received !== sent + part.size) throw Error('Unexpected upload position. Please retry.');
        if (gen !== version) return false;
        sent = received;
        progress(sent);
      }
      if (job.stopped) return false;
      const result = await remote('finish', { path, token });
      if (!result.ok) throw Error('Check the destination before retrying.');
      committed = true;
      return true;
    } finally {
      if (!committed && gen === version) await remote('cancel', { path, token }).catch(() => {});
    }
  }
  async function openFile(path, offset) {
    const gen = version;
    const file = listing?.find((item) => item.name === base(path));
    let info;
    if (offset !== undefined || needsStream(file)) info = await remote('preview', { path, offset });
    else {
      try {
        info = await remote('read', { path });
      } catch (error) {
        // The size in a directory listing can become stale as a log grows.
        if (!largeFiles() || gen !== version || !error.message.includes('8 MiB')) throw error;
        info = await remote('preview', { path });
      }
    }
    if (gen === version) editor(path, info, offset === 'tail');
  }
  function pageControls({ offset, size, pageSize }) {
    const at = Math.floor(offset / pageSize) + 1;
    const total = Math.max(1, Math.ceil(size / pageSize));
    const end = Math.min(size, offset + pageSize);
    return `<div class="ed-pages">
      ${button('pageStart', 'Start', 'thin', offset ? '' : 'disabled')}
      ${icon('pagePrev', 'ArrowLeft', 'Previous section', offset ? '' : 'disabled')}
      <label>Page <input type="number" min="1" max="${total}" value="${end === size ? total : at}" aria-label="Go to page"> of ${total.toLocaleString()}</label>
      ${button('pageJump', 'Go', 'thin')}
      ${icon('pageNext', 'ArrowRight', 'Next section', end === size ? 'disabled' : '')}
      ${button('pageTail', 'Tail', 'thin', 'title="Read the latest bytes and scroll to the end"')}
      ${icon('pageRefresh', 'RefreshCw', 'Refresh this section')}
      <small>${size ? (offset + 1).toLocaleString() + '–' + end.toLocaleString() : 0} of ${size.toLocaleString()} bytes</small>
    </div>`;
  }
  function hexPreview(b, offset = 0) {
    const lines = [];
    for (let n = 0; n < Math.min(512, b.length); n += 16) {
      const bytes = Array.from(b.slice(n, n + 16));
      const hex = bytes.map((v) => v.toString(16).padStart(2, '0')).join(' ');
      const printable = bytes.map((v) => (v >= 32 && v <= 126 ? String.fromCharCode(v) : '.')).join('');
      lines.push((offset + n).toString(16).padStart(8, '0') + '  ' + hex.padEnd(47) + '  ' + printable);
    }
    return lines.join('\n');
  }
  // The textarea normalizes newlines. Keep the original byte conventions on
  // the document so a save and a download of the same draft are identical.
  function editorBytes(file, value) {
    const endings = file.mixed && file.mixed.matchAll(/\r\n?|\n/g);
    const body = endings
      ? value.replace(/\n/g, () => endings.next().value?.[0] ?? file.eol)
      : value.replaceAll('\n', file.eol);
    return new TextEncoder().encode(file.bom + body);
  }

  const saveButton = () => button('save', 'Save', 'primary', `${part('save')} title="Save (Ctrl+S or ⌘S)"`);
  function editor(path, { data, revision, offset, size, pageSize }, tail = false) {
    let b = decode(data);
    const page = pageSize ? { offset, size, pageSize, tail } : null;
    const original = b.subarray(0, pageSize);
    if (page) {
      let start = 0,
        end = Math.min(pageSize, b.length);
      if (offset) while (start < 3 && (b[start] & 192) === 128) start++;
      while (end < b.length && (b[end] & 192) === 128) end++;
      b = b.subarray(start, end);
    }
    let source = null;
    try {
      if (!b.includes(0) && b.length <= 1048576) source = decodeText(b);
    } catch {}
    const largeVM = backend === 'vm' && revision !== null && b.byteLength > 32768;
    const restricted = !!page || largeVM || source === null;
    const locked = !!readOnly() || restricted;
    const bom = source?.startsWith('\uFEFF') ? '\uFEFF' : '';
    const eol = source?.match(/\r\n?|\n/)?.[0] ?? '\n';
    const mixed = source?.includes('\r') && /[\r\n]/.test(source.replaceAll(eol, '')) ? source : '';
    const format = mixed ? 'Mixed' : eol === '\r\n' ? 'CRLF' : eol === '\r' ? 'CR' : 'LF';
    const file = (doc = {
      path,
      revision,
      data,
      size: size ?? b.length,
      eol,
      bom,
      mixed,
      dirty: false,
      locked,
      restricted,
      page,
    });
    const via = ssh() ? (viaHost() ? 'Via host' : 'SFTP') : 'QEMU agent';
    const ctrl = (code, symbol, label) =>
      `<button type="button" class="ib" data-ed="${code}" aria-label="${label}" title="${label}">${i(symbol, 16)}</button>`;
    $('[data-part=fileBody]').innerHTML = `<section class="card fileedit">
        <div class="filebar ed-top">${button('back', i('ArrowLeft', 15) + 'Back')}
          <strong title="${esc(path)}">${esc(path)}</strong>
          ${source === null ? '' : ctrl('find', 'Search', page ? 'Find in this section (Ctrl+F or ⌘F)' : 'Find in file (Ctrl+F or ⌘F)')}
          ${button('download', i('ArrowDownToLine', 16) + '<span>Download</span>', 'thin', 'aria-label="Download file" title="Download file"')}
          ${locked ? '' : saveButton()}
        </div>
        <div class="ed-info"><span role="status" class="ed-state">${source === null ? 'Read only · ' + (readOnly() ? readReason() : 'Binary or unsupported text encoding') : ''}</span>
          <span>${esc(guestName())} · ${via}</span>
          ${page ? '<span>Search covers this section only. Download saves the whole file.</span>' : ''}
          ${largeVM ? '<span>Existing VM files can be edited up to 32 KiB.</span>' : ''}
        </div>
        ${page ? pageControls(page) : ''}
        ${
          source === null
            ? `<div class="ed-binary"><span>Binary or non-UTF-8 · First ${Math.min(original.length, 512)} bytes of this section</span><pre>${esc(hexPreview(original, offset))}</pre></div>`
            : `
          ${codeControls(i)}
          <div class="ed-find" role="search" hidden>
            <input type="search" spellcheck="false" autocomplete="off" aria-label="Find in file" placeholder="Find in file">
            <span role="status"></span>
            ${ctrl('prev', 'ArrowUp', 'Previous match (Shift+Enter)')}
            ${ctrl('next', 'ArrowDown', 'Next match (Enter)')}
            ${ctrl('close', 'X', 'Close search (Esc)')}
          </div>
          <div class="ed-body">
            <div class="ed-lines" aria-hidden="true"><pre></pre></div>
            <div class="ed-code">
              <pre aria-hidden="true"></pre>
              <textarea wrap="off" spellcheck="false" autocapitalize="none" autocomplete="off" autocorrect="off" ${part('editor')} aria-label="File contents"></textarea>
            </div>
          </div>`
        }
        <div class="ed-foot"><span class="ed-cursor"></span>
          <span>${source === null ? '' : 'UTF-8' + (bom ? ' BOM' : '') + ' · ' + format}</span>
          <span class="ed-size">${bytes(size ?? b.length)}</span>
        </div></section>`;
    if (source !== null) {
      const area = $('[data-part=editor]');
      area.readOnly = locked;
      area.value = source.slice(bom.length);
      area.setSelectionRange(0, 0);
      file.original = area.value;
      setupEditor(file, area);
      if (page) {
        const query = $('.ed-find input');
        query.placeholder = 'Find in section';
        query.setAttribute('aria-label', 'Find in section');
        if (tail) area.scrollTop = area.scrollHeight;
      }
    }
    if (page)
      $('.ed-pages input').onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          run(() => action('pageJump'));
        }
      };
    showQueue();
  }

  function setupEditor(file, area) {
    const panel = area.closest('.fileedit');
    const find = panel.querySelector('.ed-find');
    const query = find.querySelector('input');
    const gutter = panel.querySelector('.ed-lines pre');
    const position = panel.querySelector('.ed-cursor');
    const status = panel.querySelector('.ed-state');
    const refreshCode = attachCodeEditor(panel, area, file, {
      indentStyle: helpers.preferences?.()?.indentStyle,
      toast,
      machine: guestName,
      canEditInShell: () => ssh() && ['node', 'lxc'].includes(current?.type),
      canOpen: () => !!helpers.openEditorConsole && !!helpers.canEditorConsole?.(current),
      terminal: () => helpers.openEditorConsole(current),
    });
    let save = panel.querySelector('[data-part=save]');
    const tool = (key) => panel.querySelector('[data-ed="' + key + '"]');
    const starts = [],
      matches = [];
    let match = -1;
    const leading = 24;
    panel.style.setProperty('--ed-leading', leading + 'px');
    // Only render the visible line numbers, even for a large log file.
    function numbers() {
      const first = Math.floor(area.scrollTop / leading);
      const end = Math.min(starts.length, first + Math.ceil(window.innerHeight / leading) + 2);
      let text = '';
      for (let n = first; n < end; n++) text += n + 1 + '\n';
      if (text !== gutter.textContent) gutter.textContent = text;
      gutter.style.transform = 'translateY(' + (first * leading - area.scrollTop) + 'px)';
    }
    function cursor() {
      const offset = area.selectionDirection === 'backward' ? area.selectionStart : area.selectionEnd;
      let line = 0,
        upper = starts.length;
      while (line + 1 < upper) {
        const mid = (line + upper) >> 1;
        if (starts[mid] <= offset) line = mid;
        else upper = mid;
      }
      position.textContent =
        (file.page ? 'Section line ' : 'Ln ') + (line + 1) + ', Col ' + (offset - starts[line] + 1);
      panel.style.setProperty('--ed-active', 12 + line * leading - area.scrollTop + 'px');
      return line;
    }
    function locate(step) {
      const n = matches.length;
      for (const button of [tool('prev'), tool('next')])
        setDisabled(button, !n && (query.value ? 'No matches in this text.' : 'Enter a search term.'));
      match = n ? (match + step + n) % n : -1;
      find.querySelector('span').textContent = !query.value ? '' : n ? match + 1 + ' of ' + n : 'No matches';
      if (!n) return;
      const at = matches[match];
      area.setSelectionRange(at, at + query.value.length);
      area.scrollTop = Math.max(0, cursor() * leading - area.clientHeight / 2);
      numbers();
    }
    function search() {
      matches.length = 0;
      match = -1;
      if (query.value) {
        const pattern = new RegExp(query.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        let hit;
        const value = area.value;
        while ((hit = pattern.exec(value))) matches.push(hit.index);
      }
      locate(1);
    }
    function open() {
      const selected = area.value.slice(area.selectionStart, area.selectionEnd);
      if (selected && selected.length <= 256 && !selected.includes('\n')) query.value = selected;
      find.hidden = false;
      query.focus();
      query.select();
      search();
    }
    function close() {
      find.hidden = true;
      area.focus();
    }
    tool('find').onclick = open;
    tool('close').onclick = close;
    tool('prev').onclick = () => locate(-1);
    tool('next').onclick = () => locate(1);
    query.oninput = search;
    panel.onkeydown = (e) => {
      if (e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') open();
      else if (e.key === 'Escape' && !find.hidden) close();
      else if (e.key === 'Enter' && e.target === query) locate(e.shiftKey ? -1 : 1);
      else if (e.key === 'F3') find.hidden ? open() : locate(e.shiftKey ? -1 : 1);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    area.onscroll = () => { numbers(); cursor(); };
    area.onselect = area.onkeyup = area.onclick = area.onselectionchange = cursor;
    file.updateAccess = () => {
      file.locked = file.restricted || readOnly();
      area.readOnly = file.locked || !!file.saving;
      if (file.locked) {
        save?.remove();
        save = null;
      } else if (!save) {
        panel.querySelector('.ed-top').insertAdjacentHTML('beforeend', saveButton());
        save = panel.querySelector('[data-part=save]');
      }
      file.refresh();
    };
    file.refresh = () => {
      const value = area.value;
      file.dirty = value !== file.original;
      refreshCode();
      if (save) setDisabled(save, file.saving ? 'Save in progress.' :
        !file.dirty && file.revision !== null && 'Make a change before saving.');
      status.textContent = file.locked
        ? 'Read only · ' + (file.dirty
            ? 'Download your draft or restore write access'
            : readOnly() ? readReason() : file.page ? 'Large file preview' : 'VM file exceeds 32 KiB')
        : file.saving
          ? 'Saving…'
          : file.dirty
            ? 'Unsaved changes'
            : file.revision === null
              ? 'New file'
              : 'Editing';
      status.classList.toggle('changed', file.dirty);
      if (!file.dirty) panel.querySelector('.ed-size').textContent = bytes(file.size);
      else panel.querySelector('.ed-size').textContent = '';
      starts.length = 0;
      starts.push(0);
      for (let n = value.indexOf('\n'); n !== -1; n = value.indexOf('\n', n + 1)) starts.push(n + 1);
      gutter.parentElement.style.width = String(starts.length).length + 3 + 'ch';
      numbers();
      cursor();
    };
    area.oninput = () => {
      if (!find.hidden) find.hidden = true;
      file.refresh();
    };
    file.refresh();
  }

  function fileNavAction(delta) {
    if (!root || root.hidden || (delta !== -1 && delta !== 1)) return;
    if ($('.fileedit, [data-part=create], [data-part=relocate]')) return delta === -1 ? 'back' : undefined;
    if ($('.filelist') && view.step(delta).path) return delta < 0 ? 'older' : 'newer';
  }
  function navFiles(delta) {
    const name = fileNavAction(delta);
    if (!name) return false;
    run(() => action(name, {}));
    return true;
  }
  async function action(a, d) {
    if (
      readOnly() &&
      ![
        'deselect',
        'clearFolders',
        'transfer',
        'release',
        'omit',
        'clear',
        'remove',
        'reopen',
        'take',
        'compress',
        'get',
        'download',
        'folderPage',
        'queuePage',
        'transferPage',
        'pageStart',
        'pagePrev',
        'pageNext',
        'pageRefresh',
        'pageTail',
        'pageJump',
        'older',
        'newer',
        'folder',
        'address',
        'cancelAddress',
        'copyPath',
        'gridview',
        'listview',
        'toggleHidden',
        'sort',
        'disconnect',
        'bridge',
        'up',
        'reload',
        'open',
        'back',
      ].includes(a)
    )
      throw Error('This container is read only.');
    switch (a) {
      case 'reopen':
        if (reopen && usingSession()) return reopenHost();
        return;
      case 'clearFolders':
        view.clearFolders();
        $('.ex-places').innerHTML = explorer.places(cwd, view);
        toast('Folder history cleared for this connection.');
        return;
      case 'refreshAccess':
        return home(false);
      case 'clipboard':
        return openClipboard();
      case 'closeClipboard':
        return closeClipboard();
      case 'older':
      case 'newer': {
        const step = view.step(a === 'older' ? -1 : 1);
        if (step.path) return list(step.path, step.index);
        return;
      }
      case 'folder':
        return list(d.folder);
      case 'address':
        return address(true);
      case 'cancelAddress':
        return address(false);
      case 'copyPath':
        return copyPath();
      case 'folderPage':
        return displayList(view.query, +d.page);
      case 'queuePage':
        queuePage = +d.page;
        return showQueue();
      case 'transferPage':
        transferPage = +d.page;
        return;
      case 'gridview':
      case 'listview':
        tiles = a === 'gridview';
        try {
          localStorage.setItem('atlas.fileView', tiles ? 'grid' : 'list');
        } catch {}
        return displayList(view.query, folderPage);
      case 'sort':
        view.sort(d.order);
        return displayList(view.query);
      case 'toggleHidden':
        view.showHidden = !view.showHidden;
        view.selected.clear();
        return displayList(view.query);
      case 'deselect':
        view.selected.clear();
        return refreshSelection();
      case 'delete':
        return deleteFiles([listing?.[d.key]]);
      case 'trash':
      case 'deleteSelected':
        return deleteFiles(selection());
      case 'compress':
      case 'extract':
        return processArchive(selection(), a === 'extract');
      case 'take':
        return takeSelection();
      case 'release':
        clearTransfer();
        return focusFiles();
      case 'omit':
        if (clipboard.job) throw Error('Finish the copy in the other file pane first.');
        clipboard.data?.files.splice(+d.key, 1);
        publishTransfer(clipboard.data?.files.length ? clipboard.data : null);
        return;
      case 'transfer':
        return copyAcross(d?.key == null ? selection() : [listing[d.key]], cwd);
      case 'duplicate':
      case 'cut':
        return collect(a === 'duplicate' ? 'copy' : 'move');
      case 'paste':
        return clipboard.data ? pasteAcross() : putSelection();
      case 'queueDisc': {
        if (clipboard.data?.files.some(f => f.tree)) throw Error('Compress folders before using a data disc.');
        if (!disc() || !canMount() || pendingISO || !clipboard.data || clipboard.data.user !== helpers.user?.())
          return;
        if (clipboard.job) throw Error('Finish the copy in the other file pane first.');
        const additions = clipboard.data.files.map((f) => new File([f.contents], f.name));
        stage(additions);
        for (const file of additions) discCopies.add(file);
        publishTransfer(null);
        return;
      }
      case 'disconnect':
        return home();
      case 'vm':
      case 'bridge':
      case 'disc':
      case 'sftp':
      case 'elevated':
      case 'agent':
        return choose(a);
      case 'eject':
        return eject(d.key);
      case 'up':
        return list(parent(cwd));
      case 'reload':
        if (viaHost()) {
          const gen = version;
          const refreshed = await refreshFileAccess();
          if (gen !== version || refreshed === false || pendingAccess || reopen) return;
        }
        return list(cwd);
      case 'open': {
        const f = listing[d.key],
          path = join(cwd, f.name);
        return f.type === 'dir' ? list(path) : openFile(path);
      }
      case 'uploadFolder':
        return $('[data-part=folderIn]').click();
      case 'upload':
        return $('[data-part=fileIn]').click();
      case 'remove':
        pendingISO = null;
        queue.splice(+d.key, 1);
        return showQueue();
      case 'clear':
        pendingISO = null;
        queue = [];
        return showQueue();
      case 'send':
        return send();
      case 'pageStart':
      case 'pagePrev':
      case 'pageNext':
      case 'pageTail':
      case 'pageRefresh':
      case 'pageJump': {
        const { offset, pageSize, size, tail } = doc.page;
        const number = $('.ed-pages input').valueAsNumber;
        if (
          a === 'pageJump' &&
          (!Number.isSafeInteger(number) || number < 1 || number > Math.max(1, Math.ceil(size / pageSize)))
        )
          throw Error('Enter a valid page number.');
        return openFile(
          doc.path,
          a === 'pageTail' || (a === 'pageRefresh' && tail)
            ? 'tail'
            : a === 'pageStart'
              ? 0
              : a === 'pagePrev'
                ? Math.max(0, offset - pageSize)
                : a === 'pageNext'
                  ? offset + pageSize
                  : a === 'pageJump'
                    ? (number - 1) * pageSize
                    : offset,
        );
      }
      case 'get': {
        if (listing[d.key].type === 'dir') return processArchive([listing[d.key]], false, true);
        const path = join(cwd, listing[d.key].name),
          gen = version;
        if (needsStream(listing[d.key])) return streamDownload(path);
        const data = await remote('read', { path });
        if (gen === version) download(path, decode(data.data));
        return;
      }
      case 'move':
      case 'copy':
        return relocateForm(a, listing[d.key]);
      case 'mkdir':
      case 'new':
        return createForm(a);
      case 'back':
        return agent() ? choose('agent') : list(cwd);
      case 'save': {
        const file = doc,
          area = $('[data-part=editor]'),
          gen = version;
        if (!file || file.locked || !area || area.readOnly) throw Error('This file is read only.');
        const { path, revision } = file,
          val = area.value;
        if (revision !== null && val === file.original) return;
        const content = editorBytes(file, val);
        if (backend === 'vm' && revision !== null && content.length > 32768)
          throw Error('Edits to existing VM files are limited to 32 KiB.');
        if (backend === 'agent' && content.length > 40960) throw Error('QEMU agent limit is 40 KiB.');
        if (content.length > 1048576) throw Error('Text editor limit is 1 MiB.');
        if (ssh() && content.length > uploadLimit())
          throw Error('The draft exceeds the ' + sizeLabel() + ' SFTP transfer limit.');
        const review = await reviewSave(file, val, guestName(), ssh(), helpers.preferences?.()?.backupEdits === true);
        if (!review || gen !== version || file !== doc || !area.isConnected) return;
        if (file.locked || area.readOnly || readOnly()) throw Error('Write access changed. Check the connection.');
        if (val !== area.value) throw Error('The text changed. Review it and save again.');
        if (review.backup && file.size > uploadLimit())
          throw Error('The original exceeds the ' + sizeLabel() + ' SFTP transfer limit. Download a backup before saving.');
        const data = encode(content);
        area.readOnly = file.saving = true;
        file.refresh();
        try {
          if (review.backup) {
            try {
              const result = await remote('copy', { path, destination: review.backup });
              if (result?.ok !== true) throw Error('The server did not confirm the backup.');
            } catch (error) {
              throw Error(`Original not replaced. Check the backup at ${review.backup}. ${error.message}`);
            }
            if (gen !== version || file !== doc || !area.isConnected) return;
            toast('Backup created at ' + review.backup);
            if (file.locked || readOnly() || val !== area.value)
              throw Error('The draft or write access changed. Review the file before saving again.');
          }
          const saved = await remote('write', { path, revision, data });
          if (gen !== version || file !== doc || !area.isConnected) return;
          if (backend === 'vm' && content.length > 32768 && val === area.value) {
            editor(path, { data, revision: saved.revision });
          } else {
            file.data = data;
            file.size = content.length;
            file.revision = saved.revision;
            file.original = val;
            if (file.mixed) file.mixed = decodeText(content);
          }
          toast('File saved');
        } finally {
          if (gen === version && doc === file && area.isConnected) {
            file.saving = false;
            area.readOnly = file.locked;
            file.refresh();
          }
        }
        break;
      }
      case 'download': {
        if (doc.page) return streamDownload(doc.path);
        const data =
          doc.dirty && $('[data-part=editor]')
            ? editorBytes(doc, $('[data-part=editor]').value)
            : decode(doc.data);
        download(doc.path, data);
        break;
      }
    }
  }
  return {
    mount,
    files,
    applyFileAccess,
    refreshFileAccess,
    fileDepth: () =>
      Math.max(0, view.step(0).index) + ($('.fileedit, [data-part=create], [data-part=relocate]') ? 1 : 0),
    canNavigateFiles: (delta) => !!fileNavAction(delta),
    navFiles,
    pick,
    getTarget: () => current,
    getDirectory: () => browsing() ? cwd || '' : '',
    explorerTargets,
    dragSource,
    acceptsDrop,
    needsReconnect: () => !!reopen,
    dropFiles,
    isBusy: () => lock,
    hasQueue: () => !!queue.length,
    usesChannel: () => ssh() && !!current,
    clearTransfer,
    destroy,
    unsaved: () => !!doc?.dirty || !!sending,
    inspect: manage.inspect,
    users: manage.users,
  };
}

export { createTools };
