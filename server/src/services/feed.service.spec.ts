import { BadRequestException } from '@nestjs/common';
import { AssetReactionUpsertDto, FeedSearchDto } from 'src/dtos/feed.dto.js';
import { AlbumKind, Permission } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AssetSharingPlaceRow, FeedRepository, FeedRow } from 'src/repositories/feed.repository.js';
import { FeedService, decodeFeedCursor, encodeFeedCursor, feedViewerOptions } from 'src/services/feed.service.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { automock, getMocks } from 'test/utils.js';

const row = (overrides: Partial<FeedRow> = {}): FeedRow => ({
  id: 'album:a:b:2026-12-01',
  kind: 'assets_added',
  actorId: 'actor-id',
  actorName: 'Sam',
  albumId: 'album-id',
  albumName: 'Holidays',
  albumKind: AlbumKind.Album,
  assetIds: ['asset-1', 'asset-2'],
  count: 2,
  createdAt: new Date('2026-12-01T10:00:00.123Z'),
  comment: null,
  emoji: null,
  snapshot: '100:105:101,103',
  cutoff: new Date('2026-12-02T00:00:00.000Z'),
  ...overrides,
});

const snapshot = '100:105:101,103';
const cursorOf = (text: string) => Buffer.from(text).toString('base64url');

describe(FeedService.name, () => {
  const feed = automock(FeedRepository, { args: [{}] });
  const mocks = getMocks();
  const sut = new FeedService(feed, mocks.access as unknown as AccessRepository);
  const auth = authStub.user1;

  beforeEach(() => {
    feed.resetAllMocks();
    feed.getPage.mockResolvedValue([]);
    feed.countSince.mockResolvedValue(0);
    feed.getSeenAt.mockResolvedValue(undefined);
    feed.setSeenAt.mockResolvedValue();
    feed.getReactions.mockResolvedValue([]);
    feed.upsertReaction.mockResolvedValue();
    feed.deleteReaction.mockResolvedValue();
    feed.isVisibleInAlbum.mockResolvedValue(true);
    feed.isOwnOrSharedDirectly.mockResolvedValue(true);
    mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
    mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set());
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
    mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set());
    mocks.access.asset.checkItemShareAccess.mockResolvedValue(new Set());
  });

  describe('cursor', () => {
    it('round-trips a cursor', () => {
      const cursor = { createdAt: new Date('2026-12-01T10:00:00.123Z'), snapshot, id: 'space:x:y:2026-12-01' };
      expect(decodeFeedCursor(encodeFeedCursor(cursor))).toEqual(cursor);
    });

    it('accepts every cursor it hands out, however busy the database', () => {
      const busy = `10000000:10099999:${Array.from({ length: 300 }, (_, i) => 10_000_000 + i).join(',')}`;
      const cursor = encodeFeedCursor({
        createdAt: new Date('2026-12-01T10:00:00.123Z'),
        snapshot: busy,
        id: `album:${'a'.repeat(36)}:${'b'.repeat(36)}:2026-12-01`,
      });
      expect(FeedSearchDto.schema.safeParse({ before: cursor }).success).toBe(true);
      expect(decodeFeedCursor(cursor).snapshot).toBe(busy);
    });

    it('round-trips a time cutoff cursor', () => {
      const cursor = {
        createdAt: new Date('2026-12-01T10:00:00.123Z'),
        cutoff: new Date('2026-12-01T11:00:00.000Z'),
        id: 'album:x:y:2026-12-01',
      };
      expect(decodeFeedCursor(encodeFeedCursor(cursor))).toEqual(cursor);
    });

    it('carries a time cutoff instead of a snapshot too long to carry', async () => {
      const huge = `1:99999999:${Array.from({ length: 600 }, (_, i) => 10_000_000 + i).join(',')}`;
      expect(huge.length).toBeGreaterThan(4096);
      const rows = [row({ id: 'a', snapshot: huge }), row({ id: 'b', snapshot: huge })];
      feed.getPage.mockResolvedValue(rows);

      const { nextCursor } = await sut.getFeed(auth, { take: 1 });

      expect(FeedSearchDto.schema.safeParse({ before: nextCursor }).success).toBe(true);
      const cursor = decodeFeedCursor(nextCursor!);
      expect(cursor).toEqual({ createdAt: rows[0].createdAt, id: 'a', cutoff: rows[0].cutoff });
      await sut.getFeed(auth, { take: 1, before: nextCursor! });
      expect(feed.getPage).toHaveBeenLastCalledWith(auth.user.id, expect.any(Object), { before: cursor, take: 2 });
    });

    it('refuses a cursor it did not make', () => {
      expect(() => decodeFeedCursor('not-a-cursor')).toThrow(BadRequestException);
    });

    it('refuses times the database cannot store and ids with a NUL byte', () => {
      const ok = '2026-12-01T10:00:00.000Z';
      const tooOld = '-271821-04-20T00:00:00.000Z';
      expect(() => decodeFeedCursor(cursorOf(`${tooOld}|${snapshot}|a`))).toThrow(BadRequestException);
      expect(() => decodeFeedCursor(cursorOf(`${ok}|${snapshot}|a\0b`))).toThrow(BadRequestException);
      expect(decodeFeedCursor(cursorOf(`${ok}|${snapshot}|a`))).toEqual({ createdAt: new Date(ok), snapshot, id: 'a' });
    });

    it('refuses a snapshot the database would not accept', () => {
      const ok = '2026-12-01T10:00:00.000Z';
      for (const bad of [
        '',
        'x',
        't:',
        't:nope',
        't:-271821-04-20T00:00:00.000Z',
        '5:4:',
        '0:4:',
        '1:4:9',
        '1:99999999999999999999:',
        `1:2:${'1,'.repeat(2048)}1`,
      ]) {
        expect(() => decodeFeedCursor(cursorOf(`${ok}|${bad}|a`))).toThrow(BadRequestException);
      }
      expect(decodeFeedCursor(cursorOf(`${ok}|7:7:|a`)).snapshot).toBe('7:7:');
    });
  });

  describe('getFeed', () => {
    it('says up to when the feed was seen before this read (FL-875)', async () => {
      feed.getPage.mockResolvedValue([row()]);
      expect((await sut.getFeed(auth, {})).seenAt).toBeNull();

      feed.getSeenAt.mockResolvedValue(new Date('2026-12-01T10:00:00.000Z'));
      expect((await sut.getFeed(auth, {})).seenAt).toBe('2026-12-01T10:00:00.000Z');
    });

    it('maps albums and spaces apart and names the actor without an email', async () => {
      feed.getPage.mockResolvedValue([
        row(),
        row({ id: 'space-event:1', kind: 'comment', albumKind: AlbumKind.Space, albumName: 'Family', comment: 'Hi' }),
        row({ id: 'partner:p:2026-12-01', kind: 'partner_assets', albumId: null, albumName: null, albumKind: null }),
      ]);

      const { items, nextCursor } = await sut.getFeed(auth, {});

      expect(nextCursor).toBeNull();
      expect(items[0]).toEqual({
        id: 'album:a:b:2026-12-01',
        kind: 'assets_added',
        actor: { id: 'actor-id', name: 'Sam' },
        album: { id: 'album-id', name: 'Holidays' },
        space: null,
        assetIds: ['asset-1', 'asset-2'],
        count: 2,
        createdAt: '2026-12-01T10:00:00.123Z',
        comment: null,
        emoji: null,
      });
      expect(items[1]).toMatchObject({ album: null, space: { id: 'album-id', name: 'Family' }, comment: 'Hi' });
      expect(items[2]).toMatchObject({ kind: 'partner_assets', album: null, space: null });
    });

    it('reads one extra row to know there is a next page, and pages from the last row shown', async () => {
      const rows = [row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' })];
      feed.getPage.mockResolvedValue(rows);

      const { items, nextCursor } = await sut.getFeed(auth, { take: 2 });

      expect(feed.getPage).toHaveBeenCalledWith(auth.user.id, expect.any(Object), { before: undefined, take: 3 });
      expect(items.map(({ id }) => id)).toEqual(['a', 'b']);
      expect(decodeFeedCursor(nextCursor!)).toEqual({ createdAt: rows[1].createdAt, id: 'b', snapshot });

      // a later page keeps the first page's snapshot, whichever snapshot it is read in itself
      feed.getPage.mockResolvedValue(rows.map((item) => ({ ...item, snapshot: '200:200:' })));
      const second = await sut.getFeed(auth, { take: 2, before: nextCursor! });
      expect(feed.getPage).toHaveBeenLastCalledWith(auth.user.id, expect.any(Object), {
        before: { createdAt: rows[1].createdAt, id: 'b', snapshot },
        take: 3,
      });
      expect(decodeFeedCursor(second.nextCursor!).snapshot).toBe(snapshot);
    });

    it("hides other owners' Locked-rule matches and sensitive media", async () => {
      await sut.getFeed(auth, {});
      expect(feed.getPage).toHaveBeenCalledWith(
        auth.user.id,
        { excludeNsfw: true, othersRulesViewerId: auth.user.id },
        expect.any(Object),
      );
    });
  });

  describe('seen', () => {
    it('counts from the stored mark', async () => {
      const seenAt = new Date('2026-12-01T00:00:00Z');
      feed.getSeenAt.mockResolvedValue(seenAt);
      feed.countSince.mockResolvedValue(4);
      await expect(sut.getUnseenCount(auth)).resolves.toEqual({ count: 4 });
      expect(feed.countSince).toHaveBeenCalledWith(auth.user.id, expect.any(Object), seenAt);
    });

    it('never stores a mark in the future', async () => {
      await sut.markSeen(auth, { seenAt: '2999-01-01T00:00:00.000Z' });
      const [, stored] = feed.setSeenAt.mock.calls[0];
      expect(stored.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('refuses a moment the database cannot store', async () => {
      await expect(sut.markSeen(auth, { seenAt: '-271821-04-20T00:00:00.000Z' })).rejects.toThrow(BadRequestException);
      expect(feed.setSeenAt).not.toHaveBeenCalled();
    });

    it('stores the given moment', async () => {
      await sut.markSeen(auth, { seenAt: '2026-12-01T00:00:00.000Z' });
      expect(feed.setSeenAt).toHaveBeenCalledWith(auth.user.id, new Date('2026-12-01T00:00:00.000Z'));
    });
  });

  describe('reactions', () => {
    it('takes the emoji as a plain string, checked against the six', () => {
      expect(AssetReactionUpsertDto.schema.safeParse({ emoji: '🎉' }).success).toBe(true);
      expect(AssetReactionUpsertDto.schema.safeParse({ emoji: '💩' }).success).toBe(false);
    });

    it('needs read access to the album', async () => {
      await expect(sut.upsertReaction(auth, 'asset-id', { emoji: '❤️', albumId: 'album-id' })).rejects.toThrow(
        BadRequestException,
      );
      expect(feed.upsertReaction).not.toHaveBeenCalled();
    });

    it('needs the item to be visible in that album', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-id']));
      feed.isVisibleInAlbum.mockResolvedValue(false);
      await expect(sut.upsertReaction(auth, 'asset-id', { emoji: '❤️', albumId: 'album-id' })).rejects.toThrow(
        BadRequestException,
      );
      expect(feed.upsertReaction).not.toHaveBeenCalled();
    });

    it('stores a reaction in an album the caller can read', async () => {
      mocks.access.album.checkSharedAlbumAccess.mockResolvedValue(new Set(['album-id']));
      await sut.upsertReaction(auth, 'asset-id', { emoji: '🎉', albumId: 'album-id' });
      expect(feed.upsertReaction).toHaveBeenCalledWith({
        userId: auth.user.id,
        assetId: 'asset-id',
        albumId: 'album-id',
        emoji: '🎉',
      });
    });

    it('without an album, needs the item to be the caller’s own or shared with them directly', async () => {
      mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set(['asset-id']));
      feed.isOwnOrSharedDirectly.mockResolvedValue(false);
      await expect(sut.upsertReaction(auth, 'asset-id', { emoji: '👍' })).rejects.toThrow(BadRequestException);

      feed.isOwnOrSharedDirectly.mockResolvedValue(true);
      await sut.upsertReaction(auth, 'asset-id', { emoji: '👍' });
      expect(feed.upsertReaction).toHaveBeenCalledWith(expect.objectContaining({ albumId: null }));
    });

    it('lets anyone take back their own reaction', async () => {
      await sut.deleteReaction(auth, 'asset-id', { albumId: 'album-id' });
      expect(feed.deleteReaction).toHaveBeenCalledWith({
        userId: auth.user.id,
        assetId: 'asset-id',
        albumId: 'album-id',
      });
    });

    it('reads reactions with names only', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-id']));
      const createdAt = new Date('2026-12-01T00:00:00.000Z');
      feed.getReactions.mockResolvedValue([{ userId: 'u', userName: 'Ana', emoji: '😂', createdAt }]);
      await expect(sut.getReactions(auth, 'asset-id', { albumId: 'album-id' })).resolves.toEqual({
        reactions: [{ user: { id: 'u', name: 'Ana' }, emoji: '😂', createdAt: '2026-12-01T00:00:00.000Z' }],
      });
    });
  });

  describe('sharing', () => {
    const place = (overrides: Partial<AssetSharingPlaceRow> = {}): AssetSharingPlaceRow => ({
      albumId: 'album-id',
      name: 'Trip',
      kind: AlbumKind.Album,
      memberCount: 3,
      reactionCount: 2,
      commentCount: 1,
      latestActivityAt: null,
      ...overrides,
    });

    beforeEach(() => {
      feed.getAssetOwnerId.mockResolvedValue(auth.user.id);
      feed.getSharingPlaces.mockResolvedValue([]);
      feed.getOwnReactionSummary.mockResolvedValue({ reactionCount: 0, latestActivityAt: null });
      feed.getSharingPartners.mockResolvedValue([]);
      feed.getSharingDirectShares.mockResolvedValue([]);
      feed.countSharingLinks.mockResolvedValue(0);
    });

    it('needs read access to the item', async () => {
      await expect(sut.getSharing(auth, 'asset-id')).rejects.toThrow(BadRequestException);
      expect(feed.getSharingPlaces).not.toHaveBeenCalled();
    });

    it('tells the owner every place, partner, direct share and link, with unseen activity from the feed mark', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-id']));
      feed.getSeenAt.mockResolvedValue(new Date('2026-12-01T00:00:00.000Z'));
      feed.getSharingPlaces.mockResolvedValue([
        place({ latestActivityAt: new Date('2026-12-02T00:00:00.000Z') }),
        place({ albumId: 'space-id', name: 'Family', kind: AlbumKind.Space, memberCount: 1, reactionCount: 0 }),
        place({
          albumId: 'old-id',
          kind: AlbumKind.Collection,
          latestActivityAt: new Date('2026-11-30T00:00:00.000Z'),
        }),
      ]);
      feed.getOwnReactionSummary.mockResolvedValue({
        reactionCount: 1,
        latestActivityAt: new Date('2026-12-03T00:00:00.000Z'),
      });
      feed.getSharingPartners.mockResolvedValue([{ id: 'sam', name: 'Sam' }]);
      feed.getSharingDirectShares.mockResolvedValue([{ id: 'lee', name: 'Lee' }]);
      feed.countSharingLinks.mockResolvedValue(2);

      await expect(sut.getSharing(auth, 'asset-id')).resolves.toEqual({
        isOwner: true,
        places: [
          {
            albumId: 'album-id',
            name: 'Trip',
            kind: 'album',
            memberCount: 3,
            reactionCount: 2,
            commentCount: 1,
            unseen: true,
            latestActivityAt: '2026-12-02T00:00:00.000Z',
          },
          expect.objectContaining({ albumId: 'space-id', kind: 'space', unseen: false, latestActivityAt: null }),
          expect.objectContaining({ albumId: 'old-id', kind: 'album', unseen: false }),
        ],
        partners: [{ id: 'sam', name: 'Sam' }],
        directShares: [{ id: 'lee', name: 'Lee' }],
        sharedLinkCount: 2,
        own: { reactionCount: 1, unseen: true, latestActivityAt: '2026-12-03T00:00:00.000Z' },
      });
      // the owner's places are not narrowed by their own filters
      expect(feed.getSharingPlaces).toHaveBeenCalledWith(auth.user.id, 'asset-id', {});
    });

    it('counts everything by others as unseen before the feed was ever marked', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-id']));
      feed.getSharingPlaces.mockResolvedValue([place({ latestActivityAt: new Date('2020-01-01T00:00:00.000Z') })]);
      const { places } = await sut.getSharing(auth, 'asset-id');
      expect(places[0].unseen).toBe(true);
    });

    it('tells someone else only the places they see it in, through their own filters', async () => {
      mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set(['asset-id']));
      feed.getAssetOwnerId.mockResolvedValue('someone-else');
      feed.isOwnOrSharedDirectly.mockResolvedValue(false);
      feed.getSharingPlaces.mockResolvedValue([place()]);

      await expect(sut.getSharing(auth, 'asset-id')).resolves.toEqual({
        isOwner: false,
        places: [expect.objectContaining({ albumId: 'album-id' })],
        partners: [],
        directShares: [],
        sharedLinkCount: 0,
        own: null,
      });
      expect(feed.getSharingPlaces).toHaveBeenCalledWith(auth.user.id, 'asset-id', feedViewerOptions(auth));
      expect(feed.getSharingPartners).not.toHaveBeenCalled();
      expect(feed.getSharingDirectShares).not.toHaveBeenCalled();
      expect(feed.countSharingLinks).not.toHaveBeenCalled();
      expect(feed.getOwnReactionSummary).not.toHaveBeenCalled();
    });

    it('gives a direct share recipient the reactions on the item itself', async () => {
      mocks.access.asset.checkItemShareAccess.mockResolvedValue(new Set(['asset-id']));
      feed.getAssetOwnerId.mockResolvedValue('someone-else');
      feed.isOwnOrSharedDirectly.mockResolvedValue(true);
      feed.getOwnReactionSummary.mockResolvedValue({ reactionCount: 3, latestActivityAt: null });

      const { own, partners } = await sut.getSharing(auth, 'asset-id');
      expect(own).toEqual({ reactionCount: 3, unseen: false, latestActivityAt: null });
      expect(partners).toEqual([]);
    });

    it('rejects OAuth app tokens on GET /assets/:id/sharing', async () => {
      const oauthAuth = { ...auth, oauthApp: { grantId: 'grant', clientId: 'client', scopes: ['library:read'] } };
      await expect(sut.getSharing(oauthAuth as never, 'asset-id')).rejects.toThrow(
        'Connected apps cannot view sharing details',
      );
      expect(feed.getSharingPlaces).not.toHaveBeenCalled();
      expect(feed.getSharingPartners).not.toHaveBeenCalled();
    });

    it('gates sharing sections by API key permissions', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-id']));
      feed.getAssetOwnerId.mockResolvedValue(auth.user.id);
      const narrowKeyAuth = { ...auth, apiKey: { id: 'key-1', permissions: [Permission.AssetRead] } };

      await expect(sut.getSharing(narrowKeyAuth as never, 'asset-id')).resolves.toEqual({
        isOwner: true,
        places: [],
        partners: [],
        directShares: [],
        sharedLinkCount: 0,
        own: null,
      });
      expect(feed.getSharingPlaces).not.toHaveBeenCalled();
      expect(feed.getSharingPartners).not.toHaveBeenCalled();
      expect(feed.getSharingDirectShares).not.toHaveBeenCalled();
      expect(feed.countSharingLinks).not.toHaveBeenCalled();
      expect(feed.getOwnReactionSummary).not.toHaveBeenCalled();
    });
  });
});
