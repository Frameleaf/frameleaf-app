<script lang="ts">
  import { appPath, withBase } from '$lib/utils/base-path';
  import { browser } from '$app/env';
  import { page } from '$app/state';
  import AlbumMark from '$lib/components/frameleaf/AlbumMark.svelte';
  import CreatorAvatar from '$lib/components/frameleaf/creators/CreatorAvatar.svelte';
  import PlatformMark from '$lib/components/frameleaf/creators/PlatformMark.svelte';
  import RailAlbumMenu from '$lib/components/frameleaf/RailAlbumMenu.svelte';
  import RailSavedSearches from '$lib/components/frameleaf/RailSavedSearches.svelte';
  import Sidebar from '$lib/components/sidebar/Sidebar.svelte';
  import {
    DISCOVERY_QUERY_PARAMETER,
    discoveryUrl,
    emptyDiscoveryQuery,
    parseDiscoveryQueryText,
    readDiscoveryQuery,
  } from '$lib/components/discovery/query';
  import { fromSavedSearch } from '$lib/frameleaf/search-palette';
  import { earlierLinks } from '$lib/frameleaf/earlier-links.svelte';
  import { eagleImportUi, eaglePercent } from '$lib/frameleaf/eagle/eagle-import-status.svelte';
  import { t as words } from '$lib/frameleaf/boards-words';
  import { boards2 } from '$lib/frameleaf/boards2.svelte';
  import { boardsCollectionUi } from '$lib/frameleaf/boards-collection-ui.svelte';
  import {
    creatorPlatform,
    creatorsHref,
    creatorState,
    isCreatorsArea,
    readCreatorsLocation,
  } from '$lib/frameleaf/creators';
  import { creatorsDownloads } from '$lib/frameleaf/creators-downloads.svelte';
  import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
  import { careAttention } from '$lib/frameleaf/care-attention.svelte';
  import { feedUnseen, formatUnseenBadge } from '$lib/frameleaf/family-feed.svelte';
  import { savedSearchesStore } from '$lib/stores/saved-searches.svelte';
  import { menuButtonId } from '$lib/components/shared-components/navigation-bar/NavigationBar.svelte';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import { websocketEvents } from '$lib/stores/websocket';
  import { withoutDeleted } from '$lib/frameleaf/album-delete.svelte';
  import {
    buildRailAlbumTree,
    emptyAlbumTree,
    flattenAlbumTree,
    type FrameleafAlbumNode,
    type FrameleafAlbumTree,
  } from '$lib/frameleaf/album-tree';
  import {
    pinnedInOrder,
    placePinned,
    recentAlbumIds,
    pendingPins,
    savePinnedOrder,
    sortPinnedByName,
  } from '$lib/frameleaf/pinned-albums';
  import {
    buildPhoneMenuDestinations,
    buildRailSections,
    capRows,
    hiddenRailDestinations,
    currentPrimaryDestination,
    FOLDABLE_RAIL_SECTIONS,
    isDestinationCurrent,
    LOOK2_CLOSED_SECTIONS_KEY,
    readClosedRailSections,
    SIDEBAR_ALL,
    toggleRailSection,
    topNavOptionsFromPreferences,
    USUAL_SIDEBAR,
    type RailDestination,
    type RailSectionId,
  } from '$lib/frameleaf/navigation';
  import type { PageIconName } from '$lib/frameleaf/page-icons';
  import { helpPanel } from '$lib/frameleaf/help-panel.svelte';
  import { canAnimate, prefersReducedMotion } from '$lib/frameleaf/motion';
  import {
    isBelowRoot,
    RAIL_END_SLACK,
    RAIL_HEADING_SLACK,
    railMoreStep,
    railSectionsBelow,
  } from '$lib/frameleaf/rail-more';
  import { DURATION } from '$lib/frameleaf/tokens';
  import '$lib/frameleaf/tokens.css';
  import { searchContextFor, workspaceHref } from '$lib/frameleaf/search-context';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import { albumTreeDropdown, sidebarCollapsed } from '$lib/stores/preferences.store';
  import {
    addAssetsToAlbums,
    handleCreateAlbumEntry,
    handleUpdateAlbumInfo,
    isStaleDirectoryError,
  } from '$lib/services/album.service';
  import { handleError } from '$lib/utils/handle-error';
  import { dropZone, planKeyMove, planRailMove, type RailDrop, type RailMove } from '$lib/frameleaf/rail-moves';
  import { canEdit, isOwner } from '$lib/frameleaf/album-directory';
  import { endPhotoDrag, heldFiler, heldPhotos, holdsPhotos } from '$lib/frameleaf/photo-drag';
  import { look } from '$lib/frameleaf/look.svelte';
  import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
  import { toastUndo } from '$lib/frameleaf/toast';
  import {
    AlbumKind,
    AssetTypeEnum,
    type CreateAlbumDto,
    LibraryItemSearchKind,
    LibraryScope,
    LibraryViewScope,
    type LookFeature,
    type MediaCreatorResponseDto,
    getAlbumInfo,
    setAlbumOrder,
    type AlbumResponseDto,
    searchLibraryItems,
    SidebarSection,
    type SearchFilter,
  } from '@frameleaf/sdk';
  import { Icon, Theme as AppTheme, themeManager, toastManager } from '@frameleaf/ui';
  import {
    mdiAccountGroupOutline,
    mdiAccountKeyOutline,
    mdiAlertCircleOutline,
    mdiChevronDoubleLeft,
    mdiChevronDoubleRight,
    mdiChevronDown,
    mdiChevronRight,
    mdiChevronUp,
    mdiClose,
    mdiFilterVariant,
    mdiFormatFont,
    mdiHelpCircleOutline,
    mdiHomeOutline,
    mdiImageOutline,
    mdiImport,
    mdiInboxOutline,
    mdiLinkVariant,
    mdiLinkVariantPlus,
    mdiLockOpenVariantOutline,
    mdiPaletteOutline,
    mdiPlus,
    mdiPuzzleOutline,
    mdiProgressDownload,
    mdiRss,
    mdiVideoOutline,
    mdiViewDashboardOutline,
    mdiViewGridOutline,
  } from '@mdi/js';
  import { debounce, throttle } from 'lodash-es';
  import { onMount, onDestroy, tick, untrack, type Snippet } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { locale } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';
  import { SvelteSet } from 'svelte/reactivity';

  /**
   * Frameleaf library rail (FL-30).
   *
   * The navigation `UserSidebar` renders. It reuses the production sidebar container, so
   * the mobile overlay, the focus
   * trap, the resize handle and the remembered collapse preference keep working; only
   * the contents are the Frameleaf ones. Destinations come from
   * `$lib/frameleaf/navigation`, the album and collection shape from
   * `$lib/frameleaf/album-tree`.
   *
   * September 24 polish pass (`LibraryRail.jsx`): each labelled section folds away from its
   * heading, remembered per device, and the icon-only rail — which has no headings to reopen a
   * section — always shows everything. Albums and Shared each carry a "+" that opens the
   * Albums page with that create dialog, a request the page consumes so All albums never replays it.
   *
   * As in the prototype, the header ("Library" beside the collapse toggle) and the footer (Trash,
   * Settings, Support) keep their places and only the list between them scrolls.
   */

  interface Props {
    /** Extra content from the hosting route, rendered below the navigation. */
    children?: Snippet;
  }

  let { children }: Props = $props();

  /** Frameleaf 2.0's sidebar (FL-2481): its pages, sections and list lengths come from the view's own layout. */
  const shell = $derived(look.shell);
  /** The saved search being shown is the current place then, and in 2.0 the only one. */
  let savedSearchOpen = $state(false);
  const places = $derived(shell?.look2Places);

  /** Sections folded on this device (`frameleaf.rail.closedSections`, as in the prototype). */
  let closedSections = $state<RailSectionId[]>(readClosedRailSections(browser ? localStorage : undefined));
  /** 2.0 remembers its own: Explore and Tools starts folded there. */
  let closedLook2Sections = $state<RailSectionId[]>(
    readClosedRailSections(browser ? localStorage : undefined, LOOK2_CLOSED_SECTIONS_KEY, ['explore']),
  );
  const foldSection = (id: RailSectionId) => {
    if (!shell) {
      closedSections = toggleRailSection(closedSections, id, browser ? localStorage : undefined);
      return;
    }
    closedLook2Sections = toggleRailSection(
      closedLook2Sections,
      id,
      browser ? localStorage : undefined,
      LOOK2_CLOSED_SECTIONS_KEY,
    );
    if (!closedLook2Sections.includes(id)) {
      // What just opened may be below the window: its heading goes to the top of the list.
      setTimeout(
        () =>
          railElement
            ?.querySelector(`[data-section="${CSS.escape(id)}"]`)
            ?.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }),
        60,
      );
    }
  };
  /** The "+" beside a heading: New album, New shared space (`addButton` in LibraryRail.jsx). */
  const SECTION_CREATE: Partial<Record<RailSectionId, { labelKey: Translations; href: string }>> = {
    albums: { labelKey: 'frameleaf_albums_create_album', href: Route.newAlbum({ kind: 'album' }) },
    shared: { labelKey: 'frameleaf_spaces_new', href: Route.newAlbum({ kind: 'space' }) },
  };

  /** Collections whose open state the user has flipped away from the saved default. */
  const flipped = new SvelteSet<string>();

  /**
   * The workspace the URL names; failing that, a Boards collection opened by its own address
   * (`/albums/<id>`) is still in Boards (FL-670).
   */
  const workspaceScope = $derived(
    searchContextFor(new URL(page.url.href)).query.filter.libraryScope ??
      ((page.data as { album?: AlbumResponseDto } | undefined)?.album?.libraryScope === LibraryScope.Design
        ? LibraryViewScope.Design
        : undefined),
  );
  const scopedHref = (href: string) => workspaceHref(href, workspaceScope, page.url.origin);
  /*
   * FL-1796: the tree lives in the session (`rail-session`), not in this rail. A
   * rail that mounts again draws the last answer at once and reads it again behind it, instead of
   * going blank on every page.
   */
  const railAlbums = $derived(railSession.albums[workspaceScope ?? '']);
  /** The slim albums as the server sent them, in rail order (FL-1796): moves, names, edit rights. */
  const albumRecords = $derived(withoutDeleted(railAlbums?.records ?? []));
  const tree = $derived<FrameleafAlbumTree>(
    railAlbums
      ? albumRecords === railAlbums.records
        ? railAlbums.tree
        : buildRailAlbumTree(albumRecords)
      : emptyAlbumTree(),
  );
  /** The full albums, for the dialogs that need members, links or origin; read when one opens. */
  const fullAlbums = () => railSession.fullAlbums(workspaceScope);
  const albumRoots = $derived(
    (tree.roots ?? [...tree.collections, ...tree.albums]).filter(({ kind }) => kind !== 'space'),
  );
  let mounted = true;
  onDestroy(() => (mounted = false));
  const refreshAlbums = async (scope = workspaceScope) => {
    try {
      await railSession.refreshAlbums(scope);
    } catch (error) {
      if (mounted) {
        handleError(error, $t('errors.frameleaf_unable_to_load_albums'));
      }
    }
  };
  $effect(() => {
    const scope = workspaceScope;
    untrack(() => void refreshAlbums(scope));
  });
  onMount(() => {
    if (authManager.authenticated) {
      void feedUnseen.refresh();
      void earlierLinks.load();
    }
  });
  onDestroy(
    // the session store dropped what it held (it listens first); this rail asks again
    onLibraryAccessChange(() => {
      // Counts and collections read under the old access must not outlive it (a lock, another account).
      countsRequest++;
      boardsCounts = {};
      boardsAlbums = [];
      feedUnseen.clear();
      if (authManager.authenticated) {
        void refreshAlbums();
        void feedUnseen.refresh();
        if (boards) {
          void refreshBoardsCounts();
        }
      }
    }),
  );

  /*
   * Right-click (approved design, 2026-11-04): an album, collection or space opens its menu at the
   * pointer, the Albums or Shared heading opens what can be created there. Shift+F10 or the
   * menu key opens the focused row's menu under it. Rename edits the row in place.
   */
  let railMenu: RailAlbumMenu | undefined = $state();
  let renaming = $state<string | null>(null);
  /**
   * An album can be on screen more than once (pinned, recent, inside a pinned album, in the tree).
   * Each group of rows is a zone (`data-rail-zone`); rename edits the row its menu was opened on.
   */
  let renameZone = $state('');
  const contextTarget = (target: EventTarget | null) => {
    const element = target instanceof Element ? target : null;
    // A card for an album inside the open one (AlbumHeader's strip) opens the same menu as its sidebar row.
    const card = element?.closest<HTMLElement>('[data-album-menu]');
    if (card) {
      return card;
    }
    // 2.0: every page has a menu, wherever the account put it (the top bar and the foot included).
    const page = places && element?.closest<HTMLElement>('[data-feature], [data-fixed]');
    if (page) {
      return page;
    }
    if (!element || !railElement?.contains(element) || iconOnly) {
      return null;
    }
    return element.closest<HTMLElement>(`[data-album-id], [data-rail-create]${places ? ', [data-section]' : ''}`);
  };
  const openRailMenu = (holder: HTMLElement, point?: { x: number; y: number }) => {
    const rect = holder.getBoundingClientRect();
    const at = point ?? { x: rect.left + 12, y: rect.bottom };
    const { feature, fixed } = holder.dataset;
    if (places && (feature || fixed || holder.dataset.section === SidebarSection.Explore)) {
      places.openMenu(
        feature
          ? { kind: 'page', id: feature as LookFeature }
          : fixed
            ? { kind: 'fixed', id: fixed as 'library' | 'settings' }
            : { kind: 'section', id: SidebarSection.Explore },
        at,
      );
      return true;
    }
    const section = holder.dataset.railCreate;
    if (section === 'albums' || section === 'shared') {
      railMenu?.openHeading(section, at);
      return true;
    }
    const onRow = railElement?.contains(holder) ?? false;
    const id = holder.dataset.albumId;
    if (!id || !railMenu?.openFor(id, at, onRow)) {
      if (!onRow && id) {
        // A card the page shows before the sidebar's list holds it: read the list, then open its menu.
        void refreshAlbums()
          .then(tick)
          .then(() => railMenu?.openFor(id, at, false));
        return true;
      }
      return false;
    }
    renameZone = holder.closest<HTMLElement>('[data-rail-zone]')?.dataset.railZone ?? '';
    return true;
  };
  const onRailContextMenu = (event: MouseEvent) => {
    const holder = contextTarget(event.target);
    // The menu key sends no pointer position.
    if (
      holder &&
      openRailMenu(holder, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined)
    ) {
      event.preventDefault();
    }
  };
  const onRailKeydown = (event: KeyboardEvent) => {
    const holder = event.key === 'F10' && event.shiftKey ? contextTarget(document.activeElement) : null;
    if (holder && openRailMenu(holder)) {
      event.preventDefault();
    }
  };
  /*
   * Moving albums (approved design, 2026-11-04): drag an album above or below another to reorder it,
   * or onto an album or collection to put it inside; ⌥↑ ⌥↓ move it, ⌥→ puts it in the one above,
   * ⌥← takes it out one level. Saved as the album's parent and position, and as the person's own order
   * for the group it lands in (which the server shows first, FL-1240), then the rail reloads.
   */
  let dragId = $state<string | null>(null);
  let drop = $state<{ id: string; where: RailDrop } | null>(null);
  // A move is planned from the loaded tree, so a second one before the reload would undo part of the first.
  let moveRunning = false;
  const applyMove = async (albumId: string, move: RailMove | null, undoable = true) => {
    if (!move || moveRunning) {
      return;
    }
    moveRunning = true;
    try {
      await saveMove(albumId, move, undoable);
    } finally {
      moveRunning = false;
    }
  };
  /** The move that puts everything `move` changes back where it is now. */
  const undoOf = (album: (typeof albumRecords)[number] | undefined, move: RailMove): RailMove | null => {
    if (!album) {
      return null;
    }
    const parentId = album.parentId ?? null;
    return {
      parentId,
      albumIds: albumRecords
        .filter((record) => record.kind !== AlbumKind.Space && (record.parentId ?? null) === parentId)
        .map(({ id }) => id),
      updates: move.updates.map(({ id, parentId: moved, sortOrder }) => {
        const was = albumRecords.find((record) => record.id === id);
        return {
          id,
          ...(moved !== undefined && { parentId }),
          // One that had no place yet keeps the number: the person's own order is what shows.
          ...(sortOrder !== undefined && typeof was?.sortOrder === 'number' && { sortOrder: was.sortOrder }),
        };
      }),
    };
  };
  const saveMove = async (albumId: string, move: RailMove, undoable: boolean) => {
    const scope = workspaceScope;
    let album: AlbumResponseDto | undefined;
    const before = albumRecords.find(({ id }) => id === albumId);
    const name = before?.albumName ?? '';
    const back = undoOf(before, move);
    movedAlbumId = albumId;
    // Through the album service, which reports a failure and announces each saved album (`AlbumUpdate`).
    let saved = true;
    for (const { id, sortOrder, parentId } of move.updates) {
      const response = await handleUpdateAlbumInfo(id, {
        ...(sortOrder !== undefined && { sortOrder }),
        ...(parentId !== undefined && { parentId }),
      });
      if (!response) {
        saved = false;
        break;
      }
      if (id === albumId) {
        album = response;
      }
    }
    if (saved) {
      try {
        await setAlbumOrder({
          albumOrderDto: {
            parentId: move.parentId,
            albumIds: move.albumIds,
            hierarchy: true,
            ...(scope && { libraryScope: scope }),
          },
        });
        const message = $t('frameleaf_rail_moved', { values: { name } });
        if (places && undoable && back) {
          toastUndo(message, () => applyMove(albumId, back, false));
        } else {
          toastManager.primary(message);
        }
        // The person's own order changes no album: announce the move so an open Albums page shows it too.
        album ??= await getAlbumInfo({ id: albumId }).catch(() => undefined);
        if (album) {
          eventManager.emit('AlbumUpdate', album);
        }
      } catch (error) {
        if (isStaleDirectoryError(error)) {
          toastManager.warning($t('frameleaf_albums_stale'));
        } else {
          handleError(error, $t('frameleaf_albums_order_failed'));
        }
      }
    }
    await refreshAlbums();
    // An album put inside a closed one would have no row to show or focus: open the way down to it.
    const byId = new Map(albumRecords.map((record) => [record.id, record]));
    const seen = new SvelteSet<string>();
    for (let up = byId.get(albumId)?.parentId; up && !seen.has(up); up = byId.get(up)?.parentId) {
      seen.add(up);
      if (!isCollectionOpen(up)) {
        toggleCollection(up);
      }
    }
    await tick();
    albumRow('', albumId)?.focus();
  };
  /** An album's row in one zone: the tree for `''`, else a pinned album's rows or Recent. Any row if that one is gone. */
  const albumRow = (zone: string, albumId: string) => {
    const row = `a[data-album-id="${CSS.escape(albumId)}"]`;
    return (
      railElement?.querySelector<HTMLElement>(
        zone ? `[data-rail-zone="${CSS.escape(zone)}"] ${row}` : `.fl-tree ${row}, .fl-boards-tree ${row}`,
      ) ?? railElement?.querySelector<HTMLElement>(row)
    );
  };
  const where = (event: DragEvent, node: FrameleafAlbumNode) => {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    return dropZone(event.clientY - box.top, box.height, node.kind !== 'space');
  };
  const moveAttrs = (node: FrameleafAlbumNode) =>
    iconOnly || node.kind === 'space'
      ? {}
      : {
          draggable: true,
          ondragstart: (event: DragEvent) => {
            event.dataTransfer?.setData('text/plain', node.name);
            if (event.dataTransfer) {
              event.dataTransfer.effectAllowed = 'move';
            }
            dragId = node.id;
          },
          ondragend: () => {
            dragId = null;
            drop = null;
          },
          ondragover: (event: DragEvent) => {
            if (!dragId) {
              return;
            }
            const zone = where(event, node);
            if (!planRailMove(albumRecords, dragId, node.id, zone, authManager.user.id)) {
              drop = null;
              return;
            }
            event.preventDefault();
            if (event.dataTransfer) {
              event.dataTransfer.dropEffect = 'move';
            }
            drop = { id: node.id, where: zone };
          },
          ondragleave: () => {
            if (drop?.id === node.id) {
              drop = null;
            }
          },
          ondrop: (event: DragEvent) => {
            if (!dragId) {
              return;
            }
            event.preventDefault();
            const moving = dragId;
            const updates = planRailMove(albumRecords, moving, node.id, where(event, node), authManager.user.id);
            dragId = null;
            drop = null;
            void applyMove(moving, updates);
          },
          onkeydown: (event: KeyboardEvent) => {
            if (!event.altKey || !event.key.startsWith('Arrow')) {
              return;
            }
            const updates = planKeyMove(albumRecords, node.id, event.key, authManager.user.id);
            if (updates) {
              event.preventDefault();
              void applyMove(node.id, updates);
            }
          },
        };
  /** 2.0: All Albums takes an album out to the top level, at the end. */
  const heldInside = $derived(
    dragId ? albumRecords.find(({ id, parentId }) => id === dragId && !!parentId) : undefined,
  );
  const topLevelAttrs = () => ({
    'data-land': drop?.id === 'top' ? 'into' : undefined,
    ondragover: (event: DragEvent) => {
      if (heldInside && isOwner(heldInside, authManager.user.id)) {
        event.preventDefault();
        drop = { id: 'top', where: 'into' };
      }
    },
    ondragleave: () => {
      if (drop?.id === 'top') {
        drop = null;
      }
    },
    ondrop: (event: DragEvent) => {
      const album = heldInside;
      if (album && isOwner(album, authManager.user.id)) {
        event.preventDefault();
        dragId = null;
        drop = null;
        void applyMove(album.id, {
          updates: [{ id: album.id, parentId: null }],
          parentId: null,
          albumIds: [...albumRoots.map(({ id }) => id), album.id],
        });
      }
    },
  });
  const dropClass = (id: string) => (drop?.id === id ? `fl-drop-${drop.where}` : '');

  /**
   * Photos dragged from a grid onto an album here are added to it. One listener on the rail serves every album
   * row (the tree, Pinned, Recent); the rows' own drag handlers are for moving albums and step aside for photos.
   */
  let photoDropId = $state<string | null>(null);
  type RailAlbum = (typeof albumRecords)[number];
  // a collection holds albums, not photos; a smart album fills itself
  const takesPhotos = (album: RailAlbum) =>
    album.kind !== AlbumKind.Collection && !album.isSmart && canEdit(album, authManager.user.id);
  /** The album row under the photos, whether or not it takes them. */
  const photoRow = (event: DragEvent) => {
    // an album being moved or a pin reordered is not photos, and neither are files from the computer
    if (
      !holdsPhotos() ||
      dragId ||
      pinDragId ||
      event.dataTransfer?.types.includes('Files') ||
      !(event.target instanceof Element)
    ) {
      return;
    }
    const id = event.target.closest<HTMLElement>('a[data-album-id], [data-board-cover]')?.dataset.albumId;
    return id ? albumRecords.find((record) => record.id === id) : undefined;
  };
  /** 2.0: pausing on a folded album while something is held opens it, to drop inside. */
  let paused = { key: '', since: 0 };
  const openWhenPaused = (event: DragEvent) => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>('a[data-album-id]') : null;
    const id = row?.dataset.albumId;
    const key = row && id ? (row.closest<HTMLElement>('[data-rail-zone]')?.dataset.railZone ?? '') + id : '';
    if (paused.key !== key) {
      paused = { key, since: Date.now() };
    } else if (id && Date.now() - paused.since > 500 && !isCollectionOpen(key)) {
      paused.since = Infinity;
      if (findAlbumNode(id)?.children.length) {
        toggleCollection(key);
      }
    }
  };
  /** Marked for the 2.0 stylesheet, which dims these while photos are held. */
  const refusing = $derived(
    new Set(shell ? albumRecords.filter((album) => !takesPhotos(album)).map(({ id }) => id) : []),
  );
  const refusesPhotos = (id: string) => refusing.has(id);
  /** 2.0 says why an album did not take the photos, where the classic look only refuses the drop. */
  const refusal = (album: RailAlbum) =>
    $words(
      album.isSmart
        ? 'frameleaf_look_drop_smart'
        : album.kind === AlbumKind.Collection
          ? 'frameleaf_look_drop_collection'
          : 'frameleaf_look_drop_view_only',
      { values: { name: album.albumName } },
    );
  const onRailDragOver = (event: DragEvent) => {
    const album = photoRow(event);
    if (places && (dragId || holdsPhotos())) {
      openWhenPaused(event);
    }
    const takes = !!album && takesPhotos(album);
    photoDropId = album && takes ? album.id : null;
    if (album && (takes || places)) {
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    }
  };
  const onPhotoDrop = (event: DragEvent) => {
    const album = photoRow(event);
    const held = album && heldPhotos();
    photoDropId = null;
    endPhotoDrag();
    if (!album || !held) {
      return;
    }
    if (!takesPhotos(album)) {
      if (places) {
        event.preventDefault();
        toastManager.warning(refusal(album));
      }
      return;
    }
    event.preventDefault();
    void held
      .then(async (ids) => {
        const file = heldFiler(ids);
        if (file) {
          await file(ids, album.id);
        } else if (ids.length > 0) {
          await addAssetsToAlbums([album.id], ids, { notify: true });
        }
      })
      .then(() => refreshAlbums())
      .catch((error: unknown) => handleError(error, $t('errors.frameleaf_unable_to_load_albums')));
  };

  const finishRename = async (node: FrameleafAlbumNode, value: string | null) => {
    renaming = null;
    const name = value?.trim();
    if (name && name !== node.name) {
      // The rail refreshes on AlbumUpdate, which the save emits.
      await handleUpdateAlbumInfo(
        node.id,
        { albumName: name },
        { message: $t('frameleaf_albums_saved', { values: { name } }) },
      );
    }
    await tick();
    // back to the row that was renamed, not another copy of the album
    albumRow(renameZone, node.id)?.focus();
  };
  /** The rename field takes focus with its text selected; Enter keeps, Escape puts the name back. */
  const renameField = (input: HTMLInputElement, node: FrameleafAlbumNode) => {
    input.focus();
    input.select();
    let done = false;
    const finish = (value: string | null) => {
      if (!done) {
        done = true;
        void finishRename(node, value);
      }
    };
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(input.value);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
      }
    };
    const onBlur = () => finish(input.value);
    input.addEventListener('keydown', onKeydown);
    input.addEventListener('blur', onBlur);
    return {
      destroy: () => {
        input.removeEventListener('keydown', onKeydown);
        input.removeEventListener('blur', onBlur);
      },
    };
  };

  const refreshAccessAlbums = () => {
    railSession.dropAlbums(workspaceScope);
    void refreshAlbums();
  };
  // An upload into an album says so once per file: read the tree every few seconds meanwhile, and count the albums
  // it changed once, when it has settled.
  const recounting = new Set<string>();
  const refreshAlbumsMeanwhile = throttle(() => void refreshAlbums(), 5000, { leading: false });
  const refreshAlbumsSoon = debounce(() => {
    refreshAlbumsMeanwhile.cancel();
    const ids = [...recounting];
    recounting.clear();
    void railSession.recount(ids).then(() => refreshAlbums());
  }, 1000);
  onDestroy(() => {
    refreshAlbumsMeanwhile.cancel();
    refreshAlbumsSoon.cancel();
  });
  onMount(() => {
    void savedSearchesStore.load();

    // FL-2323: saving into or taking out of a collection changes its own count in the tree too, not only the
    // Boards item counts, so the tree (which carries each collection's count) is read again as well.
    const contentsChanged = (change?: { albumIds: string[] }) => {
      for (const id of change?.albumIds ?? []) {
        recounting.add(id);
      }
      refreshBoardsCountsSoon();
      refreshAlbumsMeanwhile();
      refreshAlbumsSoon();
    };
    return eventManager.on({
      BookmarksChange: () => contentsChanged(),
      AlbumAddAssets: contentsChanged,
      AlbumRemoveAssets: contentsChanged,
      AlbumCreate: () => void refreshAlbums(),
      AlbumUpdate: () => void refreshAlbums(),
      AlbumDelete: refreshAccessAlbums,
      AlbumShare: refreshAccessAlbums,
      AlbumUserUpdate: refreshAccessAlbums,
      AlbumUserDelete: refreshAccessAlbums,
    });
  });

  const preferences = $derived(authManager.authenticated ? authManager.preferences : undefined);

  /*
   * FL-1836 (owner-approved design, 2026-11-27): the Albums section lists the pinned albums and the
   * ones opened recently on this device instead of the whole tree; the Albums page browses the rest.
   * Pinned albums are A to Z until someone drags one (or moves it with ⌥↑ ⌥↓); from then on that
   * order is kept, and Sort A to Z goes back. Pins and recents whose album this rail cannot see
   * (gone, out of reach, another workspace) are left out.
   */
  // FL-1886: the account's own sidebar choices. Missing (an older server) reads as the usual sidebar.
  const sidebarChoices = $derived(preferences?.sidebar);
  /** FL-2069: Library care is in Settings, so Settings says when something there needs a look. */
  const showsCare = $derived(!!places || !sidebarChoices?.libraryCare);
  const careCount = $derived(showsCare ? careAttention.count : 0);
  $effect(() => {
    void careAttention.resets;
    if (!authManager.authenticated || !showsCare) {
      return;
    }
    // Defer the settings badge refresh slightly so it does not contend with initial page-load queries.
    const timer = setTimeout(() => {
      untrack(() => void careAttention.refresh());
    }, 200);
    return () => clearTimeout(timer);
  });
  const recentAlbumLimit = $derived(
    places
      ? places.layout.recentAlbumsCount
      : sidebarChoices?.recentAlbums === false
        ? 0
        : (sidebarChoices?.recentAlbumsCount ?? USUAL_SIDEBAR.recentAlbumsCount),
  );
  const showAllAlbums = $derived(places ? places.layout.allAlbums : sidebarChoices?.allAlbums !== false);
  /** FL-2069: Your albums lists the first few top-level albums, or every one to sort and nest them here. */
  const albumLimit = $derived(places?.layout.albumsCount ?? sidebarChoices?.albumsCount ?? USUAL_SIDEBAR.albumsCount);
  /** The album moved last stays listed, so it keeps the focus when it lands past the first few. */
  let movedAlbumId = $state<string>();
  const holdsMoved = (node: FrameleafAlbumNode): boolean =>
    node.id === movedAlbumId || node.children.some((child) => holdsMoved(child));
  const listedRoots = $derived(
    capRows(
      albumRoots,
      railSession.allAlbumsShown && albumLimit > 0 ? SIDEBAR_ALL : albumLimit,
      (node) => isCollectionCurrent(node) || holdsMoved(node),
    ),
  );
  const spaceLimit = $derived(
    places
      ? places.layout.spacesCount
      : sidebarChoices?.sharedSpaces === false
        ? 0
        : (sidebarChoices?.spacesCount ?? USUAL_SIDEBAR.spacesCount),
  );
  const listedSpaces = $derived(
    spaceLimit === 0 ? [] : capRows(tree.spaces, spaceLimit, (node) => isSpaceCurrent(node)),
  );
  const albumNodes = $derived(new Map(flattenAlbumTree(tree).map((node) => [node.id, node])));
  const findAlbumNode = (id: string) => albumNodes.get(id);
  // The pins as they will be once any save in flight lands, so a reorder never drops a pin made a moment ago.
  const pinnedIds = $derived($pendingPins ?? preferences?.albums.pinned ?? []);
  const pinnedCustomOrder = $derived(preferences?.albums.pinnedCustomOrder ?? false);
  /** The order on screen while a pinned album is dragged or a new order is being saved. */
  let pinDraft = $state<string[] | null>(null);
  let pinDragId = $state<string | null>(null);
  const pinnedNodes = $derived(
    pinDraft
      ? pinnedInOrder(pinDraft, true, findAlbumNode, $locale ?? undefined)
      : pinnedInOrder(pinnedIds, pinnedCustomOrder, findAlbumNode, $locale ?? undefined),
  );
  const recentNodes = $derived.by(() => {
    const pinned = new Set(pinnedIds);
    return $recentAlbumIds
      .filter((id) => !pinned.has(id))
      .map((id) => albumNodes.get(id))
      .filter((node): node is FrameleafAlbumNode => !!node)
      .slice(0, recentAlbumLimit);
  });
  const savePinOrder = async (shown: string[], focusId?: string) => {
    // Pins this rail cannot see keep their place at the end.
    const order = [...shown, ...pinnedIds.filter((id) => !shown.includes(id))];
    pinDraft = order;
    await savePinnedOrder(order);
    pinDraft = null;
    if (focusId) {
      await tick();
      railElement?.querySelector<HTMLElement>(`a[data-pinned][data-album-id="${CSS.escape(focusId)}"]`)?.focus();
    }
  };
  const finishPinDrag = (dropped: boolean) => {
    if (!pinDragId) {
      return;
    }
    pinDragId = null;
    const shown = pinnedNodes.map(({ id }) => id);
    const saved = pinnedInOrder(pinnedIds, pinnedCustomOrder, findAlbumNode, $locale ?? undefined).map(({ id }) => id);
    if (dropped && shown.join('\n') !== saved.join('\n')) {
      void savePinOrder(shown);
    } else {
      pinDraft = null;
    }
  };
  const pinAttrs = (node: FrameleafAlbumNode) =>
    iconOnly
      ? {}
      : {
          'data-pinned': '',
          draggable: true,
          ondragstart: (event: DragEvent) => {
            event.dataTransfer?.setData('text/plain', node.name);
            if (event.dataTransfer) {
              event.dataTransfer.effectAllowed = 'move';
            }
            pinDraft = pinnedNodes.map(({ id }) => id);
            pinDragId = node.id;
          },
          ondragover: (event: DragEvent) => {
            if (!pinDragId || !pinDraft) {
              return;
            }
            event.preventDefault();
            if (event.dataTransfer) {
              event.dataTransfer.dropEffect = 'move';
            }
            if (pinDragId !== node.id) {
              pinDraft = placePinned(pinDraft, pinDragId, pinDraft.indexOf(node.id));
            }
          },
          ondrop: (event: DragEvent) => {
            if (pinDragId) {
              event.preventDefault();
              finishPinDrag(true);
            }
          },
          ondragend: () => finishPinDrag(false),
          onkeydown: (event: KeyboardEvent) => {
            if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) {
              return;
            }
            event.preventDefault();
            const shown = pinnedNodes.map(({ id }) => id);
            const index = shown.indexOf(node.id) + (event.key === 'ArrowUp' ? -1 : 1);
            if (index >= 0 && index < shown.length) {
              void savePinOrder(placePinned(shown, node.id, index), node.id);
            }
          },
        };
  const shortcutHref = (node: FrameleafAlbumNode) =>
    node.kind === 'space' ? Route.viewAlbum({ id: node.id }) : scopedHref(Route.viewAlbum({ id: node.id }));
  const isShortcutCurrent = (node: FrameleafAlbumNode) =>
    node.kind === 'space' ? isSpaceCurrent(node) : isAlbumCurrent(node);

  const hiddenDestinations = $derived.by(() => {
    const hidden = hiddenRailDestinations(
      sidebarChoices,
      (preferences?.bestPhotos?.enabled ?? true) && (preferences?.bestPhotos?.sidebarWeb ?? true),
    );
    // FL-2069: once the server or the person has a licence there is nothing left to ask; Settings › Supporter thanks them.
    if (authManager.isPurchased) {
      hidden.add('support');
    }
    // All albums stays in the list as the place the pinned and recent albums hang from (`showAllAlbums`).
    hidden.delete('allAlbums');
    return hidden;
  });
  const sections = $derived(
    (
      places?.sections ??
      buildRailSections(
        {
          search: featureFlagsManager.value.search || workspaceScope === LibraryViewScope.Design,
          map: featureFlagsManager.value.map,
          trash: featureFlagsManager.value.trash,
          // Feature preferences are the account's own display choices, never permissions:
          // hiding a destination here does not revoke data or API access.
          recentlyAdded: !!preferences?.recentlyAdded.sidebarWeb,
          people: !!preferences?.people.enabled && preferences.people.sidebarWeb,
          pets: preferences?.pets?.sidebarWeb ?? true,
          memories: !!preferences?.memories.enabled && preferences.memories.sidebarWeb,
          tags: !!preferences?.tags.enabled && preferences.tags.sidebarWeb,
          folders: !!preferences?.folders.enabled && preferences.folders.sidebarWeb,
          sharedLinks: !!preferences?.sharedLinks.enabled && preferences.sharedLinks.sidebarWeb,
          prints: featureFlagsManager.value.prints,
        },
        hiddenDestinations,
        sidebarChoices?.sectionOrder,
      )
    ).filter(({ id, destinations }) => id !== 'shared' || destinations.length > 0 || spaceLimit !== 0),
  );

  /** The list scrolls; the footer's entries stay at the foot of the rail (`sidebar-bottom`). */
  const listSections = $derived(sections.filter(({ id }) => id !== 'footer'));
  const footerDestinations = $derived(sections.find(({ id }) => id === 'footer')?.destinations ?? []);

  const pathname = $derived(page.url.pathname);
  /** UI review 2026-10-30 #8: visible top-bar sections head the phone menu, then Help. */
  const phoneSections = $derived(
    buildPhoneMenuDestinations(
      topNavOptionsFromPreferences(authManager.authenticated ? authManager.preferences : undefined),
    ),
  );
  const openHelp = () => {
    sidebarStore.reset();
    // The closed menu goes inert; Help hands focus back to whatever had it when it opened, so give
    // it the ☰ button rather than an inert row.
    document.querySelector<HTMLButtonElement>(`#${menuButtonId}`)?.focus();
    helpPanel.open = true;
  };
  const appTheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');
  // The icon-only rail applies on desktop only; the mobile sidebar is a full overlay.
  const wantsIconOnly = $derived($sidebarCollapsed && look.canCollapseRail && mediaQueryManager.isFullSidebar);
  /**
   * Collapsing is one gesture (review finding 126): the rail narrows over `--fl-duration` while its
   * labels fade, and only once it is narrow do the rows become icon-only. Taking the labels out at
   * once made the text vanish before the rail had moved. Opening has nothing to wait for. Under
   * Reduce Motion, and wherever nothing animates, the change is immediate.
   */
  let railElement = $state<HTMLElement>();
  let iconOnly = $state(untrack(() => wantsIconOnly));
  let collapsing = $state(false);
  $effect(() => {
    if (!wantsIconOnly) {
      collapsing = false;
      iconOnly = false;
      return;
    }
    if (untrack(() => iconOnly)) {
      return;
    }
    if (prefersReducedMotion() || !canAnimate(untrack(() => railElement))) {
      iconOnly = true;
      return;
    }
    collapsing = true;
    const timer = setTimeout(() => {
      iconOnly = true;
      collapsing = false;
    }, DURATION.spring);
    return () => clearTimeout(timer);
  });
  const isSectionOpen = (id: RailSectionId) =>
    iconOnly || !FOLDABLE_RAIL_SECTIONS.includes(id) || !(shell ? closedLook2Sections : closedSections).includes(id);

  /*
   * FL-707 B2 (LibraryRail.jsx): on short windows the pinned footer hides the end of the list. A
   * "More below" row with a soft edge above it names what is out of sight, scrolls the list when
   * pressed, and goes away at the end. The list (Sidebar's `.fl-sidebar-list`) is the scroller.
   */
  let railScroller = $state<HTMLElement | null>(null);
  let railEnd = $state<HTMLElement>();
  let sectionsBelow = $state<string[]>([]);
  /** The list's first rows are out of sight, so its top edge fades as its end does. */
  let railStart = $state<HTMLElement>();
  let scrolled = $state(false);
  $effect(() => {
    const scroller = railElement?.parentElement;
    const rail = railElement;
    const end = railEnd;
    if (
      !scroller ||
      !rail ||
      !end ||
      typeof IntersectionObserver === 'undefined' ||
      typeof MutationObserver === 'undefined'
    ) {
      return;
    }
    railScroller = scroller;
    let atEnd = true;
    const below = new Map<Element, boolean>();
    const update = () => {
      const headings = [...below].map(([heading, isBelow]) => ({
        label: heading.textContent?.trim() ?? '',
        below: isBelow,
      }));
      const next = railSectionsBelow(atEnd, headings);
      const current = untrack(() => sectionsBelow);
      if (next.length !== current.length || next.some((label, index) => label !== current[index])) {
        sectionsBelow = next;
      }
    };
    // The end marker is "in sight" within a few px of the end; a heading counts as hidden a little early.
    const endObserver = new IntersectionObserver(
      ([entry]) => {
        atEnd = entry.isIntersecting;
        update();
      },
      { root: scroller, rootMargin: `0px 0px ${RAIL_END_SLACK}px 0px` },
    );
    const headingObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          below.set(entry.target, isBelowRoot(entry));
        }
        update();
      },
      { root: scroller, rootMargin: `0px 0px -${RAIL_HEADING_SLACK}px 0px` },
    );
    endObserver.observe(end);
    const startObserver = new IntersectionObserver(([entry]) => (scrolled = !entry.isIntersecting), {
      root: scroller,
      rootMargin: `${RAIL_END_SLACK}px 0px 0px 0px`,
    });
    if (railStart) {
      startObserver.observe(railStart);
    }
    // Sections fold, load and switch to the icon-only rail: keep the observed headings in step.
    const observeHeadings = () => {
      const headings = new Set(rail.querySelectorAll('.fl-heading'));
      for (const heading of below.keys()) {
        if (!headings.has(heading)) {
          headingObserver.unobserve(heading);
          below.delete(heading);
        }
      }
      for (const heading of headings) {
        if (!below.has(heading)) {
          below.set(heading, false);
          headingObserver.observe(heading);
        }
      }
    };
    observeHeadings();
    const mutations = new MutationObserver(observeHeadings);
    mutations.observe(rail, { childList: true, subtree: true });
    return () => {
      endObserver.disconnect();
      startObserver.disconnect();
      headingObserver.disconnect();
      mutations.disconnect();
    };
  });
  const sectionsBelowLabel = $derived(sectionsBelow.filter(Boolean).join(', '));
  const scrollRailForMore = () =>
    railScroller?.scrollBy({
      top: railMoreStep(railScroller.clientHeight),
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });

  const isAlbumCurrent = (node: FrameleafAlbumNode) => pathname.startsWith(Route.viewAlbum({ id: node.id }));
  // A shared space opens in the album (library) view; its people, places and members page counts as "here" too.
  const isSpaceCurrent = (node: FrameleafAlbumNode) =>
    isAlbumCurrent(node) || pathname.startsWith(Route.viewSharedSpace({ id: node.id }));
  const isCollectionCurrent = (collection: FrameleafAlbumNode): boolean =>
    isAlbumCurrent(collection) || collection.children.some((child) => isCollectionCurrent(child));

  // The saved album-tree preference is the default for every collection; a collection
  // the user opens or closes keeps its own state for this session.
  const isCollectionOpen = (id: string) => (flipped.has(id) ? !$albumTreeDropdown : $albumTreeDropdown);
  const toggleCollection = (id: string) => {
    if (flipped.has(id)) {
      flipped.delete(id);
    } else {
      flipped.add(id);
    }
  };

  /* ------------------------------------------------------------------ */
  /* Boards (FL-622): the rail of the Design workspace                    */
  /* ------------------------------------------------------------------ */

  /**
   * In Boards (`/pro`, and a collection opened from it) the rail is Boards' own (prototype
   * `ProWorkspace` rail, README point 1): All items, Images, Videos, Links and Unfiled with counts,
   * the collections as a tree with their own icons, colours and counts, the smart collections
   * saved from the filter bar, and "Get the browser extension" at the foot. On narrower screens the
   * drawer becomes the "Collections and filters" bottom sheet (README point 13).
   */
  const boards = $derived(workspaceScope === LibraryViewScope.Design);
  /** The phone menu's current section (Boards here, also on a Boards collection). */
  const currentSection = $derived(currentPrimaryDestination(appPath(pathname), boards));
  /** 2.0's Boards sidebar and menus (FL-2493), once they have loaded. */
  const two = $derived(boards ? boards2.parts : undefined);
  $effect(() => {
    if (boards && look.isV2) {
      void boards2.load();
    }
  });
  type BoardsItemId = 'all' | 'images' | 'videos' | 'links' | 'fonts' | 'unfiled';
  /** The parameter Boards' Links view sets: the server's `kinds` on library item search. */
  const BOARDS_KINDS_PARAMETER = 'kinds';
  const boardsFilter = (filter: SearchFilter = {}): SearchFilter => ({
    libraryScope: LibraryViewScope.Design,
    ...filter,
  });
  const boardsHref = (filter: SearchFilter) => discoveryUrl({ ...emptyDiscoveryQuery(), filter: boardsFilter(filter) });
  const BOARDS_ITEMS: {
    id: BoardsItemId;
    labelKey: Translations;
    icon: string;
    page: PageIconName;
    href: string;
    filter: SearchFilter;
    kinds?: LibraryItemSearchKind[];
  }[] = [
    {
      id: 'all',
      labelKey: 'frameleaf_boards_all_items',
      icon: mdiViewDashboardOutline,
      page: 'boards',
      href: withBase('/pro'),
      filter: {},
    },
    {
      id: 'images',
      labelKey: 'frameleaf_boards_images',
      icon: mdiImageOutline,
      page: 'images',
      href: boardsHref({ type: { eq: AssetTypeEnum.Image } }),
      filter: { type: { eq: AssetTypeEnum.Image } },
      kinds: [LibraryItemSearchKind.Asset],
    },
    {
      id: 'videos',
      labelKey: 'frameleaf_boards_videos',
      icon: mdiVideoOutline,
      page: 'videos',
      href: boardsHref({ type: { eq: AssetTypeEnum.Video } }),
      filter: { type: { eq: AssetTypeEnum.Video } },
      kinds: [LibraryItemSearchKind.Asset],
    },
    {
      id: 'links',
      labelKey: 'frameleaf_boards_links',
      icon: mdiLinkVariant,
      page: 'sharedLinks',
      href: withBase(`/pro?${new URLSearchParams({ [BOARDS_KINDS_PARAMETER]: LibraryItemSearchKind.Bookmark })}`),
      filter: {},
      kinds: [LibraryItemSearchKind.Bookmark],
    },
    {
      // 2.0's Advanced view; the classic look has this in the Type menu.
      id: 'fonts',
      labelKey: 'frameleaf_boards_fonts',
      icon: mdiFormatFont,
      page: 'fonts',
      href: boardsHref({ type: { eq: AssetTypeEnum.Other } }),
      filter: { type: { eq: AssetTypeEnum.Other } },
      kinds: [LibraryItemSearchKind.Asset],
    },
    {
      id: 'unfiled',
      labelKey: 'frameleaf_pro_unfiled',
      icon: mdiInboxOutline,
      page: 'unfiled',
      href: boardsHref({ hasAlbums: { eq: false } }),
      filter: { hasAlbums: { eq: false } },
    },
  ];

  const boardsLinks = $derived(
    two
      ? BOARDS_ITEMS.filter(({ id }) => look.isAdvanced || id === 'all' || id === 'unfiled')
      : BOARDS_ITEMS.filter(({ id }) => id !== 'fonts'),
  );

  /** How many items each collection holds: Everyday's covers say so instead. */
  const treeCounts = $derived(boards && (!two || look.isAdvanced));
  const onBoardsPage = $derived(/^\/pro(?:\/|$)/.test(appPath(pathname)));
  /** Which of All items, Images, Videos, Links and Unfiled `/pro` is showing, if one. */
  const boardsCurrent = $derived.by((): BoardsItemId | undefined => {
    if (!onBoardsPage) {
      return;
    }
    const url = new URL(page.url.href);
    if (url.searchParams.get(BOARDS_KINDS_PARAMETER) === LibraryItemSearchKind.Bookmark) {
      return 'links';
    }
    const filter = readDiscoveryQuery(url).filter as SearchFilter;
    const type = (filter.type as { eq?: string } | undefined)?.eq;
    if (type === AssetTypeEnum.Image) {
      return 'images';
    }
    if (type === AssetTypeEnum.Video) {
      return 'videos';
    }
    if (two && look.isAdvanced && type === AssetTypeEnum.Other) {
      return 'fonts';
    }
    if (filter.hasAlbums?.eq === false) {
      return 'unfiled';
    }
    if (smartCurrent || filter.albumIds) {
      return;
    }
    return 'all';
  });

  /** Item counts beside All items … Unfiled; a count that cannot be read is simply left out. */
  let boardsCounts = $state<Partial<Record<BoardsItemId, number>>>({});
  let countsRequest = 0;
  const refreshBoardsCounts = async () => {
    const version = ++countsRequest;
    const current = authManager.captureSession();
    const results = await Promise.all(
      boardsLinks.map(async (item) => {
        try {
          const response = await searchLibraryItems({
            libraryItemSearchDto: {
              filter: boardsFilter(item.filter),
              limit: 1,
              ...(item.kinds && { kinds: item.kinds }),
            },
          });
          return [item.id, response.count] as const;
        } catch {
          return [item.id, undefined] as const;
        }
      }),
    );
    if (version === countsRequest && current()) {
      boardsCounts = Object.fromEntries(results.filter(([, count]) => count !== undefined));
    }
  };
  const refreshBoardsCountsSoon = debounce(() => {
    if (boards && authManager.authenticated) {
      void refreshBoardsCounts();
    }
  }, 1000);
  $effect(() => {
    if (boards) {
      void boardsLinks;
      untrack(() => void refreshBoardsCounts());
    } else {
      countsRequest++;
      boardsCounts = {};
    }
  });
  onDestroy(() => {
    countsRequest++;
    refreshBoardsCountsSoon.cancel();
  });
  onDestroy(websocketEvents.on('on_upload_success', refreshBoardsCountsSoon));
  onDestroy(websocketEvents.on('on_asset_delete', refreshBoardsCountsSoon));
  onDestroy(websocketEvents.on('on_asset_trash', refreshBoardsCountsSoon));

  /** Smart collections: the saved searches made in Boards (saved from its filter bar). */
  const smartCollections = $derived(
    savedSearchesStore.list.flatMap((item) => {
      const query = fromSavedSearch(item);
      return query && query.filter.libraryScope === LibraryViewScope.Design
        ? [{ name: item.name, query, href: discoveryUrl(query), color: !!query.filter.color }]
        : [];
    }),
  );
  const smartCurrent = $derived.by(() => {
    if (!onBoardsPage) {
      return;
    }
    const raw = page.url.searchParams.get(DISCOVERY_QUERY_PARAMETER);
    const parsed = raw ? parseDiscoveryQueryText(raw) : undefined;
    if (!parsed?.ok) {
      return;
    }
    const shown = JSON.stringify(parsed.query);
    return smartCollections.find(({ query }) => JSON.stringify(query) === shown)?.name;
  });

  let extensionOpen = $state(false);

  /**
   * Creators (FL-1448): Boards' other area, chosen from the two tabs under the rail's title. Its rail
   * is Home, Subscriptions and the creators grouped by the folder each is filed under (prototype
   * `CreatorsWorkspace`); the page beside it reads the same address.
   */
  const creatorsArea = $derived(boards && isCreatorsArea(new URL(page.url.href)));
  const creatorsWhere = $derived(readCreatorsLocation(new URL(page.url.href)));
  $effect(() => {
    if (creatorsArea) {
      untrack(() => void creatorsStore.ensure());
    }
  });
  const creatorGroups = $derived.by(() => {
    type Group = { id: string; name: string | null; creators: typeof creatorsStore.creators };
    const folders = new Map<string, Group>();
    const loose: Group = { id: '', name: null, creators: [] };
    const albumNames = new Map(albumRecords.map((album) => [album.id, album.albumName]));
    for (const creator of creatorsStore.creators) {
      const id = creator.parentAlbumId;
      const name = id ? (albumNames.get(id) ?? creatorsStore.folderName(id)) : undefined;
      if (!id || !name) {
        loose.creators.push(creator);
        continue;
      }
      const group = folders.get(id) ?? { id, name, creators: [] };
      group.creators.push(creator);
      folders.set(id, group);
    }
    return [...folders.values(), ...(loose.creators.length > 0 ? [loose] : [])];
  });

  /**
   * Boards' "New collection" opens over the page you are on (prototype `NewCollectionDialog`), from
   * the "+" here, Boards' Add menu or a collection's "…" menu, and creates in Boards; you stay put.
   */
  /** Read when Boards' "New collection" opens: the dialog shows each collection as the full album. */
  let boardsAlbums = $state<AlbumResponseDto[]>([]);
  $effect(() => {
    // never the list from before (another account, or before a lock)
    boardsAlbums = [];
    if (!boardsCollectionUi.request) {
      return;
    }
    let left = false;
    void untrack(fullAlbums)
      .then((albums) => {
        if (!left) {
          boardsAlbums = albums;
        }
      })
      .catch(() => {
        // the dialog then offers no collection to put it in; it still creates at the top level
      });
    return () => {
      left = true;
    };
  });
  const boardsCollections = $derived(
    boardsAlbums.filter(
      (album) => album.kind !== AlbumKind.Space && authManager.authenticated && canEdit(album, authManager.user.id),
    ),
  );
  const createBoardsCollection = async (dto: CreateAlbumDto) => {
    const album = await handleCreateAlbumEntry({ ...dto, kind: AlbumKind.Album, libraryScope: LibraryScope.Design });
    if (!album) {
      return false;
    }
    toastManager.primary($t('frameleaf_albums_created', { values: { name: album.albumName } }));
    await refreshAlbums();
    return true;
  };
  /** An Eagle import carrying on with its dialog hidden (prototype `EagleStatus`). */
  const eagleRunning = $derived(
    eagleImportUi.run && (eagleImportUi.run.state === 'running' || eagleImportUi.run.state === 'stopping')
      ? eagleImportUi.run
      : undefined,
  );

  /**
   * Narrower screens: the drawer is a bottom sheet in Boards. The sheet is the production sidebar
   * restyled (it keeps the focus trap, Escape and click-outside), keyed on the document so the
   * layout's own column is left alone everywhere else.
   */
  $effect(() => {
    if (!browser) {
      return;
    }
    const root = document.documentElement;
    if (boards) {
      root.dataset.flBoardsRail = '';
    } else {
      delete root.dataset.flBoardsRail;
    }
    return () => {
      delete root.dataset.flBoardsRail;
    };
  });
</script>

{#snippet renameRow(node: FrameleafAlbumNode, nested: boolean)}
  <div class="fl-link fl-renaming" class:fl-nested={nested}>
    <AlbumMark icon={node.icon} color={node.color} kind={shell ? node.kind : undefined} size="1.25em" class="fl-icon" />
    <input
      class="fl-rename"
      value={node.name}
      aria-label={$t('frameleaf_albums_rename_label', { values: { name: node.name } })}
      use:renameField={node}
    />
  </div>
{/snippet}

<!-- 2.0 draws a page with an icon of our own; the classic look keeps its Material one. -->
{#snippet rowIcon(icon: string, page?: PageIconName)}
  {#if shell && page}
    <shell.PageIcon name={page} class="fl-icon" />
  {:else}
    <Icon {icon} size="1.25em" aria-hidden={true} class="fl-icon" />
  {/if}
{/snippet}

{#snippet railLink(
  label: string,
  icon: string | FrameleafAlbumNode,
  href: string,
  current: boolean,
  nested: boolean,
  attrs?: Record<string, unknown>,
  zone = '',
  badge?: string,
  /** What the badge counts, said and shown on hover, when it is not about the link itself. */
  badgeLabel?: string,
  page?: PageIconName,
)}
  <!-- Only the row whose menu was opened: two rename fields for one album would blur each other shut. -->
  {#if typeof icon !== 'string' && renaming === icon.id && renameZone === zone}
    {@render renameRow(icon, nested && !iconOnly)}
  {:else}
    <a
      {href}
      class="fl-link"
      class:fl-nested={nested && !iconOnly}
      class:fl-current={current}
      aria-current={current ? 'page' : undefined}
      title={iconOnly || nested ? label : undefined}
      aria-label={iconOnly ? (badge ? `${label} (${badgeLabel ?? badge})` : label) : undefined}
      data-album-id={typeof icon === 'string' ? undefined : icon.id}
      data-sveltekit-preload-data="hover"
      {...attrs ?? (typeof icon === 'string' ? {} : moveAttrs(icon))}
      class:fl-dragging={typeof icon !== 'string' && (dragId === icon.id || pinDragId === icon.id)}
      class:fl-photo-drop={typeof icon !== 'string' && photoDropId === icon.id}
      class:fl-no-photos={typeof icon !== 'string' && refusesPhotos(icon.id)}
      data-drop={typeof icon === 'string' ? undefined : dropClass(icon.id) || undefined}
    >
      {#if typeof icon === 'string'}
        {@render rowIcon(icon, page)}
      {:else}
        <AlbumMark
          icon={icon.icon}
          color={icon.color}
          kind={shell || icon.kind === 'space' ? icon.kind : undefined}
          size="1.25em"
          class="fl-icon"
        />
      {/if}
      {#if !iconOnly}<span class="fl-label">{label}</span>{/if}
      {#if !iconOnly && badge && badgeLabel}
        <small class="fl-count fl-attention" title={badgeLabel}>
          <span aria-hidden="true">{badge}</span><span class="sr-only">{badgeLabel}</span>
        </small>
      {:else if !iconOnly && badge}
        <small class="fl-count">{badge}</small>
      {:else if treeCounts && typeof icon !== 'string' && !iconOnly}
        <small class="fl-count">{icon.itemCount}</small>
      {/if}
    </a>
  {/if}
{/snippet}

{#snippet destinationLink(destination: RailDestination, extra?: Record<string, unknown>, inFooter = false)}
  {@const isLocked = destination.id === 'locked'}
  {@const revealed = isLocked && sessionAccess.isElevated}
  {@const icon = revealed ? mdiLockOpenVariantOutline : destination.icon}
  {@const ownIcon = revealed ? 'unlocked' : destination.id}
  {#if inFooter && places && isLocked}
    {@const lockLabel = revealed ? $t('frameleaf_locked_hide_content') : $t('frameleaf_locked_unlock_content')}
    <button
      type="button"
      class="fl-link"
      class:fl-locked-revealed={revealed}
      title={lockLabel}
      aria-label={lockLabel}
      aria-pressed={revealed}
      disabled={sessionAccess.isSessionLoading}
      {...places.isPage(destination.id) ? places.pageAttrs(destination.id, iconOnly) : {}}
      onclick={() => {
        sidebarStore.reset();
        sessionAccess.toggleSession?.();
      }}
    >
      {@render rowIcon(icon, ownIcon)}
      {#if !iconOnly}
        <span class="fl-label">{revealed ? $t('frameleaf_locked_revealed_short') : $t('frameleaf_locked')}</span>
      {/if}
    </button>
  {:else}
    {@const attrs = places
      ? places.isPage(destination.id)
        ? { ...places.pageAttrs(destination.id, iconOnly), title: $t(destination.labelKey) }
        : destination.id === 'library' || destination.id === 'settings'
          ? { 'data-fixed': destination.id, ...(inFooter && { title: $t(destination.labelKey) }) }
          : extra
      : undefined}
    {@render railLink(
      $t(destination.labelKey),
      icon,
      destination.href,
      isDestinationCurrent(new URL(page.url.href), destination) &&
        !(shell && savedSearchOpen && destination.id === 'library'),
      false,
      revealed ? { ...attrs, 'data-locked-revealed': '' } : attrs,
      '',
      destination.id === 'feed'
        ? feedUnseen.badge
        : destination.id === 'settings' && careCount > 0
          ? formatUnseenBadge(careCount)
          : undefined,
      destination.id === 'settings' ? $t('frameleaf_rail_care_attention', { values: { count: careCount } }) : undefined,
      ownIcon,
    )}
  {/if}
{/snippet}

{#snippet albumBranch(node: FrameleafAlbumNode, zone = '', attrs?: Record<string, unknown>, depth = 0)}
  {#if node.children.length > 0 || node.kind === 'collection'}
    <!-- A pinned album opens and closes on its own, apart from its row in the tree. -->
    {@const openKey = zone + node.id}
    <!-- 2.0 indents by depth; past the seventh level the name needs the room more. -->
    <div class="nested-branch" style:--depth={shell ? Math.min(depth, 7) : undefined}>
      <div class="fl-branch" class:fl-current={isCollectionCurrent(node)}>
        <!-- The twisty only opens the branch; the node keeps its own page,
                   so every album and node stays reachable from the rail. -->
        <button
          type="button"
          class="fl-twisty"
          aria-label={$t(
            isCollectionOpen(openKey) ? 'frameleaf_rail_collapse_collection' : 'frameleaf_rail_expand_collection',
            { values: { name: node.name } },
          )}
          aria-expanded={isCollectionOpen(openKey)}
          onclick={() => toggleCollection(openKey)}
        >
          <!-- One chevron that turns, in step with the section headings. -->
          <Icon icon={mdiChevronRight} size="1em" aria-hidden={true} class="fl-chevron" />
        </button>
        {#if renaming === node.id && renameZone === zone}
          {@render renameRow(node, false)}
        {:else}
          <a
            href={scopedHref(Route.viewAlbum({ id: node.id }))}
            class="fl-link"
            aria-current={isAlbumCurrent(node) ? 'page' : undefined}
            data-album-id={node.id}
            data-sveltekit-preload-data="hover"
            class:fl-photo-drop={photoDropId === node.id}
            class:fl-no-photos={refusesPhotos(node.id)}
            {...attrs ?? moveAttrs(node)}
            class:fl-dragging={dragId === node.id || (!!attrs && pinDragId === node.id)}
            data-drop={dropClass(node.id) || undefined}
          >
            <AlbumMark
              icon={node.icon}
              color={node.color}
              kind={shell ? node.kind : undefined}
              size="1.25em"
              class="fl-icon"
            />
            <span class="fl-label" title={node.name}>{node.name}</span>
            {#if treeCounts}<small class="fl-count">{node.itemCount}</small>{/if}
          </a>
        {/if}
      </div>
      {#if isCollectionOpen(openKey)}
        {#each node.children as album (album.id)}
          {@render albumBranch(album, zone, undefined, depth + 1)}
        {/each}
      {/if}
    </div>
  {:else if attrs}
    {@render shortcutLink(node, attrs, zone)}
  {:else}
    {@render albumLink(node, zone)}
  {/if}
{/snippet}

{#snippet shortcutLink(node: FrameleafAlbumNode, attrs: Record<string, unknown>, zone: string)}
  {@render railLink(node.name, node, shortcutHref(node), isShortcutCurrent(node), true, attrs, zone)}
{/snippet}

{#snippet albumLink(node: FrameleafAlbumNode, zone = '')}
  {@render railLink(
    node.name,
    node,
    scopedHref(Route.viewAlbum({ id: node.id })),
    isAlbumCurrent(node),
    true,
    undefined,
    zone,
  )}
{/snippet}

{#snippet spaceLink(node: FrameleafAlbumNode)}
  {@render railLink(node.name, node, Route.viewAlbum({ id: node.id }), isSpaceCurrent(node), true)}
{/snippet}

{#snippet pinnedAndRecent()}
  <!-- FL-1836: Pinned, then Recent; the collapsed rail keeps the rows as icons (named on hover). -->
  {#if pinnedNodes.length > 0}
    {#if !iconOnly}
      <div class="fl-subhead-row">
        <h3 class="fl-subhead">{$t('frameleaf_rail_pinned')}</h3>
        {#if pinnedCustomOrder}
          <button type="button" class="fl-subhead-action" onclick={() => void sortPinnedByName()}>
            {$t('frameleaf_rail_sort_az')}
          </button>
        {/if}
      </div>
      <p class="sr-only">{$t('frameleaf_rail_pinned_hint')}</p>
    {/if}
    {#each pinnedNodes as node (node.id)}
      <!-- A pinned album opens like its row in the tree, with the albums inside it. -->
      <div class="fl-album-rows" data-rail-zone="pin:{node.id}">
        {#if iconOnly || node.kind === 'space'}
          {@render shortcutLink(node, pinAttrs(node), `pin:${node.id}`)}
        {:else}
          {@render albumBranch(node, `pin:${node.id}`, pinAttrs(node))}
        {/if}
      </div>
    {/each}
  {/if}
  {#if recentNodes.length > 0}
    {#if !iconOnly}<h3 class="fl-subhead">{$t('frameleaf_rail_recent')}</h3>{/if}
    <div data-rail-zone="recent">
      {#each recentNodes as node (node.id)}
        {@render shortcutLink(node, {}, 'recent')}
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet yourAlbums(destination: RailDestination)}
  <!--
    The albums, nested as on the Albums page: the place to move albums by dragging and to drop
    photos on any of them. FL-2069: the first few unless the account lists every one; the
    open album is always among them.
  -->
  {#if !iconOnly}
    {@const listAlbums = albumLimit !== 0 && albumRoots.length > 0}
    {#if listAlbums && !shell}<h3 class="fl-subhead">{$t('frameleaf_rail_your_albums')}</h3>{/if}
    {#if showAllAlbums}
      <!-- FL-2142: right-clicking All albums opens the Albums menu: what can be made, and Sort albums. -->
      <div data-rail-create="albums">{@render destinationLink(destination, topLevelAttrs())}</div>
    {/if}
    {#if listAlbums}
      <div class="fl-tree fl-album-rows" role="group" aria-label={$t('frameleaf_rail_your_albums')}>
        <p class="sr-only">{$t('frameleaf_rail_move_hint')}</p>
        {#each listedRoots as node (node.id)}
          {@render albumBranch(node)}
        {/each}
      </div>
      {#if albumLimit !== SIDEBAR_ALL && albumRoots.length > albumLimit}
        <button
          type="button"
          class="fl-link fl-show-all"
          aria-expanded={railSession.allAlbumsShown}
          onclick={() => (railSession.allAlbumsShown = !railSession.allAlbumsShown)}
        >
          <Icon
            icon={railSession.allAlbumsShown ? mdiChevronUp : mdiChevronDown}
            size="1.25em"
            aria-hidden={true}
            class="fl-icon"
          />
          <span class="fl-label">
            {railSession.allAlbumsShown
              ? $t('frameleaf_eagle_show_fewer')
              : $t('frameleaf_albums_show_all', { values: { count: albumRoots.length } })}
          </span>
        </button>
      {/if}
    {/if}
  {/if}
{/snippet}

{#snippet boardsSheetHead()}
  <!-- Narrower screens: the drawer is the "Collections and filters" sheet, with its own close. -->
  <div class="fl-boards-sheet-head">
    <h2>{$t('frameleaf_boards_collections_and_filters')}</h2>
    <button type="button" class="fl-rail-toggle" aria-label={$t('close')} onclick={() => sidebarStore.reset()}>
      <Icon icon={mdiClose} size="18" aria-hidden={true} />
    </button>
  </div>
{/snippet}

{#snippet boardsList()}
  <!-- Boards' two areas (prototype `AreaTabs`): Items is everything Boards had; Creators is FL-1448. -->
  {#if iconOnly}
    <nav class="fl-section" aria-label={$t('frameleaf_creators_areas')}>
      <!-- 2.0 lists the kinds of item under this, and All items there is the same page -->
      {#if !two || creatorsArea}
        {@render railLink(
          $t('frameleaf_creators_items'),
          mdiViewGridOutline,
          withBase('/pro'),
          !creatorsArea,
          false,
          undefined,
          '',
          undefined,
          undefined,
          'boards',
        )}
      {/if}
      {@render railLink(
        $t('frameleaf_creators_title'),
        mdiAccountGroupOutline,
        creatorsHref(),
        creatorsArea && (!two || (!creatorsWhere.creator && creatorsWhere.view === 'home')),
        false,
        undefined,
        '',
        undefined,
        undefined,
        'creators',
      )}
    </nav>
    <div class="fl-heading fl-heading-rule" aria-hidden="true"></div>
  {:else}
    <nav class="fl-area" aria-label={$t('frameleaf_creators_areas')}>
      <a href={withBase('/pro')} aria-current={creatorsArea ? undefined : 'page'}>
        <Icon icon={mdiViewGridOutline} size="16" aria-hidden={true} />{$t('frameleaf_creators_items')}
      </a>
      <a href={creatorsHref()} aria-current={creatorsArea ? 'page' : undefined}>
        <Icon icon={mdiAccountGroupOutline} size="16" aria-hidden={true} />{$t('frameleaf_creators_title')}
      </a>
    </nav>
  {/if}
  {#if creatorsArea}
    {@render creatorsList()}
  {:else}
    {@render boardsItems()}
  {/if}
{/snippet}

{#snippet creatorRow(creator: MediaCreatorResponseDto)}
  {@const current = creatorsWhere.creator === creator.id}
  <a
    href={creatorsHref({ creator: creator.id })}
    data-creator-menu={creator.id}
    class="fl-link fl-creator"
    class:fl-current={current}
    aria-current={current ? 'page' : undefined}
    title={creator.name}
    aria-label={iconOnly ? creator.name : undefined}
  >
    <CreatorAvatar {creator} size={24} />
    {#if !iconOnly}
      <span class="fl-label">{creator.name}</span>
      <PlatformMark platform={creatorPlatform(creator.provider, creator.url)} provider={creator.provider} size={13} />
      {#if creatorState(creator) === 'attention'}
        <span class="fl-creator-warn">
          <Icon icon={mdiAlertCircleOutline} size="16" aria-hidden={true} />
          <span class="sr-only">{$t('frameleaf_creators_needs_you')}</span>
        </span>
      {:else if creator.newCount > 0}
        <small class="fl-count fl-creator-new">
          <span aria-hidden="true">{creator.newCount}</span>
          <span class="sr-only">{$t('frameleaf_creators_new_count', { values: { count: creator.newCount } })}</span>
        </small>
      {/if}
    {/if}
  </a>
{/snippet}

{#snippet connectedSites(label = $t('frameleaf_boards_media_connections'))}
  <button
    type="button"
    class="fl-link"
    title={iconOnly ? label : undefined}
    aria-label={iconOnly ? label : undefined}
    aria-haspopup="dialog"
    disabled={creatorsStore.status !== 'ready'}
    onclick={() => (creatorsStore.connectionsOpen = true)}
  >
    {@render rowIcon(mdiAccountKeyOutline, 'connectedSites')}
    {#if !iconOnly}
      <span class="fl-label">{label}</span>
      {#if creatorsStore.connected.length > 0}
        <small class="fl-count">{creatorsStore.connected.length}</small>
      {/if}
    {/if}
  </button>
{/snippet}

{#snippet creatorsList()}
  {@const home = !creatorsWhere.creator && creatorsWhere.view === 'home'}
  {@const subscriptions = !creatorsWhere.creator && creatorsWhere.view === 'subscriptions'}
  {@const downloads = !creatorsWhere.creator && creatorsWhere.view === 'downloads'}
  <nav class="fl-section" aria-label={$t('frameleaf_creators_title')}>
    <!-- 2.0 has this page once: folded, it is the icon of Creators above -->
    {#if !two}
      <a
        href={creatorsHref()}
        class="fl-link"
        class:fl-current={home}
        aria-current={home ? 'page' : undefined}
        title={iconOnly ? $t('frameleaf_creators_home') : undefined}
        aria-label={iconOnly ? $t('frameleaf_creators_home') : undefined}
      >
        <Icon icon={mdiHomeOutline} size="1.25em" aria-hidden={true} class="fl-icon" />
        {#if !iconOnly}
          <span class="fl-label">{$t('frameleaf_creators_home')}</span>
          {#if creatorsStore.newCount > 0}
            <small class="fl-count"
              >{$t('frameleaf_creators_new_count', { values: { count: creatorsStore.newCount } })}</small
            >
          {/if}
        {/if}
      </a>
    {/if}
    <a
      href={creatorsHref({ view: 'subscriptions' })}
      class="fl-link"
      class:fl-current={subscriptions}
      aria-current={subscriptions ? 'page' : undefined}
      title={iconOnly ? $t('frameleaf_creators_subscriptions') : undefined}
      aria-label={iconOnly ? $t('frameleaf_creators_subscriptions') : undefined}
    >
      {@render rowIcon(mdiRss, 'subscriptions')}
      {#if !iconOnly}
        <span class="fl-label">{$t('frameleaf_creators_subscriptions')}</span>
        <small class="fl-count">{creatorsStore.following.length}</small>
      {/if}
    </a>
    <a
      href={creatorsHref({ view: 'downloads' })}
      class="fl-link"
      class:fl-current={downloads}
      aria-current={downloads ? 'page' : undefined}
      title={iconOnly ? $t('frameleaf_creators_downloads') : undefined}
      aria-label={iconOnly ? $t('frameleaf_creators_downloads') : undefined}
    >
      {@render rowIcon(mdiProgressDownload, 'downloads')}
      {#if !iconOnly}
        <span class="fl-label">{$t('frameleaf_creators_downloads')}</span>
        {#if creatorsDownloads.needs > 0}
          <small class="fl-count">
            {$t('frameleaf_creators_tray_needs', { values: { count: creatorsDownloads.needs } })}
          </small>
        {/if}
      {/if}
    </a>
  </nav>
  {#each creatorGroups as group (group.id)}
    {@const name = group.name ?? $t('frameleaf_creators_not_in_folder')}
    {#if iconOnly}
      <div class="fl-heading fl-heading-rule" aria-hidden="true"></div>
    {:else}
      <div class="fl-heading"><h2>{name}</h2></div>
    {/if}
    <nav class="fl-section" aria-label={name}>
      {#each group.creators as creator (creator.id)}
        {@render creatorRow(creator)}
      {/each}
    </nav>
  {/each}
{/snippet}

{#snippet boardsItems()}
  <nav class="fl-section" aria-label={$t('frameleaf_boards_items')}>
    {#each boardsLinks as item (item.id)}
      {@const current = boardsCurrent === item.id}
      <a
        href={item.href}
        class="fl-link"
        class:fl-current={current}
        aria-current={current ? 'page' : undefined}
        title={iconOnly ? $t(item.labelKey) : undefined}
        aria-label={iconOnly ? $t(item.labelKey) : undefined}
        data-sveltekit-preload-data="hover"
      >
        {@render rowIcon(item.icon, item.page)}
        {#if !iconOnly}
          <span class="fl-label">{$t(item.labelKey)}</span>
          {#if boardsCounts[item.id] !== undefined}<small class="fl-count">{boardsCounts[item.id]}</small>{/if}
        {/if}
      </a>
    {/each}
  </nav>

  {#if iconOnly}
    <div class="fl-heading fl-heading-rule" aria-hidden="true"></div>
  {:else}
    <div class="fl-heading">
      <h2>{$t('frameleaf_boards_collections')}</h2>
      <button
        type="button"
        class="fl-action"
        title={$t('frameleaf_boards_new_collection')}
        aria-label={$t('frameleaf_boards_new_collection')}
        onclick={() => boardsCollectionUi.newCollection(null)}
      >
        <Icon icon={mdiPlus} size="1em" aria-hidden={true} />
      </button>
    </div>
  {/if}
  <div class="fl-section fl-boards-tree" role="group" aria-label={$t('frameleaf_boards_collections')}>
    {#if iconOnly}
      {#each albumRoots as node (node.id)}
        {@render railLink(
          node.name,
          node,
          scopedHref(Route.viewAlbum({ id: node.id })),
          isCollectionCurrent(node),
          false,
        )}
      {/each}
    {:else}
      {#each albumRoots as node (node.id)}
        {@render albumBranch(node)}
      {:else}
        <p class="fl-empty">{$t('frameleaf_boards_no_collections')}</p>
      {/each}
    {/if}
  </div>

  {#if smartCollections.length > 0}
    {#if iconOnly}
      <div class="fl-heading fl-heading-rule" aria-hidden="true"></div>
    {:else}
      <div class="fl-heading"><h2>{$t('frameleaf_boards_smart_collections')}</h2></div>
    {/if}
    <nav class="fl-section" aria-label={$t('frameleaf_boards_smart_collections')}>
      {#each smartCollections as smart (smart.name)}
        {@const current = smartCurrent === smart.name}
        <a
          href={smart.href}
          class="fl-link"
          class:fl-current={current}
          aria-current={current ? 'page' : undefined}
          title={iconOnly ? smart.name : undefined}
          aria-label={iconOnly ? smart.name : undefined}
        >
          {@render rowIcon(smart.color ? mdiPaletteOutline : mdiFilterVariant, smart.color ? 'create' : 'smart')}
          {#if !iconOnly}<span class="fl-label">{smart.name}</span>{/if}
        </a>
      {/each}
    </nav>
  {/if}
{/snippet}

{#snippet railHeader({ collapsed, toggle }: { collapsed: boolean; toggle: () => void })}
  <!--
    LibraryRail.jsx `rail-header`: the "Library" label and the double-chevron toggle (desktop). The
    landmark is already named "Library navigation", so the label is for the eye only.
  -->
  <div
    class="frameleaf fl-rail-header"
    class:fl-icon-only={collapsed && iconOnly}
    class:is-collapsing={collapsing}
    class:is-boards={boards}
    data-theme={appTheme}
  >
    {#if !iconOnly && boards && !shell}
      <!-- Boards' rail title with its "Free" badge (prototype .pro-rail-title). -->
      <span class="fl-rail-title fl-rail-text fl-boards-title">
        <span aria-hidden="true">{$t('frameleaf_pro_title')}</span>
        <span class="fl-free" title={$t('frameleaf_boards_free_hint')}>{$t('frameleaf_boards_free')}</span>
      </span>
    {:else if !iconOnly && shell}
      <shell.ViewSwitch />
    {:else if !iconOnly}
      <span class="fl-rail-title fl-rail-text" aria-hidden="true">{$t('library')}</span>
    {/if}
    {#if look.canCollapseRail}
      <button
        type="button"
        class="fl-rail-toggle"
        aria-expanded={!collapsed}
        aria-label={collapsed ? $t('frameleaf_rail_expand') : $t('frameleaf_rail_collapse')}
        title={collapsed ? $t('frameleaf_rail_expand') : $t('frameleaf_rail_collapse')}
        onclick={toggle}
      >
        <Icon icon={collapsed ? mdiChevronDoubleRight : mdiChevronDoubleLeft} size="18" aria-hidden={true} />
      </button>
    {/if}
    <!-- The ☰ drawer (prototype phone menu): the same header, and « closes the drawer. -->
    <button
      type="button"
      class="fl-rail-toggle fl-drawer-close"
      aria-label={$t('close')}
      title={$t('close')}
      onclick={() => sidebarStore.reset()}
    >
      <Icon icon={mdiChevronDoubleLeft} size="18" aria-hidden={true} />
    </button>
  </div>
{/snippet}

{#snippet eagleStatus(run: NonNullable<typeof eagleRunning>)}
  {@const percent = eaglePercent(run)}
  <button
    type="button"
    class="fl-link fl-eagle-status"
    title={iconOnly ? $t('frameleaf_eagle_status_running') : undefined}
    aria-label={iconOnly ? $t('frameleaf_eagle_status_running') : undefined}
    aria-haspopup="dialog"
    onclick={() => eagleImportUi.show()}
  >
    <Icon icon={mdiImport} size="1.25em" aria-hidden={true} class="fl-icon" />
    {#if !iconOnly}
      <span class="fl-label fl-eagle-label">
        {$t('frameleaf_eagle_status_running')}
        <span
          class="fl-eagle-bar"
          role="progressbar"
          aria-label={$t('frameleaf_eagle_status_label')}
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}><span style:width="{percent}%"></span></span
        >
      </span>
      <small class="fl-count">{percent}%</small>
    {/if}
  </button>
{/snippet}

{#snippet railFooter()}
  <div
    class="frameleaf fl-rail-footer"
    class:fl-icon-only={iconOnly}
    class:is-collapsing={collapsing}
    data-theme={appTheme}
  >
    {#if sectionsBelow.length > 0}
      <!-- FL-707 B2: styled as a rail row; the soft edge above it reads as "the list goes on". -->
      <div class="fl-rail-more-wrap">
        <button
          type="button"
          class="fl-link fl-rail-more"
          aria-label={sectionsBelowLabel
            ? $t('frameleaf_rail_more_below_named', { values: { sections: sectionsBelowLabel } })
            : $t('frameleaf_rail_more_below')}
          title={sectionsBelowLabel
            ? $t('frameleaf_rail_more_below_named', { values: { sections: sectionsBelowLabel } })
            : $t('frameleaf_rail_more_below')}
          onclick={scrollRailForMore}
        >
          <Icon icon={mdiChevronDown} size="1.25em" aria-hidden={true} class="fl-icon" />
          {#if !iconOnly}<span class="fl-label">{sectionsBelowLabel || $t('frameleaf_rail_more_below')}</span>{/if}
        </button>
      </div>
    {/if}
    {#if two}
      <!-- 2.0 has Add from the web, Import and the extension in the page's Add menu, and Connected sites above, where
        the sidebar is not folded to icons. -->
      {#if eagleRunning}{@render eagleStatus(eagleRunning)}{/if}
      {#if iconOnly && creatorsArea}{@render connectedSites()}{/if}
    {:else if creatorsArea}
      <a
        href={creatorsHref()}
        class="fl-link"
        title={iconOnly ? $t('frameleaf_creators_add_from_web') : undefined}
        aria-label={iconOnly ? $t('frameleaf_creators_add_from_web') : undefined}
        onclick={() => creatorsStore.focusAdd++}
      >
        <Icon icon={mdiLinkVariantPlus} size="1.25em" aria-hidden={true} class="fl-icon" />
        {#if !iconOnly}<span class="fl-label">{$t('frameleaf_creators_add_from_web')}</span>{/if}
      </a>
      {@render connectedSites()}
    {:else if boards}
      {#if eagleRunning}
        {@render eagleStatus(eagleRunning)}
      {/if}
      <button
        type="button"
        class="fl-link"
        title={iconOnly ? $t('frameleaf_eagle_import_open') : undefined}
        aria-label={iconOnly ? $t('frameleaf_eagle_import_open') : undefined}
        aria-haspopup="dialog"
        onclick={() => eagleImportUi.show()}
      >
        <Icon icon={mdiImport} size="1.25em" aria-hidden={true} class="fl-icon" />
        {#if !iconOnly}<span class="fl-label">{$t('frameleaf_eagle_import_open')}</span>{/if}
      </button>
      <button
        type="button"
        class="fl-link"
        title={$t('frameleaf_boards_get_extension')}
        aria-label={$t('frameleaf_boards_get_extension')}
        aria-haspopup="dialog"
        onclick={() => (extensionOpen = true)}
      >
        <Icon icon={mdiPuzzleOutline} size="1.25em" aria-hidden={true} class="fl-icon" />
        <!-- The 228px rail fits the short label; the full one stays the accessible name. -->
        {#if !iconOnly}<span class="fl-label">{$t('frameleaf_boards_get_extension_short')}</span>{/if}
      </button>
    {/if}
    {#each footerDestinations as destination (destination.id)}
      {@render destinationLink(destination, undefined, true)}
    {/each}
  </div>
{/snippet}

<svelte:document oncontextmenu={onRailContextMenu} onkeydown={onRailKeydown} />

<Sidebar ariaLabel={$t('frameleaf_rail_navigation')} header={railHeader} footer={railFooter}>
  <!-- svelte-ignore a11y_no_static_element_interactions (a drop target for the mouse; the keyboard has Add to album) -->
  <div
    bind:this={railElement}
    ondragover={onRailDragOver}
    ondragenter={(event) => places && photoRow(event) && event.preventDefault()}
    ondragleave={() => (photoDropId = null)}
    ondrop={onPhotoDrop}
    data-photo-drop={photoDropId ?? undefined}
    class="frameleaf fl-rail"
    class:fl-icon-only={iconOnly}
    class:is-collapsing={collapsing}
    data-theme={appTheme}
  >
    <div bind:this={railStart} class="fl-rail-start" aria-hidden="true"></div>
    <div class="fl-rail-fade" class:is-on={scrolled} aria-hidden="true"></div>
    <!-- Phones only (≤700px): the top bar has no section tabs, so the sections open from here. -->
    {#if !iconOnly}
      <div class="fl-phone-sections" role="group" aria-label={$t('frameleaf_primary_navigation')}>
        {#if places}
          <!-- Boards' own list starts with Boards, so it is not here a second time. -->
          {#each places.phone.filter(({ id }) => !two || id !== 'boards') as destination (destination.id)}
            {@render destinationLink(destination)}
          {/each}
        {:else}
          {#each phoneSections.filter(({ id }) => !two || id !== 'pro') as section (section.id)}
            {@render railLink($t(section.labelKey), section.icon, section.href, currentSection === section.id, false)}
          {/each}
        {/if}
        <button type="button" class="fl-link" aria-haspopup="dialog" onclick={openHelp}>
          <Icon icon={mdiHelpCircleOutline} size="1.25em" aria-hidden={true} class="fl-icon" />
          <span class="fl-label">{$t('frameleaf_help_panel_open')}</span>
        </button>
      </div>
    {/if}
    {#if boards}
      {@render boardsSheetHead()}
      {#if two && !iconOnly}
        <two.BoardsRail
          link={railLink}
          branch={albumBranch}
          {creatorRow}
          connected={connectedSites}
          items={boardsLinks}
          counts={boardsCounts}
          current={boardsCurrent}
          roots={albumRoots}
          topLevel={topLevelAttrs()}
          {creatorsArea}
          where={creatorsWhere}
          groups={creatorGroups}
          smart={smartCollections}
          {smartCurrent}
        />
      {:else}
        {@render boardsList()}
      {/if}
    {:else}
      {#each listSections as section (section.id)}
        {#if section.labelKey && iconOnly}
          <!-- `.sidebar.rail-collapsed .nav-heading`: the icon-only rail keeps a hairline per section. -->
          <div class="fl-heading fl-heading-rule" aria-hidden="true"></div>
        {:else if section.labelKey}
          {@const create = SECTION_CREATE[section.id]}
          <div
            class="fl-heading"
            data-rail-create={create ? section.id : undefined}
            {...places?.headingAttrs(section.id as SidebarSection)}
          >
            <!-- The heading folds its section away (LibraryRail.jsx `heading`). -->
            <h2>
              <button
                type="button"
                class="fl-heading-toggle"
                aria-expanded={isSectionOpen(section.id)}
                aria-controls="fl-rail-section-{section.id}"
                onclick={() => foldSection(section.id)}
              >
                {$t(section.labelKey)}
                <Icon icon={mdiChevronDown} size="14" aria-hidden={true} class="fl-heading-chevron" />
              </button>
            </h2>
            {#if create}
              <a
                class="fl-action"
                href={scopedHref(create.href)}
                title={$t(create.labelKey)}
                aria-label={$t(create.labelKey)}
                data-sveltekit-preload-data="hover"
              >
                <Icon icon={mdiPlus} size="1em" aria-hidden={true} />
              </a>
            {/if}
          </div>
        {/if}

        <!--
        The section folds with its chevron: the wrapper's one grid row runs between 1fr and 0fr, and
        a closed section is inert and hidden once the fold has finished, so it keeps no tab stops.
      -->
        <div class="fl-fold" data-open={isSectionOpen(section.id)}>
          <div
            class="fl-section"
            id="fl-rail-section-{section.id}"
            inert={!isSectionOpen(section.id)}
            aria-hidden={isSectionOpen(section.id) ? undefined : 'true'}
          >
            {#if section.id === 'shared'}
              <!--
                No partner entry here (FL-1870): a partner's photos arrive in the viewer's own Library
                (FL-326), so there is no separate library to open. The Sharing page lists partners.
              -->
              {#each listedSpaces as space (space.id)}
                {@render spaceLink(space)}
              {/each}
            {/if}
            {#each section.destinations as destination (destination.id)}
              <!-- With the rail open, All albums heads Your albums, below the shortcuts. -->
              {#if destination.id !== 'allAlbums' || (iconOnly && showAllAlbums)}
                {@render destinationLink(destination)}
              {/if}

              {#if destination.id === 'allAlbums'}
                {#if shell}
                  {@render yourAlbums(destination)}
                  {@render pinnedAndRecent()}
                {:else}
                  {@render pinnedAndRecent()}
                  {@render yourAlbums(destination)}
                {/if}
                <!-- LibraryRail.jsx: saved searches follow the albums, at the end of Albums. -->
                <RailSavedSearches {iconOnly} bind:current={savedSearchOpen} />
              {/if}
            {/each}
          </div>
        </div>
      {/each}
    {/if}

    {@render children?.()}
    <!-- FL-707 B2: marks the end of the list for the "More below" row. -->
    <div bind:this={railEnd} class="fl-rail-end" aria-hidden="true"></div>
  </div>
</Sidebar>

<RailAlbumMenu
  bind:this={railMenu}
  albums={albumRecords}
  {fullAlbums}
  onRename={(id) => (renaming = id)}
  onRefresh={() => refreshAlbums()}
  libraryScope={workspaceScope}
  step={(id, by) => {
    const move = planKeyMove(albumRecords, id, by === -1 ? 'ArrowUp' : 'ArrowDown', authManager.user.id);
    return move ? () => void applyMove(id, move) : undefined;
  }}
/>

{#if shell}<shell.RailPageMenu {iconOnly} />{/if}
{#if two}
  <two.BoardsCreatorMenu />
  <two.BoardsSmartMenu />
  <two.BoardsCoverDrag
    bind:dragId
    accepts={(id) => !!dragId && !!planRailMove(albumRecords, dragId, id, 'into', authManager.user.id)}
    onMove={(id) => {
      const moving = dragId;
      dragId = null;
      drop = null;
      void (moving && applyMove(moving, planRailMove(albumRecords, moving, id, 'into', authManager.user.id)));
    }}
    takes={(id) => !refusesPhotos(id)}
    onItemsOver={onRailDragOver}
    onItemsOut={() => (photoDropId = null)}
    onItems={onPhotoDrop}
  />
{/if}

{#if extensionOpen}{#await import('$lib/components/frameleaf/BoardsExtensionDialog.svelte') then { default: BoardsExtensionDialog }}
    <BoardsExtensionDialog bind:open={extensionOpen} />
  {/await}{/if}
{#if boardsCollectionUi.request}{#await import('$lib/components/frameleaf/AlbumCreateDialog.svelte') then { default: AlbumCreateDialog }}
    <AlbumCreateDialog
      boards
      kind={AlbumKind.Album}
      collections={boardsCollections}
      defaultParentId={boardsCollectionUi.request?.parentId ?? null}
      bind:open={
        () => !!boardsCollectionUi.request,
        (open) => {
          if (!open) {
            boardsCollectionUi.close();
          }
        }
      }
      onCreate={createBoardsCollection}
    />
  {/await}{/if}
<!-- Import from Eagle (FL-653), opened from the rail or Boards' Add menu; loaded only when used. -->
{#if eagleImportUi.open}{#await import('$lib/components/frameleaf/eagle/BoardsEagleImportDialog.svelte') then { default: BoardsEagleImportDialog }}
    <BoardsEagleImportDialog />
  {/await}{/if}

<style>
  /* Where a dragged album lands: a line above or below the row, or the row itself for "inside". */
  :global(.fl-link[data-drop='fl-drop-before']) {
    box-shadow: inset 0 2px 0 var(--fl-accent);
  }
  :global(.fl-link[data-drop='fl-drop-after']) {
    box-shadow: inset 0 -2px 0 var(--fl-accent);
  }
  :global(.fl-link.fl-photo-drop),
  :global(.fl-link[data-drop='fl-drop-into']) {
    background: var(--fl-accent-soft);
    outline: 1px solid var(--fl-accent);
    outline-offset: -1px;
  }
  :global(.fl-link.fl-dragging) {
    opacity: 0.5;
  }
  .nested-branch .nested-branch {
    margin-inline-start: var(--fl-space-3);
  }
  /*
   * The Library's album rows (the tree, and a pinned album with what is inside it): every icon at a level shares one column (42px at the top, with the
   * pinned rows), a twisty sits in the column before it, and each level steps in 16px.
   */
  .fl-album-rows .nested-branch > .fl-branch {
    padding-inline-start: var(--fl-space-2);
  }
  .fl-album-rows .nested-branch > .fl-nested {
    padding-inline-start: 58px; /* fl-tokens-allow: the icon column, 42px plus one 16px level */
  }
  .fl-album-rows .nested-branch .nested-branch {
    margin-inline-start: var(--fl-space-4);
  }
  /*
   * FL-1836 sub-headings (prototype .rail-subhead): text on the rail's 22px inset, in line with the
   * icons; Sort A to Z ends where the Albums heading's "+" ends.
   */
  .fl-subhead {
    margin: var(--fl-space-3) 0 var(--fl-space-1);
    padding: 0 var(--fl-space-6);
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    letter-spacing: 0.02em;
  }
  .fl-subhead-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2);
    padding-inline-end: var(--fl-space-6);
  }
  .fl-subhead-row .fl-subhead {
    flex: 1;
    min-width: 0;
  }
  .fl-subhead-action {
    flex: none;
    min-height: 28px;
    margin-top: var(--fl-space-2);
    padding: 0 var(--fl-space-2);
    border: 0;
    border-radius: var(--fl-radius-control);
    background: none;
    color: var(--fl-accent);
    font: inherit;
    font-size: var(--fl-font-micro);
    font-weight: 600;
    cursor: pointer;
  }
  .fl-subhead-action:hover {
    background: var(--fl-raised);
  }
  /*
   * Boards' tree (prototype .pro-tree: 16px a level, the twisty's column kept on every row): a
   * collection with nothing inside lines its icon up with one that has a twisty.
   */
  .fl-boards-tree .fl-nested {
    padding-inline-start: var(--fl-space-12);
  }
  .fl-boards-tree .nested-branch > .fl-nested {
    padding-inline-start: var(--fl-space-16);
  }
  .fl-boards-tree .nested-branch .nested-branch {
    margin-inline-start: var(--fl-space-4);
  }
  /* S-28: the rail follows styles.css:291-357 and 1674-1729 (flat full-width rows, 34px, 22px
     inset, 11px uppercase headings over a hairline, the accent tint with an inset bar). */
  .fl-rail,
  .fl-rail-footer {
    display: flex;
    flex-direction: column;
    background: var(--fl-panel);
    font-size: 13px;
  }
  /* `.sidebar-bottom`: Library Care, Settings and Support stay at the foot of the rail. */
  .fl-rail-footer {
    flex-shrink: 0;
    gap: 0.125rem;
    padding-top: var(--fl-space-3);
    border-top: 1px solid var(--fl-border);
  }
  .fl-rail-footer.fl-icon-only {
    padding-top: var(--fl-space-2);
  }
  /*
   * FL-707 B2: "More below" is a rail row standing on the footer's hairline, with a hairline of its
   * own above it. It overlays the end of the list instead of taking space from it, so the list keeps
   * its height (and scroll position) when the row comes and goes at the end.
   */
  .fl-rail-footer {
    position: relative;
  }
  .fl-rail-more-wrap {
    position: absolute;
    inset-inline: 0;
    bottom: calc(100% + 1px);
    border-top: 1px solid var(--fl-border);
    background: var(--fl-panel);
  }
  /* A soft edge over the end of the list, so the last row reads as cut off rather than as the end. */
  .fl-rail-more-wrap::before {
    content: '';
    position: absolute;
    inset-inline: 0;
    bottom: calc(100% + 1px);
    height: 24px;
    background: linear-gradient(transparent, var(--fl-panel));
    pointer-events: none;
  }
  .fl-rail-footer button.fl-rail-more {
    width: 100%;
    min-height: 40px;
    color: var(--fl-muted);
  }
  .fl-rail-footer button.fl-rail-more:hover {
    color: var(--fl-text);
  }
  .fl-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    margin: var(--fl-space-2) 0 0;
    padding: var(--fl-space-3) var(--fl-space-6) var(--fl-space-2);
    border-top: 1px solid var(--fl-border);
    color: var(--fl-muted);
  }
  .fl-heading-rule {
    height: 1px;
    margin: var(--fl-space-3);
    padding: 0;
  }
  .fl-heading h2 {
    color: var(--fl-muted);
    font-size: 11px;
    font-weight: 400;
    letter-spacing: 0.7px;
    text-transform: uppercase;
    margin: 0;
  }
  .fl-rail-header {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    height: 44px;
    padding: 0 var(--fl-space-3) 0 var(--fl-space-6);
    color: var(--fl-muted);
    background: var(--fl-panel);
  }
  .fl-rail-title {
    min-width: 0;
    overflow: hidden;
    font-size: 14px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fl-rail-header.fl-icon-only {
    justify-content: center;
    padding-inline: 0;
  }
  /*
   * While the rail narrows, everything that is text fades and the icons stay where they are; the
   * rows turn icon-only when the width has arrived. Nothing here can be pressed in the meantime.
   */
  .fl-rail :global(.fl-label),
  .fl-rail-footer :global(.fl-label),
  .fl-heading,
  .fl-twisty,
  .fl-rail-title,
  .fl-rail :global(.fl-rail-text) {
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .is-collapsing :global(.fl-label),
  .is-collapsing .fl-heading,
  .is-collapsing .fl-twisty,
  .is-collapsing :global(.fl-rail-text) {
    opacity: 0;
    pointer-events: none;
  }
  .is-collapsing {
    overflow: hidden;
    white-space: nowrap;
  }
  /*
   * Narrower screens open the drawer from the top bar's menu button; its header keeps the "Library"
   * label, and « closes the drawer rather than narrowing a rail that is not there.
   */
  .fl-rail-header .fl-rail-toggle.fl-drawer-close {
    display: none;
  }
  @media (max-width: 849px) {
    .fl-rail-header .fl-rail-toggle:not(.fl-drawer-close) {
      display: none;
    }
    .fl-rail-header .fl-rail-toggle.fl-drawer-close {
      display: inline-grid;
    }
    /* Boards' drawer is its "Collections and filters" sheet, which has a heading and Close of its own. */
    .fl-rail-header.is-boards {
      display: none;
    }
    /* The drawer scrolls as one list (Sidebar), footer last, so nothing is hidden behind a pinned footer. */
    .fl-rail-more-wrap {
      display: none;
    }
  }
  .fl-rail-toggle {
    display: inline-grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: var(--fl-radius-sm);
    background: transparent;
    color: var(--fl-muted);
  }
  .fl-rail-toggle:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .fl-heading-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 28px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--fl-muted);
    font: inherit;
    letter-spacing: inherit;
    text-transform: inherit;
    cursor: pointer;
  }
  .fl-heading-toggle:hover {
    color: var(--fl-text);
  }
  /* styles.css `.rail-heading-toggle svg`: the chevron shows on hover or focus, and stays while
     its section is folded away. */
  .fl-heading-toggle :global(.fl-heading-chevron) {
    opacity: 0;
    transition:
      opacity var(--fl-motion-fast) var(--fl-ease),
      rotate var(--fl-duration-pop) var(--fl-spring);
  }
  .fl-heading-toggle:is(:hover, :focus-visible) :global(.fl-heading-chevron),
  .fl-heading-toggle[aria-expanded='false'] :global(.fl-heading-chevron) {
    opacity: 1;
  }
  .fl-heading-toggle[aria-expanded='false'] :global(.fl-heading-chevron) {
    rotate: -90deg;
  }
  @media (prefers-reduced-motion: reduce) {
    .fl-heading-toggle :global(.fl-heading-chevron) {
      transition: none;
    }
  }
  .fl-fold {
    display: grid;
    flex-shrink: 0;
    grid-template-rows: 1fr;
    transition: grid-template-rows var(--fl-duration-pop) var(--fl-spring);
  }
  .fl-fold[data-open='false'] {
    grid-template-rows: 0fr;
  }
  .fl-section {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    min-height: 0;
    overflow: hidden;
    transition:
      opacity var(--fl-motion) var(--fl-ease),
      visibility 0s linear;
  }
  .fl-fold[data-open='false'] .fl-section {
    opacity: 0;
    visibility: hidden;
    /* Stays painted until the fold has closed over it. */
    transition:
      opacity var(--fl-motion) var(--fl-ease),
      visibility 0s linear var(--fl-duration-pop);
  }
  /* The rows clip their section while it folds and the rail clips at its edge, so the focus ring is drawn inside. */
  .fl-rail :global(a:focus-visible),
  .fl-rail :global(button:focus-visible),
  .fl-rail-footer :global(a:focus-visible) {
    outline-offset: var(--fl-focus-inset);
  }
  .fl-rail :global(.fl-chevron) {
    transition: rotate var(--fl-duration-pop) var(--fl-spring);
  }
  .fl-twisty[aria-expanded='true'] :global(.fl-chevron) {
    rotate: 90deg;
  }
  :global([dir='rtl']) .fl-twisty[aria-expanded='true'] :global(.fl-chevron) {
    rotate: -90deg;
  }
  /* `.nav-heading .button`: a bare 24px "+" beside the heading. */
  .fl-action {
    display: inline-flex;
    text-decoration: none;
    align-items: center;
    justify-content: center;
    width: 24px;
    min-height: 24px;
    border: 0;
    border-radius: var(--fl-radius-sm);
    background: none;
    color: var(--fl-muted);
  }
  .fl-action:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .fl-link {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 34px;
    width: 100%;
    padding: var(--fl-space-2) var(--fl-space-6);
    border: 0;
    /* `.sidebar button { border-radius: 0 }`: flat, full-width rows. */
    border-radius: 0;
    background: transparent;
    color: var(--fl-text);
    text-align: start;
    text-decoration: none;
    transition: background var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-icon-only .fl-link {
    justify-content: center;
    min-height: 36px;
    padding: var(--fl-space-2) 0;
  }
  .fl-link:hover {
    background: var(--fl-raised);
  }
  .fl-current,
  .fl-current:hover {
    background: color-mix(in srgb, var(--fl-accent), var(--fl-panel) 86%);
    box-shadow: inset 3px 0 var(--fl-accent);
  }
  :global([dir='rtl']) .fl-current {
    box-shadow: inset -3px 0 var(--fl-accent);
  }
  .fl-nested {
    padding-inline-start: 42px; /* fl-tokens-allow: the icon column, lined up with rows that have a twisty (8 + 28 + 2 + 4) */
  }
  /* Rename in place (approved design, 2026-11-04): the row keeps its height and icon. */
  .fl-renaming,
  .fl-renaming:hover {
    background: var(--fl-raised);
  }
  .fl-rename {
    flex: 1;
    min-width: 0;
    min-height: 0;
    height: 24px;
    margin-block: calc(-1 * var(--fl-space-1));
    padding: 0 var(--fl-space-2);
    font: inherit;
    color: var(--fl-text);
    background: var(--fl-panel);
    border: 1px solid var(--fl-accent);
    border-radius: var(--fl-radius-xs);
  }
  .fl-rename:focus-visible {
    outline-offset: 0;
  }
  .fl-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fl-branch {
    display: flex;
    align-items: center;
    gap: 0.125rem;
    padding-inline-start: var(--fl-space-4);
    border-radius: var(--fl-radius-sm);
  }
  .fl-branch .fl-link {
    padding-inline-start: 0.25rem;
  }
  .fl-twisty {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 28px;
    min-height: 28px;
    flex-shrink: 0;
    border: 0;
    border-radius: var(--fl-radius-sm);
    background: transparent;
    color: var(--fl-muted);
  }
  .fl-twisty:hover {
    background: var(--fl-raised);
  }
  .fl-rail :global(.fl-icon),
  .fl-rail-footer :global(.fl-icon) {
    flex-shrink: 0;
  }
  .fl-rail :global(.fl-chevron) {
    flex-shrink: 0;
    color: var(--fl-muted);
  }
  /* Phones: the ☰ drawer ends above the frosted tab bar (template `.sidebar.mobile-open`,
     bottom inset = tab bar height + safe area), so its footer stays reachable. */
  @media (max-width: 700px) {
    :global(#sidebar) {
      margin-bottom: var(--fl-tabbar-height, 0px);
    }
  }
  @media (pointer: coarse) {
    .fl-link {
      min-height: 48px;
    }
  }

  /* UI review 2026-10-30 #8: the phone menu's sections, above the library's own (phones only). */
  .fl-phone-sections {
    display: none;
  }
  @media (max-width: 700px) {
    .fl-phone-sections {
      display: flex;
      flex-direction: column;
      margin-bottom: var(--fl-space-2);
      padding-bottom: var(--fl-space-2);
      border-bottom: 1px solid var(--fl-border);
    }
  }
  .fl-phone-sections button.fl-link {
    border: 0;
    background: none;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }

  /* ---- Boards ---- */
  .fl-count {
    margin-inline-start: auto;
    padding-inline-start: 0.5rem;
    color: var(--fl-muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  /* Library care has something to look at. */
  .fl-attention {
    flex: none;
    padding: 0 var(--fl-space-2);
    border-radius: var(--fl-radius-capsule);
    background: var(--fl-raised);
    color: var(--fl-warning);
    font-weight: 600;
    line-height: 18px;
  }
  .fl-rail button.fl-show-all {
    width: 100%;
    color: var(--fl-muted);
  }
  .fl-rail button.fl-show-all:hover {
    color: var(--fl-text);
  }
  /* The list is cut off at the top too once it scrolls: the same soft edge as above "More below". */
  .fl-rail-start {
    height: 1px;
    margin-bottom: -1px; /* fl-tokens-allow: cancels the 1px marker above it */
  }
  .fl-rail-fade {
    position: sticky;
    z-index: 1;
    top: 0;
    height: 0;
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--fl-motion-fast) var(--fl-ease);
  }
  .fl-rail-fade.is-on {
    opacity: 1;
  }
  .fl-rail-fade::before {
    content: '';
    position: absolute;
    inset-inline: 0;
    top: 0;
    height: 24px;
    background: linear-gradient(var(--fl-panel), transparent);
  }
  .fl-eagle-label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .fl-eagle-bar {
    display: block;
    height: 4px;
    overflow: hidden;
    border-radius: 999px;
    background: var(--fl-raised);
  }
  .fl-eagle-bar > span {
    display: block;
    height: 100%;
    background: var(--fl-accent);
  }
  /* Prototype `.cr-area`: Boards' two areas as underline tabs under the rail's title. */
  .fl-area {
    display: flex;
    gap: var(--fl-space-3);
    margin-bottom: var(--fl-space-3);
    padding: 0 var(--fl-space-5);
    border-bottom: 1px solid var(--fl-border);
  }
  .fl-area a {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    height: 40px;
    margin-bottom: -1px; /* fl-tokens-allow: cancels the 1px marker above it */ /* fl-tokens-allow: hairline under the 2px step */
    padding: 0 var(--fl-space-2);
    border-bottom: 2px solid transparent;
    color: var(--fl-muted);
    text-decoration: none;
  }
  .fl-area a:hover {
    color: var(--fl-text);
  }
  .fl-area a[aria-current='page'] {
    border-bottom-color: var(--fl-accent);
    color: var(--fl-text);
    font-weight: 600;
  }
  /* Prototype `.cr-count` and `.cr-warn`: what is new from a creator, or that they need a sign-in. */
  .fl-creator-new {
    min-width: 20px;
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent-soft);
    color: var(--fl-text);
    text-align: center;
  }
  .fl-creator-warn {
    display: inline-flex;
    margin-inline-start: auto;
    color: var(--fl-warning);
  }
  .fl-boards-title {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--fl-text);
    font-weight: 600;
  }
  /* Prototype .pro-free: a soft accent pill in sentence case. */
  .fl-free {
    padding: var(--fl-space-half) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    /* The plain accent is under 4.5:1 on its own soft fill in the light theme (FL-2123). */
    color: color-mix(in srgb, var(--fl-accent), var(--fl-text) 24%);
    background: var(--fl-accent-soft);
    /* UI review 2026-10-30 P5: at least 12px. */
    font-size: 12px;
    font-weight: 600;
  }
  .fl-empty {
    margin: 0;
    padding: var(--fl-space-2) var(--fl-space-6);
    color: var(--fl-muted);
    font-size: 12px;
  }
  .fl-rail-footer button.fl-link {
    font: inherit;
    cursor: pointer;
  }
  /*
   * Boards (prototype .pro-rail-link / .pro-tree-name): every row is a rounded pill inside a 12px rail
   * inset (icons stay on the 22px line), and the chosen row is accent-soft with an accent icon and no
   * bar. Keyed on the document flag Boards sets, so the library rail keeps its flat rows.
   */
  :global(html[data-fl-boards-rail]) .fl-link,
  :global(html[data-fl-boards-rail]) .fl-branch {
    width: calc(100% - 24px);
    margin-inline: var(--fl-space-3);
    padding-inline: var(--fl-space-3);
    border-radius: var(--fl-radius-control);
  }
  :global(html[data-fl-boards-rail]) .fl-link {
    gap: var(--fl-space-3);
  }
  /*
   * A collection with children: the twisty, then its name as the pill (prototype .pro-tree-row). The
   * twisty is 20px, not 24, so a name such as "Brand refresh 2027" still fits the 228px rail.
   */
  :global(html[data-fl-boards-rail]) .fl-branch {
    gap: 0;
    padding-inline: 0;
  }
  :global(html[data-fl-boards-rail]) .fl-branch .fl-twisty {
    min-width: 20px;
  }
  :global(html[data-fl-boards-rail]) .fl-branch .fl-link {
    width: auto;
    flex: 1;
    min-width: 0;
    margin-inline: 0;
    padding-inline: var(--fl-space-1) var(--fl-space-3);
    border-radius: var(--fl-radius-control);
  }
  :global(html[data-fl-boards-rail]) .fl-branch.fl-current {
    background: none;
  }
  :global(html[data-fl-boards-rail]) .fl-branch.fl-current .fl-link {
    background: var(--fl-accent-soft);
  }
  /* A collection without children lines its icon up with one that has a twisty (20px + 4px). */
  :global(html[data-fl-boards-rail]) .fl-boards-tree .fl-nested {
    padding-inline-start: var(--fl-space-6);
  }
  :global(html[data-fl-boards-rail]) .fl-boards-tree .nested-branch > .fl-nested {
    padding-inline-start: var(--fl-space-10);
  }
  :global(html[data-fl-boards-rail]) .fl-icon-only .fl-link {
    width: calc(100% - 16px);
    margin-inline: var(--fl-space-2);
    padding-inline: 0;
  }
  :global(html[data-fl-boards-rail]) .fl-current,
  :global(html[data-fl-boards-rail]) .fl-current:hover {
    background: var(--fl-accent-soft);
    box-shadow: none;
  }
  :global(html[data-fl-boards-rail]) .fl-current :global(.fl-icon) {
    color: var(--fl-accent);
  }
  .fl-boards-sheet-head {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0 var(--fl-space-3) var(--fl-space-2) var(--fl-space-6);
  }
  .fl-boards-sheet-head h2 {
    margin: 0;
    color: var(--fl-text);
    font-size: 15px;
    font-weight: 600;
  }
  /*
   * Below the sidebar breakpoint the Boards drawer is a bottom sheet ("Collections and filters",
   * prototype screen 22): full width from the foot of the screen, rounded at the top, over the
   * tab bar. Only while open; a closed drawer is inert and keeps its zero width.
   */
  @media (min-width: 701px) and (max-width: 849px) {
    :global(html[data-fl-boards-rail] #sidebar:not([inert])) {
      position: fixed;
      inset: auto 0 0 0;
      z-index: 60;
      width: 100% !important;
      max-height: min(80dvh, 40rem);
      margin-bottom: 0;
      padding-bottom: calc(var(--fl-space-4) + env(safe-area-inset-bottom, 0px));
      border: 0;
      border-top: 1px solid var(--fl-border);
      border-radius: var(--fl-radius-sheet) var(--fl-radius-sheet) 0 0;
      box-shadow: var(--fl-shadow-4, 0 -8px 30px rgb(0 0 0 / 25%));
    }
    .fl-boards-sheet-head {
      display: flex;
    }
  }
</style>
