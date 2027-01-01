import { Kysely } from 'kysely';
import { AssetLockReason, AssetMetadataKey, AssetType, AssetVisibility } from 'src/enum.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { DB } from 'src/schema/index.js';
import { MapService } from 'src/services/map.service.js';
import { upsertTags } from 'src/utils/tag.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getActiveForkKyselyDB as getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  return newMediumService(MapService, {
    database: db || defaultDatabase,
    real: [AlbumRepository, AssetRepository, MapRepository, PartnerRepository, TagRepository],
    mock: [LoggingRepository],
  });
};

const nsfwMetadata = (isNsfw: boolean, review?: { action: string; isNsfw: boolean }) => ({
  nsfwDetection: {
    status: 'success',
    result: { isNsfw, score: isNsfw ? 0.95 : 0.05, labels: { explicit: isNsfw ? 0.95 : 0.05 } },
    ...(review && { review }),
  },
});

const addExif = async (
  ctx: ReturnType<typeof setup>['ctx'],
  assets: Array<{ id: string }>,
  baseLatitude = 42,
  baseLongitude = 69,
) => {
  for (const [index, asset] of assets.entries()) {
    await ctx.newExif({
      assetId: asset.id,
      latitude: baseLatitude + index / 100,
      longitude: baseLongitude + index / 100,
      city: `city-${index}`,
      state: 'state',
      country: 'country',
    });
  }
};

describe(MapService.name, () => {
  beforeEach(async () => {
    defaultDatabase = await getKyselyDB();
  });

  describe('nsfw privacy', () => {
    it('filters owner map markers using private metadata only', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });

      const { asset: visible } = await ctx.newAsset({ ownerId: user.id });
      const { asset: unreviewedNsfw } = await ctx.newAsset({ ownerId: user.id });
      const { asset: markedSafe } = await ctx.newAsset({ ownerId: user.id });
      const { asset: markedNsfw } = await ctx.newAsset({ ownerId: user.id });
      const { asset: tagOnly } = await ctx.newAsset({ ownerId: user.id });

      await addExif(ctx, [visible, unreviewedNsfw, markedSafe, markedNsfw, tagOnly]);
      await Promise.all([
        ctx.newMetadata({
          assetId: unreviewedNsfw.id,
          key: AssetMetadataKey.MlEnrichment,
          value: nsfwMetadata(true),
        }),
        ctx.newMetadata({
          assetId: markedSafe.id,
          key: AssetMetadataKey.MlEnrichment,
          value: nsfwMetadata(true, { action: 'marked-safe', isNsfw: false }),
        }),
        ctx.newMetadata({
          assetId: markedNsfw.id,
          key: AssetMetadataKey.MlEnrichment,
          value: nsfwMetadata(false, { action: 'marked-nsfw', isNsfw: true }),
        }),
      ]);

      const [visibleNsfwTag] = await upsertTags(ctx.get(TagRepository), { userId: user.id, tags: ['nsfw'] });
      await ctx.newTagAsset({ tagIds: [visibleNsfwTag.id], assetIds: [tagOnly.id] });

      const hiddenMarkers = await sut.getMapMarkers({ ...auth, hideNsfwAssets: true }, {});
      expect(hiddenMarkers.map(({ id }) => id)).toEqual(
        expect.arrayContaining([visible.id, markedSafe.id, tagOnly.id]),
      );
      expect(hiddenMarkers.map(({ id }) => id)).not.toContain(unreviewedNsfw.id);
      expect(hiddenMarkers.map(({ id }) => id)).not.toContain(markedNsfw.id);

      const elevatedMarkers = await sut.getMapMarkers(auth, {});
      expect(elevatedMarkers.map(({ id }) => id)).toEqual(
        expect.arrayContaining([visible.id, unreviewedNsfw.id, markedSafe.id, markedNsfw.id, tagOnly.id]),
      );
    });

    it('filters shared-album map markers using private metadata, and never maps a partner (FL-326)', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: partnerOwner } = await ctx.newUser();
      const { user: albumOwner } = await ctx.newUser();
      const auth = factory.auth({ user });

      await ctx.newPartner({ sharedById: partnerOwner.id, sharedWithId: user.id });

      const { asset: partnerVisible } = await ctx.newAsset({ ownerId: partnerOwner.id });
      const { asset: partnerNsfw } = await ctx.newAsset({ ownerId: partnerOwner.id });
      const { asset: albumVisible } = await ctx.newAsset({ ownerId: albumOwner.id });
      const { asset: albumNsfw } = await ctx.newAsset({ ownerId: albumOwner.id });
      const { album } = await ctx.newAlbum({ ownerId: albumOwner.id }, [albumVisible.id, albumNsfw.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: user.id });

      await addExif(ctx, [partnerVisible, partnerNsfw, albumVisible, albumNsfw]);
      await Promise.all([
        ctx.newMetadata({
          assetId: partnerNsfw.id,
          key: AssetMetadataKey.MlEnrichment,
          value: nsfwMetadata(true),
        }),
        ctx.newMetadata({
          assetId: albumNsfw.id,
          key: AssetMetadataKey.MlEnrichment,
          value: nsfwMetadata(true),
        }),
      ]);

      const options = { withSharedAlbums: true };
      const hiddenMarkers = (await sut.getMapMarkers({ ...auth, hideNsfwAssets: true }, options)).map(({ id }) => id);
      expect(hiddenMarkers).toEqual([albumVisible.id]);

      // FL-326: a partner's own rows are never mapped; the viewer's copies are
      const elevatedMarkers = (await sut.getMapMarkers(auth, options)).map(({ id }) => id);
      expect(elevatedMarkers.toSorted()).toEqual([albumVisible.id, albumNsfw.id].toSorted());
      expect(elevatedMarkers).not.toContain(partnerVisible.id);
    });
  });

  it('returns the file name, capture dates and media type on each marker (FL-51)', async () => {
    const { sut, ctx } = setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({
      ownerId: user.id,
      originalFileName: 'IMG_0042.HEIC',
      type: AssetType.Video,
      fileCreatedAt: new Date('2024-05-06T07:08:09.123Z'),
      localDateTime: new Date('2024-05-06T09:08:09.123Z'),
    });
    await addExif(ctx, [asset]);

    const markers = await sut.getMapMarkers(factory.auth({ user }), {});
    expect(markers).toEqual([
      expect.objectContaining({
        id: asset.id,
        originalFileName: 'IMG_0042.HEIC',
        type: AssetType.Video,
        fileCreatedAt: '2024-05-06T07:08:09.123Z',
        localDateTime: '2024-05-06T09:08:09.123Z',
      }),
    ]);
  });

  describe('one view of a large library (FL-1214)', () => {
    const located = async (ctx: ReturnType<typeof setup>['ctx'], ownerId: string, points: Array<[number, number]>) => {
      const assets = [];
      for (const [index, [latitude, longitude]] of points.entries()) {
        const { asset } = await ctx.newAsset({
          ownerId,
          type: index === 0 ? AssetType.Video : AssetType.Image,
          fileCreatedAt: new Date(Date.UTC(2024, 0, 1 + index)),
        });
        await ctx.newExif({ assetId: asset.id, latitude, longitude, city: `city-${index}`, state: null, country: 'C' });
        assets.push(asset);
      }
      return assets;
    };

    it('groups close items into one cell and sends a lone item with its details', async () => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      const assets = await located(ctx, user.id, [
        [48.85, 2.35],
        [48.851, 2.351],
        [48.852, 2.352],
        [-33.86, 151.2],
      ]);

      const result = await ctx.get(MapRepository).getMapClusters(user.id, [user.id], [], 4, 0);

      expect(result.total).toBe(4);
      expect(result.bounds).toEqual({ west: 2.35, south: -33.86, east: 151.2, north: 48.852 });
      expect(result.clusters).toEqual([
        expect.objectContaining({
          count: 3,
          videos: 1,
          country: 'C',
          lat: expect.closeTo(48.851, 3),
          west: 2.35,
          south: 48.85,
          east: 2.352,
          north: 48.852,
        }),
      ]);
      expect(assets.slice(0, 3).map(({ id }) => id)).toContain(result.clusters[0].id);
      expect(result.markers).toEqual([expect.objectContaining({ id: assets[3].id, city: 'city-3', country: 'C' })]);
    });

    it('adds what others share in albums to the kept cells, and drops what they lock at once (FL-2529)', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: friend } = await ctx.newUser();
      const mine = await located(ctx, user.id, [
        [48.85, 2.35],
        [48.852, 2.352],
      ]);
      const theirs = await located(ctx, friend.id, [
        [48.854, 2.354],
        [-33.86, 151.2],
        [10, 10],
      ]);
      const { album } = await ctx.newAlbum({ ownerId: friend.id });
      await ctx.newAlbumUser({ albumId: album.id, userId: user.id });
      // my own photo in the album counts once, and the third of theirs is not shared
      for (const { id: assetId } of [mine[0], theirs[0], theirs[1]]) {
        await ctx.newAlbumAsset({ albumId: album.id, assetId });
      }
      const map = ctx.get(MapRepository);
      const auth = factory.auth({ user });

      const shared = await map.getMapClusters(user.id, [user.id], [album.id], 4, 0);
      expect(shared).toMatchObject({
        total: 4,
        bounds: { west: 2.35, south: -33.86, east: 151.2, north: 48.854 },
        clusters: [{ count: 3, videos: 2, lat: expect.closeTo(48.852, 3), lon: expect.closeTo(2.352, 3) }],
        markers: [{ id: theirs[1].id }],
      });
      await expect(sut.getMapClusters(auth, { zoom: 4 })).resolves.toMatchObject({ total: 2 });
      await expect(sut.getMapClusters(auth, { zoom: 4, withSharedAlbums: true })).resolves.toMatchObject({ total: 4 });
      await ctx.database
        .insertInto('asset_lock')
        .values({ assetId: theirs[0].id, reason: AssetLockReason.Marked })
        .execute();
      await expect(sut.getMapClusters(auth, { zoom: 4, withSharedAlbums: true })).resolves.toMatchObject({ total: 3 });
    });

    it('describes the items it returns, also when the kept cells are older (FL-2529)', async () => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      const map = ctx.get(MapRepository);
      await located(ctx, user.id, [[48.85, 2.35]]);
      const kept = await map.getMapCells(user.id, { ownerIds: [user.id] }, 4);
      await located(ctx, user.id, [
        [-33.86, 151.2],
        [10, 10],
      ]);

      const few = await map.getMapClusters(user.id, [user.id], [], 4, 5, {}, kept);
      expect(few.markers).toHaveLength(3);
      expect(few).toMatchObject({ total: 3, bounds: { west: 2.35, south: -33.86, east: 151.2, north: 48.85 } });

      // more than fit by now: counted again instead of sent one by one
      const many = await map.getMapClusters(user.id, [user.id], [], 0, 2, {}, kept);
      expect(many.total).toBe(3);
      expect(many.clusters.length + many.markers.length).toBeLessThanOrEqual(3);
      expect(many).toEqual(await map.getMapClusters(user.id, [user.id], [], 0, 2));
    });

    it('covers a lone item moved since the kept cells were counted (FL-2529)', async () => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      const map = ctx.get(MapRepository);
      const assets = await located(ctx, user.id, [
        [48.85, 2.35],
        [48.851, 2.351],
        [10, 10],
      ]);
      const kept = await map.getMapCells(user.id, { ownerIds: [user.id] }, 4);
      await ctx.database
        .updateTable('asset_exif')
        .set({ latitude: -33.86, longitude: 151.2 })
        .where('assetId', '=', assets[2].id)
        .execute();

      await expect(map.getMapClusters(user.id, [user.id], [], 4, 0, {}, kept)).resolves.toMatchObject({
        total: 3,
        clusters: [{ count: 2 }],
        markers: [{ id: assets[2].id, lat: -33.86, lon: 151.2 }],
        bounds: { west: 2.35, south: -33.86, east: 151.2, north: 48.851 },
      });
    });

    it('does not count a lone item that left the area since the kept cells were counted (FL-2529)', async () => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      const map = ctx.get(MapRepository);
      const assets = await located(ctx, user.id, [
        [48.85, 2.35],
        [48.851, 2.351],
        [10, 10],
      ]);
      const area = { west: 0, south: 0, east: 20, north: 60 };
      const kept = await map.getMapCells(user.id, { ownerIds: [user.id] }, 4, { area });
      await ctx.database
        .updateTable('asset_exif')
        .set({ latitude: -33.86, longitude: 151.2 })
        .where('assetId', '=', assets[2].id)
        .execute();

      await expect(map.getMapClusters(user.id, [user.id], [], 4, 0, { area }, kept)).resolves.toMatchObject({
        total: 2,
        clusters: [{ count: 2 }],
        markers: [],
      });
    });

    it('keeps to the area asked for, across the date line too', async () => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      const assets = await located(ctx, user.id, [
        [10, 179.5],
        [10, -179.5],
        [10, 0],
      ]);
      const area = { west: 170, south: 0, east: -170, north: 20 };

      const result = await ctx.get(MapRepository).getMapClusters(user.id, [user.id], [], 12, 2000, { area });

      expect(result.total).toBe(2);
      expect(result.clusters).toEqual([]);
      expect(result.markers.map(({ id }) => id).toSorted()).toEqual([assets[0].id, assets[1].id].toSorted());
    });

    it('keeps longitude 180 in its own row, apart from the next row’s first cell (FL-1246)', async () => {
      const { ctx } = setup();
      const { user } = await ctx.newUser();
      // zoom 0 has 16 cells a side: (0, 180) is row 8's last column, (-30, -179.9) row 9's first
      const assets = await located(ctx, user.id, [
        [0, 180],
        [-30, -179.9],
      ]);

      const result = await ctx.get(MapRepository).getMapClusters(user.id, [user.id], [], 0, 0);

      expect(result.clusters).toEqual([]);
      expect(result.markers.map(({ id }) => id).toSorted()).toEqual(assets.map(({ id }) => id).toSorted());
    });

    it('sends a small library whole, and the In view rows a page at a time, newest first', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const assets = await located(ctx, user.id, [
        [1, 1],
        [1.5, 1.5],
        [2, 2],
        [50, 50],
      ]);

      await expect(sut.getMapClusters(auth, { zoom: 2 })).resolves.toEqual(
        expect.objectContaining({ complete: true, total: 4, clusters: [], markers: expect.any(Array) }),
      );

      const page = { west: 0, south: 0, east: 3, north: 3, take: 2 };
      await expect(sut.getMapMarkers(auth, { ...page, skip: 0 })).resolves.toEqual([
        expect.objectContaining({ id: assets[2].id }),
        expect.objectContaining({ id: assets[1].id }),
      ]);
      await expect(sut.getMapMarkers(auth, { ...page, skip: 2 })).resolves.toEqual([
        expect.objectContaining({ id: assets[0].id }),
      ]);
    });
  });

  describe('revocation and hidden content (FL-51)', () => {
    it("never maps a partner's rows: what they share arrives as the viewer's own copies (FL-326)", async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      const auth = factory.auth({ user });
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: user.id });
      const { asset: theirs } = await ctx.newAsset({ ownerId: partner.id });
      await addExif(ctx, [theirs]);

      await expect(sut.getMapMarkers(auth, {})).resolves.toEqual([]);
      await expect(sut.getMapStatistics(auth, {})).resolves.toEqual(expect.objectContaining({ partner: 0 }));
    });

    it("drops a shared album's markers once the viewer leaves the album", async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: albumOwner } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset: shared } = await ctx.newAsset({ ownerId: albumOwner.id });
      await addExif(ctx, [shared]);
      const { album } = await ctx.newAlbum({ ownerId: albumOwner.id }, [shared.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: user.id });

      await expect(sut.getMapMarkers(auth, { withSharedAlbums: true })).resolves.toEqual([
        expect.objectContaining({ id: shared.id }),
      ]);
      // without the switch, a shared album's items never reach the viewer's map
      await expect(sut.getMapMarkers(auth, {})).resolves.toEqual([]);

      await defaultDatabase
        .deleteFrom('album_user')
        .where('albumId', '=', album.id)
        .where('userId', '=', user.id)
        .execute();

      await expect(sut.getMapMarkers(auth, { withSharedAlbums: true })).resolves.toEqual([]);
    });

    it('leaves trashed, Locked and hidden items out of the markers and the settings counts', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      const auth = factory.auth({ user });
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: user.id });

      const { asset: located } = await ctx.newAsset({ ownerId: user.id });
      const { asset: archived } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      const { asset: locked } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Locked });
      const { asset: trashed } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      const { asset: nsfw } = await ctx.newAsset({ ownerId: user.id });
      const { asset: unlocated } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      const { asset: partnerLocated } = await ctx.newAsset({ ownerId: partner.id });
      const { asset: partnerLocked } = await ctx.newAsset({ ownerId: partner.id, visibility: AssetVisibility.Locked });
      const { asset: partnerArchived } = await ctx.newAsset({
        ownerId: partner.id,
        visibility: AssetVisibility.Archive,
      });
      await addExif(ctx, [located, archived, locked, trashed, nsfw, partnerLocated, partnerLocked, partnerArchived]);
      await ctx.newExif({ assetId: unlocated.id, latitude: null, longitude: null });
      await ctx.newMetadata({ assetId: nsfw.id, key: AssetMetadataKey.MlEnrichment, value: nsfwMetadata(true) });

      const ids = async (options: Parameters<MapService['getMapMarkers']>[1], hide = false) =>
        (await sut.getMapMarkers(hide ? { ...auth, hideNsfwAssets: true } : auth, options))
          .map(({ id }) => id)
          .toSorted();

      // FL-326: a partner's own rows are never mapped
      const all = { withSharedAlbums: true, isArchived: true };
      await expect(ids(all)).resolves.toEqual([located.id, archived.id, nsfw.id].toSorted());
      await expect(ids(all, true)).resolves.toEqual([located.id, archived.id].toSorted());
      await expect(ids({})).resolves.toEqual([located.id, nsfw.id].toSorted());

      await expect(sut.getMapStatistics(auth, {})).resolves.toEqual({ archived: 1, partner: 0, unlocated: 1 });
      // the counts follow the session's hidden content like the markers
      await ctx
        .newAsset({ ownerId: user.id })
        .then(({ asset }) =>
          ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MlEnrichment, value: nsfwMetadata(true) }),
        );
      await expect(sut.getMapStatistics(auth, {})).resolves.toEqual({ archived: 1, partner: 0, unlocated: 2 });
      await expect(sut.getMapStatistics({ ...auth, hideNsfwAssets: true }, {})).resolves.toEqual({
        archived: 1,
        partner: 0,
        unlocated: 1,
      });
    });
  });
});
