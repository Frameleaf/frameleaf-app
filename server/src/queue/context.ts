import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, join } from 'node:path';
import type { Transaction } from 'kysely';
import type { QueueExecution } from 'src/queue/types.js';
import type { DB } from 'src/schema/index.js';
import { JobStatus } from 'src/enum.js';
import { publicationTransaction } from 'src/queue/transaction.js';

export const queueExecution = new AsyncLocalStorage<QueueExecution>();
export const jobSignal = () => queueExecution.getStore()?.signal;
export const reportJobProgress = (completedUnits: number) => queueExecution.getStore()?.progress(completedUnits);
/**
 * FL-1337: a thumbnail attempt that hands its photo to Library care returns Skipped, like a hidden asset or a partner
 * copy does. Only the hand-off holds back the follow-up work, so the attempt notes it on its own execution, where
 * its own settling reads it. Another attempt at the same photo, running alongside, can neither see nor clear it.
 */
export const noteJobHandedToCare = () => {
  const context = queueExecution.getStore();
  if (context) {
    context.handedToCare = true;
  }
};
export const jobHandedToCare = () => queueExecution.getStore()?.handedToCare === true;
/**
 * FL-1482: a handler that returns Failed has usually just logged why. The log line is kept on its own execution and
 * becomes the job's error, in place of a fixed "Handler returned Failed" that told nobody anything.
 */
export const noteJobProblem = (message: string | Error) => {
  const context = queueExecution.getStore();
  if (context) {
    context.lastProblem = (message instanceof Error ? message.message : message).slice(0, 500);
  }
};
export const NO_FAILURE_REASON = 'The task reported a failure and logged no reason';
export const jobFailureReason = () => queueExecution.getStore()?.lastProblem ?? NO_FAILURE_REASON;

/** FL-2109: ends a handler as Failed with the reason the job keeps, where nothing was logged that says it. */
export const jobFailed = (reason: string | Error) => {
  noteJobProblem(reason);
  return JobStatus.Failed as const;
};
/** A photo that is still in the library, but without the rows a step reads (its metadata was not read yet). */
export const PHOTO_NOT_READY = 'The details this step needs are missing; read the metadata of this photo again first';

/** Attempt-private outputs are never a canonical media path until a fenced adoption commits. */
export const jobStagingPath = (root: string, filename: string) => {
  const context = queueExecution.getStore();
  if (!context) {
    throw new Error('Staging requires a queue claim');
  }
  if (filename.includes('/') || filename.includes('\\') || filename === '..') {
    throw new Error('Invalid staging filename');
  }
  context.signal.throwIfAborted();
  return join(root, context.claim.id, context.claim.token, filename);
};

/** Register a database-only adoption to commit with the successful claim and its child intents. */
export const deferJobAdoption = (adopt: (tx: Transaction<DB>) => Promise<void>) => {
  const context = queueExecution.getStore();
  if (!context || publicationTransaction.getStore()) {
    return false;
  }
  context.signal.throwIfAborted();
  // Queue SQL owns its untyped bookkeeping tables; publication uses the application's DB schema.
  context.adoptions.push((tx) => adopt(tx as unknown as Transaction<DB>));
  return true;
};

/** A prepared operation may settle only with the stopped queue claim's failed transaction. */
export const deferJobFailure = (settle: (tx: Transaction<DB>, reason: string, cancelled: boolean) => Promise<void>) => {
  const context = queueExecution.getStore();
  if (!context || publicationTransaction.getStore()) return false;
  context.signal.throwIfAborted();
  (context.failureSettlements ??= []).push((tx, reason, cancelled) =>
    settle(tx as unknown as Transaction<DB>, reason, cancelled),
  );
  return true;
};

/** The path itself is immutable after publication; DB adoption makes it the current file. */
export const attemptOutputPath = (path: string) => {
  const context = queueExecution.getStore();
  return context ? jobStagingPath(join(dirname(path), '.attempts'), basename(path)) : path;
};

export const advanceJobProgress = (units: number) => {
  const context = queueExecution.getStore();
  if (context && Number.isSafeInteger(units) && units > 0) {
    context.progressUnits += units;
    context.progress(context.progressUnits);
  }
};

/** Accepted callbacks run outside execution capacity, with separate bounded admission. */
export const afterJobCommit = async (notify: () => Promise<void>) => {
  const context = queueExecution.getStore();
  if (context) {
    (context.afterCommit ??= []).push(notify);
  } else {
    await notify();
  }
};

/** Run a publication now for non-queue callers, or defer it into the accepted claim transaction. */
export async function publishJobResult(publish: () => Promise<void>) {
  if (!deferJobAdoption(async () => publish())) {
    await publish();
  }
}

/**
 * FL-2502: thrown while a job publishes, when what it read was changed meanwhile and only has to be read again. The
 * same job then starts over after a short pause, a few times, instead of waiting for the queue's retry.
 */
export class ReadAgainError extends Error {}

/** Diagnostic metadata only: accepted with either the success or failed claim, never child intents. */
export async function publishJobDiagnostic(publish: () => Promise<void>) {
  const context = queueExecution.getStore();
  if (!context || publicationTransaction.getStore()) {
    await publish();
    return;
  }
  context.signal.throwIfAborted();
  (context.failureDiagnostics ??= []).push(async () => publish());
  context.adoptions.push(async () => publish());
}
