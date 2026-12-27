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
    def apt(args, **opts):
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
