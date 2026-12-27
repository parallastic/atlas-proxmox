#!/usr/bin/env bash
# Add a pinned, on-demand host to the standard Atlas installation.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
if [[ $# == 0 && -t 0 && ! -L scripts && -f scripts/setup-ui.sh && ! -L scripts/setup-ui.sh ]]; then
  source ./scripts/setup-ui.sh
  atlas_banner 'Connect another node'
fi
die() { printf '%s\n' "$*" >&2; exit 1; }
if [[ $# == 1 && $1 == --native ]]; then
  [[ -x /usr/bin/python3 ]] || die 'Install Python 3 in the Atlas LXC first.'
  [[ ! -L scripts && -f scripts/setup-host.py && ! -L scripts/setup-host.py ]] || die 'Use a complete trusted Atlas checkout.'
  exec /usr/bin/python3 -ISB ./scripts/setup-host.py extra
fi
[[ $# == 0 ]] || die 'Usage: bash setup-node.sh [--native]'
map=certs/targets.json
[[ -f .env && ! -L .env && -d certs && ! -L certs && -f $map && ! -L $map ]] ||
  die 'Run bash setup-files.sh for the primary host first. Custom maps need manual configuration.'
[[ $(grep -Ec '^[[:space:]]*(export[[:space:]]+)?SFTP_TARGETS_FILE[[:space:]]*=' .env) == 1 ]] &&
  grep -Fxq 'SFTP_TARGETS_FILE=./certs/targets.json' .env ||
  die 'This helper requires the standard ./certs/targets.json map.'
for bin in python3 docker flock; do command -v "$bin" >/dev/null || die "Install $bin first."; done
while IFS= read -r ref; do unset "${ref:2}"; done < <(grep -oE '\$\{[A-Z][A-Z0-9_]*' compose.yaml)
compose() { docker compose --env-file .env -f compose.yaml "$@"; }
compose config --quiet
exec 9<certs
flock -n 9 || die 'Another host setup is in progress.'
cat <<'INFO'
Add one trusted Proxmox node in this cluster. Atlas will verify its SSH host
identity before using the password you provide in Cluster → Host access.
Your account can opt in to automatic connections. Atlas saves no password.
The selected Linux account needs password SSH on port 22 from Atlas.

In the additional node's trusted Proxmox shell, run this read-only command.

printf '%s %s %s\n' "$(hostname -s)" "$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')" "$(pct list | awk 'NR>1 {print $1}' | paste -sd, -)"

Paste its public summary below. Remove any LXC IDs you want to skip.
Do not paste a password, a private key or a Proxmox ticket.
INFO
read -r -p 'Node LAN address or DNS name > ' host
read -r -p 'Node summary > ' node fingerprint ids extra
[[ -z $extra ]] || die 'Unexpected fields in the summary.'
stage=$(mktemp -d certs/.node.XXXXXXXX)
applied=no
cleanup() {
  local rc=$?
  trap - EXIT
  if [[ $applied == yes ]]; then
    if [[ -f $map && ! -L $map ]] && cmp -s "$stage/new" "$map"; then
      mv -T "$stage/before" "$map" || die "Restore $stage/before manually."
      echo 'Restored the previous file map. Restarting Atlas.' >&2
      compose restart atlas || die "Check docker compose logs atlas. The old map is restored."
    elif ! cmp -s "$stage/before" "$map"; then
      die "The map changed during setup. Preserved the original at $stage/before for manual review."
    fi
  fi
  rm -f -- "$stage/new" "$stage/candidate" "$stage/before"
  rmdir -- "$stage"
  exit "$rc"
}
trap cleanup EXIT
cp -p "$map" "$stage/before"
python3 -I - "$stage" "$host" "$node" "$fingerprint" "$ids" <<'PY'
import base64, ipaddress, json, pathlib, re, sys
stage, host, node, key, ids = sys.argv[1:]
stage = pathlib.Path(stage)
def fail(msg):
    raise SystemExit(msg)
def unique(items):
    d = dict(items)
    if len(d) != len(items):
        fail("Existing file map has duplicate keys. Fix it before adding a node.")
    return d
label = r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
def canonical(address):
    if not isinstance(address,str) or not address or '%' in address:
        fail("Use a valid DNS name or IP address without a URL or port.")
    try:
        ip = ipaddress.ip_address(address)
        return str(getattr(ip,'ipv4_mapped',None) or ip)
    except ValueError:
        if len(address)>253 or re.fullmatch(r"[0-9.]+", address) or not all(re.fullmatch(label,p) for p in address.split('.')):
            fail("Use a valid DNS name or IP address without a URL or port.")
        return address.lower()
try:
    data=json.loads((stage/'before').read_bytes(),object_pairs_hook=unique)
except (ValueError,OSError):
    fail("Could not read the existing file map.")
if not isinstance(data,dict) or not any(k.startswith('node:') for k in data):
    fail("Set up the primary node first.")
host=canonical(host)
if not re.fullmatch(label,node):
    fail("Invalid Proxmox node name.")
if not re.fullmatch(r"SHA256:[a-zA-Z0-9+/]{43}",key) or base64.b64encode(base64.b64decode(key[7:]+'=')).decode() != key[7:]+'=':
    fail("Invalid SHA256 public fingerprint.")
if ids and not re.fullmatch(r"[1-9][0-9]{2,8}(?:,[1-9][0-9]{2,8})*",ids):
    fail("Expected comma-separated LXC IDs.")
ids=[int(s) for s in ids.split(',')] if ids else []
if len(set(ids))!=len(ids):
    fail("Each LXC ID must appear only once.")
used=set()
for name, entry in data.items():
    if not isinstance(entry,dict):
        fail("Invalid existing map.")
    if name.lower() == 'node:'+node.lower():
        fail("This node name is already configured.")
    if canonical(entry.get('host'))==host or entry.get('hostKey')==key:
        fail("This address or public fingerprint is already configured.")
    if name.isdigit():
        used.add(int(name))
    for field in ('containers','pythonReadOnly'):
        prior=entry.get(field,[])
        if not isinstance(prior,list) or any(type(v)!=int for v in prior):
            fail("Invalid LXC list in the existing map.")
        used.update(prior)
overlap=used.intersection(ids)
if overlap:
    fail("Already mapped IDs: "+', '.join(map(str,sorted(overlap)))+". Review the old node entry before moving an ID.")
data['node:'+node]={'host':host,'port':22,'hostKey':key,'containers':ids}
(stage/'new').write_text(json.dumps(data,indent=2)+'\n',encoding='utf-8')
print("Add",node,"at",host,"on port 22")
print("Public fingerprint",key)
print("LXC IDs",', '.join(map(str,ids)) or 'none')
PY
echo 'Host and permitted container files may be edited or permanently deleted.'
echo 'Save open work. Restarting only Atlas will disconnect consoles and sign users out.'
read -r -p 'Add this node and restart Atlas? [y/N] ' answer
[[ $answer == y || $answer == Y ]] || { echo 'No changes made.'; exit 0; }
ready() {
  compose exec -T atlas node --input-type=module -e '
    import {readFileSync} from "node:fs";
    const map = JSON.parse(readFileSync(process.env.SFTP_TARGETS_FILE, "utf8"));
    if (process.argv[1] && map["node:"+process.argv[1]]?.hostKey !== process.argv[2]) process.exit(1);
    const response = await fetch("http://127.0.0.1:8787/api/config", {signal:AbortSignal.timeout(2300),redirect:"error"});
    if (!response.ok || (await response.json()).atlas !== true) process.exit(1);
  ' "$@" >/dev/null 2>&1
}
ready || die 'Atlas is not healthy with the existing file map. No changes made.'
cp "$stage/new" "$stage/candidate"
chmod --reference="$stage/before" "$stage/candidate"
[[ ! -L $map ]] && cmp -s "$stage/before" "$map" || die 'Map changed while waiting. Run setup again.'
applied=yes
mv -T "$stage/candidate" "$map"
compose restart atlas
for n in {1..15}; do
  if ready "$node" "$fingerprint"; then
    applied=no
    printf 'Map updated. Sign in with your eligible PAM account and choose Cluster → %s → Host access to connect.\n' "$node"
    printf 'Same PAM username and password here? Choose Connect at Atlas sign-in to reconnect on future logins.\n'
    exit 0
  fi
  sleep 1
done
die 'Atlas did not load the new file map.'
