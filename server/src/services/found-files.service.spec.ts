import { ConflictException } from '@nestjs/common';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import type { FoundFile } from 'src/repositories/found-file.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { FoundFilesService } from 'src/services/found-files.service.js';

const USER = 'a1b2c3d4-0000-4000-8000-000000000001';
const MADE = 'a1b2c3d4-0000-4000-8000-000000000009';
const sha1 = Buffer.alloc(20, 1);
const sha256 = Buffer.alloc(32, 2);
const mtime = new Date('2026-11-01T10:00:00.000Z');
const photo = `/data/upload/${USER}/3f/9a/IMG_7731.JPG`;

const stat = (patch: Record<string, unknown> = {}) => ({
  dev: 1,
  ino: 2,
  size: 10,
  mtime,
  mtimeMs: mtime.getTime(),
  ctimeMs: mtime.getTime(),
  isFile: () => true,
  ...patch,
});

const remembered = (patch: Partial<FoundFile> = {}): FoundFile =>
  ({
    id: 'found-1',
    path: photo,
    sizeInBytes: '10',
    modifiedAt: mtime,
    sha1,
    sha256,
    outcome: 'spare',
    reason: null,
    ownerId: USER,
    assetId: 'asset-1',
    previousPath: null,
    steps: [{ step: 'found', at: '2026-11-12T03:40:00.000Z' }],
    sortedAt: new Date('2026-11-12T03:40:00.000Z'),
    ...patch,
  }) as unknown as FoundFile;

const setup = () => {
  StorageCore.setMediaLocation('/data');
  const logger = { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const upsert = vi.fn().mockResolvedValue(undefined);
  /** What `upsertSorted` is given is seen as an `upsert`, which it is unless the file went back meanwhile. */
  const upsertSorted = vi.fn(async (file: unknown, _known: FoundFile | undefined) => {
    await upsert(file);
    return true;
  });
  const found = {
    getByPaths: vi.fn().mockResolvedValue([]),
    upsert,
    upsertSorted,
    get: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    counts: vi.fn().mockResolvedValue([]),
    needsGroups: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockResolvedValue(undefined),
    transaction: vi.fn((run: (trx: unknown) => Promise<unknown>) => run('trx')),
    keepAsModified: vi.fn().mockResolvedValue(undefined),
    remember: vi.fn().mockResolvedValue(undefined),
    existingAssetIds: vi.fn().mockResolvedValue(new Set()),
    assetsWithoutSidecar: vi.fn().mockResolvedValue([]),
    assetsNamed: vi.fn().mockResolvedValue([]),
    anyAssetsAtPaths: vi.fn().mockResolvedValue(new Set()),
    anyAssetsNamed: vi.fn().mockResolvedValue(new Set()),
    deleteByPaths: vi.fn().mockResolvedValue(undefined),
    getOwnersByPaths: vi.fn().mockResolvedValue(new Map()),
  };
  const asset = {
    getById: vi.fn(),
    updateAll: vi.fn().mockResolvedValue(undefined),
    upsertFile: vi.fn().mockResolvedValue(undefined),
    getByChecksumsForAnyOwner: vi.fn().mockResolvedValue([]),
  };
  const physical = {
    isOriginalShared: vi.fn().mockResolvedValue(false),
    getOwnOriginalSharer: vi.fn().mockResolvedValue(undefined),
    revertRestoredOriginal: vi.fn((_input: { foundPath: string }) => Promise.resolve(true)),
    deleteUnreferencedPath: vi.fn(async (_path: string, unlink: () => Promise<void>) => {
      await unlink();
    }),
  };
  const job = { queue: vi.fn().mockResolvedValue(undefined) };
  const integrity = {
    deleteUntrackedByPaths: vi.fn().mockResolvedValue(undefined),
    getTrackedPaths: vi.fn().mockResolvedValue([]),
  };
  const mediaIntegrity = { validate: vi.fn().mockResolvedValue({ status: 'healthy' }) };
  const mediaHealth = {
    careSettings: vi.fn().mockResolvedValue({ putBackFoundFiles: true, clearGonePreviews: true }),
    settledUntrackedFile: vi.fn().mockResolvedValue({ key: '1:2:10', size: 10, mtime }),
    placeUntrackedFile: vi.fn().mockResolvedValue({ outcome: 'added', assetId: 'new-asset' }),
    addUntrackedFile: vi.fn().mockResolvedValue({ outcome: 'added', assetId: 'new-asset' }),
  };
  const crypto = { hashFileDigests: vi.fn().mockResolvedValue({ sha1, sha256, sizeInBytes: 10 }) };
  const storage = {
    stat: vi.fn().mockResolvedValue(stat()),
    unlink: vi.fn().mockResolvedValue(undefined),
    checkFileExists: vi.fn((_path: string) => Promise.resolve(false)),
    readdir: vi.fn().mockResolvedValue([]),
    createZipStream: vi.fn(),
  };
  const user = {
    get: vi.fn().mockResolvedValue({ id: USER, storageLabel: 'taylor', quotaSizeInBytes: null, quotaUsageInBytes: 0 }),
    getList: vi
      .fn()
      .mockResolvedValue([{ id: USER, storageLabel: 'taylor', quotaSizeInBytes: null, quotaUsageInBytes: 0 }]),
  };
  mediaHealth.settledUntrackedFile.mockImplementation(async (path: string) => {
    const stats = await storage.stat(path);
    return { key: [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(':'), size: stats.size, mtime };
  });
  /** The real one records a file that went back in the restore's transaction, and puts nothing back when it cannot. */
  const placing = {
    ...mediaHealth,
    placeUntrackedFile: async (...args: unknown[]) => {
      const { onBack, ...options } = args[5] as { onBack?: (back: unknown, trx: unknown) => Promise<boolean> };
      const placement = await mediaHealth.placeUntrackedFile(...args.slice(0, 5), options);
      return placement.outcome === 'back' && !(await onBack!(placement, 'trx')) ? { outcome: 'no-match' } : placement;
    },
  };
  const sut = new FoundFilesService(
    logger as never,
    found as never,
    placing as never,
    crypto as never,
    storage as never,
    user as never,
    asset as never,
    physical as never,
    job as never,
    integrity as never,
    mediaIntegrity as never,
  );
  const sort = async (paths: string[]) => {
    const placed: string[] = [];
    await sut.onUntrackedFound({ paths, placed });
    return placed;
  };
  return {
    sut,
    sort,
    found,
    upsertSorted,
    mediaHealth,
    crypto,
    storage,
    user,
    logger,
    asset,
    physical,
    job,
    integrity,
    mediaIntegrity,
  };
};

describe(FoundFilesService.name, () => {
  it('reads a photo no library lists once, adds it to the account whose folder it is in, and says so', async () => {
    const { sort, found, mediaHealth, crypto } = setup();

    await expect(sort([photo])).resolves.toEqual([photo]);

    expect(crypto.hashFileDigests).toHaveBeenCalledExactlyOnceWith(photo);
    expect(mediaHealth.placeUntrackedFile).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: USER }),
      photo,
      mtime,
      { sha1, sha256, sizeInBytes: 10 },
      0,
      { checkOpens: true },
    );
    expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        path: photo,
        sizeInBytes: 10,
        modifiedAt: mtime,
        sha1,
        sha256,
        outcome: 'added',
        reason: null,
        ownerId: USER,
        assetId: 'new-asset',
      }),
    );
    expect(found.upsert.mock.calls[0][0].steps.map(({ step }: { step: string }) => step)).toEqual([
      'found',
      'read',
      'added',
    ]);
  });

  it('FL-2054: remembers whether Check now or the overnight check found the file', async () => {
    const { sut, found } = setup();
    await sut.onUntrackedFound({ paths: [photo], placed: [], manual: true });
    await sut.onUntrackedFound({ paths: [photo], placed: [] });
    expect(found.upsert.mock.calls.map(([row]) => row.steps[0].facts)).toEqual([
      { by: 'check-now' },
      { by: 'schedule' },
    ]);
  });

  it('FL-2458: a full scan names no check, and takes what it placed off the list of files in no library', async () => {
    const { sut, sort, found, integrity, mediaHealth } = setup();
    const spare = `/data/upload/${USER}/3f/9a/IMG_7732.JPG`;
    mediaHealth.placeUntrackedFile
      .mockResolvedValueOnce({ outcome: 'added', assetId: 'new-asset' })
      .mockResolvedValue({ outcome: 'spare', assetId: 'asset-1' });
    await sut.onUntrackedFound({ paths: [photo, spare], placed: [], fullScan: true });
    const [step] = found.upsert.mock.calls[0][0].steps;
    expect(step).toEqual({ step: 'found', at: expect.any(String) });
    expect(integrity.deleteUntrackedByPaths).toHaveBeenCalledExactlyOnceWith([photo]);

    // the file check does that itself
    await sort([photo]);
    expect(integrity.deleteUntrackedByPaths).toHaveBeenCalledTimes(1);
  });

  it('puts a missing photo’s file back and remembers where the photo pointed before', async () => {
    const { sort, found, mediaHealth } = setup();
    mediaHealth.placeUntrackedFile.mockResolvedValue({
      outcome: 'back',
      assetId: 'asset-1',
      previousPath: '/data/library/taylor/2020/08/IMG_3310.jpg',
    });

    await expect(sort([photo])).resolves.toEqual([photo]);

    expect(found.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'back',
        assetId: 'asset-1',
        previousPath: '/data/library/taylor/2020/08/IMG_3310.jpg',
      }),
    );
  });

  it('leaves a spare copy where it is and still lists it as a finding', async () => {
    const { sort, found, mediaHealth } = setup();
    mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'spare', assetId: 'asset-1' });

    await expect(sort([photo])).resolves.toEqual([]);

    expect(found.upsert).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'spare', assetId: 'asset-1' }));
  });

  it('never reads an unchanged file a second time: the remembered digests answer for it', async () => {
    const { sort, found, mediaHealth, crypto } = setup();
    found.getByPaths.mockResolvedValue([remembered()]);
    mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'spare', assetId: 'asset-1' });

    await expect(sort([photo])).resolves.toEqual([]);

    expect(crypto.hashFileDigests).not.toHaveBeenCalled();
    expect(mediaHealth.placeUntrackedFile).toHaveBeenCalledWith(
      expect.anything(),
      photo,
      mtime,
      { sha1, sha256, sizeInBytes: 10 },
      0,
      { checkOpens: true, remembered: true },
    );
    // the same file with the same answer writes nothing
    expect(found.upsert).not.toHaveBeenCalled();
  });

  it('sorts a file a search already read from what that search read, without reading it again (FL-1534)', async () => {
    const { sort, found, mediaHealth, crypto } = setup();
    found.getByPaths.mockResolvedValue([
      remembered({
        outcome: 'read',
        ownerId: null,
        assetId: null,
        steps: [],
        sortedAt: new Date('2026-11-12T03:40:00.000Z'),
      }),
    ]);
    mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'added', assetId: 'new-asset' });

    await expect(sort([photo])).resolves.toEqual([photo]);

    expect(crypto.hashFileDigests).not.toHaveBeenCalled();
    expect(found.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        path: photo,
        outcome: 'added',
        assetId: 'new-asset',
        ownerId: USER,
        sha1,
        sha256,
        steps: [
          expect.objectContaining({ step: 'found' }),
          { step: 'read', at: '2026-11-12T03:40:00.000Z', outcome: 'ok' },
          expect.objectContaining({ step: 'added' }),
        ],
      }),
    );
  });

  it('never shows a file that was only read by a search as a found file (FL-1534)', async () => {
    const { sut, found } = setup();
    found.get.mockResolvedValue({ ...remembered({ outcome: 'read' }), effectiveOwnerId: null });

    await expect(sut.get({ user: { id: USER } } as never, 'found-1')).rejects.toThrow('Found file not found');
  });

  it('puts a remembered spare copy back, without reading it, once the photo it copies goes missing', async () => {
    const { sort, found, mediaHealth, crypto } = setup();
    found.getByPaths.mockResolvedValue([remembered()]);
    mediaHealth.placeUntrackedFile.mockResolvedValue({
      outcome: 'back',
      assetId: 'asset-1',
      previousPath: '/gone.jpg',
    });

    await expect(sort([photo])).resolves.toEqual([photo]);

    expect(crypto.hashFileDigests).not.toHaveBeenCalled();
    expect(found.upsert).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'back', previousPath: '/gone.jpg' }));
    expect(found.upsert.mock.calls[0][0].steps.map(({ step }: { step: string }) => step)).toEqual(['found', 'back']);
  });

  it('reads a remembered file again when its size or modified time changed', async () => {
    const { sort, found, crypto } = setup();
    found.getByPaths.mockResolvedValue([remembered({ sizeInBytes: '9' as never })]);

    await sort([photo]);

    expect(crypto.hashFileDigests).toHaveBeenCalledTimes(1);
  });

  it('asks a person about a file in a folder no account owns, and never adds it', async () => {
    const { sort, found, mediaHealth } = setup();
    const orphan = '/data/upload/5b2e0000-0000-4000-8000-000000000009/aa/bb/IMG_0001.jpg';
    mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-owner' });

    await expect(sort([orphan])).resolves.toEqual([]);

    expect(mediaHealth.placeUntrackedFile).toHaveBeenCalledWith(null, orphan, mtime, expect.anything(), 0, {
      checkOpens: true,
    });
    expect(found.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'needs', reason: 'no-owner', ownerId: null, assetId: null }),
    );
  });

  it('finds the owner of a file in an account’s sorted library folder by its storage label', async () => {
    const { sort, mediaHealth } = setup();
    const sortedPhoto = '/data/library/taylor/2022/09/DSC_0098.NEF';

    await sort([sortedPhoto]);

    expect(mediaHealth.placeUntrackedFile).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER }),
      sortedPhoto,
      mtime,
      expect.anything(),
      0,
      { checkOpens: true },
    );
  });

  it('counts what it already added against the account’s storage limit', async () => {
    const { sort, mediaHealth } = setup();
    const second = `/data/upload/${USER}/3f/9a/IMG_7732.JPG`;

    await sort([photo, second]);

    expect(mediaHealth.placeUntrackedFile).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      second,
      mtime,
      expect.anything(),
      10,
      { checkOpens: true },
    );
  });

  it('records an account with no room as waiting for a person', async () => {
    const { sort, found, mediaHealth } = setup();
    mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'over-limit' });

    await expect(sort([photo])).resolves.toEqual([]);

    expect(found.upsert).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'needs', reason: 'over-limit' }));
  });

  it('remembers a file that cannot be read, and does not try it again while it is unchanged', async () => {
    const { sort, found, mediaHealth, crypto } = setup();
    crypto.hashFileDigests.mockRejectedValue(Object.assign(new Error('read failed'), { code: 'EIO' }));

    await expect(sort([photo])).resolves.toEqual([]);

    expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
    expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: 'needs', reason: 'wont-open', sha1: null, sha256: null }),
    );

    found.upsert.mockClear();
    crypto.hashFileDigests.mockClear();
    found.getByPaths.mockResolvedValue([
      remembered({ sha1: null, sha256: null, outcome: 'needs', reason: 'wont-open' }),
    ]);

    await expect(sort([photo])).resolves.toEqual([]);

    expect(crypto.hashFileDigests).not.toHaveBeenCalled();
    expect(found.upsert).not.toHaveBeenCalled();
  });

  it('leaves a file that vanished before it was read for the next check', async () => {
    const { sort, found, crypto } = setup();
    crypto.hashFileDigests.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));

    await expect(sort([photo])).resolves.toEqual([]);

    expect(found.upsert).not.toHaveBeenCalled();
  });

  it('leaves a file that changed while it was read alone', async () => {
    const { sort, found, mediaHealth, storage } = setup();
    storage.stat.mockResolvedValueOnce(stat()).mockResolvedValueOnce(stat({ size: 11 }));

    await expect(sort([photo])).resolves.toEqual([]);

    expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
    expect(found.upsert).not.toHaveBeenCalled();
  });

  it('never brings a sealed Locked file back as a new photo of its ciphertext', async () => {
    const { sort, mediaHealth, crypto } = setup();
    const directory = await mkdtemp(join(tmpdir(), 'found-files-'));
    try {
      StorageCore.setMediaLocation(directory);
      const sealed = join(directory, 'upload', USER, 'sealed.jpg');
      await mkdir(dirname(sealed), { recursive: true });
      await writeFile(sealed, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(64, 1)]));

      await expect(sort([sealed])).resolves.toEqual([]);

      expect(crypto.hashFileDigests).not.toHaveBeenCalled();
      expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('leaves a file that is still being written alone, without reading it', async () => {
    const { sort, mediaHealth, crypto } = setup();
    mediaHealth.settledUntrackedFile.mockResolvedValue(null);

    await expect(sort([photo])).resolves.toEqual([]);

    expect(crypto.hashFileDigests).not.toHaveBeenCalled();
  });

  it('sorts only photos and videos, and never one Frameleaf made', async () => {
    const { sort, found, mediaHealth, crypto } = setup();
    found.existingAssetIds.mockResolvedValue(new Set([MADE]));

    await expect(
      sort([
        `/data/thumbs/${USER}/ab/cd/${MADE}_thumbnail.webp`,
        `/data/thumbs/${USER}/ab/cd/${MADE}.jpeg`,
        `/data/thumbs/${USER}/ab/cd/cloud_ml_${MADE}/photo.jpg`,
        `/data/thumbs/${USER}/ab/cd/cloud_ml_input_9f/video.mp4`,
        `/data/thumbs/${USER}/ab/cd/restore_${MADE}_work/chunk_1.mp4`,
        `/data/thumbs/${USER}/media-creators/${MADE}/avatar.jpg`,
        `/data/encoded-video/${USER}/ab/cd/${MADE}.mp4`,
        `/data/encoded-video/${USER}/a1/b2/${MADE}/0/init.mp4`,
        `/data/exports/${USER}/IMG_7731.JPG`,
        `/data/upload/${USER}/3f/9a/IMG_7731.xmp`,
        `/data/upload/${USER}/3f/9a/notes.txt`,
      ]),
    ).resolves.toEqual([]);

    expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
    expect(crypto.hashFileDigests).not.toHaveBeenCalled();
  });

  describe('FL-2458: a file among the thumbnails and playback copies', () => {
    const inThumbs = `/data/thumbs/${USER}/IMG_7731.JPG`;
    const motion = `/data/encoded-video/${USER}/a1/b2/${MADE}-MP.mp4`;

    it.each([inThumbs, motion])('is compared with missing photos but never added: %s', async (path) => {
      const { sort, found, mediaHealth } = setup();
      mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });

      await expect(sort([path])).resolves.toEqual([]);

      expect(mediaHealth.placeUntrackedFile).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: USER }),
        path,
        mtime,
        { sha1, sha256, sizeInBytes: 10 },
        0,
        { checkOpens: true, matchOnly: true },
      );
      expect(found.upsert).not.toHaveBeenCalled();
      expect(found.remember).toHaveBeenCalledExactlyOnceWith({
        path,
        sizeInBytes: 10,
        modifiedAt: mtime,
        sha1,
        sha256,
      });
    });

    it('goes back under the photo that misses it', async () => {
      const { sort, found, mediaHealth } = setup();
      const back = { outcome: 'back', assetId: 'asset-1', previousPath: '/data/library/taylor/2020/08/IMG_7731.JPG' };
      mediaHealth.placeUntrackedFile.mockResolvedValue(back);
      await expect(sort([inThumbs])).resolves.toEqual([inThumbs]);
      expect(found.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: inThumbs, ...back }));
    });

    it('is compared again, without being read again, while it is unchanged', async () => {
      const { sort, found, mediaHealth, crypto } = setup();
      found.getByPaths.mockResolvedValue([remembered({ path: inThumbs, outcome: 'read', ownerId: null, steps: [] })]);
      mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
      await sort([inThumbs]);
      expect(crypto.hashFileDigests).not.toHaveBeenCalled();
      expect(mediaHealth.placeUntrackedFile).toHaveBeenCalledTimes(1);
      expect(found.remember).not.toHaveBeenCalled();
      expect(found.upsert).not.toHaveBeenCalled();
    });

    it('asks a person nothing while putting back is switched off', async () => {
      const { sort, found, mediaHealth } = setup();
      mediaHealth.careSettings.mockResolvedValue({ putBackFoundFiles: false, clearGonePreviews: true });
      await expect(sort([inThumbs])).resolves.toEqual([]);
      expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
      expect(found.remember).toHaveBeenCalledTimes(1);
      expect(found.upsert).not.toHaveBeenCalled();
    });

    it('asks a person nothing when it cannot be read', async () => {
      const { sort, found, crypto } = setup();
      crypto.hashFileDigests.mockRejectedValue(Object.assign(new Error('read failed'), { code: 'EIO' }));
      await expect(sort([inThumbs])).resolves.toEqual([]);
      expect(found.upsert).not.toHaveBeenCalled();
    });

    it('is left alone while it is still being written', async () => {
      const { sort, crypto, mediaHealth } = setup();
      mediaHealth.settledUntrackedFile.mockResolvedValue(null);
      await expect(sort([inThumbs, motion])).resolves.toEqual([]);
      expect(crypto.hashFileDigests).not.toHaveBeenCalled();
    });

    it('is never added when a person sorts it again or decides about it', async () => {
      const { sut, found, mediaHealth } = setup();
      const row = { ...remembered({ path: inThumbs }), effectiveOwnerId: USER };
      mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
      found.get.mockResolvedValue({ ...row, outcome: 'left' });
      await sut.sortAgain({ user: { id: USER } } as never, 'found-1');
      found.list.mockResolvedValue([{ ...row, outcome: 'needs', reason: 'no-owner' }]);
      await sut.resolve({ reason: 'no-owner', folder: `/data/thumbs/${USER}`, ownerId: USER });
      expect(mediaHealth.placeUntrackedFile.mock.calls.map((call) => call[5].matchOnly)).toEqual([true, true]);
      expect(found.upsert).not.toHaveBeenCalled();
    });

    it('is not cleared from a work folder, whatever its name', async () => {
      const { sort, storage, physical } = setup();
      await sort([`/data/thumbs/${USER}/ab/cd/restore_${MADE}_work/${MADE}_chunk.png`]);
      expect(physical.deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(storage.unlink).not.toHaveBeenCalled();
    });
  });

  it('FL-2458: counts a file as put back when a fix put it back while it was sorted', async () => {
    const { sort, found, upsertSorted, mediaHealth } = setup();
    const known = remembered({ outcome: 'read' });
    found.getByPaths.mockResolvedValueOnce([known]).mockResolvedValue([remembered({ outcome: 'back' })]);
    mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'spare', assetId: 'asset-1' });
    upsertSorted.mockResolvedValue(false);
    await expect(sort([photo])).resolves.toEqual([photo]);
    expect(upsertSorted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'spare' }), known);
  });

  it('FL-2458: leaves a file alone that a person took back out while it was sorted', async () => {
    const { sort, found, upsertSorted, mediaHealth } = setup();
    found.getByPaths
      .mockResolvedValueOnce([remembered({ outcome: 'read' })])
      .mockResolvedValue([remembered({ outcome: 'left', previousPath: '/data/library/taylor/IMG_3310.jpg' })]);
    mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'spare', assetId: 'asset-1' });
    upsertSorted.mockResolvedValue(false);
    await expect(sort([photo])).resolves.toEqual([]);
  });

  it('carries on with the next file when one fails', async () => {
    const { sort, mediaHealth, logger } = setup();
    const second = `/data/upload/${USER}/3f/9a/IMG_7732.JPG`;
    mediaHealth.placeUntrackedFile
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValueOnce({ outcome: 'added', assetId: 'new-asset' });

    await expect(sort([photo, second])).resolves.toEqual([second]);

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  describe('FL-1537', () => {
    const OTHER = '9d2f0c1e-5b6a-4c7d-8e9f-0a1b2c3d4e5f';
    const ID = '0194d6a5-7a6e-7c2a-9cb4-0a1c2d3e4f50';
    const auth = { user: { id: USER } } as never;
    const listed = (patch: Record<string, unknown> = {}) =>
      ({ ...remembered(), id: ID, effectiveOwnerId: USER, ...patch }) as never;

    it('never sorts again a file a person chose to leave', async () => {
      const { sort, found, mediaHealth, crypto } = setup();
      found.getByPaths.mockResolvedValue([remembered({ outcome: 'left' })]);
      expect(await sort([photo])).toEqual([]);
      expect(crypto.hashFileDigests).not.toHaveBeenCalled();
      expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
      expect(found.upsert).not.toHaveBeenCalled();
    });

    it('leaves a photo its account permanently deleted alone, as that account’s, for a person to sort again', async () => {
      const { sort, found, mediaHealth } = setup();
      mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'was-deleted' });
      expect(await sort([photo])).toEqual([]);
      expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ path: photo, outcome: 'left', reason: null, ownerId: USER, assetId: null, sha256 }),
      );
    });

    it('FL-2458: says when a file’s contents are only remembered, so they are read again before it is put back', async () => {
      const { sort, sut, found, mediaHealth } = setup();
      await sort([photo]);
      found.getByPaths.mockResolvedValue([remembered()]);
      await sort([photo]);
      found.get.mockResolvedValue(listed({ outcome: 'left' }));
      await sut.sortAgain(auth, ID);
      found.list.mockResolvedValue([listed({ outcome: 'needs', reason: 'asked' })]);
      await sut.resolve({ reason: 'asked' });
      expect(mediaHealth.placeUntrackedFile.mock.calls.map((call) => !!call[5].remembered)).toEqual([
        false,
        true,
        true,
        true,
      ]);
    });

    it('reads and remembers a file but holds it back while putting back is switched off', async () => {
      const { sort, found, mediaHealth } = setup();
      mediaHealth.careSettings.mockResolvedValue({ putBackFoundFiles: false, clearGonePreviews: true });
      mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
      expect(await sort([photo])).toEqual([]);
      expect(mediaHealth.placeUntrackedFile.mock.calls.map((call) => call[5])).toEqual([{ compareOnly: true }]);
      expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ outcome: 'needs', reason: 'asked', ownerId: USER, sha256 }),
      );
    });

    describe('FL-2458: while putting back is switched off, a file waits as the account’s whose photo it is', () => {
      const orphan = '/data/upload/5b2e0000-0000-4000-8000-000000000009/aa/bb/IMG_0001.jpg';
      const off = () => {
        const context = setup();
        context.mediaHealth.careSettings.mockResolvedValue({ putBackFoundFiles: false, clearGonePreviews: true });
        context.mediaHealth.placeUntrackedFile.mockResolvedValue({
          outcome: 'spare',
          assetId: 'asset-2',
          ownerId: OTHER,
        });
        return context;
      };

      it.each([photo, orphan])('when it is found: %s', async (path) => {
        const { sort, found } = off();
        await expect(sort([path])).resolves.toEqual([]);
        expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ path, outcome: 'needs', reason: 'asked', ownerId: OTHER }),
        );
      });

      it.each([
        [photo, USER],
        [orphan, null],
      ])(
        'also when it was recorded as another’s before, without losing what it waits for: %s',
        async (path, ownerId) => {
          const { sort, found, crypto } = off();
          found.getByPaths.mockResolvedValue([
            remembered({ path, ownerId, outcome: 'needs', reason: 'over-limit', assetId: null }),
          ]);
          await expect(sort([path])).resolves.toEqual([]);
          expect(crypto.hashFileDigests).not.toHaveBeenCalled();
          expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ path, outcome: 'needs', reason: 'over-limit', ownerId: OTHER }),
          );
        },
      );

      it('and an unchanged file that is nobody else’s is not written again', async () => {
        const { sort, found, mediaHealth } = off();
        mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
        found.getByPaths.mockResolvedValue([remembered({ outcome: 'needs', reason: 'asked' })]);
        await sort([photo]);
        expect(found.upsert).not.toHaveBeenCalled();
      });

      it('but one its account permanently deleted is left alone', async () => {
        const { sort, found, mediaHealth } = off();
        mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'was-deleted' });
        await sort([photo]);
        expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ outcome: 'left', reason: null, ownerId: USER }),
        );
      });
    });

    it('lists a file that does not decode as one that won’t open', async () => {
      const { sort, found, mediaHealth } = setup();
      mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'wont-open' });
      expect(await sort([photo])).toEqual([]);
      expect(found.upsert).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'needs', reason: 'wont-open' }));
    });

    it('FL-2458: compares an unchanged file that won’t open again, without decoding it again', async () => {
      const { sort, found, mediaHealth } = setup();
      const row = remembered({ outcome: 'needs', reason: 'wont-open', assetId: null });
      found.getByPaths.mockResolvedValue([row]);
      mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
      expect(await sort([photo])).toEqual([]);
      expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).toEqual(expect.objectContaining({ matchOnly: true }));
      expect(found.upsert).not.toHaveBeenCalled();

      found.getByPaths.mockResolvedValue([{ ...row, modifiedAt: new Date(mtime.getTime() - 1000) }]);
      await sort([photo]);
      expect(mediaHealth.placeUntrackedFile.mock.calls[1][5]).not.toHaveProperty('matchOnly');
    });

    describe('FL-2458: a file matched to another account’s photo belongs to that account', () => {
      const placements = [
        { outcome: 'back', assetId: 'asset-2', ownerId: OTHER, previousPath: '/data/library/other/IMG_3310.jpg' },
        { outcome: 'spare', assetId: 'asset-2', ownerId: OTHER },
      ];

      it.each(placements)('when it is sorted: $outcome', async (placement) => {
        const { sort, found, mediaHealth } = setup();
        mediaHealth.placeUntrackedFile.mockResolvedValue(placement);
        await sort([photo]);
        expect(found.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(placement));
      });

      it.each(placements)('when it is sorted again: $outcome', async (placement) => {
        const { sut, found, mediaHealth } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'left' }));
        mediaHealth.placeUntrackedFile.mockResolvedValue(placement);
        await sut.sortAgain(auth, ID);
        expect(found.upsert.mock.calls.map(([row]) => row)).toEqual([expect.objectContaining(placement)]);
      });

      it.each(placements)('when a person decides about it: $outcome', async (placement) => {
        const { sut, found, mediaHealth } = setup();
        found.list.mockResolvedValue([listed({ outcome: 'needs', reason: 'asked' })]);
        mediaHealth.placeUntrackedFile.mockResolvedValue(placement);
        await sut.resolve({ reason: 'asked' });
        expect(found.upsert.mock.calls.map(([row]) => row)).toEqual([expect.objectContaining(placement)]);
      });

      it('when the file was remembered as the folder’s account’s, with the same outcome', async () => {
        const { sort, found, mediaHealth } = setup();
        found.getByPaths.mockResolvedValue([remembered()]);
        mediaHealth.placeUntrackedFile.mockResolvedValue(placements[1]);
        await sort([photo]);
        expect(found.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(placements[1]));
      });

      describe('and is only matched after that, never added to a library', () => {
        const theirs = { ownerId: OTHER, assetId: 'asset-2' };

        it.each([
          ['unchanged', {}],
          ['the same contents, modified since', { modifiedAt: new Date(mtime.getTime() - 1000) }],
        ])('when it is sorted (%s)', async (_, patch) => {
          const { sort, found, mediaHealth } = setup();
          found.getByPaths.mockResolvedValue([remembered({ ...theirs, ...patch })]);
          mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
          await expect(sort([photo])).resolves.toEqual([]);
          expect(mediaHealth.placeUntrackedFile.mock.calls[0][0]).toEqual(expect.objectContaining({ id: USER }));
          expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).toEqual(expect.objectContaining({ matchOnly: true }));
          expect(found.upsert).not.toHaveBeenCalled();
        });

        describe('in a folder no account owns', () => {
          const orphan = '/data/upload/5b2e0000-0000-4000-8000-000000000009/aa/bb/IMG_0001.jpg';

          const touched = { modifiedAt: new Date(mtime.getTime() - 1000) };

          it.each([
            ['a spare copy', { outcome: 'spare' }],
            ['a file that was put back', { outcome: 'back' }],
            ['a file sorted again after an undo that waits', { outcome: 'needs', reason: 'over-limit' }],
            ['a file left alone, modified since', { outcome: 'left', ...touched }],
          ] as [string, Partial<FoundFile>][])('keeps its recorded account: %s', async (_, patch) => {
            const { sort, found, mediaHealth } = setup();
            found.getByPaths.mockResolvedValue([remembered({ ...theirs, path: orphan, ...patch })]);
            mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
            await expect(sort([orphan])).resolves.toEqual([]);
            expect(mediaHealth.placeUntrackedFile.mock.calls[0][0]).toBeNull();
            expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).toEqual(
              expect.objectContaining({ matchOnly: true }),
            );
            expect(found.upsert).not.toHaveBeenCalled();
          });

          it('keeps it also when only its modified time changed and putting back is switched off', async () => {
            const { sort, found, mediaHealth } = setup();
            mediaHealth.careSettings.mockResolvedValue({ putBackFoundFiles: false, clearGonePreviews: true });
            found.getByPaths.mockResolvedValue([remembered({ ...theirs, path: orphan, ...touched })]);
            await expect(sort([orphan])).resolves.toEqual([]);
            expect(found.upsert).not.toHaveBeenCalled();
            expect(found.keepAsModified).toHaveBeenCalledExactlyOnceWith({ path: orphan, sha256, modifiedAt: mtime });
          });

          it('can still be decided after only its modified time changed', async () => {
            const { sort, sut, found, mediaHealth, user } = setup();
            const account = { id: OTHER, storageLabel: null, quotaSizeInBytes: 1, quotaUsageInBytes: 1 };
            user.getList.mockResolvedValue([account]);
            let row = remembered({ ...theirs, path: orphan, outcome: 'needs', reason: 'over-limit', ...touched });
            found.getByPaths.mockImplementation(() => Promise.resolve([row]));
            found.list.mockImplementation(() => Promise.resolve([row]));
            found.keepAsModified.mockImplementation(({ modifiedAt }) => {
              row = { ...row, modifiedAt };
              return Promise.resolve();
            });
            mediaHealth.placeUntrackedFile.mockResolvedValueOnce({ outcome: 'no-match' });

            await sort([orphan]);
            expect(found.keepAsModified).toHaveBeenCalledExactlyOnceWith({ path: orphan, sha256, modifiedAt: mtime });
            expect(found.upsert).not.toHaveBeenCalled();

            await expect(sut.resolve({ reason: 'over-limit' })).resolves.toEqual(expect.objectContaining({ added: 1 }));
            expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ outcome: 'added', ownerId: OTHER }),
            );
          });

          describe('when the recorded account no longer exists', () => {
            const waits = { ...theirs, path: orphan, outcome: 'needs', reason: 'over-limit' } as Partial<FoundFile>;

            it('lets a file that waits join the folder’s group', async () => {
              const { sort, found, mediaHealth, user } = setup();
              user.get.mockResolvedValue(undefined);
              found.getByPaths.mockResolvedValue([remembered(waits)]);
              mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-owner' });
              await sort([orphan]);
              // an account that is only marked as deleted can come back, so it still counts
              expect(user.get).toHaveBeenCalledWith(OTHER, { withDeleted: true });
              expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).not.toHaveProperty('matchOnly');
              expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ outcome: 'needs', reason: 'no-owner', ownerId: null }),
              );
            });

            it.each([
              ['the folder’s group', orphan, null, { outcome: 'no-owner' }, { reason: 'no-owner', ownerId: null }],
              [
                'the folder’s account',
                photo,
                expect.objectContaining({ id: USER }),
                { outcome: 'added', assetId: 'new-asset' },
                { outcome: 'added', ownerId: USER },
              ],
            ])('a decision about it hands it to %s', async (_, path, account, placement, written) => {
              const { sut, found, mediaHealth, user } = setup();
              user.get.mockResolvedValue(undefined);
              found.list.mockResolvedValue([listed({ ...waits, path })]);
              mediaHealth.placeUntrackedFile.mockResolvedValue(placement);
              await sut.resolve({ reason: 'over-limit' });
              expect(mediaHealth.placeUntrackedFile.mock.calls[0][0]).toEqual(account);
              expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).not.toHaveProperty('matchOnly');
              expect(found.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(written));
            });

            it('keeps a spare copy listed as it is', async () => {
              const { sort, found, mediaHealth, user } = setup();
              user.get.mockResolvedValue(undefined);
              found.getByPaths.mockResolvedValue([remembered({ ...theirs, path: orphan })]);
              mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
              await sort([orphan]);
              expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).toEqual(
                expect.objectContaining({ matchOnly: true }),
              );
              expect(found.upsert).not.toHaveBeenCalled();
            });
          });

          it('waits in the folder’s group when it never had an account', async () => {
            const { sort, found, mediaHealth } = setup();
            found.getByPaths.mockResolvedValue([remembered({ path: orphan, ownerId: null })]);
            mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-owner' });
            await sort([orphan]);
            expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).not.toHaveProperty('matchOnly');
            expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ outcome: 'needs', reason: 'no-owner', ownerId: null }),
            );
          });

          it('and sorting it again never loses the recorded account', async () => {
            const { sut, found, mediaHealth, user } = setup();
            user.get.mockResolvedValue({ id: OTHER, quotaSizeInBytes: 1, quotaUsageInBytes: 1 });
            found.get.mockResolvedValue(listed({ ...theirs, path: orphan, outcome: 'left', effectiveOwnerId: OTHER }));
            mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'over-limit' });
            await sut.sortAgain({ user: { id: OTHER } } as never, ID);
            expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ outcome: 'needs', ownerId: OTHER }),
            );
          });
        });

        it('when it is sorted again', async () => {
          const { sut, found, mediaHealth, integrity } = setup();
          found.get.mockResolvedValue(listed({ ...theirs, outcome: 'left', effectiveOwnerId: OTHER }));
          mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
          await expect(sut.sortAgain({ user: { id: OTHER } } as never, ID)).resolves.toEqual(
            expect.objectContaining({ outcome: 'left', ownerId: OTHER }),
          );
          expect(mediaHealth.placeUntrackedFile.mock.calls[0][0]).toEqual(expect.objectContaining({ id: USER }));
          expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).toEqual({
            byPerson: true,
            remembered: true,
            checkOpens: true,
            matchOnly: true,
          });
          expect(found.upsert).not.toHaveBeenCalled();
          expect(integrity.deleteUntrackedByPaths).not.toHaveBeenCalled();
        });

        it('when files that were held back are sorted', async () => {
          const { sut, found, mediaHealth } = setup();
          found.list.mockResolvedValue([listed({ ...theirs, outcome: 'needs', reason: 'asked' })]);
          mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'no-match' });
          await expect(sut.resolve({ reason: 'asked' })).resolves.toEqual(
            expect.objectContaining({ added: 0, waiting: 1 }),
          );
          expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).toEqual(expect.objectContaining({ matchOnly: true }));
          expect(found.upsert).not.toHaveBeenCalled();
        });

        it.each([photo, '/data/upload/5b2e0000-0000-4000-8000-000000000009/aa/bb/IMG_0001.jpg'])(
          'when it changed and cannot be read now: nothing says its contents are others (%s)',
          async (path) => {
            const { sort, found, crypto } = setup();
            crypto.hashFileDigests.mockRejectedValue(Object.assign(new Error('read failed'), { code: 'EIO' }));
            found.getByPaths.mockResolvedValue([
              remembered({ ...theirs, path, modifiedAt: new Date(mtime.getTime() - 1000) }),
            ]);
            await expect(sort([path])).resolves.toEqual([]);
            expect(found.upsert).not.toHaveBeenCalled();
            expect(found.keepAsModified).not.toHaveBeenCalled();
          },
        );

        it('unless its contents are others now', async () => {
          const { sort, found, crypto, mediaHealth } = setup();
          crypto.hashFileDigests.mockResolvedValue({ sha1, sha256: Buffer.alloc(32, 9), sizeInBytes: 10 });
          found.getByPaths.mockResolvedValue([remembered({ ...theirs, modifiedAt: new Date(mtime.getTime() - 1000) })]);
          await expect(sort([photo])).resolves.toEqual([photo]);
          expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).not.toHaveProperty('matchOnly');
          expect(found.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ownerId: USER }));
        });

        it('unless a person picks the account it goes to', async () => {
          const { sut, found, mediaHealth } = setup();
          found.list.mockResolvedValue([listed({ ...theirs, outcome: 'needs', reason: 'no-owner' })]);
          await sut.resolve({ reason: 'no-owner', folder: `/data/upload/${USER}`, ownerId: USER });
          expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).not.toHaveProperty('matchOnly');
        });
      });

      it.each([
        ['unchanged', {}],
        ['the same contents, modified since', { modifiedAt: new Date(mtime.getTime() - 1000) }],
      ])('while putting back is switched off (%s)', async (_, patch) => {
        const { sort, found, mediaHealth } = setup();
        mediaHealth.careSettings.mockResolvedValue({ putBackFoundFiles: false, clearGonePreviews: true });
        found.getByPaths.mockResolvedValue([remembered({ ownerId: OTHER, assetId: 'asset-2', ...patch })]);
        await expect(sort([photo])).resolves.toEqual([]);
        expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
        expect(found.upsert).not.toHaveBeenCalled();
      });

      it('and where its photo was is told only to that account', async () => {
        const { sut, found } = setup();
        const previousPath = '/data/library/other/IMG_3310.jpg';
        const at = '2026-11-12T03:40:00.000Z';
        found.get.mockResolvedValue(
          listed({
            ...placements[0],
            effectiveOwnerId: OTHER,
            steps: [
              { step: 'found', at, facts: { by: 'schedule' } },
              { step: 'back', at, facts: { previousPath } },
            ],
          }),
        );
        const seen = await sut.get(auth, ID);
        expect(seen).toEqual(expect.objectContaining({ viewable: false, previousPath: null }));
        expect(seen.steps).toEqual([
          { step: 'found', at, facts: { by: 'schedule' } },
          { step: 'back', at, facts: {} },
        ]);

        const own = await sut.get({ user: { id: OTHER } } as never, ID);
        expect(own.previousPath).toBe(previousPath);
        expect(own.steps[1].facts).toEqual({ previousPath });
      });

      it('and the answer to sorting it again leaves that out for the person who asked', async () => {
        const { sut, found, mediaHealth } = setup();
        const steps = [{ step: 'back', at: '2026-11-12T03:40:00.000Z', facts: { previousPath: '/secret.jpg' } }];
        found.get
          .mockResolvedValueOnce(listed({ outcome: 'left' }))
          .mockResolvedValue(listed({ ...placements[0], effectiveOwnerId: OTHER, steps }));
        mediaHealth.placeUntrackedFile.mockResolvedValue(placements[0]);
        const answer = await sut.sortAgain(auth, ID);
        expect(answer.previousPath).toBeNull();
        expect(answer.steps[0].facts).toEqual({});
      });

      it('sorts a file in a folder no account owns again for the account it was given to', async () => {
        const { sut, found, mediaHealth, user } = setup();
        user.getList.mockResolvedValue([]);
        found.get.mockResolvedValue(listed({ outcome: 'left' }));
        await sut.sortAgain(auth, ID);
        expect(user.get).toHaveBeenCalledWith(USER, {});
        expect(mediaHealth.placeUntrackedFile.mock.calls[0][0]).toEqual(expect.objectContaining({ id: USER }));
      });
    });

    describe('tidying', () => {
      const GONE = '11111111-2222-4333-8444-555555555555';
      const HERE = '66666666-7777-4888-9999-aaaaaaaaaaaa';
      const gone = `/data/thumbs/${USER}/11/11/${GONE}_preview.jpeg`;
      const video = `/data/encoded-video/${USER}/11/11/${GONE}.mp4`;
      const here = `/data/thumbs/${USER}/66/66/${HERE}_thumbnail.webp`;

      it('clears the previews of photos that are gone, and keeps every other file', async () => {
        const { sort, found, storage, physical } = setup();
        found.existingAssetIds.mockResolvedValue(new Set([HERE]));
        const unknown = `/data/thumbs/${USER}/notes.txt`;
        // named after a person, not a photo: a face picture is never taken for a photo's preview
        const face = `/data/thumbs/${USER}/11/11/${GONE}.jpeg`;
        expect(await sort([gone, video, here, unknown, face])).toEqual([gone, video]);
        expect(physical.deleteUnreferencedPath).toHaveBeenCalledTimes(2);
        expect(storage.unlink.mock.calls.map(([path]) => path)).toEqual([gone, video]);
        expect(found.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ path: gone, outcome: 'tidied', reason: 'preview', assetId: GONE }),
        );
      });

      it('keeps a preview that was written moments ago: its photo may still be arriving', async () => {
        const { sort, storage, mediaHealth } = setup();
        mediaHealth.settledUntrackedFile.mockResolvedValue(null);
        expect(await sort([gone])).toEqual([]);
        expect(storage.unlink).not.toHaveBeenCalled();
      });

      it('clears nothing when clearing previews is switched off', async () => {
        const { sort, storage, mediaHealth } = setup();
        mediaHealth.careSettings.mockResolvedValue({ putBackFoundFiles: true, clearGonePreviews: false });
        expect(await sort([gone, video])).toEqual([]);
        expect(storage.unlink).not.toHaveBeenCalled();
      });

      it('joins an XMP file to the photo of the same name that has none', async () => {
        const { sort, found, asset, job, storage } = setup();
        const xmp = `${photo}.xmp`;
        const lone = `/data/upload/${USER}/3f/9a/other.jpg.xmp`;
        found.assetsWithoutSidecar.mockResolvedValue([{ id: 'asset-1', originalPath: photo }]);
        expect(await sort([xmp, lone])).toEqual([xmp]);
        expect(found.assetsWithoutSidecar).toHaveBeenCalledWith([photo, lone.slice(0, -4)]);
        expect(asset.upsertFile).toHaveBeenCalledExactlyOnceWith({ assetId: 'asset-1', type: 'sidecar', path: xmp });
        expect(job.queue).toHaveBeenCalledWith({ name: 'SidecarCheck', data: { id: 'asset-1' } });
        expect(found.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ path: xmp, outcome: 'tidied', reason: 'sidecar' }),
        );
        expect(storage.unlink).not.toHaveBeenCalled();
      });

      describe('FL-1579: an XMP file named photo.xmp', () => {
        const folder = `/data/upload/${USER}/3f/9a`;
        const xmp = `${folder}/IMG_7731.xmp`;
        const stem = `${folder}/IMG_7731`;

        it('is joined to the one photo in its folder with that name', async () => {
          const { sort, found, asset, job } = setup();
          found.assetsNamed.mockResolvedValue([{ id: 'asset-1', originalPath: photo, stem, hasSidecar: false }]);
          expect(await sort([xmp])).toEqual([xmp]);
          const [stems, endings] = found.assetsNamed.mock.calls[0];
          expect(stems).toEqual([stem]);
          expect(endings).toEqual(expect.arrayContaining(['.jpg', '.JPG', '.heic', '.MOV']));
          expect(asset.upsertFile).toHaveBeenCalledExactlyOnceWith({ assetId: 'asset-1', type: 'sidecar', path: xmp });
          expect(job.queue).toHaveBeenCalledWith({ name: 'SidecarCheck', data: { id: 'asset-1' } });
          expect(found.upsert).toHaveBeenCalledWith(
            expect.objectContaining({ path: xmp, outcome: 'tidied', reason: 'sidecar', assetId: 'asset-1' }),
          );
        });

        it('is left alone when two photos in the folder have that name', async () => {
          const { sort, found, asset } = setup();
          found.assetsNamed.mockResolvedValue([
            { id: 'asset-1', originalPath: photo, stem, hasSidecar: false },
            { id: 'asset-2', originalPath: `${stem}.MOV`, stem, hasSidecar: false },
          ]);
          expect(await sort([xmp])).toEqual([]);
          expect(asset.upsertFile).not.toHaveBeenCalled();
        });

        it('is left alone when the photo has an XMP file of its own', async () => {
          const { sort, found, asset } = setup();
          found.assetsNamed.mockResolvedValue([{ id: 'asset-1', originalPath: photo, stem, hasSidecar: true }]);
          expect(await sort([xmp])).toEqual([]);
          expect(asset.upsertFile).not.toHaveBeenCalled();
        });

        it('is not looked for when photo.jpg.xmp was joined, or the name already ends like a photo', async () => {
          const { sort, found } = setup();
          const full = `${photo}.xmp`;
          const lone = `${folder}/other.jpg.xmp`;
          found.assetsWithoutSidecar.mockResolvedValue([{ id: 'asset-1', originalPath: photo }]);
          expect(await sort([full, lone])).toEqual([full]);
          expect(found.assetsNamed).not.toHaveBeenCalled();
        });

        it('asks the database a few hundred names at a time', async () => {
          const { sort, found } = setup();
          await sort(Array.from({ length: 450 }, (_, index) => `${folder}/IMG_${index}.xmp`));
          expect(found.assetsNamed.mock.calls.map(([stems]) => stems.length)).toEqual([200, 200, 50]);
        });
      });
    });

    describe('review', () => {
      it('adds up the outcomes, what was tidied and the groups that wait', async () => {
        const { sut, found } = setup();
        found.counts.mockResolvedValue([
          { outcome: 'back', reason: null, count: 3, sizeInBytes: 30 },
          { outcome: 'spare', reason: null, count: 2, sizeInBytes: 20 },
          { outcome: 'needs', reason: 'no-owner', count: 4, sizeInBytes: 40 },
          { outcome: 'needs', reason: 'wont-open', count: 1, sizeInBytes: 1 },
          { outcome: 'tidied', reason: 'preview', count: 9, sizeInBytes: 90 },
          { outcome: 'tidied', reason: 'sidecar', count: 5, sizeInBytes: 5 },
        ]);
        found.needsGroups.mockResolvedValue([
          { reason: 'no-owner', ownerId: null, folder: '/data/upload/5b2e', count: 4, sizeInBytes: 40 },
        ]);
        await expect(sut.getSummary()).resolves.toEqual({
          back: 3,
          added: 0,
          spare: 2,
          spareSizeInBytes: 20,
          needs: 5,
          left: 0,
          leftovers: 0,
          leftoverSizeInBytes: 0,
          tidied: { previews: 9, previewSizeInBytes: 90, sidecars: 5 },
          groups: [{ reason: 'no-owner', ownerId: null, folder: '/data/upload/5b2e', count: 4, sizeInBytes: 40 }],
        });
      });

      it('marks another account’s file as not to be shown, and refuses to send it', async () => {
        const { sut, found } = setup();
        found.list.mockResolvedValue([
          listed(),
          listed({ effectiveOwnerId: OTHER }),
          listed({ effectiveOwnerId: null }),
        ]);
        const { items } = await sut.list(auth, { outcome: 'spare' });
        expect(items.map(({ viewable }) => viewable)).toEqual([true, false, true]);

        found.get.mockResolvedValue(listed({ effectiveOwnerId: OTHER }));
        await expect(sut.getFile(auth, ID)).rejects.toThrow('another account');
        await expect(sut.undo(auth, ID)).rejects.toThrow('another account');
        found.get.mockResolvedValue(listed());
        await expect(sut.getFile(auth, ID)).resolves.toEqual(expect.objectContaining({ path: photo }));
      });

      it('does not list a tidied file as a found file', async () => {
        const { sut, found } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'tidied', reason: 'preview' }));
        await expect(sut.get(auth, ID)).rejects.toThrow('not found');
      });
    });

    describe('undo', () => {
      it('points a photo that was put back at its old path again and leaves the file alone', async () => {
        const { sut, found, physical, storage } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'back', previousPath: '/data/library/taylor/IMG_3310.jpg' }));
        await sut.undo(auth, ID);
        expect(physical.revertRestoredOriginal).toHaveBeenCalledExactlyOnceWith(
          { assetId: 'asset-1', foundPath: photo, previousPath: '/data/library/taylor/IMG_3310.jpg' },
          'trx',
        );
        expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            path: photo,
            outcome: 'left',
            steps: expect.arrayContaining([expect.objectContaining({ step: 'undone', facts: { was: 'back' } })]),
          }),
          'trx',
        );
        expect(found.upsert.mock.calls[0][0]).not.toHaveProperty('id');
        expect(storage.unlink).not.toHaveBeenCalled();
      });

      it('says so when the photo has changed since', async () => {
        const { sut, found, physical } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'back', previousPath: '/data/library/taylor/IMG_3310.jpg' }));
        physical.revertRestoredOriginal.mockResolvedValue(false);
        await expect(sut.undo(auth, ID)).rejects.toThrow('changed since');
        expect(found.upsert).not.toHaveBeenCalled();
      });

      describe.each(['back', 'added'] as const)(
        'FL-2465: a file that was %s and that another photo uses',
        (outcome) => {
          const refusal = async (usedBy?: { id: string; name: string }) => {
            const context = setup();
            context.found.get.mockResolvedValue(
              listed({ outcome, previousPath: outcome === 'back' ? '/data/library/taylor/IMG_3310.jpg' : null }),
            );
            context.asset.getById.mockResolvedValue({ id: 'asset-1', originalPath: photo, checksum: sha256 });
            context.physical.revertRestoredOriginal.mockResolvedValue(false);
            context.physical.isOriginalShared.mockResolvedValue(true);
            context.physical.getOwnOriginalSharer.mockResolvedValue(usedBy);
            const error = await context.sut.undo(auth, ID).catch((error: unknown) => error);
            expect(error).toBeInstanceOf(ConflictException);
            expect(context.found.upsert).not.toHaveBeenCalled();
            expect(context.asset.updateAll).not.toHaveBeenCalled();
            expect(context.job.queue).not.toHaveBeenCalled();
            return (error as ConflictException).getResponse() as Record<string, unknown>;
          };

          it('says which photo when it is the person’s own', async () => {
            const usedBy = { id: 'asset-2', name: 'IMG_9001.jpg' };
            await expect(refusal(usedBy)).resolves.toEqual({
              message: 'Another photo uses the same file',
              code: 'original_shared',
              usedBy,
            });
          });

          it('says no more than that for any other photo', async () => {
            await expect(refusal()).resolves.toEqual({
              message: 'Another photo uses the same file',
              code: 'original_shared',
            });
          });
        },
      );

      it('FL-2465: does not blame another photo when the photo itself moved on', async () => {
        const { sut, found, physical, asset } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'back', previousPath: '/data/library/taylor/IMG_3310.jpg' }));
        asset.getById.mockResolvedValue({ id: 'asset-1', originalPath: '/data/elsewhere.jpg', checksum: sha1 });
        physical.revertRestoredOriginal.mockResolvedValue(false);
        physical.isOriginalShared.mockResolvedValue(true);
        await expect(sut.undo(auth, ID)).rejects.toThrow('changed since');
      });

      describe('FL-2458: a photo whose file the storage template moved since it was put back', () => {
        const previousPath = '/data/library/taylor/IMG_3310.jpg';
        const moved = '/data/library/taylor/2018/08/IMG_7731.JPG';
        const arrange = (current: Record<string, unknown>, present: string[]) => {
          const context = setup();
          context.found.get.mockResolvedValue(listed({ outcome: 'back', previousPath }));
          context.asset.getById.mockResolvedValue({ id: 'asset-1', originalPath: moved, checksum: sha256, ...current });
          context.storage.checkFileExists.mockImplementation((path) => Promise.resolve(present.includes(path)));
          return context;
        };

        it('is missing again, and the file is left alone where it is now', async () => {
          const { sut, found, physical, storage } = arrange({}, [moved]);
          await sut.undo(auth, ID);
          expect(physical.revertRestoredOriginal).toHaveBeenCalledExactlyOnceWith(
            { assetId: 'asset-1', foundPath: moved, previousPath },
            'trx',
          );
          expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ path: moved, outcome: 'left', assetId: 'asset-1', previousPath }),
            'trx',
          );
          expect(found.upsert.mock.calls[0][0].steps.at(-1)).toEqual(
            expect.objectContaining({ step: 'undone', facts: { was: 'back', foundAt: photo, movedTo: moved } }),
          );
          expect(found.delete).toHaveBeenCalledExactlyOnceWith(ID, 'trx');
          expect(storage.unlink).not.toHaveBeenCalled();
        });

        it('points where the file was found when the file was moved to where the photo pointed before', async () => {
          const { sut, found, physical } = arrange({ originalPath: previousPath }, [previousPath]);
          await sut.undo(auth, ID);
          expect(physical.revertRestoredOriginal).toHaveBeenCalledExactlyOnceWith(
            { assetId: 'asset-1', foundPath: previousPath, previousPath: photo },
            'trx',
          );
          expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ path: previousPath, outcome: 'left', previousPath: photo }),
            'trx',
          );
        });

        it.each([
          ['the found file is still where it was found', {}, [photo, moved]],
          ['the photo’s file has other contents', { checksum: Buffer.alloc(32, 9) }, [moved]],
          ['the photo’s file is gone', {}, []],
        ])('is not taken for that when %s', async (_, current, present) => {
          const { sut, physical, found } = arrange(current, present);
          // as the database answers when the photo no longer uses the found file
          physical.revertRestoredOriginal.mockImplementation(({ foundPath }) => Promise.resolve(foundPath === moved));
          await expect(sut.undo(auth, ID)).rejects.toThrow('changed since');
          expect(found.upsert).not.toHaveBeenCalled();
        });

        it('is not changed when the file cannot be looked at', async () => {
          const { sut, physical, storage } = arrange({}, [moved]);
          storage.stat.mockRejectedValue(new Error('EIO'));
          await expect(sut.undo(auth, ID)).rejects.toThrow('EIO');
          expect(physical.revertRestoredOriginal).not.toHaveBeenCalled();
        });

        it('is left as it is once it is Locked', async () => {
          const { sut, physical } = arrange({ isLocked: true }, [moved]);
          await expect(sut.undo(auth, ID)).rejects.toThrow('Locked now');
          expect(physical.revertRestoredOriginal).not.toHaveBeenCalled();
        });
      });

      it('takes an added photo out of the library and keeps its file on the drive', async () => {
        const { sut, found, asset, job, storage } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'added' }));
        asset.getById.mockResolvedValue({ id: 'asset-1', originalPath: photo });
        await sut.undo(auth, ID);
        expect(asset.updateAll).toHaveBeenCalledWith(['asset-1'], expect.objectContaining({ status: 'deleted' }));
        expect(job.queue).toHaveBeenCalledExactlyOnceWith({
          name: 'AssetDelete',
          data: { id: 'asset-1', deleteOnDisk: false },
        });
        expect(found.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: photo, outcome: 'left' }));
        expect(storage.unlink).not.toHaveBeenCalled();
      });

      it('leaves the file alone where the photo’s file was moved to', async () => {
        const { sut, found, asset } = setup();
        const moved = '/data/library/taylor/2018/08/IMG_7731.JPG';
        found.get.mockResolvedValue(listed({ outcome: 'added' }));
        asset.getById.mockResolvedValue({ id: 'asset-1', originalPath: moved });
        await sut.undo(auth, ID);
        expect(found.upsert.mock.calls.map(([row]) => [row.path, row.outcome])).toEqual([[moved, 'left']]);
        expect(found.upsert.mock.calls[0][0].steps.at(-1)).toEqual(
          expect.objectContaining({ step: 'undone', facts: { was: 'added', foundAt: photo, movedTo: moved } }),
        );
      });

      it('FL-2054: keeps one row for a moved file, so the summary does not count it twice', async () => {
        const { sut, found, asset } = setup();
        const moved = '/data/library/taylor/2026/2026-12-10/IMG_3109+1.jpg';
        found.get.mockResolvedValue(listed({ outcome: 'added' }));
        asset.getById.mockResolvedValue({ id: 'asset-1', originalPath: moved });
        await sut.undo(auth, ID);
        expect(found.delete).toHaveBeenCalledExactlyOnceWith(ID);
        expect(found.upsert).not.toHaveBeenCalledWith(expect.objectContaining({ path: photo }));
      });

      it('has nothing to undo for a spare copy', async () => {
        const { sut, found } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'spare' }));
        await expect(sut.undo(auth, ID)).rejects.toThrow('Nothing was done');
      });

      it('FL-1579: answers with the file that is left on the drive when the photo’s file was moved', async () => {
        const { sut, found, asset } = setup();
        const moved = '/data/library/taylor/2018/08/IMG_7731.JPG';
        const MOVED_ID = '0194d6a5-7a6e-7c2a-9cb4-0a1c2d3e4f77';
        found.get.mockImplementation((id: string) =>
          Promise.resolve(
            id === MOVED_ID ? listed({ id: MOVED_ID, path: moved, outcome: 'left' }) : listed({ outcome: 'added' }),
          ),
        );
        found.getByPaths.mockResolvedValue([remembered({ id: MOVED_ID, path: moved, outcome: 'left' })]);
        asset.getById.mockResolvedValue({ id: 'asset-1', originalPath: moved });
        await expect(sut.undo(auth, ID)).resolves.toEqual(expect.objectContaining({ id: MOVED_ID, path: moved }));
        expect(found.getByPaths).toHaveBeenCalledWith([moved]);
      });
    });

    describe('FL-1579: sorting a left file again', () => {
      const left = (patch: Record<string, unknown> = {}) =>
        listed({ outcome: 'left', steps: [{ step: 'undone', at: '2026-11-12T04:00:00.000Z' }], ...patch });

      it('places the file as a new one would be, from the contents that were read, and says so', async () => {
        const { sut, found, mediaHealth, crypto, integrity } = setup();
        found.get.mockResolvedValue(left({ assetId: null }));
        await sut.sortAgain(auth, ID);
        expect(crypto.hashFileDigests).not.toHaveBeenCalled();
        expect(mediaHealth.placeUntrackedFile).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: USER }),
          photo,
          mtime,
          { sha1, sha256, sizeInBytes: 10 },
          0,
          { byPerson: true, remembered: true, checkOpens: true },
        );
        expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            path: photo,
            outcome: 'added',
            reason: null,
            assetId: 'new-asset',
            steps: [
              expect.objectContaining({ step: 'undone' }),
              expect.objectContaining({ step: 'again' }),
              expect.objectContaining({ step: 'added' }),
            ],
          }),
        );
        expect(found.upsert.mock.calls[0][0]).not.toHaveProperty('id');
        expect(integrity.deleteUntrackedByPaths).toHaveBeenCalledExactlyOnceWith([photo]);
      });

      it('puts it back under the photo that is missing again, with where that photo pointed', async () => {
        const { sut, found, mediaHealth } = setup();
        const row = left();
        found.get.mockResolvedValue(row);
        mediaHealth.placeUntrackedFile.mockResolvedValue({
          outcome: 'back',
          assetId: 'asset-1',
          previousPath: '/data/library/taylor/IMG_3310.jpg',
        });
        await sut.sortAgain(auth, ID);
        expect(found.upsertSorted).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            outcome: 'back',
            assetId: 'asset-1',
            previousPath: '/data/library/taylor/IMG_3310.jpg',
          }),
          row,
          // in the restore's own transaction
          'trx',
        );
      });

      it('lets a file that still cannot be added wait, and keeps it on the list of files in no library', async () => {
        const { sut, found, mediaHealth, integrity } = setup();
        found.get.mockResolvedValue(left({ assetId: null }));
        mediaHealth.placeUntrackedFile.mockResolvedValue({ outcome: 'over-limit' });
        await sut.sortAgain(auth, ID);
        expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ outcome: 'needs', reason: 'over-limit', assetId: null }),
        );
        expect(integrity.deleteUntrackedByPaths).not.toHaveBeenCalled();
      });

      it('is only for a file that was left alone', async () => {
        const { sut, found, mediaHealth } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'spare' }));
        await expect(sut.sortAgain(auth, ID)).rejects.toThrow('left alone');
        expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
      });

      it('refuses another account’s file', async () => {
        const { sut, found, mediaHealth } = setup();
        found.get.mockResolvedValue(left({ effectiveOwnerId: OTHER }));
        await expect(sut.sortAgain(auth, ID)).rejects.toThrow('another account');
        expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
      });

      it('refuses a file that changed since it was read', async () => {
        const { sut, found, storage, mediaHealth } = setup();
        found.get.mockResolvedValue(left());
        storage.stat.mockResolvedValue(stat({ size: 11 }));
        await expect(sut.sortAgain(auth, ID)).rejects.toThrow('changed or is gone');
        expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
      });

      it('waits while the photo it was is still leaving the library', async () => {
        const { sut, found, asset, mediaHealth } = setup();
        found.get.mockResolvedValue(left());
        asset.getById.mockResolvedValue({ id: 'asset-1', status: 'deleted' });
        await expect(sut.sortAgain(auth, ID)).rejects.toThrow('still leaving');
        expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
      });
    });

    describe('FL-1579: downloading the files that won’t open', () => {
      const broken = (name: string, patch: Record<string, unknown> = {}) =>
        listed({
          id: name,
          path: `/data/upload/${USER}/3f/9a/${name}`,
          outcome: 'needs',
          reason: 'wont-open',
          assetId: null,
          ...patch,
        });
      const zip = () => {
        const archive = {
          stream: { destroy: vi.fn() },
          addFile: vi.fn(),
          finalize: vi.fn().mockResolvedValue(undefined),
        };
        return archive;
      };

      it('sends the files the person asking may see, each under a name of its own', async () => {
        const { sut, found, storage } = setup();
        const archive = zip();
        storage.createZipStream.mockReturnValue(archive);
        storage.checkFileExists.mockResolvedValue(true);
        found.list.mockResolvedValue([
          broken('a.jpg'),
          broken('theirs.jpg', { effectiveOwnerId: OTHER }),
          broken('a.jpg', { path: `/data/upload/${USER}/00/11/a.jpg` }),
          broken('nobody.jpg', { effectiveOwnerId: null }),
        ]);
        await expect(sut.downloadWontOpen(auth, { ownerId: USER })).resolves.toBe(archive.stream);
        expect(found.list).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ outcome: 'needs', reason: 'wont-open', ownerId: USER, folder: undefined }),
        );
        expect(archive.addFile.mock.calls).toEqual([
          [`/data/upload/${USER}/3f/9a/a.jpg`, 'a.jpg'],
          [`/data/upload/${USER}/00/11/a.jpg`, 'a+1.jpg'],
          [`/data/upload/${USER}/3f/9a/nobody.jpg`, 'nobody.jpg'],
        ]);
        expect(archive.finalize).toHaveBeenCalledOnce();
        // the file check never asks about another account's file
        expect(storage.checkFileExists.mock.calls.map(([path]) => path)).not.toContain(
          `/data/upload/${USER}/3f/9a/theirs.jpg`,
        );
      });

      it('leaves out a file that cannot be read, and says so when none can be sent', async () => {
        const { sut, found, storage } = setup();
        storage.checkFileExists.mockResolvedValue(false);
        found.list.mockResolvedValue([broken('a.jpg')]);
        await expect(sut.downloadWontOpen(auth, {})).rejects.toThrow('None of these files');
        expect(storage.createZipStream).not.toHaveBeenCalled();
      });
    });

    describe('decisions', () => {
      const orphan = '/data/upload/5b2e/3f/9a/IMG_0001.jpg';
      const waiting = (patch: Record<string, unknown> = {}) =>
        listed({ path: orphan, outcome: 'needs', reason: 'no-owner', ownerId: null, assetId: null, ...patch });

      it('needs the folder and the account for files no account owns', async () => {
        const { sut } = setup();
        await expect(sut.resolve({ reason: 'no-owner' })).rejects.toThrow('Choose the folder');
        await expect(sut.resolve({ reason: 'no-owner', folder: '/data/upload/5b2e', ownerId: OTHER })).rejects.toThrow(
          'not on this server',
        );
      });

      it('adds a folder’s files to the chosen account without reading them again', async () => {
        const { sut, found, mediaHealth, crypto, integrity } = setup();
        found.list.mockResolvedValue([waiting()]);
        const result = await sut.resolve({ reason: 'no-owner', folder: '/data/upload/5b2e', ownerId: USER });
        expect(found.list).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: 'needs', reason: 'no-owner', folder: '/data/upload/5b2e' }),
        );
        expect(crypto.hashFileDigests).not.toHaveBeenCalled();
        expect(mediaHealth.placeUntrackedFile).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: USER }),
          orphan,
          mtime,
          { sha1, sha256, sizeInBytes: 10 },
          0,
          { ignoreQuota: false, byPerson: true, remembered: true, checkOpens: true },
        );
        expect(found.upsert).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            path: orphan,
            outcome: 'added',
            reason: null,
            ownerId: USER,
            assetId: 'new-asset',
          }),
        );
        expect(integrity.deleteUntrackedByPaths).toHaveBeenCalledWith([orphan]);
        expect(result).toEqual({ back: 0, added: 1, spare: 0, waiting: 0, skipped: 0, nextCursor: null });
      });

      it('FL-2463: never records an unmatched file in a soft-deleted account folder as nobody’s', async () => {
        const { sut, found, mediaHealth, user } = setup();
        const deleting = 'a1b2c3d4-0000-4000-8000-000000000005';
        const deletingPath = `/data/upload/${deleting}/3f/9a/IMG_9001.JPG`;
        user.getList.mockResolvedValue([
          {
            id: deleting,
            storageLabel: null,
            quotaSizeInBytes: null,
            quotaUsageInBytes: 0,
            deletedAt: new Date('2026-12-20T00:00:00.000Z'),
          },
        ]);
        await sut.onUntrackedFound({ paths: [deletingPath], placed: [] });
        expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
        expect(found.upsert).not.toHaveBeenCalled();
      });

      it('FL-2463: sortAgain and resolve use upsertSorted so a newer Undo is not overwritten', async () => {
        const { sut, found, mediaHealth, integrity } = setup();
        const row = waiting({ revision: '42' });
        found.list.mockResolvedValue([row]);
        found.upsertSorted.mockResolvedValue(false);
        const result = await sut.resolve({ reason: 'no-owner', folder: '/data/upload/5b2e', ownerId: USER });
        expect(found.upsertSorted).toHaveBeenCalledWith(expect.objectContaining({ path: orphan }), row);
        expect(integrity.deleteUntrackedByPaths).not.toHaveBeenCalled();
        expect(result.skipped).toBe(1);
        expect(mediaHealth.placeUntrackedFile).toHaveBeenCalledOnce();
      });

      it('adds over an account’s storage limit only when told to', async () => {
        const { sut, found, mediaHealth } = setup();
        found.list.mockResolvedValue([waiting({ reason: 'over-limit', ownerId: USER })]);
        await sut.resolve({ reason: 'over-limit', ownerId: USER });
        expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).toEqual({
          byPerson: true,
          remembered: true,
          ignoreQuota: true,
          checkOpens: true,
        });
      });

      it('FL-2458: keeps the storage limit of the folder’s account when the account that was decided about is gone', async () => {
        const { sut, found, mediaHealth, user } = setup();
        user.get.mockResolvedValue(undefined);
        found.list.mockResolvedValue([waiting({ path: photo, reason: 'over-limit', ownerId: OTHER })]);
        await sut.resolve({ reason: 'over-limit', ownerId: OTHER });
        expect(mediaHealth.placeUntrackedFile.mock.calls[0][0]).toEqual(expect.objectContaining({ id: USER }));
        expect(mediaHealth.placeUntrackedFile.mock.calls[0][5]).toEqual(
          expect.objectContaining({ ignoreQuota: false }),
        );
      });

      it('skips a file that changed since it was read', async () => {
        const { sut, found, mediaHealth, storage } = setup();
        found.list.mockResolvedValue([waiting()]);
        storage.stat.mockResolvedValue(stat({ size: 11 }));
        const result = await sut.resolve({ reason: 'no-owner', folder: '/data/upload/5b2e', ownerId: USER });
        expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
        expect(result.skipped).toBe(1);
      });
    });

    describe('deleting spare copies', () => {
      const original = '/data/library/taylor/2019/03/IMG_2041.jpg';
      const copy = { id: 'asset-1', deletedAt: null, status: 'active', originalPath: original };

      it('deletes a copy once the photo it copies is read again and opens', async () => {
        const { sut, found, asset, mediaIntegrity, storage, integrity } = setup();
        found.list.mockResolvedValue([listed()]);
        asset.getByChecksumsForAnyOwner.mockResolvedValue([copy]);
        const result = await sut.deleteSpares({});
        expect(mediaIntegrity.validate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ path: original, deep: true, expected: { sha1, sha256, sizeInBytes: 10 } }),
        );
        expect(storage.unlink).toHaveBeenCalledExactlyOnceWith(photo);
        expect(found.delete).toHaveBeenCalledWith(ID);
        expect(integrity.deleteUntrackedByPaths).toHaveBeenCalledWith([photo]);
        expect(result).toEqual({ deleted: 1, freedBytes: 10, kept: 0, nextCursor: null });
      });

      it.each([
        [
          'the photo it copies does not open',
          (mocks: ReturnType<typeof setup>) => mocks.mediaIntegrity.validate.mockResolvedValue({ status: 'corrupt' }),
        ],
        [
          'the file of the photo it copies is encrypted',
          (mocks: ReturnType<typeof setup>) => mocks.mediaIntegrity.validate.mockResolvedValue({ status: 'encrypted' }),
        ],
        [
          'the file of the photo it copies is missing',
          (mocks: ReturnType<typeof setup>) => mocks.mediaIntegrity.validate.mockResolvedValue({ status: 'missing' }),
        ],
        [
          'no photo in a library has its contents',
          (mocks: ReturnType<typeof setup>) => mocks.asset.getByChecksumsForAnyOwner.mockResolvedValue([]),
        ],
        [
          'the only photo with its contents is in the Trash',
          (mocks: ReturnType<typeof setup>) =>
            mocks.asset.getByChecksumsForAnyOwner.mockResolvedValue([
              { ...copy, deletedAt: new Date(), status: 'trashed' },
            ]),
        ],
        [
          'a photo uses this very file now',
          (mocks: ReturnType<typeof setup>) => mocks.integrity.getTrackedPaths.mockResolvedValue([{ path: photo }]),
        ],
        [
          'the copy changed since it was read',
          (mocks: ReturnType<typeof setup>) => mocks.storage.stat.mockResolvedValue(stat({ size: 11 })),
        ],
      ])('keeps a copy when %s', async (_name, arrange) => {
        const mocks = setup();
        mocks.found.list.mockResolvedValue([listed()]);
        mocks.asset.getByChecksumsForAnyOwner.mockResolvedValue([copy]);
        arrange(mocks);
        const result = await mocks.sut.deleteSpares({});
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
        expect(mocks.found.delete).not.toHaveBeenCalled();
        expect(result).toEqual({ deleted: 0, freedBytes: 0, kept: 1, nextCursor: null });
      });
    });

    describe('FL-2468: leftover XMP files', () => {
      const folder = `/data/library/taylor/2017/10`;
      const exactXmp = `${folder}/DSC_1180.NEF.xmp`;
      const bareXmp = `${folder}/DSC_1181.xmp`;

      it('records unmatched XMP files as leftovers with their folder owner', async () => {
        const { sort, found, storage } = setup();
        storage.readdir.mockResolvedValue(['DSC_1180.NEF.xmp', 'DSC_1181.xmp']);
        await sort([exactXmp, bareXmp]);

        expect(found.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ path: exactXmp, outcome: 'leftover', ownerId: USER, sizeInBytes: 10 }),
        );
        expect(found.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ path: bareXmp, outcome: 'leftover', ownerId: USER, sizeInBytes: 10 }),
        );
      });

      it('does not mark an XMP file as leftover when a photo of that name is in the library (Trash or missing included)', async () => {
        const { sort, found } = setup();
        found.anyAssetsAtPaths.mockResolvedValue(new Set([`${folder}/DSC_1180.NEF`]));
        found.anyAssetsNamed.mockResolvedValue(new Set([`${folder}/DSC_1181`]));
        await sort([exactXmp, bareXmp]);

        expect(found.upsert).not.toHaveBeenCalled();
        expect(found.deleteByPaths).toHaveBeenCalledWith([exactXmp, bareXmp], 'leftover');
      });

      it('does not mark an XMP file as leftover when a photo of that name sits beside it on the drive', async () => {
        const { sort, found, storage } = setup();
        storage.readdir.mockResolvedValue(['DSC_1180.NEF', 'DSC_1180.NEF.xmp', 'DSC_1181.JPG', 'DSC_1181.xmp']);
        await sort([exactXmp, bareXmp]);

        expect(found.upsert).not.toHaveBeenCalled();
        expect(found.deleteByPaths).toHaveBeenCalledWith([exactXmp, bareXmp], 'leftover');
      });

      it('fails closed when the folder cannot be read on disk', async () => {
        const { sort, found, storage } = setup();
        storage.readdir.mockRejectedValue(new Error('EACCES'));
        await sort([exactXmp]);

        expect(found.upsert).not.toHaveBeenCalled();
      });

      it('deleteLeftovers removes unmatched XMP files after rechecking at that moment', async () => {
        const { sut, found, storage, physical, integrity } = setup();
        const row = listed({ id: 'leftover-1', path: exactXmp, outcome: 'leftover', sizeInBytes: '10' });
        found.list.mockResolvedValue([row]);
        storage.readdir.mockResolvedValue(['DSC_1180.NEF.xmp']);

        const result = await sut.deleteLeftovers({});

        expect(physical.deleteUnreferencedPath).toHaveBeenCalledExactlyOnceWith(exactXmp, expect.any(Function));
        expect(storage.unlink).toHaveBeenCalledExactlyOnceWith(exactXmp);
        expect(found.delete).toHaveBeenCalledExactlyOnceWith('leftover-1');
        expect(integrity.deleteUntrackedByPaths).toHaveBeenCalledWith([exactXmp]);
        expect(result).toEqual({ deleted: 1, freedBytes: 10, kept: 0, nextCursor: null });
      });

      it('deleteLeftovers keeps any file when a photo turned up in the library or on disk, and never deletes a photo', async () => {
        const { sut, found, storage } = setup();
        const photoRow = listed({ id: 'not-xmp', path: photo, outcome: 'leftover', sizeInBytes: '10' });
        const matchedDb = listed({ id: 'db-match', path: exactXmp, outcome: 'leftover', sizeInBytes: '10' });
        const matchedDisk = listed({ id: 'disk-match', path: bareXmp, outcome: 'leftover', sizeInBytes: '10' });
        found.list.mockResolvedValue([photoRow, matchedDb, matchedDisk]);
        found.anyAssetsAtPaths.mockResolvedValue(new Set([`${folder}/DSC_1180.NEF`]));
        storage.readdir.mockResolvedValue(['DSC_1181.NEF', 'DSC_1181.xmp']);

        const result = await sut.deleteLeftovers({});

        expect(storage.unlink).not.toHaveBeenCalled();
        expect(found.delete).not.toHaveBeenCalled();
        expect(result).toEqual({ deleted: 0, freedBytes: 0, kept: 3, nextCursor: null });
      });
    });

    describe('addToLibrary (FL-2466)', () => {
      it('adds one Left Alone file directly to the library, skipping matching', async () => {
        const { sut, found, mediaHealth, integrity } = setup();
        found.get
          .mockResolvedValueOnce(listed({ outcome: 'left', assetId: null, previousPath: null }))
          .mockResolvedValueOnce(listed({ outcome: 'added', assetId: 'new-asset', previousPath: null }));
        mediaHealth.addUntrackedFile.mockResolvedValue({ outcome: 'added', assetId: 'new-asset' });

        const result = await sut.addToLibrary(auth, ID);

        expect(mediaHealth.addUntrackedFile).toHaveBeenCalledWith(expect.objectContaining({ id: USER }), photo, mtime, {
          sha1,
          sha256,
          sizeInBytes: 10,
        });
        expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
        expect(found.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            outcome: 'added',
            assetId: 'new-asset',
            previousPath: null,
          }),
        );
        expect(integrity.deleteUntrackedByPaths).toHaveBeenCalledWith([photo]);
        expect(result.outcome).toBe('added');
      });

      it.each([
        ['changed', 'The file has changed or is gone since it was read'],
        ['locked', 'This file belongs to a Locked photo'],
        ['already-tracked', 'This file is already a photo in the library'],
        ['duplicate', 'A photo with the same contents is already in this library'],
        ['wont-open', 'This file will not open as a photo or video'],
        ['over-limit', 'This account does not have enough storage for this file'],
      ] as const)('refuses addToLibrary when addUntrackedFile returns %s', async (outcome, message) => {
        const { sut, found, mediaHealth } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'left', assetId: null, previousPath: null }));
        mediaHealth.addUntrackedFile.mockResolvedValue({ outcome });

        await expect(sut.addToLibrary(auth, ID)).rejects.toThrow(message);
        expect(found.upsert).not.toHaveBeenCalled();
      });

      it('refuses addToLibrary when the file is already tracked on disk', async () => {
        const { sut, found, integrity } = setup();
        found.get.mockResolvedValue(listed({ outcome: 'left', assetId: null, previousPath: null }));
        integrity.getTrackedPaths.mockResolvedValue([{ path: photo }]);

        await expect(sut.addToLibrary(auth, ID)).rejects.toThrow('This file is already a photo in the library');
      });
    });

    describe('account being deleted (FL-2466 / FL-2463)', () => {
      it('skips an unmatched file in the folder of an account being deleted instead of recording it as nobody’s', async () => {
        const { sut, user, found, mediaHealth } = setup();
        user.getList.mockResolvedValue([
          { id: USER, storageLabel: 'taylor', quotaSizeInBytes: null, quotaUsageInBytes: 0, deletedAt: new Date() },
        ]);
        const placed: string[] = [];

        await sut.onUntrackedFound({ paths: [photo], placed });

        expect(mediaHealth.placeUntrackedFile).not.toHaveBeenCalled();
        expect(found.upsert).not.toHaveBeenCalled();
        expect(placed).toEqual([]);
      });
    });
  });
});
