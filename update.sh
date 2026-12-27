#!/usr/bin/env bash
# Run from an Atlas main checkout. Never source the local .env as shell code.
set -euo pipefail
cd -- "$(dirname -- "$0")"
export GIT_NO_REPLACE_OBJECTS=1

fail() { printf 'Atlas update stopped. %s\n' "$*" >&2; exit 1; }
confirm_update() {
  local answer prompt='[y/N]' interactive=no
  if [[ -t 0 && -t 1 ]]; then
    interactive=yes
    prompt='[Enter to continue, N to cancel]'
  fi
  while true; do
    printf '%s %s ' "$1" "$prompt"
    IFS= read -r answer || break
    case ${answer,,} in
      y|yes) return 0 ;;
      n|no|q|quit|cancel) break ;;
      '') [[ $interactive == yes ]] && return 0; break ;;
      *)
        # Never consume another prompt's answer from scripted input.
        [[ $interactive == yes ]] || break
        echo 'Please try again. Choose Y to continue or N to cancel.' ;;
    esac
  done
  echo 'No update applied.'
  return 1
}

compose() (
  # Recheck after a fast-forward or rollback. A revision can add new defaults.
  while IFS= read -r ref; do unset "${ref:2}"; done < <(grep -oE '\$\{[A-Z][A-Z0-9_]*' compose.yaml)
  docker compose --env-file .env -f compose.yaml "$@"
)
clean() {
  local changes
  changes=$(git status --porcelain=v1 --untracked-files=normal) || return 1
  [[ -z $changes && $(git branch --show-current) == main && $(git rev-parse HEAD) == "$1" ]]
}
ready() {
  local attempt
  for ((attempt=1; attempt<=$1; attempt++)); do
    if compose exec -T atlas node --input-type=module -e '
      const r = await fetch("http://127.0.0.1:8787/api/config", {
        signal: AbortSignal.timeout(2500), redirect: "error"
      });
      const cfg = await r.json();
      if (r.status !== 200 || !(cfg.atlas === true || typeof cfg.nativeUrl === "string")) process.exit(1);
    ' >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

recover() {
  trap - EXIT
  echo 'Update failed. Checking whether the previous version can be restored safely.' >&2
  if ! clean "$next"; then
    fail "The checkout changed. No rollback attempted. Inspect git status. Previous commit $old, image $backup."
  fi
  # Undo only this fast-forward. Never discard working files or local commits.
  git reset --keep "$old" || fail "Restore commit $old manually. Previous image $backup."
  docker image tag "$backup" "$name" || fail "Could not restore the local image tag. Previous image $backup."
  if [[ $restarting == yes ]]; then
    compose up -d --no-build --pull never --no-deps --force-recreate atlas && ready 20 ||
      fail "Restored source and image $backup. Check docker compose logs --tail=50 atlas."
  fi
  fail "Restored ${old:0:12}. Review the error above before retrying."
}

main() {
  local check=no source_only=no expected='' remote changes container details sha
  while (( $# )); do
    case $1 in
      --check) check=yes ;;
      --source-only) source_only=yes ;;
      --expect)
        [[ -z $expected && ${2-} =~ ^[0-9a-fA-F]{40}$ ]] ||
          fail 'Provide one full 40-character commit ID after --expect.'
        expected=${2,,}
        shift ;;
      -h|--help)
        echo 'Usage: bash update.sh [--check] [--expect FULL_COMMIT_ID] [--source-only]'
        echo '  --check        Fetch main and show changes without applying them.'
        echo '  --expect       Require the full commit ID obtained from a trusted independent source.'
        echo '  --source-only  Fast-forward the checkout for a native install. Requires --expect.'
        echo 'Without --expect the updater trusts GitHub. It does not verify release signatures.'
        echo 'For a signed update on a supported Atlas LXC, use atlas-upgrade.'
        return ;;
      *) fail 'Use bash update.sh --help for options.' ;;
    esac
    shift
  done
  [[ $source_only == no || -n $expected ]] || fail '--source-only requires --expect FULL_COMMIT_ID.'
  if [[ ! -e .git ]]; then
    fail 'This folder is not a Git checkout. For ZIP installs, keep a backup, clone https://github.com/parallastic/atlas-proxmox.git on main at the old path and copy .env and certs/ into it. Keep the same Compose project name. Run docker compose up --build -d once before using this updater.'
  fi
  command -v git >/dev/null || fail 'Install Git first.'
  remote=$(git remote get-url origin 2>/dev/null) || fail 'Set origin to the Atlas repository.'
  remote=${remote%/}
  case ${remote%.git} in
    https://github.com/parallastic/atlas-proxmox|git@github.com:parallastic/atlas-proxmox|ssh://git@github.com/parallastic/atlas-proxmox) ;;
    *) fail 'Expected origin to point to github.com/parallastic/atlas-proxmox. Check git remote -v.' ;;
  esac
  exec 9>"$(git rev-parse --git-path atlas-update.lock)"
  flock -n 9 || fail 'Another updater is running or flock is unavailable.'
  old=$(git rev-parse HEAD)
  clean "$old" || fail 'Use a clean main branch. Inspect git status and preserve any local changes first.'
  echo 'Checking the Atlas main branch…'
  git -c fetch.fsckObjects=true fetch --no-tags origin refs/heads/main:refs/remotes/origin/main ||
    fail 'Check your GitHub repository access and network connection. No update was applied.'
  next=$(git rev-parse --verify 'refs/remotes/origin/main^{commit}')
  printf 'Installed source  %s\nLatest main       %s\n' "$old" "$next"
  if [[ -n $expected ]]; then
    [[ $next == "$expected" ]] ||
      fail "Expected $expected. The fetched main commit differs. No checkout or deployment changes made."
    echo 'Fetched main matches your supplied commit ID. Release signatures were not checked.'
  else
    echo 'Trusting GitHub main. No independent commit ID or signature was checked.' >&2
    echo 'To pin an update, pass --expect with the full commit ID from a trusted independent source.' >&2
  fi
  if [[ $old == "$next" ]]; then echo 'Already up to date.'; return; fi
  git merge-base --is-ancestor "$old" "$next" ||
    fail 'Local history is ahead or diverged. Review git log --oneline --left-right main...origin/main.'
  changes=$(git ls-tree "$old" -- .env certs targets.json; git ls-tree "$next" -- .env certs targets.json)
  [[ -z $changes ]] || fail 'A revision tracks local configuration. Review .env, certs and targets.json manually.'
  printf '%s incoming commit(s). Showing up to ten recent changes.\n' "$(git rev-list --count "$old..$next")"
  git --no-pager log --oneline --no-decorate -10 "$old..$next"
  git --no-pager diff --shortstat "$old" "$next"
  if [[ $check == yes ]]; then return; fi

  if [[ $source_only == yes ]]; then
    confirm_update 'Update the checkout only and leave the running service unchanged?' || return 0
    clean "$old" || fail 'The checkout changed. Review it and retry.'
    git merge --ff-only --no-overwrite-ignore "$next" || fail 'Fast-forward refused. Check git status.'
    clean "$expected" || fail 'Check the working tree and commit before running setup.'
    echo 'Source updated. For a native wizard install, review the files and run bash setup.sh --update-lxc.'
    return
  fi

  [[ -f .env && ! -L .env && -d certs && ! -L certs ]] || fail 'Expected a local .env file and certs directory. For a new install run bash setup.sh.'
  docker compose version >/dev/null 2>&1 || fail 'Install Docker Compose v2 first.'
  compose config --quiet || fail 'Check the current Compose settings and .env.'
  container=$(compose ps -q atlas)
  [[ $container =~ ^[a-f0-9]+$ ]] && ready 2 ||
    fail 'Expected one running Atlas container with a healthy /api/config. Check docker compose ps and docker compose logs atlas.'
  details=$(docker inspect --format '{{.Image}} {{.Config.Image}}' "$container")
  read -r sha name <<< "$details"
  [[ $sha == sha256:* && $name =~ ^[a-z0-9][a-z0-9._-]*(:latest)?$ ]] ||
    fail 'Expected a locally built Atlas image. Use your custom deployment process instead.'
  backup=${name%:latest}:atlas-rollback
  echo 'Only Atlas will restart. All sessions and consoles disconnect. Finish any transfers first.'
  echo 'Local .env and certs stay in place. On failure, restore the previous image and clean checkout.'
  confirm_update 'Apply this update now?' || return 0

  clean "$old" && [[ $(compose ps -q atlas) == "$container" ]] ||
    fail 'The checkout or running service changed. Review it and retry.'
  docker image tag "$sha" "$backup" || fail 'Could not preserve the current Atlas image.'
  # Fetch plus ff-only merge pins the exact commit reviewed above, even if
  # another change reaches GitHub during the confirmation prompt.
  git merge --ff-only --no-overwrite-ignore "$next" || fail 'Fast-forward refused. Check git status.'
  restarting=no
  trap recover EXIT
  compose config --quiet
  compose build atlas
  restarting=yes
  compose up -d --no-build --pull never --no-deps atlas
  ready 20 || fail 'The new Atlas did not answer /api/config.'
  trap - EXIT
  printf 'Atlas %s is healthy. Sign in again at the usual HTTPS address.\n' "${next:0:12}"
}

# Bash parses the whole function before Git can update this file.
main "$@"
