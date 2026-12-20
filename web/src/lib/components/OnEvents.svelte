<script lang="ts">
  import { untrack } from 'svelte';
  import { eventManager, type Events } from '$lib/managers/event-manager.svelte';
  import type { EventMap } from '$lib/utils/base-event-manager.svelte';

  type AppEventProps = {
    [Name in keyof Events as `on${Name}`]?: (...args: Events[Name]) => void;
  };

  const handlers: AppEventProps = $props();

  $effect(() => {
    const subscriptions: EventMap<Events> = {};
    for (const [propKey, callback] of Object.entries(handlers)) {
      if (propKey.startsWith('on')) {
        (subscriptions as Record<string, unknown>)[propKey.slice(2)] = callback;
      }
    }

    // Isolate registration writes so listener count updates do not retrigger this effect.
    return untrack(() => eventManager.on(subscriptions));
  });
</script>
