import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { Memory, MemoryExport } from 'src/database.js';
import { HistoryBuilder } from 'src/decorators.js';
import { AssetResponseSchema, mapAsset } from 'src/dtos/asset-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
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
import { isoDateToDate, isoDatetimeToDate, nonEmptyPartial, stringToBool } from 'src/validation.js';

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
      .meta(new HistoryBuilder().added('v3').getExtensions()),
    size: z.coerce.number().int().min(1).optional().describe('Number of memories to return'),
    page: z.coerce.number().int().min(1).optional().describe('Page number'),
    order: AssetOrderWithRandomSchema.optional(),
    includeSpaces: stringToBool
      .optional()
      .describe(
        'Also list memories made from shared spaces (`sourceSpace`), which hold other members’ items; left out otherwise',
      )
      .meta(new HistoryBuilder().added('v3').getExtensions()),
    slim: stringToBool
      .optional()
      .describe('Leave `assets` empty and list each item in `slimAssets` instead, for lists that only draw covers')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
  })
  .meta({ id: 'MemorySearchDto' });

const OnThisDaySchema = z
  .object({
    year: z.int().min(1000).max(9999).describe('Year for on this day memory'),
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

/**
 * An event story: a multi-day trip or occasion grouped from the owner's local capture time
 * and place. `year` is repeated from `startDate` so clients written against the original
 * `OnThisDayDto` shape keep working, and `kind` makes the union unambiguous.
 */
const EventStorySchema = z
  .object({
    kind: z.literal('event_story').describe('Discriminator for an event story'),
    year: z.int().min(1000).max(9999).describe('Year the event started'),
    startDate: z.string().describe("First local day of the event, 'yyyy-MM-dd'"),
    endDate: z.string().describe("Last local day of the event, 'yyyy-MM-dd'"),
    dayCount: z.int().min(1).describe('Number of distinct local days the event covers'),
    assetCount: z.int().min(0).describe('Number of assets the event held before the diversity pass'),
    place: StoryPlaceSchema.optional(),
    landmark: LandmarkSummarySchema.optional().describe(
      'The landmark the event was a visit to, when most of it was taken at one',
    ),
    title: z.string().optional().describe('Landmark name or place label for the event, when it has one'),
  })
  .meta({ id: 'EventStoryDto' });

const YearInReviewSchema = z
  .object({
    kind: z.literal('year_in_review').describe('Discriminator for a year in review recap'),
    year: z.int().min(1000).max(9999).describe('Calendar year being recapped'),
    assetCount: z.int().min(0).describe('Number of assets captured that year'),
    monthCount: z.int().min(0).describe('Number of distinct months represented'),
  })
  .meta({ id: 'YearInReviewDto' });

/**
 * A month with one of the owner's named pets (FL-58): built from the photos the owner confirmed the
 * pet in. `name` is the pet's current name when the memory is read.
 */
const PetStorySchema = z
  .object({
    kind: z.literal('pet_story').describe('Discriminator for a pet story'),
    year: z.int().min(1000).max(9999).describe('Year of the month'),
    month: z.string().describe("The owner's local month, 'yyyy-MM'"),
    petId: z.uuidv4().describe('The pet the story is about'),
    name: z.string().describe('The pet name'),
    species: z.string().describe('The pet species'),
    assetCount: z.int().min(0).describe('Confirmed photos of the pet that month, before the diversity pass'),
  })
  .meta({ id: 'PetStoryDto' });

/**
 * A named person's or pet's birthday (FL-62), or, for a person who has passed, a "Remembering {name}" memory on
 * their birthday or on the anniversary of their passing (FL-864). `date` is the calendar day in this year the birthday falls on
 * (29 February becomes 28 February outside leap years); clients compare it with their own local
 * date, so the memory is "today" in every time zone on the person's actual birthday.
 */
const BirthdaySchema = z
  .object({
    kind: z.literal('birthday').describe('Discriminator for a birthday'),
    year: z.int().min(1000).max(9999).describe('Year of this birthday'),
    date: z.string().describe("The birthday this year, 'yyyy-MM-dd'"),
    subject: z.enum(['person', 'pet']).describe("Whether the birthday is a person's or a pet's"),
    subjectId: z.uuidv4().describe("The owner's person or pet whose birthday it is"),
    name: z.string().describe('Their name when the memory was made'),
    age: z.int().min(0).nullable().describe('Age reached on this birthday'),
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

/** A year with one person or pet the owner named (FL-62). */
const PersonRecapSchema = z
  .object({
    kind: z.literal('person_recap').describe('Discriminator for a person or pet recap'),
    year: z.int().min(1000).max(9999).describe('Calendar year being recapped'),
    subject: z.enum(['person', 'pet']).describe('Whether the recap is about a person or a pet'),
    subjectId: z.uuidv4().describe("The owner's person or pet"),
    name: z.string().describe('Their name when the memory was made'),
    assetCount: z.int().min(0).describe('Number of their photos and videos that year'),
  })
  .meta({ id: 'PersonRecapDto' });

/**
 * Union order is load-bearing: the two story shapes carry a required `kind` literal that
 * `on_this_day` data does not, so an existing `{ year }` payload only ever matches
 * `OnThisDayDto`.
 */
const MemoryDataSchema = z
  .union([EventStorySchema, YearInReviewSchema, PetStorySchema, BirthdaySchema, PersonRecapSchema, OnThisDaySchema])
  .describe('Memory data')
  .meta({ id: 'MemoryData' });

type MemoryData = z.infer<typeof MemoryDataSchema>;

const MemoryUpdateSchema = nonEmptyPartial({
  isSaved: z.boolean().describe('Is memory saved'),
  seenAt: isoDatetimeToDate.describe('Date when memory was seen'),
  memoryAt: isoDatetimeToDate.describe('Memory date'),
  isHidden: z
    .boolean()
    .describe('Hide the memory from the memories list; false restores it')
    .meta(new HistoryBuilder().added('v3').getExtensions()),
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .nullable()
    .describe("The owner's own title for the memory; null returns to the generated one")
    .meta(new HistoryBuilder().added('v3').getExtensions()),
  assetOrder: z
    .array(z.uuidv4())
    .max(5000)
    .describe("The memory's items in the order the owner chose; items not listed follow in capture order")
    .meta(new HistoryBuilder().added('v3').getExtensions()),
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

/**
 * FL-880: a person recap made for an occasion. The memory stays type `person_recap` with ordinary recap data, so
 * a client that ignores this field shows a normal recap. `kind` is a plain string, not an enum, so a later
 * occasion never breaks a strict decoder.
 */
const MemoryOccasionSchema = z
  .object({
    kind: z.string().describe("The occasion, for example 'mothers_day' or 'fathers_day'"),
    personId: z.uuidv4().describe('The person the memory is about'),
  })
  .meta({ id: 'MemoryOccasionDto' });

/**
 * FL-970: the weekly recap. The memory stays type `event_story` with ordinary event story data, so a client that
 * ignores this field shows the week as a dated story with its English title. Plain strings, as `occasion` is.
 */
const MemoryRecapSchema = z
  .object({
    week: z.string().describe("The Monday the recapped week starts on, 'yyyy-MM-dd'"),
    generatedBy: z.string().describe("What wrote the recap's words; 'template' for the built-in wording"),
  })
  .meta({ id: 'MemoryRecapDto' });

/** FL-829: the shared space a memory of other members' items was made from. */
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

/** FL-1793: what a memory list draws of each item (cover, count, link), without the whole asset. */
const MemorySlimAssetSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID'),
    type: AssetTypeSchema,
    thumbhash: z.string().nullable().describe('Thumbhash (base64), also the thumbnail cache key'),
    fileCreatedAt: z.string().meta({ format: 'date-time' }).describe('When the file was captured (UTC)'),
    localDateTime: z.string().meta({ format: 'date-time' }).describe('Local date and time of capture'),
    width: z.int().min(0).nullable().describe('Asset width'),
    height: z.int().min(0).nullable().describe('Asset height'),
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
    isHidden: z
      .boolean()
      .describe('Hidden by the owner; shown only in the hidden memories list')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
    title: z
      .string()
      .nullable()
      .describe("The owner's own title, when they set one")
      .meta(new HistoryBuilder().added('v3').getExtensions()),
    occasion: MemoryOccasionSchema.optional()
      .describe("The occasion this memory was made for, such as Mother's Day")
      .meta(new HistoryBuilder().added('v3').getExtensions()),
    recap: MemoryRecapSchema.optional()
      .describe('Set when this memory is a weekly recap')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
    assets: z.array(AssetResponseSchema).describe('The items; empty when the search asked for `slim`'),
    slimAssets: z
      .array(MemorySlimAssetSchema)
      .optional()
      .describe('The items in the same order, when the search asked for `slim`')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
    sourceSpace: MemorySourceSpaceSchema.optional()
      .describe("The shared space this memory's items come from; absent for the owner's own memories")
      .meta(new HistoryBuilder().added('v3').getExtensions()),
  })
  .meta({ id: 'MemoryResponseDto' });

/**
 * "Show less" on memories (FL-62): one of the owner's people or pets, a calendar date (`MM-dd`) or
 * a kind of memory that is no longer generated or shown.
 */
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

export class MemoryShowLessDto extends createZodDto(MemoryShowLessSchema) {}
export class MemoryShowLessResponseDto extends createZodDto(MemoryShowLessResponseSchema) {}

/** The owner's curation of one memory (FL-62), kept beside the memory in the fork schema. */
export type MemoryCuration = {
  memoryId: string;
  hiddenAt: Date | null;
  title: string | null;
  assetOrder: string[] | null;
};

/** The memory's items in the owner's order: listed ids first, the rest after them as they came. */
export const applyMemoryAssetOrder = <T extends { id: string }>(assets: T[], order: string[] | null | undefined) => {
  if (!order || order.length === 0) {
    return assets;
  }
  const position = new Map(order.map((id, index) => [id, index]));
  return assets
    .map((asset, index) => ({ asset, index }))
    .sort((a, b) => {
      const left = position.get(a.asset.id) ?? order.length + a.index;
      const right = position.get(b.asset.id) ?? order.length + b.index;
      return left - right;
    })
    .map(({ asset }) => asset);
};

/**
 * Private highlight export (FL-62).
 *
 * The response is the Activity page's contract for this kind of work (FL-104): a durable,
 * owner-scoped run with a status, a progress pair and a terminal outcome. It deliberately
 * mirrors the shape the media-health runs already expose rather than inventing a second
 * job vocabulary.
 */
/**
 * FL-194: a highlight video of the memory, rendered as a Studio export through the qualified render
 * workers. It renders at home only: on this server or another computer on the home network.
 */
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

const MemoryExportCreateSchema = z
  .object({
    format: MemoryExportFormatSchema.optional().describe('Export format, defaults to an archive of the originals'),
    highlight: MemoryHighlightOptionsSchema.optional()
      .describe('Options for a `highlight` export')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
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
    assetCount: z.int().min(0).describe('Number of assets in the export'),
    processedAssets: z.int().min(0).describe('Number of assets written so far'),
    sizeInBytes: z.int().min(0).nullable().describe('Size of the finished archive'),
    error: z.string().nullable().describe('Failure reason, when the export failed'),
    isDownloadable: z.boolean().describe('Whether the archive can be downloaded right now'),
    createdAt: isoDatetimeToDate.describe('When the export was requested'),
    updatedAt: isoDatetimeToDate.describe('Last update date'),
    startedAt: isoDatetimeToDate.nullable().describe('When the worker picked the export up'),
    finishedAt: isoDatetimeToDate.nullable().describe('When the export reached a terminal state'),
    expiresAt: isoDatetimeToDate.nullable().describe('When the archive is deleted'),
    highlight: MemoryHighlightSchema.nullable()
      .describe('The highlight video settings and render state, for a `highlight` export')
      .meta(new HistoryBuilder().added('v3').getExtensions()),
  })
  .meta({ id: 'MemoryExportResponseDto' });

export class MemoryExportCreateDto extends createZodDto(MemoryExportCreateSchema) {}
export class MemoryHighlightOptionsDto extends createZodDto(MemoryHighlightOptionsSchema) {}
export class MemoryHighlightResponseDto extends createZodDto(MemoryHighlightSchema) {}
export class MemoryExportSearchDto extends createZodDto(MemoryExportSearchSchema) {}
export class MemoryExportResponseDto extends createZodDto(MemoryExportResponseSchema) {}

const TERMINAL_STATUSES = new Set<MemoryExportStatus>([
  MemoryExportStatus.Ready,
  MemoryExportStatus.Failed,
  MemoryExportStatus.Cancelled,
]);

export const isTerminalExportStatus = (status: MemoryExportStatus) => TERMINAL_STATUSES.has(status);

export const mapMemoryExport = (entity: MemoryExport): MemoryExportResponseDto => ({
  id: entity.id,
  memoryId: entity.memoryId,
  ownerId: entity.ownerId,
  title: entity.title,
  format: entity.format as MemoryExportFormat,
  status: entity.status as MemoryExportStatus,
  assetCount: entity.assetCount,
  processedAssets: entity.processedAssets,
  // bigint columns come back as strings through the driver
  sizeInBytes: entity.sizeInBytes === null ? null : Number(entity.sizeInBytes),
  error: entity.error,
  isDownloadable: entity.status === MemoryExportStatus.Ready && !!entity.path,
  createdAt: entity.createdAt,
  updatedAt: entity.updatedAt,
  startedAt: entity.startedAt ?? null,
  finishedAt: entity.finishedAt ?? null,
  expiresAt: entity.expiresAt ?? null,
  highlight: entity.format === MemoryExportFormat.Highlight ? mapMemoryHighlight(entity.settings) : null,
});

/** The stored settings of a highlight run (FL-194), read defensively: jsonb holds what was written. */
export type MemoryHighlightSettings = z.infer<typeof MemoryHighlightSchema>;

export const mapMemoryHighlight = (value: unknown): MemoryHighlightSettings => {
  const settings = (value ?? {}) as Partial<MemoryHighlightSettings>;
  return {
    lengthSeconds: typeof settings.lengthSeconds === 'number' ? settings.lengthSeconds : 60,
    resolution: settings.resolution ?? '2160p',
    audio: settings.audio === MemoryHighlightAudio.Silent ? MemoryHighlightAudio.Silent : MemoryHighlightAudio.Original,
    destination:
      settings.destination === MediaOperationDestination.Lan
        ? MediaOperationDestination.Lan
        : MediaOperationDestination.Local,
    progress: typeof settings.progress === 'number' ? Math.round(Math.min(100, Math.max(0, settings.progress))) : 0,
    savedAssetId: typeof settings.savedAssetId === 'string' ? settings.savedAssetId : null,
  };
};

export class MemorySearchDto extends createZodDto(MemorySearchSchema) {}
export class MemoryUpdateDto extends createZodDto(MemoryUpdateSchema) {}
export class MemoryCreateDto extends createZodDto(MemoryCreateSchema) {}
export class MemoryStatisticsResponseDto extends createZodDto(MemoryStatisticsResponseSchema) {}
export class MemoryResponseDto extends createZodDto(MemoryResponseSchema) {}
export class MemoryOccasionsStatusDto extends createZodDto(MemoryOccasionsStatusSchema) {}

/**
 * FL-1394: where an "on this day" memory was taken, so a client can title it "One year ago in Jasper".
 * Read from the items this session is given, never stored, so a place only shows while a photo taken
 * there does. That is also the whole Locked rule: a locked session is given no Locked item, so none
 * names a place; unlocked, the owner's Locked items count like any other (FL-195, `REVEALED_LOCK_REASONS`).
 */
export const memoryPlaces = (assets: { city?: string | null }[]): string[] => {
  const counts = new Map<string, number>();
  for (const { city } of assets) {
    const place = city?.trim();
    if (place) {
      counts.set(place, (counts.get(place) ?? 0) + 1);
    }
  }
  // Map keeps first-seen order and the sort is stable, so equal counts stay in the memory's own order.
  return [...counts].toSorted((a, b) => b[1] - a[1]).map(([place]) => place);
};

export const mapMemory = (
  entity: Memory,
  auth: AuthDto,
  curation?: MemoryCuration | null,
  { slim = false }: { slim?: boolean } = {},
): MemoryResponseDto => {
  const assets = applyMemoryAssetOrder('assets' in entity ? entity.assets : [], curation?.assetOrder);
  const subjectId = entity.data?.subjectId;
  // FL-970: the stored marker is served as the top-level `recap`, never inside the strictly decoded `data`
  const { recap, ...data } = (entity.data ?? {}) as Record<string, unknown> & {
    recap?: { week?: unknown; generatedBy?: unknown };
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
    data: (entity.type === MemoryType.OnThisDay
      ? { ...data, places: memoryPlaces(assets) }
      : data) as unknown as MemoryData,
    isSaved: entity.isSaved,
    isHidden: !!curation?.hiddenAt,
    title: curation?.title ?? null,
    ...(entity.occasion &&
      typeof subjectId === 'string' && { occasion: { kind: entity.occasion, personId: subjectId } }),
    ...(typeof recap?.week === 'string' && {
      recap: { week: recap.week, generatedBy: typeof recap.generatedBy === 'string' ? recap.generatedBy : 'template' },
    }),
    ...(entity.sourceSpace && { sourceSpace: { id: entity.sourceSpace.id, name: entity.sourceSpace.name } }),
    ...(slim
      ? {
          assets: [],
          slimAssets: assets.map((asset) => ({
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
      : { assets: assets.map((asset) => mapAsset(asset, { auth })) }),
  };
};
