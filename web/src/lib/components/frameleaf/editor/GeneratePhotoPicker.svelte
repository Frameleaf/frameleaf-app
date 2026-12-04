<script lang="ts">
  /**
   * FL-945: pick the photo a Move in takes its subject from. Recent library photos (Timeline only, so never a
   * Locked one); the server refuses a Locked or unreadable photo again when the subject is cut out. Spacing per the
   * FL-1816 sheet: 44 px to press, 12 between tiles.
   */
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    AssetOrder,
    AssetTypeEnum,
    AssetVisibility,
    searchAssets,
    type AssetResponseDto,
  } from '@frameleaf/sdk';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    open = $bindable(false),
    exclude,
    onPick,
  }: { open?: boolean; exclude: string; onPick: (asset: AssetResponseDto) => void } = $props();

  const PHOTO_COUNT = 48;
  let photos = $state<AssetResponseDto[]>([]);
  let loading = $state(true);
  let failed = $state(false);

  onMount(async () => {
    if (sessionAccess.isElevated) {
      loading = false;
      return;
    }
    try {
      const { assets } = await searchAssets({
        metadataSearchDto: {
          type: AssetTypeEnum.Image,
          visibility: AssetVisibility.Timeline,
          order: AssetOrder.Desc,
          size: PHOTO_COUNT + 1,
        },
      });
      photos = assets.items.filter((asset) => asset.id !== exclude).slice(0, PHOTO_COUNT);
    } catch {
      photos = [];
      failed = true;
    } finally {
      loading = false;
    }
  });
</script>

<Dialog title={$t('frameleaf_generate_move_pick_title')} closeLabel={$t('close')} bind:open size="medium">
  {#if sessionAccess.isElevated}
    <p class="gp-note">{$t('frameleaf_generate_move_pick_locked')}</p>
  {:else if loading}
    <p class="gp-note" role="status">{$t('frameleaf_generate_move_pick_loading')}</p>
  {:else if failed}
    <p class="gp-note" role="alert">{$t('frameleaf_generate_move_pick_error')}</p>
  {:else if photos.length === 0}
    <p class="gp-note">{$t('frameleaf_generate_move_pick_empty')}</p>
  {:else}
    <div class="gp-grid" role="group" aria-label={$t('frameleaf_generate_move_pick_title')}>
      {#each photos as photo, index (photo.id)}
        <button
          type="button"
          aria-label={photo.originalFileName}
          data-initial-focus={index === 0 ? '' : undefined}
          onclick={() => {
            onPick(photo);
            open = false;
          }}
        >
          <img
            src={getAssetMediaUrl({ id: photo.id, size: AssetMediaSize.Thumbnail, cacheKey: photo.thumbhash })}
            alt=""
            loading="lazy"
          />
        </button>
      {/each}
    </div>
  {/if}
</Dialog>

<style>
  .gp-note {
    margin: 0;
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .gp-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
    gap: var(--fl-space-3, 12px);
    max-height: 60vh;
    overflow-y: auto;
  }
  .gp-grid button {
    aspect-ratio: 1;
    min-height: 44px;
    padding: 0;
    border: 2px solid transparent;
    border-radius: var(--fl-radius-control);
    overflow: hidden;
    background: var(--fl-raised);
    cursor: pointer;
  }
  .gp-grid button:focus-visible,
  .gp-grid button:hover {
    border-color: var(--fl-accent);
  }
  .gp-grid img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
</style>
