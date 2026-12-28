import { isOwner, canUseHost } from './authority.mjs';
import { isIP } from 'node:net';
import { readStartup } from './machine.mjs';

const str = (v, n = 128) => (typeof v === 'string' ? v.slice(0, n) : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const seconds = (v) => (num(v) === null ? null : Math.floor(v > 1e14 ? v / 1e6 : v > 1e11 ? v / 1000 : v));
const safeMessage = (v) =>
  str(v, 2048)
    // Strip credential-bearing lines instead of attempting to retain their values.
    .replace(
      /^.*(?:\b(?:Bearer|Basic)\s+|PVEAuthCookie|PVEAPIToken|(?:password|passwd|secret|token|authorization|api[_-]?key|csrfpreventiontoken)["']?\s*[:=]|(?:PVE|PVEVNC):\S+|\w+:\/\/[^/\s]+:[^/\s]+@).*$/gim,
      '[redacted]',
    )
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
const usableId = (v) => /^[1-9]\d{2,8}$/.test(String(v));
function addresses(rows) {
  const found = new Map();
  for (const row of rows) {
    const values = [
      row?.inet,
      row?.inet6,
      ...(Array.isArray(row?.['ip-addresses']) ? row['ip-addresses'].map((a) => a?.['ip-address']) : []),
    ];
    for (const raw of values) {
      const ip = str(raw, 80).split('/')[0];
      if (!isIP(ip) || /^(?:127\.|169\.254\.|0\.0\.0\.0$|::1?$|fe[89ab][0-9a-f]:)/i.test(ip)) continue;
      if (!found.has(ip)) found.set(ip, { name: str(row.name, 40), ip });
      if (found.size === 32) return [...found.values()];
    }
  }
  return [...found.values()].sort((a, b) => isIP(a.ip) - isIP(b.ip));
}
// No scheduler. Leave the original journal and task logs on Proxmox.
export function createHealth({ pve, isActive, check, guestPath, only, files, config, authority }) {
  const busy = new WeakMap();
  const failures = [];
  function record(path, status) {
    if (
      !/^\/api\/(?:manage|recovery|operations|disk-growth|file-access|transfer-limits|host-session|storage|updates|space|services|ports|addresses|node|power|upload|sftp|vmfiles|terminal|console|machine|provision|library|resources|metrics|tasks|status|history|health|startup|interfaces|errors)(?:\/[a-z-]{1,20})?$/.test(
        path,
      )
    )
      return;
    if (status < 400 || status === 401) return;
    const time = Math.floor(Date.now() / 1000);
    const last = failures[0];
    if (last && last.operation === path && last.status === status && time - last.time < 60) {
      last.time = time;
      last.count++;
      return;
    }
    failures.unshift({ operation: path, status, time, count: 1 });
    if (failures.length > 100) failures.pop();
  }
  async function handle(session, action, body) {
    const active = () => check(isActive(session), 401, 'Sign in again.');
    active();
    check(
      isOwner(session) ||
        (canUseHost(session) && action === 'errors' && body.type === 'lxc' && Number.isSafeInteger(body.vmid)),
      403,
      'This report requires the host administrator.',
    );
    const { node } = body;
    // Restart reviews only need guest names and backup coverage. Skip per-VM
    // configuration reads and reuse the same scoped storage scan and limits.
    const restart = action === 'health' && body.restart === true;
    if (restart) check(config.nodeRestartEnabled, 403, 'Node restart is disabled.');
    only(body, restart ? ['node', 'restart'] : ['errors', 'interfaces'].includes(action) ? ['node', 'type', 'vmid'] : ['node']);
    const base = guestPath({ node, type: 'node' }, true);
    const get = async (path) => {
      active();
      try {
        return await pve(path, session);
      } catch (e) {
        if (e.status === 401) throw e;
        return null;
      } finally {
        active();
      }
    };
    if (action === 'interfaces') {
      const vm = body.type === 'qemu';
      const response = await get(guestPath(body) + (vm ? '/agent/network-get-interfaces' : '/interfaces'));
      const rows = vm ? response?.result : response;
      check(
        Array.isArray(rows),
        502,
        vm
          ? 'No network response. Check that the VM and its QEMU agent are running.'
          : 'Check that the container is running.',
      );
      return { addresses: addresses(rows) };
    }
    check(['errors', 'startup', 'health'].includes(action), 404);
    const inflight = busy.get(session) || new Map();
    const scoped = action === 'errors' && (body.vmid !== undefined || body.type !== undefined);
    if (scoped) {
      guestPath(body);
      authority?.requireTarget(session, body.vmid);
    }
    const scope = restart ? node + '/restart' : scoped ? node + '/' + body.type + '/' + body.vmid : node;
    if (inflight.has(action)) {
      check(inflight.get(action).node === scope, 429, 'Another node is being checked. Try again in a moment.');
      return inflight.get(action).promise;
    }
    busy.set(session, inflight);
    async function report() {
      if (action === 'errors') {
        let current;
        if (scoped) {
          const machines = await get('/cluster/resources?type=vm');
          current =
            Array.isArray(machines) &&
            machines.find(
              (g) =>
                g?.node === node &&
                g.type === body.type &&
                Number(g.vmid) === Number(body.vmid) &&
                !Number(g.template),
            );
          check(current, 409, 'Machine is no longer available here. Refresh the inventory.');
        }
        const [tasks, journal, container] = await Promise.all([
          get(base + '/tasks?errors=1&limit=100' + (scoped ? '&vmid=' + body.vmid : '')),
          scoped ? [] : get(base + '/journal?lastentries=200&priority=4&structured=1'),
          scoped && body.type === 'lxc'
            ? current.status !== 'running'
              ? null
              : files.containerErrors(session, node, Number(body.vmid)).catch((e) => {
                  if (e?.status === 401) throw e;
                  return null;
                })
            : [],
        ]);
        active();
        return {
          tasks: Array.isArray(tasks)
            ? tasks
                .filter(
                  (t) =>
                    t?.node === node &&
                    (!scoped || Number(t.id) === Number(body.vmid)) &&
                    t.status !== 'OK' &&
                    num(t.starttime) !== null,
                )
                .slice(0, 100)
                .map((t) => ({
                  node,
                  id: str(String(t.id ?? '')),
                  type: str(t.type),
                  status: safeMessage(t.status),
                  upid: str(t.upid, 512),
                  user: str(t.user),
                  starttime: t.starttime,
                  endtime: num(t.endtime),
                }))
            : null,
          journal:
            Array.isArray(journal) && !journal.some((r) => typeof r === 'string')
              ? journal
                  .filter((r) => r?.msg && num(r.t) !== null && num(r.p) !== null && r.p <= 4)
                  .slice(-200)
                  .map((r) => ({
                    source: str(r.id, 80) || 'Host',
                    message: safeMessage(r.msg),
                    time: seconds(r.t),
                    warning: r.p === 4,
                  }))
              : null,
          container: Array.isArray(container)
            ? container
                .slice(-120)
                .filter((r) => num(r?.time) !== null && r.message)
                .map((r) => ({
                  time: seconds(r.time),
                  source: str(r.source, 80),
                  warning: !!r.warning,
                  message: safeMessage(r.message),
                }))
            : null,
          atlas: scoped ? [] : failures.map((x) => ({ ...x })),
        };
      }
      const inventory = await get('/cluster/resources?type=vm');
      check(Array.isArray(inventory), 502, 'Unable to read the machine list.');
      const machines = inventory
        .filter(
          (g) => g?.node === node && ['lxc', 'qemu'].includes(g.type) && !Number(g.template) && usableId(g.vmid),
        )
        .map((g) => ({ type: g.type, vmid: Number(g.vmid), name: str(g.name), status: str(g.status) }))
        .sort((a, b) => a.vmid - b.vmid);
      const ha = new Set(
        inventory.filter((item) => item?.node === node && item.hastate).map((item) => Number(item.vmid)),
      );
      let next = 0;
      const deadline = Date.now() + 14000;
      async function worker() {
        while (next < machines.length) {
          const g = machines[next++];
          if (action === 'health' && g.type !== 'qemu') continue;
          const cfg = Date.now() < deadline ? await get(guestPath({ node, ...g }) + '/config') : null;
          if (!cfg || typeof cfg !== 'object' || Number(cfg.template)) continue;
          if (action === 'startup') {
            const parsed = readStartup(cfg.startup);
            g.boot = { on: ['on', 'yes', 'true', '1'].includes(String(cfg.onboot)), parsed };
            if (cfg.lock) g.boot.locked = true;
            if (ha.has(g.vmid)) g.boot.ha = true;
            if (
              config.machineSettingsEnabled &&
              !g.boot.locked &&
              !g.boot.ha &&
              parsed &&
              !config.protectedIds.includes(g.vmid) &&
              typeof cfg.digest === 'string' &&
              /^[a-f0-9]{40}$/i.test(cfg.digest)
            )
              g.boot.digest = cfg.digest;
          } else {
            g.access = {
              agent: /(?:^|,)(?:enabled=)?1(?:,|$)/.test(String(cfg.agent)),
              clipboard: /(?:^|,)clipboard=vnc(?:,|$)/.test(String(cfg.vga)),
              direct: !!files?.hasDirectTarget?.(g.vmid),
              protected: config.protectedIds.includes(g.vmid),
              emptyDrive: Object.entries(cfg).some(
                ([k, v]) =>
                  /^(?:ide|sata|scsi)\d+$/.test(k) &&
                  /^(?:file=)?none(?:,|$)/.test(String(v)) &&
                  /(?:^|,)media=cdrom(?:,|$)/.test(String(v)),
              ),
              serial: cfg.serial0 === 'socket',
            };
          }
        }
      }
      if (action === 'startup') {
        await Promise.all([worker(), worker(), worker()]);
        return { machines };
      }
      const [status, jobs, stores] = await Promise.all([
        restart ? null : get(base + '/status'),
        restart ? null : get('/cluster/backup'),
        get(base + '/storage'),
      ]);
      const root = status?.rootfs;
      const schedules = Array.isArray(jobs)
        ? jobs
            .filter((j) => j && (!j.node || j.node === 'all' || j.node === node))
            .map((j) => ({
              storage: str(j.storage),
              schedule: str(j.schedule || j.starttime),
              enabled: j.enabled == null || Number(j.enabled) === 1,
              scope: Number(j.all)
                ? 'All machines' + (j.exclude ? ' except ' + str(j.exclude) : '')
                : j.pool
                  ? 'Pool ' + str(j.pool)
                  : str(j.vmid, 360) || 'Selected machines',
              next: seconds(j['next-run']),
            }))
        : null;
      const backups = new Map();
      const names = [];
      let partial = !Array.isArray(stores);
      const destinations = partial ? [] : stores.filter((s) => String(s?.content).split(',').includes('backup'));
      async function readBackups() {
        for (const store of destinations) {
          if (
            !/^[a-zA-Z][\w.-]*$/.test(store.storage) ||
            store.enabled == 0 ||
            store.active != 1 ||
            Date.now() >= deadline
          ) {
            partial = true;
            continue;
          }
          const rows = await get(base + '/storage/' + store.storage + '/content?content=backup');
          if (!Array.isArray(rows)) {
            partial = true;
            continue;
          }
          names.push(store.storage);
          for (const row of rows) {
            if (row?.content && row.content !== 'backup') continue;
            const match = /(?:vzdump-(qemu|lxc)-|(?:^|[/:])(vm|ct)\/)(\d+)(?:-|\/)/.exec(str(row?.volid, 512));
            const id = Number(row?.vmid || match?.[3]);
            const type = match?.[1] || { vm: 'qemu', ct: 'lxc' }[match?.[2]];
            const time = seconds(row?.ctime);
            if ((match && id !== Number(match[3])) || !usableId(id) || !time || time > Date.now() / 1000 + 300) {
              partial = true;
              continue;
            }
            const key = (type || '') + id;
            const previous = backups.get(key);
            if (previous?.time > time) continue;
            const backup = { time, size: num(row.size), store: store.storage };
            // PVE does not always forward the PBS snapshot verification result.
            // Only trust the explicit state of this exact typed snapshot. Never
            // forward the UPID (which contains account and host information).
            const state = row.verification?.state;
            if (match?.[2] && ['ok', 'failed'].includes(state)) backup.verification = state;
            if (previous?.time === time &&
                (previous.verification === 'failed' || backup.verification === 'ok')) continue;
            backups.set(key, backup);
          }
        }
      }
      if (restart) await readBackups();
      else await Promise.all([readBackups(), worker(), worker()]);
      for (const g of machines)
        g.backup =
          [backups.get(g.type + g.vmid), backups.get(String(g.vmid))]
            .filter(Boolean)
            .sort((a, b) => b.time - a.time)[0] || null;
      if (restart) return { machines, names, partial };
      return {
        machines,
        schedules,
        names,
        partial,
        root: root ? { total: num(root.total), used: num(root.used), avail: num(root.avail) } : null,
      };
    }
    const promise = report();
    inflight.set(action, { promise, node: scope });
    try {
      const result = await promise;
      active();
      return result;
    } finally {
      inflight.delete(action);
    }
  }
  return { handle, record };
}
