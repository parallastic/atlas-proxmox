import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Use a fresh, standard OpenSSH key per local test endpoint. The ssh2 helper
// intermittently produced a key its mock server could not parse on Node 24.
export function testHostKey() {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-test-host-'));
  try {
    const file = join(dir, 'host');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'atlas-test', '-f', file]);
    return { private: readFileSync(file), public: readFileSync(file + '.pub', 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
