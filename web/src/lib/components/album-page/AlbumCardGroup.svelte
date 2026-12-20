<script lang="ts">
  import type { AlbumResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import AlbumCard from '$lib/components/album-page/AlbumCard.svelte';
  import { motionFlip, motionSlide } from '$lib/frameleaf/motion';
  import { Route } from '$lib/route';
  import { albumViewSettings } from '$lib/stores/preferences.store';
  import { getAlbumDragData, isAlbumDrag, setAlbumDragData } from '$lib/utils/album-drag';
  import { isAlbumGroupCollapsed, toggleAlbumGroupCollapsing, type AlbumGroup } from '$lib/utils/album-utils';
  import type { ContextMenuPosition } from '$lib/utils/context-menu';

  type AlbumCardGroupProps = {
    albums: AlbumResponseDto[];
    group?: AlbumGroup | undefined;
    showOwner?: boolean;
    showDateRange?: boolean;
    showItemCount?: boolean;
    getAlbumHref?: (album: AlbumResponseDto) => string;
    onShowContextMenu?: ((position: ContextMenuPosition, album: AlbumResponseDto) => unknown) | undefined;
    /** Enables drag-and-drop album nesting when provided; pair with `canAcceptDrop` to reject cycles. */
    onAlbumDrop?: (draggedId: string, targetAlbum: AlbumResponseDto) => void;
    canAcceptDrop?: (draggedId: string, targetAlbum: AlbumResponseDto) => boolean;
    /** Bindable active drag identifier shared with sibling drop targets for cycle checks. */
    draggedId?: string | null;
  };

  const PRELOAD_THRESHOLD = 20;

  let {
    albums,
    group = undefined,
    showOwner = false,
    showDateRange = false,
    showItemCount = false,
    getAlbumHref = Route.viewAlbum,
    onShowContextMenu = undefined,
    onAlbumDrop = undefined,
    canAcceptDrop = undefined,
    draggedId = $bindable(null),
  }: AlbumCardGroupProps = $props();

  let dropTargetId = $state<string | null>(null);

  const canDrag = $derived(onAlbumDrop !== undefined);
  const collapsed = $derived(Boolean(group && isAlbumGroupCollapsed($albumViewSettings, group.id)));
  const chevronClass = $derived(collapsed ? 'rotate-0' : 'rotate-90');

  const openContextMenu = (position: ContextMenuPosition, album: AlbumResponseDto) => {
    onShowContextMenu?.(position, album);
  };

  const onCardContextMenu = (event: MouseEvent, album: AlbumResponseDto) => {
    if (!onShowContextMenu) {
      return;
    }
    event.preventDefault();
    openContextMenu({ x: event.x, y: event.y }, album);
  };

  const onDragStart = (event: DragEvent, album: AlbumResponseDto) => {
    if (!canDrag) {
      return;
    }
    draggedId = album.id;
    setAlbumDragData(event, album.id);
  };

  const onDragOver = (event: DragEvent, album: AlbumResponseDto) => {
    if (!canDrag || !isAlbumDrag(event)) {
      return;
    }
    if (canAcceptDrop && draggedId && !canAcceptDrop(draggedId, album)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    dropTargetId = album.id;
  };

  const onDragLeave = (album: AlbumResponseDto) => {
    if (dropTargetId === album.id) {
      dropTargetId = null;
    }
  };

  const onDrop = (event: DragEvent, album: AlbumResponseDto) => {
    if (!canDrag) {
      return;
    }
    event.preventDefault();
    const sourceId = getAlbumDragData(event);
    dropTargetId = null;
    draggedId = null;
    if (sourceId && sourceId !== album.id) {
      onAlbumDrop?.(sourceId, album);
    }
  };

  const onDragEnd = () => {
    draggedId = null;
    dropTargetId = null;
  };
</script>

{#if group}
  <div class="grid">
    <button
      type="button"
      class="mt-2 w-full cursor-pointer rounded-md py-2 pe-2 text-start transition-colors hover:bg-subtle hover:text-primary dark:text-dark dark:hover:bg-gray-800"
      aria-expanded={!collapsed}
      onclick={() => toggleAlbumGroupCollapsing(group.id)}
    >
      <Icon icon={mdiChevronRight} size="24" class="-mt-2.5 inline-block transition-all duration-250 {chevronClass}" />
      <span class="text-3xl font-bold text-black dark:text-white">{group.name}</span>
      <span class="ms-1.5">({$t('albums_count', { values: { count: albums.length } })})</span>
    </button>
    <hr class="dark:border-gray-800" />
  </div>
{/if}

<div class="mt-4">
  {#if !collapsed}
    <div class="grid grid-auto-fill-56 gap-y-4" transition:motionSlide={{ duration: 300 }}>
      {#each albums as album, index (album.id)}
        <a
          href={getAlbumHref(album)}
          class={[
            'h-fit rounded-2xl outline-2 outline-transparent transition-[outline-color]',
            dropTargetId === album.id && 'outline-primary',
          ]}
          animate:motionFlip={{ duration: 400 }}
          draggable={canDrag}
          oncontextmenu={(event) => onCardContextMenu(event, album)}
          ondragstart={(event) => onDragStart(event, album)}
          ondragend={onDragEnd}
          ondragover={(event) => onDragOver(event, album)}
          ondragleave={() => onDragLeave(album)}
          ondrop={(event) => onDrop(event, album)}
        >
          <AlbumCard
            {album}
            {showOwner}
            {showDateRange}
            {showItemCount}
            preload={index < PRELOAD_THRESHOLD}
            onShowContextMenu={onShowContextMenu ? (position) => openContextMenu(position, album) : undefined}
          />
        </a>
      {/each}
    </div>
  {/if}
</div>
