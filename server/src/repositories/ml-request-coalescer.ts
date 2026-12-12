/**
 * Adaptive in-process request coalescer for local/LAN `/predict` and `/predict-batch` ML calls.
 *
 * Scheduling policy (leader-batcher):
 * - When an endpoint is idle (`inFlight === 0`), incoming requests flush on the current microtask
 *   (`queueMicrotask`) with 0 ms added latency and zero timers, keeping isolated interactive calls
 *   instantaneous and tests using fake timers completely deadlock-free.
 * - While an endpoint already has active requests in flight (`inFlight > 0`), concurrent arrivals
 *   accumulate for up to `windowMs` (unref'd timer), flushing early as soon as either `inFlight`
 *   returns to 0 or a batch reaches capacity (`sameImageFlushThreshold` distinct tasks on one image
 *   or `maxClipBatchSize` CLIP visual images for one model).
 *
 * Two-stage batch planner:
 * 1. Same-image cross-task coalescing: distinct tasks targeting the exact same `(endpointKey, imagePath)`
 *    merge into one `/predict` call so the image is uploaded and decoded once. Duplicate top-level
 *    task keys on the same image are partitioned into separate layers and never overwrite each other.
 * 2. Concurrent CLIP visual micro-batching: remaining solo CLIP visual requests sharing the exact same
 *    `(endpointKey, modelName)` chunk into `/predict-batch` calls of up to `maxClipBatchSize` images
 *    whenever the endpoint supports `/predict-batch`.
 */

export const COALESCER_DEFAULT_WINDOW_MS = 15;
export const COALESCER_DEFAULT_MAX_CLIP_BATCH_SIZE = 16;
export const COALESCER_DEFAULT_SAME_IMAGE_FLUSH_THRESHOLD = 4;

export interface CoalesceRequest<TMeta = unknown> {
  endpointKey: string;
  imagePath: string;
  taskKey: string;
  /** Non-null only for standard CLIP visual requests eligible for `/predict-batch`. */
  clipModelName: string | null;
  signal?: AbortSignal;
  meta: TMeta;
}

export interface CoalesceItem<TMeta = unknown> {
  readonly request: CoalesceRequest<TMeta>;
  readonly settled: boolean;
  readonly aborted: boolean;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

export interface MlRequestCoalescerExecutor<TMeta> {
  /** Whether `/predict-batch` is currently usable for this endpoint (false when 404/405 is cached). */
  canBatchClip: (endpointKey: string, sample: TMeta) => boolean;
  /** Dispatch a single `/predict` request for one caller. */
  executeSingle: (item: CoalesceItem<TMeta>) => Promise<void>;
  /** Dispatch a merged multi-task `/predict` request for 2+ distinct tasks on the same image. */
  executeSameImageBatch: (imagePath: string, items: CoalesceItem<TMeta>[]) => Promise<void>;
  /** Dispatch a `/predict-batch` request for 2..maxClipBatchSize CLIP visual items sharing `modelName`. */
  executeClipBatch: (modelName: string, items: CoalesceItem<TMeta>[]) => Promise<void>;
}

export interface MlRequestCoalescerOptions {
  /** Adaptive coalescing window (ms) used only while `inFlight > 0` for an endpoint. Default: 15. */
  windowMs?: number;
  /** Maximum images per `/predict-batch` request. Default: 16. */
  maxClipBatchSize?: number;
  /** Flush immediately while `inFlight > 0` once one image accumulates this many distinct tasks. Default: 4. */
  sameImageFlushThreshold?: number;
}

type PlannedBatch<TMeta> =
  | { kind: 'single'; item: PendingEntry<TMeta> }
  | { kind: 'same-image'; imagePath: string; items: PendingEntry<TMeta>[] }
  | { kind: 'clip-batch'; modelName: string; items: PendingEntry<TMeta>[] };

interface EndpointQueue<TMeta> {
  pending: PendingEntry<TMeta>[];
  inFlight: number;
  microtaskScheduled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export const abortReasonOf = (signal: AbortSignal): unknown =>
  signal.reason !== undefined ? signal.reason : new DOMException('The operation was aborted', 'AbortError');

/** Split `total` bytes across `count` callers so the exact integer sum equals `total`. */
export const distributeBytes = (total: number, index: number, count: number): number => {
  if (count <= 1) return total;
  return Math.floor(total / count) + (index < total % count ? 1 : 0);
};

/**
 * Bind per-caller abort signals to a shared batch `AbortController`.
 *
 * Aborting one caller rejects only that caller (via `onItemAbort`) while letting sibling callers in
 * the batch continue; the shared network request aborts only if every caller in the batch has aborted.
 */
export function createBatchAbortSignal<TMeta>(
  items: readonly CoalesceItem<TMeta>[],
  onItemAbort: (item: CoalesceItem<TMeta>, reason: unknown) => void,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  let alive = items.length;

  const markAborted = (item: CoalesceItem<TMeta>, reason: unknown) => {
    alive--;
    onItemAbort(item, reason);
    if (alive <= 0 && !controller.signal.aborted) {
      controller.abort(reason);
    }
  };

  for (const item of items) {
    const signal = item.request.signal;
    if (!signal) continue;
    if (signal.aborted) {
      markAborted(item, abortReasonOf(signal));
      continue;
    }
    const listener = () => {
      markAborted(item, abortReasonOf(signal));
    };
    signal.addEventListener('abort', listener, { once: true });
    cleanups.push(() => signal.removeEventListener('abort', listener));
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) {
        fn();
      }
      cleanups.length = 0;
    },
  };
}

class PendingEntry<TMeta> implements CoalesceItem<TMeta> {
  private _settled = false;
  private detachPendingAbortFn: (() => void) | null = null;
  private onSettledFn: (() => void) | null = null;

  constructor(
    readonly request: CoalesceRequest<TMeta>,
    private readonly resolveFn: (value: unknown) => void,
    private readonly rejectFn: (reason: unknown) => void,
  ) {}

  get settled(): boolean {
    return this._settled;
  }

  get aborted(): boolean {
    return this.request.signal?.aborted === true;
  }

  setOnSettled(fn: () => void): void {
    this.onSettledFn = fn;
  }

  resolve(value: unknown): void {
    if (this._settled) return;
    this._settled = true;
    this.detachPendingAbort();
    const onSettled = this.onSettledFn;
    this.onSettledFn = null;
    onSettled?.();
    this.resolveFn(value);
  }

  reject(reason: unknown): void {
    if (this._settled) return;
    this._settled = true;
    this.detachPendingAbort();
    const onSettled = this.onSettledFn;
    this.onSettledFn = null;
    onSettled?.();
    this.rejectFn(reason);
  }

  attachPendingAbort(onAbort: () => void): void {
    const signal = this.request.signal;
    if (!signal) return;
    signal.addEventListener('abort', onAbort, { once: true });
    this.detachPendingAbortFn = () => {
      signal.removeEventListener('abort', onAbort);
      this.detachPendingAbortFn = null;
    };
  }

  detachPendingAbort(): void {
    this.detachPendingAbortFn?.();
  }
}

export class MlRequestCoalescer<TMeta> {
  private readonly endpoints = new Map<string, EndpointQueue<TMeta>>();
  private readonly windowMs: number;
  private readonly maxClipBatchSize: number;
  private readonly sameImageFlushThreshold: number;

  constructor(
    private readonly executor: MlRequestCoalescerExecutor<TMeta>,
    options: MlRequestCoalescerOptions = {},
  ) {
    const normalizeInt = (value: number | undefined, fallback: number, min: number) =>
      value !== undefined && Number.isFinite(value) ? Math.max(min, Math.trunc(value)) : fallback;
    this.windowMs = normalizeInt(options.windowMs, COALESCER_DEFAULT_WINDOW_MS, 0);
    this.maxClipBatchSize = normalizeInt(options.maxClipBatchSize, COALESCER_DEFAULT_MAX_CLIP_BATCH_SIZE, 2);
    this.sameImageFlushThreshold = normalizeInt(
      options.sameImageFlushThreshold,
      COALESCER_DEFAULT_SAME_IMAGE_FLUSH_THRESHOLD,
      2,
    );
  }

  submit<T>(request: CoalesceRequest<TMeta>): Promise<T> {
    if (request.signal?.aborted) {
      return Promise.reject(abortReasonOf(request.signal));
    }

    return new Promise<T>((resolve, reject) => {
      const entry = new PendingEntry<TMeta>(request, resolve as (value: unknown) => void, reject);
      const state = this.getOrCreateEndpoint(request.endpointKey);

      entry.attachPendingAbort(() => {
        const index = state.pending.indexOf(entry);
        if (index !== -1) {
          state.pending.splice(index, 1);
        }
        entry.reject(abortReasonOf(request.signal!));
        if (state.pending.length === 0 && state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        this.cleanupEndpoint(request.endpointKey, state);
      });

      state.pending.push(entry);

      if (state.inFlight === 0 || this.shouldFlushImmediately(state, request.endpointKey)) {
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        this.scheduleMicrotaskFlush(request.endpointKey, state);
      } else if (!state.microtaskScheduled && !state.timer) {
        state.timer = setTimeout(() => {
          state.timer = null;
          this.flush(request.endpointKey, state);
        }, this.windowMs);
        state.timer.unref?.();
      }
    });
  }

  /** Cancel pending timers and reject queued callers (e.g., on Nest module shutdown). */
  clear(reason: Error = new Error('Machine learning request coalescer cleared')): void {
    for (const state of this.endpoints.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      const pending = state.pending;
      state.pending = [];
      for (const entry of pending) {
        entry.reject(reason);
      }
    }
    this.endpoints.clear();
  }

  getPendingCount(endpointKey?: string): number {
    if (endpointKey !== undefined) {
      return this.endpoints.get(endpointKey)?.pending.length ?? 0;
    }
    let total = 0;
    for (const state of this.endpoints.values()) {
      total += state.pending.length;
    }
    return total;
  }

  getInFlightCount(endpointKey?: string): number {
    if (endpointKey !== undefined) {
      return this.endpoints.get(endpointKey)?.inFlight ?? 0;
    }
    let total = 0;
    for (const state of this.endpoints.values()) {
      total += state.inFlight;
    }
    return total;
  }

  private getOrCreateEndpoint(endpointKey: string): EndpointQueue<TMeta> {
    let state = this.endpoints.get(endpointKey);
    if (!state) {
      state = { pending: [], inFlight: 0, microtaskScheduled: false, timer: null };
      this.endpoints.set(endpointKey, state);
    }
    return state;
  }

  private scheduleMicrotaskFlush(endpointKey: string, state: EndpointQueue<TMeta>): void {
    if (state.microtaskScheduled) return;
    state.microtaskScheduled = true;
    queueMicrotask(() => {
      state.microtaskScheduled = false;
      this.flush(endpointKey, state);
    });
  }

  private partitionByImageLayers(entries: readonly PendingEntry<TMeta>[]): Map<string, PendingEntry<TMeta>[][]> {
    const byImage = new Map<string, PendingEntry<TMeta>[][]>();
    const countsByImage = new Map<string, Map<string, number>>();
    for (const entry of entries) {
      let layers = byImage.get(entry.request.imagePath);
      let taskCounts = countsByImage.get(entry.request.imagePath);
      if (!layers || !taskCounts) {
        layers = [];
        taskCounts = new Map();
        byImage.set(entry.request.imagePath, layers);
        countsByImage.set(entry.request.imagePath, taskCounts);
      }
      const layerIndex = taskCounts.get(entry.request.taskKey) ?? 0;
      taskCounts.set(entry.request.taskKey, layerIndex + 1);
      if (layerIndex === layers.length) {
        layers.push([entry]);
      } else {
        layers[layerIndex].push(entry);
      }
    }
    return byImage;
  }

  private shouldFlushImmediately(state: EndpointQueue<TMeta>, endpointKey: string): boolean {
    const byImage = this.partitionByImageLayers(state.pending);
    for (const layers of byImage.values()) {
      for (const layer of layers) {
        if (layer.length >= this.sameImageFlushThreshold) {
          return true;
        }
      }
    }

    const sample = state.pending[0]?.request.meta;
    if (sample !== undefined && this.executor.canBatchClip(endpointKey, sample)) {
      const soloClipCountByModel = new Map<string, number>();
      for (const layers of byImage.values()) {
        for (const layer of layers) {
          if (layer.length !== 1) continue;
          const modelName = layer[0].request.clipModelName;
          if (modelName === null) continue;
          const count = (soloClipCountByModel.get(modelName) ?? 0) + 1;
          if (count >= this.maxClipBatchSize) {
            return true;
          }
          soloClipCountByModel.set(modelName, count);
        }
      }
    }

    return false;
  }

  private flush(endpointKey: string, state: EndpointQueue<TMeta>): void {
    // Ignore stale microtask/timer callbacks after `clear()`.
    if (this.endpoints.get(endpointKey) !== state) return;

    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }

    if (state.pending.length === 0) {
      this.cleanupEndpoint(endpointKey, state);
      return;
    }

    const drained = state.pending;
    state.pending = [];

    const active: PendingEntry<TMeta>[] = [];
    for (const entry of drained) {
      entry.detachPendingAbort();
      if (entry.settled) continue;
      if (entry.aborted) {
        entry.reject(abortReasonOf(entry.request.signal!));
        continue;
      }
      active.push(entry);
    }

    if (active.length === 0) {
      this.cleanupEndpoint(endpointKey, state);
      return;
    }

    const canClipBatch = this.executor.canBatchClip(endpointKey, active[0].request.meta);
    const batches = this.planBatches(active, canClipBatch);

    for (const batch of batches) {
      state.inFlight++;
      void this.runBatch(endpointKey, state, batch);
    }
  }

  private planBatches(active: PendingEntry<TMeta>[], canClipBatch: boolean): PlannedBatch<TMeta>[] {
    // Stage 1: Partition entries per imagePath into layers with distinct top-level task keys.
    const byImage = this.partitionByImageLayers(active);

    // Stage 2: Multi-task same-image layers go to `/predict`; solo CLIP entries group for `/predict-batch`.
    const batches: PlannedBatch<TMeta>[] = [];
    const soloClipByModel = new Map<string, PendingEntry<TMeta>[]>();

    for (const [imagePath, layers] of byImage) {
      for (const layer of layers) {
        if (layer.length >= 2) {
          batches.push({ kind: 'same-image', imagePath, items: layer });
        } else {
          const item = layer[0];
          const modelName = item.request.clipModelName;
          if (modelName !== null && canClipBatch) {
            let group = soloClipByModel.get(modelName);
            if (!group) {
              group = [];
              soloClipByModel.set(modelName, group);
            }
            group.push(item);
          } else {
            batches.push({ kind: 'single', item });
          }
        }
      }
    }

    for (const [modelName, group] of soloClipByModel) {
      for (let offset = 0; offset < group.length; offset += this.maxClipBatchSize) {
        const chunk = group.slice(offset, offset + this.maxClipBatchSize);
        if (chunk.length === 1) {
          batches.push({ kind: 'single', item: chunk[0] });
        } else {
          batches.push({ kind: 'clip-batch', modelName, items: chunk });
        }
      }
    }

    return batches;
  }

  private async runBatch(endpointKey: string, state: EndpointQueue<TMeta>, batch: PlannedBatch<TMeta>): Promise<void> {
    const items = batch.kind === 'single' ? [batch.item] : batch.items;
    let released = false;
    const releaseInFlight = () => {
      if (released) return;
      released = true;
      state.inFlight--;
      if (this.endpoints.get(endpointKey) !== state) return;

      if (state.pending.length > 0 && state.inFlight === 0) {
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        this.scheduleMicrotaskFlush(endpointKey, state);
      } else {
        this.cleanupEndpoint(endpointKey, state);
      }
    };

    let unsettled = 0;
    for (const item of items) {
      if (item.settled) continue;
      unsettled++;
      item.setOnSettled(() => {
        unsettled--;
        if (unsettled <= 0) {
          releaseInFlight();
        }
      });
    }
    if (unsettled === 0) {
      releaseInFlight();
      return;
    }

    try {
      switch (batch.kind) {
        case 'single': {
          await this.executor.executeSingle(batch.item);
          break;
        }
        case 'same-image': {
          await this.executor.executeSameImageBatch(batch.imagePath, batch.items);
          break;
        }
        case 'clip-batch': {
          await this.executor.executeClipBatch(batch.modelName, batch.items);
          break;
        }
      }
    } catch (error) {
      for (const item of items) {
        item.reject(error);
      }
    } finally {
      for (const item of items) {
        if (!item.settled) {
          item.reject(new Error('Machine learning coalesced batch exited without settling caller'));
        }
      }
      releaseInFlight();
    }
  }

  private cleanupEndpoint(endpointKey: string, state: EndpointQueue<TMeta>): void {
    if (
      this.endpoints.get(endpointKey) === state &&
      state.inFlight === 0 &&
      state.pending.length === 0 &&
      !state.microtaskScheduled &&
      !state.timer
    ) {
      this.endpoints.delete(endpointKey);
    }
  }
}
