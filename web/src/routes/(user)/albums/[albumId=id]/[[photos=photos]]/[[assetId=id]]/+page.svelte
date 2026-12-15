<script lang="ts">
  import { addToAlbumTarget } from '$lib/frameleaf/add-to-album-target.svelte';
  import { refreshAlbumTrees } from '$lib/frameleaf/album-tree-cache';
  import { browser } from '$app/env';
  import { afterNavigate, beforeNavigate, goto, onNavigate } from '$app/navigation';
  import { navigating, page } from '$app/state';
  import { scrollMemoryClearer } from '$lib/actions/scroll-memory';
  import ActivityPanel from '$lib/components/frameleaf/ActivityPanel.svelte';
  import AlbumFolderSections from '$lib/components/frameleaf/AlbumFolderSections.svelte';
  import AlbumFolderStrip from '$lib/components/frameleaf/AlbumFolderStrip.svelte';
  import AlbumHeader from '$lib/components/frameleaf/AlbumHeader.svelte';
  import type AlbumCustomOrderView from '$lib/components/frameleaf/AlbumCustomOrderView.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { toastUndo } from '$lib/frameleaf/toast';
  import AlbumVersionsStrip from '$lib/components/frameleaf/AlbumVersionsStrip.svelte';
  import AlbumPeopleChips from '$lib/components/frameleaf/AlbumPeopleChips.svelte';
  import AlbumSuggestions from '$lib/components/frameleaf/AlbumSuggestions.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LibraryItemsView from '$lib/components/frameleaf/LibraryItemsView.svelte';
  import LibraryEmptyState from '$lib/components/frameleaf/LibraryEmptyState.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import ResultsAssetViewer from '$lib/components/frameleaf/ResultsAssetViewer.svelte';
  import ResultsView from '$lib/components/frameleaf/ResultsView.svelte';
  import SpaceMediaComments from '$lib/components/frameleaf/SpaceMediaComments.svelte';
  import Theme from '$lib/components/frameleaf/Theme.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import Portal from '$lib/elements/Portal.svelte';
  import {
    albumAncestors,
    directoryAlbums,
    moveTargets,
    canEdit,
    isOwner,
    removalOutcome,
  } from '$lib/frameleaf/album-directory';
  import { namedArchiveName } from '$lib/frameleaf/archive-name';
  import {
    canIncludeLibrary,
    collectionItems,
    downloadBoardsCollection,
    type CollectionItems,
  } from '$lib/frameleaf/boards-download';
  import { publishCollectionPage } from '$lib/frameleaf/collection-page-request';
  import { rememberOpenedAlbum } from '$lib/frameleaf/pinned-albums';
  import { albumSearchContext } from '$lib/frameleaf/search-context';
  import { writeLibraryView, readLibraryView, createLibrarySession } from '$lib/frameleaf/library-session';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { openFileUploadDialog } from '$lib/utils/file-uploader';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { HERO_PAGE_ATTRIBUTE, HERO_SHARED_ATTRIBUTE } from '$lib/frameleaf/motion';
  import { findTileImage } from '$lib/frameleaf/viewer-zoom';
  import { activityManager } from '$lib/managers/activity-manager.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { Route } from '$lib/route';
  import {
    getAlbumAssetsActions,
    handleDeleteAlbum,
    handleUpdateAlbumInfo,
    leftLocally,
  } from '$lib/services/album.service';
  import { getGlobalActions } from '$lib/services/app.service';
  import { SlideshowNavigation, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import { handlePromiseError } from '$lib/utils';
  import { readDatesToCheckIds } from '$lib/utils/dates-to-check';
  import { handleError } from '$lib/utils/handle-error';
  import { isAlbumsRoute, navigate } from '$lib/utils/navigation';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import { loadAllTags } from '$lib/frameleaf/tag-store';
  import {
    AlbumKind,
    AlbumUserRole,
    createAlbumTextCard,
    deleteAlbumTextCard,
    getAlbumFolders,
    getAlbumInfo,
    getAlbumItems,
    getTimelineDatesToCheck,
    LibraryScope,
    LibraryViewScope,
    searchAssets,
    type AlbumFoldersResponseDto,
    type AlbumResponseDto,
    type AssetResponseDto,
    type TagResponseDto,
    type TimelineDatesToCheckResponseDto,
  } from '@frameleaf/sdk';
  import { CommandPaletteDefaultProvider, Theme as AppTheme, themeManager, toastManager } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiImagePlusOutline } from '@mdi/js';
  import { onDestroy, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { PageData } from './$types';

  /**
   * The album, collection and shared space detail page (FL-53, FL-33 cleanup).
   *
   * The Frameleaf header replaces the legacy album title, description, summary and app-bar
   * controls outright. An album's photos are the Frameleaf library scoped to the album
   * (`LibraryView`); a collection's photos are the union of its albums, read through the existing
   * metadata search and drawn in the flat Frameleaf grid (`ResultsView`). Both mount FL-32's
   * selection bar over the same library session, so a bulk action here behaves as it does
   * everywhere else. "Add photos → Select from library" goes to the Library, where the selection
   * bar's "Add to album" does the adding (prototype App.jsx `onAddPhotos`).
   */
  interface Props {
    data: PageData;
  }

  let { data = $bindable() }: Props = $props();
  let { slideshowState, slideshowNavigation } = slideshowStore;

  let album = $state(data.album);
  /** The tree of the workspace shown (FL-670), chosen here so a filter change never reloads the trees. */
  const tree = $derived(
    albumSearchContext(new URL(page.url.href), album).filter.libraryScope === LibraryViewScope.Design
      ? data.workspaceTrees[1]
      : data.workspaceTrees[0],
  );
  let timelineManager = $state<TimelineManager>() as TimelineManager;
  /** The album's photos, for the header's "dates to check" (FL-1410). */
  let libraryView = $state<LibraryView>();
  let viewerInvisible = $state(false);
  let activityOpen = $state(false);
  let tagOptions = $state<{ id: string; name: string }[]>([]);

  /**
   * The album's cover on Albums travels to that photo in this grid, and back (BRAND.md "Hero",
   * `data-fl-shared`). The page has no cover of its own, so the photo's tile is the other end; it
   * belongs to the library grid, so it carries the mark only around a navigation between this
   * page and Albums. When the tile is not on screen the page crossfades.
   */
  const ALBUMS_ROUTE_ID = '/(user)/albums';
  const markCoverTile = () => {
    const image = album.albumThumbnailAssetId ? findTileImage(album.albumThumbnailAssetId) : null;
    image?.setAttribute(HERO_SHARED_ATTRIBUTE, `album:${album.id}`);
    image?.setAttribute(HERO_PAGE_ATTRIBUTE, '');
    return image;
  };
  const unmarkCoverTile = (image: HTMLElement | null) => {
    image?.removeAttribute(HERO_SHARED_ATTRIBUTE);
    image?.removeAttribute(HERO_PAGE_ATTRIBUTE);
  };
  beforeNavigate(({ to }) => {
    if (to?.route.id === ALBUMS_ROUTE_ID) {
      markCoverTile();
    }
  });
  afterNavigate(({ from }) => {
    if (from?.route.id !== ALBUMS_ROUTE_ID) {
      return;
    }
    const image = markCoverTile();
    // The root layout reads the mark in the same turn; a later press on the tile opens the viewer.
    setTimeout(() => unmarkCoverTile(image), 0);
  });

  // The page keeps its own copy so an inline edit renders what the server returned without
  // waiting for a loader re-run; navigating to a different album replaces it outright.
  $effect(() => {
    if (data.album.id !== album.id) {
      album = data.album;
    }
  });

  const currentUserId = $derived(authManager.user.id);
  const albumId = $derived(album.id);
  // FL-1836: the sidebar's Recent lists the albums opened on this device.
  $effect(() => rememberOpenedAlbum(albumId));
  let alive = true;
  const albumView = $derived({ albumId, isCurrentSession: authManager.captureSession() });
  const isCurrentView = (view: typeof albumView) => alive && view === albumView && view.isCurrentSession();
  const isCollection = $derived(album.kind === AlbumKind.Collection);
  // FL-55: a shared space has one comment system, the threaded one, here as on the space's own page.
  const isSpace = $derived(album.kind === AlbumKind.Space);
  // FL-45: the kind-aware fallback only matters if `album.albumName` itself sanitizes away.
  const albumDownloadFileName = $derived(
    namedArchiveName(
      album.albumName,
      $t(isCollection ? 'frameleaf_album_kind_collection' : 'frameleaf_album_kind_album'),
    ),
  );
  // A shared space's photos are one of its panels, so leaving them goes back to the space's own page.
  // A shared space opens here (owner, 2026-11-05), so Escape goes back to the list of spaces.
  const backRoute = $derived(album.kind === AlbumKind.Space ? Route.sharing() : Route.albums());
  const showAlbumUsers = $derived(timelineManager?.showAssetOwners ?? false);
  const containsEditors = $derived(album.shared && album.albumUsers.some(({ role }) => role === AlbumUserRole.Editor));
  const isShared = $derived(album.albumUsers.length > 1);

  /* ------------------------------------------------------------------ */
  /* Tree-derived context: breadcrumb, album strip, collection choices   */
  /* ------------------------------------------------------------------ */
  const allAlbums = $derived(directoryAlbums(tree));
  const childAlbums = $derived(allAlbums.filter(({ parentId }) => parentId === album.id));
  const ancestors = $derived(albumAncestors(tree, album));
  const parent = $derived(ancestors.at(-1));
  const editableCollections = $derived(moveTargets(tree, album, currentUserId).map(({ collection }) => collection));
  const collectionAlbums = $derived(
    allAlbums.filter(
      (candidate) => candidate.id === album.id || albumAncestors(tree, candidate).some(({ id }) => id === album.id),
    ),
  );
  const node = $derived({ assetCount: collectionAlbums.reduce((total, child) => total + child.assetCount, 0) });

  /* ------------------------------------------------------------------ */
  /* Collection photos: the union of its albums                          */
  /* ------------------------------------------------------------------ */
  const COLLECTION_PAGE = 250;
  let collectionAssets = $state<AssetResponseDto[]>([]);
  let collectionCursor: string | null = null;
  let collectionLoading = $state(false);
  let collectionExhausted = $state(false);
  let collectionRequest = 0;
  /** FL-943: a date change re-reads the collection, whose order is by date. */
  let collectionDatesGeneration = $state(0);

  // The collection and every album inside it, at any depth. Flat `albumIds` would mean "in all of these".
  const loadCollectionAssets = async (
    cursor: string | null,
    request: number,
    collectionId: string,
    order: typeof album.order,
  ) => {
    collectionLoading = true;
    await publishCollectionPage(
      () =>
        searchAssets({
          metadataSearchDto: {
            filter: { albumSubtreeIds: { any: [collectionId] } },
            orderBy: { direction: order },
            size: COLLECTION_PAGE,
            ...(cursor && { cursor }),
          },
        }),
      () => request === collectionRequest && collectionId === albumId,
      (results) => {
        collectionAssets = cursor ? [...collectionAssets, ...results.assets.items] : results.assets.items;
        collectionCursor = results.assets.nextCursor;
        collectionExhausted = results.assets.nextCursor === null;
      },
      () => (collectionLoading = false),
    );
  };

  $effect(() => {
    // Re-runs when the collection's albums change, which is what its photos are made of.
    void collectionAlbums.length;
    void collectionDatesGeneration;
    const order = album.order;
    const collectionId = albumId;
    const request = ++collectionRequest;
    collectionAssets = [];
    collectionLoading = false;
    collectionCursor = null;
    collectionExhausted = !isCollection;
    if (isCollection) {
      handlePromiseError(loadCollectionAssets(null, request, collectionId, order));
    }
  });

  const loadMoreCollectionAssets = () => {
    if (collectionLoading || collectionExhausted || !collectionCursor) {
      return;
    }
    handlePromiseError(loadCollectionAssets(collectionCursor, collectionRequest, albumId, album.order));
  };

  // FL-1838: an album made from a folder counts what it shows (no hidden RAW, each photo once), as its grid does
  let albumFolders = $state<AlbumFoldersResponseDto>();
  const assetCount = $derived(
    isCollection
      ? (node?.assetCount ?? collectionAssets.length)
      : albumFolders
        ? albumFolders.shownPhotos + albumFolders.shownVideos
        : album.assetCount,
  );

  /* ------------------------------------------------------------------ */
  /* Library session and bulk actions                                    */
  /* ------------------------------------------------------------------ */

  /**
   * A bulk action that removed assets reports them here, so the collection's own list and the
   * album counts drop the same ids instead of each discovering the change on its own. The library
   * view and the results view already drop them from the grid and the selection.
   */
  const handleMutated = (removedIds: string[]) => {
    const removed = new Set(removedIds);
    collectionAssets = collectionAssets.filter(({ id }) => !removed.has(id));
    handlePromiseError(refreshAlbum().then(() => refreshAlbumTrees()));
  };

  const updateCollectionAsset = (updated: AssetResponseDto) => {
    collectionAssets = collectionAssets.map((asset) => (asset.id === updated.id ? updated : asset));
  };

  // The album is the scope of everything the bar does here.
  $effect(() => {
    const scope = { kind: album.kind === AlbumKind.Space ? ('space' as const) : ('album' as const), id: albumId };
    if (librarySession.state.scope.kind !== scope.kind || librarySession.state.scope.id !== scope.id) {
      librarySession.setScope(scope);
    }
  });

  // LibraryView restores ordinary albums. Collections use ResultsView, so restore their tab state
  // here; the album id and account keep another collection's tab state out of this one.
  let restoredCollection = $state('');
  $effect(() => {
    if (!isCollection) {
      restoredCollection = '';
      return;
    }
    if (!browser) {
      return;
    }
    const userId = authManager.authenticated && !authManager.isSharedLink ? currentUserId : undefined;
    const context = `collection:${albumId}`;
    const key = `${userId ?? ''}:${context}`;
    if (restoredCollection === key) {
      return;
    }
    librarySession.restore(undefined, userId, context);
    librarySession.setScope({ kind: 'album', id: albumId });
    restoredCollection = key;
  });

  $effect(() => {
    if (!browser || !isCollection || !restoredCollection) {
      return;
    }
    void librarySession.session;
    librarySession.persist(authManager.authenticated && !authManager.isSharedLink ? currentUserId : undefined);
  });

  $effect(() => {
    void loadAllTags()
      .then((tags: TagResponseDto[]) => (tagOptions = tags.map(({ id, value }) => ({ id, name: value }))))
      .catch(() => {
        // Tagging simply offers no existing tags if they cannot be read.
      });
  });

  /**
   * A viewer of a shared space contributes nothing to it, so their "select everything matching" set
   * offers only the two actions their role always permits — download and add to an album of their
   * own — instead of the album-level actions an editor or owner has (FL-48 map/space follow-ups).
   * `canEdit` is the same owner-or-editor check `shared-space.ts`'s `canContribute` makes; this page
   * already imports it for the collection tree above, so the space case reuses it rather than adding
   * a second role check.
   */
  const isSpaceViewer = $derived(isSpace && !canEdit(album, currentUserId));

  /**
   * A collection holds albums, not items: "remove from album" and "set as cover" belong to the
   * album an item actually lives in, so the album-scoped bulk actions are offered on an album
   * or a shared space only. A collection's cover is set from the header instead.
   */
  /**
   * FL-53: removing items from the album and choosing its cover are the owner's and an editor's,
   * so a viewer's selection bar does not offer them (the server refuses them too). The flag follows
   * a role change made while the page is open.
   */
  const canChangeAlbum = $derived(canEdit(album, currentUserId));
  const bulkContext = $derived({
    albumId: isCollection || !canChangeAlbum ? null : albumId,
    ...(isSpaceViewer && { spaceViewerMatching: true }),
  });

  const collectionTimelineAssets = $derived(collectionAssets.map((asset) => toTimelineAsset(asset)));

  const selectEverythingInCollection = () => librarySession.selectAll(collectionAssets.map((asset) => asset.id));

  /* ------------------------------------------------------------------ */
  /* Album lifecycle                                                     */
  /* ------------------------------------------------------------------ */
  let albumRefreshRequest = 0;
  const refreshAlbum = async () => {
    const view = albumView;
    if (!isCurrentView(view)) {
      return;
    }
    const request = ++albumRefreshRequest;
    const requestedAlbum = album;
    const refreshedAlbum = await getAlbumInfo({ id: requestedAlbum.id });
    // Navigation or a newer server event already replaced this album snapshot.
    if (isCurrentView(view) && request === albumRefreshRequest && album === requestedAlbum) {
      album = refreshedAlbum;
    }
  };

  /**
   * The answer of an album edit. It carries what the edit may change and leaves out what only reading the album tells
   * (its folder, smart album state, text cards, contributors, partner origin), so it is laid over the album shown.
   */
  const applyAlbumEdit = (edited: AlbumResponseDto) => {
    album = edited.id === album.id ? { ...album, ...edited } : edited;
  };

  const refreshEverything = async (view = albumView) => {
    const manager = timelineManager;
    if (!isCurrentView(view)) {
      return;
    }
    // FL-1452: what the album holds may have changed, so a mixed album reads its dates to check again
    mixedDatesGeneration++;
    await refreshAlbum();
    if (!isCurrentView(view) || manager !== timelineManager) {
      return;
    }
    await refreshAlbumTrees();
    if (isCurrentView(view) && manager === timelineManager) {
      await manager?.refresh();
    }
  };

  let slideshowRequest = 0;
  const handleStartSlideshow = async (view = albumView) => {
    const request = ++slideshowRequest;
    const manager = timelineManager;
    const isCurrent = () => isCurrentView(view) && request === slideshowRequest && manager === timelineManager;
    if (!isCurrent()) {
      return;
    }
    try {
      const asset =
        $slideshowNavigation === SlideshowNavigation.Shuffle
          ? await manager?.getRandomAsset()
          : manager?.months[0]?.timelineDays[0]?.viewerAssets[0]?.asset;
      if (!isCurrent()) {
        return;
      }
      const customIds = customOrder ? (customView?.assetIds() ?? []) : [];
      const customFirst =
        $slideshowNavigation === SlideshowNavigation.Shuffle
          ? customIds[Math.floor(Math.random() * customIds.length)]
          : customIds[0];
      const first =
        (customFirst ? { id: customFirst } : undefined) ??
        asset ??
        (collectionAssets[0] ? toTimelineAsset(collectionAssets[0]) : undefined);
      if (first) {
        await assetViewerManager.setAssetId(first.id, {
          isCurrent,
          onSet: () => ($slideshowState = SlideshowState.PlaySlideshow),
        });
      }
    } catch (error) {
      if (isCurrent()) {
        throw error;
      }
    }
  };

  /**
   * The prototype's "Select from library" (App.jsx `onAddPhotos`): the Library is where photos are
   * picked, and its selection bar's "Add to (this album)" adds them, so the album keeps no picking mode.
   */
  const addPhotosFromLibrary = () => {
    pickingPhotos = true;
    return addToAlbumTarget.pick({ id: album.id, name: album.albumName || $t('unnamed_album') });
  };
  /** Leaving to pick photos for this album, so an album still empty and unnamed is not an abandoned draft. */
  let pickingPhotos = false;

  const handleEscape = async () => {
    if (timelineManager) {
      timelineManager.suspendTransitions = true;
    }
    if (assetViewerManager.isViewing) {
      return;
    }
    if (librarySession.selection.length > 0) {
      librarySession.clearSelection();
      return;
    }
    await goto(backRoute);
  };

  const handleRemoveAssets = async (assetIds: string[]) => {
    timelineManager?.removeAssets(assetIds);
    await refreshAlbum();
  };

  const onAlbumRemoveAssets = async ({ assetIds, albumIds }: { assetIds: string[]; albumIds: string[] }) => {
    if (albumIds.includes(albumId)) {
      // FL-1452: a mixed album reads its dates to check again
      mixedDatesGeneration++;
      await handleRemoveAssets(assetIds);
    }
  };

  let bookmarkCount = $state(0);
  let itemsUnavailable = $state(false);
  let itemGeneration = $state(0);
  const mixedQuery = $derived(albumSearchContext(new URL(page.url.href), album));
  const designContext = $derived(mixedQuery.filter.libraryScope === LibraryViewScope.Design);
  const mixedAlbum = $derived(
    !isCollection &&
      (bookmarkCount > 0 || album.libraryScope === LibraryScope.Design || album.libraryScope === LibraryScope.Both),
  );
  $effect(() => {
    const id = albumId;
    const selected = album;
    const version = itemGeneration;
    const current = authManager.captureSession();
    const controller = new AbortController();
    bookmarkCount = 0;
    itemsUnavailable = false;
    if (!isCollection) {
      void getAlbumItems({ id, limit: 1 }, { signal: controller.signal })
        .then((result) => {
          if (
            !controller.signal.aborted &&
            current() &&
            albumId === id &&
            itemGeneration === version &&
            album === selected
          ) {
            bookmarkCount = result.bookmarkCount;
          }
        })
        .catch(() => {
          if (!controller.signal.aborted && current() && albumId === id && itemGeneration === version) {
            itemsUnavailable = true;
          }
        });
    }
    return () => controller.abort();
  });
  onDestroy(
    onLibraryAccessChange(() => {
      bookmarkCount = 0;
      itemGeneration++;
    }),
  );
  /**
   * FL-1452: a mixed album's photos are no timeline, so its header asks the server how many dates to
   * check it holds (the photo album reads them from its timeline), and Fix dates reads their ids.
   */
  let mixedDatesToCheck = $state<TimelineDatesToCheckResponseDto>();
  let mixedDatesGeneration = $state(0);
  let itemsView = $state<LibraryItemsView>();
  $effect(() => {
    const id = albumId;
    const generation = mixedDatesGeneration;
    mixedDatesToCheck = undefined;
    if (!mixedAlbum || isSpace) {
      return;
    }
    const current = authManager.captureSession();
    void (async () => {
      try {
        const toCheck = await getTimelineDatesToCheck({ albumId: id });
        // An older read must not replace a newer one (a count read again after Change date)
        if (current() && albumId === id && mixedDatesGeneration === generation) {
          mixedDatesToCheck = toCheck;
        }
      } catch {
        // No count, no link: the album shows as it did.
      }
    })();
  });
  let fixingMixedDates = false;
  const fixMixedDates = async () => {
    // One Fix dates at a time: a second click while the ids are read does nothing
    if (fixingMixedDates) {
      return;
    }
    fixingMixedDates = true;
    const view = albumView;
    const generation = mixedDatesGeneration;
    try {
      const ids = await readDatesToCheckIds({ albumId: view.albumId });
      // Not if the page moved on (another album, back again, or another session) or the album's photos
      // changed while they were read
      if (isCurrentView(view) && mixedDatesGeneration === generation) {
        await itemsView?.changeDates(ids);
      }
    } catch (error) {
      handleError(error, $t('errors.failed_to_load_assets'));
    } finally {
      fixingMixedDates = false;
    }
  };

  /**
   * FL-869 / FL-881: an album in Custom order is one grid in its owner's order, with text cards between the
   * photos. Collections, shared spaces' mixed items and albums holding saved links keep their own views.
   */
  const customOrder = $derived(!isCollection && !mixedAlbum && album.kind === AlbumKind.Album && !!album.isCustomOrder);
  let customView = $state<AlbumCustomOrderView>();
  /** Read the custom order again: another member or device changed the album. */
  let customGeneration = $state(0);
  const canAddTextCard = $derived(
    canChangeAlbum && !isCollection && !mixedAlbum && album.kind === AlbumKind.Album && !album.isSmart,
  );
  /** The first card of a date-ordered album is written in a dialog; saving it turns Custom order on. */
  let firstCardOpen = $state(false);
  let firstCardSaving = $state(false);
  const addTextCard = () => {
    if (customOrder) {
      customView?.addCard();
    } else {
      firstCardOpen = true;
    }
  };
  const saveFirstCard = async (value: { heading: string; body: string }) => {
    const view = albumView;
    const id = albumId;
    const previousOrder = album.order;
    firstCardSaving = true;
    try {
      const card = await createAlbumTextCard({ id, albumTextCardCreateDto: { ...value, afterAssetId: null } });
      firstCardOpen = false;
      await refreshAlbum();
      if (!isCurrentView(view)) {
        return;
      }
      toastUndo($t('frameleaf_album_text_card_switched'), async () => {
        await deleteAlbumTextCard({ id, cardId: card.id });
        await handleUpdateAlbumInfo(id, { isCustomOrder: false, order: previousOrder });
      });
    } catch (error) {
      handleError(error, $t('frameleaf_album_text_card_save_failed'));
    } finally {
      firstCardSaving = false;
    }
  };

  /** A Boards collection asks what goes in the .zip (FL-660). */
  const boardsCollection = $derived(designContext && mixedAlbum && !isSpace);
  let downloadOpen = $state(false);
  /** The collection's items, read when the dialog opens: the library file needs them all to be yours. */
  let downloadItems = $state<CollectionItems | null>(null);
  $effect(() => {
    if (!downloadOpen) {
      return;
    }
    const id = albumId;
    const current = authManager.captureSession();
    const controller = new AbortController();
    downloadItems = null;
    collectionItems(id, currentUserId, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted && current() && albumId === id) {
          downloadItems = items;
        }
      })
      // Unread items keep the library file off, with its reason; the originals still download.
      .catch(() => {});
    return () => controller.abort();
  });
  const downloadCollection = (includeLibrary: boolean) =>
    void downloadBoardsCollection({
      album,
      fileName: albumDownloadFileName,
      items: downloadItems,
      includeLibrary,
    });
  const updateMixedQuery = (query: import('$lib/components/discovery/query').DiscoveryQuery) => {
    const url = new URL(Route.viewAlbum({ id: albumId }), page.url.origin);
    const previous = readLibraryView(new URL(page.url.href)) ?? createLibrarySession().state;
    const next = writeLibraryView(url, { ...previous, scope: { kind: 'album', id: albumId }, query });
    void goto(next, { replace: true, reset: false });
  };

  /**
   * An album made with "Create album" and left without a name or anything in it is removed when
   * you leave for anywhere but another album, so abandoned drafts never pile up in Albums. Only your
   * own plain album qualifies: never a collection or space, nor one holding albums or saved links.
   */
  onNavigate(async ({ to }) => {
    if (
      !pickingPhotos &&
      !isAlbumsRoute(to?.route.id) &&
      album.kind === AlbumKind.Album &&
      album.assetCount === 0 &&
      !album.albumName &&
      bookmarkCount === 0 &&
      childAlbums.length === 0 &&
      data.workspaceTrees.every((each) => directoryAlbums(each).every(({ parentId }) => parentId !== album.id)) &&
      isOwner(album, currentUserId)
    ) {
      await handleDeleteAlbum(album, { notify: false });
    }
  });

  /**
   * FL-1838: an album made from a folder with folders inside it (Original, RAW, Edits, Video): how each folder shows
   * here, read once the album is known. Everyone who can open the album sees it as those choices make it, the
   * sections too (`fromFolder`); only the library's owner is told the folder and gets the dialog.
   * (`albumFolders` itself is declared above `assetCount`, which reads it.)
   */
  /** The folder a chip narrowed the album to. */
  let albumFolder = $state<string>();
  let foldersOpen = $state(false);
  /** The album whose folders could not be read: its sections' photos then come with the others, never nowhere. */
  let foldersFailedFor = $state<string>();
  const showFolders = $derived(!!albumFolders && albumFolders.folders.length > 0);
  $effect(() => {
    const id = albumId;
    void album.assetCount;
    if (!album.fromFolder && !album.folderAlbum) {
      albumFolders = undefined;
      albumFolder = undefined;
      return;
    }
    const view = albumView;
    const controller = new AbortController();
    getAlbumFolders({ id }, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted || !isCurrentView(view)) {
          return;
        }
        albumFolders = result;
        foldersFailedFor = undefined;
        // the versions were worked out again: the photos read before then may show one twice
        if (result.versionsChanged) {
          void timelineManager?.refresh();
        }
      })
      // without the sections the timeline is asked for their photos too (`albumSections` below)
      .catch(() => {
        if (!controller.signal.aborted) {
          // and no sections drawn from an earlier read, or their photos would show twice
          albumFolders = undefined;
          // nor the album left narrowed to a folder whose chip is gone
          albumFolder = undefined;
          foldersFailedFor = id;
        }
      });
    return () => controller.abort();
  });
  $effect(() => {
    void albumId;
    albumFolder = undefined;
    // another album's chips and sections never show here while this one's are read
    albumFolders = undefined;
  });
  const onFoldersSaved = (saved: AlbumFoldersResponseDto) => {
    albumFolders = saved;
    albumFolder = undefined;
    void timelineManager?.refresh();
  };

  const options = $derived({
    albumId,
    order: album.order,
    ...(albumFolder && { albumFolder }),
    // this page draws the folders' own sections, so the timeline leaves their photos out
    ...(album.fromFolder && foldersFailedFor !== albumId && { albumSections: true }),
  });

  $effect(() => {
    if (!album.isActivityEnabled && activityManager.commentCount === 0) {
      activityOpen = false;
    }
  });

  // Activity is offered on every album, shared or not, as in the design (CollectionHeader.jsx:1290-1297).
  $effect(() => {
    if (assetViewerManager.isViewing) {
      return;
    }
    handlePromiseError(activityManager.init(albumId));
  });

  onDestroy(() => {
    alive = false;
    collectionRequest++;
    activityManager.reset();
  });

  // A like on the space itself; the space's comment panel offers it beside the conversation.
  const toggleSpaceLike = async () => {
    try {
      await activityManager.toggleLike();
    } catch (error) {
      handleError(error, $t('errors.cant_change_asset_favorite'));
    }
  };

  const onAlbumDelete = async ({ id }: AlbumResponseDto) => {
    if (id === albumId) {
      await goto(Route.albums());
      return;
    }
    // Another album went (deleted from its card in the strip, or from the sidebar): the strip reads the trees.
    await navigating.complete;
    await refreshAlbumTrees();
  };

  const onAlbumAddAssets = async ({ albumIds }: { albumIds: string[] }) => {
    if (!albumIds.includes(albumId)) {
      return;
    }
    // FL-1452: a mixed album reads its dates to check again
    mixedDatesGeneration++;
    await refreshAlbum();
  };

  const onAlbumUserUpdate = ({
    albumId: id,
    userId,
    role,
  }: {
    albumId: string;
    userId: string;
    role: AlbumUserRole;
  }) => {
    if (id !== albumId) {
      return;
    }
    album = {
      ...album,
      albumUsers: album.albumUsers.map((albumUser) =>
        albumUser.user.id === userId ? { ...albumUser, role } : albumUser,
      ),
    };
  };

  /**
   * Somebody left or was taken out of this album (FL-53). When it is the person looking at it —
   * removed by the owner in another window, or leaving from another tab — the page can no longer
   * read the album, so it says so and goes back instead of failing on a refresh.
   */
  const onAlbumUserDelete = async (removal: { albumId: string; userId: string }) => {
    const outcome = removalOutcome(removal, {
      albumId,
      userId: currentUserId,
      isOwner: isOwner(album, currentUserId),
      leftLocally: leftLocally(removal.albumId),
    });
    if (outcome === 'exit') {
      activityOpen = false;
      toastManager.primary($t('frameleaf_album_access_removed', { values: { name: album.albumName } }));
      await goto(album.kind === AlbumKind.Space ? Route.sharing() : Route.albums());
    } else if (outcome === 'refresh') {
      await refreshEverything();
    } else if (removal.albumId !== albumId && removal.userId === currentUserId) {
      // Left another album (from its card in the strip): it is no longer among the albums inside.
      await navigating.complete;
      await refreshAlbumTrees();
    }
  };

  const onAlbumUpdate = async (newAlbum: AlbumResponseDto) => {
    if (newAlbum.id === albumId) {
      applyAlbumEdit(newAlbum);
    }

    // invalidating during navigation causes an infinite page load
    await navigating.complete;
    await refreshAlbumTrees();
  };

  // Another member or device changed this album (its shared order, name, cover): show the server's copy.
  const onAlbumRemoteUpdate = ({ id }: { id: string }) => {
    if (id === albumId) {
      customGeneration++;
      handlePromiseError(refreshAlbum());
    }
  };

  const { Cast } = $derived(getGlobalActions($t));
  const { Upload } = $derived(getAlbumAssetsActions($t, album, designContext ? LibraryScope.Design : undefined));

  const Close = $derived({
    title: $t('go_back'),
    icon: mdiArrowLeft,
    onAction: handleEscape,
    $if: () => !assetViewerManager.isViewing,
    shortcuts: { key: 'Escape' },
  });

  const appTheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');
</script>

<OnEvents
  onAlbumCreate={(created) => {
    // Boards' "New collection inside" (opened in place) adds a card for it here.
    if (created.parentId === albumId) {
      void refreshEverything();
    }
  }}
  onSharedLinkCreate={refreshAlbum}
  onSharedLinkDelete={refreshAlbum}
  {onAlbumDelete}
  {onAlbumAddAssets}
  {onAlbumRemoveAssets}
  onAlbumShare={() => refreshEverything()}
  {onAlbumUserUpdate}
  {onAlbumUserDelete}
  {onAlbumUpdate}
  {onAlbumRemoteUpdate}
/>
<CommandPaletteDefaultProvider name={$t('album')} actions={[Upload, Cast, Close]} />

{#snippet header(filteredCount: number | null = null, addMenu: Snippet | undefined = undefined)}
  {#key albumId}
    {@const view = albumView}
    <AlbumHeader
      {album}
      uploadScope={designContext ? LibraryScope.Design : undefined}
      {childAlbums}
      {parent}
      {ancestors}
      collections={editableCollections}
      albums={allAlbums}
      likeCount={activityManager.likeCount}
      commentCount={activityManager.commentCount}
      {activityOpen}
      canShowOwnerBadges={containsEditors}
      ownerBadges={showAlbumUsers}
      {assetCount}
      itemCount={assetCount + bookmarkCount}
      {filteredCount}
      pendingInvites={data.pendingInvites}
      onAlbumChange={applyAlbumEdit}
      onRefresh={() => refreshEverything(view)}
      onAddPhotos={() => handlePromiseError(addPhotosFromLibrary())}
      onAddTextCard={canAddTextCard ? addTextCard : undefined}
      onSlideshow={() => handlePromiseError(handleStartSlideshow(view))}
      onToggleActivity={() => (activityOpen = !activityOpen)}
      onToggleOwnerBadges={() => timelineManager?.toggleShowAssetOwners()}
      datesToCheck={mixedAlbum ? mixedDatesToCheck?.count : timelineManager?.datesToCheckCount}
      onFixDates={() => void (mixedAlbum ? fixMixedDates() : libraryView?.fixDates())}
      onDownload={boardsCollection ? () => (downloadOpen = true) : undefined}
      onFolders={showFolders && albumFolders?.canEdit ? () => (foldersOpen = true) : undefined}
      {addMenu}
    />
    {#if mixedAlbum}{@render suggestions()}{/if}
  {/key}
{/snippet}

{#snippet customHeader()}<section class="pt-2">{@render header()}</section>{/snippet}

{#snippet suggestions()}
  <!-- ponytail: no trip suggestions on an album made from a folder: they offered its own Edits album's photos
       ("18 more photos look like they're from this trip"). Bring them back once the server leaves out the photos
       of the albums inside it and of its hidden folders. -->
  {#if !isCollection && !isSpace && canChangeAlbum && !album.fromFolder && !album.folderAlbum}
    {#key albumId}
      {@const view = albumView}
      <!-- FL-1092 / FL-1093: photos that look like they're from this album's trip. -->
      <AlbumSuggestions
        {albumId}
        albumName={album.albumName || $t('unnamed_album')}
        onChanged={() => refreshEverything(view)}
      />
    {/key}
  {/if}
{/snippet}

<!--
  The album page sits in the Frameleaf shell (top bar and library rail) like every other library
  screen; the legacy ControlAppBar is gone (AL-17). The breadcrumb in the header, Escape and the
  command palette's Go back lead out of it. An album's LibraryView is the page area's own child, as on
  Photos, a person and a tag, so it carries the page gutter inside its scroller and the frosted
  toolbar band spans the page (LIB-P4). The comments sheet is fixed over the right edge (SHARING-P2).
-->
<UserPageLayout
  fill={mixedAlbum}
  scrollbar={false}
  onUploadClick={() =>
    void openFileUploadDialog({ albumId, libraryScope: designContext ? LibraryScope.Design : undefined })}
  use={[[scrollMemoryClearer, { routeStartsWith: Route.albums() }]]}
>
  {#if itemsUnavailable}<InlineError
      compact
      message={$t('frameleaf_album_links_unavailable')}
      onRetry={() => itemGeneration++}
    />{/if}
  {#if isCollection}
    <!-- The gutter is named for the header, which folds its actions by its width with the gutters.
         *:h-full sizes Theme's wrapper, so the scroller inside it is the page's height and scrolls. -->
    <div
      class="relative h-full overflow-hidden *:h-full md:px-4 md:[--fl-library-gutter-end:1rem] md:[--fl-library-gutter-start:1rem]"
    >
      <Theme theme={appTheme}>
        <div class="h-full overflow-y-auto">
          <!-- On phones the header keeps the 16px gutter the library view gives an album's header. -->
          <section class="pt-2 max-md:px-2">{@render header()}</section>
          <ResultsView
            assets={collectionTimelineAssets}
            {bulkContext}
            downloadFileName={albumDownloadFileName}
            {tagOptions}
            onEndReached={loadMoreCollectionAssets}
            onRemoved={handleMutated}
            onApplied={(action) => {
              if (action === 'change-date' || action === 'fix-dates') {
                collectionDatesGeneration++;
              }
            }}
            onSelectAll={selectEverythingInCollection}
            onOpen={(asset) => void navigate({ targetRoute: 'current', assetId: asset.id })}
          />
        </div>
      </Theme>
    </div>
  {:else if customOrder}
    <!-- FL-869: one grid in the album's own order, the header scrolling with it, as a collection's does. -->
    <div
      class="relative h-full overflow-hidden *:h-full md:px-4 md:[--fl-library-gutter-end:1rem] md:[--fl-library-gutter-start:1rem]"
    >
      <Theme theme={appTheme}>
        <div class="h-full overflow-y-auto max-md:px-2">
          {#key albumId}
            <!-- Loaded when an album is in Custom order, so date-ordered albums don't pay for it. -->
            {#await import('$lib/components/frameleaf/AlbumCustomOrderView.svelte') then { default: CustomOrderView }}
              <CustomOrderView
                bind:this={customView}
                {album}
                editable={canChangeAlbum}
                {bulkContext}
                downloadFileName={albumDownloadFileName}
                {tagOptions}
                refreshKey={`${album.assetCount}:${customGeneration}`}
                onRemoved={handleMutated}
                header={customHeader}
                onOpen={(asset) => void navigate({ targetRoute: 'current', assetId: asset.id })}
              />
            {/await}
          {/key}
        </div>
      </Theme>
    </div>
  {:else if mixedAlbum}
    {#key albumId}
      <LibraryItemsView
        bind:this={itemsView}
        onApplied={(action) => {
          if (action === 'change-date' || action === 'fix-dates') {
            mixedDatesGeneration++;
          }
        }}
        title={album.albumName || $t('unnamed_album')}
        query={mixedQuery}
        {album}
        context={Route.viewAlbum({ id: albumId })}
        workspace={designContext ? 'design' : 'personal'}
        onQueryChange={updateMixedQuery}
        {header}
        {bulkContext}
      />
    {/key}
  {:else}
    <LibraryView
      bind:this={libraryView}
      enableRouting
      selectAll={album.fromFolder || album.folderAlbum ? 'shown' : isSpace ? 'matching' : 'loaded'}
      bind:timelineManager
      {options}
      destination={{ kind: 'album', id: albumId }}
      headerHasSlideshow
      {bulkContext}
      downloadFileName={albumDownloadFileName}
      {tagOptions}
      onMutated={handleMutated}
      sidePanelOpen={activityOpen}
      onOpen={(asset) => void navigate({ targetRoute: 'current', assetId: asset.id })}
    >
      <Theme theme={appTheme}>
        <section class="pt-2">{@render header()}</section>
      </Theme>

      <!-- Under the header's hairline, as the prototype's notices sit (review-1030-shell.css). -->
      {#snippet subheader()}
        {#if showFolders && albumFolders}
          <AlbumFolderStrip
            folders={albumFolders}
            selected={albumFolder}
            onSelect={(folder) => (albumFolder = folder)}
            onOpenSettings={albumFolders.canEdit ? () => (foldersOpen = true) : undefined}
          />
        {/if}
        <!-- FL-809: the people in this album, as chips that narrow it to everyone chosen. -->
        {#key albumId}
          <AlbumPeopleChips {albumId} refreshKey={album.assetCount} />
        {/key}
        <div class="fl-album-suggestions">{@render suggestions()}</div>
      {/snippet}

      <!-- FL-1412 (M13): an empty album says how photos get here; whoever can add them gets the way to,
           as the quiet button: the header's Add photos is this page's one filled button (BRAND.md). -->
      {#snippet footer()}
        {#if showFolders && albumFolders && !albumFolder && albumFolders.sections.length > 0}
          <AlbumFolderSections
            folders={albumFolders}
            onOpen={(assetId) => void navigate({ targetRoute: 'current', assetId })}
            onShowAll={(folder) => (albumFolder = folder)}
          />
        {/if}
      {/snippet}

      {#snippet empty()}
        {@const canAdd = canChangeAlbum && !album.isSmart}
        <!-- FL-1838: every photo is in a folder's own section below, so the album is not empty -->
        {#if !(showFolders && !albumFolder && albumFolders?.sections.length)}<LibraryEmptyState
            icon={mdiImagePlusOutline}
            title={$t('frameleaf_album_empty_title')}
            message={$t(
              album.isSmart
                ? 'frameleaf_albums_empty_smart_text'
                : canAdd
                  ? 'frameleaf_album_empty_body'
                  : 'frameleaf_album_empty_viewer',
            )}
            action={canAdd
              ? { label: $t('add_photos'), onClick: () => handlePromiseError(addPhotosFromLibrary()) }
              : undefined}
          />{/if}
      {/snippet}

      {#snippet viewer()}
        <Portal target="body">
          {#if assetViewerManager.isViewing}
            <TimelineAssetViewer
              bind:invisible={viewerInvisible}
              {timelineManager}
              {album}
              {isShared}
              withStacked
              activityPanel={isSpace ? spaceAssetComments : undefined}
            />
            {#if albumFolders && assetViewerManager.asset}
              <AlbumVersionsStrip
                {albumId}
                assetId={assetViewerManager.asset.id}
                onPick={(assetId) => void navigate({ targetRoute: 'current', assetId })}
              />
            {/if}
          {/if}
        </Portal>
      {/snippet}
    </LibraryView>
  {/if}

  {#if activityOpen && authManager.authenticated && !assetViewerManager.isViewing}
    <Theme theme={appTheme}>
      <div class="fl-album-activity">
        {#if isSpace}
          <!-- FL-55: the conversation on the space itself, threaded, with the space's own like. -->
          <div class="fl-album-activity-space h-full w-[min(22rem,100vw)] border-s border-(--fl-border)">
            <SpaceMediaComments
              spaceId={album.id}
              canComment={album.isActivityEnabled}
              likes={{
                count: activityManager.likeCount,
                liked: !!activityManager.isLiked,
                onToggle: toggleSpaceLike,
              }}
              onClose={() => (activityOpen = false)}
            />
          </div>
        {:else}
          <ActivityPanel {album} onClose={() => (activityOpen = false)} />
        {/if}
      </div>
    </Theme>
  {/if}
</UserPageLayout>

{#if firstCardOpen}
  <Dialog title={$t('frameleaf_album_text_card_add')} closeLabel={$t('close')} bind:open={firstCardOpen}>
    <div class="mt-4 w-[min(32rem,100%)]">
      {#await import('$lib/components/frameleaf/AlbumTextCardEditor.svelte') then { default: AlbumTextCardEditor }}
        <AlbumTextCardEditor
          busy={firstCardSaving}
          onSave={(value) => void saveFirstCard(value)}
          onCancel={() => (firstCardOpen = false)}
        />
      {/await}
    </div>
  </Dialog>
{/if}

{#if foldersOpen && albumFolders}
  {#await import('$lib/components/frameleaf/AlbumFoldersDialog.svelte') then { default: AlbumFoldersDialog }}
    <AlbumFoldersDialog {albumId} folders={albumFolders} bind:open={foldersOpen} onSaved={onFoldersSaved} />
  {/await}
{/if}

{#if downloadOpen}{#await import('$lib/components/frameleaf/BoardsDownloadDialog.svelte') then { default: BoardsDownloadDialog }}
    <BoardsDownloadDialog
      bind:open={downloadOpen}
      count={assetCount + bookmarkCount}
      name={album.albumName || $t('unnamed_album')}
      libraryAvailable={canIncludeLibrary(downloadItems)}
      onDownload={downloadCollection}
    />
  {/await}{/if}

{#if isCollection}
  <ResultsAssetViewer
    assets={collectionAssets}
    emptyRoute={Route.viewAlbum({ id: albumId })}
    onAssetChange={updateCollectionAsset}
    onRemove={(id) => handleMutated([id])}
  />
{/if}

{#snippet spaceAssetComments(asset: AssetResponseDto)}
  <!-- FL-55: an item in a shared space is discussed in the space's threaded comments, not the album activity. -->
  <div class="h-full *:h-full">
    <Theme theme={appTheme}>
      <SpaceMediaComments
        spaceId={album.id}
        assetId={asset.id}
        canComment={album.isActivityEnabled}
        onClose={() => assetViewerManager.closeActivityPanel()}
      />
    </Theme>
  </div>
{/snippet}

<style>
  /*
   * The prototype's .activity-panel (collections.css:1503, 1708-1716, 1823-1832). SHARING-P2: a
   * full-height side sheet over the right edge at every width above a phone, so opening it never
   * squeezes the grid or wraps the header's buttons; a sheet from the bottom on phones.
   */
  /* The trip suggestion is the subheader's whole content: no extra margin, and no gap when it says nothing. */
  .fl-album-suggestions :global(.pl-notice) {
    margin: 0;
  }
  :global(.fl-library-subheader:has(> .fl-album-suggestions):not(:has(.pl-notice))) {
    padding-top: 0;
  }

  .fl-album-activity {
    position: fixed;
    inset-block: var(--fl-topbar-height) 0;
    inset-inline-end: 0;
    z-index: 40;
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
  }

  @media (max-width: 700px) {
    .fl-album-activity {
      inset-block-start: auto;
      inset-inline: 0;
      block-size: min(72dvh, 100dvh - var(--fl-topbar-height-phone));
      /* The tab bar floats over the foot of the page: the comment box ends above it. */
      padding-block-end: calc(var(--fl-tabbar-height, 0px) + var(--fl-space-2));
      overflow: hidden;
      border-block-start: 1px solid var(--fl-border);
      border-radius: var(--fl-radius-capsule) var(--fl-radius-capsule) 0 0;
    }

    .fl-album-activity :global(.activity),
    .fl-album-activity-space {
      inline-size: 100%;
      border-inline-start: 0;
    }
  }
</style>
