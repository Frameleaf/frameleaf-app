import { DateTime } from 'luxon';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { HistoryBuilder } from 'src/decorators.js';
import { BulkIdsSchema } from 'src/dtos/asset-ids.response.dto.js';
import { AssetResponseSchema } from 'src/dtos/asset-response.dto.js';
import {
  AssetType,
  AssetVisibilitySchema,
  EnrichmentStaleReasonSchema,
  LibraryScopeSchema,
  LibraryViewScopeSchema,
} from 'src/enum.js';
import { AssetStats } from 'src/repositories/asset.repository.js';
import { PHOTOGRAPHY_INTAKE_CREDITS_KEY } from 'src/utils/capture-details.js';
import {
  DATE_ACCURACIES,
  DATE_DETAILS,
  MIN_APPROXIMATE_YEAR,
  getCaptureYear,
  getMonthStart,
  isApproximateYear,
} from 'src/utils/date.js';
import { BOARDS_LIBRARY_KEY } from 'src/utils/library-scope.js';
import { IsNotSiblingOf, isoDatetimeToDate, latitudeSchema, longitudeSchema, stringToBool } from 'src/validation.js';

// ============================================================================
// Constants, Enums & Reusable Field Builders
// ============================================================================

export const ASSET_INFO_BATCH_MAX = 200;

export enum AssetJobName {
  REFRESH_FACES = 'refresh-faces',
  REFRESH_METADATA = 'refresh-metadata',
  REFRESH_OCR = 'refresh-ocr',
  REGENERATE_THUMBNAIL = 'regenerate-thumbnail',
  TRANSCODE_VIDEO = 'transcode-video',
}

export enum AssetImageEnrichmentAction {
  RerunImageDescription = 'rerun-image-description',
  RerunNsfwDetection = 'rerun-nsfw-detection',
  AcceptNsfwResult = 'accept-nsfw-result',
  MarkNsfw = 'mark-nsfw',
  MarkSafe = 'mark-safe',
  ClearGeneratedDescription = 'clear-generated-description',
  ClearGeneratedTags = 'clear-generated-tags',
}

const EXPLICIT_ISO_DATE_PREFIX = /^(?:[+-]\d{6}|\d{4})(?:(?:-?\d{2}){1,2}|-?\d{3}|-?W\d{2}(?:-?\d)?)?(?:t|$)/iu;
const ISO_OFFSET_SUFFIX = /t.*(?:Z|[+-](\d{2})(?::?(\d{2}))?)$/iu;

const doubleField = () => z.number().meta({ format: 'double' });
const placeNameField = () => z.string().max(255).nullish();
const RESERVED_METADATA_KEYS = new Set([PHOTOGRAPHY_INTAKE_CREDITS_KEY, BOARDS_LIBRARY_KEY]);
/** Keys the server keeps for itself: clients never read, write or delete them. */
export const isReservedMetadataKey = (key: string) => RESERVED_METADATA_KEYS.has(key);

const metadataKeyField = () =>
  z
    .string()
    .refine((key) => !isReservedMetadataKey(key), 'Metadata key is reserved')
    .describe('Metadata key');

const isValidCaptureDate = (value: string): boolean => {
  if (!EXPLICIT_ISO_DATE_PREFIX.test(value)) {
    return false;
  }
  if (!DateTime.fromISO(value, { setZone: true, zone: 'UTC' }).isValid) {
    return false;
  }

  const [clockPart, zonePart] = value.split('[', 2);
  const offsetMatch = ISO_OFFSET_SUFFIX.exec(clockPart);
  if (!offsetMatch) {
    return true;
  }

  if (Number(offsetMatch[1] ?? 0) >= 24 || Number(offsetMatch[2] ?? 0) >= 60) {
    return false;
  }
  if (!zonePart) {
    return true;
  }

  const explicitTime = DateTime.fromISO(clockPart, { setZone: true, zone: 'UTC' });
  return explicitTime.setZone(zonePart.slice(0, -1)).offset === explicitTime.offset;
};

/** Explicit ISO capture date with optional UTC offset and bracketed IANA zone. */
export const captureDateSchema = z.string().refine(isValidCaptureDate, {
  message: 'Invalid capture date or time zone offset',
});

// ============================================================================
// Asset Update, Delete, Copy & Batch Retrieval Schemas
// ============================================================================

const UpdateAssetBaseSchema = z
  .object({
    libraryScope: LibraryScopeSchema.optional(),
    isFavorite: z.boolean().optional().describe('Mark as favorite'),
    visibility: AssetVisibilitySchema.optional(),
    dateTimeOriginal: captureDateSchema.optional().describe('Original date and time'),
    dateAccuracy: z
      .enum(DATE_ACCURACIES)
      .nullable()
      .optional()
      .describe(
        'With dateTimeOriginal: only its year (`year`) or its decade (`decade`) is known. The date is then stored as the start of that period, 1 January at midnight, and no time zone is applied. A dateTimeOriginal sent without it, or with null, is an exact date. Null on its own keeps the date and makes it exact.',
      ),
    dateDetail: z
      .enum(DATE_DETAILS)
      .nullable()
      .optional()
      .describe(
        'With dateAccuracy `year` only: `month` when the month is known too (the date is then stored as the 1st of that month, midnight UTC) or `about` when the year itself is a guess. Absent or null: the year is all that is known. Any other date edit clears it.',
      ),
    latitude: latitudeSchema
      .nullable()
      .optional()
      .describe('Latitude coordinate; null together with a null longitude removes the location'),
    longitude: longitudeSchema
      .nullable()
      .optional()
      .describe('Longitude coordinate; null together with a null latitude removes the location'),
    rating: z
      .int()
      .min(-1)
      .max(5)
      .nullish()
      .refine((value) => value !== 0, {
        error: 'Rating must be -1 (rejected), 1–5 (starred), or null (unrated); 0 is not valid',
      })
      .describe('Rating in range [1-5] (starred), -1 (rejected), or null (unrated)')
      .meta({
        ...new HistoryBuilder()
          .added('v1')
          .stable('v2')
          .updated('v3', 'Using 0 as a rating is no longer valid.')
          .getExtensions(),
      }),
    description: z.string().optional().describe('Asset description'),
    title: z.string().trim().max(500).nullable().optional().describe('Asset title'),
    artist: z.string().trim().max(500).nullable().optional().describe('Artist credit'),
    copyright: z.string().trim().max(500).nullable().optional().describe('Copyright notice'),
  })
  .refine(
    ({ latitude, longitude }) =>
      (latitude === undefined && longitude === undefined) ||
      (latitude === null && longitude === null) ||
      (typeof latitude === 'number' && typeof longitude === 'number'),
    { message: 'Latitude and longitude must be provided together, both as numbers or both as null' },
  )
  .refine(
    ({ dateDetail, dateTimeOriginal }) =>
      dateDetail !== 'month' || !dateTimeOriginal || getMonthStart(dateTimeOriginal) <= new Date().toISOString(),
    { message: 'A month is not after this one', path: ['dateTimeOriginal'] },
  )
  .refine(({ dateDetail, dateAccuracy }) => !dateDetail || dateAccuracy === 'year', {
    message: 'dateDetail goes with dateAccuracy year',
    path: ['dateDetail'],
  })
  .refine(({ dateAccuracy, dateTimeOriginal }) => !dateAccuracy || dateTimeOriginal !== undefined, {
    message: 'dateAccuracy needs a dateTimeOriginal in that year or decade',
    path: ['dateAccuracy'],
  })
  .refine(
    ({ dateAccuracy, dateTimeOriginal }) =>
      !dateAccuracy || !dateTimeOriginal || isApproximateYear(getCaptureYear(dateTimeOriginal), dateAccuracy),
    { message: `A year or decade is from ${MIN_APPROXIMATE_YEAR} to this year`, path: ['dateTimeOriginal'] },
  );

const AssetBulkUpdateBaseSchema = UpdateAssetBaseSchema.extend({
  ids: z.array(z.uuidv4()).describe('Asset IDs to update'),
  duplicateId: z.string().nullish().describe('Duplicate ID'),
  dateTimeRelative: z.int().optional().describe('Relative time offset in minutes'),
  timeZone: z.string().optional().describe('Time zone (IANA timezone)'),
});

const AssetBulkUpdateSchema = AssetBulkUpdateBaseSchema.pipe(
  IsNotSiblingOf(AssetBulkUpdateBaseSchema, 'dateTimeRelative', ['dateTimeOriginal', 'dateAccuracy', 'dateDetail']),
).meta({ id: 'AssetBulkUpdateDto' });

const UpdateAssetSchema = UpdateAssetBaseSchema.extend({
  livePhotoVideoId: z.uuidv4().nullish().describe('Live photo video ID'),
  city: placeNameField().describe('City name; kept over reverse geocoding until the item is moved again'),
  state: placeNameField().describe('State or region name; kept over reverse geocoding until the item is moved again'),
  country: placeNameField().describe('Country name; kept over reverse geocoding until the item is moved again'),
}).meta({ id: 'UpdateAssetDto' });

const AssetBulkDeleteSchema = BulkIdsSchema.extend({
  force: z.boolean().optional().describe('Force delete even if in use'),
  libraryScope: LibraryViewScopeSchema.optional().describe(
    'Where the delete was asked from. With `personal` and without `force`, an item of yours that also shows in Boards is taken out of Photos and stays in Boards instead of going to the trash, and one that is already only in Boards is left alone. A Live Photo video named without its still is left where it is and is not listed',
  ),
}).meta({ id: 'AssetBulkDeleteDto' });

const AssetBulkDeleteResponseSchema = z
  .object({
    keptInBoards: z
      .array(z.uuidv4())
      .describe(
        'The items this request took out of Photos and kept in Boards. An item that was already only in Boards is left alone and not listed',
      ),
  })
  .meta({ id: 'AssetBulkDeleteResponseDto' });

export const AssetIdsSchema = z
  .object({
    assetIds: z.array(z.uuidv4()).describe('Asset IDs'),
  })
  .meta({ id: 'AssetIdsDto' });

/** The web's field stops at 20,000; several merged notes may be longer than this, and can then only be shortened. */
export const MAX_NOTE_LENGTH = 100_000;

const AssetNoteSchema = z
  .object({ note: z.string().describe('The note; empty when there is none') })
  .meta({ id: 'AssetNoteDto' });

const AssetNoteUpdateSchema = z
  .object({
    note: z
      .string()
      .describe('The note; empty to remove it. At most 100,000 characters, or shorter than the note there is'),
    from: z
      .string()
      .optional()
      .describe('The note this one was made from. When the note is another by now, nothing is saved (409)'),
  })
  .meta({ id: 'AssetNoteUpdateDto' });

const AssetCopySchema = z
  .object({
    sourceId: z.uuidv4().describe('Source asset ID'),
    targetId: z.uuidv4().describe('Target asset ID'),
    sharedLinks: z.boolean().default(true).optional().describe('Copy shared links'),
    albums: z.boolean().default(true).optional().describe('Copy album associations'),
    sidecar: z.boolean().default(true).optional().describe('Copy sidecar file'),
    stack: z.boolean().default(true).optional().describe('Copy stack association'),
    favorite: z.boolean().default(true).optional().describe('Copy favorite status'),
  })
  .meta({ id: 'AssetCopyDto' });

const AssetDownloadOriginalSchema = z
  .object({
    edited: stringToBool
      .default(false)
      .optional()
      .describe(
        "Return the asset as it is shown: the owner's current develop version or the edited file when there is one, otherwise the original",
      ),
    format: z
      .enum(['sdr-jpeg', 'hdr-jpeg', 'hdr-heic', 'document-pdf', 'original', 'jpeg', 'web'])
      .optional()
      .describe(
        'Explicit still-image export or read-only document PDF; omission returns the original or selected edit. FL-826: original, jpeg (high-quality JPEG, full size) or web (JPEG, 2048 px on the long edge) download a photo in that format, of the version `edited` names; videos stay original. A shared link limited to web size always gets web for photos',
      ),
  })
  .meta({ id: 'AssetDownloadOriginalDto' });

const AssetInfoBatchSchema = z
  .object({
    ids: z
      .array(z.uuidv4())
      .min(1)
      .max(ASSET_INFO_BATCH_MAX)
      .describe(`Asset IDs to read, at most ${ASSET_INFO_BATCH_MAX}`),
  })
  .meta({ id: 'AssetInfoBatchDto' });

const AssetInfoBatchResponseSchema = z
  .object({
    assets: z
      .array(AssetResponseSchema)
      .describe(
        'Each requested asset the caller may read, as the single-asset read returns it, in request order; ids the caller may not read or that do not exist are left out',
      ),
  })
  .meta({ id: 'AssetInfoBatchResponseDto' });

const AssetCopyToLibrarySchema = z
  .object({
    assetIds: z.array(z.uuidv4()).min(1).max(1000).describe('Items to add to your library'),
    sharedLinkKey: z.string().min(1).max(200).optional().describe('The shared link the items were seen through'),
    sharedLinkSlug: z.string().min(1).max(200).optional().describe('The shared link the items were seen through'),
  })
  .meta({ id: 'AssetCopyToLibraryDto' });

const AssetCopyToLibraryItemSchema = z
  .object({
    sourceId: z.uuidv4().describe('The item that was added'),
    assetId: z.uuidv4().describe('Your own copy of it'),
  })
  .meta({ id: 'AssetCopyToLibraryItemDto' });

const AssetCopyToLibraryResponseSchema = z
  .object({
    added: z.array(AssetCopyToLibraryItemSchema).describe('Items now in your library'),
    alreadyInLibrary: z.array(z.uuidv4()).describe('Items your library already holds'),
    notAdded: z.array(z.uuidv4()).describe('Items that cannot be added, such as Locked ones'),
  })
  .meta({ id: 'AssetCopyToLibraryResponseDto' });

// ============================================================================
// Jobs, Image Enrichment & Statistics Schemas
// ============================================================================

const AssetJobNameSchema = z.enum(AssetJobName).describe('Job name').meta({ id: 'AssetJobName' });

const AssetJobsSchema = AssetIdsSchema.extend({
  name: AssetJobNameSchema,
}).meta({ id: 'AssetJobsDto' });

const AssetImageEnrichmentActionSchema = z
  .enum(AssetImageEnrichmentAction)
  .describe('Image enrichment repair action')
  .meta({ id: 'AssetImageEnrichmentAction' });

const AssetImageEnrichmentActionRequestSchema = z
  .object({
    action: AssetImageEnrichmentActionSchema,
  })
  .meta({ id: 'AssetImageEnrichmentActionRequestDto' });

const ImageEnrichmentReviewSchema = z
  .object({
    action: z.enum(['accepted', 'marked-safe', 'marked-nsfw']),
    isNsfw: z.boolean(),
    reviewedAt: z.string().describe('Review timestamp'),
    reviewedBy: z.string().describe('Reviewer user ID'),
  })
  .meta({ id: 'ImageEnrichmentReview' });

const ImageDescriptionEnrichmentResponseSchema = z
  .object({
    status: z.enum(['missing', 'success', 'failed', 'skipped']),
    modelName: z.string().optional(),
    updatedAt: z.string().optional(),
    error: z.string().optional(),
    skipReason: z.string().optional().describe('Machine-readable reason when status === "skipped"'),
    description: z.string().optional(),
    confidence: doubleField()
      .min(0)
      .max(1)
      .nullable()
      .optional()
      .describe(
        "The model's confidence in the description, 0 to 1, when the processing destination reported one; null otherwise",
      )
      .meta(new HistoryBuilder().added('v3.2.0').getExtensions()),
    tags: z.array(z.string()).optional(),
    objects: z.array(z.string()).optional(),
    people: z
      .array(
        z.object({
          count: z.number().int(),
          apparent_age_group: z.string(),
          activity: z.string(),
          confidence: z.string(),
        }),
      )
      .optional(),
    environment: z.string().optional(),
    visibleText: z.array(z.string()).optional(),
    context: z.string().optional(),
    appliedDescription: z.boolean(),
    appliedTags: z.boolean(),
    destinationId: z.string().optional().describe('The processing destination that generated the description'),
    staleReason: EnrichmentStaleReasonSchema.optional().describe(
      'Set when the generated description is out of date: the original was replaced, confirmed names changed, or the saved prompt changed',
    ),
  })
  .meta({ id: 'ImageDescriptionEnrichmentResponseDto' });

const NsfwDetectionEnrichmentResponseSchema = z
  .object({
    status: z.enum(['missing', 'success', 'failed']),
    modelName: z.string().optional(),
    updatedAt: z.string().optional(),
    error: z.string().optional(),
    isNsfw: z.boolean().optional(),
    effectiveIsNsfw: z.boolean(),
    score: doubleField().optional(),
    labels: z.record(z.string(), doubleField()).optional(),
    review: ImageEnrichmentReviewSchema.optional(),
    appliedTags: z.boolean(),
  })
  .meta({ id: 'NsfwDetectionEnrichmentResponseDto' });

const AssetImageEnrichmentResponseSchema = z
  .object({
    assetId: z.string().describe('Asset ID'),
    description: ImageDescriptionEnrichmentResponseSchema,
    nsfwDetection: NsfwDetectionEnrichmentResponseSchema,
  })
  .meta({ id: 'AssetImageEnrichmentResponseDto' });

const AssetStatsSchema = z
  .object({
    libraryScope: LibraryViewScopeSchema.optional(),
    visibility: AssetVisibilitySchema.optional(),
    isFavorite: stringToBool.optional().describe('Filter by favorite status'),
    isTrashed: stringToBool.optional().describe('Filter by trash status'),
  })
  .meta({ id: 'AssetStatsDto' });

const AssetStatsResponseSchema = z
  .object({
    images: z.int().describe('Number of images'),
    videos: z.int().describe('Number of videos'),
    total: z.int().describe('Total number of assets'),
  })
  .meta({ id: 'AssetStatsResponseDto' });

// ============================================================================
// Asset Metadata Schemas
// ============================================================================

const AssetAllMetadataResponseSchema = z
  .object({
    groups: z.array(
      z.object({
        name: z.string(),
        tags: z.array(z.object({ key: z.string(), value: z.string() })),
      }),
    ),
    truncated: z.boolean(),
  })
  .meta({ id: 'AssetAllMetadataResponseDto' });

const AssetMetadataRouteParamsSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    key: z.string().describe('Metadata key'),
  })
  .meta({ id: 'AssetMetadataRouteParams' });

export const AssetMetadataUpsertItemSchema = z
  .object({
    key: metadataKeyField(),
    value: z.record(z.string(), z.unknown()).describe('Metadata value (object)'),
  })
  .meta({ id: 'AssetMetadataUpsertItemDto' });

const AssetMetadataUpsertSchema = z
  .object({
    items: z.array(AssetMetadataUpsertItemSchema).describe('Metadata items to upsert'),
  })
  .meta({ id: 'AssetMetadataUpsertDto' });

const AssetMetadataBulkUpsertItemSchema = z
  .object({
    assetId: z.uuidv4().describe('Asset ID'),
    key: metadataKeyField(),
    value: z.record(z.string(), z.unknown()).describe('Metadata value (object)'),
  })
  .meta({ id: 'AssetMetadataBulkUpsertItemDto' });

const AssetMetadataBulkUpsertSchema = z
  .object({
    items: z.array(AssetMetadataBulkUpsertItemSchema).describe('Metadata items to upsert'),
  })
  .meta({ id: 'AssetMetadataBulkUpsertDto' });

const AssetMetadataBulkDeleteItemSchema = z
  .object({
    assetId: z.uuidv4().describe('Asset ID'),
    key: metadataKeyField(),
  })
  .meta({ id: 'AssetMetadataBulkDeleteItemDto' });

const AssetMetadataBulkDeleteSchema = z
  .object({
    items: z.array(AssetMetadataBulkDeleteItemSchema).describe('Metadata items to delete'),
  })
  .meta({ id: 'AssetMetadataBulkDeleteDto' });

const AssetMetadataResponseSchema = z
  .object({
    key: z.string().describe('Metadata key'),
    value: z.record(z.string(), z.unknown()).describe('Metadata value (object)'),
    updatedAt: isoDatetimeToDate.describe('Last update date'),
  })
  .meta({ id: 'AssetMetadataResponseDto' });

const AssetMetadataBulkResponseSchema = AssetMetadataResponseSchema.extend({
  assetId: z.uuidv4().describe('Asset ID'),
}).meta({ id: 'AssetMetadataBulkResponseDto' });

// ============================================================================
// DTO Classes & Mappers
// ============================================================================

export class AssetBulkUpdateDto extends createZodDto(AssetBulkUpdateSchema) {}
export class UpdateAssetDto extends createZodDto(UpdateAssetSchema) {}
export class AssetBulkDeleteDto extends createZodDto(AssetBulkDeleteSchema) {}
export class AssetBulkDeleteResponseDto extends createZodDto(AssetBulkDeleteResponseSchema) {}
export class AssetIdsDto extends createZodDto(AssetIdsSchema) {}
export class AssetJobsDto extends createZodDto(AssetJobsSchema) {}
export class AssetImageEnrichmentActionRequestDto extends createZodDto(AssetImageEnrichmentActionRequestSchema) {}
export class AssetImageEnrichmentResponseDto extends createZodDto(AssetImageEnrichmentResponseSchema) {}
export class AssetStatsDto extends createZodDto(AssetStatsSchema) {}
export class AssetStatsResponseDto extends createZodDto(AssetStatsResponseSchema) {}
export class AssetAllMetadataResponseDto extends createZodDto(AssetAllMetadataResponseSchema) {}
export class AssetMetadataRouteParams extends createZodDto(AssetMetadataRouteParamsSchema) {}
export class AssetMetadataUpsertDto extends createZodDto(AssetMetadataUpsertSchema) {}
export class AssetMetadataBulkUpsertDto extends createZodDto(AssetMetadataBulkUpsertSchema) {}
export class AssetMetadataBulkDeleteDto extends createZodDto(AssetMetadataBulkDeleteSchema) {}
export class AssetMetadataResponseDto extends createZodDto(AssetMetadataResponseSchema) {}
export class AssetMetadataBulkResponseDto extends createZodDto(AssetMetadataBulkResponseSchema) {}
export class AssetNoteDto extends createZodDto(AssetNoteSchema) {}
export class AssetNoteUpdateDto extends createZodDto(AssetNoteUpdateSchema) {}
export class AssetCopyDto extends createZodDto(AssetCopySchema) {}
export class AssetDownloadOriginalDto extends createZodDto(AssetDownloadOriginalSchema) {}
export class AssetInfoBatchDto extends createZodDto(AssetInfoBatchSchema) {}
export class AssetInfoBatchResponseDto extends createZodDto(AssetInfoBatchResponseSchema) {}
export class AssetCopyToLibraryDto extends createZodDto(AssetCopyToLibrarySchema) {}
export class AssetCopyToLibraryResponseDto extends createZodDto(AssetCopyToLibraryResponseSchema) {}

export const mapStats = (stats: AssetStats): AssetStatsResponseDto => ({
  images: stats[AssetType.Image],
  videos: stats[AssetType.Video],
  total: Object.values(stats).reduce((sum, count) => sum + count, 0),
});
