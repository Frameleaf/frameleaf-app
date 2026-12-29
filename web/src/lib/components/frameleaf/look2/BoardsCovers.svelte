<script lang="ts">
  import AlbumMark from '$lib/components/frameleaf/AlbumMark.svelte';
  import { openMenuHere } from '$lib/frameleaf/boards2-menu';
  import { look } from '$lib/frameleaf/look.svelte';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { workspaceHref } from '$lib/frameleaf/search-context';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AlbumKind, AssetMediaSize, LibraryViewScope } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiDotsHorizontal } from '@mdi/js';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * Collections as covers of up to four of their pictures (prototype `CollectionCovers`): the ones at the top of
   * Boards, or those inside `parentId`. Each opens the sidebar's menu (`data-album-menu`) and is dragged and
   * dropped on like its row there (`data-board-cover`, LibraryRail).
   */
  let { parentId = null, heading }: { parentId?: string | null; heading?: string } = $props();
  const big = $derived(!look.isAdvanced);

  const records = $derived(railSession.listed(LibraryViewScope.Design).filter(({ kind }) => kind !== AlbumKind.Space));
  const ids = $derived(new Set(records.map(({ id }) => id)));
  // The rail lists them in the person's own order. A collection whose parent is not there is at the top.
  const list = $derived(
    records.filter((album) => (album.parentId && ids.has(album.parentId) ? album.parentId : null) === parentId),
  );
  const inside = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const { parentId } of records) {
      if (parentId) {
        counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
      }
    }
    return counts;
  });

  const COVERS_WAIT_MS = 3000;
  const PAGE = 60;
  let shown = $state(PAGE);
  let pictures = $state.raw(new Map<string, string[]>());
  let known = false;
  $effect(() => {
    // Read again with every new list, once it has been quiet for a while: an upload changes the counts all the time.
    // The pictures already there stay until the answer comes.
    void railSession.albums[LibraryViewScope.Design];
    let left = false;
    const read = async () => {
      try {
        const albums = await railSession.fullAlbums(LibraryViewScope.Design);
        if (!left) {
          known = true;
          pictures = new Map(albums.map(({ id, coverAssetIds }) => [id, coverAssetIds ?? []]));
        }
      } catch {
        // Without them each cover shows its collection's icon.
      }
    };
    const timer = known ? setTimeout(() => void read(), COVERS_WAIT_MS) : void read();
    return () => {
      left = true;
      clearTimeout(timer);
    };
  });
</script>

{#if list.length > 0}
  <section class="fl2-bd-part" aria-label={$t('frameleaf_boards_collections')}>
    {#if heading}<h2>{heading}</h2>{/if}
    <ul class="fl2-bd-covers" class:is-big={big}>
      {#each list.slice(0, shown) as album (album.id)}
        {@const covers = (pictures.get(album.id) ?? []).slice(0, big ? 4 : 3)}
        {@const name = album.albumName || $t('unnamed_album')}
        {@const within = inside.get(album.id) ?? 0}
        <li data-album-id={album.id} data-album-menu data-board-cover draggable="true">
          <a
            href={workspaceHref(Route.viewAlbum({ id: album.id }), LibraryViewScope.Design, location.origin)}
            draggable="false"
            data-testid="boards-cover"
          >
            <span class="fl2-bd-cover" data-count={covers.length} aria-hidden="true">
              {#each covers as id (id)}
                <img
                  src={getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail })}
                  alt=""
                  loading="lazy"
                  draggable="false"
                />
              {:else}
                <AlbumMark icon={album.icon} color={album.color} kind={album.kind} hasChildren={within > 0} size="28" />
              {/each}
            </span>
            <span class="fl2-bd-line">
              <AlbumMark icon={album.icon} color={album.color} kind={album.kind} hasChildren={within > 0} size="18" />
              <strong>{name}</strong>
            </span>
            <small>
              {$t('frameleaf_albums_items', { values: { count: album.assetCount + album.bookmarkCount } })}{within > 0
                ? ` · ${$t('frameleaf_boards_collections_inside', { values: { count: within } })}`
                : ''}
            </small>
          </a>
          <button
            type="button"
            class="fl2-bd-more"
            aria-haspopup="menu"
            aria-label={$t('frameleaf_albums_actions_for', { values: { name } })}
            onclick={openMenuHere}><Icon icon={mdiDotsHorizontal} size="18" aria-hidden /></button
          >
        </li>
      {/each}
    </ul>
    {#if list.length > shown}
      <button type="button" class="fl2-bd-text" onclick={() => (shown += PAGE * 5)}>
        {$t('frameleaf_albums_show_all', { values: { count: list.length } })}
      </button>
    {/if}
  </section>
{/if}
