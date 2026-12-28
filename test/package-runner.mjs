import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { packageCommand, parsePackageResult } from '../src/package-runner.mjs';

const job = { id: '1b'.repeat(16), action: 'start', mode: 'upgrade' };

test('the only variable command arguments are a validated guest, nonce, mode and operation', () => {
  const host = packageCommand(job);
  assert.equal(packageCommand({ ...job, vmid: 123 }), '/usr/sbin/pct exec 123 --keep-env 0 -- ' + host);
  assert.match(host, /^\/usr\/bin\/python3 -I -S -B -c '/);
  assert.ok(host.length < 16384);
  for (const [key, values] of Object.entries({
    id: ['1b', '0'.repeat(33), '1'.repeat(31) + '/', '1'.repeat(32) + '\n', null, ['a'.repeat(32)]],
    vmid: [null, '123', 99, 100.3, 1000000000, '123; ls'],
    mode: ['dist-upgrade', '--force-yes', undefined, 'upgrade\n'],
    action: ['restart', 'status || true', 1, {}],
  })) for (const value of values) assert.throws(() => packageCommand({ ...job, [key]: value }));
});

// Exercise both embedded programs without invoking a shell or connecting to a
// real systemd, SSH, pct or apt-get. Every subprocess call is intercepted.
const simulator = String.raw`
import sys, json, shlex, os, fcntl, tempfile, io, contextlib, subprocess, types
from pathlib import Path
payload = json.load(sys.stdin)
scenario = payload["scenario"]
calls = []
progress = []
with tempfile.TemporaryDirectory() as d:
    directory = Path(d) / "jobs"
    uid = os.geteuid()
    os.geteuid = lambda: 1 if scenario == "no-root" else 0
    real_access, real_dir, real_exists = os.access, os.path.isdir, os.path.exists
    os.access = lambda p, m: True if str(p).startswith("/usr/bin/") else real_access(p,m)
    os.path.isdir = lambda p: scenario != "no-systemd" if str(p)=="/run/systemd/system" else real_dir(p)
    os.path.exists = lambda p: True if str(p)=="/run/reboot-required" else real_exists(p)
    def run(args, **opts):
        global worker
        if args[0] == "/usr/bin/systemctl":
            assert args[1:3] == ["is-active", "--quiet"]
            return types.SimpleNamespace(returncode=3 if scenario=="crash" else 0)
        assert args[0] == "/usr/bin/systemd-run" and "--collect" in args and "--property=Type=exec" in args
        assert "--unit=atlas-packages-" + nonce + ".service" in args
        assert opts["stdin"] == opts["stdout"] == subprocess.DEVNULL
        assert args[args.index("--")+1:args.index("-c")] == ["/usr/bin/python3","-I","-S","-B"]
        assert args[-3:] == [str(directory), nonce, mode]
        worker = args[args.index("-c")+1]
        # systemd may expand specifiers and environment variables in arguments.
        assert "%" not in worker and "$" not in worker
        calls.append("start")
        return types.SimpleNamespace(returncode=1 if scenario=="unclear" else 0)
    def security(args):
        import platform
        assert args[:5] == ["/usr/bin/python3", "-I", "-S", "-B", "-c"]
        calls.append("security")
        progress.append(json.loads((directory / nonce).read_text())["phase"])
        obj = types.SimpleNamespace
        distro = "ubuntu" if scenario.startswith("ubuntu") else "debian"
        platform.freedesktop_os_release = lambda: {"ID":distro, "VERSION_CODENAME":"noble" if distro=="ubuntu" else "trixie"}
        good = obj(origin="Debian", label="Debian-Security", archive="stable-security", trusted=True)
        if distro=="ubuntu": good = obj(origin="Ubuntu", label="Ubuntu", archive="noble-security", trusted=True)
        other = obj(origin="Debian", label="Debian", archive="stable", trusted=True)
        changes = []
        def pkg(name, origins, held=False):
            p = obj(fullname=name+":amd64", is_installed=True, is_upgradable=True, marked_upgrade=True,
                    marked_delete=False, marked_downgrade=False, _pkg=obj(selected_state=1 if held else 0),
                    installed=obj(architecture="amd64", version="1.0"),
                    candidate=obj(version="1.1", origins=origins,architecture="amd64", downloadable=scenario!="offline"))
            def mark_install(**options):
                assert options == dict(auto_fix=False,auto_inst=False,from_user=False)
                changes.append(p)
                if scenario=="new-dependency": changes.append(regular)
                if scenario=="removal": p.marked_delete=True
                if scenario=="downgrade": p.marked_downgrade=True
                if scenario=="replacement": p.candidate.version="2.0"
            p.mark_install=mark_install
            return p
        regular = pkg("regular",[other])
        items = [regular,pkg("held",[good],True)]
        if scenario=="untrusted": good.trusted=False
        if scenario!="none":
            origins = [good, other] if scenario=="mixed" else [] if scenario=="missing-origin" else [good]
            if scenario.startswith("ubuntu-mirror"):
                origins.append(obj(origin="Ubuntu",label="Ubuntu",archive="noble-updates",trusted=True))
            items.append(pkg("secure",origins))
        class Records:
            def __init__(self,cache): pass
            def lookup(self, ref):
                self.record = {"SHA256": ("f" if ref and scenario=="ubuntu-mirror-conflict" else "a") * 64}
                return True
        class Cache:
            dpkg_journal_dirty = scenario=="dirty"
            broken_count = 0
            _depcache = obj(get_candidate_ver=lambda pkg:obj(file_list=[0,1]))
            _cache = obj(file_list=[other] if scenario=="no-security-index" else [good,other])
            def __iter__(self): return iter(items)
            def get_changes(self): return changes
            def commit(self, **options):
                calls.append("commit")
                assert options==dict(allow_unauthenticated=False)
                assert [p.fullname for p in changes]==["secure:amd64"]
                return scenario!="commit-failed"
        # Installing either stub must precede executing the program so the
        # developer's real Python APT modules can never be imported.
        sys.modules["apt"] = None if scenario=="missing-apt" else obj(Cache=Cache)
        sys.modules["apt_pkg"] = obj(SELSTATE_HOLD=1, config=obj(set=lambda *args:None),
            version_compare=lambda a,b:1, TagSection=lambda row:row, PackageRecords=Records,
            SystemLock=contextlib.nullcontext,SourceList=lambda:obj(read_main_list=lambda:True,
            find_index=lambda f:obj(is_trusted=scenario!="bad-index")))
        code = 0
        with contextlib.redirect_stdout(io.StringIO()) as output:
            try: exec(args[5], {})
            except SystemExit as e: code=e.code
            return types.SimpleNamespace(stdout=io.BytesIO(output.getvalue().encode()), wait=lambda:code)
    def apt(args, **opts):
        if args[0] == "/usr/bin/python3":
            return security(args)
        if scenario == "full-run":
            # Simulate an intermittent failed write while APT owns the pipe.
            previous = os.replace
            def full(*args):
                os.replace = previous
                raise OSError("No space")
            os.replace = full
        assert args[0] == "/usr/bin/apt-get"
        assert opts["stdin"] == subprocess.DEVNULL
        assert opts["env"]["DEBIAN_FRONTEND"] == "noninteractive"
        assert opts["env"]["UCF_FORCE_CONFFOLD"] == "1"
        if args[-1] == "update":
            assert "APT::Update::Error-Mode=any" in args
        else:
            assert args[-1] == "upgrade"
            assert all(value in args for value in ("-y", "--no-remove", "Dpkg::Options::=--force-confold"))
        progress.append(json.loads((directory / nonce).read_text())["phase"])
        calls.append(args[-1])
        if scenario == "vanished": raise FileNotFoundError
        lines = b"ignored\n"*200 + (b"A"*6000 + b"\n") + b"Fetched https://user:pw@example.test/info\nAuthorization: Bearer private\n"
        n = 100 if scenario == "fail-" + args[-1] else 0
        return types.SimpleNamespace(stdout=io.BytesIO(lines), wait=lambda: n)
    subprocess.run, subprocess.Popen = run, apt
    def control(name):
        argv = shlex.split(payload[name])
        if argv[0] == "/usr/sbin/pct":
            assert argv[:6] == ["/usr/sbin/pct","exec","123","--keep-env","0","--"]
            argv = argv[6:]
        assert argv[:5] == ["/usr/bin/python3","-I","-S","-B","-c"]
        script = argv[5].replace("/run/atlas-package-jobs",str(directory)).replace("info.st_uid != 0", "info.st_uid != " + str(uid))
        sys.argv = ["-c", *argv[6:]]
        with contextlib.redirect_stdout(io.StringIO()) as response:
            try: exec(script, {})
            except SystemExit as e: assert e.code == 0
            return json.loads(response.getvalue())
    nonce, mode = shlex.split(payload["start"])[-2:]
    result = {"before":control("status"), "start":control("start")}
    if result["start"]["state"] == "running":
        result["retry"] = control("start")
        result["pending"] = control("status")
        if scenario != "crash":
            if scenario=="busy":
                other = os.open(directory, os.O_DIRECTORY | os.O_RDONLY)
                fcntl.flock(other, fcntl.LOCK_EX)
            sys.argv = ["-c", str(directory), nonce, mode]
            try: exec(worker, {})
            except SystemExit as e: assert e.code == 1
            assert (directory / nonce).stat().st_mode & 0o777 == 0o600
            if scenario == "full-run": assert set(directory.iterdir()) == {directory / nonce, directory / "lists"}
            if (directory / "lists").exists():
                assert (directory / "lists").stat().st_mode & 0o777 == 0o600
                result["refreshed"] = json.loads((directory / "lists").read_text())
        result["last"] = control("status")
        result["retryAfterExit"] = control("start")
    print(json.dumps(dict(result=result, calls=calls, progress=progress)))
`;

function simulate(scenario, mode = 'upgrade', vmid = 123) {
  const command = action => packageCommand({ ...job, vmid, mode, action });
  const child = spawnSync('python3', ['-I', '-S', '-B', '-c', simulator], {
    input: JSON.stringify({ scenario, start: command('start'), status: command('status') }),
    timeout: 5000,
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  const { result, calls, progress } = JSON.parse(child.stdout);
  const { refreshed, ...reports } = result;
  const parsed = Object.fromEntries(Object.entries(reports).map(([k, v]) => [k, parsePackageResult(JSON.stringify(v))]));
  return { ...parsed, calls, progress, refreshed };
}

test('detached package job reports running and final status, redacts output and rejects duplicate starts', () => {
  const r = simulate('success');
  assert.equal(r.before.state, 'unknown');
  assert.equal(r.start.state, 'running');
  assert.equal(r.retry.state, 'unknown');
  assert.equal(r.pending.state, 'running');
  assert.equal(r.retryAfterExit.state, 'unknown');
  assert.deepEqual(r.calls, ['start', 'update', 'upgrade']);
  assert.deepEqual(r.progress, ['refresh', 'upgrade']);
  assert.equal(r.last.state, 'succeeded');
  assert.equal(r.last.phase, 'complete');
  assert.equal(r.last.exitCode, 0);
  assert.equal(r.last.rebootRequired, true);
  assert.match(r.last.log, /Fetched \[source\]/);
  assert.match(r.last.log, /long line omitted/);
  assert.doesNotMatch(r.last.log, /private$|user:pw|example\.test|Bearer/);
  assert.ok(r.last.log.split('\n').length <= 120);
});

test('a failed progress write does not interrupt APT or leave partial reports', () => {
  const r = simulate('full-run');
  assert.deepEqual(r.calls, ['start', 'update', 'upgrade']);
  assert.equal(r.last.state, 'succeeded');
});

test('refresh-only and failed updates never invoke upgrade', () => {
  const r = simulate('success', 'refresh');
  assert.equal(r.refreshed, true);
  assert.deepEqual(r.calls, ['start', 'update']);
  assert.equal(r.last.state, 'succeeded');
  const bad = simulate('fail-update');
  assert.equal(bad.refreshed, false);
  assert.deepEqual(bad.calls, ['start', 'update']);
  assert.equal(bad.last.state, 'failed');
  assert.equal(bad.last.phase, 'refresh');
  assert.equal(bad.last.exitCode, 100);
  const upgrade = simulate('fail-upgrade');
  assert.equal(upgrade.refreshed, true);
  assert.equal(upgrade.last.state, 'failed');
  assert.equal(upgrade.last.phase, 'upgrade');
  assert.equal(upgrade.last.exitCode, 100);
});

test('missing prerequisites, racing workers, APT launch failures and lost reports fail closed', () => {
  for (const reason of ['no-systemd', 'no-root']) {
    const r = simulate(reason);
    assert.equal(r.start.state, 'failed');
    assert.deepEqual(r.calls, []);
  }
  const r = simulate('busy');
  assert.deepEqual(r.calls, ['start']);
  assert.equal(r.last.state, 'failed');
  assert.equal(simulate('vanished').last.state, 'failed');
  assert.equal(simulate('unclear').start.state, 'unknown');
  assert.equal(simulate('crash').last.state, 'unknown');
});

test('untrusted machine output is bounded and cannot imply success without a clean exit', () => {
  const ok = { state: 'succeeded', phase: 'complete', exitCode: 0, log: '' };
  const parse = extra => parsePackageResult(JSON.stringify({ ...ok, ...extra }));
  for (const extra of [{ exitCode: undefined }, { exitCode: 1 }, { phase: 'upgrade' }, { state: 'unknown' },
    { state: 'other' }, { log: [] }, { message: 1 }, { rebootRequired: 'yes' }]) assert.throws(() => parse(extra));
  assert.throws(() => parsePackageResult('invalid'));
  const out = parse({ log: 'a'.repeat(15000) + '\n\x1b[31mred\x1b[0m\x00\nsecret=hunter\nhttp://a.test/secret',
    message: 'password: hidden', extra: 'not forwarded' });
  assert.ok(out.log.length <= 12000);
  assert.match(out.log, /red/);
  assert.doesNotMatch(JSON.stringify(out), /hunter|a\.test|hidden|forwarded|\\u001b|\\u0000/);
});

test('security-only commits precisely marked trusted candidates with no regular upgrade or held changes', () => {
  for (const scenario of ['debian', 'ubuntu', 'ubuntu-mirror']) {
    const result = simulate(scenario, 'security');
    assert.deepEqual(result.progress, ['refresh', 'security']);
    assert.deepEqual(result.calls, ['start', 'update', 'security', 'commit']);
    assert.equal(result.last.state, 'succeeded');
    assert.match(result.last.log, /Verified security upgrades: 1 +Held: 1/);
  }
  const empty = simulate('none', 'security');
  assert.equal(empty.last.state, 'succeeded');
  assert.deepEqual(empty.calls, ['start', 'update', 'security']);
  assert.match(empty.last.log, /Verified security upgrades: 0/);
  assert.equal(simulate('commit-failed', 'security').last.state, 'failed');
});

test('security-only refuses missing or ambiguous metadata, broken APT, changed plans and extra dependencies', () => {
  const failed = simulate('fail-update', 'security');
  assert.deepEqual(failed.calls, ['start', 'update']);
  assert.equal(failed.last.state, 'failed');
  for (const scenario of ['no-security-index', 'bad-index', 'ubuntu-mirror-conflict', 'offline', 'missing-origin', 'mixed', 'untrusted',
    'new-dependency', 'removal', 'downgrade', 'replacement', 'dirty', 'missing-apt']) {
    const result = simulate(scenario, 'security');
    assert.deepEqual(result.calls, ['start', 'update', 'security'], scenario);
    assert.equal(result.last.state, 'failed', scenario);
    assert.equal(result.last.phase, 'security');
    assert.match(result.last.log, /trusted|origin|Repair|python3-apt|Additional changes|architecture/);
  }
});
