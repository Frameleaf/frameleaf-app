<script lang="ts">
  import AlbumAvatarStack from '$lib/components/frameleaf/AlbumAvatarStack.svelte';
  import AlbumMark from '$lib/components/frameleaf/AlbumMark.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { isOwner, othersOf } from '$lib/frameleaf/album-directory';
  import { albumIdsInside, canContribute } from '$lib/frameleaf/shared-space';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AlbumKind,
    AssetMediaSize,
    getAllAlbums,
    getSharedSpaceAlbums,
    LibraryScope,
    linkSharedSpaceAlbum,
    unlinkSharedSpaceAlbum,
    type AlbumResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiMagnify } from '@mdi/js';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { untrack } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  /**
   * Whole albums in a shared space (FL-2070, prototype SpaceAlbums.jsx). With `space`, tick one or more of your own
   * albums to add to it; with `album`, tick the spaces that album should be in and untick to take it out. Adding
   * shares the album with everyone in the space, to view; only its owner may, and a Locked album is never offered.
   */
  type Props = { open?: boolean; onChanged: () => Promise<void> | void } & (
    { space: AlbumResponseDto; album?: undefined } | { album: AlbumResponseDto; space?: undefined }
  );

  let { space, album, open = $bindable(false), onChanged }: Props = $props();

  const currentUserId = $derived(authManager.user.id);
  let library = $state<AlbumResponseDto[] | null>(null);
  /** What is ticked now, and what the server says is there: album ids, or space ids with `album`. */
  const picked = new SvelteSet<string>();
  const before = new SvelteMap<string, boolean>();
  let words = $state('');
  let inside = $state(true);
  /** Whether the person set "Include sub-albums" themselves. Until then each space keeps the setting it has. */
  let insideSet = $state(false);
  let busy = $state(false);

  const nameOf = (item: AlbumResponseDto | undefined) => item?.albumName || $t('unnamed_album');
  const subCount = (id: string) => albumIdsInside(library ?? [], id).length;
  /** A collection has no photos of its own, so it always comes with its albums; any other album can come alone. */
  const isCollection = (id: string) =>
    (library?.find((item) => item.id === id) ?? album)?.kind === AlbumKind.Collection;
  const rows = $derived(
    (library ?? [])
      .filter((item) =>
        album
          ? item.kind === AlbumKind.Space && canContribute(item, currentUserId)
          : item.kind !== AlbumKind.Space &&
            !item.isLocked &&
            item.libraryScope !== LibraryScope.Design &&
            isOwner(item, currentUserId),
      )
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b), $locale ?? undefined, { numeric: true })),
  );
  const wanted = $derived(words.trim().toLowerCase());
  const shown = $derived(rows.filter((item) => nameOf(item).toLowerCase().includes(wanted)));
  /** The album brings its sub-albums into some of its spaces and not into others. */
  const mixed = $derived(!insideSet && !inside && [...before.values()].includes(true));
  const nested = $derived(
    album
      ? !isCollection(album.id) && (subCount(album.id) > 0 || [...before.values()].includes(true))
      : [...picked].some((id) => !isCollection(id) && subCount(id) > 0),
  );

  let opening = 0;
  const load = async () => {
    const request = ++opening;
    library = null;
    words = '';
    inside = true;
    insideSet = false;
    picked.clear();
    before.clear();
    const isCurrent = () => open && request === opening;
    try {
      const albums = await getAllAlbums({});
      const spaces = space
        ? [space]
        : albums.filter((item) => item.kind === AlbumKind.Space && canContribute(item, currentUserId));
      const links = await Promise.all(spaces.map(({ id }) => getSharedSpaceAlbums({ id })));
      if (!isCurrent()) {
        return;
      }
      for (const [index, { albums: linked }] of links.entries()) {
        for (const link of linked) {
          // A link from before albums in a space were shared: it can be added like any other album.
          if (link.includeSubAlbums === null || (album && link.id !== album.id)) {
            continue;
          }
          before.set(album ? spaces[index].id : link.id, link.includeSubAlbums);
        }
      }
      if (album) {
        for (const id of before.keys()) {
          picked.add(id);
        }
        inside = [...before.values()].every(Boolean);
      }
      library = albums;
    } catch (error) {
      if (isCurrent()) {
        handleError(error, $t('errors.frameleaf_unable_to_load_albums'));
        open = false;
      }
    }
  };
  $effect(() => {
    if (open) {
      untrack(() => void load());
    }
  });

  const hasInside = (id: string) => isCollection(id) || (inside && subCount(id) > 0);
  const save = async () => {
    if (!library) {
      return;
    }
    busy = true;
    try {
      if (space) {
        for (const albumId of picked) {
          await linkSharedSpaceAlbum({
            id: space.id,
            albumId,
            sharedSpaceAlbumLinkDto: { includeSubAlbums: hasInside(albumId) },
          });
        }
        toastManager.primary(
          $t('frameleaf_spaces_albums_added', { values: { count: picked.size, name: nameOf(space) } }),
        );
      } else if (album) {
        for (const { id } of rows) {
          const current = before.get(id);
          const includeSubAlbums = insideSet ? inside : (current ?? hasInside(album.id));
          if (picked.has(id) && current !== includeSubAlbums) {
            await linkSharedSpaceAlbum({ id, albumId: album.id, sharedSpaceAlbumLinkDto: { includeSubAlbums } });
          } else if (!picked.has(id) && before.has(id)) {
            await unlinkSharedSpaceAlbum({ id, albumId: album.id });
          }
        }
        const spaces = new Intl.ListFormat($locale ?? undefined).format(
          rows.filter(({ id }) => picked.has(id)).map((item) => nameOf(item)),
        );
        toastManager.primary(
          picked.size > 0
            ? $t('frameleaf_spaces_album_is_in', { values: { name: nameOf(album), spaces } })
            : $t('frameleaf_spaces_album_in_none', { values: { name: nameOf(album) } }),
        );
      }
      open = false;
    } catch (error) {
      handleError(error, $t('frameleaf_spaces_error_albums'));
      // Some may have gone through: read again what is there.
      void load();
    } finally {
      busy = false;
      await onChanged();
    }
  };

  const about = (item: AlbumResponseDto) => {
    if (album) {
      return $t('frameleaf_spaces_people_in', { values: { count: item.albumUsers.length } });
    }
    const subs = subCount(item.id);
    const parent = library?.find(({ id }) => id === item.parentId);
    return [
      before.has(item.id)
        ? $t('frameleaf_spaces_albums_already')
        : $t('frameleaf_albums_items', { values: { count: item.assetCount } }),
      subs > 0 && $t('frameleaf_spaces_albums_sub_count', { values: { count: subs } }),
      parent && $t('frameleaf_spaces_albums_in_parent', { values: { name: nameOf(parent) } }),
    ]
      .filter(Boolean)
      .join(' · ');
  };
</script>

<Dialog
  title={space
    ? $t('frameleaf_spaces_albums_add_title', { values: { name: nameOf(space) } })
    : $t('frameleaf_spaces_album_to_title', { values: { name: nameOf(album) } })}
  closeLabel={$t('close')}
  stay={busy}
  bind:open
>
  <p class="note">{$t('frameleaf_spaces_albums_hint')}</p>
  {#if space}
    <label class="search">
      <Icon icon={mdiMagnify} size="18" aria-hidden={true} />
      <input
        data-initial-focus
        type="search"
        aria-label={$t('frameleaf_spaces_albums_find')}
        placeholder={$t('frameleaf_spaces_albums_find')}
        bind:value={words}
      />
    </label>
  {/if}
  <ul aria-label={space ? $t('frameleaf_spaces_albums_yours') : $t('frameleaf_spaces_title')} aria-busy={!library}>
    {#each shown as item (item.id)}
      {@const already = !!space && before.has(item.id)}
      <li>
        <label class="row" class:already>
          <input
            type="checkbox"
            disabled={already || busy}
            checked={already || picked.has(item.id)}
            onchange={(event) => (event.currentTarget.checked ? picked.add(item.id) : picked.delete(item.id))}
          />
          <span class="cover" aria-hidden="true">
            {#if item.albumThumbnailAssetId}
              <img
                src={getAssetMediaUrl({ id: item.albumThumbnailAssetId, size: AssetMediaSize.Thumbnail })}
                alt=""
                loading="lazy"
                draggable="false"
              />
            {:else}
              <AlbumMark icon={item.icon} color={item.color} kind={item.kind} size="20" />
            {/if}
          </span>
          <span class="text">
            <strong>{nameOf(item)}</strong>
            <small>{about(item)}</small>
          </span>
          {#if album}<AlbumAvatarStack users={othersOf(item, currentUserId)} size="md" />{/if}
        </label>
      </li>
    {:else}
      <li class="empty">
        {#if !library}
          {$t('loading')}
        {:else if album}
          {$t('frameleaf_spaces_album_to_none')}
        {:else if wanted}
          {$t('frameleaf_spaces_albums_no_match', { values: { words: words.trim() } })}
        {:else}
          {$t('frameleaf_spaces_albums_none_yours')}
        {/if}
      </li>
    {/each}
  </ul>
  {#if nested}
    <label class="inside">
      <input
        type="checkbox"
        bind:checked={inside}
        indeterminate={mixed}
        disabled={busy}
        onchange={() => (insideSet = true)}
      />
      <span class="text">
        <strong>{$t('frameleaf_album_share_include_sub_albums')}</strong>
        <small>{$t('frameleaf_spaces_albums_inside_hint')}</small>
      </span>
    </label>
  {/if}
  {#snippet actions()}
    <Button disabled={busy} onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button
      variant="primary"
      disabled={busy || !library || (picked.size === 0 && (!!space || before.size === 0))}
      onclick={() => void save()}
    >
      {#if space}
        {picked.size > 0
          ? $t('frameleaf_spaces_albums_add_count', { values: { count: picked.size } })
          : $t('frameleaf_spaces_albums_add')}
      {:else}
        {before.size > 0 ? $t('save') : $t('frameleaf_spaces_album_to_confirm')}
      {/if}
    </Button>
  {/snippet}
</Dialog>

<style>
  .note {
    margin: 0 0 var(--fl-space-4);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .search {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding-inline: var(--fl-space-3);
    color: var(--fl-muted);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .search:focus-within {
    outline: 2px solid var(--fl-accent);
    outline-offset: 1px;
  }
  .search input {
    flex: 1;
    min-width: 0;
    min-height: 2.25rem;
    color: var(--fl-text);
    font: inherit;
    background: none;
    border: 0;
    outline: 0;
  }
  ul {
    max-height: 20rem;
    margin: var(--fl-space-3) 0 0;
    padding: 0;
    overflow: auto;
    list-style: none;
  }
  .row,
  .inside {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 3.5rem;
    padding: var(--fl-space-1) var(--fl-space-2);
    color: var(--fl-text);
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  .row:hover {
    background: var(--fl-raised);
  }
  .row.already {
    opacity: 0.6;
    cursor: default;
  }
  .inside {
    margin-block-start: var(--fl-space-3);
    padding-block-start: var(--fl-space-3);
    border-block-start: 1px solid var(--fl-border);
    border-radius: 0;
  }
  input[type='checkbox'] {
    flex: none;
    width: 1.125rem;
    height: 1.125rem;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .cover {
    display: grid;
    flex: none;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    overflow: hidden;
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-control);
  }
  .cover img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .text {
    display: grid;
    flex: 1;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .text strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  small,
  .empty {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .empty {
    padding: var(--fl-space-4) var(--fl-space-2);
  }
</style>
