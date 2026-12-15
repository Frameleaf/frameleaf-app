import type { Translations } from 'svelte-i18n';
import { ACTIVITY_STAGE_KEYS } from '$lib/frameleaf/activity';
import { buildBackgroundWorkCards } from '$lib/frameleaf/background-work';
import { cloudWorkSession } from '$lib/frameleaf/cloud-work-session.svelte';
import { runTitleKey } from '$lib/frameleaf/durable-runs';
import { jobQueue } from '$lib/frameleaf/job-queues';
import { runningJobsSession } from '$lib/frameleaf/running-jobs-session.svelte';

/**
 * What the top-bar indicator adds for an administrator: the server's background work cards and cloud
 * backup rows, as Activity counts them. Loaded only for administrators, so every other page load
 * stays within its bundle budget.
 */
export const adminBackgroundWork = () => [
  ...buildBackgroundWorkCards(runningJobsSession.summary).map((card) => {
    const key = jobQueue(card.queueName)?.key;
    return {
      id: card.id,
      stage: card.stage,
      progress: card.progress,
      // named as Background work names it, so the panel lists what the badge counts (FL-2108)
      titleKey: key
        ? (`frameleaf_work_${key}` as Translations)
        : runTitleKey(card.queueName, undefined, 'frameleaf_job_runs_server_work'),
      statusKey: card.statusKey,
    };
  }),
  ...cloudWorkSession.rows.map(({ id, stage, progress, titleKey }) => ({
    id,
    stage,
    progress,
    titleKey,
    statusKey: ACTIVITY_STAGE_KEYS[stage],
  })),
];

/** The cloud operations the rows show, so the indicator counts each once. */
export const adminCloudOperationIds = () => new Set(cloudWorkSession.rows.map((row) => row.operationId));

/** Watch both sources; returns the stop function. */
export const watchAdminWork = () => {
  const stopJobs = runningJobsSession.watch();
  const stopCloud = cloudWorkSession.watch();
  return () => {
    stopJobs();
    stopCloud();
  };
};
