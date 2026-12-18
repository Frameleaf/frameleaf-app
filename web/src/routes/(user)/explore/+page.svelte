<script lang="ts">
  /**
   * Frameleaf Explore destination (FL-50). The Frameleaf UI is the only UI here now: see
   * `$lib/components/frameleaf/ExplorePanel.svelte` for the section layout and
   * `$lib/frameleaf/explore.ts` for the shortcut/quality-score adapters it is built on. Every
   * section is real, already-accessible data gathered by `+page.ts` — there is no sample or
   * fixture data anywhere in this path.
   */
  import PlacesRestoringNotice from '$lib/components/frameleaf/PlacesRestoringNotice.svelte';
  import ExplorePanel from '$lib/components/frameleaf/ExplorePanel.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import { viewerZoomInPlace } from '$lib/frameleaf/viewer-zoom';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, memoryHeadline } from '$lib/utils';
  import { restoreScroll } from '$lib/utils/restore-scroll';
  import { getAltText } from '$lib/utils/thumbnail-util';
  import { getNextAsset, getPreviousAsset } from '$lib/utils/asset-utils';
  import { fromISODateTimeUTCToObject, toTimelineAsset } from '$lib/utils/timeline-util';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { onDestroy } from 'svelte';
  import { t } from 'svelte-i18n';
  import { handleError } from '$lib/utils/handle-error';
  import { AssetTypeEnum, getAssetInfo, type AssetResponseDto, type MemorySlimAssetDto } from '@frameleaf/sdk';
  import { invalidateAll } from '$app/navigation';
  import Portal from '$lib/elements/Portal.svelte';
  import type { ExploreFacetSection, ExploreLandmarkSection } from './+page';
  import type { PageData } from './$types';
  import type { Snapshot } from '@sveltejs/kit';

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  // Sections that arrive after the page opens (see `loadLandmarks` and `loadFacetSection`). A retry
  // keeps showing the last answer until the new one arrives.
  const settle = <T,>(pending: () => Promise<T>, done: (section: T) => void) => {
    $effect(() => {
      let current = true;
      void pending().then((section) => {
        if (current) {
          done(section);
        }
      });
      return () => {
        current = false;
      };
    });
  };
  let landmarkSection = $state<ExploreLandmarkSection>({ cards: [], albumSuggestion: null, failed: false });
  settle(
    () => data.landmarkSection,
    (section) => (landmarkSection = section),
  );
  // Null until the facet count answers: People and Places hold their rows meanwhile.
  let facetSection = $state<ExploreFacetSection | null>(null);
  settle(
    () => data.facetSection,
    (section) => (facetSection = section),
  );

  // Follows the loader (so "Try again" fills in a section that failed) and can be replaced in
  // place: a thumbnail-ready event bumps a person's `updatedAt` so the avatar picks up the freshly
  // generated image without a full reload.
  let peopleCards = $derived(facetSection?.peopleCards ?? []);
  const onPersonThumbnailReady = ({ id }: { id: string }) => {
    if (peopleCards.every((card) => card.person.id !== id)) {
      return;
    }
    const updatedAt = new Date().toISOString();
    peopleCards = peopleCards.map((card) =>
      card.person.id === id ? { ...card, person: { ...card.person, updatedAt } } : card,
    );
  };

  // The strip's memories come slim (FL-1793); the alt text reads only the date and whether it is a video.
  const memoryCoverForAlt = (asset: MemorySlimAssetDto) =>
    ({
      localDateTime: fromISODateTimeUTCToObject(asset.localDateTime),
      isVideo: asset.type === AssetTypeEnum.Video,
    }) as TimelineAsset;

  let memories = $derived(
    data.memories.map((memory) => ({
      id: memory.id,
      // FL-1457 (N3): named as the Memories page names it ("One year ago in Jasper").
      title: $memoryHeadline(memory).title,
      href: Route.viewMemory({ id: memory.id, assetId: memory.slimAssets[0].id }),
      alt: $getAltText(memoryCoverForAlt(memory.slimAssets[0])),
      src: getAssetMediaUrl({ id: memory.slimAssets[0].id }),
      count: memory.slimAssets.length,
    })),
  );

  // A section that could not load offers "Try again", which re-runs the loader for the whole page.
  let retrying = $state(false);
  const onRetry = async () => {
    retrying = true;
    try {
      await invalidateAll();
      // People and Places retry through the facet section, which the loader no longer waits for.
      await data.facetSection;
    } finally {
      retrying = false;
    }
  };

  let alive = true;
  let openRequest = 0;
  onDestroy(() => {
    alive = false;
  });
  const onViewAsset = async (id: string, cached?: AssetResponseDto) => {
    const request = ++openRequest;
    const isCurrentSession = authManager.captureSession();
    const isCurrent = () => alive && request === openRequest && isCurrentSession();
    try {
      const asset = cached ?? (await getAssetInfo({ ...authManager.params, id }));
      if (isCurrent()) {
        if (assetViewerManager.isViewing) {
          assetViewerManager.setAsset(asset);
        } else {
          await viewerZoomInPlace({ kind: 'open', assetId: asset.id }, () => {
            if (isCurrent()) {
              assetViewerManager.setAsset(asset);
            }
          });
        }
      }
    } catch (error) {
      if (isCurrent()) {
        handleError(error, $t('errors.something_went_wrong'));
      }
    }
  };

  /**
   * V-17: an item opened from "Recent captures" steps through that row, with its filmstrip; anything
   * else opens on its own. The address carries no item here, so the viewer moves by opening the
   * neighbour in place.
   */
  const recents = $derived(
    assetViewerManager.asset && data.recentCaptures.some(({ id }) => id === assetViewerManager.asset!.id)
      ? data.recentCaptures
      : [],
  );
  const assetCursor = $derived({
    current: assetViewerManager.asset!,
    nextAsset: getNextAsset(recents, assetViewerManager.asset),
    previousAsset: getPreviousAsset(recents, assetViewerManager.asset),
  });
  const filmstripAssets = $derived(recents.map((asset) => toTimelineAsset(asset)));
  const openInPlace = ({ id }: { id: string }) =>
    onViewAsset(
      id,
      recents.find((asset) => asset.id === id),
    );

  /**
   * FL-50: Explore → a card's results → Back returns to the same place on the page. The page scrolls
   * inside the layout's content area, not the window, so SvelteKit's own scroll restoration never
   * sees it; the snapshot keeps that area's offset in the history entry instead.
   */
  let scroller: HTMLElement | undefined;
  const captureScroller = (node: HTMLElement) => {
    scroller = node;
    return {
      destroy() {
        if (scroller === node) {
          scroller = undefined;
        }
      },
    };
  };

  export const snapshot: Snapshot<number> = {
    capture: () => scroller?.scrollTop ?? 0,
    restore: (top) => restoreScroll(() => scroller, top),
  };
</script>

<OnEvents {onPersonThumbnailReady} />

<UserPageLayout use={[captureScroller]}>
  <PlacesRestoringNotice />
  <ExplorePanel
    people={peopleCards}
    pending={facetSection === null}
    places={facetSection?.places ?? []}
    things={facetSection?.things ?? []}
    mediaKinds={facetSection?.mediaKinds ?? []}
    landmarks={landmarkSection.cards}
    albumSuggestion={landmarkSection.albumSuggestion}
    recents={data.recentCaptures}
    libraryTotal={facetSection?.libraryTotal ?? null}
    {memories}
    albums={data.albums}
    bestPhotos={data.bestPhotosPreview}
    showBestPhotos={authManager.preferences.bestPhotos?.enabled ?? true}
    shortcutCounts={{ ...data.shortcutCounts, withoutPeople: facetSection?.withoutPeople ?? null }}
    failed={{
      ...data.failed,
      people: facetSection?.failed.people ?? false,
      places: facetSection?.failed.places ?? false,
      landmarks: landmarkSection.failed,
    }}
    {onRetry}
    {retrying}
    {onViewAsset}
  />
</UserPageLayout>

{#if assetViewerManager.isViewing}
  {#await import('$lib/components/asset-viewer/AssetViewer.svelte') then { default: AssetViewer }}
    <Portal target="body">
      <AssetViewer
        cursor={assetCursor}
        showNavigation={recents.length > 1}
        {filmstripAssets}
        onNavigateToAsset={openInPlace}
        onClose={() => {
          openRequest++;
          const closingId = assetViewerManager.asset?.id;
          if (closingId) {
            void viewerZoomInPlace({ kind: 'close', assetId: closingId }, () =>
              assetViewerManager.showAssetViewer(false),
            );
          } else {
            assetViewerManager.showAssetViewer(false);
          }
        }}
        onAssetUpdate={(updatedAsset) => {
          // assetCursor is `$derived` from `assetViewerManager.asset`. Mutating cursor.current
          // locally would be lost on the next recompute; push the refreshed asset into the
          // manager so the derived cursor recomputes and the viewer reflects the change.
          assetViewerManager.setAsset(updatedAsset);
        }}
      />
    </Portal>
  {/await}
{/if}
