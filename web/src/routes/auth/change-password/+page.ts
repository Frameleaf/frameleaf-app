import { getAuthStatus } from '@frameleaf/sdk';
import { redirect } from '@sveltejs/kit';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ url }) => {
  await authenticate(url);

  const isLocalSetup = url.searchParams.get('local') === '1';
  const requestedPath = Route.continue(url.searchParams.get('continue'), Route.photos());
  const destination = Route.setupContinue(requestedPath, url);

  const authStatus = isLocalSetup ? await getAuthStatus().catch(() => undefined) : undefined;
  const skipChange = isLocalSetup
    ? Boolean(authStatus && !authStatus.localPasswordRequired)
    : !authManager.user.shouldChangePassword;

  if (skipChange) {
    redirect(307, isLocalSetup ? destination : Route.photos());
  }

  const $t = await getFormatter();
  return {
    local: isLocalSetup,
    statusUnavailable: isLocalSetup && !authStatus,
    destination,
    meta: {
      title: $t('change_password'),
    },
  };
}) satisfies PageLoad;
