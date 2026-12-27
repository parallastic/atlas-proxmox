import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

// Exercise only the menus. The native install and service hooks never run.
function menu(answers, existing = false) {
  const script = `
    exec 3>&1 >&2
    source scripts/setup-ui.sh
    fail() { echo "$*" >&2; exit 1; }
    if [[ $1 == existing ]]; then
      atlas_existing_features
    else
      steps=4 bind=127.0.0.1 listen=8787 prepare=no runtime=native
      public=https://atlas.invalid pve=https://pve.invalid:8006
      atlas_defaults
      atlas_review
      for i in "\${!atlas_keys[@]}"; do
        if [[ \${atlas_flags[i]} == 1 ]]; then echo "\${atlas_keys[i]}=1" >&3; fi
      done
    fi
  `;
  const result = spawnSync('/bin/bash', ['-euc', script, 'menu', existing ? 'existing' : 'fresh'], {
    cwd: new URL('../', import.meta.url), env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    input: answers.join('\n') + '\n', encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return { flags: result.stdout.split('\n').filter(Boolean), output: result.stderr };
}

const defaults = ['ENABLE_CONSOLE=1', 'ENABLE_NODE_SHELL=1'];
const management = ['ENABLE_POWER=1', 'ENABLE_MACHINE_SETTINGS=1', 'ENABLE_MACHINE_CREATE=1'];

test('Admin controls is an editable opt-in without changing separate privileged controls', () => {
  const { flags, output } = menu(['A', 'a', '']);
  assert.match(output, /\[A\] +Admin controls/);
  assert.match(output, /Network or firewall changes can block access/);
  assert.deepEqual(flags, [
    ...defaults, 'ENABLE_POWER=1', 'ENABLE_SNAPSHOT=1', 'ENABLE_BACKUP=1', 'ENABLE_MACHINE_SETTINGS=1',
    'ENABLE_UPLOAD=1', 'ENABLE_NETWORK_ADMIN=1', 'ENABLE_FIREWALL_ADMIN=1', 'ENABLE_SERVICE_ADMIN=1',
    'ENABLE_MACHINE_CREATE=1',
  ]);
  assert.deepEqual(menu(['A', 'f', '4', '10,12', '', '']).flags,
    flags.filter(k => !k.includes('ADMIN')));
  assert.deepEqual(menu(['A', 'Q']).flags, []);
});

test('Manage machines is opt-in, idempotent and editable with the existing shortcuts and menu', () => {
  const initial = menu(['']);
  assert.deepEqual(initial.flags, defaults);
  assert.match(initial.output, /\[M\] +Manage machines +Enable power, settings and VM\/LXC creation/);
  assert.deepEqual(menu(['M', 'm', '']).flags, [...defaults, ...management]);
  assert.deepEqual(menu(['M', 'p', 'F', '4', '6,14', '', '1']).flags, [...defaults, 'ENABLE_FIREWALL_ADMIN=1']);
});

test('one or many numbers can be toggled in any order with spaces, commas or both', () => {
  for (const line of ['3 6 14', '14,6,3', '  6, 3\t14  ']) {
    assert.deepEqual(menu(['4', line, '', '']).flags, [...defaults, ...management]);
  }
  assert.deepEqual(menu(['4', '3,6', '6', '', '1']).flags, [...defaults, 'ENABLE_POWER=1']);
});

test('malformed, duplicate or locked choices reject the entire line before consent', () => {
  const invalid = ['3,', '3,,6', '3, ,6', ',3', '3 0', '3 foo', '3 3', '3 16', '3 17 18'];
  const { flags, output } = menu(['4', '5', ...invalid, '', '1']);
  assert.deepEqual(flags, [...defaults, 'ENABLE_BACKUP=1']);
  assert.equal(output.match(/No changes made/g).length, invalid.length);
  assert.doesNotMatch(output, /Privileged VM file access/);
  assert.match(output, /Node reboot stays off during installation/);
});

test('VM file privileges require consent for the entire line', () => {
  assert.deepEqual(menu(['4', '3 17', '', '', '1']).flags, defaults);
  assert.deepEqual(menu(['4', '17,3', 'yes', '', '1']).flags, [...defaults, 'ENABLE_POWER=1', 'ENABLE_VM_EXPLORER=1']);
});

test('shell dependencies use the final console state, regardless of choice order', () => {
  assert.deepEqual(menu(['4', '1', '3,2', '', '1']).flags, []);
  assert.deepEqual(menu(['4', '1', '13 2 1', '', '1']).flags, [...defaults, 'ENABLE_EXTRA_SHELLS=1']);
});

test('existing installs return only the proposed edits to the native confirmation step', () => {
  assert.deepEqual(menu(['3,6 14', ''], true).flags, management);
  assert.deepEqual(menu(['3,16', ''], true).flags, ['ENABLE_POWER=1', 'ENABLE_NODE_RESTART=1']);
  assert.deepEqual(menu(['3,6 14', 'Q'], true).flags, []);
});
