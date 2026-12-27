import { reveal, captureSize } from './motion.js';
import { isOwner } from './access.js';

export function createManagement({
  i,
  esc,
  bytes,
  toast,
  request,
  config,
  modal,
  overlay,
  empty,
  target,
  user,
  showGuest,
  login,
  refresh,
}) {
  const fields = { firstname: 'First name', lastname: 'Last name', email: 'Email', comment: 'Comment' };

  let roster,
    usersView,
    generation = 0,
    latest = 0;
  const valid = (el) => overlay.open && overlay.contains(el);
  const enabled = (key) => config()[key];
  const command = (key, label, cls = 'thin') =>
    `<button type="button" data-mg="${key}" class="${cls}">${label}</button>`;
  const on = (el, key, fn) => el.querySelector(`[data-mg="${key}"]`)?.addEventListener('click', fn);
  const date = (sec) => new Date(sec * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const state = (u) =>
    Number(u.enable ?? 1) === 0
      ? 'Disabled'
      : Number(u.expire) > 0 && u.expire * 1000 <= Date.now()
        ? 'Expired'
        : 'Enabled';
  const meta = (rows) =>
    `<dl>${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`;
  const section = (name, body, extra = '') =>
    `<section class="mg-section"><div class="mg-head"><h2>${name}</h2>${extra}</div>${body}</section>`;
  const api = (op, body = {}) => request('/api/manage/' + op, body);
  const admin = () => enabled('userAdminEnabled') && isOwner({ user, config });
  const canPassword = (u) =>
    enabled('userAdminEnabled') &&
    (admin() || u.userid === user()) &&
    /^[a-zA-Z0-9_][\w.+-]*@pve$/.test(u.userid) &&
    u.userid.toLowerCase() !== 'root@pve';

  function users(el) {
    const reuse = usersView === el && el.querySelector('.mg-accounts');
    usersView = el;
    if (!reuse) {
      el.innerHTML = `<section class="card mg-accounts"><div class="panelhead">
        <h2>Proxmox accounts</h2><div class="controls">${command('reload', i('RefreshCw', 15) + 'Refresh')}${command('switch', i('LogIn', 16) + 'Switch account')}${admin() ? command('add', i('Plus', 15) + 'Add user', 'primary') : ''}</div>
        </div><div class="mg-list">${empty('Loading accounts…')}</div></section>`;
      on(el, 'reload', () => users(el));
      on(el, 'switch', switchAccount);
      on(el, 'add', () => accountForm());
    }
    if (roster && !reuse) showAccounts();
    const token = ++latest;

    const reload = el.querySelector('[data-mg=reload]');
    reload.disabled = true;
    return api('users')
      .then((rows) => {
        if (token !== latest || !el.isConnected) return;
        roster = rows;
        showAccounts();
      })
      .catch((error) => {
        if (token !== latest || !el.isConnected) return;
        roster = null;
        el.querySelector('.mg-list').innerHTML = empty(error.message) + command('retry', 'Try again');
        on(el, 'retry', () => users(el));
      })
      .finally(() => {
        if (token === latest) reload.disabled = false;
      });
  }

  const realm = (u) => u.userid.split('@').at(-1);
  const allowedAccess = (u) => isOwner({ user, config }) || user() === u.userid;
  const expiresSoon = (u) =>
    state(u) === 'Enabled' && Number(u.expire) > 0 && u.expire * 1000 - Date.now() <= 30 * 86400000;
  const names = (u) => [u.firstname, u.lastname].filter(Boolean).join(' ');
  const pickMenu = (key, title, values) =>
    `<div class="select"><select aria-label="${title}" data-filter="${key}"><option value="">${title}</option>${values.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('')}</select>${i('ChevronDown', 14)}</div>`;
  function showAccounts() {
    if (!usersView?.isConnected) return;
    const list = usersView.querySelector('.mg-list');
    const currentRealm = user().split('@').at(-1);
    const rows = [...roster].sort(
      (a, b) =>
        Number(realm(b) === currentRealm) - Number(realm(a) === currentRealm) ||
        realm(a).localeCompare(realm(b)) ||
        Number(b.userid === user()) - Number(a.userid === user()) ||
        a.userid.localeCompare(b.userid),
    );
    const states = ['Enabled', 'Disabled', 'Expired', 'Expires in 30 days'];
    const realms = [...new Set(rows.map(realm))].sort();
    const groups = [...new Set(rows.flatMap((u) => u.groups || []))].sort();
    const matching = (u, status) => !status || (status === states[3] ? expiresSoon(u) : state(u) === status);
    const before = Object.fromEntries(
      [...list.querySelectorAll('[data-filter]')].map((f) => [f.dataset.filter, f.value]),
    );
    list.innerHTML = `<div class="mg-counts">${states.map((label) => `<button type="button" data-status="${label}" aria-pressed="false"><strong>${rows.filter((u) => matching(u, label)).length}</strong>${label}</button>`).join('')}</div>
      <div class="mg-filters"><label class="filter">${i('Search', 16)}<input data-filter="search" type="search" placeholder="Name, email or group" aria-label="Search accounts" autocomplete="off"></label>
        ${pickMenu('state', 'All states', states)}${pickMenu('realm', 'All realms', realms)}${groups.length ? pickMenu('group', 'All groups', groups) : ''}
        ${command('reset', 'Clear filters', 'textbtn')}</div>
      <div class="mg-summary" role="status"></div>
      ${!enabled('userAdminEnabled') && isOwner({ user, config }) ? '<p class="mg-account-note">Set ENABLE_USER_ADMIN=1 in Atlas to add users or change passwords.</p>' : ''}
      <div class="mg-people"></div>`;
    const [query, status, domain, group] = list.querySelectorAll('[data-filter]');
    for (const field of list.querySelectorAll('[data-filter]')) {
      field.value = before[field.dataset.filter] || '';
      if (field.tagName === 'SELECT' && field.selectedIndex < 0) field.selectedIndex = 0;
    }
    function draw() {
      const term = query.value.toLowerCase().trim();
      const visible = rows.filter(
        (u) =>
          matching(u, status.value) &&
          (!domain.value || realm(u) === domain.value) &&
          (!group?.value || u.groups?.includes(group.value)) &&
          [u.userid, names(u), u.comment, u.email, ...(u.groups || [])].join(' ').toLowerCase().includes(term),
      );
      for (const b of list.querySelectorAll('[data-status]'))
        b.setAttribute('aria-pressed', String(b.dataset.status === status.value));
      list.querySelector('.mg-summary').textContent =
        visible.length +
        ' of ' +
        rows.length +
        ' visible accounts' +
        (rows.some((u) => u.editable) ? '' : !enabled('profileEnabled')
          ? ' · Profile editing is turned off in Atlas.'
          : ' · Profiles are read only. Open a profile to see why.');
      list.querySelector('.mg-people').innerHTML =
        visible
          .map(
            (
              u,
              index,
            ) => `${!index || realm(visible[index - 1]) !== realm(u) ? `<div class="mg-realm"><strong>${esc({ pam: 'Linux PAM', pve: 'Proxmox VE' }[realm(u)] || realm(u))}</strong><span>@${esc(realm(u))}</span></div>` : ''}
        <div class="mg-person">
        <button class="mg-row" data-mg-user="${index}" type="button" aria-label="Open profile for ${esc(u.userid)}">
          <span class="avatar">${esc(u.userid[0].toUpperCase())}</span>
          <span><strong>${esc(u.userid)}</strong><small>${u.userid === user() ? 'You · ' : ''}${esc(names(u) || u.comment || 'No display name')}</small></span>
          <span class="mg-email">${esc(u.email || '—')}<small>${esc(u.groups?.join(' · ') || realm(u))}</small></span>
          <span><span class="status ${state(u) === 'Enabled' ? 'ok' : ''}"><b></b>${state(u)}</span>
          ${u.expire > 0 ? `<small class="${expiresSoon(u) ? 'mg-soon' : ''}">${esc(new Date(u.expire * 1000).toLocaleDateString())}</small>` : ''}</span>
          ${i('ChevronRight', 16)}</button>
          ${canPassword(u) ? `<button type="button" class="thin" data-mg-password="${index}" aria-label="Change password for ${esc(u.userid)}" title="Change password">${i('LockKeyhole', 15)}<span>Password</span></button>` : ''}
          ${allowedAccess(u) ? `<button type="button" class="thin" data-mg-access="${index}" aria-label="Inspect access for ${esc(u.userid)}" title="Access and roles">${i('ShieldCheck', 15)}<span>Access</span></button>` : ''}
        </div>`,
          )
          .join('') || empty(rows.length ? 'No accounts match the filters.' : 'No accounts are visible.');
      list.querySelector('.mg-people').onclick = (e) => {
        const b = e.target.closest('[data-mg-user],[data-mg-access],[data-mg-password]');
        if (!b) return;
        if (b.hasAttribute('data-mg-user')) profile(visible[Number(b.dataset.mgUser)]);
        else if (b.hasAttribute('data-mg-password')) accountForm(visible[Number(b.dataset.mgPassword)]);
        else inspectAccess(visible[Number(b.dataset.mgAccess)]);
      };
    }
    for (const b of list.querySelectorAll('[data-status]'))
      b.onclick = () => {
        status.value = status.value === b.dataset.status ? '' : b.dataset.status;
        draw();
      };
    on(list, 'reset', () => {
      for (const f of list.querySelectorAll('[data-filter]')) f.value = '';
      draw();
      query.focus();
    });
    query.oninput = status.onchange = domain.onchange = draw;
    if (group) group.onchange = draw;
    draw();
  }

  async function accountForm(targetUser) {
    const reset = Boolean(targetUser);
    if (reset ? !canPassword(targetUser) : !admin()) return;
    const session = generation;
    let groups = [];
    if (!reset) {
      modal('Add user', '<p class="mg-loading" role="status">Loading available groups…</p>');
      const loading = overlay.querySelector('.mg-loading');
      try {
        groups = (await api('user-options')).groups;
      } catch (err) {
        if (valid(loading) && session === generation) loading.textContent = err.message;
        return;
      }
      if (!valid(loading) || session !== generation) return;
    }
    const self = reset && user() === targetUser.userid;
    const verify = reset && user() !== 'root@pam';
    const title = reset ? (self ? 'Change your password' : 'Reset password') : 'Add user';
    modal(
      title,
      `<form class="mg-edit mg-account" method="dialog" autocomplete="off">

        <fieldset>
          ${
            reset
              ? `<strong>${esc(targetUser.userid)}</strong>`
              : `<label>Sign-in method<div class="select"><select name="realm">
                <option value="pve">Proxmox VE · @pve</option>
                <option value="pam">Existing Linux login · @pam</option>
              </select>${i('ChevronDown', 14)}</div></label>
              <label>Username<input name="login" required maxlength="60" placeholder="Name without @realm" autocapitalize="none" spellcheck="false"></label>
              <small data-id></small>
              <div data-pam hidden>
                <p>Register an existing Linux account in Proxmox. Its username and password must already work on each node the user signs in to. Atlas won’t change Linux accounts or passwords.</p>
                <label class="mg-check"><input type="checkbox" name="pamExists">The Linux account already exists</label>
              </div>`
          }
          <div data-credentials>
            ${verify ? `<label>Your current password · ${esc(user())}<input type="password" data-current required maxlength="64" autocomplete="current-password"></label>` : ''}
            <label>New password<input type="password" data-new required minlength="15" maxlength="64" autocomplete="new-password" aria-describedby="mg-strength"></label>
            <small id="mg-strength">Use a unique passphrase of 15–64 characters with at least five different characters.</small>
            <label>Confirm new password<input type="password" data-confirm required maxlength="64" autocomplete="new-password"></label>
          </div>
          ${
            reset
              ? ''
              : `<details class="mg-details">
            <summary>Profile and contact details</summary>
            ${Object.entries(fields)
              .map(
                ([key, label]) =>
                  `<label>${label}<input name="${key}" type="${key === 'email' ? 'email' : 'text'}" maxlength="${key === 'comment' ? 512 : 128}"></label>`,
              )
              .join('')}
          </details>
          <details class="mg-details">
            <summary>Groups <span data-group-count>None selected</span></summary>
            <p>Selected groups can grant access immediately, including administrator permissions. Leave unchecked to create the account without group membership.</p>
            <div class="mg-group-choices">
            ${groups.map((group) => `<label class="mg-check"><input type="checkbox" name="group" value="${esc(group)}">${esc(group)}</label>`).join('') || '<small>No groups are available.</small>'}
            </div>
          </details>`
          }
          <div class="power">${command('cancel', 'Cancel')}<button class="primary">Review</button></div>
        </fieldset>
        <div class="mg-review" hidden></div><p role="alert"></p>
      </form>`,
    );
    const form = overlay.querySelector('.mg-account');
    const find = (selector) => form.querySelector(selector);
    const edit = find('fieldset'),
      review = find('.mg-review'),
      error = find('[role=alert]');
    const secrets = [...form.querySelectorAll('input[type=password]')];
    const clear = () => secrets.forEach((input) => (input.value = ''));
    const back = () => {
      const resize = captureSize(overlay);
      edit.hidden = false;
      review.hidden = true;
      error.textContent = '';
      resize?.();
      reveal(edit);
    };
    overlay.addEventListener('close', clear, { once: true });
    on(form, 'cancel', () => {
      clear();
      overlay.close();
    });
    const id = () =>
      reset ? targetUser.userid : form.elements.login.value.trim() + '@' + form.elements.realm.value;
    const selected = () => [...form.querySelectorAll('[name=group]:checked')].map((input) => input.value);
    if (!reset) {
      const sync = () => {
        const pam = form.elements.realm.value === 'pam';
        find('[data-pam]').hidden = !pam;
        form.elements.pamExists.required = pam;
        find('[data-credentials]').hidden = pam;
        for (const input of secrets) input.disabled = pam;
        if (pam) clear();
        else form.elements.pamExists.checked = false;
        find('[data-id]').textContent = form.elements.login.value.trim() ? 'Sign-in ID · ' + id() : '';
        find('[data-group-count]').textContent = selected().length
          ? selected().length + ' selected'
          : 'None selected';
      };
      form.elements.realm.onchange = form.elements.login.oninput = sync;
      for (const box of form.querySelectorAll('[name=group]')) box.onchange = sync;
      sync();
      form.elements.login.focus();
    } else secrets[0].focus();

    form.onsubmit = (event) => {
      event.preventDefault();
      if (edit.hidden || !valid(form) || session !== generation) return;
      const userid = id();
      const pam = userid.endsWith('@pam');
      const reject = (message) => {
        error.textContent = message;
      };
      if (!/^[a-zA-Z0-9_][\w.+-]*@(pve|pam)$/.test(userid) || userid.length > 64 || /^root@/i.test(userid))
        return reject('Choose a valid non-root username without the realm suffix.');
      if (!reset && roster?.some((u) => u.userid === userid)) return reject('This account already exists.');
      if (!pam) {
        if (new Set(find('[data-new]').value).size < 5 || [...find('[data-new]').value].length < 15)
          return reject('Use 15–64 characters with at least five different characters.');
        if (find('[data-new]').value !== find('[data-confirm]').value)
          return reject('The new passwords do not match.');
        if (verify && find('[data-current]').value === find('[data-new]').value)
          return reject('Choose a different new password.');
      }
      const data = { userid };
      const rows = [
        ['Account', userid],
        ['Password', pam ? 'Unchanged on Linux' : reset ? 'Replace in Proxmox VE' : 'Set in Proxmox VE'],
      ];
      if (!reset) {
        data.groups = selected();
        if (pam) data.pamExists = form.elements.pamExists.checked;
        rows.push(['Groups', data.groups.join(', ') || 'None']);
        for (const [key, label] of Object.entries(fields)) {
          const value = form.elements[key].value.trim();
          if (value) {
            data[key] = value;
            rows.push([label, value]);
          }
        }
      }
      error.textContent = '';
      const resize = captureSize(overlay);
      edit.hidden = true;
      review.hidden = false;
      const note = reset
        ? (self ? 'Your other Atlas sessions will close.' : 'This user’s Atlas sessions will close.') +
          ' The new password replaces the previous one.'
        : data.groups.length
          ? 'Check the groups carefully. Their permissions apply immediately.'
          : 'No groups will be assigned. Review access after creation.';
      review.innerHTML = `${meta(rows)}<p>${esc(note)}</p><div class="power">${command('back', 'Back')}${command('confirm', reset ? title : pam ? 'Register user' : 'Create user', 'primary')}</div>`;
      resize?.();
      reveal(review);
      on(review, 'back', back);
      find('[data-mg=back]').focus();
      on(review, 'confirm', async () => {
        if (!valid(form) || session !== generation || review.hidden) return;
        review.querySelectorAll('button').forEach((b) => (b.disabled = true));
        try {
          {
            const change = api(
              reset ? 'password' : 'create-user',
              pam
                ? data
                : {
                    ...data,
                    password: find('[data-new]').value,
                    confirmPassword: find('[data-confirm]').value,
                    ...(verify ? { currentPassword: find('[data-current]').value } : {}),
                  },
            );
            clear();
            await change;
          }
          if (session !== generation) return;
          if (valid(form)) overlay.close();
          toast(reset ? 'Password changed' : 'Added ' + userid);
          if (!reset && usersView?.isConnected) {
            usersView.querySelectorAll('[data-filter]').forEach((input) => (input.value = ''));
            users(usersView);
          }
        } catch (err) {
          if (!valid(form) || session !== generation) return;
          back();
          error.textContent = err.message;
        } finally {
          clear();
        }
      });
    };
  }

  async function inspectAccess(u) {
    if (!allowedAccess(u)) return;
    const session = generation;
    modal(
      'Account access',
      `<section class="mg-access"><div class="mg-head"><strong>${esc(u.userid)}</strong>${command('profile', 'Profile')}</div>
      <p>${state(u)} · ${u.expire > 0 ? 'Expiration ' + esc(date(u.expire)) : 'No expiration'}</p>
      <div data-permissions role="status">Reading permissions…</div></section>`,
    );
    const panel = overlay.querySelector('.mg-access'),
      result = panel.querySelector('[data-permissions]');
    on(panel, 'profile', () => profile(u));
    try {
      const data = await api('access', { userid: u.userid });
      if (!valid(panel) || session !== generation) return;
      const assigned = data.assignments,
        groups = data.groups || u.groups;
      result.innerHTML = `<div class="mg-groups">${groups ? 'Groups · ' + esc(groups.join(', ') || 'None') : ''}</div>
        ${data.partial ? '<p>Showing up to 500 entries per section.</p>' : ''}
        ${data.rolesUnavailable ? '<p>Role assignments are unavailable. Effective privileges are shown below.</p>' : ''}
        ${u.userid === 'root@pam' ? '<p>The built-in root account has full access regardless of explicit role assignments.</p>' : ''}
        ${state(u) !== 'Enabled' ? '<p>Permissions alone don’t guarantee this account can sign in.</p>' : ''}
        <label class="filter">${i('Search', 15)}<input type="search" placeholder="Search paths and privileges" aria-label="Search permissions"></label>
        <section data-roles></section><section data-effective></section>`;
      const input = result.querySelector('input');
      function render() {
        const query = input.value.trim().toLowerCase();
        const match = (values) => values.join(' ').toLowerCase().includes(query);
        if (assigned) {
          const rows = assigned.filter((r) => match([r.path, r.role, r.group || 'Direct']));
          result.querySelector('[data-roles]').innerHTML = section(
            'Role assignments',
            rows
              .map(
                (r) =>
                  `<div class="mg-grant"><strong>${esc(r.role)}</strong> · ${esc(r.group ? 'Group ' + r.group : 'Direct')}<small>${esc(r.path)} · ${r.propagate ? 'Includes child paths' : 'This path only'}</small></div>`,
              )
              .join('') || '<p>No matching role assignments.</p>',
          );
        }
        const scopes = data.scopes.filter((r) => match([r.path, ...r.privileges]));
        result.querySelector('[data-effective]').innerHTML = section(
          'Effective privileges',
          scopes
            .map(
              (r) =>
                `<details class="mg-grant"${query || scopes.length === 1 ? ' open' : ''}><summary>${esc(r.path)} · ${r.privileges.length}</summary><small>${esc(r.privileges.join(' · ') || 'None')}</small></details>`,
            )
            .join('') || '<p>No matching privileges reported.</p>',
        );
      }
      input.oninput = render;
      render();
    } catch (err) {
      if (!valid(panel) || session !== generation) return;
      result.innerHTML = `<p>${esc(err.message)}</p>${command('retry', 'Retry')}`;
      on(result, 'retry', () => inspectAccess(u));
    }
  }
  function switchAccount() {
    const session = generation;
    modal(
      'Switch account?',
      `<p>Sign out of ${esc(user())} and return to the Proxmox sign-in screen. Active consoles and file sessions will close. Unsaved edits will be lost and unfinished uploads may be interrupted.</p>

      <div class="power">${command('cancel', 'Cancel')}${command('signout', 'Sign out and switch', 'primary')}</div><p role="alert"></p>`,
    );
    const form = overlay.querySelector('.modalbody');
    on(form, 'cancel', () => overlay.close());
    on(form, 'signout', async (e) => {
      e.currentTarget.disabled = true;
      try {
        await request('/api/logout', {});
        if (session === generation) login();
      } catch (err) {
        if (!valid(form)) return;
        form.querySelector('[role=alert]').textContent = err.message;
        form.querySelector('[data-mg=signout]').disabled = false;
      }
    });
  }

  // Show a separate review step. Keep the actual form intact if a save fails.
  function edit(title, inputs, prepare, cancel) {
    modal(
      esc(title),
      `<form class="mg-edit" method="dialog">
      <fieldset>${inputs}<div class="power">${command('cancel', 'Cancel')}<button class="primary">Review changes</button></div></fieldset>
      <div class="mg-review" hidden></div><p role="alert"></p></form>`,
    );
    const form = overlay.querySelector('.mg-edit'),
      set = form.querySelector('fieldset');
    const review = form.querySelector('.mg-review'),
      error = form.querySelector('[role=alert]');
    const session = generation;
    on(form, 'cancel', cancel);
    form.onsubmit = (e) => {
      e.preventDefault();
      if (set.hidden) return;
      error.textContent = '';
      let plan;
      try {
        plan = prepare(Object.fromEntries(new FormData(form)));
      } catch (err) {
        error.textContent = err.message;
        return;
      }
      const resize = captureSize(overlay);
      set.hidden = true;
      review.hidden = false;
      review.innerHTML = `<p>${esc(plan.prompt)}</p>
        ${meta(plan.rows)}<div class="power">${command('back', 'Back')}${command('save', plan.action, 'primary')}</div>`;
      resize?.();
      reveal(review);
      on(review, 'back', () => {
        const restore = captureSize(overlay);
        set.hidden = false;
        review.hidden = true;
        error.textContent = '';
        restore?.();
        reveal(set);
      });
      review.querySelector('[data-mg=back]').focus();
      on(review, 'save', async () => {
        if (!valid(form) || session !== generation) return;
        review.querySelectorAll('button').forEach((b) => (b.disabled = true));
        try {
          await plan.save();
          if (session !== generation) return;
          toast(plan.done);
          if (valid(form)) plan.after();
        } catch (err) {
          if (!valid(form)) return;
          error.textContent = err.message;
          review.querySelectorAll('button').forEach((b) => (b.disabled = false));
        }
      });
    };
  }

  function profile(u) {
    const entries = Object.entries(fields);
    const identity = [
      ['Status', state(u)],
      ['Realm', realm(u)],
      ['Expires', u.expire > 0 ? date(u.expire) : 'Never'],
    ];
    if (u.groups) identity.push(['Groups', u.groups.join(', ') || 'None']);
    const heading = meta(identity);
    const actions = `<div class="controls mg-profile-extras">${command('copyId', i('Copy', 14) + 'Copy user ID')}${allowedAccess(u) ? command('permissions', i('ShieldCheck', 14) + 'Access') : ''}${canPassword(u) ? command('password', i('LockKeyhole', 14) + 'Password') : ''}</div>
      ${realm(u) === 'pam' ? '<p class="mg-account-note">Manage this Linux password on each Proxmox node.</p>' : ''}`;
    const bind = () => {
      on(overlay, 'copyId', async () => {
        try {
          await navigator.clipboard.writeText(u.userid);
          toast('User ID copied');
        } catch {
          toast('Select the user ID in the title to copy it.');
        }
      });
      const leaveProfile = (action) => {
        const f = overlay.querySelector('form.mg-edit');
        if (f && entries.some(([k]) => f.elements[k].value !== (u[k] || ''))) {
          toast('Save or discard your profile changes first.');
          return;
        }
        action(u);
      };
      on(overlay, 'permissions', () => leaveProfile(inspectAccess));
      on(overlay, 'password', () => leaveProfile(accountForm));
    };
    if (!enabled('profileEnabled') || !u.editable || (u.userid === 'root@pam' && user() !== 'root@pam')) {
      const reason = !enabled('profileEnabled') ? 'Profile editing is turned off in Atlas.'
        : u.userid === 'root@pam' && user() !== 'root@pam' ? 'Only root@pam can edit this profile.'
        : 'Atlas could not confirm the Proxmox User.Modify permission on /access/groups.';
      modal(esc(u.userid), actions + '<p class="mg-account-note">' + reason + '</p>' +
        meta([...identity, ...entries.map(([k, label]) => [label, u[k] || '—'])]));
      bind();
      return;
    }
    const inputs = entries
      .map(
        ([k, label]) =>
          `<label>${label}${
            k === 'comment'
              ? `<textarea name="comment" maxlength="512" rows="3">${esc(u[k])}</textarea>`
              : `<input type="${k === 'email' ? 'email' : 'text'}" maxlength="128" name="${k}" value="${esc(u[k])}">`
          }</label>`,
      )
      .join('');
    edit(
      u.userid,
      actions + heading + inputs,
      (data) => {
        const changed = entries.filter(([k]) => data[k] !== (u[k] || ''));
        if (!changed.length) throw Error('No profile changes to save.');
        const patch = Object.fromEntries(changed.map(([k]) => [k, data[k]]));
        return {
          prompt: 'Update contact information for ' + u.userid + '?',
          rows: changed.map(([k, label]) => [label, data[k] || 'Clear field']),
          action: 'Save profile',
          done: 'Profile updated',
          save: () => api('profile', { userid: u.userid, ...patch }),
          after: () => {
            overlay.close();
            if (usersView?.isConnected) users(usersView);
          },
        };
      },
      () => overlay.close(),
    );
    bind();
  }

  async function inspect(g) {
    if (!g) return;
    const title = g.name || (g.type === 'qemu' ? 'VM ' : 'LXC ') + g.vmid;
    modal(esc(title), `<div class="mg-info">${empty('Loading details…')}</div>`, 'drawer');
    const box = overlay.querySelector('.mg-info');
    let info;
    try {
      info = await api('inspect', target(g));
    } catch (err) {
      if (valid(box)) {
        box.innerHTML = empty(err.message) + command('again', 'Try again');
        on(box, 'again', () => inspect(g));
      }
      return;
    }
    if (!valid(box)) return;
    const { addresses, notes, digest, hardware: h, snapshots } = info,
      vm = g.type === 'qemu';
    const locked = config().protectedIds.includes(Number(g.vmid));
    const canCreate = enabled('snapshotEnabled') && !locked && !g.template && Array.isArray(snapshots);
    const canWrite = enabled('notesEnabled') && digest && notes.length <= 8000;
    const specs = [
      ['Node', g.node],
      ['Machine', (vm ? 'VM ' : 'LXC ') + g.vmid],
      ['CPUs', g.maxcpu ?? h.cores ?? '—'],
      ['Memory', bytes(g.maxmem)],
    ];
    if (h.ostype) specs.push(['OS type', h.ostype]);
    if (vm && digest) specs.push(['QEMU agent', info.agent ? 'Enabled' : 'Disabled']);
    box.innerHTML =
      `<div class="mg-head">${command('return', i('Monitor', 15) + 'Overview', 'textbtn')}
      <small>${esc(g.status)}</small></div>` +
      meta(specs) +
      section(
        'IP addresses',
        addresses.length ? meta(addresses.map((a) => [a.name, a.address])) : '<p>No addresses reported.</p>',
      ) +
      section(
        'Notes',
        `<p class="mg-notes">${esc(notes || (digest ? 'No notes yet.' : 'Notes unavailable.'))}</p>`,
        canWrite ? command('note', 'Edit notes') : '',
      ) +
      section(
        'Snapshots',
        snapshots === null
          ? '<p>Snapshots unavailable.</p>'
          : [
              locked ? '<p>Snapshot creation is locked for this machine.</p>' : '',
              [...snapshots]
                .sort((a, b) => b.snaptime - a.snaptime)
                .map(
                  (s) => `<div class="mg-snap"><strong>${esc(s.name)}</strong>
          <small>${s.snaptime ? esc(date(s.snaptime)) : '—'}</small>${s.description ? `<p>${esc(s.description)}</p>` : ''}</div>`,
                )
                .join('') || '<p>No snapshots yet.</p>',
            ].join(''),
        canCreate ? command('snapshot', 'Create snapshot') : '',
      );
    on(box, 'return', () => showGuest(g));
    const back = () => inspect(g);
    const guest = title + ' (' + g.vmid + ' on ' + g.node + ')';
    on(box, 'note', () =>
      edit(
        'Edit notes',
        `<p>${esc(guest)}</p><label>Notes<textarea name="description" maxlength="8000" rows="10">${esc(notes)}</textarea></label>`,
        ({ description }) => {
          if (description === notes) throw Error('No changes to save.');
          return {
            prompt: 'Replace notes on ' + guest + '?',
            rows: [['Notes', description || 'Clear notes']],
            action: 'Save notes',
            done: 'Notes saved',
            save: () => api('notes', { ...target(g), digest, description }),
            after: back,
          };
        },
        back,
      ),
    );
    on(box, 'snapshot', () =>
      edit(
        'Create snapshot',
        `<p>${esc(guest)}</p>
      <label>Snapshot name<input required name="snapname" maxlength="39" placeholder="before_update" autocapitalize="none"></label>
      <label>Description<textarea name="description" rows="3" maxlength="500"></textarea></label>`,
        ({ snapname, description }) => {
          if (!/^[A-Za-z][A-Za-z0-9_-]{0,38}$/.test(snapname) || snapname === 'current')
            throw Error(
              'Start with a letter and use letters, numbers, underscores or hyphens. The name current is reserved.',
            );
          if (snapshots.some((s) => s.name === snapname)) throw Error('This snapshot name is already in use.');
          return {
            prompt: 'Create a snapshot of ' + guest + '? This uses storage and may briefly pause the machine.',
            rows: [
              ['Name', snapname],
              ['Description', description || '—'],
            ],
            action: 'Create snapshot',
            done: 'Snapshot requested. Check Task history for completion.',
            save: () => api('snapshot', { ...target(g), snapname, description }),
            after: () => {
              back();
              refresh();
            },
          };
        },
        back,
      ),
    );
  }

  function destroy() {
    generation++;
    latest++;
    roster = null;
    usersView = null;
  }
  return { users, inspect, destroy };
}
