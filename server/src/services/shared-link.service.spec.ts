import { BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { randomBytes } from 'node:crypto';
import { controllers } from 'src/controllers/index.js';
import { AssetIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { SHARED_LINK_PASSWORD_MASK, emptySharedLinkStats, mapSharedLink } from 'src/dtos/shared-link.dto.js';
import {
  AlbumKind,
  AssetFileType,
  AssetOrder,
  AssetType,
  CacheControl,
  MetadataKey,
  Permission,
  SharedLinkType,
  UserMetadataKey,
} from 'src/enum.js';
import { AuthService } from 'src/services/auth.service.js';
import { SharedLinkService } from 'src/services/shared-link.service.js';
import { checkAccess } from 'src/utils/access.js';
import { AlbumFactory } from 'test/factories/album.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { SessionFactory } from 'test/factories/session.factory.js';
import { SharedLinkFactory } from 'test/factories/shared-link.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { sharedLinkStub } from 'test/fixtures/shared-link.stub.js';
import { getForSharedLink } from 'test/mappers.js';
import { factory, newUuid } from 'test/small.factory.js';
import { ServiceMocks, expectNoSecretsInAccountEvents, newTestService } from 'test/utils.js';

const withExif = (builder: AssetFactory) => builder.exif();

/** A link as the list of links loads it: its count and cover, not its contents. */
const listed = (link: Parameters<typeof getForSharedLink>[0]) => ({
  ...getForSharedLink(link),
  assetCount: 0,
  coverAssets: [],
});

describe(SharedLinkService.name, () => {
  let sut: SharedLinkService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(SharedLinkService));
    mocks.partner.getAll.mockResolvedValue([]);
    // FL-915: no link has been opened unless a test says so
    mocks.sharedLink.getActivity.mockResolvedValue([]);
    mocks.sharedLink.recordView.mockResolvedValue();
    mocks.sharedLink.recordDownload.mockResolvedValue();
  });

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe('getAll', () => {
    it('should return all shared links for a user', async () => {
      const links = [SharedLinkFactory.create(), SharedLinkFactory.create()].map((link) => listed(link));
      mocks.sharedLink.getAll.mockResolvedValue(links);
      await expect(sut.getAll(authStub.user1, {})).resolves.toEqual(
        links.map((link) => mapSharedLink(link, { stripAssetMetadata: false, stats: emptySharedLinkStats() })),
      );
      expect(mocks.sharedLink.getAll).toHaveBeenCalledWith({ userId: authStub.user1.user.id });
    });

    it("should answer a saved album link with the list's album, count and cover", async () => {
      const link = SharedLinkFactory.from({ type: SharedLinkType.Album }).album().build();
      const saved = { ...getForSharedLink(link), album: undefined };
      const coverAssets = [{ id: newUuid() }];
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(link));
      mocks.sharedLink.update.mockResolvedValue(saved);
      mocks.sharedLink.getAll.mockResolvedValue([{ ...getForSharedLink(link), assetCount: 3, coverAssets }]);

      const response = await sut.update(authStub.user1, link.id, { description: 'Renamed' });

      expect(mocks.sharedLink.getAll).toHaveBeenCalledWith({ userId: authStub.user1.user.id, id: link.id });
      expect(response).toMatchObject({ assetCount: 3, coverAssetIds: [coverAssets[0].id] });
      expect(response.album?.assetCount).toBe(3);
    });

    it("should carry an album link's listed count and cover, which the list loads without the album's assets", async () => {
      const link = SharedLinkFactory.from({ type: SharedLinkType.Album }).album().build();
      const coverAssets = [{ id: newUuid() }, { id: newUuid() }];
      mocks.sharedLink.getAll.mockResolvedValue([{ ...getForSharedLink(link), assetCount: 7, coverAssets }]);
      const [response] = await sut.getAll(authStub.user1, {});
      expect(response).toMatchObject({ assetCount: 7, coverAssetIds: coverAssets.map(({ id }) => id) });
      expect(response.album?.assetCount).toBe(7);
    });
  });

  describe('getPage (FL-1795)', () => {
    it('returns one page, the counts of every page, and where the next page starts', async () => {
      const links = [SharedLinkFactory.create(), SharedLinkFactory.create()].map((link, index) => ({
        ...listed(link),
        cursorAt: `2026-11-0${index + 1} 10:00:00.123456+00`,
      }));
      mocks.sharedLink.getAll.mockResolvedValue(links);
      mocks.sharedLink.getCounts.mockResolvedValue({ album: 3, individual: 4 });

      const page = await sut.getPage(authStub.user1, { take: 2 });

      expect(mocks.sharedLink.getAll).toHaveBeenCalledWith({ userId: authStub.user1.user.id, take: 2 });
      expect(page.links.map(({ id }) => id)).toEqual(links.map(({ id }) => id));
      expect(page).toMatchObject({ albumCount: 3, individualCount: 4 });
      expect(page.nextCursor).toEqual(expect.any(String));

      await sut.getPage(authStub.user1, { take: 2, cursor: page.nextCursor! });
      expect(mocks.sharedLink.getAll).toHaveBeenLastCalledWith({
        userId: authStub.user1.user.id,
        take: 2,
        after: { at: '2026-11-02 10:00:00.123456+00', id: links[1].id },
      });
    });

    it('says there is no next page when the page is not full', async () => {
      mocks.sharedLink.getAll.mockResolvedValue([
        { ...listed(SharedLinkFactory.create()), cursorAt: '2026-11-01 10:00:00+00' },
      ]);
      mocks.sharedLink.getCounts.mockResolvedValue({ album: 0, individual: 1 });

      await expect(sut.getPage(authStub.user1, { take: 2 })).resolves.toMatchObject({ nextCursor: null });
    });

    it('refuses a cursor it did not hand out', async () => {
      const made = Buffer.from("x' or 1=1|now()").toString('base64url');
      await expect(sut.getPage(authStub.user1, { take: 2, cursor: made })).rejects.toBeInstanceOf(BadRequestException);
      await expect(sut.getPage(authStub.user1, { take: 2, cursor: 'nonsense' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      // well formed, but a time that cannot exist would fail in Postgres instead (FL-1795 review)
      const impossible = Buffer.from(`${newUuid()}|2026-02-30 25:61:61+00`).toString('base64url');
      await expect(sut.getPage(authStub.user1, { take: 2, cursor: impossible })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.sharedLink.getAll).not.toHaveBeenCalled();
    });
  });

  describe('public address (FL-305)', () => {
    it("carries each link's public address on the external domain, by slug or by key", async () => {
      mocks.systemMetadata.get.mockResolvedValue({ server: { externalDomain: 'https://photos.example.com/' } });
      const byKey = SharedLinkFactory.create();
      const bySlug = SharedLinkFactory.create({ slug: 'summer trip/2026' });
      mocks.sharedLink.getAll.mockResolvedValue([listed(byKey), listed(bySlug)]);
      const [first, second] = await sut.getAll(authStub.user1, {});
      expect(first.url).toBe(`https://photos.example.com/share/${first.key}`);
      expect(second.url).toBe('https://photos.example.com/s/summer%20trip%2F2026');
    });

    it('has no address without an external domain', async () => {
      const link = SharedLinkFactory.create();
      mocks.sharedLink.getAll.mockResolvedValue([listed(link)]);
      const [response] = await sut.getAll(authStub.user1, {});
      expect(response.url).toBeNull();
    });
  });

  describe('getMine', () => {
    it('should only work for a public user', async () => {
      await expect(sut.getMine(authStub.admin, [])).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.sharedLink.get).not.toHaveBeenCalled();
    });

    it('should return the shared link for the public user', async () => {
      const authDto = authStub.adminSharedLink;
      const sharedLink = SharedLinkFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      await expect(sut.getMine(authDto, [])).resolves.toEqual(
        mapSharedLink(getForSharedLink(sharedLink), { stripAssetMetadata: false }),
      );
      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authDto.user.id, authDto.sharedLink?.id, {
        othersRulesViewerId: null,
      });
    });

    it('should not return metadata', async () => {
      const authDto = factory.auth({
        sharedLink: {
          showExif: false,
          allowDownload: true,
          allowUpload: true,
        },
      });
      mocks.sharedLink.get.mockResolvedValue(
        getForSharedLink(
          SharedLinkFactory.from({ showExif: false })
            .asset({}, (builder) => builder.exif())
            .build(),
        ),
      );
      const response = await sut.getMine(authDto, []);
      expect(response.assets[0]).toMatchObject({ hasMetadata: false });
      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authDto.user.id, authDto.sharedLink?.id, {
        othersRulesViewerId: null,
      });
    });

    it('should throw an error for a request without a shared link auth token', async () => {
      const authDto = authStub.adminSharedLink;
      mocks.sharedLink.get.mockResolvedValue(sharedLinkStub.passwordRequired);
      await expect(sut.getMine(authDto, [])).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authDto.user.id, authDto.sharedLink?.id, {
        othersRulesViewerId: null,
      });
    });

    it('should accept a valid shared link auth token', async () => {
      const sharedLink = SharedLinkFactory.create({ password: '123' });
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      const secret = 'auth-token-123';
      mocks.crypto.serverKeyedHash.mockResolvedValue(secret);
      await expect(sut.getMine(authStub.adminSharedLink, [secret])).resolves.toBeDefined();
      expect(mocks.sharedLink.get).toHaveBeenCalledWith(
        authStub.adminSharedLink.user.id,
        authStub.adminSharedLink.sharedLink?.id,
        { othersRulesViewerId: null },
      );
    });
  });

  describe('public owner (FL-83)', () => {
    it('tells a public viewer the link owner display name', async () => {
      const sharedLink = SharedLinkFactory.from().owner({ name: 'Riley Owner' }).album().build();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));

      const response = await sut.getMine(authStub.adminSharedLink, []);

      expect(response.owner).toEqual({ name: 'Riley Owner' });
    });

    it('exposes nothing about the owner beyond the display name', async () => {
      const sharedLink = SharedLinkFactory.from()
        .owner({
          name: 'Riley Owner',
          email: 'riley.private@example.com',
          profileImagePath: '/data/profile/riley.jpg',
          avatarColor: null,
          isAdmin: true,
          storageLabel: 'riley-label',
          oauthId: 'oauth-riley',
        })
        .asset({}, (builder) => builder.exif())
        .build();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));

      const response = await sut.getMine(authStub.adminSharedLink, []);

      expect(Object.keys(response.owner ?? {})).toEqual(['name']);
      const serialized = JSON.stringify(response);
      for (const secret of ['riley.private@example.com', '/data/profile/riley.jpg', 'riley-label', 'oauth-riley']) {
        expect(serialized).not.toContain(secret);
      }
    });

    it('leaves the owner out when the repository found none', async () => {
      const sharedLink = SharedLinkFactory.create();
      mocks.sharedLink.get.mockResolvedValue({ ...getForSharedLink(sharedLink), owner: null });

      const response = await sut.getMine(authStub.adminSharedLink, []);

      expect(response.owner).toBeUndefined();
    });
  });

  describe('get', () => {
    it('should throw an error for an invalid shared link', async () => {
      mocks.sharedLink.get.mockResolvedValue(void 0);

      await expect(sut.get(authStub.user1, 'missing-id')).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authStub.user1.user.id, 'missing-id');
      expect(mocks.sharedLink.update).not.toHaveBeenCalled();
    });

    it('should get a shared link by id', async () => {
      const sharedLink = SharedLinkFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      await expect(sut.get(authStub.user1, sharedLink.id)).resolves.toEqual(
        mapSharedLink(getForSharedLink(sharedLink), { stripAssetMetadata: true, stats: emptySharedLinkStats() }),
      );
      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authStub.user1.user.id, sharedLink.id);
    });
  });

  describe('create', () => {
    it('should not allow an album shared link without an albumId', async () => {
      await expect(sut.create(authStub.admin, { type: SharedLinkType.Album, assetIds: [] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should not allow non-owners to create album shared links', async () => {
      await expect(
        sut.create(authStub.admin, { type: SharedLinkType.Album, assetIds: [], albumId: 'album-1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should not allow individual shared links with no assets', async () => {
      await expect(
        sut.create(authStub.admin, { type: SharedLinkType.Individual, assetIds: [] }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each([SharedLinkType.Album, SharedLinkType.Individual])(
      'refuses a %s public link from a child account (FL-814)',
      async (type) => {
        const child = { ...authStub.user1, user: { ...authStub.user1.user, accountKind: 'child' } };
        await expect(sut.create(child, { type, albumId: 'album-1', assetIds: ['asset-1'] })).rejects.toThrow(
          new ForbiddenException('Child accounts cannot make public links.'),
        );
        expect(mocks.access.album.checkOwnerAccess).not.toHaveBeenCalled();
        expect(mocks.sharedLink.create).not.toHaveBeenCalled();
      },
    );

    it('should require asset ownership to make an individual shared link', async () => {
      await expect(
        sut.create(authStub.admin, { type: SharedLinkType.Individual, assetIds: ['asset-1'] }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    describe('default expiry (FL-922)', () => {
      const now = new Date('2026-11-15T12:00:00.000Z');
      const inDays = (days: number) => new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
      const preferDays = (defaultExpiryDays: number | null) =>
        mocks.user.getMetadata.mockResolvedValue([
          { key: UserMetadataKey.Preferences, value: { sharedLinks: { defaultExpiryDays } } },
        ]);
      const adminDays = (defaultExpiryDays: number | null) =>
        mocks.systemMetadata.get.mockResolvedValue({ sharedLinks: { defaultExpiryDays } });
      const createAlbumLink = async (dto: { useDefaultExpiry?: boolean; expiresAt?: Date | null } = {}) => {
        const album = AlbumFactory.from().asset().build();
        mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
        mocks.sharedLink.create.mockResolvedValue(getForSharedLink(SharedLinkFactory.from().album(album).build()));
        await sut.create(authStub.admin, { type: SharedLinkType.Album, albumId: album.id, ...dto });
        return mocks.sharedLink.create.mock.calls.at(-1)![0].expiresAt;
      };

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(now);
        mocks.user.getMetadata.mockResolvedValue([]);
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("uses the creator's own default over the server's", async () => {
        preferDays(7);
        adminDays(30);
        await expect(createAlbumLink({ useDefaultExpiry: true })).resolves.toEqual(inDays(7));
        expect(mocks.user.getMetadata).toHaveBeenCalledWith(authStub.admin.user.id);
      });

      it("falls back to the server's default when the creator has none", async () => {
        preferDays(null);
        adminDays(30);
        await expect(createAlbumLink({ useDefaultExpiry: true })).resolves.toEqual(inDays(30));
      });

      it('never expires when neither the creator nor the server sets a default', async () => {
        adminDays(null);
        await expect(createAlbumLink({ useDefaultExpiry: true })).resolves.toBeNull();
      });

      it('keeps an explicit expiry the request names', async () => {
        preferDays(7);
        const expiresAt = inDays(2);
        await expect(createAlbumLink({ useDefaultExpiry: true, expiresAt })).resolves.toEqual(expiresAt);
        expect(mocks.user.getMetadata).not.toHaveBeenCalled();
      });

      it('leaves links without the flag as before, never expiring', async () => {
        preferDays(7);
        adminDays(30);
        await expect(createAlbumLink()).resolves.toBeNull();
        await expect(createAlbumLink({ useDefaultExpiry: false })).resolves.toBeNull();
        expect(mocks.user.getMetadata).not.toHaveBeenCalled();
      });
    });

    it('should create an album shared link', async () => {
      const album = AlbumFactory.from().asset().build();
      const sharedLink = SharedLinkFactory.from().album(album).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.create(authStub.admin, { type: SharedLinkType.Album, albumId: album.id });

      expect(mocks.access.album.checkOwnerAccess).toHaveBeenCalledWith(authStub.admin.user.id, new Set([album.id]));
      expect(mocks.sharedLink.create).toHaveBeenCalledWith({
        type: SharedLinkType.Album,
        userId: authStub.admin.user.id,
        albumId: album.id,
        allowDownload: true,
        allowUpload: false,
        description: null,
        expiresAt: null,
        slug: null,
        showExif: true,
        key: Buffer.from('random-bytes', 'utf8'),
      });
      // FL-808: the album name and link type; never the key, password or slug
      expect(mocks.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'shared-link-created', subject: album.albumName, detail: 'ALBUM' }),
      );
      expectNoSecretsInAccountEvents(mocks.accountEvent.create, ['random-bytes', sharedLink.key.toString('base64url')]);
    });

    it('should create an individual shared link', async () => {
      const asset = AssetFactory.create();
      const sharedLink = SharedLinkFactory.from()
        .asset(asset, (builder) => builder.exif())
        .build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.create(authStub.admin, {
        type: SharedLinkType.Individual,
        assetIds: [asset.id],
        showMetadata: true,
        allowDownload: true,
        allowUpload: true,
      });

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
        authStub.admin.user.id,
        new Set([asset.id]),
        false,
      );
      expect(mocks.sharedLink.create).toHaveBeenCalledWith({
        type: SharedLinkType.Individual,
        userId: authStub.admin.user.id,
        albumId: null,
        allowDownload: true,
        slug: null,
        allowUpload: true,
        assetIds: [asset.id],
        description: null,
        expiresAt: null,
        showExif: true,
        key: Buffer.from('random-bytes', 'utf8'),
      });
    });

    it('should create a shared link with allowDownload set to false when showMetadata is false', async () => {
      const asset = AssetFactory.create();
      const sharedLink = SharedLinkFactory.from({ allowDownload: false })
        .asset(asset, (builder) => builder.exif())
        .build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.create(authStub.admin, {
        type: SharedLinkType.Individual,
        assetIds: [asset.id],
        showMetadata: false,
        allowDownload: true,
        allowUpload: true,
      });

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
        authStub.admin.user.id,
        new Set([asset.id]),
        false,
      );
      expect(mocks.sharedLink.create).toHaveBeenCalledWith({
        type: SharedLinkType.Individual,
        userId: authStub.admin.user.id,
        albumId: null,
        allowDownload: false,
        allowUpload: true,
        assetIds: [asset.id],
        description: null,
        expiresAt: null,
        showExif: false,
        slug: null,
        key: Buffer.from('random-bytes', 'utf8'),
      });
    });
    it('should say when the custom address is already used by another link (FL-83 AL-26)', async () => {
      const album = AlbumFactory.from().asset().build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.sharedLink.create.mockRejectedValue({ constraint_name: 'shared_link_slug_uq' });

      await expect(
        sut.create(authStub.admin, { type: SharedLinkType.Album, albumId: album.id, slug: 'summer-trip' }),
      ).rejects.toThrow(new BadRequestException('Shared link slug is already in use'));
    });
  });

  describe('FL-826 web size only', () => {
    it('stores the option on create and edit, and reports it on every link', async () => {
      const album = AlbumFactory.from().asset().build();
      const sharedLink = SharedLinkFactory.from().album(album).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.sharedLink.create.mockResolvedValue({ ...getForSharedLink(sharedLink), webSizeOnly: true });

      const created = await sut.create(authStub.admin, {
        type: SharedLinkType.Album,
        albumId: album.id,
        webSizeOnly: true,
      });

      expect(mocks.sharedLink.create).toHaveBeenCalledWith(expect.objectContaining({ webSizeOnly: true }));
      expect(created.webSizeOnly).toBe(true);

      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));
      const edited = await sut.update(authStub.admin, sharedLink.id, { webSizeOnly: false });
      expect(mocks.sharedLink.update).toHaveBeenCalledWith(expect.objectContaining({ webSizeOnly: false }));
      // a link without an option row is not limited
      expect(edited.webSizeOnly).toBe(false);
    });
  });

  describe('includeSubAlbums', () => {
    it('stores includeSubAlbums on create and edit, defaulting to false', async () => {
      const album = AlbumFactory.from().asset().build();
      const sharedLink = SharedLinkFactory.from().album(album).build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.sharedLink.create.mockResolvedValue({ ...getForSharedLink(sharedLink), includeSubAlbums: true });

      const created = await sut.create(authStub.admin, {
        type: SharedLinkType.Album,
        albumId: album.id,
        includeSubAlbums: true,
      });

      expect(mocks.sharedLink.create).toHaveBeenCalledWith(expect.objectContaining({ includeSubAlbums: true }));
      expect(created.includeSubAlbums).toBe(true);

      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));
      const edited = await sut.update(authStub.admin, sharedLink.id, { includeSubAlbums: false });
      expect(mocks.sharedLink.update).toHaveBeenCalledWith(expect.objectContaining({ includeSubAlbums: false }));
      expect(edited.includeSubAlbums).toBe(false);
    });

    it('rejects includeSubAlbums on individual shared links during update', async () => {
      const sharedLink = SharedLinkFactory.from().asset(undefined, withExif).build();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));

      await expect(sut.update(authStub.admin, sharedLink.id, { includeSubAlbums: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.sharedLink.update).not.toHaveBeenCalled();
    });

    it('includes reachable sub-albums on getMine when includeSubAlbums is enabled and hides NSFW thumbnails', async () => {
      const album = AlbumFactory.from().asset().build();
      const sharedLink = SharedLinkFactory.from().album(album).build();
      const visibleThumb = newUuid();
      const hiddenThumb = newUuid();
      const subA = {
        id: newUuid(),
        parentId: album.id,
        albumName: 'Day 1',
        description: null,
        kind: AlbumKind.Album,
        albumThumbnailAssetId: visibleThumb,
        assetCount: 4,
        order: AssetOrder.Desc,
        isCustomOrder: false,
        icon: null,
        color: null,
      };
      const subB = {
        id: newUuid(),
        parentId: album.id,
        albumName: 'Day 2',
        description: 'Hidden thumb',
        kind: AlbumKind.Album,
        albumThumbnailAssetId: hiddenThumb,
        assetCount: 2,
        order: AssetOrder.Asc,
        isCustomOrder: false,
        icon: null,
        color: null,
      };
      mocks.sharedLink.get.mockResolvedValue({ ...getForSharedLink(sharedLink), includeSubAlbums: true });
      mocks.sharedLink.getSubAlbums.mockResolvedValue([subA, subB]);
      mocks.album.getSharedViewerCovers.mockImplementation((covers) =>
        Promise.resolve(
          new Map(covers.map(({ albumId, coverId }) => [albumId, coverId === hiddenThumb ? null : coverId])),
        ),
      );

      const visitorAuth = {
        ...authStub.admin,
        sharedLink: {
          id: sharedLink.id,
          userId: authStub.admin.user.id,
          albumId: album.id,
          expiresAt: null,
          showExif: true,
          allowUpload: false,
          allowDownload: true,
          password: null,
          includeSubAlbums: true,
        },
      };

      const mine = await sut.getMine(visitorAuth, []);

      expect(mocks.sharedLink.getSubAlbums).toHaveBeenCalledWith(album.id, expect.any(String), expect.any(Object));
      expect(mine.includeSubAlbums).toBe(true);
      expect(mine.subAlbums).toEqual([subA, { ...subB, albumThumbnailAssetId: null }]);
    });
  });

  describe('update', () => {
    it.each([
      { slug: undefined, expected: undefined },
      { slug: null, expected: null },
      { slug: '', expected: null },
      { slug: 'new-address', expected: 'new-address' },
    ])('only changes the custom address when supplied: $slug', async ({ slug, expected }) => {
      const sharedLink = SharedLinkFactory.create({ slug: 'existing-address' });
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.update(authStub.user1, sharedLink.id, { description: 'Renamed', ...(slug !== undefined && { slug }) });

      expect(mocks.sharedLink.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: sharedLink.id, description: 'Renamed', slug: expected }),
      );
    });

    it('should throw an error for an invalid shared link', async () => {
      mocks.sharedLink.get.mockResolvedValue(void 0);

      await expect(sut.update(authStub.user1, 'missing-id', {})).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authStub.user1.user.id, 'missing-id');
      expect(mocks.sharedLink.update).not.toHaveBeenCalled();
    });

    it('should say when the new custom address is already used by another link (FL-83 AL-26)', async () => {
      const sharedLink = SharedLinkFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockRejectedValue({ constraint_name: 'shared_link_slug_uq' });

      await expect(sut.update(authStub.user1, sharedLinkStub.valid.id, { slug: 'summer-trip' })).rejects.toThrow(
        new BadRequestException('Shared link slug is already in use'),
      );
    });

    it('should update a shared link', async () => {
      const sharedLink = SharedLinkFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.update(authStub.user1, sharedLinkStub.valid.id, { allowDownload: false });

      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authStub.user1.user.id, sharedLinkStub.valid.id);
      expect(mocks.sharedLink.update).toHaveBeenCalledWith({
        id: sharedLinkStub.valid.id,
        slug: undefined,
        userId: authStub.user1.user.id,
        allowDownload: false,
      });
    });

    it('should turn off downloads when an update hides the metadata', async () => {
      const sharedLink = SharedLinkFactory.create({ showExif: true, allowDownload: true });
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.update(authStub.user1, sharedLink.id, { showMetadata: false, allowDownload: true });

      expect(mocks.sharedLink.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: sharedLink.id, showExif: false, allowDownload: false }),
      );
    });

    it('should keep downloads off when the link already hides the metadata', async () => {
      const sharedLink = SharedLinkFactory.create({ showExif: false, allowDownload: false });
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.update(authStub.user1, sharedLink.id, { allowDownload: true });

      expect(mocks.sharedLink.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: sharedLink.id, allowDownload: false }),
      );
    });

    it('should allow downloads when an update shows the metadata again', async () => {
      const sharedLink = SharedLinkFactory.create({ showExif: false, allowDownload: false });
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.update(authStub.user1, sharedLink.id, { showMetadata: true, allowDownload: true });

      expect(mocks.sharedLink.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: sharedLink.id, showExif: true, allowDownload: true }),
      );
    });

    it('should refetch an updated shared link with hidden content filters', async () => {
      const auth = { ...authStub.user1, hideNsfwAssets: true };
      const sharedLink = SharedLinkFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.update(auth, sharedLinkStub.valid.id, { allowDownload: false });

      expect(mocks.sharedLink.get).toHaveBeenNthCalledWith(1, auth.user.id, sharedLinkStub.valid.id, {
        excludeNsfw: true,
      });
      expect(mocks.sharedLink.get).toHaveBeenNthCalledWith(2, auth.user.id, sharedLinkStub.valid.id, {
        excludeNsfw: true,
      });
    });
  });

  describe('remove', () => {
    it('should throw an error for an invalid shared link', async () => {
      mocks.sharedLink.get.mockResolvedValue(void 0);

      await expect(sut.remove(authStub.user1, 'missing-id')).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authStub.user1.user.id, 'missing-id');
      expect(mocks.sharedLink.update).not.toHaveBeenCalled();
    });

    it('should remove a key', async () => {
      const sharedLink = SharedLinkFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.remove.mockResolvedValue();

      await sut.remove(authStub.user1, sharedLink.id);

      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authStub.user1.user.id, sharedLink.id);
      expect(mocks.sharedLink.remove).toHaveBeenCalledWith(sharedLink.id);
      expect(mocks.accountEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: authStub.user1.user.id, action: 'shared-link-removed' }),
      );
      expectNoSecretsInAccountEvents(mocks.accountEvent.create, [sharedLink.key.toString('base64url')]);
    });
  });

  describe('the back of a print (FL-967)', () => {
    it('refuses a new link that names it', async () => {
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set(['back']));
      mocks.access.asset.checkPrintBacks.mockResolvedValue(new Set(['back']));

      await expect(
        sut.create(authStub.admin, { type: SharedLinkType.Individual, assetIds: ['back'] }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.sharedLink.create).not.toHaveBeenCalled();
    });
  });

  describe('addAssets', () => {
    it('reports the back of a print as not addable (FL-967)', async () => {
      const sharedLink = SharedLinkFactory.from()
        .asset(AssetFactory.create(), (builder) => builder.exif())
        .build();
      const back = AssetFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([back.id]));
      mocks.access.asset.checkPrintBacks.mockResolvedValue(new Set([back.id]));
      mocks.sharedLink.addAssets.mockResolvedValue([]);

      await expect(sut.addAssets(authStub.admin, sharedLink.id, { assetIds: [back.id] })).resolves.toEqual([
        { assetId: back.id, success: false, error: AssetIdErrorReason.NO_PERMISSION },
      ]);

      expect(mocks.sharedLink.addAssets).toHaveBeenCalledWith(sharedLink.id, []);
    });

    it('should not work on album shared links', async () => {
      const sharedLink = SharedLinkFactory.from().album().build();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));

      await expect(sut.addAssets(authStub.admin, 'link-1', { assetIds: ['asset-1'] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should add assets to a shared link', async () => {
      const asset = AssetFactory.create();
      const sharedLink = SharedLinkFactory.from()
        .asset(asset, (builder) => builder.exif())
        .build();
      const newAsset = AssetFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.addAssets.mockResolvedValue([{ assetId: newAsset.id }]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([newAsset.id]));

      await expect(
        sut.addAssets(authStub.admin, sharedLink.id, { assetIds: [asset.id, 'asset-2', newAsset.id] }),
      ).resolves.toEqual([
        { assetId: asset.id, success: false, error: AssetIdErrorReason.DUPLICATE },
        { assetId: 'asset-2', success: false, error: AssetIdErrorReason.NO_PERMISSION },
        { assetId: newAsset.id, success: true },
      ]);

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledTimes(1);
      expect(mocks.sharedLink.addAssets).toHaveBeenCalledWith(sharedLink.id, [newAsset.id]);
      expect(mocks.sharedLink.update).not.toHaveBeenCalled();
    });

    it('adds an asset repeated in one request once', async () => {
      const sharedLink = SharedLinkFactory.from().build();
      const newAsset = AssetFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.addAssets.mockResolvedValue([{ assetId: newAsset.id }]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([newAsset.id]));

      await expect(
        sut.addAssets(authStub.admin, sharedLink.id, { assetIds: [newAsset.id, newAsset.id] }),
      ).resolves.toEqual([
        { assetId: newAsset.id, success: true },
        { assetId: newAsset.id, success: false, error: AssetIdErrorReason.DUPLICATE },
      ]);
      expect(mocks.sharedLink.addAssets).toHaveBeenCalledWith(sharedLink.id, [newAsset.id]);
    });
    it('reports an item another request added meanwhile as a duplicate', async () => {
      const sharedLink = SharedLinkFactory.from().build();
      const newAsset = AssetFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      // the insert added nothing: the item was already in the link by then
      mocks.sharedLink.addAssets.mockResolvedValue([]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([newAsset.id]));

      await expect(sut.addAssets(authStub.admin, sharedLink.id, { assetIds: [newAsset.id] })).resolves.toEqual([
        { assetId: newAsset.id, success: false, error: AssetIdErrorReason.DUPLICATE },
      ]);
    });
  });

  describe('removeAssets', () => {
    it('should not work on album shared links', async () => {
      const sharedLink = SharedLinkFactory.from().album().build();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));

      await expect(sut.removeAssets(authStub.admin, sharedLink.id, { assetIds: ['asset-1'] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should remove assets from a shared link', async () => {
      const asset = AssetFactory.create();
      const sharedLink = SharedLinkFactory.from()
        .asset(asset, (builder) => builder.exif())
        .build();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLinkAsset.remove.mockResolvedValue([asset.id]);

      await expect(
        sut.removeAssets(authStub.admin, sharedLink.id, { assetIds: [asset.id, 'asset-2'] }),
      ).resolves.toEqual([
        { assetId: asset.id, success: true },
        { assetId: 'asset-2', success: false, error: AssetIdErrorReason.NOT_FOUND },
      ]);

      expect(mocks.sharedLinkAsset.remove).toHaveBeenCalledWith(sharedLink.id, [asset.id]);
      expect(mocks.sharedLink.update).not.toHaveBeenCalled();
    });
  });

  describe('direct image link (FL-788)', () => {
    const NOW = new Date();
    const singlePhoto = (patch: Parameters<typeof SharedLinkFactory.from>[0] = {}) =>
      getForSharedLink(
        SharedLinkFactory.from({ slug: 'lake-morning', ...patch })
          .asset({ type: AssetType.Image }, withExif)
          .build(),
      );
    /** What the slug/key lookup answers: the link's own row and its owner. */
    const found = (link: ReturnType<typeof singlePhoto>) => ({
      id: link.id,
      userId: link.userId,
      albumId: null,
      expiresAt: link.expiresAt,
      showExif: link.showExif,
      allowUpload: link.allowUpload,
      allowDownload: link.allowDownload,
      password: link.password,
      user: factory.auth({ user: { id: link.userId } }).user,
    });
    /** A link as the list loads it, with its real count (the list's own cover is not used here). */
    const listedWithCount = (link: ReturnType<typeof singlePhoto>) => ({
      ...link,
      assetCount: link.assets.length,
      coverAssets: [],
    });
    const lease = { path: '/clean/preview.jpg', release: vi.fn() };
    const serve = (link: ReturnType<typeof singlePhoto>) => {
      mocks.sharedLink.getBySlug.mockResolvedValue(found(link) as never);
      mocks.sharedLink.get.mockResolvedValue(link);
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set());
      mocks.asset.getForThumbnail.mockImplementation((_id, type) =>
        Promise.resolve({
          path: type === AssetFileType.Preview ? '/thumbs/preview.jpeg' : null,
        } as never),
      );
      mocks.metadata.acquireLocationFreeOriginal.mockResolvedValue(lease);
    };

    it('carries a direct address only on a downloadable, open link to one photo', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ server: { externalDomain: 'https://photos.example.com/' } });
      const eligible = singlePhoto();
      const byKey = singlePhoto({ slug: null });
      const ineligible = [
        singlePhoto({ password: 'hash' }),
        singlePhoto({ allowDownload: false }),
        singlePhoto({ expiresAt: new Date(NOW.getTime() - 1000) }),
        getForSharedLink(SharedLinkFactory.from().asset({ type: AssetType.Video }, withExif).build()),
        getForSharedLink(SharedLinkFactory.from().asset({}, withExif).asset({}, withExif).build()),
        getForSharedLink(SharedLinkFactory.from({ type: SharedLinkType.Album }).album().build()),
      ];
      mocks.sharedLink.getAll.mockResolvedValue([eligible, byKey, ...ineligible].map((link) => listedWithCount(link)));

      const [first, second, ...rest] = await sut.getAll(authStub.user1, {});

      expect(first.directUrl).toBe('https://photos.example.com/api/shared-links/direct/s/lake-morning.jpg');
      expect(second.directUrl).toBe(`https://photos.example.com/api/shared-links/direct/key/${second.key}.jpg`);
      expect(rest.map(({ directUrl }) => directUrl)).toEqual(ineligible.map(() => null));
    });

    it('gives a path from the server root when no external domain is set', async () => {
      mocks.sharedLink.getAll.mockResolvedValue([listedWithCount(singlePhoto({ slug: 'summer trip/2026' }))]);
      const [link] = await sut.getAll(authStub.user1, {});
      expect(link.directUrl).toBe('/api/shared-links/direct/s/summer%20trip%2F2026.jpg');
    });

    it('serves the preview without its location, with no cache header of its own', async () => {
      const link = singlePhoto();
      serve(link);

      const file = await sut.getDirectImage({ slug: 'lake-morning' }, {});

      expect(mocks.sharedLink.get).toHaveBeenCalledWith(link.userId, link.id);
      expect(mocks.asset.getHiddenContentAssetIds).toHaveBeenCalledWith([link.assets[0].id], {
        othersRulesViewerId: null,
      });
      expect(mocks.asset.getForThumbnail).toHaveBeenCalledWith(link.assets[0].id, AssetFileType.Preview, true);
      expect(mocks.metadata.acquireLocationFreeOriginal).toHaveBeenCalledWith('/thumbs/preview.jpeg');
      expect(file).toMatchObject({
        path: lease.path,
        release: lease.release,
        fileName: `${link.assets[0].id}.jpg`,
        contentType: 'image/jpeg',
        cacheControl: CacheControl.None,
      });
    });

    it('finds a link without a slug by its key', async () => {
      const link = singlePhoto({ slug: null, key: randomBytes(50) });
      serve(link);
      mocks.sharedLink.getByKey.mockResolvedValue(found(link) as never);

      await sut.getDirectImage({ key: link.key.toString('base64url') }, {});

      expect(mocks.sharedLink.getByKey).toHaveBeenCalledWith(link.key);
      expect(mocks.sharedLink.getBySlug).not.toHaveBeenCalled();
    });

    it('never looks up a malformed key', async () => {
      await expect(sut.getDirectImage({ key: 'not-a-key' }, {})).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.sharedLink.getByKey).not.toHaveBeenCalled();
    });

    it("never takes a slug that spells another link's key for that key, or a key for a slug", async () => {
      // one link's slug is exactly another link's key
      const keyed = singlePhoto({ slug: null, key: randomBytes(50) });
      const collidingSlug = keyed.key.toString('base64url');
      serve(keyed);
      mocks.sharedLink.getBySlug.mockResolvedValue(undefined);
      mocks.sharedLink.getByKey.mockResolvedValue(found(keyed) as never);

      // as a slug it is looked up only among slugs, and no link holds that slug
      await expect(sut.getDirectImage({ slug: collidingSlug }, {})).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.sharedLink.getBySlug).toHaveBeenCalledWith(collidingSlug);
      expect(mocks.sharedLink.getByKey).not.toHaveBeenCalled();

      // as a key it is looked up only among keys
      mocks.sharedLink.getBySlug.mockClear();
      await sut.getDirectImage({ key: collidingSlug }, {});
      expect(mocks.sharedLink.getByKey).toHaveBeenCalledWith(keyed.key);
      expect(mocks.sharedLink.getBySlug).not.toHaveBeenCalled();
    });

    it('gives a slug and a key that spell the same text different addresses', async () => {
      const key = randomBytes(50);
      mocks.sharedLink.getAll.mockResolvedValue(
        [singlePhoto({ slug: key.toString('base64url') }), singlePhoto({ slug: null, key })].map((link) =>
          listedWithCount(link),
        ),
      );
      const [bySlug, byKey] = await sut.getAll(authStub.user1, {});
      expect(bySlug.directUrl).toBe(`/api/shared-links/direct/s/${key.toString('base64url')}.jpg`);
      expect(byKey.directUrl).toBe(`/api/shared-links/direct/key/${key.toString('base64url')}.jpg`);
    });

    it('serves the full-size copy, cleaned of its location, when asked and generated', async () => {
      const link = singlePhoto();
      serve(link);
      mocks.asset.getForThumbnail.mockResolvedValue({ path: '/thumbs/fullsize.jpeg' } as never);

      const file = await sut.getDirectImage({ slug: 'lake-morning' }, { size: 'fullsize' });

      expect(mocks.asset.getForThumbnail).toHaveBeenCalledWith(link.assets[0].id, AssetFileType.FullSize, true);
      expect(mocks.metadata.acquireLocationFreeOriginal).toHaveBeenCalledWith('/thumbs/fullsize.jpeg');
      expect(file.fileName).toBe(`${link.assets[0].id}_fullsize.jpg`);
    });

    it('FL-826: answers a full-size request with the preview for a link limited to web size', async () => {
      const link = singlePhoto();
      serve(link);
      mocks.sharedLink.getBySlug.mockResolvedValue({ ...found(link), webSizeOnly: true } as never);

      const file = await sut.getDirectImage({ slug: 'lake-morning' }, { size: 'fullsize' });

      expect(mocks.asset.getForThumbnail).not.toHaveBeenCalledWith(expect.anything(), AssetFileType.FullSize, true);
      expect(mocks.metadata.acquireLocationFreeOriginal).toHaveBeenCalledWith('/thumbs/preview.jpeg');
      expect(file.fileName).toBe(`${link.assets[0].id}.jpg`);
    });

    it('answers a full-size request with the preview when no full-size copy exists', async () => {
      serve(singlePhoto());
      await sut.getDirectImage({ slug: 'lake-morning' }, { size: 'fullsize' });
      expect(mocks.metadata.acquireLocationFreeOriginal).toHaveBeenCalledWith('/thumbs/preview.jpeg');
    });

    it('keeps full-size files off the relay unless an administrator allowed originals there', async () => {
      serve(singlePhoto());
      await sut.getDirectImage({ slug: 'lake-morning' }, { size: 'fullsize' }, 'relay');
      expect(mocks.asset.getForThumbnail).not.toHaveBeenCalledWith(expect.anything(), AssetFileType.FullSize, true);
    });

    it.each([
      ['a password', { password: 'hash' }],
      ['downloads turned off', { allowDownload: false }],
      ['an expiry passed', { expiresAt: new Date(NOW.getTime() - 1000) }],
    ])('answers 404 for a link with %s', async (_label, patch) => {
      serve(singlePhoto(patch));
      await expect(sut.getDirectImage({ slug: 'lake-morning' }, {})).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.metadata.acquireLocationFreeOriginal).not.toHaveBeenCalled();
    });

    it('answers 404 for a removed link, more than one item, a video or an album', async () => {
      mocks.sharedLink.getBySlug.mockResolvedValue(undefined);
      await expect(sut.getDirectImage({ slug: 'lake-morning' }, {})).rejects.toBeInstanceOf(NotFoundException);

      for (const link of [
        getForSharedLink(SharedLinkFactory.from().asset({}, withExif).asset({}, withExif).build()),
        getForSharedLink(SharedLinkFactory.from().asset({ type: AssetType.Video }, withExif).build()),
        getForSharedLink(SharedLinkFactory.from({ type: SharedLinkType.Album }).album().build()),
      ]) {
        serve(link);
        await expect(sut.getDirectImage({ slug: 'lake-morning' }, {})).rejects.toBeInstanceOf(NotFoundException);
      }
      expect(mocks.metadata.acquireLocationFreeOriginal).not.toHaveBeenCalled();
    });

    it("answers 404 when the photo is hidden by its owner's Locked rules", async () => {
      const link = singlePhoto();
      serve(link);
      mocks.asset.getHiddenContentAssetIds.mockResolvedValue(new Set([link.assets[0].id]));
      await expect(sut.getDirectImage({ slug: 'lake-morning' }, {})).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses rather than serve a file whose location could not be removed', async () => {
      serve(singlePhoto());
      mocks.metadata.acquireLocationFreeOriginal.mockRejectedValue(new Error('exiftool failed'));
      await expect(sut.getDirectImage({ slug: 'lake-morning' }, {})).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('getMetadataTags', () => {
    it('should return null when auth is not a shared link', async () => {
      await expect(sut.getMetadataTags(authStub.admin)).resolves.toBe(null);

      expect(mocks.sharedLink.get).not.toHaveBeenCalled();
    });

    it('should return null when shared link has a password', async () => {
      const auth = factory.auth({ user: {}, sharedLink: { password: 'password' } });

      await expect(sut.getMetadataTags(auth)).resolves.toBe(null);

      expect(mocks.sharedLink.get).not.toHaveBeenCalled();
    });

    it('should return metadata tags', async () => {
      const sharedLink = SharedLinkFactory.from({ description: null })
        .asset({}, (builder) => builder.exif())
        .build();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));

      await expect(sut.getMetadataTags(authStub.adminSharedLink, 'https://photos.example.com')).resolves.toEqual({
        description: '1 shared photos & videos',
        imageUrl: `https://photos.example.com/api/assets/${sharedLink.assets[0].id}/thumbnail?key=${sharedLink.key.toString('base64url')}`,
        title: 'Public Share',
      });

      expect(mocks.sharedLink.get).toHaveBeenCalled();
    });

    it('should return metadata tags with a default image path if the asset id is not set', async () => {
      mocks.sharedLink.get.mockResolvedValue({ ...sharedLinkStub.individual, album: null, assets: [] });
      await expect(sut.getMetadataTags(authStub.adminSharedLink, 'https://photos.example.com')).resolves.toEqual({
        description: '0 shared photos & videos',
        imageUrl: `https://photos.example.com/feature-panel.png`,
        title: 'Public Share',
      });

      expect(mocks.sharedLink.get).toHaveBeenCalled();
    });

    it('names only a cover the visitor can open in the preview, or the default image (FL-2195)', async () => {
      const unreadable = newUuid();
      const readable = newUuid();
      const sharedLink = SharedLinkFactory.from({ type: SharedLinkType.Album })
        .album({ albumThumbnailAssetId: unreadable })
        .build();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      const key = sharedLink.key.toString('base64url');

      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map([[sharedLink.album!.id, readable]]));
      await expect(sut.getMetadataTags(authStub.adminSharedLink, 'https://photos.example.com')).resolves.toMatchObject({
        imageUrl: `https://photos.example.com/api/assets/${readable}/thumbnail?key=${key}`,
      });
      expect(mocks.album.getSharedViewerCovers).toHaveBeenCalledWith(
        [{ albumId: sharedLink.album!.id, coverId: unreadable }],
        { sharedLinkOwnerId: authStub.adminSharedLink.sharedLink!.userId, includeSubAlbums: false },
        expect.anything(),
      );

      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map([[sharedLink.album!.id, null]]));
      await expect(sut.getMetadataTags(authStub.adminSharedLink, 'https://photos.example.com')).resolves.toMatchObject({
        imageUrl: 'https://photos.example.com/feature-panel.png',
      });
    });

    it('should leave the image out when the server has no address to give it (FL-190)', async () => {
      mocks.sharedLink.get.mockResolvedValue({ ...sharedLinkStub.individual, album: null, assets: [] });
      await expect(sut.getMetadataTags(authStub.adminSharedLink)).resolves.toEqual({
        description: '0 shared photos & videos',
        imageUrl: undefined,
        title: 'Public Share',
      });
    });
  });

  describe('Locked media (FL-32)', () => {
    const elevatedAdmin = authStub.adminWithElevatedPermission;

    it('refuses an individual link over Locked media even for an elevated session', async () => {
      const locked = AssetFactory.create();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id]));
      mocks.asset.getLockedAssetIds.mockResolvedValue(new Set([locked.id]));

      await expect(
        sut.create(elevatedAdmin, { type: SharedLinkType.Individual, assetIds: [locked.id] }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(mocks.access.asset.checkOwnerAccess).toHaveBeenCalledWith(
        elevatedAdmin.user.id,
        new Set([locked.id]),
        true,
      );
      expect(mocks.asset.getLockedAssetIds).toHaveBeenCalledWith([locked.id]);
      expect(mocks.sharedLink.create).not.toHaveBeenCalled();
    });

    it('creates an individual link for an elevated session when nothing is Locked', async () => {
      const asset = AssetFactory.create();
      const sharedLink = SharedLinkFactory.from()
        .asset(asset, (builder) => builder.exif())
        .build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.asset.getLockedAssetIds.mockResolvedValue(new Set());
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.create(elevatedAdmin, { type: SharedLinkType.Individual, assetIds: [asset.id] });

      expect(mocks.sharedLink.create).toHaveBeenCalled();
    });

    it('does not look Locked media up for an ordinary session, which the access check already refuses', async () => {
      const asset = AssetFactory.create();
      const sharedLink = SharedLinkFactory.from()
        .asset(asset, (builder) => builder.exif())
        .build();
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([asset.id]));
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.create(authStub.admin, { type: SharedLinkType.Individual, assetIds: [asset.id] });

      expect(mocks.asset.getLockedAssetIds).not.toHaveBeenCalled();
    });

    it('marks Locked media as not permitted when an elevated session adds it to a link', async () => {
      const asset = AssetFactory.create();
      const sharedLink = SharedLinkFactory.from()
        .asset(asset, (builder) => builder.exif())
        .build();
      const [locked, plain] = [AssetFactory.create(), AssetFactory.create()];
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.addAssets.mockResolvedValue([{ assetId: plain.id }]);
      mocks.access.asset.checkOwnerAccess.mockResolvedValue(new Set([locked.id, plain.id]));
      mocks.asset.getLockedAssetIds.mockResolvedValue(new Set([locked.id]));

      await expect(sut.addAssets(elevatedAdmin, sharedLink.id, { assetIds: [locked.id, plain.id] })).resolves.toEqual([
        { assetId: locked.id, success: false, error: AssetIdErrorReason.NO_PERMISSION },
        { assetId: plain.id, success: true },
      ]);

      expect(mocks.sharedLink.addAssets).toHaveBeenCalledWith(sharedLink.id, [plain.id]);
    });
  });

  describe('passwords (FL-161)', () => {
    const hash = `$2b$10$${'a'.repeat(53)}`;
    // the crypto mock's keyed hash: `${purpose}:${value} (keyed)`
    const tokenFor = (id: string, stored: string) => `shared-link-unlock:${id}-${stored} (keyed)`;

    it('unlocks a link by its bcrypt hash and derives the token from the hash', async () => {
      const sharedLink = SharedLinkFactory.create({ password: hash });
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.crypto.compareBcrypt.mockResolvedValue(true);

      const result = await sut.login(authStub.adminSharedLink, { password: 'secret' });

      expect(mocks.crypto.compareBcrypt).toHaveBeenCalledWith('secret', hash);
      expect(result.token).toBe(tokenFor(sharedLink.id, hash));
      // keyed with the server's own key, kept outside the database
      expect(mocks.crypto.serverKeyedHash).toHaveBeenCalledWith(
        expect.any(String),
        'shared-link-unlock',
        `${sharedLink.id}-${hash}`,
      );
      expect(mocks.crypto.hashSha256).not.toHaveBeenCalled();
      expect(result.sharedLink.password).toBe(SHARED_LINK_PASSWORD_MASK);
      expect(JSON.stringify(result.sharedLink)).not.toContain(hash);
      expect(mocks.sharedLink.replaceLegacyPassword).not.toHaveBeenCalled();
    });

    it('refuses a wrong password', async () => {
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(SharedLinkFactory.create({ password: hash })));
      mocks.crypto.compareBcrypt.mockResolvedValue(false);

      await expect(sut.login(authStub.adminSharedLink, { password: 'wrong' })).rejects.toThrow('Invalid password');
    });

    it('opens a link whose password is still plaintext, and hashes it on that first correct use', async () => {
      const sharedLink = SharedLinkFactory.create({ password: 'secret' });
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.replaceLegacyPassword.mockResolvedValue(true);

      const result = await sut.login(authStub.adminSharedLink, { password: 'secret' });

      expect(mocks.crypto.compareBcrypt).not.toHaveBeenCalled();
      expect(mocks.crypto.hashBcrypt).toHaveBeenCalledWith('secret', 10);
      // conditional: only a row that still holds exactly this plaintext is changed
      expect(mocks.sharedLink.replaceLegacyPassword).toHaveBeenCalledWith(sharedLink.id, 'secret', 'secret (hashed)');
      expect(mocks.sharedLink.update).not.toHaveBeenCalled();
      expect(result.token).toBe(tokenFor(sharedLink.id, 'secret (hashed)'));
    });

    it('uses the hash a concurrent first unlock stored, and refuses a password changed meanwhile', async () => {
      const legacy = getForSharedLink(SharedLinkFactory.create({ password: 'secret' }));
      mocks.sharedLink.replaceLegacyPassword.mockResolvedValue(false);

      mocks.sharedLink.get.mockResolvedValueOnce(legacy).mockResolvedValueOnce({ ...legacy, password: hash });
      mocks.crypto.compareBcrypt.mockResolvedValueOnce(true);
      const result = await sut.login(authStub.adminSharedLink, { password: 'secret' });
      expect(mocks.crypto.compareBcrypt).toHaveBeenCalledWith('secret', hash);
      expect(result.token).toBe(tokenFor(legacy.id, hash));

      mocks.sharedLink.get.mockResolvedValueOnce(legacy).mockResolvedValueOnce({ ...legacy, password: hash });
      mocks.crypto.compareBcrypt.mockResolvedValueOnce(false);
      await expect(sut.login(authStub.adminSharedLink, { password: 'secret' })).rejects.toThrow('Invalid password');
    });

    it('refuses a wrong plaintext password without touching the link', async () => {
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(SharedLinkFactory.create({ password: 'secret' })));

      await expect(sut.login(authStub.adminSharedLink, { password: 'secreT' })).rejects.toThrow('Invalid password');
      await expect(sut.login(authStub.adminSharedLink, { password: 'secret-and-more' })).rejects.toThrow(
        'Invalid password',
      );
      expect(mocks.sharedLink.replaceLegacyPassword).not.toHaveBeenCalled();
      expect(mocks.crypto.hashBcrypt).not.toHaveBeenCalled();
    });

    it('accepts only the token of the current password', async () => {
      const sharedLink = SharedLinkFactory.create({ password: hash });
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));

      await expect(
        sut.getMine(authStub.adminSharedLink, ['other', tokenFor(sharedLink.id, hash)]),
      ).resolves.toBeDefined();
      await expect(sut.getMine(authStub.adminSharedLink, [tokenFor(sharedLink.id, 'secret')])).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      await expect(sut.getMine(authStub.adminSharedLink, [''])).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('stores a new link’s password as a hash, and an empty one as none', async () => {
      const album = AlbumFactory.from().asset().build();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(SharedLinkFactory.from().album(album).build()));

      await sut.create(authStub.admin, { type: SharedLinkType.Album, albumId: album.id, password: 'secret' });
      expect(mocks.sharedLink.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ password: 'secret (hashed)' }),
      );

      await sut.create(authStub.admin, { type: SharedLinkType.Album, albumId: album.id, password: '' });
      expect(mocks.sharedLink.create).toHaveBeenLastCalledWith(expect.objectContaining({ password: null }));
    });

    it('hashes a changed password, keeps it for the mask and removes it for null', async () => {
      const sharedLink = SharedLinkFactory.create({ password: hash });
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(sharedLink));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(sharedLink));

      await sut.update(authStub.user1, sharedLink.id, { password: 'new-secret' });
      expect(mocks.sharedLink.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ password: 'new-secret (hashed)' }),
      );

      await sut.update(authStub.user1, sharedLink.id, { password: SHARED_LINK_PASSWORD_MASK, description: 'x' });
      expect(mocks.sharedLink.update.mock.lastCall?.[0].password).toBeUndefined();

      await sut.update(authStub.user1, sharedLink.id, { password: null });
      expect(mocks.sharedLink.update).toHaveBeenLastCalledWith(expect.objectContaining({ password: null }));
    });

    it('never returns the stored password', () => {
      const withPassword = mapSharedLink(getForSharedLink(SharedLinkFactory.create({ password: hash })), {
        stripAssetMetadata: false,
      });
      const without = mapSharedLink(getForSharedLink(SharedLinkFactory.create({ password: null })), {
        stripAssetMetadata: false,
      });

      expect(withPassword.password).toBe(SHARED_LINK_PASSWORD_MASK);
      expect(without.password).toBeNull();
    });
  });
  describe('upload-only links (FL-887)', () => {
    const uploadOnlyAuth = () =>
      factory.auth({ sharedLink: { uploadOnly: true, allowUpload: true, allowDownload: false, albumId: newUuid() } });

    const uploadOnlyLink = () => {
      const link = SharedLinkFactory.from({ type: SharedLinkType.Album, allowDownload: false, allowUpload: true })
        .owner({ name: 'Taylor' })
        .album({ albumName: 'Grandpa’s 80th' }, (album) => album.asset({}, withExif))
        .build();
      return { ...getForSharedLink(link), uploadOnly: true, askUploaderName: true, uploadLimit: 200, uploadCount: 47 };
    };

    it('sends a visitor the album name and the owner name, and nothing of what is in the album', async () => {
      const link = uploadOnlyLink();
      expect(link.album?.assets.length).toBeGreaterThan(0);
      mocks.sharedLink.get.mockResolvedValue(link);

      const response = await sut.getMine(uploadOnlyAuth(), []);

      expect(response).toMatchObject({
        uploadOnly: true,
        askUploaderName: true,
        uploadLimit: 200,
        albumName: 'Grandpa’s 80th',
        owner: { name: 'Taylor' },
        assets: [],
        assetCount: 0,
        coverAssetIds: [],
      });
      expect(response.album).toBeUndefined();
      const sent = JSON.stringify(response);
      for (const asset of link.album?.assets ?? []) {
        expect(sent).not.toContain(asset.id);
      }
      expect(sent).not.toContain(link.album!.id);
    });

    it('keeps the album and its items for the owner', async () => {
      const link = uploadOnlyLink();
      mocks.sharedLink.get.mockResolvedValue(link);
      const response = await sut.get(authStub.user1, link.id);
      expect(response.album?.id).toBe(link.album!.id);
      expect(response).toMatchObject({ uploadOnly: true, uploadCount: 47 });
    });

    it('gives a link preview no picture or count from the album', async () => {
      const link = uploadOnlyLink();
      mocks.sharedLink.get.mockResolvedValue(link);
      const tags = await sut.getMetadataTags(uploadOnlyAuth(), 'https://photos.example.com');
      expect(tags).toEqual({
        title: 'Grandpa’s 80th',
        description: 'Add your photos and videos',
        imageUrl: 'https://photos.example.com/feature-panel.png',
      });
    });

    it('makes an upload-only link that takes uploads and hands nothing out', async () => {
      const album = AlbumFactory.create();
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.sharedLink.create.mockResolvedValue(uploadOnlyLink());
      mocks.sharedLink.getAll.mockResolvedValue([]);

      await sut.create(authStub.admin, {
        type: SharedLinkType.Album,
        albumId: album.id,
        uploadOnly: true,
        askUploaderName: true,
        uploadLimit: 50,
        allowDownload: true,
        showMetadata: true,
      });

      expect(mocks.sharedLink.create).toHaveBeenCalledWith(
        expect.objectContaining({
          uploadOnly: true,
          askUploaderName: true,
          uploadLimit: 50,
          allowUpload: true,
          allowDownload: false,
          showExif: false,
        }),
      );
    });

    it('refuses to make a link to chosen items upload-only', async () => {
      const link = SharedLinkFactory.create();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(link));
      await expect(sut.update(authStub.user1, link.id, { uploadOnly: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(mocks.sharedLink.update).not.toHaveBeenCalled();
    });

    it("lists the link's upload log for its owner only", async () => {
      const link = uploadOnlyLink();
      const uploads = [{ assetId: newUuid(), uploaderName: 'Ruth', createdAt: new Date(), type: AssetType.Image }];
      mocks.sharedLink.get.mockResolvedValue(link);
      mocks.sharedLink.getUploads.mockResolvedValue(uploads);

      await expect(sut.getUploads(authStub.user1, link.id)).resolves.toEqual(uploads);
      expect(mocks.sharedLink.get).toHaveBeenCalledWith(authStub.user1.user.id, link.id);
      expect(mocks.sharedLink.getUploads).toHaveBeenCalledWith(link.id);

      mocks.sharedLink.get.mockResolvedValue(undefined);
      await expect(sut.getUploads(factory.auth(), link.id)).rejects.toBeInstanceOf(BadRequestException);
    });

    describe('every read permission is refused at the access layer', () => {
      const allowed = new Set<Permission>([Permission.AssetUpload, Permission.AlbumAssetCreate]);
      const reads = Object.values(Permission).filter((permission) => !allowed.has(permission));

      it.each(reads)('%s', async (permission) => {
        const ids = new Set([newUuid()]);
        // even were the repository to say yes, nothing is granted
        mocks.access.asset.checkSharedLinkAccess.mockResolvedValue(ids);
        mocks.access.album.checkSharedLinkAccess.mockResolvedValue(ids);

        await expect(checkAccess(mocks.access as never, { auth: uploadOnlyAuth(), permission, ids })).resolves.toEqual(
          new Set(),
        );
        expect(mocks.access.asset.checkSharedLinkAccess).not.toHaveBeenCalled();
        expect(mocks.access.album.checkSharedLinkAccess).not.toHaveBeenCalled();
      });

      it('still lets the visitor add to the album', async () => {
        const auth = uploadOnlyAuth();
        const albumId = auth.sharedLink!.albumId!;
        mocks.access.album.checkSharedLinkAccess.mockResolvedValue(new Set([albumId]));
        await expect(
          checkAccess(mocks.access as never, { auth, permission: Permission.AssetUpload, ids: [auth.user.id] }),
        ).resolves.toEqual(new Set([auth.user.id]));
        await expect(
          checkAccess(mocks.access as never, { auth, permission: Permission.AlbumAssetCreate, ids: [albumId] }),
        ).resolves.toEqual(new Set([albumId]));
      });
    });

    describe('every shared-link route but the upload page refuses the link', () => {
      type Route = {
        name: string;
        options: { sharedLink?: boolean; uploadOnlyLink?: boolean; permission?: Permission };
      };
      const routes: Route[] = controllers.flatMap((controller) =>
        Object.getOwnPropertyNames(controller.prototype)
          .filter((method) => method !== 'constructor')
          .map((method) => ({
            name: `${controller.name}.${method}`,
            options:
              new Reflector().get(
                MetadataKey.AuthRoute,
                (controller.prototype as unknown as Record<string, () => void>)[method],
              ) ?? {},
          })),
      );
      const sharedLinkRoutes = routes.filter(({ options }) => options.sharedLink);
      const readRoutes = sharedLinkRoutes.filter(({ options }) => !options.uploadOnlyLink);

      it('allows exactly the landing page, its password and the upload', () => {
        expect(
          sharedLinkRoutes
            .filter(({ options }) => options.uploadOnlyLink)
            .map(({ name }) => name)
            .toSorted(),
        ).toEqual([
          'AssetMediaController.uploadAsset',
          'SharedLinkController.getMySharedLink',
          'SharedLinkController.sharedLinkLogin',
        ]);
        expect(readRoutes.length).toBeGreaterThan(20);
      });

      // one service for every route: a fresh one each would build its mocks some two hundred times
      let auth: AuthService;
      beforeAll(() => {
        const { sut, mocks } = newTestService(AuthService);
        const visitor = uploadOnlyAuth();
        mocks.sharedLink.getByKey.mockResolvedValue({ ...visitor.sharedLink!, user: visitor.user } as never);
        auth = sut;
      });

      it.each(readRoutes.map(({ name, options }) => [name, options] as const))('%s', async (name, options) => {
        await expect(
          auth.authenticate({
            headers: { 'x-immich-share-key': 'key' },
            queryParams: {},
            metadata: {
              adminRoute: false,
              sharedLinkRoute: true,
              sharedLinkUploadOnly: !!options.uploadOnlyLink,
              permission: options.permission,
              uri: name,
            },
          }),
        ).rejects.toThrow(new ForbiddenException('This link only takes uploads'));
      });
    });
  });

  describe('view and download counts (FL-915)', () => {
    type Counting = {
      recordSharedLinkActivity: (
        auth: unknown,
        kind: 'view' | 'download',
        visitor?: { address?: string; sessionToken?: string },
      ) => Promise<void>;
    };
    const record = (...args: Parameters<Counting['recordSharedLinkActivity']>) =>
      (sut as unknown as Counting).recordSharedLinkActivity(...args);
    /** A visitor's request through a link nobody has opened in this test run. */
    const visitorOf = (link = SharedLinkFactory.create()) => ({
      link,
      auth: { ...authStub.adminSharedLink, sharedLink: { ...authStub.adminSharedLink.sharedLink, id: link.id } },
    });
    const sessionOf = (userId: string) => ({
      ...SessionFactory.create(),
      user: UserFactory.create({ id: userId }),
      pinExpiresAt: null,
      appVersion: null,
      oauthSid: null,
    });

    it('counts a view once while a visitor keeps coming back within 30 minutes', async () => {
      const { auth, link } = visitorOf();
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2027-01-15T12:00:00Z'));
        await record(auth, 'view', { address: '203.0.113.7' });
        vi.setSystemTime(new Date('2027-01-15T12:10:00Z'));
        await record(auth, 'view', { address: '203.0.113.7' });
        expect(mocks.sharedLink.recordView).toHaveBeenCalledTimes(1);
        expect(mocks.sharedLink.recordView).toHaveBeenCalledWith(link.id);

        // someone else, and the first visitor again after more than 30 minutes away
        await record(auth, 'view', { address: '203.0.113.8' });
        vi.setSystemTime(new Date('2027-01-15T12:45:00Z'));
        await record(auth, 'view', { address: '203.0.113.7' });
        expect(mocks.sharedLink.recordView).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not count the owner's own visits or downloads", async () => {
      const { auth } = visitorOf();
      mocks.session.getByToken.mockResolvedValue(sessionOf(auth.sharedLink.userId) as never);

      await record(auth, 'view', { address: '203.0.113.7', sessionToken: 'owner-session' });
      await record(auth, 'download', { sessionToken: 'owner-session' });

      expect(mocks.session.getByToken).toHaveBeenCalledWith(mocks.crypto.hashSha256('owner-session'));
      expect(mocks.sharedLink.recordView).not.toHaveBeenCalled();
      expect(mocks.sharedLink.recordDownload).not.toHaveBeenCalled();
    });

    it('counts a visitor who is signed in to another account', async () => {
      const { auth, link } = visitorOf();
      mocks.session.getByToken.mockResolvedValue(sessionOf(newUuid()) as never);

      await record(auth, 'view', { address: '203.0.113.7', sessionToken: 'someone-else' });

      expect(mocks.sharedLink.recordView).toHaveBeenCalledWith(link.id);
    });

    it('counts every download', async () => {
      const { auth, link } = visitorOf();

      await record(auth, 'download', {});
      await record(auth, 'download', {});

      expect(mocks.sharedLink.recordDownload).toHaveBeenCalledTimes(2);
      expect(mocks.sharedLink.recordDownload).toHaveBeenCalledWith(link.id);
      expect(mocks.session.getByToken).not.toHaveBeenCalled();
    });

    it('counts nothing for a request that did not come through a link', async () => {
      await record(authStub.admin, 'view', { address: '203.0.113.7' });
      await record(authStub.admin, 'download', {});

      expect(mocks.sharedLink.recordView).not.toHaveBeenCalled();
      expect(mocks.sharedLink.recordDownload).not.toHaveBeenCalled();
    });

    it('never fails the request, and never writes the address anywhere', async () => {
      const { auth } = visitorOf();
      mocks.sharedLink.recordView.mockRejectedValue(new Error('database is away'));

      await expect(record(auth, 'view', { address: '203.0.113.7' })).resolves.toBeUndefined();

      expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Unable to count a shared link view'));
      const written = JSON.stringify([
        mocks.logger.warn.mock.calls,
        mocks.sharedLink.recordView.mock.calls,
        mocks.sharedLink.recordDownload.mock.calls,
      ]);
      expect(written).not.toContain('203.0.113.7');
    });

    it('counts the read a shared page makes when it opens', async () => {
      const { auth, link } = visitorOf();
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(link));

      const response = await sut.getMine(auth, [], { address: '203.0.113.7' });

      await vi.waitFor(() => expect(mocks.sharedLink.recordView).toHaveBeenCalledWith(link.id));
      // the visitor is never sent the owner's figures
      expect(response).not.toHaveProperty('stats');
      expect(mocks.sharedLink.getActivity).not.toHaveBeenCalled();
    });

    it('counts a link with a password when the password is given', async () => {
      const link = SharedLinkFactory.create({ password: `$2b$10$${'a'.repeat(53)}` });
      const { auth } = visitorOf(link);
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(link));

      await expect(sut.getMine(auth, [], { address: '203.0.113.7' })).rejects.toBeInstanceOf(UnauthorizedException);
      expect(mocks.sharedLink.recordView).not.toHaveBeenCalled();

      mocks.crypto.compareBcrypt.mockResolvedValue(true);
      const { sharedLink } = await sut.login(auth, { password: 'secret' }, { clientIp: '203.0.113.7' } as never);

      await vi.waitFor(() => expect(mocks.sharedLink.recordView).toHaveBeenCalledWith(link.id));
      expect(sharedLink).not.toHaveProperty('stats');
    });

    it("gives the owner each link's figures from one read", async () => {
      const links = [SharedLinkFactory.create(), SharedLinkFactory.create(), SharedLinkFactory.create()].map((link) =>
        listed(link),
      );
      const lastViewedAt = new Date('2027-01-14T09:30:00Z');
      mocks.sharedLink.getAll.mockResolvedValue(links);
      mocks.sharedLink.getCounts.mockResolvedValue({ album: 0, individual: 3 });
      mocks.sharedLink.getActivity.mockResolvedValue([
        { sharedLinkId: links[1].id, viewCount: 12, downloadCount: 3, lastViewedAt, lastDownloadedAt: null },
      ]);

      const page = await sut.getPage(authStub.user1, { take: 60 });

      expect(mocks.sharedLink.getActivity).toHaveBeenCalledTimes(1);
      expect(mocks.sharedLink.getActivity).toHaveBeenCalledWith(links.map(({ id }) => id));
      expect(page.links.map(({ stats }) => stats)).toEqual([
        emptySharedLinkStats(),
        { viewCount: 12, downloadCount: 3, lastViewedAt, lastDownloadedAt: null },
        emptySharedLinkStats(),
      ]);
    });

    it('keeps the figures when the link is edited', async () => {
      const link = SharedLinkFactory.create();
      const lastViewedAt = new Date('2027-01-14T09:30:00Z');
      mocks.sharedLink.get.mockResolvedValue(getForSharedLink(link));
      mocks.sharedLink.update.mockResolvedValue(getForSharedLink(link));
      mocks.sharedLink.getActivity.mockResolvedValue([
        { sharedLinkId: link.id, viewCount: 4, downloadCount: 1, lastViewedAt, lastDownloadedAt: lastViewedAt },
      ]);

      const response = await sut.update(authStub.user1, link.id, { description: 'Renamed' });

      expect(response.stats).toEqual({
        viewCount: 4,
        downloadCount: 1,
        lastViewedAt,
        lastDownloadedAt: lastViewedAt,
      });
      // an edit never touches the totals
      expect(mocks.sharedLink.recordView).not.toHaveBeenCalled();
      expect(mocks.sharedLink.recordDownload).not.toHaveBeenCalled();
    });

    it("gives a member who links somebody else's album the cover they can open (FL-2195)", async () => {
      const coverId = newUuid();
      const album = AlbumFactory.from({ albumThumbnailAssetId: newUuid() }).build();
      const created = SharedLinkFactory.create({
        type: SharedLinkType.Album,
        userId: authStub.user1.user.id,
        albumId: album.id,
      });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(created));
      const link = listed({ ...created, album });
      const someoneElses = { ...link.album!, owner: { id: newUuid() } };
      mocks.sharedLink.getAll.mockResolvedValue([{ ...link, album: someoneElses }]);
      mocks.album.getSharedViewerCovers.mockResolvedValue(new Map([[album.id, coverId]]));

      const response = await sut.create(authStub.user1, { type: SharedLinkType.Album, albumId: album.id });
      expect(response.album?.albumThumbnailAssetId).toBe(coverId);
      expect(mocks.album.getSharedViewerCovers).toHaveBeenCalledWith(
        [{ albumId: album.id, coverId: album.albumThumbnailAssetId }],
        { viewerUserId: authStub.user1.user.id },
        expect.anything(),
      );
    });

    it('hides a Locked album cover from the create response when the owner session is not elevated', async () => {
      const album = AlbumFactory.from({ albumThumbnailAssetId: 'locked-cover-id' }).albumUser().build();
      const created = SharedLinkFactory.create({
        type: SharedLinkType.Album,
        userId: authStub.user1.user.id,
        albumId: album.id,
      });
      mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([album.id]));
      mocks.sharedLink.create.mockResolvedValue(getForSharedLink(created));
      mocks.sharedLink.getAll.mockResolvedValue([listed({ ...created, album })]);
      mocks.asset.getLockedAssetOwners.mockResolvedValue(new Map([['locked-cover-id', authStub.user1.user.id]]));

      const response = await sut.create(authStub.user1, { type: SharedLinkType.Album, albumId: album.id });
      expect(response.album?.albumThumbnailAssetId).toBeNull();
    });
  });
});
