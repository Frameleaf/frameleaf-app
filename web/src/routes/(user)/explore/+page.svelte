<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import ExplorePanel from '$lib/components/frameleaf/ExplorePanel.svelte';
  import PlacesRestoringNotice from '$lib/components/frameleaf/PlacesRestoringNotice.svelte';
  import PageShell from '$lib/components/layouts/UserPageLayout.svelte';
  import { withSearchDefaults } from '$lib/components/discovery/query';
  import { EXPLORE_HIDDEN_GEMS_FILTER } from '$lib/frameleaf/explore';
  import { look } from '$lib/frameleaf/look.svelte';
  import OnEvents from '$lib/components/OnEvents.svelte';
  import Portal from '$lib/elements/Portal.svelte';
  import { viewerZoomInPlace } from '$lib/frameleaf/viewer-zoom';
  import { enrichMemory } from '$lib/frameleaf/memory-intelligence';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import type { TimelineAsset } from '$lib/managers/timeline-manager/types';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, memoryHeadline } from '$lib/utils';
  import { getNextAsset, getPreviousAsset } from '$lib/utils/asset-utils';
  import { handleError } from '$lib/utils/handle-error';
  import { restoreScroll } from '$lib/utils/restore-scroll';
  import { getAltText } from '$lib/utils/thumbnail-util';
  import { fromISODateTimeUTCToObject, toTimelineAsset } from '$lib/utils/timeline-util';
  import {
    AssetTypeEnum,
    getAssetInfo,
    searchAssets,
    type AssetResponseDto,
    type MemorySlimAssetDto,
  } from '@frameleaf/sdk';
  import type { Snapshot } from '@sveltejs/kit';
  import { onDestroy } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { ExploreFacetSection, ExploreLandmarkSection } from './+page';
  import type { PageData as ExplorePageData } from './$types';

  const { data }: { data: ExplorePageData } = $props();

  let resolvedLandmarks = $state<ExploreLandmarkSection>({ cards: [], albumSuggestion: null, failed: false });
  let resolvedFacets = $state<ExploreFacetSection | null>(null);
  let resolvedColorCounts = $state<Record<string, number | null> | null>(null);
  let isRetrying = $state(false);
  /** 2.0 draws Hidden Gems with one of its photos: another than the Best Photos card's, when there is one. */
  let hiddenGemsCoverId = $state<string>();
  $effect(() => {
    if (!look.isV2 || !data.hiddenGemsTotal) {
      return;
    }
    const best = data.bestPhotosPreview.cover?.id;
    let active = true;
    searchAssets({ metadataSearchDto: { size: 2, filter: withSearchDefaults(EXPLORE_HIDDEN_GEMS_FILTER) } })
      .then(({ assets: { items } }) => {
        if (active) {
          hiddenGemsCoverId = (items.find(({ id }) => id !== best) ?? items[0])?.id;
        }
      })
      // Without one the card keeps its icon.
      .catch(() => {});
    return () => {
      active = false;
    };
  });

  function bindDeferredSection<T>(source: () => Promise<T>, assign: (value: T) => void): void {
    $effect(() => {
      let active = true;
      void source().then((value) => {
        if (active) {
          assign(value);
        }
      });
      return () => {
        active = false;
      };
    });
  }

  bindDeferredSection(
    () => data.landmarkSection,
    (section) => {
      resolvedLandmarks = section;
    },
  );

  bindDeferredSection(
    () => data.facetSection,
    (section) => {
      resolvedFacets = section;
    },
  );

  bindDeferredSection(
    () => data.colorCounts,
    (counts) => {
      resolvedColorCounts = counts;
    },
  );

  let peopleList = $derived(resolvedFacets?.peopleCards ?? []);

  function handlePersonThumbnailReady(payload: { id: string }): void {
    const hasMatch = peopleList.some((entry) => entry.person.id === payload.id);
    if (!hasMatch) {
      return;
    }
    const timestamp = new Date().toISOString();
    peopleList = peopleList.map((entry) =>
      entry.person.id === payload.id ? { ...entry, person: { ...entry.person, updatedAt: timestamp } } : entry,
    );
  }

  function buildMemoryAltAsset(slim: MemorySlimAssetDto): TimelineAsset {
    return {
      localDateTime: fromISODateTimeUTCToObject(slim.localDateTime),
      isVideo: slim.type === AssetTypeEnum.Video,
    } as TimelineAsset;
  }

  const memoryItems = $derived(
    data.memories
      .filter((memory) => memory.slimAssets.length > 0)
      .map((memory) => {
        const leadAsset = memory.slimAssets[0];
        const enriched = enrichMemory(memory);
        return {
          id: memory.id,
          title: $memoryHeadline(memory).title,
          subtitle: $memoryHeadline(memory).subtitle,
          href: Route.viewMemory({ id: memory.id, assetId: leadAsset.id }),
          alt: $getAltText(buildMemoryAltAsset(leadAsset)),
          src: getAssetMediaUrl({ id: leadAsset.id }),
          count: memory.slimAssets.length,
          coverIds: enriched.coverIds,
          isTrip: enriched.isTrip || enriched.isHoliday,
          isMadeForYou: enriched.isMadeForYou,
          templateId: enriched.templateId,
          places: enriched.places,
        };
      }),
  );

  async function retryExplore(): Promise<void> {
    isRetrying = true;
    try {
      await invalidateAll();
      await data.facetSection;
    } finally {
      isRetrying = false;
    }
  }

  let mounted = true;
  let assetRequestSequence = 0;

  onDestroy(() => {
    mounted = false;
  });

  async function openAsset(assetId: string, cached?: AssetResponseDto): Promise<void> {
    const token = ++assetRequestSequence;
    const isSameSession = authManager.captureSession();
    const isStillCurrent = () => mounted && token === assetRequestSequence && isSameSession();

    try {
      const loaded = cached ?? (await getAssetInfo({ ...authManager.params, id: assetId }));
      if (!isStillCurrent()) {
        return;
      }

      if (assetViewerManager.isViewing) {
        assetViewerManager.setAsset(loaded);
      } else {
        await viewerZoomInPlace({ kind: 'open', assetId: loaded.id }, () => {
          if (isStillCurrent()) {
            assetViewerManager.setAsset(loaded);
          }
        });
      }
    } catch (caughtError) {
      if (isStillCurrent()) {
        handleError(caughtError, $t('errors.something_went_wrong'));
      }
    }
  }

  const activeRecents = $derived.by(() => {
    const activeAsset = assetViewerManager.asset;
    if (!activeAsset) {
      return [];
    }
    return data.recentCaptures.some((entry) => entry.id === activeAsset.id) ? data.recentCaptures : [];
  });

  const viewerCursor = $derived({
    current: assetViewerManager.asset!,
    nextAsset: getNextAsset(activeRecents, assetViewerManager.asset),
    previousAsset: getPreviousAsset(activeRecents, assetViewerManager.asset),
  });

  const filmstripItems = $derived(activeRecents.map((entry) => toTimelineAsset(entry)));

  function navigateToRecent(target: { id: string }): Promise<void> {
    const cached = activeRecents.find((entry) => entry.id === target.id);
    return openAsset(target.id, cached);
  }

  function closeViewer(): void {
    assetRequestSequence += 1;
    const activeId = assetViewerManager.asset?.id;
    if (activeId) {
      void viewerZoomInPlace({ kind: 'close', assetId: activeId }, () => {
        assetViewerManager.showAssetViewer(false);
      });
    } else {
      assetViewerManager.showAssetViewer(false);
    }
  }

  function syncViewerAsset(updated: AssetResponseDto): void {
    assetViewerManager.setAsset(updated);
  }

  let scrollContainer: HTMLElement | undefined;

  function attachScroller(element: HTMLElement) {
    scrollContainer = element;
    return {
      destroy() {
        if (scrollContainer === element) {
          scrollContainer = undefined;
        }
      },
    };
  }

  export const snapshot: Snapshot<number> = {
    capture: () => scrollContainer?.scrollTop ?? 0,
    restore: (offsetTop) => restoreScroll(() => scrollContainer, offsetTop),
  };
</script>

<OnEvents onPersonThumbnailReady={handlePersonThumbnailReady} />

<PageShell use={[attachScroller]}>
  <PlacesRestoringNotice />
  <ExplorePanel
    people={peopleList}
    pets={resolvedFacets?.pets ?? []}
    pending={resolvedFacets === null}
    places={resolvedFacets?.places ?? []}
    things={resolvedFacets?.things ?? []}
    mediaKinds={resolvedFacets?.mediaKinds ?? []}
    cameras={resolvedFacets?.cameras ?? []}
    landmarks={resolvedLandmarks.cards}
    albumSuggestion={resolvedLandmarks.albumSuggestion}
    recents={data.recentCaptures}
    libraryTotal={resolvedFacets?.libraryTotal ?? null}
    memories={memoryItems}
    albums={data.albums}
    bestPhotos={data.bestPhotosPreview}
    showBestPhotos={authManager.preferences.bestPhotos?.enabled ?? true}
    autoMovies={(authManager.preferences.memories as { autoMovies?: boolean } | undefined)?.autoMovies ?? true}
    shortcutCounts={{ ...data.shortcutCounts, withoutPeople: resolvedFacets?.withoutPeople ?? null }}
    hiddenGemsTotal={data.hiddenGemsTotal}
    {hiddenGemsCoverId}
    colorCounts={resolvedColorCounts}
    togetherCounts={resolvedFacets?.togetherCounts ?? {}}
    failed={{
      ...data.failed,
      people: resolvedFacets?.failed.people ?? false,
      places: resolvedFacets?.failed.places ?? false,
      landmarks: resolvedLandmarks.failed,
    }}
    onRetry={retryExplore}
    retrying={isRetrying}
    onViewAsset={openAsset}
  />
</PageShell>

{#if assetViewerManager.isViewing}
  {#await import('$lib/components/asset-viewer/AssetViewer.svelte') then module}
    <Portal target="body">
      <module.default
        cursor={viewerCursor}
        showNavigation={activeRecents.length > 1}
        filmstripAssets={filmstripItems}
        onNavigateToAsset={navigateToRecent}
        onClose={closeViewer}
        onAssetUpdate={syncViewerAsset}
      />
    </Portal>
  {/await}
{/if}
