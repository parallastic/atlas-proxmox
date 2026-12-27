#!/usr/bin/env bash
# Print the self-contained installer for review and transfer to a Proxmox host.
# Nothing in this script edits a host, a container, or sudoers.
set -euo pipefail
cd -- "$(dirname -- "$0")"
if (( $# )); then
  echo "Usage: bash setup-sudo.sh > atlas-sudo-install.py" >&2
  exit 2
fi
if command -v node >/dev/null; then
  exec node src/host-bridge.mjs
fi
if ! command -v docker >/dev/null; then
  echo 'Use Node.js 24 or the updated Atlas Docker Compose installation.' >&2
  exit 1
fi
exec docker compose run --rm --no-deps -T atlas node src/host-bridge.mjs
