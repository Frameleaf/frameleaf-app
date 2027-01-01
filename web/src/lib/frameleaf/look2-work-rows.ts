/**
 * How each kind of work is going, in 2.0: one row of words and counts that the Every Task list (FL-2491) and the
 * picture in Computers and Work (FL-2542) both draw, so they cannot disagree.
 */
import type { DurableRunningJobs, QueueName } from '@frameleaf/sdk';
import type { MessageFormatter, Translations } from 'svelte-i18n';
import type { FeatureParts } from '$lib/components/frameleaf/jobs/BackgroundWorkEveryday.svelte';
import type { AdvancedParts, AdvancedTask } from '$lib/components/frameleaf/jobs/JobsAdvancedList.svelte';
import { formatActivityDuration } from '$lib/frameleaf/activity';
import { buildBackgroundWorkCards, buildWorkFeatureRows } from '$lib/frameleaf/background-work';
import { isFeatureOff, isWorkOff } from '$lib/frameleaf/job-queues';
import { workGroup, type WorkGroup } from '$lib/frameleaf/look2-work';
import {
  featureEtaSeconds,
  SPOKEN_WORDS_FEATURE,
  spokenWordsRow,
  type SpokenWordsWork,
} from '$lib/frameleaf/work-answer';
import { WORK_FEATURES, type WorkFeature } from '$lib/frameleaf/work-features';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';

export type FeatureRow = {
  feature: WorkFeature;
  name: string;
  group: WorkGroup;
  running: boolean;
  paused: boolean;
  /** Tasks that wait for the night, when nothing of the feature runs: Start now brings them forward. */
  tonight: QueueName[];
  canPause: boolean;
  done: number;
  left: number;
  failed: number;
  line: string;
  tasks: AdvancedTask[];
};

const sum = (tasks: AdvancedTask[], key: 'active' | 'pending' | 'done' | 'failed') =>
  tasks.reduce((total, { counts }) => total + counts[key], 0);
/** Off by a setting: false until the server's settings have been read. */
export const isTaskOff = ({ row }: AdvancedTask) => {
  try {
    return isFeatureOff(row.definition, featureFlagsManager.value);
  } catch {
    return false;
  }
};
/** What waits for something turned off does nothing when it runs: it is not work that is left (FL-1872). */
export const leftOf = (task: AdvancedTask) =>
  task.counts.active + (isTaskOff(task) && task.counts.active === 0 ? 0 : task.counts.pending);

export const workFeatureRows = ({
  parts,
  kit,
  summary,
  spokenWords,
  words,
  locale,
}: {
  parts: AdvancedParts;
  kit: FeatureParts;
  summary: DurableRunningJobs | null;
  spokenWords: SpokenWordsWork | null;
  words: MessageFormatter;
  locale: string | undefined;
}): FeatureRow[] => {
  const timeLeft = (seconds: number | null) =>
    seconds === null
      ? kit.stateWords('running')
      : words('frameleaf_activity_time_left', {
          values: { time: formatActivityDuration(seconds, locale) },
        });
  const activityRows = summary ? buildWorkFeatureRows(buildBackgroundWorkCards(summary)) : [];

  const queueRow = (feature: WorkFeature): FeatureRow => {
    const tasks = parts.tasks.filter(({ row }) => feature.queues.includes(row.definition.name));
    const unknown = tasks.some(({ dash }) => dash);
    const running = tasks.some(({ state }) => state === 'running');
    const off = isWorkOff(feature, () => featureFlagsManager.value);
    // what waits for something turned off does nothing when it runs: it is not work that is left (FL-1872)
    const live = tasks.filter((task) => !isTaskOff(task) || task.counts.active > 0);
    const left = tasks.reduce((total, task) => total + leftOf(task), 0);
    const failed = sum(tasks, 'failed');
    const paused = kit.stateOf(feature) === 'paused';
    // what holds the work that is left; a task held with nothing to do is not the reason
    const held = live.filter(({ state, counts }) => state === 'held' && counts.pending > 0);
    const own = activityRows.find((row) => row.feature.id === feature.id);
    return {
      feature,
      name: words(`frameleaf_work_feature_${feature.id}` as Translations),
      group: workGroup({ running, left, paused, unknown, off }),
      running,
      paused,
      tonight:
        running || paused ? [] : held.filter(({ button }) => button === 'start').map(({ row }) => row.definition.name),
      // nothing to pause while it is off; what was paused before can still be resumed
      canPause: (!off || running || paused) && tasks.some(({ row }) => row.definition.canPause),
      done: sum(tasks, 'done'),
      left,
      failed,
      line: unknown
        ? words('frameleaf_computers_cover_unknown')
        : running
          ? timeLeft(own ? featureEtaSeconds(own, summary) : null)
          : off
            ? kit.stateWords('off')
            : tasks.length === 0
              ? words(`frameleaf_work_feature_${feature.id}_started` as Translations)
              : left > 0
                ? (held[0]?.line ?? kit.stateWords('waiting'))
                : paused
                  ? kit.stateWords('paused')
                  : failed > 0
                    ? words('frameleaf_jobs_adv_failed', { values: { count: failed } })
                    : kit.stateWords('up-to-date'),
      tasks,
    };
  };
  const spokenRow = (work: SpokenWordsWork): FeatureRow => {
    const own = spokenWordsRow(work);
    const running = own.state === 'running';
    return {
      feature: SPOKEN_WORDS_FEATURE,
      name: words('frameleaf_work_feature_spoken'),
      group: workGroup({ running, left: work.waiting, paused: work.isPaused, unknown: false }),
      running,
      paused: work.isPaused,
      tonight: [],
      canPause: true,
      done: work.done,
      left: work.waiting,
      failed: work.failed,
      line: running
        ? timeLeft(featureEtaSeconds(own, summary, work))
        : work.isPaused
          ? kit.stateWords('paused')
          : work.waiting > 0
            ? words('frameleaf_jobs_adv_why_night')
            : work.failed > 0
              ? words('frameleaf_jobs_adv_failed', { values: { count: work.failed } })
              : kit.stateWords('up-to-date'),
      tasks: [],
    };
  };
  return WORK_FEATURES.flatMap((feature) =>
    feature.id === 'transcripts' && spokenWords ? [queueRow(feature), spokenRow(spokenWords)] : [queueRow(feature)],
  );
};
