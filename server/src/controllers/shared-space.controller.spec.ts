import request from 'supertest';
import { SharedSpaceController } from 'src/controllers/shared-space.controller.js';
import { SharedSpaceService } from 'src/services/shared-space.service.js';
import { newUuid } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(SharedSpaceController.name, () => {
  let ctx: ControllerContext;
  const service = mockBaseService(SharedSpaceService);

  beforeAll(async () => {
    ctx = await controllerSetup(SharedSpaceController, [{ provide: SharedSpaceService, useValue: service }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    service.resetAllMocks();
    ctx.reset();
  });

  describe('PUT /shared-spaces/:id/albums/:albumId', () => {
    // apps from before FL-2070 send no body
    it.each([
      ['no body', undefined, undefined],
      ['an empty body', {}, undefined],
      ['a choice', { includeSubAlbums: true }, true],
    ])('accepts %s', async (_, body, includeSubAlbums) => {
      const [id, albumId] = [newUuid(), newUuid()];
      const { status } = await request(ctx.getHttpServer())
        .put(`/shared-spaces/${id}/albums/${albumId}`)
        .set('Authorization', 'Bearer token')
        .send(body);

      expect(status).toBe(200);
      const [, space, album, dto] = service.linkAlbum.mock.calls[0];
      expect([space, album, dto?.includeSubAlbums]).toEqual([id, albumId, includeSubAlbums]);
    });
  });
});
