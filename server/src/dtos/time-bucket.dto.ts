import { DateTime } from 'luxon';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { BBoxSchema } from 'src/dtos/bbox.dto.js';
import { BEST_PHOTOS_MIN_SCORE } from 'src/dtos/best-photos.dto.js';
import { SearchFilterSchema } from 'src/dtos/search.dto.js';
import {
  AssetLockReasonSchema,
  AssetOrderBySchema,
  AssetOrderSchema,
  AssetTypeSchema,
  AssetVisibilitySchema,
  ImageEnrichmentFilterSchema,
  LibraryViewScopeSchema,
  TimeBucketDateTypeSchema,
} from 'src/enum.js';
import { TimelineDatesToCheck } from 'src/utils/date-sanity.js';
import { isValidIanaTimeZone } from 'src/utils/icloud-schedule.js';
import { stringToBool } from 'src/validation.js';

// ============================================================================
// Constants & Reusable Field Helpers
// ============================================================================

export const TIMELINE_HIGHLIGHT_DEFAULT = 4;
export const TIMELINE_HIGHLIGHT_MAX = 12;
export const TIMELINE_FILTER_MAX_LENGTH = 16_384;
export const TIMELINE_CALENDAR_MAX_TAKE = 1000;
export const TIMELINE_CALENDAR_MIN_PAGE_SIZE = 100;
export const TIMELINE_ORDERED_MAX_TAKE = 1000;

const TIME_BUCKET_ISO_PATTERN = /^[+-]?\d{4,6}-\d{2}-\d{2}(?:T.*)?$/;
const EXTENDED_YEAR_PREFIX = /^([+-]?)(\d{5,6})-/;

const doubleValue = () => z.number().meta({ format: 'double' });
const timelineSortValues = ['filename', 'rating', 'quality', 'custom'] as const;

const TimelineDatesToCheckSchema = z
  .enum(TimelineDatesToCheck)
  .describe('Photos whose date cannot be right: leave them out, or return only them')
  .meta({ id: 'TimelineDatesToCheck' });

const PageSizeSchema = z.coerce
  .number()
  .int()
  .min(TIMELINE_CALENDAR_MIN_PAGE_SIZE)
  .max(TIMELINE_CALENDAR_MAX_TAKE)
  .optional()
  .describe('Return bounded calendar-page summaries instead of whole-month counts');

function parseJsonSearchFilter(raw: string, ctx: z.RefinementCtx): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    ctx.issues.push({ code: 'custom', message: 'filter must be a JSON-encoded SearchFilter', input: raw });
    return z.NEVER;
  }
}

function parseBoundingBox(raw: string, ctx: z.RefinementCtx) {
  const segments = raw.split(',');
  if (segments.length !== 4) {
    ctx.issues.push({
      code: 'custom',
      message: 'bbox must have 4 comma-separated numbers: west,south,east,north',
      input: raw,
    });
    return z.NEVER;
  }

  const [west, south, east, north] = segments.map(Number);
  if (segments.some((part) => part.trim() === '') || [west, south, east, north].some((num) => Number.isNaN(num))) {
    ctx.issues.push({
      code: 'custom',
      message: 'bbox parts must be valid numbers',
      input: raw,
    });
    return z.NEVER;
  }

  return { west, south, east, north };
}

function isValidTimeBucketIdentifier(value: string): boolean {
  if (!TIME_BUCKET_ISO_PATTERN.test(value)) {
    return false;
  }
  const normalized = value.replace(
    EXTENDED_YEAR_PREFIX,
    (_match, sign: string, year: string) => `${sign || '+'}${year.padStart(6, '0')}-`,
  );
  return DateTime.fromISO(normalized).isValid;
}

// ============================================================================
// Base & Query Request Schemas
// ============================================================================

const TimeBucketQueryBaseSchema = z
  .object({
    libraryScope: LibraryViewScopeSchema.optional(),
    userId: z.uuidv4().optional().describe('Filter assets by specific user ID'),
    albumId: z.uuidv4().optional().describe('Filter assets belonging to a specific album'),
    albumFolder: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe(
        "With albumId, for an album made from a folder: only the photos in this folder inside the album's folder (matched without regard to case), every file of it. Without it, such an album returns its main photos as its folder choices say (GET /albums/{id}/folders): the folders shown with the others, and with versions `one` only the version in front",
      ),
    albumSections: stringToBool
      .optional()
      .describe(
        'With albumId, for an album made from a folder: true leaves out the photos of the folders shown in a section of their own, for a client that draws those sections from GET /albums/{id}/folders. Left out, they come with the others, so a client that draws no sections still shows every photo',
      ),
    assetType: AssetTypeSchema.optional().describe('Filter assets by media type'),
    personId: z.uuidv4().optional().describe('Filter assets containing a specific person (face recognition)'),
    petId: z.uuidv4().optional().describe('Filter assets in which the caller confirmed one of their own pets'),
    tagId: z.uuidv4().optional().describe('Filter assets with a specific tag'),
    withChildTags: stringToBool
      .optional()
      .describe(
        'With tagId: also match assets tagged with a tag inside it. Defaults to true; false matches only assets tagged with this tag itself.',
      ),
    bestPhotos: stringToBool
      .optional()
      .describe(
        `Only your own Best Photos: your own images and videos with a Best Photos score of at least ${BEST_PHOTOS_MIN_SCORE}. Always scoped to your own library; not available through a shared link or with visibility LOCKED`,
      ),
    isFavorite: stringToBool
      .optional()
      .describe('Filter by favorite status (true for favorites only, false for non-favorites only)'),
    withSharedFavorites: stringToBool
      .optional()
      .describe(
        'On your own timeline (no albumId) with isFavorite true: false leaves out your own hearts on items someone else owns in a space or album shared with you (GET /assets/favorites/shared lists those). Defaults to true',
      ),
    withPartners: stringToBool
      .optional()
      .describe(
        'Include partner-shared copies. Defaults to true; false hides them, except copies in an album the partner made, which always show',
      ),
    isTrashed: stringToBool
      .optional()
      .describe('Filter by trash status (true for trashed assets only, false for non-trashed only)'),
    withStacked: stringToBool
      .optional()
      .describe('Include stacked assets in the response. When true, only primary assets from stacks are returned.'),
    order: AssetOrderSchema.optional().describe(
      'Sort order for assets within time buckets (ASC for oldest first, DESC for newest first)',
    ),
    dateType: TimeBucketDateTypeSchema.optional().describe(
      'Date source for timeline bucket grouping. Defaults to taken date.',
    ),
    timeZone: z
      .string()
      .trim()
      .max(100)
      .refine((zone) => !/^[+-]/.test(zone), 'Use an IANA time zone name, not a numeric offset')
      .refine(isValidIanaTimeZone, 'Invalid time zone')
      .optional()
      .describe(
        'IANA time zone (such as `America/Edmonton`) for added-date views: groups photos by their local calendar day and month there instead of UTC. Ignored for capture-date views; defaults to UTC when omitted.',
      ),
    datesToCheck: TimelineDatesToCheckSchema.optional().describe(
      'Photos whose date cannot be right: one that has not happened yet (more than a day ahead), or a camera reset date (1 January 1970, 1980 or 2000), unless somebody set that date by hand. `exclude` leaves them out, so they never lead a timeline; `only` returns just them, to show apart and offer for fixing. Omitted, every photo is returned.',
    ),
    suppressedOnly: stringToBool.optional().describe('Return only suppressed content. Requires an elevated session.'),
    orderBy: AssetOrderBySchema.optional().describe(
      'Date to group and order assets by (takenAt for date taken, createdAt for date added to Frameleaf)',
    ),
    visibility: AssetVisibilitySchema.optional().describe(
      'Filter by asset visibility status (ARCHIVE, TIMELINE, HIDDEN, LOCKED)',
    ),
    lockReason: AssetLockReasonSchema.optional().describe(
      'With visibility LOCKED only: return only assets locked for this reason. Requires an elevated session.',
    ),
    withCoordinates: stringToBool.optional().describe('Include location data in the response'),
    filter: z
      .string()
      .max(TIMELINE_FILTER_MAX_LENGTH)
      .transform(parseJsonSearchFilter)
      .pipe(SearchFilterSchema)
      .optional()
      .describe(
        'A SearchFilter, JSON-encoded: the structured filter POST /search/metadata takes in `filter`, with the same meaning (dates, places, cameras, rating, people, pets, tags, albums, media type, favourites, statuses and `or` branches). It only narrows what this timeline may show: its own owner, album, visibility and Locked rules still apply. Its top-level personIds, like personId, also include those people in albums shared with the viewer. Neither it nor imageEnrichment is available through a shared link',
      )
      .meta({ example: '{"make":{"eq":"Canon"},"rating":{"gte":4}}' }),
    imageEnrichment: ImageEnrichmentFilterSchema.optional(),
    key: z.string().optional(),
    slug: z.string().optional(),
    bbox: z
      .string()
      .transform(parseBoundingBox)
      .pipe(BBoxSchema)
      .optional()
      .describe('Bounding box coordinates as west,south,east,north (WGS84)')
      .meta({ example: '11.075683,49.416711,11.117589,49.454875' }),
  })
  .meta({ id: 'TimeBucketDto' });

const TimeBucketSchema = TimeBucketQueryBaseSchema.extend({
  pageSize: PageSizeSchema,
  locateAssetId: z
    .uuid()
    .optional()
    .describe('Return only the page containing this accessible asset; requires pageSize'),
  sort: z
    .enum(timelineSortValues)
    .optional()
    .describe(
      'Locate an asset in this flat timeline order; requires locateAssetId and pageSize. Retrieve the result with GET /timeline/ordered using skip = page * pageSize and take = pageSize, with the same sort and filters',
    ),
})
  .refine((value) => value.pageSize !== undefined || !value.locateAssetId, 'Asset lookup requires pageSize')
  .refine((value) => !value.sort || Boolean(value.locateAssetId), 'Sorted lookup requires locateAssetId')
  .refine((value) => value.sort !== 'custom' || Boolean(value.albumId), 'Custom order requires albumId')
  .meta({ id: 'TimeBucketDto' });

const TimeBucketAssetSchema = TimeBucketQueryBaseSchema.extend({
  take: z.coerce
    .number()
    .int()
    .min(1)
    .max(TIMELINE_CALENDAR_MAX_TAKE)
    .optional()
    .describe('Maximum assets in a calendar page; omit for the legacy complete bucket'),
  after: z
    .uuid()
    .optional()
    .describe('Read after this calendar-page asset ID; requires take and cannot be combined with before'),
  before: z
    .uuid()
    .optional()
    .describe('Read before this calendar-page asset ID; requires take and cannot be combined with after'),
  firstAssetId: z
    .uuid()
    .optional()
    .describe(
      'Expected first asset from the page summary; requires take = summary.count and the same filters. A boundary or page-length mismatch returns 409; interior replacements with unchanged boundaries and length are not detected',
    ),
  lastAssetId: z
    .uuid()
    .optional()
    .describe(
      'Expected last asset from the page summary; requires take = summary.count and the same filters. A boundary or page-length mismatch returns 409; interior replacements with unchanged boundaries and length are not detected',
    ),
  membershipAlbumId: z
    .uuid()
    .optional()
    .describe('Include membership in this readable album for each page asset; requires take'),
  timeBucket: z
    .string()
    .refine(isValidTimeBucketIdentifier, 'Invalid time bucket format')
    .describe('Time bucket identifier in YYYY-MM-DDT00:00:00.000Z format')
    .meta({ example: '2024-01-01T00:00:00.000Z' }),
})
  .refine((value) => !(value.after && value.before), 'Use either after or before, not both')
  .refine(
    (value) =>
      value.take !== undefined ||
      (!value.after && !value.before && !value.firstAssetId && !value.lastAssetId && !value.membershipAlbumId),
    'Calendar page options require take',
  )
  .meta({ id: 'TimeBucketAssetDto' });

const TimelineOrderedSchema = TimeBucketQueryBaseSchema.extend({
  sort: z
    .enum(timelineSortValues)
    .describe(
      "filename: by original file name (locale-aware), then newest capture; rating: highest star rating first (unrated counts as 0), then newest capture; quality: highest Best Photos score first (assets without a score of yours last), then newest capture. Use quality with bestPhotos=true; custom: the album's own order (requires albumId; see the album's isCustomOrder), returned with each asset's position",
    )
    .meta({ id: 'TimelineOrderedSort' }),
  after: z.string().max(8192).optional().describe('Continue after the previous ordered page cursor; overrides skip'),
  before: z.string().max(8192).optional().describe('Read the page before this ordered cursor; overrides skip'),
  skip: z.coerce.number().int().min(0).default(0).describe('Items to skip when no cursor is supplied'),
  take: z.coerce
    .number()
    .int()
    .min(1)
    .max(TIMELINE_ORDERED_MAX_TAKE)
    .default(500)
    .describe(`Items to return (at most ${TIMELINE_ORDERED_MAX_TAKE})`),
})
  .refine((value) => value.sort !== 'custom' || Boolean(value.albumId), 'Custom order requires albumId')
  .meta({ id: 'TimelineOrderedDto' });

const TimelineHighlightsSchema = TimeBucketQueryBaseSchema.extend({
  grouping: z
    .enum(['year', 'month'])
    .default('month')
    .describe('One card per year or per month')
    .meta({ id: 'TimelineHighlightGrouping' }),
  highlightCount: z.coerce
    .number()
    .int()
    .min(0)
    .max(TIMELINE_HIGHLIGHT_MAX)
    .optional()
    .describe(
      `Highlights besides the key photo for each month card (default ${TIMELINE_HIGHLIGHT_DEFAULT}). Year cards carry none`,
    ),
}).meta({ id: 'TimelineHighlightsDto' });

const TimelineDatesToCheckQuerySchema = TimeBucketQueryBaseSchema.omit({ datesToCheck: true })
  .extend({
    pageSize: PageSizeSchema.describe(
      'FL-1452: also return the calendar pages of these photos (pages), as GET /timeline/buckets pages them',
    ),
  })
  .meta({ id: 'TimelineDatesToCheckDto' });

// ============================================================================
// Timeline Response Schemas
// ============================================================================

const StackTupleSchema = z.array(z.string()).length(2).nullable();

const TimeBucketAssetResponseSchema = z
  .object({
    id: z.array(z.string()).describe('Array of asset IDs in the time bucket'),
    inAlbum: z.array(z.boolean()).optional().describe('Membership in the requested readable album, aligned with id'),
    startCursor: z
      .string()
      .nullable()
      .optional()
      .describe('First page cursor; a calendar asset ID or an ordered cursor'),
    endCursor: z.string().nullable().optional().describe('Last page cursor; a calendar asset ID or an ordered cursor'),
    position: z
      .array(doubleValue())
      .optional()
      .describe(
        "Each asset's place in the album's custom order (lowest first), aligned with id. Returned only for sort=custom; place an album's text cards by comparing their position",
      ),
    ownerId: z.array(z.string()).describe('Array of owner IDs for each asset'),
    ratio: z.array(doubleValue()).describe('Array of aspect ratios (width/height) for each asset'),
    isFavorite: z.array(z.boolean()).describe('Array indicating whether each asset is favorited'),
    visibility: z
      .array(AssetVisibilitySchema)
      .describe('Array of visibility statuses for each asset (e.g., ARCHIVE, TIMELINE, HIDDEN, LOCKED)'),
    isTrashed: z.array(z.boolean()).describe('Array indicating whether each asset is in the trash'),
    isOffline: z
      .array(z.boolean())
      .optional()
      .describe('Array indicating whether each asset is offline (its file is missing from an external library)'),
    isImage: z.array(z.boolean()).describe('Array indicating whether each asset is an image (false for videos)'),
    dateAccuracy: z
      .array(z.string().nullable())
      .nullish()
      .describe(
        'For each asset, `year` or `decade` when only that much of its capture date is known, else null. The whole array is null or absent when no asset here has one',
      ),
    thumbhash: z
      .array(z.string().nullable())
      .describe('Array of BlurHash strings for generating asset previews (base64 encoded)'),
    createdAt: z
      .array(z.string())
      .describe('Array of UTC timestamps when each asset was originally uploaded to Frameleaf'),
    fileCreatedAt: z.array(z.string()).describe('Array of file creation timestamps in UTC'),
    localOffsetHours: z
      .array(doubleValue())
      .describe(
        "Array of UTC offset hours at the time each photo was taken. Positive values are east of UTC, negative values are west of UTC. Values may be fractional (e.g., 5.5 for +05:30, -9.75 for -09:45). Applying this offset to 'fileCreatedAt' will give you the time the photo was taken from the photographer's perspective.",
      ),
    duration: z
      .array(z.int32().min(0).nullable())
      .describe('Array of video/gif durations in milliseconds (null for static images)'),
    versionCount: z
      .array(z.int32().min(0))
      .optional()
      .describe(
        'For an album made from a folder that shows each photo once: how many versions stand behind each photo, itself included (0 or 1 when it has no others), aligned with id',
      ),
    stack: z
      .array(StackTupleSchema)
      .optional()
      .describe('Array of stack information as [stackId, assetCount] tuples (null for non-stacked assets)'),
    projectionType: z
      .array(z.string().nullable())
      .describe('Array of projection types for 360° content (e.g., "EQUIRECTANGULAR", "CUBEFACE", "CYLINDRICAL")'),
    livePhotoVideoId: z
      .array(z.string().nullable())
      .describe('Array of live photo video asset IDs (null for non-live photos)'),
    lockReason: z
      .array(AssetLockReasonSchema.nullable())
      .optional()
      .describe(
        'Why each asset is locked, or null when it is not. Returned with visibility LOCKED and for the timeline of an elevated owner, which reveals their marked and detected items',
      ),
    hiddenByRules: z
      .array(z.boolean())
      .optional()
      .describe(
        'Whether each asset is your own and hidden from everyone else by your Locked rules, so it is never shared, sent or cast. Only returned to a session that has entered the PIN and has such rules',
      ),
    rating: z
      .array(z.int32().min(-1).max(5).nullable())
      .optional()
      .describe(
        'Array of star ratings from EXIF (-1 rejected, 0 unrated, 1-5 stars; null when unknown). Omitted for shared links that hide EXIF',
      ),
    originalFileName: z
      .array(z.string())
      .optional()
      .describe('Array of original file names. Omitted for shared links that hide EXIF'),
    width: z
      .array(z.int32().nullable())
      .optional()
      .describe('Array of widths in pixels (null when unknown). Omitted for shared links that hide EXIF'),
    height: z
      .array(z.int32().nullable())
      .optional()
      .describe('Array of heights in pixels (null when unknown). Omitted for shared links that hide EXIF'),
    fileSizeInByte: z
      .array(z.int().nullable())
      .optional()
      .describe('Array of file sizes in bytes (null when unknown). Omitted for shared links that hide EXIF'),
    city: z.array(z.string().nullable()).optional().describe('Array of city names extracted from EXIF GPS data'),
    country: z.array(z.string().nullable()).optional().describe('Array of country names extracted from EXIF GPS data'),
    aiContent: z
      .array(z.string().nullable())
      .nullish()
      .describe(
        "Array of AI Content Credentials markers ('generated', 'edited', 'generated-unconfirmed', 'edited-unconfirmed', or null). Omitted for shared links that hide EXIF; null when no asset in the page has one",
      ),
    latitude: z
      .array(doubleValue().nullable())
      .optional()
      .describe('Array of latitude coordinates extracted from EXIF GPS data'),
    longitude: z
      .array(doubleValue().nullable())
      .optional()
      .describe('Array of longitude coordinates extracted from EXIF GPS data'),
  })
  .meta({ id: 'TimeBucketAssetResponseDto' });

const TimeBucketsResponseSchema = z
  .object({
    timeBucket: z
      .string()
      .describe(
        'Start of the calendar period in YYYY-MM-DD format; sorted asset lookups return the synthetic value 1970-01-01',
      )
      .meta({ example: '2024-01-01' }),
    count: z
      .int()
      .describe(
        'Number of assets in this calendar page when pageSize is supplied, or in the whole bucket otherwise. Sorted asset lookups return the located page’s asset count',
      )
      .meta({ example: 42 }),
    page: z
      .int()
      .min(0)
      .optional()
      .describe(
        'Zero-based page within this calendar month; for sorted asset lookups, the page in the flat sorted timeline, retrieved through GET /timeline/ordered with skip = page * pageSize and take = pageSize, with the same sort and filters',
      ),
    after: z.uuid().nullable().optional().describe('Opaque anchor immediately before this page'),
    firstAssetId: z.uuid().optional().describe('First asset in the page snapshot'),
    lastAssetId: z.uuid().optional().describe('Last asset in the page snapshot'),
    days: z
      .array(z.object({ day: z.int().min(1).max(31), count: z.int().min(1) }))
      .optional()
      .describe('Whole-day counts for the calendar days represented in this page'),
  })
  .meta({ id: 'TimeBucketsResponseDto' });

const TimelineHighlightResponseSchema = z
  .object({
    timeBucket: z
      .string()
      .describe('First day of the year or month in YYYY-MM-DD format, as in GET /timeline/buckets')
      .meta({ example: '2024-01-01' }),
    count: z.int().min(0).describe('Number of assets in this year or month, the same as the time buckets report'),
    keyAssetId: z
      .string()
      .nullable()
      .describe('Key photo: highest Best Photos score, then highest star rating, then most recent capture'),
    highlightAssetIds: z
      .array(z.string())
      .describe('The next best assets in capture order (month cards only), never including the key photo'),
    places: z
      .array(z.string())
      .describe(
        'Up to three most frequent places (city, else state, else country), busiest first. Empty when the viewer may not see locations',
      ),
  })
  .meta({ id: 'TimelineHighlightResponseDto' });

const TimelineDatesToCheckResponseSchema = z
  .object({
    count: z.int().min(0).describe('Photos whose date cannot be right'),
    years: z
      .array(z.int())
      .describe('The years those dates claim, oldest first, for one short sentence ("1970 and 2031")'),
    timeBuckets: z
      .array(z.string())
      .describe(
        'The months those dates claim, as GET /timeline/buckets names them and in the order asked for. Read the photos of each with GET /timeline/bucket and datesToCheck=only',
      )
      .meta({ example: ['2031-06-01', '1970-01-01'] }),
    pages: z
      .array(TimeBucketsResponseSchema)
      .optional()
      .describe(
        'With pageSize: the calendar pages of these photos, in the order asked for. Read each with GET /timeline/bucket, datesToCheck=only and the page options',
      ),
  })
  .meta({ id: 'TimelineDatesToCheckResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class TimeBucketDto extends createZodDto(TimeBucketSchema) {}
export class TimeBucketAssetDto extends createZodDto(TimeBucketAssetSchema) {}
export class TimelineOrderedDto extends createZodDto(TimelineOrderedSchema) {}
export class TimeBucketAssetResponseDto extends createZodDto(TimeBucketAssetResponseSchema) {}
export class TimeBucketsResponseDto extends createZodDto(TimeBucketsResponseSchema) {}
export class TimelineHighlightsDto extends createZodDto(TimelineHighlightsSchema) {}
export class TimelineHighlightResponseDto extends createZodDto(TimelineHighlightResponseSchema) {}
export class TimelineDatesToCheckDto extends createZodDto(TimelineDatesToCheckQuerySchema) {}
export class TimelineDatesToCheckResponseDto extends createZodDto(TimelineDatesToCheckResponseSchema) {}
