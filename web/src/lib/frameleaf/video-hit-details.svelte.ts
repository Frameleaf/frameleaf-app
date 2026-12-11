/**
 * FL-1054: the name, day and place of a video a person or scene result points at. The results carry
 * only the video's id, so each is looked up once (as `VideoMomentResults` does) and shared.
 */
import { getAssetInfo, type AssetResponseDto } from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { formatLuxon } from '$lib/frameleaf/date-format';
import { parseUtcDate } from '$lib/utils/date-time';
import { placeNames } from '$lib/utils/place-names';

const known = new SvelteMap<string, AssetResponseDto | null>();

/** Looks the videos up; call from an effect. */
export const lookUpVideos = (assetIds: string[]) =>
  untrack(() => {
    for (const id of assetIds) {
      if (known.has(id)) {
        continue;
      }
      known.set(id, null);
      void getAssetInfo({ id })
        .then((asset) => known.set(id, asset))
        .catch(() => {
          // the tile still opens the video; it only goes without its name, day and place
        });
    }
  });

export const videoDetails = (assetId: string): AssetResponseDto | undefined => known.get(assetId) ?? undefined;

/** "Jul 4 · Banff": the day (with its year when that is not this year) and the place. */
export const videoWhere = (
  asset: AssetResponseDto | undefined,
  locale: string | undefined,
  fallback?: { date?: string; city?: string | null },
) => {
  const taken = asset ? parseUtcDate(asset.localDateTime) : fallback?.date ? DateTime.fromISO(fallback.date) : null;
  const day = taken?.isValid
    ? formatLuxon(
        taken,
        { month: 'short', day: 'numeric', ...(taken.year !== DateTime.now().year && { year: 'numeric' }) },
        locale,
      )
    : '';
  const city = asset ? placeNames(asset.exifInfo).city : fallback?.city;
  return [day, city].filter(Boolean).join(' · ');
};

/** The video's name without its extension: "Lake morning". */
export const videoTitle = (asset: AssetResponseDto | undefined) => asset?.originalFileName.replace(/\.\w+$/, '') ?? '';
