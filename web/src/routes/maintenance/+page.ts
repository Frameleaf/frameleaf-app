import { getServerVersion } from '@frameleaf/sdk';
import { loadMaintenanceAuth, loadMaintenanceStatus } from '$lib/utils/maintenance';
import type { PageLoad } from './$types';

export const load = (async () => {
  const [authOutcome] = await Promise.allSettled([loadMaintenanceAuth(), loadMaintenanceStatus()]);
  const signInLinkRejected = authOutcome.status === 'fulfilled' && authOutcome.value === 'rejected';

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
