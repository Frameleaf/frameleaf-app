import * as _mod1 from '@nestjs/common';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vitest } from 'vitest';
import type { Transaction } from 'kysely';
import type { AssetFile } from 'src/database.js';
import type { AuthRequest } from 'src/middleware/auth.guard.js';
import type { DB } from 'src/schema/index.js';
import type { AssetUploadPublication } from 'src/services/asset-media.service.js';
import type { UploadBody } from 'src/types.js';
import { AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import * as _mod2 from 'src/dtos/asset-media-response.dto.js';
import {
  AssetMediaCreateDto,
  AssetMediaOptionsDto,
  AssetMediaSize,
  UploadFieldName,
} from 'src/dtos/asset-media.dto.js';
import * as _mod3 from 'src/dtos/editing.dto.js';
import {
  AssetFileType,
  AssetLockReason,
  AssetStatus,
  AssetType,
  AssetVisibility,
  CacheControl,
  ChecksumAlgorithm,
  JobName,
  LibraryScope,
  Permission,
  UserMetadataKey,
} from 'src/enum.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { AssetMediaService, ThumbnailPendingResponse } from 'src/services/asset-media.service.js';
import { clearConfigCache } from 'src/utils/config.js';
import * as _mod4 from 'src/utils/database.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { tryPromise } from 'src/utils/promise.js';
import * as _mod5 from 'test/factories/asset-file.factory.js';
import * as _mod6 from 'test/factories/asset.factory.js';
import * as _mod7 from 'test/factories/auth.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import * as _mod8 from 'test/fixtures/auth.stub.js';
import * as _mod9 from 'test/fixtures/file.stub.js';
import * as _mod10 from 'test/fixtures/user.stub.js';
import { getForAsset } from 'test/mappers.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

const {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} = _mod1;
type BadRequestException = _mod1.BadRequestException;
const { AssetMediaStatus, AssetRejectReason, AssetUploadAction } = _mod2;
const { AssetEditAction } = _mod3;
const { ASSET_CHECKSUM_CONSTRAINT } = _mod4;
const { AssetFileFactory } = _mod5;
const { AssetFactory } = _mod6;
const { AuthFactory } = _mod7;
const { authStub } = _mod8;
const { fileStub } = _mod9;
const { userStub } = _mod10;
const { retainFile, withOfficePreview } = vi.hoisted(() => ({ retainFile: vi.fn(), withOfficePreview: vi.fn() }));
vi.mock('src/utils/media-health-roots.js', async (original) => ({
  ...(await original<typeof import('src/utils/media-health-roots.js')>()),
  retainFile,
}));
vi.mock('src/utils/office-preview.js', async (original) => ({
  ...(await original<typeof import('src/utils/office-preview.js')>()),
  withOfficePreview,
}));
const goneButMounted = (path: string) =>
  path.endsWith('/.frameleaf')
    ? Promise.resolve({} as never)
    : Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));
const file1 = buildFixture_file1_1();
const uploadFile = buildFixture_uploadFile_2();
const supportedImageExts = buildFixture_supportedImageExts_3();
const supportedVideoExts = buildFixture_supportedVideoExts_4();
const extensionMatrix = buildFixture_extensionMatrix_5();
const createDto = buildFixture_createDto_6();
const assetEntity: any = buildFixture_assetEntity_7();
const buildSampleUploadFile = makeValue(() => (size = 42) => ({
  uuid: 'random-uuid',
  originalPath: ['fake_path', 'asset_1.jpeg'].join('/'),
  mimeType: 'image/jpeg',
  checksum: Buffer.from('file hash', 'utf8'),
  originalName: 'asset_1.jpeg',
  size,
}));
const sdrThumbnailMeta = (asset: ReturnType<typeof AssetFactory.create>) => ({
  imageEncoding: { dynamicRange: 'sdr' as const, gainMap: 'none' as const, reconstructionAvailable: false },
  renditionIdentity: null,
  ...asset,
  path: asset.files[0].path,
});
describe('AssetMediaService', runOuterServiceSuite);
function runOuterServiceSuite() {
  let sut!: AssetMediaService;
  let mocks!: ServiceMocks;
  beforeEach(resetOuterSuite_1);
  describe('items the owner deleted are not uploaded again (FL-813)', runNestedSuite_1);
  function runNestedSuite_1() {
    const sha256 = Buffer.alloc(32, 7);
    const sha1 = Buffer.alloc(20, 9);
    const since = '2026-11-01T10:00:00.000Z';
    const upload = makeValue(() => {
      const meta = { uuid: 'random-uuid', size: 1000 };
      return {
        ...meta,
        originalPath: '/data/upload/user-id/ra/nd/random-uuid.jpg',
        originalName: 'image.jpg',
        checksum: sha256,
        legacyChecksum: sha1,
      };
    });
    const turnOn = () =>
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { backup: { skipDeleted: { enabled: true, since } } } },
      ] as never);
    it('is off by default: nothing is looked up and nothing is refused', async () => {
      mocks.asset.getUploadSkipped.mockResolvedValue([sha256]);
      await expect(sut.refuseDeletedByOwner(authStub.user1, [sha256, sha1])).resolves.toBeUndefined();
      expect(mocks.asset.getUploadSkipped).not.toHaveBeenCalled();
    });
    it('stops as soon as it is turned off, whatever time it was turned on', async () => {
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { backup: { skipDeleted: { enabled: false, since } } } },
      ] as never);
      mocks.asset.getUploadSkipped.mockResolvedValue([sha256]);
      await expect(sut.refuseDeletedByOwner(authStub.user1, [sha256])).resolves.toBeUndefined();
      expect(mocks.asset.getUploadSkipped).not.toHaveBeenCalled();
    });
    it('refuses with 409 deleted_by_owner, asking only about the uploader’s own deletions since it was turned on', async () => {
      turnOn();
      mocks.asset.getUploadSkipped.mockResolvedValue([sha1]);
      const refusal = sut.refuseDeletedByOwner(authStub.user1, [sha256, undefined, sha1, null]);
      await expect(refusal).rejects.toBeInstanceOf(ConflictException);
      await expect(refusal).rejects.toMatchObject({
        response: { message: 'deleted_by_owner', code: 'deleted_by_owner' },
      });
      expect(mocks.asset.getUploadSkipped).toHaveBeenCalledWith(
        authStub.user1.user.id,
        [sha256, sha1],
        new Date(since),
      );
    });
    it('lets through what is not on the list (allowed again, never deleted, or another account’s deletion)', async () => {
      turnOn();
      mocks.asset.getUploadSkipped.mockResolvedValue([]);
      await expect(sut.refuseDeletedByOwner(authStub.user1, [sha256, sha1])).resolves.toBeUndefined();
    });
    it('never applies to a shared link', async () => {
      turnOn();
      mocks.asset.getUploadSkipped.mockResolvedValue([sha256]);
      await expect(sut.refuseDeletedByOwner(authStub.adminSharedLink, [sha256])).resolves.toBeUndefined();
      expect(mocks.asset.getUploadSkipped).not.toHaveBeenCalled();
    });
    it('removes a refused multipart file, and keeps an accepted one', async () => {
      turnOn();
      mocks.asset.getUploadSkipped.mockResolvedValue([]);
      await expect(sut.refuseDeletedUpload(authStub.user1, upload)).resolves.toBeUndefined();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      mocks.asset.getUploadSkipped.mockResolvedValue([sha256]);
      await expect(sut.refuseDeletedUpload(authStub.user1, upload)).rejects.toBeInstanceOf(ConflictException);
      expect(mocks.asset.getUploadSkipped).toHaveBeenLastCalledWith(
        authStub.user1.user.id,
        [sha256, sha1],
        new Date(since),
      );
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: [upload.originalPath, undefined] },
      });
    });
    it('reports it in the bulk check as a reject with deletedByOwner, never a new reason', async () => {
      turnOn();
      const kept = Buffer.alloc(32, 1);
      const fresh = Buffer.alloc(32, 2);
      mocks.asset.getByChecksums.mockResolvedValue([
        {
          id: 'asset-1',
          checksum: kept,
          deletedAt: null,
          status: AssetStatus.Active,
          originalPath: '/data/upload/asset-1',
          libraryId: null,
          isExternal: false,
        },
      ]);
      mocks.asset.getUploadSkipped.mockResolvedValue([sha256]);
      await expect(
        sut.bulkUploadCheck(authStub.user1, {
          assets: [
            { id: 'kept', checksum: kept.toString('hex') },
            { id: 'deleted', checksum: sha256.toString('hex') },
            { id: 'fresh', checksum: fresh.toString('hex') },
          ],
        }),
      ).resolves.toEqual({
        results: [
          {
            id: 'kept',
            action: AssetUploadAction.REJECT,
            reason: AssetRejectReason.DUPLICATE,
            assetId: 'asset-1',
            isTrashed: false,
          },
          { id: 'deleted', action: AssetUploadAction.REJECT, deletedByOwner: true },
          { id: 'fresh', action: AssetUploadAction.ACCEPT },
        ],
      });
      expect(mocks.asset.getUploadSkipped).toHaveBeenCalledWith(
        authStub.user1.user.id,
        [kept, sha256, fresh],
        new Date(since),
      );
    });
    it('leaves the bulk check as it was while the option is off', async () => {
      mocks.asset.getUploadSkipped.mockResolvedValue([sha256]);
      await expect(
        sut.bulkUploadCheck(authStub.user1, { assets: [{ id: 'deleted', checksum: sha256.toString('hex') }] }),
      ).resolves.toEqual({ results: [{ id: 'deleted', action: AssetUploadAction.ACCEPT }] });
      expect(mocks.asset.getUploadSkipped).not.toHaveBeenCalled();
    });
    it.each([true, false])(
      'does not count a half-made upload’s row as the owner’s deletion (option on: %s)',
      async (on) => {
        if (on) {
          turnOn();
        }
        mocks.asset.create.mockResolvedValue(AssetFactory.create());
        mocks.physicalFile.linkUploadedOriginal.mockRejectedValue(new Error('storage went away'));
        await expect(sut.uploadAsset(authStub.user1, createDto, upload)).rejects.toThrow('storage went away');
        expect(mocks.asset.remove).toHaveBeenCalled();
        expect(mocks.asset.allowUploadSkips).toHaveBeenCalledWith(authStub.user1.user.id, [sha256], new Date(0), {
          includeLocked: true,
        });
        // FileDelete keeps a path a row still names, so the row must be gone before it is queued
        const fileDelete = mocks.job.queue.mock.calls.findIndex(([job]) => job.name === JobName.FileDelete);
        expect(mocks.asset.remove.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.job.queue.mock.invocationCallOrder[fileDelete],
        );
      },
    );
  }
  describe('upload-only links (FL-887)', runMovedSuite_2);
  function runMovedSuite_2() {
    const visitor = (link: Record<string, unknown> = {}) =>
      ({
        ...authStub.user1,
        sharedLink: { ...authStub.adminSharedLink.sharedLink!, allowUpload: true, uploadOnly: true, ...link },
      }) as never;
    const upload = { ...fileStub.photo, size: 10 };
    const dto = {
      fileCreatedAt: new Date('2026-12-01'),
      fileModifiedAt: new Date('2026-12-01'),
      filename: 'photo.jpg',
    } as never;

    it('refuses an upload once the link has taken as many items as its owner set', async () => {
      mocks.sharedLink.countUploads.mockResolvedValue(200);
      await expect(sut.prepareUploadAsset(visitor({ uploadLimit: 200 }), dto, upload)).rejects.toThrow(
        'This link can’t take any more photos',
      );
      expect(mocks.sharedLink.countUploads).toHaveBeenCalledWith(authStub.adminSharedLink.sharedLink!.id);
    });

    it('takes uploads below the limit, and any number without one', async () => {
      mocks.sharedLink.countUploads.mockResolvedValue(199);
      await expect(sut.prepareUploadAsset(visitor({ uploadLimit: 200 }), dto, upload)).resolves.toBeDefined();
      mocks.sharedLink.countUploads.mockClear();
      await expect(sut.prepareUploadAsset(visitor({ uploadLimit: null }), dto, upload)).resolves.toBeDefined();
      await expect(sut.prepareUploadAsset(authStub.user1, dto, upload)).resolves.toBeDefined();
      expect(mocks.sharedLink.countUploads).not.toHaveBeenCalled();
    });

    it('copies an upload to members syncing a space that holds the link’s album', async () => {
      const asset = AssetFactory.create();
      mocks.album.getById.mockResolvedValue({ id: 'album-1', albumUsers: [] } as never);
      mocks.partnerOrigin.getSpaceSyncsForAsset.mockResolvedValue([{ spaceId: 'space-1', userId: 'member-1' }]);
      const finish = () =>
        sut.finishUploadAsset(visitor({ albumId: 'album-1' }), dto, upload, asset, undefined, { preparedFile: true });

      // a new file is copied once its metadata is read
      mocks.asset.isMetadataExtracted.mockResolvedValue(false);
      await finish();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();

      mocks.asset.isMetadataExtracted.mockResolvedValue(true);
      await finish();
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.SharedSpaceCopyAsset,
          data: { spaceId: 'space-1', sourceAssetId: asset.id, targetOwnerId: 'member-1' },
        },
      ]);
    });

    it('records each item with the name the visitor gave, only when the link asks for one', async () => {
      const asset = AssetFactory.create();
      mocks.sharedLink.addAssets.mockResolvedValue([]);
      const finish = (auth: never, uploaderName?: string) =>
        sut.finishUploadAsset(auth, { ...(dto as object), uploaderName } as never, upload, asset, undefined, {
          preparedFile: true,
        });

      await finish(visitor({ askUploaderName: true }), '  Ruth ');
      expect(mocks.sharedLink.recordUpload).toHaveBeenLastCalledWith(
        authStub.adminSharedLink.sharedLink!.id,
        asset.id,
        'Ruth',
      );

      await finish(visitor({ askUploaderName: true }), ' '.repeat(3));
      expect(mocks.sharedLink.recordUpload).toHaveBeenLastCalledWith(expect.any(String), asset.id, null);

      await finish(visitor({ askUploaderName: false }), 'Ruth');
      expect(mocks.sharedLink.recordUpload).toHaveBeenLastCalledWith(expect.any(String), asset.id, null);

      mocks.sharedLink.recordUpload.mockClear();
      await finish(authStub.user1 as never, 'Ruth');
      expect(mocks.sharedLink.recordUpload).not.toHaveBeenCalled();
    });
  }
  it.each([LibraryScope.Personal, LibraryScope.Design, LibraryScope.Both, undefined])(
    'prepares %s scope in the first published asset row',
    async (libraryScope) => {
      const prepared = await sut.prepareUploadAsset(
        authStub.user1,
        { ...createDto, libraryScope },
        fileStub.livePhotoStill,
      );
      expect(prepared.asset.libraryScope).toBe(libraryScope ?? LibraryScope.Personal);
    },
  );
  it.each(['recording.wav', 'model.glb', 'offline.mhtml', 'poster.afdesign', 'README'])(
    'keeps %s as a downloadable Boards original',
    async (originalName) => {
      const originalPath = '/data/upload/user/file.bin';
      const file = { ...fileStub.livePhotoStill, originalPath, originalName };
      const dto = { ...createDto, filename: originalName, libraryScope: LibraryScope.Design };
      const request = uploadFile.filename(UploadFieldName.ASSET_DATA, originalName, { libraryScope: 'design' });
      expect(sut.canUploadFile(request)).toBe(true);
      expect(sut.getUploadFilename(request)).toBe('random-uuid.bin');
      await expect(sut.prepareUploadAsset(authStub.user1, dto, file)).resolves.toMatchObject({
        asset: { type: AssetType.Other, originalFileName: originalName, libraryScope: LibraryScope.Design },
      });
      await expect(
        sut.prepareUploadAsset(authStub.user1, { ...dto, libraryScope: LibraryScope.Personal }, file),
      ).rejects.toBeInstanceOf(BadRequestException);

      const asset = AssetFactory.from({ originalFileName: originalName, originalPath, type: AssetType.Other }).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForOriginal.mockResolvedValue(asset);
      await expect(sut.downloadOriginal(authStub.admin, asset.id, {})).resolves.toMatchObject({
        fileName: originalName,
        contentType: originalName.endsWith('.wav') ? 'audio/wav' : 'application/octet-stream',
        attachment: true,
      });
    },
  );
  describe('fonts (FL-1359)', runMovedSuite_3);
  function runMovedSuite_3() {
    const font = {
      ...fileStub.livePhotoStill,
      originalPath: '/data/upload/user/aa/bb/file.ttf',
      originalName: 'Lodge.ttf',
    };
    const sfnt = Buffer.from('0001000000120100', 'hex');

    it('publishes a real font in Boards as an "other" item', async () => {
      mocks.storage.readFile.mockResolvedValue(sfnt);
      const prepared = await sut.prepareUploadAsset(
        authStub.user1,
        { ...createDto, filename: 'Lodge.ttf', libraryScope: LibraryScope.Design },
        font,
      );
      expect(prepared.asset).toMatchObject({ type: AssetType.Other, libraryScope: LibraryScope.Design });
    });

    it('refuses a file that only has a font’s name', async () => {
      mocks.storage.readFile.mockResolvedValue(Buffer.from('MZ\u{90}\0\u{3}\0\0\0', 'latin1'));
      await expect(
        sut.prepareUploadAsset(authStub.user1, { ...createDto, libraryScope: LibraryScope.Design }, font),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([LibraryScope.Personal, LibraryScope.Both, undefined])(
      'refuses a font in %s scope',
      async (libraryScope) => {
        mocks.storage.readFile.mockResolvedValue(sfnt);
        await expect(
          sut.prepareUploadAsset(authStub.user1, { ...createDto, libraryScope }, font),
        ).rejects.toBeInstanceOf(BadRequestException);
      },
    );
  }
  describe('checksum preflight lookup (getUploadAssetIdByChecksum)', runMovedSuite_4);
  function runMovedSuite_4() {
    registerCases([
      [
        'returns undefined when no checksum header is provided',
        async () => {
          await expect(sut.getUploadAssetIdByChecksum(authStub.admin)).resolves.toBeUndefined();
        },
      ],
    ]);
    it.each([undefined, file1.toString('hex')])(
      'refuses checksum preflight when a link forbids uploads: %s',
      async (checksum) => {
        const auth = AuthFactory.from().sharedLink({ allowUpload: false }).build();
        mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue('private-library-id');
        await expect(sut.getUploadAssetIdByChecksum(auth, checksum)).rejects.toBeInstanceOf(UnauthorizedException);
        expect(mocks.asset.getUploadAssetIdByChecksum).not.toHaveBeenCalled();
      },
    );

    it('lets upload-enabled links continue without exposing owner-wide duplicate ids', async () => {
      const auth = AuthFactory.from().sharedLink({ allowUpload: true }).build();
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue('private-library-id');
      await expect(sut.getUploadAssetIdByChecksum(auth, file1.toString('hex'))).resolves.toBeUndefined();
      expect(mocks.asset.getUploadAssetIdByChecksum).not.toHaveBeenCalled();
    });

    registerCases([
      [
        'returns undefined when no asset matches the supplied checksum',
        async () => {
          await expect(sut.getUploadAssetIdByChecksum(authStub.admin, file1.toString('hex'))).resolves.toBeUndefined();
          expect(mocks.asset.getUploadAssetIdByChecksum).toHaveBeenCalledWith(authStub.admin.user.id, file1);
        },
      ],
    ]);
    it('answers a Locked duplicate as hidden before the file is sent', async () => {
      mocks.asset.getByChecksums.mockResolvedValue([
        {
          id: 'locked-asset',
          checksum: file1,
          deletedAt: null,
          status: AssetStatus.Active,
          originalPath: '/data/upload/locked-asset',
          libraryId: null,
          isExternal: false,
        },
      ]);
      await expect(sut.getUploadAssetIdByChecksum(authStub.admin, file1.toString('hex'))).resolves.toEqual({
        id: '00000000-0000-0000-0000-000000000000',
        status: AssetMediaStatus.DUPLICATE,
      });
      expect(mocks.asset.getByChecksums).toHaveBeenCalledWith(authStub.admin.user.id, [file1], {
        lockedOwnerId: authStub.admin.user.id,
      });
    });

    it('matches a SHA-1 header against the SHA-256 it was recorded for', async () => {
      const sha256 = Buffer.from('b'.repeat(64), 'hex');
      mocks.forkSchema.getChecksumTranslations.mockResolvedValue([{ sha1: file1, checksum: sha256 }]);
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue('asset-id');
      await expect(sut.getUploadAssetIdByChecksum(authStub.admin, file1.toString('hex'))).resolves.toEqual({
        id: 'asset-id',
        status: AssetMediaStatus.DUPLICATE,
      });
      expect(mocks.forkSchema.getChecksumTranslations).toHaveBeenCalledWith(authStub.admin.user.id, [file1]);
      expect(mocks.asset.getUploadAssetIdByChecksum).toHaveBeenCalledWith(authStub.admin.user.id, sha256);
    });

    {
      it.each(['hex', 'base64'] as const)(
        'identifies an existing duplicate asset by %s-encoded checksum',
        async (encoding) => {
          mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue('asset-id');
          await expect(sut.getUploadAssetIdByChecksum(authStub.admin, file1.toString(encoding))).resolves.toEqual({
            id: 'asset-id',
            status: AssetMediaStatus.DUPLICATE,
          });
          expect(mocks.asset.getUploadAssetIdByChecksum).toHaveBeenCalledWith(authStub.admin.user.id, file1);
        },
      );
    }

    it('should hide duplicate checksum ids in hidden NSFW mode', async () => {
      const auth = { ...authStub.admin, hideNsfwAssets: true };

      await expect(sut.getUploadAssetIdByChecksum(auth, file1.toString('hex'))).resolves.toBeUndefined();

      expect(mocks.asset.getUploadAssetIdByChecksum).toHaveBeenCalledWith(auth.user.id, file1, { excludeNsfw: true });
    });
  }
  describe('upload extension validation (canUploadFile)', runMovedSuite_5);
  function runMovedSuite_5() {
    registerCases([
      [
        'rejects unauthenticated upload checks with UnauthorizedException',
        () => {
          expect(() => sut.canUploadFile(uploadFile.nullAuth)).toThrow(UnauthorizedException);
        },
      ],
    ]);

    {
      {
        {
          {
            describe.each(extensionMatrix)('$label ($fieldName)', ({ fieldName, valid, invalid }) => {
              it.each(valid)('accepts %s files', (ext) => {
                expect(sut.canUploadFile(uploadFile.filename(fieldName, `asset${ext}`))).toBe(true);
              });
              it.each(invalid)('rejects %s files', (ext) => {
                expect(() => sut.canUploadFile(uploadFile.filename(fieldName, `asset${ext}`))).toThrow(
                  BadRequestException,
                );
              });
              it('keeps supported and rejected extension tables alphabetically sorted', () => {
                expect(valid).toEqual(valid.toSorted());
                expect(invalid).toEqual(invalid.toSorted());
              });
            });
          }
        }
      }
    }

    registerCases([
      [
        'uses the explicit body filename in preference to the multipart path filename',
        () => {
          const badPathName = 'invalid-file-name';
          expect(() => sut.canUploadFile(uploadFile.filename(UploadFieldName.ASSET_DATA, badPathName))).toThrow(
            BadRequestException,
          );
          expect(
            sut.canUploadFile(uploadFile.filename(UploadFieldName.ASSET_DATA, badPathName, { filename: 'video.mov' })),
          ).toBe(true);
        },
      ],
    ]);

    it("judges a sidecar by its own name, not the photo's (FL-2057)", () => {
      const body = { filename: 'glarus.nef' };
      expect(sut.canUploadFile(uploadFile.filename(UploadFieldName.SIDECAR_DATA, 'glarus.nef.xmp', body))).toEqual(
        true,
      );
      expect(() =>
        sut.canUploadFile(uploadFile.filename(UploadFieldName.SIDECAR_DATA, 'glarus.html', { filename: 'a.xmp' })),
      ).toThrowError(BadRequestException);
    });

    it.each(['.ttf', '.otf', '.ttc', '.otc', '.woff', '.woff2', '.dfont', '.pfb', '.pfa'])(
      'takes a %s font into Boards only (FL-1359)',
      (extension) => {
        const request = (body: Record<string, unknown>) =>
          uploadFile.filename(UploadFieldName.ASSET_DATA, `Lodge${extension}`, body);
        expect(sut.canUploadFile(request({ libraryScope: 'design' }))).toEqual(true);
        for (const body of [{}, { libraryScope: 'personal' }, { libraryScope: 'both' }]) {
          expect(() => sut.canUploadFile(request(body))).toThrowError(BadRequestException);
        }
      },
    );

    it('refuses a font as a sidecar or a profile picture (FL-1359)', () => {
      for (const fieldName of [UploadFieldName.SIDECAR_DATA, UploadFieldName.PROFILE_DATA]) {
        expect(() =>
          sut.canUploadFile(uploadFile.filename(fieldName, 'Lodge.ttf', { libraryScope: 'design' })),
        ).toThrowError(BadRequestException);
      }
    });

    it('refuses a photo or video while new uploads are paused, but not a profile picture (FL-538)', () => {
      const paused = { ...authStub.admin, user: { ...authStub.admin.user, uploadsPaused: true } };
      const request = (fieldName: UploadFieldName, name: string) => ({
        ...uploadFile.filename(fieldName, name),
        auth: paused,
      });
      expect(() => sut.canUploadFile(request(UploadFieldName.ASSET_DATA, 'photo.jpg'))).toThrowError(
        ForbiddenException,
      );
      expect(sut.canUploadFile(request(UploadFieldName.PROFILE_DATA, 'me.jpg'))).toEqual(true);
    });
  }
  describe('upload destination naming (getUploadFilename / getUploadFolder)', runMovedSuite_6);
  function runMovedSuite_6() {
    registerCases([
      [
        'rejects unauthenticated callers when resolving upload filename or folder',
        () => {
          expect(() => sut.getUploadFilename(uploadFile.nullAuth)).toThrow(UnauthorizedException);
          expect(() => sut.getUploadFolder(uploadFile.nullAuth)).toThrow(UnauthorizedException);
        },
      ],
    ]);
    {
      it.each([
        { field: UploadFieldName.ASSET_DATA, input: 'image.jpg', expected: 'random-uuid.jpg', label: 'asset upload' },
        {
          field: UploadFieldName.SIDECAR_DATA,
          input: 'image.html',
          expected: 'random-uuid.xmp',
          label: 'sidecar upload',
        },
        {
          field: UploadFieldName.PROFILE_DATA,
          input: 'image.jpg',
          expected: 'random-uuid.jpg',
          label: 'profile upload',
        },
        {
          field: UploadFieldName.ASSET_DATA,
          input: '.jpg',
          expected: 'random-uuid.jpg',
          label: 'extension-only filename',
        },
      ])('computes $expected for $label', ({ field, input, expected }) => {
        expect(sut.getUploadFilename(uploadFile.filename(field, input))).toBe(expected);
      });
    }
    {
      it.each([
        { field: UploadFieldName.PROFILE_DATA, expectedDir: '/data/profile/admin_id', label: 'profile uploads' },
        { field: UploadFieldName.ASSET_DATA, expectedDir: '/data/upload/admin_id/ra/nd', label: 'media uploads' },
      ])('creates and returns $expectedDir for $label', ({ field, expectedDir }) => {
        expect(sut.getUploadFolder(uploadFile.filename(field, 'image.jpg'))).toEqual(
          expect.stringContaining(expectedDir),
        );
        expect(mocks.storage.mkdirSync).toHaveBeenCalledWith(expect.stringContaining(expectedDir));
      });
    }
  }
  describe('Live Photo upload commit', runMovedSuite_7);
  function runMovedSuite_7() {
    const auth = authStub.user1;
    let committed: boolean;
    beforeEach(runHook_1);
    function runHook_1() {
      committed = false;
      const liveVideoAsset = getForAsset(AssetFactory.from({ type: AssetType.Video }).owner(auth.user).build());
      mocks.asset.getById.mockResolvedValue(liveVideoAsset);
      mocks.asset.create.mockResolvedValue(assetEntity);
      Object.assign(mocks.asset, {
        createLivePhotoUpload: vitest.fn(() =>
          tryPromise(() => {
            committed = true;
            return { asset: assetEntity, hiddenId: 'motion', lockedIds: [] };
          }),
        ),
      });
    }

    it('lets an upload link choose nothing of its owner: no live photo video, favourite or visibility', async () => {
      const visitor = AuthFactory.from().sharedLink({ allowUpload: true }).build();
      for (const visibility of [AssetVisibility.Locked, AssetVisibility.Hidden, AssetVisibility.Archive]) {
        await expect(
          sut.prepareUploadAsset(
            visitor,
            { ...createDto, livePhotoVideoId: 'motion', isFavorite: true, visibility },
            fileStub.livePhotoStill,
          ),
        ).resolves.toMatchObject({
          asset: { livePhotoVideoId: undefined, isFavorite: false, visibility: AssetVisibility.Timeline },
          lock: undefined,
        });
      }
    });

    it('never writes a visitor’s metadata', async () => {
      const visitor = AuthFactory.from().sharedLink({ allowUpload: true }).build();
      mocks.sharedLink.addAssets.mockResolvedValue([] as never);
      await sut.finishUploadAsset(
        visitor,
        { ...createDto, metadata: [{ key: 'ml-enrichment', value: { nsfwDetection: {} } }] },
        fileStub.livePhotoStill,
        assetEntity,
        undefined,
        { preparedFile: true },
      );
      expect(mocks.asset.upsertMetadata).not.toHaveBeenCalled();
    });

    it('prepares the still without hiding or announcing the motion before publication', async () => {
      await sut.prepareUploadAsset(auth, { ...createDto, livePhotoVideoId: 'motion' }, fileStub.livePhotoStill);
      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
      expect(mocks.asset.create).not.toHaveBeenCalled();
    });

    it('does not hide or announce the motion when asset publication fails', async () => {
      mocks.asset.create.mockRejectedValue(new Error('publication failed'));
      Object.assign(mocks.asset, {
        createLivePhotoUpload: vitest.fn().mockRejectedValue(new Error('publication failed')),
      });
      await expect(
        sut.uploadAsset(auth, { ...createDto, livePhotoVideoId: 'motion' }, fileStub.livePhotoStill),
      ).rejects.toThrow();
      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetHide', expect.anything());
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: [fileStub.livePhotoStill.originalPath, undefined] },
      });
    });

    it('emits the motion hide only after the repository commits the still and motion', async () => {
      mocks.event.emit.mockImplementation((...[name]) =>
        tryPromise(() => {
          if (name === 'AssetHide') expect(committed).toBe(true);
        }),
      );
      await sut.uploadAsset(auth, { ...createDto, livePhotoVideoId: 'motion' }, fileStub.livePhotoStill);
      expect(mocks.asset.createLivePhotoUpload).toHaveBeenCalledWith(
        expect.objectContaining({ livePhotoVideoId: 'motion' }),
        undefined,
      );
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetHide', { assetId: 'motion', userId: auth.user.id });
    });

    it('preserves checksum-duplicate responses without hiding the requested motion', async () => {
      const error = Object.assign(new Error('duplicate'), { constraint_name: 'UQ_assets_owner_checksum' });
      mocks.asset.create.mockRejectedValue(error);
      Object.assign(mocks.asset, { createLivePhotoUpload: vitest.fn().mockRejectedValue(error) });
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue('existing');
      await expect(
        sut.uploadAsset(auth, { ...createDto, livePhotoVideoId: 'motion' }, fileStub.livePhotoStill),
      ).resolves.toEqual({ id: 'existing', status: AssetMediaStatus.DUPLICATE });
      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetHide', expect.anything());
    });

    it('passes the explicit Locked decision through without requiring a PIN and follows up after commit', async () => {
      Object.assign(mocks.asset, {
        createLivePhotoUpload: vitest.fn(() =>
          tryPromise(() => {
            committed = true;
            return { asset: assetEntity, hiddenId: 'motion', lockedIds: ['id_1', 'motion'] };
          }),
        ),
      });
      mocks.person.getMissingThumbnailsForAssets.mockResolvedValue([]);
      mocks.user.getLockedProfileImageSources.mockResolvedValue([]);
      mocks.event.emit.mockImplementation(() =>
        tryPromise(() => {
          expect(committed).toBe(true);
        }),
      );
      await sut.uploadAsset(
        auth,
        { ...createDto, livePhotoVideoId: 'motion', visibility: AssetVisibility.Locked },
        fileStub.livePhotoStill,
      );
      expect(mocks.asset.createLivePhotoUpload).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: AssetVisibility.Timeline }),
        { reason: AssetLockReason.Marked, lockedBy: auth.user.id },
      );
      expect(mocks.event.emit).toHaveBeenCalledWith('AssetLocked', { assetIds: ['id_1', 'motion'] });
    });

    it('cleans up the created asset row when finishUploadAsset throws after commit', async () => {
      mocks.event.emit.mockRejectedValueOnce(new Error('post-commit dispatch failed'));
      await expect(
        sut.uploadAsset(auth, { ...createDto, livePhotoVideoId: 'motion' }, fileStub.livePhotoStill),
      ).rejects.toThrow('post-commit dispatch failed');
      expect(mocks.asset.remove).toHaveBeenCalledWith({ id: assetEntity.id });
    });
  }
  describe('repairedPhotoFor (FL-1472)', runMovedSuite_8);
  function runMovedSuite_8() {
    it('finds the owner’s own Locked repaired photo, for the owner’s restore', async () => {
      mocks.asset.getRepairedByOriginal.mockResolvedValue('locked-repaired');
      await expect(sut.repairedPhotoFor('owner-id', [file1])).resolves.toEqual({ id: 'locked-repaired' });
      expect(mocks.asset.getRepairedByOriginal).toHaveBeenCalledWith('owner-id', [file1], {
        lockedOwnerId: 'owner-id',
      });
    });
  }
  describe('canSeeUploadResult (FL-1472)', runMovedSuite_9);
  function runMovedSuite_9() {
    it('asks for the photo even when the session has no filters, so Locked media stays out', async () => {
      mocks.asset.isVisibleToUploader.mockResolvedValue(false);
      await expect(sut.canSeeUploadResult(authStub.user1, 'locked-asset')).resolves.toBe(false);
      expect(mocks.asset.isVisibleToUploader).toHaveBeenCalledWith(authStub.user1.user.id, 'locked-asset', {});
    });

    it('never shows a shared link the photo', async () => {
      await expect(sut.canSeeUploadResult({ ...authStub.user1, sharedLink: {} } as never, 'asset')).resolves.toBe(
        false,
      );
      expect(mocks.asset.isVisibleToUploader).not.toHaveBeenCalled();
    });
  }
  describe('a lost original (media health)', runMovedSuite_10);
  function runMovedSuite_10() {
    const lost = {
      id: 'lost-asset',
      checksum: file1,
      deletedAt: null as Date | null,
      status: AssetStatus.Active,
      originalPath: '/data/upload/user-id/aa/bb/IMG_0420.jpg',
      libraryId: null,
      isExternal: false,
    };
    const upload = {
      uuid: 'random-uuid',
      originalPath: '/data/upload/user-id/cc/dd/random-uuid.jpg',
      mimeType: 'image/jpeg',
      checksum: Buffer.from('sha256-of-the-file'),
      legacyChecksum: file1,
      originalName: 'IMG_0420.jpg',
      size: 42,
    };

    beforeEach(() => {
      mocks.asset.getByChecksums.mockResolvedValue([lost]);
      mocks.storage.checkFileExists.mockResolvedValue(false);
      mocks.storage.stat.mockImplementation(goneButMounted);
    });

    it('does not take an original on a drive that cannot answer for lost', async () => {
      mocks.storage.stat.mockRejectedValue(Object.assign(new Error('offline'), { code: 'EIO' }));
      await expect(
        sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: file1.toString('hex') }] }),
      ).resolves.toMatchObject({ results: [{ id: '1', action: AssetUploadAction.REJECT }] });
    });

    it('does not take an original on a media folder that is not mounted for lost', async () => {
      // Unmounted: the original and the folder's `.frameleaf` mount file both answer "no such file".
      mocks.storage.stat.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));
      await expect(
        sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: file1.toString('hex') }] }),
      ).resolves.toMatchObject({ results: [{ id: '1', action: AssetUploadAction.REJECT }] });
    });

    it('does not answer a checksum preflight with a duplicate', async () => {
      mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(lost.id);
      await expect(sut.getUploadAssetIdByChecksum(authStub.admin, file1.toString('hex'))).resolves.toBeUndefined();
    });

    it('accepts the file in the bulk upload check', async () => {
      await expect(
        sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: file1.toString('hex') }] }),
      ).resolves.toEqual({ results: [{ id: '1', action: AssetUploadAction.ACCEPT }] });
    });

    it('still rejects the file when another matching photo has its original', async () => {
      mocks.asset.getByChecksums.mockResolvedValue([lost, { ...lost, id: 'kept', originalPath: '/data/kept.jpg' }]);
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === '/data/kept.jpg'));
      await expect(
        sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: file1.toString('hex') }] }),
      ).resolves.toEqual({
        results: [
          {
            id: '1',
            action: AssetUploadAction.REJECT,
            reason: AssetRejectReason.DUPLICATE,
            assetId: 'kept',
            isTrashed: false,
          },
        ],
      });
    });

    it('restores the photo from the upload instead of creating another one', async () => {
      mocks.physicalFile.restoreLostOriginal.mockResolvedValue(true);
      await expect(sut.uploadAsset(authStub.admin, createDto, upload)).resolves.toEqual({
        id: lost.id,
        status: AssetMediaStatus.CREATED,
      });
      expect(mocks.asset.getByChecksums).toHaveBeenCalledWith(authStub.admin.user.id, [upload.checksum, file1]);
      expect(mocks.physicalFile.restoreLostOriginal).toHaveBeenCalledWith({
        assetId: lost.id,
        expectedOriginalPath: lost.originalPath,
        originalPath: upload.originalPath,
        sha1: file1,
        sha256: upload.checksum,
        sizeInBytes: 42,
        reason: 'restored_by_upload',
        finding: {
          evidence: { fixState: 'found-again' },
          steps: [{ step: 'put-back', outcome: 'ok' }],
        },
      });
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.FileDelete }));
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        { name: JobName.SidecarCheck, data: { id: lost.id, source: 'upload' } },
      ]);
    });

    it('records which device sent a lost original back, and that it was put back (FL-1337)', async () => {
      mocks.physicalFile.restoreLostOriginal.mockResolvedValue(true);
      mocks.session.getByUserId.mockResolvedValue([
        { id: 'other', deviceOS: 'macOS', deviceType: 'Chrome' },
        { id: 'session-1', deviceOS: 'iOS', deviceType: 'iPhone15,2' },
      ] as never);
      const auth = { ...authStub.admin, session: { id: 'session-1', hasElevatedPermission: false } };

      await sut.uploadAsset(auth, createDto, upload);

      expect(mocks.session.getByUserId).toHaveBeenCalledWith(authStub.admin.user.id);
      expect(mocks.physicalFile.restoreLostOriginal).toHaveBeenCalledWith(
        expect.objectContaining({
          finding: {
            evidence: { fixState: 'found-again' },
            steps: [
              { step: 'asked-phones', outcome: 'ok', facts: { device: 'iPhone15,2' } },
              { step: 'put-back', outcome: 'ok' },
            ],
          },
        }),
      );
    });

    it('names the device by its system when the app sent no model (FL-1337)', async () => {
      mocks.physicalFile.restoreLostOriginal.mockResolvedValue(true);
      mocks.session.getByUserId.mockResolvedValue([{ id: 'session-1', deviceOS: 'Android', deviceType: '' }] as never);
      const auth = { ...authStub.admin, session: { id: 'session-1', hasElevatedPermission: false } };

      await sut.uploadAsset(auth, createDto, upload);

      expect(mocks.physicalFile.restoreLostOriginal).toHaveBeenLastCalledWith(
        expect.objectContaining({
          finding: expect.objectContaining({
            steps: [{ step: 'asked-phones', outcome: 'ok', facts: { device: 'Android' } }, expect.anything()],
          }),
        }),
      );
    });

    it.each([
      ['a browser', { id: 'session-1', deviceOS: 'macOS', deviceType: 'Chrome' }, true],
      ['an API key', undefined, false],
    ])('writes only the put-back for an upload from %s (FL-1337)', async (_name, row, hasSession) => {
      mocks.physicalFile.restoreLostOriginal.mockResolvedValue(true);
      mocks.session.getByUserId.mockResolvedValue((row ? [row] : []) as never);
      const auth = {
        ...authStub.admin,
        session: hasSession ? { id: 'session-1', hasElevatedPermission: false } : undefined,
      };

      await sut.uploadAsset(auth, createDto, upload);

      expect(mocks.physicalFile.restoreLostOriginal).toHaveBeenLastCalledWith(
        expect.objectContaining({
          finding: { evidence: { fixState: 'found-again' }, steps: [{ step: 'put-back', outcome: 'ok' }] },
        }),
      );
    });

    it('repairs a hidden photo but answers like a hidden duplicate, without its id', async () => {
      // NSFW privacy mode hides the photo from this session.
      const locked = { ...AuthFactory.create(), hideNsfwAssets: true };
      mocks.asset.getByChecksums.mockImplementation((_owner, _checksums, options) =>
        Promise.resolve(options ? [] : [lost]),
      );
      mocks.physicalFile.restoreLostOriginal.mockResolvedValue(true);
      await expect(sut.uploadAsset(locked, createDto, upload)).resolves.toEqual({
        id: '00000000-0000-0000-0000-000000000000',
        status: AssetMediaStatus.DUPLICATE,
      });
      // Looked up without the session's hidden-content filter, so the Locked photo was found and repaired.
      expect(mocks.asset.getByChecksums).toHaveBeenCalledWith(locked.user.id, [upload.checksum, file1]);
      expect(mocks.physicalFile.restoreLostOriginal).toHaveBeenCalledWith(
        expect.objectContaining({ assetId: lost.id, originalPath: upload.originalPath }),
      );
      expect(mocks.asset.create).not.toHaveBeenCalled();
    });

    it('never restores a photo removed as a duplicate (in the Trash)', async () => {
      mocks.asset.getByChecksums.mockResolvedValue([{ ...lost, deletedAt: new Date(), status: AssetStatus.Trashed }]);
      mocks.asset.create.mockResolvedValue(assetEntity);
      await sut.uploadAsset(authStub.admin, createDto, upload);
      expect(mocks.physicalFile.restoreLostOriginal).not.toHaveBeenCalled();
      expect(mocks.asset.create).toHaveBeenCalled();
    });

    describe('while the account lets uploads bring photos back from the Trash (FL-556)', () => {
      const trashed = { ...lost, deletedAt: new Date(), status: AssetStatus.Trashed };
      const open = () =>
        mocks.user.getMetadata.mockResolvedValue([
          {
            key: UserMetadataKey.Preferences,
            value: { trash: { reuploadUntil: new Date(Date.now() + 60_000).toISOString() } },
          },
        ] as never);

      beforeEach(() => {
        mocks.asset.getByChecksums.mockResolvedValue([trashed]);
        mocks.trash.restoreAll.mockResolvedValue([trashed.id]);
      });

      it('brings the photo back and drops the upload when the photo still has its file', async () => {
        open();
        mocks.storage.checkFileExists.mockResolvedValue(true);
        await expect(sut.uploadAsset(authStub.admin, createDto, upload)).resolves.toEqual({
          id: trashed.id,
          status: AssetMediaStatus.CREATED,
        });
        expect(mocks.trash.restoreAll).toHaveBeenCalledWith([trashed.id], authStub.admin, expect.any(Function));
        expect(mocks.event.emit).toHaveBeenCalledWith('AssetRestoreAll', {
          assetIds: [trashed.id],
          userId: authStub.admin.user.id,
        });
        expect(mocks.physicalFile.restoreLostOriginal).not.toHaveBeenCalled();
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.FileDelete,
          data: { files: [upload.originalPath] },
        });
        expect(mocks.asset.create).not.toHaveBeenCalled();
      });

      it('also puts the upload back as its file when the photo had lost it', async () => {
        open();
        mocks.storage.checkFileExists.mockResolvedValue(false);
        mocks.storage.stat.mockImplementation(goneButMounted);
        mocks.physicalFile.restoreLostOriginal.mockResolvedValue(true);
        await expect(sut.uploadAsset(authStub.admin, createDto, upload)).resolves.toEqual({
          id: trashed.id,
          status: AssetMediaStatus.CREATED,
        });
        expect(mocks.physicalFile.restoreLostOriginal).toHaveBeenCalledWith(
          expect.objectContaining({ assetId: trashed.id, originalPath: upload.originalPath }),
        );
        expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.FileDelete }));
      });

      it('accepts the file in the bulk upload check', async () => {
        open();
        await expect(
          sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: file1.toString('hex') }] }),
        ).resolves.toEqual({ results: [{ id: '1', action: AssetUploadAction.ACCEPT }] });
      });

      it('leaves the Trash alone once the window has closed', async () => {
        mocks.user.getMetadata.mockResolvedValue([
          {
            key: UserMetadataKey.Preferences,
            value: { trash: { reuploadUntil: new Date(Date.now() - 1).toISOString() } },
          },
        ] as never);
        mocks.storage.checkFileExists.mockResolvedValue(true);
        await expect(
          sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: file1.toString('hex') }] }),
        ).resolves.toEqual({
          results: [
            {
              id: '1',
              action: AssetUploadAction.REJECT,
              reason: AssetRejectReason.DUPLICATE,
              assetId: trashed.id,
              isTrashed: true,
            },
          ],
        });
        expect(mocks.trash.restoreAll).not.toHaveBeenCalled();
      });

      it('never touches photos awaiting removal, or a Trash photo whose bytes a live photo already has', async () => {
        open();
        mocks.asset.getByChecksums.mockResolvedValue([
          { ...trashed, status: AssetStatus.Deleted },
          { ...lost, id: 'live', originalPath: '/data/live.jpg' },
        ]);
        mocks.asset.create.mockResolvedValue(assetEntity);
        await sut.uploadAsset(authStub.admin, createDto, upload);
        expect(mocks.trash.restoreAll).not.toHaveBeenCalled();
      });
    });

    describe('a damaged original whose finding asks for a re-upload (FL-1472)', () => {
      beforeEach(() => {
        mocks.storage.checkFileExists.mockResolvedValue(true);
        mocks.asset.getReuploadWanted.mockResolvedValue(new Set([lost.id]));
      });

      it('accepts the file in the bulk upload check', async () => {
        await expect(
          sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: file1.toString('hex') }] }),
        ).resolves.toEqual({ results: [{ id: '1', action: AssetUploadAction.ACCEPT }] });
        expect(mocks.asset.getReuploadWanted).toHaveBeenCalledWith([lost.id]);
      });

      it('does not answer a checksum preflight with a duplicate', async () => {
        mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(lost.id);
        await expect(sut.getUploadAssetIdByChecksum(authStub.admin, file1.toString('hex'))).resolves.toBeUndefined();
      });

      it('hands the upload to Library care, which puts it in the damaged file’s place', async () => {
        await expect(sut.uploadAsset(authStub.admin, createDto, upload)).resolves.toEqual({
          id: lost.id,
          status: AssetMediaStatus.CREATED,
        });
        // moved first into the hidden Library care folder, which no clean-up touches before the job runs
        const pending = vi.mocked(mocks.storage.rename).mock.calls[0];
        expect(pending[0]).toBe(upload.originalPath);
        expect(pending[1]).toMatch(/\/\.library-care\/lost-asset-pending-.+\.jpg$/);
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.MediaHealthPutBackUpload,
          data: { id: lost.id, path: pending[1] },
        });
        expect(mocks.physicalFile.restoreLostOriginal).not.toHaveBeenCalled();
        expect(mocks.asset.create).not.toHaveBeenCalled();
        // the job owns the upload now: it is not deleted here
        expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.FileDelete }));
      });

      it('moves the upload back out of the Library care folder when its job cannot be queued', async () => {
        mocks.job.queue.mockRejectedValueOnce(new Error('queue unavailable'));
        await expect(sut.uploadAsset(authStub.admin, createDto, upload)).rejects.toThrow();
        const [moved, back] = vi.mocked(mocks.storage.rename).mock.calls;
        expect(moved[0]).toBe(upload.originalPath);
        expect(back).toEqual([moved[1], upload.originalPath]);
      });

      it('still rejects the file when the damaged file is not asked to be replaced', async () => {
        mocks.asset.getReuploadWanted.mockResolvedValue(new Set());
        await expect(
          sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: file1.toString('hex') }] }),
        ).resolves.toMatchObject({ results: [{ id: '1', action: AssetUploadAction.REJECT, assetId: lost.id }] });
      });
    });

    it('hands the true original of a repaired photo to Library care instead of creating a second photo (FL-1472)', async () => {
      // the repair gave the photo a checksum of its own, so these bytes match nothing by checksum
      mocks.asset.getByChecksums.mockResolvedValue([]);
      mocks.asset.getRepairedByOriginal.mockResolvedValue('repaired-asset');
      await expect(sut.uploadAsset(authStub.admin, createDto, upload)).resolves.toEqual({
        id: 'repaired-asset',
        status: AssetMediaStatus.CREATED,
      });
      // the owner's own Locked photos are looked for too; only the answer is filtered for the session
      expect(mocks.asset.getRepairedByOriginal).toHaveBeenCalledWith(authStub.admin.user.id, [upload.checksum, file1], {
        lockedOwnerId: authStub.admin.user.id,
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.MediaHealthPutBackUpload,
        data: { id: 'repaired-asset', path: expect.stringContaining('/.library-care/repaired-asset-pending-') },
      });
      expect(mocks.asset.create).not.toHaveBeenCalled();
    });

    it('hashes for the SHA-1 only for an owner with a SHA-1-only repair (FL-1472)', async () => {
      mocks.asset.getByChecksums.mockResolvedValue([]);
      mocks.asset.hasSha1OnlyRepairs.mockResolvedValue(true);
      const sha1 = Buffer.alloc(20, 4);
      mocks.crypto.hashFileDigests.mockResolvedValue({ sha1, sha256: upload.checksum, sizeInBytes: 42 } as never);
      mocks.asset.getRepairedByOriginal.mockResolvedValue('repaired-asset');
      const { legacyChecksum: _legacy, ...sha256Only } = upload;

      await expect(sut.uploadAsset(authStub.admin, createDto, sha256Only)).resolves.toMatchObject({
        id: 'repaired-asset',
      });
      expect(mocks.asset.getRepairedByOriginal).toHaveBeenCalledWith(
        authStub.admin.user.id,
        [upload.checksum, sha1],
        expect.anything(),
      );
    });

    it('never answers for a hidden repaired photo with another one’s visibility (FL-1472)', async () => {
      mocks.asset.getByChecksums.mockResolvedValue([]);
      // unfiltered: the hidden photo; filtered for this session: a different, visible one
      mocks.asset.getRepairedByOriginal.mockResolvedValueOnce('hidden-asset').mockResolvedValueOnce('other-asset');
      const auth = { ...authStub.admin, user: { ...authStub.admin.user } };
      vi.spyOn(sut as any, 'getDuplicateCheckOptions').mockReturnValue({ excludeNsfw: true });
      await expect(sut.uploadAsset(auth, createDto, upload)).resolves.toEqual({
        id: '00000000-0000-0000-0000-000000000000',
        status: AssetMediaStatus.DUPLICATE,
      });
    });

    it('uploads normally when the photo changed before it could be restored', async () => {
      mocks.physicalFile.restoreLostOriginal.mockResolvedValue(false);
      mocks.asset.create.mockResolvedValue(assetEntity);
      await expect(sut.uploadAsset(authStub.admin, createDto, upload)).resolves.toMatchObject({
        status: AssetMediaStatus.CREATED,
      });
      expect(mocks.asset.create).toHaveBeenCalled();
    });
  }
  describe('asset upload pipeline (uploadAsset)', runMovedSuite_11);
  function runMovedSuite_11() {
    describe('guarded publication', () => {
      const file = {
        uuid: 'extracted-upload',
        originalPath: '/data/upload/user1/extracted.jpeg',
        checksum: Buffer.alloc(32, 1),
        legacyChecksum: Buffer.alloc(20, 2),
        originalName: 'restored.jpeg',
        size: 42,
      };
      const transaction = {} as Transaction<DB>;
      const physicalFile = { id: 'physical-original', path: '/data/library/shared.jpeg' };
      const publish =
        (locked: boolean): AssetUploadPublication =>
        (create) =>
          create(transaction, locked);

      beforeEach(() => {
        mocks.crypto.randomUUID.mockReturnValue('planned-asset');
        mocks.asset.create.mockResolvedValue({
          ...assetEntity,
          id: 'planned-asset',
          ownerId: authStub.user1.user.id,
          originalPath: file.originalPath,
        });
        mocks.physicalFile.linkUploadedOriginal.mockResolvedValue({ physicalFile, linked: true } as never);
      });

      it('finishes file preparation before the final privacy decision and publishes its receipt before effects', async () => {
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<{ path: string; identity: string }>();
        const proof = { path: physicalFile.path, identity: 'stable-original' };
        let locked = false;
        let receiptCommitted = false;
        mocks.physicalFile.proveStoredCopy.mockImplementationOnce(() => {
          entered.resolve();
          return resume.promise;
        });
        const publication = vi.fn<AssetUploadPublication>(async (create) => {
          const asset = await create(transaction, locked);
          expect(mocks.job.queue).not.toHaveBeenCalled();
          expect(mocks.event.emit).not.toHaveBeenCalled();
          receiptCommitted = true;
          return asset;
        });
        mocks.event.emit.mockImplementation(() =>
          tryPromise(() => {
            expect(receiptCommitted).toBe(true);
          }),
        );
        const uploading = sut.uploadAsset(authStub.user1, createDto, file, undefined, publication);
        try {
          await entered.promise;
          expect(mocks.storage.utimes).toHaveBeenCalledTimes(1);
          expect(publication).not.toHaveBeenCalled();
          expect(mocks.asset.create).not.toHaveBeenCalled();
          // The retained source became private while shared-file hashing was in flight.
          locked = true;
        } finally {
          resume.resolve(proof);
        }
        await expect(uploading).resolves.toEqual({ id: 'planned-asset', status: AssetMediaStatus.CREATED });
        expect(mocks.asset.create).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: 'planned-asset', visibility: AssetVisibility.Timeline }),
          { reason: AssetLockReason.Marked, lockedBy: authStub.user1.user.id },
          transaction,
        );
        expect(mocks.asset.upsertExif).toHaveBeenCalledExactlyOnceWith(
          { exif: { assetId: 'planned-asset', fileSizeInByte: file.size }, lockedPropertiesBehavior: 'override' },
          transaction,
        );
        expect(mocks.physicalFile.proveStoredCopy).toHaveBeenCalledTimes(1);
        expect(mocks.physicalFile.linkUploadedOriginal).toHaveBeenCalledExactlyOnceWith(
          'planned-asset',
          { checksum: file.checksum, sizeInBytes: file.size },
          expect.objectContaining({ verify: expect.any(Function), identify: expect.any(Function) }),
          { transaction, proof },
        );
        expect(mocks.physicalFile.linkUploadedOriginal.mock.calls[0][2].untrash).toBeUndefined();
        expect(mocks.storage.utimes).toHaveBeenCalledTimes(1);
        expect(mocks.forkSchema.recordAssetChecksums).toHaveBeenCalledExactlyOnceWith({
          assetId: 'planned-asset',
          sha1: file.legacyChecksum,
          sha256: file.checksum,
          sizeInBytes: file.size,
          path: physicalFile.path,
          source: 'upload',
        });
        expect(mocks.event.emit).toHaveBeenCalledExactlyOnceWith(
          'AssetCreate',
          expect.objectContaining({
            asset: expect.objectContaining({
              originalPath: physicalFile.path,
              physicalOriginalFileId: physicalFile.id,
            }),
            file,
          }),
        );
        expect(mocks.job.queueUpload).toHaveBeenCalledExactlyOnceWith(
          { name: JobName.AssetExtractMetadata, data: { id: 'planned-asset', source: 'upload' } },
          { ownerId: authStub.user1.user.id, origin: 'computer', label: null, count: 1 },
        );
      });

      it.each([undefined, AssetVisibility.Locked])(
        'keeps the final public decision without removing explicit %s privacy',
        async (visibility) => {
          await sut.uploadAsset(authStub.user1, { ...createDto, visibility }, file, undefined, publish(false));
          expect(mocks.asset.create).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'planned-asset', visibility: AssetVisibility.Timeline }),
            visibility ? { reason: AssetLockReason.Marked, lockedBy: authStub.user1.user.id } : undefined,
            transaction,
          );
          expect(mocks.asset.unlock).not.toHaveBeenCalled();
        },
      );

      it("keeps the uploader's zone, so a file with no date of its own is dated in it (FL-2055)", async () => {
        await sut.uploadAsset(
          authStub.user1,
          { ...createDto, timeZone: 'America/Edmonton' },
          file,
          undefined,
          publish(false),
        );
        expect(mocks.asset.upsertExif).toHaveBeenCalledExactlyOnceWith(
          {
            exif: { assetId: 'planned-asset', fileSizeInByte: file.size, timeZone: 'America/Edmonton' },
            lockedPropertiesBehavior: 'override',
          },
          transaction,
        );
      });

      it.each([
        ['a phone', { id: 'token-id', deviceOS: 'iOS', deviceType: 'iPhone15,2' }, 'phone', 'iPhone15,2'],
        ['a browser', { id: 'token-id', deviceOS: 'macOS', deviceType: 'Chrome' }, 'computer', 'Chrome'],
      ])('puts an upload from %s in its device run (FL-1459)', async (_, session, origin, label) => {
        mocks.session.getByUserId.mockResolvedValue([session] as never);
        await sut.uploadAsset(authStub.user1, createDto, file, undefined, publish(false));
        expect(mocks.job.queueUpload).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: JobName.AssetExtractMetadata }),
          {
            ownerId: authStub.user1.user.id,
            origin,
            label,
            count: 1,
          },
        );
      });

      it('names an app upload by its API key (FL-1459)', async () => {
        mocks.apiKey.getById.mockResolvedValue({ name: 'Photo importer' } as never);
        await sut.uploadAsset(
          { user: authStub.user1.user, apiKey: { id: 'key-1', permissions: [] } },
          createDto,
          file,
          undefined,
          publish(false),
        );
        expect(mocks.job.queueUpload).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ origin: 'client', label: 'Photo importer' }),
        );
      });

      it('keeps its extracted copy when adoption does not select a shared file', async () => {
        mocks.physicalFile.linkUploadedOriginal.mockResolvedValue({
          physicalFile: { ...physicalFile, path: file.originalPath },
          linked: false,
        } as never);
        await sut.uploadAsset(authStub.user1, createDto, file, undefined, publish(false));
        expect(mocks.job.queue.mock.calls.some(([job]) => job.name === JobName.FileDelete)).toBe(false);
        expect(mocks.physicalFile.proveStoredCopy).toHaveBeenCalledTimes(1);
        expect(mocks.physicalFile.linkUploadedOriginal).toHaveBeenCalledTimes(1);
      });

      it('does not repair an existing public original before the guard and preserves checksum duplicate responses', async () => {
        const repair = vi.spyOn(sut, 'restoreLostOriginal').mockResolvedValue({
          id: 'appeared-during-preparation',
          visible: true,
          fileUsed: true,
        });
        mocks.asset.create.mockRejectedValue(
          Object.assign(new Error('duplicate'), { constraint_name: ASSET_CHECKSUM_CONSTRAINT }),
        );
        mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue('appeared-during-preparation');
        await expect(sut.uploadAsset(authStub.user1, createDto, file, undefined, publish(true))).resolves.toEqual({
          id: 'appeared-during-preparation',
          status: AssetMediaStatus.DUPLICATE,
        });
        expect(repair).not.toHaveBeenCalled();
        expect(mocks.physicalFile.linkUploadedOriginal).not.toHaveBeenCalled();
        expect(mocks.event.emit).not.toHaveBeenCalled();
        expect(mocks.asset.remove).not.toHaveBeenCalled();
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.FileDelete,
          data: { files: [file.originalPath, undefined] },
        });
      });

      it('does not announce or charge an upload when its receipt transaction fails', async () => {
        const publication: AssetUploadPublication = async (create) => {
          await create(transaction, true);
          throw new Error('receipt failed');
        };
        await expect(sut.uploadAsset(authStub.user1, createDto, file, undefined, publication)).rejects.toThrow(
          'receipt failed',
        );
        expect(mocks.event.emit).not.toHaveBeenCalled();
        expect(mocks.asset.remove).not.toHaveBeenCalled();
        expect(mocks.job.queueUpload).not.toHaveBeenCalled();
      });

      it.each(['sidecar', 'live-photo'] as const)(
        'refuses unsupported guarded %s publication before creating anything',
        async (kind) => {
          const publication = vi.fn(publish(false));
          await expect(
            sut.uploadAsset(
              authStub.user1,
              { ...createDto, ...(kind === 'live-photo' && { livePhotoVideoId: 'motion' }) },
              file,
              kind === 'sidecar' ? file : undefined,
              publication,
            ),
          ).rejects.toBeInstanceOf(BadRequestException);
          expect(publication).not.toHaveBeenCalled();
          expect(mocks.asset.create).not.toHaveBeenCalled();
          expect(mocks.physicalFile.proveStoredCopy).not.toHaveBeenCalled();
        },
      );
    });

    registerCases([
      [
        'rejects uploads exceeding user quota and schedules temp file cleanup',
        async () => {
          const payload = buildSampleUploadFile(42);
          mocks.asset.create.mockResolvedValue(assetEntity);
          const quotaAuth = {
            ...authStub.admin,
            user: { ...authStub.admin.user, quotaSizeInBytes: 42, quotaUsageInBytes: 1 },
          };
          await expect(sut.uploadAsset(quotaAuth, createDto, payload)).rejects.toBeInstanceOf(BadRequestException);
          expect(mocks.asset.create).not.toHaveBeenCalled();
          expect(mocks.asset.remove).not.toHaveBeenCalled();
          expect(mocks.job.queue).toHaveBeenCalledWith({
            name: JobName.FileDelete,
            data: { files: [payload.originalPath, undefined] },
          });
          expect(mocks.event.emit).not.toHaveBeenCalled();
          expect(mocks.user.updateUsage).not.toHaveBeenCalledWith(authStub.user1.user.id, payload.size);
          expect(mocks.storage.utimes).not.toHaveBeenCalledWith(
            payload.originalPath,
            expect.any(Date),
            new Date(createDto.fileModifiedAt),
          );
        },
      ],
    ]);
    it('should lock an upload into the Locked view instead of storing visibility locked (FL-34)', async () => {
      const file = {
        uuid: 'random-uuid',
        originalPath: 'fake_path/asset_1.jpeg',
        mimeType: 'image/jpeg',
        checksum: Buffer.from('file hash', 'utf8'),
        originalName: 'asset_1.jpeg',
        size: 42,
      };

      mocks.asset.create.mockResolvedValue(assetEntity);

      await expect(
        sut.uploadAsset(authStub.user1, { ...createDto, visibility: AssetVisibility.Locked }, file),
      ).resolves.toEqual({ id: 'id_1', status: AssetMediaStatus.CREATED });

      // the lock is written in the asset's own transaction, never as a second step
      expect(mocks.asset.create).toHaveBeenCalledWith(
        expect.objectContaining({ visibility: AssetVisibility.Timeline }),
        { reason: AssetLockReason.Marked, lockedBy: authStub.user1.user.id },
      );
      expect(mocks.asset.lock).not.toHaveBeenCalled();
    });

    registerCases([
      [
        'persists a new upload and updates file modification timestamps',
        async () => {
          const payload = buildSampleUploadFile(42);
          mocks.asset.create.mockResolvedValue(assetEntity);
          await expect(sut.uploadAsset(authStub.user1, createDto, payload)).resolves.toEqual({
            id: 'id_1',
            status: AssetMediaStatus.CREATED,
          });
          expect(mocks.asset.create).toHaveBeenCalled();
          expect(mocks.storage.utimes).toHaveBeenCalledWith(
            payload.originalPath,
            expect.any(Date),
            new Date(createDto.fileModifiedAt),
          );
        },
      ],
    ]);
    describe('universal storage linking', () => {
      const file = {
        uuid: 'random-uuid',
        originalPath: '/data/upload/user1/ra/nd/random-uuid.jpeg',
        mimeType: 'image/jpeg',
        checksum: Buffer.from('file hash', 'utf8'),
        originalName: 'duplicate.jpeg',
        size: 42,
      };

      it('links content another library already holds to its file and answers created, not duplicate', async () => {
        const asset = {
          ...assetEntity,
          id: 'new-asset',
          ownerId: authStub.user1.user.id,
          originalPath: file.originalPath,
        };
        const physicalFile = { id: 'physical-file-id', path: '/data/library/other/shared.jpeg' };
        mocks.asset.create.mockResolvedValue(asset);
        mocks.physicalFile.linkUploadedOriginal.mockResolvedValue({ physicalFile, linked: true } as never);

        await expect(sut.uploadAsset(authStub.user1, createDto, file)).resolves.toEqual({
          id: 'new-asset',
          status: AssetMediaStatus.CREATED,
        });

        expect(mocks.physicalFile.linkUploadedOriginal).toHaveBeenCalledWith(
          'new-asset',
          { checksum: file.checksum, sizeInBytes: file.size },
          expect.objectContaining({ verify: expect.any(Function), identify: expect.any(Function) }),
        );
        // the temporary upload is released through the reference-counted FileDelete
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.FileDelete,
          data: { files: [file.originalPath] },
        });
        expect(mocks.event.emit).toHaveBeenCalledWith(
          'AssetCreate',
          expect.objectContaining({
            asset: expect.objectContaining({
              originalPath: physicalFile.path,
              physicalOriginalFileId: physicalFile.id,
            }),
          }),
        );
      });

      it('needs no master account: the link is attempted with the old settings left unset', async () => {
        mocks.systemMetadata.get.mockResolvedValue({ physicalDeduplication: { enabled: false, masterUserId: null } });
        mocks.asset.create.mockResolvedValue(assetEntity);

        await sut.uploadAsset(authStub.user1, createDto, file);

        expect(mocks.physicalFile.linkUploadedOriginal).toHaveBeenCalled();
      });

      it('registers new content as its own primary file and keeps the upload', async () => {
        const physicalFile = { id: 'own-physical-file', path: file.originalPath };
        mocks.asset.create.mockResolvedValue({ ...assetEntity });
        mocks.physicalFile.linkUploadedOriginal.mockResolvedValue({ physicalFile, linked: false } as never);

        await expect(sut.uploadAsset(authStub.user1, createDto, file)).resolves.toEqual({
          id: 'id_1',
          status: AssetMediaStatus.CREATED,
        });

        expect(mocks.job.queue).not.toHaveBeenCalledWith({
          name: JobName.FileDelete,
          data: { files: [file.originalPath] },
        });
        expect(mocks.event.emit).toHaveBeenCalledWith(
          'AssetCreate',
          expect.objectContaining({ asset: expect.objectContaining({ physicalOriginalFileId: physicalFile.id }) }),
        );
      });

      it('takes content in the file trash back out instead of storing it twice (Review Focus 3)', async () => {
        mocks.asset.create.mockResolvedValue({ ...assetEntity });

        await sut.uploadAsset(authStub.user1, createDto, file);

        const options = mocks.physicalFile.linkUploadedOriginal.mock.calls[0][2];
        await options.untrash!('/data/file-trash/id/duplicate.jpeg', '/data/upload/restored.jpeg');
        expect(retainFile).toHaveBeenCalledExactlyOnceWith(
          '/data/file-trash/id/duplicate.jpeg',
          '/data/upload/restored.jpeg',
        );
      });

      describe('proving the stored file before the upload is let go (FL-412)', () => {
        const shared = '/data/library/other/shared.jpeg';
        const stats = { isFile: () => true, dev: 1, ino: 2, size: file.size, mtimeMs: 3, ctimeMs: 4 };

        const uploadOptions = async () => {
          mocks.asset.create.mockResolvedValue(assetEntity);
          await sut.uploadAsset(authStub.user1, createDto, file);
          return mocks.physicalFile.linkUploadedOriginal.mock.calls[0][2];
        };

        it('proves a stored file with the same bytes, by its own checksum, and names it', async () => {
          const options = await uploadOptions();
          mocks.storage.stat.mockResolvedValue(stats as never);
          mocks.crypto.hashFileMatching.mockResolvedValue(file.checksum);

          const identity = await options.verify(shared);

          expect(identity).toEqual(expect.any(String));
          expect(mocks.crypto.hashFileMatching).toHaveBeenCalledWith(shared, file.checksum);
          await expect(options.identify(shared)).resolves.toBe(identity);
          expect(mocks.logger.warn).not.toHaveBeenCalled();
        });

        it('upload with a checksum matching an encrypted physical_file stores a new file instead of linking', async () => {
          // FL-721 (spec §6.1): a sealed Locked file never stands in for an upload, whatever its size or
          // its hash would say, and it is not reported as a stored file holding other bytes
          const directory = await mkdtemp(join(tmpdir(), 'upload-locked-'));
          const sealed = join(directory, 'shared.jpeg');
          await writeFile(sealed, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(64, 1)]));
          try {
            const options = await uploadOptions();
            mocks.storage.stat.mockResolvedValue(stats as never);
            mocks.crypto.hashFileMatching.mockClear();
            mocks.crypto.hashFileMatching.mockResolvedValue(file.checksum);

            await expect(options.verify(sealed)).resolves.toBeNull();
            expect(mocks.crypto.hashFileMatching).not.toHaveBeenCalled();
            expect(mocks.logger.warn).not.toHaveBeenCalled();
          } finally {
            await rm(directory, { recursive: true, force: true });
          }
        });

        it('never trusts a stored file that holds other bytes, and says so', async () => {
          const options = await uploadOptions();
          mocks.storage.stat.mockResolvedValue(stats as never);
          mocks.crypto.hashFileMatching.mockResolvedValue(Buffer.from('rotted'));

          await expect(options.verify(shared)).resolves.toBeNull();
          expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining(shared));
        });

        it('never trusts a stored file of another size, without reading it', async () => {
          const options = await uploadOptions();
          mocks.storage.stat.mockResolvedValue({ ...stats, size: file.size + 1 } as never);
          mocks.crypto.hashFileMatching.mockClear();

          await expect(options.verify(shared)).resolves.toBeNull();
          expect(mocks.crypto.hashFileMatching).not.toHaveBeenCalled();
        });

        it('never trusts a stored file that changed while it was read', async () => {
          const options = await uploadOptions();
          mocks.storage.stat
            .mockResolvedValueOnce(stats as never)
            .mockResolvedValueOnce({ ...stats, mtimeMs: 99 } as never);
          mocks.crypto.hashFileMatching.mockResolvedValue(file.checksum);

          await expect(options.verify(shared)).resolves.toBeNull();
        });

        it('reports a stored file that is gone as having no identity', async () => {
          const options = await uploadOptions();
          mocks.storage.stat.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));

          await expect(options.verify(shared)).resolves.toBeNull();
          await expect(options.identify(shared)).resolves.toBeNull();
          expect(mocks.logger.warn).not.toHaveBeenCalled();
        });
      });
    });

    registerCases([
      [
        'returns DUPLICATE and deletes the uploaded temp file on checksum constraint conflict',
        async () => {
          const payload = buildSampleUploadFile(0);
          const conflictError = Object.assign(new Error('unique key violation'), {
            constraint_name: ASSET_CHECKSUM_CONSTRAINT,
          });
          mocks.asset.create.mockRejectedValue(conflictError);
          mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(assetEntity.id);
          await expect(sut.uploadAsset(authStub.user1, createDto, payload)).resolves.toEqual({
            id: 'id_1',
            status: AssetMediaStatus.DUPLICATE,
          });
          expect(mocks.job.queue).toHaveBeenCalledWith({
            name: JobName.FileDelete,
            data: { files: ['fake_path/asset_1.jpeg', undefined] },
          });
          expect(mocks.user.updateUsage).not.toHaveBeenCalled();
        },
      ],
    ]);
    describe('into Locked, of a photo already in the library (FL-1852)', () => {
      const file = {
        uuid: 'random-uuid',
        originalPath: 'fake_path/asset_1.jpeg',
        mimeType: 'image/jpeg',
        checksum: Buffer.from('file hash', 'utf8'),
        originalName: 'asset_1.jpeg',
        size: 0,
      };
      const lockedDto = { ...createDto, visibility: AssetVisibility.Locked };
      const existing = AssetFactory.create({ ownerId: authStub.user1.user.id });

      const row = (deletedAt: Date | null = null) =>
        ({
          id: existing.id,
          checksum: file.checksum,
          deletedAt,
          status: deletedAt ? AssetStatus.Trashed : AssetStatus.Active,
          originalPath: existing.originalPath,
          libraryId: null,
          isExternal: false,
        }) as never;

      beforeEach(() => {
        mocks.asset.create.mockRejectedValue(
          Object.assign(new Error('unique key violation'), { constraint_name: ASSET_CHECKSUM_CONSTRAINT }),
        );
        mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(existing.id);
        mocks.asset.getByChecksums.mockResolvedValue([row()]);
        mocks.storage.checkFileExists.mockResolvedValue(true);
        mocks.asset.getReuploadWanted.mockResolvedValue(new Set());
        mocks.asset.getById.mockResolvedValue(existing as never);
        mocks.asset.findLockGroupIds.mockResolvedValue([existing.id, 'motion']);
        mocks.asset.lock.mockResolvedValue([existing.id, 'motion']);
        mocks.asset.getLockedEncryptionItems.mockResolvedValue([{ id: existing.id, pending: false }] as never);
        mocks.partnerOrigin.withOriginEdit.mockImplementation((_kind, _ids, _fields, write) => write());
        mocks.partnerOrigin.getIdsWithFollowers.mockResolvedValue([]);
        mocks.sharedLink.addAssets.mockResolvedValue([]);
      });

      it('locks the existing copy with its live photo, as Move to Locked does', async () => {
        await expect(sut.uploadAsset(authStub.user1, lockedDto, file)).resolves.toEqual({
          id: existing.id,
          status: AssetMediaStatus.DUPLICATE,
        });
        expect(mocks.asset.lock).toHaveBeenCalledWith([existing.id], AssetLockReason.Marked, authStub.user1.user.id);
        expect(mocks.event.emit).toHaveBeenCalledWith('AssetLocked', { assetIds: [existing.id, 'motion'] });
        expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedSeal, data: { id: existing.id } }]);
      });

      it('reports the upload as failed when the copy could not be locked', async () => {
        mocks.asset.lock.mockRejectedValue(new Error('database gone'));
        await expect(sut.uploadAsset(authStub.user1, lockedDto, file)).rejects.toThrow('database gone');
      });

      it('locks a copy this session may not see, still without naming it', async () => {
        mocks.asset.getUploadAssetIdByChecksum.mockImplementation((_ownerId, _checksum, options) =>
          Promise.resolve(options?.lockedOwnerId ? existing.id : undefined),
        );
        await expect(sut.uploadAsset({ ...authStub.user1, hideNsfwAssets: true }, lockedDto, file)).resolves.toEqual({
          id: '00000000-0000-0000-0000-000000000000',
          status: AssetMediaStatus.DUPLICATE,
        });
        expect(mocks.asset.lock).toHaveBeenCalledWith([existing.id], AssetLockReason.Marked, authStub.user1.user.id);
      });

      it('leaves a copy in the Trash, another destination and a shared link’s upload alone', async () => {
        await sut.uploadAsset(authStub.user1, createDto, file);
        await sut.uploadAsset(
          { ...authStub.user1, sharedLink: { ...authStub.adminSharedLink.sharedLink!, allowUpload: true } } as never,
          lockedDto,
          file,
        );
        mocks.asset.getById.mockResolvedValue({ ...existing, deletedAt: new Date() } as never);
        mocks.asset.getByChecksums.mockResolvedValue([row(new Date())]);
        await expect(sut.uploadAsset(authStub.user1, lockedDto, file)).resolves.toMatchObject({
          status: AssetMediaStatus.DUPLICATE,
        });
        expect(mocks.asset.lock).not.toHaveBeenCalled();
      });

      it('refuses a key that may upload but not change the library', async () => {
        const key = (...permissions: Permission[]) =>
          ({ ...authStub.user1, apiKey: { id: 'key', permissions } }) as never;
        await expect(sut.uploadAsset(key(Permission.AssetUpload), lockedDto, file)).rejects.toThrow('asset.update');
        // begun by such a key, finished by recovery
        await expect(
          sut.lockUploadedDuplicates(authStub.user1, { ...lockedDto, mayLockExisting: false }, [file.checksum]),
        ).rejects.toThrow('asset.update');
        await expect(
          sut.requireMayLockDuplicates(key(Permission.AssetUpload), lockedDto, [file.checksum]),
        ).rejects.toThrow('asset.update');
        expect(mocks.asset.lock).not.toHaveBeenCalled();

        await sut.uploadAsset(key(Permission.AssetUpload, Permission.AssetUpdate), lockedDto, file);
        expect(mocks.asset.lock).toHaveBeenCalledTimes(1);
      });

      it('refuses such a key before a lost photo is put back or one leaves the Trash', async () => {
        const restore = vi.spyOn(sut, 'restoreLostOriginal');
        const key = { ...authStub.user1, apiKey: { id: 'key', permissions: [Permission.AssetUpload] } } as never;
        mocks.storage.checkFileExists.mockResolvedValue(false);
        await expect(sut.uploadAsset(key, lockedDto, file)).rejects.toThrow('asset.update');
        mocks.asset.getByChecksums.mockResolvedValue([]);
        mocks.asset.getRepairedByOriginal.mockResolvedValue(existing.id);
        await expect(sut.uploadAsset(key, lockedDto, file)).rejects.toThrow('asset.update');
        expect(restore).not.toHaveBeenCalled();
      });

      it('locks a copy stored under its SHA-1 although the upload is no duplicate of it', async () => {
        const sha1 = Buffer.alloc(20, 1);
        mocks.asset.getByChecksums.mockImplementation((_ownerId, checksums) =>
          Promise.resolve(checksums.includes(sha1) && checksums.length === 1 ? [row()] : []),
        );
        mocks.asset.create.mockResolvedValue(AssetFactory.create());
        await sut.uploadAsset(authStub.user1, lockedDto, { ...file, legacyChecksum: sha1 }).catch(() => {});
        expect(mocks.asset.lock).toHaveBeenCalledWith([existing.id], AssetLockReason.Marked, authStub.user1.user.id);
      });

      it('knows the size of what a checksum header names', async () => {
        const recorded = Buffer.alloc(32, 2);
        mocks.forkSchema.getChecksumTranslations.mockResolvedValue([{ sha1: Buffer.alloc(20, 1), checksum: recorded }]);
        mocks.asset.getById.mockResolvedValue({ ...existing, exifInfo: { fileSizeInByte: 12 } } as never);
        await expect(sut.getUploadDuplicateSize(authStub.user1, '01'.repeat(20))).resolves.toBe(12);
        expect(mocks.asset.getByChecksums).toHaveBeenLastCalledWith(
          authStub.user1.user.id,
          [Buffer.alloc(20, 1), recorded],
          { lockedOwnerId: authStub.user1.user.id },
        );
      });

      describe('received although its checksum header named a duplicate', () => {
        const sha1 = Buffer.alloc(20, 1);
        const received = { ...file, legacyChecksum: sha1 };
        const answer = (dto = lockedDto, header = sha1.toString('hex'), auth = authStub.user1) =>
          sut.answerReceivedDuplicate(auth, dto, received, header);
        const discarded = { name: JobName.FileDelete, data: { files: [file.originalPath, undefined] } };
        // the copy is stored under its SHA-1 only
        beforeEach(() => {
          mocks.forkSchema.getChecksumTranslations.mockResolvedValue([]);
          mocks.user.getMetadata.mockResolvedValue([]);
        });

        it('answers the SHA-1 copy for an ordinary upload, creating nothing', async () => {
          await expect(answer(createDto as never)).resolves.toEqual({
            id: existing.id,
            status: AssetMediaStatus.DUPLICATE,
          });
          expect(mocks.asset.lock).not.toHaveBeenCalled();
          expect(mocks.asset.create).not.toHaveBeenCalled();
          expect(mocks.job.queue).toHaveBeenCalledWith(discarded);
        });

        it('locks the SHA-1 copy for an upload into Locked', async () => {
          await expect(answer()).resolves.toMatchObject({ id: existing.id });
          expect(mocks.asset.getByChecksums).toHaveBeenCalledWith(
            authStub.user1.user.id,
            [file.checksum, sha1],
            expect.anything(),
          );
          expect(mocks.asset.lock).toHaveBeenCalledWith([existing.id], AssetLockReason.Marked, authStub.user1.user.id);
          expect(mocks.job.queue).toHaveBeenCalledWith(discarded);
        });

        it('fails, and keeps no file, when the copy may not be locked', async () => {
          const key = { ...authStub.user1, apiKey: { id: 'key', permissions: [Permission.AssetUpload] } };
          await expect(answer(lockedDto, undefined, key as never)).rejects.toThrow('asset.update');
          expect(mocks.job.queue).toHaveBeenCalledWith(discarded);
        });

        it('leaves other bytes, and a duplicate that is gone, to the ordinary upload', async () => {
          await expect(answer(lockedDto, 'ff'.repeat(20))).resolves.toBeUndefined();
          mocks.asset.getUploadAssetIdByChecksum.mockResolvedValue(void 0);
          mocks.asset.getByChecksums.mockResolvedValue([]);
          await expect(answer()).resolves.toBeUndefined();
          expect(mocks.job.queue).not.toHaveBeenCalled();
          expect(mocks.asset.lock).not.toHaveBeenCalled();
        });
      });

      it('locks each copy once, recorded with the lock', async () => {
        const record = vi.fn();
        const tx = {} as never;
        mocks.partnerOrigin.withOriginEdit.mockImplementation((_kind, _ids, _fields, write) => write(tx));
        await sut.lockUploadedDuplicates(authStub.user1, lockedDto, [file.checksum], { done: [], record });
        expect(record).toHaveBeenCalledWith(tx, [existing.id]);
        await sut.lockUploadedDuplicates(authStub.user1, lockedDto, [file.checksum], { done: [existing.id], record });
        expect(mocks.asset.lock).toHaveBeenCalledTimes(1);
      });
    });

    registerCases([
      [
        'throws InternalServerErrorException when checksum conflict lookup yields no existing row',
        async () => {
          const payload = buildSampleUploadFile(0);
          const conflictError = Object.assign(new Error('unique key violation'), {
            constraint_name: ASSET_CHECKSUM_CONSTRAINT,
          });
          mocks.asset.create.mockRejectedValue(conflictError);
          await expect(sut.uploadAsset(authStub.user1, createDto, payload)).rejects.toBeInstanceOf(
            InternalServerErrorException,
          );
          expect(mocks.job.queue).toHaveBeenCalledWith({
            name: JobName.FileDelete,
            data: { files: ['fake_path/asset_1.jpeg', undefined] },
          });
          expect(mocks.user.updateUsage).not.toHaveBeenCalled();
        },
      ],
    ]);
    it('should mark hidden NSFW duplicates without disclosing the duplicate id if upload hits the checksum constraint', async () => {
      const file = {
        uuid: 'random-uuid',
        originalPath: 'fake_path/asset_1.jpeg',
        mimeType: 'image/jpeg',
        checksum: Buffer.from('file hash', 'utf8'),
        originalName: 'asset_1.jpeg',
        size: 0,
      };
      const error = new Error('unique key violation');
      (error as any).constraint_name = ASSET_CHECKSUM_CONSTRAINT;

      mocks.asset.create.mockRejectedValue(error);

      await expect(sut.uploadAsset({ ...authStub.user1, hideNsfwAssets: true }, createDto, file)).resolves.toEqual({
        id: '00000000-0000-0000-0000-000000000000',
        status: AssetMediaStatus.DUPLICATE,
      });

      expect(mocks.asset.getUploadAssetIdByChecksum).toHaveBeenCalledWith(authStub.user1.user.id, file.checksum, {
        excludeNsfw: true,
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: ['fake_path/asset_1.jpeg', undefined] },
      });
      expect(mocks.user.updateUsage).not.toHaveBeenCalled();
    });

    it('should never name a Locked duplicate to a session that has not unlocked it (FL-34)', async () => {
      const file = {
        uuid: 'random-uuid',
        originalPath: 'fake_path/asset_1.jpeg',
        mimeType: 'image/jpeg',
        checksum: Buffer.from('file hash', 'utf8'),
        originalName: 'asset_1.jpeg',
        size: 0,
      };
      const error = new Error('unique key violation');
      (error as any).constraint_name = ASSET_CHECKSUM_CONSTRAINT;

      mocks.asset.create.mockRejectedValue(error);
      // the named lookup withholds Locked; only the owner-scoped server-side check finds it
      mocks.asset.getUploadAssetIdByChecksum.mockImplementation((_ownerId, _checksum, options) =>
        Promise.resolve(options?.lockedOwnerId ? 'locked-asset-id' : undefined),
      );

      await expect(sut.uploadAsset(authStub.user1, createDto, file)).resolves.toEqual({
        id: '00000000-0000-0000-0000-000000000000',
        status: AssetMediaStatus.DUPLICATE,
      });
      expect(mocks.asset.getUploadAssetIdByChecksum).toHaveBeenNthCalledWith(1, authStub.user1.user.id, file.checksum);
      expect(mocks.sharedLink.addAssets).not.toHaveBeenCalled();
      expect(mocks.album.addAssetIds).not.toHaveBeenCalled();
    });

    registerCases([
      [
        'creates a Live Photo still without hiding an already-hidden motion clip',
        async () => {
          const video = AssetFactory.from({ type: AssetType.Video, visibility: AssetVisibility.Hidden })
            .owner(authStub.user1.user)
            .build();
          const still = AssetFactory.create({ livePhotoVideoId: video.id });
          mocks.asset.createLivePhotoUpload.mockResolvedValueOnce({ asset: still, hiddenId: undefined, lockedIds: [] });
          await expect(
            sut.uploadAsset(authStub.user1, { ...createDto, livePhotoVideoId: video.id }, fileStub.livePhotoStill),
          ).resolves.toEqual({ status: AssetMediaStatus.CREATED, id: still.id });
          expect(mocks.asset.createLivePhotoUpload).toHaveBeenCalledWith(
            expect.objectContaining({ livePhotoVideoId: video.id }),
            undefined,
          );
          expect(mocks.asset.update).not.toHaveBeenCalled();
        },
      ],
    ]);

    registerCases([
      [
        'emits AssetHide when creating a Live Photo still hides its motion clip',
        async () => {
          const video = AssetFactory.from({ type: AssetType.Video }).owner(authStub.user1.user).build();
          const still = AssetFactory.create();
          mocks.asset.createLivePhotoUpload.mockResolvedValueOnce({ asset: still, hiddenId: video.id, lockedIds: [] });
          await expect(
            sut.uploadAsset(authStub.user1, { ...createDto, livePhotoVideoId: video.id }, fileStub.livePhotoStill),
          ).resolves.toEqual({ status: AssetMediaStatus.CREATED, id: still.id });
          expect(mocks.asset.createLivePhotoUpload).toHaveBeenCalledWith(
            expect.objectContaining({ livePhotoVideoId: video.id }),
            undefined,
          );
          expect(mocks.event.emit).toHaveBeenCalledWith('AssetHide', {
            assetId: video.id,
            userId: authStub.user1.user.id,
          });
        },
      ],
    ]);

    it('accepts an uploaded XMP sidecar file alongside the photo', async () => {
      const record = AssetFactory.from().file({ type: AssetFileType.Sidecar }).build();
      mocks.asset.getById.mockResolvedValueOnce(getForAsset(record));
      mocks.asset.create.mockResolvedValueOnce(record);
      const tempDir = await mkdtemp(join(tmpdir(), 'fl-xmp-'));
      try {
        const xmpPath = join(tempDir, 'asset.xmp');
        const xmpBody = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description/></rdf:RDF>';
        await writeFile(xmpPath, xmpBody);
        const sidecarFile = { ...fileStub.photoSidecar, originalPath: xmpPath, size: Buffer.byteLength(xmpBody) };

        await expect(sut.uploadAsset(authStub.user1, createDto, fileStub.photo, sidecarFile)).resolves.toEqual({
          status: AssetMediaStatus.CREATED,
          id: record.id,
        });
        expect(mocks.storage.utimes).toHaveBeenCalledWith(
          xmpPath,
          expect.any(Date),
          new Date(createDto.fileModifiedAt),
        );
        expect(mocks.asset.update).not.toHaveBeenCalled();
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
    registerCases([
      [
        'rejects sidecar replacement by a different user before reading or writing bytes',
        async () => {
          const foreignAsset = AssetFactory.create({ ownerId: authStub.user1.user.id });
          mocks.asset.getById.mockResolvedValueOnce(getForAsset(foreignAsset));
          await expect(
            sut.replaceSidecar(authStub.admin, foreignAsset.id, Buffer.from('unused'), false),
          ).rejects.toBeInstanceOf(ForbiddenException);
          expect(mocks.database.withAssetSidecarLock).not.toHaveBeenCalled();
        },
      ],
    ]);
  }
  describe('downloadVideoEditVersion', runMovedSuite_12);
  function runMovedSuite_12() {
    it('requires download access before querying a version', async () => {
      await expect(sut.downloadVideoEditVersion(authStub.admin, 'asset-1', 'version-1')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.assetEdit.getVideoVersion).not.toHaveBeenCalled();
    });

    it.each(['pending', 'failed'])('refuses a %s master', async (status) => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.assetEdit.getVideoVersion.mockResolvedValue({
        ownerId: authStub.admin.user.id,
        status,
        masterPath: '/master.mp4',
      } as any);
      await expect(sut.downloadVideoEditVersion(authStub.admin, 'asset-1', 'version-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('downloads the retained master, independently of the playback proxy', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['asset-1']));
      mocks.assetEdit.getVideoVersion.mockResolvedValue({
        id: 'version-1',
        ownerId: authStub.admin.user.id,
        status: 'ready',
        masterPath: '/master.mp4',
        proxyPath: '/proxy.mp4',
      } as any);
      await expect(sut.downloadVideoEditVersion(authStub.admin, 'asset-1', 'version-1')).resolves.toEqual(
        new FileDownloadResponse({
          viewerId: expect.any(String),
          path: '/master.mp4',
          fileName: 'asset-1-version-1.mp4',
          contentType: 'video/mp4',
          cacheControl: CacheControl.PrivateWithCache,
        }),
      );
    });
  }
  describe('original file downloads (downloadOriginal)', runMovedSuite_13);
  function runMovedSuite_13() {
    registerCases([
      [
        'enforces asset download access checks before serving a file',
        async () => {
          await expect(sut.downloadOriginal(authStub.admin, 'asset-1', {})).rejects.toBeInstanceOf(BadRequestException);
          expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
            authStub.admin.user.id,
            new Set(['asset-1']),
            undefined,
          );
          expect(mocks.access.asset.checkAlbumAccess).toHaveBeenCalledWith(
            authStub.admin.user.id,
            new Set(['asset-1']),
          );
        },
      ],
    ]);

    registerCases([
      [
        'returns a FileDownloadResponse for an accessible original file',
        async () => {
          const record = AssetFactory.create();
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForOriginal.mockResolvedValue(record);
          await expect(sut.downloadOriginal(authStub.admin, record.id, {})).resolves.toEqual(
            new FileDownloadResponse({
              viewerId: expect.any(String),
              path: record.originalPath,
              fileName: record.originalFileName,
              contentType: 'image/jpeg',
              cacheControl: CacheControl.PrivateWithCache,
            }),
          );
        },
      ],
    ]);
    describe('FL-826 formats', () => {
      let folder: string;
      beforeEach(async () => {
        folder = await mkdtemp(join(tmpdir(), 'download-format-test-'));
        mocks.media.renderDownloadJpeg.mockImplementation((input: string, output: string, maxEdge: number | null) =>
          writeFile(output, `jpeg of ${input} at ${maxEdge ?? 'full size'}`),
        );
      });
      afterEach(async () => {
        await rm(folder, { recursive: true, force: true });
      });
      const source = (
        asset: { id: string; originalFileName: string },
        type = AssetType.Image,
        overrides: Record<string, unknown> = {},
      ) => ({
        id: asset.id,
        type,
        width: 6000,
        height: 4000,
        originalFileName: asset.originalFileName,
        fullsizePath: null,
        previewPath: '/thumbs/preview.jpeg',
        editedPreviewPath: null,
        ...overrides,
      });

      it('downloads a HEIC as a full-size JPEG with its metadata', async () => {
        const asset = AssetFactory.create({ originalFileName: 'IMG_1.HEIC', originalPath: '/library/IMG_1.HEIC' });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginal.mockResolvedValue(asset);
        mocks.downloadRepository.getConversionSources.mockResolvedValue([source(asset)] as never);

        const file = await sut.downloadOriginal(authStub.admin, asset.id, { format: 'jpeg' });

        expect(file).toMatchObject({ fileName: 'IMG_1.jpg', contentType: 'image/jpeg' });
        await expect(readFile(file.path, 'utf8')).resolves.toBe('jpeg of /library/IMG_1.HEIC at full size');
        expect(mocks.media.copyDownloadMetadata).toHaveBeenCalledWith('/library/IMG_1.HEIC', file.path, {
          removeLocation: false,
        });
        await file.release?.();
        await expect(stat(file.path)).rejects.toThrow();
      });

      it('downloads a RAW as a JPEG from its full-size copy, and a JPEG asked for as jpeg as it is', async () => {
        const raw = AssetFactory.create({ originalFileName: 'DSC_1.CR3', originalPath: '/library/DSC_1.CR3' });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([raw.id]));
        mocks.asset.getForOriginal.mockResolvedValue(raw);
        mocks.downloadRepository.getConversionSources.mockResolvedValue([
          source(raw, AssetType.Image, { fullsizePath: '/thumbs/fullsize.jpeg' }),
        ] as never);
        const file = await sut.downloadOriginal(authStub.admin, raw.id, { format: 'jpeg' });
        await expect(readFile(file.path, 'utf8')).resolves.toBe('jpeg of /thumbs/fullsize.jpeg at full size');
        await file.release?.();

        const jpeg = AssetFactory.create({ originalFileName: 'IMG_2.jpg' });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([jpeg.id]));
        mocks.asset.getForOriginal.mockResolvedValue(jpeg);
        mocks.downloadRepository.getConversionSources.mockResolvedValue([source(jpeg)] as never);
        await expect(sut.downloadOriginal(authStub.admin, jpeg.id, { format: 'jpeg' })).resolves.toMatchObject({
          path: jpeg.originalPath,
          fileName: 'IMG_2.jpg',
        });
      });

      it('gives a web-size-only link a 2048 px JPEG of a photo whatever it asks, and a video as it is', async () => {
        const auth = {
          ...authStub.adminSharedLink,
          sharedLink: { ...authStub.adminSharedLink.sharedLink, webSizeOnly: true },
        };
        const photo = AssetFactory.create({ originalFileName: 'IMG_3.jpg', originalPath: '/library/IMG_3.jpg' });
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([photo.id]));
        mocks.asset.getForOriginal.mockResolvedValue({ ...photo, editedPath: null } as never);
        mocks.downloadRepository.getConversionSources.mockResolvedValue([source(photo)] as never);

        const file = await sut.downloadOriginal(auth, photo.id, {});
        await expect(readFile(file.path, 'utf8')).resolves.toBe('jpeg of /library/IMG_3.jpg at 2048');
        await file.release?.();

        const video = AssetFactory.create({ originalFileName: 'IMG_4.MOV', originalPath: '/library/IMG_4.MOV' });
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([video.id]));
        mocks.asset.getForOriginal.mockResolvedValue({ ...video, editedPath: null } as never);
        mocks.downloadRepository.getConversionSources.mockResolvedValue([source(video, AssetType.Video)] as never);
        await expect(sut.downloadOriginal(auth, video.id, {})).resolves.toMatchObject({ path: '/library/IMG_4.MOV' });
      });
    });

    it('opens a read-only PDF for an Office original and releases the temporary response', async () => {
      const folder = await mkdtemp(join(tmpdir(), 'office-review-test-'));
      try {
        const originalPath = join(folder, 'report.bin');
        const pdf = join(folder, 'preview.pdf');
        await writeFile(originalPath, 'original');
        await writeFile(pdf, '%PDF-1.7');
        const asset = AssetFactory.from({
          originalPath,
          originalFileName: 'Report.docx',
          type: AssetType.Other,
        }).build();
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginal.mockResolvedValue(asset);
        withOfficePreview.mockImplementationOnce((_input, _name, save) => save(pdf));

        const response = await sut.downloadOriginal(authStub.admin, asset.id, { format: 'document-pdf' });
        try {
          expect(withOfficePreview).toHaveBeenCalledWith(originalPath, 'Report.docx', expect.any(Function), {
            allPages: true,
            signal: undefined,
          });
          expect(response).toMatchObject({ contentType: 'application/pdf', fileName: 'Report.pdf' });
          expect(await readFile(response.path, 'utf8')).toBe('%PDF-1.7');
          expect(await readFile(originalPath, 'utf8')).toBe('original');
        } finally {
          await response.release?.();
        }
        await expect(stat(response.path)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    });

    it('holds a document review slot until its PDF is released', async () => {
      const folder = await mkdtemp(join(tmpdir(), 'office-review-test-'));
      try {
        const originalPath = join(folder, 'report.bin');
        const pdf = join(folder, 'preview.pdf');
        await writeFile(originalPath, 'original');
        await writeFile(pdf, '%PDF-1.7');
        const asset = AssetFactory.from({
          originalPath,
          originalFileName: 'Report.docx',
          type: AssetType.Other,
        }).build();
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginal.mockResolvedValue(asset);
        withOfficePreview.mockImplementation((_input, _name, save) => save(pdf));
        const open = () => sut.downloadOriginal(authStub.admin, asset.id, { format: 'document-pdf' });

        const first = await open();
        const second = await open();
        await expect(open()).rejects.toBeInstanceOf(ServiceUnavailableException);
        await first.release?.();
        await first.release?.();
        const third = await open();
        await expect(open()).rejects.toBeInstanceOf(ServiceUnavailableException);
        await second.release?.();
        await third.release?.();
      } finally {
        withOfficePreview.mockReset();
        await rm(folder, { recursive: true, force: true });
      }
    });

    registerCases([
      [
        'serves the unedited original by default even when edited derivatives exist',
        async () => {
          const record = AssetFactory.from()
            .edit()
            .files([AssetFileType.FullSize, AssetFileType.Preview, AssetFileType.Thumbnail])
            .file({ type: AssetFileType.FullSize, isEdited: true })
            .build();
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForOriginal.mockResolvedValue(record);
          await expect(sut.downloadOriginal(AuthFactory.create(), record.id, {})).resolves.toEqual(
            new FileDownloadResponse({
              viewerId: expect.any(String),
              path: record.originalPath,
              fileName: record.originalFileName,
              contentType: 'image/jpeg',
              cacheControl: CacheControl.PrivateWithCache,
            }),
          );
          expect(mocks.asset.getForOriginal).toHaveBeenCalledWith(record.id, false);
        },
      ],
    ]);

    registerCases([
      [
        'serves the edited fullsize derivative when edited=true is requested',
        async () => {
          const record = AssetFactory.from()
            .edit()
            .files([AssetFileType.FullSize, AssetFileType.Preview, AssetFileType.Thumbnail])
            .file({ type: AssetFileType.FullSize, isEdited: true })
            .build();
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForOriginal.mockResolvedValue({ ...record, editedPath: record.files[3].path });
          await expect(sut.downloadOriginal(AuthFactory.create(), record.id, { edited: true })).resolves.toEqual(
            new FileDownloadResponse({
              viewerId: expect.any(String),
              path: record.files[3].path,
              fileName: record.originalFileName,
              contentType: 'image/jpeg',
              cacheControl: CacheControl.PrivateWithCache,
            }),
          );
          expect(mocks.asset.getForOriginal).toHaveBeenCalledWith(record.id, true);
        },
      ],
    ]);
    it('counts a file saved through a shared link, and not one read to show it (FL-915)', async () => {
      const fullsizeEdited = AssetFileFactory.create({ type: AssetFileType.FullSize, isEdited: true });
      const editedAsset = AssetFactory.from().edit({ action: AssetEditAction.Crop }).file(fullsizeEdited).build();
      const auth = AuthFactory.from().sharedLink().build();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([editedAsset.id]));
      mocks.asset.getForOriginal.mockResolvedValue({ ...editedAsset, editedPath: fullsizeEdited.path });
      mocks.sharedLink.recordDownload.mockResolvedValue();

      // no visitor: the shared page showing the photo
      await sut.downloadOriginal(auth, editedAsset.id, {});
      await new Promise((resolve) => setImmediate(resolve));
      expect(mocks.sharedLink.recordDownload).not.toHaveBeenCalled();

      await sut.downloadOriginal(auth, editedAsset.id, {}, undefined, {});
      await vi.waitFor(() => expect(mocks.sharedLink.recordDownload).toHaveBeenCalledWith(auth.sharedLink!.id));
      expect(mocks.sharedLink.recordDownload).toHaveBeenCalledTimes(1);
    });

    registerCases([
      [
        'forces edited output on shared-link downloads even if edited=false is supplied',
        async () => {
          const editedFull = AssetFileFactory.create({ type: AssetFileType.FullSize, isEdited: true });
          const record = AssetFactory.from().edit({ action: AssetEditAction.Crop }).file(editedFull).build();
          mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForOriginal.mockResolvedValue({ ...record, editedPath: editedFull.path });
          await expect(
            sut.downloadOriginal(AuthFactory.from().sharedLink().build(), record.id, { edited: false }),
          ).resolves.toEqual(
            new FileDownloadResponse({
              path: editedFull.path,
              fileName: record.originalFileName,
              contentType: 'image/jpeg',
              cacheControl: CacheControl.PrivateWithCache,
            }),
          );
          expect(mocks.asset.getForOriginal).toHaveBeenCalledWith(record.id, true);
        },
      ],
    ]);

    registerCases([
      [
        'serves the unedited original for an owner requesting edited=false',
        async () => {
          const record = AssetFactory.from()
            .edit()
            .files([AssetFileType.FullSize, AssetFileType.Preview, AssetFileType.Thumbnail])
            .file({ type: AssetFileType.FullSize, isEdited: true })
            .build();
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForOriginal.mockResolvedValue(record);
          await expect(sut.downloadOriginal(AuthFactory.create(), record.id, { edited: false })).resolves.toEqual(
            new FileDownloadResponse({
              viewerId: expect.any(String),
              path: record.originalPath,
              fileName: record.originalFileName,
              contentType: 'image/jpeg',
              cacheControl: CacheControl.PrivateWithCache,
            }),
          );
        },
      ],
    ]);
    describe('as shown (owner, 2026-10-16)', () => {
      const developed = (ownerId: string, status = AssetDevelopRevisionStatus.Rendered) => ({
        id: 'revision',
        ownerId,
        status,
        masterPath: '/develop/master.webp',
        previewPath: '/develop/preview.webp',
      });

      it('gives the owner their current develop version, the picture their viewer shows, uncached', async () => {
        const asset = AssetFactory.create({ ownerId: authStub.admin.user.id, originalFileName: 'IMG_1.HEIC' });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginal.mockResolvedValue({ ...asset, editedPath: null });
        mocks.asset.getCurrentDevelop.mockResolvedValue(developed(asset.ownerId));

        await expect(sut.downloadOriginal(authStub.admin, asset.id, { edited: true })).resolves.toEqual(
          new FileDownloadResponse({
            viewerId: expect.any(String),
            path: '/develop/master.webp',
            fileName: 'IMG_1.webp',
            contentType: 'image/webp',
            cacheControl: CacheControl.PrivateWithoutCache,
          }),
        );
        expect(mocks.asset.getCurrentDevelop).toHaveBeenCalledWith(asset.id);
      });

      it('gives the original when the original is asked for, or while the current version is not rendered', async () => {
        const asset = AssetFactory.create({ ownerId: authStub.admin.user.id });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginal.mockResolvedValue(asset);
        mocks.asset.getCurrentDevelop.mockResolvedValue({
          ...developed(asset.ownerId, AssetDevelopRevisionStatus.Rendering),
          masterPath: null,
        });

        await expect(sut.downloadOriginal(authStub.admin, asset.id, { edited: false })).resolves.toMatchObject({
          path: asset.originalPath,
        });
        expect(mocks.asset.getCurrentDevelop).not.toHaveBeenCalled();
        await expect(sut.downloadOriginal(authStub.admin, asset.id, { edited: true })).resolves.toMatchObject({
          path: asset.originalPath,
          cacheControl: CacheControl.PrivateWithCache,
        });
      });

      it("never gives anyone else the owner's working version", async () => {
        const fullsizeEdited = AssetFileFactory.create({ type: AssetFileType.FullSize, isEdited: true });
        const asset = AssetFactory.from({ ownerId: authStub.user1.user.id }).file(fullsizeEdited).build();
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginal.mockResolvedValue({ ...asset, editedPath: fullsizeEdited.path });
        mocks.asset.getCurrentDevelop.mockResolvedValue(developed(asset.ownerId));

        await expect(sut.downloadOriginal(authStub.admin, asset.id, { edited: true })).resolves.toMatchObject({
          path: fullsizeEdited.path,
        });
        await expect(
          sut.downloadOriginal(AuthFactory.from().sharedLink().build(), asset.id, { edited: true }),
        ).resolves.toMatchObject({ path: fullsizeEdited.path });
        expect(mocks.asset.getCurrentDevelop).not.toHaveBeenCalled();
      });
    });
  }
  describe('explicit original still exports', runMovedSuite_14);
  function runMovedSuite_14() {
    afterEach(() => vitest.unstubAllEnvs());
    const source = () => {
      const asset = { ...AssetFactory.create(), livePhotoVideoId: '22222222-2222-4222-8222-222222222222' };
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForOriginal.mockResolvedValue(asset);
      mocks.asset.getById.mockResolvedValue(getForAsset(asset));
      return asset;
    };
    it.each(['sdr-jpeg', 'hdr-jpeg', 'hdr-heic'] as const)(
      'exports %s as a private still and retains motion',
      async (format) => {
        mocks.media.getHdrCodecCapabilities.mockResolvedValue({
          libheif: 'qualified-build',
          libultrahdr: 'qualified-build',
          heicDecoder: true,
          avifDecoder: true,
          heicPqEncoder: true,
        });
        const asset = source();
        const result = await sut.downloadOriginal(AuthFactory.create(), asset.id, { format });
        try {
          expect(result.contentType).toBe(format === 'hdr-heic' ? 'image/heic' : 'image/jpeg');
          expect(result.cacheControl).toBe(CacheControl.PrivateWithoutCache);
          // FL-2112: only an HDR copy says what it is
          expect(result.fileName).toMatch(/\.(jpg|heic)$/);
          expect(result.fileName!.includes('-HDR.')).toBe(format !== 'sdr-jpeg');
          expect(result.fileName).not.toContain('_still');
          expect(mocks.media.exportPhotoStill).toHaveBeenCalledWith(
            asset.originalPath,
            result.path,
            format,
            asset.checksum,
            undefined,
          );
          expect(asset.livePhotoVideoId).toBe('22222222-2222-4222-8222-222222222222');
          expect(mocks.job.queue).not.toHaveBeenCalled();
          expect(mocks.asset.update).not.toHaveBeenCalled();
        } finally {
          await result.release?.();
        }
        await vitest.waitFor(async () => expect(stat(dirname(result.path))).rejects.toMatchObject({ code: 'ENOENT' }));
      },
    );
    it('refuses changed source identity after rendering and removes unpublished output', async () => {
      const asset = source();
      mocks.asset.getById
        .mockResolvedValueOnce(getForAsset(asset))
        .mockResolvedValueOnce(getForAsset({ ...asset, checksum: Buffer.alloc(32) }));
      await expect(sut.downloadOriginal(AuthFactory.create(), asset.id, { format: 'sdr-jpeg' })).rejects.toBeInstanceOf(
        ConflictException,
      );
      const output = mocks.media.exportPhotoStill.mock.calls[0][1];
      await expect(stat(dirname(output))).rejects.toMatchObject({ code: 'ENOENT' });
    });
    it('gives the worker a content checksum for an external-library photo, whose own checksum covers its path', async () => {
      const asset = source();
      mocks.asset.getById.mockResolvedValue({ ...getForAsset(asset), checksumAlgorithm: ChecksumAlgorithm.sha1Path });
      const content = Buffer.alloc(32, 7);
      mocks.crypto.hashFile.mockResolvedValue(content);
      // a file over the worker's input limit is refused before it is read
      mocks.storage.stat.mockResolvedValue({ size: 512 * 1024 ** 2 } as never);
      await expect(sut.downloadOriginal(AuthFactory.create(), asset.id, { format: 'hdr-jpeg' })).rejects.toBeDefined();
      expect(mocks.crypto.hashFile).not.toHaveBeenCalled();
      mocks.storage.stat.mockResolvedValue({ size: 1024 } as never);
      // the hash follows the request, so it stops when the client goes away
      const request = new AbortController();
      const result = await sut.downloadOriginal(AuthFactory.create(), asset.id, { format: 'hdr-jpeg' }, request.signal);
      try {
        expect(mocks.crypto.hashFile).toHaveBeenCalledWith(asset.originalPath, 'sha256', request.signal);
        expect(mocks.media.exportPhotoStill.mock.calls[0][3]).toEqual(content);
      } finally {
        await result.release?.();
      }
    });

    it('joins cancellation and removes private files without returning an export', async () => {
      const asset = source();
      const abort = new AbortController();
      mocks.media.exportPhotoStill.mockImplementation(() => {
        abort.abort();
        return Promise.resolve();
      });
      await expect(
        sut.downloadOriginal(AuthFactory.create(), asset.id, { format: 'sdr-jpeg' }, abort.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      await expect(stat(dirname(mocks.media.exportPhotoStill.mock.calls[0][1]))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
    it('revalidates download access after rendering', async () => {
      const asset = source();
      mocks.access.asset.checkOwnerAccess.mockResolvedValueOnce(new Set([asset.id])).mockResolvedValue(new Set());
      await expect(sut.downloadOriginal(AuthFactory.create(), asset.id, { format: 'sdr-jpeg' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(stat(dirname(mocks.media.exportPhotoStill.mock.calls[0][1]))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
    it.each([
      [new Error('HDR_RECONSTRUCTION_UNAVAILABLE'), 'hdr_reconstruction_unavailable'],
      [new SharpResourceLimitError('surfaces'), 'photo_export_resource_limit'],
    ])('reports a classified export refusal and removes private output', async (error, code) => {
      const asset = source();
      mocks.media.exportPhotoStill.mockRejectedValue(error);
      try {
        await sut.downloadOriginal(AuthFactory.create(), asset.id, { format: 'sdr-jpeg' });
        expect.unreachable('Export must be refused');
      } catch (error) {
        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as BadRequestException).getResponse()).toMatchObject({ code });
      }
      await expect(stat(dirname(mocks.media.exportPhotoStill.mock.calls[0][1]))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
    it('keeps metadata-hidden shared-link download restrictions before conversion', async () => {
      const asset = source();
      const auth = AuthFactory.from().sharedLink({ showExif: false, allowDownload: true }).build();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      await expect(sut.downloadOriginal(auth, asset.id, { format: 'sdr-jpeg' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mocks.media.exportPhotoStill).not.toHaveBeenCalled();
    });
    it('refuses motion and substituted edits', async () => {
      const asset = source();
      mocks.asset.getById.mockResolvedValueOnce(getForAsset({ ...asset, type: AssetType.Video }));
      await expect(sut.downloadOriginal(AuthFactory.create(), asset.id, { format: 'sdr-jpeg' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      mocks.asset.getForOriginal.mockResolvedValueOnce({ ...asset, editedPath: '/private/edited.jpg' });
      await expect(
        sut.downloadOriginal(AuthFactory.create(), asset.id, { format: 'sdr-jpeg', edited: true }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.media.exportPhotoStill).not.toHaveBeenCalled();
    });
  }
  describe('downloadOriginal location policy (FL-54)', runMovedSuite_15);
  function runMovedSuite_15() {
    const lease = { path: '/tmp/immich-location-free/copy.jpg', release: vitest.fn() };

    const setup = () => {
      const me = UserFactory.create();
      const owner = UserFactory.create();
      const asset = AssetFactory.create({ ownerId: owner.id, originalPath: '/original/photo.jpg' });
      mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForOriginal.mockResolvedValue({ ...asset, editedPath: null });
      mocks.metadata.acquireLocationFreeOriginal.mockResolvedValue(lease);
      return { auth: AuthFactory.create(me), asset };
    };

    it('serves the owner the original bytes without a partner lookup or a copy', async () => {
      const owner = UserFactory.create();
      const asset = AssetFactory.create({ ownerId: owner.id });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForOriginal.mockResolvedValue(asset);

      const response = await sut.downloadOriginal(AuthFactory.create(owner), asset.id, {});

      expect(response.path).toBe(asset.originalPath);
      expect(response.release).toBeUndefined();
      expect(mocks.partner.getAll).not.toHaveBeenCalled();
      expect(mocks.metadata.acquireLocationFreeOriginal).not.toHaveBeenCalled();
    });

    it('serves anyone who can reach an original its bytes untouched (FL-326: locations are always shared)', async () => {
      const { auth, asset } = setup();

      const response = await sut.downloadOriginal(auth, asset.id, {});

      expect(response.path).toBe(asset.originalPath);
      expect(mocks.metadata.acquireLocationFreeOriginal).not.toHaveBeenCalled();
    });

    it('never checks thumbnails or previews, which are re-encoded without metadata', async () => {
      const { auth, asset } = setup();
      mocks.access.asset.checkAlbumAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        thumbhash: null,
        imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
        renditionIdentity: null,
        ownerId: asset.ownerId,
        isEdited: false,
        originalPath: '/original/photo.cr2',
        originalFileName: 'photo.cr2',
        path: '/thumbs/photo-preview.jpeg',
      });

      await sut.viewThumbnail(auth, asset.id, { size: AssetMediaSize.PREVIEW });

      expect(mocks.metadata.acquireLocationFreeOriginal).not.toHaveBeenCalled();
    });

    it('refuses a shared link that hides metadata even when its download flag is on', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForOriginal.mockResolvedValue({ ...asset, editedPath: null });
      const auth = AuthFactory.from().sharedLink({ showExif: false, allowDownload: true }).build();

      await expect(sut.downloadOriginal(auth, asset.id, {})).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.metadata.acquireLocationFreeOriginal).not.toHaveBeenCalled();
    });

    it('serves a shared link that shows metadata the file untouched', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForOriginal.mockResolvedValue({ ...asset, editedPath: null });
      const auth = AuthFactory.from().sharedLink({ showExif: true, allowDownload: true }).build();

      await expect(sut.downloadOriginal(auth, asset.id, {})).resolves.toMatchObject({ path: asset.originalPath });
      expect(mocks.metadata.acquireLocationFreeOriginal).not.toHaveBeenCalled();
    });
  }
  describe('thumbnail delivery (viewThumbnail)', runMovedSuite_16);
  function runMovedSuite_16() {
    describe('a photo of an on-demand library without the size asked for (FL-980)', () => {
      const missing = (originalPath = '/library/photo.jpg') => {
        const asset = AssetFactory.create({ originalPath });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForThumbnail.mockResolvedValue({
          imageEncoding: null,
          renditionIdentity: null,
          ...asset,
          path: null,
        });
        mocks.asset.getForOnDemandThumbnail.mockResolvedValue({
          id: asset.id,
          ownerId: asset.ownerId,
          type: AssetType.Image,
          isEdited: false,
          originalPath,
          isLocked: false,
        });
        mocks.asset.addMissingFile.mockImplementation(({ path }) => Promise.resolve(path));
        return asset;
      };

      it('makes it through the image worker within the time budget and serves it', async () => {
        const asset = missing();
        const response = await sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.THUMBNAIL });

        const path = expect.stringContaining(`${asset.id}_thumbnail.webp`);
        expect(mocks.media.generateThumbnail).toHaveBeenCalledWith(
          '/library/photo.jpg',
          expect.objectContaining({ size: 250, format: 'webp' }),
          expect.stringMatching(/_thumbnail\.webp\..+\.part$/),
          expect.any(AbortSignal),
        );
        expect(mocks.storage.rename).toHaveBeenCalledWith(expect.stringMatching(/\.part$/), path);
        expect(mocks.asset.addMissingFile).toHaveBeenCalledWith(
          expect.objectContaining({ assetId: asset.id, type: AssetFileType.Thumbnail, path, isEdited: false }),
        );
        expect(response).toBeInstanceOf(FileDownloadResponse);
        expect(response).toMatchObject({ path });
        // the rest (the thumbhash, the other sizes, the HDR copies) is the job's
        expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
          name: JobName.AssetGenerateThumbnails,
          data: { id: asset.id, onDemand: true },
        });
      });

      it('keeps and serves the file its thumbnail job saved meanwhile', async () => {
        const asset = missing();
        mocks.asset.addMissingFile.mockResolvedValue('/thumbs/from-the-job.webp');

        const response = await sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.THUMBNAIL });

        expect(response).toMatchObject({ path: '/thumbs/from-the-job.webp' });
        expect(mocks.storage.unlinkIfExists).toHaveBeenCalledWith(
          expect.stringContaining(`${asset.id}_thumbnail.webp`),
        );
      });

      it('hands it to the thumbnail job and answers 202 when the render runs out of time', async () => {
        const asset = missing();
        mocks.media.generateThumbnail.mockRejectedValueOnce(new Error('The operation was aborted due to timeout'));

        const response = await sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.PREVIEW });

        expect(response).toBeInstanceOf(ThumbnailPendingResponse);
        expect(mocks.asset.addMissingFile).not.toHaveBeenCalled();
        expect(mocks.storage.unlink).toHaveBeenCalledWith(expect.stringMatching(/\.part$/));
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.AssetGenerateThumbnails,
          data: { id: asset.id, onDemand: true },
        });
      });

      it('leaves a file the image worker cannot read directly (RAW) to the job', async () => {
        const asset = missing('/library/photo.dng');

        await expect(
          sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.THUMBNAIL }),
        ).resolves.toBeInstanceOf(ThumbnailPendingResponse);
        expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.AssetGenerateThumbnails,
          data: { id: asset.id, onDemand: true },
        });
      });

      it('is still not found for a photo of a library that makes thumbnails ahead', async () => {
        const asset = missing();
        mocks.asset.getForOnDemandThumbnail.mockResolvedValue(void 0);

        await expect(
          sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.THUMBNAIL }),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
      });

      it('FL-2034: batches preview view timestamps for on-demand assets and ignores ahead/uploaded assets', async () => {
        const onDemandAsset = AssetFactory.create({ ownerId: authStub.admin.user.id });
        const uploadedAsset = AssetFactory.create({ ownerId: authStub.admin.user.id });
        mocks.access.asset.checkOwnerAccess.mockImplementation((_userId, ids) => Promise.resolve(new Set(ids)));

        mocks.asset.getForThumbnail.mockResolvedValueOnce({
          ...onDemandAsset,
          imageEncoding: null,
          renditionIdentity: null,
          path: '/thumbs/on-demand.webp',
          libraryThumbnailMode: 'on-demand',
        } as never);
        await sut.viewThumbnail(authStub.admin, onDemandAsset.id, { size: AssetMediaSize.THUMBNAIL });

        // Serving the preview for the same asset deduplicates into the same batch entry.
        mocks.asset.getForThumbnail.mockResolvedValueOnce({
          ...onDemandAsset,
          imageEncoding: null,
          renditionIdentity: null,
          path: '/thumbs/on-demand-preview.jpeg',
          libraryThumbnailMode: 'on-demand',
        } as never);
        await sut.viewThumbnail(authStub.admin, onDemandAsset.id, { size: AssetMediaSize.PREVIEW });

        // Uploaded asset (libraryThumbnailMode: null) is never recorded.
        mocks.asset.getForThumbnail.mockResolvedValueOnce({
          ...uploadedAsset,
          imageEncoding: null,
          renditionIdentity: null,
          path: '/thumbs/uploaded.webp',
          libraryThumbnailMode: null,
        } as never);
        await sut.viewThumbnail(authStub.admin, uploadedAsset.id, { size: AssetMediaSize.THUMBNAIL });

        // No extra DB write per tile before flush.
        expect(mocks.asset.recordPreviewViews).not.toHaveBeenCalled();

        await sut.flushOnDemandPreviewViews();
        expect(mocks.asset.recordPreviewViews).toHaveBeenCalledTimes(1);
        expect(mocks.asset.recordPreviewViews).toHaveBeenCalledWith([
          { assetId: onDemandAsset.id, viewedAt: expect.any(Date) },
        ]);
      });
    });

    it.each([
      { name: 'asks a visitor to wait for a photo just added', minutes: 1, thumbhash: null, pending: true },
      { name: 'stops asking a visitor to wait for an old photo', minutes: 60, thumbhash: null, pending: false },
      { name: 'never waits for a photo that was prepared', minutes: 1, thumbhash: Buffer.from('a'), pending: false },
    ])('FL-2120: $name', async ({ minutes, thumbhash, pending }) => {
      const asset = AssetFactory.create({ createdAt: new Date(Date.now() - minutes * 60_000) });
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        imageEncoding: null,
        renditionIdentity: null,
        ...asset,
        thumbhash,
        path: null,
      });
      mocks.asset.getForOnDemandThumbnail.mockResolvedValue(void 0);
      mocks.asset.getById.mockResolvedValue(asset as never);

      const view = sut.viewThumbnail(authStub.adminSharedLink, asset.id, { size: AssetMediaSize.THUMBNAIL });

      await (pending
        ? expect(view).resolves.toBeInstanceOf(ThumbnailPendingResponse)
        : expect(view).rejects.toBeInstanceOf(NotFoundException));
    });

    it('FL-826: shows the preview where a web-size-only link asks for the full-size copy', async () => {
      const auth = {
        ...authStub.adminSharedLink,
        sharedLink: { ...authStub.adminSharedLink.sharedLink, webSizeOnly: true },
      };
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set(['asset-id']));
      await expect(sut.viewThumbnail(auth, 'asset-id', { size: AssetMediaSize.FULLSIZE })).resolves.toEqual({
        targetSize: AssetMediaSize.PREVIEW,
      });
      expect(mocks.asset.getForThumbnail).not.toHaveBeenCalled();
    });

    it('serves a thumbnail as immutable only for its current thumbhash, and never a preview', async () => {
      const asset = AssetFactory.create();
      const thumbhash = Buffer.from('current');
      const current = thumbhash.toString('base64');
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
        renditionIdentity: null,
        ...asset,
        thumbhash,
        path: '/data/thumb.webp',
      });
      const cacheControl = async (dto: AssetMediaOptionsDto) => {
        const response = await sut.viewThumbnail(authStub.admin, asset.id, dto);
        return (response as FileDownloadResponse).cacheControl;
      };

      await expect(cacheControl({ size: AssetMediaSize.THUMBNAIL, c: current })).resolves.toBe(
        CacheControl.PrivateImmutable,
      );
      await expect(cacheControl({ size: AssetMediaSize.THUMBNAIL, c: 'stale' })).resolves.toBe(
        CacheControl.PrivateWithCache,
      );
      await expect(cacheControl({ size: AssetMediaSize.THUMBNAIL })).resolves.toBe(CacheControl.PrivateWithCache);
      await expect(cacheControl({ size: AssetMediaSize.PREVIEW, c: current })).resolves.toBe(
        CacheControl.PrivateWithCache,
      );
    });

    it('refuses explicit HDR when processing is disabled instead of returning SDR', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
        renditionIdentity: null,
        ...asset,
        path: '/data/preview.jpg',
      });
      await expect(
        sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.PREVIEW, dynamicRange: 'hdr' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('serves an authorized HDR derivative without redirecting to the original', async () => {
      try {
        const asset = AssetFactory.create();
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForThumbnail.mockResolvedValueOnce({
          imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
          renditionIdentity: null,
          ...asset,
          path: '/data/preview.jpg',
        });
        mocks.asset.getForThumbnail.mockResolvedValueOnce({
          imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
          renditionIdentity: '1'.repeat(64),
          ...asset,
          path: '/data/hdr-preview.jpg',
        });
        await expect(
          sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.PREVIEW, dynamicRange: 'hdr' }),
        ).resolves.toMatchObject({ path: '/data/hdr-preview.jpg', contentType: 'image/jpeg' });
        expect(mocks.asset.getForThumbnail).toHaveBeenLastCalledWith(asset.id, AssetFileType.HdrPreview, false);
      } finally {
        vitest.unstubAllEnvs();
      }
    });

    it('lets the browser ask again for an HDR photo whose HDR copy is not made yet', async () => {
      const asset = AssetFactory.from({ ownerId: authStub.admin.user.id })
        .file({ type: AssetFileType.Preview })
        .build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      const ordinary = {
        ...asset,
        path: asset.files[0].path,
        renditionIdentity: null,
        imageEncoding: { dynamicRange: 'hdr' as const, gainMap: 'ultra-hdr', reconstructionAvailable: true },
      };
      mocks.asset.getForThumbnail.mockImplementation((_id, type) =>
        Promise.resolve(type === AssetFileType.HdrPreview ? { ...ordinary, path: null } : ordinary),
      );
      for (const [dynamicRange, cacheControl] of [
        ['auto', CacheControl.PrivateWithoutCache],
        ['sdr', CacheControl.PrivateWithCache],
      ] as const) {
        await expect(
          sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.PREVIEW, dynamicRange }),
        ).resolves.toMatchObject({ path: ordinary.path, cacheControl });
      }
    });

    it('serves the last accepted HDR edit through regeneration and keeps default delivery SDR', async () => {
      try {
        const asset = AssetFactory.from({ ownerId: authStub.admin.user.id })
          .file({ type: AssetFileType.Preview })
          .build();
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForThumbnail.mockResolvedValue({
          ...asset,
          path: asset.files[0].path,
          renditionIdentity: null,
          imageEncoding: { dynamicRange: 'hdr', gainMap: 'ultra-hdr', reconstructionAvailable: true },
        });
        mocks.asset.getCurrentDevelop.mockResolvedValue({
          id: 'revision',
          ownerId: asset.ownerId,
          status: AssetDevelopRevisionStatus.Rendering,
          masterPath: '/old-sdr-master.jpg',
          previewPath: '/old-sdr-preview.jpg',
          hdrMasterPath: '/old-hdr-master.jpg',
          hdrPreviewPath: '/old-hdr-preview.jpg',
          hdrRenditionChecksum: Buffer.alloc(32),
          renderedAt: new Date(),
        });
        for (const [dynamicRange, path] of [
          [undefined, '/old-sdr-preview.jpg'],
          ['sdr', '/old-sdr-preview.jpg'],
          ['auto', '/old-hdr-preview.jpg'],
          ['hdr', '/old-hdr-preview.jpg'],
        ] as const) {
          await expect(
            sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.PREVIEW, edited: true, dynamicRange }),
          ).resolves.toMatchObject({ path, cacheControl: CacheControl.PrivateWithoutCache });
        }
      } finally {
        vitest.unstubAllEnvs();
      }
    });

    it.each(['auto', 'sdr'] as const)(
      'keeps an unedited SDR source full resolution in %s viewing',
      async (dynamicRange) => {
        const asset = AssetFactory.create({ originalPath: '/data/original.jpg', isEdited: false });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForThumbnail.mockResolvedValue({
          ...asset,
          path: null,
          renditionIdentity: null,
          imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
        });
        await expect(
          sut.viewThumbnail(authStub.admin, asset.id, {
            size: AssetMediaSize.FULLSIZE,
            edited: true,
            dynamicRange,
          }),
        ).resolves.toEqual({ targetSize: 'original' });
      },
    );

    it.each([
      { allowDownload: false, showExif: true },
      { allowDownload: true, showExif: false },
    ])('keeps restricted shared viewers on sanitized SDR pixels (%j)', async (policy) => {
      const asset = AssetFactory.create({ originalPath: '/data/original.jpg', isEdited: false });
      const auth = AuthFactory.from().sharedLink(policy).build();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        ...asset,
        path: null,
        renditionIdentity: null,
        imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
      });
      await expect(
        sut.viewThumbnail(auth, asset.id, {
          size: AssetMediaSize.FULLSIZE,
          edited: true,
          dynamicRange: 'auto',
        }),
      ).resolves.toEqual({ targetSize: AssetMediaSize.PREVIEW });
    });

    it('does not bypass a legacy edit for full-resolution SDR viewing', async () => {
      const asset = AssetFactory.create({ originalPath: '/data/original.jpg', isEdited: true });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        ...asset,
        path: '/data/edited.jpg',
        renditionIdentity: null,
        imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
      });
      await expect(
        sut.viewThumbnail(authStub.admin, asset.id, {
          size: AssetMediaSize.FULLSIZE,
          edited: true,
          dynamicRange: 'sdr',
        }),
      ).resolves.toMatchObject({ path: '/data/edited.jpg' });
    });

    it('does not redirect an HDR or unknown source to the original for default SDR viewing', async () => {
      const asset = AssetFactory.from({ originalPath: '/data/original.jpg' }).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      for (const dynamicRange of ['hdr', 'unknown'] as const) {
        mocks.asset.getForThumbnail.mockResolvedValue({
          renditionIdentity: null,
          ...asset,
          path: null,
          imageEncoding: { dynamicRange, gainMap: 'none', reconstructionAvailable: false },
        });
        await expect(sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.FULLSIZE })).resolves.toEqual({
          targetSize: AssetMediaSize.PREVIEW,
        });
      }
    });

    it('never redirects a not-yet-inspected web image to the original', async () => {
      const asset = AssetFactory.from({ originalPath: '/data/original.jpg' }).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        renditionIdentity: null,
        ...asset,
        path: null,
        imageEncoding: null,
      });
      // the encoding backfill decides first; an uninspected image may be HDR, so it is never served as the upstream original
      await expect(sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.FULLSIZE })).resolves.toEqual({
        targetSize: AssetMediaSize.PREVIEW,
      });
    });

    it('serves the owner current develop pixels but keeps the face source on ordinary edited pixels', async () => {
      const asset = AssetFactory.from({ ownerId: authStub.admin.user.id })
        .file({ type: AssetFileType.Preview, path: '/data/legacy-preview.jpg' })
        .build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
        renditionIdentity: null,
        ...asset,
        path: '/data/legacy-preview.jpg',
      });
      mocks.asset.getCurrentDevelop.mockResolvedValue({
        id: 'revision-id',
        ownerId: asset.ownerId,
        status: AssetDevelopRevisionStatus.Rendered,
        previewPath: '/data/develop-preview.jpg',
        masterPath: '/data/develop-master.jpg',
      });

      await expect(
        sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.PREVIEW, edited: true }),
      ).resolves.toMatchObject({ path: '/data/develop-preview.jpg', cacheControl: CacheControl.PrivateWithoutCache });
      mocks.systemMetadata.get.mockResolvedValue(null as never);
      await expect(
        sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.FULLSIZE, edited: true }, 'relay'),
      ).resolves.toMatchObject({ path: '/data/develop-preview.jpg' });
      await expect(
        sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.PREVIEW, edited: true, faceSource: true }),
      ).resolves.toMatchObject({ path: '/data/legacy-preview.jpg' });
      expect(mocks.asset.getCurrentDevelop).toHaveBeenCalledTimes(2);
    });

    registerCases([
      [
        'enforces asset view access before serving a thumbnail',
        async () => {
          await expect(sut.viewThumbnail(authStub.admin, 'id', {})).rejects.toBeInstanceOf(BadRequestException);
          expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
            userStub.admin.id,
            new Set(['id']),
            undefined,
          );
          expect(mocks.access.asset.checkAlbumAccess).toHaveBeenCalledWith(userStub.admin.id, new Set(['id']));
        },
      ],
    ]);
    it('allows full-size files except through the relay while originals are not allowed there (FL-161)', async () => {
      mocks.systemMetadata.get.mockResolvedValue(null as never);
      await expect(sut.fullSizeAllowed(null)).resolves.toBe(true);
      await expect(sut.fullSizeAllowed('lan')).resolves.toBe(true);
      await expect(sut.fullSizeAllowed('wan')).resolves.toBe(true);
      await expect(sut.fullSizeAllowed('relay')).resolves.toBe(false);
    });

    it('serves the preview instead of redirecting to the original through the relay (FL-161)', async () => {
      const asset = AssetFactory.from({ originalPath: '/data/library/admin/image.jpeg' }).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
        renditionIdentity: null,
        ...asset,
        path: null,
      });
      mocks.systemMetadata.get.mockResolvedValue(null as never);

      await expect(
        sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.FULLSIZE }, 'relay'),
      ).resolves.toEqual({ targetSize: AssetMediaSize.PREVIEW });
      await expect(
        sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.FULLSIZE }, 'wan'),
      ).resolves.toEqual({
        targetSize: 'original',
      });
      await expect(sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.FULLSIZE })).resolves.toEqual({
        targetSize: 'original',
      });
    });

    it('redirects to the original through the relay once an administrator allowed originals there (FL-161)', async () => {
      const asset = AssetFactory.from({ originalPath: '/data/library/admin/image.jpeg' }).build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForThumbnail.mockResolvedValue({
        imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false },
        renditionIdentity: null,
        ...asset,
        path: null,
      });
      mocks.systemMetadata.get.mockResolvedValue({
        frameleafCloud: { remoteAccess: { allowOriginalsOverRelay: true, allowPasswordOverRelay: false } },
      } as never);

      await expect(
        sut.viewThumbnail(authStub.admin, asset.id, { size: AssetMediaSize.FULLSIZE }, 'relay'),
      ).resolves.toEqual({ targetSize: 'original' });
    });

    registerCases([
      [
        'falls back to preview derivative when the thumbnail file is missing',
        async () => {
          const record = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForThumbnail.mockResolvedValue(sdrThumbnailMeta(record));
          await expect(
            sut.viewThumbnail(authStub.admin, record.id, { size: AssetMediaSize.THUMBNAIL }),
          ).resolves.toEqual(
            new FileDownloadResponse({
              viewerId: expect.any(String),
              path: record.files[0].path,
              cacheControl: CacheControl.PrivateWithCache,
              contentType: 'image/jpeg',
              fileName: `IMG_${record.id}_thumbnail.jpg`,
              vary: 'Accept',
            }),
          );
        },
      ],
    ]);

    registerCases([
      [
        'serves the preview file when PREVIEW size is requested',
        async () => {
          const record = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForThumbnail.mockResolvedValue(sdrThumbnailMeta(record));
          await expect(sut.viewThumbnail(authStub.admin, record.id, { size: AssetMediaSize.PREVIEW })).resolves.toEqual(
            new FileDownloadResponse({
              viewerId: expect.any(String),
              path: record.files[0].path,
              cacheControl: CacheControl.PrivateWithCache,
              contentType: 'image/jpeg',
              fileName: `IMG_${record.id}_preview.jpg`,
              vary: 'Accept',
            }),
          );
        },
      ],
    ]);

    registerCases([
      [
        'falls back to application/octet-stream for unrecognized thumbnail file extensions',
        async () => {
          const record = AssetFactory.from()
            .file({ type: AssetFileType.Thumbnail, path: '/uploads/user-id/webp/path.ext' })
            .build();
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForThumbnail.mockResolvedValue(sdrThumbnailMeta(record));
          await expect(
            sut.viewThumbnail(authStub.admin, record.id, { size: AssetMediaSize.THUMBNAIL }),
          ).resolves.toEqual(
            new FileDownloadResponse({
              viewerId: expect.any(String),
              path: record.files[0].path,
              cacheControl: CacheControl.PrivateWithCache,
              contentType: 'application/octet-stream',
              fileName: `IMG_${record.id}_thumbnail.ext`,
              vary: 'Accept',
            }),
          );
          expect(mocks.asset.getForThumbnail).toHaveBeenCalledWith(record.id, AssetFileType.Thumbnail, false);
        },
      ],
    ]);
    it.each([
      { label: 'default (omitted edited)', editedParam: undefined, expectedEdited: false, isEditedFile: false },
      { label: 'edited=true', editedParam: true, expectedEdited: true, isEditedFile: true },
      { label: 'edited=false', editedParam: false, expectedEdited: false, isEditedFile: false },
    ])(
      'requests edited=$expectedEdited thumbnail for $label',
      async ({ editedParam, expectedEdited, isEditedFile }) => {
        const record = AssetFactory.from().file({ type: AssetFileType.Thumbnail, isEdited: isEditedFile }).build();
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
        mocks.asset.getForThumbnail.mockResolvedValue(sdrThumbnailMeta(record));

        const dto =
          editedParam === undefined
            ? { size: AssetMediaSize.THUMBNAIL }
            : { size: AssetMediaSize.THUMBNAIL, edited: editedParam };

        await expect(sut.viewThumbnail(authStub.admin, record.id, dto)).resolves.toEqual(
          new FileDownloadResponse({
            viewerId: expect.any(String),
            path: record.files[0].path,
            cacheControl: CacheControl.PrivateWithCache,
            contentType: 'image/jpeg',
            fileName: `IMG_${record.id}_thumbnail.jpg`,
            vary: 'Accept',
          }),
        );
        expect(mocks.asset.getForThumbnail).toHaveBeenCalledWith(record.id, AssetFileType.Thumbnail, expectedEdited);
      },
    );
    registerCases([
      [
        'requests edited thumbnail when accessed via a shared link',
        async () => {
          const record = AssetFactory.from().file({ type: AssetFileType.Thumbnail }).build();
          mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForThumbnail.mockResolvedValue(sdrThumbnailMeta(record));
          await expect(
            sut.viewThumbnail(authStub.adminSharedLink, record.id, { size: AssetMediaSize.THUMBNAIL, edited: true }),
          ).resolves.toEqual(
            new FileDownloadResponse({
              path: record.files[0].path,
              cacheControl: CacheControl.PrivateWithCache,
              contentType: 'image/jpeg',
              fileName: `IMG_${record.id}_thumbnail.jpg`,
              vary: 'Accept',
            }),
          );
          expect(mocks.asset.getForThumbnail).toHaveBeenCalledWith(record.id, AssetFileType.Thumbnail, true);
        },
      ],
    ]);

    registerCases([
      [
        'strips original filename from thumbnail response when shared link has showExif=false',
        async () => {
          const record = AssetFactory.from().file({ type: AssetFileType.Preview }).build();
          mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForThumbnail.mockResolvedValue(sdrThumbnailMeta(record));
          const noExifLink = AuthFactory.from().sharedLink({ showExif: false }).build();
          await expect(sut.viewThumbnail(noExifLink, record.id, { size: AssetMediaSize.PREVIEW })).resolves.toEqual(
            new FileDownloadResponse({
              path: record.files[0].path,
              cacheControl: CacheControl.PrivateWithCache,
              contentType: 'image/jpeg',
              fileName: `${record.id}_preview.jpg`,
              vary: 'Accept',
            }),
          );
        },
      ],
    ]);
  }
  describe('playbackStudioHdrVideo (FL-97)', runMovedSuite_17);
  function runMovedSuite_17() {
    const video = { originalPath: '/original/v.mov', encodedVideoPath: null, editedVideoPath: null };

    it('serves the current Studio HDR intermediate under playback access and location rules', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForVideo.mockResolvedValue({ ...video, ownerId: authStub.admin.user.id });
      mocks.asset.getCurrentStudioHdrIntermediates.mockResolvedValue(
        new Map([[asset.id, '/encoded/v-studio-hdr.mp4']]),
      );

      await expect(sut.playbackStudioHdrVideo(authStub.admin, asset.id)).resolves.toEqual(
        new FileDownloadResponse({
          viewerId: expect.any(String),
          path: '/encoded/v-studio-hdr.mp4',
          contentType: 'video/mp4',
          cacheControl: CacheControl.PrivateWithCache,
        }),
      );
      expect(mocks.asset.getCurrentStudioHdrIntermediates).toHaveBeenCalledWith([asset.id]);
    });

    it('is not found without a current intermediate (none yet, a replaced original or a published edit)', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForVideo.mockResolvedValue({ ...video, ownerId: authStub.admin.user.id });

      await expect(sut.playbackStudioHdrVideo(authStub.admin, asset.id)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('requires asset.view access, as playback does', async () => {
      await expect(sut.playbackStudioHdrVideo(authStub.admin, 'id')).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.asset.getCurrentStudioHdrIntermediates).not.toHaveBeenCalled();
    });

    it('never serves a shared link, even one that may view the asset', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getCurrentStudioHdrIntermediates.mockResolvedValue(
        new Map([[asset.id, '/encoded/v-studio-hdr.mp4']]),
      );

      await expect(sut.playbackStudioHdrVideo(authStub.adminSharedLink, asset.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mocks.asset.getCurrentStudioHdrIntermediates).not.toHaveBeenCalled();
    });
  }
  describe('video playback delivery (playbackVideo)', runMovedSuite_18);
  function runMovedSuite_18() {
    it('playbackVideo of an encrypted asset never uses HLS: the encoded MP4 is decrypted for the viewer (FL-721)', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.EncodedVideo, path: '/path/to/encoded/video.mp4' })
        .build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getLockedEncryptionItems.mockResolvedValue([
        { id: asset.id, ownerId: authStub.admin.user.id, pending: false, mode: 'pin' as const },
      ]);
      mocks.asset.getForVideo.mockResolvedValue({
        originalPath: asset.originalPath,
        encodedVideoPath: asset.files[0].path,
        editedVideoPath: null,
        ownerId: authStub.admin.user.id,
      });

      const response = await sut.playbackVideo(authStub.admin, asset.id);

      expect(response.path).toBe('/path/to/encoded/video.mp4');
      expect(response.contentType).toBe('video/mp4');
      expect(response.viewerId).toBe(authStub.admin.user.id);
      expect(mocks.websocket.serverSend).not.toHaveBeenCalled();
    });

    registerCases([
      [
        'enforces asset view access before streaming a video',
        async () => {
          await expect(sut.playbackVideo(authStub.admin, 'id')).rejects.toBeInstanceOf(BadRequestException);
          expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
            userStub.admin.id,
            new Set(['id']),
            undefined,
          );
          expect(mocks.access.asset.checkAlbumAccess).toHaveBeenCalledWith(userStub.admin.id, new Set(['id']));
        },
      ],
    ]);

    registerCases([
      [
        'throws NotFoundException when video metadata cannot be loaded',
        async () => {
          const record = AssetFactory.create();
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          await expect(sut.playbackVideo(authStub.admin, record.id)).rejects.toBeInstanceOf(NotFoundException);
        },
      ],
    ]);

    registerCases([
      [
        'streams the transcoded MP4 when encodedVideoPath is present',
        async () => {
          const record = AssetFactory.from()
            .file({ type: AssetFileType.EncodedVideo, path: '/path/to/encoded/video.mp4' })
            .build();
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForVideo.mockResolvedValue({
            originalPath: record.originalPath,
            encodedVideoPath: record.files[0].path,
            editedVideoPath: null,
            ownerId: authStub.admin.user.id,
          });
          await expect(sut.playbackVideo(authStub.admin, record.id)).resolves.toEqual(
            new FileDownloadResponse({
              viewerId: expect.any(String),
              path: '/path/to/encoded/video.mp4',
              cacheControl: CacheControl.PrivateWithCache,
              contentType: 'video/mp4',
            }),
          );
        },
      ],
    ]);
    it('should prefer the edited encoded video path if available', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.EncodedVideo, path: '/path/to/encoded/video.mp4' })
        .file({ type: AssetFileType.EncodedVideo, path: '/path/to/encoded/video_edited.mp4', isEdited: true })
        .build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForVideo.mockResolvedValue({
        originalPath: asset.originalPath,
        encodedVideoPath: '/path/to/encoded/video.mp4',
        editedVideoPath: '/path/to/encoded/video_edited.mp4',
        ownerId: authStub.admin.user.id,
      });

      await expect(sut.playbackVideo(authStub.admin, asset.id)).resolves.toEqual(
        new FileDownloadResponse({
          viewerId: expect.any(String),
          path: '/path/to/encoded/video_edited.mp4',
          cacheControl: CacheControl.PrivateWithCache,
          contentType: 'video/mp4',
        }),
      );
    });

    it('plays the unedited source for the owner when the quick editor asks (FL-113)', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForVideo.mockResolvedValue({
        originalPath: asset.originalPath,
        encodedVideoPath: '/path/to/encoded/video.mp4',
        editedVideoPath: '/path/to/encoded/video_edited.mp4',
        ownerId: authStub.admin.user.id,
      });

      await expect(sut.playbackVideo(authStub.admin, asset.id, false)).resolves.toEqual(
        new FileDownloadResponse({
          viewerId: expect.any(String),
          path: '/path/to/encoded/video.mp4',
          cacheControl: CacheControl.PrivateWithCache,
          contentType: 'video/mp4',
        }),
      );
    });

    it('never gives anyone but the owner the unedited source', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForVideo.mockResolvedValue({
        originalPath: asset.originalPath,
        encodedVideoPath: '/path/to/encoded/video.mp4',
        editedVideoPath: '/path/to/encoded/video_edited.mp4',
        ownerId: 'someone-else',
      });

      await expect(sut.playbackVideo(authStub.admin, asset.id, false)).resolves.toEqual(
        new FileDownloadResponse({
          viewerId: expect.any(String),
          path: '/path/to/encoded/video_edited.mp4',
          cacheControl: CacheControl.PrivateWithCache,
          contentType: 'video/mp4',
        }),
      );
    });

    registerCases([
      [
        'falls back to streaming originalPath when no encoded derivative exists',
        async () => {
          const record = AssetFactory.create({ type: AssetType.Video, originalPath: '/original/path.ext' });
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([record.id]));
          mocks.asset.getForVideo.mockResolvedValue({
            originalPath: record.originalPath,
            encodedVideoPath: null,
            editedVideoPath: null,
            ownerId: authStub.admin.user.id,
          });
          await expect(sut.playbackVideo(authStub.admin, record.id)).resolves.toEqual(
            new FileDownloadResponse({
              viewerId: expect.any(String),
              path: record.originalPath,
              cacheControl: CacheControl.PrivateWithCache,
              contentType: 'application/octet-stream',
            }),
          );
        },
      ],
    ]);
  }
  describe('bulk checksum pre-check (bulkUploadCheck)', runMovedSuite_19);
  function runMovedSuite_19() {
    it('should name Locked duplicates only for the elevated owner (FL-34)', async () => {
      const file1 = Buffer.from('d2947b871a706081be194569951b7db246907957', 'hex');
      mocks.asset.getByChecksums.mockResolvedValue([]);

      await sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: file1.toString('hex') }] });
      expect(mocks.asset.getByChecksums).toHaveBeenNthCalledWith(1, authStub.admin.user.id, [file1]);
      mocks.asset.getByChecksums.mockClear();

      const elevated = authStub.adminWithElevatedPermission;
      await sut.bulkUploadCheck(elevated, { assets: [{ id: '1', checksum: file1.toString('hex') }] });
      expect(mocks.asset.getByChecksums).toHaveBeenLastCalledWith(elevated.user.id, [file1], {
        lockedOwnerId: elevated.user.id,
      });
    });

    describe('a duplicate this session may not see', () => {
      const file1 = Buffer.from('d2947b871a706081be194569951b7db246907957', 'hex');
      const locked = {
        id: 'locked-asset',
        checksum: file1,
        deletedAt: null,
        status: AssetStatus.Active,
        originalPath: '/data/upload/locked-asset',
        libraryId: null,
        isExternal: false,
      };
      const check = (auth = authStub.admin) =>
        sut.bulkUploadCheck(auth, { assets: [{ id: '1', checksum: file1.toString('hex') }] });

      it('rejects a Locked duplicate without naming it, so the file is not sent again', async () => {
        mocks.asset.getByChecksums.mockImplementation((_userId, _checksums, options) =>
          Promise.resolve(options?.lockedOwnerId ? [locked] : []),
        );

        await expect(check()).resolves.toEqual({
          results: [{ id: '1', action: AssetUploadAction.REJECT, reason: AssetRejectReason.DUPLICATE }],
        });
        expect(mocks.asset.getByChecksums).toHaveBeenLastCalledWith(authStub.admin.user.id, [file1], {
          lockedOwnerId: authStub.admin.user.id,
        });
      });

      it('accepts it when its original is gone, so the upload can repair it', async () => {
        mocks.asset.getByChecksums.mockImplementation((_userId, _checksums, options) =>
          Promise.resolve(options?.lockedOwnerId ? [locked] : []),
        );
        mocks.storage.checkFileExists.mockResolvedValue(false);
        mocks.storage.stat.mockImplementation(goneButMounted);

        await expect(check()).resolves.toEqual({ results: [{ id: '1', action: AssetUploadAction.ACCEPT }] });
      });

      it('does not look again for the unlocked owner, who already sees it', async () => {
        await check(authStub.adminWithElevatedPermission);
        expect(mocks.asset.getByChecksums).toHaveBeenCalledTimes(1);
      });

      it('leaves a visible Trash match the upload brings back alone', async () => {
        const trashed = { ...locked, deletedAt: new Date(), status: AssetStatus.Trashed };
        mocks.asset.getByChecksums.mockResolvedValue([trashed]);
        mocks.user.getMetadata.mockResolvedValue([
          { key: UserMetadataKey.Preferences, value: { trash: { reuploadUntil: '2999-01-01T00:00:00.000Z' } } },
        ] as never);

        await expect(check()).resolves.toEqual({ results: [{ id: '1', action: AssetUploadAction.ACCEPT }] });
        expect(mocks.asset.getByChecksums).toHaveBeenCalledTimes(1);
      });
    });

    registerCases([
      [
        'matches duplicates across both hex and base64 checksum encodings',
        async () => {
          const firstHash = Buffer.from('d2947b871a706081be194569951b7db246907957', 'hex');
          const secondHash = Buffer.from('53be335e99f18a66ff12e9a901c7a6171dd76573', 'hex');
          mocks.asset.getByChecksums.mockResolvedValue([
            {
              id: 'asset-1',
              checksum: firstHash,
              deletedAt: null,
              status: AssetStatus.Active,
              originalPath: '/data/upload/asset-1',
              libraryId: null,
              isExternal: false,
            },
            {
              id: 'asset-2',
              checksum: secondHash,
              deletedAt: null,
              status: AssetStatus.Active,
              originalPath: '/data/upload/asset-2',
              libraryId: null,
              isExternal: false,
            },
          ]);
          await expect(
            sut.bulkUploadCheck(authStub.admin, {
              assets: [
                { id: '1', checksum: firstHash.toString('hex') },
                { id: '2', checksum: secondHash.toString('base64') },
              ],
            }),
          ).resolves.toEqual({
            results: [
              {
                id: '1',
                assetId: 'asset-1',
                action: AssetUploadAction.REJECT,
                reason: AssetRejectReason.DUPLICATE,
                isTrashed: false,
              },
              {
                id: '2',
                assetId: 'asset-2',
                action: AssetUploadAction.REJECT,
                reason: AssetRejectReason.DUPLICATE,
                isTrashed: false,
              },
            ],
          });
          expect(mocks.asset.getByChecksums).toHaveBeenCalledWith(authStub.admin.user.id, [firstHash, secondHash]);
        },
      ],
    ]);

    it('should detect a duplicate when the client sends sha1 and the asset is stored as sha256', async () => {
      // Upstream Immich clients pre-check with sha1; this fork persists sha256,
      // so without the translation every already-uploaded file is re-sent and
      // only rejected at the unique constraint.
      const sha1 = Buffer.from('d2947b871a706081be194569951b7db246907957', 'hex');
      const sha256 = Buffer.from('9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', 'hex');

      mocks.forkSchema.getChecksumTranslations.mockResolvedValue([{ sha1, checksum: sha256 }]);
      mocks.asset.getByChecksums.mockResolvedValue([
        {
          id: 'asset-1',
          checksum: sha256,
          deletedAt: null,
          status: AssetStatus.Active,
          originalPath: '/data/upload/asset-1',
          libraryId: null,
          isExternal: false,
        },
      ]);

      await expect(
        sut.bulkUploadCheck(authStub.admin, { assets: [{ id: '1', checksum: sha1.toString('hex') }] }),
      ).resolves.toEqual({
        results: [
          {
            id: '1',
            assetId: 'asset-1',
            action: AssetUploadAction.REJECT,
            reason: AssetRejectReason.DUPLICATE,
            isTrashed: false,
          },
        ],
      });

      expect(mocks.asset.getByChecksums).toHaveBeenCalledWith(authStub.admin.user.id, [sha1, sha256]);
    });
    registerCases([
      [
        'marks unmatched checksums as ACCEPT alongside REJECT duplicates',
        async () => {
          const firstHash = Buffer.from('d2947b871a706081be194569951b7db246907957', 'hex');
          const secondHash = Buffer.from('53be335e99f18a66ff12e9a901c7a6171dd76573', 'hex');
          mocks.asset.getByChecksums.mockResolvedValue([
            {
              id: 'asset-1',
              checksum: firstHash,
              deletedAt: null,
              status: AssetStatus.Active,
              originalPath: '/data/upload/asset-1',
              libraryId: null,
              isExternal: false,
            },
          ]);
          await expect(
            sut.bulkUploadCheck(authStub.admin, {
              assets: [
                { id: '1', checksum: firstHash.toString('hex') },
                { id: '2', checksum: secondHash.toString('base64') },
              ],
            }),
          ).resolves.toEqual({
            results: [
              {
                id: '1',
                assetId: 'asset-1',
                action: AssetUploadAction.REJECT,
                reason: AssetRejectReason.DUPLICATE,
                isTrashed: false,
              },
              { id: '2', action: AssetUploadAction.ACCEPT },
            ],
          });
          expect(mocks.asset.getByChecksums).toHaveBeenCalledWith(authStub.admin.user.id, [firstHash, secondHash]);
        },
      ],
    ]);

    it('should hide duplicate checksum matches in hidden NSFW mode', async () => {
      const file1 = Buffer.from('d2947b871a706081be194569951b7db246907957', 'hex');
      const file2 = Buffer.from('53be335e99f18a66ff12e9a901c7a6171dd76573', 'hex');

      mocks.asset.getByChecksums.mockResolvedValue([
        {
          id: 'asset-1',
          checksum: file1,
          deletedAt: null,
          status: AssetStatus.Active,
          originalPath: '/data/upload/asset-1',
          libraryId: null,
          isExternal: false,
        },
      ]);

      await expect(
        sut.bulkUploadCheck(
          { ...authStub.admin, hideNsfwAssets: true },
          {
            assets: [
              { id: '1', checksum: file1.toString('hex') },
              { id: '2', checksum: file2.toString('base64') },
            ],
          },
        ),
      ).resolves.toEqual({
        results: [
          {
            id: '1',
            assetId: 'asset-1',
            action: AssetUploadAction.REJECT,
            reason: AssetRejectReason.DUPLICATE,
            isTrashed: false,
          },
          {
            id: '2',
            action: AssetUploadAction.ACCEPT,
          },
        ],
      });

      expect(mocks.asset.getByChecksums).toHaveBeenCalledWith(authStub.admin.user.id, [file1, file2], {
        excludeNsfw: true,
      });
    });
  }
  describe('upload failure cleanup (onUploadError)', runMovedSuite_20);
  function runMovedSuite_20() {
    registerCases([
      [
        'queues FileDelete for the staged upload path when request handling fails',
        async () => {
          const req = { body: {}, user: authStub.user1 } as AuthRequest;
          const stagedFile = {
            fieldname: UploadFieldName.ASSET_DATA,
            originalname: 'image.jpg',
            mimetype: 'image/jpeg',
            buffer: Buffer.from(''),
            size: 1000,
            uuid: 'random-uuid',
            checksum: Buffer.from('checksum', 'utf8'),
            originalPath: '/data/upload/user-id/ra/nd/random-uuid.jpg',
          } as unknown as Express.Multer.File;
          await sut.onUploadError(req, stagedFile);
          expect(mocks.job.queue).toHaveBeenCalledWith({
            name: JobName.FileDelete,
            data: { files: [expect.stringContaining('/data/upload/user-id/ra/nd/random-uuid.jpg')] },
          });
        },
      ],
    ]);
  }
  function resetOuterSuite_1() {
    clearConfigCache();
    const context = newTestService(AssetMediaService);
    sut = context.sut;
    mocks = context.mocks;
    retainFile.mockReset();
    mocks.session.getByUserId.mockResolvedValue([]);
    mocks.partner.getAll.mockResolvedValue([]);
    mocks.asset.getByChecksums.mockResolvedValue([]);
    mocks.storage.checkFileExists.mockResolvedValue(true);
    mocks.user.getMetadata.mockResolvedValue([]);
    mocks.sharedLink.recordUpload.mockResolvedValue();
    mocks.sharedLink.countUploads.mockResolvedValue(0);
  }
}
function buildFixture_file1_1() {
  return Buffer.from('d2947b871a706081be194569951b7db246907957', 'hex');
}
function buildFixture_uploadFile_2() {
  return makeValue(() =>
    makeValue(() =>
      makeValue(() => ({
        nullAuth: {
          auth: null,
          body: {},
          fieldName: UploadFieldName.ASSET_DATA,
          file: {
            uuid: 'random-uuid',
            checksum: Buffer.from('checksum', 'utf8'),
            originalPath: '/data/library/admin/image.jpeg',
            originalName: 'image.jpeg',
            size: 1000,
          },
        },
        filename: (fieldName: UploadFieldName, name: string, body: UploadBody = {}) => ({
          auth: authStub.admin,
          body,
          fieldName,
          file: {
            uuid: 'random-uuid',
            mimeType: 'image/jpeg',
            checksum: Buffer.from('checksum', 'utf8'),
            originalPath: `/data/admin/${name}`,
            originalName: name,
            size: 1000,
          },
        }),
      })),
    ),
  );
}
function buildFixture_supportedImageExts_3() {
  return [
    '.3fr',
    '.ari',
    '.arw',
    '.avif',
    '.cap',
    '.cin',
    '.cr2',
    '.cr3',
    '.crw',
    '.dcr',
    '.dng',
    '.erf',
    '.fff',
    '.gif',
    '.gpr',
    '.heic',
    '.heif',
    '.iiq',
    '.jp2',
    '.jpeg',
    '.jpg',
    '.jxl',
    '.k25',
    '.kdc',
    '.mpo',
    '.mrw',
    '.nef',
    '.orf',
    '.ori',
    '.pef',
    '.png',
    '.psd',
    '.raf',
    '.raw',
    '.rwl',
    '.sr2',
    '.srf',
    '.srw',
    '.svg',
    '.tiff',
    '.webp',
    '.x3f',
  ];
}
function buildFixture_supportedVideoExts_4() {
  return [
    '.3gp',
    '.avi',
    '.flv',
    '.m2t',
    '.m2ts',
    '.mkv',
    '.mov',
    '.mp4',
    '.mpg',
    '.mts',
    '.mxf',
    '.ts',
    '.vob',
    '.webm',
    '.wmv',
  ];
}
function buildFixture_extensionMatrix_5() {
  return [
    {
      label: 'asset images',
      fieldName: UploadFieldName.ASSET_DATA,
      valid: supportedImageExts,
      invalid: ['.html', '.xml'],
    },
    {
      label: 'asset videos',
      fieldName: UploadFieldName.ASSET_DATA,
      valid: supportedVideoExts,
      invalid: ['.html', '.xml'],
    },
    {
      label: 'sidecar',
      fieldName: UploadFieldName.SIDECAR_DATA,
      valid: ['.xmp'],
      invalid: ['.html', '.jpeg', '.jpg', '.mov', '.mp4', '.xml'],
    },
    {
      label: 'profile',
      fieldName: UploadFieldName.PROFILE_DATA,
      valid: ['.avif', '.dng', '.heic', '.heif', '.jpeg', '.jpg', '.png', '.webp'],
      invalid: ['.arf', '.cr2', '.html', '.mov', '.mp4', '.xml'],
    },
  ];
}
function buildFixture_createDto_6() {
  return Object.freeze({
    fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
    fileModifiedAt: new Date('2022-06-19T23:41:36.910Z'),
    isFavorite: false,
  }) as AssetMediaCreateDto;
}
function buildFixture_assetEntity_7() {
  return makeValue(() =>
    Object.freeze({
      id: 'id_1',
      ownerId: 'user_id_1',
      type: AssetType.Video,
      originalPath: 'fake_path/asset_1.jpeg',
      physicalOriginalFileId: null,
      fileModifiedAt: new Date('2022-06-19T23:41:36.910Z'),
      fileCreatedAt: new Date('2022-06-19T23:41:36.910Z'),
      updatedAt: new Date('2022-06-19T23:41:36.910Z'),
      isFavorite: false,
      duration: null,
      files: [] as AssetFile[],
      exifInfo: { latitude: 49.533547, longitude: 10.703075 },
      livePhotoVideoId: null,
    }),
  );
}
function registerCases(entries: ReadonlyArray<readonly [string, () => Promise<void> | void, number?]>) {
  for (const [label, run, timeout] of entries) {
    it(label, run, timeout);
  }
}
function makeValue<T>(factory: () => T): T {
  return factory();
}
