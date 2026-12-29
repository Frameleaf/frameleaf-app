<script lang="ts">
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import { setContext, type ComponentProps } from 'svelte';
  import DetailPanel from '$lib/components/asset-viewer/DetailPanel.svelte';
  import { WORK_PANEL } from '$lib/components/asset-viewer/DetailPanelFold.svelte';
  import WorkNote from '$lib/components/frameleaf/look2/WorkNote.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { faceManager } from '$lib/stores/face.svelte';

  /**
   * The viewer's Info panel beside the grid, in the Library's Work layout (FL-2490). One panel, so neither
   * place can show less than the other. It reads the item's faces, which the viewer does for itself, and
   * remembers its own folds.
   */
  let props: { asset: AssetResponseDto } & Pick<
    ComponentProps<typeof DetailPanel>,
    'part' | 'lead' | 'onAssetUpdate' | 'onAddPerson'
  > = $props();

  setContext(WORK_PANEL, true);

  const id = $derived(props.asset.id);
  const isOwner = $derived(
    authManager.authenticated && !authManager.isSharedLink && props.asset.ownerId === authManager.user.id,
  );
  $effect(() => {
    faceManager.clear();
    void faceManager.getAssetFaces(id);
  });
</script>

<div class="fl2-work-info">
  <DetailPanel {...props} />
  {#if props.part === 'all' && isOwner && look.isAdvanced}
    {#key id}
      <WorkNote assetId={id} />
    {/key}
  {/if}
</div>
