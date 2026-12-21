<script lang="ts">
  import type { AlbumResponseDto } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  type AlbumListItemDetailsProps = {
    album: AlbumResponseDto;
  };

  const { album }: AlbumListItemDetailsProps = $props();

  const countText = $derived($t('items_count', { values: { count: album.assetCount } }));
</script>

<span>{countText}</span>
{#if album.shared}
  <span>• {$t('shared')}</span>
{/if}
