import { BadRequestException, ConflictException } from '@nestjs/common';
import { DateTime } from 'luxon';
import { Stats, constants } from 'node:fs';
import type { PendingAssetMove } from 'src/repositories/move.repository.js';
import { SystemConfig, defaults } from 'src/dtos/config.dto.js';
import { AssetFileType, AssetPathType, AssetType, JobName, JobStatus, QueueName } from 'src/enum.js';
import { StorageTemplateService as StorageTemplateSvc } from 'src/services/storage-template.service.js';
import * as albumFactoryMod from 'test/factories/album.factory.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import * as userFactoryMod from 'test/factories/user.factory.js';
import * as userFixtureMod from 'test/fixtures/user.stub.js';
import * as mappersMod from 'test/mappers.js';
import { ServiceMocks, makeStream, newTestService } from 'test/utils.js';

const { AlbumFactory } = albumFactoryMod;
const { AssetFactory } = assetFactoryMod;
const { UserFactory } = userFactoryMod;
const { userStub } = userFixtureMod;
const { getForAlbum, getForStorageTemplate } = mappersMod;

const makeAlbumWithExif = () =>
  AlbumFactory.from()
    .asset({}, (builder) => builder.exif())
    .build();
const makeExifAsset = (
  overrides?: Parameters<typeof AssetFactory.from>[0],
  exif?: Parameters<ReturnType<typeof AssetFactory.from>['exif']>[0],
) => AssetFactory.from(overrides).exif(exif).build();
const makeOwnedExifAsset = (
  owner: ReturnType<typeof UserFactory.create>,
  overrides?: Parameters<typeof AssetFactory.from>[0],
  exif?: Parameters<ReturnType<typeof AssetFactory.from>['exif']>[0],
) => AssetFactory.from(overrides).owner(owner).exif(exif).build();
const sampleCaptureDate = new Date('2022-06-19T23:41:36.910Z');

const sharedMotionClip = AssetFactory.from({ type: AssetType.Video }).exif().build();
const sharedStillPhoto = AssetFactory.from({ livePhotoVideoId: sharedMotionClip.id }).exif().build();

describe('StorageTemplateService', suiteBlock_1);
function suiteBlock_1() {
  let sut: StorageTemplateSvc, mocks: ServiceMocks;
  let service: StorageTemplateSvc, deps: ServiceMocks;

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }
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

  const applyTemplate = (template: string) => {
    const nextConfig = structuredClone(defaults);
    nextConfig.storageTemplate.template = template;
    sut.onConfigInit({ newConfig: nextConfig });
  };
  function stubMoveRow(entityId: string, oldPath: string, newPath: string, id = '123') {
    return { id, entityId, pathType: AssetPathType.Original, oldPath, newPath };
  }
  const initHarness = () => {
    const harness = newTestService(StorageTemplateSvc);
    sut = service = harness.sut;
    mocks = deps = harness.mocks;
    deps.systemMetadata.get.mockResolvedValue({ storageTemplate: { enabled: true } });
    // FL-2223: the paths read again under the sidecar lock; none read means the earlier read stands
    deps.assetJob.getStorageTemplatePaths.mockResolvedValue(undefined);
    service.onConfigInit({ newConfig: defaults });
  };
  beforeEach(initHarness);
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

  describe('template validation and option catalog', suiteBlock_3);
  function suiteBlock_3() {
    const emptyPrior = {} as SystemConfig;

    it('accepts templates referencing supported datetime, file, and album variables', specCase_4);
    function specCase_4() {
      const validTemplate =
        '{{y}}{{M}}{{W}}{{d}}{{h}}{{m}}{{s}}{{filename}}{{ext}}{{filetype}}{{filetypefull}}{{assetId}}{{#if album}}{{album}}{{else}}other{{/if}}';
      const validateValid = () =>
        service.onConfigValidate({
          newConfig: { storageTemplate: { template: validTemplate } } as SystemConfig,
          oldConfig: emptyPrior,
        });
      expect(validateValid).not.toThrow();
    }
    it('rejects templates referencing unknown variables', specCase_5);
    function specCase_5() {
      const validateBad = () =>
        service.onConfigValidate({
          newConfig: { storageTemplate: { template: '{{foo}}' } } as SystemConfig,
          oldConfig: emptyPrior,
        });
      expect(validateBad).toThrow(/Invalid storage template.*/);
    }
    it('returns the full set of datetime token options and presets', specCase_6);
    function specCase_6() {
      const presets = [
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
      ];

      const catalog = service.getStorageTemplateOptions();
      const expectedCatalog = {
        dayOptions: 'd dd'.split(' '),
        hourOptions: 'h hh H HH'.split(' '),
        minuteOptions: 'm mm'.split(' '),
        monthOptions: 'M MM MMM MMMM'.split(' '),
        presetOptions: presets,
        secondOptions: 's ss SSS'.split(' '),
        weekOptions: 'W WW'.split(' '),
        yearOptions: 'y yy'.split(' '),
      };
      expect(catalog).toEqual(expectedCatalog);
    }
  }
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

    it('skips thumbnail jobs for on-demand libraries and emits OnDemandAssetReady (FL-2033)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ storageTemplate: { enabled: false } });
      mocks.asset.getForOnDemandThumbnail.mockResolvedValue({ id: 'asset-od' } as never);

      await sut.onAssetMetadataExtracted({ source: 'upload', assetId: 'asset-od' } as never);

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.event.emit).toHaveBeenCalledWith('OnDemandAssetReady', { id: 'asset-od', source: 'upload' });
    });
  });

  describe('single-asset template migration', suiteBlock_7);
  function suiteBlock_7() {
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

    it('skips migration immediately when storage templates are disabled', specCase_8);
    async function specCase_8() {
      deps.systemMetadata.get.mockResolvedValue({ storageTemplate: { enabled: false } });
      const status = await service.handleMigrationSingle({ id: testAsset.id });
      expect(status).toBe(JobStatus.Skipped);
      expect(deps.asset.getByIds).not.toHaveBeenCalled();
      expect(deps.storage.checkFileExists).not.toHaveBeenCalled();
      expect(deps.storage.link).not.toHaveBeenCalled();
      expect(deps.storage.copyFile).not.toHaveBeenCalled();
      expect(await movedOriginals()).toEqual([]);
      expect(deps.move.create).not.toHaveBeenCalled();
      expect(deps.move.update).not.toHaveBeenCalled();
      expect(deps.storage.stat).not.toHaveBeenCalled();
    }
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

    it('moves both still image and paired Live Photo motion video', specCase_9);
    async function specCase_9() {
      const taken = new Date('2022-06-19T23:41:36.910Z');
      const motion = AssetFactory.from({ type: AssetType.Video, fileCreatedAt: taken }).exif().build();
      const still = AssetFactory.from({ livePhotoVideoId: motion.id, fileCreatedAt: taken }).exif().build();

      const destMotion = `/data/library/${motion.ownerId}/2022/2022-06-19/${still.originalFileName.slice(0, -4)}.mp4`;
      const destStill = `/data/library/${still.ownerId}/2022/2022-06-19/${still.originalFileName}`;

      deps.user.get.mockResolvedValue(userStub.user1);
      deps.assetJob.getForStorageTemplateJob
        .mockResolvedValueOnce(getForStorageTemplate(still))
        .mockResolvedValueOnce(getForStorageTemplate(motion));
      deps.move.create
        .mockResolvedValueOnce(stubMoveRow(still.id, still.originalPath, destStill, '123'))
        .mockResolvedValueOnce(stubMoveRow(motion.id, motion.originalPath, destMotion, '124'));

      const status = await service.handleMigrationSingle({ id: still.id });
      expect(status).toBe(JobStatus.Success);
      expect(deps.storage.checkFileExists).toHaveBeenCalledTimes(2);
      expect(await movedOriginals()).toContainEqual({ id: still.id, originalPath: destStill });
      expect(await movedOriginals()).toContainEqual({ id: motion.id, originalPath: destMotion });
    }
    it('moves paired Live Photo video into the still photo album folder', specCase_10);
    async function specCase_10() {
      const taken = new Date('2022-06-19T23:41:36.910Z');
      const motion = makeExifAsset({ type: AssetType.Video, fileCreatedAt: taken });
      const still = makeExifAsset({ livePhotoVideoId: motion.id, fileCreatedAt: taken });
      const targetAlbum = makeAlbumWithExif();
      applyTemplate('{{y}}/{{#if album}}{{album}}{{else}}other/{{MM}}{{/if}}/{{filename}}');

      const destMotion = `/data/library/${motion.ownerId}/2022/${targetAlbum.albumName}/${still.originalFileName.slice(0, -4)}.mp4`;
      const destStill = `/data/library/${still.ownerId}/2022/${targetAlbum.albumName}/${still.originalFileName}`;

      deps.user.get.mockResolvedValue(userStub.user1);
      deps.assetJob.getForStorageTemplateJob
        .mockResolvedValueOnce(getForStorageTemplate(still))
        .mockResolvedValueOnce(getForStorageTemplate(motion));
      deps.album.getByAssetId.mockResolvedValue([getForAlbum(targetAlbum)]);
      deps.move.create
        .mockResolvedValueOnce(stubMoveRow(still.id, still.originalPath, destStill, '123'))
        .mockResolvedValueOnce(stubMoveRow(motion.id, motion.originalPath, destMotion, '124'));

      const status = await service.handleMigrationSingle({ id: still.id });
      expect(status).toBe(JobStatus.Success);
      expect(deps.storage.checkFileExists).toHaveBeenCalledTimes(2);
      expect(deps.album.getByAssetId).toHaveBeenCalledWith(still.ownerId, still.id);
      expect(await movedOriginals()).toContainEqual({ id: still.id, originalPath: destStill });
      expect(await movedOriginals()).toContainEqual({ id: motion.id, originalPath: destMotion });
    }
    it('renders the Handlebars #if album branch when an asset belongs to an album', specCase_11);
    async function specCase_11() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner);
      const targetAlbum = makeAlbumWithExif();
      applyTemplate('{{y}}/{{#if album}}{{album}}{{else}}other/{{MM}}{{/if}}/{{filename}}');

      deps.user.get.mockResolvedValue(owner);
      deps.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(item));
      deps.album.getByAssetId.mockResolvedValueOnce([getForAlbum(targetAlbum)]);

      expect(await service.handleMigrationSingle({ id: item.id })).toBe(JobStatus.Success);
      const expectedSubpath = `/data/library/${owner.id}/${item.fileCreatedAt.getFullYear()}/${targetAlbum.albumName}/${item.originalFileName}`;
      const expectedMove = {
        entityId: item.id,
        newPath: expect.stringContaining(expectedSubpath),
        oldPath: item.originalPath,
        pathType: AssetPathType.Original as AssetPathType,
      };
      expect(deps.move.create).toHaveBeenCalledWith(expectedMove);
    }
    it('renders the Handlebars else branch when an asset has no album', specCase_12);
    async function specCase_12() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner);
      applyTemplate('{{y}}/{{#if album}}{{album}}{{else}}other//{{MM}}{{/if}}/{{filename}}');
      deps.user.get.mockResolvedValue(owner);
      deps.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(item));
      expect(await service.handleMigrationSingle({ id: item.id })).toBe(JobStatus.Success);
      const paddedMonth = String(item.fileCreatedAt.getMonth() + 1).padStart(2, '0');
      const expectedSubpath = `/data/library/${owner.id}/${item.fileCreatedAt.getFullYear()}/other/${paddedMonth}/${item.originalFileName}`;
      const expectedMove = {
        entityId: item.id,
        newPath: expect.stringContaining(expectedSubpath),
        oldPath: item.originalPath,
        pathType: AssetPathType.Original as AssetPathType,
      };
      expect(deps.move.create).toHaveBeenCalledWith(expectedMove);
    }
    it('resolves album-startDate tokens when an asset belongs to an album', specCase_13);
    async function specCase_13() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner);
      const targetAlbum = makeAlbumWithExif();
      applyTemplate(
        '{{#if album}}{{album-startDate-y}}/{{album-startDate-MM}} - {{album}}{{else}}{{y}}/{{MM}}/{{/if}}/{{filename}}',
      );
      deps.user.get.mockResolvedValue(owner);
      deps.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(item));
      deps.album.getByAssetId.mockResolvedValueOnce([getForAlbum(targetAlbum)]);
      const albumMeta = {
        albumId: targetAlbum.id,
        assetCount: 1,
        endDate: item.fileCreatedAt,
        lastModifiedAssetTimestamp: null,
        startDate: item.fileCreatedAt,
      };
      deps.album.getMetadataForIds.mockResolvedValueOnce([albumMeta]);
      const fromJsDateSpy = vi.spyOn(DateTime, 'fromJSDate');
      try {
        expect(await service.handleMigrationSingle({ id: item.id })).toBe(JobStatus.Success);
        expect(fromJsDateSpy.mock.calls.filter(([date]) => date === item.fileCreatedAt)).toHaveLength(3);
      } finally {
        fromJsDateSpy.mockRestore();
      }
      const paddedMonth = String(item.fileCreatedAt.getMonth() + 1).padStart(2, '0');
      const expectedSubpath = `/data/library/${owner.id}/${item.fileCreatedAt.getFullYear()}/${paddedMonth} - ${targetAlbum.albumName}/${item.originalFileName}`;
      const recordedMove = deps.move.create.mock.calls[0][0];
      expect(recordedMove.entityId).toBe(item.id);
      expect(recordedMove.newPath).toContain(expectedSubpath);
      expect(recordedMove.oldPath).toBe(item.originalPath);
      expect(recordedMove.pathType).toBe(AssetPathType.Original);
    }
    it('falls back to the else branch of album-startDate templates when no album matches', specCase_14);
    async function specCase_14() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner);
      const branchA = '{{album-startDate-y}}/{{album-startDate-MM}} - {{album}}';
      applyTemplate(`{{#if album}}${branchA}{{else}}{{y}}/{{MM}}/{{/if}}/{{filename}}`);
      deps.user.get.mockResolvedValue(owner);
      deps.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(item));
      expect(await service.handleMigrationSingle({ id: item.id })).toBe(JobStatus.Success);
      const paddedMonth = String(item.fileCreatedAt.getMonth() + 1).padStart(2, '0');
      const expectedPath = `/data/library/${owner.id}/${item.fileCreatedAt.getFullYear()}/${paddedMonth}/${item.originalFileName}`;
      const recordedMove = deps.move.create.mock.calls[0][0];
      expect(Object.keys(recordedMove).sort()).toEqual(['entityId', 'newPath', 'oldPath', 'pathType']);
      expect([recordedMove.entityId, recordedMove.oldPath, recordedMove.newPath, recordedMove.pathType]).toEqual([
        item.id,
        item.originalPath,
        expectedPath,
        AssetPathType.Original,
      ]);
    }
    it('should file a photo with no album when album date tokens sit outside an album condition', specCase_1);
    async function specCase_1() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner);
      applyTemplate('{{y}}/{{album-startDate-y}}/{{filename}}');
      deps.user.get.mockResolvedValue(owner);
      deps.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(item));
      expect(await service.handleMigrationSingle({ id: item.id })).toBe(JobStatus.Success);
      const expectedPath = `/data/library/${owner.id}/${item.fileCreatedAt.getFullYear()}/${item.originalFileName}`;
      const createdMove = deps.move.create.mock.calls[0][0];
      expect(createdMove).toMatchObject({ entityId: item.id, newPath: expectedPath, oldPath: item.originalPath });
      expect(createdMove.pathType).toBe(AssetPathType.Original);
    }
    it('evaluates datetime template tokens in server timezone for consistent ordering across zones', specCase_15);
    async function specCase_15() {
      const owner = UserFactory.create();
      const berlinStamp = new Date('2025-12-02T14:00:00.000Z');
      const londonStamp = new Date('2025-12-02T14:55:00.000Z');
      const berlinOpts = { fileCreatedAt: berlinStamp, originalFileName: 'A.jpg' };
      const londonOpts = { fileCreatedAt: londonStamp, originalFileName: 'B.jpg' };
      const berlinPhoto = makeOwnedExifAsset(owner, berlinOpts, { timeZone: 'Europe/Berlin' });
      const londonPhoto = makeOwnedExifAsset(owner, londonOpts, { timeZone: 'Europe/London' });
      applyTemplate('{{y}}{{MM}}{{dd}}_{{HH}}{{mm}}{{ss}}/{{filename}}');
      deps.user.get.mockResolvedValue(owner);
      deps.assetJob.getForStorageTemplateJob
        .mockResolvedValueOnce(getForStorageTemplate(berlinPhoto))
        .mockResolvedValueOnce(getForStorageTemplate(londonPhoto));
      expect(await service.handleMigrationSingle({ id: berlinPhoto.id })).toBe(JobStatus.Success);
      expect(await service.handleMigrationSingle({ id: londonPhoto.id })).toBe(JobStatus.Success);
      function formatLocalStamp(d: Date) {
        const pad = (n: number) => String(n).padStart(2, '0');
        return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
      }
      const firstPath = `/data/library/${owner.id}/${formatLocalStamp(berlinPhoto.fileCreatedAt)}/A.jpg`;
      const secondPath = `/data/library/${owner.id}/${formatLocalStamp(londonPhoto.fileCreatedAt)}/B.jpg`;
      const firstMatcher = expect.objectContaining({ entityId: berlinPhoto.id, newPath: firstPath });
      const secondMatcher = expect.objectContaining({ entityId: londonPhoto.id, newPath: secondPath });
      expect(deps.move.create).toHaveBeenNthCalledWith(1, firstMatcher);
      expect(deps.move.create).toHaveBeenNthCalledWith(2, secondMatcher);
    }
    it('recovers a previously interrupted move from the still-present original path', specCase_16);
    async function specCase_16() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner, { fileCreatedAt: sampleCaptureDate });
      const staleDest = `/data/library/${owner.id}/2023/Feb/${item.originalFileName}`;
      const targetDest = `/data/library/${owner.id}/2022/2022-06-19/${item.originalFileName}`;

      deps.user.get.mockResolvedValue(owner);
      deps.storage.checkFileExists.mockImplementation((p) => Promise.resolve(p === item.originalPath));
      deps.move.getByEntity.mockResolvedValue(stubMoveRow(item.id, item.originalPath, staleDest));
      deps.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(item));
      deps.move.update.mockResolvedValue(stubMoveRow(item.id, item.originalPath, targetDest));

      expect(await service.handleMigrationSingle({ id: item.id })).toBe(JobStatus.Success);

      expect(deps.assetJob.getForStorageTemplateJob).toHaveBeenCalledWith(item.id);
      expect(deps.storage.checkFileExists).toHaveBeenCalledTimes(3);
      expect(deps.storage.link).toHaveBeenCalledWith(item.originalPath, targetDest);
      expect(deps.storage.unlink).toHaveBeenCalledWith(item.originalPath);
      const expectedUpdate = { id: '123', newPath: targetDest, oldPath: item.originalPath };
      expect(deps.move.update).toHaveBeenCalledWith('123', expectedUpdate);
      expect(await movedOriginals()).toContainEqual({ id: item.id, originalPath: targetDest });
    }
    it('recovers an interrupted move from the prior destination after verifying size and checksum', specCase_28);
    async function specCase_28() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner, { fileCreatedAt: sampleCaptureDate }, { fileSizeInByte: 5000 });
      const priorDest = `/data/library/${item.ownerId}/2022/June/${item.originalFileName}`;
      const targetDest = `/data/library/${item.ownerId}/2022/2022-06-19/${item.originalFileName}`;

      deps.user.get.mockResolvedValue(owner);
      deps.storage.checkFileExists.mockImplementation((p) => Promise.resolve(p === priorDest));
      deps.storage.stat.mockResolvedValue({ size: 5000 } as Stats);
      deps.crypto.hashFileMatching.mockResolvedValue(item.checksum);
      deps.move.getByEntity.mockResolvedValue(stubMoveRow(item.id, item.originalPath, priorDest));
      deps.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(item));
      deps.move.update.mockResolvedValue(stubMoveRow(item.id, priorDest, targetDest));

      expect(await service.handleMigrationSingle({ id: item.id })).toBe(JobStatus.Success);

      expect(deps.assetJob.getForStorageTemplateJob).toHaveBeenCalledWith(item.id);
      expect(deps.storage.checkFileExists).toHaveBeenCalledTimes(3);
      expect(deps.storage.stat).toHaveBeenCalledWith(priorDest);
      expect(deps.storage.link).toHaveBeenCalledWith(priorDest, targetDest);
      expect(deps.storage.unlink).toHaveBeenCalledWith(priorDest);
      expect(deps.storage.copyFile).not.toHaveBeenCalled();
      expect(deps.move.update).toHaveBeenCalledWith('123', { id: '123', newPath: targetDest, oldPath: priorDest });
      expect(await movedOriginals()).toContainEqual({ id: item.id, originalPath: targetDest });
    }
    it('aborts cross-filesystem copy and cleans up the staged file when checksum differs (FL-179)', specCase_17);
    async function specCase_17() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner, { fileCreatedAt: sampleCaptureDate });
      const targetDest = `/data/library/${owner.id}/2022/2022-06-19/${item.originalFileName}`;
      const stagedPath = `${targetDest}.123.moving`;

      deps.user.get.mockResolvedValue(owner);
      deps.storage.link.mockRejectedValue({ code: 'EXDEV' });
      deps.storage.stat.mockResolvedValue({ size: 5000 } as Stats);
      deps.crypto.hashFileMatching.mockResolvedValue(Buffer.from('different-hash', 'utf8'));
      deps.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(item));
      deps.move.create.mockResolvedValue(stubMoveRow(item.id, item.originalPath, targetDest));

      expect(await service.handleMigrationSingle({ id: item.id })).toBe(JobStatus.Success);

      expect(deps.assetJob.getForStorageTemplateJob).toHaveBeenCalledWith(item.id);
      expect(deps.storage.checkFileExists).toHaveBeenCalledTimes(1);
      expect(deps.storage.stat).toHaveBeenCalledWith(stagedPath);
      const createdMove = deps.move.create.mock.calls[0][0];
      expect(Object.keys(createdMove).sort()).toEqual(['entityId', 'newPath', 'oldPath', 'pathType']);
      expect([createdMove.entityId, createdMove.oldPath, createdMove.newPath, createdMove.pathType]).toEqual([
        item.id,
        item.originalPath,
        targetDest,
        AssetPathType.Original,
      ]);
      expect(deps.storage.link).toHaveBeenCalledWith(item.originalPath, targetDest);
      expect(deps.storage.copyFile).toHaveBeenCalledWith(item.originalPath, stagedPath, constants.COPYFILE_EXCL);
      expect(deps.storage.unlinkIfExists.mock.calls).toEqual([[stagedPath]]);
      expect(deps.storage.unlink.mock.calls).toEqual([[stagedPath]]);
      expect(await movedOriginals()).toEqual([]);
    }
    const recoveryAsset = makeExifAsset(undefined, { fileSizeInByte: 12_345 });
    const testAsset = recoveryAsset;

    const recoveryFailCases = [
      { label: 'file size', checksum: recoveryAsset.checksum, size: 500 },
      { label: 'checksum', checksum: Buffer.from('bad checksum', 'utf8'), size: recoveryAsset.exifInfo.fileSizeInByte },
    ];
    for (const { label, checksum, size } of recoveryFailCases) {
      it(`refuses recovery from prior destination when ${label} check fails`, runRecoveryFailCase);
      async function runRecoveryFailCase() {
        const priorDest = `/data/library/${userStub.user1.id}/2023/Feb/${recoveryAsset.originalFileName}`;
        const targetDest = `/data/library/${userStub.user1.id}/2023/2023-02-23/${recoveryAsset.originalFileName}`;
        deps.user.get.mockResolvedValue(userStub.user1);
        deps.storage.checkFileExists.mockImplementation((p) => Promise.resolve(priorDest === p));
        deps.storage.stat.mockResolvedValue({ size } as Stats);
        deps.crypto.hashFileMatching.mockResolvedValue(checksum);
        deps.move.getByEntity.mockResolvedValue(stubMoveRow(recoveryAsset.id, recoveryAsset.originalPath, priorDest));
        deps.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(recoveryAsset));
        deps.move.update.mockResolvedValue(stubMoveRow(recoveryAsset.id, priorDest, targetDest));
        expect(await service.handleMigrationSingle({ id: recoveryAsset.id })).toBe(JobStatus.Success);
        expect(deps.assetJob.getForStorageTemplateJob).toHaveBeenCalledWith(recoveryAsset.id);
        expect(deps.storage.checkFileExists).toHaveBeenCalledTimes(3);
        expect(deps.storage.stat).toHaveBeenCalledWith(priorDest);
        expect(deps.storage.link).not.toHaveBeenCalled();
        expect(deps.storage.copyFile).not.toHaveBeenCalled();
        expect(deps.move.update).not.toHaveBeenCalled();
        expect(await movedOriginals()).toEqual([]);
      }
    }
  }
  describe('bulk template migration', suiteBlock_18);
  function suiteBlock_18() {
    it('completes cleanly when the asset stream is empty', specCase_19);
    async function specCase_19() {
      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([]));
      deps.user.getList.mockResolvedValue([]);
      await service.handleMigration();
      expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
    }
    it('appends +1 suffix when the primary template destination already exists', specCase_20);
    async function specCase_20() {
      const item = makeExifAsset({ fileCreatedAt: sampleCaptureDate });
      const desired = `/data/library/${item.ownerId}/2022/2022-06-19/${item.originalFileName}`;
      const deduplicated = desired.replace('.jpg', '+1.jpg');
      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.user.getList.mockResolvedValue([userStub.user1]);
      deps.move.create.mockResolvedValue(stubMoveRow(item.id, item.originalPath, desired));
      deps.storage.checkFileExists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await service.handleMigration();
      expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(deps.storage.checkFileExists).toHaveBeenCalledTimes(2);
      expect(await movedOriginals()).toContainEqual({ id: item.id, originalPath: deduplicated });
      expect(deps.user.getList).toHaveBeenCalled();
    }
    it('reuses a destination that is another name of the asset’s own file (FL-1333)', specCase_3);
    async function specCase_3() {
      const item = makeExifAsset({ fileCreatedAt: sampleCaptureDate });
      const oldPath = item.originalPath;
      const primaryDest = `/data/library/${item.ownerId}/2022/2022-06-19/${item.originalFileName}`;
      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.user.getList.mockResolvedValue([userStub.user1]);
      deps.move.create.mockResolvedValue(stubMoveRow(item.id, oldPath, primaryDest));
      // an interrupted move left the photo linked at its template path as well
      deps.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === primaryDest));
      const isSameLink = (first: string, second: string) =>
        Promise.resolve(first === oldPath && second === primaryDest);
      deps.storage.isOtherLinkOf.mockImplementation(isSameLink);
      deps.storage.link.mockRejectedValue(Object.assign(new Error('EEXIST'), { code: 'EEXIST' }));
      await service.handleMigration();
      expect(deps.storage.isOtherLinkOf).toHaveBeenCalledWith(oldPath, primaryDest);
      expect(deps.storage.checkFileExists).not.toHaveBeenCalledWith(primaryDest.replace('.jpg', '+1.jpg'));
      expect(await movedOriginals()).toEqual([{ id: item.id, originalPath: primaryDest }]);
      // the move finishes by removing the old name, so the photo keeps one name
      expect(deps.storage.unlink).toHaveBeenCalledWith(oldPath);
    }
    it('never reuses a name of the asset’s file that another photo is recorded at (FL-1333)', specCase_7);
    async function specCase_7() {
      const item = makeExifAsset({ fileCreatedAt: sampleCaptureDate });
      const oldPath = item.originalPath;
      const primaryDest = `/data/library/${item.ownerId}/2022/2022-06-19/${item.originalFileName}`;
      const alternateDest = primaryDest.replace('.jpg', '+1.jpg');
      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.user.getList.mockResolvedValue([userStub.user1]);
      deps.move.create.mockResolvedValue(stubMoveRow(item.id, oldPath, alternateDest));
      // an in-place import keeps two photos' originals as two names of one file: the other photo is at primaryDest
      deps.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === primaryDest));
      const isSameLink = (first: string, second: string) =>
        Promise.resolve(first === oldPath && second === primaryDest);
      deps.storage.isOtherLinkOf.mockImplementation(isSameLink);
      const isNamedByOther = (assetId: string, path: string) =>
        Promise.resolve(assetId === item.id && path === primaryDest);
      deps.asset.isPathNamedByOthers.mockImplementation(isNamedByOther);
      await service.handleMigration();
      expect(await movedOriginals()).toEqual([{ id: item.id, originalPath: alternateDest }]);
      expect(deps.asset.isPathNamedByOthers).toHaveBeenCalledWith(item.id, primaryDest);
      // the other photo's name is never touched
      expect(deps.storage.unlink).not.toHaveBeenCalledWith(primaryDest);
      expect(deps.storage.link).not.toHaveBeenCalledWith(oldPath, primaryDest);
    }
    it('skips a name another photo is recorded at even when nothing is on disk there (FL-1333)', specCase_18);
    async function specCase_18() {
      const item = makeExifAsset({ fileCreatedAt: sampleCaptureDate });
      const oldPath = item.originalPath;
      const primaryDest = `/data/library/${item.ownerId}/2022/2022-06-19/${item.originalFileName}`;
      const alternateDest = primaryDest.replace('.jpg', '+1.jpg');
      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.user.getList.mockResolvedValue([userStub.user1]);
      deps.move.create.mockResolvedValue(stubMoveRow(item.id, oldPath, alternateDest));
      // another photo is recorded at the name, though its file is missing (an offline or lost original)
      deps.storage.checkFileExists.mockResolvedValue(false);
      const isNamedByOther = (assetId: string, path: string) =>
        Promise.resolve(assetId === item.id && path === primaryDest);
      deps.asset.isPathNamedByOthers.mockImplementation(isNamedByOther);
      await service.handleMigration();
      expect(await movedOriginals()).toEqual([{ id: item.id, originalPath: alternateDest }]);
      expect(deps.asset.isPathNamedByOthers).toHaveBeenCalledWith(item.id, primaryDest);
      expect(deps.storage.link).not.toHaveBeenCalledWith(oldPath, primaryDest);
    }
    it('takes the next name when it cannot tell whether a destination is the asset’s own file', specCase_29);
    async function specCase_29() {
      const item = makeExifAsset({ fileCreatedAt: sampleCaptureDate });
      const primaryDest = `/data/library/${item.ownerId}/2022/2022-06-19/${item.originalFileName}`;
      const alternateDest = primaryDest.replace('.jpg', '+1.jpg');
      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.user.getList.mockResolvedValue([userStub.user1]);
      deps.move.create.mockResolvedValue(stubMoveRow(item.id, item.originalPath, alternateDest));
      deps.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === primaryDest));
      deps.storage.isOtherLinkOf.mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));
      await service.handleMigration();
      expect(await movedOriginals()).toEqual([{ id: item.id, originalPath: alternateDest }]);
    }
    const skipMoveCases = [
      { label: 'already matching the template', suffix: '' },
      { label: 'already carrying a duplicate +1 suffix', suffix: '+1' },
    ];
    for (const { label, suffix } of skipMoveCases) {
      it(`skips moving an asset ${label}`, runSkipMoveCase);
      async function runSkipMoveCase() {
        const originalPath = `/data/library/user-id/2023/2023-02-23/asset-id${suffix}.jpg`;
        const item = makeExifAsset({ originalPath });
        deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
        deps.user.getList.mockResolvedValue([userStub.user1]);
        await service.handleMigration();
        expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
        expect(deps.storage.link).not.toHaveBeenCalled();
        expect(deps.storage.copyFile).not.toHaveBeenCalled();
        expect(deps.storage.checkFileExists).not.toHaveBeenCalledTimes(2);
        expect(await movedOriginals()).toEqual([]);
      }
    }
    it('links and unlinks an asset onto its computed template path', specCase_21);
    async function specCase_21() {
      const item = makeExifAsset({ fileCreatedAt: sampleCaptureDate });
      const targetDest = `/data/library/${item.ownerId}/2022/2022-06-19/${item.originalFileName}`;
      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.user.getList.mockResolvedValue([userStub.user1]);
      deps.move.create.mockResolvedValue(stubMoveRow(item.id, item.originalPath, targetDest));
      await service.handleMigration();
      expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(deps.storage.link).toHaveBeenCalledWith(item.originalPath, targetDest);
      expect(deps.storage.unlink).toHaveBeenCalledWith(item.originalPath);
      expect(deps.storage.rename).not.toHaveBeenCalled();
      expect(await movedOriginals()).toContainEqual({ id: item.id, originalPath: targetDest });
    }
    describe('empty upload folders (OPS-08)', runEmptyUploadDirSpecs);
    function runEmptyUploadDirSpecs() {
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
      it('removes the xx/yy folders a moved upload leaves empty, never the user folder', runUploadDirCase);
      async function runUploadDirCase() {
        mocks.storage.removeDirIfEmpty.mockResolvedValue(true);
        const asset = uploaded((owner) => `/data/upload/${owner}/ab/cd`);
        await run(asset);
        expect(await movedOriginals()).toHaveLength(1);
        expect(mocks.storage.removeDirIfEmpty.mock.calls).toEqual([
          [`/data/upload/${asset.ownerId}/ab/cd`],
          [`/data/upload/${asset.ownerId}/ab`],
        ]);
      }
      it('also removes the folders an uploaded sidecar leaves empty', runSidecarDirCase);
      async function runSidecarDirCase() {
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
      }
      it('stops at a folder that still holds files', runNonEmptyDirCase);
      async function runNonEmptyDirCase() {
        mocks.storage.removeDirIfEmpty.mockResolvedValue(false);
        const asset = uploaded((owner) => `/data/upload/${owner}/ab/cd`);
        await run(asset);
        expect(mocks.storage.removeDirIfEmpty.mock.calls).toEqual([[`/data/upload/${asset.ownerId}/ab/cd`]]);
      }
      it('leaves folders alone when the move fails or the file is outside upload/<user>/xx/yy', runLeaveDirsCase);
      async function runLeaveDirsCase() {
        await run(uploaded((owner) => `/data/library/${owner}/old`));
        await run(uploaded((owner) => `/data/upload/${owner}`));
        mocks.storage.link.mockRejectedValue(new Error('Read only system'));
        mocks.storage.copyFile.mockRejectedValue(new Error('Read only system'));
        await run(uploaded((owner) => `/data/upload/${owner}/ab/cd`));
        expect(mocks.storage.removeDirIfEmpty).not.toHaveBeenCalled();
      }
    }
    it('places moved originals under the owner configured storageLabel', specCase_22);
    async function specCase_22() {
      const owner = UserFactory.create({ storageLabel: 'label-1' });
      const item = makeOwnedExifAsset(owner, { fileCreatedAt: sampleCaptureDate });
      const expectedSegment = `/data/library/${owner.storageLabel}/2022/2022-06-19/${item.originalFileName}`;

      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.user.getList.mockResolvedValue([owner]);
      const labelDest = `/data/library/${owner.storageLabel}/2023/2023-02-23/${item.originalFileName}`;
      const moveRow = stubMoveRow(item.id, item.originalPath, labelDest);
      deps.move.create.mockResolvedValue(moveRow);
      await service.handleMigration();
      expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(deps.storage.link).toHaveBeenCalledWith(item.originalPath, expect.stringContaining(expectedSegment));
      const expectedEntry = { id: item.id, originalPath: expect.stringContaining(expectedSegment) };
      expect(await movedOriginals()).toContainEqual(expectedEntry);
    }
    it('falls back to staged copy, checksum verification, utimes, and link on EXDEV (FL-179)', specCase_23);
    async function specCase_23() {
      const sourcePath = '/path/to/original.jpg';
      const exdevOpts = { fileCreatedAt: sampleCaptureDate, originalPath: sourcePath };
      const item = makeExifAsset(exdevOpts, { fileSizeInByte: 5000 });
      const targetDest = `/data/library/${item.ownerId}/2022/2022-06-19/${item.originalFileName}`;
      const stagedPath = `${targetDest}.123.moving`;

      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.storage.link.mockRejectedValueOnce({ code: 'EXDEV' });
      deps.user.getList.mockResolvedValue([userStub.user1]);
      deps.move.create.mockResolvedValue(stubMoveRow(item.id, item.originalPath, targetDest));
      deps.storage.stat.mockImplementation((filePath) => {
        if (filePath !== item.originalPath && filePath !== stagedPath) {
          throw new Error(`Unexpected file metadata request: ${filePath}`);
        }
        return Promise.resolve({ size: 5000, atime: new Date(), mtime: new Date() } as Stats);
      });
      deps.crypto.hashFileMatching.mockResolvedValue(item.checksum);

      await service.handleMigration();

      expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(deps.storage.link).toHaveBeenCalledWith(item.originalPath, targetDest);
      expect(deps.storage.copyFile).toHaveBeenCalledWith(item.originalPath, stagedPath, constants.COPYFILE_EXCL);
      expect(deps.storage.stat).toHaveBeenCalledWith(item.originalPath);
      expect(deps.storage.stat).toHaveBeenCalledWith(stagedPath);
      expect(deps.storage.utimes).toHaveBeenCalledWith(stagedPath, expect.any(Date), expect.any(Date));
      expect(deps.storage.link).toHaveBeenCalledWith(stagedPath, targetDest);
      expect(deps.storage.rename).not.toHaveBeenCalled();
      expect(deps.storage.unlinkIfExists.mock.calls).toEqual([[stagedPath]]);
      expect(deps.storage.unlink.mock.calls).toEqual([[stagedPath], [item.originalPath]]);
      expect(await movedOriginals()).toContainEqual({ id: item.id, originalPath: targetDest });
    }
    it('leaves the database unchanged when a copied EXDEV file has the wrong size', specCase_24);
    async function specCase_24() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner, { fileCreatedAt: sampleCaptureDate });
      const expectedSegment = `/data/library/${owner.id}/2022/2022-06-19/${item.originalFileName}`;

      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.storage.link.mockRejectedValue({ code: 'EXDEV' });
      deps.user.getList.mockResolvedValue([owner]);
      const wrongSizeDest = `/data/library/user-id/2022/2022-06-19/${item.originalFileName}`;
      const wrongSizeMove = stubMoveRow(item.id, item.originalPath, wrongSizeDest);
      deps.move.create.mockResolvedValue(wrongSizeMove);
      deps.storage.stat.mockResolvedValue({ size: 100 } as Stats);
      await service.handleMigration();
      expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      const segMatcher = expect.stringContaining(expectedSegment);
      expect(deps.storage.link).toHaveBeenCalledWith(item.originalPath, segMatcher);
      expect(deps.storage.copyFile).toHaveBeenCalledWith(item.originalPath, segMatcher, constants.COPYFILE_EXCL);
      expect(deps.storage.stat).toHaveBeenCalledWith(segMatcher);
      expect(await movedOriginals()).toEqual([]);
    }
    it('leaves the database unchanged when both link and copy fail', specCase_25);
    async function specCase_25() {
      const owner = UserFactory.create();
      const item = makeOwnedExifAsset(owner, { fileCreatedAt: sampleCaptureDate });
      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
      deps.storage.link.mockRejectedValue(new Error('Read only system'));
      deps.storage.copyFile.mockRejectedValue(new Error('Read only system'));
      deps.move.create.mockResolvedValue(stubMoveRow(item.id, item.originalPath, '', 'move-123'));
      deps.user.getList.mockResolvedValue([owner]);
      await service.handleMigration();
      expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      const destMatcher = expect.stringContaining(`/data/library/${owner.id}/2022/2022-06-19/${item.originalFileName}`);
      expect(deps.storage.link).toHaveBeenCalledWith(item.originalPath, destMatcher);
      expect(await movedOriginals()).toEqual([]);
    }
    it('moves Live Photo motion video alongside its still image during bulk migration', specCase_26);
    async function specCase_26() {
      const taken = sampleCaptureDate;
      const motion = makeExifAsset({ type: AssetType.Video, fileCreatedAt: taken });
      const still = makeExifAsset({ livePhotoVideoId: motion.id, fileCreatedAt: taken });
      const targetAlbum = makeAlbumWithExif();
      applyTemplate('{{y}}/{{#if album}}{{album}}{{else}}other/{{MM}}{{/if}}/{{filename}}');

      const destMotion = `/data/library/${motion.ownerId}/2022/${targetAlbum.albumName}/${still.originalFileName.slice(0, -4)}.mp4`;
      const destStill = `/data/library/${still.ownerId}/2022/${targetAlbum.albumName}/${still.originalFileName}`;

      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(still)]));
      deps.user.getList.mockResolvedValue([userStub.user1]);
      deps.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(motion));
      deps.album.getByAssetId.mockResolvedValue([getForAlbum(targetAlbum)]);
      deps.move.create
        .mockResolvedValueOnce(stubMoveRow(still.id, still.originalPath, destStill, '123'))
        .mockResolvedValueOnce(stubMoveRow(motion.id, motion.originalPath, destMotion, '124'));

      await service.handleMigration();

      expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
      expect(deps.storage.checkFileExists).toHaveBeenCalledTimes(2);
      expect(await movedOriginals()).toContainEqual({ id: still.id, originalPath: destStill });
      expect(await movedOriginals()).toContainEqual({ id: motion.id, originalPath: destMotion });
    }
    it('uses the still photo album lookup when migrating its paired Live Photo video', specCase_27);
    async function specCase_27() {
      const owner = userStub.user1;
      const targetAlbum = makeAlbumWithExif();
      applyTemplate('{{y}}/{{#if album}}{{album}}{{else}}other{{/if}}/{{filename}}');

      deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(sharedStillPhoto)]));
      deps.user.getList.mockResolvedValue([owner]);
      deps.assetJob.getForStorageTemplateJob.mockResolvedValueOnce(getForStorageTemplate(sharedMotionClip));
      deps.album.getByAssetId.mockResolvedValue([getForAlbum(targetAlbum)]);
      deps.move.create
        .mockResolvedValueOnce(
          stubMoveRow(
            sharedStillPhoto.id,
            sharedStillPhoto.originalPath,
            `/data/library/${owner.id}/2022/${targetAlbum.albumName}/${sharedStillPhoto.originalFileName}`,
            '123',
          ),
        )
        .mockResolvedValueOnce(
          stubMoveRow(
            sharedMotionClip.id,
            sharedMotionClip.originalPath,
            `/data/library/${owner.id}/2022/${targetAlbum.albumName}/${sharedMotionClip.originalFileName}`,
            '124',
          ),
        );
      await service.handleMigration();
      expect(deps.album.getByAssetId).toHaveBeenCalledWith(sharedStillPhoto.ownerId, sharedStillPhoto.id);
      expect(deps.album.getByAssetId).toHaveBeenCalledTimes(2);
      const albumSegment = expect.stringContaining(`/${targetAlbum.albumName}/`);
      expect(await movedOriginals()).toContainEqual({ id: sharedStillPhoto.id, originalPath: albumSegment });
      expect(await movedOriginals()).toContainEqual({ id: sharedMotionClip.id, originalPath: albumSegment });
    }
  }

  describe('extension normalization during moves', suiteBlock_28);
  function suiteBlock_28() {
    const extCases = [
      {
        label: 'preserves lowercase heic without doubling extension for storageLabel user',
        storageLabel: 'label-1',
        srcExt: 'heic',
        origName: 'IMG_7065.HEIC',
        destExt: 'heic',
        size: undefined,
      },
      {
        label: 'lowercases uppercase HEIC without doubling extension',
        storageLabel: undefined,
        srcExt: 'HEIC',
        origName: 'IMG_7065.HEIC',
        destExt: 'heic',
        size: 12_345,
      },
      {
        label: 'normalizes JPEG extension to jpg',
        storageLabel: undefined,
        srcExt: 'JPEG',
        origName: 'IMG_7065.JPEG',
        destExt: 'jpg',
        size: undefined,
      },
      {
        label: 'normalizes JPG extension to jpg',
        storageLabel: undefined,
        srcExt: 'JPG',
        origName: 'IMG_7065.JPG',
        destExt: 'jpg',
        size: undefined,
      },
    ];
    for (const { label, storageLabel, srcExt, origName, destExt, size } of extCases) {
      it(label, runExtCase);
      async function runExtCase() {
        const owner = UserFactory.create(storageLabel ? { storageLabel } : undefined);
        const srcPath = `/data/library/${owner.id}/2022/2022-06-19/IMG_7065.${srcExt}`;
        const overrides = { fileCreatedAt: sampleCaptureDate, originalPath: srcPath, originalFileName: origName };
        const item = makeOwnedExifAsset(owner, overrides, size ? { fileSizeInByte: size } : undefined);
        const folderOwner = storageLabel ?? owner.id;
        deps.assetJob.streamForStorageTemplateJob.mockReturnValue(makeStream([getForStorageTemplate(item)]));
        deps.user.getList.mockResolvedValue([owner]);
        const destRow = stubMoveRow(item.id, srcPath, `/data/library/${owner.id}/2023/2023-02-23/IMG_7065.${destExt}`);
        deps.move.create.mockResolvedValue(destRow);
        await service.handleMigration();
        expect(deps.assetJob.streamForStorageTemplateJob).toHaveBeenCalled();
        const srcMatcher = expect.stringContaining(srcPath);
        const destMatcher = expect.stringContaining(`/data/library/${folderOwner}/2022/2022-06-19/IMG_7065.${destExt}`);
        expect(deps.storage.link).toHaveBeenCalledWith(srcMatcher, destMatcher);
      }
    }
  }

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

    it('moves under the sidecar lock with the sidecar a write left there before the lock was ours (FL-2223)', async () => {
      const user = UserFactory.create();
      const asset = AssetFactory.from({ fileCreatedAt: new Date('2022-06-19T23:41:36.910Z') })
        .owner(user)
        .exif({ fileSizeInByte: 5000 })
        .build();
      const uploadSidecar = `${asset.originalPath}.xmp`;
      mocks.user.get.mockResolvedValue(user);
      // read before the sidecar write finished: no sidecar yet
      mocks.assetJob.getForStorageTemplateJob.mockResolvedValue(getForStorageTemplate(asset));
      mocks.move.create.mockImplementation((move) => Promise.resolve({ id: `move-${move.pathType}`, ...move }));
      const order: string[] = [];
      const lockConnection = { id: 'shared-lock-connection' } as never;
      mocks.database.withAssetSidecarSessionLock.mockImplementation(async (id, fn) => {
        order.push(`lock:${id}`);
        const result = await fn(lockConnection);
        order.push('unlock');
        return result;
      });
      mocks.assetJob.getStorageTemplatePaths.mockImplementation((id, kysely) => {
        expect(kysely).toBe(lockConnection);
        order.push(`read:${id}`);
        return Promise.resolve({
          originalPath: asset.originalPath,
          files: [{ id: 'sidecar-1', type: AssetFileType.Sidecar, path: uploadSidecar, isEdited: false }],
        } as never);
      });

      await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(order).toEqual([`lock:${asset.id}`, `read:${asset.id}`, 'unlock']);
      const original = mocks.move.create.mock.calls.find(([move]) => move.pathType === AssetPathType.Original)![0];
      expect(mocks.move.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pathType: AssetFileType.Sidecar,
          oldPath: uploadSidecar,
          newPath: `${original.newPath}.xmp`,
        }),
      );
      // every file move ran while the lock was held
      expect(mocks.database.withAssetSidecarSessionLock.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.asset.moveFile.mock.invocationCallOrder[0],
      );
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
}
