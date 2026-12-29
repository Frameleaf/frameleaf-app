import { type Mocked, vi } from 'vitest';
import type { JobRepository } from 'src/repositories/job.repository.js';
import type { RepositoryInterface } from 'src/types.js';
import { tryPromise } from 'src/utils/promise.js';

function createIdleQueueObservation() {
  return {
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
  };
}

export function newJobRepositoryMock(): Mocked<RepositoryInterface<JobRepository>> {
  return {
    // Lifecycle & worker controls
    setup: vi.fn(),
    teardown: vi.fn(),
    startWorkers: vi.fn(),
    stopWorkers: vi.fn().mockResolvedValue(undefined),
    watchWorkers: vi.fn(),
    run: vi.fn(),
    setConcurrency: vi.fn(),
    setExecutionCapacity: vi.fn(),
    getExecutionCapacity: vi.fn().mockReturnValue({ value: 8, source: 'automatic' }),

    // Queueing & scheduling
    queue: vi.fn().mockImplementation(() => Promise.resolve()),
    queueAll: vi.fn().mockImplementation(() => Promise.resolve()),
    queueOutsideRun: vi.fn().mockImplementation(() => Promise.resolve()),
    queueUpload: vi.fn().mockResolvedValue(undefined),
    queueSelection: vi.fn().mockResolvedValue({ runId: 'test-run', inserted: 0 }),
    queueInTransaction: vi.fn().mockResolvedValue(undefined),
    queueAllInTransaction: vi.fn().mockResolvedValue(undefined),
    collectFollowups: vi.fn().mockImplementation((work) => work()),
    wakeLockedDeferrals: vi.fn().mockResolvedValue(0),
    wakeDestinationDeferrals: vi.fn().mockResolvedValue(0),
    setQueueSchedule: vi.fn().mockResolvedValue(undefined),
    getQueueSchedule: vi.fn().mockResolvedValue(null),
    getQueueHold: vi.fn().mockResolvedValue({ isPaused: false, closedUntil: null }),
    empty: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    clear: vi.fn(),
    startNow: vi.fn(),
    cancelAssetJobs: vi.fn(),
    removeJob: vi.fn(),
    retryFailed: vi.fn(),
    clearRepeatedFailures: vi.fn().mockResolvedValue(0),
    cancelWaitingFixes: vi.fn().mockResolvedValue(undefined),
    isOtherFixRunning: vi.fn().mockResolvedValue(false),

    // Runs, checkpoints, & library scans
    ensureProducerRun: vi.fn().mockResolvedValue(undefined),
    prepareCheckpoint: vi.fn().mockImplementation((_key, prepare) => tryPromise(prepare)),
    settleTerminalLibrarySources: vi.fn().mockResolvedValue(0),
    prepareLibraryScanSource: vi
      .fn()
      .mockImplementation(async (_libraryId, create) => (await create(undefined as never)).value),
    ensureLibraryScanSource: vi.fn().mockResolvedValue(undefined),
    settleLibraryScanSource: vi.fn().mockImplementation((_id, update) => update(undefined as never)),
    commitLibraryScanBatch: vi
      .fn()
      .mockImplementation(async (_identity, _examined, work) => (await work(undefined as never)).value),
    guardAssetSource: vi.fn().mockResolvedValue(undefined),
    previewMayArrive: vi.fn().mockResolvedValue(true),
    pinDestination: vi.fn().mockImplementation((_workload, destinationId) => Promise.resolve(destinationId)),
    pinnedDestination: vi.fn().mockResolvedValue(null),
    unpinDestination: vi.fn().mockResolvedValue(undefined),
    createRun: vi.fn().mockImplementation(async (_kind, _selection, enqueue) => {
      await enqueue();
      return 'test-run';
    }),
    getRun: vi.fn().mockResolvedValue(undefined),
    listRuns: vi.fn().mockResolvedValue([]),
    listRunItems: vi.fn().mockResolvedValue([]),
    getRunStageProgress: vi.fn().mockResolvedValue([]),
    runHasLiveWork: vi.fn().mockResolvedValue(false),
    setRunHolds: vi.fn().mockResolvedValue(undefined),
    releaseRun: vi.fn().mockResolvedValue('not_held'),
    reviewRunFailures: vi.fn(),
    actOnRunFailures: vi.fn(),
    forgetRunReads: vi.fn(),

    // Imported work pipelines
    dispatchImportedWork: vi.fn().mockResolvedValue('test-import-run'),
    prepareImportedLibraryWork: vi.fn().mockResolvedValue('test-import-run'),
    dispatchImportedLibraryWork: vi.fn().mockResolvedValue('test-import-run'),
    validateImportedLibraryWork: vi.fn().mockResolvedValue('test-import-run'),
    isImportedMetadataJob: vi.fn().mockResolvedValue(false),
    retryImportedWork: vi.fn(),

    // Inspection & status reporting
    searchJobs: vi.fn(),
    findOpenJob: vi.fn(),
    getQueueName: vi.fn(),
    listQueueProblems: vi.fn(),
    actOnQueueProblem: vi.fn(),
    getQueueHolds: vi.fn(),
    getQueueProgress: vi.fn().mockResolvedValue([]),
    recentFileCheck: vi.fn(),
    isActive: vi.fn(),
    isPaused: vi.fn(),
    nightHasLiveWork: vi.fn(),
    getJobCounts: vi.fn(),
    getJobCountsForDisplay: vi.fn(),
    getAttentionCounts: vi.fn().mockResolvedValue(new Map()),
    countQueueProblemItems: vi.fn().mockResolvedValue(0),
    hasUnfinishedWork: vi.fn().mockResolvedValue(false),
    getPausedQueues: vi.fn().mockResolvedValue(new Set()),
    getQueuesWithUnfinishedWork: vi.fn().mockResolvedValue(new Set()),
    getStoppedClaims: vi.fn().mockResolvedValue(new Set()),
    observeQueueRun: vi.fn().mockResolvedValue(createIdleQueueObservation()),
    hasRunnableJobs: vi.fn(),
    hasDedupJob: vi.fn(),
    getRollingAvgMs: vi.fn().mockReturnValue(null),
    waitForQueueCompletion: vi.fn(),
  };
}
