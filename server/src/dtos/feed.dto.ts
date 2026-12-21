import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { REACTION_EMOJI } from 'src/schema/tables/asset-reaction.table.js';

/**
 * FL-861: the kinds of feed item the server sends today. `FeedItemDto.kind` is a plain string, not an enum:
 * new kinds are added without notice, and a client skips any kind it does not know.
 */
export enum FeedItemKind {
  /** Someone else's new items in a shared album or space, grouped per person, album and day. */
  AssetsAdded = 'assets_added',
  /** A partner's new items arriving in your library, grouped per partner and day. */
  PartnerAssets = 'partner_assets',
  /** A comment, or a reply, on a shared album or space or on one of its items. */
  Comment = 'comment',
  /** A like on a shared album or space or on one of its items. */
  Like = 'like',
  /** An emoji reaction to an item. */
  Reaction = 'reaction',
}

const FeedPersonSchema = z
  .object({
    id: z.uuidv4().describe('User ID'),
    name: z.string().describe('Display name'),
  })
  .describe('Who did it. Only the name, never an email address.')
  .meta({ id: 'FeedPersonDto' });

const FeedAlbumSchema = z
  .object({
    id: z.uuidv4().describe('Album or space ID'),
    name: z.string().describe('Album or space name'),
  })
  .meta({ id: 'FeedAlbumDto' });

const FeedItemSchema = z
  .object({
    id: z.string().describe('Stable ID of this feed item'),
    kind: z
      .string()
      .describe(
        `What happened. Known kinds: ${Object.values(FeedItemKind).join(', ')}. More kinds may be added at any time; clients must skip kinds they do not know.`,
      ),
    actor: FeedPersonSchema.nullable().describe('Who did it; null once their account is gone'),
    album: FeedAlbumSchema.nullable().describe('The shared album it happened in, if any'),
    space: FeedAlbumSchema.nullable().describe('The shared space it happened in, if any'),
    assetIds: z.array(z.uuidv4()).describe('Items it is about, newest first; at most 50 even when count is higher'),
    count: z.int().min(0).describe('How many items it is about'),
    createdAt: z.string().meta({ format: 'date-time' }).describe('When it happened (the latest change in a group)'),
    comment: z.string().nullable().describe('The comment text, for comment items'),
    emoji: z.string().nullable().describe('The emoji, for reaction items'),
  })
  .meta({ id: 'FeedItemDto' });

const FeedPageSchema = z
  .object({
    items: z.array(FeedItemSchema),
    nextCursor: z.string().nullable().describe('Pass as `before` to read the next page; null on the last page'),
    seenAt: z
      .string()
      .meta({ format: 'date-time' })
      .nullable()
      .describe('Up to when the feed was marked seen before this read; newer items are new to the reader'),
  })
  .meta({ id: 'FeedPageResponseDto' });

const FeedSearchSchema = z.object({
  before: z.string().max(8192).optional().describe('`nextCursor` from the previous page'),
  take: z.coerce.number().int().min(1).max(100).optional().describe('Page size, 30 by default'),
});

const FeedSeenSchema = z
  .object({
    seenAt: z
      .string()
      .meta({ format: 'date-time' })
      .optional()
      .describe('Mark everything up to this moment as seen (usually the newest item shown); now by default'),
  })
  .meta({ id: 'FeedSeenDto' });

const FeedUnseenCountSchema = z
  .object({
    count: z.int().min(0).describe('Feed items newer than the last seen mark, at most 100'),
  })
  .meta({ id: 'FeedUnseenCountResponseDto' });

// a plain string in the API (an enum of emoji makes no valid SDK member names), checked against the six here
const ReactionEmojiSchema = z
  .string()
  .refine((value) => (REACTION_EMOJI as readonly string[]).includes(value), {
    error: `Expected one of ${REACTION_EMOJI.join(' ')}`,
  })
  .describe(`One of the six reaction emoji: ${REACTION_EMOJI.join(' ')}`);

const AssetReactionUpsertSchema = z
  .object({
    emoji: ReactionEmojiSchema,
    albumId: z
      .uuidv4()
      .optional()
      .describe(
        'The album or space the item was seen in. Leave out for your own item or one shared with you directly.',
      ),
  })
  .meta({ id: 'AssetReactionUpsertDto' });

const AssetReactionContextSchema = z.object({
  albumId: z.uuidv4().optional().describe('The album or space; leave out for reactions on the item itself'),
});

const AssetReactionSchema = z
  .object({
    user: FeedPersonSchema,
    emoji: z.string().describe('The emoji'),
    createdAt: z.string().meta({ format: 'date-time' }),
  })
  .meta({ id: 'AssetReactionResponseDto' });

const AssetReactionsSchema = z
  .object({ reactions: z.array(AssetReactionSchema) })
  .meta({ id: 'AssetReactionsResponseDto' });

const ActivityAtSchema = z
  .string()
  .meta({ format: 'date-time' })
  .nullable()
  .describe('When someone else last reacted or commented here; null when no one has');

const UnseenSchema = z
  .boolean()
  .describe('Someone else reacted or commented here after your family feed seen mark (`/feed/seen`)');

const AssetSharingPlaceSchema = z
  .object({
    albumId: z.uuidv4().describe('Album or space ID'),
    name: z.string().describe('Album or space name'),
    kind: z.enum(['album', 'space']).describe('An album or a shared space').meta({ id: 'AssetSharingPlaceKind' }),
    memberCount: z.int().min(0).describe('People in it, its owner included'),
    reactionCount: z.int().min(0).describe('Emoji reactions to the item here, from people still in it'),
    commentCount: z.int().min(0).describe('Comments on the item here; 0 when comments are turned off'),
    unseen: UnseenSchema,
    latestActivityAt: ActivityAtSchema,
  })
  .meta({ id: 'AssetSharingPlaceDto' });

const AssetSharingOwnSchema = z
  .object({
    reactionCount: z.int().min(0).describe('Reactions on the item itself, from its owner and its direct shares'),
    unseen: UnseenSchema,
    latestActivityAt: ActivityAtSchema,
  })
  .meta({ id: 'AssetSharingOwnDto' });

const AssetSharingSchema = z
  .object({
    isOwner: z.boolean().describe('The item is yours'),
    places: z
      .array(AssetSharingPlaceSchema)
      .describe('Shared albums and spaces you are in that show you this item, oldest first'),
    partners: z
      .array(FeedPersonSchema)
      .describe('Partners who hold a copy of the item. Only for your own items; empty otherwise'),
    directShares: z
      .array(FeedPersonSchema)
      .describe('People the item is shared with directly. Only for your own items; empty otherwise'),
    sharedLinkCount: z
      .int()
      .min(0)
      .describe(
        'Live public links that show the item, directly or through an album. Only for your own items; 0 otherwise',
      ),
    own: AssetSharingOwnSchema.nullable().describe(
      'Reactions on the item itself (no album). Null unless the item is yours or shared with you directly',
    ),
  })
  .meta({ id: 'AssetSharingResponseDto' });

export class FeedItemDto extends createZodDto(FeedItemSchema) {}
export class AssetSharingResponseDto extends createZodDto(AssetSharingSchema) {}
export class FeedPageResponseDto extends createZodDto(FeedPageSchema) {}
export class FeedSearchDto extends createZodDto(FeedSearchSchema) {}
export class FeedSeenDto extends createZodDto(FeedSeenSchema) {}
export class FeedUnseenCountResponseDto extends createZodDto(FeedUnseenCountSchema) {}
export class AssetReactionUpsertDto extends createZodDto(AssetReactionUpsertSchema) {}
export class AssetReactionContextDto extends createZodDto(
  AssetReactionContextSchema.meta({ id: 'AssetReactionContextDto' }),
) {}
export class AssetReactionQueryDto extends createZodDto(AssetReactionContextSchema) {}
export class AssetReactionResponseDto extends createZodDto(AssetReactionSchema) {}
export class AssetReactionsResponseDto extends createZodDto(AssetReactionsSchema) {}
