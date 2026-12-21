<script lang="ts">
  import type { AlbumResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import AlbumsTableHeader from '$lib/components/album-page/AlbumsTableHeader.svelte';
  import AlbumsTableRow from '$lib/components/album-page/AlbumsTableRow.svelte';
  import { motionSlide } from '$lib/frameleaf/motion';
  import { AlbumGroupBy, albumViewSettings } from '$lib/stores/preferences.store';
  import {
    isAlbumGroupCollapsed,
    sortOptionsMetadata,
    toggleAlbumGroupCollapsing,
    type AlbumGroup,
  } from '$lib/utils/album-utils';
  import type { ContextMenuPosition } from '$lib/utils/context-menu';

  type AlbumsTableProps = {
    groupedAlbums: AlbumGroup[];
    albumGroupOption?: string;
    onShowContextMenu?: ((position: ContextMenuPosition, album: AlbumResponseDto) => unknown) | undefined;
  };

  let { groupedAlbums, albumGroupOption = AlbumGroupBy.None, onShowContextMenu }: AlbumsTableProps = $props();

  const isFlat = $derived(albumGroupOption === AlbumGroupBy.None);
</script>

<table class="mt-2 w-full text-start">
  <thead class="mb-4 flex h-12 w-full rounded-md border bg-gray-50 text-primary dark:border-gray-800 dark:bg-gray-800">
    <tr class="flex w-full place-items-center p-2 md:p-5">
      {#each sortOptionsMetadata as option (option.id)}
        <AlbumsTableHeader {option} />
      {/each}
    </tr>
  </thead>

  {#if isFlat}
    <tbody class="block w-full overflow-y-auto rounded-md border dark:border-gray-800 dark:text-dark">
      {#each groupedAlbums[0]?.albums ?? [] as album (album.id)}
        <AlbumsTableRow {album} {onShowContextMenu} />
      {/each}
    </tbody>
  {:else}
    {#each groupedAlbums as group (group.id)}
      {@const collapsed = isAlbumGroupCollapsed($albumViewSettings, group.id)}
      <tbody class="mt-4 block w-full overflow-y-auto rounded-md border dark:border-gray-800 dark:text-dark">
        <tr
          class="flex w-full place-items-center p-2 md:py-3 md:ps-5 md:pe-5"
          aria-expanded={!collapsed}
          onclick={() => toggleAlbumGroupCollapsing(group.id)}
        >
          <td class="text-md -mb-1 text-start">
            <Icon
              icon={mdiChevronRight}
              size="20"
              class="-mt-2 inline-block transition-all duration-250 {collapsed ? 'rotate-0' : 'rotate-90'}"
            />
            <span class="text-2xl font-bold">{group.name}</span>
            <span class="ms-1.5">
              ({$t('albums_count', { values: { count: group.albums.length } })})
            </span>
          </td>
        </tr>
      </tbody>

      {#if !collapsed}
        <tbody
          class="mt-4 block w-full overflow-y-auto rounded-md border dark:border-gray-800 dark:text-dark"
          transition:motionSlide={{ duration: 300 }}
        >
          {#each group.albums as album (album.id)}
            <AlbumsTableRow {album} {onShowContextMenu} />
          {/each}
        </tbody>
      {/if}
    {/each}
  {/if}
</table>
