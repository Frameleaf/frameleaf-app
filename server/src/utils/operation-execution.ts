import type { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { QUEUE_TIMING } from 'src/queue/types.js';
import {
  type OperationExecution,
  executionSignal,
  operationExecution,
  settleOperationExecution,
} from 'src/utils/execution-signal.js';

export class OperationDeadlineError extends Error {
  constructor() {
    super('Operation stopped making progress');
  }
}
export class OperationClaimLostError extends Error {
  constructor() {
    super('Operation claim was lost, cancelled, paused, or expired');
  }
}

/** Work stops this long before its lease can be taken over: it has to unwind first. */
export const leaseMargin = (leaseMs: number) => Math.min(60_000, leaseMs / 4);
/** A claim is handed back after this long, and a handback that cannot be written is tried again as often. */
export const OPERATION_HANDBACK_MS = 5000;
const OPERATION_HANDBACK_ATTEMPTS = 6;

/**
 * Own only the execution lifetime. The caller retains its existing durable failure/retry policy.
 * Never race the callback with a timeout: it must unwind streams, children and transactions before
 * it can settle its claim. Progress means completed bytes/items, not successful lease renewal.
 * A renewal that answers `false` ends the execution at once. One that fails proves nothing: the claim
 * is still held until its lease runs out, so it is tried again until shortly before that.
 */
export async function withOperationExecution<T>(
  options: {
    renew: () => Promise<boolean>;
    /** The lease the claim was taken with, and that every renewal asks for. */
    leaseMs: number;
    stopped?: () => boolean;
    pollMs?: number;
    deadlineMs?: number;
    idleMs?: number;
  },
  callback: () => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let deadline: ReturnType<typeof setTimeout>;
  let lease: ReturnType<typeof setTimeout>;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let renewal: Promise<void> | undefined;
  const abort = (error: Error) => controller.abort(error);
  const arm = (ms: number) => {
    clearTimeout(deadline);
    deadline = setTimeout(() => abort(new OperationDeadlineError()), ms);
    deadline.unref();
  };
  const held = (since: number) => {
    clearTimeout(lease);
    if (controller.signal.aborted || state.settled) return;
    const left = options.leaseMs - leaseMargin(options.leaseMs) - (performance.now() - since);
    lease = setTimeout(() => abort(new OperationClaimLostError()), Math.max(0, left));
    lease.unref();
  };
  const state: OperationExecution = {
    signal: controller.signal,
    settled: false,
    completed: new Map(),
    progress: () => {
      if (controller.signal.aborted || state.settled) return;
      arm(options.idleMs ?? QUEUE_TIMING.noProgressDeadline);
    },
    settle: async () => {
      controller.abort(new Error('Operation execution settled'));
      state.settled = true;
      clearTimeout(deadline);
      clearTimeout(lease);
      clearTimeout(poll);
      await renewal;
    },
  };
  const check = async () => {
    // the database dates a renewed lease from when it ran, never earlier than this
    const asked = performance.now();
    try {
      if (
        options.stopped?.() ||
        !(await operationExecution.run(
          { ...state, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(options.pollMs ?? 5000)]) },
          options.renew,
        ))
      )
        abort(new OperationClaimLostError());
      else held(asked);
    } catch {
      // not an answer: the lease timer ends the execution when no renewal gets through in time
    } finally {
      if (!state.settled && !controller.signal.aborted) schedule();
    }
  };
  const schedule = () => {
    poll = setTimeout(() => {
      renewal = check();
    }, options.pollMs ?? 5000);
    poll.unref();
  };
  return operationExecution.run(state, async () => {
    arm(options.deadlineMs ?? QUEUE_TIMING.opaqueDeadline);
    held(performance.now());
    schedule();
    try {
      const result = await callback();
      if (!state.settled) controller.signal.throwIfAborted();
      return result;
    } finally {
      // No renewal may race a subsequent retry after this execution returns.
      await state.settle();
    }
  });
}

/**
 * Claim loss is not a handler failure. Cancellation/pause are acknowledged only after work unwinds. A claim
 * still held when the execution was ended (a shutdown, or renewals that did not get through) goes back to the
 * queue without spending an attempt, after `release` undid what the next claim must not find half done.
 * Answers whether the execution ended because of its claim; the caller then has nothing more to settle.
 */
export async function settleOperationStop(
  repository: MediaOperationRepository,
  operation: MediaOperation,
  token: string,
  release?: () => Promise<void>,
) {
  const stopped = executionSignal()?.reason instanceof OperationClaimLostError;
  await settleOperationExecution();
  if (!stopped) return false;
  for (let attempt = 1; ; attempt++) {
    try {
      const current = await repository.getOfKind(operation.id, operation.kind);
      if (!current || current.claimToken !== token) return true;
      if (current.cancelRequestedAt) await repository.acknowledgeCancel(operation.id, token, { released: false });
      else if (current.pauseRequestedAt) await repository.settlePause(operation.id, token);
      else {
        await release?.();
        await repository.requeue(operation.id, token, { delayMs: OPERATION_HANDBACK_MS, returnAttempt: true });
      }
      return true;
    } catch (error) {
      // what stopped the renewals can stop this too; a claim never handed back is failed by the lease sweep
      if (attempt >= OPERATION_HANDBACK_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, OPERATION_HANDBACK_MS));
    }
  }
}
