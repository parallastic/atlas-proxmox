// One scoped, on-demand request per view. Drop responses for previous scopes.

const on = (v) => v === true || v === 1 || v === '1';
const state = (v) => (v == null ? 'Default' : on(v) ? 'On' : 'Off');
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
 <div data-summary></div><section class="card ix-main"><div class="ix-nav"><h2>${network ? 'Interfaces' : system ? 'Node services' : 'Rule order'}</h2><span class="ix-count"></span><span class="ix-spacer"></span><label class="filter">${i('Search', 15)}<input type="search" placeholder="${network ? 'Name, address or bridge' : system ? 'Service or description' : 'Port, address or comment'}" aria-label="Filter report"></label>${select('status', filters, '', 'Filter status')}</div><div data-grid></div></section><div data-after></div></section>`;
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
      note = 'For management, cluster and access services, you can only view logs.';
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
      if (!m && !changes) note = 'Select a container or VM to see its network adapters.';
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
    }
    if (!system && !writable) note += '   ·   Changes locked for this target.';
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
    $('.ix-count').textContent = rows.length;
    if (network && !machine()) {
      grid.innerHTML = hostTable(rows);
      return;
    }
    if (network)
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
      $('.ix-count').textContent = '';
      grid.innerHTML = '<div class="ix-skeleton"></div>';
    }
    $('[data-ix="refresh"]').disabled = true;
    try {
      const result = await h.request('/api/infrastructure', base);
      if (!valid() || ticket !== requestId) return;
      data = result;
      summarize();
      draw();
      stamp.textContent = 'Updated ' + new Date().toLocaleTimeString();
    } catch (err) {
      if (!valid() || ticket !== requestId) return;
      summary.replaceChildren();
      after.replaceChildren();
      $('.ix-count').textContent = '';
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
    if (key === 'refresh') return load();
    if (['services', 'startup', 'firewall', 'network', 'tasks', 'errors'].includes(key))
      return h.go(key, { node, scope: scope === 'cluster' ? 'node' : scope });
    if (key === 'shell') return h.hostShell(node);
    if (!data) return;
    if (key === 'copyLog') return copy(overlay.querySelector('pre').textContent);
    if (key === 'node') return h.go(view, { node });
    if (key === 'details') return h.openMachine(machine().vmid, 'details');
    if (key === 'serviceLog' || key === 'fwLog') return logs(id);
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
      load();
    };
  root.onclick = handle;
  // Bind only within this dialog. A previous page must never handle the next dialog.
  await load();
}
