import { getAuthStatus } from '@frameleaf/sdk';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ url }) => {
  await authenticate(url);

  const [authStatus, $t] = await Promise.all([getAuthStatus(), getFormatter()]);

  return {
    meta: {
      title: $t('pin_verification'),
    },
    hasPinCode: authStatus.pinCode,
    hasPassword: authStatus.password,
    continueUrl: Route.continue(url.searchParams.get('continue'), Route.locked()),
  };
}) satisfies PageLoad;
