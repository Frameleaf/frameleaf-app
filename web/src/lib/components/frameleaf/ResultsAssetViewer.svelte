<script lang="ts">
  import { positionInList } from '$lib/frameleaf/viewer-position';
  /**
   * The viewer over a flat, paged list of results (FL-33 cleanup).
   *
   * The legacy shared gallery grid carried its own viewer; retiring that grid would have taken the
   * viewer with it, so this is that wiring on its own: the cursor and the filmstrip come from the
   * list the page already holds, so the viewer can never reach an asset the grid would not open.
   */
  import type { Action } from '$lib/components/asset-viewer/actions/action';
  import type { AssetCursor } from '$lib/components/asset-viewer/AssetViewer.svelte';
  import { AssetAction } from '$lib/constants';
  import Portal from '$lib/elements/Portal.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { Route } from '$lib/route';
  import { handlePromiseError } from '$lib/utils';
  import { getNextAsset, getPreviousAsset, navigateToAsset } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { navigate } from '$lib/utils/navigation';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import type { AlbumResponseDto, AssetResponseDto } from '@frameleaf/sdk';
  import { assetCacheManager } from '$lib/managers/AssetCacheManager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { afterNavigate, goto } from '$app/navigation';
  import { onDestroy, untrack, type Snippet } from 'svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { t } from 'svelte-i18n';

  let {
    /** The list the viewer navigates, in the order the page loaded it. */
    assets = [],
    /**
     * FL-869: the list as timeline items (an album in its custom order), for a page that holds no full
     * assets. The viewer reads the items before and after the open one when it gets there.
     */
    ordered,
    /** Replace one entry after the viewer changed it. */
    onAssetChange,
    /** Drop entries the viewer removed (trash, delete, archive). */
    onRemove,
    /** Where to go when the list runs out. */
    emptyRoute = Route.photos(),
    /** The album or shared space the list belongs to, for likes, comments and album actions. */
    album,
    /** Whether the album has other members, so the viewer offers its conversation. */
    isShared = false,
    /** What the viewer's activity side panel shows for the open item (FL-55 shared spaces). */
    activityPanel,
  }: {
    assets?: AssetResponseDto[];
    ordered?: TimelineAsset[];
    onAssetChange?: (asset: AssetResponseDto) => void;
    onRemove?: (id: string) => void;
    emptyRoute?: string;
    album?: AlbumResponseDto;
    isShared?: boolean;
    activityPanel?: Snippet<[AssetResponseDto]>;
  } = $props();

  const filmstripAssets = $derived(ordered ?? assets.map((asset) => toTimelineAsset(asset)));
  const listIds = $derived(ordered ? ordered.map(({ id }) => id) : assets.map(({ id }) => id));
  // V-12: "n of N" in the list the page holds.
  const position = $derived(assetViewerManager.asset ? positionInList(listIds, assetViewerManager.asset.id) : null);

  /**
   * How many history entries the viewer has added since it opened over this list (FL-50). Closing
   * goes back that many, so the list's own entry is where the viewer leaves off and Back from the
   * list returns to the page that opened it (Explore → results → viewer → close → Back → Explore).
   * A viewer reached by a link or a reload added nothing, so it closes by replacing its entry.
   */
  let viewerDepth = 0;
  afterNavigate((navigation) => {
    const { from, to, type } = navigation;
    if (!to?.params?.assetId) {
      viewerDepth = 0;
    } else if (navigation.type === 'popstate') {
      viewerDepth = Math.max(0, viewerDepth + (navigation.delta ?? 0));
    } else if ((type === 'goto' || type === 'link') && from?.route.id === to.route.id) {
      viewerDepth += 1;
    } else {
      viewerDepth = 0;
    }
  });

  /** The neighbours of the open item in an `ordered` list, read when it opens. */
  let orderedNeighbours = $state<{ id: string; next?: AssetResponseDto; previous?: AssetResponseDto }>();
  $effect(() => {
    const current = assetViewerManager.asset;
    if (!ordered || !current) {
      return;
    }
    const index = listIds.indexOf(current.id);
    const nextId = index === -1 ? undefined : listIds[index + 1];
    const previousId = index === -1 ? undefined : listIds[index - 1];
    const read = (id: string | undefined) =>
      id ? assetCacheManager.getAsset({ ...authManager.params, id }).catch(() => undefined) : undefined;
    untrack(() => {
      void Promise.all([read(nextId), read(previousId)]).then(([next, previous]) => {
        if (assetViewerManager.asset?.id === current.id) {
          orderedNeighbours = { id: current.id, next, previous };
        }
      });
    });
  });
  const cursor = $derived<AssetCursor>(
    ordered
      ? {
          current: assetViewerManager.asset!,
          nextAsset: orderedNeighbours?.id === assetViewerManager.asset?.id ? orderedNeighbours?.next : undefined,
          previousAsset:
            orderedNeighbours?.id === assetViewerManager.asset?.id ? orderedNeighbours?.previous : undefined,
        }
      : {
          current: assetViewerManager.asset!,
          nextAsset: getNextAsset(assets, assetViewerManager.asset),
          previousAsset: getPreviousAsset(assets, assetViewerManager.asset),
        },
  );

  let alive = true;
  const randomSession = authManager.captureSession();
  const active = () => alive && randomSession() && assetViewerManager.isViewing;
  onDestroy(() => {
    alive = false;
  });
  const handleRandom = async (): Promise<{ id: string } | undefined> => {
    if (!active() || listIds.length === 0) {
      return;
    }
    const originalId = assetViewerManager.asset?.id;
    try {
      const index = Math.floor(Math.random() * listIds.length);
      const asset = ordered ? { id: listIds[index] } : assets[index];
      await navigateToAsset(asset);
      if (active() && assetViewerManager.asset?.id === asset.id) {
        return asset;
      }
    } catch (error) {
      if (active() && assetViewerManager.asset?.id === originalId) {
        handleError(error, $t('errors.cannot_navigate_next_asset'));
      }
    }
  };

  // FL-1834: the slideshow's ends of the results, in screen order.
  const getEdgeAsset = (edge: 'first' | 'last') => {
    const found = edge === 'first' ? listIds[0] : listIds.at(-1);
    return Promise.resolve(found ? { id: found } : undefined);
  };

  const removalTarget = (action: Action) => {
    switch (action.type) {
      case AssetAction.ARCHIVE:
      case AssetAction.DELETE:
      case AssetAction.TRASH:
      case AssetAction.SET_VISIBILITY_LOCKED: {
        return action.asset;
      }
      // no default
    }
  };

  const handlePreAction = async (action: Action) => {
    const target = removalTarget(action);
    if (!target || assetViewerManager.asset?.id !== target.id) {
      return;
    }
    // Resolve the neighbor before the mutation's event can retire the current cursor.
    const nextAsset = cursor.nextAsset ?? cursor.previousAsset;
    if (nextAsset) {
      await navigateToAsset(nextAsset);
    } else {
      await goto(emptyRoute);
    }
  };

  const handleAction = (action: Action) => {
    const target = removalTarget(action);
    if (target) {
      onRemove?.(target.id);
    }
  };

  const handleAssetSuppressed = async (asset: AssetResponseDto) => {
    const current = assetViewerManager.asset?.id === asset.id;
    const nextAsset = current ? (cursor.nextAsset ?? cursor.previousAsset) : undefined;
    onRemove?.(asset.id);
    if (current) {
      if (nextAsset) {
        await navigateToAsset(nextAsset);
      } else {
        await goto(emptyRoute);
      }
    }
  };
</script>

{#if assetViewerManager.isViewing}
  <Portal target="body">
    {#await import('$lib/components/asset-viewer/AssetViewer.svelte') then { default: AssetViewer }}
      <AssetViewer
        {cursor}
        preAction={handlePreAction}
        onAction={handleAction}
        onRandom={handleRandom}
        {getEdgeAsset}
        onAssetChange={(asset) => onAssetChange?.(asset)}
        onAssetSuppressed={handleAssetSuppressed}
        onAssetUpdate={(asset) => {
          // The cursor is derived from the manager's asset, so the refreshed asset is pushed back
          // into it and the viewer redraws from the same source the page reads.
          onAssetChange?.(asset);
          assetViewerManager.setAsset(asset);
        }}
        onClose={() => {
          assetViewerManager.showAssetViewer(false);
          // Closing the viewer is not a new place to go back to (FL-50): return to the list's own
          // entry, or replace the viewer's entry when it was the first one.
          if (viewerDepth > 0) {
            history.go(-viewerDepth);
            viewerDepth = 0;
            return;
          }
          handlePromiseError(navigate({ targetRoute: 'current', assetId: null }, { replaceState: true }));
        }}
        {filmstripAssets}
        {position}
        {album}
        {isShared}
        {activityPanel}
      />
    {/await}
  </Portal>
{/if}
