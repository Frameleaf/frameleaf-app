import {
  AssetVisibility,
  getAssetsByCity,
  getCityAssetCounts,
  getVisitedLandmarks,
  searchAssetStatistics,
} from '@frameleaf/sdk';
import { buildLandmarkCards } from '$lib/frameleaf/landmarks';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as PlacesRouteLoad } from './$types';

export const load: PlacesRouteLoad = async (event) => {
  await authenticate(event.url);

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
    items: cityAssets ?? [],
    failed: cityAssets === null,
    counts: cityCounts,
    unplaced: unplacedTotal,
    landmarks: buildLandmarkCards(visitedLandmarks),
    meta: { title: translate('places') },
  };
};
