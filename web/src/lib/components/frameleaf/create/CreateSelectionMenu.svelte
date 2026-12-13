<script lang="ts">
  /**
   * FL-1082: Create from the selection bar (prototype `CreateSelectionMenu`). SelectionBar draws the button; this is
   * its menu and the flow it opens. One photo offers both; several offer "Restyle each" (at most 20). Videos and
   * other people's items are left out, and the videos are counted in the menu.
   */
  import './create.css';
  import { splitSelection, type CreateKind } from '$lib/frameleaf/create';
  import { createPrices } from '$lib/frameleaf/create-prices.svelte';
  import { ownedAssets, type BulkAsset } from '$lib/frameleaf/bulk-actions';
  import { onMount } from 'svelte';
  import CreateFlow from './CreateFlow.svelte';
  import CreateMenu from './CreateMenu.svelte';

  let {
    assets,
    currentUserId,
    anchor,
    onClose,
  }: { assets: BulkAsset[]; currentUserId?: string; anchor?: HTMLElement; onClose: () => void } = $props();

  const split = $derived(splitSelection(ownedAssets(assets, currentUserId)));
  let flow = $state<CreateKind | null>(null);

  onMount(() => {
    const first = split.photos[0];
    if (first) {
      void createPrices.prime(first);
    }
  });
</script>

{#if flow}
  <CreateFlow kind={flow} photos={split.photos.map((id) => ({ id, name: '' }))} {onClose} />
{:else}
  <CreateMenu
    count={split.photos.length}
    videos={split.videos}
    hub={false}
    {anchor}
    placement="above-start"
    {onClose}
    onPick={(kind) => (flow = kind)}
  />
{/if}
