/**
 * The Library View menu's choices (FL-1398), ported from the prototype's `LibraryViewMenu.jsx`.
 *
 * Everything about how the library looks lives in one menu. The choices are kept with the account
 * (`preferences.libraryView`), so they follow the person between devices; Thumbnail size stays per
 * device, since it depends on the screen. Time and file name are kept per layout, because Browse is
 * a bare grid and Timeline and Work are not.
 */
import { AssetVisibility, LibraryCover, type LibraryViewResponse } from '@frameleaf/sdk';
import type { TimelineGrouping, TimelineManagerOptions } from '$lib/managers/timeline-manager/types';

export const LIBRARY_GROUPS = ['none', 'day', 'month', 'year'] as const;
export type LibraryGroupBy = (typeof LIBRARY_GROUPS)[number];
export type LibraryViewOptions = Omit<LibraryViewResponse, 'groupBy' | 'highlights' | 'cover'> & {
  groupBy: LibraryGroupBy;
  highlights: boolean;
  /** 2.0 (FL-2558): how large the photo at the top of Everyday's pages is. */
  cover: LibraryCover;
  /** 2.0 (FL-2482): Work's photos stand on cards, their stars under them. */
  starCards: boolean;
  /** 2.0: the year scrubber beside the Everyday timeline; `scrubber` is Advanced's (and the classic look's). */
  everydayScrubber: boolean;
};
/** The layouts that keep their own captions; the List view follows the layout it belongs to. */
export type LibraryCaptionLayout = 'timeline' | 'browse' | 'work';

/** What a page lets the View menu change; without it the menu is the Information panel switch alone. */
export type LibraryViewMenuOptions = {
  /** The layout whose captions the switches set. */
  layout: LibraryCaptionLayout;
  /** Browse or Work drawn as a grid: "Crop photos to fit" and "Group by" apply. */
  grid: boolean;
  /** The Timeline's year scrubber is offered. */
  scrubber: boolean;
  /** The page collapses stacks, so it can show every photo instead. */
  stacks: boolean;
  /** The Library root: "Also show". */
  libraryRoot: boolean;
  /**
   * Rating, Favorite heart and "Video length and badges" can be switched off here. Work always keeps
   * them on its photos (owner, 2026-11-10), so its menu does not offer the three switches.
   */
  marks: boolean;
  /** Frameleaf 2.0's menu: Quick Filters are in Filter, and the memories row is only in Everyday. */
  look2?: 'everyday' | 'advanced';
  /** The page is led by one of its photos, so its size is offered. */
  cover?: boolean;
};

export const DEFAULT_LIBRARY_VIEW: LibraryViewOptions = Object.freeze({
  scrubber: true,
  crop: true,
  groupBy: 'none',
  stacksTogether: true,
  partnerPhotos: true,
  archived: false,
  ratings: true,
  favorites: true,
  badges: true,
  timelineTime: true,
  timelineNames: false,
  browseTime: false,
  browseNames: false,
  workTime: true,
  workNames: false,
  quickFilters: true,
  quickFilterButtons: ['favorites', 'topRated', 'videos', 'ask'],
  highlights: true,
  cover: LibraryCover.Full,
  starCards: false,
  everydayScrubber: false,
});

/**
 * What 2.0 leaves off a photo until it is asked for (FL-2482). The classic look starts with most of these on
 * and keeps them with the account, so 2.0 keeps its own on this device and never changes the classic ones.
 */
export const LOOK2_VIEW = Object.freeze({
  ratings: false,
  badges: false,
  timelineTime: false,
  workTime: false,
  starCards: false,
  everydayScrubber: false,
} satisfies Partial<LibraryViewOptions>);
export type Look2View = { [K in keyof typeof LOOK2_VIEW]: boolean };

/** The stored choices over the defaults; an unknown grouping (a newer client's) reads as none. */
export const libraryViewFrom = (stored?: Partial<LibraryViewResponse | LibraryViewOptions>): LibraryViewOptions => ({
  ...DEFAULT_LIBRARY_VIEW,
  ...stored,
  highlights: stored?.highlights ?? DEFAULT_LIBRARY_VIEW.highlights,
  cover: stored?.cover ?? DEFAULT_LIBRARY_VIEW.cover,
  groupBy: (LIBRARY_GROUPS as readonly string[]).includes(stored?.groupBy ?? '')
    ? (stored!.groupBy as LibraryGroupBy)
    : DEFAULT_LIBRARY_VIEW.groupBy,
});

export const captionsFor = (view: LibraryViewOptions, layout: LibraryCaptionLayout) => ({
  time: view[`${layout}Time`],
  names: view[`${layout}Names`],
});

export const captionPatch = (
  layout: LibraryCaptionLayout,
  patch: { time?: boolean; names?: boolean },
): Partial<LibraryViewOptions> => ({
  ...(patch.time !== undefined && { [`${layout}Time`]: patch.time }),
  ...(patch.names !== undefined && { [`${layout}Names`]: patch.names }),
});

/** Small / Medium / Large set the same value the Thumbnail size slider does (stops on its scale). */
export const VIEW_SIZES = [
  { id: 'small', size: 140 },
  { id: 'medium', size: 200 },
  { id: 'large', size: 260 },
] as const;

export const nearestViewSize = (size: number) =>
  VIEW_SIZES.toSorted((a, b) => Math.abs(a.size - size) - Math.abs(b.size - size))[0].id;

/**
 * What the page asks the timeline for, with the menu's "Stacks" and "Also show" applied. Each uses
 * what the timeline queries already take:
 * - a page that collapses stacks (`withStacked`) shows every photo when stacks are not kept together;
 * - the Library root leaves out partner copies (`withPartners: false`), and names no visibility to
 *   add archived items: the server's default is the timeline and the archive, never Locked.
 */
export const viewTimelineOptions = <T extends TimelineManagerOptions>(
  options: T,
  view: LibraryViewOptions,
  libraryRoot: boolean,
): T => {
  const next = { ...options };
  if (!view.stacksTogether) {
    delete next.withStacked;
  }
  if (libraryRoot) {
    if (!view.partnerPhotos) {
      next.withPartners = false;
    }
    if (view.archived && next.visibility === AssetVisibility.Timeline) {
      delete next.visibility;
    }
  }
  return next;
};

/**
 * "Group by" for Browse and Work: the timeline grouping that draws its sections, or `null` for one
 * bare grid. Sections follow the date the photos are sorted by, so an order with no dates (file
 * name, rating, Best first) has none; neither has the List view.
 */
export const sectionGrouping = (
  view: LibraryViewOptions,
  { layout, ordered }: { layout: 'timeline' | 'browse' | 'work' | 'list'; ordered: boolean },
): Exclude<TimelineGrouping, 'all'> | null => {
  if ((layout !== 'browse' && layout !== 'work') || ordered || view.groupBy === 'none') {
    return null;
  }
  return `${view.groupBy}s`;
};

/**
 * What the tiles hide, as a space-separated list for one data attribute (`[data-view-hide~=…]`).
 * Work hides nothing: it is where photos are rated and sorted through, so their rating, heart, video
 * length and badges always show there (owner, 2026-11-10).
 */
export const hiddenParts = (view: LibraryViewOptions, layout: LibraryCaptionLayout) =>
  layout === 'work'
    ? ''
    : [!view.ratings && 'ratings', !view.favorites && 'favorites', !view.badges && 'badges'].filter(Boolean).join(' ');
