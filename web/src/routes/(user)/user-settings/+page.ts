import { getAdminConfigWithRevision, getConfigDefaults } from '@frameleaf/sdk';
import { redirect } from '@sveltejs/kit';
import { look } from '$lib/frameleaf/look.svelte';
import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { systemConfigManager } from '$lib/managers/system-config-manager.svelte';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ url }) => {
  await authenticate(url);

  if (url.searchParams.get('screen') === 'care') {
    redirect(307, commandCenterUrl('care'));
  }

  // The 2.0 Settings is drawn at once, never the classic one first.
  if (look.isV2) {
    await Promise.all([look.loadShell(), import('$lib/frameleaf/look2-settings').catch(() => {})]);
  }

  const translate = await getFormatter();
  const meta = { title: translate('settings') };

  if (!authManager.user.isAdmin) {
    return { screen: 'settings' as const, system: null, meta };
  }

  const [current, defaultConfig] = await Promise.all([getAdminConfigWithRevision(), getConfigDefaults()]);
  systemConfigManager.seed(current.config, defaultConfig);

  return {
    screen: 'settings' as const,
    system: { current, defaultConfig },
    meta,
  };
};
