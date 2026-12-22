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
  import { isAssetViewerRoute, navigate } from '$lib/utils/navigation';
  import { toTimelineAsset } from '$lib/utils/timeline-util';
  import AlbumTextCardPage from '$lib/components/frameleaf/AlbumTextCardPage.svelte';
  import { SlideshowNavigation, SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
  import type { AlbumResponseDto, AlbumTextCardResponseDto, AssetResponseDto } from '@frameleaf/sdk';
  import { assetCacheManager } from '$lib/managers/AssetCacheManager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { afterNavigate, goto } from '$app/navigation';
  import { page } from '$app/state';
  import { onDestroy, untrack, type Snippet } from 'svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { t } from 'svelte-i18n';

  /** FL-1936: one page of an album in Custom order: a photo, or a text card that sits between photos. */
  type ViewerPage = { kind: 'asset'; id: string } | { kind: 'card'; id: string; card: AlbumTextCardResponseDto };

  let {
    /** The list the viewer navigates, in the order the page loaded it. */
    assets = [],
    /**
     * FL-869: the list as timeline items (an album in its custom order), for a page that holds no full
     * assets. The viewer reads the items before and after the open one when it gets there.
     */
    ordered,
    /**
     * FL-1936: with `ordered`, the same photos together with the album's text cards, in the album's order.
     * Each card is a page of its own between the photos around it, in a slideshow too.
     */
    pages,
    /** FL-1936: owners and editors only. Opens a card's editor from its page; without it the page has no Edit. */
    onEditCard,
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
    pages?: ViewerPage[];
    onEditCard?: (cardId: string) => void;
    onAssetChange?: (asset: AssetResponseDto) => void;
    onRemove?: (id: string) => void;
    emptyRoute?: string;
    album?: AlbumResponseDto;
    isShared?: boolean;
    activityPanel?: Snippet<[AssetResponseDto, () => void, string | null | undefined]>;
  } = $props();

  const filmstripAssets = $derived(ordered ?? assets.map((asset) => toTimelineAsset(asset)));
  const listIds = $derived(ordered ? ordered.map(({ id }) => id) : assets.map(({ id }) => id));

  /**
   * FL-1936: the card on screen. The viewer stays on a photo beside it (`anchorId`), since a card has no
   * address of its own; the card is up only while that photo is the open one, so leaving the photo any
   * other way (the filmstrip, Back, a deleted photo) leaves the card too.
   */
  let cardPage = $state<{ id: string; anchorId: string; arrived: boolean }>();
  const shownCard = $derived.by(() => {
    const at = cardPage;
    if (!pages || !at || at.anchorId !== assetViewerManager.asset?.id) {
      return;
    }
    const entry = pages.find(({ id }) => id === at.id);
    return entry?.kind === 'card' ? entry.card : undefined;
  });
  $effect(() => {
    const openId = assetViewerManager.isViewing ? assetViewerManager.asset?.id : undefined;
    untrack(() => {
      if (!cardPage) {
        return;
      }
      if (cardPage.anchorId === openId) {
        cardPage.arrived = true;
      } else if (cardPage.arrived || !openId) {
        cardPage = undefined;
      }
    });
  });
  /** The page on screen: the card, or else the open photo. */
  const shownId = $derived(shownCard?.id ?? assetViewerManager.asset?.id);
  const pageIds = $derived(pages?.map(({ id }) => id));

  // V-12: "n of N" in the list the page holds; an album's cards count, each being a page.
  const position = $derived(shownId ? positionInList(pageIds ?? listIds, shownId) : null);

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

  /**
   * Around the page on screen in an `ordered` list: the photos before and after it, and whether a card
   * (not a photo) is the page next to it at an end of the album.
   */
  const around = $derived.by((): { nextId?: string; previousId?: string; cardAfter: boolean; cardBefore: boolean } => {
    const ids = pageIds ?? listIds;
    const index = shownId ? ids.indexOf(shownId) : -1;
    if (index === -1) {
      return { cardAfter: false, cardBefore: false };
    }
    const isPhoto = (at: number) => !pages || pages[at].kind === 'asset';
    const nextIndex = ids.findIndex((_, at) => at > index && isPhoto(at));
    const previousIndex = ids.findLastIndex((_, at) => at < index && isPhoto(at));
    return {
      nextId: nextIndex === -1 ? undefined : ids[nextIndex],
      previousId: previousIndex === -1 ? undefined : ids[previousIndex],
      cardAfter: nextIndex === -1 && index < ids.length - 1,
      cardBefore: previousIndex === -1 && index > 0,
    };
  });

  /** The neighbours of the page on screen in an `ordered` list, read when it opens. */
  let orderedNeighbours = $state<{ id: string; next?: AssetResponseDto; previous?: AssetResponseDto }>();
  $effect(() => {
    const current = assetViewerManager.asset;
    const at = shownId;
    if (!ordered || !current || !at) {
      return;
    }
    const { nextId, previousId } = around;
    const read = (id: string | undefined) =>
      id ? assetCacheManager.getAsset({ ...authManager.params, id }).catch(() => undefined) : undefined;
    untrack(() => {
      void Promise.all([read(nextId), read(previousId)]).then(([next, previous]) => {
        if (assetViewerManager.asset?.id === current.id && shownId === at) {
          orderedNeighbours = { id: at, next, previous };
        }
      });
    });
  });
  const cursor = $derived.by<AssetCursor>(() => {
    const current = assetViewerManager.asset!;
    if (!ordered) {
      return {
        current,
        nextAsset: getNextAsset(assets, current),
        previousAsset: getPreviousAsset(assets, current),
      };
    }
    const settled = orderedNeighbours?.id === shownId ? orderedNeighbours : undefined;
    // FL-1936: with only cards left towards an end of the album, the open photo stands in as the
    // neighbour, so the viewer still offers the step; `handleStep` takes it to the card.
    return {
      current,
      nextAsset: around.cardAfter ? current : settled?.next,
      previousAsset: around.cardBefore ? current : settled?.previous,
    };
  });
  /** A real neighbour to move to when the open photo goes away: never the photo itself. */
  const neighbourOf = (id: string) =>
    [cursor.nextAsset, cursor.previousAsset].find((neighbour) => neighbour && neighbour.id !== id);

  const { slideshowState, slideshowNavigation, slideshowRepeat } = slideshowStore;

  /** Puts a card on screen beside the photo it is anchored to, going to that photo first if need be. */
  const showCard = async (cardId: string) => {
    const index = pageIds?.indexOf(cardId) ?? -1;
    const openId = assetViewerManager.asset?.id;
    if (!pages || index === -1 || !openId) {
      return false;
    }
    // The open photo when the card is beside it or only cards lie between; otherwise the photo before it.
    const before = pages.slice(0, index).findLast(({ kind }) => kind === 'asset')?.id;
    const after = pages.slice(index + 1).find(({ kind }) => kind === 'asset')?.id;
    const anchorId = [before, after].includes(openId) ? openId : (before ?? after);
    if (!anchorId) {
      return false;
    }
    cardPage = { id: cardId, anchorId, arrived: anchorId === openId };
    if (anchorId !== openId && !(await navigateToAsset({ id: anchorId }))) {
      cardPage = undefined;
      return false;
    }
    return true;
  };

  /**
   * FL-1936: one step from the page on screen, when a card is at either end of it. A step from one photo
   * to the next stays the viewer's own (false).
   */
  const handleStep = async (order: 'previous' | 'next') => {
    const open = assetViewerManager.asset;
    if (!pages || !open || !shownId) {
      return false;
    }
    const index = pages.findIndex(({ id }) => id === shownId);
    const target = index === -1 ? undefined : pages[index + (order === 'next' ? 1 : -1)];
    if (!target) {
      // The end of the album. A repeating slideshow starts again from the other end, where a card may
      // be the first page; from a card, the one photo of the album is the page to show again.
      const edge = order === 'next' ? pages[0] : pages.at(-1);
      const repeats =
        $slideshowState === SlideshowState.PlaySlideshow &&
        $slideshowRepeat &&
        $slideshowNavigation !== SlideshowNavigation.Shuffle;
      if (!repeats || !edge || edge.id === shownId) {
        return false;
      }
      if (edge.kind === 'card') {
        return showCard(edge.id);
      }
      if (shownCard && edge.id === open.id) {
        cardPage = undefined;
        return true;
      }
      return false;
    }
    if (target.kind === 'card') {
      cardPage = { id: target.id, anchorId: open.id, arrived: true };
      return true;
    }
    if (!shownCard) {
      return false;
    }
    if (target.id === open.id) {
      cardPage = undefined;
      return true;
    }
    // The card leaves when the photo arrives, so the photo it was beside never shows in between.
    return navigateToAsset({ id: target.id });
  };

  // A slideshow started on the album's first photo begins with the card before it, if there is one.
  let slideshowWas = SlideshowState.None;
  $effect(() => {
    const state = $slideshowState;
    const started = state === SlideshowState.PlaySlideshow && slideshowWas === SlideshowState.None;
    slideshowWas = state;
    if (!started) {
      return;
    }
    untrack(() => {
      const first = pages?.[0];
      const openId = assetViewerManager.asset?.id;
      if (
        first?.kind === 'card' &&
        !cardPage &&
        $slideshowNavigation === SlideshowNavigation.DescendingOrder &&
        openId &&
        openId === pages?.find(({ kind }) => kind === 'asset')?.id
      ) {
        cardPage = { id: first.id, anchorId: openId, arrived: true };
      }
    });
  });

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
    const nextAsset = neighbourOf(target.id);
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
    const nextAsset = current ? neighbourOf(asset.id) : undefined;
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

{#snippet cardPageView({
  step,
  close,
  slideshow,
}: {
  step: (order: 'previous' | 'next') => void;
  close: () => void;
  slideshow: boolean;
})}
  {#if shownCard}
    {@const card = shownCard}
    <AlbumTextCardPage
      {card}
      {position}
      hasPrevious={!!position && position.index > 0}
      hasNext={!!position && position.index < position.total - 1}
      {slideshow}
      onStep={step}
      onClose={close}
      onEdit={onEditCard
        ? () => {
            close();
            onEditCard(card.id);
          }
        : undefined}
    />
  {/if}
{/snippet}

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
        onStep={pages ? handleStep : undefined}
        ownPage={shownCard ? cardPageView : undefined}
        onClose={() => {
          cardPage = undefined;
          // On route-driven viewer pages (`[[assetId=id]]`), `(user)/+layout.svelte` closes the
          // viewer inside the navigation so `viewerZoomTransition` can capture the viewer hero
          // before it unmounts. Non-route viewers (e.g. `?assetId=`) close immediately here.
          if (!isAssetViewerRoute(page)) {
            assetViewerManager.showAssetViewer(false);
          }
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
