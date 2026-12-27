import { randomUUID, createHash } from 'node:crypto';
import { isOwner } from './authority.mjs';

const pick = (row, list) =>
  Object.fromEntries(
    list
      .split(' ')
      .filter((k) => ['number', 'boolean', 'string'].includes(typeof row?.[k]))
      .map((k) => [k, row[k]]),
  );
const revision = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const links =
  'iface type active autostart cidr cidr6 address netmask method method6 mtu gateway gateway6 slaves bridge_ports bridge_vlan_aware vlan-id vlan-raw-device comments';
const ruleProps = 'pos type action iface proto dport sport dest source macro comment log enable icmp-type';
const editable = 'type action proto source dest sport dport iface comment'.split(' ');
const serviceNames = new Set([
  'chrony',
  'cron',
  'postfix',
  'pvescheduler',
  'pvestatd',
  'pve-notify-worker',
  'spiceproxy',
  'ksmtuned',
]);
const choices = (r) =>
  serviceNames.has(r.service)
    ? r.state === 'running'
      ? ['restart']
      : r['active-state'] === 'inactive' || r['active-state'] === 'failed'
        ? ['start']
        : []
    : [];
const flag = (v) => v === true || v === 1 || v === '1';
const fields = (s) => Object.fromEntries(s.split(',').map((v) => v.split('=')));
const nicList = (cfg) =>
  Object.keys(cfg)
    .filter((k) => /^net\d+$/.test(k) && typeof cfg[k] === 'string')
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((key) => {
      const t = fields(cfg[key]);
      return {
        key,
        ...pick(t, 'bridge tag ip ip6 mtu rate name trunks'),
        model: t.name ? 'veth' : cfg[key].split('=')[0],
        mac: t.hwaddr || /^[a-zA-Z0-9_-]+=([0-9A-Fa-f:]{17})(?:,|$)/.exec(cfg[key])?.[1],
        firewall: flag(t.firewall),
        down: flag(t.link_down),
      };
    });
const simple = (r) =>
  ['in', 'out'].includes(r.type) &&
  ['ACCEPT', 'DROP', 'REJECT'].includes(r.action) &&
  ['', 'tcp', 'udp'].includes(r.proto || '') &&
  !r.macro &&
  !r['icmp-type'];
const pretty = (r) =>
  [
    r.type,
    r.action,
    r.proto,
    r.source || 'any',
    r.sport || '',
    '→',
    r.dest || 'any',
    r.dport || '',
    r.iface,
    r.macro,
    r.comment,
  ]
    .filter(Boolean)
    .join(' ');
const bridgeTypes = new Set(['bridge', 'OVSBridge']);
export function createInfrastructure({ check, only, guestPath, pve, isActive, config }) {
  const plans = new WeakMap(),
    writing = new Set();
  function active(s) {
    check(isActive(s), 401, 'Sign in again.');
    check(isOwner(s), 403, 'Atlas owner access required.');
  }
  async function build(s, b, review) {
    const { node, type, vmid, view, change: c } = b;
    const host = guestPath({ node, type: 'node' }, true),
      machine = ['lxc', 'qemu'].includes(type);
    check(machine || (['node', 'cluster'].includes(type) && vmid === undefined));
    const base = machine ? guestPath({ node, type, vmid }) : type === 'cluster' ? '/cluster' : host;
    const label = machine
      ? node + ' / ' + (type === 'qemu' ? 'VM' : 'LXC') + ' ' + vmid
      : type === 'cluster'
        ? 'Datacenter'
        : node;
    const protectedMachine = machine && config.protectedIds.includes(Number(vmid));
    const get = (path) => pve(path, s);
    const optional = async (path) => {
      try {
        return await get(path);
      } catch (e) {
        if (e.status === 401) throw e;
        return null;
      }
    };
    function plan(title, details, warning, path, form, method = 'PUT', guard = null) {
      check(review, 400);
      return {
        title,
        label,
        details,
        warning,
        path,
        form,
        method,
        guard,
        confirmation: machine ? 'APPLY ' + vmid : type === 'cluster' ? 'APPLY DATACENTER' : 'APPLY ' + node,
      };
    }
    function fresh(value) {
      check(value === b.revision, 409, 'Configuration changed. Refresh before making another change.');
    }
    function digest(v) {
      check(
        typeof v === 'string' && /^[a-f0-9]{32,128}$/i.test(v),
        409,
        'Proxmox did not supply a configuration digest. Refresh and retry.',
      );
      return v;
    }
    if (view === 'system' || view === 'serviceLog') {
      check(type === 'node');
      const list = await get(host + '/services');
      check(Array.isArray(list), 502);
      const units = list.map((r) => ({
        ...pick(r, 'service name state active-state unit-state desc'),
        actions: config.serviceAdminEnabled ? choices(r) : [],
      }));
      if (view === 'serviceLog') {
        check(!review && units.some((v) => v.service === b.service) && /^[\w.-]+$/.test(b.service));
        return logs(await get(host + '/syslog?limit=120&service=' + encodeURIComponent(b.service)));
      }
      if (!review) return { units };
      check(config.serviceAdminEnabled, 403);
      only(c, ['kind', 'service']);
      const unit = units.find((v) => v.service === c.service);
      check(unit?.actions.includes(c.kind), 409, 'Service state changed or action unavailable.');
      return plan(
        c.kind === 'start' ? 'Start service' : 'Restart service',
        [unit.service + ' · ' + unit.state, unit.desc || unit.name],
        'This can briefly interrupt jobs using this service.',
        host + '/services/' + unit.service + '/' + c.kind,
        {},
        'POST',
        unit.state,
      );
    }
    if (view === 'network') {
      check(type !== 'cluster');
      const [net, cfg, dns] = await Promise.all([
        pve(host + '/network', s, undefined, 'GET', true),
        machine ? get(base + '/config') : null,
        review ? null : optional(host + '/dns'),
      ]);
      check(Array.isArray(net?.links) && (!machine || cfg), 502, 'Network configuration unavailable.');
      const ports = net.links.map((r) => pick(r, links)),
        bridges = ports.filter((r) => bridgeTypes.has(r.type) && flag(r.active)).map((r) => r.iface);
      const rev = revision([ports.map((r) => [r.iface, r.type, flag(r.active)]), net.changes, cfg?.digest]);
      const readOnlyReason = protectedMachine ? 'protected'
        : cfg?.template ? 'template'
        : cfg?.lock ? 'locked'
        : !config.networkAdminEnabled ? 'disabled'
        : machine && !config.machineSettingsEnabled ? 'settings'
        : null;
      const writable = readOnlyReason === null;
      if (!review)
        return {
          links: ports,
          changes: net.changes?.slice(0, 16384),
          dns: dns && pick(dns, 'dns1 dns2 dns3 search'),
          adapters: cfg ? nicList(cfg) : [],
          bridges,
          writable,
          readOnlyReason,
          revision: rev,
        };
      check(writable, 403, 'Network changes are locked for this target.');
      fresh(rev);
      if (!machine) {
        only(c, ['kind', 'iface', 'vlan']);
        check(
          c.kind === 'bridge' &&
            typeof c.iface === 'string' &&
            /^vmbr[0-9]{1,4}$/.test(c.iface) &&
            typeof c.vlan === 'boolean',
        );
        check(
          !ports.some((r) => r.iface === c.iface) && !net.changes,
          409,
          'Resolve pending changes or choose an unused bridge name.',
        );
        return plan(
          'Stage isolated bridge',
          [
            c.iface + ' · no physical uplink',
            c.vlan ? 'VLAN aware' : 'Untagged',
            'Automatic startup enabled',
          ],
          'This stages a Linux bridge. Review pending changes in Proxmox before applying or rebooting the node.',
          host + '/network',
          { iface: c.iface, type: 'bridge', bridge_vlan_aware: +c.vlan, autostart: 1 },
          'POST',
          rev,
        );
      }
      only(c, ['kind', 'key', 'bridge', 'tag', 'firewall']);
      check(
        c.kind === 'adapter' &&
          typeof c.key === 'string' &&
          /^net\d+$/.test(c.key) &&
          typeof cfg[c.key] === 'string',
      );
      check(
        typeof c.bridge === 'string' && bridges.includes(c.bridge) && typeof c.firewall === 'boolean',
        400,
        'Choose an active bridge.',
      );
      check(
        typeof c.tag === 'string' &&
          (c.tag === '' || (/^[1-9]\d{0,3}$/.test(c.tag) && Number(c.tag) <= 4094)),
        400,
        'VLAN must be blank or 1–4094.',
      );
      const old = fields(cfg[c.key]),
        next = cfg[c.key].split(',').filter((v) => !/^(bridge|tag|firewall)=/.test(v));
      next.push('bridge=' + c.bridge, 'firewall=' + Number(c.firewall));
      if (c.tag) next.push('tag=' + c.tag);
      check(
        old.bridge !== c.bridge || (old.tag || '') !== c.tag || flag(old.firewall) !== c.firewall,
        400,
        'No changes to review.',
      );
      return plan(
        'Change ' + c.key,
        [
          'Bridge · ' + (old.bridge || 'none') + ' → ' + c.bridge,
          'VLAN · ' + (old.tag || 'untagged') + ' → ' + (c.tag || 'untagged'),
          'Firewall · ' + (flag(old.firewall) ? 'on' : 'off') + ' → ' + (c.firewall ? 'on' : 'off'),
        ],
        'The machine may lose connectivity immediately. Keep a working console available. Some changes require a machine restart.',
        base + '/config',
        { digest: digest(cfg.digest), [c.key]: next.join(',') },
      );
    }
    const fw = base + '/firewall';
    if (view === 'firewallLog') {
      check(!review && type !== 'cluster');
      return logs(await get(fw + '/log?limit=120'));
    }
    check(view === 'firewall');
    const [options, rules, dc, hostPolicy, mc] = await Promise.all([
      get(fw + '/options'),
      get(fw + '/rules'),
      type !== 'cluster' && !review ? optional('/cluster/firewall/options') : null,
      machine && !review ? optional(host + '/firewall/options') : null,
      machine ? get(base + '/config') : null,
    ]);
    check(options && Array.isArray(rules), 502);
    const rev = revision([options.digest, rules.map((r) => [r.digest, pick(r, ruleProps)]), mc?.digest]);
    // Machine restrictions take precedence because enabling editing cannot lift them.
    const readOnlyReason = protectedMachine ? 'protected'
      : mc?.template ? 'template'
      : mc?.lock ? 'locked'
      : !config.firewallAdminEnabled ? 'disabled'
      : null;
    const writable = readOnlyReason === null;
    if (!review)
      return {
        options: pick(options, 'enable policy_in policy_out policy_forward log_level_in log_level_out'),
        rules: rules.map((r) => ({ ...pick(r, ruleProps), simple: simple(r) })),
        dc: (type === 'cluster' ? options : dc)?.enable,
        host: (machine ? hostPolicy : options)?.enable,
        adapters: mc ? nicList(mc) : [],
        writable,
        readOnlyReason,
        revision: rev,
      };
    check(writable, 403, 'Firewall changes are locked for this target.');
    fresh(rev);
    const warning =
      'Active firewall changes can immediately block management access or expose a service. Keep a separate recovery console available.';
    if (c.kind === 'policy') {
      check(machine);
      only(c, ['kind', 'enable', 'policy_in', 'policy_out']);
      check(typeof c.enable === 'boolean');
      const form = { enable: +c.enable, digest: digest(options.digest) };
      for (const k of ['policy_in', 'policy_out']) {
        if (c[k]) {
          check(['ACCEPT', 'DROP', 'REJECT'].includes(c[k]));
          form[k] = c[k];
        }
      }
      return plan(
        'Change machine policy',
        [
          'Firewall · ' + (c.enable ? 'on' : 'off'),
          'Inbound · ' + (form.policy_in || 'unchanged'),
          'Outbound · ' + (form.policy_out || 'unchanged'),
        ],
        warning,
        fw + '/options',
        form,
      );
    }
    const create = c.kind === 'create',
      edit = c.kind === 'edit';
    only(c, ['kind', ...(!create ? ['pos'] : []), ...(edit || create ? ['rule'] : [])]);
    const r = rules.find((v) => v.pos === c.pos);
    if (!create) check(Number.isInteger(c.pos) && r, 409, 'Rule changed. Refresh and try again.');
    const path = fw + '/rules' + (create ? '' : '/' + c.pos);
    const form = create ? { enable: 0 } : { digest: digest(r.digest) };
    if (create || edit) {
      check(create || simple(r), 400, 'Use Proxmox for advanced rule fields.');
      check(c.rule && typeof c.rule === 'object');
      only(c.rule, editable);
      const rule = c.rule;
      check(
        ['in', 'out'].includes(rule.type) &&
          ['DROP', 'ACCEPT', 'REJECT'].includes(rule.action) &&
          ['', 'tcp', 'udp'].includes(rule.proto || ''),
      );
      check(rule.proto || (!rule.dport && !rule.sport), 400, 'Select TCP or UDP for port filters.');
      const remove = [];
      for (const key of editable) {
        const v = rule[key] ?? '';
        check(typeof v === 'string' && v.length <= 200 && !/[\x00-\x1f\x7f]/.test(v));
        if (key === 'sport' || key === 'dport')
          check(
            !v ||
              v
                .split(',')
                .every(
                  (part) =>
                    /^\d{1,5}(?::\d{1,5})?$/.test(part) &&
                    part
                      .split(':')
                      .every((x, i, p) => Number(x) >= 1 && Number(x) <= 65535 && Number(x) >= Number(p[0])),
                ),
            400,
            'Use numeric ports or ranges like 8000:8010.',
          );
        if (key === 'source' || key === 'dest')
          check(/^[a-zA-Z0-9:+.,_/-]*$/.test(v), 400, 'Check the network address or alias.');
        if (key === 'iface') check(/^[a-zA-Z0-9._-]{0,32}$/.test(v));
        if (v) form[key] = v;
        else if (!create && r[key]) remove.push(key);
      }
      if (remove.length) form.delete = remove.join(',');
      return plan(
        create ? 'Add disabled rule' : 'Edit rule ' + (c.pos + 1),
        create ? [pretty(rule)] : ['Before · ' + pretty(r), 'After · ' + pretty(rule)],
        create ? 'This adds a disabled rule at the top. Check the order before enabling it.' : warning,
        path,
        form,
        create ? 'POST' : 'PUT',
        rev,
      );
    }
    if (c.kind === 'remove')
      return plan(
        'Delete rule ' + (c.pos + 1),
        [pretty(r)],
        warning,
        path + '?digest=' + form.digest,
        {},
        'DELETE',
      );
    if (c.kind === 'toggle') form.enable = flag(r.enable) ? 0 : 1;
    else {
      check(c.kind === 'up' || c.kind === 'down');
      check(c.kind === 'up' ? c.pos > 0 : c.pos < rules.length - 1);
      form.moveto = c.pos + (c.kind === 'up' ? -1 : 2);
    }
    return plan(
      (c.kind === 'toggle' ? (form.enable ? 'Enable' : 'Disable') : 'Move ' + c.kind) +
        ' rule ' +
        (c.pos + 1),
      [pretty(r)],
      warning,
      path,
      form,
    );
  }
  function logs(rows) {
    check(Array.isArray(rows), 502, 'Log unavailable.');
    return { lines: rows.slice(-120).map((v) => String(v.t ?? '').slice(0, 4096)) };
  }
  return async (s, b) => {
    active(s);
    if (b.view === 'apply') {
      only(b, ['view', 'token', 'confirmation']);
      const slot = plans.get(s);
      check(
        slot &&
          slot.expires > Date.now() &&
          slot.token === b.token &&
          b.confirmation === slot.plan.confirmation,
        409,
        'Review expired or confirmation did not match.',
      );
      plans.delete(s);
      const lock = slot.plan.path.split('?')[0].replace(/\/rules\/\d+$/, '/rules');
      check(!writing.has(lock), 409, 'Another change is in progress.');
      writing.add(lock);
      try {
        const fresh = await build(s, slot.body, true);
        active(s);
        check(JSON.stringify(fresh) === JSON.stringify(slot.plan), 409, 'The target changed. Review again.');
        const result = await pve(fresh.path, s, fresh.form, fresh.method);
        return { ok: true, task: typeof result === 'string' && result.startsWith('UPID:') ? result : null };
      } finally {
        writing.delete(lock);
      }
    }
    only(b, ['view', 'node', 'type', 'vmid', 'revision', 'change', 'service']);
    const review = Object.hasOwn(b, 'change');
    if (review) check(b.change && typeof b.change === 'object' && !Array.isArray(b.change));
    const data = await build(s, b, review);
    active(s);
    if (!review) return data;
    const token = randomUUID(),
      expires = Date.now() + 90000;
    plans.set(s, { body: structuredClone(b), plan: data, token, expires });
    return { ...pick(data, 'title label warning confirmation'), details: data.details, token, expires };
  };
}
