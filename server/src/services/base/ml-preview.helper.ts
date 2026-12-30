import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { AssetRepository } from 'src/repositories/asset.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { MediaRepository } from 'src/repositories/media.repository.js';
import { AssetType, ImageFormat } from 'src/enum.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { makeWorkDir, withPlainCopy } from 'src/utils/locked-read.js';
import { mimeTypes } from 'src/utils/mime-types.js';

export type MlPreviewDeps = {
  assetRepository: Pick<AssetRepository, 'getForOnDemandThumbnail'>;
  mediaRepository: Pick<MediaRepository, 'extract' | 'generateThumbnail' | 'renderRaw' | 'transcode'>;
  getConfig: (options: { withCache: boolean }) => Promise<SystemConfig>;
  logger: Pick<LoggingRepository, 'debug'>;
};

export type MlPreviewResult<T> = { status: 'ran'; value: T } | { status: 'no-preview' } | { status: 'unavailable' };

/**
 * FL-2033: runs an ML callback with a preview path. When a stored preview already exists, uses it directly.
 * Otherwise, if the asset belongs to an on-demand library, renders an ephemeral preview through the image
 * worker, runs the callback, and removes the temporary file immediately so disk usage stays minimal.
 */
export async function withMlPreview<T>(
  deps: MlPreviewDeps,
  assetId: string,
  storedPreviewPath: string | null | undefined,
  fn: (previewPath: string, ephemeral: boolean) => Promise<T>,
): Promise<MlPreviewResult<T>> {
  if (storedPreviewPath) {
    return { status: 'ran', value: await fn(storedPreviewPath, false) };
  }

  const onDemand = await deps.assetRepository.getForOnDemandThumbnail(assetId);
  if (!onDemand) {
    return { status: 'no-preview' };
  }

  if (onDemand.type !== AssetType.Image && onDemand.type !== AssetType.Video) {
    return { status: 'unavailable' };
  }

  const { image } = await deps.getConfig({ withCache: true });
  const options = {
    colorspace: image.colorspace,
    processInvalidImages: false,
    size: image.preview.size,
    format: image.preview.format,
    quality: image.preview.quality,
    progressive: false,
  };

  const workDir = await makeWorkDir('ml-preview', Boolean(onDemand.isLocked));
  const ext = image.preview.format === ImageFormat.Webp ? 'webp' : 'jpeg';
  const previewPath = join(workDir, `${randomUUID()}.${ext}`);

  try {
    try {
      await withPlainCopy(onDemand.originalPath, async (plainPath) => {
        const signal = executionSignal();
        if (onDemand.type === AssetType.Image) {
          if (mimeTypes.isRaw(plainPath)) {
            const extracted = await deps.mediaRepository.extract(plainPath);
            if (extracted) {
              await deps.mediaRepository.generateThumbnail(extracted.buffer, options, previewPath, signal);
              return;
            }
            const rendered = await deps.mediaRepository.renderRaw(plainPath, { signal, halfSize: true });
            await deps.mediaRepository.generateThumbnail(rendered.buffer, options, previewPath, signal);
            return;
          }
          await deps.mediaRepository.generateThumbnail(plainPath, options, previewPath, signal);
          return;
        }

        const framePath = join(workDir, `${randomUUID()}.jpg`);
        await deps.mediaRepository.transcode(plainPath, framePath, {
          inputOptions: [],
          outputOptions: ['-frames:v 1', '-q:v 2', '-f image2'],
          twoPass: false,
          progress: { percentInterval: 0, frameCount: 1 },
        });
        await deps.mediaRepository.generateThumbnail(framePath, options, previewPath, signal);
      });
    } catch (error) {
      if (executionSignal()?.aborted) {
        throw error;
      }
      deps.logger.debug(`Could not render ephemeral ML preview for on-demand asset ${assetId}: ${error}`);
      return { status: 'unavailable' };
    }

    return { status: 'ran', value: await fn(previewPath, true) };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
