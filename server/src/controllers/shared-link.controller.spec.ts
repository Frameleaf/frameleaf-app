import { NotFoundException } from '@nestjs/common';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { SharedLinkController } from 'src/controllers/shared-link.controller.js';
import { CacheControl, Permission, SharedLinkType } from 'src/enum.js';
import { SharedLinkService } from 'src/services/shared-link.service.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { errorDto } from 'test/medium/responses.js';
import { factory, newUuid } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

function createSharedLinkHarness() {
  const sharedLinkService = mockBaseService(SharedLinkService);
  let context: ControllerContext;

  const init = async () => {
    context = await controllerSetup(SharedLinkController, [
      { provide: SharedLinkService, useValue: sharedLinkService },
    ]);
  };

  const dispose = () => context.close();
  const reset = () => {
    sharedLinkService.resetAllMocks();
    context.reset();
  };
  const client = () => request(context.getHttpServer());
  const authenticate = () => context.authenticate;

  return { authenticate, client, dispose, init, reset, sharedLinkService };
}

describe('SharedLinkController', () => {
  const harness = createSharedLinkHarness();

  beforeAll(async () => {
    await harness.init();
    return () => harness.dispose();
  });

  beforeEach(() => {
    harness.reset();
  });

  describe('GET /shared-links/me', () => {
    it('configures shared-link authentication metadata without password requirement', async () => {
      await harness.client().get('/shared-links/me');

      expect(harness.authenticate()).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ sharedLinkRoute: true, sharedLinkPassword: false }),
        }),
      );
    });
  });

  describe('direct image routes', () => {
    it('forwards slug without file extension and avoids public cache header on 404', async () => {
      harness.sharedLinkService.getDirectImage.mockRejectedValue(new NotFoundException('Image not found'));

      const response = await harness.client().get('/shared-links/direct/s/summer.trip.jpg?size=fullsize');

      expect(response.status).toBe(404);
      expect(harness.sharedLinkService.getDirectImage).toHaveBeenCalledWith(
        { slug: 'summer.trip' },
        { size: 'fullsize' },
        null,
        { acceptsJxl: false },
      );
      expect(response.headers['cache-control']).not.toBe('public, max-age=3600');
    });

    it('serves direct key images inline with public one-hour cache and cross-origin embedding headers', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'direct-image-'));
      try {
        const imagePath = join(tempDir, 'preview.jpg');
        await writeFile(imagePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

        const key = 'k'.repeat(67);
        harness.sharedLinkService.getDirectImage.mockResolvedValue(
          new FileDownloadResponse({
            path: imagePath,
            fileName: 'photo.jpg',
            contentType: 'image/jpeg',
            cacheControl: CacheControl.None,
            viewerId: null,
          }),
        );

        const response = await harness.client().get(`/shared-links/direct/key/${key}.jpg`);

        expect(response.status).toBe(200);
        expect(response.headers['cache-control']).toBe('public, max-age=3600');
        expect(response.headers['cross-origin-resource-policy']).toBe('cross-origin');
        expect(response.headers['content-disposition']).toMatch(/^inline;/);
        expect(harness.sharedLinkService.getDirectImage).toHaveBeenCalledWith({ key }, {}, null, { acceptsJxl: false });
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('returns 404 when neither /s/ nor /key/ discriminator segment is provided', async () => {
      const response = await harness.client().get('/shared-links/direct/summer.jpg');

      expect(response.status).toBe(404);
      expect(harness.sharedLinkService.getDirectImage).not.toHaveBeenCalled();
    });

    it('rejects unsupported direct image size query values', async () => {
      const response = await harness.client().get('/shared-links/direct/s/summer.jpg?size=original');

      expect(response.status).toBe(400);
      expect(harness.sharedLinkService.getDirectImage).not.toHaveBeenCalled();
    });
  });

  describe('POST /shared-links/login', () => {
    it('allows password-protected links to submit password challenge without prior unlock', async () => {
      harness.sharedLinkService.login.mockResolvedValue({ sharedLink: {} as never, token: 'unlocked-token' });

      const response = await harness.client().post('/shared-links/login').send({ password: 'secret' });

      expect(response.status).toBe(201);
      expect(harness.authenticate()).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ sharedLinkRoute: true, sharedLinkPassword: false }),
        }),
      );
    });
  });

  describe('POST /shared-links', () => {
    it('rejects requests without a body', async () => {
      const response = await harness.client().post('/shared-links').set('Authorization', 'Bearer token');

      expect(response.status).toBe(400);
      expect(response.body).toEqual(
        errorDto.validationError([{ path: [], message: 'Invalid input: expected object, received undefined' }]),
      );
    });

    it('accepts null expiresAt for individual shared links', async () => {
      await harness
        .client()
        .post('/shared-links')
        .send({ expiresAt: null, type: SharedLinkType.Individual, assetIds: [newUuid()] });

      expect(harness.sharedLinkService.create).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ expiresAt: null }),
      );
    });

    it.each([
      {
        label: 'Album share without albumId',
        payload: () => ({ type: SharedLinkType.Album }),
        message: 'albumId is required for type ALBUM',
      },
      {
        label: 'Individual share supplying albumId',
        payload: () => ({ type: SharedLinkType.Individual, assetIds: [newUuid()], albumId: newUuid() }),
        message: 'albumId can only be used with type ALBUM',
      },
      {
        label: 'Album share supplying non-empty assetIds',
        payload: () => ({ type: SharedLinkType.Album, assetIds: [newUuid()], albumId: newUuid() }),
        message: 'assetIds can only be used with type INDIVIDUAL',
      },
    ])('rejects $label', async ({ payload, message }) => {
      const response = await harness.client().post('/shared-links').send(payload());

      expect(response.status).toBe(400);
      expect(response.body).toEqual(errorDto.validationError([{ path: [], message }]));
      expect(harness.sharedLinkService.create).not.toHaveBeenCalled();
    });

    it('accepts an empty assetIds list on Album shared links', async () => {
      const albumId = newUuid();

      await harness.client().post('/shared-links').send({ type: SharedLinkType.Album, albumId, assetIds: [] });

      expect(harness.sharedLinkService.create).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ type: SharedLinkType.Album, albumId }),
      );
    });
  });

  describe('DELETE /shared-links/:id/assets', () => {
    it('enforces SharedLinkUpdate permission outside shared-link route mode', async () => {
      await harness.client().delete(`/shared-links/${factory.uuid()}/assets`).send({ assetIds: [] });

      expect(harness.authenticate()).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ permission: Permission.SharedLinkUpdate, sharedLinkRoute: false }),
        }),
      );
    });
  });
});
