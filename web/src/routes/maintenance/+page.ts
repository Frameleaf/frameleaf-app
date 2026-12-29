import { getServerVersion } from '@frameleaf/sdk';
import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
import { loadMaintenancePage } from '$lib/utils/maintenance';
import type { PageLoad } from './$types';

export const load = (async () => {
  const signInLinkRejected = (await loadMaintenancePage()) === 'rejected';
  await look2Pages.loadSignIn();

  try {
    const version = await getServerVersion();
    return {
      expectedVersion: `${version.major}.${version.minor}.${version.patch}`,
      signInLinkRejected,
    };
  } catch {
    return {
      expectedVersion: '0.0.0',
      signInLinkRejected,
    };
  }
}) satisfies PageLoad;
