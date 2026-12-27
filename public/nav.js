import { disabledProps } from './page-help.js';
import {createElement as h, Fragment, createPortal, createRoot, flushSync, useState, useRef, useLayoutEffect} from './react.js';
import {Icon} from './react-ui.js';
import {consoleBranches} from './console-tree.js';

const groups = {
  Workspace: ['overview', 'consoles', 'files', 'storage'],
  Operations: ['startup', 'services', 'system', 'updates', 'health', 'errors', 'tasks'],
  Administration: ['cluster', 'network', 'firewall', 'users'],
};

const icon = (name, size = 18) => h(Icon, {name, size});
const machineIcon = g => icon(g.type === 'node' ? 'Server' : g.type === 'qemu' ? 'Monitor' : 'Box', 17);
const action = (name, className, props, ...children) =>
  h('button', {type:'button', 'data-action':name, className, ...props}, ...children);
const tool = (name, image, title, cls = '', props, size) =>
  action(name, cls ? 'ib ' + cls : 'ib', {title, 'aria-label':title, ...props}, icon(image, size));
const light = (on, title) => h('b', {className:on ? 'light on' : 'light', title});

function Brand({version, owner}) {
  return h('span', {className:'brand'}, h('img', {src:'./logo.svg', alt:''}), 'Atlas',
    owner ? action('atlasRelease', 'atlas-version', {
      'aria-label':'Atlas ' + version + ' · Check for updates', title:'Atlas updates',
    }, 'v' + version) : h('small', {className:'atlas-version'}, 'v' + version));
}

function Nodes({nodes, activeNode}) {
  const buttons = nodes.map(({node,status}) => {
    const selected = activeNode === node;
    return action('node', selected ? 'current' : '', {
      key:node, 'data-node':node, 'aria-pressed':selected,
      title:node + ' · Right-click for options',
    }, icon('Server', 18), h('span', null, node), light(status === 'online', status));
  });
  const title = h('h3', null, 'Nodes');
  const all = buttons.length > 1 && action('allNodes', activeNode === '*' ? 'current' : '', {
    'aria-pressed': activeNode === '*',
  }, icon('Boxes', 18), h('span', null, 'All nodes'), h('small', null, buttons.length));
  return h(Fragment, null, title, all, buttons.length ? buttons : h('p', null, 'No nodes visible'));
}

function Routes(props) {
  const {pages, page, guestCount} = props;
  return Object.entries(groups).map(([label, keys]) => {
    const links = keys.filter(key => pages[key]).map(key => {
      const [image,title] = pages[key];
      return action('page', page === key ? 'selected' : '', {
        key, 'data-page':key, 'aria-current':page === key ? 'page' : undefined,
      }, icon(image), h('span', null, title), key === 'overview' && h('small', {title: 'Containers and VMs in this view'}, guestCount));
    });
    return links.length ? h(Fragment, {key:label}, h('h3', null, label), links) : null;
  });
}

function ConsoleRow({tile, nested, page, dock}) {
  const t = tile, id = String(t.vmid), host = t.type === 'node';
  const title = host ? t.name : t.name + ' · ' + t.machineId + ' · ' + t.node;
  const label = nested ? (t.primary ? 'Main' : 'Shell ' + t.shell) : host ? 'Host · ' + t.node : t.machineName;
  const detail = nested ? (t.primary && t.shell ? '#' + t.shell : '') : host ? '' : t.machineId;
  const side = dock?.ids?.includes(id) ? dock.side : '';
  const pinned = side === 'left' || side === 'right';
  const selected = page === 'consoles' ? t.active : pinned;
  const pin = (pinned ? 'Pinned ' + side + ' · ' : 'Pin console · ') + title;
  return h('div', {
    className:selected ? 'sideconsole selected' : 'sideconsole',
    'data-tile':id, 'data-machine-id':t.machineId, 'data-title':title,
  },
    action('jumpConsole', 'sidejump', {
      'data-id':id, 'aria-label':'Show ' + title + (nested && t.primary ? ' · Main' : ''), title:title + ' · ' + t.state,
    }, !nested && machineIcon(t), h('span', null, label), detail ? h('small', null, detail) : null,
      light(/^(connected|live)$/i.test(t.state))),
    tool('dockOptions', pinned ? 'PanelLeft' : 'Pin', pin, 'sidepin',
      {'data-id':id, 'data-side':side, 'aria-haspopup':'menu'}, 15),
    tool('closeConsole', 'X', 'Close ' + title, 'sideclose', {'data-id':id}));
}

// Keep disclosure state on the machine, independent of the panel order and
// of status refreshes. Removing the branch clears its state.
function ConsoleBranch({sessions, index, page, dock}) {
  const [expanded, setExpanded] = useState(true);
  const first = sessions[0], host = first.type === 'node';
  const title = host ? 'Host · ' + first.node : first.machineName;
  const listId = 'console-sessions-' + index;
  return h('div', {className:'console-branch'},
    h('button', {
      type:'button', className:'console-disclosure', 'aria-expanded':expanded, 'aria-controls':listId,
      title:title + ' · ' + sessions.length + ' shells', onClick:() => setExpanded(open => !open),
    }, icon('ChevronDown', 13), machineIcon(first), h('span', null, title),
      !host && h('small', null, first.machineId), h('small', {className:'console-branch-count'}, sessions.length)),
    h('div', {role:'group', className:'console-children', id:listId, 'aria-label':title + ' shells', hidden:!expanded},
      sessions.map(tile => h(ConsoleRow, {key:tile.vmid, tile, nested:true, page, dock}))));
}

function Consoles({page, consoles}) {
  const {expanded, restriction, tiles, dock} = consoles;
  const branches = Array.from(consoleBranches(tiles), ([key, sessions], index) =>
    sessions.length === 1
      ? h(ConsoleRow, {key, tile:sessions[0], page, dock})
      : h(ConsoleBranch, {key, sessions, index, page, dock}));
  return h(Fragment, null,
    h('div', {className:'sidegroup'},
      action('toggleConsoles', 'sidegrouptitle', {id:'toggleConsoles', 'aria-controls':'openConsoles', 'aria-expanded':expanded},
        icon('ChevronDown',14), h('span', null, 'Open consoles'), h('small', {id:'consoleCount'}, tiles.length || '')),
      action('addConsole', 'sideadd', {id:'addConsole', 'aria-label':'Add console', title:restriction || 'Add console', ...disabledProps(restriction)}, '+')),
    h('div', {id:'openConsoles', hidden:!expanded}, branches.length ? branches : h('p', null, 'No open consoles')));
}

function Sidebar(props) {
  const {user, pins, nativeUrl} = props;
  const [account,...realm] = user.split('@');
  return h(Fragment, null,
    h('div', {className:'sidehead'}, h(Brand, props), tool('nav', 'X', 'Close menu', 'mobile')),
    h('nav', null,
      h(Routes, props), h(Consoles, props), h(Nodes, props),
      h('h3', null, 'Pinned'),
      pins.length ? pins.map(g => action('guest', 'pinlink', {key:g.vmid, 'data-id':g.vmid},
        machineIcon(g), h('span', null, g.name), light(g.status === 'running'))) : h('p', null, 'Pin a container or VM here.')),
    h('div', {className:'sidefoot'},
      nativeUrl ? h('a', {className:'native', href:nativeUrl, target:'_blank', rel:'noopener noreferrer'},
        'Proxmox VE ', icon('ExternalLink',15)) : null,
      action('settings', '', null, icon('Settings'), 'Preferences'),
      h('div', {className:'profile'}, h('div', {className:'avatar'}, user[0].toUpperCase()),
        h('div', null, h('strong', null, account), h('small', null, realm.join('@'))),
        tool('logout', 'LogOut', 'Sign out'))));
}

function Breadcrumb({nodes, currentNode, page}) {
  const choices = [...new Map(nodes.map(n => [n.node,n])).values()]
    .sort((a,b) => a.node.localeCompare(b.node, undefined, {numeric:true}));
  const picker = choices.length > 1 && (page === 'files' || page === 'consoles');
  const select = useRef(null);
  // The delegated document change handler needs the user's choice before
  // synchronizing it to the shared history, including on Back and Forward.
  useLayoutEffect(() => {
    if (select.current && currentNode) select.current.value = currentNode;
  }, [currentNode, picker, nodes]);
  return h(Fragment, null, h('span', {className:'crumb'}, 'Datacenter'), icon('ChevronRight',14),
    picker ? h('div', {className:'select node-picker'}, icon('Server',15),
      h('select', {ref:select, id:'overviewNode', 'aria-label':'Select node', defaultValue:currentNode},
        choices.map(({node,status}) => h('option', {key:node,value:node},
          status === 'online' ? node : node + ' (' + (status || 'unknown') + ')'))),
      icon('ChevronDown',14)) : h('span', {className:'crumb end'}, currentNode === '*' ? 'All nodes' : currentNode || 'Cluster'));
}

function Header(props) {
  const {collapsed, mobileOpen, busy, light} = props;
  const search = useRef(null);
  useLayoutEffect(() => {
    // release.js inserts its button outside React. Replacing the current
    // node label with a picker can otherwise place the notice before it.
    const button = search.current;
    const notice = button.parentElement.querySelector('.atlas-upgrade');
    if (notice && notice.nextElementSibling !== button) button.before(notice);
  }, [props.page, props.nodes]);
  return h(Fragment, null,
    tool('nav', 'PanelLeft', collapsed ? 'Expand sidebar' : 'Collapse sidebar', 'desktop',
      {'aria-expanded':!collapsed, 'aria-controls':'atlasSidebar'}),
    tool('nav', 'Menu', 'Open menu', 'mobile', {'aria-expanded':mobileOpen, 'aria-controls':'atlasSidebar'}),
    h('div', {className:'navhistory'}, tool('back','ChevronRight','Back'), tool('forward','ChevronRight','Forward')),
    h('div', {className:'divider'}),
    h(Breadcrumb, props),
    action('search', 'searchbar', {ref:search, 'aria-label':'Search containers & VMs'},
      icon('Search',16), h('span', null, 'Search by name or ID…'), h('kbd', null, 'Ctrl K')),
    tool('refresh', 'RefreshCw', 'Refresh data', busy ? 'spinning' : ''),
    tool('theme', light ? 'Moon' : 'Sun', 'Toggle theme'));
}

// The shell reads its buttons immediately to sync history and animate the
// selected page. A single synchronous commit updates both DOM containers.
let mounted;
export function renderNavigation(sidebar, header, props) {
  if (mounted?.sidebar !== sidebar || mounted.header !== header) {
    disposeNavigation();
    mounted = {root:createRoot(sidebar), sidebar, header};
  }
  mounted.props = props;
  const nav = sidebar.querySelector('nav');
  const offset = nav?.scrollTop;
  flushSync(() => mounted.root.render(h(Fragment, {key:props.user},
    h(Sidebar, props), createPortal(h(Header, props), header))));
  if (nav && nav.scrollTop !== offset) nav.scrollTop = offset;
}

export function updateNavigation(patch) {
  if (!mounted?.sidebar.isConnected) return;
  const {sidebar, header, props} = mounted;
  if (Object.keys(patch).some(key => props[key] !== patch[key]))
    renderNavigation(sidebar, header, {...props, ...patch});
}

export function disposeNavigation() {
  mounted?.root.unmount();
  mounted = undefined;
}
