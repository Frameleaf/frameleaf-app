<script lang="ts">
  import type { AlbumResponseDto } from '@frameleaf/sdk';
  import { IconButton } from '@frameleaf/ui';
  import { mdiDotsVertical } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import AlbumCover from '$lib/components/album-page/AlbumCover.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getContextMenuPositionFromEvent, type ContextMenuPosition } from '$lib/utils/context-menu';
  import { getShortDateRange } from '$lib/utils/date-time';

  type AlbumCardProps = {
    album: AlbumResponseDto;
    showOwner?: boolean;
    showDateRange?: boolean;
    showItemCount?: boolean;
    preload?: boolean;
    onShowContextMenu?: ((position: ContextMenuPosition) => unknown) | undefined;
  };

  let {
    album,
    showOwner = false,
    showDateRange = false,
    showItemCount = false,
    preload = false,
    onShowContextMenu,
  }: AlbumCardProps = $props();

  const dateRangeLabel = $derived(
    showDateRange && album.startDate && album.endDate ? getShortDateRange(album.startDate, album.endDate) : null,
  );

  const ownershipLabel = $derived.by(() => {
    if (showOwner) {
      const primaryUser = album.albumUsers[0]?.user;
      if (!primaryUser) {
        return null;
      }
      return primaryUser.id === authManager.user.id
        ? $t('owned')
        : $t('shared_by_user', { values: { user: primaryUser.name } });
    }
    return album.shared ? $t('shared') : null;
  });

  const handleContextButtonClick = (event: MouseEvent) => {
    event.stopPropagation();
    event.preventDefault();
    onShowContextMenu?.(getContextMenuPositionFromEvent(event));
  };
</script>

<div
  class="group relative rounded-2xl border border-transparent p-5 hover:border-gray-200 hover:bg-gray-100 dark:hover:border-gray-800 dark:hover:bg-gray-900"
  data-testid="album-card"
>
  {#if onShowContextMenu}
    <div
      id="icon-{album.id}"
      class="absolute inset-e-6 top-6 opacity-0 group-hover:opacity-100 focus-within:opacity-100"
      data-testid="context-button-parent"
    >
      <IconButton
        color="secondary"
        aria-label={$t('show_album_options')}
        icon={mdiDotsVertical}
        shape="round"
        variant="filled"
        size="medium"
        class="icon-white-drop-shadow"
        onclick={handleContextButtonClick}
      />
    </div>
  {/if}

  <AlbumCover {album} {preload} class="transition-all duration-300 hover:shadow-lg" />

  <div class="mt-4">
    <p
      class="line-clamp-2 w-full text-lg/6 font-semibold wrap-break-word text-black group-hover:text-primary dark:text-white"
      data-testid="album-name"
      title={album.albumName}
    >
      {album.albumName}
    </p>

    {#if dateRangeLabel}
      <p class="flex text-sm capitalize dark:text-dark">
        {dateRangeLabel}
      </p>
    {/if}

    <span class="flex gap-2 text-sm dark:text-dark" data-testid="album-details">
      {#if showItemCount}
        <p>{$t('items_count', { values: { count: album.assetCount } })}</p>
      {/if}

      {#if showItemCount && ownershipLabel}
        <p>•</p>
      {/if}

      {#if ownershipLabel}
        <p>{ownershipLabel}</p>
      {/if}
    </span>
  </div>
</div>
