[← Atlas](../README.md)

# Get updates

Click the version beside the Atlas logo or open **Preferences → Update status**. With release checks enabled, owners see **Update available** at the top of the page when a newer stable release is ready. The notice shows the installed and available versions, the last check and a link to the release notes. The **Updates** page covers [operating system packages](guide.md#package-updates) separately.

**Save open files and finish transfers first.** Restarting Atlas signs everyone out and disconnects all consoles. Your VMs and containers continue running.

## Manual checkout updates

Use a trusted checkout on `main`. Get the full 40-character commit ID from a trusted independent source. Replace `FULL_COMMIT_ID` in each command below. The updater stops if the fetched commit differs. It doesn't check signatures or authenticate ZIPs.

```sh
bash update.sh --check --expect FULL_COMMIT_ID
```

Review the changes, then follow the steps for your installation.

- **Docker Compose.** Run `bash update.sh --expect FULL_COMMIT_ID` and confirm the update. You can omit `--expect` from `bash update.sh --check` and `bash update.sh` if you trust the current GitHub branch without an independent check.
- **Wizard-managed LXC.** Run `bash update.sh --source-only --expect FULL_COMMIT_ID`. After confirming that the checkout reached the expected commit with `git rev-parse HEAD`, run `bash setup.sh --update-lxc` from that directory on the Proxmox host or inside the LXC. Check the target before confirming. The wizard checks its installation marker, preserves local settings and keeps one previous release. It rolls back if startup fails.
- **ZIP install.** For a wizard-managed LXC, extract the new source into a fresh directory, review it and run `bash setup.sh --update-lxc` there. For Compose, back up your settings before moving to a Git checkout. Keep the original Compose project name and volume.
- **Custom deployment.** Use the original deployment method unless your installation matches the [standalone LXC requirements](#standalone-lxc-updates).

## Optional release notifications

The optional checker uses a read-only deploy key even for public repositories. If you don’t manage the GitHub repository, use the HTTPS checkout and manual updates above.

A separate systemd timer checks GitHub about once an hour. Visible owner tabs read the local status every five minutes. Clicking the version reads that file again. These checks don’t install anything, extend your session or type into a terminal. GitHub sees the checker’s network address. Atlas sends no Proxmox credentials, machine names or inventory.

Run setup from a trusted copy of the release **on the machine running Atlas**. You’ll need systemd, Git, Python 3.10 or later, the OpenSSH client and util-linux. Keep the original Git checkout and its credentials for installing updates.

1. For a wizard-managed installation, run `sudo bash setup-release.sh --native` inside the LXC. For Compose, run `sudo bash setup-release.sh --compose` on the Docker host. Recreate older Compose installations using the current `compose.yaml` so the status directory is mounted read-only.
2. Give the repository owner only the printed public key. Add it under **Settings → Deploy keys** with write access off. This key is separate from the one used for your checkout. Anyone with the private key can read the repository history. Revoke it in GitHub when retiring an installation.
3. Run `sudo systemctl start atlas-release.service`. Check the schedule with `systemctl list-timers atlas-release.timer` and view logs with `journalctl -u atlas-release.service`. Atlas reads `/var/cache/atlas-release/status.json`. The SSH key stays outside the web service and Docker mounts.
4. When an update appears, review the release notes, verify the commit and run the command from the notice in a privileged terminal in your trusted checkout.

The checker compares stable `vMAJOR.MINOR.PATCH` tags numerically. It supports annotated tags and ignores prerelease names and build suffixes. The highest stable tag must point to the same commit as `main`. If GitHub access fails, the references disagree or the result is older than three hours, Atlas withholds the update command.

To turn off checks, run `sudo systemctl disable --now atlas-release.timer`. Wait for any running check to finish before removing the cached status file.

## Standalone LXC updates

**Upgrading from the 4.7.0 standalone installer** — Refresh the helper once before updating. The new release keeps server modules in `src/`. From a reviewed 4.7.1 checkout in the Atlas container, rerun `bash setup-release.sh --lxc NODE ID` with your original arguments as root. It reuses the existing read-only key. Run `systemctl start atlas-release.service` and reopen the update notice. This step only applies if you already installed the standalone 4.7.0 helper.

This option applies to a root-managed service running directly from `/opt/atlas` on loopback port 8787. It requires systemd, the distribution’s Node.js 24 and `mv --exchange`. Use `--native` for wizard-managed installations that run from `/opt/atlas/current`.

Inside the standalone LXC, run `bash setup-release.sh --lxc NODE ID` as root using its actual Proxmox node name and container number. Register the public key and start the checker as described above. If you omit both arguments, the notice provides a command to run inside the container. After migrating the LXC, rerun setup with the new node name.

**Copy & open Host Shell** copies a command for the displayed commit and opens a fresh shell on the selected node. Check the target and commit, paste as root or an authorized sudo user, then type the exact version confirmation. Atlas ownership alone doesn’t grant root on the host.

The helper checks the tag and fetched commit again before installing runtime files. It preserves `ca.pem`, `targets.json`, the service environment and external state. Keep any other customizations outside the runtime directory. A failed startup check restores the old runtime and restarts Atlas. Find the rollback copy under `/opt/.atlas-rollback` and the result in `journalctl -u atlas-upgrade`. The update helper is installed separately. Review and reinstall it through `setup-release.sh` when it changes.
