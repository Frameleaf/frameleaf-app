<script lang="ts">
  import { untrack } from 'svelte';
  import { assetViewerManager, type Events } from '$lib/managers/asset-viewer-manager.svelte';
  import type { EventCallback, EventMap } from '$lib/utils/base-event-manager.svelte';

  type ViewerEventProps = {
    [Name in keyof Events as `on${Name}`]?: EventCallback<Events, Name>;
  };

  const handlers: ViewerEventProps = $props();

  $effect(() => {
    const subscriptions: EventMap<Events> = {};
    for (const [propKey, callback] of Object.entries(handlers)) {
      if (propKey.startsWith('on')) {
        (subscriptions as Record<string, unknown>)[propKey.slice(2)] = callback;
      }
    }

    // Isolate registration writes so listener count updates do not retrigger this effect.
    return untrack(() => assetViewerManager.on(subscriptions));
  });
</script>
