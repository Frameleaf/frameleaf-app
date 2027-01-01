import { MAP_SINGLES_LIMIT } from 'src/repositories/map.repository.js';
import { MAP_COMPLETE_LIMIT, MAP_WORLD_MAX_ZOOM, MapService as Subject } from 'src/services/map.service.js';
import { AlbumFactory as Albums } from 'test/factories/album.factory.js';
import { AssetFactory as Assets } from 'test/factories/asset.factory.js';
import { AuthFactory as Auth } from 'test/factories/auth.factory.js';
import { userStub as Users } from 'test/fixtures/user.stub.js';
import { newTestService } from 'test/utils.js';

type MapEnv = ReturnType<typeof newTestService<Subject>>;

const buildGeoMarker = () => {
  const geoAsset = Assets.from()
    .exif({ latitude: 42, longitude: 69, city: 'city', state: 'state', country: 'country' })
    .build();
  return {
    id: geoAsset.id,
    lat: geoAsset.exifInfo.latitude!,
    lon: geoAsset.exifInfo.longitude!,
    city: geoAsset.exifInfo.city,
    state: geoAsset.exifInfo.state,
    country: geoAsset.exifInfo.country,
    altitude: geoAsset.exifInfo.altitude ?? null,
    imageDirection: geoAsset.exifInfo.imageDirection ?? null,
    originalFileName: geoAsset.originalFileName,
    type: geoAsset.type,
    fileCreatedAt: geoAsset.fileCreatedAt.toISOString(),
    localDateTime: geoAsset.localDateTime.toISOString(),
  };
};

describe('MapService', () => {
  let env: MapEnv;

  const initHarness = () => {
    env = newTestService(Subject);
    env.mocks.partner.getAll.mockResolvedValue([]);
  };
  beforeEach(initHarness);

  describe('map marker retrieval', () => {
    it('returns marker coordinates and place metadata for located assets', async () => {
      const viewer = Auth.create();
      const expectedMarker = buildGeoMarker();
      env.mocks.map.getMapMarkers.mockResolvedValue([expectedMarker]);
      const result = await env.sut.getMapMarkers(viewer, {});
      expect(result).toEqual([expectedMarker]);
    });

    it('filters out NSFW items when privacy hiding is enabled', async () => {
      const viewer = { ...Auth.create(), hideNsfwAssets: true };
      env.mocks.map.getMapMarkers.mockResolvedValue([]);
      await env.sut.getMapMarkers(viewer, {});
      expect(env.mocks.map.getMapMarkers).toHaveBeenCalledWith(viewer.user.id, [viewer.user.id], [], {
        excludeNsfw: true,
      });
    });

    it('loads shared album IDs when shared albums are requested', async () => {
      const viewer = Auth.create(Users.user1);
      const expectedMarker = buildGeoMarker();
      const sharedAlbumA = Albums.create();
      const sharedAlbumB = Albums.from().albumUser({ userId: Users.user1.id }).build();
      env.mocks.map.getMapMarkers.mockResolvedValue([expectedMarker]);
      env.mocks.album.getAllIds.mockResolvedValue([sharedAlbumA.id, sharedAlbumB.id]);
      const result = await env.sut.getMapMarkers(viewer, { withSharedAlbums: true });
      expect(result).toEqual([expectedMarker]);
      expect(env.mocks.album.getAllIds).toHaveBeenCalledWith(viewer.user.id);
    });

    it('forwards bounding box and pagination parameters (FL-1214)', async () => {
      const viewer = Auth.create();
      env.mocks.map.getMapMarkers.mockResolvedValue([]);
      await env.sut.getMapMarkers(viewer, { west: 1, south: 2, east: 3, north: 4, skip: 120, take: 120 });
      expect(env.mocks.map.getMapMarkers).toHaveBeenCalledWith(
        viewer.user.id,
        [viewer.user.id],
        [],
        expect.objectContaining({ area: { west: 1, south: 2, east: 3, north: 4 }, skip: 120, take: 120 }),
      );
    });
  });

  describe('map clustering (FL-1214)', () => {
    const sampleBounds = { west: -10, south: -5, east: 10, north: 5 };

    beforeEach(() => env.mocks.map.getMapCells.mockResolvedValue([]));

    it('marks small whole-world queries complete and caps zoom at world limit', async () => {
      const viewer = Auth.create();
      env.mocks.map.getMapClusters.mockResolvedValue({ total: 3, bounds: sampleBounds, clusters: [], markers: [] });
      const response = await env.sut.getMapClusters(viewer, { zoom: 12 });
      expect(response).toEqual({
        complete: true,
        total: 3,
        bounds: sampleBounds,
        clusters: [],
        markers: [],
      });
      expect(env.mocks.map.getMapClusters).toHaveBeenCalledWith(
        viewer.user.id,
        [viewer.user.id],
        [],
        MAP_WORLD_MAX_ZOOM,
        MAP_COMPLETE_LIMIT,
        expect.objectContaining({ area: undefined }),
        [],
      );
    });

    it('marks response incomplete when total exceeds the full-library threshold', async () => {
      const viewer = Auth.create();
      env.mocks.map.getMapClusters.mockResolvedValue({
        total: MAP_COMPLETE_LIMIT + 1,
        bounds: sampleBounds,
        clusters: [],
        markers: [],
      });
      await expect(env.sut.getMapClusters(viewer, { zoom: 2 })).resolves.toMatchObject({ complete: false });
    });

    it('is never complete while it holds clusters, whatever the total (FL-2529)', async () => {
      env.mocks.map.getMapClusters.mockResolvedValue({
        total: MAP_COMPLETE_LIMIT,
        bounds: sampleBounds,
        clusters: [{ count: MAP_COMPLETE_LIMIT } as never],
        markers: [],
      });
      await expect(env.sut.getMapClusters(Auth.create(), { zoom: 2 })).resolves.toMatchObject({ complete: false });
    });

    it('clusters bounded viewport queries at requested zoom and never marks them complete', async () => {
      const viewer = Auth.create();
      const viewport = { west: 170, south: -5, east: -170, north: 5 };
      env.mocks.map.getMapClusters.mockResolvedValue({ total: 2, bounds: sampleBounds, clusters: [], markers: [] });
      await expect(env.sut.getMapClusters(viewer, { zoom: 12, ...viewport })).resolves.toMatchObject({
        complete: false,
      });
      expect(env.mocks.map.getMapClusters).toHaveBeenCalledWith(
        viewer.user.id,
        [viewer.user.id],
        [],
        12,
        MAP_SINGLES_LIMIT,
        expect.objectContaining({ area: viewport }),
        [],
      );
    });

    it('falls back to whole-world query when any viewport edge is missing', async () => {
      const viewer = Auth.create();
      env.mocks.map.getMapClusters.mockResolvedValue({ total: 0, bounds: null, clusters: [], markers: [] });
      await env.sut.getMapClusters(viewer, { zoom: 1, west: 1, south: 1, east: 2 });
      expect(env.mocks.map.getMapClusters).toHaveBeenCalledWith(
        viewer.user.id,
        [viewer.user.id],
        [],
        1,
        MAP_COMPLETE_LIMIT,
        expect.objectContaining({ area: undefined }),
        [],
      );
    });
  });

  describe('map statistics (FL-51)', () => {
    it('omits partner lookups because shared items are owned copies (FL-326)', async () => {
      const viewer = Auth.create();
      const stats = { archived: 2, partner: 0, unlocated: 4 };
      env.mocks.map.getMapStatistics.mockResolvedValue(stats);
      await expect(env.sut.getMapStatistics(viewer, { isFavorite: true })).resolves.toEqual(stats);
      expect(env.mocks.map.getMapStatistics).toHaveBeenCalledWith(
        viewer.user.id,
        [],
        expect.objectContaining({ isFavorite: true }),
      );
      expect(env.mocks.partner.getAll).not.toHaveBeenCalled();
    });
  });

  describe('reverse geocoding', () => {
    it('wraps the resolved location record in an array', async () => {
      const place = { city: 'foo', state: 'bar', country: 'baz' };
      env.mocks.map.reverseGeocode.mockResolvedValue(place);
      await expect(env.sut.reverseGeocode({ lat: 42, lon: 69 })).resolves.toEqual([place]);
      expect(env.mocks.map.reverseGeocode).toHaveBeenCalledWith({ latitude: 42, longitude: 69 });
    });
  });
});
