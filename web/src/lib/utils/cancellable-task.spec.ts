import { afterEach, describe, expect, it, vi } from 'vitest';
import { CancellableTask as ManagedTask } from '$lib/utils/cancellable-task';

const CancellableTask = ManagedTask;
function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  function executor(res: (value: T | PromiseLike<T>) => void, rej: (reason?: unknown) => void) {
    resolve = res;
    reject = rej;
  }
  const promise = new Promise<T>(executor);
  return { promise, resolve, reject };
}
const createAbortError = () => new DOMException('Aborted', 'AbortError');
const throwIfAborted = (signal: AbortSignal) => {
  if (signal.aborted) {
    throw createAbortError();
  }
};
function executionSuite() {
  async function completesWithLoaded() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const work = vi.fn(async (_: AbortSignal) => {
      await gate.promise;
    });
    const pending = runner.execute(work, true);
    gate.resolve();
    const outcome = await pending;
    expect(outcome).toBe('LOADED');
    expect(runner.executed).toBe(true);
    expect(runner.loading).toBe(false);
    expect(work).toHaveBeenCalledTimes(1);
  }
  async function firesLoadedCallback() {
    const onLoaded = vi.fn();
    const runner = new ManagedTask(onLoaded);
    await runner.execute(async () => {}, true);
    expect(onLoaded).toHaveBeenCalledTimes(1);
  }
  async function skipsWorkWhenDone() {
    const runner = new ManagedTask();
    const work = vi.fn(async () => {});
    await runner.execute(work, true);
    const secondOutcome = await runner.execute(work, true);
    expect(secondOutcome).toBe('DONE');
    expect(work).toHaveBeenCalledTimes(1);
  }
  async function coalescesOverlappingCalls() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const work = vi.fn(async () => {
      await gate.promise;
    });
    const first = runner.execute(work, true);
    const second = runner.execute(work, true);
    expect(runner.loading).toBe(true);
    gate.resolve();
    const outcomes = await Promise.all([first, second]);
    expect(outcomes).toEqual(['LOADED', 'WAITED']);
    expect(work).toHaveBeenCalledTimes(1);
  }
  async function passesAbortSignal() {
    const runner = new ManagedTask();
    let receivedSignal: AbortSignal | undefined;
    await runner.execute(async (signal) => {
      await Promise.resolve();
      receivedSignal = signal;
    }, true);
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
  }
  async function updatesCancellableFlag() {
    const runner = new ManagedTask();
    expect(runner.cancellable).toBe(true);
    const run = runner.execute(async () => {}, false);
    expect(runner.cancellable).toBe(false);
    await run;
  }
  async function preservesNonCancellableLock() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const work = vi.fn(async () => {
      await gate.promise;
    });
    const first = runner.execute(work, false);
    expect(runner.cancellable).toBe(false);
    const second = runner.execute(work, true);
    expect(runner.cancellable).toBe(false);
    gate.resolve();
    await Promise.all([first, second]);
  }
  it('completes an async operation with LOADED and updates state flags', completesWithLoaded);
  it('invokes the loaded callback once upon successful completion', firesLoadedCallback);
  it('returns DONE without re-invoking work once already executed', skipsWorkWhenDone);
  it('coalesces overlapping execute calls and returns WAITED to the follower', coalescesOverlappingCalls);
  it('supplies an AbortSignal instance to the task callback', passesAbortSignal);
  it('updates the cancellable property according to the execute flag', updatesCancellableFlag);
  it(
    'keeps cancellable locked to false when a concurrent caller requests cancellable execution',
    preservesNonCancellableLock,
  );
}
function cancellationSuite() {
  async function cancelsActiveRun() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    let started = false;
    const run = runner.execute(async (signal) => {
      started = true;
      await gate.promise;
      throwIfAborted(signal);
    }, true);
    expect(started).toBe(true);
    runner.cancel();
    gate.resolve();
    expect(await run).toBe('CANCELED');
    expect(runner.executed).toBe(false);
  }
  async function invokesCanceledCallback() {
    const onCanceled = vi.fn();
    const runner = new ManagedTask(undefined, onCanceled);
    const gate = createDeferred();
    const run = runner.execute(async (signal) => {
      await gate.promise;
      throwIfAborted(signal);
    }, true);
    runner.cancel();
    gate.resolve();
    await run;
    expect(onCanceled).toHaveBeenCalledTimes(1);
  }
  async function ignoresCancelWhenNonCancellable() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const run = runner.execute(async () => {
      await gate.promise;
    }, false);
    runner.cancel();
    gate.resolve();
    expect(await run).toBe('LOADED');
    expect(runner.executed).toBe(true);
  }
  async function cancelsWaitingCallersTogether() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const work = async (signal: AbortSignal) => {
      await gate.promise;
      throwIfAborted(signal);
    };
    const first = runner.execute(work, true);
    const second = runner.execute(work, true);
    runner.cancel();
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual(['CANCELED', 'CANCELED']);
  }
  async function ignoresCancelAfterCompletion() {
    const runner = new ManagedTask();
    await runner.execute(async () => {}, true);
    expect(runner.executed).toBe(true);
    runner.cancel();
    expect(runner.executed).toBe(true);
  }
  it('cancels an active cancellable run and returns CANCELED', cancelsActiveRun);
  it('invokes the canceled callback when an active run is canceled', invokesCanceledCallback);
  it('ignores cancel requests when the task was started as non-cancellable', ignoresCancelWhenNonCancellable);
  it('resolves both primary and waiting callers to CANCELED upon cancellation', cancelsWaitingCallersTogether);
  it('leaves executed true when cancel is called after completion', ignoresCancelAfterCompletion);
}
function resetSuite() {
  async function resetsCompletedState() {
    const runner = new ManagedTask();
    await runner.execute(async () => {}, true);
    expect(runner.executed).toBe(true);
    await runner.reset();
    expect(runner.executed).toBe(false);
    expect(runner.cancelToken).toBeNull();
    expect(runner.loading).toBe(false);
  }
  async function cancelsBeforeReset() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const run = runner.execute(async (signal) => {
      await gate.promise;
      throwIfAborted(signal);
    }, true);
    const resetting = runner.reset();
    gate.resolve();
    await Promise.all([run, resetting]);
    expect(runner.executed).toBe(false);
    expect(runner.loading).toBe(false);
  }
  async function allowsReExecutionAfterReset() {
    const runner = new ManagedTask();
    const work = vi.fn(async () => {});
    await runner.execute(work, true);
    await runner.reset();
    const outcome = await runner.execute(work, true);
    expect(outcome).toBe('LOADED');
    expect(runner.executed).toBe(true);
    expect(work).toHaveBeenCalledTimes(2);
  }
  it('clears executed state, cancel token, and loading indicator', resetsCompletedState);
  it('aborts an in-flight execution before completing reset', cancelsBeforeReset);
  it('permits running the task again after reset', allowsReExecutionAfterReset);
}
function waitCompletionSuite() {
  async function returnsDoneWhenFinished() {
    const runner = new ManagedTask();
    await runner.execute(async () => {}, true);
    expect(await runner.waitUntilCompletion()).toBe('DONE');
  }
  async function returnsWaitedOnFinish() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const run = runner.execute(async () => {
      await gate.promise;
    }, true);
    const waiting = runner.waitUntilCompletion();
    gate.resolve();
    const [, waitOutcome] = await Promise.all([run, waiting]);
    expect(waitOutcome).toBe('WAITED');
  }
  async function returnsCanceledWhenAborted() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const run = runner.execute(async (signal) => {
      await gate.promise;
      throwIfAborted(signal);
    }, true);
    const waiting = runner.waitUntilCompletion();
    runner.cancel();
    gate.resolve();
    const [, waitOutcome] = await Promise.all([run, waiting]);
    expect(waitOutcome).toBe('CANCELED');
  }
  it('immediately resolves to DONE when execution has already finished', returnsDoneWhenFinished);
  it('resolves to WAITED once an in-progress run finishes', returnsWaitedOnFinish);
  it('resolves to CANCELED when the awaited run is canceled', returnsCanceledWhenAborted);
}
function waitExecutionSuite() {
  afterEach(() => void vi.useRealTimers());
  async function returnsDoneImmediately() {
    const runner = new ManagedTask();
    await runner.execute(async () => {}, true);
    expect(await runner.waitUntilExecution()).toBe('DONE');
  }
  async function resolvesWaitedOnSuccess() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const run = runner.execute(async () => {
      await gate.promise;
    }, true);
    const waiting = runner.waitUntilExecution();
    gate.resolve();
    const [, waitOutcome] = await Promise.all([run, waiting]);
    expect(waitOutcome).toBe('WAITED');
  }
  async function retriesAcrossCanceledAttempt() {
    vi.useFakeTimers();
    const runner = new ManagedTask();
    let runs = 0;
    const delayMs = 100;
    const work = async (signal: AbortSignal) => {
      runs += 1;
      await new Promise((done) => setTimeout(done, delayMs));
      if (signal.aborted && runs === 1) {
        throw createAbortError();
      }
    };
    const firstRun = runner.execute(work, true);
    const waiting = runner.waitUntilExecution();
    vi.advanceTimersByTime(15);
    runner.cancel();
    vi.advanceTimersByTime(delayMs);
    await firstRun;
    const secondRun = runner.execute(work, true);
    vi.advanceTimersByTime(delayMs);
    const [secondOutcome, waitOutcome] = await Promise.all([secondRun, waiting]);
    expect(secondOutcome).toBe('LOADED');
    expect(waitOutcome).toBe('WAITED');
    expect(runs).toBe(2);
  }
  it('immediately resolves to DONE when execution has already finished', returnsDoneImmediately);
  it('resolves to WAITED when the current execution succeeds', resolvesWaitedOnSuccess);
  it('keeps waiting across a canceled attempt until a subsequent attempt succeeds', retriesAcrossCanceledAttempt);
}
function errorHandlingOuterSuite() {
  function postBaseErrorSuite() {
    it('keeps a newer execution running when a canceled execution fails later', async () => {
      const errorCallback = vi.fn();
      const task = new CancellableTask(undefined, undefined, errorCallback);
      let rejectOlder!: (error: Error) => void;
      const older = task.execute(() => new Promise<void>((_, reject) => (rejectOlder = reject)), true);
      task.cancel();

      let resolveLatest!: () => void;
      const latest = task.execute(() => new Promise<void>((resolve) => (resolveLatest = resolve)), true);
      const latestToken = task.cancelToken;
      const latestCompletion = task.complete;
      const waiting = task.waitUntilCompletion();

      rejectOlder(new Error('Older execution failed after cancellation'));
      expect(await older).toBe('CANCELED');
      expect(task.cancelToken).toBe(latestToken);
      expect(task.complete).toBe(latestCompletion);
      expect(task.loading).toBe(true);
      expect(errorCallback).not.toHaveBeenCalled();

      resolveLatest();
      expect(await latest).toBe('LOADED');
      expect(await waiting).toBe('WAITED');
      expect(task.executed).toBe(true);
    });

    it.each([null, undefined])('reports a %s rejection and allows re-execution', async (error) => {
      const errorCallback = vi.fn();
      const task = new CancellableTask(undefined, undefined, errorCallback);
      const completion = task.complete;

      expect(await task.execute(() => Promise.reject(error), true)).toBe('ERRORED');
      await expect(completion).rejects.toBeUndefined();
      expect(errorCallback).toHaveBeenCalledExactlyOnceWith(error);
      expect(await task.execute(async () => {}, true)).toBe('LOADED');
      expect(task.executed).toBe(true);
    });
  }
  describe('error handling and recovery', postBaseErrorSuite);
  async function returnsErroredOnFailure() {
    const runner = new ManagedTask();
    const outcome = await runner.execute(() => Promise.reject(new Error('Task failed')), true);
    expect(outcome).toBe('ERRORED');
    expect(runner.executed).toBe(false);
  }
  async function forwardsErrorToCallback() {
    const onError = vi.fn();
    const runner = new ManagedTask(undefined, undefined, onError);
    const failure = new Error('Task failed');
    await runner.execute(() => Promise.reject(failure), true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure);
  }
  async function treatsAbortErrorAsCanceled() {
    const runner = new ManagedTask();
    const outcome = await runner.execute(() => Promise.reject(createAbortError()), true);
    expect(outcome).toBe('CANCELED');
    expect(runner.executed).toBe(false);
  }
  async function recoversAfterError() {
    const runner = new ManagedTask();
    const firstOutcome = await runner.execute(() => Promise.reject(new Error('boom')), true);
    expect(firstOutcome).toBe('ERRORED');
    const retryWork = vi.fn(async () => {});
    const secondOutcome = await runner.execute(retryWork, true);
    expect(secondOutcome).toBe('LOADED');
    expect(runner.executed).toBe(true);
    expect(retryWork).toHaveBeenCalledOnce();
  }
  it('returns ERRORED and leaves executed false when a non-abort error is thrown', returnsErroredOnFailure);
  it('forwards thrown non-abort errors to the error callback', forwardsErrorToCallback);
  it('treats a thrown AbortError as CANCELED without marking executed', treatsAbortErrorAsCanceled);
  it('allows a subsequent run to succeed after an error', recoversAfterError);
}
function loadingAndCompleteSuite() {
  async function tracksLoadingProperty() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    expect(runner.loading).toBe(false);
    const pending = runner.execute(async () => {
      await gate.promise;
    }, true);
    expect(runner.loading).toBe(true);
    gate.resolve();
    await pending;
    expect(runner.loading).toBe(false);
  }
  async function resolvesCompleteOnSuccess() {
    const runner = new ManagedTask();
    const completion = runner.complete;
    await runner.execute(async () => {}, true);
    await expect(completion).resolves.toBeUndefined();
  }
  async function rejectsCompleteOnCancel() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    const completion = runner.complete;
    const run = runner.execute(async (signal) => {
      await gate.promise;
      throwIfAborted(signal);
    }, true);
    runner.cancel();
    gate.resolve();
    await run;
    await expect(completion).rejects.toBeUndefined();
  }
  async function rejectsCompleteOnError() {
    const runner = new ManagedTask();
    const completion = runner.complete;
    await runner.execute(() => Promise.reject(new Error('boom')), true);
    await expect(completion).rejects.toBeUndefined();
  }
  it('reports loading as true only while the task promise is pending', tracksLoadingProperty);
  it('resolves complete when the task finishes successfully', resolvesCompleteOnSuccess);
  it('rejects complete when the task is canceled', rejectsCompleteOnCancel);
  it('rejects complete when the task throws an error', rejectsCompleteOnError);
}
function abortSignalSuite() {
  async function abortsSignalOnCancel() {
    const runner = new ManagedTask();
    const gate = createDeferred();
    let observedSignal: AbortSignal | undefined;
    const run = runner.execute(async (signal) => {
      observedSignal = signal;
      await gate.promise;
      throwIfAborted(signal);
    }, true);
    expect(observedSignal).toBeDefined();
    expect(observedSignal!.aborted).toBe(false);
    runner.cancel();
    expect(observedSignal!.aborted).toBe(true);
    gate.resolve();
    expect(await run).toBe('CANCELED');
  }
  async function detectsExternalAbort() {
    const runner = new ManagedTask();
    const outcome = await runner.execute(async () => {
      const token = runner.cancelToken;
      await Promise.resolve();
      token?.abort();
    }, true);
    expect(outcome).toBe('CANCELED');
    expect(runner.executed).toBe(false);
  }
  async function triggersAbortListeners() {
    const runner = new ManagedTask();
    const run = runner.execute(
      (signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(createAbortError()), { once: true });
        }),
      true,
    );
    runner.cancel();
    expect(await run).toBe('CANCELED');
  }
  it('aborts the signal passed to the task when cancel() is invoked', abortsSignalOnCancel);
  it('detects external cancellation on the cancelToken before the task returns', detectsExternalAbort);
  it('propagates abort events to listeners registered inside the task', triggersAbortListeners);
}
describe('CancellableTask execution and concurrency', executionSuite);
describe('CancellableTask cancellation', cancellationSuite);
describe('CancellableTask resetting', resetSuite);
describe('CancellableTask waitUntilCompletion', waitCompletionSuite);
describe('CancellableTask waitUntilExecution', waitExecutionSuite);
describe('CancellableTask errors', errorHandlingOuterSuite);
describe('CancellableTask loading and complete promise', loadingAndCompleteSuite);
describe('CancellableTask AbortSignal propagation', abortSignalSuite);
