import {
  AssetOrder,
  AssetTypeEnum,
  AssetVisibility,
  getAlbumTree,
  getAllPeople,
  getBestPhotos,
  getTimeBuckets,
  getVisitedLandmarks,
  searchAssets,
  searchAssetStatistics,
  searchFacets,
  SearchFacetField,
  type AlbumResponseDto,
  type AlbumTreeResponseDto,
} from '@frameleaf/sdk';
import { withSearchDefaults } from '$lib/components/discovery/query';
import {
  BEST_PHOTOS_PREVIEW_LIMIT,
  BEST_PHOTOS_QUALITY_MIN_SCORE,
  buildExploreCameras,
  buildExploreMediaKinds,
  buildExplorePeople,
  buildExplorePets,
  buildExplorePlaces,
  buildExploreThings,
  EXPLORE_RECENT_LIMIT,
  exploreFacetsBody,
  exploreThingsFacetsBody,
  exploreThingsNeedMoreTags,
  facetCounts,
  peopleNameSet,
  type ExploreBestPhotosPreview,
  type ExploreShortcutCounts,
} from '$lib/frameleaf/explore';
import { suggestLandmarkAlbum } from '$lib/frameleaf/landmark-albums';
import { buildLandmarkCards, EXPLORE_LANDMARK_LIMIT } from '$lib/frameleaf/landmarks';
import { memoryManager } from '$lib/managers/memory-manager.svelte';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as ExploreRouteLoad } from './$types';

const STANDALONE_ALBUM_LIMIT = 6;

export type ExploreLandmarkSection = {
  cards: ReturnType<typeof buildLandmarkCards>;
  albumSuggestion: Awaited<ReturnType<typeof suggestLandmarkAlbum>> | null;
  failed: boolean;
};

export type ExploreFacetSection = {
  peopleCards: ReturnType<typeof buildExplorePeople>;
  pets: ReturnType<typeof buildExplorePets>;
  places: ReturnType<typeof buildExplorePlaces>;
  things: ReturnType<typeof buildExploreThings>;
  mediaKinds: ReturnType<typeof buildExploreMediaKinds>;
  cameras: ReturnType<typeof buildExploreCameras>;
  libraryTotal: number | null;
  withoutPeople: number | null;
  failed: { people: boolean; places: boolean };
};

function selectRecentStandaloneAlbums(tree: AlbumTreeResponseDto): AlbumResponseDto[] {
  return [...tree.albums]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, STANDALONE_ALBUM_LIMIT);
}

async function fetchBestPhotosPreview(): Promise<ExploreBestPhotosPreview> {
  const highQuality = await getBestPhotos({
    minScore: BEST_PHOTOS_QUALITY_MIN_SCORE,
    limit: BEST_PHOTOS_PREVIEW_LIMIT,
  });

  if (highQuality.items[0]) {
    return { total: highQuality.total, cover: highQuality.items[0] };
  }

  const topRanked = await getBestPhotos({ limit: BEST_PHOTOS_PREVIEW_LIMIT }).catch(() => null);
  return { total: highQuality.total, cover: topRanked?.items[0] ?? null };
}

async function fetchMemoriesSection() {
  await memoryManager.applyPreferences();
  return memoryManager.memories;
}

async function fetchLandmarkSection(): Promise<ExploreLandmarkSection> {
  try {
    const visited = await getVisitedLandmarks();
    const cards = buildLandmarkCards(visited, EXPLORE_LANDMARK_LIMIT);
    const albumSuggestion = await suggestLandmarkAlbum(cards).catch(() => null);
    return { cards, albumSuggestion, failed: false };
  } catch {
    return { cards: [], albumSuggestion: null, failed: true };
  }
}

async function fetchFacetSection(formatterPromise: ReturnType<typeof getFormatter>): Promise<ExploreFacetSection> {
  const [peopleResponse, facetsResponse, unpeopledStatistics] = await Promise.all([
    getAllPeople({ withHidden: false }).catch(() => null),
    searchFacets({ searchFacetsDto: exploreFacetsBody }).catch(() => null),
    searchAssetStatistics({
      statisticsSearchDto: { filter: withSearchDefaults({ hasPeople: { eq: false } }) },
    }).catch(() => null),
  ]);

  const knownPeopleNames = peopleNameSet(peopleResponse?.people ?? []);
  let tagBuckets = facetCounts(facetsResponse?.facets, SearchFacetField.Tags);
  let thingCards = buildExploreThings(tagBuckets, undefined, knownPeopleNames);

  if (exploreThingsNeedMoreTags(tagBuckets, thingCards)) {
    const expandedFacets = await searchFacets({ searchFacetsDto: exploreThingsFacetsBody }).catch(() => null);
    if (expandedFacets) {
      tagBuckets = facetCounts(expandedFacets.facets, SearchFacetField.Tags);
      thingCards = buildExploreThings(tagBuckets, undefined, knownPeopleNames);
    }
  }

  const translate = await formatterPromise;
  return {
    peopleCards: buildExplorePeople(
      facetCounts(facetsResponse?.facets, SearchFacetField.People),
      peopleResponse?.people ?? [],
    ),
    pets: buildExplorePets(facetCounts(facetsResponse?.facets, SearchFacetField.Pets)),
    places: buildExplorePlaces(facetCounts(facetsResponse?.facets, SearchFacetField.City)),
    things: thingCards,
    mediaKinds: buildExploreMediaKinds(facetCounts(facetsResponse?.facets, SearchFacetField.MediaKinds), (kind) =>
      translate(kind.labelKey),
    ),
    cameras: buildExploreCameras(facetCounts(facetsResponse?.facets, SearchFacetField.Model)),
    libraryTotal: facetsResponse ? facetsResponse.total : null,
    withoutPeople: unpeopledStatistics ? unpeopledStatistics.total : null,
    failed: { people: peopleResponse === null, places: facetsResponse === null },
  };
}

export const load = (async (event) => {
  await authenticate(event.url);

  const formatterPromise = getFormatter();

  const facetSection = fetchFacetSection(formatterPromise).catch((): ExploreFacetSection => ({
    peopleCards: [],
    pets: [],
    places: [],
    things: [],
    mediaKinds: [],
    cameras: [],
    libraryTotal: null,
    withoutPeople: null,
    failed: { people: true, places: true },
  }));

  const [translate, albumTree, memoryList, favoritesTotal, imageStatistics, videoStatistics, bestPhotos, recentItems] =
    await Promise.all([
      formatterPromise,
      getAlbumTree({ standaloneLimit: STANDALONE_ALBUM_LIMIT }).catch(() => null),
      fetchMemoriesSection().catch(() => null),
      getTimeBuckets({ isFavorite: true, withStacked: true })
        .then((buckets) => buckets.reduce((sum, bucket) => sum + bucket.count, 0))
        .catch(() => null),
      searchAssetStatistics({
        statisticsSearchDto: { type: AssetTypeEnum.Image, visibility: AssetVisibility.Timeline },
      }).catch(() => null),
      searchAssetStatistics({
        statisticsSearchDto: { type: AssetTypeEnum.Video, visibility: AssetVisibility.Timeline },
      }).catch(() => null),
      fetchBestPhotosPreview().catch(() => null),
      searchAssets({
        metadataSearchDto: {
          size: EXPLORE_RECENT_LIMIT,
          order: AssetOrder.Desc,
          visibility: AssetVisibility.Timeline,
        },
      })
        .then((result) => result.assets.items)
        .catch(() => null),
    ]);

  const shortcutCounts: Omit<ExploreShortcutCounts, 'withoutPeople'> = {
    favorites: favoritesTotal,
    photos: imageStatistics ? imageStatistics.total : null,
    videos: videoStatistics ? videoStatistics.total : null,
  };

  const bestPhotosPreview: ExploreBestPhotosPreview = bestPhotos ?? { total: null, cover: null };

  return {
    failed: {
      memories: memoryList === null,
      albums: albumTree === null,
      recents: recentItems === null,
    },
    facetSection,
    landmarkSection: fetchLandmarkSection(),
    recentCaptures: recentItems ?? [],
    albums: albumTree ? selectRecentStandaloneAlbums(albumTree) : [],
    memories: memoryList ?? [],
    shortcutCounts,
    bestPhotosPreview,
    meta: { title: translate('explore') },
  };
}) satisfies ExploreRouteLoad;
