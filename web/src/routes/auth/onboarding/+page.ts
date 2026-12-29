import { getFrameleafSetup, type FrameleafSetupResponseDto } from '@frameleaf/sdk';
import { redirect } from '@sveltejs/kit';
import { look2Pages } from '$lib/frameleaf/look2-pages.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ parent, url }) => {
  await parent();
  await authenticate(url, { public: true });
  await look2Pages.loadSetup();

  const $t = await getFormatter();
  const config = serverConfigManager.value;
  const setupIncomplete = config.isInitialized && !config.isOnboarded;

  if (!authManager.authenticated) {
    if (!setupIncomplete || config.isNewServerSetup) {
      redirect(307, Route.login({ continue: `${url.pathname}${url.search}` }));
    }

    return {
      mode: 'setup' as const,
      flow: 'existing' as const,
      signedIn: false,
      saved: null as FrameleafSetupResponseDto | null,
      meta: {
        title: $t('frameleaf_setup_gate_title'),
      },
    };
  }

  if (authManager.user.isAdmin && setupIncomplete) {
    const saved = await getFrameleafSetup();
    return {
      mode: 'setup' as const,
      flow: saved.flow,
      signedIn: true,
      saved,
      meta: {
        title: $t('frameleaf_setup_title'),
      },
    };
  }

  const requestedPath = Route.continue(url.searchParams.get('continue'), Route.photos());
  const continueTo = Route.setupContinue(requestedPath, url);

  return {
    mode: 'account' as const,
    flow: null,
    signedIn: true,
    saved: null,
    continueTo,
    meta: {
      title: $t('frameleaf_setup_tool_title'),
    },
  };
}) satisfies PageLoad;
