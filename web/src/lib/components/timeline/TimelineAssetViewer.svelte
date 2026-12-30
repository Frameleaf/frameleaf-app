<script lang="ts">
  import type { Action } from '$lib/components/asset-viewer/actions/action';
  import type { AssetCursor } from '$lib/components/asset-viewer/AssetViewer.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import { AssetAction } from '$lib/constants';
  import { FILMSTRIP_REACH, filmstripWindow } from '$lib/frameleaf/viewer-filmstrip';
  import { positionInTimeline } from '$lib/frameleaf/viewer-position';
  import { askHiddenByRules } from '$lib/frameleaf/may-leave';
  import { look } from '$lib/frameleaf/look.svelte';
  import { filmstrip } from '$lib/frameleaf/look2-filmstrip.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { assetCacheManager } from '$lib/managers/AssetCacheManager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { TimelineManager } from '$lib/managers/timeline-manager/timeline-manager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { websocketEvents } from '$lib/stores/websocket';
  import { handlePromiseError } from '$lib/utils';
  import { updateStackedAssetInTimeline, updateUnstackedAssetInTimeline } from '$lib/utils/actions';
  import { navigateToAsset } from '$lib/utils/asset-utils';
  import { handleErrorAsync } from '$lib/utils/handle-error';
  import { navigate } from '$lib/utils/navigation';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import { getAssetInfo, type AlbumResponseDto, type AssetResponseDto, type PersonResponseDto } from '@frameleaf/sdk';
  import { untrack, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    timelineManager: TimelineManager;
    invisible: boolean;
    withStacked?: boolean;
    isShared?: boolean;
    album?: AlbumResponseDto;
    person?: PersonResponseDto;
    removeAction?: AssetAction.UNARCHIVE | AssetAction.ARCHIVE | AssetAction.SET_VISIBILITY_TIMELINE | null;
    /** Optional replacement for the viewer's activity side panel. */
    activityPanel?: Snippet<[AssetResponseDto, () => void, string | null | undefined]>;
  }

  let {
    timelineManager,
    // eslint-disable-next-line no-useless-assignment
    invisible = $bindable(false),
    removeAction,
    withStacked = false,
    isShared = false,
    album,
    person,
    activityPanel,
  }: Props = $props();

  let cursorState = $state<AssetCursor>({
    current: assetViewerManager.asset!,
    previousAsset: undefined,
    nextAsset: undefined,
  });

  let neighborRequestSeq = 0;
  let isDisposed = false;

  const fetchCachedAsset = (assetId: string) =>
    handleErrorAsync(
      () => assetCacheManager.getAsset({ ...authManager.params, id: assetId }),
      $t('error_retrieving_asset_information'),
    );

  const resolveAdjacentAsset = async (current: AssetResponseDto, direction: 'next' | 'previous') => {
    const neighbor =
      direction === 'next'
        ? await timelineManager.getEarlierAsset(current)
        : await timelineManager.getLaterAsset(current);
    return neighbor ? fetchCachedAsset(neighbor.id) : undefined;
  };

  const refreshNeighbors = async (activeAsset: AssetResponseDto) => {
    const seq = ++neighborRequestSeq;
    const [nextAsset, previousAsset] = await Promise.all([
      resolveAdjacentAsset(activeAsset, 'next'),
      resolveAdjacentAsset(activeAsset, 'previous'),
    ]);

    if (
      seq !== neighborRequestSeq ||
      assetViewerManager.asset?.id !== activeAsset.id ||
      !assetViewerManager.isViewing
    ) {
      return;
    }

    cursorState = {
      current: activeAsset,
      nextAsset,
      previousAsset,
    };
  };

  // Track only the active viewer asset so timeline mutations do not overwrite an updated asset snapshot.
  $effect(() => {
    const active = assetViewerManager.asset;
    if (active) {
      untrack(() => handlePromiseError(refreshNeighbors(active)));
    }
  });

  const stripSlice = $derived.by(() => {
    const active = cursorState.current;
    const activeMonth = active ? timelineManager.getTimelineMonthByAssetId(active.id) : undefined;
    if (!active || !activeMonth) {
      return { assets: [] as TimelineAsset[], toLoad: [] };
    }
    const monthIndex = timelineManager.months.indexOf(activeMonth);
    // the viewer's strip, or the one under Advanced's editor
    const wanted = filmstrip.shown || (look.isAdvanced && assetViewerManager.isShowEditor);
    const reach = wanted ? FILMSTRIP_REACH : 1;
    return filmstripWindow(timelineManager.months, monthIndex, active.id, reach);
  });

  const filmstripAssets = $derived(stripSlice.assets);

  $effect(() => {
    for (const pendingMonth of stripSlice.toLoad) {
      handlePromiseError(timelineManager.loadTimelineMonth(pendingMonth.yearMonth, { cancelable: false }));
    }
  });

  const viewerPosition = $derived(
    cursorState.current ? positionInTimeline(timelineManager.months, cursorState.current.id) : null,
  );

  const activeAssetId = $derived(assetViewerManager.asset?.id);
  let randomContextToken: object | undefined;

  $effect.pre(() => {
    randomContextToken = { timelineManager, id: activeAssetId };
  });

  const sessionGuard = authManager.captureSession();

  const pickRandomAsset = async () => {
    const managerSnapshot = timelineManager;
    const tokenSnapshot = randomContextToken;
    const isStillValid = () =>
      !isDisposed &&
      sessionGuard() &&
      assetViewerManager.isViewing &&
      managerSnapshot === timelineManager &&
      tokenSnapshot === randomContextToken;

    if (!isStillValid()) {
      return undefined;
    }

    try {
      const candidate = await managerSnapshot.getRandomAsset();
      if (!isStillValid() || !candidate) {
        return undefined;
      }

      await navigate({ targetRoute: 'current', assetId: candidate.id });
      if (
        !isDisposed &&
        sessionGuard() &&
        managerSnapshot === timelineManager &&
        assetViewerManager.isViewing &&
        assetViewerManager.asset?.id === candidate.id
      ) {
        return { id: candidate.id };
      }
      return undefined;
    } catch (error) {
      if (isStillValid()) {
        throw error;
      }
      return undefined;
    }
  };

  const resolveEdgeAsset = async (edge: 'first' | 'last') => {
    const managerSnapshot = timelineManager;
    const total = managerSnapshot.assetCount;
    if (!total) {
      return undefined;
    }
    const targetIndex = edge === 'first' ? 0 : total - 1;
    const edgeItem = await managerSnapshot.getRandomAsset(targetIndex);
    return edgeItem && managerSnapshot === timelineManager ? { id: edgeItem.id } : undefined;
  };

  const closeViewer = async (assetId: string) => {
    invisible = true;
    assetViewerManager.gridScrollTarget = { at: assetId };
    await navigate({
      targetRoute: 'current',
      assetId: null,
      assetGridRouteSearchParams: assetViewerManager.gridScrollTarget,
    });
  };

  const advanceOrClose = async (fallbackAssetId: string) => {
    if (await navigateToAsset(cursorState.nextAsset)) {
      return;
    }
    if (await navigateToAsset(cursorState.previousAsset)) {
      return;
    }
    await closeViewer(fallbackAssetId);
  };

  const handleAlbumAssetsRemoved = async ({ assetIds, albumIds }: { assetIds: string[]; albumIds: string[] }) => {
    if (!album || !albumIds.includes(album.id)) {
      return;
    }
    timelineManager.removeAssets(assetIds);
    if (!assetIds.includes(cursorState.current.id)) {
      return;
    }
    await advanceOrClose(cursorState.current.id);
  };

  const handleAssetSuppressed = async (asset: AssetResponseDto) => {
    timelineManager.removeAssets([asset.id]);
    if (asset.id !== cursorState.current.id) {
      return;
    }
    await advanceOrClose(asset.id);
  };

  const handleBeforeAction = async (action: Action) => {
    if (action.type === AssetAction.SET_VISIBILITY_LOCKED || action.type === AssetAction.SET_VISIBILITY_TIMELINE) {
      if (timelineManager.keepsAfterLockChange(action.type === AssetAction.SET_VISIBILITY_LOCKED)) {
        return;
      }
      timelineManager.removeAssets([action.asset.id]);
      if (assetViewerManager.asset?.id !== action.asset.id || cursorState.current.id !== action.asset.id) {
        return;
      }
      await advanceOrClose(action.asset.id);
      return;
    }

    const removesFromView = [
      removeAction,
      AssetAction.TRASH,
      AssetAction.RESTORE,
      AssetAction.DELETE,
      AssetAction.ARCHIVE,
    ].includes(action.type);

    if (!removesFromView || !('asset' in action)) {
      return;
    }

    timelineManager.removeAssets([action.asset.id]);
    if (assetViewerManager.asset?.id !== action.asset.id || cursorState.current.id !== action.asset.id) {
      return;
    }
    await advanceOrClose(action.asset.id);
  };

  const restackTimeline = (stack: Extract<Action, { type: AssetAction.SET_STACK_PRIMARY_ASSET }>['stack']) => {
    updateUnstackedAssetInTimeline(
      timelineManager,
      stack.assets.map((item) => toTimelineAsset(item)),
    );
    updateStackedAssetInTimeline(timelineManager, {
      stack,
      toDeleteIds: stack.assets.filter((item) => item.id !== stack.primaryAssetId).map((item) => item.id),
    });
  };

  const handleAfterAction = (action: Action) => {
    switch (action.type) {
      case AssetAction.ARCHIVE:
      case AssetAction.UNARCHIVE: {
        timelineManager.upsertAssets([action.asset]);
        break;
      }
      case AssetAction.STACK: {
        updateStackedAssetInTimeline(timelineManager, {
          stack: action.stack,
          toDeleteIds: action.stack.assets
            .filter((item) => item.id !== action.stack.primaryAssetId)
            .map((item) => item.id),
        });
        break;
      }
      case AssetAction.UNSTACK: {
        updateUnstackedAssetInTimeline(timelineManager, action.assets);
        break;
      }
      case AssetAction.REMOVE_ASSET_FROM_STACK: {
        timelineManager.upsertAssets([toTimelineAsset(action.asset)]);
        if (action.stack) {
          restackTimeline(action.stack);
        }
        break;
      }
      case AssetAction.SET_STACK_PRIMARY_ASSET: {
        restackTimeline(action.stack);
        break;
      }
      default: {
        break;
      }
    }
    assetCacheManager.invalidate();
  };

  const handleUndoDelete = async (restoredList: TimelineAsset[]) => {
    if (isDisposed) {
      return;
    }
    const seqSnapshot = neighborRequestSeq;
    const viewedSnapshot = assetViewerManager.asset?.id;
    const viewingSnapshot = assetViewerManager.isViewing;
    const isSessionValid = authManager.captureSession();

    timelineManager.upsertAssets(restoredList);
    if (restoredList.length === 0) {
      return;
    }

    const firstRestored = restoredList[0];
    const detailed = await getAssetInfo({ ...authManager.params, id: firstRestored.id });
    if (
      isDisposed ||
      seqSnapshot !== neighborRequestSeq ||
      !isSessionValid() ||
      assetViewerManager.asset?.id !== viewedSnapshot ||
      assetViewerManager.isViewing !== viewingSnapshot
    ) {
      return;
    }

    assetViewerManager.setAsset(detailed);
    await navigate({ targetRoute: 'current', assetId: firstRestored.id });
  };

  $effect(() => {
    const handleAssetSync = (updated: AssetResponseDto) => {
      if (updated.id === cursorState.current.id) {
        void (cursorState.current.hiddenByRules
          ? askHiddenByRules(updated, () => getAssetInfo({ ...authManager.params, id: updated.id })).then(
              // the next photo may be open by now
              (current) => (assetViewerManager.asset?.id === current.id ? refreshNeighbors(current) : undefined),
            )
          : refreshNeighbors(updated));
      }
    };

    const offUpload = websocketEvents.on('on_upload_success', handleAssetSync);
    const offUpdate = websocketEvents.on('on_asset_update', handleAssetSync);

    return () => {
      offUpload();
      offUpdate();
      isDisposed = true;
      neighborRequestSeq += 1;
      assetCacheManager.invalidate();
    };
  });
</script>

<OnEvents onAlbumRemoveAssets={handleAlbumAssetsRemoved} />

{#await import('$lib/components/asset-viewer/AssetViewer.svelte') then { default: AssetViewer }}
  <AssetViewer
    {withStacked}
    cursor={cursorState}
    {isShared}
    {album}
    {person}
    {activityPanel}
    onAssetChange={(updated) => timelineManager?.upsertAssets([toTimelineAsset(updated)])}
    preAction={handleBeforeAction}
    onAction={handleAfterAction}
    onUndoDelete={handleUndoDelete}
    onRandom={pickRandomAsset}
    getEdgeAsset={resolveEdgeAsset}
    onAssetSuppressed={handleAssetSuppressed}
    onClose={closeViewer}
    {filmstripAssets}
    position={viewerPosition}
  />
{/await}
