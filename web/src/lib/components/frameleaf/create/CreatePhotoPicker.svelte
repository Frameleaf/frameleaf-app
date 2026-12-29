<script lang="ts">
  /**
   * FL-1082: choose the photo to animate or restyle (prototype `PhotoPicker`). The search field has the cursor when
   * it opens (FL-1823); it finds photos by file name. Recent Timeline photos only, so never a Locked one or a video.
   */
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import type { CreateKind } from '$lib/frameleaf/create';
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
  import { Icon } from '@frameleaf/ui';
  import { mdiMagnify } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  let {
    kind,
    open = $bindable(true),
    onPick,
    onClosed,
  }: {
    kind: CreateKind;
    open?: boolean;
    onPick: (asset: AssetResponseDto) => void;
    onClosed?: () => void;
  } = $props();

  const PHOTO_COUNT = 48;
  let query = $state('');
  let photos = $state<AssetResponseDto[]>([]);
  let loading = $state(true);
  let failed = $state(false);
  let turn = 0;

  const load = async (name: string) => {
    const mine = ++turn;
    loading = true;
    failed = false;
    try {
      const { assets } = await searchAssets({
        metadataSearchDto: {
          type: AssetTypeEnum.Image,
          visibility: AssetVisibility.Timeline,
          order: AssetOrder.Desc,
          size: PHOTO_COUNT,
          ...(name && { originalFileName: name }),
        },
      });
      if (mine === turn) {
        photos = assets.items;
      }
    } catch {
      if (mine === turn) {
        photos = [];
        failed = true;
      }
    } finally {
      if (mine === turn) {
        loading = false;
      }
    }
  };

  $effect(() => {
    const name = query.trim();
    if (sessionAccess.isElevated) {
      loading = false;
      return;
    }
    const timer = setTimeout(() => void load(name), name ? 250 : 0);
    return () => clearTimeout(timer);
  });

  const title = $derived(
    $t(kind === 'animate' ? 'frameleaf_create_pick_title_animate' : 'frameleaf_create_pick_title_restyle'),
  );
</script>

<Dialog {title} closeLabel={$t('close')} bind:open size="wide" {onClosed}>
  <div class="crt-picker">
    <label class="crt-search">
      <Icon icon={mdiMagnify} size="18" aria-hidden />
      <input
        type="search"
        data-initial-focus
        bind:value={query}
        placeholder={$t('frameleaf_create_pick_search')}
        aria-label={$t('frameleaf_create_pick_search')}
      />
    </label>
    {#if sessionAccess.isElevated}
      <p class="crt-help">{$t('frameleaf_create_pick_locked')}</p>
    {:else if failed}
      <p class="crt-help" role="alert">{$t('frameleaf_create_pick_error')}</p>
    {:else if !loading && photos.length === 0}
      <p class="crt-help">
        {query.trim()
          ? $t('frameleaf_create_pick_none_match', { values: { query: query.trim() } })
          : $t('frameleaf_create_pick_empty')}
      </p>
    {:else}
      <ul class="crt-picker-grid" aria-busy={loading}>
        {#each photos as photo (photo.id)}
          <li>
            <button
              type="button"
              onclick={() => {
                open = false;
                onPick(photo);
              }}
            >
              <img
                src={getAssetMediaUrl({ id: photo.id, size: AssetMediaSize.Thumbnail, cacheKey: photo.thumbhash })}
                alt=""
                loading="lazy"
              />
              <span>{photo.originalFileName.replace(/\.[^.]+$/, '')}</span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</Dialog>
