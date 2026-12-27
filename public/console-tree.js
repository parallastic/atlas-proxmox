// A sidebar can be rebuilt when the user changes pages. Attach disclosure
// state to its owner, so the next account never inherits a machine name.
const folded = new WeakMap();

export function consoleBranches(tiles) {
  const groups = new Map();
  for (const t of tiles) {
    const key = JSON.stringify([t.node, t.type, t.machineId]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  return groups;
}

export function renderConsoleTree(group, tiles, { btn, ib, esc, i, typeIcon, page, dock }) {
  const sidebar = group.closest('aside') || group;
  if (!folded.has(sidebar)) folded.set(sidebar, new Set());
  const collapsed = folded.get(sidebar);
  const key = JSON.stringify(tiles.map((t) => [t.vmid, t.node, t.type, t.name, t.primary]));
  if (group.dataset.items !== key) {
    group.dataset.items = key;
    const groups = consoleBranches(tiles);
    for (const id of collapsed) if (groups.get(id)?.length < 2 || !groups.has(id)) collapsed.delete(id);
    const renderItem = (t, nested) => {
      const id = esc(t.vmid),
        machine = esc(t.machineId);
      const host = t.type === 'node';
      const title = host ? t.name : t.name + ' · ' + t.machineId + ' · ' + t.node;
      const label = nested
        ? t.primary
          ? 'Main'
          : 'Shell ' + t.shell
        : host
          ? 'Host · ' + t.node
          : t.machineName;
      const detail = nested ? (t.primary && t.shell ? '#' + t.shell : '') : host ? '' : t.machineId;
      const jump =
        (nested ? '' : typeIcon(t)) +
        '<span>' +
        esc(label) +
        '</span>' +
        (detail ? '<small>' + esc(detail) + '</small>' : '') +
        '<b class="light"></b>';
      const attrs = 'data-id="' + id + '"';
      return (
        '<div class="sideconsole" data-tile="' +
        id +
        '" data-machine-id="' +
        machine +
        '" data-title="' +
        esc(title) +
        '">' +
        btn(
          'jumpConsole',
          jump,
          'sidejump',
          attrs + ' aria-label="Show ' + esc(title) + (nested && t.primary ? ' · Main' : '') + '"',
        ) +
        ib('dockOptions', 'Pin', 'Pin ' + title, 'sidepin', attrs + ' aria-haspopup="menu"') +
        ib('closeConsole', 'X', 'Close ' + title, 'sideclose', attrs) +
        '</div>'
      );
    };
    const branches = [];
    group.innerHTML =
      Array.from(groups, ([id, sessions], index) => {
        const first = sessions[0];
        if (sessions.length === 1) return renderItem(first, false);
        branches.push(id);
        const listId = 'console-sessions-' + index;
        const closed = collapsed.has(id);
        const title = first.type === 'node' ? 'Host · ' + first.node : first.machineName;
        const count = sessions.length;
        const summary = first.type === 'node' ? '' : '<small>' + esc(first.machineId) + '</small>';
        return (
          '<div class="console-branch">' +
          '<button type="button" class="console-disclosure" aria-expanded="' +
          !closed +
          '" aria-controls="' +
          listId +
          '" title="' +
          esc(title) +
          ' · ' +
          count +
          ' shells">' +
          i('ChevronDown', 13) +
          typeIcon(first) +
          '<span>' +
          esc(title) +
          '</span>' +
          summary +
          '<small class="console-branch-count">' +
          count +
          '</small></button>' +
          '<div role="group" class="console-children" id="' +
          listId +
          '" aria-label="' +
          esc(title) +
          ' shells"' +
          (closed ? ' hidden' : '') +
          '>' +
          sessions.map((t) => renderItem(t, true)).join('') +
          '</div></div>'
        );
      }).join('') || '<p>No open consoles</p>';
    group.querySelectorAll('.console-disclosure').forEach((button, index) => {
      button.onclick = () => {
        const rows = button.nextElementSibling;
        rows.hidden = !rows.hidden;
        button.setAttribute('aria-expanded', String(!rows.hidden));
        if (rows.hidden) collapsed.add(branches[index]);
        else collapsed.delete(branches[index]);
      };
    });
  }

  // Indicator and docking changes must preserve keyboard focus on the row.
  const byId = new Map(tiles.map((t) => [String(t.vmid), t]));
  for (const row of group.querySelectorAll('.sideconsole')) {
    const t = byId.get(row.dataset.tile);
    const side = String(dock?.id) === row.dataset.tile ? dock.side : '';
    const pinned = side === 'left' || side === 'right';
    row.classList.toggle('selected', page === 'consoles' ? !!t.active : pinned);
    row.querySelector('.light').classList.toggle('on', /^(connected|live)$/i.test(t.state));
    row.querySelector('.sidejump').title = row.dataset.title + ' · ' + t.state;
    const pin = row.querySelector('.sidepin');
    if (pin.dataset.side !== side) {
      pin.dataset.side = side;
      pin.innerHTML = i(pinned ? 'PanelLeft' : 'Pin', 15);
      pin.title = (pinned ? 'Pinned ' + side + ' · ' : 'Pin console · ') + row.dataset.title;
      pin.setAttribute('aria-label', pin.title);
    }
  }
}
