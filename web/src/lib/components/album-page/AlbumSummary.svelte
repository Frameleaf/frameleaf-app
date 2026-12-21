<script lang="ts">
  import type { AlbumResponseDto } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';
  import { getAlbumDateRange } from '$lib/utils/date-time';

  type AlbumSummaryProps = {
    album: AlbumResponseDto;
  };

  let { album }: AlbumSummaryProps = $props();

  // Omit the range cleanly if startDate is absent or unparseable.
  const dateRange = $derived(
    album.startDate ? getAlbumDateRange(album.startDate, album.endDate ?? album.startDate) : '',
  );
</script>

<span class="my-2 flex gap-2 text-sm font-medium text-gray-500" data-testid="album-details">
  {#if dateRange}
    <span>{dateRange}</span>
    <span>•</span>
  {/if}
  <span>{$t('items_count', { values: { count: album.assetCount } })}</span>
</span>
