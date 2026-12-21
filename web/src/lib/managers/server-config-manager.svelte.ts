import { getServerConfig, type ServerConfigDto } from '@frameleaf/sdk';
import { eventManager } from '$lib/managers/event-manager.svelte';

class ServerConfigManager {
  #config = $state<ServerConfigDto>();
  #inFlight?: Promise<void>;

  constructor() {
    eventManager.on({
      SystemConfigUpdate: () => this.loadServerConfig(),
    });
  }

  async init(): Promise<void> {
    await this.#coalescedLoad();
  }

  /**
   * Ensures server configuration is loaded once before returning it, allowing page loaders that run
   * ahead of the root layout to inspect config-driven decisions (such as first-run setup redirects).
   */
  async ready(): Promise<ServerConfigDto> {
    if (!this.#config) {
      await this.#coalescedLoad();
    }

    return this.value;
  }

  get value(): ServerConfigDto {
    if (!this.#config) {
      throw new Error('Server config manager must be initialized first');
    }

    return this.#config;
  }

  async loadServerConfig(): Promise<void> {
    this.#config = await getServerConfig();
  }

  #coalescedLoad(): Promise<void> {
    this.#inFlight ??= this.loadServerConfig().finally(() => {
      this.#inFlight = undefined;
    });

    return this.#inFlight;
  }
}

export const serverConfigManager = new ServerConfigManager();
