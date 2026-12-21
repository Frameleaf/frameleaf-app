import { SvelteMap } from 'svelte/reactivity';
import { eventManager } from '$lib/managers/event-manager.svelte';

/**
 * Browser-local downloads (FL-45).
 *
 * - `preparing`: request is active; `progress` tracks bytes received against the expected total.
 * - `ready`: file is prepared for Save, or auto-saved immediately when `saveFile` is supplied (FL-2112).
 * - `error`: request failed; the row retains its task so Retry can re-run it.
 *
 * Files within `bufferLimit()` are fetched into tab memory; larger files return a `StreamedDownload`
 * so Save delegates streaming directly to the browser. Every active transfer has an `AbortController`
 * so cancel, remove, lock, and logout abort in-flight requests cleanly.
 */

export type DownloadStatus = 'preparing' | 'ready' | 'error';

export type DownloadGroup = 'share';

export interface DownloadProgress {
  /** Bytes received so far. */
  received: number;
  /** Bytes expected, when known. */
  total?: number;
}

export interface DownloadDetails {
  /** File name displayed in the UI and used when saving. */
  name: string;
  /** Number of photos and videos included in this download. */
  count: number;
  /** Expected byte length (0 when unknown). */
  total: number;
  /** Asset identifiers covered by this download. */
  assetIds: string[];
  /** Optional surface scope (`share` for public share strip; omitted for main Downloads panel). */
  group?: DownloadGroup;
}

export interface DownloadContext {
  /** Unique identifier for this download row. */
  key: string;
  signal: AbortSignal;
  /** Reports bytes received; `total` updates expected size when announced by the server. */
  onProgress: (progress: DownloadProgress) => void;
  /** Updates displayed row metadata (e.g. after archive planning completes). */
  describe: (details: Partial<DownloadDetails>) => void;
}

/** Represents a file too large to buffer in tab memory; Save starts a browser-streamed download. */
export class StreamedDownload {
  constructor(readonly start: (name: string) => void) {}
}

/** Produces a buffered Blob or StreamedDownload; invoked again on Retry. */
export type DownloadTask = (context: DownloadContext) => Promise<Blob | StreamedDownload>;

export interface DownloadState extends DownloadDetails {
  status: DownloadStatus;
  /** Percentage from 0 to 100 (100 once ready). */
  progress: number;
  received: number;
  /** Failure captured for error UI and callers awaiting `settled()`. */
  error?: unknown;
  /** Display name with any trailing `.zip` extension stripped. */
  archiveName: string;
  /** True while a ready row holds a Blob in tab memory. */
  buffered: boolean;
}

export interface HoldLimit {
  /** Stream instead of buffering when the response omits `Content-Length`. */
  requireLength: boolean;
  /** Reserves room for `bytes` in the tab budget, returning false when it would exceed the limit. */
  fits: (bytes: number) => boolean;
  /** Set when the transfer was stopped due to exceeding the hold budget. */
  tooLarge: boolean;
}

/** Indicates a buffered fetch exceeded the tab memory budget and should fall back to streaming. */
export class TooLargeToHold extends Error {
  override name = 'TooLargeToHold';
}

/** Indicates no downloadable asset matched the request. */
export class EmptyDownloadError extends Error {
  override name = 'EmptyDownloadError';
}

/** Safari drops consecutive programmatic downloads triggered in the same tick. */
const SAVE_GAP_MS = 500;
const MIB = 1024 * 1024;

type Waiter = {
  resolve: () => void;
  reject: (error: unknown) => void;
};

const stripZipSuffix = (name: string): string => name.replace(/\.zip$/i, '');

const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));

const createAbortError = (): DOMException => new DOMException('The download was cancelled', 'AbortError');

const isAppleWebKit = (): boolean => {
  if (typeof navigator === 'undefined') {
    return false;
  }

  const agent = navigator.userAgent;
  const isIPadOS = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  return /iPad|iPhone|iPod/.test(agent) || isIPadOS || /^((?!chrome|chromium|android).)*safari/i.test(agent);
};

/**
 * Maximum aggregate size held in tab memory: 512 MiB on desktop Chromium/Firefox, or 128 MiB on
 * Safari/iOS WebKit where tab memory ceilings are tighter.
 */
export const bufferLimit = (): number => (isAppleWebKit() ? 128 : 512) * MIB;

/** Aggregates status counts for one download surface. */
export const summarizeDownloads = (rows: Iterable<DownloadState>) => {
  let total = 0;
  let preparing = 0;
  let ready = 0;
  let errors = 0;

  for (const row of rows) {
    total += 1;
    if (row.status === 'preparing') {
      preparing += 1;
    } else if (row.status === 'ready') {
      ready += 1;
    } else {
      errors += 1;
    }
  }

  return { total, preparing, ready, errors, active: preparing > 0 };
};

let downloadCounter = 0;
const generateDownloadKey = (): string => `download-${Date.now()}-${++downloadCounter}`;

/**
 * Wraps `fetch` to track streamed response bytes and enforce optional hold-budget limits before and
 * during body consumption.
 */
export const progressFetch =
  (onProgress: DownloadContext['onProgress'], fetcher: typeof fetch = fetch, limit?: HoldLimit): typeof fetch =>
  async (input, init) => {
    const response = await fetcher(input, init);
    if (!response.ok || !response.body) {
      return response;
    }

    const headerLength = Number(response.headers.get('content-length'));
    const total = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : undefined;

    if (limit && (total === undefined ? limit.requireLength : !limit.fits(total))) {
      limit.tooLarge = true;
      await response.body.cancel();
      throw new TooLargeToHold();
    }

    let received = 0;
    let admitted = total ?? 0;
    onProgress({ received, total });

    const meteredBody = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (limit && received > admitted) {
            if (!limit.fits(received)) {
              limit.tooLarge = true;
              controller.error(new TooLargeToHold());
              return;
            }
            admitted = received;
          }

          onProgress({ received, total });
          controller.enqueue(chunk);
        },
      }),
    );

    return new Response(meteredBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

class DownloadStore {
  readonly assets = new SvelteMap<string, DownloadState>();

  #tasks = new Map<string, DownloadTask>();
  /** Auto-save callbacks for rows that save immediately upon becoming ready. */
  #savers = new Map<string, (file: Blob, name: string) => void>();
  #controllers = new Map<string, AbortController>();
  #files = new Map<string, Blob | StreamedDownload>();
  #waiters = new Map<string, Waiter[]>();
  /** Per-row byte reservations for in-flight buffered fetches. */
  #reserved = new Map<string, number>();
  #reservedTotal = 0;
  #lastSaveAt = 0;

  /** Rows shown in the primary Downloads panel (ungrouped rows). */
  panelRows = $derived([...this.assets.entries()].filter(([, row]) => !row.group));

  /** True when the primary Downloads panel has at least one row. */
  isDownloading = $derived(this.panelRows.length > 0);

  /** Aggregated counts for the primary Downloads panel. */
  summary = $derived(summarizeDownloads(this.panelRows.map(([, row]) => row)));

  /** True when any ready row holds a buffered file in tab memory. */
  hasUnsavedFiles = $derived.by(() => {
    for (const row of this.assets.values()) {
      if (row.buffered) {
        return true;
      }
    }
    return false;
  });

  constructor() {
    eventManager.on({
      AuthLogout: () => this.clearAll(),
    });
  }

  /** Total bytes currently held by buffered ready downloads. */
  heldBytes(): number {
    let held = 0;
    for (const row of this.assets.values()) {
      if (row.buffered) {
        held += row.received;
      }
    }
    return held;
  }

  /** Total bytes reserved by active downloads, optionally excluding one row's reservation. */
  reservedBytes(except?: string): number {
    return this.#reservedTotal - (except === undefined ? 0 : (this.#reserved.get(except) ?? 0));
  }

  /**
   * Reserves up to `bytes` for `key` if held bytes plus active reservations remain within `bufferLimit()`.
   * Reservations only grow per row and are released when the row finishes, fails, streams, or is removed.
   */
  reserve(key: string, bytes: number): boolean {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || !this.assets.has(key)) {
      return false;
    }

    const current = this.#reserved.get(key) ?? 0;
    const next = Math.max(current, bytes);
    const available = bufferLimit() - this.heldBytes() - this.reservedBytes(key);
    if (next > available) {
      return false;
    }

    this.#reserved.set(key, next);
    this.#reservedTotal += next - current;
    return true;
  }

  release(key: string): void {
    const existing = this.#reserved.get(key);
    if (existing !== undefined) {
      this.#reservedTotal -= existing;
      this.#reserved.delete(key);
    }
  }

  /** Returns all rows belonging to a specific surface group (or ungrouped when omitted). */
  rows(group?: DownloadGroup): [string, DownloadState][] {
    return [...this.assets.entries()].filter(([, row]) => row.group === group);
  }

  /**
   * Registers a new download row in `preparing` state and launches `task`.
   * When `saveFile` is provided, the file is saved automatically once ready (including after retries).
   */
  start(
    details: Partial<DownloadDetails> & { name: string },
    task: DownloadTask,
    saveFile?: (file: Blob, name: string) => void,
  ): string {
    const key = generateDownloadKey();
    const assetIds = details.assetIds ?? [];

    this.assets.set(key, {
      name: details.name,
      count: details.count ?? assetIds.length,
      total: details.total ?? 0,
      assetIds,
      group: details.group,
      status: 'preparing',
      progress: 0,
      received: 0,
      archiveName: stripZipSuffix(details.name),
      buffered: false,
    });

    this.#tasks.set(key, task);
    if (saveFile) {
      this.#savers.set(key, saveFile);
    }

    void this.#execute(key);
    return key;
  }

  /**
   * Resolves when `key` reaches `ready`, rejects with its error on failure, or rejects with
   * `AbortError` if cancelled or removed beforehand.
   */
  settled(key: string): Promise<void> {
    const row = this.assets.get(key);
    if (!row) {
      return Promise.reject(createAbortError());
    }
    if (row.status === 'ready') {
      return Promise.resolve();
    }
    if (row.status === 'error') {
      return Promise.reject(row.error);
    }

    return new Promise((resolve, reject) => {
      const existing = this.#waiters.get(key) ?? [];
      this.#waiters.set(key, [...existing, { resolve, reject }]);
    });
  }

  /** Re-runs a failed row's task from scratch. */
  retry(key: string): void {
    const row = this.assets.get(key);
    if (!row || row.status !== 'error' || !this.#tasks.has(key)) {
      return;
    }

    this.assets.set(key, {
      ...row,
      status: 'preparing',
      progress: 0,
      received: 0,
      error: undefined,
    });
    void this.#execute(key);
  }

  /** Aborts an active download (or discards a finished row) and removes it. */
  cancel(key: string): void {
    this.remove(key);
  }

  /** Aborts any active controller, frees buffered state, removes the row, and rejects waiters. */
  remove(key: string): void {
    this.#controllers.get(key)?.abort();
    this.#controllers.delete(key);
    this.#tasks.delete(key);
    this.#savers.delete(key);
    this.#files.delete(key);
    this.release(key);
    this.assets.delete(key);
    this.#resolveWaiters(key, createAbortError());
  }

  /** Aborts all active transfers and clears every row and buffer. */
  clearAll(): void {
    for (const key of this.assets.keys()) {
      this.remove(key);
    }
    for (const controller of this.#controllers.values()) {
      controller.abort();
    }

    this.#controllers.clear();
    this.#tasks.clear();
    this.#savers.clear();
    this.#files.clear();
    this.#reserved.clear();
    this.#reservedTotal = 0;
    this.#lastSaveAt = 0;
  }

  /** Removes completed and errored rows for the given surface while keeping preparing rows. */
  clearFinished(group?: DownloadGroup): void {
    for (const [key, row] of this.rows(group)) {
      if (row.status !== 'preparing') {
        this.remove(key);
      }
    }
  }

  /** Returns the buffered Blob for a ready row, if present. */
  file(key: string): Blob | undefined {
    const payload = this.assets.get(key)?.status === 'ready' ? this.#files.get(key) : undefined;
    return payload instanceof Blob ? payload : undefined;
  }

  /**
   * Triggers browser saving for a ready row (buffered via `saveFile`, or streamed via `StreamedDownload`)
   * and removes the row. Returns `false` if the row is not ready.
   */
  save(key: string, saveFile: (file: Blob, name: string) => void): boolean {
    const row = this.assets.get(key);
    const payload = row?.status === 'ready' ? this.#files.get(key) : undefined;
    if (!row || !payload) {
      return false;
    }

    if (payload instanceof StreamedDownload) {
      payload.start(row.name);
    } else {
      saveFile(payload, row.name);
    }

    this.remove(key);
    return true;
  }

  #resolveWaiters(key: string, error?: unknown): void {
    const waiters = this.#waiters.get(key);
    this.#waiters.delete(key);

    for (const waiter of waiters ?? []) {
      if (error === undefined) {
        waiter.resolve();
      } else {
        waiter.reject(error);
      }
    }
  }

  #scheduleAutoSave(key: string): void {
    const saveFile = this.#savers.get(key);
    if (!saveFile) {
      return;
    }

    // Space out rapid saves using the last real save timestamp so Safari does not drop concurrent triggers.
    const delayMs = this.#lastSaveAt + SAVE_GAP_MS - Date.now();
    if (delayMs > 0) {
      setTimeout(() => this.#scheduleAutoSave(key), delayMs);
    } else if (this.save(key, saveFile)) {
      this.#lastSaveAt = Date.now();
    }
  }

  async #execute(key: string): Promise<void> {
    const task = this.#tasks.get(key);
    if (!task) {
      return;
    }

    const controller = new AbortController();
    this.#controllers.set(key, controller);
    const getActiveRow = () => (this.#controllers.get(key) === controller ? this.assets.get(key) : undefined);

    const onProgress = ({ received, total }: DownloadProgress) => {
      const row = getActiveRow();
      if (!row) {
        return;
      }

      const expected = total ?? row.total;
      // Cap at 99% until completion because archive totals are estimates.
      const nextPercent = expected > 0 ? Math.floor(clampPercent(Math.min(99, (received / expected) * 100))) : 0;
      if (nextPercent === Math.floor(row.progress) && expected === row.total) {
        return;
      }

      this.assets.set(key, {
        ...row,
        received,
        total: expected,
        progress: nextPercent,
      });
    };

    const describe = (details: Partial<DownloadDetails>) => {
      const row = getActiveRow();
      if (!row) {
        return;
      }

      const name = details.name ?? row.name;
      this.assets.set(key, {
        ...row,
        ...details,
        name,
        archiveName: stripZipSuffix(name),
      });
    };

    try {
      const payload = await task({ key, signal: controller.signal, onProgress, describe });
      const row = getActiveRow();
      if (!row || controller.signal.aborted) {
        return;
      }

      this.#files.set(key, payload);
      const buffered = payload instanceof Blob;
      this.assets.set(key, {
        ...row,
        status: 'ready',
        progress: 100,
        received: buffered ? payload.size : 0,
        total: row.total || (buffered ? payload.size : 0),
        buffered,
      });

      this.#resolveWaiters(key);
      this.#scheduleAutoSave(key);
    } catch (error) {
      const row = getActiveRow();
      if (!row || controller.signal.aborted) {
        return;
      }

      this.assets.set(key, { ...row, status: 'error', error });
      this.#resolveWaiters(key, error ?? new Error('Download failed'));
    } finally {
      if (this.#controllers.get(key) === controller) {
        this.#controllers.delete(key);
        // Once ready, buffered bytes count toward heldBytes(); failed/streamed rows hold nothing.
        this.release(key);
      }
    }
  }
}

export const downloadManager = new DownloadStore();

/**
 * Fetches a file into tab memory if it fits within the aggregate `bufferLimit()`, otherwise returns
 * `stream` so Save triggers a browser-streamed download instead.
 */
export const holdOrStream = async (
  { key, signal, onProgress }: DownloadContext,
  {
    size,
    request,
    stream,
    fetcher = fetch,
  }: {
    size?: number;
    request: (fetch: typeof globalThis.fetch) => Promise<Blob | undefined>;
    stream: StreamedDownload;
    fetcher?: typeof globalThis.fetch;
  },
): Promise<Blob | StreamedDownload> => {
  if (size !== undefined && !downloadManager.reserve(key, size)) {
    return stream;
  }

  const limit: HoldLimit = {
    requireLength: size === undefined,
    fits: (bytes) => downloadManager.reserve(key, bytes),
    tooLarge: false,
  };

  const fallbackToStream = (): StreamedDownload => {
    downloadManager.release(key);
    return stream;
  };

  try {
    const blob = await request(progressFetch(onProgress, fetcher, limit));
    if (limit.tooLarge) {
      return fallbackToStream();
    }

    if (!(blob instanceof Blob)) {
      throw signal.aborted ? createAbortError() : new Error('The download was interrupted');
    }

    return blob;
  } catch (error) {
    if (limit.tooLarge || error instanceof TooLargeToHold) {
      return fallbackToStream();
    }

    downloadManager.release(key);
    throw error;
  }
};
