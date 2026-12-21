import { describe, expect, it, vi } from 'vitest';
import { ExecutorQueue as TaskQueue } from '$lib/utils/executor-queue';

const ExecutorQueue = TaskQueue;
function createGate<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  function capture(res: (value: T | PromiseLike<T>) => void) {
    resolve = res;
  }
  const promise = new Promise<T>(capture);
  return { promise, resolve };
}
async function runsSequentiallyInOrder() {
  const queue = new TaskQueue({ concurrency: 1 });
  expect(await queue.addTask(() => Promise.resolve(10))).toBe(10);
  expect(await queue.addTask(() => Promise.resolve(11))).toBe(11);
  expect(await queue.addTask(() => Promise.resolve(12))).toBe(12);
}
function serialSuite() {
  it('resolves sequentially queued promises in submission order', runsSequentiallyInOrder);
}
function concurrencySuite() {
  it('starts tasks in FIFO order and respects concurrency', async () => {
    const eq = new ExecutorQueue({ concurrency: 2 });
    const started: number[] = [];
    const releases: Array<() => void> = [];
    const tasks = Array.from({ length: 4 }, (_, id) =>
      eq.addTask(() => {
        started.push(id);
        return new Promise<number>((resolve) => {
          releases.push(() => resolve(id));
        });
      }),
    );
    expect(started).toEqual([0, 1]);
    releases[1]();
    await tasks[1];
    expect(started).toEqual([0, 1, 2]);
    releases[0]();
    await tasks[0];
    expect(started).toEqual([0, 1, 2, 3]);
    releases[2]();
    releases[3]();
    expect(await Promise.all(tasks)).toEqual([0, 1, 2, 3]);
  });
  it.each([0, -1, 1.5, NaN, Infinity, -Infinity])(
    'defaults invalid constructor concurrency %s to two',
    (concurrency) => {
      expect(new ExecutorQueue({ concurrency }).concurrency).toBe(2);
    },
  );
  it.each([0, -1, 1.5, NaN, Infinity, -Infinity])('ignores invalid concurrency assignment %s', (concurrency) => {
    const eq = new ExecutorQueue({ concurrency: 2 });
    // Stop the original Infinity loop at its first dispatch, so this regression cannot hang tests.
    vi.spyOn(eq as unknown as { tryRun(): void }, 'tryRun').mockImplementation(() => {
      throw new Error('Invalid concurrency dispatched a task');
    });
    expect(() => {
      eq.concurrency = concurrency;
    }).not.toThrow();
    expect(eq.concurrency).toBe(2);
  });
  it('does not loop over unused slots for a large valid concurrency', () => {
    const eq = new ExecutorQueue();
    vi.spyOn(eq as unknown as { tryRun(): void }, 'tryRun').mockImplementation(() => {
      throw new Error('Empty queue dispatched a task');
    });
    expect(() => {
      eq.concurrency = Number.MAX_SAFE_INTEGER;
    }).not.toThrow();
    expect(eq.concurrency).toBe(Number.MAX_SAFE_INTEGER);
  });
  it('raises capacity immediately and lowering it lets running tasks finish', async () => {
    const eq = new ExecutorQueue({ concurrency: 1 });
    const started: number[] = [];
    const releases: Array<() => void> = [];
    const tasks = Array.from({ length: 4 }, (_, id) =>
      eq.addTask(() => {
        started.push(id);
        return new Promise<number>((resolve) => {
          releases.push(() => resolve(id));
        });
      }),
    );
    eq.concurrency = 3;
    expect(started).toEqual([0, 1, 2]);
    eq.concurrency = 1;
    releases[0]();
    releases[1]();
    await Promise.all([tasks[0], tasks[1]]);
    expect(started).toEqual([0, 1, 2]);
    releases[2]();
    await tasks[2];
    expect(started).toEqual([0, 1, 2, 3]);
    releases[3]();
    expect(await Promise.all(tasks)).toEqual([0, 1, 2, 3]);
  });
  it('propagates thrown and rejected errors and keeps draining', async () => {
    const eq = new ExecutorQueue({ concurrency: 1 });
    const thrown = new Error('thrown');
    const rejected = new Error('rejected');
    const tasks = [
      eq.addTask(() => {
        throw thrown;
      }),
      eq.addTask(() => Promise.reject(rejected)),
      eq.addTask(() => Promise.resolve('last')),
    ];
    expect(await Promise.allSettled(tasks)).toEqual([
      { status: 'rejected', reason: thrown },
      { status: 'rejected', reason: rejected },
      { status: 'fulfilled', value: 'last' },
    ]);
  });
  it('drains a large pending batch in FIFO order', async () => {
    const eq = new ExecutorQueue({ concurrency: 1 });
    const gate = createGate();
    const first = eq.addTask(() => gate.promise);
    const started: number[] = [];
    const tasks = Array.from({ length: 5000 }, (_, id) =>
      eq.addTask(async () => {
        started.push(id);
        return id;
      }),
    );
    gate.resolve();
    await first;
    const expected = Array.from({ length: 5000 }, (_, id) => id);
    expect(await Promise.all(tasks)).toEqual(expected);
    expect(started).toEqual(expected);
  });
  it('rejects only pending promises with a supplied reason and can be reused after clear', async () => {
    const eq = new ExecutorQueue({ concurrency: 1 });
    const gate = createGate<string>();
    const started: string[] = [];
    const first = eq.addTask(() => gate.promise);
    const pending = Array.from({ length: 20 }, () => eq.addTask(async () => void started.push('cancelled')));
    const settled = Promise.allSettled(pending);
    const reason = new Error('cancel');
    eq.clear(reason);
    eq.clear(reason);
    const next = eq.addTask(async () => {
      started.push('next');
      return 'next';
    });
    expect(await settled).toEqual(pending.map(() => ({ status: 'rejected', reason })));
    gate.resolve('first');
    expect(await first).toBe('first');
    expect(await next).toBe('next');
    expect(started).toEqual(['next']);
  });
  async function clearsAfterPartialDequeue() {
    const eq = new ExecutorQueue({ concurrency: 1 });
    const firstGate = createGate();
    const secondGate = createGate<string>();
    const first = eq.addTask(() => firstGate.promise);
    const second = eq.addTask(() => secondGate.promise);
    const pending = Array.from({ length: 30 }, () => eq.addTask(async () => 'cancelled'));
    const settled = Promise.allSettled(pending);
    firstGate.resolve();
    await first;
    const reason = new Error('cancel after dequeue');
    eq.clear(reason);
    expect(await settled).toEqual(pending.map(() => ({ status: 'rejected', reason })));
    const next = eq.addTask(async () => 'next');
    secondGate.resolve('second');
    expect(await second).toBe('second');
    expect(await next).toBe('next');
  }
  it('clears after dequeuing part of a pending batch without rejecting its running task', clearsAfterPartialDequeue);
  it('starts reentrant submissions immediately when capacity permits, even during draining', async () => {
    const eq = new ExecutorQueue({ concurrency: 1 });
    const gate = createGate();
    const first = eq.addTask(() => gate.promise);
    const started: string[] = [];
    let nested!: Promise<string>;
    const next = eq.addTask(async () => {
      started.push('outer');
      eq.concurrency = 2;
      nested = eq.addTask(async () => {
        started.push('inner');
        return 'inner';
      });
      expect(started).toEqual(['outer', 'inner']);
      eq.clear();
      return 'outer';
    });
    gate.resolve();
    await first;
    expect(started).toEqual(['outer', 'inner']);
    expect(await next).toBe('outer');
    expect(await nested).toBe('inner');
  });
  it.each([1, 4])(
    'settles a large pending batch of synchronous failures at concurrency %s and can be reused',
    async (concurrency) => {
      const eq = new ExecutorQueue({ concurrency });
      const gate = createGate();
      const blockers = Array.from({ length: concurrency }, () => eq.addTask(() => gate.promise));
      const started: number[] = [];
      const failures = Array.from({ length: 5000 }, (_, id) => new Error(`failure ${id}`));
      const settled: unknown[] = [];
      const tasks = failures.map((error, id) =>
        eq
          .addTask(() => {
            started.push(id);
            throw error;
          })
          .catch((error_: unknown) => {
            settled.push(error_);
            return error_;
          }),
      );
      gate.resolve();
      await blockers[0];
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      try {
        // Check settlement before awaiting the batch, so an overflowing implementation cannot hang.
        expect(settled).toHaveLength(failures.length);
        expect(started).toEqual(failures.map((_, id) => id));
        expect(await Promise.all(tasks)).toEqual(failures);
        let reused = false;
        const next = eq.addTask(async () => {
          reused = true;
          return 'next';
        });
        expect(reused).toBe(true);
        expect(await next).toBe('next');
      } finally {
        eq.clear();
      }
    },
  );
  it('rejects queued-but-not-started tasks on clear() without touching running ones', async () => {
    const eq = new ExecutorQueue({ concurrency: 1 });
    const gate = createGate<string>();
    const first = eq.addTask(() => gate.promise);
    const second = eq.addTask(() => Promise.resolve('second'));
    // `second` is still waiting for a slot behind `first`; clearing must drop only that one.
    eq.clear();
    await expect(second).rejects.toThrow();
    gate.resolve('first');
    await expect(first).resolves.toBe('first');
  });
}
describe('ExecutorQueue serial execution', serialSuite);
describe('ExecutorQueue concurrency, draining, and cancellation', concurrencySuite);
