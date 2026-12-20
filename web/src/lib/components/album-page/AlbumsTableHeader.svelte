<script lang="ts">
  import { t, type Translations } from 'svelte-i18n';
  import { AlbumSortBy, albumViewSettings, SortOrder } from '$lib/stores/preferences.store';
  import type { AlbumSortOptionMetadata } from '$lib/utils/album-utils';

  type AlbumsTableHeaderProps = {
    option: AlbumSortOptionMetadata;
  };

  const SORT_HEADER_KEYS: Record<AlbumSortBy, Translations> = {
    [AlbumSortBy.Title]: 'sort_title',
    [AlbumSortBy.ItemCount]: 'sort_items',
    [AlbumSortBy.DateModified]: 'sort_modified',
    [AlbumSortBy.DateCreated]: 'sort_created',
    [AlbumSortBy.MostRecentPhoto]: 'sort_recent',
    [AlbumSortBy.OldestPhoto]: 'sort_oldest',
  };

  let { option }: AlbumsTableHeaderProps = $props();

  const isActiveColumn = $derived($albumViewSettings.sortBy === option.id);
  const directionGlyph = $derived($albumViewSettings.sortOrder === SortOrder.Desc ? '↓' : '↑');

  const toggleSort = () => {
    albumViewSettings.update((current) => {
      const nextOrder =
        current.sortBy === option.id
          ? current.sortOrder === SortOrder.Asc
            ? SortOrder.Desc
            : SortOrder.Asc
          : option.defaultOrder;

      return {
        ...current,
        sortBy: option.id,
        sortOrder: nextOrder,
      };
    });
  };
</script>

<th class="text-sm font-medium {option.columnStyle}">
  <button type="button" class="rounded-lg p-2 hover:bg-primary/20 dark:hover:bg-primary/30" onclick={toggleSort}>
    {#if isActiveColumn}
      {directionGlyph}
    {/if}
    {$t(SORT_HEADER_KEYS[option.id])}
  </button>
</th>
