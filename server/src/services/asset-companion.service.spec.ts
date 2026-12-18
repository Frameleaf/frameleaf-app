import { NotFoundException } from '@nestjs/common';
import { AssetCompanionService } from 'src/services/asset-companion.service.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe(AssetCompanionService.name, () => {
  let sut: AssetCompanionService;
  let mocks: ServiceMocks;
  const assetId = newUuid();
  const createdAt = new Date('2026-12-10T00:00:00.000Z');
  const adjustment = {
    assetId,
    kind: 'ios-adjustment',
    path: '/data/upload/.resumable/x/companion-ios-adjustment.aae',
    checksum: Buffer.from('abc'),
    size: '8',
    createdAt,
    originalFileName: 'IMG_0001.HEIC',
  };
  const unadjusted = {
    ...adjustment,
    kind: 'ios-unadjusted',
    path: '/data/upload/.resumable/x/companion-ios-unadjusted.heic',
    size: '4096',
  };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AssetCompanionService));
    mocks.downloadRepository.getCompanionFiles.mockResolvedValue([adjustment, unadjusted]);
  });

  it('lists the owner their companions', async () => {
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
    await expect(sut.getAll(authStub.admin, assetId)).resolves.toEqual([
      {
        kind: 'ios-adjustment',
        fileName: 'IMG_0001.AAE',
        size: 8,
        checksum: Buffer.from('abc').toString('base64'),
        createdAt: createdAt.toISOString(),
      },
      {
        kind: 'ios-unadjusted',
        fileName: 'IMG_0001_original.heic',
        size: 4096,
        checksum: Buffer.from('abc').toString('base64'),
        createdAt: createdAt.toISOString(),
      },
    ]);
    expect(mocks.downloadRepository.getCompanionFiles).toHaveBeenCalledWith([assetId], authStub.admin.user.id);
  });

  it('sends the owner one, decrypted for them if it is Locked', async () => {
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
    await expect(sut.download(authStub.admin, assetId, 'ios-unadjusted')).resolves.toEqual(
      new FileDownloadResponse({
        path: unadjusted.path,
        fileName: 'IMG_0001_original.heic',
        contentType: 'image/heic',
        cacheControl: expect.anything(),
        viewerId: authStub.admin.user.id,
      }),
    );
  });

  it('answers 404 for a kind the asset does not have', async () => {
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
    mocks.downloadRepository.getCompanionFiles.mockResolvedValue([adjustment]);
    await expect(sut.download(authStub.admin, assetId, 'ios-unadjusted')).rejects.toThrow(NotFoundException);
  });

  it('refuses a partner, who may otherwise see and download the photo', async () => {
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
    // a partner reaches the photo through the partner checks, never as its owner
    mocks.access.asset.checkItemShareAccess.mockResolvedValue(new Set([assetId]));
    await expect(sut.getAll(authStub.user1, assetId)).rejects.toThrow(NotFoundException);
    await expect(sut.download(authStub.user1, assetId, 'ios-adjustment')).rejects.toThrow(NotFoundException);
    expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
      authStub.user1.user.id,
      new Set([assetId]),
      undefined,
    );
    expect(mocks.downloadRepository.getCompanionFiles).not.toHaveBeenCalled();
  });

  it('refuses an album member and a shared link', async () => {
    mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
    mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set([assetId]));
    mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([assetId]));
    await expect(sut.getAll(authStub.user1, assetId)).rejects.toThrow(NotFoundException);
    await expect(sut.download(authStub.adminSharedLink, assetId, 'ios-adjustment')).rejects.toThrow(NotFoundException);
    expect(mocks.downloadRepository.getCompanionFiles).not.toHaveBeenCalled();
  });

  describe('attachAdjustment (FL-2188)', () => {
    it("keeps a folder's AAE with the owner's photo, as a copy in the upload folder", async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
      mocks.asset.getById.mockResolvedValue({ id: assetId, isLocked: false, visibility: 'timeline' } as never);
      mocks.asset.addAdjustmentCompanion.mockResolvedValue(true);

      await sut.attachAdjustment(authStub.admin, assetId, Buffer.from('aae'));

      const [target] = mocks.storage.createFile.mock.calls[0];
      expect(target).toMatch(new RegExp(String.raw`/\.companions/${authStub.admin.user.id}/[\w-]+\.aae$`));
      expect(mocks.asset.addAdjustmentCompanion).toHaveBeenCalledWith(
        authStub.admin.user.id,
        assetId,
        target,
        expect.any(Buffer),
        3,
      );
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('refuses an asset that is not the caller’s, or a Locked one, and keeps nothing', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set());
      await expect(sut.attachAdjustment(authStub.admin, assetId, Buffer.from('aae'))).rejects.toBeInstanceOf(
        NotFoundException,
      );

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
      mocks.asset.getById.mockResolvedValue({ id: assetId, isLocked: true } as never);
      await expect(sut.attachAdjustment(authStub.admin, assetId, Buffer.from('aae'))).rejects.toThrow('Locked');
      expect(mocks.storage.createFile).not.toHaveBeenCalled();
    });

    it('removes a copy whose write failed partway', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([assetId]));
      mocks.asset.getById.mockResolvedValue({ id: assetId, isLocked: false, visibility: 'timeline' } as never);
      mocks.storage.createFile.mockRejectedValue(new Error('EFBIG'));

      await expect(sut.attachAdjustment(authStub.admin, assetId, Buffer.from('aae'))).rejects.toThrow('EFBIG');

      expect(mocks.storage.unlink).toHaveBeenCalledWith(mocks.storage.createFile.mock.calls[0][0]);
      expect(mocks.asset.addAdjustmentCompanion).not.toHaveBeenCalled();
    });
  });
});
