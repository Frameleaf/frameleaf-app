<script lang="ts">
  import { fullscreenControl, viewerSession } from '$lib/frameleaf/viewer/viewer-session.svelte';
  import {
    hasNewSharing,
    markSharingSeen,
    sharingHere,
    sharingSeenAt,
    type SharingHere,
  } from '$lib/frameleaf/viewer/viewer-sharing';
  import { listenToViewerKeys, useViewerKeys } from '$lib/frameleaf/viewer/viewer-input.svelte';
  import {
    AssetTypeEnum,
    AssetVisibility,
    getAssetDevelop,
    getAssetInfo,
    getAssetSharing,
    getStack,
    recordAssetView,
    type AlbumResponseDto,
    type AssetResponseDto,
    type AssetSharingResponseDto,
    type PersonResponseDto,
    type StackResponseDto,
  } from '@frameleaf/sdk';
  import { CommandPaletteDefaultProvider, Icon } from '@frameleaf/ui';
  import {
    mdiCheck,
    mdiClose,
    mdiMagnifyMinusOutline,
    mdiMagnifyPlusOutline,
    mdiPanorama,
    mdiPanoramaVariantOutline,
  } from '@mdi/js';
  import { MediaQuery } from 'svelte/reactivity';
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import { browser } from '$app/env';
  import { replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import { focusTrap } from '$lib/actions/focus-trap';
  import type { Action, OnAction, PreAction } from '$lib/components/asset-viewer/actions/action';
  import NextAssetAction from '$lib/components/asset-viewer/actions/NextAssetAction.svelte';
  import PreviousAssetAction from '$lib/components/asset-viewer/actions/PreviousAssetAction.svelte';
  import AssetViewerNavBar from '$lib/components/asset-viewer/AssetViewerNavBar.svelte';
  import { preloadManager } from '$lib/components/asset-viewer/PreloadManager.svelte';
  import CreateLinkedStrip from '$lib/components/frameleaf/create/CreateLinkedStrip.svelte';
  import { pendingRender } from '$lib/components/frameleaf/editor/pending-render.svelte';
  import PartnerLockedItemState from '$lib/components/frameleaf/settings/security/locked-encryption/PartnerLockedItemState.svelte';
  import SlideshowSettingsPanel from '$lib/components/frameleaf/SlideshowSettingsPanel.svelte';
  import ViewerFilmstrip from '$lib/components/frameleaf/ViewerFilmstrip.svelte';
  import ViewerLiveBadge from '$lib/components/frameleaf/ViewerLiveBadge.svelte';
  import ViewerOfflineBanner from '$lib/components/frameleaf/ViewerOfflineBanner.svelte';
  import ViewerSharingPanel from '$lib/components/frameleaf/ViewerSharingPanel.svelte';
  import ViewerStackStrip from '$lib/components/frameleaf/ViewerStackStrip.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import { AssetAction } from '$lib/constants';
  import { readEditorContinuity } from '$lib/frameleaf/editor-continuity';
  import {
    enterSystemVideoFullscreen,
    exitFullscreen,
    fullscreenElement as currentFullscreenElement,
    onFullscreenChange as subscribeFullscreenChange,
    requestFullscreen,
  } from '$lib/frameleaf/fullscreen';
  import { dock, motionFade, motionFly, prefersReducedMotion } from '$lib/frameleaf/motion';
  import {
    bumpPlaybackRevision,
    currentDevelopPlaybackRevision,
    markDevelopPlaybackUnresolved,
    playbackCacheKey,
    setDevelopPlaybackRevision,
  } from '$lib/frameleaf/playback-revision.svelte';
  import { isForwardKey } from '$lib/frameleaf/reading-direction';
  import { sendCopyPermitted } from '$lib/frameleaf/send-copy';
  import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
  import { slideshowStage, type SlideshowDirection } from '$lib/frameleaf/slideshow-stage.svelte';
  import { DURATION, EXIT_DURATION, ICON_SIZE } from '$lib/frameleaf/tokens';
  import { videoSeek } from '$lib/frameleaf/video-seek.svelte';
  import { isGestureExempt, isVideoSurface, ViewerGesture, type DismissDrag } from '$lib/frameleaf/viewer-gesture';
  import { isDialogOpen, isTypingTarget } from '$lib/frameleaf/viewer-keys';
  import { isPanorama, isPanoramaVideoProjection } from '$lib/frameleaf/viewer-media';
  import type { ViewerPosition } from '$lib/frameleaf/viewer-position';
  import { filmstrip } from '$lib/frameleaf/look2-filmstrip.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { askHiddenByRules } from '$lib/frameleaf/may-leave';
  import { activityManager } from '$lib/managers/activity-manager.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { castManager } from '$lib/managers/cast-manager.svelte';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { languageManager } from '$lib/managers/language-manager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { getAssetActions } from '$lib/services/asset.service';
  import { isEnabled } from '$lib/utils';
  import { faceManager } from '$lib/stores/face.svelte';
  import { ocrManager } from '$lib/stores/ocr.svelte';
  import { alwaysLoadOriginalVideo } from '$lib/stores/preferences.store';
  import { SlideshowNavigation, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import { getSharedLink, handlePromiseError } from '$lib/utils';
  import type { OnUndoDelete } from '$lib/utils/actions';
  import { navigateToAsset } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { InvocationTracker } from '$lib/utils/invocationTracker';
  import { navigate } from '$lib/utils/navigation';
  import { SlideshowHistory } from '$lib/utils/slideshow-history';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import DetailPanel from './DetailPanel.svelte';
  import ImagePanoramaViewer from './ImagePanoramaViewer.svelte';
  import OcrButton from './OcrButton.svelte';
  import PhotoViewer from './PhotoViewer.svelte';
  import SlideshowBar from './SlideshowBar.svelte';
  import SlideshowMemoriesOverlay from './SlideshowMemoriesOverlay.svelte';
  import SlideshowMetadataOverlay from './SlideshowMetadataOverlay.svelte';
  import {
    captureHoldover,
    fadeAway,
    infoCardIn,
    isPhoneSheet,
    neighbourThumbnail,
    SWIPE_GAP,
    ViewerSwipe,
    type HoldoverBox,
    type SwipeOrder,
  } from './viewer-motion';

  const createLazyLoader = <T,>(importer: () => Promise<T>) => {
    let cached: Promise<T> | undefined;
    return () =>
      (cached ??= importer().catch((error) => {
        cached = undefined;
        throw error;
      }));
  };

  const loadVideoViewer = createLazyLoader(() => import('./VideoWrapperViewer.svelte'));
  const loadQuickEditor = createLazyLoader(() => import('$lib/components/frameleaf/editor/QuickEditor.svelte'));
  const loadFaceTagger = createLazyLoader(() => import('$lib/components/frameleaf/FaceTagger.svelte'));

  export interface AssetCursor {
    current: AssetResponseDto;
    nextAsset?: AssetResponseDto;
    previousAsset?: AssetResponseDto;
  }

  interface AssetViewerProps {
    cursor: AssetCursor;
    showNavigation?: boolean;
    withStacked?: boolean;
    /** Kept for callers; the Sharing panel reads where the item is shared from the server instead. */
    isShared?: boolean;
    album?: AlbumResponseDto;
    person?: PersonResponseDto;
    onAssetChange?: (asset: AssetResponseDto) => void;
    onAssetUpdate?: (asset: AssetResponseDto) => void;
    onAssetSuppressed?: (asset: AssetResponseDto) => void | Promise<void>;
    preAction?: PreAction;
    onAction?: OnAction;
    onUndoDelete?: OnUndoDelete;
    onClose?: (assetId: string) => void;
    onRandom?: () => Promise<{ id: string } | undefined>;
    /** Returns the collection's first or last item for Ascending runs and Repeat wraparound. */
    getEdgeAsset?: (edge: 'first' | 'last') => Promise<{ id: string } | undefined>;
    /** Caller-held neighbours for the optional filmstrip. */
    filmstripAssets?: TimelineAsset[];
    /** Custom asset transition handler for routes without an asset URL parameter. */
    onNavigateToAsset?: (asset: Pick<AssetResponseDto, 'id'>) => Promise<void>;
    /** Custom per-item conversation snippet, shown in the Sharing panel's comments area. Its second
     * argument is called after a reaction or comment there, so the Sharing badge is read again; its
     * third is the latest activity seen before the panel opened, so newer entries are marked. */
    activityPanel?: Snippet<[AssetResponseDto, () => void, string | null | undefined]>;
    /** Current position within the collection for the header/footer counter. */
    position?: ViewerPosition | null;
    /** Optional caller-managed step (e.g. album text card); return true when handled. */
    onStep?: (order: 'previous' | 'next') => boolean | Promise<boolean>;
    /** Optional caller-owned full-screen page rendered over the viewer canvas. */
    ownPage?: Snippet<[{ step: (order: 'previous' | 'next') => void; close: () => void; slideshow: boolean }]>;
  }

  let {
    cursor,
    showNavigation = true,
    withStacked = false,
    // Callers keep passing it; the Sharing panel asks the server where the item is shared.
    isShared: _,
    album,
    person,
    onAssetChange,
    onAssetUpdate: notifyAssetUpdate,
    onAssetSuppressed,
    preAction,
    onAction,
    onUndoDelete,
    onClose,
    onRandom,
    getEdgeAsset,
    filmstripAssets = [],
    onNavigateToAsset,
    activityPanel,
    position = null,
    onStep,
    ownPage,
  }: AssetViewerProps = $props();

  // FL-2259: each viewer opens with the controls showing and the page not full screen.
  viewerSession.reset();
  const paged = $derived(Boolean(ownPage));

  const {
    restartProgress: restartSlideshowProgress,
    stopProgress: stopSlideshowProgress,
    slideshowNavigation,
    slideshowState,
    slideshowRepeat,
    slideshowTransition,
    slideshowDelay,
    settingsOpen: slideshowSettingsOpen,
  } = slideshowStore;

  let slideshowDirection = $state<SlideshowDirection>('next');
  const slideshowActive = $derived($slideshowState !== SlideshowState.None);

  let previewStackedAsset = $state<AssetResponseDto>();
  let stack = $state<StackResponseDto | null>(null);

  const asset = $derived(previewStackedAsset ?? cursor.current);
  let developLookupGeneration = 0;
  let viewerAlive = true;
  let viewGeneration = 0;
  let slideshowGeneration = 0;
  let slideshowNavigationGeneration = 0;
  const captureSlideshow = () => {
    const generation = slideshowGeneration;
    const navigationGeneration = slideshowNavigationGeneration;
    const isCurrentSession = authManager.captureSession();
    return () =>
      viewerAlive &&
      generation === slideshowGeneration &&
      navigationGeneration === slideshowNavigationGeneration &&
      isCurrentSession() &&
      $slideshowState === SlideshowState.PlaySlideshow;
  };
  const captureView = () => {
    const id = asset.id;
    const generation = viewGeneration;
    const isCurrentSession = authManager.captureSession();
    return () => viewerAlive && generation === viewGeneration && asset.id === id && isCurrentSession();
  };
  /**
   * The owner's photo may have a saved edit, and the address of its preview follows that edit. The
   * photo is on screen from the first frame all the same (its thumbhash and thumbnail never depend on
   * the edit, and the viewer's opening zoom needs somewhere to land); this lookup only settles which
   * preview address is current. A photo with no saved edit keeps the address it started with, so
   * nothing reloads; one with an edit swaps its preview once.
   */
  const hasDevelopLookup = (current: AssetResponseDto) =>
    current.type === AssetTypeEnum.Image &&
    authManager.authenticated &&
    !authManager.isSharedLink &&
    current.ownerId === authManager.user.id;
  // The item whose preview address is settled: its lookup answered, failed, or took too long to wait for.
  let previewSettledFor = $state<string>();
  /**
   * Until then the photo shows its thumbnail and does not ask for the preview, so a photo with a
   * saved edit never requests (or flashes a cached copy of) the preview from before the edit.
   */
  const holdPreview = $derived(hasDevelopLookup(asset) && previewSettledFor !== asset.id);
  // A slow lookup stops holding the preview back: it loads at the address known so far and swaps if needed.
  const PREVIEW_HOLD_MS = 400;
  $effect(() => {
    const current = asset;
    const generation = ++developLookupGeneration;
    if (!hasDevelopLookup(current)) {
      return;
    }
    let active = true;
    const holdTimer = setTimeout(() => (previewSettledFor = current.id), PREVIEW_HOLD_MS);
    const settle = () => {
      clearTimeout(holdTimer);
      previewSettledFor = current.id;
    };
    void getAssetDevelop({ id: current.id })
      .then((develop) => {
        if (!active || generation !== developLookupGeneration) {
          return;
        }
        setDevelopPlaybackRevision(current.id, develop.currentRevisionId);
        settle();
      })
      .catch(() => {
        if (!active || generation !== developLookupGeneration) {
          return;
        }
        // A fresh key still reaches the media route, which chooses the current version itself.
        markDevelopPlaybackUnresolved(current.id);
        bumpPlaybackRevision(current.id);
        settle();
      });
    return () => {
      active = false;
      clearTimeout(holdTimer);
    };
  });
  const nextAsset = $derived(cursor.nextAsset);
  const previousAsset = $derived(cursor.previousAsset);
  const sharedLink = getSharedLink();

  /**
   * FL-148: outside a slideshow, `cursor.nextAsset` / `cursor.previousAsset` come from an async
   * neighbour lookup the caller runs after the asset changes (TimelineAssetViewer's `loadCloseAssets`),
   * which can still be in flight - most visibly at a month boundary, where it lazily loads the next
   * timeline bucket over the network. A real ArrowRight/ArrowLeft press (or button click) that lands
   * before that lookup resolves must not be dropped as if there were no such neighbour: it is queued
   * here and replayed by the `$effect` below once the lookup settles for this same asset.
   *
   * `queuedAt` bounds how long a queued press stays valid (see `PENDING_NAVIGATION_TTL_MS`): a lookup
   * that only settles long after the press is no longer "the same interaction" as far as the person is
   * concerned, and replaying it then would move them without a fresh keypress or click.
   */
  let pendingNavigation = $state<{ order: 'previous' | 'next'; forAssetId: string; queuedAt: number } | undefined>();

  /** FL-148: see `pendingNavigation`'s doc comment; ~1.5s is long enough to ride out a normal bucket
   * fetch but short enough that a press this stale no longer reads as "the same interaction". */
  const PENDING_NAVIGATION_TTL_MS = 1500;
  const PEEK_SELECTOR = { next: '[data-viewer-peek="next"]', previous: '[data-viewer-peek="previous"]' } as const;

  /**
   * FL-148: a second arrow press (or click) that arrives while the first navigation is still in
   * flight used to be dropped outright (`tracker.isActive()` returning early with nothing queued).
   * The latest such request is kept here and replayed - through the normal `navigateAsset` path,
   * including the neighbour-not-loaded queueing above - once the in-flight one settles.
   */
  let queuedWhileBusy: 'previous' | 'next' | undefined;

  /**
   * FL-148: the single guard both the ArrowLeft/ArrowRight shortcut and the two replay paths below
   * check - the same conditions `NextAssetAction`/`PreviousAssetAction` used to be conditionally
   * rendered under. A press queued before the neighbour resolved (or before a prior navigation
   * finished) must be re-checked against this at replay time too: the person may have opened the
   * editor, entered face-edit mode, started a slideshow, or the caller may have turned navigation off,
   * in the meantime, and a stale press must not swap the asset out from under any of those.
   */
  const canNavigateByKey = () =>
    $slideshowState === SlideshowState.None &&
    showNavigation &&
    !assetViewerManager.isShowEditor &&
    !assetViewerManager.isFaceEditMode;

  // FL-148 P1: the moment any of those guards turns false, drop whatever was queued - it must not
  // survive into the editor, face-edit mode or a slideshow just because its neighbour or its
  // in-flight navigation happened to resolve after the person moved on.
  $effect(() => {
    if (canNavigateByKey()) {
      return;
    }
    pendingNavigation = undefined;
    queuedWhileBusy = undefined;
  });

  // Year in Review groundwork: count each asset the person opens once. Slideshows advance on their own and
  // shared-link visitors are not the library's people, so neither counts.
  let countedViewFor: string | undefined;
  $effect(() => {
    const { id, lockedEncryption } = cursor.current;
    // An encrypted Locked item that doesn't open yet isn't seen: it counts once it opens, and moving onto it
    // still ends the previous view, so going back counts that asset again.
    if (lockedEncryption && !lockedEncryption.openable) {
      countedViewFor = undefined;
      return;
    }
    if (countedViewFor === id || !authManager.authenticated || authManager.isSharedLink) {
      return;
    }
    // Mark slideshow slides as seen too, so stopping on one does not count it as an opening.
    countedViewFor = id;
    if (slideshowActive) {
      return;
    }
    void (async () => {
      try {
        await recordAssetView({ id });
      } catch {
        // A lost count is not worth a toast.
      }
    })();
  });

  // A reload reconstructs the viewer with isShowEditor=false. If this tab has an unsaved draft,
  // reopen its editor only after the owner asset has passed the usual route and privacy checks.
  // Edits left on a photo by going on to the next one in the editor wait until it is opened there again.
  let resumedEditorFor: string | undefined;
  $effect(() => {
    const editable =
      authManager.authenticated &&
      !authManager.isSharedLink &&
      asset.ownerId === authManager.user.id &&
      !asset.isTrashed &&
      (asset.type === AssetTypeEnum.Image || asset.type === AssetTypeEnum.Video);
    if (!editable || resumedEditorFor === asset.id) {
      return;
    }
    resumedEditorFor = asset.id;
    const left = readEditorContinuity(asset.id);
    if (left && !left.setAside) {
      untrack(() => assetViewerManager.openEditor());
    }
  });

  let requestedOriginalVideo = $state($alwaysLoadOriginalVideo);
  const speechOriginal = $derived(videoSeek.pending?.assetId === asset.id && videoSeek.pending.original === true);
  $effect(() => {
    if (speechOriginal) {
      requestedOriginalVideo = true;
    }
  });
  // FL-630: a video without a playback copy plays its original (unless real-time playback makes one as it
  // plays), so the player asks for the original directly
  const isPlayingOriginalVideo = $derived(
    (requestedOriginalVideo ||
      speechOriginal ||
      (asset.playbackCopy === false && !featureFlagsManager.value.realtimeTranscoding)) &&
      (!sharedLink || sendCopyPermitted(sharedLink)),
  );
  let slideshowStartAssetId = $state<string>();

  const setPlayOriginalVideo = (playOriginal: boolean) => {
    requestedOriginalVideo = playOriginal;
    if (!playOriginal && speechOriginal) {
      videoSeek.pending = null;
    }
  };

  const refreshStack = async () => {
    if (authManager.isSharedLink || !withStacked) {
      return;
    }
    const currentItem = asset;
    const stillCurrent = captureView();
    const fetchedStack = currentItem.stack ? await getStack({ id: currentItem.stack.id }) : stack;
    if (stillCurrent()) {
      stack = fetchedStack?.assets.some(({ id }) => id === currentItem.id) ? fetchedStack : null;
    }
  };

  const reloadPartnerItem = async () => {
    try {
      handleAssetUpdate(await getAssetInfo({ id: asset.id }), true);
    } catch (error) {
      handleError(error, $t('frameleaf_le_unlock_failed'));
    }
  };

  /** `complete`: read by itself, so it says whether a Locked rule hides the photo. */
  const handleAssetUpdate = (updated: AssetResponseDto, complete = false) => {
    if (asset.id !== updated.id) {
      return;
    }
    if (updated.visibility === AssetVisibility.Locked && !sessionAccess.isElevated) {
      if (onAssetSuppressed) {
        void onAssetSuppressed(updated);
      } else {
        void onAssetsDelete([updated.id]);
      }
      return;
    }
    if (asset.hiddenByRules && !complete) {
      void askHiddenByRules(updated, () => getAssetInfo({ ...authManager.params, id: updated.id })).then((current) =>
        handleAssetUpdate(current, true),
      );
      return;
    }
    cursor = { ...cursor, current: updated };
    notifyAssetUpdate?.(updated);
  };

  const onAssetHdrReady = async (id: string) => {
    if (asset.id !== id) {
      return;
    }
    const updated = await getAssetInfo({ ...authManager.params, id }).catch(() => undefined);
    if (updated) {
      handleAssetUpdate(updated, true);
    }
  };

  const onAssetsDelete = async (ids: string[]) => {
    if (!ids.includes(asset.id) || movedPast.has(asset.id)) {
      return;
    }
    const nextCandidate = cursor.nextAsset && !ids.includes(cursor.nextAsset.id) ? cursor.nextAsset : undefined;
    const prevCandidate =
      cursor.previousAsset && !ids.includes(cursor.previousAsset.id) ? cursor.previousAsset : undefined;
    if (!(await goToAsset(nextCandidate)) && !(await goToAsset(prevCandidate))) {
      closeViewer();
    }
  };

  const handleUndoArchiveRestore = async (restored: TimelineAsset[]) => {
    const first = restored[0];
    if (!first) {
      return;
    }
    await assetViewerManager.setAssetId(first.id);
    await navigate({ targetRoute: 'current', assetId: first.id });
  };

  /**
   * FL-113: Studio's "Back to the quick editor" arrives as `?edit=1` on the asset's page. The editor
   * opens on the draft the person left (QuickEditor picks it up from `editor-continuity.ts`), and
   * only for an asset this account may edit, the same rule as the viewer's Edit action.
   */
  let editRequestHandled = false;
  $effect(() => {
    const requested = page.url.searchParams.get('edit') === '1';
    if (!requested || editRequestHandled) {
      return;
    }
    const editable =
      authManager.authenticated &&
      asset.ownerId === authManager.user.id &&
      !asset.isTrashed &&
      (asset.type === AssetTypeEnum.Image || asset.type === AssetTypeEnum.Video);
    editRequestHandled = true;
    untrack(() => {
      const url = new URL(page.url.href);
      url.searchParams.delete('edit');
      handlePromiseError(replaceState(url, page.state));
      if (editable) {
        assetViewerManager.openEditor();
      }
    });
  });

  onMount(() => {
    toggleViewerBodyClass(true);
    let priorState = $slideshowState;

    const unsubState = slideshowState.subscribe((nextState) => {
      slideshowGeneration++;
      const prev = priorState;
      priorState = nextState;
      if (nextState === SlideshowState.PlaySlideshow && prev !== SlideshowState.PauseSlideshow) {
        slideshowHistory.reset();
        slideshowHistory.queue(toTimelineAsset(asset));
        handlePlaySlideshow();
      } else if (nextState === SlideshowState.StopSlideshow) {
        handlePromiseError(stopSlideshowRun());
      }
    });

    const unsubNav = slideshowNavigation.subscribe((mode) => {
      slideshowNavigationGeneration++;
      if (mode === SlideshowNavigation.Shuffle) {
        slideshowHistory.reset();
        slideshowHistory.queue(toTimelineAsset(asset));
      }
    });

    return () => {
      unsubState();
      unsubNav();
      viewerAlive = false;
      fullscreenExitToken++;
      clearTimeout(fullscreenExitTimer);
      fullscreenExitTimer = undefined;
      if ($slideshowState !== SlideshowState.None) {
        $slideshowState = SlideshowState.None;
      }
      resetSwipe();
      stopHoldoverFade?.();
      activityManager.reset();
      viewerSession.closeSharing();
      assetViewerManager.resetPanelState();
      toggleViewerBodyClass(false);
      preloadManager.destroy();
    };
  });

  const closeViewer = () => {
    onClose?.(asset.id);
  };

  const videoCacheKey = $derived(playbackCacheKey(asset));

  const closeEditor = async (shouldRefresh = false) => {
    const stillCurrent = captureView();
    if (shouldRefresh) {
      holdCurrentPhoto('ready');
      bumpPlaybackRevision(asset.id);
      try {
        const refreshed = await getAssetInfo({ id: asset.id });
        if (!stillCurrent()) {
          return;
        }
        onAssetChange?.(refreshed);
        assetViewerManager.setAsset(refreshed);
      } catch (error) {
        if (!stillCurrent()) {
          return;
        }
        handleError(error, $t('errors.failed_to_load_asset'));
      }
    }
    assetViewerManager.closeEditor();
    await tick();
    if (viewerAlive && !assetViewerManager.isShowEditor) {
      viewerRootEl
        ?.querySelector<HTMLButtonElement>(`button[aria-label=${CSS.escape($t('frameleaf_viewer_edit'))}]`)
        ?.focus();
    }
  };

  /** What the editor's strip may offer: the person's own items from the list the viewer already has. */
  const editorPhotos = $derived(
    look.isAdvanced
      ? filmstripAssets.filter(({ ownerId, isTrashed }) => ownerId === authManager.user?.id && !isTrashed)
      : [],
  );
  const editAnother = (id: string, changed: boolean) => {
    if (changed) {
      bumpPlaybackRevision(asset.id);
    }
    handlePromiseError(goToAsset({ id }));
  };

  const refreshRenderedPhoto = async (assetId: string) => {
    if (!viewerAlive || asset.id !== assetId) {
      return;
    }
    const generation = ++developLookupGeneration;
    try {
      const develop = await getAssetDevelop({ id: assetId });
      if (!viewerAlive || asset.id !== assetId || generation !== developLookupGeneration) {
        return;
      }
      // The photo on screen stays as a still until the finished edit has loaded, then fades into it.
      if (currentDevelopPlaybackRevision(asset) !== develop.currentRevisionId) {
        holdCurrentPhoto('ready');
      }
      setDevelopPlaybackRevision(assetId, develop.currentRevisionId);
      const refreshedAsset = await getAssetInfo({ id: assetId });
      if (!viewerAlive || asset.id !== assetId || generation !== developLookupGeneration) {
        return;
      }
      onAssetChange?.(refreshedAsset);
      assetViewerManager.setAsset(refreshedAsset);
    } catch (error) {
      if (viewerAlive && asset.id === assetId && generation === developLookupGeneration) {
        markDevelopPlaybackUnresolved(assetId);
        bumpPlaybackRevision(assetId);
        handleError(error, $t('frameleaf_editor_versions_error'));
      }
    }
  };

  /**
   * Undo after Cancel or Escape in the editor: the draft is back where the editor looks for it, so
   * opening the editor on that item resumes it. The viewer may have moved on, or closed, since.
   */
  const reopenEditor = (assetId: string) => {
    if (!viewerAlive) {
      handlePromiseError(navigate({ targetRoute: 'current', assetId }));
      return;
    }
    if (asset.id === assetId) {
      assetViewerManager.openEditor();
      return;
    }
    // Arriving on the item reopens its draft (the resume effect above).
    handlePromiseError(goToAsset({ id: assetId }));
  };

  /** Undo after closing the face tagger with unsaved tags: it opens on that item again and picks them up. */
  const reopenFaceTagger = (assetId: string) => {
    const arrive = viewerAlive
      ? asset.id === assetId
        ? undefined
        : goToAsset({ id: assetId })
      : navigate({ targetRoute: 'current', assetId });
    handlePromiseError(Promise.resolve(arrive).then(() => assetViewerManager.openFaceEditMode()));
  };

  /** An edit saved for the open item that is still being finished, or has just arrived. */
  const editInProgress = $derived(pendingRender(asset.id));

  // FL-38: after the face tagger saves, re-read the asset and its faces, as closeEditor does.
  const refreshFaces = async () => {
    const isCurrent = captureView();
    const refreshedAsset = await getAssetInfo({ id: asset.id });
    if (!isCurrent()) {
      return;
    }
    onAssetChange?.(refreshedAsset);
    assetViewerManager.setAsset(refreshedAsset);
    faceManager.clear();
    await faceManager.getAssetFaces(refreshedAsset.id);
  };

  const goToAsset = async (target: Pick<AssetResponseDto, 'id'> | undefined | null, order?: 'previous' | 'next') => {
    // FL-1936: the caller's own page (a text card) is one step in the same order as the photos.
    if (order && (await onStep?.(order))) {
      return true;
    }
    if (!onNavigateToAsset) {
      return navigateToAsset(target);
    }
    if (!target) {
      return false;
    }
    await onNavigateToAsset(target);
    return true;
  };

  const navigationLock = new InvocationTracker();

  const navigateAsset = (requestedOrder?: 'previous' | 'next') => {
    let order = requestedOrder;
    if (!order) {
      if ($slideshowState !== SlideshowState.PlaySlideshow) {
        return;
      }
      order = $slideshowNavigation === SlideshowNavigation.AscendingOrder ? 'previous' : 'next';
    }

    slideshowDirection = order;
    preloadManager.cancelBeforeNavigation(order);

    const isSlideshowPlay = $slideshowState === SlideshowState.PlaySlideshow;
    if (!isSlideshowPlay) {
      const candidate = order === 'previous' ? previousAsset : nextAsset;
      if (candidate === undefined) {
        pendingNavigation = { order, forAssetId: asset.id, queuedAt: Date.now() };
        return;
      }
    }
    pendingNavigation = undefined;

    if (navigationLock.isActive()) {
      queuedWhileBusy = order;
      return;
    }

    const isCurrentView = captureView();
    const isCurrentSession = authManager.captureSession();
    const isCurrentSlideshow = captureSlideshow();

    void navigationLock
      .invoke(async () => {
        try {
          const shuffleActive =
            isSlideshowPlay && $slideshowNavigation === SlideshowNavigation.Shuffle && Boolean(onRandom);
          let moved: boolean;

          if (shuffleActive) {
            moved = order === 'previous' ? slideshowHistory.previous() : slideshowHistory.next();
            if (!moved && order === 'previous') {
              $restartSlideshowProgress = true;
              return;
            }
            if (!moved) {
              const picked = await onRandom?.();
              if (!isCurrentSlideshow() || (!isCurrentView() && asset.id !== picked?.id)) {
                return;
              }
              if (picked) {
                slideshowHistory.queue(picked);
                moved = true;
              }
            }
          } else {
            const target = order === 'previous' ? cursor.previousAsset : cursor.nextAsset;
            moved = await goToAsset(target, order);
            if (!isCurrentSlideshow() || (!isCurrentView() && asset.id !== target?.id)) {
              return;
            }
          }

          if (!isCurrentSlideshow()) {
            return;
          }

          const ascendingWrap =
            isSlideshowPlay &&
            order === 'previous' &&
            $slideshowNavigation === SlideshowNavigation.AscendingOrder &&
            asset.id === slideshowStartAssetId;

          if (!moved && getEdgeAsset && !shuffleActive && ($slideshowRepeat || ascendingWrap)) {
            const edge = await getEdgeAsset(order === 'previous' ? 'last' : 'first');
            if (!isCurrentSlideshow() || !isCurrentView()) {
              return;
            }
            if (edge && edge.id !== asset.id && (await goToAsset(edge))) {
              if (isCurrentSlideshow()) {
                $restartSlideshowProgress = true;
              }
              return;
            }
          }

          if (!moved && $slideshowRepeat && slideshowStartAssetId) {
            if (slideshowStartAssetId === asset.id) {
              await assetViewerManager.setAssetId(slideshowStartAssetId, {
                isCurrent: () => isCurrentView() && isCurrentSlideshow(),
                onSet: () => {
                  $restartSlideshowProgress = true;
                },
              });
            } else if ((await goToAsset({ id: slideshowStartAssetId })) && isCurrentSlideshow()) {
              $restartSlideshowProgress = true;
            }
            return;
          }

          if (moved) {
            $restartSlideshowProgress = true;
          } else {
            await stopSlideshowRun();
          }
        } catch (error) {
          if (isCurrentView() && (!isSlideshowPlay || isCurrentSlideshow())) {
            throw error;
          }
        }
      }, $t('error_while_navigating'))
      .then(() => {
        if (!viewerAlive || !isCurrentSession() || !queuedWhileBusy) {
          return;
        }
        const nextOrder = queuedWhileBusy;
        queuedWhileBusy = undefined;
        if (canNavigateByKey()) {
          navigateAsset(nextOrder);
        }
      });
  };

  // FL-148: replays a navigation intent queued above once its neighbour lookup resolves for the same
  // asset. If the displayed asset changed for some other reason first, the stale intent is dropped.
  $effect(() => {
    if (!pendingNavigation || pendingNavigation.forAssetId !== asset.id) {
      pendingNavigation = undefined;
      return;
    }
    const target = pendingNavigation.order === 'previous' ? previousAsset : nextAsset;
    if (target === undefined) {
      return;
    }
    const { order, queuedAt } = pendingNavigation;
    pendingNavigation = undefined;
    // FL-148 P2: a lookup that only settles well after the press is no longer "the same interaction" -
    // require a fresh press instead of jumping the person with no recent input of their own.
    if (Date.now() - queuedAt > PENDING_NAVIGATION_TTL_MS) {
      return;
    }
    // FL-148 P1: re-check the same guard navigateAssetByKey checks before the initial press - the
    // editor, face-edit mode or a slideshow may have opened while the neighbour was still loading.
    if (!canNavigateByKey()) {
      return;
    }
    navigateAsset(order);
  });

  const stepWithinStack = (direction: 'previous' | 'next') => {
    if (!stack || !withStacked || assetViewerManager.isShowEditor) {
      return;
    }
    const members = stack.assets;
    const currentIdx = members.findIndex(({ id }) => id === asset.id);
    if (currentIdx === -1) {
      return;
    }
    const targetIdx = direction === 'previous' ? currentIdx - 1 : currentIdx + 1;
    const nextMember = members[targetIdx];
    if (nextMember) {
      openStackMember(nextMember);
    }
  };

  const openStackMember = (member: AssetResponseDto) => {
    cursor = { ...cursor, current: member };
    previewStackedAsset = undefined;
    notifyAssetUpdate?.(member);
    void readStackMember(member.id);
  };

  const readStackMember = async (id: string) => {
    try {
      const detailed = await getAssetInfo({ id });
      if (viewerAlive && detailed && cursor.current.id === detailed.id) {
        cursor = { ...cursor, current: detailed };
        notifyAssetUpdate?.(detailed);
      }
    } catch {
      // Keep the stack summary copy when the full read fails.
    }
  };

  /**
   * FL-148: the ArrowLeft/ArrowRight shortcuts used to live only inside `NextAssetAction` /
   * `PreviousAssetAction`, which are conditionally rendered on `nextAsset`/`previousAsset` already
   * being resolved - so while that (async) lookup was still in flight the keypress had no listener to
   * reach at all. Binding the shortcut here, unconditionally, keeps it always reachable; `canNavigateByKey`
   * reproduces the same visibility guards those components rendered under (see its doc comment) so it
   * does nothing when the on-screen buttons would not have been there either, and the two replay paths
   * above re-check it too, since a queued press can outlive the state it was made in.
   */
  /**
   * An arrow key the viewer handles only when nothing else owns it: a slider, select or number field
   * keeps its arrows, and so does an open dialog. The key is left un-prevented in those cases, so the
   * control's own stepping still happens.
   */
  const arrowShortcut = (key: string, run: () => void) => ({
    shortcut: { key },
    preventDefault: false,
    onShortcut: (event: KeyboardEvent) => {
      if (isTypingTarget(event.target) || isDialogOpen()) {
        return;
      }
      event.preventDefault();
      run();
    },
  });

  const navigateAssetByKey = (order: 'previous' | 'next') => {
    if (!canNavigateByKey()) {
      return;
    }
    navigateAsset(order);
  };

  let viewerRootEl = $state<HTMLElement>();

  const slideshowHistory = new SlideshowHistory((entry) => {
    const isCurrentView = captureView();
    const isCurrentSlideshow = captureSlideshow();
    handlePromiseError(
      assetViewerManager.setAssetId(entry.id, {
        isCurrent: () => isCurrentView() && isCurrentSlideshow(),
        onSet: () => {
          $restartSlideshowProgress = true;
        },
      }),
    );
  });

  const pauseSlideshowProgressForVideo = () => {
    if ($slideshowState === SlideshowState.PlaySlideshow) {
      $stopSlideshowProgress = true;
    }
  };

  const handlePlaySlideshow = () => {
    const startId = asset.id;
    slideshowStartAssetId = startId;
    if ($slideshowNavigation !== SlideshowNavigation.AscendingOrder || !getEdgeAsset) {
      return;
    }
    const lookupEdge = getEdgeAsset;
    const isCurrentSlideshow = captureSlideshow();
    const isCurrentView = captureView();
    const stillAtStart = () => isCurrentSlideshow() && isCurrentView() && asset.id === startId;
    handlePromiseError(
      (async () => {
        const first = await lookupEdge('first');
        if (!stillAtStart() || first?.id !== startId) {
          return;
        }
        const last = await lookupEdge('last');
        if (!stillAtStart() || !last || last.id === startId) {
          return;
        }
        if ((await goToAsset(last)) && isCurrentSlideshow()) {
          slideshowStartAssetId = last.id;
          $restartSlideshowProgress = true;
        }
      })(),
    );
  };

  const closeFromHeader = () => {
    if ($slideshowState !== SlideshowState.None) {
      handlePromiseError(stopSlideshowRun());
    }
    onClose?.(stack?.primaryAssetId ?? asset.id);
  };

  const stopSlideshowRun = async () => {
    const gen = slideshowGeneration;
    const sameSession = authManager.captureSession();
    const stillOwned = () => viewerAlive && gen === slideshowGeneration && sameSession();
    try {
      setPageFullscreen(false);
      if (currentFullscreenElement()) {
        await exitFullscreenOurselves();
      }
    } catch (error) {
      if (stillOwned()) {
        handleError(error, $t('errors.unable_to_exit_fullscreen'));
      }
    } finally {
      if (stillOwned()) {
        $stopSlideshowProgress = true;
        $slideshowState = SlideshowState.None;
      }
    }
  };

  const movedPast = new Set<string>();
  $effect(() => {
    movedPast.delete(asset.id);
  });

  const handlePreAction = async (action: Action) => {
    if (!preAction) {
      return;
    }
    const removedId =
      action.type === AssetAction.DELETE || action.type === AssetAction.TRASH ? action.asset.id : undefined;
    const shownId = asset.id;
    await preAction(action);
    if (removedId === shownId) {
      movedPast.add(shownId);
    }
  };

  const handleAction = async (action: Action) => {
    switch (action.type) {
      case AssetAction.DELETE:
      case AssetAction.TRASH: {
        eventManager.emit('AssetsDelete', [action.asset.id]);
        break;
      }
      case AssetAction.REMOVE_ASSET_FROM_STACK: {
        if (viewerAlive && action.asset.id === asset.id) {
          stack = action.stack;
          if (stack) {
            cursor = { ...cursor, current: stack.assets[0] };
            notifyAssetUpdate?.(cursor.current);
          }
        }
        break;
      }
      case AssetAction.STACK:
      case AssetAction.SET_STACK_PRIMARY_ASSET: {
        if (viewerAlive && action.stack.assets.some(({ id }) => id === asset.id)) {
          stack = action.stack;
        }
        break;
      }
      case AssetAction.SET_PERSON_FEATURED_PHOTO: {
        if (viewerAlive && action.asset.id === asset.id) {
          const stillCurrent = captureView();
          const refreshed = await getAssetInfo({ id: action.asset.id });
          if (stillCurrent()) {
            cursor = { ...cursor, current: { ...asset, people: refreshed.people } };
            eventManager.emit('AssetUpdate', cursor.current);
          }
        }
        break;
      }
      case AssetAction.RATING: {
        if (viewerAlive && action.asset.id === asset.id) {
          cursor = {
            ...cursor,
            current: {
              ...asset,
              exifInfo: {
                ...asset.exifInfo,
                rating: action.rating,
                isRejected: action.rating === -1,
              },
            },
          };
          notifyAssetUpdate?.(cursor.current);
        }
        break;
      }
      case AssetAction.UNSTACK: {
        if (viewerAlive && action.assets.some((member) => member.id === asset.id)) {
          closeViewer();
        }
        break;
      }
      default: {
        break;
      }
    }

    onAction?.(action);
  };

  const toggleViewerBodyClass = (active: boolean) => {
    if (browser) {
      document.body.classList.toggle('asset-viewer-open', active);
    }
  };

  let facesShownFor: string | undefined;
  const refreshAssetMetadata = async () => {
    const current = asset;
    const stillCurrent = captureView();
    assetViewerManager.resetPanoramaView();
    try {
      await refreshStack();
    } catch (error) {
      console.error('Failed to load the stack', error);
      if (stillCurrent()) {
        stack = null;
      }
    }
    if (!stillCurrent()) {
      return;
    }
    ocrManager.clear();
    faceManager.clear(current.id === facesShownFor);
    facesShownFor = current.id;
    if (!sharedLink) {
      await ocrManager.getAssetOcr(current.id);
      if (!stillCurrent()) {
        return;
      }
      await faceManager.getAssetFaces(current.id);
    }
  };

  $effect(() => {
    void asset;
    untrack(() => handlePromiseError(refreshAssetMetadata()));
  });

  let previousCursor = $state<AssetCursor>();

  $effect(() => {
    const currentCursor = cursor;
    if (currentCursor.current.id === previousCursor?.current.id) {
      return;
    }
    if (previousCursor) {
      preloadManager.updateAfterNavigation(previousCursor, currentCursor, sharedLink);
    } else {
      preloadManager.initializePreloads(currentCursor, sharedLink);
    }
    previousCursor = currentCursor;
  });

  type ActiveViewerKind =
    'PhotoViewer' | 'StackVideoViewer' | 'VideoViewer' | 'LiveVideoViewer' | 'ImagePanoramaViewer';

  const viewerKind = $derived.by((): ActiveViewerKind => {
    if (previewStackedAsset) {
      return previewStackedAsset.type === AssetTypeEnum.Image ? 'PhotoViewer' : 'StackVideoViewer';
    }
    if (asset.type === AssetTypeEnum.Video) {
      return 'VideoViewer';
    }
    if (assetViewerManager.isPlayingMotionPhoto && asset.livePhotoVideoId) {
      return 'LiveVideoViewer';
    }
    if (isPanorama(asset) && !assetViewerManager.isPanoramaFlattened) {
      return 'ImagePanoramaViewer';
    }
    return 'PhotoViewer';
  });

  const showOcrButton = $derived(
    !slideshowActive && asset.type === AssetTypeEnum.Image && !assetViewerManager.isShowEditor && ocrManager.hasOcrData,
  );

  const viewerPaletteActions = $derived.by(() => {
    const actions = getAssetActions($t, asset);
    return [actions.Tag, actions.TagPeople];
  });

  const showDetailPanel = $derived(
    asset.hasMetadata && assetViewerManager.isShowDetailPanel && !assetViewerManager.isShowEditor,
  );

  /**
   * The Sharing panel (viewer rewrite, design section 2): for a signed-in person, never a public-link
   * visitor, and not in the trash. It replaces the floating reactions and likes over the picture.
   */
  const sharingAvailable = $derived(
    authManager.authenticated && !authManager.isSharedLink && !sharedLink && !asset.isTrashed,
  );
  const showSharingPanel = $derived(
    sharingAvailable && viewerSession.panel === 'sharing' && !assetViewerManager.isShowEditor,
  );
  /** The side card that is open: Information or Sharing, never both. */
  const openPanel = $derived(showDetailPanel ? 'info' : showSharingPanel ? 'sharing' : null);

  /**
   * Where the item is shared, read once per item (it gives the badge and the auto-open rule too). Not
   * read while a slideshow runs, nor for a Locked item, whose panel only says it is Locked.
   */
  const sharingWanted = $derived(
    sharingAvailable &&
      !slideshowActive &&
      asset.visibility !== AssetVisibility.Locked &&
      (!asset.lockedEncryption || asset.lockedEncryption.openable),
  );
  let sharing = $state<AssetSharingResponseDto | null>(null);
  let sharingFor = $state<string>();
  let sharingRequest = 0;
  const loadSharing = (id: string) => {
    const request = ++sharingRequest;
    const isCurrentSession = authManager.captureSession();
    const settle = (value: AssetSharingResponseDto | null) => {
      if (viewerAlive && request === sharingRequest && isCurrentSession()) {
        sharing = value;
        sharingFor = id;
      }
    };
    getAssetSharing({ id })
      .then(settle)
      .catch(() => settle(null));
  };
  $effect(() => {
    const id = asset.id;
    if (!sharingWanted) {
      return;
    }
    if (untrack(() => sharingFor) === id) {
      // Back on an item already read: drop any answer still on its way for the one just left.
      sharingRequest++;
      return;
    }
    untrack(() => loadSharing(id));
  });
  /** The answer for the open item: `undefined` while it loads, `null` when it could not be read. */
  const currentSharing = $derived(sharingFor === asset.id ? sharing : undefined);
  const currentHere = $derived(currentSharing ? sharingHere(currentSharing, album?.id) : null);
  /** Bumped when the panel marks something seen, so the badge's "new" ring is read again. */
  let sharingSeenVersion = $state(0);
  const sharingIsNew = $derived.by(() => {
    void sharingSeenVersion;
    return !!currentHere && hasNewSharing(asset.id, currentHere);
  });

  /** Whatever is new here counts as seen now: it is marked in the open panel, and the panel won't reopen for it. */
  const noteSharingSeen = (id: string, here: SharingHere | null) => {
    if (here && hasNewSharing(id, here)) {
      viewerSession.sharingSeenBefore = sharingSeenAt(id, here.albumId);
      markSharingSeen(id, here.albumId, here.latestActivityAt);
      sharingSeenVersion++;
    } else {
      viewerSession.sharingSeenBefore = undefined;
    }
  };

  const toggleSharing = () => {
    if (viewerSession.panel === 'sharing') {
      viewerSession.closeSharing();
      return;
    }
    viewerSession.openSharing();
    noteSharingSeen(asset.id, currentHere);
  };

  /**
   * Owner, 2026-12-20: the panel opens only when the person opens it, except on arriving at an item with
   * a reaction or comment they have not seen, where it opens by itself with the new ones marked. Moving
   * on to an item with nothing new closes a panel that opened by itself; one the person opened stays.
   * It never opens by itself during a slideshow (nothing is read then), the editor or the face tagger.
   */
  let sharingArrivalFor: string | undefined;
  $effect(() => {
    const id = asset.id;
    const wanted = sharingWanted;
    const answer = currentSharing;
    const here = currentHere;
    const arrivalKey = `${id}:${wanted}`;
    untrack(() => {
      if (sharingArrivalFor === arrivalKey || (wanted && answer === undefined)) {
        return;
      }
      sharingArrivalFor = arrivalKey;
      const fresh =
        wanted &&
        !!here &&
        hasNewSharing(id, here) &&
        !paged &&
        !assetViewerManager.isShowEditor &&
        !assetViewerManager.isFaceEditMode;
      if (fresh) {
        if (viewerSession.panel !== 'sharing') {
          viewerSession.openSharing(true);
        }
        noteSharingSeen(id, here);
      } else if (viewerSession.panel === 'sharing') {
        if (viewerSession.sharingOpenedByItself) {
          viewerSession.closeSharing();
        } else {
          noteSharingSeen(id, wanted ? here : null);
        }
      }
    });
  });

  const shareAction = $derived(getAssetActions($t, asset).Share);
  const shareThenRefresh = () => {
    const id = asset.id;
    const isCurrentSession = authManager.captureSession();
    void Promise.resolve(shareAction.onAction(shareAction)).finally(() => {
      if (viewerAlive && asset.id === id && isCurrentSession()) {
        loadSharing(id);
      }
    });
  };

  /**
   * VIEWER-P1 (MediaViewer.jsx:1071-1074): opening Information or Sharing during a slideshow pauses it.
   * A card that was already open when the slideshow started stays open and does not stop it.
   */
  const shownPanel = () =>
    assetViewerManager.isShowDetailPanel ? 'info' : viewerSession.panel === 'sharing' ? 'sharing' : null;
  let panelBefore = untrack(shownPanel);
  $effect(() => {
    const panel = shownPanel();
    if (panel && panel !== panelBefore && untrack(() => $slideshowState) === SlideshowState.PlaySlideshow) {
      $slideshowState = SlideshowState.PauseSlideshow;
    }
    panelBefore = panel;
  });

  // The editor and the face tagger take over the screen: a slideshow under them ends.
  $effect(() => {
    if (
      (assetViewerManager.isShowEditor || assetViewerManager.isFaceEditMode) &&
      untrack(() => $slideshowState) !== SlideshowState.None
    ) {
      untrack(() => handlePromiseError(stopSlideshowRun()));
    }
  });

  /**
   * FL-35: the filmstrip is a client preference, needs a real list of neighbours, and stays out of
   * the way of the editor. It is the collection's strip and never changes meaning: a stacked photo
   * shows its stack as a small card above it, so the filmstrip button always does what it says.
   * VIEWER-P1: like the rest of the chrome, it stays with a slideshow (MediaViewer.jsx:1635-1666).
   */
  const showFilmstripStrip = $derived(
    filmstrip.shown && filmstripAssets.length > 1 && !assetViewerManager.isShowEditor,
  );
  /** The filmstrip's height, so the information card and the floating buttons end above it. */
  let stripsHeight = $state(0);
  /** Everything along the bottom, the stack card included, so a video's controls stay clear of it. */
  let stripsAreaHeight = $state(0);

  /**
   * FL-35 hands-on viewer (apple-style.css:366-407, MediaViewer.jsx:197-199 and 524-578): a tap on the
   * photo hides and shows the chrome, and a downward drag at normal zoom closes the viewer. The drag
   * follows the finger by scaling the canvas and fading the black behind it.
   */
  let dismissDrag = $state<DismissDrag | null>(null);

  const gesture = new ViewerGesture({
    onDrag: (drag) => (dismissDrag = drag),
    onRelease: () => (dismissDrag = null),
    onDismiss: () => {
      dismissDrag = null;
      onClose?.(stack?.primaryAssetId ?? asset.id);
    },
    onTap: () => {
      // On a phone the information or sharing sheet covers the button that opened it: a tap on the photo closes it.
      if (openPanel && isPhoneSheet()) {
        closeOpenPanel();
        return;
      }
      viewerSession.chromeHidden = !viewerSession.chromeHidden;
    },
  });

  /**
   * The still of the photo that was on screen, kept over the incoming one so the canvas never goes
   * black: between two items it fades at once; when a finished edit arrives it waits for the new
   * render to load first.
   */
  type Holdover = HoldoverBox & { key: number; until: 'now' | 'ready' };
  /** How long a still waits for a finished edit before it gives way anyway. */
  const HOLDOVER_LIMIT_MS = 8000;
  let holdover = $state<Holdover | null>(null);
  let holdoverElement = $state<HTMLImageElement>();
  let holdoverKey = 0;
  // The loader the still was taken from: the still gives way once a different one has loaded.
  let holdoverLoader: unknown;
  let stopHoldoverFade: (() => void) | undefined;

  const showHoldover = (box: HoldoverBox | null, until: Holdover['until']) => {
    stopHoldoverFade?.();
    stopHoldoverFade = undefined;
    holdoverLoader = assetViewerManager.imageLoaderStatus;
    holdover = box ? { ...box, key: ++holdoverKey, until } : null;
  };

  const holdCurrentPhoto = (until: Holdover['until']) => {
    // A slideshow brings its own transition between items.
    if ($slideshowState !== SlideshowState.None) {
      return;
    }
    showHoldover(captureHoldover(assetViewerManager.imgRef, viewerRootEl), until);
  };

  const releaseHoldover = (duration?: number) => {
    if (!holdover || stopHoldoverFade) {
      return;
    }
    const { key } = holdover;
    stopHoldoverFade = fadeAway(
      holdoverElement,
      () => {
        stopHoldoverFade = undefined;
        if (holdover?.key === key) {
          holdover = null;
        }
      },
      duration,
    );
  };

  $effect(() => {
    const current = holdover;
    if (!current || !holdoverElement) {
      return;
    }
    if (current.until === 'now') {
      untrack(() => releaseHoldover());
      return;
    }
    const status = assetViewerManager.imageLoaderStatus;
    const arrived =
      !!status &&
      status !== holdoverLoader &&
      (status.quality.preview === 'success' || status.quality.original === 'success' || status.hasError);
    if (arrived) {
      untrack(() => releaseHoldover(DURATION.spring));
      return;
    }
    // Zooming in is asking to look at the real picture: the still never sits over that.
    if (assetViewerManager.zoom > 1) {
      untrack(() => releaseHoldover(DURATION.fast));
      return;
    }
    const timer = setTimeout(() => releaseHoldover(DURATION.spring), HOLDOVER_LIMIT_MS);
    return () => clearTimeout(timer);
  });

  /**
   * Swiping sideways at normal zoom: the photo follows the finger with the neighbour beside it, and
   * moves on past a quarter of the width or on a flick. Under Reduce Motion nothing follows; the
   * swipe still moves on, with the crossfade.
   */
  let canvasElement = $state<HTMLElement>();
  let stageElement = $state<HTMLElement>();
  let swipeX = $state<number | null>(null);
  /**
   * following: the finger is down. settling: springing back after a short drag. leaving: sliding off
   * after a release. snapping: the next item is in place, with no animation.
   */
  let swipePhase = $state<'following' | 'settling' | 'leaving' | 'snapping' | null>(null);
  let swipeCommit: { order: SwipeOrder; timer: ReturnType<typeof setTimeout> } | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  const SWIPE_ORDERS: SwipeOrder[] = ['previous', 'next'];
  const neighbour = (order: SwipeOrder) => (order === 'next' ? nextAsset : previousAsset);
  const resetSwipe = () => {
    if (swipeCommit) {
      clearTimeout(swipeCommit.timer);
      swipeCommit = undefined;
    }
    clearTimeout(settleTimer);
    swipePhase = null;
    swipeX = null;
  };

  /** Back to rest on the spring; the neighbours stay beside the photo until it has settled. */
  const settleSwipe = () => {
    const moved = swipeX !== null;
    resetSwipe();
    if (moved) {
      swipePhase = 'settling';
      settleTimer = setTimeout(() => {
        if (swipePhase === 'settling') {
          swipePhase = null;
        }
      }, DURATION.spring);
    }
  };

  const commitSwipe = (order: SwipeOrder) => {
    if (swipeX === null || !stageElement) {
      resetSwipe();
      navigateAsset(order);
      return;
    }
    const travel = stageElement.clientWidth + SWIPE_GAP;
    swipePhase = 'leaving';
    swipeX = order === 'next' ? -travel : travel;
    const move = () => {
      navigateAsset(order);
      // The item did not change (the move was refused or is still loading): put the photo back.
      swipeCommit = { order, timer: setTimeout(settleSwipe, PENDING_NAVIGATION_TTL_MS) };
    };
    swipeCommit = { order, timer: setTimeout(move, DURATION.slow) };
  };

  /** The neighbour the swipe brought to the middle becomes the still over the item now loading in its place. */
  const finishSwipe = () => {
    const order = swipeCommit?.order;
    const peek = order ? canvasElement?.querySelector<HTMLImageElement>(PEEK_SELECTOR[order]) : null;
    resetSwipe();
    showHoldover(captureHoldover(peek, viewerRootEl), 'now');
    swipePhase = 'snapping';
    // Once the page shows the new item at rest, with easing still off, easing comes back.
    void tick().then(() => {
      void canvasElement?.getBoundingClientRect();
      if (swipePhase === 'snapping') {
        swipePhase = null;
      }
    });
  };

  const swipe = new ViewerSwipe({
    canGo: (order) => showNavigation && !!neighbour(order),
    onEngage: () => {
      gesture.cancel();
      clearTimeout(settleTimer);
      swipePhase = 'following';
    },
    onDrag: (x) => {
      if (!prefersReducedMotion()) {
        swipeX = x;
      }
    },
    onRelease: settleSwipe,
    onCommit: commitSwipe,
  });

  let shownAssetId: string | undefined;
  $effect.pre(() => {
    const id = asset.id;
    if (id === shownAssetId) {
      return;
    }
    const first = shownAssetId === undefined;
    viewGeneration++;
    shownAssetId = id;
    if (first) {
      return;
    }
    // Before the page updates: the outgoing photo is still there to take a still of.
    untrack(() => {
      if (swipeCommit) {
        finishSwipe();
        return;
      }
      holdCurrentPhoto('now');
    });
  });

  const gesturesEnabled = $derived(
    $slideshowState === SlideshowState.None &&
      !assetViewerManager.isShowEditor &&
      !assetViewerManager.isFaceEditMode &&
      !ocrManager.showOverlay &&
      // Dragging a panorama looks around it, so it never closes the viewer.
      viewerKind !== 'ImagePanoramaViewer',
  );

  /**
   * Every pointer down anywhere, tracked on the window (capture phase, so it is counted before the
   * canvas sees it). The swipe starts only while exactly one pointer is down: lifting and replacing
   * one finger of a pinch never restarts it.
   */
  const activePointers = new Set<number>();
  const releasePointer = (event: PointerEvent) => activePointers.delete(event.pointerId);
  const resetPointers = () => {
    activePointers.clear();
    if (gesture.active) {
      gesture.cancel();
    }
    if (swipe.active) {
      swipe.cancel();
    }
  };

  let navBar = $state<AssetViewerNavBar>();
  /** 2.0: a right-click on the photo opens the More menu there. On a control, or on a public link, the browser's own. */
  const onCanvasContextMenu = (event: MouseEvent) => {
    const touch = event instanceof PointerEvent && event.pointerType === 'touch';
    if (!look.isV2 || touch || isGestureExempt(event.target) || slideshowActive || assetViewerManager.isFaceEditMode) {
      return;
    }
    viewerSession.chromeHidden = false;
    if (navBar?.openMoreAt(event.clientX, event.clientY)) {
      event.preventDefault();
    }
  };

  const onCanvasPointerDown = (event: PointerEvent) => {
    if (
      activePointers.size !== 1 ||
      !gesturesEnabled ||
      event.button > 0 ||
      assetViewerManager.zoom > 1 ||
      isGestureExempt(event.target)
    ) {
      return;
    }
    gesture.start(event.pointerId, event.clientX, event.clientY, { tap: !isVideoSurface(event.target) });
    if (!swipeCommit) {
      swipe.start(event.pointerId, event.clientX, event.clientY, stageElement?.clientWidth || innerWidth);
    }
  };

  // A second finger anywhere (a pinch) ends the gesture; the canvas handler covers the canvas itself.
  const onWindowPointerDown = (event: PointerEvent) => {
    if (gesture.active && gesture.pointerId !== event.pointerId) {
      gesture.cancel();
    }
    if (swipe.active && swipe.pointerId !== event.pointerId) {
      swipe.cancel();
    }
  };

  const onWindowPointerMove = (event: PointerEvent) => {
    if (assetViewerManager.zoom > 1) {
      swipe.cancel();
      if (gesture.active) {
        gesture.cancel();
      }
      return;
    }
    gesture.move(event.pointerId, event.clientX, event.clientY);
    // One drag is either the downward close or the sideways move, never both.
    if (gesture.dragging) {
      swipe.cancel();
      return;
    }
    swipe.move(event.pointerId, event.clientX, event.clientY);
  };

  // The chrome comes back whenever something else takes over the screen.
  $effect(() => {
    if (gesturesEnabled) {
      return;
    }
    // the viewer's own full screen re-hides the controls only for a slideshow: an editor or the OCR
    // overlay switches the tap off, and its controls must stay reachable
    viewerSession.chromeHidden = untrack(() => viewerSession.pageFullscreen && $slideshowState !== SlideshowState.None);
    gesture.cancel();
    untrack(() => swipe.cancel());
  });

  // FL-36: a tap may hide the chrome during a slideshow; ending it brings the chrome back.
  $effect(() => {
    if ($slideshowState === SlideshowState.None) {
      untrack(() => (viewerSession.chromeHidden = viewerSession.pageFullscreen));
    }
  });

  const canvasTransform = $derived(
    dismissDrag
      ? `translate(${dismissDrag.x}px, ${dismissDrag.y}px) scale(${1 - dismissDrag.progress * 0.25})`
      : swipeX === null
        ? undefined
        : `translateX(${swipeX}px)`,
  );

  /** V-13: the full-screen toggle (MediaViewer.jsx:1799-1806); the top bar's since the viewer rewrite. */
  const setPageFullscreen = (on: boolean) => {
    if (viewerSession.pageFullscreen === on) {
      return;
    }
    viewerSession.pageFullscreen = on;
    viewerSession.chromeHidden = on;
  };

  const toggleFullscreen = async () => {
    if (viewerSession.pageFullscreen) {
      setPageFullscreen(false);
      return;
    }
    if (currentFullscreenElement()) {
      try {
        await exitFullscreenOurselves();
      } catch (error) {
        handleError(error, $t('errors.unable_to_exit_fullscreen'));
      }
      return;
    }
    if (!viewerRootEl) {
      return;
    }
    if (!viewerSession.canFullscreen) {
      // FL-2218: a video goes to the system's player instead; a Locked one never does. Not in a
      // slideshow: it moves on to the next item, and leaving the system player would not end it.
      const systemPlayer =
        $slideshowState === SlideshowState.None &&
        asset.type === AssetTypeEnum.Video &&
        asset.visibility !== AssetVisibility.Locked &&
        enterSystemVideoFullscreen(viewerRootEl);
      if (!systemPlayer) {
        setPageFullscreen(true);
      }
      return;
    }
    try {
      await requestFullscreen(viewerRootEl);
    } catch (error) {
      // A browser that lists the API but refuses this element (or this gesture) still gets the viewer's
      // own stand-in, and the control is named Hide controls for the rest of the session.
      console.warn('The browser refused full screen', error);
      viewerSession.fullscreenRefused = true;
      setPageFullscreen(true);
    }
  };

  /**
   * Design section 6: where the page cannot go full screen, a photo's control is named Hide controls;
   * a video's (never a Locked one, never in a slideshow) still goes to the system's own player.
   */
  const fullscreenKind = $derived(
    fullscreenControl({
      canFullscreen: viewerSession.canFullscreen,
      systemPlayer:
        asset.type === AssetTypeEnum.Video && asset.visibility !== AssetVisibility.Locked && !slideshowActive,
      fullscreen: viewerSession.fullscreen,
    }),
  );

  /*
   * Escape in full screen (owner, 2026-10-16): it leaves full screen and ends a slideshow, back to the
   * viewer; the next Escape closes the viewer. Outside full screen Escape closes the viewer at once.
   * Chromium leaves full screen by itself on Escape and keeps the key from the page, so that exit only
   * shows as `fullscreenchange`. When the key does reach the page, still in full screen or just after
   * the browser left it, it must not close the viewer as well.
   */
  const FULLSCREEN_ESCAPE_GRACE_MS = 500;
  let fullscreenLeftAt = -Infinity;
  /** The viewer itself is leaving full screen (the top bar's toggle, a slideshow ending), not Escape. */
  let leavingFullscreenOurselves = false;
  let fullscreenExitToken = 0;
  let fullscreenExitTimer: ReturnType<typeof setTimeout> | undefined;

  const exitFullscreenOurselves = async () => {
    if (!currentFullscreenElement()) {
      return;
    }
    // FL-1833: the change event arrives after the exit settles (Chromium dispatches it on the next
    // frame), so the mark stays until that event has been seen; clearing it when the promise settled
    // made the footer's own exit look like the browser's and ended the slideshow.
    leavingFullscreenOurselves = true;
    try {
      await exitFullscreen();
    } catch (error) {
      leavingFullscreenOurselves = false;
      throw error;
    }
    // A browser that never reports the change must not leave the mark on for the next exit. Each exit
    // owns its timer, and the mark is cleared only once full screen is really gone (iPadOS before 16.4
    // settles at once and animates out afterwards).
    clearTimeout(fullscreenExitTimer);
    const exit = ++fullscreenExitToken;
    const clearMark = () => {
      fullscreenExitTimer = undefined;
      if (!viewerAlive || exit !== fullscreenExitToken) {
        return;
      }
      if (currentFullscreenElement()) {
        fullscreenExitTimer = setTimeout(clearMark, 500);
        return;
      }
      leavingFullscreenOurselves = false;
    };
    fullscreenExitTimer = setTimeout(clearMark, 1000);
  };

  const onFullscreenChange = () => {
    // Safari sends both the standard and the `webkit` event for one change: act on the change once.
    const wasFullscreen = !!viewerSession.fullscreenElement;
    viewerSession.fullscreenElement = currentFullscreenElement();
    if (viewerSession.fullscreenElement || !wasFullscreen) {
      return;
    }
    const ours = leavingFullscreenOurselves;
    leavingFullscreenOurselves = false;
    clearTimeout(fullscreenExitTimer);
    fullscreenExitTimer = undefined;
    fullscreenLeftAt = performance.now();
    // The browser left full screen (Escape, or its own exit control): a slideshow ends with it.
    if (!ours && $slideshowState !== SlideshowState.None) {
      $stopSlideshowProgress = true;
      $slideshowState = SlideshowState.None;
    }
  };

  // Both the standard and the `webkit` change events (iPadOS before 16.4 sends only the latter).
  $effect(() => {
    viewerSession.fullscreenElement = currentFullscreenElement();
    return subscribeFullscreenChange(onFullscreenChange);
  });

  const leaveFullscreenOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented) {
      return;
    }
    if (viewerSession.pageFullscreen && !isDialogOpen() && !viewerRootEl?.querySelector('[aria-expanded="true"]')) {
      // The viewer's own full screen leaves as a real one does on Escape, ending a slideshow with it
      // (an open dialog or menu takes the key first).
      event.preventDefault();
      event.stopImmediatePropagation();
      setPageFullscreen(false);
      fullscreenLeftAt = performance.now();
      if ($slideshowState !== SlideshowState.None) {
        $stopSlideshowProgress = true;
        $slideshowState = SlideshowState.None;
      }
      return;
    }
    const inFullscreen = !!currentFullscreenElement();
    if (!inFullscreen && performance.now() - fullscreenLeftAt > FULLSCREEN_ESCAPE_GRACE_MS) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (inFullscreen) {
      // The page saw the key before the browser did: leave full screen as Escape would, which ends a
      // slideshow through `onFullscreenChange`.
      exitFullscreen().catch((error: unknown) => handleError(error, $t('errors.unable_to_exit_fullscreen')));
    }
  };

  // V-13 / FL-36: the slideshow bar's cog and the More menu share `slideshowStore.settingsOpen`; the viewer
  // renders `SlideshowSettingsPanel` for it (below), which returns focus to the control that opened it.

  /** Hidden chrome comes back as soon as the keyboard is used, so nothing focusable stays invisible. */
  /*
   * FL-1833: focus moving inside the viewer brings the controls back only when the keyboard moved it.
   * A menu returns focus to its button when it closes, so choosing Full screen from the phone's More
   * menu (the viewer's own full screen on an iPhone) brought the controls straight back.
   */
  let lastInputWasKey = false;
  const revealChromeOnFocus = () => {
    if (lastInputWasKey) {
      revealChrome();
    }
  };
  const revealChrome = () => {
    if (viewerSession.chromeHidden) {
      viewerSession.chromeHidden = false;
    }
  };

  /**
   * MediaViewer.jsx:733-744: with the slideshow settings open, Escape closes them first, wherever
   * focus is, before anything else in the viewer (closing the viewer, ending a slideshow) sees it.
   */
  const closeSettingsOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !$slideshowSettingsOpen) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    void slideshowStore.closeSettings();
  };

  /** Closes Information or Sharing, whichever is open. */
  const closeOpenPanel = () => {
    if (openPanel === 'sharing') {
      viewerSession.closeSharing();
    } else {
      assetViewerManager.closeDetailPanel();
    }
  };

  /**
   * Closing the information or sharing card from inside it puts focus back on the button that opens
   * it, not on the page behind the viewer.
   */
  let infoHadFocus = false;
  let lastPanel: 'info' | 'sharing' = 'info';
  $effect(() => {
    if (openPanel) {
      lastPanel = openPanel;
    }
  });
  const infoFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget as Node | null;
    if (next && !(event.currentTarget as HTMLElement).contains(next)) {
      infoHadFocus = false;
    }
  };

  /**
   * The information card: a glass card that arrives from the side from 761px, a bottom sheet on
   * phones. Both leave faster than they arrive, and both are a crossfade under Reduce Motion.
   */
  /** Share of the sheet's height a downward drag must pass to close it, or a flick this fast (px per ms). */
  const SHEET_DISMISS_RATIO = 0.3;
  const SHEET_FLICK_VELOCITY = 0.5;
  let infoElement = $state<HTMLElement>();
  let infoBody = $state<HTMLElement>();
  let sheetDrag = $state<number | null>(null);
  /** The finger is on the sheet: it moves without easing. */
  let sheetFollowing = $state(false);
  let sheetPointer: { id: number; y: number; lastY: number; lastTime: number; velocity: number } | undefined;

  const infoOut = (node: Element) => {
    if (!isPhoneSheet()) {
      return motionFly(node, { x: languageManager.rtl ? -8 : 8, duration: EXIT_DURATION.sheet });
    }
    const from = sheetDrag;
    if (from === null || prefersReducedMotion()) {
      return dock(node, { y: 24 }, { direction: 'out' });
    }
    // Dragged away: the sheet carries on down from where the finger left it.
    const rest = Math.max(0, (node as HTMLElement).offsetHeight - from);
    return {
      duration: EXIT_DURATION.dock,
      css: (t: number, u: number) => `opacity: ${t}; translate: 0 ${from + u * rest}px`,
    };
  };

  const onSheetPointerDown = (event: PointerEvent) => {
    if (!isPhoneSheet() || event.button > 0 || (event.target as Element).closest('button')) {
      return;
    }
    sheetPointer = {
      id: event.pointerId,
      y: event.clientY,
      lastY: event.clientY,
      lastTime: event.timeStamp,
      velocity: 0,
    };
    sheetFollowing = true;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  };

  const onSheetPointerMove = (event: PointerEvent) => {
    if (!sheetPointer || sheetPointer.id !== event.pointerId) {
      return;
    }
    if (event.timeStamp > sheetPointer.lastTime) {
      sheetPointer.velocity = (event.clientY - sheetPointer.lastY) / (event.timeStamp - sheetPointer.lastTime);
      sheetPointer.lastY = event.clientY;
      sheetPointer.lastTime = event.timeStamp;
    }
    const travel = Math.max(0, event.clientY - sheetPointer.y);
    // Under Reduce Motion the sheet does not follow; the release still decides.
    sheetDrag = prefersReducedMotion() ? null : travel;
  };

  const onSheetPointerEnd = (event: PointerEvent) => {
    const pointer = sheetPointer;
    if (!pointer || pointer.id !== event.pointerId) {
      return;
    }
    sheetPointer = undefined;
    sheetFollowing = false;
    const travel = Math.max(0, event.clientY - pointer.y);
    const height = infoElement?.offsetHeight ?? 0;
    const dismissed =
      event.type === 'pointerup' &&
      ((height > 0 && travel > height * SHEET_DISMISS_RATIO) ||
        (travel > 24 && pointer.velocity > SHEET_FLICK_VELOCITY));
    if (dismissed) {
      // `infoOut` reads the drag to carry on from it; it is cleared once the sheet has gone.
      closeOpenPanel();
      return;
    }
    sheetDrag = null;
  };

  $effect(() => {
    if (openPanel) {
      return;
    }
    sheetDrag = null;
    sheetPointer = undefined;
    sheetFollowing = false;
  });

  // Moving to another item with the card open: the card stays put and only its contents blink over.
  let infoAssetId: string | undefined;
  $effect(() => {
    const id = asset.id;
    const body = infoBody;
    if (!body) {
      infoAssetId = undefined;
      return;
    }
    if (infoAssetId !== undefined && infoAssetId !== id && typeof body.animate === 'function') {
      body.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: DURATION.fast, easing: 'ease-out' });
    }
    infoAssetId = id;
  });

  /** FL-801: the open video zooms and pans, unless it is a 360 video or is playing on a cast device. */
  const videoZoomable = $derived(
    viewerKind === 'VideoViewer' &&
      !isPanoramaVideoProjection(asset.exifInfo?.projectionType) &&
      !castManager.isCasting,
  );
  const VIDEO_VIEWERS = new Set(['VideoViewer', 'StackVideoViewer', 'LiveVideoViewer']);

  /**
   * Viewer rewrite (design section 1): the zoom pill, bottom-right, on a device with a fine pointer only;
   * touch has pinch and double-tap. It shows while zoomed or while the pointer is over the viewer (CSS).
   */
  const finePointer = new MediaQuery('(hover: hover) and (pointer: fine)');
  const MAX_ZOOM = 10;
  const ZOOM_STEP = 1.25;
  const showZoomPill = $derived(
    finePointer.current &&
      viewerKind === 'PhotoViewer' &&
      !previewStackedAsset &&
      (!asset.lockedEncryption || asset.lockedEncryption.openable) &&
      !assetViewerManager.isShowEditor &&
      !assetViewerManager.isFaceEditMode &&
      !paged,
  );
  const setZoom = (value: number) => assetViewerManager.animatedZoom(Math.min(MAX_ZOOM, Math.max(1, value)));
  /** Panorama look-around: a button on the picture, as the Live Photo badge is. */
  const showPanoramaButton = $derived(
    isPanorama(asset) && asset.type === AssetTypeEnum.Image && !previewStackedAsset && !assetViewerManager.isShowEditor,
  );

  // VIEWER-P1 / P3: the stack card stays with a slideshow, as in the template (MediaViewer.jsx:1619-1633).
  const showStackStrip = $derived(!!stack && withStacked && !assetViewerManager.isShowEditor);
  /** FL-1082: what was made from this photo with Create, or what it was made from; not on a stack or shared link. */
  const showCreateStrip = $derived(
    !showStackStrip && !sharedLink && !asset.isTrashed && !assetViewerManager.isShowEditor,
  );

  $effect(() => {
    if (openPanel || !infoHadFocus) {
      return;
    }
    infoHadFocus = false;
    viewerRootEl
      ?.querySelector<HTMLElement>(
        `:scope [data-viewer-chrome] ${lastPanel === 'sharing' ? '[data-viewer-sharing]' : '[data-viewer-info]'}`,
      )
      ?.focus();
  });

  const viewerShortcuts = $derived([
    arrowShortcut('ArrowUp', () => stepWithinStack('previous')),
    arrowShortcut('ArrowDown', () => stepWithinStack('next')),
    ...(!slideshowActive
      ? [
          arrowShortcut('ArrowLeft', () => navigateAssetByKey(isForwardKey('ArrowLeft') ? 'next' : 'previous')),
          arrowShortcut('ArrowRight', () => navigateAssetByKey(isForwardKey('ArrowRight') ? 'next' : 'previous')),
        ]
      : []),
  ]);
  useViewerKeys('viewer', () => viewerShortcuts);
  $effect(() => listenToViewerKeys(document));
</script>

<CommandPaletteDefaultProvider name={$t('assets')} actions={viewerPaletteActions} />
<OnEvents
  onAssetUpdate={(updated) => handleAssetUpdate(updated)}
  onAssetRemoteUpdate={(updated) => handleAssetUpdate(updated)}
  {onAssetHdrReady}
  onAssetsUndoArchive={handleUndoArchiveRestore}
  {onAssetsDelete}
/>

<svelte:document
  onvisibilitychange={() => {
    if (document.visibilityState === 'hidden') {
      resetPointers();
    }
  }}
/>

<svelte:window
  onkeydowncapture={(event) => {
    lastInputWasKey = true;
    closeSettingsOnEscape(event);
    leaveFullscreenOnEscape(event);
  }}
  onkeydown={revealChrome}
  onblur={resetPointers}
  onpointerdowncapture={(event) => {
    lastInputWasKey = false;
    if (event.isPrimary) {
      activePointers.clear();
    }
    activePointers.add(event.pointerId);
  }}
  onpointerupcapture={releasePointer}
  onpointercancelcapture={releasePointer}
  onpointerdown={onWindowPointerDown}
  onpointermove={onWindowPointerMove}
  onpointerup={(event) => {
    swipe.end(event.pointerId, event.clientX);
    gesture.end(event.pointerId, event.clientX, event.clientY);
  }}
  onpointercancel={(event) => {
    if (gesture.pointerId === event.pointerId) {
      gesture.cancel();
    }
    if (swipe.pointerId === event.pointerId) {
      swipe.cancel();
    }
  }}
/>

<section
  id="frameleaf-asset-viewer"
  bind:this={viewerRootEl}
  tabindex="-1"
  data-asset-id={cursor.current.id}
  data-theme="dark"
  class="fl-media-viewer fixed inset-s-0 top-0 grid size-full grid-cols-4 grid-rows-[auto_1fr] overflow-hidden"
  class:chrome-hidden={viewerSession.chromeHidden}
  class:dragging={Boolean(dismissDrag)}
  class:with-footer={showFilmstripStrip || showStackStrip}
  class:info-open={Boolean(openPanel)}
  style:--fl-viewer-strips-height="{showFilmstripStrip ? stripsHeight : 0}px"
  style:--fl-viewer-strips-area-height="{stripsAreaHeight}px"
  style:background-color={dismissDrag ? `rgb(0 0 0 / ${1 - dismissDrag.progress})` : undefined}
  use:focusTrap={{ initialFocus: 'container' }}
  onfocusin={revealChromeOnFocus}
>
  {#if !assetViewerManager.isShowEditor}
    <div
      class="relative z-2 col-span-4 col-start-1 row-span-1 row-start-1"
      data-viewer-chrome="header"
      data-viewer-chrome-frosted
      inert={paged}
    >
      <AssetViewerNavBar
        bind:this={navBar}
        {asset}
        {album}
        {stack}
        {onUndoDelete}
        {isPlayingOriginalVideo}
        {setPlayOriginalVideo}
        {position}
        preAction={handlePreAction}
        onAction={handleAction}
        onClose={onClose ? closeFromHeader : undefined}
        canNavigateCollection={Boolean(nextAsset || previousAsset)}
        canShowFilmstrip={filmstripAssets.length > 1}
        fullscreen={viewerSession.isFullscreen}
        fullscreenControl={fullscreenKind}
        onToggleFullscreen={() => handlePromiseError(toggleFullscreen())}
        sharing={sharingAvailable
          ? {
              open: showSharingPanel,
              count: asset.visibility === AssetVisibility.Locked ? 0 : currentHere?.social ? currentHere.count : 0,
              isNew: sharingIsNew,
              onToggle: toggleSharing,
            }
          : null}
      />
    </div>
  {/if}

  {#if slideshowActive}
    <SlideshowBar
      {asset}
      bind:chromeHidden={viewerSession.chromeHidden}
      title={album?.albumName ?? person?.name}
      assetType={previewStackedAsset?.type ?? asset.type}
      onPrevious={() => navigateAsset('previous')}
      onNext={() => navigateAsset('next')}
    />
  {/if}

  {#if $slideshowSettingsOpen}
    <SlideshowSettingsPanel onClose={() => void slideshowStore.closeSettings()} />
  {/if}

  {#if showNavigation && !assetViewerManager.isShowEditor && !assetViewerManager.isFaceEditMode && previousAsset}
    <div
      class="col-span-1 col-start-1 row-span-full row-start-1 my-auto justify-self-start"
      data-viewer-chrome
      data-viewer-chrome-frosted
      inert={paged}
    >
      <PreviousAssetAction onPreviousAsset={() => navigateAsset('previous')} />
    </div>
  {/if}

  <!-- Viewer canvas stage -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    data-viewer-content
    class="fl-viewer-canvas relative z-[-1] col-span-4 col-start-1 row-span-full row-start-1"
    class:fl-viewer-video={VIDEO_VIEWERS.has(viewerKind)}
    class:slideshow={slideshowActive}
    class:following={swipePhase === 'following' || swipePhase === 'snapping'}
    class:leaving={swipePhase === 'leaving'}
    style:transform={canvasTransform}
    inert={paged}
    bind:this={canvasElement}
    onpointerdown={onCanvasPointerDown}
    oncontextmenu={onCanvasContextMenu}
    {@attach slideshowStage(
      () => ({
        active: slideshowActive,
        assetId: asset.id,
        transition: $slideshowTransition,
        intervalSeconds: $slideshowDelay,
        direction: slideshowDirection,
        video: asset.type === AssetTypeEnum.Video,
      }),
      () => $slideshowState === SlideshowState.PauseSlideshow || $slideshowSettingsOpen,
    )}
  >
    <div class="fl-viewer-stage" bind:this={stageElement}>
      {#if asset.lockedEncryption && !asset.lockedEncryption.openable && !previewStackedAsset}
        <PartnerLockedItemState
          lockedEncryption={asset.lockedEncryption}
          ownerId={asset.origin?.rootOwnerId}
          onOpened={() => void reloadPartnerItem()}
        />
      {:else if viewerKind === 'StackVideoViewer'}
        {#await loadVideoViewer() then { default: VideoViewer }}
          <VideoViewer
            asset={previewStackedAsset!}
            cacheKey={previewStackedAsset!.thumbhash}
            projectionType={previewStackedAsset!.exifInfo?.projectionType}
            loopVideo={$slideshowState !== SlideshowState.PlaySlideshow}
            onPreviousAsset={() => navigateAsset('previous')}
            onNextAsset={() => navigateAsset('next')}
            onClose={closeViewer}
            onVideoEnded={() => navigateAsset()}
            onVideoStarted={pauseSlideshowProgressForVideo}
            playOriginalVideo={isPlayingOriginalVideo}
            onPlayEncoded={() => setPlayOriginalVideo(false)}
          />
        {/await}
      {:else if viewerKind === 'LiveVideoViewer'}
        {#await loadVideoViewer() then { default: VideoViewer }}
          <VideoViewer
            {asset}
            assetId={asset.livePhotoVideoId!}
            cacheKey={asset.thumbhash}
            projectionType={asset.exifInfo?.projectionType}
            loopVideo={$slideshowState !== SlideshowState.PlaySlideshow}
            onPreviousAsset={() => navigateAsset('previous')}
            onNextAsset={() => navigateAsset('next')}
            onVideoEnded={() => (assetViewerManager.isPlayingMotionPhoto = false)}
            playOriginalVideo={isPlayingOriginalVideo}
          />
        {/await}
      {:else if viewerKind === 'ImagePanoramaViewer'}
        <ImagePanoramaViewer {asset} />
      {:else if viewerKind === 'PhotoViewer'}
        <PhotoViewer cursor={{ ...cursor, current: asset }} {sharedLink} holdFullSize={holdPreview} />
      {:else if viewerKind === 'VideoViewer'}
        {#await loadVideoViewer() then { default: VideoViewer }}
          <VideoViewer
            {asset}
            cacheKey={videoCacheKey}
            projectionType={asset.exifInfo?.projectionType}
            loopVideo={$slideshowState !== SlideshowState.PlaySlideshow}
            extendedControls
            zoomable={videoZoomable}
            onPreviousAsset={() => navigateAsset('previous')}
            onNextAsset={() => navigateAsset('next')}
            onClose={closeViewer}
            onVideoEnded={() => navigateAsset()}
            onVideoStarted={pauseSlideshowProgressForVideo}
            playOriginalVideo={isPlayingOriginalVideo}
            onPlayEncoded={() => setPlayOriginalVideo(false)}
            onPlayOriginalVideo={setPlayOriginalVideo}
            onToggleFullscreen={() => handlePromiseError(toggleFullscreen())}
          />
        {/await}
      {/if}

      {#if (swipeX !== null || swipePhase === 'settling') && showNavigation}
        {#each SWIPE_ORDERS as order (order)}
          {@const url = neighbourThumbnail(neighbour(order))}
          {#if url}
            <img
              class="fl-viewer-peek"
              data-viewer-peek={order}
              src={url}
              alt=""
              aria-hidden="true"
              draggable="false"
            />
          {/if}
        {/each}
      {/if}
    </div>

    {#if asset.livePhotoVideoId && (viewerKind === 'PhotoViewer' || viewerKind === 'LiveVideoViewer') && !isPanorama(asset) && !assetViewerManager.isShowEditor}
      <div class="fl-live-badge-slot pointer-events-none absolute z-10">
        <ViewerLiveBadge />
      </div>
    {/if}

    {#if showPanoramaButton}
      {@const lookingAround = !assetViewerManager.isPanoramaFlattened}
      <div class="fl-live-badge-slot absolute z-10" data-viewer-chrome>
        <button
          type="button"
          class="fl-viewer-on-picture"
          aria-label={lookingAround ? $t('frameleaf_viewer_fit_panorama') : $t('frameleaf_viewer_look_around_panorama')}
          title={lookingAround ? $t('frameleaf_viewer_fit_panorama') : $t('frameleaf_viewer_look_around_panorama')}
          aria-pressed={lookingAround}
          onclick={() => {
            assetViewerManager.resetZoomState();
            assetViewerManager.togglePanoramaView();
          }}
        >
          <Icon icon={lookingAround ? mdiPanoramaVariantOutline : mdiPanorama} size="20" aria-hidden />
        </button>
      </div>
    {/if}

    {#if asset.isOffline && !slideshowActive && !assetViewerManager.isShowEditor}
      <div class="pointer-events-none absolute inset-x-0 top-16 z-10 px-4 pt-2">
        <ViewerOfflineBanner {asset} />
      </div>
    {/if}

    {#if showOcrButton}
      <div
        class="fl-viewer-float absolute inset-e-0 me-6 mb-6 drop-shadow-[0_0_1px_rgba(0,0,0,0.4)]"
        class:above-zoom={showZoomPill}
        data-viewer-chrome
      >
        <OcrButton />
      </div>
    {/if}

    {#if slideshowActive}
      <SlideshowMetadataOverlay {asset} />
      <SlideshowMemoriesOverlay {asset} {album} {person} />
    {/if}
  </div>

  {#if holdover}
    {#key holdover.key}
      <img
        bind:this={holdoverElement}
        class="fl-viewer-holdover"
        src={holdover.src}
        alt=""
        aria-hidden="true"
        decoding="sync"
        draggable="false"
        data-testid="viewer-holdover"
        style:left="{holdover.left}px"
        style:top="{holdover.top}px"
        style:width="{holdover.width}px"
        style:height="{holdover.height}px"
      />
    {/key}
  {/if}

  {#if showNavigation && !assetViewerManager.isShowEditor && !assetViewerManager.isFaceEditMode && nextAsset}
    <div
      class="fl-viewer-next col-span-1 col-start-4 row-span-full row-start-1 my-auto justify-self-end"
      data-viewer-chrome
      data-viewer-chrome-frosted
      inert={paged}
    >
      <NextAssetAction onNextAsset={() => navigateAsset('next')} />
    </div>
  {/if}

  {#if showZoomPill}
    <div
      class="fl-zoom-pill"
      class:zoomed={assetViewerManager.zoom > 1}
      role="group"
      aria-label={$t('frameleaf_viewer_zoom')}
      data-viewer-chrome
      data-testid="viewer-zoom-pill"
      inert={paged}
    >
      <button
        type="button"
        aria-label={$t('frameleaf_viewer_zoom_out')}
        title={$t('frameleaf_viewer_zoom_out')}
        disabled={assetViewerManager.zoom <= 1}
        onclick={() => setZoom(assetViewerManager.zoom / ZOOM_STEP)}
      >
        <Icon icon={mdiMagnifyMinusOutline} size="20" aria-hidden />
      </button>
      <button type="button" class="fl-zoom-fit" title={$t('frameleaf_viewer_fit_title')} onclick={() => setZoom(1)}>
        {assetViewerManager.zoom <= 1
          ? $t('frameleaf_viewer_fit')
          : $t('frameleaf_viewer_percent_of_fit', { values: { percent: Math.round(assetViewerManager.zoom * 100) } })}
      </button>
      <button
        type="button"
        aria-label={$t('frameleaf_viewer_zoom_in')}
        title={$t('frameleaf_viewer_zoom_in')}
        disabled={assetViewerManager.zoom >= MAX_ZOOM}
        onclick={() => setZoom(assetViewerManager.zoom * ZOOM_STEP)}
      >
        <Icon icon={mdiMagnifyPlusOutline} size="20" aria-hidden />
      </button>
    </div>
  {/if}

  {#if openPanel}
    <div
      id={openPanel === 'info' ? 'detail-panel' : 'sharing-panel'}
      class="fl-viewer-info fl-continuous-corners dark"
      class:sheet-dragging={sheetFollowing}
      inert={paged}
      translate="yes"
      role={openPanel === 'sharing' ? 'complementary' : undefined}
      aria-label={openPanel === 'sharing' ? $t('sharing') : undefined}
      style:translate={sheetDrag === null ? undefined : `0 ${sheetDrag}px`}
      bind:this={infoElement}
      in:infoCardIn
      out:infoOut
      onfocusin={() => (infoHadFocus = true)}
      onfocusout={infoFocusOut}
    >
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <header
        class="fl-viewer-info-head"
        onpointerdown={onSheetPointerDown}
        onpointermove={onSheetPointerMove}
        onpointerup={onSheetPointerEnd}
        onpointercancel={onSheetPointerEnd}
      >
        <span class="fl-viewer-sheet-handle" aria-hidden="true"></span>
        <h2>
          {openPanel === 'sharing'
            ? $t('sharing')
            : $t(look.isV2 ? 'frameleaf_work_inspector_tab_info' : 'frameleaf_viewer_information_heading')}
        </h2>
        <button type="button" class="fl-viewer-info-close" aria-label={$t('close')} onclick={closeOpenPanel}>
          <Icon icon={mdiClose} size={ICON_SIZE.xl} aria-hidden />
        </button>
      </header>
      <div class="fl-viewer-info-body" bind:this={infoBody}>
        {#if openPanel === 'info'}
          <DetailPanel
            {asset}
            currentAlbum={album}
            onAssetUpdate={(updated) => handleAssetUpdate(updated)}
            {onAssetSuppressed}
          />
        {:else}
          <ViewerSharingPanel
            {asset}
            {album}
            sharing={currentSharing}
            seenBefore={viewerSession.sharingSeenBefore}
            onShare={isEnabled(shareAction) ? shareThenRefresh : undefined}
            {activityPanel}
            onActivity={() => loadSharing(asset.id)}
          />
        {/if}
      </div>
    </div>
  {/if}

  {#if assetViewerManager.isShowEditor && authManager.authenticated && !authManager.isSharedLink && asset.ownerId === authManager.user.id}
    <div in:motionFade={{ duration: DURATION.fade }} out:motionFade={{ duration: EXIT_DURATION.sheet }}>
      {#await loadQuickEditor() then { default: QuickEditor }}
        {#key asset.id}
          <QuickEditor
            {asset}
            onClose={closeEditor}
            onRendered={refreshRenderedPhoto}
            onReopen={reopenEditor}
            photos={editorPhotos}
            onOpen={editAnother}
          />
        {/key}
      {/await}
    </div>
  {/if}

  {#if editInProgress && !assetViewerManager.isShowEditor && !slideshowActive}
    <div
      class="fl-viewer-edit-status"
      class:ready={editInProgress.ready}
      role="status"
      data-viewer-chrome
      data-testid="viewer-edit-status"
      in:dock={{ y: -8 }}
      out:dock={{ y: -8 }}
    >
      {#if editInProgress.ready}
        <Icon icon={mdiCheck} size={ICON_SIZE.md} aria-hidden />
        <span>{$t('frameleaf_viewer_edit_ready')}</span>
      {:else}
        <span>
          {editInProgress.progress === null
            ? $t('frameleaf_viewer_edit_finishing')
            : $t('frameleaf_viewer_edit_finishing_progress', {
                values: { progress: Math.round(editInProgress.progress) },
              })}
        </span>
        <span class="fl-viewer-edit-bar" class:waiting={editInProgress.progress === null} aria-hidden="true">
          <span style:width="{editInProgress.progress ?? 100}%"></span>
        </span>
      {/if}
    </div>
  {/if}

  {#if assetViewerManager.isFaceEditMode}
    {#key asset.id}
      {#await loadFaceTagger() then { default: FaceTagger }}
        <FaceTagger
          {asset}
          onClose={() => assetViewerManager.closeFaceEditMode()}
          onSaved={refreshFaces}
          onReopen={reopenFaceTagger}
        />
      {/await}
    {/key}
  {/if}

  {#if (showStackStrip && stack) || showFilmstripStrip || showCreateStrip}
    <div
      class="fl-viewer-strips pointer-events-none absolute inset-x-0 col-span-4 col-start-1"
      data-viewer-chrome="footer"
      data-viewer-chrome-frosted
      inert={paged}
      bind:clientHeight={stripsAreaHeight}
    >
      {#if showStackStrip && stack}
        <div id="stack-slideshow" class="pointer-events-auto mb-3.5" in:dock={{ y: 8 }} out:dock={{ y: 8 }}>
          <ViewerStackStrip
            {stack}
            asset={cursor.current}
            onSelect={openStackMember}
            onPreview={(stackedAsset) => (previewStackedAsset = stackedAsset)}
          />
        </div>
      {/if}
      {#if showCreateStrip}
        <div class="fl-viewer-create-strip pointer-events-auto mx-auto mb-3.5 w-fit empty:hidden">
          <CreateLinkedStrip assetId={asset.id} onOpen={(id) => handlePromiseError(goToAsset({ id }))} />
        </div>
      {/if}
      {#if showFilmstripStrip}
        <div class="fl-viewer-strip pointer-events-auto" bind:clientHeight={stripsHeight}>
          <ViewerFilmstrip
            assets={filmstripAssets}
            currentAssetId={asset.id}
            onSelect={(selected) => handlePromiseError(goToAsset(selected))}
          />
        </div>
      {/if}
    </div>
  {/if}

  {#if ownPage}
    <div class="fl-viewer-page" data-viewer-page>
      {@render ownPage({ step: (order) => navigateAsset(order), close: closeFromHeader, slideshow: slideshowActive })}
    </div>
  {/if}
</section>

<style>
  /* Live Photo badge sits 14px inside the top-left corner below the 64px header. */
  .fl-live-badge-slot {
    top: calc(64px + env(safe-area-inset-top, 0px) + 14px);
    inset-inline-start: max(14px, env(safe-area-inset-left));
  }

  .fl-viewer-page {
    position: absolute;
    inset: 0;
    z-index: 7;
  }

  .fl-media-viewer:has(.fl-viewer-page) :global(.slideshow-progress) {
    z-index: 8;
  }

  #frameleaf-asset-viewer:focus {
    outline: none;
  }

  #frameleaf-asset-viewer {
    background: var(--fl-viewer-canvas);
    color: var(--fl-viewer-text);
    contain: layout;
    /* Viewer rewrite: no footer. What sits along the bottom edge is the phone's toolbar only (below). */
    --fl-viewer-toolbar-offset: 0px;
    --fl-viewer-info-width: 340px;
  }

  .fl-viewer-canvas {
    isolation: isolate;
    transition:
      transform var(--fl-duration) var(--fl-spring),
      opacity var(--fl-motion-slow) var(--fl-ease);
  }

  /* FL-1832: during a slideshow a touch on the photo is a tap or a swipe, never a page pan or zoom. */
  .fl-viewer-canvas.slideshow {
    touch-action: none;
  }

  .fl-viewer-stage {
    position: relative;
    width: 100%;
    height: 100%;
  }

  /* A swipe: the finger moves the photo directly; a committed swipe leaves without overshoot. */
  .fl-viewer-canvas.following {
    transition: none;
  }

  .fl-viewer-canvas.leaving {
    transition: transform var(--fl-motion-slow) var(--fl-snappy);
  }

  .fl-viewer-peek {
    position: absolute;
    top: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    pointer-events: none;
    user-select: none;
  }

  .fl-viewer-peek[data-viewer-peek='next'] {
    left: calc(100% + var(--fl-space-4));
  }

  .fl-viewer-peek[data-viewer-peek='previous'] {
    right: calc(100% + var(--fl-space-4));
  }

  /* A saved edit on its way: a small frosted pill under the header. */
  .fl-viewer-edit-status {
    position: absolute;
    top: calc(64px + env(safe-area-inset-top, 0px) + var(--fl-space-3));
    inset-inline: 0;
    z-index: 4;
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    width: fit-content;
    max-width: calc(100% - var(--fl-space-8));
    min-height: 34px;
    margin-inline: auto;
    padding: var(--fl-space-1) var(--fl-space-3);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-viewer-panel) 82%, transparent);
    backdrop-filter: var(--fl-material-blur);
    color: var(--fl-viewer-text);
    font: var(--fl-type-caption);
    font-variant-numeric: tabular-nums;
    pointer-events: none;
  }

  .fl-viewer-edit-status.ready {
    color: var(--fl-on-material-accent);
  }

  .fl-viewer-edit-bar {
    width: 56px;
    height: 3px;
    overflow: hidden;
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-viewer-text) 18%, transparent);
  }

  .fl-viewer-edit-bar span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--fl-accent);
    transition: width var(--fl-motion-slow) var(--fl-ease);
  }

  /* Waiting its turn: no number yet, so the bar breathes instead of filling. */
  .fl-viewer-edit-bar.waiting span {
    animation: fl-skeleton-pulse var(--fl-duration-pulse) var(--fl-ease) infinite;
  }

  .fl-viewer-holdover {
    position: absolute;
    z-index: -1;
    object-fit: contain;
    pointer-events: none;
    user-select: none;
  }

  /* A video keeps its controls clear of the phone toolbar, and of any strip along the bottom. */
  .fl-viewer-video {
    padding-bottom: var(--fl-viewer-toolbar-offset);
  }

  .with-footer .fl-viewer-video {
    padding-bottom: calc(var(--fl-viewer-toolbar-offset) + var(--fl-viewer-strips-area-height, 0px));
  }

  .dragging .fl-viewer-canvas {
    transition: none;
  }

  /*
   * #13 tap hides the controls (apple-style.css:383-403). Frosted wrappers (`data-viewer-chrome-frosted`)
   * stay at `opacity: 1` and fade their `::before` backdrop-filter layer and content directly, because
   * transitioning `opacity < 1` on an ancestor creates a CSS Backdrop Root and drops the blur mid-transition.
   */
  [data-viewer-chrome] {
    transition:
      opacity var(--fl-motion-slow) var(--fl-ease),
      translate var(--fl-duration-dock) var(--fl-spring),
      margin-inline-end var(--fl-duration) var(--fl-snappy);
  }

  [data-viewer-chrome-frosted] {
    transition:
      translate var(--fl-duration-dock) var(--fl-spring),
      margin-inline-end var(--fl-duration) var(--fl-snappy);
  }

  .chrome-hidden [data-viewer-chrome] {
    pointer-events: none;
  }

  .chrome-hidden [data-viewer-chrome]:not([data-viewer-chrome-frosted]) {
    opacity: 0;
  }

  @media (min-width: 701px) {
    .chrome-hidden [data-viewer-chrome='header'] {
      translate: 0 -12px;
    }
  }

  .chrome-hidden [data-viewer-chrome='footer'] {
    translate: 0 12px;
  }

  /*
   * A menu or popover opened from the top bar (More, Rating) belongs to the header's layer, which
   * sits under the Information card (z-index 5). While one is open the header is lifted above the
   * card, so the menu is never drawn behind it.
   */
  [data-viewer-chrome='header']:has(:global([aria-expanded='true'])) {
    z-index: 6;
  }

  /* Along the bottom: the stack card, centred, then the filmstrip across the window. */
  .fl-viewer-strips {
    bottom: var(--fl-viewer-toolbar-offset);
    display: flex;
    flex-direction: column;
    align-items: center;
  }

  /* The frosted filmstrip (apple-style.css:383-392). */
  .fl-viewer-strip {
    position: relative;
    isolation: isolate;
    align-self: stretch;
  }

  .fl-viewer-strip::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    /* The line is drawn on the frost: as a border it lies outside it, and the photo shows through (FL-2129). */
    box-shadow: inset 0 1px var(--fl-viewer-border);
    /* The same material as the header and footer it sits between. */
    background: color-mix(in srgb, var(--fl-viewer-panel) 60%, transparent);
    backdrop-filter: var(--fl-material-blur);
    transition: opacity var(--fl-motion-slow) var(--fl-ease);
  }

  .fl-viewer-strip > :global(*),
  .fl-viewer-create-strip {
    transition: opacity var(--fl-motion-slow) var(--fl-ease);
  }

  .chrome-hidden .fl-viewer-strip::before,
  .chrome-hidden .fl-viewer-strip > :global(*),
  .chrome-hidden .fl-viewer-create-strip {
    opacity: 0;
  }

  /* What floats on the photo's bottom corner (text recognition) sits above the phone toolbar and any strips. */
  .fl-viewer-float {
    bottom: var(--fl-viewer-toolbar-offset);
  }

  .with-footer .fl-viewer-float {
    bottom: calc(var(--fl-viewer-toolbar-offset) + var(--fl-viewer-strips-height, 0px));
  }

  /* The zoom pill has the corner; text recognition sits above it. */
  .fl-viewer-float.above-zoom {
    margin-bottom: calc(var(--fl-space-6) + var(--fl-space-12) + var(--fl-space-1));
  }

  /*
   * Viewer rewrite (prototype .mv-zoom-pill): zoom out, fit and zoom in, bottom-right. It shows while the
   * photo is zoomed, while the pointer is over the viewer, or while one of its buttons has focus.
   */
  .fl-zoom-pill {
    position: absolute;
    inset-inline-end: max(var(--fl-space-4), env(safe-area-inset-right));
    bottom: calc(var(--fl-viewer-toolbar-offset) + max(var(--fl-space-4), env(safe-area-inset-bottom)));
    z-index: 3;
    display: flex;
    align-items: center;
    gap: calc(var(--fl-space-1) / 2);
    padding: var(--fl-space-1);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-viewer-panel) 72%, transparent);
    backdrop-filter: var(--fl-material-blur);
    color: var(--fl-viewer-text);
    opacity: 0;
    pointer-events: none;
  }

  .with-footer .fl-zoom-pill {
    bottom: calc(var(--fl-viewer-toolbar-offset) + var(--fl-viewer-strips-height, 0px) + var(--fl-space-3));
  }

  .fl-zoom-pill.zoomed,
  .fl-zoom-pill:focus-within,
  #frameleaf-asset-viewer:hover .fl-zoom-pill {
    opacity: 1;
    pointer-events: auto;
  }

  .chrome-hidden .fl-zoom-pill.fl-zoom-pill {
    opacity: 0;
    pointer-events: none;
  }

  .fl-zoom-pill button,
  .fl-viewer-on-picture {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 36px;
    height: 36px;
    border: 0;
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: var(--fl-font-micro);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }

  .fl-zoom-pill .fl-zoom-fit {
    min-width: 46px;
    padding-inline: var(--fl-space-2);
  }

  .fl-zoom-pill button:hover:not(:disabled) {
    background: color-mix(in srgb, var(--fl-viewer-text) 12%, transparent);
  }

  .fl-zoom-pill button:disabled {
    cursor: default;
    opacity: 0.4;
  }

  .fl-zoom-pill button:focus-visible,
  .fl-viewer-on-picture:focus-visible {
    outline: 2px solid var(--fl-viewer-focus);
    outline-offset: var(--fl-focus-offset);
  }

  /* Panorama look-around, on the picture where the Live Photo badge sits (prototype .mv-live-badge). */
  .fl-viewer-on-picture {
    min-width: 40px;
    height: 34px;
    border: 1px solid var(--fl-viewer-border);
    background: color-mix(in srgb, var(--fl-viewer-panel) 82%, transparent);
  }

  .fl-viewer-on-picture[aria-pressed='true'] {
    color: var(--fl-accent);
  }

  .fl-viewer-sheet-handle {
    display: none;
  }

  /*
   * Information: the floating glass card on tablet and desktop (apple-style.css:515-560). It sits 76px
   * clear of the header and of the bottom edge, as the template draws it (the card is placed in the canvas
   * rows, media-viewer.css:938-940), so the photo shows around it and a video's controls stay in reach.
   */
  .fl-viewer-info {
    position: absolute;
    top: calc(64px + env(safe-area-inset-top, 0px) + 76px);
    inset-inline-end: max(var(--fl-space-4), env(safe-area-inset-right));
    bottom: 76px;
    z-index: 5;
    display: flex;
    flex-direction: column;
    width: var(--fl-viewer-info-width);
    max-width: calc(100vw - 32px);
    overflow: hidden;
    border: 1px solid var(--fl-material-edge);
    border-radius: var(--fl-radius-sheet);
    background: color-mix(in srgb, var(--fl-viewer-panel) 72%, transparent);
    backdrop-filter: blur(36px) saturate(180%);
    box-shadow: var(--fl-shadow-4);
    color: var(--fl-viewer-text);
  }

  /* media-viewer.css:958-972: the heading and Close stay; only the details scroll. */
  .fl-viewer-info-head {
    position: relative;
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2);
    padding: var(--fl-space-2);
    /* The heading starts on the line of the sections under it. */
    padding-inline-start: var(--fl-space-6);
    border-bottom: 1px solid var(--fl-viewer-border);
  }

  /* VIEWER-P7: the card's title at the template's size (.mv-info h2, media-viewer.css:846-851). */
  .fl-viewer-info-head h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 550;
  }

  .fl-viewer-info-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--fl-control-height);
    height: var(--fl-control-height);
    border: 0;
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: inherit;
    cursor: pointer;
    transition: background-color var(--fl-motion-fast) var(--fl-ease);
  }

  .fl-viewer-info-close:hover {
    background: color-mix(in srgb, var(--fl-viewer-text) 10%, transparent);
  }

  .fl-viewer-info-close:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-inset);
  }

  .fl-viewer-info-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  /* Clear of the filmstrip or stack strip (apple-style.css:540-542). */
  .with-footer .fl-viewer-info {
    bottom: calc(var(--fl-viewer-strips-height, 0px) + 76px);
  }

  /*
   * The card floats over the photo, which stays where it is (apple-style.css:515-518). Only the Next
   * arrow steps aside, so a control that takes focus is never hidden under the card.
   */
  @media (min-width: 761px) {
    .info-open .fl-viewer-next {
      margin-inline-end: calc(var(--fl-viewer-info-width) + var(--fl-space-4));
    }

    /* The grown corner where the continuous shape is drawn (apple-style.css:541-546). */
    @supports (corner-shape: squircle) {
      .fl-viewer-info {
        border-radius: 36px;
      }
    }
  }

  /* Phones: the bottom sheet (media-viewer.css:1942-1987), above the bottom toolbar. */
  @media (max-width: 760px) {
    .fl-viewer-info,
    .with-footer .fl-viewer-info {
      inset: auto 0 0;
      width: 100%;
      max-width: none;
      max-height: min(74%, calc(100% - 72px));
      padding-bottom: env(safe-area-inset-bottom);
      border-width: 1px 0 0;
      border-radius: var(--fl-radius-capsule) var(--fl-radius-capsule) 0 0;
      /* An opaque sheet (prototype): the photo's colours never bleed through the details. */
      background: var(--fl-viewer-panel);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
      transition: translate var(--fl-duration) var(--fl-spring);
    }

    /* The finger moves the sheet directly. */
    .fl-viewer-info.sheet-dragging {
      transition: none;
    }

    .fl-viewer-info-head {
      padding-top: var(--fl-space-4);
      cursor: grab;
      touch-action: none;
    }

    .fl-viewer-sheet-handle {
      position: absolute;
      top: var(--fl-space-2);
      left: 50%;
      display: block;
      width: 40px;
      height: 4px;
      border-radius: var(--fl-radius-pill);
      background: color-mix(in srgb, var(--fl-viewer-text) 24%, transparent);
      translate: -50% 0;
    }
  }

  @media (max-width: 700px) {
    /*
     * The phone's one bottom bar: the top bar's actions on the bottom edge, with the safe area under it
     * (AssetViewerNavBar: 8px, the 40px tools, then 8px or the safe area).
     */
    #frameleaf-asset-viewer {
      --fl-viewer-toolbar-offset: calc(48px + max(8px, env(safe-area-inset-bottom)));
    }
  }

  @media (prefers-contrast: more), (prefers-reduced-transparency: reduce) {
    .fl-viewer-strip::before {
      background: var(--fl-viewer-panel);
      backdrop-filter: none;
    }

    .fl-viewer-info,
    .fl-viewer-edit-status,
    .fl-zoom-pill {
      background: var(--fl-viewer-panel);
      backdrop-filter: none;
    }
  }

  /* Reduce Motion: crossfades instead of movement (apple-style.css:466-490, 553-557). */
  @media (prefers-reduced-motion: reduce) {
    .fl-viewer-canvas {
      transition: opacity var(--fl-duration-reduced) var(--fl-ease);
    }

    [data-viewer-chrome] {
      transition: opacity var(--fl-duration-reduced) var(--fl-ease);
    }

    [data-viewer-chrome-frosted] {
      transition: none;
    }

    .fl-viewer-strip::before,
    .fl-viewer-strip > :global(*),
    .fl-viewer-create-strip {
      transition: opacity var(--fl-duration-reduced) var(--fl-ease);
    }

    .chrome-hidden [data-viewer-chrome] {
      translate: none !important;
    }
  }
</style>
