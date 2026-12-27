import { stripVTControlCharacters } from 'node:util';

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
steps = [("refresh", ["-o", "APT::Update::Error-Mode=any", "update"])]
if mode == "upgrade":
    steps.append(("upgrade", ["-y", "--no-remove", "-o", "Dpkg::Options::=--force-confold",
                              "-o", "APT::Get::AllowUnauthenticated=false", "upgrade"]))
for phase, args in steps:
    publish("running")
    if phase == "refresh":
        # Do not reuse a prior success during a new or interrupted download.
        store("lists", False)
    try:
        proc = subprocess.Popen(["/usr/bin/apt-get", "-o", "Acquire::Retries=0",
                                 "-o", "Dpkg::Use-Pty=0", *args], env=env,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    except OSError:
        publish("failed", message="Could not start apt-get on this machine.")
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
      !['refresh', 'upgrade'].includes(mode) || !['start', 'status'].includes(action))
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
      !['starting', 'refresh', 'upgrade', 'complete'].includes(phase) || typeof log !== 'string' ||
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
