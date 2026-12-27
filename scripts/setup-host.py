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
SUMMARY = r"""
Run this read-only command on the trusted Proxmox host.

printf '%s %s %s\n' "$(hostname -s)" "$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')" "$(pct list | awk 'NR>1 {print $1}' | paste -sd, -)"

Paste only the node name, public fingerprint and optional comma-separated LXC IDs.
Remove the Atlas LXC and any unwanted IDs. For host checks only, omit all IDs.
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


def snapshot():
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
            fields.update(('containers', 'pythonReadOnly', 'writableProtected'))
        require(isinstance(entry, dict) and entry.keys() <= fields, 'Unexpected target settings.')
        address(entry.get('host'))
        fingerprint(entry.get('hostKey'))
        port = entry.get('port', 22)
        require(type(port) is int and 1 <= port <= 65535, 'Invalid SSH port.')
        if node:
            normal, readonly, writes = (entry.get(k, []) for k in ('containers', 'pythonReadOnly', 'writableProtected'))
            for group in (normal, readonly, writes):
                require(isinstance(group, list) and all(type(i) is int and re.fullmatch(VMID, str(i)) for i in group),
                        'Invalid target list.')
            require(set(writes) <= blocked.intersection(normal) and set(readonly) <= blocked
                    and all(str(i) not in data for i in readonly), 'Check protected target assignments.')
            for i in normal + readonly:
                require(i not in used, f'LXC {i} is already mapped. Review its current node.')
                used.add(i)
    auto = cfg.get('FILE_SESSION_NODE')
    if auto:
        require(data.get('node:' + auto, {}).get('host', '').lower() == cfg['api'],
                'Automatic sign-in must match the Proxmox API host.')
    return used | {int(k) for k in data if k.isdigit()}


def plan(primary, raw, before):
    cfg = settings(raw)
    if primary:
        require(before is None and not cfg.get('SFTP_TARGETS_FILE') and not cfg.get('FILE_SESSION_NODE'),
                'A host map is already configured. For another host run bash setup-node.sh --native.')
        data = {}
    else:
        require(before and cfg.get('SFTP_TARGETS_FILE') == SETTING,
                'Run bash setup-files.sh --native first. Configure custom maps manually.')
        data = json.loads(before, object_pairs_hook=unique)
        require(isinstance(data, dict) and any(k.startswith('node:') for k in data), 'Missing primary host.')
    used = validate(data, cfg)
    print('Host access for package checks, services and files over SSH on port 22.')
    print('Use an existing eligible PAM account with password SSH from Atlas. No SSH or user settings change.')
    print(SUMMARY)
    default = cfg['api'] if primary else ''
    prompt = f' [{default}]' if default else ''
    host = address(input(f'Node LAN address or DNS name{prompt} > ').strip() or default)
    summary = input('Node summary > ').split()
    require(len(summary) in (2, 3) and re.fullmatch(LABEL, summary[0]), 'Expected node, fingerprint and optional IDs.')
    node, key = summary[:2]
    fingerprint(key)
    requested = ids(summary[2] if len(summary) == 3 else '')
    service = set(ids(cfg.get('ATLAS_SERVICE_IDS', '')))
    selected = [i for i in requested if i not in service]
    if service.intersection(requested):
        print('Excluded Atlas service containers from the new mapping.')
    require(not used.intersection(selected), 'One or more IDs already have a target. Review the map first.')
    name = 'node:' + node
    for existing, entry in data.items():
        require(existing.lower() != name.lower() and address(entry['host']) != host and entry['hostKey'] != key,
                'Node name, address or fingerprint already configured.')
    data[name] = dict(host=host, hostKey=key, port=22, containers=selected)
    print(f'{node} at {host} on port 22 · {key}')
    print('Included LXCs', ', '.join(map(str, selected)) or 'none')
    print('Host access may allow shell commands, file edits and permanent deletion. Existing protections still apply.')
    print('Manual connection in Cluster → Host access is enough for package checks.')
    if primary:
        lines = [line for line in raw.splitlines() if not line.startswith((b'SFTP_TARGETS_FILE=', b'FILE_SESSION_NODE='))]
        lines.append(f'SFTP_TARGETS_FILE={SETTING}'.encode())
        if host == default and input('Also reuse eligible Atlas login passwords for SSH to this API host? [y/N] ').strip().lower() == 'y':
            lines.append(f'FILE_SESSION_NODE={node}'.encode())
        raw = b'\n'.join(lines) + b'\n'
    cfg = settings(raw)
    validate(data, cfg)
    print('Connection', 'automatic' if cfg.get('FILE_SESSION_NODE') == node else 'manual')
    return raw, (json.dumps(data, indent=2) + '\n').encode(), cfg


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
        if input('Type ALLOW REBOOT to enable this setting or press Enter to cancel all changes > ') != 'ALLOW REBOOT':
            return cfg_raw, cfg
    return raw, new


def configure(primary):
    original = snapshot()
    raw, before, target = original
    if primary is None:
        new_env, cfg = feature_plan(raw)
        if raw == new_env:
            print('No changes made.')
            return
        new_map = before
    else:
        new_env, new_map, cfg = plan(primary, raw, before)
    print('Restarting Atlas disconnects consoles and signs users out. Save open work.')
    if input('Save changes and restart only Atlas? [y/N] ').strip().lower() != 'y':
        print('No changes made.')
        return
    require(healthy(cfg), 'Atlas must be healthy before setup. No changes made.')
    require(snapshot() == original, 'Configuration changed. Run setup again.')
    prefix = '.feature-backup-' if primary is None else '.host-backup-'
    backup = Path(tempfile.mkdtemp(prefix=prefix, dir=BASE))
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
    print('Sign back in. Open Cluster → Host access for this node, connect and retry Updates.')


def main():
    require(len(sys.argv) == 2 and sys.argv[1] in ('primary', 'extra', 'features'), 'Run an Atlas setup shell script.')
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
    fd = os.open(BASE.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        configure(None if sys.argv[1] == 'features' else sys.argv[1] == 'primary')
    finally:
        os.close(fd)


def interrupted(*_):
    raise KeyboardInterrupt


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGHUP, interrupted)
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError, KeyboardInterrupt, EOFError) as error:
        sys.exit(f'Setup stopped ({type(error).__name__}). Review the Atlas configuration and service.')
