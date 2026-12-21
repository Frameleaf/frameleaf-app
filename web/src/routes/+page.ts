import { redirect } from '@sveltejs/kit';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { Route } from '$lib/route';
import { init } from '$lib/utils/server-client';
import type { PageLoad } from './$types';

export const ssr = false;
export const csr = true;

export const load = (async ({ fetch }) => {
  await init(fetch);

  const config = serverConfigManager.value;
  if (config.maintenanceMode) {
    redirect(307, Route.maintenanceMode());
  }

  await authManager.load();
  if (authManager.authenticated) {
    redirect(307, Route.photos());
  }

  const landingRoute = config.isInitialized ? Route.login() : Route.register();
  redirect(307, landingRoute);
}) satisfies PageLoad;
