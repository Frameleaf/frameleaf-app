<script lang="ts">
  import { browser } from '$app/env';
  import { afterNavigate, beforeNavigate, goto, onNavigate } from '$app/navigation';
  import { navigating, page } from '$app/state';
  import { scrollMemoryClearer } from '$lib/actions/scroll-memory';
  import type { DiscoveryQuery } from '$lib/components/discovery/query';
  import ActivityPanel from '$lib/components/frameleaf/ActivityPanel.svelte';
  import type AlbumCustomOrderView from '$lib/components/frameleaf/AlbumCustomOrderView.svelte';
  import AlbumFolderSections from '$lib/components/frameleaf/AlbumFolderSections.svelte';
  import AlbumFolderStrip from '$lib/components/frameleaf/AlbumFolderStrip.svelte';
  import AlbumHeader from '$lib/components/frameleaf/AlbumHeader.svelte';
  import AlbumPeopleChips from '$lib/components/frameleaf/AlbumPeopleChips.svelte';
  import AlbumSuggestions from '$lib/components/frameleaf/AlbumSuggestions.svelte';
  import AlbumVersionsStrip from '$lib/components/frameleaf/AlbumVersionsStrip.svelte';
  import ModalDialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LibraryEmptyState from '$lib/components/frameleaf/LibraryEmptyState.svelte';
  import LibraryItemsView from '$lib/components/frameleaf/LibraryItemsView.svelte';
  import LibraryView from '$lib/components/frameleaf/LibraryView.svelte';
  import ResultsAssetViewer from '$lib/components/frameleaf/ResultsAssetViewer.svelte';
  import ResultsView from '$lib/components/frameleaf/ResultsView.svelte';
  import SharedSpaceLockedNotice from '$lib/components/frameleaf/SharedSpaceLockedNotice.svelte';
  import SpaceMediaComments from '$lib/components/frameleaf/SpaceMediaComments.svelte';
  import SurfaceTheme from '$lib/components/frameleaf/Theme.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import TimelineAssetViewer from '$lib/components/timeline/TimelineAssetViewer.svelte';
  import Portal from '$lib/elements/Portal.svelte';
  import { addToAlbumTarget } from '$lib/frameleaf/add-to-album-target.svelte';
  import { albumAncestorsIn, canEdit, isOwner, moveTargets, removalOutcome } from '$lib/frameleaf/album-directory';
  import { descendantIds } from '$lib/frameleaf/album-tree';
  import { refreshAlbumTrees } from '$lib/frameleaf/album-tree-cache';
  import { namedArchiveName } from '$lib/frameleaf/archive-name';
  import {
    canIncludeLibrary,
    collectionItems,
    downloadBoardsCollection,
    type CollectionItems,
  } from '$lib/frameleaf/boards-download';
  import { publishCollectionPage } from '$lib/frameleaf/collection-page-request';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { createLibrarySession, readLibraryView, writeLibraryView } from '$lib/frameleaf/library-session';
  import type { LibraryHead } from '$lib/frameleaf/library-head';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { HERO_PAGE_ATTRIBUTE, HERO_SHARED_ATTRIBUTE } from '$lib/frameleaf/motion';
  import { rememberOpenedAlbum } from '$lib/frameleaf/pinned-albums';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { albumSearchContext } from '$lib/frameleaf/search-context';
  import { loadAllTags } from '$lib/frameleaf/tag-store';
  import { toastUndo } from '$lib/frameleaf/toast';
  import { findTileImage } from '$lib/frameleaf/viewer-zoom';
  import { activityManager } from '$lib/managers/activity-manager.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import type { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import { withBase } from '$lib/utils/base-path';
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
  import { openFileUploadDialog } from '$lib/utils/file-uploader';
  import { handleError } from '$lib/utils/handle-error';
  import { isAlbumsRoute, navigate } from '$lib/utils/navigation';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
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
  import { look } from '$lib/frameleaf/look.svelte';
  import { CommandPaletteDefaultProvider, Theme as UiTheme, themeManager, toastManager } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiImagePlusOutline } from '@mdi/js';
  import { onDestroy, untrack, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { PageData as AlbumPageData } from './$types';

  const ALBUMS_INDEX_ROUTE = '/(user)/albums';
  const COLLECTION_BATCH_SIZE = 250;

  let { data = $bindable() }: { data: AlbumPageData } = $props();

  const { slideshowState, slideshowNavigation } = slideshowStore;

  let currentAlbum = $state(data.album);
  let timeline = $state<TimelineManager>() as TimelineManager;
  let libraryViewInstance = $state<LibraryView | undefined>(undefined);
  let itemsViewInstance = $state<LibraryItemsView | undefined>(undefined);
  let customOrderInstance = $state<AlbumCustomOrderView | undefined>(undefined);
  let hideViewer = $state(false);
  let isActivityPanelOpen = $state(false);
  let availableTags = $state<{ id: string; name: string }[]>([]);
  let folderMetadata = $state<AlbumFoldersResponseDto | undefined>(undefined);
  let selectedFolderPath = $state<string | undefined>(undefined);
  let isFoldersDialogOpen = $state(false);
  let failedFoldersAlbumId = $state<string | undefined>(undefined);
  let bookmarkTotal = $state(0);
  let isItemsFetchFailed = $state(false);
  let itemReloadVersion = $state(0);
  let mixedDatesSummary = $state<TimelineDatesToCheckResponseDto | undefined>(undefined);
  let mixedDatesVersion = $state(0);
  let customOrderVersion = $state(0);
  let isFirstCardDialogOpen = $state(false);
  let isSavingFirstCard = $state(false);
  let isDownloadDialogOpen = $state(false);
  let boardsDownloadItems = $state<CollectionItems | null>(null);
  let collectionItemsList = $state<AssetResponseDto[]>([]);
  let isCollectionFetching = $state(false);
  let isCollectionComplete = $state(false);
  let collectionDatesVersion = $state(0);
  let restoredCollectionKey = $state('');

  let mounted = true;
  let pickingPhotosForAlbum = false;
  let fixingMixedDatesInFlight = false;
  let collectionCursorToken: string | null = null;
  let collectionRequestSequence = 0;
  let refreshRequestSequence = 0;
  let slideshowRequestSequence = 0;

  $effect(() => {
    if (data.album.id !== currentAlbum.id) {
      currentAlbum = data.album;
    }
  });

  const activeUserId = $derived(authManager.user.id);
  const currentAlbumId = $derived(currentAlbum.id);
  const activeViewIdentity = $derived({
    albumId: currentAlbumId,
    isCurrentSession: authManager.captureSession(),
  });
  const isCollectionAlbum = $derived(currentAlbum.kind === AlbumKind.Collection);
  const isSharedSpace = $derived(currentAlbum.kind === AlbumKind.Space);
  const activeSearchQuery = $derived(albumSearchContext(new URL(page.url.href), currentAlbum));
  const workspaceScope = $derived(activeSearchQuery.filter.libraryScope);
  const isDesignWorkspace = $derived(workspaceScope === LibraryViewScope.Design);
  const surfaceTheme = $derived(themeManager.value === UiTheme.Dark ? 'dark' : 'light');

  const archiveDownloadName = $derived(
    namedArchiveName(
      currentAlbum.albumName,
      $t(isCollectionAlbum ? 'frameleaf_album_kind_collection' : 'frameleaf_album_kind_album'),
    ),
  );

  const exitDestination = $derived(
    isSharedSpace ? Route.sharing() : isDesignWorkspace ? withBase('/pro') : Route.albums(),
  );
  const showingOwnerBadges = $derived(timeline?.showAssetOwners ?? false);
  const hasContributorEditors = $derived(
    currentAlbum.shared && currentAlbum.albumUsers.some((entry) => entry.role === AlbumUserRole.Editor),
  );
  const hasMultipleMembers = $derived(currentAlbum.albumUsers.length > 1);

  /** Every album of this workspace, as the sidebar keeps them: enough for all this page says about other albums. */
  const allDirectoryAlbums = $derived(railSession.albums[workspaceScope ?? '']?.records ?? []);
  $effect(() => {
    void currentAlbumId;
    const scope = workspaceScope;
    // Best effort: reuse the already-loaded directory rather than forcing a full rail refresh on every click.
    untrack(() => void railSession.loadAlbums(scope).catch(() => {}));
  });
  const nestedChildAlbums = $derived(allDirectoryAlbums.filter((entry) => entry.parentId === currentAlbum.id));
  const breadcrumbAncestors = $derived(
    albumAncestorsIn(new Map(allDirectoryAlbums.map((entry) => [entry.id, entry])), currentAlbum),
  );
  const parentAlbum = $derived(breadcrumbAncestors.at(-1));
  const destinationCollections = $derived(moveTargets(allDirectoryAlbums, currentAlbum, activeUserId));
  const subtreeAlbums = $derived.by(() => {
    const below = descendantIds(allDirectoryAlbums, currentAlbum.id);
    return allDirectoryAlbums.filter(({ id }) => id === currentAlbum.id || below.has(id));
  });
  const subtreeAssetTotal = $derived(subtreeAlbums.reduce((sum, entry) => sum + entry.assetCount, 0));

  const displayedAssetCount = $derived.by(() => {
    if (isCollectionAlbum) {
      return subtreeAssetTotal;
    }
    if (folderMetadata) {
      return folderMetadata.shownPhotos + folderMetadata.shownVideos;
    }
    return currentAlbum.assetCount;
  });

  const canModifyAlbum = $derived(canEdit(currentAlbum, activeUserId));
  const isSpaceViewerOnly = $derived(isSharedSpace && !canModifyAlbum);
  const activeBulkContext = $derived({
    albumId: isCollectionAlbum || !canModifyAlbum ? null : currentAlbumId,
    ...(isSpaceViewerOnly && { spaceViewerMatching: true }),
  });

  const collectionTimelineItems = $derived(collectionItemsList.map((entry) => toTimelineAsset(entry)));

  const isMixedAlbum = $derived(
    !isCollectionAlbum &&
      (bookmarkTotal > 0 ||
        currentAlbum.libraryScope === LibraryScope.Design ||
        currentAlbum.libraryScope === LibraryScope.Both),
  );

  const isCustomOrderView = $derived(
    !isCollectionAlbum && !isMixedAlbum && currentAlbum.kind === AlbumKind.Album && Boolean(currentAlbum.isCustomOrder),
  );

  const canInsertTextCard = $derived(
    canModifyAlbum &&
      !isCollectionAlbum &&
      !isMixedAlbum &&
      currentAlbum.kind === AlbumKind.Album &&
      !currentAlbum.isSmart,
  );

  const isBoardsCollection = $derived(isDesignWorkspace && isMixedAlbum && !isSharedSpace);
  const hasFolderStrip = $derived(Boolean(folderMetadata && folderMetadata.folders.length > 0));

  const timelineQueryOptions = $derived({
    albumId: currentAlbumId,
    order: currentAlbum.order,
    ...(selectedFolderPath && { albumFolder: selectedFolderPath }),
    ...(currentAlbum.fromFolder && failedFoldersAlbumId !== currentAlbumId && { albumSections: true }),
  });

  /**
   * FL-2245: albums deleted while this page shows them. A late `on_album_update` (a smart album's rule
   * still applying, say) must not read the album again: the server answers 400 for an id that is gone.
   */
  const deletedAlbumIds = new Set<string>();

  function isViewStillActive(identity: typeof activeViewIdentity): boolean {
    return (
      mounted &&
      identity === activeViewIdentity &&
      !deletedAlbumIds.has(identity.albumId) &&
      identity.isCurrentSession()
    );
  }

  function applyCoverHeroMarks(): HTMLElement | null {
    const coverImage = currentAlbum.albumThumbnailAssetId ? findTileImage(currentAlbum.albumThumbnailAssetId) : null;
    if (!coverImage) {
      return null;
    }
    coverImage.setAttribute(HERO_SHARED_ATTRIBUTE, `album:${currentAlbum.id}`);
    coverImage.setAttribute(HERO_PAGE_ATTRIBUTE, '');
    return coverImage;
  }

  function stripCoverHeroMarks(coverImage: HTMLElement | null): void {
    if (!coverImage) {
      return;
    }
    coverImage.removeAttribute(HERO_SHARED_ATTRIBUTE);
    coverImage.removeAttribute(HERO_PAGE_ATTRIBUTE);
  }

  beforeNavigate((navigation) => {
    if (navigation.to?.route.id === ALBUMS_INDEX_ROUTE) {
      applyCoverHeroMarks();
    }
  });

  afterNavigate((navigation) => {
    if (navigation.from?.route.id !== ALBUMS_INDEX_ROUTE) {
      return;
    }
    const markedCover = applyCoverHeroMarks();
    setTimeout(() => stripCoverHeroMarks(markedCover), 0);
  });

  $effect(() => {
    rememberOpenedAlbum(currentAlbumId);
  });

  async function fetchCollectionBatch(
    cursor: string | null,
    requestToken: number,
    collectionId: string,
    sortOrder: typeof currentAlbum.order,
  ): Promise<void> {
    isCollectionFetching = true;
    await publishCollectionPage(
      () =>
        searchAssets({
          metadataSearchDto: {
            filter: { albumSubtreeIds: { any: [collectionId] } },
            orderBy: { direction: sortOrder },
            size: COLLECTION_BATCH_SIZE,
            ...(cursor && { cursor }),
          },
        }),
      () => requestToken === collectionRequestSequence && collectionId === currentAlbumId,
      (response) => {
        collectionItemsList = cursor ? [...collectionItemsList, ...response.assets.items] : response.assets.items;
        collectionCursorToken = response.assets.nextCursor;
        isCollectionComplete = response.assets.nextCursor === null;
      },
      () => {
        isCollectionFetching = false;
      },
    );
  }

  $effect(() => {
    void subtreeAlbums.length;
    void collectionDatesVersion;
    const sortOrder = currentAlbum.order;
    const targetId = currentAlbumId;
    const token = ++collectionRequestSequence;

    collectionItemsList = [];
    isCollectionFetching = false;
    collectionCursorToken = null;
    isCollectionComplete = !isCollectionAlbum;

    if (isCollectionAlbum) {
      handlePromiseError(fetchCollectionBatch(null, token, targetId, sortOrder));
    }
  });

  function loadNextCollectionBatch(): void {
    if (isCollectionFetching || isCollectionComplete || !collectionCursorToken) {
      return;
    }
    handlePromiseError(
      fetchCollectionBatch(collectionCursorToken, collectionRequestSequence, currentAlbumId, currentAlbum.order),
    );
  }

  function handleBulkMutation(removedIds: string[]): void {
    const removedSet = new Set(removedIds);
    collectionItemsList = collectionItemsList.filter((item) => !removedSet.has(item.id));
    handlePromiseError(refreshCurrentAlbum().then(() => refreshAlbumTrees()));
  }

  function replaceCollectionItem(updated: AssetResponseDto): void {
    collectionItemsList = collectionItemsList.map((item) => (item.id === updated.id ? updated : item));
  }

  $effect(() => {
    const targetScope = {
      kind: isSharedSpace ? ('space' as const) : ('album' as const),
      id: currentAlbumId,
    };
    if (librarySession.state.scope.kind !== targetScope.kind || librarySession.state.scope.id !== targetScope.id) {
      librarySession.setScope(targetScope);
    }
  });

  $effect(() => {
    if (!isCollectionAlbum) {
      restoredCollectionKey = '';
      return;
    }
    if (!browser) {
      return;
    }

    const sessionUserId = authManager.authenticated && !authManager.isSharedLink ? activeUserId : undefined;
    const contextKey = `collection:${currentAlbumId}`;
    const cacheKey = `${sessionUserId ?? ''}:${contextKey}`;
    if (restoredCollectionKey === cacheKey) {
      return;
    }

    librarySession.restore(undefined, sessionUserId, contextKey);
    librarySession.setScope({ kind: 'album', id: currentAlbumId });
    restoredCollectionKey = cacheKey;
  });

  $effect(() => {
    if (!browser || !isCollectionAlbum || !restoredCollectionKey) {
      return;
    }
    void librarySession.session;
    const sessionUserId = authManager.authenticated && !authManager.isSharedLink ? activeUserId : undefined;
    librarySession.persist(sessionUserId);
  });

  $effect(() => {
    void loadAllTags()
      .then((tags: TagResponseDto[]) => {
        availableTags = tags.map((tag) => ({ id: tag.id, name: tag.value }));
      })
      .catch(() => {
        // Keep empty tag list if tags cannot be fetched.
      });
  });

  function selectAllCollectionItems(): void {
    librarySession.selectAll(collectionItemsList.map((item) => item.id));
  }

  async function refreshCurrentAlbum(): Promise<void> {
    const identity = activeViewIdentity;
    if (!isViewStillActive(identity)) {
      return;
    }

    const token = ++refreshRequestSequence;
    const priorSnapshot = currentAlbum;
    const latestAlbum = await getAlbumInfo({ id: priorSnapshot.id });

    if (isViewStillActive(identity) && token === refreshRequestSequence && currentAlbum === priorSnapshot) {
      currentAlbum = latestAlbum;
    }
  }

  function mergeAlbumEdit(patched: AlbumResponseDto): void {
    currentAlbum = patched.id === currentAlbum.id ? { ...currentAlbum, ...patched } : patched;
  }

  async function reloadAlbumAndTree(identity = activeViewIdentity): Promise<void> {
    const activeTimeline = timeline;
    if (!isViewStillActive(identity)) {
      return;
    }

    mixedDatesVersion += 1;
    await refreshCurrentAlbum();
    if (!isViewStillActive(identity) || activeTimeline !== timeline) {
      return;
    }

    await refreshAlbumTrees();
    if (isViewStillActive(identity) && activeTimeline === timeline) {
      await activeTimeline?.refresh();
    }
  }

  async function startAlbumSlideshow(identity = activeViewIdentity): Promise<void> {
    const token = ++slideshowRequestSequence;
    const activeTimeline = timeline;
    const isStillCurrent = () =>
      isViewStillActive(identity) && token === slideshowRequestSequence && activeTimeline === timeline;

    if (!isStillCurrent()) {
      return;
    }

    try {
      const timelineCandidate =
        $slideshowNavigation === SlideshowNavigation.Shuffle
          ? await activeTimeline?.getRandomAsset()
          : activeTimeline?.months[0]?.timelineDays[0]?.viewerAssets[0]?.asset;

      if (!isStillCurrent()) {
        return;
      }

      const customIds = isCustomOrderView ? (customOrderInstance?.assetIds() ?? []) : [];
      const customCandidateId =
        $slideshowNavigation === SlideshowNavigation.Shuffle
          ? customIds[Math.floor(Math.random() * customIds.length)]
          : customIds[0];

      const leadAsset =
        (customCandidateId ? { id: customCandidateId } : undefined) ??
        timelineCandidate ??
        (collectionItemsList[0] ? toTimelineAsset(collectionItemsList[0]) : undefined);

      if (leadAsset) {
        await assetViewerManager.setAssetId(leadAsset.id, {
          isCurrent: isStillCurrent,
          onSet: () => {
            $slideshowState = SlideshowState.PlaySlideshow;
          },
        });
      }
    } catch (caughtError) {
      if (isStillCurrent()) {
        throw caughtError;
      }
    }
  }

  function openLibraryPicker() {
    pickingPhotosForAlbum = true;
    return addToAlbumTarget.pick({
      id: currentAlbum.id,
      name: currentAlbum.albumName || $t('unnamed_album'),
    });
  }

  async function handleEscapeAction(): Promise<void> {
    if (timeline) {
      timeline.suspendTransitions = true;
    }
    if (assetViewerManager.isViewing) {
      return;
    }
    if (isActivityPanelOpen) {
      isActivityPanelOpen = false;
      return;
    }
    if (itemsViewInstance?.clearSelection()) {
      return;
    }
    if (librarySession.selection.length > 0) {
      librarySession.clearSelection();
      return;
    }
    await goto(exitDestination);
  }

  async function removeAssetsFromView(assetIds: string[]): Promise<void> {
    timeline?.removeAssets(assetIds);
    await refreshCurrentAlbum();
  }

  async function handleAlbumAssetsRemoved(payload: { assetIds: string[]; albumIds: string[] }): Promise<void> {
    if (!payload.albumIds.includes(currentAlbumId)) {
      return;
    }
    mixedDatesVersion += 1;
    await removeAssetsFromView(payload.assetIds);
  }

  $effect(() => {
    const targetId = currentAlbumId;
    const albumSnapshot = currentAlbum;
    const reloadToken = itemReloadVersion;
    const isSameSession = authManager.captureSession();
    const abortController = new AbortController();

    bookmarkTotal = 0;
    isItemsFetchFailed = false;

    if (!isCollectionAlbum) {
      void getAlbumItems({ id: targetId, limit: 1 }, { signal: abortController.signal })
        .then((response) => {
          if (
            !abortController.signal.aborted &&
            isSameSession() &&
            currentAlbumId === targetId &&
            itemReloadVersion === reloadToken &&
            currentAlbum === albumSnapshot
          ) {
            bookmarkTotal = response.bookmarkCount;
          }
        })
        .catch(() => {
          if (
            !abortController.signal.aborted &&
            isSameSession() &&
            currentAlbumId === targetId &&
            itemReloadVersion === reloadToken
          ) {
            isItemsFetchFailed = true;
          }
        });
    }

    return () => {
      abortController.abort();
    };
  });

  onDestroy(
    onLibraryAccessChange((change) => {
      bookmarkTotal = 0;
      itemReloadVersion += 1;
      if (look.isV2 && (change === 'expanded' || change === 'restricted')) {
        // The cover behind the title may be a Locked photo, which the server names only after the PIN.
        handlePromiseError(refreshCurrentAlbum());
      }
    }),
  );

  $effect(() => {
    const targetId = currentAlbumId;
    const datesToken = mixedDatesVersion;
    mixedDatesSummary = undefined;

    if (!isMixedAlbum || isSharedSpace) {
      return;
    }

    const isSameSession = authManager.captureSession();
    void (async () => {
      try {
        const result = await getTimelineDatesToCheck({ albumId: targetId });
        if (isSameSession() && currentAlbumId === targetId && mixedDatesVersion === datesToken) {
          mixedDatesSummary = result;
        }
      } catch {
        // Leave date summary hidden when unavailable.
      }
    })();
  });

  async function runMixedDatesFix(): Promise<void> {
    if (fixingMixedDatesInFlight) {
      return;
    }

    fixingMixedDatesInFlight = true;
    const identity = activeViewIdentity;
    const datesToken = mixedDatesVersion;

    try {
      const targetIds = await readDatesToCheckIds({ albumId: identity.albumId });
      if (isViewStillActive(identity) && mixedDatesVersion === datesToken) {
        await itemsViewInstance?.changeDates(targetIds);
      }
    } catch (caughtError) {
      handleError(caughtError, $t('errors.failed_to_load_assets'));
    } finally {
      fixingMixedDatesInFlight = false;
    }
  }

  function handleAddTextCardClick(): void {
    if (isCustomOrderView) {
      customOrderInstance?.addCard();
    } else {
      isFirstCardDialogOpen = true;
    }
  }

  async function handleSaveFirstCard(draft: { heading: string; body: string }): Promise<void> {
    const identity = activeViewIdentity;
    const targetId = currentAlbumId;
    const priorOrder = currentAlbum.order;
    isSavingFirstCard = true;

    try {
      const createdCard = await createAlbumTextCard({
        id: targetId,
        albumTextCardCreateDto: { ...draft, afterAssetId: null },
      });
      isFirstCardDialogOpen = false;
      await refreshCurrentAlbum();

      if (!isViewStillActive(identity)) {
        return;
      }

      toastUndo($t('frameleaf_album_text_card_switched'), async () => {
        await deleteAlbumTextCard({ id: targetId, cardId: createdCard.id });
        await handleUpdateAlbumInfo(targetId, { isCustomOrder: false, order: priorOrder });
      });
    } catch (caughtError) {
      handleError(caughtError, $t('frameleaf_album_text_card_save_failed'));
    } finally {
      isSavingFirstCard = false;
    }
  }

  $effect(() => {
    if (!isDownloadDialogOpen) {
      return;
    }

    const targetId = currentAlbumId;
    const isSameSession = authManager.captureSession();
    const abortController = new AbortController();
    boardsDownloadItems = null;

    collectionItems(targetId, activeUserId, abortController.signal)
      .then((items) => {
        if (!abortController.signal.aborted && isSameSession() && currentAlbumId === targetId) {
          boardsDownloadItems = items;
        }
      })
      .catch(() => {
        // Keep library export disabled if items could not be resolved.
      });

    return () => {
      abortController.abort();
    };
  });

  function startBoardsDownload(includeLibrary: boolean): void {
    void downloadBoardsCollection({
      album: currentAlbum,
      fileName: archiveDownloadName,
      items: boardsDownloadItems,
      includeLibrary,
    });
  }

  function updateMixedSearchQuery(nextQuery: DiscoveryQuery): void {
    const baseUrl = new URL(Route.viewAlbum({ id: currentAlbumId }), page.url.origin);
    const existingView = readLibraryView(new URL(page.url.href)) ?? createLibrarySession().state;
    const updatedUrl = writeLibraryView(baseUrl, {
      ...existingView,
      scope: { kind: 'album', id: currentAlbumId },
      query: nextQuery,
    });
    void goto(updatedUrl, { replace: true, reset: false });
  }

  /** Whether an album sits inside this one, in either workspace, as the server has it now. Yes when that can't be read. */
  const mayHoldAlbums = async (albumId: string) => {
    try {
      const lists = await Promise.all(
        [undefined, LibraryViewScope.Design].map(async (scope) => {
          await railSession.refreshAlbums(scope);
          return railSession.loadAlbums(scope);
        }),
      );
      return lists.flat().some(({ parentId }) => parentId === albumId);
    } catch {
      return true;
    }
  };

  onNavigate(async (navigation) => {
    const isAbandonedDraft =
      !pickingPhotosForAlbum &&
      !isAlbumsRoute(navigation.to?.route.id) &&
      currentAlbum.kind === AlbumKind.Album &&
      currentAlbum.assetCount === 0 &&
      !currentAlbum.albumName &&
      bookmarkTotal === 0 &&
      nestedChildAlbums.length === 0 &&
      isOwner(currentAlbum, activeUserId);

    if (isAbandonedDraft && !(await mayHoldAlbums(currentAlbum.id))) {
      await handleDeleteAlbum(currentAlbum, { notify: false });
    }
  });

  $effect(() => {
    const targetId = currentAlbumId;
    void currentAlbum.assetCount;

    if (!currentAlbum.fromFolder && !currentAlbum.folderAlbum) {
      folderMetadata = undefined;
      selectedFolderPath = undefined;
      return;
    }

    const identity = activeViewIdentity;
    const abortController = new AbortController();

    getAlbumFolders({ id: targetId }, { signal: abortController.signal })
      .then((response) => {
        if (abortController.signal.aborted || !isViewStillActive(identity)) {
          return;
        }
        folderMetadata = response;
        failedFoldersAlbumId = undefined;
        if (response.versionsChanged) {
          void timeline?.refresh();
        }
      })
      .catch(() => {
        if (!abortController.signal.aborted) {
          folderMetadata = undefined;
          selectedFolderPath = undefined;
          failedFoldersAlbumId = targetId;
        }
      });

    return () => {
      abortController.abort();
    };
  });

  $effect(() => {
    void currentAlbumId;
    selectedFolderPath = undefined;
    folderMetadata = undefined;
  });

  function handleFoldersSaved(updatedFolders: AlbumFoldersResponseDto): void {
    folderMetadata = updatedFolders;
    selectedFolderPath = undefined;
    void timeline?.refresh();
  }

  $effect(() => {
    if (!currentAlbum.isActivityEnabled && activityManager.commentCount === 0) {
      isActivityPanelOpen = false;
    }
  });

  $effect(() => {
    if (assetViewerManager.isViewing) {
      return;
    }
    handlePromiseError(activityManager.init(currentAlbumId));
  });

  onDestroy(() => {
    mounted = false;
    collectionRequestSequence += 1;
    activityManager.reset();
  });

  async function toggleSpaceReaction(): Promise<void> {
    try {
      await activityManager.toggleLike();
    } catch (caughtError) {
      handleError(caughtError, $t('errors.cant_change_asset_favorite'));
    }
  }

  async function handleAlbumDeleted(deleted: AlbumResponseDto): Promise<void> {
    deletedAlbumIds.add(deleted.id);
    if (deleted.id === currentAlbumId) {
      await goto(Route.albums());
      return;
    }
    await navigating.complete;
    await refreshAlbumTrees();
  }

  async function handleAlbumAssetsAdded(payload: { albumIds: string[] }): Promise<void> {
    if (!payload.albumIds.includes(currentAlbumId)) {
      return;
    }
    mixedDatesVersion += 1;
    await refreshCurrentAlbum();
  }

  function handleAlbumMemberRoleChanged(payload: { albumId: string; userId: string; role: AlbumUserRole }): void {
    if (payload.albumId !== currentAlbumId) {
      return;
    }
    // FL-2255: someone new (a group share adds its members) can't be patched in. Patching would only
    // replace the album object and drop the re-read the share sheet asked for, so read it again: the
    // server sends this after saving, so the read includes them and the album's groups.
    if (currentAlbum.albumUsers.every((member) => member.user.id !== payload.userId)) {
      handlePromiseError(refreshCurrentAlbum());
      return;
    }
    currentAlbum = {
      ...currentAlbum,
      albumUsers: currentAlbum.albumUsers.map((member) =>
        member.user.id === payload.userId ? { ...member, role: payload.role } : member,
      ),
    };
  }

  async function handleAlbumMemberRemoved(removal: { albumId: string; userId: string }): Promise<void> {
    const result = removalOutcome(removal, {
      albumId: currentAlbumId,
      userId: activeUserId,
      isOwner: isOwner(currentAlbum, activeUserId),
      leftLocally: leftLocally(currentAlbumId),
    });

    switch (result) {
      case 'exit': {
        isActivityPanelOpen = false;
        toastManager.primary($t('frameleaf_album_access_removed', { values: { name: currentAlbum.albumName } }));
        await goto(exitDestination);
        break;
      }
      case 'refresh': {
        await reloadAlbumAndTree();
        break;
      }
      case 'tree': {
        await navigating.complete;
        await refreshAlbumTrees();
        break;
      }
      case 'ignore': {
        break;
      }
    }
  }

  async function handleAlbumUpdated(updated: AlbumResponseDto): Promise<void> {
    if (updated.id === currentAlbumId) {
      mergeAlbumEdit(updated);
    }
    await navigating.complete;
    await refreshAlbumTrees();
  }

  function handleAlbumRemoteUpdated(payload: { id: string }): void {
    if (payload.id === currentAlbumId) {
      customOrderVersion += 1;
      handlePromiseError(refreshCurrentAlbum());
    }
  }

  function handleAlbumCreated(created: AlbumResponseDto): void {
    if (created.parentId === currentAlbumId) {
      void reloadAlbumAndTree();
    }
  }

  function openAssetInViewer(item: { id: string }): void {
    void navigate({ targetRoute: 'current', assetId: item.id });
  }

  function handleUploadClick(): void {
    void openFileUploadDialog({
      albumId: currentAlbumId,
      libraryScope: isDesignWorkspace ? LibraryScope.Design : undefined,
    });
  }

  const globalActions = $derived(getGlobalActions($t));
  const albumUploadActions = $derived(
    getAlbumAssetsActions($t, currentAlbum, isDesignWorkspace ? LibraryScope.Design : undefined),
  );

  const escapeCommand = $derived({
    title: $t('go_back'),
    icon: mdiArrowLeft,
    onAction: handleEscapeAction,
    $if: () => !assetViewerManager.isViewing,
    shortcuts: { key: 'Escape' },
  });
</script>

<OnEvents
  onAlbumCreate={handleAlbumCreated}
  onSharedLinkCreate={refreshCurrentAlbum}
  onSharedLinkDelete={refreshCurrentAlbum}
  onAlbumDelete={handleAlbumDeleted}
  onAlbumAddAssets={handleAlbumAssetsAdded}
  onAlbumRemoveAssets={handleAlbumAssetsRemoved}
  onAlbumShare={() => reloadAlbumAndTree()}
  onAlbumUserUpdate={handleAlbumMemberRoleChanged}
  onAlbumUserDelete={handleAlbumMemberRemoved}
  onAlbumUpdate={handleAlbumUpdated}
  onAlbumRemoteUpdate={handleAlbumRemoteUpdated}
/>

<CommandPaletteDefaultProvider
  name={$t('album')}
  actions={[
    ...(look.isV2 && isDesignWorkspace && !canModifyAlbum ? [] : [albumUploadActions.Upload]),
    globalActions.Cast,
    escapeCommand,
  ]}
/>

{#snippet albumHeaderBlock(
  filteredCount: number | null = null,
  addMenu: Snippet | undefined = undefined,
  narrowed = false,
  head: LibraryHead | undefined = undefined,
)}
  {#key currentAlbumId}
    {@const viewIdentity = activeViewIdentity}
    <AlbumHeader
      album={currentAlbum}
      uploadScope={isDesignWorkspace ? LibraryScope.Design : undefined}
      childAlbums={nestedChildAlbums}
      parent={parentAlbum}
      ancestors={breadcrumbAncestors}
      collections={destinationCollections}
      albums={allDirectoryAlbums}
      likeCount={activityManager.likeCount}
      commentCount={activityManager.commentCount}
      activityOpen={isActivityPanelOpen}
      canShowOwnerBadges={hasContributorEditors}
      ownerBadges={showingOwnerBadges}
      assetCount={displayedAssetCount}
      itemCount={displayedAssetCount + bookmarkTotal}
      {filteredCount}
      {narrowed}
      pendingInvites={data.pendingInvites}
      onAlbumChange={mergeAlbumEdit}
      onRefresh={() => reloadAlbumAndTree(viewIdentity)}
      onAddPhotos={() => handlePromiseError(openLibraryPicker())}
      onAddTextCard={canInsertTextCard ? handleAddTextCardClick : undefined}
      onSlideshow={() => handlePromiseError(startAlbumSlideshow(viewIdentity))}
      onToggleActivity={() => {
        isActivityPanelOpen = !isActivityPanelOpen;
      }}
      onToggleOwnerBadges={() => timeline?.toggleShowAssetOwners()}
      datesToCheck={isMixedAlbum ? mixedDatesSummary?.count : timeline?.datesToCheckCount}
      onFixDates={() => void (isMixedAlbum ? runMixedDatesFix() : libraryViewInstance?.fixDates())}
      onDownload={isBoardsCollection
        ? () => {
            isDownloadDialogOpen = true;
          }
        : undefined}
      onFolders={hasFolderStrip && folderMetadata?.canEdit
        ? () => {
            isFoldersDialogOpen = true;
          }
        : undefined}
      {addMenu}
      {head}
    />
    {#if isMixedAlbum}
      {@render tripSuggestionsBlock()}
    {/if}
  {/key}
{/snippet}

{#snippet customOrderHeaderBlock()}
  <section class="pt-2">{@render albumHeaderBlock()}</section>
{/snippet}

{#snippet tripSuggestionsBlock()}
  {#if !isCollectionAlbum && !isSharedSpace && canModifyAlbum && !currentAlbum.fromFolder && !currentAlbum.folderAlbum}
    {#key currentAlbumId}
      {@const viewIdentity = activeViewIdentity}
      <AlbumSuggestions
        albumId={currentAlbumId}
        albumName={currentAlbum.albumName || $t('unnamed_album')}
        onChanged={() => reloadAlbumAndTree(viewIdentity)}
      />
    {/key}
  {/if}
{/snippet}

<PageShell
  fill={isMixedAlbum}
  scrollbar={false}
  onUploadClick={handleUploadClick}
  use={[[scrollMemoryClearer, { routeStartsWith: Route.albums() }]]}
>
  {#if isItemsFetchFailed}
    <InlineError
      compact
      message={$t('frameleaf_album_links_unavailable')}
      onRetry={() => {
        itemReloadVersion += 1;
      }}
    />
  {/if}

  {#if isCollectionAlbum}
    <div
      class="relative h-full overflow-hidden *:h-full md:px-4 md:[--fl-library-gutter-end:1rem] md:[--fl-library-gutter-start:1rem]"
    >
      <SurfaceTheme theme={surfaceTheme}>
        <div class="h-full overflow-y-auto">
          <section class="pt-2 max-md:px-2">{@render albumHeaderBlock()}</section>
          <ResultsView
            assets={collectionTimelineItems}
            bulkContext={activeBulkContext}
            downloadFileName={archiveDownloadName}
            tagOptions={availableTags}
            onEndReached={loadNextCollectionBatch}
            onRemoved={handleBulkMutation}
            onApplied={(action) => {
              if (action === 'change-date' || action === 'fix-dates') {
                collectionDatesVersion += 1;
              }
            }}
            onSelectAll={selectAllCollectionItems}
            onOpen={openAssetInViewer}
          />
        </div>
      </SurfaceTheme>
    </div>
  {:else if isCustomOrderView}
    <div
      class="relative h-full overflow-hidden *:h-full md:px-4 md:[--fl-library-gutter-end:1rem] md:[--fl-library-gutter-start:1rem]"
    >
      <SurfaceTheme theme={surfaceTheme}>
        <div class="h-full overflow-y-auto max-md:px-2">
          {#key currentAlbumId}
            {#await import('$lib/components/frameleaf/AlbumCustomOrderView.svelte') then module}
              <module.default
                bind:this={customOrderInstance}
                album={currentAlbum}
                editable={canModifyAlbum}
                bulkContext={activeBulkContext}
                downloadFileName={archiveDownloadName}
                tagOptions={availableTags}
                refreshKey={`${currentAlbum.assetCount}:${customOrderVersion}`}
                onRemoved={handleBulkMutation}
                header={customOrderHeaderBlock}
                onOpen={openAssetInViewer}
              />
            {/await}
          {/key}
        </div>
      </SurfaceTheme>
    </div>
  {:else if isMixedAlbum}
    {#key currentAlbumId}
      <LibraryItemsView
        bind:this={itemsViewInstance}
        onApplied={(action) => {
          if (action === 'change-date' || action === 'fix-dates') {
            mixedDatesVersion += 1;
          }
        }}
        title={currentAlbum.albumName || $t('unnamed_album')}
        query={activeSearchQuery}
        album={currentAlbum}
        context={Route.viewAlbum({ id: currentAlbumId })}
        workspace={isDesignWorkspace ? 'design' : 'personal'}
        onQueryChange={updateMixedSearchQuery}
        header={albumHeaderBlock}
        bulkContext={activeBulkContext}
      />
    {/key}
  {:else}
    <LibraryView
      bind:this={libraryViewInstance}
      enableRouting
      selectAll={currentAlbum.fromFolder || currentAlbum.folderAlbum ? 'shown' : isSharedSpace ? 'matching' : 'loaded'}
      bind:timelineManager={timeline}
      options={timelineQueryOptions}
      destination={{ kind: 'album', id: currentAlbumId }}
      headerHasSlideshow
      headHoldsRow={!isDesignWorkspace}
      bulkContext={activeBulkContext}
      downloadFileName={archiveDownloadName}
      tagOptions={availableTags}
      onMutated={handleBulkMutation}
      sidePanelOpen={isActivityPanelOpen}
      onOpen={openAssetInViewer}
    >
      {#snippet children(head)}
        <SurfaceTheme theme={surfaceTheme}>
          <section class={look.shell && !isDesignWorkspace ? '' : 'pt-2'}>
            {@render albumHeaderBlock(null, undefined, false, head)}
          </section>
        </SurfaceTheme>
      {/snippet}

      {#snippet subheader()}
        {#if hasFolderStrip && folderMetadata}
          <AlbumFolderStrip
            folders={folderMetadata}
            selected={selectedFolderPath}
            onSelect={(folder) => {
              selectedFolderPath = folder;
            }}
            onOpenSettings={folderMetadata.canEdit
              ? () => {
                  isFoldersDialogOpen = true;
                }
              : undefined}
          />
        {/if}
        {#key currentAlbumId}
          <AlbumPeopleChips albumId={currentAlbumId} refreshKey={currentAlbum.assetCount} />
        {/key}
        {#if currentAlbum.kind === AlbumKind.Space}
          <SharedSpaceLockedNotice lockedItemsShared={Boolean(data.spaceSync?.lockedItemsShared)} />
        {/if}
        <div class="fl-album-suggestions">{@render tripSuggestionsBlock()}</div>
      {/snippet}

      {#snippet footer()}
        {#if hasFolderStrip && folderMetadata && !selectedFolderPath && folderMetadata.sections.length > 0}
          <AlbumFolderSections
            folders={folderMetadata}
            onOpen={(assetId) => void navigate({ targetRoute: 'current', assetId })}
            onShowAll={(folder) => {
              selectedFolderPath = folder;
            }}
          />
        {/if}
      {/snippet}

      {#snippet empty()}
        {@const canAddItems = canModifyAlbum && !currentAlbum.isSmart}
        <!-- FL-2257: a space whose albums show in the strip above isn't empty, and a space is never "this album". -->
        {#if !(hasFolderStrip && !selectedFolderPath && folderMetadata?.sections.length) && !currentAlbum.spaceAlbumCount}
          <LibraryEmptyState
            icon={mdiImagePlusOutline}
            title={$t(isSharedSpace ? 'frameleaf_space_empty_title' : 'frameleaf_album_empty_title')}
            message={$t(
              currentAlbum.isSmart
                ? 'frameleaf_albums_empty_smart_text'
                : canAddItems
                  ? 'frameleaf_album_empty_body'
                  : isSharedSpace
                    ? 'frameleaf_space_empty_viewer'
                    : 'frameleaf_album_empty_viewer',
            )}
            action={canAddItems
              ? { label: $t('add_photos'), onClick: () => handlePromiseError(openLibraryPicker()) }
              : undefined}
          />
        {/if}
      {/snippet}

      {#snippet viewer()}
        <Portal target="body">
          {#if assetViewerManager.isViewing}
            <TimelineAssetViewer
              bind:invisible={hideViewer}
              timelineManager={timeline}
              album={currentAlbum}
              isShared={hasMultipleMembers}
              withStacked
              activityPanel={isSharedSpace ? spaceCommentsPanel : undefined}
            />
            {#if folderMetadata && assetViewerManager.asset}
              <AlbumVersionsStrip
                albumId={currentAlbumId}
                assetId={assetViewerManager.asset.id}
                onPick={(assetId) => void navigate({ targetRoute: 'current', assetId })}
              />
            {/if}
          {/if}
        </Portal>
      {/snippet}
    </LibraryView>
  {/if}

  {#if isActivityPanelOpen && authManager.authenticated && !assetViewerManager.isViewing}
    <SurfaceTheme theme={surfaceTheme}>
      <div class="album-activity-sheet">
        {#if isSharedSpace}
          <div class="album-activity-space h-full w-[min(22rem,100vw)] border-s border-(--fl-border)">
            <SpaceMediaComments
              spaceId={currentAlbum.id}
              canComment={currentAlbum.isActivityEnabled}
              likes={{
                count: activityManager.likeCount,
                liked: Boolean(activityManager.isLiked),
                onToggle: toggleSpaceReaction,
              }}
              onClose={() => {
                isActivityPanelOpen = false;
              }}
            />
          </div>
        {:else}
          <ActivityPanel
            album={currentAlbum}
            onClose={() => {
              isActivityPanelOpen = false;
            }}
          />
        {/if}
      </div>
    </SurfaceTheme>
  {/if}
</PageShell>

{#if isFirstCardDialogOpen}
  <ModalDialog title={$t('frameleaf_album_text_card_add')} closeLabel={$t('close')} bind:open={isFirstCardDialogOpen}>
    <div class="mt-4 w-[min(32rem,100%)]">
      {#await import('$lib/components/frameleaf/AlbumTextCardEditor.svelte') then module}
        <module.default
          busy={isSavingFirstCard}
          onSave={(draft) => void handleSaveFirstCard(draft)}
          onCancel={() => {
            isFirstCardDialogOpen = false;
          }}
        />
      {/await}
    </div>
  </ModalDialog>
{/if}

{#if isFoldersDialogOpen && folderMetadata}
  {#await import('$lib/components/frameleaf/AlbumFoldersDialog.svelte') then module}
    <module.default
      albumId={currentAlbumId}
      folders={folderMetadata}
      bind:open={isFoldersDialogOpen}
      onSaved={handleFoldersSaved}
    />
  {/await}
{/if}

{#if isDownloadDialogOpen}
  {#await import('$lib/components/frameleaf/BoardsDownloadDialog.svelte') then module}
    <module.default
      bind:open={isDownloadDialogOpen}
      count={displayedAssetCount + bookmarkTotal}
      name={currentAlbum.albumName || $t('unnamed_album')}
      libraryAvailable={canIncludeLibrary(boardsDownloadItems)}
      onDownload={startBoardsDownload}
    />
  {/await}
{/if}

{#if isCollectionAlbum}
  <ResultsAssetViewer
    assets={collectionItemsList}
    emptyRoute={Route.viewAlbum({ id: currentAlbumId })}
    onAssetChange={replaceCollectionItem}
    onRemove={(assetId) => handleBulkMutation([assetId])}
  />
{/if}

{#snippet spaceCommentsPanel(asset: AssetResponseDto, onActivity: () => void, seenBefore: string | null | undefined)}
  <div class="h-full *:h-full">
    <SurfaceTheme theme={surfaceTheme}>
      <SpaceMediaComments
        spaceId={currentAlbum.id}
        assetId={asset.id}
        canComment={currentAlbum.isActivityEnabled}
        {onActivity}
        {seenBefore}
        onClose={() => assetViewerManager.closeActivityPanel()}
      />
    </SurfaceTheme>
  </div>
{/snippet}

<style>
  .fl-album-suggestions :global(.pl-notice) {
    margin: 0;
  }

  :global(.fl-library-subheader:has(> .fl-album-suggestions):not(:has(.pl-notice))) {
    padding-top: 0;
  }

  .album-activity-sheet {
    position: fixed;
    inset-block: var(--fl-topbar-height) 0;
    inset-inline-end: 0;
    z-index: 40;
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
  }

  @media (max-width: 700px) {
    .album-activity-sheet {
      inset-block-start: auto;
      inset-inline: 0;
      block-size: min(72dvh, 100dvh - var(--fl-topbar-height-phone));
      padding-block-end: calc(var(--fl-tabbar-height, 0px) + var(--fl-space-2));
      overflow: hidden;
      border-block-start: 1px solid var(--fl-border);
      border-radius: var(--fl-radius-capsule) var(--fl-radius-capsule) 0 0;
    }

    .album-activity-sheet :global(.activity),
    .album-activity-space {
      inline-size: 100%;
      border-inline-start: 0;
    }
  }
</style>
