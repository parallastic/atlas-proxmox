import { disabledProps } from './page-help.js';
import { createElement as h, createRoot, flushSync, memo, useLayoutEffect, useMemo, useRef, useState } from './react.js';
import { Icon } from './react-ui.js';
import { reveal } from './motion.js';
import { usePackageBatch } from './package-batch.js';

const now = () => Math.floor(Date.now() / 1000);
const stamp = (t) => (t ? new Date(t * 1000).toLocaleString() : '—');
// APT keeps the repository's timestamp when an index hasn't changed.
const listTime = r => Math.max(r.metadata || 0, r.refreshed || 0);
const oldLists = r => r.metadata && (r.metadataState === 'stale' || now() - listTime(r) > 172800);
const age = r => Math.max(48, Math.floor((now() - listTime(r)) / 3600)) + ' hours';
const onlyOldLists = r => !!r && oldLists(r) && !r.incomplete && !r.issues?.length &&
  r.checked && now() - r.checked <= 86400 && r.packageCount === r.packages.length;

function verification(r) {
  const list = [];
  if (!r.metadata || r.metadataState === 'missing')
    list.push('Can’t tell when APT last updated its lists. Check the package lists and the machine’s clock.');
  else if (oldLists(r)) list.push('Package lists are ' + age(r) + ' old. Refresh them on this machine.');
  if (now() - r.checked > 86400) list.push('Last checked over 24 hours ago. Select “Check now” to refresh.');
  if (r.issues?.length) list.push(...r.issues);
  if (!list.length && !r.verified)
    list.push('APT could not verify the local package versions. Check the machine’s package database.');
  return list;
}

// Compact, local-only probe reports stay in memory for this sign-in.
const reportStale = (r) =>
  !r.metadata ||
  r.metadataState !== 'fresh' ||
  oldLists(r) ||
  !r.checked ||
  now() - r.checked > 86400;
const reportIssue = (r) => !!r && (r.error || reportStale(r) || !r.verified || r.partial);
const sourceName = (s) => [s.origin, s.archive].filter(Boolean).join(' · ') || 'Unnamed repository';
function packageDetails(r) {
  const held = new Set(r.holds || []);
  const updates = new Map();
  const sources = new Map();
  const issues = new Map();
  for (const msg of r.issues || []) {
    const [pkg, description] = msg.split(' · ');
    if (description) issues.set(pkg, description);
  }
  for (const p of r.packages) {
    if (p.held) held.add(p.name);
    const repos = (r.provenance?.[p.name] || []).map((n) => r.sources?.[n]).filter(Boolean);
    // An older host helper only knows whether an issue was detected. It
    // cannot report repository details, so avoid inventing a source or trust.
    const trust = repos.some((s) => s.trusted) ? 'Trusted' : repos.length ? 'Untrusted' : 'Unknown';
    const note = [
      p.security ? 'Security' : '',
      p.held ? 'Held' : '',
      issues.has(p.name) || trust === 'Untrusted' ? 'Verify' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const source = repos.map(sourceName).join(', ');
    const entry = {
      name: p.name,
      security: !!p.security,
      held: !!p.held,
      verify: issues.has(p.name) || trust === 'Untrusted',
      update: true,
      source,
      trust,
      notes: note,
    };
    updates.set(p.name, { ...entry, cells: [p.name, p.installed, p.candidate, note || '—'] });
    sources.set(p.name, { ...entry, cells: [p.name, p.candidate, source || 'Not reported', trust] });
  }
  const installed = (r.inventory || []).map(([pkg, v]) => {
    const update = updates.get(pkg);
    const state = [
      held.has(pkg) ? 'Held' : '',
      update?.security ? 'Security' : '',
      update?.cells[2],
      issues.has(pkg) ? 'Verify' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    return {
      name: pkg,
      update: !!update,
      security: !!update?.security,
      held: held.has(pkg),
      verify: issues.has(pkg),
      cells: [pkg, v, state || '—'],
    };
  });
  const history = (r.history || []).map((p) => ({
    name: p.name,
    install: p.from === '<none>',
    cells: [p.name, p.from === '<none>' ? 'New install' : p.from, p.to, p.date],
  }));
  return { available: [...updates.values()], installed, history, sources: [...sources.values()] };
}

const headings = {
  available: ['Package', 'Installed', 'Available', 'Notes'],
  installed: ['Package and architecture', 'Installed version', 'Candidate / status'],
  history: ['Package', 'Previous', 'Installed then', 'Machine time'],
  sources: ['Package', 'Candidate', 'APT source', 'Trust'],
};
const tabs = {
  available: 'Available',
  installed: 'Installed',
  history: 'Update history',
  sources: 'Sources',
};
const brief = (r) => {
  if (!r) return 'Not checked';
  if (r.error) return 'Check failed';
  if (onlyOldLists(r)) return 'Lists ' + age(r) + ' old' + (r.packageCount ? ' · ' + r.packageCount + ' found' : '');
  if (reportIssue(r))
    return 'Needs verification' + (r.packageCount ? ' · ' + r.packageCount + ' found' : '');
  const security = r.packages.filter((p) => p.security).length;
  return r.packageCount + ' available' + (security ? ' · ' + security + ' security' : '');
};
const matches = (r, filter) => {
  if (filter === 'all') return true;
  if (filter === 'unchecked') return !r;
  if (filter === 'failed') return !!r?.error;
  if (filter === 'refresh') return !!r && !!oldLists(r);
  if (filter === 'verify') return !!reportIssue(r) && !onlyOldLists(r);
  if (!r || r.error) return false;
  if (filter === 'updates') return r.packageCount > 0;
  if (filter === 'held') return !!r.holds?.length || r.packages.some((p) => p.held);
  return r.packages.some((p) => p.security);
};
const packageFilters = {
  available: { all: 'All updates', security: 'Security', held: 'Held', verify: 'Needs verification' },
  installed: {
    all: 'All installed',
    update: 'Update found',
    held: 'Held',
    security: 'Security',
    verify: 'Needs verification',
  },
  history: { all: 'All changes', install: 'New installs', upgrade: 'Upgrades' },
  sources: { all: 'All sources', Trusted: 'Trusted', Untrusted: 'Untrusted', Unknown: 'Unknown' },
};

const scopes = {
  all: 'All machines', updates: 'Updates found', security: 'Security updates', held: 'Held packages',
  refresh: 'Old lists', verify: 'Needs verification', failed: 'Check failed', unchecked: 'Not checked',
};
const sorting = { default: 'Recommended', name: 'Name A–Z', reverse: 'Name Z–A' };
const commands = [
  ['Refresh package lists', 'apt-get update'],
  ['Preview upgrades and removals', 'apt-get -s dist-upgrade'],
  ['Inspect source priorities', 'apt-cache policy'],
  ['Show held packages', 'apt-mark showhold'],
];
const resetFilters = (mode, query = '') => ({ mode, query, filter: 'all', sort: 'default' });
const icon = (name, size = 15) => h(Icon, { name, size });
function action(id, title, onClick, props = {}, symbol = null) {
  return h('button', { type: 'button', className: 'thin', 'data-hr': id, onClick, ...props }, symbol, title);
}
function search(title, value, change) {
  return h('label', { className: 'filter' }, icon('Search', 16),
    h('input', { type: 'search', autoComplete: 'off', placeholder: title, 'aria-label': title,
      value, onInput: e => {
        const text = e.currentTarget.value;
        flushSync(() => change(text));
      } }));
}
function picker(id, title, options, value, change) {
  return h('div', { className: 'select' },
    h('select', { id, 'aria-label': title, value, onChange: e => change(e.currentTarget.value) },
      Object.entries(options).map(([key, text]) => h('option', { key, value: key }, text))),
    icon('ChevronDown', 14));
}

function Coverage({ reports, scope, narrow }) {
  const checked = reports.filter(r => r && !r.error).length;
  const totals = [
    ['all', 'Checked', checked + ' / ' + reports.length],
    ['updates', 'With updates'],
    ['security', 'Security updates'],
    ['held', 'With holds'],
    ['refresh', 'Old lists'],
    ['verify', 'Needs verification'],
  ];
  return h('div', { className: 'hr-counts hr-coverage', 'aria-label': 'Filter machines by package status' },
    totals.map(([id, text, count]) =>
      h('button', { key: id, type: 'button', 'data-scope': id, 'aria-pressed': scope === id,
        onClick: () => narrow(id, '') },
        h('b', null, count ?? reports.filter(r => matches(r, id)).length), text)));
}

function Targets({ model, reports, visible, selected, pending, scope, query, narrow, choose }) {
  const list = useRef(null);
  useLayoutEffect(() => {
    list.current.scrollTop = 0;
    reveal(list.current);
  }, [scope, query]);
  return h('div', { className: 'hr-targets' },
    h('div', { className: 'hr-target-controls' },
      search('Machine or ID', query, text => narrow(scope, text)),
      picker('updateScope', 'Machine status', scopes, scope, id => narrow(id, query))),
    h('div', { className: 'hr-machines', ref: list, role: 'region', 'aria-label': 'Machines', tabIndex: 0 },
      model.machines.map((g, idx) => {
        const r = reports[idx];
        const tone = r?.error ? 'hr-red' : onlyOldLists(r) && !r.packageCount ? ''
          : reportIssue(r) || r?.packageCount ? 'hr-amber' : r ? 'hr-green' : '';
        return h('button', {
          key: idx, type: 'button', className: 'hr-check' + (idx === pending ? ' hr-checking' : ''),
          'data-machine': idx, 'data-check-id': g.vmid || 0, 'aria-pressed': idx === selected,
          // The machine details shortcut clicks Check now in the same turn.
          hidden: !visible.includes(idx), onClick: () => flushSync(() => choose(idx)),
        }, icon(g.vmid ? 'Box' : 'Server', 16),
          h('span', null, model.label(g), h('small', { className: tone }, idx === pending ? 'Checking…' : brief(r))));
      }),
      h('div', { className: 'hr-empty', hidden: !!visible.length }, 'No matching machines.')));
}

function ReportInfo({ model, report: r, title, checking, showCommands, batch }) {
  const { helpers, node, copy } = model;
  if (!r) return h('div', { className: 'hr-note' }, icon('Info'), h('span', null,
    checking ? 'Comparing installed versions with APT lists…'
      : 'Use “Check now” to compare installed versions with this machine’s APT lists. “Check all” scans one machine at a time.'));
  if (r.error) {
    const connect = () => helpers.connectNode && helpers.config?.().configuredNodes?.includes(node)
      ? helpers.connectNode(node) : helpers.go('cluster', { node });
    return h('div', { className: 'hr-why' }, h('strong', null, 'Check failed'), h('p', null, r.error),
      helpers.go && action('cluster', 'Check host connection', connect));
  }
  const review = reportIssue(r);
  const old = onlyOldLists(r);
  const refresh = batch.denied
    ? action('showCommands', 'View commands', showCommands, { title: batch.denied }, icon('SquareTerminal'))
    : action('refreshLists', 'Refresh lists', batch.refresh, disabledProps(batch.blocked), icon('RefreshCw', 14));
  if (old) return h('div', { className: 'hr-meta hr-list-age' },
    h('div', null, h('strong', null, 'Package lists are ', age(r), ' old'),
      h('small', null, r.packageCount ? r.packageCount + ' found in saved lists' : 'No updates in saved lists',
        ' · Checked ', stamp(r.checked))),
    refresh);
  const summary = r.metadataState === 'missing' ? 'Package index missing'
    : r.packageCount ? r.packageCount + (review ? ' candidates in cached lists' : ' available')
      : review ? 'Incomplete package check' : 'No updates found';
  const why = verification(r);
  if (r.packageCount > r.packages.length)
    why.push('Showing ' + r.packages.length + ' of ' + r.packageCount + ' candidates. Check this machine directly for the rest.');
  return [
    h('div', { key: 'meta', className: 'hr-meta' },
      h('strong', { className: review ? 'hr-amber' : r.packageCount ? '' : 'hr-green' }, summary),
      h('small', null, 'Checked ', stamp(r.checked), ' · ',
        r.refreshed && r.refreshed >= r.metadata ? 'Lists refreshed ' :
          r.metadataBasis === 'index' ? 'Newest package index ' : 'Index estimate ', stamp(listTime(r)))),
    why.length > 0 && h('div', { key: 'why', className: 'hr-why' },
      h('strong', null, 'Needs verification'),
      h('ul', null, why.map((message, idx) => h('li', { key: idx }, message))),
      !batch.denied && (oldLists(r) || !r.metadata) && refresh,
      action('showCommands', 'View commands', showCommands),
      action('copyIssues', 'Copy reasons', () => copy(title + ' · ' + stamp(r.checked) + '\n' + why.join('\n')))),
  ];
}

function Commands({ title, copy, commandRef, open }) {
  return h('details', { className: 'hr-commands', ref: commandRef },
    h('summary', null, icon('SquareTerminal'), 'Commands for ', h('span', null, title)),
    h('p', null, 'Atlas only copies these commands. Review and paste them in the selected machine’s console. Refreshing package lists requires root access and a network connection. Then select “Check now”.'),
    commands.map(([text, command]) => h('div', { key: command },
      h('span', null, text), h('code', null, command),
      action('copyCommand', null, e => copy(command, e.currentTarget.parentElement),
        { 'aria-label': 'Copy ' + command }, icon('Copy')),
      open && action('copyAndOpen', 'Copy & open console', e => open(command, e.currentTarget), {}, icon('SquareTerminal')))));
}

function selectRows(all, { mode, filter, query: text, sort }) {
  const query = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = all.filter((row) => {
    if (
      filter !== 'all' &&
      !(mode === 'sources' ? row.trust === filter : filter === 'upgrade' ? !row.install : row[filter])
    )
      return false;
    if (!query.length) return true;
    const text = (row.cells.join(' ') + ' ' + (row.source || '') + ' ' + (row.notes || '')).toLowerCase();
    return query.every((term) => text.includes(term));
  });
  if (sort !== 'default') {
    const direction = sort === 'reverse' ? -1 : 1;
    shown.sort((a, b) => direction * a.name.localeCompare(b.name));
  }
  return shown;
}

function listText(report, mode, all, shown) {
  let caption =
    shown.length +
    ' of ' +
    all.length +
    ' ' +
    {
      installed: 'installed packages',
      available: 'candidates',
      history: 'recorded changes',
      sources: 'candidates',
    }[mode] +
    '. ';
  if (mode === 'history')
    caption +=
      'Times use the machine’s clock. A dpkg log entry alone doesn’t confirm success.' +
      (report.historyTruncated ? ' Only the latest entries are shown.' : '');
  if (mode === 'installed' && report.installedCount > all.length)
    caption += 'Missing ' + (report.installedCount - all.length) + ' unreadable entries.';
  if (mode === 'available' && report.packageCount > all.length)
    caption += 'Only ' + all.length + ' of ' + report.packageCount + ' returned.';
  if (mode === 'sources')
    caption +=
      report.metadataBasis !== 'index'
        ? 'Source details are unavailable from this host. Run apt-cache policy on the machine to check them.'
        : 'Source trust comes from APT. Even trusted package lists can be out of date.';
  const emptyText = all.length
    ? 'No matches. Clear the search or change the filter.'
    : mode === 'history'
      ? report.historyAvailable
        ? 'No recent installations or upgrades.'
        : 'The dpkg log is unavailable.'
      : mode === 'installed'
        ? 'Couldn’t read the list of installed packages.'
        : onlyOldLists(report) ? 'Refresh lists to check the repositories for newer versions.'
          : reportIssue(report) ? 'No candidates to display. Review the check above.'
            : 'No newer versions in the local lists.';
  return { caption, emptyText };
}

// Chunk large inventories without making the user wait to search or copy them.
const PackageRows = memo(function PackageRows({ mode, shown, start, size, setFilters, list }) {
  const labels = headings[mode];
  function inspect(name) {
    flushSync(() => setFilters(resetFilters(mode === 'available' ? 'sources' : 'installed', name)));
    list.current.focus({ preventScroll: true });
  }
  return shown.slice(start, start + size).map((row, idx) => {
    const tone = row.verify || row.trust === 'Untrusted' ? 'hr-red' : row.security ? 'hr-amber' : '';
    return h('div', { className: 'hr-row', key: idx }, row.cells.map((value, j) =>
      h('span', { key: j, 'data-label': labels[j], className: j === row.cells.length - 1 ? tone : '' },
        j === 0 && mode !== 'installed'
          ? h('button', { type: 'button', title: 'Inspect package', className: 'hr-package',
              'data-package': start + idx, onClick: () => inspect(row.name) }, value)
          : value)));
  });
});

const PackageList = memo(function PackageList({ mode, all, report, shown, setFilters, active }) {
  const list = useRef(null);
  const jump = useRef(null);
  const previous = useRef(mode);
  const [batch, setBatch] = useState(null);
  // Yield between batches even for ordinary package lists. Search and copy
  // use the complete result, independent of how many rows are painted.
  const size = 250;
  const count = batch?.shown === shown ? batch.count : size;
  function syncScroll() {
    const el = list.current, thumb = jump.current;
    if (!el || !thumb) return;
    const span = el.scrollHeight - el.clientHeight;
    thumb.hidden = span <= 1;
    thumb.value = span > 0 ? Math.round((10000 * el.scrollTop) / span) : 0;
    thumb.setAttribute('aria-valuetext', Math.round(thumb.value / 100) + '%');
  }
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncScroll);
    observer.observe(list.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    list.current.scrollTop = 0;
    setBatch(null);
    if (previous.current !== mode) reveal(list.current);
    previous.current = mode;
  }, [shown, mode]);
  useLayoutEffect(() => {
    syncScroll();
    if (count >= shown.length) return;
    const frame = requestAnimationFrame(() => {
      if (active()) setBatch({ shown, count: count + size });
    });
    return () => cancelAnimationFrame(frame);
  }, [shown, count, size, active]);
  function scrollToThumb() {
    const el = list.current;
    el.scrollTop = (jump.current.value / 10000) * (el.scrollHeight - el.clientHeight);
    syncScroll();
  }
  const summary = all && listText(report, mode, all, shown);
  const chunks = [];
  for (let start = 0; start < Math.min(shown.length, count); start += size)
    chunks.push(h(PackageRows, { key: start, start, size, mode, shown, setFilters, list }));
  return h('div', { className: 'hr-scroll' },
    h('div', {
      className: 'hr-versions' + (mode === 'installed' ? ' hr-installed' : ''),
      ref: list, onScroll: syncScroll, 'data-mode': mode, role: 'region', tabIndex: 0, 'aria-label': 'Package list',
    },
      summary && all.length > 0 && h('div', { className: 'hr-result-count' }, summary.caption),
      summary && all.length > 0 && h('div', { className: 'hr-row hr-columns' },
        headings[mode].map(text => h('span', { key: text }, text))),
      summary && !shown.length && h('div', { className: 'hr-empty' }, summary.emptyText),
      chunks),
    h('input', {
      ref: jump, type: 'range', className: 'hr-jump', min: 0, max: 10000, defaultValue: 0, hidden: true,
      'aria-label': 'Scroll through packages', onInput: scrollToThumb,
    }));
});

function Packages({ model, report, title, filters, setFilters, check }) {
  const { mode, filter, sort, query } = filters;
  const rows = useMemo(() => report && !report.error ? packageDetails(report) : null, [report]);
  const all = rows?.[mode];
  const shown = useMemo(() => all ? selectRows(all, filters) : [], [all, filters]);
  function copyFiltered() {
    const details = reportIssue(report) ? ' (unverified)\n' + verification(report).join('\n') : '';
    const header = [model.node, title, tabs[mode], stamp(report.checked), 'Index ' + stamp(report.metadata),
      ...(report.refreshed ? ['Lists refreshed ' + stamp(report.refreshed)] : [])].join(' · ');
    return model.copy(header + details + '\n' + headings[mode].join('\t') + '\n'
      + shown.map(row => row.cells.join('\t')).join('\n'));
  }
  function activate(tab) {
    setFilters(resetFilters(tab));
    if (!report) check();
  }
  return [
    h('div', { key: 'tabs', className: 'hr-toolbar hr-pkg-tabs' },
      Object.entries(tabs).map(([tab, text]) =>
        action(tab, text + (rows && tab !== 'sources' ? ' · ' + rows[tab].length : ''),
          () => activate(tab), { key: tab, 'aria-pressed': tab === mode }))),
    h('div', { key: 'filters', className: 'hr-toolbar hr-pkg-filters', hidden: !all?.length },
      search('Package, version or source', query, value => setFilters({ ...filters, query: value })),
      h('span', { className: 'hr-pkg-options' },
        picker('packageFilter', 'Package filter', packageFilters[mode], filter, value => setFilters({ ...filters, filter: value }))),
      picker('updateSort', 'Sort packages', sorting, sort, value => setFilters({ ...filters, sort: value })),
      action('copyPkgs', 'Copy filtered', copyFiltered, disabledProps(!shown.length && 'There are no matching packages to copy.'), icon('Copy', 14))),
    h(PackageList, { key: 'packages', mode, all, report, shown, setFilters, active: model.active }),
  ];
}

function HostAccess({ model, access, verify, connect }) {
  const { node, helpers, owner } = model;
  const first = access === 'setup';
  const pending = access === 'checking';
  const retry = access === 'unavailable';
  const signIn = access === 'connect';
  const title = first ? 'Set up host access for ' + node : pending ? 'Checking host access…'
    : retry ? 'Couldn’t verify host access' : 'Connect to ' + node;
  const description = first
    ? 'Proxmox is reporting machines on this node. To read their package lists, Atlas also needs a trusted SSH connection to the host.'
    : signIn ? 'This host is registered. Connect for this session to check the selected machine. Your other nodes stay connected.'
    : retry ? 'Check the node status and your host console permission in Proxmox, then try again.'
    : 'Checking your current session on ' + node + '.';
  const block = (key, iconName, label, value) =>
    h('div', { className: 'hr-access-line' }, icon(iconName, 16), h('span', null, label),
      h('strong', { className: key }, value));
  return h('div', { className: 'hr-access', 'data-access': access },
    h('section', { className: 'hr-connect-panel' },
      h('h3', null, title), h('p', null, description),
      h('div', { className: 'hr-access-state' },
        block('hr-green', 'Network', 'Proxmox API', 'Online'),
        block(first ? 'hr-amber' : 'hr-green', 'ShieldCheck', 'SSH host identity', first ? 'Setup required' : 'Registered'),
        block('', 'KeyRound', 'Host session', pending ? 'Checking…' : retry ? 'Unknown' : 'Not connected')),
      h('div', { className: 'controls' },
        first && owner && action('setupNode', 'Set up host access', () => helpers.setupNode(node),
          { className: 'primary' }, icon('Plus')),
        first && !owner && h('p', null, 'Ask the Atlas owner to register this host.'),
        signIn && action('connectNode', 'Connect and check', connect, { className: 'primary' }, icon('Cable')),
        retry && action('verifyNode', 'Retry connection check', verify, {}, icon('RefreshCw'))),
      !pending && h('small', null, 'Checks read local APT lists. Nothing is downloaded or installed.')));
}

function Details({ model, selected, pending, report, filters, setFilters, check, access, verify, connect, batch }) {
  const { helpers, node, machines, copy } = model;
  const g = machines[selected];
  const title = model.label(g);
  const terminal = g.vmid ? helpers.canMachine?.(g.vmid, 'console') : helpers.canHostShell?.(node);
  const commandRef = useRef(null);
  const pane = useRef(null);
  useLayoutEffect(() => {
    pane.current.scrollTop = 0;
    reveal(pane.current);
  }, [selected]);
  function showCommands() {
    const el = commandRef.current;
    el.open = true;
    el.querySelector('summary').focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest' });
  }
  return h('div', { className: 'hr-update-main', ref: pane },
    h('div', { className: 'panelhead' }, h('h2', null, title),
      h('div', { className: 'controls' },
        action('inspect', 'Details', () => helpers.showGuest(g), { hidden: !g.vmid }),
        action('terminal', 'Console', () => g.vmid ? helpers.openMachine(g.vmid, 'console') : helpers.hostShell(node),
          { hidden: !terminal }, icon('SquareTerminal')),
        access === 'ready' && action('checkOne', 'Check now', check, disabledProps(pending != null && 'Wait for the current package check to finish.'), icon('RefreshCw', 14)))),
    access !== 'ready' ? h(HostAccess, { model, access, verify, connect })
      : h('div', { className: 'hr-info' },
        h(ReportInfo, { model, report, title, checking: selected === pending, showCommands, batch })),
    access === 'ready' && report && !report.error && h(Packages, { model, report, title, filters, setFilters, check }),
    h(Commands, { title, copy, commandRef,
      open: terminal && helpers.copyToConsole && ((command, source) => helpers.copyToConsole(g, command, source)) }));
}

function Updates({ model }) {
  const { node, machines, includeContainers, label, active } = model;
  const [selected, setSelected] = useState(0);
  const [scope, setScope] = useState('all');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState(() => resetFilters('available'));
  const [progress, setProgress] = useState({});
  const job = useRef(null);
  const [access, setAccess] = useState(model.mapped === false ? 'setup' : model.mapped ? 'checking' : 'ready');
  const deferred = useRef(null);
  async function verify() {
    setAccess('checking');
    const state = await model.connection().catch(() => 'unavailable');
    if (!active()) return;
    setAccess(state);
    const queued = deferred.current;
    deferred.current = null;
    if (state === 'ready' && queued !== null) run([queued], true);
  }
  useLayoutEffect(() => {
    if (model.mapped) verify();
  }, [model]);
  function connect() {
    model.helpers.connectNode(node, () => {
      if (!active()) return;
      setAccess('ready');
      run([selected], true);
    });
  }
  const ready = access === 'ready';
  const reports = machines.map(g => ready ? model.results(g) : undefined);
  const pending = progress.idx;
  function matching(id, text) {
    const term = text.trim().toLowerCase();
    return machines.flatMap((g, idx) =>
      matches(reports[idx], id) && label(g).toLowerCase().includes(term) ? [idx] : []);
  }
  const visible = matching(scope, query);
  // A completed check can remove the selected machine from a status filter.
  // Follow the next visible row without starting another check.
  const displayed = visible.includes(selected) ? selected : visible[0];
  useLayoutEffect(() => {
    if (displayed === undefined) deferred.current = null;
    else if (displayed !== selected) choose(displayed, false);
  }, [displayed, selected]);
  const remaining = visible.filter(idx => !reports[idx]);
  const status = progress.text ||
    (visible.length < machines.length ? 'Showing ' + visible.length + ' of ' + machines.length + ' · ' : '') +
    (includeContainers ? 'Host and running LXCs' : 'Host only') +
    ' · Checks only read local Debian and Ubuntu APT lists.';
  async function run(indices, connected = ready) {
    if (!connected) return;
    if (job.current || !active() || !indices.length) return;
    job.current = { stop: false };
    try {
      const state = await model.scan(indices, job.current, setProgress);
      if (active() && state) {
        // Report-based filters cannot match while results are unavailable.
        setScope('all');
        setAccess(state);
      }
    } finally {
      job.current = null;
      if (active()) setProgress({});
    }
  }
  function stop() {
    if (!job.current) return;
    job.current.stop = true;
    setProgress({ idx: pending, text: 'Stopping after this machine…', stopping: true });
  }
  function choose(idx, check = true) {
    setSelected(idx);
    setFilters(resetFilters(filters.mode));
    deferred.current = access === 'checking' && check ? idx : null;
    if (check && ready && !reports[idx]) run([idx]);
  }
  function narrow(id, text) {
    setScope(id);
    setQuery(text);
  }
  const batch = usePackageBatch({ model, verify, machine: machines[displayed], checking: pending != null,
    filtered: query.trim() || scope !== 'all' ? visible.map(idx => machines[idx]) : null,
    initialMode: scope === 'security' || filters.filter === 'security' ? 'security' : scope === 'refresh' ? 'refresh' : 'upgrade',
    recheck: ready && pending == null && (targets => {
      narrow('all', '');
      run(machines.flatMap((machine, idx) => targets.some(t => t.node === node && t.type === machine.type &&
        t.vmid === machine.vmid && ['succeeded', 'failed'].includes(t.state)) ? [idx] : []));
    }),
    invalidate: job => {
      model.invalidateReports?.(job);
      setProgress(current => ({ ...current }));
    } });
  return h('section', { className: 'card hr-section hr-plan hr-updates',
    onClickCapture: e => {
      if (!active()) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
  },
    h('div', { className: 'panelhead' },
      h('div', { className: 'controls' }, h('h2', null, 'Package updates'), h('span', { className: 'hr-host' }, node)),
      h('div', { className: 'controls' },
        action('stop', 'Stop after this machine', stop, { hidden: pending == null, ...disabledProps(progress.stopping && 'Atlas will stop after this machine.') }),
        ready && action('checkRemaining', 'Check remaining', () => run(remaining), {
          hidden: pending != null || !remaining.length || !reports.some(Boolean),
        }),
        ready && action('checkAll', visible.length === machines.length ? 'Check all' : 'Check filtered',
          () => run(visible), disabledProps(pending != null
            ? 'A package check is already running.' : !visible.length && 'No machines match the current filters.'), icon('RefreshCw')),
        batch.controls)),
    ready && h(Coverage, { reports, scope, narrow }),
    h('div', { className: 'hr-summary hr-check-status', role: 'status' },
      ready ? status : machines.length + (machines.length === 1 ? ' host' : ' machines') + ' on ' + node + ' · Package checks require host access.'),
    h('div', { className: 'hr-update-grid' },
      h(Targets, { model, reports, visible, selected: displayed, pending, scope, query, narrow, choose }),
      displayed === undefined
        ? h('div', { className: 'hr-update-main' }, h('div', { className: 'hr-empty' },
          h('p', null, 'No machines match these filters.'),
          action('clearMachineFilters', 'Clear filters', () => narrow('all', ''))))
        : h(Details, { model, selected: displayed, pending, access, verify, connect, batch, report: reports[displayed],
          filters, setFilters, check: () => run([displayed]) })));
}

export function mountUpdates(element, model) {
  const view = createRoot(element);
  flushSync(() => view.render(h(Updates, { model })));
  return view;
}
