import {
  AssetVisibility,
  getAssetsByCity,
  getCityAssetCounts,
  getVisitedLandmarks,
  searchAssetStatistics,
} from '@frameleaf/sdk';
import { buildLandmarkCards } from '$lib/frameleaf/landmarks';
import { look } from '$lib/frameleaf/look.svelte';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as PlacesRouteLoad } from './$types';

export const load: PlacesRouteLoad = async (event) => {
  await authenticate(event.url);

  // Frameleaf 2.0's Places reads what it shows itself, with the Map (FL-2489).
  if (look.isV2) {
    const title = (await getFormatter())('places');
    return {
      look2: true as const,
      items: [],
      failed: false,
      counts: [],
      unplaced: null,
      landmarks: [],
      meta: { title },
    };
  }

  const [translate, cityAssets, cityCounts, unplacedTotal, visitedLandmarks] = await Promise.all([
    getFormatter(),
    getAssetsByCity().catch(() => null),
    getCityAssetCounts().catch(() => []),
    searchAssetStatistics({
      statisticsSearchDto: { city: null, country: null, visibility: AssetVisibility.Timeline },
    })
      .then((statistics) => statistics.total)
      .catch(() => null),
    getVisitedLandmarks().catch(() => []),
  ]);

  return {
    look2: false as const,
    items: cityAssets ?? [],
    failed: cityAssets === null,
    counts: cityCounts,
    unplaced: unplacedTotal,
    landmarks: buildLandmarkCards(visitedLandmarks),
    meta: { title: translate('places') },
  };
};
