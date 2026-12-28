# Atlas release checks

Run this before signing a candidate on Linux. Use Node 24, Git, OpenSSH, OpenSSL, Bash and Python 3. Install the locked app, UI and test dependencies in separate directories.

```bash
npm ci --ignore-scripts
(cd ui && npm ci --ignore-scripts)
(cd qa && npm ci --ignore-scripts && npx --no-install playwright install --with-deps chromium firefox)
bash scripts/test-release.sh
```

Browser installation may require system packages. If the browsers and libraries are already present, skip the Playwright install step. To test an existing Chromium binary, set `ATLAS_TEST_CHROMIUM` to its absolute path. The QA dependencies are excluded from runtime installations.

The browser suite starts an isolated loopback gateway with a temporary TLS certificate and synthetic Proxmox responses. It signs in, checks a stale document and old asset redirect, uses the workspace, signs out and signs back in. Additional fixtures simulate files, terminals, package operations, host checks, reboot review and backups. No production account or cluster is used.

To repeat one or more scenarios in both browsers, run `node qa/smoke.mjs single multi layouts editor folders packages insights` with the desired names. The release check runs all scenarios. The process exits on a failure. Confirm the exact candidate and version before signing. A passing fixture cannot verify a specific host’s SSH, APT repository, backup integrity or proxy settings.

Run `node qa/smoke.mjs folders` to check the explorer’s context menu, archive dropdowns, keyboard cancellation and folder deletion at desktop and phone widths. Only the in-memory fixture receives file requests. It rejects attempts to remove a nonempty folder or an item outside the reviewed tree.
