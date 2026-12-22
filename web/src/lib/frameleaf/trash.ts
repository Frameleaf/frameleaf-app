import {
  AssetTypeEnum,
  TrashBookmarkFilter,
  type TrashItemResponseDto,
  type TrashReviewResponseDto,
  type TrashSummaryResponseDto,
} from '@frameleaf/sdk';
import type { MessageFormatter, Translations } from 'svelte-i18n';
import { isFontName } from '$lib/frameleaf/boards-fonts';
import { isDesignFileName, isRawFileName } from '$lib/frameleaf/raw-file-names';
import { filmstripPlaceholder } from '$lib/frameleaf/viewer-filmstrip';
import type { TimelineAsset } from '$lib/managers/timeline-manager/types';

/**
 * The Trash page and the large-file review (FL-47), ported from the design template's
 * `TrashManager.jsx`, `trash-data.mjs` and the large-files part of `UtilitiesManager.jsx`.
 *
 * The template kept a sample trash in localStorage and checked its own snapshot before applying.
 * Production asks the server for both: `reviewTrash` resolves the set an action would change and
 * returns a token that fingerprints it, and `applyTrashReview` changes exactly that set or refuses
 * with 409. Nothing here decides what is in the trash; these helpers only shape what the page shows.
 */

/** Items fetched per page. */
export const TRASH_PAGE_SIZE = 200;
/** The largest page the server serves; "select all" loads the rest of the trash in these. */
export const TRASH_MAX_PAGE_SIZE = 1000;
/** Upper bound on one selection, matching the server's limit for one reviewed change. */
export const TRASH_SELECTION_LIMIT = 50_000;

/**
 * `soon`: only what is removed for good in the next week (FL-519). `links`: only saved links (FL-2026). FL-2236: every
 * kind of item the Trash holds has a filter, so fonts and other files are never in "Everything" alone.
 */
export type TrashMediaFilter = 'all' | 'soon' | 'image' | 'video' | 'audio' | 'other' | 'links';

/** "Going in the next 7 days": the window the Show filter narrows to, and the days marked on an item. */
export const TRASH_SOON_DAYS = 7;

/** The server's going-within filter for the Show select. */
export const trashGoingWithin = (media: TrashMediaFilter) => (media === 'soon' ? TRASH_SOON_DAYS : undefined);

/**
 * FL-519: how long an item has before it is removed for good, `keepDays` after it was trashed:
 * the days between today and the day it goes (0 = goes tonight), and that day. Counted on the local
 * calendar, as the page's dates are: deleted today with 30 days to go is 30 days left (FL-2128). Null when
 * the date is unknown.
 */
export const trashTimeLeft = (
  trashedAt: string | null | undefined,
  keepDays: number,
  now = Date.now(),
): { daysLeft: number; removedOn: Date } | null => {
  const at = trashedAt ? Date.parse(trashedAt) : NaN;
  if (!Number.isFinite(at)) {
    return null;
  }
  const removedOn = new Date(at + keepDays * 86_400_000);
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  // rounded, because a day the clocks change on is 23 or 25 hours
  const days = Math.round((midnight(removedOn) - midnight(new Date(now))) / 86_400_000);
  return { daysLeft: Math.max(0, days), removedOn };
};

/**
 * What an item in the Trash is, as the message that says it (FL-2128). The server keeps fonts, design
 * files and RAW as images, so its type alone called them all "Photo".
 */
export const trashKind = ({
  type,
  originalFileName: name,
}: Pick<TrashItemResponseDto, 'type' | 'originalFileName'>): { key: Translations; values?: { format: string } } => {
  if (type === AssetTypeEnum.Video) {
    return { key: 'frameleaf_trash_kind_video' };
  }
  if (type === AssetTypeEnum.Audio) {
    return { key: 'frameleaf_trash_media_audio' };
  }
  if (isFontName(name)) {
    return { key: 'frameleaf_boards_font' };
  }
  if (isRawFileName(name) || isDesignFileName(name)) {
    return { key: 'frameleaf_trash_kind_file', values: { format: name.split('.').pop()!.toUpperCase() } };
  }
  if (type === AssetTypeEnum.Other) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : '';
    return ext ? { key: 'frameleaf_trash_kind_file', values: { format: ext } } : { key: 'other' };
  }
  return { key: 'frameleaf_trash_kind_photo' };
};

/** The server's type filter for the Media select. */
export const trashTypeFilter = (media: TrashMediaFilter): AssetTypeEnum | undefined => {
  if (media === 'image') {
    return AssetTypeEnum.Image;
  }
  if (media === 'video') {
    return AssetTypeEnum.Video;
  }
  if (media === 'audio') {
    return AssetTypeEnum.Audio;
  }
  if (media === 'other') {
    return AssetTypeEnum.Other;
  }
  return undefined;
};

/** FL-2026: the page shows saved links, so it asks for them beside everything else, or alone. */
export const trashBookmarkFilter = (media: TrashMediaFilter): TrashBookmarkFilter | undefined => {
  if (media === 'links') {
    return TrashBookmarkFilter.Only;
  }
  return trashTypeFilter(media) ? undefined : TrashBookmarkFilter.Include;
};

/** A chosen set as the server takes it: photos, videos and files by asset id, saved links by theirs. */
export type TrashTargets = { ids: string[]; bookmarkIds: string[] };
export const trashTargets = (rows: readonly Pick<TrashItemResponseDto, 'id' | 'bookmark'>[]): TrashTargets => ({
  ids: rows.filter((row) => !row.bookmark).map((row) => row.id),
  bookmarkIds: rows.filter((row) => row.bookmark).map((row) => row.id),
});

/** The phrase that unlocks permanent deletion: `DELETE 12`, as in the template. */
export const deleteConfirmationPhrase = (count: number) => `DELETE ${count}`;

export const matchesDeleteConfirmation = (review: Pick<TrashReviewResponseDto, 'count'>, typed: string) =>
  typed.trim() === deleteConfirmationPhrase(review.count);

/**
 * Whole days since an item was trashed, or null when the date is missing, unreadable or in the
 * future (a clock difference is not "-1 days ago").
 */
export const trashAgeDays = (trashedAt: string | null | undefined, now = Date.now()): number | null => {
  if (!trashedAt) {
    return null;
  }
  const at = Date.parse(trashedAt);
  if (!Number.isFinite(at) || at > now) {
    return null;
  }
  return Math.floor((now - at) / 86_400_000);
};

/**
 * What the Trash holds, as its header says it: "6 items are in your Trash", "2 saved links are in your Trash" or "8 files
 * and 2 saved links are in your Trash"; null when it is empty. FL-2236: the Trash holds fonts, design files and audio
 * beside photos and videos, in both workspaces, so they are counted as items and files, never as "photos and videos".
 * Library care's Nothing lost says it the same way, from the same summary, so the two always agree.
 */
export const trashContentsTitle = (
  $t: MessageFormatter,
  summary: Pick<TrashSummaryResponseDto, 'count' | 'bookmarks'>,
): string | null => {
  const links = summary.bookmarks?.count ?? 0;
  const files = summary.count;
  if (files + links === 0) {
    return null;
  }
  if (links === 0) {
    return $t('frameleaf_trash_hero_title', { values: { count: files } });
  }
  if (files === 0) {
    return $t('frameleaf_trash_hero_title_links', { values: { count: links } });
  }
  const media = $t('frameleaf_trash_count_media', { values: { count: files } });
  const saved = $t('frameleaf_trash_count_links', { values: { count: links } });
  return $t('frameleaf_trash_hero_title_both', {
    values: { items: $t('frameleaf_trash_count_both', { values: { media, links: saved } }) },
  });
};

/** The age label's i18n key and values. */
export const trashAgeLabel = (
  trashedAt: string | null | undefined,
  now = Date.now(),
): { key: Translations; values: Record<string, number> } => {
  const days = trashAgeDays(trashedAt, now);
  if (days === null) {
    return { key: 'frameleaf_trash_age_unknown', values: {} };
  }
  if (days === 0) {
    return { key: 'frameleaf_trash_age_today', values: {} };
  }
  return { key: 'frameleaf_trash_age_days', values: { count: days } };
};

/** Ids still on the page, in the order chosen. A reload keeps a selection only for items it still shows. */
export const pruneSelection = (selected: readonly string[], rows: readonly Pick<TrashItemResponseDto, 'id'>[]) => {
  const present = new Set(rows.map((row) => row.id));
  return selected.filter((id) => present.has(id));
};

/** Toggle one id in a selection. */
export const toggleSelection = (selected: readonly string[], id: string) =>
  selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id];

/** Every row is chosen; false for an empty list, so the select-all box starts unticked. */
export const allSelected = (selected: readonly string[], rows: readonly Pick<TrashItemResponseDto, 'id'>[]) => {
  if (rows.length === 0) {
    return false;
  }
  const chosen = new Set(selected);
  return rows.every((row) => chosen.has(row.id));
};

/** Drop rows the server says have left the trash, without waiting for the reload. */
export const withoutIds = <T extends { id: string }>(rows: readonly T[], ids: readonly string[]) => {
  if (ids.length === 0) {
    return [...rows];
  }
  const gone = new Set(ids);
  return rows.filter((row) => !gone.has(row.id));
};

/**
 * The page's next state after a page arrives: the first page replaces the list, later pages append
 * (skipping anything already shown, in case the trash shifted between pages).
 */
export const mergeTrashPage = (
  rows: readonly TrashItemResponseDto[],
  page: readonly TrashItemResponseDto[],
  replace: boolean,
) => {
  const current = replace ? [] : rows;
  const seen = new Set(current.map((row) => row.id));
  return [
    ...current,
    ...page.filter((row) => {
      if (seen.has(row.id)) {
        return false;
      }
      seen.add(row.id);
      return true;
    }),
  ];
};

/** "And 4 more" after the listed names, or null when every name is listed. */
export const remainingNames = (review: Pick<TrashReviewResponseDto, 'count' | 'names'>) => {
  const remaining = review.count - review.names.length;
  return remaining > 0 ? remaining : null;
};

/** An error's HTTP status, when the SDK attached one. */
export const errorStatus = (error: unknown): number | undefined => {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status: unknown }).status;
    return typeof status === 'number' ? status : undefined;
  }
  return undefined;
};

/** A 409 from apply: the set changed after the review, so the page asks for a fresh one. */
export const isStaleReview = (error: unknown) => errorStatus(error) === 409;

/** A trash row as a filmstrip thumbnail for the trash viewer (audit V-17). */
export const trashFilmstripAsset = (item: TrashItemResponseDto, ownerId: string): TimelineAsset =>
  filmstripPlaceholder({
    id: item.id,
    ownerId,
    isVideo: item.type === AssetTypeEnum.Video,
    isLocked: item.isLocked,
    isTrashed: true,
    originalFileName: item.originalFileName,
    fileSizeInByte: item.fileSizeInByte,
    at: item.trashedAt,
  });
