import {
  emptyQueue,
  getQueue,
  QueueCommand,
  retryFailedQueueJobs,
  runQueueCommandLegacy,
  updateQueue,
  type QueueResponseDto,
} from '@frameleaf/sdk';
import { eventManager } from '$lib/managers/event-manager.svelte';

type QueueTarget = Pick<QueueResponseDto, 'name'>;

const setQueuePauseState = async ({ name }: QueueTarget, isPaused: boolean): Promise<void> => {
  const updated = await updateQueue({ name, queueUpdateDto: { isPaused } });
  eventManager.emit('QueueUpdate', updated);
};

const mutateAndRefreshQueue = async (
  { name }: QueueTarget,
  mutation: (queueName: QueueResponseDto['name']) => Promise<unknown>,
): Promise<void> => {
  await mutation(name);
  const refreshed = await getQueue({ name });
  eventManager.emit('QueueUpdate', refreshed);
};

export const handlePauseQueue = (queue: QueueTarget): Promise<void> => setQueuePauseState(queue, true);

export const handleResumeQueue = (queue: QueueTarget): Promise<void> => setQueuePauseState(queue, false);

/** Drain waiting jobs while leaving active, delayed, and failed entries untouched. */
export const handleClearWaitingJobs = (queue: QueueTarget): Promise<void> =>
  mutateAndRefreshQueue(queue, (name) => emptyQueue({ name, queueDeleteDto: { failed: false } }));

/** Clear failed job records without draining waiting, delayed, or active jobs. */
export const handleClearFailedJobs = (queue: QueueTarget): Promise<void> =>
  mutateAndRefreshQueue(queue, (name) =>
    runQueueCommandLegacy({
      name,
      queueCommandDto: { command: QueueCommand.ClearFailed, force: false },
    }),
  );

/** Re-enqueue all failed jobs in the specified queue. */
export const handleRetryFailedJobs = (queue: QueueTarget): Promise<void> =>
  mutateAndRefreshQueue(queue, (name) => retryFailedQueueJobs({ name }));
