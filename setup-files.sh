#!/usr/bin/env bash
# Optionally link one trusted Proxmox host to an existing Atlas installation.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
if [[ $# == 0 && -t 0 && ! -L scripts && -f scripts/setup-ui.sh && ! -L scripts/setup-ui.sh ]]; then
  source ./scripts/setup-ui.sh
  atlas_banner 'Host file access'
fi
die() { printf '%s\n' "$*" >&2; exit 1; }
if [[ $# == 1 && $1 == --native ]]; then
  [[ -x /usr/bin/python3 ]] || die 'Install Python 3 in the Atlas LXC first.'
  [[ ! -L scripts && -f scripts/setup-host.py && ! -L scripts/setup-host.py ]] || die 'Use a complete trusted Atlas checkout.'
  exec /usr/bin/python3 -ISB ./scripts/setup-host.py primary
fi
[[ $# == 0 ]] || die 'Usage: bash setup-files.sh [--native]'
[[ -f .env && ! -L .env ]] || die 'Run bash setup.sh first.'
[[ ! -L certs && ! -L certs/targets.json ]] || die 'Use a standard certs directory and map. See docs/configuration.md for manual setup.'
[[ ! -e certs/targets.json ]] || die 'File map already exists. Run bash setup-node.sh to refresh containers on a saved node or add a node.'
if grep -Eq '^[[:space:]]*(FILE_SESSION_NODE|SFTP_TARGETS_FILE)=[^[:space:]]' .env; then
  die 'File access is already configured. See README.md to edit your existing map.'
fi
pve_url=$(sed -n 's/^PVE_URL=//p' .env)
[[ $pve_url =~ ^https://([a-zA-Z0-9.-]+)(:[0-9]+)?/?$ ]] || die 'Use an unquoted PVE_URL with a DNS name or IPv4 address. See README.md for custom setups.'
host=${BASH_REMATCH[1]}
printf 'Optional file access through %s on SSH port 22\n' "$host"
cat <<'HELP'
This reuses an eligible PAM login for host files and selected LXC files.
The selected account must already allow password SSH on this node.
It can write and permanently delete files. No SSH service or login settings are changed.
Run this read-only line on the trusted Proxmox node in its own shell.

printf '%s %s %s\n' "$(hostname -s)" "$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')" "$(pct list | awk 'NR>1 {print $1}' | paste -sd, -)"

Copy the resulting line here. It contains only the node name, public fingerprint
and LXC IDs. Remove any IDs you do not want to browse. Do not paste a password.
HELP
read -r -p 'Node summary > ' node fingerprint ids extra
[[ $node =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]] || die 'Invalid node name.'
[[ $fingerprint =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || die 'Expected the public SHA256 fingerprint of the node.'
[[ ! $extra && ( ! $ids || $ids =~ ^[1-9][0-9]{2,8}(,[1-9][0-9]{2,8})*$ ) ]] || die 'Use comma-separated numeric LXC IDs.'
if [[ $ids ]]; then
  duplicates=$(tr ',' '\n' <<<"$ids" | sort | uniq -d)
  [[ ! $duplicates ]] || die 'Each container ID must appear only once.'
fi
printf 'Node %s (%s) • containers %s\n' "$node" "$host" "${ids:-none}"
read -r -p 'Enable host file access and restart Atlas? [y/N] ' answer
[[ $answer == y || $answer == Y ]] || { echo 'No changes made.'; exit 0; }
docker compose version >/dev/null || die 'Docker Compose is required.'
[[ -d certs ]] || mkdir -m 0755 certs
env_tmp=$(mktemp .env.files.XXXXXXXX)
map_tmp=$(mktemp certs/.targets.XXXXXXXX)
trap 'rm -f -- "$env_tmp" "$map_tmp"' EXIT
printf '{"node:%s":{"host":"%s","hostKey":"%s","port":22,"containers":[%s]}}\n' "$node" "$host" "$fingerprint" "$ids" >"$map_tmp"
# Only the public fingerprint and inventory are in the read-only bind mount.
# The container runs as node, so it must be able to read this public map.
chmod 644 "$map_tmp"
sed -E '/^[[:space:]]*(SFTP_TARGETS_FILE|FILE_SESSION_NODE)=/d' .env >"$env_tmp"
printf '\nSFTP_TARGETS_FILE=./certs/targets.json\nFILE_SESSION_NODE=%s\n' "$node" >>"$env_tmp"
# Keep inherited shell variables from overriding .env or optional Compose defaults.
while IFS= read -r ref; do unset "${ref:2}"; done < <(grep -oE '\$\{[A-Z][A-Z0-9_]*' compose.yaml)
docker compose --env-file "$env_tmp" -f compose.yaml config --quiet
ln "$map_tmp" certs/targets.json
mv -- "$env_tmp" .env
docker compose --env-file .env -f compose.yaml up -d
echo 'Sign in again with your eligible PAM account. Choose Host files or Via host in File explorer.'
