import { setDisabled } from './page-help.js';

// This is a snapshot, never a prediction of quorum. A QDevice or custom
// voting rules can change the outcome even for a two-member cluster.
function quorumLine(membership, node, visible, row) {
  const members = membership?.filter(m => m.type === 'node') || [];
  const cluster = membership?.find(m => m.type === 'cluster');
  const count = Math.max(visible, members.length, Number(cluster?.nodes) || 0);
  if (cluster?.quorate != null && Number(cluster.quorate) === 0)
    return row('Cluster has no quorum. Resolve cluster health before restarting.', true);
  if (count === 2)
    return row('Two nodes · restarting one may break quorum. Check the remaining node and any QDevice first.', true);
  if (!cluster && count === 1 && members[0]?.name === node) return row('No cluster reported for this node.');
  if (Number(cluster?.quorate) !== 1 || members.length !== count || !members.some(m => m.name === node) ||
      members.some(m => m.online == null))
    return row('Quorum unknown. Check cluster health in Proxmox.', true);
  const left = members.filter(m => m.name !== node && Number(m.online) === 1).length;
  const risk = left <= count / 2;
  return row((risk ? 'Quorum at risk · only ' : 'Quorate now · ') + left + ' of ' + count +
    ' nodes would remain online. Check votes before proceeding.', risk);
}

function impact(h, node, { report, health, batch }) {
  const esc = h.esc;
  const fresh = Array.isArray(health?.machines);
  const machines = fresh ? health.machines : h.guests().filter(g => g.node === node && !g.template);
  const running = machines.filter(g => g.status === 'running');
  const unknown = machines.filter(g => !['running', 'stopped'].includes(g.status));
  const ids = h.config().atlasServiceIds || [];
  const atlas = machines.filter(g => g.type === 'lxc' && ids.includes(g.vmid));
  const items = [...running, ...unknown].map(g => {
    let label = (g.type === 'lxc' ? 'LXC ' : 'VM ') + g.vmid;
    if (g.name) label += ' · ' + g.name;
    if (g.status !== 'running') label += ' · ' + (g.status || 'status unknown');
    return '<li>' + esc(label) + '</li>';
  });
  const row = (text, warn = false) => '<div' + (warn ? ' class="restart-risk"' : '') + '>' + esc(text) + '</div>';
  const quorum = quorumLine(Array.isArray(report?.membership) ? report.membership : null, node, h.nodes().length, row);
  const tasks = Array.isArray(report?.tasks) ? report.tasks.filter(task =>
    !task.endtime && (!task.status || task.status === 'RUNNING')) : null;
  const taskText = !tasks ? 'Proxmox jobs unknown. Check Tasks before restarting.'
    : tasks.length ? 'Active jobs · ' + tasks.slice(0, 5).map(task =>
      (task.type === 'vzdump' ? 'Backup' : task.type || 'Task') + (task.id ? ' ' + task.id : '')).join(', ') +
       (tasks.length > 5 ? ' and more' : '') + '. Wait for them to finish.'
    : 'No active Proxmox jobs visible.';
  const updating = Array.isArray(batch?.activeNodes) ? batch.activeNodes.includes(node) : undefined;
  const packageText = updating == null ? 'Package activity unknown. Check for updates in progress.'
    : updating ? 'Atlas is updating packages on this node. Wait for completion.'
    : 'No active Atlas package job reported. Check for manual upgrades.';
  let coverage = 'Backup coverage unknown. Check Health & backups.';
  let coverageRisk = false;
  if (fresh && health.names?.length) {
    const found = running.filter(g => g.backup);
    const old = found.filter(g => Date.now() / 1000 - g.backup.time > 604800);
    const failed = found.filter(g => g.backup.verification === 'failed');
    coverageRisk = !!(failed.length || old.length || found.length < running.length);
    coverage = 'Visible backups · ' + found.length + ' of ' + running.length + ' running machines' +
      (old.length ? ' · ' + old.length + ' over 7 days old' : '') +
      (failed.length ? ' · ' + failed.length + ' failed verification' : '') +
      (health.partial ? ' · partial scan' : '') + '. Restores untested.';
  }
  return '<b>' + running.length + ' running' + (unknown.length ? ' · ' + unknown.length + ' other states' : '') +
    ' on ' + esc(node) + (fresh ? '' : ' · last known inventory') + '</b>' +
    (items.length ? '<ul tabindex="0" aria-label="Affected machines">' + items.join('') + '</ul>' : '') +
    (atlas.length ? row('Atlas service LXC ' + atlas.map(g => g.vmid).join(', ') + ' is here. Expect to lose this session.', true)
      : !ids.length ? row('Atlas service location unknown. Keep Proxmox open.') : '') +
    quorum +
    row(taskText, !tasks || !!tasks.length) + row(packageText, !!updating) +
    row(coverage, coverageRisk);
}

export function reviewRestart(box, node, h) {
  const account = h.user();
  const input = box.querySelector('input'), submit = box.querySelector('.restart-confirm');
  const panel = document.createElement('section');
  panel.className = 'restart-review';
  panel.setAttribute('role', 'status');
  panel.textContent = 'Checking machines, backups, quorum and active jobs…';
  box.querySelector('.restart-impact').replaceWith(panel);
  const current = () => box.open && box.contains(panel) && h.user() === account;
  const validate = input.oninput;
  input.oninput = () => setDisabled(submit, 'Waiting for the restart review.');
  input.oninput();
  let done = false;
  const data = {};
  const read = async (key, path, body) => {
    try {
      data[key] = await h.request(path, body);
    } catch {
      // An inaccessible report is advisory. Never imply the node is idle.
    }
  };
  const requests = [
    read('report', '/api/operations', { node, view: 'restart' }),
    read('health', '/api/health', { node, restart: true }),
  ];
  if (h.config().packageBatchEnabled) requests.push(read('batch', '/api/updates/status', { summary: true }));
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, 5000); });
  const ready = Promise.race([Promise.all(requests), timeout]).then(() => {
    clearTimeout(timer);
    if (!current()) return;
    try {
      panel.innerHTML = impact(h, node, data);
    } catch {
      panel.textContent = 'Impact unknown. Check affected guests, backups, tasks and quorum in Proxmox.';
    }
    done = true;
    input.oninput = validate;
    validate.call(input);
  });
  return { ready, valid: () => done && current() };
}
