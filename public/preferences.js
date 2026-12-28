import { hasHostAccess, isOwner, canUseSudo } from './access.js';
import { ask } from './dialogs.js';
import { profiles, displaySettings } from './console-tools.js';
import { choices, defaults, displayAmount, parseAmount, ranges, units } from './personal-settings.js';
import { formatLimit } from './archive-limits.js';

const idleOptions = new Map([
  [5, '5 minutes'], [10, '10 minutes'], [15, '15 minutes'], [30, '30 minutes'], [45, '45 minutes'],
  [60, '1 hour'], [90, '90 minutes'], [120, '2 hours'], [240, '4 hours'], [480, '8 hours'],
  [720, '12 hours'], [1440, '24 hours'], [0, 'Never'],
]);

const scopes = {
  general: ['Settings', 'General'],
  files: ['FolderOpen', 'File explorer'],
  limits: ['Gauge', 'File limits'],
  consoles: ['SquareTerminal', 'Consoles'],
  workspace: ['Layers', 'Workspace'],
  access: ['ShieldCheck', 'Access & setup'],
  system: ['Activity', 'Maintenance'],
};

const limits = {
  maxEntries: ['Items per operation', 'Includes folders and their contents, across pages.'],
  maxBytes: ['Unpacked size', 'All files in a ZIP, TAR or compressed archive.', 'bytes'],
  maxOverhead: ['Archive overhead', 'Extra space for headers and padding.', 'bytes'],
  maxDepth: ['Archive path depth', 'Number of path components, including the file name.'],
  clipboardBytes: ['Clipboard size', 'Combined size for Copy across machines and dragging between panes.', 'bytes'],
  discFiles: ['Files per disc', 'Individual files only. Folders cannot go on a data disc.'],
  discBytes: ['Disc contents', 'The finished ISO must also fit the upload limit.', 'bytes'],
  uploadMaxBytes: ['Upload size', 'Storage uploads, SFTP writes and copies. Includes VM data ISOs.', 'bytes'],
  listingMaxEntries: ['SFTP folder listing', 'Entries returned for one directory, before pagination.'],
  savedItems: ['Saved groups & layouts', 'Applies separately to each list. Existing items are kept.'],
  groupSize: ['Machines per group', 'Applies when creating or expanding a group.'],
};
export function preferencesDirty(dialog) {
  return !!dialog?.querySelector('.pref-pages [data-dirty], .pref-pages [aria-busy=true]');
}
export async function leavePreferences(dialog) {
  if (!preferencesDirty(dialog)) return true;
  if (dialog.querySelector('.pref-pages [aria-busy=true]')) return false;
  const original = dialog.querySelector('.pref-pages');
  return await ask('Discard unsaved preference changes?', { confirmLabel: 'Discard changes', danger: true }) &&
    original?.isConnected && dialog.open;
}

function limitRow(key, value, initial) {
  const [name, hint, unit] = limits[key];
  const [amount, suffix] = unit ? displayAmount(value || initial) : [value || initial];
  return `<div class="pref-row pref-limit" data-quota="${key}">
    <div><label for="${key}">${name}</label><small id="${key}Hint">${hint}</small></div>
    <div class="pref-amount">
      <div><input type="text" maxlength="48" autocomplete="off" id="${key}" name="${key}"
        aria-describedby="${key}Hint" inputmode="${unit ? 'decimal' : 'numeric'}" value="${amount}" ${value ? '' : 'disabled'}>
        ${unit ? `<select aria-label="${name} unit" ${value ? '' : 'disabled'}>${units.map(u =>
          `<option${u === suffix ? ' selected' : ''}>${u}</option>`).join('')}</select>` : ''}
      </div>
      <label><input type="checkbox" aria-label="No limit for ${name.toLowerCase()}" ${!value ? 'checked' : ''}> No limit</label>
    </div></div>`;
}
function limitForm(group, keys, values, initial, label) {
  return `<form data-policy="${group}" novalidate>
    ${keys.map(key => limitRow(key, values[key], initial[key])).join('')}
    <div class="pref-warning" hidden>Without a cap, large jobs can exhaust browser memory or server resources. Use trusted files and check free space.</div>
    <div class="pref-actions">
      <button type="button" class="textbtn" data-reset>Restore defaults</button>
      <button type="button" class="thin" data-undo hidden>Undo</button>
      <button type="submit" class="primary" disabled>${label}</button>
    </div>
    <small role="status"></small>
    ${group === 'server' ? '<button type="button" class="thin" data-reload hidden>Reload server limits</button>' : ''}
  </form>`;
}

function bindLimits(form, h, ctx) {
  const server = form.dataset.policy === 'server';
  const config = h.config();
  const initial = server ? config.transferLimits.defaults : defaults;
  const current = () => server ? config : h.preferences();
  const rows = [...form.querySelectorAll('[data-quota]')];
  const message = form.querySelector('[role=status]');
  const reload = form.querySelector('[data-reload]');
  const save = form.querySelector('[type=submit]');
  const undo = form.querySelector('[data-undo]');
  const active = () => form.isConnected && h.overlay.open && config === h.config();
  const status = (text, error = false) => {
    message.textContent = text;
    message.classList.toggle('pref-error', error);
  };
  function read(row) {
    if (row.querySelector('[type=checkbox]').checked) return 0;
    return parseAmount(row.querySelector('input').value, row.querySelector('select')?.value);
  }
  function changed() {
    for (const row of rows) {
      const off = row.querySelector('[type=checkbox]').checked;
      for (const el of row.querySelectorAll('input[type=text], select')) el.disabled = off;
      row.querySelector('input').removeAttribute('aria-invalid');
    }
    const dirty = rows.some(row => read(row) !== current()[row.dataset.quota]);
    form.toggleAttribute('data-dirty', dirty);
    const page = form.closest('.pref-page');
    const nav = h.overlay.querySelector('[aria-controls="' + page.id + '"]');
    nav?.classList.toggle('pref-edited', !!page.querySelector('[data-dirty]'));
    form.querySelector('.pref-warning').hidden = !rows.some(row => read(row) === 0);
    save.disabled = undo.hidden = !dirty;
    status(dirty ? 'Unsaved changes' : '');
  }
  function fill(values) {
    for (const row of rows) {
      const key = row.dataset.quota, value = values[key];
      const select = row.querySelector('select');
      const [amount, unit] = select ? displayAmount(value || initial[key]) : [value || initial[key]];
      row.querySelector('input').value = amount;
      row.querySelector('[type=checkbox]').checked = !value;
      if (select) select.value = unit;
    }
    changed();
  }
  function applyServer(data) {
    if (!data.transferLimits?.enabled) throw Error('Server limits unavailable. Sign in again to check your access.');
    for (const key of ['uploadMaxBytes', 'listingMaxEntries', 'transferLimits']) config[key] = data[key];
    ctx.transfersChanged();
    reload.hidden = true;
    fill(config);
  }
  async function update(values) {
    if (!active() || form.hasAttribute('aria-busy')) return;
    form.setAttribute('aria-busy', 'true');
    form.inert = true;
    status(values ? 'Saving…' : 'Checking server…');
    try {
      const data = values ? await h.request('/api/transfer-limits', { ...values, revision: config.transferLimits.revision })
        : await h.request('/api/config');
      if (!active()) return;
      applyServer(data);
      status(values ? 'Saved for all accounts.' : 'Current server limits loaded.');
    } catch (error) {
      if (active()) {
        status(error.message, true);
        reload.hidden = false;
      }
    } finally {
      form.inert = false;
      form.removeAttribute('aria-busy');
    }
  }
  if (reload) reload.onclick = () => update();
  form.oninput = form.onchange = changed;
  form.querySelector('[data-reset]').onclick = () => {
    fill(initial);
    status(save.disabled ? 'Already using the defaults.' : 'Defaults selected. Save to apply.');
  };
  undo.onclick = () => fill(current());
  form.onsubmit = async event => {
    event.preventDefault();
    if (!active() || save.disabled || form.hasAttribute('aria-busy')) return;
    const patch = {};
    for (const row of rows) {
      const key = row.dataset.quota;
      patch[key] = read(row);
      if (patch[key] === null) {
        const input = row.querySelector('input');
        input.setAttribute('aria-invalid', 'true');
        input.focus();
        const unit = limits[key][2] ? 'a positive size in whole bytes' : 'a positive whole number';
        return status(limits[key][0] + ' needs ' + unit + ' within the safe integer range. To remove the cap, select No limit.', true);
      }
    }
    if (server) {
      const summary = rows.map(({ dataset: { quota: k } }) =>
        limits[k][0] + ' · ' + formatLimit(patch[k], limits[k][2] || 'entries')).join('\n');
      if (await ask('Change transfer limits for all accounts? This also affects open connections.\n\n' + summary,
        { title: 'Server limits', confirmLabel: 'Save for everyone' })) await update(patch);
    } else {
      if (form.dataset.policy !== 'collections' && ctx.filesBusy())
        return status('A file operation is in progress. Save again after it finishes.', true);
      const changes = Object.fromEntries(Object.entries(patch).filter(([key, value]) => current()[key] !== value));
      const stored = ctx.savePersonal(changes);
      changed();
      status(stored ? 'Saved in this browser for this account.' : 'Applied until reload. Browser storage is unavailable.');
    }
  };
  changed();
}

export function openPreferences(h, ctx) {
  const { overlay, i, btn, esc } = h, config = h.config(), user = h.user();
  const owner = isOwner(h), host = hasHostAccess(h), nodes = owner ? h.nodes() : [];
  const prefs = h.preferences(), display = ctx.desk.display();
  const schema = config.transferLimits;
  const group = (title, body, hint = '', terms = '') => `<section class="pref-group" data-keywords="${terms}">
    <h4>${title}</h4>${hint ? `<p>${hint}</p>` : ''}<div class="pref-block">${body}</div></section>`;
  const row = (name, hint, action, id) => `<div class="pref-row"><div>
    ${id ? `<label for="${id}">${name}</label>` : name}${hint ? `<small>${hint}</small>` : ''}</div>${action}</div>`;
  const option = (k, v, current) => `<option value="${esc(k)}"${String(current) === String(k) ? ' selected' : ''}>${esc(v)}</option>`;
  const select = (key, label, hint, opts, value = prefs[key], scope = 'personal') => row(label, hint,
    `<div class="select"><select id="${key}" data-field-scope="${scope}">${(opts instanceof Map ? [...opts] : Object.entries(opts))
      .map(([k, v]) => option(k, v, value)).join('')}</select>${i('ChevronDown', 14)}</div>`, key);
  const toggle = (key, title, hint, values = prefs) => row(title, hint,
    `<input id="${key}" data-field-scope="${values === prefs ? 'personal' : 'display'}" type="checkbox" class="pref-switch"
      role="switch"${values[key] ? ' checked' : ''}>`, key);
  const number = (key, title, hint, values = prefs) => {
    const [min, max] = ranges[key];
    return row(title, hint,
      `<input id="${key}" data-field-scope="${values === prefs ? 'personal' : 'display'}" type="number" inputmode="numeric"
        value="${values[key]}" step="1" min="${min}" max="${max}" required>`, key);
  };
  const link = (key, title, label, hint = '') => row(title, hint, btn(key, label + i('ChevronRight', 14), 'thin'));
  const note = text => `<div class="pref-note">${i('Info', 16)}<span>${text}</span></div>`;
  const web = `<form class="setting proxmox-web" id="webLink">
      <label for="proxmoxWeb">Proxmox web URL</label>
      <input id="proxmoxWeb" name="web" type="text" inputmode="url" autocomplete="off" spellcheck="false"
        maxlength="512" value="${esc(ctx.web)}" placeholder="https://pve.example.net" aria-describedby="webHint webFeedback">
      <button type="submit" class="thin">Save URL</button>
      <button type="button" class="textbtn" data-default>Reset</button>
      <small id="webHint">Used by Open in Proxmox and the sidebar. The API connection stays the same.</small>
      <small id="webFeedback" role="status"></small>
    </form>`;
  const fileSetup = nodes.length ? `<form class="setting" id="fileSetup">
    <label for="fileSetupNode">File access</label>
    <div class="select"><select id="fileSetupNode" aria-label="File access node">
      ${nodes.map(({ node }) => option(node, node, h.currentNode())).join('')}</select>${i('ChevronDown', 14)}</div>
    <button type="submit" class="thin">Setup guide</button></form>` : '';
  const account = user === 'root@pam' && config.hostPolicyEnabled
    ? link('hostAccess', 'Host access', 'Manage accounts')
    : row('Host access', host ? 'Host files use your Linux permissions. ' +
      (canUseSudo(h) ? 'Approved container operations use sudo.' : 'Sudo is off for this account.') : 'Host access is off for this sign-in.',
    `<span>${owner ? 'Atlas owner' : canUseSudo(h) ? 'Operator' : host ? 'Linux login' : 'Proxmox'}</span>`);
  const readOnly = (key, value) => row(limits[key][0], limits[key][1],
    `<strong>${value == null ? 'Unavailable' : formatLimit(value, limits[key][2] || 'entries')}</strong>`);
  const blocks = {
    general: group('Appearance',
      select('atlasTheme', 'Theme', 'Use your device colors or choose a fixed theme.',
        {system:'System', dark:'Dark', light:'Light'}, ctx.theme, 'theme') +
      toggle('reduceMotion', 'Reduce motion', 'Skip page and panel animations. System preferences still apply.') +
      link('pages', 'Sidebar pages', 'Customize', 'Choose which pages appear in navigation.')) +
      group('Refresh & session',
        select('interval', 'Refresh interval', 'Live checks every second. Storage and Services refresh manually.',
          { all: 'Manual', ...ctx.refreshOptions }, ctx.interval || 'all', 'refresh') +
        select('idleMinutes', 'Sign out when idle', 'Only your input resets the timer. Sessions end after 24 hours, even with Never.',
          idleOptions, h.idleMinutes(), 'idle'), '', 'timeout logout polling') +
      group('Links', web),
    files: group('New explorers',
      select('fileView', 'Default view', 'You can switch views in each pane.', choices.fileView) +
      select('fileSort', 'Sort by', 'Folders stay at the top.', choices.fileSort) +
      toggle('fileDescending', 'Descending order', 'Start with the highest value first.') +
      toggle('showHidden', 'Show hidden files', 'Hiding dotfiles only affects the list. Folder operations still include them.')) +
      group('Browsing',
        number('filePageSize', 'Rows per page', 'Applies to new explorers, upload queues and transfer reviews.') +
        number('storagePageSize', 'Storage files per batch', 'How many files Show more loads at a time.') +
        number('folderHistory', 'Folder history', 'Remember up to 1,000 paths per connection. Set 0 to stop using shortcuts.')) +
      group('Editor', select('indentStyle', 'Indentation', 'Used for new edits and formatting. Existing text stays intact.', choices.indentStyle) +
        toggle('backupEdits', 'Preselect backups',
        'Review each SFTP backup before saving. Copies stay in the same folder. Avoid public directories and secrets.')),
    limits: `<div class="pref-jumps">${['Archives', 'Server transfers', 'Clipboard', 'VM discs', 'Fixed limits']
      .map((label, n) => `<button type="button" data-pref-jump="${n}">${label}</button>`).join('')}</div>` +
      group('Archives & folders',
      limitForm('archives', ['maxEntries', 'maxBytes', 'maxOverhead', 'maxDepth'], prefs, defaults, 'Save limits'),
      'For this account on this browser. Higher limits need more memory. Finish any running jobs before applying changes.',
      'zip unzip tar gzip compressed extraction pack download selection delete depth queue') +
      group('Server transfers', owner && schema?.enabled
        ? limitForm('server', ['uploadMaxBytes', 'listingMaxEntries'], config, schema.defaults, 'Review changes')
        : readOnly('uploadMaxBytes', config.uploadMaxBytes) + readOnly('listingMaxEntries', config.listingMaxEntries),
      owner ? schema?.enabled ? 'For all accounts. Restore defaults returns to the installation settings.' :
        'Read only. Saving needs a private, writable Atlas state directory.' : 'Only an Atlas owner can change these limits.',
      'sftp uploads server storage copy') +
      group('Cross-machine clipboard', limitForm('clipboard', ['clipboardBytes'], prefs, defaults, 'Save clipboard limit'),
        'Stored temporarily in this tab. Each file must still fit its destination.', 'transfer folder copy paste') +
      group('VM data discs', limitForm('discs', ['discFiles', 'discBytes'], prefs, defaults, 'Save disc limits'),
        'For this browser. Atlas writes read-only ISO images.', 'cd dvd media disc') +
      group('Fixed constraints',
        row('TAR creation', 'Choose ZIP64 for larger files.', '<strong>Under 8 GiB per file</strong>') +
        row('ISO 9660', 'Single file extents and Joliet names.', '<strong>Under 4 GiB · 64 characters</strong>') +
        row('Archive paths', 'UTF-8 bytes per path and per component.', '<strong>2,048 · 255 bytes</strong>') +
        row('VM explorer', 'Transfers, existing file edits and directory listings.', '<strong>1 MiB · 32 KiB edits · 4,096 entries</strong>') +
        row('Other connections', 'VM by path and protected Python reader.', '<strong>40 KiB · 32 KiB</strong>') +
        row('Text editor', 'Larger SFTP files open in sections.', '<strong>1 MiB</strong>'),
        'No limit removes the selected Atlas cap. File formats, connection types, permissions, free space and browser memory still apply.',
        'safety protocol qemu path'),
    consoles: group('Input & display',
      toggle('hover', 'Keyboard follows pointer', 'Focus a console when the pointer moves over it.', display) +
      select('video', 'Stream quality', 'Adaptive follows network conditions.',
        Object.fromEntries(Object.entries(profiles).map(([k, [label]]) => [k, label])), display.video, 'display'),
      'These display settings are shared by accounts on this browser.', 'vnc') +
      group('Terminal',
        select('fontSize', 'Text size', 'Applies to open terminals.',
          Object.fromEntries(Array.from({length:14}, (_, n) => [n+11, (n+11) + ' px'])), display.fontSize, 'display') +
        toggle('cursorBlink', 'Blink cursor', '', display) +
        number('scrollback', 'Scrollback lines', 'New terminals only. Set 0 to disable history. Large buffers use more memory.', display) +
        `<div class="pref-actions"><button type="button" class="thin" data-console-reset>Reset console settings</button></div>`) +
      note('Each workspace supports 12 console slots. A side panel also uses a slot.'),
    workspace: group('Overview on sign-in',
      select('chartPeriod', 'Chart time range', '', choices.chartPeriod) +
      select('chartMode', 'Default chart', '', choices.chartMode)) +
      group('Organization',
        link('groups', 'Machine groups', 'Manage', 'Create, rename or remove inventory filters.') +
        row('Pinned machines', 'Remove all machine pins from the sidebar.', btn('unpin', 'Clear pins', 'thin')),
        config.persistWorkspace === false ? 'This installation keeps groups and layouts until sign-out or reload.' :
          'Groups and layouts are saved in this browser for this account.') +
      group('Workspace limits', limitForm('collections', ['savedItems', 'groupSize'], prefs, defaults, 'Save limits'),
        'Browser storage and the 12 available explorer connections still apply.'),
    access: group('Permissions', account +
      (host && config.hostSignInEnabled && (config.configuredNodes?.length || config.automaticNodes?.length) ?
        link('hostSignIn', 'Node sign-in', 'Manage') : '') +
      (owner && config.filePermissionsEnabled ? link('filePermissions', 'File permissions', 'Manage access') : '') + fileSetup) +
      group('Installation features', owner ? ctx.featureSettings() :
        row('Power controls', '', `<span>${config.powerEnabled ? 'Enabled' : 'Disabled'}</span>`),
        owner ? 'Open a disabled feature for setup instructions. Proxmox permissions still apply.' : ''),
    system: group('Atlas ' + esc(ctx.atlasVersion || ''),
      (owner ? link('atlasRelease', 'Release', 'Update status') +
        link('alerts', 'Alerts & maintenance', 'Manage', 'Review events or pause alerts for a node.') : '') +
      link('diagnostics', 'Diagnostics', 'Review', 'Preview and download a summary without names, addresses or credentials.')) +
      note('Press Ctrl+K or ⌘K to find a page, node, container or VM.'),
  };

  const fromChild = overlay.open && overlay.querySelector('[data-action=settings]');
  const previous = fromChild && lastUser === user ? lastSection : 'general';
  h.modal('Preferences', `<div class="pref-rail">
    <div class="pref-nav" role="navigation" aria-label="Preference categories">
    ${Object.entries(scopes).map(([id, [icon, title]]) =>
      `<button type="button" data-pref-nav="${id}" aria-controls="pref-${id}">${i(icon, 17)}${title}</button>`).join('')}
    </div><div class="pref-account">${i('UserRound', 15)}<strong>${esc(user)}</strong>
      <small>${owner ? 'Atlas owner' : 'Signed in'} · v${esc(ctx.atlasVersion)}</small></div></div>
    <div class="pref-pages" tabindex="-1">
      <div class="pref-results" role="status"></div>
      ${Object.entries(blocks).map(([id, block]) =>
        `<div class="pref-page" id="pref-${id}"><h3>${scopes[id][1]}</h3>${block}</div>`).join('')}
    </div>`, 'preferences',
    `<label class="pref-search">${i('Search', 16)}<input type="search" id="prefSearch" placeholder="Search settings"
      aria-label="Search settings" autocomplete="off" spellcheck="false"></label>`);
  bindPreferences(h, ctx, previous);
}
let lastSection = 'general', lastUser;

function bindPreferences(h, ctx, previous) {
  const { overlay } = h, config = h.config();
  const search = overlay.querySelector('#prefSearch');
  const pages = overlay.querySelector('.pref-pages');
  const results = pages.querySelector('.pref-results');
  const groups = [...pages.querySelectorAll('.pref-group')];
  const labels = groups.map(group => [group.parentElement.querySelector('h3').textContent,
    group.dataset.keywords, group.textContent].join(' ').toLowerCase());
  const nav = [...overlay.querySelectorAll('[data-pref-nav]')];
  const current = () => config === h.config() && pages.isConnected && overlay.open;
  function show(id) {
    const terms = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    let count = 0;
    groups.forEach((group, k) => {
      const matched = terms.every(word => labels[k].includes(word));
      group.hidden = !matched;
      if (matched) count++;
      const more = group.querySelector('details');
      if (more && terms.length && matched) more.open = true;
    });
    for (const button of nav) {
      const selected = button.dataset.prefNav === id;
      const page = pages.querySelector('#' + button.getAttribute('aria-controls'));
      page.hidden = terms.length ? !page.querySelector('.pref-group:not([hidden])') : !selected;
      if (selected && !terms.length) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    results.textContent = !terms.length ? '' : !count ? 'No matching settings. Try “upload”, “theme” or “idle”.' :
      count + (count === 1 ? ' matching section' : ' matching sections');
    pages.scrollTop = 0;
    lastUser = h.user();
    lastSection = id;
  }
  for (const button of nav) button.onclick = () => {
    search.value = '';
    show(button.dataset.prefNav);
    button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  };
  for (const button of pages.querySelectorAll('[data-pref-jump]')) button.onclick = () => {
    search.value = '';
    show('limits');
    const target = pages.querySelectorAll('#pref-limits .pref-group')[Number(button.dataset.prefJump)];
    const title = target.querySelector('h4');
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: 'start' });
  };
  search.oninput = () => show(lastSection);
  search.onkeydown = event => {
    if (event.key === 'Escape' && search.value) {
      event.preventDefault();
      search.value = '';
      show(lastSection);
    }
  };
  show(previous);
  if (previous !== 'general') nav.find(button => button.dataset.prefNav === previous)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  for (const form of pages.querySelectorAll('form[data-policy]')) bindLimits(form, h, ctx);
  const fileSetup = pages.querySelector('#fileSetup');
  if (fileSetup) fileSetup.onsubmit = async e => {
    e.preventDefault();
    if (await leavePreferences(overlay) && current()) ctx.setupNode(fileSetup.elements.fileSetupNode.value);
  };
  const feedback = (el, text, error = false) => {
    const block = el.closest('.pref-block');
    let msg = block.querySelector('.pref-feedback');
    if (!msg) {
      msg = document.createElement('small');
      msg.className = 'pref-feedback';
      msg.setAttribute('role', 'status');
      block.append(msg);
    }
    msg.textContent = text;
    msg.classList.toggle('pref-error', error);
  };
  const write = (field, stored) =>
    feedback(field, stored ? 'Saved' : 'Applied until reload. Browser storage is unavailable.', !stored);
  for (const field of pages.querySelectorAll('[data-field-scope]')) {
    field.onchange = async () => {
      if (!current()) return;
      const key = field.id, scope = field.dataset.fieldScope;
      if (scope === 'refresh') return; // shared dashboard handler
      if (scope === 'theme') return ctx.setTheme(field.value);
      if (scope === 'idle') {
        if (!field.value || !idleOptions.has(Number(field.value))) return;
        field.disabled = true;
        try {
          await h.setIdleMinutes(Number(field.value));
          if (current()) feedback(field, 'Saved');
        } catch (e) {
          if (current()) {
            field.value = String(h.idleMinutes());
            feedback(field, e.message || 'Could not update the idle timer.', true);
          }
        } finally { field.disabled = false; }
        return;
      }
      const value = field.type === 'checkbox' ? field.checked : ranges[key] ? Number(field.value) : field.value;
      if (ranges[key] && (!field.value || !Number.isSafeInteger(value) || value < ranges[key][0] || value > ranges[key][1])) {
        const [min, max] = ranges[key];
        field.value = (scope === 'display' ? ctx.desk.display() : h.preferences())[key];
        return feedback(field, 'Use a whole number from ' + min + ' to ' + max.toLocaleString() + '. Previous value restored.', true);
      }
      write(field, scope === 'display' ? ctx.desk.setDisplay({ [key]: value }) : ctx.savePersonal({ [key]: value }));
    };
  }
  const reset = pages.querySelector('[data-console-reset]');
  reset.onclick = () => {
    const factory = displaySettings();
    write(reset, ctx.desk.setDisplay(factory));
    for (const field of pages.querySelectorAll('[data-field-scope=display]')) {
      if (field.type === 'checkbox') field.checked = factory[field.id];
      else field.value = factory[field.id];
    }
  };
}
