import request from 'supertest';
import { MemoryController } from 'src/controllers/memory.controller.js';
import { MemoryService } from 'src/services/memory.service.js';
import { errorDto } from 'test/medium/responses.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(MemoryController.name, () => {
  let ctx: ControllerContext;
  const memoryService = mockBaseService(MemoryService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(MemoryController, [{ provide: MemoryService, useValue: memoryService }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    memoryService.resetAllMocks();
    ctx.reset();
  });

  describe('GET /memories', () => {
    it('delegates search requests without requiring query filters', async () => {
      await client().get('/memories').query({});

      expect(memoryService.search).toHaveBeenCalled();
    });
  });

  describe('POST /memories', () => {
    it('rejects on_this_day memory data missing a year', async () => {
      const res = await client()
        .post('/memories')
        .send({
          type: 'on_this_day',
          data: {},
          memoryAt: new Date(2021).toISOString(),
        });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Validation failed',
        displayError: errorDto.validationError().displayError,
        errors: [
          expect.objectContaining({
            path: ['data'],
            message: 'Invalid input',
            errors: expect.arrayContaining([
              [
                expect.objectContaining({
                  path: ['year'],
                  message: 'Invalid input: expected number, received undefined',
                }),
              ],
            ]),
          }),
        ],
      });
    });

    it('accepts optional showAt and hideAt schedule bounds', async () => {
      const res = await client()
        .post('/memories')
        .send({
          type: 'on_this_day',
          data: { year: 2020 },
          memoryAt: new Date(2021).toISOString(),
          showAt: new Date(2022).toISOString(),
          hideAt: new Date(2023).toISOString(),
        });

      expect(res.status).toBe(201);
    });
  });

  describe('GET and PUT /memories/:id', () => {
    it('rejects non-UUID id on GET /memories/:id', async () => {
      const res = await client().get('/memories/invalid');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it('rejects non-UUID id on PUT /memories/:id', async () => {
      const res = await client().put('/memories/invalid').send({ isSaved: true });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
      expect(memoryService.update).not.toHaveBeenCalled();
    });

    it('rejects an empty update payload with no editable fields', async () => {
      const res = await client().put(`/memories/${factory.uuid()}`).send({});

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        errorDto.validationError([
          {
            path: [],
            message:
              'At least one of the following fields is required: isSaved, seenAt, memoryAt, isHidden, title, assetOrder',
          },
        ]),
      );
    });

    it.each([
      { label: 'whitespace-only title', payload: { title: ' '.repeat(3) } },
      { label: 'non-UUID assetOrder entry', payload: { assetOrder: ['nope'] } },
    ])('rejects curation update with $label', async ({ payload }) => {
      const res = await client().put(`/memories/${factory.uuid()}`).send(payload);

      expect(res.status).toBe(400);
    });
  });

  describe('memory asset membership routes', () => {
    it.each([
      { method: 'put' as const, path: '/memories/invalid/assets', payload: { ids: [] } },
      { method: 'delete' as const, path: '/memories/invalid/assets', payload: undefined },
    ])('rejects non-UUID memory id on $method $path', async ({ method, path, payload }) => {
      const req = client()[method](path);
      const res = payload ? await req.send(payload) : await req;

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });

    it.each(['put', 'delete'] as const)('rejects non-UUID asset id on %s /memories/:id/assets', async (method) => {
      const res = await client()
        [method](`/memories/${factory.uuid()}/assets`)
        .send({ ids: ['invalid'] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(errorDto.validationError([{ path: ['ids', 0], message: 'Invalid UUID' }]));
    });
  });

  describe('POST /memories/show-less', () => {
    it.each([
      { label: 'unsupported suppression kind', payload: { kind: 'album', value: 'x' } },
      { label: 'empty suppression value', payload: { kind: 'date', value: '' } },
    ])('rejects show-less payload with $label', async ({ payload }) => {
      const res = await client().post('/memories/show-less').send(payload);

      expect(res.status).toBe(400);
    });
  });
});
