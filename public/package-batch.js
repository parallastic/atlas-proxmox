import { createElement as h, createPortal, flushSync, useEffect, useLayoutEffect, useRef, useState } from './react.js';
import { Icon } from './react-ui.js';
import { disabledProps } from './page-help.js';

const icon = (name, size = 15) => h(Icon, { name, size });
const btn = (id, label, onClick, props = {}, symbol) =>
  h('button', { type: 'button', className: 'thin', 'data-batch': id, onClick, ...props }, symbol && icon(symbol), label);
const count = (n, label) => n + ' ' + label + (n === 1 ? '' : 's');
const attention = n => n + (n === 1 ? ' needs' : ' need') + ' attention';
const title = t => t.type === 'node' ? t.node + ' · Host'
  : (t.name || 'Unnamed') + ' · ' + (t.type === 'lxc' ? 'LXC ' : 'VM ') + t.vmid;
const phase = { starting: 'Starting', refresh: 'Refreshing lists', upgrade: 'Upgrading', complete: 'Finishing' };
const state = t => t.state === 'running' ? phase[t.phase] || 'Running'
  : ({ queued: 'Queued', succeeded: 'Succeeded', failed: 'Failed', unknown: 'Check machine', skipped: 'Skipped' })[t.state];
const busy = job => job && job.state !== 'finished';
const eligible = t => !t.reason && (t.type === 'lxc' || t.type === 'node');
const maxTargets = 128;
const complete = t => t.state !== 'queued' && t.state !== 'running';

// Finished output is immutable. Avoid refetching every finished console on
// each tick and never merge across a different batch or machine.
function pollBody(job) {
  const index = job.targets.findIndex(t => !complete(t));
  return { id: job.id, completed: index === -1 ? job.targets.length : index };
}
function restoreLogs(job, data) {
  if (!data.id || data.id !== job?.id) return data;
  return { ...data, targets: data.targets.map((t, i) => {
    const prev = job.targets[i];
    return !Object.hasOwn(t, 'log') && prev?.key === t.key && complete(prev) ? { ...t, log: prev.log } : t;
  }) };
}

function BatchDialog({ title, close, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    el.showModal();
    return () => el.close();
  }, []);
  return createPortal(h('dialog', { ref, className: 'ub-dialog', 'aria-labelledby': 'ub-title', onClose: close },
    h('div', { className: 'modalhead' }, icon('ServerCog', 19), h('h2', { id: 'ub-title' }, title),
      btn('close', null, close, { className: 'ib', 'aria-label': 'Close package updates' }, 'X')),
    children), document.body);
}

function Review({ plan, close, start, machine, resume, access }) {
  const [mode, setMode] = useState(resume?.mode || 'upgrade');
  const [scope, setScope] = useState(resume?.scope || '');
  const [confirm, setConfirm] = useState(false);
  const heading = useRef(null);
  useLayoutEffect(() => { heading.current.focus(); }, [confirm]);
  const { targets } = plan;
  const nodes = [...new Set(targets.map(t => t.node))];
  const available = scope ? targets.filter(t => t.node === scope) : targets;
  const containers = available.filter(t => t.type === 'lxc' && eligible(t));
  const current = machine && available.find(t => t.node === machine.node && t.type === machine.type &&
    t.vmid === machine.vmid && eligible(t));
  const [chosen, setChosen] = useState(() => new Set(resume
    ? available.filter(t => eligible(t) && resume.selected.some(prev =>
      prev.key === t.key && prev.node === t.node && prev.name === t.name)).map(t => t.key)
    : containers.map(t => t.key)));
  const selected = available.filter(t => eligible(t) && chosen.has(t.key));
  const hosts = selected.filter(t => t.type === 'node').length;
  const selectedNodes = new Set(selected.map(t => t.node)).size;
  const includeAll = containers.length > 0 && containers.every(t => chosen.has(t.key));
  const limit = !selected.length ? 'Choose at least one available machine.'
    : selected.length > maxTargets ? 'Choose up to ' + maxTargets + ' machines per run.' : '';
  const upgrading = mode === 'upgrade';
  const change = (items, on) => {
    const next = new Set(chosen);
    for (const t of items) on ? next.add(t.key) : next.delete(t.key);
    setChosen(next);
  };
  function changeScope(node) {
    // A hidden selection must never receive an update. Changing scope always
    // starts a fresh review, with each Proxmox host explicitly opted out.
    setScope(node);
    setChosen(new Set(targets.filter(t => (!node || t.node === node) && t.type === 'lxc' && eligible(t)).map(t => t.key)));
  }
  const grouped = new Map();
  for (const t of confirm ? selected : available) {
    if (!grouped.has(t.node)) grouped.set(t.node, []);
    grouped.get(t.node).push(t);
  }
  return h('div', { className: 'ub-view' },
    confirm
      ? h('div', { className: 'ub-intro' },
        h('h3', { ref: heading, tabIndex: -1 }, upgrading ? 'Refresh lists and install upgrades?' : 'Refresh package lists only?'),
        h('p', null, count(selected.length, 'machine') + ' across ' + count(selectedNodes, 'node') +
          ' · ' + count(hosts, 'host') + ' included. Machines run one at a time, with hosts last.'),
        h('p', { className: 'ub-notice' }, icon('TriangleAlert'),
          upgrading
            ? 'Services may restart and disconnect users. Check backups first. Atlas won’t remove packages, run a full upgrade or reboot machines.'
            : 'APT will download repository metadata. No packages will be installed.'))
      : h('div', { className: 'ub-intro' },
        h('h3', { ref: heading, tabIndex: -1 }, 'Choose machines and an action'),
        h('p', null, resume ? 'Connected. Select any additional machines to include.'
          : 'The selection starts with eligible LXCs across all nodes. Include Proxmox hosts individually.'),
        h('div', { className: 'ub-modes' }, [
          ['upgrade', 'Upgrade packages', 'Refresh lists and upgrade installed packages.'],
          ['refresh', 'Refresh lists only', 'Download the latest package information.'],
        ].map(([value, label, hint]) => h('label', { key: value },
          h('input', { type: 'radio', name: 'ub-mode', value, checked: mode === value, onChange: () => setMode(value) }),
          h('span', null, h('strong', null, label), h('small', null, hint))))),
        h('div', { className: 'ub-tools' },
          h('div', { className: 'select' },
            h('select', { value: scope, 'aria-label': 'Nodes to update', onChange: e => changeScope(e.target.value) },
              h('option', { value: '' }, 'All nodes'), nodes.map(n => h('option', { key: n, value: n }, n))),
            icon('ChevronDown')),
          h('div', { className: 'controls' },
            current && btn('only', 'Only ' + title(current), () => setChosen(new Set([current.key])), { className: 'thin ub-only' }),
            btn('containers', includeAll ? 'Deselect LXCs' : 'Select eligible LXCs', () => change(containers, !includeAll),
              { className: 'textbtn', ...disabledProps(!containers.length && 'No eligible LXCs on these nodes.') })))),
    h('div', { className: 'ub-targets', key: confirm ? 'confirm' : 'select', role: 'region', 'aria-label': 'Machines', tabIndex: 0 },
      !grouped.size && h('p', { className: 'ub-notice' }, 'No machines were found. Check your Proxmox connection.'),
      [...grouped.entries()].map(([node, items]) => h('section', { key: node },
        h('h4', null, icon('Server'), node,
          !confirm && items.filter(t => t.type === 'node' && t.access).map(t =>
            btn('access', t.access === 'setup' ? 'Set up host access' : 'Connect host',
              () => access(t, { mode, scope, selected }), { key: t.key, className: 'textbtn' }))),
        items.map(t => h(confirm ? 'div' : 'label', { key: t.key, className: 'ub-target' },
          !confirm && h('input', { type: 'checkbox', 'aria-label': title(t) + ' on ' + t.node, 'data-target': t.key,
            checked: chosen.has(t.key), onChange: e => change([t], e.target.checked),
            ...disabledProps(t.reason || (!eligible(t) && 'This machine does not support batch updates.')) }),
          icon(t.type === 'node' ? 'Server' : t.type === 'lxc' ? 'Box' : 'Monitor'),
          h('span', null, title(t)),
          !eligible(t) ? h('small', null, t.reason || 'Unsupported machine type')
            : t.type === 'node' && h('small', { className: 'ub-host' }, 'Proxmox host')))))),
    h('div', { className: 'ub-foot' },
      h('span', { role: 'status' }, limit || count(selected.length, 'machine') + ' selected'),
      btn('back', confirm ? 'Back' : 'Cancel', confirm ? () => setConfirm(false) : close),
      confirm
        ? btn('start', upgrading ? 'Install upgrades' : 'Refresh lists',
          () => start({ review: plan.review, mode, targets: selected.map(t => t.key), confirm: true }),
          { className: 'primary', ...disabledProps(limit) }, 'Play')
        : btn('review', 'Review', () => setConfirm(true), { className: 'primary', ...disabledProps(limit) }, 'MoveRight')));
}

function Output({ target: t, focus, shell }) {
  const output = useRef(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    if (follow.current) output.current.scrollTop = output.current.scrollHeight;
  }, [t.log]);
  return h('section', { className: 'ub-output', 'aria-label': title(t) + ' on ' + t.node },
    h('div', { className: 'ub-caption' },
      h('div', null, h('strong', null, title(t)), h('small', null, t.node, ' · ',
        h('span', { 'data-state': t.state }, state(t)), t.exitCode != null && ' · Exit ' + t.exitCode)),
      focus && btn('focus', null, focus, { className: 'ib', title: 'Focus output', 'aria-label': 'Focus ' + title(t) }, 'Maximize2'),
      shell && btn('shell', null, shell, { className: 'ib', title: 'Open interactive console', 'aria-label': 'Open console for ' + title(t) }, 'SquareTerminal')),
    h('pre', { tabIndex: 0, ref: output, 'aria-label': 'Package output for ' + title(t),
      onScroll: e => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 10;
      } },
      t.log || (t.state === 'queued' ? 'Waiting for earlier machines…'
        : t.state === 'running' ? 'Waiting for output…' : 'No output recorded.')),
    (t.message || t.rebootRequired) && h('div', { className: 'ub-note' },
      t.message && h('p', { 'data-state': t.state }, t.message),
      t.rebootRequired && h('p', { className: 'ub-host' }, 'Reboot required. Schedule it separately.')));
}

function Progress({ model, job, stop, close, pending, recheck }) {
  const { targets } = job;
  const active = busy(job);
  const [all, setAll] = useState(targets.length > 1 && targets.length <= 4);
  const [focus, setFocus] = useState(null);
  const current = targets.find(t => t.state === 'running');
  const failed = targets.filter(t => t.state === 'failed' || t.state === 'unknown');
  const done = targets.filter(complete).length;
  const skipped = targets.filter(t => t.state === 'skipped').length;
  const canRecheck = recheck && targets.some(t => t.node === model.node && ['succeeded', 'failed'].includes(t.state) &&
    model.machines.some(g => t.type === g.type && t.vmid === g.vmid));
  const selected = targets.find(t => t.key === focus) || current || failed[0] || targets[0];
  const currentButton = useRef(null);
  useLayoutEffect(() => {
    currentButton.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected.key, all]);
  const show = t => { setFocus(t.key); setAll(false); };
  const open = (fn, value) => { flushSync(close); fn(value); };
  function switchPane(event) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const buttons = event.currentTarget.querySelectorAll('button');
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? targets.length - 1
      : (targets.indexOf(selected) + (event.key === 'ArrowDown' ? 1 : -1) + targets.length) % targets.length;
    show(targets[next]);
    buttons[next].focus();
  }
  return h('div', { className: 'ub-view' },
    h('div', { className: 'ub-intro' },
      h('div', { className: 'ub-tools' },
        h('h3', { role: 'status' }, job.mode === 'refresh' ? 'Refresh lists' : 'Package upgrades', ' · ',
          active ? done + ' / ' + targets.length + ' finished' : 'Finished'),
        h('div', { className: 'controls' },
          targets.length > 1 && btn('layout', all ? 'Focused view' : 'Open all', () => setAll(!all), {},
            all ? 'SquareTerminal' : 'LayoutDashboard'),
          model.openAllPackageShells && targets.length > 1 && btn('shells', 'Open all shells',
            () => open(model.openAllPackageShells, targets),
            disabledProps(targets.length > 12 && 'The workspace fits 12 consoles. Open individual shells from the output panes.'), 'SquareTerminal'))),
      h('div', { className: 'ub-total', role: 'status' },
        h('span', { 'data-state': 'succeeded' }, done - failed.length - skipped, ' succeeded'),
        h('span', { 'data-state': failed.length ? 'failed' : '' }, attention(failed.length)),
        h('span', null, skipped, ' skipped'),
        current && !all && focus && current !== selected && btn('follow', 'Follow current', () => setFocus(null), { className: 'textbtn' })),
      h('progress', { 'aria-label': 'Finished machines', value: done, max: targets.length })),
    h('div', { className: all ? 'ub-grid' : 'ub-focus' },
      !all && targets.length > 1 && h('div', { className: 'ub-list', role: 'group', 'aria-label': 'Switch terminal output',
        onKeyDown: switchPane }, targets.map(t =>
        h('button', { key: t.key, type: 'button', ref: selected === t ? currentButton : null,
          onClick: () => show(t), 'aria-pressed': selected === t },
          h('span', null, title(t)), h('small', null, t.node, ' · ', h('span', { 'data-state': t.state }, state(t)))))),
      (all ? targets : [selected]).map(t => h(Output, { key: t.key, target: t,
        focus: all && (() => show(t)), shell: model.openPackageShell && (() => open(model.openPackageShell, t)) }))),
    h('div', { className: 'ub-foot' },
      h('span', null, active ? 'Closing this view leaves the update running.' : 'Check again to see current package versions.'),
      !active && canRecheck && btn('recheck', 'Recheck ' + model.node, () => open(recheck, job.targets), {}, 'RefreshCw'),
      active && btn('stop', job.state === 'stopping' ? 'Stopping…' : 'Stop after current', stop,
        disabledProps(job.state === 'stopping' || pending === 'stop' ? 'Waiting for this machine to finish.' : ''), 'CircleStop'),
      btn('done', active ? 'Hide' : 'Done', close)));
}

// Keep the shortcut separate from the fleet chooser. It has no upgrade mode
// or default selection, even when a machine disappears during review.
function RefreshReview({ plan, machine, close, start }) {
  const target = plan.targets.find(t => t.type === machine.type && t.node === machine.node &&
    t.vmid === machine.vmid && (t.type === 'node' || t.name === (machine.name ?? '')));
  const reason = target ? target.reason : 'The machine changed. Refresh the inventory and try again.';
  return h('div', { className: 'ub-view ub-refresh' },
    h('div', { className: 'ub-intro' },
      h('h3', null, title(machine), machine.vmid ? ' · ' + machine.node : ''),
      h('p', null, reason || 'Download the latest package lists and check this machine again. No packages will be installed.')),
    h('div', { className: 'ub-foot' },
      btn('back', reason ? 'Close' : 'Cancel', close),
      target && eligible(target) && btn('start', 'Refresh lists', () =>
        start({ review: plan.review, mode: 'refresh', targets: [target.key], confirm: true }),
      { className: 'primary' }, 'RefreshCw')));
}

export function usePackageBatch({ model, machine, checking, invalidate, recheck, verify }) {
  const { helpers, active } = model;
  const config = helpers.config?.() || {};
  const denied = helpers.user?.() !== 'root@pam' ? 'Package updates require root@pam.'
    : config.packageBatchEnabled !== true && (config.packageBatchReason || 'Enable Host Shell and package updates for this installation.');
  const [view, setView] = useState('');
  const [plan, setPlan] = useState(null);
  const [job, setJob] = useState(null);
  const [pending, setPending] = useState(denied ? '' : 'status');
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const sending = useRef(false);
  const resume = useRef(null);
  const [single, setSingle] = useState(null);
  const follow = useRef(null);
  const close = () => {
    resume.current = null;
    if (view === 'plan') {
      sequence.current++;
      setPending('');
      setPlan(null);
      setError('');
    }
    setView('');
  };
  function access(t, selection) {
    flushSync(close);
    if (t.access === 'setup') return helpers.setupNode(t.node);
    helpers.connectNode(t.node, () => {
      if (!active()) return;
      if (t.node === model.node) verify();
      resume.current = selection;
      send('plan');
    });
  }

  // Only a click on the final confirmation can send a start request. On a
  // timeout the command may already have been accepted, so only query status.
  async function send(op, body = {}) {
    if (!active() || denied || sending.current) return;
    const request = ++sequence.current;
    sending.current = op === 'start' || op === 'stop';
    setPending(op);
    setError('');
    if (op === 'plan') {
      setPlan(null);
      setView('plan');
    } else if (op === 'start') {
      follow.current = single ? { key: body.targets[0] } : null;
      resume.current = null;
      setJob(null);
      setView('run');
    }
    try {
      const data = await helpers.request('/api/updates/' + op, body);
      if (request !== sequence.current || !active()) return;
      if (op === 'plan') setPlan(data);
      else {
        setJob(data.id ? restoreLogs(job, data) : null);
        if (op === 'start' && follow.current) follow.current.id = data.id;
        if (data.state === 'finished') {
          invalidate(data);
          const expected = follow.current;
          follow.current = null;
          const t = data.targets[0];
          if (expected?.id && expected.id === data.id && data.mode === 'refresh' && data.targets.length === 1 &&
              t.key === expected.key && t.state === 'succeeded' && recheck) {
            setView('');
            recheck(data.targets);
          }
        }
      }
    } catch (e) {
      if (request !== sequence.current || !active()) return;
      setError(e.message || 'Package update request failed.');
    } finally {
      if (request === sequence.current) {
        sending.current = false;
        setPending('');
      }
    }
  }
  useLayoutEffect(() => {
    if (!denied) send('status');
    return () => { sequence.current++; };
  }, [model, denied]);
  useEffect(() => {
    if (denied || !busy(job) || pending || error) return;
    const timer = setTimeout(() => send('status', pollBody(job)), 2000);
    return () => clearTimeout(timer);
  }, [job, pending, error, denied]);

  const running = busy(job);
  const reason = denied || (checking && 'Wait for the current package check to finish.') ||
    (pending && 'Waiting for Atlas to respond.');
  const remaining = job?.targets.filter(t => !complete(t)).length;
  const needsReview = job?.targets.filter(t => ['failed', 'unknown'].includes(t.state)).length;
  const outputLabel = error ? 'Check status' : running ? 'View progress · ' + remaining + ' left'
    : needsReview ? 'Last run · ' + attention(needsReview) : 'Last run';
  function planFor(target) {
    if (reason || error || running || sending.current) return;
    setSingle(target);
    send('plan');
  }
  const controls = [
    (job || error) && btn('output', outputLabel,
      () => setView('run'), { key: 'output' }, 'SquareTerminal'),
    !running && btn('open', 'Update all', () => planFor(null), {
      key: 'open', className: 'primary', ...disabledProps(reason || (error && 'Check the previous request before starting again.')),
    }, 'Download'),
    view && h(BatchDialog, { key: 'dialog', close,
      title: view !== 'plan' ? 'Package output' : single ? 'Refresh package lists?' : 'Update packages' },
      error && view === 'plan' ? h('div', { className: 'ub-intro', role: 'alert' },
        h('h3', null, 'Couldn’t load machines'), h('p', null, error),
        btn('retry', 'Try again', () => send('plan'), {}, 'RefreshCw'))
        : error ? h('div', { className: 'ub-intro', role: 'alert' }, h('h3', null, 'Couldn’t confirm the package status'),
        h('p', null, error), h('p', null, 'Check the latest status before starting another update.'),
        btn('status', 'Check status', () => { setView('run'); send('status'); }, {}, 'RefreshCw'))
        : view === 'plan' && plan && single ? h(RefreshReview, { plan, machine: single, close, start: body => send('start', body) })
        : view === 'plan' && plan ? h(Review, { plan, close, machine, access, resume: resume.current, start: body => send('start', body) })
        : view === 'run' && job ? h(Progress, { model, job, close, pending, recheck, stop: () => send('stop', { id: job.id }) })
        : h('div', { className: 'ub-intro', role: 'status' }, pending ? 'Checking machines…' : 'No package updates recorded for this session.')),
  ];
  return { controls, denied, refresh: () => planFor(machine),
    blocked: reason || (running && 'Wait for the current job to finish.') || (error && 'Check the previous request first.') };
}
