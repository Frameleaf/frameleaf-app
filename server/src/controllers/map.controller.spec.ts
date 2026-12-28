import request from 'supertest';
import { MapController } from 'src/controllers/map.controller.js';
import { MapService } from 'src/services/map.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(MapController.name, () => {
  let ctx: ControllerContext;
  const mapService = mockBaseService(MapService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(MapController, [{ provide: MapService, useValue: mapService }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    mapService.resetAllMocks();
    ctx.reset();
  });

  describe('GET /map/clusters', () => {
    it.each([
      { label: 'missing zoom level', query: {} },
      { label: 'out-of-bounds west longitude', query: { zoom: 3, west: -200, south: 0, east: 10, north: 10 } },
    ])('rejects cluster query with $label', async ({ query }) => {
      const res = await client().get('/map/clusters').query(query);

      expect(res.status).toBe(400);
      expect(mapService.getMapClusters).not.toHaveBeenCalled();
    });

    it('coerces bounding box coordinates, zoom, and boolean flags', async () => {
      mapService.getMapClusters.mockResolvedValue({
        complete: false,
        total: 0,
        bounds: null,
        clusters: [],
        markers: [],
      });

      const res = await client()
        .get('/map/clusters')
        .query({ zoom: 3, west: 170.5, south: -10, east: -170, north: 10, withSharedAlbums: true });

      expect(res.status).toBe(200);
      expect(mapService.getMapClusters).toHaveBeenCalledWith(undefined, {
        zoom: 3,
        west: 170.5,
        south: -10,
        east: -170,
        north: 10,
        withSharedAlbums: true,
      });
    });
  });

  describe('Places page queries', () => {
    it.each([
      { path: 'place', query: {} },
      { path: 'place', query: { city: 'Banff', landmarkId: 'Q1' } },
      { path: 'place', query: { country: 'Canada' } },
      { path: 'place', query: { namedPlaceId: 'home' } },
      { path: 'then-and-now', query: { city: 'Banff', landmarkId: 'Q1' } },
      { path: 'attractions', query: { city: 'Banff', name: 'tower' } },
      { path: 'attractions', query: { take: 51 } },
      { path: 'outlines', query: { west: 0, south: 0, east: 1, north: 1 } },
    ])('rejects /map/$path with $query', async ({ path, query }) => {
      const res = await client().get(`/map/${path}`).query(query);

      expect(res.status).toBe(400);
    });

    it('passes one place on', async () => {
      await client().get('/map/place').query({ city: 'Banff', country: 'Canada' });
      expect(mapService.getPlace).toHaveBeenCalledWith(undefined, { city: 'Banff', country: 'Canada' });

      await client().get('/map/attractions');
      expect(mapService.getAttractions).toHaveBeenCalledWith(undefined, { take: 6 });
    });
  });

  describe('GET /map/markers', () => {
    it('rejects take limits exceeding 1000', async () => {
      const res = await client().get('/map/markers').query({ take: 1001 });

      expect(res.status).toBe(400);
      expect(mapService.getMapMarkers).not.toHaveBeenCalled();
    });
  });

  describe('GET /map/reverse-geocode', () => {
    it.each([
      {
        label: 'missing lat',
        query: { lon: 123 },
        expected: [{ path: ['lat'], message: 'Invalid input: expected number, received NaN' }],
      },
      {
        label: 'non-numeric lat',
        query: { lat: 'abc', lon: 123.456 },
        expected: [{ path: ['lat'], message: 'Invalid input: expected number, received NaN' }],
      },
      {
        label: 'lat exceeding 90',
        query: { lat: 91, lon: 123.456 },
        expected: [{ path: ['lat'], message: 'Too big: expected number to be <=90' }],
      },
      {
        label: 'missing lon',
        query: { lat: 75 },
        expected: [{ path: ['lon'], message: 'Invalid input: expected number, received NaN' }],
      },
    ])('rejects reverse-geocode query with $label', async ({ query, expected }) => {
      const res = await client().get('/map/reverse-geocode').query(query);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(expected));
      expect(mapService.reverseGeocode).not.toHaveBeenCalled();
    });
  });
});
