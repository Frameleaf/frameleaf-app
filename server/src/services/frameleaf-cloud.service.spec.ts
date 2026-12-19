import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { type KeyObject, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameleafCloudLink, FrameleafInstanceIdentity } from 'src/types.js';
import type { ConfigHistory } from 'src/utils/config-history.js';
import { serverVersion } from 'src/constants.js';
import { CloudAccountLinkSchema } from 'src/dtos/frameleaf-cloud.dto.js';
import {
  AdminAuditAction,
  DatabaseLock,
  JobName,
  JobStatus,
  MlAdmissionRefusal,
  NotificationLevel,
  PushEventType,
  SystemMetadataKey,
} from 'src/enum.js';
import { FrameleafCloudRepository } from 'src/repositories/frameleaf-cloud.repository.js';
import {
  CANDIDATE_KEY_FILE,
  INSTANCE_KEY_FILE,
  InstanceIdentityRepository,
  PROVEN_KEY_FILE,
  RETIRING_KEY_FILE,
  RETIRING_META_FILE,
  ROTATION_NEEDED_FILE,
  SET_ASIDE_MARK,
} from 'src/repositories/instance-identity.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { FrameleafCloudService, INSTANCE_CAPABILITIES } from 'src/services/frameleaf-cloud.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import { frameleafBackchannelLogout } from 'src/utils/frameleaf-backchannel-logout.js';
import {
  CloudConnectionState,
  CloudMlGatewayDeps,
  ML_CLONE_SUSPENDED_DETAIL,
  ML_SUSPENSION_PROBE_AFTER_MS,
  resolveCloudGateway,
} from 'src/utils/frameleaf-cloud-gateway.js';
import { HEARTBEAT_FIELDS } from 'src/utils/frameleaf-cloud-link.js';
import { FrameleafCloudError, ed25519Thumbprint } from 'src/utils/frameleaf-cloud.js';
import {
  FakeCloud,
  FakeCloudAnswer,
  FakeCloudRequest,
  assertionKidOf,
  startFakeCloud,
  tokenAnswer,
  tokenNameOf,
} from 'test/fake-frameleaf-cloud.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { cloudContractFixture } from 'test/fixtures/frameleaf-cloud-contracts.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import { ServiceMocks, expectLocalisedSystemNotices, newTestService } from 'test/utils.js';

vi.mock('src/utils/frameleaf-backchannel-logout.js', () => ({ frameleafBackchannelLogout: vi.fn() }));

/** The RFC 7638 kid of an Ed25519 private key. */
const kidOf = (privateKey: KeyObject) => {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  return ed25519Thumbprint({ kty: 'OKP', crv: 'Ed25519', x: jwk.x! });
};

const admin = { id: authStub.admin.user.id, name: 'Admin', isAdmin: true };

describe(FrameleafCloudService.name, () => {
  let sut: FrameleafCloudService;
  let mocks: ServiceMocks;
  let cloud: FakeCloud;
  let identityDir: string;
  let metadata: Map<string, unknown>;
  let cloudUrl: string | null;
  let linkToken: string | null;
  let identityRepository: InstanceIdentityRepository;
  /** Whether each identity load ran under `DatabaseLock.FrameleafIdentity`. */
  let identityCalls: { method: string; locked: boolean }[];
  // like the real lock (an in-process AsyncLock plus a Postgres advisory lock), not re-entrant: taking
  // a lock already held from inside it would wait forever, so the fake fails the test instead (FL-175)
  const heldLocks = new AsyncLocalStorage<DatabaseLock[]>();

  const storedLink = () => metadata.get(SystemMetadataKey.FrameleafCloudLink) as FrameleafCloudLink | undefined;
  const cloudMlEnabled = () =>
    !!(metadata.get(SystemMetadataKey.SystemConfig) as { frameleafCloud?: { cloudMl?: { enabled?: boolean } } })
      ?.frameleafCloud?.cloudMl?.enabled;
  /** The decoded JWS header of a compact JWS. */
  const headerOf = (jws: string) =>
    JSON.parse(Buffer.from(jws.split('.', 1)[0], 'base64url').toString('utf8')) as { kid: string };
  const pathsCalled = () => cloud.requests.map(({ method, path }) => `${method} ${path}`);
  /** The UUIDv7 this server generated with its key (FL-177: the id it registers with). */
  const localInstanceId = () =>
    (metadata.get(SystemMetadataKey.FrameleafInstance) as { instanceId: string }).instanceId;

  /** The fake cloud's link and token endpoints. `grant` answers the device-code poll. */
  const serveLinking = (grant: () => { status: number; body: unknown }) => {
    cloud.on('POST /id/device/auth', () => ({
      status: 200,
      body: {
        device_code: 'device-code-1',
        user_code: 'BCDF-GHJK',
        verification_uri: `${cloud.url}/link`,
        verification_uri_complete: `${cloud.url}/link?code=BCDF-GHJK`,
        expires_in: 600,
        interval: 5,
      },
    }));
    cloud.on('POST /id/token', (request) =>
      request.form().get('grant_type') === 'client_credentials' ? tokenAnswer(request) : grant(),
    );
    // the golden answer (frameleaf-cloud packages/contracts), adopting the id the server sent (decision #4)
    cloud.on('POST /api/v1/instances', (request) => {
      const { instanceId } = request.json();
      const answer = cloudContractFixture('instance/register-response.json');
      return {
        status: 200,
        body: {
          ...answer,
          instanceId,
          oidc: { ...answer.oidc, issuer: `${cloud.url}/id`, clientId: instanceId },
          services: { relayOrigin: 'https://r.label.frameleaf.test' },
          owner: { accountId: 'account-1', email: 'owner@example.test', dataRegion: 'eu' },
        },
      };
    });
  };

  const makeDue = () => {
    const link = storedLink()!;
    metadata.set(SystemMetadataKey.FrameleafCloudLink, {
      ...link,
      ...(link.pending && { pending: { ...link.pending, nextPollAt: new Date(0).toISOString() } }),
      ...(link.heartbeat && { heartbeat: { ...link.heartbeat, nextAt: new Date(0).toISOString() } }),
    });
  };

  /**
   * FL-178: `POST {api}/v1/instances` carries a DPoP proof by the key being linked (the fake cloud
   * verified its signature, `typ`, `alg`, `jwk`, `jti` and `iat`): `htm` POST, `htu` the endpoint,
   * no `ath`, and its key is the one registered.
   */
  const expectRegistrationProof = (register: FakeCloudRequest) => {
    const identity = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
    expect(register.dpop).not.toBeNull();
    expect(register.dpop!.header).toEqual({ typ: 'dpop+jwt', alg: 'EdDSA', jwk: identity.publicJwk });
    expect(register.dpop!.claims).toEqual({
      jti: expect.any(String),
      htm: 'POST',
      htu: `${cloud.url}/api/v1/instances`,
      iat: expect.any(Number),
    });
    expect(register.dpop!.jkt).toBe(identity.kid);
    expect(register.json().jwk).toEqual({ ...identity.publicJwk, kid: identity.kid });
  };

  const linkNow = async () => {
    serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
    await sut.startLink(authStub.admin);
    makeDue();
    await sut.getLink();
    expect(storedLink()?.status).toBe('linked');
    cloud.requests.length = 0;
  };

  beforeEach(async () => {
    cloud = await startFakeCloud();
    identityDir = await mkdtemp(join(tmpdir(), 'frameleaf-identity-'));
    cloudUrl = cloud.url;
    linkToken = null;
    metadata = new Map();
    clearConfigCache();
    identityRepository = new InstanceIdentityRepository();
    identityCalls = [];
    // every call that reads or changes the key files must hold the identity lock (FL-175)
    const target = identityRepository as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const method of [
      'loadOrCreate',
      'rotate',
      'promoteCandidate',
      'discardCandidate',
      'candidateSigner',
      'removeRetired',
      'clearRotationNeeded',
    ]) {
      const original = target[method].bind(identityRepository);
      vi.spyOn(target, method).mockImplementation((...args) => {
        const locked = !!heldLocks.getStore()?.includes(DatabaseLock.FrameleafIdentity);
        identityCalls.push({ method, locked });
        return locked
          ? original(...args)
          : Promise.reject(new Error(`${method} ran outside DatabaseLock.FrameleafIdentity`));
      });
    }
    ({ sut, mocks } = newTestService(FrameleafCloudService, {
      frameleafCloud: new FrameleafCloudRepository(LoggingRepository.create()),
      instanceIdentity: identityRepository,
    }));
    const baseEnv = mocks.config.getEnv();
    mocks.config.getEnv.mockImplementation(
      () =>
        ({
          ...baseEnv,
          frameleafCloud: {
            url: cloudUrl,
            identityDir,
            linkToken,
            edge: { port: 2443, bind: '0.0.0.0', secret: null },
            localUrl: null,
            trustedLanCidrs: [],
          },
        }) as never,
    );
    mocks.systemMetadata.get.mockImplementation((key) => Promise.resolve((metadata.get(key) ?? null) as never));
    // FC-61: the check-in's settings snapshot reads the Frameleaf Cloud processing destination
    mocks.mlDestination.getAll.mockResolvedValue([]);
    mocks.systemMetadata.set.mockImplementation((key, value) => {
      metadata.set(key, value);
      return Promise.resolve();
    });
    mocks.systemMetadata.delete.mockImplementation((key) => {
      metadata.delete(key);
      return Promise.resolve();
    });
    mocks.database.withLock.mockImplementation((lock, callback) => {
      const held = heldLocks.getStore() ?? [];
      if (held.includes(lock)) {
        return Promise.reject(new Error(`withLock(${DatabaseLock[lock]}) taken again inside itself would deadlock`));
      }
      return heldLocks.run([...held, lock], callback) as never;
    });
    mocks.user.getAdmins.mockResolvedValue([admin] as never);
    mocks.event.emit.mockResolvedValue(undefined as never);
    mocks.storage.stat.mockResolvedValue({} as never);
    mocks.cron.create.mockReturnValue(undefined as never);
  });

  afterEach(async () => {
    // FL-406: every notice and push carries a system template whose English matches the supplied text
    expectLocalisedSystemNotices(mocks.event.emit);
    await cloud.close();
    await rm(identityDir, { recursive: true, force: true });
  });

  describe('status (FL-154)', () => {
    it('reports not-configured and contacts nothing when FRAMELEAF_CLOUD_URL is unset', async () => {
      cloudUrl = null;
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      await expect(sut.getStatus()).resolves.toMatchObject({
        state: 'not-configured',
        configured: false,
        cloudHost: null,
      });
      await expect(sut.startLink(authStub.admin)).rejects.toThrow('not configured');
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Skipped);
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });

    it('reports unlinked when configured and never contacts the cloud without a link', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      await expect(sut.getStatus()).resolves.toMatchObject({
        state: 'unlinked',
        configured: true,
        heartbeatFields: [...HEARTBEAT_FIELDS],
        permissions: { allowRemoteEnable: false, allowBackupTrigger: true, allowEntitlementRefresh: true },
        manageUrl: null,
      });
      await expect(sut.getLink()).resolves.toMatchObject({ state: 'unlinked' });
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Skipped);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(cloud.requests).toHaveLength(0);
      fetchSpy.mockRestore();
    });

    it('ignores a link made against another Frameleaf Cloud address', async () => {
      metadata.set(SystemMetadataKey.FrameleafCloudLink, { status: 'linked', cloudUrl: 'https://other.test' });
      await expect(sut.getStatus()).resolves.toMatchObject({ state: 'unlinked', account: null });
    });
  });

  describe('device flow (FL-155)', () => {
    it('consumes the published device authorization, pending and link contracts without exposing credentials', async () => {
      const authorization = cloudContractFixture<{
        device_code: string;
        user_code: string;
        verification_uri: string;
        verification_uri_complete: string;
        expires_in: number;
        interval: number;
      }>('identity/device-authorization-response.json');
      const authorizationRequest = cloudContractFixture<Record<string, string>>(
        'identity/device-authorization-request.json',
      );
      const pollingRequest = cloudContractFixture<Record<string, string>>('identity/device-token-request.json');
      const pending = cloudContractFixture('identity/device-token-pending.json');
      const approved = cloudContractFixture<{ access_token: string }>('identity/token-response-link.json');
      let grant: { status: number; body: unknown } = { status: 400, body: pending };
      serveLinking(() => grant);
      cloud.on('POST /id/device/auth', () => ({ status: 200, body: authorization }));

      const status = await sut.startLink(authStub.admin);
      expect(status).toMatchObject({
        state: 'pending',
        pending: {
          userCode: authorization.user_code,
          verificationUri: authorization.verification_uri,
          verificationUriComplete: authorization.verification_uri_complete,
          intervalSeconds: authorization.interval,
        },
      });
      expect(Object.fromEntries(cloud.requests.find(({ path }) => path === '/id/device/auth')!.form())).toEqual({
        ...authorizationRequest,
        instance_name: 'Frameleaf server',
        version: serverVersion.toString(),
        jkt: status.keyFingerprint,
        platform: `${platform()}/${arch()}`,
      });
      const publicPending = JSON.stringify([status, await sut.getStatus(), await sut.getLink()]);
      expect(publicPending).not.toContain(authorization.device_code);
      expect(publicPending).not.toContain(approved.access_token);

      makeDue();
      const waiting = await sut.getLink();
      expect(waiting).toMatchObject({ state: 'pending', linkResult: 'pending' });
      const poll = cloud.requests.find(({ path }) => path === '/id/token')!;
      expect(Object.fromEntries(poll.form())).toEqual(pollingRequest);
      expect(JSON.stringify(waiting)).not.toContain(authorization.device_code);

      grant = { status: 200, body: approved };
      makeDue();
      const completed = await sut.getLink();
      expect(completed.state).toBe('linked');
      const register = cloud.requests.find(({ path, method }) => path === '/api/v1/instances' && method === 'POST')!;
      expect(register.headers.authorization).toBe(`Bearer ${approved.access_token}`);
      expectRegistrationProof(register);
      expect(storedLink()?.pending).toBeUndefined();
      const persistedAndPublic = JSON.stringify([
        Object.fromEntries(metadata),
        completed,
        await sut.getStatus(),
        await sut.getLink(),
      ]);
      expect(persistedAndPublic).not.toContain(authorization.device_code);
      expect(persistedAndPublic).not.toContain(approved.access_token);
      expect(storedLink()?.instanceId).toBe(localInstanceId());
    });

    it('starts a device authorization with this server’s name, version, key thumbprint and platform', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      const status = await sut.startLink(authStub.admin);

      expect(status).toMatchObject({
        state: 'pending',
        linkResult: 'pending',
        pending: {
          userCode: 'BCDF-GHJK',
          verificationUriComplete: `${cloud.url}/link?code=BCDF-GHJK`,
          intervalSeconds: 5,
        },
      });
      expect(JSON.stringify(status)).not.toContain('device-code-1');
      const form = cloud.requests.find(({ path }) => path === '/id/device/auth')!.form();
      expect(form.get('client_id')).toBe('frameleaf-link');
      expect(form.get('jkt')).toBe(status.keyFingerprint);
      expect(form.get('instance_name')).toBeTruthy();
      expect(form.get('version')).toBeTruthy();
      expect(form.get('platform')).toMatch(/\//);
    });

    it('does not poll before the interval, and keeps waiting on authorization_pending', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      await sut.startLink(authStub.admin);
      cloud.requests.length = 0;

      await sut.getLink();
      expect(pathsCalled()).toEqual([]);

      makeDue();
      await expect(sut.getLink()).resolves.toMatchObject({ state: 'pending', linkResult: 'pending' });
      expect(pathsCalled()).toEqual(['POST /id/token']);
      expect(cloud.requests[0].form().get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
      expect(Date.parse(storedLink()!.pending!.nextPollAt)).toBeGreaterThan(Date.now());
    });

    it('clears a failed check once the cloud answers again while waiting', async () => {
      let answer = { status: 503, body: { code: 'unavailable', message: 'down', retryable: true } } as {
        status: number;
        body: unknown;
      };
      serveLinking(() => answer);
      await sut.startLink(authStub.admin);
      makeDue();
      await sut.getLink();
      expect(storedLink()?.lastError).toBeTruthy();
      expect(storedLink()?.status).toBe('pending');

      answer = { status: 400, body: { error: 'authorization_pending' } };
      makeDue();
      await expect(sut.getLink()).resolves.toMatchObject({ state: 'pending', lastError: null });
      expect(storedLink()?.lastError).toBeUndefined();
    });

    it('ends the attempt when the cloud no longer accepts the code (invalid_grant)', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'invalid_grant' } }));
      await sut.startLink(authStub.admin);
      makeDue();
      await expect(sut.getLink()).resolves.toMatchObject({ state: 'unlinked', linkResult: 'expired', pending: null });
      expect(storedLink()).toMatchObject({ status: 'unlinked', lastError: expect.stringContaining('Get a new code') });
    });

    it('waits longer after a check that got no answer, as RFC 8628 asks, but not after a 5xx', async () => {
      serveLinking(() => ({ status: 503, body: { code: 'unavailable', message: 'down', retryable: true } }));
      await sut.startLink(authStub.admin);
      makeDue();
      await sut.getLink();
      expect(storedLink()?.pending?.intervalSeconds).toBe(5);

      const requestOAuth = vi
        .spyOn(FrameleafCloudRepository.prototype, 'requestOAuth')
        .mockRejectedValueOnce(new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, null, 'did not answer'));
      makeDue();
      await sut.getLink();
      requestOAuth.mockRestore();
      expect(storedLink()).toMatchObject({ status: 'pending', pending: { intervalSeconds: 10 } });
      expect(Date.parse(storedLink()!.pending!.nextPollAt)).toBeGreaterThan(Date.now() + 9000);
    });

    it('adds five seconds to the interval on slow_down', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'slow_down' } }));
      await sut.startLink(authStub.admin);
      makeDue();
      await expect(sut.getLink()).resolves.toMatchObject({ pending: { intervalSeconds: 10 } });
    });

    it.each([
      ['expired_token', 'expired'],
      ['access_denied', 'denied'],
    ])('ends the attempt on %s', async (error, result) => {
      serveLinking(() => ({ status: 400, body: { error } }));
      await sut.startLink(authStub.admin);
      makeDue();
      await expect(sut.getLink()).resolves.toMatchObject({ state: 'unlinked', linkResult: result, pending: null });
      expect(storedLink()?.pending).toBeUndefined();
    });

    it('ends a code that passed its expiry without asking the cloud', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      await sut.startLink(authStub.admin);
      const link = storedLink()!;
      metadata.set(SystemMetadataKey.FrameleafCloudLink, {
        ...link,
        pending: { ...link.pending!, expiresAt: new Date(0).toISOString() },
      });
      cloud.requests.length = 0;
      await expect(sut.getLink()).resolves.toMatchObject({ state: 'unlinked', linkResult: 'expired' });
      expect(cloud.requests).toHaveLength(0);
    });

    it('registers on approval with its own instance ID and keeps no secret', async () => {
      await linkNow();
      const link = storedLink()!;

      expect(link).toMatchObject({
        status: 'linked',
        instanceId: localInstanceId(),
        accountId: 'account-1',
        accountLabel: 'owner@example.test',
        dataRegion: 'eu',
        lastLinkResult: 'approved',
        oidc: { clientId: localInstanceId(), roleClaim: 'frameleaf_role', storageLabelClaim: '' },
        desired: { remoteAccess: false, cloudBackup: false },
      });
      expect(link.oidc).not.toHaveProperty('registrationEndpoint');
      const stored = JSON.stringify(link);
      expect(stored).not.toContain('link-token');
      expect(stored).not.toContain('device-code-1');
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudLinked, actorId: authStub.admin.user.id }),
      ]);
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ title: 'Server linked to Frameleaf' }),
      );
      await expect(sut.getStatus()).resolves.toMatchObject({
        state: 'linked',
        account: { id: 'account-1', label: 'owner@example.test' },
        signInClientId: localInstanceId(),
        linkRefusal: null,
      });
    });

    it('refuses a link response whose sign-in issuer is not on the configured cloud', async () => {
      serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
      const original = cloud.routes.get('POST /api/v1/instances')!;
      cloud.on('POST /api/v1/instances', async (request) => {
        const answer = await original(request);
        const body = answer.body as { oidc: Record<string, unknown> };
        return { ...answer, body: { ...body, oidc: { ...body.oidc, issuer: 'https://id.elsewhere.test' } } };
      });
      await sut.startLink(authStub.admin);
      makeDue();
      await sut.getLink();
      expect(storedLink()?.status).not.toBe('linked');
    });

    it('sends POST /v1/instances exactly as the golden request, with its own UUIDv7, and nothing else (FL-177)', async () => {
      serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
      await sut.startLink(authStub.admin);
      makeDue();
      await sut.getLink();

      const register = cloud.requests.find(({ path }) => path === '/api/v1/instances')!;
      expect(register.headers.authorization).toBe('Bearer link-token');
      expectRegistrationProof(register);
      const body = register.json();
      const golden = cloudContractFixture('instance/register-request.json');
      expect(Object.keys(body)).toEqual(Object.keys(golden));
      expect(Object.keys(body.jwk)).toEqual(Object.keys(golden.jwk));
      expect(body).toMatchObject({
        instanceId: localInstanceId(),
        name: expect.any(String),
        version: expect.any(String),
        platform: expect.any(String),
        jwk: { kty: 'OKP', crv: 'Ed25519', kid: expect.any(String) },
        bootId: expect.any(String),
        // FC-50 (CLD-201): this build proofs every call, so it declares `dpop` beside the golden set, and
        // FC-61: it runs the `entitlements.refresh` command; FL-301 (FC-91): it reads `backupPlan`; and it
        // applies the check-in's `logouts`
        capabilities: [...golden.capabilities, 'dpop', 'entitlements.refresh', 'backup.plan', 'oidc.logouts'],
        permissions: golden.permissions,
      });
      expect(body.instanceId).toMatch(/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
      // the cloud registers the sign-in client itself: no dynamic client registration, no redirect URIs
      expect(pathsCalled().filter((call) => call.startsWith('POST /api/v1/instances'))).toHaveLength(1);
      expect(pathsCalled().some((call) => call.endsWith('/reg'))).toBe(false);
      expect(JSON.stringify(body)).not.toContain('redirect');
    });

    it('registers with the boot id its check-ins then send (FL-177)', async () => {
      await sut.onBootstrap();
      serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      await sut.startLink(authStub.admin);
      makeDue();
      await sut.getLink();
      await sut.checkInNow();

      const registered = cloud.requests.find(({ path }) => path === '/api/v1/instances')!.json().bootId;
      const beat = cloud.requests.find(({ path }) => path === '/api/v1/instance/heartbeat')!.json().bootId;
      expect(registered).toBe((metadata.get(SystemMetadataKey.FrameleafBoot) as { bootId: string }).bootId);
      expect(beat).toBe(registered);
    });

    it('ignores an initial access token an older cloud still sends, and never registers a client', async () => {
      serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
      const original = cloud.routes.get('POST /api/v1/instances')!;
      cloud.on('POST /api/v1/instances', async (request) => {
        const answer = await original(request);
        const body = answer.body as { oidc: Record<string, unknown> };
        return {
          ...answer,
          body: {
            ...body,
            oidc: {
              ...body.oidc,
              initialAccessToken: 'initial-access-token',
              registrationEndpoint: `${cloud.url}/id/reg`,
            },
          },
        };
      });
      await sut.startLink(authStub.admin);
      makeDue();
      await sut.getLink();

      expect(storedLink()?.status).toBe('linked');
      expect(pathsCalled()).not.toContain('POST /id/reg');
      expect(JSON.stringify(storedLink())).not.toContain('initial-access-token');
    });

    it.each([
      [402, 'instance-limit', 'instance-limit', /no room for another server/],
      [403, 'instance_revoked', 'server-refused', /removed from your Frameleaf account, or the account is suspended/],
      [409, 'instance-id-taken', 'instance-id-taken', /or another one with its ID, is still registered/],
      [409, 'jwk_already_bound', 'key-already-linked', /identity directory was copied/],
    ])('explains a %s %s refusal of the registration and ends the attempt', async (status, code, refusal, message) => {
      serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
      cloud.on('POST /api/v1/instances', () => ({
        status,
        body: { code, message: 'refused', retryable: false, requestId: 'req_01J8ZK3M4N5P6Q7R' },
      }));
      await sut.startLink(authStub.admin);
      makeDue();

      await expect(sut.getLink()).resolves.toMatchObject({ state: 'unlinked', linkRefusal: refusal, pending: null });
      expect(storedLink()).toMatchObject({ status: 'unlinked', lastLinkRefusal: refusal });
      expect(storedLink()?.lastError).toMatch(message);

      // a new attempt starts clean
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      await expect(sut.startLink(authStub.admin)).resolves.toMatchObject({ state: 'pending', linkRefusal: null });
    });

    it('retries a registration nonce challenge once with the same link token (FL-178)', async () => {
      serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
      cloud.nonce = 'register-nonce-1';
      await sut.startLink(authStub.admin);
      makeDue();
      await sut.getLink();

      expect(storedLink()?.status).toBe('linked');
      const registers = cloud.requests.filter(({ path }) => path === '/api/v1/instances');
      expect(registers).toHaveLength(2);
      // the cloud checks the proof and its nonce before it consumes the link token
      expect(registers.map(({ headers }) => headers.authorization)).toEqual(['Bearer link-token', 'Bearer link-token']);
      expect(registers[1].dpop!.claims.nonce).toBe('register-nonce-1');
      expect(cloud.refusals).toEqual([{ path: '/api/v1/instances', status: 401, code: 'use_dpop_nonce' }]);
    });

    describe('region-mismatch (FC-18)', () => {
      const REGION_MESSAGE =
        "This Frameleaf account keeps its data in the EU, not North America. Link this server to an account in that region, or change the server's region setting to the EU and link again.";
      /** The cloud's 409 (instances.service.ts) until `refuse` is turned off, then the golden answer. */
      const serveRegionMismatch = () => {
        const state = { refuse: true };
        const original = cloud.routes.get('POST /api/v1/instances')!;
        cloud.on('POST /api/v1/instances', (request) =>
          state.refuse
            ? {
                status: 409,
                body: {
                  code: 'region-mismatch',
                  message: REGION_MESSAGE,
                  retryable: false,
                  data: { accountRegion: 'eu', requestedRegion: 'na' },
                  requestId: 'req_01J8ZK3M4N5P6Q7R',
                },
              }
            : original(request),
        );
        return state;
      };
      const registers = () => cloud.requests.filter(({ path }) => path === '/api/v1/instances');

      it('sends no dataRegion when no region was chosen (nothing offers a choice)', async () => {
        await linkNow();
        await sut.unlink(authStub.admin);
        cloud.requests.length = 0;
        serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
        await sut.startLink(authStub.admin);
        makeDue();
        await sut.getLink();
        expect(registers()).toHaveLength(1);
        expect(registers()[0].json()).not.toHaveProperty('dataRegion');
      });

      it('shows the cloud’s message, keeps the unspent link token and links in the account’s region', async () => {
        serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
        const state = serveRegionMismatch();
        await sut.startLink(authStub.admin);
        makeDue();

        const status = await sut.getLink();
        expect(status).toMatchObject({
          state: 'unlinked',
          pending: null,
          linkRefusal: 'region-mismatch',
          lastError: REGION_MESSAGE,
          regionMismatch: { accountRegion: 'eu', requestedRegion: 'na', canContinue: true },
        });
        // the held token is never returned
        expect(JSON.stringify(status)).not.toContain('link-token');
        expect(storedLink()?.heldLink).toMatchObject({ linkToken: 'link-token', accountRegion: 'eu' });
        expect(mocks.adminAudit.create).not.toHaveBeenCalled();

        // the device code is not polled again: the approval it gave is the held token
        cloud.requests.length = 0;
        makeDue();
        await sut.getLink();
        expect(cloud.requests).toHaveLength(0);

        state.refuse = false;
        await expect(sut.continueLink(authStub.admin)).resolves.toMatchObject({
          state: 'linked',
          dataRegion: 'eu',
          linkRefusal: null,
          regionMismatch: null,
        });
        expect(pathsCalled()).not.toContain('POST /id/device/auth');
        const [retry] = registers();
        expect(retry.headers.authorization).toBe('Bearer link-token');
        expectRegistrationProof(retry);
        expect(retry.json()).toMatchObject({ dataRegion: 'eu' });
        expect(storedLink()).not.toHaveProperty('heldLink');
        expect(JSON.stringify(storedLink())).not.toContain('link-token');
        expect(mocks.adminAudit.create).toHaveBeenCalledWith([
          expect.objectContaining({ action: AdminAuditAction.CloudLinked, actorId: authStub.admin.user.id }),
        ]);
      });

      it('keeps holding the token when the cloud refuses the region again', async () => {
        serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
        serveRegionMismatch();
        await sut.startLink(authStub.admin);
        makeDue();
        await sut.getLink();

        await expect(sut.continueLink(authStub.admin)).rejects.toThrow(REGION_MESSAGE);
        expect(storedLink()).toMatchObject({
          status: 'unlinked',
          lastLinkRefusal: 'region-mismatch',
          heldLink: { linkToken: 'link-token' },
        });
      });

      it('drops the held token when the cloud refuses it otherwise, on cancel and on a new attempt', async () => {
        serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
        serveRegionMismatch();
        await sut.startLink(authStub.admin);
        makeDue();
        await sut.getLink();

        await expect(sut.cancelLink()).resolves.toMatchObject({ state: 'unlinked', regionMismatch: null });
        expect(storedLink()).not.toHaveProperty('heldLink');
        await expect(sut.continueLink(authStub.admin)).rejects.toThrow('no refused link');

        await sut.startLink(authStub.admin);
        makeDue();
        await sut.getLink();
        expect(storedLink()?.heldLink).toBeDefined();
        serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
        await expect(sut.startLink(authStub.admin)).resolves.toMatchObject({ state: 'pending', regionMismatch: null });
        expect(storedLink()).not.toHaveProperty('heldLink');

        serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
        serveRegionMismatch();
        makeDue();
        await sut.getLink();
        expect(storedLink()?.heldLink).toBeDefined();
        cloud.on('POST /api/v1/instances', () => ({
          status: 401,
          body: { code: 'invalid_token', message: 'This link token was already used.' },
        }));
        await expect(sut.continueLink(authStub.admin)).rejects.toThrow();
        expect(storedLink()).toMatchObject({ status: 'unlinked' });
        expect(storedLink()).not.toHaveProperty('heldLink');
      });
    });

    it('cancels a pending code', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      await sut.startLink(authStub.admin);
      await expect(sut.cancelLink()).resolves.toMatchObject({ state: 'unlinked', pending: null });
    });

    it('refuses to start a second link while linked', async () => {
      await linkNow();
      await expect(sut.startLink(authStub.admin)).rejects.toThrow('already linked');
    });
  });

  describe('linking with a Frameleaf account during first-run setup (FL-708, FC-222)', () => {
    const LINK = '/id/v1/instances/link-with-password';
    /** The registration `POST /v1/instances` answers, as FC-222's 201 does, plus `account`. */
    const linked = (request: FakeCloudRequest) => {
      const { instance } = request.json();
      const answer = cloudContractFixture('instance/register-response.json');
      return {
        status: 201,
        body: {
          ...answer,
          instanceId: instance.instanceId,
          oidc: { ...answer.oidc, issuer: `${cloud.url}/id`, clientId: instance.instanceId },
          services: {},
          owner: {
            accountId: 'account-9',
            email: 'ada@example.test',
            label: 'Ada',
            dataRegion: instance.dataRegion ?? 'na',
          },
          account: { id: 'account-9', label: 'Ada', region: instance.dataRegion ?? 'na', created: true },
        },
      };
    };
    const challenge = (kind: 'email-code' | 'second-factor') => ({
      status: 202,
      body: { challengeId: 'c'.repeat(43), kind, expiresIn: 600 },
    });
    const refuse = (status: number, code: string, extra: Record<string, unknown> = {}) => ({
      status,
      body: { code, message: `refused: ${code}`, retryable: false, requestId: 'req_1', ...extra },
    });
    const create = {
      mode: 'create' as const,
      email: 'ada@example.test',
      password: 'a-password',
      name: 'Ada',
      consent: { tos: '2026-10-01.1', privacy: '2026-10-01.1' },
    };
    const signIn = { mode: 'sign-in' as const, email: 'ada@example.test', password: 'a-password' };
    /** The requests that reached the routes (each first had the identity origin's nonce challenge). */
    const linkRequests = () =>
      cloud.requests.filter(({ path, dpop }) => path.startsWith(LINK) && dpop?.claims.nonce === 'id-nonce');

    /** FC-222: a DPoP proof by the key being linked, for exactly this URL, with no Authorization header. */
    const expectLinkProof = (request: FakeCloudRequest, path: string) => {
      const identity = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(request.headers.authorization).toBeUndefined();
      expect(request.dpop!.claims).toMatchObject({ htm: 'POST', htu: `${cloud.url}${path}`, nonce: 'id-nonce' });
      expect(request.dpop!.jkt).toBe(identity.kid);
    };

    beforeEach(() => {
      // the identity origin always wants its own nonce (FC-222)
      cloud.nonce = 'id-nonce';
    });

    it('creates an account, takes the emailed code and links straight away, with no approval code', async () => {
      cloud.on(`POST ${LINK}`, () => challenge('email-code'));
      cloud.on(`POST ${LINK}/${'c'.repeat(43)}/verify`, (request) =>
        request.json().code === '123456'
          ? linked(cloud.requests.find(({ path }) => path === LINK)!)
          : refuse(400, 'code-invalid'),
      );

      const started = await sut.linkWithAccount(authStub.admin, create);
      expect(started).toMatchObject({
        outcome: 'code-needed',
        challenge: { challengeId: 'c'.repeat(43), kind: 'email-code' },
        refusal: null,
        status: { state: 'unlinked' },
      });
      const [start] = linkRequests();
      expectLinkProof(start, LINK);
      expect(cloud.refusals).toContainEqual({ path: LINK, status: 401, code: 'use_dpop_nonce' });
      expect(start.json()).toEqual({
        mode: 'create',
        email: 'ada@example.test',
        password: 'a-password',
        name: 'Ada',
        consent: { tos: '2026-10-01.1', privacy: '2026-10-01.1' },
        instance: expect.objectContaining({
          instanceId: localInstanceId(),
          version: expect.any(String),
          capabilities: expect.any(Array),
          jwk: expect.objectContaining({ kid: start.dpop!.jkt }),
        }),
      });
      expect(start.json().instance).not.toHaveProperty('dataRegion');
      expect(pathsCalled()).not.toContain('POST /id/device/auth');

      const done = await sut.verifyAccountLink(authStub.admin, { challengeId: 'c'.repeat(43), code: '123456' });
      expect(done).toMatchObject({
        outcome: 'linked',
        challenge: null,
        status: { state: 'linked', account: expect.objectContaining({ label: 'Ada' }) },
      });
      expectLinkProof(linkRequests().at(-1)!, `${LINK}/${'c'.repeat(43)}/verify`);
      expect(storedLink()).toMatchObject({ status: 'linked', accountId: 'account-9', instanceId: localInstanceId() });
      // the password is never kept
      expect(JSON.stringify(metadata.values().toArray())).not.toContain('a-password');
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudLinked, actorId: authStub.admin.user.id }),
      ]);
    });

    it('signs in and links at once; another region is only used when the administrator chose it', async () => {
      cloud.on(`POST ${LINK}`, (request) =>
        request.json().instance.dataRegion === 'eu'
          ? linked(request)
          : refuse(409, 'region-mismatch', { data: { accountRegion: 'eu', requestedRegion: 'na' } }),
      );
      await expect(sut.linkWithAccount(authStub.admin, signIn)).resolves.toMatchObject({
        outcome: 'refused',
        refusal: 'region-mismatch',
        accountRegion: 'eu',
        message: 'refused: region-mismatch',
        status: { state: 'unlinked' },
      });
      expect(linkRequests()).toHaveLength(1);
      await expect(sut.linkWithAccount(authStub.admin, { ...signIn, dataRegion: 'eu' })).resolves.toMatchObject({
        outcome: 'linked',
        accountRegion: null,
        status: { state: 'linked', dataRegion: 'eu' },
      });
      expect(linkRequests()[1].json()).toMatchObject({ mode: 'sign-in', instance: { dataRegion: 'eu' } });
      expect(linkRequests()[1].json()).not.toHaveProperty('name');
    });

    it('asks for the authenticator code when the account has one', async () => {
      cloud.on(`POST ${LINK}`, () => challenge('second-factor'));
      await expect(sut.linkWithAccount(authStub.admin, signIn)).resolves.toMatchObject({
        outcome: 'code-needed',
        challenge: { kind: 'second-factor' },
      });
    });

    it.each([
      [refuse(401, 'invalid-credentials'), 'invalid-credentials'],
      [refuse(403, 'email-unverified'), 'email-unverified'],
      [refuse(409, 'email-taken'), 'email-taken'],
      [refuse(422, 'password-too-short'), 'password-too-short'],
      [refuse(422, 'request-invalid', { detail: 'password-breached' }), 'password-breached'],
      [refuse(409, 'consent-version-outdated'), 'consent-outdated'],
      [refuse(403, 'forbidden'), 'account-refused'],
      [refuse(409, 'jwk_already_bound'), 'key-already-linked'],
      [refuse(503, 'service-paused', { retryable: true }), 'paused'],
      [{ ...refuse(500, 'internal'), status: 500 }, 'unavailable'],
    ])('says why the cloud refused (%#), and leaves this server unlinked', async (answer, refusal) => {
      cloud.on(`POST ${LINK}`, () => answer);
      await expect(sut.linkWithAccount(authStub.admin, signIn)).resolves.toMatchObject({
        outcome: 'refused',
        refusal,
        status: { state: 'unlinked' },
      });
      expect(storedLink()?.status ?? 'unlinked').toBe('unlinked');
      expect(mocks.adminAudit.create).not.toHaveBeenCalled();
    });

    it('passes on how many codes are left, and when to try again', async () => {
      cloud.on(`POST ${LINK}/abc/verify`, () => refuse(400, 'code-invalid', { data: { attemptsLeft: 3 } }));
      await expect(
        sut.verifyAccountLink(authStub.admin, { challengeId: 'abc', code: '000000' }),
      ).resolves.toMatchObject({
        refusal: 'code-invalid',
        attemptsLeft: 3,
      });
      cloud.on(`POST ${LINK}/abc/verify`, () => ({
        ...refuse(429, 'rate-limited'),
        headers: { 'retry-after': '120' },
      }));
      await expect(
        sut.verifyAccountLink(authStub.admin, { challengeId: 'abc', code: '000000' }),
      ).resolves.toMatchObject({
        refusal: 'rate-limited',
        retryAfterSeconds: 120,
      });
      cloud.on(`POST ${LINK}/abc/verify`, () => refuse(404, 'not-found'));
      await expect(
        sut.verifyAccountLink(authStub.admin, { challengeId: 'abc', code: '000000' }),
      ).resolves.toMatchObject({
        refusal: 'code-expired',
      });
    });

    it('is for first-run setup only: after setup, linking keeps the approval code', async () => {
      metadata.set(SystemMetadataKey.FrameleafSetup, { completed: true });
      await expect(sut.linkWithAccount(authStub.admin, signIn)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(sut.verifyAccountLink(authStub.admin, { challengeId: 'abc', code: '1' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(sut.getAccountLinkConsents()).rejects.toBeInstanceOf(ForbiddenException);
      expect(linkRequests()).toHaveLength(0);
    });

    it('never sends a password to a Frameleaf Cloud reached over plain HTTP, except on this machine', async () => {
      const repository = (sut as unknown as { frameleafCloudRepository: FrameleafCloudRepository })
        .frameleafCloudRepository;
      const real = await repository.discovery(cloud.url);
      vi.spyOn(repository, 'discovery').mockResolvedValue({ ...real, issuer: 'http://id.frameleaf.example' });
      await expect(sut.linkWithAccount(authStub.admin, signIn)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(cloud.requests.filter(({ path }) => path.startsWith(LINK))).toHaveLength(0);
    });

    it('needs a name and the statements shown for a new account, in the request contract', () => {
      expect(CloudAccountLinkSchema.safeParse(create).success).toBe(true);
      expect(CloudAccountLinkSchema.safeParse({ ...create, consent: undefined }).success).toBe(false);
      expect(CloudAccountLinkSchema.safeParse({ ...create, name: undefined }).success).toBe(false);
      expect(CloudAccountLinkSchema.safeParse(signIn).success).toBe(true);
    });

    it('calls a missing start route unavailable, not an expired code', async () => {
      cloud.on(`POST ${LINK}`, () => refuse(404, 'not-found'));
      await expect(sut.linkWithAccount(authStub.admin, signIn)).resolves.toMatchObject({ refusal: 'unavailable' });
    });

    it('reads the statements a new account agrees to, without a proof', async () => {
      cloud.on('GET /id/v1/account/sign-up/consents', () => ({
        status: 200,
        body: {
          tos: { version: '2026-10-01.1', text: 'I agree to the Terms.', document: { title: 'Terms' } },
          privacy: { version: '2026-10-01.2', text: 'I read the privacy notice.', document: {} },
        },
      }));
      await expect(sut.getAccountLinkConsents()).resolves.toEqual({
        tos: { version: '2026-10-01.1', text: 'I agree to the Terms.' },
        privacy: { version: '2026-10-01.2', text: 'I read the privacy notice.' },
      });
      expect(cloud.requests.find(({ path }) => path.endsWith('/consents'))!.dpop).toBeNull();
    });
  });

  describe('setting up a new server from the Frameleaf app (FL-292)', () => {
    const phone = { ip: '192.168.1.40', via: null };
    const refusal = (code: string) => expect.objectContaining({ response: expect.objectContaining({ code }) });
    const savedServerName = () =>
      (metadata.get(SystemMetadataKey.SystemConfig) as { server?: { name?: string } } | undefined)?.server?.name;

    beforeEach(() => {
      mocks.user.getAdmin.mockResolvedValue(void 0);
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
    });

    it('links with the app’s link token, under the chosen name', async () => {
      const claimed = await sut.claimNewServer({ linkToken: 'fll_app_token_123', serverName: 'Home Server' }, phone);
      expect(claimed).toEqual({ instanceId: localInstanceId(), account: expect.any(String) });

      const register = cloud.requests.find(({ path }) => path === '/api/v1/instances')!;
      expect(register.headers['x-frameleaf-link-token']).toBe('fll_app_token_123');
      expect(register.json().name).toBe('Home Server');
      expectRegistrationProof(register);
      expect(storedLink()).toMatchObject({ status: 'linked', accountId: 'account-1' });
      expect(JSON.stringify(storedLink())).not.toContain('fll_app_token_123');
      expect(savedServerName()).toBe('Home Server');
      // linked now: a second claim is refused
      await expect(sut.claimNewServer({ linkToken: 'fll_app_token_456' }, phone)).rejects.toEqual(
        refusal('setup_already_linked'),
      );
    });

    it('leaves the server name as it was when Frameleaf Cloud does not link, and saves it on a retry that links (FL-304)', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, { server: { name: 'Before' } });
      const dto = { linkToken: 'fll_app_token_123', serverName: 'Home Server' };

      for (const [answer, code] of [
        [{ status: 401, body: { error: 'invalid_token' } }, 'setup_link_token_used'],
        [{ status: 503, body: { error: 'unavailable' } }, 'setup_link_failed'],
      ] as const) {
        cloud.on('POST /api/v1/instances', () => answer);
        await expect(
          sut.claimNewServer({ ...dto, linkToken: `${dto.linkToken}_${answer.status}` }, phone),
        ).rejects.toEqual(refusal(code));
        // Frameleaf Cloud was asked under the chosen name, and nothing of it stayed on the server
        expect(cloud.requests.findLast(({ path }) => path === '/api/v1/instances')!.json().name).toBe('Home Server');
        expect(savedServerName()).toBe('Before');
        expect(metadata.get(SystemMetadataKey.SystemConfigHistory)).toBeUndefined();
        expect(mocks.event.emit).not.toHaveBeenCalledWith('ConfigUpdate', expect.anything());
        expect(storedLink()?.status).not.toBe('linked');
      }

      // a retry, once Frameleaf Cloud links
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      await expect(sut.claimNewServer(dto, phone)).resolves.toMatchObject({ instanceId: localInstanceId() });
      expect(savedServerName()).toBe('Home Server');
      expect(mocks.event.emit).toHaveBeenCalledWith('ConfigUpdate', expect.anything());
    });

    it('refuses over remote access and once set up', async () => {
      const dto = { linkToken: 'fll_app_token_123' };
      for (const client of [
        { ip: '203.0.113.7', via: null },
        { ip: phone.ip, via: 'relay' as const },
        { ip: phone.ip, via: 'wan' as const },
      ]) {
        await expect(sut.claimNewServer(dto, client)).rejects.toEqual(refusal('setup_lan_only'));
      }
      mocks.user.getAdmin.mockResolvedValue(admin as never);
      await expect(sut.claimNewServer(dto, phone)).rejects.toEqual(refusal('setup_complete'));
      expect(cloud.requests.filter(({ path }) => path === '/api/v1/instances')).toHaveLength(0);
    });

    it('refuses without Frameleaf Cloud, when already linked, and a used link token', async () => {
      cloudUrl = null;
      await expect(sut.claimNewServer({ linkToken: 'fll_app_token_123' }, phone)).rejects.toEqual(
        refusal('setup_cloud_unavailable'),
      );
      cloudUrl = cloud.url;

      cloud.on('POST /api/v1/instances', () => ({ status: 401, body: { error: 'invalid_token' } }));
      await expect(sut.claimNewServer({ linkToken: 'fll_app_token_123' }, phone)).rejects.toEqual(
        refusal('setup_link_token_used'),
      );
      await expect(sut.claimNewServer({ linkToken: 'fll_app_token_123' }, phone)).rejects.toEqual(
        refusal('setup_link_token_used'),
      );

      metadata.set(SystemMetadataKey.FrameleafCloudLink, { status: 'linked', cloudUrl: cloud.url, instanceId: 'x' });
      await expect(sut.claimNewServer({ linkToken: 'fll_app_token_789' }, phone)).rejects.toEqual(
        refusal('setup_already_linked'),
      );
    });

    it('connects the administrator who linked an existing server to the approving Frameleaf account', async () => {
      mocks.user.get.mockResolvedValue({ ...admin, email: 'admin@example.test' } as never);
      mocks.frameleafAccount.getLinkByUser.mockResolvedValue(void 0);
      mocks.frameleafAccount.getLinkBySub.mockResolvedValue(void 0);
      await linkNow();
      expect(mocks.frameleafAccount.upsertLink).toHaveBeenCalledWith({
        userId: admin.id,
        sub: 'account-1',
        email: 'owner@example.test',
        emailVerified: true,
        role: 'admin',
        autoRegistered: false,
        access: 'owner',
      });
    });

    it('refuses a malformed link token with its own code', async () => {
      for (const linkToken of ['not-a-link-token', 'fll_short', 'fll_has spaces in it']) {
        await expect(sut.claimNewServer({ linkToken }, phone)).rejects.toEqual(refusal('setup_link_token_invalid'));
      }
      expect(cloud.requests.filter(({ path }) => path === '/api/v1/instances')).toHaveLength(0);
    });
  });

  describe('heartbeat cron tick', () => {
    const tick = async () => {
      await sut.onBootstrap();
      const { onTick } = mocks.cron.create.mock.calls.find(([{ name }]) => name === 'frameleafHeartbeat')![0];
      mocks.job.queue.mockClear();
      mocks.job.clearRepeatedFailures.mockResolvedValue(0);
      await (onTick as () => Promise<void>)();
      await new Promise((resolve) => setImmediate(resolve));
    };

    it('checks in nothing on a server that never linked', async () => {
      const handle = vi.spyOn(sut, 'handleHeartbeat');
      await tick();
      expect(handle).not.toHaveBeenCalled();
      expect(mocks.job.clearRepeatedFailures).toHaveBeenCalledWith(JobName.FrameleafHeartbeat);
    });

    it('checks in from the tick itself while linked, never behind the job queue (FL-2187)', async () => {
      metadata.set(SystemMetadataKey.FrameleafCloudLink, { status: 'linked', cloudUrl: cloud.url, instanceId: 'x' });
      const handle = vi.spyOn(sut, 'handleHeartbeat').mockResolvedValue(JobStatus.Success);
      await tick();
      expect(handle).toHaveBeenCalledTimes(1);
      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.FrameleafHeartbeat }));
    });

    it('stops listing earlier failed check-ins once one works again, and only then', async () => {
      metadata.set(SystemMetadataKey.FrameleafCloudLink, { status: 'linked', cloudUrl: cloud.url, instanceId: 'x' });
      const handle = vi.spyOn(sut, 'handleHeartbeat').mockResolvedValue(JobStatus.Failed);
      await tick();
      handle.mockResolvedValue(JobStatus.Skipped);
      await tick();
      expect(mocks.job.clearRepeatedFailures).not.toHaveBeenCalled();
      handle.mockResolvedValue(JobStatus.Success);
      await tick();
      expect(mocks.job.clearRepeatedFailures).toHaveBeenCalledWith(JobName.FrameleafHeartbeat);
    });

    it('skips a tick while the last check-in is still running (FL-2187)', async () => {
      metadata.set(SystemMetadataKey.FrameleafCloudLink, { status: 'linked', cloudUrl: cloud.url, instanceId: 'x' });
      let finish!: () => void;
      const handle = vi
        .spyOn(sut, 'handleHeartbeat')
        .mockReturnValue(new Promise((resolve) => (finish = () => resolve(JobStatus.Success))));
      await sut.onBootstrap();
      const { onTick } = mocks.cron.create.mock.calls.findLast(([{ name }]) => name === 'frameleafHeartbeat')![0];
      void (onTick as () => void)();
      await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
      void (onTick as () => void)();
      await new Promise((resolve) => setImmediate(resolve));
      expect(handle).toHaveBeenCalledTimes(1);
      finish();
      await new Promise((resolve) => setImmediate(resolve));
      void (onTick as () => void)();
      await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(2));
    });
  });

  describe('headless link token (FL-155)', () => {
    it('links once with X-Frameleaf-Link-Token and never sends the same token again', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      linkToken = 'fll_headless_token_1';
      await sut.onBootstrap();

      const register = cloud.requests.find(({ path }) => path === '/api/v1/instances')!;
      expect(register.headers['x-frameleaf-link-token']).toBe('fll_headless_token_1');
      expect(register.headers.authorization).toBeUndefined();
      expectRegistrationProof(register);
      expect(storedLink()?.status).toBe('linked');
      expect(JSON.stringify(storedLink())).not.toContain('fll_headless_token_1');

      // unlinked later, the same token on a later boot does nothing
      metadata.set(SystemMetadataKey.FrameleafCloudLink, { ...storedLink()!, status: 'unlinked' });
      cloud.requests.length = 0;
      await sut.onBootstrap();
      expect(cloud.requests).toHaveLength(0);
      expect(mocks.logger.log).toHaveBeenCalledWith(expect.stringContaining('already used once'));
    });

    it('retries a headless registration nonce challenge once with the same link token (FL-178)', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      cloud.nonce = 'register-nonce-2';
      linkToken = 'fll_headless_token_3';
      await sut.onBootstrap();

      expect(storedLink()?.status).toBe('linked');
      const registers = cloud.requests.filter(({ path }) => path === '/api/v1/instances');
      expect(registers.map(({ headers }) => headers['x-frameleaf-link-token'])).toEqual([
        'fll_headless_token_3',
        'fll_headless_token_3',
      ]);
      expect(registers[1].dpop!.claims.nonce).toBe('register-nonce-2');
    });

    it('keeps a link token the cloud refused while links are paused, and tries it at the next start (FC-62)', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      let paused = true;
      const register = (request: FakeCloudRequest) => {
        const { instanceId } = request.json();
        const answer = cloudContractFixture('instance/register-response.json');
        return {
          status: 200,
          body: {
            ...answer,
            instanceId,
            oidc: { ...answer.oidc, issuer: `${cloud.url}/id`, clientId: instanceId },
            owner: { accountId: 'account-1', email: 'owner@example.test', dataRegion: 'eu' },
          },
        };
      };
      cloud.on('POST /api/v1/instances', (request) =>
        paused
          ? {
              status: 503,
              headers: { 'Retry-After': '300' },
              body: { code: 'service-paused', message: 'Linking is paused until 18:00 UTC.', retryable: true },
            }
          : register(request),
      );
      linkToken = 'fll_headless_token_paused';
      await sut.onBootstrap();
      expect(storedLink()).toMatchObject({ status: 'unlinked', lastError: 'Linking is paused until 18:00 UTC.' });
      expect(storedLink()?.usedLinkTokens ?? []).toHaveLength(0);

      paused = false;
      await sut.onBootstrap();
      expect(storedLink()?.status).toBe('linked');
    });

    it('ends an approved code with the cloud’s own message while links are paused (FC-62)', async () => {
      serveLinking(() => ({ status: 200, body: { access_token: 'link-token', expires_in: 600 } }));
      cloud.on('POST /api/v1/instances', () => ({
        status: 503,
        body: { code: 'service-paused', message: 'Linking is paused until 18:00 UTC.', retryable: true },
      }));
      await sut.startLink(authStub.admin);
      makeDue();
      await sut.getLink();
      expect(storedLink()).toMatchObject({ status: 'unlinked', lastError: 'Linking is paused until 18:00 UTC.' });
      expect(storedLink()?.pending).toBeUndefined();
    });

    it('logs a region-mismatch clearly and does not burn the token (FC-18)', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      const message = 'This Frameleaf account keeps its data in the EU, not North America.';
      let refuse = true;
      const original = cloud.routes.get('POST /api/v1/instances')!;
      cloud.on('POST /api/v1/instances', (request) =>
        refuse
          ? {
              status: 409,
              body: {
                code: 'region-mismatch',
                message,
                retryable: false,
                data: { accountRegion: 'eu', requestedRegion: 'na' },
              },
            }
          : original(request),
      );
      linkToken = 'fll_headless_token_region';
      await sut.onBootstrap();

      const register = cloud.requests.find(({ path }) => path === '/api/v1/instances')!;
      expect(register.json()).not.toHaveProperty('dataRegion');
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('keeps its data in region eu'));
      expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining(message));
      expect(storedLink()).toMatchObject({
        status: 'unlinked',
        lastError: message,
        lastLinkRefusal: 'region-mismatch',
      });
      expect(storedLink()?.usedLinkTokens ?? []).toHaveLength(0);
      expect(JSON.stringify(storedLink())).not.toContain('fll_headless_token_region');
      await expect(sut.getStatus()).resolves.toMatchObject({
        linkRefusal: 'region-mismatch',
        lastError: message,
        regionMismatch: { accountRegion: 'eu', requestedRegion: 'na', canContinue: false },
      });

      // the same token is tried again at the next start
      refuse = false;
      cloud.requests.length = 0;
      await sut.onBootstrap();
      expect(cloud.requests.find(({ path }) => path === '/api/v1/instances')!.headers['x-frameleaf-link-token']).toBe(
        'fll_headless_token_region',
      );
      expect(storedLink()?.status).toBe('linked');
    });

    it('records a token the cloud refuses and does not retry it', async () => {
      serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
      cloud.on('POST /api/v1/instances', () => ({
        status: 401,
        body: { code: 'invalid-link-token', message: 'expired' },
      }));
      linkToken = 'fll_headless_token_2';
      await sut.onBootstrap();
      expect(storedLink()).toMatchObject({ status: 'unlinked', lastError: expect.stringContaining('link token') });
      cloud.requests.length = 0;
      await sut.onBootstrap();
      expect(cloud.requests).toHaveLength(0);
    });

    describe('a start that stops before the link is saved (FL-433)', () => {
      /** Frameleaf Cloud's single-use rule: a token it accepted once is refused with 401 from then on. */
      let spent: Set<string>;
      /** What the server had saved when Frameleaf Cloud received the registration. */
      let atSend: FrameleafCloudLink | undefined;
      const registrations = () => cloud.requests.filter(({ path }) => path === '/api/v1/instances');
      /** The process died: only what was saved at that moment survives into the next start. */
      const crashTo = (saved: FrameleafCloudLink | undefined) => {
        metadata.set(SystemMetadataKey.FrameleafCloudLink, structuredClone(saved));
        cloud.requests.length = 0;
      };

      beforeEach(() => {
        serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));
        spent = new Set();
        atSend = undefined;
        const register = cloud.routes.get('POST /api/v1/instances')!;
        cloud.on('POST /api/v1/instances', (request) => {
          atSend = structuredClone(storedLink());
          const token = request.headers['x-frameleaf-link-token'] as string;
          if (spent.has(token)) {
            return { status: 401, body: { code: 'invalid_token', message: 'already used', retryable: false } };
          }
          spent.add(token);
          return register(request);
        });
        cloud.on('DELETE /api/v1/instance', () => ({ status: 204, body: {} }));
        linkToken = 'fll_headless_token_crash';
      });

      it('sends the same token again when the start stopped before Frameleaf Cloud took it', async () => {
        // Frameleaf Cloud never saw it (the e2e-fork receipt: used_at NULL, no instance row)
        cloud.on('POST /api/v1/instances', () => {
          atSend = structuredClone(storedLink());
          return { status: 503, body: { code: 'unavailable', message: 'down', retryable: true } };
        });
        await sut.onBootstrap();
        crashTo(atSend);
        serveLinking(() => ({ status: 400, body: { error: 'authorization_pending' } }));

        await sut.onBootstrap();
        expect(registrations().map(({ headers }) => headers['x-frameleaf-link-token'])).toEqual([
          'fll_headless_token_crash',
        ]);
        expect(storedLink()).toMatchObject({ status: 'linked', accountId: 'account-1' });
        expect(storedLink()?.pendingLinkToken).toBeUndefined();
        expect(JSON.stringify(storedLink())).not.toContain('fll_headless_token_crash');
        // spent only now: a later start never sends it again
        metadata.set(SystemMetadataKey.FrameleafCloudLink, { ...storedLink()!, status: 'unlinked' });
        cloud.requests.length = 0;
        await sut.onBootstrap();
        expect(registrations()).toHaveLength(0);
      });

      it('keeps the token when the registration got no answer, and links with it at the next start', async () => {
        const requestJson = vi.spyOn(FrameleafCloudRepository.prototype, 'requestJson');
        requestJson.mockRejectedValueOnce(new TypeError('fetch failed'));
        await sut.onBootstrap();
        requestJson.mockRestore();
        expect(storedLink()).toMatchObject({ status: 'unlinked', lastError: expect.stringContaining('next start') });
        expect(storedLink()?.usedLinkTokens ?? []).toHaveLength(0);

        await sut.onBootstrap();
        expect(storedLink()).toMatchObject({ status: 'linked', accountId: 'account-1' });
      });

      it('recognises its own link when Frameleaf Cloud accepted it but the start stopped before saving it', async () => {
        await sut.onBootstrap();
        expect(storedLink()?.status).toBe('linked');
        // the server died after Frameleaf Cloud answered and before the link was saved
        crashTo(atSend);
        expect(storedLink()).toMatchObject({ status: 'unlinked', pendingLinkToken: { hash: expect.any(String) } });

        await sut.onBootstrap();
        // the same token once more, refused as used; this server's own key proves the link is its own,
        // so the unfinished link is undone in Frameleaf Cloud and a new token links it again
        expect(registrations()).toHaveLength(1);
        expect(pathsCalled()).toContain('DELETE /api/v1/instance');
        expect(storedLink()).toMatchObject({
          status: 'unlinked',
          lastError: expect.stringContaining('stopped before it saved the link'),
        });
        expect(storedLink()?.usedLinkTokens).toHaveLength(1);
        expect(storedLink()?.pendingLinkToken).toBeUndefined();
        expect(mocks.logger.error).toHaveBeenCalledWith(expect.stringContaining('Create a new link token'));

        cloud.requests.length = 0;
        await sut.onBootstrap();
        expect(cloud.requests).toHaveLength(0);
      });

      it('links with the original answer when Frameleaf Cloud replays an exact repeat registration', async () => {
        // frameleaf-cloud aj/instance-register-replay: the same token, instance id and key get the original answer
        const original = cloud.routes.get('POST /api/v1/instances')!;
        const answers = new Map<string, { identity: string; answer: FakeCloudAnswer }>();
        cloud.on('POST /api/v1/instances', async (request) => {
          const token = request.headers['x-frameleaf-link-token'] as string;
          const identity = `${request.json().instanceId}:${request.dpop?.jkt}`;
          const replay = answers.get(token);
          if (replay) {
            atSend = structuredClone(storedLink());
            return replay.identity === identity
              ? replay.answer
              : { status: 401, body: { code: 'invalid_token', message: 'already used', retryable: false } };
          }
          const answer = await original(request);
          answers.set(token, { identity, answer });
          return answer;
        });
        await sut.onBootstrap();
        const first = cloud.requests.find(({ path }) => path === '/api/v1/instances')!;
        crashTo(atSend);

        await sut.onBootstrap();
        // the same registration again first (same token, instance id and key), and nothing undone
        const [again] = registrations();
        expect(again.headers['x-frameleaf-link-token']).toBe('fll_headless_token_crash');
        expect(again.json().instanceId).toBe(first.json().instanceId);
        expect(again.dpop!.jkt).toBe(first.dpop!.jkt);
        expect(pathsCalled()).not.toContain('DELETE /api/v1/instance');
        expect(storedLink()).toMatchObject({
          status: 'linked',
          instanceId: localInstanceId(),
          accountId: 'account-1',
        });
        expect(storedLink()?.usedLinkTokens).toHaveLength(1);
        expect(storedLink()?.pendingLinkToken).toBeUndefined();
      });

      it('records a token that someone else used without touching any link', async () => {
        spent.add('fll_headless_token_crash');
        cloud.on('POST /id/token', () => ({ status: 401, body: { error: 'invalid_client' } }));
        // an earlier start sent it and stopped
        metadata.set(SystemMetadataKey.FrameleafCloudLink, {
          status: 'unlinked',
          cloudUrl: cloud.url,
          pendingLinkToken: { hash: 'other' },
        });
        await sut.onBootstrap();
        expect(pathsCalled()).not.toContain('DELETE /api/v1/instance');
        expect(storedLink()).toMatchObject({ status: 'unlinked', lastError: expect.stringContaining('link token') });
        expect(storedLink()?.usedLinkTokens).toHaveLength(1);
      });

      it('lets the Frameleaf app retry its token after a start that stopped before Frameleaf Cloud took it', async () => {
        mocks.user.getAdmin.mockResolvedValue(void 0);
        const phone = { ip: '192.168.1.40', via: null };
        const requestJson = vi.spyOn(FrameleafCloudRepository.prototype, 'requestJson');
        requestJson.mockRejectedValueOnce(new TypeError('fetch failed'));
        await expect(sut.claimNewServer({ linkToken: 'fll_app_token_crash' }, phone)).rejects.toBeDefined();
        requestJson.mockRestore();
        expect(storedLink()?.usedLinkTokens ?? []).toHaveLength(0);
        await expect(sut.claimNewServer({ linkToken: 'fll_app_token_crash' }, phone)).resolves.toMatchObject({
          instanceId: localInstanceId(),
        });
      });
    });
  });

  describe('heartbeat (FL-155)', () => {
    beforeEach(async () => {
      await linkNow();
    });

    it('sends exactly the fields the "What this server sends" panel lists', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: { nextHeartbeatSec: 120 } }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      const beat = cloud.requests.find(({ path }) => path === '/api/v1/instance/heartbeat')!;
      // FL-178: a DPoP-bound token and a proof by the identity key, with ath
      const kid = (metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity).kid;
      expect(beat.headers.authorization).toMatch(/^DPoP ey/);
      expect(tokenNameOf(beat)).toBe('api-token');
      expect(beat.dpop).toMatchObject({
        jkt: kid,
        claims: { htm: 'POST', htu: `${cloud.url}/api/v1/instance/heartbeat`, ath: expect.any(String) },
      });
      const token = cloud.requests.find(({ path }) => path === '/id/token')!;
      expect(token.dpop!.jkt).toBe(kid);
      expect(assertionKidOf(token)).toBe(kid);
      expect(token.dpop!.claims).not.toHaveProperty('ath');
      expect(Object.keys(beat.json())).toEqual([...HEARTBEAT_FIELDS]);
      expect((await sut.getStatus()).heartbeatFields).toEqual(Object.keys(beat.json()));
      const nextAt = Date.parse(storedLink()!.heartbeat!.nextAt!);
      expect(nextAt - Date.now()).toBeGreaterThan(110_000);
      expect(nextAt - Date.now()).toBeLessThan(151_000);
    });

    it('reports direct connections whenever the edge worker serves them, whatever the saved mode (FL-437)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      const lastBeat = () => cloud.requests.findLast(({ path }) => path === '/api/v1/instance/heartbeat')!.json();
      const edge = (direct: Record<string, unknown>) =>
        metadata.set(SystemMetadataKey.FrameleafRemoteAccess, {
          status: 'ready',
          bootId: 'boot-1',
          updatedAt: new Date().toISOString(),
          reason: 'The relay comes with a Frameleaf Cloud plan. Without one, this server is reached directly.',
          names: { instanceId: storedLink()!.instanceId },
          relay: { connected: false, needsPlan: true },
          direct: { listening: true, port: 2443, mapping: null, cgnatSuspected: false, ...direct },
          candidates: [],
        });
      // the saved mode is "Relay only"; a Server licence without a plan is served direct anyway
      metadata.set(SystemMetadataKey.SystemConfig, {
        ...(metadata.get(SystemMetadataKey.SystemConfig) as object | undefined),
        frameleafCloud: { remoteAccess: { enabled: true, mode: 'relay' } },
      });
      clearConfigCache();

      edge({ allowWan: true });
      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().remoteAccess).toMatchObject({ enabled: true, relayConnected: false, direct: true });

      // relay only, really served that way
      edge({ allowWan: false });
      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().remoteAccess).toMatchObject({ direct: false });

      // nothing listening: never direct
      edge({ allowWan: true, listening: false });
      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().remoteAccess).toMatchObject({ direct: false });

      // an edge state from before FL-437 follows the saved mode
      edge({});
      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().remoteAccess).toMatchObject({ direct: false });
    });

    it('publishes the home-network fallback when remote access is off, unless LAN discovery is off (FL-218)', async () => {
      const env = mocks.config.getEnv();
      mocks.config.getEnv.mockReturnValue({
        ...env,
        port: 2283,
        frameleafCloud: { ...env.frameleafCloud, localUrl: 'http://192.168.1.20:2290' },
      });
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      const lastBeat = () => cloud.requests.findLast(({ path }) => path === '/api/v1/instance/heartbeat')!.json();

      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().endpoints).toEqual([{ kind: 'local', url: 'http://192.168.1.20:2290' }]);
      expect(lastBeat().remoteAccess).toMatchObject({ enabled: false, relayConnected: false });

      const config = metadata.get(SystemMetadataKey.SystemConfig) as Record<string, unknown> | undefined;
      metadata.set(SystemMetadataKey.SystemConfig, { ...config, server: { lanDiscovery: false } });
      clearConfigCache();
      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().endpoints).toEqual([]);
    });

    it('publishes the owner’s own HTTPS address for a Buddy pairing without a plan (FL-434)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      const lastBeat = () => cloud.requests.findLast(({ path }) => path === '/api/v1/instance/heartbeat')!.json();
      const setExternalDomain = (externalDomain: string) => {
        const config = metadata.get(SystemMetadataKey.SystemConfig) as Record<string, unknown> | undefined;
        metadata.set(SystemMetadataKey.SystemConfig, { ...config, server: { lanDiscovery: false, externalDomain } });
        clearConfigCache();
      };
      const self = storedLink()!.instanceId!;
      const peer = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e52';
      const key = { kty: 'OKP', crv: 'Ed25519', x: 'a'.repeat(43) };
      const vault = {
        vaultId: '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e54',
        sourceInstanceId: peer,
        destinationInstanceId: self,
        sourceKey: key,
        destinationKey: key,
        quotaBytes: 10 * 1024 ** 3,
        retention: { days: 30, monthly: 12 },
      };
      const writePairing = async (state: 'pending' | 'active') => {
        await mkdir(join(identityDir, 'buddy'), { recursive: true });
        await writeFile(
          join(identityDir, 'buddy', 'state.json'),
          JSON.stringify({
            version: 1,
            settings: { directory: '/buddy-host', quotaBytes: 10 * 1024 ** 3 },
            pairing: {
              version: 1,
              pairId: '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e53',
              state,
              readUntil: null,
              vaults: [
                vault,
                {
                  ...vault,
                  vaultId: '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e55',
                  sourceInstanceId: self,
                  destinationInstanceId: peer,
                },
              ],
            },
          }),
        );
      };

      setExternalDomain('https://photos.example.com');
      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().endpoints).toEqual([]);

      await writePairing('pending');
      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().endpoints).toEqual([]);

      await writePairing('active');
      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().endpoints).toEqual([{ kind: 'custom', url: 'https://photos.example.com' }]);
      expect(lastBeat().remoteAccess).toMatchObject({ enabled: false, relayConnected: false });

      // a plain-HTTP address is never offered to a buddy
      setExternalDomain('http://192.168.1.20:2283');
      makeDue();
      await sut.handleHeartbeat();
      expect(lastBeat().endpoints).toEqual([]);
    });

    it('checks in again after discovery’s heartbeatSec when the answer names none, clamped to 60–900 s (FC-62)', async () => {
      const discovery = cloud.discovery;
      let heartbeatSec: unknown = 600;
      cloud.discovery = () => ({ ...discovery(), intervals: { heartbeatSec, entitlementRefreshSec: 3600 } });
      let body: Record<string, unknown> = {};
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body }));
      const waitSeconds = () => (Date.parse(storedLink()!.heartbeat!.nextAt!) - Date.now()) / 1000;
      const forgetDiscovery = () =>
        (sut as unknown as { frameleafCloudRepository: FrameleafCloudRepository }).frameleafCloudRepository.forget();

      forgetDiscovery();
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(waitSeconds()).toBeGreaterThan(595);
      expect(waitSeconds()).toBeLessThanOrEqual(630);

      // the answer's own hint wins, and an out-of-range one is clamped instead of failing the check-in
      body = { nextHeartbeatSec: 5000 };
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(waitSeconds()).toBeGreaterThan(895);
      expect(waitSeconds()).toBeLessThanOrEqual(930);

      body = { nextHeartbeatSec: 10 };
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(waitSeconds()).toBeLessThanOrEqual(90);

      // staff changed discovery: read again (the in-process copy is kept an hour at most)
      heartbeatSec = 20_000;
      body = {};
      forgetDiscovery();
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(waitSeconds()).toBeGreaterThan(895);
      expect(waitSeconds()).toBeLessThanOrEqual(930);

      heartbeatSec = 'often';
      forgetDiscovery();
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(waitSeconds()).toBeGreaterThan(295);
      expect(waitSeconds()).toBeLessThanOrEqual(330);
    });

    it('refreshes a custom hostname after services change and notifies administrators once for a new failure (FC-27)', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, {
        frameleafCloud: {
          remoteAccess: {
            publicUrl: 'custom',
            customHostname: {
              host: 'photos.example.com',
              status: 'verified',
              checkedAt: '2026-10-03T14:00:00.000Z',
            },
          },
        },
      });
      clearConfigCache();
      const hostname = {
        hostname: 'photos.example.com',
        state: 'failing',
        records: [
          { name: 'photos.example.com', type: 'CNAME', value: 'r.u225vlzhsdlhwh4l.frameleaf.net' },
          {
            name: '_acme-challenge.photos.example.com',
            type: 'CNAME',
            value: '_acme-challenge.u225vlzhsdlhwh4l.frameleaf.net',
          },
        ],
        checkedAt: '2026-10-03T15:00:00.000Z',
        verifiedAt: '2026-09-24T09:10:00.000Z',
        failureReason: 'cname_mismatch',
      };
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: { servicesChanged: true } }));
      cloud.on('GET /api/v1/remote/hostnames', () => ({ status: 200, body: { hostnames: [hostname] } }));
      const customHostnameNotices = () =>
        vi
          .mocked(mocks.event.emit)
          .mock.calls.filter(
            ([name, notice]) =>
              name === 'AdminNotify' &&
              (notice as { dedupeKey?: string }).dedupeKey?.startsWith(
                'frameleaf-cloud:custom-hostname-failing:photos.example.com:',
              ),
          );

      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      expect(pathsCalled()).toContain('GET /api/v1/remote/hostnames');
      const hostnameList = cloud.requests.find(({ path }) => path === '/api/v1/remote/hostnames')!;
      expect(hostnameList.dpop).toMatchObject({
        claims: { htm: 'GET', htu: `${cloud.url}/api/v1/remote/hostnames`, ath: expect.any(String) },
      });
      expect(tokenNameOf(hostnameList)).toBe('api-token');
      const remoteAccess = (
        metadata.get(SystemMetadataKey.SystemConfig) as {
          frameleafCloud?: { remoteAccess?: Record<string, unknown> };
        }
      ).frameleafCloud?.remoteAccess;
      expect(remoteAccess).toMatchObject({
        publicUrl: 'custom',
        customHostname: {
          host: 'photos.example.com',
          status: 'verified',
          checkedAt: '2026-10-03T15:00:00.000Z',
        },
      });
      expect(customHostnameNotices()).toHaveLength(1);
      expect(customHostnameNotices()[0]).toEqual([
        'AdminNotify',
        expect.objectContaining({
          level: NotificationLevel.Warning,
          title: 'Custom hostname needs attention',
          description: expect.stringContaining('photos.example.com'),
          dedupeDays: 30,
        }),
      ]);

      cloud.requests.length = 0;
      vi.mocked(mocks.event.emit).mockClear();
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      expect(pathsCalled()).toContain('GET /api/v1/remote/hostnames');
      expect(customHostnameNotices()).toHaveLength(0);
    });

    it('falls back and notifies when services change and the configured hostname is missing at the cloud (FC-27)', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, {
        frameleafCloud: {
          remoteAccess: {
            publicUrl: 'custom',
            customHostname: {
              host: 'photos.example.com',
              status: 'verified',
              checkedAt: '2026-10-03T14:00:00.000Z',
            },
          },
        },
      });
      clearConfigCache();
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: { servicesChanged: true } }));
      cloud.on('GET /api/v1/remote/hostnames', () => ({ status: 200, body: { hostnames: [] } }));

      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      const mergedConfig = await (
        sut as unknown as {
          getConfig(options: { withCache: boolean }): Promise<{
            frameleafCloud: { remoteAccess: Record<string, unknown> };
          }>;
        }
      ).getConfig({ withCache: false });
      expect(mergedConfig.frameleafCloud.remoteAccess).toMatchObject({
        publicUrl: 'frameleaf',
        customHostname: {
          host: 'photos.example.com',
          status: 'pending',
        },
      });
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({
          dedupeKey: expect.stringMatching(/^frameleaf-cloud:custom-hostname-failing:photos\.example\.com:/),
          description: expect.stringContaining('no longer lists photos.example.com'),
        }),
      );
    });

    it('does not notify or remember a hostname failure if the hostname changes during refresh (FC-27)', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, {
        frameleafCloud: {
          remoteAccess: {
            publicUrl: 'custom',
            customHostname: {
              host: 'photos.example.com',
              status: 'verified',
              checkedAt: '2026-10-03T14:00:00.000Z',
            },
          },
        },
      });
      clearConfigCache();
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: { servicesChanged: true } }));
      cloud.on('GET /api/v1/remote/hostnames', () => {
        metadata.set(SystemMetadataKey.SystemConfig, {
          frameleafCloud: {
            remoteAccess: {
              publicUrl: 'frameleaf',
              customHostname: { host: 'family.example.org', status: 'pending', checkedAt: null },
            },
          },
        });
        clearConfigCache();
        return {
          status: 200,
          body: {
            hostnames: [
              {
                hostname: 'photos.example.com',
                state: 'failing',
                records: [{ name: 'photos.example.com', type: 'CNAME', value: 'r.u225vlzhsdlhwh4l.frameleaf.net' }],
                checkedAt: '2026-10-03T15:00:00.000Z',
                verifiedAt: '2026-09-24T09:10:00.000Z',
                failureReason: 'cname_mismatch',
              },
            ],
          },
        };
      });

      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      expect(mocks.event.emit).not.toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({
          dedupeKey: expect.stringMatching(/^frameleaf-cloud:custom-hostname-failing:photos\.example\.com:/),
        }),
      );
      expect(storedLink()?.heartbeat?.customHostnameFailure).toBeUndefined();
    });

    it('notifies again when a custom hostname recovers and later fails again (FC-27)', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, {
        frameleafCloud: {
          remoteAccess: {
            publicUrl: 'custom',
            customHostname: {
              host: 'photos.example.com',
              status: 'verified',
              checkedAt: '2026-10-03T14:00:00.000Z',
            },
          },
        },
      });
      clearConfigCache();
      let state: 'verified' | 'failing' = 'failing';
      let checkedAt = '2026-10-03T15:00:00.000Z';
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: { servicesChanged: true } }));
      cloud.on('GET /api/v1/remote/hostnames', () => ({
        status: 200,
        body: {
          hostnames: [
            {
              hostname: 'photos.example.com',
              state,
              records: [{ name: 'photos.example.com', type: 'CNAME', value: 'r.u225vlzhsdlhwh4l.frameleaf.net' }],
              checkedAt,
              verifiedAt: state === 'verified' ? checkedAt : '2026-09-24T09:10:00.000Z',
              failureReason: state === 'failing' ? 'cname_missing' : null,
            },
          ],
        },
      }));
      const customHostnameNotices = () =>
        vi
          .mocked(mocks.event.emit)
          .mock.calls.filter(
            ([name, notice]) =>
              name === 'AdminNotify' &&
              (notice as { dedupeKey?: string }).dedupeKey?.startsWith(
                'frameleaf-cloud:custom-hostname-failing:photos.example.com:',
              ),
          );

      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(customHostnameNotices()).toHaveLength(1);

      state = 'verified';
      checkedAt = '2026-10-03T16:00:00.000Z';
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(customHostnameNotices()).toHaveLength(1);

      state = 'failing';
      checkedAt = '2026-10-03T17:00:00.000Z';
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(customHostnameNotices()).toHaveLength(2);
    });

    it('shows each notice once by its exact id, and one that cannot be dismissed once a day (FC-62)', async () => {
      const uuid = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e53';
      let notices: unknown[] = [
        { id: `fc-notice-${uuid}`, level: 'error', message: 'Maintenance\n\nOn Sunday.' },
        { id: `fc-notice-${uuid.replace('0192', '0193')}-20260927`, level: 'info', message: 'Accept the new terms' },
      ];
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: { notices } }));
      const noticeKeys = () =>
        vi
          .mocked(mocks.event.emit)
          .mock.calls.filter(([name]) => name === 'AdminNotify')
          .map(([, notice]) => (notice as { dedupeKey: string }).dedupeKey)
          .filter((key) => key.startsWith('frameleaf-cloud:notice:'));

      makeDue();
      await sut.handleHeartbeat();
      expect(noticeKeys()).toEqual([
        `frameleaf-cloud:notice:fc-notice-${uuid}`,
        `frameleaf-cloud:notice:fc-notice-${uuid.replace('0192', '0193')}-20260927`,
      ]);

      // later check-ins repeat both: nothing more is shown, even after the notifications were cleaned up
      for (let beat = 0; beat < 5; beat++) {
        makeDue();
        await sut.handleHeartbeat();
      }
      expect(noticeKeys()).toHaveLength(2);

      // the next UTC day the notice that cannot be dismissed comes back once under its new daily id
      notices = [notices[0], { ...(notices[1] as object), id: `fc-notice-${uuid.replace('0192', '0193')}-20260928` }];
      makeDue();
      await sut.handleHeartbeat();
      makeDue();
      await sut.handleHeartbeat();
      expect(noticeKeys()).toEqual([
        `frameleaf-cloud:notice:fc-notice-${uuid}`,
        `frameleaf-cloud:notice:fc-notice-${uuid.replace('0192', '0193')}-20260927`,
        `frameleaf-cloud:notice:fc-notice-${uuid.replace('0192', '0193')}-20260928`,
      ]);
      expect(Object.keys(storedLink()!.heartbeat!.shownNotices!)).toHaveLength(3);
    });

    it('keeps the plan pricing a check-in publishes, holds a future one, and keeps the last good one through a bad value', async () => {
      // in effect already (newer than the bundled 2026-10-10.1), and one far in the future
      const pricing = {
        pricesVersion: '2026-10-10.2',
        licensedDiscountPercent: 25,
        individualDiscountPercent: 10,
        effectiveFrom: '2026-10-10T00:00:00Z',
      };
      const future = {
        pricesVersion: '2999-01-01.1',
        licensedDiscountPercent: 30,
        effectiveFrom: '2999-01-01T00:00:00Z',
      };
      let body: Record<string, unknown> = { nextHeartbeatSec: 120, pricing };
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(metadata.get(SystemMetadataKey.FrameleafPricing)).toEqual({ current: pricing });

      body = { nextHeartbeatSec: 120, pricing: future };
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(metadata.get(SystemMetadataKey.FrameleafPricing)).toEqual({ current: pricing, pending: future });

      body = {
        nextHeartbeatSec: 120,
        pricing: { ...future, pricesVersion: '2999-01-01.2', licensedDiscountPercent: 80 },
      };
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(metadata.get(SystemMetadataKey.FrameleafPricing)).toEqual({ current: pricing, pending: future });
    });

    it('still completes the check-in when the published pricing cannot be stored', async () => {
      const pricing = {
        pricesVersion: '2026-10-10.2',
        licensedDiscountPercent: 25,
        effectiveFrom: '2026-10-10T00:00:00Z',
      };
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: { nextHeartbeatSec: 120, pricing } }));
      makeDue();
      const set = mocks.systemMetadata.set.getMockImplementation()!;
      mocks.systemMetadata.set.mockImplementation((key, value) =>
        key === SystemMetadataKey.FrameleafPricing ? Promise.reject(new Error('database is down')) : set(key, value),
      );

      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(metadata.has(SystemMetadataKey.FrameleafPricing)).toBe(false);
      expect(storedLink()!.heartbeat!.failures).toBe(0);
    });

    it('sends one boot id per server start from every worker, and a new one after a restart (FL-177)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      makeDue();
      await sut.handleHeartbeat();
      await sut.checkInNow();
      const beats = cloud.requests.filter(({ path }) => path === '/api/v1/instance/heartbeat');
      expect(beats).toHaveLength(2);
      const boot = metadata.get(SystemMetadataKey.FrameleafBoot) as { bootId: string };
      expect(beats.map((beat) => beat.json().bootId)).toEqual([boot.bootId, boot.bootId]);

      // the microservices worker starts again: a new id, which every later check-in sends
      await sut.onBootstrap();
      const restarted = (metadata.get(SystemMetadataKey.FrameleafBoot) as { bootId: string }).bootId;
      expect(restarted).not.toBe(boot.bootId);
      await sut.checkInNow();
      const last = cloud.requests.findLast(({ path }) => path === '/api/v1/instance/heartbeat')!;
      expect(last.json().bootId).toBe(restarted);
    });

    it('handles the golden heartbeat answer and acknowledges exactly as the golden ack (FC-19)', async () => {
      const answer = cloudContractFixture('instance/heartbeat-response.json');
      const commandId = answer.commands[0].id;
      let ack: unknown;
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: answer }));
      cloud.on(`POST /api/v1/instance/commands/${commandId}/ack`, (request) => {
        ack = request.json();
        return { status: 204 };
      });
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      // backup.run is allowed by default and fails here: the ack is the golden one, word for word
      expect(ack).toEqual(cloudContractFixture('instance/command-ack.json'));
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'frameleaf-cloud:notice:maintenance-2026-10-01' }),
      );
      // the golden pricing is the bundled 2026-09-25.1: the bundle stays in force, nothing new is kept
      expect(metadata.get(SystemMetadataKey.FrameleafPricing)).toBeUndefined();
      // FL-167: the edge worker compares the check-in's address with the router's
      expect(storedLink()).toMatchObject({ heartbeat: { observedIp: '203.0.113.7' } });
      const sent = cloud.requests.find(({ path }) => path === '/api/v1/instance/heartbeat')!.json();
      const golden = cloudContractFixture('instance/heartbeat-request.json');
      expect(Object.keys(sent)).toEqual(Object.keys(golden));
      for (const key of ['health', 'remoteAccess', 'permissions'] as const) {
        expect(Object.keys(sent[key])).toEqual(Object.keys(golden[key]));
      }
      // FC-50 (frameleaf-cloud PR #72): every check-in reports `dpop`, so a server linked before it
      // declared the capability turns per-instance DPoP enforcement on without relinking; FC-61 (PR #73)
      // adds `entitlements.refresh`, so the cloud may send that command
      expect(golden.capabilities).toEqual(['dpop', 'entitlements.refresh']);
      expect(sent.capabilities).toEqual(expect.arrayContaining(golden.capabilities));
      expect(sent.capabilities).toEqual([...INSTANCE_CAPABILITIES]);
    });

    describe('backup plan signal (FL-301, FC-91)', () => {
      const otherAdmin = { id: 'admin-2', name: 'Other admin', isAdmin: true };
      const pushes = () =>
        mocks.event.emit.mock.calls.filter(([name]) => name === 'PushNotify').map(([, notice]) => notice as any);
      const checkIn = async (body: unknown) => {
        cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body }));
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      };

      beforeEach(() => {
        mocks.user.getAdmins.mockResolvedValue([admin, otherAdmin] as never);
        mocks.frameleafAccount.getLinkBySub.mockImplementation((sub) =>
          Promise.resolve(sub === storedLink()?.accountId ? ({ userId: admin.id } as never) : undefined),
        );
      });

      it('sends a tier-overflow case to the owner only, once per case and status; the full plan to the others', async () => {
        const answer = cloudContractFixture('instance/heartbeat-response-backup-plan.json');
        await checkIn(answer);
        expect(pushes()).toEqual([
          expect.objectContaining({
            type: PushEventType.BackupNeedsAttention,
            userIds: [admin.id],
            title: 'Backups are paused: plan full',
            data: expect.objectContaining({
              reason: 'tier-overflow',
              screen: 'plan',
              caseId: answer.backupPlan.tierOverflow.id,
              status: 'declined',
              suggestedTier: '2tb',
            }),
          }),
          // the owner's case already says so; no tier details for the others
          expect.objectContaining({
            userIds: [otherAdmin.id],
            data: { reason: 'plan-full', screen: 'plan', action: 'upgrade' },
          }),
        ]);
        expect(pushes().some((push) => push.admins)).toBe(false);

        // the same case and status on the next check-in: nothing new
        await checkIn(answer);
        expect(pushes()).toHaveLength(2);

        // the owner accepts: one more push, to the owner
        answer.backupPlan.tierOverflow.status = 'accepted';
        answer.backupPlan.planFull = null;
        await checkIn(answer);
        expect(pushes()).toHaveLength(3);
        expect(pushes()[2]).toMatchObject({ userIds: [admin.id], data: { status: 'accepted' } });
      });

      it('sends no tier details anywhere until the owner signs in, then tells the owner', async () => {
        const owner = mocks.frameleafAccount.getLinkBySub.getMockImplementation()!;
        mocks.frameleafAccount.getLinkBySub.mockResolvedValue(undefined);
        const answer = cloudContractFixture('instance/heartbeat-response-backup-plan.json');
        await checkIn(answer);
        expect(pushes()).toEqual([
          expect.objectContaining({
            userIds: [admin.id, otherAdmin.id],
            data: expect.objectContaining({ reason: 'plan-full' }),
          }),
        ]);

        mocks.frameleafAccount.getLinkBySub.mockImplementation(owner);
        await checkIn(answer);
        expect(pushes()).toHaveLength(2);
        expect(pushes()[1]).toMatchObject({ userIds: [admin.id], data: { reason: 'tier-overflow' } });
      });

      it('never fails the check-in when it cannot tell who hears it, and tries again next time', async () => {
        mocks.user.getAdmins.mockRejectedValueOnce(new Error('database down'));
        const answer = cloudContractFixture('instance/heartbeat-response-backup-plan.json');
        await checkIn(answer);
        expect(pushes()).toEqual([]);
        await checkIn(answer);
        expect(pushes()).toHaveLength(2);
      });

      it("pushes a family member's full plan in the cloud's words, again only after the cloud says it cleared", async () => {
        const answer = cloudContractFixture('instance/heartbeat-response-backup-plan-family.json');
        const planFull = answer.backupPlan.planFull;
        await checkIn(answer);
        await checkIn(answer);
        expect(pushes()).toEqual([
          expect.objectContaining({
            userIds: [admin.id, otherAdmin.id],
            body: planFull.message,
            data: expect.objectContaining({ action: 'ask-organiser' }),
          }),
        ]);

        // an answer without the field, and one the server cannot read, say nothing: no second push
        const { backupPlan: _, ...without } = answer;
        await checkIn(without);
        await checkIn({ ...answer, backupPlan: { tierOverflow: 'nonsense', planFull } });
        await checkIn(answer);
        expect(pushes()).toHaveLength(1);

        // the cloud says it cleared, then it fills again
        await checkIn({ ...answer, backupPlan: { tierOverflow: null, planFull: null } });
        await checkIn(answer);
        expect(pushes()).toHaveLength(2);
      });

      it('reads a tier it does not know, and ignores a signal it cannot read without failing the check-in', async () => {
        const answer = cloudContractFixture('instance/heartbeat-response-backup-plan.json');
        answer.backupPlan.tierOverflow.suggestedTier = '10tb';
        await checkIn(answer);
        expect(pushes()[0]).toMatchObject({ body: expect.stringContaining('1 TB'), data: { suggestedTier: '10tb' } });

        mocks.event.emit.mockClear();
        answer.backupPlan.tierOverflow.status = 'something-new';
        await checkIn(answer);
        expect(pushes()).toEqual([]);
      });

      it("never passes the cloud's own plan-full text to the administrators, so no tier detail reaches them", async () => {
        const answer = cloudContractFixture('instance/heartbeat-response-backup-plan.json');
        answer.backupPlan.tierOverflow = null;
        answer.backupPlan.planFull.message = 'Your 1 TB plan is full: 1.01 TB used. Move to 2 TB.';
        await checkIn(answer);
        expect(pushes()).toEqual([
          expect.objectContaining({
            userIds: [admin.id, otherAdmin.id],
            title: 'Backups are paused: plan full',
            body: expect.not.stringMatching(/TB/),
            data: { reason: 'plan-full', screen: 'plan', action: 'upgrade' },
          }),
        ]);
        expect(mocks.event.emit).toHaveBeenCalledWith(
          'AdminNotify',
          expect.objectContaining({ description: expect.not.stringMatching(/TB/) }),
        );
      });
    });

    it('asks for a new link when every instance route answers key_retired, without revoking (FC-19)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 401,
        body: cloudContractFixture('errors/key-retired.json'),
      }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);

      expect(storedLink()).toMatchObject({
        status: 'linked',
        heartbeat: { failures: 1, relinkRequested: true },
        lastError: expect.stringContaining('Link the server again'),
      });
      await expect(sut.getStatus()).resolves.toMatchObject({ state: 'linked', relinkRequested: true });
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({
          dedupeKey: 'frameleaf-cloud:relink',
          description: expect.stringContaining('no longer accepts this server’s key'),
        }),
      );
      expect(mocks.adminAudit.create).not.toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudRevoked }),
      ]);
    });

    it('does not warn again or try the candidate once a new link is already asked for (FL-177 review)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 401,
        body: cloudContractFixture('errors/key-retired.json'),
      }));
      makeDue();
      await sut.handleHeartbeat();
      expect(storedLink()?.heartbeat?.relinkRequested).toBe(true);
      mocks.event.emit.mockClear();
      const candidate = vi.spyOn(sut as unknown as { tryCandidateKey: () => Promise<boolean> }, 'tryCandidateKey');

      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);
      expect(storedLink()?.heartbeat?.failures).toBe(2);
      expect(mocks.event.emit).not.toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'frameleaf-cloud:relink' }),
      );
      expect(candidate).not.toHaveBeenCalled();
    });

    it('closes an open key recovery (FL-175) when a check-in answers key_retired, with its own notice', async () => {
      await writeFile(join(identityDir, PROVEN_KEY_FILE), 'damaged', { mode: 0o600 });
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 401,
        body: cloudContractFixture('errors/key-retired.json'),
      }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);

      expect(storedLink()).toMatchObject({
        status: 'linked',
        heartbeat: { failures: 1, relinkRequested: true, keyRecovery: { closed: true } },
      });
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'frameleaf-cloud:identity-key-expired' }),
      );
      expect(mocks.event.emit).not.toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'frameleaf-cloud:relink' }),
      );
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudKeyRecoveryRotation, detail: 'window-closed' }),
      ]);
      await expect(access(join(identityDir, ROTATION_NEEDED_FILE))).rejects.toThrow();
    });

    it('records the store discovery names, and forgets it when discovery stops naming it (FL-177)', async () => {
      const original = cloud.discovery;
      cloud.discovery = () => ({ ...original(), store: `${cloud.url}/account/store` });
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      sutForgetTokens();
      makeDue();
      await sut.handleHeartbeat();
      expect(storedLink()?.store).toBe(`${cloud.url}/account/store`);
      // "Manage on frameleaf.cloud": this server's page on the account site discovery names
      const instanceId = storedLink()!.instanceId!;
      await expect(sut.getStatus()).resolves.toMatchObject({
        manageUrl: `${new URL(cloud.url).origin}/servers/${instanceId}`,
      });

      cloud.discovery = original;
      sutForgetTokens();
      makeDue();
      await sut.handleHeartbeat();
      expect(storedLink()?.store).toBeUndefined();
    });

    it('treats invalid_token as a token to mint again, never as a revoke (FL-177)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 401,
        body: { code: 'invalid_token', message: 'expired', retryable: true, requestId: 'req_01J8ZK3M4N5P6Q7R' },
      }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);
      expect(storedLink()).toMatchObject({ status: 'linked', heartbeat: { failures: 1 } });
    });

    it('revokes on an instance_revoked envelope from the API (FL-177)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 403,
        body: { code: 'instance_revoked', message: 'removed', retryable: false, requestId: 'req_01J8ZK3M4N5P6Q7R' },
      }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);
      expect(storedLink()?.status).toBe('revoked');
    });

    it('waits for the next check-in time', async () => {
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Skipped);
      expect(cloud.requests).toHaveLength(0);
    });

    it('runs a command only when its toggle allows it, and acknowledges every command', async () => {
      const acks: Array<{ id: string; body: any }> = [];
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: {
          commands: [
            { id: 'c1', type: 'remote.enable' },
            { id: 'c2', type: 'relink' },
            { id: 'c3', type: 'erase.everything' },
          ],
        },
      }));
      for (const id of ['c1', 'c2', 'c3']) {
        cloud.on(`POST /api/v1/instance/commands/${id}/ack`, (request) => {
          acks.push({ id, body: request.json() });
          return { status: 200, body: {} };
        });
      }
      makeDue();
      await sut.handleHeartbeat();

      expect(acks).toEqual([
        { id: 'c1', body: { result: 'refused', detail: expect.stringContaining('allowRemoteEnable') } },
        { id: 'c2', body: { result: 'done', detail: null } },
        { id: 'c3', body: { result: 'refused', detail: 'unknown command' } },
      ]);
      expect(storedLink()).toMatchObject({
        desired: { remoteAccess: false },
        heartbeat: { relinkRequested: true },
      });

      await sut.updatePermissions(authStub.admin, { allowRemoteEnable: true });
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudPermissionsChanged }),
      ]);
      acks.length = 0;
      makeDue();
      await sut.handleHeartbeat();
      expect(acks[0]).toEqual({ id: 'c1', body: { result: 'done', detail: null } });
      expect(storedLink()?.desired?.remoteAccess).toBe(true);
      // FL-165: the command flips the same switch the edge worker follows
      const stored = metadata.get(SystemMetadataKey.SystemConfig) as {
        frameleafCloud?: { remoteAccess?: { enabled?: boolean } };
      };
      expect(stored?.frameleafCloud?.remoteAccess?.enabled).toBe(true);
    });

    it('runs entitlements.refresh as a licence refresh and acknowledges it, only while the toggle allows it (FC-61)', async () => {
      const acks: unknown[] = [];
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { commands: [{ id: 'e1', type: 'entitlements.refresh' }] },
      }));
      cloud.on('POST /api/v1/instance/commands/e1/ack', (request) => {
        acks.push(request.json());
        return { status: 200, body: {} };
      });
      makeDue();
      await sut.handleHeartbeat();
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.FrameleafLicenseRefresh, data: { force: true } });
      expect(acks).toEqual([{ result: 'done', detail: null }]);
      // the capability that lets the cloud send it is in every check-in
      const beat = cloud.requests.find(({ path }) => path === '/api/v1/instance/heartbeat')!.json();
      expect(beat.capabilities).toContain('entitlements.refresh');

      vi.mocked(mocks.job.queue).mockClear();
      await sut.updatePermissions(authStub.admin, { allowEntitlementRefresh: false });
      makeDue();
      await sut.handleHeartbeat();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(acks.at(-1)).toEqual({ result: 'refused', detail: expect.stringContaining('allowEntitlementRefresh') });
    });

    it('runs backup.run as a cloud backup run when cloud backup is set up, and keeps the ack detail within the contract', async () => {
      const acks: unknown[] = [];
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { commands: [{ id: 'b1', type: 'backup.run' }] },
      }));
      cloud.on('POST /api/v1/instance/commands/b1/ack', (request) => {
        acks.push(request.json());
        return { status: 200, body: {} };
      });
      const config = metadata.get(SystemMetadataKey.SystemConfig) as Record<string, unknown> | undefined;
      metadata.set(SystemMetadataKey.SystemConfig, {
        ...config,
        frameleafCloud: { cloudBackup: { enabled: true, target: 'managed', keyMode: 'server' } },
      });
      clearConfigCache();
      metadata.set(SystemMetadataKey.FrameleafCloudBackup, { target: 'managed', keyMode: 'server' });
      makeDue();
      await sut.handleHeartbeat();
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.CloudBackupSchedule, data: {} });
      expect(acks).toEqual([{ result: 'done', detail: null }]);

      // Frameleaf Cloud refuses a detail over 2,000 characters, which would leave the command to expire
      vi.mocked(mocks.job.queue).mockRejectedValueOnce(new Error('x'.repeat(5000)));
      makeDue();
      await sut.handleHeartbeat();
      expect(acks.at(-1)).toEqual({ result: 'failed', detail: 'x'.repeat(2000) });
    });

    it('applies the logouts a check-in carries as back-channel logouts, and a failed one never fails the check-in', async () => {
      const logout = vi
        .mocked(frameleafBackchannelLogout)
        .mockRejectedValueOnce(new BadRequestException('token validation failed'))
        .mockRejectedValueOnce(new Error('session delete failed'))
        .mockResolvedValueOnce(true);
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { logouts: [{ token: 'a.b.c' }, { token: 'd.e.f' }] },
      }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      // a refused token isn't tried again; one that failed while ending sessions is
      expect(logout.mock.calls.map(([, token]) => token)).toEqual(['a.b.c', 'd.e.f', 'd.e.f']);
      const beat = cloud.requests.find(({ path }) => path === '/api/v1/instance/heartbeat')!.json();
      expect(beat.capabilities).toContain('oidc.logouts');
      logout.mockReset();
    });

    it('reports the settings snapshot from the real settings, never a name, path or error text (FC-61)', async () => {
      const config = metadata.get(SystemMetadataKey.SystemConfig) as Record<string, unknown> | undefined;
      metadata.set(SystemMetadataKey.SystemConfig, {
        ...config,
        frameleafCloud: {
          remoteAccess: {
            mode: 'relay-and-direct',
            publicUrl: 'custom',
            customHostname: { host: 'photos.example.com', status: 'verified', checkedAt: null },
          },
          cloudMl: {
            enabled: true,
            routing: { descriptions: 'both', studio: 'cloud' },
            autoDescribe: { enabled: true, dailyBudgetUsd: 4 },
          },
          cloudBackup: { enabled: true, target: 'managed', keyMode: 'server' },
        },
      });
      clearConfigCache();
      mocks.mlDestination.getAll.mockResolvedValue([
        { ...mlDestinationStub.frameleafCloud, consentVersion: '2026-09-26.1' },
      ]);
      metadata.set(SystemMetadataKey.FrameleafCloudBackup, {
        target: 'managed',
        keyMode: 'server',
        lastRun: {
          operationId: 'run-1',
          status: 'completed',
          startedAt: '2026-09-25T03:00:00.000Z',
          uploaded: 1,
          skipped: 0,
          missing: 0,
          bytesUploaded: 1,
          error: '/srv/private/path',
        },
      });
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      makeDue();
      await sut.handleHeartbeat();

      const beat = cloud.requests.find(({ path }) => path === '/api/v1/instance/heartbeat')!.json();
      expect(Object.keys(beat)).toEqual([...HEARTBEAT_FIELDS]);
      expect(beat).toMatchObject({
        remoteAccessSettings: { mode: 'relay-and-direct', publicUrl: 'custom', requireFrameleafSignIn: true },
        cloudMl: {
          enabled: true,
          routing: { descriptions: 'both', transcription: 'cloud-only' },
          autoBatch: true,
          dailyBudgetUsd: 4,
          consentVersion: '2026-09-26.1',
          faces: false,
        },
        cloudBackup: {
          target: 'managed',
          keyMode: 'server',
          schedule: '0 3 * * *',
          lastRun: { at: '2026-09-25T03:00:00.000Z', result: 'completed' },
        },
        licenseState: 'none',
      });
      const golden = cloudContractFixture('instance/heartbeat-request.json');
      for (const key of ['remoteAccessSettings', 'cloudMl', 'cloudBackup'] as const) {
        expect(Object.keys(beat[key]).toSorted()).toEqual(Object.keys(golden[key]).toSorted());
      }
      expect(JSON.stringify(beat)).not.toMatch(/example\.com|\/srv\//);
    });

    it('still checks in when the settings cannot be read, leaving the snapshot out (FC-61)', async () => {
      mocks.mlDestination.getAll.mockRejectedValue(new Error('database is down'));
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      const beat = cloud.requests.find(({ path }) => path === '/api/v1/instance/heartbeat')!.json();
      expect(Object.keys(beat)).toEqual(HEARTBEAT_FIELDS.slice(0, 9));
    });

    it('refreshes the licence when entitlements changed and the toggle allows it', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: { entitlementsChanged: true } }));
      makeDue();
      await sut.handleHeartbeat();
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.FrameleafLicenseRefresh, data: { force: true } });
    });

    it('tells administrators once about repeated failures and clone suspicion', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 503,
        body: { code: 'unavailable', message: 'down' },
      }));
      for (let attempt = 0; attempt < 3; attempt++) {
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);
      }
      expect(storedLink()?.heartbeat?.failures).toBe(3);
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({
          dedupeKey: 'frameleaf-cloud:heartbeat-failing',
          level: NotificationLevel.Warning,
          systemTemplate: { version: 1, key: 'cloud-heartbeat-failed', args: { count: 3, error: 'down' } },
        }),
      );

      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: { cloneSuspected: true } }));
      makeDue();
      await sut.handleHeartbeat();
      expect(storedLink()?.heartbeat).toMatchObject({ failures: 0, cloneSuspected: true });
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'frameleaf-cloud:clone-suspected' }),
      );
    });

    it('treats invalid_client as a cloud-side revoke: no secret left, cloud features off, nothing deleted', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, { frameleafCloud: { cloudMl: { enabled: true } } });
      clearConfigCache();
      cloud.on('POST /id/token', () => ({ status: 401, body: { error: 'invalid_client' } }));
      sutForgetTokens();
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);

      expect(storedLink()).toMatchObject({
        status: 'revoked',
        revoked: { reason: expect.any(String) },
        desired: { remoteAccess: false, cloudBackup: false },
      });
      expect(storedLink()?.oidc).toBeUndefined();
      expect(cloudMlEnabled()).toBe(false);
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudRevoked }),
      ]);
      await expect(sut.getStatus()).resolves.toMatchObject({
        state: 'revoked',
        revoked: { reason: expect.any(String) },
      });
    });

    it('keeps a key whose rotation answer was lost, and finishes the rotation when the cloud turns out to hold it', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as { kid: string };
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { commands: [{ id: 'k1', type: 'key.rotate' }] },
      }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      // the cloud stores the new key but the answer never arrives
      let held = '';
      cloud.on('POST /api/v1/instance/keys/rotate', (request) => {
        held = request.json().newJwk.kid;
        return { status: 503, body: { code: 'unavailable', message: 'lost' } };
      });
      cloud.on('POST /api/v1/instance/commands/k1/ack', () => ({ status: 200, body: {} }));
      makeDue();
      await sut.handleHeartbeat();
      expect(held).not.toBe('');
      expect((metadata.get(SystemMetadataKey.FrameleafInstance) as { kid: string }).kid).toBe(before.kid);

      // from now on the cloud only accepts the new key
      cloud.on('POST /id/token', (request) => {
        const header = JSON.parse(
          Buffer.from(request.form().get('client_assertion')!.split('.', 1)[0], 'base64url').toString('utf8'),
        );
        return header.kid === held ? tokenAnswer(request) : { status: 401, body: { error: 'invalid_client' } };
      });
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      sutForgetTokens();
      makeDue();
      await sut.handleHeartbeat();

      expect(storedLink()?.status).toBe('linked');
      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as { kid: string; retiring: { kid: string } };
      expect(after.kid).toBe(held);
      expect(after.retiring.kid).toBe(before.kid);
    });

    it('keeps counting failed check-ins while a candidate key is unresolved', async () => {
      await writeFile(
        join(identityDir, CANDIDATE_KEY_FILE),
        generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }),
        { mode: 0o600 },
      );
      // the current key is refused; the answer for the candidate never comes back
      cloud.on('POST /id/token', (request) => {
        const header = JSON.parse(
          Buffer.from(request.form().get('client_assertion')!.split('.', 1)[0], 'base64url').toString('utf8'),
        );
        const current = (metadata.get(SystemMetadataKey.FrameleafInstance) as { kid: string }).kid;
        return header.kid === current
          ? { status: 401, body: { error: 'invalid_client' } }
          : { status: 503, body: { code: 'unavailable', message: 'no answer' } };
      });
      for (let attempt = 1; attempt <= 3; attempt++) {
        sutForgetTokens();
        makeDue();
        await sut.handleHeartbeat();
      }
      expect(storedLink()?.status).toBe('linked');
      expect(storedLink()?.heartbeat?.failures).toBe(3);
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'frameleaf-cloud:heartbeat-failing' }),
      );
    });

    it('revokes at once on an explicit instance-revoked, without trying the candidate', async () => {
      await writeFile(
        join(identityDir, CANDIDATE_KEY_FILE),
        generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }),
        { mode: 0o600 },
      );
      let tokenRequests = 0;
      cloud.on('POST /id/token', () => {
        tokenRequests++;
        return { status: 401, body: { error: 'instance-revoked' } };
      });
      sutForgetTokens();
      makeDue();
      await sut.handleHeartbeat();
      expect(storedLink()?.status).toBe('revoked');
      expect(tokenRequests).toBe(1);
    });

    it('revokes when the cloud refuses both the current and the candidate key', async () => {
      await writeFile(
        join(identityDir, CANDIDATE_KEY_FILE),
        generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }),
        { mode: 0o600 },
      );
      cloud.on('POST /id/token', () => ({ status: 401, body: { error: 'invalid_client' } }));
      sutForgetTokens();
      makeDue();
      await sut.handleHeartbeat();
      expect(storedLink()?.status).toBe('revoked');
      await expect(access(join(identityDir, CANDIDATE_KEY_FILE))).rejects.toThrow();
    });

    it('rotates the key when allowed, keeping the old one retiring for 24 hours', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as { kid: string };
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { commands: [{ id: 'k1', type: 'key.rotate' }] },
      }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => ({ status: 200, body: {} }));
      cloud.on('POST /api/v1/instance/commands/k1/ack', () => ({ status: 200, body: {} }));
      makeDue();
      await sut.handleHeartbeat();

      const rotate = cloud.requests.find(({ path }) => path === '/api/v1/instance/keys/rotate')!.json();
      expect(rotate.newJwk.kid).not.toBe(before.kid);
      expect(rotate.proof.split('.')).toHaveLength(3);
      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as {
        kid: string;
        retiring: { kid: string; until: string };
      };
      expect(after.kid).toBe(rotate.newJwk.kid);
      expect(after.retiring.kid).toBe(before.kid);
      expect(Date.parse(after.retiring.until) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
    });

    it('loads the identity only under the identity lock, without taking it twice (FL-175)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { commands: [{ id: 'k1', type: 'key.rotate' }] },
      }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => ({ status: 200, body: {} }));
      cloud.on('POST /api/v1/instance/commands/k1/ack', () => ({ status: 200, body: {} }));
      identityCalls.length = 0;
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(identityCalls.filter(({ method }) => method === 'loadOrCreate').length).toBeGreaterThan(2);
      expect(identityCalls.map(({ method }) => method)).toContain('rotate');
      expect(identityCalls.every(({ locked }) => locked)).toBe(true);
    });

    it('warns the administrators and rotates again when the key the cloud accepted was damaged (FL-175)', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      // a crash left the accepted key unreadable before it replaced the current one, 20 hours ago
      await writeFile(join(identityDir, PROVEN_KEY_FILE), 'damaged', { mode: 0o600 });
      const since = Date.now() - 20 * 60 * 60 * 1000;
      const deadline = since + 24 * 60 * 60 * 1000;
      await writeFile(
        join(identityDir, ROTATION_NEEDED_FILE),
        JSON.stringify({ since: new Date(since).toISOString(), until: new Date(deadline).toISOString() }),
      );
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => ({ status: 200, body: {} }));
      makeDue();
      // a slow server: the clock moves on between every reading, so the deadline must come from one of them
      let clock = Date.now();
      const slow = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 3));
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      slow.mockRestore();

      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'frameleaf-cloud:identity-key-damaged' }),
      );
      const rotate = cloud.requests.find(({ path }) => path === '/api/v1/instance/keys/rotate')!.json();
      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(after.kid).toBe(rotate.newJwk.kid);
      expect(after.kid).not.toBe(before.kid);
      expect(after.retiring?.kid).toBe(before.kid);
      expect(after.rotationNeeded).toBeUndefined();
      const setAside = (await readdir(identityDir)).filter((name) =>
        name.startsWith(`${PROVEN_KEY_FILE}${SET_ASIDE_MARK}`),
      );
      expect(setAside).toHaveLength(1);
      expect(await readFile(join(identityDir, setAside[0]), 'utf8')).toBe('damaged');

      // the token and the proof both come from the previous (for the cloud, retiring) key
      const tokenKids = cloud.requests
        .filter(({ path }) => path === '/id/token')
        .map((request) => headerOf(request.form().get('client_assertion')!).kid);
      expect(tokenKids.length).toBeGreaterThan(0);
      expect(new Set(tokenKids)).toEqual(new Set([before.kid]));
      // FL-178: so do the DPoP proofs of the token request and of the nonce and rotate calls
      for (const path of ['/id/token', '/api/v1/instance/keys/nonce', '/api/v1/instance/keys/rotate']) {
        const proofs = cloud.requests.filter((request) => request.path === path).map((request) => request.dpop?.jkt);
        expect(proofs.length).toBeGreaterThan(0);
        expect(new Set(proofs)).toEqual(new Set([before.kid]));
      }
      const [header, payload, signature] = (rotate.proof as string).split('.', 3);
      expect(headerOf(rotate.proof).kid).toBe(before.kid);
      expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toEqual({
        nonce: 'nonce-12345',
        jkt: rotate.newJwk.kid,
      });
      expect(
        verify(
          null,
          Buffer.from(`${header}.${payload}`),
          createPublicKey({ key: before.publicJwk, format: 'jwk' }),
          Buffer.from(signature, 'base64url'),
        ),
      ).toBe(true);
      // the previous key keeps its original deadline; recovery never extends it
      expect(Math.abs(Date.parse(after.retiring!.until) - deadline)).toBeLessThanOrEqual(1);
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudKeyRecoveryRotation, detail: 'rotated' }),
      ]);

      // done once: the next check-in does not rotate again
      cloud.requests.length = 0;
      makeDue();
      await sut.handleHeartbeat();
      expect(pathsCalled()).not.toContain('POST /api/v1/instance/keys/rotate');
    });

    it('spaces recovery rotations out after a 429, honouring Retry-After (FL-175)', async () => {
      await writeFile(join(identityDir, PROVEN_KEY_FILE), 'damaged', { mode: 0o600 });
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      const limited = { code: 'rate-limited', message: 'more than 3 rotations this hour' };
      let answer: FakeCloudAnswer = { status: 429, body: limited };
      cloud.on('POST /api/v1/instance/keys/rotate', () => answer);
      const rotations = () => cloud.requests.filter(({ path }) => path === '/api/v1/instance/keys/rotate').length;
      const nextAttemptIn = () => Date.parse(storedLink()!.heartbeat!.keyRecovery!.nextAttemptAt!) - Date.now();
      const overdue = () => {
        const link = storedLink()!;
        metadata.set(SystemMetadataKey.FrameleafCloudLink, {
          ...link,
          heartbeat: { ...link.heartbeat!, keyRecovery: { nextAttemptAt: new Date(0).toISOString() } },
        });
      };

      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(rotations()).toBe(1);
      expect(nextAttemptIn()).toBeGreaterThan(19 * 60 * 1000);
      expect(nextAttemptIn()).toBeLessThanOrEqual(20 * 60 * 1000);
      await expect(access(join(identityDir, ROTATION_NEEDED_FILE))).resolves.toBeUndefined();

      // check-ins inside the gap do not rotate
      makeDue();
      await sut.handleHeartbeat();
      makeDue();
      await sut.handleHeartbeat();
      expect(rotations()).toBe(1);

      // the cloud asks for half an hour
      answer = { status: 429, body: limited, headers: { 'Retry-After': '1800' } };
      overdue();
      makeDue();
      await sut.handleHeartbeat();
      expect(rotations()).toBe(2);
      expect(nextAttemptIn()).toBeGreaterThan(29 * 60 * 1000);
      expect(nextAttemptIn()).toBeLessThanOrEqual(30 * 60 * 1000);
      expect(storedLink()?.heartbeat?.relinkRequested).toBeFalsy();

      answer = { status: 200, body: {} };
      overdue();
      makeDue();
      await sut.handleHeartbeat();
      expect(rotations()).toBe(3);
      expect(storedLink()?.heartbeat?.keyRecovery).toBeUndefined();
      expect((metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity).rotationNeeded).toBe(
        undefined,
      );
      // one row per change of state, not one per attempt
      const recoveryRows = mocks.adminAudit.create.mock.calls
        .flatMap(([rows]) => rows as { action: string; detail: string | null }[])
        .filter(({ action }) => action === AdminAuditAction.CloudKeyRecoveryRotation)
        .map(({ detail }) => detail);
      expect(recoveryRows).toEqual(['retrying', 'rotated']);
    });

    it('asks for the server to be linked again when the cloud refuses the recovery because the window closed (FL-175)', async () => {
      await writeFile(join(identityDir, PROVEN_KEY_FILE), 'damaged', { mode: 0o600 });
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => ({
        status: 401,
        body: { code: 'key_retired', message: 'the retiring key is past its window' },
      }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      expect(storedLink()?.status).toBe('linked');
      expect(storedLink()?.heartbeat).toMatchObject({ relinkRequested: true, keyRecovery: { closed: true } });
      await expect(sut.getStatus()).resolves.toMatchObject({ relinkRequested: true });
      expect(mocks.event.emit).toHaveBeenCalledWith(
        'AdminNotify',
        expect.objectContaining({ dedupeKey: 'frameleaf-cloud:identity-key-expired', level: NotificationLevel.Error }),
      );
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudKeyRecoveryRotation, detail: 'window-closed' }),
      ]);
      await expect(access(join(identityDir, ROTATION_NEEDED_FILE))).rejects.toThrow();

      // no more attempts; the relink request stays
      cloud.requests.length = 0;
      makeDue();
      await sut.handleHeartbeat();
      expect(pathsCalled()).not.toContain('POST /api/v1/instance/keys/rotate');
      expect(storedLink()?.heartbeat?.relinkRequested).toBe(true);
    });

    describe('FC-19 rotation refusals', () => {
      const rotateCalls = () => cloud.requests.filter(({ path }) => path === '/api/v1/instance/keys/rotate').length;
      const nonceCalls = () => cloud.requests.filter(({ path }) => path === '/api/v1/instance/keys/nonce').length;
      const setUp = async (answers: FakeCloudAnswer[]) => {
        await writeFile(join(identityDir, PROVEN_KEY_FILE), 'damaged', { mode: 0o600 });
        cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
        let nonces = 0;
        cloud.on('GET /api/v1/instance/keys/nonce', () => ({
          status: 200,
          body: { nonce: `rotation-nonce-${++nonces}` },
        }));
        cloud.on('POST /api/v1/instance/keys/rotate', () => answers.shift() ?? { status: 200, body: {} });
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      };
      const nonceInvalid: FakeCloudAnswer = {
        status: 401,
        body: { code: 'nonce_invalid', message: 'the nonce was already used' },
      };

      it('retries once at once with a fresh nonce on nonce_invalid', async () => {
        await setUp([nonceInvalid]);
        expect(nonceCalls()).toBe(2);
        expect(rotateCalls()).toBe(2);
        const proofs = cloud.requests
          .filter(({ path }) => path === '/api/v1/instance/keys/rotate')
          .map((request) =>
            JSON.parse(Buffer.from(request.json().proof.split('.', 2)[1], 'base64url').toString('utf8')),
          );
        expect(proofs.map(({ nonce }) => nonce)).toEqual(['rotation-nonce-1', 'rotation-nonce-2']);
        expect(storedLink()?.heartbeat?.keyRecovery).toBeUndefined();
        expect(storedLink()?.heartbeat?.relinkRequested).toBeFalsy();
        expect((metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity).rotationNeeded).toBe(
          undefined,
        );
      });

      it('falls back to the normal backoff when the fresh nonce is refused too', async () => {
        await setUp([nonceInvalid, nonceInvalid]);
        expect(rotateCalls()).toBe(2);
        const wait = Date.parse(storedLink()!.heartbeat!.keyRecovery!.nextAttemptAt!) - Date.now();
        expect(wait).toBeGreaterThan(19 * 60 * 1000);
        expect(storedLink()?.heartbeat?.relinkRequested).toBeFalsy();
        await expect(access(join(identityDir, ROTATION_NEEDED_FILE))).resolves.toBeUndefined();
      });

      it('asks for a relink on key_retired without retrying', async () => {
        await setUp([{ status: 401, body: { code: 'key_retired', message: 'past its window' } }]);
        expect(rotateCalls()).toBe(1);
        expect(storedLink()?.heartbeat).toMatchObject({ relinkRequested: true, keyRecovery: { closed: true } });
      });

      it('backs off by Retry-After on rate-limited', async () => {
        await setUp([
          {
            status: 429,
            body: { code: 'rate-limited', message: 'more than 3 rotations this hour' },
            headers: { 'Retry-After': '2400' },
          },
        ]);
        expect(rotateCalls()).toBe(1);
        const wait = Date.parse(storedLink()!.heartbeat!.keyRecovery!.nextAttemptAt!) - Date.now();
        expect(wait).toBeGreaterThan(39 * 60 * 1000);
        expect(wait).toBeLessThanOrEqual(40 * 60 * 1000);
      });

      it('backs off on a 401 with an unknown code instead of asking for a relink', async () => {
        await setUp([{ status: 401, body: { code: 'unauthorized', message: 'not now' } }]);
        expect(rotateCalls()).toBe(1);
        expect(storedLink()?.heartbeat?.relinkRequested).toBeFalsy();
        expect(storedLink()?.heartbeat?.keyRecovery?.nextAttemptAt).toEqual(expect.any(String));
      });

      it('only without a code, reads a nonce refusal from the message and retries once', async () => {
        const oauthNonce: FakeCloudAnswer = {
          status: 401,
          body: { error: 'invalid_request', error_description: 'nonce reused' },
        };
        await setUp([oauthNonce, oauthNonce]);
        expect(rotateCalls()).toBe(2);
        expect(storedLink()?.heartbeat?.relinkRequested).toBeFalsy();
      });

      it('without a code, backs off on a 401 other than invalid_client (clock skew)', async () => {
        await setUp([{ status: 401, body: { error: 'invalid_grant', error_description: 'assertion not yet valid' } }]);
        expect(rotateCalls()).toBe(1);
        expect(storedLink()?.heartbeat?.relinkRequested).toBeFalsy();
        expect(storedLink()?.heartbeat?.keyRecovery?.nextAttemptAt).toEqual(expect.any(String));
      });

      it('without a code, treats invalid_client as a key the cloud no longer accepts', async () => {
        await setUp([{ status: 401, body: { error: 'invalid_client' } }]);
        expect(rotateCalls()).toBe(1);
        expect(storedLink()?.heartbeat?.relinkRequested).toBe(true);
      });
    });

    it('asks for a relink without calling the cloud once a day has passed since the key was set aside (FL-175)', async () => {
      const since = Date.now() - 25 * 60 * 60 * 1000;
      await writeFile(
        join(identityDir, ROTATION_NEEDED_FILE),
        JSON.stringify({ since: new Date(since).toISOString(), until: new Date(since + 24 * 60 * 60 * 1000) }),
      );
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      makeDue();
      await sut.handleHeartbeat();
      expect(pathsCalled()).not.toContain('GET /api/v1/instance/keys/nonce');
      expect(storedLink()?.heartbeat?.relinkRequested).toBe(true);
      await expect(access(join(identityDir, ROTATION_NEEDED_FILE))).rejects.toThrow();
    });

    it('removes the retired key only once its window closed, deciding from disk (FL-175)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { commands: [{ id: 'k1', type: 'key.rotate' }] },
      }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => ({ status: 200, body: {} }));
      cloud.on('POST /api/v1/instance/commands/k1/ack', () => ({ status: 200, body: {} }));
      makeDue();
      await sut.handleHeartbeat();
      await expect(access(join(identityDir, RETIRING_KEY_FILE))).resolves.toBeUndefined();

      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      // the window of this very rotation closed; the stored record is out of date on purpose
      const sidecar = JSON.parse(await readFile(join(identityDir, RETIRING_META_FILE), 'utf8'));
      await writeFile(
        join(identityDir, RETIRING_META_FILE),
        JSON.stringify({ ...sidecar, until: new Date(Date.now() - 1000).toISOString() }),
      );
      makeDue();
      await sut.handleHeartbeat();
      await expect(access(join(identityDir, RETIRING_KEY_FILE))).rejects.toThrow();
      expect((metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity).retiring).toBeUndefined();
    });

    const writeCandidate = async () => {
      const privateKey = generateKeyPairSync('ed25519').privateKey;
      await writeFile(join(identityDir, CANDIDATE_KEY_FILE), privateKey.export({ format: 'pem', type: 'pkcs8' }), {
        mode: 0o600,
      });
      return kidOf(privateKey);
    };

    it('promotes a candidate the cloud holds instead of rotating again during a recovery (FL-175)', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      await writeFile(join(identityDir, PROVEN_KEY_FILE), 'damaged', { mode: 0o600 });
      const candidateKid = await writeCandidate();
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      expect(pathsCalled()).not.toContain('POST /api/v1/instance/keys/rotate');
      // FL-178: the candidate is asked about with an assertion and a DPoP proof by the candidate key
      const asked = cloud.requests.find(
        (request) => request.path === '/id/token' && assertionKidOf(request) === candidateKid,
      )!;
      expect(asked.dpop!.jkt).toBe(candidateKid);
      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(after.kid).toBe(candidateKid);
      expect(after.retiring?.kid).toBe(before.kid);
      expect(after.candidate).toBeUndefined();
      expect(after.rotationNeeded).toBeUndefined();
      expect(storedLink()?.heartbeat?.keyRecovery).toBeUndefined();
    });

    it('rotates again during a recovery only after the cloud refused the candidate (FL-175)', async () => {
      await writeFile(join(identityDir, PROVEN_KEY_FILE), 'damaged', { mode: 0o600 });
      const candidateKid = await writeCandidate();
      cloud.on('POST /id/token', (request) =>
        headerOf(request.form().get('client_assertion')!).kid === candidateKid
          ? { status: 401, body: { error: 'invalid_client' } }
          : tokenAnswer(request),
      );
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => ({ status: 200, body: {} }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      const rotate = cloud.requests.find(({ path }) => path === '/api/v1/instance/keys/rotate')!.json();
      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(after.kid).toBe(rotate.newJwk.kid);
      expect(after.kid).not.toBe(candidateKid);
      expect(after.rotationNeeded).toBeUndefined();
      await expect(access(join(identityDir, CANDIDATE_KEY_FILE))).rejects.toThrow();
    });

    /** A `key.rotate` command in the next check-in, with the nonce and rotate endpoints answering. */
    const commandRotation = () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { commands: [{ id: 'k1', type: 'key.rotate' }] },
      }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => ({ status: 200, body: {} }));
      cloud.on('POST /api/v1/instance/commands/k1/ack', () => ({ status: 200, body: {} }));
    };
    const ackResult = () => cloud.requests.find(({ path }) => path === '/api/v1/instance/commands/k1/ack')!.json();

    it('asks about an open candidate before a commanded rotation, and fetches no nonce while its answer is unclear (FL-178)', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      const candidateKid = await writeCandidate();
      const pem = await readFile(join(identityDir, CANDIDATE_KEY_FILE), 'utf8');
      commandRotation();
      cloud.on('POST /id/token', (request) =>
        assertionKidOf(request) === candidateKid
          ? { status: 503, body: { code: 'unavailable', message: 'no answer' } }
          : tokenAnswer(request),
      );
      makeDue();
      await sut.handleHeartbeat();

      // the candidate was asked about with a proof by the candidate key itself
      const asked = cloud.requests.filter(
        (request) => request.path === '/id/token' && assertionKidOf(request) === candidateKid,
      );
      expect(asked).toHaveLength(1);
      expect(asked[0].dpop!.jkt).toBe(candidateKid);
      expect(pathsCalled()).not.toContain('GET /api/v1/instance/keys/nonce');
      expect(pathsCalled()).not.toContain('POST /api/v1/instance/keys/rotate');
      expect(ackResult()).toMatchObject({ result: 'failed', detail: expect.stringContaining('earlier rotation') });
      expect(await readFile(join(identityDir, CANDIDATE_KEY_FILE), 'utf8')).toBe(pem);
      expect((metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity).kid).toBe(before.kid);
    });

    it('finishes a commanded rotation by promoting a candidate the cloud holds, without rotating again (FL-178)', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      const candidateKid = await writeCandidate();
      commandRotation();
      makeDue();
      await sut.handleHeartbeat();

      expect(pathsCalled()).not.toContain('GET /api/v1/instance/keys/nonce');
      expect(pathsCalled()).not.toContain('POST /api/v1/instance/keys/rotate');
      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(after.kid).toBe(candidateKid);
      expect(after.retiring?.kid).toBe(before.kid);
      expect(after.candidate).toBeUndefined();
      expect(ackResult().result).toBe('done');
      // the acknowledgement already goes out with a token bound to the promoted key
      const ack = cloud.requests.find(({ path }) => path === '/api/v1/instance/commands/k1/ack')!;
      expect(ack.dpop!.jkt).toBe(candidateKid);
    });

    it('rotates on command once the cloud refused the open candidate, which is discarded (FL-178)', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      const candidateKid = await writeCandidate();
      commandRotation();
      cloud.on('POST /id/token', (request) =>
        assertionKidOf(request) === candidateKid
          ? { status: 401, body: { error: 'invalid_client' } }
          : tokenAnswer(request),
      );
      makeDue();
      await sut.handleHeartbeat();

      const rotate = cloud.requests.find(({ path }) => path === '/api/v1/instance/keys/rotate')!;
      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(after.kid).toBe(rotate.json().newJwk.kid);
      expect(after.kid).not.toBe(candidateKid);
      expect(after.retiring?.kid).toBe(before.kid);
      await expect(access(join(identityDir, CANDIDATE_KEY_FILE))).rejects.toThrow();
      // the nonce and rotate calls use a token and proofs by the key that signs the rotation proof
      for (const path of ['/api/v1/instance/keys/nonce', '/api/v1/instance/keys/rotate']) {
        expect(cloud.requests.find((request) => request.path === path)!.dpop!.jkt).toBe(before.kid);
      }
      expect(headerOf(rotate.json().proof).kid).toBe(before.kid);
      expect(ackResult().result).toBe('done');
    });

    it('keeps the candidate and waits when its answer is unclear during a recovery, without rotating (FL-178)', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      await writeFile(join(identityDir, PROVEN_KEY_FILE), 'damaged', { mode: 0o600 });
      const candidateKid = await writeCandidate();
      const pem = await readFile(join(identityDir, CANDIDATE_KEY_FILE), 'utf8');
      cloud.on('POST /id/token', (request) =>
        assertionKidOf(request) === candidateKid
          ? { status: 503, body: { code: 'unavailable', message: 'no answer' } }
          : tokenAnswer(request),
      );
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => ({ status: 200, body: {} }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      expect(pathsCalled()).not.toContain('GET /api/v1/instance/keys/nonce');
      expect(pathsCalled()).not.toContain('POST /api/v1/instance/keys/rotate');
      expect(await readFile(join(identityDir, CANDIDATE_KEY_FILE), 'utf8')).toBe(pem);
      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(after.kid).toBe(before.kid);
      expect(after.candidate?.kid).toBe(candidateKid);
      expect(after.rotationNeeded).toBeDefined();
      const wait = Date.parse(storedLink()!.heartbeat!.keyRecovery!.nextAttemptAt!) - Date.now();
      expect(wait).toBeGreaterThan(19 * 60 * 1000);
      expect(wait).toBeLessThanOrEqual(20 * 60 * 1000);
      expect(storedLink()?.heartbeat?.relinkRequested).toBeFalsy();
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudKeyRecoveryRotation, detail: 'retrying' }),
      ]);
    });

    it('retries a check-in once on a DPoP nonce challenge, keeping the token and counting no failure (FL-178)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      const tokens = () => cloud.requests.filter(({ path }) => path === '/id/token').length;
      expect(tokens()).toBe(1);

      cloud.nonce = 'heartbeat-nonce-1';
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);

      expect(cloud.refusals).toEqual([{ path: '/api/v1/instance/heartbeat', status: 401, code: 'use_dpop_nonce' }]);
      const beats = cloud.requests.filter(({ path }) => path === '/api/v1/instance/heartbeat');
      expect(beats).toHaveLength(3);
      expect(beats[2].dpop!.claims.nonce).toBe('heartbeat-nonce-1');
      expect(tokens()).toBe(1);
      expect(storedLink()).toMatchObject({ status: 'linked', heartbeat: { failures: 0 } });
    });

    it('retries a commanded rotation once with a fresh nonce on nonce_invalid (FL-175)', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      const answers: FakeCloudAnswer[] = [{ status: 401, body: { code: 'nonce_invalid', message: 'reused' } }];
      let nonces = 0;
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { commands: [{ id: 'k1', type: 'key.rotate' }] },
      }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({
        status: 200,
        body: { nonce: `rotation-nonce-${++nonces}` },
      }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => answers.shift() ?? { status: 200, body: {} });
      cloud.on('POST /api/v1/instance/commands/k1/ack', () => ({ status: 200, body: {} }));
      makeDue();
      await sut.handleHeartbeat();

      const rotations = cloud.requests.filter(({ path }) => path === '/api/v1/instance/keys/rotate');
      expect(rotations).toHaveLength(2);
      expect(nonces).toBe(2);
      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(after.kid).toBe(rotations[1].json().newJwk.kid);
      expect(after.kid).not.toBe(before.kid);
      const ack = cloud.requests.find(({ path }) => path === '/api/v1/instance/commands/k1/ack')!.json();
      expect(ack.result).toBe('done');
    });

    it('ends the link as an expired key when the cloud refuses it during a recovery (FL-175)', async () => {
      const since = Date.now() - 60 * 60 * 1000;
      await writeFile(
        join(identityDir, ROTATION_NEEDED_FILE),
        JSON.stringify({ since: new Date(since).toISOString(), until: new Date(since + 24 * 60 * 60 * 1000) }),
      );
      cloud.on('POST /id/token', () => ({ status: 401, body: { error: 'invalid_client' } }));
      sutForgetTokens();
      makeDue();
      await sut.handleHeartbeat();

      expect(storedLink()).toMatchObject({
        status: 'revoked',
        revoked: { reason: 'This server’s identity key could not be replaced before its previous key expired.' },
      });
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudKeyRecoveryRotation, detail: 'window-closed' }),
      ]);
      await expect(access(join(identityDir, ROTATION_NEEDED_FILE))).rejects.toThrow();
    });

    it('never schedules a recovery retry past the previous key’s window (FL-175)', async () => {
      await writeFile(join(identityDir, PROVEN_KEY_FILE), 'damaged', { mode: 0o600 });
      const until = Date.now() + 10 * 60 * 1000;
      await writeFile(
        join(identityDir, ROTATION_NEEDED_FILE),
        JSON.stringify({ since: new Date(until - 24 * 60 * 60 * 1000), until: new Date(until) }),
      );
      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      cloud.on('GET /api/v1/instance/keys/nonce', () => ({ status: 200, body: { nonce: 'nonce-12345' } }));
      cloud.on('POST /api/v1/instance/keys/rotate', () => ({
        status: 429,
        body: { code: 'rate-limited', message: 'more than 3 rotations this hour' },
        headers: { 'Retry-After': '3600' },
      }));
      makeDue();
      await sut.handleHeartbeat();
      expect(Date.parse(storedLink()!.heartbeat!.keyRecovery!.nextAttemptAt!)).toBe(until);
    });

    it('promotes a candidate the cloud issued a token for even when that token is not usable here (FL-178)', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      const candidateKid = await writeCandidate();
      commandRotation();
      // the cloud accepts the candidate's assertion but answers with a bearer token
      cloud.on('POST /id/token', (request) =>
        assertionKidOf(request) === candidateKid
          ? { status: 200, body: { access_token: 'opaque-bearer', token_type: 'Bearer', expires_in: 600 } }
          : tokenAnswer(request),
      );
      makeDue();
      await sut.handleHeartbeat();

      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(after.kid).toBe(candidateKid);
      expect(after.retiring?.kid).toBe(before.kid);
      expect(after.candidate).toBeUndefined();
      expect(pathsCalled()).not.toContain('GET /api/v1/instance/keys/nonce');
      expect(pathsCalled()).not.toContain('POST /api/v1/instance/keys/rotate');
      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('its token was not usable'));
    });

    it.each<[string, FakeCloudAnswer]>([
      [
        'a captive portal’s HTML page',
        {
          status: 200,
          raw: '<html><body>Sign in to the network</body></html>',
          headers: { 'content-type': 'text/html' },
        },
      ],
      ['invalid JSON', { status: 200, raw: '{"access_token": ' }],
      ['a JSON answer that is not a token response', { status: 200, body: { welcome: 'to the hotel network' } }],
      ['an oversized body', { status: 200, raw: `{"pad":"${'x'.repeat(300 * 1024)}"}` }],
    ])(
      'never promotes a candidate on a success status that is not a token response: %s (FL-178)',
      async (_what, answer) => {
        const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
        const candidateKid = await writeCandidate();
        const pem = await readFile(join(identityDir, CANDIDATE_KEY_FILE), 'utf8');
        commandRotation();
        cloud.on('POST /id/token', (request) =>
          assertionKidOf(request) === candidateKid ? answer : tokenAnswer(request),
        );
        makeDue();
        await sut.handleHeartbeat();

        // the answer is unclear: the candidate stays, nothing is promoted or rotated, the command fails
        const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
        expect(after.kid).toBe(before.kid);
        expect(after.candidate?.kid).toBe(candidateKid);
        expect(await readFile(join(identityDir, CANDIDATE_KEY_FILE), 'utf8')).toBe(pem);
        expect(pathsCalled()).not.toContain('GET /api/v1/instance/keys/nonce');
        expect(ackResult().result).toBe('failed');
      },
    );

    it('clears a relink the key_retired path asked for once a check-in succeeds again (FL-178)', async () => {
      let retired = true;
      cloud.on('POST /api/v1/instance/heartbeat', () =>
        retired ? { status: 401, body: cloudContractFixture('errors/key-retired.json') } : { status: 200, body: {} },
      );
      makeDue();
      await sut.handleHeartbeat();
      expect(storedLink()?.heartbeat).toMatchObject({ relinkRequested: true, relinkReason: 'key' });

      retired = false;
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(storedLink()?.heartbeat?.relinkRequested).toBeFalsy();
      expect(storedLink()?.heartbeat?.relinkReason).toBeUndefined();
      await expect(sut.getStatus()).resolves.toMatchObject({ relinkRequested: false });
    });

    it('keeps a relink the cloud commanded through a later successful check-in (FL-178)', async () => {
      let command = true;
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: command ? { commands: [{ id: 'r1', type: 'relink' }] } : {},
      }));
      cloud.on('POST /api/v1/instance/commands/r1/ack', () => ({ status: 200, body: {} }));
      makeDue();
      await sut.handleHeartbeat();
      expect(storedLink()?.heartbeat).toMatchObject({ relinkRequested: true, relinkReason: 'command' });

      // a passing key_retired afterwards does not turn the commanded relink into a key relink
      command = false;
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 401,
        body: cloudContractFixture('errors/key-retired.json'),
      }));
      makeDue();
      await sut.handleHeartbeat();
      expect(storedLink()?.heartbeat).toMatchObject({ relinkRequested: true, relinkReason: 'command' });

      cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body: {} }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
      expect(storedLink()?.heartbeat).toMatchObject({ relinkRequested: true, relinkReason: 'command' });
    });

    it('asks about a candidate on a key_retired check-in, then for a new link, without revoking (FL-178)', async () => {
      const candidateKid = await writeCandidate();
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 401,
        body: cloudContractFixture('errors/key-retired.json'),
      }));
      cloud.on('POST /id/token', (request) =>
        assertionKidOf(request) === candidateKid
          ? { status: 401, body: { error: 'invalid_client' } }
          : tokenAnswer(request),
      );
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);

      const asked = cloud.requests.find(
        (request) => request.path === '/id/token' && assertionKidOf(request) === candidateKid,
      );
      expect(asked?.dpop?.jkt).toBe(candidateKid);
      await expect(access(join(identityDir, CANDIDATE_KEY_FILE))).rejects.toThrow();
      expect(storedLink()).toMatchObject({
        status: 'linked',
        heartbeat: { failures: 1, relinkRequested: true, relinkReason: 'key' },
      });
    });

    it('still asks about a candidate on key_retired after the cloud commanded a relink (FL-177 review)', async () => {
      const before = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      const link = storedLink()!;
      metadata.set(SystemMetadataKey.FrameleafCloudLink, {
        ...link,
        heartbeat: { ...link.heartbeat!, relinkRequested: true, relinkReason: 'command' },
      });
      const candidateKid = await writeCandidate();
      // the cloud holds the candidate: the current key is retired, the candidate gets a token
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 401,
        body: cloudContractFixture('errors/key-retired.json'),
      }));
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);

      const after = metadata.get(SystemMetadataKey.FrameleafInstance) as FrameleafInstanceIdentity;
      expect(after.kid).toBe(candidateKid);
      expect(after.retiring?.kid).toBe(before.kid);
      expect(storedLink()?.status).toBe('linked');
      expect(storedLink()?.heartbeat?.relinkReason).toBe('command');
    });

    it('only counts a failure when key_retired answers a token of a key another worker replaced since (FL-178)', async () => {
      cloud.on('POST /api/v1/instance/heartbeat', async () => {
        // another worker rotates the key while this check-in is in flight
        await writeFile(
          join(identityDir, INSTANCE_KEY_FILE),
          generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }),
          { mode: 0o600 },
        );
        return { status: 401, body: { code: 'key_retired', message: 'replaced' } };
      });
      makeDue();
      await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Failed);

      expect(storedLink()).toMatchObject({ status: 'linked', heartbeat: { failures: 1 } });
      expect(storedLink()?.heartbeat?.relinkRequested).toBeFalsy();
    });

    describe('clone_suspected on the ML token (FL-185)', () => {
      const golden = cloudContractFixture<{ status: number; headers: Record<string, string>; body: unknown }>(
        'exchanges/token-clone-suspected.json',
      );
      const mlResource = () => `${cloud.url}/ml-eu`;
      const mlTokenRequests = () =>
        cloud.requests.filter(({ path, form }) => path === '/id/token' && form().get('resource') === mlResource());
      const apiTokenRequests = () =>
        cloud.requests.filter(
          ({ path, form }) => path === '/id/token' && form().get('resource') === `${cloud.url}/api`,
        );
      const cloneNotices = () =>
        mocks.event.emit.mock.calls.filter(
          ([name, notice]) =>
            name === 'AdminNotify' &&
            (notice as { dedupeKey?: string }).dedupeKey === 'frameleaf-cloud:clone-suspected',
        );
      /** The token endpoint refuses ML tokens with the golden exchange while `refuseMl` is set. */
      let refuseMl: boolean;
      /** What resolving the processing gateway uses; `repository` stands in for a restarted process. */
      const mlDeps = (
        repository = (sut as unknown as { frameleafCloudRepository: FrameleafCloudRepository })
          .frameleafCloudRepository,
      ): CloudMlGatewayDeps => ({
        configRepository: mocks.config as never,
        databaseRepository: mocks.database as never,
        systemMetadataRepository: mocks.systemMetadata as never,
        instanceIdentityRepository: identityRepository,
        frameleafCloudRepository: repository,
        eventRepository: mocks.event as never,
        logger: LoggingRepository.create(),
      });
      const heartbeatAnswers = (body: Record<string, unknown>) =>
        cloud.on('POST /api/v1/instance/heartbeat', () => ({ status: 200, body }));

      beforeEach(() => {
        refuseMl = true;
        cloud.on('POST /id/token', (request) =>
          refuseMl && request.form().get('resource') === mlResource()
            ? { status: golden.status, headers: golden.headers, body: golden.body }
            : tokenAnswer(request),
        );
      });

      it('stops ML token requests, raises the notice once and survives a restart; the API and check-ins continue', async () => {
        await expect(resolveCloudGateway(mlDeps())).resolves.toMatchObject({
          state: CloudConnectionState.Unavailable,
          detail: ML_CLONE_SUSPENDED_DETAIL,
        });
        expect(mlTokenRequests()).toHaveLength(1);
        expect(metadata.get(SystemMetadataKey.FrameleafMlSuspension)).toMatchObject({
          reason: 'clone-suspected',
          cloudUrl: cloud.url,
          instanceId: storedLink()!.instanceId,
        });
        expect(cloneNotices()).toHaveLength(1);
        await expect(sut.getStatus()).resolves.toMatchObject({ cloneSuspected: true });

        // no retry and no backoff: the next admission asks nothing, and neither does a restarted process
        await expect(resolveCloudGateway(mlDeps())).resolves.toMatchObject({
          state: CloudConnectionState.Unavailable,
          refusal: 'cloud-unavailable',
          detail: ML_CLONE_SUSPENDED_DETAIL,
        });
        await expect(
          resolveCloudGateway(mlDeps(new FrameleafCloudRepository(LoggingRepository.create()))),
        ).resolves.toMatchObject({ state: CloudConnectionState.Unavailable, detail: ML_CLONE_SUSPENDED_DETAIL });
        expect(mlTokenRequests()).toHaveLength(1);

        // API-audience tokens and the check-in keep working. The check-in's new suspicion notifies with the
        // same dedupe key, which the notification service keeps to one notice a day
        heartbeatAnswers({ cloneSuspected: true });
        sutForgetTokens();
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
        expect(apiTokenRequests().length).toBeGreaterThan(0);
        expect(cloud.requests.some(({ path }) => path === '/api/v1/instance/heartbeat')).toBe(true);
        expect(storedLink()?.heartbeat).toMatchObject({ failures: 0, cloneSuspected: true });
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(true);
        expect(cloneNotices()).toHaveLength(2);
        expect(new Set(cloneNotices().map(([, notice]) => (notice as { dedupeKey: string }).dedupeKey)).size).toBe(1);
        expect(mlTokenRequests()).toHaveLength(1);
      });

      it('resumes ML token requests once a check-in reports cloneSuspected: false', async () => {
        await resolveCloudGateway(mlDeps());
        expect(mlTokenRequests()).toHaveLength(1);

        heartbeatAnswers({ cloneSuspected: false });
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(false);
        await expect(sut.getStatus()).resolves.toMatchObject({ cloneSuspected: false });

        refuseMl = false;
        await expect(resolveCloudGateway(mlDeps())).resolves.toMatchObject({ state: CloudConnectionState.Ready });
        expect(mlTokenRequests()).toHaveLength(2);
      });

      it('stops ML token requests when a check-in first reports cloneSuspected: true', async () => {
        refuseMl = false;
        heartbeatAnswers({ cloneSuspected: true });
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
        expect(cloneNotices()).toHaveLength(1);
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(true);

        await expect(resolveCloudGateway(mlDeps())).resolves.toMatchObject({ detail: ML_CLONE_SUSPENDED_DETAIL });
        expect(mlTokenRequests()).toHaveLength(0);
        // the notice is not sent twice
        expect(cloneNotices()).toHaveLength(1);
      });

      /** `GET /v1/discovery` answers from the golden fixture with this ML status, or fails. */
      const serveDiscovery = () => {
        const discovery = cloudContractFixture<Record<string, any>>('instance/discovery-instance.json');
        const state = { ml: 'suspended' as 'suspended' | 'enabled' | 'fail', cloneSuspected: true };
        cloud.on('GET /api/v1/discovery', () =>
          state.ml === 'fail'
            ? { status: 503, body: { code: 'unavailable', message: 'down' } }
            : {
                status: 200,
                body: {
                  ...discovery,
                  services: {
                    ...discovery.services,
                    ml: { status: state.ml, reason: state.ml === 'suspended' ? 'clone-suspected' : null },
                  },
                  cloneSuspected: state.cloneSuspected,
                },
              },
        );
        return state;
      };
      const discoveryAsked = () =>
        cloud.requests.filter(({ method, path }) => method === 'GET' && path === '/api/v1/discovery');

      it('asks GET /v1/discovery on every check-in while suspended, so a failed answer never leaves it stuck', async () => {
        const discovery = serveDiscovery();
        heartbeatAnswers({ cloneSuspected: true });
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
        expect(discoveryAsked()).toHaveLength(1);
        expect(tokenNameOf(discoveryAsked()[0])).toBe('api-token');
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(true);

        // the discovery answer fails: the check-in still succeeds and the suspension stays for now
        discovery.ml = 'fail';
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
        expect(storedLink()?.heartbeat?.failures).toBe(0);
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(true);

        // a later ordinary check-in (no servicesChanged) learns ML is no longer suspended and resumes
        discovery.ml = 'enabled';
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
        expect(discoveryAsked()).toHaveLength(3);
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(false);

        refuseMl = false;
        await expect(resolveCloudGateway(mlDeps())).resolves.toMatchObject({ state: CloudConnectionState.Ready });
      });

      it('resumes when servicesChanged comes with the first report and discovery no longer suspends ML', async () => {
        const discovery = serveDiscovery();
        discovery.ml = 'enabled';
        heartbeatAnswers({ cloneSuspected: true, servicesChanged: true });
        makeDue();
        await expect(sut.handleHeartbeat()).resolves.toBe(JobStatus.Success);
        expect(cloneNotices()).toHaveLength(1);
        expect(discoveryAsked()).toHaveLength(1);
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(false);
      });

      it('resumes when discovery reports cloneSuspected: false, whatever the service status says', async () => {
        const discovery = serveDiscovery();
        heartbeatAnswers({ cloneSuspected: true });
        makeDue();
        await sut.handleHeartbeat();
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(true);

        discovery.cloneSuspected = false;
        makeDue();
        await sut.handleHeartbeat();
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(false);
      });

      it('allows one ML token probe 24 hours after the suspension, recording it again when refused', async () => {
        const dayAgo = new Date(Date.now() - ML_SUSPENSION_PROBE_AFTER_MS - 60_000).toISOString();
        const suspend = (since: string) =>
          metadata.set(SystemMetadataKey.FrameleafMlSuspension, {
            reason: 'clone-suspected',
            cloudUrl: cloud.url,
            instanceId: storedLink()!.instanceId,
            since,
          });
        suspend(new Date().toISOString());
        await resolveCloudGateway(mlDeps());
        expect(mlTokenRequests()).toHaveLength(0);

        suspend(dayAgo);
        await expect(resolveCloudGateway(mlDeps())).resolves.toMatchObject({ detail: ML_CLONE_SUSPENDED_DETAIL });
        expect(mlTokenRequests()).toHaveLength(1);
        const renewed = metadata.get(SystemMetadataKey.FrameleafMlSuspension) as { since: string };
        expect(Date.now() - Date.parse(renewed.since)).toBeLessThan(60_000);
        // a refused probe is not a new suspicion
        expect(cloneNotices()).toHaveLength(0);
        // the renewed suspension blocks again: one probe, not one per admission
        await resolveCloudGateway(mlDeps());
        expect(mlTokenRequests()).toHaveLength(1);

        suspend(dayAgo);
        refuseMl = false;
        await expect(resolveCloudGateway(mlDeps())).resolves.toMatchObject({ state: CloudConnectionState.Ready });
        expect(mlTokenRequests()).toHaveLength(2);
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(false);
      });

      it('lets only one of two concurrent admissions take the daily probe', async () => {
        metadata.set(SystemMetadataKey.FrameleafMlSuspension, {
          reason: 'clone-suspected',
          cloudUrl: cloud.url,
          instanceId: storedLink()!.instanceId,
          since: new Date(Date.now() - ML_SUSPENSION_PROBE_AFTER_MS - 60_000).toISOString(),
        });
        // like the real lock across workers: one holder at a time, the other waits its turn
        let chain: Promise<unknown> = Promise.resolve();
        const withLock = (lock: DatabaseLock, callback: () => Promise<unknown>) => {
          const run = chain.then(() => mocks.database.withLock(lock, callback));
          chain = run.catch(() => {});
          return run;
        };
        const deps = { ...mlDeps(), databaseRepository: { withLock } as never };

        const results = await Promise.all([resolveCloudGateway(deps), resolveCloudGateway(deps)]);

        expect(mlTokenRequests()).toHaveLength(1);
        expect(results.map(({ state }) => state)).toEqual([
          CloudConnectionState.Unavailable,
          CloudConnectionState.Unavailable,
        ]);
        const renewed = metadata.get(SystemMetadataKey.FrameleafMlSuspension) as { since: string };
        expect(Date.now() - Date.parse(renewed.since)).toBeLessThan(60_000);
      });

      it('ignores a suspension recorded for another link, and unlinking clears it', async () => {
        metadata.set(SystemMetadataKey.FrameleafMlSuspension, {
          reason: 'clone-suspected',
          cloudUrl: cloud.url,
          instanceId: 'another-instance',
          since: new Date().toISOString(),
        });
        refuseMl = false;
        await expect(resolveCloudGateway(mlDeps())).resolves.toMatchObject({ state: CloudConnectionState.Ready });

        refuseMl = true;
        sutForgetTokens();
        await resolveCloudGateway(mlDeps());
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(true);
        cloud.on('DELETE /api/v1/instance', () => ({ status: 200, body: {} }));
        await sut.unlink(authStub.admin);
        expect(metadata.has(SystemMetadataKey.FrameleafMlSuspension)).toBe(false);
      });
    });

    const sutForgetTokens = () =>
      (sut as unknown as { frameleafCloudRepository: FrameleafCloudRepository }).frameleafCloudRepository.forget();
  });

  describe('no sign-in client secret (FL-177, as-built decision #10)', () => {
    it('removes a client secret an earlier version saved when the server starts', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, {
        oauth: { issuerUrl: 'https://login.example.test', clientSecret: 'upstream' },
        frameleafCloud: { signIn: { buttonText: 'Use Frameleaf', clientSecret: 'old-secret' } },
      });
      clearConfigCache();
      await sut.onBootstrap();

      const stored = metadata.get(SystemMetadataKey.SystemConfig);
      expect(JSON.stringify(stored)).not.toContain('old-secret');
      expect(stored).toMatchObject({ frameleafCloud: { signIn: { buttonText: 'Use Frameleaf' } } });
      // the administrator's own provider keeps its secret (FL-177 review)
      expect(stored).toMatchObject({ oauth: { issuerUrl: 'https://login.example.test', clientSecret: 'upstream' } });
    });

    it('leaves the settings alone when there is no secret to remove', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, { frameleafCloud: { signIn: { buttonText: 'Use Frameleaf' } } });
      await sut.onBootstrap();
      expect(
        mocks.systemMetadata.set.mock.calls.filter(([key]) => key === SystemMetadataKey.SystemConfig),
      ).toHaveLength(0);
    });

    it('treats secret.rotate as dropping cached tokens and discovery', async () => {
      await linkNow();
      cloud.on('POST /api/v1/instance/heartbeat', () => ({
        status: 200,
        body: { commands: [{ id: 's1', type: 'secret.rotate' }] },
      }));
      cloud.on('POST /api/v1/instance/commands/s1/ack', () => ({ status: 200, body: {} }));
      makeDue();
      await sut.handleHeartbeat();

      const ack = cloud.requests.find(({ path }) => path === '/api/v1/instance/commands/s1/ack')!;
      expect(ack.json()).toEqual({ result: 'done', detail: null });
      // the acknowledgement needed a new token and a new discovery read after the rotation
      const after = pathsCalled().slice(pathsCalled().indexOf('POST /api/v1/instance/heartbeat') + 1);
      expect(after).toEqual([
        'GET /.well-known/frameleaf-services',
        'POST /id/token',
        'POST /api/v1/instance/commands/s1/ack',
      ]);
    });
  });

  describe('Sign in with Frameleaf people (FL-541)', () => {
    const emma = { id: 'u-emma', name: 'Emma', email: 'emma@example.com' };
    const sam = { id: 'u-sam', name: 'Sam', email: 'sam@example.com' };
    beforeEach(() => {
      mocks.user.getList.mockResolvedValue([sam, emma] as never);
      mocks.frameleafAccount.listLinks.mockResolvedValue([{ userId: sam.id, email: 'sam@frameleaf.app' }]);
      mocks.email.renderEmail.mockResolvedValue({ html: '<p/>', text: 'text' });
    });

    it('lists who has linked by name, those not linked first, and cannot remind without email', async () => {
      await expect(sut.getSignInPeople()).resolves.toEqual({
        people: [
          { id: emma.id, name: 'Emma', email: emma.email, linked: false, frameleafEmail: null },
          { id: sam.id, name: 'Sam', email: sam.email, linked: true, frameleafEmail: 'sam@frameleaf.app' },
        ],
        canRemind: false,
      });
      mocks.user.get.mockResolvedValue(emma as never);
      await expect(sut.remindSignIn(authStub.admin, emma.id)).rejects.toThrow('Email and a public address');
      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.SendMail }));
    });

    it('emails a reminder to someone who has not linked, never to someone who has', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, {
        notifications: { smtp: { enabled: true } },
        server: { externalDomain: 'https://photos.example.com' },
      });
      clearConfigCache();
      await expect(sut.getSignInPeople()).resolves.toMatchObject({ canRemind: true });

      mocks.user.get.mockResolvedValue(sam as never);
      await expect(sut.remindSignIn(authStub.admin, sam.id)).rejects.toThrow('already linked');

      mocks.user.get.mockResolvedValue(emma as never);
      await sut.remindSignIn(authStub.admin, emma.id);
      expect(mocks.email.renderEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            displayName: 'Emma',
            link: 'https://photos.example.com/user-settings?area=preferences&section=frameleaf-account',
          }),
        }),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.SendMail,
        data: expect.objectContaining({ to: emma.email }),
      });
    });
  });

  describe('Sign in with Frameleaf settings (FL-158)', () => {
    it('reports the linked accounts and offers the button at home only once linked', async () => {
      mocks.frameleafAccount.countLinks.mockResolvedValue(3);
      await expect(sut.getStatus()).resolves.toMatchObject({ signInLinkedAccounts: 3, signInShowOnLocalLogin: false });
      await expect(sut.updateSignIn(authStub.admin, { showOnLocalLogin: true })).rejects.toThrow(
        'Link this server first.',
      );

      await linkNow();
      await expect(sut.updateSignIn(authStub.admin, { showOnLocalLogin: true })).resolves.toMatchObject({
        signInShowOnLocalLogin: true,
        signInClientId: localInstanceId(),
      });
      await expect(sut.updateSignIn(authStub.admin, { buttonText: 'Use Frameleaf' })).resolves.toMatchObject({
        signInShowOnLocalLogin: true,
        signInButtonText: 'Use Frameleaf',
      });

      // FL-146 (FL-66): listed in the settings history as a Frameleaf Cloud change by this administrator
      const history = metadata.get(SystemMetadataKey.SystemConfigHistory) as ConfigHistory;
      expect(history.entries[0]).toMatchObject({
        source: 'frameleaf-cloud',
        actorId: authStub.admin.user.id,
        changes: [expect.objectContaining({ path: 'frameleafCloud.signIn.buttonText', after: '"Use Frameleaf"' })],
      });
    });

    it('sets the storage quota for invited accounts, unlimited by default (FL-235)', async () => {
      await expect(sut.getStatus()).resolves.toMatchObject({ signInInvitedStorageQuota: null });
      await expect(sut.updateSignIn(authStub.admin, { invitedStorageQuota: 25 })).resolves.toMatchObject({
        signInInvitedStorageQuota: 25,
      });
      await expect(sut.updateSignIn(authStub.admin, { invitedStorageQuota: null })).resolves.toMatchObject({
        signInInvitedStorageQuota: null,
      });
    });
  });

  describe('remote access settings (FL-161)', () => {
    const remoteAccess = () =>
      (metadata.get(SystemMetadataKey.SystemConfig) as { frameleafCloud?: { remoteAccess?: Record<string, boolean> } })
        ?.frameleafCloud?.remoteAccess;

    it('keeps originals and passwords off the relay until an administrator turns them on, once linked', async () => {
      await expect(sut.getStatus()).resolves.toMatchObject({
        allowOriginalsOverRelay: false,
        allowPasswordOverRelay: false,
      });
      await expect(sut.updateRemoteAccess(authStub.admin, { allowOriginalsOverRelay: true })).rejects.toThrow(
        'Link this server first.',
      );
      // turning a setting off never needs a link
      await expect(sut.updateRemoteAccess(authStub.admin, { allowPasswordOverRelay: false })).resolves.toMatchObject({
        allowPasswordOverRelay: false,
      });

      await linkNow();
      await expect(sut.updateRemoteAccess(authStub.admin, { allowOriginalsOverRelay: true })).resolves.toMatchObject({
        allowOriginalsOverRelay: true,
        allowPasswordOverRelay: false,
      });
      await expect(sut.updateRemoteAccess(authStub.admin, { allowPasswordOverRelay: true })).resolves.toMatchObject({
        allowOriginalsOverRelay: true,
        allowPasswordOverRelay: true,
      });
      expect(remoteAccess()).toEqual({ allowOriginalsOverRelay: true, allowPasswordOverRelay: true });
      expect(mocks.event.emit).toHaveBeenCalledWith('ConfigUpdate', expect.anything());
    });

    it('turns both back off when the server is unlinked', async () => {
      await linkNow();
      await sut.updateRemoteAccess(authStub.admin, { allowOriginalsOverRelay: true, allowPasswordOverRelay: true });
      cloud.on('DELETE /api/v1/instance', () => ({ status: 200, body: {} }));

      await sut.unlink(authStub.admin);

      expect(remoteAccess()?.allowOriginalsOverRelay ?? false).toBe(false);
      expect(remoteAccess()?.allowPasswordOverRelay ?? false).toBe(false);
      await expect(sut.getStatus()).resolves.toMatchObject({
        allowOriginalsOverRelay: false,
        allowPasswordOverRelay: false,
      });
    });
  });

  describe('unlink (FL-155)', () => {
    it('forgets a pending recovery rotation (FL-175)', async () => {
      await linkNow();
      cloud.on('DELETE /api/v1/instance', () => ({ status: 200, body: {} }));
      await writeFile(join(identityDir, ROTATION_NEEDED_FILE), 'not json');
      await sut.unlink(authStub.admin);
      await expect(access(join(identityDir, ROTATION_NEEDED_FILE))).rejects.toThrow();
    });

    it('tells the cloud, clears the link and switches cloud features off', async () => {
      await linkNow();
      cloud.on('DELETE /api/v1/instance', () => ({ status: 200, body: {} }));
      metadata.set(SystemMetadataKey.SystemConfig, { frameleafCloud: { cloudMl: { enabled: true } } });
      clearConfigCache();

      await expect(sut.unlink(authStub.admin)).resolves.toMatchObject({ state: 'unlinked', account: null });
      expect(pathsCalled()).toContain('DELETE /api/v1/instance');
      expect(storedLink()).toMatchObject({ status: 'unlinked', desired: { remoteAccess: false, cloudBackup: false } });
      expect(storedLink()?.instanceId).toBeUndefined();
      expect(cloudMlEnabled()).toBe(false);
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.CloudUnlinked, actorId: authStub.admin.user.id }),
      ]);
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_frameleaf_cloud', admin.id, { topic: 'link' });
    });

    it('ends every Sign in with Frameleaf session, removes the account links and the client secret (FL-158)', async () => {
      await linkNow();
      cloud.on('DELETE /api/v1/instance', () => ({ status: 200, body: {} }));
      metadata.set(SystemMetadataKey.SystemConfig, { frameleafCloud: { signIn: { clientSecret: 'secret' } } });
      clearConfigCache();
      mocks.frameleafAccount.deleteAllSessions.mockResolvedValue(['session-1', 'session-2']);
      mocks.session.delete.mockResolvedValue();

      await sut.unlink(authStub.admin);
      expect(mocks.session.delete).toHaveBeenCalledWith('session-1');
      expect(mocks.session.delete).toHaveBeenCalledWith('session-2');
      expect(mocks.event.emit).toHaveBeenCalledWith('SessionDelete', { sessionId: 'session-2' });
      expect(mocks.frameleafAccount.deleteAllLinks).toHaveBeenCalled();
      const stored = metadata.get(SystemMetadataKey.SystemConfig) as
        { frameleafCloud?: { signIn?: { clientSecret?: string } } } | undefined;
      expect(stored?.frameleafCloud?.signIn?.clientSecret ?? '').toBe('');
    });

    it('removes the plan certificate and keeps the supporter key’s (FL-177, as-built decision #12)', async () => {
      await linkNow();
      cloud.on('DELETE /api/v1/instance', () => ({ status: 200, body: {} }));
      const key = { kind: 'server', source: 'key', kid: 'key-kid', certificate: 'key.jws' };
      const plan = { kind: 'plan', source: 'account', kid: 'plan-kid', certificate: 'plan.jws' };
      metadata.set(SystemMetadataKey.FrameleafLicense, { key, plan, noticeState: 'active' });

      await sut.unlink(authStub.admin);
      expect(metadata.get(SystemMetadataKey.FrameleafLicense)).toEqual({ key, plan: null, noticeState: 'active' });
      expect(mocks.websocket.clientSend).toHaveBeenCalledWith('on_frameleaf_cloud', admin.id, { topic: 'license' });
    });

    it('removes the plan certificate on a cloud-side revoke too', async () => {
      await linkNow();
      metadata.set(SystemMetadataKey.FrameleafLicense, {
        key: null,
        plan: { kind: 'plan', source: 'account', kid: 'plan-kid', certificate: 'plan.jws' },
      });
      cloud.on('POST /id/token', () => ({ status: 401, body: { error: 'invalid_client' } }));
      (sut as unknown as { frameleafCloudRepository: FrameleafCloudRepository }).frameleafCloudRepository.forget();
      makeDue();
      await sut.handleHeartbeat();

      expect(storedLink()?.status).toBe('revoked');
      expect(metadata.get(SystemMetadataKey.FrameleafLicense)).toEqual({ key: null, plan: null });
    });

    it('unlinks locally even when the cloud cannot be reached', async () => {
      await linkNow();
      cloud.on('DELETE /api/v1/instance', () => ({ status: 503, body: { code: 'down', message: 'down' } }));
      await expect(sut.unlink(authStub.admin)).resolves.toMatchObject({ state: 'unlinked' });
    });
  });
});
