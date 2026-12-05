<script lang="ts">
  /**
   * FL-786: Favorites' "Shared with you" (prototype `SharingPhase2.jsx` Favorites): the person's own hearts on items
   * someone else owns, grouped by the shared space or album they see each through. Only they see these hearts, and an
   * item leaves when they leave the space or the album stops being shared with them.
   *
   * Each tile opens the item where it lives (the space's or the album's own viewer), where the heart can be cleared.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize, getSharedFavorites, type SharedFavoritesResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiHeart, mdiHomeHeart, mdiImageAlbum } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    /** How many items are listed, once loaded; undefined while loading or after a failure. */
    onTotal?: (total: number | undefined) => void;
  };

  let { onTotal }: Props = $props();

  let shared = $state<SharedFavoritesResponseDto>();
  let failed = $state(false);
  let attempt = $state(0);

  $effect(() => {
    void attempt;
    let active = true;
    failed = false;
    shared = undefined;
    void (async () => {
      try {
        const answer = await getSharedFavorites();
        if (active) {
          shared = answer;
        }
      } catch {
        if (active) {
          failed = true;
        }
      }
    })();
    return () => {
      active = false;
    };
  });

  $effect(() => {
    onTotal?.(shared?.total);
  });

  const hrefFor = (albumId: string, isSpace: boolean, assetId: string) =>
    isSpace ? Route.viewSharedSpaceAsset({ spaceId: albumId, assetId }) : Route.viewAlbumAsset({ albumId, assetId });
</script>

<section class="fl-shared-favorites" aria-labelledby="fl-shared-favorites-title" data-testid="shared-favorites">
  <div class="fl-shared-favorites-heading">
    <h2 id="fl-shared-favorites-title">{$t('frameleaf_favorites_shared_title')}</h2>
    <small>{$t('frameleaf_favorites_shared_hint')}</small>
  </div>

  {#if failed}
    <div class="fl-shared-favorites-problem" role="alert">
      <strong>{$t('frameleaf_favorites_shared_error_title')}</strong>
      <p>{$t('frameleaf_favorites_shared_error')}</p>
      <Button onclick={() => attempt++}>{$t('frameleaf_favorites_shared_retry')}</Button>
    </div>
  {:else if !shared}
    <div class="fl-shared-favorites-grid" aria-busy="true" aria-label={$t('loading')}>
      {#each { length: 4 }, index (index)}
        <span class="fl-shared-favorites-wait"></span>
      {/each}
    </div>
  {:else if shared.groups.length === 0}
    <p class="fl-shared-favorites-quiet">{$t('frameleaf_favorites_shared_none')}</p>
  {:else}
    {#each shared.groups as group (group.albumId)}
      <h3 class="fl-shared-favorites-group">
        <Icon icon={group.isSpace ? mdiHomeHeart : mdiImageAlbum} size="18" aria-hidden={true} />
        {group.name}
        <small>
          {$t(group.isSpace ? 'frameleaf_favorites_shared_space_by' : 'frameleaf_favorites_shared_album_by', {
            values: { name: group.ownerName },
          })} · {$t('items_count', { values: { count: group.assetIds.length } })}
        </small>
      </h3>
      <ul class="fl-shared-favorites-grid">
        {#each group.assetIds as assetId (assetId)}
          <li>
            <a
              class="fl-shared-favorites-tile"
              href={hrefFor(group.albumId, group.isSpace, assetId)}
              aria-label={$t('frameleaf_favorites_shared_open', { values: { name: group.name } })}
              data-testid="shared-favorite-tile"
            >
              <img src={getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Thumbnail })} alt="" loading="lazy" />
              <span class="fl-shared-favorites-heart"><Icon icon={mdiHeart} size="14" aria-hidden={true} /></span>
            </a>
          </li>
        {/each}
      </ul>
    {/each}
    <p class="fl-shared-favorites-quiet">{$t('frameleaf_favorites_shared_foot')}</p>
  {/if}
</section>

<style>
  .fl-shared-favorites {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-4);
    padding: var(--fl-space-6) 0 48px;
  }
  .fl-shared-favorites-heading {
    display: flex;
    align-items: baseline;
    gap: var(--fl-space-3);
  }
  .fl-shared-favorites-heading h2 {
    margin: 0;
    font: var(--fl-type-headline);
  }
  .fl-shared-favorites small {
    color: var(--fl-muted);
    font: var(--fl-type-caption);
  }
  .fl-shared-favorites-group {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    margin: var(--fl-space-3) 0 0;
    font: var(--fl-type-callout);
    font-weight: 600;
  }
  .fl-shared-favorites-group :global(svg) {
    color: var(--fl-accent);
  }
  .fl-shared-favorites-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .fl-shared-favorites-tile {
    position: relative;
    display: block;
    aspect-ratio: 1;
    overflow: hidden;
    border-radius: var(--fl-radius-xs);
    background: var(--fl-panel);
  }
  .fl-shared-favorites-tile:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 2px;
  }
  .fl-shared-favorites-tile img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .fl-shared-favorites-heart {
    position: absolute;
    bottom: 8px;
    inset-inline-start: 8px;
    display: inline-flex;
    padding: 3px;
    border-radius: var(--fl-radius-xs);
    background: rgb(0 0 0 / 0.45);
    color: var(--fl-tile-favorite);
  }
  .fl-shared-favorites-wait {
    aspect-ratio: 1;
    border-radius: var(--fl-radius-xs);
    background: var(--fl-panel);
  }
  .fl-shared-favorites-quiet {
    max-width: 720px;
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-muted);
    font: var(--fl-type-callout);
  }
  .fl-shared-favorites-problem {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--fl-space-2);
  }
  .fl-shared-favorites-problem p {
    margin: 0;
    color: var(--fl-muted);
    font: var(--fl-type-callout);
  }
</style>
