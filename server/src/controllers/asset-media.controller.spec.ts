import { BadRequestException } from '@nestjs/common';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { AssetMediaController } from 'src/controllers/asset-media.controller.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AssetMetadataKey, CacheControl, Permission } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AssetMediaService, ThumbnailPendingResponse } from 'src/services/asset-media.service.js';
import { AssetRestorationService } from 'src/services/asset-restoration.service.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

const buildUploadFields = (overrides: Record<string, string | undefined> = {}): Record<string, string> => {
  const fields: Record<string, string | undefined> = {
    fileCreatedAt: new Date().toISOString(),
    fileModifiedAt: new Date().toISOString(),
    isFavorite: 'false',
    ...overrides,
  };

  return Object.fromEntries(
    Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
};

const withTempFile = async <T>(
  prefix: string,
  fileName: string,
  contents: Buffer,
  run: (filePath: string) => Promise<T>,
): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    const filePath = join(dir, fileName);
    await writeFile(filePath, contents);
    return await run(filePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe(AssetMediaController.name, () => {
  let ctx: ControllerContext;
  const sampleBytes = Buffer.from('123');
  const sampleName = 'example.png';
  const mediaService = mockBaseService(AssetMediaService);
  const restorationService = { getPlaybackChoice: vi.fn().mockResolvedValue({ file: null, revalidate: false }) };

  const client = () => request(ctx.getHttpServer());

  const uploadWithFields = (fields: Record<string, string>) =>
    client().post('/assets').attach('assetData', sampleBytes, sampleName).field(fields);

  beforeAll(async () => {
    ctx = await controllerSetup(AssetMediaController, [
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
      { provide: AssetMediaService, useValue: mediaService },
      { provide: AssetRestorationService, useValue: restorationService },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    mediaService.resetAllMocks();
    mediaService.uploadAsset.mockResolvedValue({ status: AssetMediaStatus.DUPLICATE, id: factory.uuid() });
    restorationService.getPlaybackChoice.mockReset().mockResolvedValue({ file: null, revalidate: false });
    ctx.reset();
  });

  describe('POST /assets', () => {
    it('parses serialized metadata JSON and forwards it to uploadAsset', async () => {
      const mobileMeta = { key: AssetMetadataKey.MobileApp, value: { iCloudId: '123' } };

      const res = await uploadWithFields(buildUploadFields({ metadata: JSON.stringify([mobileMeta]) }));

      expect(res.status).toBe(200);
      expect(mediaService.uploadAsset).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ metadata: [mobileMeta] }),
        expect.objectContaining({ originalName: sampleName }),
        undefined,
      );
    });

    it('accepts non-UTC ISO 8601 offset timestamps', async () => {
      const offsetTimestamp = '2026-05-28T19:51:20.555+02:00';

      const res = await uploadWithFields(buildUploadFields({ fileCreatedAt: offsetTimestamp }));

      expect(res.status).toBe(200);
      expect(mediaService.uploadAsset).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({ fileCreatedAt: new Date(offsetTimestamp) }),
        expect.objectContaining({ originalName: sampleName }),
        undefined,
      );
    });

    it.each([
      {
        label: 'malformed metadata JSON',
        fields: buildUploadFields({ metadata: 'not-valid-json' }),
        expected: [{ path: ['metadata'], message: 'Invalid input: expected JSON string, received string' }],
      },
      {
        label: 'a reserved metadata key',
        fields: buildUploadFields({ metadata: JSON.stringify([{ key: 'frameleaf.boards-library', value: {} }]) }),
        expected: [{ path: ['metadata', 0, 'key'], message: 'Metadata key is reserved' }],
      },
      {
        label: 'missing fileCreatedAt',
        fields: buildUploadFields({ fileCreatedAt: undefined }),
        expected: [
          { path: ['fileCreatedAt'], message: 'Invalid input: expected ISO 8601 datetime string, received undefined' },
        ],
      },
      {
        label: 'missing fileModifiedAt',
        fields: buildUploadFields({ fileModifiedAt: undefined }),
        expected: [
          { path: ['fileModifiedAt'], message: 'Invalid input: expected ISO 8601 datetime string, received undefined' },
        ],
      },
      {
        label: 'timezone-less fileCreatedAt',
        fields: buildUploadFields({ fileCreatedAt: '2026-05-28T19:51:20.555706' }),
        expected: [
          { path: ['fileCreatedAt'], message: 'Invalid input: expected ISO 8601 datetime string, received string' },
        ],
      },
      {
        label: 'non-boolean isFavorite',
        fields: buildUploadFields({ isFavorite: 'not-a-boolean' }),
        expected: [{ path: ['isFavorite'], message: 'Invalid option: expected one of "true"|"false"' }],
      },
      {
        label: 'unknown visibility enum',
        fields: buildUploadFields({ visibility: 'not-an-option' }),
        expected: [{ path: ['visibility'], message: expect.stringContaining('Invalid option: expected one of') }],
      },
    ])('rejects upload payload with $label', async ({ fields, expected }) => {
      const res = await uploadWithFields(fields);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError(expected));
    });
  });

  describe('GET /assets/:id/original', () => {
    it('masks inaccessible original errors as 404 at the response boundary', async () => {
      mediaService.downloadOriginal.mockRejectedValue(new BadRequestException('Not found or no asset.read access'));

      const res = await client().get(`/assets/${factory.uuid()}/original`);

      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Not Found');
      expect(mediaService.downloadOriginal).toHaveBeenCalledWith(
        undefined,
        expect.any(String),
        { edited: false },
        expect.any(AbortSignal),
        expect.objectContaining({ sessionToken: undefined }),
      );
    });
  });

  describe('GET /assets/:id/edit-versions/:versionId/download', () => {
    it('enforces AssetDownload permission with sharedLinkRoute disabled', async () => {
      await client().get(`/assets/${factory.uuid()}/edit-versions/${factory.uuid()}/download`);

      expect(ctx.authenticate).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ permission: Permission.AssetDownload, sharedLinkRoute: false }),
        }),
      );
    });

    it('rejects a non-UUID versionId', async () => {
      const res = await client().get(`/assets/${factory.uuid()}/edit-versions/not-a-uuid/download`);

      expect(res.status).toBe(400);
      expect(res.body).toEqual(factory.responses.validationError([{ path: ['versionId'], message: 'Invalid UUID' }]));
      expect(mediaService.downloadVideoEditVersion).not.toHaveBeenCalled();
    });
  });

  describe('GET /assets/:id/thumbnail', () => {
    it('redirects when size=original is requested', async () => {
      const res = await client().get(`/assets/${factory.uuid()}/thumbnail`).query({ size: 'original' });

      expect(res.status).toBe(302);
    });

    it.each(['preview', 'fullsize'] as const)(
      'serves SDR restoration normally but rejects explicit HDR requests for %s',
      async (size) => {
        const bytes = Buffer.from('authored SDR restoration fixture');
        await withTempFile('frameleaf-restoration-hdr-', 'restored.jpg', bytes, async (filePath) => {
          restorationService.getPlaybackChoice.mockResolvedValue({
            file: new FileDownloadResponse({
              path: filePath,
              contentType: 'image/jpeg',
              cacheControl: CacheControl.PrivateWithoutCache,
            }),
            revalidate: true,
          });
          const assetId = factory.uuid();

          for (const dynamicRange of ['auto', 'sdr', undefined] as const) {
            const query = dynamicRange ? { size, dynamicRange } : { size };
            const okRes = await client().get(`/assets/${assetId}/thumbnail`).query(query);
            expect(okRes.status).toBe(200);
            expect(okRes.body).toEqual(bytes);
          }

          const hdrRes = await client().get(`/assets/${assetId}/thumbnail`).query({ size, dynamicRange: 'hdr' });
          expect(hdrRes.status).toBe(404);
          expect(hdrRes.body.message).toBe('The selected restored photo has no HDR rendition');
          expect(mediaService.viewThumbnail).not.toHaveBeenCalled();
        });
      },
    );

    it.each([
      { targetSize: 'original', expectedFragment: 'original?' },
      { targetSize: 'preview', expectedFragment: 'thumbnail?size=preview' },
    ] as const)(
      'issues a relative 302 redirect when fullsize resolves to $targetSize',
      async ({ targetSize, expectedFragment }) => {
        mediaService.viewThumbnail.mockResolvedValue({ targetSize } as never);

        const res = await client().get(`/assets/${factory.uuid()}/thumbnail`).query({ size: 'fullsize' });

        expect(res.status).toBe(302);
        expect(res.headers.location).toContain(expectedFragment);
        expect(res.headers.location).toMatch(/^(original|thumbnail)\?/);
      },
    );

    it('streams a fullsize file directly with its image content type', async () => {
      await withTempFile('frameleaf-fullsize-type-', 'fullsize.webp', Buffer.from('fullsize fixture'), async (path) => {
        mediaService.viewThumbnail.mockResolvedValue(
          new FileDownloadResponse({ path, contentType: 'image/webp', cacheControl: CacheControl.PrivateWithCache }),
        );

        const res = await client().get(`/assets/${factory.uuid()}/thumbnail`).query({ size: 'fullsize' });

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/^image\/webp/);
      });
    });

    it('skips restoration lookup for faceSource preview requests', async () => {
      const assetId = factory.uuid();
      mediaService.viewThumbnail.mockResolvedValue({ targetSize: 'original' });
      restorationService.getPlaybackChoice.mockClear();
      restorationService.getPlaybackChoice.mockResolvedValueOnce({
        file: { path: '/restored.jpg' },
        revalidate: false,
      });

      const res = await client()
        .get(`/assets/${assetId}/thumbnail`)
        .query({ size: 'preview', edited: 'false', faceSource: 'true' });

      expect(res.status).toBe(302);
      expect(mediaService.viewThumbnail).toHaveBeenCalledWith(
        undefined,
        assetId,
        expect.objectContaining({ size: 'preview', edited: true, faceSource: true }),
        null,
        { acceptsJxl: false },
      );
      expect(restorationService.getPlaybackChoice).not.toHaveBeenCalled();
    });

    it('streams the original inline for Authorization-authenticated fullsize requests', async () => {
      const bytes = Buffer.from('original jpeg bytes');
      await withTempFile('frameleaf-bearer-original-', 'photo.jpg', bytes, async (path) => {
        const assetId = factory.uuid();
        mediaService.viewThumbnail.mockResolvedValue({ targetSize: 'original' });
        mediaService.downloadOriginal.mockResolvedValue(
          new FileDownloadResponse({ path, contentType: 'image/jpeg', cacheControl: CacheControl.PrivateWithCache }),
        );

        const res = await client()
          .get(`/assets/${assetId}/thumbnail`)
          .query({ size: 'fullsize', edited: 'true', dynamicRange: 'auto' })
          .set('Authorization', 'Bearer session-token');

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/^image\/jpeg/);
        expect(res.body).toEqual(bytes);
        expect(mediaService.downloadOriginal).toHaveBeenCalledWith(
          undefined,
          assetId,
          { edited: true },
          expect.any(AbortSignal),
        );
      });
    });

    it('returns an uncached 202 3x7 PNG placeholder to browser callers while thumbnail generation is pending', async () => {
      mediaService.viewThumbnail.mockResolvedValue(new ThumbnailPendingResponse());

      const res = await client().get(`/assets/${factory.uuid()}/thumbnail`);

      expect(res.status).toBe(202);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['retry-after']).toBeDefined();
      const pngBuffer = res.body as Buffer;
      expect([pngBuffer.readUInt32BE(16), pngBuffer.readUInt32BE(20)]).toEqual([3, 7]);
    });

    it.each(['thumbnail', 'fullsize'] as const)(
      'returns uncached 404 to Authorization-authenticated callers while %s is pending',
      async (size) => {
        if (size === 'fullsize') {
          mediaService.viewThumbnail.mockResolvedValueOnce({ targetSize: 'preview' } as never);
        }
        mediaService.viewThumbnail.mockResolvedValue(new ThumbnailPendingResponse());

        const res = await client()
          .get(`/assets/${factory.uuid()}/thumbnail`)
          .query({ size })
          .set('Authorization', 'Bearer token');

        expect(res.status).toBe(404);
        expect(res.headers['cache-control']).toBe('no-store');
      },
    );

    it('returns 403 for inline original fallback when scoped API key lacks AssetDownload', async () => {
      const assetId = factory.uuid();
      ctx.authenticate.mockResolvedValueOnce({
        user: { id: factory.uuid() },
        apiKey: { permissions: [Permission.AssetView] },
      });
      mediaService.viewThumbnail.mockResolvedValue({ targetSize: 'original' });

      const res = await client()
        .get(`/assets/${assetId}/thumbnail`)
        .query({ size: 'fullsize' })
        .set('Authorization', 'Bearer scoped-token');

      expect(res.status).toBe(403);
      expect(mediaService.downloadOriginal).not.toHaveBeenCalled();
    });

    it('streams preview inline for Authorization-authenticated fullsize downgrades', async () => {
      const bytes = Buffer.from('preview webp bytes');
      await withTempFile('frameleaf-bearer-preview-', 'preview.webp', bytes, async (path) => {
        const assetId = factory.uuid();
        mediaService.viewThumbnail.mockResolvedValueOnce({ targetSize: 'preview' } as never).mockResolvedValueOnce(
          new FileDownloadResponse({
            path,
            contentType: 'image/webp',
            cacheControl: CacheControl.PrivateWithCache,
          }),
        );

        const res = await client()
          .get(`/assets/${assetId}/thumbnail`)
          .query({ size: 'fullsize', edited: 'true', dynamicRange: 'auto' })
          .set('Authorization', 'Bearer session-token');

        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/^image\/webp/);
        expect(res.body).toEqual(bytes);
        expect(mediaService.viewThumbnail).toHaveBeenNthCalledWith(
          2,
          undefined,
          assetId,
          expect.objectContaining({ size: 'preview', edited: true, dynamicRange: 'auto' }),
          null,
          { acceptsJxl: false },
        );
      });
    });
  });
});
