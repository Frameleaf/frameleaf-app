import { mayLeave } from '$lib/frameleaf/may-leave';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';

export type LibraryCover = {
  asset: TimelineAsset;
  /** Up to three people, the most photographed first. */
  people: string[];
  /** Where most of the day's photos were taken. */
  place: string | null;
};

const byCount = (names: string[]) => {
  const counts = new Map<string, number>();
  for (const name of names) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([name]) => name);
};

/**
 * The 2.0 Library's cover (FL-2482) from the photos of one day: the best rated wide photo, or else any photo,
 * and who and where that day was. Photos that are Locked, or hidden by a Locked rule, are never a
 * cover, nor counted in its words, not even with the PIN entered.
 */
export const libraryCover = (day: readonly TimelineAsset[]): LibraryCover | null => {
  const photos = day.filter((asset) => mayLeave(asset) && !asset.isTrashed);
  const best = (assets: TimelineAsset[]) => [...assets].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)).at(0);
  const still = photos.filter((asset) => !asset.isVideo);
  const asset = best(still.filter((item) => item.ratio >= 1.2)) ?? best(still) ?? photos.at(0);
  if (!asset) {
    return null;
  }
  return {
    asset,
    people: byCount(photos.flatMap((item) => (item.people ?? []).filter(Boolean))).slice(0, 3),
    place: byCount(photos.flatMap((item) => item.city || [])).at(0) ?? null,
  };
};
