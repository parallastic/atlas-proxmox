# Signing Atlas releases

Atlas 4.7.0 and 4.7.1 are unsigned. Leave their tags in place. This guide covers future releases. The checker in the Atlas container compares tags and commit IDs. **It does not verify signatures.**

Use Bash on Arch Linux or Git Bash on Windows with current Git, OpenSSH and GitHub CLI. Run the commands in a trusted Atlas checkout. Only the release maintainer needs the private key or GitHub CLI.

## Create a release key once

For `parallastic`, generate a dedicated key on your own computer. Choose a passphrase. If the file exists, stop and check which key it contains.

```bash
mkdir -p "$HOME/.ssh"
ssh-keygen -t ed25519 -C "Atlas release signing" -f "$HOME/.ssh/atlas-release"
cat "$HOME/.ssh/atlas-release.pub"
ssh-keygen -lf "$HOME/.ssh/atlas-release.pub"
```

In [GitHub’s SSH settings](https://github.com/settings/keys), choose **New SSH key → Signing Key** and paste only the public line. Share the public key and its SHA-256 fingerprint through separate trusted channels. Keep the private key off GitHub, Proxmox and the Atlas container. Use separate credentials for Git pushes.

## Trust the signer

Maintainers and readers both do this once. Save the public key as `~/.ssh/atlas-release.pub`. Check its fingerprint with `ssh-keygen -lf "$HOME/.ssh/atlas-release.pub"` against the independent copy before trusting it. Keep these trust files outside the checkout. If you already have an allowed signers file for this checkout, review it and add the Git entry there instead.

```bash
(
  set -euC
  pub="$(cat "$HOME/.ssh/atlas-release.pub")"
  printf 'parallastic namespaces="git" %s\n' "$pub" > "$HOME/.ssh/atlas-signers"
  printf 'parallastic namespaces="atlas-zip" %s\n' "$pub" > "$HOME/.ssh/atlas-zip-signers"
  git config --local gpg.ssh.allowedSignersFile '~/.ssh/atlas-signers'
)
```

The first file trusts the key for Git signatures only. The second is for separately signed ZIPs.

## Publish a reviewed commit

Check `git remote get-url --push origin` points to `parallastic/atlas-proxmox`. Check `git var GIT_COMMITTER_IDENT` before signing because the tag records your name and email. Use the verified no-reply address from GitHub if you want to keep your personal address private.

Replace the example tag and paste the full reviewed commit ID. Match the version in `package.json`. To attach a separately signed source ZIP, change `with_zip` to `yes` before running the block. Review the tracked files first.

```bash
(
  set -eu
  tag=v4.7.2
  sha=REPLACE_WITH_REVIEWED_COMMIT
  with_zip=no
  [[ $sha =~ ^[0-9a-f]{40}$ && $(git rev-parse refs/heads/main) == "$sha" ]]
  [[ $(git remote get-url --push origin) =~ ^(git@github\.com:|https://github\.com/)parallastic/atlas-proxmox(\.git)?$ ]]
  [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
  git -c gpg.format=ssh tag -s -u "$HOME/.ssh/atlas-release" -m "Atlas $tag" "$tag" "$sha"
  git verify-tag "$tag"
  assets=()
  if [[ $with_zip == yes ]]; then
    zip="Atlas-Proxmox-${tag#v}.zip"
    [[ ! -e $zip && ! -e $zip.sig ]]
    git archive --format=zip -o "$zip" "$sha"
    ssh-keygen -Y sign -f "$HOME/.ssh/atlas-release" -n atlas-zip "$zip"
    assets=("$zip" "$zip.sig")
  fi
  git push --atomic origin "$sha:refs/heads/main" "refs/tags/$tag"
  [[ $(git ls-remote origin refs/heads/main | cut -f1) == "$sha" ]]
  [[ $(git ls-remote origin "refs/tags/$tag" | cut -f1) == "$(git rev-parse "refs/tags/$tag")" ]]
  gh release create "$tag" --repo parallastic/atlas-proxmox --verify-tag \
    --title "Atlas $tag" --generate-notes "${assets[@]}"
)
```

A failed check stops publication. Investigate before retrying. Never force-push a published tag. GitHub CLI’s `--verify-tag` checks that the remote tag exists. `git verify-tag` checks its signature.

## Verify before installing

Use the specific version you intend to install. Compare the printed commit ID with the one in the Atlas prompt before confirming.

```bash
(
  set -eu
  tag=v4.7.2
  git fetch --no-tags origin "refs/tags/$tag:refs/tags/$tag"
  git verify-tag "$tag"
  [[ $(git for-each-ref --format='%(tag)' "refs/tags/$tag") == "$tag" ]]
  git rev-parse "$tag^{commit}"
)
```

For the optional ZIP, download the matching `Atlas-Proxmox-*.zip` and its `.sig` attachment. GitHub’s automatic source archives have different bytes. Run this check in the download directory before extracting.

```bash
zip=Atlas-Proxmox-4.7.2.zip
ssh-keygen -Y verify -f "$HOME/.ssh/atlas-zip-signers" -I parallastic \
  -n atlas-zip -s "$zip.sig" < "$zip"
```

Stop if verification fails. A valid ZIP signature authenticates the downloaded bytes. To install a specific reviewed commit, use the verified Git tag.
