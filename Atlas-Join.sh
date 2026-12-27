#!/usr/bin/env bash
# Run as the local user who will manage this installation. No root privileges
# are needed to download the repository. Review the setup options before installing.
set -euo pipefail
umask 077
command -v git >/dev/null || { echo 'Please install Git first.'; exit 1; }
repository='parallastic/atlas-proxmox'
destination=atlas-proxmox
if [[ -e $destination || -L $destination ]]; then
  echo "The $destination path already exists. For an existing clone, run cd $destination && bash update.sh"
  exit 1
fi
echo "Download the public repository https://github.com/$repository into ./$destination."
read -r -p 'Continue? [y/N] ' yes
[[ $yes == y || $yes == Y ]] || exit 0
git clone --branch main "https://github.com/$repository.git" "$destination"
cd "$destination"
echo 'Downloaded the project. Review README.md, setup.sh, compose.yaml and Dockerfile before running.'
read -r -p 'Run the Atlas setup now? [y/N] ' yes
if [[ $yes == y || $yes == Y ]]; then bash setup.sh; else echo 'When ready, run cd atlas-proxmox && bash setup.sh'; fi
