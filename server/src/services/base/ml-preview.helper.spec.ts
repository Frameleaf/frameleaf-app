import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { MlPreviewDeps } from 'src/services/base/ml-preview.helper.js';
import { defaults } from 'src/config.js';
import { AssetType, ImageFormat, RawExtractedFormat } from 'src/enum.js';
import { withMlPreview } from 'src/services/base/ml-preview.helper.js';

function makeDeps() {
  const deps: MlPreviewDeps = {
    assetRepository: {
      getForOnDemandThumbnail: vi.fn(),
    },
    mediaRepository: {
      extract: vi.fn(),
      generateThumbnail: vi.fn().mockImplementation(async (_input, _opts, output: string) => {
        await writeFile(output, 'preview-bytes');
      }),
      renderRaw: vi.fn(),
      transcode: vi.fn().mockImplementation(async (_input, output: string) => {
        await writeFile(output, 'frame-bytes');
      }),
    },
    getConfig: vi.fn().mockResolvedValue(defaults),
    logger: {
      debug: vi.fn(),
    },
  };
  return deps;
}

describe('withMlPreview (FL-2033)', () => {
  it('uses an existing stored preview directly without checking on-demand state', async () => {
    const deps = makeDeps();
    const fn = vi.fn().mockResolvedValue('ok');

    const result = await withMlPreview(deps, 'asset-1', '/thumbs/preview.jpeg', fn);

    expect(result).toEqual({ status: 'ran', value: 'ok' });
    expect(fn).toHaveBeenCalledWith('/thumbs/preview.jpeg', false);
    expect(deps.assetRepository.getForOnDemandThumbnail).not.toHaveBeenCalled();
    expect(deps.mediaRepository.generateThumbnail).not.toHaveBeenCalled();
  });

  it('returns no-preview when the asset is not in an on-demand library', async () => {
    const deps = makeDeps();
    vi.mocked(deps.assetRepository.getForOnDemandThumbnail).mockResolvedValue(undefined);
    const fn = vi.fn();

    const result = await withMlPreview(deps, 'asset-ahead', null, fn);

    expect(result).toEqual({ status: 'no-preview' });
    expect(fn).not.toHaveBeenCalled();
    expect(deps.mediaRepository.generateThumbnail).not.toHaveBeenCalled();
  });

  it('renders an ephemeral preview for an on-demand image and removes it after use', async () => {
    const deps = makeDeps();
    vi.mocked(deps.assetRepository.getForOnDemandThumbnail).mockResolvedValue({
      id: 'asset-od',
      ownerId: 'owner-1',
      type: AssetType.Image,
      isEdited: false,
      originalPath: '/library/photo.jpg',
      isLocked: false,
    });

    let seenPath = '';
    let existedDuringRun = false;
    const result = await withMlPreview(deps, 'asset-od', null, (previewPath, ephemeral) => {
      seenPath = previewPath;
      existedDuringRun = existsSync(previewPath);
      expect(ephemeral).toBe(true);
      return Promise.resolve('encoded');
    });

    expect(result).toEqual({ status: 'ran', value: 'encoded' });
    expect(existedDuringRun).toBe(true);
    expect(existsSync(seenPath)).toBe(false);
    expect(existsSync(dirname(seenPath))).toBe(false);
    expect(deps.mediaRepository.generateThumbnail).toHaveBeenCalledWith(
      '/library/photo.jpg',
      expect.objectContaining({
        size: defaults.image.preview.size,
        format: defaults.image.preview.format,
        progressive: false,
      }),
      seenPath,
      undefined,
    );
  });

  it('uses extracted embedded JPEG for RAW images in on-demand libraries', async () => {
    const deps = makeDeps();
    vi.mocked(deps.assetRepository.getForOnDemandThumbnail).mockResolvedValue({
      id: 'asset-raw',
      ownerId: 'owner-1',
      type: AssetType.Image,
      isEdited: false,
      originalPath: '/library/photo.cr3',
      isLocked: false,
    });
    const embedded = Buffer.from('embedded-jpeg');
    vi.mocked(deps.mediaRepository.extract).mockResolvedValue({
      buffer: embedded,
      format: RawExtractedFormat.Jpeg,
    });

    const result = await withMlPreview(deps, 'asset-raw', null, (_path, ephemeral) => Promise.resolve(ephemeral));

    expect(result).toEqual({ status: 'ran', value: true });
    expect(deps.mediaRepository.extract).toHaveBeenCalledWith('/library/photo.cr3');
    expect(deps.mediaRepository.generateThumbnail).toHaveBeenCalledWith(
      embedded,
      expect.objectContaining({ format: ImageFormat.Jpeg }),
      expect.any(String),
      undefined,
    );
  });

  it('cuts a single video frame and resizes it through the image worker for on-demand videos', async () => {
    const deps = makeDeps();
    vi.mocked(deps.assetRepository.getForOnDemandThumbnail).mockResolvedValue({
      id: 'asset-vid',
      ownerId: 'owner-1',
      type: AssetType.Video,
      isEdited: false,
      originalPath: '/library/clip.mp4',
      isLocked: false,
    });

    const result = await withMlPreview(deps, 'asset-vid', null, (_path, ephemeral) => Promise.resolve(ephemeral));

    expect(result).toEqual({ status: 'ran', value: true });
    expect(deps.mediaRepository.transcode).toHaveBeenCalledWith(
      '/library/clip.mp4',
      expect.stringMatching(/\.jpg$/),
      expect.objectContaining({ outputOptions: expect.arrayContaining(['-frames:v 1']) }),
    );
    expect(deps.mediaRepository.generateThumbnail).toHaveBeenCalledOnce();
  });

  it('returns unavailable and cleans up when preview rendering fails', async () => {
    const deps = makeDeps();
    vi.mocked(deps.assetRepository.getForOnDemandThumbnail).mockResolvedValue({
      id: 'asset-bad',
      ownerId: 'owner-1',
      type: AssetType.Image,
      isEdited: false,
      originalPath: '/library/corrupt.jpg',
      isLocked: false,
    });
    vi.mocked(deps.mediaRepository.generateThumbnail).mockRejectedValue(new Error('decode failed'));
    const fn = vi.fn();

    const result = await withMlPreview(deps, 'asset-bad', null, fn);

    expect(result).toEqual({ status: 'unavailable' });
    expect(fn).not.toHaveBeenCalled();
  });
});
