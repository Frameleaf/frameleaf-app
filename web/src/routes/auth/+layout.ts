import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
import type { LayoutLoad } from './$types';

/** Frameleaf 2.0's own style is there before the page draws, so no other look flashes by. */
export const load = (async ({ parent }) => {
  await parent();
  await look2Pages.loadSignIn();
}) satisfies LayoutLoad;
