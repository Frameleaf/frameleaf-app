<script lang="ts">
  /**
   * FL-1838 (prototype `AlbumPageV2.jsx` `.ap2-section`): below an album's main photos, each folder shown in a section
   * of its own, headed with its name and count. The first few show here; the rest open with the folder's chip.
   */
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize, type AlbumFoldersResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiPlay } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';
  import { SvelteSet } from 'svelte/reactivity';

  interface Props {
    folders: AlbumFoldersResponseDto;
    onOpen: (assetId: string) => void;
    onShowAll: (folder: string) => void;
  }

  let { folders, onOpen, onShowAll }: Props = $props();
  /** Thumbnails not made yet */
  const missing = new SvelteSet<string>();
</script>

{#each folders.sections as section (section.name)}
  <section class="fl-album-folder-section" aria-label={section.name}>
    <h2>
      {section.name}<span class="count">{section.count.toLocaleString($locale ?? undefined)}</span>
    </h2>
    <div class="grid">
      {#each section.items as item (item.id)}
        <button
          type="button"
          class="tile"
          aria-label={item.isVideo
            ? `${$t('frameleaf_memories_open_item')}, ${$t('video')}`
            : $t('frameleaf_memories_open_item')}
          onclick={() => onOpen(item.id)}
        >
          <!-- a thumbnail not made yet leaves the tile's surface, not a broken image -->
          <img
            src={getAssetMediaUrl({ id: item.id, size: AssetMediaSize.Thumbnail })}
            alt=""
            loading="lazy"
            class:missing={missing.has(item.id)}
            onerror={() => missing.add(item.id)}
          />
          {#if item.isVideo}
            <span class="badge" aria-hidden="true"><Icon icon={mdiPlay} size="14" /></span>
          {/if}
        </button>
      {/each}
    </div>
    {#if section.count > section.items.length}
      <button type="button" class="more fl-control" onclick={() => onShowAll(section.name)}>
        {$t('frameleaf_album_folders_section_more', { values: { count: section.count - section.items.length } })}
      </button>
    {/if}
  </section>
{/each}

<style>
  /* albums-v2.css: sections 24px apart, the heading 12px above its grid, tiles 2px apart as the timeline's. */
  .fl-album-folder-section {
    padding-block: var(--fl-space-6) var(--fl-space-3);
  }
  h2 {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-3);
    font-size: var(--fl-font-headline);
    font-weight: 600;
    color: var(--fl-text);
  }
  .count {
    padding: 0 var(--fl-space-2);
    font-size: var(--fl-font-small);
    font-weight: 500;
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-radius: 999px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
    gap: var(--fl-space-half);
  }
  .tile {
    position: relative;
    aspect-ratio: 1;
    padding: 0;
    border: 0;
    background: var(--fl-raised);
    cursor: pointer;
  }
  .tile img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .tile img.missing {
    visibility: hidden;
  }
  .tile:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: -2px;
  }
  .badge {
    position: absolute;
    inset-block-start: 8px;
    inset-inline-start: 8px;
    display: inline-flex;
    padding: var(--fl-space-half) var(--fl-space-2);
    color: var(--fl-viewer-text);
    background: rgb(0 0 0 / 0.55);
    border-radius: 999px;
  }
  .more {
    margin-block-start: var(--fl-space-3);
    padding: 0;
    color: var(--fl-muted);
    background: none;
    border: 0;
    font-size: var(--fl-font-small);
    text-decoration: underline;
    cursor: pointer;
  }
</style>
