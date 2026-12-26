import { HttpException } from '@nestjs/common';
import {
  type DatabaseConnection,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { createHash, randomUUID, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { DB } from 'src/schema/index.js';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  DatabaseLock,
  MediaOperationKind,
  MediaOperationStatus,
  MlAdmissionRefusal,
  NotificationLevel,
  NotificationType,
} from 'src/enum.js';
import { BuddyBackupRepository, type BuddyState } from 'src/repositories/buddy-backup.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { type MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { RateLimitRepository } from 'src/repositories/rate-limit.repository.js';
import { BuddyBackupCaptureService, type BuddyCapture } from 'src/services/buddy-backup-capture.service.js';
import { BuddyBackupPeerService } from 'src/services/buddy-backup-peer.service.js';
import { BuddyBackupService } from 'src/services/buddy-backup.service.js';
import {
  buddyObjectId,
  createBuddyKeyring,
  encryptBuddyBlock,
  wrapBuddyKeyring,
} from 'src/utils/buddy-backup-crypto.js';
import { buddyCommitReceipt } from 'src/utils/buddy-backup-protocol.js';
import { type BuddySignedSnapshot, BuddyVault } from 'src/utils/buddy-backup-vault.js';
import { CLOUD_BACKUP_MANIFEST_FORMAT } from 'src/utils/cloud-backup.js';
import { BuddyGrantResponse, BuddyPairing } from 'src/utils/frameleaf-buddy.js';
import { FrameleafCloudError } from 'src/utils/frameleaf-cloud.js';
import { type FrameleafKeySigner, jwsSigningInput } from 'src/utils/frameleaf-dpop.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { makeLicenseSigner } from 'test/fixtures/frameleaf-license.fixture.js';
import { automock } from 'test/utils.js';

// Only the waits between two commits and at the request limit are skipped.
vi.mock('src/utils/execution-signal.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  executionDelay: () => Promise.resolve(),
}));

const now = new Date('2026-10-02T23:59:00.000Z');

const makeSigner = (): FrameleafKeySigner => {
  const { privateKey, key } = makeLicenseSigner();
  return {
    kid: key.kid,
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: key.x },
    signBytes: (bytes) => sign(null, bytes, privateKey),
    sign: (header, payload) => {
      const input = jwsSigningInput(header, payload);
      return `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`;
    },
  };
};

const createRunFixture = async (directory: string) => {
  const source = makeSigner();
  const destination = makeSigner();
  const instanceId = randomUUID();
  const buddyId = randomUUID();
  const ring = createBuddyKeyring(randomUUID());
  const priorSnapshot = randomUUID();
  const pairing = BuddyPairing.parse({
    version: 1,
    pairId: randomUUID(),
    state: 'active',
    readUntil: null,
    vaults: [
      {
        vaultId: ring.vaultId,
        sourceInstanceId: instanceId,
        destinationInstanceId: buddyId,
        sourceKey: source.publicJwk,
        destinationKey: destination.publicJwk,
        quotaBytes: 10 * 1024 ** 3,
        retention: { days: 30, monthly: 12 },
      },
      {
        vaultId: randomUUID(),
        sourceInstanceId: buddyId,
        destinationInstanceId: instanceId,
        sourceKey: destination.publicJwk,
        destinationKey: source.publicJwk,
        quotaBytes: 10 * 1024 ** 3,
        retention: { days: 30, monthly: 12 },
      },
    ],
  });
  const operation = {
    id: randomUUID(),
    ownerId: authStub.admin.user.id,
    kind: MediaOperationKind.BuddyBackup,
    status: MediaOperationStatus.Rendering,
    claimToken: 'first-claim',
    cancelRequestedAt: null,
    pauseRequestedAt: null,
    result: {},
    snapshot: { version: 1, task: 'backup', pairId: pairing.pairId, vaultId: ring.vaultId, keyVersion: 1 },
  } as unknown as MediaOperation;
  const state: BuddyState = {
    version: 1,
    settings: {
      directory: join(directory, 'incoming'),
      quotaBytes: 10 * 1024 ** 3,
      uploadMbps: 20,
      downloadMbps: 20,
      schedule: '0 2 * * *',
      timezone: 'UTC',
      windowStart: '00:00',
      windowEnd: '00:00',
      pausedSending: false,
      pausedReceiving: true,
      includeDerived: false,
      configurationFiles: [],
    },
    pairing,
    recoveryVerified: true,
    probeVerified: true,
    nextScheduledAt: null,
    lastCompleteAt: '2026-10-01T02:00:00.000Z',
    lastVerifiedAt: null,
    lastSequence: 7,
    run: {
      id: operation.id,
      state: 'sending',
      startedAt: now.toISOString(),
      finishedAt: null,
      uploadedBytes: 0,
      totalBytes: 0,
      objects: 3,
      uploadedObjects: 0,
      error: null,
    },
  };
  await writeFile(join(directory, 'state.json'), JSON.stringify(state));
  await writeFile(join(directory, `${ring.vaultId}.keys.json`), JSON.stringify(ring));
  const repository = new BuddyBackupRepository(undefined as never, undefined as never);
  vi.spyOn(repository, 'root').mockReturnValue(directory);
  // Lock admission is covered by repository/PG specs; keep the real durable state reader and writer here.
  vi.spyOn(repository, 'locked').mockImplementation((_name, callback) => callback(undefined as never));
  const capture = new BuddyBackupCaptureService(repository, undefined as never, undefined as never, undefined as never);
  vi.spyOn(capture, 'reconcile').mockResolvedValue(undefined);
  const release = vi
    .spyOn(capture, 'release')
    .mockImplementation((id) => rm(capture.runDirectory(id), { recursive: true, force: true }));
  const captured: BuddyCapture = {
    manifest: {
      version: 1,
      vaultId: ring.vaultId,
      snapshotId: randomUUID(),
      sequence: 8,
      previous: priorSnapshot,
      frameleafVersion: 'test',
      contents: {},
      library: {
        format: CLOUD_BACKUP_MANIFEST_FORMAT,
        version: 2,
        instanceId,
        createdAt: now.toISOString(),
        database: null,
        assets: {},
        albums: {},
        people: {},
        profiles: {},
      },
      assetLinks: {},
      assetFiles: {},
      dependencies: [],
      configurationFiles: [],
      environment: {},
      storageRoot: directory,
      storageRoots: [directory],
      settings: { system: null, users: [] },
    },
    manifestBlocks: [],
    objects: [],
  };
  const addBlock = async (plain: Buffer) => {
    const key = Buffer.from(ring.keys[1], 'base64url');
    const id = buddyObjectId(key, ring.vaultId, plain);
    const sealed = encryptBuddyBlock(key, { vaultId: ring.vaultId, id, keyVersion: 1 }, plain);
    await writeFile(capture.blockPath(id, operation.id), sealed);
    captured.objects.push(BuddyVault.receipt(id, sealed));
    return id;
  };
  await mkdir(join(capture.runDirectory(operation.id), 'blocks'), { recursive: true });
  for (const plain of [Buffer.from('captured original'), Buffer.from('captured sidecar')]) {
    const id = await addBlock(plain);
    captured.manifest.contents[createHash('sha256').update(plain).digest('hex')] = {
      blocks: [id],
      bytes: plain.length,
      keyVersion: 1,
    };
  }
  captured.manifestBlocks.push(await addBlock(Buffer.from(JSON.stringify(captured.manifest))));
  const capturePath = join(capture.runDirectory(operation.id), 'capture.json');
  await writeFile(capturePath, JSON.stringify(captured));
  const captureBytes = await readFile(capturePath);
  const peer = automock(BuddyBackupPeerService, { strict: false });
  peer.identity.mockResolvedValue({ instanceId } as Awaited<ReturnType<BuddyBackupPeerService['identity']>>);
  peer.signer.mockReturnValue(source);
  const grant = BuddyGrantResponse.parse({
    version: 1,
    token: 'signed-test-capability',
    expiresAt: new Date(now.getTime() + 300_000).toISOString(),
    claims: {
      version: 1,
      iss: 'https://cloud.test',
      aud: 'frameleaf-buddy',
      sub: instanceId,
      jti: randomUUID(),
      iat: Math.floor(now.getTime() / 1000),
      exp: Math.floor(now.getTime() / 1000) + 300,
      pairId: pairing.pairId,
      vaultId: ring.vaultId,
      sourceInstanceId: instanceId,
      destinationInstanceId: buddyId,
      scope: 'write',
      cnf: { jkt: source.kid, jwk: source.publicJwk },
      destinationKey: destination.publicJwk,
    },
    connections: [
      {
        kind: 'local',
        uri: 'https://buddy.test',
        protocol: 'https',
        address: 'buddy.test',
        port: 443,
        local: true,
        relay: false,
        ipv6: false,
        custom: false,
        dnsRebindingProtection: true,
        httpsRequired: true,
        verified: true,
      },
    ],
  });
  peer.grant.mockResolvedValue(grant);
  const operations = automock(MediaOperationRepository, { strict: false });
  operations.getActiveOfKind.mockImplementation((kind) =>
    Promise.resolve(kind === MediaOperationKind.BuddyBackup ? { id: operation.id, fingerprint: null } : undefined),
  );
  operations.getOfKind.mockImplementation(() => Promise.resolve(operation));
  operations.reportProgress.mockResolvedValue(true);
  operations.setBulkResult.mockResolvedValue(operation);
  operations.beginValidation.mockResolvedValue(true);
  operations.complete.mockResolvedValue(true);
  operations.requeue.mockImplementation(async (_id, _token, _options, settled) => {
    await settled?.(undefined as never);
    return true;
  });
  operations.requestPause.mockResolvedValue(operation);
  operations.resume.mockResolvedValue(operation);
  operations.requestCancel.mockResolvedValue(operation);
  operations.acknowledgeCancel.mockResolvedValue(true);
  operations.claimNext.mockResolvedValue(undefined);
  const rates = automock(RateLimitRepository, { strict: false });
  rates.hit.mockResolvedValue({ count: 1, resetSeconds: 1 });
  const logger = automock(LoggingRepository, { strict: false });
  const events = automock(EventRepository, { args: [undefined, undefined, logger], strict: false });
  const service = new BuddyBackupService(repository, peer, capture, operations, rates, events, logger);
  vi.spyOn(service, 'tick').mockImplementation(() => {});
  vi.spyOn(service, 'status').mockResolvedValue({} as never);
  const worker = service as unknown as {
    run: (operation: MediaOperation, token: string) => Promise<void>;
    drain: () => Promise<void>;
    housekeepingAt: number;
  };
  worker.housekeepingAt = Number.MAX_SAFE_INTEGER;
  const transport = {
    objects: new Map<string, Buffer>(),
    commits: [] as BuddySignedSnapshot[],
    onUpload: (): Promise<void> => Promise.resolve(),
    uploadStatus: 200,
    uploads: 0,
    onCommit: (_envelope: BuddySignedSnapshot): Promise<Response | undefined> => Promise.resolve(undefined),
    published: [] as BuddySignedSnapshot[],
    listed: [] as Array<{ id: string; sequence: number; keyVersion: number; createdAt: string }>,
    interruptAt: 2,
  };
  const replies = automock(BuddyBackupPeerService, { strict: false });
  replies.signer.mockReturnValue(destination);
  // Only transport and PG are mocked. Production client request/proof/receipt validation still runs.
  const fetch = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
    const path = new URL(String(input)).pathname.split(`/${ring.vaultId}/`)[1];
    let data: unknown =
      path === 'snapshots' && options?.method === 'GET'
        ? [...transport.listed, { id: priorSnapshot, sequence: 7, keyVersion: 1, createdAt: state.lastCompleteAt }]
        : { ok: true };
    const published = transport.published.find(({ snapshot }) => path === `snapshots/${snapshot.id}`);
    if (published) data = published;
    if (path === 'inventory') {
      const { ids } = JSON.parse(options!.body as string) as { ids: string[] };
      data = ids
        .filter((id) => transport.objects.has(id))
        .map((id) => BuddyVault.receipt(id, transport.objects.get(id)!));
    }
    if (path.startsWith('objects/')) {
      const chunks: Buffer[] = [];
      for await (const chunk of options!.body as unknown as Readable) chunks.push(Buffer.from(chunk));
      if (++transport.uploads === transport.interruptAt) await transport.onUpload();
      if (transport.uploadStatus !== 200) return new Response(null, { status: transport.uploadStatus });
      const id = path.slice('objects/'.length);
      const bytes = Buffer.concat(chunks);
      transport.objects.set(id, bytes);
      data = BuddyVault.receipt(id, bytes);
    }
    if (path === 'snapshots' && options?.method === 'POST') {
      const envelope = JSON.parse(options.body as string) as BuddySignedSnapshot;
      transport.commits.push(envelope);
      const refusal = await transport.onCommit(envelope);
      if (refusal) return refusal;
      data = buddyCommitReceipt(envelope);
    }
    const proof = (options!.headers as Record<string, string>).DPoP;
    const { jti } = JSON.parse(Buffer.from(proof.split('.', 2)[1], 'base64url').toString()) as { jti: string };
    return Response.json(
      BuddyBackupPeerService.prototype.signed.call(
        replies,
        {
          grant: grant.claims,
          requestId: jti,
          vault: new BuddyVault(directory, ring.vaultId),
          quotaBytes: state.settings!.quotaBytes,
          uploadMbps: 20,
          downloadMbps: 20,
          sourceKey: source.publicJwk,
        },
        data,
      ),
    );
  });
  vi.stubGlobal('fetch', fetch);
  return {
    service,
    events,
    worker,
    repository,
    capture,
    release,
    operations,
    transport,
    grant,
    operation,
    captured,
    capturePath,
    captureBytes,
    state,
    fetch,
  };
};

/** The first request and each of its waited retries are refused. */
const staysLimited = (fetch: { mockResolvedValueOnce: (response: Response) => unknown }) => {
  for (let request = 0; request < 4; request++) fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
};

describe('Buddy production run controls and checkpoints', () => {
  let directory: string;
  let fixture: Awaited<ReturnType<typeof createRunFixture>>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    vi.stubEnv('FRAMELEAF_BUDDY_BACKUP', 'true');
    directory = await mkdtemp(join(tmpdir(), 'buddy-run-control-'));
    fixture = await createRunFixture(directory);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  });

  it.each([
    ['2026-09-25T00:00:00.000Z', 'ended', '2026-11-07T12:30:00.000Z', 'buddy-backup-stale', 'buddy-pairing-ended'],
    [null, 'blocked', null, 'buddy-backup-first-stale', 'buddy-access-blocked'],
  ] as const)(
    'registers the %s / %s maintenance notices (FL-329)',
    async (lastCompleteAt, state, readUntil, stale, access) => {
      const { service, events, repository } = fixture;
      const current = await repository.update((current) => ({
        ...current,
        lastCompleteAt,
        protectionStartedAt: '2026-09-25T00:00:00.000Z',
        pairing: { ...current.pairing!, state, readUntil },
      }));
      await mkdir(current.settings!.directory, { recursive: true });
      vi.mocked(service.peer.pairing).mockResolvedValue(current.pairing);
      vi.mocked(service.peer.cloud).mockResolvedValue({ version: 1, reports: [] });
      vi.spyOn(BuddyVault.prototype, 'prune').mockResolvedValue({ committedBytes: 0, reservedBytes: 0 });
      vi.spyOn(BuddyVault.prototype, 'usage').mockResolvedValue({ committedBytes: 99 * 1024 ** 3, reservedBytes: 0 });

      await service['housekeeping']();
      const notices = events.emit.mock.calls.filter(([event]) => event === 'AdminNotify').map(([, notice]) => notice);
      expect(notices).toEqual([
        expect.objectContaining({ dedupeKey: 'buddy:stale', systemTemplate: { version: 1, key: stale, args: {} } }),
        expect.objectContaining({
          dedupeKey: 'buddy:capacity',
          systemTemplate: { version: 1, key: 'buddy-storage-low', args: {} },
        }),
        expect.objectContaining({
          dedupeKey: `buddy:${state}`,
          systemTemplate: { version: 1, key: access, args: readUntil ? { readUntil } : {} },
        }),
      ]);
      for (const notice of notices) {
        expect(notice).toMatchObject({
          type: NotificationType.SystemMessage,
          level: NotificationLevel.Warning,
          dedupeDays: 1,
        });
      }
    },
  );

  it.each(['timeout', 'reset', 'http-503'] as const)(
    'charges %s to the automatic retry budget and preserves its capture',
    async (fault) => {
      const { worker, operation, operations, fetch, capturePath, captureBytes } = fixture;
      if (fault === 'http-503') fetch.mockResolvedValue(new Response(null, { status: 503 }));
      else if (fault === 'reset')
        fetch.mockRejectedValue(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }));
      else fetch.mockRejectedValue(new DOMException('stalled peer', 'TimeoutError'));
      await worker.run(operation, 'first-claim');
      expect(operations.requeue).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledWith(
        operation.id,
        'first-claim',
        expect.objectContaining({ errorCode: 'buddy_incomplete' }),
        { retry: true },
      );
      expect(await readFile(capturePath)).toEqual(captureBytes);
      // FL-406: the attention notice carries its template; the error text itself stays verbatim
      const notice = fixture.events.emit.mock.calls
        .filter(([event]) => event === 'AdminNotify')
        .map(([, body]) => body as { dedupeKey?: string; description?: string })
        .find((body) => body.dedupeKey === 'buddy:incomplete');
      expect(notice).toMatchObject({
        title: 'Buddy Backup needs attention',
        systemTemplate: { version: 1, key: 'buddy-backup-incomplete', args: { error: notice?.description } },
      });
    },
  );

  it('pauses at an upload checkpoint and resumes the same capture without resending acknowledged objects', async () => {
    const {
      service,
      worker,
      operations,
      operation,
      repository,
      transport,
      capturePath,
      captureBytes,
      release,
      captured,
      fetch,
      state,
    } = fixture;
    let paused = false;
    transport.onUpload = async () => {
      if (paused) return;
      paused = true;
      await service.control(authStub.admin, { action: 'pause-sending' });
    };
    await worker.run(operation, 'first-claim');

    expect(operations.requestPause).toHaveBeenCalledWith(operation.id, operation.ownerId, [
      MediaOperationKind.BuddyBackup,
      MediaOperationKind.BuddyRestore,
    ]);
    expect(operations.requeue).toHaveBeenCalledExactlyOnceWith(operation.id, 'first-claim', {
      delayMs: 30_000,
      returnAttempt: true,
    });
    expect(await repository.state()).toMatchObject({
      lastCompleteAt: state.lastCompleteAt,
      lastSequence: 7,
      settings: { pausedSending: true, pausedReceiving: true },
      run: { state: 'paused', uploadedObjects: 2 },
    });
    expect(await readFile(capturePath)).toEqual(captureBytes);
    expect(release).not.toHaveBeenCalled();
    expect(transport.commits).toHaveLength(0);

    await service.control(authStub.admin, { action: 'resume-sending' });
    expect(operations.resume).toHaveBeenCalledExactlyOnceWith(operation.id, operation.ownerId);
    operation.claimToken = 'replacement-claim';
    await worker.run(operation, 'replacement-claim');
    expect(fetch.mock.calls.filter(([url]) => String(url).includes('/objects/'))).toHaveLength(3);
    expect(transport.commits).toHaveLength(1);
    expect(transport.commits[0].snapshot).toMatchObject({
      id: captured.manifest.snapshotId,
      sequence: 8,
      previous: captured.manifest.previous,
    });
    expect(operations.complete).toHaveBeenCalledExactlyOnceWith(
      operation.id,
      'replacement-claim',
      { resultAssetId: null },
      undefined,
      true,
    );
    expect(await repository.state()).toMatchObject({
      lastCompleteAt: transport.commits[0].snapshot.createdAt,
      lastSequence: 8,
      settings: { pausedSending: false, pausedReceiving: true },
      run: { state: 'complete', uploadedObjects: 3 },
    });
    expect(release).toHaveBeenCalledExactlyOnceWith(operation.id);
  });

  it('keeps restart staging until cancel acknowledgement, then starts a fresh operation', async () => {
    const { service, worker, operations, operation, repository, capturePath, captureBytes, release, state, transport } =
      fixture;
    transport.onUpload = async () => {
      await service.control(authStub.admin, { action: 'restart' });
      expect(operations.requestCancel).toHaveBeenCalledExactlyOnceWith(operation.id, operation.ownerId);
      expect(await readFile(capturePath)).toEqual(captureBytes);
      expect(release).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(join(directory, 'restart.json'), 'utf8'))).toEqual({
        ownerId: operation.ownerId,
      });
      // The real repository's cancel-request transition is independently covered by its PG spec.
      operation.cancelRequestedAt = new Date();
    };
    await worker.run(operation, 'first-claim');
    expect(transport.objects.size).toBe(2);
    expect(release).toHaveBeenCalledExactlyOnceWith(operation.id);
    expect(operations.acknowledgeCancel).toHaveBeenCalledExactlyOnceWith(operation.id, 'first-claim', {
      released: true,
    });
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(operations.acknowledgeCancel.mock.invocationCallOrder[0]);
    operations.getActiveOfKind.mockResolvedValue(undefined);
    operations.createExclusive.mockResolvedValue({
      created: { ...operation, id: randomUUID(), cancelRequestedAt: null },
    });
    await worker.drain();
    expect(operations.createExclusive).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: operation.ownerId,
        kind: MediaOperationKind.BuddyBackup,
        snapshot: operation.snapshot,
      }),
      DatabaseLock.BuddyBackup,
    );
    await expect(readFile(join(directory, 'restart.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await repository.state()).toMatchObject({
      lastCompleteAt: state.lastCompleteAt,
      lastSequence: 7,
      settings: { pausedReceiving: true },
    });
    expect(transport.commits).toHaveLength(0);
    expect(operations.complete).not.toHaveBeenCalled();
  });

  it('preserves the encrypted capture and last restore point when a grant expires during an upload', async () => {
    const { worker, operation, transport, grant, operations, repository, capturePath, captureBytes, release, state } =
      fixture;
    // Let the first batch's signed acknowledgements settle before the final upload expires.
    transport.interruptAt = 3;
    transport.onUpload = () => {
      vi.setSystemTime(new Date(grant.claims.exp * 1000 + 1));
      transport.uploadStatus = 401;
      return Promise.resolve();
    };
    await worker.run(operation, 'first-claim');
    expect(transport.objects.size).toBe(2);
    expect(transport.commits).toHaveLength(0);
    expect(operations.beginValidation).not.toHaveBeenCalled();
    expect(operations.complete).not.toHaveBeenCalled();
    expect(operations.requeue).toHaveBeenCalledWith(
      operation.id,
      'first-claim',
      expect.objectContaining({ returnAttempt: true }),
      expect.any(Function),
    );
    expect(await repository.state()).toMatchObject({
      lastCompleteAt: state.lastCompleteAt,
      lastSequence: 7,
      run: { state: 'waiting-authorization' },
    });
    expect(await readFile(capturePath)).toEqual(captureBytes);
    expect(release).not.toHaveBeenCalled();
  });

  it.each(['handed back', 'cancelled'])('shows a run whose execution ends as paused once it is %s', async (how) => {
    const { worker, operation, transport, operations, repository, release } = fixture;
    operation.claimToken = 'first-claim';
    operations.heartbeat.mockResolvedValue(false);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
    transport.onUpload = async () => {
      if (how === 'cancelled') operation.cancelRequestedAt = new Date();
      await vi.advanceTimersByTimeAsync(5000);
    };
    await worker.run(operation, 'first-claim');
    expect(await repository.state()).toMatchObject({ run: { state: 'paused' } });
    expect(operations.fail).not.toHaveBeenCalled();
    if (how === 'cancelled') {
      expect(operations.acknowledgeCancel).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledExactlyOnceWith(operation.id);
    } else {
      expect(operations.requeue).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled();
    }
  });

  it('does not commit a restore point when pairing revocation is learned during an upload', async () => {
    const { worker, operation, transport, operations, repository, capturePath, captureBytes, release, state } = fixture;
    transport.onUpload = async () => {
      await repository.update((state) => ({ ...state, pairing: { ...state.pairing!, state: 'blocked' } }));
    };
    await worker.run(operation, 'first-claim');
    expect(transport.objects.size).toBe(2);
    expect(transport.commits).toHaveLength(0);
    expect(operations.complete).not.toHaveBeenCalled();
    expect(operations.requeue).toHaveBeenCalledExactlyOnceWith(operation.id, 'first-claim', {
      delayMs: 30_000,
      returnAttempt: true,
    });
    expect(await repository.state()).toMatchObject({
      lastCompleteAt: state.lastCompleteAt,
      lastSequence: 7,
      run: { state: 'paused' },
    });
    expect(await readFile(capturePath)).toEqual(captureBytes);
    expect(release).not.toHaveBeenCalled();
  });

  it.each(['restore', 'window'] as const)('yields to %s and keeps its upload checkpoint', async (reason) => {
    const { worker, operation, transport, operations, repository, capturePath, captureBytes, release, state } = fixture;
    let restoring = false;
    operations.getActiveOfKind.mockImplementation((kind) =>
      Promise.resolve(
        kind === MediaOperationKind.BuddyRestore && restoring
          ? { id: 'priority-restore', fingerprint: null }
          : kind === MediaOperationKind.BuddyBackup
            ? { id: operation.id, fingerprint: null }
            : undefined,
      ),
    );
    if (reason === 'window')
      await repository.update((state) => ({
        ...state,
        settings: { ...state.settings!, windowStart: '22:00', windowEnd: '00:00' },
      }));
    transport.onUpload = () => {
      if (reason === 'restore') restoring = true;
      else vi.setSystemTime(new Date('2026-10-03T00:00:00.000Z'));
      return Promise.resolve();
    };
    await worker.run(operation, 'first-claim');
    expect(transport.objects.size).toBe(2);
    expect(transport.commits).toHaveLength(0);
    expect(operations.complete).not.toHaveBeenCalled();
    expect(operations.requeue).toHaveBeenCalledExactlyOnceWith(operation.id, 'first-claim', {
      // outside its window it waits for the window (22 hours away here), at most 15 minutes at a time
      delayMs: reason === 'window' ? 15 * 60_000 : 30_000,
      returnAttempt: true,
    });
    expect(await repository.state()).toMatchObject({
      lastCompleteAt: state.lastCompleteAt,
      lastSequence: 7,
      run: { state: 'paused', uploadedObjects: 2 },
    });
    expect(await readFile(capturePath)).toEqual(captureBytes);
    expect(release).not.toHaveBeenCalled();
  });

  const scanContinues = () =>
    Response.json({ code: 'buddy_scan_continues' }, { status: 429, headers: { 'retry-after': '1' } });

  it('sends the commit again while the buddy verifies more of it, freshly signed, until it is published', async () => {
    const { worker, operation, transport, operations, repository, grant } = fixture;
    grant.claims.exp += 86_400;
    grant.expiresAt = new Date(grant.claims.exp * 1000).toISOString();
    transport.onCommit = () => {
      if (transport.commits.length > 4) return Promise.resolve(undefined);
      vi.setSystemTime(Date.now() + 301_000);
      return Promise.resolve(scanContinues());
    };
    await worker.run(operation, 'first-claim');
    expect(transport.commits).toHaveLength(5);
    expect(new Set(transport.commits.map(({ snapshot }) => snapshot.id)).size).toBe(1);
    expect(transport.commits.map(({ snapshot }) => Date.parse(snapshot.createdAt) - now.getTime())).toEqual(
      [0, 1, 2, 3, 4].map((sent) => sent * 301_000),
    );
    expect(operations.requeue).not.toHaveBeenCalled();
    expect(operations.complete).toHaveBeenCalledOnce();
    expect(await repository.state()).toMatchObject({ lastCompleteAt: transport.commits[4].snapshot.createdAt });
  });

  it('keeps waiting through an outage once a scan made progress, but stops for a withdrawn authorization', async () => {
    const { worker, operation, transport, operations, repository } = fixture;
    const failed = () => Promise.resolve(new Response(null, { status: 502 }));
    transport.onCommit = failed;
    await worker.run(operation, 'first-claim');
    expect(operations.fail).toHaveBeenCalledOnce();
    expect(operations.requeue).not.toHaveBeenCalled();

    transport.onCommit = () => (transport.commits.length === 2 ? Promise.resolve(scanContinues()) : failed());
    await worker.run(operation, 'first-claim');
    transport.onCommit = failed;
    await worker.run(operation, 'first-claim');
    expect(operations.fail).toHaveBeenCalledOnce();
    expect(operations.requeue).toHaveBeenCalledTimes(2);
    expect(await repository.state()).toMatchObject({ run: { state: 'waiting-peer' } });

    const sent = transport.commits.length;
    transport.onCommit = () => Promise.resolve(new Response(null, { status: 403 }));
    await worker.run(operation, 'first-claim');
    expect(transport.commits).toHaveLength(sent + 1);
    expect(await repository.state()).toMatchObject({ run: { state: 'waiting-authorization' } });
  });

  it.each([false, true])('retries a commit hours later, when the buddy already has it: %s', async (published) => {
    const { worker, operation, transport, repository, grant } = fixture;
    grant.claims.exp += 86_400;
    grant.expiresAt = new Date(grant.claims.exp * 1000).toISOString();
    transport.onCommit = () => Promise.resolve(new Response(null, { status: 502 }));
    await worker.run(operation, 'first-claim');
    const [first] = transport.commits;
    if (published) {
      transport.listed.push(first.snapshot);
      transport.published.push(first);
    }
    transport.onCommit = () => Promise.resolve(undefined);
    vi.setSystemTime(now.getTime() + 2 * 3_600_000);
    await worker.run(operation, 'first-claim');
    const second = transport.commits[1];
    if (published) expect(second).toEqual(first);
    else {
      const createdAt = new Date(now.getTime() + 2 * 3_600_000).toISOString();
      const retainUntil = new Date(Date.parse(createdAt) + 31 * 86_400_000).toISOString();
      expect(second.snapshot).toEqual({ ...first.snapshot, createdAt, retainUntil });
      expect(second.signature).not.toBe(first.signature);
    }
    expect(await repository.state()).toMatchObject({ lastCompleteAt: second.snapshot.createdAt, lastSequence: 8 });
  });

  it('takes the envelope the buddy published when a newer one was signed meanwhile', async () => {
    const { worker, operation, transport, repository } = fixture;
    transport.onCommit = () => Promise.resolve(new Response(null, { status: 502 }));
    await worker.run(operation, 'first-claim');
    vi.setSystemTime(now.getTime() + 61_000);
    await worker.run(operation, 'first-claim');
    const [first, second] = transport.commits;
    expect(second).not.toEqual(first);

    // the first request was only waiting its turn
    transport.listed.push(first.snapshot);
    transport.published.push(first);
    transport.onCommit = () => Promise.resolve(undefined);
    await worker.run(operation, 'first-claim');
    expect(transport.commits[2]).toEqual(first);
    expect(await repository.state()).toMatchObject({ lastCompleteAt: first.snapshot.createdAt });
  });

  it('takes the published envelope when it appears only after the snapshots were listed', async () => {
    const { worker, operation, operations, transport, repository } = fixture;
    transport.onCommit = () => Promise.resolve(new Response(null, { status: 502 }));
    await worker.run(operation, 'first-claim');
    const [first] = transport.commits;
    operations.fail.mockClear();
    vi.setSystemTime(now.getTime() + 61_000);
    transport.onCommit = (envelope) => {
      if (envelope.signature === first.signature) return Promise.resolve(undefined);
      transport.listed.push(first.snapshot);
      transport.published.push(first);
      return Promise.resolve(new Response(null, { status: 500 })); // the host keeps what it published
    };
    await worker.run(operation, 'first-claim');
    expect(transport.commits).toHaveLength(3);
    expect(transport.commits[1]).not.toEqual(first);
    expect(transport.commits[2]).toEqual(first);
    expect(operations.fail).not.toHaveBeenCalled();
    expect(operations.complete).toHaveBeenCalledOnce();
    expect(await repository.state()).toMatchObject({ lastCompleteAt: first.snapshot.createdAt });
  });

  it('gives an already-active restore priority before claiming a backup', async () => {
    fixture.operations.getActiveOfKind.mockImplementation((kind) =>
      Promise.resolve({
        id: kind === MediaOperationKind.BuddyRestore ? 'priority-restore' : fixture.operation.id,
        fingerprint: null,
      }),
    );
    await fixture.worker.drain();
    expect(fixture.operations.getActiveOfKind).toHaveBeenCalledWith(MediaOperationKind.BuddyRestore);
    expect(fixture.operations.claimNext).not.toHaveBeenCalled();
    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(await readFile(fixture.capturePath)).toEqual(fixture.captureBytes);
  });

  it('settles a rate-limited peer into the same durable operation and preserves its capture for recovery', async () => {
    const { worker, operation, fetch, operations, repository, capturePath, captureBytes, release, state } = fixture;
    staysLimited(fetch);
    await worker.run(operation, 'first-claim');
    expect(operations.requeue).toHaveBeenCalledExactlyOnceWith(
      operation.id,
      'first-claim',
      { delayMs: expect.any(Number), returnAttempt: true },
      expect.any(Function),
    );
    const delayMs = operations.requeue.mock.calls[0][2].delayMs;
    expect(delayMs).toBeGreaterThanOrEqual(60_000);
    expect(delayMs).toBeLessThan(120_000);
    expect(await repository.state()).toMatchObject({
      lastCompleteAt: state.lastCompleteAt,
      lastVerifiedAt: null,
      settings: { pausedSending: false },
      run: { id: operation.id, state: 'waiting-peer' },
    });
    expect(await readFile(capturePath)).toEqual(captureBytes);
    expect(release).not.toHaveBeenCalled();
    expect(operations.complete).not.toHaveBeenCalled();
    expect(operations.fail).not.toHaveBeenCalled();

    operation.claimToken = 'recovered-claim';
    await worker.run(operation, 'recovered-claim');
    expect(operations.complete).toHaveBeenCalledExactlyOnceWith(
      operation.id,
      'recovered-claim',
      { resultAssetId: null },
      undefined,
      true,
    );
    expect(await repository.state()).toMatchObject({ run: { id: operation.id, state: 'complete' } });
  });

  it('waits out the request limit and goes on from the same request', async () => {
    const { worker, operation, fetch, operations, transport } = fixture;
    const send = fetch.getMockImplementation()!;
    const seen = new Set<string>();
    const sent: string[] = [];
    // every request is refused once, as a sender at the limit is; hosts before this one name no time
    fetch.mockImplementation((input, options) => {
      const request = `${options?.method} ${new URL(String(input)).pathname.split('/').slice(6).join('/')}`;
      sent.push(request);
      if (seen.has(request) && request !== 'POST reservations') return send(input, options);
      if (seen.has(request) && sent.at(-2) === request) return send(input, options);
      seen.add(request);
      const commit = request === 'POST snapshots';
      return Promise.resolve(Response.json(commit ? { code: 'buddy_rate_limited' } : {}, { status: 429 }));
    });
    await worker.run(operation, 'first-claim');
    expect(operations.requeue).not.toHaveBeenCalled();
    expect(operations.complete).toHaveBeenCalledOnce();
    expect(sent.filter((request) => request === 'POST inventory')).toHaveLength(2);
    expect(transport.objects.size).toBe(3);
    expect(transport.commits).toHaveLength(1);
  });

  it('starts a new pass when the buddy refuses the commit for a damaged object', async () => {
    const { worker, operation, operations, transport } = fixture;
    transport.onCommit = () =>
      Promise.resolve(Response.json({ message: 'incomplete' }, { status: 429, headers: { 'retry-after': '1' } }));
    await worker.run(operation, 'first-claim');
    expect(transport.commits).toHaveLength(1);
    expect(operations.requeue).toHaveBeenCalledOnce();
  });

  it('honors a bounded Retry-After header from a rate-limited peer when requeueing', async () => {
    const { worker, operation, fetch, operations, repository } = fixture;
    fetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '600' } }));
    await worker.run(operation, 'first-claim');
    expect(operations.requeue).toHaveBeenCalledExactlyOnceWith(
      operation.id,
      'first-claim',
      { delayMs: 600_000, returnAttempt: true },
      expect.any(Function),
    );
    expect(await repository.state()).toMatchObject({
      run: { id: operation.id, state: 'waiting-peer' },
    });
  });

  it('does not overwrite a replacement worker status when its rate-limited-peer settlement loses the claim', async () => {
    const { worker, operation, fetch, operations, repository, capturePath, captureBytes, release, state } = fixture;
    operations.requeue.mockResolvedValue(false);
    staysLimited(fetch);
    await worker.run(operation, 'first-claim');
    expect(operations.requeue).toHaveBeenCalledTimes(1);
    expect(await repository.state()).toEqual(state);
    expect(await readFile(capturePath)).toEqual(captureBytes);
    expect(release).not.toHaveBeenCalled();
    expect(operations.fail).not.toHaveBeenCalled();
  });

  it('keeps same-operation replacement completion when the old worker resumes after successful settlement', async () => {
    const { worker, operation, fetch, operations, repository } = fixture;
    const { promise: oldBarrier, resolve: releaseOld } = Promise.withResolvers<void>();
    const { promise: settled, resolve: settledOld } = Promise.withResolvers<void>();
    operations.requeue.mockImplementationOnce(async (_id, _token, _options, publish) => {
      // The real repository calls publication before committing its locked requeue.
      await publish?.(undefined as never);
      settledOld();
      // Model a stalled old worker after committed requeue, before its await returns.
      await oldBarrier;
      return true;
    });
    staysLimited(fetch);
    const oldWorker = worker.run(operation, 'first-claim');
    try {
      await settled;
      operation.claimToken = 'replacement-claim';
      await worker.run(operation, 'replacement-claim');
      const replacement = await repository.state();
      expect(replacement.run).toMatchObject({ id: operation.id, state: 'complete', error: null });
      releaseOld();
      await oldWorker;
      expect(await repository.state()).toEqual(replacement);
    } finally {
      releaseOld();
      await oldWorker;
    }
  });
});

describe('Buddy pairing confirmation (FL-434, FL-513)', () => {
  let directory: string;

  beforeEach(async () => {
    vi.stubEnv('FRAMELEAF_BUDDY_BACKUP', 'true');
    directory = await mkdtemp(join(tmpdir(), 'buddy-confirm-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  const pendingFixture = async () => {
    const fixture = await createRunFixture(directory);
    const { service, repository } = fixture;
    vi.mocked(service.status).mockRestore();
    const state = await repository.update((current) => ({
      ...current,
      pairing: { ...current.pairing!, state: 'pending' as const },
    }));
    await mkdir(state.settings!.directory, { recursive: true });
    const cloud = vi.mocked(service.peer.cloud);
    vi.mocked(service.peer.pairing).mockImplementation(async () => (await repository.state()).pairing);
    const instanceId = (await service.peer.identity()).instanceId;
    return { ...fixture, pending: state.pairing!, cloud, instanceId };
  };

  it('treats a pairing as active straight after accept: nobody confirms (FL-513)', async () => {
    const { service, repository, pending, cloud, instanceId } = await pendingFixture();
    const active = { ...pending, state: 'active' as const };
    cloud.mockResolvedValue(active);
    // Like BuddyBackupPeerService.pairing(): refreshes the stored pairing from Cloud.
    vi.mocked(service.peer.pairing).mockImplementation(async () => {
      await repository.update((current) => ({ ...current, pairing: active }));
      return active;
    });
    await service.accept({
      version: 1,
      token: 'a'.repeat(43),
      instanceId,
      quotaBytes: 10 * 1024 ** 3,
      retention: { days: 30, monthly: 12 },
    });
    expect(cloud).toHaveBeenCalledTimes(1);
    expect(cloud).toHaveBeenCalledWith(expect.anything(), 'invitations/accept', expect.anything());
    const status = await service.status();
    expect(status).not.toHaveProperty('canConfirm');
    cloud.mockClear();

    // Older clients may still send confirm: either side gets the active pairing without a Cloud call.
    await expect(service.relationship('confirm')).resolves.toMatchObject({ pairing: { state: 'active' } });
    expect(cloud).not.toHaveBeenCalled();
  });

  it('never asks Cloud to confirm a legacy pending pairing from the invitee', async () => {
    const { service, pending, cloud, instanceId } = await pendingFixture();
    cloud.mockResolvedValue(pending);
    await service.accept({
      version: 1,
      token: 'a'.repeat(43),
      instanceId,
      quotaBytes: 10 * 1024 ** 3,
      retention: { days: 30, monthly: 12 },
    });
    cloud.mockClear();

    await expect(service.relationship('confirm')).rejects.toThrow('Your buddy confirms this pairing');
    expect(cloud).not.toHaveBeenCalled();
  });

  it('still confirms a legacy pending pairing through Cloud on the inviter’s server', async () => {
    const { service, pending, cloud } = await pendingFixture();
    cloud.mockResolvedValue({ ...pending, state: 'active' });

    await expect(service.relationship('confirm')).resolves.toMatchObject({ pairing: { state: 'active' } });
    expect(cloud).toHaveBeenCalledWith(expect.anything(), `pairings/${pending.pairId}/confirm`, { version: 1 });
  });
});

describe('Buddy invitation errors (FL-506) and escrow passphrases (FL-507)', () => {
  let directory: string;

  beforeEach(async () => {
    vi.stubEnv('FRAMELEAF_BUDDY_BACKUP', 'true');
    directory = await mkdtemp(join(tmpdir(), 'buddy-errors-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  const setup = async () => {
    const fixture = await createRunFixture(directory);
    const { service, repository } = fixture;
    vi.mocked(service.status).mockRestore();
    const state = await repository.state();
    await mkdir(state.settings!.directory, { recursive: true });
    const instanceId = (await service.peer.identity()).instanceId;
    const common = {
      version: 1 as const,
      instanceId,
      quotaBytes: state.settings!.quotaBytes,
      retention: { days: 30 as const, monthly: 12 as const },
    };
    return { ...fixture, cloud: vi.mocked(service.peer.cloud), common };
  };
  const refusal = (status: number, code: string, message: string) =>
    new FrameleafCloudError(MlAdmissionRefusal.CloudUnavailable, status, message, {
      code,
      message,
      retryable: false,
      refusal: null,
      detail: null,
      data: null,
      requestId: null,
    });
  const answer = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => null).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(HttpException);
    const http = error as HttpException;
    return { status: http.getStatus(), body: http.getResponse() };
  };

  it.each([
    [402, 'entitlement-missing', 'This server needs an active Server licence'],
    [403, 'forbidden', 'Not allowed'],
    [404, 'not-found', 'No such invitation'],
    [409, 'invitation-used', 'This invitation was already used'],
    [410, 'invitation-expired', 'This invitation has expired'],
  ])('keeps a Cloud %s refusal of an invitation and an accept', async (status, code, message) => {
    const { service, cloud, common } = await setup();
    cloud.mockRejectedValue(refusal(status, code, message));
    const expected = { status, body: { statusCode: status, code, message, error: expect.any(String) } };

    await expect(
      answer(service.invite({ ...common, targetAccountId: '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e99' })),
    ).resolves.toEqual(expected);
    await expect(answer(service.accept({ ...common, token: 'a'.repeat(43) }))).resolves.toEqual(expected);
  });

  it('answers a Cloud 401 about this server’s link as 403, never as a session 401', async () => {
    const { service, cloud, common } = await setup();
    cloud.mockRejectedValue(refusal(401, 'invalid-token', 'Token rejected'));
    await expect(answer(service.accept({ ...common, token: 'a'.repeat(43) }))).resolves.toMatchObject({
      status: 403,
      body: { code: 'invalid-token' },
    });
  });

  it('leaves Cloud outages and other failures as server errors', async () => {
    const { service, cloud, common } = await setup();
    const outage = refusal(503, 'service-paused', 'Paused');
    cloud.mockRejectedValue(outage);
    await expect(service.accept({ ...common, token: 'a'.repeat(43) })).rejects.toBe(outage);
  });

  it('refuses a self-invitation with 400 before asking Cloud', async () => {
    const { service, cloud, common } = await setup();
    const own = '0192f1a4-7c3e-7b21-9d4e-2a6f8c0b1e98';
    vi.mocked(service.peer.accountId).mockResolvedValue(own);
    await expect(answer(service.invite({ ...common, targetAccountId: own.toUpperCase() }))).resolves.toMatchObject({
      status: 400,
    });
    expect(cloud).not.toHaveBeenCalled();
  });

  it('answers a wrong escrow passphrase with 400 and a clear message', async () => {
    const { service } = await setup();
    const escrow = await wrapBuddyKeyring(createBuddyKeyring(randomUUID()), 'correct horse battery staple');
    await expect(answer(service.unlockKit(escrow, 'correct horse battery staple-wrong'))).resolves.toMatchObject({
      status: 400,
      body: { message: 'That passphrase doesn’t unlock this recovery package' },
    });
    await expect(
      answer(service.unlockKit({ ...escrow, blob: escrow.blob.slice(0, 40) }, 'correct horse battery staple')),
    ).resolves.toMatchObject({ status: 400, body: { message: 'Invalid encrypted recovery package' } });
    await expect(answer(service.unlockKit(escrow, 'short'))).resolves.toMatchObject({ status: 400 });
  });
});

describe('Buddy preflight configuration coverage', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('covers the configuration file named by FRAMELEAF_CONFIG_FILE', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'buddy-preflight-'));
    const path = join(directory, 'frameleaf.yml');
    await writeFile(path, '{}');
    await mkdir(join(directory, 'identity', 'buddy'), { recursive: true });
    vi.stubEnv('FRAMELEAF_CONFIG_FILE', path);
    vi.spyOn(StorageCore, 'getMediaLocation').mockReturnValue(join(directory, 'media'));
    const db = new Kysely<DB>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () =>
          new (class extends DummyDriver {
            override async acquireConnection(): Promise<DatabaseConnection> {
              const connection = await super.acquireConnection();
              const row = { importPaths: [], items: '0', bytes: '0', unknown: '0', database: '0' };
              return { ...connection, executeQuery: <R>() => Promise.resolve({ rows: [row as R] }) };
            }
          })(),
        createIntrospector: (database) => new PostgresIntrospector(database),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const service = Object.assign(Object.create(BuddyBackupService.prototype), {
      repository: { db, root: () => join(directory, 'identity', 'buddy') },
    }) as BuddyBackupService;
    try {
      const result = await service.preflight({ configurationFiles: [] } as never);
      expect(result.configurationFiles).toEqual([{ path, available: true }]);
    } finally {
      await db.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
