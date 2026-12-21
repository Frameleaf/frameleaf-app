<script lang="ts">
  import { AssetMediaSize, AssetVisibility, type UserResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiArchiveArrowDownOutline,
    mdiCameraBurst,
    mdiCheckCircle,
    mdiFileGifBox,
    mdiHeart,
    mdiMagnifyPlusOutline,
    mdiMotionPauseOutline,
    mdiMotionPlayOutline,
    mdiRotate360,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import type { ClassValue } from 'svelte/elements';
  import { longPress } from '$lib/actions/long-press';
  import Thumbhash from '$lib/components/Thumbhash.svelte';
  import { ProjectionType } from '$lib/constants';
  import { motionFade } from '$lib/frameleaf/motion';
  import { cantShowPhoto, isGettingReady, thumbnailFailures } from '$lib/frameleaf/thumbnail-state.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import { locale, playVideoThumbnailOnHover } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl, getAssetPlaybackUrl } from '$lib/utils';
  import { moveFocus } from '$lib/utils/focus-util';
  import { currentUrlReplaceAssetId } from '$lib/utils/navigation';
  import { getAltText } from '$lib/utils/thumbnail-util';
  import ImageThumbnail from './ImageThumbnail.svelte';
  import VideoThumbnail from './VideoThumbnail.svelte';

  type ThumbnailProps = {
    asset: TimelineAsset;
    groupIndex?: number;
    thumbnailSize?: number;
    thumbnailWidth?: number;
    thumbnailHeight?: number;
    selected?: boolean;
    selectionCandidate?: boolean;
    disabled?: boolean;
    disableLinkMouseOver?: boolean;
    readonly?: boolean;
    showArchiveIcon?: boolean;
    showStackedIcon?: boolean;
    imageClass?: ClassValue;
    brokenAssetClass?: ClassValue;
    albumUsers?: UserResponseDto[];
    onClick?: (asset: TimelineAsset) => void;
    onPreview?: (asset: TimelineAsset) => void;
    onSelect?: (asset: TimelineAsset) => void;
    onMouseEvent?: (event: { isMouseOver: boolean; selectedGroupIndex: number }) => void;
  };

  const DEFAULT_TILE_DIMENSION = 235;

  let {
    asset = $bindable(),
    groupIndex = 0,
    thumbnailSize = undefined,
    thumbnailWidth = undefined,
    thumbnailHeight = undefined,
    selected = false,
    selectionCandidate = false,
    disabled = false,
    disableLinkMouseOver = false,
    readonly = false,
    showArchiveIcon = false,
    showStackedIcon = true,
    albumUsers = [],
    onClick = undefined,
    onPreview = undefined,
    onSelect = undefined,
    onMouseEvent = undefined,
    imageClass = '',
    brokenAssetClass = '',
  }: ThumbnailProps = $props();

  let containerEl = $state<HTMLElement>();
  let isHovered = $state(false);
  let hasCompleted = $state(false);
  let hasError = $state(false);
  let omitFade = $state(false);

  const isCoarsePointer = $derived(mediaQueryManager.pointerCoarse);
  const tileWidth = $derived(thumbnailSize || thumbnailWidth || DEFAULT_TILE_DIMENSION);
  const tileHeight = $derived(thumbnailSize || thumbnailHeight || DEFAULT_TILE_DIMENSION);
  const ownerUser = $derived(albumUsers?.find((candidate) => candidate.id === asset.ownerId) ?? null);
  const altDescription = $derived($getAltText(asset));

  const tileBackground = $derived.by(() => {
    if (hasCompleted && !selected) {
      return 'bg-transparent';
    }
    return disabled ? 'bg-gray-300' : 'bg-neutral-200 dark:bg-neutral-700';
  });

  const triggerSelect = (event?: MouseEvent) => {
    event?.stopPropagation();
    event?.preventDefault();
    if (!disabled) {
      onSelect?.($state.snapshot(asset));
    }
  };

  const activateTile = () => {
    if (selected) {
      triggerSelect();
      return;
    }
    onClick?.($state.snapshot(asset));
  };

  const handleTileClick = (event: MouseEvent) => {
    if (event.ctrlKey || event.metaKey) {
      window.open(currentUrlReplaceAssetId(asset.id), '_blank');
      return;
    }
    event.stopPropagation();
    event.preventDefault();
    activateTile();
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      activateTile();
    } else if (event.key === 'x') {
      onSelect?.(asset);
    }

    if (document.activeElement === containerEl && event.key === 'Escape') {
      moveFocus((candidate) => candidate.dataset.thumbnailFocusContainer === undefined, 'next');
    }
  };

  const handlePointerEnter = () => {
    if (isCoarsePointer) {
      return;
    }
    isHovered = true;
    onMouseEvent?.({ isMouseOver: true, selectedGroupIndex: groupIndex });
  };

  const handlePointerLeave = () => {
    isHovered = false;
    onMouseEvent?.({ isMouseOver: false, selectedGroupIndex: groupIndex });
  };

  const handleThumbnailComplete = (errored: boolean) => {
    const bounds = containerEl?.getBoundingClientRect();
    omitFade = !bounds || bounds.bottom < 0 || bounds.top > window.innerHeight;
    hasCompleted = true;
    hasError = errored;
    if (errored && !asset.thumbhash) {
      thumbnailFailures.check();
    }
  };

  const handlePreviewClick = (event: MouseEvent) => {
    event.stopPropagation();
    event.preventDefault();
    onPreview?.($state.snapshot(asset));
  };
</script>

<div
  bind:this={containerEl}
  class={[
    'group flex overflow-hidden focus-visible:outline-none',
    tileBackground,
    { 'rounded-xl': selected },
    disabled ? 'cursor-not-allowed' : 'cursor-pointer',
  ]}
  style:width="{tileWidth}px"
  style:height="{tileHeight}px"
  data-asset={asset.id}
  data-thumbnail-focus-container
  data-selected={selected ? true : undefined}
  data-readonly={readonly ? true : undefined}
  data-disabled={disabled ? true : undefined}
  tabindex={0}
  role="link"
  use:longPress={{ onLongPress: () => onSelect?.($state.snapshot(asset)) }}
  onmouseenter={handlePointerEnter}
  onmouseleave={handlePointerLeave}
  onkeydown={handleKeyDown}
  onclick={handleTileClick}
>
  <div class="group absolute inset-y-0" style:width="inherit" style:height="inherit">
    <div class={['absolute size-full bg-transparent transition-transform select-none', { 'scale-[0.85]': selected }]}>
      <ImageThumbnail
        class={['absolute group-focus-visible:rounded-lg', imageClass]}
        brokenAssetClass={['absolute z-1 group-focus-visible:rounded-lg', brokenAssetClass]}
        url={getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Thumbnail, cacheKey: asset.thumbhash })}
        altText={altDescription}
        widthStyle="{tileWidth}px"
        heightStyle="{tileHeight}px"
        curve={selected}
        pending={isGettingReady(asset)}
        brokenLabel={!asset.thumbhash && cantShowPhoto(asset) ? $t('frameleaf_thumbnail_cant_show') : undefined}
        onComplete={handleThumbnailComplete}
      />

      {#if asset.isVideo}
        <div class="pointer-events-none absolute size-full group-focus-visible:rounded-lg">
          <VideoThumbnail
            class="group-focus-visible:rounded-lg"
            url={getAssetPlaybackUrl({ id: asset.id, cacheKey: asset.thumbhash })}
            enablePlayback={isHovered && $playVideoThumbnailOnHover}
            curve={selected}
            durationInSeconds={asset.duration ? asset.duration / 1000 : 0}
            playbackOnIconHover={!$playVideoThumbnailOnHover}
          />
        </div>
      {:else if asset.isImage && asset.livePhotoVideoId}
        <div class="pointer-events-none absolute size-full group-focus-visible:rounded-lg">
          <VideoThumbnail
            class="group-focus-visible:rounded-lg"
            url={getAssetPlaybackUrl({ id: asset.livePhotoVideoId, cacheKey: asset.thumbhash })}
            enablePlayback={isHovered && $playVideoThumbnailOnHover}
            pauseIcon={mdiMotionPauseOutline}
            playIcon={mdiMotionPlayOutline}
            showTime={false}
            curve={selected}
            playbackOnIconHover={!$playVideoThumbnailOnHover}
          />
        </div>
      {:else if asset.isImage && asset.duration && isHovered}
        <div class="pointer-events-none absolute size-full">
          <ImageThumbnail
            class={imageClass}
            {brokenAssetClass}
            url={getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Original, cacheKey: asset.thumbhash })}
            altText={altDescription}
            widthStyle="{tileWidth}px"
            heightStyle="{tileHeight}px"
            curve={selected}
          />
        </div>
      {/if}

      {#if (!hasCompleted || hasError) && asset.thumbhash}
        <Thumbhash
          base64ThumbHash={asset.thumbhash}
          data-testid="thumbhash"
          class={[
            'absolute top-0 object-cover group-focus-visible:rounded-lg',
            { 'rounded-xl': selected, hidden: omitFade },
          ]}
          style="width: {tileWidth}px; height: {tileHeight}px"
          draggable="false"
          fadeOut
        />
      {/if}

      <div class="absolute inset-0 z-2">
        {#if !isCoarsePointer && !disabled && !asset.isVideo}
          <div
            class={[
              'absolute size-full bg-linear-to-b from-black/25 via-[transparent_25%] opacity-0 transition-opacity group-hover:opacity-100',
              { 'rounded-xl group-focus-visible:rounded-lg': selected },
            ]}
          ></div>
        {/if}

        {#if !authManager.isSharedLink && asset.isFavorite}
          <div class="absolute inset-s-2 bottom-2 z-2">
            <Icon data-icon-favorite icon={mdiHeart} size="24" class="text-white" />
          </div>
        {/if}

        {#if ownerUser}
          <div class="absolute inset-e-2 bottom-1 z-2 max-w-[50%]">
            <p class="text-white-shadow max-w-full truncate p-1 text-xs font-medium text-white">
              {ownerUser.name}
            </p>
          </div>
        {/if}

        {#if !authManager.isSharedLink && showArchiveIcon && asset.visibility === AssetVisibility.Archive}
          <div class={['absolute inset-s-2 z-2', asset.isFavorite ? 'bottom-10' : 'bottom-2']}>
            <Icon data-icon-archive icon={mdiArchiveArrowDownOutline} size="24" class="text-white" />
          </div>
        {/if}

        {#if asset.isImage && asset.projectionType === ProjectionType.EQUIRECTANGULAR}
          <div class="absolute inset-e-0 top-0 z-2 flex place-items-center gap-1 text-xs font-medium text-white">
            <span class="pe-2 pt-2">
              <Icon icon={mdiRotate360} size="24" />
            </span>
          </div>
        {/if}

        {#if asset.isImage && asset.duration}
          <div class="absolute inset-e-0 top-0 z-2 flex place-items-center gap-1 text-xs font-medium text-white">
            <span class="pe-2 pt-2">
              <Icon icon={isHovered ? mdiMotionPauseOutline : mdiFileGifBox} size="24" />
            </span>
          </div>
        {/if}

        {#if asset.stack && showStackedIcon}
          <div
            class={[
              'absolute z-2 flex place-items-center gap-1 pe-2 pt-2 text-xs font-medium text-white',
              asset.isImage && !asset.livePhotoVideoId ? 'inset-e-0 top-0' : 'inset-e-1 top-7',
            ]}
          >
            <p>{asset.stack.assetCount.toLocaleString($locale)}</p>
            <Icon icon={mdiCameraBurst} size="24" />
          </div>
        {/if}
      </div>

      {#if !isCoarsePointer && isHovered && !disableLinkMouseOver}
        <a
          class="absolute inset-y-0 z-2 w-full"
          style:cursor="unset"
          href={currentUrlReplaceAssetId(asset.id)}
          onclick={(event) => event.preventDefault()}
          tabindex={-1}
          aria-label={$t('frameleaf_thumbnail_open', { values: { name: asset.originalFileName } })}
        ></a>
      {/if}
    </div>

    {#if selectionCandidate}
      <div
        class={['absolute top-0 z-2 size-full bg-primary opacity-40', { 'rounded-xl': selected }]}
        in:motionFade={{ duration: 100 }}
        out:motionFade={{ duration: 100 }}
      ></div>
    {/if}

    {#if !readonly && (isHovered || selected || selectionCandidate)}
      <button
        type="button"
        class={['absolute z-2 p-2 focus:outline-none', { 'cursor-not-allowed': disabled }]}
        role="checkbox"
        tabindex={-1}
        aria-checked={selected}
        {disabled}
        onclick={triggerSelect}
      >
        {#if disabled}
          <Icon data-icon-select icon={mdiCheckCircle} size="24" class="text-zinc-800" />
        {:else if selected}
          <div class="rounded-full bg-[#D9DCEF] dark:bg-[#232932]">
            <Icon data-icon-select icon={mdiCheckCircle} size="24" class="text-primary" />
          </div>
        {:else}
          <Icon data-icon-select icon={mdiCheckCircle} size="24" class="text-white/80 hover:text-white" />
        {/if}
      </button>
    {/if}

    {#if isHovered && onPreview}
      <button
        type="button"
        class="absolute inset-e-1 bottom-1 z-2 rounded-full bg-black/25 p-1.5 transition-colors hover:bg-black/50 focus:outline-none"
        in:motionFade={{ duration: 100 }}
        tabindex={-1}
        aria-label={$t('frameleaf_thumbnail_preview', { values: { name: asset.originalFileName } })}
        onclick={handlePreviewClick}
      >
        <Icon icon={mdiMagnifyPlusOutline} size="20" class="text-white" />
      </button>
    {/if}

    <div
      class={[
        'pointer-events-none absolute z-1 size-full outline-primary group-focus-visible:outline-4 group-focus-visible:-outline-offset-4',
        { 'rounded-xl': selected },
      ]}
      data-outline
    ></div>
  </div>
</div>
