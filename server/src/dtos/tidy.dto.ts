import { createZodDto } from 'nestjs-zod';
import z from 'zod';

/**
 * Tidy (FL-971, FL-975, FL-992): the daily Rewind, the cleanup queues and the clutter lanes. Lanes, queues,
 * decisions and reasons are request enums only; responses carry them as plain strings, so a later lane never
 * breaks a strict native decoder.
 */
export const TIDY_LANES = ['screenshots', 'documents', 'memes', 'blurry', 'videos', 'bursts'] as const;
export type TidyLane = (typeof TIDY_LANES)[number];

export const REWIND_DECISIONS = ['keep', 'favourite', 'trash'] as const;
export type RewindDecision = (typeof REWIND_DECISIONS)[number];

const isoDate = z.iso.date().describe("The person's own date today, YYYY-MM-DD");

const TidyDateQuerySchema = z.object({ date: isoDate }).meta({ id: 'TidyDateQueryDto' });

const RewindYearSchema = z.object({ year: z.int(), count: z.int().min(0) }).meta({ id: 'TidyRewindYearDto' });

const RewindTotalsSchema = z
  .object({
    date: z.string().describe('The date this Rewind is for, YYYY-MM-DD'),
    total: z.int().min(0).describe('Photos taken on this day and month in earlier years'),
    years: z.array(RewindYearSchema).describe('How many photos each year holds, newest year first'),
    decided: z.int().min(0),
    kept: z.int().min(0),
    favourited: z.int().min(0),
    trashed: z.int().min(0),
    trashedBytes: z.int().min(0).describe('Space the photos moved to trash today will free once the trash empties'),
  })
  .meta({ id: 'TidyRewindTotalsDto' });

const QueueSchema = z
  .object({
    key: z.string().describe('videos, blurry, screenshots, documents, memes or bursts'),
    count: z.int().min(0),
    bytes: z
      .int()
      .min(0)
      .describe('Space moving all of them to trash could free; a file another photo shares counts as nothing'),
    available: z.boolean().describe('False when this pile needs Visual search and it is off'),
  })
  .meta({ id: 'TidyQueueDto' });

const FreedSchema = z
  .object({
    bytes: z.int().min(0).describe('Space Tidy gave back: photos it moved to trash after the trash emptied'),
    since: z.string().nullable().describe('When Tidy first moved something to trash'),
    inTrashBytes: z.int().min(0).describe('Space still waiting in the trash'),
  })
  .meta({ id: 'TidyFreedDto' });

const TidySummarySchema = z
  .object({
    rewind: RewindTotalsSchema,
    queues: z.array(QueueSchema).describe('Duplicates are not here: read the duplicate review summary'),
    freed: FreedSchema,
  })
  .meta({ id: 'TidySummaryDto' });

const RewindItemSchema = z
  .object({
    id: z.string(),
    year: z.int(),
    localDateTime: z.string(),
    isFavorite: z.boolean(),
    wasFavorite: z.boolean().describe('Already a favourite before Rewind'),
    decision: z.string().nullable().describe('keep, favourite or trash; null when not decided today'),
    city: z.string().nullable(),
    bytes: z.int().min(0),
  })
  .meta({ id: 'TidyRewindItemDto' });

const RewindSchema = z
  .object({ totals: RewindTotalsSchema, items: z.array(RewindItemSchema) })
  .meta({ id: 'TidyRewindDto' });

const RewindDecideSchema = z
  .object({
    date: isoDate,
    assetIds: z.array(z.uuidv4()).min(1).max(1000),
    decision: z
      .enum([...REWIND_DECISIONS, 'undo'])
      .describe(
        'keep: leave it as it is. favourite: make it a favourite. trash: move it to trash (30 days). undo: put back what Rewind did to it today',
      )
      .meta({ id: 'TidyRewindDecision' }),
  })
  .meta({ id: 'TidyRewindDecideDto' });

const LaneParamSchema = z
  .object({ lane: z.enum(TIDY_LANES).meta({ id: 'TidyLane' }) })
  .meta({ id: 'TidyLaneParamDto' });

const LaneQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    size: z.coerce.number().int().min(1).max(500).default(200),
  })
  .meta({ id: 'TidyLaneQueryDto' });

const LaneItemSchema = z
  .object({
    id: z.string(),
    bytes: z.int().min(0),
    reason: z.string().describe('Why it is here, for example screenshot, chat, download, out-of-focus or soft'),
    originalFileName: z.string(),
    localDateTime: z.string(),
    durationMs: z.int().nullable(),
    stackId: z.string().nullable().describe('The run a burst frame belongs to'),
  })
  .meta({ id: 'TidyLaneItemDto' });

const LanePageSchema = z
  .object({
    lane: z.string(),
    total: z.int().min(0),
    bytes: z.int().min(0),
    available: z.boolean(),
    items: z.array(LaneItemSchema),
    nextPage: z.int().nullable(),
  })
  .meta({ id: 'TidyLanePageDto' });

const TidyIdsSchema = z.object({ assetIds: z.array(z.uuidv4()).min(1).max(1000) }).meta({ id: 'TidyAssetIdsDto' });

const TidyCountSchema = z.object({ count: z.int().min(0) }).meta({ id: 'TidyCountDto' });

export class TidyDateQueryDto extends createZodDto(TidyDateQuerySchema) {}
export class TidyRewindTotalsDto extends createZodDto(RewindTotalsSchema) {}
export class TidyQueueDto extends createZodDto(QueueSchema) {}
export class TidySummaryDto extends createZodDto(TidySummarySchema) {}
export class TidyRewindItemDto extends createZodDto(RewindItemSchema) {}
export class TidyRewindDto extends createZodDto(RewindSchema) {}
export class TidyRewindDecideDto extends createZodDto(RewindDecideSchema) {}
export class TidyLaneParamDto extends createZodDto(LaneParamSchema) {}
export class TidyLaneQueryDto extends createZodDto(LaneQuerySchema) {}
export class TidyLaneItemDto extends createZodDto(LaneItemSchema) {}
export class TidyLanePageDto extends createZodDto(LanePageSchema) {}
export class TidyAssetIdsDto extends createZodDto(TidyIdsSchema) {}
export class TidyCountDto extends createZodDto(TidyCountSchema) {}
