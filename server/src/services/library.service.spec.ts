import { BadRequestException, ConflictException } from '@nestjs/common';
import { Dirent, Stats } from 'node:fs';
import { vitest } from 'vitest';
import type { LibraryRemovalCounts } from 'src/repositories/library.repository.js';
import type { WatchEvents } from 'src/repositories/storage.repository.js';
import type { ILibraryFileJob } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { type SystemConfig, defaults } from 'src/dtos/config.dto.js';
import * as libraryDtoMod from 'src/dtos/library.dto.js';
import {
  AdminAuditAction,
  AssetType,
  CronJob,
  FrameleafWorker,
  JobName,
  JobStatus,
  LibraryImportPathReason,
  LibraryThumbnailMode,
  UserStatus,
} from 'src/enum.js';
import * as libraryServiceMod from 'src/services/library.service.js';
import { SCHEDULE_LOCK_INTERVAL_MS } from 'src/utils/schedule-lock.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import * as authStubMod from 'test/fixtures/auth.stub.js';
import * as systemConfigStubMod from 'test/fixtures/system-config.stub.js';
import * as storageMockMod from 'test/repositories/storage.repository.mock.js';
import { factory, newUuid } from 'test/small.factory.js';
import { type ServiceMocks, makeStream, newTestService } from 'test/utils.js';

const { mapLibrary } = libraryDtoMod;
const { LibraryService } = libraryServiceMod;
const { AssetFactory } = assetFactoryMod;
const { authStub } = authStubMod;
const { systemConfigStub } = systemConfigStubMod;
const { makeMockWatcher } = storageMockMod;
const removalCounts = (counts: Partial<LibraryRemovalCounts> = {}): LibraryRemovalCounts => ({
  photos: 0,
  videos: 0,
  usage: 0,
  offline: 0,
  albums: 0,
  sharedLinks: 0,
  faces: 0,
  all: 0,
  ...counts,
});
describe('LibraryService', runLibraryServiceSpecs);
function runLibraryServiceSpecs() {
  let sut!: InstanceType<typeof LibraryService>;
  let mocks!: ServiceMocks;
  beforeEach(resetLibraryMocks);
  function resetLibraryMocks() {
    const harness = createLibraryHarness();
    sut = harness.sut;
    mocks = harness.mocks;
  }
  function getCtx() {
    return { service: sut, deps: mocks };
  }
  describe('configuration bootstrap (onConfigInit)', runConfigInitWall);
  function runConfigInitWall() {
    it('takes the schedule over when its lock is free, and works only while it holds it', async () => {
      vi.useFakeTimers();
      mocks.cron.create.mockReturnValue();
      mocks.job.queue.mockResolvedValue();
      const close = vi.fn().mockResolvedValue(undefined);
      const library = factory.library({ importPaths: ['/foo'] });
      mocks.library.getAll.mockResolvedValue([library]);
      mocks.library.get.mockResolvedValue(library);
      mocks.storage.watch.mockImplementation(makeMockWatcher({ close }));
      try {
        mocks.database.tryLock.mockResolvedValue(false);
        await sut.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
        expect(mocks.cron.create).not.toHaveBeenCalled();

        mocks.database.tryLock.mockResolvedValue(true);
        await vi.advanceTimersByTimeAsync(SCHEDULE_LOCK_INTERVAL_MS);
        expect(mocks.cron.create).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: CronJob.LibraryScan }),
        );
        // the folders are watched from then on
        expect(mocks.storage.watch).toHaveBeenCalledTimes(1);
        expect(close).not.toHaveBeenCalled();

        const { onTick } = mocks.cron.create.mock.calls[0][0];
        mocks.database.holdsLock.mockResolvedValue(true);
        mocks.job.queue.mockClear();
        onTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: JobName.LibraryScanQueueAll }),
        );

        mocks.database.holdsLock.mockResolvedValue(false);
        mocks.database.tryLock.mockResolvedValue(false);
        onTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.job.queue).toHaveBeenCalledTimes(1);
        // the server that holds the lock watches them now
        expect(close).toHaveBeenCalledTimes(1);

        await sut.onShutdown();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  }
  describe('file ingestion (handleSyncFiles)', runSyncFilesWall);
  function runSyncFilesWall() {
    beforeEach(prepareStatMock);
    function prepareStatMock() {
      mocks.storage.stat.mockResolvedValue(sampleFileStat());
    }
    it('should not import a file whose real path is in the media storage (FL-78)', async () => {
      const library = factory.library();
      mocks.library.get.mockResolvedValue(library);
      mocks.storage.realpath.mockResolvedValue(`${StorageCore.getMediaLocation()}/upload/someone/photo.jpg`);
      mocks.asset.createAll.mockResolvedValue([]);

      await sut.handleSyncFiles({ libraryId: library.id, paths: ['/mnt/user1/linked/photo.jpg'] });

      expect(mocks.asset.createAll).toHaveBeenCalledWith([]);
    });

    it("should not import into a deleted account's library (FL-78)", async () => {
      const library = factory.library();
      mocks.library.get.mockResolvedValue(library);
      mocks.user.get.mockResolvedValue(UserFactory.create({ deletedAt: new Date(), status: UserStatus.Deleted }));

      await expect(sut.handleSyncFiles({ libraryId: library.id, paths: ['/mnt/user1/photo.jpg'] })).resolves.toBe(
        JobStatus.Skipped,
      );
      expect(mocks.asset.createAll).not.toHaveBeenCalled();
    });

    it('adds nothing while an administrator has paused the owner’s uploads (FL-538)', async () => {
      const library = factory.library();
      mocks.library.get.mockResolvedValue(library);
      mocks.user.get.mockResolvedValue(UserFactory.create({ uploadsPaused: true }));

      await expect(sut.handleSyncFiles({ libraryId: library.id, paths: ['/mnt/user1/photo.jpg'] })).resolves.toBe(
        JobStatus.Skipped,
      );
      expect(mocks.asset.createAll).not.toHaveBeenCalled();
    });
    it('skips, rather than fails, a library deleted after the job was queued', async () => {
      mocks.library.get.mockResolvedValue(void 0);
      await expect(sut.handleSyncFiles({ libraryId: 'gone', paths: ['/data/user1/photo.jpg'] })).resolves.toBe(
        JobStatus.Skipped,
      );
      expect(mocks.asset.createAll).not.toHaveBeenCalled();
    });
  }
  describe('getManagedUploads', () => {
    it("returns each account's uploads with when the newest was added", async () => {
      const lastAddedAt = new Date('2026-11-05T07:00:00.000Z');
      mocks.library.getManagedUploadStatistics.mockResolvedValue([
        { ownerId: 'owner-1', photos: 2, videos: 1, total: 3, usage: 30, usagePhysical: 30, lastAddedAt },
        { ownerId: 'owner-2', photos: 0, videos: 0, total: 0, usage: 0, usagePhysical: 0, lastAddedAt: null },
      ]);

      await expect(sut.getManagedUploads()).resolves.toEqual([
        expect.objectContaining({ ownerId: 'owner-1', total: 3, lastAddedAt }),
        expect.objectContaining({ ownerId: 'owner-2', total: 0, lastAddedAt: null }),
      ]);
    });
  });

  describe('browseFolders (FL-365)', () => {
    const dirent = (name: string, directory = true) => ({ name, isDirectory: () => directory }) as unknown as Dirent;

    it('lists the folders under a path, leaving out hidden, system and NAS folders', async () => {
      mocks.storage.readdirWithTypes.mockResolvedValue([
        dirent('Photos'),
        dirent('@eaDir'),
        dirent('.cache'),
        dirent('#recycle'),
        dirent('notes.txt', false),
        dirent('Archive'),
      ]);
      await expect(sut.browseFolders({ path: '/volume1/' })).resolves.toEqual({
        path: '/volume1',
        parent: '/',
        folders: [
          { name: 'Archive', path: '/volume1/Archive' },
          { name: 'Photos', path: '/volume1/Photos' },
        ],
        truncated: false,
        readable: true,
        nothingConnected: false,
        defaultExclusionPatterns: expect.arrayContaining(['**/.DS_Store', '**/@eaDir/**', '**/#recycle/**']),
      });
    });

    it('says nothing is connected only for an empty folder on the server’s own disk (FL-1495)', async () => {
      const disks = (folder: number) =>
        mocks.storage.stat.mockImplementation((path) => Promise.resolve({ dev: path === '/' ? 1 : folder } as never));

      // /mnt before anything is connected: empty, and part of the server's own files
      disks(1);
      mocks.storage.readdirWithTypes.mockResolvedValue([]);
      await expect(sut.browseFolders({ path: '/mnt' })).resolves.toMatchObject({ folders: [], nothingConnected: true });

      // an empty folder inside a connected one is another disk: only empty
      disks(2);
      await expect(sut.browseFolders({ path: '/mnt/user/new' })).resolves.toMatchObject({
        folders: [],
        nothingConnected: false,
      });

      // files but no folders
      disks(1);
      mocks.storage.readdirWithTypes.mockResolvedValue([dirent('IMG_0001.jpg', false)]);
      await expect(sut.browseFolders({ path: '/srv' })).resolves.toMatchObject({
        folders: [],
        nothingConnected: false,
      });

      // the disk cannot be told: say nothing about Manager
      mocks.storage.readdirWithTypes.mockResolvedValue([]);
      mocks.storage.stat.mockRejectedValue(new Error('EIO'));
      await expect(sut.browseFolders({ path: '/mnt' })).resolves.toMatchObject({ nothingConnected: false });
    });

    it('starts at the top, says when a folder cannot be read, and refuses a relative path', async () => {
      mocks.storage.readdirWithTypes.mockRejectedValue(new Error('EACCES'));
      await expect(sut.browseFolders({})).resolves.toEqual(
        expect.objectContaining({ path: '/', parent: null, readable: false, nothingConnected: false, folders: [] }),
      );
      await expect(sut.browseFolders({ path: '/photos/../etc' })).rejects.toThrow();
      await expect(sut.browseFolders({ path: 'photos' })).rejects.toThrow();
    });
  });

  describe('estimateFolder (FL-539)', () => {
    it('counts the photos and videos in a folder and their size, with its skips', async () => {
      mocks.storage.walkLibrary.mockImplementation(async function* (options) {
        // FL-1837: what the skips leave out is counted too, so a folder of skipped RAW files shows as empty
        options.onSkipped?.('/photos/RAW/a.cr3');
        options.onSkipped?.('/photos/2024/c.cr3');
        // eslint-disable-next-line unicorn/no-useless-promise-resolve-reject
        yield await Promise.resolve(['/photos/a.jpg', '/photos/b.mov', '/photos/2024/c.jpg']);
      });
      mocks.storage.stat
        .mockResolvedValueOnce({ size: 1000 } as Stats)
        .mockResolvedValueOnce({ size: 2000 } as Stats)
        .mockResolvedValueOnce({ size: 500 } as Stats);

      await expect(sut.estimateFolder({ path: '/photos/', exclusionPatterns: ['**/@eaDir/**'] })).resolves.toEqual({
        readable: true,
        found: true,
        count: 3,
        bytes: 3500,
        complete: true,
        // FL-838: per folder, for the folder albums preview
        folders: [
          { path: '/photos', count: 2, skipped: 0 },
          { path: '/photos/2024', count: 1, skipped: 1 },
          { path: '/photos/RAW', count: 0, skipped: 1 },
        ],
      });
      expect(mocks.storage.walkLibrary).toHaveBeenCalledWith(
        expect.objectContaining({ pathsToCrawl: ['/photos'], exclusionPatterns: ['**/@eaDir/**'] }),
      );
    });

    it('tells a folder this server cannot see from one it may not open', async () => {
      mocks.storage.walkLibrary.mockImplementation(async function* () {
        // eslint-disable-next-line unicorn/no-useless-promise-resolve-reject
        yield await Promise.reject<string[]>(Object.assign(new Error('missing'), { code: 'ENOENT' }));
      });
      await expect(sut.estimateFolder({ path: '/mnt/user/archive', exclusionPatterns: [] })).resolves.toMatchObject({
        readable: false,
        found: false,
      });
    });

    it('says when a folder cannot be read, and refuses a relative path', async () => {
      mocks.storage.walkLibrary.mockImplementation(async function* () {
        // eslint-disable-next-line unicorn/no-useless-promise-resolve-reject
        yield await Promise.reject<string[]>(new Error('EACCES'));
      });
      await expect(sut.estimateFolder({ path: '/locked', exclusionPatterns: [] })).resolves.toEqual({
        readable: false,
        found: true,
        count: 0,
        bytes: 0,
        complete: true,
        folders: [],
      });
      await expect(sut.estimateFolder({ path: 'photos', exclusionPatterns: [] })).rejects.toThrow();
    });
  });

  describe('library creation (create)', runCreateWall);
  function runCreateWall() {
    describe('external libraries', runExternalCreateWall);
    function runExternalCreateWall() {
      it('persists and reports the explicit read-only policy', async () => {
        const library = { ...factory.library(), readOnly: true };
        mocks.library.create.mockResolvedValue(library);
        const dto = { ownerId: authStub.admin.user.id, readOnly: true };

        await expect(sut.create(dto)).resolves.toMatchObject({ readOnly: true });
        expect(mocks.library.create).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
      });

      it('makes thumbnails ahead unless asked to make them when first viewed (FL-980)', async () => {
        mocks.library.create.mockResolvedValue(factory.library());
        await expect(sut.create({ ownerId: authStub.admin.user.id })).resolves.toMatchObject({
          thumbnailMode: LibraryThumbnailMode.Ahead,
        });
        expect(mocks.library.create).toHaveBeenLastCalledWith(expect.objectContaining({ thumbnailMode: undefined }));

        mocks.library.create.mockResolvedValue({ ...factory.library(), thumbnailMode: LibraryThumbnailMode.OnDemand });
        await expect(
          sut.create({ ownerId: authStub.admin.user.id, thumbnailMode: LibraryThumbnailMode.OnDemand }),
        ).resolves.toMatchObject({ thumbnailMode: LibraryThumbnailMode.OnDemand });
        expect(mocks.library.create).toHaveBeenLastCalledWith(
          expect.objectContaining({ thumbnailMode: LibraryThumbnailMode.OnDemand }),
        );
      });

      it('defaults evictUnusedPreviews to false and persists it when enabled (FL-2034)', async () => {
        mocks.library.create.mockResolvedValue(factory.library());
        await expect(sut.create({ ownerId: authStub.admin.user.id })).resolves.toMatchObject({
          evictUnusedPreviews: false,
        });
        expect(mocks.library.create).toHaveBeenLastCalledWith(expect.objectContaining({ evictUnusedPreviews: false }));

        mocks.library.create.mockResolvedValue({
          ...factory.library(),
          thumbnailMode: LibraryThumbnailMode.OnDemand,
          evictUnusedPreviews: true,
        });
        await expect(
          sut.create({
            ownerId: authStub.admin.user.id,
            thumbnailMode: LibraryThumbnailMode.OnDemand,
            evictUnusedPreviews: true,
          }),
        ).resolves.toMatchObject({
          thumbnailMode: LibraryThumbnailMode.OnDemand,
          evictUnusedPreviews: true,
        });
        expect(mocks.library.create).toHaveBeenLastCalledWith(expect.objectContaining({ evictUnusedPreviews: true }));
      });

      it('evicts stale on-demand previews older than 90 days and queues FileDelete (FL-2034)', async () => {
        const staleIds = [newUuid(), newUuid()];
        const deletedFiles = ['/thumbs/a_thumbnail.webp', '/thumbs/a_preview.jpeg'];
        mocks.asset.findStaleOnDemandPreviews.mockResolvedValueOnce(staleIds);
        mocks.asset.evictOnDemandPreviews.mockImplementationOnce(async (_ids, _cutoff, onDeleted) => {
          await onDeleted?.({} as never, deletedFiles);
          return deletedFiles;
        });

        await sut.onNightlyDatabaseCleanup();

        expect(mocks.asset.findStaleOnDemandPreviews).toHaveBeenCalledWith({
          cutoff: expect.any(Date),
          limit: 200,
          onlyOther: expect.any(Boolean),
        });
        const cutoff = mocks.asset.findStaleOnDemandPreviews.mock.calls[0][0].cutoff as Date;
        const ageDays = (Date.now() - cutoff.getTime()) / 86_400_000;
        expect(ageDays).toBeGreaterThanOrEqual(89.9);
        expect(ageDays).toBeLessThanOrEqual(90.1);
        expect(mocks.asset.evictOnDemandPreviews).toHaveBeenCalledWith(staleIds, cutoff, expect.any(Function));
        expect(mocks.job.queueInTransaction).toHaveBeenCalledWith(expect.anything(), {
          name: JobName.FileDelete,
          data: { files: deletedFiles },
        });
      });

      it('does nothing when no stale on-demand previews exist (FL-2034)', async () => {
        mocks.asset.findStaleOnDemandPreviews.mockResolvedValueOnce([]);

        await sut.onNightlyDatabaseCleanup();

        expect(mocks.asset.evictOnDemandPreviews).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
      });

      it('makes folder albums only when asked (FL-838)', async () => {
        mocks.library.create.mockResolvedValue(factory.library());
        await sut.create({ ownerId: authStub.admin.user.id });
        expect(mocks.library.create).toHaveBeenLastCalledWith(expect.objectContaining({ folderAlbums: false }));
        await sut.create({ ownerId: authStub.admin.user.id, folderAlbums: true });
        expect(mocks.library.create).toHaveBeenLastCalledWith(expect.objectContaining({ folderAlbums: true }));
      });
      it('should refuse an owner account that is deleted (FL-78)', async () => {
        mocks.user.get.mockResolvedValue(UserFactory.create({ deletedAt: new Date(), status: UserStatus.Deleted }));

        await expect(sut.create({ ownerId: authStub.admin.user.id })).rejects.toThrow(
          'Choose an active account to own the library',
        );
        expect(mocks.library.create).not.toHaveBeenCalled();
      });

      it('should refuse an owner account that does not exist (FL-78)', testMissingOwner);
      async function testMissingOwner() {
        mocks.user.get.mockResolvedValue(undefined);
        await expect(sut.create({ ownerId: newUuid() })).rejects.toBeInstanceOf(BadRequestException);
        expect(mocks.library.create).not.toHaveBeenCalled();
      }
      it('should refuse a folder that does not exist (FL-78)', async () => {
        mocks.library.getAll.mockResolvedValue([]);
        mocks.storage.stat.mockRejectedValue({ code: 'ENOENT' });

        await expect(sut.create({ ownerId: authStub.admin.user.id, importPaths: ['/mnt/missing'] })).rejects.toThrow(
          'Invalid import path: Path does not exist (ENOENT)',
        );
        expect(mocks.library.create).not.toHaveBeenCalled();
      });

      it('should refuse a folder this server cannot read (FL-78)', async () => {
        mocks.library.getAll.mockResolvedValue([]);
        mocks.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
        mocks.storage.checkFileExists.mockResolvedValue(false);

        await expect(sut.create({ ownerId: authStub.admin.user.id, importPaths: ['/mnt/forbidden'] })).rejects.toThrow(
          'Invalid import path: Lacking read permission for folder',
        );
      });

      it('should refuse a folder another library already imports (FL-78)', async () => {
        mocks.library.getAll.mockResolvedValue([factory.library({ name: 'Family', importPaths: ['/mnt/photos'] })]);
        mocks.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
        mocks.storage.checkFileExists.mockResolvedValue(true);

        await expect(
          sut.create({ ownerId: authStub.admin.user.id, importPaths: ['/mnt/photos/2024'] }),
        ).rejects.toThrow('Invalid import path: Import path overlaps an import path of library Family');
      });

      it('should refuse the same folder listed twice (FL-78)', async () => {
        mocks.library.getAll.mockResolvedValue([]);
        mocks.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
        mocks.storage.checkFileExists.mockResolvedValue(true);

        await expect(
          sut.create({ ownerId: authStub.admin.user.id, importPaths: ['/mnt/photos', '/mnt/photos/'] }),
        ).rejects.toThrow('Invalid import path: Import path is listed more than once');
      });
    }
  }
  describe('listing libraries (getAll)', runGetAllWall);
  function runGetAllWall() {
    it('reports the item count the repository counted', async () => {
      const library = factory.library();
      mocks.library.getAll.mockResolvedValue([library]);
      mocks.library.getAssetCounts.mockResolvedValue(new Map([[library.id, 21]]));
      await expect(sut.getAll()).resolves.toEqual([expect.objectContaining({ id: library.id, assetCount: 21 })]);
    });
  }
  describe('update (FL-78)', () => {
    beforeEach(() => {
      mocks.library.getAll.mockResolvedValue([]);
      mocks.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
      mocks.storage.checkFileExists.mockResolvedValue(true);
    });

    it('never changes the owner', async () => {
      const library = factory.library();
      mocks.library.get.mockResolvedValue(library);
      mocks.library.update.mockResolvedValue(library);

      await sut.update(library.id, { name: 'Renamed', ownerId: newUuid() } as never);

      expect(mocks.library.update).toHaveBeenCalledWith(library.id, {
        name: 'Renamed',
        importPaths: undefined,
        exclusionPatterns: undefined,
      });
    });

    it('stops a running scan when the folders change', async () => {
      const library = factory.library({ importPaths: ['/mnt/a'] });
      mocks.library.get.mockResolvedValue(library);
      mocks.library.update.mockResolvedValue({ ...library, importPaths: ['/mnt/b'] });

      await sut.update(library.id, { importPaths: ['/mnt/b'] });

      expect(mocks.event.emit).toHaveBeenCalledWith('LibraryScanStop', {
        libraryId: library.id,
        reason: 'paths_changed',
      });
    });

    it('leaves a running scan alone when only the name changes', async () => {
      const library = factory.library({ importPaths: ['/mnt/a'] });
      mocks.library.get.mockResolvedValue(library);
      mocks.library.update.mockResolvedValue({ ...library, name: 'Renamed' });

      await sut.update(library.id, { name: 'Renamed' });

      expect(mocks.event.emit).not.toHaveBeenCalledWith('LibraryScanStop', expect.anything());
    });

    it('refuses an unusable exclusion pattern', async () => {
      const library = factory.library();
      mocks.library.get.mockResolvedValue(library);

      await expect(sut.update(library.id, { exclusionPatterns: ['bad\u{0}'] })).rejects.toThrow(
        'Invalid exclusion pattern',
      );
      expect(mocks.library.update).not.toHaveBeenCalled();
    });

    it('re-watches the new folders when watching', async () => {
      const library = factory.library({ importPaths: ['/mnt/a'] });
      mocks.cron.create.mockResolvedValue();
      await sut.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
      const updated = { ...library, importPaths: ['/mnt/b'] };
      mocks.library.get.mockResolvedValueOnce(library).mockResolvedValue(updated);
      mocks.library.update.mockResolvedValue(updated);

      await sut.update(library.id, { importPaths: ['/mnt/b'] });

      expect(mocks.storage.watch).toHaveBeenCalledWith(['/mnt/b'], expect.anything(), expect.anything());
    });
  });

  it.each(['create', 'update'] as const)('rejects traversal before normalizing %s import paths', async (method) => {
    const library = factory.library();
    mocks.library.get.mockResolvedValue(library);
    mocks.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
    mocks.storage.checkFileExists.mockResolvedValue(true);
    const importPaths = ['/mnt/archive/../private'];
    const request =
      method === 'create'
        ? sut.create({ ownerId: library.ownerId, importPaths })
        : sut.update(library.id, { importPaths });
    await expect(request).rejects.toBeInstanceOf(BadRequestException);
    expect(mocks.library.create).not.toHaveBeenCalled();
    expect(mocks.library.update).not.toHaveBeenCalled();
    expect(mocks.storage.stat).not.toHaveBeenCalled();
  });

  describe('two-stage removal (FL-78)', () => {
    it('reviews the consequences without changing anything', async () => {
      const library = factory.library({ name: 'Archive' });
      mocks.library.get.mockResolvedValue(library);
      mocks.library.getRemovalCounts.mockResolvedValue(
        removalCounts({ photos: 4, videos: 1, albums: 2, sharedLinks: 1, faces: 3, offline: 1, usage: 500, all: 6 }),
      );

      const review = await sut.getRemovalReview(library.id);

      expect(review).toEqual(
        expect.objectContaining({
          libraryId: library.id,
          name: 'Archive',
          photos: 4,
          videos: 1,
          total: 5,
          albums: 2,
          sharedLinks: 1,
          faces: 3,
          offline: 1,
          usage: 500,
          originalsKept: true,
          reviewToken: expect.any(String),
        }),
      );
      expect(mocks.library.softDelete).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('removes the library when the name and review still match', async () => {
      const library = factory.library({ name: 'Archive' });
      mocks.library.get.mockResolvedValue(library);
      mocks.library.getRemovalCounts.mockResolvedValue(removalCounts({ photos: 2, all: 9 }));
      const { reviewToken } = await sut.getRemovalReview(library.id);

      await sut.remove(authStub.admin, library.id, { reviewToken, confirmName: 'Archive' });

      expect(mocks.library.softDelete).toHaveBeenCalledWith(library.id);
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryDelete, data: { id: library.id } });
      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        expect.objectContaining({ action: AdminAuditAction.LibraryDeleted, detail: '2' }),
      ]);
    });

    it('refuses a removal whose typed name does not match', async () => {
      const library = factory.library({ name: 'Archive' });
      mocks.library.get.mockResolvedValue(library);
      mocks.library.getRemovalCounts.mockResolvedValue(removalCounts());
      const { reviewToken } = await sut.getRemovalReview(library.id);

      await expect(sut.remove(authStub.admin, library.id, { reviewToken, confirmName: 'archive' })).rejects.toThrow(
        'Type the library name to confirm',
      );
      expect(mocks.library.softDelete).not.toHaveBeenCalled();
    });

    it('refuses a removal when the library changed after the review', async () => {
      const library = factory.library({ name: 'Archive' });
      mocks.library.get.mockResolvedValue(library);
      mocks.library.getRemovalCounts.mockResolvedValue(removalCounts({ photos: 2, all: 2 }));
      const { reviewToken } = await sut.getRemovalReview(library.id);

      // a scan imported more since
      mocks.library.getRemovalCounts.mockResolvedValue(removalCounts({ photos: 9, all: 9 }));

      await expect(
        sut.remove(authStub.admin, library.id, { reviewToken, confirmName: 'Archive' }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.library.softDelete).not.toHaveBeenCalled();
    });

    it('refuses a removal of a library that is already being removed', async () => {
      mocks.library.get.mockResolvedValue(undefined);

      await expect(
        sut.remove(authStub.admin, newUuid(), { reviewToken: 'token', confirmName: 'Archive' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('watches again only once the watchers of a lost lock have closed', async () => {
    vi.useFakeTimers();
    try {
      const library = factory.library({ importPaths: ['/foo'] });
      mocks.library.getAll.mockResolvedValue([library]);
      mocks.library.get.mockResolvedValue(library);
      mocks.cron.create.mockReturnValue();
      mocks.cron.update.mockReturnValue();
      const closing = Promise.withResolvers<void>();
      const closeNew = vi.fn().mockResolvedValue(undefined);
      mocks.storage.watch
        .mockImplementationOnce(makeMockWatcher({ close: () => closing.promise }))
        .mockImplementation(makeMockWatcher({ close: closeNew }));
      const newConfig = systemConfigStub.libraryWatchEnabled as SystemConfig;
      await sut.onConfigInit({ newConfig });
      mocks.database.holdsLock.mockResolvedValue(false);
      mocks.database.tryLock.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(SCHEDULE_LOCK_INTERVAL_MS);

      mocks.database.holdsLock.mockResolvedValue(true);
      mocks.database.tryLock.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(SCHEDULE_LOCK_INTERVAL_MS);
      await sut.onConfigUpdate({ newConfig, oldConfig: newConfig });
      expect(mocks.storage.watch).toHaveBeenCalledTimes(1);

      closing.resolve();
      await vi.advanceTimersByTimeAsync(SCHEDULE_LOCK_INTERVAL_MS);
      expect(mocks.storage.watch).toHaveBeenCalledTimes(2);
      expect(closeNew).not.toHaveBeenCalled();
    } finally {
      await sut.onShutdown();
      vi.useRealTimers();
    }
  });

  describe('shutdown behavior (onShutdown)', runShutdownWall);
  function runShutdownWall() {
    it('ends while a folder is still getting ready to be watched', async () => {
      const library = factory.library({ importPaths: ['/foo'] });
      mocks.library.getAll.mockResolvedValue([library]);
      mocks.library.get.mockResolvedValue(library);
      mocks.cron.create.mockReturnValue();
      const close = vi.fn().mockResolvedValue(undefined);
      // never ready
      mocks.storage.watch.mockReturnValue(close);
      const started = sut.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
      await vi.waitFor(() => expect(mocks.storage.watch).toHaveBeenCalled());

      await sut.onShutdown();
      await started;
      expect(close).toHaveBeenCalled();
    });
  }
  describe('watcher orchestration (watchAll)', runWatchAllWall);
  function runWatchAllWall() {
    describe('when folder watching is enabled', runWatchEnabledWall);
    function runWatchEnabledWall() {
      beforeEach(enableWatchConfig);
      async function enableWatchConfig() {
        await initWatchEnabled(getCtx());
      }
      it('ignores callbacks after a watcher closes', async () => {
        const library = factory.library({ importPaths: ['/foo'] });
        mocks.library.get.mockResolvedValue(library);
        mocks.library.getAll.mockResolvedValue([library]);
        let events!: Partial<WatchEvents>;
        mocks.storage.watch.mockImplementation((_paths, _options, callbacks) => {
          events = callbacks;
          callbacks.onReady?.();
          return () => Promise.resolve();
        });
        await sut.watchAll();
        await sut.unwatch(library.id);
        events.onAdd?.('/foo/photo.jpg');
        events.onChange?.('/foo/photo.jpg');
        events.onUnlink?.('/foo/photo.jpg');
        expect(mocks.job.queue).not.toHaveBeenCalled();
      });

      it('cancels startup before readiness and closes only once', async () => {
        const library = factory.library({ importPaths: ['/foo'] });
        mocks.library.get.mockResolvedValue(library);
        mocks.library.getAll.mockResolvedValue([library]);
        const close = vitest.fn(() => Promise.resolve());
        mocks.storage.watch.mockReturnValue(close);
        const pending = sut.watchAll();
        await vitest.waitFor(() => expect(mocks.storage.watch).toHaveBeenCalledOnce());
        await Promise.all([sut.unwatch(library.id), sut.unwatch(library.id)]);
        await expect(pending).resolves.toBeUndefined();
        expect(close).toHaveBeenCalledOnce();
      });

      it('rejects initial watcher errors and releases the watcher', async () => {
        const library = factory.library({ importPaths: ['/foo'] });
        mocks.library.get.mockResolvedValue(library);
        mocks.library.getAll.mockResolvedValue([library]);
        const failure = new Error('watch unavailable');
        const close = vitest.fn(() => Promise.resolve());
        mocks.storage.watch.mockImplementation((_paths, _options, events) => {
          events.onError?.(failure);
          return close;
        });
        await expect(sut.watchAll()).rejects.toBe(failure);
        expect(close).toHaveBeenCalledOnce();
      });

      it('does not install a cancelled lookup', async () => {
        const library = factory.library({ importPaths: ['/foo'] });
        const lookup = Promise.withResolvers<typeof library>();
        mocks.library.get.mockReturnValue(lookup.promise);
        mocks.library.getAll.mockResolvedValue([library]);
        const pending = sut.watchAll();
        await vitest.waitFor(() => expect(mocks.library.get).toHaveBeenCalled());
        await sut.unwatch(library.id);
        lookup.resolve(library);
        await pending;
        expect(mocks.storage.watch).not.toHaveBeenCalled();
      });

      it('keeps the newest watcher when an older lookup finishes last', async () => {
        const library = factory.library({ importPaths: ['/foo'] });
        const lookup = Promise.withResolvers<typeof library>();
        mocks.library.get.mockReturnValueOnce(lookup.promise).mockResolvedValue(library);
        mocks.library.getAll.mockResolvedValue([library]);
        const pending = sut.watchAll();
        await vitest.waitFor(() => expect(mocks.library.get).toHaveBeenCalledOnce());
        await sut.watchAll();
        lookup.resolve(library);
        await pending;
        expect(mocks.storage.watch).toHaveBeenCalledOnce();
      });

      it('stops an existing watcher when import paths become empty', async () => {
        const library = factory.library({ importPaths: ['/foo'] });
        mocks.library.get.mockResolvedValue(library);
        mocks.library.getAll.mockResolvedValue([library]);
        const close = vitest.fn(() => Promise.resolve());
        mocks.storage.watch.mockImplementation(makeMockWatcher({ close }));
        await sut.watchAll();
        mocks.library.get.mockResolvedValue({ ...library, importPaths: [] });
        await sut.watchAll();
        expect(close).toHaveBeenCalledOnce();
        expect(mocks.storage.watch).toHaveBeenCalledOnce();
      });

      it('retains a replacement when an old close is shared with unwatch', async () => {
        const library = factory.library({ importPaths: ['/foo'] });
        mocks.library.get.mockResolvedValue(library);
        mocks.library.getAll.mockResolvedValue([library]);
        const closing = Promise.withResolvers<void>();
        const oldClose = vitest.fn(() => closing.promise);
        const newClose = vitest.fn(() => Promise.resolve());
        mocks.storage.watch
          .mockImplementationOnce(makeMockWatcher({ close: oldClose }))
          .mockImplementation(makeMockWatcher({ close: newClose }));
        await sut.watchAll();
        const stopping = sut.unwatch(library.id);
        const replacing = sut.watchAll();
        await vitest.waitFor(() => expect(oldClose).toHaveBeenCalledOnce());
        closing.resolve();
        await Promise.all([stopping, replacing]);
        await sut.unwatch(library.id);
        expect(newClose).toHaveBeenCalledOnce();
        expect(oldClose).toHaveBeenCalledOnce();
      });

      it('attempts every shutdown close when one fails', async () => {
        const libraries = [factory.library({ importPaths: ['/foo'] }), factory.library({ importPaths: ['/bar'] })];
        mocks.library.get.mockResolvedValueOnce(libraries[0]).mockResolvedValueOnce(libraries[1]);
        mocks.library.getAll.mockResolvedValue(libraries);
        const failure = new Error('close unavailable');
        const failedClose = vitest.fn(() => Promise.reject(failure));
        const otherClose = vitest.fn(() => Promise.resolve());
        mocks.storage.watch
          .mockImplementationOnce(makeMockWatcher({ close: failedClose }))
          .mockImplementationOnce(makeMockWatcher({ close: otherClose }));
        await sut.watchAll();
        await expect(sut.onShutdown()).rejects.toBe(failure);
        expect(failedClose).toHaveBeenCalledOnce();
        expect(otherClose).toHaveBeenCalledOnce();
      });

      it('does not restart watchers after shutdown during listing', async () => {
        const library = factory.library({ importPaths: ['/foo'] });
        const listing = Promise.withResolvers<(typeof library)[]>();
        mocks.library.get.mockResolvedValue(library);
        mocks.library.getAll.mockReturnValue(listing.promise);
        const pending = sut.watchAll();
        await sut.onShutdown();
        listing.resolve([library]);
        await pending;
        expect(mocks.storage.watch).not.toHaveBeenCalled();
      });
    }
  }
  describe('handleAssetRemoval (FL-78 watcher)', () => {
    const library = factory.library({ importPaths: ['/mnt/photos'] });

    beforeEach(() => {
      mocks.library.get.mockResolvedValue(library);
      mocks.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
      mocks.storage.walkLibrary.mockImplementation(async function* () {
        await Promise.resolve();
        yield ['/mnt/photos/still-here.jpg'];
      });
    });

    it('changes nothing when the folder is an empty mount point (an unmounted share)', async () => {
      mocks.storage.walkLibrary.mockImplementation(async function* () {});
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === '/mnt/photos'));

      await sut.handleAssetRemoval({ libraryId: library.id, paths: ['/mnt/photos/a.jpg', '/mnt/photos/b.jpg'] });

      expect(mocks.storage.walkLibrary).toHaveBeenCalledTimes(1);
      expect(mocks.asset.getByLibraryIdAndOriginalPath).not.toHaveBeenCalled();
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });

    it('marks an item offline, in the trash, when its file is gone and its folder is there', async () => {
      const asset = AssetFactory.create({ libraryId: library.id, originalPath: '/mnt/photos/a.jpg' });
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === '/mnt/photos'));
      mocks.storage.stat.mockImplementation((path) =>
        path === '/mnt/photos'
          ? Promise.resolve({ isDirectory: () => true } as Stats)
          : Promise.reject({ code: 'ENOENT' }),
      );
      mocks.asset.getByLibraryIdAndOriginalPath.mockResolvedValue(asset);

      await expect(sut.handleAssetRemoval({ libraryId: library.id, paths: [asset.originalPath] })).resolves.toBe(
        JobStatus.Success,
      );

      expect(mocks.asset.updateAll).toHaveBeenCalledWith([asset.id], { isOffline: true, deletedAt: expect.any(Date) });
      expect(mocks.asset.remove).not.toHaveBeenCalled();
    });

    it('keeps an already-trashed item in the trash, just offline', async () => {
      const asset = AssetFactory.create({ originalPath: '/mnt/photos/a.jpg', deletedAt: new Date() });
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === '/mnt/photos'));
      mocks.storage.stat.mockImplementation((path) =>
        path === '/mnt/photos'
          ? Promise.resolve({ isDirectory: () => true } as Stats)
          : Promise.reject({ code: 'ENOENT' }),
      );
      mocks.asset.getByLibraryIdAndOriginalPath.mockResolvedValue(asset);

      await sut.handleAssetRemoval({ libraryId: library.id, paths: [asset.originalPath] });

      expect(mocks.asset.updateAll).toHaveBeenCalledWith([asset.id], { isOffline: true });
    });

    it('changes nothing when the whole folder went away (an unmounted share)', async () => {
      mocks.storage.stat.mockRejectedValue({ code: 'ENOENT' });

      await sut.handleAssetRemoval({ libraryId: library.id, paths: ['/mnt/photos/a.jpg', '/mnt/photos/b.jpg'] });

      expect(mocks.asset.getByLibraryIdAndOriginalPath).not.toHaveBeenCalled();
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });

    it('changes nothing when the file is back by the time the job runs', async () => {
      mocks.storage.checkFileExists.mockResolvedValue(true);

      await sut.handleAssetRemoval({ libraryId: library.id, paths: ['/mnt/photos/a.jpg'] });

      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });

    it.each(['EACCES', 'EPERM', 'EIO'])('leaves an item it could not check (%s) as it is', async (code) => {
      const asset = AssetFactory.create({ libraryId: library.id, originalPath: '/mnt/photos/locked/a.jpg' });
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === '/mnt/photos'));
      mocks.storage.stat.mockImplementation((path) =>
        path === '/mnt/photos' ? Promise.resolve({ isDirectory: () => true } as Stats) : Promise.reject({ code }),
      );
      mocks.asset.getByLibraryIdAndOriginalPath.mockResolvedValue(asset);

      await sut.handleAssetRemoval({ libraryId: library.id, paths: [asset.originalPath] });

      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    });

    it('ignores a path outside every import folder', async () => {
      await sut.handleAssetRemoval({ libraryId: library.id, paths: ['/elsewhere/a.jpg'] });

      expect(mocks.asset.getByLibraryIdAndOriginalPath).not.toHaveBeenCalled();
    });
  });

  describe('background deletion handler (handleDeleteLibrary)', runDeleteLibraryWall);
  function runDeleteLibraryWall() {
    it('never calls an inherited method for a library id that names one', async () => {
      await expect(sut['stopWatcher']('hasOwnProperty')).resolves.toBeUndefined();
    });
    it('leaves a library with items to be finished by its last removal (FL-2057)', async () => {
      const library = factory.library();
      mocks.library.streamAssetIds.mockReturnValue(makeStream([AssetFactory.create()]));
      mocks.library.deleteIfRemovedAndEmpty.mockResolvedValue(false);

      await expect(sut.handleDeleteLibrary({ id: library.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.library.delete).not.toHaveBeenCalled();
    });

    it('cancels the waiting work for its items before queueing their removal', async () => {
      const library = factory.library();
      const asset = AssetFactory.create();

      mocks.library.streamAssetIds.mockReturnValue(makeStream([asset]));

      await sut.handleDeleteLibrary({ id: library.id });

      expect(mocks.job.cancelAssetJobs).toHaveBeenCalledWith([asset.id]);
      expect(mocks.job.cancelAssetJobs.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.job.queueAll.mock.invocationCallOrder[0],
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetDelete, data: { id: asset.id, deleteOnDisk: false } },
      ]);
    });
  }
  describe('administrator history (FL-76)', () => {
    const entry = (library: { id: string; name: string; ownerId: string }, action: AdminAuditAction) => ({
      userId: library.ownerId,
      actorId: authStub.admin.user.id,
      libraryId: library.id,
      action,
      subject: library.name,
      detail: null,
    });

    it("records a new library in its owner's history", async () => {
      const library = factory.library();
      mocks.library.create.mockResolvedValue(library);

      await sut.create({ ownerId: library.ownerId }, authStub.admin);

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([entry(library, AdminAuditAction.LibraryCreated)]);
    });

    it('records a settings change', async () => {
      const library = factory.library();
      mocks.library.get.mockResolvedValue(library);
      mocks.library.update.mockResolvedValue(library);

      await sut.update(library.id, { name: library.name }, authStub.admin);

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([entry(library, AdminAuditAction.LibraryUpdated)]);
    });

    it('records a removal', async () => {
      const library = factory.library();
      mocks.library.get.mockResolvedValue(library);

      await sut.delete(library.id, authStub.admin);

      expect(mocks.adminAudit.create).toHaveBeenCalledWith([
        { ...entry(library, AdminAuditAction.LibraryDeleted), detail: '0' },
      ]);
    });

    it('records nothing for a library that does not exist', async () => {
      mocks.library.get.mockResolvedValue(void 0);

      await expect(sut.delete(newUuid(), authStub.admin)).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.adminAudit.create).not.toHaveBeenCalled();
    });
  });
  registerLibraryGroup('config init and update core', buildLibraryConfigCases(getCtx));
  registerLibraryGroup('file ingestion and lifecycle core', buildLibraryLifecycleCases(getCtx));
  registerLibraryGroup('library creation, listing, and update core', buildLibraryCrudCases(getCtx));
  registerLibraryGroup('watcher orchestration core', buildLibraryWatchCases(getCtx));
  registerLibraryGroup('import path validation core', buildLibraryValidationCases(getCtx));
}

type LibraryCtx = () => { service: InstanceType<typeof LibraryService>; deps: ServiceMocks };
type SpecEntry = [string, () => unknown];

const createLibraryHarness = () => {
  const { sut, mocks } = newTestService(LibraryService);
  mocks.database.tryLock.mockResolvedValue(true);
  mocks.config.getWorker.mockReturnValue(FrameleafWorker.Microservices);
  mocks.library.getAssetCounts.mockResolvedValue(new Map());
  mocks.user.get.mockResolvedValue(UserFactory.create());
  mocks.library.getAll.mockResolvedValue([]);
  mocks.library.getRemovalCounts.mockResolvedValue(removalCounts());
  return { sut, mocks };
};

const sampleFileStat = () =>
  ({
    size: 100,
    mtime: new Date('2023-01-01'),
    ctime: new Date('2023-01-01'),
  }) as Stats;

const expectedLibraryShape = (lib: ReturnType<typeof factory.library>) =>
  expect.objectContaining({
    id: lib.id,
    name: lib.name,
    ownerId: lib.ownerId,
    assetCount: 0,
    importPaths: [],
    exclusionPatterns: [],
    createdAt: lib.createdAt,
    updatedAt: lib.updatedAt,
    refreshedAt: null,
  });

const initWatchEnabled = async ({ service, deps }: ReturnType<LibraryCtx>) => {
  deps.library.getAll.mockResolvedValue([]);
  deps.cron.create.mockResolvedValue();
  await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
};

function registerLibraryGroup(title: string, entries: SpecEntry[]) {
  describe(title, registerEntries);
  function registerEntries() {
    for (const [label, fn] of entries) {
      it(label, fn);
    }
  }
}

function buildLibraryConfigCases(ctx: LibraryCtx): SpecEntry[] {
  const initDefaultConfig = async () => {
    const { service, deps } = ctx();
    deps.database.tryLock.mockResolvedValue(true);
    deps.cron.create.mockResolvedValue();
    await service.onConfigInit({ newConfig: defaults });
    return { service, deps };
  };
  return [
    [
      'constructs the service',
      () => {
        expect(ctx().service).toBeDefined();
      },
    ],
    [
      'registers the scan cron job and propagates subsequent schedule updates',
      async () => {
        const { service, deps } = ctx();
        deps.cron.create.mockResolvedValue();
        deps.cron.update.mockResolvedValue();
        await service.onConfigInit({ newConfig: defaults });
        expect(deps.cron.create).toHaveBeenCalled();
        await service.onConfigUpdate({
          oldConfig: defaults,
          newConfig: {
            library: {
              scan: { enabled: true, cronExpression: '0 1 * * *' },
              watch: { enabled: false },
            },
          } as SystemConfig,
        });
        expect(deps.cron.update).toHaveBeenCalledWith({
          name: CronJob.LibraryScan,
          expression: '0 1 * * *',
          start: false,
        });
      },
    ],
    [
      'attaches file watchers for every configured external library when watching is enabled',
      async () => {
        const { service, deps } = ctx();
        const firstLib = factory.library({ importPaths: ['/foo', '/bar'] });
        const secondLib = factory.library({ importPaths: ['/xyz', '/asdf'] });
        deps.library.getAll.mockResolvedValue([firstLib, secondLib]);
        deps.library.get.mockImplementation((id) =>
          Promise.resolve([firstLib, secondLib].find((item) => item.id === id)),
        );
        deps.cron.create.mockResolvedValue();
        await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
        expect(deps.storage.watch).toHaveBeenCalledTimes(2);
        for (const lib of [firstLib, secondLib]) {
          expect(deps.storage.watch).toHaveBeenCalledWith(lib.importPaths, expect.anything(), expect.anything());
        }
      },
    ],
    [
      'skips starting file watchers when watching is turned off',
      async () => {
        const { service, deps } = ctx();
        deps.cron.create.mockResolvedValue();
        await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchDisabled as SystemConfig });
        expect(deps.storage.watch).not.toHaveBeenCalled();
      },
    ],
    [
      'skips starting file watchers when another instance holds the lock',
      async () => {
        const { service, deps } = ctx();
        deps.database.tryLock.mockResolvedValue(false);
        await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
        expect(deps.storage.watch).not.toHaveBeenCalled();
      },
    ],
    [
      'skips creating the library scan cron job when the lock is unavailable',
      async () => {
        const { service, deps } = ctx();
        deps.database.tryLock.mockResolvedValue(false);
        await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
        expect(deps.cron.create).not.toHaveBeenCalled();
      },
    ],
    [
      'ignores config updates when this node does not hold the watch lock',
      async () => {
        const { service, deps } = await initDefaultConfig();
        deps.database.tryLock.mockResolvedValue(false);
        await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
        await service.onConfigUpdate({ newConfig: systemConfigStub.libraryScan as SystemConfig, oldConfig: defaults });
        expect(deps.cron.update).not.toHaveBeenCalled();
      },
    ],
    [
      'skips acquiring the watch lock when folder watching is disabled (FL-2206)',
      async () => {
        const { service, deps } = await initDefaultConfig();
        deps.database.tryLock.mockClear();
        await service.onConfigInit({ newConfig: defaults });
        expect(deps.database.tryLock).not.toHaveBeenCalled();
      },
    ],
    [
      'updates cron schedule when enabling folder watching',
      async () => {
        const { service, deps } = await initDefaultConfig();
        deps.library.getAll.mockResolvedValue([]);
        deps.cron.create.mockResolvedValue();
        deps.cron.update.mockResolvedValue();
        await service.onConfigUpdate({
          newConfig: systemConfigStub.libraryScanAndWatch as SystemConfig,
          oldConfig: defaults,
        });
        expect(deps.cron.update).toHaveBeenCalledWith({
          name: CronJob.LibraryScan,
          expression: systemConfigStub.libraryScan.library.scan.cronExpression,
          start: false,
        });
      },
    ],
    [
      'updates cron schedule when disabling folder watching',
      async () => {
        const { service, deps } = await initDefaultConfig();
        deps.library.getAll.mockResolvedValue([]);
        deps.cron.create.mockResolvedValue();
        deps.cron.update.mockResolvedValue();
        await service.onConfigUpdate({
          newConfig: systemConfigStub.libraryScanAndWatch as SystemConfig,
          oldConfig: defaults,
        });
        await service.onConfigUpdate({
          newConfig: systemConfigStub.libraryScan as SystemConfig,
          oldConfig: defaults,
        });
        expect(deps.cron.update).toHaveBeenCalledWith({
          name: CronJob.LibraryScan,
          expression: systemConfigStub.libraryScan.library.scan.cronExpression,
          start: false,
        });
      },
    ],
  ];
}

function buildLibraryLifecycleCases(ctx: LibraryCtx): SpecEntry[] {
  return [
    [
      'creates an external asset record, emits AssetCreate, and queues SidecarCheck',
      async () => {
        const { service, deps } = ctx();
        deps.storage.stat.mockResolvedValue(sampleFileStat());
        const targetLib = factory.library();
        const created = AssetFactory.create();
        const jobPayload: ILibraryFileJob = { libraryId: targetLib.id, paths: ['/mnt/user1/photo.jpg'] };
        deps.asset.createAll.mockResolvedValue([created.id]);
        deps.library.get.mockResolvedValue(targetLib);
        await expect(service.handleSyncFiles(jobPayload)).resolves.toBe(JobStatus.Success);
        expect(deps.asset.createAll).toHaveBeenCalledWith([
          expect.objectContaining({
            ownerId: targetLib.ownerId,
            libraryId: targetLib.id,
            originalPath: '/mnt/user1/photo.jpg',
            type: AssetType.Image,
            originalFileName: 'photo.jpg',
            isExternal: true,
          }),
        ]);
        expect(deps.event.emit).toHaveBeenCalledWith('AssetCreate', {
          asset: { id: created.id, ownerId: targetLib.ownerId },
        });
        expect(deps.job.queueAll).toHaveBeenCalledWith([
          { name: JobName.SidecarCheck, data: { id: created.id, source: 'upload' } },
        ]);
      },
    ],
    [
      'skips importing into a soft-deleted library',
      async () => {
        const { service, deps } = ctx();
        deps.storage.stat.mockResolvedValue(sampleFileStat());
        const deletedLib = factory.library({ deletedAt: new Date() });
        deps.library.get.mockResolvedValue(deletedLib);
        await expect(
          service.handleSyncFiles({ libraryId: deletedLib.id, paths: ['/data/user1/photo.jpg'] }),
        ).resolves.toBe(JobStatus.Skipped);
        expect(deps.asset.createAll).not.toHaveBeenCalled();
      },
    ],
    [
      'soft-deletes a library, stops active scans, and queues LibraryDelete',
      async () => {
        const { service, deps } = ctx();
        const targetLib = factory.library();
        deps.asset.getByLibraryIdAndOriginalPath.mockResolvedValue(AssetFactory.create());
        deps.library.get.mockResolvedValue(targetLib);
        deps.library.getRemovalCounts.mockResolvedValue(removalCounts({ all: 3 }));
        await service.delete(targetLib.id);
        expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryDelete, data: { id: targetLib.id } });
        expect(deps.library.softDelete).toHaveBeenCalledWith(targetLib.id);
        expect(deps.event.emit).toHaveBeenCalledWith('LibraryScanStop', {
          libraryId: targetLib.id,
          reason: 'library_removed',
        });
      },
    ],
    [
      'queues deletion and soft-deletes an external library with empty removal counts',
      async () => {
        const { service, deps } = ctx();
        const targetLib = factory.library();
        deps.asset.getByLibraryIdAndOriginalPath.mockResolvedValue(AssetFactory.create());
        deps.library.get.mockResolvedValue(targetLib);
        await service.delete(targetLib.id);
        expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.LibraryDelete, data: { id: targetLib.id } });
        expect(deps.library.softDelete).toHaveBeenCalledWith(targetLib.id);
      },
    ],
    [
      'closes the active file watcher when deleting a watched library',
      async () => {
        const { service, deps } = ctx();
        const targetLib = factory.library({ importPaths: ['/foo', '/bar'] });
        const closeWatcher = vitest.fn();
        deps.asset.getByLibraryIdAndOriginalPath.mockResolvedValue(AssetFactory.create());
        deps.library.get.mockResolvedValue(targetLib);
        deps.library.getAll.mockResolvedValue([targetLib]);
        deps.storage.watch.mockImplementation(makeMockWatcher({ close: closeWatcher }));
        deps.cron.create.mockResolvedValue();
        await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
        deps.library.softDelete.mockImplementation(() => {
          deps.library.get.mockResolvedValue(undefined);
          return Promise.resolve();
        });
        await service.delete(targetLib.id);
        expect(closeWatcher).toHaveBeenCalled();
      },
    ],
    [
      'returns the mapped library when present',
      async () => {
        const { service, deps } = ctx();
        const targetLib = factory.library();
        deps.library.get.mockResolvedValue(targetLib);
        await expect(service.get(targetLib.id)).resolves.toEqual(
          expect.objectContaining({ id: targetLib.id, name: targetLib.name, ownerId: targetLib.ownerId }),
        );
        expect(deps.library.get).toHaveBeenCalledWith(targetLib.id);
      },
    ],
    [
      'throws BadRequestException when the library id does not exist',
      async () => {
        const { service, deps } = ctx();
        const missingLib = factory.library();
        await expect(service.get(missingLib.id)).rejects.toBeInstanceOf(BadRequestException);
        expect(deps.library.get).toHaveBeenCalledWith(missingLib.id);
      },
    ],
    [
      'forwards repository statistics for the requested library',
      async () => {
        const { service, deps } = ctx();
        const targetLib = factory.library();
        const stats = { photos: 10, videos: 0, total: 10, usage: 1337, usagePhysical: 1337 };
        deps.library.getStatistics.mockResolvedValue(stats);
        await expect(service.getStatistics(targetLib.id)).resolves.toEqual(stats);
        expect(deps.library.getStatistics).toHaveBeenCalledWith(targetLib.id);
      },
    ],
    [
      'enqueues LibraryDelete for each soft-deleted library',
      async () => {
        const { service, deps } = ctx();
        const first = factory.library({ deletedAt: new Date() });
        const second = factory.library({ deletedAt: new Date() });
        deps.library.getAllDeleted.mockResolvedValue([first, second]);
        await expect(service.handleQueueCleanup()).resolves.toBe(JobStatus.Success);
        expect(deps.job.queueAll).toHaveBeenCalledWith([
          { name: JobName.LibraryDelete, data: { id: first.id } },
          { name: JobName.LibraryDelete, data: { id: second.id } },
        ]);
      },
    ],
    [
      'removes an empty soft-deleted library immediately',
      async () => {
        const { service, deps } = ctx();
        const emptyLib = factory.library();
        deps.library.get.mockResolvedValue(emptyLib);
        deps.library.streamAssetIds.mockReturnValue(makeStream([]));
        await expect(service.handleDeleteLibrary({ id: emptyLib.id })).resolves.toBe(JobStatus.Success);
        expect(deps.library.deleteIfRemovedAndEmpty).toHaveBeenCalledWith(emptyLib.id);
      },
    ],
    [
      'succeeds when streaming assets out of a non-empty library',
      async () => {
        const { service, deps } = ctx();
        const populatedLib = factory.library();
        deps.library.get.mockResolvedValue(populatedLib);
        deps.library.streamAssetIds.mockReturnValue(makeStream([AssetFactory.create()]));
        await expect(service.handleDeleteLibrary({ id: populatedLib.id })).resolves.toBe(JobStatus.Success);
      },
    ],
  ];
}

function buildLibraryCrudCases(ctx: LibraryCtx): SpecEntry[] {
  return [
    [
      'creates a library with default settings when optional fields are omitted',
      async () => {
        const { service, deps } = ctx();
        const created = factory.library();
        deps.library.create.mockResolvedValue(created);
        await expect(service.create({ ownerId: authStub.admin.user.id })).resolves.toEqual(
          expectedLibraryShape(created),
        );
        expect(deps.library.create).toHaveBeenCalledWith(
          expect.objectContaining({
            name: expect.any(String),
            importPaths: [],
            exclusionPatterns: expect.any(Array),
          }),
        );
      },
    ],
    [
      'creates a library with a custom display name',
      async () => {
        const { service, deps } = ctx();
        const created = factory.library();
        deps.library.create.mockResolvedValue(created);
        await expect(service.create({ ownerId: authStub.admin.user.id, name: 'My Awesome Library' })).resolves.toEqual(
          expectedLibraryShape(created),
        );
        expect(deps.library.create).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'My Awesome Library',
            importPaths: [],
            exclusionPatterns: expect.any(Array),
          }),
        );
      },
    ],
    [
      'normalizes trailing slashes on importPaths during creation',
      async () => {
        const { service, deps } = ctx();
        const created = factory.library();
        deps.library.create.mockResolvedValue(created);
        deps.library.getAll.mockResolvedValue([]);
        deps.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
        deps.storage.checkFileExists.mockResolvedValue(true);
        await expect(
          service.create({ ownerId: authStub.admin.user.id, importPaths: ['/mnt/images/', '/mnt/videos'] }),
        ).resolves.toEqual(expectedLibraryShape(created));
        expect(deps.library.create).toHaveBeenCalledWith(
          expect.objectContaining({
            name: expect.any(String),
            importPaths: ['/mnt/images', '/mnt/videos'],
            exclusionPatterns: expect.any(Array),
          }),
        );
      },
    ],
    [
      'starts watching newly created importPaths when watch mode is active',
      async () => {
        const { service, deps } = ctx();
        const created = factory.library({ importPaths: ['/foo', '/bar'] });
        deps.library.create.mockResolvedValue(created);
        deps.library.get.mockResolvedValue(created);
        deps.library.getAll.mockResolvedValue([]);
        deps.cron.create.mockResolvedValue();
        deps.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
        deps.storage.checkFileExists.mockResolvedValue(true);
        await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
        await service.create({ ownerId: authStub.admin.user.id, importPaths: created.importPaths });
        expect(deps.storage.watch).toHaveBeenCalledWith(created.importPaths, expect.anything(), expect.anything());
      },
    ],
    [
      'creates a library with custom exclusionPatterns',
      async () => {
        const { service, deps } = ctx();
        const created = factory.library();
        deps.library.create.mockResolvedValue(created);
        await expect(
          service.create({ ownerId: authStub.admin.user.id, exclusionPatterns: ['*.tmp', '*.bak'] }),
        ).resolves.toEqual(expectedLibraryShape(created));
        expect(deps.library.create).toHaveBeenCalledWith(
          expect.objectContaining({
            name: expect.any(String),
            importPaths: [],
            exclusionPatterns: ['*.tmp', '*.bak'],
          }),
        );
      },
    ],
    [
      'maps every returned library record in getAll',
      async () => {
        const { service, deps } = ctx();
        const lib = factory.library();
        deps.library.getAll.mockResolvedValue([lib]);
        await expect(service.getAll()).resolves.toEqual([expect.objectContaining({ id: lib.id })]);
      },
    ],
    [
      'rejects relative or invalid importPaths without persisting changes on update',
      async () => {
        const current = ctx();
        await initWatchEnabled(current);
        const existing = factory.library();
        current.deps.library.update.mockResolvedValue(existing);
        current.deps.library.get.mockResolvedValue(existing);
        await expect(current.service.update('library-id', { importPaths: ['foo/bar'] })).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(current.deps.library.update).not.toHaveBeenCalled();
      },
    ],
    [
      'persists valid absolute importPaths and returns the mapped library on update',
      async () => {
        const current = ctx();
        await initWatchEnabled(current);
        const existing = factory.library();
        const targetPath = `${process.cwd()}/foo/bar`;
        current.deps.library.update.mockResolvedValue(existing);
        current.deps.library.get.mockResolvedValue(existing);
        current.deps.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
        current.deps.storage.checkFileExists.mockResolvedValue(true);
        await expect(current.service.update('library-id', { importPaths: [targetPath] })).resolves.toEqual(
          mapLibrary(existing),
        );
        expect(current.deps.library.update).toHaveBeenCalledWith(
          'library-id',
          expect.objectContaining({ importPaths: [targetPath] }),
        );
      },
    ],
  ];
}

function buildLibraryWatchCases(ctx: LibraryCtx): SpecEntry[] {
  const syncEvents = ['add', 'change'] as const;
  const skippedFiles = [
    { label: 'unsupported file extensions', importPaths: ['/foo', '/bar'], exclusions: [], file: '/foo/photo.xyz' },
    {
      label: 'paths matching an exclusion glob',
      importPaths: ['/xyz', '/asdf'],
      exclusions: ['**/dir1/**'],
      file: '/xyz/dir1/photo.jpg',
    },
    {
      label: 'paths matching an exclusion glob case-insensitively',
      importPaths: ['/xyz', '/asdf'],
      exclusions: ['**/dir1/**'],
      file: '/xyz/DIR1/photo.jpg',
    },
  ];
  return [
    [
      'resolves onShutdown cleanly when the watch lock was never acquired',
      async () => {
        await expect(ctx().service.onShutdown()).resolves.toBeUndefined();
      },
    ],
    [
      'returns false when watchAll runs without holding the lock',
      async () => {
        await expect(ctx().service.watchAll()).resolves.toBe(false);
      },
    ],
    [
      'does not attach watchers to any library when folder watching is disabled',
      async () => {
        const { service, deps } = ctx();
        deps.cron.create.mockResolvedValue();
        await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchDisabled as SystemConfig });
        deps.library.getAll.mockResolvedValue([factory.library({ importPaths: ['/foo', '/bar'] })]);
        await service.watchAll();
        expect(deps.storage.watch).not.toHaveBeenCalled();
      },
    ],
    [
      'starts watching a library that declares import paths',
      async () => {
        const current = ctx();
        await initWatchEnabled(current);
        const target = factory.library({ importPaths: ['/foo', '/bar'] });
        current.deps.library.get.mockResolvedValue(target);
        current.deps.library.getAll.mockResolvedValue([target]);
        await current.service.watchAll();
        expect(current.deps.storage.watch).toHaveBeenCalledWith(
          target.importPaths,
          expect.anything(),
          expect.anything(),
        );
      },
    ],
    [
      'closes the watcher handle when unwatch is called',
      async () => {
        const current = ctx();
        await initWatchEnabled(current);
        const target = factory.library({ importPaths: ['/foo', '/bar'] });
        const closeHandle = vitest.fn();
        current.deps.library.getAll.mockResolvedValue([target]);
        current.deps.library.get.mockResolvedValue(target);
        current.deps.storage.watch.mockImplementation(makeMockWatcher({ close: closeHandle }));
        await current.service.watchAll();
        await current.service.unwatch(target.id);
        expect(closeHandle).toHaveBeenCalled();
      },
    ],
    [
      'skips watching libraries with no import paths',
      async () => {
        const current = ctx();
        await initWatchEnabled(current);
        const emptyLib = factory.library();
        current.deps.library.get.mockResolvedValue(emptyLib);
        current.deps.library.getAll.mockResolvedValue([emptyLib]);
        await current.service.watchAll();
        expect(current.deps.storage.watch).not.toHaveBeenCalled();
      },
    ],
    ...syncEvents.map((eventType): SpecEntry => [
      `queues LibrarySyncFiles on a watcher ${eventType} event`,
      async () => {
        const current = ctx();
        await initWatchEnabled(current);
        const target = factory.library({ importPaths: ['/foo', '/bar'] });
        current.deps.library.get.mockResolvedValue(target);
        current.deps.library.getAll.mockResolvedValue([target]);
        current.deps.asset.getByLibraryIdAndOriginalPath.mockResolvedValue(AssetFactory.create());
        current.deps.storage.watch.mockImplementation(
          makeMockWatcher({ items: [{ event: eventType, value: '/foo/photo.jpg' }] }),
        );
        await current.service.watchAll();
        expect(current.deps.job.queue).toHaveBeenCalledWith({
          name: JobName.LibrarySyncFiles,
          data: { libraryId: target.id, paths: ['/foo/photo.jpg'] },
        });
      },
    ]),
    [
      'queues LibraryRemoveAsset when a watched file is unlinked',
      async () => {
        const current = ctx();
        await initWatchEnabled(current);
        const target = factory.library({ importPaths: ['/foo', '/bar'] });
        const trackedAsset = AssetFactory.create();
        current.deps.library.get.mockResolvedValue(target);
        current.deps.library.getAll.mockResolvedValue([target]);
        current.deps.asset.getByLibraryIdAndOriginalPath.mockResolvedValue(trackedAsset);
        current.deps.storage.watch.mockImplementation(
          makeMockWatcher({ items: [{ event: 'unlink', value: trackedAsset.originalPath }] }),
        );
        await current.service.watchAll();
        expect(current.deps.job.queue).toHaveBeenCalledWith({
          name: JobName.LibraryRemoveAsset,
          data: { libraryId: target.id, paths: [trackedAsset.originalPath] },
        });
      },
    ],
    [
      'absorbs watcher error events without rejecting watchAll',
      async () => {
        const current = ctx();
        await initWatchEnabled(current);
        const target = factory.library({ importPaths: ['/foo', '/bar'] });
        const externalAsset = AssetFactory.create({ libraryId: target.id, isExternal: true });
        current.deps.library.get.mockResolvedValue(target);
        current.deps.asset.getByLibraryIdAndOriginalPath.mockResolvedValue(externalAsset);
        current.deps.library.getAll.mockResolvedValue([target]);
        current.deps.storage.watch.mockImplementation(
          makeMockWatcher({ items: [{ event: 'error', value: 'Error!' }] }),
        );
        await expect(current.service.watchAll()).resolves.toBeUndefined();
      },
    ],
    ...skippedFiles.map(({ label, importPaths, exclusions, file }): SpecEntry => [
      `does not enqueue sync jobs for ${label}`,
      async () => {
        const current = ctx();
        await initWatchEnabled(current);
        const target = factory.library({ importPaths, exclusionPatterns: exclusions });
        current.deps.library.get.mockResolvedValue(target);
        current.deps.library.getAll.mockResolvedValue([target]);
        current.deps.storage.watch.mockImplementation(makeMockWatcher({ items: [{ event: 'add', value: file }] }));
        await current.service.watchAll();
        expect(current.deps.job.queue).not.toHaveBeenCalled();
      },
    ]),
    [
      'closes all active library watchers on shutdown',
      async () => {
        const { service, deps } = ctx();
        const first = factory.library({ importPaths: ['/foo', '/bar'] });
        const second = factory.library({ importPaths: ['/xyz', '/asdf'] });
        const closeHandle = vitest.fn();
        deps.library.getAll.mockResolvedValue([first, second]);
        deps.library.get.mockImplementation((id) => Promise.resolve([first, second].find((item) => item.id === id)));
        deps.storage.watch.mockImplementation(makeMockWatcher({ close: closeHandle }));
        deps.cron.create.mockResolvedValue();
        await service.onConfigInit({ newConfig: systemConfigStub.libraryWatchEnabled as SystemConfig });
        await service.onShutdown();
        expect(closeHandle).toHaveBeenCalledTimes(2);
      },
    ],
  ];
}

function buildLibraryValidationCases(ctx: LibraryCtx): SpecEntry[] {
  const invalidPaths = [
    {
      label: 'non-existent path (ENOENT)',
      inputPath: '/external/user1/',
      prepare: (deps: ServiceMocks) => {
        deps.storage.stat.mockImplementation(() => {
          throw { code: 'ENOENT' };
        });
      },
      reason: LibraryImportPathReason.NotFound,
      message: 'Path does not exist (ENOENT)',
    },
    {
      label: 'regular file instead of directory',
      inputPath: '/external/user1/file',
      prepare: (deps: ServiceMocks) => {
        deps.storage.stat.mockResolvedValue({ isDirectory: () => false } as Stats);
      },
      reason: LibraryImportPathReason.NotDirectory,
      message: 'Not a directory',
    },
    {
      label: 'unexpected stat exception',
      inputPath: '/external/user1/',
      prepare: (deps: ServiceMocks) => {
        deps.storage.stat.mockImplementation(() => {
          throw new Error('Unknown error');
        });
      },
      reason: LibraryImportPathReason.Unavailable,
      message: 'Error: Unknown error',
    },
    {
      label: 'unreadable directory permissions',
      inputPath: '/external/user1/',
      prepare: (deps: ServiceMocks) => {
        deps.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
        deps.storage.checkFileExists.mockResolvedValue(false);
      },
      reason: LibraryImportPathReason.NotReadable,
      message: 'Lacking read permission for folder',
    },
  ];
  return [
    [
      'returns an empty list when no importPaths are provided',
      async () => {
        await expect(ctx().service.validate('library-id', {})).resolves.toEqual({ importPaths: [] });
      },
    ],
    [
      'marks an existing readable directory as Valid',
      async () => {
        const { service, deps } = ctx();
        deps.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
        deps.storage.checkFileExists.mockResolvedValue(true);
        await expect(service.validate('library-id', { importPaths: ['/external/user1/'] })).resolves.toEqual({
          importPaths: [{ importPath: '/external/user1/', isValid: true, reason: LibraryImportPathReason.Valid }],
        });
      },
    ],
    ...invalidPaths.map(({ label, inputPath, prepare, reason, message }): SpecEntry => [
      `reports invalid status for ${label}`,
      async () => {
        const { service, deps } = ctx();
        prepare(deps);
        await expect(service.validate('library-id', { importPaths: [inputPath] })).resolves.toEqual({
          importPaths: [{ importPath: inputPath, isValid: false, reason, message }],
        });
      },
    ]),
    [
      'rejects a relative importPath and suggests an absolute path',
      async () => {
        const cwd = process.cwd();
        await expect(ctx().service.validate('library-id', { importPaths: ['relative/path'] })).resolves.toEqual({
          importPaths: [
            {
              importPath: 'relative/path',
              isValid: false,
              reason: LibraryImportPathReason.NotAbsolute,
              message: `Import path must be absolute, try ${cwd}/relative/path`,
            },
          ],
        });
      },
    ],
    [
      'rejects import paths located inside the managed media storage folder',
      async () => {
        const { service, deps } = ctx();
        const candidates = ['/data/thumbs', `${process.cwd()}/xyz`, '/data/library'];
        const target = factory.library({ importPaths: candidates });
        deps.storage.stat.mockResolvedValue({ isDirectory: () => true } as Stats);
        deps.storage.checkFileExists.mockImplementation((candidate) => Promise.resolve(candidate === candidates[1]));
        await expect(service.validate(target.id, { importPaths: candidates })).resolves.toEqual({
          importPaths: [
            {
              importPath: candidates[0],
              isValid: false,
              reason: LibraryImportPathReason.UploadFolder,
              message: 'Cannot use media upload folder for external libraries',
            },
            {
              importPath: candidates[1],
              isValid: true,
              reason: LibraryImportPathReason.Valid,
            },
            {
              importPath: candidates[2],
              isValid: false,
              reason: LibraryImportPathReason.UploadFolder,
              message: 'Cannot use media upload folder for external libraries',
            },
          ],
        });
      },
    ],
  ];
}
