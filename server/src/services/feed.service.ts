import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  AssetReactionContextDto,
  AssetReactionUpsertDto,
  AssetReactionsResponseDto,
  AssetSharingResponseDto,
  FeedItemDto,
  FeedPageResponseDto,
  FeedSearchDto,
  FeedSeenDto,
  FeedUnseenCountResponseDto,
} from 'src/dtos/feed.dto.js';
import { AlbumKind, Permission } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { FeedCursor, FeedRepository, FeedRow } from 'src/repositories/feed.repository.js';
import { isGranted, requireAccess } from 'src/utils/access.js';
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

/** A `pg_snapshot` as text: `xmin:xmax:xip,...`. */
const PG_SNAPSHOT = /^\d{1,19}:\d{1,19}:(\d{1,19}(,\d{1,19})*)?$/;
const MAX_XID8 = 9_223_372_036_854_775_807n;

/** The longest snapshot a cursor carries; a longer one is left out, and paging falls back to time alone. */
export const MAX_CURSOR_SNAPSHOT = 4096;

/** A snapshot Postgres accepts: 1 ≤ xmin ≤ xmax, in range, and every in-progress xid in [xmin, xmax). */
const isPgSnapshot = (text: string) => {
  if (text.length > MAX_CURSOR_SNAPSHOT || !PG_SNAPSHOT.test(text)) {
    return false;
  }
  const [xmin, xmax, xip] = text.split(':', 3);
  const low = BigInt(xmin);
  const high = BigInt(xmax);
  if (low < 1n || low > high || high > MAX_XID8) {
    return false;
  }
  return xip.split(',').every((value) => value === '' || (BigInt(value) >= low && BigInt(value) < high));
};

/** The cursor's second field: the xid snapshot, or `t:<time>` for a time cutoff when the snapshot did not fit. */
const TIME_CUTOFF = 't:';

export const encodeFeedCursor = ({ createdAt, snapshot, cutoff, id }: FeedCursor) => {
  const seen = snapshot ?? (cutoff ? `${TIME_CUTOFF}${cutoff.toISOString()}` : '');
  return Buffer.from(`${createdAt.toISOString()}|${seen}|${id}`).toString('base64url');
};

export const decodeFeedCursor = (cursor: string): FeedCursor => {
  const [createdAtText, seen = '', ...rest] = Buffer.from(cursor, 'base64url').toString().split('|');
  const id = rest.join('|');
  const createdAt = storableTime(createdAtText ?? '');
  if (!createdAt || !id || id.includes('\0')) {
    throw new BadRequestException('Invalid feed cursor');
  }
  if (seen.startsWith(TIME_CUTOFF)) {
    const cutoff = storableTime(seen.slice(TIME_CUTOFF.length));
    if (!cutoff) {
      throw new BadRequestException('Invalid feed cursor');
    }
    return { createdAt, cutoff, id };
  }
  if (!isPgSnapshot(seen)) {
    throw new BadRequestException('Invalid feed cursor');
  }
  return { createdAt, snapshot: seen, id };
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
    // FL-875: read before the page, so a client that marks the page seen still knows what was new in it
    const seenAt = await this.feed.getSeenAt(auth.user.id);
    const rows = await this.feed.getPage(auth.user.id, feedViewerOptions(auth), { before, take: take + 1 });
    // every page of one traversal counts the source rows committed when its first page was read. A snapshot
    // too long to carry gives way to that page's time cutoff, so every cursor the server hands out passes its
    // own check and later pages still hold still.
    const first = rows[0];
    const seen: Pick<FeedCursor, 'snapshot' | 'cutoff'> = before
      ? { snapshot: before.snapshot, cutoff: before.cutoff }
      : first && isPgSnapshot(first.snapshot)
        ? { snapshot: first.snapshot }
        : { cutoff: first?.cutoff };
    const page = rows.slice(0, take);
    const last = page.at(-1);
    return {
      items: page.map((row) => this.map(row)),
      nextCursor:
        rows.length > take && last ? encodeFeedCursor({ createdAt: last.createdAt, id: last.id, ...seen }) : null,
      seenAt: seenAt?.toISOString() ?? null,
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

  /**
   * Where an item is shared and the activity on it in each place, limited to what the caller may see: the shared
   * albums and spaces they are in that show them the item, and for their own item, the partners holding a copy,
   * its direct shares and its public links. A Locked or rule-hidden item reaches partners only, so it lists no
   * other place. `unseen` compares other people's newest activity with the caller's family feed seen mark.
   */
  async getSharing(auth: AuthDto, assetId: string): Promise<AssetSharingResponseDto> {
    if (auth.oauthApp) {
      throw new ForbiddenException('Connected apps cannot view sharing details');
    }
    await requireAccess(this.access, { auth, permission: Permission.AssetRead, ids: [assetId] });
    const viewerId = auth.user.id;
    const isOwner = (await this.feed.getAssetOwnerId(assetId)) === viewerId;
    const canRead = (permission: Permission) =>
      !auth.apiKey || isGranted({ requested: [permission], current: auth.apiKey.permissions });
    const canReadAlbums = canRead(Permission.AlbumRead);
    const canReadActivity = canRead(Permission.ActivityRead);
    const canReadPartners = canRead(Permission.PartnerRead);
    const canReadUsers = canRead(Permission.UserRead);
    const canReadSharedLinks = canRead(Permission.SharedLinkRead);

    const hasOwnReactions = canReadActivity && (isOwner || (await this.feed.isOwnOrSharedDirectly(viewerId, assetId)));
    // the owner's list names everyone who can see the item; anyone else's, only where they see it themselves
    const placeOptions = isOwner ? {} : feedViewerOptions(auth);
    const [seenAt, places, own, partners, directShares, sharedLinkCount] = await Promise.all([
      canReadActivity ? this.feed.getSeenAt(viewerId) : null,
      canReadAlbums ? this.feed.getSharingPlaces(viewerId, assetId, placeOptions) : [],
      hasOwnReactions ? this.feed.getOwnReactionSummary(viewerId, assetId) : undefined,
      isOwner && canReadPartners ? this.feed.getSharingPartners(assetId) : [],
      isOwner && canReadUsers ? this.feed.getSharingDirectShares(assetId) : [],
      isOwner && canReadSharedLinks ? this.feed.countSharingLinks(assetId) : 0,
    ]);
    const activity = (value: Date | null) => {
      const latest = value ? new Date(value) : null;
      return {
        unseen: !!latest && (!seenAt || latest > seenAt),
        latestActivityAt: latest ? asDateTimeString(latest) : null,
      };
    };
    return {
      isOwner,
      places: places.map(({ albumId, name, kind, memberCount, reactionCount, commentCount, latestActivityAt }) => ({
        albumId,
        name,
        kind: kind === AlbumKind.Space ? 'space' : 'album',
        memberCount,
        reactionCount: canReadActivity ? reactionCount : 0,
        commentCount: canReadActivity ? commentCount : 0,
        ...(canReadActivity ? activity(latestActivityAt) : { unseen: false, latestActivityAt: null }),
      })),
      partners,
      directShares,
      sharedLinkCount,
      own: own ? { reactionCount: own.reactionCount, ...activity(own.latestActivityAt) } : null,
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
