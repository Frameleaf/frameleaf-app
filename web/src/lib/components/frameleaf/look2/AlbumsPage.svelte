<script lang="ts" module>
  import type {
    AlbumBrowse,
    AlbumDirectoryFilter,
    AlbumDirectoryView,
    AlbumGroup,
  } from '$lib/frameleaf/album-directory';
  import type { AlbumResponseDto } from '@frameleaf/sdk';
  import type { Snippet } from 'svelte';

  /** What the Albums page (AlbumDirectory) lends the 2.0 layout: its data, its choices and its commands. */
  export interface AlbumsPageTools {
    headingId: string;
    browse: AlbumBrowse;
    view: AlbumDirectoryView;
    setView: (patch: Partial<AlbumDirectoryView>) => void;
    filters: readonly AlbumDirectoryFilter[];
    filterLabel: (filter: AlbumDirectoryFilter) => string;
    onFilterKeydown: (event: KeyboardEvent, index: number) => void;
    /** The page's own heading for a section, from its id. */
    groupLabel: (group: AlbumGroup) => string;
    summary: string;
    /** The sections on screen: the Collections tab starts with the first dozen. */
    groups: AlbumGroup[];
    everyCollection: boolean;
    shownOf: (group: AlbumGroup) => AlbumResponseDto[];
    isOpened: (group: AlbumGroup) => boolean;
    toggleOpened: (group: AlbumGroup) => void;
    isFolded: (group: AlbumGroup) => boolean;
    toggleFolded: (group: AlbumGroup) => void;
    /** Rows of the table opened to show the albums inside. */
    openRows: Set<string>;
    find: (id: string) => AlbumResponseDto | undefined;
    href: (album: AlbumResponseDto) => string;
    levelHref: (id: string | null) => string;
    selecting: boolean;
    selected: Set<string>;
    selectable: (album: AlbumResponseDto) => boolean;
    toggle: (album: AlbumResponseDto, range?: boolean) => void;
    allSelected: boolean;
    toggleAll: () => void;
    /** Opens the menu for every chosen album; false when the menu asked for is one album's own. */
    openBulkMenu: (id: string, at: { x: number; y: number }) => boolean;
    canDrag: (album: AlbumResponseDto) => boolean;
    draggedId?: string;
    startDrag: (album: AlbumResponseDto) => void;
    endDrag: () => void;
    /** What dropping the dragged album here would do. */
    accepts: (album: AlbumResponseDto) => 'before' | 'into' | null;
    drop: (albumId: string, album: AlbumResponseDto) => void;
    acceptsPath: (album: AlbumResponseDto | null) => boolean;
    dropOnPath: (event: DragEvent, album: AlbumResponseDto | null) => void;
    movedId?: string;
    invitations: number;
  }
</script>

<script lang="ts">
  import { goto } from '$app/navigation';
  import PageFilter from '$lib/components/frameleaf/look2/PageFilter.svelte';
  import { pageFinder } from '$lib/frameleaf/page-finder.svelte';
  import AlbumAvatarStack from '$lib/components/frameleaf/AlbumAvatarStack.svelte';
  import AlbumIcon from '$lib/components/frameleaf/AlbumIcon.svelte';
  import AlbumMark from '$lib/components/frameleaf/AlbumMark.svelte';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import {
    albumDirectorySorts,
    defaultIconFor,
    look2AlbumGroups,
    monthSpan,
    othersOf,
    ownerOf,
    isOwner,
    spaceContents,
    type AlbumDirectoryGroup,
    type AlbumDirectorySort,
  } from '$lib/frameleaf/album-directory';
  import '$lib/frameleaf/look2-albums.css';
  import { icloudSharedKey } from '$lib/frameleaf/icloud-sync';
  import { look } from '$lib/frameleaf/look.svelte';
  import { originOwnerName, originSpaceName } from '$lib/frameleaf/partner-sharing';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl } from '$lib/utils';
  import { getAlbumDragData, isAlbumDrag, setAlbumDragData } from '$lib/utils/album-drag';
  import { AlbumKind, AssetMediaSize } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiArrowDown,
    mdiArrowUp,
    mdiBroom,
    mdiCheck,
    mdiCheckboxMultipleMarkedOutline,
    mdiChevronDown,
    mdiChevronLeft,
    mdiChevronRight,
    mdiDotsHorizontal,
    mdiEyeOutline,
    mdiFormatListGroup,
    mdiImageAlbum,
    mdiImageMultipleOutline,
    mdiPlus,
    mdiSortVariant,
    mdiViewGridOutline,
    mdiViewListOutline,
  } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  /**
   * The Albums page in Frameleaf 2.0 (FL-2485, prototype `src/look2/AlbumsPage.jsx`). Everyday shows collections as
   * wide covers with the albums inside them; Advanced shows the same albums as a table that opens in place. Both have
   * dragging, picking several at once, and the sidebar's own menu on a right-click (`data-album-menu`). Everything the
   * page knows and does is AlbumDirectory's, as in the classic look; only the layout is here.
   */
  let {
    page,
    search = $bindable(''),
    createItems,
    empty,
    bulk,
  }: { page: AlbumsPageTools; search?: string; createItems: Snippet; empty: Snippet; bulk: Snippet } = $props();

  const browse = $derived(page.browse);
  const view = $derived(page.view);
  const here = $derived(browse.here);
  const everyday = $derived(!look.isAdvanced);
  const table = $derived(!everyday && view.view === 'list');
  const byCollection = $derived(view.filter === 'collections' && !here && !browse.searching);
  const me = $derived(authManager.user.id);
  /** The album a drag is over, or 'top' for the first step of the path. */
  let over = $state<string | null>(null);

  const nameOf = (album: AlbumResponseDto | undefined) => album?.albumName || $t('unnamed_album');
  const insideOf = (album: AlbumResponseDto) => browse.inside.get(album.id) || (spaceContents(album)?.albums ?? 0);
  const itemsOf = (album: AlbumResponseDto) =>
    browse.items.get(album.id) ?? spaceContents(album)?.items ?? album.assetCount;
  const about = (album: AlbumResponseDto) => {
    const inside = insideOf(album);
    const items = itemsOf(album);
    return [
      inside > 0 && $t('frameleaf_albums_here_inside', { values: { count: inside } }),
      // While its numbers are still being worked out, an album shows none.
      !album.statsPending && (items > 0 || inside === 0) && $t('frameleaf_albums_items', { values: { count: items } }),
    ]
      .filter(Boolean)
      .join(' · ');
  };
  // The top bar's search box finds albums while this page is open.
  $effect(() =>
    pageFinder.offer({
      kind: 'albums',
      narrows: true,
      get text() {
        return search;
      },
      set text(value) {
        search = value;
      },
      get found() {
        return browse.searching
          ? browse.listed.map((album) => ({
              id: album.id,
              label: nameOf(album),
              note: about(album),
              icon: mdiImageAlbum,
              run: () => void goto(page.href(album)),
            }))
          : [];
      },
    }),
  );
  const datesOf = (album: AlbumResponseDto) => monthSpan(album.startDate, album.endDate, $locale ?? undefined);
  const kindOf = (album: AlbumResponseDto) =>
    album.kind === AlbumKind.Space
      ? $t('frameleaf_albums_space_mark')
      : album.isSmart
        ? $t('frameleaf_albums_smart_mark')
        : album.folderAlbum
          ? $t('frameleaf_album_folder_mark')
          : album.kind === AlbumKind.Collection
            ? $t('frameleaf_albums_new_collection')
            : $t('frameleaf_albums_new_album');
  const sharedWith = (album: AlbumResponseDto) =>
    isOwner(album, me)
      ? othersOf(album, me)
          .map(({ name }) => name)
          .join(', ')
      : $t('frameleaf_albums_section_shared_by', { values: { name: ownerOf(album)?.name || $t('unknown') } });
  /** What else a person should know about an album: iCloud, where it was copied from, where it was found. */
  const notesOf = (album: AlbumResponseDto) => {
    const icloud = icloudSharedKey(album.icloudSharedAlbum);
    const space = originSpaceName(album.origin);
    const owner = originOwnerName(album.origin);
    const parent = browse.searching ? page.find(browse.parents.get(album.id) ?? '') : undefined;
    return [
      icloud &&
        (album.icloudSharedAlbum === 'ended'
          ? $t(icloud)
          : `${$t('frameleaf_album_icloud_shared_title')} · ${$t(icloud)}`),
      space
        ? $t('frameleaf_space_origin', { values: { name: space } })
        : owner && $t('frameleaf_partner_origin', { values: { name: owner } }),
      album.recovered && $t('frameleaf_albums_recovered'),
      parent && $t('frameleaf_albums_lives_in', { values: { name: nameOf(parent) } }),
    ].filter((note): note is string => !!note);
  };
  /** The people on a tile: the owner of an album shared with you, or everyone else in a space. */
  const facesOf = (album: AlbumResponseDto) => {
    const owner = ownerOf(album);
    return isOwner(album, me) ? (album.kind === AlbumKind.Space ? othersOf(album, me) : []) : owner ? [owner] : [];
  };

  type Row = { album: AlbumResponseDto; depth: number };
  const rowsOf = (albums: AlbumResponseDto[], depth = 0): Row[] =>
    albums.flatMap((album) => [
      { album, depth },
      ...(page.openRows.has(album.id) ? rowsOf(browse.childrenOf(album.id), depth + 1) : []),
    ]);

  /* ---- one card: open, choose, drag, drop, menu ---- */
  const press = (event: MouseEvent, album: AlbumResponseDto) => {
    if (!(page.selecting || event.metaKey || event.ctrlKey || event.shiftKey)) {
      return;
    }
    event.preventDefault();
    page.toggle(album, event.shiftKey);
  };
  const dragStart = (event: DragEvent, album: AlbumResponseDto) => {
    event.stopPropagation();
    if (!page.canDrag(album)) {
      event.preventDefault();
      return;
    }
    setAlbumDragData(event, album.id);
    page.startDrag(album);
  };
  const dragOver = (event: DragEvent, album: AlbumResponseDto) => {
    if (!(isAlbumDrag(event) && page.accepts(album))) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    over = album.id;
  };
  const drop = (event: DragEvent, album: AlbumResponseDto) => {
    const albumId = getAlbumDragData(event);
    over = null;
    if (!(albumId && page.accepts(album))) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    page.drop(albumId, album);
  };
  const cardOf = (album: AlbumResponseDto) => ({
    'data-album-menu': '',
    'data-album-id': album.id,
    'data-picked': page.selecting && page.selected.has(album.id) ? '' : undefined,
    'data-drop': over === album.id ? (page.accepts(album) ?? undefined) : undefined,
    'data-dragging': page.draggedId === album.id ? '' : undefined,
    'data-moved': page.movedId === album.id ? '' : undefined,
    draggable: page.canDrag(album),
    ondragstart: (event: DragEvent) => dragStart(event, album),
    ondragend: () => {
      over = null;
      page.endDrag();
    },
    ondragover: (event: DragEvent) => dragOver(event, album),
    ondragenter: (event: DragEvent) => dragOver(event, album),
    ondragleave: () => (over = null),
    ondrop: (event: DragEvent) => drop(event, album),
  });
  /** Anywhere on a row chooses it while choosing, or with Command, Ctrl or Shift, as on a card. */
  const rowOf = (album: AlbumResponseDto) => ({
    ...cardOf(album),
    onclick: (event: MouseEvent) => {
      if (!(event.target instanceof Element && event.target.closest('a, button, input, label'))) {
        press(event, album);
      }
    },
  });
  const pathDrop = (album: AlbumResponseDto | null) => ({
    'data-over': over === (album?.id ?? 'top') ? '' : undefined,
    ondragover: (event: DragEvent) => {
      if (isAlbumDrag(event) && page.acceptsPath(album)) {
        event.preventDefault();
        over = album?.id ?? 'top';
      }
    },
    ondragleave: () => (over = null),
    ondrop: (event: DragEvent) => {
      over = null;
      page.dropOnPath(event, album);
    },
  });
  /** The "…" button opens the same menu as a right-click, which the sidebar owns (LibraryRail). */
  const openMenu = (event: MouseEvent & { currentTarget: HTMLElement }) => {
    const box = event.currentTarget.getBoundingClientRect();
    event.currentTarget.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left, clientY: box.bottom + 4 }),
    );
  };
  /** On one of several chosen albums the menu acts on them all; anywhere else the sidebar's menu opens. */
  const bulkMenu = (event: Event, point?: { x: number; y: number }) => {
    const card = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-album-menu]') : null;
    const box = card?.getBoundingClientRect();
    if (card && box && page.openBulkMenu(card.dataset.albumId!, point ?? { x: box.left, y: box.bottom })) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const onkeydown = (event: KeyboardEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (event.key === 'F10' && event.shiftKey) {
      bulkMenu(event);
    } else if (
      event.key.toLowerCase() === 'a' &&
      (event.metaKey || event.ctrlKey) &&
      !target?.closest('input:not([type=checkbox]), textarea, select, [contenteditable=true]') &&
      !document.querySelector('dialog[open], [role="menu"]:not([inert])')
    ) {
      event.preventDefault();
      page.toggleAll();
    }
  };

  /* ---- sorting, grouping and the view ---- */
  const sortLabel = (sort: AlbumDirectorySort) =>
    $t(
      (
        {
          date: 'frameleaf_albums_sort_date',
          title: 'frameleaf_albums_sort_title',
          opened: 'frameleaf_albums_sort_opened',
          modified: 'frameleaf_albums_sort_modified',
          items: 'frameleaf_albums_sort_items',
          custom: 'frameleaf_albums_sort_custom',
        } as const
      )[sort],
    );
  const groupName = (group: AlbumDirectoryGroup) =>
    $t(
      (
        {
          auto: 'frameleaf_albums_group_auto',
          kind: 'frameleaf_albums_group_kind',
          source: 'frameleaf_albums_group_source',
          year: 'frameleaf_albums_group_year',
          month: 'frameleaf_albums_group_month',
          owner: 'frameleaf_albums_group_owner',
          none: 'frameleaf_albums_group_none',
        } as const
      )[group],
    );
  const orderLabel = (order: 'asc' | 'desc') => {
    const [asc, desc] = (
      {
        title: ['frameleaf_albums_order_az', 'frameleaf_albums_order_za'],
        items: ['frameleaf_albums_order_fewest', 'frameleaf_albums_order_most'],
        opened: ['frameleaf_albums_order_least_recent', 'frameleaf_albums_order_newest'],
      } as const
    )[view.sort as 'title' | 'items' | 'opened'] ?? ['frameleaf_albums_order_oldest', 'frameleaf_albums_order_newest'];
    return $t(order === 'asc' ? asc : desc);
  };
  const setSort = (sort: AlbumDirectorySort) => page.setView({ sort, order: sort === 'title' ? 'asc' : 'desc' });
  const sortBy = (sort: AlbumDirectorySort) =>
    view.sort === sort ? page.setView({ order: view.order === 'asc' ? 'desc' : 'asc' }) : setSort(sort);
</script>

<svelte:window {onkeydown} />

{#snippet picture(album: AlbumResponseDto, cover = album.albumThumbnailAssetId)}
  <span class="fl2-al-blank" aria-hidden="true">
    <AlbumIcon name={album.isLocked ? 'mdiLockOutline' : (album.icon ?? defaultIconFor(album.kind))} size="26" />
  </span>
  <!-- Over the icon, so a cover that is not made yet, or fails, leaves the icon showing. -->
  {#if cover}
    <img
      src={getAssetMediaUrl({ id: cover, size: AssetMediaSize.Thumbnail })}
      alt=""
      loading="lazy"
      draggable="false"
      onerror={(event) => event.currentTarget instanceof HTMLElement && (event.currentTarget.hidden = true)}
    />
  {/if}
{/snippet}

{#snippet check(album: AlbumResponseDto)}
  {#if page.selectable(album)}
    <label class="fl2-al-check">
      <input
        type="checkbox"
        checked={page.selected.has(album.id)}
        aria-label={$t('frameleaf_albums_select_album', { values: { name: nameOf(album) } })}
        onclick={(event) => page.toggle(album, event.shiftKey)}
      />
      <Icon icon={mdiCheck} size="14" aria-hidden={true} />
    </label>
  {/if}
{/snippet}

{#snippet more(album: AlbumResponseDto)}
  <button
    type="button"
    class="fl2-al-more"
    aria-haspopup="menu"
    aria-label={$t('frameleaf_albums_actions_for', { values: { name: nameOf(album) } })}
    onclick={openMenu}
  >
    <Icon icon={mdiDotsHorizontal} size="20" aria-hidden={true} />
  </button>
{/snippet}

{#snippet notes(album: AlbumResponseDto)}
  {#each notesOf(album) as note (note)}<small>{note}</small>{/each}
{/snippet}

{#snippet wide(album: AlbumResponseDto)}
  {@const inner = browse.childrenOf(album.id).slice(0, 3)}
  <article class="fl2-al-wide" {...cardOf(album)}>
    <div class="fl2-al-cover">
      {#each inner as child (child.id)}
        <a
          href={page.href(page.selecting ? album : child)}
          aria-label={$t('frameleaf_albums_open', { values: { name: nameOf(child) } })}
          draggable="false"
          onclick={(event) => press(event, album)}
          data-album-menu={page.selecting ? undefined : ''}
          data-album-id={page.selecting ? undefined : child.id}
        >
          {@render picture(child)}
          <span>{nameOf(child)}</span>
        </a>
      {:else}
        <a
          href={page.href(album)}
          draggable="false"
          aria-label={$t('frameleaf_albums_open', { values: { name: nameOf(album) } })}
          onclick={(event) => press(event, album)}>{@render picture(album)}</a
        >
      {/each}
      {@render check(album)}
    </div>
    <div class="fl2-al-line">
      <a href={page.href(album)} draggable="false" onclick={(event) => press(event, album)}>
        <AlbumMark icon={album.icon} color={album.color} kind={album.kind} hasChildren size="18" />
        <strong>{nameOf(album)}</strong>
        <span>{about(album)}</span>
      </a>
      {@render more(album)}
    </div>
  </article>
{/snippet}

{#snippet tile(album: AlbumResponseDto)}
  {@const faces = facesOf(album)}
  <article class="fl2-al-tile" {...cardOf(album)}>
    <a
      class="fl2-al-photo"
      href={page.href(album)}
      draggable="false"
      aria-label={$t('frameleaf_albums_open', { values: { name: nameOf(album) } })}
      onclick={(event) => press(event, album)}
    >
      {@render picture(album, album.albumThumbnailAssetId ?? browse.childrenOf(album.id)[0]?.albumThumbnailAssetId)}
      {#if faces.length > 0}<span class="fl2-al-faces"><AlbumAvatarStack users={faces} size="md" /></span>{/if}
    </a>
    {@render check(album)}
    <div class="fl2-al-line">
      <a
        href={page.href(album)}
        draggable="false"
        tabindex="-1"
        title={nameOf(album)}
        onclick={(event) => press(event, album)}
      >
        <AlbumMark
          icon={album.icon}
          color={album.color}
          kind={album.kind}
          hasChildren={browse.inside.has(album.id)}
          size="18"
        />
        <strong>{nameOf(album)}</strong>
      </a>
      {@render more(album)}
    </div>
    <p>
      <span>{about(album)}</span>
      {@render notes(album)}
    </p>
  </article>
{/snippet}

{#snippet column(sort: AlbumDirectorySort, label: string)}
  <button type="button" onclick={() => sortBy(sort)}>
    {label}
    {#if view.sort === sort}
      <Icon icon={view.order === 'asc' ? mdiArrowUp : mdiArrowDown} size="14" aria-hidden={true} />
    {/if}
  </button>
{/snippet}

{#snippet albumTable(group: AlbumGroup, label: string, index: number)}
  {@const sorted = (sort: AlbumDirectorySort) =>
    view.sort === sort ? (view.order === 'asc' ? 'ascending' : 'descending') : undefined}
  <table class="fl2-al-table" aria-label={label || $t('albums')}>
    <colgroup>
      <col class="fl2-col-pick" />
      <col class="fl2-col-name" />
      <col class="fl2-col-items" />
      <col class="fl2-col-dates" />
      <col class="fl2-col-kind" />
      <col class="fl2-col-shared" />
      <col class="fl2-col-end" />
    </colgroup>
    <!-- One row of headings for the page; the sections below it line up with the first. -->
    <thead class:sr-only={index > 0}>
      <tr>
        <td class="fl2-al-pick">
          <label class="fl2-al-check">
            <input
              type="checkbox"
              checked={page.allSelected}
              aria-label={$t('select_all')}
              tabindex={index > 0 ? -1 : undefined}
              onclick={() => page.toggleAll()}
            />
            <Icon icon={mdiCheck} size="14" aria-hidden={true} />
          </label>
        </td>
        <th scope="col" aria-sort={sorted('title')}>{@render column('title', $t('name'))}</th>
        <th scope="col" aria-sort={sorted('items')}
          >{@render column('items', $t('frameleaf_libraries_column_items'))}</th
        >
        <th scope="col" aria-sort={sorted('date')}>{@render column('date', $t('frameleaf_people_dates'))}</th>
        <th scope="col">{$t('frameleaf_albums_group_kind')}</th>
        <th scope="col">{$t('shared')}</th>
        <td></td>
      </tr>
    </thead>
    <tbody>
      {#each rowsOf(page.shownOf(group)) as { album, depth } (album.id)}
        {@const isOpen = page.openRows.has(album.id)}
        <tr {...rowOf(album)}>
          <td class="fl2-al-pick">{@render check(album)}</td>
          <th scope="row">
            <div style:--depth={depth}>
              {#if browse.inside.get(album.id)}
                <button
                  type="button"
                  class="fl2-al-twist"
                  aria-expanded={isOpen}
                  aria-label={$t(isOpen ? 'frameleaf_albums_collapse' : 'frameleaf_albums_expand', {
                    values: { name: nameOf(album) },
                  })}
                  onclick={() => (isOpen ? page.openRows.delete(album.id) : page.openRows.add(album.id))}
                >
                  <Icon icon={isOpen ? mdiChevronDown : mdiChevronRight} size="18" aria-hidden={true} />
                </button>
              {:else}
                <span class="fl2-al-twist"></span>
              {/if}
              <a class="fl2-al-name" href={page.href(album)} draggable="false" onclick={(event) => press(event, album)}>
                <span class="fl2-al-thumb">{@render picture(album)}</span>
                <AlbumMark
                  icon={album.icon}
                  color={album.color}
                  kind={album.kind}
                  hasChildren={browse.inside.has(album.id)}
                  size="18"
                />
                <span>
                  <strong>{nameOf(album)}</strong>
                  {@render notes(album)}
                </span>
              </a>
            </div>
          </th>
          <td class="fl2-al-num">{album.statsPending ? '' : itemsOf(album).toLocaleString($locale ?? undefined)}</td>
          <td>{datesOf(album)}</td>
          <td>{kindOf(album)}</td>
          <td title={sharedWith(album)}>{sharedWith(album)}</td>
          <td class="fl2-al-end">{@render more(album)}</td>
        </tr>
      {/each}
    </tbody>
  </table>
{/snippet}

{#snippet sortMenu()}
  <Menu label={$t('frameleaf_albums_sort')} align="end">
    {#snippet trigger()}
      <Icon icon={mdiSortVariant} size="18" aria-hidden={true} />
      <span class="fl2-al-word">{sortLabel(view.sort)}</span>
    {/snippet}
    {#each albumDirectorySorts as sort (sort)}
      <MenuItem checked={view.sort === sort} onSelect={() => setSort(sort)}>{sortLabel(sort)}</MenuItem>
    {/each}
    <div class="fl2-menu-separator" role="separator"></div>
    {#if view.sort !== 'custom'}
      {#each ['desc', 'asc'] as const as order (order)}
        <MenuItem checked={view.order === order} onSelect={() => page.setView({ order })}>{orderLabel(order)}</MenuItem>
      {/each}
      <div class="fl2-menu-separator" role="separator"></div>
    {/if}
    <MenuItem
      checked={view.collectionsFirst}
      onSelect={() => page.setView({ collectionsFirst: !view.collectionsFirst })}
    >
      {$t('frameleaf_albums_collections_first')}
    </MenuItem>
  </Menu>
{/snippet}

{#snippet groupItems()}
  {#each look2AlbumGroups as group (group)}
    <MenuItem checked={view.group === group} onSelect={() => page.setView({ group })}>{groupName(group)}</MenuItem>
  {/each}
{/snippet}

{#snippet viewMenu()}
  <Menu label={$t('view')} align="end">
    {#snippet trigger()}
      <Icon icon={mdiEyeOutline} size="18" aria-hidden={true} />
      <span class="fl2-al-word">{$t('view')}</span>
    {/snippet}
    {#if everyday && !byCollection}
      <div role="group" aria-label={$t('frameleaf_albums_group_by')}>
        <div class="fl2-al-menu-heading" aria-hidden="true">{$t('frameleaf_albums_group_by')}</div>
        {@render groupItems()}
      </div>
      <div class="fl2-menu-separator" role="separator"></div>
    {/if}
    <MenuItem checked={!view.hideEmpty} onSelect={() => page.setView({ hideEmpty: !view.hideEmpty })}>
      {$t('frameleaf_albums_show_empty')}
    </MenuItem>
    <MenuItem onSelect={() => (page.selecting = true)}>
      <Icon icon={mdiCheckboxMultipleMarkedOutline} size="18" aria-hidden={true} />{$t(
        'frameleaf_albums_select_albums',
      )}
    </MenuItem>
    <div class="fl2-menu-separator" role="separator"></div>
    <MenuItem onSelect={() => void goto(Route.albumCleanup())}>
      <Icon icon={mdiBroom} size="18" aria-hidden={true} />{$t('frameleaf_album_cleanup_title')}
    </MenuItem>
  </Menu>
{/snippet}

<div
  class="fl2-albums"
  class:is-selecting={page.selecting}
  class:is-list={table}
  class:is-advanced={!everyday}
  oncontextmenucapture={(event) =>
    bulkMenu(event, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined)}
>
  <header class="fl2-al-head" {...here ? { 'data-album-menu': '', 'data-album-id': here.id } : {}}>
    <div class="fl2-al-title">
      {#if here && everyday}
        {@const up = browse.path.at(-2)}
        <a class="fl2-back" href={page.levelHref(up?.id ?? null)} {...pathDrop(up ?? null)}>
          <Icon icon={mdiChevronLeft} size="18" aria-hidden={true} />{up ? nameOf(up) : $t('albums')}
        </a>
      {:else if here}
        <nav aria-label={$t('frameleaf_albums_path')}>
          <a href={page.levelHref(null)} {...pathDrop(null)}>{$t('albums')}</a>
          {#each browse.path.slice(0, -1) as step (step.id)}
            <span aria-hidden="true">/</span>
            <a href={page.levelHref(step.id)} {...pathDrop(step)}>{nameOf(step)}</a>
          {/each}
          <span aria-hidden="true">/</span>
        </nav>
      {/if}
      <h1 id={page.headingId}>{here ? nameOf(here) : $t('albums')}</h1>
      {#if browse.searching && browse.listed.length > 0}
        <p>
          {here
            ? $t('frameleaf_albums_search_results_here', {
                values: { count: browse.listed.length, name: nameOf(here) },
              })
            : $t('frameleaf_albums_search_results_all', { values: { count: browse.listed.length } })}
        </p>
      {:else if here}
        <p>
          {[about(here), datesOf(here), sharedWith(here)].filter(Boolean).join(' · ')}
          {#if here.folderAlbum}
            <br />{$t('frameleaf_albums_made_from_folder')} <code>{here.folderAlbum.folderPath}</code>
          {/if}
        </p>
      {:else if !everyday}
        <p>{page.summary}</p>
      {/if}
      {#if page.invitations > 0 && !here}
        <p>
          <a class="fl2-al-invitations" href={Route.sharing()}>
            {$t('frameleaf_albums_spaces_invitations', { values: { count: page.invitations } })}
          </a>
        </p>
      {/if}
    </div>
    <div class="fl2-al-tools">
      {#if here}
        {@render more(here)}
        <Button onclick={() => void goto(Route.viewAlbum({ id: here.id }))}>
          <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden={true} />{$t('frameleaf_albums_view_all_photos')}
        </Button>
      {/if}
      {#if everyday}
        {@render sortMenu()}
        {@render viewMenu()}
      {/if}
      <span class="fl2-al-new">
        <Menu label={$t('frameleaf_albums_new')} align="end">
          {#snippet trigger()}
            <Icon icon={mdiPlus} size="18" aria-hidden={true} /><span>{$t('frameleaf_albums_new')}</span>
          {/snippet}
          {@render createItems()}
        </Menu>
      </span>
    </div>
  </header>

  <div class="fl2-al-bar">
    {#if !here}
      <div class="fl2-al-tabs" role="tablist" aria-label={$t('frameleaf_albums_show')}>
        {#each page.filters as filter, index (filter)}
          <button
            type="button"
            role="tab"
            aria-selected={view.filter === filter}
            tabindex={view.filter === filter ? 0 : -1}
            onclick={() => page.setView({ filter })}
            onkeydown={(event) => page.onFilterKeydown(event, index)}>{page.filterLabel(filter)}</button
          >
        {/each}
      </div>
    {/if}
    <div class="fl2-al-tools">
      <PageFilter bind:text={search} />
      {#if !everyday}
        {@render sortMenu()}
        {#if !byCollection}
          <Menu label={$t('frameleaf_albums_group')} align="end">
            {#snippet trigger()}
              <Icon icon={mdiFormatListGroup} size="18" aria-hidden={true} />
              <span class="fl2-al-word">{groupName(view.group)}</span>
            {/snippet}
            {@render groupItems()}
          </Menu>
        {/if}
        {@render viewMenu()}
        <div class="fl2-al-views" role="group" aria-label={$t('view')}>
          {#each [{ id: 'list', icon: mdiViewListOutline, label: $t('frameleaf_albums_view_list') }, { id: 'grid', icon: mdiViewGridOutline, label: $t('frameleaf_albums_view_grid') }] as const as option (option.id)}
            <button
              type="button"
              aria-pressed={view.view === option.id}
              aria-label={option.label}
              title={option.label}
              onclick={() => page.setView({ view: option.id })}
            >
              <Icon icon={option.icon} size="18" aria-hidden={true} />
            </button>
          {/each}
        </div>
      {/if}
    </div>
  </div>

  {#each page.groups as group, index (group.id)}
    {@const holder = byCollection ? page.find(group.id.slice('collection:'.length)) : undefined}
    {@const label = holder ? nameOf(holder) : page.groupLabel(group)}
    {@const folded = page.isFolded(group)}
    {@const shown = page.shownOf(group)}
    {@const covers = everyday && group.id === 'auto:collections'}
    <section class="fl2-al-group" aria-label={label || $t('albums')}>
      {#if holder}
        <!-- A collection's name, over its albums. It opens, drags and answers a right-click like any album. -->
        <header class="fl2-al-holder" {...cardOf(holder)}>
          {#if page.selecting}{@render check(holder)}{/if}
          <button
            type="button"
            class="fl2-al-twist"
            aria-expanded={!folded}
            aria-label={$t(folded ? 'frameleaf_albums_expand' : 'frameleaf_albums_collapse', {
              values: { name: label },
            })}
            onclick={() => page.toggleFolded(group)}
          >
            <Icon icon={folded ? mdiChevronRight : mdiChevronDown} size="20" aria-hidden={true} />
          </button>
          <a href={page.href(holder)} draggable="false" onclick={(event) => press(event, holder)}>
            <AlbumMark icon={holder.icon} color={holder.color} kind={holder.kind} hasChildren size="20" />
            <h2>{label}</h2>
          </a>
          <span>{about(holder)}</span>
          {@render more(holder)}
        </header>
        {#if !folded && group.albums.length === 0}<p class="fl2-al-bare">
            {$t('frameleaf_albums_shelf_empty_editor')}
          </p>{/if}
      {:else if label && !covers}
        <header>
          <h2>
            <button type="button" aria-expanded={!folded} onclick={() => page.toggleFolded(group)}>
              {label}<Icon icon={folded ? mdiChevronRight : mdiChevronDown} size="20" aria-hidden={true} />
            </button>
          </h2>
        </header>
      {/if}
      {#if !folded && group.albums.length > 0}
        {#if table}
          {@render albumTable(group, label, index)}
        {:else}
          <div class={covers ? 'fl2-al-collections' : 'fl2-al-grid'}>
            {#each shown as album (album.id)}
              {#if covers}{@render wide(album)}{:else}{@render tile(album)}{/if}
            {/each}
          </div>
        {/if}
        {#if shown.length < group.albums.length || page.isOpened(group)}
          <button type="button" class="fl2-al-all" onclick={() => page.toggleOpened(group)}>
            {page.isOpened(group)
              ? $t('frameleaf_albums_show_less')
              : $t('frameleaf_albums_show_all', { values: { count: group.albums.length } })}
          </button>
        {/if}
      {/if}
    </section>
  {/each}
  {#if page.groups.length < browse.groups.length}
    <button type="button" class="fl2-al-all" onclick={() => (page.everyCollection = true)}>
      {$t('frameleaf_albums_show_all', { values: { count: browse.groups.length } })}
    </button>
  {/if}
  {#if browse.empty}{@render empty()}{/if}
  {#if page.selecting}{@render bulk()}{/if}
</div>
