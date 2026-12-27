const metrics = [
  ['cpu', 'CPU', 'orange'],
  ['mem', 'RAM', 'purple'],
  ['disk', 'Root disk', 'blue'],
];
const orders = [['name', 'Name'], ...metrics];
const units = { cpu: 'Cores', mem: 'GiB' };
const layouts = [
  ['table', 'List'],
  ['cards', 'Grid2x2'],
];
const compareName = new Intl.Collator(undefined, { numeric: true }).compare;
const valid = value => Number.isFinite(value) && value >= 0;
const precision = value => value > 0 && value < .01 ? '<0.01' : Number(value.toFixed(2));

export function usageAmountLabel(key, value) {
  if (!valid(value)) return '—';
  if (key === 'mem') return precision(value / 2 ** 30) + ' GiB';
  if (key !== 'cpu') return '—';
  const cores = precision(value);
  return cores + (cores === 1 ? ' core' : ' cores');
}

function text(el, value) {
  if (el.textContent !== value) el.textContent = value;
}
function attr(el, key, value) {
  if (value == null) {
    if (el.hasAttribute(key)) el.removeAttribute(key);
  } else if (el.getAttribute(key) !== String(value)) el.setAttribute(key, value);
}

export function createNodeOverview({ i, esc, bytes, uptime, stateBadge, focus, machines, storage }) {
  let layout = '',
    order = 'name',
    direction = 1;
  const absolute = new Set();
  const mode = count => layout || (count === 2 ? 'table' : 'cards');
  const sortDirection = () => (direction === 1 ? 'ascending' : 'descending');

  function reading(host, key) {
    const used = host[key];
    const total = host['max' + key];
    const capacityKnown = valid(total) && total > 0;
    const unavailable = { value: null, note: 'Unavailable', label: '—', width: '0%' };
    if (host.status !== 'online' || !valid(used)) return unavailable;
    if (key !== 'cpu' && !capacityKnown) {
      if (absolute.has(key)) return { value: used, note: 'Capacity unavailable', label: usageAmountLabel(key, used), width: '0%' };
      return unavailable;
    }
    const ratio = key === 'cpu' ? used : used / total;
    const pct = ratio * 100;
    const percent = (pct < 1 ? precision(pct) : Number(pct.toFixed(1))) + '%';
    const width = Number(Math.min(pct, 100).toFixed(2)) + '%';
    if (absolute.has(key)) {
      if (key === 'cpu') {
        const value = used * total;
        if (!capacityKnown || !valid(value)) return { ...unavailable, note: 'Core count unavailable' };
        const note = percent + ' of ' + total + (total === 1 ? ' CPU' : ' CPUs');
        return { value, note, label: usageAmountLabel(key, value), width };
      }
      const note = percent + ' of ' + bytes(total);
      return { value: used, note, label: usageAmountLabel(key, used), width };
    }
    const note = key === 'cpu' ? (capacityKnown ? total + ' logical' : '') : bytes(used) + ' / ' + bytes(total);
    return { value: ratio, note, label: percent, width };
  }
  function collect(resources) {
    const nodes = new Map();
    for (const host of resources) {
      if (host.type !== 'node' || !host.node) continue;
      const online = host.status === 'online';
      nodes.set(host.node, {
        name: host.node,
        status: host.status || 'unknown',
        age: online && valid(host.uptime) ? uptime(host.uptime) : '—',
        readings: Object.fromEntries(metrics.map(([key]) => [key, reading(host, key)])),
        running: 0,
        total: 0,
        known: online,
      });
    }
    for (const guest of resources) {
      const node = nodes.get(guest.node);
      if (!node || guest.template || !['lxc', 'qemu'].includes(guest.type)) continue;
      node.total++;
      if (guest.status === 'running') node.running++;
      if (!guest.status || guest.status === 'unknown') node.known = false;
    }
    return [...nodes.values()].sort((a, b) => {
      if (order === 'name') return direction * compareName(a.name, b.name);
      const x = a.readings[order].value,
        y = b.readings[order].value;
      // Missing readings always sort last, even when comparing least-used first.
      if ((x == null) !== (y == null)) return x == null ? 1 : -1;
      return direction * (x - y) || compareName(a.name, b.name);
    });
  }
  function sortButton([key, label]) {
    const button = `<button type="button" data-node-order="${key}" title="Sort nodes by ${label}" aria-pressed="${order === key}">${label}${i('ArrowUp', 13)}</button>`;
    if (!units[key]) return button;
    const choices = ['%', units[key]].map(unit => {
      const title = unit === '%' ? 'Sort nodes by ' + label + ' percentage' : key === 'cpu'
        ? 'Sort nodes by estimated CPU cores in use' : 'Sort nodes by amount of memory in use';
      return `<button type="button" data-node-unit="${key}" value="${unit}" title="${title}" aria-label="${title}" aria-pressed="${absolute.has(key) === (unit !== '%')}">${unit}</button>`;
    });
    return `<div class="no-metric-sort">${button}<div class="no-units" role="group" aria-label="${label} units">${choices.join('')}</div></div>`;
  }
  function machineCount(n) {
    return n.known
      ? n.running + ' / ' + n.total + ' running'
      : n.total + (n.total === 1 ? ' machine' : ' machines');
  }
  function row(n, selected) {
    const name = esc(n.name);
    const meters = metrics
      .map(([key, label, tone]) => {
        const value = n.readings[key];
        return `<td role="cell" data-reading="${key}" style="--tone:var(--${tone})">
        <div class="no-value"><span>${label}</span><small>${esc(value.note)}</small><strong>${esc(value.label)}</strong></div>
        <div class="no-rail" aria-hidden="true"><b style="width:${value.width}"></b></div></td>`;
      })
      .join('');
    return `<tr role="row" data-node-card="${name}" ${n.name === selected ? 'aria-current="true"' : ''}>
      <td role="cell" class="no-identity">
        <button type="button" data-node-focus="${name}" data-node="${name}" title="Overview · ${name}">${i('Server', 16)}<span>${name}</span></button>
        <span data-node-status="${esc(n.status)}">${stateBadge(n.status)}</span>
      </td>${meters}
      <td role="cell" class="no-machines">
        <button type="button" data-node-machines="${name}" title="Containers &amp; VMs · ${name}">${i('Boxes', 14)}<span>${machineCount(n)}</span></button>
        <small>Uptime <span>${esc(n.age)}</span></small>
      </td>
      <td role="cell" class="no-storage">
        <button type="button" data-node-storage="${name}" title="Storage · ${name}">${i('HardDrive', 15)}Storage</button>
      </td>
    </tr>`;
  }
  function render(resources, selected = '') {
    const nodes = collect(resources);
    if (nodes.length < 2) return '';
    const view = mode(nodes.length);
    const sort = orders.map(sortButton).join('');
    const views = layouts
      .map(
        ([key, icon]) =>
          `<button type="button" data-node-layout="${key}" title="Node ${key}" aria-label="Node ${key}" aria-pressed="${view === key}">${i(icon, 15)}</button>`,
      )
      .join('');
    const columns = orders
      .map(
        ([key, label]) =>
          `<th role="columnheader" scope="col" data-node-column="${key}" ${order === key ? 'aria-sort="' + sortDirection() + '"' : ''}>${key === 'name' ? 'Node' : label}</th>`,
      )
      .join('');
    return `<section class="node-overview" data-node-view="${view}" data-direction="${sortDirection()}" aria-label="Node utilization">
      <div class="no-heading"><h2>Nodes</h2>
        <button type="button" data-node-focus="" aria-pressed="${!selected}">${i('Network', 14)}All nodes</button>
        <div class="no-switch no-order" role="group" aria-label="Sort nodes">${sort}</div>
        <div class="no-switch" role="group" aria-label="Node layout">${views}</div>
      </div>
      <div class="no-body"><table role="table" aria-label="Node utilization">
        <thead role="rowgroup"><tr role="row">${columns}<th scope="col">Machines</th><th scope="col">Actions</th></tr></thead>
        <tbody role="rowgroup">${nodes.map(n => row(n, selected)).join('')}</tbody>
      </table></div>
    </section>`;
  }

  function patchRow(el, node, selected) {
    attr(el, 'aria-current', node.name === selected ? 'true' : null);
    const status = el.querySelector('[data-node-status]');
    if (status.dataset.nodeStatus !== node.status) {
      status.dataset.nodeStatus = node.status;
      status.innerHTML = stateBadge(node.status);
    }
    text(el.querySelector('[data-node-machines] span'), machineCount(node));
    text(el.querySelector('.no-machines small span'), node.age);
    for (const meter of el.querySelectorAll('[data-reading]')) {
      const value = node.readings[meter.dataset.reading];
      text(meter.querySelector('small'), value.note);
      text(meter.querySelector('strong'), value.label);
      const bar = meter.querySelector('b');
      if (bar.style.width !== value.width) bar.style.width = value.width;
    }
  }
  function update(main, resources, selected = '') {
    const panel = main.querySelector('.node-overview');
    if (!panel) return;
    const nodes = collect(resources);
    if (nodes.length < 2) return panel.remove();
    const view = mode(nodes.length);
    attr(panel, 'data-node-view', view);
    attr(panel, 'data-direction', sortDirection());
    attr(panel.querySelector('.no-heading [data-node-focus]'), 'aria-pressed', !selected);
    for (const button of panel.querySelectorAll('[data-node-order]')) {
      const pressed = button.dataset.nodeOrder === order;
      attr(button, 'aria-pressed', pressed);
      attr(button, 'aria-label', button.title + (pressed ? ', ' + sortDirection() : ''));
    }
    for (const button of panel.querySelectorAll('[data-node-unit]'))
      attr(button, 'aria-pressed', absolute.has(button.dataset.nodeUnit) === (button.value !== '%'));
    for (const button of panel.querySelectorAll('[data-node-layout]'))
      attr(button, 'aria-pressed', button.dataset.nodeLayout === view);
    for (const col of panel.querySelectorAll('[data-node-column]'))
      attr(col, 'aria-sort', col.dataset.nodeColumn === order ? sortDirection() : null);

    // Keep the same buttons, rows and meter bars across live samples and layout changes.
    const body = panel.querySelector('tbody');
    const active = body.ownerDocument.activeElement;
    const previous = new Map(Array.from(body.rows, el => [el.dataset.nodeCard, el]));
    for (const [index, node] of nodes.entries()) {
      let el = previous.get(node.name);
      if (!el) {
        body.insertAdjacentHTML('beforeend', row(node, selected));
        el = body.lastElementChild;
      } else {
        previous.delete(node.name);
        patchRow(el, node, selected);
      }
      const before = body.rows[index];
      if (before !== el) {
        if (body.moveBefore) body.moveBefore(el, before);
        else body.insertBefore(el, before);
      }
    }
    for (const removed of previous.values()) removed.remove();
    if (body.contains(active) && active !== body.ownerDocument.activeElement)
      active.focus({ preventScroll: true });

    panel.onclick = event => {
      const button = event.target.closest('button');
      if (!button) return;
      const data = button.dataset;
      if ('nodeFocus' in data) return focus(data.nodeFocus);
      if ('nodeMachines' in data) return machines(data.nodeMachines);
      if ('nodeStorage' in data) return storage(data.nodeStorage);
      if (data.nodeUnit) {
        if (order !== data.nodeUnit) direction = -1;
        order = data.nodeUnit;
        if (button.value === '%') absolute.delete(order);
        else absolute.add(order);
      } else if (data.nodeOrder) {
        direction = order === data.nodeOrder ? -direction : data.nodeOrder === 'name' ? 1 : -1;
        order = data.nodeOrder;
      } else if (data.nodeLayout) layout = data.nodeLayout;
      else return;
      update(main, resources, selected);
    };
  }
  function reset() {
    layout = '';
    order = 'name';
    direction = 1;
    absolute.clear();
  }
  return { render, update, reset };
}
