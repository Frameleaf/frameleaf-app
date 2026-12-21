import { getConfig, getConfigDefaults, type AdminConfigDto } from '@frameleaf/sdk';
import { cloneDeep } from 'lodash-es';
import { eventManager } from '$lib/managers/event-manager.svelte';

class SystemConfigManager {
  #current = $state<AdminConfigDto>();
  #defaults = $state<AdminConfigDto>();

  constructor() {
    eventManager.on({
      SystemConfigUpdate: (config) => {
        this.#current = config;
      },
    });
  }

  async init(): Promise<void> {
    const [config, defaults] = await Promise.all([getConfig(), getConfigDefaults()]);
    this.#current = config;
    this.#defaults = defaults;
  }

  /** Populate current settings and defaults already fetched by the caller. */
  seed(value: AdminConfigDto, defaultValue: AdminConfigDto): void {
    this.#current = value;
    this.#defaults = defaultValue;
  }

  get value(): AdminConfigDto {
    if (!this.#current) {
      throw new Error('Server config manager must be initialized first');
    }

    return this.#current;
  }

  set value(config: AdminConfigDto) {
    this.#current = config;
  }

  get defaultValue(): AdminConfigDto {
    if (!this.#defaults) {
      throw new Error('Server config manager must be initialized first');
    }

    return this.#defaults;
  }

  cloneValue(): AdminConfigDto {
    return cloneDeep(this.value);
  }

  cloneDefaultValue(): AdminConfigDto {
    return cloneDeep(this.defaultValue);
  }
}

export const systemConfigManager = new SystemConfigManager();
