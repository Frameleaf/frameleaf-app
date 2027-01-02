import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import type { MessagePort } from 'node:worker_threads';
import { QueueName } from 'src/enum.js';
import { QUEUE_EXECUTION_CAPACITY } from 'src/queue/admission.js';
import { pruneQueueHistoryPage } from 'src/queue/retention.js';
import { QUEUE_BATCH, QUEUE_TIMING, QueueClaim, QueueDispatch } from 'src/queue/types.js';
import { coordinate } from 'src/workers/queue-coordinator.js';

const fixture = vi.hoisted(() => ({
  port: undefined as (EventEmitter & { postMessage: (message: QueueDispatch) => void }) | undefined,
  wake: undefined as (() => void) | undefined,
  subscribed: false,
  store: {
    initialize: vi.fn(),
    heartbeat: vi.fn(),
    recoverExpired: vi.fn(),
    progress: vi.fn(),
    deadlines: vi.fn(),
    claim: vi.fn(),
    queuesWithUnfinishedWork: vi.fn(),
    queuesWithFrontWork: vi.fn(),
    reconcileHolds: vi.fn(),
    settleTerminalLibrarySources: vi.fn(),
  },
}));

vi.mock('node:worker_threads', () => ({
  get parentPort() {
    return fixture.port;
  },
  workerData: undefined,
}));
vi.mock('src/queue/connection.js', () => ({
  createQueueClient: () => ({ end: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('src/queue/store.js', () => ({
  SqlQueueStore: class {
    constructor() {
      return fixture.store;
    }
  },
}));
vi.mock('src/queue/retention.js', () => ({
  pruneQueueHistoryPage: vi.fn().mockResolvedValue(undefined),
  foldOpenRunsPage: vi.fn().mockResolvedValue({ folded: 0, more: false }),
}));
vi.mock('src/queue/run-summary.js', () => ({
  finishRuns: vi.fn().mockResolvedValue(0),
  refreshRunCounts: vi.fn().mockResolvedValue([]),
}));
vi.mock('src/queue/notifications.js', () => ({
  queueNotifications: (_client: unknown, wake: () => void) => {
    fixture.wake = wake;
    return {
      isSubscribed: () => fixture.subscribed,
      connect: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
  },
}));

const coordinatorData = {
  workerId: 'worker',
  queues: ['deep', 'thumbnail', 'ml'],
  connection: { connectionType: 'url' as const, url: 'postgres://fixture' },
  supervisor: { postMessage: vi.fn() } as unknown as MessagePort,
};
/** The queues visited for claims, in order. */
const visits = () => fixture.store.claim.mock.calls.map(([queue]) => queue as string);

describe('coordinator capacity admission', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fixture.subscribed = false;
    fixture.store.deadlines.mockResolvedValue([]);
    fixture.store.claim.mockResolvedValue([]);
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(coordinatorData.queues);
    fixture.store.queuesWithFrontWork.mockResolvedValue([]);
    fixture.store.reconcileHolds.mockResolvedValue(0);
    fixture.store.settleTerminalLibrarySources.mockResolvedValue(0);
    fixture.port = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
  });
  afterEach(() => {
    fixture.port!.emit('message', { type: 'stop' });
    fixture.port!.emit('close');
    fixture.port = undefined;
    fixture.wake = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('starts no further claims after shutdown during a pending claim request', async () => {
    vi.useFakeTimers();
    await coordinate(coordinatorData);
    fixture.store.claim.mockClear();
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(['deep', 'thumbnail']);
    const held = Promise.withResolvers<unknown[]>();
    fixture.store.claim.mockImplementationOnce(() => held.promise);
    fixture.wake!();
    await vi.advanceTimersByTimeAsync(0);
    fixture.port!.emit('message', { type: 'stop' });
    const admitted = { id: 'late-claim', queue: 'deep', deadlineMs: 60_000 };
    held.resolve([admitted]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.store.claim.mock.calls).toEqual([['deep', 'worker', QUEUE_EXECUTION_CAPACITY]]);
    // Already acquired claims reach the executor's pre-handler deferral guard.
    expect(vi.mocked(fixture.port!.postMessage).mock.calls).toEqual([[{ type: 'execute', claim: admitted }]]);
  });

  it('visits a queue holding work from the front of the line before its turn (FL-1479)', async () => {
    await coordinate(coordinatorData);
    fixture.store.claim.mockClear();
    fixture.store.queuesWithFrontWork.mockResolvedValue(['ml']);
    fixture.wake!();
    await vi.waitFor(() => expect(visits()).toHaveLength(3));
    expect(visits()[0]).toBe('ml');
    expect(visits().toSorted()).toEqual(['deep', 'ml', 'thumbnail']);
  });

  it('takes turns among queues holding front-of-line work, so a deep one cannot take every slot', async () => {
    // A big batch of arrivals makes every pipeline queue a front queue. Before FL-1600 the visit order never moved
    // while they all were, so metadata extraction took each freed slot and later steps (thumbnails) never ran.
    const dispatched: QueueClaim[] = [];
    fixture.port!.postMessage = (message) => {
      if (message.type === 'execute') dispatched.push(message.claim);
    };
    fixture.store.queuesWithFrontWork.mockResolvedValue(coordinatorData.queues);
    fixture.store.claim.mockImplementation((queue: string, workerId: string, capacity: number) =>
      Promise.resolve(
        Array.from({ length: capacity }, (_, index) => ({
          id: `${queue}-${dispatched.length + index}`,
          queue,
          workerId,
          deadlineMs: 60_000,
        })),
      ),
    );
    await coordinate(coordinatorData);
    expect(dispatched).toHaveLength(QUEUE_EXECUTION_CAPACITY);
    fixture.port!.emit('message', { type: 'settled', id: dispatched[0].id });
    await vi.waitFor(() => expect(dispatched).toHaveLength(QUEUE_EXECUTION_CAPACITY + 1));
    expect(dispatched.at(-1)!.queue).toBe('thumbnail');
    fixture.port!.emit('message', { type: 'settled', id: dispatched.at(-1)!.id });
    await vi.waitFor(() => expect(dispatched).toHaveLength(QUEUE_EXECUTION_CAPACITY + 2));
    expect(dispatched.at(-1)!.queue).toBe('ml');
  });

  it('applies a new capacity to the next claims', async () => {
    await coordinate(coordinatorData);
    fixture.store.claim.mockClear();
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(['deep']);
    fixture.port!.emit('message', { type: 'capacity', value: 3 });
    await vi.waitFor(() => expect(fixture.store.claim).toHaveBeenCalledWith('deep', 'worker', 3));
  });

  it('claims only free capacity and rotates queues as slots settle without claiming waiting work', async () => {
    const dispatched: QueueClaim[] = [];
    fixture.port!.postMessage = (message) => {
      if (message.type === 'execute') dispatched.push(message.claim);
    };
    fixture.store.claim.mockImplementation((queue: string, workerId: string, capacity: number) =>
      Promise.resolve(
        Array.from({ length: capacity }, (_, index) => ({
          id: `${queue}-${index}`,
          queue,
          workerId,
          deadlineMs: 60_000,
        })),
      ),
    );
    await coordinate(coordinatorData);
    expect(dispatched).toHaveLength(QUEUE_EXECUTION_CAPACITY);
    expect(fixture.store.claim.mock.calls).toEqual([['deep', 'worker', QUEUE_EXECUTION_CAPACITY]]);
    fixture.port!.emit('message', { type: 'settled', id: dispatched[0].id });
    await vi.waitFor(() => expect(dispatched).toHaveLength(QUEUE_EXECUTION_CAPACITY + 1));
    expect(dispatched.at(-1)!.queue).toBe('thumbnail');
    expect(fixture.store.claim).toHaveBeenLastCalledWith('thumbnail', 'worker', 1);
    fixture.port!.emit('message', { type: 'settled', id: dispatched.at(-1)!.id });
    await vi.waitFor(() => expect(dispatched).toHaveLength(QUEUE_EXECUTION_CAPACITY + 2));
    expect(dispatched.at(-1)!.queue).toBe('ml');
    expect(fixture.store.claim).toHaveBeenLastCalledWith('ml', 'worker', 1);
    expect(fixture.store.progress).not.toHaveBeenCalled();
  });

  it('rediscovers cross-queue children when a notification arrives during dispatch without overlapping visits', async () => {
    await coordinate(coordinatorData);
    fixture.store.claim.mockClear();
    const outstanding = new Set(['deep']);
    fixture.store.queuesWithUnfinishedWork.mockImplementation(() => Promise.resolve([...outstanding]));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let visiting = 0;
    let maximumVisiting = 0;
    fixture.store.claim.mockImplementation(async (queue: string) => {
      maximumVisiting = Math.max(maximumVisiting, ++visiting);
      try {
        if (queue === 'deep') {
          await held;
          return [{ id: 'parent', queue, deadlineMs: 60_000 }];
        }
        return [{ id: 'child', queue, deadlineMs: 60_000 }];
      } finally {
        visiting--;
      }
    });
    try {
      fixture.wake!();
      await vi.waitFor(() => expect(fixture.store.claim).toHaveBeenCalledOnce());
      outstanding.delete('deep');
      outstanding.add('thumbnail');
      fixture.wake!(); // committed child arrives while the previous queue visit is still waiting
      release();
      await vi.waitFor(() => expect(fixture.port!.postMessage).toHaveBeenCalledTimes(2));
      expect(fixture.store.queuesWithUnfinishedWork).toHaveBeenCalledTimes(2);
      expect(fixture.store.claim.mock.calls).toEqual([
        ['deep', 'worker', QUEUE_EXECUTION_CAPACITY],
        ['thumbnail', 'worker', QUEUE_EXECUTION_CAPACITY - 1],
      ]);
      expect(maximumVisiting).toBe(1);
    } finally {
      release();
    }
  });

  it('leaves pause admission to the store and lets another outstanding queue use the free capacity', async () => {
    await coordinate(coordinatorData);
    fixture.store.claim.mockClear();
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(['deep', 'thumbnail']);
    let paused = true;
    fixture.store.claim.mockImplementation((queue: string) =>
      Promise.resolve(queue === 'deep' && paused ? [] : [{ id: queue, queue, deadlineMs: 60_000 }]),
    );
    fixture.wake!();
    await vi.waitFor(() => expect(fixture.port!.postMessage).toHaveBeenCalledOnce());
    expect(fixture.port!.postMessage).toHaveBeenLastCalledWith({
      type: 'execute',
      claim: { id: 'thumbnail', queue: 'thumbnail', deadlineMs: 60_000 },
    });
    expect(fixture.store.claim.mock.calls).toEqual([
      ['deep', 'worker', QUEUE_EXECUTION_CAPACITY],
      ['thumbnail', 'worker', QUEUE_EXECUTION_CAPACITY],
    ]);
    paused = false;
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(['deep']);
    fixture.wake!();
    await vi.waitFor(() => expect(fixture.port!.postMessage).toHaveBeenCalledTimes(2));
    expect(fixture.store.claim).toHaveBeenLastCalledWith('deep', 'worker', QUEUE_EXECUTION_CAPACITY - 1);
  });

  it('finds work within five seconds despite dropped notifications, and reconciles after a claim', async () => {
    vi.useFakeTimers();
    await coordinate(coordinatorData);
    expect(visits()).toEqual(coordinatorData.queues);
    fixture.store.claim.mockClear();
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue([]);
    fixture.wake!();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.store.queuesWithUnfinishedWork).toHaveBeenCalledOnce();
    expect(fixture.store.claim).not.toHaveBeenCalled();
    // A durable child commits with no delivered notification. The scan's discovery probe finds it.
    let childAvailable = true;
    fixture.store.queuesWithUnfinishedWork.mockImplementation(() =>
      Promise.resolve(childAvailable ? ['thumbnail'] : []),
    );
    fixture.store.claim.mockImplementation((queue: string) => {
      if (queue !== 'thumbnail' || !childAvailable) return Promise.resolve([]);
      childAvailable = false;
      return Promise.resolve([{ id: 'dropped-child', queue, deadlineMs: 60_000 }]);
    });
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan);
    expect(fixture.port!.postMessage).toHaveBeenCalledWith({
      type: 'execute',
      claim: { id: 'dropped-child', queue: 'thumbnail', deadlineMs: 60_000 },
    });
    fixture.store.claim.mockClear();
    fixture.port!.emit('message', { type: 'settled', id: 'dropped-child' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.store.claim).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan);
    // a full pass visits every queue, starting from the queue after the last one served
    expect(visits().toSorted((a, b) => a.localeCompare(b))).toEqual(
      coordinatorData.queues.toSorted((a, b) => a.localeCompare(b)),
    );
  });

  it('backs off full reconciliation while every queue is idle, up to 30 seconds', async () => {
    vi.useFakeTimers();
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue([]);
    await coordinate(coordinatorData);
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await vi.advanceTimersByTimeAsync(0);
    };
    const fullPasses = () => fixture.store.claim.mock.calls.length / coordinatorData.queues.length;
    expect(fullPasses()).toBe(1);
    // idle passes are spaced 10 s, 20 s, then 30 s apart
    await advance(10_000);
    expect(fullPasses()).toBe(2);
    await advance(20_000);
    expect(fullPasses()).toBe(3);
    await advance(25_000);
    expect(fullPasses()).toBe(3);
    await advance(5000);
    expect(fullPasses()).toBe(4);
    await advance(30_000);
    expect(fullPasses()).toBe(5);
  });

  it('remembers a full scan requested while an ordinary dispatch visit is waiting', async () => {
    vi.useFakeTimers();
    await coordinate(coordinatorData);
    fixture.store.claim.mockClear();
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(['deep']);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    fixture.store.claim.mockImplementationOnce(() => held.then(() => []));
    try {
      fixture.wake!();
      await vi.advanceTimersByTimeAsync(0);
      expect(visits()).toEqual(['deep']);
      // an idle start-up skips the first scan's full pass, so the second one asks for it
      await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan * 2);
      expect(fixture.store.claim).toHaveBeenCalledOnce();
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(visits()).toEqual(['deep', 'thumbnail', 'ml', 'deep']);
      expect(fixture.store.queuesWithUnfinishedWork).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });

  it('renews leases while recovery is still waiting', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    fixture.store.claim.mockResolvedValueOnce([{ id: 'running', queue: 'deep', deadlineMs: 600_000 }]);
    await coordinate(coordinatorData);
    const recovery = Promise.withResolvers<void>();
    fixture.store.recoverExpired.mockImplementationOnce(() => recovery.promise);
    try {
      await vi.advanceTimersByTimeAsync(QUEUE_TIMING.sweep);
      const beats = fixture.store.heartbeat.mock.calls.length;
      await vi.advanceTimersByTimeAsync(QUEUE_TIMING.heartbeat * 2);
      expect(fixture.store.heartbeat.mock.calls.length).toBeGreaterThan(beats);
      expect(coordinatorData.supervisor.postMessage).not.toHaveBeenCalledWith({ type: 'terminate' });
      expect(fixture.port!.postMessage).not.toHaveBeenCalledWith({ type: 'cancel', id: 'running' });
    } finally {
      recovery.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it.each(['recovery', 'retention'])(
    'dispatches while %s is pending without overlapping maintenance',
    async (stage) => {
      vi.useFakeTimers();
      vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
      await coordinate(coordinatorData);
      const held = Promise.withResolvers<{ pruned: number; fullPage: boolean; due: boolean }>();
      const task = stage === 'recovery' ? fixture.store.recoverExpired : vi.mocked(pruneQueueHistoryPage);
      task.mockImplementationOnce(() => held.promise);
      try {
        await vi.advanceTimersByTimeAsync(QUEUE_TIMING.sweep);
        const sweeps = fixture.store.recoverExpired.mock.calls.length;
        const prunes = vi.mocked(pruneQueueHistoryPage).mock.calls.length;
        fixture.store.claim.mockResolvedValueOnce([{ id: 'new-work', queue: 'deep', deadlineMs: 600_000 }]);
        fixture.wake!();
        await vi.advanceTimersByTimeAsync(QUEUE_TIMING.sweep * 2);
        expect(fixture.port!.postMessage).toHaveBeenCalledWith({
          type: 'execute',
          claim: { id: 'new-work', queue: 'deep', deadlineMs: 600_000 },
        });
        expect(fixture.store.recoverExpired).toHaveBeenCalledTimes(sweeps);
        expect(pruneQueueHistoryPage).toHaveBeenCalledTimes(prunes);
      } finally {
        held.resolve({ pruned: 0, fullPage: false, due: false });
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  it('does not start maintenance before initialization succeeds', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    const initialized = Promise.withResolvers<void>();
    fixture.store.initialize.mockImplementationOnce(() => initialized.promise);
    const started = coordinate(coordinatorData);
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.sweep * 2);
    expect(fixture.store.recoverExpired).not.toHaveBeenCalled();
    expect(pruneQueueHistoryPage).not.toHaveBeenCalled();
    initialized.resolve();
    await started;
    expect(fixture.store.recoverExpired).toHaveBeenCalledOnce();
  });

  it('retries failed maintenance on the next sweep without stopping dispatch', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    fixture.store.recoverExpired.mockRejectedValueOnce(new Error('fixture recovery failure'));
    await coordinate(coordinatorData);
    expect(fixture.port!.postMessage).toHaveBeenCalledWith({ type: 'unavailable' });
    expect(fixture.store.claim).toHaveBeenCalledTimes(coordinatorData.queues.length);
    // a failing step does not stop the steps behind it
    expect(pruneQueueHistoryPage).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.sweep);
    expect(fixture.store.recoverExpired).toHaveBeenCalledTimes(2);
    expect(pruneQueueHistoryPage).toHaveBeenCalledTimes(2);
  });

  it('reports hold reconciliation failing three times in a row, without the error text', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    const failure = Object.assign(new Error('fixture postgres://secret@db failure'), { code: '57014' });
    fixture.store.reconcileHolds.mockRejectedValue(failure);
    const reports = () =>
      vi.mocked(fixture.port!.postMessage).mock.calls.filter(([message]) => message.type === 'holdsFailing');
    await coordinate(coordinatorData);
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan);
    expect(fixture.store.reconcileHolds).toHaveBeenCalledTimes(2);
    expect(reports()).toEqual([]);
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan);
    expect(reports()).toEqual([[{ type: 'holdsFailing', failures: 3, code: '57014' }]]);
    // A success starts the count again.
    fixture.store.reconcileHolds.mockResolvedValueOnce(0);
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan * 3);
    expect(fixture.store.reconcileHolds).toHaveBeenCalledTimes(6);
    expect(reports()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan);
    expect(reports()).toEqual([
      [{ type: 'holdsFailing', failures: 3, code: '57014' }],
      [{ type: 'holdsFailing', failures: 3, code: '57014' }],
    ]);
  });

  it('keeps pruning while pages are full and still deleting, then stops at a short page', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    vi.mocked(pruneQueueHistoryPage)
      .mockResolvedValueOnce({ pruned: QUEUE_BATCH, fullPage: true, due: true })
      // a full page that had to keep some jobs (an open parent, an unfinished run) still goes on
      .mockResolvedValueOnce({ pruned: 3, fullPage: true, due: true })
      // FL-1265: so does a due page an open run kept whole
      .mockResolvedValueOnce({ pruned: 0, fullPage: true, due: true })
      .mockResolvedValueOnce({ pruned: 12, fullPage: false, due: true });
    await coordinate(coordinatorData);
    expect(pruneQueueHistoryPage).toHaveBeenCalledTimes(4);
    expect(pruneQueueHistoryPage).toHaveBeenNthCalledWith(1, expect.anything(), { housekeeping: true });
    expect(pruneQueueHistoryPage).toHaveBeenNthCalledWith(2, expect.anything(), { housekeeping: false });
    expect(pruneQueueHistoryPage).toHaveBeenNthCalledWith(3, expect.anything(), { housekeeping: false });
    expect(pruneQueueHistoryPage).toHaveBeenNthCalledWith(4, expect.anything(), { housekeeping: false });
  });

  it('waits for the next sweep when a full page has nothing due yet', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    vi.mocked(pruneQueueHistoryPage).mockResolvedValue({ pruned: 0, fullPage: true, due: false });
    await coordinate(coordinatorData);
    expect(pruneQueueHistoryPage).toHaveBeenCalledOnce();
  });

  it('stops pruning full pages when the sweep budget runs out', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    vi.mocked(pruneQueueHistoryPage).mockImplementation(() => {
      vi.setSystemTime(Date.now() + QUEUE_TIMING.pruneBudget);
      return Promise.resolve({ pruned: QUEUE_BATCH, fullPage: true, due: true });
    });
    await coordinate(coordinatorData);
    expect(pruneQueueHistoryPage).toHaveBeenCalledOnce();
  });

  it('does not start retention after shutdown during pending recovery', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    const recovery = Promise.withResolvers<void>();
    fixture.store.recoverExpired.mockImplementationOnce(() => recovery.promise);
    await coordinate(coordinatorData);
    fixture.port!.emit('message', { type: 'stop' });
    recovery.resolve();
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.sweep * 2);
    expect(fixture.store.recoverExpired).toHaveBeenCalledOnce();
    expect(pruneQueueHistoryPage).not.toHaveBeenCalled();
  });

  it('keeps heartbeat requests serialized and still terminates after a real heartbeat outage', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    fixture.store.claim.mockResolvedValueOnce([{ id: 'running', queue: 'deep', deadlineMs: 600_000 }]);
    await coordinate(coordinatorData);
    const heartbeat = Promise.withResolvers<void>();
    fixture.store.heartbeat.mockImplementation(() => heartbeat.promise);
    try {
      await vi.advanceTimersByTimeAsync(QUEUE_TIMING.lease);
      // One initial heartbeat and one pending request; timer wakes cannot overlap it.
      expect(fixture.store.heartbeat).toHaveBeenCalledTimes(2);
      expect(coordinatorData.supervisor.postMessage).toHaveBeenCalledWith({ type: 'terminate' });
      expect(fixture.port!.postMessage).toHaveBeenCalledWith({ type: 'cancel', id: 'running' });
    } finally {
      heartbeat.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('keeps a running backup through renewals that fail for over a minute on slow disks', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    fixture.store.claim.mockResolvedValueOnce([{ id: 'backup', queue: 'backupDatabase', deadlineMs: 600_000 }]);
    await coordinate(coordinatorData);
    fixture.store.heartbeat.mockRejectedValue(Object.assign(new Error('statement timeout'), { code: '57014' }));
    await vi.advanceTimersByTimeAsync(90_000);
    fixture.store.heartbeat.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.heartbeat * 2);
    expect(fixture.port!.postMessage).toHaveBeenCalledWith({ type: 'heartbeatFailing', code: '57014' });
    expect(fixture.port!.postMessage).not.toHaveBeenCalledWith({ type: 'cancel', id: 'backup' });
    expect(coordinatorData.supervisor.postMessage).not.toHaveBeenCalledWith({ type: 'terminate' });
  });

  it('retains a failed full reconciliation for the next ordinary wake', async () => {
    fixture.store.claim.mockRejectedValueOnce(new Error('fixture outage'));
    await coordinate(coordinatorData);
    expect(fixture.port!.postMessage).toHaveBeenCalledWith({ type: 'unavailable' });
    fixture.store.claim.mockClear();
    fixture.wake!();
    await vi.waitFor(() => expect(fixture.store.claim).toHaveBeenCalledTimes(3));
    expect(fixture.store.queuesWithUnfinishedWork).not.toHaveBeenCalled();
  });

  it('drains ingest and video backlogs before ML and keeps ML stages in deterministic model-affinity order', async () => {
    const pipelineQueues = [
      QueueName.ImageDescription,
      QueueName.FaceDetection,
      QueueName.VideoConversion,
      QueueName.SmartSearch,
      QueueName.ThumbnailGeneration,
      QueueName.MetadataExtraction,
    ];
    const dispatched: QueueClaim[] = [];
    const remaining: Record<string, number> = {
      [QueueName.MetadataExtraction]: 1,
      [QueueName.ThumbnailGeneration]: 1,
      [QueueName.VideoConversion]: 1,
      [QueueName.SmartSearch]: 2,
      [QueueName.FaceDetection]: 1,
      [QueueName.ImageDescription]: 1,
    };
    fixture.port!.postMessage = (message) => {
      if (message.type === 'execute') dispatched.push(message.claim);
    };
    fixture.store.queuesWithUnfinishedWork.mockImplementation(() =>
      Promise.resolve(pipelineQueues.filter((queue) => (remaining[queue] ?? 0) > 0)),
    );
    fixture.store.claim.mockImplementation((queue: string, workerId: string, capacity: number) => {
      const available = remaining[queue] ?? 0;
      const take = Math.min(available, capacity);
      remaining[queue] = available - take;
      return Promise.resolve(
        Array.from({ length: take }, (_, index) => ({
          id: `${queue}-${dispatched.length + index}`,
          queue,
          workerId,
          deadlineMs: 60_000,
        })),
      );
    });
    await coordinate({ ...coordinatorData, queues: pipelineQueues, capacity: 1 });
    while (dispatched.length < 7) {
      const current = dispatched.at(-1)!;
      fixture.port!.emit('message', { type: 'settled', id: current.id });
      const target = dispatched.length + 1;
      await vi.waitFor(() => expect(dispatched.length).toBeGreaterThanOrEqual(target));
    }
    expect(dispatched.map(({ queue }) => queue)).toEqual([
      QueueName.ThumbnailGeneration,
      QueueName.MetadataExtraction,
      QueueName.VideoConversion,
      QueueName.SmartSearch,
      QueueName.SmartSearch,
      QueueName.FaceDetection,
      QueueName.ImageDescription,
    ]);
  });

  it('lets one ML job in after eight earlier jobs, so a deep ingest backlog cannot starve ML (FL-2212)', async () => {
    const pipelineQueues = [QueueName.SmartSearch, QueueName.ThumbnailGeneration];
    const dispatched: QueueClaim[] = [];
    const remaining: Record<string, number> = { [QueueName.ThumbnailGeneration]: 100, [QueueName.SmartSearch]: 5 };
    fixture.port!.postMessage = (message) => {
      if (message.type === 'execute') dispatched.push(message.claim);
    };
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(pipelineQueues);
    fixture.store.claim.mockImplementation((queue: string, workerId: string, capacity: number) => {
      const take = Math.min(remaining[queue], capacity);
      remaining[queue] -= take;
      return Promise.resolve(
        Array.from({ length: take }, (_, index) => ({
          id: `${queue}-${dispatched.length + index}`,
          queue,
          workerId,
          deadlineMs: 60_000,
        })),
      );
    });
    await coordinate({ ...coordinatorData, queues: pipelineQueues, capacity: 1 });
    while (dispatched.length < 18) {
      fixture.port!.emit('message', { type: 'settled', id: dispatched.at(-1)!.id });
      const target = dispatched.length + 1;
      await vi.waitFor(() => expect(dispatched.length).toBeGreaterThanOrEqual(target));
    }
    const order = dispatched.map(({ queue }) => queue);
    expect(order.slice(0, 8)).toEqual(Array.from({ length: 8 }, () => QueueName.ThumbnailGeneration));
    expect(order[8]).toBe(QueueName.SmartSearch);
    expect(order.slice(9, 17)).toEqual(Array.from({ length: 8 }, () => QueueName.ThumbnailGeneration));
    expect(order[17]).toBe(QueueName.SmartSearch);
  });

  it('lets one other job in after eight arrivals, so a large import cannot hold up the night (FL-2543)', async () => {
    const queues = [QueueName.FaceDetection, QueueName.BackgroundTask, QueueName.Sidecar];
    const dispatched: QueueClaim[] = [];
    const remaining: Record<string, number> = {
      [QueueName.FaceDetection]: 100,
      [QueueName.BackgroundTask]: 5,
      [QueueName.Sidecar]: 5,
    };
    fixture.port!.postMessage = (message) => {
      if (message.type === 'execute') dispatched.push(message.claim);
    };
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(queues);
    fixture.store.queuesWithFrontWork.mockResolvedValue([QueueName.FaceDetection]);
    fixture.store.claim.mockImplementation((queue: string, workerId: string, capacity: number) => {
      const take = Math.min(remaining[queue], capacity);
      remaining[queue] -= take;
      return Promise.resolve(
        Array.from({ length: take }, (_, index) => ({
          id: `${queue}-${dispatched.length + index}`,
          queue,
          workerId,
          deadlineMs: 60_000,
        })),
      );
    });
    await coordinate({ ...coordinatorData, queues, capacity: 1 });
    while (dispatched.length < 18) {
      fixture.port!.emit('message', { type: 'settled', id: dispatched.at(-1)!.id });
      const target = dispatched.length + 1;
      await vi.waitFor(() => expect(dispatched.length).toBeGreaterThanOrEqual(target));
    }
    const order = dispatched.map(({ queue }) => queue);
    const arrivals = Array.from({ length: 8 }, () => QueueName.FaceDetection);
    expect(order.slice(0, 8)).toEqual(arrivals);
    expect(order.slice(9, 17)).toEqual(arrivals);
    expect([order[8], order[17]].toSorted()).toEqual([QueueName.BackgroundTask, QueueName.Sidecar]);
  });

  it('advances past a paused ML stage without stalling and lets front-of-line ML preempt backlogs', async () => {
    const pipelineQueues = [QueueName.ImageDescription, QueueName.SmartSearch, QueueName.FaceDetection];
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(pipelineQueues);
    fixture.store.claim.mockImplementation((queue: string) =>
      Promise.resolve(queue === QueueName.SmartSearch ? [] : [{ id: queue, queue, deadlineMs: 60_000 }]),
    );
    await coordinate({ ...coordinatorData, queues: pipelineQueues, capacity: 1 });
    // SmartSearch returned [] (paused/capped), so coordinator moved on to FaceDetection.
    expect(fixture.store.claim.mock.calls.map(([queue]) => queue)).toEqual([
      QueueName.SmartSearch,
      QueueName.FaceDetection,
    ]);

    fixture.store.claim.mockClear();
    fixture.store.queuesWithFrontWork.mockResolvedValue([QueueName.ImageDescription]);
    fixture.port!.emit('message', { type: 'settled', id: QueueName.FaceDetection });
    await vi.waitFor(() => expect(fixture.store.claim).toHaveBeenCalledWith(QueueName.ImageDescription, 'worker', 1));
  });

  it('skips deadlines and front-work probes and backs off idle scans when LISTEN is active', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    fixture.subscribed = true;
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue([]);
    await coordinate(coordinatorData);
    // Idle startup has no active jobs, so deadlines is never queried.
    expect(fixture.store.deadlines).not.toHaveBeenCalled();

    fixture.store.queuesWithUnfinishedWork.mockClear();
    fixture.store.queuesWithFrontWork.mockClear();
    fixture.store.claim.mockClear();

    // First idle tick backs off to 2 * scan (10 s); at 5 s no tick runs.
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan);
    expect(fixture.store.queuesWithUnfinishedWork).not.toHaveBeenCalled();

    // At 10 s the tick runs once, sees zero unfinished queues, and skips queuesWithFrontWork.
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan);
    expect(fixture.store.queuesWithUnfinishedWork).toHaveBeenCalledOnce();
    expect(fixture.store.queuesWithFrontWork).not.toHaveBeenCalled();
    expect(fixture.store.deadlines).not.toHaveBeenCalled();

    // A LISTEN wake bypasses the idle backoff immediately and dispatches work.
    fixture.store.queuesWithUnfinishedWork.mockResolvedValueOnce(['deep']);
    fixture.store.claim.mockResolvedValueOnce([{ id: 'woken', queue: 'deep', deadlineMs: 60_000 }]);
    fixture.wake!();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.port!.postMessage).toHaveBeenCalledWith({
      type: 'execute',
      claim: { id: 'woken', queue: 'deep', deadlineMs: 60_000 },
    });
  });

  it('does not back off after an empty full reconciliation while delayed unfinished work remains', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    fixture.subscribed = true;
    // Delayed job exists in 'deep' (unfinished, not yet claimable on startup reconcile).
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue(['deep']);
    fixture.store.claim.mockResolvedValue([]);
    await coordinate(coordinatorData);
    fixture.store.claim.mockClear();

    // Job becomes claimable at 5 s (the first scan interval): coordinator must dispatch at 5 s, not 10 s.
    fixture.store.claim.mockResolvedValueOnce([{ id: 'delayed-1', queue: 'deep', deadlineMs: 60_000 }]);
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.scan);
    expect(fixture.port!.postMessage).toHaveBeenCalledWith({
      type: 'execute',
      claim: { id: 'delayed-1', queue: 'deep', deadlineMs: 60_000 },
    });
  });

  it('keeps expired-claim recovery on the 30-second cadence while housekeeping backs off to 120 seconds when idle', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    fixture.subscribed = true;
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue([]);
    fixture.store.recoverExpired.mockResolvedValue(0);

    await coordinate(coordinatorData);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.store.recoverExpired).toHaveBeenCalledTimes(1);
    expect(pruneQueueHistoryPage).toHaveBeenCalledTimes(1);

    // Advance 30 s: recovery must run again on its normal 30 s cadence even with local active.size === 0,
    // while heavier housekeeping remains backed off until 120 s.
    await vi.advanceTimersByTimeAsync(QUEUE_TIMING.sweep);
    expect(fixture.store.recoverExpired).toHaveBeenCalledTimes(2);
    expect(pruneQueueHistoryPage).toHaveBeenCalledTimes(1);

    // Advance another 90 s (120 s total since startup): recovery runs at 60 s, 90 s, 120 s and housekeeping runs at 120 s.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fixture.store.recoverExpired).toHaveBeenCalledTimes(5);
    expect(pruneQueueHistoryPage).toHaveBeenCalledTimes(2);
  });

  it('keeps 30-second recovery on schedule across skipped dispatch scans and does not back off immediately after an empty NOTIFY wake', async () => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    fixture.subscribed = true;
    fixture.store.queuesWithUnfinishedWork.mockResolvedValue([]);
    fixture.store.recoverExpired.mockResolvedValue(0);

    await coordinate(coordinatorData);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.store.recoverExpired).toHaveBeenCalledTimes(1);

    // A best-effort NOTIFY arrives at 29 s before the producer transaction commits (empty at 29 s).
    await vi.advanceTimersByTimeAsync(29_000);
    fixture.wake!();
    await vi.advanceTimersByTimeAsync(0);

    // At 30 s (the next 5 s scan): recovery MUST run right on its 30 s schedule AND the periodic scan MUST NOT be skipped.
    fixture.store.queuesWithUnfinishedWork.mockResolvedValueOnce(['deep']);
    fixture.store.claim.mockResolvedValueOnce([{ id: 'post-commit', queue: 'deep', deadlineMs: 60_000 }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fixture.store.recoverExpired).toHaveBeenCalledTimes(2);
    expect(fixture.port!.postMessage).toHaveBeenCalledWith({
      type: 'execute',
      claim: { id: 'post-commit', queue: 'deep', deadlineMs: 60_000 },
    });
  });
});
