import { disabledAttrs, setDisabled } from './page-help.js';
import { captureSize } from './motion.js';
import { wizardAddresses } from './addresses.js';
import { dnsIssue, ipv4 } from './ipv4.js';
import { ask } from './dialogs.js';
import { isOwner } from './access.js';

const drafts = new WeakMap();
const draftOf = (overlay) => drafts.get(overlay?.querySelector('.pv-form'));
export const provisionBusy = (overlay) => !!draftOf(overlay)?.busy;
export const provisionDirty = (overlay) => !!draftOf(overlay)?.dirty;

export async function canLeaveProvision(overlay) {
  const draft = draftOf(overlay);
  if (!draft) return true;
  if (draft.busy) return false;
  if (!draft.dirty) return true;
  return (
    (await ask('Discard your new machine settings?', { confirmLabel: 'Discard changes' })) &&
    draft === draftOf(overlay) &&
    !draft.busy
  );
}

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const steps = ['Source', 'Hardware', 'Network', 'Review'];
const systems = [
  ['linux', 'Linux'],
  ['windows', 'Windows'],
  ['other', 'Other'],
];
const models = [
  ['virtio', 'VirtIO'],
  ['e1000', 'Intel E1000'],
];
const firmware = [
  ['seabios', 'SeaBIOS'],
  ['ovmf', 'UEFI (OVMF)'],
];
const between = (value, low, high) => /^\d+$/.test(value) && +value >= low && +value <= high;

export function openProvision(h, { node = h.currentNode(), type = 'qemu' } = {}) {
  const { overlay, esc, i, bytes } = h;
  const account = h.user(), session = h.config();
  const signedIn = () => h.user() === account && h.config() === session;
  const draft = { dirty: false, busy: false };
  h.modal('Create machine', '<form class="pv-form" autocomplete="off" novalidate></form>', 'pv-dialog');
  const form = overlay.querySelector('.pv-form');
  const active = () => signedIn() && overlay.open && overlay.contains(form);
  const find = (selector) => form.querySelector(selector);
  const control = (name) => form.elements.namedItem(name);
  const vm = () => type === 'qemu';
  const kind = () => (vm() ? 'VM' : 'LXC');
  const online = () => h.nodes().some((n) => n.node === node && n.status === 'online');
  const touched = new Set();
  const v = { name: '', vmid: '', start: false, onboot: false };
  const addresses = wizardAddresses(h, form, active, v, () => node);
  const catalogs = new Map();
  let step = 0,
    catalog,
    loadError,
    revision = 0;
  drafts.set(form, draft);
  overlay.addEventListener(
    'close',
    () => {
      clearSecrets();
      drafts.delete(form);
    },
    { once: true },
  );

  function clearSecrets() {
    v.password = v.passwordConfirm = '';
    for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
  }

  function presets() {
    const windows = v.os === 'windows';
    const settings = {
      cores: vm() ? 2 : 1,
      memory: vm() ? (windows ? 4096 : 2048) : 512,
      disk: vm() ? (windows ? 64 : 32) : 8,
      model: windows ? 'e1000' : 'virtio',
      bios: windows ? 'ovmf' : 'seabios',
      tpm: windows,
    };
    if (catalog) {
      settings.cores = Math.min(settings.cores, catalog.maxcpu);
      settings.memory = Math.min(settings.memory, Math.floor(catalog.maxmem / MiB));
    }
    for (const [name, value] of Object.entries(settings)) if (!touched.has(name)) v[name] = value;
    if (v.bios !== 'ovmf') v.tpm = false;
    if (catalog && (!touched.has('storage') || !store())) {
      const local = catalog.storage.find(
        (s) => s.storage === 'local-lvm' && s.avail >= v.disk * GiB + diskExtra(),
      );
      const largest = catalog.storage.reduce((a, b) => (!a || b.avail > a.avail ? b : a), null);
      v.storage = (local || largest)?.storage || '';
    }
  }

  function resetType() {
    clearSecrets();
    for (const key of touched) if (!['name', 'vmid', 'start', 'onboot'].includes(key)) touched.delete(key);
    Object.assign(v, { os: 'linux', swap: 512, nesting: false, media: '', storage: '' });
    resetNetwork();
    presets();
  }

  function resetNetwork() {
    Object.assign(v, { bridge: '', vlan: '', addressMode: 'dhcp', ip: '', gateway: '', dns: '' });
  }

  const store = () => catalog.storage.find((s) => s.storage === v.storage);
  const cpuLimit = () => Math.min(catalog.maxcpu, 512);
  const memoryLimit = () => Math.floor(catalog.maxmem / MiB);
  const diskExtra = () => (vm() && v.bios === 'ovmf' ? (v.tpm ? 8 : 4) * MiB : 0);
  const diskLimit = () => Math.min(131072, Math.floor(((store()?.avail || 0) - diskExtra()) / GiB));
  const ready = () => catalog?.storage.length && catalog.media.length;
  const note = (icon, text) => `<div class="pv-note">${i(icon, 16)}<span>${esc(text)}</span></div>`;
  const nextRestriction = () => ready() ? '' : loadError || (!catalog
    ? 'Wait for the node’s installation options to load.'
    : !catalog.storage.length ? 'This node has no writable disk storage for this machine.'
    : vm() ? 'Upload an installer ISO to this node first.' : 'Upload an LXC template to this node first.');
  const action = (key, label, cls = 'thin', reason = '') =>
    `<button type="button" class="${cls}" data-pv="${key}" ${disabledAttrs(reason, esc)}>${label}</button>`;
  const field = (name, label, content) =>
    `<div class="pv-field"><label for="pv-${name}">${label}</label>${content}</div>`;
  const input = (name, label, attrs = '') =>
    field(name, label, `<input id="pv-${name}" name="${name}" value="${esc(v[name])}" ${attrs}>`);
  const number = (name, label, low, high, placeholder = '') =>
    input(
      name,
      label,
      `type="number" inputmode="numeric" min="${low}" max="${high}" placeholder="${placeholder}"`,
    );
  const select = (name, label, options, value = v[name]) =>
    field(
      name,
      label,
      `<div class="select"><select id="pv-${name}" name="${name}" aria-label="${label}">
      ${options.map(([key, text, disabled]) => `<option value="${esc(key)}" ${key === value ? 'selected' : ''} ${disabled ? 'disabled' : ''}>${esc(text)}</option>`).join('')}
    </select>${i('ChevronDown', 14)}</div>`,
    );
  const check = (name, label, reason = '') =>
    `<label class="pv-check"><input type="checkbox" name="${name}" ${v[name] ? 'checked' : ''} ${disabledAttrs(reason, esc)}>${label}</label>`;
  const password = (name, label) =>
    field(
      name,
      label,
      `<input id="pv-${name}" name="${name}" type="password" minlength="8" maxlength="128" autocomplete="new-password">`,
    );

  function source() {
    const typeButton = (key, icon, title, text) =>
      `<button type="button" data-pv="${key}" aria-pressed="${type === key}">${i(icon, 23)}
        <span>${title}<small>${text}</small></span>${i('CircleCheck', 16)}</button>`;
    const nodes = h
      .nodes()
      .map((n) => [n.node, n.node + (n.status === 'online' ? '' : ' · Offline'), n.status !== 'online']);
    if (!nodes.some(([name]) => name === node)) nodes.unshift([node, 'Choose a node', true]);
    return `<div class="pv-types" role="group" aria-label="Machine type">
        ${typeButton('qemu', 'Monitor', 'Virtual machine', 'Install from an ISO')}
        ${typeButton('lxc', 'Box', 'Linux container', 'Unprivileged LXC')}
      </div>
      <div class="pv-identity">
        ${select('node', 'Node', nodes, node)}
        ${number('vmid', kind() + ' ID', 100, 999999999, 'ID')}
        ${input('name', vm() ? 'Name' : 'Hostname', 'placeholder="web-01" maxlength="253" spellcheck="false" autocapitalize="none"')}
      </div>
      <div class="pv-catalog" aria-live="polite">${sources()}</div>`;
  }

  function sources() {
    const reload = action('reload', i('RefreshCw', 14) + ' Refresh');
    if (loadError) return `<div class="pv-unavailable">${note('CircleAlert', loadError)}${reload}</div>`;
    if (!catalog)
      return `<div class="pv-loading" role="status">${i('RefreshCw', 16)} Loading ${vm() ? 'ISO images' : 'container templates'}…</div>`;
    const warnings = (catalog.warnings || []).map((w) => note('TriangleAlert', w)).join('');
    if (!ready()) {
      const message = !catalog.storage.length
        ? `No writable ${kind()} disk storage found on ${node}.`
        : vm()
          ? `No ISO images found on ${node}. Upload an installer ISO to this node’s storage.`
          : `No LXC templates found on ${node}. Upload a container template to this node’s storage.`;
      return `<div class="pv-unavailable">${note('Inbox', message)}
        <div>${reload}${action('storage', i('Database', 15) + ' Storage')}</div></div>${warnings}`;
    }
    const media = catalog.media.map(({ volid, size }) => [
      volid,
      `${volid.split('/').pop()} · ${volid.split(':')[0]}${size ? ' · ' + bytes(size) : ''}`,
    ]);
    if (!v.media) media.unshift(['', vm() ? 'Choose an ISO image' : 'Choose a template', true]);
    return `<div class="pv-media">${select('media', vm() ? 'Installer ISO' : 'Container template', media)}
      ${action('reload', i('RefreshCw', 16) + '<span>Refresh</span>')}</div>
      ${
        vm()
          ? select('os', 'Operating system', systems)
          : note('ShieldCheck', 'Container root uses an unprivileged account on the host.')
      }
      ${warnings}`;
  }

  async function load(switching = false) {
    const id = ++revision;
    catalog = loadError = null;
    const cached = switching && catalogs.get(type);
    if (!switching && !touched.has('vmid')) v.vmid = '';
    if (!online()) loadError = 'Select an online node to continue.';
    if (switching) {
      // Keep the picker and shared inputs mounted, including keyboard focus.
      for (const button of form.querySelectorAll('.pv-types button'))
        button.setAttribute('aria-pressed', String(button.dataset.pv === type));
      find('label[for="pv-vmid"]').textContent = kind() + ' ID';
      find('label[for="pv-name"]').textContent = vm() ? 'Name' : 'Hostname';
      find('.pv-alert').hidden = true;
      for (const invalid of form.querySelectorAll('[aria-invalid]')) {
        invalid.removeAttribute('aria-invalid');
        invalid.removeAttribute('aria-describedby');
      }
      setDisabled(find('[data-pv="next"]'), nextRestriction());
      find('.pv-catalog').innerHTML = sources();
    } else render();
    if (loadError) return;
    try {
      const data =
        cached && Date.now() - cached.at < 15000 && cached.data.node === node
          ? cached.data
          : await h.request('/api/provision/options', { node, type });
      if (!active() || id !== revision) return;
      if (data.node !== node || data.type !== type) throw Error('The selected node changed. Refresh to continue.');
      if (data !== cached?.data) catalogs.set(type, { data, at: Date.now() });
      catalog = data;
      if (!touched.has('vmid')) control('vmid').value = v.vmid = data.nextId ?? '';
      if (!data.media.some((m) => m.volid === v.media))
        v.media = data.media.length === 1 ? data.media[0].volid : '';
      if (!touched.has('bridge')) v.bridge = data.bridges.includes('vmbr0') ? 'vmbr0' : data.bridges[0] || '';
      if (!data.bridges.includes(v.bridge)) v.bridge = '';
      presets();
    } catch (e) {
      if (!active() || id !== revision) return;
      catalog = null;
      loadError = e.message;
    }
    const resize = captureSize(overlay);
    find('.pv-catalog').innerHTML = sources();
    setDisabled(find('[data-pv="next"]'), nextRestriction());
    resize?.();
  }

  function hardware() {
    const { maxmem, mem, maxcpu } = catalog;
    const disks = catalog.storage.map((s) => [s.storage, `${s.storage} · ${bytes(s.avail)} free`]);
    return `<div class="pv-capacity">${i('Server', 17)}<strong>${esc(node)}</strong><span>${esc(maxcpu)} cores</span>
        <span>${mem == null ? bytes(maxmem) + ' RAM' : bytes(Math.max(0, maxmem - mem)) + ' of ' + bytes(maxmem) + ' RAM free'}</span></div>
      <div class="pv-row">
        ${number('cores', 'CPU cores', 1, cpuLimit())}
        ${number('memory', 'Memory (MiB)', vm() ? 256 : 64, memoryLimit())}
        ${vm() ? '' : number('swap', 'Swap (MiB)', 0, 1048576)}
      </div>
      <div class="pv-disks">
        ${select('storage', 'Disk storage', disks)}
        ${number('disk', vm() ? 'Disk (GiB)' : 'Root disk (GiB)', 1, diskLimit())}
      </div>
      ${
        vm()
          ? `<div class="pv-row">${select('bios', 'Firmware', firmware)}
        ${check('tpm', 'TPM 2.0', v.bios !== 'ovmf' && 'Choose OVMF (UEFI) firmware to enable TPM 2.0.')}</div>
        ${note(
          'HardDrive',
          (v.os === 'windows' ? 'SATA disk' : 'VirtIO SCSI disk') +
            (v.bios === 'ovmf' ? ' · The EFI disk uses the same storage.' : ' · Choose UEFI to enable TPM 2.0.'),
        )}`
          : `${check('nesting', 'Enable nesting')}${note('Info', 'Enable nesting to run tools like Docker inside this container.')}`
      }
      <div class="pv-memory" role="status"></div>`;
  }

  function hintMemory() {
    const high = catalog.mem != null && +v.memory * MiB > catalog.maxmem - catalog.mem;
    find('.pv-memory').innerHTML = high
      ? note('TriangleAlert', 'This exceeds the RAM currently free on the node.')
      : '';
  }

  function network() {
    const bridges = catalog.bridges.map((br) => [br, br]);
    const address = [
      ['dhcp', 'DHCP'],
      ['static', 'Static IPv4'],
    ];
    const connected = !!v.bridge;
    return `<div class="pv-network"><div class="pv-network-fields"><div class="pv-row">
        ${select('bridge', 'Network bridge', [...bridges, ['', 'No network adapter']])}
        ${connected ? number('vlan', 'VLAN tag', 1, 4094, 'Untagged') : ''}
      </div>
      ${
        !connected
          ? note('WifiOff', 'This machine will have no network connection.')
          : vm()
            ? select('model', 'Network adapter', models) +
              note(
                'Network',
                'Set the IP address inside the VM. If the installer lacks VirtIO drivers, choose Intel E1000.',
              )
            : `<div class="pv-row">
            ${select('addressMode', 'IPv4 configuration', address)}
            ${
              v.addressMode === 'static'
                ? input('dns', 'DNS server (optional)', 'placeholder="Proxmox default" spellcheck="false"')
                : ''
            }
          </div>
          ${
            v.addressMode === 'static'
              ? `<div class="pv-row">
            ${input('ip', 'IPv4 address / prefix', 'placeholder="192.0.2.10/24" spellcheck="false" aria-describedby="pv-conflict"')}
            ${input('gateway', 'Gateway (optional)', 'placeholder="192.0.2.1" spellcheck="false"')}
          </div><div class="pv-ip-advice">
          <div data-pv-conflict id="pv-conflict" role="status" hidden></div>
          <button type="button" class="textbtn" data-pv="suggest-ip" hidden></button></div>`
              : ''
          }`
      }
      ${
        vm()
          ? ''
          : `<div class="pv-row">
        ${password('password', 'Root password')}${password('passwordConfirm', 'Confirm password')}
      </div><small>Use 8–128 characters for the container’s root account.</small>`
      }
      <div class="pv-boot">
        ${check('start', 'Start after creation', !h.config().powerEnabled && 'Power controls are turned off in Atlas.')}
        ${check('onboot', 'Start at node boot')}
      </div>
      ${!h.config().powerEnabled ? note('Info', 'Power controls are disabled in Atlas.') : ''}
      </div>${connected ? addresses.view() : ''}</div>`;
  }

  function review() {
    const label = (pairs, key) => pairs.find(([id]) => id === key)?.[1];
    const section = (index, icon, rows) => `<section>
      <div class="pv-heading">${i(icon, 16)}${steps[index]}${action('step-' + index, 'Edit', 'textbtn')}</div>
      <dl>${rows.map(([a, b]) => `<dt>${a}</dt><dd>${esc(b)}</dd>`).join('')}</dl></section>`;
    const system = vm() ? label(systems, v.os) : 'Unprivileged LXC';
    const net = !v.bridge
      ? 'No network adapter'
      : [
          v.bridge,
          v.vlan ? 'VLAN ' + v.vlan : 'Untagged',
          vm() ? label(models, v.model) : v.addressMode === 'dhcp' ? 'DHCP' : v.ip,
          !vm() && v.addressMode === 'static' && v.gateway ? 'via ' + v.gateway : '',
        ]
          .filter(Boolean)
          .join(' · ');
    return `<div class="pv-review">
      ${section(0, vm() ? 'Monitor' : 'Box', [
        ['Machine', `${v.name} · ${kind()} ${v.vmid} · ${system}`],
        ['Node', node],
        [vm() ? 'ISO' : 'Template', v.media],
      ])}
      ${section(1, 'Cpu', [
        [
          'CPU & RAM',
          `${v.cores} ${+v.cores === 1 ? 'core' : 'cores'} · ${v.memory} MiB` +
            (vm() ? '' : ` · ${v.swap} MiB swap`),
        ],
        [
          'Disk',
          `${v.disk} GiB on ${v.storage}` + (vm() ? (v.os === 'windows' ? ' · SATA' : ' · VirtIO SCSI') : ''),
        ],
        vm()
          ? ['Firmware', label(firmware, v.bios) + (v.tpm ? ' · TPM 2.0' : '')]
          : ['Nesting', v.nesting ? 'Enabled' : 'Disabled'],
      ])}
      ${section(2, 'Network', [
        ['Adapter', net],
        ...(!vm() && v.bridge && v.addressMode === 'static' ? [['DNS server', v.dns || 'Proxmox default']] : []),
        [
          'Startup',
          (v.start ? 'Start immediately' : 'Leave stopped') +
            (v.onboot ? ' · Start at node boot' : ' · Manual boot'),
        ],
      ])}
    </div>${vm() ? note('Info', 'Open the VM console after startup to install the operating system.') : '<div data-pv-conflict role="status" hidden></div>'}`;
  }

  function problem(page) {
    if (page === 0) {
      if (!online()) return ['node', 'Select an online node.'];
      if (!ready()) return ['node', 'Refresh this node’s storage and installation media.'];
      if (!between(v.vmid, 100, 999999999)) return ['vmid', 'Enter a machine ID from 100 to 999999999.'];
      if (h.guests().some((g) => +g.vmid === +v.vmid))
        return ['vmid', 'That ID is already in use in this cluster.'];
      if (h.config().protectedIds?.includes(+v.vmid))
        return ['vmid', 'That ID is protected. Choose a different ID.'];
      if (
        !v.name ||
        v.name.length > 253 ||
        v.name.split('.').some((p) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(p))
      )
        return [
          'name',
          'Use letters, digits and hyphens. Each part of the name must start and end with a letter or digit.',
        ];
      if (!catalog.media.some((m) => m.volid === v.media))
        return ['media', vm() ? 'Choose an installer ISO.' : 'Choose a container template.'];
    }
    if (page === 1) {
      const low = vm() ? 256 : 64;
      if (!between(v.cores, 1, cpuLimit())) return ['cores', `Choose 1 to ${cpuLimit()} CPU cores.`];
      if (!between(v.memory, low, memoryLimit()))
        return ['memory', `Enter ${low} to ${memoryLimit()} MiB for memory.`];
      if (!vm() && !between(v.swap, 0, 1048576)) return ['swap', 'Enter 0 to 1048576 MiB for swap.'];
      if (!store() || diskLimit() < 1) return ['storage', 'Choose storage with enough free space for a disk.'];
      if (!between(v.disk, 1, diskLimit()))
        return ['disk', `Enter a whole disk size from 1 to ${diskLimit()} GiB.`];
    }
    if (page === 2) {
      if (v.bridge && !catalog.bridges.includes(v.bridge)) return ['bridge', 'Choose a network bridge.'];
      if (v.bridge && v.vlan && !between(v.vlan, 1, 4094))
        return ['vlan', 'Enter a VLAN tag from 1 to 4094 or leave it empty.'];
      if (v.start && !h.config().powerEnabled)
        return ['start', 'Power controls are disabled. Clear Start after creation.'];
      if (vm()) return;
      if (v.bridge && v.addressMode === 'static') {
        const [ip, prefix, extra] = v.ip.split('/');
        if (!ipv4(ip) || !between(prefix, 0, 32) || String(+prefix) !== prefix || extra !== undefined)
          return ['ip', 'Include an IPv4 address and prefix, such as 192.0.2.10/24.'];
        if (v.gateway && !ipv4(v.gateway)) return ['gateway', 'Enter an IPv4 gateway or leave it empty.'];
        const issue = dnsIssue(v.dns, v.ip);
        if (issue) return ['dns', issue];
      }
      if (
        !v.password.trim() ||
        v.password.length < 8 ||
        v.password.length > 128 ||
        /[\x00-\x1f\x7f\ud800-\udfff]/u.test(v.password)
      )
        return ['password', 'Use 8–128 characters without control characters.'];
      if (v.password !== v.passwordConfirm) return ['passwordConfirm', 'The passwords do not match.'];
    }
  }

  function render(focus = '') {
    const resize = form.firstElementChild ? captureSize(overlay) : null;
    if (step === 2 && !h.config().powerEnabled) v.start = false;
    const last = step === steps.length - 1;
    const stage = [source, hardware, network, review][step]();
    form.innerHTML = `<div class="pv-steps" aria-label="Creation steps">
      ${steps
        .map(
          (
            title,
            index,
          ) => `<button type="button" data-pv="step-${index}" ${index === step ? 'aria-current="step"' : ''} ${disabledAttrs(index === step ? 'You are on this step.' : index > step && 'Complete the earlier steps first.', esc)}>
        <span>${index < step ? i('Check', 14) : index + 1}</span>${title}</button>`,
        )
        .join('')}
      </div>
      <div class="pv-stage" role="group" aria-label="${steps[step]}" tabindex="-1">${stage}</div>
      <div class="pv-alert" role="alert" id="pv-alert" hidden></div>
      <div class="pv-actions">
        ${step ? action('back', i('ArrowLeft', 15) + ' Back', 'textbtn') : ''}
        <button type="button" class="thin" data-action="close">Cancel</button>
        ${
          last
            ? action('create', i('Plus', 16) + ' Create ' + kind(), 'primary')
            : action('next', (step === 2 ? 'Review ' : 'Next ') + i('ArrowRight', 15), 'primary', nextRestriction())
        }
      </div>`;
    if (step === 1) hintMemory();
    if (step === 2 && !vm()) {
      control('password').value = v.password;
      control('passwordConfirm').value = v.passwordConfirm;
    }
    if (step === 2 && v.bridge) addresses.load();
    if (step === 3) addresses.paint();
    if (focus) control(focus)?.focus({ preventScroll: true });
    resize?.();
  }

  function move(page) {
    step = page;
    render();
    overlay.scrollTop = 0;
    find('.pv-stage').focus({ preventScroll: true });
  }

  function validate() {
    for (let index = 0; index <= Math.min(step, 2); index++) {
      const error = problem(index);
      if (!error) continue;
      if (index !== step) move(index);
      const [name, message] = error;
      const field = control(name);
      const alert = find('.pv-alert');
      alert.hidden = false;
      alert.textContent = message;
      field?.setAttribute('aria-invalid', 'true');
      field?.setAttribute('aria-describedby', 'pv-alert');
      field?.focus();
      return false;
    }
    return true;
  }

  function payload() {
    const vmid = +v.vmid;
    const common = {
      type,
      node,
      vmid,
      name: v.name,
      cores: +v.cores,
      memory: +v.memory,
      disk: +v.disk,
      storage: v.storage,
      media: v.media,
      bridge: v.bridge,
      vlan: v.bridge && v.vlan ? +v.vlan : null,
      onboot: v.onboot,
      start: v.start,
      confirm: `${type}:${node}:${vmid}`,
    };
    if (vm()) return { ...common, os: v.os, bios: v.bios, model: v.model, tpm: v.tpm };
    const hasAddress = v.bridge && v.addressMode === 'static';
    return {
      ...common,
      swap: +v.swap,
      nesting: v.nesting,
      password: v.password,
      ip: hasAddress ? v.ip : v.bridge ? 'dhcp' : '',
      gateway: hasAddress ? v.gateway : '',
      ...(hasAddress && v.dns ? { dns: v.dns } : {}),
    };
  }

  function result(icon, title, text, actions = '') {
    const resize = captureSize(overlay);
    form.innerHTML = `<div class="pv-result pv-${icon}" role="status">
      ${i(icon, 34)}<h3>${esc(title)}</h3>
      <strong>${esc(v.name)} · ${kind()} ${esc(v.vmid)} · ${esc(node)}</strong>
      <p>${esc(text)}</p></div>
      ${actions && `<div class="pv-actions">${actions}</div>`}`;
    overlay.scrollTop = 0;
    resize?.();
  }

  const tasks = action('tasks', i('History', 15) + ' Task history');
  const close = '<button type="button" class="thin" data-action="close">Close</button>';
  const complete = key => h.provisionComplete(node, +v.vmid, key, type, v.start);
  const canSetup = () => !vm() && isOwner(h) && h.setupNode &&
    !session.protectedIds?.includes(+v.vmid) && !session.consoleBlockedIds?.includes(+v.vmid);
  let task;
  // Once Proxmox accepts the request, follow the task for this sign-in even
  // after the wizard closes. Only the original dialog may display its result.
  async function poll(attempt = 0) {
    if (!signedIn() || !task) return;
    if (!attempt && active())
      result(
        'RefreshCw',
        'Creating ' + kind(),
        'Proxmox will keep working if you close this window.',
        tasks + close,
      );
    try {
      const status = await h.request('/api/provision/status', { node, upid: task.upid });
      if (!signedIn()) return;
      if (status.status === 'running' && attempt < 180) {
        setTimeout(() => poll(attempt + 1), Math.min(5000, 1250 * (attempt + 1)));
        return;
      }
      if (status.status !== 'stopped' || !status.exitstatus)
        throw Error('Check Task history for progress or check the status again.');
      if (status.exitstatus !== 'OK') {
        if (!active()) return h.toast(kind() + ' ' + v.vmid + ' creation failed. Check Task history.');
        result(
          'TriangleAlert',
          'Task ended with an error',
          status.exitstatus + ' Check Task history and the machine list before trying again.',
          tasks + close,
        );
        return;
      }
      if (active()) result(
        'CircleCheck',
        kind() + ' created',
        vm()
          ? 'Use the console to finish installing the operating system.'
          : (v.start ? '' : 'Start the container before browsing its files. ') +
            'Select it in File explorer to check file access.',
        close +
          (canSetup() ? action('setup', 'Set up file access') : '') +
          action('details', 'View details', v.start && h.config().consoleEnabled ? 'thin' : 'primary') +
          (v.start && h.config().consoleEnabled
            ? action('console', i('SquareTerminal', 16) + ' Open console', 'primary')
            : ''),
      );
    } catch (e) {
      if (signedIn() && !active()) h.toast('Check Task history for ' + kind() + ' ' + v.vmid + '.');
      if (active())
        result(
          'TriangleAlert',
          'Waiting for confirmation',
          e.message,
          tasks + action('check', 'Check status', 'primary'),
        );
      return;
    }
    complete('refresh');
  }

  async function create() {
    if (step !== 3 || draft.busy || task || !validate()) return;
    draft.busy = true;
    const x = overlay.querySelector('.modalhead [data-action="close"]');
    if (x) x.disabled = true;
    result('RefreshCw', 'Submitting to Proxmox', 'Waiting for the node to accept this task…');
    try {
      const pending = h.request('/api/provision/create', payload());
      clearSecrets();
      task = await pending;
      if (!signedIn()) return;
      if (!task?.upid || task.node !== node || task.type !== type || +task.vmid !== +v.vmid)
        throw Error('Check Task history to see whether the machine was created.');
      draft.dirty = false;
      poll();
    } catch (e) {
      if (!active()) return;
      const rejected = [400, 403, 409].includes(e.status);
      draft.dirty = rejected;
      result(
        'TriangleAlert',
        rejected ? 'Check your settings' : 'Creation could not be confirmed',
        e.message +
          (!rejected && !/task history/i.test(e.message) ? ' Check Task history before trying again.' : ''),
        rejected ? close + action('edit', 'Edit settings', 'primary') : tasks + close,
      );
    } finally {
      clearSecrets();
      draft.busy = false;
      if (x) x.disabled = false;
    }
  }

  function changed(event) {
    const el = event.target;
    if (draft.busy || !active()) return;
    if (el.matches('[data-pv-addresses] input')) {
      addresses.search(el.value);
      return;
    }
    if (!el.name) return;
    const key = el.name;
    const value = el.type === 'checkbox' ? el.checked : el.value;
    if (el.tagName === 'SELECT' && event.type !== 'change') return;
    if (el.tagName !== 'SELECT' && event.type === 'change' && value === v[key]) return;
    if (key !== 'node') draft.dirty = true;
    touched.add(key);
    find('.pv-alert').hidden = true;
    for (const invalid of form.querySelectorAll('[aria-invalid]')) {
      invalid.removeAttribute('aria-invalid');
      invalid.removeAttribute('aria-describedby');
    }
    if (key === 'node') {
      node = value;
      catalogs.clear();
      addresses.reset();
      clearSecrets();
      v.storage = v.media = '';
      resetNetwork();
      touched.delete('bridge');
      touched.delete('storage');
      load();
      return;
    }
    v[key] = value;
    if (key === 'os') presets();
    if (key === 'bridge') addresses.reset();
    if (['vlan', 'ip', 'gateway'].includes(key)) addresses.paint();
    if (key === 'memory') hintMemory();
    if (key === 'bios' && v.bios !== 'ovmf') v.tpm = false;
    if (['storage', 'bios', 'bridge', 'addressMode'].includes(key)) render(key);
  }

  form.oninput = form.onchange = changed;
  form.onsubmit = (event) => event.preventDefault();
  form.onkeydown = (event) => {
    if (event.key === 'Enter' && event.target.tagName === 'INPUT' && !event.isComposing) {
      event.preventDefault();
      if (!event.target.closest('[data-pv-addresses]')) find('[data-pv="next"]')?.click();
    }
  };
  form.onclick = async (event) => {
    const key = event.target.closest('[data-pv]')?.dataset.pv;
    if (!key || !active() || draft.busy) return;
    if (key === 'qemu' || key === 'lxc') {
      if (type === key) return;
      type = key;
      addresses.reset();
      resetType();
      load(true);
    } else if (key === 'refresh-addresses') {
      addresses.load(true);
    } else if (key === 'suggest-ip') {
      const field = control('ip'),
        suggestion = find('[data-pv="suggest-ip"]').dataset.candidate;
      if (!field || !suggestion) return;
      field.value = suggestion;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.focus();
      field.select();
    } else if (key === 'reload' || key === 'edit') {
      step = 0;
      load();
    } else if (key === 'next' && step < 3 && validate()) move(step + 1);
    else if (key === 'back' && step > 0) move(step - 1);
    else if (key.startsWith('step-') && +key.slice(5) < step) move(+key.slice(5));
    else if (key === 'create') create();
    else if (key === 'check') poll();
    else if (['tasks', 'storage', 'console', 'details', 'setup'].includes(key)) {
      if (key === 'setup' && !canSetup()) return;
      if (!(await canLeaveProvision(overlay)) || !active()) return;
      overlay.close();
      if (key === 'tasks' || key === 'storage') h.go(key, { node });
      else complete(key);
    }
  };

  resetType();
  load();
  if (globalThis.matchMedia?.('(pointer: fine)').matches) control('name').focus({ preventScroll: true });
}
