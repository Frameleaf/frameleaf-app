<script lang="ts">
  import type { AlbumResponseDto } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';
  import AssetCover from '$lib/components/sharedlinks-page/covers/AssetCover.svelte';
  import NoCover from '$lib/components/sharedlinks-page/covers/NoCover.svelte';
  import { getAssetMediaUrl } from '$lib/utils';

  type AlbumCoverProps = {
    album: AlbumResponseDto;
    preload?: boolean;
    class?: string;
  };

  let { album, preload = false, class: extraClass }: AlbumCoverProps = $props();

  const coverAlt = $derived(album.albumName || $t('unnamed_album'));
  const coverSrc = $derived(album.albumThumbnailAssetId ? getAssetMediaUrl({ id: album.albumThumbnailAssetId }) : null);
</script>

{#if coverSrc}
  <AssetCover alt={coverAlt} class={extraClass} src={coverSrc} {preload} />
{:else}
  <NoCover alt={coverAlt} class={extraClass} {preload} />
{/if}
