export function createManagement({
  i,
  esc,
  bytes,
  toast,
  request,
  config,
  demo,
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
  const samples = new Map();
  let roster,
    usersView,
    generation = 0,
    latest = 0;
  const valid = (el) => overlay.open && overlay.contains(el);
  const enabled = (key) => demo || config()[key];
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

  function sample(g) {
    if (!samples.has(g.vmid))
      samples.set(g.vmid, {
        hardware: {
          cores: g.maxcpu,
          memory: g.maxmem / 1048576,
          ostype: g.type === 'qemu' ? 'l26' : 'debian',
          arch: 'amd64',
        },
        notes: 'Managed in the demo lab. Check service health before maintenance.',
        addresses:
          g.status === 'running'
            ? [{ name: g.type === 'qemu' ? 'ens18' : 'eth0', address: '192.0.2.' + g.vmid }]
            : [],
        snapshots: [
          {
            name: 'before_update',
            description: 'Before the last package update',
            snaptime: Math.floor(Date.now() / 1000) - 86400,
          },
        ],
        digest: 'sample',
      });
    return samples.get(g.vmid);
  }

  function users(el) {
    usersView = el;
    el.innerHTML = `<section class="card mg-accounts"><div class="panelhead">
      <h2>Proxmox accounts</h2>${command('switch', i('LogIn', 16) + 'Switch account')}
      </div><div class="mg-list">${empty('Loading accounts…')}</div></section>`;
    on(el, 'switch', switchAccount);
    if (roster) showAccounts();
    const token = ++latest;
    if (demo) {
      roster ??= [
        {
          userid: user(),
          firstname: 'Alex',
          lastname: 'Demo',
          email: 'demo@example.com',
          comment: 'Lab administrator',
        },
        { userid: 'operator@pve', firstname: 'Jules', lastname: 'Rios', email: 'jules@example.com' },
        { userid: 'backup@pve', comment: 'Backup service' },
        { userid: 'training@pve', enable: 0, comment: 'Training lab' },
      ];
      showAccounts();
      return;
    }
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
      });
  }

  function showAccounts() {
    if (!usersView?.isConnected) return;
    const list = usersView.querySelector('.mg-list');
    const rows = [...roster].sort(
      (a, b) => Number(b.userid === user()) - Number(a.userid === user()) || a.userid.localeCompare(b.userid),
    );
    const total = rows.filter((u) => state(u) === 'Enabled').length;
    list.innerHTML =
      `<div class="mg-summary">${total} enabled · ${rows.length} visible${demo || rows.some((u) => u.editable) ? '' : ' · Read only'}</div>` +
      (rows
        .map(
          (u, index) => `<button class="mg-row" data-mg-user="${index}" type="button">
        <span class="avatar">${esc(u.userid[0].toUpperCase())}</span>
        <span><strong>${esc(u.userid)}</strong><small>${esc([u.firstname, u.lastname].filter(Boolean).join(' ') || u.comment || 'No display name')}</small></span>
        <span class="mg-email">${esc(u.email || '—')}</span>
        <span class="status ${state(u) === 'Enabled' ? 'ok' : ''}"><b></b>${state(u)}</span>${i('ChevronRight', 16)}
      </button>`,
        )
        .join('') || empty('No accounts are visible.'));
    list.onclick = (e) => {
      const b = e.target.closest('[data-mg-user]');
      if (b) profile(rows[Number(b.dataset.mgUser)]);
    };
  }

  function switchAccount() {
    const session = generation;
    modal(
      'Switch account?',
      `<p>Sign out of ${esc(user())} and return to the Proxmox sign-in screen. Active consoles and file sessions will close. Unsaved edits will be lost and unfinished uploads may be interrupted.</p>
      ${demo ? '<p>This is a simulation. Your demo session will stay open.</p>' : ''}
      <div class="power">${command('cancel', 'Cancel')}${command('signout', 'Sign out and switch', 'primary')}</div><p role="alert"></p>`,
    );
    const form = overlay.querySelector('.modalbody');
    on(form, 'cancel', () => overlay.close());
    on(form, 'signout', async (e) => {
      if (demo) {
        overlay.close();
        toast('Simulated sign-out. Demo session retained.');
        return;
      }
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
      set.hidden = true;
      review.hidden = false;
      review.innerHTML = `<p>${esc(plan.prompt)}${demo ? ' Only demo data will change.' : ''}</p>
        ${meta(plan.rows)}<div class="power">${command('back', 'Back')}${command('save', plan.action, 'primary')}</div>`;
      on(review, 'back', () => {
        set.hidden = false;
        review.hidden = true;
        error.textContent = '';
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
    if (!enabled('profileEnabled') || (!demo && !u.editable)) {
      modal(
        esc(u.userid),
        meta([
          ['Status', state(u)],
          ['Expires', u.expire > 0 ? date(u.expire) : 'Never'],
          ...entries.map(([k, label]) => [label, u[k] || '—']),
        ]),
      );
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
      `<p>${state(u)} · ${u.expire > 0 ? 'Expires ' + esc(date(u.expire)) : 'No expiration'}</p>${inputs}`,
      (data) => {
        const changed = entries.filter(([k]) => data[k] !== (u[k] || ''));
        if (!changed.length) throw Error('No profile changes to save.');
        const patch = Object.fromEntries(changed.map(([k]) => [k, data[k]]));
        return {
          prompt: 'Update contact information for ' + u.userid + '?',
          rows: changed.map(([k, label]) => [label, data[k] || 'Clear field']),
          action: 'Save profile',
          done: 'Profile updated',
          save: () => (demo ? Object.assign(u, patch) : api('profile', { userid: u.userid, ...patch })),
          after: () => {
            overlay.close();
            if (usersView?.isConnected) users(usersView);
          },
        };
      },
      () => overlay.close(),
    );
  }

  async function inspect(g) {
    if (!g) return;
    const title = g.name || (g.type === 'qemu' ? 'VM ' : 'LXC ') + g.vmid;
    modal(esc(title), `<div class="mg-info">${empty('Loading details…')}</div>`, 'drawer');
    const box = overlay.querySelector('.mg-info');
    let info;
    try {
      info = demo ? sample(g) : await api('inspect', target(g));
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
    if (vm && !demo && digest) specs.push(['QEMU agent', info.agent ? 'Enabled' : 'Disabled']);
    box.innerHTML =
      `<div class="mg-head">${command('return', i('Monitor', 15) + 'Overview', 'textbtn')}
      <small>${demo ? 'Sample data' : esc(g.status)}</small></div>` +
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
            save: () => (demo ? (info.notes = description) : api('notes', { ...target(g), digest, description })),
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
            done: demo ? 'Demo snapshot created' : 'Snapshot requested. Check Task history for completion.',
            save: () =>
              demo
                ? snapshots.unshift({ name: snapname, description, snaptime: Math.floor(Date.now() / 1000) })
                : api('snapshot', { ...target(g), snapname, description }),
            after: () => {
              back();
              if (!demo) refresh();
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
    samples.clear();
  }
  return { users, inspect, destroy };
}
