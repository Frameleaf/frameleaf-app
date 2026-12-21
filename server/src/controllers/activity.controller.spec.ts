import request from 'supertest';
import { ActivityController } from 'src/controllers/activity.controller.js';
import { ActivityService } from 'src/services/activity.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(ActivityController.name, () => {
  let ctx: ControllerContext;
  const activityService = mockBaseService(ActivityService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(ActivityController, [{ provide: ActivityService, useValue: activityService }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    activityService.resetAllMocks();
    ctx.reset();
  });

  describe('GET /activities', () => {
    it.each([
      {
        label: 'missing albumId',
        query: {},
        expected: [{ path: ['albumId'], message: 'Invalid input: expected string, received undefined' }],
      },
      {
        label: 'malformed albumId',
        query: { albumId: 'not-a-uuid' },
        expected: [{ path: ['albumId'], message: 'Invalid UUID' }],
      },
      {
        label: 'malformed assetId',
        query: { albumId: factory.uuid(), assetId: 'not-a-uuid' },
        expected: [{ path: ['assetId'], message: 'Invalid UUID' }],
      },
    ])('rejects query with $label', async ({ query, expected }) => {
      const res = await client().get('/activities').query(query);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(expected));
    });
  });

  describe('POST /activities', () => {
    it('rejects a non-UUID albumId', async () => {
      const res = await client().post('/activities').send({ albumId: 'bad-id', type: 'like' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['albumId'], message: 'Invalid UUID' }]));
    });

    it('rejects a null comment for comment activity type', async () => {
      const res = await client().post('/activities').send({ albumId: factory.uuid(), type: 'comment', comment: null });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        factory.responses.validationError([
          { path: ['comment'], message: 'Invalid input: expected string, received null' },
        ]),
      );
    });
  });

  describe('DELETE /activities/:id', () => {
    it('rejects a non-UUID activity id', async () => {
      const res = await client().delete('/activities/bad-id');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });
});
