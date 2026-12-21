import { UnauthorizedException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { randomBytes } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetLockReason, AssetVisibility, Permission, SharedLinkType, SystemMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DB } from 'src/schema/index.js';
import { SharedLinkService } from 'src/services/shared-link.service.js';
import { checkAccess, requireUploadAccess } from 'src/utils/access.js';
import { clearConfigCache } from 'src/utils/config.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let testDb: Kysely<DB>;

const createSharedLinkHarness = (database?: Kysely<DB>) => {
  const harness = newMediumService(SharedLinkService, {
    database: database ?? testDb,
    // FL-305: share URLs derive from persisted system config, so config and metadata stay real
    real: [
      AccessRepository,
      ConfigRepository,
      CryptoRepository,
      DatabaseRepository,
      SharedLinkRepository,
      SharedLinkAssetRepository,
      SystemMetadataRepository,
    ],
    mock: [LoggingRepository, StorageRepository],
  });

  return {
    service: harness.sut,
    env: harness.ctx,
    links: harness.ctx.get(SharedLinkRepository),
    access: harness.ctx.get(AccessRepository),
    metadata: harness.ctx.get(SystemMetadataRepository),
  };
};

type SharedLinkHarness = ReturnType<typeof createSharedLinkHarness>;

const seedAssetWithExif = async (
  env: SharedLinkHarness['env'],
  ownerId: string,
  overrides: {
    fileCreatedAt?: string;
    localDateTime?: string;
    visibility?: AssetVisibility;
  } = {},
) => {
  const { asset } = await env.newAsset({ ownerId, ...overrides });
  await env.newExif({ assetId: asset.id, make: 'Canon' });
  return asset;
};

const createAlbumShare = (
  links: SharedLinkRepository,
  params: {
    userId: string;
    albumId: string;
    key?: Buffer;
    allowUpload?: boolean;
    allowDownload?: boolean;
    createdAt?: string;
  },
) =>
  links.create({
    id: factory.uuid(),
    key: params.key ?? randomBytes(16),
    userId: params.userId,
    albumId: params.albumId,
    type: SharedLinkType.Album,
    allowUpload: params.allowUpload ?? false,
    ...(params.allowDownload !== undefined && { allowDownload: params.allowDownload }),
    ...(params.createdAt !== undefined && { createdAt: params.createdAt }),
  });

const createIndividualShare = (
  links: SharedLinkRepository,
  params: {
    userId: string;
    assetIds?: string[];
    key?: Buffer;
    allowUpload?: boolean;
    createdAt?: string;
  },
) =>
  links.create({
    id: factory.uuid(),
    key: params.key ?? randomBytes(16),
    userId: params.userId,
    type: SharedLinkType.Individual,
    allowUpload: params.allowUpload ?? false,
    ...(params.assetIds !== undefined && { assetIds: params.assetIds }),
    ...(params.createdAt !== undefined && { createdAt: params.createdAt }),
  });

beforeAll(async () => {
  testDb = await getKyselyDB();
});

beforeEach(() => {
  clearConfigCache();
});

afterAll(() => {
  clearConfigCache();
});

describe(SharedLinkService.name, () => {
  describe('public share URL generation (FL-305)', () => {
    it('returns null before an external domain is saved and builds a full share URL afterward', async () => {
      const { service, env, links, metadata } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });
      const { album } = await env.newAlbum({ ownerId: user.id });
      const tokenBytes = randomBytes(16);
      const record = await createAlbumShare(links, {
        userId: user.id,
        albumId: album.id,
        key: tokenBytes,
      });

      await expect(service.get(caller, record.id)).resolves.toMatchObject({ url: null });

      const priorConfig = (await metadata.get(SystemMetadataKey.SystemConfig)) ?? {};
      await metadata.withConfigTransaction((tx) =>
        tx.set(SystemMetadataKey.SystemConfig, { server: { externalDomain: 'https://photos.example.test/' } }),
      );
      clearConfigCache();

      try {
        const expectedUrl = `https://photos.example.test/share/${tokenBytes.toString('base64url')}`;
        await expect(service.get(caller, record.id)).resolves.toMatchObject({ url: expectedUrl });
        await expect(service.getAll(caller, {})).resolves.toEqual(
          expect.arrayContaining([expect.objectContaining({ id: record.id, url: expectedUrl })]),
        );
      } finally {
        await metadata.withConfigTransaction((tx) => tx.set(SystemMetadataKey.SystemConfig, priorConfig));
        clearConfigCache();
      }
    });
  });

  describe('single link lookup', () => {
    it('computes earliest and latest asset dates for an album link', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });
      const { album } = await env.newAlbum({ ownerId: user.id });

      const timestamps = ['2021-01-01T00:00:00.000Z', '2022-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z'];

      for (const timestamp of timestamps) {
        const asset = await seedAssetWithExif(env, user.id, {
          fileCreatedAt: timestamp,
          localDateTime: timestamp,
        });
        await env.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      }

      const record = await createAlbumShare(links, {
        userId: user.id,
        albumId: album.id,
        allowUpload: true,
      });

      await expect(service.get(caller, record.id)).resolves.toMatchObject({
        album: expect.objectContaining({
          startDate: '2020-01-01T00:00:00+00:00',
          endDate: '2022-01-01T00:00:00+00:00',
        }),
      });
    });
  });

  describe('upload-only link activity (FL-887)', () => {
    it('keeps the upload count when the owner stops the link', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });
      const { album } = await env.newAlbum({ ownerId: user.id });
      const record = await links.create({
        id: factory.uuid(),
        key: randomBytes(16),
        userId: user.id,
        albumId: album.id,
        type: SharedLinkType.Album,
        allowUpload: true,
        uploadOnly: true,
        uploadLimit: 200,
      });
      for (let index = 0; index < 3; index++) {
        const { asset } = await env.newAsset({ ownerId: user.id });
        await env.newAlbumAsset({ albumId: album.id, assetId: asset.id });
        await links.recordUpload(record.id, asset.id, 'Visitor');
      }

      await expect(service.get(caller, record.id)).resolves.toMatchObject({ uploadCount: 3, uploadLimit: 200 });
      const stopped = await service.update(caller, record.id, { expiresAt: new Date() });
      expect(stopped).toMatchObject({ uploadCount: 3, uploadLimit: 200 });
    });
  });

  describe('individual asset links', () => {
    it('exposes attached assets through getMine for an individual share', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();

      const timestamps = ['2020-01-01T00:00:00.000Z', '2020-01-02T00:00:00.000Z', '2020-01-03T00:00:00.000Z'];
      const seededAssets = await Promise.all(
        timestamps.map((fileCreatedAt) => seedAssetWithExif(env, user.id, { fileCreatedAt })),
      );

      const record = await createIndividualShare(links, {
        userId: user.id,
        assetIds: seededAssets.map((item) => item.id),
      });

      await expect(service.getMine({ user, sharedLink: record }, [])).resolves.toMatchObject({
        assets: seededAssets.map((item) => expect.objectContaining({ id: item.id })),
      });
    });

    it('detaches an asset from an individual share via removeAssets', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });
      const asset = await seedAssetWithExif(env, user.id);

      const record = await createIndividualShare(links, {
        userId: user.id,
        assetIds: [asset.id],
      });

      await expect(service.getMine({ user, sharedLink: record }, [])).resolves.toMatchObject({
        assets: [expect.objectContaining({ id: asset.id })],
      });

      await service.removeAssets(caller, record.id, { assetIds: [asset.id] });

      await expect(service.getMine({ user, sharedLink: record }, [])).resolves.toHaveProperty('assets', []);
    });
  });

  describe('listing shared links (getAll)', () => {
    it('retains every link when multiple links share an identical createdAt timestamp', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });
      const sharedTimestamp = '2024-01-01T00:00:00.000Z';

      const first = await createIndividualShare(links, { userId: user.id, createdAt: sharedTimestamp });
      const second = await createIndividualShare(links, { userId: user.id, createdAt: sharedTimestamp });

      const listed = await service.getAll(caller, {});
      expect(listed).toHaveLength(2);
      const returnedIds = listed.map((entry) => entry.id);
      expect(returnedIds).toContain(first.id);
      expect(returnedIds).toContain(second.id);
    });

    it('orders listed links by createdAt descending', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });

      const oldest = await createIndividualShare(links, { userId: user.id, createdAt: '2021-01-01T00:00:00.000Z' });
      const newest = await createIndividualShare(links, { userId: user.id, createdAt: '2023-01-01T00:00:00.000Z' });
      const middle = await createIndividualShare(links, { userId: user.id, createdAt: '2022-01-01T00:00:00.000Z' });

      const listed = await service.getAll(caller, {});
      expect(listed).toHaveLength(3);
      expect(listed.map((entry) => entry.id)).toEqual([newest.id, middle.id, oldest.id]);
    });

    it('scopes listed links strictly to the authenticated owner', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user: firstUser } = await env.newUser();
      const { user: secondUser } = await env.newUser();
      const firstCaller = factory.auth({ user: firstUser });
      const secondCaller = factory.auth({ user: secondUser });

      const firstUserLink = await createIndividualShare(links, { userId: firstUser.id });
      await createIndividualShare(links, { userId: secondUser.id });

      const firstList = await service.getAll(firstCaller, {});
      expect(firstList).toHaveLength(1);
      expect(firstList[0].id).toBe(firstUserLink.id);

      const secondList = await service.getAll(secondCaller, {});
      expect(secondList).toHaveLength(1);
      expect(secondList[0].id).not.toBe(firstUserLink.id);
    });

    it('filters results by albumId when requested', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });

      const { album: primaryAlbum } = await env.newAlbum({ ownerId: user.id });
      const { album: otherAlbum } = await env.newAlbum({ ownerId: user.id });

      const primaryLink = await createAlbumShare(links, { userId: user.id, albumId: primaryAlbum.id });
      await createAlbumShare(links, { userId: user.id, albumId: otherAlbum.id });

      const filtered = await service.getAll(caller, { albumId: primaryAlbum.id });
      expect(filtered).toHaveLength(1);
      expect(filtered[0].id).toBe(primaryLink.id);
    });

    it('populates album metadata on album shared links', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });
      const { album } = await env.newAlbum({ ownerId: user.id });

      await createAlbumShare(links, { userId: user.id, albumId: album.id });

      const listed = await service.getAll(caller, {});
      expect(listed).toHaveLength(1);
      expect(listed[0].album).toBeDefined();
      expect(listed[0].album!.id).toBe(album.id);
    });

    it('returns multiple album links without triggering SQL JSON grouping errors', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });

      const { album: firstAlbum } = await env.newAlbum({ ownerId: user.id });
      const { album: secondAlbum } = await env.newAlbum({ ownerId: user.id });

      const firstLink = await createAlbumShare(links, { userId: user.id, albumId: firstAlbum.id });
      const secondLink = await createAlbumShare(links, { userId: user.id, albumId: secondAlbum.id });

      const listed = await service.getAll(caller, {});
      expect(listed).toHaveLength(2);
      const returnedIds = listed.map((entry) => entry.id);
      expect(returnedIds).toContain(firstLink.id);
      expect(returnedIds).toContain(secondLink.id);
      expect(listed[0].album).toBeDefined();
      expect(listed[1].album).toBeDefined();
    });

    it('returns album links and individual links together in one listing', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });

      const { album } = await env.newAlbum({ ownerId: user.id });
      const { asset } = await env.newAsset({ ownerId: user.id });

      const firstAlbumShare = await createAlbumShare(links, { userId: user.id, albumId: album.id });
      const secondAlbumShare = await createAlbumShare(links, { userId: user.id, albumId: album.id });
      const singleAssetShare = await createIndividualShare(links, { userId: user.id, assetIds: [asset.id] });

      const listed = await service.getAll(caller, {});
      expect(listed).toHaveLength(3);
      const returnedIds = listed.map((entry) => entry.id);
      expect(returnedIds).toContain(firstAlbumShare.id);
      expect(returnedIds).toContain(secondAlbumShare.id);
      expect(returnedIds).toContain(singleAssetShare.id);
    });

    it('reports total assetCount and the four oldest assets for an individual link', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });

      const years = [2021, 2026, 2023, 2022, 2025, 2024];
      const createdAssets = await Promise.all(
        years.map((year) => env.newAsset({ ownerId: user.id, fileCreatedAt: `${year}-01-01T00:00:00.000Z` })),
      );
      const chronological = createdAssets
        .map(({ asset }) => asset)
        .toSorted((left, right) => (left.fileCreatedAt! < right.fileCreatedAt! ? -1 : 1));
      const expectedFirstFour = chronological.slice(0, 4).map(({ id }) => id);

      await createIndividualShare(links, {
        userId: user.id,
        assetIds: createdAssets.map(({ asset }) => asset.id),
      });

      const listed = await service.getAll(caller, {});
      expect(listed).toHaveLength(1);
      expect(listed[0].assetCount).toBe(6);
      expect(listed[0].assets.map(({ id }) => id)).toEqual(expectedFirstFour);
      expect(listed[0].coverAssetIds).toEqual(expectedFirstFour);
    });

    it('excludes Locked and trashed assets from album link counts and cover selection across CRUD responses', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });

      const createDatedAsset = (year: number, options: { visibility?: AssetVisibility } = {}) =>
        env.newAsset({ ownerId: user.id, fileCreatedAt: `${year}-01-01T00:00:00.000Z`, ...options });

      const [selectedCover, year2021, year2022, year2023, newestVisible] = await Promise.all(
        [2020, 2021, 2022, 2023, 2024].map((year) => createDatedAsset(year)),
      );
      const { asset: lockedAsset } = await createDatedAsset(2025, { visibility: AssetVisibility.Locked });
      const { asset: trashedAsset } = await createDatedAsset(2026);
      await env.softDeleteAsset(trashedAsset.id);

      const visibleIds = [selectedCover, year2021, year2022, year2023, newestVisible].map(({ asset }) => asset.id);
      await Promise.all(visibleIds.map((assetId) => env.newExif({ assetId, make: 'Canon' })));

      const { album } = await env.newAlbum({ ownerId: user.id, albumThumbnailAssetId: selectedCover.asset.id }, [
        ...visibleIds,
        lockedAsset.id,
        trashedAsset.id,
      ]);

      const record = await createAlbumShare(links, { userId: user.id, albumId: album.id });

      // Chosen thumbnail leads the cover list, followed by the newest visible members
      const expectedCoverIds = [selectedCover.asset.id, newestVisible.asset.id, year2023.asset.id, year2022.asset.id];

      const [fromList] = await service.getAll(caller, {});
      expect(fromList).toMatchObject({ assetCount: 5, coverAssetIds: expectedCoverIds, assets: [] });
      expect(fromList.album?.assetCount).toBe(5);

      await expect(service.get(caller, record.id)).resolves.toMatchObject({
        assetCount: 5,
        coverAssetIds: expectedCoverIds,
      });

      const expectedSummary = {
        assetCount: 5,
        coverAssetIds: expectedCoverIds,
        album: { id: album.id, assetCount: 5 },
      };
      await expect(service.update(caller, record.id, { description: 'Renamed' })).resolves.toMatchObject(
        expectedSummary,
      );
      await expect(service.create(caller, { type: SharedLinkType.Album, albumId: album.id })).resolves.toMatchObject(
        expectedSummary,
      );
    });

    it('omits soft-deleted assets from individual link previews', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });

      const { asset: deletedItem } = await env.newAsset({
        ownerId: user.id,
        fileCreatedAt: '2020-01-01T00:00:00.000Z',
      });
      await env.softDeleteAsset(deletedItem.id);

      const { asset: activeItem } = await env.newAsset({
        ownerId: user.id,
        fileCreatedAt: '2021-01-01T00:00:00.000Z',
      });

      await createIndividualShare(links, {
        userId: user.id,
        assetIds: [deletedItem.id, activeItem.id],
      });

      const listed = await service.getAll(caller, {});
      expect(listed).toHaveLength(1);
      expect(listed[0].assets).toHaveLength(1);
      expect(listed[0].assets[0].id).toBe(activeItem.id);
    });

    it('omits an album shared link when its album has been soft-deleted', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });
      const { album } = await env.newAlbum({ ownerId: user.id });

      await createAlbumShare(links, { userId: user.id, albumId: album.id });
      await env.softDeleteAlbum(album.id);

      const listed = await service.getAll(caller, {});
      expect(listed).toHaveLength(0);
    });
  });

  describe('Locked media filtering (FL-32)', () => {
    it('excludes Locked album assets from repository lookups and shared-link access checks', async () => {
      const { service, env, links, access } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });

      const visibleAsset = await seedAssetWithExif(env, user.id);
      const lockedAsset = await seedAssetWithExif(env, user.id, { visibility: AssetVisibility.Locked });
      const { album } = await env.newAlbum({ ownerId: user.id }, [visibleAsset.id, lockedAsset.id]);

      const record = await createAlbumShare(links, {
        userId: user.id,
        albumId: album.id,
        allowUpload: true,
      });

      await expect(service.get(caller, record.id)).resolves.toMatchObject({ album: { id: album.id } });

      const hydrated = await links.get(user.id, record.id);
      expect(hydrated?.album?.assets.map(({ id }) => id)).toEqual([visibleAsset.id]);

      await expect(
        access.asset.checkSharedLinkAccess(record.id, new Set([visibleAsset.id, lockedAsset.id])),
      ).resolves.toEqual(new Set([visibleAsset.id]));
    });

    it('hides an individually linked asset once an asset_lock entry is recorded', async () => {
      const { service, env, links, access } = createSharedLinkHarness();
      const { user } = await env.newUser();
      const caller = factory.auth({ user });
      const asset = await seedAssetWithExif(env, user.id);

      const record = await createIndividualShare(links, {
        userId: user.id,
        allowUpload: true,
        assetIds: [asset.id],
      });

      await expect(service.get(caller, record.id)).resolves.toMatchObject({
        assets: [expect.objectContaining({ id: asset.id })],
      });

      await env.database
        .insertInto('asset_lock')
        .values({ assetId: asset.id, reason: AssetLockReason.Marked, lockedBy: null })
        .execute();

      await expect(service.get(caller, record.id)).resolves.toHaveProperty('assets', []);
      await expect(access.asset.checkSharedLinkAccess(record.id, new Set([asset.id]))).resolves.toEqual(new Set());
    });

    it('excludes a partner asset that became Locked when updating an individual link', async () => {
      const { service, env, links } = createSharedLinkHarness();
      const { user: owner } = await env.newUser();
      const { user: partner } = await env.newUser();
      await env.newPartner({ sharedById: partner.id, sharedWithId: owner.id });

      const elevatedCaller = factory.auth({ user: owner, session: { hasElevatedPermission: true } });
      const ownerAsset = await seedAssetWithExif(env, owner.id);
      const partnerAsset = await seedAssetWithExif(env, partner.id);

      const record = await createIndividualShare(links, {
        userId: owner.id,
        assetIds: [ownerAsset.id, partnerAsset.id],
      });

      await env.database
        .insertInto('asset_lock')
        .values({ assetId: partnerAsset.id, reason: AssetLockReason.Marked, lockedBy: null })
        .execute();

      const edited = await service.update(elevatedCaller, record.id, { description: 'Lake day' });
      expect(edited?.assets.map(({ id }) => id)).toEqual([ownerAsset.id]);
    });
  });
});

// FL-56: shared link download and upload rules enforced through database-backed access checks
describe('shared link permission enforcement (FL-56)', () => {
  const buildScopedLinkContext = async (
    flags: { allowDownload: boolean; allowUpload: boolean },
    membership: 'album' | 'none' = 'album',
  ) => {
    const { env, links, access } = createSharedLinkHarness();
    const { user } = await env.newUser();
    const { album: targetAlbum } = await env.newAlbum({ ownerId: user.id });
    const { album: unrelatedAlbum } = await env.newAlbum({ ownerId: user.id });
    const { asset: linkedAsset } = await env.newAsset({ ownerId: user.id });
    const { asset: unrelatedAsset } = await env.newAsset({ ownerId: user.id });

    if (membership === 'album') {
      await env.newAlbumAsset({ albumId: targetAlbum.id, assetId: linkedAsset.id });
    }
    await env.newAlbumAsset({ albumId: unrelatedAlbum.id, assetId: unrelatedAsset.id });

    const sharedLink = await createAlbumShare(links, {
      userId: user.id,
      albumId: targetAlbum.id,
      allowDownload: flags.allowDownload,
      allowUpload: flags.allowUpload,
    });
    const auth = { ...factory.auth({ user }), sharedLink } as unknown as AuthDto;

    return { access, auth, targetAlbum, unrelatedAlbum, linkedAsset, unrelatedAsset };
  };

  it('denies asset and album downloads while keeping view access when allowDownload is false', async () => {
    const { access, auth, targetAlbum, linkedAsset } = await buildScopedLinkContext({
      allowDownload: false,
      allowUpload: false,
    });

    await expect(
      checkAccess(access, { auth, permission: Permission.AssetDownload, ids: [linkedAsset.id] }),
    ).resolves.toEqual(new Set());
    await expect(
      checkAccess(access, { auth, permission: Permission.AlbumDownload, ids: [targetAlbum.id] }),
    ).resolves.toEqual(new Set());
    await expect(
      checkAccess(access, { auth, permission: Permission.AssetView, ids: [linkedAsset.id] }),
    ).resolves.toEqual(new Set([linkedAsset.id]));
  });

  it('permits downloads strictly for shared targets when allowDownload is true', async () => {
    const { access, auth, targetAlbum, unrelatedAlbum, linkedAsset, unrelatedAsset } = await buildScopedLinkContext({
      allowDownload: true,
      allowUpload: false,
    });

    await expect(
      checkAccess(access, { auth, permission: Permission.AssetDownload, ids: [linkedAsset.id, unrelatedAsset.id] }),
    ).resolves.toEqual(new Set([linkedAsset.id]));
    await expect(
      checkAccess(access, { auth, permission: Permission.AlbumDownload, ids: [targetAlbum.id, unrelatedAlbum.id] }),
    ).resolves.toEqual(new Set([targetAlbum.id]));
  });

  it('blocks upload assertions and upload permissions when allowUpload is false', async () => {
    const { access, auth, targetAlbum } = await buildScopedLinkContext({
      allowDownload: true,
      allowUpload: false,
    });

    expect(() => requireUploadAccess(auth)).toThrow(UnauthorizedException);
    await expect(
      checkAccess(access, { auth, permission: Permission.AssetUpload, ids: [auth.user.id] }),
    ).resolves.toEqual(new Set());
    await expect(
      checkAccess(access, { auth, permission: Permission.AlbumAssetCreate, ids: [targetAlbum.id] }),
    ).resolves.toEqual(new Set());
  });

  it('restricts uploads to the linked album and denies reading outside assets when allowUpload is true', async () => {
    const { access, auth, targetAlbum, unrelatedAlbum, unrelatedAsset } = await buildScopedLinkContext({
      allowDownload: false,
      allowUpload: true,
    });

    expect(requireUploadAccess(auth)).toBe(auth);
    await expect(
      checkAccess(access, { auth, permission: Permission.AlbumAssetCreate, ids: [targetAlbum.id, unrelatedAlbum.id] }),
    ).resolves.toEqual(new Set([targetAlbum.id]));
    await expect(
      checkAccess(access, { auth, permission: Permission.AssetRead, ids: [unrelatedAsset.id] }),
    ).resolves.toEqual(new Set());
  });
});
