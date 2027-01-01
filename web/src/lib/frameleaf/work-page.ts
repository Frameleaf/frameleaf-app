/** What the Job manager lends 2.0's Computers and Work (FL-2542), which lays the page out itself. */
import type { DurableRunningJobs, QueueName as Queue } from '@frameleaf/sdk';
import type { Snippet as Part } from 'svelte';
import type {
  FeatureAction as Action,
  FeatureParts as Kit,
} from '$lib/components/frameleaf/jobs/BackgroundWorkEveryday.svelte';
import type { OverviewTask as Task } from '$lib/components/frameleaf/jobs/BackgroundWorkOverview.svelte';
import type { AdvancedParts as Parts } from '$lib/components/frameleaf/jobs/JobsAdvancedList.svelte';
import type { SpokenWordsWork } from '$lib/frameleaf/work-answer';
import type { WorkFeature as Feature, WorkFeatureId as FeatureId } from '$lib/frameleaf/work-features';

export type WorkPageParts = {
  parts: Parts;
  kit: Kit;
  everyday: boolean;
  summary: DurableRunningJobs | null;
  spokenWords: SpokenWordsWork | null;
  busy: boolean;
  /** The kind of work the page was opened for. */
  start: FeatureId | undefined;
  onFeature: (feature: Feature, action: Action, only?: Queue[]) => void;
  onTask: (task: Task) => void;
  onSpoken: (paused: boolean) => void;
  /** Every task, as one list, given where each kind of work runs. */
  every: Part<[((feature: Feature) => string)?]>;
};
