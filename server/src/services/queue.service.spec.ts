import * as nestCommon from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SystemConfig, defaults } from 'src/dtos/config.dto.js';
import {
  AssetType,
  CronJob,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  MetadataKey,
  MlDestinationKind,
  MlWorkload,
  QueueCommand,
  QueueJobStatus,
  QueueJobWorkerKind,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { QueueService as QueueSvc } from 'src/services/queue.service.js';
import { SystemConfigService } from 'src/services/system-config.service.js';
import { SCHEDULE_LOCK_INTERVAL_MS } from 'src/utils/schedule-lock.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import * as smallFactoryMod from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { BadRequestException } = nestCommon;
const { factory } = smallFactoryMod;
describe('QueueService', suiteBlock_1);
function suiteBlock_1() {
  let sut: QueueSvc, mocks: ServiceMocks;
  let service: QueueSvc, deps: ServiceMocks;
  const initHarness = () => {
    const harness = newTestService(QueueSvc);
    sut = service = harness.sut;
    mocks = deps = harness.mocks;
    deps.config.getWorker.mockReturnValue(FrameleafWorker.Microservices);
  };
  beforeEach(initHarness);

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }
  it('starts jobs only after the settings reached every service', () => {
    const priorityOf = (method: object) =>
      new Reflector().get<{ priority?: number }>(MetadataKey.EventConfig, method as never).priority ?? 0;

    sut.onBootstrap();
    expect(mocks.job.setup).toHaveBeenCalledOnce();
    expect(mocks.job.startWorkers).not.toHaveBeenCalled();

    sut.onSettingsReady();
    expect(mocks.job.startWorkers).toHaveBeenCalledOnce();
    expect(priorityOf(sut.onSettingsReady)).toBeGreaterThan(priorityOf(SystemConfigService.prototype.onBootstrap));
  });

  describe('onShutdown (FL-291)', () => {
    it('stops the workers, handing back what is still running, whoever closes the app', async () => {
      mocks.job.stopWorkers.mockResolvedValue();
      mocks.config.getEnv.mockReturnValue(
        mockEnvData({ shutdown: { graceMs: 12_000, deadlineMs: 20_000, workerDeadlineMs: 19_000 } }),
      );

      await sut.onShutdown();

      expect(mocks.job.teardown).toHaveBeenCalledOnce();
      expect(mocks.job.stopWorkers).toHaveBeenCalledWith(12_000);
    });
  });

  describe('the overnight schedule', () => {
    it('takes the schedule over when its lock is free, and works only while it holds it', async () => {
      vi.useFakeTimers();
      mocks.cron.create.mockReturnValue();
      mocks.job.queue.mockResolvedValue();
      try {
        mocks.database.tryLock.mockResolvedValue(false);
        mocks.config.getWorker.mockReturnValue(FrameleafWorker.Api);
        mocks.config.getEnv.mockReturnValue(mockEnvData({}));
        mocks.job.stopWorkers.mockResolvedValue();
        await sut.onConfigInit({ newConfig: defaults });
        expect(mocks.cron.create).not.toHaveBeenCalled();

        mocks.database.tryLock.mockResolvedValue(true);
        await vi.advanceTimersByTimeAsync(SCHEDULE_LOCK_INTERVAL_MS);
        expect(mocks.cron.create).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: CronJob.NightlyJobs }),
        );

        const { onTick } = mocks.cron.create.mock.calls[0][0];
        mocks.database.holdsLock.mockResolvedValue(true);
        mocks.job.queue.mockClear();
        onTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: JobName.OvernightSequence }),
        );

        mocks.database.holdsLock.mockResolvedValue(false);
        mocks.database.tryLock.mockResolvedValue(false);
        onTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.job.queue).toHaveBeenCalledTimes(1);

        await sut.onShutdown();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('live concurrency and capacity configuration updates', suiteBlock_3);
  function suiteBlock_3() {
    it('re-applies per-queue concurrency across all 25 queues', specCase_4);
    function specCase_4() {
      const priorConfig = {} as SystemConfig;
      service.onConfigUpdate({ newConfig: defaults, oldConfig: priorConfig });

      expect(deps.job.setConcurrency).toHaveBeenCalledTimes(25);
      for (const [callIndex, queue, concurrency] of [
        [5, QueueName.FacialRecognition, 4],
        [7, QueueName.DuplicateDetection, 1],
        [8, QueueName.VideoDuplicateDetection, 1],
        [9, QueueName.BackgroundTask, 5],
        [10, QueueName.StorageTemplateMigration, 1],
      ] as const) {
        expect(deps.job.setConcurrency).toHaveBeenNthCalledWith(callIndex, queue, concurrency);
      }
    }

    it('applies the job capacity setting live (FL-1265)', () => {
      sut.onConfigUpdate({ newConfig: { ...defaults, job: { ...defaults.job, capacity: 12 } }, oldConfig: defaults });

      expect(mocks.job.setExecutionCapacity).toHaveBeenCalledWith(12);
    });
  }
  describe('nightly maintenance jobs', suiteBlock_5);
  function suiteBlock_5() {
    beforeEach(() => {
      mocks.job.queueSelection.mockImplementation((_name, selection) => {
        if (typeof selection === 'function') selection(null);
        return Promise.resolve({ runId: factory.uuid(), inserted: 0 });
      });
      mocks.assetJob.selectionForUnfinished.mockReturnValue({} as never);
      mocks.job.getQueueName.mockReturnValue(QueueName.BackgroundTask);
      mocks.systemMetadata.set.mockResolvedValue();
    });

    it('reconciles missing outputs even on nights without the tidy-up', async () => {
      mocks.job.queueSelection.mockImplementation((_name, selection) => {
        if (typeof selection === 'function') selection(null);
        return Promise.resolve({ runId: factory.uuid(), inserted: 3 });
      });
      await sut.handleNightlyJobs({ cleanup: false });

      expect(mocks.assetJob.selectionForUnfinished.mock.calls.map(([name]) => name)).toEqual([
        JobName.AssetExtractMetadata,
        JobName.AssetGenerateThumbnails,
        JobName.AssetEncodeVideo,
        JobName.SmartSearch,
        JobName.AssetDetectFaces,
        JobName.Ocr,
      ]);
      for (const name of [JobName.AssetExtractMetadata, JobName.AssetGenerateThumbnails]) {
        expect(mocks.job.queueSelection).toHaveBeenCalledWith(
          name,
          expect.any(Function),
          { reconcileUnfinished: true },
          1000,
        );
      }
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.ProcessingReconcileLastRun, {
        completedAt: expect.any(String),
        metadata: 3,
        thumbnails: 3,
        video: 3,
        search: 3,
        faces: 3,
        text: 3,
      });
    });

    it('only reconciles local processing when machine learning is off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ machineLearning: { enabled: false } });
      await sut.handleNightlyJobs();
      expect(mocks.assetJob.selectionForUnfinished.mock.calls.map(([name]) => name)).toEqual([
        JobName.AssetExtractMetadata,
        JobName.AssetGenerateThumbnails,
        JobName.AssetEncodeVideo,
      ]);
    });

    it('leaves unfinished work alone when the overnight setting is off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ nightlyTasks: { reprocessUnfinished: false } });
      await sut.handleNightlyJobs();
      expect(mocks.job.queueSelection).not.toHaveBeenCalled();
    });

    it('queues the full sequence of nightly cleanup and maintenance jobs', specCase_6);
    async function specCase_6() {
      await service.handleNightlyJobs();

      const nightlyBatch = [
        ...[
          JobName.AssetDeleteCheck,
          JobName.UserDeleteCheck,
          JobName.PersonCleanup,
          JobName.MemoryCleanup,
          JobName.SessionCleanup,
          JobName.HlsSessionCleanup,
          JobName.AuditTableCleanup,
          JobName.NotificationsCleanup,
        ].map((name) => ({ name })),
        { name: JobName.LibraryDeleteCheck, data: {} },
        ...[JobName.MemoryGenerate, JobName.UserSyncUsage].map((name) => ({ name })),
        { data: { force: false, nightly: true }, name: JobName.FacialRecognitionQueueAll },
        { name: JobName.FaceEyeScoreQueueAll, data: {} },
        { name: JobName.AutoStackQueueAll },
        { name: JobName.AnalyticsCollect },
        { name: JobName.PushBackupStaleCheck },
        { name: JobName.UserAccessEnd },
        { name: JobName.LegacyClaimRelease },
        { name: JobName.PrintOrderSync },
      ];
      expect(deps.job.queueAll).toHaveBeenCalledWith(nightlyBatch);
    }

    it('queues missing thumbnails itself when the unfinished-work check is off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ nightlyTasks: { reprocessUnfinished: false } });

      await sut.handleNightlyJobs();

      expect(mocks.job.queueAll).toHaveBeenCalledWith(
        expect.arrayContaining([{ name: JobName.AssetGenerateThumbnailsQueueAll, data: { force: false } }]),
      );
    });

    it('leaves the analytics collector out when local metrics are off (FL-71)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ analytics: { enabled: false, historyDays: 730 } });

      await sut.handleNightlyJobs();

      expect(mocks.job.queueAll).toHaveBeenCalledWith(expect.not.arrayContaining([{ name: JobName.AnalyticsCollect }]));
    });

    it('leaves Trash alone while emptying it is off (FL-363)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ nightlyTasks: { emptyTrash: false } });

      await sut.handleNightlyJobs();

      const [jobs] = mocks.job.queueAll.mock.calls[0];
      expect(jobs).not.toContainEqual({ name: JobName.AssetDeleteCheck });
      expect(jobs).not.toContainEqual({ name: JobName.UserDeleteCheck });
      expect(jobs).toContainEqual({ name: JobName.PersonCleanup });
    });

    it('queues only the nightly counts on a night the tidy-up does not run (FL-363)', async () => {
      await sut.handleNightlyJobs({ cleanup: false });

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AnalyticsCollect },
        { name: JobName.PushBackupStaleCheck },
        { name: JobName.UserAccessEnd },
        { name: JobName.LegacyClaimRelease },
        { name: JobName.PrintOrderSync },
      ]);
    });
  }
  describe('queue status snapshots', suiteBlock_7);
  function suiteBlock_7() {
    it('reports durable unfinished work even with an empty execution buffer', async () => {
      const statistics = factory.queueStatistics();
      mocks.job.getJobCounts.mockResolvedValue(statistics);
      mocks.job.isPaused.mockResolvedValue(true);
      mocks.job.hasUnfinishedWork.mockResolvedValue(true);

      await expect(sut.get(factory.auth(), QueueName.Library)).resolves.toEqual({
        name: QueueName.Library,
        isPaused: true,
        statistics,
        hasUnfinishedWork: true,
      });
      expect(mocks.job.hasUnfinishedWork).toHaveBeenCalledExactlyOnceWith(QueueName.Library);
    });

    it('reads paused and unfinished state once for every queue, not once per queue', async () => {
      const statistics = factory.queueStatistics();
      mocks.job.getJobCountsForDisplay.mockResolvedValue(statistics);
      mocks.job.getPausedQueues.mockResolvedValue(new Set([QueueName.Library]));
      mocks.job.getQueuesWithUnfinishedWork.mockResolvedValue(new Set([QueueName.SmartSearch]));

      const queues = await sut.getAll(factory.auth());

      expect(queues).toHaveLength(Object.values(QueueName).length);
      expect(queues.find(({ name }) => name === QueueName.Library)).toEqual({
        name: QueueName.Library,
        isPaused: true,
        statistics,
        hasUnfinishedWork: false,
      });
      expect(queues.find(({ name }) => name === QueueName.SmartSearch)).toMatchObject({
        isPaused: false,
        hasUnfinishedWork: true,
      });
      expect(mocks.job.getPausedQueues).toHaveBeenCalledOnce();
      expect(mocks.job.getQueuesWithUnfinishedWork).toHaveBeenCalledExactlyOnceWith(Object.values(QueueName));
      expect(mocks.job.isPaused).not.toHaveBeenCalled();
      expect(mocks.job.hasUnfinishedWork).not.toHaveBeenCalled();
    });

    it('bounds queue snapshots to four and retains queue order', async () => {
      const names = Object.values(QueueName);
      const releases: (() => void)[] = [];
      let active = 0;
      let maximum = 0;
      mocks.job.getJobCountsForDisplay.mockImplementation(async () => {
        maximum = Math.max(maximum, ++active);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        active--;
        return factory.queueStatistics();
      });
      mocks.job.isPaused.mockResolvedValue(false);
      mocks.job.hasUnfinishedWork.mockResolvedValue(false);
      const result = sut.getAll(factory.auth());
      for (let offset = 0; offset < names.length; offset += 4) {
        await vi.waitFor(() => expect(releases).toHaveLength(Math.min(offset + 4, names.length)));
        expect(maximum).toBeLessThanOrEqual(4);
        for (const release of releases.slice(offset, offset + 4).toReversed()) {
          release();
        }
      }
      expect((await result).map(({ name }) => name)).toEqual(names);
      expect(maximum).toBe(4);
    });

    it('settles its admitted snapshot batch before propagating an error and starts no later batch', async () => {
      const error = new Error('database unavailable');
      const releases: (() => void)[] = [];
      mocks.job.getJobCountsForDisplay.mockImplementation(async (name) => {
        if (name === Object.values(QueueName)[0]) {
          throw error;
        }
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return factory.queueStatistics();
      });
      mocks.job.isPaused.mockResolvedValue(false);
      mocks.job.hasUnfinishedWork.mockResolvedValue(false);
      let returned = false;
      const result = sut.getAll(factory.auth()).catch((error_) => {
        returned = true;
        throw error_;
      });
      const rejected = expect(result).rejects.toBe(error);
      await vi.waitFor(() => expect(releases).toHaveLength(3));
      expect(returned).toBe(false);
      for (const release of releases) {
        release();
      }
      await rejected;
      expect(mocks.job.getJobCountsForDisplay).toHaveBeenCalledTimes(4);
    });

    it('maps every QueueName into the legacy status map', specCase_8);
    async function specCase_8() {
      const counts = factory.queueStatistics({ active: 1 });
      const entry = { jobCounts: counts, queueStatus: { isActive: true, isPaused: true } };
      mocks.job.getJobCountsForDisplay.mockResolvedValue(counts);
      mocks.job.getPausedQueues.mockResolvedValue(new Set(Object.values(QueueName)));
      const expectedMap = Object.fromEntries(Object.values(QueueName).map((name) => [name, entry]));
      await expect(sut.getAllLegacy(factory.auth())).resolves.toEqual(expectedMap);
    }
  }
  describe('queue commands', suiteBlock_9);
  function suiteBlock_9() {
    it('pauses the requested queue on Pause command', specCase_10);
    async function specCase_10() {
      deps.job.getJobCounts.mockResolvedValue(factory.queueStatistics());
      await service.runCommandLegacy(QueueName.MetadataExtraction, { command: QueueCommand.Pause, force: false });
      expect(deps.job.pause).toHaveBeenCalledWith(QueueName.MetadataExtraction);
    }
    it('resumes the requested queue, clears its schedule, and emits QueueResumed', specCase_11);
    async function specCase_11() {
      deps.job.getJobCounts.mockResolvedValue(factory.queueStatistics());
      await service.runCommandLegacy(QueueName.MetadataExtraction, { command: QueueCommand.Resume, force: false });

      expect(deps.job.resume).toHaveBeenCalledWith(QueueName.MetadataExtraction);
      expect(deps.job.setQueueSchedule).toHaveBeenCalledWith(QueueName.MetadataExtraction, null);
      expect(deps.event.emit).toHaveBeenCalledWith('QueueResumed', { queue: QueueName.MetadataExtraction });
    }
    it('stops quiet hours holding a queue the administrator resumes (FL-711)', async () => {
      mocks.job.getJobCounts.mockResolvedValue(factory.queueStatistics());
      mocks.systemMetadata.get.mockResolvedValue({
        run: null,
        nights: [],
        quiet: { holding: [QueueName.VideoConversion, QueueName.SmartSearch] },
      });

      await sut.update(authStub.admin, QueueName.VideoConversion, { isPaused: false });

      expect(mocks.job.resume).toHaveBeenCalledWith(QueueName.VideoConversion);
      expect(mocks.job.setQueueSchedule).toHaveBeenCalledWith(QueueName.VideoConversion, null);
      expect(mocks.event.emit).toHaveBeenCalledWith('QueueResumed', { queue: QueueName.VideoConversion });
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.OvernightSequence, {
        run: null,
        nights: [],
        quiet: { holding: [QueueName.SmartSearch] },
      });
    });

    it('pauses and resumes finding spoken words like a queue (FL-2491)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        run: null,
        nights: [],
        quiet: { holding: ['spokenWords', QueueName.SmartSearch] },
      });
      await sut.updateSpokenWords(true);
      expect(mocks.job.pause).toHaveBeenCalledWith('spokenWords');

      await sut.updateSpokenWords(false);
      expect(mocks.job.resume).toHaveBeenCalledWith('spokenWords');
      expect(mocks.job.setQueueSchedule).toHaveBeenCalledWith('spokenWords', null);
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.OvernightSequence, {
        run: null,
        nights: [],
        quiet: { holding: [QueueName.SmartSearch] },
      });
      expect(mocks.event.emit).not.toHaveBeenCalledWith('QueueResumed', expect.anything());
    });

    it('pauses and resumes everything, finding spoken words included (FL-2491)', async () => {
      mocks.job.getPausedQueues.mockResolvedValue(new Set([QueueName.SmartSearch]));
      await sut.updateAll(true);
      const paused = mocks.job.pause.mock.calls.map(([name]) => name);
      expect(paused).toEqual(expect.arrayContaining([QueueName.ThumbnailGeneration, 'spokenWords']));
      expect(paused).not.toContain(QueueName.SmartSearch);
      // the server's own upkeep cannot be paused
      expect(paused).not.toContain(QueueName.BackgroundTask);

      mocks.job.getPausedQueues.mockResolvedValue(new Set([QueueName.SmartSearch, 'spokenWords']));
      await sut.updateAll(false);
      expect(mocks.job.resume.mock.calls).toEqual([[QueueName.SmartSearch], ['spokenWords']]);
    });

    it('takes up a resume that broke off half way, and starts nothing that only waits for the night (FL-2491)', async () => {
      const state = { run: null, nights: [], quiet: { holding: [QueueName.SmartSearch, QueueName.Ocr] } };
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(key === SystemMetadataKey.OvernightSequence ? (state as never) : null),
      );
      const paused = new Set<string>([QueueName.SmartSearch]);
      mocks.job.getPausedQueues.mockImplementation(() => Promise.resolve(new Set(paused)));
      mocks.job.resume.mockImplementation((name) => Promise.resolve(void paused.delete(name)));
      mocks.job.setQueueSchedule.mockRejectedValueOnce(new Error('connection lost'));
      await expect(sut.updateAll(false)).rejects.toThrow('connection lost');

      await sut.updateAll(false);
      expect(mocks.job.setQueueSchedule.mock.calls).toEqual([
        [QueueName.SmartSearch, null],
        [QueueName.SmartSearch, null],
      ]);
      expect(mocks.job.resume.mock.calls).toEqual([[QueueName.SmartSearch]]);
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.OvernightSequence, {
        ...state,
        quiet: { holding: [QueueName.Ocr] },
      });
    });

    it('resumes a held queue under the quiet hours lock, after its hold is released (FL-711)', async () => {
      mocks.job.getJobCounts.mockResolvedValue(factory.queueStatistics());
      mocks.systemMetadata.get.mockResolvedValue({
        run: null,
        nights: [],
        quiet: { holding: [QueueName.VideoConversion] },
      });
      const calls: string[] = [];
      let locked = false;
      mocks.database.withLock.mockImplementation(async (lock, fn) => {
        calls.push(`lock:${lock}`);
        locked = true;
        try {
          return await fn();
        } finally {
          locked = false;
          calls.push('unlock');
        }
      });
      mocks.job.resume.mockImplementation(() => {
        calls.push(`resume:${locked}`);
        return Promise.resolve();
      });
      mocks.job.setQueueSchedule.mockImplementation(() => {
        calls.push(`open:${locked}`);
        return Promise.resolve();
      });
      mocks.systemMetadata.set.mockImplementation(() => {
        calls.push(`release:${locked}`);
        return Promise.resolve();
      });

      await sut.runCommandLegacy(QueueName.VideoConversion, { command: QueueCommand.Resume, force: false });

      expect(calls).toEqual([
        `lock:${DatabaseLock.OvernightSequenceRun}`,
        'open:true',
        'release:true',
        'resume:true',
        'unlock',
      ]);
    });

    it('does not resume a queue when the quiet hours lock cannot be taken', async () => {
      mocks.database.withLock.mockRejectedValue(new Error('lock failed'));

      await expect(sut.update(authStub.admin, QueueName.VideoConversion, { isPaused: false })).rejects.toThrow(
        'lock failed',
      );

      expect(mocks.job.resume).not.toHaveBeenCalled();
      expect(mocks.job.setQueueSchedule).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalledWith('QueueResumed', expect.anything());
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('leaves the quiet hours record alone when the resumed queue is not held', async () => {
      mocks.job.getJobCounts.mockResolvedValue(factory.queueStatistics());
      mocks.systemMetadata.get.mockResolvedValue({ run: null, nights: [], quiet: { holding: null } });

      await sut.runCommandLegacy(QueueName.VideoConversion, { command: QueueCommand.Resume, force: false });

      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('empties the target queue on Empty command', specCase_12);
    async function specCase_12() {
      deps.job.getJobCounts.mockResolvedValue(factory.queueStatistics());
      await service.runCommandLegacy(QueueName.MetadataExtraction, { command: QueueCommand.Empty, force: false });
      expect(deps.job.empty).toHaveBeenCalledWith(QueueName.MetadataExtraction);
    }
    it('rejects starting a queue that already has active work', specCase_13);
    async function specCase_13() {
      deps.job.isActive.mockResolvedValue(true);
      const attempt = service.runCommandLegacy(QueueName.VideoConversion, {
        command: QueueCommand.Start,
        force: false,
      });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.job.queueAll).not.toHaveBeenCalled();
    }
    it('creates a run and queues video conversion on Start', specCase_14);
    async function specCase_14() {
      deps.job.isActive.mockResolvedValue(false);
      deps.job.getJobCounts.mockResolvedValue(factory.queueStatistics());
      const outcome = await service.runCommandLegacy(QueueName.VideoConversion, {
        command: QueueCommand.Start,
        force: false,
      });
      expect(outcome).toMatchObject({ runId: 'test-run' });
      expect(deps.job.createRun).toHaveBeenCalledWith(
        QueueName.VideoConversion,
        { force: false },
        expect.any(Function),
      );
      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.AssetEncodeVideoQueueAll, data: { force: false } });
    }
    it.each([
      {
        queue: QueueName.StorageTemplateMigration,
        force: false,
        expected: { name: JobName.StorageTemplateMigration },
      },
      {
        queue: QueueName.SmartSearch,
        force: false,
        expected: { name: JobName.SmartSearchQueueAll, data: { force: false } },
      },
      {
        queue: QueueName.VideoDuplicateDetection,
        force: true,
        expected: { name: JobName.AssetVideoFingerprintQueueAll, data: { force: true } },
      },
      {
        queue: QueueName.MetadataExtraction,
        force: false,
        expected: { name: JobName.AssetExtractMetadataQueueAll, data: { force: false } },
      },
      {
        queue: QueueName.Sidecar,
        force: false,
        expected: { name: JobName.SidecarQueueAll, data: { force: false } },
      },
      {
        queue: QueueName.ThumbnailGeneration,
        force: false,
        expected: { name: JobName.AssetGenerateThumbnailsQueueAll, data: { force: false } },
      },
      {
        queue: QueueName.FaceDetection,
        force: false,
        expected: { name: JobName.AssetDetectFacesQueueAll, data: { force: false } },
      },
      {
        queue: QueueName.FacialRecognition,
        force: false,
        expected: { name: JobName.FacialRecognitionQueueAll, data: { force: false } },
      },
      {
        queue: QueueName.BackupDatabase,
        force: false,
        expected: { name: JobName.DatabaseBackup, data: { force: false } },
      },
      {
        queue: QueueName.MediaHealth,
        force: false,
        expected: { name: JobName.MediaHealthScanMissing, data: { force: false } },
      },
    ])('dispatches the Start job for $queue (force=$force)', async ({ queue, force, expected }) => {
      deps.job.isActive.mockResolvedValue(false);
      deps.job.getJobCounts.mockResolvedValue(factory.queueStatistics());

      await service.runCommandLegacy(queue, { command: QueueCommand.Start, force });

      expect(deps.job.queue).toHaveBeenCalledWith(expected);
    });

    it('queues NSFW detection when enabled in config', async () => {
      deps.job.isActive.mockResolvedValue(false);
      deps.job.getJobCounts.mockResolvedValue(factory.queueStatistics());
      deps.systemMetadata.get.mockResolvedValue({
        machineLearning: { nsfwDetection: { enabled: true }, imageDescription: { enabled: false } },
      });

      await service.runCommandLegacy(QueueName.NsfwDetection, { command: QueueCommand.Start, force: false });

      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.NsfwDetectionQueueAll, data: { force: false } });
    });

    it('queues image description when enabled in config', async () => {
      deps.job.isActive.mockResolvedValue(false);
      deps.job.getJobCounts.mockResolvedValue(factory.queueStatistics());
      deps.systemMetadata.get.mockResolvedValue({
        machineLearning: { nsfwDetection: { enabled: false }, imageDescription: { enabled: true } },
      });

      await service.runCommandLegacy(QueueName.ImageDescription, { command: QueueCommand.Start, force: true });

      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.ImageDescriptionQueueAll, data: { force: true } });
    });

    it('rejects starting image description when disabled in config', async () => {
      deps.job.isActive.mockResolvedValue(false);
      deps.systemMetadata.get.mockResolvedValue({
        machineLearning: { nsfwDetection: { enabled: true }, imageDescription: { enabled: false } },
      });

      const attempt = service.runCommandLegacy(QueueName.ImageDescription, {
        command: QueueCommand.Start,
        force: false,
      });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.job.queue).not.toHaveBeenCalled();
    });

    it('rejects Start on non-startable queues such as BackgroundTask', specCase_15);
    async function specCase_15() {
      deps.job.isActive.mockResolvedValue(false);
      const attempt = service.runCommandLegacy(QueueName.BackgroundTask, {
        command: QueueCommand.Start,
        force: false,
      });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      expect(deps.job.queue).not.toHaveBeenCalled();
      expect(deps.job.queueAll).not.toHaveBeenCalled();
    }
  }

  describe('searchJobs (FL-71 Account and Worker columns)', () => {
    beforeEach(() => {
      mocks.mlDestination.getDesktopJobNames.mockResolvedValue(new Map());
    });

    const assetId = '6f1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a01';
    const personId = '0f1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a02';
    const ownerId = 'af1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a03';
    const job = (overrides: Record<string, unknown> = {}) => ({
      id: '1',
      name: JobName.SmartSearch,
      timestamp: 1,
      data: { id: assetId },
      status: QueueJobStatus.Waiting,
      ...overrides,
    });

    it('keeps internal landmark inference jobs out of the public queue response', async () => {
      mocks.job.searchJobs.mockResolvedValue([job({ name: JobName.LandmarkInfer })]);
      mocks.user.getJobSubjectOwners.mockResolvedValue([]);
      await expect(sut.searchJobs(factory.auth(), QueueName.BackgroundTask, {})).resolves.toEqual([]);
      expect(mocks.job.searchJobs).toHaveBeenCalledWith(QueueName.BackgroundTask, {}, undefined, true);
      expect(mocks.user.getJobSubjectOwners).not.toHaveBeenCalled();
    });

    it('names the server as the worker of a queue that does not call machine learning', async () => {
      mocks.job.searchJobs.mockResolvedValue([job({ name: JobName.AssetGenerateThumbnails })]);
      mocks.user.getJobSubjectOwners.mockResolvedValue([{ subjectId: assetId, ownerId, ownerName: 'Ada' }]);

      await expect(sut.searchJobs(factory.auth(), QueueName.ThumbnailGeneration, {})).resolves.toEqual([
        expect.objectContaining({
          name: JobName.AssetGenerateThumbnails,
          account: { id: ownerId, name: 'Ada' },
          worker: { kind: QueueJobWorkerKind.Server, name: null },
        }),
      ]);
      expect(mocks.mlDestination.getRoute).not.toHaveBeenCalled();
      expect(mocks.mlDestination.getLatestJobDestinations).not.toHaveBeenCalled();
    });

    it('names the routed destination for a waiting job and the accounted one for a finished job', async () => {
      mocks.job.searchJobs.mockResolvedValue([
        job({ id: '1', status: QueueJobStatus.Waiting }),
        job({ id: '2', status: QueueJobStatus.Failed, data: { id: personId } }),
      ]);
      mocks.user.getJobSubjectOwners.mockResolvedValue([]);
      mocks.mlDestination.getRoute.mockResolvedValue({
        workload: MlWorkload.Clip,
        destinationId: mlDestinationStub.local.id,
        modelId: null,
        updatedAt: new Date(),
      });
      mocks.mlDestination.getById.mockResolvedValue(mlDestinationStub.local);
      mocks.mlDestination.getLatestJobDestinations.mockResolvedValue([
        {
          jobId: personId,
          jobName: JobName.SmartSearch,
          destinationKind: MlDestinationKind.FrameleafCloud,
          destinationName: 'Frameleaf Cloud',
        },
      ]);

      const result = await sut.searchJobs(factory.auth(), QueueName.SmartSearch, {});

      expect(mocks.mlDestination.getRoute).toHaveBeenCalledWith(MlWorkload.Clip);
      expect(mocks.mlDestination.getLatestJobDestinations).toHaveBeenCalledWith([personId], [JobName.SmartSearch]);
      expect(result[0].worker).toEqual({ kind: QueueJobWorkerKind.Local, name: mlDestinationStub.local.name });
      expect(result[1].worker).toEqual({ kind: QueueJobWorkerKind.FrameleafCloud, name: 'Frameleaf Cloud' });
      expect(result[0]).not.toHaveProperty('account');
      expect(result[0]).not.toHaveProperty('status');
    });

    it('names the Frameleaf Desktop running a job now (FL-2537)', async () => {
      mocks.job.searchJobs.mockResolvedValue([
        job({ id: '1', status: QueueJobStatus.Active }),
        job({ id: '2', status: QueueJobStatus.Active }),
        job({ id: '3', status: QueueJobStatus.Waiting }),
      ]);
      mocks.user.getJobSubjectOwners.mockResolvedValue([]);
      mocks.mlDestination.getRoute.mockResolvedValue(undefined);
      mocks.mlDestination.getLatestJobDestinations.mockResolvedValue([]);
      mocks.mlDestination.getDesktopJobNames.mockResolvedValue(new Map([['1', 'Office PC']]));

      const result = await sut.searchJobs(factory.auth(), QueueName.SmartSearch, {});

      expect(mocks.mlDestination.getDesktopJobNames).toHaveBeenCalledWith(['1', '2']);
      expect(result.map(({ worker }) => worker.desktopName)).toEqual(['Office PC', undefined, undefined]);
    });

    it('only looks up the uuids a job names, and falls back to the server without a route', async () => {
      mocks.job.searchJobs.mockResolvedValue([job({ data: { id: 'not-a-uuid', userId: ownerId.toUpperCase() } })]);
      mocks.user.getJobSubjectOwners.mockResolvedValue([{ subjectId: ownerId, ownerId, ownerName: 'Ada' }]);
      mocks.mlDestination.getRoute.mockResolvedValue(undefined);

      const [result] = await sut.searchJobs(factory.auth(), QueueName.SmartSearch, {});

      expect(mocks.user.getJobSubjectOwners).toHaveBeenCalledWith([ownerId]);
      expect(result.account).toEqual({ id: ownerId, name: 'Ada' });
      expect(result.worker).toEqual({ kind: QueueJobWorkerKind.Server, name: null });
    });

    it('returns nothing without looking anything up for an empty queue', async () => {
      mocks.job.searchJobs.mockResolvedValue([]);

      await expect(sut.searchJobs(factory.auth(), QueueName.SmartSearch, {})).resolves.toEqual([]);
      expect(mocks.user.getJobSubjectOwners).not.toHaveBeenCalled();
    });
  });

  describe('retryFailedJobs', () => {
    it('reports actual admitted retries rather than the number of failed and needs-attention rows', async () => {
      mocks.job.retryFailed.mockResolvedValue(3);
      await expect(sut.retryFailedJobs(factory.auth(), QueueName.SmartSearch)).resolves.toEqual({ count: 3 });
      expect(mocks.job.retryFailed).toHaveBeenCalledWith(QueueName.SmartSearch);
    });
    it('reports zero when no failed work can be safely replayed', async () => {
      mocks.job.retryFailed.mockResolvedValue(0);
      await expect(sut.retryFailedJobs(factory.auth(), QueueName.SmartSearch)).resolves.toEqual({ count: 0 });
    });
  });

  describe('one job at a time (approved design, 2026-11-04)', () => {
    const jobId = '9a1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a01';
    const assetId = '9a1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a02';

    it('retries one failed job and refuses one that cannot run again', async () => {
      mocks.job.retryFailed.mockResolvedValueOnce(1);
      await sut.retryJob(factory.auth(), QueueName.FaceDetection, jobId);
      expect(mocks.job.retryFailed).toHaveBeenCalledWith(QueueName.FaceDetection, jobId);
      mocks.job.retryFailed.mockResolvedValueOnce(0);
      await expect(sut.retryJob(factory.auth(), QueueName.FaceDetection, jobId)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('starts one waiting job now and refuses one that is not waiting', async () => {
      mocks.job.startNow.mockResolvedValueOnce(true);
      await sut.startJob(factory.auth(), QueueName.Ocr, jobId);
      expect(mocks.job.startNow).toHaveBeenCalledWith(QueueName.Ocr, jobId);
      mocks.job.startNow.mockResolvedValueOnce(false);
      await expect(sut.startJob(factory.auth(), QueueName.Ocr, jobId)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('runs a task on one item: queues its job for that item and starts it now', async () => {
      mocks.asset.getById.mockResolvedValue({ id: assetId, type: AssetType.Image } as never);
      mocks.job.findOpenJob.mockResolvedValueOnce(undefined).mockResolvedValue({ id: jobId, active: false });
      mocks.job.startNow.mockResolvedValue(true);
      await sut.runOne(factory.auth(), QueueName.ThumbnailGeneration, { assetId });
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.AssetGenerateThumbnails, data: { id: assetId } });
      expect(mocks.job.findOpenJob).toHaveBeenCalledWith(
        QueueName.ThumbnailGeneration,
        JobName.AssetGenerateThumbnails,
        assetId,
      );
      expect(mocks.job.startNow).toHaveBeenCalledWith(QueueName.ThumbnailGeneration, jobId);
    });

    it('counts the item’s job as started when it is already running (FL-1249)', async () => {
      mocks.asset.getById.mockResolvedValue({ id: assetId, type: AssetType.Image } as never);
      mocks.job.findOpenJob.mockResolvedValue({ id: jobId, active: true });
      await expect(sut.runOne(factory.auth(), QueueName.ThumbnailGeneration, { assetId })).resolves.toBeUndefined();
      // no second copy queued beside the running one
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.startNow).not.toHaveBeenCalled();
      mocks.job.findOpenJob.mockResolvedValue(undefined);
      await expect(sut.runOne(factory.auth(), QueueName.ThumbnailGeneration, { assetId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it.each([
      [QueueName.SmartSearch, JobName.SmartSearch],
      [QueueName.DuplicateDetection, JobName.AssetDetectDuplicates],
      [QueueName.ImageDescription, JobName.ImageDescription],
    ])("runs Library care's Redo one and Check one photo on %s (approved design, 2026-11-04)", async (queue, job) => {
      mocks.asset.getById.mockResolvedValue({ id: assetId, type: AssetType.Image } as never);
      mocks.job.findOpenJob.mockResolvedValueOnce(undefined).mockResolvedValue({ id: 'job-1', active: false });
      mocks.job.startNow.mockResolvedValue(true);
      await sut.runOne(factory.auth(), queue, { assetId });
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: job, data: { id: assetId } });
      expect(mocks.job.startNow).toHaveBeenCalledWith(queue, 'job-1');
    });

    it('runs on one item only for the tasks that work one item at a time, videos only for playback and photos only for Locked content', async () => {
      await expect(sut.runOne(factory.auth(), QueueName.Library, { assetId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      mocks.asset.getById.mockResolvedValue({ id: assetId, type: AssetType.Image } as never);
      await expect(sut.runOne(factory.auth(), QueueName.VideoConversion, { assetId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      // the Locked content reread is for one photo
      mocks.asset.getById.mockResolvedValue({ id: assetId, type: AssetType.Video } as never);
      await expect(sut.runOne(factory.auth(), QueueName.NsfwDetection, { assetId })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      mocks.asset.getById.mockResolvedValue(undefined as never);
      await expect(sut.runOne(factory.auth(), QueueName.MetadataExtraction, { assetId })).rejects.toThrow(
        'Asset not found',
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('account filter (FL-71 J-1)', () => {
    const ada = 'af1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a03';
    const asset = (n: number) => `6f1d7c6e-2b0f-4c55-9b0e-6b8f2c1c1a${String(n).padStart(2, '0')}`;
    const job = (id: string, status: QueueJobStatus) => ({
      id,
      name: JobName.AssetGenerateThumbnails,
      timestamp: 1,
      data: { id },
      status,
    });

    it("asks the database for only the chosen account's jobs", async () => {
      mocks.job.searchJobs.mockResolvedValue([job(asset(1), QueueJobStatus.Waiting)]);
      mocks.user.getJobSubjectOwners.mockResolvedValue([{ subjectId: asset(1), ownerId: ada, ownerName: 'Ada' }]);

      const result = await sut.searchJobs(factory.auth(), QueueName.ThumbnailGeneration, { ownerId: ada });

      expect(mocks.job.searchJobs).toHaveBeenCalledWith(
        QueueName.ThumbnailGeneration,
        { ownerId: ada },
        undefined,
        true,
      );
      expect(result[0].account).toEqual({ id: ada, name: 'Ada' });
    });

    it("counts an account's jobs over the whole queue, never as a lower bound", async () => {
      mocks.job.getJobCounts.mockResolvedValue(factory.queueStatistics({ waiting: 300_000, failed: 2 }));

      await expect(sut.getOwnerStatistics(factory.auth(), QueueName.ThumbnailGeneration, ada)).resolves.toEqual({
        ...factory.queueStatistics({ waiting: 300_000, failed: 2 }),
        truncated: false,
      });
      expect(mocks.job.getJobCounts).toHaveBeenCalledWith(QueueName.ThumbnailGeneration, ada);
    });
  });

  describe('Background work › Advanced (FL-1486)', () => {
    const hold = (name: QueueName, more: object = {}) => ({
      name,
      paused: false,
      closedUntil: null,
      waitingFor: null,
      ...more,
    });
    const reasonOf = async (name: QueueName) =>
      (await sut.getOverview(authStub.admin)).tasks.find((task) => task.name === name);

    beforeEach(() => {
      mocks.job.listQueueProblems.mockResolvedValue([]);
      mocks.job.getQueueHolds.mockResolvedValue([]);
    });

    it('says since when a person paused a task, and forgets it on resume', async () => {
      mocks.job.getQueueHolds.mockResolvedValue([hold(QueueName.FaceDetection, { paused: true })]);
      await sut.update(authStub.admin, QueueName.FaceDetection, { isPaused: true });
      const [, saved] = mocks.systemMetadata.set.mock.calls.at(-1)!;
      expect(mocks.systemMetadata.set).toHaveBeenLastCalledWith(SystemMetadataKey.QueuePausedAt, {
        [QueueName.FaceDetection]: expect.any(String),
      });

      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(key === SystemMetadataKey.QueuePausedAt ? (saved as never) : null),
      );
      await expect(reasonOf(QueueName.FaceDetection)).resolves.toEqual({
        name: QueueName.FaceDetection,
        reason: 'paused',
        pausedAt: (saved as Record<string, string>)[QueueName.FaceDetection],
      });

      // pausing again keeps the first date
      mocks.systemMetadata.set.mockClear();
      await sut.update(authStub.admin, QueueName.FaceDetection, { isPaused: true });
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();

      mocks.database.withLock.mockImplementation((_, callback) => callback());
      await sut.update(authStub.admin, QueueName.FaceDetection, { isPaused: false });
      expect(mocks.systemMetadata.set).toHaveBeenLastCalledWith(SystemMetadataKey.QueuePausedAt, {});
    });

    it('a pause the server made has no date', async () => {
      mocks.job.getQueueHolds.mockResolvedValue([hold(QueueName.MetadataExtraction, { paused: true })]);
      await expect(reasonOf(QueueName.MetadataExtraction)).resolves.toEqual({
        name: QueueName.MetadataExtraction,
        reason: 'paused',
      });
    });

    it('quiet hours are not a pause', async () => {
      const closedUntil = new Date('2026-11-13T07:00:00.000Z');
      mocks.job.getQueueHolds.mockResolvedValue([hold(QueueName.VideoConversion, { closedUntil })]);
      await expect(reasonOf(QueueName.VideoConversion)).resolves.toEqual({
        name: QueueName.VideoConversion,
        reason: 'quietHours',
        closedUntil: '2026-11-13T07:00:00.000Z',
      });
    });

    it('names the task another waits for, and a feature that is off first', async () => {
      mocks.job.getQueueHolds.mockResolvedValue([
        hold(QueueName.StorageTemplateMigration, { waitingFor: QueueName.MetadataExtraction }),
        hold(QueueName.Ocr, { paused: true }),
      ]);
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(
          key === SystemMetadataKey.SystemConfig ? ({ machineLearning: { ocr: { enabled: false } } } as never) : null,
        ),
      );
      await expect(reasonOf(QueueName.StorageTemplateMigration)).resolves.toEqual({
        name: QueueName.StorageTemplateMigration,
        reason: 'waitingFor',
        waitingFor: QueueName.MetadataExtraction,
      });
      await expect(reasonOf(QueueName.Ocr)).resolves.toEqual({ name: QueueName.Ocr, reason: 'featureOff' });
      await expect(reasonOf(QueueName.Library)).resolves.toEqual({ name: QueueName.Library, reason: null });
    });

    it('passes the problems on with the reader’s privacy', async () => {
      const problem = {
        cause: 'mlUnavailable' as const,
        count: 3,
        unit: 'photos' as const,
        queues: [QueueName.FaceDetection],
        message: 'Machine learning request failed',
      };
      mocks.job.listQueueProblems.mockResolvedValue([problem]);
      await expect(sut.getOverview(authStub.admin)).resolves.toMatchObject({ problems: [problem] });
      expect(mocks.job.listQueueProblems).toHaveBeenCalledWith(
        expect.objectContaining({ othersRulesViewerId: authStub.admin.user.id }),
      );
    });

    it('says how far along each task is, and its pace only when something finished (FL-1785)', async () => {
      mocks.job.getQueueProgress.mockResolvedValue([
        { name: QueueName.VideoConversion, done: 61_840, perHour: 3400 },
        { name: QueueName.FaceDetection, done: 12, perHour: 0 },
      ]);
      await expect(reasonOf(QueueName.VideoConversion)).resolves.toEqual({
        name: QueueName.VideoConversion,
        reason: null,
        done: 61_840,
        perHour: 3400,
      });
      await expect(reasonOf(QueueName.FaceDetection)).resolves.toEqual({
        name: QueueName.FaceDetection,
        reason: null,
        done: 12,
      });
    });

    it('only offers each action where it helps', async () => {
      mocks.job.actOnQueueProblem.mockResolvedValue(7);
      await expect(sut.actOnProblem(authStub.admin, { cause: 'tooLong', action: 'retry' })).resolves.toEqual({
        count: 7,
      });
      await expect(sut.actOnProblem(authStub.admin, { cause: 'unsupported', action: 'stop' })).resolves.toEqual({
        count: 7,
      });
      for (const [cause, action] of [
        ['missing', 'retry'],
        ['damaged', 'retry'],
        ['unsupported', 'retry'],
        ['mlUnavailable', 'stop'],
      ] as const) {
        await expect(sut.actOnProblem(authStub.admin, { cause, action })).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(mocks.job.actOnQueueProblem).toHaveBeenCalledTimes(2);
    });
  });
}
