import { isIP } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import type { ConfigRepository } from 'src/repositories/config.repository.js';
import type { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { FRAMELEAF_HOME_ADDRESS_KEY, type FrameleafHomeAddress, type FrameleafRemoteConnection } from 'src/types.js';
import { detectHostAddresses } from 'src/utils/frameleaf-remote-access.js';

/**
 * FL-229 (NAPI-005): a plain-HTTP `local` candidate per LAN address, on this server's own bind port -
 * the fallback an app can still try when nothing better (a cloud-issued wildcard certificate, an edge
 * worker's own report) is available. Not verified, no TLS: this server makes no promise about what,
 * if anything, terminates TLS in front of it when it is not enrolled with Frameleaf Cloud.
 *
 * Addresses come from `detectHostAddresses` (frameleaf-remote-access.ts) - the same LAN-address
 * detection the edge worker uses for its own (HTTPS, verified) candidates - so container/virtual-
 * interface filtering and the `FRAMELEAF_LOCAL_URL` override only need to be right in one place.
 */
export const localConnectionCandidates = (options: {
  port: number;
  addresses: string[];
  /** `FRAMELEAF_LOCAL_URL`: the operator's own address for this server on the home network. */
  localUrl?: string | null;
}): FrameleafRemoteConnection[] =>
  options.addresses.map((address) => {
    const { protocol, port } = localAddressFor(address, options);
    return {
      kind: 'local',
      uri: `${protocol}://${address}:${port}`,
      protocol,
      address,
      port,
      local: true,
      relay: false,
      ipv6: false,
      custom: false,
      dnsRebindingProtection: false,
      httpsRequired: protocol === 'https',
      verified: false,
    };
  });

/**
 * The scheme and port an app reaches `address` on. When `FRAMELEAF_LOCAL_URL` names that address, its
 * scheme and port win over the process's bind port: in a container with a port mapping (host 2290 to
 * container 2283) only the operator's URL names a port that answers on the network.
 */
export const localAddressFor = (
  address: string,
  options: { port: number; localUrl?: string | null },
): { protocol: 'http' | 'https'; port: number } => {
  if (options.localUrl) {
    const url = new URL(options.localUrl);
    if (url.hostname === address) {
      const protocol = url.protocol === 'https:' ? 'https' : 'http';
      return { protocol, port: url.port ? Number(url.port) : protocol === 'https' ? 443 : 80 };
    }
  }
  return { protocol: 'http', port: options.port };
};

/**
 * FL-2187: the header the LAN discovery sidecar (`bin/frameleaf-lan-discovery.mjs`, on the host network) sends on
 * `GET /server/ping`: `http://<the host's LAN IPv4>:<the published port>`. A server in a container sees only its
 * bridge, so this is how it learns the address the home network reaches it on without `FRAMELEAF_LOCAL_URL`.
 */
export const HOME_ADDRESS_HEADER = 'x-frameleaf-home-address';
/** The sidecar reports every 30 s; the address is saved again only when it changes or after this long. */
export const HOME_ADDRESS_SAVE_MS = 10 * 60_000;
/** A reported address older than this (the sidecar was removed) is no longer published. */
export const HOME_ADDRESS_FRESH_MS = 60 * 60_000;

const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'];
const PRIVATE_IPV4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
// ponytail: Docker Desktop's VM subnet; its host network is the VM, which the home network never reaches
const DOCKER_DESKTOP_VM = /^192\.168\.65\./;

/**
 * The home address a `/server/ping` reports, or null. Only the sidecar's own request counts: it fetches
 * `http://127.0.0.1:<port>` from the host, so it reaches the container from the bridge gateway (or loopback) with a
 * loopback `Host` and no proxy headers. Anything else (a reverse proxy passing a visitor's header on) is ignored. The
 * address must be a plain-HTTP private IPv4 address with a port, as the cloud passes home entries on to the apps.
 */
export const reportedHomeAddress = (request: {
  headers: IncomingHttpHeaders;
  peer: string | undefined;
  gateways: () => string[];
}): string | null => {
  const value = request.headers[HOME_ADDRESS_HEADER];
  if (typeof value !== 'string' || FORWARDING_HEADERS.some((name) => name in request.headers)) {
    return null;
  }
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(request.headers.host ?? '')) {
    return null;
  }
  const peer = (request.peer ?? '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (!/^127\./.test(peer) && peer !== '::1' && !request.gateways().includes(peer)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const plain = url.protocol === 'http:' && !url.username && !url.password && url.pathname === '/' && !url.search;
  if (!plain || !url.port || url.hash || isIP(url.hostname) !== 4) {
    return null;
  }
  return PRIVATE_IPV4.test(url.hostname) && !DOCKER_DESKTOP_VM.test(url.hostname) ? url.origin : null;
};

/**
 * FL-229/FL-218/FL-2187: the plain-HTTP home-network candidates this server publishes: one per LAN address it can
 * see (bare metal); else `FRAMELEAF_LOCAL_URL`'s address (also a name, such as `nas.local`); else, in a container,
 * the address the LAN discovery sidecar reported while it is fresh. Empty when none is known.
 */
export const homeConnectionCandidates = async (deps: {
  configRepository: ConfigRepository;
  systemMetadataRepository: SystemMetadataRepository;
}): Promise<FrameleafRemoteConnection[]> => {
  const { port, frameleafCloud } = deps.configRepository.getEnv();
  const { lanAddresses } = detectHostAddresses(frameleafCloud.localUrl);
  let fallback = frameleafCloud.localUrl;
  if (lanAddresses.length === 0 && !fallback) {
    const reported = (await deps.systemMetadataRepository.get(
      FRAMELEAF_HOME_ADDRESS_KEY,
    )) as FrameleafHomeAddress | null;
    const fresh = reported && Date.now() - Date.parse(reported.updatedAt) < HOME_ADDRESS_FRESH_MS;
    fallback = fresh ? reported.url : null;
  }
  const addresses = lanAddresses.length > 0 ? lanAddresses : fallback ? [new URL(fallback).hostname] : [];
  return localConnectionCandidates({ port, addresses, localUrl: fallback });
};
