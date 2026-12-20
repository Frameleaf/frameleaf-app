import { ConflictException } from '@nestjs/common';
import { ErrorMessages } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { JobStatus, SystemMetadataKey } from 'src/enum.js';
import { StorageService } from 'src/services/storage.service.js';
import { FrameleafStartupError } from 'src/utils/misc.js';
import * as configMockMod from 'test/repositories/config.repository.mock.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { mockEnvData } = configMockMod;
const { retainFileSpy } = vi.hoisted(() => ({ retainFileSpy: vi.fn() }));

vi.mock('src/utils/media-health-roots.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/media-health-roots.js')>()),
  retainFile: retainFileSpy,
}));

const managedFolders = ['backups', 'encoded-video', 'exports', 'library', 'profile', 'thumbs', 'upload'] as const;
const buildMountFlags = (disabled: ReadonlySet<string> = new Set()) => ({
  mountChecks: Object.fromEntries(managedFolders.map((folder) => [folder, !disabled.has(folder)])),
});
describe('StorageService', suiteBlock_1);
function suiteBlock_1() {
  let service: StorageService;
  let deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(StorageService);
    service = harness.sut;
    deps = harness.mocks;
    retainFileSpy.mockReset();
  };
  beforeEach(initHarness);
  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }
  describe('storage bootstrap checks', suiteBlock_3);
  function suiteBlock_3() {
    describe('media location sample checks', () => {
      beforeEach(() => {
        deps.config.getEnv.mockReturnValue(
          mockEnvData({ storage: { mediaLocation: '/new', importRoots: [], ignoreMountCheckErrors: false } }),
        );
        deps.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(key === SystemMetadataKey.MediaLocation ? { location: '/old' } : { mountChecks: {} }),
        );
      });

      it.each([
        [['/old-sibling/thumb.jpg', '/old/thumb.jpg']],
        [['/old/thumb.jpg', '/old-sibling/thumb.jpg']],
        [['/old/thumb.jpg', '/elsewhere/thumb.jpg']],
      ])('aborts migration when sampled paths %j are inconsistent with the previous root', async (samplePaths) => {
        deps.asset.getFileSamples.mockResolvedValue(samplePaths.map((path) => ({ assetId: newUuid(), path })));

        await expect(service.onBootstrap()).rejects.toThrow(ErrorMessages.InconsistentMediaLocation);

        expect(deps.database.migrateFilePaths).not.toHaveBeenCalled();
        expect(deps.systemMetadata.set).not.toHaveBeenCalledWith(SystemMetadataKey.MediaLocation, expect.anything());
      });

      it.each([
        ['/old', ['/old', '/old/thumb.jpg']],
        ['/old/', ['/old/thumb.jpg', '/old/nested/thumb.jpg']],
        ['/', ['/thumb.jpg', '/nested/thumb.jpg']],
        [String.raw`C:\old`, [String.raw`C:\old\thumb.jpg`, String.raw`C:\old/nested/thumb.jpg`]],
        ['C:\\old\\', [String.raw`C:\old\thumb.jpg`]],
        [String.raw`\\server\share`, [String.raw`\\server\share\thumb.jpg`]],
      ])('migrates file paths when every sample falls under %s', async (previousRoot, samplePaths) => {
        deps.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(key === SystemMetadataKey.MediaLocation ? { location: previousRoot } : { mountChecks: {} }),
        );
        deps.asset.getFileSamples.mockResolvedValue(samplePaths.map((path) => ({ assetId: newUuid(), path })));

        await expect(service.onBootstrap()).resolves.toBeUndefined();

        expect(deps.database.migrateFilePaths).toHaveBeenCalledWith(previousRoot, '/new');
        expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.MediaLocation, { location: '/new' });
      });
    });

    it('renames a previously verified legacy marker before verifying write access', async () => {
      deps.config.getEnv.mockReturnValue(
        mockEnvData({ storage: { mediaLocation: '/data', importRoots: [], ignoreMountCheckErrors: false } }),
      );
      deps.systemMetadata.get.mockResolvedValue({ mountChecks: { upload: true } });
      deps.asset.getFileSamples.mockResolvedValue([]);
      deps.storage.readFile.mockImplementation((filePath) => {
        if (filePath.endsWith('/upload/.frameleaf')) {
          return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
        }
        return Promise.resolve(Buffer.from('existing marker'));
      });

      await expect(service.onBootstrap()).resolves.toBeUndefined();

      expect(deps.storage.readFile).toHaveBeenCalledWith('/data/upload/.immich');
      expect(deps.storage.rename).toHaveBeenCalledWith('/data/upload/.immich', '/data/upload/.frameleaf');
      expect(deps.storage.overwriteFile).toHaveBeenCalledWith('/data/upload/.frameleaf', expect.any(Buffer));
      expect(deps.storage.createFile).not.toHaveBeenCalledWith('/data/upload/.frameleaf', expect.anything());
    });

    it('refuses to recreate a verified mount marker when neither file is present', specCase_missingMarker);
    async function specCase_missingMarker() {
      deps.systemMetadata.get.mockResolvedValue({ mountChecks: { upload: true } });
      deps.storage.readFile.mockImplementation((filePath) => {
        if (filePath.includes('/upload/')) {
          return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
        }
        return Promise.resolve(Buffer.from('marker'));
      });
      await expect(service.onBootstrap()).rejects.toBeInstanceOf(FrameleafStartupError);
      expect(deps.storage.rename).not.toHaveBeenCalled();
      expect(deps.storage.createFile).not.toHaveBeenCalledWith('/data/upload/.frameleaf', expect.anything());
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    }
    it('does not fall back to the legacy marker name on permission errors', specCase_permErr);
    async function specCase_permErr() {
      deps.systemMetadata.get.mockResolvedValue({ mountChecks: { upload: true } });
      deps.storage.readFile.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
      await expect(service.onBootstrap()).rejects.toBeInstanceOf(FrameleafStartupError);
      expect(deps.storage.rename).not.toHaveBeenCalled();
      expect(deps.storage.readFile).not.toHaveBeenCalledWith(expect.stringContaining('/.immich'));
    }
    it('initializes all managed folders and enables mount checks on first boot', specCase_4);
    async function specCase_4() {
      deps.systemMetadata.get.mockResolvedValue(null);
      deps.asset.getFileSamples.mockResolvedValue([]);
      const storageOpts = { ignoreMountCheckErrors: false, importRoots: [], mediaLocation: '/data' };
      deps.config.getEnv.mockReturnValue(mockEnvData({ storage: storageOpts }));
      await expect(service.onBootstrap()).resolves.toBeUndefined();
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.SystemFlags, buildMountFlags());
      for (const folder of managedFolders) {
        expect(deps.storage.mkdirSync).toHaveBeenCalledWith(expect.stringContaining(`/data/${folder}`));
        expect(deps.storage.createFile).toHaveBeenCalledWith(
          expect.stringContaining(`/data/${folder}/.frameleaf`),
          expect.any(Buffer),
        );
      }
      expect(deps.storage.mkdirSync).toHaveBeenCalledWith('/data/imports');
    }

    it('creates markers only for folders not yet enabled in mountChecks', specCase_5);
    async function specCase_5() {
      deps.systemMetadata.get.mockResolvedValue(buildMountFlags(new Set(['backups', 'library'])));
      deps.asset.getFileSamples.mockResolvedValue([]);
      const storageOpts = { ignoreMountCheckErrors: false, importRoots: [], mediaLocation: '/data' };
      deps.config.getEnv.mockReturnValue(mockEnvData({ storage: storageOpts }));
      await expect(service.onBootstrap()).resolves.toBeUndefined();

      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.SystemFlags, buildMountFlags());
      expect(deps.storage.mkdirSync).toHaveBeenCalledTimes(3);
      expect(deps.storage.mkdirSync).toHaveBeenCalledWith('/data/imports');
      expect(deps.storage.mkdirSync).toHaveBeenCalledWith(expect.stringContaining('/data/library'));
      expect(deps.storage.mkdirSync).toHaveBeenCalledWith(expect.stringContaining('/data/backups'));
      expect(deps.storage.createFile).toHaveBeenCalledTimes(2);
      const anyBuf = expect.any(Buffer);
      expect(deps.storage.createFile).toHaveBeenCalledWith(expect.stringContaining('/data/library/.frameleaf'), anyBuf);
      expect(deps.storage.createFile).toHaveBeenCalledWith(expect.stringContaining('/data/backups/.frameleaf'), anyBuf);
    }

    it('fails startup when an expected .frameleaf marker cannot be read', specCase_6);
    async function specCase_6() {
      deps.systemMetadata.get.mockResolvedValue({ mountChecks: { upload: true } });
      deps.storage.readFile.mockRejectedValue(new Error("ENOENT: no such file or directory, open '/app/.frameleaf'"));

      await expect(service.onBootstrap()).rejects.toThrow('Failed to read');

      expect(deps.storage.createOrOverwriteFile).not.toHaveBeenCalled();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    }

    it('fails startup when an existing .frameleaf marker is read-only', specCase_7);
    async function specCase_7() {
      deps.systemMetadata.get.mockResolvedValue({ mountChecks: { upload: true } });
      const readOnlyErr = new Error("ENOENT: no such file or directory, open '/app/.frameleaf'");
      deps.storage.overwriteFile.mockRejectedValue(readOnlyErr);
      await expect(service.onBootstrap()).rejects.toThrow('Failed to write');
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    }
    it('logs a warning and continues when a mount marker already exists on disk', specCase_8);
    async function specCase_8() {
      const existsErr = Object.assign(new Error('Error creating file'), { code: 'EEXIST' });
      deps.systemMetadata.get.mockResolvedValue({ mountChecks: {} });
      deps.storage.createFile.mockRejectedValue(existsErr);
      deps.asset.getFileSamples.mockResolvedValue([]);
      await expect(service.onBootstrap()).resolves.toBeUndefined();
      expect(deps.logger.warn).toHaveBeenCalledWith('Found existing mount file, skipping creation');
    }
    it('throws FrameleafStartupError when creating a mount marker fails unexpectedly', specCase_9);
    async function specCase_9() {
      deps.systemMetadata.get.mockResolvedValue({ mountChecks: {} });
      deps.storage.createFile.mockRejectedValue(new Error('Error creating file'));
      await expect(service.onBootstrap()).rejects.toBeInstanceOf(FrameleafStartupError);
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    }
    it('bypasses mount verification errors when ignoreMountCheckErrors is enabled', specCase_10);
    async function specCase_10() {
      deps.systemMetadata.get.mockResolvedValue({ mountChecks: { upload: true } });
      deps.config.getEnv.mockReturnValue(mockEnvData({ storage: { ignoreMountCheckErrors: true, importRoots: [] } }));
      deps.asset.getFileSamples.mockResolvedValue([]);
      const readOnlyErr = new Error("ENOENT: no such file or directory, open '/app/.frameleaf'");
      deps.storage.overwriteFile.mockRejectedValue(readOnlyErr);
      await expect(service.onBootstrap()).resolves.toBeUndefined();
      expect(deps.systemMetadata.set).not.toHaveBeenCalledWith(SystemMetadataKey.SystemFlags, expect.anything());
    }
  }
  describe('file deletion job', suiteBlock_11);
  function suiteBlock_11() {
    beforeEach(setupHook_1);
    function setupHook_1() {
      deps.physicalFile.deleteUnreferencedPath.mockImplementation((async (
        _path: string,
        unlinkFn: () => Promise<void>,
      ) => {
        await unlinkFn();
        return { deleted: true, references: 0 };
      }) as never);
    }
    it('emits AssetDelete once the database confirms asset removal committed', specCase_3);
    async function specCase_3() {
      deps.asset.getById.mockResolvedValue(undefined);
      await service.handleDeleteFiles({ files: [], removedAssetId: 'asset-id', removedAssetOwnerId: 'user-id' });
      expect(deps.event.emit).toHaveBeenCalledWith('AssetDelete', { assetId: 'asset-id', userId: 'user-id' });
    }
    it('suppresses AssetDelete if the asset row is still present', async () => {
      deps.asset.getById.mockResolvedValue({ id: 'asset-id' } as never);

      await service.handleDeleteFiles({ files: [], removedAssetId: 'asset-id', removedAssetOwnerId: 'user-id' });

      expect(deps.event.emit).not.toHaveBeenCalled();
    });

    it('propagates failures raised while emitting AssetDelete', specCase_1);
    async function specCase_1() {
      deps.asset.getById.mockResolvedValue(undefined);
      deps.event.emit.mockRejectedValue(new Error('Announcement unavailable'));
      await expect(
        service.handleDeleteFiles({ files: [], removedAssetId: 'asset-id', removedAssetOwnerId: 'user-id' }),
      ).rejects.toThrow('Announcement unavailable');
    }
    it('ignores null and undefined entries in the file list', specCase_12);
    async function specCase_12() {
      await service.handleDeleteFiles({ files: [undefined, null] });

      expect(deps.physicalFile.deleteUnreferencedPath).not.toHaveBeenCalled();
      expect(deps.storage.unlink).not.toHaveBeenCalled();
    }
    it('prunes empty generated directories while sparing active attempt staging folders', async () => {
      StorageCore.setMediaLocation('/data');
      const leafDir = '/data/thumbs/user-id/ab/cd';
      const stopped = { job: '11111111-1111-4111-8111-111111111111', token: '22222222-2222-4222-8222-222222222222' };
      const active = { job: '33333333-3333-4333-8333-333333333333', token: '44444444-4444-4444-8444-444444444444' };

      deps.storage.readdir.mockImplementation((dir: string) =>
        Promise.resolve(
          dir === `${leafDir}/.attempts`
            ? [stopped.job, active.job]
            : dir === `${leafDir}/.attempts/${stopped.job}`
              ? [stopped.token]
              : [active.token],
        ),
      );
      deps.job.getStoppedClaims.mockResolvedValue(new Set([`${stopped.job}/${stopped.token}`]));
      deps.storage.removeDirIfEmpty.mockResolvedValue(true);

      await service.handleDeleteFiles({
        files: [`${leafDir}/asset-thumbnail.webp`, `${leafDir}/asset-preview.jpeg`],
      });

      expect(deps.job.getStoppedClaims).toHaveBeenCalledWith([
        { jobId: stopped.job, token: stopped.token },
        { jobId: active.job, token: active.token },
      ]);
      expect(deps.storage.removeEmptyDirs).toHaveBeenCalledTimes(1);
      expect(deps.storage.removeEmptyDirs).toHaveBeenCalledWith(
        `${leafDir}/.attempts/${stopped.job}/${stopped.token}`,
        true,
      );
      expect(deps.storage.removeDirIfEmpty).toHaveBeenCalledWith(`${leafDir}/.attempts/${stopped.job}`);
      expect(deps.storage.removeDirIfEmpty).not.toHaveBeenCalledWith(`${leafDir}/.attempts/${active.job}`);
      expect(deps.storage.removeDirIfEmpty).toHaveBeenCalledWith(`${leafDir}/.attempts`);
      expect(deps.storage.removeDirIfEmpty).toHaveBeenCalledWith(leafDir);
      expect(deps.storage.removeDirIfEmpty).toHaveBeenCalledWith('/data/thumbs/user-id/ab');
      expect(deps.storage.removeDirIfEmpty).not.toHaveBeenCalledWith('/data/thumbs/user-id');
    });

    it('still returns Success if empty-directory cleanup errors after unlinking', async () => {
      deps.job.getStoppedClaims.mockRejectedValue(new Error('database unavailable'));
      StorageCore.setMediaLocation('/data');
      deps.storage.readdir.mockResolvedValue([]);

      await expect(
        service.handleDeleteFiles({ files: ['/data/thumbs/user-id/ab/cd/asset-thumbnail.webp'] }),
      ).resolves.toBe(JobStatus.Success);
      expect(deps.storage.unlink).toHaveBeenCalledWith('/data/thumbs/user-id/ab/cd/asset-thumbnail.webp');
    });

    it('never attempts directory pruning outside generated-file trees', async () => {
      StorageCore.setMediaLocation('/data');

      await service.handleDeleteFiles({ files: ['/data/library/user-id/ab/cd/photo.jpg', '/mnt/photos/photo.jpg'] });

      expect(deps.storage.readdir).not.toHaveBeenCalled();
      expect(deps.storage.removeDirIfEmpty).not.toHaveBeenCalled();
    });

    it('rethrows a ConflictException for a changed original after processing remaining files', specCase_11);
    async function specCase_11() {
      deps.physicalFile.deleteUnreferencedPath.mockImplementation((async (
        targetPath: string,
        unlinkFn: () => Promise<void>,
      ) => {
        if (targetPath === 'path/to/changed') {
          throw new ConflictException('Original registration changed; retry file trash');
        }
        await unlinkFn();
        return { deleted: true, references: 0 };
      }) as never);

      await expect(service.handleDeleteFiles({ files: ['path/to/changed', 'path/to/other'] })).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(deps.storage.unlink).toHaveBeenCalledWith('path/to/other');
      expect(deps.storage.unlink).not.toHaveBeenCalledWith('path/to/changed');
    }

    it('swallows individual unlink errors during file deletion', specCase_13);
    async function specCase_13() {
      deps.storage.unlink.mockRejectedValue(new Error('something-went-wrong'));
      await service.handleDeleteFiles({ files: ['path/to/something'] });
      expect(deps.storage.unlink).toHaveBeenCalledWith('path/to/something');
    }
    it('forwards additional original owner and checksum metadata for file-trash retention', async () => {
      const secondaryOriginal = {
        path: '/data/upload/owner/extra.raw',
        ownerId: 'owner-id',
        assetId: 'asset-id',
        originalFileName: 'camera-original.raw',
        checksum: '07'.repeat(20),
        sizeInBytes: 42,
      };

      await service.handleDeleteFiles({
        files: [secondaryOriginal.path],
        removedAssetId: secondaryOriginal.assetId,
        additionalOriginals: [secondaryOriginal],
      });

      expect(deps.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(
        secondaryOriginal.path,
        expect.any(Function),
        {
          removedAssetId: secondaryOriginal.assetId,
          trash: {
            move: expect.any(Function),
            original: {
              ownerId: secondaryOriginal.ownerId,
              assetId: secondaryOriginal.assetId,
              originalFileName: secondaryOriginal.originalFileName,
              checksum: Buffer.from(secondaryOriginal.checksum, 'hex'),
              sizeInBytes: secondaryOriginal.sizeInBytes,
            },
          },
        },
      );
    });

    it('moves unreferenced originals into file trash via retainFile instead of unlinking', specCase_retainFile);
    async function specCase_retainFile() {
      const digest = Buffer.from('a'.repeat(64), 'hex');
      deps.physicalFile.deleteUnreferencedPath.mockImplementation((async (
        targetPath: string,
        _unlinkFn: () => Promise<void>,
        options: { trash?: { move: (from: string, to: string) => Promise<void> } },
      ) => {
        await options.trash!.move(targetPath, '/data/file-trash/id/photo.jpg');
        return { deleted: true, references: 0, trashed: true };
      }) as never);

      await service.handleDeleteFiles({
        files: ['/data/library/user/photo.jpg', '/data/thumbs/user/thumb.webp'],
        removedAssetId: 'asset-id',
        original: {
          path: '/data/library/user/photo.jpg',
          ownerId: 'user-id',
          assetId: 'asset-id',
          originalFileName: 'photo.jpg',
          checksum: digest.toString('hex'),
          sizeInBytes: 42,
        },
      });

      expect(deps.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(
        '/data/library/user/photo.jpg',
        expect.any(Function),
        {
          removedAssetId: 'asset-id',
          trash: {
            move: expect.any(Function),
            original: {
              checksum: digest,
              sizeInBytes: 42,
              ownerId: 'user-id',
              assetId: 'asset-id',
              originalFileName: 'photo.jpg',
            },
          },
        },
      );
      expect(deps.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(
        '/data/thumbs/user/thumb.webp',
        expect.any(Function),
        { removedAssetId: 'asset-id', trash: { move: expect.any(Function) } },
      );
      expect(retainFileSpy).toHaveBeenCalledWith('/data/library/user/photo.jpg', '/data/file-trash/id/photo.jpg');
      expect(deps.storage.unlink).not.toHaveBeenCalled();
    }
    it('unlinks an unreferenced file on disk', specCase_14);
    async function specCase_14() {
      await service.handleDeleteFiles({ files: ['path/to/something'] });
      expect(deps.storage.unlink).toHaveBeenCalledWith('path/to/something');
    }
    it('preserves a shared file that still has live references', async () => {
      deps.physicalFile.deleteUnreferencedPath.mockResolvedValue({ deleted: false, references: 1 } as never);

      await service.handleDeleteFiles({ files: ['path/to/shared-original'] });

      expect(deps.storage.unlink).not.toHaveBeenCalled();
    });

    it('passes removedAssetId so rolled-back deletions retain all files (FL-169)', async () => {
      const removedAssetId = newUuid();

      await service.handleDeleteFiles({ files: ['path/to/frame.jpeg'], removedAssetId });

      expect(deps.physicalFile.deleteUnreferencedPath).toHaveBeenCalledWith(
        'path/to/frame.jpeg',
        expect.any(Function),
        expect.objectContaining({ removedAssetId }),
      );
    });
  }
}
