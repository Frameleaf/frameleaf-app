/** What only the 2.0 Activity page draws (FL-2491): one chunk, loaded by ActivityView.svelte when 2.0 is on. */
import type { Arrival } from '$lib/frameleaf/arrivals';
import type { WorkFeatureRow } from '$lib/frameleaf/background-work';
import '$lib/frameleaf/look2-activity.css';

export { default as ActivityHead } from '$lib/components/frameleaf/look2/ActivityHead.svelte';
export { default as SpokenWordsNotice } from '$lib/components/frameleaf/look2/SpokenWordsNotice.svelte';
export { spokenWordsSession } from '$lib/frameleaf/spoken-words-session.svelte';
export { arrivalLine, featureEtaSeconds } from '$lib/frameleaf/work-answer';

/**
 * The features at work that what came in does not explain: none of it needs them, or they have clearly more to do than
 * it asked for. The two are counted a moment apart, so a small difference is not other work.
 */
export const besideArrivals = (rows: readonly WorkFeatureRow[], arrivals: readonly Arrival[]) =>
  rows.filter(({ feature, state, left, pausedLeft }) => {
    const steps = arrivals.flatMap((arrival) => arrival.steps).filter((step) => step.feature.id === feature.id);
    const asked = steps.reduce((sum, step) => sum + step.total - step.done, 0);
    return state !== 'idle' && (asked === 0 || (left + pausedLeft) * 0.9 > asked);
  });
