#!/usr/bin/env bash
# Run from a trusted checkout with Node 24, Python 3, Git and OpenSSL.
set -euo pipefail
cd "$(dirname "$0")/.."
node --input-type=module <<'CHECK'
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const { version } = JSON.parse(readFileSync('package.json'));
const lock = JSON.parse(readFileSync('package-lock.json'));
assert.match(version, /^\d+\.\d+\.\d+$/);
assert.equal(lock.version, version);
assert.equal(lock.packages[''].version, version);
console.log('Testing Atlas',version);
CHECK
for file in ./*.sh scripts/*.sh; do bash -n "$file"; done
(cd ui && npm run check)
node --test --test-concurrency=3 test/*.mjs ui/*.test.mjs
python3 -IB test/release-helper.py
python3 -IB test/setup-host.py
node qa/smoke.mjs
