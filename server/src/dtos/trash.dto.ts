import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { AssetTypeSchema, LibraryScopeSchema } from 'src/enum.js';
import { BULK_MAX_ITEMS } from 'src/utils/bulk-operation.js';
import { TrashReviewAction } from 'src/utils/trash-review.js';

const TrashResponseSchema = z
  .object({
    count: z.int().describe('Number of items in trash'),
  })
  .meta({ id: 'TrashResponseDto' });

export class TrashResponseDto extends createZodDto(TrashResponseSchema) {}

/* -------------------------------------------------------------------------- */
/* Reviewed trash (FL-47)                                                       */
/* -------------------------------------------------------------------------- */

export enum TrashItemSort {
  /** FL-519: the item removed for good first (deleted longest ago) leads. */
  Soonest = 'soonest',
  Recent = 'recent',
  Size = 'size',
  Name = 'name',
}

const TrashItemSortSchema = z
  .enum(TrashItemSort)
  .describe('Trash order: going soonest, most recently deleted, largest original, or file name')
  .meta({ id: 'TrashItemSort' });

/** FL-2026: whether a trash list holds saved links. Without it a list holds only photos, videos and files. */
export enum TrashBookmarkFilter {
  Include = 'include',
  Only = 'only',
}

const TrashBookmarkFilterSchema = z
  .enum(TrashBookmarkFilter)
  .describe('List saved links beside the other items, or only saved links')
  .meta({ id: 'TrashBookmarkFilter' });

export const TrashReviewActionSchema = z
  .enum(TrashReviewAction)
  .describe('A reviewed change to items in, or into, the trash')
  .meta({ id: 'TrashReviewAction' });

const TrashSummaryResponseSchema = z
  .object({
    count: z.int().min(0).describe('Items in your trash this session can see'),
    offline: z
      .int()
      .min(0)
      .describe('Of those, external-library originals that went missing; the library scan manages them'),
    bytes: z.int().min(0).describe('Combined size of their originals, in bytes. Not the space deleting them frees.'),
    pendingDeletion: z
      .int()
      .min(0)
      .describe('Items already permanently deleted whose files are still being removed from storage'),
    nextGoesAt: z
      .string()
      .meta({ format: 'date-time' })
      .nullable()
      .describe('FL-539: when the next item is removed for good, or null with an empty trash'),
    freesBytes: z
      .int()
      .min(0)
      .describe('FL-539: the space emptying the Trash frees: originals no other item still uses, in bytes'),
    bookmarks: z
      .object({
        count: z.int().min(0).describe('Saved links in your trash this session can see'),
        nextGoesAt: z
          .string()
          .meta({ format: 'date-time' })
          .nullable()
          .describe('When the next saved link is removed for good, or null with none'),
      })
      .meta({ id: 'TrashBookmarkSummaryDto' })
      .optional()
      .describe('FL-2026: saved links, counted apart from the items above. Left out without access to bookmarks'),
  })
  .meta({ id: 'TrashSummaryResponseDto' });

/** FL-365: Deleted items, for an administrator: what waits in everyone's trash, counts and sizes only. */
const TrashEveryoneQuerySchema = z
  .object({
    days: z.coerce
      .number()
      .int()
      .min(0)
      .max(36_500)
      .optional()
      .describe(
        'A proposed keep time in days; removedTonight counts what it would remove. Defaults to the saved value',
      ),
  })
  .meta({ id: 'TrashEveryoneQueryDto' });

const TrashEveryoneAccountSchema = z
  .object({
    userId: z.uuidv4().describe('Account ID'),
    name: z.string().describe('Account name'),
    count: z.int().min(0).describe('Items waiting in this account’s trash'),
    bytes: z.int().min(0).describe('Combined size of their originals, in bytes'),
    oldestDeletedAt: z
      .string()
      .meta({ format: 'date-time' })
      .nullable()
      .describe('When the item that has waited longest was deleted'),
  })
  .meta({ id: 'TrashEveryoneAccountDto' });

const TrashEveryoneResponseSchema = z
  .object({
    count: z.int().min(0).describe('Items waiting in every account’s trash'),
    bytes: z.int().min(0).describe('Combined size of their originals, in bytes'),
    days: z.int().min(0).describe('The keep time removedTonight was counted for'),
    removedTonight: z
      .int()
      .min(0)
      .describe('Items already older than days, removed for good the next time the overnight tidy-up runs'),
    trashEnabled: z.boolean().describe('Whether the trash is on'),
    tidyUpOn: z
      .boolean()
      .describe('Whether the overnight tidy-up empties the trash; while it is off nothing is removed'),
    accounts: z.array(TrashEveryoneAccountSchema).describe('Each account with something waiting, most first'),
  })
  .meta({ id: 'TrashEveryoneResponseDto' });

const TrashItemsSchema = z
  .object({
    query: z.string().max(255).optional().describe('Words that must all appear in the file name'),
    type: AssetTypeSchema.optional(),
    sort: TrashItemSortSchema.optional(),
    goingWithinDays: z.coerce
      .number()
      .int()
      .min(0)
      .max(36_500)
      .optional()
      .describe(
        'Only items removed for good within this many days (FL-519). With the trash off, every item goes tonight',
      ),
    bookmarks: TrashBookmarkFilterSchema.optional(),
    page: z.coerce.number().int().min(1).default(1).optional().describe('Page number, from 1'),
    size: z.coerce.number().int().min(1).max(1000).default(200).optional().describe('Items per page'),
  })
  .meta({ id: 'TrashItemsDto' });

const TrashItemBookmarkSchema = z
  .object({
    url: z.string().describe('The saved address'),
    previewAssetId: z.uuidv4().nullable().describe('The picture on the link’s card, when this session may see it'),
    libraryScope: LibraryScopeSchema,
    albumNames: z.array(z.string()).describe('The first collections the link goes back to when it is restored'),
  })
  .meta({ id: 'TrashItemBookmarkDto' });

const TrashItemResponseSchema = z
  .object({
    id: z.uuidv4().describe('Asset ID, or the bookmark ID of a saved link'),
    originalFileName: z.string().describe('Original file name, or the title of a saved link'),
    type: AssetTypeSchema,
    fileSizeInByte: z.int().min(0).nullable().describe('Size of the original, in bytes, when known'),
    trashedAt: z.string().meta({ format: 'date-time' }).nullable().describe('When the item was moved to the trash'),
    isLocked: z.boolean().describe('Locked media; only listed for its owner in an unlocked session'),
    isOffline: z
      .boolean()
      .describe('The library scan found this external original missing and manages it; trash actions do not change it'),
    bookmark: TrashItemBookmarkSchema.optional().describe(
      'FL-2026: set when this is a saved link and not an asset; only listed when asked for with `bookmarks`',
    ),
  })
  .meta({ id: 'TrashItemResponseDto' });

const TrashItemsResponseSchema = z
  .object({
    items: z.array(TrashItemResponseSchema),
    total: z.int().min(0).describe('Items matching the filters'),
    nextPage: z.string().nullable().describe('The next page number, or null on the last page'),
  })
  .meta({ id: 'TrashItemsResponseDto' });

const TrashReviewSchema = z
  .object({
    action: TrashReviewActionSchema,
    ids: z
      .array(z.uuidv4())
      .max(BULK_MAX_ITEMS)
      .optional()
      .describe('The chosen items, for trash, restore and delete. Ignored by restore-all and empty.'),
    bookmarkIds: z
      .array(z.uuidv4())
      .max(BULK_MAX_ITEMS)
      .optional()
      .describe('FL-2026: the chosen saved links, for trash, restore and delete. Ignored by restore-all and empty.'),
    includeBookmarks: z
      .boolean()
      .optional()
      .describe(
        'FL-2026: restore-all and empty also cover the saved links in the trash. Without it they are left alone.',
      ),
  })
  .meta({ id: 'TrashReviewDto' });

const TrashReviewResponseSchema = z
  .object({
    action: TrashReviewActionSchema,
    count: z.int().min(0).describe('Items the action will change, saved links included'),
    bookmarkCount: z.int().min(0).optional().describe('FL-2026: of those, saved links, when the review covers them'),
    bytes: z.int().min(0).describe('Combined size of their originals, in bytes'),
    retainedOriginals: z
      .int()
      .min(0)
      .describe('Items whose original another item still uses; deleting them does not free that file'),
    retainedBytes: z.int().min(0).describe('Size of those shared originals, in bytes'),
    names: z.array(z.string()).describe('The first file names, alphabetically'),
    token: z.string().describe('Fingerprint of the reviewed set; apply refuses when the set has changed'),
  })
  .meta({ id: 'TrashReviewResponseDto' });

/** The utilities whose trash changes are kept in a persistent activity history (FL-47). */
export enum UtilityActivityTool {
  LargeFiles = 'large-files',
}
const UtilityActivityToolSchema = z
  .enum(UtilityActivityTool)
  .describe('The utility whose activity history this is')
  .meta({ id: 'UtilityActivityTool' });

export enum UtilityActivityAction {
  Trash = 'trash',
  Restore = 'restore',
}
const UtilityActivityActionSchema = z
  .enum(UtilityActivityAction)
  .describe('A move to the trash, or its undo')
  .meta({ id: 'UtilityActivityAction' });

const TrashApplySchema = TrashReviewSchema.extend({
  token: z.string().min(1).max(128).describe('The token returned by the review'),
  source: UtilityActivityToolSchema.optional().describe(
    'The utility the change was made from. A move to the trash or a restore from Large files is kept in its activity history.',
  ),
}).meta({ id: 'TrashApplyDto' });

const UtilityActivityQuerySchema = z
  .object({ tool: UtilityActivityToolSchema })
  .meta({ id: 'UtilityActivityQueryDto' });

const UtilityActivityItemSchema = z
  .object({
    assetId: z.uuidv4().describe('Asset ID'),
    fileName: z.string().describe('Original file name'),
    bytes: z.int().min(0).describe('Size of the original when it was moved, in bytes'),
  })
  .meta({ id: 'UtilityActivityItemDto' });

const UtilityActivityEntrySchema = z
  .object({
    id: z.uuidv4().describe('Entry ID'),
    action: UtilityActivityActionSchema,
    createdAt: z.string().meta({ format: 'date-time' }).describe('When the change was made'),
    itemCount: z.int().min(0).describe('Items listed below'),
    bytes: z.int().min(0).describe('Combined size of the items listed below, in bytes'),
    items: z.array(UtilityActivityItemSchema),
    unavailableCount: z
      .int()
      .min(0)
      .describe('Items of this change no longer shown: permanently deleted, or not visible to this session'),
  })
  .meta({ id: 'UtilityActivityEntryDto' });

const UtilityActivityResponseSchema = z
  .object({ entries: z.array(UtilityActivityEntrySchema).describe('Newest first') })
  .meta({ id: 'UtilityActivityResponseDto' });

export class TrashSummaryResponseDto extends createZodDto(TrashSummaryResponseSchema) {}
export class TrashItemsDto extends createZodDto(TrashItemsSchema) {}
export class TrashItemResponseDto extends createZodDto(TrashItemResponseSchema) {}
export class TrashItemsResponseDto extends createZodDto(TrashItemsResponseSchema) {}
export class TrashReviewDto extends createZodDto(TrashReviewSchema) {}
export class TrashReviewResponseDto extends createZodDto(TrashReviewResponseSchema) {}
export class TrashApplyDto extends createZodDto(TrashApplySchema) {}
export class UtilityActivityQueryDto extends createZodDto(UtilityActivityQuerySchema) {}
export class UtilityActivityEntryDto extends createZodDto(UtilityActivityEntrySchema) {}
export class UtilityActivityResponseDto extends createZodDto(UtilityActivityResponseSchema) {}
export class TrashEveryoneQueryDto extends createZodDto(TrashEveryoneQuerySchema) {}
export class TrashEveryoneResponseDto extends createZodDto(TrashEveryoneResponseSchema) {}
