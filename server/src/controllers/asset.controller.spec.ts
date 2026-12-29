import request from 'supertest';
import { AssetController } from 'src/controllers/asset.controller.js';
import { AssetImageEnrichmentAction } from 'src/dtos/asset.dto.js';
import { AssetMetadataKey, Permission } from 'src/enum.js';
import { AssetService } from 'src/services/asset.service.js';
import { ImageEnrichmentService } from 'src/services/image-enrichment.service.js';
import { MediaHealthService } from 'src/services/media-health.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

describe(AssetController.name, () => {
  let ctx: ControllerContext;
  const assetService = mockBaseService(AssetService);
  const enrichmentService = mockBaseService(ImageEnrichmentService);
  const mediaHealthService = automock(MediaHealthService, { args: [{ setContext: () => {} }], strict: false });

  const client = () => request(ctx.getHttpServer());

  const expectAuthPermission = (permission: Permission) => {
    expect(ctx.authenticate).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ permission, sharedLinkRoute: false }),
      }),
    );
  };

  beforeAll(async () => {
    ctx = await controllerSetup(AssetController, [
      { provide: AssetService, useValue: assetService },
      { provide: ImageEnrichmentService, useValue: enrichmentService },
      { provide: MediaHealthService, useValue: mediaHealthService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    ctx.reset();
    assetService.resetAllMocks();
    enrichmentService.resetAllMocks();
    mediaHealthService.resetAllMocks();
  });

  describe('lost originals endpoints', () => {
    it('authenticates and forwards default pagination on GET /assets/lost-originals', async () => {
      await client().get('/assets/lost-originals');

      expect(ctx.authenticate).toHaveBeenCalled();
      expect(mediaHealthService.listLostOriginals).toHaveBeenCalledWith(undefined, { take: 500, skip: 0 });
    });

    it('rejects out-of-range take parameter on GET /assets/lost-originals', async () => {
      const res = await client().get('/assets/lost-originals').query({ take: '1001' });

      expect(res.status).toBe(400);
      expect(mediaHealthService.listLostOriginals).not.toHaveBeenCalled();
    });

    it('forwards device check payload on POST /assets/lost-originals/checked', async () => {
      const res = await client()
        .post('/assets/lost-originals/checked')
        .send({ deviceId: 'device-1', notHere: ['AAAA'] });

      expect(res.status).toBe(204);
      expect(mediaHealthService.recordPhoneChecked).toHaveBeenCalledWith(undefined, {
        deviceId: 'device-1',
        notHere: ['AAAA'],
      });
    });

    it('rejects POST /assets/lost-originals/checked without deviceId', async () => {
      const res = await client().post('/assets/lost-originals/checked').send({ notHere: [] });

      expect(res.status).toBe(400);
      expect(mediaHealthService.recordPhoneChecked).not.toHaveBeenCalled();
    });
  });

  describe('bulk update and delete endpoints', () => {
    it('rejects non-UUID entries in PUT /assets', async () => {
      const res = await client()
        .put('/assets')
        .send({ ids: ['bad-id'] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['ids', 0], message: 'Invalid UUID' }]));
    });

    it('rejects non-string duplicateId in PUT /assets', async () => {
      const res = await client()
        .put('/assets')
        .send({ ids: [factory.uuid()], duplicateId: true });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        factory.responses.validationError([
          { path: ['duplicateId'], message: 'Invalid input: expected string, received boolean' },
        ]),
      );
    });

    it('forwards null duplicateId in PUT /assets', async () => {
      const assetId = factory.uuid();

      await client()
        .put('/assets')
        .send({ ids: [assetId], duplicateId: null });

      expect(assetService.updateAll).toHaveBeenCalledWith(undefined, expect.objectContaining({ duplicateId: null }));
    });

    it('rejects non-UUID entries in DELETE /assets', async () => {
      const res = await client()
        .delete('/assets')
        .send({ ids: ['bad-id'] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['ids', 0], message: 'Invalid UUID' }]));
    });

    it('returns 200 with keptInBoards when personal delete retains board items', async () => {
      const assetId = factory.uuid();
      assetService.deleteAll.mockResolvedValue({ keptInBoards: [assetId] });

      const res = await client()
        .delete('/assets')
        .send({ ids: [assetId], libraryScope: 'personal' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ keptInBoards: [assetId] });
    });

    it('returns 204 with empty body for standard DELETE /assets calls', async () => {
      assetService.deleteAll.mockResolvedValue();

      const res = await client()
        .delete('/assets')
        .send({ ids: [factory.uuid()] });

      expect(res.status).toBe(204);
      expect(res.body).toEqual({});
    });
  });

  describe('GET /assets/:id', () => {
    it('rejects a non-UUID id', async () => {
      const res = await client().get('/assets/bad-id');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });

  describe('image enrichment endpoints', () => {
    it('enforces AssetUpdate authentication on GET /assets/:id/image-enrichment', async () => {
      await client().get(`/assets/${factory.uuid()}/image-enrichment`);

      expect(ctx.authenticate).toHaveBeenCalled();
      expectAuthPermission(Permission.AssetUpdate);
    });

    it('rejects non-UUID id on GET /assets/:id/image-enrichment', async () => {
      const res = await client().get('/assets/bad-id/image-enrichment');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('returns enrichment details from GET /assets/:id/image-enrichment', async () => {
      const assetId = factory.uuid();
      const enrichmentPayload = {
        assetId,
        description: {
          status: 'success' as const,
          modelName: 'Qwen/Qwen2.5-VL-3B-Instruct',
          updatedAt: '2026-05-05T00:00:00.000Z',
          description: 'A person standing near a lake.',
          people: [{ count: 1, apparent_age_group: 'adult', activity: 'standing', confidence: 'high' }],
          environment: 'lake',
          objects: ['water'],
          visibleText: [],
          context: 'outdoor photo',
          tags: ['lake', 'person'],
          appliedDescription: true,
          appliedTags: true,
        },
        nsfwDetection: {
          status: 'success' as const,
          modelName: 'onnx-community/nsfw_image_detection-ONNX',
          updatedAt: '2026-05-05T00:00:00.000Z',
          isNsfw: false,
          effectiveIsNsfw: false,
          score: 0.02,
          labels: { normal: 0.98 },
          appliedTags: false,
        },
      };
      enrichmentService.getAssetEnrichment.mockResolvedValue(enrichmentPayload);

      const res = await client().get(`/assets/${assetId}/image-enrichment`);

      expect(res.status).toBe(200);
      expect(enrichmentService.getAssetEnrichment).toHaveBeenCalledWith(undefined, assetId);
      expect(res.body).toEqual(enrichmentPayload);
    });

    it('enforces AssetUpdate authentication on PUT /assets/:id/image-enrichment', async () => {
      await client()
        .put(`/assets/${factory.uuid()}/image-enrichment`)
        .send({ action: AssetImageEnrichmentAction.RerunImageDescription });

      expect(ctx.authenticate).toHaveBeenCalled();
      expectAuthPermission(Permission.AssetUpdate);
    });

    it('rejects an unsupported enrichment action', async () => {
      const res = await client().put(`/assets/${factory.uuid()}/image-enrichment`).send({ action: 'invalid' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        factory.responses.validationError([
          {
            path: ['action'],
            message:
              'Invalid option: expected one of "rerun-image-description"|"rerun-nsfw-detection"|"accept-nsfw-result"|"mark-nsfw"|"mark-safe"|"clear-generated-description"|"clear-generated-tags"',
          },
        ]),
      );
    });

    it.each(Object.values(AssetImageEnrichmentAction))('forwards supported action %s', async (action) => {
      const assetId = factory.uuid();
      const responsePayload = {
        assetId,
        description: { status: 'missing' as const, appliedDescription: false, appliedTags: false },
        nsfwDetection: { status: 'missing' as const, effectiveIsNsfw: false, appliedTags: false },
      };
      enrichmentService.updateAssetEnrichment.mockResolvedValue(responsePayload);

      const res = await client().put(`/assets/${assetId}/image-enrichment`).send({ action });

      expect(res.status).toBe(200);
      expect(enrichmentService.updateAssetEnrichment).toHaveBeenCalledWith(undefined, assetId, { action });
      expect(res.body).toEqual(responsePayload);
    });
  });

  describe('/assets/:id/note', () => {
    it.each([
      ['get', Permission.AssetRead],
      ['put', Permission.AssetUpdate],
    ] as const)('%s asks for %s, never takes a shared link', async (method, permission) => {
      await client()[method](`/assets/${factory.uuid()}/note`).send({ note: 'x' });
      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ permission, sharedLinkRoute: false }) }),
      );
    });

    it('answers a signed-in person, and keeps the answer out of every cache', async () => {
      ctx.authenticate.mockResolvedValue(factory.auth({ session: {} }));
      assetService.getNote.mockResolvedValue({ note: 'Ask Nora' });
      const route = `/assets/${factory.uuid()}/note`;
      const read = await client().get(route);
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ note: 'Ask Nora' });
      expect(read.headers['cache-control']).toBe('private, no-store');
      expect((await client().put(route).send({ note: 'x' })).status).toBe(204);
    });

    it.each(['get', 'put'] as const)('refuses an API key on %s, whatever its permissions', async (method) => {
      ctx.authenticate.mockResolvedValue(factory.auth({ apiKey: { permissions: [Permission.All] } }));
      const response = await client()[method](`/assets/${factory.uuid()}/note`).send({ note: 'x' });
      expect(response.status).toBe(403);
      expect(assetService.getNote).not.toHaveBeenCalled();
      expect(assetService.updateNote).not.toHaveBeenCalled();
    });
  });

  describe('PUT /assets/copy', () => {
    it('requires both sourceId and targetId', async () => {
      const res = await client().put('/assets/copy').send({});

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        factory.responses.validationError([
          { path: ['sourceId'], message: 'Invalid input: expected string, received undefined' },
          { path: ['targetId'], message: 'Invalid input: expected string, received undefined' },
        ]),
      );
    });

    it('returns 204 when valid sourceId and targetId are provided', async () => {
      const res = await client().put('/assets/copy').send({ sourceId: factory.uuid(), targetId: factory.uuid() });

      expect(res.status).toBe(204);
    });
  });

  describe('bulk metadata endpoints', () => {
    it.each([
      {
        label: 'invalid assetId',
        payload: { items: [{ assetId: 'bad-id', key: 'test', value: {} }] },
        expected: [{ path: ['items', 0, 'assetId'], message: 'Invalid UUID' }],
      },
      {
        label: 'missing key',
        payload: { items: [{ assetId: factory.uuid(), value: {} }] },
        expected: [{ path: ['items', 0, 'key'], message: 'Invalid input: expected string, received undefined' }],
      },
    ])('rejects PUT /assets/metadata with $label', async ({ payload, expected }) => {
      const res = await client().put('/assets/metadata').send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(expected));
    });

    it('accepts valid PUT /assets/metadata payload', async () => {
      const res = await client()
        .put('/assets/metadata')
        .send({ items: [{ assetId: factory.uuid(), key: AssetMetadataKey.MobileApp, value: { iCloudId: '123' } }] });

      expect(res.status).toBe(200);
    });

    it.each([
      {
        label: 'invalid assetId',
        payload: { items: [{ assetId: 'bad-id', key: 'test' }] },
        expected: [{ path: ['items', 0, 'assetId'], message: 'Invalid UUID' }],
      },
      {
        label: 'missing key',
        payload: { items: [{ assetId: factory.uuid() }] },
        expected: [{ path: ['items', 0, 'key'], message: 'Invalid input: expected string, received undefined' }],
      },
    ])('rejects DELETE /assets/metadata with $label', async ({ payload, expected }) => {
      const res = await client().delete('/assets/metadata').send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(expected));
    });

    it.each(['photography-intake-credits', 'frameleaf.boards-library'])('refuses the reserved key %s', async (key) => {
      const assetId = factory.uuid();
      const items = [{ assetId, key, value: { offAt: 'x' } }];
      const sent = [
        await client().put('/assets/metadata').send({ items }),
        await client().delete('/assets/metadata').send({ items }),
        await client().put(`/assets/${assetId}/metadata`).send({ items }),
      ];
      for (const { status, body } of sent) {
        expect(status).toBe(400);
        expect(JSON.stringify(body)).toContain('Metadata key is reserved');
      }
    });

    it('accepts valid DELETE /assets/metadata payload', async () => {
      const res = await client()
        .delete('/assets/metadata')
        .send({ items: [{ assetId: factory.uuid(), key: AssetMetadataKey.MobileApp }] });

      expect(res.status).toBe(204);
    });
  });

  describe('PUT /assets/:id', () => {
    it('rejects a non-UUID path id without invoking update', async () => {
      const res = await client().put('/assets/bad-id').send({ description: 'Photo' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(assetService.update).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'latitude without longitude',
        payload: { latitude: 12 },
        errors: [
          { path: [], message: 'Latitude and longitude must be provided together, both as numbers or both as null' },
        ],
      },
      {
        label: 'longitude without latitude',
        payload: { longitude: 12 },
        errors: [
          { path: [], message: 'Latitude and longitude must be provided together, both as numbers or both as null' },
        ],
      },
      {
        label: 'string longitude',
        payload: { latitude: 12, longitude: 'abc' },
        errors: [{ path: ['longitude'], message: 'Invalid input: expected number, received string' }],
      },
      {
        label: 'string latitude',
        payload: { latitude: 'abc', longitude: 12 },
        errors: [{ path: ['latitude'], message: 'Invalid input: expected number, received string' }],
      },
      {
        label: 'null latitude paired with numeric longitude',
        payload: { latitude: null, longitude: 12 },
        errors: [
          { path: [], message: 'Latitude and longitude must be provided together, both as numbers or both as null' },
        ],
      },
      {
        label: 'numeric latitude paired with null longitude',
        payload: { latitude: 12, longitude: null },
        errors: [
          { path: [], message: 'Latitude and longitude must be provided together, both as numbers or both as null' },
        ],
      },
      {
        label: 'latitude above 90',
        payload: { latitude: 91, longitude: 12 },
        errors: [{ path: ['latitude'], message: 'Too big: expected number to be <=90' }],
      },
      {
        label: 'latitude below -90',
        payload: { latitude: -91, longitude: 12 },
        errors: [{ path: ['latitude'], message: 'Too small: expected number to be >=-90' }],
      },
      {
        label: 'longitude below -180',
        payload: { latitude: 12, longitude: -181 },
        errors: [{ path: ['longitude'], message: 'Too small: expected number to be >=-180' }],
      },
      {
        label: 'longitude above 180',
        payload: { latitude: 12, longitude: 181 },
        errors: [{ path: ['longitude'], message: 'Too big: expected number to be <=180' }],
      },
    ])('rejects invalid coordinates ($label)', async ({ payload, errors }) => {
      const res = await client().put(`/assets/${factory.uuid()}`).send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(errors));
    });

    it('forwards null latitude and longitude to clear location', async () => {
      const assetId = factory.uuid();

      await client().put(`/assets/${assetId}`).send({ latitude: null, longitude: null });

      expect(assetService.update).toHaveBeenCalledWith(undefined, assetId, { latitude: null, longitude: null });
    });

    it.each([
      {
        label: 'above 5',
        payload: { rating: 7 },
        errors: [{ path: ['rating'], message: 'Too big: expected number to be <=5' }],
      },
      {
        label: 'fractional value',
        payload: { rating: 3.5 },
        errors: [{ path: ['rating'], message: 'Invalid input: expected int, received number' }],
      },
      {
        label: 'below -1',
        payload: { rating: -2 },
        errors: [{ path: ['rating'], message: 'Too small: expected number to be >=-1' }],
      },
      {
        label: 'zero rating',
        payload: { rating: 0 },
        errors: [
          {
            path: ['rating'],
            message: 'Rating must be -1 (rejected), 1–5 (starred), or null (unrated); 0 is not valid',
          },
        ],
      },
    ])('rejects invalid rating ($label)', async ({ payload, errors }) => {
      const res = await client().put(`/assets/${factory.uuid()}`).send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(errors));
    });

    it.each([{ rating: 1 }, { rating: 5 }])('forwards valid rating payload %j', async (payload) => {
      const assetId = factory.uuid();

      const res = await client().put(`/assets/${assetId}`).send(payload);

      expect(res.status).toBe(200);
      expect(assetService.update).toHaveBeenCalledWith(undefined, assetId, payload);
    });
  });

  describe('asset metadata routes', () => {
    it('rejects non-UUID id on PUT /assets/:id/metadata', async () => {
      const res = await client().put('/assets/bad-id/metadata').send({ items: [] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it.each([
      {
        label: 'missing items array',
        payload: {},
        expected: [{ path: ['items'], message: 'Invalid input: expected array, received undefined' }],
      },
      {
        label: 'missing key inside item',
        payload: { items: [{ value: { some: 'value' } }] },
        expected: [{ path: ['items', 0, 'key'], message: 'Invalid input: expected string, received undefined' }],
      },
      {
        label: 'null value inside item',
        payload: { items: [{ key: 'mobile-app', value: null }] },
        expected: [{ path: ['items', 0, 'value'], message: 'Invalid input: expected record, received null' }],
      },
    ])('rejects PUT /assets/:id/metadata with $label', async ({ payload, expected }) => {
      const res = await client().put(`/assets/${factory.uuid()}/metadata`).send(payload);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(expected));
    });

    it.each([
      { label: 'with iCloudId', value: { iCloudId: '123' } },
      { label: 'without iCloudId', value: {} },
    ])('upserts mobile-app metadata $label', async ({ value }) => {
      const assetId = factory.uuid();
      const body = { items: [{ key: AssetMetadataKey.MobileApp, value }] };

      const res = await client().put(`/assets/${assetId}/metadata`).send(body);

      expect(res.status).toBe(200);
      expect(assetService.upsertMetadata).toHaveBeenCalledWith(undefined, assetId, body);
    });

    it.each(['get', 'delete'] as const)('rejects non-UUID id on %s /assets/:id/metadata/:key', async (method) => {
      const res = await client()[method]('/assets/bad-id/metadata/mobile-app');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });

  describe('PUT /assets/:id/edits', () => {
    const validCropEdit = { action: 'crop', parameters: { x: 0, y: 0, width: 100, height: 100 } };

    it('forwards valid edits to editAsset', async () => {
      const assetId = factory.uuid();

      const res = await client()
        .put(`/assets/${assetId}/edits`)
        .send({ edits: [validCropEdit] });

      expect(res.status).toBe(200);
      expect(assetService.editAsset).toHaveBeenCalledWith(undefined, assetId, { edits: [validCropEdit] });
    });

    it('rejects non-UUID id on PUT /assets/:id/edits', async () => {
      const res = await client()
        .put('/assets/bad-id/edits')
        .send({ edits: [validCropEdit] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('enforces action/parameters union validation on edits', async () => {
      const res = await client()
        .put(`/assets/${factory.uuid()}/edits`)
        .send({ edits: [{ action: 'rotate', parameters: { x: 0, y: 0, width: 100, height: 100 } }] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        factory.responses.validationError([
          {
            path: ['edits', 0, 'parameters', 'angle'],
            message: 'Invalid input: expected number, received undefined',
          },
        ]),
      );
    });

    it('rejects an empty edits array', async () => {
      const res = await client().put(`/assets/${factory.uuid()}/edits`).send({ edits: [] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        factory.responses.validationError([
          { path: ['edits'], message: 'Too small: expected array to have >=1 items' },
        ]),
      );
    });
  });

  describe('POST /assets/:id/views', () => {
    it('rejects non-UUID id', async () => {
      const res = await client().post('/assets/bad-id/views');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('records an asset view and returns 204', async () => {
      const assetId = factory.uuid();

      const res = await client().post(`/assets/${assetId}/views`);

      expect(res.status).toBe(204);
      expect(assetService.recordView).toHaveBeenCalledWith(undefined, assetId);
    });
  });

  describe('video edit version endpoints', () => {
    it('lists edit versions with AssetEditGet permission', async () => {
      const assetId = factory.uuid();
      assetService.getVideoEditVersions.mockResolvedValue([]);

      const res = await client().get(`/assets/${assetId}/edit-versions`);

      expect(res.status).toBe(200);
      expectAuthPermission(Permission.AssetEditGet);
      expect(assetService.getVideoEditVersions).toHaveBeenCalledWith(undefined, assetId);
    });

    it('queues master export with AssetEditCreate permission and rejects non-master profiles', async () => {
      const assetId = factory.uuid();

      const okRes = await client().post(`/assets/${assetId}/edit-versions/export`).send({ profile: 'master' });
      expect(okRes.status).toBe(201);
      expectAuthPermission(Permission.AssetEditCreate);
      expect(assetService.exportVideoEditVersion).toHaveBeenCalledWith(undefined, assetId);

      assetService.exportVideoEditVersion.mockClear();
      const badRes = await client().post(`/assets/${assetId}/edit-versions/export`).send({ profile: 'proxy' });
      expect(badRes.status).toBe(400);
      expect(assetService.exportVideoEditVersion).not.toHaveBeenCalled();
    });

    it('restores a version with AssetEditCreate permission', async () => {
      const assetId = factory.uuid();
      const versionId = factory.uuid();

      const res = await client().post(`/assets/${assetId}/edit-versions/${versionId}/restore`);

      expect(res.status).toBe(204);
      expectAuthPermission(Permission.AssetEditCreate);
      expect(assetService.restoreVideoEditVersion).toHaveBeenCalledWith(undefined, assetId, versionId);
    });

    it('prunes a version with AssetEditDelete permission and validates versionId UUID', async () => {
      const assetId = factory.uuid();
      const versionId = factory.uuid();

      const okRes = await client().delete(`/assets/${assetId}/edit-versions/${versionId}`);
      expect(okRes.status).toBe(204);
      expectAuthPermission(Permission.AssetEditDelete);
      expect(assetService.pruneVideoEditVersion).toHaveBeenCalledWith(undefined, assetId, versionId);

      const badRes = await client().delete(`/assets/${assetId}/edit-versions/bad-id`);
      expect(badRes.status).toBe(400);
      expect(badRes.body).toEqual(
        factory.responses.validationError([{ path: ['versionId'], message: 'Invalid UUID' }]),
      );
    });
  });
});
