import { ImageEnrichmentFilter } from '@frameleaf/sdk';
import type { Translations } from 'svelte-i18n';
import type { DiscoveryQuery } from '$lib/components/discovery/query';

/**
 * Filter-panel control state for the Frameleaf search dialog (FL-49).
 *
 * A direct port of `design/frameleaf/template/src/filter-state.mjs`, which the workstream
 * table names as the specification. Its whole point is that the panel's simple controls — a
 * select, a date input, a set of checkboxes — are a *lossy* view of a `SearchFilter`
 * condition, and editing one must never silently discard a condition the control cannot
 * express. So every reader returns {@link CUSTOM_CONDITION} when the stored condition is
 * richer than the control, the panel then shows "custom condition (see chip)" and leaves
 * the value alone, and the chip stays the way to remove it.
 *
 * Every field named here exists on the server's `SearchFilter` (see `SearchFilterBranch` in
 * the generated client) except `imageEnrichment`, which is a DTO-level enum and is handled
 * by its own helpers at the bottom of this file. Nothing is invented: the prototype's
 * `descriptionStatus`/`sensitiveStatus` have no production column and their intent is served
 * by `ImageEnrichmentFilter`.
 */

export const CUSTOM_CONDITION = '__custom_condition__';

export type SetGroup = 'any' | 'all' | 'none';
export const SET_GROUPS: readonly SetGroup[] = ['any', 'all', 'none'];
export const SET_GROUP_LABEL_KEYS: Record<SetGroup, Translations> = {
  any: 'frameleaf_search_match_any',
  all: 'frameleaf_search_match_all',
  none: 'frameleaf_search_match_none',
};

/** An id-set condition (`personIds`, `petIds`, `tagIds`, `albumIds`, `landmarkIds`). */
export type SetCondition = Partial<Record<SetGroup, string[]>> | null;
type Condition = Record<string, unknown> | null | undefined;

const isSetGroup = (value: string): value is SetGroup => (SET_GROUPS as readonly string[]).includes(value);

/** Editing one group never changes the other groups in the same condition. */
export const updateSetGroup = (condition: SetCondition, group: string, values: string[]): SetCondition => {
  if (!isSetGroup(group)) {
    return condition ?? null;
  }
  const next: Record<string, string[]> = { ...condition } as Record<string, string[]>;
  if (values.length > 0) {
    next[group] = [...new Set(values)];
  } else {
    delete next[group];
  }
  return Object.keys(next).length > 0 ? (next as SetCondition) : null;
};

/** Move a group's values into another group, merging rather than replacing. */
export const moveSetGroup = (condition: SetCondition, from: string, to: string): SetCondition => {
  if (from === to || !isSetGroup(from) || !isSetGroup(to)) {
    return condition ?? null;
  }
  const values = condition?.[from] ?? [];
  const next: Record<string, string[]> = { ...condition } as Record<string, string[]>;
  delete next[from];
  if (values.length > 0) {
    next[to] = [...new Set([...(next[to] ?? []), ...values])];
  }
  return Object.keys(next).length > 0 ? (next as SetCondition) : null;
};

const isEmpty = (condition: Condition) => !condition || Object.keys(condition).length === 0;

export const isOnly = (condition: Condition, operator: string) =>
  !!condition && Object.keys(condition).length === 1 && Object.hasOwn(condition, operator);

/**
 * The value for a control that can only express `{ eq: <accepted value> }`. Anything else —
 * `ne`, `in`, a value the control does not offer — reads as {@link CUSTOM_CONDITION}.
 */
export const equalityControlValue = (
  condition: Condition,
  accepts: (value: unknown) => boolean = (value) => typeof value === 'string' && value.length > 0,
): string => {
  if (isEmpty(condition)) {
    return '';
  }
  return isOnly(condition, 'eq') && accepts((condition as Record<string, unknown>).eq)
    ? String((condition as Record<string, unknown>).eq)
    : CUSTOM_CONDITION;
};

/* -------------------------------------------------------------------------- */
/* Rating                                                                      */
/* -------------------------------------------------------------------------- */

export const ratingControlValue = (condition: Condition): string => {
  if (isEmpty(condition)) {
    return '';
  }
  const value = condition as Record<string, unknown>;
  if (isOnly(condition, 'eq')) {
    if (value.eq === null) {
      return 'null';
    }
    if (Number.isSafeInteger(value.eq) && (value.eq as number) >= -1 && (value.eq as number) <= 5) {
      return String(value.eq);
    }
  }
  if (
    isOnly(condition, 'gte') &&
    Number.isSafeInteger(value.gte) &&
    (value.gte as number) >= 1 &&
    (value.gte as number) <= 5
  ) {
    return `min${value.gte}`;
  }
  return CUSTOM_CONDITION;
};

/** `undefined` means "the control cannot express this"; the caller leaves the condition alone. */
export const ratingConditionForValue = (value: string): Condition | undefined => {
  if (value === '') {
    return null;
  }
  if (value === 'null') {
    return { eq: null };
  }
  if (/^(?:-1|[0-5])$/.test(value)) {
    return { eq: Number(value) };
  }
  if (/^min[1-5]$/.test(value)) {
    return { gte: Number(value.slice(3)) };
  }
  return undefined;
};

/* -------------------------------------------------------------------------- */
/* Capture date                                                                */
/* -------------------------------------------------------------------------- */

const calendarDay = (value: unknown): string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value)) {
    return '';
  }
  const day = value.slice(0, 10);
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day ? day : '';
};

export const captureDateControlValue = (condition: Condition, operator: 'gte' | 'lte'): string => {
  const value = (condition ?? {}) as Record<string, unknown>;
  if (value[operator] !== undefined) {
    return calendarDay(value[operator]);
  }
  if (operator !== 'lte' || typeof value.lt !== 'string') {
    return '';
  }
  const day = calendarDay(value.lt);
  if (!day) {
    return '';
  }
  // An exclusive upper bound is a UTC midnight; subtracting one millisecond also keeps a
  // custom intraday end on its actual calendar day.
  const boundary = new Date(value.lt.length === 10 ? `${day}T00:00:00.000Z` : value.lt);
  if (!Number.isFinite(boundary.getTime())) {
    return '';
  }
  return new Date(boundary.getTime() - 1).toISOString().slice(0, 10);
};

export const updateCaptureDate = (condition: Condition, operator: 'gte' | 'lte', value: string): Condition => {
  if (!['gte', 'lte'].includes(operator) || (value && calendarDay(value) !== value)) {
    return condition ?? null;
  }
  const next: Record<string, unknown> = { ...condition };
  delete next[operator];
  // An explicit edit replaces only this endpoint, including its strict variant, so changing
  // From retains an existing exclusive upper bound.
  delete next[operator === 'gte' ? 'gt' : 'lt'];
  if (value) {
    next[operator] = value;
  }
  return Object.keys(next).length > 0 ? next : null;
};

export const captureDateHasCustomCondition = (condition: Condition): boolean => {
  const value = (condition ?? {}) as Record<string, unknown>;
  if (value.lt !== undefined && value.lte !== undefined) {
    return true;
  }
  return Object.entries(value).some(([operator, item]) => {
    if (!['gte', 'lte', 'lt'].includes(operator) || !calendarDay(item)) {
      return true;
    }
    if (operator === 'lt') {
      return !/^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.000)?Z)?$/.test(item as string);
    }
    if (operator === 'lte' && (item as string).length > 10) {
      return true;
    }
    // Date-only controls cannot fully represent an intraday timestamp.
    return (item as string).length > 10 && !/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/.test(item as string);
  });
};

/* -------------------------------------------------------------------------- */
/* Boolean quick toggles                                                       */
/* -------------------------------------------------------------------------- */

/**
 * "Not in any album" and "Untagged" set one boolean equality and clear it again. Both map to
 * a real `SearchFilter` field: `hasAlbums: { eq: false }` and `hasTags: { eq: false }`. Any
 * other condition on the field is left to the chip.
 */
export const flagToggleActive = (condition: Condition, value: boolean): boolean =>
  isOnly(condition, 'eq') && (condition as Record<string, unknown>).eq === value;

export const toggleFlagCondition = (condition: Condition, value: boolean): Condition =>
  typeof value === 'boolean' ? (flagToggleActive(condition, value) ? null : { eq: value }) : (condition ?? null);

/* -------------------------------------------------------------------------- */
/* Album count                                                                 */
/* -------------------------------------------------------------------------- */

/** The most the panel's "Album count: at least" field takes, as in the approved mock (FL-976). */
export const MAX_ALBUM_COUNT_CONTROL = 50;

/** The number in an "at least N albums" condition; null for no condition or one the controls cannot show. */
export const albumCountAtLeast = (condition: Condition): number | null => {
  const value = condition?.gte;
  return isOnly(condition, 'gte') && Number.isSafeInteger(value) && (value as number) >= 1 ? (value as number) : null;
};

/** What the number field writes: empty or below one clears the filter, and above the limit stops at it. */
export const albumCountConditionForValue = (value: string): Condition => {
  const next = Math.round(Number(value));
  return value && next >= 1 ? { gte: Math.min(MAX_ALBUM_COUNT_CONTROL, next) } : null;
};

/** The wording every chip uses for "at least N albums". */
export const albumCountText = (least: number): { key: Translations; values?: Record<string, number> } =>
  least === 2
    ? { key: 'frameleaf_search_in_more_than_one_album' }
    : { key: 'frameleaf_search_in_albums_at_least', values: { count: least } };

/* -------------------------------------------------------------------------- */
/* Enrichment                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The enrichment quick filters from `SearchPalette.jsx`, mapped onto the server's real
 * `ImageEnrichmentFilter` enum. The prototype's three chips (description missing,
 * description failed, needs sensitivity review) are the first three here; the rest of the
 * enum is offered in the filter panel so nothing the server supports is unreachable.
 */
export const ENRICHMENT_QUICK_FILTERS: readonly { value: ImageEnrichmentFilter; labelKey: Translations }[] = [
  { value: ImageEnrichmentFilter.MissingImageDescription, labelKey: 'image_enrichment_filter_missing_description' },
  { value: ImageEnrichmentFilter.ImageDescriptionFailed, labelKey: 'image_enrichment_filter_description_failed' },
  { value: ImageEnrichmentFilter.NsfwReview, labelKey: 'image_enrichment_filter_nsfw_review' },
];

export const ENRICHMENT_OPTIONS: readonly { value: ImageEnrichmentFilter; labelKey: Translations }[] = [
  { value: ImageEnrichmentFilter.Nsfw, labelKey: 'image_enrichment_filter_nsfw' },
  { value: ImageEnrichmentFilter.NsfwReview, labelKey: 'image_enrichment_filter_nsfw_review' },
  { value: ImageEnrichmentFilter.NsfwReviewed, labelKey: 'image_enrichment_filter_nsfw_reviewed' },
  { value: ImageEnrichmentFilter.NsfwOverridden, labelKey: 'image_enrichment_filter_nsfw_overridden' },
  { value: ImageEnrichmentFilter.ImageDescriptionFailed, labelKey: 'image_enrichment_filter_description_failed' },
  { value: ImageEnrichmentFilter.NsfwDetectionFailed, labelKey: 'image_enrichment_filter_nsfw_failed' },
  { value: ImageEnrichmentFilter.MissingImageDescription, labelKey: 'image_enrichment_filter_missing_description' },
  { value: ImageEnrichmentFilter.MissingNsfwDetection, labelKey: 'image_enrichment_filter_missing_nsfw' },
];

export const isEnrichmentFilter = (value: unknown): value is ImageEnrichmentFilter =>
  typeof value === 'string' && Object.values(ImageEnrichmentFilter).includes(value as ImageEnrichmentFilter);

/** Set a single field's condition on a query, removing it when the condition is empty. */
export const withFilterCondition = (query: DiscoveryQuery, field: string, condition: Condition): DiscoveryQuery => {
  const result = structuredClone(query);
  const filter = result.filter as Record<string, unknown>;
  if (condition && Object.keys(condition).length > 0) {
    filter[field] = condition;
  } else {
    delete filter[field];
  }
  return result;
};

export { type SearchFilter } from '@frameleaf/sdk';
