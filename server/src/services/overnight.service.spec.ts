import { DateTime } from 'luxon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DatabaseLock,
  FrameleafEnvironment,
  IntegrityReport,
  JobName,
  JobStatus,
  OvernightStepTiming,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { OvernightService } from 'src/services/overnight.service.js';
import { nightWork } from 'src/utils/night-work.js';
import {
  OVERNIGHT_NIGHTS_KEPT,
  type OvernightState,
  PausableWork,
  QUIET_HOURS_QUEUES,
  SPOKEN_WORDS_WORK,
  isHeavyWorkWindow,
  isStepDue,
  keepNight,
  overnightCron,
  overnightStopAt,
} from 'src/utils/overnight.js';

const counts = (active = 0, waiting = 0) => ({ active, waiting, delayed: 0, completed: 0, failed: 0, paused: 0 });

/** A server with one added folder, one iCloud Photos connection and the file checks on. */
const setup = (
  overrides: { stopTime?: string; quietHours?: boolean; steps?: Partial<Record<string, OvernightStepTiming>> } = {},
) => {
  const stored: { state?: OvernightState } = {};
  let lockTail = Promise.resolve();
  const busy: Record<string, boolean> = {};
  const config = {
    server: { timeZone: 'UTC' },
    nightlyTasks: {
      startTime: '00:00',
      stopTime: overrides.stopTime ?? '',
      days: [0, 1, 2, 3, 4, 5, 6],
      weeklyDay: 0,
      databaseCleanup: true,
      emptyTrash: true,
      quietHours: overrides.quietHours ?? false,
      steps: {
        cleanup: OvernightStepTiming.Nightly,
        folders: OvernightStepTiming.Nightly,
        icloud: OvernightStepTiming.Nightly,
        fileChecks: OvernightStepTiming.Nightly,
        ...overrides.steps,
      },
    },
    library: { scan: { enabled: true } },
    trash: { enabled: true, days: 30 },
    integrityChecks: {
      untrackedFiles: { enabled: true },
      missingFiles: { enabled: true },
      checksumFiles: { enabled: true },
    },
    libraryCare: { integrityAudit: true, healthScan: true },
  };
  const mocks = {
    logger: { setContext: vi.fn(), log: vi.fn(), warn: vi.fn() },
    config: { getEnv: vi.fn(() => ({ configFile: 'test', environment: 'production' })) },
    metadata: {
      get: vi.fn((key: SystemMetadataKey) =>
        Promise.resolve(key === SystemMetadataKey.OvernightSequence ? stored.state : undefined),
      ),
      set: vi.fn((_key: SystemMetadataKey, value: OvernightState) => {
        stored.state = value;
        return Promise.resolve();
      }),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    database: {
      tryLock: vi.fn().mockResolvedValue(true),
      vacuum: vi.fn().mockResolvedValue(undefined),
      withLock: vi.fn((_lock: DatabaseLock, work: () => Promise<unknown>) => {
        const pending = lockTail.then(work);
        lockTail = pending.then(() => {}).catch(() => {});
        return pending;
      }),
    },
    job: {
      queue: vi.fn().mockResolvedValue(undefined),
      paused: new Set<QueueName>(),
      isPaused: vi.fn((name: QueueName) => Promise.resolve(mocks.job.paused.has(name))),
      pause: vi.fn((name: QueueName) => Promise.resolve(void mocks.job.paused.add(name))),
      resume: vi.fn((name: QueueName) => Promise.resolve(void mocks.job.paused.delete(name))),
      closed: new Map<PausableWork, Date>(),
      setQueueSchedule: vi.fn((name: PausableWork, until: Date | null) =>
        Promise.resolve(void (until ? mocks.job.closed.set(name, until) : mocks.job.closed.delete(name))),
      ),
      getJobCounts: vi.fn((name: QueueName) =>
        Promise.resolve(
          name === QueueName.BackgroundTask ? counts(1, busy.cleanup ? 1 : 0) : counts(busy[name] ? 1 : 0),
        ),
      ),
      nightHasLiveWork: vi.fn(() => Promise.resolve(!!busy.cleanup)),
      hasDedupJob: vi.fn().mockResolvedValue(false),
    },
    library: { getAll: vi.fn().mockResolvedValue([{ id: 'library-1' }]) },
    icloud: {
      hasConnections: vi.fn().mockResolvedValue(true),
      overnightConnections: vi.fn().mockResolvedValue([{ id: 'connection-1', ownerId: 'user-1' }]),
      queueOperation: vi.fn().mockResolvedValue({}),
      hasActiveSync: vi.fn(() => Promise.resolve(!!busy.icloud)),
    },
    queue: { handleNightlyJobs: vi.fn().mockResolvedValue(undefined), runCommandLegacy: vi.fn().mockResolvedValue({}) },
    mediaHealth: { startScheduledScans: vi.fn().mockResolvedValue(1) },
    // 12 items past their keep time when the run starts, none left after the tidy-up; 214 came in
    trash: {
      countTrashedBefore: vi.fn().mockResolvedValueOnce(12).mockResolvedValue(0),
      countAddedSince: vi.fn().mockResolvedValue(214),
    },
    speech: { isWorking: vi.fn().mockResolvedValue(false) },
  };
  const sut = new OvernightService(
    mocks.logger as never,
    mocks.config as never,
    mocks.metadata as never,
    mocks.database as never,
    mocks.job as never,
    mocks.library as never,
    mocks.icloud as never,
    mocks.queue as never,
    mocks.mediaHealth as never,
    mocks.trash as never,
    mocks.speech as never,
  );
  (sut as unknown as { readConfig: () => Promise<unknown> }).readConfig = () => Promise.resolve(config);
  return { sut, mocks, stored, busy, config };
};

describe(OvernightService.name, () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs the four steps one after another and records the night', async () => {
    const { sut, mocks, stored } = setup();
    await expect(sut.handleStart()).resolves.toBe(JobStatus.Success);

    expect(mocks.queue.handleNightlyJobs).toHaveBeenCalledWith({ cleanup: true });
    expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryScanQueueAll });
    expect(mocks.icloud.queueOperation).toHaveBeenCalledWith('connection-1', 'user-1', { trigger: 'schedule' });
    expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.IntegrityChecksumFiles, data: {} });
    expect(mocks.mediaHealth.startScheduledScans).toHaveBeenCalled();
    expect(stored.state?.run).toBeNull();
    expect(stored.state?.nights[0].results).toEqual({
      cleanup: 'done',
      folders: 'done',
      icloud: 'done',
      fileChecks: 'done',
    });
    // FL-518: what the night removed from Trash and what came in while it ran
    expect(stored.state?.nights[0]).toMatchObject({ removedFromTrash: 12, newFiles: 214 });
  });

  it('empties Trash while a backup runs, and makes only the steps that compete with it wait (FL-540)', async () => {
    const { sut, mocks, stored } = setup();
    let backup: { run: object | null } = { run: { place: 'cloud' } };
    mocks.metadata.get.mockImplementation((key: SystemMetadataKey) =>
      Promise.resolve(
        (key === SystemMetadataKey.OvernightSequence
          ? stored.state
          : key === SystemMetadataKey.BackupSequence
            ? backup
            : undefined) as never,
      ),
    );
    await sut.handleStart();

    expect(mocks.queue.handleNightlyJobs).toHaveBeenCalledWith({ cleanup: true });
    expect(mocks.job.queue).not.toHaveBeenCalledWith({ name: JobName.LibraryScanQueueAll });
    expect(stored.state?.run).toMatchObject({ step: 'folders', begunAt: null, results: { cleanup: 'done' } });
    expect(stored.state?.run?.waitingForBackupSince).toEqual(expect.any(String));
    await expect(sut.getStatus()).resolves.toMatchObject({
      run: { step: 'folders', waitingForBackupSince: expect.any(String) },
    });

    // the backup finishes: the folders are checked, and the rest of the night follows
    backup = { run: null };
    await sut.move();
    expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryScanQueueAll });
    expect(stored.state?.run).toBeNull();
    expect(stored.state?.nights[0].results).toMatchObject({ folders: 'done', icloud: 'done', fileChecks: 'done' });
  });

  it('still records the night when the counts cannot be read (FL-518)', async () => {
    const { sut, mocks, stored } = setup();
    mocks.trash.countTrashedBefore.mockReset().mockRejectedValue(new Error('offline'));
    mocks.trash.countAddedSince.mockRejectedValue(new Error('offline'));
    await sut.handleStart();

    expect(stored.state?.nights[0]).toMatchObject({ removedFromTrash: null, newFiles: null });
  });

  it('starts what "Save and … tonight" asked for once, over every photo (FL-521)', async () => {
    const { sut, mocks } = setup();
    const redo = { queues: [QueueName.SmartSearch, QueueName.VideoConversion] };
    mocks.metadata.get.mockImplementation((key: SystemMetadataKey) =>
      Promise.resolve(key === SystemMetadataKey.OvernightRedo ? (redo as never) : undefined),
    );
    mocks.queue.runCommandLegacy.mockRejectedValueOnce(new Error('Job is already running'));
    await sut.handleStart();

    expect(mocks.metadata.set).toHaveBeenCalledWith(SystemMetadataKey.OvernightRedo, { queues: [] });
    expect(mocks.queue.runCommandLegacy).toHaveBeenCalledWith(QueueName.SmartSearch, { command: 'start', force: true });
    expect(mocks.queue.runCommandLegacy).toHaveBeenCalledWith(QueueName.VideoConversion, {
      command: 'start',
      force: true,
    });
  });

  it('lists the work a "Save and … tonight" starts again in the next run (FL-2290)', async () => {
    const { sut, mocks } = setup();
    mocks.metadata.get.mockImplementation((key: SystemMetadataKey) =>
      Promise.resolve(
        key === SystemMetadataKey.OvernightRedo
          ? ({ queues: [QueueName.VideoConversion, 'notARedo'] } as never)
          : undefined,
      ),
    );

    await expect(sut.getStatus()).resolves.toMatchObject({ redo: [QueueName.VideoConversion] });
  });

  it('says a night is due while it waits for its turn (FL-2543)', async () => {
    const { sut, mocks } = setup();
    await expect(sut.getStatus()).resolves.toMatchObject({ due: false, run: null });
    mocks.job.hasDedupJob.mockResolvedValue(true);
    await expect(sut.getStatus()).resolves.toMatchObject({ due: true, run: null });
  });

  it('lists Best Photos\' "Recalculate tonight" and Duplicates\' "Save and start tonight" too (FL-2334)', async () => {
    const { sut, mocks } = setup();
    mocks.metadata.get.mockImplementation((key: SystemMetadataKey) =>
      Promise.resolve(
        key === SystemMetadataKey.OvernightRedo
          ? ({ queues: [QueueName.SmartSearch], bestPhotos: true } as never)
          : key === SystemMetadataKey.DuplicateRecompare
            ? ({ requestedAt: 'then' } as never)
            : undefined,
      ),
    );

    await expect(sut.getStatus()).resolves.toMatchObject({
      redo: [QueueName.SmartSearch],
      tonight: [QueueName.SmartSearch, 'bestPhotos', QueueName.DuplicateDetection],
    });
  });

  it('scores Best Photos again once when "Recalculate tonight" asked for it (FL-1597)', async () => {
    const { sut, mocks } = setup();
    mocks.metadata.get.mockImplementation((key: SystemMetadataKey) =>
      Promise.resolve(
        key === SystemMetadataKey.OvernightRedo ? ({ queues: [], bestPhotos: true } as never) : undefined,
      ),
    );
    await sut.handleStart();

    expect(mocks.metadata.set).toHaveBeenCalledWith(SystemMetadataKey.OvernightRedo, { queues: [] });
    expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.BestPhotosScoreQueueAll, data: { force: true } });
  });

  it('compares look-alike photos again once when "Save and start tonight" asked for it (FL-520)', async () => {
    const { sut, mocks } = setup();
    mocks.metadata.get.mockImplementation((key: SystemMetadataKey) =>
      Promise.resolve(key === SystemMetadataKey.DuplicateRecompare ? ({ requestedAt: 'then' } as never) : undefined),
    );
    await sut.handleStart();

    expect(mocks.metadata.delete).toHaveBeenCalledWith(SystemMetadataKey.DuplicateRecompare);
    expect(mocks.job.queue).toHaveBeenCalledWith({
      name: JobName.AssetDetectDuplicatesQueueAll,
      data: { force: true },
    });
  });

  it("queues each step's work under its night, so the runs it opens are the night's (FL-1430)", async () => {
    const { sut, mocks, stored, busy } = setup();
    const nights: Record<string, unknown> = {};
    mocks.job.queue.mockImplementation((item: { name: string }) => {
      nights[item.name] = nightWork.getStore();
      return Promise.resolve();
    });
    mocks.queue.handleNightlyJobs.mockImplementation(() => {
      nights.tidyUp = nightWork.getStore();
      return Promise.resolve();
    });
    busy[QueueName.Library] = true;
    await sut.handleStart();
    const startedAt = stored.state?.run?.startedAt;
    expect(startedAt).toEqual(expect.any(String));
    expect(nights.tidyUp).toEqual({ startedAt, manual: false });
    expect(nights[JobName.LibraryScanQueueAll]).toEqual({ startedAt, manual: false });

    // the watch moves the night on outside the overnight job: what it starts is still the night's
    busy[QueueName.Library] = false;
    await sut.move();
    expect(nights[JobName.IntegrityChecksumFiles]).toEqual({ startedAt, manual: false });
    expect(nightWork.getStore()).toBeUndefined();

    // Run now: a person's night, marked as such
    await sut.handleStart({ manual: true });
    expect(nights[JobName.LibraryScanQueueAll]).toEqual({ startedAt: expect.any(String), manual: true });
  });

  it('waits for a step to finish before starting the next', async () => {
    const { sut, mocks, stored, busy } = setup();
    busy[QueueName.Library] = true;
    await sut.handleStart();

    expect(stored.state?.run?.step).toBe('folders');
    expect(mocks.icloud.queueOperation).not.toHaveBeenCalled();

    busy[QueueName.Library] = false;
    await sut.move();
    expect(mocks.icloud.queueOperation).toHaveBeenCalled();
    expect(stored.state?.run).toBeNull();
  });

  it('stops waiting for a backup that never ends after the time a step may take (FL-1480)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-21T00:00:00Z'));
    const { sut, mocks, stored } = setup();
    mocks.metadata.get.mockImplementation((key: SystemMetadataKey) =>
      Promise.resolve(
        (key === SystemMetadataKey.OvernightSequence
          ? stored.state
          : key === SystemMetadataKey.BackupSequence
            ? { run: { place: 'cloud' } }
            : undefined) as never,
      ),
    );
    await sut.handleStart();
    expect(stored.state?.run).toMatchObject({ step: 'folders', begunAt: null });
    vi.setSystemTime(new Date('2026-10-21T02:59:00Z'));
    await sut.move();
    expect(mocks.job.queue).not.toHaveBeenCalledWith({ name: JobName.LibraryScanQueueAll });
    vi.setSystemTime(new Date('2026-10-21T03:01:00Z'));
    await sut.move();
    expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryScanQueueAll });
  });

  it('keeps trying for the watch lock it did not get at start (FL-1480)', async () => {
    const { sut, mocks } = setup();
    mocks.database.tryLock.mockResolvedValueOnce(false);
    const move = vi.spyOn(sut, 'move').mockResolvedValue();
    await sut.onConfigInit();
    sut.watch();
    await (sut as unknown as { moving?: Promise<void> }).moving;
    expect(move).toHaveBeenCalledOnce();
    await sut.onShutdown();
  });

  it('after the overnight job ended, waits for a tidy-up job that is still running', async () => {
    const { sut, mocks, stored, busy } = setup();
    // inside the overnight job: one tidy-up job queued behind it
    busy.cleanup = true;
    await sut.handleStart();
    expect(stored.state?.run).toMatchObject({ step: 'cleanup', begunAt: expect.any(String) });
    expect(mocks.job.nightHasLiveWork).toHaveBeenCalledWith(QueueName.BackgroundTask, stored.state?.run?.startedAt);

    // the overnight job has ended; the tidy-up is still running
    await sut.move();
    expect(stored.state?.run?.step).toBe('cleanup');
    expect(mocks.job.queue).not.toHaveBeenCalledWith({ name: JobName.LibraryScanQueueAll });
    // FL-1235: the database is optimized only after the tidy-up jobs have deleted their rows
    expect(mocks.database.vacuum).not.toHaveBeenCalled();

    busy.cleanup = false;
    await sut.move();
    expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryScanQueueAll });
    expect(stored.state?.nights[0].results.cleanup).toBe('done');
    expect(mocks.database.vacuum).toHaveBeenCalledOnce();
    expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true });
  });

  it('defers database VACUUM ANALYZE until after all overnight steps finish', async () => {
    const { sut, mocks, stored, busy } = setup();
    busy[QueueName.Library] = true;
    await sut.handleStart();

    expect(stored.state?.run?.step).toBe('folders');
    expect(stored.state?.run?.results.cleanup).toBe('done');
    expect(mocks.database.vacuum).not.toHaveBeenCalled();

    busy[QueueName.Library] = false;
    await sut.move();
    expect(stored.state?.run).toBeNull();
    expect(mocks.database.vacuum).toHaveBeenCalledOnce();
    expect(mocks.database.vacuum).toHaveBeenCalledWith({ analyze: true });
  });

  it('leaves out a step that is not set up', async () => {
    const { sut, mocks, stored } = setup();
    mocks.icloud.hasConnections.mockResolvedValue(false);
    await sut.handleStart();

    expect(mocks.icloud.queueOperation).not.toHaveBeenCalled();
    expect(stored.state?.nights[0].results.icloud).toBe('off');
  });

  it('runs a step set to "only when I start it" with Run now only', async () => {
    const { sut, mocks, stored } = setup({ steps: { folders: OvernightStepTiming.Manual } });
    await sut.handleStart();
    expect(stored.state?.nights[0].results.folders).toBe('skipped');
    expect(mocks.job.queue).not.toHaveBeenCalledWith({ name: JobName.LibraryScanQueueAll });

    await sut.handleStart({ manual: true });
    expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryScanQueueAll });
  });

  it('checks dates once a week, in Check files on the weekly day or with Run now (FL-912)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const scan = { name: JobName.DateDoctorScanQueueAll, data: {} };
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z')); // a Monday
    const monday = setup();
    await monday.sut.handleStart();
    expect(monday.stored.state?.nights[0].results.fileChecks).toBe('done');
    expect(monday.mocks.job.queue).not.toHaveBeenCalledWith(scan);
    await monday.sut.handleStart({ manual: true });
    expect(monday.mocks.job.queue).toHaveBeenCalledWith(scan);

    vi.setSystemTime(new Date('2026-10-18T00:00:00Z')); // the weekly day, Sunday
    const sunday = setup();
    await sunday.sut.handleStart();
    expect(sunday.mocks.job.queue).toHaveBeenCalledWith(scan);
  });

  it('looks for every stored file on the weekly day only, and reads originals nightly (FL-1686)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const missing = { name: JobName.IntegrityMissingFilesQueueAll, data: {} };
    const untracked = { name: JobName.IntegrityUntrackedFilesQueueAll, data: {} };
    const damage = { name: JobName.IntegrityChecksumFiles, data: {} };
    vi.setSystemTime(new Date('2026-10-19T00:00:00Z')); // a Monday
    const monday = setup();
    await monday.sut.handleStart();
    expect(monday.mocks.job.queue).toHaveBeenCalledWith(damage);
    expect(monday.mocks.job.queue).not.toHaveBeenCalledWith(missing);
    expect(monday.mocks.job.queue).not.toHaveBeenCalledWith(untracked);

    vi.setSystemTime(new Date('2026-10-18T00:00:00Z')); // the weekly day, Sunday
    const sunday = setup();
    await sunday.sut.handleStart();
    expect(sunday.mocks.job.queue).toHaveBeenCalledWith({
      name: JobName.IntegrityUntrackedFilesQueueAll,
      data: { includeMissing: true, skipExternalLibrariesSince: '2026-10-18T00:00:00.000Z' },
    });
    expect(sunday.mocks.job.queue).not.toHaveBeenCalledWith(missing);
    expect(sunday.mocks.job.queue).toHaveBeenCalledWith(damage);
    expect(sunday.mocks.mediaHealth.startScheduledScans).toHaveBeenCalledWith({ skipUntrackedRestore: true });
  });

  it('FL-2054: makes up a weekly scan the server missed, the next night it runs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-11T06:00:00Z')); // a Friday; the server was off every Sunday since Nov 10
    const { sut, mocks, stored } = setup();
    mocks.metadata.get.mockImplementation(
      (key: SystemMetadataKey) =>
        Promise.resolve(
          key === SystemMetadataKey.OvernightSequence
            ? stored.state
            : key === SystemMetadataKey.IntegrityCheckRuns
              ? {
                  [IntegrityReport.MissingFile]: { lastRunAt: '2026-11-10T06:00:29Z' },
                  [IntegrityReport.UntrackedFile]: { lastRunAt: '2026-12-10T18:00:00Z' }, // Check now, yesterday
                }
              : undefined,
        ) as never,
    );
    await sut.handleStart();
    expect(mocks.job.queue).toHaveBeenCalledWith({
      name: JobName.IntegrityMissingFilesQueueAll,
      data: { skipExternalLibrariesSince: '2026-12-11T06:00:00.000Z' },
    });
    expect(mocks.job.queue).not.toHaveBeenCalledWith({ name: JobName.IntegrityUntrackedFilesQueueAll, data: {} });
  });

  it("queues no file checks behind last night's that are still waiting (FL-1686)", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-18T00:00:00Z')); // the weekly day, so every check would be due
    const { sut, mocks, busy } = setup();
    busy[QueueName.IntegrityCheck] = true;
    await sut.handleStart();
    for (const name of [
      JobName.IntegrityMissingFilesQueueAll,
      JobName.IntegrityUntrackedFilesQueueAll,
      JobName.IntegrityChecksumFiles,
    ]) {
      expect(mocks.job.queue).not.toHaveBeenCalledWith({ name, data: {} });
    }
    // the health scan carries on with its own run
    expect(mocks.mediaHealth.startScheduledScans).toHaveBeenCalled();
  });

  it('keeps the nightly counts when the tidy-up does not run', async () => {
    const { sut, mocks } = setup({ steps: { cleanup: OvernightStepTiming.Manual } });
    await sut.handleStart();
    expect(mocks.queue.handleNightlyJobs).toHaveBeenCalledWith({ cleanup: false });
    expect(mocks.queue.handleNightlyJobs).not.toHaveBeenCalledWith({ cleanup: true });
  });

  it('starts no step after the stop time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T05:59:00Z'));
    const { sut, mocks, stored, busy } = setup({ stopTime: '06:00' });
    busy[QueueName.Library] = true;
    await sut.handleStart();
    expect(stored.state?.run?.step).toBe('folders');

    vi.setSystemTime(new Date('2026-10-20T06:05:00Z'));
    busy[QueueName.Library] = false;
    await sut.move();
    expect(mocks.icloud.queueOperation).not.toHaveBeenCalled();
    expect(stored.state?.nights[0].results).toEqual({
      cleanup: 'done',
      folders: 'done',
      icloud: 'stopped',
      fileChecks: 'stopped',
    });
  });

  it('closes heavy work until the window during the day and opens it in the window (FL-577, FL-1265)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T14:00:00Z'));
    const { sut, mocks, stored } = setup({ stopTime: '06:00', quietHours: true });
    // the administrator paused face detection by hand; quiet hours never touch a pause
    mocks.job.paused.add(QueueName.FaceDetection);

    await sut.move();
    const until = new Date('2026-10-21T00:00:00.000Z');
    expect(mocks.job.closed).toEqual(new Map(QUIET_HOURS_QUEUES.map((name) => [name, until])));
    expect(mocks.job.pause).not.toHaveBeenCalled();
    expect(mocks.job.paused).toEqual(new Set([QueueName.FaceDetection]));
    expect(mocks.job.setQueueSchedule).not.toHaveBeenCalledWith(QueueName.ThumbnailGeneration, expect.anything());
    expect(mocks.job.setQueueSchedule).not.toHaveBeenCalledWith(QueueName.MetadataExtraction, expect.anything());
    expect(stored.state?.quiet).toEqual({ holding: [...QUIET_HOURS_QUEUES], until: until.toISOString() });

    // a later look while closed writes nothing again
    mocks.job.setQueueSchedule.mockClear();
    await sut.move();
    expect(mocks.job.setQueueSchedule).not.toHaveBeenCalled();

    vi.setSystemTime(new Date('2026-10-21T00:01:00Z'));
    await sut.move();
    expect(mocks.job.closed.size).toBe(0);
    expect(mocks.job.resume).not.toHaveBeenCalled();
    expect(mocks.job.paused).toEqual(new Set([QueueName.FaceDetection]));
    expect(stored.state?.quiet).toEqual({ holding: null });

    vi.setSystemTime(new Date('2026-10-21T06:00:00Z'));
    await sut.move();
    expect(mocks.job.closed).toEqual(
      new Map(QUIET_HOURS_QUEUES.map((name) => [name, new Date('2026-10-22T00:00:00.000Z')])),
    );
  });

  it('keeps a queue the administrator resumed open until the next window (FL-711)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T14:00:00Z'));
    const { sut, mocks, stored } = setup({ stopTime: '06:00', quietHours: true });
    await sut.move();
    // what QueueService does on Resume
    mocks.job.closed.delete(QueueName.SmartSearch);
    stored.state = {
      ...stored.state!,
      quiet: { ...stored.state!.quiet!, holding: QUIET_HOURS_QUEUES.filter((name) => name !== QueueName.SmartSearch) },
    };
    await sut.move();
    expect(mocks.job.closed.has(QueueName.SmartSearch)).toBe(false);
  });

  it('moves the opening when the schedule changes while closed (FL-1265)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T14:00:00Z'));
    const { sut, mocks, config } = setup({ stopTime: '06:00', quietHours: true });
    await sut.move();
    config.nightlyTasks.startTime = '02:00';
    await sut.move();
    expect(mocks.job.closed.get(QueueName.SmartSearch)).toEqual(new Date('2026-10-21T02:00:00.000Z'));
  });

  it('with no stop time, closes heavy work again once it has caught up (FL-577)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-21T00:01:00Z'));
    const { sut, mocks, busy } = setup({ quietHours: true });
    busy[QueueName.SmartSearch] = true;
    await sut.move();
    expect(mocks.job.setQueueSchedule).not.toHaveBeenCalled();

    vi.setSystemTime(new Date('2026-10-21T09:00:00Z'));
    busy[QueueName.SmartSearch] = false;
    await sut.move();
    // FL-1480: one empty moment is not caught up (a job waiting to be tried again is not counted as waiting)
    expect(mocks.job.setQueueSchedule).not.toHaveBeenCalled();
    // nor is it while the photos are still on their way to the heavy tasks
    vi.setSystemTime(new Date('2026-10-21T09:11:00Z'));
    busy[QueueName.ThumbnailGeneration] = true;
    await sut.move();
    busy[QueueName.ThumbnailGeneration] = false;
    await sut.move();
    expect(mocks.job.setQueueSchedule).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-10-21T09:22:00Z'));
    await sut.move();
    expect(mocks.job.closed.keys().toArray()).toEqual([...QUIET_HOURS_QUEUES]);

    // new work arriving during the day waits for the next start
    busy[QueueName.SmartSearch] = true;
    await sut.move();
    expect(mocks.job.closed.get(QueueName.SmartSearch)).toEqual(new Date('2026-10-22T00:00:00.000Z'));
  });

  it('holds finding spoken words for the night too, and waits for the video being listened to (FL-2491)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-21T00:01:00Z'));
    const { sut, mocks } = setup({ quietHours: true });
    mocks.speech.isWorking.mockResolvedValue(true);
    await sut.move();
    vi.setSystemTime(new Date('2026-10-21T09:00:00Z'));
    await sut.move();
    expect(mocks.job.closed.size).toBe(0);

    mocks.speech.isWorking.mockResolvedValue(false);
    await sut.move();
    vi.setSystemTime(new Date('2026-10-21T09:30:00Z'));
    await sut.move();
    expect(mocks.job.closed.get(SPOKEN_WORDS_WORK)).toEqual(new Date('2026-10-22T00:00:00.000Z'));
    expect(mocks.job.getJobCounts).not.toHaveBeenCalledWith(SPOKEN_WORDS_WORK);
  });

  it('never holds work on a testing server (FL-577)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T14:00:00Z'));
    const { sut, mocks } = setup({ stopTime: '06:00', quietHours: true });
    mocks.config.getEnv.mockReturnValue({ configFile: 'test', environment: FrameleafEnvironment.Testing });
    await sut.move();
    expect(mocks.job.setQueueSchedule).not.toHaveBeenCalled();
  });

  it('opens what quiet hours closed when the switch is turned off (FL-577)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T14:00:00Z'));
    const { sut, mocks, config } = setup({ stopTime: '06:00', quietHours: true });
    await sut.move();
    config.nightlyTasks.quietHours = false;
    await sut.move();
    expect(mocks.job.closed.size).toBe(0);
  });

  it('does not start a second run while one is going', async () => {
    const { sut, busy } = setup();
    busy[QueueName.Library] = true;
    await sut.handleStart();
    await expect(sut.handleStart()).resolves.toBe(JobStatus.Skipped);
  });

  it('stops a run and records what it did not reach', async () => {
    const { sut, stored, busy } = setup();
    busy[QueueName.Library] = true;
    await sut.handleStart();
    await sut.stop();
    expect(stored.state?.run).toBeNull();
    expect(stored.state?.nights[0].results).toEqual({
      cleanup: 'done',
      folders: 'unfinished',
      icloud: 'stopped',
      fileChecks: 'stopped',
    });
  });

  it('refuses Run now while a run is going', async () => {
    const { sut, busy } = setup();
    busy[QueueName.Library] = true;
    await sut.handleStart();
    await expect(sut.runNow()).rejects.toThrow();
  });

  it('does not hold OvernightSequenceRun during begin(cleanup), letting stop() run immediately (FL-2206)', async () => {
    const { sut, mocks, stored } = setup();
    const cleanupStarted = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    let lockDepth = 0;
    let lockDepthDuringCleanup = -1;
    const baseWithLock = mocks.database.withLock.getMockImplementation()!;
    mocks.database.withLock.mockImplementation((lock, work) =>
      baseWithLock(lock, async () => {
        lockDepth++;
        try {
          return await work();
        } finally {
          lockDepth--;
        }
      }),
    );
    mocks.queue.handleNightlyJobs.mockImplementation(async () => {
      lockDepthDuringCleanup = lockDepth;
      cleanupStarted.resolve();
      await finishCleanup.promise;
    });

    const startPromise = sut.handleStart();
    await cleanupStarted.promise;
    expect(lockDepthDuringCleanup).toBe(0);

    // Admin stop() must not deadlock behind cleanup's handleNightlyJobs and must persist after cleanup finishes.
    await sut.stop();
    expect(stored.state?.run).toBeNull();

    finishCleanup.resolve();
    await startPromise;
    expect(stored.state?.run).toBeNull();
  });

  it('does not start a step again beside itself when starting it outlasts the lease (FL-2214)', async () => {
    vi.useFakeTimers();
    try {
      const { sut, mocks } = setup();
      const finishCleanup = Promise.withResolvers<void>();
      mocks.queue.handleNightlyJobs.mockImplementation(() => finishCleanup.promise);
      const startPromise = sut.handleStart();
      await vi.advanceTimersByTimeAsync(11 * 60_000);

      // what the 30-second watch timer does
      const watch = (sut as unknown as { advance: () => Promise<void> }).advance();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.queue.handleNightlyJobs).toHaveBeenCalledTimes(1);

      finishCleanup.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.all([startPromise, watch]);
      expect(mocks.queue.handleNightlyJobs).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('overnight rules', () => {
  it('builds the schedule from the start time and the days', () => {
    expect(overnightCron({ startTime: '00:30', days: [0, 1, 2, 3, 4, 5, 6] })).toBe('30 0 * * *');
    expect(overnightCron({ startTime: '23:05', days: [3, 0, 3] })).toBe('5 23 * * 0,3');
  });

  it('runs a weekly step on its day only', () => {
    const sunday = '2026-10-18T00:00:00Z';
    const monday = '2026-10-19T00:00:00Z';
    const base = { manual: false, weeklyDay: 0, zone: 'UTC' };
    expect(isStepDue(OvernightStepTiming.Weekly, { ...base, startedAt: sunday })).toBe(true);
    expect(isStepDue(OvernightStepTiming.Weekly, { ...base, startedAt: monday })).toBe(false);
    expect(isStepDue(OvernightStepTiming.Manual, { ...base, startedAt: monday })).toBe(false);
    expect(isStepDue(OvernightStepTiming.Manual, { ...base, manual: true, startedAt: monday })).toBe(true);
  });

  it('stops at the first stop time after the start', () => {
    expect(overnightStopAt('2026-10-20T00:00:00Z', '06:00', 'UTC')?.toISO()).toBe('2026-10-20T06:00:00.000Z');
    expect(overnightStopAt('2026-10-20T23:00:00Z', '06:00', 'UTC')?.toISO()).toBe('2026-10-21T06:00:00.000Z');
    expect(overnightStopAt('2026-10-20T00:00:00Z', '', 'UTC')).toBeNull();
  });

  it('opens the heavy-work window from the start time to the stop time, on the chosen days (FL-577)', () => {
    const nightly = { startTime: '23:00', stopTime: '06:00', days: [1] }; // Monday nights only
    const at = (iso: string) => DateTime.fromISO(iso, { zone: 'UTC' });
    expect(isHeavyWorkWindow(at('2026-10-19T23:30:00Z'), nightly, 'UTC')).toBe(true); // Monday night
    expect(isHeavyWorkWindow(at('2026-10-20T05:59:00Z'), nightly, 'UTC')).toBe(true);
    expect(isHeavyWorkWindow(at('2026-10-20T06:00:00Z'), nightly, 'UTC')).toBe(false);
    expect(isHeavyWorkWindow(at('2026-10-20T23:30:00Z'), nightly, 'UTC')).toBe(false); // Tuesday
    expect(isHeavyWorkWindow(at('2026-10-19T22:59:00Z'), nightly, 'UTC')).toBe(false);
    // the window follows the server's time zone
    const edmonton = { startTime: '00:00', stopTime: '06:00', days: [0, 1, 2, 3, 4, 5, 6] };
    expect(isHeavyWorkWindow(at('2026-10-20T07:00:00Z'), edmonton, 'America/Edmonton')).toBe(true);
    expect(isHeavyWorkWindow(at('2026-10-20T13:00:00Z'), edmonton, 'America/Edmonton')).toBe(false);
    // no chosen day means every day, as the schedule runs
    const everyDay = { startTime: '23:00', stopTime: '06:00', days: [] };
    expect(isHeavyWorkWindow(at('2026-10-20T23:30:00Z'), everyDay, 'UTC')).toBe(true);
  });

  it('keeps the most recent nights', () => {
    const night = { startedAt: 'a', finishedAt: 'b', manual: false, results: {} };
    let nights: (typeof night)[] = [];
    for (let index = 0; index < OVERNIGHT_NIGHTS_KEPT + 3; index++) {
      nights = keepNight(nights, night);
    }
    expect(nights).toHaveLength(OVERNIGHT_NIGHTS_KEPT);
  });
});
