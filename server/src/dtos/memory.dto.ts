import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { Memory, MemoryExport } from 'src/database.js';
import { HistoryBuilder } from 'src/decorators.js';
import { AssetResponseSchema, mapAsset } from 'src/dtos/asset-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { PlaceNamesLocalizedSchema } from 'src/dtos/exif.dto.js';
import { LandmarkSummarySchema } from 'src/dtos/landmark.dto.js';
import { StudioExportResolutionSchema } from 'src/dtos/studio-export.dto.js';
import {
  AssetOrderWithRandomSchema,
  AssetTypeSchema,
  AssetVisibilitySchema,
  MediaOperationDestination,
  MemoryExportFormat,
  MemoryExportFormatSchema,
  MemoryExportStatus,
  MemoryExportStatusSchema,
  MemoryHighlightAudio,
  MemoryHighlightAudioSchema,
  MemoryShowLessKindSchema,
  MemoryType,
  MemoryTypeSchema,
} from 'src/enum.js';
import { hexOrBufferToBase64 } from 'src/utils/bytes.js';
import { asDateTimeString } from 'src/utils/date.js';
import { effectiveVisibilityOf } from 'src/utils/locked.js';
import {
  MEMORY_IMPORTANCE_TIERS,
  STUDIO_MOVIE_STYLE_TEMPLATES,
  scoreMemoryImportance,
} from 'src/utils/memory-importance.js';
import { isoDateToDate, isoDatetimeToDate, nonEmptyPartial, stringToBool } from 'src/validation.js';

// ============================================================================
// Reusable Schema Builders & Types
// ============================================================================

const yearField = (description: string) => z.int().min(1000).max(9999).describe(description);
const nonNegativeIntField = () => z.int().min(0);
const dateTimeStringField = () => z.string().meta({ format: 'date-time' });
const addedInV3Meta = () => new HistoryBuilder().added('v3').getExtensions();

export type MemoryCuration = {
  memoryId: string;
  hiddenAt: Date | null;
  title: string | null;
  assetOrder: string[] | null;
};

// ============================================================================
// Memory Payload Variant Schemas
// ============================================================================

const OnThisDaySchema = z
  .object({
    year: yearField('Year for on this day memory'),
    places: z
      .array(z.string())
      .optional()
      .describe('Cities the items the viewer can see were taken in, the one with the most items first'),
  })
  .meta({ id: 'OnThisDayDto' });

const StoryPlaceSchema = z
  .object({
    city: z.string().nullable().describe('City'),
    state: z.string().nullable().describe('State or region'),
    country: z.string().nullable().describe('Country'),
  })
  .meta({ id: 'MemoryStoryPlaceDto' });

const EventStorySchema = z
  .object({
    kind: z.literal('event_story').describe('Discriminator for an event story'),
    year: yearField('Year the event started'),
    startDate: z.string().describe("First local day of the event, 'yyyy-MM-dd'"),
    endDate: z.string().describe("Last local day of the event, 'yyyy-MM-dd'"),
    dayCount: z.int().min(1).describe('Number of distinct local days the event covers'),
    assetCount: nonNegativeIntField().describe('Number of assets the event held before the diversity pass'),
    place: StoryPlaceSchema.optional(),
    landmark: LandmarkSummarySchema.optional().describe(
      'The landmark the event was a visit to, when most of it was taken at one',
    ),
    title: z.string().optional().describe('Landmark name or place label for the event, when it has one'),
    holidayKind: z.string().optional().describe('Holiday identifier when the story captures a seasonal holiday'),
    storyCategory: z.string().optional().describe('Story grouping category such as trip, holiday, or backfill'),
    places: z.array(z.string()).optional().describe('Distinct cities or regions visited during the event'),
  })
  .meta({ id: 'EventStoryDto' });

const YearInReviewSchema = z
  .object({
    kind: z.literal('year_in_review').describe('Discriminator for a year in review recap'),
    year: yearField('Calendar year being recapped'),
    assetCount: nonNegativeIntField().describe('Number of assets captured that year'),
    monthCount: nonNegativeIntField().describe('Number of distinct months represented'),
  })
  .meta({ id: 'YearInReviewDto' });

const PetStorySchema = z
  .object({
    kind: z.literal('pet_story').describe('Discriminator for a pet story'),
    year: yearField('Year of the month'),
    month: z.string().describe("The owner's local month, 'yyyy-MM'"),
    petId: z.uuidv4().describe('The pet the story is about'),
    name: z.string().describe('The pet name'),
    species: z.string().describe('The pet species'),
    assetCount: nonNegativeIntField().describe('Confirmed photos of the pet that month, before the diversity pass'),
  })
  .meta({ id: 'PetStoryDto' });

const BirthdaySchema = z
  .object({
    kind: z.literal('birthday').describe('Discriminator for a birthday'),
    year: yearField('Year of this birthday'),
    date: z.string().describe("The birthday this year, 'yyyy-MM-dd'"),
    subject: z.enum(['person', 'pet']).describe("Whether the birthday is a person's or a pet's"),
    subjectId: z.uuidv4().describe("The owner's person or pet whose birthday it is"),
    name: z.string().describe('Their name when the memory was made'),
    age: nonNegativeIntField().nullable().describe('Age reached on this birthday'),
    inMemoriam: z
      .boolean()
      .optional()
      .describe(
        'True for a "Remembering {name}" memory (FL-864): the person has passed, so the memory shows no age. ' +
          'Absent or false for an ordinary birthday',
      ),
    deathAnniversary: z
      .boolean()
      .optional()
      .describe(
        'True when the memory marks the anniversary of the date of passing rather than the birthday (FL-864); ' +
          '`date` is then that anniversary. Always comes with `inMemoriam`',
      ),
  })
  .meta({ id: 'BirthdayMemoryDto' });

const PersonRecapSchema = z
  .object({
    kind: z.literal('person_recap').describe('Discriminator for a person or pet recap'),
    year: yearField('Calendar year being recapped'),
    subject: z.enum(['person', 'pet']).describe('Whether the recap is about a person or a pet'),
    subjectId: z.uuidv4().describe("The owner's person or pet"),
    name: z.string().describe('Their name when the memory was made'),
    assetCount: nonNegativeIntField().describe('Number of their photos and videos that year'),
  })
  .meta({ id: 'PersonRecapDto' });

// Union members carrying a required `kind` discriminator must precede the untagged OnThisDay shape.
const MemoryDataSchema = z
  .union([EventStorySchema, YearInReviewSchema, PetStorySchema, BirthdaySchema, PersonRecapSchema, OnThisDaySchema])
  .describe('Memory data')
  .meta({ id: 'MemoryData' });

type MemoryData = z.infer<typeof MemoryDataSchema>;

// ============================================================================
// Memory CRUD, Search, Preferences & Response Schemas
// ============================================================================

const MemorySearchSchema = z
  .object({
    id: z.uuidv4().optional().describe('Memory ID'),
    type: MemoryTypeSchema.optional(),
    for: isoDateToDate.optional().describe('Filter by date'),
    isTrashed: stringToBool.optional().describe('Include trashed memories'),
    isSaved: stringToBool.optional().describe('Filter by saved status'),
    isUpcoming: stringToBool.optional().describe('Filter by memories that have not been shown yet'),
    isHidden: stringToBool
      .optional()
      .describe('Only the memories the owner hid (true); hidden memories are left out otherwise')
      .meta(addedInV3Meta()),
    size: z.coerce.number().int().min(1).optional().describe('Number of memories to return'),
    page: z.coerce.number().int().min(1).optional().describe('Page number'),
    order: AssetOrderWithRandomSchema.optional(),
    includeSpaces: stringToBool
      .optional()
      .describe(
        'Also list memories made from shared spaces (`sourceSpace`), which hold other members’ items; left out otherwise',
      )
      .meta(addedInV3Meta()),
    slim: stringToBool
      .optional()
      .describe('Leave `assets` empty and list each item in `slimAssets` instead, for lists that only draw covers')
      .meta(addedInV3Meta()),
  })
  .meta({ id: 'MemorySearchDto' });

const MemoryUpdateSchema = nonEmptyPartial({
  isSaved: z.boolean().describe('Is memory saved'),
  seenAt: isoDatetimeToDate.describe('Date when memory was seen'),
  memoryAt: isoDatetimeToDate.describe('Memory date'),
  isHidden: z.boolean().describe('Hide the memory from the memories list; false restores it').meta(addedInV3Meta()),
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .nullable()
    .describe("The owner's own title for the memory; null returns to the generated one")
    .meta(addedInV3Meta()),
  assetOrder: z
    .array(z.uuidv4())
    .max(5000)
    .describe("The memory's items in the order the owner chose; items not listed follow in capture order")
    .meta(addedInV3Meta()),
}).meta({ id: 'MemoryUpdateDto' });

const MemoryCreateSchema = z
  .object({
    type: MemoryTypeSchema,
    data: MemoryDataSchema,
    memoryAt: isoDatetimeToDate.describe('Memory date'),
    assetIds: z.array(z.uuidv4()).optional().describe('Asset IDs to associate with memory'),
    isSaved: z.boolean().optional().describe('Is memory saved'),
    seenAt: isoDatetimeToDate.optional().describe('Date when memory was seen'),
    showAt: isoDatetimeToDate
      .optional()
      .describe('Date when memory should be shown')
      .meta(new HistoryBuilder().added('v2.6.0').stable('v2.6.0').getExtensions()),
    hideAt: isoDatetimeToDate
      .optional()
      .describe('Date when memory should be hidden')
      .meta(new HistoryBuilder().added('v2.6.0').stable('v2.6.0').getExtensions()),
  })
  .meta({ id: 'MemoryCreateDto' });

const MemoryStatisticsResponseSchema = z
  .object({
    total: z.int().describe('Total number of memories'),
    preparing: z
      .boolean()
      .optional()
      .describe(
        'The account has photos and no memories yet, and the overnight run has not happened since its first photo arrived',
      ),
  })
  .meta({ id: 'MemoryStatisticsResponseDto' });

const MemoryOccasionSchema = z
  .object({
    kind: z.string().describe("The occasion, for example 'mothers_day' or 'fathers_day'"),
    personId: z.uuidv4().describe('The person the memory is about'),
  })
  .meta({ id: 'MemoryOccasionDto' });

const MemoryRecapSchema = z
  .object({
    week: z.string().describe("The Monday the recapped week starts on, 'yyyy-MM-dd'"),
    generatedBy: z.string().describe("What wrote the recap's words; 'template' for the built-in wording"),
  })
  .meta({ id: 'MemoryRecapDto' });

const MemorySourceSpaceSchema = z
  .object({
    id: z.uuidv4().describe('Shared space ID'),
    name: z.string().describe('The shared space name'),
  })
  .meta({ id: 'MemorySourceSpaceDto' });

const MemoryOccasionsStatusSchema = z
  .object({
    hasParent: z.boolean().describe('Whether anyone has been added as a mother or father'),
  })
  .meta({ id: 'MemoryOccasionsStatusDto' });

const MemorySlimAssetSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    type: AssetTypeSchema,
    thumbhash: z.string().nullable().describe('Thumbhash (base64), also the thumbnail cache key'),
    fileCreatedAt: dateTimeStringField().describe('When the file was captured (UTC)'),
    localDateTime: dateTimeStringField().describe('Local date and time of capture'),
    width: nonNegativeIntField().nullable().describe('Asset width'),
    height: nonNegativeIntField().nullable().describe('Asset height'),
    visibility: AssetVisibilitySchema,
  })
  .meta({ id: 'MemorySlimAssetDto' });

const MemoryResponseSchema = z
  .object({
    id: z.uuidv4().describe('Memory ID'),
    createdAt: isoDatetimeToDate.describe('Creation date'),
    updatedAt: isoDatetimeToDate.describe('Last update date'),
    deletedAt: isoDatetimeToDate.optional().describe('Deletion date'),
    memoryAt: isoDatetimeToDate.describe('Memory date'),
    seenAt: isoDatetimeToDate.optional().describe('Date when memory was seen'),
    showAt: isoDatetimeToDate.optional().describe('Date when memory should be shown'),
    hideAt: isoDatetimeToDate.optional().describe('Date when memory should be hidden'),
    ownerId: z.uuidv4().describe('Owner user ID'),
    type: MemoryTypeSchema,
    data: MemoryDataSchema,
    isSaved: z.boolean().describe('Is memory saved'),
    isHidden: z.boolean().describe('Hidden by the owner; shown only in the hidden memories list').meta(addedInV3Meta()),
    title: z.string().nullable().describe("The owner's own title, when they set one").meta(addedInV3Meta()),
    occasion: MemoryOccasionSchema.optional()
      .describe("The occasion this memory was made for, such as Mother's Day")
      .meta(addedInV3Meta()),
    recap: MemoryRecapSchema.optional().describe('Set when this memory is a weekly recap').meta(addedInV3Meta()),
    assets: z.array(AssetResponseSchema).describe('The items; empty when the search asked for `slim`'),
    slimAssets: z
      .array(MemorySlimAssetSchema)
      .optional()
      .describe('The items in the same order, when the search asked for `slim`')
      .meta(addedInV3Meta()),
    sourceSpace: MemorySourceSpaceSchema.optional()
      .describe("The shared space this memory's items come from; absent for the owner's own memories")
      .meta(addedInV3Meta()),
    importanceScore: z
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe('Computed 0-100 importance score used to prioritize highlights and bento sizing')
      .meta(addedInV3Meta()),
    importanceTier: z
      .enum(MEMORY_IMPORTANCE_TIERS)
      .optional()
      .describe('Display tier derived from importanceScore: hero, feature, standard, or compact')
      .meta(addedInV3Meta()),
    templateId: z
      .enum(STUDIO_MOVIE_STYLE_TEMPLATES)
      .optional()
      .describe('Recommended Studio movie style template for this memory')
      .meta(addedInV3Meta()),
    favoriteCount: nonNegativeIntField()
      .optional()
      .describe('Number of favorite items in this memory')
      .meta(addedInV3Meta()),
    places: z
      .array(z.string())
      .optional()
      .describe('Distinct cities represented in this memory, most frequent first')
      .meta(addedInV3Meta()),
    studioMovieReady: z
      .boolean()
      .optional()
      .describe('Whether this memory is highlighted as a Made for you Studio movie candidate')
      .meta(addedInV3Meta()),
  })
  .meta({ id: 'MemoryResponseDto' });

const MemoryShowLessSchema = z
  .object({
    kind: MemoryShowLessKindSchema,
    value: z.string().trim().min(1).max(64).describe("A person or pet id, a date as 'MM-dd', or a memory type"),
  })
  .meta({ id: 'MemoryShowLessDto' });

const MemoryShowLessResponseSchema = z
  .object({
    kind: MemoryShowLessKindSchema,
    value: z.string().describe("A person or pet id, a date as 'MM-dd', or a memory type"),
    name: z.string().nullable().describe("The person's or pet's name, for person and pet rules"),
    createdAt: isoDatetimeToDate.describe('When the rule was added'),
  })
  .meta({ id: 'MemoryShowLessResponseDto' });

// ============================================================================
// Memory Export & Highlight Render Schemas
// ============================================================================

const MemoryHighlightDestinationSchema = z
  .enum([MediaOperationDestination.Local, MediaOperationDestination.Lan])
  .describe('Where the highlight renders: this server or another computer on your home network')
  .meta({ id: 'MemoryHighlightDestination' });

const MemoryHighlightOptionsSchema = z
  .object({
    lengthSeconds: z.int().min(15).max(300).optional().describe('Target length in seconds, 60 by default'),
    resolution: StudioExportResolutionSchema.optional().describe('Output resolution, 2160p by default'),
    audio: MemoryHighlightAudioSchema.optional().describe("Sound policy, each video's own sound by default"),
    destination: MemoryHighlightDestinationSchema.optional().describe('Where it renders, this server by default'),
    timeZone: z
      .string()
      .trim()
      .max(64)
      .optional()
      .describe(
        'Your time zone, such as `America/Edmonton`: when saved to the library, the highlight gets the date it has there. Server time zone when absent or unknown',
      ),
  })
  .meta({ id: 'MemoryHighlightOptionsDto' });

const MemoryHighlightSchema = z
  .object({
    lengthSeconds: z.int().describe('Target length in seconds'),
    resolution: StudioExportResolutionSchema,
    audio: MemoryHighlightAudioSchema,
    destination: MemoryHighlightDestinationSchema,
    progress: z.int().min(0).max(100).describe('Render progress, 0 to 100'),
    savedAssetId: z.uuidv4().nullable().describe('The library asset the highlight was saved as, once saved'),
  })
  .meta({ id: 'MemoryHighlightResponseDto' });

export type MemoryHighlightSettings = z.infer<typeof MemoryHighlightSchema>;

const MemoryExportCreateSchema = z
  .object({
    format: MemoryExportFormatSchema.optional().describe('Export format, defaults to an archive of the originals'),
    highlight: MemoryHighlightOptionsSchema.optional()
      .describe('Options for a `highlight` export')
      .meta(addedInV3Meta()),
  })
  .meta({ id: 'MemoryExportCreateDto' });

const MemoryExportSearchSchema = z
  .object({
    memoryId: z.uuidv4().optional().describe('Only return exports of this memory'),
  })
  .meta({ id: 'MemoryExportSearchDto' });

export const MemoryExportResponseSchema = z
  .object({
    id: z.uuidv4().describe('Export ID'),
    memoryId: z.uuidv4().describe('Memory the export was requested for'),
    ownerId: z.uuidv4().describe('Owner user ID'),
    title: z.string().describe("The memory's title when the export was requested"),
    format: MemoryExportFormatSchema,
    status: MemoryExportStatusSchema,
    assetCount: nonNegativeIntField().describe('Number of assets in the export'),
    processedAssets: nonNegativeIntField().describe('Number of assets written so far'),
    sizeInBytes: nonNegativeIntField().nullable().describe('Size of the finished archive'),
    error: z.string().nullable().describe('Failure reason, when the export failed'),
    isDownloadable: z.boolean().describe('Whether the archive can be downloaded right now'),
    createdAt: isoDatetimeToDate.describe('When the export was requested'),
    updatedAt: isoDatetimeToDate.describe('Last update date'),
    startedAt: isoDatetimeToDate.nullable().describe('When the worker picked the export up'),
    finishedAt: isoDatetimeToDate.nullable().describe('When the export reached a terminal state'),
    expiresAt: isoDatetimeToDate.nullable().describe('When the archive is deleted'),
    highlight: MemoryHighlightSchema.nullable()
      .describe('The highlight video settings and render state, for a `highlight` export')
      .meta(addedInV3Meta()),
  })
  .meta({ id: 'MemoryExportResponseDto' });

const MemoryStopResponseSchema = z
  .object({
    id: z.uuidv4().describe("The photo or video that shows the stop, the best of the memory's there"),
    latitude: z.number().meta({ format: 'double' }).describe("Latitude of the items' centre"),
    longitude: z.number().meta({ format: 'double' }).describe("Longitude of the items' centre"),
    city: z.string().nullable().describe('City name'),
    state: z.string().nullable().describe('State/Province name'),
    country: z.string().nullable().describe('Country name'),
    placeNamesLocalized: PlaceNamesLocalizedSchema.optional().describe(
      'City, state and country in the language of the signed-in account, when it is not English and one of them has a translation. Absent otherwise',
    ),
    startAt: z.string().meta({ format: 'date-time' }).describe('Local time of the first item there, encoded as UTC'),
    endAt: z.string().meta({ format: 'date-time' }).describe('Local time of the last item there, encoded as UTC'),
    assetIds: z.array(z.uuidv4()).describe("The memory's items there, in the order they were taken"),
  })
  .meta({ id: 'MemoryStopResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class MemorySearchDto extends createZodDto(MemorySearchSchema) {}
export class MemoryUpdateDto extends createZodDto(MemoryUpdateSchema) {}
export class MemoryCreateDto extends createZodDto(MemoryCreateSchema) {}
export class MemoryStatisticsResponseDto extends createZodDto(MemoryStatisticsResponseSchema) {}
export class MemoryResponseDto extends createZodDto(MemoryResponseSchema) {}
export class MemoryStopResponseDto extends createZodDto(MemoryStopResponseSchema) {}
export class MemoryOccasionsStatusDto extends createZodDto(MemoryOccasionsStatusSchema) {}
export class MemoryShowLessDto extends createZodDto(MemoryShowLessSchema) {}
export class MemoryShowLessResponseDto extends createZodDto(MemoryShowLessResponseSchema) {}
export class MemoryExportCreateDto extends createZodDto(MemoryExportCreateSchema) {}
export class MemoryHighlightOptionsDto extends createZodDto(MemoryHighlightOptionsSchema) {}
export class MemoryHighlightResponseDto extends createZodDto(MemoryHighlightSchema) {}
export class MemoryExportSearchDto extends createZodDto(MemoryExportSearchSchema) {}
export class MemoryExportResponseDto extends createZodDto(MemoryExportResponseSchema) {}

// ============================================================================
// Helpers & Mappers
// ============================================================================

const TERMINAL_EXPORT_STATUSES = new Set<MemoryExportStatus>([
  MemoryExportStatus.Ready,
  MemoryExportStatus.Failed,
  MemoryExportStatus.Cancelled,
]);

export const isTerminalExportStatus = (status: MemoryExportStatus): boolean => TERMINAL_EXPORT_STATUSES.has(status);

/** Reorders items so explicitly listed IDs come first and remaining items keep their original order. */
export const applyMemoryAssetOrder = <T extends { id: string }>(
  assets: T[],
  order: string[] | null | undefined,
): T[] => {
  if (!order?.length) {
    return assets;
  }

  const rankById = new Map<string, number>(order.map((id, index) => [id, index]));
  return assets
    .map((asset, index) => ({ asset, sortKey: rankById.get(asset.id) ?? order.length + index }))
    .sort((left, right) => left.sortKey - right.sortKey)
    .map(({ asset }) => asset);
};

/** Returns distinct city names ordered by descending item frequency, breaking ties by first occurrence. */
export const memoryPlaces = (assets: { city?: string | null }[]): string[] => {
  const frequencyByPlace = new Map<string, number>();
  for (const { city } of assets) {
    const normalized = city?.trim();
    if (normalized) {
      frequencyByPlace.set(normalized, (frequencyByPlace.get(normalized) ?? 0) + 1);
    }
  }
  return [...frequencyByPlace].toSorted((a, b) => b[1] - a[1]).map(([place]) => place);
};

export const mapMemoryHighlight = (value: unknown): MemoryHighlightSettings => {
  const raw = (value ?? {}) as Partial<MemoryHighlightSettings>;
  const clampedProgress = typeof raw.progress === 'number' ? Math.round(Math.min(100, Math.max(0, raw.progress))) : 0;

  return {
    lengthSeconds: typeof raw.lengthSeconds === 'number' ? raw.lengthSeconds : 60,
    resolution: raw.resolution ?? '2160p',
    audio: raw.audio === MemoryHighlightAudio.Silent ? MemoryHighlightAudio.Silent : MemoryHighlightAudio.Original,
    destination:
      raw.destination === MediaOperationDestination.Lan
        ? MediaOperationDestination.Lan
        : MediaOperationDestination.Local,
    progress: clampedProgress,
    savedAssetId: typeof raw.savedAssetId === 'string' ? raw.savedAssetId : null,
  };
};

export const mapMemoryExport = (entity: MemoryExport): MemoryExportResponseDto => ({
  id: entity.id,
  memoryId: entity.memoryId,
  ownerId: entity.ownerId,
  title: entity.title,
  format: entity.format as MemoryExportFormat,
  status: entity.status as MemoryExportStatus,
  assetCount: entity.assetCount,
  processedAssets: entity.processedAssets,
  sizeInBytes: entity.sizeInBytes === null ? null : Number(entity.sizeInBytes),
  error: entity.error,
  isDownloadable: entity.status === MemoryExportStatus.Ready && Boolean(entity.path),
  createdAt: entity.createdAt,
  updatedAt: entity.updatedAt,
  startedAt: entity.startedAt ?? null,
  finishedAt: entity.finishedAt ?? null,
  expiresAt: entity.expiresAt ?? null,
  highlight: entity.format === MemoryExportFormat.Highlight ? mapMemoryHighlight(entity.settings) : null,
});

export const mapMemory = (
  entity: Memory,
  auth: AuthDto,
  curation?: MemoryCuration | null,
  { slim = false }: { slim?: boolean } = {},
): MemoryResponseDto => {
  const orderedAssets = applyMemoryAssetOrder('assets' in entity ? entity.assets : [], curation?.assetOrder);
  const subjectId = entity.data?.subjectId;
  const { recap, ...payload } = (entity.data ?? {}) as Record<string, unknown> & {
    recap?: { week?: unknown; generatedBy?: unknown };
  };

  const data = (entity.type === MemoryType.OnThisDay
    ? { ...payload, places: memoryPlaces(orderedAssets) }
    : payload) as unknown as MemoryData;

  let favoriteCount = 0;
  if (!auth.sharedLink) {
    for (const asset of orderedAssets) {
      if ('isFavorite' in asset && asset.isFavorite && 'ownerId' in asset && asset.ownerId === auth.user.id) {
        favoriteCount += 1;
      }
    }
  }
  const derivedPlaces = memoryPlaces(orderedAssets);
  const storedPlaces = Array.isArray(payload.places)
    ? payload.places.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    : [];
  const places = derivedPlaces.length > 0 ? derivedPlaces : storedPlaces;

  const computedImportance = scoreMemoryImportance({
    type: entity.type as MemoryType,
    assetCount:
      typeof payload.assetCount === 'number' && payload.assetCount > orderedAssets.length
        ? payload.assetCount
        : orderedAssets.length,
    favoriteCount,
    dayCount: typeof payload.dayCount === 'number' ? payload.dayCount : undefined,
    monthCount: typeof payload.monthCount === 'number' ? payload.monthCount : undefined,
    places,
    hasLandmark: Boolean(payload.landmark),
    hasNamedPlace: Boolean(payload.title),
    isSaved: entity.isSaved,
    hasCustomTitle: Boolean(curation?.title),
    occasion: entity.occasion ?? null,
    holidayKind: typeof payload.holidayKind === 'string' ? payload.holidayKind : null,
    storyCategory: typeof payload.storyCategory === 'string' ? payload.storyCategory : null,
    isWeeklyRecap: typeof recap?.week === 'string',
    inMemoriam: payload.inMemoriam === true,
    subject: payload.subject === 'person' || payload.subject === 'pet' ? payload.subject : null,
    startDate: typeof payload.startDate === 'string' ? payload.startDate : null,
    title: curation?.title ?? (typeof payload.title === 'string' ? payload.title : null),
  });

  const storedScore =
    typeof payload.importanceScore === 'number' && Number.isFinite(payload.importanceScore)
      ? Math.max(0, Math.min(100, Math.round(payload.importanceScore)))
      : undefined;
  const importanceScore =
    storedScore !== undefined ? Math.max(storedScore, computedImportance.score) : computedImportance.score;
  const importanceTier =
    importanceScore >= 78 ? 'hero' : importanceScore >= 58 ? 'feature' : importanceScore >= 36 ? 'standard' : 'compact';
  const storedTemplate =
    typeof payload.templateId === 'string' &&
    (STUDIO_MOVIE_STYLE_TEMPLATES as readonly string[]).includes(payload.templateId)
      ? (payload.templateId as (typeof STUDIO_MOVIE_STYLE_TEMPLATES)[number])
      : undefined;
  const templateId = storedTemplate ?? computedImportance.templateId;
  const studioMovieReady = orderedAssets.length >= 4 && importanceScore >= 54;

  const assetFields = slim
    ? {
        assets: [],
        slimAssets: orderedAssets.map((asset) => ({
          id: asset.id,
          type: asset.type,
          thumbhash: asset.thumbhash ? hexOrBufferToBase64(asset.thumbhash) : null,
          fileCreatedAt: asDateTimeString(asset.fileCreatedAt),
          localDateTime: asDateTimeString(asset.localDateTime),
          width: asset.width,
          height: asset.height,
          visibility: effectiveVisibilityOf(asset),
        })),
      }
    : {
        assets: orderedAssets.map((asset) => mapAsset(asset, { auth })),
      };

  return {
    id: entity.id,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    deletedAt: entity.deletedAt ?? undefined,
    memoryAt: entity.memoryAt,
    seenAt: entity.seenAt ?? undefined,
    showAt: entity.showAt ?? undefined,
    hideAt: entity.hideAt ?? undefined,
    ownerId: entity.ownerId,
    type: entity.type as MemoryType,
    data,
    isSaved: entity.isSaved,
    isHidden: Boolean(curation?.hiddenAt),
    title: curation?.title ?? null,
    importanceScore,
    importanceTier,
    templateId,
    favoriteCount,
    ...(places.length > 0 && { places }),
    studioMovieReady,
    ...(entity.occasion &&
      typeof subjectId === 'string' && { occasion: { kind: entity.occasion, personId: subjectId } }),
    ...(typeof recap?.week === 'string' && {
      recap: {
        week: recap.week,
        generatedBy: typeof recap.generatedBy === 'string' ? recap.generatedBy : 'template',
      },
    }),
    ...(entity.sourceSpace && { sourceSpace: { id: entity.sourceSpace.id, name: entity.sourceSpace.name } }),
    ...assetFields,
  };
};
