/** What only the 2.0 Activity page draws (FL-2491): one chunk, loaded by ActivityView.svelte when 2.0 is on. */
import '$lib/frameleaf/look2-activity.css';

export { default as ActivityHead } from '$lib/components/frameleaf/look2/ActivityHead.svelte';
export { default as SpokenWordsNotice } from '$lib/components/frameleaf/look2/SpokenWordsNotice.svelte';
export { spokenWordsSession } from '$lib/frameleaf/spoken-words-session.svelte';
export { arrivalLine, featureEtaSeconds } from '$lib/frameleaf/work-answer';
