import { libraryCover } from '$lib/frameleaf/library-cover';
import { mayLeave } from '$lib/frameleaf/may-leave';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';

/** The parts of a timeline's month a cover is chosen from. */
export interface CoverMonth {
  viewId: string;
  isLoaded: boolean;
  timelineDays: { viewerAssets: { asset?: TimelineAsset }[] }[];
}

export interface PersonCover {
  id: string;
  month: string;
  wide: boolean;
}

const WIDE = 1.2;

const photosOf = (month: CoverMonth) =>
  month.timelineDays
    .flatMap(({ viewerAssets }) => viewerAssets.flatMap(({ asset }) => asset ?? []))
    // Not Locked, nor hidden by a Locked rule (a Locked person's own page then has no cover), whatever the PIN shows.
    .filter((asset) => mayLeave(asset));

/**
 * The photo at the top of a person's or pet's page in 2.0 (FL-2499): from the newest month on the page with a wide
 * one, the featured photo or else the best rated; a tall one only until a wide one is there. Never one
 * that is Locked or that a Locked rule hides. It stays while its photo is on the page.
 */
export const personCover = (
  months: readonly CoverMonth[],
  featuredAssetId: string | null | undefined,
  current: PersonCover | null,
): PersonCover | null => {
  const held = current && months.find(({ viewId }) => viewId === current.month);
  // a month that is not loaded, or was let go of while scrolling, says nothing about its photos
  const kept =
    held && (!held.isLoaded || libraryCover(photosOf(held).filter(({ id }) => id === current.id))) ? current : null;
  if (kept?.wide) {
    return kept;
  }
  const isWide = ({ isVideo, ratio }: TimelineAsset) => !isVideo && ratio >= WIDE;
  let any: PersonCover | null = null;
  for (const month of months) {
    // months answer in any order; waiting for each in turn gives the same cover every time
    if (!month.isLoaded) {
      break;
    }
    const photos = photosOf(month);
    const featured = photos.filter((asset) => asset.id === featuredAssetId && isWide(asset));
    const best = (libraryCover(featured) ?? libraryCover(photos))?.asset;
    if (best && isWide(best)) {
      return { id: best.id, month: month.viewId, wide: true };
    }
    any ??= best ? { id: best.id, month: month.viewId, wide: false } : null;
  }
  return kept ?? any;
};
