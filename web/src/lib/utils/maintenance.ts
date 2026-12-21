import {
  getMaintenanceStatus,
  MaintenanceAction,
  maintenanceLogin,
  type MaintenanceStatusResponseDto,
} from '@frameleaf/sdk';
import { isLicenseRelay } from '$lib/frameleaf/license-relay';
import { Route } from '$lib/route';
import { maintenanceStore } from '$lib/stores/maintenance.store';
import { websocketStore } from '$lib/stores/websocket';
import { withBase } from '$lib/utils/base-path';

const RETRY_DELAY_MS = 1000;

export type MaintenanceAuthResult = 'signed-in' | 'rejected' | 'anonymous';

export function maintenanceCreateUrl(url: URL): string {
  // CLD-004: strip query parameters from license relay links before forwarding into maintenance
  const fullPath = `${url.pathname}${url.search}`;
  const continueTarget = isLicenseRelay(fullPath) ? url.pathname : fullPath;
  return new URL(Route.maintenanceMode({ continue: continueTarget }), url.origin).href;
}

export function maintenanceReturnUrl(searchParams: URLSearchParams) {
  return Route.continue(searchParams.get('continue'), withBase('/'));
}

export function maintenanceShouldRedirect(maintenanceMode: boolean, currentUrl: URL | Location): boolean {
  const onMaintenancePage = currentUrl.pathname.startsWith(Route.maintenanceMode());
  return maintenanceMode !== onMaintenancePage;
}

/**
 * Extracts a maintenance token, preferring the URL fragment (`#token=...`) so it stays
 * out of server/proxy logs while remaining compatible with query-based links (`?token=...`).
 */
export const maintenanceTokenOf = (url: Pick<URL, 'hash' | 'search'>): string | undefined => {
  const hashToken = new URLSearchParams(url.hash.replace(/^#/, '')).get('token');
  if (hashToken !== null) {
    return hashToken;
  }
  return new URLSearchParams(url.search).get('token') ?? undefined;
};

/**
 * Authenticates against the maintenance endpoint using either the URL token or existing cookie.
 * Returns `rejected` only when an explicit token was supplied and refused (FL-81).
 */
export const loadMaintenanceAuth = async (): Promise<MaintenanceAuthResult> => {
  const token = maintenanceTokenOf(location);
  try {
    const auth = await maintenanceLogin({ maintenanceLoginDto: { token } });
    maintenanceStore.auth.set(auth);
    return 'signed-in';
  } catch {
    return token ? 'rejected' : 'anonymous';
  }
};

const isServerUnavailableError = (error: unknown): boolean => {
  const code = (error as { status?: number } | null | undefined)?.status;
  return typeof code === 'number' && code >= 500 && code < 600;
};

export const loadMaintenanceStatus = async (): Promise<MaintenanceStatusResponseDto> => {
  while (true) {
    try {
      const status = await getMaintenanceStatus();
      maintenanceStore.status.set(status);

      if (status.action === MaintenanceAction.End && !status.active) {
        websocketStore.serverRestarting.set({ isMaintenanceMode: false });
      }
      return status;
    } catch (error) {
      if (!isServerUnavailableError(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
};

/**
 * What the maintenance page needs before it shows: the status, and a sign-in when there is one to make.
 * FL-2238: without a token, the sign-in uses the maintenance cookie, which is only there while maintenance runs, so it
 * waits for the status and is not tried while maintenance is off. Asked anyway, the server refused it (400) and the
 * browser logged an error on the way back to the library. A token from a link is always tried, so a refused link
 * still says so.
 */
export const loadMaintenancePage = async (): Promise<MaintenanceAuthResult> => {
  const status = loadMaintenanceStatus();
  const auth = maintenanceTokenOf(location)
    ? loadMaintenanceAuth()
    : status
        .then(({ active }) => (active ? loadMaintenanceAuth() : ('anonymous' as const)))
        // a status that can't be read leaves the cookie to decide, as before
        .catch(() => loadMaintenanceAuth());
  const [outcome] = await Promise.allSettled([auth, status]);
  return outcome.status === 'fulfilled' ? outcome.value : 'anonymous';
};
