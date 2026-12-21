import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { AssetTypeSchema, LibraryScopeSchema } from 'src/enum.js';
import { BULK_MAX_ITEMS } from 'src/utils/bulk-operation.js';
import { TrashReviewAction } from 'src/utils/trash-review.js';

// ============================================================================
// Reusable Field Builders & Enums
// ============================================================================

const nonNegativeInt = (description: string) => z.int().min(0).describe(description);
const nullableDateTimeField = (description: string) =>
  z.string().meta({ format: 'date-time' }).nullable().describe(description);
const coercedDaysField = (description: string) =>
  z.coerce.number().int().min(0).max(36_500).optional().describe(description);

export enum TrashItemSort {
  Soonest = 'soonest',
  Recent = 'recent',
  Size = 'size',
  Name = 'name',
}

export enum TrashBookmarkFilter {
  Include = 'include',
  Only = 'only',
}

/** Utilities whose trash and restore changes are recorded in persistent activity history. */
export enum UtilityActivityTool {
  LargeFiles = 'large-files',
}

export enum UtilityActivityAction {
  Trash = 'trash',
  Restore = 'restore',
}

const TrashItemSortSchema = z
  .enum(TrashItemSort)
  .describe('Trash order: going soonest, most recently deleted, largest original, or file name')
  .meta({ id: 'TrashItemSort' });

const TrashBookmarkFilterSchema = z
  .enum(TrashBookmarkFilter)
  .describe('List saved links beside the other items, or only saved links')
  .meta({ id: 'TrashBookmarkFilter' });

export const TrashReviewActionSchema = z
  .enum(TrashReviewAction)
  .describe('A reviewed change to items in, or into, the trash')
  .meta({ id: 'TrashReviewAction' });

const UtilityActivityToolSchema = z
  .enum(UtilityActivityTool)
  .describe('The utility whose activity history this is')
  .meta({ id: 'UtilityActivityTool' });

const UtilityActivityActionSchema = z
  .enum(UtilityActivityAction)
  .describe('A move to the trash, or its undo')
  .meta({ id: 'UtilityActivityAction' });

// ============================================================================
// Trash Summary & Admin Overview Schemas
// ============================================================================

const TrashResponseSchema = z
  .object({
    count: z.int().describe('Number of items in trash'),
  })
  .meta({ id: 'TrashResponseDto' });

const TrashBookmarkSummarySchema = z
  .object({
    count: nonNegativeInt('Saved links in your trash this session can see'),
    nextGoesAt: nullableDateTimeField('When the next saved link is removed for good, or null with none'),
  })
  .meta({ id: 'TrashBookmarkSummaryDto' });

const TrashSummaryResponseSchema = z
  .object({
    count: nonNegativeInt('Items in your trash this session can see'),
    offline: nonNegativeInt('Of those, external-library originals that went missing; the library scan manages them'),
    bytes: nonNegativeInt('Combined size of their originals, in bytes. Not the space deleting them frees.'),
    pendingDeletion: nonNegativeInt(
      'Items already permanently deleted whose files are still being removed from storage',
    ),
    nextGoesAt: nullableDateTimeField('FL-539: when the next item is removed for good, or null with an empty trash'),
    freesBytes: nonNegativeInt(
      'FL-539: the space emptying the Trash frees: originals no other item still uses, in bytes',
    ),
    bookmarks: TrashBookmarkSummarySchema.optional().describe(
      'FL-2026: saved links, counted apart from the items above. Left out without access to bookmarks',
    ),
  })
  .meta({ id: 'TrashSummaryResponseDto' });

const TrashEveryoneQuerySchema = z
  .object({
    days: coercedDaysField(
      'A proposed keep time in days; removedTonight counts what it would remove. Defaults to the saved value',
    ),
  })
  .meta({ id: 'TrashEveryoneQueryDto' });

const TrashEveryoneAccountSchema = z
  .object({
    userId: z.uuidv4().describe('Account ID'),
    name: z.string().describe('Account name'),
    count: nonNegativeInt('Items waiting in this account’s trash'),
    bytes: nonNegativeInt('Combined size of their originals, in bytes'),
    oldestDeletedAt: nullableDateTimeField('When the item that has waited longest was deleted'),
  })
  .meta({ id: 'TrashEveryoneAccountDto' });

const TrashEveryoneResponseSchema = z
  .object({
    count: nonNegativeInt('Items waiting in every account’s trash'),
    bytes: nonNegativeInt('Combined size of their originals, in bytes'),
    days: nonNegativeInt('The keep time removedTonight was counted for'),
    removedTonight: nonNegativeInt(
      'Items already older than days, removed for good the next time the overnight tidy-up runs',
    ),
    trashEnabled: z.boolean().describe('Whether the trash is on'),
    tidyUpOn: z
      .boolean()
      .describe('Whether the overnight tidy-up empties the trash; while it is off nothing is removed'),
    accounts: z.array(TrashEveryoneAccountSchema).describe('Each account with something waiting, most first'),
  })
  .meta({ id: 'TrashEveryoneResponseDto' });

// ============================================================================
// Trash Item Listing, Review & Apply Schemas
// ============================================================================

const TrashItemsSchema = z
  .object({
    query: z.string().max(255).optional().describe('Words that must all appear in the file name'),
    type: AssetTypeSchema.optional(),
    sort: TrashItemSortSchema.optional(),
    goingWithinDays: coercedDaysField(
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
    trashedAt: nullableDateTimeField('When the item was moved to the trash'),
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
    total: nonNegativeInt('Items matching the filters'),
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
    count: nonNegativeInt('Items the action will change, saved links included'),
    bookmarkCount: z.int().min(0).optional().describe('FL-2026: of those, saved links, when the review covers them'),
    bytes: nonNegativeInt('Combined size of their originals, in bytes'),
    retainedOriginals: nonNegativeInt(
      'Items whose original another item still uses; deleting them does not free that file',
    ),
    retainedBytes: nonNegativeInt('Size of those shared originals, in bytes'),
    names: z.array(z.string()).describe('The first file names, alphabetically'),
    token: z.string().describe('Fingerprint of the reviewed set; apply refuses when the set has changed'),
  })
  .meta({ id: 'TrashReviewResponseDto' });

const TrashApplySchema = TrashReviewSchema.extend({
  token: z.string().min(1).max(128).describe('The token returned by the review'),
  source: UtilityActivityToolSchema.optional().describe(
    'The utility the change was made from. A move to the trash or a restore from Large files is kept in its activity history.',
  ),
}).meta({ id: 'TrashApplyDto' });

// ============================================================================
// Utility Activity History Schemas
// ============================================================================

const UtilityActivityQuerySchema = z
  .object({
    tool: UtilityActivityToolSchema,
  })
  .meta({ id: 'UtilityActivityQueryDto' });

const UtilityActivityItemSchema = z
  .object({
    assetId: z.uuidv4().describe('Asset ID'),
    fileName: z.string().describe('Original file name'),
    bytes: nonNegativeInt('Size of the original when it was moved, in bytes'),
  })
  .meta({ id: 'UtilityActivityItemDto' });

const UtilityActivityEntrySchema = z
  .object({
    id: z.uuidv4().describe('Entry ID'),
    action: UtilityActivityActionSchema,
    createdAt: z.string().meta({ format: 'date-time' }).describe('When the change was made'),
    itemCount: nonNegativeInt('Items listed below'),
    bytes: nonNegativeInt('Combined size of the items listed below, in bytes'),
    items: z.array(UtilityActivityItemSchema),
    unavailableCount: nonNegativeInt(
      'Items of this change no longer shown: permanently deleted, or not visible to this session',
    ),
  })
  .meta({ id: 'UtilityActivityEntryDto' });

const UtilityActivityResponseSchema = z
  .object({
    entries: z.array(UtilityActivityEntrySchema).describe('Newest first'),
  })
  .meta({ id: 'UtilityActivityResponseDto' });

// ============================================================================
// DTO Classes
// ============================================================================

export class TrashResponseDto extends createZodDto(TrashResponseSchema) {}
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
