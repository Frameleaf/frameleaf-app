<script lang="ts">
  import { goto } from '$app/navigation';
  import FrameMode from '$lib/components/frameleaf/frames/FrameMode.svelte';
  import PairFrame from '$lib/components/frameleaf/frames/PairFrame.svelte';
  import { pairedFrame } from '$lib/frameleaf/frame-mode';
  import { Route } from '$lib/route';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  let paired = $state<string>();
  let gone = $state<'removed' | 'unknown'>();
  const token = $derived(gone ? undefined : (paired ?? data.token));

  const onPaired = (next: string) => {
    pairedFrame.write(next);
    paired = next;
    gone = undefined;
    // the code worked once; a reload must not try it again
    void goto(Route.frame(), { replaceState: true });
  };

  const onGone = (removed: boolean) => {
    pairedFrame.forget();
    paired = undefined;
    gone = removed ? 'removed' : 'unknown';
  };
</script>

<!-- FL-848: frame mode sits outside the app's bars, as the slideshow does. -->
{#if token}
  {#key token}
    <FrameMode paired={{ token, onGone }} />
  {/key}
{:else if data.pairs || paired || gone}
  <PairFrame scanned={gone ? '' : data.code} removed={gone === 'removed'} {onPaired} />
{:else}
  <FrameMode />
{/if}
