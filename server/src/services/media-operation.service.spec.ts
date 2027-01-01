import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  JobName,
  MediaOperationBulkAction,
  MediaOperationDestination,
  MediaOperationItemStatus,
  MediaOperationKind,
  MediaOperationKindSchema,
  MediaOperationStatus,
  Permission,
} from 'src/enum.js';
import { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { LOCKED_NOTE_MESSAGE } from 'src/services/duplicate.service.js';
import { MediaOperationService, mapOperation, studioWorkOf } from 'src/services/media-operation.service.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, getMocks } from 'test/utils.js';

const operationStub = (overrides: Partial<MediaOperation> = {}): MediaOperation =>
  ({
    id: '0195e2a0-0000-7000-8000-000000000001',
    ownerId: authStub.user1.user.id,
    kind: MediaOperationKind.StudioExport,
    status: MediaOperationStatus.Rendering,
    destination: MediaOperationDestination.Local,
    destinationDetail: null,
    label: 'Summer in the Rockies',
    assetId: null,
    resultAssetId: null,
    retryOfId: null,
    projectId: 'project-1',
    revisionId: 'revision-7',
    snapshot: { engineDigest: 'abc', outputProfile: 'rec709' },
    settings: { resolution: '3840×2160' },
    estimate: { seconds: 300, sizeBytes: '1024' },
    result: null,
    progress: 42,
    processedUnits: '420',
    totalUnits: '1000',
    attempt: 1,
    maxAttempts: 3,
    autoRetries: 0,
    retryAt: null,
    lastAdmissionRefusalReason: null,
    lastAdmissionRefusedAt: null,
    claimToken: 'claim-token',
    claimedBy: 'worker-1',
    claimExpiresAt: new Date('2026-09-22T10:00:00.000Z'),
    heartbeatAt: new Date('2026-09-22T09:59:00.000Z'),
    cancelRequestedAt: null,
    cancelAcknowledgedAt: null,
    pauseRequestedAt: null,
    remoteJobId: null,
    remoteReleasedAt: null,
    error: null,
    errorCode: null,
    startedAt: new Date('2026-09-22T09:50:00.000Z'),
    finishedAt: null,
    dismissedAt: null,
    createdAt: new Date('2026-09-22T09:49:00.000Z'),
    updatedAt: new Date('2026-09-22T09:59:00.000Z'),
    updateId: 'update-id',
    ...overrides,
  }) as unknown as MediaOperation;

describe(MediaOperationService.name, () => {
  let sut: MediaOperationService;
  let mocks: ServiceMocks;
  let repository: MediaOperationRepository;
  let icloud: { queueOperation: ReturnType<typeof vi.fn>; endRun: ReturnType<typeof vi.fn> };
  let jobs: { queue: ReturnType<typeof vi.fn> };
  let preservation: Record<string, ReturnType<typeof vi.fn>>;
  let archiveOperations: { relinkJob: ReturnType<typeof vi.fn> };
  let develop: {
    failAbandonedRenders: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mocks = getMocks();
    icloud = { queueOperation: vi.fn(), endRun: vi.fn() };
    jobs = { queue: vi.fn().mockResolvedValue(undefined) };
    archiveOperations = { relinkJob: vi.fn().mockResolvedValue(true) };
    develop = {
      failAbandonedRenders: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      update: vi.fn().mockResolvedValue(undefined),
    };
    preservation = {
      activeOperation: vi.fn().mockResolvedValue(undefined),
      restrictedPackageIds: vi.fn().mockResolvedValue(new Set()),
      getPackage: vi.fn(),
      getRestore: vi.fn(),
      resetFailedItems: vi.fn().mockResolvedValue(0),
      resetFailedRestoreItems: vi.fn().mockResolvedValue(0),
    };
    repository = {
      create: vi.fn(),
      getForOwner: vi.fn(),
      list: vi.fn(),
      getCheckpoints: vi.fn().mockResolvedValue([]),
      dismiss: vi.fn().mockResolvedValue(true),
      requestCancel: vi.fn(),
      requestPause: vi.fn(),
      resume: vi.fn(),
      getAggregates: vi.fn().mockResolvedValue([]),
      getUnreleasedRemoteOperations: vi.fn().mockResolvedValue([]),
      getBulkByRequestId: vi.fn().mockResolvedValue(undefined),
      getActiveRetry: vi.fn().mockResolvedValue(undefined),
      countLockedAssets: vi.fn().mockResolvedValue(0),
      getLockedAssetIds: vi.fn().mockResolvedValue(new Set()),
    } as unknown as MediaOperationRepository;
    // The race-safe insert (FL-43) goes through `create`; the unique-index answer is covered by the
    // medium spec.
    repository.createRetry = vi.fn().mockImplementation(async (value) => ({
      operation: await repository.create(value),
      created: true,
    }));

    sut = new MediaOperationService(
      mocks.logger as never,
      repository,
      mocks.access as never,
      icloud as never,
      jobs as never,
      preservation as never,
      archiveOperations as never,
      develop as never,
      mocks.accountEvent as never,
    );
  });

  it('exposes only safe Studio export failures and current-attempt render measurements', () => {
    const operation = operationStub({
      kind: MediaOperationKind.StudioExport,
      errorCode: 'studio_export_source_changed',
      error: '/private/media/customer.mov?token=secret',
      result: {
        studioRenderProgress: {
          attempt: 1,
          stage: 'rendering',
          unit: 'frames',
          processed: 20,
          total: 100,
          lastProgressAt: 3000,
          samples: [
            { at: 1000, frames: 0 },
            { at: 2000, frames: 10 },
            { at: 3000, frames: 20 },
          ],
        },
      },
      attempt: 1,
    });
    const mapped = mapOperation(operation);
    expect(mapped.error).toContain('sources');
    expect(JSON.stringify(mapped)).not.toContain('/private/media');
    expect(JSON.stringify(mapped)).not.toContain('secret');
    expect(mapped.renderProgress?.framesPerSecond).toBe(10);
    expect(mapOperation({ ...operation, attempt: 2 }).renderProgress?.framesPerSecond).toBeNull();
    expect(
      mapOperation(operationStub({ kind: MediaOperationKind.Restoration, error: 'Existing generic error' })).error,
    ).toBe('Existing generic error');
  });

  describe('internal speech compatibility boundary', () => {
    it('keeps speech outside the legacy public enum and fails closed at the shared mapper', () => {
      expect(MediaOperationKindSchema.safeParse(MediaOperationKind.SpeechTranscription).success).toBe(false);
      expect(() => mapOperation(operationStub({ kind: MediaOperationKind.SpeechTranscription }))).toThrow(
        NotFoundException,
      );
    });

    it.each(MediaOperationKindSchema.options)('preserves public kind %s through the shared mapper', (kind) => {
      expect(mapOperation(operationStub({ kind })).kind).toBe(kind);
    });

    it.each([MediaOperationKind.SpeechTranscription, MediaOperationKind.PlaybackTranscode])(
      'fails closed on internal kind %s at the shared mapper',
      (kind) => {
        expect(MediaOperationKindSchema.safeParse(kind).success).toBe(false);
        expect(() => mapOperation(operationStub({ kind }))).toThrow(NotFoundException);
      },
    );

    it.each(['get', 'cancel', 'pause', 'resume', 'retry', 'dismiss'] as const)(
      'rejects internal speech before generic %s reads or mutates it',
      async (action) => {
        vi.mocked(repository.getForOwner).mockResolvedValue(
          operationStub({ kind: MediaOperationKind.SpeechTranscription }),
        );
        await expect(sut[action](authStub.user1, operationStub().id)).rejects.toBeInstanceOf(NotFoundException);
        for (const method of [
          'getCheckpoints',
          'requestCancel',
          'requestPause',
          'resume',
          'createRetry',
          'dismiss',
        ] as const) {
          expect(repository[method]).not.toHaveBeenCalled();
        }
      },
    );

    it('requests SQL public-kind filtering for lists, running jobs and aggregate counts', async () => {
      vi.mocked(repository.list).mockResolvedValue({ items: [operationStub()], total: 1 });
      await sut.search(authStub.user1, { take: 1, skip: 2 });
      await sut.listUnfinished(authStub.user1, 1);
      expect(repository.list).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ publicOnly: true, take: 1, skip: 2 }),
      );
      expect(repository.list).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ publicOnly: true, take: 1, skip: 0 }),
      );
      await sut.getStatistics();
      expect(repository.getAggregates).toHaveBeenCalledWith({ publicOnly: true });
      const kinds = vi.mocked(repository.getUnreleasedRemoteOperations).mock.calls[0][1];
      expect(kinds).toContain(MediaOperationKind.StudioExport);
      expect(kinds).not.toContain(MediaOperationKind.SpeechTranscription);
    });
  });

  describe('private weekly operation surfaces', () => {
    const privateOperation = () =>
      operationStub({
        kind: MediaOperationKind.ICloudSync,
        snapshot: {
          task: 'identity-audit-weekly',
          purpose: 'scheduled-weekly',
          connectionId: 'private-connection',
          grantId: 'PRIVATE-SENTINEL',
          cohortId: 'PRIVATE-SENTINEL',
          auditIds: ['PRIVATE-SENTINEL'],
        },
        label: 'PRIVATE-SENTINEL',
        destinationDetail: 'PRIVATE-SENTINEL',
        assetId: 'PRIVATE-SENTINEL',
        resultAssetId: 'PRIVATE-SENTINEL',
        retryOfId: 'PRIVATE-SENTINEL',
        projectId: 'PRIVATE-SENTINEL',
        revisionId: 'PRIVATE-SENTINEL',
        settings: { seed: 'PRIVATE-SENTINEL' },
        result: { path: 'PRIVATE-SENTINEL' },
        error: 'PRIVATE-SENTINEL',
        errorCode: 'PRIVATE-SENTINEL',
      });

    it.each([false, true])(
      'withholds all private surfaces independently of reader PIN elevation %s',
      async (elevated) => {
        const auth = { ...authStub.user1, session: { ...authStub.user1.session!, hasElevatedPermission: elevated } };
        const operation = privateOperation();
        vi.mocked(repository.getForOwner).mockResolvedValue(operation);
        vi.mocked(repository.list).mockResolvedValue({ items: [operation], total: 1 });
        vi.mocked(repository.getCheckpoints).mockResolvedValue([{ chunkKey: 'PRIVATE-SENTINEL' }] as never);
        const detail = await sut.get(auth, operation.id);
        const list = await sut.search(auth, {} as never);
        const unfinished = await sut.listUnfinished(auth, 100);
        expect(JSON.stringify([detail, list, unfinished])).not.toContain('PRIVATE-SENTINEL');
        expect(detail).toMatchObject({
          label: 'iCloud integrity verification',
          withheld: true,
          assetId: null,
          resultAssetId: null,
          settings: {},
          estimate: null,
          bulk: null,
          cloudJob: null,
          snapshot: { task: 'identity-audit-weekly', executionAvailable: false },
          checkpoints: [],
          bulkItems: [],
          bulkRetryPending: [],
          error: null,
          errorCode: null,
          totalUnits: null,
          processedUnits: '0',
        });
        expect(repository.getCheckpoints).not.toHaveBeenCalled();
        expect(repository.getLockedAssetIds).not.toHaveBeenCalled();
      },
    );

    it('refuses generic retry and cancels without ending an ordinary connection run', async () => {
      const operation = privateOperation();
      vi.mocked(repository.getForOwner).mockResolvedValue({ ...operation, status: MediaOperationStatus.Failed });
      await expect(sut.retry(authStub.user1, operation.id)).rejects.toThrow('Weekly integrity work cannot be retried');
      expect(icloud.queueOperation).not.toHaveBeenCalled();
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.requestCancel).mockResolvedValue({ ...operation, status: MediaOperationStatus.Cancelled });
      const cancelled = await sut.cancel(authStub.user1, operation.id);
      expect(icloud.endRun).not.toHaveBeenCalled();
      expect(JSON.stringify(cancelled)).not.toContain('PRIVATE-SENTINEL');
    });
  });

  describe('private preservation Activity (FL-1344)', () => {
    const packageId = newUuid();
    const sentinel = 'PRIVATE-PRESERVATION';
    const preservationOperation = (overrides: Partial<MediaOperation> = {}) =>
      operationStub({
        kind: MediaOperationKind.PreservationExport,
        label: sentinel,
        snapshot: { kind: 'preservation-export', packageId, itemCount: 1000, scope: sentinel },
        settings: { selection: sentinel },
        error: sentinel,
        errorCode: sentinel,
        ...overrides,
      });
    const withheld = {
      withheld: true,
      label: '',
      progress: 0,
      processedUnits: '0',
      totalUnits: null,
      settings: {},
      estimate: null,
      error: null,
      errorCode: null,
    };

    it.each([
      MediaOperationKind.PreservationExport,
      MediaOperationKind.PreservationVerify,
      MediaOperationKind.PreservationReview,
      MediaOperationKind.PreservationRestore,
    ])('withholds %s counters and details when its package becomes private', async (kind) => {
      const operation = preservationOperation({ kind });
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.list).mockResolvedValue({ items: [operation], total: 1 });
      vi.mocked(repository.getCheckpoints).mockResolvedValue([{ chunkKey: sentinel }] as never);
      preservation.restrictedPackageIds.mockResolvedValue(new Set([packageId]));

      const detail = await sut.get(authStub.user1, operation.id);
      const list = await sut.search(authStub.user1, {});
      const unfinished = await sut.listUnfinished(authStub.user1, 100);

      expect(detail).toMatchObject({ ...withheld, snapshot: {}, checkpoints: [], bulkItems: [], bulkRetryPending: [] });
      expect(list.items[0]).toMatchObject(withheld);
      expect(unfinished[0]).toMatchObject(withheld);
      expect(JSON.stringify([detail, list, unfinished])).not.toContain(sentinel);
      expect(preservation.restrictedPackageIds).toHaveBeenCalledWith([packageId]);
      expect(repository.getCheckpoints).not.toHaveBeenCalled();
    });

    it.each(['elevated', 'public package'] as const)('preserves full values for %s reads', async (access) => {
      const operation = preservationOperation();
      const elevated = access === 'elevated';
      const auth = {
        ...authStub.user1,
        session: { ...authStub.user1.session!, hasElevatedPermission: elevated },
      };
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.list).mockResolvedValue({ items: [operation], total: 1 });
      vi.mocked(repository.getCheckpoints).mockResolvedValue([{ chunkKey: sentinel }] as never);
      preservation.restrictedPackageIds.mockResolvedValue(new Set(elevated ? [packageId] : []));

      const detail = await sut.get(auth, operation.id);
      const list = await sut.search(auth, {});
      const unfinished = await sut.listUnfinished(auth, 100);

      const visible = {
        withheld: false,
        label: operation.label,
        progress: 42,
        processedUnits: '420',
        totalUnits: '1000',
        settings: operation.settings,
        estimate: { seconds: 300, sizeBytes: '1024' },
        error: sentinel,
        errorCode: sentinel,
      };
      expect(detail).toMatchObject({ ...visible, snapshot: operation.snapshot });
      expect(detail.checkpoints).toEqual([expect.objectContaining({ chunkKey: sentinel })]);
      expect(list.items[0]).toMatchObject(visible);
      expect(unfinished[0]).toMatchObject(visible);
      if (elevated) {
        expect(preservation.restrictedPackageIds).not.toHaveBeenCalled();
      } else {
        expect(preservation.restrictedPackageIds).toHaveBeenCalledWith([packageId]);
      }
    });

    it('checks all preservation packages in a search batch once and leaves other jobs visible', async () => {
      const publicPackageId = newUuid();
      const operations = [
        preservationOperation(),
        preservationOperation({ id: newUuid(), kind: MediaOperationKind.PreservationVerify }),
        preservationOperation({ id: newUuid(), snapshot: { packageId: publicPackageId } }),
        operationStub({ id: newUuid(), snapshot: { packageId } }),
      ];
      vi.mocked(repository.list).mockResolvedValue({ items: operations, total: operations.length });
      preservation.restrictedPackageIds.mockResolvedValue(new Set([packageId]));

      const result = await sut.search(authStub.user1, {});

      expect(preservation.restrictedPackageIds).toHaveBeenCalledTimes(1);
      expect(new Set(preservation.restrictedPackageIds.mock.calls[0][0])).toEqual(
        new Set([packageId, publicPackageId]),
      );
      expect(preservation.restrictedPackageIds.mock.calls[0][0]).toHaveLength(2);
      expect(result.items.map((item) => item.withheld)).toEqual([true, true, false, false]);
      expect(result.items[2]).toMatchObject({ progress: 42, totalUnits: '1000' });
      expect(result.items[3]).toMatchObject({ label: 'Summer in the Rockies', progress: 42, totalUnits: '1000' });
      expect(result.total).toBe(4);
    });

    it('rechecks package privacy when returning a cancelled operation', async () => {
      const operation = preservationOperation();
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.requestCancel).mockResolvedValue({ ...operation, status: MediaOperationStatus.Cancelling });
      preservation.restrictedPackageIds.mockResolvedValue(new Set([packageId]));

      expect(await sut.cancel(authStub.user1, operation.id)).toMatchObject({
        ...withheld,
        status: MediaOperationStatus.Cancelling,
      });
      expect(preservation.restrictedPackageIds).toHaveBeenCalledWith([packageId]);
    });
  });

  describe('search', () => {
    it('only ever asks for the signed-in account', async () => {
      vi.mocked(repository.list).mockResolvedValue({ items: [operationStub()], total: 1 });

      const result = await sut.search(authStub.user1, { take: 25, skip: 0 } as never);

      expect(repository.list).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: authStub.user1.user.id, take: 25, skip: 0 }),
      );
      expect(result.total).toBe(1);
    });

    it('hides jobs the owner cleared unless they ask', async () => {
      vi.mocked(repository.list).mockResolvedValue({ items: [], total: 0 });

      await sut.search(authStub.user1, {} as never);

      expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({ includeDismissed: false }));
    });

    it('tells the owner why a queued job was last passed over, and when', async () => {
      vi.mocked(repository.list).mockResolvedValue({
        items: [
          operationStub({
            status: MediaOperationStatus.Queued,
            lastAdmissionRefusalReason: 'gpu_memory_insufficient',
            lastAdmissionRefusedAt: new Date('2026-09-22T09:58:00.000Z'),
          }),
          operationStub({ status: MediaOperationStatus.Queued }),
        ],
        total: 2,
      });

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items[0]).toMatchObject({
        lastAdmissionRefusalReason: 'gpu_memory_insufficient',
        lastAdmissionRefusedAt: '2026-09-22T09:58:00.000Z',
      });
      expect(items[1]).toMatchObject({ lastAdmissionRefusalReason: null, lastAdmissionRefusedAt: null });
    });

    it('answers only a known refusal code, never stored free text', async () => {
      vi.mocked(repository.list).mockResolvedValue({
        items: [
          operationStub({
            lastAdmissionRefusalReason: 'worker 7 at /mnt/render refused user 42',
            lastAdmissionRefusedAt: new Date('2026-09-22T09:58:00.000Z'),
          }),
        ],
        total: 1,
      });

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items[0]).toMatchObject({ lastAdmissionRefusalReason: null, lastAdmissionRefusedAt: null });
    });

    it('never leaks the claim token or the worker identity', async () => {
      vi.mocked(repository.list).mockResolvedValue({ items: [operationStub()], total: 1 });

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items[0]).not.toHaveProperty('claimToken');
      expect(items[0]).not.toHaveProperty('claimedBy');
      expect(items[0]).not.toHaveProperty('remoteJobId');
      expect(items[0]).not.toHaveProperty('snapshot');
    });

    it('shows a job waiting for its automatic retry, with when it runs again (FL-104)', async () => {
      vi.mocked(repository.list).mockResolvedValue({
        items: [
          operationStub({
            status: MediaOperationStatus.Queued,
            autoRetries: 1,
            retryAt: new Date('2026-09-22T10:00:30.000Z') as never,
            error: 'The worker stopped responding',
            errorCode: 'worker_lost',
          }),
        ],
        total: 1,
      });

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items[0]).toMatchObject({
        status: MediaOperationStatus.Queued,
        autoRetries: 1,
        retryAt: '2026-09-22T10:00:30.000Z',
        errorCode: 'worker_lost',
      });
    });
  });

  describe('Locked media (FL-34)', () => {
    const lockedId = '0195e2a0-0000-7000-8000-0000000000aa';
    const visibleId = '0195e2a0-0000-7000-8000-0000000000bb';

    it('rechecks Locked ids named only in the pending bulk retry list', async () => {
      const operation = operationStub({
        kind: MediaOperationKind.Bulk,
        result: {
          items: [],
          retry: { ids: [visibleId, lockedId], total: 2, processed: 0 },
        },
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.getLockedAssetIds).mockImplementation((_ownerId, ids) =>
        Promise.resolve(new Set(ids.filter((id) => id === lockedId))),
      );

      const ordinary = await sut.get(authStub.user1, operation.id);
      expect(ordinary.bulkRetryPending).toEqual([visibleId]);
      expect(repository.getLockedAssetIds).toHaveBeenCalledWith(authStub.user1.user.id, [visibleId, lockedId]);

      vi.mocked(repository.getLockedAssetIds).mockClear();
      const elevated = await sut.get(
        { ...authStub.user1, session: { id: 'session-id', hasElevatedPermission: true } } as never,
        operation.id,
      );
      expect(elevated.bulkRetryPending).toEqual([visibleId, lockedId]);
      expect(repository.getLockedAssetIds).not.toHaveBeenCalled();
    });

    it('never names an asset that is Locked now to a session that has not unlocked it', async () => {
      const operation = operationStub({ assetId: lockedId, resultAssetId: visibleId });
      vi.mocked(repository.list).mockResolvedValue({ items: [operation], total: 1 });
      vi.mocked(repository.getLockedAssetIds).mockResolvedValue(new Set([lockedId]));

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items[0]).toEqual(expect.objectContaining({ assetId: null, resultAssetId: visibleId }));
      expect(repository.getLockedAssetIds).toHaveBeenCalledWith(authStub.user1.user.id, [lockedId, visibleId]);
    });

    it('tells only an unlocked session that a Locked copy’s private note stopped a merge (FL-2490)', async () => {
      const reasonKey = 'frameleaf_bulk_reason_group_locked_note';
      const told = { id: visibleId, status: MediaOperationItemStatus.Skipped, reasonKey, message: LOCKED_NOTE_MESSAGE };
      const items = [told, { ...told, id: lockedId }];
      const operation = operationStub({ kind: MediaOperationKind.Bulk, result: { items } } as never);
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      // even with nothing hidden from it any more
      vi.mocked(repository.getLockedAssetIds).mockResolvedValue(new Set());
      const ordinary = await sut.get(authStub.user1, operation.id);
      expect(JSON.stringify(ordinary)).not.toMatch(/locked.?note|private note/i);
      expect(ordinary.bulkItems[0]).toEqual({
        ...told,
        reasonKey: 'frameleaf_bulk_reason_failed',
        message: null,
      });
      const session = { id: 'session-id', hasElevatedPermission: true };
      const elevated = await sut.get({ ...authStub.user1, session } as never, operation.id);
      expect(elevated.bulkItems).toEqual(items);
    });

    it('leaves Locked items out of a bulk job’s detail and names them again once unlocked', async () => {
      const operation = operationStub({
        kind: MediaOperationKind.Bulk,
        result: {
          items: [
            { id: lockedId, status: MediaOperationItemStatus.Ok },
            { id: visibleId, status: MediaOperationItemStatus.Ok },
          ],
        },
      } as never);
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.getLockedAssetIds).mockResolvedValue(new Set([lockedId]));

      const ordinary = await sut.get(authStub.user1, operation.id);
      expect(ordinary.bulkItems.map(({ id }) => id)).toEqual([visibleId]);

      vi.mocked(repository.getLockedAssetIds).mockClear();
      const elevated = await sut.get(
        { ...authStub.user1, session: { id: 'session-id', hasElevatedPermission: true } } as never,
        operation.id,
      );
      expect(elevated.bulkItems.map(({ id }) => id)).toEqual([lockedId, visibleId]);
      expect(repository.getLockedAssetIds).not.toHaveBeenCalled();
    });

    it('withholds the file name and snapshot of a job about a Locked item from a locked session (FL-43)', async () => {
      const operation = operationStub({
        kind: MediaOperationKind.Restoration,
        assetId: lockedId,
        label: 'IMG_0412.MOV',
        snapshot: { assetId: lockedId, sourceWidth: 1920, sourceHeight: 1080 },
      });
      vi.mocked(repository.list).mockResolvedValue({ items: [operation], total: 1 });
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.getLockedAssetIds).mockResolvedValue(new Set([lockedId]));

      const { items } = await sut.search(authStub.user1, {} as never);
      expect(items[0]).toEqual(expect.objectContaining({ label: '', withheld: true, assetId: null }));
      expect(JSON.stringify(items[0])).not.toContain('IMG_0412');

      const detail = await sut.get(authStub.user1, operation.id);
      expect(detail).toEqual(expect.objectContaining({ label: '', withheld: true, snapshot: {} }));
      expect(JSON.stringify(detail)).not.toContain(lockedId);

      const running = await sut.listUnfinished(authStub.user1, 50);
      expect(running[0]).toEqual(expect.objectContaining({ label: '', withheld: true }));
    });

    it('withholds a job whose published result is Locked even when its source is not (FL-43)', async () => {
      const operation = operationStub({
        kind: MediaOperationKind.Restoration,
        assetId: visibleId,
        resultAssetId: lockedId,
        label: 'IMG_0412 restored.MOV',
        snapshot: { assetId: visibleId, sourceWidth: 1920, sourceHeight: 1080 },
      });
      vi.mocked(repository.list).mockResolvedValue({ items: [operation], total: 1 });
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.getLockedAssetIds).mockResolvedValue(new Set([lockedId]));

      const { items } = await sut.search(authStub.user1, {} as never);
      expect(items[0]).toEqual(
        expect.objectContaining({ label: '', withheld: true, assetId: visibleId, resultAssetId: null }),
      );

      const detail = await sut.get(authStub.user1, operation.id);
      expect(detail).toEqual(expect.objectContaining({ label: '', withheld: true, snapshot: {} }));
      expect(JSON.stringify(detail)).not.toContain(lockedId);
      expect(JSON.stringify(detail)).not.toContain('IMG_0412');
    });

    it('shows the same job in full once the session is unlocked (FL-43)', async () => {
      const operation = operationStub({
        kind: MediaOperationKind.Restoration,
        assetId: lockedId,
        label: 'IMG_0412.MOV',
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);

      const detail = await sut.get(
        { ...authStub.user1, session: { id: 'session-id', hasElevatedPermission: true } } as never,
        operation.id,
      );

      expect(detail).toEqual(
        expect.objectContaining({
          label: 'IMG_0412.MOV',
          withheld: false,
          assetId: lockedId,
          snapshot: operation.snapshot,
        }),
      );
    });
  });

  describe('get', () => {
    it('answers not found for another account’s job', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(undefined);

      await expect(sut.get(authStub.user1, operationStub().id)).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.getForOwner).toHaveBeenCalledWith(operationStub().id, authStub.user1.user.id);
    });

    it('withholds owner restore paths, initiating session and selected IDs from ordinary job detail', async () => {
      const operation = operationStub({
        kind: MediaOperationKind.CloudRestore,
        assetId: null,
        snapshot: {
          version: 1,
          scope: 'asset',
          assetIds: ['locked-own-item'],
          manifestKey: 'm/private-date.json.gz',
          bucketRef: 'private-bucket',
          owner: {
            ownerId: authStub.user1.user.id,
            sessionId: 'private-session',
            current: { 'locked-own-item': { originalPath: '/data/library/private-name.jpg' } },
          },
        },
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.getCheckpoints).mockResolvedValue([]);
      const detail = await sut.get(authStub.user1, operation.id);
      expect(detail.snapshot).toEqual({ version: 1, scope: 'asset', assetCount: 1 });
    });

    it('tells the person who restored their items how many an older Locked key encrypted (FL-721)', () => {
      const restore = (kind: MediaOperationKind, result: Record<string, unknown> | null) =>
        mapOperation(operationStub({ kind, result } as never));

      expect(restore(MediaOperationKind.CloudRestore, { task: 'restore', encryptedWithOlderKey: 2 })).toMatchObject({
        encryptedWithOlderKey: 2,
      });
      expect(restore(MediaOperationKind.BuddyRestore, { phase: 'done', encryptedWithOlderKey: 0 })).toMatchObject({
        encryptedWithOlderKey: 0,
      });
      // not counted yet, or not a restore at all
      expect(restore(MediaOperationKind.CloudRestore, null).encryptedWithOlderKey).toBeNull();
      expect(restore(MediaOperationKind.StudioExport, { encryptedWithOlderKey: 3 }).encryptedWithOlderKey).toBeNull();
    });

    it('preserves the existing admin restore snapshot when owner mode is absent', async () => {
      const operation = operationStub({
        kind: MediaOperationKind.CloudRestore,
        snapshot: { version: 1, scope: 'library', manifestKey: 'kept-admin-manifest' },
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(operation);
      vi.mocked(repository.getCheckpoints).mockResolvedValue([]);
      expect((await sut.get(authStub.user1, operation.id)).snapshot).toEqual(operation.snapshot);
    });

    it('includes the immutable snapshot and the checkpoints on the detail view', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub());
      vi.mocked(repository.getCheckpoints).mockResolvedValue([
        {
          id: '0195e2a0-0000-7000-8000-00000000000a',
          sequence: 0,
          state: 'complete',
          chunkKey: 'key',
          timebase: '30000/1001',
          startTicks: '0',
          endTicks: '1000',
          requiresSequentialContext: false,
          sizeInBytes: '2048',
          completedAt: new Date('2026-09-22T09:55:00.000Z'),
        } as never,
      ]);

      const result = await sut.get(authStub.user1, operationStub().id);

      expect(result.snapshot).toEqual({ engineDigest: 'abc', outputProfile: 'rec709' });
      expect(result.checkpoints).toHaveLength(1);
      expect(result.checkpoints[0].chunkKey).toBe('key');
    });
  });

  describe('cancel', () => {
    it('refuses to cancel a job that already finished', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub({ status: MediaOperationStatus.Completed }));

      await expect(sut.cancel(authStub.user1, operationStub().id)).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.requestCancel).not.toHaveBeenCalled();
    });

    it('reports cancelling while the worker has not acknowledged', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub());
      vi.mocked(repository.requestCancel).mockResolvedValue(
        operationStub({ status: MediaOperationStatus.Cancelling, cancelRequestedAt: new Date() }),
      );

      const result = await sut.cancel(authStub.user1, operationStub().id);

      expect(result.status).toBe(MediaOperationStatus.Cancelling);
      expect(result.cancelAcknowledgedAt).toBeNull();
    });

    it('cancels a paused job, which has no worker to wait for (FL-104)', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub({ status: MediaOperationStatus.Paused }));
      vi.mocked(repository.requestCancel).mockResolvedValue(
        operationStub({ status: MediaOperationStatus.Cancelled, cancelRequestedAt: new Date() }),
      );

      const result = await sut.cancel(authStub.user1, operationStub().id);

      expect(repository.requestCancel).toHaveBeenCalledWith(operationStub().id, authStub.user1.user.id);
      expect(result.status).toBe(MediaOperationStatus.Cancelled);
    });

    it('reports the settled state when the job finished mid-request', async () => {
      vi.mocked(repository.getForOwner)
        .mockResolvedValueOnce(operationStub())
        .mockResolvedValueOnce(operationStub({ status: MediaOperationStatus.Completed }));
      vi.mocked(repository.requestCancel).mockResolvedValue(undefined);

      const result = await sut.cancel(authStub.user1, operationStub().id);

      expect(result.status).toBe(MediaOperationStatus.Completed);
    });
  });

  describe('pause (FL-104)', () => {
    it('says which kinds can pause on every job it returns', async () => {
      vi.mocked(repository.list).mockResolvedValue({
        items: [operationStub(), operationStub({ kind: MediaOperationKind.StudioPreview })],
        total: 2,
      });

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items.map((item) => item.pausable)).toEqual([true, false]);
      expect(items[0].pauseRequestedAt).toBeNull();
    });

    it('refuses a kind that cannot carry on where it stopped', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        operationStub({ kind: MediaOperationKind.StudioPreview, status: MediaOperationStatus.Queued }),
      );

      await expect(sut.pause(authStub.user1, operationStub().id)).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.requestPause).not.toHaveBeenCalled();
    });

    it('answers not found for another account’s job', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(undefined);

      await expect(sut.pause(authStub.user1, operationStub().id)).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.requestPause).not.toHaveBeenCalled();
    });

    it('holds a queued bulk job at once', async () => {
      const queued = operationStub({ kind: MediaOperationKind.Bulk, status: MediaOperationStatus.Queued });
      vi.mocked(repository.getForOwner).mockResolvedValue(queued);
      vi.mocked(repository.requestPause).mockResolvedValue({
        ...queued,
        status: MediaOperationStatus.Paused,
        pauseRequestedAt: new Date('2026-09-23T10:00:00.000Z'),
      } as never);

      const result = await sut.pause(authStub.user1, queued.id);

      expect(repository.requestPause).toHaveBeenCalledWith(
        queued.id,
        authStub.user1.user.id,
        expect.arrayContaining([MediaOperationKind.Bulk]),
      );
      expect(result.status).toBe(MediaOperationStatus.Paused);
      expect(result.pauseRequestedAt).toBe('2026-09-23T10:00:00.000Z');
    });

    it('reports a running export as still running, with the pause pending, until its worker stops', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub());
      vi.mocked(repository.requestPause).mockResolvedValue(
        operationStub({ pauseRequestedAt: new Date('2026-09-23T10:00:00.000Z') as never }),
      );

      const result = await sut.pause(authStub.user1, operationStub().id);

      expect(result.status).toBe(MediaOperationStatus.Rendering);
      expect(result.pauseRequestedAt).toBe('2026-09-23T10:00:00.000Z');
    });

    it('answers an already paused job without writing again', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub({ status: MediaOperationStatus.Paused }));

      const result = await sut.pause(authStub.user1, operationStub().id);

      expect(result.status).toBe(MediaOperationStatus.Paused);
      expect(repository.requestPause).not.toHaveBeenCalled();
    });

    it('refuses a job that is validating, stopping or finished', async () => {
      for (const status of [
        MediaOperationStatus.Validating,
        MediaOperationStatus.Cancelling,
        MediaOperationStatus.Completed,
        MediaOperationStatus.Failed,
      ]) {
        vi.mocked(repository.getForOwner).mockResolvedValue(operationStub({ status }));
        await expect(sut.pause(authStub.user1, operationStub().id)).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(repository.requestPause).not.toHaveBeenCalled();
    });

    it('reports the settled state when the job moved on mid-request', async () => {
      vi.mocked(repository.getForOwner)
        .mockResolvedValueOnce(operationStub())
        .mockResolvedValueOnce(operationStub({ status: MediaOperationStatus.Validating }));
      vi.mocked(repository.requestPause).mockResolvedValue(undefined);

      const result = await sut.pause(authStub.user1, operationStub().id);

      expect(result.status).toBe(MediaOperationStatus.Validating);
    });
  });

  describe('resume (FL-104)', () => {
    it('puts a paused job back in the queue', async () => {
      const paused = operationStub({ status: MediaOperationStatus.Paused, pauseRequestedAt: new Date() as never });
      vi.mocked(repository.getForOwner).mockResolvedValue(paused);
      vi.mocked(repository.resume).mockResolvedValue({
        ...paused,
        status: MediaOperationStatus.Queued,
        pauseRequestedAt: null,
      } as never);

      const result = await sut.resume(authStub.user1, paused.id);

      expect(repository.resume).toHaveBeenCalledWith(paused.id, authStub.user1.user.id);
      expect(result.status).toBe(MediaOperationStatus.Queued);
      expect(result.pauseRequestedAt).toBeNull();
    });

    it('withdraws a pause the worker has not reached yet', async () => {
      const pending = operationStub({ pauseRequestedAt: new Date() as never });
      vi.mocked(repository.getForOwner).mockResolvedValue(pending);
      vi.mocked(repository.resume).mockResolvedValue({ ...pending, pauseRequestedAt: null } as never);

      const result = await sut.resume(authStub.user1, pending.id);

      expect(result.status).toBe(MediaOperationStatus.Rendering);
      expect(result.pauseRequestedAt).toBeNull();
    });

    it('refuses a job that is not paused', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub());

      await expect(sut.resume(authStub.user1, operationStub().id)).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.resume).not.toHaveBeenCalled();
    });
  });

  describe('retry', () => {
    describe('a preservation job (FL-74)', () => {
      const packageId = '0195e2a0-0000-7000-8000-00000000a001';
      const restoreId = '0195e2a0-0000-7000-8000-00000000b001';
      const packageRow = (overrides: Record<string, unknown> = {}) => ({
        id: packageId,
        ownerId: authStub.user1.user.id,
        includeLocked: false,
        removedAt: null,
        ...overrides,
      });

      beforeEach(() => {
        vi.mocked(repository.create).mockImplementation((row) =>
          Promise.resolve(operationStub({ ...(row as Partial<MediaOperation>), id: 'retried' })),
        );
      });

      it('carries an export on from its package, giving failed items their retry back', async () => {
        vi.mocked(repository.getForOwner).mockResolvedValue(
          operationStub({
            kind: MediaOperationKind.PreservationExport,
            status: MediaOperationStatus.Failed,
            snapshot: { kind: 'preservation-export', packageId, requestKey: 'first', elevated: false },
          }),
        );
        preservation.getPackage.mockResolvedValue(packageRow());

        await sut.retry(authStub.user1, 'op');

        expect(preservation.getPackage).toHaveBeenCalledWith(packageId, authStub.user1.user.id);
        expect(preservation.resetFailedItems).toHaveBeenCalledWith(packageId);
        // Through the race-safe insert (FL-43), never a plain create that a second click could collide with.
        expect(repository.createRetry).toHaveBeenCalledWith(expect.objectContaining({ retryOfId: expect.any(String) }));
        expect(repository.create).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: MediaOperationKind.PreservationExport,
            retryOfId: expect.any(String),
            snapshot: expect.objectContaining({ packageId, requestKey: null }),
          }),
        );
      });

      it('answers a second retry that lost the race with the winner, not a unique violation', async () => {
        vi.mocked(repository.getForOwner).mockResolvedValue(
          operationStub({
            kind: MediaOperationKind.PreservationVerify,
            status: MediaOperationStatus.Failed,
            snapshot: { kind: 'preservation-verify', packageId },
          }),
        );
        preservation.getPackage.mockResolvedValue(packageRow());
        const winner = operationStub({ id: 'winner', kind: MediaOperationKind.PreservationVerify });
        vi.mocked(repository.createRetry).mockResolvedValue({ operation: winner, created: false });

        const result = await sut.retry(authStub.user1, 'op');

        expect(result.id).toBe('winner');
        expect(repository.create).not.toHaveBeenCalled();
      });

      it('answers with the job already working on the same package', async () => {
        vi.mocked(repository.getForOwner).mockResolvedValue(
          operationStub({
            kind: MediaOperationKind.PreservationVerify,
            status: MediaOperationStatus.Cancelled,
            snapshot: { kind: 'preservation-verify', packageId },
          }),
        );
        const running = operationStub({ id: 'running', kind: MediaOperationKind.PreservationExport });
        preservation.activeOperation.mockResolvedValue(running);

        const result = await sut.retry(authStub.user1, 'op');

        expect(result.id).toBe('running');
        expect(repository.create).not.toHaveBeenCalled();
      });

      it('retries an export holding Locked items only from an unlocked session', async () => {
        vi.mocked(repository.getForOwner).mockResolvedValue(
          operationStub({
            kind: MediaOperationKind.PreservationExport,
            status: MediaOperationStatus.Failed,
            snapshot: { kind: 'preservation-export', packageId, requestKey: null, elevated: true },
          }),
        );
        preservation.getPackage.mockResolvedValue(packageRow({ includeLocked: true }));

        await expect(sut.retry(authStub.user1, 'op')).rejects.toBeInstanceOf(ForbiddenException);
        expect(preservation.resetFailedItems).not.toHaveBeenCalled();
        expect(repository.create).not.toHaveBeenCalled();
      });

      it('refuses a job whose package was removed', async () => {
        vi.mocked(repository.getForOwner).mockResolvedValue(
          operationStub({
            kind: MediaOperationKind.PreservationVerify,
            status: MediaOperationStatus.Failed,
            snapshot: { kind: 'preservation-verify', packageId },
          }),
        );
        preservation.getPackage.mockResolvedValue(packageRow({ removedAt: new Date() }));

        await expect(sut.retry(authStub.user1, 'op')).rejects.toBeInstanceOf(BadRequestException);
        expect(repository.create).not.toHaveBeenCalled();
      });

      it('carries a restore on and gives its failed items their retry back', async () => {
        vi.mocked(repository.getForOwner).mockResolvedValue(
          operationStub({
            kind: MediaOperationKind.PreservationRestore,
            status: MediaOperationStatus.Failed,
            snapshot: { kind: 'preservation-restore', restoreId, packageId, requestKey: null },
          }),
        );
        preservation.getPackage.mockResolvedValue(packageRow());
        preservation.getRestore.mockResolvedValue({ id: restoreId, status: 'ready' });

        await sut.retry(authStub.user1, 'op');

        expect(preservation.activeOperation).toHaveBeenCalledWith(authStub.user1.user.id, 'restoreId', restoreId);
        expect(preservation.resetFailedRestoreItems).toHaveBeenCalledWith(restoreId);
        expect(repository.create).toHaveBeenCalledWith(
          expect.objectContaining({ kind: MediaOperationKind.PreservationRestore }),
        );
      });
    });

    it('never lets a photo owner queue Frameleaf Cloud spend again by retrying a description batch (FL-163)', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        operationStub({
          kind: MediaOperationKind.CloudDescriptionBatch,
          status: MediaOperationStatus.Failed,
          snapshot: { version: 1, origin: 'backfill', assetIds: ['a'] },
        }),
      );

      await expect(sut.retry(authStub.user1, 'op')).rejects.toThrow(/Frameleaf Cloud processing/);
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('refuses to retry a running job', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub());

      await expect(sut.retry(authStub.user1, operationStub().id)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a copied source-reversal snapshot that would bypass submit authorization', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        operationStub({ kind: MediaOperationKind.StudioReverseConform, status: MediaOperationStatus.Failed }),
      );
      await expect(sut.retry(authStub.user1, 'id')).rejects.toThrow('current source authorization');
      expect(repository.create).not.toHaveBeenCalled();
    });

    it.each([MediaOperationKind.StudioExport, MediaOperationKind.StudioExportPublish])(
      'refuses to copy a %s job: a Studio export is exported again as a new version (FL-106)',
      async (kind) => {
        vi.mocked(repository.getForOwner).mockResolvedValue(
          operationStub({ kind, status: MediaOperationStatus.Failed }),
        );
        await expect(sut.retry(authStub.user1, 'id')).rejects.toBeInstanceOf(BadRequestException);
        expect(repository.create).not.toHaveBeenCalled();
      },
    );

    it.each([
      [MediaOperationKind.StudioPreview, { kind: 'studio-preview', previewFrameId: 'old-frame' }],
      [
        MediaOperationKind.StudioPreview,
        { kind: 'studio-preview', previewFrameId: 'old-frame', consumerRequestId: 'old-consumer' },
      ],
      [MediaOperationKind.StudioPreviewStream, { kind: 'studio-preview-stream' }],
    ])('requires fresh Studio allocation for %s with snapshot %j', async (kind, snapshot) => {
      vi.mocked(repository.create).mockResolvedValue(
        operationStub({ kind, status: MediaOperationStatus.Queued, snapshot }),
      );
      for (const status of [MediaOperationStatus.Failed, MediaOperationStatus.Cancelled]) {
        vi.mocked(repository.getForOwner).mockResolvedValue(operationStub({ kind, status, snapshot }));
        await expect(sut.retry(authStub.user1, 'id')).rejects.toThrow('Request a new preview from Studio');
      }
      expect(repository.getActiveRetry).not.toHaveBeenCalled();
      expect(repository.createRetry).not.toHaveBeenCalled();
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('copies the snapshot and destination into a new row and records the lineage', async () => {
      const failed = operationStub({
        kind: MediaOperationKind.Restoration,
        status: MediaOperationStatus.Failed,
        destination: MediaOperationDestination.FrameleafCloud,
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(failed);
      vi.mocked(repository.create).mockResolvedValue(
        operationStub({
          id: '0195e2a0-0000-7000-8000-000000000002',
          status: MediaOperationStatus.Queued,
          destination: MediaOperationDestination.FrameleafCloud,
          retryOfId: failed.id,
          progress: 0,
        }),
      );

      const result = await sut.retry(authStub.user1, failed.id);

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          retryOfId: failed.id,
          destination: MediaOperationDestination.FrameleafCloud,
          snapshot: failed.snapshot,
          resultAssetId: null,
        }),
      );
      expect(result.retryOfId).toBe(failed.id);
      expect(result.status).toBe(MediaOperationStatus.Queued);
      expect(repository.createRetry).toHaveBeenCalledWith(expect.objectContaining({ retryOfId: failed.id }));
    });

    it('answers a second retry request with the retry already queued, for every kind (FL-43)', async () => {
      // A Studio export is exported again rather than copied (FL-106); a quick edit is copied.
      const failed = operationStub({ kind: MediaOperationKind.QuickEdit, status: MediaOperationStatus.Failed });
      const waiting = operationStub({
        id: '0195e2a0-0000-7000-8000-000000000002',
        status: MediaOperationStatus.Queued,
        retryOfId: failed.id,
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(failed);
      vi.mocked(repository.getActiveRetry).mockResolvedValue(waiting);

      const result = await sut.retry(authStub.user1, failed.id);

      expect(result.id).toBe(waiting.id);
      expect(repository.getActiveRetry).toHaveBeenCalledWith(failed.id, authStub.user1.user.id);
      expect(repository.createRetry).not.toHaveBeenCalled();
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('answers with the winner when two retry requests race past the first look (FL-43)', async () => {
      // A Studio export is exported again rather than copied (FL-106); a quick edit is copied.
      const failed = operationStub({ kind: MediaOperationKind.QuickEdit, status: MediaOperationStatus.Failed });
      const winner = operationStub({
        id: '0195e2a0-0000-7000-8000-000000000009',
        status: MediaOperationStatus.Queued,
        retryOfId: failed.id,
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(failed);
      vi.mocked(repository.createRetry).mockResolvedValue({ operation: winner, created: false });

      const result = await sut.retry(authStub.user1, failed.id);

      expect(result.id).toBe(winner.id);
    });

    it('needs the unlocked session to retry a job over an item that is Locked now (FL-43)', async () => {
      const assetId = '0195e2a0-0000-7000-8000-0000000000aa';
      const failed = operationStub({
        kind: MediaOperationKind.Restoration,
        status: MediaOperationStatus.Failed,
        assetId,
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(failed);
      vi.mocked(repository.countLockedAssets).mockResolvedValue(1);

      await expect(sut.retry(authStub.user1, failed.id)).rejects.toBeInstanceOf(ForbiddenException);
      expect(repository.countLockedAssets).toHaveBeenCalledWith(authStub.user1.user.id, [assetId]);
      expect(repository.createRetry).not.toHaveBeenCalled();

      vi.mocked(repository.create).mockResolvedValue(
        operationStub({ status: MediaOperationStatus.Queued, retryOfId: failed.id }),
      );
      await sut.retry(
        { ...authStub.user1, session: { id: 'session-id', hasElevatedPermission: true } } as never,
        failed.id,
      );
      expect(repository.createRetry).toHaveBeenCalledTimes(1);
    });

    describe('an iCloud sync run (FL-68)', () => {
      const connectionId = '0195e2a0-0000-7000-8000-0000000000c1';
      const failedRun = () =>
        operationStub({
          kind: MediaOperationKind.ICloudSync,
          status: MediaOperationStatus.Failed,
          snapshot: { connectionId, trigger: 'schedule' },
          projectId: null,
          revisionId: null,
        });

      it('queues through the connection, never by copying the row beside a run that is still going', async () => {
        const run = failedRun();
        vi.mocked(repository.getForOwner).mockResolvedValue(run);
        icloud.queueOperation.mockResolvedValue({
          outcome: 'created',
          operation: operationStub({
            id: '0195e2a0-0000-7000-8000-000000000003',
            kind: MediaOperationKind.ICloudSync,
            status: MediaOperationStatus.Queued,
            retryOfId: run.id,
          }),
        });

        const result = await sut.retry(authStub.user1, run.id);

        expect(icloud.queueOperation).toHaveBeenCalledWith(connectionId, authStub.user1.user.id, {
          trigger: 'retry',
          retryOfId: run.id,
        });
        expect(repository.create).not.toHaveBeenCalled();
        expect(result.retryOfId).toBe(run.id);
        expect(jobs.queue).toHaveBeenCalledWith({ name: 'ICloudSync', data: { id: connectionId } });
      });

      it('closes the run record when a run no worker held is cancelled', async () => {
        const queued = operationStub({
          kind: MediaOperationKind.ICloudSync,
          status: MediaOperationStatus.Queued,
          snapshot: { connectionId, trigger: 'schedule' },
        });
        vi.mocked(repository.getForOwner).mockResolvedValue(queued);
        vi.mocked(repository.requestCancel).mockResolvedValue({ ...queued, status: MediaOperationStatus.Cancelled });

        await sut.cancel(authStub.user1, queued.id);

        expect(icloud.endRun).toHaveBeenCalledWith(connectionId, 'cancelled');
      });

      it('answers with the unfinished run when one is already going', async () => {
        vi.mocked(repository.getForOwner).mockResolvedValue(failedRun());
        const active = operationStub({
          id: '0195e2a0-0000-7000-8000-000000000004',
          kind: MediaOperationKind.ICloudSync,
          status: MediaOperationStatus.Rendering,
        });
        icloud.queueOperation.mockResolvedValue({ outcome: 'busy', operation: active });

        await expect(sut.retry(authStub.user1, failedRun().id)).resolves.toMatchObject({ id: active.id });
      });

      it('asks for the account when the connection is signed out, and refuses a running run', async () => {
        vi.mocked(repository.getForOwner).mockResolvedValue(failedRun());
        icloud.queueOperation.mockResolvedValue({ outcome: 'not-ready' });
        await expect(sut.retry(authStub.user1, failedRun().id)).rejects.toBeInstanceOf(BadRequestException);

        icloud.queueOperation.mockClear();
        vi.mocked(repository.getForOwner).mockResolvedValue(
          operationStub({ kind: MediaOperationKind.ICloudSync, status: MediaOperationStatus.Rendering }),
        );
        await expect(sut.retry(authStub.user1, failedRun().id)).rejects.toBeInstanceOf(BadRequestException);
        expect(icloud.queueOperation).not.toHaveBeenCalled();
      });
    });
  });

  describe('edits in the job contract (FL-43)', () => {
    const assetId = '0195e2a0-0000-7000-8000-0000000000ee';
    const editStub = (edit: string, overrides: Partial<MediaOperation> = {}) =>
      operationStub({
        kind: MediaOperationKind.QuickEdit,
        status: MediaOperationStatus.Failed,
        assetId,
        label: 'IMG_0042.jpg',
        projectId: null,
        revisionId: edit === 'photo_version' ? 'revision-1' : null,
        claimToken: null,
        claimedBy: null,
        settings: { edit },
        snapshot: {
          executor: 'job_queue',
          edit,
          assetId,
          job:
            edit === 'photo_version'
              ? { name: JobName.AssetDevelopRender, data: { id: 'revision-1' } }
              : { name: JobName.AssetEditThumbnailGeneration, data: { id: assetId } },
        },
        ...overrides,
      });

    beforeEach(() => {
      vi.mocked(repository.create).mockImplementation((value) =>
        Promise.resolve(operationStub({ ...(value as object), id: 'retry-1', status: MediaOperationStatus.Queued })),
      );
    });

    it('lists unfinished jobs first, so a reload finds every job still running', async () => {
      vi.mocked(repository.list).mockResolvedValue({ items: [], total: 0 });

      await sut.search(authStub.user1, {} as never);

      expect(repository.list).toHaveBeenCalledWith(expect.objectContaining({ unfinishedFirst: true }));
    });

    it.each(['photo_edit', 'video_edit', 'video_export'])('cancels a queued %s before it has a claim', async (edit) => {
      const queued = editStub(edit, { status: MediaOperationStatus.Queued, claimedBy: 'job-queue' });
      vi.mocked(repository.getForOwner).mockResolvedValue(queued);
      vi.mocked(repository.requestCancel).mockResolvedValue({ ...queued, status: MediaOperationStatus.Cancelled });

      const result = await sut.cancel(authStub.user1, queued.id);

      expect(repository.requestCancel).toHaveBeenCalledWith(queued.id, authStub.user1.user.id, undefined, true);
      expect(result.status).toBe(MediaOperationStatus.Cancelled);
    });

    it('refuses cancellation when the edit acquires a claim between the read and write', async () => {
      const queued = editStub('photo_edit', { status: MediaOperationStatus.Queued });
      vi.mocked(repository.getForOwner)
        .mockResolvedValueOnce(queued)
        .mockResolvedValueOnce({ ...queued, status: MediaOperationStatus.Preparing, claimToken: 'claim' });
      vi.mocked(repository.requestCancel).mockResolvedValue(undefined);

      await expect(sut.cancel(authStub.user1, queued.id)).rejects.toThrow(
        'This edit finishes once it has started and cannot be cancelled',
      );
      expect(repository.requestCancel).toHaveBeenCalledWith(queued.id, authStub.user1.user.id, undefined, true);
    });

    it('refuses to cancel a queued edit that still has a claim', async () => {
      const queued = editStub('photo_edit', { status: MediaOperationStatus.Queued, claimToken: 'claim' });
      vi.mocked(repository.getForOwner).mockResolvedValue(queued);

      await expect(sut.cancel(authStub.user1, queued.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.requestCancel).not.toHaveBeenCalled();
    });

    it.each(['photo_edit', 'video_edit', 'video_export'])('refuses to cancel a running %s', async (edit) => {
      vi.mocked(repository.getForOwner).mockResolvedValue(editStub(edit, { status: MediaOperationStatus.Rendering }));

      await expect(sut.cancel(authStub.user1, 'op')).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.requestCancel).not.toHaveBeenCalled();
    });

    it('cancels a photo version, whose render stops between stages', async () => {
      const running = editStub('photo_version', { status: MediaOperationStatus.Rendering });
      vi.mocked(repository.getForOwner).mockResolvedValue(running);
      vi.mocked(repository.requestCancel).mockResolvedValue({ ...running, status: MediaOperationStatus.Cancelling });

      const result = await sut.cancel(authStub.user1, running.id);

      expect(repository.requestCancel).toHaveBeenCalledWith(running.id, authStub.user1.user.id);
      expect(result.status).toBe(MediaOperationStatus.Cancelling);
    });

    it('retries a failed photo edit as a new row handed straight to the job queue', async () => {
      const failed = editStub('photo_edit');
      vi.mocked(repository.getForOwner).mockResolvedValue(failed);

      const result = await sut.retry(authStub.user1, failed.id);

      expect(repository.createRetry).toHaveBeenCalledWith(
        expect.objectContaining({
          retryOfId: failed.id,
          kind: MediaOperationKind.QuickEdit,
          assetId,
          snapshot: failed.snapshot,
          settings: failed.settings,
          claimedBy: 'job-queue',
        }),
      );
      expect(jobs.queue).toHaveBeenCalledWith({
        name: JobName.AssetEditThumbnailGeneration,
        data: { id: assetId, operationId: 'retry-1' },
      });
      expect(result.retryOfId).toBe(failed.id);
    });

    it('queues a photo version afresh before retrying its render', async () => {
      const failed = editStub('photo_version');
      vi.mocked(repository.getForOwner).mockResolvedValue(failed);
      develop.get.mockResolvedValue({
        id: 'revision-1',
        assetId,
        ownerId: authStub.user1.user.id,
        status: 'failed',
      });

      await sut.retry(authStub.user1, failed.id);

      expect(develop.update).toHaveBeenCalledWith('revision-1', {
        status: 'queued',
        progress: 0,
        error: null,
        cancelRequested: false,
        attempts: 0,
      });
      expect(develop.update.mock.invocationCallOrder[0]).toBeLessThan(jobs.queue.mock.invocationCallOrder[0]);
      expect(jobs.queue).toHaveBeenCalledWith({
        name: JobName.AssetDevelopRender,
        data: { id: 'revision-1', operationId: 'retry-1' },
      });
    });

    it('refuses to retry a photo version that is gone, someone else’s, or already rendering', async () => {
      const failed = editStub('photo_version');
      vi.mocked(repository.getForOwner).mockResolvedValue(failed);

      develop.get.mockResolvedValue(undefined);
      await expect(sut.retry(authStub.user1, failed.id)).rejects.toBeInstanceOf(BadRequestException);

      develop.get.mockResolvedValue({ id: 'revision-1', assetId, ownerId: 'someone-else', status: 'failed' });
      await expect(sut.retry(authStub.user1, failed.id)).rejects.toBeInstanceOf(BadRequestException);

      develop.get.mockResolvedValue({
        id: 'revision-1',
        assetId,
        ownerId: authStub.user1.user.id,
        status: 'rendering',
      });
      await expect(sut.retry(authStub.user1, failed.id)).rejects.toBeInstanceOf(BadRequestException);

      expect(develop.update).not.toHaveBeenCalled();
      expect(repository.createRetry).not.toHaveBeenCalled();
    });

    it('retries only a failed edit, and a cancelled photo version', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        editStub('video_edit', { status: MediaOperationStatus.Cancelled }),
      );
      await expect(sut.retry(authStub.user1, 'op')).rejects.toBeInstanceOf(BadRequestException);

      vi.mocked(repository.getForOwner).mockResolvedValue(
        editStub('photo_edit', { status: MediaOperationStatus.Completed }),
      );
      await expect(sut.retry(authStub.user1, 'op')).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.createRetry).not.toHaveBeenCalled();
    });

    it('needs the unlocked session to retry an edit of an item that is Locked now', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(editStub('photo_edit'));
      vi.mocked(repository.countLockedAssets).mockResolvedValue(1);

      await expect(sut.retry(authStub.user1, 'op')).rejects.toBeInstanceOf(ForbiddenException);
      expect(repository.createRetry).not.toHaveBeenCalled();
      expect(jobs.queue).not.toHaveBeenCalled();
    });

    it('answers a second retry with the one already queued, without queueing another job', async () => {
      const failed = editStub('photo_edit');
      vi.mocked(repository.getForOwner).mockResolvedValue(failed);
      vi.mocked(repository.getActiveRetry).mockResolvedValue(
        editStub('photo_edit', { id: 'retry-0', status: MediaOperationStatus.Queued, retryOfId: failed.id }),
      );

      const result = await sut.retry(authStub.user1, failed.id);

      expect(result.id).toBe('retry-0');
      expect(jobs.queue).not.toHaveBeenCalled();
    });

    it('withholds a Locked edit’s file name from a locked session, like every other job', async () => {
      vi.mocked(repository.list).mockResolvedValue({
        items: [editStub('photo_edit', { status: MediaOperationStatus.Rendering })],
        total: 1,
      });
      vi.mocked(repository.getLockedAssetIds).mockResolvedValue(new Set([assetId]));

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items[0]).toMatchObject({ withheld: true, label: '', assetId: null });
    });
  });

  describe('createBulk', () => {
    const assetIds = [newUuid(), newUuid(), newUuid()];

    beforeEach(() => {
      vi.mocked(repository.create).mockImplementation((value) =>
        Promise.resolve(operationStub({ ...value, status: MediaOperationStatus.Queued, progress: 0 } as never)),
      );
    });

    it('freezes the de-duplicated set, in order, as a queued local job', async () => {
      await sut.createBulk(authStub.user1, {
        action: MediaOperationBulkAction.Favorite,
        assetIds: [assetIds[0], assetIds[1], assetIds[0], assetIds[2]],
        submittedTotal: 4,
      });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: authStub.user1.user.id,
          kind: MediaOperationKind.Bulk,
          destination: MediaOperationDestination.Local,
          totalUnits: '3',
          snapshot: expect.objectContaining({
            action: MediaOperationBulkAction.Favorite,
            assetIds,
            submittedTotal: 4,
            truncated: false,
          }),
        }),
      );
    });

    it('answers a repeated request key with the job it already created', async () => {
      const existing = operationStub({ kind: MediaOperationKind.Bulk, status: MediaOperationStatus.Rendering });
      vi.mocked(repository.getBulkByRequestId).mockResolvedValue(existing);
      const requestId = newUuid();

      const result = await sut.createBulk(authStub.user1, {
        action: MediaOperationBulkAction.Archive,
        assetIds,
        requestId,
      });

      expect(repository.getBulkByRequestId).toHaveBeenCalledWith(authStub.user1.user.id, requestId);
      expect(repository.create).not.toHaveBeenCalled();
      expect(result.id).toBe(existing.id);
    });

    it('refuses a request key whose job belongs to another archive operation or direction (FL-32)', async () => {
      const archiveOperationId = newUuid();
      const existing = operationStub({
        kind: MediaOperationKind.Bulk,
        snapshot: { action: MediaOperationBulkAction.Archive, assetIds, payload: { archiveOperationId } },
      });
      vi.mocked(repository.getBulkByRequestId).mockResolvedValue(existing);
      const request = { action: MediaOperationBulkAction.Archive, assetIds, requestId: newUuid() };

      await expect(sut.createBulk(authStub.user1, request)).rejects.toBeInstanceOf(ConflictException);
      await expect(sut.createBulk(authStub.user1, request, { archiveOperationId: newUuid() })).rejects.toBeInstanceOf(
        ConflictException,
      );
      await expect(
        sut.createBulk(
          authStub.user1,
          { ...request, action: MediaOperationBulkAction.Unarchive },
          { archiveOperationId },
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(sut.createBulk(authStub.user1, request, { archiveOperationId })).resolves.toEqual(
        expect.objectContaining({ id: existing.id }),
      );
      // an ordinary job's key never answers for an archive operation
      vi.mocked(repository.getBulkByRequestId).mockResolvedValue(
        operationStub({
          kind: MediaOperationKind.Bulk,
          snapshot: { action: MediaOperationBulkAction.Archive, assetIds, payload: {} },
        }),
      );
      await expect(sut.createBulk(authStub.user1, request, { archiveOperationId })).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('queues Library Care actions only from Library Care, whose gates it cannot see (FL-69)', async () => {
      const payload = { mediaHealth: [{ assetId: assetIds[0], findingId: newUuid(), candidateId: newUuid() }] };
      const request = { action: MediaOperationBulkAction.RecoverDamagedMedia, assetIds: [assetIds[0]], payload };

      await expect(sut.createBulk(authStub.user1, request)).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.create).not.toHaveBeenCalled();

      await sut.createBulk(authStub.user1, request, { libraryCare: true });
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: MediaOperationKind.Bulk,
          snapshot: expect.objectContaining({ action: MediaOperationBulkAction.RecoverDamagedMedia, payload }),
        }),
      );
    });

    it('refuses an action that is missing its payload', async () => {
      await expect(
        sut.createBulk(authStub.user1, { action: MediaOperationBulkAction.AddToAlbum, assetIds }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('refuses a relative date shift that is not a whole number of minutes', async () => {
      await expect(
        sut.createBulk(authStub.user1, {
          action: MediaOperationBulkAction.ChangeDate,
          assetIds,
          payload: { dateMode: 'shift', minutes: 0 },
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses an album the account may not add to', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());

      await expect(
        sut.createBulk(authStub.user1, {
          action: MediaOperationBulkAction.AddToAlbum,
          assetIds,
          payload: { albumId: newUuid() },
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('refuses an API key that does not grant the action', async () => {
      const auth = { ...authStub.user1, apiKey: { id: newUuid(), permissions: [Permission.AssetRead] } };

      await expect(sut.createBulk(auth, { action: MediaOperationBulkAction.Delete, assetIds })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('records the submitting API key so the worker can re-check it', async () => {
      const apiKey = { id: newUuid(), permissions: [Permission.AssetDelete] };

      await sut.createBulk({ ...authStub.user1, apiKey }, { action: MediaOperationBulkAction.Delete, assetIds });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ apiKeyId: apiKey.id }) }),
      );
    });

    it('records the session and device that started the job (FL-2545)', async () => {
      const device = { deviceType: 'Chrome', deviceOS: 'macOS', via: 'home', ipPrefix: '192.168.1.0/24' };
      mocks.accountEvent.requestDetails.mockReturnValue(device);
      const session = { id: newUuid(), hasElevatedPermission: true };

      await sut.createBulk(
        { ...authStub.user1, session },
        { action: MediaOperationBulkAction.UnmarkSensitive, assetIds },
      );

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          snapshot: expect.objectContaining({ startedBy: { sessionId: session.id, ...device } }),
        }),
      );
    });

    it('refuses Locked items from a session that has not been unlocked', async () => {
      vi.mocked(repository.countLockedAssets).mockResolvedValue(1);

      await expect(
        sut.createBulk(authStub.user1, { action: MediaOperationBulkAction.Favorite, assetIds }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(repository.countLockedAssets).toHaveBeenCalledWith(authStub.user1.user.id, assetIds);
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('accepts Locked items from an unlocked session', async () => {
      vi.mocked(repository.countLockedAssets).mockResolvedValue(2);
      const auth = { ...authStub.user1, session: { id: newUuid(), hasElevatedPermission: true } };

      await sut.createBulk(auth, {
        action: MediaOperationBulkAction.ChangeLocation,
        assetIds,
        payload: { latitude: 1, longitude: 2 },
      });

      expect(repository.countLockedAssets).not.toHaveBeenCalled();
      expect(repository.create).toHaveBeenCalled();
    });

    it('never runs on a shared link', async () => {
      await expect(
        sut.createBulk(authStub.adminSharedLink, { action: MediaOperationBulkAction.Favorite, assetIds }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('bulk jobs', () => {
    const assetIds = [newUuid(), newUuid(), newUuid(), newUuid()];
    const bulkStub = (overrides: Partial<MediaOperation> = {}) =>
      operationStub({
        kind: MediaOperationKind.Bulk,
        status: MediaOperationStatus.Cancelled,
        snapshot: { action: MediaOperationBulkAction.Favorite, assetIds, payload: {}, truncated: true },
        result: {
          requested: 4,
          succeeded: 1,
          failed: 1,
          skipped: 0,
          items: [
            { id: assetIds[1], status: MediaOperationItemStatus.Failed, reasonKey: 'frameleaf_bulk_reason_failed' },
          ],
          itemsTruncated: false,
          inFlight: null,
        },
        processedUnits: 2,
        totalUnits: 4,
        ...overrides,
      });

    it('reports the running totals on the list', async () => {
      vi.mocked(repository.list).mockResolvedValue({ items: [bulkStub()], total: 1 });

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items[0].bulk).toEqual({
        action: MediaOperationBulkAction.Favorite,
        requested: 4,
        succeeded: 1,
        failed: 1,
        skipped: 0,
        snapshotTruncated: true,
        itemsTruncated: false,
        retried: 0,
      });
    });

    it('counts the items given their automatic retry, from the list’s trimmed result', async () => {
      vi.mocked(repository.list).mockResolvedValue({
        // The list query drops the retry ids and keeps their count.
        items: [bulkStub({ result: { requested: 4, succeeded: 3, retry: { total: 1, processed: 0 } } })],
        total: 1,
      });

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items[0].bulk?.retried).toBe(1);
    });

    it('says which items are still waiting for their automatic retry on the detail view', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        bulkStub({
          status: MediaOperationStatus.Queued,
          processedUnits: 4,
          result: {
            requested: 4,
            succeeded: 2,
            failed: 0,
            skipped: 0,
            items: [],
            retry: { ids: [assetIds[1], assetIds[3]], total: 2, processed: 1 },
          },
        }),
      );

      const result = await sut.get(authStub.user1, bulkStub().id);

      expect(result.bulkRetryPending).toEqual([assetIds[3]]);
    });

    it('leaves the retry list empty for every other kind', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub());

      await expect(sut.get(authStub.user1, operationStub().id)).resolves.toMatchObject({ bulkRetryPending: [] });
    });

    it('leaves the summary empty for every other kind', async () => {
      vi.mocked(repository.list).mockResolvedValue({ items: [operationStub()], total: 1 });

      const { items } = await sut.search(authStub.user1, {} as never);

      expect(items[0].bulk).toBeNull();
    });

    it('shows a count instead of the frozen id list on the detail view', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(bulkStub());

      const result = await sut.get(authStub.user1, bulkStub().id);

      expect(result.snapshot).not.toHaveProperty('assetIds');
      expect(result.snapshot.assetCount).toBe(4);
      expect(result.bulkItems).toEqual([
        {
          id: assetIds[1],
          status: MediaOperationItemStatus.Failed,
          reasonKey: 'frameleaf_bulk_reason_failed',
          message: null,
        },
      ]);
    });

    it('never names the photos of a duplicate decision job on the detail view (FL-61)', async () => {
      const groups = [
        { duplicateId: 'g1', decision: 'keepers', memberIds: [assetIds[0], assetIds[1]], keepAssetIds: [assetIds[0]] },
      ];
      vi.mocked(repository.getForOwner).mockResolvedValue(
        bulkStub({
          snapshot: {
            action: MediaOperationBulkAction.ResolveDuplicates,
            assetIds,
            payload: { duplicateGroups: groups },
          },
        }),
      );

      const result = await sut.get(authStub.user1, bulkStub().id);

      expect(result.snapshot.payload).toEqual({ groupCount: 1 });
      expect(JSON.stringify(result.snapshot)).not.toContain(assetIds[1]);
    });

    it("never names another account's copies of a physical deduplication plan on the detail view (FL-73)", async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        operationStub({
          kind: MediaOperationKind.PhysicalDeduplication,
          snapshot: {
            version: 1,
            planId: 'PD-ABCDEF12',
            reviewToken: 'cd'.repeat(32),
            items: [{ assetId: assetIds[1], originalPath: '/upload/jamie/private.jpg' }],
            retained: [{ assetId: assetIds[0], originalPath: '/upload/taylor/private.jpg' }],
            excludedRetainedAssetIds: [assetIds[2]],
          },
        }),
      );

      const result = await sut.get(authStub.user1, operationStub().id);

      expect(result.snapshot).toEqual({
        version: 1,
        planId: 'PD-ABCDEF12',
        copyCount: 1,
        retainedCount: 1,
        excludedCount: 1,
      });
      expect(JSON.stringify(result.snapshot)).not.toContain('private.jpg');
    });

    it('never copies a retired physical deduplication plan; identical files merge automatically (FL-413)', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        operationStub({ kind: MediaOperationKind.PhysicalDeduplication, status: MediaOperationStatus.Failed }),
      );

      await expect(sut.retry(authStub.user1, operationStub().id)).rejects.toThrow('Check again in Library care');
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('sends a Library Care relink, recovery or trash back to Library Care instead of copying it (FL-69)', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        bulkStub({
          snapshot: { action: MediaOperationBulkAction.TrashDamagedMedia, assetIds, payload: { mediaHealth: [] } },
        }),
      );

      await expect(sut.retry(authStub.user1, bulkStub().id)).rejects.toThrow('Library Care');
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('starts a Library Care scan or search again from Library Care only (FL-69)', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        operationStub({ kind: MediaOperationKind.MediaHealth, status: MediaOperationStatus.Failed }),
      );

      await expect(sut.retry(authStub.user1, operationStub().id)).rejects.toThrow('Library Care');
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('retries only the failed and unreached items, with lineage', async () => {
      const cancelled = bulkStub();
      vi.mocked(repository.getForOwner).mockResolvedValue(cancelled);
      vi.mocked(repository.create).mockImplementation((value) =>
        Promise.resolve(operationStub({ ...value, status: MediaOperationStatus.Queued } as never)),
      );

      await sut.retry(authStub.user1, cancelled.id);

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: MediaOperationKind.Bulk,
          retryOfId: cancelled.id,
          totalUnits: '3',
          snapshot: expect.objectContaining({ assetIds: [assetIds[1], assetIds[2], assetIds[3]], requestId: null }),
        }),
      );
    });

    it('moves a transactional archive’s link to its retry, so the retry can publish (FL-32)', async () => {
      const archiveOperationId = newUuid();
      const cancelled = bulkStub({
        snapshot: { action: MediaOperationBulkAction.Archive, assetIds, payload: { archiveOperationId } },
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(cancelled);
      vi.mocked(repository.create).mockImplementation((value) =>
        Promise.resolve(operationStub({ ...value, id: 'retry-job', status: MediaOperationStatus.Queued } as never)),
      );

      await sut.retry(authStub.user1, cancelled.id);

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ payload: { archiveOperationId } }) }),
      );
      expect(archiveOperations.relinkJob).toHaveBeenCalledWith(archiveOperationId, cancelled.id, 'retry-job');
    });

    it('includes a batch that was in flight when the job stopped, and items still waiting for their retry', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        bulkStub({
          status: MediaOperationStatus.Failed,
          processedUnits: 2,
          result: {
            requested: 4,
            succeeded: 1,
            failed: 0,
            skipped: 0,
            items: [],
            inFlight: { start: 2, size: 2 },
            retry: { ids: [assetIds[1]], total: 1, processed: 0 },
          },
        }),
      );
      vi.mocked(repository.create).mockImplementation((value) =>
        Promise.resolve(operationStub({ ...value, status: MediaOperationStatus.Queued } as never)),
      );

      await sut.retry(authStub.user1, bulkStub().id);

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          snapshot: expect.objectContaining({ assetIds: [assetIds[1], assetIds[2], assetIds[3]] }),
        }),
      );
    });

    it('carries a relative shift’s recorded starting dates over to the retry', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        bulkStub({
          status: MediaOperationStatus.Failed,
          snapshot: {
            action: MediaOperationBulkAction.ChangeDate,
            assetIds,
            payload: { dateMode: 'shift', minutes: 60 },
            truncated: false,
          },
          processedUnits: 2,
          result: {
            requested: 4,
            succeeded: 2,
            failed: 0,
            skipped: 0,
            items: [],
            inFlight: { start: 2, size: 2 },
            shiftFrom: { [assetIds[2]]: '2026-01-01T10:00:00.000Z', [assetIds[3]]: null },
          },
        }),
      );
      vi.mocked(repository.create).mockImplementation((value) =>
        Promise.resolve(operationStub({ ...value, status: MediaOperationStatus.Queued } as never)),
      );

      await sut.retry(authStub.user1, bulkStub().id);

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          totalUnits: '2',
          result: expect.objectContaining({
            shiftFrom: { [assetIds[2]]: '2026-01-01T10:00:00.000Z', [assetIds[3]]: null },
          }),
        }),
      );
    });

    it('retries a completed job that had failures inside it', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        bulkStub({ status: MediaOperationStatus.Completed, processedUnits: 4 }),
      );
      vi.mocked(repository.create).mockImplementation((value) =>
        Promise.resolve(operationStub({ ...value, status: MediaOperationStatus.Queued } as never)),
      );

      await sut.retry(authStub.user1, bulkStub().id);

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ snapshot: expect.objectContaining({ assetIds: [assetIds[1]] }) }),
      );
    });

    it('answers a second retry with the one still running', async () => {
      const running = operationStub({ kind: MediaOperationKind.Bulk, status: MediaOperationStatus.Queued });
      vi.mocked(repository.getForOwner).mockResolvedValue(bulkStub());
      vi.mocked(repository.getActiveRetry).mockResolvedValue(running);

      const result = await sut.retry(authStub.user1, bulkStub().id);

      expect(repository.create).not.toHaveBeenCalled();
      expect(result.id).toBe(running.id);
    });

    it('refuses to retry a job with nothing left to do', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(
        bulkStub({
          status: MediaOperationStatus.Completed,
          processedUnits: 4,
          result: { requested: 4, succeeded: 4, failed: 0, skipped: 0, items: [], itemsTruncated: false },
        }),
      );

      await expect(sut.retry(authStub.user1, bulkStub().id)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses to retry a bulk job that is still running', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(bulkStub({ status: MediaOperationStatus.Rendering }));

      await expect(sut.retry(authStub.user1, bulkStub().id)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('dismiss', () => {
    it('refuses to clear a running job', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub());

      await expect(sut.dismiss(authStub.user1, operationStub().id)).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.dismiss).not.toHaveBeenCalled();
    });

    it('clears a finished job', async () => {
      vi.mocked(repository.getForOwner).mockResolvedValue(operationStub({ status: MediaOperationStatus.Failed }));

      await sut.dismiss(authStub.user1, operationStub().id);

      expect(repository.dismiss).toHaveBeenCalledWith(operationStub().id, authStub.user1.user.id);
      expect(repository.dismiss).toHaveBeenCalledOnce();
    });

    it('names the render of a saved export, and clears both together (FL-2511)', async () => {
      const publication = operationStub({
        kind: MediaOperationKind.StudioExportPublish,
        status: MediaOperationStatus.Completed,
        snapshot: {
          kind: 'studio-export-publish',
          versionId: 'version',
          renderOperationId: 'render',
          projectId: 'project',
          revision: 1,
        },
      });
      vi.mocked(repository.getForOwner).mockResolvedValue(publication);
      expect(mapOperation(publication).renderOperationId).toBe('render');
      expect(mapOperation(operationStub()).renderOperationId).toBeNull();

      await sut.dismiss(authStub.user1, publication.id);

      expect(vi.mocked(repository.dismiss).mock.calls).toEqual([
        [publication.id, authStub.user1.user.id],
        ['render', authStub.user1.user.id],
      ]);
    });
  });

  describe('Studio export sourceEpochs privacy', () => {
    it.each([MediaOperationKind.StudioExport, MediaOperationKind.StudioExportPublish])(
      'withholds %s when a sourceEpochs asset is Locked and strips sourceEpochs from snapshot details',
      async (kind) => {
        const lockedAssetId = '0195e2a0-0000-4000-8000-000000000099';
        const publicAssetId = '0195e2a0-0000-4000-8000-000000000098';
        const operation = operationStub({
          kind,
          label: 'Private reel',
          snapshot: {
            kind: kind === MediaOperationKind.StudioExportPublish ? 'studio-export-publish' : 'studio-export',
            engineDigest: 'abc',
            sourceEpochs: [
              { assetId: lockedAssetId, epoch: '1' },
              { assetId: publicAssetId, epoch: '2' },
            ],
          },
        });
        vi.mocked(repository.getForOwner).mockResolvedValue(operation);
        vi.mocked(repository.getCheckpoints).mockResolvedValue([]);
        vi.mocked(repository.getLockedAssetIds).mockResolvedValue(new Set([lockedAssetId]));

        const lockedView = await sut.get(authStub.user1, operation.id);

        expect(repository.getLockedAssetIds).toHaveBeenCalledWith(
          authStub.user1.user.id,
          expect.arrayContaining([lockedAssetId, publicAssetId]),
        );
        expect(lockedView.withheld).toBe(true);
        expect(lockedView.label).toBe('');
        expect(lockedView.snapshot).toEqual({});

        const elevatedAuth = {
          ...authStub.user1,
          session: { id: 'session-1', hasElevatedPermission: true },
        } as typeof authStub.user1;
        const unlockedView = await sut.get(elevatedAuth, operation.id);

        expect(unlockedView.withheld).toBe(false);
        expect(unlockedView.label).toBe('Private reel');
        expect(unlockedView.snapshot).toEqual({
          kind: kind === MediaOperationKind.StudioExportPublish ? 'studio-export-publish' : 'studio-export',
          engineDigest: 'abc',
          sourceCount: 2,
        });
        expect(unlockedView.snapshot).not.toHaveProperty('sourceEpochs');
      },
    );
  });

  describe('getStatistics', () => {
    it('returns counts without any owner or media detail', async () => {
      vi.mocked(repository.getAggregates).mockResolvedValue([
        {
          kind: MediaOperationKind.StudioExport,
          status: MediaOperationStatus.Rendering,
          destination: MediaOperationDestination.FrameleafCloud,
          count: 3,
          oldestQueuedAt: new Date('2026-09-22T09:00:00.000Z'),
        },
        {
          kind: MediaOperationKind.Restoration,
          status: MediaOperationStatus.Failed,
          destination: MediaOperationDestination.Local,
          count: 2,
          oldestQueuedAt: null,
        },
      ]);
      vi.mocked(repository.getUnreleasedRemoteOperations).mockResolvedValue([operationStub()]);

      const result = await sut.getStatistics();

      expect(result.active).toBe(3);
      expect(result.failed).toBe(2);
      expect(result.unreleasedRemote).toBe(1);
      for (const bucket of result.buckets) {
        expect(bucket).not.toHaveProperty('ownerId');
        expect(bucket).not.toHaveProperty('label');
        expect(bucket).not.toHaveProperty('assetId');
      }
    });
  });
});

describe('studioWorkOf (FL-637)', () => {
  const job = (kind: string, snapshot: unknown) => ({ kind, snapshot }) as unknown as MediaOperation;

  it('names a Studio clip job that shares the transcription kind by its snapshot', () => {
    expect(studioWorkOf(job('studio_transcription', { kind: 'studio-voice-cleanup' }))).toBe('voice-cleanup');
    expect(studioWorkOf(job('studio_transcription', { kind: 'studio-stabilise' }))).toBe('stabilise');
    expect(studioWorkOf(job('studio_transcription', { kind: 'studio-transcription' }))).toBeNull();
    expect(studioWorkOf(job('studio_transcription', null))).toBeNull();
    expect(studioWorkOf(job('studio_export', { kind: 'studio-voice-cleanup' }))).toBeNull();
    expect(studioWorkOf(job('studio_transcription', { kind: 'toString' }))).toBeNull();
  });
});
