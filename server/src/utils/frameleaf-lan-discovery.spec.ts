import type { ConfigRepository } from 'src/repositories/config.repository.js';
import type { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { SystemMetadataKey } from 'src/enum.js';
import {
  HOME_ADDRESS_FRESH_MS,
  homeConnectionCandidates,
  localConnectionCandidates,
  reportedHomeAddress,
} from 'src/utils/frameleaf-lan-discovery.js';
import { detectHostAddresses } from 'src/utils/frameleaf-remote-access.js';

vi.mock('src/utils/frameleaf-remote-access.js', () => ({ detectHostAddresses: vi.fn() }));

describe('localConnectionCandidates', () => {
  it('builds one unverified, plain-HTTP local candidate per address, on this server’s own port', () => {
    const candidates = localConnectionCandidates({ port: 2283, addresses: ['192.168.1.10', '10.0.0.5'] });
    expect(candidates).toEqual([
      {
        kind: 'local',
        uri: 'http://192.168.1.10:2283',
        protocol: 'http',
        address: '192.168.1.10',
        port: 2283,
        local: true,
        relay: false,
        ipv6: false,
        custom: false,
        dnsRebindingProtection: false,
        httpsRequired: false,
        verified: false,
      },
      {
        kind: 'local',
        uri: 'http://10.0.0.5:2283',
        protocol: 'http',
        address: '10.0.0.5',
        port: 2283,
        local: true,
        relay: false,
        ipv6: false,
        custom: false,
        dnsRebindingProtection: false,
        httpsRequired: false,
        verified: false,
      },
    ]);
  });

  it('uses FRAMELEAF_LOCAL_URL’s scheme and port for the address it names (FL-218)', () => {
    const [mapped, other] = localConnectionCandidates({
      port: 2283,
      addresses: ['192.168.1.10', '10.0.0.5'],
      localUrl: 'http://192.168.1.10:2290',
    });
    expect(mapped).toMatchObject({ uri: 'http://192.168.1.10:2290', port: 2290, protocol: 'http' });
    expect(other).toMatchObject({ uri: 'http://10.0.0.5:2283', port: 2283 });

    const [secure] = localConnectionCandidates({
      port: 2283,
      addresses: ['192.168.1.10'],
      localUrl: 'https://192.168.1.10',
    });
    expect(secure).toMatchObject({
      uri: 'https://192.168.1.10:443',
      protocol: 'https',
      port: 443,
      httpsRequired: true,
    });
  });

  it('returns nothing when there are no addresses to advertise', () => {
    expect(localConnectionCandidates({ port: 2283, addresses: [] })).toEqual([]);
  });
});

describe('reportedHomeAddress (FL-2187)', () => {
  const sidecar = {
    headers: { host: '127.0.0.1:2290', 'x-frameleaf-home-address': 'http://192.168.1.20:2290' },
    peer: '172.18.0.1',
    gateways: () => ['172.18.0.1'],
  };

  it('takes the address the sidecar reports from the bridge gateway or loopback', () => {
    expect(reportedHomeAddress(sidecar)).toBe('http://192.168.1.20:2290');
    expect(reportedHomeAddress({ ...sidecar, peer: '::ffff:127.0.0.1', gateways: () => [] })).toBe(
      'http://192.168.1.20:2290',
    );
  });

  it('ignores the header from anyone but the sidecar', () => {
    // a visitor on the network, or one a reverse proxy passed on
    expect(reportedHomeAddress({ ...sidecar, peer: '192.168.1.50' })).toBeNull();
    expect(
      reportedHomeAddress({ ...sidecar, headers: { ...sidecar.headers, 'x-forwarded-for': '1.2.3.4' } }),
    ).toBeNull();
    expect(reportedHomeAddress({ ...sidecar, headers: { ...sidecar.headers, host: 'photos.example.com' } })).toBeNull();
    expect(reportedHomeAddress({ ...sidecar, headers: { host: '127.0.0.1:2290' } })).toBeNull();
  });

  it('accepts only a plain-HTTP private IPv4 address with a port', () => {
    for (const value of [
      'https://192.168.1.20:2290',
      'http://192.168.1.20',
      'http://8.8.8.8:2283',
      'http://nas.local:2283',
      'http://user:pw@192.168.1.20:2283',
      'http://192.168.1.20:2283/path',
      'http://192.168.65.3:2283',
      'not a url',
    ]) {
      expect(
        reportedHomeAddress({ ...sidecar, headers: { ...sidecar.headers, 'x-frameleaf-home-address': value } }),
      ).toBeNull();
    }
    expect(
      reportedHomeAddress({
        ...sidecar,
        headers: { ...sidecar.headers, 'x-frameleaf-home-address': 'http://10.0.0.5:2283' },
      }),
    ).toBe('http://10.0.0.5:2283');
  });
});

describe('homeConnectionCandidates (FL-2187)', () => {
  const setup = (input: {
    lan?: string[];
    localUrl?: string | null;
    reported?: { url: string; updatedAt: string };
  }) => {
    vi.mocked(detectHostAddresses).mockReturnValue({ lanAddresses: input.lan ?? [], ipv6Addresses: [] });
    const get = vi.fn().mockResolvedValue(input.reported ?? null);
    const deps = {
      configRepository: {
        getEnv: () => ({ port: 2283, frameleafCloud: { localUrl: input.localUrl ?? null } }),
      } as unknown as ConfigRepository,
      systemMetadataRepository: { get } as unknown as SystemMetadataRepository,
    };
    return { uris: async () => (await homeConnectionCandidates(deps)).map(({ uri }) => uri), get };
  };
  const now = new Date().toISOString();

  it('publishes the visible LAN addresses on bare metal', async () => {
    await expect(setup({ lan: ['192.168.1.10'] }).uris()).resolves.toEqual(['http://192.168.1.10:2283']);
  });

  it('publishes the sidecar’s address in a container', async () => {
    const { uris, get } = setup({ reported: { url: 'http://192.168.1.20:2290', updatedAt: now } });
    await expect(uris()).resolves.toEqual(['http://192.168.1.20:2290']);
    expect(get).toHaveBeenCalledWith(SystemMetadataKey.FrameleafHomeAddress);
  });

  it('stops publishing a reported address once the sidecar has gone quiet', async () => {
    const updatedAt = new Date(Date.now() - HOME_ADDRESS_FRESH_MS - 1000).toISOString();
    await expect(setup({ reported: { url: 'http://192.168.1.20:2290', updatedAt } }).uris()).resolves.toEqual([]);
  });

  it('lets FRAMELEAF_LOCAL_URL win, a name included', async () => {
    const reported = { url: 'http://192.168.1.20:2290', updatedAt: now };
    await expect(setup({ localUrl: 'http://nas.local:2290', reported }).uris()).resolves.toEqual([
      'http://nas.local:2290',
    ]);
  });

  it('publishes nothing when no address is known', async () => {
    await expect(setup({}).uris()).resolves.toEqual([]);
  });
});
