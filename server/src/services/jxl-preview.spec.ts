import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetMediaSize } from 'src/dtos/asset-media.dto.js';
import { AssetFileType, ImageFormat, JobName, SystemMetadataKey } from 'src/enum.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { MediaService } from 'src/services/media.service.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import * as jxlVariant from 'src/utils/jxl-variant.js';
import { JXL_MIME_TYPE, JXL_VARIANT_FORMAT } from 'src/utils/jxl-variant.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe('JPEG XL preview negotiation and lifecycle (FL-1031)', () => {
  describe('AssetMediaService.viewThumbnail JXL negotiation', () => {
    let sut: AssetMediaService;
    let mocks: ServiceMocks;

    beforeEach(() => {
      ({ sut, mocks } = newTestService(AssetMediaService));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.asset.getForThumbnail.mockResolvedValue({
        ownerId: authStub.user1.user.id,
        isEdited: false,
        originalPath: '/library/original.jpg',
        originalFileName: 'photo.jpg',
        thumbhash: null,
        renditionIdentity: null,
        imageEncoding: { dynamicRange: 'sdr', reconstructionAvailable: false },
        libraryThumbnailMode: null,
        path: '/library/thumbs/asset-1_preview.jpeg',
      } as never);
      mocks.storage.checkFileExists.mockResolvedValue(true);
    });

    it('serves the JXL variant with Vary: Accept when client accepts image/jxl and setting is enabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        image: { preview: { jxlVariant: true } },
      } as never);
      mocks.assetFile.getVariantByAssetFilePath.mockResolvedValue({
        path: '/library/thumbs/asset-1_preview.jpeg.jxl',
        size: 12_345,
      });

      const result = await sut.viewThumbnail(authStub.user1, 'asset-1', { size: AssetMediaSize.PREVIEW }, null, {
        acceptsJxl: true,
      });

      expect(result).toBeInstanceOf(FileDownloadResponse);
      const download = result as FileDownloadResponse;
      expect(download.path).toBe('/library/thumbs/asset-1_preview.jpeg.jxl');
      expect(download.contentType).toBe(JXL_MIME_TYPE);
      expect(download.vary).toBe('Accept');
    });

    it('serves JPEG/WebP with Vary: Accept when client does not accept image/jxl', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        image: { preview: { jxlVariant: true } },
      } as never);

      const result = await sut.viewThumbnail(authStub.user1, 'asset-1', { size: AssetMediaSize.PREVIEW }, null, {
        acceptsJxl: false,
      });

      expect(result).toBeInstanceOf(FileDownloadResponse);
      const download = result as FileDownloadResponse;
      expect(download.path).toBe('/library/thumbs/asset-1_preview.jpeg');
      expect(download.contentType).toBe('image/jpeg');
      expect(download.vary).toBe('Accept');
      expect(mocks.assetFile.getVariantByAssetFilePath).not.toHaveBeenCalled();
    });

    it('serves JPEG/WebP immediately when the JXL setting is turned off even if a variant exists', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        image: { preview: { jxlVariant: false } },
      } as never);
      mocks.assetFile.getVariantByAssetFilePath.mockResolvedValue({
        path: '/library/thumbs/asset-1_preview.jpeg.jxl',
        size: 12_345,
      });

      const result = await sut.viewThumbnail(authStub.user1, 'asset-1', { size: AssetMediaSize.PREVIEW }, null, {
        acceptsJxl: true,
      });

      expect(result).toBeInstanceOf(FileDownloadResponse);
      const download = result as FileDownloadResponse;
      expect(download.path).toBe('/library/thumbs/asset-1_preview.jpeg');
      expect(download.contentType).toBe('image/jpeg');
      expect(download.vary).toBe('Accept');
      expect(mocks.assetFile.getVariantByAssetFilePath).not.toHaveBeenCalled();
    });

    it('applies the same JXL negotiation and Vary: Accept for shared links and partner views', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        image: { thumbnail: { jxlVariant: true } },
      } as never);
      mocks.assetFile.getVariantByAssetFilePath.mockResolvedValue({
        path: '/library/thumbs/asset-1_preview.jpeg.jxl',
        size: 8000,
      });

      const sharedResult = await sut.viewThumbnail(
        authStub.adminSharedLink,
        'asset-1',
        { size: AssetMediaSize.THUMBNAIL },
        null,
        { acceptsJxl: true },
      );
      expect(sharedResult).toBeInstanceOf(FileDownloadResponse);
      expect((sharedResult as FileDownloadResponse).contentType).toBe(JXL_MIME_TYPE);
      expect((sharedResult as FileDownloadResponse).vary).toBe('Accept');

      const partnerResult = await sut.viewThumbnail(
        authStub.admin,
        'asset-1',
        { size: AssetMediaSize.THUMBNAIL },
        null,
        { acceptsJxl: true },
      );
      expect(partnerResult).toBeInstanceOf(FileDownloadResponse);
      expect((partnerResult as FileDownloadResponse).contentType).toBe(JXL_MIME_TYPE);
      expect((partnerResult as FileDownloadResponse).vary).toBe('Accept');
    });
  });

  describe('MediaService.handleNightlyJxlVariants', () => {
    let sut: MediaService;
    let mocks: ServiceMocks;
    const dirs: string[] = [];

    beforeEach(() => {
      ({ sut, mocks } = newTestService(MediaService));
    });

    afterEach(async () => {
      for (const dir of dirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
      }
      vi.restoreAllMocks();
    });

    it('deletes variants and queues file removal when jxlVariant settings are turned off', async () => {
      mocks.systemMetadata.get.mockResolvedValue(undefined as never);
      mocks.assetFile.deleteDisabledVariants.mockResolvedValueOnce([
        '/library/thumbs/a_preview.jpeg.jxl',
        '/library/thumbs/a_thumbnail.webp.jxl',
      ]);

      await sut.handleNightlyJxlVariants();

      expect(mocks.assetFile.deleteDisabledVariants).toHaveBeenCalledWith(
        [AssetFileType.Preview, AssetFileType.Thumbnail],
        JXL_VARIANT_FORMAT,
        1000,
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: {
          files: ['/library/thumbs/a_preview.jpeg.jxl', '/library/thumbs/a_thumbnail.webp.jxl'],
        },
      });
    });

    it('backfills missing JXL variants when enabled and quiet hours allow work', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'frameleaf-jxl-backfill-'));
      dirs.push(dir);
      const previewPath = join(dir, 'asset-1_preview.jpeg');

      const width = 256;
      const height = 256;
      const pixels = Buffer.alloc(width * height * 3);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const offset = (y * width + x) * 3;
          pixels[offset] = x;
          pixels[offset + 1] = y;
          pixels[offset + 2] = (x + y) >> 1;
        }
      }
      await sharp(pixels, { raw: { width, height, channels: 3 } })
        .jpeg({ quality: 92 })
        .toFile(previewPath);

      mocks.systemMetadata.get.mockImplementation((key) => {
        if (key === SystemMetadataKey.SystemConfig) {
          return Promise.resolve({
            image: { preview: { jxlVariant: true, format: ImageFormat.Jpeg, quality: 80 } },
            nightlyTasks: { quietHours: false },
          } as never);
        }
        return Promise.resolve(undefined as never);
      });
      mocks.assetFile.deleteDisabledVariants.mockResolvedValue([]);
      mocks.assetFile.getAssetFilesMissingVariant.mockResolvedValue([
        { id: 'af-1', type: AssetFileType.Preview, path: previewPath },
      ]);
      mocks.assetFile.upsertVariant.mockResolvedValue(undefined);

      const encodeSpy = vi.spyOn(jxlVariant, 'encodeJxlVariant').mockResolvedValue({
        path: `${previewPath}.jxl`,
        size: 512,
        sourceSize: 2048,
      });
      try {
        await sut.handleNightlyJxlVariants();
      } finally {
        encodeSpy.mockRestore();
      }

      expect(mocks.assetFile.upsertVariant).toHaveBeenCalledWith(
        expect.objectContaining({
          assetFileId: 'af-1',
          format: JXL_VARIANT_FORMAT,
          path: `${previewPath}.jxl`,
        }),
      );
    });
  });
});
