import { encryptFile, generateKeyPair } from '@frameleaf/locked-crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { Mock } from 'vitest';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  AssetDevelopArtifactKind,
  AssetDevelopFileKind,
  AssetDevelopMaskKind,
  AssetDevelopPreset,
  AssetDevelopRevisionKind,
  AssetDevelopRevisionStatus,
} from 'src/dtos/asset-develop.dto.js';
import { AssetType, AssetVisibility, ChecksumAlgorithm, JobName, JobStatus, Permission } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { QueueExecution } from 'src/queue/types.js';
import {
  AssetDevelopRepository,
  type AssetDevelopRevision,
  type AssetGenerativeEdit,
} from 'src/repositories/asset-develop.repository.js';
import { GenerativeEditUnavailableError } from 'src/repositories/machine-learning.repository.js';
import { type DevelopExport, PhotoToolsRepository } from 'src/repositories/photo-tools.repository.js';
import {
  AssetDevelopService,
  DEVELOP_RENDER_LEASE_MS,
  developArtifactPath,
} from 'src/services/asset-develop.service.js';
import {
  DARKTABLE_RENDERER_VERSION,
  NativeDevelopBusy,
  encodeNativeDevelopOutput,
  renderDarktable,
  renderDarktableHistory,
} from 'src/utils/darktable-renderer.js';
import { importDarktable } from 'src/utils/develop-import/darktable.js';
import { readDevelopXmp } from 'src/utils/develop-import/xmp.js';
import { defaultDevelopRecipe } from 'src/utils/develop-recipe.js';
import { lockedKeys } from 'src/utils/locked-key-holder.js';
import {
  LockedKeyUnavailableError,
  clearLockedKeyOwners,
  clearLockedPathCache,
  resetLockedTmpCheck,
} from 'src/utils/locked-read.js';
import { MEDIA_OPERATION_AUTO_RETRY_DELAY_MS } from 'src/utils/media-operation.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { lockedFixture } from 'test/fixtures/locked.stub.js';
import { getForGenerateThumbnail } from 'test/mappers.js';
import { ServiceMocks, getMocks } from 'test/utils.js';

vi.mock('src/utils/ml-destination.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/ml-destination.js')>()),
  homeMlDestinationId: vi.fn().mockResolvedValue('home'),
  selectMlDestination: vi.fn().mockResolvedValue({ workload: 'studio-ai', endpoint: { url: 'http://ml' } }),
}));

vi.mock('src/utils/darktable-renderer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/darktable-renderer.js')>()),
  renderDarktable: vi.fn(),
  renderDarktableHistory: vi.fn(),
  encodeNativeDevelopOutput: vi.fn().mockResolvedValue(Buffer.from('jpeg')),
}));

const noAdjustments = {
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  temperature: 0,
  tint: 0,
  vibrance: 0,
  saturation: 0,
  dehaze: 0,
};
const nativeImport = () =>
  importDarktable(readDevelopXmp(readFileSync('test/fixtures/develop-import/darktable-native-canon.xmp')))!;

const revisionStub = (overrides: Partial<AssetDevelopRevision> = {}): AssetDevelopRevision => ({
  id: 'a7c3d0aa-8a9f-4a3a-9a80-1f1a2b3c4d5e',
  assetId: 'asset-id',
  ownerId: authStub.user1.user.id,
  revision: 1,
  recipeVersion: 1,
  recipe: defaultDevelopRecipe(),
  label: null,
  status: AssetDevelopRevisionStatus.Saved,
  progress: 0,
  cancelRequested: false,
  error: null,
  rendererVersion: null,
  masterPath: null,
  previewPath: null,
  width: null,
  height: null,
  isCurrent: false,
  kind: AssetDevelopRevisionKind.Recipe,
  sourceChecksum: null,
  renditionChecksum: null,
  exportId: null,
  fileName: null,
  software: null,
  attempts: 0,
  createdAt: new Date('2026-09-22T10:00:00Z'),
  updatedAt: new Date('2026-09-22T10:00:00Z'),
  renderedAt: null,
  ...overrides,
});

describe(AssetDevelopService.name, () => {
  let sut: AssetDevelopService;
  let mocks: ServiceMocks;
  let developRepository: {
    [K in keyof AssetDevelopRepository]: Mock<(...args: any[]) => any>;
  };
  let photoTools: {
    [K in keyof PhotoToolsRepository]: Mock<(...args: any[]) => any>;
  };
  /** SHA-256 of the stub original as the service computes it. */
  const originalSha = Buffer.alloc(32, 7);
  const renditionSha = Buffer.alloc(32, 9);

  const asset = AssetFactory.from({ ownerId: authStub.user1.user.id, type: AssetType.Image })
    .exif({ orientation: null, colorspace: 'sRGB' })
    .build();

  beforeEach(() => {
    mocks = getMocks();
    mocks.mediaOperation.create.mockResolvedValue({ id: 'op-1' } as never);
    developRepository = {
      getAssetIdsWithHistory: vi.fn().mockResolvedValue(new Set()),
      listByAsset: vi.fn().mockResolvedValue([]),
      get: vi.fn(),
      getCurrent: vi.fn(),
      create: vi.fn(),
      updateRecipe: vi.fn(),
      update: vi
        .fn()
        .mockImplementation((id: string, patch: Partial<AssetDevelopRevision>) =>
          Promise.resolve(revisionStub({ id, ...patch })),
        ),
      setCurrent: vi.fn().mockResolvedValue(true),
      applySavedVersion: vi.fn(),
      keepVersionThumbnail: vi.fn().mockResolvedValue(true),
      getAssetsMissingVersionThumbnail: vi.fn().mockResolvedValue([]),
      recoverBatchImports: vi.fn(),
      failBatchRender: vi.fn(),
      reserveBatchMaster: vi.fn(),
      moveBatchMaster: vi.fn(),
      cleanupFailedBatchMaster: vi.fn(),
      queueBatchRevision: vi.fn(),
      releaseBatchMaster: vi.fn(),
      publishBatchRendered: vi.fn(),
      requestCancel: vi.fn().mockResolvedValue(void 0),
      isCancelRequested: vi.fn().mockResolvedValue(false),
      cancelUnlessQueuedAgain: vi.fn().mockResolvedValue(true),
      failAbandonedRenders: vi.fn().mockResolvedValue([]),
      failUnlessCancelled: vi.fn().mockResolvedValue(true),
      releaseRemovedAssetRevisions: vi.fn().mockResolvedValue([]),
      listUnfinished: vi.fn().mockResolvedValue([]),
      getStyleBatch: vi.fn(),
      discardStyleRevision: vi.fn(),

      getArtifacts: vi.fn().mockResolvedValue([]),
      createGenerativeEdit: vi.fn(),
      getGenerativeEdit: vi.fn(),
      getGenerativeEditOfRevision: vi.fn(),
      getGenerativeEdits: vi.fn().mockResolvedValue([]),
      attachGenerativeMaster: vi.fn().mockResolvedValue('attached'),
      discardUnstartedRevision: vi.fn().mockResolvedValue(void 0),
      clearCancelledGenerativeMaster: vi.fn().mockResolvedValue(true),
      attachCloudGenerativeMaster: vi.fn().mockResolvedValue(true),
      settleCloudGenerative: vi.fn().mockResolvedValue(true),
      deleteGenerativeTry: vi.fn().mockResolvedValue([]),
      getAbandonedGenerativeAssets: vi.fn().mockResolvedValue([]),
      removeAbandonedGenerativeTries: vi.fn().mockResolvedValue({ changed: false, removed: 0 }),
      addArtifact: vi.fn().mockResolvedValue(true),
      releaseArtifacts: vi.fn().mockResolvedValue([]),
      syncUsage: vi.fn().mockResolvedValue(true),
      beginAttempt: vi.fn().mockImplementation((id: string) =>
        developRepository.get(id).then((row: AssetDevelopRevision) => ({
          ...row,
          status: AssetDevelopRevisionStatus.Rendering,
          attempts: (row?.attempts ?? 0) + 1,
        })),
      ),
      deferAttempt: vi.fn().mockResolvedValue(true),
      cancelAttempt: vi.fn().mockResolvedValue(false),
    };
    photoTools = {
      listPresets: vi.fn(),
      countPresets: vi.fn(),
      getPreset: vi.fn(),
      getPresetByName: vi.fn(),
      createPreset: vi.fn(),
      updatePreset: vi.fn(),
      deletePreset: vi.fn(),
      createExport: vi.fn(),
      createReservedExport: vi.fn(),
      listExports: vi.fn().mockResolvedValue([]),
      getExport: vi.fn(),
    };
    mocks.crypto.hashFile.mockImplementation((file: string | Buffer) =>
      Promise.resolve(
        String(file).includes('develop-imports') || String(file).includes('_import_') ? renditionSha : originalSha,
      ),
    );
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
    mocks.asset.getById.mockResolvedValue(asset as never);
    mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
    mocks.media.decodeImage.mockResolvedValue({
      data: Buffer.alloc(4 * 4 * 3, 128),
      info: { width: 4, height: 4, channels: 3 },
    } as never);

    sut = new AssetDevelopService(
      mocks.logger as never,
      mocks.access as never,
      mocks.asset as never,
      mocks.assetJob as never,
      developRepository as unknown as AssetDevelopRepository,
      mocks.config as never,
      mocks.crypto as never,
      mocks.job as never,
      mocks.media as never,
      photoTools as unknown as PhotoToolsRepository,
      mocks.storage as never,
      mocks.systemMetadata as never,
      mocks.mediaOperation as never,
      mocks.machineLearning as never,
      mocks.event as never,
    );
    mocks.media.getImageMetadata.mockResolvedValue({ width: 4, height: 4, isTransparent: false });
    vi.mocked(encodeNativeDevelopOutput).mockReset().mockResolvedValue(Buffer.from('jpeg'));
    mocks.mediaOperation.getTrackedRevisionIds.mockResolvedValue(new Set());
    mocks.mediaOperation.listActiveEditsOfRevision.mockResolvedValue([]);
  });

  it('preserves raw recipe through save and readback rather than projecting the renderer (FL-233)', async () => {
    const recipe = { ...defaultDevelopRecipe(), future: { operations: [{ method: 'remove', fill: 'opaque' }] } };
    developRepository.create.mockImplementation((input) => Promise.resolve(revisionStub({ recipe: input.recipe })));
    const saved = await sut.save(authStub.user1, asset.id, { recipe, render: false });
    expect(saved.recipe).toEqual(recipe);
    expect(developRepository.create.mock.calls[0][0].recipe).toEqual(recipe);
    developRepository.listByAsset.mockResolvedValue([revisionStub({ recipe })]);
    expect((await sut.get(authStub.user1, asset.id)).revisions[0].recipe).toEqual(recipe);
  });

  it('keeps a patch over a key-frame version of an HDR Live Photo at version 1, so the key frame is inherited', async () => {
    const motion = revisionStub({
      assetId: asset.id,
      recipe: { ...defaultDevelopRecipe(), keyFrame: { timeMs: 1000 } },
    });
    developRepository.get.mockResolvedValue(motion);
    mocks.media.inspectImageEncoding.mockResolvedValue({
      dynamicRange: 'hdr',
      gainMap: 'apple-legacy',
      reconstructionAvailable: true,
    });
    developRepository.create.mockImplementation((input) => Promise.resolve(revisionStub({ recipe: input.recipe })));
    await sut.save(authStub.user1, asset.id, {
      recipe: { version: 1, contrast: 20 },
      sourceRevisionId: motion.id,
      render: false,
    });
    expect(developRepository.create.mock.calls[0][0]).toMatchObject({ hdrSource: false, recipeVersion: 1 });
    // without a key frame to inherit, the same patch is carried to HDR
    developRepository.get.mockResolvedValue(revisionStub({ assetId: asset.id, recipe: defaultDevelopRecipe() }));
    await sut.save(authStub.user1, asset.id, {
      recipe: { version: 1, contrast: 20 },
      sourceRevisionId: motion.id,
      render: false,
    });
    expect(developRepository.create.mock.calls[1][0]).toMatchObject({ hdrSource: true, recipeVersion: 6 });
    // a patch that brings the key frame itself, over an ordinary version, stays version 1 too
    await sut.save(authStub.user1, asset.id, {
      recipe: { version: 1, keyFrame: { timeMs: 1000 } },
      sourceRevisionId: motion.id,
      render: false,
    });
    expect(developRepository.create.mock.calls[2][0]).toMatchObject({ hdrSource: false, recipeVersion: 1 });
  });

  it('refuses a save and a preview of a Locked original whose key the viewer is not allowed, though it is loaded', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'develop-locked-'));
    vi.stubEnv('FRAMELEAF_LOCKED_TMP', path.join(dir, 'shm'));
    vi.stubEnv('FRAMELEAF_LOCKED_TMP_ALLOW_DISK', 'true');
    resetLockedTmpCheck();
    clearLockedPathCache();
    clearLockedKeyOwners();
    StorageCore.setMediaLocation(dir);
    const someoneElse = '00000000-0000-4000-8000-0000000000ee';
    const keys = generateKeyPair();
    const sealed = path.join(dir, 'IMG_0001.jpg');
    writeFileSync(`${sealed}.src`, Buffer.alloc(4096, 1));
    await encryptFile(`${sealed}.src`, sealed, [{ publicKey: keys.publicKey }], {
      assetId: asset.id,
      kind: 'original',
      originalFileName: 'IMG_0001.jpg',
      mime: 'image/jpeg',
    });
    await mkdir(path.join(dir, 'locked-keys'));
    writeFileSync(
      path.join(dir, 'locked-keys', `${someoneElse}.json`),
      JSON.stringify({
        format: 'frameleaf-locked-key/1',
        userId: someoneElse,
        publicKey: keys.publicKey.toString('base64'),
      }),
    );
    // the key is in memory, as it is while its owner is signed in, but not for this viewer
    lockedKeys.load(someoneElse, keys.publicKey, Buffer.from(keys.privateKey), null);
    try {
      mocks.asset.getById.mockResolvedValue({ ...asset, originalPath: sealed } as never);
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        originalPath: sealed,
      });
      await expect(
        sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: false }),
      ).rejects.toBeInstanceOf(LockedKeyUnavailableError);
      await expect(
        sut.preview(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), size: 640 }),
      ).rejects.toBeInstanceOf(LockedKeyUnavailableError);
      expect(mocks.media.inspectImageEncoding).not.toHaveBeenCalled();
      expect(developRepository.create).not.toHaveBeenCalled();
      // once the owner lets this viewer use the key, the same request reads the photo
      lockedKeys.grant(authStub.user1.user.id, someoneElse);
      mocks.media.inspectImageEncoding.mockResolvedValue({
        dynamicRange: 'sdr',
        gainMap: 'none',
        reconstructionAvailable: false,
      });
      developRepository.create.mockImplementation((input) => Promise.resolve(revisionStub({ recipe: input.recipe })));
      await sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: false });
      expect(mocks.media.inspectImageEncoding).toHaveBeenCalledTimes(1);
      mocks.media.encodeDevelopOutput.mockResolvedValue(Buffer.from('jpeg-bytes'));
      await sut.preview(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), size: 640 });
      // the preview was decoded from a plain copy, never from the sealed file
      expect(mocks.media.decodeImage).toHaveBeenCalledTimes(1);
      expect(mocks.media.decodeImage.mock.calls[0][0]).not.toBe(sealed);
    } finally {
      lockedKeys.clear();
      clearLockedKeyOwners();
      clearLockedPathCache();
      vi.unstubAllEnvs();
      resetLockedTmpCheck();
    }
  });

  it('saves a draft on an original too large for the HDR codec to inspect, as an ordinary edit', async () => {
    mocks.media.inspectImageEncoding.mockRejectedValue(new SharpResourceLimitError('HDR encoded input is too large'));
    developRepository.create.mockImplementation((input) => Promise.resolve(revisionStub({ recipe: input.recipe })));
    const saved = await sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: false });
    expect(saved.recipe).toMatchObject({ version: 1 });
  });

  it.each([
    { version: 2, future: { operation: 'remove' } },
    { ...defaultDevelopRecipe(), future: { operation: 'remove' } },
  ])('refuses unsupported immediate save render and preview without touching media: %j', async (recipe) => {
    await expect(sut.save(authStub.user1, asset.id, { recipe, render: true })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(developRepository.create).not.toHaveBeenCalled();
    await expect(sut.preview(authStub.user1, asset.id, { recipe, size: 256 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(mocks.media.decodeImage).not.toHaveBeenCalled();
  });

  it('returns a machine-readable unsupported render refusal before the first save mutation', async () => {
    const error = await sut
      .save(authStub.user1, asset.id, { recipe: { version: 2 }, render: true })
      .catch((error: BadRequestException) => error);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({ code: 'develop_renderer_unsupported' });
    expect(developRepository.create).not.toHaveBeenCalled();
    expect(developRepository.setCurrent).not.toHaveBeenCalled();
    expect(mocks.job.queue).not.toHaveBeenCalled();
  });

  it('refuses explicitly queueing an unsupported saved revision', async () => {
    developRepository.get.mockResolvedValue(revisionStub({ assetId: asset.id, recipe: { version: 2 } }));
    await expect(sut.render(authStub.user1, asset.id, 'revision')).rejects.toBeInstanceOf(BadRequestException);
    expect(developRepository.update).not.toHaveBeenCalled();
    expect(mocks.job.queue).not.toHaveBeenCalled();
  });

  it.each([AssetDevelopRevisionStatus.Queued, AssetDevelopRevisionStatus.Rendering])(
    'refuses unsupported explicit render even when already %s',
    async (status) => {
      developRepository.get.mockResolvedValue(revisionStub({ assetId: asset.id, recipe: { version: 2 }, status }));
      await expect(sut.render(authStub.user1, asset.id, 'revision')).rejects.toBeInstanceOf(BadRequestException);
      expect(developRepository.update).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    },
  );

  it('does not requeue unsupported untracked revisions at bootstrap', async () => {
    developRepository.listUnfinished.mockResolvedValue([
      revisionStub({ recipe: { version: 2 }, status: AssetDevelopRevisionStatus.Queued }),
    ]);
    await sut.onBootstrap();
    expect(mocks.job.queueAll).not.toHaveBeenCalled();
    expect(developRepository.update).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ status: AssetDevelopRevisionStatus.Failed }),
    );
  });

  describe('develop artifacts (FL-233)', () => {
    const artifact = 'c'.repeat(64);
    const staged = { path: '/upload/exports/develop-imports/staged.partial', size: 1024, originalname: 'mask.png' };
    const stored = (kind: 'mask' | 'fill' = 'mask') => ({
      assetId: asset.id,
      id: artifact,
      ownerId: asset.ownerId,
      kind,
      path: developArtifactPath(asset, artifact),
      bytes: 3,
      width: 400,
      height: 300,
      createdAt: new Date(),
    });
    const subject = {
      ...defaultDevelopRecipe(),
      masks: [
        {
          id: 's',
          kind: AssetDevelopMaskKind.Subject,
          x: 0.5,
          y: 0.5,
          artifact,
          adjustments: { ...noAdjustments, exposure: 1 },
        },
      ],
    };

    beforeEach(() => {
      mocks.media.getImageMetadata.mockResolvedValue({ width: 400, height: 300, isTransparent: false });
      mocks.media.normalizeDevelopArtifact.mockResolvedValue({ data: Buffer.from('png'), width: 400, height: 300 });
      mocks.crypto.hashSha256.mockReturnValue(Buffer.from(artifact, 'hex'));
      mocks.storage.createFile.mockResolvedValue(void 0);
      mocks.storage.checkFileExists.mockResolvedValue(true);
      mocks.asset.getById.mockResolvedValue({
        ...asset,
        exifInfo: { ...asset.exifInfo, exifImageWidth: 4000, exifImageHeight: 3000 },
      } as never);
    });

    it("queues LockedSeal for an encrypted Locked item's new artifact (FL-721)", async () => {
      mocks.asset.getLockedEncryptionItems.mockResolvedValue([
        { id: asset.id, ownerId: asset.ownerId, pending: false, mode: 'pin' },
      ] as never);

      await sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Mask }, staged);

      expect(mocks.asset.getLockedEncryptionItems).toHaveBeenCalledWith([asset.id]);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedSeal, data: { id: asset.id } }]);
    });

    it('stores a normalized bitmap beside the versions, records it, and discards the upload', async () => {
      await expect(
        sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Mask }, staged),
      ).resolves.toEqual({ id: artifact, kind: AssetDevelopArtifactKind.Mask, width: 400, height: 300 });
      expect(mocks.media.normalizeDevelopArtifact).toHaveBeenCalledWith(staged.path, AssetDevelopArtifactKind.Mask);
      const [target, bytes] = mocks.storage.createFile.mock.calls[0];
      expect(target).toBe(developArtifactPath(asset, artifact));
      expect(target).toContain(`${asset.id}_develop_artifact_${artifact}.png`);
      expect(bytes).toEqual(Buffer.from('png'));
      expect(developRepository.addArtifact).toHaveBeenCalledWith(
        expect.objectContaining({ assetId: asset.id, id: artifact, kind: 'mask', path: target, bytes: 3 }),
      );
      expect(mocks.storage.unlink).toHaveBeenCalledWith(staged.path);

      // a file deleted by an earlier release just before it was recorded again is written again
      mocks.storage.checkFileExists.mockResolvedValueOnce(false);
      await sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Mask }, staged);
      expect(mocks.storage.createFile).toHaveBeenCalledTimes(3);
      mocks.storage.createFile.mockClear();

      // the same bitmap again returns the stored one, records it again (restarting its grace
      // period) and skips the limits, without writing the file that is still there
      developRepository.getArtifacts.mockResolvedValue([stored()]);
      developRepository.addArtifact.mockClear();
      await expect(
        sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Mask }, staged),
      ).resolves.toEqual({ id: artifact, kind: AssetDevelopArtifactKind.Mask, width: 400, height: 300 });
      expect(developRepository.addArtifact).toHaveBeenCalledWith(expect.objectContaining({ id: artifact }));
      expect(mocks.storage.createFile).not.toHaveBeenCalled();

      // ... and writes it again if a release took the file after it was found
      mocks.storage.checkFileExists.mockResolvedValueOnce(false);
      await sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Mask }, staged);
      expect(mocks.storage.createFile).toHaveBeenCalledWith(developArtifactPath(asset, artifact), Buffer.from('png'));
    });

    it('refuses someone else’s photo, an unreadable or oversized bitmap, and keeps nothing', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(
        sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Fill }, staged),
      ).rejects.toBeInstanceOf(BadRequestException);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.media.getImageMetadata.mockResolvedValue({ width: 5000, height: 10, isTransparent: false });
      await expect(
        sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Fill }, staged),
      ).rejects.toThrow('at most 4096 pixels');
      // a mask is never larger than the original
      mocks.asset.getById.mockResolvedValue({
        ...asset,
        exifInfo: { ...asset.exifInfo, exifImageWidth: 300, exifImageHeight: 200 },
      } as never);
      mocks.media.getImageMetadata.mockResolvedValue({ width: 400, height: 300, isTransparent: false });
      await expect(
        sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Mask }, staged),
      ).rejects.toThrow('no larger than the original');
      expect(mocks.storage.createFile).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).toHaveBeenCalledTimes(3);
    });

    it('removes the file of an upload the recording refused (FL-304: the photo’s limit, the owner’s quota)', async () => {
      // the limit and the quota are decided where the row is inserted; the service keeps no file
      // for a refused upload
      const refusal = new BadRequestException({ message: 'Your storage is full', code: 'develop_artifact_quota' });
      developRepository.addArtifact.mockRejectedValue(refusal);
      await expect(
        sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Mask }, staged),
      ).rejects.toBe(refusal);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: [developArtifactPath(asset, artifact)] },
      });
      expect(mocks.storage.unlink).toHaveBeenCalledWith(staged.path);

      // the same bitmap again, already recorded, queues nothing whatever happens
      mocks.job.queue.mockClear();
      developRepository.getArtifacts.mockResolvedValue([stored()]);
      await expect(
        sut.uploadArtifact(authStub.user1, asset.id, { kind: AssetDevelopArtifactKind.Mask }, staged),
      ).rejects.toBe(refusal);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('refuses to render a recipe whose artifact this photo does not have, before saving', async () => {
      const error = await sut
        .save(authStub.user1, asset.id, { recipe: subject, render: true })
        .catch((error: BadRequestException) => error);
      expect((error as BadRequestException).getResponse()).toMatchObject({ code: 'develop_artifact_missing' });
      expect(developRepository.create).not.toHaveBeenCalled();

      // saved without rendering it is kept, and renders once the artifact is uploaded
      developRepository.create.mockResolvedValue(revisionStub({ assetId: asset.id, recipe: subject }));
      await expect(sut.save(authStub.user1, asset.id, { recipe: subject, render: false })).resolves.toBeDefined();
      // a fill never stands in for a mask bitmap
      developRepository.getArtifacts.mockResolvedValue([stored('fill')]);
      await expect(sut.save(authStub.user1, asset.id, { recipe: subject, render: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      developRepository.getArtifacts.mockResolvedValue([stored()]);
      await sut.save(authStub.user1, asset.id, { recipe: subject, render: true });
      expect(mocks.job.queue).toHaveBeenCalledWith(expect.objectContaining({ name: JobName.AssetDevelopRender }));
    });

    it('requires only the artifacts a render reads: a disabled mask or Clean Up keeps its reference', async () => {
      developRepository.create.mockResolvedValue(revisionStub({ assetId: asset.id }));
      const recipe = {
        ...subject,
        masks: [{ ...subject.masks[0], enabled: false }],
        cleanup: [
          { id: 'x', method: 'remove', enabled: false, region: { x: 0, y: 0, w: 0.5, h: 0.5 }, fill: 'e'.repeat(64) },
        ],
      };
      await expect(sut.save(authStub.user1, asset.id, { recipe, render: true })).resolves.toBeDefined();
      expect(developRepository.getArtifacts).toHaveBeenCalledWith(asset.id, []);
    });

    it('renders brilliance, a bitmap mask and Clean Up in the preview from the stored artifacts', async () => {
      developRepository.getArtifacts.mockImplementation((_assetId: string, ids: string[]) =>
        Promise.resolve(ids.map(() => stored())),
      );
      const fillId = 'd'.repeat(64);
      developRepository.getArtifacts.mockImplementation((_assetId: string, ids: string[]) =>
        Promise.resolve(ids.map((id) => ({ ...stored(id === fillId ? 'fill' : 'mask'), id }))),
      );
      mocks.media.decodeDevelopArtifact.mockImplementation((_file: string, kind: 'mask' | 'fill') =>
        Promise.resolve(
          kind === 'mask'
            ? { data: Buffer.alloc(4, 255), width: 2, height: 2, channels: 1 }
            : { data: Buffer.from([0, 0, 0, 255]), width: 1, height: 1, channels: 4 },
        ),
      );
      const recipe = {
        ...subject,
        brilliance: 30,
        cleanup: [{ id: 'x', method: 'remove', region: { x: 0, y: 0, w: 0.5, h: 0.5 }, fill: fillId }],
      };
      await sut.preview(authStub.user1, asset.id, { recipe, size: 256 });
      expect(mocks.media.decodeDevelopArtifact).toHaveBeenCalledWith(developArtifactPath(asset, artifact), 'fill');
      expect(mocks.media.decodeDevelopArtifact).toHaveBeenCalledWith(developArtifactPath(asset, artifact), 'mask');
      const [pixels] = mocks.media.encodeDevelopOutput.mock.calls[0];
      // the removed top-left quarter took the black fill; the rest was brightened by the subject mask
      expect(pixels[0]).toBeLessThan(40);
      expect(pixels.at(-1)).toBeGreaterThan(128);

      // a mask artifact never stands in for a fill
      developRepository.getArtifacts.mockImplementation((_assetId: string, ids: string[]) =>
        Promise.resolve(ids.map((id) => ({ ...stored('mask'), id }))),
      );
      await expect(sut.preview(authStub.user1, asset.id, { recipe, size: 256 })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('releases the photo’s artifacts when it is deleted, and unused ones nightly', async () => {
      await sut.onAssetDelete({ assetId: asset.id, userId: asset.ownerId });
      expect(developRepository.releaseArtifacts).toHaveBeenCalledWith(expect.any(Function), { assetId: asset.id });
      await sut.onNightlyDatabaseCleanup();
      const [, options] = developRepository.releaseArtifacts.mock.calls[1];
      expect(options.unreferencedBefore.getTime()).toBeLessThan(Date.now() - 6 * 24 * 60 * 60 * 1000);
    });
  });

  describe('access', () => {
    it('refuses every operation on an asset the user cannot edit', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.get(authStub.user1, asset.id)).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: true }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.revert(authStub.user1, asset.id, {})).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.preview(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), size: 512 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(developRepository.create).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('save', () => {
    it('saves and queues an explicit version 2 native recipe (FL-233 artifact checks are for version 1)', async () => {
      const recipe = { version: 2, renderer: 'darktable/5.6.1', exposureEV: 1 };
      const created = revisionStub({ assetId: asset.id, recipe, status: AssetDevelopRevisionStatus.Saved });
      developRepository.create.mockResolvedValue(created);
      await expect(sut.save(authStub.user1, asset.id, { recipe, render: true })).resolves.toMatchObject({
        status: AssetDevelopRevisionStatus.Queued,
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetDevelopRender,
        data: { id: created.id, operationId: 'op-1' },
      });

      developRepository.get.mockResolvedValue(created);
      await expect(sut.render(authStub.user1, asset.id, created.id)).resolves.toBeDefined();
      expect(developRepository.getArtifacts).toHaveBeenCalledWith(asset.id, []);
    });

    it('stores a valid recipe as the next revision and queues the render', async () => {
      const created = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Saved });
      developRepository.create.mockResolvedValue(created);

      const response = await sut.save(authStub.user1, asset.id, {
        recipe: { ...defaultDevelopRecipe(), exposure: 2, preset: AssetDevelopPreset.Warm },
        label: 'Warm sunset',
        render: true,
      });

      expect(developRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          assetId: asset.id,
          ownerId: asset.ownerId,
          label: 'Warm sunset',
          recipe: expect.objectContaining({ exposure: 2, preset: AssetDevelopPreset.Warm }),
        }),
      );
      expect(developRepository.update).toHaveBeenCalledWith(created.id, {
        status: AssetDevelopRevisionStatus.Queued,
        progress: 0,
        error: null,
        cancelRequested: false,
        attempts: 0,
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetDevelopRender,
        data: { id: created.id, operationId: 'op-1' },
      });
      expect(response.status).toBe(AssetDevelopRevisionStatus.Queued);
      expect(response.hasMaster).toBe(false);
    });

    it('hands the FL-431 current-version precondition to the locked insert, and nothing when omitted', async () => {
      const expected = '7d4b6d0e-3c1f-4c7a-9c55-2f1f0b8f2a10';
      developRepository.create.mockResolvedValue(revisionStub({ assetId: asset.id }));
      await sut.save(authStub.user1, asset.id, {
        recipe: defaultDevelopRecipe(),
        render: false,
        expectedCurrentRevisionId: expected,
      });
      expect(developRepository.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ expectedCurrentRevisionId: expected }),
      );

      await sut.save(authStub.user1, asset.id, {
        recipe: defaultDevelopRecipe(),
        render: false,
        expectedCurrentRevisionId: null,
      });
      expect(developRepository.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ expectedCurrentRevisionId: null }),
      );

      await sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: false });
      expect(developRepository.create.mock.lastCall?.[0].expectedCurrentRevisionId).toBeUndefined();
    });

    it('can store a recipe without rendering', async () => {
      developRepository.create.mockResolvedValue(revisionStub({ assetId: asset.id }));
      const response = await sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: false });
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(response.status).toBe(AssetDevelopRevisionStatus.Saved);
    });

    it('refuses videos and offline originals', async () => {
      const video = AssetFactory.from({ ownerId: asset.ownerId, type: AssetType.Video }).build();
      mocks.asset.getById.mockResolvedValue(video as never);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([video.id]));
      await expect(
        sut.save(authStub.user1, video.id, { recipe: defaultDevelopRecipe(), render: true }),
      ).rejects.toThrow('Develop recipes apply to images; videos use the video editor');

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue({ ...asset, isOffline: true } as never);
      await expect(
        sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: true }),
      ).rejects.toThrow('The original file is offline and cannot be rendered');

      expect(developRepository.create).not.toHaveBeenCalled();
    });
  });

  it('saves a Live Photo still revision without altering its motion link', async () => {
    const pair = { ...asset, livePhotoVideoId: 'original-motion' };
    mocks.asset.getById.mockResolvedValue(pair as never);
    developRepository.create.mockResolvedValue(revisionStub({ assetId: asset.id }));
    await sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: false });
    expect(developRepository.create).toHaveBeenCalledWith(expect.objectContaining({ assetId: asset.id }));
    expect(pair.livePhotoVideoId).toBe('original-motion');
    expect(mocks.asset.updateAll).not.toHaveBeenCalled();
    expect(mocks.job.queue).not.toHaveBeenCalled();
  });

  describe('cancel', () => {
    it('finishes a queued revision immediately so the worker skips it', async () => {
      const queued = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(queued);
      const response = await sut.cancel(authStub.user1, asset.id, queued.id);
      expect(developRepository.update).toHaveBeenCalledWith(queued.id, {
        status: AssetDevelopRevisionStatus.Cancelled,
        cancelRequested: true,
        progress: 0,
      });
      expect(response.status).toBe(AssetDevelopRevisionStatus.Cancelled);
    });

    it('only flags a running render, leaving the worker to stop it', async () => {
      const rendering = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Rendering, progress: 40 });
      developRepository.get.mockResolvedValue(rendering);
      const response = await sut.cancel(authStub.user1, asset.id, rendering.id);
      expect(developRepository.requestCancel).toHaveBeenCalledWith(rendering.id);
      expect(developRepository.update).not.toHaveBeenCalled();
      expect(response.status).toBe(AssetDevelopRevisionStatus.Rendering);
    });

    it('rejects a revision that belongs to another asset', async () => {
      developRepository.get.mockResolvedValue(revisionStub({ assetId: 'someone-elses-asset' }));
      await expect(sut.cancel(authStub.user1, asset.id, 'rev')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('revert', () => {
    it('makes the original current when no revision is named', async () => {
      await sut.revert(authStub.user1, asset.id, {});
      expect(developRepository.setCurrent).toHaveBeenCalledWith(asset.id, null, undefined, true);
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetDevelopCurrentChanged', { assetId: asset.id });
    });

    it('only accepts rendered revisions', async () => {
      developRepository.get.mockResolvedValue(
        revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Failed }),
      );
      await expect(sut.revert(authStub.user1, asset.id, { revisionId: 'rev' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      developRepository.get.mockResolvedValue(
        revisionStub({ id: 'rev', assetId: asset.id, status: AssetDevelopRevisionStatus.Rendered }),
      );
      await sut.revert(authStub.user1, asset.id, { revisionId: 'rev' });
      expect(developRepository.setCurrent).toHaveBeenCalledWith(asset.id, 'rev', undefined, true);
    });

    it('changes nothing when the version was removed meanwhile (FL-945)', async () => {
      developRepository.get.mockResolvedValue(
        revisionStub({ id: 'rev', assetId: asset.id, status: AssetDevelopRevisionStatus.Rendered }),
      );
      developRepository.setCurrent.mockResolvedValue(false);
      await expect(sut.revert(authStub.user1, asset.id, { revisionId: 'rev' })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetDevelopCurrentChanged', { assetId: asset.id });
    });

    it('keeps a version made current elsewhere when asked to change only while a try is current (FL-945)', async () => {
      developRepository.setCurrent.mockResolvedValue('kept');
      await sut.revert(authStub.user1, asset.id, { onlyIfCurrent: ['try'] });
      expect(developRepository.setCurrent).toHaveBeenCalledWith(asset.id, null, ['try'], false);
      // the version to put back was removed or requeued meanwhile: decided under the lock, not refused up front
      developRepository.get.mockResolvedValue(
        revisionStub({ id: 'requeued', assetId: asset.id, status: AssetDevelopRevisionStatus.Queued }),
      );
      await sut.revert(authStub.user1, asset.id, { revisionId: 'requeued', onlyIfCurrent: ['try'] });
      expect(developRepository.setCurrent).toHaveBeenLastCalledWith(asset.id, 'requeued', ['try'], false);
      // but never made current when it is not rendered
      developRepository.setCurrent.mockResolvedValue('not-rendered');
      await expect(
        sut.revert(authStub.user1, asset.id, { revisionId: 'requeued', onlyIfCurrent: ['try'] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetDevelopCurrentChanged', { assetId: asset.id });
    });
  });

  describe('getFile', () => {
    it('serves only rendered files', async () => {
      developRepository.get.mockResolvedValue(
        revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued }),
      );
      await expect(sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Preview)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      developRepository.get.mockResolvedValue(
        revisionStub({
          assetId: asset.id,
          status: AssetDevelopRevisionStatus.Rendered,
          masterPath: '/data/thumbs/o/as/se/asset_develop_rev_master.jpeg',
          previewPath: '/data/thumbs/o/as/se/asset_develop_rev_preview.jpeg',
        }),
      );
      const file = await sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Master);
      expect(file.path).toBe('/data/thumbs/o/as/se/asset_develop_rev_master.jpeg');
      expect(file.contentType).toBe('image/jpeg');
    });
  });

  describe('explicit still exports', () => {
    const published = () =>
      revisionStub({
        assetId: asset.id,
        recipeVersion: 3,
        status: AssetDevelopRevisionStatus.Rendered,
        masterPath: '/data/sdr.jpeg',
        hdrMasterPath: '/data/hdr.jpg',
        renditionChecksum: renditionSha,
        hdrRenditionChecksum: originalSha,
      });
    it('refuses an edit-only API key before exporting any bytes', async () => {
      const auth = { ...authStub.user1, apiKey: { id: 'edit-only', permissions: [Permission.AssetEditGet] } };
      await expect(
        sut.getFile(auth, asset.id, 'rev', AssetDevelopFileKind.Master, 'sdr', 'sdr-jpeg'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(developRepository.get).not.toHaveBeenCalled();
    });
    it.each([renditionSha, null])(
      'converts historical SDR and releases its copy with checksum %s',
      async (checksum) => {
        developRepository.get.mockResolvedValue(
          revisionStub({
            assetId: asset.id,
            status: AssetDevelopRevisionStatus.Rendered,
            masterPath: '/data/old.webp',
            renditionChecksum: checksum,
          }),
        );
        mocks.media.writeStrippedStill.mockImplementation(async (_input, output) => {
          await writeFile(output, 'jpeg');
        });
        const signal = new AbortController().signal;
        const file = await sut.getFile(
          authStub.user1,
          asset.id,
          'rev',
          AssetDevelopFileKind.Master,
          'sdr',
          'sdr-jpeg',
          signal,
        );
        expect(mocks.media.writeStrippedStill).toHaveBeenCalledWith(
          '/data/old.webp',
          file.path,
          'jpeg',
          'srgb',
          signal,
        );
        expect((await stat(file.path)).size).toBe(4);
        await file.release?.();
        await vi.waitFor(async () => {
          await expect(stat(file.path)).rejects.toMatchObject({ code: 'ENOENT' });
        });
      },
    );
    it.each(['failure', 'cancel', 'stale', 'revoked'] as const)('removes partial output on %s', async (reason) => {
      const version = revisionStub({
        assetId: asset.id,
        status: AssetDevelopRevisionStatus.Rendered,
        masterPath: '/data/old.webp',
        renditionChecksum: renditionSha,
      });
      developRepository.get.mockResolvedValue(version);
      const controller = new AbortController();
      let outputPath = '';
      mocks.media.writeStrippedStill.mockImplementation(async (_input, output) => {
        outputPath = output;
        await writeFile(output, 'partial');
        switch (reason) {
          case 'failure': {
            throw new Error('disk full');
          }
          case 'cancel': {
            controller.abort();
            break;
          }
          case 'stale': {
            developRepository.get.mockResolvedValue({ ...version, renditionChecksum: originalSha });
            break;
          }
          case 'revoked': {
            mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
            break;
          }
        }
      });
      await expect(
        sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Master, 'sdr', 'sdr-jpeg', controller.signal),
      ).rejects.toThrow();
      expect(outputPath).not.toBe('');
      await expect(stat(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    it('returns the published HDR JPEG without another encode and labels it as a still', async () => {
      developRepository.get.mockResolvedValue(published());
      const file = await sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Master, 'sdr', 'hdr-jpeg');
      expect(file).toMatchObject({ path: '/data/hdr.jpg', contentType: 'image/jpeg' });
      expect(file.fileName).toContain('_still_hdr.jpg');
      expect(mocks.media.writeStrippedStill).not.toHaveBeenCalled();
      vi.unstubAllEnvs();
    });
    it.each([3, 4, 5, 6] as const)(
      'exports recipe v%i paired tone-mapped SDR master without re-encoding it',
      async (recipeVersion) => {
        developRepository.get.mockResolvedValue({ ...published(), recipeVersion });
        const file = await sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Master, 'hdr', 'sdr-jpeg');
        expect(file).toMatchObject({ path: '/data/sdr.jpeg', contentType: 'image/jpeg' });
        expect(file.fileName).toContain('_still_sdr.jpg');
        expect(mocks.media.writeStrippedStill).not.toHaveBeenCalled();
      },
    );
    it('refuses unavailable HDR HEIC rather than exporting JPEG or SDR', async () => {
      developRepository.get.mockResolvedValue(published());
      await expect(
        sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Master, 'sdr', 'hdr-heic'),
      ).rejects.toThrow('HDR HEIC export is unavailable');
    });
    it('exports an independently encoded HDR HEIC still through the admitted worker and releases its copy', async () => {
      developRepository.get.mockResolvedValue(published());
      mocks.media.getHdrCodecCapabilities.mockResolvedValue({ heicPqEncoder: true } as never);
      mocks.media.generateHdrRenditions.mockImplementation(async (_input, outputs) => {
        await writeFile(outputs[0].path, 'heic');
        return [];
      });
      const signal = new AbortController().signal;
      const file = await sut.getFile(
        authStub.user1,
        asset.id,
        'rev',
        AssetDevelopFileKind.Master,
        'sdr',
        'hdr-heic',
        signal,
      );
      expect(mocks.media.generateHdrRenditions).toHaveBeenCalledWith(
        '/data/hdr.jpg',
        [{ path: file.path, format: 'heic' }],
        undefined,
        signal,
        originalSha,
      );
      expect(file.contentType).toBe('image/heic');
      expect(file.fileName).toContain('_still_hdr.heic');
      expect(mocks.asset.updateAll).not.toHaveBeenCalled();
      expect(mocks.media.writeStrippedStill).not.toHaveBeenCalled();
      await file.release?.();
      await vi.waitFor(async () => expect(await stat(file.path).catch(() => null)).toBeNull());
      vi.unstubAllEnvs();
    });
    it.each(['cancel', 'changed', 'revoked'])('removes the HEIC attempt when %s prevents delivery', async (failure) => {
      developRepository.get.mockResolvedValue(published());
      mocks.media.getHdrCodecCapabilities.mockResolvedValue({ heicPqEncoder: true } as never);
      const controller = new AbortController();
      let output = '';
      mocks.media.generateHdrRenditions.mockImplementation(async (_input, outputs) => {
        output = outputs[0].path;
        await writeFile(output, 'heic');
        switch (failure) {
          case 'cancel': {
            controller.abort();
            break;
          }
          case 'changed': {
            developRepository.get.mockResolvedValue({ ...published(), hdrRenditionChecksum: renditionSha });
            break;
          }
          case 'revoked': {
            mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
            break;
          }
        }
        return [];
      });
      await expect(
        sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Master, 'sdr', 'hdr-heic', controller.signal),
      ).rejects.toThrow();
      expect(output).not.toBe('');
      await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
      vi.unstubAllEnvs();
    });
    it('requires a master, and an HDR master for HDR output', async () => {
      developRepository.get.mockResolvedValue({ ...published(), hdrMasterPath: null });
      await expect(
        sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Preview, 'sdr', 'sdr-jpeg'),
      ).rejects.toThrow('Still exports require the full-resolution master');
      await expect(
        sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Master, 'sdr', 'hdr-jpeg'),
      ).rejects.toThrow('HDR rendition is unavailable');
      vi.unstubAllEnvs();
    });
    it('refuses exporting an external HDR master as SDR without a qualified tone map', async () => {
      developRepository.get.mockResolvedValue(
        revisionStub({
          assetId: asset.id,
          kind: AssetDevelopRevisionKind.External,
          status: AssetDevelopRevisionStatus.Rendered,
          masterPath: '/external.heic',
        }),
      );
      mocks.media.inspectImageEncoding.mockResolvedValue({ dynamicRange: 'hdr' } as never);
      await expect(
        sut.getFile(authStub.user1, asset.id, 'rev', AssetDevelopFileKind.Master, 'sdr', 'sdr-jpeg'),
      ).rejects.toThrow('This version has no verified SDR master');
      expect(mocks.media.writeStrippedStill).not.toHaveBeenCalled();
    });
  });

  describe('createImportedVersion', () => {
    it('keeps a darktable history on an HDR photo, unapplied, and says so in the version name', async () => {
      mocks.media.inspectImageEncoding.mockResolvedValue({
        dynamicRange: 'hdr',
        gainMap: 'apple-legacy',
        referenceWhite: 203,
        reconstructionAvailable: true,
      });
      developRepository.create.mockResolvedValue(revisionStub({ status: AssetDevelopRevisionStatus.Rendered }));
      const replay = { modules: [] };
      await sut.createImportedVersion(
        asset.id,
        { ...defaultDevelopRecipe(), imported: { darktable: { replay } } } as never,
        'checksum',
        'darktable',
      );
      expect(developRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          label: 'From darktable (kept, not applied: HDR photo)',
          recipeVersion: 6,
          recipe: expect.objectContaining({ imported: { darktable: { unrendered: replay } } }),
        }),
      );
    });
  });

  describe('preview', () => {
    it.each([true, false])(
      'carries an SDR recipe on an HDR photo to the HDR renderer and never the SDR decoder: %s',
      async (available) => {
        mocks.media.inspectImageEncoding.mockResolvedValue({
          dynamicRange: 'hdr',
          gainMap: 'apple-legacy',
          referenceWhite: 203,
          reconstructionAvailable: available,
        });
        await expect(
          sut.preview(authStub.user1, asset.id, {
            recipe: defaultDevelopRecipe(),
            size: 640,
          }),
        ).rejects.toThrow('HDR renderer');
        expect(mocks.media.decodeImage).not.toHaveBeenCalled();
        expect(mocks.media.encodeDevelopOutput).not.toHaveBeenCalled();
        expect(mocks.storage.rename).not.toHaveBeenCalled();
      },
    );

    it('previews an explicit version 2 RAW recipe through the native sRGB pipeline at preview size', async () => {
      const raw = { ...getForGenerateThumbnail(asset), originalFileName: 'image.CR2' };
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(raw);
      const native = Buffer.from('mock-native-png');
      vi.mocked(renderDarktable).mockResolvedValue(native);
      mocks.media.encodeDevelopOutput.mockResolvedValue(Buffer.from('jpeg'));
      const recipe = { version: 2, renderer: 'darktable/5.6.1', exposureEV: 1 };
      await sut.preview(authStub.user1, asset.id, { recipe, size: 640 });
      expect(renderDarktable).toHaveBeenCalledWith(
        raw.originalPath,
        recipe,
        expect.any(AbortSignal),
        expect.any(Map),
        640,
      );
      expect(mocks.media.extract).not.toHaveBeenCalled();
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
      expect(encodeNativeDevelopOutput).toHaveBeenCalledWith(native, expect.objectContaining({ size: 640 }));
      expect(mocks.media.renderDevelopGeometry).not.toHaveBeenCalled();
    });
    it('renders from the original and returns bytes without writing files', async () => {
      mocks.media.encodeDevelopOutput.mockResolvedValue(Buffer.from('jpeg-bytes'));
      const result = await sut.preview(authStub.user1, asset.id, {
        recipe: { ...defaultDevelopRecipe(), contrast: 20 },
        size: 640,
      });
      expect(mocks.media.decodeImage).toHaveBeenCalledWith(asset.originalPath, expect.objectContaining({ size: 1280 }));
      expect(mocks.media.encodeDevelopOutput).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({ width: 4, height: 4 }),
        expect.objectContaining({ size: 640 }),
      );
      expect(mocks.media.encodeDevelopOutput.mock.calls[0]).toHaveLength(3);
      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(result.buffer.toString()).toBe('jpeg-bytes');
      expect(result.contentType).toBe('image/jpeg');
    });
  });

  it('fails recovered unsupported queued recipes permanently without decode/publication/retry', async () => {
    const revision = revisionStub({
      assetId: asset.id,
      recipe: { version: 2 },
      status: AssetDevelopRevisionStatus.Queued,
    });
    developRepository.get.mockResolvedValue(revision);
    developRepository.beginAttempt.mockResolvedValue({ ...revision, status: AssetDevelopRevisionStatus.Rendering });
    await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Failed);
    expect(mocks.media.decodeImage).not.toHaveBeenCalled();
    expect(developRepository.setCurrent).not.toHaveBeenCalled();
    expect(mocks.job.queue).not.toHaveBeenCalled();
    expect(developRepository.update).toHaveBeenCalledWith(
      revision.id,
      expect.objectContaining({ status: AssetDevelopRevisionStatus.Failed }),
    );
  });

  it.each([
    [true, JobStatus.Failed],
    [false, JobStatus.Skipped],
  ])(
    'fails a darktable recipe on an HDR photo in one step, and leaves a cancelled one alone: %s',
    async (failed, status) => {
      const revision = revisionStub({
        assetId: asset.id,
        recipe: { version: 2 },
        status: AssetDevelopRevisionStatus.Queued,
      });
      developRepository.get.mockResolvedValue(revision);
      mocks.media.inspectImageEncoding.mockResolvedValue({
        dynamicRange: 'hdr',
        gainMap: 'iso-21496',
        reconstructionAvailable: true,
      });
      developRepository.failUnlessCancelled.mockResolvedValue(failed);
      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(status);
      expect(developRepository.failUnlessCancelled).toHaveBeenCalledWith(revision.id, expect.stringContaining('SDR'));
      expect(developRepository.update).not.toHaveBeenCalled();
      expect(developRepository.beginAttempt).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['scan.tif', true],
    ['IMG_0001.HEIC', false],
    ['pano.jpg', false],
  ])(
    'an original too large for the HDR codec to inspect renders as SDR only when it cannot be HDR: %s',
    async (name, renders) => {
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        originalFileName: name,
      });
      mocks.media.inspectImageEncoding.mockRejectedValue(new SharpResourceLimitError('HDR encoded input is too large'));
      mocks.media.encodeDevelopOutput.mockResolvedValue(Buffer.from('jpeg-bytes'));
      const preview = sut.preview(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), size: 640 });
      await (renders ? preview : expect(preview).rejects.toBeInstanceOf(SharpResourceLimitError));
      expect(mocks.media.decodeImage).toHaveBeenCalledTimes(renders ? 1 : 0);
    },
  );

  describe.each([3, 4, 5, 6])('HDR version %s', (version) => {
    beforeEach(() =>
      mocks.media.getHdrCodecCapabilities.mockResolvedValue({
        libheif: '1.23.3',
        libultrahdr: '2.0.2',
        heicDecoder: true,
        avifDecoder: true,
        renderer: `frameleaf-develop-hdr/${version - 2}`,
      }),
    );
    const recipe = { version, exposure: 1 };
    it('rejects an unavailable historical renderer before saving or publishing', async () => {
      try {
        mocks.media.getHdrCodecCapabilities.mockResolvedValue({
          libheif: '1.23.3',
          libultrahdr: '2.0.2',
          heicDecoder: true,
          avifDecoder: true,
          renderer: version === 3 ? 'frameleaf-develop-hdr/2' : 'frameleaf-develop-hdr/1',
        });
        await expect(sut.save(authStub.user1, asset.id, { recipe, render: true })).rejects.toMatchObject({
          response: { code: 'develop_renderer_unsupported' },
        });
        await expect(sut.preview(authStub.user1, asset.id, { recipe, size: 256 })).rejects.toMatchObject({
          response: { code: 'develop_renderer_unsupported' },
        });
        expect(developRepository.create).not.toHaveBeenCalled();
        expect(mocks.media.generateHdrRenditions).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });
    it('refuses HDR rendering without the installed HDR renderer, before creating history or media', async () => {
      mocks.media.getHdrCodecCapabilities.mockResolvedValue(null);
      await expect(sut.save(authStub.user1, asset.id, { recipe, render: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(developRepository.create).not.toHaveBeenCalled();
      await expect(sut.preview(authStub.user1, asset.id, { recipe, size: 256 })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.media.generateHdrRenditions).not.toHaveBeenCalled();
    });
    it('publishes HDR and compatible SDR together without legacy pixel decoding or motion changes', async () => {
      try {
        const revision = revisionStub({
          assetId: asset.id,
          recipe,
          recipeVersion: version,
          status: AssetDevelopRevisionStatus.Queued,
        });
        developRepository.get.mockResolvedValue({
          ...revision,
          masterPath: '/old-sdr.jpg',
          previewPath: '/old-preview.jpg',
          hdrMasterPath: '/old-hdr.jpg',
          hdrPreviewPath: '/old-hdr-preview.jpg',
        });
        mocks.asset.getById.mockResolvedValue({ ...asset, livePhotoVideoId: 'original-motion' } as never);
        mocks.media.generateHdrRenditions.mockImplementation((_input, outputs) =>
          Promise.resolve(
            outputs.map(({ path, dynamicRange }) => ({
              path,
              width: 64,
              height: 32,
              gamut: 1 as const,
              encoding: {
                dynamicRange: dynamicRange ?? 'hdr',
                gainMap: dynamicRange === 'sdr' ? 'none' : 'iso',
                reconstructionAvailable: dynamicRange !== 'sdr',
              },
            })),
          ),
        );
        await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);
        const call = mocks.media.generateHdrRenditions.mock.calls[0];
        expect(call[0]).toBe(asset.originalPath);
        expect(call[1]).toHaveLength(4);
        expect(call[1].map((x) => x.dynamicRange ?? 'hdr')).toEqual(['hdr', 'hdr', 'sdr', 'sdr']);
        expect(call[2]).toMatchObject({ recipe: { version: 1, exposure: 1 }, seed: 2 });
        expect(call[4]).toEqual(originalSha);
        expect(mocks.media.decodeImage).not.toHaveBeenCalled();
        expect(mocks.storage.rename).toHaveBeenCalledTimes(4);
        expect(developRepository.beginAttempt).toHaveBeenCalledWith(
          revision.id,
          `frameleaf-develop-hdr/${version - 2}`,
          DEVELOP_RENDER_LEASE_MS / 1000,
        );
        expect(developRepository.update).toHaveBeenCalledWith(
          revision.id,
          expect.objectContaining({
            hdrMasterPath: expect.stringContaining('_master_hdr.jpg'),
            hdrPreviewPath: expect.stringContaining('_preview_hdr.jpg'),
            hdrRenditionChecksum: originalSha,
            sourceChecksum: originalSha,
            status: AssetDevelopRevisionStatus.Rendered,
          }),
        );
        expect(developRepository.setCurrent).toHaveBeenCalledWith(asset.id, revision.id);
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.FileDelete,
          data: { files: ['/old-sdr.jpg', '/old-preview.jpg', '/old-hdr.jpg', '/old-hdr-preview.jpg'] },
        });
        expect(mocks.asset.update).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });
    it('never adopts a failed four-output set or deletes previous working files', async () => {
      try {
        const revision = revisionStub({
          assetId: asset.id,
          recipe,
          recipeVersion: version,
          status: AssetDevelopRevisionStatus.Queued,
          masterPath: '/prior-sdr.jpg',
          previewPath: '/prior-preview.jpg',
          hdrMasterPath: '/prior-hdr.jpg',
          hdrPreviewPath: '/prior-hdr-preview.jpg',
          hdrRenditionChecksum: originalSha,
          renderedAt: new Date(),
        });
        developRepository.get.mockResolvedValue(revision);
        mocks.media.generateHdrRenditions.mockRejectedValue(new Error('INVALID_HDR_RENDITION'));
        await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Failed);
        expect(developRepository.setCurrent).not.toHaveBeenCalled();
        expect(mocks.storage.rename).not.toHaveBeenCalled();
        for (const path of ['/prior-sdr.jpg', '/prior-preview.jpg', '/prior-hdr.jpg', '/prior-hdr-preview.jpg'])
          expect(mocks.storage.unlink).not.toHaveBeenCalledWith(path);
        await expect(
          sut.getFile(authStub.user1, asset.id, revision.id, AssetDevelopFileKind.Preview, 'sdr'),
        ).resolves.toMatchObject({ path: '/prior-preview.jpg' });
        await expect(
          sut.getFile(authStub.user1, asset.id, revision.id, AssetDevelopFileKind.Master, 'hdr'),
        ).resolves.toMatchObject({ path: '/prior-hdr.jpg' });
      } finally {
        vi.unstubAllEnvs();
      }
    });
    it('aborts the isolated HDR call on a shared-row cancellation without publication', async () => {
      try {
        const revision = revisionStub({
          assetId: asset.id,
          recipe,
          recipeVersion: version,
          status: AssetDevelopRevisionStatus.Queued,
        });
        developRepository.get.mockResolvedValue(revision);
        developRepository.isCancelRequested.mockResolvedValue(true);
        mocks.media.generateHdrRenditions.mockImplementation(
          (_input, _outputs, _develop, signal) =>
            new Promise((_resolve, reject) => {
              signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
            }),
        );
        await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Skipped);
        expect(developRepository.setCurrent).not.toHaveBeenCalled();
        expect(mocks.storage.rename).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });
    it('rejects a changed normalized fill before the worker consumes it', async () => {
      try {
        const fill = 'e'.repeat(64);
        developRepository.getArtifacts.mockImplementation((_assetId: string, ids: string[]) =>
          Promise.resolve(
            ids.includes(fill)
              ? [{ id: fill, assetId: asset.id, ownerId: asset.ownerId, kind: 'fill', path: '/artifact.png' }]
              : [],
          ),
        );
        await expect(
          sut.preview(authStub.user1, asset.id, {
            recipe: {
              version,
              cleanup: [{ id: 'fill', method: 'remove', region: { x: 0, y: 0, w: 1, h: 1 }, fill }],
            },
            size: 256,
          }),
        ).rejects.toMatchObject({ response: { code: 'develop_artifact_changed' } });
        expect(mocks.crypto.hashFile).toHaveBeenCalledWith('/artifact.png', 'sha256');
        expect(mocks.media.decodeDevelopArtifact).not.toHaveBeenCalled();
        expect(mocks.media.generateHdrRenditions).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });
    it('retains HDR preview bytes only until the response has been read and defaults to SDR', async () => {
      try {
        mocks.media.generateHdrRenditions.mockResolvedValue([]);
        mocks.storage.readFile.mockResolvedValue(Buffer.from('server-authoritative-preview'));
        for (const dynamicRange of [undefined, 'hdr'] as const) {
          const result = await sut.preview(authStub.user1, asset.id, { recipe, size: 256, dynamicRange });
          expect(result.buffer.toString()).toBe('server-authoritative-preview');
          expect(mocks.media.generateHdrRenditions.mock.lastCall?.[1][0]).toMatchObject({
            size: 256,
            dynamicRange: dynamicRange ?? 'sdr',
          });
        }
        expect(mocks.storage.rename).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('handleRender', () => {
    it('settles a legacy cancellation arriving during busy cleanup without requeueing', async () => {
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        originalFileName: 'image.CR2',
      });
      const revision = revisionStub({
        assetId: asset.id,
        recipe: nativeImport(),
        status: AssetDevelopRevisionStatus.Rendering,
        attempts: 1,
      });
      developRepository.get.mockResolvedValue({ ...revision, status: AssetDevelopRevisionStatus.Queued, attempts: 0 });
      developRepository.requestCancel.mockImplementation(() => {
        revision.cancelRequested = true;
        return Promise.resolve();
      });
      developRepository.deferAttempt.mockImplementation(() => Promise.resolve(!revision.cancelRequested));
      developRepository.cancelAttempt.mockImplementation((attempt) => {
        if (revision.cancelRequested && attempt.attempts === revision.attempts) {
          revision.status = AssetDevelopRevisionStatus.Cancelled;
          return Promise.resolve(true);
        }
        return Promise.resolve(false);
      });
      vi.mocked(renderDarktableHistory).mockRejectedValue(new NativeDevelopBusy());
      mocks.storage.unlink.mockImplementationOnce(async () => {
        developRepository.get.mockResolvedValue(revision);
        await sut.cancel(authStub.user1, asset.id, revision.id);
      });
      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Skipped);
      expect(revision.status).toBe(AssetDevelopRevisionStatus.Cancelled);
      expect(developRepository.cancelAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ id: revision.id, attempts: 1 }),
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
    it.each([true, false])(
      'requeues untracked native contention only if this attempt was returned (%s)',
      async (returned) => {
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
          ...getForGenerateThumbnail(asset),
          originalFileName: 'image.CR2',
        });
        const revision = revisionStub({
          assetId: asset.id,
          recipe: nativeImport(),
          status: AssetDevelopRevisionStatus.Queued,
        });
        developRepository.get.mockResolvedValue(revision);
        developRepository.deferAttempt.mockResolvedValue(returned);
        vi.mocked(renderDarktableHistory).mockRejectedValue(new NativeDevelopBusy());
        await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Skipped);
        if (returned)
          expect(mocks.job.queue).toHaveBeenCalledWith({
            name: JobName.AssetDevelopRender,
            data: { id: revision.id, delay: MEDIA_OPERATION_AUTO_RETRY_DELAY_MS },
          });
        else expect(mocks.job.queue).not.toHaveBeenCalled();
        expect(developRepository.update).not.toHaveBeenCalled();
      },
    );
    it('uses native 16-bit pixels for a neutral imported job and preview, keeping the original current', async () => {
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        originalFileName: 'image.CR2',
      });
      const revision = revisionStub({
        assetId: asset.id,
        recipe: nativeImport(),
        software: 'darktable',
        status: AssetDevelopRevisionStatus.Queued,
      });
      developRepository.get.mockResolvedValue(revision);
      vi.mocked(renderDarktableHistory).mockResolvedValue(Buffer.from('native-imported-png'));
      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);
      await expect(
        sut.preview(authStub.user1, asset.id, { recipe: revision.recipe, size: 256 }),
      ).resolves.toMatchObject({ buffer: Buffer.from('jpeg') });
      // the saved version at full resolution, the preview at preview size
      expect(vi.mocked(renderDarktableHistory).mock.calls.map((call) => call[3])).toEqual([undefined, 256]);
      expect(encodeNativeDevelopOutput).toHaveBeenCalledTimes(3);
      expect(
        vi.mocked(encodeNativeDevelopOutput).mock.calls.every((call) => call[0].toString() === 'native-imported-png'),
      ).toBe(true);
      expect(developRepository.beginAttempt).toHaveBeenCalledWith(
        revision.id,
        expect.stringContaining('native-history/1'),
        DEVELOP_RENDER_LEASE_MS / 1000,
      );
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
    });
    it('applies a later quick exposure to decoded native pixels in both preview and a saved job', async () => {
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        originalFileName: 'image.CR2',
      });
      const recipe = { ...nativeImport(), exposure: 1 };
      const revision = revisionStub({
        assetId: asset.id,
        recipe,
        software: 'darktable',
        status: AssetDevelopRevisionStatus.Queued,
      });
      developRepository.get.mockResolvedValue(revision);
      vi.mocked(renderDarktableHistory).mockResolvedValue(Buffer.from('native-baseline'));
      await sut.preview(authStub.user1, asset.id, { recipe, size: 256 });
      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);
      // the quick edit is applied to the engine's output afterwards, so even the preview needs the full frame
      expect(vi.mocked(renderDarktableHistory).mock.calls.map((call) => call[3])).toEqual([undefined, undefined]);
      expect(mocks.media.decodeImage).toHaveBeenCalledTimes(2);
      expect(mocks.media.decodeImage).toHaveBeenCalledWith(
        Buffer.from('native-baseline'),
        expect.objectContaining({ colorspace: 'srgb', ladder: 'pixels' }),
      );
      expect(encodeNativeDevelopOutput).not.toHaveBeenCalled();
      const pixels = mocks.media.encodeDevelopOutput.mock.calls[0][0];
      expect(pixels[0]).toBeGreaterThan(128);
    });
    it('draws a tone curve and color mix the same in the preview and the saved version', async () => {
      const source = [200, 40, 30, 40, 160, 60, 30, 30, 210, 120, 120, 120];
      mocks.media.decodeImage.mockImplementation(() =>
        Promise.resolve({ data: Buffer.from(source), info: { width: 4, height: 1, channels: 3 } } as never),
      );
      mocks.media.renderDevelopGeometry.mockImplementation((data, info) => Promise.resolve({ data, info } as never));
      const drawn = async (imported?: object) => {
        mocks.media.encodeDevelopOutput.mockClear();
        const recipe = { ...defaultDevelopRecipe(), ...(imported && { imported }) } as never;
        const revision = revisionStub({ assetId: asset.id, recipe, status: AssetDevelopRevisionStatus.Queued });
        developRepository.get.mockResolvedValue(revision);
        await sut.preview(authStub.user1, asset.id, { recipe, size: 256 });
        await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);
        const [preview, ...saved] = mocks.media.encodeDevelopOutput.mock.calls.map(([data]) => [...(data as Buffer)]);
        expect(saved.length).toBeGreaterThan(0);
        for (const pixels of saved) {
          expect(pixels).toEqual(preview);
        }
        return preview;
      };
      const curve = [
        { x: 0, y: 0 },
        { x: 0.5, y: 0.7 },
        { x: 1, y: 1 },
      ];
      const hsl = Array.from({ length: 8 }, (_, band) => ({ hue: 0, saturation: band === 5 ? -100 : 0, luminance: 0 }));
      const plain = await drawn();
      const curved = await drawn({ curve });
      const mixed = await drawn({ hsl });
      expect(plain).toEqual(source);
      expect(curved.at(-1)).toBeGreaterThan(source.at(-1)!);
      // only the blue pixel loses its color
      expect(mixed.slice(0, 6)).toEqual(source.slice(0, 6));
      expect(new Set(mixed.slice(6, 9)).size).toBe(1);
      expect(await drawn({ curve, hsl })).not.toEqual(curved);
    });
    it.each([
      { keyFrame: { timeMs: 1 } },
      {
        cleanup: [
          { id: 'clean', method: 'remove', enabled: true, region: { x: 0, y: 0, w: 1, h: 1 }, fill: 'a'.repeat(64) },
        ],
      },
      { masks: [{ id: 'subject', kind: 'subject', enabled: true, artifact: 'a'.repeat(64), adjustments: {} }] },
    ])('refuses incompatible source-bound native overlays before processing: %j', async (change) => {
      await expect(
        sut.preview(authStub.user1, asset.id, { recipe: { ...nativeImport(), ...change }, size: 256 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(renderDarktableHistory).not.toHaveBeenCalled();
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
    });
    it.each(['Lightroom', 'darktable', null])(
      'preserves the current version only for automatic %s imports',
      async (software) => {
        const revision = revisionStub({
          assetId: asset.id,
          status: AssetDevelopRevisionStatus.Queued,
          software,
          recipe: { ...defaultDevelopRecipe(), imported: { checksum: 'a'.repeat(64), lightroom: {} } },
        });
        developRepository.get.mockResolvedValue(revision);
        await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);
        if (software) expect(developRepository.setCurrent).not.toHaveBeenCalled();
        else expect(developRepository.setCurrent).toHaveBeenCalledWith(asset.id, revision.id);
      },
    );

    it('renders a style version while keeping the existing current version', async () => {
      const revision = revisionStub({
        assetId: asset.id,
        status: AssetDevelopRevisionStatus.Queued,
        styleBatchId: 'style-batch',
      });
      developRepository.get.mockResolvedValue(revision);
      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);
      expect(developRepository.update).toHaveBeenCalledWith(
        revision.id,
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Rendered }),
      );
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
    });

    it('records native provenance and derives master and preview from the same native pixels', async () => {
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        originalFileName: 'image.CR2',
      });
      const recipe = { version: 2, renderer: 'darktable/5.6.1', exposureEV: 1 };
      const revision = revisionStub({
        assetId: asset.id,
        recipe,
        recipeVersion: 2,
        status: AssetDevelopRevisionStatus.Queued,
      });
      developRepository.get.mockResolvedValue(revision);
      vi.mocked(renderDarktable).mockResolvedValue(Buffer.from('mock-native-png'));
      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);
      expect(developRepository.beginAttempt).toHaveBeenCalledWith(
        revision.id,
        DARKTABLE_RENDERER_VERSION,
        DEVELOP_RENDER_LEASE_MS / 1000,
      );
      const calls = vi.mocked(encodeNativeDevelopOutput).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][0]).toBe(calls[1][0]);
      expect(calls[0][1]).toMatchObject({ format: 'jpeg' });
      expect(calls[1][1]).toMatchObject({ format: 'jpeg' });
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
      expect(mocks.media.extract).not.toHaveBeenCalled();
    });

    it('aborts native work when cancellation arrives through the shared revision row', async () => {
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        originalFileName: 'image.CR2',
      });
      const revision = revisionStub({
        assetId: asset.id,
        recipe: { version: 2, renderer: 'darktable/5.6.1', exposureEV: 1 },
        status: AssetDevelopRevisionStatus.Queued,
      });
      developRepository.get.mockResolvedValue(revision);
      developRepository.isCancelRequested.mockResolvedValueOnce(false).mockResolvedValue(true);
      vi.mocked(renderDarktable).mockImplementation(
        (_input, _recipe, signal) =>
          new Promise((_resolve, reject) => {
            signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
          }),
      );
      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(developRepository.update).toHaveBeenCalledWith(
        revision.id,
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Cancelled }),
      );
    });
    it.each([null, 'original-motion'])(
      'renders the still atomically with motion link %s intact',
      async (livePhotoVideoId) => {
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(
          getForGenerateThumbnail({ ...asset, livePhotoVideoId }),
        );
        const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued, revision: 3 });
        developRepository.get.mockResolvedValue(revision);

        await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);

        // The original is only ever an input.
        expect(mocks.media.decodeImage).toHaveBeenCalledWith(asset.originalPath, expect.any(Object));
        const writtenPaths = mocks.media.encodeDevelopOutput.mock.calls.map((call) => call[3]);
        expect(writtenPaths).toHaveLength(2);
        for (const written of writtenPaths) {
          expect(written).toContain(`${asset.id}_develop_${revision.id}_`);
          expect(written).toMatch(/\.tmp$/);
          expect(written).not.toBe(asset.originalPath);
        }
        expect(mocks.storage.rename).toHaveBeenCalledTimes(2);
        const renames = mocks.storage.rename.mock.calls;
        expect(renames[0][1]).toMatch(/_master\.jpeg$/);
        expect(renames[1][1]).toMatch(/_preview\.jpeg$/);
        expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();

        expect(developRepository.update).toHaveBeenCalledWith(
          revision.id,
          expect.objectContaining({
            status: AssetDevelopRevisionStatus.Rendered,
            progress: 100,
            masterPath: renames[0][1],
            previewPath: renames[1][1],
            width: 4,
            height: 4,
          }),
        );
        expect(developRepository.setCurrent).toHaveBeenCalledWith(asset.id, revision.id);
        expect(mocks.asset.updateAll).not.toHaveBeenCalled();
      },
    );

    it('stops between stages when a cancel is requested and discards partial output', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);
      developRepository.isCancelRequested.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).toHaveBeenCalledTimes(5);
      expect(developRepository.update).toHaveBeenCalledWith(revision.id, {
        status: AssetDevelopRevisionStatus.Cancelled,
        progress: 0,
      });
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
    });

    it('retries a first failure once, after a delay, without publishing files or moving the working version', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);
      mocks.media.encodeDevelopOutput.mockRejectedValueOnce(new Error('libvips: out of memory'));

      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Failed);

      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(developRepository.update).toHaveBeenCalledWith(revision.id, {
        status: AssetDevelopRevisionStatus.Queued,
        progress: 0,
        error: 'libvips: out of memory',
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetDevelopRender,
        data: { id: revision.id, delay: MEDIA_OPERATION_AUTO_RETRY_DELAY_MS },
      });
    });

    it('records the failure of the automatic retry and waits for a person', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued, attempts: 1 });
      developRepository.get.mockResolvedValue(revision);
      mocks.media.encodeDevelopOutput.mockRejectedValueOnce(new Error('libvips: out of memory'));

      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Failed);

      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(developRepository.update).toHaveBeenCalledWith(revision.id, {
        status: AssetDevelopRevisionStatus.Failed,
        error: 'libvips: out of memory',
      });
    });

    it('leaves a render another worker is still running alone', async () => {
      developRepository.get.mockResolvedValue(
        revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Rendering, updatedAt: new Date() }),
      );
      await expect(sut.handleRender({ id: 'rev' })).resolves.toBe(JobStatus.Skipped);
      expect(developRepository.beginAttempt).not.toHaveBeenCalled();
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
    });

    it('claims a render with the lease, so the database refuses a second claim of a live one', async () => {
      developRepository.get.mockResolvedValue(
        revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued }),
      );
      await sut.handleRender({ id: 'rev' });
      expect(developRepository.beginAttempt).toHaveBeenCalledWith(
        'rev',
        expect.any(String),
        DEVELOP_RENDER_LEASE_MS / 1000,
      );
    });

    it('records the original and the master it produced for lineage', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);
      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);
      expect(developRepository.update).toHaveBeenCalledWith(
        revision.id,
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Rendered, sourceChecksum: originalSha }),
      );
    });

    const keyframeRevision = () =>
      revisionStub({
        assetId: asset.id,
        status: AssetDevelopRevisionStatus.Queued,
        recipe: { ...defaultDevelopRecipe(), keyFrame: { timeMs: 1000 } },
      });
    const motion = {
      id: 'motion-id',
      ownerId: asset.ownerId,
      originalPath: '/motion.mov',
      checksum: Buffer.alloc(20, 4),
      format: { duration: 2500 },
      videoStream: { index: 0 },
    };
    const prepareKeyframe = () => {
      mocks.asset.getById.mockImplementation((id) =>
        Promise.resolve({
          ...asset,
          id,
          livePhotoVideoId: id === asset.id ? motion.id : null,
          visibility: id === asset.id ? AssetVisibility.Timeline : AssetVisibility.Hidden,
        } as never),
      );
      mocks.assetJob.getForVideoConversion.mockResolvedValue(motion as never);
      mocks.crypto.hashFile.mockImplementation((file) =>
        Promise.resolve(file === motion.originalPath ? Buffer.alloc(32, 4) : originalSha),
      );
      developRepository.get.mockResolvedValue(keyframeRevision());
    };

    it.each(['save', 'render', 'inherited save'] as const)(
      'authorizes the linked clip before queueing %s',
      async (action) => {
        prepareKeyframe();
        const revision = keyframeRevision();
        developRepository.create.mockResolvedValue(revision);
        const request =
          action === 'render'
            ? sut.render(authStub.user1, asset.id, revision.id)
            : sut.save(authStub.user1, asset.id, {
                recipe: action === 'inherited save' ? { version: 1 } : revision.recipe,
                render: true,
                ...(action === 'inherited save' && { sourceRevisionId: revision.id }),
              });
        await expect(request).rejects.toBeInstanceOf(BadRequestException);
        expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
          authStub.user1.user.id,
          new Set([motion.id]),
          undefined,
        );
        expect(mocks.job.queue).not.toHaveBeenCalled();
      },
    );

    it('prepares the motion source checksum and defers its lineage publication to the queue claim', async () => {
      prepareKeyframe();
      const context: QueueExecution = {
        claim: { id: 'queue-job', token: 'queue-token' } as QueueExecution['claim'],
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        buffering: false,
        adoptions: [],
        followups: [],
      };
      await expect(queueExecution.run(context, () => sut.handleRender({ id: keyframeRevision().id }))).resolves.toBe(
        JobStatus.Success,
      );
      expect(mocks.crypto.hashFile).toHaveBeenCalledWith(motion.originalPath, 'sha256');
      expect(context.adoptions).toHaveLength(1);
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(developRepository.update).not.toHaveBeenCalledWith(
        keyframeRevision().id,
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Rendered }),
      );
    });

    it('fails direct motion rendering without a publication transaction and preserves the previous rendition', async () => {
      prepareKeyframe();
      const previous = { masterPath: '/previous/master.jpeg', previewPath: '/previous/preview.jpeg' };
      developRepository.get.mockResolvedValue({ ...keyframeRevision(), ...previous });
      await expect(sut.handleRender({ id: keyframeRevision().id })).resolves.toBe(JobStatus.Failed);
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(developRepository.update).not.toHaveBeenCalledWith(
        keyframeRevision().id,
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Rendered }),
      );
      const prepared = mocks.storage.rename.mock.calls.map(([, output]) => output);
      expect(prepared).toHaveLength(2);
      for (const output of prepared) expect(mocks.storage.unlink).toHaveBeenCalledWith(output);
      for (const output of Object.values(previous)) expect(mocks.storage.unlink).not.toHaveBeenCalledWith(output);
    });

    it.each(['unlink', 'lock'] as const)(
      'fails direct publication if %s happens after the final clip snapshot',
      async (change) => {
        prepareKeyframe();
        let reads = 0;
        mocks.assetJob.getForVideoConversion.mockImplementation(() => {
          if (++reads === 2)
            mocks.asset.getById.mockImplementation((id) =>
              Promise.resolve({
                ...asset,
                id,
                livePhotoVideoId: change === 'unlink' ? null : motion.id,
                isLocked: change === 'lock' && id === motion.id,
              } as never),
            );
          return Promise.resolve(motion as never);
        });
        await expect(sut.handleRender({ id: keyframeRevision().id })).resolves.toBe(JobStatus.Failed);
        expect(reads).toBe(2);
        expect(developRepository.setCurrent).not.toHaveBeenCalled();
        expect(developRepository.update).not.toHaveBeenCalledWith(
          keyframeRevision().id,
          expect.objectContaining({ status: AssetDevelopRevisionStatus.Rendered }),
        );
        for (const [, output] of mocks.storage.rename.mock.calls)
          expect(mocks.storage.unlink).toHaveBeenCalledWith(output);
      },
    );

    it.each(['checksum', 'unlink', 'replace', 'lock'])(
      'refuses a keyframe when its motion source changes before publication: %s',
      async (change) => {
        prepareKeyframe();
        mocks.storage.rename.mockImplementation(() => {
          if (change === 'checksum')
            mocks.assetJob.getForVideoConversion.mockResolvedValue({
              ...motion,
              checksum: Buffer.alloc(20, 5),
            } as never);
          else
            mocks.asset.getById.mockImplementation((id) =>
              Promise.resolve({
                ...asset,
                id,
                livePhotoVideoId:
                  id === asset.id
                    ? change === 'unlink'
                      ? null
                      : change === 'replace'
                        ? 'new-motion'
                        : motion.id
                    : null,
                isLocked: change === 'lock' && id === motion.id,
              } as never),
            );
          return Promise.resolve();
        });
        await expect(sut.handleRender({ id: keyframeRevision().id })).resolves.toBe(JobStatus.Failed);
        expect(developRepository.setCurrent).not.toHaveBeenCalled();
        expect(developRepository.update).not.toHaveBeenCalledWith(
          keyframeRevision().id,
          expect.objectContaining({ status: AssetDevelopRevisionStatus.Rendered }),
        );
        expect(mocks.storage.unlink).toHaveBeenCalled();
      },
    );

    it('renders selective masks into the edited master', async () => {
      const plain = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(plain);
      await sut.handleRender({ id: plain.id });
      const withoutMask = Buffer.from(mocks.media.encodeDevelopOutput.mock.calls[0][0] as Buffer);

      mocks.media.encodeDevelopOutput.mockClear();
      mocks.media.decodeImage.mockResolvedValue({
        data: Buffer.alloc(4 * 4 * 3, 128),
        info: { width: 4, height: 4, channels: 3 },
      } as never);
      const masked = revisionStub({
        assetId: asset.id,
        status: AssetDevelopRevisionStatus.Queued,
        recipe: {
          ...defaultDevelopRecipe(),
          masks: [
            {
              id: 'sky',
              name: null,
              kind: AssetDevelopMaskKind.Linear,
              enabled: true,
              invert: false,
              x: 0.5,
              y: 0,
              radiusX: 0.25,
              radiusY: 0.25,
              endX: 0.5,
              endY: 0.5,
              feather: 50,
              amount: 100,
              adjustments: { ...noAdjustments, exposure: -1 },
            },
          ],
        },
      });
      developRepository.get.mockResolvedValue(masked);
      await sut.handleRender({ id: masked.id });
      const withMask = mocks.media.encodeDevelopOutput.mock.calls[0][0] as Buffer;
      // The top row darkens; the bottom half, past the end of the gradient, does not.
      expect(withMask[0]).toBeLessThan(withoutMask[0]);
      expect(withMask.at(-1)).toBe(withoutMask.at(-1));
    });

    it('never re-renders an already rendered revision', async () => {
      developRepository.get.mockResolvedValue(
        revisionStub({
          assetId: asset.id,
          status: AssetDevelopRevisionStatus.Rendered,
          masterPath: '/m',
          previewPath: '/p',
        }),
      );
      await expect(sut.handleRender({ id: 'rev' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
    });

    it('skips a revision that was cancelled before the worker picked it up', async () => {
      developRepository.get.mockResolvedValue(revisionStub({ assetId: asset.id, cancelRequested: true }));
      await expect(sut.handleRender({ id: 'rev' })).resolves.toBe(JobStatus.Skipped);
      expect(developRepository.update).toHaveBeenCalledWith('rev', {
        status: AssetDevelopRevisionStatus.Cancelled,
        progress: 0,
      });
    });
  });

  describe('onAssetDelete', () => {
    /** The repository releases the files and queues their deletion inside its transaction, as it does. */
    const releasing = (files: string[]) =>
      developRepository.releaseRemovedAssetRevisions.mockImplementation(
        async (queue: (files: string[]) => Promise<void>) => {
          if (files.length > 0) {
            await queue(files);
          }
          return files;
        },
      );

    it('removes the revisions and queues their rendered files for deletion', async () => {
      releasing(['/m1', '/p1']);
      await sut.onAssetDelete({ assetId: asset.id, userId: asset.ownerId });
      expect(developRepository.releaseRemovedAssetRevisions).toHaveBeenCalledWith(expect.any(Function), asset.id);
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.FileDelete, data: { files: ['/m1', '/p1'] } });
    });

    it('queues nothing when the revisions are left for later, as during a handoff (FL-179)', async () => {
      releasing([]);
      await sut.onAssetDelete({ assetId: asset.id, userId: asset.ownerId });
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('fails, keeping the revisions for the nightly sweep, when the cleanup cannot be queued (FL-179)', async () => {
      releasing(['/m1']);
      mocks.job.queue.mockRejectedValue(new Error('queue database unavailable'));
      await expect(sut.onAssetDelete({ assetId: asset.id, userId: asset.ownerId })).rejects.toThrow(
        'queue database unavailable',
      );
    });
  });

  describe('onNightlyDatabaseCleanup (FL-179)', () => {
    it('releases the revisions of removed assets left earlier', async () => {
      developRepository.releaseRemovedAssetRevisions.mockImplementation(
        async (queue: (files: string[]) => Promise<void>) => {
          await queue(['/m2']);
          return ['/m2'];
        },
      );
      await sut.onNightlyDatabaseCleanup();
      expect(developRepository.releaseRemovedAssetRevisions).toHaveBeenCalledWith(expect.any(Function));
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.FileDelete, data: { files: ['/m2'] } });
    });

    it('defers a failure to the next night', async () => {
      developRepository.releaseRemovedAssetRevisions.mockRejectedValue(new Error('database unavailable'));
      await expect(sut.onNightlyDatabaseCleanup()).resolves.toBeUndefined();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });
  describe('onBootstrap', () => {
    it('requeues queued renders and renders whose lease lapsed, never a live one', async () => {
      const stale = new Date(Date.now() - DEVELOP_RENDER_LEASE_MS - 1000);
      developRepository.listUnfinished.mockResolvedValue([
        { id: 'queued', status: AssetDevelopRevisionStatus.Queued, updatedAt: new Date() },
        { id: 'lost', status: AssetDevelopRevisionStatus.Rendering, updatedAt: stale },
        { id: 'live', status: AssetDevelopRevisionStatus.Rendering, updatedAt: new Date() },
      ]);
      await sut.onBootstrap();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetDevelopRender, data: { id: 'queued' } },
        { name: JobName.AssetDevelopRender, data: { id: 'lost' } },
      ]);
    });
  });

  describe('onBootstrap with Activity jobs (FL-43)', () => {
    it('leaves a render its Activity job will recover to that job', async () => {
      developRepository.listUnfinished.mockResolvedValue([
        { id: 'tracked', status: AssetDevelopRevisionStatus.Queued, updatedAt: new Date() },
        { id: 'untracked', status: AssetDevelopRevisionStatus.Queued, updatedAt: new Date() },
      ]);
      mocks.media.getImageMetadata.mockResolvedValue({ width: 4, height: 4, isTransparent: false });
      vi.mocked(encodeNativeDevelopOutput).mockReset().mockResolvedValue(Buffer.from('jpeg'));
      mocks.mediaOperation.getTrackedRevisionIds.mockResolvedValue(new Set(['tracked']));

      await sut.onBootstrap();

      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.AssetDevelopRender, data: { id: 'untracked' } },
      ]);
    });
  });

  describe('as a job in Activity (FL-43)', () => {
    const claimed = {
      operation: { id: 'op-1', ownerId: authStub.user1.user.id, assetId: asset.id },
      claimToken: 'token-1',
    };

    beforeEach(() => {
      mocks.mediaOperation.create.mockResolvedValue({ id: 'op-1' } as never);
      mocks.mediaOperation.beginJobQueueRun.mockResolvedValue(claimed as never);
      mocks.mediaOperation.reportProgress.mockResolvedValue(true);
      mocks.mediaOperation.beginValidation.mockResolvedValue(true);
      mocks.mediaOperation.complete.mockResolvedValue(true);
      mocks.mediaOperation.heartbeat.mockResolvedValue(true);
      mocks.mediaOperation.getForWorker.mockResolvedValue({ cancelRequestedAt: null, claimToken: 'token-1' } as never);
    });
    it.each([true, false])(
      'acknowledges only its own Activity cancellation when native release is refused (%s)',
      async (owned) => {
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
          ...getForGenerateThumbnail(asset),
          originalFileName: 'image.CR2',
        });
        const revision = revisionStub({
          assetId: asset.id,
          recipe: nativeImport(),
          status: AssetDevelopRevisionStatus.Queued,
        });
        developRepository.get.mockResolvedValue(revision);
        vi.mocked(renderDarktableHistory).mockRejectedValue(new NativeDevelopBusy());
        mocks.mediaOperation.requeue.mockResolvedValue(false);
        mocks.storage.unlink.mockImplementationOnce(() => {
          mocks.mediaOperation.getForWorker.mockResolvedValue({
            cancelRequestedAt: new Date(),
            claimToken: owned ? 'token-1' : 'replacement-token',
          } as never);
          return Promise.resolve();
        });
        await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);
        expect(developRepository.cancelAttempt).toHaveBeenCalledWith(
          expect.objectContaining({ id: revision.id, attempts: 1 }),
        );
        if (owned)
          expect(developRepository.cancelAttempt).toHaveBeenCalledWith(
            expect.objectContaining({ id: revision.id, attempts: 1 }),
            true,
          );
        else expect(developRepository.cancelAttempt).toHaveBeenCalledTimes(1);
        if (owned)
          expect(mocks.mediaOperation.acknowledgeCancel).toHaveBeenCalledWith('op-1', 'token-1', { released: true });
        else expect(mocks.mediaOperation.acknowledgeCancel).not.toHaveBeenCalled();
        expect(developRepository.update).not.toHaveBeenCalled();
        expect(developRepository.deferAttempt).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
      },
    );
    it('returns native v2 admission contention after progress without using its failure retry', async () => {
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        originalFileName: 'image.CR2',
      });
      const revision = revisionStub({
        assetId: asset.id,
        recipe: { version: 2, renderer: 'darktable/5.6.1', exposureEV: 1 },
        status: AssetDevelopRevisionStatus.Queued,
      });
      developRepository.get.mockResolvedValue(revision);
      vi.mocked(renderDarktable).mockRejectedValue(new NativeDevelopBusy());
      mocks.mediaOperation.requeue.mockResolvedValue(true);
      await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);
      expect(developRepository.update).toHaveBeenCalledWith(revision.id, { progress: 10 });
      expect(developRepository.deferAttempt).toHaveBeenCalledWith(expect.objectContaining({ attempts: 1 }));
      expect(mocks.mediaOperation.fail).not.toHaveBeenCalled();
    });

    it('defers a native import contending with another render without consuming its retry or publishing', async () => {
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        originalFileName: 'image.CR2',
      });
      const revision = revisionStub({
        assetId: asset.id,
        recipe: nativeImport(),
        software: 'darktable',
        status: AssetDevelopRevisionStatus.Queued,
        attempts: 1,
      });
      developRepository.get.mockResolvedValue(revision);
      vi.mocked(renderDarktableHistory).mockRejectedValue(new NativeDevelopBusy());
      mocks.mediaOperation.requeue.mockResolvedValue(true);
      await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.mediaOperation.requeue).toHaveBeenCalledWith(
        'op-1',
        'token-1',
        expect.objectContaining({ returnAttempt: true }),
      );
      expect(mocks.mediaOperation.fail).not.toHaveBeenCalled();
      expect(developRepository.deferAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ id: revision.id, attempts: 2 }),
      );
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(mocks.storage.rename).not.toHaveBeenCalled();
    });

    it('records a queued render as a photo version job for the photo, and queues it with the job', async () => {
      const created = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Saved });
      developRepository.create.mockResolvedValue(created);

      await sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: true });

      expect(mocks.mediaOperation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: created.ownerId,
          kind: 'quick_edit',
          destination: 'local',
          label: asset.originalFileName,
          assetId: asset.id,
          revisionId: created.id,
          settings: { edit: 'photo_version' },
          claimedBy: 'job-queue',
          snapshot: expect.objectContaining({
            executor: 'job_queue',
            job: { name: JobName.AssetDevelopRender, data: { id: created.id } },
          }),
        }),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetDevelopRender,
        data: { id: created.id, operationId: 'op-1' },
      });
    });

    it('refuses untracked rendering when the durable job row cannot be written', async () => {
      const created = revisionStub({ assetId: asset.id });
      developRepository.create.mockResolvedValue(created);
      mocks.mediaOperation.create.mockRejectedValue(new Error('database busy'));

      await expect(
        sut.save(authStub.user1, asset.id, { recipe: defaultDevelopRecipe(), render: true }),
      ).rejects.toThrow('database busy');
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('does not adopt staged render paths when the operation is cancelled before final validation', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);
      mocks.mediaOperation.beginValidation.mockResolvedValue(false);
      mocks.mediaOperation.getForWorker.mockResolvedValue({
        cancelRequestedAt: new Date(),
        claimToken: 'token-1',
      } as never);
      mocks.mediaOperation.acknowledgeCancel.mockResolvedValue(true);
      const context: QueueExecution = {
        claim: { id: 'queue-job', token: 'queue-token' } as QueueExecution['claim'],
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        buffering: false,
        adoptions: [],
        followups: [],
      };
      await expect(
        queueExecution.run(context, () => sut.handleRender({ id: revision.id, operationId: 'op-1' })),
      ).resolves.toBe(JobStatus.Skipped);
      expect(mocks.storage.rename).toHaveBeenCalledTimes(2);
      expect(context.adoptions).toEqual([]);
      expect(developRepository.update).not.toHaveBeenCalledWith(
        revision.id,
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Rendered }),
      );
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(mocks.mediaOperation.complete).not.toHaveBeenCalled();
    });

    it('reports each stage, validates, makes the version current and completes with the photo', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);

      await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Success);

      expect(mocks.mediaOperation.beginJobQueueRun).toHaveBeenCalledWith('op-1', expect.any(Number));
      const reported = mocks.mediaOperation.reportProgress.mock.calls.map((call) => call[2].progress);
      expect(reported).toEqual([0, 25, 60, 85, 95]);
      expect(mocks.mediaOperation.beginValidation.mock.invocationCallOrder[0]).toBeLessThan(
        developRepository.setCurrent.mock.invocationCallOrder[0],
      );
      expect(mocks.mediaOperation.complete).toHaveBeenCalledWith('op-1', 'token-1', { resultAssetId: asset.id });
    });

    it('stops at the next stage when the job is cancelled in Activity, leaving the working version', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);
      // the cancel lands after the first stage: progress writes are refused from then on
      mocks.mediaOperation.reportProgress.mockResolvedValueOnce(true).mockResolvedValue(false);
      mocks.mediaOperation.getForWorker.mockResolvedValue({
        cancelRequestedAt: new Date(),
        claimToken: 'token-1',
      } as never);
      mocks.mediaOperation.acknowledgeCancel.mockResolvedValue(true);

      await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(developRepository.update).toHaveBeenCalledWith(revision.id, {
        status: AssetDevelopRevisionStatus.Cancelled,
        progress: 0,
      });
      expect(mocks.mediaOperation.acknowledgeCancel).toHaveBeenCalledWith('op-1', 'token-1', { released: true });
      expect(mocks.mediaOperation.complete).not.toHaveBeenCalled();
    });

    it('never starts a render whose job was cancelled while it waited, and marks the version cancelled', async () => {
      mocks.mediaOperation.beginJobQueueRun.mockResolvedValue(undefined);
      mocks.mediaOperation.getForWorker.mockResolvedValue({ cancelRequestedAt: new Date(), claimToken: null } as never);

      await expect(sut.handleRender({ id: 'rev', operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);

      expect(developRepository.cancelUnlessQueuedAgain).toHaveBeenCalledWith('rev', 'op-1');
      expect(developRepository.beginAttempt).not.toHaveBeenCalled();
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
    });

    it('does nothing for a second delivery of a job another run already holds', async () => {
      mocks.mediaOperation.beginJobQueueRun.mockResolvedValue(undefined);
      mocks.mediaOperation.getForWorker.mockResolvedValue({ cancelRequestedAt: null, claimToken: 'other' } as never);

      await expect(sut.handleRender({ id: 'rev', operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);

      expect(developRepository.get).not.toHaveBeenCalled();
      expect(developRepository.update).not.toHaveBeenCalled();
    });

    it('keeps the previous working version when the claim is lost before publishing', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);
      mocks.mediaOperation.beginValidation.mockResolvedValue(false);
      mocks.mediaOperation.getForWorker.mockResolvedValue({
        cancelRequestedAt: null,
        claimToken: 'recovered',
      } as never);

      await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);

      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(mocks.mediaOperation.complete).not.toHaveBeenCalled();
      expect(mocks.mediaOperation.fail).not.toHaveBeenCalled();
    });

    it('lets the job decide the automatic retry: the version waits queued and nothing requeues itself', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);
      mocks.media.encodeDevelopOutput.mockRejectedValueOnce(new Error('libvips: out of memory'));
      mocks.mediaOperation.fail.mockResolvedValue('retrying');

      await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Failed);

      expect(mocks.mediaOperation.fail).toHaveBeenCalledWith(
        'op-1',
        'token-1',
        { error: 'libvips: out of memory', errorCode: 'edit_render_failed' },
        { retry: true },
      );
      expect(developRepository.update).toHaveBeenCalledWith(revision.id, {
        status: AssetDevelopRevisionStatus.Queued,
        progress: 0,
        error: 'libvips: out of memory',
      });
      // the sweep dispatches the retry with its row; a second job here would run it twice
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
    });

    it('leaves the replacement version alone when failure settlement loses its claim', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);
      mocks.media.encodeDevelopOutput.mockRejectedValueOnce(new Error('libvips: out of memory'));
      mocks.mediaOperation.fail.mockResolvedValue(false);

      await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.mediaOperation.fail).toHaveBeenCalled();
      expect(developRepository.update).not.toHaveBeenCalledWith(
        revision.id,
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Failed }),
      );
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
    });

    it('retains the imported master when permanent failure settlement loses its claim', async () => {
      const revision = revisionStub({
        assetId: asset.id,
        kind: AssetDevelopRevisionKind.External,
        status: AssetDevelopRevisionStatus.Queued,
        masterPath: '/thumbs/imported-master.tif',
        sourceChecksum: Buffer.alloc(32, 3),
        renditionChecksum: renditionSha,
      });
      developRepository.get.mockResolvedValue(revision);
      mocks.mediaOperation.fail.mockResolvedValue(false);

      await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.mediaOperation.fail).toHaveBeenCalledWith(
        'op-1',
        'token-1',
        expect.objectContaining({ errorCode: 'source_changed' }),
        { retry: false },
      );
      expect(developRepository.update).not.toHaveBeenCalledWith(revision.id, { masterPath: null });
      expect(developRepository.update).not.toHaveBeenCalledWith(
        revision.id,
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Failed }),
      );
      expect(mocks.storage.unlink).not.toHaveBeenCalledWith(revision.masterPath);
    });

    it.each(['EIO', 'EACCES'])('never gives up an imported master it could not read (%s)', async (code) => {
      const revision = revisionStub({
        assetId: asset.id,
        kind: AssetDevelopRevisionKind.External,
        status: AssetDevelopRevisionStatus.Queued,
        masterPath: '/thumbs/imported-master.tif',
        sourceChecksum: originalSha,
        renditionChecksum: renditionSha,
        attempts: 5,
      });
      developRepository.get.mockResolvedValue(revision);
      mocks.crypto.hashFile.mockImplementation((file: string | Buffer) =>
        file === revision.masterPath
          ? Promise.reject(Object.assign(new Error(`${code}: read`), { code }))
          : Promise.resolve(originalSha),
      );

      await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Failed);

      expect(developRepository.update).toHaveBeenCalledWith(
        revision.id,
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Failed }),
      );
      expect(developRepository.update).not.toHaveBeenCalledWith(revision.id, { masterPath: null });
      expect(mocks.storage.unlink).not.toHaveBeenCalledWith(revision.masterPath);
    });

    it('renders an imported master that is sealed with its Locked photo', async () => {
      const locked = await lockedFixture(authStub.user1.user.id);
      locked.loadKey();
      try {
        const bytes = Buffer.alloc(4096, 7);
        const master = await locked.seal('imported_import_.tif', bytes, 'image/tiff');
        const revision = revisionStub({
          assetId: asset.id,
          kind: AssetDevelopRevisionKind.External,
          status: AssetDevelopRevisionStatus.Queued,
          masterPath: master,
          sourceChecksum: originalSha,
          renditionChecksum: createHash('sha256').update(bytes).digest(),
        });
        developRepository.get.mockResolvedValue(revision);
        mocks.media.getOrientedSize.mockResolvedValue({ width: 4, height: 4 });

        await expect(sut.handleRender({ id: revision.id })).resolves.toBe(JobStatus.Success);

        expect(mocks.media.decodeImage.mock.calls[0][0]).not.toBe(master);
        expect(mocks.media.getOrientedSize.mock.calls[0][0]).not.toBe(master);
        expect(mocks.storage.unlink).not.toHaveBeenCalledWith(master);
      } finally {
        await locked.cleanup();
      }
    });

    it('leaves a version alone that was queued again after the job that names it was cancelled', async () => {
      mocks.mediaOperation.beginJobQueueRun.mockResolvedValue(undefined);
      mocks.mediaOperation.getForWorker.mockResolvedValue({ cancelRequestedAt: new Date(), claimToken: null } as never);
      developRepository.cancelUnlessQueuedAgain.mockResolvedValue(false);

      await expect(sut.handleRender({ id: 'version', operationId: 'op-old' })).resolves.toBe(JobStatus.Skipped);

      expect(developRepository.cancelUnlessQueuedAgain).toHaveBeenCalledWith('version', 'op-old');
      expect(developRepository.update).not.toHaveBeenCalled();
      expect(developRepository.clearCancelledGenerativeMaster).not.toHaveBeenCalled();
    });

    it('renders a version again whose worker died, and only then', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Rendering });
      developRepository.get.mockResolvedValue(revision);

      await sut.render(authStub.user1, asset.id, revision.id);
      expect(mocks.mediaOperation.create).not.toHaveBeenCalled();

      developRepository.failAbandonedRenders.mockResolvedValue([
        { id: revision.id, status: AssetDevelopRevisionStatus.Failed },
      ]);
      await sut.render(authStub.user1, asset.id, revision.id);
      expect(developRepository.failAbandonedRenders).toHaveBeenCalledWith(revision.id);
      expect(mocks.mediaOperation.create).toHaveBeenCalledTimes(1);
    });

    it('reports the failure once the job has used its automatic retry', async () => {
      const revision = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Queued });
      developRepository.get.mockResolvedValue(revision);
      mocks.media.encodeDevelopOutput.mockRejectedValueOnce(new Error('libvips: out of memory'));
      mocks.mediaOperation.fail.mockResolvedValue('failed');

      await expect(sut.handleRender({ id: revision.id, operationId: 'op-1' })).resolves.toBe(JobStatus.Failed);

      expect(developRepository.update).toHaveBeenCalledWith(revision.id, {
        status: AssetDevelopRevisionStatus.Failed,
        error: 'libvips: out of memory',
      });
    });

    it('hands the job back to wait while another render still holds the version', async () => {
      developRepository.get.mockResolvedValue(
        revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Rendering, updatedAt: new Date() }),
      );
      mocks.mediaOperation.requeue.mockResolvedValue(true);

      await expect(sut.handleRender({ id: 'rev', operationId: 'op-1' })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.mediaOperation.requeue).toHaveBeenCalledWith('op-1', 'token-1', {
        delayMs: DEVELOP_RENDER_LEASE_MS,
        returnAttempt: true,
      });
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
    });

    it('cancels the version’s Activity job when the editor cancels it', async () => {
      const rendering = revisionStub({ assetId: asset.id, status: AssetDevelopRevisionStatus.Rendering });
      developRepository.get.mockResolvedValue(rendering);
      mocks.mediaOperation.listActiveEditsOfRevision.mockResolvedValue([{ id: 'op-1', status: 'rendering' }] as never);

      await sut.cancel(authStub.user1, asset.id, rendering.id);

      expect(mocks.mediaOperation.listActiveEditsOfRevision).toHaveBeenCalledWith(rendering.ownerId, rendering.id);
      expect(mocks.mediaOperation.requestCancel).toHaveBeenCalledWith('op-1', rendering.ownerId);
    });
  });

  describe('external development round trip', () => {
    const staged = { path: '/data/exports/user/develop-imports/abc.partial', originalname: 'IMG_0001.tif', size: 1024 };
    const exportRow = (overrides: Partial<DevelopExport> = {}): DevelopExport => ({
      id: '0d9f8b4e-2f7c-4a51-9d1e-6c1e4a2b3c4d',
      assetId: asset.id,
      ownerId: asset.ownerId,
      sourceChecksum: originalSha,
      fileName: asset.originalFileName,
      createdAt: new Date('2026-09-23T09:00:00Z') as never,
      ...overrides,
    });

    beforeEach(() => {
      mocks.media.getImageMetadata.mockResolvedValue({ width: 64, height: 48, isTransparent: false });
      developRepository.create.mockImplementation((input: Partial<AssetDevelopRevision>) =>
        Promise.resolve(revisionStub({ ...input, id: 'imported', revision: 2 })),
      );
    });

    it('records an export with the SHA-256 of the original', async () => {
      photoTools.createExport.mockImplementation((input: Partial<DevelopExport>) => Promise.resolve(exportRow(input)));
      const result = await sut.createExport(authStub.user1, asset.id);
      expect(photoTools.createExport).toHaveBeenCalledWith({
        assetId: asset.id,
        ownerId: asset.ownerId,
        sourceChecksum: originalSha,
        fileName: asset.originalFileName,
      });
      expect(result).toMatchObject({ sourceChecksum: originalSha.toString('hex'), isCurrentOriginal: true });
    });

    it('uses the stored checksum when the original already has a SHA-256', async () => {
      mocks.asset.getById.mockResolvedValue({
        ...asset,
        checksum: originalSha,
        checksumAlgorithm: ChecksumAlgorithm.sha256File,
      } as never);
      photoTools.createExport.mockImplementation((input: Partial<DevelopExport>) => Promise.resolve(exportRow(input)));
      await sut.createExport(authStub.user1, asset.id);
      expect(mocks.crypto.hashFile).not.toHaveBeenCalledWith(asset.originalPath, 'sha256');
    });

    it('keeps a developed file that answers its export as a new version and queues its preview', async () => {
      photoTools.getExport.mockResolvedValue(exportRow());

      const result = await sut.importRendition(
        authStub.user1,
        asset.id,
        { exportId: exportRow().id, renditionChecksum: renditionSha.toString('hex'), software: 'darktable 5' },
        staged,
      );

      const kept = mocks.storage.rename.mock.calls[0][1] as string;
      expect(mocks.storage.rename).toHaveBeenCalledWith(staged.path, kept);
      expect(kept).toMatch(new RegExp(String.raw`${asset.id}_develop_import_.+\.tif$`));
      expect(developRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: AssetDevelopRevisionKind.External,
          sourceChecksum: originalSha,
          renditionChecksum: renditionSha,
          exportId: exportRow().id,
          fileName: 'IMG_0001.tif',
          software: 'darktable 5',
          masterPath: kept,
        }),
      );
      // A render of the preview only; no library, thumbnail or machine-learning job is started.
      expect(mocks.job.queue).toHaveBeenCalledTimes(1);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetDevelopRender,
        data: { id: 'imported', operationId: 'op-1' },
      });
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(result.status).toBe(AssetDevelopRevisionStatus.Queued);
    });

    it('refuses a file developed from a different original and keeps nothing', async () => {
      photoTools.getExport.mockResolvedValue(exportRow({ sourceChecksum: Buffer.alloc(32, 1) }));
      await expect(
        sut.importRendition(authStub.user1, asset.id, { exportId: exportRow().id }, staged),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        sut.importRendition(authStub.user1, asset.id, { sourceChecksum: 'ab'.repeat(32) }, staged),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(developRepository.create).not.toHaveBeenCalled();
      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(staged.path);
    });

    it("refuses an export made from another photo, including someone else's", async () => {
      photoTools.getExport.mockResolvedValue(exportRow({ assetId: 'another-asset' }));
      await expect(
        sut.importRendition(authStub.user1, asset.id, { exportId: exportRow().id }, staged),
      ).rejects.toBeInstanceOf(BadRequestException);
      photoTools.getExport.mockResolvedValue(undefined);
      await expect(sut.importRendition(authStub.user1, asset.id, { exportId: exportRow().id }, staged)).rejects.toThrow(
        'That export was not made from this photo',
      );
      expect(developRepository.create).not.toHaveBeenCalled();
    });

    it('refuses an interrupted transfer whose bytes do not match what the client sent', async () => {
      photoTools.getExport.mockResolvedValue(exportRow());
      await expect(
        sut.importRendition(
          authStub.user1,
          asset.id,
          { exportId: exportRow().id, renditionChecksum: 'cd'.repeat(32) },
          staged,
        ),
      ).rejects.toThrow('did not arrive intact');
      expect(developRepository.create).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(staged.path);
    });

    it('refuses a file that is named like an image but is not one, before keeping it', async () => {
      photoTools.getExport.mockResolvedValue(exportRow());
      mocks.media.getImageMetadata.mockRejectedValue(new Error('Input file contains unsupported image format'));
      await expect(sut.importRendition(authStub.user1, asset.id, { exportId: exportRow().id }, staged)).rejects.toThrow(
        'not a readable image',
      );
      expect(mocks.storage.rename).not.toHaveBeenCalled();
      expect(developRepository.create).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(staged.path);
    });

    it('refuses a RAW, an unsupported format and an empty file', async () => {
      photoTools.getExport.mockResolvedValue(exportRow());
      for (const file of [
        { ...staged, originalname: 'IMG_0001.CR3' },
        { ...staged, originalname: 'notes.txt' },
        { ...staged, size: 0 },
      ]) {
        await expect(
          sut.importRendition(authStub.user1, asset.id, { exportId: exportRow().id }, file),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(developRepository.create).not.toHaveBeenCalled();
    });

    it('refuses a hidden parent: Locked without an unlocked session, trashed, or kept out of view', async () => {
      photoTools.getExport.mockResolvedValue(exportRow());
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(
        sut.importRendition(authStub.user1, asset.id, { exportId: exportRow().id }, staged),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.createExport(authStub.user1, asset.id)).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.listExports(authStub.user1, asset.id)).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
        authStub.user1.user.id,
        new Set([asset.id]),
        undefined,
      );

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getById.mockResolvedValue({ ...asset, deletedAt: new Date() } as never);
      await expect(sut.importRendition(authStub.user1, asset.id, { exportId: exportRow().id }, staged)).rejects.toThrow(
        'Restore the photo from the trash',
      );
      mocks.asset.getById.mockResolvedValue({ ...asset, visibility: AssetVisibility.Hidden } as never);
      await expect(
        sut.importRendition(authStub.user1, asset.id, { exportId: exportRow().id }, staged),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(developRepository.create).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).toHaveBeenCalledWith(staged.path);
    });

    it('makes an imported version current only once its preview has rendered', async () => {
      const imported = revisionStub({
        id: 'imported',
        assetId: asset.id,
        kind: AssetDevelopRevisionKind.External,
        status: AssetDevelopRevisionStatus.Queued,
        masterPath: `/thumbs/${asset.id}_develop_import_x.tif`,
        sourceChecksum: originalSha,
        renditionChecksum: renditionSha,
      });
      developRepository.get.mockResolvedValue(imported);
      mocks.media.getOrientedSize.mockResolvedValue({ width: 6000, height: 4000 });

      await expect(sut.handleRender({ id: 'imported' })).resolves.toBe(JobStatus.Success);

      expect(mocks.media.decodeImage).toHaveBeenCalledWith(imported.masterPath, expect.any(Object));
      expect(mocks.media.encodeDevelopOutput).toHaveBeenCalledTimes(1);
      expect(mocks.storage.rename).toHaveBeenCalledTimes(1);
      expect(developRepository.update).toHaveBeenCalledWith(
        'imported',
        expect.objectContaining({ status: AssetDevelopRevisionStatus.Rendered, width: 6000, height: 4000 }),
      );
      expect(developRepository.setCurrent).toHaveBeenCalledWith(asset.id, 'imported');
    });

    it('fails an imported version whose original changed, without a retry or a new working version', async () => {
      developRepository.get.mockResolvedValue(
        revisionStub({
          id: 'imported',
          assetId: asset.id,
          kind: AssetDevelopRevisionKind.External,
          status: AssetDevelopRevisionStatus.Queued,
          masterPath: `/thumbs/${asset.id}_develop_import_x.tif`,
          sourceChecksum: Buffer.alloc(32, 3),
          renditionChecksum: renditionSha,
        }),
      );

      await expect(sut.handleRender({ id: 'imported' })).resolves.toBe(JobStatus.Failed);

      expect(mocks.media.encodeDevelopOutput).not.toHaveBeenCalled();
      expect(developRepository.setCurrent).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(developRepository.update).toHaveBeenCalledWith('imported', {
        status: AssetDevelopRevisionStatus.Failed,
        error: 'The original changed after this file was brought back',
      });
      // The file can never become a version, so it is not kept.
      expect(developRepository.update).toHaveBeenCalledWith('imported', { masterPath: null });
      expect(mocks.storage.unlink).toHaveBeenCalledWith(`/thumbs/${asset.id}_develop_import_x.tif`);
    });
  });
  describe('generative edits (FL-871)', () => {
    const editStub = (overrides: Partial<AssetGenerativeEdit> = {}): AssetGenerativeEdit => ({
      id: '5b0f7c1e-3d2a-4c8b-9e1f-2a3b4c5d6e7f',
      assetId: asset.id,
      ownerId: asset.ownerId,
      revisionId: 'generated',
      mode: 'instruct',
      prompt: 'Remove the cars',
      params: {},
      seed: 42,
      model: null,
      destination: null,
      referenceAssetId: null,
      createdAt: new Date('2026-12-04T10:00:00Z'),
      unsavedAt: new Date('2026-12-04T10:00:00Z'),
      baselineRevisionId: 'before',
      ...overrides,
    });
    const png = (width: number, height: number) =>
      sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 30 } } })
        .png()
        .toBuffer();

    beforeEach(() => {
      developRepository.create.mockImplementation((input: Partial<AssetDevelopRevision>) =>
        Promise.resolve(revisionStub({ ...input, id: 'generated', revision: 2 })),
      );
      developRepository.createGenerativeEdit.mockImplementation((input: Partial<AssetGenerativeEdit>) =>
        Promise.resolve(editStub(input)),
      );
    });

    it('records what was asked and queues a new version beside the original', async () => {
      const result = await sut.createGenerativeEdit(authStub.user1, asset.id, {
        mode: 'instruct',
        prompt: 'Remove   the cars',
        seed: 42,
      });

      expect(developRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: AssetDevelopRevisionKind.External,
          label: 'Remove the cars',
          software: 'Frameleaf Generate',
          sourceChecksum: originalSha,
          status: AssetDevelopRevisionStatus.Saved,
        }),
      );
      expect(developRepository.create.mock.calls[0][0].masterPath).toBeUndefined();
      expect(developRepository.createGenerativeEdit).toHaveBeenCalledWith(
        {
          assetId: asset.id,
          ownerId: asset.ownerId,
          revisionId: 'generated',
          mode: 'instruct',
          prompt: 'Remove   the cars',
          params: {},
          seed: 42,
          referenceAssetId: null,
        },
        [],
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetDevelopRender,
        data: { id: 'generated', operationId: 'op-1' },
      });
      // FL-1903: unsaved until kept, with the version to put back
      expect(result).toMatchObject({
        revisionId: 'generated',
        seed: 42,
        model: null,
        unsaved: true,
        baselineRevisionId: 'before',
      });
      expect(result.revision?.status).toBe(AssetDevelopRevisionStatus.Queued);
    });

    it('removes the version again when its request cannot be recorded', async () => {
      developRepository.createGenerativeEdit.mockRejectedValue(new Error('database went away'));
      await expect(
        sut.createGenerativeEdit(authStub.user1, asset.id, { mode: 'instruct', prompt: 'x' }),
      ).rejects.toThrow('database went away');
      expect(developRepository.discardUnstartedRevision).toHaveBeenCalledWith('generated');
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('removes the version again when a mask is released before the edit can name it', async () => {
      developRepository.getArtifacts.mockResolvedValue([{ id: 'ab'.repeat(32), kind: AssetDevelopArtifactKind.Mask }]);
      developRepository.createGenerativeEdit.mockResolvedValue(undefined);
      await expect(
        sut.createGenerativeEdit(authStub.user1, asset.id, {
          mode: 'sky',
          prompt: '',
          maskArtifactId: 'ab'.repeat(32),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(developRepository.createGenerativeEdit.mock.calls[0][1]).toEqual(['ab'.repeat(32)]);
      expect(developRepository.discardUnstartedRevision).toHaveBeenCalledWith('generated');
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('removes a try whose render could not be queued, so no unsaved try is left that cleanup cannot remove (FL-1903)', async () => {
      developRepository.update.mockRejectedValueOnce(new Error('database down'));
      await expect(
        sut.createGenerativeEdit(authStub.user1, asset.id, { mode: 'instruct', prompt: 'Remove the cars' }),
      ).rejects.toThrow('database down');
      expect(developRepository.discardUnstartedRevision).toHaveBeenCalledWith('generated');
    });

    it('leaves a try whose queueing and removal both failed to the hourly cleanup (FL-1903)', async () => {
      developRepository.update.mockRejectedValueOnce(new Error('database down'));
      developRepository.discardUnstartedRevision.mockRejectedValueOnce(new Error('still down'));
      await expect(
        sut.createGenerativeEdit(authStub.user1, asset.id, { mode: 'instruct', prompt: 'Remove the cars' }),
      ).rejects.toThrow('still down');
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('chooses a seed when none is given, so a retry makes the same picture', async () => {
      await sut.createGenerativeEdit(authStub.user1, asset.id, { mode: 'relight', prompt: '' });
      const { seed } = developRepository.createGenerativeEdit.mock.calls[0][0];
      expect(Number.isSafeInteger(seed) && seed >= 0 && seed < 2_147_483_647).toBe(true);
      expect(developRepository.create.mock.calls[0][0].label).toBe('Relit');
    });

    it('refuses a photo the person does not own (partners, shared links, others)', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(
        sut.createGenerativeEdit(authStub.user1, asset.id, { mode: 'instruct', prompt: 'x' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(developRepository.create).not.toHaveBeenCalled();
    });

    it('refuses to take a subject from a Locked photo', async () => {
      const locked = AssetFactory.from({ type: AssetType.Image, visibility: AssetVisibility.Locked }).build();
      mocks.access.asset.checkOwnerAccess.mockImplementation((_user: string, ids: Set<string>) => Promise.resolve(ids));
      mocks.asset.getById.mockImplementation((id: string) =>
        Promise.resolve((id === locked.id ? locked : asset) as never),
      );
      await expect(
        sut.createGenerativeEdit(authStub.user1, asset.id, {
          mode: 'transfer',
          prompt: 'dog',
          placement: [0.5, 0.5, 0.25, 0.25],
          referenceAssetId: locked.id,
          referenceMaskArtifactId: 'ab'.repeat(32),
        }),
      ).rejects.toThrow('Locked photo');
      expect(developRepository.create).not.toHaveBeenCalled();
    });

    it("refuses a subject from another photo when only a household member's desktop could make it", async () => {
      const other = AssetFactory.from({ type: AssetType.Image }).build();
      mocks.access.asset.checkOwnerAccess.mockImplementation((_user: string, ids: Set<string>) => Promise.resolve(ids));
      mocks.asset.getById.mockImplementation((id: string) =>
        Promise.resolve((id === other.id ? other : asset) as never),
      );
      mocks.machineLearning.generativeEditStatusLocal.mockResolvedValue({ available: false, reason: 'no-gpu' });
      developRepository.getArtifacts.mockResolvedValue([{ id: 'ab'.repeat(32), kind: 'mask' }] as never);
      // Named with the photo, the household's desktops count; without it, only the person's own
      const select = vi.fn((...args: unknown[]) => Promise.resolve(args[3] ? { desktopTask: vi.fn() } : null));
      Object.assign(sut, { selectV3DevelopDestination: select });
      const ask = () =>
        sut.createGenerativeEdit(authStub.user1, asset.id, {
          mode: 'transfer',
          prompt: 'dog',
          placement: [0.5, 0.5, 0.25, 0.25],
          referenceAssetId: other.id,
          referenceMaskArtifactId: 'ab'.repeat(32),
        });

      await expect(ask()).rejects.toMatchObject({ response: { code: 'generative_reference_unavailable' } });
      expect(developRepository.create).not.toHaveBeenCalled();

      select.mockResolvedValue({ desktopTask: vi.fn() });
      await expect(ask()).resolves.toMatchObject({ revisionId: 'generated' });
      expect(select).toHaveBeenCalledWith('generative-edit', 'qwen-image-2.1', asset.ownerId);
    });

    it('refuses a mask that is not a mask artifact of this photo', async () => {
      await expect(
        sut.createGenerativeEdit(authStub.user1, asset.id, {
          mode: 'sky',
          prompt: '',
          maskArtifactId: 'ab'.repeat(32),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(developRepository.create).not.toHaveBeenCalled();
    });

    describe('render', () => {
      let original: string;

      beforeEach(async () => {
        original = path.join(mkdtempSync(path.join(tmpdir(), 'generative-')), 'original.png');
        writeFileSync(original, await png(64, 48));
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
          ...getForGenerateThumbnail(asset),
          originalPath: original,
          originalFileName: 'original.png',
        });
        developRepository.get.mockResolvedValue(
          revisionStub({
            id: 'generated',
            assetId: asset.id,
            kind: AssetDevelopRevisionKind.External,
            status: AssetDevelopRevisionStatus.Queued,
            sourceChecksum: originalSha,
          }),
        );
        developRepository.getGenerativeEditOfRevision.mockResolvedValue(editStub());
        mocks.media.getOrientedSize.mockResolvedValue({ width: 64, height: 48 });
      });

      it('makes the master on this server and publishes it as the working version', async () => {
        mocks.machineLearning.generativeEditLocal.mockResolvedValue({
          png: await png(64, 48),
          width: 64,
          height: 48,
          seed: 42,
          model: 'qwen-image-2.1',
        });

        await expect(sut.handleRender({ id: 'generated' })).resolves.toBe(JobStatus.Success);

        const [request] = mocks.machineLearning.generativeEditLocal.mock.calls[0];
        expect(request.params).toEqual({ mode: 'instruct', prompt: 'Remove the cars', seed: 42 });
        expect((await sharp(request.image).metadata()).width).toBe(64);
        const [master] = mocks.storage.createFile.mock.calls[0];
        expect(master).toMatch(new RegExp(String.raw`${asset.id}_develop_generative_.+\.png$`));
        expect(master).not.toBe(original);
        expect(developRepository.attachGenerativeMaster).toHaveBeenCalledWith({
          revisionId: 'generated',
          attempt: 1,
          editId: editStub().id,
          masterPath: master,
          renditionChecksum: originalSha,
          model: 'qwen-image-2.1',
          destination: 'local',
        });
        expect(mocks.media.decodeImage).toHaveBeenCalledWith(master, expect.any(Object));
        expect(developRepository.setCurrent).toHaveBeenCalledWith(asset.id, 'generated');
        // The original is only read.
        expect(readFileSync(original)).toEqual(await png(64, 48));
      });

      it('fails clearly and retries when this server cannot make generative edits', async () => {
        mocks.machineLearning.generativeEditLocal.mockRejectedValue(
          new GenerativeEditUnavailableError('unavailable', 'below-vram-floor'),
        );

        await expect(sut.handleRender({ id: 'generated' })).resolves.toBe(JobStatus.Failed);

        expect(developRepository.update).toHaveBeenCalledWith('generated', {
          status: AssetDevelopRevisionStatus.Queued,
          progress: 0,
          error:
            'This server cannot make generative edits now (below-vram-floor); retry once its machine learning worker can',
        });
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.AssetDevelopRender,
          data: { id: 'generated', delay: MEDIA_OPERATION_AUTO_RETRY_DELAY_MS },
        });
        expect(mocks.storage.createFile).not.toHaveBeenCalled();
        expect(developRepository.setCurrent).not.toHaveBeenCalled();
      });

      it('makes the edit here when a desktop fails at it', async () => {
        const local = { png: await png(64, 48), width: 64, height: 48, seed: 42, model: 'qwen-image-2.1' };
        const select = vi.fn().mockResolvedValue({ desktopTask: vi.fn() });
        Object.assign(sut, { selectV3DevelopDestination: select });
        mocks.machineLearning.generativeEdit.mockRejectedValue(new Error('runtime_prediction_refused'));
        mocks.machineLearning.generativeEditLocal.mockResolvedValue(local);

        await expect(sut.handleRender({ id: 'generated' })).resolves.toBe(JobStatus.Success);

        expect(mocks.machineLearning.generativeEdit).toHaveBeenCalledOnce();
        expect(mocks.machineLearning.generativeEditLocal).toHaveBeenCalledOnce();
      });

      it('never makes a Frameleaf Cloud edit on this server (FL-906)', async () => {
        developRepository.getGenerativeEditOfRevision.mockResolvedValue(editStub({ destination: 'cloud' }));

        await expect(sut.handleRender({ id: 'generated' })).resolves.toBe(JobStatus.Failed);

        expect(mocks.machineLearning.generativeEditLocal).not.toHaveBeenCalled();
        expect(developRepository.update).toHaveBeenCalledWith(
          'generated',
          expect.objectContaining({
            status: AssetDevelopRevisionStatus.Failed,
            error: 'This edit is made on Frameleaf Cloud; make it again to try once more',
          }),
        );
      });

      describe('on Frameleaf Cloud (FL-906)', () => {
        const DESTINATION = '3f1e2d4c-5b6a-4789-8abc-def012345678';
        let cloud: { estimateGenerative: Mock; generativeDestination: Mock };

        beforeEach(() => {
          cloud = {
            estimateGenerative: vi.fn().mockResolvedValue({ estimateId: 'estimate-1' }),
            generativeDestination: vi
              .fn()
              .mockResolvedValue({ destinationId: DESTINATION, available: true, reason: null }),
          };
          sut = new AssetDevelopService(
            mocks.logger as never,
            mocks.access as never,
            mocks.asset as never,
            mocks.assetJob as never,
            developRepository as unknown as AssetDevelopRepository,
            mocks.config as never,
            mocks.crypto as never,
            mocks.job as never,
            mocks.media as never,
            photoTools as unknown as PhotoToolsRepository,
            mocks.storage as never,
            mocks.systemMetadata as never,
            mocks.mediaOperation as never,
            mocks.machineLearning as never,
            mocks.event as never,
            cloud as never,
          );
          mocks.machineLearning.generativeEditStatusLocal.mockResolvedValue({ available: false, reason: 'no-gpu' });
          mocks.crypto.hashFileDigests.mockResolvedValue({
            sha1: Buffer.alloc(20),
            sha256: Buffer.alloc(32, 1),
            sizeInBytes: 100,
          });
        });

        it('prepares the photo and words without metadata and asks Frameleaf Cloud for a price', async () => {
          await expect(
            sut.estimateGenerativeEdit(authStub.user1, asset.id, {
              mode: 'relight',
              prompt: 'golden hour',
              destinationId: DESTINATION,
            }),
          ).resolves.toEqual({ estimateId: 'estimate-1' });

          const [, input] = cloud.estimateGenerative.mock.calls[0];
          expect(input.inputs.map((entry: { inputId: string; contentType: string }) => entry)).toEqual([
            expect.objectContaining({ inputId: 'p1', contentType: 'image/jpeg' }),
            expect.objectContaining({ inputId: 'w1', contentType: 'text/plain' }),
          ]);
          expect(input.request).toEqual({
            items: [{ photo: 'p1', instruction: 'w1', mode: 'relight', width: 64, height: 48 }],
          });
          expect(input.generative).toMatchObject({
            mode: 'relight',
            maskPath: null,
            plan: { sent: { width: 64, height: 48 } },
            request: { prompt: 'golden hour', label: 'Relit: golden hour' },
          });
          const words = mocks.storage.createFile.mock.calls.find(([file]) => file.endsWith('words.txt'));
          expect(words?.[1].toString('utf8')).toBe('golden hour');
          const photo = mocks.storage.createFile.mock.calls.find(([file]) => file.endsWith('photo.jpg'));
          expect((await sharp(photo![1]).metadata()).exif).toBeUndefined();
          // nothing is made until the estimate is confirmed
          expect(developRepository.create).not.toHaveBeenCalled();
          expect(developRepository.createGenerativeEdit).not.toHaveBeenCalled();
        });

        it('records no seed or steps for Frameleaf Cloud, which keeps its own', async () => {
          await expect(
            sut.estimateGenerativeEdit(authStub.user1, asset.id, {
              mode: 'relight',
              prompt: '',
              seed: 4,
              destinationId: DESTINATION,
            }),
          ).rejects.toBeInstanceOf(BadRequestException);
          await sut.estimateGenerativeEdit(authStub.user1, asset.id, {
            mode: 'relight',
            prompt: '',
            destinationId: DESTINATION,
          });
          expect(cloud.estimateGenerative.mock.calls[0][1].generative.request.seed).toBe(0);
        });

        it('keeps the edit on this server when its own card can make it', async () => {
          mocks.machineLearning.generativeEditStatusLocal.mockResolvedValue({ available: true, reason: null });

          await expect(
            sut.estimateGenerativeEdit(authStub.user1, asset.id, {
              mode: 'relight',
              prompt: '',
              destinationId: DESTINATION,
            }),
          ).rejects.toBeInstanceOf(ConflictException);
          expect(cloud.estimateGenerative).not.toHaveBeenCalled();
        });

        it('never sends a Locked photo', async () => {
          mocks.asset.getById.mockResolvedValue({ ...asset, visibility: AssetVisibility.Locked } as never);

          await expect(
            sut.estimateGenerativeEdit(authStub.user1, asset.id, {
              mode: 'relight',
              prompt: '',
              destinationId: DESTINATION,
            }),
          ).rejects.toBeInstanceOf(BadRequestException);
          expect(cloud.estimateGenerative).not.toHaveBeenCalled();
        });

        it('lists Frameleaf Cloud after this server, and the Cloud job of an edit made there', async () => {
          developRepository.getGenerativeEdits.mockResolvedValue([editStub({ destination: 'cloud' })]);
          mocks.mediaOperation.getLatestBySubject.mockResolvedValue([{ id: 'cloud-job' }] as never);

          const result = await sut.listGenerativeEdits(authStub.user1, asset.id);

          expect(result.generativeDestinations.map((entry) => entry.destination)).toEqual(['local', 'cloud']);
          expect(result.generativeDestinations[1]).toEqual({
            destination: 'cloud',
            destinationId: DESTINATION,
            available: true,
            reason: null,
          });
          expect(result.edits[0].cloudJobId).toBe('cloud-job');
        });

        it('never offers Frameleaf Cloud for a Locked photo (FL-945)', async () => {
          mocks.asset.getById.mockResolvedValue({ ...asset, visibility: AssetVisibility.Locked } as never);

          const result = await sut.listGenerativeEdits(authStub.user1, asset.id);

          expect(result.generativeDestinations[1]).toEqual({
            destination: 'cloud',
            destinationId: DESTINATION,
            available: false,
            reason: 'kept-on-this-server',
          });
        });

        it('never renders a Cloud version before its edit arrives', async () => {
          developRepository.get.mockResolvedValue(
            revisionStub({
              id: 'generated',
              assetId: asset.id,
              kind: AssetDevelopRevisionKind.External,
              status: AssetDevelopRevisionStatus.Saved,
              masterPath: null,
            }),
          );
          developRepository.getGenerativeEditOfRevision.mockResolvedValue(editStub({ destination: 'cloud' }));

          await expect(sut.render(authStub.user1, asset.id, 'generated')).rejects.toBeInstanceOf(ConflictException);
          expect(mocks.job.queue).not.toHaveBeenCalled();
        });

        it('cancels a Cloud edit whose job was never created', async () => {
          developRepository.getGenerativeEdit.mockResolvedValue(editStub({ destination: 'cloud' }));
          mocks.mediaOperation.getLatestBySubject.mockResolvedValue([]);
          developRepository.get.mockResolvedValue(
            revisionStub({ id: 'generated', assetId: asset.id, status: AssetDevelopRevisionStatus.Cancelled }),
          );

          await sut.cancelGenerativeEdit(authStub.user1, asset.id, editStub().id);

          expect(mocks.mediaOperation.requestCancel).not.toHaveBeenCalled();
          expect(developRepository.settleCloudGenerative).toHaveBeenCalledWith(
            'generated',
            AssetDevelopRevisionStatus.Cancelled,
            null,
          );
        });

        it('cuts out the tapped subject of another photo at home and keeps it as a mask of this one (FL-945)', async () => {
          sut = new AssetDevelopService(
            mocks.logger as never,
            mocks.access as never,
            mocks.asset as never,
            mocks.assetJob as never,
            developRepository as unknown as AssetDevelopRepository,
            mocks.config as never,
            mocks.crypto as never,
            mocks.job as never,
            mocks.media as never,
            photoTools as unknown as PhotoToolsRepository,
            mocks.storage as never,
            mocks.systemMetadata as never,
            mocks.mediaOperation as never,
            mocks.machineLearning as never,
            mocks.event as never,
            cloud as never,
            mocks.mlDestination as never,
          );
          const reference = '7c1f6a2b-1111-4222-8333-444455556666';
          mocks.access.asset.checkOwnerAccess.mockImplementation((_user, ids) => Promise.resolve(new Set(ids)));
          mocks.asset.getById.mockImplementation((id: string) =>
            Promise.resolve({ ...asset, id, ...(id === reference && { ownerId: 'partner' }) } as never),
          );
          const matte = await sharp({
            create: { width: 64, height: 48, channels: 3, background: { r: 0, g: 0, b: 0 } },
          })
            .composite([
              {
                input: await sharp({
                  create: { width: 16, height: 16, channels: 3, background: { r: 255, g: 255, b: 255 } },
                })
                  .png()
                  .toBuffer(),
                left: 20,
                top: 10,
              },
            ])
            .png()
            .toBuffer();
          mocks.machineLearning.subjectMatte.mockImplementation(
            async (_selection, frames, options, _signal, onFrame) => {
              expect(frames).toHaveLength(1);
              expect(options.points).toEqual([{ frame: 0, x: 0.4, y: 0.3, label: 1 }]);
              // the worker makes a matte at most 512 pixels a side
              expect(Math.max(options.matteWidth, options.matteHeight)).toBeLessThanOrEqual(512);
              await onFrame(0, matte);
            },
          );
          const upload = vi
            .spyOn(sut, 'uploadArtifact')
            .mockResolvedValue({ id: 'mask', kind: 'mask', width: 64, height: 48 } as never);

          await expect(
            sut.cutGenerativeSubject(authStub.user1, asset.id, { referenceAssetId: reference, x: 0.4, y: 0.3 }),
          ).resolves.toMatchObject({ id: 'mask' });
          expect(upload).toHaveBeenCalledWith(authStub.user1, asset.id, { kind: 'mask' }, expect.anything());
        });

        it('cuts nothing out of a Locked photo (FL-945)', async () => {
          const reference = '7c1f6a2b-1111-4222-8333-444455556666';
          mocks.access.asset.checkOwnerAccess.mockImplementation((_user, ids) => Promise.resolve(new Set(ids)));
          mocks.asset.getById.mockImplementation((id: string) =>
            Promise.resolve({ ...asset, id, ...(id === reference && { visibility: AssetVisibility.Locked }) } as never),
          );

          await expect(
            sut.cutGenerativeSubject(authStub.user1, asset.id, { referenceAssetId: reference, x: 0.5, y: 0.5 }),
          ).rejects.toBeInstanceOf(BadRequestException);
          expect(mocks.machineLearning.subjectMatte).not.toHaveBeenCalled();
        });

        it('cancelling a Cloud edit stops its job and its version', async () => {
          developRepository.getGenerativeEdit.mockResolvedValue(editStub({ destination: 'cloud' }));
          mocks.mediaOperation.getLatestBySubject.mockResolvedValue([{ id: 'cloud-job' }] as never);
          developRepository.get.mockResolvedValue(
            revisionStub({ id: 'generated', assetId: asset.id, status: AssetDevelopRevisionStatus.Cancelled }),
          );

          await sut.cancelGenerativeEdit(authStub.user1, asset.id, editStub().id);

          expect(mocks.mediaOperation.requestCancel).toHaveBeenCalledWith('cloud-job', asset.ownerId);
          expect(developRepository.settleCloudGenerative).toHaveBeenCalledWith(
            'generated',
            AssetDevelopRevisionStatus.Cancelled,
            null,
          );
        });
      });

      it('removes a generated master when the edit is cancelled before it is published', async () => {
        mocks.machineLearning.generativeEditLocal.mockResolvedValue({
          png: await png(64, 48),
          width: 64,
          height: 48,
          seed: 42,
          model: 'qwen-image-2.1',
        });
        developRepository.isCancelRequested.mockImplementation(() =>
          Promise.resolve(developRepository.attachGenerativeMaster.mock.calls.length > 0),
        );

        await expect(sut.handleRender({ id: 'generated' })).resolves.toBe(JobStatus.Skipped);

        const [master] = mocks.storage.createFile.mock.calls[0];
        expect(developRepository.clearCancelledGenerativeMaster).toHaveBeenCalledWith('generated', master);
        expect(mocks.storage.unlink).toHaveBeenCalledWith(master);
        expect(developRepository.setCurrent).not.toHaveBeenCalled();
      });

      it('removes a generated master when the original changed while it was made', async () => {
        developRepository.get.mockResolvedValue(
          revisionStub({
            id: 'generated',
            assetId: asset.id,
            kind: AssetDevelopRevisionKind.External,
            status: AssetDevelopRevisionStatus.Queued,
            sourceChecksum: Buffer.alloc(32, 3),
          }),
        );
        mocks.machineLearning.generativeEditLocal.mockResolvedValue({
          png: await png(64, 48),
          width: 64,
          height: 48,
          seed: 42,
          model: 'qwen-image-2.1',
        });

        await expect(sut.handleRender({ id: 'generated' })).resolves.toBe(JobStatus.Failed);

        const [master] = mocks.storage.createFile.mock.calls[0];
        expect(developRepository.update).toHaveBeenCalledWith('generated', { masterPath: null });
        expect(mocks.storage.unlink).toHaveBeenCalledWith(master);
      });

      it('removes a master made by an earlier attempt when the edit is cancelled between attempts', async () => {
        developRepository.get.mockResolvedValue(
          revisionStub({
            id: 'generated',
            assetId: asset.id,
            kind: AssetDevelopRevisionKind.External,
            status: AssetDevelopRevisionStatus.Queued,
            masterPath: '/thumbs/generated.png',
            renditionChecksum: originalSha,
          }),
        );

        await sut.cancel(authStub.user1, asset.id, 'generated');

        expect(developRepository.clearCancelledGenerativeMaster).toHaveBeenCalledWith(
          'generated',
          '/thumbs/generated.png',
        );
        expect(mocks.storage.unlink).toHaveBeenCalledWith('/thumbs/generated.png');
      });

      it('keeps a master a retry requeued while the cancel was being cleaned up', async () => {
        developRepository.clearCancelledGenerativeMaster.mockResolvedValue(false);
        developRepository.get.mockResolvedValue(
          revisionStub({
            id: 'generated',
            assetId: asset.id,
            kind: AssetDevelopRevisionKind.External,
            status: AssetDevelopRevisionStatus.Queued,
            masterPath: '/thumbs/generated.png',
          }),
        );

        await sut.cancel(authStub.user1, asset.id, 'generated');

        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      });

      it('keeps an imported master when its version is cancelled', async () => {
        developRepository.getGenerativeEditOfRevision.mockResolvedValue(undefined);
        developRepository.get.mockResolvedValue(
          revisionStub({
            id: 'generated',
            assetId: asset.id,
            kind: AssetDevelopRevisionKind.External,
            status: AssetDevelopRevisionStatus.Queued,
            masterPath: '/thumbs/imported.tif',
          }),
        );

        await sut.cancel(authStub.user1, asset.id, 'generated');

        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      });

      it('never attaches the master of an attempt that lost the render after its last check', async () => {
        mocks.machineLearning.generativeEditLocal.mockResolvedValue({
          png: await png(64, 48),
          width: 64,
          height: 48,
          seed: 42,
          model: 'qwen-image-2.1',
        });
        developRepository.attachGenerativeMaster.mockResolvedValue('stale');

        await expect(sut.handleRender({ id: 'generated' })).resolves.toBe(JobStatus.Skipped);

        // The newer attempt settles the version: this one neither fails nor requeues it.
        expect(developRepository.update).not.toHaveBeenCalledWith(
          'generated',
          expect.objectContaining({ status: expect.anything() }),
        );
        expect(mocks.job.queue).not.toHaveBeenCalled();

        const [master] = mocks.storage.createFile.mock.calls[0];
        expect(mocks.storage.unlink).toHaveBeenCalledWith(master);
        expect(mocks.media.decodeImage).not.toHaveBeenCalled();
        expect(developRepository.setCurrent).not.toHaveBeenCalled();
      });

      it('publishes the master another attempt attached first, and removes its own', async () => {
        mocks.machineLearning.generativeEditLocal.mockResolvedValue({
          png: await png(64, 48),
          width: 64,
          height: 48,
          seed: 42,
          model: 'qwen-image-2.1',
        });
        developRepository.attachGenerativeMaster.mockResolvedValue('taken');
        const queued = await developRepository.get('generated');
        developRepository.get
          .mockResolvedValueOnce(queued)
          .mockResolvedValueOnce(queued)
          .mockResolvedValue({ ...queued, masterPath: '/thumbs/first.png', renditionChecksum: originalSha });

        await expect(sut.handleRender({ id: 'generated' })).resolves.toBe(JobStatus.Success);

        const [master] = mocks.storage.createFile.mock.calls[0];
        expect(mocks.storage.unlink).toHaveBeenCalledWith(master);
        expect(mocks.media.decodeImage).toHaveBeenCalledWith('/thumbs/first.png', expect.any(Object));
        expect(developRepository.setCurrent).toHaveBeenCalledWith(asset.id, 'generated');
      });

      it('refuses a picture of the wrong size from the worker', async () => {
        mocks.machineLearning.generativeEditLocal.mockResolvedValue({
          png: await png(32, 32),
          width: 64,
          height: 48,
          seed: 42,
          model: 'qwen-image-2.1',
        });

        await expect(sut.handleRender({ id: 'generated' })).resolves.toBe(JobStatus.Failed);
        expect(mocks.storage.createFile).not.toHaveBeenCalled();
      });
    });

    it('discards a try for good and deletes its files, but never the working version (FL-945)', async () => {
      developRepository.getGenerativeEdit.mockResolvedValue(editStub());
      developRepository.deleteGenerativeTry.mockImplementation(async (_assetId, _revisionId, queue) => {
        await queue(['/thumbs/master.png', '/thumbs/preview.jpg']);
        return ['/thumbs/master.png', '/thumbs/preview.jpg'];
      });

      await sut.deleteGenerativeEdit(authStub.user1, asset.id, editStub().id);

      expect(developRepository.deleteGenerativeTry).toHaveBeenCalledWith(asset.id, 'generated', expect.any(Function));
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: ['/thumbs/master.png', '/thumbs/preview.jpg'] },
      });

      developRepository.deleteGenerativeTry.mockResolvedValue('in-use');
      await expect(sut.deleteGenerativeEdit(authStub.user1, asset.id, editStub().id)).rejects.toBeInstanceOf(
        ConflictException,
      );
      // removed meanwhile by another request: gone, not in use
      developRepository.deleteGenerativeTry.mockResolvedValue('missing');
      await expect(sut.deleteGenerativeEdit(authStub.user1, asset.id, editStub().id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('offers generative edits when only a connected desktop can make them', async () => {
      mocks.machineLearning.generativeEditStatusLocal.mockResolvedValue({ available: false, reason: 'no-gpu' });
      developRepository.getGenerativeEdits.mockResolvedValue([]);
      Object.assign(sut, { selectV3DevelopDestination: vi.fn().mockResolvedValue({ desktopTask: vi.fn() }) });

      const result = await sut.listGenerativeEdits(authStub.user1, asset.id);

      expect(result.generativeDestinations[0]).toEqual({
        destination: 'local',
        destinationId: null,
        available: true,
        reason: null,
      });
    });

    it('lists where generative edits can run and the edits asked for', async () => {
      mocks.machineLearning.generativeEditStatusLocal.mockResolvedValue({ available: false, reason: 'no-gpu' });
      developRepository.getGenerativeEdits.mockResolvedValue([editStub()]);
      developRepository.get.mockResolvedValue(revisionStub({ id: 'generated', assetId: asset.id }));

      const result = await sut.listGenerativeEdits(authStub.user1, asset.id);

      expect(result.generativeDestinations).toEqual([
        { destination: 'local', destinationId: null, available: false, reason: 'no-gpu' },
        { destination: 'cloud', destinationId: null, available: false, reason: 'not-set-up' },
      ]);
      expect(result.edits).toHaveLength(1);
      expect(result.edits[0].revision?.id).toBe('generated');
    });
  });
});
