"""Review feature flags or pin a Proxmox host for a wizard-managed Atlas service."""
import base64
import fcntl
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

BASE = Path('/opt/atlas')
ENV = Path('/etc/atlas.env')
UNIT = Path('/etc/systemd/system/atlas.service')
MAP = BASE / 'certs/targets.json'
SETTING = './certs/targets.json'
LABEL = r'[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
VMID = r'[1-9][0-9]{2,8}'
SFTP = Path("/usr/lib/openssh/sftp-server")
SUMMARY = r"""
printf '%s %s %s\n' "$(hostname -s)" "$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')" "$(pct list | awk 'NR>1 {print $1}' | paste -sd, -)"

Copy the one output line back here. You can choose containers in the next step.
Never paste passwords, tickets or private keys.
"""


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def trusted(path, directory=False, mode=None):
    st = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    require(kind(st.st_mode) and st.st_uid == os.geteuid() and not st.st_mode & 0o022
            and (directory or st.st_nlink == 1)
            and (mode is None or stat.S_IMODE(st.st_mode) == mode),
            f'Check ownership, type and permissions of {path}.')
    if not directory:
        require(st.st_size < 1024 * 1024, f'Unexpected size for {path}.')
        return path.read_bytes()


def systemctl(*args):
    return subprocess.run(['/usr/bin/systemctl', *args, 'atlas.service'],
                          env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'},
                          stdout=subprocess.PIPE, timeout=60)


def standalone_snapshot():
    # Older systemd installs switch the entire /opt/atlas directory during upgrades.
    # Never follow a custom unit, map path, service directory or environment file.
    trusted(BASE, True, 0o755)
    unit = trusted(UNIT)
    require(not os.path.lexists(BASE / 'current') and not os.path.lexists(BASE / '.atlas-native-v1')
            and systemctl('show', '-p', 'FragmentPath', '--value').stdout.strip() == bytes(UNIT)
            and systemctl('show', '-p', 'WorkingDirectory', '--value').stdout.strip() == bytes(BASE)
            and systemctl('show', '-p', 'EnvironmentFiles', '--value').stdout.strip()
            == bytes(ENV) + b' (ignore_errors=no)', 'Use the manual target map for custom services.')
    package = json.loads(trusted(BASE / 'package.json'))
    require(package.get('name') == 'atlas' and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', package.get('version', ''))
            and tuple(map(int, package['version'].split('.'))) >= (4, 9, 3) and trusted(BASE / 'server.mjs'),
            'Update the standalone Atlas service to 4.9.3 or later first.')
    env = trusted(ENV, mode=0o600)
    before = trusted(MAP, mode=0o644) if os.path.lexists(MAP) else None
    return env, before, (BASE.stat().st_ino, package['version'], unit)


def snapshot():
    if MAP.parent == BASE:
        return standalone_snapshot()
    for directory in (BASE, BASE / 'releases', MAP.parent):
        trusted(directory, True, 0o755)
    unit = trusted(UNIT)
    marker = trusted(BASE / '.atlas-native-v1')
    require(marker == f'{hashlib.sha256(unit).hexdigest()}  {UNIT}\n'.encode()
            and systemctl('show', '-p', 'FragmentPath', '--value').stdout.strip() == bytes(UNIT),
            'Use an installer-managed Atlas service. Configure custom installations manually.')
    target = os.readlink(BASE / 'current')
    require(re.fullmatch(r'releases/[A-Za-z0-9]{10}', target), 'Unexpected Atlas release link.')
    trusted(BASE / target, True)
    require(os.readlink(BASE / target / 'certs') == '../../certs', 'Unexpected certificate directory.')
    env = trusted(ENV, mode=0o600)
    before = trusted(MAP, mode=0o644) if os.path.lexists(MAP) else None
    return env, before, target


def address(host):
    require(isinstance(host, str) and host and len(host) <= 253 and '%' not in host,
            'Use an IP address or DNS name without a URL or port.')
    try:
        ip = ipaddress.ip_address(host)
        return str(getattr(ip, 'ipv4_mapped', None) or ip)
    except ValueError:
        require(not re.fullmatch(r'[0-9.]+', host) and all(re.fullmatch(LABEL, p) for p in host.split('.')),
                'Use an IP address or DNS name without a URL or port.')
        return host.lower()


def settings(raw):
    cfg = {}
    for line in raw.decode('ascii').splitlines():
        if not line or line.startswith('#'):
            continue
        require(re.fullmatch(r'[A-Z][A-Z0-9_]*=[a-zA-Z0-9@_.,:/-]*', line), 'Invalid native settings.')
        key, value = line.split('=', 1)
        require(key not in cfg, 'Repeated setting in /etc/atlas.env.')
        cfg[key] = value
    url = urlsplit(cfg.get('PVE_URL', ''))
    require(url.scheme == 'https' and url.hostname and not url.username and url.path in ('', '/')
            and (url.port is None or url.port > 0), 'Check PVE_URL in /etc/atlas.env.')
    cfg['api'] = address(url.hostname)
    if MAP.parent == BASE:
        require(cfg.get('HOST') == '127.0.0.1' and cfg.get('PORT') == '8787',
                'Standalone setup requires the standard loopback address and port 8787.')
        cfg['ATLAS_BIND_IP'], cfg['ATLAS_PORT'] = cfg['HOST'], cfg['PORT']
    bind = ipaddress.IPv4Address(cfg.get('ATLAS_BIND_IP', ''))
    require(bind.is_private and not bind.is_unspecified and 1024 <= int(cfg.get('ATLAS_PORT', '0')) <= 65535,
            'Check the Atlas bind address and port.')
    return cfg


def unique(items):
    result = dict(items)
    require(len(items) == len(result), 'Duplicate target key. Review the existing map.')
    return result


def fingerprint(key):
    require(isinstance(key, str) and re.fullmatch(r'SHA256:[A-Za-z0-9+/]{43}', key)
            and base64.b64encode(base64.b64decode(key[7:] + '=')).decode() == key[7:] + '=',
            'Expected a public SSH SHA256 fingerprint.')


def ids(value):
    require(not value or re.fullmatch(VMID + '(?:,' + VMID + ')*', value), 'Use comma-separated LXC IDs.')
    result = [int(v) for v in value.split(',')] if value else []
    require(len(set(result)) == len(result), 'Duplicate LXC ID.')
    return result


def validate(data, cfg):
    """Validate existing policy fields too. Never expand a protected write list."""
    require(isinstance(data, dict), 'Expected a target map.')
    blocked = set(ids(cfg.get('PROTECTED_IDS', '')))
    used = set()
    for name, entry in data.items():
        node = re.fullmatch('node:' + LABEL, name)
        require(node or re.fullmatch(VMID, name), 'Unexpected target name.')
        fields = {'host', 'port', 'hostKey'}
        if node:
            fields.update(('containers', 'pythonReadOnly', 'writableProtected', 'serviceReadOnly'))
        require(isinstance(entry, dict) and entry.keys() <= fields, 'Unexpected target settings.')
        address(entry.get('host'))
        fingerprint(entry.get('hostKey'))
        port = entry.get('port', 22)
        require(type(port) is int and 1 <= port <= 65535, 'Invalid SSH port.')
        if node:
            normal, readonly, writes = (entry.get(k, []) for k in ('containers', 'pythonReadOnly', 'writableProtected'))
            service = entry.get('serviceReadOnly', [])
            for group in (normal, readonly, writes, service):
                require(isinstance(group, list) and all(type(i) is int and re.fullmatch(VMID, str(i)) for i in group),
                        'Invalid target list.')
            require(set(writes) <= blocked.intersection(normal) and set(readonly) <= blocked
                    and all(str(i) not in data for i in readonly), 'Check protected target assignments.')
            require(set(service) <= set(ids(cfg.get('ATLAS_SERVICE_IDS', '')))
                    and all(str(i) not in data for i in service), 'Invalid Atlas container assignment.')
            for i in normal + readonly + service:
                require(i not in used, f'LXC {i} is already mapped. Review its current node.')
                used.add(i)
    auto = cfg.get('FILE_SESSION_NODE')
    if auto:
        require(data.get('node:' + auto, {}).get('host', '').lower() == cfg['api'],
                'Automatic sign-in must match the Proxmox API host.')
    return used | {int(k) for k in data if k.isdigit()}


class Cancelled(SystemExit):
    """Leaving a review is a successful no-op, including after installation."""


def ask(prompt, choices=None):
    while True:
        answer = input(prompt + ' > ').strip()
        if answer.lower() == 'q':
            raise Cancelled('Cancelled. No changes made.')
        if choices is None or answer.lower() in choices:
            return answer.lower() if choices else answer
        print('Choose a listed option or Q to cancel.')


def setting(raw, key, value):
    lines = [line for line in raw.splitlines() if not line.startswith((key + '=').encode())]
    if value:
        lines.append(f'{key}={value}'.encode())
    return b'\n'.join(lines) + b'\n'


def inventory(local):
    """The host passes data as arguments, never as shell commands."""
    ctid, node, key, listing = local
    require(re.fullmatch(VMID, ctid) and re.fullmatch(LABEL, node), 'Check the Atlas ID and Proxmox node name.')
    fingerprint(key)
    guests = {}
    for line in listing.splitlines():
        parts = line.split()
        require(len(parts) == 2 and re.fullmatch(VMID, parts[0]) and re.fullmatch(r'[a-zA-Z0-9_.-]+', parts[1])
                and int(parts[0]) not in guests, 'Unexpected local container list.')
        guests[int(parts[0])] = parts[1][:64]
    require(int(ctid) in guests, 'The Atlas container must be on this node.')
    return int(ctid), node, key, guests


def parse_summary(line):
    fields = line.split()
    require(len(fields) in (2, 3) and re.fullmatch(LABEL, fields[0]), 'Expected node, fingerprint and optional IDs.')
    node, key = fields[:2]
    fingerprint(key)
    return node, key, dict.fromkeys(ids(fields[2] if len(fields) == 3 else ''), '')


def check_saved_host(entry, key, host=''):
    require(entry['hostKey'] == key and (not host or address(entry['host']) == address(host)),
            'The address or fingerprint differs from the saved node. Verify the host. The saved key was kept.')


def check_new_host(data, name, key, host):
    for other, entry in data.items():
        require(other.lower() != name.lower() and address(entry['host']) != host and entry['hostKey'] != key,
                'That node name, address or fingerprint is already in use. Review the existing mapping.')


def id_list(values):
    return ', '.join(map(str, values)) or 'none'


def approved(entry):
    return set(entry.get('containers', []) + entry.get('pythonReadOnly', []) + entry.get('serviceReadOnly', []))


def candidates(entry, guests, used, service, cfg):
    current = approved(entry)
    missing = current.difference(guests)
    if missing:
        print('Saved IDs absent from this list (kept)  · ', id_list(sorted(missing)))
        print('Check moved or deleted containers before reusing their IDs.')
    elsewhere = used.intersection(guests) - current
    if elsewhere:
        print('Already mapped elsewhere (skipped)  · ', id_list(sorted(elsewhere)))
        print('Review the previous mapping if you moved a container.')
    separate = set(service).intersection(guests) - used
    if separate:
        print('Atlas IDs require separate owner approval  · ', id_list(sorted(separate)))
    available = {n: label for n, label in guests.items() if n not in used and n not in service}
    if available:
        protected = set(ids(cfg.get('PROTECTED_IDS', '')))
        print('Available containers')
        for n, label in available.items():
            suffix = '  (protected, read-only)' if n in protected else ''
            print(f'  {n}  {label}{suffix}'.rstrip())
    else:
        print('No new containers available in this list.')
    return available


def pick_guests(available):
    while True:
        answer = ask('Type IDs to add (spaces or commas), all, or Enter to skip').lower()
        if answer == 'all':
            return list(available)
        if answer in ('', 'none'):
            return []
        fields = answer.replace(',', ' ').split()
        if fields and all(re.fullmatch(VMID, k) and int(k) in available for k in fields):
            return list(dict.fromkeys(map(int, fields)))
        print('Choose only IDs under Available containers. Use Q to cancel.')


def known_node(data):
    nodes = [name[5:] for name in data if name.startswith('node:')]
    print('Select a saved node to refresh containers or review sign-in and Atlas files.')
    for i, node in enumerate(nodes, 1):
        entry = data['node:' + node]
        print(f'  {i}  {node}  ·  {entry["host"]}  ·  approved IDs {id_list(sorted(approved(entry)))}')
    print('  N  Add a node')
    choice = ask('Choose a node [1]', ['', 'n', *map(str, range(1, len(nodes)+1))])
    return None if choice == 'n' else nodes[int(choice or 1)-1]


def compose_plan(stage, policy):
    """Stage the approved Compose map only. The shell owns the lock and rollback."""
    stage = Path(stage)
    data = json.loads((stage / 'before').read_bytes(), object_pairs_hook=unique)
    cfg = json.loads(policy)
    require(isinstance(data, dict) and any(k.startswith('node:') for k in data), 'Set up the primary node first.')
    used = validate(data, cfg)
    service = ids(cfg.get('ATLAS_SERVICE_IDS', ''))
    host = ask('Node LAN address or DNS name, or Enter for a saved node')
    node, key, guests = parse_summary(ask('Node summary'))
    name = 'node:' + node
    if name in data:
        entry = data[name]
        check_saved_host(entry, key, host)
        print(f'Refresh {node} at {entry["host"]} on port {entry.get("port", 22)}')
        print('Public fingerprint', key)
        print('Keeping approved IDs  · ', id_list(sorted(approved(entry))))
        available = candidates(entry, guests, used, service, cfg)
        chosen = pick_guests(available) if available else []
        if not chosen:
            print('No changes made. No restart needed.')
            return
        entry.setdefault('containers', []).extend(chosen)
        print('New approvals  · ', id_list(chosen))
    else:
        require(host, 'Unknown node. Check its name or enter the address to add a new node.')
        host = address(host)
        check_new_host(data, name, key, host)
        require(not used.intersection(guests), 'A listed LXC is already assigned. Review the map first.')
        chosen = list(candidates({}, guests, used, service, cfg))
        data[name] = dict(host=host, port=22, hostKey=key, containers=chosen)
        print(f'Add {node} at {host} on port 22')
        print('Public fingerprint', key)
        print('LXC IDs  · ', id_list(chosen))
    validate(data, cfg)
    print('Host and permitted container files may be edited or permanently deleted.')
    print('Save open work. Restarting only Atlas will disconnect consoles and sign users out.')
    if ask('Save this map and restart Atlas? [y/N]', ('y', 'n', '')) != 'y':
        print('No changes made.')
        return
    with (stage / 'new').open('x', encoding='utf-8') as output:
        output.write(json.dumps(data, indent=2) + '\n')


def plan(primary, raw, before, source=()):
    cfg = settings(raw)
    wizard = primary == 'access'
    direct_install = source == ('install',)
    if direct_install:
        require(wizard and before is None, 'Use --host-access to review the existing host connection.')
    if wizard:
        primary = before is None
    if primary:
        require(before is None and not cfg.get('SFTP_TARGETS_FILE') and not cfg.get('FILE_SESSION_NODE'),
                'Already configured. Use bash setup.sh --host-access to manage access.')
        data = {}
    else:
        require(before and cfg.get('SFTP_TARGETS_FILE') == SETTING,
                'Use bash setup.sh --host-access for the first node. Configure custom maps manually.')
        data = json.loads(before, object_pairs_hook=unique)
        require(isinstance(data, dict) and any(k.startswith('node:') for k in data), 'Missing primary host.')
    used = validate(data, cfg)
    service = ids(cfg.get('ATLAS_SERVICE_IDS', ''))
    print('\nFile access  ·  Q cancels without saving')
    print('Use an existing Linux PAM account. Setup never asks for a password or private key.')
    saved = known_node(data) if wizard and data and not source else None
    refresh = False
    local_id = None
    if saved:
        node = saved
        entry = data['node:' + node]
        print(f'\nTo find new containers, run this read-only command on {saved} in Proxmox.')
        print(SUMMARY)
        line = ask(f'Paste a fresh summary for {saved}, or Enter to review saved settings only')
        if line:
            node, key, guests = parse_summary(line)
            require(node == saved, f'Expected the summary from {saved}. No changes made.')
            refresh = True
        else:
            key, guests = entry['hostKey'], {}
            print('Showing saved approvals only. New containers need a fresh summary.')
    elif len(source) == 4:
        local_id, node, key, guests = inventory(source)
        if local_id not in service:
            # A standalone upgrade can already have a regular mapping for itself.
            old = data.get('node:' + node, {})
            require(local_id not in used or (local_id in old.get('containers', []) and str(local_id) not in data),
                    'This Atlas ID has another mapping. Review its current node before enabling owner protection.')
            service.append(local_id)
            raw = setting(raw, 'ATLAS_SERVICE_IDS', ','.join(map(str, service)))
            print(f'Atlas LXC {local_id} will be marked as owner-only for direct controls.')
    else:
        # The compatibility launchers keep their old address-first order.
        if not wizard:
            default = cfg['api'] if primary else ''
            host = address(ask('Node LAN address or DNS name' + (f' [{default}]' if default else '')) or default)
        where = 'running this Atlas LXC' if direct_install else 'you want to connect'
        print(f'\nOn the Proxmox node {where}, run this read-only command.')
        print(SUMMARY)
        node, key, guests = parse_summary(ask('Paste the output line'))
        if direct_install:
            require(guests, 'Include the Atlas container ID in the summary from the host running Atlas.')
    name = 'node:' + node
    existing = data.get(name)
    if existing:
        check_saved_host(existing, key, '' if wizard else host)
        refresh = refresh or not wizard
        host = existing['host']
    else:
        if wizard:
            default = cfg['api'] if cfg['api'].split('.')[0].lower() == node.lower() else ''
            if not default:
                print(f'Use the LAN address of {node}. The Proxmox API address is {cfg["api"]}.')
                print('If this is your API node, use that same address to offer connection at sign-in.')
            host = default or address(ask(f'LAN IP or DNS name of {node}'))
        check_new_host(data, name, key, host)
        if not wizard:
            require(not used.intersection(guests), 'A listed LXC is already assigned. Review the map first.')
        data[name] = dict(host=host, hostKey=key, port=22, containers=[])
    entry = data[name]
    print(f'\n{node}  ·  {host}  ·  SSH port {entry.get("port", 22)}')
    print('Public host fingerprint', key)
    if not service and guests and source != ('remote',):
        if direct_install:
            print('Local container IDs', ', '.join(map(str, guests)))
            while True:
                answer = ask('Which ID runs this Atlas LXC? Q to skip host setup')
                if re.fullmatch(VMID, answer) and int(answer) in guests:
                    break
                print('Choose the Atlas ID from this host. Its files need separate owner approval.')
        else:
            answer = ask('Which ID runs Atlas on this node? Enter for a different node')
        if answer:
            require(re.fullmatch(VMID, answer) and int(answer) in guests and int(answer) not in used,
                    'Choose an unmapped Atlas ID on this node.')
            local_id = int(answer)
            service.append(local_id)
            raw = setting(raw, 'ATLAS_SERVICE_IDS', answer)
            print(f'Atlas LXC {local_id} will be marked as owner-only for direct controls.')
    if local_id in entry.get('containers', []):
        print(f'Atlas LXC {local_id} is already mapped. Its files can contain secrets.')
        if os.access(SFTP, os.X_OK) and ask('Restrict this mapping to owner-only read access? [y/N]',
                                           ('y', 'n', '')) == 'y':
            entry['containers'].remove(local_id)
            if local_id in entry.get('writableProtected', []):
                entry['writableProtected'].remove(local_id)
            entry.setdefault('serviceReadOnly', []).append(local_id)
        else:
            print('Keeping the current file mapping. Owner protection still applies.')
    elif existing:
        print('Existing mappings and file permissions will be kept.')
    available = candidates(entry, guests, used, service, cfg) if not saved or refresh else {}
    # Never infer a self target on another node, or include it in "all".
    self_ids = [n for n in service if not refresh and n not in used and (n == local_id or
                (not local_id and source != ('remote',) and (n in guests or (saved and len(service) == 1))))]
    if self_ids and not os.access(SFTP, os.X_OK):
        print('Atlas files are unavailable because this LXC lacks the OpenSSH SFTP helper.')
        print('Inside the Atlas LXC run apt-get install openssh-sftp-server, then repeat setup.')
        self_ids = []
    automatic = cfg.get('FILE_SESSION_NODE') == node
    eligible = host.lower() == cfg['api'] and (not cfg.get('FILE_SESSION_NODE') or automatic)
    if refresh:
        print('Keeping current sign-in and Atlas file access.')
    elif eligible:
        print('Connect at sign-in uses the verified Atlas password once for SSH to this node.')
        print('It requires the same PAM password on this host. Atlas saves no password.')
    else:
        print('Connect once in Atlas. If your PAM username and password match,')
        print('choose Connect at Atlas sign-in for this node when offered.')
    quick = False
    if wizard and available and eligible and not refresh:
        print('\n  A  All listed containers and connect at sign-in')
        print('  C  Choose containers and sign-in separately')
        quick = ask('Setup [C]', ('a', 'c', '')) == 'a'
    chosen = list(available) if quick else pick_guests(available) if available else []
    if chosen:
        entry.setdefault('containers', []).extend(chosen)
    if saved and not refresh:
        for n in entry.get('serviceReadOnly', [])[:]:
            if ask(f'Remove owner read-only access for Atlas LXC {n} on {node}? [y/N]', ('y', 'n', '')) == 'y':
                entry['serviceReadOnly'].remove(n)
                if not entry['serviceReadOnly']:
                    del entry['serviceReadOnly']
    for n in self_ids:
        print(f'Atlas LXC {n} is separate. Its files may contain secrets. Writes could break this dashboard.')
        if saved:
            print(f'Confirm LXC {n} runs on {node} in Proxmox before adding it.')
            answer = ask(f'Type {n} to let owners view it read-only on {node}, or Enter to skip', (str(n), ''))
        else:
            answer = ask(f'Allow owners to view LXC {n} read-only on {node}? [y/N]', ('y', 'n', ''))
        if answer in ('y', str(n)):
            entry.setdefault('serviceReadOnly', []).append(n)
    if eligible and not refresh:
        choice = '2' if quick else ask(
            '1  Connect manually    2  Connect at sign-in  [' + ('2' if automatic else '1') + ']',
            ('1', '2', ''))
        if choice and (choice == '2') != automatic:
            automatic = choice == '2'
            raw = setting(raw, 'FILE_SESSION_NODE', node if automatic else '')
    if primary:
        raw = setting(raw, 'SFTP_TARGETS_FILE', SETTING)
    cfg = settings(raw)
    validate(data, cfg)
    print(f'\nReview  ·  {node} via {host}')
    print('  Sign-in       ', 'Connect at sign-in' if automatic else 'Manual in Cluster → Host access')
    if chosen:
        print('  New approvals ', id_list(chosen))
    print('  Containers    ', id_list(entry.get('containers', [])))
    if entry.get('pythonReadOnly'):
        print('  Python read-only', id_list(entry['pythonReadOnly']))
    if entry.get('serviceReadOnly'):
        print('  Atlas read-only', ', '.join(map(str, entry['serviceReadOnly'])), '· owners only')
    print('Host access can allow shell commands and permanent file changes. Existing protections apply.')
    new_map = before if before and data == json.loads(before) else (json.dumps(data, indent=2) + '\n').encode()
    return raw, new_map, cfg, node


def save(path, content, mode):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
            os.fchmod(fd, mode)
            stream.flush()
            os.fsync(fd)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def healthy(cfg):
    conn = http.client.HTTPConnection(cfg['ATLAS_BIND_IP'], int(cfg['ATLAS_PORT']), timeout=2)
    try:
        if systemctl('is-active', '--quiet').returncode != 0:
            return False
        conn.request('GET', '/api/config')
        response = conn.getresponse()
        return response.status == 200 and json.loads(response.read(65536)).get('atlas') is True
    except (OSError, ValueError, http.client.HTTPException, AttributeError):
        return False
    finally:
        conn.close()


def restart(cfg):
    if systemctl('restart').returncode == 0:
        for _ in range(15):
            if healthy(cfg):
                return True
            time.sleep(1)
    return False


def feature_changes(cfg):
    # Keep the menu shared with setup. No passwords, host settings or inherited
    # shell variables are passed to the subprocess.
    menu = Path(__file__).resolve().parents[1]
    for path in (menu / 'scripts', menu / 'scripts/setup-ui.sh', menu / '.env.example'):
        require(not path.is_symlink(), 'Use a complete trusted checkout.')
    keys = {k for k in settings((menu / '.env.example').read_bytes())
            if k.startswith('ENABLE_') or k == 'PERSIST_WORKSPACE'}
    values = {k: cfg[k] for k in keys.intersection(cfg)}
    require(all(v in ('0', '1') for v in values.values()), 'Invalid Atlas feature switch.')
    result = subprocess.run(['/bin/bash', '-euc', 'exec 3>&1 >&2; source ./scripts/setup-ui.sh; atlas_existing_features'],
                            cwd=menu, stdout=subprocess.PIPE, text=True,
                            env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C.UTF-8',
                                 'TERM': os.getenv('TERM', 'dumb'), 'NO_COLOR': os.getenv('NO_COLOR', ''), **values})
    require(result.returncode == 0, 'Could not finish feature selection. No changes made.')
    changes = {}
    for line in result.stdout.splitlines():
        key, _, value = line.partition('=')
        require(key in keys and value in ('0', '1') and key not in changes, 'Unexpected feature choice.')
        changes[key] = value
    return changes


def feature_plan(raw):
    cfg_raw = raw
    cfg = settings(raw)
    changes = feature_changes(cfg)
    if not changes:
        return raw, cfg
    print('\nProposed changes to /etc/atlas.env')
    for key, value in changes.items():
        print(f'  {key}  →  {"ON" if value == "1" else "OFF"}')
        line = f'{key}={value}'.encode()
        if key in cfg:
            raw = re.sub(rb'^' + key.encode() + rb'=[01]$', line, raw, flags=re.MULTILINE)
        else:
            raw += (b'' if raw.endswith(b'\n') else b'\n') + line + b'\n'
    new = settings(raw)
    require(all(new[k] == v for k, v in changes.items()), 'Could not apply all selected settings.')
    power = new.get('ENABLE_POWER') == '1'
    reboot = new.get('ENABLE_NODE_RESTART') == '1'
    if changes.get('ENABLE_FIREWALL_ADMIN') == '1':
        print('Applying firewall changes can block access. Keep a separate recovery console.')
    if changes.get('ENABLE_POWER') == '1':
        print('Users with Proxmox power permissions can stop and restart guests.')
        if new.get('ENABLE_ROLLBACK') == new.get('ENABLE_SNAPSHOT') == '1':
            print('This also activates your existing snapshot restore setting.')
    if new.get('ENABLE_CONSOLE') == '0':
        print('Host Shell and extra shells require Consoles. Their individual switches are preserved.')
    if not power and new.get('ENABLE_MACHINE_CREATE') == '1':
        print('Creation is available. Starting a guest from Atlas requires Power controls.')
    if reboot and not power:
        print('Node reboot remains unavailable until Power controls are enabled.')
    if reboot and (changes.get('ENABLE_NODE_RESTART') == '1' or changes.get('ENABLE_POWER') == '1'):
        print('WARNING — Node reboot lets authorized Atlas owners restart a whole Proxmox host.')
        print('Using it can interrupt every guest, including Atlas. Setup itself never reboots a node.')
        while True:
            answer = input('Type ALLOW REBOOT to enable this setting or press Enter to cancel all changes > ')
            if answer == 'ALLOW REBOOT':
                break
            if answer.strip().lower() in ('', 'n', 'no', 'q', 'quit', 'cancel'):
                return cfg_raw, cfg
            print('Confirmation did not match. Please try again.')
    return raw, new


def configure(primary, source=()):
    original = snapshot()
    raw, before, target = original
    if primary is None:
        new_env, cfg = feature_plan(raw)
        if raw == new_env:
            print('No changes made.')
            return
        new_map = before
    else:
        new_env, new_map, cfg, node = plan(primary, raw, before, source)
        if (new_env, new_map) == (raw, before):
            print('Already configured. No restart needed.')
            next_steps(cfg, node)
            return
    print('Restarting Atlas disconnects consoles and signs users out. Save open work.')
    if ask('Save changes and restart only Atlas? [y/N]', ('y', 'yes', 'n', 'no', '')) not in ('y', 'yes'):
        print('No changes made.')
        return
    require(healthy(cfg), 'Atlas must be healthy before setup. No changes made.')
    require(snapshot() == original, 'Configuration changed. Run setup again.')
    prefix = '.feature-backup-' if primary is None else '.host-backup-'
    backup = Path(tempfile.mkdtemp(prefix=prefix, dir=BASE.parent if MAP.parent == BASE else BASE))
    save(backup / 'atlas.env', raw, 0o600)
    if before is not None and new_map != before:
        save(backup / 'targets.json', before, 0o600)
    print('Private backup', backup)
    try:
        if new_map != before:
            save(MAP, new_map, 0o644)
        if raw != new_env:
            save(ENV, new_env, 0o600)
        require(restart(cfg), 'Atlas did not start with the new settings.')
        require(snapshot() == (new_env, new_map, target), 'Settings changed while restarting.')
    except BaseException:
        current_env, current_map, release = snapshot()
        require(release == target and current_env in (raw, new_env) and current_map in (before, new_map),
                f'Concurrent changes detected. Review {backup} manually.')
        if current_env != raw:
            save(ENV, raw, 0o600)
        if current_map != before:
            if before is None:
                MAP.unlink()
            else:
                save(MAP, before, 0o644)
        require(restart(cfg), 'Original settings restored. Check systemctl status atlas.')
        print('Restored previous Atlas settings.', file=sys.stderr)
        raise
    if primary is None:
        print('Atlas is ready. Sign back in to see your updated controls.')
        return
    print('Atlas is ready. Sign back in.')
    next_steps(cfg, node)


def next_steps(cfg, node):
    if cfg.get('FILE_SESSION_NODE') == node:
        print(f'Atlas will try {node} automatically at sign-in. If SSH fails, use Cluster → {node} → Host access.')
    else:
        print(f'Open Cluster → {node} → Host access to connect.')
        print('To reconnect at future logins, see Preferences → Node sign-in in Atlas 4.9.9 or later.')
    print('In File explorer, choose the container and Via host.')


def main():
    global MAP, SETTING
    if len(sys.argv) == 4 and sys.argv[1] == 'compose':
        return compose_plan(*sys.argv[2:])
    require((len(sys.argv) == 2 and sys.argv[1] in ('primary', 'extra', 'features', 'access'))
            or (len(sys.argv) == 3 and sys.argv[1] == 'access' and sys.argv[2] in ('remote', 'install'))
            or (len(sys.argv) == 6 and sys.argv[1] == 'access'), 'Run an Atlas setup shell script.')
    require(os.geteuid() == 0 and Path('/run/systemd/system').is_dir()
            and not Path('/etc/pve').exists() and not Path('/usr/sbin/pveversion').exists(),
            'Run as root inside the installer-managed Atlas LXC.')
    lxc = Path('/run/systemd/container')
    detected = subprocess.run(['/usr/bin/systemd-detect-virt', '--container'], stdout=subprocess.PIPE,
                              env={'PATH': '/usr/bin:/bin'}, timeout=5).stdout.strip()
    require(detected in (b'lxc', b'lxc-libvirt') or
            (lxc.is_file() and lxc.read_bytes().strip() in (b'lxc', b'lxc-libvirt')),
            'This helper requires an LXC. Use the manual target map for custom installations.')
    os.umask(0o077)
    if sys.argv[1] == 'access' and not os.path.lexists(BASE / '.atlas-native-v1'):
        require(sys.argv[2:] != ['install'], 'Install the native Atlas service before setting up host access.')
        MAP = BASE / 'targets.json'
        SETTING = str(MAP)
        # Share the updater's lock so a target change cannot race a release switch.
        fd = os.open('/run/atlas-upgrade.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    else:
        fd = os.open(BASE.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        configure({'features': None, 'primary': True, 'extra': False, 'access': 'access'}[sys.argv[1]],
                  tuple(sys.argv[2:]))
    finally:
        os.close(fd)


def interrupted(*_):
    raise KeyboardInterrupt


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGHUP, interrupted)
    try:
        main()
    except Cancelled as error:
        print(error)
    except (ValueError, OSError, subprocess.SubprocessError, KeyboardInterrupt, EOFError) as error:
        sys.exit(f'Setup stopped ({type(error).__name__}). Review the Atlas configuration and service.')
