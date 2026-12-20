import request from 'supertest';
import { TrashController } from 'src/controllers/trash.controller.js';
import { TrashService } from 'src/services/trash.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

function createTrashHarness() {
  const trashService = mockBaseService(TrashService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(TrashController, [{ provide: TrashService, useValue: trashService }]);
  };

  const dispose = () => context.close();
  const reset = () => {
    trashService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());

  return { client, dispose, init, reset, trashService };
}

describe('TrashController', () => {
  const harness = createTrashHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('POST /trash/restore/assets', () => {
    it.each([
      {
        label: 'missing ids array',
        payload: {},
        path: ['ids'],
        message: 'Invalid input: expected array, received undefined',
      },
      {
        label: 'malformed UUID inside ids array',
        payload: { ids: ['invalid'] },
        path: ['ids', 0],
        message: 'Invalid UUID',
      },
    ])('rejects $label without invoking restoreAssets', async ({ payload, path, message }) => {
      const response = await harness.client().post('/trash/restore/assets').send(payload);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(factory.responses.validationError([{ path, message }]));
      expect(harness.trashService.restoreAssets).not.toHaveBeenCalled();
    });
  });

  describe('GET /trash/items', () => {
    it.each([
      { label: 'page size exceeding limit', query: { size: 1001 } },
      { label: 'unsupported sort option', query: { sort: 'random' } },
    ])('rejects $label without invoking getItems', async ({ query }) => {
      const response = await harness.client().get('/trash/items').query(query);

      expect(response.status).toBe(400);
      expect(harness.trashService.getItems).not.toHaveBeenCalled();
    });
  });

  describe('GET /trash/activity', () => {
    it('rejects unrecognized utility tool identifiers', async () => {
      const response = await harness.client().get('/trash/activity').query({ tool: 'duplicates' });

      expect(response.status).toBe(400);
      expect(harness.trashService.getUtilityActivity).not.toHaveBeenCalled();
    });

    it('forwards large-files utility activity lookups', async () => {
      harness.trashService.getUtilityActivity.mockResolvedValue({ entries: [] });

      const response = await harness.client().get('/trash/activity').query({ tool: 'large-files' });

      expect(response.status).toBe(200);
      expect(harness.trashService.getUtilityActivity).toHaveBeenCalledWith(undefined, { tool: 'large-files' });
    });
  });

  describe('POST /trash/review', () => {
    it('rejects unsupported review actions', async () => {
      const response = await harness.client().post('/trash/review').send({ action: 'shred' });

      expect(response.status).toBe(400);
      expect(harness.trashService.review).not.toHaveBeenCalled();
    });

    it('rejects invalid UUID entries in review ids', async () => {
      const response = await harness
        .client()
        .post('/trash/review')
        .send({ action: 'delete', ids: ['invalid'] });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(factory.responses.validationError([{ path: ['ids', 0], message: 'Invalid UUID' }]));
      expect(harness.trashService.review).not.toHaveBeenCalled();
    });
  });

  describe('POST /trash/apply', () => {
    it('rejects unknown source tags on apply requests', async () => {
      const response = await harness
        .client()
        .post('/trash/apply')
        .send({ action: 'trash', ids: [factory.uuid()], token: 'token', source: 'somewhere' });

      expect(response.status).toBe(400);
      expect(harness.trashService.apply).not.toHaveBeenCalled();
    });

    it('requires a review confirmation token', async () => {
      const response = await harness.client().post('/trash/apply').send({ action: 'empty' });

      expect(response.status).toBe(400);
      expect(harness.trashService.apply).not.toHaveBeenCalled();
    });
  });
});
