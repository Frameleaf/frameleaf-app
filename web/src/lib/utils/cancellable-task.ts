type TaskOutcome = 'DONE' | 'WAITED' | 'CANCELED' | 'LOADED' | 'ERRORED';

const isAbortFailure = (signal: AbortSignal, error: unknown): boolean =>
  signal.aborted || (error as { name?: unknown } | null)?.name === 'AbortError';

export class CancellableTask {
  cancelToken: AbortController | null = null;
  cancellable = true;
  complete!: Promise<unknown>;
  executed = false;

  #resolveCurrent: (() => void) | undefined;
  #rejectCurrent: (() => void) | undefined;

  constructor(
    private loadedCallback?: () => void,
    private canceledCallback?: () => void,
    private errorCallback?: (error: unknown) => void,
  ) {
    this.#resetState();
  }

  get loading(): boolean {
    return this.cancelToken !== null;
  }

  async waitUntilCompletion(): Promise<'DONE' | 'WAITED' | 'CANCELED'> {
    if (this.executed) {
      return 'DONE';
    }
    try {
      await this.complete;
      return 'WAITED';
    } catch {
      return 'CANCELED';
    }
  }

  async waitUntilExecution(): Promise<'DONE' | 'WAITED'> {
    while (!this.executed) {
      try {
        await this.complete;
        return 'WAITED';
      } catch {
        // Retry waiting on the fresh completion published for the next attempt.
      }
    }
    return 'DONE';
  }

  async execute<F extends (abortSignal: AbortSignal) => Promise<void>>(
    f: F,
    cancellable: boolean,
  ): Promise<TaskOutcome> {
    if (this.executed) {
      return 'DONE';
    }

    if (this.cancelToken) {
      this.cancellable &&= cancellable;
      try {
        await this.complete;
        return 'WAITED';
      } catch {
        return 'CANCELED';
      }
    }

    this.cancellable = cancellable;
    const controller = new AbortController();
    this.cancelToken = controller;
    const generation = this.complete;
    let resolvedGeneration = false;

    try {
      try {
        await f(controller.signal);
        if (this.complete !== generation) {
          return 'CANCELED';
        }
        if (!controller.signal.aborted) {
          resolvedGeneration = true;
          this.#markLoaded();
          return 'LOADED';
        }
      } catch (error) {
        if (this.complete !== generation) {
          return 'CANCELED';
        }
        if (!isAbortFailure(controller.signal, error)) {
          this.#markErrored(error);
          return 'ERRORED';
        }
        if (resolvedGeneration) {
          return 'CANCELED';
        }
      }

      this.#markCancelled();
      return 'CANCELED';
    } finally {
      if (this.cancelToken === controller) {
        this.cancelToken = null;
      }
    }
  }

  async reset(): Promise<void> {
    const generation = this.complete;
    this.cancel();
    if (this.complete !== generation) {
      return;
    }

    if (this.cancelToken) {
      await this.waitUntilCompletion();
    }

    if (this.complete === generation) {
      this.#resetState();
    }
  }

  cancel(): void {
    if (!this.executed && this.cancellable) {
      this.#markCancelled();
    }
  }

  #resetState(): void {
    this.cancelToken = null;
    this.executed = false;
    this.complete = new Promise<void>((resolve, reject) => {
      this.#resolveCurrent = resolve;
      this.#rejectCurrent = reject;
    });
    // Suppress unhandled rejection warnings when callers only inspect execute() results.
    void this.complete.catch(() => {});
  }

  #markLoaded(): void {
    this.executed = true;
    this.#resolveCurrent?.();
    this.loadedCallback?.();
  }

  #markCancelled(): void {
    const controller = this.cancelToken;
    const reject = this.#rejectCurrent;
    // Publish a fresh generation before abort listeners or callbacks can start a replacement run.
    this.#resetState();
    reject?.();
    controller?.abort();
    this.canceledCallback?.();
  }

  #markErrored(error: unknown): void {
    const reject = this.#rejectCurrent;
    this.#resetState();
    reject?.();
    this.errorCallback?.(error);
  }
}
