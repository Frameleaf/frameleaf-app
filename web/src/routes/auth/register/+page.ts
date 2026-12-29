import { redirect } from '@sveltejs/kit';
import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { Route } from '$lib/route';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ parent }) => {
  await parent();

  const config = serverConfigManager.value;
  if (config.isInitialized) {
    await authManager.load();
    if (authManager.authenticated && authManager.user.isAdmin && !config.isOnboarded) {
      redirect(307, Route.onboarding());
    }
    redirect(307, Route.login());
  }

  await look2Pages.loadSetup();
  const $t = await getFormatter();
  return {
    meta: {
      title: $t('frameleaf_setup_title'),
    },
  };
}) satisfies PageLoad;
