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
confirm() {
  local answer
  if [[ ! -t 0 || ! -t 1 ]]; then
    IFS= read -r answer && [[ ${answer,,} == y || ${answer,,} == yes ]]
    return
  fi
  while IFS= read -r -p "Press Enter to $1 or Q to cancel > " answer; do
    case ${answer,,} in
      ''|y|yes) return 0 ;;
      n|no|q|quit|cancel) return 1 ;;
    esac
    echo 'Unrecognized answer. Try again.'
  done
  return 1
}
echo "Download the public repository https://github.com/$repository into ./$destination."
confirm 'download Atlas' || exit 0
git clone --branch main "https://github.com/$repository.git" "$destination"
cd "$destination"
echo 'Downloaded the project. Review README.md, setup.sh, compose.yaml and Dockerfile before running.'
if confirm 'run setup'; then bash setup.sh; else echo 'When ready, run cd atlas-proxmox && bash setup.sh'; fi
