import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { type Mock } from 'vitest';
import {
  MediaOperationCheckpointState,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  RenderWorkerAuditEvent,
  RenderWorkerRefusalReason,
  RenderWorkerStatus,
} from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import {
  RenderWorker,
  RenderWorkerRepository,
  RenderWorkerSession,
} from 'src/repositories/render-worker.repository.js';
import { StudioProjectRepository } from 'src/repositories/studio-project.repository.js';
import { RENDER_DEVICE_LOST, RenderWorkerService } from 'src/services/render-worker.service.js';
import { StudioExportService } from 'src/services/studio-export.service.js';
import { StudioPreviewStreamService } from 'src/services/studio-preview-stream.service.js';
import { StudioPreviewService } from 'src/services/studio-preview.service.js';
import {
  StudioAuthorizedManifest,
  StudioResourceService,
  StudioSourcesNotReadyError,
} from 'src/services/studio-resource.service.js';
import { BUNDLED_RENDER_WORKER_APPROVAL } from 'src/utils/bundled-render-worker.js';
import { signInputGrant } from 'src/utils/render-admission.js';
import { STUDIO_ENGINE_SOURCE } from 'src/utils/studio-commands.generated.js';
import { StudioDestination, StudioResourceKind } from 'src/utils/studio-resources.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { withSyntheticGpuBudget } from 'test/fixtures/gpu-working-budget.stub.js';
import { userStub } from 'test/fixtures/user.stub.js';
import { ServiceMocks, getMocks } from 'test/utils.js';

const OWNER_A = 'owner-a';
const OWNER_B = 'owner-b';
const SESSION_A = 'session-token-a';
const SESSION_B = 'session-token-b';

/** Mirrors the crypto mock: `hashSha256(x)` is `Buffer.from(`${x} (hashed)`)`. */
const hashed = (value: string) => Buffer.from(`${value} (hashed)`);

const workerStub = (overrides: Partial<RenderWorker> = {}): RenderWorker =>
  ({
    id: '0195e2a0-0000-7000-8000-00000000aaa1',
    name: 'Basement GPU',
    destination: MediaOperationDestination.Lan,
    status: RenderWorkerStatus.Active,
    enrolmentSecret: hashed('secret-a'),
    kinds: [MediaOperationKind.StudioExport, MediaOperationKind.Restoration],
    engineDigest: 'engine-1',
    conformanceMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
    lastConformanceReportedAt: null,
    maxConcurrentOperations: 2,
    maxWallClockMs: null,
    maxOutputBytes: '1000',
    gpuMemoryBytes: String(24 * 1024 ** 3),
    lastAdmittedAt: null,
    lastSeenAt: null,
    revokedAt: null,
    createdBy: authStub.admin.user.id,
    createdAt: new Date('2026-09-22T09:00:00.000Z'),
    updatedAt: new Date('2026-09-22T09:00:00.000Z'),
    updateId: 'update-id',
    ...overrides,
  }) as unknown as RenderWorker;

const sessionStub = (
  worker: RenderWorker,
  token: string,
  overrides: Partial<RenderWorkerSession> = {},
): RenderWorkerSession =>
  ({
    id: `session-${token}`,
    workerId: worker.id,
    token: hashed(token),
    scopes: worker.kinds,
    gpuMemoryBytes: worker.gpuMemoryBytes,
    engineDigest: 'engine-1',
    conformanceReportedAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 60 * 60_000),
    revokedAt: null,
    lastUsedAt: null,
    createdAt: new Date(),
    ...overrides,
  }) as unknown as RenderWorkerSession;

const operationStub = (overrides: Partial<MediaOperation> = {}): MediaOperation =>
  ({
    id: '0195e2a0-0000-7000-8000-000000000001',
    ownerId: OWNER_A,
    kind: MediaOperationKind.StudioExport,
    status: MediaOperationStatus.Queued,
    destination: MediaOperationDestination.Lan,
    destinationDetail: null,
    label: 'Summer in the Rockies',
    assetId: '11111111-1111-4111-8111-111111111111',
    resultAssetId: null,
    retryOfId: null,
    projectId: 'project-1',
    revisionId: 'revision-7',
    snapshot: { engineDigest: 'engine-1' },
    settings: { resolution: '720p' },
    estimate: null,
    progress: 0,
    processedUnits: '0',
    totalUnits: null,
    attempt: 0,
    maxAttempts: 3,
    claimToken: null,
    claimedBy: null,
    claimExpiresAt: null,
    heartbeatAt: null,
    lastAdmissionRefusalReason: null,
    lastAdmissionRefusedAt: null,
    admissionRefusals: 0,
    outputBytes: '0',
    attemptStartedAt: null,
    cancelRequestedAt: null,
    cancelAcknowledgedAt: null,
    remoteJobId: null,
    remoteReleasedAt: null,
    error: null,
    errorCode: null,
    startedAt: null,
    finishedAt: null,
    dismissedAt: null,
    createdAt: new Date('2026-09-22T09:49:00.000Z'),
    updatedAt: new Date('2026-09-22T09:59:00.000Z'),
    updateId: 'update-id',
    ...overrides,
  }) as unknown as MediaOperation;

/** A Studio export whose immutable snapshot carries the graph FL-90 re-resolves at claim time. */
const studioOperationStub = (overrides: Partial<MediaOperation> = {}): MediaOperation =>
  operationStub({
    id: '0195e2a0-0000-7000-8000-0000000000aa',
    assetId: null,
    projectId: 'project-1',
    snapshot: {
      engineDigest: 'engine-1',
      studio: { graph: { sequence: [{ assetId: 'clip-1' }] }, revision: 7, cloudConsent: false },
    },
    ...overrides,
  });

const studioManifestStub = (overrides: Partial<StudioAuthorizedManifest> = {}): StudioAuthorizedManifest => ({
  schemaVersion: 1,
  projectId: 'project-1',
  revision: 7,
  userId: OWNER_A,
  destination: StudioDestination.Lan,
  issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  complete: true,
  refusedCount: 0,
  entries: [
    {
      key: 'library-asset:clip-1',
      kind: StudioResourceKind.LibraryAsset,
      id: 'clip-1',
      graphPath: '$.sequence[0]',
      ownerId: OWNER_A,
      checksum: 'sum-1',
      path: '/library/owner-a/clip-1.mov',
      sourceAccess: 'owner',
      grant: 'render',
    },
    {
      key: 'font:inter',
      kind: StudioResourceKind.Font,
      id: 'inter',
      graphPath: '$.titles[0].font',
      ownerId: null,
      checksum: 'sum-font',
      path: '/deployment/fonts/inter.ttf',
      sourceAccess: 'deployment',
      grant: 'render',
    },
    {
      key: 'preset:transition:Dissolve',
      kind: StudioResourceKind.Preset,
      id: 'Dissolve',
      graphPath: '$.sequence[0].transition',
      ownerId: null,
      checksum: null,
      path: null,
      sourceAccess: 'deployment',
      grant: 'none',
    },
  ],
  privacy: { includesSharedSources: false, includesPersonalData: false, originalAccess: false, leavesMachine: false },
  digest: 'digest-1',
  ...overrides,
});

describe(RenderWorkerService.name, () => {
  let sut: RenderWorkerService;
  let mocks: ServiceMocks;
  let workers: RenderWorkerRepository;
  let operations: MediaOperationRepository;
  let studioResources: {
    resolveProjectResources: Mock<(actor: any, context: { contentChecksums?: { waitMs?: number } }) => Promise<any>>;
    issueReadGrants: ReturnType<typeof vi.fn>;
    verifyReadGrant: Mock<(token: string, options: any) => Promise<any>>;
    sourceEpochsMatch: ReturnType<typeof vi.fn>;
  };
  let studioExports: Record<
    | 'stagingFolder'
    | 'verifyRenderSources'
    | 'onRenderClaimed'
    | 'onRenderProgress'
    | 'onRenderCompleted'
    | 'onRenderFailed'
    | 'onRenderCancelAcknowledged'
    | 'listRemoteReferences'
    | 'acknowledgeRemoteReference'
    | 'canRenderElsewhere',
    ReturnType<typeof vi.fn>
  >;
  let studioPreviews: Record<'onRenderClaimed' | 'onRenderCompleted' | 'onRenderFailed', ReturnType<typeof vi.fn>>;
  let studioStreams: Record<'workerSignal' | 'workerOffer', ReturnType<typeof vi.fn>>;
  let studioProjects: {
    listGeneratedResources: ReturnType<typeof vi.fn>;
    listImportDeclarations: ReturnType<typeof vi.fn>;
    getById: ReturnType<typeof vi.fn>;
    getRevision: ReturnType<typeof vi.fn>;
  };

  const workerA = workerStub();
  const workerB = workerStub({
    id: '0195e2a0-0000-7000-8000-00000000bbb2',
    name: 'Attic GPU',
    enrolmentSecret: hashed('secret-b'),
  });
  const sessionA = sessionStub(workerA, SESSION_A);
  const sessionB = sessionStub(workerB, SESSION_B);

  /** Route the session lookup by digest the way the repository does. */
  const installSessions = (...entries: Array<{ worker: RenderWorker; session: RenderWorkerSession }>) => {
    vi.mocked(workers.getSessionByToken).mockImplementation((token: Buffer) =>
      Promise.resolve(entries.find((entry) => entry.session.token.equals(token))),
    );
  };

  beforeEach(() => {
    mocks = getMocks();
    workers = {
      createWorker: vi.fn(),
      getWorker: vi.fn().mockResolvedValue(workerA),
      getWorkerBySecret: vi.fn(),
      listWorkers: vi.fn().mockResolvedValue([]),
      updateWorker: vi.fn(),
      markAdmitted: vi.fn().mockResolvedValue(undefined),
      markSeen: vi.fn().mockResolvedValue(undefined),
      revokeWorker: vi.fn(),
      createSession: vi.fn(),
      admitSession: vi.fn(),
      getSessionByToken: vi.fn().mockResolvedValue(undefined),
      touchSession: vi.fn().mockResolvedValue(undefined),
      revokeSessions: vi.fn().mockResolvedValue(0),
      getLimit: vi.fn().mockResolvedValue(undefined),
      listLimits: vi.fn().mockResolvedValue([]),
      upsertLimit: vi.fn(),
      deleteLimit: vi.fn().mockResolvedValue(true),
      recordAudit: vi.fn().mockResolvedValue(undefined),
      listAudit: vi.fn().mockResolvedValue([]),
      countActiveForWorker: vi.fn().mockResolvedValue(0),
      countActiveForOwner: vi.fn().mockResolvedValue(0),
      peekQueued: vi.fn().mockResolvedValue([]),
      claimQueued: vi.fn(),
      isLockedFromWorker: vi.fn().mockResolvedValue(false),
      recordRefusal: vi.fn().mockResolvedValue(undefined),
      getClaimed: vi.fn().mockResolvedValue(undefined),
      getClaimedByWorker: vi.fn().mockResolvedValue(undefined),
      recordOutputBytes: vi.fn().mockResolvedValue(true),
      recordSessionCapabilities: vi.fn().mockResolvedValue(undefined),
      getSessionCapabilities: vi.fn().mockResolvedValue(undefined),
      getLastAdmission: vi.fn().mockResolvedValue(undefined),
    } as unknown as RenderWorkerRepository;

    operations = {
      getCheckpoints: vi.fn().mockResolvedValue([]),
      heartbeat: vi.fn().mockResolvedValue(true),
      reportProgress: vi.fn().mockResolvedValue(true),
      upsertCheckpoint: vi.fn().mockResolvedValue(true),
      completeCheckpoint: vi.fn().mockResolvedValue(true),
      withExportArtifact: vi.fn(),
      beginValidation: vi.fn().mockResolvedValue(true),
      invalidateCheckpointsFrom: vi.fn().mockResolvedValue(true),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn().mockResolvedValue('failed'),
      acknowledgeCancel: vi.fn().mockResolvedValue(true),
      settlePause: vi.fn().mockResolvedValue(true),
      requeue: vi.fn().mockResolvedValue(true),
      isPublishableResult: vi.fn().mockResolvedValue(true),
    } as unknown as MediaOperationRepository;

    studioResources = {
      resolveProjectResources: vi.fn(),
      issueReadGrants: vi.fn().mockReturnValue([]),
      verifyReadGrant: vi.fn(),
      sourceEpochsMatch: vi.fn().mockResolvedValue(true),
    };
    studioProjects = {
      listGeneratedResources: vi.fn().mockResolvedValue([]),
      listImportDeclarations: vi.fn().mockResolvedValue([]),
      getById: vi.fn().mockResolvedValue(undefined),
      getRevision: vi.fn().mockResolvedValue(undefined),
    };
    studioExports = {
      stagingFolder: vi.fn(),
      verifyRenderSources: vi.fn().mockResolvedValue(undefined),
      onRenderClaimed: vi.fn().mockResolvedValue(undefined),
      onRenderProgress: vi.fn().mockResolvedValue(undefined),
      onRenderCompleted: vi.fn().mockResolvedValue({ accepted: true }),
      onRenderFailed: vi.fn().mockResolvedValue(undefined),
      onRenderCancelAcknowledged: vi.fn().mockResolvedValue(undefined),
      listRemoteReferences: vi.fn().mockResolvedValue([]),
      acknowledgeRemoteReference: vi.fn().mockResolvedValue(true),
      canRenderElsewhere: vi.fn().mockResolvedValue(false),
    };
    studioStreams = {
      workerSignal: vi.fn().mockResolvedValue({ close: false }),
      workerOffer: vi.fn().mockResolvedValue({ accepted: true }),
    };
    studioPreviews = {
      onRenderClaimed: vi.fn().mockReturnValue('/data/exports/owner/studio-previews/frame'),
      onRenderCompleted: vi.fn().mockResolvedValue({ published: true }),
      onRenderFailed: vi.fn().mockResolvedValue(undefined),
    };
    mocks.user.get.mockImplementation((id: string) =>
      Promise.resolve(id === OWNER_A ? { ...userStub.user1, id: OWNER_A } : undefined),
    );

    sut = new RenderWorkerService(
      mocks.logger as never,
      workers,
      operations,
      mocks.crypto as never,
      mocks.access as never,
      mocks.asset as never,
      mocks.user as never,
      studioResources as unknown as StudioResourceService,
      studioProjects as unknown as StudioProjectRepository,
      studioExports as unknown as StudioExportService,
      studioPreviews as unknown as StudioPreviewService,
      studioStreams as unknown as StudioPreviewStreamService,
    );

    installSessions({ worker: workerA, session: sessionA }, { worker: workerB, session: sessionB });
  });

  it('omits a stale internal speech kind from worker list and detail responses', async () => {
    const stored = workerStub({ kinds: [MediaOperationKind.StudioExport, MediaOperationKind.SpeechTranscription] });
    vi.mocked(workers.listWorkers).mockResolvedValue([stored]);
    vi.mocked(workers.getWorker).mockResolvedValue(stored);
    expect((await sut.list())[0].kinds).toEqual([MediaOperationKind.StudioExport]);
    expect((await sut.get(stored.id)).kinds).toEqual([MediaOperationKind.StudioExport]);
  });

  it.each([
    ['this release', { engineSource: STUDIO_ENGINE_SOURCE }, false],
    ['other Studio code', { engineSource: 'f'.repeat(64) }, true],
    ['a container from before it said so', { engineSource: null }, true],
  ])('says whether its own worker started with other Studio code: %s (FL-2511)', async (_, admission, outdated) => {
    const stored = workerStub({ gpuWorkingBudgetApproval: BUNDLED_RENDER_WORKER_APPROVAL as never });
    vi.mocked(workers.listWorkers).mockResolvedValue([stored]);
    vi.mocked(workers.getLastAdmission).mockResolvedValue(admission);
    expect((await sut.list())[0].engineOutdated).toBe(outdated);
  });

  it('says nothing about the code of a worker that never started, or one an administrator enrolled (FL-2511)', async () => {
    vi.mocked(workers.listWorkers).mockResolvedValue([
      workerStub({ gpuWorkingBudgetApproval: BUNDLED_RENDER_WORKER_APPROVAL as never }),
    ]);
    expect((await sut.list())[0]).not.toHaveProperty('engineOutdated');
    vi.mocked(workers.listWorkers).mockResolvedValue([workerStub()]);
    vi.mocked(workers.getLastAdmission).mockResolvedValue({ engineSource: null });
    expect((await sut.list())[0]).not.toHaveProperty('engineOutdated');
  });

  describe('create', () => {
    it('stores only the digest of the enrolment secret and returns the secret once', async () => {
      vi.mocked(workers.createWorker).mockImplementation((dto) =>
        Promise.resolve(workerStub({ ...dto, id: workerA.id } as never)),
      );

      const response = await sut.create(authStub.admin, {
        name: 'Basement GPU',
        destination: MediaOperationDestination.Lan,
        kinds: [MediaOperationKind.StudioExport],
      } as never);

      expect(response.enrolmentSecret).toBe(mocks.crypto.randomBytesAsText(32));
      expect(workers.createWorker).toHaveBeenCalledWith(
        expect.objectContaining({
          enrolmentSecret: hashed(response.enrolmentSecret),
          createdBy: authStub.admin.user.id,
        }),
      );
      expect(response.worker).not.toHaveProperty('enrolmentSecret');
      expect(workers.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ event: RenderWorkerAuditEvent.Enrolled, actorId: authStub.admin.user.id }),
      );
      const audit = vi.mocked(workers.recordAudit).mock.calls[0][0];
      expect(JSON.stringify(audit)).not.toContain(response.enrolmentSecret);
    });

    it.each([
      MediaOperationKind.Bulk,
      MediaOperationKind.StudioBundleExport,
      MediaOperationKind.EnrichmentPlan,
      MediaOperationKind.MediaHealth,
      MediaOperationKind.ICloudSync,
      MediaOperationKind.TakeoutImport,
      MediaOperationKind.PhysicalDeduplication,
      MediaOperationKind.SpeechTranscription,
    ])('refuses to enrol a worker for %s, whatever its destination (FL-73)', async (kind) => {
      await expect(
        sut.create(authStub.admin, {
          name: 'Local box',
          destination: MediaOperationDestination.Local,
          kinds: [MediaOperationKind.StudioExport, kind],
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(workers.createWorker).not.toHaveBeenCalled();
    });

    it('refuses to re-scope a worker to a server-side kind (FL-73)', async () => {
      await expect(
        sut.update(authStub.admin, workerA.id, { kinds: [MediaOperationKind.TakeoutImport] } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(workers.updateWorker).not.toHaveBeenCalled();
    });
  });

  describe('admit', () => {
    const admission = {
      workerId: workerA.id,
      enrolmentSecret: 'secret-a',
      engineDigest: 'engine-1',
      conformanceReportedAt: new Date(Date.now() - 60_000).toISOString(),
      softwareRenderer: false,
      gpuMemoryBytes: '2147483648',
    };
    it.each([
      RenderWorkerRefusalReason.InvalidCredential,
      RenderWorkerRefusalReason.WorkerRevoked,
      RenderWorkerRefusalReason.ConformanceReplayed,
      RenderWorkerRefusalReason.SoftwareRenderer,
      RenderWorkerRefusalReason.EngineDigestMismatch,
      RenderWorkerRefusalReason.GpuMemoryInsufficient,
      RenderWorkerRefusalReason.WorkerConcurrency,
    ])('returns a generic refusal and audits the transactional decision %s', async (reason) => {
      vi.mocked(workers.admitSession).mockResolvedValue({ admitted: false, reason });
      await expect(sut.admit(admission as never)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(workers.recordAudit).toHaveBeenCalledWith({
        workerId: workerA.id,
        event: RenderWorkerAuditEvent.Refused,
        reason,
      });
      expect(workers.createSession).not.toHaveBeenCalled();
    });
    describe('FL-408 bundled worker', () => {
      const bundledWorker = () =>
        workerStub({
          destination: MediaOperationDestination.Local,
          kinds: [MediaOperationKind.StudioExport],
          gpuWorkingBudgetApproval: { bundled: 'frameleaf-bundled-studio-worker-v1' },
        } as never);

      it.each([
        { name: 'no origin', origin: undefined },
        { name: 'a public address', origin: { remoteAddress: '203.0.113.9', forwarded: false } },
        { name: 'a forwarded request through a local proxy', origin: { remoteAddress: '172.18.0.4', forwarded: true } },
      ])('refuses the bundled credential from $name before checking it', async ({ origin }) => {
        vi.mocked(workers.getWorker).mockResolvedValue(bundledWorker());
        await expect(sut.admit(admission as never, origin)).rejects.toBeInstanceOf(UnauthorizedException);
        expect(workers.admitSession).not.toHaveBeenCalled();
        expect(workers.recordAudit).toHaveBeenCalledWith({
          workerId: workerA.id,
          event: RenderWorkerAuditEvent.Refused,
          reason: RenderWorkerRefusalReason.InvalidCredential,
          detail: { bundled: true, origin: 'external' },
        });
      });

      it('admits the bundled credential from the container network', async () => {
        vi.mocked(workers.getWorker).mockResolvedValue(bundledWorker());
        const committed = sessionStub(workerA, SESSION_A, { scopes: [MediaOperationKind.StudioExport] });
        vi.mocked(workers.admitSession).mockResolvedValue({ admitted: true, session: committed });
        await expect(
          sut.admit({ ...admission, softwareRenderer: true } as never, {
            remoteAddress: '::ffff:172.18.0.5',
            forwarded: false,
          }),
        ).resolves.toEqual(expect.objectContaining({ workerId: committed.workerId }));
        expect(workers.admitSession).toHaveBeenCalledOnce();
      });

      it('admits a paired desktop from the home network, which is not the container network (FL-2197)', async () => {
        vi.mocked(workers.getWorker).mockResolvedValue(
          workerStub({
            gpuWorkingBudgetApproval: {
              desktop: 'frameleaf-paired-desktop-v1',
              deviceId: '11111111-1111-4111-8111-111111111111',
            },
          } as never),
        );
        vi.mocked(workers.admitSession).mockResolvedValue({
          admitted: true,
          session: sessionStub(workerA, SESSION_A),
        });
        await expect(
          sut.admit(admission as never, { remoteAddress: '172.18.0.1', forwarded: true }),
        ).resolves.toMatchObject({ workerId: workerA.id });
      });

      it('never offers the bundled trust marker as an approved hardware profile', async () => {
        vi.mocked(workers.getWorker).mockResolvedValue(bundledWorker());
        await expect(sut.get(workerA.id)).resolves.toEqual(expect.objectContaining({ gpuWorkingBudgetApproval: null }));
        await expect(
          sut.update(authStub.admin, workerA.id, { gpuWorkingBudgetApproval: null } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(workers.updateWorker).not.toHaveBeenCalled();
      });
    });

    it('keeps the budget failure classifier in the private audit while returning a generic admission error', async () => {
      vi.mocked(workers.admitSession).mockResolvedValue({
        admitted: false,
        reason: RenderWorkerRefusalReason.GpuMemoryInsufficient,
        budgetReason: 'expired',
      } as never);
      await expect(sut.admit(admission as never)).rejects.toMatchObject({
        response: { message: 'Worker admission refused' },
      });
      expect(workers.recordAudit).toHaveBeenCalledWith({
        workerId: workerA.id,
        event: RenderWorkerAuditEvent.Refused,
        reason: RenderWorkerRefusalReason.GpuMemoryInsufficient,
        detail: { gpuWorkingBudgetReason: 'expired' },
      });
    });

    it('omits internal speech from stale committed admission scopes', async () => {
      const session = sessionStub(workerA, SESSION_A, {
        scopes: [MediaOperationKind.StudioExport, MediaOperationKind.SpeechTranscription],
      });
      vi.mocked(workers.admitSession).mockResolvedValue({ admitted: true, session });
      expect((await sut.admit(admission as never)).scopes).toEqual([MediaOperationKind.StudioExport]);
    });

    it('delegates the complete report and hashed credentials to atomic admission, returning only its committed scopes and Q', async () => {
      const committed = sessionStub(workerA, SESSION_A, {
        scopes: [MediaOperationKind.StudioExport],
        gpuMemoryBytes: '1073741824',
      });
      vi.mocked(workers.admitSession).mockResolvedValue({ admitted: true, session: committed });
      const dto = { ...admission, codecs: ['h264'], formats: ['mp4'] };
      const result = await sut.admit(dto as never);
      const { enrolmentSecret, ...report } = dto;
      expect(workers.admitSession).toHaveBeenCalledWith({
        report,
        enrolmentSecret: hashed(enrolmentSecret),
        token: hashed(result.sessionToken),
        ttlMs: 12 * 60 * 60 * 1000,
      });
      expect(result).toEqual(
        expect.objectContaining({
          workerId: committed.workerId,
          scopes: committed.scopes,
          gpuMemoryBytes: committed.gpuMemoryBytes,
          expiresAt: new Date(committed.expiresAt).toISOString(),
        }),
      );
      expect(workers.recordSessionCapabilities).not.toHaveBeenCalled();
      expect(workers.markAdmitted).not.toHaveBeenCalled();
      expect(workers.recordAudit).not.toHaveBeenCalled();
    });
    it('returns the committed receipt with raw M and the independently capped Q', async () => {
      const committed = withSyntheticGpuBudget(
        {
          worker: workerA,
          session: sessionStub(workerA, SESSION_A, {
            gpuMemoryBytes: '1073741824',
            codecs: ['webcodecs-avc'],
            colorPrecision: null,
          }),
        },
        { codecs: ['webcodecs-avc'], formats: ['mp4'] },
      ).session;
      vi.mocked(workers.admitSession).mockResolvedValue({ admitted: true, session: committed });
      const result = await sut.admit(admission as never);
      expect(result.gpuWorkingBudgetEvidence).toEqual(committed.gpuWorkingBudgetEvidence);
      expect(result.gpuWorkingBudgetEvidence!.measuredBytes).toBe('2147483648');
      expect(result.gpuMemoryBytes).toBe('1073741824');
    });

    it('does not issue a credential when the transaction fails', async () => {
      vi.mocked(workers.admitSession).mockRejectedValue(new Error('database rollback'));
      await expect(sut.admit(admission as never)).rejects.toThrow('database rollback');
      expect(workers.recordAudit).not.toHaveBeenCalled();
    });
  });

  describe('authenticate', () => {
    it('rejects a missing, unknown, expired or revoked session and a revoked worker', async () => {
      await expect(sut.authenticate(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(sut.authenticate('nope')).rejects.toBeInstanceOf(UnauthorizedException);

      installSessions({ worker: workerA, session: sessionStub(workerA, SESSION_A, { expiresAt: new Date(0) }) });
      await expect(sut.authenticate(SESSION_A)).rejects.toBeInstanceOf(UnauthorizedException);

      installSessions({ worker: workerA, session: sessionStub(workerA, SESSION_A, { revokedAt: new Date() }) });
      await expect(sut.authenticate(SESSION_A)).rejects.toBeInstanceOf(UnauthorizedException);

      installSessions({ worker: workerStub({ status: RenderWorkerStatus.Revoked }), session: sessionA });
      await expect(sut.authenticate(SESSION_A)).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('claim', () => {
    const queued = operationStub();

    beforeEach(() => {
      vi.mocked(workers.peekQueued)
        .mockResolvedValueOnce([queued] as never)
        .mockResolvedValue([]);
      vi.mocked(workers.claimQueued).mockImplementation(({ id, workerId }) =>
        Promise.resolve({
          operation: operationStub({
            id,
            status: MediaOperationStatus.Preparing,
            claimToken: 'claim-1',
            claimedBy: workerId,
            attempt: 1,
          }) as never,
          claimToken: 'claim-1',
          claimedAt: new Date(),
          engineDigest: 'engine-1',
          limits: { maxConcurrentOperations: 2, maxWallClockMs: null, maxOutputBytes: 1000 },
        }),
      );
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([queued.assetId!]));
    });

    it('hands out the claim with grants only for inputs the owner can still read', async () => {
      const claim = await sut.claim(SESSION_A, {} as never);

      expect(claim).toBeDefined();
      expect(claim!.operationId).toBe(queued.id);
      expect(claim!.claimToken).toBe('claim-1');
      expect(claim).not.toHaveProperty('ownerId');
      expect(claim).not.toHaveProperty('label');
      expect(claim!.inputs).toHaveLength(1);
      expect(claim!.inputs[0]).toEqual(
        expect.objectContaining({ inputId: 'source', resourceId: queued.assetId, kind: 'library-asset' }),
      );
      expect(claim!.inputs[0]).not.toHaveProperty('token');
      expect(studioResources.resolveProjectResources).not.toHaveBeenCalled();
      expect(claim!.inputs[0].url).toMatch(new RegExp(`^/api/render-workers/operations/${queued.id}/inputs/`));
      // Elevated: a Locked source is rendered like any other once its owner submitted the job.
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(OWNER_A, new Set([queued.assetId]), true);
      expect(workers.claimQueued).toHaveBeenCalledWith(
        expect.objectContaining({ id: queued.id, workerId: workerA.id }),
      );
    });

    it('measures an export against the codecs and containers its session proved (FL-95)', async () => {
      const hevc = operationStub({ settings: { format: 'mp4-hevc-main10', resolution: '2160p' } });
      vi.mocked(workers.peekQueued).mockReset();
      vi.mocked(workers.peekQueued)
        .mockResolvedValueOnce([hevc] as never)
        .mockResolvedValue([]);
      vi.mocked(workers.getSessionCapabilities).mockResolvedValue({ codecs: ['h264_nvenc'], formats: ['mp4'] });

      await expect(sut.claim(SESSION_A, {} as never)).resolves.toBeUndefined();
      expect(workers.getSessionCapabilities).toHaveBeenCalledWith(sessionA.id);
      expect(workers.recordRefusal).toHaveBeenCalledWith(hevc.id, RenderWorkerRefusalReason.CodecUnsupported);
      expect(workers.claimQueued).not.toHaveBeenCalled();
    });

    describe('Sidecar current claim qualification', () => {
      const hour = 60 * 60_000;
      const settings = {
        format: 'mp4-h264',
        color: 'preserve',
        resolution: '720p',
        quality: 'high',
        audio: 'preserve',
        subtitleMode: 'sidecar',
      };
      const cases = [
        {
          name: 'stale conformance within an unexpired twelve-hour session',
          worker: { conformanceMaxAgeMs: hour },
          session: { conformanceReportedAt: new Date(Date.now() - 2 * hour) },
          reason: RenderWorkerRefusalReason.ConformanceStale,
        },
        {
          name: 'changed enrollment despite matching old session and operation engines',
          worker: { engineDigest: 'engine-2' },
          session: {},
          reason: RenderWorkerRefusalReason.EngineDigestMismatch,
        },
        {
          name: 'null enrollment engine',
          worker: { engineDigest: null },
          session: {},
          reason: RenderWorkerRefusalReason.EngineDigestMismatch,
        },
      ];

      it.each(cases)(
        'refuses $name before resolving inputs or allocating a claim',
        async ({ worker: patch, session: report, reason }) => {
          const worker = workerStub(patch);
          installSessions({
            worker,
            session: sessionStub(worker, SESSION_A, { expiresAt: new Date(Date.now() + 12 * hour), ...report }),
          });
          vi.mocked(workers.peekQueued)
            .mockReset()
            .mockResolvedValueOnce([operationStub({ settings })] as never)
            .mockResolvedValue([]);
          vi.mocked(workers.getSessionCapabilities).mockResolvedValue({
            codecs: ['webcodecs-avc'],
            formats: ['mp4', 'mp4-h264+srt-sidecar-v1'],
          });
          await expect(sut.claim(SESSION_A, {} as never)).resolves.toBeUndefined();
          expect(workers.recordAudit).toHaveBeenCalledWith(
            expect.objectContaining({ event: RenderWorkerAuditEvent.ClaimRefused, reason, operationId: queued.id }),
          );
          expect(workers.claimQueued).not.toHaveBeenCalled();
          expect(mocks.access.asset.checkOwnerAccess).not.toHaveBeenCalled();
          expect(studioResources.resolveProjectResources).not.toHaveBeenCalled();
          expect(studioExports.onRenderClaimed).not.toHaveBeenCalled();
        },
      );

      it('allocates a synthetic fresh same-engine claim and then delivers its authorized input grant', async () => {
        const worker = workerStub({ conformanceMaxAgeMs: hour });
        installSessions({ worker, session: sessionStub(worker, SESSION_A) });
        vi.mocked(workers.peekQueued)
          .mockReset()
          .mockResolvedValueOnce([operationStub({ settings })] as never)
          .mockResolvedValue([]);
        vi.mocked(workers.getSessionCapabilities).mockResolvedValue({
          codecs: ['webcodecs-avc'],
          formats: ['mp4', 'mp4-h264+srt-sidecar-v1'],
        });
        const claim = await sut.claim(SESSION_A, {} as never);
        expect(workers.claimQueued).toHaveBeenCalledOnce();
        expect(claim!.inputs).toHaveLength(1);
        expect(workers.recordAudit).not.toHaveBeenCalledWith(
          expect.objectContaining({ event: RenderWorkerAuditEvent.ClaimRefused }),
        );
      });

      it.each(cases)(
        'preserves Burn/Off/default claim behavior for $name',
        async ({ worker: patch, session: report }) => {
          const worker = workerStub(patch);
          installSessions({ worker, session: sessionStub(worker, SESSION_A, report) });
          vi.mocked(workers.getSessionCapabilities).mockResolvedValue({ codecs: ['webcodecs-avc'], formats: ['mp4'] });
          for (const subtitleMode of [undefined, 'burn', 'off']) {
            vi.mocked(workers.peekQueued)
              .mockReset()
              .mockResolvedValueOnce([operationStub({ settings: { ...settings, subtitleMode } })] as never)
              .mockResolvedValue([]);
            const claim = await sut.claim(SESSION_A, {} as never);
            expect(claim!.inputs).toHaveLength(1);
          }
          expect(workers.claimQueued).toHaveBeenCalledTimes(3);
        },
      );
    });

    it('issues no grant for an input the owner has lost access to', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

      const claim = await sut.claim(SESSION_A, {} as never);

      expect(claim!.inputs).toEqual([]);
    });

    describe('Studio operations', () => {
      const studioOp = studioOperationStub();

      beforeEach(() => {
        vi.mocked(workers.peekQueued).mockReset();
        vi.mocked(workers.peekQueued)
          .mockResolvedValueOnce([studioOp] as never)
          .mockResolvedValue([]);
        vi.mocked(workers.claimQueued).mockImplementation(({ id, workerId }) =>
          Promise.resolve({
            operation: studioOperationStub({
              id,
              status: MediaOperationStatus.Preparing,
              claimToken: 'claim-1',
              claimedBy: workerId,
              attempt: 1,
            }) as never,
            claimToken: 'claim-1',
            claimedAt: new Date(),
            engineDigest: 'engine-1',
            limits: { maxConcurrentOperations: 2, maxWallClockMs: null, maxOutputBytes: 1000 },
          }),
        );
        const manifest = studioManifestStub();
        studioResources.resolveProjectResources.mockResolvedValue({ manifest, refused: [] });
        studioResources.issueReadGrants.mockReturnValue([
          {
            key: 'library-asset:clip-1',
            kind: StudioResourceKind.LibraryAsset,
            id: 'clip-1',
            path: '/library/owner-a/clip-1.mov',
            token: 'fl90-clip-1',
            expiresAt: manifest.expiresAt,
          },
          {
            key: 'font:inter',
            kind: StudioResourceKind.Font,
            id: 'inter',
            path: '/deployment/fonts/inter.ttf',
            token: 'fl90-font',
            expiresAt: manifest.expiresAt,
          },
        ]);
      });

      it('re-resolves the snapshot graph as the owner and hands out FL-90 grants bound to this worker', async () => {
        const claim = await sut.claim(SESSION_A, {} as never);

        expect(claim!.operationId).toBe(studioOp.id);
        expect(studioResources.resolveProjectResources).toHaveBeenCalledWith(
          expect.objectContaining({ user: expect.objectContaining({ id: OWNER_A }) }),
          expect.objectContaining({
            projectId: 'project-1',
            ownerId: OWNER_A,
            revision: 7,
            destination: StudioDestination.Lan,
            cloudConsent: false,
            backgroundRunner: true,
          }),
        );
        // The owner's Locked, sensitive and hidden sources resolve for a background task: the
        // acting session is the worker's, elevated, with no hidden-content filter and no shared link.
        const auth = studioResources.resolveProjectResources.mock.calls[0][0];
        expect(auth).not.toHaveProperty('sharedLink');
        expect(auth).not.toHaveProperty('hiddenContent');
        expect(auth.session).toEqual({ id: sessionA.id, hasElevatedPermission: true });
        expect(studioResources.issueReadGrants).toHaveBeenCalledWith(
          expect.objectContaining({ digest: 'digest-1' }),
          expect.objectContaining({ workerId: workerA.id }),
        );
        expect(claim!.inputs.map((input) => [input.inputId, input.kind, input.resourceId, input.checksum])).toEqual([
          ['library-asset:clip-1', StudioResourceKind.LibraryAsset, 'clip-1', 'sum-1'],
          ['font:inter', StudioResourceKind.Font, 'inter', 'sum-font'],
        ]);
        for (const input of claim!.inputs) {
          expect(input).not.toHaveProperty('token');
          expect(input).not.toHaveProperty('path');
          expect(input.url).not.toContain('/library/');
        }
        expect(mocks.access.asset.checkOwnerAccess).not.toHaveBeenCalled();
      });

      describe('downloading long after the claim (FL-2511)', () => {
        const minute = 60_000;
        const jwt = new CryptoRepository();
        const at = (minutes: number) => vi.setSystemTime(Date.now() + minutes * minute);
        let current: MediaOperation | undefined;
        let read: (session?: string, id?: string) => ReturnType<RenderWorkerService['readInput']>;

        beforeEach(async () => {
          vi.useFakeTimers({ toFake: ['Date'] });
          // the real tokens, so that their own expiry counts
          studioResources.issueReadGrants.mockImplementation((_, { ttlSeconds }) => [
            {
              key: 'library-asset:clip-1',
              kind: StudioResourceKind.LibraryAsset,
              id: 'clip-1',
              path: '/library/owner-a/clip-1.mov',
              token: jwt.signJwt({ id: 'clip-1' }, 'secret', { expiresIn: ttlSeconds }),
            },
          ]);
          studioResources.verifyReadGrant.mockImplementation((token) => {
            try {
              jwt.verifyJwt(token, 'secret');
            } catch {
              return Promise.resolve({ valid: false, reason: 'expired', detail: '' });
            }
            const grant = { scope: 'render', projectId: 'project-1', revision: 7, id: 'clip-1' };
            return Promise.resolve({
              valid: true,
              grant: { ...grant, key: 'library-asset:clip-1' },
              path: '/library/owner-a/clip-1.mov',
            });
          });
          vi.mocked(workers.getClaimedByWorker).mockImplementation((id, workerId) =>
            Promise.resolve(current?.id === id && current.claimedBy === workerId ? (current as never) : undefined),
          );
          const claim = await sut.claim(SESSION_A, {} as never);
          current = studioOperationStub({
            id: claim!.operationId,
            status: MediaOperationStatus.Preparing,
            claimToken: claim!.claimToken,
            claimedBy: workerA.id,
          });
          read = (session = SESSION_A, id = claim!.operationId) =>
            sut.readInput(session, id, claim!.inputs[0].url.split('/').at(-1)!);
        });
        afterEach(() => {
          vi.useRealTimers();
        });

        it('works for as long as the claim is held', async () => {
          await expect(read()).resolves.toMatchObject({ path: '/library/owner-a/clip-1.mov' });
          at(11);
          await expect(read()).resolves.toMatchObject({ path: '/library/owner-a/clip-1.mov' });
        });

        it('ends with the lease or the operation, and with the session', async () => {
          const held = current;
          current = undefined;
          await expect(read()).rejects.toBeInstanceOf(NotFoundException);
          current = held;
          at(61);
          await expect(read()).rejects.toBeInstanceOf(UnauthorizedException);
        });

        it.each(['cancelRequestedAt', 'pauseRequestedAt'] as const)(
          'ends at %s, without telling the worker that its export failed',
          async (requested) => {
            current = { ...current!, [requested]: new Date() };
            await expect(read()).rejects.toBeInstanceOf(ServiceUnavailableException);
            expect(studioResources.verifyReadGrant).not.toHaveBeenCalled();
          },
        );

        it('ends when the claim is lost or taken over while the file is being read', async () => {
          const verify = studioResources.verifyReadGrant.getMockImplementation()!;
          const held = current!;
          for (const next of [undefined, { ...held, claimToken: 'claim-2' }]) {
            current = held;
            studioResources.verifyReadGrant.mockImplementation((token, options) => {
              current = next;
              return verify(token, options);
            });
            await expect(read()).rejects.toBeInstanceOf(NotFoundException);
          }
        });

        it('ends when the worker is removed while the file is being read', async () => {
          const verify = studioResources.verifyReadGrant.getMockImplementation()!;
          studioResources.verifyReadGrant.mockImplementation((token, options) => {
            vi.mocked(workers.getSessionByToken).mockResolvedValue(undefined);
            return verify(token, options);
          });
          await expect(read()).rejects.toBeInstanceOf(UnauthorizedException);
        });

        it('is refused to another worker, for another operation and under a later claim', async () => {
          at(11);
          await expect(read(SESSION_B)).rejects.toBeInstanceOf(NotFoundException);
          const held = current!;
          current = { ...held, id: '0195e2a0-0000-7000-8000-000000000009' };
          await expect(read(SESSION_A, current.id)).rejects.toBeInstanceOf(ForbiddenException);
          current = { ...held, claimToken: 'claim-2' };
          await expect(read()).rejects.toBeInstanceOf(ForbiddenException);
        });
      });

      it('hands a font family out as its entry plus one input per file, with ids and checksums but no path', async () => {
        const manifest = studioManifestStub();
        const font = manifest.entries.find((entry) => entry.key === 'font:inter')!;
        font.files = [
          {
            file: 'inter-latin-400-normal.ttf',
            weight: 400,
            style: 'normal',
            subset: 'latin',
            format: 'ttf',
            checksum: 'sum-font',
            path: '/deployment/fonts/inter.ttf',
          },
          {
            file: 'inter-latin-ext-400-normal.ttf',
            weight: 400,
            style: 'normal',
            subset: 'latin-ext',
            format: 'ttf',
            checksum: 'sum-ext',
            path: '/deployment/fonts/inter-ext.ttf',
          },
        ];
        studioResources.resolveProjectResources.mockResolvedValue({ manifest, refused: [] });
        const grant = (key: string, path: string) => ({
          key,
          kind: StudioResourceKind.Font,
          id: 'inter',
          path,
          token: `t-${key}`,
          expiresAt: manifest.expiresAt,
        });
        studioResources.issueReadGrants.mockReturnValue([
          grant('font:inter', '/deployment/fonts/inter.ttf'),
          grant('font:inter#inter-latin-400-normal.ttf', '/deployment/fonts/inter.ttf'),
          grant('font:inter#inter-latin-ext-400-normal.ttf', '/deployment/fonts/inter-ext.ttf'),
        ]);

        const claim = await sut.claim(SESSION_A, {} as never);

        expect(claim!.inputs.map((input) => [input.inputId, input.resourceId, input.checksum])).toEqual([
          ['font:inter', 'inter', 'sum-font'],
          ['font:inter#inter-latin-400-normal.ttf', 'inter', 'sum-font'],
          ['font:inter#inter-latin-ext-400-normal.ttf', 'inter', 'sum-ext'],
        ]);
        const resources = (claim!.snapshot as { studio: { resources: Array<Record<string, unknown>> } }).studio
          .resources;
        expect(resources.find((resource) => resource.key === 'font:inter')!.files).toEqual([
          {
            inputId: 'font:inter#inter-latin-400-normal.ttf',
            file: 'inter-latin-400-normal.ttf',
            weight: 400,
            style: 'normal',
            subset: 'latin',
            format: 'ttf',
            checksum: 'sum-font',
          },
          {
            inputId: 'font:inter#inter-latin-ext-400-normal.ttf',
            file: 'inter-latin-ext-400-normal.ttf',
            weight: 400,
            style: 'normal',
            subset: 'latin-ext',
            format: 'ttf',
            checksum: 'sum-ext',
          },
        ]);
        expect(resources.find((resource) => resource.key === 'library-asset:clip-1')).not.toHaveProperty('files');
        expect(JSON.stringify(claim)).not.toContain('/deployment/fonts/');
      });

      it('refuses, without claiming, a job whose manifest is no longer complete and records why', async () => {
        studioResources.resolveProjectResources.mockResolvedValue({
          manifest: studioManifestStub({ complete: false, refusedCount: 1, entries: [] }),
          refused: [
            {
              key: 'library-asset:clip-1',
              kind: StudioResourceKind.LibraryAsset,
              id: 'clip-1',
              graphPath: '$',
              reason: 'no-access',
              detail: 'Trashed.',
            },
          ],
        });

        const claim = await sut.claim(SESSION_A, {} as never);

        expect(claim).toBeUndefined();
        expect(workers.claimQueued).not.toHaveBeenCalled();
        expect(workers.recordRefusal).toHaveBeenCalledWith(studioOp.id, RenderWorkerRefusalReason.ManifestIncomplete);
        expect(workers.recordAudit).toHaveBeenCalledWith(
          expect.objectContaining({
            event: RenderWorkerAuditEvent.ClaimRefused,
            reason: RenderWorkerRefusalReason.ManifestIncomplete,
            operationId: studioOp.id,
            detail: { refused: [{ key: 'library-asset:clip-1', reason: 'no-access' }] },
          }),
        );
        expect(studioResources.issueReadGrants).not.toHaveBeenCalled();
      });

      it('hands out immutable mastering and changes the artifact binding when that profile changes (FL-107)', async () => {
        installSessions({
          worker: workerA,
          session: { ...sessionA, colorPrecision: { maxBitDepth: 10, hdr10: true, dolbyVision: false } },
        });
        vi.mocked(workers.getSessionCapabilities).mockResolvedValue({ codecs: ['hevc_nvenc'], formats: ['mp4'] });
        const digests: string[] = [];
        for (const maxNits of [1000, 4000]) {
          const mastering = { primaries: 'bt2020', maxNits, minNits: 0.005 };
          const queued = studioOperationStub({
            settings: { format: 'mp4-hevc-main10', color: 'hdr10', resolution: '1080p', mastering },
            snapshot: {
              ...studioOp.snapshot,
              contract: { video: { minBitDepth: 10, transfer: 'smpte2084', mastering }, audio: null },
            },
          });
          vi.mocked(workers.peekQueued)
            .mockReset()
            .mockResolvedValueOnce([queued] as never)
            .mockResolvedValue([]);
          vi.mocked(workers.claimQueued).mockResolvedValue({
            operation: {
              ...queued,
              status: MediaOperationStatus.Preparing,
              claimToken: 'claim-1',
              claimedBy: workerA.id,
              attempt: 1,
            },
            claimToken: 'claim-1',
            claimedAt: new Date(),
            engineDigest: 'engine-1',
            limits: { maxConcurrentOperations: 2, maxWallClockMs: null, maxOutputBytes: 1000 },
          } as never);
          const claim = await sut.claim(SESSION_A, {} as never);
          expect(claim!.snapshot).toMatchObject({ contract: { video: { mastering } } });
          digests.push(claim!.artifactInputDigest!);
        }
        expect(digests[0]).not.toBe(digests[1]);
      });

      it('binds server-resolved owner and classification with canonical nullable owner and order', async () => {
        const digests: string[] = [];
        const initial = studioManifestStub();
        for (const change of ['original', 'reordered', 'owner', 'classification', 'null', 'undefined']) {
          const manifest = structuredClone(initial);
          switch (change) {
            case 'reordered': {
              manifest.entries.reverse();
              break;
            }
            case 'owner': {
              manifest.entries[0].ownerId = 'different-owner';
              break;
            }
            case 'classification': {
              manifest.entries[0].sourceAccess = 'deployment';
              break;
            }
            case 'null': {
              manifest.entries[0].ownerId = null as never;
              break;
            }
            case 'undefined': {
              manifest.entries[0].ownerId = undefined as never;
              break;
            }
          }
          studioResources.resolveProjectResources.mockResolvedValue({ manifest, refused: [] });
          vi.mocked(workers.peekQueued)
            .mockReset()
            .mockResolvedValueOnce([studioOp] as never)
            .mockResolvedValue([]);
          const claim = await sut.claim(SESSION_A, {} as never);
          expect(claim).toBeDefined();
          digests.push(claim!.artifactInputDigest!);
        }
        expect(digests[0]).toMatch(/^[a-f0-9]{64}$/);
        expect(digests[0]).toBe(digests[1]);
        expect(digests[2]).not.toBe(digests[0]);
        expect(digests[3]).not.toBe(digests[0]);
        expect(digests[4]).toBe(digests[5]);
        expect(digests[4]).not.toBe(digests[0]);
      });

      it('binds every font file while preserving canonical order and owner provenance', async () => {
        const initial = studioManifestStub();
        const font = initial.entries.find((entry) => entry.kind === StudioResourceKind.Font)!;
        font.files = [
          {
            file: 'inter-latin-400-normal.ttf',
            weight: 400,
            style: 'normal',
            subset: 'latin',
            format: 'ttf',
            checksum: 'sum-font',
            path: '/deployment/inter.ttf',
          },
          {
            file: 'inter-latin-ext-700-italic.ttf',
            weight: 700,
            style: 'italic',
            subset: 'latin-ext',
            format: 'ttf',
            checksum: 'sum-secondary',
            path: '/deployment/inter-secondary.ttf',
          },
        ];
        const digests: string[] = [];
        for (const change of [
          'original',
          'reordered',
          'secondary-checksum',
          'file-id',
          'path',
          'owner',
          'classification',
        ]) {
          const manifest = structuredClone(initial);
          const entry = manifest.entries.find((item) => item.kind === StudioResourceKind.Font)!;
          switch (change) {
            case 'reordered': {
              entry.files!.reverse();
              break;
            }
            case 'secondary-checksum': {
              entry.files![1].checksum = 'replacement-secondary';
              break;
            }
            case 'file-id': {
              entry.files![1].file = 'inter-latin-ext-700-normal.ttf';
              break;
            }
            case 'path': {
              entry.files![1].path = '/relocated/inter-secondary.ttf';
              break;
            }
            case 'owner': {
              entry.ownerId = 'different-owner';
              break;
            }
            case 'classification': {
              entry.sourceAccess = 'project';
              break;
            }
          }
          studioResources.resolveProjectResources.mockResolvedValue({ manifest, refused: [] });
          vi.mocked(workers.peekQueued)
            .mockReset()
            .mockResolvedValueOnce([studioOp] as never)
            .mockResolvedValue([]);
          const claim = await sut.claim(SESSION_A, {} as never);
          expect(claim).toBeDefined();
          digests.push(claim!.artifactInputDigest!);
        }
        expect(digests[1]).toBe(digests[0]);
        expect(digests[2]).not.toBe(digests[0]);
        expect(digests[3]).not.toBe(digests[0]);
        expect(digests[4]).toBe(digests[0]);
        expect(digests[5]).not.toBe(digests[0]);
        expect(digests[6]).not.toBe(digests[0]);
      });

      it('leaves a job queued, without a refusal, while the files of external items are being read (FL-2511)', async () => {
        studioResources.resolveProjectResources.mockRejectedValue(new StudioSourcesNotReadyError());

        await expect(sut.claim(SESSION_A, {} as never)).resolves.toBeUndefined();

        expect(studioResources.resolveProjectResources).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ contentChecksums: { waitMs: expect.any(Number) } }),
        );
        expect(workers.claimQueued).not.toHaveBeenCalled();
        expect(workers.recordRefusal).not.toHaveBeenCalled();
        expect(workers.recordAudit).not.toHaveBeenCalled();
      });

      it('says so when a file cannot be read, and leaves the job queued (FL-2511)', async () => {
        studioResources.resolveProjectResources.mockRejectedValue(
          new StudioSourcesNotReadyError('could not be read', { cause: new Error('EIO') }),
        );
        await expect(sut.claim(SESSION_A, {} as never)).resolves.toBeUndefined();
        expect(workers.claimQueued).not.toHaveBeenCalled();
        expect(workers.recordRefusal).toHaveBeenCalledWith(studioOp.id, RenderWorkerRefusalReason.ManifestIncomplete);
      });

      it('waits for files once per claim, not once per export (FL-2511)', async () => {
        const queued = Array.from({ length: 5 }, () => studioOperationStub());
        vi.mocked(workers.peekQueued)
          .mockReset()
          .mockResolvedValueOnce(queued as never)
          .mockResolvedValue([]);
        const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
        const waits: number[] = [];
        studioResources.resolveProjectResources.mockImplementation((_, { contentChecksums }) => {
          waits.push(contentChecksums!.waitMs!);
          clock.mockReturnValue(performance.now() + contentChecksums!.waitMs!);
          return Promise.reject(new StudioSourcesNotReadyError());
        });
        await expect(sut.claim(SESSION_A, {} as never)).resolves.toBeUndefined();
        clock.mockRestore();
        expect(waits).toEqual([3000, 100, 100, 100, 100]);
      });

      it('hands out no job once the worker has stopped waiting (FL-2511)', async () => {
        const gone = new AbortController();
        const answer = await studioResources.resolveProjectResources(null, {});
        studioResources.resolveProjectResources.mockClear().mockImplementation(() => {
          gone.abort();
          return Promise.resolve(answer);
        });
        await expect(sut.claim(SESSION_A, {} as never, gone.signal)).resolves.toBeUndefined();
        expect(studioResources.resolveProjectResources).toHaveBeenCalled();
        expect(workers.claimQueued).not.toHaveBeenCalled();
      });

      it('treats a resolver precondition failure (cloud without consent) as an incomplete manifest', async () => {
        studioResources.resolveProjectResources.mockRejectedValue(
          new Error('A cloud destination requires explicit consent'),
        );

        const claim = await sut.claim(SESSION_A, {} as never);

        expect(claim).toBeUndefined();
        expect(workers.claimQueued).not.toHaveBeenCalled();
        expect(workers.recordRefusal).toHaveBeenCalledWith(studioOp.id, RenderWorkerRefusalReason.ManifestIncomplete);
      });

      it('refuses a job whose owner no longer exists instead of resolving as anyone else', async () => {
        vi.mocked(workers.peekQueued).mockReset();
        vi.mocked(workers.peekQueued)
          .mockResolvedValueOnce([studioOperationStub({ ownerId: OWNER_B })] as never)
          .mockResolvedValue([]);

        const claim = await sut.claim(SESSION_A, {} as never);

        expect(claim).toBeUndefined();
        expect(studioResources.resolveProjectResources).not.toHaveBeenCalled();
        expect(workers.claimQueued).not.toHaveBeenCalled();
      });

      describe('bound to a stored project revision (FL-89)', () => {
        const storedGraph = { sequence: [{ assetId: 'clip-1' }] };
        const storedOp = studioOperationStub({
          snapshot: { engineDigest: 'engine-1', studio: { stored: true, revision: 7, cloudConsent: false } },
        });
        const projectRow = (overrides: Record<string, unknown> = {}) => ({
          id: 'project-1',
          ownerId: OWNER_A,
          spaceId: null,
          currentRevision: 8,
          ...overrides,
        });

        beforeEach(() => {
          delete (storedOp.snapshot.studio as Record<string, unknown>).generated;
          vi.mocked(workers.peekQueued).mockReset();
          vi.mocked(workers.peekQueued)
            .mockResolvedValueOnce([storedOp] as never)
            .mockResolvedValue([]);
          studioProjects.getById.mockResolvedValue(projectRow());
          studioProjects.getRevision.mockResolvedValue({
            projectId: 'project-1',
            revision: 7,
            envelope: { schemaVersion: 1, engine: 'freecut', engineRevision: 'rev-1', graph: storedGraph },
          });
        });

        it('refuses, without claiming, a job whose project is in the trash (FL-106)', async () => {
          studioProjects.getById.mockResolvedValue(projectRow({ deletedAt: new Date() }));

          const claim = await sut.claim(SESSION_A, {} as never);

          expect(claim).toBeUndefined();
          expect(workers.claimQueued).not.toHaveBeenCalled();
          expect(studioResources.resolveProjectResources).not.toHaveBeenCalled();
          expect(workers.recordRefusal).toHaveBeenCalledWith(storedOp.id, RenderWorkerRefusalReason.ManifestIncomplete);
        });

        it('records what a Studio export claim may read before handing it out (FL-106)', async () => {
          const claim = await sut.claim(SESSION_A, {} as never);

          expect(studioProjects.getRevision).toHaveBeenCalledWith('project-1', 7);
          expect(claim?.snapshot.studio).toEqual(expect.objectContaining({ revision: 7, graph: storedGraph }));
          expect(storedOp.snapshot.studio).not.toHaveProperty('graph');
          const resources = (claim?.snapshot.studio as Record<string, unknown>).resources;
          expect(resources).toEqual(
            studioManifestStub().entries.map(
              ({ key, kind, id, family, source, sourceAccess, graphPath, checksum, grant }) => ({
                key,
                kind,
                id,
                family,
                source,
                sourceAccess,
                graphPath,
                checksum,
                grant,
              }),
            ),
          );
          for (const entry of resources as Array<Record<string, unknown>>) {
            expect(entry).not.toHaveProperty('path');
            expect(entry).not.toHaveProperty('ownerId');
            expect(entry).toHaveProperty('sourceAccess');
          }
          expect(storedOp.snapshot.studio).not.toHaveProperty('resources');

          expect(studioExports.onRenderClaimed).toHaveBeenCalledWith(
            expect.objectContaining({ id: storedOp.id, claimToken: 'claim-1' }),
            expect.objectContaining({
              workerId: workerA.id,
              entries: expect.arrayContaining([expect.objectContaining({ key: 'library-asset:clip-1' })]),
            }),
          );
        });

        it('reads stored graph and generated authority instead of snapshot declarations', async () => {
          const generated = [
            {
              id: 'reverse',
              producer: 'reverse-conform',
              checksum: 'ab'.repeat(32),
              path: '/private/generated.mp4',
              derivedFrom: ['library-asset:clip-1'],
            },
          ];
          studioProjects.listGeneratedResources.mockResolvedValue(generated);
          (storedOp.snapshot.studio as Record<string, unknown>).generated = [
            {
              id: 'reverse',
              path: '/untrusted/snapshot',
              checksum: 'untrusted',
              derivedFrom: [],
            },
          ];
          await sut.claim(SESSION_A, {} as never);

          // The named revision, not the head: a job renders exactly what it was submitted for.
          expect(studioProjects.getRevision).toHaveBeenCalledWith('project-1', 7);
          expect(studioProjects.listGeneratedResources).toHaveBeenCalledWith('project-1');
          expect(studioResources.resolveProjectResources).toHaveBeenCalledWith(
            expect.objectContaining({ session: { id: sessionA.id, hasElevatedPermission: true } }),
            expect.objectContaining({
              projectId: 'project-1',
              ownerId: OWNER_A,
              revision: 7,
              graph: storedGraph,
              generated,
              backgroundRunner: true,
            }),
          );
        });

        it("resolves a reviewer's job as the reviewer, with project resources owned by the owner", async () => {
          const spaceId = 'space-1';
          studioProjects.getById.mockResolvedValue(projectRow({ ownerId: OWNER_B, spaceId }));
          mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
          mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set([spaceId]));

          await sut.claim(SESSION_A, {} as never);

          const [auth, context] = studioResources.resolveProjectResources.mock.calls[0];
          expect(auth.user.id).toBe(OWNER_A);
          expect(context).toEqual(expect.objectContaining({ ownerId: OWNER_B, backgroundRunner: true }));
        });

        it('refuses, without reading the graph, once the account can no longer read the project', async () => {
          studioProjects.getById.mockResolvedValue(projectRow({ ownerId: OWNER_B, spaceId: 'space-1' }));
          mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
          mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());

          const claim = await sut.claim(SESSION_A, {} as never);

          expect(claim).toBeUndefined();
          expect(studioProjects.getRevision).not.toHaveBeenCalled();
          expect(studioResources.resolveProjectResources).not.toHaveBeenCalled();
          expect(workers.recordRefusal).toHaveBeenCalledWith(storedOp.id, RenderWorkerRefusalReason.ManifestIncomplete);
        });

        it('refuses a job whose project or revision is gone', async () => {
          studioProjects.getRevision.mockResolvedValue(undefined);

          const claim = await sut.claim(SESSION_A, {} as never);

          expect(claim).toBeUndefined();
          expect(studioResources.resolveProjectResources).not.toHaveBeenCalled();
          expect(workers.recordAudit).toHaveBeenCalledWith(
            expect.objectContaining({ detail: { refused: [{ key: 'revision', reason: 'revision-missing' }] } }),
          );
        });
      });
    });

    it('returns current transaction limits rather than reusing prechecked limits', async () => {
      vi.mocked(workers.getLimit).mockImplementation((subject) =>
        Promise.resolve(
          subject === 'instance'
            ? ({ subject, maxConcurrentOperations: 5, maxWallClockMs: '600000', maxOutputBytes: null } as never)
            : ({ subject, maxConcurrentOperations: 1, maxWallClockMs: '300000', maxOutputBytes: '5000' } as never),
        ),
      );

      vi.mocked(workers.claimQueued).mockResolvedValue({
        operation: operationStub({ status: MediaOperationStatus.Preparing }),
        claimToken: 'claim-1',
        claimedAt: new Date(),
        engineDigest: 'engine-1',
        limits: { maxConcurrentOperations: 1, maxWallClockMs: 300_000, maxOutputBytes: 1000 },
      } as never);
      const claim = await sut.claim(SESSION_A, {} as never);

      // The transaction re-reads all current ceilings after manifest resolution.
      expect(claim!.limits).toEqual({ maxWallClockMs: '300000', maxOutputBytes: '1000' });
    });

    it('skips an operation whose owner is at their concurrency and records the refusal on it', async () => {
      const other = operationStub({ id: '0195e2a0-0000-7000-8000-000000000002', ownerId: OWNER_B });
      vi.mocked(workers.peekQueued).mockReset();
      vi.mocked(workers.peekQueued)
        .mockResolvedValueOnce([queued, other] as never)
        .mockResolvedValue([]);
      vi.mocked(workers.countActiveForOwner).mockImplementation((ownerId) =>
        Promise.resolve(ownerId === OWNER_A ? 2 : 0),
      );

      const claim = await sut.claim(SESSION_A, {} as never);

      expect(claim!.operationId).toBe(other.id);
      expect(workers.recordRefusal).toHaveBeenCalledWith(queued.id, RenderWorkerRefusalReason.UserConcurrency);
      expect(workers.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          event: RenderWorkerAuditEvent.ClaimRefused,
          reason: RenderWorkerRefusalReason.UserConcurrency,
          operationId: queued.id,
          workerId: workerA.id,
        }),
      );
      expect(workers.claimQueued).toHaveBeenCalledTimes(1);
    });

    it('stops without claiming when the worker itself is at its concurrency', async () => {
      vi.mocked(workers.countActiveForWorker).mockResolvedValue(2);

      const claim = await sut.claim(SESSION_A, {} as never);

      expect(claim).toBeUndefined();
      expect(workers.claimQueued).not.toHaveBeenCalled();
      expect(workers.recordRefusal).not.toHaveBeenCalled();
      expect(workers.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ reason: RenderWorkerRefusalReason.WorkerConcurrency }),
      );
    });

    it('only ever asks the queue for the worker’s own destination', async () => {
      await sut.claim(SESSION_A, {} as never);

      expect(workers.peekQueued).toHaveBeenCalledWith(
        expect.objectContaining({ destinations: [MediaOperationDestination.Lan], kinds: workerA.kinds }),
      );
    });

    describe('paired desktop (FL-2197)', () => {
      const desktop = workerStub({
        kinds: [MediaOperationKind.StudioExport],
        maxConcurrentOperations: 1,
        gpuWorkingBudgetApproval: {
          desktop: 'frameleaf-paired-desktop-v1',
          deviceId: '11111111-1111-4111-8111-111111111111',
        },
      } as never);
      beforeEach(() => installSessions({ worker: desktop, session: sessionStub(desktop, SESSION_A) }));

      it('claims an export sent to this server, with its own session as its health', async () => {
        const local = operationStub({ destination: MediaOperationDestination.Local });
        vi.mocked(workers.peekQueued).mockReset();
        vi.mocked(workers.peekQueued)
          .mockResolvedValueOnce([local] as never)
          .mockResolvedValue([]);

        await expect(sut.claim(SESSION_A, {} as never)).resolves.toMatchObject({ operationId: local.id });
        expect(workers.peekQueued).toHaveBeenCalledWith(
          expect.objectContaining({ destinations: [MediaOperationDestination.Local, MediaOperationDestination.Lan] }),
        );
        expect(workers.claimQueued).toHaveBeenCalledWith(
          expect.objectContaining({
            destinationHealth: expect.objectContaining({
              destination: MediaOperationDestination.Lan,
              state: 'available',
            }),
          }),
        );
      });

      it("passes over another account's export with a Locked source without a word, and takes the next", async () => {
        const sourceEpochs = ['clip-1', 'restored-original'].map((assetId) => ({
          assetId,
          ownerId: OWNER_A,
          epoch: '0',
        }));
        const locked = studioOperationStub();
        const next = studioOperationStub({ id: '0195e2a0-0000-7000-8000-0000000000bb' });
        vi.mocked(workers.peekQueued).mockReset();
        vi.mocked(workers.peekQueued)
          .mockResolvedValueOnce([locked, next] as never)
          .mockResolvedValue([]);
        studioResources.resolveProjectResources.mockResolvedValue({
          manifest: studioManifestStub({ sourceEpochs }),
          refused: [],
        });
        vi.mocked(workers.isLockedFromWorker).mockResolvedValueOnce(true);
        vi.mocked(workers.claimQueued).mockResolvedValue(undefined);

        await sut.claim(SESSION_A, {} as never);

        expect(workers.peekQueued).toHaveBeenCalledWith(
          expect.objectContaining({ desktopDeviceId: '11111111-1111-4111-8111-111111111111' }),
        );
        expect(workers.isLockedFromWorker).toHaveBeenCalledWith(desktop, OWNER_A, ['clip-1', 'restored-original']);
        expect(vi.mocked(workers.claimQueued).mock.calls.map(([{ id }]) => id)).toEqual([next.id]);
        expect(workers.recordRefusal).not.toHaveBeenCalled();
        expect(workers.recordAudit).not.toHaveBeenCalled();
      });

      it('leaves an export it already failed to another worker, but takes it when there is none', async () => {
        const failed = operationStub({
          destination: MediaOperationDestination.Local,
          result: { failedWorkers: [desktop.id] },
        });
        const offer = () => {
          vi.mocked(workers.peekQueued).mockReset();
          vi.mocked(workers.peekQueued)
            .mockResolvedValueOnce([failed] as never)
            .mockResolvedValue([]);
        };

        offer();
        studioExports.canRenderElsewhere.mockResolvedValue(true);
        await expect(sut.claim(SESSION_A, {} as never)).resolves.toBeUndefined();
        expect(studioExports.canRenderElsewhere).toHaveBeenCalledWith(failed, [desktop.id]);
        expect(workers.claimQueued).not.toHaveBeenCalled();

        offer();
        studioExports.canRenderElsewhere.mockResolvedValue(false);
        await expect(sut.claim(SESSION_A, {} as never)).resolves.toMatchObject({ operationId: failed.id });
      });
    });

    it('never asks the queue for a server-side kind, even one a saved scope still lists (FL-73)', async () => {
      installSessions({
        worker: workerA,
        session: sessionStub(workerA, SESSION_A, {
          scopes: [
            MediaOperationKind.StudioExport,
            MediaOperationKind.Bulk,
            MediaOperationKind.PhysicalDeduplication,
            MediaOperationKind.SpeechTranscription,
          ] as never,
        }),
      });

      await sut.claim(SESSION_A, {} as never);

      expect(workers.peekQueued).toHaveBeenCalledWith(
        expect.objectContaining({ kinds: [MediaOperationKind.StudioExport] }),
      );
      await expect(
        sut.claim(SESSION_A, { kinds: [MediaOperationKind.PhysicalDeduplication] } as never),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        sut.claim(SESSION_A, { kinds: [MediaOperationKind.SpeechTranscription] } as never),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses a claim narrowed to kinds outside the session scopes', async () => {
      await expect(sut.claim(SESSION_A, { kinds: [MediaOperationKind.QuickEdit] } as never)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(workers.peekQueued).not.toHaveBeenCalled();
    });

    it('records a refusal rather than claiming when the job needs more GPU memory than admitted', async () => {
      vi.mocked(workers.peekQueued).mockReset();
      vi.mocked(workers.peekQueued)
        .mockResolvedValueOnce([operationStub({ snapshot: { gpuMemoryHintBytes: 80 * 1024 ** 3 } })] as never)
        .mockResolvedValue([]);

      const claim = await sut.claim(SESSION_A, {} as never);

      expect(claim).toBeUndefined();
      expect(workers.recordRefusal).toHaveBeenCalledWith(queued.id, RenderWorkerRefusalReason.GpuMemoryInsufficient);
      expect(workers.claimQueued).not.toHaveBeenCalled();
    });

    it('retains a final budget failure classifier only in the private claim audit', async () => {
      vi.mocked(workers.claimQueued).mockResolvedValue({
        refused: RenderWorkerRefusalReason.GpuMemoryInsufficient,
        budgetReason: 'profile-unapproved',
      } as never);
      expect(await sut.claim(SESSION_A, {} as never)).toBeUndefined();
      expect(workers.recordAudit).toHaveBeenCalledWith({
        workerId: workerA.id,
        event: RenderWorkerAuditEvent.ClaimRefused,
        operationId: queued.id,
        reason: RenderWorkerRefusalReason.GpuMemoryInsufficient,
        detail: { gpuWorkingBudgetReason: 'profile-unapproved' },
      });
    });

    it('audits a final transaction refusal after manifest resolution without issuing a claim', async () => {
      vi.mocked(workers.claimQueued).mockResolvedValue({ refused: RenderWorkerRefusalReason.GpuMemoryInsufficient });
      expect(await sut.claim(SESSION_A, {} as never)).toBeUndefined();
      expect(workers.claimQueued).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: sessionA.id,
          sessionTokenHash: sessionA.token,
          expected: queued,
          destinationHealth: expect.objectContaining({ state: 'unknown' }),
        }),
      );
      expect(workers.recordRefusal).toHaveBeenCalledWith(queued.id, RenderWorkerRefusalReason.GpuMemoryInsufficient);
      expect(workers.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          event: RenderWorkerAuditEvent.ClaimRefused,
          reason: RenderWorkerRefusalReason.GpuMemoryInsufficient,
        }),
      );
      expect(studioExports.onRenderClaimed).not.toHaveBeenCalled();
    });

    it('moves on when another worker took the candidate first', async () => {
      vi.mocked(workers.claimQueued).mockResolvedValue(undefined);

      const claim = await sut.claim(SESSION_A, {} as never);

      expect(claim).toBeUndefined();
      expect(workers.recordRefusal).not.toHaveBeenCalled();
    });

    it('rejects a claim with an unknown session before touching the queue', async () => {
      await expect(sut.claim('forged', {} as never)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(workers.peekQueued).not.toHaveBeenCalled();
    });
  });

  describe('guarded writes', () => {
    const claimedByA = operationStub({
      status: MediaOperationStatus.Rendering,
      claimToken: 'claim-1',
      claimedBy: workerA.id,
      startedAt: new Date(Date.now() - 60_000),
    });

    beforeEach(() => {
      // The repository only answers when id, worker and token all match: this is that contract.
      vi.mocked(workers.getClaimed).mockImplementation((id, workerId, claimToken) =>
        Promise.resolve(
          id === claimedByA.id && workerId === workerA.id && claimToken === 'claim-1'
            ? (claimedByA as never)
            : undefined,
        ),
      );
    });

    it('lets the claiming worker heartbeat and reports a pending cancel', async () => {
      const result = await sut.heartbeat(SESSION_A, claimedByA.id, { claimToken: 'claim-1' } as never);

      expect(result).toEqual(expect.objectContaining({ leaseExtended: true, cancelRequested: false, refusal: null }));
      expect(operations.heartbeat).toHaveBeenCalledWith(claimedByA.id, 'claim-1', expect.any(Number));
    });

    it('hands a paused job back on heartbeat instead of extending the lease (FL-104)', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({ ...claimedByA, pauseRequestedAt: new Date() } as never);

      const result = await sut.heartbeat(SESSION_A, claimedByA.id, { claimToken: 'claim-1' } as never);

      expect(result).toEqual(
        expect.objectContaining({ leaseExtended: false, pauseRequested: true, cancelRequested: false, refusal: null }),
      );
      expect(operations.settlePause).toHaveBeenCalledWith(claimedByA.id, 'claim-1');
      expect(operations.heartbeat).not.toHaveBeenCalled();
    });

    it('lets a job already validating its output finish despite a pause request', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({
        ...claimedByA,
        status: MediaOperationStatus.Validating,
        pauseRequestedAt: new Date(),
      } as never);

      const result = await sut.heartbeat(SESSION_A, claimedByA.id, { claimToken: 'claim-1' } as never);

      expect(result).toEqual(expect.objectContaining({ leaseExtended: true, pauseRequested: false }));
      expect(operations.settlePause).not.toHaveBeenCalled();
    });

    it('keeps the lease when the owner resumed before the heartbeat arrived', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({ ...claimedByA, pauseRequestedAt: new Date() } as never);
      vi.mocked(operations.settlePause).mockResolvedValueOnce(false);

      const result = await sut.heartbeat(SESSION_A, claimedByA.id, { claimToken: 'claim-1' } as never);

      expect(result).toEqual(expect.objectContaining({ leaseExtended: true, pauseRequested: false }));
    });

    it('refuses another worker presenting the real claim token: cross-worker', async () => {
      await expect(sut.heartbeat(SESSION_B, claimedByA.id, { claimToken: 'claim-1' } as never)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(operations.heartbeat).not.toHaveBeenCalled();
      expect(workers.getClaimed).toHaveBeenCalledWith(claimedByA.id, workerB.id, 'claim-1');
    });

    it('refuses the claiming worker presenting a stale or guessed token', async () => {
      await expect(
        sut.progress(SESSION_A, claimedByA.id, {
          claimToken: 'claim-0',
          status: 'rendering',
          processedUnits: 1,
          totalUnits: 2,
        } as never),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(operations.reportProgress).not.toHaveBeenCalled();
    });

    it("fails the job instead of publishing a result that is not the owner's asset (FL-43)", async () => {
      // A Studio export's result is adopted by publication (FL-106); a quick edit names its own.
      vi.mocked(workers.getClaimed).mockResolvedValue({ ...claimedByA, kind: MediaOperationKind.QuickEdit } as never);
      const foreign = '0195e2a0-0000-4000-8000-0000000000f1';
      vi.mocked(operations.isPublishableResult).mockResolvedValue(false);

      const result = await sut.complete(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        resultAssetId: foreign,
      } as never);

      expect(result).toEqual({ accepted: false, refusal: null });
      expect(operations.isPublishableResult).toHaveBeenCalledWith(claimedByA.ownerId, foreign);
      expect(operations.complete).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledWith(
        claimedByA.id,
        'claim-1',
        expect.objectContaining({ errorCode: 'result_not_owned' }),
      );
    });

    it("publishes a result that is the owner's own asset (FL-43)", async () => {
      // A Studio export's result is adopted by publication (FL-106); a quick edit names its own.
      vi.mocked(workers.getClaimed).mockResolvedValue({ ...claimedByA, kind: MediaOperationKind.QuickEdit } as never);
      const mine = '0195e2a0-0000-4000-8000-0000000000f2';

      const result = await sut.complete(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        resultAssetId: mine,
      } as never);

      expect(result).toEqual({ accepted: true, refusal: null });
      expect(operations.complete).toHaveBeenCalledWith(claimedByA.id, 'claim-1', { resultAssetId: mine });
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('refuses every write without a live session', async () => {
      const body = { claimToken: 'claim-1' } as never;
      await expect(sut.heartbeat(undefined, claimedByA.id, body)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(sut.complete('forged', claimedByA.id, body)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(sut.fail('forged', claimedByA.id, body)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(operations.complete).not.toHaveBeenCalled();
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('accepts a failure report that sends the job to its automatic retry (FL-104)', async () => {
      vi.mocked(operations.fail).mockResolvedValue('retrying');

      const result = await sut.fail(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        error: 'decoder crashed',
        errorCode: 'decoder_crashed',
      } as never);

      expect(result).toEqual({ accepted: true, refusal: null });
    });

    describe('a failure report on a job its owner already stopped (FL-2511)', () => {
      // A paired desktop or an older container reports a download refused by the stop as a failed render.
      const report = (errorCode = 'bundled_render_failed') =>
        sut.fail(SESSION_A, claimedByA.id, { claimToken: 'claim-1', error: 'HTTP 503', errorCode } as never);
      const hold = (overrides: Partial<MediaOperation>) =>
        vi
          .mocked(workers.getClaimed)
          .mockResolvedValue({ ...claimedByA, kind: MediaOperationKind.StudioExport, ...overrides } as never);
      const cancelling = { status: MediaOperationStatus.Cancelling, cancelRequestedAt: new Date() };

      it('confirms the cancel, without claiming that the worker released anything', async () => {
        hold(cancelling);
        await expect(report()).resolves.toEqual({ accepted: true, refusal: null });
        expect(operations.acknowledgeCancel).toHaveBeenCalledWith(claimedByA.id, 'claim-1', { released: false });
        expect(studioExports.onRenderCancelAcknowledged).toHaveBeenCalledWith(
          expect.objectContaining({ id: claimedByA.id }),
          workerA.id,
          false,
        );
        expect(operations.fail).not.toHaveBeenCalled();
        expect(studioExports.onRenderFailed).not.toHaveBeenCalled();
      });

      it('settles the pause and keeps the automatic retry', async () => {
        hold({ pauseRequestedAt: new Date() });
        await expect(report()).resolves.toEqual({ accepted: true, refusal: null });
        expect(operations.settlePause).toHaveBeenCalledWith(claimedByA.id, 'claim-1');
        expect(operations.fail).not.toHaveBeenCalled();
        expect(studioExports.onRenderFailed).not.toHaveBeenCalled();
      });

      it('is still a failure when the pause cannot be settled any more', async () => {
        hold({ pauseRequestedAt: new Date() });
        vi.mocked(operations.settlePause).mockResolvedValue(false);
        vi.mocked(operations.fail).mockResolvedValue('retrying');
        await expect(report()).resolves.toEqual({ accepted: true, refusal: null });
        expect(operations.fail).toHaveBeenCalled();
      });

      it('still ends the sessions of a worker that lost its GPU', async () => {
        hold(cancelling);
        await report(RENDER_DEVICE_LOST);
        expect(operations.fail).not.toHaveBeenCalled();
        expect(workers.revokeSessions).toHaveBeenCalledWith(workerA.id);
      });
    });

    it('hands an export it could not render to another worker that can (FL-2197)', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({
        ...claimedByA,
        kind: MediaOperationKind.StudioExport,
        result: { failedWorkers: ['earlier'] },
      } as never);
      vi.mocked(operations.fail).mockResolvedValue('retrying');
      studioExports.canRenderElsewhere.mockResolvedValue(true);

      await sut.fail(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        error: 'no encoder',
        errorCode: 'bundled_render_failed',
      } as never);

      expect(studioExports.canRenderElsewhere).toHaveBeenCalledWith(expect.objectContaining({ id: claimedByA.id }), [
        'earlier',
        workerA.id,
      ]);
      expect(operations.fail).toHaveBeenCalledWith(
        claimedByA.id,
        'claim-1',
        { error: 'no encoder', errorCode: 'bundled_render_failed' },
        { handOverFrom: workerA.id },
      );
      expect(studioExports.onRenderFailed).not.toHaveBeenCalled();
    });

    it('returns an export whose source was Locked mid-render whole, for a worker that may read it (FL-2197)', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({
        ...claimedByA,
        snapshot: { sourceEpochs: [{ assetId: 'clip-1', ownerId: OWNER_A, epoch: '0' }] },
      } as never);
      vi.mocked(workers.isLockedFromWorker).mockResolvedValue(true);
      const failure = { claimToken: 'claim-1', error: 'refused', errorCode: 'bundled_render_failed' } as never;

      await expect(sut.fail(SESSION_A, claimedByA.id, failure)).resolves.toEqual({ accepted: true, refusal: null });
      expect(workers.isLockedFromWorker).toHaveBeenCalledWith(workerA, OWNER_A, ['clip-1']);
      expect(operations.requeue).toHaveBeenCalledWith(claimedByA.id, 'claim-1', { delayMs: 0, returnAttempt: true });
      expect(operations.fail).not.toHaveBeenCalled();
      expect(studioExports.onRenderFailed).not.toHaveBeenCalled();
    });

    it('does not accept a failure report the job no longer takes', async () => {
      vi.mocked(operations.fail).mockResolvedValue(false);

      const result = await sut.fail(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        error: 'late',
        errorCode: 'late',
      } as never);

      expect(result).toEqual({ accepted: false, refusal: null });
    });

    it('stops an operation over its output ceiling on heartbeat, under the claim, and audits it', async () => {
      const result = await sut.heartbeat(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        outputBytes: '5000',
      } as never);

      expect(result.refusal).toBe(RenderWorkerRefusalReason.OutputBytesExceeded);
      expect(result.leaseExtended).toBe(false);
      expect(operations.fail).toHaveBeenCalledWith(
        claimedByA.id,
        'claim-1',
        expect.objectContaining({ errorCode: RenderWorkerRefusalReason.OutputBytesExceeded }),
      );
      expect(operations.heartbeat).not.toHaveBeenCalled();
      expect(workers.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          event: RenderWorkerAuditEvent.LimitExceeded,
          reason: RenderWorkerRefusalReason.OutputBytesExceeded,
          operationId: claimedByA.id,
        }),
      );
    });

    it('stops an operation over the account’s wall clock on progress', async () => {
      vi.mocked(workers.getLimit).mockImplementation((subject) =>
        Promise.resolve(
          subject === OWNER_A
            ? ({ subject, maxConcurrentOperations: 2, maxWallClockMs: '1000', maxOutputBytes: null } as never)
            : undefined,
        ),
      );

      const result = await sut.progress(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        status: MediaOperationStatus.Rendering,
        processedUnits: 5,
        totalUnits: 10,
      } as never);

      expect(result).toEqual({ accepted: false, refusal: RenderWorkerRefusalReason.WallClockExceeded });
      expect(operations.reportProgress).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledWith(
        claimedByA.id,
        'claim-1',
        expect.objectContaining({ errorCode: RenderWorkerRefusalReason.WallClockExceeded }),
      );
    });

    it('measures the wall clock from the current attempt, so an automatic re-dispatch starts from zero', async () => {
      // First attempt started long ago and failed; the retry was claimed just now. The account's
      // one-second ceiling applies to this attempt alone.
      vi.mocked(workers.getClaimed).mockResolvedValue(
        operationStub({
          ...claimedByA,
          attempt: 2,
          startedAt: new Date(Date.now() - 60_000),
          attemptStartedAt: new Date(),
        }) as never,
      );
      vi.mocked(workers.getLimit).mockImplementation((subject) =>
        Promise.resolve(
          subject === OWNER_A
            ? ({ subject, maxConcurrentOperations: 2, maxWallClockMs: '1000', maxOutputBytes: null } as never)
            : undefined,
        ),
      );

      const result = await sut.progress(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        status: MediaOperationStatus.Rendering,
        processedUnits: 5,
        totalUnits: 10,
      } as never);

      expect(result).toEqual({ accepted: true, refusal: null });
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('derives progress on the server from counted units', async () => {
      await sut.progress(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        status: MediaOperationStatus.Rendering,
        processedUnits: 1,
        totalUnits: 3,
      } as never);

      expect(operations.reportProgress).toHaveBeenCalledWith(
        claimedByA.id,
        'claim-1',
        expect.objectContaining({ progress: 33.33, processedUnits: 1, totalUnits: 3 }),
      );
    });

    it('refuses worker-selected paths as Studio export checkpoint artifacts', async () => {
      await expect(
        sut.completeCheckpoint(SESSION_A, claimedByA.id, 0, {
          claimToken: 'claim-1',
          chunkKey: 'k',
          outputPath: '/library/another-owner/original.mov',
          outputChecksum: 'ab'.repeat(32),
          sizeInBytes: '42',
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(operations.completeCheckpoint).not.toHaveBeenCalled();
    });

    it('passes checkpoints through under the claim token only', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({
        ...claimedByA,
        kind: MediaOperationKind.StudioPreview,
      } as never);
      await sut.planCheckpoint(SESSION_A, claimedByA.id, {
        claimToken: 'claim-1',
        sequence: 0,
        chunkKey: 'k',
        inputDigest: 'i',
        historyDigest: 'h',
        configDigest: 'c',
        seed: null,
        timebase: '30000/1001',
        startTicks: '0',
        endTicks: '1000',
      } as never);
      expect(operations.upsertCheckpoint).toHaveBeenCalledWith(
        claimedByA.id,
        'claim-1',
        expect.objectContaining({ sequence: 0, chunkKey: 'k', prerollTicks: '0', requiresSequentialContext: false }),
      );

      vi.mocked(workers.getClaimed).mockResolvedValue({
        ...claimedByA,
        kind: MediaOperationKind.StudioPreview,
      } as never);
      await sut.completeCheckpoint(SESSION_A, claimedByA.id, 0, {
        claimToken: 'claim-1',
        chunkKey: 'k',
        outputPath: '/render/chunk-0.mkv',
        outputChecksum: 'abcd',
        sizeInBytes: '42',
      } as never);
      expect(operations.completeCheckpoint).toHaveBeenCalledWith(
        claimedByA.id,
        'claim-1',
        expect.objectContaining({
          sequence: 0,
          chunkKey: 'k',
          outputChecksum: Buffer.from('abcd', 'hex'),
          sizeInBytes: 42,
        }),
      );
    });

    it('plans a Studio export only on the output grid its snapshot declared (FL-93)', async () => {
      const exportJob = {
        ...claimedByA,
        kind: MediaOperationKind.StudioExport,
        claimExpiresAt: new Date(Date.now() + 600_000),
        snapshot: {
          ...(studioOperationStub().snapshot as object),
          kind: 'studio-export',
          timing: { timeBase: '1001/30000' },
        },
      };
      vi.mocked(workers.getClaimed).mockResolvedValue(exportJob as never);
      studioResources.resolveProjectResources.mockResolvedValue({ manifest: studioManifestStub(), refused: [] });
      const sources = studioManifestStub()
        .entries.map(({ key, kind, id, ownerId, sourceAccess, checksum }) => ({
          key,
          kind,
          id,
          ownerId: ownerId ?? null,
          sourceAccess,
          checksum,
        }))
        // eslint-disable-next-line unicorn/prefer-simple-sort-comparator -- Canonical digest order must not depend on locale.
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const digest = createHash('sha256')
        .update(JSON.stringify({ revisionId: exportJob.revisionId, sources }))
        .digest('hex');
      const plan = (timebase: string) =>
        ({
          claimToken: 'claim-1',
          sequence: 0,
          chunkKey: 'k',
          inputDigest: digest,
          historyDigest: 'h',
          configDigest: 'c',
          seed: null,
          timebase,
          startTicks: '0',
          endTicks: '300',
        }) as never;

      const legacySources = studioManifestStub()
        .entries.map(({ key, id, checksum }) => ({ key, id, checksum }))
        // eslint-disable-next-line unicorn/prefer-simple-sort-comparator -- Historical digest order must not depend on locale.
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const legacyDigest = createHash('sha256')
        .update(JSON.stringify({ revisionId: exportJob.revisionId, sources: legacySources }))
        .digest('hex');
      await expect(
        sut.planCheckpoint(SESSION_A, claimedByA.id, {
          ...(plan('1001/30000') as Record<string, unknown>),
          inputDigest: legacyDigest,
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.planCheckpoint(SESSION_A, claimedByA.id, plan('1/1000'))).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(sut.planCheckpoint(SESSION_A, claimedByA.id, plan('30000/1001'))).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(operations.upsertCheckpoint).not.toHaveBeenCalled();

      // An unreduced spelling of the same grid is the same grid.
      await sut.planCheckpoint(SESSION_A, claimedByA.id, plan('2002/60000'));
      expect(operations.upsertCheckpoint).toHaveBeenCalledOnce();
    });

    describe('server-validated chunk reuse (FL-104)', () => {
      // Other render kinds retain the multi-chunk protocol. Exports use the verified artifact tests below.
      beforeEach(() => {
        vi.mocked(workers.getClaimed).mockResolvedValue({
          ...claimedByA,
          kind: MediaOperationKind.StudioPreview,
        } as never);
      });
      const chunk = (sequence: number, overrides: Record<string, unknown> = {}) => ({
        id: `chunk-${sequence}`,
        operationId: claimedByA.id,
        sequence,
        state: MediaOperationCheckpointState.Complete,
        chunkKey: `k${sequence}`,
        inputDigest: 'i',
        historyDigest: 'h',
        configDigest: 'c',
        seed: null,
        timebase: '30000/1001',
        startTicks: String(sequence * 1000),
        endTicks: String((sequence + 1) * 1000),
        prerollTicks: '0',
        requiresSequentialContext: false,
        outputPath: `/render/chunk-${sequence}.mkv`,
        ...overrides,
      });
      const plan = (sequence: number, overrides: Record<string, unknown> = {}) =>
        ({
          claimToken: 'claim-1',
          sequence,
          chunkKey: `k${sequence}`,
          inputDigest: 'i',
          historyDigest: 'h',
          configDigest: 'c',
          seed: null,
          timebase: '30000/1001',
          startTicks: String(sequence * 1000),
          endTicks: String((sequence + 1) * 1000),
          ...overrides,
        }) as never;

      it('keeps a finished chunk only when every digest, the timebase and the range match', async () => {
        vi.mocked(operations.getCheckpoints).mockResolvedValue([chunk(0), chunk(1)] as never);

        await expect(sut.planCheckpoint(SESSION_A, claimedByA.id, plan(0))).resolves.toEqual({
          accepted: true,
          refusal: null,
        });
        expect(operations.upsertCheckpoint).not.toHaveBeenCalled();

        // A changed effect history is re-rendered, and everything after it loses its reuse.
        await sut.planCheckpoint(SESSION_A, claimedByA.id, plan(0, { historyDigest: 'h2' }));
        expect(operations.upsertCheckpoint).toHaveBeenCalledTimes(1);
        expect(operations.invalidateCheckpointsFrom).toHaveBeenCalledWith(claimedByA.id, 'claim-1', 1);
      });

      it('refuses the plan when the claim no longer holds the job while invalidating', async () => {
        vi.mocked(operations.getCheckpoints).mockResolvedValue([chunk(0), chunk(1)] as never);
        vi.mocked(operations.invalidateCheckpointsFrom).mockResolvedValueOnce(false);

        await expect(sut.planCheckpoint(SESSION_A, claimedByA.id, plan(0, { historyDigest: 'h2' }))).resolves.toEqual({
          accepted: false,
          refusal: null,
        });
        expect(operations.invalidateCheckpointsFrom).toHaveBeenCalledWith(claimedByA.id, 'claim-1', 1);
      });

      it('restarts at the first chunk of a run whose state flows into the re-rendered one', async () => {
        vi.mocked(operations.getCheckpoints).mockResolvedValue([
          chunk(0),
          chunk(1, { requiresSequentialContext: true }),
          chunk(2, { requiresSequentialContext: true }),
          chunk(3),
        ] as never);

        await sut.planCheckpoint(SESSION_A, claimedByA.id, plan(3, { seed: '7' }));

        expect(operations.invalidateCheckpointsFrom).toHaveBeenCalledWith(claimedByA.id, 'claim-1', 1);
        // The re-planned chunk is pending again, not invalid.
        expect(operations.upsertCheckpoint).toHaveBeenLastCalledWith(
          claimedByA.id,
          'claim-1',
          expect.objectContaining({ sequence: 3, seed: '7' }),
        );
      });

      it('refuses validation while a chunk is invalid or unfinished', async () => {
        vi.mocked(operations.getCheckpoints).mockResolvedValue([
          chunk(0),
          chunk(1, { state: MediaOperationCheckpointState.Invalid }),
        ] as never);
        await expect(
          sut.beginValidation(SESSION_A, claimedByA.id, { claimToken: 'claim-1', resultAssetId: null } as never),
        ).resolves.toEqual({ accepted: false, refusal: null });
        expect(operations.beginValidation).not.toHaveBeenCalled();
      });
    });

    it('only acknowledges a cancel on a job that is cancelling and held by this worker', async () => {
      expect(
        await sut.acknowledgeCancel(SESSION_A, claimedByA.id, { claimToken: 'claim-1', released: true } as never),
      ).toEqual({
        accepted: false,
        refusal: null,
      });
      expect(operations.acknowledgeCancel).not.toHaveBeenCalled();

      // Still only for worker A and its token: the repository answers nothing to anybody else.
      const cancelling = operationStub({
        ...claimedByA,
        status: MediaOperationStatus.Cancelling,
        cancelRequestedAt: new Date(),
      });
      vi.mocked(workers.getClaimed).mockImplementation((id, workerId, claimToken) =>
        Promise.resolve(
          id === claimedByA.id && workerId === workerA.id && claimToken === 'claim-1'
            ? (cancelling as never)
            : undefined,
        ),
      );
      expect(
        await sut.acknowledgeCancel(SESSION_A, claimedByA.id, { claimToken: 'claim-1', released: true } as never),
      ).toEqual({
        accepted: true,
        refusal: null,
      });
      expect(operations.acknowledgeCancel).toHaveBeenCalledWith(claimedByA.id, 'claim-1', { released: true });

      await expect(
        sut.acknowledgeCancel(SESSION_B, claimedByA.id, { claimToken: 'claim-1', released: true } as never),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('Studio preview streams (FL-96)', () => {
    const stream = operationStub({
      kind: MediaOperationKind.StudioPreviewStream,
      status: MediaOperationStatus.Rendering,
      claimToken: 'claim-1',
      claimedBy: workerA.id,
    });

    beforeEach(() => {
      vi.mocked(workers.getClaimed).mockImplementation((id, workerId, claimToken) =>
        Promise.resolve(
          id === stream.id && workerId === workerA.id && claimToken === 'claim-1' ? (stream as never) : undefined,
        ),
      );
    });

    it('hands the claimed session to the stream service for signalling and offers', async () => {
      await sut.streamSignal(SESSION_A, stream.id, { claimToken: 'claim-1' });
      expect(studioStreams.workerSignal).toHaveBeenCalledWith(stream);

      const offer = { claimToken: 'claim-1', negotiation: 0, sdp: 'v=0' };
      await expect(sut.streamOffer(SESSION_A, stream.id, offer)).resolves.toEqual({ accepted: true, refusal: null });
      expect(studioStreams.workerOffer).toHaveBeenCalledWith(stream, offer);
    });

    it('refuses another worker, or a stale claim token', async () => {
      await expect(sut.streamSignal(SESSION_B, stream.id, { claimToken: 'claim-1' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(
        sut.streamOffer(SESSION_A, stream.id, { claimToken: 'claim-2', negotiation: 0, sdp: 'v=0' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(studioStreams.workerSignal).not.toHaveBeenCalled();
      expect(studioStreams.workerOffer).not.toHaveBeenCalled();
    });
  });

  describe('readInput', () => {
    const claimedByA = operationStub({
      status: MediaOperationStatus.Rendering,
      claimToken: 'claim-1',
      claimedBy: workerA.id,
    });
    const asset = {
      id: claimedByA.assetId,
      ownerId: OWNER_A,
      originalPath: '/library/owner-a/summer.mov',
      deletedAt: null,
    };
    const grantFor = (operation: MediaOperation, session: RenderWorkerSession, claimToken = 'claim-1') =>
      signInputGrant(
        {
          operationId: operation.id,
          inputId: 'source',
          resourceId: operation.assetId!,
          token: null,
          expiresAt: Date.now() + 60_000,
        },
        { claimToken, sessionTokenHash: session.token },
      );

    beforeEach(() => {
      vi.mocked(workers.getClaimedByWorker).mockImplementation((id, workerId) =>
        Promise.resolve(id === claimedByA.id && workerId === workerA.id ? (claimedByA as never) : undefined),
      );
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([claimedByA.assetId!]));
      mocks.asset.getById.mockResolvedValue(asset as never);
    });

    it('serves the input to the claiming worker under a grant minted for its claim and session', async () => {
      const file = await sut.readInput(SESSION_A, claimedByA.id, grantFor(claimedByA, sessionA));

      expect(file.path).toBe(asset.originalPath);
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(OWNER_A, new Set([claimedByA.assetId]), true);
    });

    it('refuses another worker using a grant minted for the claiming worker: cross-worker', async () => {
      await expect(sut.readInput(SESSION_B, claimedByA.id, grantFor(claimedByA, sessionA))).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.asset.getById).not.toHaveBeenCalled();
    });

    it('refuses a grant for one operation replayed against another the same worker holds', async () => {
      const otherOp = operationStub({
        id: '0195e2a0-0000-7000-8000-000000000009',
        ownerId: OWNER_B,
        assetId: '22222222-2222-4222-8222-222222222222',
        status: MediaOperationStatus.Rendering,
        claimToken: 'claim-9',
        claimedBy: workerA.id,
      });
      vi.mocked(workers.getClaimedByWorker).mockImplementation((id) =>
        Promise.resolve(
          id === otherOp.id ? (otherOp as never) : id === claimedByA.id ? (claimedByA as never) : undefined,
        ),
      );

      // A grant minted for owner A's job, presented on owner B's job. Cross-user through the worker.
      await expect(sut.readInput(SESSION_A, otherOp.id, grantFor(claimedByA, sessionA))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.asset.getById).not.toHaveBeenCalled();
    });

    it('refuses a grant once the claim has been reissued', async () => {
      await expect(
        sut.readInput(SESSION_A, claimedByA.id, grantFor(claimedByA, sessionA, 'claim-from-a-previous-attempt')),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses an input the owner can no longer read, even with a valid unexpired grant', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());

      await expect(sut.readInput(SESSION_A, claimedByA.id, grantFor(claimedByA, sessionA))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.asset.getById).not.toHaveBeenCalled();
    });

    it('refuses an asset that turns out to belong to another account: cross-user', async () => {
      mocks.asset.getById.mockResolvedValue({ ...asset, ownerId: OWNER_B } as never);

      await expect(sut.readInput(SESSION_A, claimedByA.id, grantFor(claimedByA, sessionA))).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('refuses a grant for an asset the manifest does not list, even if the owner owns it', async () => {
      const grant = signInputGrant(
        {
          operationId: claimedByA.id,
          inputId: 'source',
          resourceId: '33333333-3333-4333-8333-333333333333',
          token: null,
          expiresAt: Date.now() + 60_000,
        },
        { claimToken: 'claim-1', sessionTokenHash: sessionA.token },
      );

      await expect(sut.readInput(SESSION_A, claimedByA.id, grant)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses an operation this worker never claimed', async () => {
      const foreign = operationStub({
        id: '0195e2a0-0000-7000-8000-000000000077',
        claimedBy: workerB.id,
        claimToken: 'x',
      });

      await expect(sut.readInput(SESSION_A, foreign.id, grantFor(foreign, sessionA, 'x'))).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    describe('Studio inputs', () => {
      const studioClaimed = studioOperationStub({
        status: MediaOperationStatus.Rendering,
        claimToken: 'claim-1',
        claimedBy: workerA.id,
      });
      const studioGrant = (input: { inputId: string; resourceId: string; token: string }, claimToken = 'claim-1') =>
        signInputGrant(
          { operationId: studioClaimed.id, ...input, expiresAt: Date.now() + 60_000 },
          { claimToken, sessionTokenHash: sessionA.token },
        );
      const verified = (grant: Record<string, unknown>, path: string) => ({
        valid: true,
        grant: {
          v: 1,
          scope: 'render',
          projectId: 'project-1',
          revision: 7,
          userId: OWNER_A,
          workerId: workerA.id,
          manifest: 'digest-1',
          checksum: null,
          ownerId: null,
          ...grant,
        },
        path,
      });

      beforeEach(() => {
        vi.mocked(workers.getClaimedByWorker).mockImplementation((id, workerId) =>
          Promise.resolve(id === studioClaimed.id && workerId === workerA.id ? (studioClaimed as never) : undefined),
        );
        studioResources.resolveProjectResources.mockResolvedValue({ manifest: studioManifestStub(), refused: [] });
      });

      it('serves a library source only after FL-90 re-verifies the grant as the owner for this worker', async () => {
        studioResources.verifyReadGrant.mockResolvedValue(
          verified(
            { kind: StudioResourceKind.LibraryAsset, id: 'clip-1', key: 'library-asset:clip-1' },
            '/library/owner-a/clip-1.mov',
          ),
        );

        const file = await sut.readInput(
          SESSION_A,
          studioClaimed.id,
          studioGrant({ inputId: 'library-asset:clip-1', resourceId: 'clip-1', token: 'fl90-clip-1' }),
        );

        expect(file.path).toBe('/library/owner-a/clip-1.mov');
        expect(studioResources.verifyReadGrant).toHaveBeenCalledWith('fl90-clip-1', {
          workerId: workerA.id,
          auth: expect.objectContaining({
            user: expect.objectContaining({ id: OWNER_A }),
            session: { id: sessionA.id, hasElevatedPermission: true },
          }),
          backgroundRunner: true,
          // answered before the worker's download gives up after five minutes
          waitMs: 240_000,
        });
        // the project's other external files are not read for this one
        expect(studioResources.resolveProjectResources.mock.calls.at(-1)![1].contentChecksums).toBeUndefined();
        expect(mocks.asset.getById).not.toHaveBeenCalled();
      });

      it('asks the worker to come back while the file of an external item is being read (FL-2511)', async () => {
        studioResources.verifyReadGrant.mockRejectedValue(new StudioSourcesNotReadyError());
        await expect(
          sut.readInput(
            SESSION_A,
            studioClaimed.id,
            studioGrant({ inputId: 'library-asset:clip-1', resourceId: 'clip-1', token: 'fl90-clip-1' }),
          ),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
      });

      it('stops serving a source Locked away from the worker since its claim (FL-2197)', async () => {
        studioResources.verifyReadGrant.mockResolvedValue(
          verified(
            { kind: StudioResourceKind.LibraryAsset, id: 'clip-1', key: 'library-asset:clip-1' },
            '/library/owner-a/clip-1.mov',
          ),
        );
        const read = () =>
          sut.readInput(
            SESSION_A,
            studioClaimed.id,
            studioGrant({ inputId: 'library-asset:clip-1', resourceId: 'clip-1', token: 'fl90-clip-1' }),
          );
        await expect(read()).resolves.toMatchObject({ path: '/library/owner-a/clip-1.mov' });

        vi.mocked(workers.isLockedFromWorker).mockResolvedValue(true);
        await expect(read()).rejects.toBeInstanceOf(NotFoundException);
      });

      it('re-verifies the grant with the source admission the operation keeps', async () => {
        const sourceEpochs = [{ assetId: 'clip-1', ownerId: OWNER_A, epoch: '0' }];
        vi.mocked(workers.getClaimedByWorker).mockResolvedValue({
          ...studioClaimed,
          snapshot: { ...studioClaimed.snapshot, sourceEpochs },
        } as never);
        studioResources.verifyReadGrant.mockResolvedValue(
          verified(
            { kind: StudioResourceKind.LibraryAsset, id: 'clip-1', key: 'library-asset:clip-1' },
            '/library/owner-a/clip-1.mov',
          ),
        );
        await sut.readInput(
          SESSION_A,
          studioClaimed.id,
          studioGrant({ inputId: 'library-asset:clip-1', resourceId: 'clip-1', token: 'fl90-clip-1' }),
        );
        expect(studioResources.verifyReadGrant).toHaveBeenCalledWith(
          'fl90-clip-1',
          expect.objectContaining({ sourceEpochs }),
        );
      });

      it('refuses a valid Studio grant issued for another project revision', async () => {
        studioResources.verifyReadGrant.mockResolvedValue(
          verified(
            { kind: StudioResourceKind.LibraryAsset, id: 'clip-1', key: 'library-asset:clip-1', revision: 8 },
            '/library/owner-a/clip-1.mov',
          ),
        );
        await expect(
          sut.readInput(
            SESSION_A,
            studioClaimed.id,
            studioGrant({ inputId: 'library-asset:clip-1', resourceId: 'clip-1', token: 'other-revision-grant' }),
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });

      it.each(['unlisted', 'unavailable'] as const)(
        'refuses an otherwise valid direct file grant when the operation manifest is %s',
        async (reason) => {
          studioResources.verifyReadGrant.mockResolvedValue(
            verified(
              { kind: StudioResourceKind.LibraryAsset, id: 'clip-1', key: 'library-asset:clip-1' },
              '/library/owner-a/clip-1.mov',
            ),
          );
          studioResources.resolveProjectResources.mockResolvedValue({
            manifest: studioManifestStub({ complete: reason !== 'unavailable', entries: [] }),
            refused: [],
          });
          await expect(
            sut.readInput(
              SESSION_A,
              studioClaimed.id,
              studioGrant({ inputId: 'library-asset:clip-1', resourceId: 'clip-1', token: 'old-source-grant' }),
            ),
          ).rejects.toBeInstanceOf(NotFoundException);
        },
      );

      it('serves one file of a font family by its own input id, and no file the manifest does not list', async () => {
        const manifest = studioManifestStub();
        const font = manifest.entries.find((entry) => entry.key === 'font:inter')!;
        font.files = [
          {
            file: 'inter-latin-400-normal.ttf',
            weight: 400,
            style: 'normal',
            subset: 'latin',
            format: 'ttf',
            checksum: 'sum-font',
            path: '/deployment/fonts/inter.ttf',
          },
          {
            file: 'inter-latin-700-italic.ttf',
            weight: 700,
            style: 'italic',
            subset: 'latin',
            format: 'ttf',
            checksum: 'sum-bold-italic',
            path: '/deployment/fonts/inter-700-italic.ttf',
          },
        ];
        studioResources.resolveProjectResources.mockResolvedValue({ manifest, refused: [] });
        const inputId = 'font:inter#inter-latin-700-italic.ttf';
        studioResources.verifyReadGrant.mockResolvedValue(
          verified({ kind: StudioResourceKind.Font, id: 'inter', key: inputId, checksum: 'sum-bold-italic' }, ''),
        );

        const file = await sut.readInput(
          SESSION_A,
          studioClaimed.id,
          studioGrant({ inputId, resourceId: 'inter', token: 'fl90-font-file' }),
        );
        expect(file.path).toBe('/deployment/fonts/inter-700-italic.ttf');

        for (const unlisted of [
          'font:inter#../../package.json',
          'font:inter#inter-latin-900-normal.ttf',
          'font:inter#',
        ]) {
          studioResources.verifyReadGrant.mockResolvedValue(
            verified({ kind: StudioResourceKind.Font, id: 'inter', key: unlisted, checksum: null }, ''),
          );
          await expect(
            sut.readInput(
              SESSION_A,
              studioClaimed.id,
              studioGrant({ inputId: unlisted, resourceId: 'inter', token: 'fl90-font-file' }),
            ),
          ).rejects.toBeInstanceOf(NotFoundException);
        }
      });

      it('resolves a deployment file from a fresh manifest when FL-90 reports it by reference only', async () => {
        studioResources.verifyReadGrant.mockResolvedValue(
          verified({ kind: StudioResourceKind.Font, id: 'inter', key: 'font:inter', checksum: 'sum-font' }, ''),
        );

        const file = await sut.readInput(
          SESSION_A,
          studioClaimed.id,
          studioGrant({ inputId: 'font:inter', resourceId: 'inter', token: 'fl90-font' }),
        );

        expect(file.path).toBe('/deployment/fonts/inter.ttf');
        expect(studioResources.resolveProjectResources).toHaveBeenCalledTimes(1);
      });

      it('refuses a source the owner lost since the claim, even under a valid unexpired grant', async () => {
        studioResources.verifyReadGrant.mockResolvedValue({ valid: false, reason: 'no-access', detail: 'Relocked.' });

        await expect(
          sut.readInput(
            SESSION_A,
            studioClaimed.id,
            studioGrant({ inputId: 'library-asset:clip-1', resourceId: 'clip-1', token: 'fl90-clip-1' }),
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });

      it('refuses an FL-90 grant that names a different resource than the operation grant wraps', async () => {
        studioResources.verifyReadGrant.mockResolvedValue(
          verified(
            { kind: StudioResourceKind.LibraryAsset, id: 'clip-2', key: 'library-asset:clip-2' },
            '/library/owner-a/clip-2.mov',
          ),
        );

        await expect(
          sut.readInput(
            SESSION_A,
            studioClaimed.id,
            studioGrant({ inputId: 'library-asset:clip-1', resourceId: 'clip-1', token: 'fl90-clip-2' }),
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });

      it('refuses a preview-scope grant on the input route', async () => {
        studioResources.verifyReadGrant.mockResolvedValue(
          verified({ scope: 'preview', kind: StudioResourceKind.RemotePreviewFrame, id: 'digest-1', key: 'x' }, ''),
        );

        await expect(
          sut.readInput(
            SESSION_A,
            studioClaimed.id,
            studioGrant({ inputId: 'x', resourceId: 'digest-1', token: 'fl90-preview' }),
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });

      it('never calls FL-90 for another worker presenting the claiming worker’s grant', async () => {
        await expect(
          sut.readInput(
            SESSION_B,
            studioClaimed.id,
            studioGrant({ inputId: 'library-asset:clip-1', resourceId: 'clip-1', token: 'fl90-clip-1' }),
          ),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(studioResources.verifyReadGrant).not.toHaveBeenCalled();
      });
    });
  });

  describe('revoke', () => {
    it('revokes the worker, its sessions and audits the actor', async () => {
      vi.mocked(workers.revokeWorker).mockResolvedValue(workerStub({ status: RenderWorkerStatus.Revoked }));

      await sut.revoke(authStub.admin, workerA.id);

      expect(workers.revokeWorker).toHaveBeenCalledWith(workerA.id);
      expect(workers.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ event: RenderWorkerAuditEvent.Revoked, actorId: authStub.admin.user.id }),
      );
    });

    it('answers not found for an unknown worker', async () => {
      vi.mocked(workers.getWorker).mockResolvedValue(undefined);

      await expect(sut.revoke(authStub.admin, workerA.id)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('limits', () => {
    it('writes the instance default when no user is named and audits it', async () => {
      vi.mocked(workers.upsertLimit).mockImplementation((subject, userId, limit) =>
        Promise.resolve({ subject, userId, ...limit, updatedAt: new Date() } as never),
      );

      const result = await sut.updateLimits(authStub.admin, {
        maxConcurrentOperations: 3,
        maxWallClockMs: null,
        maxOutputBytes: '100',
      } as never);

      expect(workers.upsertLimit).toHaveBeenCalledWith('instance', null, {
        maxConcurrentOperations: 3,
        maxWallClockMs: null,
        maxOutputBytes: '100',
      });
      expect(result.subject).toBe('instance');
    });

    it('keys a per-account ceiling by the user id', async () => {
      vi.mocked(workers.upsertLimit).mockImplementation((subject, userId, limit) =>
        Promise.resolve({ subject, userId, ...limit, updatedAt: new Date() } as never),
      );

      await sut.updateLimits(authStub.admin, {
        userId: authStub.user1.user.id,
        maxConcurrentOperations: 1,
        maxWallClockMs: null,
        maxOutputBytes: null,
      } as never);

      expect(workers.upsertLimit).toHaveBeenCalledWith(
        authStub.user1.user.id,
        authStub.user1.user.id,
        expect.anything(),
      );
    });
  });

  describe('Studio preview frames (FL-96)', () => {
    const rendering = operationStub({
      kind: MediaOperationKind.StudioPreview,
      status: MediaOperationStatus.Validating,
      claimToken: 'claim-1',
      claimedBy: workerA.id,
      snapshot: { previewFrameId: 'frame-1' },
    });
    const output = {
      path: '/data/exports/owner/studio-previews/frame-1/frame.png',
      checksum: 'b'.repeat(64),
      sizeInBytes: '2048',
      contentType: 'image/png',
    };

    beforeEach(() => {
      vi.mocked(workers.getClaimed).mockImplementation((id, workerId, claimToken) =>
        Promise.resolve(
          id === rendering.id && workerId === workerA.id && claimToken === 'claim-1' ? (rendering as never) : undefined,
        ),
      );
    });

    it('publishes the frame before completing the render', async () => {
      const publication = Promise.withResolvers<{ published: boolean }>();
      studioPreviews.onRenderCompleted.mockReturnValueOnce(publication.promise);
      const completion = sut.complete(SESSION_A, rendering.id, {
        claimToken: 'claim-1',
        resultAssetId: null,
        output,
      } as never);

      try {
        await vi.waitFor(() => expect(studioPreviews.onRenderCompleted).toHaveBeenCalled());
        expect(operations.complete).not.toHaveBeenCalled();
      } finally {
        publication.resolve({ published: true });
      }
      expect(await completion).toEqual({ accepted: true, refusal: null });
      expect(studioPreviews.onRenderCompleted).toHaveBeenCalledWith(
        expect.objectContaining({ id: rendering.id }),
        output,
      );
      expect(operations.complete).toHaveBeenCalledWith(rendering.id, 'claim-1', { resultAssetId: null });
    });

    it('completes a render whose frame was superseded meanwhile, without publishing it', async () => {
      studioPreviews.onRenderCompleted.mockResolvedValue({ published: false });
      const result = await sut.complete(SESSION_A, rendering.id, {
        claimToken: 'claim-1',
        resultAssetId: null,
        output,
      } as never);
      expect(result).toEqual({ accepted: true, refusal: null });
    });

    it.each([MediaOperationStatus.Rendering, MediaOperationStatus.Cancelling])(
      'never publishes a frame from a %s render',
      async (status) => {
        vi.mocked(workers.getClaimed).mockResolvedValueOnce({ ...rendering, status } as never);
        const result = await sut.complete(SESSION_A, rendering.id, {
          claimToken: 'claim-1',
          resultAssetId: null,
          output,
        } as never);
        expect(result).toEqual({ accepted: false, refusal: null });
        expect(studioPreviews.onRenderCompleted).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();
      },
    );

    it('refuses a worker-named result and a completion without a frame', async () => {
      await expect(
        sut.complete(SESSION_A, rendering.id, {
          claimToken: 'claim-1',
          resultAssetId: '00000000-0000-4000-8000-000000000001',
          output,
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.complete(SESSION_A, rendering.id, { claimToken: 'claim-1', resultAssetId: null } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it('marks the frame failed only once the render failed for good', async () => {
      vi.mocked(operations.fail).mockResolvedValueOnce('retrying');
      await sut.fail(SESSION_A, rendering.id, { claimToken: 'claim-1', error: 'lost', errorCode: 'gpu' } as never);
      expect(studioPreviews.onRenderFailed).not.toHaveBeenCalled();

      vi.mocked(operations.fail).mockResolvedValueOnce('failed');
      await sut.fail(SESSION_A, rendering.id, { claimToken: 'claim-1', error: 'lost', errorCode: 'gpu' } as never);
      expect(studioPreviews.onRenderFailed).toHaveBeenCalledWith(expect.objectContaining({ id: rendering.id }), 'gpu');
    });
  });

  describe('Studio export results (FL-106)', () => {
    const validating = studioOperationStub({
      settings: { format: 'mp4-hevc-main10' },
      claimExpiresAt: new Date(Date.now() + 600_000),
      status: MediaOperationStatus.Validating,
      claimToken: 'claim-1',
      claimedBy: workerA.id,
    });
    const output = {
      path: '/data/exports/owner/studio-exports/staging/op/out.mp4',
      checksum: 'a'.repeat(64),
      sizeInBytes: '1024',
      contentType: 'video/mp4',
    };

    let folder: string;
    const bytes = Buffer.from('actual server artifact bytes');
    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), 'worker-artifact-'));
      output.path = join(folder, `${randomUUID()}.artifact`);
      output.checksum = createHash('sha256').update(bytes).digest('hex');
      output.sizeInBytes = String(bytes.length);
      await writeFile(output.path, bytes);
      studioExports.stagingFolder.mockReturnValue(folder);
      studioResources.resolveProjectResources.mockResolvedValue({ manifest: studioManifestStub(), refused: [] });
      const sources = studioManifestStub()
        .entries.map(({ key, kind, id, ownerId, sourceAccess, checksum }) => ({
          key,
          kind,
          id,
          ownerId: ownerId ?? null,
          sourceAccess,
          checksum,
        }))
        // eslint-disable-next-line unicorn/prefer-simple-sort-comparator -- Canonical digest order must not depend on locale.
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const inputDigest = createHash('sha256')
        .update(JSON.stringify({ revisionId: validating.revisionId, sources }))
        .digest('hex');
      vi.mocked(operations.getCheckpoints).mockResolvedValue([
        {
          inputDigest,
          sequence: 0,
          state: MediaOperationCheckpointState.Complete,
          chunkKey: 'whole',
          outputPath: output.path,
          outputChecksum: Buffer.from(output.checksum, 'hex'),
          sizeInBytes: output.sizeInBytes,
        },
      ] as never);

      vi.mocked(workers.getClaimed).mockImplementation((id, workerId, claimToken) =>
        Promise.resolve(
          id === validating.id && workerId === workerA.id && claimToken === 'claim-1'
            ? (validating as never)
            : undefined,
        ),
      );
    });

    afterEach(async () => {
      await rm(folder, { recursive: true, force: true });
    });

    it('refuses a worker-supplied result asset: only publication adopts one', async () => {
      await expect(
        sut.complete(SESSION_A, validating.id, {
          claimToken: 'claim-1',
          resultAssetId: '00000000-0000-4000-8000-000000000001',
          output,
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(studioExports.onRenderCompleted).not.toHaveBeenCalled();
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it('refuses a completion without the file it produced', async () => {
      await expect(
        sut.complete(SESSION_A, validating.id, { claimToken: 'claim-1', resultAssetId: null } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it.each([
      ['sdr-jpeg', 'image/jpeg'],
      ['hdr-jpeg', 'image/jpeg'],
      ['hdr-heic', 'image/heic'],
    ])('binds %s completion to its server-verified artifact and canonical MIME', async (format, contentType) => {
      vi.mocked(workers.getClaimed).mockResolvedValue({ ...validating, settings: { format } } as never);
      const result = await sut.complete(SESSION_A, validating.id, {
        claimToken: 'claim-1',
        artifactSequence: 0,
        resultAssetId: null,
      });
      expect(result.accepted).toBe(true);
      expect(studioExports.onRenderCompleted).toHaveBeenCalledWith(
        expect.anything(),
        workerA.id,
        expect.objectContaining({ path: output.path, checksum: output.checksum, contentType }),
        true,
      );
    });

    it('stages the output for publication and completes the render without a result asset', async () => {
      const result = await sut.complete(SESSION_A, validating.id, {
        claimToken: 'claim-1',
        resultAssetId: null,
        artifactSequence: 0,
      } as never);

      expect(result).toEqual({ accepted: true, refusal: null });
      expect(studioExports.onRenderCompleted).toHaveBeenCalledWith(
        expect.objectContaining({ id: validating.id }),
        workerA.id,
        expect.objectContaining({ path: output.path, checksum: output.checksum, remoteRef: null }),
        true,
      );
      expect(operations.complete).toHaveBeenCalledWith(
        validating.id,
        'claim-1',
        { resultAssetId: null },
        undefined,
        true,
      );
    });

    it('does not complete the render when its version is no longer waiting for it', async () => {
      studioExports.onRenderCompleted.mockResolvedValue({ accepted: false });

      const result = await sut.complete(SESSION_A, validating.id, {
        claimToken: 'claim-1',
        resultAssetId: null,
        artifactSequence: 0,
      } as never);

      expect(result).toEqual({ accepted: false, refusal: null });
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it('uploads actual bytes and binds durable completion to a pending current checkpoint', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({
        ...validating,
        status: MediaOperationStatus.Rendering,
      } as never);
      const checkpoint = (await operations.getCheckpoints(validating.id))[0];
      vi.mocked(operations.getCheckpoints).mockResolvedValue([
        { ...checkpoint, state: MediaOperationCheckpointState.Pending },
      ] as never);
      const install = vi.fn(async (_role, _artifact, check: () => Promise<void>) => {
        await check();
        return true;
      });
      vi.mocked(operations.withExportArtifact).mockImplementation(async (_binding, action) =>
        action(
          {
            ...checkpoint,
            state: MediaOperationCheckpointState.Pending,
            outputPath: null,
            outputChecksum: null,
            sizeInBytes: null,
          } as never,
          install,
        ),
      );
      const result = await sut.uploadArtifact(
        SESSION_A,
        validating.id,
        0,
        'claim-1',
        {
          chunkKey: 'whole',
          checksum: output.checksum,
          sizeInBytes: output.sizeInBytes,
        },
        Readable.from([bytes]),
      );
      expect(result.accepted).toBe(true);
      expect(operations.withExportArtifact).toHaveBeenCalledWith(
        expect.objectContaining({
          operationId: validating.id,
          claimToken: 'claim-1',
          chunkKey: 'whole',
          inputDigest: checkpoint.inputDigest,
        }),
        expect.any(Function),
      );
      expect(install).toHaveBeenCalledWith(
        'media',
        expect.objectContaining({
          outputChecksum: Buffer.from(output.checksum, 'hex'),
          sizeInBytes: bytes.length,
        }),
        expect.any(Function),
      );
      const recorded = install.mock.calls[0][1] as { outputPath: string };
      expect(await readFile(recorded.outputPath)).toEqual(bytes);
      expect(recorded.outputPath).not.toBe(output.path);
      expect(recorded.outputPath).toMatch(/\/[a-f\d-]{36}\.artifact$/);
    });

    it('accepts an identical artifact retry at the exact output ceiling without counting the role twice', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({
        ...validating,
        status: MediaOperationStatus.Rendering,
      } as never);
      vi.mocked(workers.getWorker).mockResolvedValue({ ...workerA, maxOutputBytes: String(bytes.length) } as never);
      const checkpoint = (await operations.getCheckpoints(validating.id))[0];
      const install = vi.fn(async (_role, _artifact, check: () => Promise<void>) => {
        await check();
        return 'duplicate' as const;
      });
      vi.mocked(operations.withExportArtifact).mockImplementation(async (_binding, action) =>
        action(checkpoint, install),
      );
      await expect(
        sut.uploadArtifact(
          SESSION_A,
          validating.id,
          0,
          'claim-1',
          { chunkKey: 'whole', checksum: output.checksum, sizeInBytes: output.sizeInBytes },
          Readable.from([bytes]),
        ),
      ).resolves.toMatchObject({ accepted: true });
      expect(install).toHaveBeenCalledOnce();
      expect(operations.fail).not.toHaveBeenCalled();
      expect(await readFile(output.path)).toEqual(bytes);
      expect(await readdir(folder)).toEqual([output.path.slice(folder.length + 1)]);
    });

    it.each(['checksum', 'size', 'missing-path'] as const)(
      'does not exempt a changed retry %s from the output ceiling',
      async (field) => {
        vi.mocked(workers.getClaimed).mockResolvedValue({
          ...validating,
          status: MediaOperationStatus.Rendering,
        } as never);
        vi.mocked(workers.getWorker).mockResolvedValue({
          ...workerA,
          maxOutputBytes: String(bytes.length - (field === 'missing-path' ? 1 : 0)),
        } as never);
        const checkpoint = (await operations.getCheckpoints(validating.id))[0];
        const install = vi.fn();
        vi.mocked(operations.withExportArtifact).mockImplementation(async (_binding, action) =>
          action({ ...checkpoint, ...(field === 'missing-path' && { outputPath: null }) }, install),
        );
        await expect(
          sut.uploadArtifact(
            SESSION_A,
            validating.id,
            0,
            'claim-1',
            {
              chunkKey: 'whole',
              checksum: field === 'checksum' ? '0'.repeat(64) : output.checksum,
              sizeInBytes: field === 'size' ? String(bytes.length + 1) : output.sizeInBytes,
            },
            Readable.from([bytes]),
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(install).not.toHaveBeenCalled();
        expect(await readFile(output.path)).toEqual(bytes);
        expect(await readdir(folder)).toEqual([output.path.slice(folder.length + 1)]);
      },
    );

    it('lets a replacement active claim read matching verified bytes and refuses the old claim', async () => {
      vi.mocked(workers.getClaimed).mockImplementation((_id, workerId, token) =>
        Promise.resolve(
          workerId === workerB.id && token === 'claim-2'
            ? ({ ...validating, claimedBy: workerB.id, claimToken: token } as never)
            : undefined,
        ),
      );
      await expect(
        sut.readArtifact(SESSION_A, validating.id, 0, 'claim-1', { chunkKey: 'whole' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      const artifact = await sut.readArtifact(SESSION_B, validating.id, 0, 'claim-2', { chunkKey: 'whole' });
      const chunks = await Array.fromAsync(artifact.stream);
      expect(Buffer.concat(chunks)).toEqual(bytes);
      expect(artifact.checksum).toBe(output.checksum);
    });

    it.each(['expired', 'cancelled', 'paused'] as const)(
      'refuses %s claim upload/read/completion',
      async (condition) => {
        vi.mocked(workers.getClaimed).mockResolvedValue({
          ...validating,
          ...(condition === 'expired'
            ? { claimExpiresAt: new Date(0) }
            : condition === 'cancelled'
              ? { cancelRequestedAt: new Date() }
              : { pauseRequestedAt: new Date() }),
        } as never);
        await expect(
          sut.readArtifact(SESSION_A, validating.id, 0, 'claim-1', { chunkKey: 'whole' }),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          sut.uploadArtifact(
            SESSION_A,
            validating.id,
            0,
            'claim-1',
            { chunkKey: 'whole', checksum: output.checksum, sizeInBytes: output.sizeInBytes },
            Readable.from([bytes]),
          ),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          sut.complete(SESSION_A, validating.id, { claimToken: 'claim-1', artifactSequence: 0, resultAssetId: null }),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(studioExports.onRenderCompleted).not.toHaveBeenCalled();
        expect(operations.withExportArtifact).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();
      },
    );

    it('refuses a changed source checksum even if the whole-export chunk key is unchanged', async () => {
      const manifest = studioManifestStub();
      manifest.entries[0].checksum = 'replacement-source';
      studioResources.resolveProjectResources.mockResolvedValue({ manifest, refused: [] });
      await expect(
        sut.readArtifact(SESSION_A, validating.id, 0, 'claim-1', { chunkKey: 'whole' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.complete(SESSION_A, validating.id, { claimToken: 'claim-1', artifactSequence: 0, resultAssetId: null }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(studioExports.onRenderCompleted).not.toHaveBeenCalled();
    });

    it('refuses an artifact that was never bound to the declared mastering profile (FL-107)', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({
        ...validating,
        snapshot: {
          ...validating.snapshot,
          contract: {
            video: {
              minBitDepth: 10,
              transfer: 'smpte2084',
              mastering: { primaries: 'bt2020', maxNits: 1000, minNits: 0.005 },
            },
            audio: null,
          },
        },
      } as never);
      await expect(
        sut.readArtifact(SESSION_A, validating.id, 0, 'claim-1', { chunkKey: 'whole' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.complete(SESSION_A, validating.id, { claimToken: 'claim-1', artifactSequence: 0, resultAssetId: null }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(studioExports.onRenderCompleted).not.toHaveBeenCalled();
    });

    it.each(['missing', 'corrupt'] as const)(
      'refuses %s durable bytes at validation and publication',
      async (failure) => {
        if (failure === 'missing') {
          await rm(output.path);
        } else {
          await writeFile(output.path, Buffer.alloc(bytes.length));
        }
        await expect(
          sut.beginValidation(SESSION_A, validating.id, {
            claimToken: 'claim-1',
            artifactSequence: 0,
            resultAssetId: null,
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          sut.complete(SESSION_A, validating.id, { claimToken: 'claim-1', artifactSequence: 0, resultAssetId: null }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(operations.beginValidation).not.toHaveBeenCalled();
        expect(studioExports.onRenderCompleted).not.toHaveBeenCalled();
      },
    );

    it('revokes every session of a worker whose GPU was lost, until it re-admits (FL-95)', async () => {
      vi.mocked(workers.revokeSessions).mockResolvedValue(2);
      await sut.fail(SESSION_A, validating.id, {
        claimToken: 'claim-1',
        error: 'CUDA device lost',
        errorCode: 'device_lost',
      } as never);

      expect(operations.fail).toHaveBeenCalled();
      expect(workers.revokeSessions).toHaveBeenCalledWith(workerA.id);
      expect(workers.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: workerA.id, event: RenderWorkerAuditEvent.DeviceLost }),
      );
    });

    it('keeps the sessions of a worker whose job failed for another reason', async () => {
      await sut.fail(SESSION_A, validating.id, { claimToken: 'claim-1', error: 'x', errorCode: 'encode' } as never);
      expect(workers.revokeSessions).not.toHaveBeenCalled();
    });

    it('fails the version only once the render failed for good', async () => {
      vi.mocked(operations.fail).mockResolvedValueOnce('retrying');
      await sut.fail(SESSION_A, validating.id, { claimToken: 'claim-1', error: 'gpu lost', errorCode: 'gpu' } as never);
      expect(studioExports.onRenderFailed).not.toHaveBeenCalled();

      vi.mocked(operations.fail).mockResolvedValueOnce('failed');
      await sut.fail(SESSION_A, validating.id, { claimToken: 'claim-1', error: 'gpu lost', errorCode: 'gpu' } as never);
      expect(studioExports.onRenderFailed).toHaveBeenCalledWith(expect.objectContaining({ id: validating.id }), {
        errorCode: 'gpu',
        error: 'gpu lost',
      });
    });

    it('settles the version and the remote obligation when a cancel is acknowledged', async () => {
      vi.mocked(workers.getClaimed).mockResolvedValue({
        ...validating,
        status: MediaOperationStatus.Cancelling,
      } as never);

      await sut.acknowledgeCancel(SESSION_A, validating.id, { claimToken: 'claim-1', released: true } as never);

      expect(studioExports.onRenderCancelAcknowledged).toHaveBeenCalledWith(
        expect.objectContaining({ id: validating.id }),
        workerA.id,
        true,
      );
    });

    it.each([MediaOperationKind.Restoration, MediaOperationKind.RestorationPreview, MediaOperationKind.QuickEdit])(
      'uploads and completes whole-export artifact (sequence 0) for %s',
      async (kind) => {
        const op = operationStub({
          id: randomUUID(),
          kind,
          projectId: null,
          revisionId: null,
          assetId: 'asset-src-1',
          status: MediaOperationStatus.Rendering,
          claimToken: 'claim-1',
          claimedBy: workerA.id,
          claimExpiresAt: new Date(Date.now() + 600_000),
          snapshot: { engineDigest: 'engine-1' },
          settings: { scale: 2 },
        });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-src-1']));
        vi.mocked(workers.getClaimed).mockResolvedValue(op as never);
        const inputDigest = createHash('sha256')
          .update(
            JSON.stringify({
              id: op.id,
              kind: op.kind,
              revisionId: null,
              assetId: 'asset-src-1',
              inputs: [
                {
                  inputId: 'source',
                  kind: 'library-asset',
                  resourceId: 'asset-src-1',
                  checksum: null,
                },
              ],
            }),
          )
          .digest('hex');
        const install = vi.fn(async (_role, _artifact, check: () => Promise<void>) => {
          await check();
          return true;
        });
        vi.mocked(operations.withExportArtifact).mockImplementation(async (_binding, action) =>
          action(
            {
              inputDigest,
              sequence: 0,
              state: MediaOperationCheckpointState.Pending,
              chunkKey: 'chunk-0',
              outputPath: null,
              outputChecksum: null,
              sizeInBytes: null,
            } as never,
            install,
          ),
        );

        const uploadRes = await sut.uploadArtifact(
          SESSION_A,
          op.id,
          0,
          'claim-1',
          { chunkKey: 'chunk-0', checksum: output.checksum, sizeInBytes: output.sizeInBytes },
          Readable.from([bytes]),
        );
        expect(uploadRes.accepted).toBe(true);
        const stagedPath = (install.mock.calls[0][1] as { outputPath: string }).outputPath;

        vi.mocked(workers.getClaimed).mockResolvedValue({ ...op, status: MediaOperationStatus.Validating } as never);
        vi.mocked(operations.getCheckpoints).mockResolvedValue([
          {
            inputDigest,
            sequence: 0,
            state: MediaOperationCheckpointState.Complete,
            chunkKey: 'chunk-0',
            outputPath: stagedPath,
            outputChecksum: Buffer.from(output.checksum, 'hex'),
            sizeInBytes: output.sizeInBytes,
          },
        ] as never);

        const completeRes = await sut.complete(SESSION_A, op.id, {
          claimToken: 'claim-1',
          resultAssetId: null,
          artifactSequence: 0,
        });
        expect(completeRes).toEqual({ accepted: true, refusal: null });
        expect(operations.complete).toHaveBeenLastCalledWith(
          op.id,
          'claim-1',
          {
            resultAssetId: null,
            result: {
              artifactSequence: 0,
              outputPath: stagedPath,
              checksum: output.checksum,
              sizeInBytes: output.sizeInBytes,
            },
          },
          undefined,
          true,
        );
      },
    );

    it("lists only this worker's remote references and refuses to acknowledge another's", async () => {
      studioExports.listRemoteReferences.mockResolvedValue([
        {
          id: 'ref-1',
          operationId: validating.id,
          reason: 'cancel',
          remoteRef: null,
          requestedAt: new Date('2026-09-23T10:00:00.000Z'),
        },
      ]);

      await expect(sut.listRemoteReferences(SESSION_A)).resolves.toEqual([
        {
          id: 'ref-1',
          operationId: validating.id,
          reason: 'cancel',
          remoteRef: null,
          requestedAt: '2026-09-23T10:00:00.000Z',
        },
      ]);
      expect(studioExports.listRemoteReferences).toHaveBeenCalledWith(workerA.id);

      studioExports.acknowledgeRemoteReference.mockResolvedValue(false);
      await expect(sut.acknowledgeRemoteReference(SESSION_B, 'ref-1')).rejects.toBeInstanceOf(NotFoundException);
      expect(studioExports.acknowledgeRemoteReference).toHaveBeenCalledWith('ref-1', workerB.id);
    });
  });

  describe('getCompatibility (FL-71 CC-9)', () => {
    const live = (worker: RenderWorker, session: RenderWorkerSession) =>
      withSyntheticGpuBudget(
        {
          worker: { ...worker, maxConcurrentOperations: 1 },
          session: { ...session, gpuMemoryBytes: '2147483648', codecs: ['webcodecs-avc'], colorPrecision: null },
        },
        { codecs: ['webcodecs-avc'], formats: ['mp4'] },
      );
    beforeEach(() =>
      vi.mocked(workers.getSessionCapabilities).mockResolvedValue({ codecs: ['webcodecs-avc'], formats: ['mp4'] }),
    );

    it('lists the render kinds a qualified worker can take, and the rest as unavailable', async () => {
      (workers as unknown as { listLiveSessions: ReturnType<typeof vi.fn> }).listLiveSessions = vi
        .fn()
        .mockResolvedValue([live(workerA, sessionA)]);

      await expect(sut.getCompatibility()).resolves.toEqual({
        qualified: [MediaOperationKind.StudioExport, MediaOperationKind.Restoration],
        unavailable: [
          MediaOperationKind.StudioPreview,
          MediaOperationKind.StudioPreviewStream,
          MediaOperationKind.RestorationPreview,
          MediaOperationKind.QuickEdit,
        ],
      });
    });

    it.each(['legacy', 'policy', 'expired', 'caps', 'scope'])('does not advertise %s evidence', async (mode) => {
      const value = live(workerA, sessionA);
      switch (mode) {
        case 'legacy': {
          value.session.gpuWorkingBudgetEvidence = null;
          break;
        }
        case 'policy': {
          value.worker.gpuWorkingBudgetApproval = null;
          break;
        }
        case 'expired': {
          value.session.gpuWorkingBudgetEvidence!.validUntil = new Date(Date.now() - 1).toISOString();
          break;
        }
        case 'scope': {
          value.worker.kinds = [];
          break;
        }
        case 'caps': {
          vi.mocked(workers.getSessionCapabilities).mockResolvedValue({ codecs: ['av1'], formats: ['webm'] });
          // No default
          break;
        }
      }
      (workers as unknown as { listLiveSessions: ReturnType<typeof vi.fn> }).listLiveSessions = vi
        .fn()
        .mockResolvedValue([value]);
      expect((await sut.getCompatibility()).qualified).toEqual([]);
    });

    it('does not count a session whose conformance is stale', async () => {
      (workers as unknown as { listLiveSessions: ReturnType<typeof vi.fn> }).listLiveSessions = vi
        .fn()
        .mockResolvedValue([
          live(workerA, { ...sessionA, conformanceReportedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) }),
        ]);

      const { qualified, unavailable } = await sut.getCompatibility();
      expect(qualified).toEqual([]);
      expect(unavailable).toHaveLength(6);
    });
  });
});
