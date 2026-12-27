// This fixed probe inspects local package lists only. Build both APT caches
// in memory and disable bytecode files, including when running as host root.
export const packageProbe = String.raw`
import json, os, re, stat, subprocess
try:
    import apt, apt_pkg
except ImportError:
    apt = None
issues = []
if not apt:
    issues.append(["","bindings"])

if apt: apt_pkg.config.set("Dir::Cache::pkgcache", "")
if apt: apt_pkg.config.set("Dir::Cache::srcpkgcache", "")

def metadata_time():
    try:
        with os.scandir("/var/lib/apt/lists") as entries:
            for item in entries:
                if re.search(r"_Packages(?:\.[a-z0-9]+)?$", item.name) and item.is_file(follow_symlinks=False) and item.stat().st_size:
                    return int(os.stat("/var/lib/apt/lists").st_mtime)
    except OSError:
        pass
    return None

def package_rows():
    fields = ["Package","Architecture","Version","db:Status-Status","db:Status-Want"]
    fmt = "\t".join("$" + "{" + field + "}" for field in fields) + "\n"
    output = subprocess.check_output(["/usr/bin/dpkg-query","-W","-f=" + fmt],
        env={"LC_ALL":"C","PATH":"/usr/bin:/bin"}, text=True, timeout=4)
    try:
        cache = apt.Cache(memonly=True) if metadata and apt else None
    except (SystemError, ValueError, OSError):
        issues.append(["","cache"])
        cache = None
    inventory = []
    rows = []
    partial = bool(issues)
    count = 0
    for line in output.splitlines():
        name, arch, version, status, want = line.split("\t")
        if status != "installed":
            continue
        count += 1
        key = name + ":" + arch
        inventory.append([key,version])
        if cache is None:
            continue
        try:
            item = cache[name if arch == "all" else key]
            old, new = item.installed, item.candidate
            if not old or old.architecture != arch or old.version != version:
                issues.append([key,"version"])
                partial = True
                continue
            if not new or apt_pkg.version_compare(new.version, version) <= 0:
                continue
            if new.architecture != arch or not new.downloadable:
                issues.append([key,"candidate"])
                partial = True
                continue
            if not any(o.trusted for o in new.origins):
                issues.append([key,"origin"])
                partial = True
            security = any(o.trusted and o.origin in ("Debian", "Ubuntu") and
                (o.label == "Debian-Security" or (o.archive or "").endswith("-security"))
                for o in new.origins)
            rows.append(dict(name=key,installed=version,candidate=new.version,security=security,held=want=="hold"))
        except (KeyError, SystemError, ValueError):
            issues.append([key,"lookup"])
            partial = True
    rows.sort(key=lambda item: (not item["security"], item["name"]))
    return rows, partial or not count, inventory

def upgrades():
    # Read just the tail of the current dpkg log. Do not return command lines.
    try:
        fd = os.open("/var/log/dpkg.log",os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        with os.fdopen(fd,"rb") as f:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                return [],False,False
            start = max(0,info.st_size - 524288)
            f.seek(start)
            lines = f.read(524288).decode("ascii","replace").splitlines()
    except (OSError,ValueError):
        return [],False,False
    history = []
    for line in reversed(lines[1:] if start else lines):
        values = line.split()
        if len(values) == 6 and values[2] == "upgrade":
            history.append({"date":values[0]+" "+values[1],"name":values[3],"from":values[4],"to":values[5]})
    return history,True,bool(start)

metadata = metadata_time()
rows, partial, inventory = package_rows()
history, available, truncated = upgrades()
print(json.dumps(dict(metadata=metadata,inventory=inventory,issues=issues[:100],issueCount=len(issues),installedCount=len(inventory),packages=rows[:200],packageCount=len(rows),
    partial=partial,history=history[:50],historyCount=len(history),
    historyAvailable=available,historyTruncated=truncated or len(history)>50),separators=(",",":")))
`;

export function updateCommand(target) {
  const id = target.container;
  if (id != null && (!Number.isSafeInteger(id) || !/^[1-9]\d{2,8}$/.test(String(id))))
    throw Error('Invalid update target.');
  const prefix = id == null ? '' : '/usr/sbin/pct exec ' + id + ' -- ';
  return (
    '/usr/bin/timeout -k 1s 10s /usr/bin/nice -n 15 ' + prefix + "/usr/bin/python3 -I -B -c '" + packageProbe + "'"
  );
}

const pkg = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9.+-]{0,179}(?::[a-z0-9][a-z0-9-]{0,39})?$/.test(s);
const version = (s) => typeof s === 'string' && /^[0-9][a-zA-Z0-9.+:~-]{0,191}$/.test(s);
const bool = (v) => typeof v === 'boolean';
const validCount = (n, length, limit) => Number.isSafeInteger(n) && n >= 0 && Math.min(n, limit) === length;
export function updateReport(data, check, checked = Math.floor(Date.now() / 1000)) {
  check(data, 422, 'Could not read updates. Check python3-apt, dpkg and the host connection.');
  const invalid = 'Unexpected package report. Check the package tools on this machine.';
  check(
    Array.isArray(data.packages) &&
      validCount(data.packageCount, data.packages.length, 200) &&
      Array.isArray(data.history) &&
      validCount(data.historyCount, data.history.length, 50) &&
      bool(data.partial) &&
      bool(data.historyAvailable) &&
      bool(data.historyTruncated),
    502,
    invalid,
  );
  const metadata =
    Number.isSafeInteger(data.metadata) && data.metadata > 0 && data.metadata <= checked + 300
      ? data.metadata
      : null;
  const metadataState = !metadata ? 'missing' : checked - metadata > 48 * 3600 ? 'stale' : 'fresh';
  const inventory = [];
  if (data.inventory !== undefined) {
    check(
      Array.isArray(data.inventory) &&
        validCount(data.installedCount, data.inventory.length, Number.MAX_SAFE_INTEGER),
      502,
      invalid,
    );
    for (const pair of data.inventory) {
      if (Array.isArray(pair) && pkg(pair[0]) && pair[0].includes(':') && version(pair[1]))
        inventory.push([pair[0], pair[1]]);
    }
  }
  const packages = [];
  const seen = new Set();
  let incomplete = data.partial || inventory.length !== (data.inventory?.length || 0);
  for (const row of data.packages) {
    if (
      !pkg(row?.name) ||
      !row.name.includes(':') ||
      seen.has(row.name) ||
      !version(row.installed) ||
      !version(row.candidate) ||
      row.installed === row.candidate ||
      !bool(row.held) ||
      !bool(row.security)
    ) {
      incomplete = true;
      continue;
    }
    seen.add(row.name);
    const { name, installed, candidate, security, held } = row;
    packages.push({ name, installed, candidate, security, held });
  }
  const history = [];
  for (const row of data.history) {
    if (
      !pkg(row?.name) ||
      !version(row.from) ||
      !version(row.to) ||
      typeof row.date !== 'string' ||
      !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(row.date)
    )
      continue;
    const { name, date, from, to } = row;
    history.push({ name, date, from, to });
  }
  const reasons = {
    bindings: 'python3-apt is missing. Installed versions come from dpkg only.',
    cache: 'APT could not read its package cache.',
    version: 'The installed version or architecture differs between dpkg and APT.',
    origin: 'APT could not confirm a trusted repository for this update. Verify the configured source.',
    candidate: 'The upgrade is unavailable or targets a different architecture.',
    lookup: 'APT could not match this installed package.',
  };
  const issues = [];
  for (const item of Array.isArray(data.issues) ? data.issues.slice(0, 100) : []) {
    if (Array.isArray(item) && (!item[0] || pkg(item[0])) && Object.hasOwn(reasons, item[1]))
      issues.push((item[0] ? item[0] + ' · ' : '') + reasons[item[1]]);
  }
  if (Number.isSafeInteger(data.issueCount) && data.issueCount > issues.length)
    issues.push(data.issueCount - issues.length + ' more packages could not be verified.');
  if (data.installedCount === 0) issues.push('dpkg did not return any installed packages.');
  if (inventory.length < data.installedCount)
    issues.push('Some installed package names or versions were unreadable.');
  if (incomplete && !issues.length)
    issues.push('The package manager returned inconsistent versions. Check the local package database.');
  if (issues.length) incomplete = true;
  const verified = metadataState === 'fresh' && !incomplete;
  return {
    checked,
    inventory,
    installedCount: data.installedCount ?? 0,
    metadata,
    metadataState,
    verified,
    issues,
    partial: !verified || data.packageCount > packages.length,
    packages,
    packageCount: data.packageCount,
    history,
    historyCount: data.historyCount,
    historyAvailable: data.historyAvailable,
    historyTruncated: data.historyTruncated || data.historyCount > history.length,
  };
}
