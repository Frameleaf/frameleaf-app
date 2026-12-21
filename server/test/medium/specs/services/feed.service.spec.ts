import { BadRequestException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { vi } from 'vitest';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumKind, AlbumUserRole, AssetLockReason, SharedSpaceEventType, UserMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { FeedRepository } from 'src/repositories/feed.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { FeedService, decodeFeedCursor } from 'src/services/feed.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getActiveForkKyselyDB } from 'test/utils.js';

/**
 * FL-861: the family feed against real PostgreSQL, across shared albums, shared spaces and partners: what
 * a member is told, what is grouped, what is never shown (their own actions, Locked and rule-hidden
 * items), who may react, and that paging holds still while new activity arrives.
 */
describe('FeedService (medium)', () => {
  let database: Kysely<DB>;

  beforeAll(async () => {
    database = await getActiveForkKyselyDB();
  });

  const authOf = (id: string): AuthDto => factory.auth({ user: { id } });

  const setup = async () => {
    const { ctx } = newMediumService(BaseService, {
      database,
      real: [
        AccessRepository,
        AlbumRepository,
        AlbumUserRepository,
        AssetRepository,
        PartnerRepository,
        PersonRepository,
        StackRepository,
        TagRepository,
        UserRepository,
      ],
      mock: [LoggingRepository],
    });
    const repository = new FeedRepository(database);
    const sut = new FeedService(repository, ctx.get(AccessRepository));
    const { user: me } = await ctx.newUser({ name: 'Me' });
    const { user: sam } = await ctx.newUser({ name: 'Sam' });
    return { ctx, sut, repository, me, sam };
  };

  const spaceEvent = (values: {
    albumId: string;
    actorId: string;
    type: SharedSpaceEventType;
    assetIds?: string[];
    activityId?: string;
    createdAt?: Date;
  }) => database.insertInto('shared_space_event').values(values).execute();

  const partnerCopy = (copyId: string, ownerId: string, partnerId: string, createdAt = new Date()) =>
    sql`insert into asset_origin ("assetId", "sourceAssetId", "ownerId", "rootOwnerId", "partnerSharedById", "createdAt")
        values (${copyId}::uuid, null, ${ownerId}::uuid, ${partnerId}::uuid, ${partnerId}::uuid, ${createdAt}::timestamptz)`.execute(
      database,
    );

  it('groups another member’s new space items and leaves out the caller’s own', async () => {
    const { ctx, sut, me, sam } = await setup();
    const { album: space } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Family', kind: AlbumKind.Space });
    await ctx.newAlbumUser({ albumId: space.id, userId: me.id, role: AlbumUserRole.Editor });

    const samItems = [];
    for (let i = 0; i < 3; i++) {
      const { asset } = await ctx.newAsset({ ownerId: sam.id });
      await ctx.newAlbumAsset({ albumId: space.id, assetId: asset.id });
      samItems.push(asset.id);
    }
    await spaceEvent({
      albumId: space.id,
      actorId: sam.id,
      type: SharedSpaceEventType.AssetsAdded,
      assetIds: samItems.slice(0, 2),
    });
    await spaceEvent({
      albumId: space.id,
      actorId: sam.id,
      type: SharedSpaceEventType.AssetsAdded,
      assetIds: samItems.slice(2),
    });

    const { asset: mine } = await ctx.newAsset({ ownerId: me.id });
    await ctx.newAlbumAsset({ albumId: space.id, assetId: mine.id });
    await spaceEvent({
      albumId: space.id,
      actorId: me.id,
      type: SharedSpaceEventType.AssetsAdded,
      assetIds: [mine.id],
    });

    const { items } = await sut.getFeed(authOf(me.id), {});
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'assets_added',
      actor: { id: sam.id, name: 'Sam' },
      space: { id: space.id, name: 'Family' },
      album: null,
      count: 3,
    });
    expect(items[0].assetIds.toSorted()).toEqual(samItems.toSorted());

    // Sam's feed has my addition, not his own
    const { items: samFeed } = await sut.getFeed(authOf(sam.id), {});
    expect(samFeed).toHaveLength(1);
    expect(samFeed[0]).toMatchObject({ actor: { id: me.id }, assetIds: [mine.id], count: 1 });
  });

  it('shows partner arrivals once per partner per day with a count', async () => {
    const { ctx, sut, me, sam } = await setup();
    await ctx.newPartner({ sharedById: sam.id, sharedWithId: me.id });
    const dayOne = new Date('2026-12-01T09:00:00.000Z');
    const dayTwo = new Date('2026-12-02T09:00:00.000Z');
    for (const createdAt of [dayOne, new Date('2026-12-01T18:00:00.000Z'), dayTwo]) {
      const { asset } = await ctx.newAsset({ ownerId: me.id });
      await partnerCopy(asset.id, me.id, sam.id, createdAt);
    }
    // my own uploads are no arrival
    await ctx.newAsset({ ownerId: me.id });

    const { items } = await sut.getFeed(authOf(me.id), {});
    expect(items.map(({ kind, count, actor }) => ({ kind, count, actor: actor?.id }))).toEqual([
      { kind: 'partner_assets', count: 1, actor: sam.id },
      { kind: 'partner_assets', count: 2, actor: sam.id },
    ]);
  });

  it('shows shared album additions and comments, never the caller’s own', async () => {
    const { ctx, sut, me, sam } = await setup();
    const { asset } = await ctx.newAsset({ ownerId: sam.id });
    const { album } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Trip' }, [asset.id]);
    await ctx.newAlbumUser({ albumId: album.id, userId: me.id, role: AlbumUserRole.Viewer });
    await database
      .insertInto('activity')
      .values([
        { albumId: album.id, assetId: asset.id, userId: sam.id, comment: 'Look at this' },
        { albumId: album.id, assetId: asset.id, userId: me.id, comment: 'Mine' },
      ])
      .execute();

    const { items } = await sut.getFeed(authOf(me.id), {});
    expect(items.map(({ kind }) => kind).toSorted()).toEqual(['assets_added', 'comment']);
    expect(items.find(({ kind }) => kind === 'comment')).toMatchObject({
      actor: { id: sam.id, name: 'Sam' },
      album: { id: album.id, name: 'Trip' },
      assetIds: [asset.id],
      comment: 'Look at this',
    });
    for (const item of items) {
      expect(item.actor?.id).not.toBe(me.id);
      expect(JSON.stringify(item)).not.toContain('@');
    }
  });

  it('never shows Locked or rule-hidden items, from any source', async () => {
    const { ctx, sut, me, sam } = await setup();
    const { album: space } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Family', kind: AlbumKind.Space });
    await ctx.newAlbumUser({ albumId: space.id, userId: me.id, role: AlbumUserRole.Editor });
    const { album } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Trip' });
    await ctx.newAlbumUser({ albumId: album.id, userId: me.id, role: AlbumUserRole.Viewer });

    const { asset: locked } = await ctx.newAsset({ ownerId: sam.id });
    await ctx.get(AssetRepository).lock([locked.id], AssetLockReason.Marked, sam.id);
    const { asset: byPerson } = await ctx.newAsset({ ownerId: sam.id });
    const { person } = await ctx.newPerson({ ownerId: sam.id, name: 'Secret' });
    await ctx.newAssetFace({ assetId: byPerson.id, personGroupId: person.personGroupId });
    await ctx.get(UserRepository).upsertMetadata(sam.id, {
      key: UserMetadataKey.Preferences,
      value: { privacy: { suppression: { personIds: [person.personGroupId], tagIds: [], petIds: [] } } },
    });
    const hidden = [locked.id, byPerson.id];

    for (const id of hidden) {
      await ctx.newAlbumAsset({ albumId: space.id, assetId: id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: id });
      await sql`insert into asset_reaction ("userId", "assetId", "albumId", emoji) values (${sam.id}::uuid, ${id}::uuid, ${album.id}::uuid, '❤️')`.execute(
        database,
      );
    }
    await spaceEvent({ albumId: space.id, actorId: sam.id, type: SharedSpaceEventType.AssetsAdded, assetIds: hidden });
    const comments = await database
      .insertInto('activity')
      .values(
        hidden.flatMap((assetId) => [
          { albumId: album.id, assetId, userId: sam.id, comment: 'album comment' },
          { albumId: space.id, assetId, userId: sam.id, comment: 'space comment' },
        ]),
      )
      .returning(['id', 'albumId'])
      .execute();
    for (const { id, albumId } of comments) {
      if (albumId === space.id) {
        await spaceEvent({ albumId, actorId: sam.id, type: SharedSpaceEventType.Comment, activityId: id });
      }
    }
    // a locked partner copy is no arrival either
    await ctx.newPartner({ sharedById: sam.id, sharedWithId: me.id });
    const { asset: lockedCopy } = await ctx.newAsset({ ownerId: me.id });
    await ctx.get(AssetRepository).lock([lockedCopy.id], AssetLockReason.Marked, me.id);
    await partnerCopy(lockedCopy.id, me.id, sam.id);

    await expect(sut.getFeed(authOf(me.id), {})).resolves.toEqual({ items: [], nextCursor: null, seenAt: null });
    await expect(sut.getUnseenCount(authOf(me.id))).resolves.toEqual({ count: 0 });
    // and the reaction cannot be made by someone who cannot see the item
    await expect(sut.upsertReaction(authOf(me.id), locked.id, { emoji: '😮', albumId: album.id })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('reactions need read access, show in the feed and on the item, and go when access goes', async () => {
    const { ctx, sut, me, sam } = await setup();
    const { user: outsider } = await ctx.newUser({ name: 'Outsider' });
    const { asset } = await ctx.newAsset({ ownerId: me.id });
    const { album } = await ctx.newAlbum({ ownerId: me.id, albumName: 'Trip' }, [asset.id]);
    await ctx.newAlbumUser({ albumId: album.id, userId: sam.id, role: AlbumUserRole.Viewer });

    await expect(sut.upsertReaction(authOf(outsider.id), asset.id, { emoji: '❤️', albumId: album.id })).rejects.toThrow(
      BadRequestException,
    );
    await expect(sut.upsertReaction(authOf(sam.id), asset.id, { emoji: '❤️' })).rejects.toThrow(BadRequestException);

    await sut.upsertReaction(authOf(sam.id), asset.id, { emoji: '❤️', albumId: album.id });
    // reacting again replaces the emoji
    await sut.upsertReaction(authOf(sam.id), asset.id, { emoji: '🎉', albumId: album.id });

    const { reactions } = await sut.getReactions(authOf(me.id), asset.id, { albumId: album.id });
    expect(reactions).toEqual([{ user: { id: sam.id, name: 'Sam' }, emoji: '🎉', createdAt: expect.any(String) }]);
    const { items } = await sut.getFeed(authOf(me.id), {});
    expect(items).toEqual([expect.objectContaining({ kind: 'reaction', emoji: '🎉', assetIds: [asset.id] })]);

    // Sam leaves the album: his reaction no longer shows
    await ctx.get(AlbumUserRepository).delete({ albumId: album.id, userId: sam.id });
    await expect(sut.getReactions(authOf(me.id), asset.id, { albumId: album.id })).resolves.toEqual({ reactions: [] });
    await expect(sut.getFeed(authOf(me.id), {})).resolves.toEqual({ items: [], nextCursor: null, seenAt: null });

    // and he can still take it back
    await sut.deleteReaction(authOf(sam.id), asset.id, { albumId: album.id });
    const { rows } = await sql`select 1 from asset_reaction where "assetId" = ${asset.id}::uuid`.execute(database);
    expect(rows).toHaveLength(0);
  });

  it('keeps pages stable while new activity arrives, and counts unseen items from the mark', async () => {
    const { ctx, sut, me, sam } = await setup();
    const { asset } = await ctx.newAsset({ ownerId: sam.id });
    const { album } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Trip' }, [asset.id]);
    await ctx.newAlbumUser({ albumId: album.id, userId: me.id, role: AlbumUserRole.Viewer });
    const base = Date.parse('2026-11-01T12:00:00.000Z');
    await database
      .insertInto('activity')
      .values(
        Array.from({ length: 5 }, (_, i) => ({
          albumId: album.id,
          userId: sam.id,
          comment: `comment ${i}`,
          // two share a millisecond: the id breaks the tie
          createdAt: new Date(base + Math.min(i, 3) * 1000),
        })),
      )
      .execute();
    await database
      .updateTable('album_asset')
      .set({ createdAt: new Date(base - 60_000) })
      .where('albumId', '=', album.id)
      .execute();

    const auth = authOf(me.id);
    const first = await sut.getFeed(auth, { take: 2 });
    expect(first.items).toHaveLength(2);

    // new comments arrive between pages
    await database.insertInto('activity').values({ albumId: album.id, userId: sam.id, comment: 'late' }).execute();

    const second = await sut.getFeed(auth, { take: 2, before: first.nextCursor! });
    const third = await sut.getFeed(auth, { take: 10, before: second.nextCursor! });
    expect(third.nextCursor).toBeNull();
    const paged = [...first.items, ...second.items, ...third.items].map(({ id }) => id);
    expect(new Set(paged).size).toBe(paged.length);
    expect(paged).toHaveLength(6);
    expect([...first.items, ...second.items, ...third.items].map(({ comment }) => comment)).not.toContain('late');

    await expect(sut.getUnseenCount(auth)).resolves.toEqual({ count: 7 });
    await sut.markSeen(auth, { seenAt: new Date(base + 1500).toISOString() });
    await expect(sut.getUnseenCount(auth)).resolves.toEqual({ count: 4 });
    // an older mark never moves it back
    await sut.markSeen(auth, { seenAt: new Date(base - 3_600_000).toISOString() });
    await expect(sut.getUnseenCount(auth)).resolves.toEqual({ count: 4 });
  });

  it('keeps an unread group on later pages when it grows during the traversal', async () => {
    const { ctx, sut, me, sam } = await setup();
    const now = Date.now();
    const { asset: first } = await ctx.newAsset({ ownerId: sam.id });
    const { album } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Trip' });
    await ctx.newAlbumUser({ albumId: album.id, userId: me.id, role: AlbumUserRole.Viewer });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: first.id });
    await database
      .updateTable('album_asset')
      .set({ createdAt: new Date(now - 600_000) })
      .where('albumId', '=', album.id)
      .execute();
    await database
      .insertInto('activity')
      .values([
        { albumId: album.id, userId: sam.id, comment: 'older', createdAt: new Date(now - 300_000) },
        { albumId: album.id, userId: sam.id, comment: 'newer', createdAt: new Date(now - 60_000) },
      ])
      .execute();

    const auth = authOf(me.id);
    const firstPage = await sut.getFeed(auth, { take: 1 });
    expect(firstPage.items.map(({ comment }) => comment)).toEqual(['newer']);

    // Sam adds to the same album now: the group's latest change moves past the cursor
    const { asset: late } = await ctx.newAsset({ ownerId: sam.id });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: late.id });

    const rest = await sut.getFeed(auth, { take: 10, before: firstPage.nextCursor! });
    expect(rest.items.map(({ kind }) => kind)).toEqual(['comment', 'assets_added']);
    expect(rest.items[1]).toMatchObject({ assetIds: [first.id], count: 1 });

    // a new first page shows it
    const fresh = await sut.getFeed(auth, {});
    expect(fresh.items[0]).toMatchObject({ kind: 'assets_added' });
    expect(fresh.items[0].assetIds).toContain(late.id);
  });

  it('keeps a group page 1 could see on page 2 when the cursor carries a time cutoff', async () => {
    const { ctx, sut, repository, me, sam } = await setup();
    const { album } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Trip' });
    await ctx.newAlbumUser({ albumId: album.id, userId: me.id, role: AlbumUserRole.Viewer });
    // both written just now, well inside any lag a cutoff could trail page 1 by; the group a second older by the
    // database clock, so the two never share a millisecond and the order holds
    const { asset } = await ctx.newAsset({ ownerId: sam.id });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
    await database
      .updateTable('album_asset')
      .set({ createdAt: sql<Date>`clock_timestamp() - interval '1 second'` })
      .where('albumId', '=', album.id)
      .execute();
    await database.insertInto('activity').values({ albumId: album.id, userId: sam.id, comment: 'hi' }).execute();

    // a snapshot too long to carry: the cursor falls back to a time cutoff
    const huge = `1:99999999:${Array.from({ length: 600 }, (_, i) => 10_000_000 + i).join(',')}`;
    const getPage = repository.getPage.bind(repository);
    vi.spyOn(repository, 'getPage').mockImplementation(async (...args) =>
      (await getPage(...args)).map((row) => ({ ...row, snapshot: huge })),
    );

    const auth = authOf(me.id);
    const firstPage = await sut.getFeed(auth, { take: 1 });
    expect(firstPage.items.map(({ kind }) => kind)).toEqual(['comment']);
    const cursor = decodeFeedCursor(firstPage.nextCursor!);
    expect(cursor.snapshot).toBeUndefined();
    expect(cursor.cutoff).toBeInstanceOf(Date);

    const rest = await sut.getFeed(auth, { take: 10, before: firstPage.nextCursor! });
    expect(rest.items).toHaveLength(1);
    expect(rest.items[0]).toMatchObject({ kind: 'assets_added', assetIds: [asset.id] });
  });

  it('counts an item added to a space twice in one day once', async () => {
    const { ctx, sut, me, sam } = await setup();
    const { album: space } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Family', kind: AlbumKind.Space });
    await ctx.newAlbumUser({ albumId: space.id, userId: me.id, role: AlbumUserRole.Editor });
    const { asset: a } = await ctx.newAsset({ ownerId: sam.id });
    const { asset: b } = await ctx.newAsset({ ownerId: sam.id });
    await ctx.newAlbumAsset({ albumId: space.id, assetId: a.id });
    await ctx.newAlbumAsset({ albumId: space.id, assetId: b.id });
    const day = Date.parse('2026-12-01T08:00:00.000Z');
    await spaceEvent({
      albumId: space.id,
      actorId: sam.id,
      type: SharedSpaceEventType.AssetsAdded,
      assetIds: [a.id],
      createdAt: new Date(day),
    });
    await spaceEvent({
      albumId: space.id,
      actorId: sam.id,
      type: SharedSpaceEventType.AssetsAdded,
      assetIds: [a.id, b.id],
      createdAt: new Date(day + 3_600_000),
    });

    const { items } = await sut.getFeed(authOf(me.id), {});
    expect(items).toHaveLength(1);
    expect(items[0].count).toBe(2);
    expect(items[0].assetIds.toSorted()).toEqual([a.id, b.id].toSorted());
    expect(items[0].createdAt).toBe(new Date(day + 3_600_000).toISOString());
  });

  it('counts on later pages only rows committed when the first page was read, on every source', async () => {
    const { ctx, sut, me, sam } = await setup();
    const { album: space } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Family', kind: AlbumKind.Space });
    await ctx.newAlbumUser({ albumId: space.id, userId: me.id, role: AlbumUserRole.Editor });
    const { album } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Trip' });
    await ctx.newAlbumUser({ albumId: album.id, userId: me.id, role: AlbumUserRole.Viewer });
    const base = Date.parse('2026-11-01T12:00:00.000Z');
    await database
      .insertInto('activity')
      .values([
        { albumId: album.id, userId: sam.id, comment: 'first', createdAt: new Date(base) },
        { albumId: album.id, userId: sam.id, comment: 'second', createdAt: new Date(base - 1000) },
      ])
      .execute();

    const auth = authOf(me.id);
    const firstPage = await sut.getFeed(auth, { take: 1 });
    expect(firstPage.items.map(({ comment }) => comment)).toEqual(['first']);

    // after the first page, rows on every source arrive stamped well below the cursor
    const old = new Date(base - 3_600_000);
    const { asset: inSpace } = await ctx.newAsset({ ownerId: sam.id });
    await ctx.newAlbumAsset({ albumId: space.id, assetId: inSpace.id });
    await spaceEvent({
      albumId: space.id,
      actorId: sam.id,
      type: SharedSpaceEventType.AssetsAdded,
      assetIds: [inSpace.id],
      createdAt: old,
    });
    const { asset: inAlbum } = await ctx.newAsset({ ownerId: sam.id });
    await ctx.newAlbumAsset({ albumId: album.id, assetId: inAlbum.id });
    await database.updateTable('album_asset').set({ createdAt: old }).where('assetId', '=', inAlbum.id).execute();
    const { asset: copy } = await ctx.newAsset({ ownerId: me.id });
    await partnerCopy(copy.id, me.id, sam.id, old);
    await database
      .insertInto('activity')
      .values({ albumId: album.id, userId: sam.id, comment: 'late', createdAt: old })
      .execute();
    await sql`insert into asset_reaction ("userId", "assetId", "albumId", emoji, "createdAt")
      values (${sam.id}::uuid, ${inAlbum.id}::uuid, ${album.id}::uuid, '👍', ${old}::timestamptz)`.execute(database);

    const rest = await sut.getFeed(auth, { take: 20, before: firstPage.nextCursor! });
    expect(rest.items.map(({ comment }) => comment)).toEqual(['second']);

    const fresh = await sut.getFeed(auth, { take: 20 });
    expect(fresh.items.map(({ kind }) => kind).toSorted()).toEqual([
      'assets_added',
      'assets_added',
      'comment',
      'comment',
      'comment',
      'partner_assets',
      'reaction',
    ]);
  });

  it('keeps an unread group when a write held open through the first page commits before the next', async () => {
    const { ctx, sut, me, sam } = await setup();
    const { asset: first } = await ctx.newAsset({ ownerId: sam.id });
    const { asset: late } = await ctx.newAsset({ ownerId: sam.id });
    const { album } = await ctx.newAlbum({ ownerId: sam.id, albumName: 'Trip' }, [first.id]);
    await ctx.newAlbumUser({ albumId: album.id, userId: me.id, role: AlbumUserRole.Viewer });
    const base = Date.parse('2026-11-01T12:00:00.000Z');
    await database
      .updateTable('album_asset')
      .set({ createdAt: new Date(base - 600_000) })
      .where('albumId', '=', album.id)
      .execute();
    await database
      .insertInto('activity')
      .values([
        { albumId: album.id, userId: sam.id, comment: 'newer', createdAt: new Date(base) },
        { albumId: album.id, userId: sam.id, comment: 'older', createdAt: new Date(base - 300_000) },
      ])
      .execute();

    let inserted!: () => void;
    let release!: () => void;
    const insertedSignal = new Promise<void>((resolve) => (inserted = resolve));
    const releaseSignal = new Promise<void>((resolve) => (release = resolve));
    // stamped above the cursor the first page will hand out, and not committed until that page is read
    const held = database.transaction().execute(async (trx) => {
      await trx
        .insertInto('album_asset')
        .values({ albumId: album.id, assetId: late.id, createdAt: new Date(base + 60_000) })
        .execute();
      inserted();
      await releaseSignal;
    });
    await insertedSignal;

    const auth = authOf(me.id);
    const firstPage = await sut.getFeed(auth, { take: 1 });
    expect(firstPage.items.map(({ comment }) => comment)).toEqual(['newer']);

    release();
    await held;

    const rest = await sut.getFeed(auth, { take: 10, before: firstPage.nextCursor! });
    expect(rest.items.map(({ kind }) => kind)).toEqual(['comment', 'assets_added']);
    expect(rest.items[1]).toMatchObject({ assetIds: [first.id], count: 1 });

    const fresh = await sut.getFeed(auth, {});
    expect(fresh.items[0]).toMatchObject({ kind: 'assets_added', count: 2 });
  });

  describe('sharing', () => {
    const react = (userId: string, assetId: string, albumId: string | null, createdAt = new Date()) =>
      sql`insert into asset_reaction ("userId", "assetId", "albumId", emoji, "createdAt")
        values (${userId}::uuid, ${assetId}::uuid, ${albumId}::uuid, '❤️', ${createdAt}::timestamptz)`.execute(
        database,
      );
    const comment = (userId: string, assetId: string, albumId: string, createdAt = new Date()) =>
      database.insertInto('activity').values({ userId, assetId, albumId, comment: 'lovely', createdAt }).execute();
    const shareDirectly = (ownerId: string, assetId: string, sharedWithId: string) =>
      sql`insert into asset_user_share ("ownerId", "assetId", "sharedWithId")
        values (${ownerId}::uuid, ${assetId}::uuid, ${sharedWithId}::uuid)`.execute(database);
    const copyFor = (copyId: string, sourceId: string, ownerId: string, sharedById: string) =>
      sql`insert into asset_origin ("assetId", "sourceAssetId", "ownerId", "rootOwnerId", "partnerSharedById")
        values (${copyId}::uuid, ${sourceId}::uuid, ${ownerId}::uuid, ${sharedById}::uuid, ${sharedById}::uuid)`.execute(
        database,
      );
    const newLink = async (
      userId: string,
      values: { albumId?: string; assetId?: string; expiresAt?: Date; uploadOnly?: boolean },
    ) => {
      const { rows } = await sql<{ id: string }>`
        insert into shared_link ("userId", key, type, "albumId", "expiresAt", "uploadOnly")
        values (${userId}::uuid, decode(md5(random()::text), 'hex'), ${values.albumId ? 'ALBUM' : 'INDIVIDUAL'},
          ${values.albumId ?? null}::uuid, ${values.expiresAt ?? null}::timestamptz, ${values.uploadOnly ?? false})
        returning id`.execute(database);
      if (values.assetId) {
        await sql`insert into shared_link_asset ("sharedLinkId", "assetId")
          values (${rows[0].id}::uuid, ${values.assetId}::uuid)`.execute(database);
      }
    };

    const sharedItem = async () => {
      const { ctx, sut, repository, me, sam } = await setup();
      const { user: lee } = await ctx.newUser({ name: 'Lee' });
      const { user: ana } = await ctx.newUser({ name: 'Ana' });
      const { asset } = await ctx.newAsset({ ownerId: me.id });
      const { album: trip } = await ctx.newAlbum({ ownerId: me.id, albumName: 'Trip' }, [asset.id]);
      await ctx.newAlbumUser({ albumId: trip.id, userId: sam.id, role: AlbumUserRole.Viewer });
      // an album only I am in shares nothing; a space always counts as shared
      await ctx.newAlbum({ ownerId: me.id, albumName: 'Solo' }, [asset.id]);
      const { album: space } = await ctx.newAlbum({ ownerId: me.id, albumName: 'Family', kind: AlbumKind.Space }, [
        asset.id,
      ]);
      // Ana's album holds the item too, but I am not in it
      const { album: hers } = await ctx.newAlbum({ ownerId: ana.id, albumName: 'Hers' }, [asset.id]);
      await ctx.newAlbumUser({ albumId: hers.id, userId: sam.id, role: AlbumUserRole.Viewer });

      // Lee is my partner and holds a copy; Sam has the item shared directly
      await ctx.newPartner({ sharedById: me.id, sharedWithId: lee.id });
      const { asset: copy } = await ctx.newAsset({ ownerId: lee.id });
      await copyFor(copy.id, asset.id, lee.id, me.id);
      await shareDirectly(me.id, asset.id, sam.id);
      return { ctx, sut, repository, me, sam, lee, ana, asset, trip, space, hers };
    };

    it('tells the owner every place, partner, direct share and link, and what is unseen', async () => {
      const { ctx, sut, repository, me, sam, lee, asset, trip, space } = await sharedItem();
      const earlier = new Date('2026-12-01T10:00:00.000Z');
      const later = new Date('2026-12-01T12:00:00.000Z');
      await react(me.id, asset.id, trip.id, later);
      await react(sam.id, asset.id, trip.id, earlier);
      await comment(sam.id, asset.id, trip.id, earlier);
      await react(sam.id, asset.id, null, earlier);
      await repository.setSeenAt(me.id, new Date('2026-12-01T09:00:00.000Z'));

      // a link to the item, a link to its album, and two that show nothing
      await newLink(me.id, { assetId: asset.id });
      await newLink(me.id, { albumId: trip.id });
      await newLink(me.id, { assetId: asset.id, expiresAt: new Date('2020-01-01T00:00:00.000Z') });
      await newLink(me.id, { albumId: trip.id, uploadOnly: true });
      const { album: other } = await ctx.newAlbum({ ownerId: me.id, albumName: 'Other' });
      await newLink(me.id, { albumId: other.id });

      const sharing = await sut.getSharing(authOf(me.id), asset.id);
      expect(sharing).toEqual({
        isOwner: true,
        places: [
          {
            albumId: trip.id,
            name: 'Trip',
            kind: 'album',
            memberCount: 2,
            reactionCount: 2,
            commentCount: 1,
            unseen: true,
            latestActivityAt: earlier.toISOString(),
          },
          {
            albumId: space.id,
            name: 'Family',
            kind: 'space',
            memberCount: 1,
            reactionCount: 0,
            commentCount: 0,
            unseen: false,
            latestActivityAt: null,
          },
        ],
        partners: [{ id: lee.id, name: 'Lee' }],
        directShares: [{ id: sam.id, name: 'Sam' }],
        sharedLinkCount: 2,
        own: { reactionCount: 1, unseen: true, latestActivityAt: earlier.toISOString() },
      });

      // marking the feed seen past Sam's activity leaves nothing unseen
      await repository.setSeenAt(me.id, new Date('2026-12-01T11:00:00.000Z'));
      const seen = await sut.getSharing(authOf(me.id), asset.id);
      expect(seen.places.map(({ unseen }) => unseen)).toEqual([false, false]);
      expect(seen.own?.unseen).toBe(false);
    });

    it('tells someone else only the places they are in, and nothing about the owner’s audience', async () => {
      const { sut, me, sam, asset, trip, hers } = await sharedItem();
      await newLink(me.id, { assetId: asset.id });
      await react(me.id, asset.id, trip.id);
      await comment(me.id, asset.id, trip.id);

      const sharing = await sut.getSharing(authOf(sam.id), asset.id);
      expect(sharing).toEqual({
        isOwner: false,
        places: [
          expect.objectContaining({
            albumId: trip.id,
            memberCount: 2,
            reactionCount: 1,
            commentCount: 1,
            unseen: true,
          }),
          expect.objectContaining({ albumId: hers.id, name: 'Hers', memberCount: 2, reactionCount: 0 }),
        ],
        partners: [],
        directShares: [],
        sharedLinkCount: 0,
        own: { reactionCount: 0, unseen: false, latestActivityAt: null },
      });
    });

    it('counts no comments where comments are turned off, and no reactions from people who left', async () => {
      const { ctx, sut, me, sam, asset, trip } = await sharedItem();
      await comment(sam.id, asset.id, trip.id);
      await react(sam.id, asset.id, trip.id);
      await database.updateTable('album').set({ isActivityEnabled: false }).where('id', '=', trip.id).execute();
      await ctx.get(AlbumUserRepository).delete({ albumId: trip.id, userId: sam.id });
      const { user: kim } = await ctx.newUser({ name: 'Kim' });
      await ctx.newAlbumUser({ albumId: trip.id, userId: kim.id, role: AlbumUserRole.Viewer });

      const { places } = await sut.getSharing(authOf(me.id), asset.id);
      expect(places[0]).toMatchObject({ albumId: trip.id, reactionCount: 0, commentCount: 0, unseen: false });
    });

    it('lists only partners for an item its owner’s Locked rules hide, and nothing for others', async () => {
      const { ctx, sut, me, sam, lee, asset } = await sharedItem();
      await newLink(me.id, { assetId: asset.id });
      const { person } = await ctx.newPerson({ ownerId: me.id, name: 'Secret' });
      await ctx.newAssetFace({ assetId: asset.id, personGroupId: person.personGroupId });
      await ctx.get(UserRepository).upsertMetadata(me.id, {
        key: UserMetadataKey.Preferences,
        value: { privacy: { suppression: { personIds: [person.personGroupId], tagIds: [], petIds: [] } } },
      });

      await expect(sut.getSharing(authOf(me.id), asset.id)).resolves.toEqual({
        isOwner: true,
        places: [],
        partners: [{ id: lee.id, name: 'Lee' }],
        directShares: [],
        sharedLinkCount: 0,
        own: expect.any(Object),
      });
      await expect(sut.getSharing(authOf(sam.id), asset.id)).rejects.toThrow(BadRequestException);
    });

    it('lists only partners for a Locked item, and refuses anyone who cannot read it', async () => {
      const { ctx, sut, me, sam, lee, asset } = await sharedItem();
      await ctx.get(AssetRepository).lock([asset.id], AssetLockReason.Marked, me.id);

      await expect(sut.getSharing(authOf(sam.id), asset.id)).rejects.toThrow(BadRequestException);
      const elevated = factory.auth({ user: { id: me.id }, session: { hasElevatedPermission: true } });
      await expect(sut.getSharing(elevated, asset.id)).resolves.toMatchObject({
        isOwner: true,
        places: [],
        partners: [{ id: lee.id, name: 'Lee' }],
        directShares: [],
        sharedLinkCount: 0,
      });
    });

    it('leaves out a partner whose partnership ended or whose copy is trashed', async () => {
      const { ctx, sut, me, lee, asset } = await sharedItem();
      const { user: kim } = await ctx.newUser({ name: 'Kim' });
      await ctx.newPartner({ sharedById: me.id, sharedWithId: kim.id });
      const { asset: trashed } = await ctx.newAsset({ ownerId: kim.id, deletedAt: new Date() });
      await copyFor(trashed.id, asset.id, kim.id, me.id);
      await ctx.get(PartnerRepository).remove({ sharedById: me.id, sharedWithId: lee.id });

      const { partners } = await sut.getSharing(authOf(me.id), asset.id);
      expect(partners).toEqual([]);
    });
  });

  it('refuses a cursor whose snapshot the database would not accept', async () => {
    const { sut, me } = await setup();
    const cursor = Buffer.from('2026-11-01T12:00:00.000Z|9:3:|activity:x').toString('base64url');
    await expect(sut.getFeed(authOf(me.id), { before: cursor })).rejects.toThrow(BadRequestException);
  });
});
