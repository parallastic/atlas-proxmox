const metrics = [
  ['cpu', 'CPU', 'orange'],
  ['mem', 'RAM', 'purple'],
  ['disk', 'Root disk', 'blue'],
];
const orders = [['name', 'Name'], ...metrics];
const layouts = [
  ['table', 'List'],
  ['cards', 'Grid2x2'],
];
const compareName = new Intl.Collator(undefined, { numeric: true }).compare;
const valid = value => Number.isFinite(value) && value >= 0;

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
  const mode = count => layout || (count === 2 ? 'table' : 'cards');
  const sortDirection = () => (direction === 1 ? 'ascending' : 'descending');

  function reading(host, key) {
    const used = host[key];
    const total = key === 'cpu' ? 1 : host['max' + key];
    if (host.status !== 'online' || !valid(used) || !valid(total) || total === 0)
      return { ratio: null, note: 'Unavailable', label: '—', width: '0%' };
    const ratio = used / total;
    const pct = ratio * 100;
    const note =
      key !== 'cpu'
        ? bytes(used) + ' / ' + bytes(total)
        : valid(host.maxcpu) && host.maxcpu > 0
          ? host.maxcpu + ' logical'
          : '';
    const label = pct > 0 && pct < 0.01 ? '<0.01%' : Number(pct.toFixed(pct < 1 ? 2 : 1)) + '%';
    return { ratio, note, label, width: Number(Math.min(pct, 100).toFixed(2)) + '%' };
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
      const x = a.readings[order].ratio,
        y = b.readings[order].ratio;
      // Missing readings always sort last, even when comparing least-used first.
      if ((x == null) !== (y == null)) return x == null ? 1 : -1;
      return direction * (x - y) || compareName(a.name, b.name);
    });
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
    const sort = orders
      .map(
        ([key, label]) =>
          `<button type="button" data-node-order="${key}" title="Sort nodes by ${label}" aria-pressed="${order === key}">${label}${i('ArrowUp', 13)}</button>`,
      )
      .join('');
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
      if (data.nodeOrder) {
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
  }
  return { render, update, reset };
}
