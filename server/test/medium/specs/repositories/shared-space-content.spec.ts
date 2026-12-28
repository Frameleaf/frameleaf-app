import { Kysely, sql } from 'kysely';
import { AlbumKind, AlbumUserRole, AssetOrder } from 'src/enum.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { DownloadRepository } from 'src/repositories/download.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { PartnerBackfillState, PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;
beforeAll(async () => {
  database = await getKyselyDB();
});
afterAll(async () => {
  await database?.destroy();
});

const { Editor, Owner } = AlbumUserRole;

/**
 * A space of `host` holding one item of its own, with `owner`'s trip > day linked into it, and `friend` in it.
 * The trip, the day below it and an album never linked each hold one item, all with a place.
 */
const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
  const albums = ctx.get(AlbumRepository);
  const members = ctx.get(AlbumUserRepository);
  const { user: host } = await ctx.newUser();
  const { user: owner } = await ctx.newUser();
  const { user: friend } = await ctx.newUser();
  const create = async (albumName: string, parentId: string | null, kind = AlbumKind.Album, ownerId = owner.id) => {
    const { id } = await albums.create({ albumName, parentId, kind }, [], [{ userId: ownerId, role: Owner }], ownerId);
    return id;
  };
  const space = await create('space', null, AlbumKind.Space, host.id);
  await ctx.newAlbumUser({ albumId: space, userId: owner.id, role: Editor });
  await ctx.newAlbumUser({ albumId: space, userId: friend.id, role: Editor });
  const trip = await create('trip', null, AlbumKind.Collection);
  const day = await create('day', trip);
  const other = await create('other', null);

  const item = async (albumId: string, ownerId = owner.id, index = 0) => {
    const { asset } = await ctx.newAsset({ ownerId });
    await ctx.newExif({ assetId: asset.id, latitude: 42 + index / 100, longitude: 69, fileSizeInByte: 1000 });
    await ctx.newAlbumAsset({ albumId, assetId: asset.id });
    return asset.id;
  };
  const own = await item(space, host.id, 0);
  const inTrip = await item(trip, owner.id, 1);
  const inDay = await item(day, owner.id, 2);
  await item(other, owner.id, 3);

  const link = (linkedAlbumId: string, includeSubAlbums: boolean | null) =>
    members.createLinkedAlbum({ albumId: space, linkedAlbumId, userId: owner.id, includeSubAlbums });

  const search = async (sharedLink = false) => {
    const { items } = await ctx
      .get(SearchRepository)
      .searchMetadata(
        { page: 1, size: 50 },
        { albumIds: [space], viewingUserId: friend.id, sharedLink, orderDirection: AssetOrder.Desc },
      );
    return items.map(({ id }) => id).sort();
  };
  const markers = async (withSpaceContent: boolean) =>
    (await ctx.get(MapRepository).getAlbumMapMarkers(space, { withSpaceContent })).map(({ id }) => id).sort();
  const download = async (withSpaceContent: boolean) => {
    const ids: string[] = [];
    for await (const row of ctx.get(DownloadRepository).downloadAlbumIds([space], { withSpaceContent })) {
      ids.push(row.id);
    }
    return ids.sort();
  };

  const preview = async () => (await albums.getSpacePreviewAssetIds(space, 12)).sort();

  return {
    ctx,
    members,
    friend,
    albums,
    owner,
    space,
    trip,
    day,
    own,
    inTrip,
    inDay,
    link,
    search,
    markers,
    download,
    preview,
  };
};

describe('what a shared space holds (FL-2279)', () => {
  it('shows, maps and downloads the albums linked into the space with its own items', async () => {
    const { trip, own, inTrip, link, search, markers, download } = await setup();
    await link(trip, false);

    const expected = [own, inTrip].sort();
    await expect(search()).resolves.toEqual(expected);
    await expect(markers(true)).resolves.toEqual(expected);
    await expect(download(true)).resolves.toEqual(expected);
  });

  it('brings the sub-albums only where the link does', async () => {
    const { trip, own, inTrip, inDay, link, search, markers, download } = await setup();
    await link(trip, true);

    const expected = [own, inTrip, inDay].sort();
    await expect(search()).resolves.toEqual(expected);
    await expect(markers(true)).resolves.toEqual(expected);
    await expect(download(true)).resolves.toEqual(expected);
  });

  it('gives a shared link of the space only its own items', async () => {
    const { trip, own, link, search, markers, download } = await setup();
    await link(trip, true);

    await expect(search(true)).resolves.toEqual([own]);
    await expect(markers(false)).resolves.toEqual([own]);
    await expect(download(false)).resolves.toEqual([own]);
  });

  it('adds nothing for a link from before FL-2070, or for a Locked album', async () => {
    const legacy = await setup();
    await legacy.link(legacy.trip, null);
    await expect(legacy.search()).resolves.toEqual([legacy.own]);

    const locked = await setup();
    await locked.link(locked.trip, true);
    await locked.albums.update(locked.trip, { isLocked: true }, locked.owner.id);
    await expect(locked.search()).resolves.toEqual([locked.own]);
  });
});

describe('syncing a shared space', () => {
  it('stops exactly the copies whose original the space no longer holds', async () => {
    const { ctx, members, albums, friend, owner, space, trip, own, inTrip, link } = await setup();
    await link(trip, false);
    const origins = ctx.get(PartnerOriginRepository);
    const copy = async (sourceId: string) => {
      const { asset } = await ctx.newAsset({ ownerId: friend.id });
      await origins.createAssetOrigin({
        id: asset.id,
        sourceId,
        ownerId: friend.id,
        rootOwnerId: owner.id,
        partnerSharedById: null,
        sharedSpaceId: space,
      });
      return async () => (await origins.getOrigin('asset', asset.id))!.following;
    };
    const ownFollows = await copy(own);
    const tripFollows = await copy(inTrip);

    // still held through the link
    await origins.stopSpaceAssetFollowing(space, [own, inTrip]);
    await expect(Promise.all([ownFollows(), tripFollows()])).resolves.toEqual([true, true]);

    // Locked for now: that can be undone, a copy that stopped never follows again
    await albums.update(trip, { isLocked: true }, owner.id);
    await origins.stopSpaceAssetFollowing(space);
    await expect(Promise.all([ownFollows(), tripFollows()])).resolves.toEqual([true, true]);

    await members.deleteLinkedAlbum(space, trip);
    await origins.stopSpaceAssetFollowing(space);
    await expect(Promise.all([ownFollows(), tripFollows()])).resolves.toEqual([true, false]);
  });

  it('stops copies of albums taken out of the space, sub-albums included, but not of Locked ones', async () => {
    const { ctx, members, albums, friend, owner, space, trip, day, link } = await setup();
    await link(trip, true);
    const origins = ctx.get(PartnerOriginRepository);
    const copy = async (sourceId: string) => {
      const { album } = await ctx.newAlbum({ ownerId: friend.id });
      await sql`INSERT INTO public.album_origin ("albumId", "sourceAlbumId", "ownerId", "rootOwnerId", "sharedSpaceId")
        VALUES (${album.id}::uuid, ${sourceId}::uuid, ${friend.id}::uuid, ${owner.id}::uuid, ${space}::uuid)`.execute(
        ctx.database,
      );
      return async () => (await origins.getOrigin('album', album.id))!.following;
    };
    const tripFollows = await copy(trip);
    const dayFollows = await copy(day);
    const following = () => Promise.all([tripFollows(), dayFollows()]);

    // Locked for now: nothing of it is shown in the space, and its copies wait
    await albums.update(trip, { isLocked: true }, owner.id);
    await origins.stopUnlinkedSpaceAlbumFollowing(space);
    await expect(following()).resolves.toEqual([true, true]);
    await expect(origins.isAlbumLinkedInSpace(space, trip)).resolves.toBe(false);
    await expect(origins.isAlbumLinkedInSpace(space, day)).resolves.toBe(false);
    await albums.update(trip, { isLocked: false }, owner.id);
    await expect(origins.isAlbumLinkedInSpace(space, day)).resolves.toBe(true);

    await link(trip, false);
    await origins.stopUnlinkedSpaceAlbumFollowing(space);
    await expect(following()).resolves.toEqual([true, false]);

    await members.deleteLinkedAlbum(space, trip);
    await origins.stopUnlinkedSpaceAlbumFollowing(space);
    await expect(following()).resolves.toEqual([false, false]);
  });

  it('lists the members syncing a space that holds an item, itself or through a link', async () => {
    const { ctx, friend, space, trip, own, inTrip, inDay, link } = await setup();
    const origins = ctx.get(PartnerOriginRepository);
    await link(trip, false);
    await expect(origins.getSpaceSyncsForAsset(own)).resolves.toEqual([]);
    await origins.startSpaceSync(space, friend.id, true, 1);
    const synced = [{ spaceId: space, userId: friend.id }];
    await expect(origins.getSpaceSyncsForAsset(own)).resolves.toEqual(synced);
    await expect(origins.getSpaceSyncsForAsset(inTrip)).resolves.toEqual(synced);
    await expect(origins.getSpaceSyncsForAsset(inDay)).resolves.toEqual([]);
  });

  it('ends a sync with the membership, but not one started after joining again', async () => {
    const { ctx, members, friend, owner, space, own } = await setup();
    const origins = ctx.get(PartnerOriginRepository);
    const { asset } = await ctx.newAsset({ ownerId: friend.id });
    await origins.createAssetOrigin({
      id: asset.id,
      sourceId: own,
      ownerId: friend.id,
      rootOwnerId: owner.id,
      partnerSharedById: null,
      sharedSpaceId: space,
    });
    const follows = async () => (await origins.getOrigin('asset', asset.id))!.following;

    await origins.startSpaceSync(space, friend.id, true, 1);
    await origins.stopSpaceFollowing(space, friend.id);
    await expect(follows()).resolves.toBe(true);

    await members.delete({ albumId: space, userId: friend.id });
    await expect(origins.getSpaceSync(space, friend.id)).resolves.toBeUndefined();
    await origins.stopSpaceFollowing(space, friend.id);
    await expect(follows()).resolves.toBe(false);
  });

  it('refuses a batch that finishes after the sync was restarted, the first batch included', async () => {
    const { ctx, friend, space, own } = await setup();
    const origins = ctx.get(PartnerOriginRepository);
    const batch = { cursor: own, processed: 1, state: PartnerBackfillState.Done };
    await origins.startSpaceSync(space, friend.id, true, 1);
    const { version: stale } = (await origins.getSpaceSync(space, friend.id))!;
    await origins.startSpaceSync(space, friend.id, true, 2);
    await expect(origins.advanceSpaceSync(space, friend.id, { ...batch, version: stale })).resolves.toBe(false);

    const { version, cursor } = (await origins.getSpaceSync(space, friend.id))!;
    expect(cursor).toBeNull();
    await expect(origins.advanceSpaceSync(space, friend.id, { ...batch, version })).resolves.toBe(true);
    await expect(origins.getSpaceSync(space, friend.id)).resolves.toMatchObject({ cursor: own, state: 'done' });
  });
});

describe('the invitation to a shared space (FL-2302)', () => {
  it('previews the items of the albums linked into the space with its own', async () => {
    const { trip, own, inTrip, inDay, link, preview } = await setup();
    await expect(preview()).resolves.toEqual([own]);

    await link(trip, true);
    await expect(preview()).resolves.toEqual([own, inTrip, inDay].sort());
  });
});
