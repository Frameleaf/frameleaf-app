import { BadRequestException } from '@nestjs/common';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as vitestMod from 'vitest';
import type { DownloadResponseDto } from 'src/dtos/download.dto.js';
import { AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import { AssetType, AssetVisibility, UserMetadataKey } from 'src/enum.js';
import { DownloadService } from 'src/services/download.service.js';
import { LockedKeyUnavailableError } from 'src/utils/locked-read.js';
import * as assetFactoryMod from 'test/factories/asset.factory.js';
import * as authStubMod from 'test/fixtures/auth.stub.js';
import { lockedFixture } from 'test/fixtures/locked.stub.js';
import { newDate, newUuid } from 'test/small.factory.js';
import { type ServiceMocks, makeStream, newTestService } from 'test/utils.js';

const { AssetFactory } = assetFactoryMod;
const { authStub } = authStubMod;
const { vitest } = vitestMod;
/** FL-423: an asset as `getByIdsWithAllRelationsButStacks` reads it for the person downloading. */
const described = ({ id, ownerId, originalFileName, visibility }: ReturnType<typeof AssetFactory.create>) => ({
  ...AssetFactory.from({ id, ownerId, originalFileName, visibility, localDateTime: new Date('2024-07-01T10:00:00Z') })
    .exif({
      assetId: id,
      dateTimeOriginal: new Date('2024-07-01T16:00:00Z'),
      timeZone: 'America/Edmonton',
      latitude: 51.1784,
      longitude: -115.5708,
      description: 'Lake Louise at dawn',
      rating: 4,
      orientation: '6',
    })
    .face({}, (face) => face.person({ name: 'Ana' }))
    .face({}, (face) => face.person({ name: 'Hidden person', isHidden: true }))
    .build(),
  tags: [
    {
      id: newUuid(),
      value: 'Travel/Canada/Banff',
      parentId: null,
      color: null,
      createdAt: newDate(),
      updatedAt: newDate(),
    },
  ],
});

/** Download rows as the repository streams them; these tests only read ids, Live Photo links and sizes. */
const downloadStream = (items: object[]) => makeStream(items) as never;
const downloadResponse: DownloadResponseDto = buildDownloadResponseFixture();
describe('DownloadService', runDownloadServiceSpecs);
function runDownloadServiceSpecs() {
  let sut!: InstanceType<typeof DownloadService>;
  let mocks!: ServiceMocks;
  beforeEach(resetDownloadMocks);
  function resetDownloadMocks() {
    const harness = newTestService(DownloadService);
    sut = harness.sut;
    mocks = harness.mocks;
    mocks.partner.getAll.mockResolvedValue([]);
    mocks.downloadRepository.getSidecars.mockResolvedValue([]);
    mocks.downloadRepository.getAdditionalOriginals.mockReturnValue(makeStream([]));
    mocks.downloadRepository.getCompanionFiles.mockResolvedValue([]);
  }
  const ctx = () => ({ service: sut, deps: mocks });
  describe('archive creation (downloadArchive)', runArchiveCreationSpecs);
  function runArchiveCreationSpecs() {
    describe('shared link download count (FL-915)', () => {
      const archive = { stream: new Readable() };
      const build = () => vitest.spyOn(sut as unknown as { buildArchive: () => Promise<unknown> }, 'buildArchive');

      it('counts an archive made through a shared link', async () => {
        build().mockResolvedValue(archive);
        mocks.sharedLink.recordDownload.mockResolvedValue();

        await expect(sut.downloadArchive(authStub.adminSharedLink, { assetIds: [newUuid()] }, {})).resolves.toBe(
          archive,
        );

        await vitest.waitFor(() =>
          expect(mocks.sharedLink.recordDownload).toHaveBeenCalledWith(authStub.adminSharedLink.sharedLink.id),
        );
      });

      it('counts nothing when the archive is refused, or is not through a link', async () => {
        build().mockRejectedValueOnce(new BadRequestException('refused'));
        await expect(sut.downloadArchive(authStub.adminSharedLink, { assetIds: [newUuid()] }, {})).rejects.toThrow(
          'refused',
        );

        build().mockResolvedValue(archive);
        await sut.downloadArchive(authStub.admin, { assetIds: [newUuid()] });
        // let anything left running finish
        await new Promise((resolve) => setImmediate(resolve));

        expect(mocks.sharedLink.recordDownload).not.toHaveBeenCalled();
      });
    });

    it('refuses additional originals when a shared link hides embedded metadata', async () => {
      const asset = AssetFactory.create();
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForOriginals.mockResolvedValue([asset]);
      const auth = {
        ...authStub.adminSharedLink,
        sharedLink: { ...authStub.adminSharedLink.sharedLink, showExif: false },
      };
      await expect(sut.downloadArchive(auth, { assetIds: [asset.id], includeSidecar: false })).rejects.toThrow(
        'Downloads are turned off while metadata is hidden',
      );
      expect(mocks.downloadRepository.getAdditionalOriginals).not.toHaveBeenCalled();
      expect(mocks.storage.createZipStream).not.toHaveBeenCalled();
    });

    it('refuses an encrypted additional original without a key before finalizing the archive', async () => {
      const locked = await lockedFixture(authStub.admin.user.id);
      try {
        const path = await locked.seal('extra.nef', 'synthetic RAW');
        const asset = AssetFactory.create();
        const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginals.mockResolvedValue([asset]);
        mocks.downloadRepository.getAdditionalOriginals.mockReturnValue(
          makeStream([{ assetId: asset.id, originalPath: path, originalFileName: 'extra.nef' }]),
        );
        mocks.storage.realpath.mockImplementation((value) => Promise.resolve(value));
        mocks.storage.createZipStream.mockReturnValue(archive);
        await expect(
          sut.downloadArchive(authStub.admin, { assetIds: [asset.id], includeSidecar: false }),
        ).rejects.toThrow(LockedKeyUnavailableError);
        expect(archive.finalize).not.toHaveBeenCalled();
        expect(archive.stream.destroyed).toBe(true);
      } finally {
        await locked.cleanup();
      }
    });

    it('puts the iPhone edit companions of a photo beside it for its owner (FL-1036)', async () => {
      const asset = AssetFactory.create({ originalFileName: 'IMG_1.HEIC', originalPath: '/upload/IMG_1.HEIC' });
      const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getForOriginals.mockResolvedValue([asset]);
      mocks.downloadRepository.getCompanionFiles.mockResolvedValue([
        { assetId: asset.id, kind: 'ios-adjustment', path: '/upload/.resumable/x/companion-ios-adjustment.aae' },
        { assetId: asset.id, kind: 'ios-unadjusted', path: '/upload/.resumable/x/companion-ios-unadjusted.heic' },
      ] as never);
      mocks.storage.realpath.mockImplementation((value) => Promise.resolve(value));
      mocks.storage.createZipStream.mockReturnValue(archive);
      mocks.storage.checkFileExists.mockResolvedValue(true);

      await sut.downloadArchive(authStub.admin, { assetIds: [asset.id], includeSidecar: false });

      expect(archive.addFile.mock.calls.map(([, name]) => name)).toEqual([
        'IMG_1.HEIC',
        'IMG_1.AAE',
        'IMG_1_original.heic',
      ]);
      expect(mocks.downloadRepository.getCompanionFiles).toHaveBeenCalledWith([asset.id], authStub.admin.user.id);
    });

    it('a zip with an encrypted original contains the decrypted bytes (FL-721)', async () => {
      const locked = await lockedFixture(authStub.admin.user.id);
      try {
        locked.loadKey();
        const originalPath = await locked.seal('IMG_1.jpg', 'the plain photo', 'image/jpeg');
        const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
        const asset = AssetFactory.create({ originalFileName: 'IMG_1.jpg', originalPath });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginals.mockResolvedValue([asset]);
        mocks.storage.realpath.mockImplementation((path) => Promise.resolve(path));
        mocks.storage.createZipStream.mockReturnValue(archive);

        await sut.downloadArchive(authStub.admin, { assetIds: [asset.id] });

        const [input, name] = archive.addFile.mock.calls[0];
        expect(name).toBe('IMG_1.jpg');
        expect(input).toBeInstanceOf(Readable);
        const chunks: Buffer[] = [];
        for await (const chunk of input as Readable) {
          chunks.push(chunk);
        }
        expect(Buffer.concat(chunks).toString()).toBe('the plain photo');
      } finally {
        await locked.cleanup();
      }
    });

    it('refuses a zip with an encrypted original when the key is not loaded (FL-721)', async () => {
      const locked = await lockedFixture(authStub.admin.user.id);
      try {
        const originalPath = await locked.seal('IMG_1.jpg', 'the plain photo', 'image/jpeg');
        const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
        const asset = AssetFactory.create({ originalFileName: 'IMG_1.jpg', originalPath });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginals.mockResolvedValue([asset]);
        mocks.storage.realpath.mockImplementation((path) => Promise.resolve(path));
        mocks.storage.createZipStream.mockReturnValue(archive);

        await expect(sut.downloadArchive(authStub.admin, { assetIds: [asset.id] })).rejects.toThrow(
          LockedKeyUnavailableError,
        );
        expect(archive.finalize).not.toHaveBeenCalled();
      } finally {
        await locked.cleanup();
      }
    });

    it.each([
      { names: ['constructor', 'constructor'], expected: ['constructor', 'constructor+1'] },
      { names: ['__proto__', '__proto__'], expected: ['__proto__', '__proto__+1'] },
      { names: ['photo.jpg', 'photo+1.jpg', 'photo.jpg'], expected: ['photo.jpg', 'photo+1.jpg', 'photo+2.jpg'] },
      { names: ['photo.jpg', 'photo.jpg', 'photo+1.jpg'], expected: ['photo.jpg', 'photo+1.jpg', 'photo+1+1.jpg'] },
      { names: ['', 'unnamed', ''], expected: ['unnamed', 'unnamed+1', 'unnamed+2'] },
    ])('keeps every archive member distinct for $names', async ({ names, expected }) => {
      const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
      const assets = names.map((originalFileName) => AssetFactory.create({ originalFileName }));
      const assetIds = assets.map(({ id }) => id);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(assetIds));
      mocks.asset.getForOriginals.mockResolvedValue(assets);
      mocks.storage.createZipStream.mockReturnValue(archive);
      await sut.downloadArchive(authStub.admin, { assetIds });
      expect(archive.addFile.mock.calls.map(([, name]) => name)).toEqual(expected);
      expect(new Set(archive.addFile.mock.calls.map(([, name]) => name)).size).toBe(names.length);
    });

    it.each([true, false])(
      'uses the actual rendition extension for edited HEIC archive downloads: %s',
      async (edited) => {
        const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
        const asset = AssetFactory.create({ originalFileName: 'IMG_1.HEIC', originalPath: '/original.HEIC' });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginals.mockResolvedValue([{ ...asset, editedPath: '/edited.jpeg' }]);
        mocks.storage.createZipStream.mockReturnValue(archive);
        await sut.downloadArchive(authStub.admin, { assetIds: [asset.id], edited });
        expect(archive.addFile).toHaveBeenCalledWith(
          edited ? '/edited.jpeg' : '/original.HEIC',
          edited ? 'IMG_1.jpeg' : 'IMG_1.HEIC',
        );
      },
    );
    describe('Downloads preferences (ACCOUNT-P5)', () => {
      const setup = (preferences: Record<string, unknown>) => {
        const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
        const asset = AssetFactory.create({ originalFileName: 'IMG_1.HEIC', originalPath: '/original.HEIC' });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginals.mockResolvedValue([{ ...asset, editedPath: '/edited.jpeg' }]);
        mocks.storage.createZipStream.mockReturnValue(archive);
        mocks.storage.realpath.mockImplementation((path) => Promise.resolve(path));
        mocks.storage.checkFileExists.mockResolvedValue(true);
        mocks.downloadRepository.getSidecars.mockResolvedValue([{ assetId: asset.id, path: '/original.HEIC.xmp' }]);
        mocks.user.getMetadata.mockResolvedValue([{ key: UserMetadataKey.Preferences, value: preferences }]);
        return { archive, asset };
      };

      it("puts each photo's details file beside it and holds the original when `edited` is left out", async () => {
        const { archive, asset } = setup({});

        await sut.downloadArchive(authStub.admin, { assetIds: [asset.id] });

        expect(mocks.asset.getForOriginals).toHaveBeenCalledWith([asset.id], false);
        expect(archive.addFile.mock.calls).toEqual([
          ['/original.HEIC', 'IMG_1.HEIC'],
          ['/original.HEIC.xmp', 'IMG_1.HEIC.xmp'],
        ]);
      });

      it('follows "no details file"; a stored original-or-edited choice no longer decides anything', async () => {
        // An account that saved the retired `download.edited` before it was removed (owner, 2026-10-16).
        const { archive, asset } = setup({ download: { edited: true, includeSidecar: false } });

        await sut.downloadArchive(authStub.admin, { assetIds: [asset.id] });

        expect(mocks.asset.getForOriginals).toHaveBeenCalledWith([asset.id], false);
        expect(mocks.downloadRepository.getSidecars).not.toHaveBeenCalled();
        expect(archive.addFile.mock.calls).toEqual([['/original.HEIC', 'IMG_1.HEIC']]);
      });

      it('lets the request decide over the preferences, and makes a details file when the sidecar is missing on disk', async () => {
        const { archive, asset } = setup({ download: { includeSidecar: false } });
        mocks.storage.checkFileExists.mockResolvedValue(false);
        mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([described(asset)] as never);

        await sut.downloadArchive(authStub.admin, {
          assetIds: [asset.id],
          edited: false,
          includeSidecar: true,
          format: 'original',
        });

        expect(mocks.user.getMetadata).not.toHaveBeenCalled();
        expect(mocks.downloadRepository.getSidecars).toHaveBeenCalledWith([asset.id]);
        expect(archive.addFile.mock.calls.map(([, name]) => name)).toEqual(['IMG_1.HEIC', 'IMG_1.HEIC.xmp']);
        expect(archive.addFile.mock.calls[1][0]).toBeInstanceOf(Buffer);
      });

      it("never applies the link owner's preferences to a shared-link download", async () => {
        const { archive, asset } = setup({ download: { includeSidecar: true } });
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));

        await sut.downloadArchive(authStub.adminSharedLink, { assetIds: [asset.id] });

        expect(mocks.user.getMetadata).not.toHaveBeenCalled();
        expect(mocks.asset.getByIdsWithAllRelationsButStacks).not.toHaveBeenCalled();
        expect(archive.addFile.mock.calls).toEqual([['/edited.jpeg', 'IMG_1.jpeg']]);
      });

      describe('a photo without a sidecar (FL-423)', () => {
        const xmpOf = (archive: { addFile: { mock: { calls: unknown[][] } } }, name: string) => {
          const call = archive.addFile.mock.calls.find(([, member]) => member === name);
          return call ? (call[0] as Buffer).toString('utf8') : undefined;
        };

        it('gets a details file made from its asset response, beside the one that has a sidecar', async () => {
          const { archive, asset } = setup({});
          const bare = AssetFactory.create({ originalFileName: 'IMG_2.JPG', originalPath: '/bare.JPG' });
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id, bare.id]));
          mocks.asset.getForOriginals.mockResolvedValue([asset, bare]);
          mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([described(bare)] as never);

          await sut.downloadArchive(authStub.admin, { assetIds: [asset.id, bare.id] });

          // only the photo without a sidecar is read, as the person downloading sees it
          expect(mocks.asset.getByIdsWithAllRelationsButStacks).toHaveBeenCalledWith([bare.id], authStub.admin.user.id);
          expect(archive.addFile.mock.calls.map(([input, name]) => [typeof input, name])).toEqual([
            ['string', 'IMG_1.HEIC'],
            ['string', 'IMG_1.HEIC.xmp'],
            ['string', 'IMG_2.JPG'],
            ['object', 'IMG_2.JPG.xmp'],
          ]);
          expect(archive.addFile).toHaveBeenCalledWith('/original.HEIC.xmp', 'IMG_1.HEIC.xmp');
          const xmp = xmpOf(archive, 'IMG_2.JPG.xmp')!;
          expect(xmp).toContain('<exif:DateTimeOriginal>2024-07-01T10:00:00.000-06:00</exif:DateTimeOriginal>');
          expect(xmp).toContain('<exif:GPSLatitude>51,10.704000N</exif:GPSLatitude>');
          expect(xmp).toContain('<rdf:li xml:lang="x-default">Lake Louise at dawn</rdf:li>');
          expect(xmp).toContain('<xmp:Rating>4</xmp:Rating>');
          expect(xmp).toContain('<rdf:li>Travel/Canada/Banff</rdf:li>');
          expect(xmp).toContain('<tiff:Orientation>6</tiff:Orientation>');
          expect(xmp).toContain('<Iptc4xmpExt:PersonInImage><rdf:Bag><rdf:li>Ana</rdf:li></rdf:Bag>');
          expect(xmp).not.toContain('Hidden person');
        });

        it('leaves the orientation out of an edit, which is already upright', async () => {
          const { archive, asset } = setup({});
          mocks.downloadRepository.getSidecars.mockResolvedValue([]);
          mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([described(asset)] as never);

          await sut.downloadArchive(authStub.admin, { assetIds: [asset.id], edited: true });

          expect(archive.addFile.mock.calls.map(([, name]) => name)).toEqual(['IMG_1.jpeg', 'IMG_1.jpeg.xmp']);
          expect(xmpOf(archive, 'IMG_1.jpeg.xmp')).not.toContain('tiff:Orientation');
        });

        it('names no people for a shared link, whose asset response has none', async () => {
          const { archive, asset } = setup({});
          mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
          mocks.downloadRepository.getSidecars.mockResolvedValue([]);
          mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([described(asset)] as never);

          await sut.downloadArchive(authStub.adminSharedLink, { assetIds: [asset.id], includeSidecar: true });

          // a shared link's visitor is given the published (edited) file, so its details sit beside that one
          const xmp = xmpOf(archive, 'IMG_1.jpeg.xmp')!;
          expect(xmp).toContain('<rdf:li xml:lang="x-default">Lake Louise at dawn</rdf:li>');
          expect(xmp).not.toContain('PersonInImage');
          expect(xmp).not.toContain('Ana');
        });

        it('makes none for the motion part of a Live Photo, nor when details files are turned off', async () => {
          const { archive, asset } = setup({ download: { includeSidecar: false } });
          mocks.downloadRepository.getSidecars.mockResolvedValue([]);
          await sut.downloadArchive(authStub.admin, { assetIds: [asset.id] });
          expect(mocks.asset.getByIdsWithAllRelationsButStacks).not.toHaveBeenCalled();
          expect(archive.addFile.mock.calls).toEqual([['/original.HEIC', 'IMG_1.HEIC']]);

          const motion = AssetFactory.create({ visibility: AssetVisibility.Hidden, originalFileName: 'IMG_1.MOV' });
          mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([motion.id]));
          mocks.asset.getForOriginals.mockResolvedValue([motion]);
          mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue([described(motion)] as never);
          archive.addFile.mockClear();
          await sut.downloadArchive(authStub.admin, { assetIds: [motion.id], includeSidecar: true });
          expect(archive.addFile.mock.calls.map(([, name]) => name)).toEqual(['IMG_1.MOV']);
        });
      });
    });

    describe('as shown (owner, 2026-10-16)', () => {
      const developed = (assetId: string, ownerId: string, status = AssetDevelopRevisionStatus.Rendered) => ({
        assetId,
        ownerId,
        status,
        previewPath: '/develop/preview.jpeg',
        masterPath: '/develop/master.webp',
      });
      const setup = (ownerId: string) => {
        const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
        const asset = AssetFactory.create({ ownerId, originalFileName: 'IMG_1.HEIC', originalPath: '/original.HEIC' });
        mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
        mocks.asset.getForOriginals.mockResolvedValue([{ ...asset, editedPath: '/edited.jpeg' }]);
        mocks.storage.createZipStream.mockReturnValue(archive);
        mocks.storage.realpath.mockImplementation((path) => Promise.resolve(path));
        return { archive, asset };
      };

      it("holds the owner's current develop version, the picture their viewer shows", async () => {
        const { archive, asset } = setup(authStub.admin.user.id);
        mocks.asset.getCurrentDevelops.mockResolvedValue([developed(asset.id, authStub.admin.user.id)]);

        await sut.downloadArchive(authStub.admin, { assetIds: [asset.id], edited: true, includeSidecar: false });

        expect(mocks.asset.getCurrentDevelops).toHaveBeenCalledWith([asset.id]);
        expect(archive.addFile.mock.calls).toEqual([['/develop/master.webp', 'IMG_1.webp']]);
      });

      it('keeps the edited file while the current version has not been rendered', async () => {
        const { archive, asset } = setup(authStub.admin.user.id);
        mocks.asset.getCurrentDevelops.mockResolvedValue([
          { ...developed(asset.id, authStub.admin.user.id, AssetDevelopRevisionStatus.Rendering), masterPath: null },
        ]);

        await sut.downloadArchive(authStub.admin, { assetIds: [asset.id], edited: true, includeSidecar: false });

        expect(archive.addFile.mock.calls).toEqual([['/edited.jpeg', 'IMG_1.jpeg']]);
      });

      it("never gives anyone else the owner's working version", async () => {
        const { archive, asset } = setup(authStub.user1.user.id);

        await sut.downloadArchive(authStub.admin, { assetIds: [asset.id], edited: true, includeSidecar: false });

        expect(mocks.asset.getCurrentDevelops).not.toHaveBeenCalled();
        expect(archive.addFile.mock.calls).toEqual([['/edited.jpeg', 'IMG_1.jpeg']]);
      });

      it('holds the originals when the request asks for them', async () => {
        const { archive, asset } = setup(authStub.admin.user.id);
        mocks.asset.getCurrentDevelops.mockResolvedValue([developed(asset.id, authStub.admin.user.id)]);

        await sut.downloadArchive(authStub.admin, { assetIds: [asset.id], edited: false, includeSidecar: false });

        expect(mocks.asset.getCurrentDevelops).not.toHaveBeenCalled();
        expect(archive.addFile.mock.calls).toEqual([['/original.HEIC', 'IMG_1.HEIC']]);
      });

      it.each([undefined, true, false])(
        'gives everyone else the version its owner saved, whatever the request asks for (FL-2099, edited: %s)',
        async (edited) => {
          const ownerId = authStub.user1.user.id;
          const { archive, asset } = setup(ownerId);
          mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));
          mocks.asset.getSavedDevelops.mockResolvedValue([
            { id: 'version-1', ...developed(asset.id, ownerId) },
          ] as never);

          for (const auth of [authStub.admin, authStub.adminSharedLink]) {
            archive.addFile.mockClear();
            await sut.downloadArchive(auth, { assetIds: [asset.id], edited, includeSidecar: false });
            expect(archive.addFile.mock.calls).toEqual([['/develop/master.webp', 'IMG_1.webp']]);
          }
        },
      );

      it.each([undefined, false])(
        "gives a shared link's visitor the published file, never the owner's original (edited: %s)",
        async (edited) => {
          const { archive, asset } = setup(authStub.admin.user.id);
          mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set([asset.id]));

          await sut.downloadArchive(authStub.adminSharedLink, { assetIds: [asset.id], edited, includeSidecar: false });

          expect(mocks.asset.getForOriginals).toHaveBeenCalledWith([asset.id], true);
          expect(mocks.asset.getCurrentDevelops).not.toHaveBeenCalled();
          expect(archive.addFile.mock.calls).toEqual([['/edited.jpeg', 'IMG_1.jpeg']]);
        },
      );
    });
  }
  describe('archive planning (getDownloadInfo)', runArchivePlanningSpecs);
  function runArchivePlanningSpecs() {
    it.each([
      { sizes: [], totalSize: 0, archives: [] },
      {
        sizes: [5, 5, 1, 0, null],
        totalSize: 11,
        archives: [
          { assetIds: ['asset-0', 'asset-1', 'asset-2'], size: 11 },
          { assetIds: ['asset-3', 'asset-4'], size: 0 },
        ],
      },
      { sizes: [11], totalSize: 11, archives: [{ assetIds: ['asset-0'], size: 11 }] },
    ])(
      'keeps strict archive thresholds and omits empty trailing groups: $sizes',
      async ({ sizes, totalSize, archives }) => {
        mocks.user.getMetadata.mockResolvedValue([]);
        mocks.downloadRepository.downloadUserId.mockReturnValue(
          downloadStream(sizes.map((size, index) => ({ id: `asset-${index}`, livePhotoVideoId: null, size }))),
        );
        await expect(
          sut.getDownloadInfo(authStub.admin, { userId: authStub.admin.user.id, archiveSize: 10 }),
        ).resolves.toEqual({
          totalSize,
          archives,
        });
      },
    );
    it('should filter album downloads when NSFW hiding is active', async () => {
      const auth = { ...authStub.admin, hideNsfwAssets: true };
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1']));
      mocks.downloadRepository.downloadAlbumIds.mockReturnValue(
        downloadStream([
          { id: 'asset-1', livePhotoVideoId: null, size: 100_000 },
          { id: 'asset-2', livePhotoVideoId: null, size: 5000 },
        ]),
      );

      await expect(sut.getDownloadInfo(auth, { albumId: 'album-1' })).resolves.toEqual(downloadResponse);

      expect(mocks.downloadRepository.downloadAlbumIds).toHaveBeenCalledWith(['album-1'], {
        excludeNsfw: true,
        othersRulesViewerId: auth.user.id,
        withSpaceContent: true,
      });
    });

    it('should include the elevated owner as the Locked owner of an album download (FL-32)', async () => {
      const auth = authStub.adminWithElevatedPermission;
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1']));
      mocks.downloadRepository.downloadAlbumIds.mockReturnValue(
        downloadStream([
          { id: 'asset-1', livePhotoVideoId: null, size: 100_000 },
          { id: 'asset-2', livePhotoVideoId: null, size: 5000 },
        ]),
      );

      await expect(sut.getDownloadInfo(auth, { albumId: 'album-1' })).resolves.toEqual(downloadResponse);

      expect(mocks.downloadRepository.downloadAlbumIds).toHaveBeenCalledWith(['album-1'], {
        lockedOwnerId: auth.user.id,
        othersRulesViewerId: auth.user.id,
        withSpaceContent: true,
      });
    });
    it('takes several albums in one download, each checked and named once (FL-2485)', async () => {
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1', 'album-2']));
      mocks.downloadRepository.downloadAlbumIds.mockReturnValue(downloadStream([]));

      await sut.getDownloadInfo(authStub.admin, { albumId: 'album-1', albumIds: ['album-2', 'album-1'] });

      expect(mocks.downloadRepository.downloadAlbumIds).toHaveBeenCalledWith(
        ['album-1', 'album-2'],
        expect.objectContaining({ withSpaceContent: true }),
      );
    });

    it('refuses several albums when one of them may not be downloaded (FL-2485)', async () => {
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1']));
      await expect(sut.getDownloadInfo(authStub.admin, { albumIds: ['album-1', 'album-2'] })).rejects.toThrow(
        BadRequestException,
      );
      expect(mocks.downloadRepository.downloadAlbumIds).not.toHaveBeenCalled();
    });

    it('should filter timeline downloads when NSFW hiding is active', async () => {
      const auth = { ...authStub.admin, hideNsfwAssets: true };
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.downloadRepository.downloadUserId.mockReturnValue(
        downloadStream([
          { id: 'asset-1', livePhotoVideoId: null, size: 100_000 },
          { id: 'asset-2', livePhotoVideoId: null, size: 5000 },
        ]),
      );

      await expect(sut.getDownloadInfo(auth, { userId: auth.user.id })).resolves.toEqual(downloadResponse);

      expect(mocks.downloadRepository.downloadUserId).toHaveBeenCalledWith(auth.user.id, { excludeNsfw: true });
    });

    it('should include Locked media in a timeline download only for an elevated session (FL-34)', async () => {
      const auth = authStub.adminWithElevatedPermission;
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.downloadRepository.downloadUserId.mockReturnValue(
        downloadStream([
          { id: 'asset-1', livePhotoVideoId: null, size: 100_000 },
          { id: 'asset-2', livePhotoVideoId: null, size: 5000 },
        ]),
      );

      await expect(sut.getDownloadInfo(auth, { userId: auth.user.id })).resolves.toEqual(downloadResponse);

      expect(mocks.downloadRepository.downloadUserId).toHaveBeenCalledWith(auth.user.id, {
        lockedOwnerId: auth.user.id,
      });
    });
    it('should filter live-photo motion assets when NSFW hiding is active', async () => {
      const auth = { ...authStub.admin, hideNsfwAssets: true };
      const assetIds = ['asset-1'];

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(assetIds));
      mocks.user.getMetadata.mockResolvedValue([]);
      mocks.downloadRepository.downloadAssetIds.mockReturnValue(
        downloadStream([{ id: 'asset-1', livePhotoVideoId: 'asset-2', size: 5000 }]),
      );
      mocks.downloadRepository.downloadMotionAssetIds.mockReturnValue(
        downloadStream([{ id: 'asset-2', livePhotoVideoId: null, size: 23_456, originalPath: '/path/to/file.mp4' }]),
      );

      await expect(sut.getDownloadInfo(auth, { assetIds })).resolves.toEqual({
        totalSize: 28_456,
        archives: [{ assetIds: ['asset-1', 'asset-2'], size: 28_456 }],
      });

      expect(mocks.downloadRepository.downloadAssetIds).toHaveBeenCalledWith(assetIds, { excludeNsfw: true });
      expect(mocks.downloadRepository.downloadMotionAssetIds).toHaveBeenCalledWith(['asset-2'], { excludeNsfw: true });
    });

    it('should include the video portion of an android live photo when the owner prefers embedded videos', async () => {
      const assetIds = ['asset-1'];

      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(assetIds));
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { download: { includeEmbeddedVideos: true } } },
      ]);
      mocks.downloadRepository.downloadAssetIds.mockReturnValue(
        downloadStream([{ id: 'asset-1', livePhotoVideoId: 'asset-2', size: 5000 }]),
      );
      mocks.downloadRepository.downloadMotionAssetIds.mockReturnValue(
        downloadStream([
          { id: 'asset-2', livePhotoVideoId: null, size: 23_456, originalPath: '/data/encoded-video/uuid-MP.mp4' },
        ]),
      );

      await expect(sut.getDownloadInfo(authStub.admin, { assetIds })).resolves.toEqual({
        totalSize: 28_456,
        archives: [{ assetIds: ['asset-1', 'asset-2'], size: 28_456 }],
      });
    });
  }
  registerDownloadGroup('archive creation core behavior', buildDownloadArchiveCoreCases(ctx));
  registerDownloadGroup('archive planning core behavior', buildDownloadInfoCoreCases(ctx));
}

it('reserves the portable manifest name and keeps original media names mapped to the ZIP', async () => {
  const { sut, mocks } = newTestService(DownloadService);
  const asset = AssetFactory.create({ ownerId: authStub.admin.user.id, originalFileName: 'frameleaf-library.json' });
  const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
  mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
  mocks.asset.getForOriginals.mockResolvedValue([asset]);
  mocks.storage.createZipStream.mockReturnValue(archive);
  mocks.storage.realpath.mockResolvedValue(asset.originalPath);
  const manifest = { version: 1 as const, albums: [], tags: [], assets: [], bookmarks: [] };
  mocks.downloadRepository.getLibraryManifest.mockResolvedValue(manifest);
  mocks.downloadRepository.getAdditionalOriginals.mockReturnValue(makeStream([]));
  mocks.downloadRepository.getCompanionFiles.mockResolvedValue([]);
  await sut.downloadArchive(authStub.admin, {
    assetIds: [asset.id],
    includeLibraryMetadata: true,
    includeSidecar: false,
  });
  expect(mocks.downloadRepository.getLibraryManifest).toHaveBeenCalledWith(
    authStub.admin,
    [{ id: asset.id, file: 'frameleaf-library+1.json' }],
    [],
    false,
  );
  expect(archive.addFile).toHaveBeenCalledWith(expect.anything(), 'frameleaf-library+1.json');
  const metadata = archive.addFile.mock.calls.find(([, name]) => name === 'frameleaf-library.json');
  expect(JSON.parse((metadata![0] as Buffer).toString())).toEqual(manifest);
});
it('refuses private metadata exports from shared links before reading or streaming files', async () => {
  const { sut, mocks } = newTestService(DownloadService);
  await expect(
    sut.downloadArchive(authStub.adminSharedLink, { assetIds: [], includeLibraryMetadata: true }),
  ).rejects.toThrow();
  expect(mocks.asset.getForOriginals).not.toHaveBeenCalled();
  expect(mocks.storage.createZipStream).not.toHaveBeenCalled();
});

describe('FL-826 download formats', () => {
  let sut: DownloadService;
  let mocks: ServiceMocks;
  let folder: string;

  const archiveOf = () => {
    const archive = { addFile: vitest.fn(), finalize: vitest.fn(), stream: new Readable() };
    mocks.storage.createZipStream.mockReturnValue(archive);
    return archive;
  };
  const read = async (input: unknown) => {
    const chunks: Buffer[] = [];
    for await (const chunk of input as Readable) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString();
  };
  const sourceOf = (
    asset: { id: string; originalFileName: string },
    overrides: Partial<{ type: AssetType; width: number | null; height: number | null; fullsizePath: string }> = {},
  ) => ({
    id: asset.id,
    type: AssetType.Image,
    width: 4000,
    height: 3000,
    originalFileName: asset.originalFileName,
    fullsizePath: null as string | null,
    previewPath: '/thumbs/preview.jpeg',
    editedPreviewPath: null,
    ...overrides,
  });
  const linkAuth = (sharedLink: Partial<typeof authStub.adminSharedLink.sharedLink> & { webSizeOnly?: boolean }) => ({
    ...authStub.adminSharedLink,
    sharedLink: { ...authStub.adminSharedLink.sharedLink, ...sharedLink },
  });

  beforeEach(async () => {
    ({ sut, mocks } = newTestService(DownloadService));
    folder = await mkdtemp(join(tmpdir(), 'download-format-test-'));
    mocks.partner.getAll.mockResolvedValue([]);
    mocks.downloadRepository.getSidecars.mockResolvedValue([]);
    mocks.downloadRepository.getAdditionalOriginals.mockReturnValue(makeStream([]));
    mocks.downloadRepository.getCompanionFiles.mockResolvedValue([]);
    mocks.storage.realpath.mockImplementation((path) => Promise.resolve(path));
    mocks.user.getMetadata.mockResolvedValue([]);
    mocks.media.renderDownloadJpeg.mockImplementation((input: string, output: string, maxEdge: number | null) =>
      writeFile(output, `jpeg of ${input} at ${maxEdge ?? 'full size'}`),
    );
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  describe('getDownloadInfo', () => {
    const items = [
      { id: 'heic', type: AssetType.Image, originalFileName: 'a.heic', width: 4000, height: 3000, size: 2_000_000 },
      { id: 'jpeg', type: AssetType.Image, originalFileName: 'b.jpg', width: 4000, height: 3000, size: 5_000_000 },
      { id: 'small', type: AssetType.Image, originalFileName: 'c.jpg', width: 1600, height: 1200, size: 400_000 },
      { id: 'video', type: AssetType.Video, originalFileName: 'd.mov', width: 3840, height: 2160, size: 90_000_000 },
    ].map((item) => ({ ...item, livePhotoVideoId: null, fileSizeInByte: item.size, fullsizeSize: null }));
    const heicWeb = Math.round(2048 * 1536 * ((2_000_000 / (4000 * 3000)) * 2));
    const jpegWeb = Math.round(2048 * 1536 * 0.6);
    const info = (auth: typeof authStub.admin, format?: 'original' | 'jpeg' | 'web') => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(items.map(({ id }) => id)));
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(new Set(items.map(({ id }) => id)));
      mocks.downloadRepository.downloadAssetIds.mockReturnValue(makeStream(items));
      return sut.getDownloadInfo(auth, { assetIds: items.map(({ id }) => id), format });
    };

    it('counts the original files by default', async () => {
      await expect(info(authStub.admin)).resolves.toMatchObject({ totalSize: 97_400_000 });
    });

    it('counts a converted photo by its full-size file or an estimate, and leaves JPEGs and videos as they are', async () => {
      items[0].fullsizeSize = 3_100_000 as never;
      try {
        await expect(info(authStub.admin, 'jpeg')).resolves.toMatchObject({
          totalSize: 3_100_000 + 5_000_000 + 400_000 + 90_000_000,
        });
      } finally {
        items[0].fullsizeSize = null;
      }
      // FL-2338: twice the bytes per pixel of each photo's own file, at most 0.6
      await expect(info(authStub.admin, 'web')).resolves.toMatchObject({
        totalSize: heicWeb + jpegWeb + 400_000 + 90_000_000,
      });
    });

    it("follows the account's default format, never for a shared link, and always web for a web-size link", async () => {
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { download: { defaultFormat: 'web' } } },
      ]);
      await expect(info(authStub.admin)).resolves.toMatchObject({ totalSize: heicWeb + jpegWeb + 90_400_000 });
      await expect(info(authStub.adminSharedLink)).resolves.toMatchObject({ totalSize: 97_400_000 });
      await expect(info(linkAuth({ webSizeOnly: true }), 'original')).resolves.toMatchObject({
        totalSize: heicWeb + jpegWeb + 90_400_000,
      });
    });

    it('includes the sub-albums when downloading an album through a shared link with sub-albums enabled', async () => {
      mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set(['album-1']));
      mocks.downloadRepository.downloadAlbumIds.mockImplementation(async function* () {});

      await sut.getDownloadInfo(
        {
          ...authStub.adminSharedLink,
          sharedLink: { ...authStub.adminSharedLink.sharedLink!, includeSubAlbums: true },
        },
        { albumId: 'album-1' },
      );

      expect(mocks.downloadRepository.downloadAlbumIds).toHaveBeenCalledWith(
        ['album-1'],
        expect.objectContaining({ subAlbumsOf: authStub.adminSharedLink.user.id, withSpaceContent: false }),
      );
    });
  });

  describe('downloadArchive', () => {
    const setup = (auth: typeof authStub.admin, assets: ReturnType<typeof AssetFactory.create>[]) => {
      const ids = new Set(assets.map(({ id }) => id));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(ids);
      mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(ids);
      mocks.asset.getForOriginals.mockResolvedValue(assets);
      return archiveOf();
    };

    it('converts photos to full-size JPEGs with unique .jpg names, keeping JPEGs and videos as they are', async () => {
      const heic = AssetFactory.create({ originalFileName: 'IMG_1.HEIC', originalPath: join(folder, 'IMG_1.HEIC') });
      const heif = AssetFactory.create({ originalFileName: 'IMG_1.heif', originalPath: join(folder, 'IMG_1.heif') });
      const jpeg = AssetFactory.create({ originalFileName: 'IMG_2.jpg', originalPath: '/library/IMG_2.jpg' });
      const video = AssetFactory.create({ originalFileName: 'IMG_3.MOV', originalPath: '/library/IMG_3.MOV' });
      const archive = setup(authStub.admin, [heic, heif, jpeg, video]);
      mocks.downloadRepository.getConversionSources.mockResolvedValue([
        sourceOf(heic),
        sourceOf(heif),
        sourceOf(jpeg),
        sourceOf(video, { type: AssetType.Video }),
      ]);

      await sut.downloadArchive(authStub.admin, {
        assetIds: [heic.id, heif.id, jpeg.id, video.id],
        includeSidecar: false,
        format: 'jpeg',
      });

      const calls = archive.addFile.mock.calls;
      expect(calls.map(([, name]) => name)).toEqual(['IMG_1.jpg', 'IMG_1+1.jpg', 'IMG_2.jpg', 'IMG_3.MOV']);
      expect(calls[2][0]).toBe('/library/IMG_2.jpg');
      expect(calls[3][0]).toBe('/library/IMG_3.MOV');
      // nothing renders until the archive reads the entry
      expect(mocks.media.renderDownloadJpeg).not.toHaveBeenCalled();
      await expect(read(calls[0][0])).resolves.toBe(`jpeg of ${heic.originalPath} at full size`);
      expect(mocks.media.copyDownloadMetadata).toHaveBeenCalledWith(heic.originalPath, expect.any(String), {
        removeLocation: false,
      });
      expect(mocks.downloadRepository.getAdditionalOriginals).not.toHaveBeenCalled();
    });

    it('renders a RAW original from its full-size copy, else its preview', async () => {
      const raw = AssetFactory.create({ originalFileName: 'DSC_1.NEF', originalPath: '/library/DSC_1.NEF' });
      const archive = setup(authStub.admin, [raw]);
      mocks.downloadRepository.getConversionSources.mockResolvedValue([
        sourceOf(raw, { fullsizePath: '/thumbs/fullsize.jpeg' }),
      ]);
      mocks.media.renderDownloadJpeg
        .mockRejectedValueOnce(new Error('unreadable'))
        .mockImplementation((input: string, output: string) => writeFile(output, `from ${input}`));

      await sut.downloadArchive(authStub.admin, { assetIds: [raw.id], includeSidecar: false, format: 'jpeg' });

      const [[input, name]] = archive.addFile.mock.calls;
      expect(name).toBe('DSC_1.jpg');
      await expect(read(input)).resolves.toBe('from /thumbs/preview.jpeg');
      expect(mocks.media.renderDownloadJpeg.mock.calls.map(([source]) => source)).toEqual([
        '/thumbs/fullsize.jpeg',
        '/thumbs/preview.jpeg',
      ]);
      expect(mocks.media.copyDownloadMetadata).toHaveBeenCalledWith('/library/DSC_1.NEF', expect.any(String), {
        removeLocation: false,
      });
    });

    it('gives a web-size-only link web-size JPEGs whatever it asks for, from the edited pixels', async () => {
      const photo = AssetFactory.create({ originalFileName: 'IMG_4.jpg', originalPath: '/library/IMG_4.jpg' });
      const archive = setup(authStub.adminSharedLink, [{ ...photo, editedPath: '/thumbs/edited.jpeg' } as never]);
      mocks.downloadRepository.getConversionSources.mockResolvedValue([sourceOf(photo)]);

      await sut.downloadArchive(linkAuth({ webSizeOnly: true }), { assetIds: [photo.id], format: 'original' });

      expect(mocks.asset.getForOriginals).toHaveBeenCalledWith([photo.id], true);
      const [[input, name]] = archive.addFile.mock.calls;
      expect(name).toBe('IMG_4.jpg');
      await expect(read(input)).resolves.toBe('jpeg of /thumbs/edited.jpeg at 2048');
    });

    it('sends a JPEG as it is when its web-size render would be bigger (FL-2338)', async () => {
      const small = AssetFactory.create({ originalFileName: 'IMG_8.jpg', originalPath: join(folder, 'IMG_8.jpg') });
      const big = AssetFactory.create({ originalFileName: 'IMG_9.jpg', originalPath: join(folder, 'IMG_9.jpg') });
      await writeFile(small.originalPath, 'tiny');
      await writeFile(big.originalPath, 'a large camera JPEG '.repeat(100));
      const archive = setup(authStub.admin, [small, big]);
      mocks.downloadRepository.getConversionSources.mockResolvedValue([sourceOf(small), sourceOf(big)]);

      await sut.downloadArchive(authStub.admin, { assetIds: [small.id, big.id], includeSidecar: false, format: 'web' });

      const calls = archive.addFile.mock.calls;
      expect(calls.map(([, name]) => name)).toEqual(['IMG_8.jpg', 'IMG_9.jpg']);
      await expect(read(calls[0][0])).resolves.toBe('tiny');
      await expect(read(calls[1][0])).resolves.toBe(`jpeg of ${big.originalPath} at 2048`);
      await expect(readFile(small.originalPath, 'utf8')).resolves.toBe('tiny');
    });

    it('never sends the JPEG as it is when the location must come out (FL-2338)', async () => {
      const photo = AssetFactory.create({ originalFileName: 'IMG_10.jpg', originalPath: join(folder, 'IMG_10.jpg') });
      await writeFile(photo.originalPath, 'tiny');
      const auth = linkAuth({ showExif: false, webSizeOnly: true });
      const archive = setup(auth, [photo]);
      mocks.downloadRepository.getConversionSources.mockResolvedValue([sourceOf(photo)]);

      await sut.downloadArchive(auth, { assetIds: [photo.id] });

      await expect(read(archive.addFile.mock.calls[0][0])).resolves.toBe(`jpeg of ${photo.originalPath} at 2048`);
    });

    it('leaves the location out of a converted photo for a link that hides metadata, and still refuses originals', async () => {
      const photo = AssetFactory.create({ originalFileName: 'IMG_5.HEIC', originalPath: '/library/IMG_5.HEIC' });
      const video = AssetFactory.create({ originalFileName: 'IMG_6.MOV', originalPath: '/library/IMG_6.MOV' });
      const auth = linkAuth({ showExif: false, webSizeOnly: true });

      let archive = setup(auth, [photo]);
      mocks.downloadRepository.getConversionSources.mockResolvedValue([sourceOf(photo)]);
      await sut.downloadArchive(auth, { assetIds: [photo.id] });
      await read(archive.addFile.mock.calls[0][0]);
      expect(mocks.media.copyDownloadMetadata).toHaveBeenCalledWith('/library/IMG_5.HEIC', expect.any(String), {
        removeLocation: true,
      });

      archive = setup(auth, [photo, video]);
      mocks.downloadRepository.getConversionSources.mockResolvedValue([
        sourceOf(photo),
        sourceOf(video, { type: AssetType.Video }),
      ]);
      await expect(sut.downloadArchive(auth, { assetIds: [photo.id, video.id] })).rejects.toThrow(
        'Downloads are turned off while metadata is hidden',
      );
      expect(archive.addFile).not.toHaveBeenCalled();
    });

    it('keeps a portable library export to originals whatever the default format', async () => {
      mocks.user.getMetadata.mockResolvedValue([
        { key: UserMetadataKey.Preferences, value: { download: { defaultFormat: 'jpeg' } } },
      ]);
      const photo = AssetFactory.create({ originalFileName: 'IMG_7.HEIC', originalPath: '/library/IMG_7.HEIC' });
      const archive = setup(authStub.admin, [photo]);
      mocks.downloadRepository.hasAdditionalOriginals.mockResolvedValue(false);
      mocks.downloadRepository.getLibraryManifest.mockResolvedValue({} as never);

      await sut.downloadArchive(authStub.admin, { assetIds: [photo.id], includeLibraryMetadata: true });

      expect(mocks.downloadRepository.getConversionSources).not.toHaveBeenCalled();
      expect(archive.addFile.mock.calls[0]).toEqual(['/library/IMG_7.HEIC', 'IMG_7.HEIC']);
    });
  });
});

type DownloadCtx = () => { service: InstanceType<typeof DownloadService>; deps: ServiceMocks };
type SpecEntry = [string, () => unknown];

function buildDownloadResponseFixture(): DownloadResponseDto {
  return {
    totalSize: 105_000,
    archives: [{ assetIds: ['asset-1', 'asset-2'], size: 105_000 }],
  };
}

function createZipMock() {
  return {
    addFile: vitest.fn(),
    finalize: vitest.fn(),
    stream: new Readable(),
  };
}

function registerDownloadGroup(title: string, entries: SpecEntry[]) {
  describe(title, registerEntries);
  function registerEntries() {
    for (const [label, fn] of entries) {
      it(label, fn);
    }
  }
}

function buildDownloadArchiveCoreCases(ctx: DownloadCtx): SpecEntry[] {
  const traversalCases = [
    { raw: '../../../../tmp/pwn.jpg', sanitized: '........tmppwn.jpg' },
    { raw: String.raw`C:\temp\abs3.jpg`, sanitized: 'Ctempabs3.jpg' },
    { raw: 'a/../../b.jpg', sanitized: 'a....b.jpg' },
    { raw: String.raw`..\..\win1.jpg`, sanitized: '....win1.jpg' },
    { raw: '/etc/passwd', sanitized: 'etcpasswd' },
    { raw: '..', sanitized: 'unnamed' },
    { raw: '', sanitized: 'unnamed' },
  ];
  const collisionLabels = ['deduplicating colliding filenames', 'producing deterministic collision suffixes'];
  return [
    [
      'instantiates cleanly',
      () => {
        expect(ctx().service).toBeDefined();
      },
    ],
    [
      'omits requested asset IDs that are missing from storage records',
      async () => {
        const { service, deps } = ctx();
        const zip = createZipMock();
        const existing = AssetFactory.create();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([existing.id, 'missing-id']));
        deps.asset.getForOriginals.mockResolvedValue([existing]);
        deps.storage.createZipStream.mockReturnValue(zip);
        await expect(
          service.downloadArchive(authStub.admin, { assetIds: [existing.id, 'missing-id'] }),
        ).resolves.toEqual({
          stream: zip.stream,
        });
        expect(zip.addFile).toHaveBeenCalledTimes(1);
        expect(zip.addFile).toHaveBeenNthCalledWith(1, existing.originalPath, existing.originalFileName);
      },
    ],
    [
      'warns and falls back to original paths when symlink resolution fails',
      async () => {
        const { service, deps } = ctx();
        const zip = createZipMock();
        const first = AssetFactory.create();
        const second = AssetFactory.create();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([first.id, second.id]));
        deps.storage.realpath.mockRejectedValue(new Error('realpath unavailable'));
        deps.asset.getForOriginals.mockResolvedValue([first, second]);
        deps.storage.createZipStream.mockReturnValue(zip);
        await expect(service.downloadArchive(authStub.admin, { assetIds: [first.id, second.id] })).resolves.toEqual({
          stream: zip.stream,
        });
        expect(deps.logger.warn).toHaveBeenCalledTimes(2);
        expect(zip.addFile).toHaveBeenCalledTimes(2);
        expect(zip.addFile).toHaveBeenNthCalledWith(1, first.originalPath, first.originalFileName);
        expect(zip.addFile).toHaveBeenNthCalledWith(2, second.originalPath, second.originalFileName);
      },
    ],
    [
      'streams a zip archive containing each requested original',
      async () => {
        const { service, deps } = ctx();
        const zip = createZipMock();
        const first = AssetFactory.create();
        const second = AssetFactory.create();
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([first.id, second.id]));
        deps.asset.getForOriginals.mockResolvedValue([first, second]);
        deps.storage.createZipStream.mockReturnValue(zip);
        await expect(service.downloadArchive(authStub.admin, { assetIds: [first.id, second.id] })).resolves.toEqual({
          stream: zip.stream,
        });
        expect(zip.addFile).toHaveBeenCalledTimes(2);
        expect(zip.addFile).toHaveBeenNthCalledWith(1, first.originalPath, first.originalFileName);
        expect(zip.addFile).toHaveBeenNthCalledWith(2, second.originalPath, second.originalFileName);
      },
    ],
    ...collisionLabels.map((label): SpecEntry => [
      `adds +1 suffix when ${label}`,
      async () => {
        const { service, deps } = ctx();
        const zip = createZipMock();
        const first = AssetFactory.create({ originalFileName: 'IMG_123.jpg' });
        const second = AssetFactory.create({ originalFileName: 'IMG_123.jpg' });
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([first.id, second.id]));
        deps.asset.getForOriginals.mockResolvedValue([first, second]);
        deps.storage.createZipStream.mockReturnValue(zip);
        await expect(service.downloadArchive(authStub.admin, { assetIds: [first.id, second.id] })).resolves.toEqual({
          stream: zip.stream,
        });
        expect(zip.addFile).toHaveBeenCalledTimes(2);
        expect(zip.addFile).toHaveBeenNthCalledWith(1, '/data/library/IMG_123.jpg', 'IMG_123.jpg');
        expect(zip.addFile).toHaveBeenNthCalledWith(2, '/data/library/IMG_123.jpg', 'IMG_123+1.jpg');
      },
    ]),
    ...traversalCases.map(({ raw, sanitized }): SpecEntry => [
      `sanitizes path traversal filename "${raw}" into "${sanitized}"`,
      async () => {
        const { service, deps } = ctx();
        const zip = createZipMock();
        const entry = AssetFactory.create({ originalFileName: raw, originalPath: '/data/library/safe.jpg' });
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([entry.id]));
        deps.asset.getForOriginals.mockResolvedValue([entry]);
        deps.storage.createZipStream.mockReturnValue(zip);
        await expect(service.downloadArchive(authStub.admin, { assetIds: [entry.id] })).resolves.toEqual({
          stream: zip.stream,
        });
        expect(zip.addFile).toHaveBeenCalledWith('/data/library/safe.jpg', sanitized);
      },
    ]),
    [
      'deduplicates collisions after stripping unsafe filename characters',
      async () => {
        const { service, deps } = ctx();
        const zip = createZipMock();
        const first = AssetFactory.create({
          originalFileName: '../../../tmp/pwn.jpg',
          originalPath: '/data/library/a.jpg',
        });
        const second = AssetFactory.create({
          originalFileName: '../../../tmp/pwn.jpg',
          originalPath: '/data/library/b.jpg',
        });
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([first.id, second.id]));
        deps.asset.getForOriginals.mockResolvedValue([first, second]);
        deps.storage.createZipStream.mockReturnValue(zip);
        await expect(service.downloadArchive(authStub.admin, { assetIds: [first.id, second.id] })).resolves.toEqual({
          stream: zip.stream,
        });
        expect(zip.addFile).toHaveBeenCalledTimes(2);
        expect(zip.addFile).toHaveBeenNthCalledWith(1, '/data/library/a.jpg', '......tmppwn.jpg');
        expect(zip.addFile).toHaveBeenNthCalledWith(2, '/data/library/b.jpg', '......tmppwn+1.jpg');
      },
    ],
    [
      'passes the resolved realpath for symlinked originals into the zip',
      async () => {
        const { service, deps } = ctx();
        const zip = createZipMock();
        const entry = AssetFactory.create({ originalPath: '/path/to/symlink.jpg' });
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set([entry.id]));
        deps.asset.getForOriginals.mockResolvedValue([entry]);
        deps.storage.realpath.mockResolvedValue('/path/to/realpath.jpg');
        deps.storage.createZipStream.mockReturnValue(zip);
        await expect(service.downloadArchive(authStub.admin, { assetIds: [entry.id] })).resolves.toEqual({
          stream: zip.stream,
        });
        expect(zip.addFile).toHaveBeenCalledWith('/path/to/realpath.jpg', entry.originalFileName);
      },
    ],
  ];
}

function buildDownloadInfoCoreCases(ctx: DownloadCtx): SpecEntry[] {
  return [
    [
      'rejects an empty query DTO with BadRequestException',
      async () => {
        await expect(ctx().service.getDownloadInfo(authStub.admin, {})).rejects.toBeInstanceOf(BadRequestException);
      },
    ],
    [
      'plans archives for an explicit assetIds selection',
      async () => {
        const { service, deps } = ctx();
        const ids = ['asset-1', 'asset-2'];
        deps.user.getMetadata.mockResolvedValue([]);
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
        deps.downloadRepository.downloadAssetIds.mockReturnValue(
          downloadStream([
            { id: 'asset-1', livePhotoVideoId: null, size: 100_000 },
            { id: 'asset-2', livePhotoVideoId: null, size: 5000 },
          ]),
        );
        await expect(service.getDownloadInfo(authStub.admin, { assetIds: ids })).resolves.toEqual(downloadResponse);
        expect(deps.downloadRepository.downloadAssetIds).toHaveBeenCalledWith(['asset-1', 'asset-2']);
      },
    ],
    [
      'plans archives for an accessible albumId',
      async () => {
        const { service, deps } = ctx();
        deps.user.getMetadata.mockResolvedValue([]);
        deps.access.album.checkOwnerAccess.mockResolvedValue(new Set(['album-1']));
        deps.downloadRepository.downloadAlbumIds.mockReturnValue(
          downloadStream([
            { id: 'asset-1', livePhotoVideoId: null, size: 100_000 },
            { id: 'asset-2', livePhotoVideoId: null, size: 5000 },
          ]),
        );
        await expect(service.getDownloadInfo(authStub.admin, { albumId: 'album-1' })).resolves.toEqual(
          downloadResponse,
        );
        expect(deps.access.album.checkOwnerAccess).toHaveBeenCalledWith(authStub.admin.user.id, new Set(['album-1']));
        expect(deps.downloadRepository.downloadAlbumIds).toHaveBeenCalledWith(['album-1'], {
          othersRulesViewerId: authStub.admin.user.id,
          withSpaceContent: true,
        });
      },
    ],
    [
      'plans archives for a user timeline (userId)',
      async () => {
        const { service, deps } = ctx();
        deps.user.getMetadata.mockResolvedValue([]);
        deps.downloadRepository.downloadUserId.mockReturnValue(
          downloadStream([
            { id: 'asset-1', livePhotoVideoId: null, size: 100_000 },
            { id: 'asset-2', livePhotoVideoId: null, size: 5000 },
          ]),
        );
        await expect(service.getDownloadInfo(authStub.admin, { userId: authStub.admin.user.id })).resolves.toEqual(
          downloadResponse,
        );
        expect(deps.downloadRepository.downloadUserId).toHaveBeenCalledWith(authStub.admin.user.id);
      },
    ],
    [
      'partitions items across multiple archives according to archiveSize',
      async () => {
        const { service, deps } = ctx();
        deps.user.getMetadata.mockResolvedValue([]);
        deps.downloadRepository.downloadUserId.mockReturnValue(
          downloadStream([
            { id: 'asset-1', livePhotoVideoId: null, size: 5000 },
            { id: 'asset-2', livePhotoVideoId: null, size: 100_000 },
            { id: 'asset-3', livePhotoVideoId: null, size: 23_456 },
            { id: 'asset-4', livePhotoVideoId: null, size: 123_000 },
          ]),
        );
        await expect(
          service.getDownloadInfo(authStub.admin, { userId: authStub.admin.user.id, archiveSize: 30_000 }),
        ).resolves.toEqual({
          totalSize: 251_456,
          archives: [
            { assetIds: ['asset-1', 'asset-2'], size: 105_000 },
            { assetIds: ['asset-3', 'asset-4'], size: 146_456 },
          ],
        });
      },
    ],
    [
      'appends live-photo motion videos to archive groups',
      async () => {
        const { service, deps } = ctx();
        const ids = ['asset-1', 'asset-2'];
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
        deps.user.getMetadata.mockResolvedValue([]);
        deps.downloadRepository.downloadAssetIds.mockReturnValue(
          downloadStream([
            { id: 'asset-1', livePhotoVideoId: 'asset-3', size: 5000 },
            { id: 'asset-2', livePhotoVideoId: 'asset-4', size: 100_000 },
          ]),
        );
        deps.downloadRepository.downloadMotionAssetIds.mockReturnValue(
          downloadStream([
            { id: 'asset-3', livePhotoVideoId: null, size: 23_456, originalPath: '/path/to/file.mp4' },
            { id: 'asset-4', livePhotoVideoId: null, size: 123_000, originalPath: '/path/to/file.mp4' },
          ]),
        );
        await expect(service.getDownloadInfo(authStub.admin, { assetIds: ids, archiveSize: 30_000 })).resolves.toEqual({
          totalSize: 251_456,
          archives: [
            { assetIds: ['asset-1', 'asset-2'], size: 105_000 },
            { assetIds: ['asset-3', 'asset-4'], size: 146_456 },
          ],
        });
      },
    ],
    [
      'excludes embedded Android motion videos by default',
      async () => {
        const { service, deps } = ctx();
        const ids = ['asset-1'];
        deps.access.asset.checkOwnerAccess.mockResolvedValue(new Set(ids));
        deps.user.getMetadata.mockResolvedValue([]);
        deps.downloadRepository.downloadAssetIds.mockReturnValue(
          downloadStream([{ id: 'asset-1', livePhotoVideoId: 'asset-3', size: 5000 }]),
        );
        deps.downloadRepository.downloadMotionAssetIds.mockReturnValue(
          downloadStream([
            { id: 'asset-2', livePhotoVideoId: null, size: 23_456, originalPath: '/data/encoded-video/uuid-MP.mp4' },
          ]),
        );
        await expect(service.getDownloadInfo(authStub.admin, { assetIds: ids })).resolves.toEqual({
          totalSize: 5000,
          archives: [{ assetIds: ['asset-1'], size: 5000 }],
        });
      },
    ],
  ];
}
