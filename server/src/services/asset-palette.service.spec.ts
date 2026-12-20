import type { QueueExecution } from 'src/queue/types.js';
import { AssetFileType, AssetType, JobName, JobStatus } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { AssetPaletteService } from 'src/services/asset-palette.service.js';
import { rgbToOklab } from 'src/utils/asset-palette.js';
import { clearInlineMediaCaches, stashInlinePalette, takeInlinePalette } from 'src/utils/inline-media-cache.js';
import { LockedKeyUnavailableError } from 'src/utils/locked-read.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { lockedFixture } from 'test/fixtures/locked.stub.js';
import { getMocks } from 'test/utils.js';

const source = {
  id: 'asset',
  sourceRevision: 'rev',
  type: AssetType.Image,
  originalPath: '/synthetic/logo.png',
  originalFileName: 'logo.png',
  files: [{ type: AssetFileType.Preview, path: '/synthetic/flattened.jpg', isEdited: false, isTransparent: true }],
  edits: [],
  exif: null,
  develop: null,
  isEdited: false,
};
const ready = { swatches: [{ hex: '#ff0000', weight: 1, oklab: rgbToOklab(1, 0, 0) }], hasTransparency: false };
const setup = () => {
  const palettes = {
    source: vi.fn().mockResolvedValue(source),
    currentDevelopAssetId: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(undefined),
    publish: vi.fn().mockResolvedValue(true),
    pendingForEnqueue: vi.fn().mockResolvedValue([]),
    publishPendingBatch: vi.fn().mockResolvedValue([]),
    partnerCopyIdsNeedingPalette: vi.fn().mockResolvedValue([]),
    page: vi.fn().mockResolvedValue([]),
  };
  const media = { extractAssetPalette: vi.fn().mockResolvedValue(ready) };
  const jobs = {
    queue: vi.fn().mockResolvedValue(undefined),
    queueAll: vi.fn().mockResolvedValue(undefined),
    guardAssetSource: vi.fn().mockResolvedValue(undefined),
  };
  return {
    palettes,
    media,
    jobs,
    service: new AssetPaletteService(palettes as never, media as never, jobs as never, {} as never),
  };
};

describe('palette indexing lifecycle', () => {
  it('refreshes the palette after a committed Develop switch', async () => {
    const { service, jobs } = setup();
    await service.onDevelopCurrentChanged({ assetId: 'asset' });
    expect(jobs.queue).toHaveBeenCalledWith({
      name: JobName.AssetPaletteExtract,
      data: { id: 'asset', sourceRevision: 'rev' },
    });
  });
  it('refreshes changed metadata only once a preview has been published', async () => {
    const { service, jobs, palettes } = setup();
    palettes.source.mockResolvedValueOnce({ ...source, files: [] } as never);
    await service.onMetadataExtracted({ assetId: 'asset', userId: 'owner' });
    expect(jobs.queue).not.toHaveBeenCalled();
    palettes.source.mockResolvedValue({
      ...source,
      files: [{ type: AssetFileType.Preview, path: '/synthetic/preview.jpg', isEdited: false }],
    } as never);
    await service.onMetadataExtracted({ assetId: 'asset', userId: 'owner' });
    expect(jobs.queue).toHaveBeenCalledWith({
      name: JobName.AssetPaletteExtract,
      data: { id: 'asset', sourceRevision: 'rev' },
    });
  });
  it('checks media access before returning palette state or allowing a retry', async () => {
    const { palettes, media, jobs } = setup();
    const mocks = getMocks();
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
    mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set());
    mocks.access.asset.checkItemShareAccess.mockResolvedValue(new Set());
    const service = new AssetPaletteService(palettes as never, media as never, jobs as never, mocks.access as never);
    await expect(service.get(authStub.user1, 'asset')).rejects.toThrow();
    await expect(service.retry(authStub.user1, 'asset')).rejects.toThrow();
    expect(palettes.get).not.toHaveBeenCalled();
    expect(jobs.queue).not.toHaveBeenCalled();
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset']));
    palettes.get.mockResolvedValue({ status: 'ready' } as never);
    expect(await service.get(authStub.user1, 'asset')).toEqual({ status: 'ready' });
  });
  it('reads an encrypted Locked original through a plain copy, and waits for the key without a failed state', async () => {
    const locked = await lockedFixture('owner');
    try {
      const plain = Buffer.from('a plain png');
      const originalPath = await locked.seal('logo.png', plain, 'image/png');
      const { service, media, palettes } = setup();
      palettes.source.mockResolvedValue({ ...source, originalPath });

      await expect(service.handleExtract({ id: 'asset', sourceRevision: 'rev' })).rejects.toBeInstanceOf(
        LockedKeyUnavailableError,
      );
      expect(media.extractAssetPalette).not.toHaveBeenCalled();
      expect(palettes.publish).not.toHaveBeenCalled();

      locked.loadKey();
      let read: Buffer | undefined;
      media.extractAssetPalette.mockImplementation(async (path: string) => {
        expect(path).not.toBe(originalPath);
        read = await import('node:fs/promises').then((fs) => fs.readFile(path));
        return ready;
      });
      expect(await service.handleExtract({ id: 'asset', sourceRevision: 'rev' })).toBe(JobStatus.Success);
      expect(read).toEqual(plain);
      expect(palettes.publish).toHaveBeenCalledWith('asset', 'rev', expect.objectContaining({ status: 'ready' }));
      expect(await locked.copiesLeft()).toBe(0);
    } finally {
      await locked.cleanup();
    }
  });

  it('skips stale work before decoding', async () => {
    const { service, media, palettes } = setup();
    expect(await service.handleExtract({ id: 'asset', sourceRevision: 'old' })).toBe(JobStatus.Skipped);
    expect(media.extractAssetPalette).not.toHaveBeenCalled();
    expect(palettes.publish).not.toHaveBeenCalled();
  });
  it('publishes a current original without flattening its alpha', async () => {
    const { service, media, palettes, jobs } = setup();
    expect(await service.handleExtract({ id: 'asset', sourceRevision: 'rev' })).toBe(JobStatus.Success);
    expect(jobs.guardAssetSource).toHaveBeenCalledWith('asset', { derivatives: true });
    expect(media.extractAssetPalette).toHaveBeenCalledWith(
      '/synthetic/logo.png',
      expect.objectContaining({ colorspace: 'srgb', edits: [] }),
    );
    expect(palettes.publish).toHaveBeenLastCalledWith(
      'asset',
      'rev',
      expect.objectContaining({ status: 'ready', ...ready }),
    );
  });
  it('uses the published current edit and labels video/GIF representative frames', async () => {
    const { service, palettes, media } = setup();
    palettes.source.mockResolvedValue({
      ...source,
      type: AssetType.Video,
      isEdited: true,
      files: [
        { type: 'preview', path: '/synthetic/current.jpg', isEdited: true },
        { type: 'preview', path: '/synthetic/old.jpg', isEdited: false },
      ],
    } as never);
    await service.handleExtract({ id: 'asset', sourceRevision: 'rev' });
    expect(media.extractAssetPalette).toHaveBeenCalledWith('/synthetic/current.jpg', expect.anything());
    expect(palettes.publish).toHaveBeenLastCalledWith(
      'asset',
      'rev',
      expect.objectContaining({ representative: 'frame' }),
    );
  });
  it('indexes a rendered current Develop version rather than its original', async () => {
    const { service, palettes, media } = setup();
    palettes.source.mockResolvedValue({
      ...source,
      develop: {
        id: 'develop',
        status: 'rendered',
        previewPath: '/synthetic/current-develop.png',
        masterPath: '/synthetic/master.png',
      },
    } as never);
    await service.handleExtract({ id: 'asset', sourceRevision: 'rev' });
    expect(media.extractAssetPalette).toHaveBeenCalledWith('/synthetic/master.png', expect.anything());
  });
  it('queues a bounded current revision when a read discovers pending invalidated state', async () => {
    const { palettes, media, jobs } = setup();
    const mocks = getMocks();
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset']));
    palettes.get.mockResolvedValue({ status: 'pending', sourceRevision: 'rev', swatches: [] } as never);
    const service = new AssetPaletteService(palettes as never, media as never, jobs as never, mocks.access as never);
    expect(await service.get(authStub.user1, 'asset')).toEqual(expect.objectContaining({ status: 'pending' }));
    expect(jobs.queue).toHaveBeenCalledWith({
      name: JobName.AssetPaletteExtract,
      data: { id: 'asset', sourceRevision: 'rev' },
    });
    expect(media.extractAssetPalette).not.toHaveBeenCalled();
  });
  it('never queues an image whose colors are known again', async () => {
    const { service, palettes, jobs } = setup();
    palettes.get.mockResolvedValue({ status: 'ready', sourceRevision: 'rev' });
    palettes.pendingForEnqueue.mockResolvedValue([]);
    await service.onRestore({ assetIds: ['asset'] } as never);
    await service.onDevelopCurrentChanged({ assetId: 'asset' } as never);
    await service.handleBackfill({});
    expect(jobs.queue).not.toHaveBeenCalled();
    expect(jobs.queueAll).not.toHaveBeenCalled();
    expect(palettes.publish).not.toHaveBeenCalled();
    expect(palettes.publishPendingBatch).not.toHaveBeenCalled();
  });
  it('batches restored assets into chunked pending writes and queueAll', async () => {
    const { service, palettes, jobs } = setup();
    palettes.pendingForEnqueue.mockResolvedValue([
      { id: 'asset-1', sourceRevision: 'rev-1', type: AssetType.Image, originalFileName: 'a.jpg', hasDevelop: false },
      { id: 'asset-2', sourceRevision: 'rev-2', type: AssetType.Video, originalFileName: 'b.mov', hasDevelop: true },
    ]);
    palettes.publishPendingBatch.mockResolvedValue([
      { id: 'asset-1', sourceRevision: 'rev-1' },
      { id: 'asset-2', sourceRevision: 'rev-2' },
    ]);
    await service.onRestore({ assetIds: ['asset-1', 'asset-2', 'asset-1'] } as never);
    expect(palettes.pendingForEnqueue).toHaveBeenCalledExactlyOnceWith(['asset-1', 'asset-2']);
    expect(palettes.publishPendingBatch).toHaveBeenCalledTimes(1);
    expect(jobs.queueAll).toHaveBeenCalledExactlyOnceWith([
      { name: JobName.AssetPaletteExtract, data: { id: 'asset-1', sourceRevision: 'rev-1' } },
      { name: JobName.AssetPaletteExtract, data: { id: 'asset-2', sourceRevision: 'rev-2' } },
    ]);
    expect(jobs.queue).not.toHaveBeenCalled();
  });
  it('re-queues partner copies whose preview was linked in after an unavailable palette', async () => {
    const { service, palettes, jobs } = setup();
    palettes.partnerCopyIdsNeedingPalette.mockResolvedValue(['copy-1']);
    palettes.source.mockResolvedValue({ ...source, id: 'copy-1', sourceRevision: 'copy-rev' });
    palettes.get.mockResolvedValue({ status: 'pending', sourceRevision: 'copy-rev' });

    await service.onPartnerCopyPreviewsLinked({ sourceAssetId: 'source-1' });

    expect(palettes.partnerCopyIdsNeedingPalette).toHaveBeenCalledWith('source-1');
    expect(palettes.publish).toHaveBeenCalledWith(
      'copy-1',
      'copy-rev',
      expect.objectContaining({ status: 'pending', sourceRevision: 'copy-rev' }),
    );
    expect(jobs.queue).toHaveBeenCalledWith({
      name: JobName.AssetPaletteExtract,
      data: { id: 'copy-1', sourceRevision: 'copy-rev' },
    });
  });
  it('reads an ordinary photo from its preview, never the original on the library drive', async () => {
    const { service, palettes, media } = setup();
    palettes.source.mockResolvedValue({
      ...source,
      originalPath: '/library/photo.jpg',
      originalFileName: 'photo.jpg',
      files: [{ type: 'preview', path: '/thumbs/photo-preview.jpg', isEdited: false, isTransparent: false }],
    } as never);
    await service.handleExtract({ id: 'asset', sourceRevision: 'rev' });
    expect(media.extractAssetPalette).toHaveBeenCalledWith('/thumbs/photo-preview.jpg', expect.anything());
  });
  it('waits for a preview rather than decoding an original whose thumbnail has not been made', async () => {
    const { service, palettes, media } = setup();
    palettes.source.mockResolvedValue({ ...source, originalPath: '/library/old.jpg', files: [] } as never);
    expect(await service.handleExtract({ id: 'asset', sourceRevision: 'rev' })).toBe(JobStatus.Success);
    expect(media.extractAssetPalette).not.toHaveBeenCalled();
    expect(palettes.publish).toHaveBeenLastCalledWith(
      'asset',
      'rev',
      expect.objectContaining({ status: 'unavailable' }),
    );
  });
  it('keeps unedited GIF alpha by decoding a representative original frame', async () => {
    const { service, palettes, media } = setup();
    palettes.source.mockResolvedValue({
      ...source,
      originalPath: '/synthetic/logo.gif',
      originalFileName: 'logo.gif',
      files: [{ type: 'preview', path: '/synthetic/flattened.jpg', isEdited: false, isTransparent: true }],
    } as never);
    await service.handleExtract({ id: 'asset', sourceRevision: 'rev' });
    expect(media.extractAssetPalette).toHaveBeenCalledWith('/synthetic/logo.gif', expect.anything());
  });
  it('publishes only inside the accepted queue transaction', async () => {
    const { service, palettes } = setup();
    const context = {
      signal: new AbortController().signal,
      adoptions: [],
      followups: [],
      progress: vi.fn(),
    } as unknown as QueueExecution;
    await queueExecution.run(context, () => service.handleExtract({ id: 'asset', sourceRevision: 'rev' }));
    expect(palettes.publish).not.toHaveBeenCalled();
    expect(context.adoptions).toHaveLength(1);
    const tx = { isTransaction: true };
    await context.adoptions[0](tx as never);
    expect(palettes.publish).toHaveBeenCalledWith('asset', 'rev', expect.objectContaining({ status: 'ready' }), tx);
  });
  it('settles a failed palette with the failed claim rather than publishing early', async () => {
    const { service, palettes, media } = setup();
    const context = {
      signal: new AbortController().signal,
      adoptions: [],
      followups: [],
      progress: vi.fn(),
    } as unknown as QueueExecution;
    media.extractAssetPalette.mockRejectedValue(new Error('corrupt'));
    await expect(
      queueExecution.run(context, () => service.handleExtract({ id: 'asset', sourceRevision: 'rev' })),
    ).rejects.toThrow('corrupt');
    expect(palettes.publish).not.toHaveBeenCalled();
    expect(context.failureSettlements).toHaveLength(1);
    const tx = { isTransaction: true };
    await context.failureSettlements![0](tx as never, 'failed', false);
    expect(palettes.publish).toHaveBeenCalledWith(
      'asset',
      'rev',
      expect.objectContaining({ status: 'failed', swatches: [] }),
      tx,
    );
  });
  it('records failed extraction without claiming no colors matched', async () => {
    const { service, palettes, media } = setup();
    media.extractAssetPalette.mockRejectedValue(new Error('corrupt'));
    await expect(service.handleExtract({ id: 'asset', sourceRevision: 'rev' })).rejects.toThrow('corrupt');
    expect(palettes.publish).toHaveBeenLastCalledWith(
      'asset',
      'rev',
      expect.objectContaining({ status: 'failed', swatches: [] }),
    );
  });
  it('queues only after accepted thumbnail/edit publication and persists bounded backfill continuation', async () => {
    const { service, jobs, palettes } = setup();
    await service.onJobSuccess({
      job: { name: JobName.AssetGenerateThumbnails, data: { id: 'asset' } },
      response: JobStatus.Success,
    });
    expect(jobs.queue).toHaveBeenCalledWith({
      name: JobName.AssetPaletteExtract,
      data: { id: 'asset', sourceRevision: 'rev' },
    });
    jobs.queue.mockClear();
    await service.onJobSuccess({
      job: { name: JobName.AssetGenerateThumbnails, data: { id: 'asset' } },
      response: JobStatus.Skipped,
    });
    expect(jobs.queue).not.toHaveBeenCalled();
    palettes.page.mockResolvedValue(Array.from({ length: 100 }, (_, i) => ({ id: `asset-${i}` })));
    await service.handleBackfill({ afterId: 'before' });
    expect(palettes.page).toHaveBeenCalledWith('before');
    expect(jobs.queue).toHaveBeenLastCalledWith({
      name: JobName.AssetPaletteQueueAll,
      data: { afterId: 'asset-99' },
    });
  });
});

it('resolves an active rendered revision before refreshing its asset palette', async () => {
  const { service, palettes, jobs } = setup();
  palettes.currentDevelopAssetId.mockResolvedValue('asset');
  await service.onJobSuccess({
    job: { name: JobName.AssetDevelopRender, data: { id: 'revision' } },
    response: JobStatus.Success,
  } as never);
  expect(palettes.currentDevelopAssetId).toHaveBeenCalledWith('revision');
  expect(palettes.source).toHaveBeenCalledWith('asset');
  expect(jobs.queue).toHaveBeenCalledWith({
    name: JobName.AssetPaletteExtract,
    data: { id: 'asset', sourceRevision: 'rev' },
  });
});
it('leaves the active palette alone when a batch render was retained inactive', async () => {
  const { service, palettes, jobs } = setup();
  await service.onJobSuccess({
    job: { name: JobName.AssetDevelopRender, data: { id: 'inactive-revision' } },
    response: JobStatus.Success,
  } as never);
  expect(palettes.currentDevelopAssetId).toHaveBeenCalledWith('inactive-revision');
  expect(palettes.source).not.toHaveBeenCalled();
  expect(jobs.queue).not.toHaveBeenCalled();
});

it('batches backfill pages through pendingForEnqueue(skipTerminal) and queueAll', async () => {
  const { service, palettes, jobs } = setup();
  palettes.page.mockResolvedValue([{ id: 'asset-1' }, { id: 'asset-2' }]);
  palettes.pendingForEnqueue.mockResolvedValue([
    { id: 'asset-1', sourceRevision: 'rev-1', type: AssetType.Image, originalFileName: 'a.jpg', hasDevelop: false },
  ]);
  palettes.publishPendingBatch.mockResolvedValue([{ id: 'asset-1', sourceRevision: 'rev-1' }]);

  await service.handleBackfill({ afterId: 'before' });

  expect(palettes.pendingForEnqueue).toHaveBeenCalledWith(['asset-1', 'asset-2'], { skipTerminal: true });
  expect(palettes.publishPendingBatch).toHaveBeenCalledWith(
    [expect.objectContaining({ id: 'asset-1', sourceRevision: 'rev-1', ownerOnly: false })],
    { skipTerminal: true },
  );
  expect(jobs.queueAll).toHaveBeenCalledWith([
    { name: JobName.AssetPaletteExtract, data: { id: 'asset-1', sourceRevision: 'rev-1' } },
  ]);
  expect(jobs.queue).not.toHaveBeenCalled();
});

it('reuses the preloaded source on metadata extraction without querying palettes.source twice', async () => {
  const { service, palettes, jobs } = setup();
  await service.onMetadataExtracted({ assetId: 'asset', userId: 'owner' });

  expect(palettes.source).toHaveBeenCalledTimes(1);
  expect(palettes.get).toHaveBeenCalledWith('asset', undefined, source);
  expect(jobs.queue).toHaveBeenCalledWith({
    name: JobName.AssetPaletteExtract,
    data: { id: 'asset', sourceRevision: 'rev' },
  });
});

it('publishes an inline palette stashed during thumbnail generation without queuing AssetPaletteExtract', async () => {
  try {
    const { service, palettes, jobs } = setup();
    stashInlinePalette('asset', [], ready);
    await service.onJobSuccess({
      job: { name: JobName.AssetGenerateThumbnails, data: { id: 'asset' } },
      response: JobStatus.Success,
    } as never);
    expect(palettes.publish).toHaveBeenCalledWith(
      'asset',
      'rev',
      expect.objectContaining({ status: 'ready', swatches: ready.swatches, hasTransparency: false }),
    );
    expect(jobs.queue).not.toHaveBeenCalled();
  } finally {
    clearInlineMediaCaches();
  }
});

it('drops a leftover inline palette when the colours are already known, so a later edit cannot take it (FL-2212)', async () => {
  try {
    const { service, palettes, jobs } = setup();
    palettes.get.mockResolvedValue({ status: 'ready', sourceRevision: 'rev' });
    stashInlinePalette('asset', [], ready);
    await service.onJobSuccess({
      job: { name: JobName.AssetGenerateThumbnails, data: { id: 'asset' } },
      response: JobStatus.Success,
    } as never);
    expect(palettes.publish).not.toHaveBeenCalled();
    expect(jobs.queue).not.toHaveBeenCalled();
    expect(takeInlinePalette('asset', [])).toBeUndefined();
  } finally {
    clearInlineMediaCaches();
  }
});
