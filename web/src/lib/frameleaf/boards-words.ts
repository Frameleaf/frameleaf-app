import { derived } from 'svelte/store';
import { t as american } from '$lib/frameleaf/american';
import { boards2 } from '$lib/frameleaf/boards2.svelte';
import { inWords } from '$lib/frameleaf/collection-words';

/**
 * `t` for what the Library and Boards share: in 2.0's Boards an album is a collection, so its messages say so
 * (FL-2493). Everywhere else, and in the classic look, the words are the usual ones.
 */
export const t = derived(american, ($t) => inWords($t, (key) => boards2.parts?.wordOf(key)));
