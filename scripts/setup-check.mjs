// Exercise the same Node runtime and trust roots that Atlas will use. A
// local curl check can succeed when only the OS trusts a private issuer.
import { readFileSync } from 'node:fs';
import { get } from 'node:https';

const [endpoint, cert] = process.argv.slice(2);
async function check() {
  const origin = new URL(endpoint);
  if (origin.protocol !== 'https:' || origin.origin !== endpoint) throw Error();
  const ca = cert ? readFileSync(cert) : undefined;
  const signal = AbortSignal.timeout(10_000);
  const response = await new Promise((resolve, reject) => {
    get(new URL('/api2/json/version', origin), {
      ca, signal, agent: false, rejectUnauthorized: true,
    }, resolve).once('error', reject);
  });
  if (response.statusCode === 401) {
    response.destroy();
    if (/^pve-api-daemon\//i.test(response.headers.server) ||
        /^PVE/i.test(response.headers['www-authenticate']) || /^No ticket/i.test(response.statusMessage)) return;
    throw Error();
  }
  if (response.statusCode !== 200) {
    response.destroy();
    throw Error();
  }
  let body = '';
  for await (const chunk of response.setEncoding('utf8')) {
    body += chunk;
    if (body.length > 32768) throw Error();
  }
  const version = JSON.parse(body)?.data?.version;
  if (typeof version !== 'string' || !/^\d/.test(version)) throw Error();
}

try {
  await check();
  console.log('  Atlas    Proxmox HTTPS verified with the Atlas Node runtime.');
} catch (error) {
  const problem = {
    ERR_TLS_CERT_ALTNAME_INVALID: 'Use a DNS name or IP listed on the Proxmox certificate.',
    CERT_HAS_EXPIRED: 'Check the certificate expiration and system clock.',
    ENOTFOUND: 'Make the Proxmox certificate name resolve to its LAN address in this container.',
    ECONNREFUSED: 'Check the Proxmox address and HTTPS port, normally 8006.',
    ETIMEDOUT: 'Check routing and access to the Proxmox HTTPS port.',
    ABORT_ERR: 'The Proxmox API did not respond in time.',
  };
  console.error('Atlas could not verify the Proxmox API with Node.',
    Object.hasOwn(problem, error.code) ? problem[error.code] :
      'Check the API URL and use the issuing CA file if Node does not trust the certificate.');
  process.exitCode = 1;
}
