[← Atlas](../README.md)

# Get updates

Click the version beside the Atlas logo or open **Preferences → Update status**. With release checks enabled, owners see **Update available** at the top of the page when a newer stable release is ready. The notice shows the installed and available versions, the last check and a link to the release notes. The **Updates** page covers [operating system packages](guide.md#package-updates) separately.

**Save open files and finish transfers first.** Restarting Atlas signs everyone out and disconnects all consoles. Your VMs and containers continue running.

### Stuck on “Atlas was updated” after installing 4.9.3

Atlas 4.9.3 shipped with a browser version label from 4.9.2. Refreshing alone cannot repair that release. Use the [checkout instructions](#manual-checkout-updates) or [standalone LXC updater](#standalone-lxc-updates) from a terminal to install 4.9.4 or later. You can update without signing into the dashboard.

After installing, reload the stuck tab once and sign in if prompted. From 4.9.4 onward, completing sign-in loads a fresh page. Atlas uses the installed package version for both the server and the browser files. A normal page refresh restores your session without submitting your password again.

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

A separate systemd timer checks GitHub every 12 minutes with up to a minute of jitter. Visible owner tabs read the local report every five minutes. Clicking the version also reads the report. Checks never install releases or type into a terminal. GitHub sees the checker’s network address. Atlas sends no Proxmox credentials, machine names or inventory.

**Check now** asks the local systemd service to check GitHub. It is available to owners on native and standalone LXC installations after the helper has been configured and Atlas has restarted. Requests share a one-minute cooldown. Only a fixed notification file is writable by the app. The checker chooses the repository and release. It receives no command or target from the browser.

**Refresh status** rereads the local report on Compose, custom report paths and older helpers. For an immediate remote check, run `sudo systemctl start atlas-release.service` on the machine hosting the checker, then refresh the status.

Run setup from a trusted copy of the release **on the machine running Atlas**. You’ll need systemd, Git 2.34 or later, Python 3.10 or later, an OpenSSH client with SSH signature support and util-linux. Keep the original Git checkout and its credentials for installing updates.

1. For a wizard-managed installation, run `sudo bash setup-release.sh --native` inside the LXC. For Compose, run `sudo bash setup-release.sh --compose` on the Docker host. Recreate older Compose installations using the current `compose.yaml` so the status directory is mounted read-only.
2. Give the repository owner only the printed public key. Add it under **Settings → Deploy keys** with write access off. This key is separate from the one used for your checkout. Anyone with the private key can read the repository history. Revoke it in GitHub when retiring an installation.
3. Run `sudo systemctl start atlas-release.service`. Check the schedule with `systemctl list-timers atlas-release.timer` and view logs with `journalctl -u atlas-release.service`. Atlas reads `/var/cache/atlas-release/status.json`. The SSH key stays outside the web service and Docker mounts.
4. When an update appears, review the release notes, verify the commit and run the command from the notice in a privileged terminal in your trusted checkout.

The checker compares stable `vMAJOR.MINOR.PATCH` tags numerically and ignores prerelease names and build suffixes. Starting with v4.9.1, it verifies an annotated SSH signature with the Atlas release key, fingerprint `SHA256:LCW1vK2EtLR8BUOBsOn4vh7TX2sQ/w7q/QMJmC09BR8`. The deploy key and release signer are separate. Older tags may be unsigned. The new standalone updater only installs signed releases.

The checker verifies that the tag names the expected version and exact commit. It normally requires that commit at the tip of `main`. For a signed tag, it also accepts an ancestor within the last 24 fetched commits when only README or documentation files differ. The standalone LXC updater still installs the signed commit. Native and Compose checkout commands remain unavailable until `main` matches. If verification fails or the report is older than three hours, Atlas withholds the update command.

### Refresh an existing helper

Updating the web app leaves the installed helper unchanged. Older helpers check hourly and do not verify SSH signatures. From a reviewed v4.9.1 or newer checkout on the machine hosting the checker, run the following command.

```sh
sudo bash setup-release.sh --refresh
```

This keeps the deploy key and installation target, updates the checker and timer, and starts a release check. It does not restart Atlas. On systemd installations the next planned Atlas restart enables **Check now**. To troubleshoot, inspect `journalctl -u atlas-release.service` and `systemctl status atlas-release.path`. Compose continues to use read-only reports.

To turn off checks, run `sudo systemctl disable --now atlas-release.timer` and, if installed, `sudo systemctl disable --now atlas-release.path`. Wait for any running check to finish before removing the cached status file.

## Standalone LXC updates

**Upgrading from the 4.7.0 standalone installer** — [Refresh the helper](#refresh-an-existing-helper) before updating. That older helper omits required modules in `src/`.

This option applies to a root-managed service running directly from `/opt/atlas` on loopback port 8787. It requires systemd, the distribution’s Node.js 24 and `mv --exchange`. Use `--native` for wizard-managed installations that run from `/opt/atlas/current`.

Inside the standalone LXC, run `bash setup-release.sh --lxc NODE ID` as root using its actual Proxmox node name and container number. Register the public key and start the checker as described above. If you omit both arguments, the notice provides a command to run inside the container. After migrating the LXC, rerun setup with the new node name.

**Copy & open Host Shell** copies a command for the displayed commit and opens a fresh shell on the selected node. Check the target and commit, paste as root or an authorized sudo user, then type the exact version confirmation. Atlas ownership alone doesn’t grant root on the host.

The helper checks the tag and fetched commit again before installing runtime files. It preserves `ca.pem`, `targets.json`, the service environment and external state. Keep any other customizations outside the runtime directory. A failed startup check restores the old runtime and restarts Atlas. Find the rollback copy under `/opt/.atlas-rollback` and the result in `journalctl -u atlas-upgrade`. The update helper is installed separately. Review and reinstall it through `setup-release.sh` when it changes.
