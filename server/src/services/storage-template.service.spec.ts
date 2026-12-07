import { BadRequestException, ConflictException } from '@nestjs/common';
import { DateTime } from 'luxon';
import { Stats, constants } from 'node:fs';
import type { PendingAssetMove } from 'src/repositories/move.repository.js';
import { SystemConfig, defaults } from 'src/dtos/config.dto.js';
import { AssetFileType, AssetPathType, AssetType, JobName, JobStatus, QueueName } from 'src/enum.js';
import { StorageTemplateService } from 'src/services/storage-template.service.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { userStub } from 'test/fixtures/user.stub.js';
import { getForAlbum, getForStorageTemplate } from 'test/mappers.js';
import { ServiceMocks, makeStream, newTestService } from 'test/utils.js';

const motionAsset = AssetFactory.from({ type: AssetType.Video }).exif().build();
const stillAsset = AssetFactory.from({ livePhotoVideoId: motionAsset.id }).exif().build();

describe(StorageTemplateService.name, () => {
  let sut: StorageTemplateService;
  let mocks: ServiceMocks;

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  /**
   * The originals whose move committed (FL-179): the rename and the new path are one unit in
   * `AssetRepository.moveFile`, whose mock runs the rename as the repository does.
   */
  const movedOriginals = async () => {
    const moved: Array<{ id: string; originalPath: string }> = [];
    for (const [index, [move]] of mocks.asset.moveFile.mock.calls.entries()) {
      const result = await mocks.asset.moveFile.mock.results[index].value;
      if (move.pathType === AssetPathType.Original && result === 'moved') {
        moved.push({ id: move.assetId, originalPath: move.to });
      }
    }
    return moved;
  };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(StorageTemplateService));

    mocks.systemMetadata.get.mockResolvedValue({ storageTemplate: { enabled: true } });

    sut.onConfigInit({ newConfig: defaults });
  });

  describe('storage migration (FL-349)', () => {
    const counts = { active: 0, completed: 3, failed: 0, delayed: 0, waiting: 0, paused: 0 };

    it('reports the template and where the migration queue stands', async () => {
      mocks.job.isActive.mockResolvedValue(true);
      mocks.job.isPaused.mockResolvedValue(false);
      mocks.job.hasUnfinishedWork.mockResolvedValue(true);
      mocks.job.getJobCounts.mockResolvedValue({ ...counts, active: 1 });
      mocks.asset.countUploadedOriginals.mockResolvedValue(31_920);

      await expect(sut.getMigrationStatus()).resolves.toEqual({
        enabled: true,
        template: defaults.storageTemplate.template,
        isActive: true,
        isPaused: false,
        hasUnfinishedWork: true,
        statistics: { ...counts, active: 1 },
        // FL-365: what a re-file checks
        candidates: 31_920,
      });
      expect(mocks.job.getJobCounts).toHaveBeenCalledWith(QueueName.StorageTemplateMigration);
    });

    it('starts the migration job in the background', async () => {
      mocks.job.isActive.mockResolvedValue(false);
      mocks.job.isPaused.mockResolvedValue(false);
      mocks.job.hasUnfinishedWork.mockResolvedValue(true);
      mocks.job.getJobCounts.mockResolvedValue({ ...counts, waiting: 1 });

      const status = await sut.runMigration();

      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.StorageTemplateMigration });
      expect(status).toEqual(expect.objectContaining({ enabled: true, hasUnfinishedWork: true }));
    });

    it('refuses to start while the storage template is off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ storageTemplate: { enabled: false } });

      await expect(sut.runMigration()).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('refuses to start a second run while one is running', async () => {
      mocks.job.isActive.mockResolvedValue(true);

      await expect(sut.runMigration()).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('onConfigValidate', () => {
    it('should allow valid templates', () => {
      expect(() =>
        sut.onConfigValidate({
          newConfig: {
            storageTemplate: {
              template:
                '{{y}}{{M}}{{W}}{{d}}{{h}}{{m}}{{s}}{{filename}}{{ext}}{{filetype}}{{filetypefull}}{{assetId}}{{#if album}}{{album}}{{else}}other{{/if}}',
            },
          } as SystemConfig,
          oldConfig: {} as SystemConfig,
        }),
      ).not.toThrow();
    });

    it('should fail for an invalid template', () => {
      expect(() =>
        sut.onConfigValidate({
          newConfig: {
            storageTemplate: {
              template: '{{foo}}',
            },
          } as SystemConfig,
          oldConfig: {} as SystemConfig,
        }),
      ).toThrow(/Invalid storage template.*/);
    });
  });

  describe('getStorageTemplateOptions', () => {
    it('should send back the datetime variables', () => {
      expect(sut.getStorageTemplateOptions()).toEqual({
        dayOptions: ['d', 'dd'],
        hourOptions: ['h', 'hh', 'H', 'HH'],
        minuteOptions: ['m', 'mm'],
        monthOptions: ['M', 'MM', 'MMM', 'MMMM'],
        presetOptions: [
          '{{y}}/{{y}}-{{MM}}-{{dd}}/{{filename}}',
          '{{y}}/{{MM}}-{{dd}}/{{filename}}',
          '{{y}}/{{MMMM}}-{{dd}}/{{filename}}',
          '{{y}}/{{MM}}/{{filename}}',
          '{{y}}/{{#if album}}{{album}}{{else}}Other/{{MM}}{{/if}}/{{filename}}',
          '{{#if album}}{{album-startDate-y}}/{{album}}{{else}}{{y}}/Other/{{MM}}{{/if}}/{{filename}}',
          '{{y}}/{{MMM}}/{{filename}}',
          '{{y}}/{{MMMM}}/{{filename}}',
          '{{y}}/{{MM}}/{{dd}}/{{filename}}',
          '{{y}}/{{MMMM}}/{{dd}}/{{filename}}',
          '{{y}}/{{y}}-{{MM}}/{{y}}-{{MM}}-{{dd}}/{{filename}}',
          '{{y}}-{{MM}}-{{dd}}/{{filename}}',
          '{{y}}-{{MMM}}-{{dd}}/{{filename}}',
          '{{y}}-{{MMMM}}-{{dd}}/{{filename}}',
          '{{y}}/{{y}}-{{MM}}/{{filename}}',
          '{{y}}/{{y}}-{{WW}}/{{filename}}',
          '{{y}}/{{y}}-{{MM}}-{{dd}}/{{assetId}}',
          '{{y}}/{{y}}-{{MM}}/{{assetId}}',
          '{{y}}/{{y}}-{{WW}}/{{assetId}}',
          '{{album}}/{{filename}}',
          '{{make}}/{{model}}/{{lensModel}}/{{filename}}',
        ],
        secondOptions: ['s', 'ss', 'SSS'],
        weekOptions: ['W', 'WW'],
        yearOptions: ['y', 'yy'],
      });
    });
  });

  describe('onAssetMetadataExtracted', () => {
    it('queues the move while the template is on', async () => {
      await sut.onAssetMetadataExtracted({ source: 'upload', assetId: 'asset-1' } as never);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.StorageTemplateMigrationSingle,
        data: { source: 'upload', id: 'asset-1' },
      });
    });

    it('goes straight to thumbnails while the template is off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ storageTemplate: { enabled: false } });
      await sut.onAssetMetadataExtracted({ source: 'upload', assetId: 'asset-1' } as never);
      expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
        name: JobName.AssetGenerateThumbnails,
        data: { source: 'upload', id: 'asset-1' },
      });
    });

    it('queues nothing for a re-read while the template is off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ storageTemplate: { enabled: false } });
      await sut.onAssetMetadataExtracted({ source: 'sidecar-write', assetId: 'asset-1' } as never);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('handleMigrationSingle', () => {
    it.each(['../owner-sibling/{{filename}}', '../owner'])(
      'refuses destination outside its library: %s',
      async (template) => {
        const user = UserFactory.from({ storageLabel: 'owner' }).build();
        const asset = AssetFactory.from().owner(user).exif().build();
        const config = structuredClone(defaults);
        config.storageTemplate.template = template;
        sut.onConfigInit({ newConfig: config });
        mocks.user.get.mockResolvedValue(user);
        mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(asset));

        await sut.handleMigrationSingle({ id: asset.id });

        expect(mocks.move.create).not.toHaveBeenCalled();
        expect(mocks.storage.link).not.toHaveBeenCalled();
        expect(mocks.asset.moveFile).not.toHaveBeenCalled();
        expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('invalid path'));
      },
    );

    it('skips, rather than fails, an asset deleted after the job was queued', async () => {
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(void 0);

      await expect(sut.handleMigrationSingle({ id: testAsset.id })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.user.get).not.toHaveBeenCalled();
      expect(mocks.storage.link).not.toHaveBeenCalled();
    });

    it('should skip when storage template is disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ storageTemplate: { enabled: false } });

      await expect(sut.handleMigrationSingle({ id: testAsset.id })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.asset.getByIds).not.toHaveBeenCalled();
      expect(mocks.storage.checkFileExists).not.toHaveBeenCalled();
      expect(mocks.storage.link).not.toHaveBeenCalled();
      expect(mocks.storage.copyFile).not.toHaveBeenCalled();
      expect(await movedOriginals()).toEqual([]);
      expect(mocks.move.create).not.toHaveBeenCalled();
      expect(mocks.move.update).not.toHaveBeenCalled();
      expect(mocks.storage.stat).not.toHaveBeenCalled();
    });

    it('moves nothing for a primary deleted while its move was queued (Review Focus 2)', async () => {
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(void 0);

      await sut.handleMigrationSingle({ id: testAsset.id });

      expect(mocks.storage.link).not.toHaveBeenCalled();
      expect(mocks.storage.copyFile).not.toHaveBeenCalled();
      expect(mocks.move.create).not.toHaveBeenCalled();
      expect(mocks.physicalFile.updateOriginalPhysicalPathForAsset).not.toHaveBeenCalled();
    });

    it("moves a shared file to its newly elected primary's template path", async () => {
      const asset = AssetFactory.from({
        physicalOriginalFileId: 'physical-file-id',
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();
      const newPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;
      mocks.user.get.mockResolvedValue(userStub.user1);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(asset));
      mocks.physicalFile.isOriginalCanonical.mockResolvedValue(true);
      mocks.move.create.mockResolvedValueOnce({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath,
      });

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.physicalFile.isOriginalCanonical).toHaveBeenCalledWith(asset.id, 'physical-file-id');
      expect(await movedOriginals()).toContainEqual({ id: asset.id, originalPath: newPath });
    });

    describe('a non-primary asset sharing its original', () => {
      // a move is recorded before the file is touched, so the record names where each file was sent
      const sidecarMoves = () =>
        mocks.move.create.mock.calls
          .map(([move]) => move)
          .filter((move) => move.pathType === AssetFileType.Sidecar)
          .map((move) => move.newPath);

      it('keeps its per-asset sidecar path when its shared original cannot reserve a template path', async () => {
        const asset = AssetFactory.from({
          physicalOriginalFileId: 'physical-file-id',
          originalPath: '/data/library/primary-owner/2022/2022-06-19/shared.jpg',
          fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
        })
          .file({ type: AssetFileType.Sidecar, path: '/data/upload/own/sidecar.xmp' })
          .exif()
          .build();
        mocks.user.get.mockResolvedValue(userStub.user1);
        mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(asset));
        mocks.physicalFile.isOriginalCanonical.mockResolvedValue(false);

        await sut.handleMigrationSingle({ id: asset.id });

        expect(await movedOriginals()).toEqual([]);
        expect(sidecarMoves()).toEqual([]);
        // FL-417: the photo shows its own template path, in its owner's folder
        expect(mocks.asset.update).toHaveBeenCalledWith({
          id: asset.id,
          libraryPath: expect.stringContaining(`/data/library/${asset.ownerId}/2022/2022-06-19/`),
        });
      });

      it("never moves its sidecar onto the primary owner's sidecar beside the shared original", async () => {
        const asset = AssetFactory.from({
          physicalOriginalFileId: 'physical-file-id',
          fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
        })
          .file({ type: AssetFileType.Sidecar, path: '/data/upload/own/sidecar.xmp' })
          .exif()
          .build();
        // the template renders exactly the shared original's path
        const sharedPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;
        mocks.user.get.mockResolvedValue(userStub.user1);
        mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(
          getForStorageTemplate({ ...asset, originalPath: sharedPath }),
        );
        mocks.physicalFile.isOriginalCanonical.mockResolvedValue(false);

        await sut.handleMigrationSingle({ id: asset.id });

        expect(sidecarMoves()).not.toContain(`${sharedPath}.xmp`);
      });
    });

    it('should migrate single moving picture', async () => {
      const motionAsset = AssetFactory.from({
        type: AssetType.Video,

        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();
      const stillAsset = AssetFactory.from({
        livePhotoVideoId: motionAsset.id,

        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();

      mocks.user.get.mockResolvedValue(userStub.user1);
      const newMotionPicturePath = `/data/library/${motionAsset.ownerId}/2022/2022-06-19/${stillAsset.originalFileName.slice(0, -4)}.mp4`;
      const newStillPicturePath = `/data/library/${stillAsset.ownerId}/2022/2022-06-19/${stillAsset.originalFileName}`;

      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(stillAsset));
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(motionAsset));

      mocks.move.create.mockResolvedValueOnce({
        id: '123',
        entityId: stillAsset.id,
        pathType: AssetPathType.Original,
        oldPath: stillAsset.originalPath,
        newPath: newStillPicturePath,
      });

      mocks.move.create.mockResolvedValueOnce({
        id: '124',
        entityId: motionAsset.id,
        pathType: AssetPathType.Original,
        oldPath: motionAsset.originalPath,
        newPath: newMotionPicturePath,
      });

      await expect(sut.handleMigrationSingle({ id: stillAsset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.storage.checkFileExists).toHaveBeenCalledTimes(2);
      expect(await movedOriginals()).toContainEqual({ id: stillAsset.id, originalPath: newStillPicturePath });
      expect(await movedOriginals()).toContainEqual({ id: motionAsset.id, originalPath: newMotionPicturePath });
      // FL-1985: the motion part is encoded again from where the still's move put it
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.AssetEncodeVideo, data: { id: motionAsset.id } });
    });

    it('does not encode a motion part again that the still left where it was (FL-1985)', async () => {
      const motionAsset = AssetFactory.from({
        type: AssetType.Video,
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();
      const stillAsset = AssetFactory.from({
        livePhotoVideoId: motionAsset.id,
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();
      motionAsset.originalPath = `/data/library/${motionAsset.ownerId}/2022/2022-06-19/${stillAsset.originalFileName.slice(0, -4)}.mp4`;
      const newStillPicturePath = `/data/library/${stillAsset.ownerId}/2022/2022-06-19/${stillAsset.originalFileName}`;
      mocks.user.get.mockResolvedValue(userStub.user1);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(stillAsset));
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(motionAsset));
      mocks.move.create.mockResolvedValueOnce({
        id: '123',
        entityId: stillAsset.id,
        pathType: AssetPathType.Original,
        oldPath: stillAsset.originalPath,
        newPath: newStillPicturePath,
      });

      await expect(sut.handleMigrationSingle({ id: stillAsset.id })).resolves.toBe(JobStatus.Success);

      expect(await movedOriginals()).toContainEqual({ id: stillAsset.id, originalPath: newStillPicturePath });
      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.AssetEncodeVideo }));
    });

    it('should migrate live photo motion video alongside the still image using album in path', async () => {
      const motionAsset = AssetFactory.from({
        type: AssetType.Video,
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();
      const stillAsset = AssetFactory.from({
        livePhotoVideoId: motionAsset.id,
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();

      const album = AlbumFactory.from()
        .asset({}, (builder) => builder.exif())
        .build();
      const config = structuredClone(defaults);
      config.storageTemplate.template = '{{y}}/{{#if album}}{{album}}{{else}}other/{{MM}}{{/if}}/{{filename}}';
      sut.onConfigInit({ newConfig: config });

      mocks.user.get.mockResolvedValue(userStub.user1);

      const newMotionPicturePath = `/data/library/${motionAsset.ownerId}/2022/${album.albumName}/${stillAsset.originalFileName.slice(0, -4)}.mp4`;
      const newStillPicturePath = `/data/library/${stillAsset.ownerId}/2022/${album.albumName}/${stillAsset.originalFileName}`;

      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(stillAsset));
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(motionAsset));
      mocks.album.getByAssetId.mockResolvedValue([getForAlbum(album)]);

      mocks.move.create.mockResolvedValueOnce({
        id: '123',
        entityId: stillAsset.id,
        pathType: AssetPathType.Original,
        oldPath: stillAsset.originalPath,
        newPath: newStillPicturePath,
      });

      mocks.move.create.mockResolvedValueOnce({
        id: '124',
        entityId: motionAsset.id,
        pathType: AssetPathType.Original,
        oldPath: motionAsset.originalPath,
        newPath: newMotionPicturePath,
      });

      await expect(sut.handleMigrationSingle({ id: stillAsset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.storage.checkFileExists).toHaveBeenCalledTimes(2);
      expect(mocks.album.getByAssetId).toHaveBeenCalledWith(stillAsset.ownerId, stillAsset.id);
      expect(await movedOriginals()).toContainEqual({ id: stillAsset.id, originalPath: newStillPicturePath });
      expect(await movedOriginals()).toContainEqual({ id: motionAsset.id, originalPath: newMotionPicturePath });
    });

    it('should use handlebar if condition for album', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from().owner(user).exif().build();
      const album = AlbumFactory.from()
        .asset({}, (builder) => builder.exif())
        .build();
      const config = structuredClone(defaults);
      config.storageTemplate.template = '{{y}}/{{#if album}}{{album}}{{else}}other/{{MM}}{{/if}}/{{filename}}';

      sut.onConfigInit({ newConfig: config });

      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(asset));
      mocks.album.getByAssetId.mockResolvedValueOnce([getForAlbum(album)]);

      expect(await sut.handleMigrationSingle({ id: asset.id })).toBe(JobStatus.Success);

      expect(mocks.move.create).toHaveBeenCalledWith({
        entityId: asset.id,
        newPath: expect.stringContaining(
          `/data/library/${user.id}/${asset.fileCreatedAt.getFullYear()}/${album.albumName}/${asset.originalFileName}`,
        ),
        oldPath: asset.originalPath,
        pathType: AssetPathType.Original,
      });
    });

    it('should use handlebar else condition for album', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from().owner(user).exif().build();
      const config = structuredClone(defaults);
      config.storageTemplate.template = '{{y}}/{{#if album}}{{album}}{{else}}other//{{MM}}{{/if}}/{{filename}}';
      sut.onConfigInit({ newConfig: config });

      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(asset));

      expect(await sut.handleMigrationSingle({ id: asset.id })).toBe(JobStatus.Success);

      const month = (asset.fileCreatedAt.getMonth() + 1).toString().padStart(2, '0');
      expect(mocks.move.create).toHaveBeenCalledWith({
        entityId: asset.id,
        newPath: expect.stringContaining(
          `/data/library/${user.id}/${asset.fileCreatedAt.getFullYear()}/other/${month}/${asset.originalFileName}`,
        ),
        oldPath: asset.originalPath,
        pathType: AssetPathType.Original,
      });
    });

    it('should handle album startDate', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from().owner(user).exif().build();
      const album = AlbumFactory.from()
        .asset({}, (builder) => builder.exif())
        .build();
      const config = structuredClone(defaults);
      config.storageTemplate.template =
        '{{#if album}}{{album-startDate-y}}/{{album-startDate-MM}} - {{album}}{{else}}{{y}}/{{MM}}/{{/if}}/{{filename}}';

      sut.onConfigInit({ newConfig: config });

      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(asset));
      mocks.album.getByAssetId.mockResolvedValueOnce([getForAlbum(album)]);
      mocks.album.getMetadataForIds.mockResolvedValueOnce([
        {
          startDate: asset.fileCreatedAt,
          endDate: asset.fileCreatedAt,
          albumId: album.id,
          assetCount: 1,
          lastModifiedAssetTimestamp: null,
        },
      ]);

      const parse = vi.spyOn(DateTime, 'fromJSDate');
      try {
        expect(await sut.handleMigrationSingle({ id: asset.id })).toBe(JobStatus.Success);
        expect(parse.mock.calls.filter(([date]) => date === asset.fileCreatedAt)).toHaveLength(3);
      } finally {
        parse.mockRestore();
      }

      const month = (asset.fileCreatedAt.getMonth() + 1).toString().padStart(2, '0');
      expect(mocks.move.create).toHaveBeenCalledWith({
        entityId: asset.id,
        newPath: expect.stringContaining(
          `/data/library/${user.id}/${asset.fileCreatedAt.getFullYear()}/${month} - ${album.albumName}/${asset.originalFileName}`,
        ),
        oldPath: asset.originalPath,
        pathType: AssetPathType.Original,
      });
    });

    it('should handle else condition from album startDate', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from().owner(user).exif().build();
      const config = structuredClone(defaults);
      config.storageTemplate.template =
        '{{#if album}}{{album-startDate-y}}/{{album-startDate-MM}} - {{album}}{{else}}{{y}}/{{MM}}/{{/if}}/{{filename}}';

      sut.onConfigInit({ newConfig: config });

      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(asset));

      expect(await sut.handleMigrationSingle({ id: asset.id })).toBe(JobStatus.Success);

      const month = (asset.fileCreatedAt.getMonth() + 1).toString().padStart(2, '0');
      expect(mocks.move.create).toHaveBeenCalledWith({
        entityId: asset.id,
        newPath: `/data/library/${user.id}/${asset.fileCreatedAt.getFullYear()}/${month}/${asset.originalFileName}`,
        oldPath: asset.originalPath,
        pathType: AssetPathType.Original,
      });
    });

    it('should file a photo with no album when album date tokens sit outside an album condition', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from().owner(user).exif().build();
      const config = structuredClone(defaults);
      config.storageTemplate.template = '{{y}}/{{album-startDate-y}}/{{filename}}';

      sut.onConfigInit({ newConfig: config });

      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(asset));

      expect(await sut.handleMigrationSingle({ id: asset.id })).toBe(JobStatus.Success);
      expect(mocks.move.create).toHaveBeenCalledWith({
        entityId: asset.id,
        newPath: `/data/library/${user.id}/${asset.fileCreatedAt.getFullYear()}/${asset.originalFileName}`,
        oldPath: asset.originalPath,
        pathType: AssetPathType.Original,
      });
    });

    it('should render storage datetime tokens in server timezone to preserve chronological filename ordering across time zones', async () => {
      const user = UserFactory.create();
      const assetBerlin = AssetFactory.from({
        fileCreatedAt: new Date('2025-12-02T14:00:00.000Z'),
        originalFileName: 'A.jpg',
      })
        .owner(user)
        .exif({ timeZone: 'Europe/Berlin' })
        .build();
      const assetLondon = AssetFactory.from({
        fileCreatedAt: new Date('2025-12-02T14:55:00.000Z'),
        originalFileName: 'B.jpg',
      })
        .owner(user)
        .exif({ timeZone: 'Europe/London' })
        .build();
      const config = structuredClone(defaults);
      config.storageTemplate.template = '{{y}}{{MM}}{{dd}}_{{HH}}{{mm}}{{ss}}/{{filename}}';
      sut.onConfigInit({ newConfig: config });

      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(assetBerlin));
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(assetLondon));

      await expect(sut.handleMigrationSingle({ id: assetBerlin.id })).resolves.toBe(JobStatus.Success);
      await expect(sut.handleMigrationSingle({ id: assetLondon.id })).resolves.toBe(JobStatus.Success);

      const formatStorageDateTime = (date: Date) => {
        const year = date.getFullYear().toString();
        const month = (date.getMonth() + 1).toString().padStart(2, '0');
        const day = date.getDate().toString().padStart(2, '0');
        const hour = date.getHours().toString().padStart(2, '0');
        const minute = date.getMinutes().toString().padStart(2, '0');
        const second = date.getSeconds().toString().padStart(2, '0');
        return `${year}${month}${day}_${hour}${minute}${second}`;
      };

      expect(mocks.move.create).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          entityId: assetBerlin.id,
          newPath: `/data/library/${user.id}/${formatStorageDateTime(assetBerlin.fileCreatedAt)}/A.jpg`,
        }),
      );
      expect(mocks.move.create).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          entityId: assetLondon.id,
          newPath: `/data/library/${user.id}/${formatStorageDateTime(assetLondon.fileCreatedAt)}/B.jpg`,
        }),
      );
    });

    it('should migrate previously failed move from original path when it still exists', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .owner(user)
        .exif()
        .build();

      mocks.user.get.mockResolvedValue(user);

      const previousFailedNewPath = `/data/library/${user.id}/2023/Feb/${asset.originalFileName}`;
      const newPath = `/data/library/${user.id}/2022/2022-06-19/${asset.originalFileName}`;

      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === asset.originalPath));
      mocks.move.getByEntity.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: previousFailedNewPath,
      });
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(asset));
      mocks.move.update.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath,
      });

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.assetJob.getForStorageTemplateJob).toHaveBeenCalledWith(asset.id);
      expect(mocks.storage.checkFileExists).toHaveBeenCalledTimes(3);
      expect(mocks.storage.link).toHaveBeenCalledWith(asset.originalPath, newPath);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(asset.originalPath);
      expect(mocks.move.update).toHaveBeenCalledWith('123', {
        id: '123',
        oldPath: asset.originalPath,
        newPath,
      });
      expect(await movedOriginals()).toContainEqual({
        id: asset.id,
        originalPath: newPath,
      });
    });

    it('should migrate previously failed move from previous new path when old path no longer exists, should validate file size still matches before moving', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .owner(user)
        .exif({ fileSizeInByte: 5000 })
        .build();

      mocks.user.get.mockResolvedValue(user);

      const previousFailedNewPath = `/data/library/${asset.ownerId}/2022/June/${asset.originalFileName}`;
      const newPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;

      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === previousFailedNewPath));
      mocks.storage.stat.mockResolvedValue({ size: 5000 } as Stats);
      mocks.crypto.hashFileMatching.mockResolvedValue(asset.checksum);
      mocks.move.getByEntity.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: previousFailedNewPath,
      });
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(asset));
      mocks.move.update.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: previousFailedNewPath,
        newPath,
      });

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.assetJob.getForStorageTemplateJob).toHaveBeenCalledWith(asset.id);
      expect(mocks.storage.checkFileExists).toHaveBeenCalledTimes(3);
      expect(mocks.storage.stat).toHaveBeenCalledWith(previousFailedNewPath);
      expect(mocks.storage.link).toHaveBeenCalledWith(previousFailedNewPath, newPath);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(previousFailedNewPath);
      expect(mocks.storage.copyFile).not.toHaveBeenCalled();
      expect(mocks.move.update).toHaveBeenCalledWith('123', { id: '123', oldPath: previousFailedNewPath, newPath });
      expect(await movedOriginals()).toContainEqual({ id: asset.id, originalPath: newPath });
    });

    it('should fail move if copying and hash of asset and the new file do not match', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .owner(user)
        .exif()
        .build();

      mocks.user.get.mockResolvedValue(user);
      const newPath = `/data/library/${user.id}/2022/2022-06-19/${asset.originalFileName}`;

      mocks.storage.link.mockRejectedValue({ code: 'EXDEV' });
      mocks.storage.stat.mockResolvedValue({ size: 5000 } as Stats);
      mocks.crypto.hashFileMatching.mockResolvedValue(Buffer.from('different-hash', 'utf8'));
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(asset));
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath,
      });

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.assetJob.getForStorageTemplateJob).toHaveBeenCalledWith(asset.id);
      expect(mocks.storage.checkFileExists).toHaveBeenCalledTimes(1);
      // FL-179: the copy is made and checked beside the new path, outside the move's transaction
      const staged = `${newPath}.123.moving`;
      expect(mocks.storage.stat).toHaveBeenCalledWith(staged);
      expect(mocks.move.create).toHaveBeenCalledWith({
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath,
      });
      expect(mocks.storage.link).toHaveBeenCalledWith(asset.originalPath, newPath);
      expect(mocks.storage.copyFile).toHaveBeenCalledWith(asset.originalPath, staged, constants.COPYFILE_EXCL);
      // a leftover copy is cleared before copying (quietly when there is none), and the copy that did not match after
      expect(mocks.storage.unlinkIfExists.mock.calls).toEqual([[staged]]);
      expect(mocks.storage.unlink.mock.calls).toEqual([[staged]]);
      expect(await movedOriginals()).toEqual([]);
    });

    const testAsset = AssetFactory.from().exif({ fileSizeInByte: 12_345 }).build();

    it.each`
      failedPathChecksum                     | failedPathSize                       | reason
      ${testAsset.checksum}                  | ${500}                               | ${'file size'}
      ${Buffer.from('bad checksum', 'utf8')} | ${testAsset.exifInfo.fileSizeInByte} | ${'checksum'}
    `(
      'should fail to migrate previously failed move from previous new path when old path no longer exists if $reason validation fails',
      async ({ failedPathChecksum, failedPathSize }) => {
        mocks.user.get.mockResolvedValue(userStub.user1);
        const previousFailedNewPath = `/data/library/${userStub.user1.id}/2023/Feb/${testAsset.originalFileName}`;
        const newPath = `/data/library/${userStub.user1.id}/2023/2023-02-23/${testAsset.originalFileName}`;

        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(previousFailedNewPath === path));
        mocks.storage.stat.mockResolvedValue({ size: failedPathSize } as Stats);
        mocks.crypto.hashFileMatching.mockResolvedValue(failedPathChecksum);
        mocks.move.getByEntity.mockResolvedValue({
          id: '123',
          entityId: testAsset.id,
          pathType: AssetPathType.Original,
          oldPath: testAsset.originalPath,
          newPath: previousFailedNewPath,
        });
        mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(testAsset));
        mocks.move.update.mockResolvedValue({
          id: '123',
          entityId: testAsset.id,
          pathType: AssetPathType.Original,
          oldPath: previousFailedNewPath,
          newPath,
        });

        await expect(sut.handleMigrationSingle({ id: testAsset.id })).resolves.toBe(JobStatus.Success);

        expect(mocks.assetJob.getForStorageTemplateJob).toHaveBeenCalledWith(testAsset.id);
        expect(mocks.storage.checkFileExists).toHaveBeenCalledTimes(3);
        expect(mocks.storage.stat).toHaveBeenCalledWith(previousFailedNewPath);
        expect(mocks.storage.link).not.toHaveBeenCalled();
        expect(mocks.storage.copyFile).not.toHaveBeenCalled();
        expect(mocks.move.update).not.toHaveBeenCalled();
        expect(await movedOriginals()).toEqual([]);
      },
    );
  });

  describe('handle template migration', () => {
    it('should handle no assets', async () => {
      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([]));
      mocks.user.getList.mockResolvedValue([]);

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
    });

    it('should handle an asset with a duplicate destination', async () => {
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();

      const oldPath = asset.originalPath;
      const newPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;
      const newPath2 = newPath.replace('.jpg', '+1.jpg');

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([userStub.user1]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath,
        newPath,
      });

      mocks.storage.checkFileExists.mockResolvedValueOnce(true);
      mocks.storage.checkFileExists.mockResolvedValueOnce(false);

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.checkFileExists).toHaveBeenCalledTimes(2);
      expect(await movedOriginals()).toContainEqual({ id: asset.id, originalPath: newPath2 });
      expect(mocks.user.getList).toHaveBeenCalled();
    });

    it('reuses a destination that is another name of the asset’s own file (FL-1333)', async () => {
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();

      const oldPath = asset.originalPath;
      const newPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([userStub.user1]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath,
        newPath,
      });
      // an interrupted move left the photo linked at its template path as well
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === newPath));
      mocks.storage.isOtherLinkOf.mockImplementation((first, second) =>
        Promise.resolve(first === oldPath && second === newPath),
      );
      mocks.storage.link.mockRejectedValue(Object.assign(new Error('EEXIST'), { code: 'EEXIST' }));

      await sut.handleMigration();

      expect(mocks.storage.isOtherLinkOf).toHaveBeenCalledWith(oldPath, newPath);
      expect(mocks.storage.checkFileExists).not.toHaveBeenCalledWith(newPath.replace('.jpg', '+1.jpg'));
      expect(await movedOriginals()).toEqual([{ id: asset.id, originalPath: newPath }]);
      // the move finishes by removing the old name, so the photo keeps one name
      expect(mocks.storage.unlink).toHaveBeenCalledWith(oldPath);
    });

    it('never reuses a name of the asset’s file that another photo is recorded at (FL-1333)', async () => {
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();

      const oldPath = asset.originalPath;
      const newPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;
      const newPath2 = newPath.replace('.jpg', '+1.jpg');

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([userStub.user1]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath,
        newPath: newPath2,
      });
      // an in-place import keeps two photos' originals as two names of one file: the other photo is at newPath
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === newPath));
      mocks.storage.isOtherLinkOf.mockImplementation((first, second) =>
        Promise.resolve(first === oldPath && second === newPath),
      );
      mocks.asset.isPathNamedByOthers.mockImplementation((assetId, path) =>
        Promise.resolve(assetId === asset.id && path === newPath),
      );

      await sut.handleMigration();

      expect(await movedOriginals()).toEqual([{ id: asset.id, originalPath: newPath2 }]);
      expect(mocks.asset.isPathNamedByOthers).toHaveBeenCalledWith(asset.id, newPath);
      // the other photo's name is never touched
      expect(mocks.storage.unlink).not.toHaveBeenCalledWith(newPath);
      expect(mocks.storage.link).not.toHaveBeenCalledWith(oldPath, newPath);
    });

    it('skips a name another photo is recorded at even when nothing is on disk there (FL-1333)', async () => {
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();

      const oldPath = asset.originalPath;
      const newPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;
      const newPath2 = newPath.replace('.jpg', '+1.jpg');

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([userStub.user1]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath,
        newPath: newPath2,
      });
      // another photo is recorded at the name, though its file is missing (an offline or lost original)
      mocks.storage.checkFileExists.mockResolvedValue(false);
      mocks.asset.isPathNamedByOthers.mockImplementation((assetId, path) =>
        Promise.resolve(assetId === asset.id && path === newPath),
      );

      await sut.handleMigration();

      expect(await movedOriginals()).toEqual([{ id: asset.id, originalPath: newPath2 }]);
      expect(mocks.asset.isPathNamedByOthers).toHaveBeenCalledWith(asset.id, newPath);
      expect(mocks.storage.link).not.toHaveBeenCalledWith(oldPath, newPath);
    });

    it('takes the next name when it cannot tell whether a destination is the asset’s own file', async () => {
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();

      const newPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;
      const newPath2 = newPath.replace('.jpg', '+1.jpg');

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([userStub.user1]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: newPath2,
      });
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === newPath));
      mocks.storage.isOtherLinkOf.mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));

      await sut.handleMigration();

      expect(await movedOriginals()).toEqual([{ id: asset.id, originalPath: newPath2 }]);
    });

    it('should skip when an asset already matches the template', async () => {
      const asset = AssetFactory.from({
        originalPath: '/data/library/user-id/2023/2023-02-23/asset-id.jpg',
      })
        .exif()
        .build();

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([userStub.user1]);

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).not.toHaveBeenCalled();
      expect(mocks.storage.copyFile).not.toHaveBeenCalled();
      expect(mocks.storage.checkFileExists).not.toHaveBeenCalledTimes(2);
      expect(await movedOriginals()).toEqual([]);
    });

    it('should skip when an asset is probably a duplicate', async () => {
      const asset = AssetFactory.from({
        originalPath: '/data/library/user-id/2023/2023-02-23/asset-id+1.jpg',
      })
        .exif()
        .build();

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([userStub.user1]);

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).not.toHaveBeenCalled();
      expect(mocks.storage.copyFile).not.toHaveBeenCalled();
      expect(mocks.storage.checkFileExists).not.toHaveBeenCalledTimes(2);
      expect(await movedOriginals()).toEqual([]);
    });

    it('should move an asset', async () => {
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();

      const oldPath = asset.originalPath;
      const newPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;
      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([userStub.user1]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath,
      });

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).toHaveBeenCalledWith(oldPath, newPath);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(oldPath);
      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(await movedOriginals()).toContainEqual({ id: asset.id, originalPath: newPath });
    });

    describe('empty upload folders (OPS-08)', () => {
      const uploaded = (folder: (ownerId: string) => string, sidecarFolder?: (ownerId: string) => string) => {
        const factory = AssetFactory.from({ fileCreatedAt: new Date('2022-06-19T23:41:36.910Z') }).exif();
        const ownerId = factory.build().ownerId;
        const asset = (
          sidecarFolder
            ? factory.file({ type: AssetFileType.Sidecar, path: `${sidecarFolder(ownerId)}/efgh.xmp` })
            : factory
        ).build();
        return { ...asset, originalPath: `${folder(asset.ownerId)}/abcd.jpg` };
      };
      const run = async (asset: ReturnType<typeof uploaded>) => {
        mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
        mocks.user.getList.mockResolvedValue([userStub.user1]);
        mocks.move.create.mockImplementation((move) => Promise.resolve({ id: `move-${move.pathType}`, ...move }));
        await sut.handleMigration();
      };

      it('removes the xx/yy folders a moved upload leaves empty, never the user folder', async () => {
        mocks.storage.removeDirIfEmpty.mockResolvedValue(true);
        const asset = uploaded((owner) => `/data/upload/${owner}/ab/cd`);

        await run(asset);

        expect(await movedOriginals()).toHaveLength(1);
        expect(mocks.storage.removeDirIfEmpty.mock.calls).toEqual([
          [`/data/upload/${asset.ownerId}/ab/cd`],
          [`/data/upload/${asset.ownerId}/ab`],
        ]);
      });

      it('also removes the folders an uploaded sidecar leaves empty', async () => {
        mocks.storage.removeDirIfEmpty.mockResolvedValue(true);
        const asset = uploaded(
          (owner) => `/data/upload/${owner}/ab/cd`,
          (owner) => `/data/upload/${owner}/ef/gh`,
        );

        await run(asset);

        expect(mocks.storage.removeDirIfEmpty.mock.calls).toEqual([
          [`/data/upload/${asset.ownerId}/ef/gh`],
          [`/data/upload/${asset.ownerId}/ef`],
          [`/data/upload/${asset.ownerId}/ab/cd`],
          [`/data/upload/${asset.ownerId}/ab`],
        ]);
      });

      it('stops at a folder that still holds files', async () => {
        mocks.storage.removeDirIfEmpty.mockResolvedValue(false);
        const asset = uploaded((owner) => `/data/upload/${owner}/ab/cd`);

        await run(asset);

        expect(mocks.storage.removeDirIfEmpty.mock.calls).toEqual([[`/data/upload/${asset.ownerId}/ab/cd`]]);
      });

      it('leaves folders alone when the move fails or the file is outside upload/<user>/xx/yy', async () => {
        await run(uploaded((owner) => `/data/library/${owner}/old`));
        await run(uploaded((owner) => `/data/upload/${owner}`));
        mocks.storage.link.mockRejectedValue(new Error('Read only system'));
        mocks.storage.copyFile.mockRejectedValue(new Error('Read only system'));
        await run(uploaded((owner) => `/data/upload/${owner}/ab/cd`));

        expect(mocks.storage.removeDirIfEmpty).not.toHaveBeenCalled();
      });
    });

    it('should use the user storage label', async () => {
      const user = UserFactory.create({ storageLabel: 'label-1' });
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .owner(user)
        .exif()
        .build();

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([user]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: `/data/library/${user.storageLabel}/2023/2023-02-23/${asset.originalFileName}`,
      });

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).toHaveBeenCalledWith(
        asset.originalPath,
        expect.stringContaining(`/data/library/${user.storageLabel}/2022/2022-06-19/${asset.originalFileName}`),
      );
      expect(await movedOriginals()).toContainEqual({
        id: asset.id,
        originalPath: expect.stringContaining(
          `/data/library/${user.storageLabel}/2022/2022-06-19/${asset.originalFileName}`,
        ),
      });
    });

    it('should copy the file if rename fails due to EXDEV (rename across filesystems)', async () => {
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
        originalPath: '/path/to/original.jpg',
      })
        .exif({ fileSizeInByte: 5000 })
        .build();

      const oldPath = asset.originalPath;
      const newPath = `/data/library/${asset.ownerId}/2022/2022-06-19/${asset.originalFileName}`;
      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.storage.link.mockRejectedValueOnce({ code: 'EXDEV' });
      mocks.user.getList.mockResolvedValue([userStub.user1]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath,
        newPath,
      });
      mocks.storage.stat.mockImplementation((path) => {
        if (path !== oldPath && path !== `${newPath}.123.moving`) {
          throw new Error(`Unexpected file metadata request: ${path}`);
        }
        return Promise.resolve({ size: 5000, atime: new Date(), mtime: new Date() } as Stats);
      });
      mocks.crypto.hashFileMatching.mockResolvedValue(asset.checksum);

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      // FL-179: copied and checked beside the new path first, then renamed in place in the move's unit
      const staged = `${newPath}.123.moving`;
      expect(mocks.storage.link).toHaveBeenCalledWith(oldPath, newPath);
      expect(mocks.storage.copyFile).toHaveBeenCalledWith(oldPath, staged, constants.COPYFILE_EXCL);
      expect(mocks.storage.stat).toHaveBeenCalledWith(oldPath);
      expect(mocks.storage.stat).toHaveBeenCalledWith(staged);
      expect(mocks.storage.utimes).toHaveBeenCalledWith(staged, expect.any(Date), expect.any(Date));
      expect(mocks.storage.link).toHaveBeenCalledWith(staged, newPath);
      expect(mocks.storage.rename).not.toHaveBeenCalled();
      // a leftover copy is cleared first; the copy's own name goes once it is linked into place
      expect(mocks.storage.unlinkIfExists.mock.calls).toEqual([[staged]]);
      expect(mocks.storage.unlink.mock.calls).toEqual([[staged], [oldPath]]);
      expect(await movedOriginals()).toContainEqual({ id: asset.id, originalPath: newPath });
    });

    it('should not update the database if the move fails due to incorrect newPath filesize', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .owner(user)
        .exif()
        .build();

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.storage.link.mockRejectedValue({ code: 'EXDEV' });
      mocks.user.getList.mockResolvedValue([user]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: `/data/library/user-id/2022/2022-06-19/${asset.originalFileName}`,
      });
      mocks.storage.stat.mockResolvedValue({
        size: 100,
      } as Stats);

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).toHaveBeenCalledWith(
        asset.originalPath,
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/${asset.originalFileName}`),
      );
      expect(mocks.storage.copyFile).toHaveBeenCalledWith(
        asset.originalPath,
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/${asset.originalFileName}`),
        constants.COPYFILE_EXCL,
      );
      expect(mocks.storage.stat).toHaveBeenCalledWith(
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/${asset.originalFileName}`),
      );
      expect(await movedOriginals()).toEqual([]);
    });

    it('should not update the database if the move fails', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .owner(user)
        .exif()
        .build();

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.storage.link.mockRejectedValue(new Error('Read only system'));
      mocks.storage.copyFile.mockRejectedValue(new Error('Read only system'));
      mocks.move.create.mockResolvedValue({
        id: 'move-123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: '',
      });
      mocks.user.getList.mockResolvedValue([user]);

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).toHaveBeenCalledWith(
        asset.originalPath,
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/${asset.originalFileName}`),
      );
      expect(await movedOriginals()).toEqual([]);
    });

    it('should migrate live photo motion video alongside the still image', async () => {
      const motionAsset = AssetFactory.from({
        type: AssetType.Video,
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();
      const stillAsset = AssetFactory.from({
        livePhotoVideoId: motionAsset.id,
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      })
        .exif()
        .build();
      const album = AlbumFactory.from()
        .asset({}, (builder) => builder.exif())
        .build();
      const config = structuredClone(defaults);
      config.storageTemplate.template = '{{y}}/{{#if album}}{{album}}{{else}}other/{{MM}}{{/if}}/{{filename}}';
      sut.onConfigInit({ newConfig: config });

      const newMotionPicturePath = `/data/library/${motionAsset.ownerId}/2022/${album.albumName}/${stillAsset.originalFileName.slice(0, -4)}.mp4`;
      const newStillPicturePath = `/data/library/${stillAsset.ownerId}/2022/${album.albumName}/${stillAsset.originalFileName}`;

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(stillAsset)]));
      mocks.user.getList.mockResolvedValue([userStub.user1]);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(motionAsset));
      mocks.album.getByAssetId.mockResolvedValue([getForAlbum(album)]);

      mocks.move.create.mockResolvedValueOnce({
        id: '123',
        entityId: stillAsset.id,
        pathType: AssetPathType.Original,
        oldPath: stillAsset.originalPath,
        newPath: newStillPicturePath,
      });

      mocks.move.create.mockResolvedValueOnce({
        id: '124',
        entityId: motionAsset.id,
        pathType: AssetPathType.Original,
        oldPath: motionAsset.originalPath,
        newPath: newMotionPicturePath,
      });

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.checkFileExists).toHaveBeenCalledTimes(2);
      expect(await movedOriginals()).toContainEqual({ id: stillAsset.id, originalPath: newStillPicturePath });
      expect(await movedOriginals()).toContainEqual({ id: motionAsset.id, originalPath: newMotionPicturePath });
    });

    it('should use still photo album info when migrating live photo motion video', async () => {
      const user = userStub.user1;
      const album = AlbumFactory.from()
        .asset({}, (builder) => builder.exif())
        .build();
      const config = structuredClone(defaults);
      config.storageTemplate.template = '{{y}}/{{#if album}}{{album}}{{else}}other{{/if}}/{{filename}}';

      sut.onConfigInit({ newConfig: config });

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(stillAsset)]));
      mocks.user.getList.mockResolvedValue([user]);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(motionAsset));
      mocks.album.getByAssetId.mockResolvedValue([getForAlbum(album)]);

      mocks.move.create.mockResolvedValueOnce({
        id: '123',
        entityId: stillAsset.id,
        pathType: AssetPathType.Original,
        oldPath: stillAsset.originalPath,
        newPath: `/data/library/${user.id}/2022/${album.albumName}/${stillAsset.originalFileName}`,
      });

      mocks.move.create.mockResolvedValueOnce({
        id: '124',
        entityId: motionAsset.id,
        pathType: AssetPathType.Original,
        oldPath: motionAsset.originalPath,
        newPath: `/data/library/${user.id}/2022/${album.albumName}/${motionAsset.originalFileName}`,
      });

      await sut.handleMigration();

      expect(mocks.album.getByAssetId).toHaveBeenCalledWith(stillAsset.ownerId, stillAsset.id);
      expect(mocks.album.getByAssetId).toHaveBeenCalledTimes(2);
      expect(await movedOriginals()).toContainEqual({
        id: stillAsset.id,
        originalPath: expect.stringContaining(`/${album.albumName}/`),
      });
      expect(await movedOriginals()).toContainEqual({
        id: motionAsset.id,
        originalPath: expect.stringContaining(`/${album.albumName}/`),
      });
    });
  });

  describe('file rename correctness', () => {
    it('should not create double extensions when filename has lower extension', async () => {
      const user = UserFactory.create({ storageLabel: 'label-1' });
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
        originalPath: `/data/library/${user.id}/2022/2022-06-19/IMG_7065.heic`,
        originalFileName: 'IMG_7065.HEIC',
      })
        .owner(user)
        .exif()
        .build();

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([user]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: `/data/library/${user.id}/2022/2022-06-19/IMG_7065.heic`,
        newPath: `/data/library/${user.id}/2023/2023-02-23/IMG_7065.heic`,
      });

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).toHaveBeenCalledWith(
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/IMG_7065.heic`),
        expect.stringContaining(`/data/library/${user.storageLabel}/2022/2022-06-19/IMG_7065.heic`),
      );
    });

    it('should not create double extensions when filename has uppercase extension', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
        originalPath: `/data/library/${user.id}/2022/2022-06-19/IMG_7065.HEIC`,
        originalFileName: 'IMG_7065.HEIC',
      })
        .owner(user)
        .exif({ fileSizeInByte: 12_345 })
        .build();

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([user]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: `/data/library/${user.id}/2022/2022-06-19/IMG_7065.HEIC`,
        newPath: `/data/library/${user.id}/2023/2023-02-23/IMG_7065.heic`,
      });

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).toHaveBeenCalledWith(
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/IMG_7065.HEIC`),
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/IMG_7065.heic`),
      );
    });

    it('should normalize the filename to lowercase (JPEG > jpg)', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
        originalPath: `/data/library/${user.id}/2022/2022-06-19/IMG_7065.JPEG`,
        originalFileName: 'IMG_7065.JPEG',
      })
        .owner(user)
        .exif()
        .build();

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([user]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: `/data/library/${user.id}/2022/2022-06-19/IMG_7065.JPEG`,
        newPath: `/data/library/${user.id}/2023/2023-02-23/IMG_7065.jpg`,
      });

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).toHaveBeenCalledWith(
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/IMG_7065.JPEG`),
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/IMG_7065.jpg`),
      );
    });

    it('should normalize the filename to lowercase (JPG > jpg)', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
        originalPath: '/data/library/user-id/2022/2022-06-19/IMG_7065.JPG',
        originalFileName: 'IMG_7065.JPG',
      })
        .owner(user)
        .exif()
        .build();

      mocks.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(asset)]));
      mocks.user.getList.mockResolvedValue([user]);
      mocks.move.create.mockResolvedValue({
        id: '123',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: `/data/library/${user.id}/2022/2022-06-19/IMG_7065.JPG`,
        newPath: `/data/library/${user.id}/2023/2023-02-23/IMG_7065.jpg`,
      });

      await sut.handleMigration();

      expect(mocks.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(mocks.storage.link).toHaveBeenCalledWith(
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/IMG_7065.JPG`),
        expect.stringContaining(`/data/library/${user.id}/2022/2022-06-19/IMG_7065.jpg`),
      );
    });
  });

  describe('a move racing the asset’s removal (FL-179)', () => {
    const setupMove = () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({ fileCreatedAt: new Date('2022-06-19T23:41:36.910Z') })
        .owner(user)
        .exif({ fileSizeInByte: 5000 })
        .build();
      const newPath = `/data/library/${user.id}/2022/2022-06-19/${asset.originalFileName}`;
      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(asset));
      mocks.move.create.mockResolvedValue({
        id: 'move-1',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath,
      });
      return { asset, newPath };
    };

    it('renames the file and saves its path as one unit of the repository', async () => {
      const { asset, newPath } = setupMove();

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.moveFile).toHaveBeenCalledWith(
        {
          moveId: 'move-1',
          assetId: asset.id,
          pathType: AssetPathType.Original,
          from: asset.originalPath,
          source: asset.originalPath,
          to: newPath,
        },
        { rename: expect.any(Function), finish: expect.any(Function), undo: expect.any(Function) },
      );
      // the move runs inside the unit, never before it
      expect(mocks.storage.link.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.asset.moveFile.mock.invocationCallOrder[0],
      );
      expect(mocks.physicalFile.updateOriginalPhysicalPathForAsset).toHaveBeenCalledWith(asset.id, newPath);
      expect(mocks.move.delete).not.toHaveBeenCalled();
    });

    it('neither renames the file nor points a shared file at the new path once the asset is removed', async () => {
      const { asset } = setupMove();
      mocks.asset.moveFile.mockResolvedValueOnce('removed');

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.storage.link).not.toHaveBeenCalled();
      expect(mocks.physicalFile.updateOriginalPhysicalPathForAsset).not.toHaveBeenCalled();
    });

    it('puts a renamed file back when its new path cannot be saved', async () => {
      const { asset, newPath } = setupMove();
      mocks.asset.moveFile.mockImplementationOnce(async (_move, { rename, undo }) => {
        await rename();
        await undo();
        throw new Error('database unavailable');
      });

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      // put back the same way, so it is never put onto a file at the old path
      expect(mocks.storage.link.mock.calls).toEqual([
        [asset.originalPath, newPath],
        [newPath, asset.originalPath],
      ]);
      expect(mocks.storage.unlink.mock.calls).toEqual([[asset.originalPath], [newPath]]);
      expect(mocks.physicalFile.updateOriginalPhysicalPathForAsset).not.toHaveBeenCalled();
    });

    it('keeps a copied file’s source until its new path is saved, and drops the copy when it cannot be', async () => {
      const { asset, newPath } = setupMove();
      const staged = `${newPath}.move-1.moving`;
      mocks.storage.link.mockRejectedValueOnce({ code: 'EXDEV' });
      mocks.storage.stat.mockResolvedValue({ size: 5000, atime: new Date(), mtime: new Date() } as Stats);
      mocks.crypto.hashFileMatching.mockResolvedValue(asset.checksum);
      mocks.asset.moveFile.mockImplementationOnce(async (_move, { rename }) => ((await rename()) ? 'moved' : 'failed'));
      mocks.asset.moveFile.mockImplementationOnce(async (_move, { rename, undo }) => {
        await rename();
        // the source is still there while the new path is being saved
        expect(mocks.storage.unlink).not.toHaveBeenCalledWith(asset.originalPath);
        await undo();
        throw new Error('database unavailable');
      });

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      // copied outside the transaction, renamed into place inside it, then put back and removed
      expect(mocks.storage.copyFile).toHaveBeenCalledWith(asset.originalPath, staged, constants.COPYFILE_EXCL);
      expect(mocks.storage.link.mock.calls).toEqual([
        [asset.originalPath, newPath],
        [staged, newPath],
        [newPath, staged],
      ]);
      expect(mocks.storage.unlink.mock.calls).toEqual([[staged], [newPath], [staged]]);
    });

    it('removes a copied file’s source once its new path is saved', async () => {
      const { asset, newPath } = setupMove();
      const staged = `${newPath}.move-1.moving`;
      mocks.storage.link.mockRejectedValueOnce({ code: 'EXDEV' });
      mocks.storage.stat.mockResolvedValue({ size: 5000, atime: new Date(), mtime: new Date() } as Stats);
      mocks.crypto.hashFileMatching.mockResolvedValue(asset.checksum);

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.moveFile).toHaveBeenCalledTimes(2);
      expect(mocks.storage.copyFile).toHaveBeenCalledWith(asset.originalPath, staged, constants.COPYFILE_EXCL);
      expect(mocks.storage.link).toHaveBeenLastCalledWith(staged, newPath);
      expect(mocks.storage.unlink.mock.calls).toEqual([[staged], [asset.originalPath]]);
      expect(await movedOriginals()).toEqual([{ id: asset.id, originalPath: newPath }]);
    });

    it('removes the temporary copy when the asset was removed before the copy was placed', async () => {
      const { asset, newPath } = setupMove();
      const staged = `${newPath}.move-1.moving`;
      mocks.storage.link.mockRejectedValueOnce({ code: 'EXDEV' });
      mocks.storage.stat.mockResolvedValue({ size: 5000, atime: new Date(), mtime: new Date() } as Stats);
      mocks.crypto.hashFileMatching.mockResolvedValue(asset.checksum);
      mocks.asset.moveFile.mockImplementationOnce(async (_move, { rename }) => ((await rename()) ? 'moved' : 'failed'));
      mocks.asset.moveFile.mockResolvedValueOnce('removed');

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.storage.unlink.mock.calls).toEqual([[staged]]);
      expect(mocks.physicalFile.updateOriginalPhysicalPathForAsset).not.toHaveBeenCalled();
    });

    it('leaves the sidecar beside an original whose move was deferred', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({ fileCreatedAt: new Date('2022-06-19T23:41:36.910Z') })
        .owner(user)
        .exif({ fileSizeInByte: 5000 })
        .file({ type: AssetFileType.Sidecar })
        .build();
      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(asset));
      mocks.move.create.mockResolvedValue({
        id: 'move-1',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: '/data/library/new.jpg',
      });
      mocks.asset.moveFile.mockResolvedValueOnce('deferred');

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.moveFile).toHaveBeenCalledOnce();
      expect(mocks.move.create).not.toHaveBeenCalledWith(expect.objectContaining({ pathType: AssetFileType.Sidecar }));
    });

    it('removes the copy an interrupted attempt staged for a path the template no longer uses', async () => {
      const { asset, newPath } = setupMove();
      const earlierPath = `/data/library/${asset.ownerId}/earlier/${asset.originalFileName}`;
      mocks.move.getByEntity.mockResolvedValue({
        id: 'move-1',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: earlierPath,
      });
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === asset.originalPath));
      mocks.move.update.mockResolvedValue({
        id: 'move-1',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath,
      });

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.storage.unlinkIfExists).toHaveBeenCalledWith(`${earlierPath}.move-1.moving`);
      expect(await movedOriginals()).toEqual([{ id: asset.id, originalPath: newPath }]);
    });
  });

  describe('onNightlyDatabaseCleanup (FL-179)', () => {
    const pending = (overrides: Partial<PendingAssetMove> & Pick<PendingAssetMove, 'id' | 'entityId'>) => ({
      pathType: AssetPathType.Original,
      oldPath: `/data/library/${overrides.id}-old.jpg`,
      newPath: `/data/library/${overrides.id}-new.jpg`,
      assetExists: true,
      isExternal: false,
      originalPath: `/data/library/${overrides.id}-old.jpg`,
      currentPath: `/data/library/${overrides.id}-old.jpg`,
      ...overrides,
    });

    it('queues every asset with a recorded move again, by the job that finishes it', async () => {
      mocks.move.getPendingAssetMoves.mockResolvedValue([
        pending({ id: 'm1', entityId: 'asset-1' }),
        pending({ id: 'm2', entityId: 'asset-1', pathType: AssetFileType.Sidecar }),
        pending({ id: 'm3', entityId: 'asset-2', pathType: AssetFileType.Thumbnail }),
        pending({ id: 'm4', entityId: 'asset-2', pathType: AssetPathType.EncodedVideo }),
      ]);
      // every recorded move's files are still present, so none is judged finished
      mocks.storage.stat.mockResolvedValue({} as Stats);

      await sut.onNightlyDatabaseCleanup();

      expect(mocks.move.deleteMoves).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.StorageTemplateMigrationSingle, data: { id: 'asset-1' } },
        { name: JobName.AssetFileMigration, data: { id: 'asset-2' } },
      ]);
    });

    it('forgets the moves that can never finish, and keeps the ones only blocked for now', async () => {
      mocks.move.getPendingAssetMoves.mockResolvedValue([
        pending({ id: 'gone', entityId: 'asset-1', assetExists: false, currentPath: null, originalPath: null }),
        pending({ id: 'done', entityId: 'asset-2', currentPath: '/data/library/done-new.jpg' }),
        pending({ id: 'external', entityId: 'asset-3', isExternal: true }),
        pending({ id: 'motion', entityId: 'asset-4', originalPath: '/data/encoded-video/motion.mp4' }),
        pending({ id: 'lost', entityId: 'asset-5' }),
        pending({ id: 'blocked', entityId: 'asset-6' }),
      ]);
      mocks.storage.stat.mockImplementation((path) =>
        path.includes('lost')
          ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }))
          : Promise.resolve({} as Stats),
      );

      await sut.onNightlyDatabaseCleanup();

      // each only while it still names the paths it was judged by
      expect(mocks.move.deleteMoves).toHaveBeenCalledWith(
        ['gone', 'done', 'external', 'motion', 'lost'].map((id) =>
          expect.objectContaining({ id, oldPath: expect.any(String), newPath: expect.any(String) }),
        ),
      );
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.StorageTemplateMigrationSingle, data: { id: 'asset-6' } },
      ]);
    });

    const failing = (code: string, match: (path: string) => boolean) => (path: string) =>
      match(path) ? Promise.reject(Object.assign(new Error(code), { code })) : Promise.resolve({} as Stats);

    it.each(['EIO', 'ENOTCONN', 'EACCES'])('keeps a record whose paths cannot be read (%s)', async (code) => {
      mocks.move.getPendingAssetMoves.mockResolvedValue([pending({ id: 'unreadable', entityId: 'asset-1' })]);
      mocks.storage.stat.mockImplementation(failing(code, (path) => path.includes('unreadable')));

      await sut.onNightlyDatabaseCleanup();

      expect(mocks.move.deleteMoves).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.StorageTemplateMigrationSingle, data: { id: 'asset-1' } },
      ]);
    });

    it('keeps a record whose files are missing while the media folder is not mounted', async () => {
      mocks.move.getPendingAssetMoves.mockResolvedValue([pending({ id: 'offline', entityId: 'asset-1' })]);
      // the mount-check file is missing too: the folder is not mounted
      mocks.storage.stat.mockImplementation(
        failing('ENOENT', (path) => path.includes('offline') || path.endsWith('/.frameleaf')),
      );

      await sut.onNightlyDatabaseCleanup();

      expect(mocks.move.deleteMoves).not.toHaveBeenCalled();
    });

    it('drops a record whose files are missing at both paths of a mounted media folder', async () => {
      mocks.move.getPendingAssetMoves.mockResolvedValue([pending({ id: 'lost', entityId: 'asset-1' })]);
      mocks.storage.stat.mockImplementation(failing('ENOENT', (path) => path.includes('lost')));

      await sut.onNightlyDatabaseCleanup();

      expect(mocks.storage.stat).toHaveBeenCalledWith('/data/library/.frameleaf');
      expect(mocks.move.deleteMoves).toHaveBeenCalledWith([expect.objectContaining({ id: 'lost' })]);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([]);
    });

    it('reports a move kept for a mismatched mapping once, however often it is retried', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({ fileCreatedAt: new Date('2022-06-19T23:41:36.910Z') })
        .owner(user)
        .exif({ fileSizeInByte: 5000 })
        .build();
      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(asset));
      mocks.move.create.mockResolvedValue({
        id: 'move-mismatched',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: '/data/library/new.jpg',
      });
      mocks.asset.moveFile.mockResolvedValue('mismatched');

      await sut.handleMigrationSingle({ id: asset.id });
      await sut.handleMigrationSingle({ id: asset.id });

      const warnings = mocks.logger.warn.mock.calls.filter(([message]) => message.includes('mapped to another file'));
      expect(warnings).toHaveLength(1);
    });

    it('reports a move refused because another record names its new path once, naming the path (FL-1333)', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({ fileCreatedAt: new Date('2022-06-19T23:41:36.910Z') })
        .owner(user)
        .exif({ fileSizeInByte: 5000 })
        .build();
      mocks.user.get.mockResolvedValue(user);
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(asset));
      mocks.move.create.mockResolvedValue({
        id: 'move-taken',
        entityId: asset.id,
        pathType: AssetPathType.Original,
        oldPath: asset.originalPath,
        newPath: '/data/library/taken.jpg',
      });
      // the locked move found the new path held by another record after the template chose it
      mocks.asset.moveFile.mockResolvedValue('taken');

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);
      await sut.handleMigrationSingle({ id: asset.id });

      const warnings = mocks.logger.warn.mock.calls.filter(([message]) => message.includes('another record names'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0][0]).toContain(mocks.asset.moveFile.mock.calls[0][0].to);
      expect(mocks.storage.link).not.toHaveBeenCalled();
    });

    it('defers a failure to the next night', async () => {
      mocks.move.getPendingAssetMoves.mockRejectedValue(new Error('database unavailable'));

      await expect(sut.onNightlyDatabaseCleanup()).resolves.toBeUndefined();

      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });
  });
});
