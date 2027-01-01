import {
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  MemoryExportFormat,
  MemoryExportStatus,
  Permission,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MediaOperationService } from 'src/services/media-operation.service.js';
import { RUNNING_OPERATIONS_LIMIT, RunningJobService } from 'src/services/running-job.service.js';
import { ACTIVE_MEDIA_OPERATION_STATUSES } from 'src/utils/media-operation.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, getMocks } from 'test/utils.js';

const operationStub = (overrides: Partial<MediaOperation> = {}): MediaOperation =>
  ({
    id: '0195e2a0-0000-7000-8000-000000000001',
    ownerId: authStub.user1.user.id,
    kind: MediaOperationKind.Bulk,
    status: MediaOperationStatus.Rendering,
    destination: MediaOperationDestination.Local,
    destinationDetail: null,
    label: 'Favorite 120 items',
    assetId: null,
    resultAssetId: null,
    retryOfId: null,
    projectId: null,
    revisionId: null,
    snapshot: { action: 'favorite' },
    settings: {},
    estimate: null,
    result: null,
    progress: 25,
    processedUnits: '30',
    totalUnits: '120',
    attempt: 1,
    maxAttempts: 3,
    autoRetries: 0,
    retryAt: null,
    claimToken: 'claim-token',
    claimedBy: 'worker-1',
    claimExpiresAt: null,
    heartbeatAt: null,
    cancelRequestedAt: null,
    cancelAcknowledgedAt: null,
    pauseRequestedAt: null,
    remoteJobId: null,
    remoteReleasedAt: null,
    error: null,
    errorCode: null,
    startedAt: new Date('2026-09-23T09:50:00.000Z'),
    finishedAt: null,
    dismissedAt: null,
    createdAt: new Date('2026-09-23T09:49:00.000Z'),
    updatedAt: new Date('2026-09-23T09:59:00.000Z'),
    updateId: 'update-id',
    ...overrides,
  }) as unknown as MediaOperation;

const exportRun = (overrides: Record<string, unknown> = {}) => ({
  id: newUuid(),
  ownerId: authStub.user1.user.id,
  memoryId: newUuid(),
  title: 'Summer 2026',
  format: MemoryExportFormat.Archive,
  status: MemoryExportStatus.Running,
  assetIds: [] as string[],
  assetCount: 40,
  processedAssets: 12,
  path: null,
  sizeInBytes: null,
  error: null,
  cancelRequestedAt: null,
  startedAt: new Date('2026-09-23T09:55:00.000Z'),
  finishedAt: null,
  expiresAt: null,
  createdAt: new Date('2026-09-23T09:54:00.000Z'),
  updatedAt: new Date('2026-09-23T09:56:00.000Z'),
  ...overrides,
});

const idle = {
  active: 0,
  waiting: 0,
  processed: 0,
  startedAt: null,
  lastProgressAt: null,
  workerAvailable: true,
  delayed: 0,
  paused: 0,
  blocked: 0,
  retrying: 0,
  noDispatchBacklog: false,
  items: null,
};

describe(RunningJobService.name, () => {
  let sut: RunningJobService;
  let mocks: ServiceMocks;
  let operations: MediaOperationRepository;

  beforeEach(() => {
    mocks = getMocks();
    operations = {
      list: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      getLockedAssetIds: vi.fn().mockResolvedValue(new Set()),
    } as unknown as MediaOperationRepository;
    mocks.memory.searchExports.mockResolvedValue([]);
    mocks.job.observeQueueRun.mockResolvedValue(idle);
    mocks.job.getPausedQueues.mockResolvedValue(new Set());
    mocks.job.getQueuesWithUnfinishedWork.mockResolvedValue(new Set(Object.values(QueueName)));
    // The real service over a mocked repository: the summary must read jobs exactly as Activity does.
    const operationService = new MediaOperationService(
      mocks.logger as never,
      operations,
      mocks.access as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    sut = new RunningJobService(
      mocks.logger as never,
      mocks.job as never,
      operationService,
      mocks.memory as never,
      mocks.config as never,
      mocks.systemMetadata as never,
      mocks.speech as never,
    );
  });

  describe('spoken words (FL-2491)', () => {
    const counts = { done: 40, waiting: 6, failed: 1, perHour: 4 };

    it('shows an administrator the counts, paused or held for the night', async () => {
      mocks.speech.serverCounts.mockResolvedValue(counts);
      mocks.job.getPausedQueues.mockResolvedValue(new Set(['spokenWords']));
      await expect(sut.getRunning(authStub.admin)).resolves.toMatchObject({
        spokenWords: { ...counts, isPaused: true },
      });

      mocks.job.getPausedQueues.mockResolvedValue(new Set());
      mocks.job.getQueueSchedule.mockResolvedValue(new Date(Date.now() + 60_000));
      mocks.systemMetadata.get.mockImplementation((key: SystemMetadataKey) =>
        Promise.resolve(
          key === SystemMetadataKey.OvernightSequence
            ? { run: null, nights: [], quiet: { holding: ['spokenWords'] } }
            : null,
        ),
      );
      await expect(sut.getRunning(authStub.admin)).resolves.toMatchObject({
        spokenWords: { isPaused: false, heldForNight: true, resumesAt: expect.any(String) },
      });
      // the counts look through every library: one read serves the next few seconds
      expect(mocks.speech.serverCounts).toHaveBeenCalledTimes(1);
    });

    it('is part of "everything is paused", where somebody uses it', async () => {
      const queues = Object.values(QueueName).filter((name) => name !== QueueName.BackgroundTask);
      mocks.job.getPausedQueues.mockResolvedValue(new Set(queues));
      mocks.speech.serverCounts.mockResolvedValue(counts);
      await expect(sut.getRunning(authStub.admin)).resolves.toMatchObject({ allPaused: false });
      mocks.job.getPausedQueues.mockResolvedValue(new Set([...queues, 'spokenWords']));
      await expect(sut.getRunning(authStub.admin)).resolves.toMatchObject({ allPaused: true });
    });

    it('is not a reason to say something runs while nobody uses it', async () => {
      const queues = Object.values(QueueName).filter((name) => name !== QueueName.BackgroundTask);
      mocks.job.getPausedQueues.mockResolvedValue(new Set(queues));
      mocks.speech.serverCounts.mockResolvedValue(null);
      await expect(sut.getRunning(authStub.admin)).resolves.toMatchObject({ allPaused: true });
    });

    it('does not take "could not be read" for "nobody uses it" or "not paused"', async () => {
      const queues = Object.values(QueueName).filter((name) => name !== QueueName.BackgroundTask);
      mocks.job.getPausedQueues.mockResolvedValue(new Set(queues));
      mocks.speech.serverCounts.mockRejectedValue(new Error('timeout'));
      const unread = await sut.getRunning(authStub.admin);
      expect(unread.allPaused).toBe(false);
      expect(unread).not.toHaveProperty('spokenWords');

      mocks.speech.serverCounts.mockResolvedValue(counts);
      mocks.job.getPausedQueues.mockRejectedValue(new Error('timeout'));
      const unknown = await sut.getRunning(authStub.admin);
      expect(unknown.allPaused).toBe(false);
      expect(unknown).not.toHaveProperty('spokenWords');
    });

    it('counts again only while a video is being listened to, and once after', async () => {
      vi.useFakeTimers();
      try {
        mocks.speech.serverCounts.mockResolvedValue(counts);
        const after = async (seconds: number) => {
          await vi.advanceTimersByTimeAsync(seconds * 1000);
          await sut.getRunning(authStub.admin);
          return mocks.speech.serverCounts.mock.calls.length;
        };
        expect(await after(0)).toBe(1);
        expect(await after(16)).toBe(1);
        expect(await after(16)).toBe(1);
        mocks.speech.isWorking.mockResolvedValue(true);
        expect(await after(16)).toBe(2);
        expect(await after(16)).toBe(3);
        mocks.speech.isWorking.mockResolvedValue(false);
        expect(await after(16)).toBe(4);
        expect(await after(16)).toBe(4);
        expect(await after(120)).toBe(5);
      } finally {
        vi.useRealTimers();
      }
    });

    it('tells nobody else, and says nothing while nobody uses it', async () => {
      mocks.speech.serverCounts.mockResolvedValue(counts);
      expect(await sut.getRunning(authStub.user1)).not.toHaveProperty('spokenWords');
      expect(mocks.speech.serverCounts).not.toHaveBeenCalled();
      mocks.speech.serverCounts.mockResolvedValue(null);
      expect(await sut.getRunning(authStub.admin)).not.toHaveProperty('spokenWords');
    });
  });

  describe('the viewer’s own work', () => {
    it('reads only the signed-in account’s unfinished operations, paused ones included', async () => {
      vi.mocked(operations.list).mockResolvedValue({
        items: [operationStub(), operationStub({ status: MediaOperationStatus.Paused })],
        total: 2,
      });

      const result = await sut.getRunning(authStub.user1);

      expect(operations.list).toHaveBeenCalledWith({
        ownerId: authStub.user1.user.id,
        statuses: ACTIVE_MEDIA_OPERATION_STATUSES,
        includeDismissed: false,
        take: RUNNING_OPERATIONS_LIMIT,
        skip: 0,
        // Internal kinds (spoken-word transcription) never reach the public Activity list.
        publicOnly: true,
      });
      expect(ACTIVE_MEDIA_OPERATION_STATUSES).toContain(MediaOperationStatus.Paused);
      expect(result.operations.map((operation) => operation.status)).toEqual([
        MediaOperationStatus.Rendering,
        MediaOperationStatus.Paused,
      ]);
      expect(result.operations[0]).toMatchObject({ pausable: true, processedUnits: '30', totalUnits: '120' });
      expect(result.operations[0]).not.toHaveProperty('claimToken');
    });

    it('withholds a Locked asset id from a session that has not unlocked it (FL-34)', async () => {
      const lockedId = newUuid();
      vi.mocked(operations.list).mockResolvedValue({
        items: [operationStub({ kind: MediaOperationKind.Restoration, assetId: lockedId })],
        total: 1,
      });
      vi.mocked(operations.getLockedAssetIds).mockResolvedValue(new Set([lockedId]));

      const result = await sut.getRunning(authStub.user1);

      expect(operations.getLockedAssetIds).toHaveBeenCalledWith(authStub.user1.user.id, [lockedId]);
      expect(result.operations[0].assetId).toBeNull();
    });

    it('includes the account’s highlight exports that are still being written', async () => {
      mocks.memory.searchExports.mockResolvedValue([exportRun()] as never);

      const result = await sut.getRunning(authStub.user1);

      expect(mocks.memory.searchExports).toHaveBeenCalledWith(authStub.user1.user.id, {
        status: [MemoryExportStatus.Pending, MemoryExportStatus.Running, MemoryExportStatus.Cancelling],
      });
      expect(result.memoryExports).toHaveLength(1);
      expect(result.memoryExports[0]).toMatchObject({ assetCount: 40, processedAssets: 12 });
    });

    it('leaves highlight exports out for an API key that may not read memories', async () => {
      const auth = { ...authStub.user1, apiKey: { id: 'key', permissions: [Permission.AssetRead] } } as never;

      const result = await sut.getRunning(auth);

      expect(mocks.memory.searchExports).not.toHaveBeenCalled();
      expect(result.memoryExports).toEqual([]);
    });
  });

  describe('server queues', () => {
    it('never reads the server queues for somebody who is not an administrator', async () => {
      const result = await sut.getRunning(authStub.user1);

      expect(result.queues).toEqual([]);
      expect(result.canManageQueues).toBe(false);
      expect(mocks.job.observeQueueRun).not.toHaveBeenCalled();
      expect(mocks.job.getPausedQueues).not.toHaveBeenCalled();
    });

    it('never reads them for an administrator’s API key that may not read queues', async () => {
      const auth = { ...authStub.admin, apiKey: { id: 'key', permissions: [Permission.AssetRead] } } as never;

      const result = await sut.getRunning(auth);

      expect(result.canManageQueues).toBe(false);
      expect(mocks.job.observeQueueRun).not.toHaveBeenCalled();
    });

    it('shows an administrator every queue with work, with the progress of its run', async () => {
      mocks.job.observeQueueRun.mockImplementation((name: QueueName) =>
        Promise.resolve(
          name === QueueName.ThumbnailGeneration
            ? { ...idle, active: 4, waiting: 96, processed: 300, startedAt: new Date('2026-09-23T09:40:00.000Z') }
            : idle,
        ),
      );

      const result = await sut.getRunning(authStub.admin);

      expect(result.canManageQueues).toBe(true);
      expect(result.queues).toEqual([
        {
          name: QueueName.ThumbnailGeneration,
          isPaused: false,
          canPause: true,
          active: 4,
          waiting: 96,
          processed: 300,
          total: 400,
          startedAt: '2026-09-23T09:40:00.000Z',
          unavailable: false,
          state: 'running',
          noDispatchBacklog: false,
          lastProgressAt: null,
        },
      ]);
      expect(mocks.job.observeQueueRun).toHaveBeenCalledTimes(Object.values(QueueName).length);
    });

    it('shows a paused queue that is holding work, so it can be resumed', async () => {
      mocks.job.observeQueueRun.mockImplementation((name: QueueName) =>
        Promise.resolve(name === QueueName.SmartSearch ? { ...idle, waiting: 12, startedAt: new Date() } : idle),
      );
      mocks.job.getPausedQueues.mockResolvedValue(new Set([QueueName.SmartSearch]));

      const result = await sut.getRunning(authStub.admin);

      expect(result.queues).toEqual([expect.objectContaining({ name: QueueName.SmartSearch, isPaused: true })]);
    });

    it('says when quiet hours closed a queue for the night, and when it starts again (FL-711)', async () => {
      vi.useFakeTimers({ now: new Date('2026-10-31T03:28:00.000Z'), toFake: ['Date'] });
      mocks.systemMetadata.get.mockImplementation((key: SystemMetadataKey) =>
        Promise.resolve(
          key === SystemMetadataKey.OvernightSequence
            ? { run: null, nights: [], quiet: { holding: [QueueName.VideoConversion, QueueName.SmartSearch] } }
            : key === SystemMetadataKey.SystemConfig
              ? {
                  nightlyTasks: { startTime: '00:00', days: [0, 1, 2, 3, 4, 5, 6] },
                  server: { timeZone: 'America/Edmonton' },
                }
              : null,
        ),
      );
      mocks.job.observeQueueRun.mockImplementation((name: QueueName) =>
        Promise.resolve(
          name === QueueName.VideoConversion || name === QueueName.ThumbnailGeneration
            ? { ...idle, waiting: 3, startedAt: new Date() }
            : idle,
        ),
      );
      // FL-1265: quiet hours close the queue (job_queue."closedUntil"); they don't pause it.
      mocks.job.getPausedQueues.mockResolvedValue(new Set());
      mocks.job.getQueueSchedule.mockResolvedValue(new Date('2026-10-31T06:00:00.000Z'));

      const result = await sut.getRunning(authStub.admin);
      // Once the window opens the queue runs again, even before quiet hours forget they held it.
      mocks.job.getQueueSchedule.mockResolvedValue(new Date('2026-10-31T03:00:00.000Z'));
      const opened = await sut.getRunning(authStub.admin);
      vi.useRealTimers();

      expect(opened.queues[1]).toMatchObject({ name: QueueName.VideoConversion, state: 'waiting' });
      expect(opened.queues[1]).not.toHaveProperty('heldForNight');

      expect(result.queues).toEqual([
        expect.objectContaining({ name: QueueName.ThumbnailGeneration, isPaused: false }),
        expect.objectContaining({
          name: QueueName.VideoConversion,
          isPaused: false,
          state: 'paused',
          heldForNight: true,
          resumesAt: '2026-10-31T06:00:00.000Z',
        }),
      ]);
      expect(result.queues[0]).not.toHaveProperty('heldForNight');
    });

    it('marks a queue that cannot be paused', async () => {
      mocks.job.observeQueueRun.mockImplementation((name: QueueName) =>
        Promise.resolve(name === QueueName.BackgroundTask ? { ...idle, active: 1, startedAt: new Date() } : idle),
      );

      const result = await sut.getRunning(authStub.admin);

      expect(result.queues).toEqual([expect.objectContaining({ name: QueueName.BackgroundTask, canPause: false })]);
    });

    it('reads the queues a few at a time, so one summary cannot exhaust the database pool', async () => {
      // The pool has 10 connections and refuses a 65th waiter (DATABASE_MAX_WAITERS). Reading every queue at
      // once queued ~50 reads per summary, so two panels polling together made every other request fail with 500.
      let inFlight = 0;
      let peak = 0;
      const read =
        <T>(value: T) =>
        async () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 1));
          inFlight--;
          return value;
        };
      mocks.job.observeQueueRun.mockImplementation(read(idle));
      mocks.job.isPaused.mockImplementation(read(false));
      mocks.job.getPausedQueues.mockImplementation(read(new Set<string>()));

      await sut.getRunning(authStub.admin);

      expect(mocks.job.observeQueueRun).toHaveBeenCalledTimes(Object.values(QueueName).length);
      expect(mocks.job.getPausedQueues).toHaveBeenCalledOnce();
      expect(mocks.job.isPaused).not.toHaveBeenCalled();
      expect(peak).toBeLessThanOrEqual(4);
    });

    it('shares one queue read between summaries asked for at the same moment', async () => {
      const [first, second] = await Promise.all([sut.getRunning(authStub.admin), sut.getRunning(authStub.admin)]);

      expect(first.queues).toEqual(second.queues);
      expect(mocks.job.getPausedQueues).toHaveBeenCalledOnce();
      expect(mocks.job.observeQueueRun).toHaveBeenCalledTimes(Object.values(QueueName).length);

      await sut.getRunning(authStub.admin);

      expect(mocks.job.getPausedQueues).toHaveBeenCalledTimes(2);
    });

    it('reports every queue unavailable when the paused flags cannot be read', async () => {
      vi.mocked(operations.list).mockResolvedValue({ items: [operationStub()], total: 1 });
      mocks.job.getPausedQueues.mockRejectedValue(new Error('private database diagnostic'));

      const result = await sut.getRunning(authStub.admin);

      expect(result.queues).toHaveLength(Object.values(QueueName).length);
      expect(result.queues.every((queue) => queue.unavailable && !queue.canPause)).toBe(true);
      expect(mocks.job.observeQueueRun).not.toHaveBeenCalled();
      expect(result.operations).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain('private database diagnostic');
    });

    it('skips observeQueueRun for idle queues reported by getQueuesWithUnfinishedWork', async () => {
      mocks.job.getQueuesWithUnfinishedWork.mockResolvedValue(new Set([QueueName.ThumbnailGeneration]));
      mocks.job.observeQueueRun.mockResolvedValue({
        ...idle,
        active: 2,
        waiting: 8,
        processed: 10,
        startedAt: new Date('2026-09-23T09:40:00.000Z'),
      });

      const result = await sut.getRunning(authStub.admin);

      expect(mocks.job.getQueuesWithUnfinishedWork).toHaveBeenCalledExactlyOnceWith(Object.values(QueueName));
      expect(mocks.job.observeQueueRun).toHaveBeenCalledExactlyOnceWith(QueueName.ThumbnailGeneration);
      expect(result.queues).toEqual([expect.objectContaining({ name: QueueName.ThumbnailGeneration, active: 2 })]);
    });

    it('leaves out work held for a feature that is switched off, but not work still running (FL-1872)', async () => {
      mocks.systemMetadata.get.mockImplementation((key: SystemMetadataKey) =>
        Promise.resolve(
          key === SystemMetadataKey.SystemConfig
            ? { machineLearning: { facialRecognition: { enabled: false } } }
            : null,
        ),
      );
      mocks.job.getPausedQueues.mockResolvedValue(new Set([QueueName.FacialRecognition, QueueName.SmartSearch]));
      mocks.job.observeQueueRun.mockImplementation((name: QueueName) =>
        Promise.resolve(
          name === QueueName.FacialRecognition || name === QueueName.SmartSearch
            ? { ...idle, waiting: 1, startedAt: new Date() }
            : name === QueueName.FaceDetection
              ? { ...idle, active: 1, waiting: 2, startedAt: new Date() }
              : idle,
        ),
      );
      const run = (id: string, pausedQueues: QueueName[], waiting = 0) => ({
        id,
        kind: pausedQueues[0],
        createdAt: new Date(),
        finishedAt: null,
        active: 0,
        waiting,
        delayed: 0,
        blocked: 0,
        retrying: 0,
        paused: 1,
        pausedQueues,
      });
      mocks.job.listRuns.mockResolvedValue([
        run('faces-only', [QueueName.FacialRecognition]),
        run('faces-and-waiting', [QueueName.FacialRecognition], 1),
        run('faces-and-search', [QueueName.FacialRecognition, QueueName.SmartSearch]),
      ] as never);

      const result = await sut.getRunning(authStub.admin);

      // the paused face job is gone; the search queue (feature on) and the face job already running stay
      expect(result.queues.map(({ name, state }) => [name, state])).toEqual([
        [QueueName.FaceDetection, 'running'],
        [QueueName.SmartSearch, 'paused'],
      ]);
      expect(result.durableRuns?.map(({ id }) => id)).toEqual(['faces-and-waiting', 'faces-and-search']);
    });

    it('reports an unavailable queue without losing the viewer’s other work', async () => {
      vi.mocked(operations.list).mockResolvedValue({ items: [operationStub()], total: 1 });
      mocks.job.observeQueueRun.mockImplementation((name: QueueName) =>
        name === QueueName.Ocr ? Promise.reject(new Error('private database diagnostic')) : Promise.resolve(idle),
      );

      const result = await sut.getRunning(authStub.admin);

      expect(result.queues).toEqual([
        expect.objectContaining({ name: QueueName.Ocr, unavailable: true, state: 'unavailable', canPause: false }),
      ]);
      expect(result.operations).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain('private database diagnostic');
    });
  });
  describe('durable run authority is separate from queue authority', () => {
    it('never reads runs for another account or an administrator key without JobRead', async () => {
      await sut.getRunning(authStub.user1);
      const auth = { ...authStub.admin, apiKey: { id: 'key', permissions: [Permission.QueueRead] } } as never;
      const result = await sut.getRunning(auth);
      expect(result.canManageQueues).toBe(true);
      expect(result.canReadJobRuns).toBe(false);
      expect(result.durableRuns).toEqual([]);
      expect(mocks.job.listRuns).not.toHaveBeenCalled();
    });
    it('reads durable summaries for JobRead without reading queues for a key lacking QueueRead', async () => {
      const auth = { ...authStub.admin, apiKey: { id: 'key', permissions: [Permission.JobRead] } } as never;
      const result = await sut.getRunning(auth);
      expect(result.canReadJobRuns).toBe(true);
      expect(result.canManageQueues).toBe(false);
      expect(mocks.job.listRuns).toHaveBeenCalledWith(25, 0);
      expect(mocks.job.observeQueueRun).not.toHaveBeenCalled();
    });
    it('keeps own work when the durable history lookup fails and does not expose diagnostics', async () => {
      vi.mocked(operations.list).mockResolvedValue({ items: [operationStub()], total: 1 });
      mocks.job.listRuns.mockRejectedValue(new Error('secret payload diagnostics'));
      const result = await sut.getRunning(authStub.admin);
      expect(result.operations).toHaveLength(1);
      expect(result.durableRunsUnavailable).toBe(true);
      expect(result.canReadJobRuns).toBe(true);
      expect(JSON.stringify([result, mocks.logger.warn.mock.calls])).not.toContain('secret payload diagnostics');
    });
  });
});
