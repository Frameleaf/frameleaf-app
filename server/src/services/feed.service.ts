import { BadRequestException, Injectable } from '@nestjs/common';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  AssetReactionContextDto,
  AssetReactionUpsertDto,
  AssetReactionsResponseDto,
  FeedItemDto,
  FeedPageResponseDto,
  FeedSearchDto,
  FeedSeenDto,
  FeedUnseenCountResponseDto,
} from 'src/dtos/feed.dto.js';
import { AlbumKind, Permission } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { FeedCursor, FeedRepository, FeedRow } from 'src/repositories/feed.repository.js';
import { requireAccess } from 'src/utils/access.js';
import { asDateTimeString } from 'src/utils/date.js';
import { HiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';

const DEFAULT_TAKE = 30;

/**
 * What the feed may show this viewer of other people's items: never Locked or trashed media (the
 * repository's visibility test), never an item its owner's Locked rules hide (FL-446), never what the
 * viewer's own session hides, and, as in a shared space, never media marked sensitive.
 */
export const feedViewerOptions = (auth: AuthDto): HiddenContentQueryOptions =>
  auth.hiddenContent
    ? { hiddenContent: { ...auth.hiddenContent, includeNsfw: true }, ...getOthersRulesQueryOptions(auth) }
    : { excludeNsfw: true, ...getOthersRulesQueryOptions(auth) };

/** The earliest instant Postgres `timestamptz` stores (4713 BC); JS dates end before its upper limit. */
const MIN_STORABLE_TIME = Date.UTC(-4712, 10, 24);

/** A client-supplied time the database can store, or undefined. */
const storableTime = (value: string): Date | undefined => {
  const date = new Date(value);
  const time = date.getTime();
  return Number.isNaN(time) || time < MIN_STORABLE_TIME ? undefined : date;
};

export const encodeFeedCursor = ({ createdAt, snapshot, id }: FeedCursor) =>
  Buffer.from(`${createdAt.toISOString()}|${snapshot.toISOString()}|${id}`).toString('base64url');

export const decodeFeedCursor = (cursor: string): FeedCursor => {
  const [createdAtText, snapshotText, ...rest] = Buffer.from(cursor, 'base64url').toString().split('|');
  const id = rest.join('|');
  const createdAt = storableTime(createdAtText ?? '');
  const snapshot = storableTime(snapshotText ?? '');
  if (!createdAt || !snapshot || !id || id.includes('\0')) {
    throw new BadRequestException('Invalid feed cursor');
  }
  return { createdAt, snapshot, id };
};

/**
 * FL-861: the household feed. Other people's new items in shared albums and spaces, partner arrivals,
 * comments, likes and emoji reactions, newest first, never the caller's own actions. "Photos of you"
 * (FL-856) joins the feed once it exists.
 */
@Injectable()
export class FeedService {
  constructor(
    private feed: FeedRepository,
    private access: AccessRepository,
  ) {}

  async getFeed(auth: AuthDto, dto: FeedSearchDto): Promise<FeedPageResponseDto> {
    const take = dto.take ?? DEFAULT_TAKE;
    const before = dto.before ? decodeFeedCursor(dto.before) : undefined;
    // every page of one traversal reads the feed as it was when the first page was read
    const snapshot = before?.snapshot ?? (await this.feed.now());
    const rows = await this.feed.getPage(auth.user.id, feedViewerOptions(auth), { before, snapshot, take: take + 1 });
    const page = rows.slice(0, take);
    const last = page.at(-1);
    return {
      items: page.map((row) => this.map(row)),
      nextCursor:
        rows.length > take && last ? encodeFeedCursor({ createdAt: last.createdAt, id: last.id, snapshot }) : null,
    };
  }

  async getUnseenCount(auth: AuthDto): Promise<FeedUnseenCountResponseDto> {
    const seenAt = await this.feed.getSeenAt(auth.user.id);
    return { count: await this.feed.countSince(auth.user.id, feedViewerOptions(auth), seenAt) };
  }

  async markSeen(auth: AuthDto, dto: FeedSeenDto): Promise<void> {
    const now = new Date();
    const seenAt = dto.seenAt ? storableTime(dto.seenAt) : now;
    if (!seenAt) {
      throw new BadRequestException('Invalid seenAt');
    }
    // a clock ahead of the server's never hides items still to come
    await this.feed.setSeenAt(auth.user.id, seenAt > now ? now : seenAt);
  }

  async getReactions(auth: AuthDto, assetId: string, dto: AssetReactionContextDto): Promise<AssetReactionsResponseDto> {
    const albumId = dto.albumId ?? null;
    await this.requireReactionAccess(auth, assetId, albumId);
    const rows = await this.feed.getReactions(assetId, albumId);
    return {
      reactions: rows.map(({ userId, userName, emoji, createdAt }) => ({
        user: { id: userId, name: userName },
        emoji,
        createdAt: asDateTimeString(createdAt),
      })),
    };
  }

  async upsertReaction(auth: AuthDto, assetId: string, dto: AssetReactionUpsertDto): Promise<void> {
    const albumId = dto.albumId ?? null;
    await this.requireReactionAccess(auth, assetId, albumId);
    await this.feed.upsertReaction({ userId: auth.user.id, assetId, albumId, emoji: dto.emoji });
  }

  /** Taking back your own reaction needs no access: it may be all that is left of an album you left. */
  async deleteReaction(auth: AuthDto, assetId: string, dto: AssetReactionContextDto): Promise<void> {
    await this.feed.deleteReaction({ userId: auth.user.id, assetId, albumId: dto.albumId ?? null });
  }

  /**
   * A reaction belongs to where the item was seen. In an album or space: the caller can read it, and the
   * item is in it and visible to them there. Without one: the item is the caller's own or shared with them
   * directly.
   */
  private async requireReactionAccess(auth: AuthDto, assetId: string, albumId: string | null) {
    if (albumId) {
      await requireAccess(this.access, { auth, permission: Permission.AlbumRead, ids: [albumId] });
      if (!(await this.feed.isVisibleInAlbum(albumId, assetId, feedViewerOptions(auth)))) {
        throw new BadRequestException('Not found or no access');
      }
      return;
    }
    await requireAccess(this.access, { auth, permission: Permission.AssetRead, ids: [assetId] });
    if (!(await this.feed.isOwnOrSharedDirectly(auth.user.id, assetId))) {
      throw new BadRequestException('Name the album or space this item is in');
    }
  }

  private map(row: FeedRow): FeedItemDto {
    const album = row.albumId ? { id: row.albumId, name: row.albumName ?? '' } : null;
    const isSpace = row.albumKind === AlbumKind.Space;
    return {
      id: row.id,
      kind: row.kind,
      actor: row.actorId ? { id: row.actorId, name: row.actorName ?? '' } : null,
      album: isSpace ? null : album,
      space: isSpace ? album : null,
      assetIds: row.assetIds,
      count: row.count,
      createdAt: asDateTimeString(row.createdAt),
      comment: row.comment,
      emoji: row.emoji,
    };
  }
}
