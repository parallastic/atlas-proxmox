import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageProbe, updateCommand, updateReport } from '../src/updates.mjs';

const check = (ok, status, message) => {
  if (!ok) throw Object.assign(new Error(message), { status });
};
const now = 1780000000;
const base = {
  metadata: now - 60,
  packages: [],
  packageCount: 0,
  partial: false,
  history: [],
  historyCount: 0,
  historyTruncated: false,
  historyAvailable: true,
};
const pkg = { name: 'demo:amd64', installed: '1:2.0~rc1-1', candidate: '1:2.0-1', security: true, held: true };
const log = { date: '2026-01-01 12:03:04', name: 'demo:amd64', from: '1.2.3', to: '1.2.4' };
const report = (extra) => updateReport({ ...base, ...extra }, check, now);
test('only recent successful refreshes with existing package indexes clear the age warning', () => {
  const old = { metadata: now - 74 * 3600, metadataBasis: 'index' };
  assert.equal(report(old).incomplete, false);
  const recent = { ...old, refreshed: now - 60 };
  assert.equal(report(recent).verified, true);
  assert.equal(report(recent).metadata, old.metadata);
  assert.equal(report(recent).refreshed, now - 60);
  assert.equal(report(recent).metadataState, 'fresh');
  for (const refreshed of [null, '123', now + 301, now - 49 * 3600])
    assert.equal(report({ ...old, refreshed }).metadataState, 'stale');
  for (const metadata of [null, 0, now + 301]) {
    const missing = report({ ...recent, metadata });
    assert.equal(missing.metadataState, 'missing');
    assert.equal(missing.verified, false);
  }
  for (const reason of ['expired', 'refresh', 'bindings']) {
    const result = report({ ...recent, issues: [['', reason]] });
    assert.equal(result.verified, false);
    assert.equal(result.incomplete, true);
  }
});
test('only pinned numeric targets can enter a fixed read-only, low priority command', () => {
  assert.doesNotMatch(packageProbe, /'|apt-get|apt update|\.commit\(|\.update\(/);
  const host = updateCommand({});
  assert.match(host, /^\/usr\/bin\/timeout -k 1s 10s \/usr\/bin\/nice -n 15 \/usr\/bin\/python3 -I -B -c '/);
  assert.equal(
    updateCommand({ container: 101 }),
    host.replace('/usr/bin/python3', '/usr/sbin/pct exec 101 -- /usr/bin/python3'),
  );
  for (const container of ['101', '101 a', 12, 300.2, 9999999999])
    assert.throws(() => updateCommand({ container }));
});
test('missing or stale metadata, failed validation and truncated results cannot imply a clean report', () => {
  assert.equal(report({}).verified, true);
  for (const metadata of [null, 0, now + 1000, 'bad', now - 49 * 3600]) {
    const result = report({ metadata });
    assert.equal(result.verified, false);
    assert.equal(result.partial, true);
    assert.equal(result.metadataState, metadata === now - 49 * 3600 ? 'stale' : 'missing');
  }
  assert.equal(report({ partial: true }).verified, false);
  assert.throws(() => report({ packageCount: 1 }), { status: 502 });
  assert.throws(() => updateReport(null, check), { status: 422 });
  const invalid = report({ packages: [{ ...pkg, name: 'echo test' }], packageCount: 1 });
  assert.equal(invalid.verified, false);
  assert.deepEqual(invalid.packages, []);
  const output = report({
    packages: [{ ...pkg, command: 'private' }],
    packageCount: 1,
    history: [
      { ...log, raw: 'private' },
      { ...log, name: 'unsafe data' },
    ],
    historyCount: 2,
    settings: 'private',
  });
  assert.deepEqual(output.packages, [pkg]);
  assert.deepEqual(output.history, [log]);
  assert.equal(output.historyTruncated, true);
  assert.doesNotMatch(JSON.stringify(output), /private/);
});

// Isolated local package metadata, a stub APT binding and Debian's read-only
// version comparison. The probe never opens a real package cache or log.
const fixture = String.raw`
import sys, os, subprocess, json
from types import SimpleNamespace as Obj
settings = {}
def get_cache(memonly=False):
    assert memonly and settings == {"Dir::Cache::pkgcache":"","Dir::Cache::srcpkgcache":""}
    return cache
def compare(a,b):
    return int(subprocess.run(["dpkg","--compare-versions",a,"gt",b]).returncode==0)
sys.modules["apt"] = Obj(Cache=get_cache)
sys.modules["apt_pkg"] = Obj(config=Obj(set=settings.__setitem__),version_compare=compare)
cache, packages = {}, []
for row in json.load(sys.stdin):
    name,arch,installed,candidate = row[:4]
    flags = row[4:]
    key = name if arch=="all" else name+":"+arch
    origin = Obj(origin="Debian",trusted="untrusted" not in flags,
        label="Debian-Security" if "security" in flags else "Debian",archive="stable")
    cache[key] = Obj(installed=Obj(architecture=arch,version=installed),
        candidate=Obj(architecture="arm64" if "mismatch" in flags else arch,version=candidate,downloadable=True,origins=[origin]))
    packages.append("\t".join([name,arch,installed,"config-files" if "removed" in flags else "installed","hold" if "held" in flags else "install"]))
def query(args,**kw):
    assert args[:2]==["/usr/bin/dpkg-query","-W"] and "db:Status-Status" in args[2]
    return "\n".join(packages)
subprocess.check_output=query
`;
test('APT candidates, exact architectures, trusted origins, held state and recent upgrade records', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'atlas-updates-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const lists = join(tmp, 'lists'),
    history = join(tmp, 'dpkg.log'),
    atlasStamp = join(tmp, 'atlas-stamp'),
    aptStamp = join(tmp, 'apt-stamp');
  mkdirSync(lists);
  const invoke = (rows) => {
    const program = packageProbe
      .replaceAll('/var/lib/apt/lists', lists)
      .replaceAll('/run/atlas-package-jobs/lists', atlasStamp)
      .replaceAll('/var/lib/apt/periodic/update-success-stamp', aptStamp)
      .replace('info.st_uid == 0', 'info.st_uid == os.getuid()')
      .replaceAll('/var/log/dpkg.log', history);
    const child = spawnSync('python3', ['-I', '-B', '-c', fixture + program], {
      input: JSON.stringify(rows),
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(child.status, 0, child.stderr);
    return updateReport(JSON.parse(child.stdout), check);
  };
  const missing = invoke([]);
  assert.equal(missing.verified, false);
  assert.equal(missing.metadataState, 'missing');
  assert.equal(missing.historyAvailable, false);
  writeFileSync(join(lists, 'repo_Packages.xz'), 'fixture');
  writeFileSync(
    history,
    Array.from(
      { length: 55 },
      (_, i) => '2026-01-01 12:03:04 upgrade demo:amd64 1.' + i + ' 1.' + (i + 1),
    ).join('\n') + '\n2026-01-01 12:03:04 install private arg secret\n',
  );
  const output = invoke([
    ['demo', 'amd64', pkg.installed, pkg.candidate, 'held', 'security'],
    ['demo', 'i386', '3.0', '2.1', 'security'],
    ['same', 'amd64', '1.0', '1.0'],
    ['removed', 'amd64', '1.0', '3.0', 'removed'],
    ['docs', 'all', '0.9', '1.0', 'security', 'untrusted'],
    ['wrong', 'amd64', '1.0', '2.0', 'mismatch'],
  ]);
  assert.deepEqual(output.packages, [
    pkg,
    { name: 'docs:all', installed: '0.9', candidate: '1.0', held: false, security: false },
  ]);
  assert.equal(output.partial, true);
  assert.match(output.issues.join(' '), /docs:all.*trusted repository/);
  assert.match(output.issues.join(' '), /wrong:amd64.*architecture/);
  assert.equal(output.history.length, 50);
  assert.equal(output.history[0].to, '1.55');
  assert.equal(output.historyCount, 55);
  assert.equal(output.historyTruncated, true);
  assert.doesNotMatch(JSON.stringify(output), /private|secret/);
  assert.deepEqual(output.holds, ['demo:amd64']);
  assert.equal(output.sources[output.provenance['demo:amd64'][0]].trusted, true);
  assert.equal(output.sources[output.provenance['docs:all'][0]].trusted, false);
  const current = invoke([['same', 'amd64', '1.0', '1.0']]);
  assert.equal(current.verified, true);
  assert.equal(current.packageCount, 0);
  writeFileSync(history, '2026-02-01 10:20:35 install x:amd64 <none> 4.5\n');
  writeFileSync(join(lists, 'secret_InRelease'), 'Valid-Until: Sun, 01 Jan 2023 00:00:00 UTC\n');
  const expired = invoke([['same', 'amd64', '1.0', '1.0', 'held']]);
  assert.equal(expired.verified, false);
  assert.match(expired.issues[0], /expired/);
  assert.deepEqual(expired.holds, ['same:amd64']);
  assert.equal(expired.history[0].from, '<none>');
  assert.doesNotMatch(JSON.stringify(expired), /secret/);
  utimesSync(join(lists, 'repo_Packages.xz'), 1, 1);
  writeFileSync(join(lists, 'new-unrelated-file'), '');
  assert.equal(invoke([['same', 'amd64', '1.0', '1.0']]).metadataState, 'stale');
  const recheck = () => invoke([['same', 'amd64', '1.0', '1.0']]);
  writeFileSync(atlasStamp, 'true', { mode: 0o600 });
  assert.equal(recheck().verified, false, 'expired releases remain visible');
  rmSync(join(lists, 'secret_InRelease'));
  assert.equal(recheck().verified, true, 'refresh validates unchanged package files');
  writeFileSync(atlasStamp, 'false');
  assert.match(recheck().issues[0], /refresh/);
  writeFileSync(aptStamp, '', { mode: 0o644 });
  utimesSync(atlasStamp, 2, 2);
  assert.equal(recheck().verified, true, 'more recent APT success supersedes a failed job');
  chmodSync(aptStamp, 0o666);
  assert.equal(recheck().verified, false);
  rmSync(atlasStamp);
  symlinkSync(aptStamp, atlasStamp);
  assert.equal(recheck().refreshed, null);
});

test('candidate versions must agree with the dpkg inventory and source labels exclude URLs', () => {
  const input = {
    packages: [pkg],
    packageCount: 1,
    installedCount: 1,
    inventory: [[pkg.name, pkg.installed]],
    metadataBasis: 'index',
    sources: [['https://private.example/x', 'stable', true]],
    sourceRows: [[pkg.name, [0]]],
  };
  const clean = report(input);
  assert.equal(clean.sources[0].archive, 'stable');
  assert.doesNotMatch(JSON.stringify(clean), /private/);
  const mismatch = report({ ...input, inventory: [[pkg.name, '8.0']] });
  assert.equal(mismatch.verified, false);
  assert.equal(mismatch.packageCount, 0);
  assert.deepEqual(mismatch.packages, []);
  assert.match(mismatch.issues[0], /demo:amd64.*dpkg/);
  assert.equal(report({ ...input, sourceRows: [] }).verified, false);
});
test('old host helpers and expanded candidate reports have explicit completeness flags', () => {
  const packages = Array.from({ length: 350 }, (_, i) => ({ ...pkg, name: 'p' + i + ':amd64' }));
  const old = report({ packages: packages.slice(0, 200), packageCount: 350 });
  assert.equal(old.partial, true);
  assert.equal(old.incomplete, true);
  assert.equal(old.metadataBasis, 'legacy');
  const full = report({ packages, packageCount: 350 });
  assert.equal(full.packages.length, 350);
  assert.equal(full.partial, false);
});

test('installed package lists retain entries past 3000 and show precise reasons for unverifiable checks', () => {
  const inventory = Array.from({ length: 3600 }, (_, n) => ['pkg' + n + ':amd64', '1.' + n]);
  const all = report({ inventory, installedCount: inventory.length });
  assert.equal(all.verified, true);
  assert.deepEqual(all.inventory, inventory);
  const partial = report({
    inventory,
    installedCount: inventory.length,
    issues: [
      ['pkg2200:amd64', 'version'],
      ['pkg12:amd64', 'lookup'],
      ['', 'bindings'],
      ['unsafe detail', 'version'],
    ],
    issueCount: 6,
  });
  assert.equal(partial.verified, false);
  assert.equal(partial.inventory.length, 3600);
  assert.match(partial.issues[0], /pkg2200:amd64.*dpkg and APT/);
  assert.match(partial.issues[1], /pkg12:amd64.*match/);
  assert.match(partial.issues[2], /python3-apt/);
  assert.match(partial.issues[3], /^3 more/);
  assert.doesNotMatch(JSON.stringify(partial.issues), /unsafe detail/);
  assert.throws(() => report({ inventory, installedCount: inventory.length + 1 }), { status: 502 });
});
