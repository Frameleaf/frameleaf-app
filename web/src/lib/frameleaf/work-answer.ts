import type { DurableRunningJobs, QueueName } from '@frameleaf/sdk';
import {
  mdiAccountVoice,
  mdiAlertCircleOutline,
  mdiCheckCircleOutline,
  mdiPauseCircleOutline,
  mdiProgressClock,
  mdiWeatherNight,
} from '@mdi/js';
import type { MessageFormatter, Translations } from 'svelte-i18n';
import {
  activityInProgressCount,
  formatActivityDuration,
  matchesActivityFilter,
  type ActivityItem,
} from '$lib/frameleaf/activity';
import type { Arrival } from '$lib/frameleaf/arrivals';
import {
  activityWorkStatus,
  buildBackgroundWorkCards,
  buildWorkFeatureRows,
  leftOverRuns,
  otherWorkCards,
  stuckWorkRows,
  tonightLabel,
  workEtaSeconds,
  type WorkFeatureRow,
} from '$lib/frameleaf/background-work';
import type { WorkFeature } from '$lib/frameleaf/work-features';
import { cardFacts, pausedTitle, workStatus } from '$lib/frameleaf/work-status';

/**
 * The one sentence about how the work is going (prototype `summaryFor`, FL-1388), and the rows it was made from.
 * Activity opens on it and the 2.0 ring beside the bell repeats it (FL-2491), so both ask here and always agree.
 */

/** Listening to videos for spoken words: everybody's for an administrator, otherwise the viewer's own. */
export type SpokenWordsWork = NonNullable<DurableRunningJobs['spokenWords']>;

/** Not one of `WORK_FEATURES`: it has no queue, and only 2.0 shows it as background work. */
export const SPOKEN_WORDS_FEATURE: WorkFeature = { id: 'spoken', icon: mdiAccountVoice, routed: true, queues: [] };

export const spokenWordsRow = ({
  done,
  waiting,
  isPaused,
  heldForNight,
  resumesAt,
}: SpokenWordsWork): WorkFeatureRow => ({
  feature: SPOKEN_WORDS_FEATURE,
  state: waiting === 0 ? 'idle' : isPaused ? 'paused' : heldForNight ? 'tonight' : 'running',
  statusKey: null,
  done,
  total: done + waiting,
  left: isPaused ? 0 : waiting,
  pausedLeft: isPaused ? waiting : 0,
  tonight: { startsAt: resumesAt ?? null },
});

/** FL-2543: no time left is said while part of the work stands still: the rest finishes long before all of it does. */
const etaUnlessHeld = (summary: DurableRunningJobs, now?: number) =>
  summary.queues.some((queue) => (queue.isPaused || queue.heldForNight) && queue.active + queue.waiting > 0)
    ? null
    : workEtaSeconds(summary, now);

/** Seconds until these tasks are done at the pace so far; null when there is no honest answer yet. */
export const queuesEtaSeconds = (
  summary: DurableRunningJobs | null | undefined,
  names: readonly QueueName[],
  now?: number,
) =>
  summary
    ? etaUnlessHeld({ ...summary, queues: summary.queues.filter(({ name }) => names.includes(name)) }, now)
    : null;

export const spokenWordsEtaSeconds = ({ waiting, perHour, isPaused, heldForNight }: SpokenWordsWork) =>
  waiting > 0 && perHour > 0 && !isPaused && !heldForNight ? Math.ceil((waiting / perHour) * 3600) : null;

/** A feature's own time left (S20). */
export const featureEtaSeconds = (
  row: WorkFeatureRow,
  summary: DurableRunningJobs | null | undefined,
  spokenWords: SpokenWordsWork | null = null,
) =>
  row.state !== 'running'
    ? null
    : row.feature.id === 'spoken'
      ? spokenWords && spokenWordsEtaSeconds(spokenWords)
      : queuesEtaSeconds(summary, row.feature.queues);

/**
 * What an arrival says about when it is ready: its time left, or why it is not moving.
 * ponytail: its tasks share their queues with everything else, so this is when those queues are done, which is at
 * most a little late; the server would have to report each run's own pace to do better.
 */
export const arrivalLine = (
  { steps, headline }: Arrival,
  summary: DurableRunningJobs,
  $t: MessageFormatter,
  locale: string | undefined,
) => {
  const moving = steps.filter(({ state }) => state === 'running' || state === 'waiting');
  const eta = moving.some(({ state }) => state === 'running')
    ? queuesEtaSeconds(
        summary,
        moving.flatMap(({ feature }) => feature.queues),
      )
    : null;
  return eta === null
    ? $t(headline.status)
    : $t('frameleaf_activity_time_left', { values: { time: formatActivityDuration(eta, locale) } });
};

/**
 * The features at work that what came in is not shown to explain (Activity and the ring): more is in their queues than
 * the arrivals have there, or the queues could not be read. When in doubt the feature has a row of its own.
 */
export const besideArrivals = (rows: readonly WorkFeatureRow[], arrivals: readonly Arrival[]) =>
  rows.filter(({ feature, state, statusKey, left, pausedLeft }) => {
    const steps = arrivals.flatMap((arrival) => arrival.steps).filter((step) => step.feature.id === feature.id);
    const queued = steps.reduce((sum, step) => sum + step.queued, 0);
    return state !== 'idle' && (statusKey === 'frameleaf_activity_bg_unreadable' || left + pausedLeft > queued);
  });

export type WorkAnswerInput = {
  summary: DurableRunningJobs;
  /** The viewer's own jobs, uploads and downloads. */
  items: readonly ActivityItem[];
  /** Cloud backups and restores in progress; administrators only. */
  cloudWork: readonly { stage: string }[];
  /** A read failed, so "up to date" would be a guess about numbers that may be old. */
  stale: boolean;
  /** The classic page, which has a panel of its own for it, passes it only while it is paused, to offer Resume. */
  spokenWords?: SpokenWordsWork | null;
  /** What needs a look about the viewer's own spoken words; 2.0 only. */
  spokenLooks?: number;
};

export const buildWorkAnswer = (
  { summary, items, cloudWork, stale, spokenWords = null, spokenLooks = 0 }: WorkAnswerInput,
  $t: MessageFormatter,
  locale: string | undefined,
) => {
  /** The server's busy kinds of work, one card each; sent to administrators only (SHARING-P1). */
  const serverWork = buildBackgroundWorkCards(summary);
  /** The same work as people know it, one row for each feature of Settings › Background work. */
  const features = buildWorkFeatureRows(serverWork);
  if (spokenWords) {
    features.splice(
      features.findIndex(({ feature }) => feature.id === 'transcripts') + 1,
      0,
      spokenWordsRow(spokenWords),
    );
  }
  /** Features whose work can't go on by itself (FL-1457). */
  const stuckRows = stuckWorkRows(features);
  /** Finished work that left photos over (FL-1409). */
  const leftOver = leftOverRuns(summary);
  /** A run that is no feature's task (FL-1177: a held import): it has a row of its own, and counts as work. */
  const otherWork = otherWorkCards(serverWork);
  /** Work in progress that is not a feature's: the viewer's own jobs, cloud backups or restores, and those runs. */
  const otherMoving = activityInProgressCount(items, [...cloudWork, ...otherWork]);
  /** The same, paused: not in progress, and not finished either (FL-2108). */
  const otherPaused =
    items.filter((item) => item.paused).length +
    [...cloudWork, ...otherWork].filter(({ stage }) => stage === 'paused').length;
  /** The features' tasks, not the runs that are no feature's (`otherWork`). */
  const work = workStatus(
    cardFacts(serverWork.filter((card) => !otherWork.includes(card))),
    summary.allPaused === true && (!spokenWords || spokenWords.isPaused),
  );
  const failed = items.filter((item) => matchesActivityFilter(item, 'failed')).length + leftOver.length + spokenLooks;
  const spokenHeld = spokenWords?.isPaused ? spokenWords.waiting : 0;

  const known = activityWorkStatus({ rows: features, needsLook: failed, jobs: otherMoving });
  const status =
    work.state === 'all-paused'
      ? 'paused'
      : known === 'idle'
        ? stale
          ? 'unread'
          : otherPaused > 0
            ? 'paused'
            : 'idle'
        : known;

  const list = (names: string[]) => new Intl.ListFormat(locale, { type: 'conjunction' }).format(names);
  const nameOf = ({ feature }: WorkFeatureRow) => $t(`frameleaf_work_feature_${feature.id}` as Translations);

  const say = (): {
    tone: 'busy' | 'look' | 'paused' | 'night' | 'done';
    icon: string;
    title: string;
    body: string;
  } => {
    switch (status) {
      case 'paused': {
        const allPaused = work.state === 'all-paused';
        const title =
          !allPaused && spokenHeld > 0
            ? {
                key: 'frameleaf_bgwork_paused' as Translations,
                values: { count: work.paused.length + 1, name: $t('frameleaf_work_feature_spoken') },
              }
            : pausedTitle(
                { paused: work.paused, allPaused },
                { words: ({ key, values }) => $t(key, { values }), list },
              );
        return {
          tone: 'paused',
          icon: mdiPauseCircleOutline,
          title: $t(title.key, { values: title.values }),
          body: allPaused
            ? $t('frameleaf_bgwork_all_paused_body')
            : $t('frameleaf_bgwork_paused_body', {
                values: { count: work.pausedLeft + spokenHeld || otherPaused },
              }),
        };
      }
      case 'attention': {
        return {
          tone: 'look',
          icon: mdiAlertCircleOutline,
          title: $t('frameleaf_activity_work_attention', { values: { count: failed + stuckRows.length } }),
          body: $t('frameleaf_activity_work_attention_body'),
        };
      }
      case 'working': {
        const queues = etaUnlessHeld(summary);
        const busyQueues = features.some((row) => row.state === 'running' && row.feature.id !== 'spoken');
        const spoken = features.some((row) => row.state === 'running' && row.feature.id === 'spoken');
        const spokenEta = spoken && spokenWords ? spokenWordsEtaSeconds(spokenWords) : null;
        const eta = spoken
          ? spokenEta === null || (busyQueues && queues === null)
            ? null
            : Math.max(spokenEta, queues ?? 0)
          : queues;
        return {
          tone: 'busy',
          icon: mdiProgressClock,
          title: $t('frameleaf_bgwork_working', {
            values: { count: features.reduce((sum, row) => sum + row.left, 0) },
          }),
          body:
            eta === null
              ? $t('frameleaf_activity_work_working_body')
              : $t('frameleaf_activity_work_working_eta', { values: { time: formatActivityDuration(eta, locale) } }),
        };
      }
      case 'unread': {
        return {
          tone: 'look',
          icon: mdiAlertCircleOutline,
          title: $t('frameleaf_computers_cover_unknown'),
          body: $t('frameleaf_computers_unread'),
        };
      }
      case 'tonight': {
        const saved = features.filter((row) => row.state === 'tonight');
        const starts = saved.flatMap((row) => (row.tonight?.startsAt ? [row.tonight.startsAt] : [])).sort();
        return {
          tone: 'night',
          icon: mdiWeatherNight,
          title: tonightLabel(starts[0] ?? null, $t, locale),
          body: $t('frameleaf_activity_work_tonight_body', {
            values: {
              count: saved.reduce((sum, row) => sum + row.left, 0),
              features: list(saved.map((row) => nameOf(row))),
            },
          }),
        };
      }
      case 'jobs': {
        return {
          tone: 'busy',
          icon: mdiProgressClock,
          title: $t('frameleaf_activity_work_jobs', { values: { count: otherMoving } }),
          body: $t('frameleaf_activity_work_jobs_body'),
        };
      }
      default: {
        return {
          tone: 'done',
          icon: mdiCheckCircleOutline,
          title: $t('frameleaf_activity_work_idle'),
          body: $t('frameleaf_activity_work_idle_body'),
        };
      }
    }
  };

  return {
    ...say(),
    status,
    work,
    serverWork,
    features,
    stuckRows,
    leftOver,
    otherWork,
    /** Everything left waits on a pause, so Resume is offered in place of Pause all. */
    canResume: status === 'paused' && (work.state === 'all-paused' || features.some((row) => row.pausedLeft > 0)),
    /** How many things need a look, whatever the sentence is about. */
    look: failed + stuckRows.length,
  };
};
export type WorkAnswer = ReturnType<typeof buildWorkAnswer>;
