import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { Place } from 'src/database.js';
import { HistoryBuilder } from 'src/decorators.js';
import { AlbumResponseSchema } from 'src/dtos/album.dto.js';
import { AssetResponseSchema } from 'src/dtos/asset-response.dto.js';
import { PlaceNamesLocalizedSchema } from 'src/dtos/exif.dto.js';
import { LandmarkSummarySchema } from 'src/dtos/landmark.dto.js';
import {
  AssetOrder,
  AssetOrderSchema,
  AssetTypeSchema,
  AssetVisibilitySchema,
  ImageEnrichmentFilterSchema,
  LibraryViewScopeSchema,
  PhoneModelFileNameSchema,
  SearchOrderField,
  SearchOrderFieldSchema,
} from 'src/enum.js';
import { MIN_APPROXIMATE_YEAR } from 'src/utils/date.js';
import { MEDIA_KINDS } from 'src/utils/media-kinds.js';
import { isoDatetimeToDate, nonEmptyPartial, stringToBool } from 'src/validation.js';

// ============================================================================
// History Metadata & Reusable Schema Builders
// ============================================================================

const ADDED_V3_2 = new HistoryBuilder().added('v3.2.0').getExtensions();

/** Metadata for flat fields deprecated in favor of the structured filter tree. */
const DEPRECATED_FLAT_FIELD = {
  ...new HistoryBuilder().added('v1').stable('v2').deprecated('v3.2.0').getExtensions(),
  deprecated: true,
};

/**
 * FL-58: flat `petIds` twin of `personIds`. Introduced alongside the structured filter as deprecated
 * in favor of `filter.petIds`, so `withShapeExclusivity` rejects mixing it with `filter`.
 */
const FLAT_PET_IDS_FIELD = {
  ...new HistoryBuilder().added('v3.2.0').deprecated('v3.2.0').getExtensions(),
  deprecated: true,
};

const doubleNumber = () => z.number().meta({ format: 'double' });
const nonEmptyList = <T extends z.ZodType>(item: T) => z.array(item).min(1);
const pageSizeField = () => z.int().min(1).max(1000).optional().describe('Number of results to return');

const deprecatedBoolField = (description: string) =>
  z.boolean().optional().describe(description).meta(DEPRECATED_FLAT_FIELD);
const deprecatedDateField = (description: string) =>
  isoDatetimeToDate.optional().describe(description).meta(DEPRECATED_FLAT_FIELD);
const deprecatedNullableStringField = (description: string) =>
  z.string().nullable().optional().describe(description).meta(DEPRECATED_FLAT_FIELD);
const deprecatedStringField = (description: string, trim = false) =>
  (trim ? z.string().trim() : z.string()).optional().describe(description).meta(DEPRECATED_FLAT_FIELD);
const deprecatedUuidListField = (description: string) =>
  z.array(z.uuidv4()).optional().describe(description).meta(DEPRECATED_FLAT_FIELD);

const enumFilterSchema = <T extends z.core.util.EnumLike>(values: z.ZodEnum<T>, id: string) =>
  nonEmptyPartial({
    eq: values,
    ne: values,
    in: nonEmptyList(values),
    notIn: nonEmptyList(values),
  }).meta({ id });

/**
 * Query-string boolean wrapper for `@Query()` endpoints: parses `"true"` / `"false"` strings
 * while preserving the source field's OpenAPI description and history metadata.
 */
const asQueryBoolean = (field: z.ZodType) => stringToBool.optional().meta({ ...z.globalRegistry.get(field) });

// ============================================================================
// Legacy Flat Search Base Schemas
// ============================================================================

const BaseSearchSchema = z.object({
  libraryScope: LibraryViewScopeSchema.optional(),
  imageEnrichment: ImageEnrichmentFilterSchema.optional(),
  suppressedOnly: z.boolean().optional().describe('Return only suppressed content. Requires an elevated session.'),
  libraryId: z.uuidv4().nullish().describe('Library ID to filter by').meta(DEPRECATED_FLAT_FIELD),
  type: AssetTypeSchema.optional().meta(DEPRECATED_FLAT_FIELD),
  isEncoded: deprecatedBoolField('Filter by encoded status'),
  isFavorite: deprecatedBoolField('Filter by favorite status'),
  isMotion: deprecatedBoolField('Filter by motion photo status'),
  isOffline: deprecatedBoolField('Filter by offline status'),
  visibility: AssetVisibilitySchema.optional().meta(DEPRECATED_FLAT_FIELD),
  createdBefore: deprecatedDateField('Filter by creation date (before)'),
  createdAfter: deprecatedDateField('Filter by creation date (after)'),
  updatedBefore: deprecatedDateField('Filter by update date (before)'),
  updatedAfter: deprecatedDateField('Filter by update date (after)'),
  trashedBefore: deprecatedDateField('Filter by trash date (before)'),
  trashedAfter: deprecatedDateField('Filter by trash date (after)'),
  takenBefore: deprecatedDateField('Filter by taken date (before)'),
  takenAfter: deprecatedDateField('Filter by taken date (after)'),
  city: deprecatedNullableStringField('Filter by city name'),
  state: deprecatedNullableStringField('Filter by state/province name'),
  country: deprecatedNullableStringField('Filter by country name'),
  make: deprecatedNullableStringField('Filter by camera make'),
  model: deprecatedNullableStringField('Filter by camera model'),
  lensModel: deprecatedNullableStringField('Filter by lens model'),
  isNotInAlbum: deprecatedBoolField('Filter assets not in any album'),
  personIds: deprecatedUuidListField('Filter by person IDs'),
  petIds: z
    .array(z.uuidv4())
    .optional()
    .describe("Filter by the caller's own pet IDs (confirmed pet observations only)")
    .meta(FLAT_PET_IDS_FIELD),
  tagIds: z.array(z.uuidv4()).nullish().describe('Filter by tag IDs').meta(DEPRECATED_FLAT_FIELD),
  albumIds: deprecatedUuidListField('Filter by album IDs'),
  rating: z
    .int()
    .min(1)
    .max(5)
    .nullish()
    .describe('Filter by rating [1-5], or null for unrated')
    .meta({
      ...new HistoryBuilder()
        .added('v1')
        .stable('v2')
        .updated('v2.6.0', 'Using -1 as a rating is deprecated and will be removed in the next major version.')
        .updated('v3', 'Using -1 as a rating is no longer valid.')
        .deprecated('v3.2.0')
        .getExtensions(),
      deprecated: true,
    }),
  ocr: deprecatedStringField('Filter by OCR text content'),
});

const BaseSearchWithResultsSchema = BaseSearchSchema.extend({
  withDeleted: deprecatedBoolField('Include deleted assets'),
  withExif: z.boolean().optional().describe('Include EXIF data in response'),
  size: pageSizeField(),
});

const baseResultFields = BaseSearchWithResultsSchema.shape;

const LargeAssetSearchSchema = BaseSearchWithResultsSchema.extend({
  suppressedOnly: asQueryBoolean(baseResultFields.suppressedOnly),
  isEncoded: asQueryBoolean(baseResultFields.isEncoded),
  isFavorite: asQueryBoolean(baseResultFields.isFavorite),
  isMotion: asQueryBoolean(baseResultFields.isMotion),
  isOffline: asQueryBoolean(baseResultFields.isOffline),
  isNotInAlbum: asQueryBoolean(baseResultFields.isNotInAlbum),
  withDeleted: asQueryBoolean(baseResultFields.withDeleted),
  withExif: asQueryBoolean(baseResultFields.withExif),
  minFileSize: z.coerce.number().int().min(0).optional().describe('Minimum file size in bytes'),
  size: z.coerce.number().int().min(1).max(1000).optional().describe('Number of results to return'),
}).meta({ id: 'LargeAssetSearchDto' });

// ============================================================================
// Places, People, Landmarks & Suggestions
// ============================================================================

const SearchPlacesSchema = z
  .object({
    name: z.string().describe('Place name to search for'),
  })
  .meta({ id: 'SearchPlacesDto' });

const SearchPeopleSchema = z
  .object({
    name: z.string().describe("Person name to search for; the caller's own notes about a person match too (FL-941)"),
    withHidden: stringToBool.optional().describe('Include hidden people'),
  })
  .meta({ id: 'SearchPeopleDto' });

const PlacesResponseSchema = z
  .object({
    name: z.string().describe('Place name'),
    latitude: doubleNumber().describe('Latitude coordinate'),
    longitude: doubleNumber().describe('Longitude coordinate'),
    city: z.string().optional().describe('The city the place is a community of. Absent when it is no community'),
    admin1name: z.string().optional().describe('Administrative level 1 name (state/province)'),
    admin2name: z.string().optional().describe('Administrative level 2 name (county/district)'),
    placeNamesLocalized: PlaceNamesLocalizedSchema.optional().describe(
      'FL-987: the place (as `city`), its state/province and its country in the language of the signed-in account, when it is not English and one of them has a translation. Absent otherwise: show `name` and `admin1name`',
    ),
  })
  .meta({ id: 'PlacesResponseDto' });

const SearchLandmarkResponseSchema = LandmarkSummarySchema.extend({
  latitude: doubleNumber().describe('Latitude of the landmark'),
  longitude: doubleNumber().describe('Longitude of the landmark'),
  radiusM: z
    .int()
    .min(0)
    .describe('How far the landmark reaches from its centre, in metres: a resort contains the parks within this'),
  assetCount: z.int().min(1).describe('Number of timeline photos and videos taken at this landmark'),
  firstTakenAt: z.iso.datetime().describe('Local capture time of the earliest photo or video here'),
  lastTakenAt: z.iso.datetime().describe('Local capture time of the latest photo or video here'),
  coverAssetId: z
    .uuidv4()
    .describe('The best photo or video here (by the Best Photos score, landscape preferred), for use as a cover'),
  city: z.string().nullable().describe('City most of these photos and videos were taken in'),
  state: z.string().nullable().describe('State or region most of these photos and videos were taken in'),
  country: z.string().nullable().describe('Country most of these photos and videos were taken in'),
}).meta({ id: 'SearchLandmarkResponseDto' });

const SearchCityCountResponseSchema = z
  .object({
    city: z.string().describe('City name, grouped as in GET /search/cities (which lists only cities with a photo)'),
    count: z.int().min(1).describe('Number of timeline photos and videos in this city'),
  })
  .meta({ id: 'SearchCityCountResponseDto' });

export enum SearchSuggestionType {
  COUNTRY = 'country',
  STATE = 'state',
  CITY = 'city',
  COMMUNITY = 'community',
  CAMERA_MAKE = 'camera-make',
  CAMERA_MODEL = 'camera-model',
  CAMERA_LENS_MODEL = 'camera-lens-model',
}

const SearchSuggestionTypeSchema = z
  .enum(SearchSuggestionType)
  .describe('Suggestion type')
  .meta({ id: 'SearchSuggestionType' });

const SearchSuggestionRequestSchema = z
  .object({
    type: SearchSuggestionTypeSchema,
    country: z.string().optional().describe('Filter by country'),
    state: z.string().optional().describe('Filter by state/province'),
    city: z.string().optional().describe('Filter by city (communities only)'),
    make: z.string().optional().describe('Filter by camera make'),
    model: z.string().optional().describe('Filter by camera model'),
    lensModel: z.string().optional().describe('Filter by lens model'),
    includeNull: stringToBool
      .optional()
      .describe('Include null values in suggestions')
      .meta(new HistoryBuilder().added('v1.111.0').stable('v2').getExtensions()),
  })
  .meta({ id: 'SearchSuggestionRequestDto' });

// ============================================================================
// Structured Filter Primitives & Search Filter Tree
// ============================================================================

const IdFilterSchema = nonEmptyPartial({
  eq: z.uuidv4(),
  ne: z.uuidv4(),
}).meta({ id: 'IdFilter' });

const IdFilterNullableSchema = nonEmptyPartial({
  eq: z.uuidv4().nullable(),
  ne: z.uuidv4().nullable(),
}).meta({ id: 'IdFilterNullable' });

const IdsFilterSchema = nonEmptyPartial({
  any: nonEmptyList(z.uuidv4()),
  all: nonEmptyList(z.uuidv4()),
  none: nonEmptyList(z.uuidv4()),
}).meta({ id: 'IdsFilter' });

const wikidataIdList = nonEmptyList(z.string().regex(/^Q\d{1,18}$/));
const LandmarkIdsFilterSchema = nonEmptyPartial({
  any: wikidataIdList,
  none: wikidataIdList,
}).meta({ id: 'LandmarkIdsFilter' });

// FL-1284: capture kinds stored in `asset_exif.mediaKinds` (request enum; responses emit plain strings).
const MediaKindSchema = z.enum(MEDIA_KINDS).meta({ id: 'MediaKind' });
const mediaKindList = z.array(MediaKindSchema).min(1).max(MEDIA_KINDS.length);

// Strict so misspelled keys are rejected instead of stripped into a wider filter.
const MediaKindsFilterSchema = z
  .strictObject({ any: mediaKindList, all: mediaKindList, none: mediaKindList })
  .partial()
  .refine((groups) => Object.values(groups).some((value) => value !== undefined), {
    message: 'At least one of the following fields is required: any, all, none',
  })
  .meta({ id: 'MediaKindsFilter' });

/** FL-2484: what is known about a description. One item can be in several: words added to a generated one are both. */
export enum SearchDescriptionStatus {
  Generated = 'generated',
  Written = 'written',
  Missing = 'missing',
  Failed = 'failed',
}

/** FL-2484: where a photo is in the sensitivity review. Several can apply; videos are never checked, so none does. */
export enum SearchSensitivity {
  Flagged = 'flagged',
  NeedsReview = 'needs-review',
  Reviewed = 'reviewed',
  Overridden = 'overridden',
  Failed = 'failed',
  NotChecked = 'not-checked',
}

const descriptionStatusList = nonEmptyList(z.enum(SearchDescriptionStatus).meta({ id: 'SearchDescriptionStatus' })).max(
  Object.values(SearchDescriptionStatus).length,
);
const DescriptionStatusFilterSchema = nonEmptyPartial({
  any: descriptionStatusList,
  none: descriptionStatusList,
}).meta({ id: 'DescriptionStatusFilter' });

const sensitivityList = nonEmptyList(z.enum(SearchSensitivity).meta({ id: 'SearchSensitivity' })).max(
  Object.values(SearchSensitivity).length,
);
const SensitivityFilterSchema = nonEmptyPartial({
  any: sensitivityList,
  none: sensitivityList,
}).meta({ id: 'SensitivityFilter' });

const stringMembershipShape = {
  in: nonEmptyList(z.string()),
  notIn: nonEmptyList(z.string()),
};

const StringFilterSchema = nonEmptyPartial({
  eq: z.string(),
  ne: z.string(),
  ...stringMembershipShape,
}).meta({ id: 'StringFilter' });

const nullableStringShape = {
  eq: z.string().nullable(),
  ne: z.string().nullable(),
  ...stringMembershipShape,
};

const StringFilterNullableSchema = nonEmptyPartial(nullableStringShape).meta({ id: 'StringFilterNullable' });

const StringPatternFilterSchema = nonEmptyPartial({
  ...nullableStringShape,
  like: z.string().min(1),
  notLike: z.string().min(1),
  startsWith: z.string().min(1),
  endsWith: z.string().min(1),
}).meta({ id: 'StringPatternFilter' });

const numberComparisonShape = {
  lt: doubleNumber(),
  lte: doubleNumber(),
  gt: doubleNumber(),
  gte: doubleNumber(),
  in: nonEmptyList(doubleNumber()),
  notIn: nonEmptyList(doubleNumber()),
};

const NumberFilterSchema = nonEmptyPartial({
  eq: doubleNumber(),
  ne: doubleNumber(),
  ...numberComparisonShape,
}).meta({ id: 'NumberFilter' });

const NumberFilterNullableSchema = nonEmptyPartial({
  eq: doubleNumber().nullable(),
  ne: doubleNumber().nullable(),
  ...numberComparisonShape,
}).meta({ id: 'NumberFilterNullable' });

const dateComparisonShape = {
  gt: isoDatetimeToDate,
  gte: isoDatetimeToDate,
  lt: isoDatetimeToDate,
  lte: isoDatetimeToDate,
};

const DateFilterSchema = nonEmptyPartial({
  eq: isoDatetimeToDate,
  ne: isoDatetimeToDate,
  ...dateComparisonShape,
}).meta({ id: 'DateFilter' });

const DateFilterNullableSchema = nonEmptyPartial({
  eq: isoDatetimeToDate.nullable(),
  ne: isoDatetimeToDate.nullable(),
  ...dateComparisonShape,
}).meta({ id: 'DateFilterNullable' });

const BoolFilterSchema = z.object({ eq: z.boolean() }).meta({ id: 'BoolFilter' });

/** FL-936: decade identified by its starting year (e.g. 1970 covers 1970–1979). */
const DecadeFilterSchema = z
  .object({
    eq: z.int().min(MIN_APPROXIMATE_YEAR).max(9990).multipleOf(10).describe('The first year of the decade'),
  })
  .meta({ id: 'DecadeFilter' });

const EnumFilterAssetTypeSchema = enumFilterSchema(AssetTypeSchema, 'EnumFilterAssetType');
const EnumFilterAssetVisibilitySchema = enumFilterSchema(AssetVisibilitySchema, 'EnumFilterAssetVisibility');

const StringSimilarityFilterSchema = z
  .object({
    matches: z.string().min(1),
  })
  .meta({ id: 'StringSimilarityFilter' });

export const DEFAULT_SEARCH_ORDER = {
  field: SearchOrderField.FileCreatedAt,
  direction: AssetOrder.Desc,
};

export const SearchOrderSchema = z
  .object({
    field: SearchOrderFieldSchema.default(DEFAULT_SEARCH_ORDER.field),
    direction: AssetOrderSchema.default(DEFAULT_SEARCH_ORDER.direction),
  })
  .meta({ id: 'SearchOrder' });

export const ColorFilterSchema = z
  .strictObject({
    hex: z
      .string()
      .regex(/^#[a-fA-F0-9]{6}$/)
      .transform((value) => value.toLowerCase()),
    tolerance: z.enum(['tight', 'normal', 'broad']).meta({ id: 'ColorTolerance' }).default('normal'),
    minWeight: doubleNumber().min(0).max(1).default(0.05),
  })
  .meta({ id: 'ColorFilter' });

export type ColorFilter = z.infer<typeof ColorFilterSchema>;

const searchFilterBranchShape = {
  text: z.strictObject({ contains: z.string().trim().min(1).max(4096) }).meta({ id: 'LibraryTextFilter' }),
  source: z.strictObject({ contains: z.string().trim().min(1).max(500) }).meta({ id: 'SourceFilter' }),
  color: ColorFilterSchema,
  hasTransparency: BoolFilterSchema,
  albumSubtreeIds: IdsFilterSchema.refine(
    (groups) => Object.values(groups).every((ids) => ids.length <= 100),
    'Select at most 100 subtree roots',
  ).meta({ id: 'AlbumSubtreeFilter' }),
  id: IdFilterSchema,
  libraryId: IdFilterNullableSchema,
  type: EnumFilterAssetTypeSchema,
  visibility: EnumFilterAssetVisibilitySchema,
  isFavorite: BoolFilterSchema,
  isMotion: BoolFilterSchema,
  isOffline: BoolFilterSchema,
  isEncoded: BoolFilterSchema,
  hasAlbums: BoolFilterSchema,
  // FL-976: count of non-deleted albums visible to the viewer (owner or member); zero for shared links.
  albumCount: NumberFilterSchema.describe(
    'Number of non-deleted albums the viewer owns or is a member of that contain the item',
  ),
  hasPeople: BoolFilterSchema,
  hasTags: BoolFilterSchema,
  // FL-349: equirectangular/cylindrical GPano stills or Insta360 .insp files.
  isPanorama: BoolFilterSchema,
  // FL-349: localized screenshot filenames or camera-less PNGs.
  isScreenshot: BoolFilterSchema,
  // FL-2487: the community inside a city; `city` beside it tells two of one name apart
  community: StringFilterNullableSchema,
  city: StringFilterNullableSchema,
  state: StringFilterNullableSchema,
  country: StringFilterNullableSchema,
  // FL-49: camera and lens fields support substring matching (like/notLike).
  make: StringPatternFilterSchema,
  model: StringPatternFilterSchema,
  lensModel: StringPatternFilterSchema,
  description: StringPatternFilterSchema,
  descriptionStatus: DescriptionStatusFilterSchema.describe(
    'By its description: generated, written by someone, missing, or one that could not be generated',
  ),
  sensitivity: SensitivityFilterSchema.describe('Photos by where they are in the sensitivity review'),
  title: StringPatternFilterSchema,
  artist: StringPatternFilterSchema,
  originalFileName: StringPatternFilterSchema,
  originalPath: StringPatternFilterSchema,
  ocr: StringSimilarityFilterSchema,
  rating: NumberFilterNullableSchema,
  fileSizeInBytes: NumberFilterSchema,
  width: NumberFilterNullableSchema.describe('Source pixel width from metadata'),
  height: NumberFilterNullableSchema.describe('Source pixel height from metadata'),
  aspectRatio: NumberFilterNullableSchema.describe(
    'Source pixel width divided by height; null when dimensions are unavailable',
  ),
  durationMs: NumberFilterNullableSchema.describe('Video/GIF duration in milliseconds; null for static images'),
  // FL-1469: photo-quality technical score (sharpness and exposure, 0–1); null until scored.
  technicalScore: NumberFilterNullableSchema.describe(
    'Technical quality from the best-photo check (0 to 1); null when the photo has not been scored',
  ),
  takenAt: DateFilterSchema,
  // FL-49: local capture wall-clock timestamp used for timeline and histogram bucketing.
  localDateTime: DateFilterSchema,
  // FL-936: decade match covering day-, year-, and decade-precision captures.
  takenDecade: DecadeFilterSchema.describe('Taken in this decade, whether dated to a day, a year or the decade'),
  createdAt: DateFilterSchema,
  updatedAt: DateFilterSchema,
  trashedAt: DateFilterNullableSchema,
  personIds: IdsFilterSchema,
  // FL-874: viewer-scoped person categories; other accounts' IDs and shared links match nothing.
  personCategoryIds: IdsFilterSchema.describe(
    "The viewer's person categories (Family, Friends, Work …): items showing someone in any, all or none of them",
  ),
  // FL-58: caller's own confirmed pet observations.
  petIds: IdsFilterSchema,
  tagIds: IdsFilterSchema,
  // FL-353: items captured at any or none of the specified landmarks.
  landmarkIds: LandmarkIdsFilterSchema,
  // FL-949: viewer-scoped named places; other accounts' IDs and shared links match nothing.
  namedPlaceIds: IdsFilterSchema.describe(
    "The viewer's named places (Home, Grandma's …): items taken inside any, all or none of them",
  ),
  // FL-1284: capture kinds recorded by file metadata (slow motion, panoramas, bursts, portraits, etc.).
  mediaKinds: MediaKindsFilterSchema,
  albumIds: IdsFilterSchema,
  checksum: StringFilterSchema,
  encodedVideoPath: StringFilterSchema,
};

const SearchFilterBranchSchema = z
  .strictObject(searchFilterBranchShape)
  .partial()
  .refine((branch) => Object.values(branch).some((value) => value !== undefined), {
    message: 'At least one filter condition is required',
  })
  .meta({ id: 'SearchFilterBranch' });

export const SearchFilterSchema = z
  .strictObject(searchFilterBranchShape)
  .partial()
  .extend({
    libraryScope: LibraryViewScopeSchema.optional(),
    or: nonEmptyList(SearchFilterBranchSchema).optional(),
  })
  .meta({ id: 'SearchFilter' });

export type IdFilter = z.infer<typeof IdFilterSchema>;
export type IdFilterNullable = z.infer<typeof IdFilterNullableSchema>;
export type IdsFilter = z.infer<typeof IdsFilterSchema>;
export type LandmarkIdsFilter = z.infer<typeof LandmarkIdsFilterSchema>;
export type MediaKindsFilter = z.infer<typeof MediaKindsFilterSchema>;
export type DescriptionStatusFilter = z.infer<typeof DescriptionStatusFilterSchema>;
export type SensitivityFilter = z.infer<typeof SensitivityFilterSchema>;
export type StringFilter = z.infer<typeof StringFilterSchema>;
export type StringFilterNullable = z.infer<typeof StringFilterNullableSchema>;
export type StringPatternFilter = z.infer<typeof StringPatternFilterSchema>;
export type NumberFilter = z.infer<typeof NumberFilterSchema>;
export type NumberFilterNullable = z.infer<typeof NumberFilterNullableSchema>;
export type DateFilter = z.infer<typeof DateFilterSchema>;
export type DateFilterNullable = z.infer<typeof DateFilterNullableSchema>;
export type SearchOrder = z.infer<typeof SearchOrderSchema>;
export type SearchFilter = z.infer<typeof SearchFilterSchema>;
export type SearchFilterBranch = z.infer<typeof SearchFilterBranchSchema>;

// ============================================================================
// Shape Detection, Album Confinement & Exclusivity Validation
// ============================================================================

const NEW_SHAPE_FIELDS = ['filter', 'orderBy', 'cursor'] as const;

export const isNewShapeRequest = (dto: Partial<Record<(typeof NEW_SHAPE_FIELDS)[number], unknown>>): boolean =>
  NEW_SHAPE_FIELDS.some((field) => dto[field] !== undefined);

/** Whether every asset matched by a branch is guaranteed to belong to an access-checked album. */
export const isAlbumConfined = (branch: SearchFilterBranch): boolean =>
  branch.albumIds?.any !== undefined ||
  branch.albumIds?.all !== undefined ||
  branch.albumSubtreeIds?.any !== undefined ||
  branch.albumSubtreeIds?.all !== undefined;

/** Whether every asset matched by the entire filter tree is album-confined. */
export const isFullyAlbumConfined = (filter: SearchFilter): boolean =>
  isAlbumConfined(filter) || (Boolean(filter.or?.length) && filter.or!.every((branch) => isAlbumConfined(branch)));

/**
 * Prevents mixing structured search fields (`filter`, `orderBy`, `cursor`) with deprecated flat fields.
 */
const withShapeExclusivity = <T extends z.ZodObject<z.ZodRawShape>>(schema: T) => {
  const deprecatedFields = Object.entries(schema.shape)
    .filter(([, fieldSchema]) => Boolean((fieldSchema as z.ZodType).meta()?.deprecated))
    .map(([key]) => key);

  return schema.superRefine((dto, ctx) => {
    const payload = dto as Record<string, unknown>;
    const activeStructuredFields = NEW_SHAPE_FIELDS.filter((field) => payload[field] !== undefined);
    if (activeStructuredFields.length === 0) {
      return;
    }

    const joined = activeStructuredFields.join('/');
    for (const field of deprecatedFields) {
      if (payload[field] !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `Deprecated field ${field} cannot be combined with ${joined}`,
        });
      }
    }
  });
};

// ============================================================================
// Search Request Schemas
// ============================================================================

const filterField = SearchFilterSchema.optional().meta(ADDED_V3_2);
const cursorField = z.string().min(1).optional().describe('Cursor for the next page of results').meta(ADDED_V3_2);

const RandomSearchBaseSchema = BaseSearchWithResultsSchema.extend({
  withStacked: z.boolean().optional().describe('Include stacked assets'),
  withPeople: z.boolean().optional().describe('Include people data in response'),
  filter: filterField,
});

const RandomSearchSchema = withShapeExclusivity(RandomSearchBaseSchema).meta({ id: 'RandomSearchDto' });

const MetadataSearchSchema = withShapeExclusivity(
  RandomSearchBaseSchema.extend({
    id: z.uuidv4().optional().describe('Filter by asset ID').meta(DEPRECATED_FLAT_FIELD),
    description: deprecatedStringField('Filter by description text', true),
    checksum: deprecatedStringField('Filter by file checksum'),
    originalFileName: deprecatedStringField('Filter by original file name', true),
    originalPath: deprecatedStringField('Filter by original file path'),
    previewPath: deprecatedStringField('Filter by preview file path'),
    thumbnailPath: deprecatedStringField('Filter by thumbnail file path'),
    encodedVideoPath: deprecatedStringField('Filter by encoded video file path'),
    order: AssetOrderSchema.optional().describe('Sort order').meta(DEPRECATED_FLAT_FIELD),
    page: z.int().min(1).optional().describe('Page number').meta(DEPRECATED_FLAT_FIELD),
    orderBy: SearchOrderSchema.optional().meta(ADDED_V3_2),
    cursor: cursorField,
  }),
).meta({ id: 'MetadataSearchDto' });

const StatisticsSearchBaseSchema = BaseSearchSchema.extend({
  description: deprecatedStringField('Filter by description text', true),
  filter: filterField,
});

const StatisticsSearchSchema = withShapeExclusivity(StatisticsSearchBaseSchema).meta({ id: 'StatisticsSearchDto' });

const SmartSearchSchema = withShapeExclusivity(
  BaseSearchWithResultsSchema.extend({
    size: pageSizeField(),
    query: z.string().trim().optional().describe('Natural language search query'),
    queryAssetId: z.uuidv4().optional().describe('Asset ID to use as search reference'),
    language: z.string().optional().describe('Search language code'),
    page: z.int().min(1).optional().describe('Page number').meta(DEPRECATED_FLAT_FIELD),
    filter: filterField,
    cursor: cursorField,
  }),
).meta({ id: 'SmartSearchDto' });

// ============================================================================
// Search Response, Facet, Histogram, Explore & Ask Schemas
// ============================================================================

const SearchFacetCountResponseSchema = z
  .object({
    count: z.int().min(0).describe('Number of assets with this facet value'),
    value: z.string().describe('Facet value'),
    label: z
      .string()
      .nullable()
      .optional()
      .describe("Display name when the value is an id (a person or a tag); the viewer's own name for it")
      .meta(ADDED_V3_2),
    coverAssetId: z
      .string()
      .nullable()
      .optional()
      .describe('The newest matching asset with this value (by capture time), when `facetCovers` was asked for')
      .meta(ADDED_V3_2),
  })
  .meta({ id: 'SearchFacetCountResponseDto' });

const SearchFacetResponseSchema = z
  .object({
    fieldName: z.string().describe('Facet field name'),
    counts: z.array(SearchFacetCountResponseSchema),
  })
  .meta({ id: 'SearchFacetResponseDto' });

const SearchAlbumResponseSchema = z
  .object({
    total: z.int().min(0).describe('Total number of matching albums'),
    count: z.int().min(0).describe('Number of albums in this page'),
    items: z.array(AlbumResponseSchema),
    facets: z.array(SearchFacetResponseSchema),
  })
  .meta({ id: 'SearchAlbumResponseDto' });

const SearchAssetResponseSchema = z
  .object({
    total: z
      .int()
      .min(0)
      .describe('Total number of matching assets')
      .meta(new HistoryBuilder().deprecated('v3.0.0').getExtensions()),
    count: z.int().min(0).describe('Number of assets in this page'),
    items: z.array(AssetResponseSchema),
    facets: z.array(SearchFacetResponseSchema),
    nextPage: z.string().nullable().describe('Next page token').meta(DEPRECATED_FLAT_FIELD),
    nextCursor: z.string().nullable().describe('Cursor for the next page of results').meta(ADDED_V3_2),
    closeMatches: z
      .int()
      .min(0)
      .optional()
      .describe(
        'How many of the leading items are close matches for the search; the rest are looser. Only on the first page of a search ranked by meaning, and absent when the search cannot tell close from loose',
      ),
  })
  .meta({ id: 'SearchAssetResponseDto' });

export const SearchResponseSchema = z
  .object({
    albums: SearchAlbumResponseSchema,
    assets: SearchAssetResponseSchema,
  })
  .meta({ id: 'SearchResponseDto' });

/** Maximum scope count returned by smart search statistics before reporting `capped: true`. */
export const SMART_SEARCH_COUNT_CAP = 1000;

/** Where the words of a search can be found, for POST /search/everywhere. */
export enum SearchMatchKind {
  Shows = 'shows',
  Names = 'names',
  Places = 'places',
  Text = 'text',
  Spoken = 'spoken',
  FileName = 'fileName',
  Description = 'description',
  Camera = 'camera',
}

const SearchMatchKindSchema = z
  .enum(SearchMatchKind)
  .describe(
    'Where a search found its words: what a photo shows, the names of people and pets, places, text in photos, spoken words, file names and the folders the files are in, descriptions, or the camera, lens and credits',
  )
  .meta({ id: 'SearchMatchKind' });

export enum SearchMatchStatus {
  Ready = 'ready',
  Preparing = 'preparing',
  Off = 'off',
  Unavailable = 'unavailable',
}

const SearchMatchStatusSchema = z
  .enum(SearchMatchStatus)
  .describe(
    '`ready`: searched. `preparing`: still being prepared, so results may be missing. `off`: turned off, so only what was read before is searched, if anything. `unavailable`: could not be searched just now',
  )
  .meta({ id: 'SearchMatchStatus' });

const EverywhereSearchSchema = z
  .object({
    query: z.string().trim().min(1).max(500).describe('The words to look for'),
    foundIn: z
      .array(SearchMatchKindSchema)
      .min(1)
      .optional()
      .describe(
        'Return only photos found in one of these; `fileName` includes the folders the files are in. Counts are still given for every kind',
      ),
    filter: SearchFilterSchema.optional().describe(
      'Without a `visibility` condition, Timeline and Archive are searched; without a `trashedAt` condition, the trash is left out',
    ),
    libraryScope: LibraryViewScopeSchema.optional(),
    imageEnrichment: ImageEnrichmentFilterSchema.optional(),
    suppressedOnly: z.boolean().optional().describe('Return only suppressed content. Requires an elevated session.'),
    language: z.string().optional().describe('Search language code'),
    withExif: z.boolean().optional().describe('Include EXIF data in response'),
    size: z.int().min(1).max(500).default(100).describe('Number of results to return'),
    cursor: z
      .string()
      .min(1)
      .max(2048)
      .optional()
      .describe(
        '`nextCursor` of the page before, with the same request. When the search changed, or a kind the first page searched no longer answers, the response is 409 with code search_cursor_stale: start again without it',
      ),
  })
  .meta({ id: 'EverywhereSearchDto' });

const SearchMatchSchema = z
  .object({
    kind: SearchMatchKindSchema,
    text: z
      .string()
      .optional()
      .describe(
        'What was found: the names, the place, the words read, spoken or written, the file name, or the camera, lens or credit. Absent for what a photo shows',
      ),
    folder: z
      .string()
      .optional()
      .describe('File names: the folder the words were found in, when they were not in the file name'),
    startMs: z.int().min(0).optional().describe('Spoken words: when they start in the video'),
    endMs: z.int().min(0).optional().describe('Spoken words: when they end in the video'),
  })
  .meta({ id: 'SearchMatchDto' });

const EverywhereSearchResponseSchema = z
  .object({
    total: z.int().min(0).describe('Photos and videos found, each counted once, in `foundIn` when it is given'),
    capped: z.boolean().describe('There may be more than `total`: show it as "or more"'),
    kinds: z
      .array(
        z
          .object({
            kind: SearchMatchKindSchema,
            status: SearchMatchStatusSchema,
            count: z.int().min(0).describe('Photos and videos found this way, whatever `foundIn` says'),
            capped: z
              .boolean()
              .describe(
                `What photos show is counted up to ${SMART_SEARCH_COUNT_CAP}: there are more, so show "or more"`,
              ),
          })
          .meta({ id: 'SearchMatchKindResultDto' }),
      )
      .describe('Every kind, once'),
    items: z
      .array(
        z
          .object({
            asset: AssetResponseSchema,
            matches: z.array(SearchMatchSchema).describe('Every kind this one was found in, with what was found'),
          })
          .meta({ id: 'EverywhereSearchItemDto' }),
      )
      .describe(
        'Close matches for what a photo shows first, then names and places, then looser matches, then the rest, newest first',
      ),
    nextCursor: z.string().nullable().describe('Cursor for the next page of results'),
  })
  .meta({ id: 'EverywhereSearchResponseDto' });

const SearchStatisticsResponseSchema = z
  .object({
    total: z.int().describe('Total number of matching assets'),
  })
  .meta({ id: 'SearchStatisticsResponseDto' });

/** FL-49: facet fields available for search palette refinement. */
export enum SearchFacetField {
  People = 'people',
  Type = 'type',
  City = 'city',
  Country = 'country',
  Make = 'make',
  Model = 'model',
  LensModel = 'lensModel',
  Rating = 'rating',
  IsFavorite = 'isFavorite',
  Tags = 'tags',
  Pets = 'pets',
  /** FL-1284: capture kinds (slow-motion, panorama, burst, etc.); counts assets carrying the kind. */
  MediaKinds = 'mediaKinds',
  State = 'state',
  Community = 'community',
  NamedPlaces = 'namedPlaces',
  Landmarks = 'landmarks',
  PersonCategories = 'personCategories',
  /** The viewer's albums, by what each holds itself. */
  Albums = 'albums',
  /** The same albums, by what each holds with the albums inside it. */
  AlbumSubtrees = 'albumSubtrees',
  Visibility = 'visibility',
  DescriptionStatus = 'descriptionStatus',
  Sensitivity = 'sensitivity',
}

/** Counted when a request names no facets. The later ones cost more and are counted when asked for. */
export const SEARCH_FACET_DEFAULTS: readonly SearchFacetField[] = [
  SearchFacetField.People,
  SearchFacetField.Type,
  SearchFacetField.City,
  SearchFacetField.Country,
  SearchFacetField.Make,
  SearchFacetField.Model,
  SearchFacetField.LensModel,
  SearchFacetField.Rating,
  SearchFacetField.IsFavorite,
  SearchFacetField.Tags,
  SearchFacetField.Pets,
  SearchFacetField.MediaKinds,
];

export const SearchFacetFieldSchema = z.enum(SearchFacetField).meta({ id: 'SearchFacetField' });

export const SEARCH_FACET_DEFAULT_LIMIT = 10;
export const SEARCH_FACET_MAX_LIMIT = 1000;

/** What a Library page leaves out of its photos besides the filter (`GET /timeline/buckets`), so counts match it. */
const libraryCountingShape = {
  collapseStacks: z
    .boolean()
    .optional()
    .describe(
      'Count what a timeline with stacks together shows: items in no stack, and the cover of each stack. A stack whose cover does not match counts nothing. Defaults to false: every matching item counts',
    ),
  withPartners: z
    .boolean()
    .optional()
    .describe('Count copies a partner shared. Defaults to true; false leaves out what the timeline then hides'),
};

const facetRequestShape = {
  ...libraryCountingShape,
  facets: z
    .array(SearchFacetFieldSchema)
    .min(1)
    .max(Object.values(SearchFacetField).length)
    .optional()
    .describe(
      `Facets to count, each once (repeats are ignored); when omitted: ${SEARCH_FACET_DEFAULTS.join(', ')}. For an API key, facets it may not read are left out of the answer: people and personCategories need person.read, tags tag.read, albums and albumSubtrees album.read, namedPlaces user.read`,
    ),
  facetLimit: z
    .int()
    .min(1)
    .max(SEARCH_FACET_MAX_LIMIT)
    .optional()
    .describe(`Most frequent values per facet (default ${SEARCH_FACET_DEFAULT_LIMIT})`),
  facetCovers: z
    .boolean()
    .optional()
    .describe('Also return, per value, the newest matching asset (by capture time) as its cover')
    .meta(ADDED_V3_2),
};

const SearchFacetsSchema = withShapeExclusivity(StatisticsSearchBaseSchema.extend(facetRequestShape)).meta({
  id: 'SearchFacetsDto',
});

const SearchFacetsResponseSchema = z
  .object({
    total: z.int().min(0).describe('Number of assets the search body matches, as POST /search/statistics reports'),
    facets: z
      .array(SearchFacetResponseSchema)
      .describe(
        'Per facet, the most frequent values, busiest first. type, rating and isFavorite always add up to total; people, places, cameras, lenses, tags and the other facets count assets that have a value, and an asset with several counts in each',
      ),
  })
  .meta({ id: 'SearchFacetsResponseDto' });

export enum SearchHistogramGranularity {
  Day = 'day',
  Month = 'month',
  Year = 'year',
}

const SearchHistogramGranularitySchema = z.enum(SearchHistogramGranularity).meta({ id: 'SearchHistogramGranularity' });

const SearchHistogramSchema = withShapeExclusivity(
  StatisticsSearchBaseSchema.extend({
    granularity: SearchHistogramGranularitySchema.default(SearchHistogramGranularity.Month).describe('Bucket size'),
    ...libraryCountingShape,
  }),
).meta({ id: 'SearchHistogramDto' });

const SearchHistogramBucketSchema = z
  .object({
    date: z.string().meta({ format: 'date' }).describe('First local capture date of the bucket (YYYY-MM-DD)'),
    count: z.int().min(1),
  })
  .meta({ id: 'SearchHistogramBucketDto' });

const SearchHistogramResponseSchema = z
  .object({
    granularity: SearchHistogramGranularitySchema,
    total: z.int().min(0).describe('Sum of every bucket; equals POST /search/statistics for the same body'),
    buckets: z.array(SearchHistogramBucketSchema).describe('Non-empty buckets by local capture date, oldest first'),
  })
  .meta({ id: 'SearchHistogramResponseDto' });

const SmartSearchStatisticsResponseSchema = z
  .object({
    total: z
      .int()
      .min(0)
      .max(SMART_SEARCH_COUNT_CAP)
      .describe(`Assets smart search would rank for this body, counted up to ${SMART_SEARCH_COUNT_CAP}`),
    capped: z.boolean().describe(`More than ${SMART_SEARCH_COUNT_CAP} assets match; total is the cap`),
  })
  .meta({ id: 'SmartSearchStatisticsResponseDto' });

/** Photos in one page of a phone's copy of the index: under 2 MB with the largest models offered. */
export const SMART_SEARCH_COPY_PAGE = 1000;

const SmartSearchReadyResponseSchema = z
  .object({ modelName: z.string().describe('The search model in use. Vectors made by another model do not compare') })
  .meta({ id: 'SmartSearchReadyResponseDto' });

const SmartSearchCopySchema = z
  .object({
    identity: z
      .string()
      .max(64)
      .optional()
      .describe('The identity the copy was made with. When it is no longer the current one, `after` is ignored'),
    after: z.uuid().optional().describe('`after` of the last page kept. Leave it out to start from the beginning'),
    size: z.int().min(1).max(SMART_SEARCH_COPY_PAGE).optional().describe('Photos per page'),
  })
  .meta({ id: 'SmartSearchCopyDto' });

const SmartSearchCopyResponseSchema = z
  .object({
    identity: z
      .string()
      .describe('What the numbers belong to. When it differs from the copy, discard the copy: the two do not compare'),
    scale: z
      .array(z.number().meta({ format: 'double' }))
      .describe('What one step of each position is worth. Empty when nothing is indexed yet'),
    assetIds: z.array(z.uuid()).describe('Photos that are new or changed, oldest change first. Never Locked ones'),
    vectors: z.string().describe('Base64: one signed byte per position, photo after photo, in the order of `assetIds`'),
    after: z.uuid().nullable().describe('Send with the next request, now or later, to get only what changed since'),
    hasMore: z.boolean().describe('More pages are ready. The copy is complete once this is false'),
  })
  .meta({ id: 'SmartSearchCopyResponseDto' });

const SmartSearchWordsSchema = z
  .object({
    query: z.string().trim().min(1).describe('Natural language search query'),
    language: z.string().optional().describe('Search language code'),
  })
  .meta({ id: 'SmartSearchWordsDto' });

const SmartSearchLineSchema = z
  .object({
    unrelated: z
      .number()
      .meta({ format: 'double' })
      .describe('The distance an unrelated photo of the library has to these words'),
    atLeast: z
      .number()
      .meta({ format: 'double' })
      .describe('Photos up to this distance count, however near the nearest is'),
    bestUnder: z
      .number()
      .meta({ format: 'double' })
      .describe('Nothing counts unless the nearest photo is nearer than this'),
  })
  .meta({ id: 'SmartSearchLineDto' });

const SmartSearchWordsResponseSchema = z
  .object({
    identity: z.string().describe('Compare only with a copy that has the same identity'),
    vector: z
      .array(z.number().meta({ format: 'double' }))
      .describe('The words as numbers, of unit length. Empty when they say nothing'),
    line: SmartSearchLineSchema.nullable().describe('Where results end. Null when the library is too small to tell'),
  })
  .meta({ id: 'SmartSearchWordsResponseDto' });

const SmartSearchModelFileSchema = z
  .object({
    name: PhoneModelFileNameSchema,
    size: z.int().meta({ format: 'int64' }).describe('Bytes'),
    sha256: z.string().describe('Keep the file only when its SHA-256 is this'),
  })
  .meta({ id: 'SmartSearchModelFileDto' });

const SmartSearchModelResponseSchema = z
  .object({
    identity: z.string().describe('The copy these files convert words for'),
    files: z
      .array(SmartSearchModelFileSchema)
      .describe('`model.onnx` is for ONNX Runtime; `config.json` is for an app that runs the network itself'),
    nonsense: z
      .array(z.string())
      .describe('Words that name nothing. How near they get to a photo is how near a photo can be without matching'),
  })
  .meta({ id: 'SmartSearchModelResponseDto' });

const SmartSearchModelFileParamSchema = z
  .object({ name: PhoneModelFileNameSchema })
  .meta({ id: 'SmartSearchModelFileParamDto' });

const SearchExploreItemSchema = z
  .object({
    value: z.string().describe('Explore value'),
    data: AssetResponseSchema,
  })
  .meta({ id: 'SearchExploreItem' });

const SearchExploreResponseSchema = z
  .object({
    fieldName: z.string().describe('Explore field name'),
    items: z.array(SearchExploreItemSchema),
  })
  .meta({ id: 'SearchExploreResponseDto' });

const AskSearchSchema = z
  .object({
    query: z.string().trim().min(1).describe('Natural language Ask Search query'),
    page: z.int().min(1).optional().describe('Page number'),
    size: pageSizeField(),
    language: z.string().optional().describe('Search language code'),
  })
  .meta({ id: 'AskSearchDto' });

const AskSearchPlanSchema = z
  .object({
    mode: z.enum(['smart', 'metadata']).describe('Search mode used to answer the query').meta({ id: 'SearchAskMode' }),
    normalizedQuery: z.string().describe('Normalized query text'),
    filters: z.object(MetadataSearchSchema.shape).partial().describe('Structured filters applied to the search'),
  })
  .meta({ id: 'AskSearchPlanDto' });

const AskSearchResponseSchema = z
  .object({
    query: z.string().describe('Original Ask Search query'),
    explanation: z.string().describe('Short explanation of how the query was interpreted'),
    warnings: z.array(z.string()).describe('Unsupported or ambiguous parts of the query'),
    plan: AskSearchPlanSchema,
    results: SearchResponseSchema,
  })
  .meta({ id: 'AskSearchResponseDto' });

// ============================================================================
// Exported DTO Classes & Mappers
// ============================================================================

export class RandomSearchDto extends createZodDto(RandomSearchSchema) {}
export class LargeAssetSearchDto extends createZodDto(LargeAssetSearchSchema) {}
export class MetadataSearchDto extends createZodDto(MetadataSearchSchema) {}
export class StatisticsSearchDto extends createZodDto(StatisticsSearchSchema) {}
export class SmartSearchDto extends createZodDto(SmartSearchSchema) {}
export class EverywhereSearchDto extends createZodDto(EverywhereSearchSchema) {}
export class EverywhereSearchResponseDto extends createZodDto(EverywhereSearchResponseSchema) {}
export class SearchPlacesDto extends createZodDto(SearchPlacesSchema) {}
export class SearchPeopleDto extends createZodDto(SearchPeopleSchema) {}
export class PlacesResponseDto extends createZodDto(PlacesResponseSchema) {}
export class SearchCityCountResponseDto extends createZodDto(SearchCityCountResponseSchema) {}
export class SearchLandmarkResponseDto extends createZodDto(SearchLandmarkResponseSchema) {}
export class SearchSuggestionRequestDto extends createZodDto(SearchSuggestionRequestSchema) {}
export class SearchResponseDto extends createZodDto(SearchResponseSchema) {}
export class SearchStatisticsResponseDto extends createZodDto(SearchStatisticsResponseSchema) {}
export class SearchFacetsDto extends createZodDto(SearchFacetsSchema) {}
export class SearchFacetsResponseDto extends createZodDto(SearchFacetsResponseSchema) {}
export class SearchHistogramDto extends createZodDto(SearchHistogramSchema) {}
export class SearchHistogramResponseDto extends createZodDto(SearchHistogramResponseSchema) {}
export class SmartSearchStatisticsResponseDto extends createZodDto(SmartSearchStatisticsResponseSchema) {}
export class SmartSearchReadyResponseDto extends createZodDto(SmartSearchReadyResponseSchema) {}
export class SmartSearchCopyDto extends createZodDto(SmartSearchCopySchema) {}
export class SmartSearchCopyResponseDto extends createZodDto(SmartSearchCopyResponseSchema) {}
export class SmartSearchWordsDto extends createZodDto(SmartSearchWordsSchema) {}
export class SmartSearchWordsResponseDto extends createZodDto(SmartSearchWordsResponseSchema) {}
export class SmartSearchModelResponseDto extends createZodDto(SmartSearchModelResponseSchema) {}
export class SmartSearchModelFileParamDto extends createZodDto(SmartSearchModelFileParamSchema) {}
export class SearchExploreResponseDto extends createZodDto(SearchExploreResponseSchema) {}
export class AskSearchDto extends createZodDto(AskSearchSchema) {}
export class AskSearchResponseDto extends createZodDto(AskSearchResponseSchema) {}

const MultilingualSearchStatusResponseSchema = z
  .object({
    enabled: z.boolean().describe('Search in any language is turned on for this server'),
    modelName: z.string().describe('Configured multilingual text-embedding model'),
    running: z.boolean().describe('Still catching up across existing descriptions, read text, and transcripts'),
    waitingForQuietHours: z.boolean().describe('Waiting for the next overnight quiet-hours window to continue'),
    indexed: z.int().min(0).describe('Items indexed for multilingual text search so far'),
    total: z.int().min(0).describe('Total items with text to index'),
  })
  .meta({ id: 'MultilingualSearchStatusResponseDto' });

export class MultilingualSearchStatusResponseDto extends createZodDto(MultilingualSearchStatusResponseSchema) {}

export function mapPlaces(place: Place): PlacesResponseDto {
  return {
    name: place.name,
    latitude: place.latitude,
    longitude: place.longitude,
    admin1name: place.admin1Name ?? undefined,
    admin2name: place.admin2Name ?? undefined,
  };
}
