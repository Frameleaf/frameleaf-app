import {
  AssetTypeEnum,
  AssetVisibility,
  ColorTolerance,
  SearchDescriptionStatus,
  SearchSensitivity,
  type ColorFilter,
} from '@frameleaf/sdk';
import type { MessageFormatter, Translations } from 'svelte-i18n';
import { activeFilterFields, ENRICHMENT_FIELD, type DiscoveryQuery } from '$lib/components/discovery/query';
import { formatDate } from '$lib/frameleaf/date-format';
import { COLOR_PRESETS, isHexColor, VISIBILITY_LABEL_KEYS } from '$lib/frameleaf/library-filters';
import { mediaKindInfo } from '$lib/frameleaf/media-kinds';
import { albumCountAtLeast, albumCountText, ENRICHMENT_OPTIONS, isOnly } from '$lib/frameleaf/search-filters';
import { getByteUnitString } from '$lib/utils/byte-units';

/**
 * The words on a search's chips and an automation's conditions. Kept out of `search-filters` because the
 * library and album pages load that file up front and draw none of these (FL-2119).
 */

/** Translated field names for the chip row, keyed by `SearchFilter` field. */
const FIELD_LABEL_KEYS: Record<string, Translations> = {
  personIds: 'people',
  petIds: 'frameleaf_pets_title',
  personCategoryIds: 'frameleaf_person_categories_in',
  tagIds: 'tags',
  albumIds: 'albums',
  landmarkIds: 'frameleaf_landmarks_title',
  namedPlaceIds: 'frameleaf_named_places_yours',
  type: 'media_type',
  mediaKinds: 'frameleaf_media_kinds_filter',
  takenAt: 'frameleaf_search_field_taken_at',
  localDateTime: 'frameleaf_search_field_taken_at',
  takenDecade: 'frameleaf_date_precision_decade',
  createdAt: 'frameleaf_search_field_created_at',
  updatedAt: 'frameleaf_search_field_updated_at',
  trashedAt: 'frameleaf_search_field_trashed_at',
  city: 'city',
  state: 'state',
  country: 'country',
  community: 'frameleaf_search2_community',
  make: 'camera_brand',
  model: 'camera_model',
  lensModel: 'lens_model',
  rating: 'rating',
  originalFileName: 'file_name_text',
  description: 'description',
  ocr: 'ocr',
  originalPath: 'full_path_or_folder',
  visibility: 'visibility',
  isFavorite: 'favorites',
  isMotion: 'motion',
  isOffline: 'offline',
  isEncoded: 'frameleaf_search_field_encoded',
  hasPeople: 'people',
  hasAlbums: 'albums',
  albumCount: 'albums',
  hasTags: 'tags',
  fileSizeInBytes: 'file_size',
  width: 'width',
  height: 'height',
  aspectRatio: 'frameleaf_filter_aspect_ratio',
  durationMs: 'duration',
  technicalScore: 'frameleaf_search_field_technical_score',
  checksum: 'checksum',
  libraryId: 'library',
  color: 'color',
  hasTransparency: 'frameleaf_filter_transparency',
  source: 'frameleaf_sources_title',
  text: 'frameleaf_search_mode_all_text',
  albumSubtreeIds: 'frameleaf_filter_nested_albums',
  descriptionStatus: 'description',
  sensitivity: 'frameleaf_search_sensitivity_review',
  [ENRICHMENT_FIELD]: 'image_enrichment',
};

const BOOLEAN_LABEL_KEYS: Record<string, [Translations, Translations]> = {
  isFavorite: ['frameleaf_search_not_favorites', 'favorites'],
  hasPeople: ['frameleaf_search_no_people', 'frameleaf_search_with_people'],
  hasAlbums: ['not_in_any_album', 'frameleaf_search_in_an_album'],
  hasTags: ['untagged', 'frameleaf_search_tagged'],
  isMotion: ['frameleaf_search_not_motion', 'motion'],
  isOffline: ['frameleaf_search_online', 'offline'],
  isEncoded: ['frameleaf_search_not_encoded', 'frameleaf_search_field_encoded'],
};

/** FL-2119: a measured field reads as a sentence, "Height is less than 400 px", never with a date's words. */
const MEASURED_FIELDS = new Set([
  'width',
  'height',
  'aspectRatio',
  'durationMs',
  'technicalScore',
  'fileSizeInBytes',
  'rating',
  'albumCount',
]);
const MEASURE_KEYS: Record<string, Translations> = {
  eq: 'frameleaf_search_measure_is',
  ne: 'frameleaf_search_measure_is_not',
  lt: 'frameleaf_search_measure_less',
  lte: 'frameleaf_search_measure_at_most',
  gt: 'frameleaf_search_measure_more',
  gte: 'frameleaf_search_measure_at_least',
};

const measureLabel = (field: string, value: number, locale?: string): string => {
  const unit = (amount: number, name: 'second' | 'minute') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: name, maximumFractionDigits: 3 }).format(amount);
  switch (field) {
    case 'width':
    case 'height': {
      return `${new Intl.NumberFormat(locale).format(value)} px`;
    }
    case 'fileSizeInBytes': {
      return getByteUnitString(value, locale);
    }
    case 'durationMs': {
      // minutes only when a tenth of a minute says it exactly
      return value >= 60_000 && value % 6000 === 0 ? unit(value / 60_000, 'minute') : unit(value / 1000, 'second');
    }
    default: {
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
    }
  }
};

const rgbOf = (hex: string) => [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));

/**
 * FL-2295: the colour a chip names: the swatch it is, or the nearest of the picker's named swatches for
 * any other hex (an Explore colour card, a colour picked freely), since the search itself matches loosely.
 */
const nearestColorName = (hex: string) => {
  const [r, g, b] = rgbOf(hex.toLowerCase());
  let best: { id: string; distance: number } | undefined;
  for (const preset of COLOR_PRESETS) {
    const [pr, pg, pb] = rgbOf(preset.hex);
    const distance = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
    if (!best || distance < best.distance) {
      best = { id: preset.id, distance };
    }
  }
  return best?.id ?? 'other';
};

/** "Color: Green · loose", in the picker's own words for the swatch and how close it must be. */
const colorChipLabel = ($t: MessageFormatter, label: string, color: ColorFilter) =>
  `${label}: ${$t('frameleaf_boards_colour_pill', {
    values: {
      name: nearestColorName(color.hex),
      hex: color.hex.toUpperCase(),
      closeness: color.tolerance ?? ColorTolerance.Normal,
    },
  })}`;

export interface FilterChipDescriptor {
  field: string;
  label: string;
  /** Person ids to show as avatars ahead of the label; empty for every other field. */
  personIds: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const DATE_FIELDS = new Set(['takenAt', 'localDateTime', 'createdAt', 'updatedAt', 'trashedAt']);
const SET_FIELDS = new Set([
  'personIds',
  'personCategoryIds',
  'petIds',
  'tagIds',
  'albumIds',
  'landmarkIds',
  'namedPlaceIds',
  'albumSubtreeIds',
]);

const formatDay = (value: unknown, locale: string) => {
  const day = typeof value === 'string' ? value : '';
  const time = Date.parse(day.length === 10 ? `${day}T00:00:00.000Z` : day);
  return Number.isFinite(time)
    ? formatDate(time, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }, locale)
    : String(value);
};

/** FL-2484: the states of a description and of the sensitivity review, by field and value. */
export const STATUS_LABEL_KEYS: Readonly<Record<string, Translations>> = {
  [`descriptionStatus:${SearchDescriptionStatus.Generated}`]: 'frameleaf_search2_description_generated',
  [`descriptionStatus:${SearchDescriptionStatus.Written}`]: 'frameleaf_search2_description_written',
  [`descriptionStatus:${SearchDescriptionStatus.Missing}`]: 'frameleaf_search_status_no_description',
  [`descriptionStatus:${SearchDescriptionStatus.Failed}`]: 'frameleaf_search_status_generation_failed',
  [`sensitivity:${SearchSensitivity.Reviewed}`]: 'frameleaf_search_status_reviewed',
  [`sensitivity:${SearchSensitivity.NeedsReview}`]: 'frameleaf_search_status_needs_review',
  [`sensitivity:${SearchSensitivity.Overridden}`]: 'frameleaf_search_status_overridden',
  [`sensitivity:${SearchSensitivity.Flagged}`]: 'frameleaf_search_status_flagged',
  [`sensitivity:${SearchSensitivity.Failed}`]: 'frameleaf_search_status_check_failed',
  [`sensitivity:${SearchSensitivity.NotChecked}`]: 'frameleaf_search_status_not_checked',
};

export interface ChipLabelOptions {
  /** Resolves an id to a display name (a person, a pet, a tag, an album). Falls back to the id. */
  nameFor?: (field: string, id: string) => string | undefined;
  locale?: string;
}

/** One value of a field as a chip says it. */
export const chipValueLabel = (
  $t: MessageFormatter,
  field: string,
  value: unknown,
  options: ChipLabelOptions,
): string => {
  if (value === null && field !== 'rating') {
    return $t('frameleaf_search_not_set');
  }
  if (SET_FIELDS.has(field) && typeof value === 'string') {
    return options.nameFor?.(field, value) ?? value;
  }
  switch (field) {
    case 'type': {
      if (value === AssetTypeEnum.Image) {
        return $t('image');
      }
      if (value === AssetTypeEnum.Video) {
        return $t('video');
      }
      break;
    }
    case 'visibility': {
      if (value === AssetVisibility.Archive) {
        return $t('archive');
      }
      if (value === AssetVisibility.Timeline) {
        return $t('frameleaf_search_in_timeline');
      }
      const visibilityKey =
        typeof value === 'string' && Object.hasOwn(VISIBILITY_LABEL_KEYS, value)
          ? VISIBILITY_LABEL_KEYS[value]
          : undefined;
      if (visibilityKey) {
        return $t(visibilityKey);
      }
      break;
    }
    case 'rating': {
      return value === null ? $t('frameleaf_search_unrated') : String(value);
    }
    case 'takenDecade': {
      return $t('frameleaf_date_decade_option', { values: { decade: String(value) } });
    }
    case 'descriptionStatus':
    case 'sensitivity': {
      const key = STATUS_LABEL_KEYS[`${field}:${String(value)}`];
      if (key) {
        return $t(key);
      }
      break;
    }
    case 'mediaKinds': {
      const kind = typeof value === 'string' ? mediaKindInfo(value) : undefined;
      if (kind) {
        return $t(kind.labelKey);
      }
      break;
    }
  }
  if (field === ENRICHMENT_FIELD) {
    const option = ENRICHMENT_OPTIONS.find((item) => item.value === value);
    return option ? $t(option.labelKey) : String(value);
  }
  if (DATE_FIELDS.has(field)) {
    return formatDay(value, options.locale ?? 'en');
  }
  return String(value);
};

const operatorLabel = ($t: MessageFormatter, field: string, operator: string, formatted: string): string => {
  switch (operator) {
    case 'eq':
    case 'any':
    case 'all':
    case 'in': {
      return formatted;
    }
    case 'none': {
      return $t('frameleaf_search_op_without', { values: { value: formatted } });
    }
    // FL-2282: `notLike` (a "-word") leaves out the text it names; its chip must not read as a search for it
    case 'ne':
    case 'notIn':
    case 'notLike': {
      return $t('frameleaf_search_op_not', { values: { value: formatted } });
    }
    case 'gte': {
      return field === 'rating'
        ? $t('frameleaf_search_op_at_least', { values: { value: formatted } })
        : $t('frameleaf_search_op_from', { values: { value: formatted } });
    }
    case 'gt': {
      return $t('frameleaf_search_op_after', { values: { value: formatted } });
    }
    case 'lte': {
      return $t('frameleaf_search_op_through', { values: { value: formatted } });
    }
    case 'lt': {
      return $t('frameleaf_search_op_before', { values: { value: formatted } });
    }
    case 'startsWith': {
      return $t('frameleaf_search_op_starts_with', { values: { value: formatted } });
    }
    case 'endsWith': {
      return $t('frameleaf_search_op_ends_with', { values: { value: formatted } });
    }
    default: {
      return formatted.replaceAll(/^%|%$/g, '');
    }
  }
};

/**
 * One chip per active field, in the order `activeFilterFields` reports. A boolean field reads
 * as its plain-language state ("Untagged") rather than "Has tags: false", matching the
 * prototype; every other field reads "Field: value".
 */
export const describeFilterChips = (
  $t: MessageFormatter,
  query: DiscoveryQuery,
  options: ChipLabelOptions = {},
  fields: string[] = activeFilterFields(query),
): FilterChipDescriptor[] =>
  fields.map((field) => {
    const labelKey = FIELD_LABEL_KEYS[field];
    const label = labelKey ? $t(labelKey) : field;

    if (field === ENRICHMENT_FIELD) {
      return {
        field,
        personIds: [],
        label: `${label}: ${chipValueLabel($t, field, query.imageEnrichment, options)}`,
      };
    }

    const condition = (query.filter as Record<string, unknown>)[field];

    if (field === 'or') {
      return {
        field,
        personIds: [],
        label: $t('frameleaf_search_any_of_groups', {
          values: { count: Array.isArray(condition) ? condition.length : 0 },
        }),
      };
    }

    if (!isRecord(condition)) {
      return { field, personIds: [], label: `${label}: ${$t('frameleaf_search_invalid_filter')}` };
    }

    if (field === 'color' && typeof condition.hex === 'string' && isHexColor(condition.hex)) {
      return { field, personIds: [], label: colorChipLabel($t, label, condition as ColorFilter) };
    }

    const booleanLabels = BOOLEAN_LABEL_KEYS[field];
    if (booleanLabels && isOnly(condition, 'eq') && typeof condition.eq === 'boolean') {
      const [whenFalse, whenTrue] = booleanLabels;
      return { field, personIds: [], label: $t(condition.eq ? whenTrue : whenFalse) };
    }

    const albumsAtLeast = field === 'albumCount' ? albumCountAtLeast(condition) : null;
    if (albumsAtLeast !== null) {
      const text = albumCountText(albumsAtLeast);
      return { field, personIds: [], label: $t(text.key, { values: text.values }) };
    }

    // FL-2119: an empty "moved to trash" is a photo that is not in the Trash; a value that is there is in it
    if (field === 'trashedAt' && condition.eq === null && isOnly(condition, 'eq')) {
      return { field, personIds: [], label: $t('frameleaf_search_not_in_trash') };
    }
    if (field === 'trashedAt' && condition.ne === null && isOnly(condition, 'ne')) {
      return { field, personIds: [], label: $t('asset_skipped_in_trash') };
    }

    // "Rating: 4 or more" is how a rating has always read; only the bounds it had no words for are a sentence
    const plainRating =
      field === 'rating' && Object.keys(condition).every((operator) => ['eq', 'ne', 'gte'].includes(operator));
    if (
      MEASURED_FIELDS.has(field) &&
      !plainRating &&
      Object.entries(condition).every(
        ([operator, value]) => Object.keys(MEASURE_KEYS).includes(operator) && typeof value === 'number',
      )
    ) {
      const sentences = Object.entries(condition).map(([operator, value]) =>
        $t(MEASURE_KEYS[operator], {
          values: { field: label, value: measureLabel(field, value as number, options.locale) },
        }),
      );
      return { field, personIds: [], label: sentences.join('; ') };
    }

    const parts = Object.entries(condition).map(([operator, value]) => {
      if (operator === 'ne' && value === null) {
        return $t('frameleaf_search_has_value');
      }
      const format = (item: unknown) => chipValueLabel($t, field, item, options);
      const joiner = operator === 'all' ? $t('frameleaf_search_join_and') : $t('frameleaf_search_join_or');
      const formatted = Array.isArray(value) ? value.map((item) => format(item)).join(joiner) : format(value);
      return operatorLabel($t, field, operator, formatted);
    });

    return {
      field,
      personIds:
        field === 'personIds'
          ? Object.values(condition)
              .flat()
              .filter((id): id is string => typeof id === 'string')
          : [],
      label: `${label}: ${parts.join('; ')}`,
    };
  });
