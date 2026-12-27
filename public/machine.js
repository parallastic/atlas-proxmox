import { ask } from './dialogs.js';

const editors = new WeakMap();
const currentEditor = (overlay) => editors.get(overlay?.querySelector('.machine-settings'));

export function machineDirty(overlay) {
  return !!currentEditor(overlay)?.dirty();
}

export function machineBusy(overlay) {
  return !!currentEditor(overlay)?.busy;
}

export async function canLeaveMachine(overlay) {
  const editor = currentEditor(overlay);
  if (!editor) return true;
  if (editor.busy) return false;
  if (!editor.dirty()) return true;
  return (
    (await ask('Discard your unsaved machine settings?', { confirmLabel: 'Discard changes' })) &&
    editor === currentEditor(overlay) &&
    !editor.busy
  );
}

function sample(g, bytes) {
  const values = g.machineSettings || {
    name: g.name,
    cores: g.maxcpu,
    memory: g.maxmem / 1048576,
    onboot: g.status === 'running',
    startupOrder: { 103: 1, 113: 2, 110: 2, 100: 3, 104: 3 }[g.vmid] ?? null,
    startupDelay: g.vmid === 103 ? 15 : null,
    shutdownTimeout: [110, 113].includes(g.vmid) ? 90 : null,
    tags: g.tags || '',
    description: 'Managed in the demo lab. Check service health before maintenance.',
    ...(g.type === 'qemu' ? { sockets: 1, balloon: null } : { swap: 512, cpulimit: 0 }),
  };
  return {
    values,
    editable: Object.keys(values),
    devices: [
      { label: g.type === 'qemu' ? 'scsi0' : 'rootfs', value: 'local-lvm · ' + bytes(g.maxdisk) },
      { label: 'net0', value: 'vmbr0' },
    ],
  };
}

const labels = {
  name: 'Name',
  onboot: 'Start at boot',
  startupOrder: 'Start order',
  startupDelay: 'Startup delay',
  shutdownTimeout: 'Shutdown timeout',
  cores: 'CPU cores',
  sockets: 'Sockets',
  cpulimit: 'CPU limit',
  memory: 'Memory',
  balloon: 'Balloon minimum',
  swap: 'Swap',
  tags: 'Tags',
  description: 'Description',
};
const units = new Set(['memory', 'balloon', 'swap']);
const bootFields = new Set(['startupOrder', 'startupDelay', 'shutdownTimeout']);
const unit = (key) => (units.has(key) ? 'MiB' : key === 'startupDelay' || key === 'shutdownTimeout' ? 's' : '');
function display(key, value) {
  if (key === 'onboot') return value ? 'On' : 'Off';
  if (value == null && bootFields.has(key)) return key === 'startupOrder' ? 'Last' : 'Default';
  if (value == null) return key === 'balloon' ? 'Automatic' : key === 'cores' ? 'Unlimited' : 'Managed in Proxmox';
  if (value === 0 && key === 'cpulimit') return 'Unlimited';
  if (value === 0 && key === 'balloon') return 'Disabled';
  if (key === 'description' && value) return JSON.stringify(value);
  return (value === '' ? 'Empty' : String(value)) + (unit(key) ? ' ' + unit(key) : '');
}

function validate(key, value, vm) {
  if (key === 'name') {
    if (
      !value ||
      value.length > 253 ||
      value.split('.').some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))
    )
      return 'Use a hostname with letters, numbers and hyphens. Each part must be 1–63 characters.';
  } else if (key === 'tags') {
    if (value.length > 4096) return 'Use at most 4,096 characters for tags.';
    const tags = value ? value.split(';') : [];
    if (tags.some((tag) => !/^[a-z\d_][a-z\d_.+-]*$/i.test(tag)))
      return 'Use letters, numbers, dots, hyphens, plus signs and underscores in tags.';
    if (new Set(tags).size !== tags.length) return 'Remove repeated tags.';
  } else if (key === 'description') {
    if (value.length > 8000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))
      return 'Use plain text up to 8,000 characters.';
  } else if (bootFields.has(key)) {
    if (value !== null && (!Number.isSafeInteger(value) || value < 0 || value > 2147483647))
      return labels[key] + ' must be a whole number from 0 to 2,147,483,647 or blank.';
  } else if (key !== 'onboot') {
    if (value === null && (key === 'balloon' || (!vm && key === 'cores'))) return;
    const min = key === 'memory' ? 16 : ['cores', 'sockets'].includes(key) ? 1 : 0;
    if (!Number.isFinite(value) || value < min || (key !== 'cpulimit' && !Number.isSafeInteger(value)))
      return labels[key] + ' must be ' + (key !== 'cpulimit' ? 'a whole number of ' : '') + min + ' or more.';
    if (units.has(key) && value > 2147483647) return labels[key] + ' cannot exceed 2,147,483,647 MiB.';
    if (!units.has(key) && value > 8192) return labels[key] + ' cannot exceed 8,192.';
  }
}

export async function editMachine(g, helpers) {
  const { i, esc, bytes, request, target, user, demo, overlay, modal, toast, refresh, showGuest } = helpers;
  const vm = g.type === 'qemu',
    who = user(),
    identity = (vm ? 'VM ' : 'LXC ') + g.vmid + ' · ' + g.node;
  modal(
    'Machine settings',
    `<form class="machine-settings" novalidate autocomplete="off"><p role="status">Reading configuration…</p></form>`,
    'drawer machine-drawer',
    `<button type="button" class="textbtn" data-machine-back>${i('ArrowLeft', 15)}Details</button>`,
  );
  overlay.scrollTop = 0;
  const form = overlay.querySelector('.machine-settings'),
    back = overlay.querySelector('[data-machine-back]');
  const valid = () => overlay.open && overlay.contains(form) && who === user();
  const details = async () => {
    if (!valid() || !(await canLeaveMachine(overlay)) || !valid()) return;
    editors.delete(form);
    await showGuest(g, true);
    overlay.scrollTop = 0;
  };
  back.onclick = details;
  form.onsubmit = (e) => e.preventDefault();
  let data;
  try {
    data = demo ? sample(g, bytes) : await request('/api/machine/get', target(g));
  } catch (e) {
    if (!valid()) return;
    form.innerHTML = `<p role="alert">${esc(e.message)}</p><button class="thin" type="button">Try again</button>`;
    form.querySelector('button').onclick = () => editMachine(g, helpers);
    return;
  }
  if (!valid()) return;
  const { values, editable, devices = [], digest } = data;
  const limited = (key) =>
    !vm &&
    data.protected &&
    ['cores', 'memory', 'swap'].includes(key) &&
    data.increaseOnly?.includes(key) &&
    editable.includes(key) &&
    Number.isFinite(values[key]);
  const allowed = (key) =>
    editable.includes(key) && (!data.protected || ['name', 'description', 'tags'].includes(key) || limited(key));
  const control = (key, attrs = '') => {
    const locked = allowed(key) ? '' : 'disabled';
    const text = ['name', 'tags'].includes(key);
    const field =
      key === 'description'
        ? `<textarea rows="3" name="${key}" ${locked} placeholder="Add a note about this machine"></textarea>`
        : `<input type="${text ? 'text' : 'number'}" name="${key}" ${locked} ${attrs} ${text ? 'spellcheck="false" autocapitalize="off"' : 'step="' + (key === 'cpulimit' ? 'any' : '1') + '"'}>`;
    return `<label class="ms-field"><span>${labels[key]}${locked ? i('LockKeyhole', 12) : ''}</span>
      <span class="ms-input">${field}${unit(key) ? '<span>' + unit(key) + '</span>' : ''}</span></label>`;
  };
  const hint = data.protected
    ? editable.some(limited)
      ? 'Protected container. You can increase resources and edit the name, tags and description.'
      : 'Protected machine. Only the name, tags and description can be changed here.'
    : !editable.length
      ? 'You have read-only access to these settings.'
      : !allowed('memory')
        ? 'Use Proxmox to change advanced memory settings.'
        : demo
          ? 'Demo changes stay in this tab.'
          : '';
  form.innerHTML = `
    <div class="ms-identity"><span class="type ${g.type}">${i(vm ? 'Monitor' : 'Box', 19)}</span>
      <div><strong>${esc(g.name || identity)}</strong><small>${esc(identity)}</small></div>
      <span class="status ${g.status === 'running' ? 'ok' : ''}"><b></b>${esc(g.status)}</span>
    </div>
    ${hint ? `<div class="ms-hint">${i(data.protected ? 'ShieldCheck' : 'Info', 16)}${esc(hint)}</div>` : ''}
    <fieldset>
      <section>
        ${control('name', 'required')}
      </section>
      <section>
        <div class="ms-heading">${i('Cpu', 17)}<h3>Resources</h3><small data-summary></small></div>
        <div class="ms-grid">
          ${control('cores', vm ? 'min="1" max="8192"' : 'min="1" max="8192" placeholder="Unlimited"')}
          ${vm ? control('sockets', 'min="1" max="8192"') : control('cpulimit', 'min="0" max="8192"')}
          ${control('memory', 'min="16"')}
          ${vm ? control('balloon', 'min="0" placeholder="Automatic"') : control('swap', 'min="0"')}
        </div>
        <small>${vm ? 'Cores apply to each socket. Leave the balloon minimum blank for automatic sizing or enter 0 to disable it.' : data.protected ? 'A CPU limit of 0 means there is no usage cap.' : 'Leave CPU cores blank to use all available cores. A CPU limit of 0 removes the usage cap.'}</small>
      </section>
      <section>
        <div class="ms-heading">${i('Power', 17)}<h3>Startup</h3><small data-boot></small></div>
        <label class="ms-boot"><input type="checkbox" name="onboot" ${allowed('onboot') ? '' : 'disabled'}>Start when the host boots ${allowed('onboot') ? '' : i('LockKeyhole', 12)}</label>
        ${
          data.startupAdvanced
            ? '<small>Proxmox manages this custom startup configuration.</small>'
            : `
          <div class="ms-grid ms-startup">
            ${control('startupOrder', 'min="0" placeholder="Last"')}
            ${control('startupDelay', 'min="0" placeholder="Default"')}
            ${control('shutdownTimeout', 'min="0" placeholder="Default"')}
          </div>
          <small>Lower numbers start first on this host. Blank orders start last. The delay is the wait before the next machine starts. Shutdown follows the reverse order.</small>`
        }
      </section>
      <section>
        ${control('tags', 'placeholder="media, services"')}
        <small>Separate tags with commas or semicolons.</small>
        ${control('description')}
      </section>
    </fieldset>
    ${
      devices.length
        ? `<details><summary>${i('HardDrive', 17)}Devices <small>${devices.length} · Read only</small>${i('ChevronDown', 16)}</summary>
      <dl>${devices.map(({ label, value }) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
      </details>`
        : ''
    }
    <div class="ms-actions">
      <div role="alert" hidden></div>
      <div class="ms-buttons"><small role="status"></small>
        ${editable.length ? '<button class="textbtn" type="button" data-reset>Reset</button><button class="primary" type="submit">Review changes</button>' : '<button class="thin" type="button" data-return>Back to details</button>'}
      </div>
    </div>`;
  const fields = Array.from(form.querySelectorAll('[name]'));
  const one = (key) => form.elements.namedItem(key);
  const alert = form.querySelector('[role=alert]'),
    status = form.querySelector('[role=status]');
  const fieldset = form.querySelector('fieldset');
  const review = form.querySelector('button[type=submit]'),
    reset = form.querySelector('[data-reset]');
  const state = { busy: false, dirty: () => fields.some(changed) };
  editors.set(form, state);
  const raw = (field) => (field.type === 'checkbox' ? field.checked : field.value);
  const original = new Map();
  for (const field of fields) {
    if (field.type === 'checkbox') field.checked = !!values[field.name];
    else field.value = values[field.name] ?? '';
    if (limited(field.name)) {
      field.min = String(values[field.name]);
      field.required = true;
      field.placeholder = '';
    }
    original.set(field, raw(field));
  }
  function changed(field) {
    return allowed(field.name) && (field.validity.badInput || raw(field) !== original.get(field));
  }
  function read(field) {
    if (field.type === 'number')
      return field.validity.badInput ? NaN : field.value === '' ? null : field.valueAsNumber;
    if (field.name === 'tags')
      return field.value
        .split(/[,;\s]+/)
        .filter(Boolean)
        .join(';');
    if (field.name === 'name') return field.value.trim();
    return raw(field);
  }
  function update() {
    alert.hidden = true;
    const edits = fields.filter(changed);
    for (const f of fields) {
      f.removeAttribute('aria-invalid');
      f.parentElement.classList.toggle('ms-changed', edits.includes(f));
    }
    const order = one('startupOrder')?.value;
    form.querySelector('[data-boot]').textContent = !one('onboot').checked
      ? 'Automatic start off'
      : data.startupAdvanced
        ? 'Custom order'
        : order
          ? 'Order ' + order
          : 'After numbered machines';
    const cores = read(one('cores')),
      memory = read(one('memory'));
    const count = vm ? cores * read(one('sockets')) : cores;
    form.querySelector('[data-summary]').textContent = [
      count > 0
        ? count + (vm ? ' vCPU' : ' core') + (count === 1 ? '' : 's')
        : !vm && count === null
          ? 'All cores'
          : '',
      memory > 0 ? bytes(memory * 1048576) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    if (review) {
      review.disabled = reset.disabled = state.busy || !edits.length;
      status.textContent = edits.length ? edits.length + (edits.length === 1 ? ' change' : ' changes') : '';
    }
  }
  function fail(message, field) {
    alert.hidden = false;
    alert.textContent = message;
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      field.focus();
    }
  }
  function lock(value) {
    state.busy = fieldset.disabled = back.disabled = value;
    update();
  }
  form.oninput = form.onchange = update;
  if (reset)
    reset.onclick = () => {
      for (const f of fields) {
        if (f.type === 'checkbox') f.checked = original.get(f);
        else f.value = original.get(f);
      }
      update();
    };
  else form.querySelector('[data-return]').onclick = details;
  update();
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!valid() || state.busy || !state.dirty()) return;
    const changes = {};
    for (const f of fields.filter(changed)) {
      const value = read(f),
        message = validate(f.name, value, vm);
      if (limited(f.name) && (value === null || value < values[f.name]))
        return fail(labels[f.name] + ' can only be increased on this protected container.', f);
      if (message) return fail(message, f);
      if (value !== values[f.name]) changes[f.name] = value;
    }
    const keys = Object.keys(changes);
    if (!keys.length) return reset?.click();
    const next = { ...values, ...changes };
    if (vm && ('balloon' in changes || 'memory' in changes) && next.balloon > next.memory)
      return fail('The balloon minimum cannot exceed memory.', one(allowed('balloon') ? 'balloon' : 'memory'));
    const resources = keys.some((k) => ['cores', 'memory', 'sockets', 'balloon', 'swap', 'cpulimit'].includes(k));
    const restart = resources && g.status === 'running';
    const guidance = demo
      ? 'Only the demo will change.'
      : restart
        ? 'Some changes may require a full stop and start. Atlas will leave this machine running.'
        : keys.some((k) => bootFields.has(k) || k === 'onboot')
          ? next.onboot
            ? 'Startup changes apply at the next host boot. Atlas will leave this machine in its current state.'
            : 'Automatic startup is off. Saving an order does not enable it.'
          : 'Atlas will leave the power state unchanged.';
    const lines = keys.map((k) => labels[k] + '  ' + display(k, values[k]) + ' → ' + display(k, changes[k]));
    lock(true);
    const proceed = await ask(
      `Apply changes to ${g.name || identity} (${identity})?\n\n${lines.join('\n')}\n\n${guidance}`,
      { title: 'Review settings', confirmLabel: 'Save changes', cancelLabel: 'Keep editing' },
    );
    if (!valid()) return;
    if (!proceed) {
      lock(false);
      review.focus();
      return;
    }
    status.textContent = 'Saving…';
    let result;
    try {
      if (demo) {
        const patch = {
          name: next.name,
          tags: next.tags,
          maxcpu: vm ? next.cores * next.sockets : (next.cores ?? g.maxcpu),
          maxmem: next.memory * 1048576,
          machineSettings: next,
        };
        helpers.updateDemoMachine?.(g.vmid, patch);
        Object.assign(g, patch);
      } else {
        result = await request('/api/machine/save', { ...target(g), digest, changes });
        if (!result?.ok) throw Error('The save was not confirmed. Check the configuration before retrying.');
      }
    } catch (error) {
      if (valid()) {
        lock(false);
        fail(error.message);
      }
      return;
    }
    if (!valid()) return;
    status.textContent = 'Saved';
    toast(
      demo
        ? 'Demo settings saved'
        : restart
          ? 'Settings saved. Some changes may need a full stop and start.'
          : 'Settings saved',
    );
    try {
      await refresh();
    } catch {
      if (valid()) toast('Settings saved. Refresh to see the current state.');
    }
    if (!valid()) return;
    const fresh = helpers
      .guests?.()
      .find((row) => row.vmid === g.vmid && row.node === g.node && row.type === g.type);
    editors.delete(form);
    await showGuest(fresh || { ...g, name: next.name, tags: next.tags }, true);
    overlay.scrollTop = 0;
  };
}
export { sample as sampleMachineSettings };
