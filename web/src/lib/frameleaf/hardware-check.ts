/**
 * The server's hardware check (`GET /admin/hardware`) for pages any account can open (FL-2239).
 * The endpoint is for administrators: anyone else gets null without a request, so a member's page
 * never sends one that fails with 403 and logs a console error. A failed check is also null.
 */
import { getHardwareCheck, type HardwareCheckResponseDto } from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';

export const readHardwareCheck = async (options?: {
  signal?: AbortSignal;
}): Promise<HardwareCheckResponseDto | null> => {
  if (!authManager.authenticated || !authManager.user.isAdmin) {
    return null;
  }
  try {
    return (await getHardwareCheck(options)) ?? null;
  } catch {
    return null;
  }
};
