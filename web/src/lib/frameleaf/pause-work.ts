import { updateQueue, updateQueues, updateSpeechWork, type QueueName } from '@frameleaf/sdk';
import { jobQueue } from '$lib/frameleaf/job-queues';
import type { WorkFeature } from '$lib/frameleaf/work-features';

const setTasksPaused = async (names: readonly QueueName[], isPaused: boolean) => {
  for (const name of names) {
    await updateQueue({ name, queueUpdateDto: { isPaused } });
  }
};

/**
 * Pause everything the server does in the background, or start everything that is paused, finding spoken words
 * included. One request, so whatever one page paused, any other page starts again (FL-2491).
 */
export const setAllWorkPaused = (isPaused: boolean) => updateQueues({ queueUpdateAllDto: { isPaused } });

/** One feature's own pause: its tasks that can pause, or listening to videos. */
export const setFeaturePaused = (feature: WorkFeature, isPaused: boolean) =>
  feature.id === 'spoken'
    ? updateSpeechWork({ speechWorkUpdateDto: { isPaused } })
    : setTasksPaused(
        feature.queues.filter((name) => jobQueue(name)?.canPause),
        isPaused,
      );
