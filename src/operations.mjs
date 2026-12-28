import { isOwner, canUseHost } from './authority.mjs';
import { randomUUID } from 'node:crypto';

// Return a projection of each API only. Failures on one source must never
// turn an unavailable node or an unreadable rule set into an empty one.
const views = {
  restart: [
    ['membership', '/cluster/status', 'name type quorate nodes online'],
    ['tasks', '/tasks?source=active&limit=100', 'type id status endtime'],
  ],
  cluster: [
    ['membership', '/cluster/status', 'name type quorate nodes online nodeid ip local version'],
    ['ha', '/cluster/ha/resources', 'sid group state max_restart max_relocate'],
    ['replication', '/cluster/replication', 'id guest source target schedule disable rate'],
  ],
  network: [
    [
      'links',
      '/network',
      'iface type active autostart method method6 cidr cidr6 address netmask gateway gateway6 bridge_ports bridge_vlan_aware slaves mtu comments',
    ],
  ],
  firewall: [
    ['cluster', '/cluster/firewall/options', 'enable policy_in policy_out policy_forward'],
    ['host', '/firewall/options', 'enable log_level_in log_level_out'],
    [
      'clusterRules',
      '/cluster/firewall/rules',
      'pos type action enable iface source dest proto sport dport macro comment',
    ],
    ['nodeRules', '/firewall/rules', 'pos type action enable iface source dest proto sport dport macro comment'],
  ],
  system: [['units', '/services', 'service name state active-state unit-state desc']],
};
function fields(obj, list) {
  return Object.fromEntries(
    list
      .split(' ')
      .filter((k) => ['string', 'number', 'boolean'].includes(typeof obj?.[k]))
      .map((k) => [k, typeof obj[k] === 'string' ? obj[k].slice(0, 512) : obj[k]]),
  );
}
export function createOperations({ pve, check, only, guestPath, isActive, config, files }) {
  const reviews = new WeakMap(),
    pending = new Set();
  async function capacity(session, body, base) {
    const { storage, node, amount, confirmation, token } = body;
    only(body, ['node', 'view', 'storage', 'amount', 'confirmation', 'token']);
    check(typeof storage === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(storage));
    const apply = body.view === 'grow';
    if (apply)
      check(
        config.growEnabled &&
          Number.isSafeInteger(amount) &&
          amount >= 1 &&
          amount <= 1024 &&
          confirmation === 'GROW ' + node + '/' + storage + ' +' + amount + ' GiB',
        403,
        'Enter the exact growth confirmation.',
      );
    else only(body, ['view', 'node', 'storage']);
    const slot = reviews.get(session);
    if (apply) {
      check(
        slot &&
          slot.node === node &&
          slot.storage === storage &&
          slot.token === token &&
          slot.expires > Date.now() &&
          amount <= slot.limit,
        409,
        'Review the current capacity before applying.',
      );
      reviews.delete(session);
    }
    const [cfg, live] = await Promise.all([
      pve('/storage/' + storage, session),
      pve(base + '/storage/' + storage + '/status', session),
    ]);
    check(isActive(session), 401);
    check(
      Number(live.active) === 1 &&
        (live.enabled == null || Number(live.enabled) === 1) &&
        typeof cfg.digest === 'string' &&
        cfg.digest &&
        (!cfg.nodes || (typeof cfg.nodes === 'string' && cfg.nodes.split(',').includes(node))) &&
        cfg.type === 'dir' &&
        !Number(cfg.shared) &&
        !Number(cfg.disable) &&
        typeof cfg.path === 'string' &&
        /^\/[A-Za-z0-9_./-]+$/.test(cfg.path) &&
        cfg.path.length <= 512 &&
        !cfg.path.split('/').some((p) => p === '.' || p === '..'),
      409,
      'Only active, local directory storage backed by a linear ext4 LVM volume can be expanded here. Thin pools, shared storage and ZFS have separate capacity controls.',
    );
    const expectedMount =
      !cfg.is_mountpoint || ['0', 'no', 'false'].includes(String(cfg.is_mountpoint))
        ? null
        : ['1', 'yes', 'true'].includes(String(cfg.is_mountpoint))
          ? cfg.path
          : cfg.is_mountpoint;
    check(!pending.has(node), 409, 'Another storage operation is running.');
    if (apply) {
      check(cfg.digest === slot.digest && cfg.path === slot.path, 409, 'Storage changed. Review it again.');
      pending.add(node);
    }
    try {
      const info = await files.runStorageProbe(
        session,
        node,
        volumeCommand(cfg.path, apply ? { identity: slot.identity, amount } : null, expectedMount),
      );
      check(isActive(session), 401);
      check(
        info?.ok === true,
        409,
        apply
          ? 'Growth could not be confirmed. Check the live volume and filesystem before attempting any further action.'
          : 'No compatible mounted volume found. Atlas supports writable ext4 filesystems on local, linear LVM volumes.',
      );
      const { size, free, limit, mount, device, available, used, total } = info;
      check(
        [size, free, limit, available, used, total].every((n) => Number.isSafeInteger(n) && n >= 0) &&
          /^[a-f0-9]{64}$/.test(info.identity),
        502,
      );
      if (apply)
        check(
          size === slot.size + amount * 2 ** 30 && total > slot.total,
          409,
          'Volume size and filesystem growth could not both be confirmed. Verify them manually.',
        );
      const id = randomUUID();
      if (!apply)
        reviews.set(session, {
          node,
          storage,
          identity: info.identity,
          size,
          total,
          limit,
          digest: cfg.digest,
          path: cfg.path,
          token: id,
          expires: Date.now() + 120000,
        });
      return { size, free, limit, mount, device, available, used, total, token: id, applied: apply };
    } finally {
      if (apply) pending.delete(node);
    }
  }
  return async (session, body) => {
    check(isActive(session), 401);
    check(
      isOwner(session) || (canUseHost(session) && ['cluster', 'access'].includes(body.view)),
      403,
      'Host administrator access required.',
    );
    const { node, view } = body;
    const base = guestPath({ type: 'node', node }, true);
    if (view === 'capacity' || view === 'grow') return capacity(session, body, base);
    only(body, ['node', 'view']);
    if (view === 'access') return files.nodeAccess(session, node);
    if (view === 'status') {
      const r = await pve(base + '/status', session);
      check(isActive(session), 401);
      return {
        ...fields(r, 'cpu wait uptime pveversion kversion'),
        cpuinfo: fields(r.cpuinfo, 'model cores sockets cpus mhz'),
        loadavg: Array.isArray(r.loadavg) ? r.loadavg.slice(0, 3).map(Number) : [],
        ...Object.fromEntries(
          ['memory', 'swap', 'rootfs'].map((k) => [k, fields(r[k], 'available avail free used total')]),
        ),
      };
    }
    check(typeof view === 'string' && Object.hasOwn(views, view));
    if (view === 'restart') check(config.nodeRestartEnabled, 403, 'Node restart is disabled.');
    const output = {};
    await Promise.all(
      views[view].map(async ([key, path, list]) => {
        try {
          const data = await pve((path.startsWith('/cluster/') ? '' : base) + path, session);
          if (view === 'restart' && !Array.isArray(data)) {
            output[key] = null;
            return;
          }
          output[key] = (Array.isArray(data) ? data : [data]).map((row) => fields(row, list));
        } catch (err) {
          if (err.status === 401) throw err;
          output[key] = null;
        }
      }),
    );
    check(isActive(session), 401);
    if (view === 'cluster' && files.connections) output.connections = files.connections(session);
    return output;
  };
}

// Every path is taken from the PVE storage config. Validate again on the node.
// Recheck the exact device identity, filesystem, current size and free space
// under a lock. Never shrink, reformat, adjust a thin pool or consume the reserve.
export function volumeCommand(path, change, expectedMount = null) {
  const payload = Buffer.from(JSON.stringify({ path, change, expectedMount })).toString('base64');
  return "/usr/bin/python3 -I -B -c '" + volumeProgram + "' " + payload;
}
export const volumeProgram = String.raw`
import os, subprocess, json, sys, hashlib, base64, re, fcntl
def read(*cmd):
    return json.loads(subprocess.check_output(cmd, timeout=8, env={"PATH":"/usr/sbin:/usr/bin:/sbin:/bin","LC_ALL":"C"}))
def require(ok):
    if not ok: raise ValueError()
cfg=json.loads(base64.b64decode(sys.argv[1]))
path=cfg["path"]
change=cfg["change"]
G=1024**3
require(path.startswith("/") and os.path.realpath(path)==path and os.path.isdir(path))
def inspect():
    mount=read("/usr/bin/findmnt","-J","-T",path,"-o","SOURCE,FSTYPE,TARGET,OPTIONS")["filesystems"][0]
    require(not cfg.get("expectedMount") or cfg["expectedMount"]==mount["target"])
    src=mount["source"]
    require(mount["fstype"]=="ext4" and "rw" in mount["options"].split(",") and re.fullmatch(r"/dev/[a-zA-Z0-9_.+/-]+",src))
    vols=read("/usr/sbin/lvs","--reportformat","json","--units","b","--nosuffix","-o","lv_path,lv_uuid,lv_attr,lv_size,vg_free,segtype,vg_extent_size",src)["report"][0]["lv"]
    require(len(vols)>0 and all(v["segtype"]=="linear" and v["lv_uuid"]==vols[0]["lv_uuid"] for v in vols))
    v=vols[0]
    require(v["lv_attr"].startswith("-w") and os.path.samefile(v["lv_path"],src) and G%int(v["vg_extent_size"])==0)
    size=int(v["lv_size"])
    free=int(v["vg_free"])
    fs=os.statvfs(path)
    total=fs.f_blocks*fs.f_frsize
    ident=hashlib.sha256(json.dumps([path,mount["target"],src,v["lv_uuid"],size,total,free]).encode()).hexdigest()
    return dict(ok=True,identity=ident,device=v["lv_path"],mount=mount["target"],size=size,free=free,limit=max(0,min(1024,free//G-8)),total=total,available=fs.f_bavail*fs.f_frsize,used=(fs.f_blocks-fs.f_bfree)*fs.f_frsize)
if change:
    fd=os.open("/run/lock/atlas-volume-growth.lock",os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
    fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
    v=inspect()
    n=change["amount"]
    require(change["identity"]==v["identity"] and type(n)==int and 1<=n<=v["limit"])
    subprocess.run(["/usr/sbin/lvextend","--resizefs","--yes","--size",str(v["size"]+n*G)+"B",v["device"]],check=True,stdout=subprocess.DEVNULL,env={"PATH":"/usr/sbin:/usr/bin:/sbin:/bin","LC_ALL":"C"})
print(json.dumps(inspect()))
`;
