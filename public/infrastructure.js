import { addressConflicts, addressLabel, networkLabel } from './addresses.js';
import { isOwner, featureShortcut } from './access.js';

// Adapter changes and IP inventories have independent request lifetimes.

const on = (v) => v === true || v === 1 || v === '1';
const state = (v) => (v == null ? 'Default' : on(v) ? 'On' : 'Off');
// One short resize per user action, never one animation per interface.
function transition(from, to = from) {
  if (!from.animate || !matchMedia('(prefers-reduced-motion: no-preference)').matches) return;
  const before = from.offsetHeight;
  if (!before) return;
  return () => {
    const previous = to.getAnimations().find((a) => a.id === 'ix-resize');
    previous?.cancel();
    const after = to.offsetHeight;
    if (!after) return;
    const style = { opacity: [previous ? 0.95 : 0.76, 1] };
    if (before !== after) style.height = [before + 'px', after + 'px'];
    to.animate(style, { id: 'ix-resize', duration: 145, easing: 'cubic-bezier(.2,.78,.24,1)' });
  };
}
export async function showInfrastructure(el, view, h) {
  const { i, esc: e, modal, overlay } = h,
    node = h.currentNode(),
    account = h.user();
  const machines = h
    .guests()
    .filter((g) => g.node === node && !g.template)
    .sort((a, b) => a.vmid - b.vmid);
  const network = view === 'network',
    system = view === 'system',
    firewall = view === 'firewall';
  const scopes = [
    ['node', 'Node · ' + node],
    ...(firewall ? [['cluster', 'Datacenter · all nodes']] : []),
    ...machines.map((g) => [
      String(g.vmid),
      h.displayName(g) + ' · ' + (g.type === 'qemu' ? 'VM ' : 'LXC ') + g.vmid,
    ]),
  ];
  const select = (name, items, value, label) =>
    `<div class="select"><select name="${name}" aria-label="${e(label)}">${items
      .map((v) => {
        const [key, text] = Array.isArray(v) ? v : [v, v];
        return `<option value="${e(key)}" ${String(value) === key ? 'selected' : ''}>${e(text)}</option>`;
      })
      .join('')}</select>${i('ChevronDown', 14)}</div>`;
  const button = (key, label, id = '', tone = 'thin', title = label) =>
    `<button type="button" class="${tone}" data-ix="${key}" data-index="${e(id)}" title="${e(title)}" aria-label="${e(title)}">${e(label)}</button>`;
  const preferred = h.infrastructureFocus?.();
  let scope = !system && scopes.some((x) => x[0] === preferred) ? preferred : 'node',
    requestId = 0,
    data,
    base;
  const machine = () => machines.find((g) => String(g.vmid) === scope);
  const title = () => (scopes.find(([k]) => k === scope)?.[1] || node) + (machine() ? ' · ' + node : '');
  const filters = system
    ? [
        ['', 'All states'],
        ['running', 'Running'],
        ['inactive', 'Inactive'],
        ['failed', 'Failed'],
      ]
    : firewall
      ? [
          ['', 'All rules'],
          ['enabled', 'Enabled'],
          ['disabled', 'Disabled'],
          ['in', 'Inbound'],
          ['out', 'Outbound'],
        ]
      : [
          ['', 'All interfaces'],
          ['up', 'Active'],
          ['down', 'Inactive'],
          ['bridge', 'Bridges'],
        ];
  el.innerHTML = `<section class="ix"><div class="ix-nav">${system ? button('services', 'Container services') + button('startup', 'Startup order') : select('scope', scopes, scope, 'Network or firewall target') + button(network ? 'firewall' : 'network', network ? 'Firewall rules' : 'Network adapters')}<span class="ix-spacer"></span><small data-time role="status"></small>${button('refresh', 'Refresh')}</div>
 <div data-summary></div><section class="card ix-main"><div class="ix-nav">${network ? '' : '<h2>' + (system ? 'Node services' : 'Rule order') + '</h2>'}<span class="ix-count"></span><span class="ix-spacer"></span><label class="filter">${i('Search', 15)}<input type="search" placeholder="${network ? 'Name, address or bridge' : system ? 'Service or description' : 'Port, address or comment'}" aria-label="Filter report"></label>${select('status', filters, '', 'Filter status')}</div><div data-grid></div></section><div data-after></div></section>`;
  const root = el.querySelector('.ix'),
    valid = () => root.isConnected && h.currentNode() === node && account === h.user(),
    $ = (q) => root.querySelector(q),
    summary = $('[data-summary]'),
    grid = $('[data-grid]'),
    after = $('[data-after]'),
    search = $('input'),
    status = $('[name=status]'),
    stamp = $('[data-time]');
  const stat = (k, v, detail = '', tone = '') =>
    `<div class="ix-stat"><small>${e(k)}</small><strong class="${tone}">${e(v)}</strong><small>${e(detail)}</small></div>`;
  const pill = (v, tone = '') => `<span class="ix-state ${tone}">${e(v)}</span>`;
  const two = (a, b) => `<b>${e(a)}</b><small>${e(b)}</small>`;
  const tools = (...args) => `<div class="ix-tools">${args.join('')}</div>`;
  function table(cols, rows, message) {
    return rows.length
      ? `<div class="ix-table"><table><thead><tr>${cols.map((col) => '<th>' + e(col) + '</th>').join('')}</tr></thead><tbody>${rows.map((r) => '<tr data-copy-row>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('')}</tbody></table></div>`
      : `<div class="ix-note">${e(message)}</div>`;
  }
  const addresses = network ? mountAddresses() : null;
  function mountAddresses() {
    const interfaces = $('.ix-main');
    const multiple = h.nodes?.().length > 1;
    const filters = [
      ['', 'All entries'],
      ['lxc', 'Containers'],
      ['qemu', 'VMs'],
      ['node', 'Hosts'],
      ['ipv4', 'IPv4'],
      ['ipv6', 'IPv6'],
      ['duplicate', 'Possible conflicts'],
      ['live', 'Live'],
      ['configured', 'Configured only'],
      ['unknown', 'Unknown IP'],
    ];
    interfaces.insertAdjacentHTML(
      'beforebegin',
      `
      <div class="ix-views" role="group" aria-label="Network view">
        <button type="button" data-view-ip>${i('Network', 15)} IP addresses</button>
        <button type="button" data-view-nic>${i('EthernetPort', 15)} Interfaces</button>
      </div>
      <section class="card ix-addresses" aria-label="IP addresses">
        <div class="ix-nav">
          <span class="ix-count" data-ip-count></span>
          <span class="ix-spacer"></span>
          <label class="filter">${i('Search', 15)}<input type="search" placeholder="IP, machine or bridge" aria-label="Search IP addresses"></label>
          ${select('ipFilter', filters, '', 'Filter IP addresses')}
          ${
            multiple
              ? select(
                  'ipScope',
                  [
                    [node, node],
                    ['*', 'All nodes'],
                  ],
                  node,
                  'IP address scope',
                )
              : ''
          }
        </div>
        <div class="ix-ip-meta"><small role="status"></small><button type="button" hidden></button></div>
        <div data-ip-warnings></div><div data-ip-list></div>
      </section>`,
    );
    const views = $('.ix-views'),
      panel = $('.ix-addresses'),
      ipView = $('[data-view-ip]'),
      nicView = $('[data-view-nic]'),
      find = panel.querySelector('input'),
      kind = $('[name=ipFilter]'),
      nodes = $('[name=ipScope]'),
      meta = $('.ix-ip-meta small'),
      warnings = $('[data-ip-warnings]'),
      list = $('[data-ip-list]'),
      duplicates = $('.ix-ip-meta button'),
      count = $('[data-ip-count]');
    const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const family = (r) => (!r.address ? 'unknown' : r.address.includes(':') ? 'ipv6' : 'ipv4');
    const source = (r) =>
      ({ live: 'Live', configured: 'Configured', both: 'Live + configured' })[r.source] || 'Unknown';
    let ticket = 0,
      rows = [],
      conflicts = new Set(),
      loaded = false,
      pending = false;

    function renderAddresses() {
      if (!valid() || !loaded) return;
      const query = find.value.trim().toLowerCase();
      let hits = 0;
      const cells = [];
      for (const [index, r] of rows.entries()) {
        if (scope !== 'node' && String(r.vmid) !== scope) continue;
        const conflict = conflicts.has(r);
        if (conflict) hits++;
        const type = r.type === 'node' ? 'Host' : r.type === 'lxc' ? 'LXC' : 'VM';
        const label = r.name || (r.vmid ? type + ' ' + r.vmid : r.node);
        const ip = r.address ? addressLabel(r) : '';
        const network = networkLabel(r);
        const terms = [r.node, r.vmid, type, label, ip, network, r.iface, r.status, source(r), r.reason];
        if (query && !terms.join(' ').toLowerCase().includes(query)) continue;
        if (
          kind.value &&
          ![r.type, family(r), r.source, conflict && 'duplicate', r.source === 'both' && 'live'].includes(
            kind.value,
          )
        )
          continue;
        const target = [type, r.vmid].filter(Boolean).join(' ');
        const running = ['running', 'online', 'active'].includes(r.status);
        const service = running && r.type === 'lxc' && h.canMachine?.(r.vmid, 'services');
        const name = r.vmid
          ? `<button type="button" data-ix="ipMachine" data-index="${index}" title="Open ${e(label)} details">${e(label)}</button>`
          : `<b>${e(label)}</b>`;
        const detail = [target, multiple && r.vmid && r.node, !running && r.status].filter(Boolean).join(' · ');
        const address = ip
          ? `<button type="button" class="ix-ip-copy" data-ix="ipCopy" data-index="${index}" title="Copy ${e(r.address)}"><span>${e(ip)}</span>${i('Copy', 14)}</button>`
          : '<span class="ix-ip-empty">Unknown</span>';
        cells.push([
          address + (conflict ? '<small class="bad">Possible conflict</small>' : ''),
          name + '<small>' + e(detail) + '</small>',
          two(network, r.iface || ''),
          pill(source(r), ['both', 'live'].includes(r.source) ? 'good' : '') +
            (r.reason ? '<small>' + e(r.reason) + '</small>' : ''),
          tools(
            service && isOwner(h) ? button('ipPorts', 'Ports', index, 'thin', 'Listening ports on ' + label) : '',
            service ? button('ipServices', 'Services', index, 'thin', 'Running services on ' + label) : '',
            button(
              'ipInterfaces',
              r.vmid ? 'Adapters' : 'Interfaces',
              index,
              'thin',
              'Network adapters on ' + label,
            ),
          ),
        ]);
      }
      duplicates.hidden = !hits;
      duplicates.textContent = hits + (hits === 1 ? ' possible conflict' : ' entries with possible conflicts');
      duplicates.setAttribute('aria-pressed', String(kind.value === 'duplicate'));
      count.textContent = cells.length;
      const finish = transition(list);
      list.innerHTML = table(
        ['Address', 'Machine', 'Network', 'Source', 'Actions'],
        cells,
        query || kind.value ? 'No entries match these filters.' : 'No addresses reported for this selection.',
      );
      finish?.();
    }

    async function loadAddresses(refresh = false) {
      const request = ++ticket;
      pending = true;
      meta.textContent = 'Checking configured and live addresses…';
      if (!loaded) {
        warnings.replaceChildren();
        const finish = transition(list);
        list.innerHTML = '<div class="ix-skeleton"></div>';
        finish?.();
        duplicates.hidden = true;
        count.textContent = '';
      }
      try {
        const result = await h.request('/api/addresses', { node: nodes?.value || node, refresh });
        if (!valid() || request !== ticket) return;
        if (!Array.isArray(result?.rows)) throw Error('Missing inventory.');
        rows = result.rows
          .slice()
          .sort(
            (a, b) =>
              order.compare(family(a), family(b)) ||
              order.compare(a.address, b.address) ||
              order.compare(a.name, b.name),
          );
        conflicts = addressConflicts(rows);
        loaded = true;
        const time = new Date(result.checkedAt).toLocaleTimeString();
        const unknown = rows.filter((r) => !r.address && (scope === 'node' || String(r.vmid) === scope)).length;
        const coverage = unknown ? unknown + ' unknown' : result.partial ? 'Partial inventory' : 'Proxmox only';
        meta.textContent = `Checked ${time} · ${coverage} · Unlisted addresses may be in use.`;
        warnings.innerHTML = result.warnings?.length
          ? `<details><summary>Some addresses could not be checked</summary>${result.warnings.map((w) => '<p>' + e(w) + '</p>').join('')}</details>`
          : '';
        renderAddresses();
      } catch (err) {
        if (!valid() || request !== ticket) return;
        meta.textContent = loaded ? 'Refresh failed. Showing previous results.' : 'IP addresses unavailable.';
        if (!loaded) list.replaceChildren();
        warnings.innerHTML = `<p class="bad">${e(err.message)} Use Refresh to retry.</p>`;
      } finally {
        if (ticket === request) pending = false;
      }
    }
    function viewAddresses(show) {
      const finish = (show ? panel : interfaces).hidden
        ? transition(show ? interfaces : panel, show ? panel : interfaces)
        : null;
      ipView.setAttribute('aria-pressed', String(show));
      nicView.setAttribute('aria-pressed', String(!show));
      const activeTab = show ? ipView : nicView;
      const toolbar = (show ? panel : interfaces).querySelector('.ix-nav');
      const focus = views.contains(views.ownerDocument.activeElement);
      interfaces.hidden = show;
      panel.hidden = !show;
      after.hidden = show;
      if (!toolbar.contains(views)) {
        toolbar.prepend(views);
        if (focus) activeTab.focus({ preventScroll: true });
      }
      if (show && !loaded && !pending) loadAddresses();
      finish?.();
    }
    function reset(interfacesOnly = false) {
      ++ticket;
      pending = false;
      loaded = false;
      find.value = kind.value = '';
      if (nodes) {
        nodes.value = node;
        nodes.parentElement.hidden = scope !== 'node';
      }
      viewAddresses(scope === 'node' && !interfacesOnly);
    }
    ipView.onclick = () => viewAddresses(true);
    nicView.onclick = () => viewAddresses(false);
    find.oninput = kind.onchange = renderAddresses;
    duplicates.onclick = () => {
      kind.value = kind.value === 'duplicate' ? '' : 'duplicate';
      find.value = '';
      renderAddresses();
    };
    if (nodes)
      nodes.onchange = () => {
        loaded = false;
        loadAddresses();
      };
    reset(preferred === 'interfaces');
    return {
      reset,
      refresh() {
        if (!panel.hidden) loadAddresses(true);
        else {
          ++ticket;
          loaded = pending = false;
        }
      },
      action(key, id) {
        const r = rows[id];
        if (!r || !loaded || !valid()) return;
        if (key === 'ipCopy') return copy(r.address);
        if (key === 'ipMachine') return h.openMachine(r.vmid, 'details');
        if (key === 'ipPorts') return h.openMachine(r.vmid, 'ports');
        if (key === 'ipServices') return h.openMachine(r.vmid, 'services');
        if (key === 'ipInterfaces') {
          if (r.node === node && (r.vmid ? String(r.vmid) : 'node') === scope) viewAddresses(false);
          else h.go('network', { node: r.node, scope: r.vmid ? String(r.vmid) : 'interfaces' });
        }
      },
    };
  }
  function ruleRestriction() {
    switch (data.readOnlyReason) {
      case 'disabled': return 'Firewall editing is off in Atlas. Choose Add rule for setup instructions.';
      case 'protected': return 'Atlas protects this machine from firewall changes. Choose another target.';
      case 'template': return 'Templates are read only. Choose a VM or container.';
      case 'locked': return 'Proxmox has locked this machine. Refresh after the operation finishes.';
      default: return 'This target is read only. Refresh to check access.';
    }
  }
  function ruleHelp() {
    const details = data.readOnlyReason === 'disabled'
      ? `<p>Firewall editing is off for this Atlas installation. The setting applies to all nodes.</p>
         <p>Set <code>ENABLE_FIREWALL_ADMIN=1</code> in the Atlas configuration.</p>
         <ul>
           <li>Native LXC &mdash; run <code>bash setup.sh --features</code> from the updated source folder inside Atlas and choose Firewall changes. You can also edit <code>/etc/atlas.env</code> and restart <code>atlas.service</code>.</li>
           <li>Docker Compose &mdash; edit <code>.env</code> and recreate the Atlas service.</li>
           <li>Manual install &mdash; update the environment and restart the Atlas process.</li>
         </ul>
         ${featureShortcut(h)}
         <p>Sign back in as an Atlas owner. Proxmox permissions still apply. New rules start disabled.</p>`
      : `<p>${e(ruleRestriction())}</p>`;
    dialog('Add rule · Read only', `<div class="ix-target">${e(title())}</div>${details}`);
  }
  const summarize = () => {
    const { units, links, rules, options, adapters, writable, changes, dns } = data;
    const m = machine();
    let stats = '',
      acts = '',
      note = '',
      rest = '';
    if (system) {
      const running = units.filter((r) => r.state === 'running').length,
        failed = units.filter((r) => r['active-state'] === 'failed').length;
      stats =
        stat('Running', running, 'of ' + units.length + ' services', 'good') +
        stat('Inactive', units.length - running - failed, 'Includes unused services') +
        stat('Failed', failed, 'Check the service log', failed ? 'bad' : '') +
        stat('Start at boot', units.filter((r) => r['unit-state'] === 'enabled').length, 'Enabled units');
      acts =
        button('tasks', 'Task history') +
        button('errors', 'Error logs') +
        (h.canHostShell?.(node) ? button('shell', 'Host Shell') : '');
      note = h.config?.()?.serviceAdminEnabled === false
        ? 'Service actions are turned off in Atlas. Logs are still available.'
        : 'Start and restart appear only for supported services in an eligible state. Management, cluster and access services allow logs only.';
    } else if (network) {
      stats =
        stat('Active links', links.filter((r) => on(r.active)).length + ' / ' + links.length, node, 'good') +
        stat('Active bridges', data.bridges.length, data.bridges.join(', ') || 'None') +
        stat('Gateway', links.find((r) => r.gateway)?.gateway || '—', 'IPv4') +
        stat(
          'DNS',
          dns?.dns1 || '—',
          [dns?.dns2, dns?.dns3, dns?.search].filter(Boolean).join(' · ') || 'Node resolver',
        );
      if (m) {
        note = 'Adapter changes can interrupt access to this machine.';
        acts = button('details', 'Machine details') + button('node', 'View node');
      } else if (writable && !changes) acts = button('bridge', 'New isolated bridge', '', 'primary');
      if (changes) note = 'The node has pending network changes. Review them before applying in Proxmox.';
      if (changes)
        rest = `<details class="card ix-diff"><summary>Pending node changes</summary><pre>${e(changes)}</pre></details>`;
      if (!m && !changes) note = 'Select a machine for details or choose Adapters to review its network.';
    } else {
      stats =
        stat('Datacenter', state(data.dc), 'Cluster firewall') +
        (scope === 'cluster'
          ? stat('Scope', 'All nodes', 'Datacenter rules')
          : stat('Node', state(data.host), node)) +
        stat(
          'Enabled rules',
          rules.filter((r) => on(r.enable)).length + ' / ' + rules.length,
          'First match takes priority',
        ) +
        stat(
          'In / Out',
          (options.policy_in || 'Default') + ' / ' + (options.policy_out || 'Default'),
          m ? 'Machine policy' : 'Policy',
        );
      if (m)
        note =
          'Machine firewall · ' +
          state(options.enable) +
          '   /   ' +
          (adapters.map((a) => a.key + ' · ' + state(a.firewall)).join('   /   ') || 'No network adapters');
      else
        note =
          scope === 'cluster'
            ? 'These rules affect the datacenter. New rules start disabled.'
            : 'Select a machine to see its firewall policy and which adapters have the firewall enabled.';
      if (scope !== 'cluster') acts += button('fwLog', 'Firewall log');
      if (writable && m) acts += button('policy', 'Edit policy');
      if (writable) acts += button('create', 'Add rule', '', 'primary');
      else if (isOwner(h)) {
        const reason = e(ruleRestriction());
        acts += `<button type="button" class="thin" data-ix="create" aria-haspopup="dialog"
          title="${reason}" aria-label="Add rule">${i('LockKeyhole', 14)}Add rule</button>`;
        note += '   ·   ' + ruleRestriction();
      }
    }
    if (network && !writable) {
      const reason = {
        disabled: 'Network changes are turned off in Atlas.',
        settings: 'Editing adapters also requires Machine settings to be enabled in Atlas.',
        protected: 'Atlas protects this machine from network changes.',
        template: 'Templates have read-only network settings.',
        locked: 'Proxmox has locked this machine. Refresh after the operation finishes.',
      }[data.readOnlyReason];
      note = (reason || 'This target is read only. Refresh to check access.') + (changes ? ' ' + note : '');
    }
    summary.innerHTML = `<div class="ix-stats">${stats}</div><div class="ix-nav ix-info"><small>${e(note)}</small>${tools(acts)}</div>${rest}`;
    after.innerHTML = '';
    if (network && m && links.length)
      after.innerHTML = `<details class="card ix-diff"><summary>Node interfaces · ${e(node)}</summary>${hostTable(links)}</details>`;
  };
  function hostTable(ls) {
    return table(
      ['Interface', 'Status', 'Address', 'Ports / parent', 'MTU', 'Boot', ''],
      ls.map((r) => [
        two(
          r.iface,
          [r.type, on(r.bridge_vlan_aware) ? 'VLAN aware' : '', r.comments].filter(Boolean).join(' · '),
        ),
        pill(on(r.active) ? 'Active' : 'Inactive', on(r.active) ? 'good' : ''),
        two(r.cidr || r.address || r.method || '—', r.cidr6 || r.gateway || ''),
        e(r.bridge_ports || r.slaves || r['vlan-raw-device'] || '—'),
        e(r.mtu || 'Auto'),
        state(r.autostart),
        tools(
          button('inspect', 'Details', data.links.indexOf(r)),
          r.cidr || r.address ? button('copy', 'Copy IP', data.links.indexOf(r)) : '',
        ),
      ]),
      'No matching node interfaces.',
    );
  }
  function draw() {
    if (!valid() || !data) return;
    const finish = transition(grid);
    const q = search.value.trim().toLowerCase(),
      f = status.value;
    const rows = (system ? data.units : network ? (machine() ? data.adapters : data.links) : data.rules).filter(
      (r) => {
        const match = !q || Object.values(r).join(' ').toLowerCase().includes(q);
        if (!match || !f) return match;
        if (system)
          return f === 'failed'
            ? r['active-state'] === 'failed'
            : f === 'inactive'
              ? r.state !== 'running' && r['active-state'] !== 'failed'
              : r.state === 'running';
        if (firewall) return ['in', 'out'].includes(f) ? r.type === f : on(r.enable) === (f === 'enabled');
        if (f === 'bridge') return ['bridge', 'OVSBridge'].includes(r.type);
        return (machine() ? !r.down : on(r.active)) === (f === 'up');
      },
    );
    $('.ix-main .ix-count').textContent = rows.length;
    if (network && !machine()) {
      grid.innerHTML = hostTable(rows);
    } else if (network)
      grid.innerHTML = table(
        ['Adapter', 'Bridge', 'VLAN', 'Address', 'NIC firewall', ''],
        rows.map((r) => [
          two(r.key, [r.name || r.model, r.down ? 'Disconnected' : ''].filter(Boolean).join(' · ')),
          e(r.bridge || '—'),
          e(r.tag || 'Untagged'),
          two(r.ip || r.ip6 || '—', r.mac || ''),
          pill(state(r.firewall), r.firewall ? 'good' : ''),
          tools(button('nic', 'Details', r.key), data.writable ? button('adapter', 'Edit', r.key) : ''),
        ]),
        'No matching adapters.',
      );
    if (system)
      grid.innerHTML = table(
        ['Service', 'Status', 'At boot', 'Actions'],
        rows.map((r) => [
          two(r.service, r.desc || r.name),
          pill(
            r['active-state'] || r.state,
            r.state === 'running' ? 'good' : r['active-state'] === 'failed' ? 'bad' : '',
          ),
          e(r['unit-state'] || '—'),
          tools(
            button('serviceLog', 'Log', r.service),
            ...r.actions.map((a) => button(a, a === 'restart' ? 'Restart' : 'Start', r.service)),
          ),
        ]),
        'No matching services.',
      );
    if (firewall)
      grid.innerHTML = table(
        ['#', 'Direction', 'Action', 'From → To', 'Protocol / port', 'Actions'],
        rows.map((r) => {
          const id = r.pos;
          return [
            e(id + 1),
            two(r.type.toUpperCase(), r.iface || ''),
            pill(r.action, on(r.enable) ? (r.action === 'ACCEPT' ? 'good' : 'bad') : '') +
              '<small>' +
              (on(r.enable) ? 'Enabled' : 'Disabled') +
              '</small>',
            two((r.source || 'Any') + ' → ' + (r.dest || 'Any'), r.comment || ''),
            two(
              r.macro || r.proto || 'Any',
              [r.sport ? 'From ' + r.sport : '', r.dport ? 'To ' + r.dport : ''].filter(Boolean).join(' · '),
            ),
            tools(
              button('rule', 'Details', id),
              data.writable ? button('toggle', on(r.enable) ? 'Disable' : 'Enable', id) : '',
              data.writable && r.simple ? button('edit', 'Edit', id) : '',
            ),
          ];
        }),
        'No matching rules. Check your filters or choose a different scope.',
      );
    finish?.();
  }
  async function load() {
    if (!valid()) return;
    const ticket = ++requestId,
      m = machine(),
      type = m?.type || scope;
    if (network) {
      status.options[0].textContent = m ? 'All adapters' : 'All interfaces';
      status.querySelector('[value="bridge"]').disabled = !!m;
    }
    base = { node, view, type, ...(m ? { vmid: m.vmid } : {}) };
    stamp.textContent = 'Checking…';
    const old = data;
    data = null;
    if (!old) {
      $('.ix-main .ix-count').textContent = '';
      if (network) summary.innerHTML = '<div class="ix-standin" aria-hidden="true"></div>';
      grid.innerHTML = '<div class="ix-skeleton"></div>';
    }
    $('[data-ix="refresh"]').disabled = true;
    try {
      const result = await h.request('/api/infrastructure', base);
      if (!valid() || ticket !== requestId) return;
      data = result;
      const finish = transition(summary);
      summarize();
      finish?.();
      draw();
      stamp.textContent = 'Updated ' + new Date().toLocaleTimeString();
    } catch (err) {
      if (!valid() || ticket !== requestId) return;
      summary.replaceChildren();
      after.replaceChildren();
      $('.ix-main .ix-count').textContent = '';
      stamp.textContent = 'Unavailable';
      grid.innerHTML = `<p class="ix-note bad">${e(err.message)}</p>`;
    } finally {
      if (valid() && ticket === requestId) $('[data-ix="refresh"]').disabled = false;
    }
  }
  function dialog(title, body) {
    modal(e(title), `<div class="ix-dialog">${body}</div>`, 'ix-modal');
    const d = overlay.querySelector('.ix-dialog');
    d.targetScope = base;
    d.addEventListener('click', handle);
    return d;
  }
  function validDialog(d) {
    return valid() && overlay.open && overlay.contains(d) && d.targetScope === base;
  }
  const options = ['ACCEPT', 'DROP', 'REJECT'];
  const input = (name, value = '', ph = '') =>
    `<input name="${name}" value="${e(value)}" maxlength="200" autocomplete="off" placeholder="${e(ph)}">`;
  const field = (label, control) => `<label>${e(label)}${control}</label>`;
  const toggle = (name, label, checked) =>
    `<label class="ix-check"><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}> ${e(label)}</label>`;
  const errorBlock = '<p role="alert"></p>';
  async function review(change, previous) {
    const d = previous || dialog('Review change', '<p>Checking configuration…</p>' + errorBlock);
    const submit = d.querySelector('[type=submit]');
    if (submit) submit.disabled = true;
    try {
      const plan = await h.request('/api/infrastructure', { ...base, revision: data.revision, change });
      if (!validDialog(d)) return;
      const panel = dialog(
        plan.title,
        `<div class="ix-target">${e(plan.label)}</div><ul>${plan.details.map((x) => '<li>' + e(x) + '</li>').join('')}</ul><p class="ix-warning">${e(plan.warning)}</p><form>${field('Type ' + plan.confirmation + ' to confirm', input('confirmation'))}${errorBlock}<button class="primary" disabled type="submit">Confirm change</button></form>`,
      );
      const form = panel.querySelector('form'),
        ok = form.querySelector('button');
      form.oninput = () => (ok.disabled = form.elements.confirmation.value !== plan.confirmation);
      form.onsubmit = async (ev) => {
        ev.preventDefault();
        if (ok.disabled || !validDialog(panel)) return;
        ok.disabled = true;
        form.oninput = null;
        try {
          const result = await h.request('/api/infrastructure', {
            view: 'apply',
            token: plan.token,
            confirmation: form.elements.confirmation.value,
          });
          if (validDialog(panel)) overlay.close();
          if (valid()) {
            h.toast(result.task ? 'Task submitted · Check task history' : 'Change saved');
            addresses?.refresh();
            load();
          }
        } catch (err) {
          if (validDialog(panel))
            panel.querySelector('[role=alert]').textContent = err.message + ' Refresh and review again.';
        }
      };
      form.elements.confirmation.focus();
    } catch (err) {
      if (validDialog(d)) {
        d.querySelector('[role=alert]').textContent = err.message;
        if (submit) submit.disabled = false;
      }
    }
  }
  function edit(kind, id) {
    let controls = '',
      make;
    if (kind === 'bridge') {
      controls = field('Bridge name', input('iface', '', 'vmbr2')) + toggle('vlan', 'VLAN aware', false);
      make = (v) => ({ kind, iface: v.iface, vlan: !!v.vlan });
    } else if (kind === 'adapter') {
      const n = data.adapters.find((a) => a.key === id);
      controls =
        field(
          'Active bridge',
          select('bridge', [['', 'Choose a bridge'], ...data.bridges], n.bridge, 'Active bridge'),
        ) +
        field('VLAN tag', input('tag', n.tag, 'Untagged')) +
        toggle('firewall', 'Filter this adapter through the firewall', n.firewall);
      make = (v) => ({ kind, key: id, bridge: v.bridge, tag: v.tag, firewall: !!v.firewall });
    } else if (kind === 'policy') {
      const p = data.options,
        policies = [['', 'Leave unchanged'], ...options];
      controls =
        toggle('enable', 'Enable machine firewall', on(p.enable)) +
        field('Inbound policy', select('policy_in', policies, '', 'Inbound policy')) +
        field('Outbound policy', select('policy_out', policies, '', 'Outbound policy'));
      make = (v) => ({ kind, ...v, enable: !!v.enable });
    } else {
      const r = kind === 'edit' ? data.rules.find((a) => a.pos === Number(id)) : {};
      controls =
        field(
          'Direction',
          select(
            'type',
            [
              ['in', 'Inbound'],
              ['out', 'Outbound'],
            ],
            r.type,
            'Direction',
          ),
        ) +
        field('Action', select('action', options, r.action, 'Action')) +
        field('Protocol', select('proto', [['', 'Any'], 'tcp', 'udp'], r.proto, 'Protocol')) +
        field('Interface', input('iface', r.iface, 'Any')) +
        field('Source', input('source', r.source, 'Any IP or CIDR')) +
        field('Source ports', input('sport', r.sport, 'Any')) +
        field('Destination', input('dest', r.dest, 'Any IP or CIDR')) +
        field('Destination ports', input('dport', r.dport, '443 or 8000:8010')) +
        field('Comment', input('comment', r.comment));
      make = (v) => ({ kind, rule: v, ...(kind === 'edit' ? { pos: Number(id) } : {}) });
    }
    const d = dialog(
      {
        create: 'Add disabled rule',
        edit: 'Edit rule',
        bridge: 'New isolated bridge',
        adapter: 'Edit ' + id,
        policy: 'Machine policy',
      }[kind],
      `<div class="ix-target">${e(title())}</div><form><div class="ix-fields">${controls}</div>${errorBlock}<button type="submit" class="primary">Review changes</button></form>`,
    );
    d.querySelector('form').onsubmit = (ev) => {
      ev.preventDefault();
      if (validDialog(d)) review(make(Object.fromEntries(new FormData(ev.target))), d);
    };
  }
  async function logs(service) {
    const d = dialog(
      service || 'Firewall log',
      '<small>' + e(title()) + '</small><pre>Loading entries…</pre>' + button('copyLog', 'Copy log') + errorBlock,
    );
    try {
      const out = await h.request('/api/infrastructure', {
        ...base,
        view: service ? 'serviceLog' : 'firewallLog',
        service: service || undefined,
      });
      if (validDialog(d)) d.querySelector('pre').textContent = out.lines.join('\n') || 'No recent entries.';
    } catch (err) {
      if (validDialog(d)) d.querySelector('pre').textContent = err.message;
    }
  }
  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      h.toast('Copied');
    } catch {
      h.toast('Clipboard access unavailable');
    }
  }
  function handle(ev) {
    const b = ev.target.closest('[data-ix]');
    if (!b || !valid() || b.disabled) return;
    const d = b.closest('.ix-dialog');
    if (d && !validDialog(d)) return;
    const key = b.dataset.ix,
      id = b.dataset.index;
    if (key === 'refresh') {
      addresses?.refresh();
      return load();
    }
    if (key.startsWith('ip')) return addresses?.action(key, id);
    if (['services', 'startup', 'firewall', 'network', 'tasks', 'errors'].includes(key))
      return h.go(key, { node, scope: scope === 'cluster' ? 'node' : scope });
    if (key === 'shell') return h.hostShell(node);
    if (!data) return;
    if (key === 'copyLog') return copy(overlay.querySelector('pre').textContent);
    if (key === 'node') return h.go(view, { node });
    if (key === 'details') return h.openMachine(machine().vmid, 'details');
    if (key === 'serviceLog' || key === 'fwLog') return logs(id);
    if (firewall && key === 'create' && !data.writable) return ruleHelp();
    if (['create', 'edit', 'adapter', 'policy', 'bridge'].includes(key)) return edit(key, id);
    if (['restart', 'start'].includes(key)) return review({ kind: key, service: id });
    if (['up', 'down', 'toggle', 'remove'].includes(key)) return review({ kind: key, pos: Number(id) });
    if (key === 'copy') return copy((data.links[id].cidr || data.links[id].address).split('/')[0]);
    const rule = key === 'rule';
    const r = rule
      ? data.rules.find((a) => a.pos === Number(id))
      : key === 'nic'
        ? data.adapters.find((a) => a.key === id)
        : data.links[id];
    if (!r) return;
    const acts =
      rule && data.writable
        ? tools(
            id > 0 ? button('up', 'Move up', id) : '',
            Number(id) < data.rules.length - 1 ? button('down', 'Move down', id) : '',
            button('remove', 'Delete rule', id),
          )
        : '';
    dialog(
      (rule ? 'Rule ' + (Number(id) + 1) : r.key || r.iface) + ' · ' + title(),
      h.facts(
        Object.entries(r)
          .filter(([k]) => !['simple', 'pos'].includes(k))
          .map(([k, v]) => [e(k.replaceAll('_', ' ')), typeof v === 'boolean' ? state(v) : v]),
      ) +
        acts +
        errorBlock,
    );
  }
  search.oninput = draw;
  status.onchange = draw;
  if (!system)
    $('[name=scope]').onchange = (ev) => {
      if (!valid()) return;
      scope = ev.target.value;
      h.setInfrastructureFocus?.(scope);
      summary.replaceChildren();
      after.replaceChildren();
      data = null;
      search.value = '';
      status.value = '';
      addresses?.reset();
      load();
    };
  root.onclick = handle;
  // Bind only within this dialog. A previous page must never handle the next dialog.
  await load();
}
