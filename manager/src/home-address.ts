import { isIP } from 'node:net';

/** How often Manager tells the server its home address. The server forgets one after an hour. */
export const HOME_ADDRESS_REPORT_MS = 5 * 60_000;

const PRIVATE_IPV4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
// Docker Desktop's VM subnet: the home network never reaches it (the server refuses it too).
const DOCKER_DESKTOP_VM = /^192\.168\.65\./;
export const homeIpv4 = (address: string | null | undefined): address is string =>
  !!address && isIP(address) === 4 && PRIVATE_IPV4.test(address) && !DOCKER_DESKTOP_VM.test(address);

export type HostNetwork = { route: string | null; addresses: string[] };

/** Runs in the LAN discovery companion, which is on the host network. UDP connect picks a route without sending. */
export const HOST_NETWORK_SCRIPT = String.raw`
const addresses = Object.values(require('node:os').networkInterfaces()).flat().filter((a) => a.family === 'IPv4').map((a) => a.address);
const socket = require('node:dgram').createSocket('udp4');
const done = (route) => { process.stdout.write(JSON.stringify({ route, addresses })); socket.close(); };
socket.once('error', () => done(null));
socket.connect(9, '192.0.2.1', () => done(socket.address().address));
`;

/** Runs in the server container: the server takes this report only from its own host, over loopback. */
export const REPORT_SCRIPT = String.raw`
fetch('http://127.0.0.1:2283/api/server/ping', { headers: { 'x-frameleaf-home-address': process.argv[1] } })
  .then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
`;

/**
 * The address home devices reach this server at: the one Frameleaf is published on; else the host's default
 * route (what the companion reports as well); else, when that is a VPN, the address the administrator opened
 * Manager at, if it is this host's and not a proxy's. Null when it is published on this machine only.
 */
export function homeAddressOf(bind: string, host: HostNetwork | null, opened?: string | null): string | null {
  const published = bind.replace(/^::ffff:(?=\d+\.)/, '');
  if (published !== '0.0.0.0' && published !== '::') return homeIpv4(published) ? published : null;
  if (homeIpv4(host?.route)) return host.route;
  return homeIpv4(opened) && host?.addresses.includes(opened) ? opened : null;
}
