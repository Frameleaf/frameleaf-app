import { redirect } from '@sveltejs/kit';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ url }) => {
  await authenticate(url);
  // FL-754: there are no prints until a print partner is set up; the server refuses every print route too.
  // FL-2341: this load runs alongside the root layout's, which reads the flags, so wait for them.
  const features = await featureFlagsManager.ready();
  if (!features.prints) {
    redirect(307, Route.photos());
  }
  const $t = await getFormatter();

  return {
    meta: {
      title: $t('frameleaf_prints_title'),
    },
  };
}) satisfies PageLoad;
