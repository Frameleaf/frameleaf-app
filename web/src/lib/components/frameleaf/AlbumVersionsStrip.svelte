<script lang="ts">
  /**
   * FL-1838: in the viewer of an album made from a folder, the other versions of the open photo (its RAW, its
   * original, its edits) as a row of thumbnails named by folder. The album shows one of them in front; the rest are
   * reachable here.
   */
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize, getAlbumVersions, type AlbumVersionDto } from '@frameleaf/sdk';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    albumId: string;
    assetId: string;
    onPick: (assetId: string) => void;
  }

  let { albumId, assetId, onPick }: Props = $props();

  let versions = $state<AlbumVersionDto[]>([]);
  /** The group the row shows: stepping between its versions keeps it, so it never flickers away. */
  const inGroup = (id: string) => versions.some((version) => version.id === id);

  $effect(() => {
    const id = assetId;
    // the row it shows is read, not watched: only opening another photo reads the versions again
    if (untrack(() => inGroup(id))) {
      return;
    }
    const current = authManager.captureSession();
    const controller = new AbortController();
    untrack(() => (versions = []));
    getAlbumVersions({ id: albumId, assetId: id }, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted && current() && assetId === id) {
          versions = result.versions;
        }
      })
      // a shortcut only: without it the viewer still shows the photo in front
      .catch(() => {});
    return () => controller.abort();
  });
</script>

{#if versions.length > 1}
  <div class="fl-album-versions" role="group" aria-label={$t('frameleaf_album_folders_versions')}>
    <span class="label">{$t('frameleaf_album_folders_versions')}</span>
    {#each versions as version (version.id)}
      <button
        type="button"
        class="version"
        aria-current={version.id === assetId ? 'true' : undefined}
        title={version.originalFileName}
        onclick={() => onPick(version.id)}
      >
        <img src={getAssetMediaUrl({ id: version.id, size: AssetMediaSize.Thumbnail })} alt="" />
        <span>{version.folder || version.originalFileName}</span>
      </button>
    {/each}
  </div>
{/if}

<style>
  .fl-album-versions {
    position: fixed;
    inset-block-start: 72px;
    inset-inline-start: 50%;
    z-index: 1001;
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    /* Stays inside a phone's width; more versions than fit scroll sideways. */
    max-width: calc(100vw - 2 * var(--fl-space-4));
    padding: var(--fl-space-2) var(--fl-space-3);
    overflow-x: auto;
    color: var(--fl-viewer-text);
    background: rgb(0 0 0 / 0.7);
    border-radius: var(--fl-radius);
    transform: translateX(-50%);
    /* many versions or long names stay on screen: the row scrolls, a name is cut with an ellipsis */
    max-width: calc(100vw - 32px);
    overflow-x: auto;
  }
  .version span {
    max-width: 96px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .label {
    flex: none;
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .version {
    display: flex;
    flex: none;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-1);
    color: inherit;
    background: none;
    border: 2px solid transparent;
    border-radius: var(--fl-radius-sm);
    font-size: var(--fl-font-small);
    cursor: pointer;
  }
  .version span {
    max-width: 96px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .version[aria-current='true'] {
    border-color: var(--fl-accent);
  }
  .version img {
    width: 48px;
    height: 48px;
    object-fit: cover;
    border-radius: var(--fl-radius-xs);
  }
</style>
