import { getAuthStatus } from '@frameleaf/sdk';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as LockedRouteLoad } from './$types';

export const load: LockedRouteLoad = async (event) => {
  await authenticate(event.url);
  event.depends('locked:access');

  const [authStatus, translate] = await Promise.all([getAuthStatus(), getFormatter()]);

  return {
    unlocked: authStatus.isElevated && authStatus.pinCode,
    meta: { title: translate('frameleaf_locked') },
  };
};
