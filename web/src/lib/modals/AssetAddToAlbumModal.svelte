<script lang="ts">
  import BulkAlbumDialog from '$lib/components/frameleaf/BulkAlbumDialog.svelte';
  import { addAssetsToAlbums } from '$lib/services/album.service';

  interface Props {
    assetIds: string[];
    onClose: () => void;
  }

  let { assetIds, onClose }: Props = $props();

  let open = $state(true);

  const handleSubmit = ({ albumId, albumIds }: { albumId?: string; albumIds?: string[] }) => {
    const targetIds = albumIds ?? (albumId ? [albumId] : []);
    return addAssetsToAlbums(targetIds, assetIds, { notify: true });
  };
</script>

<BulkAlbumDialog count={assetIds.length} bind:open onSubmit={handleSubmit} onClosed={onClose} />
