<script lang="ts">
  /**
   * RAW development from the viewer (FL-282): the RAW develop editor (FL-420, PhotographyEditor.jsx)
   * on this one photo. Photography opens the same editor on a whole shoot.
   */
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import RawDevelopEditor from '$lib/components/frameleaf/develop/RawDevelopEditor.svelte';

  let {
    asset,
    onClose,
    onLegacy,
    onRendered,
  }: {
    asset: AssetResponseDto;
    onClose: (refresh?: boolean) => void;
    onLegacy: () => void;
    onRendered?: (id: string) => void;
  } = $props();

  let editor = $state<RawDevelopEditor>();
  /** Goes elsewhere once unsaved changes are saved or let go. */
  export const leaveThen = (go: () => void) => editor?.leaveThen(go);

  const photos = $derived([
    { id: asset.id, fileName: asset.originalFileName, rating: null, canRate: false, edited: !!asset.isEdited },
  ]);
</script>

{#key asset.id}
  <RawDevelopEditor bind:this={editor} {photos} initialId={asset.id} onBack={() => onClose()} {onRendered} {onLegacy} />
{/key}
