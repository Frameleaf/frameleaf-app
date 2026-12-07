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
  const service = mockBaseService(AssetService);
  const imageEnrichmentService = mockBaseService(ImageEnrichmentService);
  const mediaHealthService = automock(MediaHealthService, { args: [{ setContext: () => {} }], strict: false });

  beforeAll(async () => {
    ctx = await controllerSetup(AssetController, [
      { provide: AssetService, useValue: service },
      { provide: ImageEnrichmentService, useValue: imageEnrichmentService },
      { provide: MediaHealthService, useValue: mediaHealthService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    ctx.reset();
    service.resetAllMocks();
    imageEnrichmentService.resetAllMocks();
    mediaHealthService.resetAllMocks();
  });

  describe('GET /assets/lost-originals (FL-1337)', () => {
    it('should be an authenticated route that pages the caller’s lost originals', async () => {
      await request(ctx.getHttpServer()).get('/assets/lost-originals');
      expect(ctx.authenticate).toHaveBeenCalled();
      expect(mediaHealthService.listLostOriginals).toHaveBeenCalledWith(undefined, { take: 500, skip: 0 });
    });

    it('should reject a page size out of range', async () => {
      const { status } = await request(ctx.getHttpServer()).get('/assets/lost-originals').query({ take: '1001' });
      expect(status).toBe(400);
      expect(mediaHealthService.listLostOriginals).not.toHaveBeenCalled();
    });
  });

  describe('POST /assets/lost-originals/checked (FL-1337)', () => {
    it('should pass on what a phone does not have', async () => {
      const { status } = await request(ctx.getHttpServer())
        .post('/assets/lost-originals/checked')
        .send({ deviceId: 'device-1', notHere: ['AAAA'] });
      expect(status).toBe(204);
      expect(mediaHealthService.recordPhoneChecked).toHaveBeenCalledWith(undefined, {
        deviceId: 'device-1',
        notHere: ['AAAA'],
      });
    });

    it('should require the device that looked', async () => {
      const { status } = await request(ctx.getHttpServer())
        .post('/assets/lost-originals/checked')
        .send({ notHere: [] });
      expect(status).toBe(400);
      expect(mediaHealthService.recordPhoneChecked).not.toHaveBeenCalled();
    });
  });

  describe('PUT /assets', () => {
    it('should require a valid uuid', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets`)
        .send({ ids: ['123'] });

      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['ids', 0], message: 'Invalid UUID' }]));
    });

    it('should require duplicateId to be a string', async () => {
      const id = factory.uuid();
      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets`)
        .send({ ids: [id], duplicateId: true });

      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['duplicateId'], message: 'Invalid input: expected string, received boolean' },
        ]),
      );
    });

    it('should accept a null duplicateId', async () => {
      const id = factory.uuid();
      await request(ctx.getHttpServer())
        .put(`/assets`)
        .send({ ids: [id], duplicateId: null });

      expect(service.updateAll).toHaveBeenCalledWith(undefined, expect.objectContaining({ duplicateId: null }));
    });
  });

  describe('DELETE /assets', () => {
    it('should require a valid uuid', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .delete(`/assets`)
        .send({ ids: ['123'] });

      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['ids', 0], message: 'Invalid UUID' }]));
    });

    it('answers 200 with what stayed in Boards for a trash asked from Photos (FL-1986)', async () => {
      const id = factory.uuid();
      service.deleteAll.mockResolvedValue({ keptInBoards: [id] });
      const { status, body } = await request(ctx.getHttpServer())
        .delete('/assets')
        .send({ ids: [id], libraryScope: 'personal' });
      expect(status).toBe(200);
      expect(body).toEqual({ keptInBoards: [id] });
    });

    it('answers 204 with no content for every other delete', async () => {
      service.deleteAll.mockResolvedValue();
      const { status, body } = await request(ctx.getHttpServer())
        .delete('/assets')
        .send({ ids: [factory.uuid()] });
      expect(status).toBe(204);
      expect(body).toEqual({});
    });
  });

  describe('GET /assets/:id', () => {
    it('should require a valid id', async () => {
      const { status, body } = await request(ctx.getHttpServer()).get(`/assets/123`);
      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });

  describe('GET /assets/:id/image-enrichment', () => {
    it('should be an authenticated route', async () => {
      await request(ctx.getHttpServer()).get(`/assets/${factory.uuid()}/image-enrichment`);
      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it('should require asset update permission', async () => {
      await request(ctx.getHttpServer()).get(`/assets/${factory.uuid()}/image-enrichment`);

      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ permission: Permission.AssetUpdate, sharedLinkRoute: false }),
        }),
      );
    });

    it('should require a valid id', async () => {
      const { status, body } = await request(ctx.getHttpServer()).get(`/assets/123/image-enrichment`);
      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('should return image enrichment metadata', async () => {
      const id = factory.uuid();
      imageEnrichmentService.getAssetEnrichment.mockResolvedValue({
        assetId: id,
        description: {
          status: 'success',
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
          status: 'success',
          modelName: 'onnx-community/nsfw_image_detection-ONNX',
          updatedAt: '2026-05-05T00:00:00.000Z',
          isNsfw: false,
          effectiveIsNsfw: false,
          score: 0.02,
          labels: { normal: 0.98 },
          appliedTags: false,
        },
      });

      const { status, body } = await request(ctx.getHttpServer()).get(`/assets/${id}/image-enrichment`);

      expect(status).toBe(200);
      expect(imageEnrichmentService.getAssetEnrichment).toHaveBeenCalledWith(undefined, id);
      expect(body).toEqual({
        assetId: id,
        description: {
          status: 'success',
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
          status: 'success',
          modelName: 'onnx-community/nsfw_image_detection-ONNX',
          updatedAt: '2026-05-05T00:00:00.000Z',
          isNsfw: false,
          effectiveIsNsfw: false,
          score: 0.02,
          labels: { normal: 0.98 },
          appliedTags: false,
        },
      });
    });
  });

  describe('PUT /assets/:id/image-enrichment', () => {
    it('should be an authenticated route', async () => {
      await request(ctx.getHttpServer())
        .put(`/assets/${factory.uuid()}/image-enrichment`)
        .send({ action: 'rerun-image-description' });
      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it('should require asset update permission', async () => {
      await request(ctx.getHttpServer())
        .put(`/assets/${factory.uuid()}/image-enrichment`)
        .send({ action: AssetImageEnrichmentAction.RerunImageDescription });

      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ permission: Permission.AssetUpdate, sharedLinkRoute: false }),
        }),
      );
    });

    it('should require a valid action', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets/${factory.uuid()}/image-enrichment`)
        .send({ action: 'invalid' });

      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          {
            path: ['action'],
            message:
              'Invalid option: expected one of "rerun-image-description"|"rerun-nsfw-detection"|"accept-nsfw-result"|"mark-nsfw"|"mark-safe"|"clear-generated-description"|"clear-generated-tags"',
          },
        ]),
      );
    });

    it.each(Object.values(AssetImageEnrichmentAction))('should accept the %s action', async (action) => {
      const id = factory.uuid();
      imageEnrichmentService.updateAssetEnrichment.mockResolvedValue({
        assetId: id,
        description: { status: 'missing', appliedDescription: false, appliedTags: false },
        nsfwDetection: { status: 'missing', effectiveIsNsfw: false, appliedTags: false },
      });

      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets/${id}/image-enrichment`)
        .send({ action });

      expect(status).toBe(200);
      expect(imageEnrichmentService.updateAssetEnrichment).toHaveBeenCalledWith(undefined, id, { action });
      expect(body).toEqual({
        assetId: id,
        description: { status: 'missing', appliedDescription: false, appliedTags: false },
        nsfwDetection: { status: 'missing', effectiveIsNsfw: false, appliedTags: false },
      });
    });
  });

  describe('PUT /assets/copy', () => {
    it('should require target and source id', async () => {
      const { status, body } = await request(ctx.getHttpServer()).put('/assets/copy').send({});
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['sourceId'], message: 'Invalid input: expected string, received undefined' },
          { path: ['targetId'], message: 'Invalid input: expected string, received undefined' },
        ]),
      );
    });

    it('should work', async () => {
      const { status } = await request(ctx.getHttpServer())
        .put('/assets/copy')
        .send({ sourceId: factory.uuid(), targetId: factory.uuid() });
      expect(status).toBe(204);
    });
  });

  describe('PUT /assets/metadata', () => {
    it('should require a valid assetId', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .put('/assets/metadata')
        .send({ items: [{ assetId: '123', key: 'test', value: {} }] });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([{ path: ['items', 0, 'assetId'], message: 'Invalid UUID' }]),
      );
    });

    it('should require a key', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .put('/assets/metadata')
        .send({ items: [{ assetId: factory.uuid(), value: {} }] });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['items', 0, 'key'], message: 'Invalid input: expected string, received undefined' },
        ]),
      );
    });

    it('should work', async () => {
      const { status } = await request(ctx.getHttpServer())
        .put('/assets/metadata')
        .send({ items: [{ assetId: factory.uuid(), key: AssetMetadataKey.MobileApp, value: { iCloudId: '123' } }] });
      expect(status).toBe(200);
    });
  });

  describe('DELETE /assets/metadata', () => {
    it('should require a valid assetId', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .delete('/assets/metadata')
        .send({ items: [{ assetId: '123', key: 'test' }] });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([{ path: ['items', 0, 'assetId'], message: 'Invalid UUID' }]),
      );
    });

    it('should require a key', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .delete('/assets/metadata')
        .send({ items: [{ assetId: factory.uuid() }] });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['items', 0, 'key'], message: 'Invalid input: expected string, received undefined' },
        ]),
      );
    });

    it('should work', async () => {
      const { status } = await request(ctx.getHttpServer())
        .delete('/assets/metadata')
        .send({ items: [{ assetId: factory.uuid(), key: AssetMetadataKey.MobileApp }] });
      expect(status).toBe(204);
    });
  });

  describe('PUT /assets/:id', () => {
    it('should require a valid id', async () => {
      const { status, body } = await request(ctx.getHttpServer()).put(`/assets/123`).send({ description: 'Photo' });
      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(service.update).not.toHaveBeenCalled();
    });

    it('should reject invalid gps coordinates', async () => {
      for (const [test, errors] of [
        [
          { latitude: 12 },
          [{ path: [], message: 'Latitude and longitude must be provided together, both as numbers or both as null' }],
        ],
        [
          { longitude: 12 },
          [{ path: [], message: 'Latitude and longitude must be provided together, both as numbers or both as null' }],
        ],
        [
          { latitude: 12, longitude: 'abc' },
          [{ path: ['longitude'], message: 'Invalid input: expected number, received string' }],
        ],
        [
          { latitude: 'abc', longitude: 12 },
          [{ path: ['latitude'], message: 'Invalid input: expected number, received string' }],
        ],
        [
          { latitude: null, longitude: 12 },
          [{ path: [], message: 'Latitude and longitude must be provided together, both as numbers or both as null' }],
        ],
        [
          { latitude: 12, longitude: null },
          [{ path: [], message: 'Latitude and longitude must be provided together, both as numbers or both as null' }],
        ],
        [{ latitude: 91, longitude: 12 }, [{ path: ['latitude'], message: 'Too big: expected number to be <=90' }]],
        [{ latitude: -91, longitude: 12 }, [{ path: ['latitude'], message: 'Too small: expected number to be >=-90' }]],
        [
          { latitude: 12, longitude: -181 },
          [{ path: ['longitude'], message: 'Too small: expected number to be >=-180' }],
        ],
        [{ latitude: 12, longitude: 181 }, [{ path: ['longitude'], message: 'Too big: expected number to be <=180' }]],
      ] as const) {
        const { status, body } = await request(ctx.getHttpServer()).put(`/assets/${factory.uuid()}`).send(test);
        expect(status).toBe(400);
        expect(body).toEqual(factory.responses.validationError(errors));
      }
    });

    it('accepts null coordinates to remove the location (FL-51)', async () => {
      const id = factory.uuid();
      await request(ctx.getHttpServer()).put(`/assets/${id}`).send({ latitude: null, longitude: null });
      expect(service.update).toHaveBeenCalledWith(undefined, id, { latitude: null, longitude: null });
    });

    it('should reject invalid rating', async () => {
      for (const [test, errors] of [
        [{ rating: 7 }, [{ path: ['rating'], message: 'Too big: expected number to be <=5' }]],
        [{ rating: 3.5 }, [{ path: ['rating'], message: 'Invalid input: expected int, received number' }]],
        [{ rating: -2 }, [{ path: ['rating'], message: 'Too small: expected number to be >=-1' }]],
        [
          { rating: 0 },
          [
            {
              path: ['rating'],
              message: 'Rating must be -1 (rejected), 1–5 (starred), or null (unrated); 0 is not valid',
            },
          ],
        ],
      ] as const) {
        const { status, body } = await request(ctx.getHttpServer()).put(`/assets/${factory.uuid()}`).send(test);
        expect(status).toBe(400);
        expect(body).toEqual(factory.responses.validationError(errors));
      }
    });

    it('should leave correct ratings as-is', async () => {
      const assetId = factory.uuid();
      for (const test of [{ rating: 1 }, { rating: 5 }]) {
        const { status } = await request(ctx.getHttpServer()).put(`/assets/${assetId}`).send(test);
        expect(service.update).toHaveBeenCalledWith(undefined, assetId, test);
        expect(status).toBe(200);
      }
    });
  });

  describe('PUT /assets/:id/metadata', () => {
    it('should require a valid id', async () => {
      const { status, body } = await request(ctx.getHttpServer()).put(`/assets/123/metadata`).send({ items: [] });
      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('should require items to be an array', async () => {
      const { status, body } = await request(ctx.getHttpServer()).put(`/assets/${factory.uuid()}/metadata`).send({});
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['items'], message: 'Invalid input: expected array, received undefined' },
        ]),
      );
    });

    it('should require each item to have a valid key', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets/${factory.uuid()}/metadata`)
        .send({ items: [{ value: { some: 'value' } }] });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['items', 0, 'key'], message: 'Invalid input: expected string, received undefined' },
        ]),
      );
    });

    it('should require each item to have a value', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets/${factory.uuid()}/metadata`)
        .send({ items: [{ key: 'mobile-app', value: null }] });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['items', 0, 'value'], message: 'Invalid input: expected record, received null' },
        ]),
      );
    });

    describe(AssetMetadataKey.MobileApp, () => {
      it('should accept valid data and pass to service correctly', async () => {
        const assetId = factory.uuid();
        const { status } = await request(ctx.getHttpServer())
          .put(`/assets/${assetId}/metadata`)
          .send({ items: [{ key: 'mobile-app', value: { iCloudId: '123' } }] });
        expect(service.upsertMetadata).toHaveBeenCalledWith(undefined, assetId, {
          items: [{ key: 'mobile-app', value: { iCloudId: '123' } }],
        });
        expect(status).toBe(200);
      });

      it('should work without iCloudId', async () => {
        const assetId = factory.uuid();
        const { status } = await request(ctx.getHttpServer())
          .put(`/assets/${assetId}/metadata`)
          .send({ items: [{ key: 'mobile-app', value: {} }] });
        expect(service.upsertMetadata).toHaveBeenCalledWith(undefined, assetId, {
          items: [{ key: 'mobile-app', value: {} }],
        });
        expect(status).toBe(200);
      });
    });
  });

  describe('GET /assets/:id/metadata/:key', () => {
    it('should require a valid id', async () => {
      const { status, body } = await request(ctx.getHttpServer()).get(`/assets/123/metadata/mobile-app`);
      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });

  describe('PUT /assets/:id/edits', () => {
    it('should accept valid edits and pass to service correctly', async () => {
      const edits = [
        {
          action: 'crop',
          parameters: {
            x: 0,
            y: 0,
            width: 100,
            height: 100,
          },
        },
      ];

      const assetId = factory.uuid();
      const { status } = await request(ctx.getHttpServer()).put(`/assets/${assetId}/edits`).send({
        edits,
      });

      expect(service.editAsset).toHaveBeenCalledWith(undefined, assetId, { edits });
      expect(status).toBe(200);
    });

    it('should require a valid id', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets/123/edits`)
        .send({
          edits: [
            {
              action: 'crop',
              parameters: {
                x: 0,
                y: 0,
                width: 100,
                height: 100,
              },
            },
          ],
        });

      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('should check the action and parameters discriminator', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets/${factory.uuid()}/edits`)
        .send({
          edits: [
            {
              action: 'rotate',
              parameters: {
                x: 0,
                y: 0,
                width: 100,
                height: 100,
              },
            },
          ],
        });

      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          {
            path: ['edits', 0, 'parameters', 'angle'],
            message: 'Invalid input: expected number, received undefined',
          },
        ]),
      );
    });

    it('should require at least one edit', async () => {
      const { status, body } = await request(ctx.getHttpServer())
        .put(`/assets/${factory.uuid()}/edits`)
        .send({ edits: [] });
      expect(status).toBe(400);
      expect(body).toEqual(
        factory.responses.validationError([
          { path: ['edits'], message: 'Too small: expected array to have >=1 items' },
        ]),
      );
    });
  });

  describe('DELETE /assets/:id/metadata/:key', () => {
    it('should require a valid id', async () => {
      const { status, body } = await request(ctx.getHttpServer()).delete(`/assets/123/metadata/mobile-app`);
      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });

  describe('POST /assets/:id/views', () => {
    it('should require a valid id', async () => {
      const { status, body } = await request(ctx.getHttpServer()).post(`/assets/123/views`);
      expect(status).toBe(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('should record the view', async () => {
      const id = factory.uuid();
      const { status } = await request(ctx.getHttpServer()).post(`/assets/${id}/views`);
      expect(status).toBe(204);
      expect(service.recordView).toHaveBeenCalledWith(undefined, id);
    });
  });

  describe('video edit versions (FL-39)', () => {
    const expectPermission = (permission: Permission) =>
      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ permission, sharedLinkRoute: false }),
        }),
      );

    it('lists history with edit read permission', async () => {
      const id = factory.uuid();
      service.getVideoEditVersions.mockResolvedValue([]);
      const { status } = await request(ctx.getHttpServer()).get(`/assets/${id}/edit-versions`);
      expect(status).toBe(200);
      expectPermission(Permission.AssetEditGet);
      expect(service.getVideoEditVersions).toHaveBeenCalledWith(undefined, id);
    });

    it('queues a master export with edit create permission and a master profile only', async () => {
      const id = factory.uuid();
      const { status } = await request(ctx.getHttpServer())
        .post(`/assets/${id}/edit-versions/export`)
        .send({ profile: 'master' });
      expect(status).toBe(201);
      expectPermission(Permission.AssetEditCreate);
      expect(service.exportVideoEditVersion).toHaveBeenCalledWith(undefined, id);

      service.exportVideoEditVersion.mockClear();
      const invalid = await request(ctx.getHttpServer())
        .post(`/assets/${id}/edit-versions/export`)
        .send({ profile: 'proxy' });
      expect(invalid.status).toBe(400);
      expect(service.exportVideoEditVersion).not.toHaveBeenCalled();
    });

    it('restores a version with edit create permission', async () => {
      const [id, versionId] = [factory.uuid(), factory.uuid()];
      const { status } = await request(ctx.getHttpServer()).post(`/assets/${id}/edit-versions/${versionId}/restore`);
      expect(status).toBe(204);
      expectPermission(Permission.AssetEditCreate);
      expect(service.restoreVideoEditVersion).toHaveBeenCalledWith(undefined, id, versionId);
    });

    it('prunes a version with edit delete permission and validates both ids', async () => {
      const [id, versionId] = [factory.uuid(), factory.uuid()];
      const { status } = await request(ctx.getHttpServer()).delete(`/assets/${id}/edit-versions/${versionId}`);
      expect(status).toBe(204);
      expectPermission(Permission.AssetEditDelete);
      expect(service.pruneVideoEditVersion).toHaveBeenCalledWith(undefined, id, versionId);

      const invalid = await request(ctx.getHttpServer()).delete(`/assets/${id}/edit-versions/123`);
      expect(invalid.status).toBe(400);
      expect(invalid.body).toEqual(
        factory.responses.validationError([{ path: ['versionId'], message: 'Invalid UUID' }]),
      );
    });
  });
});
