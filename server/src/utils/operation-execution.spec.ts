import { PassThrough, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executionSignal, operationExecution, reportExecutionProgress } from 'src/utils/execution-signal.js';
import {
  OPERATION_HANDBACK_MS,
  OperationClaimLostError,
  OperationDeadlineError,
  leaseMargin,
  settleOperationStop,
  withOperationExecution,
} from 'src/utils/operation-execution.js';

const deferred = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, resolve };
};
const untilAborted = () => {
  const signal = executionSignal()!;
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
};

describe('operation execution lifetime', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('heartbeats cannot hide stalled work, and failure waits for underlying close', async () => {
    const closing = deferred();
    const started = deferred();
    const renew = vi.fn().mockResolvedValue(true);
    let stopped = false;
    let returned = false;
    const task = withOperationExecution({ renew, leaseMs: 60_000, pollMs: 10, deadlineMs: 100 }, async () => {
      const source = new PassThrough();
      const sink = new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
        destroy(error, done) {
          stopped = true;
          void closing.promise.then(() => done(error));
        },
      });
      const running = pipeline(source, sink, { signal: executionSignal() });
      started.resolve();
      await running;
    }).finally(() => {
      returned = true;
    });
    const rejection = expect(task).rejects.toMatchObject({ name: 'AbortError' });
    await started.promise;
    await vi.advanceTimersByTimeAsync(110);
    expect(renew).toHaveBeenCalled();
    expect(stopped).toBe(true);
    expect(returned).toBe(false);
    closing.resolve();
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('claim loss aborts execution without waiting for the progress deadline', async () => {
    const task = withOperationExecution(
      { renew: () => Promise.resolve(false), leaseMs: 60_000, pollMs: 10, deadlineMs: 1000 },
      untilAborted,
    );
    const rejection = expect(task).rejects.toBeInstanceOf(OperationClaimLostError);
    await vi.advanceTimersByTimeAsync(11);
    await rejection;
  });

  it('actual byte progress extends the idle deadline; repeated counters do not', async () => {
    let progress!: () => void;
    const task = withOperationExecution(
      { renew: () => Promise.resolve(true), leaseMs: 60_000, pollMs: 10, deadlineMs: 100, idleMs: 100 },
      async () => {
        const state = operationExecution.getStore()!;
        progress = () => operationExecution.run(state, () => reportExecutionProgress('files', 1));
        return untilAborted();
      },
    );
    const rejection = expect(task).rejects.toBeInstanceOf(OperationDeadlineError);
    await vi.advanceTimersByTimeAsync(80);
    progress();
    await vi.advanceTimersByTimeAsync(80);
    progress();
    await vi.advanceTimersByTimeAsync(21);
    await rejection;
  });

  it('rejects late successful returns from a callback that ignored its abort signal', async () => {
    const release = deferred();
    const task = withOperationExecution(
      { renew: () => Promise.resolve(true), leaseMs: 60_000, deadlineMs: 100 },
      () => release.promise,
    );
    const rejection = expect(task).rejects.toBeInstanceOf(OperationDeadlineError);
    await vi.advanceTimersByTimeAsync(101);
    release.resolve();
    await rejection;
  });

  describe('lease', () => {
    const LEASE = 120_000;
    const options = { leaseMs: LEASE, pollMs: 5000, deadlineMs: 10 * LEASE };
    const observed = async (renew: () => Promise<boolean>, stopped?: () => boolean) => {
      const release = deferred();
      let signal!: AbortSignal;
      const task = withOperationExecution({ ...options, renew, stopped }, async () => {
        signal = executionSignal()!;
        await release.promise;
      });
      const result = task.then(() => 'finished').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      return { signal, finish: () => (release.resolve(), result) };
    };

    it('carries on when a renewal fails and a later one gets through', async () => {
      const renew = vi.fn().mockResolvedValue(true).mockRejectedValueOnce(new Error('pool timeout'));
      const { signal, finish } = await observed(renew);
      await vi.advanceTimersByTimeAsync(3 * LEASE);
      expect(signal.aborted).toBe(false);
      await expect(finish()).resolves.toBe('finished');
    });

    it('stops before the lease of the last renewal runs out', async () => {
      const renew = vi.fn().mockResolvedValueOnce(true).mockRejectedValue(new Error('database restarting'));
      const { signal, finish } = await observed(renew);
      await vi.advanceTimersByTimeAsync(5000 + LEASE - leaseMargin(LEASE) - 1);
      expect(renew.mock.calls.length).toBeGreaterThan(10);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.reason).toBeInstanceOf(OperationClaimLostError);
      await expect(finish()).resolves.toBeInstanceOf(OperationClaimLostError);
    });

    it('stops in time when a renewal never answers', async () => {
      const answer = Promise.withResolvers<boolean>();
      const { signal, finish } = await observed(() => answer.promise);
      await vi.advanceTimersByTimeAsync(LEASE - leaseMargin(LEASE));
      expect(signal.reason).toBeInstanceOf(OperationClaimLostError);
      answer.resolve(true);
      await finish();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stops at once for a shutdown and for a claim that is gone, whatever failed before', async () => {
      let stopping = false;
      const failing = await observed(
        () => Promise.reject(new Error('pool timeout')),
        () => stopping,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(failing.signal.aborted).toBe(false);
      stopping = true;
      await vi.advanceTimersByTimeAsync(5000);
      expect(failing.signal.reason).toBeInstanceOf(OperationClaimLostError);
      await failing.finish();

      const renew = vi.fn().mockRejectedValueOnce(new Error('pool timeout')).mockResolvedValue(false);
      const lost = await observed(renew);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lost.signal.reason).toBeInstanceOf(OperationClaimLostError);
      await lost.finish();
    });
  });

  describe('settling a stopped operation', () => {
    const operation = { id: 'operation-1', kind: 'cloud-backup' } as never;
    const repository = (row: object | undefined) => ({
      getOfKind: vi.fn().mockResolvedValue(row),
      requeue: vi.fn().mockResolvedValue(true),
      acknowledgeCancel: vi.fn().mockResolvedValue(true),
      settlePause: vi.fn().mockResolvedValue(true),
    });
    const settle = async (operations: ReturnType<typeof repository>, release?: () => Promise<void>) => {
      const task = withOperationExecution(
        { renew: () => Promise.resolve(false), leaseMs: 60_000, pollMs: 10 },
        async () => {
          await untilAborted().catch(() => {});
          return settleOperationStop(operations as never, operation, 'claim-1', release);
        },
      );
      await vi.advanceTimersByTimeAsync(11);
      return task;
    };

    it('hands a claim it still holds back to the queue, after its release', async () => {
      const operations = repository({ claimToken: 'claim-1' });
      const release = vi.fn(() => {
        expect(operations.requeue).not.toHaveBeenCalled();
        return Promise.resolve();
      });
      await expect(settle(operations, release)).resolves.toBe('requeued');
      expect(release).toHaveBeenCalledOnce();
      expect(operations.requeue).toHaveBeenCalledExactlyOnceWith('operation-1', 'claim-1', {
        delayMs: OPERATION_HANDBACK_MS,
        returnAttempt: true,
      });
    });

    it('settles a cancel or a pause instead, and leaves another worker’s claim alone', async () => {
      const cancelled = repository({ claimToken: 'claim-1', cancelRequestedAt: new Date() });
      const paused = repository({ claimToken: 'claim-1', pauseRequestedAt: new Date() });
      const taken = repository({ claimToken: 'claim-2' });
      for (const [operations, answer] of [
        [cancelled, 'cancelled'],
        [paused, 'paused'],
        [taken, 'gone'],
      ] as const) {
        await expect(settle(operations)).resolves.toBe(answer);
        expect(operations.requeue).not.toHaveBeenCalled();
      }
      expect(cancelled.acknowledgeCancel).toHaveBeenCalledOnce();
      expect(paused.settlePause).toHaveBeenCalledOnce();
      expect(taken.acknowledgeCancel).not.toHaveBeenCalled();
      expect(taken.settlePause).not.toHaveBeenCalled();
    });

    it('settles a cancel or a pause that arrives between reading the row and handing it back', async () => {
      const cancelled = repository({ claimToken: 'claim-1' });
      cancelled.requeue.mockImplementation(() => {
        cancelled.getOfKind.mockResolvedValue({ claimToken: 'claim-1', cancelRequestedAt: new Date() });
        return Promise.resolve(false);
      });
      await expect(settle(cancelled)).resolves.toBe('cancelled');
      expect(cancelled.acknowledgeCancel).toHaveBeenCalledOnce();

      const paused = repository({ claimToken: 'claim-1', pauseRequestedAt: new Date() });
      paused.settlePause.mockImplementation(() => {
        paused.getOfKind.mockResolvedValue({
          claimToken: 'claim-1',
          pauseRequestedAt: new Date(),
          cancelRequestedAt: new Date(),
        });
        return Promise.resolve(false);
      });
      paused.requeue.mockResolvedValue(false);
      await expect(settle(paused)).resolves.toBe('cancelled');
    });

    it('a pause that can no longer stop the job as it is waits in the queue, paused', async () => {
      const operations = repository({ claimToken: 'claim-1', pauseRequestedAt: new Date() });
      operations.settlePause.mockResolvedValue(false);
      await expect(settle(operations)).resolves.toBe('paused');
      expect(operations.requeue).toHaveBeenCalledOnce();
    });

    it('gives up on a row it cannot change', async () => {
      const operations = repository({ claimToken: 'claim-1' });
      operations.requeue.mockResolvedValue(false);
      await expect(settle(operations)).resolves.toBe('gone');
    });

    it('tries again when the database does not answer yet', async () => {
      const operations = repository({ claimToken: 'claim-1' });
      operations.getOfKind.mockRejectedValueOnce(new Error('database restarting'));
      const settled = settle(operations);
      await vi.advanceTimersByTimeAsync(OPERATION_HANDBACK_MS + 11);
      await expect(settled).resolves.toBe('requeued');
      expect(operations.requeue).toHaveBeenCalledOnce();
    });
  });
});
