import { updateQueue, updateSpeechWork, type QueueName, type RunningJobsResponseDto } from '@frameleaf/sdk';
import { JOB_QUEUES, jobQueue } from '$lib/frameleaf/job-queues';
import type { WorkFeature } from '$lib/frameleaf/work-features';

const setTasksPaused = async (names: readonly QueueName[], isPaused: boolean) => {
  for (const name of names) {
    await updateQueue({ name, queueUpdateDto: { isPaused } });
  }
};

/**
 * Pause or start everything the server does in the background: every task that can pause, and listening to videos
 * where somebody uses it (FL-2491). What is running finishes first.
 */
export const setAllWorkPaused = async (isPaused: boolean, spokenWords?: RunningJobsResponseDto['spokenWords']) => {
  await setTasksPaused(
    JOB_QUEUES.filter((queue) => queue.canPause).map(({ name }) => name),
    isPaused,
  );
  if (spokenWords) {
    await updateSpeechWork({ speechWorkUpdateDto: { isPaused } });
  }
};

/** One feature's own pause: its tasks that can pause, or listening to videos. */
export const setFeaturePaused = (feature: WorkFeature, isPaused: boolean) =>
  feature.id === 'spoken'
    ? updateSpeechWork({ speechWorkUpdateDto: { isPaused } })
    : setTasksPaused(
        feature.queues.filter((name) => jobQueue(name)?.canPause),
        isPaused,
      );
