import { cpuPercent, hostCpuPercent } from './cluster.js';
import { showInfrastructure } from './infrastructure.js';
import { isOwner, hasHostAccess, hostName, canUseSudo, atlasContainer, consoleReason } from './access.js';
const inspect = (h, view, node = h.currentNode(), extra = {}) =>
  h.request('/api/operations', { view, node, ...extra });
const modalActive = (h, el) => h.overlay.open && h.overlay.contains(el);
const time = (t) => new Date(t).toLocaleTimeString();
const gb = 2 ** 30;
function fill(h, used, total, color = 'blue') {
  const value = h.pct(used, total);
  return Number.isFinite(value)
    ? `<span class="op-fill" role="meter" aria-label="Usage" aria-valuenow="${Math.max(0, Math.min(100, value))}" aria-valuemin="0" aria-valuemax="100"><b style="width:${Math.max(0, Math.min(100, value))}%;background:var(--${color})"></b></span>`
    : '';
}
const value = (h, k, v) =>
  `<div class="op-stat"><small>${h.esc(k)}</small><strong>${h.esc(v ?? '—')}</strong></div>`;
const jump = (el, h) =>
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-jump]');
    if (!b) return;
    if (h.overlay.open) h.overlay.close();
    h.go(b.dataset.jump, { node: b.dataset.origin || h.currentNode() });
  });
export async function showMetric(key, h) {
  const { nodes, guests, currentNode, esc, bytes, fmtPct, pct, i, modal, overlay, facts, displayName, uptime } = h;
  const node = currentNode(),
    base = nodes().find((v) => v.node === node);
  const label = { Cpu: 'CPU usage', MemoryStick: 'Memory', HardDrive: 'Root disk', Boxes: 'Running now' }[key];
  if (!base || !label) return;
  const cpu = key === 'Cpu',
    ram = key === 'MemoryStick',
    disk = key === 'HardDrive';
  const account = h.user();
  modal(
    label,
    `<section class="op-metric"><div class="op-caption"><span>${i('Server', 16)} ${esc(node)}</span><button type="button" class="thin" data-sample>${i('RefreshCw', 14)} Refresh</button></div><div class="op-readout"></div><p role="status"></p></section>`,
    'op-dialog',
  );
  const root = overlay.querySelector('.op-metric');
  const output = root.querySelector('.op-readout'),
    status = root.querySelector('[role=status]'),
    refresh = root.querySelector('[data-sample]');
  const active = () => modalActive(h, root) && h.user() === account && h.currentNode() === node;
  function draw(data, live = {}) {
    const n = data.find((g) => g.type === 'node' && g.node === node) || base;
    const gs = data.filter((g) => g.node === node && ['lxc', 'qemu'].includes(g.type) && !g.template);
    const run = gs.filter((g) => g.status === 'running');
    const shares = cpu && new Map(run.map(g => [g, hostCpuPercent(g, n)]));
    const top = cpu
      ? run.slice().sort((a, b) => (shares.get(b) ?? -1) - (shares.get(a) ?? -1) || a.vmid - b.vmid)
      : ram
        ? run.slice().sort((a, b) => b.mem - a.mem)
        : run.slice().sort((a, b) => b.uptime - a.uptime);
    const mem = live.memory || {},
      fs = live.rootfs || {},
      ci = live.cpuinfo || {};
    const used = disk ? (fs.used ?? n.disk) : (mem.used ?? n.mem),
      total = disk ? (fs.total ?? n.maxdisk) : (mem.total ?? n.maxmem);
    const sub = cpu
      ? [
          ['Host CPU', fmtPct(cpuPercent(live.cpu ?? n.cpu))],
          ['I/O wait', fmtPct(cpuPercent(live.wait))],
          ['Running machines', run.length],
        ]
      : ram || disk
        ? [
            ['Used', bytes(used)],
            ['Total', bytes(total)],
            [
              'Available',
              disk ? bytes(fs.avail ?? fs.free ?? undefined) : bytes(mem.available ?? mem.free ?? total - used),
            ],
          ]
        : [
            ['Running', run.length],
            ['Containers', run.filter((g) => g.type === 'lxc').length],
            ['VMs', run.filter((g) => g.type === 'qemu').length],
          ];
    output.innerHTML =
      `<div class="op-stats">${sub.map((v) => value(h, ...v)).join('')}</div>` +
      (cpu
        ? facts([
            ['Processor', ci.model],
            ['Load · 1 / 5 / 15 min', live.loadavg?.join(' / ') || '—'],
          ])
        : ram
          ? fill(h, used, total, 'purple') +
            facts([
              ['Swap used', bytes(live.swap?.used)],
              ['Swap total', bytes(live.swap?.total)],
            ])
          : disk
            ? fill(h, used, total) +
              `<p>Proxmox and any folders on this filesystem share the same disk space. Several storage names can refer to that space.</p>` +
              facts(
                h
                  .stores()
                  .map((s) => [
                    s.storage + ' · ' + (s.plugintype || 'storage'),
                    bytes(s.disk) + ' / ' + bytes(s.maxdisk),
                  ]),
              )
            : '') +
      (disk
        ? `<div class="op-caption"><button type="button" class="thin" data-jump="storage">View storage</button>${hasHostAccess(h) ? '<button type="button" class="primary" data-folders>Top folders</button>' : ''}</div>`
        : `<h3>${cpu ? 'CPU use by machine' : ram ? 'Memory use by machine' : 'Running machines · uptime'}</h3><div class="op-list">${
            top
              .map((g) => {
                const u = cpu ? shares.get(g) : g.mem,
                  max = cpu ? 100 : g.maxmem;
                const right = cpu
                  ? 'Host ' + fmtPct(u) + ' · Guest ' + fmtPct(cpuPercent(g.cpu))
                  : ram
                    ? bytes(u) + ' / ' + bytes(max)
                    : uptime(g.uptime);
                return `<button type="button" data-action="guest" data-id="${g.vmid}" class="op-line">${i(g.type === 'lxc' ? 'Box' : 'Monitor', 16)}<span class="name">${esc(displayName(g))}<small> ${g.vmid}</small></span><span>${esc(right)}${(cpu || ram) && u != null ? fill(h, u, max, cpu ? 'orange' : 'purple') : ''}</span></button>`;
              })
              .join('') || h.empty('No running machines')
          }</div>${cpu ? '<p>Bars show each machine’s share of total host capacity. Guest shows usage within its own allocation. Host services also use CPU.</p>' : ''}`);
    const folders = output.querySelector('[data-folders]');
    if (folders) folders.onclick = () => h.examineSpace({ node, type: 'node' });
  }
  draw([base, ...guests()]);
  jump(root, h);
  const sample = async () => {
    refresh.disabled = true;
    status.textContent = 'Checking current readings…';
    const [inventory, details] = await Promise.allSettled([
      h.request('/api/resources'),
      isOwner(h) ? inspect(h, 'status', node) : {},
    ]);
    if (!active()) return;
    refresh.disabled = false;
    if (inventory.status === 'fulfilled') draw(inventory.value, details.value);
    status.textContent =
      inventory.status === 'rejected'
        ? 'Refresh failed. Showing the previous readings.'
        : details.status === 'rejected'
          ? 'Extra node readings unavailable.'
          : 'Read at ' + time(Date.now());
  };
  refresh.onclick = sample;
  await sample();
}

// Keep these commands literal. Inventory values are display text only, never
// part of a command copied to an administrator's shell.
const publicSummary = String.raw`printf '%s %s %s\n' "$(hostname -s)" "$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')" "$(pct list | awk 'NR>1 {print $1}' | paste -sd, -)"`;

export function showNodeSetup(node, h, vmid) {
  if (!isOwner(h)) return;
  const host = h.nodes().find(n => n.node === node);
  const { configuredNodes = [], sftpEnabled, atlasServiceIds = [], standaloneLxc } = h.config();
  if (!host) return;
  const { i, esc, overlay } = h;
  const name = esc(node);
  const mapped = configuredNodes.includes(node);
  const atlas = atlasContainer(h);
  const home = atlas ? h.nodes().find(n => n.node === atlas.node) : h.nodes().length === 1 ? host : null;
  const hostTarget = n => n && { type: 'node', node: n.node };
  const actions = new Map();
  const additional = configuredNodes.length > 0;
  const target = vmid && h.guests().find(g => g.type === 'lxc' && g.node === node && g.vmid === vmid);
  const method = (key, label) =>
    `<button type="button" data-install="${key}" aria-pressed="${key === 'native'}">${label}</button>`;
  const command = (key, label, code, destination) => {
    const reason = destination && consoleReason(h, destination);
    const where = destination?.vmid ? 'LXC ' + destination.vmid : destination?.node;
    const open = destination && !reason && h.copyToConsole;
    if (open) actions.set(key, { code, destination });
    return `<div class="op-command"><code tabindex="0">${esc(code)}</code>
      <button type="button" class="thin" data-copy-setup="${key}" aria-label="Copy ${label}">${i('Copy', 14)}Copy</button>
      ${open ? `<button type="button" class="thin" data-open-setup="${key}">${i('SquareTerminal', 14)}Copy &amp; open ${esc(where)}</button>` : ''}</div>
      ${reason && h.copyToConsole ? '<p>' + esc(reason) + '</p>' : ''}`;
  };
  h.modal(
    (mapped ? 'Manage file access · ' : 'Set up host access · ') + name,
    `<section class="op-setup">
      <p>${mapped ? `Add containers or change sign-in for <strong>${name}</strong>.` : `Connect Atlas to <strong>${name}</strong> for files, services and package checks.`} You don’t need an SSH key on your PC.</p>
      ${host.status !== 'online' ? '<p class="op-caution">Bring this node online before setting up access.</p>' : ''}
      ${sftpEnabled && !additional ? '<p class="op-caution">Atlas already has a file map. Preserve its entries and follow the manual file map instructions in docs/configuration.md.</p>' : ''}
      <div class="op-install"><strong>How Atlas runs</strong>
        <div role="group" aria-label="Atlas installation">${method('native','Native LXC')}${method('compose','Docker Compose')}</div>
      </div>
      <ol></ol>
      <p class="op-setup-status" role="status"></p>
    </section>`,
    'op-dialog op-setup-dialog',
  );
  overlay.scrollTop = 0;
  const panel = overlay.querySelector('.op-setup');
  const steps = panel.querySelector('ol');
  const status = panel.querySelector('[role=status]');
  const summary = () => command('summary', 'read-only host summary command', publicSummary, hostTarget(host));
  const restart = 'Saving restarts Atlas, disconnects consoles and signs everyone out.';
  const connect = destination => `Sign back in with your PAM account and open <strong>Cluster → ${destination} → Host access</strong>. If prompted, enter that host’s password for this session.`;
  function nativeSteps() {
    const scope = target && atlasServiceIds.includes(+vmid)
      ? `Choose read-only access to <strong>Atlas LXC ${esc(vmid)}</strong>. Only Atlas owners can browse it.`
      : (target ? `Include <strong>LXC ${esc(vmid)}</strong> in the container list.` : 'Allow only the containers you need.') +
        ' Files may be edited or deleted. Optional access to the Atlas LXC is read-only and limited to owners.';
    const choice = home ? (home.node === node ? '1' : '2') : '';
    return `<li><h3>Open the Proxmox shell on the node running Atlas${home ? ' · ' + esc(home.node) : ''}</h3>
        <p>As root, run this in your trusted, updated Atlas project folder. Copy &amp; open leaves the command on your clipboard for you to paste.</p>
        ${command('helper', 'Atlas setup command', 'bash setup.sh --host-access' + (atlas ? ' ' + atlas.vmid : ''), hostTarget(home))}
        <p>${atlas ? 'This opens setup for Atlas LXC ' + atlas.vmid + '.' : 'Select the Atlas container.'}
          ${choice ? 'Choose <strong>' + choice + '</strong> for ' + name + '.' : 'Choose <strong>1</strong> for this node or <strong>2</strong> for another.'}
          Setup finds the local SSH fingerprint and containers automatically.${choice === '2' ? ' For this remote node, use the summary below.' : ''}</p>
        <details>
          <summary>${standaloneLxc ? 'Standalone install · Run inside the Atlas LXC' : 'No project folder? Run inside the Atlas LXC'}</summary>
          <p>${standaloneLxc
            ? 'This standalone updater installs only the dashboard. As root, use an updated, trusted Atlas source folder inside the container.'
            : 'After updating Atlas, run this instead as root in the Atlas container.'}</p>
          ${command('installed', 'Atlas LXC setup command', standaloneLxc
            ? 'bash setup.sh --host-access' : 'bash /opt/atlas/current/setup.sh --host-access', atlas)}
          ${mapped ? '<p>Select the saved node and paste a fresh summary to find new containers. Press Enter without a new node summary to review sign-in and Atlas access only.</p>' : ''}
        </details>
        <details data-summary-help ${choice === '2' ? 'open' : ''}>
          <summary>Asked for a node summary?</summary>
          <p>To add another node or find containers from inside Atlas, run this read-only command as root in the trusted Proxmox shell on <strong>${name}</strong>.</p>
          ${summary()}
          <p>Paste only the output line into setup. It contains the node name, public SSH fingerprint and container IDs. Never paste passwords, tickets or private keys.</p>
        </details>
      </li>
      <li><h3>Choose containers and sign-in for ${name}</h3>
        <p>${scope}</p>
        <p><strong>Connect at sign-in</strong> in setup covers the primary API host with a pinned SSH fingerprint. On other nodes with the same PAM login, choose <strong>Connect at Atlas sign-in</strong> during manual sign-in. Atlas never saves passwords.</p>
        <p>Verify the address, fingerprint and containers. <strong>${restart}</strong></p>
      </li>
      <li><h3>Connect in Atlas</h3>
        <p>${connect(name)}</p>
        <p>${name} must allow password SSH from Atlas on port 22.</p>
      </li>`;
  }
  function composeSteps() {
    if (mapped) return `<li><h3>Refresh containers on ${name}</h3>
        <p>In the updated Atlas project on your Docker host, run this command. Press Enter at the address prompt to use a saved node.</p>
        ${command('helper', 'Atlas setup command', 'bash setup-node.sh')}
      </li>
      <li><h3>Get the current list from ${name}</h3>
        <p>Run this read-only command in the trusted Proxmox shell on ${name}. Paste the output line into setup and check the saved fingerprint.</p>
        ${summary()}
        <p>${target && !atlasServiceIds.includes(+vmid) ? 'Choose <strong>LXC ' + esc(vmid) + '</strong> if listed.' : 'Select only the new IDs you want to allow.'} Save open work before confirming. ${restart}</p>
      </li>
      <li><h3>Review the existing connection for ${name}</h3>
        <p>Keep the existing file map. ${h.config().hostSignInEnabled ? 'Open <strong>Preferences → Node sign-in</strong> for personal connections. ' : ''}For sign-in managed by setup, see <code>docs/configuration.md</code> in your Compose project.</p>
      </li>
      <li><h3>Connect in Atlas</h3><p>${connect(name)}</p></li>`;
    const destination = additional ? name : 'the primary API host';
    const address = additional
      ? `Enter the LAN IP or DNS name of <strong>${name}</strong> without a URL or port.`
      : `Compose sets up automatic sign-in on the primary host in <code>PVE_URL</code> first. If ${name} is a different node, finish setup on the primary first, then add ${name}.`;
    const finish = additional
      ? `If your PAM credentials match, choose <strong>Connect at Atlas sign-in</strong> to connect automatically next time. Select ${name} in <strong>Updates</strong> to check packages or in <strong>File explorer</strong> to browse files.`
      : 'For another node, return to its setup guide and run <code>bash setup-node.sh</code> in the same project.';
    return `<li><h3>Start the helper on the Atlas machine</h3>
        <p>On the Docker host, open the Atlas project directory containing compose.yaml and .env. ${address}</p>
        ${command('helper', 'Atlas setup command', additional ? 'bash setup-node.sh' : 'bash setup-files.sh')}
      </li>
      <li><h3>Verify ${destination} in its own Proxmox shell</h3>
        <p>Use a trusted console on ${destination}. Run this read-only command as root.</p>
        ${summary()}
        <p>Check the node name and public SSH fingerprint. Paste only the output line at <strong>Node summary</strong> in the Atlas helper. Keep only the LXC IDs you want to include, or omit them all for host checks alone. Never paste a password, ticket or private key.</p>
      </li>
      <li><h3>Review and restart Atlas</h3>
        <p>The host must already allow password SSH from Atlas on port 22. Check the address, fingerprint and permitted containers. Stop if anything differs. File access can allow edits and deletions.</p>
        <p>Save open work before confirming. ${restart}</p>
      </li>
      <li><h3>Connect in Cluster</h3>
        <p>${connect(destination)} ${finish}</p>
      </li>`;
  }
  function instructions(mode) {
    actions.clear();
    status.textContent = '';
    steps.innerHTML = mode === 'native' ? nativeSteps() : composeSteps();
  }
  panel.onclick = async event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.install) {
      if (button.getAttribute('aria-pressed') === 'true') return;
      for (const option of panel.querySelectorAll('[data-install]'))
        option.setAttribute('aria-pressed', String(option === button));
      instructions(button.dataset.install);
      return;
    }
    if (button.dataset.openSetup) {
      const item = actions.get(button.dataset.openSetup);
      if (item && modalActive(h, button)) return h.copyToConsole(item.destination, item.code, button);
      return;
    }
    if (!button.dataset.copySetup) return;
    const code = button.previousElementSibling;
    try {
      await navigator.clipboard.writeText(code.textContent);
      if (modalActive(h, code)) status.textContent = 'Command copied.';
    } catch {
      if (!modalActive(h, code)) return;
      code.focus();
      window.getSelection().selectAllChildren(code);
      status.textContent = 'Command selected. Press Ctrl+C or ⌘C to copy.';
    }
  };
  instructions('native');
}

function accessPanel(h, n, mapped) {
  if (!hasHostAccess(h)) return '<small>Ask an owner to enable host access for your PAM account.</small>';
  if (!mapped) return '<small>' + (isOwner(h)
    ? 'Set up SSH for files, container services and package checks.'
    : 'Ask an owner to set up SSH for files, container services and package checks.') + '</small>';
  if (n.status !== 'online') return '<small>Bring the node online to check SSH, files and services.</small>';
  return `<details class="op-access">
    <summary title="Check this account’s access"><span data-ssh>SSH · checking</span><small data-preference></small>${h.i('ChevronDown', 15)}</summary>
    <section aria-live="polite" data-access-report></section>
  </details>`;
}

function bindAccess(card, h, active, nav) {
  const panel = card.querySelector('.op-access');
  if (!panel) return;
  const node = card.dataset.nodeCard;
  const status = panel.querySelector('[data-ssh]');
  const result = panel.querySelector('[data-access-report]');
  let checked = false;
  function summary(ssh) {
    status.textContent = 'SSH · ' + ssh;
    status.classList.toggle('op-connected', ssh === 'Connected');
    const automatic = h.config().automaticNodes?.includes(node);
    panel.querySelector('[data-preference]').textContent = automatic ? 'Automatic sign-in' : 'Manual sign-in';
  }
  summary('Checking');
  const row = (label, text) => '<dt>' + label + '</dt><dd>' + h.esc(text) + '</dd>';
  async function refresh() {
    if (!active() || result.hasAttribute('aria-busy')) return;
    checked = true;
    summary('Checking');
    result.setAttribute('aria-busy', 'true');
    result.textContent = 'Checking access for ' + h.user() + '…';
    let report, error;
    try {
      report = await inspect(h, 'access', node);
    } catch (e) {
      error = e.message;
    }
    if (!active()) return;
    result.removeAttribute('aria-busy');
    const connected = report?.connected === true;
    summary(connected ? 'Connected' : report?.connected === false ? 'Disconnected' : 'Unknown');
    const lxcs = report?.running;
    const eligible = count => count + ' of ' + lxcs + ' running LXCs';
    const ready = connected && Number.isInteger(lxcs) && Number.isInteger(report.files) && Number.isInteger(report.services);
    const advice = error || report?.failure || (!connected ? 'Connect with your own PAM account to check access.'
      : !ready ? 'Refresh to check your file permissions.'
      : !canUseSudo(h) && lxcs ? 'Ask an owner for Atlas sudo access and the host helper to inspect containers.'
      : report.files < lxcs ? 'For missing LXCs check the node file map, VM.Console and any sudo helper limits.'
      : report.services < report.files ? 'Files-only mappings do not allow container service checks.'
      : 'Open a tool to test its connection. These permissions can change.');
    const files = ready ? eligible(report.files) + (report.readOnly ? ' · ' + report.readOnly + ' read-only' : '') : 'Unknown';
    const services = !ready ? 'Unknown' : !lxcs ? 'No running LXCs' : !canUseSudo(h) ? 'Requires sudo' : eligible(report.services);
    const tools = connected
      ? row('Host files', 'SSH ready') + row('LXC files', files) + row('LXC services', services) +
        row('Package checks', 'Ready to check host')
      : row('Files, services and package checks', error ? 'Unknown' : 'Needs SSH');
    result.innerHTML = `<div class="op-line"><small>${h.esc(h.user())} · ${time(Date.now())}</small>
      <button class="thin" type="button" data-recheck>Recheck</button></div>
      <dl>${row('Proxmox API', report ? 'Responding' : 'Not confirmed')}
        ${tools}
      </dl><p>${h.esc(advice)}</p>
      <div class="op-links">
        ${connected ? nav('Files', 'files', node) + nav('Updates', 'updates', node)
          : !error ? '<button type="button" class="primary" data-connect-host>Connect host</button>' : ''}
        ${isOwner(h) ? '<button type="button" class="thin" data-manage-node>Manage access</button>' : ''}
      </div>`;
    result.querySelector('[data-recheck]').onclick = refresh;
    const connect = result.querySelector('[data-connect-host]');
    if (connect) connect.onclick = () => active() && connectHost(node, h, refresh);
    const manage = result.querySelector('[data-manage-node]');
    if (manage) manage.onclick = () => active() && showNodeSetup(node, h);
  }
  panel.ontoggle = () => { if (panel.open) refresh(); };
  card.querySelector('[data-action=hostSession]')?.addEventListener('click', () => {
    h.overlay.addEventListener('close', refresh, { once: true });
  });
  return connections => {
    if (checked || !active()) return;
    const match = connections?.find(c => c.node === node);
    summary(!connections ? 'Unknown' : match?.connected ? 'Connected' : match ? 'Connecting' : 'Disconnected');
  };
}

export async function showOperations(el, view, h) {
  if (view !== 'cluster') return showInfrastructure(el, view, h);
  const { i, esc, currentNode, nodes, guests, bytes, pct, fmtPct, btn } = h;
  const node = currentNode(),
    account = h.user();
  const members = nodes();
  const mapped = new Set(h.config().configuredNodes || []);
  const owner = isOwner(h);
  const nav = (label, key, n) =>
    `<button class="thin" type="button" data-jump="${key}" data-origin="${esc(n)}">${label}</button>`;
  const cards = members
    .map((n) => {
      const running = guests().filter(
        (g) => g.node === n.node && !g.template && g.status === 'running',
      ).length;
      const selected = members.length > 1 && n.node === node;
      const online = n.status === 'online';
      const links =
        nav('Overview', 'overview', n.node) +
        (online ? nav('Storage', 'storage', n.node) : '') +
        (online && owner
          ? nav('Network', 'network', n.node) +
            nav('Firewall', 'firewall', n.node) +
            nav('Node services', 'system', n.node)
          : '') +
        (online && canUseSudo(h) ? nav('Container services', 'services', n.node) : '') +
        (h.canHostShell?.(n.node)
          ? btn('openHost', 'Host Shell', 'thin', 'data-node="' + esc(n.node) + '"')
          : '') +
        (mapped.has(n.node) && hasHostAccess(h)
          ? btn('hostSession', i('KeyRound', 14) + 'Host access', 'thin',
              `data-node="${esc(n.node)}"${online ? '' : ' disabled title="Bring this node online to connect"'}`)
          : owner && !mapped.has(n.node)
            ? `<button class="thin" type="button" data-setup-node="${esc(n.node)}">${i('KeyRound', 14)}Set up host access</button>`
            : '');
      const meter = (title, used, total, color) =>
        `<div class="op-line"><small>${title}</small><span>${fmtPct(pct(used, total))}</span></div>${fill(h, used, total, color)}`;
      return `<section class="card op-node" data-node-card="${esc(n.node)}" ${selected ? 'aria-current="true"' : ''}><div class="op-caption">${btn('node', i('Server', 16) + esc(n.node), 'thin', 'data-node="' + esc(n.node) + '"')}${selected ? '<small class="op-selected">Selected</small>' : ''}${h.stateBadge(n.status)}</div>
    ${meter('CPU · ' + (n.maxcpu || '—') + ' logical', n.cpu, 1, 'orange')}${meter('RAM · ' + bytes(n.mem) + ' / ' + bytes(n.maxmem), n.mem, n.maxmem, 'purple')}${meter('Root disk · ' + bytes(n.disk) + ' / ' + bytes(n.maxdisk), n.disk, n.maxdisk, 'blue')}
    <div class="op-caption"><small>${running} running</small><small>${h.uptime(n.uptime)}</small></div>
    ${accessPanel(h, n, mapped.has(n.node))}
    <div class="op-links">${links}</div></section>`;
    })
    .join('');
  el.innerHTML = `<div class="op-cards">${cards}</div><section class="card op-panel"><div class="panelhead"><h2>Cluster membership &amp; jobs · All nodes</h2><label class="filter">${i('Search', 15)}<input aria-label="Filter report" placeholder="Filter rows" type="search"></label></div><div data-report><p class="loading">Checking Proxmox…</p></div></section>`;
  const cardsElement = el.querySelector('.op-cards');
  jump(cardsElement, h);
  cardsElement.onclick = event => {
    const setup = event.target.closest('[data-setup-node]');
    if (setup) showNodeSetup(setup.dataset.setupNode, h);
  };
  const box = el.querySelector('[data-report]');
  const active = () => box.isConnected && account === h.user() && node === currentNode();
  const summaries = Array.from(cardsElement.querySelectorAll('[data-node-card]'),
    card => bindAccess(card, h, active, nav)).filter(Boolean);
  function table(title, rows, cols) {
    if (!rows) return '<h3>' + title + '</h3><p>Proxmox didn’t return data for this section.</p>';
    if (!rows.length) return '<h3>' + title + '</h3><p>No entries.</p>';
    return `<h3>${title} · ${rows.length}</h3><div class="scroll"><table><thead><tr>${Object.values(cols)
      .map((v) => '<th>' + v + '</th>')
      .join('')}</tr></thead><tbody>${rows
      .map(
        (r) =>
          '<tr data-copy-row>' +
          Object.keys(cols)
            .map((k) => {
              let v = r[k];
              if (['active', 'autostart', 'enable', 'online', 'disable', 'quorate'].includes(k) && v != null)
                v = Number(v) ? 'Yes' : 'No';
              return '<td>' + esc(v ?? '—') + '</td>';
            })
            .join('') +
          '</tr>',
      )
      .join('')}</tbody></table></div>`;
  }
  try {
    const r = await inspect(h, view, node);
    if (!active()) return;
    for (const summary of summaries) summary(r.connections);
    box.innerHTML =
      table('Membership', r.membership, {
        name: 'Name',
        type: 'Type',
        ip: 'Address',
        nodeid: 'ID',
        online: 'Online',
        quorate: 'Quorate',
      }) +
      table('High availability', r.ha, {
        sid: 'Machine',
        group: 'Group',
        state: 'Requested state',
        max_restart: 'Restart limit',
        max_relocate: 'Relocation limit',
      }) +
      table('Replication', r.replication, {
        id: 'Job',
        guest: 'Machine',
        source: 'From',
        target: 'To',
        schedule: 'Schedule',
        rate: 'Rate',
        disable: 'Disabled',
      });
    box.insertAdjacentHTML(
      'beforeend',
      '<p>Read at ' +
        time(Date.now()) +
        ' · Right-click a row to copy it. A dash means the value is missing or unavailable.</p>',
    );
    const search = el.querySelector('input');
    search.oninput = () => {
      for (const row of box.querySelectorAll('tbody tr'))
        row.hidden = ![...row.cells].some((c) =>
          c.textContent.toLowerCase().includes(search.value.trim().toLowerCase()),
        );
    };
    search.oninput();
  } catch (e) {
    for (const summary of summaries) summary(null);
    if (active()) box.textContent = e.message;
  }
}
const signInHint = 'Only choose nodes where you use the same PAM username and password as in Atlas. At each sign-in, Atlas verifies each SSH host key and uses your password once per node. It never saves your password.';

async function saveHostSignIn(h, node, enabled) {
  const config = h.config();
  const { automaticNodes } = await h.request('/api/host-sign-in', { node, enabled });
  config.automaticNodes = automaticNodes;
}

export function showHostSignIn(h) {
  const config = h.config(), account = h.user();
  if (!config.hostSignInEnabled || !hasHostAccess(h)) return;
  const { esc, overlay } = h;
  const nodes = new Set([...(config.configuredNodes || []), ...(config.automaticNodes || [])]);
  const rows = [...nodes].map(node => {
    const primary = node === config.primarySignInNode;
    const automatic = config.automaticNodes?.includes(node);
    const action = automatic
      ? `<button type="button" class="thin" data-disable-sign-in aria-label="Turn off automatic sign-in for ${esc(node)}">Turn off</button>`
      : `<button type="button" class="thin" data-connect-sign-in aria-label="Set up automatic sign-in for ${esc(node)}">Set up</button>`;
    return `<div class="op-line" data-node="${esc(node)}">
      <div><strong>${esc(node)}</strong><small>${automatic ? 'Automatic' : 'Manual'}${primary ? ' · Managed by setup' : ''}</small></div>
      ${primary ? '' : action}
    </div>`;
  }).join('');
  h.modal('Node sign-in', `<section class="op-sign-ins">
    <p>${signInHint}</p>
    ${rows}
    <p>Changes apply to your next sign-in as <strong>${esc(account)}</strong>. Current connections stay open.</p>
    <p role="alert"></p>
    ${h.btn('settings', 'Back to preferences', 'thin')}
  </section>`);
  const panel = overlay.querySelector('.op-sign-ins');
  const active = () => modalActive(h, panel) && h.user() === account;
  panel.onclick = async e => {
    const button = e.target.closest('button');
    const node = button?.closest('[data-node]')?.dataset.node;
    if (!node || button.disabled || !active()) return;
    if (button.hasAttribute('data-connect-sign-in')) return connectHost(node, h);
    if (!button.hasAttribute('data-disable-sign-in')) return;
    const controls = panel.querySelectorAll('[data-node] button');
    for (const control of controls) control.disabled = true;
    try {
      await saveHostSignIn(h, node, false);
      if (active()) showHostSignIn(h);
    } catch (error) {
      if (!active()) return;
      panel.querySelector('[role=alert]').textContent = error.message;
      for (const control of controls) control.disabled = false;
    }
  };
}

export async function connectHost(node, h, ready) {
  if (!h.config().configuredNodes?.includes(node) || !hasHostAccess(h)) return;
  const { overlay, esc } = h;
  const account = h.user(),
    name = hostName(h);
  const { hostSignInEnabled, primarySignInNode } = h.config();
  const personal = hostSignInEnabled && node !== primarySignInNode;
  const unavailable = hostSignInEnabled === false && node !== primarySignInNode
    ? '<p>Automatic sign-in is unavailable. An Atlas owner can check the pinned host mapping and writable sign-in storage. Manual access still works.</p>'
    : '';
  const automatic = () => h.config().automaticNodes?.includes(node);
  const manage = isOwner(h)
    ? '<button type="button" class="thin" data-manage-files>Manage file access</button>'
    : '';
  const preferences = hostSignInEnabled ? h.btn('hostSignIn', 'Node sign-in', 'thin') : '';
  h.modal('Host access · ' + esc(node), '<div class="op-host"><p>Checking this session…</p></div>' +
    (preferences || manage ? `<div class="op-links">${preferences}${manage}</div>` : ''));
  const el = overlay.querySelector('.op-host');
  const post = (password) => h.request('/api/host-session', { node, password });
  const active = () => modalActive(h, el) && h.user() === account;
  if (manage) overlay.querySelector('[data-manage-files]').onclick = () => {
    if (active()) showNodeSetup(node, h);
  };
  function connected(warning = '') {
    if (!active()) return;
    if (ready && !warning) {
      overlay.close();
      return ready();
    }
    const enabled = automatic();
    el.innerHTML = `<p>Connected as <strong>${esc(name)}</strong> on <strong>${esc(node)}</strong> for this sign-in.</p>
      ${personal ? `<div class="op-sign-in-option">
        <p>${enabled ? 'Automatic sign-in is on. Turning it off leaves this connection open.' : signInHint}</p>
        <button type="button" class="thin" data-toggle-sign-in>${enabled ? 'Turn off automatic sign-in' : 'Connect at Atlas sign-in'}</button>
      </div>` : enabled ? '<p>Automatic sign-in is managed by setup.</p>' : unavailable}
      <p role="alert">${esc(warning)}</p>
      ${ready ? '<button type="button" class="primary" data-continue>Continue</button>' : ''}`;
    if (ready) el.querySelector('[data-continue]').onclick = () => connected();
    const toggle = el.querySelector('[data-toggle-sign-in]');
    if (toggle) toggle.onclick = async () => {
      if (!active() || toggle.disabled) return;
      toggle.disabled = true;
      try {
        await saveHostSignIn(h, node, !enabled);
        connected();
      } catch (error) {
        if (active()) {
          toggle.disabled = false;
          el.querySelector('[role=alert]').textContent = error.message;
        }
      }
    };
  }
  try {
    const state = await post();
    if (!active()) return;
    if (state.connected) return connected();
    el.innerHTML = `<form>
      ${state.failure ? `<p class="op-sign-in-failure" role="status">${esc(state.failure)} You can connect manually below.</p>` : ''}
      <p>Connect as <strong>${esc(name)}</strong> on ${esc(node)} for this Atlas session.${name !== 'root' && canUseSudo(h) ? ' Approved container actions use sudo.' : ''}</p>
      <label>Host password<input type="password" autocomplete="off" required maxlength="4096"></label>
      ${personal && !automatic() ? `<label class="op-sign-in-option">
        <input type="checkbox" name="automatic" autocomplete="off" aria-labelledby="nodeSignInLabel" aria-describedby="nodeSignInHint">
        <span><span id="nodeSignInLabel">Connect at Atlas sign-in</span><small id="nodeSignInHint">${signInHint}</small></span>
      </label>` : unavailable}
      <button type="submit" class="primary">Connect</button><p role="alert"></p>
    </form>`;
    const input = el.querySelector('[type=password]'),
      optIn = el.querySelector('[name=automatic]'),
      button = el.querySelector('button');
    input.focus();
    el.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      if (button.disabled || !active()) return;
      button.disabled = true;
      if (optIn) optIn.disabled = true;
      const enroll = optIn?.checked;
      el.querySelector('[role=alert]').textContent = '';
      try {
        const response = post(input.value);
        input.value = '';
        if (!(await response).connected) throw Error('Could not connect to this host.');
        if (h.user() !== account) return;
        h.hostConnected(node);
        if (enroll && active()) {
          try {
            await saveHostSignIn(h, node, true);
          } catch (error) {
            return connected('Could not save automatic sign-in. ' + error.message);
          }
        }
        connected();
      } catch (error) {
        if (active()) {
          button.disabled = false;
          if (optIn) optIn.disabled = false;
          el.querySelector('[role=alert]').textContent = error.message;
        }
      }
    };
  } catch (e) {
    if (active()) el.textContent = e.message;
  }
}
export async function showCapacity(s, h) {
  if (!s || !isOwner(h)) return;
  const { esc, overlay, bytes, facts } = h;
  const node = s.node,
    storage = s.storage;
  h.modal(
    'Storage capacity',
    `<section class="op-cap"><h3>${esc(storage)} · ${esc(node)}</h3>${facts([
      ['Backend', s.plugintype],
      ['Used', bytes(s.disk)],
      ['Total', bytes(s.maxdisk)],
    ])}<div class="op-volume">Inspecting the backing volume…</div></section>`,
    'op-dialog',
  );
  const el = overlay.querySelector('.op-volume');
  if (s.plugintype !== 'dir' || s.shared === 1) {
    el.textContent =
      'Expand this pool in its storage manager. Atlas can only expand local directories on ext4 filesystems backed by linear LVM volumes.';
    return;
  }
  try {
    const info = await inspect(h, 'capacity', node, { storage });
    if (!modalActive(h, el)) return;
    el.innerHTML = facts([
      ['Backing volume', info.device],
      ['Mounted at', info.mount],
      ['Filesystem available', bytes(info.available)],
      ['Unassigned in volume group', bytes(info.free)],
      ['Atlas reserve', '8 GiB'],
      ['Above reserve', bytes(Math.max(0, info.free - 8 * gb))],
      ['Maximum increase', info.limit + ' GiB'],
    ]);
    if (!info.limit || !h.config().growEnabled) {
      const why = !info.limit
        ? `<strong>Growth requires 9 GiB unassigned</strong>
          <p>Atlas keeps 8 GiB in reserve and grows volumes in whole GiB. Another ${bytes(9 * gb - info.free, 2)} would allow a 1 GiB increase. Free space inside a thin pool belongs to that pool.</p>
          <p>Removing unused files frees space on ${esc(info.mount)}. The volume size stays the same.</p>`
        : '<strong>Growth is disabled in the server settings.</strong>';
      el.insertAdjacentHTML('beforeend', `<div class="op-reserve">${why}</div>`);
      if (h.browseStorage) {
        const browse = document.createElement('button');
        browse.className = 'thin';
        browse.textContent = 'Browse files on ' + storage;
        browse.onclick = () => {
          if (!modalActive(h, el) || h.currentNode() !== node) return;
          overlay.close();
          h.browseStorage(node, storage);
        };
        el.append(browse);
      }
      return;
    }
    el.insertAdjacentHTML(
      'beforeend',
      `<form><label>Increase by (GiB)<input name="amount" type="number" min="1" max="${info.limit}" step="1" required value="1"></label><div class="op-danger"><strong>Permanent change to ${esc(info.device)}</strong><p>This expands the filesystem mounted at ${esc(info.mount)}, including all storage directories sharing it. A failure can interrupt the host. Verify your backup first. Atlas cannot undo the change.</p><p class="op-plan"></p><label>Type <code></code> to confirm<input name="check" autocomplete="off" required></label></div><button class="primary" type="submit" disabled>${'Extend filesystem'}</button><p role="alert"></p></form>`,
    );
    const form = el.querySelector('form'),
      amount = form.elements.amount,
      confirm = form.elements.check,
      b = form.querySelector('button');
    function plan() {
      const n = amount.valueAsNumber;
      const phrase = 'GROW ' + node + '/' + storage + ' +' + n + ' GiB';
      form.querySelector('.op-plan').textContent = amount.validity.valid
        ? bytes(info.size) +
          ' → ' +
          bytes(info.size + n * gb) +
          ' · ' +
          bytes(info.free - n * gb) +
          ' left in volume group'
        : 'Enter a whole number from 1 to ' + info.limit + '.';
      form.querySelector('code').textContent = phrase;
      b.disabled = !amount.validity.valid || confirm.value !== phrase;
    }
    form.oninput = plan;
    plan();
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (b.disabled) return;
      form.oninput = null;
      b.disabled = amount.disabled = confirm.disabled = true;
      b.textContent = 'Checking volume…';
      try {
        const result = await inspect(h, 'grow', node, {
          storage,
          token: info.token,
          amount: amount.valueAsNumber,
          confirmation: confirm.value,
        });
        if (modalActive(h, el)) el.textContent = 'Verified growth to ' + bytes(result.size) + '.';
        h.refresh();
      } catch (error) {
        form.querySelector('[role=alert]').textContent = error.message;
        b.textContent = 'Reopen to review';
      }
    };
  } catch (e) {
    if (modalActive(h, el)) el.textContent = e.message;
  }
}
