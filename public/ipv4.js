// Keep these checks independent of the DOM so the wizard and API agree.
export function ipv4(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('.');
  return parts.length === 4 && parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && +p <= 255);
}
export const numeric = (ip) => ip.split('.').reduce((n, b) => n * 256 + Number(b), 0);

export function assignable(ip) {
  return ipv4(ip) && !/^(?:0[.]|127[.]|169[.]254[.]|22[4-9][.]|23\d[.]|24\d[.]|25\d[.])/.test(ip);
}

// Called after the container's static address and prefix have been validated.
export function dnsIssue(dns, cidr) {
  if (dns === '' || dns === undefined) return '';
  if (!ipv4(dns)) return 'Enter one IPv4 DNS server address or leave it empty.';
  if (!assignable(dns)) return 'Use a reachable IPv4 DNS server outside reserved, loopback and link-local ranges.';
  const [ip, prefix] = cidr.split('/');
  if (dns === ip) return 'Choose an IPv4 DNS server different from the container’s own address.';
  // Point-to-point /31 and host /32 routes have no reserved broadcast address.
  if (+prefix <= 30) {
    const size = 2 ** (32 - Number(prefix));
    const network = Math.floor(numeric(ip) / size) * size;
    const resolver = numeric(dns);
    if (resolver === network || resolver === network + size - 1)
      return 'The subnet and broadcast addresses cannot be used as an IPv4 DNS server.';
  }
  return '';
}
