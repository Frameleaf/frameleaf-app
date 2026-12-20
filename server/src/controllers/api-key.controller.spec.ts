import request from 'supertest';
import { ApiKeyController } from 'src/controllers/api-key.controller.js';
import { Permission } from 'src/enum.js';
import { ApiKeyService } from 'src/services/api-key.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(ApiKeyController.name, () => {
  let ctx: ControllerContext;
  const apiKeyService = mockBaseService(ApiKeyService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(ApiKeyController, [{ provide: ApiKeyService, useValue: apiKeyService }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    apiKeyService.resetAllMocks();
    ctx.reset();
  });

  describe('UUID path validation', () => {
    it.each([
      { method: 'get' as const, path: '/api-keys/bad-id', payload: undefined },
      {
        method: 'put' as const,
        path: '/api-keys/bad-id',
        payload: { name: 'renamed key', permissions: [Permission.All] },
      },
      { method: 'post' as const, path: '/api-keys/bad-id/rotate', payload: undefined },
      { method: 'delete' as const, path: '/api-keys/bad-id', payload: undefined },
    ])('rejects non-UUID id on $method $path', async ({ method, path, payload }) => {
      const req = client()[method](path);
      const res = payload ? await req.send(payload) : await req;

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });

  describe('PUT /api-keys/:id', () => {
    it('accepts partial updates containing only the key name', async () => {
      const res = await client().put(`/api-keys/${factory.uuid()}`).send({ name: 'renamed key' });

      expect(res.status).toBe(200);
    });
  });
});
