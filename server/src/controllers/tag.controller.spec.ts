import request from 'supertest';
import { TagController } from 'src/controllers/tag.controller.js';
import { TagService } from 'src/services/tag.service.js';
import { errorDto } from 'test/medium/responses.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

const COLOR_PATTERN_ERROR =
  'Invalid string: must match pattern /^#?([0-9A-Fa-f]{3}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/';
const SLASH_NAME_ERROR = 'Tag name cannot contain slash characters ("/")';

function createTagHarness() {
  const tagService = mockBaseService(TagService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(TagController, [{ provide: TagService, useValue: tagService }]);
  };

  const dispose = () => context.close();
  const reset = () => {
    tagService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());

  return { client, dispose, init, reset, tagService };
}

describe('TagController', () => {
  const harness = createTagHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('GET /tags/search', () => {
    it('routes ahead of :id and applies default page size', async () => {
      harness.tagService.getAll.mockResolvedValue([]);

      const response = await harness.client().get('/tags/search').query({ search: 'trip' });

      expect(response.status).toBe(200);
      expect(harness.tagService.getAll).toHaveBeenCalledWith(undefined, { search: 'trip', take: 20 });
      expect(harness.tagService.get).not.toHaveBeenCalled();
    });

    it('rejects page sizes above the configured limit', async () => {
      const response = await harness.client().get('/tags/search').query({ take: 500 });

      expect(response.status).toBe(400);
    });
  });

  describe('POST /tags', () => {
    it('accepts null parentId when creating a root tag', async () => {
      await harness.client().post('/tags').send({ name: 'tag', parentId: null });

      expect(harness.tagService.create).toHaveBeenCalledWith(undefined, expect.objectContaining({ parentId: null }));
    });

    it('accepts null color when creating a tag', async () => {
      const response = await harness.client().post('/tags').send({ name: 'tagA', color: null });

      expect(response.status).toBe(201);
    });

    it.each([
      {
        label: 'invalid parentId UUID',
        payload: () => ({ name: 'tag', parentId: 'invalid-id' }),
        path: ['parentId'],
        message: 'Invalid UUID',
      },
      {
        label: 'tag name containing a slash',
        payload: () => ({ name: 'tagA/tagB', parentId: factory.uuid() }),
        path: ['name'],
        message: SLASH_NAME_ERROR,
      },
      {
        label: 'malformed hex color',
        payload: () => ({ name: 'tagA', color: 'invalid-color' }),
        path: ['color'],
        message: COLOR_PATTERN_ERROR,
      },
    ])('rejects creation payload with $label', async ({ payload, path, message }) => {
      const response = await harness.client().post('/tags').send(payload());

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path, message }]));
    });
  });

  describe('GET /tags/:id', () => {
    it('rejects non-UUID id parameter', async () => {
      const response = await harness.client().get('/tags/123');

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });

  describe('PUT /tags/:id', () => {
    it('rejects non-UUID id parameter', async () => {
      const response = await harness.client().put('/tags/123').send({ name: 'tag', color: '#000000' });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('accepts null color on tag update', async () => {
      const response = await harness.client().put(`/tags/${factory.uuid()}`).send({ name: 'tagA', color: null });

      expect(response.status).toBe(200);
    });

    it.each([
      {
        label: 'malformed hex color',
        payload: { name: 'tag', color: 'invalid-color' },
        path: ['color'],
        message: COLOR_PATTERN_ERROR,
      },
      {
        label: 'tag name containing a slash',
        payload: { name: 'tagA/tagB', color: '#000000' },
        path: ['name'],
        message: SLASH_NAME_ERROR,
      },
    ])('rejects update payload with $label', async ({ payload, path, message }) => {
      const response = await harness.client().put(`/tags/${factory.uuid()}`).send(payload);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path, message }]));
    });
  });

  describe('DELETE /tags/:id', () => {
    it('rejects non-UUID id parameter', async () => {
      const response = await harness.client().delete('/tags/123');

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });

  describe('POST /tags/:id/merge', () => {
    it('rejects non-UUID source tag id', async () => {
      const response = await harness.client().post('/tags/123/merge').send({ targetId: factory.uuid() });

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it.each([{}, { targetId: null }, { targetId: 'invalid-id' }])(
      'rejects invalid targetId payload %j without calling merge',
      async (payload) => {
        const response = await harness.client().post(`/tags/${factory.uuid()}/merge`).send(payload);

        expect(response.status).toBe(400);
        expect(response.body.message).toBe('Validation failed');
        expect(response.body.errors).toEqual([expect.objectContaining({ path: ['targetId'] })]);
        expect(harness.tagService.merge).not.toHaveBeenCalled();
      },
    );

    it('merges into targetId and returns the surviving tag with status 200', async () => {
      const sourceId = factory.uuid();
      const targetId = factory.uuid();
      harness.tagService.merge.mockResolvedValue({ id: targetId } as never);

      const response = await harness.client().post(`/tags/${sourceId}/merge`).send({ targetId });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ id: targetId });
      expect(harness.tagService.merge).toHaveBeenCalledWith(undefined, sourceId, { targetId });
    });
  });
});
