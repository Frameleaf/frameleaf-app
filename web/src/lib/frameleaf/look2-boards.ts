/**
 * What only 2.0's Boards draws (FL-2493): one chunk, with its words in the `boards` messages. Loaded by
 * `boards2.load()`; a file named here never loads another way.
 */
import '$lib/frameleaf/look2-boards.css';
import '$lib/frameleaf/look2-search.css';

export { default as BoardsCoverDrag } from '$lib/components/frameleaf/look2/BoardsCoverDrag.svelte';
export { default as BoardsCovers } from '$lib/components/frameleaf/look2/BoardsCovers.svelte';
export { default as BoardsCreatorMenu } from '$lib/components/frameleaf/look2/BoardsCreatorMenu.svelte';
export { default as BoardsFollowing } from '$lib/components/frameleaf/look2/BoardsFollowing.svelte';
export { default as BoardsItemMenu } from '$lib/components/frameleaf/look2/BoardsItemMenu.svelte';
export { default as BoardsLabels } from '$lib/components/frameleaf/look2/BoardsLabels.svelte';
export { default as BoardsLibraryItem } from '$lib/components/frameleaf/look2/BoardsLibraryItem.svelte';
export { default as BoardsLibrarySwitch } from '$lib/components/frameleaf/look2/BoardsLibrarySwitch.svelte';
export { default as BoardsLibraryUpdating } from '$lib/components/frameleaf/look2/BoardsLibraryUpdating.svelte';
export { default as BoardsMergeNote } from '$lib/components/frameleaf/look2/BoardsMergeNote.svelte';
export { default as BoardsRail } from '$lib/components/frameleaf/look2/BoardsRail.svelte';
export { default as BoardsSmartMenu } from '$lib/components/frameleaf/look2/BoardsSmartMenu.svelte';
export { default as BoardsTools } from '$lib/components/frameleaf/look2/BoardsTools.svelte';
