import { IANAZone } from 'luxon';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { HistoryBuilder } from 'src/decorators.js';
import { AssetMetadataUpsertItemSchema } from 'src/dtos/asset.dto.js';
import { ApiCustomExtension, AssetVisibilitySchema, LibraryScopeSchema } from 'src/enum.js';
import { JsonParsed, isoDatetimeToDate, stringToBool } from 'src/validation.js';

// ============================================================================
// Enums & Normalization Helpers
// ============================================================================

export enum AssetMediaSize {
  Original = 'original',
  /** Full-sized derivative converted from RAW/HIF, or the original image itself. */
  FULLSIZE = 'fullsize',
  PREVIEW = 'preview',
  THUMBNAIL = 'thumbnail',
}

export enum UploadFieldName {
  ASSET_DATA = 'assetData',
  SIDECAR_DATA = 'sidecarData',
  PROFILE_DATA = 'file',
}

const AssetMediaSizeSchema = z.enum(AssetMediaSize).describe('Asset media size').meta({ id: 'AssetMediaSize' });

const HMS_DURATION_REGEX = /^(\d{1,6}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;
const MAX_DURATION_INPUT_LENGTH = 64;

/** Converts bounded `hh:mm:ss[.SSSSSS]` duration strings into integer milliseconds for legacy upload clients. */
const parseDurationMilliseconds = (value: unknown): unknown => {
  if (typeof value !== 'string' || value.length > MAX_DURATION_INPUT_LENGTH) {
    return value;
  }

  const match = HMS_DURATION_REGEX.exec(value);
  if (!match) {
    return value;
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const milliseconds = match[4] ? Number(match[4].padEnd(3, '0').slice(0, 3)) : 0;
  return hours * 3_600_000 + minutes * 60_000 + seconds * 1000 + milliseconds;
};

// ============================================================================
// Media Retrieval & Playback Option Schemas
// ============================================================================

const AssetMediaOptionsSchema = z
  .object({
    size: AssetMediaSizeSchema.optional().meta(
      new HistoryBuilder()
        .updated('v3', "Specifying 'original' is deprecated. Use the original endpoint directly instead")
        .getExtensions(),
    ),
    edited: stringToBool.default(false).optional().describe('Return edited asset if available'),
    c: z
      .string()
      .optional()
      .describe("Cache version: the asset's current thumbhash. A matching thumbnail is served as immutable."),
    faceSource: stringToBool.optional().describe('Return the ordinary edited preview used for face coordinates'),
    dynamicRange: z
      .enum(['auto', 'sdr', 'hdr'])
      .optional()
      .describe(
        'Defaults to compatible SDR. Auto prefers an available HDR derivative; explicit HDR fails when unavailable.',
      ),
  })
  .meta({ id: 'AssetMediaOptionsDto' });

const AssetPlaybackOptionsSchema = z
  .object({
    edited: stringToBool
      .default(true)
      .optional()
      .describe(
        "Play the edited version when one exists (default). false plays the unedited source for the asset's owner, as the quick editor needs; everyone else is always given the edited version",
      ),
  })
  .meta({ id: 'AssetPlaybackOptionsDto' });

// ============================================================================
// Upload & Bulk Check Schemas
// ============================================================================

const AssetMediaBaseSchema = z.object({
  fileCreatedAt: isoDatetimeToDate.describe('File creation date'),
  fileModifiedAt: isoDatetimeToDate.describe('File modification date'),
  duration: z
    .preprocess(parseDurationMilliseconds, z.coerce.number().int().min(0))
    .optional()
    .describe('Duration in milliseconds (for videos)'),
  filename: z.string().optional().describe('Filename'),
  // Binary multipart fields are documented for OpenAPI/SDK generation and validated in the controller.
  [UploadFieldName.ASSET_DATA]: z
    .any()
    .optional()
    .describe('Asset file data')
    .meta({ type: 'string', format: 'binary', [ApiCustomExtension.Required]: true }),
});

const AssetMediaCreateSchema = AssetMediaBaseSchema.extend({
  libraryScope: LibraryScopeSchema.optional().describe('Workspace membership; defaults to personal'),
  isFavorite: stringToBool.optional().describe('Mark as favorite'),
  visibility: AssetVisibilitySchema.optional(),
  livePhotoVideoId: z.uuidv4().optional().describe('Live photo video ID'),
  metadata: JsonParsed.pipe(z.array(AssetMetadataUpsertItemSchema)).optional().describe('Asset metadata items'),
  timeZone: z
    .string()
    .refine((zone) => IANAZone.isValidZone(zone), 'Unknown time zone')
    .optional()
    .describe(
      "FL-2055: the uploader's IANA time zone. A file with no date of its own is dated in it, so an evening upload keeps its local day. A date or zone in the file wins",
    ),
  uploaderName: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe(
      "FL-887: through a shared link that asks for it, the visitor's name, shown to the link's owner beside what they added. Ignored otherwise",
    ),
  [UploadFieldName.SIDECAR_DATA]: z
    .any()
    .optional()
    .describe('Sidecar file data')
    .meta({ type: 'string', format: 'binary' }),
}).meta({ id: 'AssetMediaCreateDto' });

const AssetBulkUploadCheckItemSchema = z
  .object({
    id: z.string().describe('Client-side identifier echoed in the response to match results to inputs (e.g. filename)'),
    checksum: z
      .string()
      .describe(
        'Base64 or hex encoded checksum. SHA-256 (32 bytes / 64 hex / 44 base64) for new uploads; SHA-1 (20 bytes / 40 hex / 28 base64) accepted for legacy assets.',
      ),
  })
  .meta({ id: 'AssetBulkUploadCheckItem' });

const AssetBulkUploadCheckSchema = z
  .object({
    assets: z.array(AssetBulkUploadCheckItemSchema).describe('Assets to check'),
  })
  .meta({ id: 'AssetBulkUploadCheckDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class AssetMediaOptionsDto extends createZodDto(AssetMediaOptionsSchema) {}
export class AssetPlaybackOptionsDto extends createZodDto(AssetPlaybackOptionsSchema) {}
export class AssetMediaCreateDto extends createZodDto(AssetMediaCreateSchema) {}
export class AssetBulkUploadCheckDto extends createZodDto(AssetBulkUploadCheckSchema) {}
