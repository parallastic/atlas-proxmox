#!/usr/bin/env bash
# Add a pinned host or more containers to the standard Atlas installation.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
if [[ $# == 0 && -t 0 && ! -L scripts && -f scripts/setup-ui.sh && ! -L scripts/setup-ui.sh ]]; then
  source ./scripts/setup-ui.sh
  atlas_banner 'Add a node or refresh containers'
fi
die() { printf '%s\n' "$*" >&2; exit 1; }
[[ ! -L scripts && -f scripts/setup-host.py && ! -L scripts/setup-host.py ]] || die 'Use a complete trusted Atlas checkout.'
if [[ $# == 1 && $1 == --native ]]; then
  [[ -x /usr/bin/python3 ]] || die 'Install Python 3 in the Atlas LXC first.'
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
Add a trusted Proxmox node or refresh containers for an existing node.
A refresh keeps the saved SSH address, port, fingerprint and approved IDs.
Atlas verifies the SSH host identity before using the password you
provide in Cluster → Host access.
Your account can opt in to automatic connections. Atlas saves no password.
The selected Linux account needs password SSH from Atlas (default port 22).

In the selected node's trusted Proxmox shell, run this read-only command.

printf '%s %s %s\n' "$(hostname -s)" "$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')" "$(pct list | awk 'NR>1 {print $1}' | paste -sd, -)"

Paste its fresh public summary below. For a new node, remove IDs you want
to skip. For a saved node, choose which additional IDs to approve next.
Do not paste a password, a private key or a Proxmox ticket.
INFO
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
policy=$(compose exec -T atlas node -e '
  const {PROTECTED_IDS, ATLAS_SERVICE_IDS} = process.env;
  console.log(JSON.stringify({PROTECTED_IDS, ATLAS_SERVICE_IDS}));
' </dev/null)
python3 -ISB ./scripts/setup-host.py compose "$stage" "$policy"
[[ -f $stage/new ]] || exit 0
ready() {
  compose exec -T atlas node --input-type=module -e '
    import {readFileSync} from "node:fs";
    const map = readFileSync(process.env.SFTP_TARGETS_FILE);
    if (!map.equals(readFileSync(0))) process.exit(1);
    JSON.parse(map);
    const response = await fetch("http://127.0.0.1:8787/api/config", {signal:AbortSignal.timeout(2300),redirect:"error"});
    if (!response.ok || (await response.json()).atlas !== true) process.exit(1);
  ' <"$1" >/dev/null 2>&1
}
ready "$stage/before" || die 'Atlas is not healthy with the existing file map. No changes made.'
cp "$stage/new" "$stage/candidate"
chmod --reference="$stage/before" "$stage/candidate"
[[ ! -L $map ]] && cmp -s "$stage/before" "$map" || die 'Map changed while waiting. Run setup again.'
applied=yes
mv -T "$stage/candidate" "$map"
compose restart atlas
for n in {1..15}; do
  if ready "$stage/new"; then
    applied=no
    echo 'Map updated. Sign in with your eligible PAM account and choose Cluster → Host access to connect.'
    printf 'Same PAM username and password here? Choose Connect at Atlas sign-in to reconnect on future logins.\n'
    exit 0
  fi
  sleep 1
done
die 'Atlas did not load the new file map.'
