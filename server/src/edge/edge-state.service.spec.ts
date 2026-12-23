import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FrameleafLicense, FrameleafLicenseClaims, FrameleafRemoteAccess } from 'src/types.js';
import { EdgeCertificateRepository } from 'src/edge/edge-certificate.repository.js';
import { EdgeDirectService } from 'src/edge/edge-direct.service.js';
import { EdgePortMappingService } from 'src/edge/edge-port-mapping.service.js';
import { EdgeProxyService } from 'src/edge/edge-proxy.service.js';
import { EdgeRelayService } from 'src/edge/edge-relay.service.js';
import { EdgeStateService, carrierGradeNat } from 'src/edge/edge-state.service.js';
import { DatabaseLock, SystemMetadataKey, UserMetadataKey } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { FrameleafCloudError } from 'src/utils/frameleaf-cloud.js';
import { NOTIFICATION_CATALOGS, type NotificationCatalogs } from 'src/utils/notification-locale.js';
import { cloudContractFixture } from 'test/fixtures/frameleaf-cloud-contracts.js';
import localeFixtures from 'test/fixtures/system-notification-locale.json' with { type: 'json' };
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, automock, getMocks } from 'test/utils.js';

const CLOUD = 'https://frameleaf.cloud.test';
const API = 'https://api.frameleaf.cloud.test';
const INSTANCE_ID = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e53';
const SECRET = 'edge-secret-0123456789abcdef';
const HOUR = 60 * 60 * 1000;

/** Test-only self-signed certificates and keys (openssl, P-256), never used anywhere else. */
const FIXTURES = join(import.meta.dirname, '../../test/fixtures/frameleaf-edge');
const fixture = (name: string) => readFile(join(FIXTURES, name), 'utf8');

const license = (entitlements: string[], now: number): FrameleafLicense => {
  const iat = Math.floor(now / 1000);
  const claims: FrameleafLicenseClaims = {
    iss: 'https://id.cloud.test',
    aud: 'frameleaf-server',
    sub: 'account-1',
    iid: INSTANCE_ID,
    ent: entitlements,
    lic_exp: iat + 30 * 86_400,
    iat,
    exp: iat + 7 * 86_400,
  } as FrameleafLicenseClaims;
  return {
    certificate: 'x.y.z',
    kind: 'plan',
    source: 'account',
    kid: 'kid-1',
    claims,
    verifiedAt: new Date(now).toISOString(),
  };
};

describe(EdgeStateService.name, () => {
  let sut: EdgeStateService;
  let mocks: ServiceMocks;
  let metadata: Map<string, unknown>;
  let identityDir: string;
  let certificates: EdgeCertificateRepository;
  let direct: { listening: boolean; configure: any; start: any; stop: any };
  let proxy: { destroy: any; configureRecovery: any; configureNames: any };
  let relay: { configure: any; ensure: any; stop: any; status: any; state: Record<string, unknown> };
  let portMapping: { keep: any; release: any; result: Record<string, unknown> };
  let wanProbe: Record<string, unknown>;
  let env: { url: string | null; secret: string | null };
  let calls: Array<{ method: string; url: string; body: unknown; dpop?: { accessToken?: string } }>;
  /** FL-2371: what the stand-in Frameleaf Cloud answers `POST /v1/local/enroll` with (a value, or an error to throw). */
  let localEnroll: unknown;
  let lockHeld: boolean;
  let wildcard: { certificate: string; key: string };
  let custom: { certificate: string; key: string };
  // The wildcard fixture becomes valid on September 27; recovery checks notBefore as well as expiry.
  const now = Date.UTC(2026, 8, 28, 12);

  const remoteState = () => metadata.get(SystemMetadataKey.FrameleafRemoteAccess) as FrameleafRemoteAccess | undefined;

  /** `localHttps` is on unless a case turns it off, as on a real server (FL-2371). */
  const setSettings = (remoteAccess: Record<string, unknown>, localHttps = true) =>
    metadata.set(SystemMetadataKey.SystemConfig, {
      frameleafCloud: { remoteAccess, localHttps: { enabled: localHttps } },
    });

  beforeEach(async () => {
    mocks = getMocks();
    metadata = new Map();
    calls = [];
    const remoteEnroll = cloudContractFixture('remote/enroll-response.json');
    localEnroll = {
      label: remoteEnroll.label,
      domain: remoteEnroll.domain,
      status: 'enrolled',
      names: { lanPattern: remoteEnroll.names.lanPattern },
      caa: { ...remoteEnroll.caa, accountUri: null },
      certProfile: 'tlsserver',
      renewBeforeDays: 25,
    };
    env = { url: CLOUD, secret: SECRET };
    identityDir = await mkdtemp(join(tmpdir(), 'frameleaf-edge-state-'));
    wildcard = { certificate: await fixture('wildcard.cert.pem'), key: await fixture('wildcard.key.pem') };
    custom = { certificate: await fixture('custom.cert.pem'), key: await fixture('custom.key.pem') };

    mocks.config.getEnv.mockImplementation(() =>
      mockEnvData({
        frameleafCloud: {
          url: env.url,
          pushUrl: null,
          identityDir,
          linkToken: null,
          edge: { port: 2443, bind: '0.0.0.0', secret: env.secret, acmeDirectoryUrl: 'https://acme.test/directory' },
          localUrl: 'http://192.168.1.10:2283',
          trustedLanCidrs: [],
          licenseExtraJwksFile: null,
        },
      }),
    );
    mocks.systemMetadata.get.mockImplementation((key) => Promise.resolve((metadata.get(key) ?? null) as never));
    mocks.systemMetadata.set.mockImplementation((key, value) => {
      metadata.set(key, value);
      return Promise.resolve();
    });
    lockHeld = true;
    mocks.database.holdLock.mockImplementation(() =>
      Promise.resolve({
        backendPid: 123,
        verify: () => Promise.resolve(lockHeld),
        release: vi.fn(() => Promise.resolve()),
      }),
    );
    mocks.instanceIdentity.loadOrCreate.mockResolvedValue({ instanceId: INSTANCE_ID, kid: 'kid-1' } as never);
    mocks.instanceIdentity.currentSigner.mockReturnValue({ kid: 'kid-1' } as never);
    mocks.frameleafCloud.discovery.mockResolvedValue({
      version: 1,
      validFor: 3600,
      issuer: 'https://id.frameleaf.cloud.test',
      api: API,
      ml: {},
    });
    mocks.frameleafCloud.accessToken.mockResolvedValue({ accessToken: 'token', signer: { kid: 'kid-1' } } as never);
    mocks.frameleafCloud.requestJson.mockImplementation((schema: any, request: any) => {
      calls.push({ method: request.method, url: request.url, body: request.body, dpop: request.dpop });
      // FL-2371: the home-network routes, as the contract gives them
      if (request.url === `${API}/v1/local/enroll`) {
        return localEnroll instanceof Error ? Promise.reject(localEnroll) : Promise.resolve(schema.parse(localEnroll));
      }
      if (request.url === `${API}/v1/local/dns/txt` && request.method === 'PUT') {
        return Promise.resolve(schema.parse(cloudContractFixture('remote/dns-txt-put-response.json')));
      }
      if (request.url === `${API}/v1/remote/enroll`) {
        return Promise.resolve(schema.parse(cloudContractFixture('remote/enroll-response.json')));
      }
      if (request.url === `${API}/v1/remote/dns/txt` && request.method === 'PUT') {
        return Promise.resolve(schema.parse(cloudContractFixture('remote/dns-txt-put-response.json')));
      }
      if (request.url === `${API}/v1/remote/wan-probe`) {
        return Promise.resolve(schema.parse(wanProbe));
      }
      return Promise.resolve({});
    });
    mocks.user.getAdmins.mockResolvedValue([{ id: 'admin-1' }] as never);
    mocks.notification.findRecentByDedupeKey.mockResolvedValue(false as never);
    mocks.notification.create.mockResolvedValue({} as never);

    metadata.set(SystemMetadataKey.FrameleafCloudLink, { status: 'linked', cloudUrl: CLOUD, instanceId: INSTANCE_ID });
    metadata.set(SystemMetadataKey.FrameleafLicense, { key: null, plan: license(['CLOUD', 'REMOTE_ACCESS'], now) });
    setSettings({ enabled: true });

    const logger = automock(LoggingRepository, { args: [undefined, { getEnv: () => ({}) }], strict: false });
    certificates = new EdgeCertificateRepository(logger);
    direct = {
      listening: false,
      configure: vi.fn(),
      start: vi.fn(() => {
        direct.listening = true;
        return Promise.resolve();
      }),
      stop: vi.fn(() => {
        direct.listening = false;
        return Promise.resolve();
      }),
    };
    proxy = { destroy: vi.fn(), configureRecovery: vi.fn(), configureNames: vi.fn() };
    relay = {
      state: { connected: false },
      configure: vi.fn(),
      ensure: vi.fn(() => Promise.resolve()),
      stop: vi.fn(() => Promise.resolve()),
      status: vi.fn(() => relay.state),
    };
    wanProbe = cloudContractFixture('remote/wan-probe-response.json');
    portMapping = {
      result: {
        method: 'upnp',
        externalPort: 2443,
        externalIp: '203.0.113.7',
        leaseUntil: null,
        error: null,
        noGateway: false,
      },
      keep: vi.fn(() => Promise.resolve(portMapping.result)),
      release: vi.fn(() => Promise.resolve()),
    };
    sut = new EdgeStateService(
      logger,
      mocks.config as never,
      mocks.database as never,
      mocks.systemMetadata as never,
      mocks.instanceIdentity as never,
      mocks.frameleafCloud as never,
      mocks.forkSchema as never,
      mocks.user as never,
      mocks.notification as never,
      certificates,
      direct as unknown as EdgeDirectService,
      proxy as unknown as EdgeProxyService,
      relay as unknown as EdgeRelayService,
      portMapping as unknown as EdgePortMappingService,
    );
    sut.wait = () => Promise.resolve();
    sut.inContainer = () => true;
    sut.defaultInterfaces = () => [];
  });

  afterEach(async () => {
    await rm(identityDir, { recursive: true, force: true });
  });

  const issueWith = (pair: { certificate: string; key: string }) =>
    vi.spyOn(certificates, 'issue').mockImplementation(async (_dir, request) => {
      await request.onAccount?.('https://acme.test/acme/acct/2');
      await request.setChallenge('LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0');
      await request.removeChallenge('LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0');
      return { ...pair, accountUrl: 'https://acme.test/acme/acct/2' };
    });

  describe('idle', () => {
    it('makes no network call and serves nothing without a link, with the secure home address off', async () => {
      setSettings({ enabled: true }, false);
      metadata.delete(SystemMetadataKey.FrameleafCloudLink);
      await sut.tick(now);
      expect(mocks.frameleafCloud.discovery).not.toHaveBeenCalled();
      expect(mocks.frameleafCloud.requestJson).not.toHaveBeenCalled();
      expect(direct.start).not.toHaveBeenCalled();
      expect(remoteState()).toMatchObject({
        status: 'off',
        reason: 'Link this server to a Frameleaf account first.',
        candidates: [],
      });
    });

    it('makes no network call without a remote access entitlement, with the secure home address off', async () => {
      setSettings({ enabled: true }, false);
      metadata.set(SystemMetadataKey.FrameleafLicense, { key: null, plan: license(['CLOUD'], now) });
      await sut.tick(now);
      expect(mocks.frameleafCloud.requestJson).not.toHaveBeenCalled();
      expect(remoteState()).toMatchObject({ status: 'idle' });
    });

    it('makes no network call while remote access and the secure home address are off', async () => {
      setSettings({ enabled: false }, false);
      await sut.tick(now);
      expect(mocks.frameleafCloud.requestJson).not.toHaveBeenCalled();
      expect(remoteState()).toMatchObject({ status: 'off', reason: 'Remote access is off.' });
    });

    it('reads nothing until the migrations have run, waiting for a boot that is migrating', async () => {
      setSettings({ enabled: false }, false);
      mocks.database.isSchemaReady.mockResolvedValue(false);
      await sut.tick(now);
      expect(mocks.database.withLock).toHaveBeenCalledWith(DatabaseLock.Migrations, expect.any(Function));
      expect(mocks.systemMetadata.get).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
      expect(mocks.database.holdLock).not.toHaveBeenCalled();
      expect(mocks.frameleafCloud.requestJson).not.toHaveBeenCalled();

      mocks.database.isSchemaReady.mockResolvedValue(true);
      await sut.tick(now);
      expect(remoteState()).toMatchObject({ status: 'off', reason: 'Remote access is off.' });

      // once the schema is there it is not checked again
      mocks.database.withLock.mockClear();
      await sut.tick(now);
      expect(mocks.database.withLock).not.toHaveBeenCalledWith(DatabaseLock.Migrations, expect.any(Function));
    });

    it('leaves remote access to the edge worker that holds the lock', async () => {
      mocks.database.holdLock.mockResolvedValue(null);
      await sut.tick(now);
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
      expect(mocks.frameleafCloud.requestJson).not.toHaveBeenCalled();
    });
  });

  describe('serving', () => {
    it('switches a lapsed plan to recovery only with an existing enrollment, even with new backups disabled', async () => {
      issueWith(wildcard);
      await sut.tick(now);
      const enrollment = remoteState()!.names!;
      const key = { kty: 'OKP', crv: 'Ed25519', x: 'a'.repeat(43) };
      const partner = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e54';
      const pairId = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e55';
      const vaultId = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e56';
      const vault = {
        vaultId,
        sourceInstanceId: partner,
        destinationInstanceId: INSTANCE_ID,
        sourceKey: key,
        destinationKey: key,
        quotaBytes: 10 * 1024 ** 3,
        retention: { days: 30, monthly: 12 },
      };
      const pairing = {
        version: 1,
        pairId,
        state: 'active',
        readUntil: null,
        vaults: [
          vault,
          {
            ...vault,
            vaultId: '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e57',
            sourceInstanceId: INSTANCE_ID,
            destinationInstanceId: partner,
          },
        ],
      };
      await mkdir(join(identityDir, 'buddy'));
      await writeFile(
        join(identityDir, 'buddy', 'state.json'),
        JSON.stringify({ version: 1, settings: null, pairing }),
      );
      metadata.delete(SystemMetadataKey.FrameleafLicense);
      // with the secure home address switched off, recovery is all there is
      setSettings({ enabled: true }, false);
      calls.length = 0;
      direct.start.mockClear();
      relay.ensure.mockClear();
      await sut.tick(now + 10_000);
      expect(direct.stop).toHaveBeenCalled();
      expect(direct.start).not.toHaveBeenCalled();
      expect(calls.some(({ url }) => url.endsWith('/enroll'))).toBe(false);
      expect(relay.ensure).toHaveBeenCalledWith(
        expect.objectContaining({
          enrollment,
          recovery: { pairId, vaultId, sourceInstanceId: partner, readUntil: null },
        }),
        now + 10_000,
      );
      expect(proxy.configureRecovery).toHaveBeenLastCalledWith({
        pairId,
        vaultId,
        sourceInstanceId: partner,
        readUntil: null,
        host: `recovery.${enrollment.label}.${enrollment.domain}`,
      });
      expect(remoteState()).toMatchObject({
        status: 'idle',
        candidates: [],
        direct: { listening: false, mapping: null },
        localHttps: { status: 'off' },
      });

      // FL-2371: with the secure home address on, it is served beside the recovery tunnel, which is no wider
      setSettings({ enabled: true });
      relay.ensure.mockClear();
      direct.configure.mockClear();
      await sut.tick(now + 11_000);
      expect(direct.configure).toHaveBeenCalledTimes(1);
      expect(direct.configure).toHaveBeenLastCalledWith(
        expect.objectContaining({ homeOnly: true, allowWan: false, advertised: ['192.168.1.10'], enrollment }),
      );
      expect(direct.start).toHaveBeenCalled();
      expect(calls.some(({ url }) => url.endsWith('/enroll'))).toBe(false);
      expect(relay.ensure).toHaveBeenCalledWith(
        expect.objectContaining({ recovery: { pairId, vaultId, sourceInstanceId: partner, readUntil: null } }),
        now + 11_000,
      );
      expect(proxy.configureRecovery).toHaveBeenLastCalledWith({
        pairId,
        vaultId,
        sourceInstanceId: partner,
        readUntil: null,
        host: `recovery.${enrollment.label}.${enrollment.domain}`,
      });
      // nothing is opened on the router for it
      expect(portMapping.keep).not.toHaveBeenCalled();
      expect(remoteState()).toMatchObject({
        status: 'idle',
        reason: 'Buddy Backup recovery only. Ordinary remote access is unavailable.',
        candidates: [],
        direct: { listening: false, mapping: null },
        localHttps: {
          status: 'ready',
          suffix: `${enrollment.label}.${enrollment.domain}`,
          addresses: ['192.168.1.10'],
        },
      });
      // unchanged, it is not configured again
      await sut.tick(now + 12_000);
      expect(direct.configure).toHaveBeenCalledTimes(1);

      // A configured Buddy pair gets direct transport without ordinary remote access; a plan adds the relay.
      vi.stubEnv('FRAMELEAF_BUDDY_BACKUP', 'true');
      try {
        await writeFile(
          join(identityDir, 'buddy', 'state.json'),
          JSON.stringify({
            version: 1,
            pairing,
            settings: { directory: '/buddy', quotaBytes: 10 * 1024 ** 3, pausedReceiving: false },
          }),
        );
        metadata.set(SystemMetadataKey.FrameleafLicense, { key: null, plan: license(['CLOUD', 'REMOTE_ACCESS'], now) });
        setSettings({ enabled: false });
        relay.ensure.mockClear();
        await sut.tick(now + 15_000);
        expect(direct.configure).toHaveBeenLastCalledWith(expect.objectContaining({ allowWan: true }));
        expect(relay.ensure).toHaveBeenCalledWith(expect.objectContaining({ buddyOnly: true }), now + 15_000);
        // FL-2371: outside arrivals reach the Buddy vault only; home visitors keep ordinary service
        expect(proxy.configureRecovery).toHaveBeenLastCalledWith(
          expect.objectContaining({ backupEnabled: true, writeAllowed: true }),
          true,
          true,
        );
        expect(remoteState()!.localHttps).toMatchObject({ status: 'ready', addresses: ['192.168.1.10'] });

        // with the secure home address switched off, every arrival is restricted and none is reported
        setSettings({ enabled: false }, false);
        await sut.tick(now + 15_500);
        expect(proxy.configureRecovery).toHaveBeenLastCalledWith(
          expect.objectContaining({ backupEnabled: true, writeAllowed: true }),
          true,
          false,
        );
        expect(remoteState()!.localHttps).toMatchObject({ status: 'off', suffix: null });
        setSettings({ enabled: false });
        expect(remoteState()!.candidates.some((candidate) => candidate.kind === 'local')).toBe(true);
        expect(portMapping.keep).toHaveBeenCalled();

        // A Server licence without a plan keeps its own direct address (FL-437) but no relay. Cloud hands that
        // address to a Buddy partner only while the owner has a plan (FL-513); home-network entries otherwise.
        metadata.set(SystemMetadataKey.FrameleafLicense, {
          key: { ...license(['SUPPORTER_SERVER'], now), kind: 'server', source: 'key' } as FrameleafLicense,
          plan: null,
        });
        relay.ensure.mockClear();
        relay.stop.mockClear();
        await sut.tick(now + 16_000);
        expect(relay.stop).toHaveBeenCalled();
        expect(relay.ensure).not.toHaveBeenCalled();
        expect(direct.configure).toHaveBeenLastCalledWith(expect.objectContaining({ allowWan: true }));
        expect(proxy.configureRecovery).toHaveBeenLastCalledWith(
          expect.objectContaining({ backupEnabled: true }),
          true,
          true,
        );
        expect(remoteState()!.relay.needsPlan).toBe(true);

        vi.stubEnv('FRAMELEAF_BUDDY_BACKUP', 'false');
        await sut.tick(now + 17_000);
        expect(remoteState()).toMatchObject({ status: 'idle', candidates: [], direct: { listening: false } });
        metadata.delete(SystemMetadataKey.FrameleafLicense);
      } finally {
        vi.unstubAllEnvs();
      }

      // A block learned from durable state removes access on the next edge reconciliation.
      await writeFile(
        join(identityDir, 'buddy', 'state.json'),
        JSON.stringify({ version: 1, pairing: { ...pairing, state: 'blocked' } }),
      );
      relay.ensure.mockClear();
      proxy.configureRecovery.mockClear();
      direct.configure.mockClear();
      await sut.tick(now + 20_000);
      // every arrival is denied while the old listener and tunnel close; no recovery scope is left
      expect(proxy.configureRecovery).toHaveBeenCalledWith(null, true);
      expect(relay.ensure).not.toHaveBeenCalled();
      expect(relay.stop).toHaveBeenCalled();
      // FL-2371: what serves afterwards is the home-only listener, which never takes a remote arrival
      expect(proxy.configureRecovery).toHaveBeenLastCalledWith(null, false);
      expect(direct.configure).toHaveBeenCalledTimes(1);
      expect(direct.configure).toHaveBeenLastCalledWith(expect.objectContaining({ homeOnly: true, allowWan: false }));
    });

    it('enrols, issues the wildcard certificate through the TXT API, reports it and listens', async () => {
      const issue = issueWith(wildcard);
      await sut.tick(now);

      expect(issue).toHaveBeenCalledWith(
        identityDir,
        expect.objectContaining({
          directoryUrl: 'https://acme.test/directory',
          names: ['*.u225vlzhsdlhwh4l.frameleaf.net', 'u225vlzhsdlhwh4l.frameleaf.net'],
          profile: 'tlsserver',
        }),
      );
      expect(calls.map(({ method, url }) => `${method} ${url.replace(API, '')}`)).toEqual([
        'POST /v1/remote/enroll',
        'PUT /v1/remote/caa',
        'PUT /v1/remote/dns/txt',
        'DELETE /v1/remote/dns/txt',
        'POST /v1/remote/certs',
      ]);
      expect(calls[1].body).toEqual({ accountUri: 'https://acme.test/acme/acct/2' });
      expect(calls[2].body).toEqual({
        name: '_acme-challenge.u225vlzhsdlhwh4l',
        value: 'LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0',
      });
      expect(Object.keys(calls[4].body as object)).toEqual(['serial', 'issuer', 'notBefore', 'notAfter', 'names']);
      await expect(certificates.read(identityDir, 'wildcard')).resolves.toEqual(wildcard);
      expect(direct.configure).toHaveBeenCalledWith(expect.objectContaining({ allowWan: false }));
      expect(direct.start).toHaveBeenCalled();

      const state = remoteState()!;
      expect(state).toMatchObject({
        // FL-1769: relay only, so not reachable until the tunnel connects
        status: 'starting',
        names: { label: 'u225vlzhsdlhwh4l', domain: 'frameleaf.net' },
        certificate: { reported: true },
        direct: { listening: true, port: 2443 },
      });
      // the relay name is published only while the tunnel is READY
      expect(state.candidates.map((candidate) => candidate.uri)).toEqual([
        'https://192-168-1-10.u225vlzhsdlhwh4l.frameleaf.net:2443',
      ]);
      // no key or secret is ever part of the state
      expect(JSON.stringify(state)).not.toContain('PRIVATE KEY');
      expect(JSON.stringify(state)).not.toContain(SECRET);
    });

    describe('direct connect (FL-167)', () => {
      const WAN = 'https://203-0-113-7.u225vlzhsdlhwh4l.frameleaf.net:2443';
      const linkWith = (observedIp: string | null) =>
        metadata.set(SystemMetadataKey.FrameleafCloudLink, {
          status: 'linked',
          cloudUrl: CLOUD,
          instanceId: INSTANCE_ID,
          heartbeat: { failures: 0, observedIp },
        });
      const probes = () => calls.filter((call) => call.url === `${API}/v1/remote/wan-probe`);

      beforeEach(() => {
        issueWith(wildcard);
        linkWith('203.0.113.7');
        setSettings({ enabled: true, mode: 'relay-and-direct' });
      });

      it('has the router forward the direct port and publishes the WAN name only once the cloud reached it', async () => {
        await sut.tick(now);
        expect(portMapping.keep).toHaveBeenCalledWith({
          internalHost: '192.168.1.10',
          internalPort: 2443,
          externalPort: 2443,
          now,
        });
        expect(probes()).toEqual([expect.objectContaining({ method: 'POST', body: { port: 2443 } })]);
        const state = remoteState()!;
        expect(state.direct).toMatchObject({
          mapping: { externalPort: 2443, method: 'upnp' },
          externalIp: '203.0.113.7',
          cgnatSuspected: false,
          guidance: null,
          wan: { verified: true, uri: WAN },
        });
        expect(state.candidates.find((candidate) => candidate.kind === 'wan')).toMatchObject({
          uri: WAN,
          verified: true,
        });
      });

      it('publishes an unreached WAN name as unverified and asks again only after an hour', async () => {
        wanProbe = { verified: false, uri: null, reason: 'timeout' };
        await sut.tick(now);
        expect(remoteState()!.candidates.find((candidate) => candidate.kind === 'wan')).toMatchObject({
          uri: WAN,
          verified: false,
        });
        await sut.tick(now + 30 * 60 * 1000);
        expect(probes()).toHaveLength(1);
        await sut.tick(now + 61 * 60 * 1000);
        expect(probes()).toHaveLength(2);
      });

      it('suspects carrier-grade NAT when the router’s address is not the one the cloud sees, and uses the relay', async () => {
        linkWith('198.51.100.20');
        await sut.tick(now);
        expect(remoteState()!.direct.cgnatSuspected).toBe(true);
        expect(remoteState()!.candidates.some((candidate) => candidate.kind === 'wan')).toBe(false);
        expect(probes()).toHaveLength(0);
      });

      it('tells a container with bridge networking what to do when no router answers', async () => {
        portMapping.result = {
          ...portMapping.result,
          method: null,
          externalPort: null,
          externalIp: null,
          noGateway: true,
          error: 'No router answered UPnP or NAT-PMP.',
        };
        await sut.tick(now);
        expect(remoteState()!.direct).toMatchObject({
          mapping: null,
          guidance: 'bridge',
          mappingError: 'No router answered UPnP or NAT-PMP.',
        });
        expect(remoteState()!.candidates.some((candidate) => candidate.kind === 'wan')).toBe(false);
        // the relay is the baseline path and is untouched
        expect(relay.ensure).toHaveBeenCalled();
      });

      it('probes and publishes the port the router gave when it is not the one asked for', async () => {
        portMapping.result = { ...portMapping.result, method: 'nat-pmp', externalPort: 40_000 };
        wanProbe = { verified: true, uri: 'https://203-0-113-7.u225vlzhsdlhwh4l.frameleaf.net:40000', reason: null };
        await sut.tick(now);
        expect(probes()[0].body).toEqual({ port: 40_000 });
        expect(remoteState()!.candidates.find((candidate) => candidate.kind === 'wan')).toMatchObject({
          uri: 'https://203-0-113-7.u225vlzhsdlhwh4l.frameleaf.net:40000',
          verified: true,
        });
      });

      it('publishes the manual port without touching the router', async () => {
        setSettings({ enabled: true, mode: 'relay-and-direct', portMapping: false, directPort: 8443 });
        await sut.tick(now);
        expect(portMapping.keep).not.toHaveBeenCalled();
        expect(portMapping.release).toHaveBeenCalled();
        expect(remoteState()!.direct).toMatchObject({
          mapping: { externalPort: 8443, method: 'manual' },
          externalIp: '203.0.113.7',
        });
        expect(probes()[0].body).toEqual({ port: 8443 });
      });

      it('removes the mapping when direct connections or remote access are turned off', async () => {
        await sut.tick(now);
        setSettings({ enabled: true, mode: 'relay' });
        await sut.tick(now + 10_000);
        expect(portMapping.release).toHaveBeenCalledTimes(1);
        expect(remoteState()!.direct.mapping).toBeNull();
        // with the secure home address on or off: home mode never keeps a mapping
        setSettings({ enabled: false, mode: 'relay-and-direct' });
        await sut.tick(now + 20_000);
        expect(portMapping.release).toHaveBeenCalledTimes(2);
        expect(portMapping.keep).toHaveBeenCalledTimes(1);
      });

      it('is ready in relay-only mode only while the relay is connected (FL-1769)', async () => {
        setSettings({ enabled: true, mode: 'relay' });
        relay.state = { connected: false };
        await sut.tick(now);
        expect(remoteState()!.status).not.toBe('ready');
        relay.state = { connected: true, relayId: 'eu1', latencyMs: 21 };
        await sut.tick(now + 10_000);
        expect(remoteState()!.status).toBe('ready');
      });

      it.each([
        ['100.64.3.4', null, true],
        ['192.168.0.2', null, true],
        ['203.0.113.7', '203.0.113.7', false],
        ['203.0.113.7', '203.0.113.8', true],
        ['203.0.113.7', null, false],
        [null, '203.0.113.8', false],
      ])('carrier-grade NAT for router %s and check-in %s: %s', (router, observed, expected) => {
        expect(carrierGradeNat(router, observed)).toBe(expected);
      });
    });

    describe('relay tunnel', () => {
      it('keeps the tunnel up for this link with the certificate, and publishes the relay only while READY', async () => {
        issueWith(wildcard);
        metadata.set(SystemMetadataKey.FrameleafCloudLink, {
          status: 'linked',
          cloudUrl: CLOUD,
          instanceId: INSTANCE_ID,
          linkedAt: '2026-09-01T00:00:00.000Z',
        });
        await sut.tick(now);
        expect(relay.configure).toHaveBeenCalledWith({
          contexts: { wildcard, custom: null },
          enrollment: expect.objectContaining({ label: 'u225vlzhsdlhwh4l' }),
        });
        expect(relay.ensure).toHaveBeenCalledWith(
          expect.objectContaining({
            instanceId: INSTANCE_ID,
            linkKey: `${INSTANCE_ID}|2026-09-01T00:00:00.000Z`,
            enrollment: expect.objectContaining({ domain: 'frameleaf.net' }),
          }),
          now,
        );
        expect(remoteState()!.candidates.some((candidate) => candidate.relay)).toBe(false);

        relay.state = { connected: true, relayId: 'eu1', latencyMs: 21 };
        await sut.tick(now + 10_000);
        expect(remoteState()!.relay).toMatchObject({ connected: true, relayId: 'eu1', latencyMs: 21 });
        expect(remoteState()!.candidates.at(-1)).toMatchObject({
          kind: 'relay',
          uri: 'https://r.u225vlzhsdlhwh4l.frameleaf.net',
        });
      });

      it('closes the tunnel when remote access is turned off', async () => {
        issueWith(wildcard);
        await sut.tick(now);
        setSettings({ enabled: false });
        await sut.tick(now + 10_000);
        expect(relay.stop).toHaveBeenCalled();
      });

      it('enrols again when the server is linked again', async () => {
        issueWith(wildcard);
        await sut.tick(now);
        metadata.set(SystemMetadataKey.FrameleafCloudLink, {
          status: 'linked',
          cloudUrl: CLOUD,
          instanceId: INSTANCE_ID,
          linkedAt: '2026-09-26T13:00:00.000Z',
        });
        await sut.tick(now + 10_000);
        expect(calls.filter((call) => call.url.endsWith('/v1/remote/enroll'))).toHaveLength(2);
      });

      it('tells administrators once after 15 minutes without a tunnel', async () => {
        issueWith(wildcard);
        relay.state = {
          connected: false,
          disconnectedSince: new Date(now).toISOString(),
          lastError: 'The relay refused the tunnel: internal',
        };
        await sut.tick(now + 14 * 60 * 1000);
        expect(mocks.notification.create).not.toHaveBeenCalledWith(
          expect.objectContaining({ title: 'Remote access relay disconnected' }),
        );
        await sut.tick(now + 16 * 60 * 1000);
        await sut.tick(now + 17 * 60 * 1000);
        const notices = mocks.notification.create.mock.calls.filter(
          ([notice]) => notice.title === 'Remote access relay disconnected',
        );
        expect(notices).toHaveLength(1);
        expect(notices[0][0]).toMatchObject({
          userId: 'admin-1',
          data: { dedupeKey: 'frameleaf-remote:relay' },
          description: expect.stringContaining('internal'),
        });
      });

      it('tells each administrator in their own language (FL-406)', async () => {
        issueWith(wildcard);
        const since = new Date(now).toISOString();
        relay.state = { connected: false, disconnectedSince: since, lastError: 'internal' };
        mocks.user.getMetadata.mockResolvedValue([
          { key: UserMetadataKey.Preferences, value: { notifications: { locale: 'en-XA' } } },
        ]);
        NOTIFICATION_CATALOGS['en-XA'] = (localeFixtures.catalogs as NotificationCatalogs)['en-XA'];
        try {
          await sut.tick(now + 16 * 60 * 1000);
        } finally {
          delete NOTIFICATION_CATALOGS['en-XA'];
        }
        expect(mocks.notification.create).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'admin-1',
            title: '[Fixture Remote access relay disconnected]',
            description: `[Fixture This server has not been connected to the Frameleaf relay since ${since}. It keeps trying; at home it works as before. The last problem was: internal]`,
            data: { dedupeKey: 'frameleaf-remote:relay' },
          }),
        );
      });
    });

    it('does not issue again until the renewal window, and checks daily', async () => {
      const issue = issueWith(wildcard);
      await sut.tick(now);
      await sut.tick(now + 10_000);
      await sut.tick(now + 2 * 24 * HOUR);
      // the test certificate is valid for ten years: never due
      expect(issue).toHaveBeenCalledTimes(1);
      const next = Date.parse(remoteState()!.certificateIssuance!.nextCheckAt!);
      expect(next - (now + 2 * 24 * HOUR)).toBeGreaterThanOrEqual(24 * HOUR);
      expect(next - (now + 2 * 24 * HOUR)).toBeLessThan(30 * HOUR);
    });

    it('retries a failed issuance after 1 h, then 2 h, with one notice a day', async () => {
      const issue = vi.spyOn(certificates, 'issue').mockRejectedValue(new Error('rate limited'));
      await sut.tick(now);
      expect(remoteState()).toMatchObject({
        status: 'error',
        certificateIssuance: { failures: 1, lastError: 'rate limited' },
      });
      expect(Date.parse(remoteState()!.certificateIssuance!.nextAttemptAt!) - now).toBe(HOUR);
      expect(direct.start).not.toHaveBeenCalled();
      expect(mocks.notification.create).toHaveBeenCalledTimes(1);
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: { dedupeKey: 'frameleaf-remote:certificate:wildcard' } }),
      );
      // FL-406: the English catalog renders exactly the producer's text
      expect(mocks.notification.create.mock.calls[0][0]).toMatchObject({
        title: 'Remote access certificate could not be renewed',
        description: `The certificate for this server’s Frameleaf address could not be issued (rate limited). It is retried automatically, next at ${remoteState()!.certificateIssuance!.nextAttemptAt}.`,
      });

      // not retried before the hour
      await sut.tick(now + 30 * 60 * 1000);
      expect(issue).toHaveBeenCalledTimes(1);

      mocks.notification.findRecentByDedupeKey.mockResolvedValue(true as never);
      await sut.tick(now + HOUR);
      expect(issue).toHaveBeenCalledTimes(2);
      expect(Date.parse(remoteState()!.certificateIssuance!.nextAttemptAt!) - (now + HOUR)).toBe(2 * HOUR);
      // deduplicated: no second notice
      expect(mocks.notification.create).toHaveBeenCalledTimes(1);
    });

    it('issues the verified custom hostname’s certificate through the delegated challenge record', async () => {
      setSettings({
        enabled: true,
        customHostname: { host: 'photos.example.com', status: 'verified', checkedAt: null },
      });
      const issue = vi.spyOn(certificates, 'issue').mockImplementation(async (_dir, request) => {
        await request.setChallenge('LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0');
        const pair = request.names[0] === 'photos.example.com' ? custom : wildcard;
        return { ...pair, accountUrl: 'https://acme-v02.api.letsencrypt.org/acme/acct/123456789' };
      });
      await sut.tick(now);

      expect(issue.mock.calls.map(([, request]) => request.names)).toEqual([
        ['*.u225vlzhsdlhwh4l.frameleaf.net', 'u225vlzhsdlhwh4l.frameleaf.net'],
        ['photos.example.com'],
      ]);
      const txt = calls.filter(({ url, method }) => url === `${API}/v1/remote/dns/txt` && method === 'PUT');
      expect(txt.map(({ body }) => (body as { name: string }).name)).toEqual([
        '_acme-challenge.u225vlzhsdlhwh4l',
        '_acme-challenge.u225vlzhsdlhwh4l',
      ]);
      await expect(certificates.read(identityDir, 'custom')).resolves.toEqual(custom);
      expect(direct.configure).toHaveBeenCalledWith(
        expect.objectContaining({ contexts: { wildcard, custom: { host: 'photos.example.com', ...custom } } }),
      );
      expect(remoteState()).toMatchObject({ customCertificate: { host: 'photos.example.com', reported: true } });
    });

    it('keeps serving the previous name while the new one waits on its certificate (FL-1197)', async () => {
      setSettings({ enabled: true });
      metadata.set(SystemMetadataKey.FrameleafRemoteName, {
        instanceId: INSTANCE_ID,
        name: 'new-home',
        address: 'new-home.frameleaf.net',
        relayAddress: null,
        routed: true,
        previous: [{ name: 'photos', address: 'photos.example.com', redirectUntil: '2026-10-28T00:00:00Z' }],
        checkedAt: null,
      });
      // the previous name's certificate, still valid and on disk
      await certificates.write(identityDir, 'name', custom);
      vi.spyOn(certificates, 'issue').mockImplementation(async (_dir, request) => {
        if (request.names[0] === 'new-home.frameleaf.net') {
          throw new Error('rate limited');
        }
        await request.setChallenge('LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0');
        return { ...wildcard, accountUrl: 'https://acme-v02.api.letsencrypt.org/acme/acct/123456789' };
      });
      await sut.tick(now);

      // no redirect to a name that can't be served yet, and the previous one is still served
      expect(proxy.configureNames).toHaveBeenLastCalledWith(null, []);
      expect(direct.configure).toHaveBeenCalledWith(
        expect.objectContaining({
          contexts: expect.objectContaining({ name: { hosts: ['photos.example.com'], ...custom } }),
        }),
      );
      expect(remoteState()).toMatchObject({ nameCertificate: null });
    });

    it('refuses an enrolment for another server', async () => {
      mocks.frameleafCloud.requestJson.mockImplementation((schema: any, request: any) =>
        request.url.endsWith('/v1/remote/enroll')
          ? Promise.resolve({
              ...schema.parse(cloudContractFixture('remote/enroll-response.json')),
              label: 'vrnkiab3hth3sp6o',
            })
          : Promise.resolve({}),
      );
      const issue = vi.spyOn(certificates, 'issue');
      await sut.tick(now);
      expect(issue).not.toHaveBeenCalled();
      expect(remoteState()).toMatchObject({ status: 'error' });
      expect(remoteState()!.reason).toContain('another server');
    });

    it('fails closed without the edge secret', async () => {
      env.secret = null;
      await sut.tick(now);
      expect(direct.start).not.toHaveBeenCalled();
      expect(mocks.frameleafCloud.requestJson).not.toHaveBeenCalled();
      expect(remoteState()).toMatchObject({ status: 'error', direct: { listening: false } });
    });
  });

  describe('home network (FL-2371)', () => {
    const LABEL = 'u225vlzhsdlhwh4l';
    const SUFFIX = `${LABEL}.frameleaf.net`;
    const unlink = () => metadata.delete(SystemMetadataKey.FrameleafCloudLink);
    const localCalls = () => calls.filter(({ url }) => url.startsWith(`${API}/v1/local/`));
    const remoteCalls = () => calls.filter(({ url }) => url.startsWith(`${API}/v1/remote/`));
    const rationed = (retryAfterSeconds: number | null) =>
      new FrameleafCloudError(
        'other' as never,
        429,
        'local-ration',
        { code: 'local-ration', message: 'local-ration' } as never,
        null,
        retryAfterSeconds,
      );

    it('serves the home address when an incoming Buddy pairing has no remote enrolment to recover through', async () => {
      const partner = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e54';
      const key = { kty: 'OKP', crv: 'Ed25519', x: 'a'.repeat(43) };
      const vault = {
        sourceInstanceId: partner,
        destinationInstanceId: INSTANCE_ID,
        sourceKey: key,
        destinationKey: key,
        quotaBytes: 10 * 1024 ** 3,
        retention: { days: 30, monthly: 12 },
      };
      await mkdir(join(identityDir, 'buddy'));
      await writeFile(
        join(identityDir, 'buddy', 'state.json'),
        JSON.stringify({
          version: 1,
          settings: null,
          pairing: {
            version: 1,
            pairId: '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e55',
            state: 'active',
            readUntil: null,
            vaults: [
              { ...vault, vaultId: '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e56' },
              {
                ...vault,
                vaultId: '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e57',
                sourceInstanceId: INSTANCE_ID,
                destinationInstanceId: partner,
              },
            ],
          },
        }),
      );
      metadata.delete(SystemMetadataKey.FrameleafLicense);
      // recovery only, and the secure home address is wanted beside it
      await expect(sut.desired(now)).resolves.toMatchObject({ serve: true, recoveryOnly: true, homeOpen: true });
      issueWith(wildcard);
      await sut.tick(now);
      await sut.tick(now + 10_000);

      // recovery itself never enrols and has nothing to serve; the home address enrols on its own
      expect(remoteCalls()).toEqual([]);
      expect(localCalls().map(({ method, url }) => `${method} ${url.replace(API, '')}`)).toContain(
        'POST /v1/local/enroll',
      );
      expect(relay.ensure).not.toHaveBeenCalled();
      expect(direct.configure).toHaveBeenCalledTimes(1);
      expect(direct.configure).toHaveBeenLastCalledWith(expect.objectContaining({ homeOnly: true, allowWan: false }));
      expect(proxy.configureRecovery).toHaveBeenLastCalledWith(null, false);
      expect(remoteState()).toMatchObject({
        status: 'idle',
        reason:
          'Buddy Backup recovery needs this server to have had remote access set up before, with the same Frameleaf Cloud link.',
        direct: { listening: false },
        localHttps: { status: 'ready', suffix: SUFFIX },
      });

      // switched off, it is recovery alone as before: nothing listens
      setSettings({ enabled: true }, false);
      await expect(sut.desired(now)).resolves.not.toHaveProperty('homeOpen');
      await sut.tick(now + 20_000);
      expect(remoteState()).toMatchObject({ status: 'idle', localHttps: { status: 'off' } });
      expect(direct.stop).toHaveBeenCalled();
    });

    describe('desired', () => {
      it('serves the home network when the server is not linked', async () => {
        unlink();
        await expect(sut.desired(now)).resolves.toEqual({
          serve: 'home',
          cloudUrl: CLOUD,
          status: 'off',
          reason: 'Link this server to a Frameleaf account first.',
          link: null,
        });
      });

      it('serves the home network when the link was revoked or is for another Frameleaf Cloud', async () => {
        metadata.set(SystemMetadataKey.FrameleafCloudLink, {
          status: 'revoked',
          cloudUrl: CLOUD,
          instanceId: INSTANCE_ID,
        });
        await expect(sut.desired(now)).resolves.toMatchObject({ serve: 'home', status: 'off', link: null });
        metadata.set(SystemMetadataKey.FrameleafCloudLink, {
          status: 'linked',
          cloudUrl: 'https://other.cloud.test',
          instanceId: INSTANCE_ID,
        });
        await expect(sut.desired(now)).resolves.toMatchObject({ serve: 'home', status: 'off', link: null });
      });

      it('serves the home network when the linked server has no licence or plan', async () => {
        metadata.set(SystemMetadataKey.FrameleafLicense, { key: null, plan: license(['CLOUD'], now) });
        await expect(sut.desired(now)).resolves.toMatchObject({
          serve: 'home',
          status: 'idle',
          link: { instanceId: INSTANCE_ID },
        });
        metadata.delete(SystemMetadataKey.FrameleafLicense);
        await expect(sut.desired(now)).resolves.toMatchObject({ serve: 'home', status: 'idle' });
      });

      it('serves the home network when remote access is off', async () => {
        setSettings({ enabled: false });
        await expect(sut.desired(now)).resolves.toMatchObject({
          serve: 'home',
          status: 'off',
          reason: 'Remote access is off.',
          link: { instanceId: INSTANCE_ID },
        });
      });

      it('leaves an entitled server with remote access on in remote mode', async () => {
        await expect(sut.desired(now)).resolves.toMatchObject({ serve: true });
      });

      it('serves nothing in each of those cases once the secure home address is turned off', async () => {
        setSettings({ enabled: false }, false);
        await expect(sut.desired(now)).resolves.toMatchObject({
          serve: false,
          status: 'off',
          removeCertificates: true,
        });
        setSettings({ enabled: true }, false);
        metadata.delete(SystemMetadataKey.FrameleafLicense);
        await expect(sut.desired(now)).resolves.toMatchObject({
          serve: false,
          status: 'idle',
          removeCertificates: false,
        });
        unlink();
        await expect(sut.desired(now)).resolves.toMatchObject({
          serve: false,
          status: 'off',
          removeCertificates: true,
        });
      });

      it('serves nothing without FRAMELEAF_CLOUD_URL, whatever the setting', async () => {
        env.url = null;
        unlink();
        await expect(sut.desired(now)).resolves.toMatchObject({ serve: false, status: 'off' });
        await sut.tick(now);
        expect(mocks.frameleafCloud.discovery).not.toHaveBeenCalled();
        expect(remoteState()!.localHttps).toMatchObject({ status: 'off' });
      });
    });

    it('enrols without an account, gets only the wildcard certificate and serves home only', async () => {
      unlink();
      const issue = issueWith(wildcard);
      await sut.tick(now);

      // the instance identity exists before any link: it is created here
      expect(mocks.instanceIdentity.loadOrCreate).toHaveBeenCalled();
      // no instance token is ever asked for: each call carries the proof's key and nothing else
      expect(mocks.frameleafCloud.accessToken).not.toHaveBeenCalled();
      expect(remoteCalls()).toEqual([]);
      expect(localCalls().map(({ method, url, body }) => ({ method, path: url.slice(API.length), body }))).toEqual([
        { method: 'POST', path: '/v1/local/enroll', body: { instanceId: INSTANCE_ID } },
        {
          method: 'PUT',
          path: '/v1/local/caa',
          body: { instanceId: INSTANCE_ID, accountUri: 'https://acme.test/acme/acct/2' },
        },
        {
          method: 'PUT',
          path: '/v1/local/dns/txt',
          body: {
            instanceId: INSTANCE_ID,
            name: `_acme-challenge.${LABEL}`,
            value: 'LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0',
          },
        },
        {
          method: 'DELETE',
          path: '/v1/local/dns/txt',
          body: {
            instanceId: INSTANCE_ID,
            name: `_acme-challenge.${LABEL}`,
            value: 'LoqXcYV8q5ONbJQxbmR7SCTNo3tiAXDfowyjxAjEuX0',
          },
        },
      ]);
      for (const call of localCalls()) {
        expect(call.dpop).toEqual({ signer: { kid: 'kid-1' } });
      }
      expect(issue).toHaveBeenCalledTimes(1);
      expect(issue.mock.calls[0][1]).toMatchObject({ names: [`*.${SUFFIX}`, SUFFIX], profile: 'tlsserver' });

      // home only: no relay, no router mapping, and the listener refuses everything but home names
      expect(relay.configure).not.toHaveBeenCalled();
      expect(relay.ensure).not.toHaveBeenCalled();
      expect(portMapping.keep).not.toHaveBeenCalled();
      expect(direct.configure).toHaveBeenCalledWith(
        expect.objectContaining({
          homeOnly: true,
          allowWan: false,
          advertised: ['192.168.1.10'],
          enrollment: expect.objectContaining({ label: LABEL, domain: 'frameleaf.net' }),
          contexts: { wildcard },
        }),
      );
      expect(direct.start).toHaveBeenCalled();
      expect(proxy.configureRecovery).toHaveBeenLastCalledWith(null, false);

      // remote access itself reports what it always did; the secure address is reported beside it
      const state = remoteState()!;
      expect(state).toMatchObject({
        status: 'off',
        reason: 'Link this server to a Frameleaf account first.',
        relay: { connected: false },
        direct: { listening: false, mapping: null },
        candidates: [],
        localHttps: {
          status: 'ready',
          reason: null,
          suffix: SUFFIX,
          port: 2443,
          addresses: ['192.168.1.10'],
          certificateExpiresAt: '2036-09-24T01:52:50.000Z',
          enrollment: { instanceId: INSTANCE_ID, label: LABEL, caa: { accountUri: 'https://acme.test/acme/acct/2' } },
        },
      });
      expect(state.names).toBeUndefined();
      expect(state.certificate).toMatchObject({ reported: false });
      expect(JSON.stringify(state)).not.toContain('PRIVATE KEY');
      expect(mocks.notification.create).not.toHaveBeenCalled();
    });

    it('enrols once a day, not on every pass', async () => {
      unlink();
      issueWith(wildcard);
      await sut.tick(now);
      await sut.tick(now + 10_000);
      await sut.tick(now + 23 * HOUR);
      expect(localCalls().filter(({ url }) => url.endsWith('/enroll'))).toHaveLength(1);
      await sut.tick(now + 25 * HOUR);
      expect(localCalls().filter(({ url }) => url.endsWith('/enroll'))).toHaveLength(2);
    });

    it('answers for the home address the LAN discovery companion reported, in a container without FRAMELEAF_LOCAL_URL', async () => {
      unlink();
      issueWith(wildcard);
      const base = mocks.config.getEnv();
      mocks.config.getEnv.mockImplementation(() => ({
        ...base,
        frameleafCloud: { ...base.frameleafCloud, localUrl: null },
      }));
      await sut.tick(now);
      expect(remoteState()!.localHttps).toMatchObject({ status: 'error', addresses: [] });
      expect(remoteState()!.localHttps!.reason).toContain('FRAMELEAF_LOCAL_URL');

      metadata.set('frameleaf-home-address', { updatedAt: new Date().toISOString(), url: 'http://192.168.1.77:2283' });
      await sut.tick(now + 10_000);
      expect(direct.configure).toHaveBeenLastCalledWith(
        expect.objectContaining({ homeOnly: true, advertised: ['192.168.1.77'] }),
      );
      expect(remoteState()!.localHttps).toMatchObject({ status: 'ready', addresses: ['192.168.1.77'] });
    });

    describe('rationing', () => {
      it('waits as Retry-After says, tells nobody and asks again on its own', async () => {
        unlink();
        const issue = issueWith(wildcard);
        localEnroll = rationed(6 * 60 * 60);
        await sut.tick(now);
        expect(remoteState()!.localHttps).toMatchObject({
          status: 'waiting',
          reason: null,
          suffix: null,
          retryAt: new Date(now + 6 * HOUR).toISOString(),
        });
        expect(issue).not.toHaveBeenCalled();
        expect(direct.start).not.toHaveBeenCalled();
        expect(mocks.notification.create).not.toHaveBeenCalled();

        // not asked again before then, even after a restart of the edge worker
        await sut.tick(now + 5 * HOUR);
        expect(localCalls()).toHaveLength(1);

        const admitted = cloudContractFixture('remote/enroll-response.json');
        localEnroll = {
          label: admitted.label,
          domain: admitted.domain,
          status: 'enrolled',
          names: { lanPattern: admitted.names.lanPattern },
          caa: admitted.caa,
          certProfile: 'tlsserver',
          renewBeforeDays: 25,
        };
        await sut.tick(now + 6 * HOUR + 1000);
        expect(localCalls().filter(({ url }) => url.endsWith('/enroll'))).toHaveLength(2);
        expect(issue).toHaveBeenCalledTimes(1);
        expect(remoteState()!.localHttps).toMatchObject({ status: 'ready', suffix: SUFFIX });
        expect(remoteState()!.localHttps!.retryAt).toBeUndefined();
      });

      it.each([
        { retryAfter: 60, wait: HOUR, case: 'under an hour' },
        { retryAfter: 7 * 24 * 60 * 60, wait: 24 * HOUR, case: 'over a day' },
        { retryAfter: null, wait: HOUR, case: 'missing' },
      ])('clamps a Retry-After that is $case to between 1 and 24 hours', async ({ retryAfter, wait }) => {
        unlink();
        localEnroll = rationed(retryAfter);
        await sut.tick(now);
        expect(remoteState()!.localHttps).toMatchObject({
          status: 'waiting',
          retryAt: new Date(now + wait).toISOString(),
        });
      });

      it('keeps the wait Frameleaf Cloud asked for across a restart', async () => {
        unlink();
        localEnroll = rationed(6 * 60 * 60);
        await sut.tick(now);
        (sut as unknown as { localRetry: unknown; lastWritten: unknown }).localRetry = null;
        (sut as unknown as { lastWritten: unknown }).lastWritten = null;
        await sut.tick(now + HOUR);
        expect(localCalls()).toHaveLength(1);
        expect(remoteState()!.localHttps).toMatchObject({
          status: 'waiting',
          retryAt: new Date(now + 6 * HOUR).toISOString(),
        });
      });
    });

    it.each([
      { code: 'enrollment-suspended', says: 'suspended' },
      { code: 'key-mismatch', says: 'identity key' },
    ])('serves nothing when Frameleaf Cloud refuses the enrolment ($code)', async ({ code, says }) => {
      unlink();
      issueWith(wildcard);
      await sut.tick(now);
      expect(direct.listening).toBe(true);
      localEnroll = new FrameleafCloudError('other' as never, 403, code, { code, message: code } as never);
      await sut.tick(now + 25 * HOUR);
      expect(direct.listening).toBe(false);
      expect(remoteState()!.localHttps).toMatchObject({ status: 'error' });
      expect(remoteState()!.localHttps!.reason).toContain(says);
    });

    it('keeps serving on the enrolment it has while Frameleaf Cloud is unavailable (503), and retries', async () => {
      unlink();
      issueWith(wildcard);
      await sut.tick(now);
      localEnroll = new FrameleafCloudError('other' as never, 503, 'remote-unavailable', {
        code: 'remote-unavailable',
        message: 'remote-unavailable',
      } as never);
      await sut.tick(now + 25 * HOUR);
      expect(direct.listening).toBe(true);
      expect(remoteState()!.localHttps).toMatchObject({ status: 'ready' });
      // the existing backoff: five minutes after the first failure
      await sut.tick(now + 25 * HOUR + 4 * 60 * 1000);
      expect(localCalls().filter(({ url }) => url.endsWith('/enroll'))).toHaveLength(2);
      await sut.tick(now + 25 * HOUR + 6 * 60 * 1000);
      expect(localCalls().filter(({ url }) => url.endsWith('/enroll'))).toHaveLength(3);
    });

    it('refuses an enrolment answer for another server or with other names', async () => {
      unlink();
      localEnroll = { ...(localEnroll as object), names: { lanPattern: '{ipv4}.aaaaaaaaaaaaaaaa.frameleaf.net' } };
      await sut.tick(now);
      expect(direct.start).not.toHaveBeenCalled();
      expect(remoteState()!.localHttps).toMatchObject({ status: 'error' });
      expect(remoteState()!.localHttps!.reason).toContain('do not match');
    });

    it('fails closed without the edge secret', async () => {
      unlink();
      env.secret = null;
      await sut.tick(now);
      expect(mocks.frameleafCloud.requestJson).not.toHaveBeenCalled();
      expect(direct.start).not.toHaveBeenCalled();
      expect(remoteState()!.localHttps).toMatchObject({ status: 'error' });
    });

    describe('moving between home mode and remote mode', () => {
      it('keeps the certificate when a licence lapses and when it comes back: the same files serve both', async () => {
        const issue = issueWith(wildcard);
        await sut.tick(now);
        expect(issue).toHaveBeenCalledTimes(1);
        expect(remoteState()).toMatchObject({ status: 'starting', localHttps: { status: 'ready', suffix: SUFFIX } });
        expect(direct.configure).toHaveBeenLastCalledWith(expect.not.objectContaining({ homeOnly: true }));
        const serial = remoteState()!.certificate!.serial;

        // the plan ends: remote access idles, the home address goes on from the same certificate
        metadata.delete(SystemMetadataKey.FrameleafLicense);
        relay.ensure.mockClear();
        await sut.tick(now + 10_000);
        expect(direct.stop).toHaveBeenCalled();
        expect(relay.stop).toHaveBeenCalled();
        expect(relay.ensure).not.toHaveBeenCalled();
        expect(issue).toHaveBeenCalledTimes(1);
        await expect(certificates.read(identityDir, 'wildcard')).resolves.toEqual(wildcard);
        expect(direct.configure).toHaveBeenLastCalledWith(
          expect.objectContaining({ homeOnly: true, allowWan: false, contexts: { wildcard } }),
        );
        expect(direct.listening).toBe(true);
        expect(remoteState()).toMatchObject({
          status: 'idle',
          candidates: [],
          certificate: { serial },
          localHttps: { status: 'ready', suffix: SUFFIX },
        });
        expect(localCalls().map(({ url }) => url)).toEqual([`${API}/v1/local/enroll`]);

        // the plan is back: remote mode again, still the same certificate
        metadata.set(SystemMetadataKey.FrameleafLicense, { key: null, plan: license(['CLOUD', 'REMOTE_ACCESS'], now) });
        await sut.tick(now + 20_000);
        expect(issue).toHaveBeenCalledTimes(1);
        expect(direct.configure).toHaveBeenLastCalledWith(expect.not.objectContaining({ homeOnly: true }));
        expect(relay.ensure).toHaveBeenCalled();
        expect(remoteState()).toMatchObject({ certificate: { serial }, localHttps: { status: 'ready' } });
      });

      it('keeps the certificate when remote access is turned off, and removes it only once both are off', async () => {
        const issue = issueWith(wildcard);
        await sut.tick(now);
        setSettings({ enabled: false });
        await sut.tick(now + 10_000);
        expect(issue).toHaveBeenCalledTimes(1);
        await expect(certificates.read(identityDir, 'wildcard')).resolves.toEqual(wildcard);
        expect(remoteState()).toMatchObject({ status: 'off', localHttps: { status: 'ready' } });

        setSettings({ enabled: false }, false);
        await sut.tick(now + 20_000);
        expect(direct.listening).toBe(false);
        await expect(certificates.read(identityDir, 'wildcard')).resolves.toBeNull();
        expect(remoteState()).toMatchObject({ status: 'off', localHttps: { status: 'off', suffix: null } });
      });

      it('keeps the certificate when the server is unlinked', async () => {
        const issue = issueWith(wildcard);
        await sut.tick(now);
        metadata.set(SystemMetadataKey.FrameleafCloudLink, { status: 'unlinked', cloudUrl: CLOUD });
        await sut.tick(now + 10_000);
        expect(issue).toHaveBeenCalledTimes(1);
        await expect(certificates.read(identityDir, 'wildcard')).resolves.toEqual(wildcard);
        // the remote enrolment belonged to the link; the home one is this server's own
        expect(remoteState()!.names).toBeUndefined();
        expect(remoteState()!.localHttps).toMatchObject({ status: 'ready', enrollment: { instanceId: INSTANCE_ID } });
      });
    });

    describe('turned off', () => {
      it('tells Frameleaf Cloud once, stops the listener and removes the certificate', async () => {
        unlink();
        issueWith(wildcard);
        await sut.tick(now);
        calls.length = 0;

        setSettings({ enabled: true }, false);
        await sut.tick(now + 10_000);
        expect(direct.listening).toBe(false);
        expect(localCalls()).toEqual([
          expect.objectContaining({
            method: 'DELETE',
            url: `${API}/v1/local/enrollment`,
            body: { instanceId: INSTANCE_ID },
            dpop: { signer: { kid: 'kid-1' } },
          }),
        ]);
        await expect(certificates.read(identityDir, 'wildcard')).resolves.toBeNull();
        expect(remoteState()!.localHttps).toEqual({
          status: 'off',
          reason: null,
          suffix: null,
          port: 2443,
          certificateExpiresAt: null,
          addresses: [],
        });

        await sut.tick(now + 20_000);
        expect(localCalls()).toHaveLength(1);
      });

      it('tries again later when Frameleaf Cloud could not be told', async () => {
        unlink();
        issueWith(wildcard);
        await sut.tick(now);
        calls.length = 0;
        const answer = mocks.frameleafCloud.requestJson.getMockImplementation()!;
        let down = true;
        mocks.frameleafCloud.requestJson.mockImplementation((schema: any, request: any) => {
          if (down && request.url === `${API}/v1/local/enrollment`) {
            calls.push({ method: request.method, url: request.url, body: request.body });
            return Promise.reject(new FrameleafCloudError('other' as never, 503, 'down'));
          }
          return answer(schema, request);
        });
        setSettings({ enabled: true }, false);
        await sut.tick(now + 10_000);
        expect(remoteState()!.localHttps).toMatchObject({ status: 'off', enrollment: { instanceId: INSTANCE_ID } });
        await sut.tick(now + 20_000);
        expect(localCalls()).toHaveLength(1);

        down = false;
        await sut.tick(now + 10 * 60 * 1000);
        expect(localCalls()).toHaveLength(2);
        expect(remoteState()!.localHttps!.enrollment).toBeUndefined();
      });
    });
  });

  describe('teardown', () => {
    it('closes the listener and removes the certificates when remote access and the secure home address are off', async () => {
      setSettings({ enabled: true }, false);
      issueWith(wildcard);
      await sut.tick(now);
      expect(direct.listening).toBe(true);

      setSettings({ enabled: false }, false);
      await sut.tick(now + 10_000);
      expect(direct.stop).toHaveBeenCalled();
      await expect(certificates.read(identityDir, 'wildcard')).resolves.toBeNull();
      expect(remoteState()).toMatchObject({ status: 'off', candidates: [], direct: { listening: false } });
    });

    it('closes the listener and removes the certificates when the server is unlinked, with the secure home address off', async () => {
      setSettings({ enabled: true }, false);
      issueWith(wildcard);
      await sut.tick(now);
      metadata.set(SystemMetadataKey.FrameleafCloudLink, { status: 'unlinked', cloudUrl: CLOUD });
      await sut.tick(now + 10_000);
      expect(direct.stop).toHaveBeenCalled();
      await expect(certificates.read(identityDir, 'wildcard')).resolves.toBeNull();
      expect(remoteState()!.names).toBeUndefined();
    });

    it('stops serving when the edge lock was lost with its connection', async () => {
      issueWith(wildcard);
      await sut.tick(now);
      expect(direct.listening).toBe(true);
      lockHeld = false;
      mocks.database.holdLock.mockResolvedValue(null);
      await sut.tick(now + 10_000);
      expect(direct.stop).toHaveBeenCalled();
      expect(direct.listening).toBe(false);
    });

    it('keeps serving when a retired connection took the lock and it is taken straight back', async () => {
      issueWith(wildcard);
      await sut.tick(now);
      lockHeld = false;
      mocks.database.holdLock.mockResolvedValue({ verify: () => Promise.resolve(true), release: vi.fn() } as never);
      await sut.tick(now + 10_000);
      expect(direct.stop).not.toHaveBeenCalled();
      expect(direct.listening).toBe(true);
    });

    it('keeps the certificates when only the entitlement lapsed', async () => {
      issueWith(wildcard);
      await sut.tick(now);
      metadata.set(SystemMetadataKey.FrameleafLicense, { key: null, plan: license(['CLOUD'], now) });
      await sut.tick(now + 10_000);
      expect(direct.stop).toHaveBeenCalled();
      await expect(certificates.read(identityDir, 'wildcard')).resolves.toEqual(wildcard);
    });

    describe('a Server licence without a plan (FL-437, FC-147)', () => {
      const NO_PLAN =
        'Connecting through Frameleaf is part of Frameleaf Cloud. Without it, this server is reached directly.';
      const NO_LICENCE = 'Remote access is part of Frameleaf Cloud.';
      const serverLicence = (): FrameleafLicense => ({
        ...license(['SUPPORTER_SERVER'], now),
        kind: 'server',
        source: 'key',
      });
      const plan = () => license(['CLOUD', 'REMOTE_ACCESS'], now);
      const enrolments = () => calls.filter(({ url }) => url === `${API}/v1/remote/enroll`);
      /** Frameleaf Cloud answers the enrolment with a 403 and this code from now on. */
      const refuseEnrolment = (code: string) => {
        const answer = mocks.frameleafCloud.requestJson.getMockImplementation()!;
        mocks.frameleafCloud.requestJson.mockImplementation((schema: any, request: any) => {
          if (request.url === `${API}/v1/remote/enroll`) {
            calls.push({ method: request.method, url: request.url, body: request.body });
            return Promise.reject(
              new FrameleafCloudError('other' as never, 403, code, { code, message: code } as never),
            );
          }
          return answer(schema, request);
        });
      };

      beforeEach(() => {
        metadata.set(SystemMetadataKey.FrameleafLicense, { key: serverLicence(), plan: null });
      });

      it('enrols, gets its certificate and serves the direct name, with no relay and no relay notice', async () => {
        issueWith(wildcard);
        await sut.tick(now);

        expect(calls.map(({ method, url }) => `${method} ${url.replace(API, '')}`)).toEqual([
          'POST /v1/remote/enroll',
          'PUT /v1/remote/caa',
          'PUT /v1/remote/dns/txt',
          'DELETE /v1/remote/dns/txt',
          'POST /v1/remote/certs',
          'POST /v1/remote/wan-probe',
        ]);
        // direct is the only way in, whatever the connection mode says ("Relay only" by default)
        expect(direct.configure).toHaveBeenCalledWith(expect.objectContaining({ allowWan: true }));
        expect(direct.start).toHaveBeenCalled();
        expect(portMapping.keep).toHaveBeenCalled();
        expect(relay.ensure).not.toHaveBeenCalled();
        expect(remoteState()).toMatchObject({
          status: 'ready',
          reason: NO_PLAN,
          names: { label: 'u225vlzhsdlhwh4l' },
          relay: { connected: false, needsPlan: true },
          // the heartbeat reports direct connections from this, not from the saved mode
          direct: { listening: true, allowWan: true },
        });
        const candidates = remoteState()!.candidates;
        expect(candidates.some((candidate) => candidate.relay)).toBe(false);
        expect(candidates.find((candidate) => candidate.kind === 'wan')).toMatchObject({
          uri: 'https://203-0-113-7.u225vlzhsdlhwh4l.frameleaf.net:2443',
          verified: true,
        });

        await sut.tick(now + 20 * 60 * 1000);
        expect(mocks.notification.create).not.toHaveBeenCalledWith(
          expect.objectContaining({ title: 'Remote access relay disconnected' }),
        );
      });

      it('starts the relay once a plan is bought, enrolling again at once', async () => {
        issueWith(wildcard);
        await sut.tick(now);
        expect(relay.ensure).not.toHaveBeenCalled();

        metadata.set(SystemMetadataKey.FrameleafLicense, { key: serverLicence(), plan: plan() });
        await sut.tick(now + 10_000);
        expect(enrolments()).toHaveLength(2);
        expect(relay.ensure).toHaveBeenCalledWith(expect.objectContaining({ instanceId: INSTANCE_ID }), now + 10_000);
        // FL-1769: relay only, so it is ready once the tunnel connects
        expect(remoteState()).toMatchObject({ status: 'starting', reason: null, relay: { connected: false } });
        expect(remoteState()!.relay.needsPlan).toBeUndefined();
      });

      it('keeps the direct name, enrolment and certificate when the plan lapses but the licence stays', async () => {
        const issue = issueWith(wildcard);
        metadata.set(SystemMetadataKey.FrameleafLicense, { key: serverLicence(), plan: plan() });
        await sut.tick(now);
        expect(relay.ensure).toHaveBeenCalled();
        const names = remoteState()!.names;

        metadata.set(SystemMetadataKey.FrameleafLicense, { key: serverLicence(), plan: license(['CLOUD'], now) });
        relay.stop.mockClear();
        await sut.tick(now + 10_000);
        expect(relay.stop).toHaveBeenCalled();
        expect(direct.stop).not.toHaveBeenCalled();
        expect(direct.listening).toBe(true);
        expect(issue).toHaveBeenCalledTimes(1);
        await expect(certificates.read(identityDir, 'wildcard')).resolves.toEqual(wildcard);
        expect(remoteState()).toMatchObject({
          status: 'ready',
          names: { label: names!.label, domain: names!.domain },
          relay: { connected: false, needsPlan: true },
        });
      });

      it('stops when neither a licence nor a plan is left, and enrols afresh once one is back', async () => {
        issueWith(wildcard);
        await sut.tick(now);

        metadata.set(SystemMetadataKey.FrameleafLicense, { key: null, plan: null });
        await sut.tick(now + 10_000);
        expect(direct.stop).toHaveBeenCalled();
        expect(remoteState()).toMatchObject({ status: 'idle', reason: NO_LICENCE });
        // the certificate is kept (as on any lapse); Frameleaf Cloud removes the enrolment itself
        await expect(certificates.read(identityDir, 'wildcard')).resolves.toEqual(wildcard);

        // the stored enrolment is less than a day old, but it was removed meanwhile: enrol again
        metadata.set(SystemMetadataKey.FrameleafLicense, { key: serverLicence(), plan: null });
        await sut.tick(now + 20_000);
        expect(enrolments()).toHaveLength(2);
        expect(remoteState()).toMatchObject({ status: 'ready' });
      });

      it.each([
        [
          'enrollment-suspended',
          'Frameleaf Cloud suspended remote access for this server. Check Servers in your Frameleaf account.',
        ],
        ['entitlement-missing', NO_LICENCE],
      ])('stops serving the old enrolment when Frameleaf Cloud refuses it with %s', async (code, reason) => {
        issueWith(wildcard);
        await sut.tick(now);
        expect(direct.listening).toBe(true);

        refuseEnrolment(code);
        // the daily refresh is refused
        await sut.tick(now + 25 * HOUR);
        expect(direct.stop).toHaveBeenCalled();
        expect(direct.listening).toBe(false);
        expect(remoteState()).toMatchObject({ status: 'error', reason, direct: { listening: false } });

        // and it stays refused until the retry, without serving the old names in between
        direct.start.mockClear();
        await sut.tick(now + 25 * HOUR + 10_000);
        expect(enrolments()).toHaveLength(2);
        expect(direct.start).not.toHaveBeenCalled();
        expect(remoteState()).toMatchObject({ status: 'error', reason });
      });
    });

    it('closes every socket within 5 seconds on shutdown', async () => {
      issueWith(wildcard);
      await sut.tick(now);
      const started = Date.now();
      await sut.shutdown();
      expect(Date.now() - started).toBeLessThan(5000);
      expect(direct.stop).toHaveBeenCalledWith(expect.any(Number));
      expect(direct.stop.mock.calls[0][0]).toBeLessThanOrEqual(5000);
      expect(proxy.destroy).toHaveBeenCalled();
      // no pass runs after shutdown
      await sut.tick(now + 10_000);
      expect(direct.start).toHaveBeenCalledTimes(1);
    });
  });
});
