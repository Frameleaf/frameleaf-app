import { Selectable, ShallowDehydrateObject } from 'kysely';
import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import type { MaybeDehydrated } from 'src/types.js';
import type { PhotoLocationInsight } from 'src/utils/photo-locations.js';
import { AssetFace, AssetFile, Exif, Stack, Tag, User } from 'src/database.js';
import { HistoryBuilder } from 'src/decorators.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  AssetContentCredentialsSummaryDto,
  AssetContentCredentialsSummarySchema,
} from 'src/dtos/content-credentials.dto.js';
import { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import { ExifResponseSchema, hasGpsCoordinates, mapExif } from 'src/dtos/exif.dto.js';
import { ImageEncodingSchema, unknownImageEncoding } from 'src/dtos/image-encoding.dto.js';
import { LandmarkSummarySchema } from 'src/dtos/landmark.dto.js';
import { PartnerLockedEncryptionSchema, PartnerOriginSchema } from 'src/dtos/partner-origin.dto.js';
import { PersonResponseDto, PersonResponseSchema, mapPerson } from 'src/dtos/person.dto.js';
import { LocationInsightSchema } from 'src/dtos/photo-locations.dto.js';
import { TagResponseSchema, mapTag } from 'src/dtos/tag.dto.js';
import { UserResponseSchema, mapMember } from 'src/dtos/user.dto.js';
import {
  AssetFileType,
  AssetStatus,
  AssetType,
  AssetTypeSchema,
  AssetVisibility,
  AssetVisibilitySchema,
  ChecksumAlgorithm,
  LibraryScope,
  LibraryScopeSchema,
} from 'src/enum.js';
import { hexOrBufferToBase64 } from 'src/utils/bytes.js';
import { asDateTimeString } from 'src/utils/date.js';
import { displayPath } from 'src/utils/library-path.js';
import { effectiveVisibilityOf } from 'src/utils/locked.js';
import { mimeTypes } from 'src/utils/mime-types.js';

// ============================================================================
// Reusable Schema Fragments & Constants
// ============================================================================

const HDR_RENDITION_IDENTITY_REGEX = /^[a-f0-9]{64}$/;

const dateTimeStringField = () => z.string().meta({ format: 'date-time' });

const AssetImageRenditionsSchema = z.object({
  sdrPreview: z.boolean(),
  sdrFullsize: z.boolean(),
  hdrPreview: z.boolean(),
  hdrFullsize: z.boolean(),
});

const AssetStackResponseSchema = z
  .object({
    id: z.uuidv4().describe('Stack ID'),
    primaryAssetId: z.uuidv4().describe('Primary asset ID'),
    assetCount: z.int().min(0).describe('Number of assets in stack'),
  })
  .meta({ id: 'AssetStackResponseDto' });

const AssetNamedPlaceSchema = z
  .object({
    id: z.uuidv4().describe('Place ID'),
    name: z.string().describe('The name you gave the place'),
  })
  .meta({ id: 'AssetNamedPlaceDto' });

const AssetFileProblemSchema = z
  .object({
    findingId: z.string().describe('The file problem to open, as the file problems list names it'),
    missing: z.boolean().describe('True when the original is gone; false when the file is damaged'),
  })
  .meta({ id: 'AssetFileProblemDto' });

// ============================================================================
// Response Schemas
// ============================================================================

const SanitizedAssetResponseSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    type: AssetTypeSchema,
    thumbhash: z
      .string()
      .describe(
        'Thumbhash for thumbnail generation (base64) also used as the c query param for thumbnail cache busting.',
      )
      .nullable(),
    originalMimeType: z.string().optional().describe('Original MIME type'),
    imageEncoding: ImageEncodingSchema.optional().describe(
      'Source image color encoding; unprocessed or unavailable evidence remains unknown',
    ),
    imageRenditions: AssetImageRenditionsSchema.optional().describe(
      'Available current still renditions; omitted when file evidence was not loaded',
    ),
    playbackCopy: z
      .boolean()
      .optional()
      .describe('Whether a video has a playback copy; omitted for photos and when file evidence was not loaded'),
    localDateTime: dateTimeStringField().describe(
      'The local date and time when the photo/video was taken, derived from EXIF metadata. This represents the photographer\'s local time regardless of timezone, stored as a timezone-agnostic timestamp. Used for timeline grouping by "local" days and months.',
    ),
    dateAccuracy: z
      .string()
      .nullish()
      .describe(
        'Set when only the year (`year`) or the decade (`decade`) of the capture date is known; localDateTime is then the start of that period. Absent or null for an exact date. Other values may be added: treat an unknown one as approximate.',
      ),
    dateDetail: z
      .string()
      .nullish()
      .describe(
        'With dateAccuracy `year` only: `month` when the month is known too (localDateTime is then the 1st of it) or `about` when the year itself is a guess. Absent or null otherwise. Other values may be added: treat an unknown one as absent.',
      ),
    duration: z.int32().min(0).nullable().describe('Video/gif duration in milliseconds (null for static images)'),
    livePhotoVideoId: z.string().nullish().describe('Live photo video ID'),
    hasMetadata: z.boolean().describe('Whether asset has metadata'),
    width: z.int().min(0).nullable().describe('Asset width'),
    height: z.int().min(0).nullable().describe('Asset height'),
  })
  .meta({ id: 'SanitizedAssetResponseDto' });

export const AssetResponseSchema = SanitizedAssetResponseSchema.extend(
  z.object({
    createdAt: dateTimeStringField().describe('The UTC timestamp when the asset was originally uploaded to Frameleaf.'),
    ownerId: z.uuidv4().describe('Owner user ID'),
    owner: UserResponseSchema.optional(),
    landmarks: z
      .array(LandmarkSummarySchema)
      .optional()
      .describe(
        'Recorded and inferred landmarks, with recorded locations first. Included in single and batch asset-info responses.',
      ),
    namedPlace: AssetNamedPlaceSchema.nullable()
      .optional()
      .describe(
        'Your own named place the item was taken in (the nearest centre where several hold it); null when none does. Only in single asset-info responses, only for the signed-in person, never through a shared link.',
      ),
    origin: PartnerOriginSchema.optional().describe(
      'Present on your own asset when partner sharing copied it from another library (GET /assets/{id})',
    ),
    lockedEncryption: PartnerLockedEncryptionSchema.optional().describe(
      "Present on your own Locked copy of a partner's item when the partner encrypted its files (GET /assets/{id})",
    ),
    icloudAddedBy: z
      .string()
      .optional()
      .describe(
        "Set on GET and PUT /assets/{id} only (not the batch reads), on your own photo from an iCloud Shared Library when it can be told: 'me' when your connected Apple account added it, 'other' when another member did. iCloud gives no names.",
      ),
    fileProblem: AssetFileProblemSchema.nullable()
      .optional()
      .describe(
        "Set on GET /assets/{id} only, for the photo's owner or an administrator: the file problem that needs attention on this photo. Null when there is none.",
      ),
    libraryId: z
      .uuidv4()
      .nullish()
      .describe('Library ID')
      .meta(new HistoryBuilder().added('v1').deprecated('v1').getExtensions()),
    originalPath: z.string().describe('Original file path'),
    originalFileName: z.string().describe('Original file name'),
    fileCreatedAt: dateTimeStringField().describe(
      'The actual UTC timestamp when the file was created/captured, preserving timezone information. This is the authoritative timestamp for chronological sorting within timeline groups. Combined with timezone data, this can be used to determine the exact moment the photo was taken.',
    ),
    fileModifiedAt: dateTimeStringField().describe(
      'The UTC timestamp when the file was last modified on the filesystem. This reflects the last time the physical file was changed, which may be different from when the photo was originally taken.',
    ),
    updatedAt: dateTimeStringField().describe(
      'The UTC timestamp when the asset record was last updated in the database. This is automatically maintained by the database and reflects when any field in the asset was last modified.',
    ),
    isFavorite: z.boolean().describe('Is favorite'),
    isArchived: z.boolean().describe('Is archived'),
    isTrashed: z.boolean().describe('Is trashed'),
    isOffline: z.boolean().describe('Is offline'),
    visibility: AssetVisibilitySchema,
    hiddenByRules: z
      .boolean()
      .optional()
      .describe(
        'True for your own item that your Locked rules (people, pets or tags marked Locked) hide from everyone else: it is never put in a shared link, sent or cast. Only told to a session that has entered the PIN',
      ),
    partnerLocked: z
      .boolean()
      .optional()
      .describe(
        "True for your own Locked copy of a partner's item: it cannot be printed or added to a book or calendar. Only told to a session that has entered the PIN",
      ),
    libraryScope: LibraryScopeSchema.optional(),
    exifInfo: ExifResponseSchema.optional(),
    contentCredentials: AssetContentCredentialsSummarySchema.optional().describe(
      'Validated C2PA Content Credentials summary when embedded in the original file. Omitted on shared links that hide metadata.',
    ),
    locationInsight: LocationInsightSchema.optional(),
    tags: z.array(TagResponseSchema).optional(),
    people: z.array(PersonResponseSchema).optional(),
    checksum: z
      .string()
      .describe(
        'Base64-encoded file checksum. SHA-256 (44 chars) for assets uploaded after the SHA-256 transition; SHA-1 (28 chars) for legacy assets. Use the asset `checksumAlgorithm` field to disambiguate when length-based detection is insufficient.',
      ),
    stack: AssetStackResponseSchema.nullish(),
    duplicateId: z.uuid().nullish().describe('Duplicate group ID'),
    resized: z
      .boolean()
      .optional()
      .describe('Is resized')
      .meta(new HistoryBuilder().added('v1').deprecated('v1.113.0').getExtensions()),
    isEdited: z
      .boolean()
      .describe('Is edited')
      .meta(new HistoryBuilder().added('v2.5.0').beta('v2.5.0').getExtensions()),
  }).shape,
).meta({ id: 'AssetResponseDto' });

// ============================================================================
// DTO Classes & Mapper Input Types
// ============================================================================

export class SanitizedAssetResponseDto extends createZodDto(SanitizedAssetResponseSchema) {}
export class AssetResponseDto extends createZodDto(AssetResponseSchema) {}

export type MapAsset = {
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  id: string;
  updateId: string;
  status: AssetStatus;
  checksum: Buffer<ArrayBufferLike>;
  checksumAlgorithm: ChecksumAlgorithm;
  duplicateId: string | null;
  duration: number | null;
  edits?: ShallowDehydrateObject<AssetEditActionItem>[];
  exifInfo?: ShallowDehydrateObject<Selectable<Exif>> | null;
  contentCredentials?: AssetContentCredentialsSummaryDto | null;
  locationInsight?: PhotoLocationInsight | null;
  faces?: ShallowDehydrateObject<AssetFace>[];
  fileCreatedAt: Date;
  fileModifiedAt: Date;
  files?: ShallowDehydrateObject<AssetFile>[];
  isExternal: boolean;
  isFavorite: boolean;
  isOffline: boolean;
  visibility: AssetVisibility;
  libraryScope?: LibraryScope;
  isLocked?: boolean | null;
  libraryId: string | null;
  livePhotoVideoId: string | null;
  localDateTime: Date;
  dateAccuracy?: string | null;
  dateDetail?: string | null;
  originalFileName: string;
  originalPath: string;
  libraryPath?: string | null;
  owner?: ShallowDehydrateObject<User> | null;
  ownerId: string;
  stack?: (ShallowDehydrateObject<Stack> & { assets: Stack['assets'] }) | null;
  stackId: string | null;
  tags?: ShallowDehydrateObject<Tag>[];
  thumbhash: Buffer<ArrayBufferLike> | null;
  type: AssetType;
  width: number | null;
  height: number | null;
  isEdited: boolean;
  hasCurrentDevelop?: boolean;
};

export type AssetMapOptions = {
  stripMetadata?: boolean;
  withStack?: boolean;
  auth?: AuthDto;
  /** Viewer's personal favorite state for an item owned by another user in a shared album or space. */
  sharedFavorite?: boolean;
};

// ============================================================================
// Mapping Helpers & Main Mapper
// ============================================================================

const resolveImageEncoding = (entity: MaybeDehydrated<MapAsset>) =>
  entity.type === AssetType.Image ? (entity.exifInfo?.imageEncoding ?? unknownImageEncoding()) : undefined;

const resolveImageRenditions = (entity: MaybeDehydrated<MapAsset>) => {
  if (entity.type !== AssetType.Image || !entity.files || entity.hasCurrentDevelop !== false) {
    return;
  }

  const files = entity.files;
  const hasRendition = (fileType: AssetFileType, requireHdrIdentity = false) =>
    files.some(
      (file) =>
        file.type === fileType &&
        file.isEdited === entity.isEdited &&
        Boolean(file.path) &&
        (!requireHdrIdentity ||
          (Boolean(file.renditionIdentity) && HDR_RENDITION_IDENTITY_REGEX.test(file.renditionIdentity!))),
    );

  const webFriendlySdrOriginal =
    !entity.isEdited &&
    entity.exifInfo?.imageEncoding?.dynamicRange === 'sdr' &&
    mimeTypes.isWebSupportedImage(entity.originalPath);

  return {
    sdrPreview: hasRendition(AssetFileType.Preview),
    sdrFullsize: hasRendition(AssetFileType.FullSize) || webFriendlySdrOriginal,
    hdrPreview: hasRendition(AssetFileType.HdrPreview, true),
    hdrFullsize: hasRendition(AssetFileType.HdrFullSize, true),
  };
};

const resolvePlaybackCopy = (entity: MaybeDehydrated<MapAsset>): boolean | undefined =>
  entity.type === AssetType.Video && entity.files
    ? entity.files.some((file) => file.type === AssetFileType.EncodedVideo && Boolean(file.path))
    : undefined;

const collectUniquePeople = (faces?: MaybeDehydrated<AssetFace>[]): PersonResponseDto[] => {
  if (!faces?.length) {
    return [];
  }

  const byGroupId = new Map<string, PersonResponseDto>();
  for (const face of faces) {
    if (face.person && !byGroupId.has(face.person.personGroupId)) {
      byGroupId.set(face.person.personGroupId, mapPerson(face.person));
    }
  }
  return byGroupId.values().toArray();
};

const mapStackSummary = (stack?: Stack | null) => {
  if (!stack) {
    return null;
  }
  return {
    id: stack.id,
    primaryAssetId: stack.primaryAssetId,
    assetCount: stack.assetCount ?? stack.assets.length + 1,
  };
};

export function mapAsset(entity: MaybeDehydrated<MapAsset>, options: AssetMapOptions = {}): AssetResponseDto {
  const { stripMetadata = false, withStack = false } = options;
  const visibility = effectiveVisibilityOf(entity);
  const thumbhash = entity.thumbhash ? hexOrBufferToBase64(entity.thumbhash) : null;
  const originalMimeType = mimeTypes.lookup(entity.originalFileName);
  const dateAccuracy = entity.dateAccuracy ?? undefined;
  const dateDetail = entity.dateAccuracy === 'year' ? (entity.dateDetail ?? undefined) : undefined;
  const imageEncoding = resolveImageEncoding(entity);
  const imageRenditions = resolveImageRenditions(entity);
  const playbackCopy = resolvePlaybackCopy(entity);

  if (stripMetadata) {
    const sanitized: SanitizedAssetResponseDto = {
      id: entity.id,
      type: entity.type,
      originalMimeType,
      thumbhash,
      localDateTime: asDateTimeString(entity.localDateTime),
      dateAccuracy,
      dateDetail,
      duration: entity.duration,
      livePhotoVideoId: entity.livePhotoVideoId,
      imageEncoding,
      imageRenditions,
      playbackCopy,
      hasMetadata: false,
      width: entity.width,
      height: entity.height,
    };
    return sanitized as AssetResponseDto;
  }

  const exifInfo = entity.exifInfo ? mapExif(entity.exifInfo) : undefined;
  if (exifInfo && options.auth?.sharedLink) {
    delete exifInfo.artist;
  }

  const isFavorite =
    !options.auth?.sharedLink &&
    (options.auth?.user.id === entity.ownerId ? entity.isFavorite : Boolean(options.sharedFavorite));

  return {
    id: entity.id,
    createdAt: asDateTimeString(entity.createdAt),
    ownerId: entity.ownerId,
    owner: entity.owner ? mapMember(entity.owner) : undefined,
    libraryId: entity.libraryId,
    type: entity.type,
    originalPath: displayPath(entity),
    originalFileName: entity.originalFileName,
    originalMimeType,
    thumbhash,
    fileCreatedAt: asDateTimeString(entity.fileCreatedAt),
    fileModifiedAt: asDateTimeString(entity.fileModifiedAt),
    localDateTime: asDateTimeString(entity.localDateTime),
    dateAccuracy,
    dateDetail,
    updatedAt: asDateTimeString(entity.updatedAt),
    isFavorite,
    isArchived: visibility === AssetVisibility.Archive,
    isTrashed: Boolean(entity.deletedAt),
    visibility,
    libraryScope: entity.libraryScope,
    duration: entity.duration,
    exifInfo,
    ...(entity.contentCredentials && { contentCredentials: entity.contentCredentials }),
    locationInsight: hasGpsCoordinates(entity.exifInfo) ? (entity.locationInsight ?? undefined) : undefined,
    livePhotoVideoId: entity.livePhotoVideoId,
    tags: entity.tags?.map((tag) => mapTag(tag)),
    people: collectUniquePeople(entity.faces),
    checksum: hexOrBufferToBase64(entity.checksum)!,
    stack: withStack ? mapStackSummary(entity.stack) : undefined,
    isOffline: entity.isOffline,
    imageEncoding,
    imageRenditions,
    playbackCopy,
    hasMetadata: true,
    duplicateId: entity.duplicateId,
    resized: true,
    width: entity.width,
    height: entity.height,
    isEdited: entity.isEdited,
  };
}
