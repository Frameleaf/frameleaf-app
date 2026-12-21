import { AbortError, handlePromiseError } from '$lib/utils';

interface Options {
  concurrency: number;
}

type PendingEntry = {
  execute: () => Promise<void>;
  reject: (reason?: unknown) => void;
};

const COMPACT_THRESHOLD = 1024;
const DEFAULT_CONCURRENCY = 2;

export class ExecutorQueue {
  #items: Array<PendingEntry | undefined> = [];
  #cursor = 0;
  #activeCount = 0;
  #isDraining = false;
  #limit = DEFAULT_CONCURRENCY;

  constructor(options?: Options) {
    this.concurrency = options?.concurrency ?? DEFAULT_CONCURRENCY;
  }

  get concurrency(): number {
    return this.#limit;
  }

  set concurrency(value: number) {
    if (!Number.isSafeInteger(value) || value < 1) {
      return;
    }

    this.#limit = value;
    this.#fillCapacity();
  }

  addTask<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#items.push({
        execute: async () => {
          this.#activeCount++;
          try {
            resolve(await task());
          } catch (error) {
            reject(error);
          } finally {
            this.#onTaskSettled();
          }
        },
        reject,
      });

      this.tryRun();
    });
  }

  /**
   * Rejects all queued tasks that have not started yet so batch callers settle cleanly.
   * Already-running tasks continue undisturbed and are cancelled by their owners.
   */
  clear(reason: unknown = new AbortError('Cancelled before it started')): void {
    const dropped = this.#items;
    const startIndex = this.#cursor;
    this.#items = [];
    this.#cursor = 0;

    for (let index = startIndex; index < dropped.length; index++) {
      dropped[index]?.reject(reason);
    }
  }

  #dequeue(): PendingEntry | undefined {
    const next = this.#items[this.#cursor];
    if (!next) {
      return undefined;
    }

    this.#items[this.#cursor++] = undefined;

    if (this.#cursor === this.#items.length) {
      this.#items = [];
      this.#cursor = 0;
    } else if (this.#cursor >= COMPACT_THRESHOLD && this.#cursor * 2 >= this.#items.length) {
      // Compact lazily so FIFO dequeue stays amortized O(1).
      this.#items = this.#items.slice(this.#cursor);
      this.#cursor = 0;
    }

    return next;
  }

  #fillCapacity(): void {
    while (this.#activeCount < this.concurrency && this.#cursor < this.#items.length) {
      this.tryRun();
    }
  }

  #onTaskSettled(): void {
    this.#activeCount--;
    // Iterative drain prevents stack overflow when thousands of queued tasks throw synchronously.
    if (this.#isDraining) {
      return;
    }

    this.#isDraining = true;
    try {
      this.#fillCapacity();
    } finally {
      this.#isDraining = false;
    }
  }

  private tryRun(): void {
    if (this.#activeCount >= this.concurrency) {
      return;
    }

    const entry = this.#dequeue();
    if (!entry) {
      return;
    }

    handlePromiseError(entry.execute());
  }
}
