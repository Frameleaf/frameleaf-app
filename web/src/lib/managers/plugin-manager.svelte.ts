import {
  getWorkflowDiscovery,
  getWorkflowTriggers,
  isHttpError,
  searchPluginMethods,
  searchPluginTemplates,
  WorkflowTrigger,
  type PluginMethodResponseDto,
  type PluginTemplateResponseDto,
  type WorkflowEventTriggerResponseDto,
  type WorkflowTriggerResponseDto,
} from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { SvelteMap } from 'svelte/reactivity';
import { get } from 'svelte/store';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

const fetchDiscoveryWithFallback = () =>
  getWorkflowDiscovery().catch(async (error: unknown) => {
    if (!isHttpError(error) || (error.status !== 404 && error.status !== 405)) {
      throw error;
    }

    const [triggers, templates] = await Promise.all([getWorkflowTriggers(), searchPluginTemplates()]);
    return {
      triggers: triggers.map((entry) => ({ ...entry, trigger: WorkflowTrigger[entry.trigger] })),
      templates: templates.map((entry) => ({ ...entry, trigger: WorkflowTrigger[entry.trigger] })),
      eventTriggers: [],
      otherTemplates: [],
      unavailableMethods: [],
      photoTriggers: [],
    };
  });

class PluginManager {
  #pendingLoad?: Promise<void>;
  #epoch = 0;
  #methodIndex = new SvelteMap<string, PluginMethodResponseDto>();
  #methods = $state<PluginMethodResponseDto[]>([]);
  #triggers = $state<WorkflowTriggerResponseDto[]>([]);
  #templates = $state<PluginTemplateResponseDto[]>([]);
  /** FL-819: Frameleaf events that can initiate a workflow (administrator-visible). */
  #eventTriggers = $state<WorkflowEventTriggerResponseDto[]>([]);

  constructor() {
    eventManager.on({
      AuthLogout: () => this.#reset(),
      // Callers await `ready()` to handle discovery errors explicitly.
      AuthUserLoaded: () => void this.#ensureLoaded().catch(() => {}),
    });

    if (authManager.authenticated) {
      void this.#ensureLoaded().catch(() => {});
    }
  }

  get methods(): PluginMethodResponseDto[] {
    return this.#methods;
  }

  get triggers(): WorkflowTriggerResponseDto[] {
    return this.#triggers;
  }

  get templates(): PluginTemplateResponseDto[] {
    return this.#templates;
  }

  get eventTriggers(): WorkflowEventTriggerResponseDto[] {
    return this.#eventTriggers;
  }

  ready(): Promise<void> {
    return this.#ensureLoaded();
  }

  getMethod(key: string): PluginMethodResponseDto | undefined {
    return this.#methodIndex.get(key);
  }

  getMethodLabel(key: string): string {
    return this.getMethod(key)?.title ?? get(t)('unknown');
  }

  getTrigger(trigger: WorkflowTrigger): WorkflowTriggerResponseDto {
    const match = this.#triggers.find((candidate) => candidate.trigger === trigger);
    if (!match) {
      throw new Error(`Unknown trigger type: ${trigger}`);
    }

    return match;
  }

  #reset(): void {
    this.#epoch += 1;
    this.#pendingLoad = undefined;
    this.#methodIndex = new SvelteMap();
    this.#methods = [];
    this.#triggers = [];
    this.#templates = [];
    this.#eventTriggers = [];
  }

  #ensureLoaded(): Promise<void> {
    if (!this.#pendingLoad) {
      const epoch = this.#epoch;
      this.#pendingLoad = this.#fetchCatalog().catch((error: unknown) => {
        if (epoch === this.#epoch) {
          this.#pendingLoad = undefined;
        }
        throw error;
      });
    }

    return this.#pendingLoad;
  }

  async #fetchCatalog(): Promise<void> {
    const epoch = this.#epoch;
    const [methods, discovery] = await Promise.all([searchPluginMethods({}), fetchDiscoveryWithFallback()]);
    if (epoch !== this.#epoch) {
      return;
    }

    // FL-1973: omit actions for features unavailable to this account.
    const unavailableKeys = new Set(discovery.unavailableMethods);
    const availableMethods = methods.filter((method) => !unavailableKeys.has(method.key));
    const nextIndex = new SvelteMap<string, PluginMethodResponseDto>();
    for (const method of availableMethods) {
      nextIndex.set(method.key, method);
    }

    this.#methodIndex = nextIndex;
    this.#methods = availableMethods;

    // FL-1974 / FL-1972: include server-supplied string-typed photo triggers and extended templates.
    this.#triggers = [
      ...discovery.triggers,
      ...((discovery.photoTriggers ?? []) as unknown as WorkflowTriggerResponseDto[]),
    ];
    this.#templates = [
      ...discovery.templates,
      ...((discovery.otherTemplates ?? []) as unknown as PluginTemplateResponseDto[]),
    ];
    this.#eventTriggers = discovery.eventTriggers ?? [];
  }
}

export const pluginManager = new PluginManager();
