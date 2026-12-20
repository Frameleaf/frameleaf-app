import { getStorage } from '@frameleaf/sdk';
import { redirect } from '@sveltejs/kit';
import { setupRedirect } from '$lib/frameleaf/first-run-setup';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
import { Route } from '$lib/route';
import { userInteraction } from '$lib/stores/user.svelte';

export interface AuthOptions {
  admin?: true;
  public?: boolean;
}

const continueParam = (url: URL): { continue: string } => ({
  continue: url.pathname + url.search,
});

export const authenticate = async (url: URL, options?: AuthOptions): Promise<void> => {
  await authManager.load();

  if (options?.public) {
    return;
  }

  if (!authManager.authenticated) {
    redirect(307, Route.login(continueParam(url)));
  }

  // Enforce administrator-requested password rotation before entering any other route.
  if (authManager.user.passwordChangeRequired) {
    if (url.pathname !== Route.changePassword()) {
      redirect(307, Route.changePassword(continueParam(url)));
    }
    return;
  }

  if (options?.admin && !authManager.user.isAdmin) {
    redirect(307, Route.photos());
  }

  // Defer reading `url.pathname` via a lazy getter so completed setups do not register
  // unnecessary SvelteKit pathname load dependencies during in-route navigation.
  const serverConfig = await serverConfigManager.ready();
  const onboardingTarget = setupRedirect(() => url.pathname, authManager.user, serverConfig);
  if (onboardingTarget) {
    redirect(307, onboardingTarget);
  }
};

export const requestServerInfo = async (): Promise<void> => {
  if (!authManager.authenticated) {
    return;
  }

  const stillCurrent = authManager.captureSession();
  const storage = await getStorage();
  if (stillCurrent()) {
    userInteraction.serverInfo = storage;
  }
};
