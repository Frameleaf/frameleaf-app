import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { VideoStreamController } from 'src/controllers/video-stream.controller.js';
import { CacheControl, RequestHeader } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { HlsService } from 'src/services/hls.service.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, automock, controllerSetup, mockBaseService } from 'test/utils.js';

describe(VideoStreamController.name, () => {
  let ctx: ControllerContext;
  const service = mockBaseService(HlsService);
  const assetId = factory.uuid();
  const sessionId = 'f0c8a5d2-4d2c-4a5e-9b1f-3d6a7c8e9f01';
  const base = `/assets/${assetId}/video/stream/${sessionId}/1`;

  beforeAll(async () => {
    ctx = await controllerSetup(VideoStreamController, [
      { provide: LoggingRepository, useValue: automock(LoggingRepository, { strict: false }) },
      { provide: HlsService, useValue: service },
    ]);
    return () => ctx.close();
  });

  beforeEach(() => {
    service.resetAllMocks();
    ctx.reset();
  });

  describe('GET /assets/:id/video/stream/:sessionId/:variantIndex/playlist.m3u8', () => {
    it('should return the media playlist when no hint header is sent', async () => {
      service.getMediaPlaylist.mockResolvedValue('#EXTM3U\n');

      const { status, text } = await request(ctx.getHttpServer()).get(`${base}/playlist.m3u8`);

      expect(status).toBe(200);
      expect(text).toBe('#EXTM3U\n');
      expect(service.getMediaPlaylist).toHaveBeenCalledWith(undefined, assetId, sessionId, 1, undefined);
    });

    it('should pass the parsed position hint to the service', async () => {
      service.getMediaPlaylist.mockResolvedValue('#EXTM3U\n');

      const { status } = await request(ctx.getHttpServer())
        .get(`${base}/playlist.m3u8`)
        .set(RequestHeader.HlsPosition, '12.5');

      expect(status).toBe(200);
      expect(service.getMediaPlaylist).toHaveBeenCalledWith(undefined, assetId, sessionId, 1, 12.5);
    });

    it('should reject an invalid position hint', async () => {
      const { status } = await request(ctx.getHttpServer())
        .get(`${base}/playlist.m3u8`)
        .set(RequestHeader.HlsPosition, '-1');

      expect(status).toBe(400);
      expect(service.getMediaPlaylist).not.toHaveBeenCalled();
    });
  });

  describe('GET /assets/:id/video/stream/:sessionId/:variantIndex/:filename', () => {
    it('should stream the segment and pass the parsed init segment hint to the service', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'frameleaf-hls-segment-'));
      try {
        const path = join(dir, 'seg_3.m4s');
        await writeFile(path, 'segment');
        service.getSegment.mockResolvedValue(
          new FileDownloadResponse({ path, contentType: 'video/mp4', cacheControl: CacheControl.PrivateWithCache }),
        );

        const { status } = await request(ctx.getHttpServer())
          .get(`${base}/seg_3.m4s`)
          .set(RequestHeader.HlsInitSegment, '3');

        expect(status).toBe(200);
        expect(service.getSegment).toHaveBeenCalledWith(undefined, assetId, sessionId, 1, 'seg_3.m4s', 3);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('should reject an invalid init segment hint', async () => {
      const { status } = await request(ctx.getHttpServer())
        .get(`${base}/seg_3.m4s`)
        .set(RequestHeader.HlsInitSegment, 'abc');

      expect(status).toBe(400);
      expect(service.getSegment).not.toHaveBeenCalled();
    });
  });
});
