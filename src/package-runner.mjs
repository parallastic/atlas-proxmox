import { stripVTControlCharacters } from 'node:util';

// Plan and commit the *same* locked APT cache. A second apt-get install
// invocation could resolve additional dependencies or a different version.
// Never authorize an upgrade from the dashboard's advisory text matching.
const security = String.raw`
import platform, re, sys
def stop(message):
    print(message, flush=True)
    sys.exit(1)

try:
    sys.path.append("/usr/lib/python3/dist-packages")
    import apt, apt_pkg
except ImportError:
    stop("Security only requires python3-apt on this machine. Install it first, then retry.")

def security_updates():
    release = platform.freedesktop_os_release()
    distro, code = release.get("ID"), release.get("VERSION_CODENAME")
    if distro not in ("debian", "ubuntu") or not code:
        stop("Security only requires a supported Debian or Ubuntu release.")
    def security_origin(o):
        if distro == "debian":
            return o.origin == "Debian" and o.label == "Debian-Security" and o.archive.endswith("-security")
        return o.origin == "Ubuntu" and o.label == "Ubuntu" and o.archive == code + "-security"
    def exact_ubuntu_mirrors(pkg, cache):
        # Ubuntu often publishes the same version in both -security and
        # -updates. A matching version string alone is insufficient.
        if distro != "ubuntu" or not all(o.trusted and o.origin == "Ubuntu" and o.label == "Ubuntu" and
                o.archive in (code + "-security", code + "-updates") for o in pkg.candidate.origins):
            return False
        files = cache._depcache.get_candidate_ver(pkg._pkg).file_list
        if len(files) != len(pkg.candidate.origins):
            return False
        records = apt_pkg.PackageRecords(cache._cache)
        hashes = set()
        for ref in files:
            if not records.lookup(ref):
                return False
            digest = apt_pkg.TagSection(records.record).get("SHA256", "")
            if not re.fullmatch("[a-fA-F0-9]{64}", digest):
                return False
            hashes.add(digest.lower())
        return len(hashes) == 1
    apt_pkg.config.set("Dpkg::Options::", "--force-confold")
    apt_pkg.config.set("Dpkg::Use-Pty", "0")
    apt_pkg.config.set("APT::Get::AllowUnauthenticated", "false")
    with apt_pkg.SystemLock():
        cache = apt.Cache()
        if cache.dpkg_journal_dirty or cache.broken_count or cache.get_changes():
            stop("Repair the APT or dpkg state on this machine first.")
        sources = apt_pkg.SourceList()
        sources.read_main_list()
        if not any(security_origin(f) and sources.find_index(f).is_trusted for f in cache._cache.file_list):
            stop("No trusted security index. Check this machine's Debian or Ubuntu security sources.")
        chosen = {}
        held = 0
        for pkg in cache:
            if not pkg.is_installed or not pkg.is_upgradable:
                continue
            candidate = pkg.candidate
            origins = candidate.origins
            if not origins:
                stop("A package candidate has no origin. Check the configured repositories.")
            if not any(security_origin(o) for o in origins):
                continue
            if not candidate.downloadable or candidate.architecture != pkg.installed.architecture or (
                    apt_pkg.version_compare(candidate.version, pkg.installed.version) <= 0):
                stop("Cannot verify a security package version or architecture. Review this machine manually.")
            if not all(o.trusted and security_origin(o) for o in origins) and not exact_ubuntu_mirrors(pkg, cache):
                stop("A security candidate has mixed or untrusted origins. Review this machine manually.")
            if pkg._pkg.selected_state == apt_pkg.SELSTATE_HOLD:
                held += 1
                continue
            chosen[pkg.fullname] = candidate.version
            pkg.mark_install(auto_fix=False, auto_inst=False, from_user=False)
        changes = cache.get_changes()
        if cache.broken_count or len(changes) != len(chosen) or any(
            not p.marked_upgrade or p.marked_delete or p.marked_downgrade or
            chosen.get(p.fullname) != p.candidate.version for p in changes):
            stop("Additional changes would be needed. Review dependencies on this machine manually.")
        print("Verified security upgrades:", len(chosen), " Held:", held, flush=True)
        if chosen and not cache.commit(allow_unauthenticated=False):
            stop("Could not finish the security upgrades. Check the package state before retrying.")

try:
    security_updates()
except Exception:
    stop("Cannot verify or finish security updates. Check python3-apt, repository metadata and APT locks.")
`;

// Run APT in the target's service manager, outside the SSH session. Keep a
// small, private tail in volatile storage so losing the browser, SSH or even
// journald cannot interrupt dpkg or turn a missing exit code into success.
const worker = String.raw`
import collections, fcntl, json, os, re, subprocess, sys, tempfile, time

directory, job, mode = sys.argv[1:]
tail = collections.deque(maxlen=120)
phase = "starting"
def store(filename, data):
    name = None
    try:
        with tempfile.NamedTemporaryFile(dir=directory, mode="w", delete=False) as out:
            name = out.name
            json.dump(data, out)
        os.replace(name, os.path.join(directory, filename))
    except OSError:
        if name:
            try: os.unlink(name)
            except OSError: pass
        raise

def publish(state, **fields):
    store(job, dict(state=state, phase=phase, log="\n".join(tail)[-12000:], **fields))

# Serialize Atlas workers on this machine. APT still enforces its own locks.
lock = os.open(directory, os.O_DIRECTORY | os.O_RDONLY)
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    publish("failed", message="Another Atlas package job is running on this machine.")
    sys.exit(1)

env = dict(PATH="/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL="C.UTF-8", HOME="/root",
           DEBIAN_FRONTEND="noninteractive", APT_LISTCHANGES_FRONTEND="none", UCF_FORCE_CONFFOLD="1")
refresh = ["-o", "APT::Update::Error-Mode=any"]
if mode == "security":
    refresh += ["-o", "Acquire::Check-Valid-Until=true", "-o", "Acquire::AllowInsecureRepositories=false"]
steps = [("refresh", refresh + ["update"])]
if mode == "upgrade":
    steps.append(("upgrade", ["-y", "--no-remove", "-o", "Dpkg::Options::=--force-confold",
                              "-o", "APT::Get::AllowUnauthenticated=false", "upgrade"]))
if mode == "security":
    steps.append(("security", []))
for phase, args in steps:
    publish("running")
    if phase == "refresh":
        # Do not reuse a prior success during a new or interrupted download.
        store("lists", False)
    try:
        cmd = (["/usr/bin/python3", "-I", "-S", "-B", "-c", ${JSON.stringify(security)}]
               if phase == "security" else
               ["/usr/bin/apt-get", "-o", "Acquire::Retries=0", "-o", "Dpkg::Use-Pty=0", *args])
        proc = subprocess.Popen(cmd, env=env,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    except OSError:
        publish("failed", message="Could not start the package tool on this machine.")
        sys.exit(1)
    next_write = 0
    while True:
        line = proc.stdout.readline(4097)
        if not line: break
        if len(line) > 4096:
            while line and not line.endswith(b"\n"):
                line = proc.stdout.readline(4097)
            text = "[long line omitted]"
        else:
            text = re.sub(r"[\x00-\x1f\x7f-\x9f]", "", line.decode("utf-8", "replace"))
            text = re.sub(r"(?i)\b[a-z][a-z0-9+.-]*://\S+", "[source]", text)
            if re.search(r"(?i)\b(authorization|password|passwd|token|secret|api[-_]?key)\s*[:=]", text):
                text = "[private line omitted]"
        if text: tail.append(text)
        if time.monotonic() >= next_write:
            # Keep draining APT even if /run temporarily fills up. Closing
            # the pipe during a transaction could interrupt package scripts.
            try: publish("running")
            except OSError: pass
            next_write = time.monotonic() + 0.5
    code = proc.wait()
    if phase == "refresh":
        # An unchanged repository can leave old Packages file dates in place.
        # Record the strict update result separately from any upgrade result.
        store("lists", code == 0)
    if code != 0:
        publish("failed", exitCode=code, message="APT " + phase + " failed. Review the output before retrying.")
        sys.exit(1)
phase = "complete"
publish("succeeded", exitCode=0, rebootRequired=os.path.exists("/run/reboot-required"))
`;

// The path and unit use a server nonce. Exclusive creation prevents a replay
// from launching a second worker, even if the first reply was lost.
const control = String.raw`
import json, os, re, stat, subprocess, sys, time
from pathlib import Path

action, job, mode = sys.argv[1:]
os.umask(0o077)
directory = Path("/run/atlas-package-jobs")
path = directory / job
unit = "atlas-packages-" + job + ".service"
def reply(state, message, phase="starting", log=""):
    print(json.dumps(dict(state=state, phase=phase, message=message, log=log)))
    sys.exit(0)

if os.geteuid() != 0:
    reply("failed", "Root access is required on this machine.")
if action == "start":
    directory.mkdir(mode=0o700, exist_ok=True)
if directory.exists():
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
        reply("unknown", "Atlas could not verify its temporary package directory.")

if action == "start":
    if not all(os.access(p, os.X_OK) for p in ("/usr/bin/apt-get", "/usr/bin/systemd-run", "/usr/bin/systemctl")) or not os.path.isdir("/run/systemd/system"):
        reply("failed", "This machine needs apt-get and a running systemd instance.")
    if path.exists():
        reply("unknown", "This job was already submitted. Check its status before retrying.")
    # Keep the most recent reports until reboot. Never remove a running job.
    reports = sorted((p for p in directory.iterdir() if re.fullmatch("[0-9a-f]{32}", p.name)),
                     key=lambda p: p.stat().st_mtime, reverse=True)
    for old in reports[15:]:
        try:
            finished = json.loads(old.read_text())["state"] in ("failed", "succeeded")
            if not finished and time.time() - old.stat().st_mtime > 86400:
                check = subprocess.run(["/usr/bin/systemctl", "is-active", "--quiet",
                                        "atlas-packages-" + old.name + ".service"], timeout=5)
                finished = check.returncode in (3, 4)
            if finished:
                old.unlink()
        except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
            pass
    with path.open("x") as out:
        json.dump(dict(state="running", phase="starting", log=""), out)
    result = subprocess.run(["/usr/bin/systemd-run", "--quiet", "--collect", "--unit=" + unit,
        "--property=Type=exec", "--", "/usr/bin/python3", "-I", "-S", "-B", "-c", ${JSON.stringify(worker)},
        str(directory), job, mode], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    if result.returncode:
        reply("unknown", "Systemd could not confirm startup. Inspect this machine before retrying.")
    print(path.read_text())
else:
    if not path.exists():
        reply("unknown", "No status is available. Check this machine before retrying.")
    data = json.loads(path.read_text())
    if data["state"] == "running":
        status = subprocess.run(["/usr/bin/systemctl", "is-active", "--quiet", unit], timeout=5)
        if status.returncode:
            # The worker may have just written its final result and exited.
            data = json.loads(path.read_text())
            if data["state"] == "running":
                reply("unknown", "Worker stopped without a final report. Check the package state.", data["phase"], data["log"])
    print(json.dumps(data))
`;

export function packageCommand({ vmid, id, mode, action }) {
  if (vmid !== undefined && (!Number.isSafeInteger(vmid) || vmid < 100 || vmid > 999999999))
    throw Error('Invalid package target.');
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) ||
      !['refresh', 'upgrade', 'security'].includes(mode) || !['start', 'status'].includes(action))
    throw Error('Invalid package operation.');
  const prefix = vmid === undefined ? '' : '/usr/sbin/pct exec ' + vmid + ' --keep-env 0 -- ';
  return prefix + "/usr/bin/python3 -I -S -B -c '" + control.replaceAll("'", "'\\''") + "' " + action + ' ' + id + ' ' + mode;
}

function clean(text, limit) {
  return stripVTControlCharacters(text)
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[source]')
    .replace(/^.*\b(?:authorization|password|passwd|token|secret|api[-_]?key)\s*[:=].*$/gim, '[private line omitted]')
    .slice(-limit);
}

// Treat the entire SSH response, including LXC output, as untrusted.
export function parsePackageResult(raw) {
  if (typeof raw !== 'string' || raw.length > 160000) throw Error('Invalid package response.');
  const { state, phase, log, exitCode, rebootRequired, message } = JSON.parse(raw);
  if (!['running', 'succeeded', 'failed', 'unknown'].includes(state) ||
      !['starting', 'refresh', 'upgrade', 'security', 'complete'].includes(phase) || typeof log !== 'string' ||
      (message !== undefined && typeof message !== 'string') ||
      (exitCode !== undefined && (!Number.isInteger(exitCode) || exitCode < -127 || exitCode > 255)) ||
      (rebootRequired !== undefined && typeof rebootRequired !== 'boolean') ||
      (state === 'succeeded' ? phase !== 'complete' || exitCode !== 0 : phase === 'complete' || exitCode === 0))
    throw Error('Invalid package response.');
  const result = { state, phase, log: clean(log, 12000) };
  if (exitCode !== undefined) result.exitCode = exitCode;
  if (rebootRequired !== undefined) result.rebootRequired = rebootRequired;
  if (message) result.message = clean(message, 300);
  return result;
}
