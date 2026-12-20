import { memoryManager } from '$lib/managers/memory-manager.svelte';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as MemoriesIndexLoad } from './$types';

export const load: MemoriesIndexLoad = async (event) => {
  const activeUser = await authenticate(event.url);
  const [translate, failedToLoad] = await Promise.all([
    getFormatter(),
    memoryManager
      .applyPreferences()
      .then(() => false)
      .catch(() => true),
  ]);

  return {
    user: activeUser,
    loadFailed: failedToLoad,
    meta: { title: translate('memories') },
  };
};
