import { commandPaletteManager } from '@frameleaf/ui';
import { goto } from '$app/navigation';
import { look } from '$lib/frameleaf/look.svelte';
import { languageManager } from '$lib/managers/language-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { loadRouteMessages } from '$lib/utils/i18n';
import { maintenanceCreateUrl, maintenanceReturnUrl, maintenanceShouldRedirect } from '$lib/utils/maintenance';
import { init } from '$lib/utils/server-client';
import type { LayoutLoad } from './$types';

export const ssr = false;
export const csr = true;

export const load = (async ({ fetch, url, route }) => {
  let startupError: unknown;

  // Fetched beside the first requests, so the app's pages need not wait for it later.
  if (route?.id?.startsWith('/(user)')) {
    void look.loadShell();
  }

  try {
    await init(fetch);
    await loadRouteMessages(route?.id ?? null);

    const inMaintenance = serverConfigManager.value.maintenanceMode;
    if (maintenanceShouldRedirect(inMaintenance, url)) {
      const targetUrl = inMaintenance ? maintenanceCreateUrl(url) : maintenanceReturnUrl(url.searchParams);
      await goto(targetUrl);
    }
  } catch (error) {
    startupError = error;
  }

  commandPaletteManager.enable();
  languageManager.init();

  return {
    ...(startupError !== undefined && { error: startupError }),
    meta: {
      title: 'Frameleaf',
    },
  };
}) satisfies LayoutLoad;
