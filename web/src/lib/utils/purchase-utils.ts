import { updateMyPreferences } from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';

export const setSupportBadgeVisibility = async (value: boolean): Promise<void> => {
  const isSameSession = authManager.captureSession();
  const updated = await updateMyPreferences({
    userPreferencesUpdateDto: { purchase: { showSupportBadge: value } },
  });
  if (isSameSession()) {
    authManager.setPreferences(updated);
  }
};
