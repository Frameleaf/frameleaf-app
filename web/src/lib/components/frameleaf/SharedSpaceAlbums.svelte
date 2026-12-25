<script lang="ts">
  import type { AnyAlbum } from '$lib/frameleaf/album-tree';
  import AlbumMark from '$lib/components/frameleaf/AlbumMark.svelte';
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import SpaceAlbumsDialog from '$lib/components/frameleaf/SpaceAlbumsDialog.svelte';
  import { isOwner } from '$lib/frameleaf/album-directory';
  import { canContribute } from '$lib/frameleaf/shared-space';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AlbumKind,
    AssetMediaSize,
    linkSharedSpaceAlbum,
    unlinkSharedSpaceAlbum,
    type AlbumResponseDto,
    type SharedSpaceAlbumResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiAccountMultipleOutline, mdiClose, mdiDotsHorizontal, mdiFolderMultipleOutline, mdiPlus } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /**
   * The albums in a shared space (FL-2070, prototype CollectionHeader.jsx `linked`): a card opens the album, which
   * everyone in the space can view. Whoever added it, and the space's owner, may take it out; nothing is deleted.
   *
   * A link from before albums in a space were shared (`includeSubAlbums` null) gives nobody access, so its card opens
   * nothing and says so; the album's owner can share it from the card's menu.
   */
  interface Props {
    space: AlbumResponseDto;
    /** The albums in the space as the server reports them. */
    albums: SharedSpaceAlbumResponseDto[];
    /** Albums the signed-in person can see, to tell which have sub-albums. */
    library?: AnyAlbum[];
    /** Re-fetch after a change. */
    onChanged: () => Promise<void> | void;
    /** Opens "Add albums"; the page's own Add menu sets it too. */
    addOpen?: boolean;
    /** Say so when there are none, on the panel that shows only these. */
    showEmpty?: boolean;
  }

  let { space, albums, library = [], onChanged, addOpen = $bindable(false), showEmpty = false }: Props = $props();

  const contributor = $derived(canContribute(space, authManager.user.id));
  let busy = $state(false);

  const nameOf = (album: SharedSpaceAlbumResponseDto) => album.albumName || $t('unnamed_album');
  /** Only the album's owner may share it with the space, whoever first listed it here. */
  const canShare = (album: SharedSpaceAlbumResponseDto) =>
    contributor && library.some((item) => item.id === album.id && isOwner(item, authManager.user.id));
  /** A collection has no photos of its own, so it is always in the space with its albums. */
  const isCollection = (album: SharedSpaceAlbumResponseDto) =>
    library.some(({ id, kind }) => id === album.id && kind === AlbumKind.Collection);
  const hasSubAlbums = (album: SharedSpaceAlbumResponseDto) => library.some(({ parentId }) => parentId === album.id);

  const change = async (request: () => Promise<unknown>, message: string) => {
    busy = true;
    try {
      await request();
      toastManager.primary(message);
      await onChanged();
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_error_albums'));
    } finally {
      busy = false;
    }
  };
  const share = (album: SharedSpaceAlbumResponseDto, includeSubAlbums: boolean) =>
    change(
      () => linkSharedSpaceAlbum({ id: space.id, albumId: album.id, sharedSpaceAlbumLinkDto: { includeSubAlbums } }),
      album.includeSubAlbums === null
        ? $t('frameleaf_spaces_album_is_in', { values: { name: nameOf(album), spaces: space.albumName } })
        : $t(includeSubAlbums ? 'frameleaf_spaces_album_inside_on' : 'frameleaf_spaces_album_inside_off', {
            values: { name: nameOf(album) },
          }),
    );
  const remove = (album: SharedSpaceAlbumResponseDto) =>
    change(
      () => unlinkSharedSpaceAlbum({ id: space.id, albumId: album.id }),
      $t('frameleaf_spaces_album_removed', { values: { name: nameOf(album) } }),
    );
</script>

{#snippet face(album: SharedSpaceAlbumResponseDto)}
  <span class="cover" aria-hidden="true">
    {#if album.thumbnailAssetId}
      <img
        src={getAssetMediaUrl({ id: album.thumbnailAssetId, size: AssetMediaSize.Thumbnail })}
        alt=""
        loading="lazy"
        draggable="false"
      />
    {:else}
      <AlbumMark icon={album.icon} kind={AlbumKind.Album} size="28" />
    {/if}
  </span>
  <strong>{nameOf(album)}</strong>
  <small>
    {album.includeSubAlbums === null
      ? $t('frameleaf_spaces_album_not_shared')
      : $t('frameleaf_albums_items', { values: { count: album.assetCount } })}
  </small>
{/snippet}

{#if albums.length > 0 || showEmpty}
  <section class="space-albums" aria-labelledby="frameleaf-space-albums">
    <div class="head">
      <h2 id="frameleaf-space-albums">{$t('frameleaf_spaces_albums')}</h2>
      {#if albums.length > 0}
        <small>{$t('frameleaf_albums_count', { values: { count: albums.length } })}</small>
      {/if}
    </div>
    {#if albums.length === 0}
      <EmptyRow title={$t('frameleaf_spaces_albums_empty')} />
    {/if}
    <div class="grid">
      {#each albums as album (album.id)}
        <div class="card" data-testid="space-album-card">
          {#if album.includeSubAlbums === null}
            <div class="open">{@render face(album)}</div>
          {:else}
            <a class="open" href={Route.viewAlbum({ id: album.id })}>{@render face(album)}</a>
          {/if}
          {#if album.canUnlink || canShare(album)}
            <div class="menu">
              <Menu label={$t('frameleaf_albums_actions_for', { values: { name: nameOf(album) } })} align="start">
                {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="18" />{/snippet}
                {#if canShare(album) && album.includeSubAlbums === null}
                  <MenuItem disabled={busy} onSelect={() => void share(album, isCollection(album))}>
                    <Icon icon={mdiAccountMultipleOutline} size="18" />
                    {$t('frameleaf_spaces_album_share_now')}
                  </MenuItem>
                {:else if canShare(album) && !isCollection(album) && (album.includeSubAlbums || hasSubAlbums(album))}
                  <MenuItem
                    disabled={busy}
                    checked={album.includeSubAlbums ?? false}
                    onSelect={() => void share(album, !album.includeSubAlbums)}
                  >
                    <Icon icon={mdiFolderMultipleOutline} size="18" />
                    {$t('frameleaf_album_share_include_sub_albums')}
                  </MenuItem>
                {/if}
                {#if album.canUnlink}
                  <MenuItem disabled={busy} onSelect={() => void remove(album)}>
                    <Icon icon={mdiClose} size="18" />
                    {$t('frameleaf_spaces_album_remove')}
                  </MenuItem>
                {/if}
              </Menu>
            </div>
          {/if}
        </div>
      {/each}
      {#if contributor}
        <button type="button" class="add" onclick={() => (addOpen = true)}>
          <Icon icon={mdiPlus} size="22" />
          <span>{$t('frameleaf_spaces_albums_add')}</span>
        </button>
      {/if}
    </div>
  </section>
{/if}

{#if contributor}
  <SpaceAlbumsDialog {space} bind:open={addOpen} {onChanged} />
{/if}

<style>
  .space-albums {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    color: var(--fl-text);
  }
  .head {
    display: flex;
    align-items: baseline;
    gap: var(--fl-space-2);
  }
  h2 {
    margin: 0;
    font-size: 0.875rem;
  }
  small {
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  /* The compact Albums grid, as the album header's strip (apple-style.css .al-grid.compact). */
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
    gap: var(--fl-space-5) var(--fl-space-3);
    align-items: start;
  }
  .card {
    position: relative;
    min-width: 0;
  }
  .open {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-1);
    color: inherit;
    text-decoration: none;
    border-radius: var(--fl-radius-card);
  }
  .open:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 3px;
  }
  .cover {
    display: grid;
    place-items: center;
    aspect-ratio: 1;
    margin-block-end: var(--fl-space-1);
    overflow: hidden;
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-card);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fl-text), transparent 91%);
  }
  .cover img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  strong {
    overflow: hidden;
    font-size: 0.8125rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .menu {
    position: absolute;
    inset-block-start: var(--fl-space-2);
    inset-inline-end: var(--fl-space-2);
  }
  .add {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-2);
    aspect-ratio: 1;
    color: var(--fl-muted);
    font: inherit;
    background: transparent;
    border: 1px dashed var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .add:hover {
    color: var(--fl-text);
    background: var(--fl-raised);
  }
  @media (max-width: 700px) {
    .grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
</style>
