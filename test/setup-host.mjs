import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

test('Native host map setup, permissions, consent and rollback', () => {
  const result = spawnSync('python3', ['-ISB', fileURLToPath(new URL('./setup-host.py', import.meta.url))], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr + result.stdout);
});
