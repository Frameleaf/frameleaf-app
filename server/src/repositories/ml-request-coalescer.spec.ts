import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type CoalesceItem,
  MlRequestCoalescer,
  type MlRequestCoalescerExecutor,
  createBatchAbortSignal,
  distributeBytes,
} from 'src/repositories/ml-request-coalescer.js';

describe(MlRequestCoalescer.name, () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const makeExecutor = (
    overrides: Partial<MlRequestCoalescerExecutor<string>> = {},
  ): {
    executor: MlRequestCoalescerExecutor<string>;
    singles: Array<CoalesceItem<string>>;
    sameImageBatches: Array<{ imagePath: string; items: Array<CoalesceItem<string>> }>;
    clipBatches: Array<{ modelName: string; items: Array<CoalesceItem<string>> }>;
  } => {
    const singles: Array<CoalesceItem<string>> = [];
    const sameImageBatches: Array<{ imagePath: string; items: Array<CoalesceItem<string>> }> = [];
    const clipBatches: Array<{ modelName: string; items: Array<CoalesceItem<string>> }> = [];

    const executor: MlRequestCoalescerExecutor<string> = {
      canBatchClip: () => true,
      executeSingle: (item) => {
        singles.push(item);
        item.resolve(`single:${item.request.meta}`);
        return Promise.resolve();
      },
      executeSameImageBatch: (imagePath, items) => {
        sameImageBatches.push({ imagePath, items });
        for (const item of items) {
          item.resolve(`same-image:${item.request.meta}`);
        }
        return Promise.resolve();
      },
      executeClipBatch: (modelName, items) => {
        clipBatches.push({ modelName, items });
        for (const item of items) {
          item.resolve(`clip-batch:${modelName}:${item.request.meta}`);
        }
        return Promise.resolve();
      },
      ...overrides,
    };

    return { executor, singles, sameImageBatches, clipBatches };
  };

  it('dispatches an isolated idle request on the microtask without using timers (fake-timer safe)', async () => {
    vi.useFakeTimers();
    const { executor, singles } = makeExecutor();
    const sut = new MlRequestCoalescer(executor, { windowMs: 15 });

    const result = await sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/a.jpg',
      taskKey: 'clip',
      clipModelName: 'ViT-B-32',
      meta: 'a',
    });

    expect(result).toBe('single:a');
    expect(singles).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(sut.getPendingCount()).toBe(0);
    expect(sut.getInFlightCount()).toBe(0);
  });

  it('coalesces concurrent distinct tasks on the same image into one same-image batch', async () => {
    vi.useFakeTimers();
    const { executor, singles, sameImageBatches, clipBatches } = makeExecutor();
    const sut = new MlRequestCoalescer(executor);

    const results = await Promise.all([
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'clip',
        clipModelName: 'ViT-B-32',
        meta: 'clip-a',
      }),
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'facial-recognition',
        clipModelName: null,
        meta: 'face-a',
      }),
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'ocr',
        clipModelName: null,
        meta: 'ocr-a',
      }),
    ]);

    expect(results).toEqual(['same-image:clip-a', 'same-image:face-a', 'same-image:ocr-a']);
    expect(sameImageBatches).toHaveLength(1);
    expect(sameImageBatches[0].imagePath).toBe('/img/a.jpg');
    expect(sameImageBatches[0].items.map((item) => item.request.taskKey)).toEqual([
      'clip',
      'facial-recognition',
      'ocr',
    ]);
    expect(singles).toHaveLength(0);
    expect(clipBatches).toHaveLength(0);
  });

  it('splits duplicate top-level task keys on the same image into separate batches', async () => {
    const { executor, singles, sameImageBatches } = makeExecutor();
    const sut = new MlRequestCoalescer(executor);

    const results = await Promise.all([
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'facial-recognition',
        clipModelName: null,
        meta: 'face-1',
      }),
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'facial-recognition',
        clipModelName: null,
        meta: 'face-2',
      }),
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'ocr',
        clipModelName: null,
        meta: 'ocr-1',
      }),
    ]);

    expect(results).toEqual(['same-image:face-1', 'single:face-2', 'same-image:ocr-1']);
    expect(sameImageBatches).toHaveLength(1);
    expect(sameImageBatches[0].items.map((item) => item.request.meta)).toEqual(['face-1', 'ocr-1']);
    expect(singles).toHaveLength(1);
    expect(singles[0].request.meta).toBe('face-2');
  });

  it('batches concurrent distinct-image CLIP requests by modelName and chunks at maxClipBatchSize', async () => {
    const { executor, singles, clipBatches } = makeExecutor();
    const sut = new MlRequestCoalescer(executor, { maxClipBatchSize: 3 });

    const results = await Promise.all([
      ...Array.from({ length: 7 }, (_, i) =>
        sut.submit<string>({
          endpointKey: 'ep-1',
          imagePath: `/img/${i}.jpg`,
          taskKey: 'clip',
          clipModelName: 'model-a',
          meta: `a-${i}`,
        }),
      ),
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/other.jpg',
        taskKey: 'clip',
        clipModelName: 'model-b',
        meta: 'b-0',
      }),
    ]);

    expect(clipBatches).toHaveLength(2);
    expect(clipBatches[0].modelName).toBe('model-a');
    expect(clipBatches[0].items.map((item) => item.request.meta)).toEqual(['a-0', 'a-1', 'a-2']);
    expect(clipBatches[1].modelName).toBe('model-a');
    expect(clipBatches[1].items.map((item) => item.request.meta)).toEqual(['a-3', 'a-4', 'a-5']);
    // Trailing 7th item of model-a and solo item of model-b dispatch as singles.
    expect(singles.map((item) => item.request.meta)).toEqual(['a-6', 'b-0']);
    expect(results).toEqual([
      'clip-batch:model-a:a-0',
      'clip-batch:model-a:a-1',
      'clip-batch:model-a:a-2',
      'clip-batch:model-a:a-3',
      'clip-batch:model-a:a-4',
      'clip-batch:model-a:a-5',
      'single:a-6',
      'single:b-0',
    ]);
  });

  it('combines same-image coalescing and CLIP batching in a single flush without cross-endpoint mixing', async () => {
    const { executor, singles, sameImageBatches, clipBatches } = makeExecutor();
    const sut = new MlRequestCoalescer(executor);

    await Promise.all([
      sut.submit({
        endpointKey: 'ep-1',
        imagePath: '/img/shared.jpg',
        taskKey: 'clip',
        clipModelName: 'ViT-B-32',
        meta: 'ep1-shared-clip',
      }),
      sut.submit({
        endpointKey: 'ep-1',
        imagePath: '/img/shared.jpg',
        taskKey: 'ocr',
        clipModelName: null,
        meta: 'ep1-shared-ocr',
      }),
      sut.submit({
        endpointKey: 'ep-1',
        imagePath: '/img/b.jpg',
        taskKey: 'clip',
        clipModelName: 'ViT-B-32',
        meta: 'ep1-b',
      }),
      sut.submit({
        endpointKey: 'ep-1',
        imagePath: '/img/c.jpg',
        taskKey: 'clip',
        clipModelName: 'ViT-B-32',
        meta: 'ep1-c',
      }),
      sut.submit({
        endpointKey: 'ep-2',
        imagePath: '/img/shared.jpg',
        taskKey: 'clip',
        clipModelName: 'ViT-B-32',
        meta: 'ep2-shared-clip',
      }),
    ]);

    expect(sameImageBatches).toHaveLength(1);
    expect(sameImageBatches[0].items.map((i) => i.request.meta)).toEqual(['ep1-shared-clip', 'ep1-shared-ocr']);
    expect(clipBatches).toHaveLength(1);
    expect(clipBatches[0].items.map((i) => i.request.meta)).toEqual(['ep1-b', 'ep1-c']);
    expect(singles).toHaveLength(1);
    expect(singles[0].request.meta).toBe('ep2-shared-clip');
  });

  it('still runs same-image coalescing even when canBatchClip returns false', async () => {
    const { executor, singles, sameImageBatches, clipBatches } = makeExecutor({
      canBatchClip: () => false,
    });
    const sut = new MlRequestCoalescer(executor);

    await Promise.all([
      sut.submit({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'clip',
        clipModelName: 'ViT-B-32',
        meta: 'a-clip',
      }),
      sut.submit({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'ocr',
        clipModelName: null,
        meta: 'a-ocr',
      }),
      sut.submit({
        endpointKey: 'ep-1',
        imagePath: '/img/b.jpg',
        taskKey: 'clip',
        clipModelName: 'ViT-B-32',
        meta: 'b-clip',
      }),
      sut.submit({
        endpointKey: 'ep-1',
        imagePath: '/img/c.jpg',
        taskKey: 'clip',
        clipModelName: 'ViT-B-32',
        meta: 'c-clip',
      }),
    ]);

    expect(sameImageBatches).toHaveLength(1);
    expect(clipBatches).toHaveLength(0);
    expect(singles.map((s) => s.request.meta)).toEqual(['b-clip', 'c-clip']);
  });

  it('uses an adaptive window while inFlight > 0 and flushes early on completion or capacity', async () => {
    vi.useFakeTimers();
    const firstGate = Promise.withResolvers<void>();
    const { executor, singles, clipBatches } = makeExecutor({
      executeSingle: async (item) => {
        singles.push(item);
        if (item.request.meta === 'leader') {
          await firstGate.promise;
        }
        item.resolve(`single:${item.request.meta}`);
      },
    });
    const sut = new MlRequestCoalescer(executor, { windowMs: 15, maxClipBatchSize: 3 });

    // Start leader request; flushes on microtask and holds inFlight === 1.
    const leader = sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/leader.jpg',
      taskKey: 'ocr',
      clipModelName: null,
      meta: 'leader',
    });
    await Promise.resolve();
    expect(sut.getInFlightCount('ep-1')).toBe(1);

    // Enqueue 2 CLIP requests while inFlight > 0: buffered until windowMs or capacity.
    const p1 = sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/1.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      meta: '1',
    });
    const p2 = sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/2.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      meta: '2',
    });
    await Promise.resolve();
    expect(sut.getPendingCount('ep-1')).toBe(2);
    expect(clipBatches).toHaveLength(0);

    // Reaching maxClipBatchSize (3) flushes immediately without waiting for windowMs!
    const p3 = sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/3.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      meta: '3',
    });
    await expect(Promise.all([p1, p2, p3])).resolves.toEqual(['clip-batch:m1:1', 'clip-batch:m1:2', 'clip-batch:m1:3']);
    expect(clipBatches).toHaveLength(1);

    // Enqueue 2 more while leader is still in flight, then advance windowMs to flush.
    const p4 = sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/4.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      meta: '4',
    });
    const p5 = sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/5.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      meta: '5',
    });
    await Promise.resolve();
    expect(clipBatches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(15);
    await expect(Promise.all([p4, p5])).resolves.toEqual(['clip-batch:m1:4', 'clip-batch:m1:5']);
    expect(clipBatches).toHaveLength(2);

    // Enqueue 2 more while leader is still in flight, then release leader -> flushes immediately without advancing timers!
    const p6 = sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/6.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      meta: '6',
    });
    const p7 = sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/7.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      meta: '7',
    });
    firstGate.resolve();
    await expect(Promise.all([leader, p6, p7])).resolves.toEqual([
      'single:leader',
      'clip-batch:m1:6',
      'clip-batch:m1:7',
    ]);
    expect(clipBatches).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects pre-aborted and pending-aborted callers without affecting sibling callers', async () => {
    vi.useFakeTimers();
    const leaderGate = Promise.withResolvers<void>();
    const { executor, singles } = makeExecutor({
      executeSingle: async (item) => {
        singles.push(item);
        if (item.request.meta === 'leader') await leaderGate.promise;
        item.resolve(`single:${item.request.meta}`);
      },
    });
    const sut = new MlRequestCoalescer(executor, { windowMs: 15 });

    const preAborted = new AbortController();
    preAborted.abort(new Error('already-aborted'));
    await expect(
      sut.submit({
        endpointKey: 'ep-1',
        imagePath: '/img/x.jpg',
        taskKey: 'clip',
        clipModelName: 'm1',
        signal: preAborted.signal,
        meta: 'pre',
      }),
    ).rejects.toThrow('already-aborted');

    const leader = sut.submit({
      endpointKey: 'ep-1',
      imagePath: '/img/leader.jpg',
      taskKey: 'ocr',
      clipModelName: null,
      meta: 'leader',
    });
    await Promise.resolve();

    const cancelMe = new AbortController();
    const cancelled = sut.submit({
      endpointKey: 'ep-1',
      imagePath: '/img/a.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      signal: cancelMe.signal,
      meta: 'cancelled',
    });
    const healthy = sut.submit({
      endpointKey: 'ep-1',
      imagePath: '/img/b.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      meta: 'healthy',
    });

    cancelMe.abort(new Error('cancelled-while-queued'));
    await expect(cancelled).rejects.toThrow('cancelled-while-queued');

    leaderGate.resolve();
    await expect(Promise.all([leader, healthy])).resolves.toEqual(['single:leader', 'single:healthy']);
  });

  it('clears pending timers and rejects queued entries on clear()', async () => {
    vi.useFakeTimers();
    const leaderGate = Promise.withResolvers<void>();
    const { executor } = makeExecutor({
      executeSingle: async (item) => {
        if (item.request.meta === 'leader') await leaderGate.promise;
        item.resolve('ok');
      },
    });
    const sut = new MlRequestCoalescer(executor, { windowMs: 15 });

    const leader = sut.submit({
      endpointKey: 'ep-1',
      imagePath: '/img/leader.jpg',
      taskKey: 'ocr',
      clipModelName: null,
      meta: 'leader',
    });
    await Promise.resolve();

    const queued = sut.submit({
      endpointKey: 'ep-1',
      imagePath: '/img/q.jpg',
      taskKey: 'clip',
      clipModelName: 'm1',
      meta: 'queued',
    });
    expect(sut.getPendingCount()).toBe(1);

    sut.clear(new Error('shutdown'));
    await expect(queued).rejects.toThrow('shutdown');
    expect(sut.getPendingCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    leaderGate.resolve();
    await expect(leader).resolves.toBe('ok');
  });

  it('createBatchAbortSignal aborts the shared signal only when every caller aborts', () => {
    const a = new AbortController();
    const b = new AbortController();
    const abortedItems: string[] = [];
    const items = [
      {
        request: {
          endpointKey: 'ep',
          imagePath: '/a',
          taskKey: 'clip',
          clipModelName: 'm',
          signal: a.signal,
          meta: 'a',
        },
        settled: false,
        aborted: false,
        resolve: () => {},
        reject: () => {},
      },
      {
        request: {
          endpointKey: 'ep',
          imagePath: '/b',
          taskKey: 'clip',
          clipModelName: 'm',
          signal: b.signal,
          meta: 'b',
        },
        settled: false,
        aborted: false,
        resolve: () => {},
        reject: () => {},
      },
    ];

    const { signal, cleanup } = createBatchAbortSignal(items, (item) => {
      abortedItems.push(item.request.meta);
    });

    a.abort(new Error('stop-a'));
    expect(abortedItems).toEqual(['a']);
    expect(signal.aborted).toBe(false);

    b.abort(new Error('stop-b'));
    expect(abortedItems).toEqual(['a', 'b']);
    expect(signal.aborted).toBe(true);
    cleanup();
  });

  it('flushes immediately when solo CLIP layers on a multi-task image reach maxClipBatchSize', async () => {
    vi.useFakeTimers();
    const leaderGate = Promise.withResolvers<void>();
    const { executor, sameImageBatches, clipBatches } = makeExecutor({
      executeSingle: async (item) => {
        if (item.request.meta === 'leader') await leaderGate.promise;
        item.resolve(`single:${item.request.meta}`);
      },
    });
    const sut = new MlRequestCoalescer(executor, {
      windowMs: 50,
      maxClipBatchSize: 2,
      sameImageFlushThreshold: 4,
    });

    const leader = sut.submit<string>({
      endpointKey: 'ep-1',
      imagePath: '/img/leader.jpg',
      taskKey: 'ocr',
      clipModelName: null,
      meta: 'leader',
    });
    await Promise.resolve();

    // Queue CLIP + OCR + CLIP + CLIP on the same image while leader is active:
    // Layer 0 merges CLIP+OCR, leaving 2 solo CLIP layers that already satisfy maxClipBatchSize=2.
    const pending = Promise.all([
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'clip',
        clipModelName: 'm1',
        meta: 'c1',
      }),
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'ocr',
        clipModelName: null,
        meta: 'o1',
      }),
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'clip',
        clipModelName: 'm1',
        meta: 'c2',
      }),
      sut.submit<string>({
        endpointKey: 'ep-1',
        imagePath: '/img/a.jpg',
        taskKey: 'clip',
        clipModelName: 'm1',
        meta: 'c3',
      }),
    ]);

    // Must flush on microtask without advancing the 50 ms timer or releasing the leader.
    await expect(pending).resolves.toEqual(['same-image:c1', 'same-image:o1', 'clip-batch:m1:c2', 'clip-batch:m1:c3']);
    expect(sameImageBatches).toHaveLength(1);
    expect(clipBatches).toHaveLength(1);
    expect(clipBatches[0].items.map((item) => item.request.meta)).toEqual(['c2', 'c3']);

    leaderGate.resolve();
    await expect(leader).resolves.toBe('single:leader');
  });

  it('falls back to defaults when numeric options are non-finite', async () => {
    const { executor, clipBatches } = makeExecutor();
    const sut = new MlRequestCoalescer(executor, {
      windowMs: NaN,
      maxClipBatchSize: NaN,
      sameImageFlushThreshold: Infinity,
    });

    await expect(
      Promise.all([
        sut.submit<string>({
          endpointKey: 'ep-1',
          imagePath: '/img/1.jpg',
          taskKey: 'clip',
          clipModelName: 'm1',
          meta: '1',
        }),
        sut.submit<string>({
          endpointKey: 'ep-1',
          imagePath: '/img/2.jpg',
          taskKey: 'clip',
          clipModelName: 'm1',
          meta: '2',
        }),
      ]),
    ).resolves.toEqual(['clip-batch:m1:1', 'clip-batch:m1:2']);
    expect(clipBatches).toHaveLength(1);
  });

  it('distributeBytes splits integer totals without losing or double-counting bytes', () => {
    expect([0, 1, 2].map((i) => distributeBytes(10, i, 3))).toEqual([4, 3, 3]);
    expect([0, 1, 2, 3].map((i) => distributeBytes(4, i, 4))).toEqual([1, 1, 1, 1]);
    expect(distributeBytes(42, 0, 1)).toBe(42);
  });
});
