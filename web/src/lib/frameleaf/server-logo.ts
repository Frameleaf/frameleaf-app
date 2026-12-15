import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';

/**
 * FL-1886: the server's own logo and the name that goes with it, for the top bar, the sign-in page and
 * shared links. The Frameleaf mark is drawn while there is none, and before the server config has loaded
 * (reading it then throws).
 */
const read = (pick: (config: typeof serverConfigManager.value) => string | undefined): string => {
  try {
    return pick(serverConfigManager.value) ?? '';
  } catch {
    return '';
  }
};

export const serverLogo = () => read((config) => config.serverLogo);
export const serverLogoName = () => read((config) => config.serverName?.trim());
