import { getPublicConfig } from '@frameleaf/sdk';
import { redirect } from '@sveltejs/kit';
import { getOAuthContinue, isReauthenticationCallback } from '$lib/frameleaf/auth-session-preference';
import { takeExtensionContinue } from '$lib/frameleaf/extension-sign-in';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { Route } from '$lib/route';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ parent, url }) => {
  await parent();

  const baseContinue = url.searchParams.has('continue')
    ? Route.continue(url.searchParams.get('continue'), Route.photos())
    : Route.continue(takeExtensionContinue(), Route.photos());
  const isProviderCallback = url.searchParams.has('code') || url.searchParams.has('error');
  const continueUrl = isProviderCallback ? getOAuthContinue(baseContinue) : baseContinue;

  if (authManager.authenticated && !(isProviderCallback && isReauthenticationCallback(url.href))) {
    redirect(307, continueUrl);
  }

  if (!serverConfigManager.value.isInitialized) {
    redirect(307, Route.register());
  }

  const [publicConfig, $t] = await Promise.all([getPublicConfig(), getFormatter()]);

  return {
    meta: {
      title: $t('login'),
    },
    continueUrl,
    /** Who was signed in here, when they are signing in again to confirm it is them. */
    signedInUserId: authManager.authenticated ? authManager.user.id : undefined,
    serverUrl: url.origin,
    publicConfig,
  };
}) satisfies PageLoad;
