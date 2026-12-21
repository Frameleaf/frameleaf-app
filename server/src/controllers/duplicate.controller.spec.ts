import request from 'supertest';
import { DuplicateController } from 'src/controllers/duplicate.controller.js';
import { DuplicateService } from 'src/services/duplicate.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(DuplicateController.name, () => {
  let ctx: ControllerContext;
  const duplicateService = mockBaseService(DuplicateService);

  const client = () => request(ctx.getHttpServer());

  beforeAll(async () => {
    ctx = await controllerSetup(DuplicateController, [{ provide: DuplicateService, useValue: duplicateService }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    duplicateService.resetAllMocks();
    ctx.reset();
  });

  describe('DELETE /duplicates/:id', () => {
    it('rejects a non-UUID duplicate group id', async () => {
      const res = await client().delete('/duplicates/bad-id');

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });
});
