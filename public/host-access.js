import { ask } from './dialogs.js';

const writes = new WeakMap();
const modes = { off: 'Off', login: 'Linux login', sudo: 'Sudo', owner: 'Owner' };
const switches = {
  shell: [
    'Allow Proxmox node shells',
    'Requires Proxmox shell permission. Applies to all users, including root, independently of SSH.',
  ],
  enabled: [
    'Allow named host logins',
    'Use each approved Linux account for host files, folder sizes and package checks.',
  ],
  sudo: [
    'Allow sudo when needed',
    'Run approved container operations through the host helper. Turning this off pauses owner privileges too.',
  ],
};
const roleHint = {
  off: 'No host login through Atlas',
  login: 'Uses this account’s Linux permissions',
  sudo: 'Adds approved container commands',
  owner: 'Adds administrator files and Atlas management',
};
const effective = (mode, state) => (!state.enabled || mode === 'off' ? 'off' : state.sudo ? mode : 'login');

export async function showHostAccess(h, back) {
  const { modal, overlay, i, esc, request, user } = h;
  const allowed = () => user() === 'root@pam' && h.config().hostPolicyEnabled === true;
  if (!allowed()) return;
  modal(
    'Host access',
    `<section class="fp ha">
   <div class="ha-options"></div>
   <div class="fp-controls">
     <label class="filter">${i('Search', 16)}<input type="search" autocomplete="off" placeholder="Find a Linux account" aria-label="Find a Linux account"></label>
     <button class="ib" type="button" data-ha-reload aria-label="Reload host access" title="Reload host access">${i('RefreshCw', 16)}</button>
   </div>
   <div class="fp-list" role="list" aria-label="Linux accounts"></div>
   <p>These controls apply to Atlas. They leave Linux accounts, sudo rules and Proxmox roles unchanged. Only root@pam can change these settings.</p>
   <div class="ha-actions"><span class="fp-status" role="status"></span><button type="button" class="primary" data-ha-save disabled>Save changes</button></div>
  </section>`,
    'fp-dialog ha-dialog',
    `<button type="button" class="textbtn" data-ha-back>${i('ArrowLeft', 15)}Preferences</button>`,
  );
  overlay.scrollTop = 0;
  const root = overlay.querySelector('.ha');
  const $ = (selector) => root.querySelector(selector);
  const current = () => allowed() && overlay.open && overlay.contains(root);
  const status = $('.fp-status'),
    save = $('[data-ha-save]'),
    reload = $('[data-ha-reload]'),
    filter = $('input[type=search]'),
    list = $('.fp-list'),
    backButton = overlay.querySelector('[data-ha-back]');
  let state,
    busy = false,
    stale = false;
  const changes = () => {
    const next = { revision: state.revision, confirm: true, rows: [] };
    const summary = [],
      affected = [];
    let elevated = false;
    for (const [key, [label]] of Object.entries(switches)) {
      next[key] = $('[name="' + key + '"]').checked;
      if (state[key] !== next[key]) summary.push(label + ' · ' + (next[key] ? 'On' : 'Off'));
    }
    for (const [index, row] of state.rows.entries()) {
      const mode = list.children[index].querySelector('select').value;
      next.rows.push({ userid: row.userid, mode });
      const before = effective(row.mode, state),
        after = effective(mode, next);
      if (before !== after) affected.push(row.userid);
      if (after === 'owner' && before !== 'owner') elevated = true;
      if (row.mode !== mode) summary.push(row.userid + ' · ' + modes[row.mode] + ' → ' + modes[mode]);
      const hint = list.children[index].querySelector('small');
      hint.textContent =
        after === mode
          ? roleHint[mode]
          : modes[mode] + ' paused · ' + (after === 'off' ? 'Host login disabled' : modes[after] + ' active');
    }
    return { next, summary, affected, elevated };
  };
  function sync(message = '') {
    reload.disabled = backButton.disabled = busy;
    filter.disabled = busy || !state || stale;
    root.querySelectorAll('input[role=switch], select').forEach((el) => (el.disabled = busy || stale));
    if (!state || stale) {
      save.disabled = true;
      return;
    }
    const { next, summary } = changes();
    const shell = $('[name=shell]');
    shell.disabled = busy || state.shellAllowed === false;
    shell.closest('label').classList.toggle('ha-muted', state.shellAllowed === false);
    if (state.shellAllowed === false)
      shell.closest('label').querySelector('small').textContent =
        'Node shells are disabled in the installation settings.';
    const sudo = $('[name=sudo]');
    sudo.disabled = busy || stale || !next.enabled;
    sudo.closest('label').classList.toggle('ha-muted', !next.enabled);
    save.disabled = busy || !summary.length;
    status.classList.remove('fp-error');
    status.textContent =
      message ||
      (summary.length
        ? summary.length + ' pending ' + (summary.length === 1 ? 'change' : 'changes')
        : 'Up to date');
  }
  function search() {
    if (!state) return;
    const query = filter.value.trim().toLowerCase();
    for (const [index, row] of state.rows.entries())
      list.children[index].hidden = !row.userid.toLowerCase().includes(query);
    const empty = $('.ha-empty');
    if (empty) empty.remove();
    if (!list.querySelector('.fp-row:not([hidden])')) {
      const el = document.createElement('div');
      el.className = 'ha-empty fp-status';
      el.textContent = query ? 'No matching accounts.' : 'No additional Linux accounts available.';
      list.append(el);
    }
  }
  function render(data) {
    state = data;
    stale = false;
    $('.ha-options').innerHTML = Object.entries(switches)
      .map(
        ([key, [label, desc]]) =>
          `<label class="ha-toggle"><span><strong>${label}</strong><small>${desc}</small></span>
        <input type="checkbox" role="switch" aria-label="${label}" name="${key}" ${state[key] ? 'checked' : ''}></label>`,
      )
      .join('');
    list.innerHTML = state.rows
      .map((row) => {
        const options = Object.entries(modes)
          .filter(([mode]) => mode !== 'owner' || row.canOwn || row.mode === mode)
          .map(
            ([mode, name]) =>
              `<option value="${mode}" ${mode === row.mode ? 'selected' : ''} ${mode === 'owner' && !row.canOwn ? 'disabled' : ''}>${name}</option>`,
          )
          .join('');
        return `<div class="fp-row" role="listitem">
       <div class="fp-name"><strong>${esc(row.userid)}</strong><small></small></div>
       <div class="select"><select aria-label="Host access for ${esc(row.userid)}">${options}</select>${i('ChevronDown', 15)}</div>
      </div>`;
      })
      .join('');
    search();
  }
  function failure(e) {
    stale = true;
    status.classList.add('fp-error');
    status.textContent = e.message + ' Reload host access before trying again.';
  }
  async function load() {
    if (busy || !current()) return;
    busy = true;
    sync('Loading…');
    status.textContent = 'Loading…';
    try {
      if (writes.has(h)) await writes.get(h).catch(() => {});
      if (!current()) return;
      const data = await request('/api/host-access', {});
      if (current()) render(data);
    } catch (e) {
      if (current()) failure(e);
    } finally {
      busy = false;
      if (current()) sync();
    }
  }
  async function submit() {
    if (!current() || busy || stale || !state) return;
    const { next, summary, affected, elevated } = changes();
    if (!summary.length) return;
    busy = true;
    sync('Review changes');
    let message = '';
    try {
      const accepted = await ask(
        [
          ...summary,
          ...(affected.length
            ? [
                'Access changes will sign out the affected accounts, including ' +
                  affected.slice(0, 5).join(', ') +
                  (affected.length > 5 ? ' and ' + (affected.length - 5) + ' more' : '') +
                  '.',
              ]
            : []),
          ...(elevated
            ? [
                'Owners can use administrator file access where the host allows it. Treat these accounts as fully trusted.',
              ]
            : []),
        ].join('\n\n'),
        { title: 'Change host access?', confirmLabel: 'Apply changes', danger: true },
      );
      if (!accepted || !current()) return;
      sync('Saving…');
      const write = request('/api/host-access', next);
      writes.set(h, write);
      const data = await write;
      if (!allowed()) return;
      h.config().nodeShellEnabled = data.shell;
      h.hostPolicyChanged?.(data);
      if (!current()) return;
      render(data);
      message = 'Host access saved';
    } catch (e) {
      if (current()) failure(e);
    } finally {
      writes.delete(h);
      busy = false;
      if (current()) sync(message);
    }
  }
  root.onchange = () => {
    if (current() && !busy && !stale) sync();
  };
  filter.oninput = search;
  backButton.onclick = () => {
    if (current() && !busy) back();
  };
  reload.onclick = load;
  save.onclick = submit;
  await load();
}
