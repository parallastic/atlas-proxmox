#!/usr/bin/env bash
# Run as the local user who will manage this installation. No root privileges
# are needed by this script. Docker access is required to start the service.
set -euo pipefail
umask 077
for program in ssh ssh-keygen git; do
  command -v "$program" >/dev/null || { echo "Please install $program first."; exit 1; }
done
repository='parallastic/atlas-proxmox'
destination=atlas-proxmox
key="$HOME/.ssh/atlas-proxmox-readonly"
if [[ -e $destination || -L $destination ]]; then
  echo "The $destination path already exists. For an existing clone, run cd $destination && bash update.sh"
  exit 1
fi
echo 'This downloads Atlas from its private GitHub repository. GitHub will see your Git connections.'
echo 'A dedicated key lets this machine download updates without a personal GitHub account.'
if [[ ! -e $key && ! -e $key.pub && ! -L $key && ! -L $key.pub ]]; then
  read -r -p 'Create the local Atlas download key? [y/N] ' yes
  [[ $yes == y || $yes == Y ]] || exit 0
  mkdir -p "$HOME/.ssh"
  ssh-keygen -q -t ed25519 -C atlas-download -f "$key"
fi
[[ -f $key && -f $key.pub && ! -L $key && ! -L $key.pub ]] || { echo 'Expected a complete Atlas download key pair.'; exit 1; }
read -r algorithm public_key _ < "$key.pub"
[[ $algorithm == ssh-ed25519 && $public_key =~ ^[A-Za-z0-9+/]+=*$ ]] || { echo 'Invalid public key.'; exit 1; }
echo 'Give the repository owner only this PUBLIC line. Never share the private file.'
printf '\n%s %s atlas-download\n\n' "$algorithm" "$public_key"
echo "The owner adds that line at https://github.com/$repository/settings/keys with Allow write access unchecked."
echo 'On the first connection compare the GitHub host fingerprint with https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints'
read -r -p 'Once the read-only key is added, clone into ./atlas-proxmox? [y/N] ' yes
[[ $yes == y || $yes == Y ]] || exit 0
# The per-repository command stays local to this clone. Keep normal host verification.
git clone -c 'core.sshCommand=ssh -i "$HOME/.ssh/atlas-proxmox-readonly" -o IdentitiesOnly=yes' --branch main "git@github.com:$repository.git" "$destination"
cd "$destination"
echo 'Downloaded the project. Review README.md, setup.sh, compose.yaml and Dockerfile before running.'
read -r -p 'Run the Atlas setup now? [y/N] ' yes
if [[ $yes == y || $yes == Y ]]; then bash setup.sh; else echo 'When ready, run cd atlas-proxmox && bash setup.sh'; fi
