<script lang="ts">
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import { rovingFocus } from '$lib/frameleaf/roving-focus';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import { ownerOf } from '$lib/frameleaf/album-directory';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { handleUpdateAlbumInfo } from '$lib/services/album.service';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    AssetVisibility,
    searchAssets,
    searchAssetStatistics,
    type AlbumResponseDto,
    type AssetResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckCircle } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /**
   * Choose the cover of an album, a collection or a shared space (FL-53), ported from
   * `CoverDialog` in `design/frameleaf/template/src/CollectionHeader.jsx`.
   *
   * The choices are the album's own items, read with the existing metadata search rather
   * than a new endpoint; the chosen id is written with `PATCH /albums/{id}`
   * (`albumThumbnailAssetId`). The caller passes the album and every album nested under it (a
   * collection has no items of its own), and the cover may come from any of them (FL-1584).
   *
   * "Always use the newest item" (FL-83, AL-13) is the prototype's `choice === null`: saved as
   * `coverFollowsNewest`, after which the server keeps the newest item as the cover. Picking an item
   * turns it off.
   */
  interface Props {
    album: AlbumResponseDto;
    /** Albums whose items may be used: the album and every album nested under it. */
    albumIds: string[];
    currentUserId?: string;
    open?: boolean;
    onUpdated: (album: AlbumResponseDto) => void;
  }

  let { album, albumIds, currentUserId, open = $bindable(false), onUpdated }: Props = $props();

  const PAGE = 120;

  let assets = $state<AssetResponseDto[]>([]);
  let loading = $state(false);
  let failed = $state(false);
  /** The picked item, or null for "Always use the newest item". */
  const initialChoice = () => (album.coverFollowsNewest ? null : album.albumThumbnailAssetId);
  let choice = $state<string | null>(initialChoice());
  let saving = $state(false);

  const load = async () => {
    if (albumIds.length === 0) {
      assets = [];
      return;
    }
    loading = true;
    failed = false;
    try {
      // FL-1584: several albumIds in one search means "in every one of them", so each album is
      // searched on its own and the results joined.
      // ponytail: one request per nested album; a union filter on the server if collections get large.
      const pages = await Promise.all(
        albumIds.map((id) => searchAssets({ metadataSearchDto: { albumIds: [id], size: PAGE } })),
      );
      const byId = new Map(pages.flatMap((page) => page.assets.items).map((asset) => [asset.id, asset]));
      const all = [...byId.values()];
      const viewerId = currentUserId ?? (authManager.isAuthenticated ? authManager.user.id : undefined);
      const albumOwnerId = ownerOf(album)?.id;
      const isAlbumOwner = !!viewerId && !!albumOwnerId && albumOwnerId === viewerId;
      let allowsLocked = false;
      let candidates = all;
      if (isAlbumOwner) {
        const hasMore = pages.some((page) => Boolean(page.assets.nextPage));
        if (hasMore) {
          const [totalStats, lockedStats] = await Promise.all([
            searchAssetStatistics({ statisticsSearchDto: { filter: { albumIds: { any: albumIds } } } }),
            searchAssetStatistics({
              statisticsSearchDto: {
                filter: { albumIds: { any: albumIds }, visibility: { eq: AssetVisibility.Locked } },
              },
            }).catch(() => ({ total: 0 })),
          ]);
          const total = totalStats?.total ?? all.length;
          const lockedTotal = lockedStats?.total ?? 0;
          // Locked photos may be chosen as a cover only when strictly more than 80% of the album's
          // items are Locked (the server enforces the exact ratio and owner-only elevated visibility).
          allowsLocked = lockedTotal * 5 > total * 4;
          if (allowsLocked) {
            const lockedOnFirstPage = all.filter(
              (asset) => asset.visibility === AssetVisibility.Locked && asset.ownerId === albumOwnerId,
            );
            if (lockedOnFirstPage.length < Math.min(lockedTotal, PAGE)) {
              const lockedPage = await searchAssets({
                metadataSearchDto: {
                  filter: { albumIds: { any: albumIds }, visibility: { eq: AssetVisibility.Locked } },
                  size: PAGE,
                },
              }).catch(() => null);
              if (lockedPage?.assets.items.length) {
                const merged = new Map<string, AssetResponseDto>();
                for (const asset of lockedPage.assets.items) {
                  if (asset.ownerId === albumOwnerId) {
                    merged.set(asset.id, asset);
                  }
                }
                for (const asset of all) {
                  if (!merged.has(asset.id)) {
                    merged.set(asset.id, asset);
                  }
                }
                candidates = [...merged.values()];
              }
            }
          }
        } else {
          const lockedCount = all.filter((asset) => asset.visibility === AssetVisibility.Locked).length;
          allowsLocked = lockedCount * 5 > all.length * 4;
        }
      }
      assets = (
        allowsLocked
          ? candidates.filter((asset) => asset.visibility !== AssetVisibility.Locked || asset.ownerId === albumOwnerId)
          : candidates.filter((asset) => asset.visibility !== AssetVisibility.Locked)
      ).slice(0, PAGE);
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  };

  $effect(() => {
    if (!open) {
      return;
    }

    choice = initialChoice();
    void load();
  });

  const save = async () => {
    saving = true;
    try {
      const updated = await handleUpdateAlbumInfo(
        album.id,
        choice === null ? { coverFollowsNewest: true } : { albumThumbnailAssetId: choice },
      );
      if (updated) {
        onUpdated(updated);
        open = false;
      }
    } finally {
      saving = false;
    }
  };
</script>

<Dialog title={$t('frameleaf_album_cover_title')} closeLabel={$t('close')} bind:open>
  <div class="cover">
    {#if loading}
      <div class="loading"><GridSkeleton tiles={12} minTile="5.5rem" /></div>
    {:else if failed}
      <InlineError
        message={$t('frameleaf_album_cover_load_failed')}
        retryLabel={$t('retry')}
        onRetry={() => void load()}
        compact
      />
    {:else if assets.length === 0}
      <EmptyRow title={$t('frameleaf_album_cover_empty')} />
    {:else}
      <div class="grid" role="radiogroup" use:rovingFocus aria-label={$t('frameleaf_album_cover_title')}>
        {#each assets as asset (asset.id)}
          <button
            type="button"
            role="radio"
            aria-checked={choice === asset.id}
            aria-label={asset.originalFileName}
            class:chosen={choice === asset.id}
            onclick={() => (choice = asset.id)}
          >
            <img src={getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Thumbnail })} alt="" loading="lazy" />
            {#if choice === asset.id}
              <span class="tick" aria-hidden="true"><Icon icon={mdiCheckCircle} size="20" /></span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
    <label class="check">
      <input
        type="checkbox"
        checked={choice === null}
        onchange={(event) => (choice = event.currentTarget.checked ? null : (assets[0]?.id ?? null))}
      />
      <span>{$t('frameleaf_album_cover_follow_newest')}</span>
    </label>
    <div class="buttons">
      <button type="button" class="fl-control" disabled={saving} onclick={() => (open = false)}>{$t('cancel')}</button>
      <button type="button" class="primary fl-control" disabled={saving} onclick={() => void save()}>
        {$t('frameleaf_album_cover_use')}
      </button>
    </div>
  </div>
</Dialog>

<style>
  .cover {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin-block-start: 1rem;
    width: min(38rem, 100%);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(5.5rem, 1fr));
    gap: 0.375rem;
    max-height: 22rem;
    overflow-y: auto;
  }
  .grid button {
    position: relative;
    aspect-ratio: 1;
    padding: 0;
    border: 2px solid transparent;
    border-radius: var(--fl-radius);
    overflow: hidden;
    background: var(--fl-raised);
  }
  .grid button.chosen {
    border-color: var(--fl-accent);
  }
  .grid img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .tick {
    position: absolute;
    inset-block-start: 0.25rem;
    inset-inline-end: 0.25rem;
    color: var(--fl-accent);
  }
  .check {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: var(--fl-space-1) var(--fl-space-3);
    align-items: center;
    cursor: pointer;
  }
  .check input {
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
  }
  .buttons button {
    padding: 0 1rem;
    min-height: var(--fl-control-height);
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
  }
  .buttons .primary {
    background: var(--fl-accent);
    border-color: var(--fl-accent);
    color: var(--fl-accent-text);
  }
  .buttons button:disabled {
    opacity: 0.6;
  }
  .loading {
    padding-top: var(--fl-space-2);
  }
</style>
