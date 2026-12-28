[← Atlas](../README.md)

# Get updates

Click the version beside the Atlas logo or open **Preferences → Maintenance → Update status**. With release checks enabled, owners see **Update available** at the top of the page when a newer stable release is ready. The notice shows the installed and available versions, the last check and a link to the release notes. The **Updates** page covers [operating system packages](guide.md#package-updates) separately.

**Save open files and finish transfers first.** Restarting Atlas signs everyone out and disconnects all consoles. Your VMs and containers continue running.

Starting with 5.1.1, an open tab checks the installed version when you return to it or reconnect, and once a minute while visible. This works with dashboard refresh set to **Manual**. If the version changed and your session is still valid, Atlas reloads the page when you finish your edits, transfers and dialogs and close any consoles. An update notice alone never reloads the page. If a restart ended your session, sign in again to load the current version.

### Stuck on “Atlas was updated” after installing 4.9.3

Atlas 4.9.3 shipped with a browser version label from 4.9.2. Refreshing alone cannot repair that release. Use the [checkout instructions](#manual-checkout-updates) or [standalone LXC updater](#standalone-lxc-updates) from a terminal to install 4.9.4 or later. You can update without signing into the dashboard.

After installing, reload the stuck tab once and sign in if prompted. From 4.9.4 onward, completing sign-in loads a fresh page. Atlas uses the installed package version for both the server and the browser files. A normal page refresh restores your session without submitting your password again.

## Update an Atlas LXC

Starting with 4.9.5, the LXC wizard sets up signed release checks for you. It uses public HTTPS. You don't need a GitHub account, a deploy key or a checkout on the server. A [standalone LXC](#standalone-lxc-updates) with the updater installed uses the same steps.

1. Click **Update available**. To look for an update yourself, click the Atlas version and choose **Check now**.
2. Check the new version, commit ID and destination. If Atlas asks for a container, select the LXC running Atlas. When you're unsure of the target, leave **Run inside Atlas** selected and use the Atlas container's own console.
3. Choose **Copy & open Host Shell**. Paste the command on the indicated node as root or an authorized sudo user. If you only see **Copy command**, paste it in the terminal named above the command. A command starting with `pct exec` goes on the Proxmox host. A command starting with `/usr/local/sbin/atlas-upgrade` goes inside the Atlas container.
4. Compare the commit ID with a trusted source. Wait for the prompt, then press **Enter** to continue or **Q** to cancel. Typos give you another try. The 4.9.8 helper clears keystrokes queued before the prompt. If it cannot clear input, or an older helper asks for `UPDATE` and a version, type the exact phrase shown. Enter alone cancels on that prompt. The helper already installed on the machine handles the current upgrade.
5. Sign back in after the restart. To check progress from the Atlas container, run `journalctl -u atlas-upgrade -n 50 --no-pager`.

The dashboard never pastes commands or confirms an install for you. Opening Host Shell requires separate Proxmox permissions. The updater verifies the release again, keeps your settings and rolls back the application if startup fails.

**Still seeing the old prompt?** The updater that starts the upgrade controls the prompt. A wizard upgrade refreshes it for next time. On a standalone installation, [refresh the helper](#refresh-an-existing-helper) separately. Redirected input still requires the full `UPDATE X.Y.Z` confirmation for signed LXC updates.

### One-time upgrade for an older wizard installation

If you're on 4.9.2, 4.9.3 or 4.9.4, you can go straight to 4.9.6 or later. From a trusted copy of the new release, run `bash setup.sh --update-lxc` on the Proxmox host or inside the Atlas container. Check the ID before confirming. This works even if you can't open Atlas. See [manual checkout updates](#manual-checkout-updates) for how to check the source.

Once the upgrade finishes, click the version and check the status. If you previously disabled checks, they stay off. You can [enable them inside the LXC](#optional-release-notifications) at any time.

## Manual checkout updates

Use a trusted checkout on `main`. Get the full 40-character commit ID from a trusted independent source. Replace `FULL_COMMIT_ID` in each command below. The updater stops if the fetched commit differs. It doesn't check signatures or authenticate ZIPs.

```sh
bash update.sh --check --expect FULL_COMMIT_ID
```

Review the changes, then follow the steps for your installation. In an interactive terminal, `update.sh` from 4.9.6 onward accepts Enter to proceed or N to cancel. Redirected input requires an explicit `y` or `yes`.

- **Docker Compose.** Run `bash update.sh --expect FULL_COMMIT_ID` and confirm the update. You can omit `--expect` from `bash update.sh --check` and `bash update.sh` if you trust the current GitHub branch without an independent check.
- **Wizard-managed LXC.** Run `bash update.sh --source-only --expect FULL_COMMIT_ID`. After confirming that the checkout reached the expected commit with `git rev-parse HEAD`, run `bash setup.sh --update-lxc` from that directory on the Proxmox host or inside the LXC. Check the target before confirming. The wizard checks its installation marker, preserves local settings and keeps one previous release. It rolls back if startup fails.
- **ZIP install.** For a wizard-managed LXC, extract the new source into a fresh directory, review it and run `bash setup.sh --update-lxc` there. For Compose, back up your settings before moving to a Git checkout. Keep the original Compose project name and volume.
- **Custom deployment.** Use the original deployment method unless your installation matches the [standalone LXC requirements](#standalone-lxc-updates).

## Optional release notifications

The checker contacts GitHub about every 12 minutes with up to one minute of jitter. Visible owner tabs read the local report every five minutes. Clicking the version reads it immediately. GitHub sees the checker's network address. Atlas sends no Proxmox credentials, machine names or inventory.

**Check now** asks the local systemd service for a fresh check. Requests share a one-minute cooldown. The app can write a fixed notification file. The checker receives no command, URL or target from the browser. Checking never installs anything.

**Refresh status** rereads the report on Compose, custom report paths and older helpers. For an immediate check, run `sudo systemctl start atlas-release.service` on the machine hosting the checker, then refresh the status.

### Enable or repair checks

- **Wizard LXC** — Inside the Atlas container as root, run `bash /opt/atlas/current/setup-release.sh --native`. If the script is missing, complete the one-time upgrade first. Manual setup makes **Check now** available after the next Atlas restart.
- **Standalone LXC** — Follow [standalone LXC updates](#standalone-lxc-updates) below.
- **Docker Compose** — Run `sudo bash setup-release.sh --compose` from a trusted checkout on the Docker host. Recreate older Compose deployments using the current `compose.yaml` to mount `/var/cache/atlas-release` read-only. Install updates from your checkout using the command in the notice.

Manual setup requires systemd, Git 2.34 or later, Python 3.10 or later, an OpenSSH client with SSH signature support and util-linux. To troubleshoot, inspect `journalctl -u atlas-release.service` and, for LXCs, `systemctl status atlas-release.path`.

To disable checks, run `sudo systemctl disable --now atlas-release.timer` and, if installed, `sudo systemctl disable --now atlas-release.path`. Wait for any running check to finish before removing `/var/cache/atlas-release/status.json`.

### What the checker verifies

The checker compares stable `vMAJOR.MINOR.PATCH` tags numerically. It ignores prereleases and build suffixes. Starting with v4.9.1, it verifies an annotated SSH signature with the Atlas release key, fingerprint `SHA256:LCW1vK2EtLR8BUOBsOn4vh7TX2sQ/w7q/QMJmC09BR8`. The signature check is independent of how the release is downloaded.

The tag must name the expected version and exact commit. Normally that commit is the tip of `main`. When only README or documentation files differ, a signed ancestor within the last 24 fetched commits is accepted. Both LXC updaters install the signed commit. Checkout commands still require a matching `main`. Atlas withholds update commands if verification fails or the report is older than three hours.

### Refresh an existing helper

Wizard upgrades refresh the helper automatically unless checks were disabled. For standalone or Compose installations with an older checker, run `sudo bash setup-release.sh --refresh` from a reviewed checkout on the machine hosting the checker. This preserves the target and any existing SSH transport for these installations. New setups use public HTTPS. The command starts a check without restarting Atlas. Older helpers may only check hourly and may lack signature verification.

## Standalone LXC updates

**Upgrading from the 4.7.0 standalone installer** — [Refresh the helper](#refresh-an-existing-helper) before updating. That older helper omits required modules in `src/`.

This option applies to a root-managed service running directly from `/opt/atlas` on loopback port 8787. It requires systemd, the distribution’s Node.js 24 and `mv --exchange`. Use `--native` for wizard-managed installations that run from `/opt/atlas/current`.

Inside the standalone LXC, run `bash setup-release.sh --lxc NODE ID` as root using its actual Proxmox node name and container number. Setup starts the checker. If you omit both arguments, the notice provides a command to run inside the container. After migrating the LXC, rerun setup with the new node name.

The helper checks the tag and fetched commit again before installing runtime files. It preserves `ca.pem`, `targets.json`, the service environment and external state. Keep any other customizations outside the runtime directory. A failed startup check restores the old runtime and restarts Atlas. Find the rollback copy under `/opt/.atlas-rollback` and the result in `journalctl -u atlas-upgrade`. The update helper is installed separately. Review and reinstall it through `setup-release.sh` when it changes.
