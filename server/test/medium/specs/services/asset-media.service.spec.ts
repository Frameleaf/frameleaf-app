import { Kysely } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { AssetMediaController } from 'src/controllers/asset-media.controller.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AssetMediaSize } from 'src/dtos/asset-media.dto.js';
import {
  AssetFileType,
  AssetLockReason,
  AssetType,
  AssetVisibility,
  CacheControl,
  Permission,
  SharedLinkType,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { ApiKeyRepository } from 'src/repositories/api-key.repository.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MetadataRepository } from 'src/repositories/metadata.repository.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetMediaService } from 'src/services/asset-media.service.js';
import { AssetRestorationService } from 'src/services/asset-restoration.service.js';
import { AuthService } from 'src/services/auth.service.js';
import { FileDownloadResponse } from 'src/utils/file.js';
import { MediumTestContext, mediumFactory, newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { controllerSetup, getKyselyDB } from 'test/utils.js';

let sharedDb: Kysely<DB>;

const createMediaHarness = (db?: Kysely<DB>) =>
  newMediumService(AssetMediaService, {
    database: db ?? sharedDb,
    real: [
      AccessRepository,
      AlbumRepository,
      ApiKeyRepository,
      AssetChecksumRepository,
      AssetRepository,
      ConfigRepository,
      PartnerOriginRepository,
      PersonRepository,
      PhysicalFileRepository,
      SessionRepository,
      SharedLinkRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [
      EventRepository,
      JobRepository,
      LoggingRepository,
      MetadataRepository,
      StorageRepository,
      WebsocketRepository,
    ],
  });

const createAuthHarness = (database: Kysely<DB>) =>
  newMediumService(AuthService, {
    database,
    real: [
      ConfigRepository,
      CryptoRepository,
      SessionRepository,
      SharedLinkRepository,
      SystemMetadataRepository,
      UserRepository,
    ],
    mock: [LoggingRepository],
  });

const stubUploadMocks = (ctx: MediumTestContext, options: { checkFileExists?: boolean; queueAll?: boolean } = {}) => {
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  ctx.getMock(JobRepository).queue.mockResolvedValue();
  if (options.queueAll) {
    ctx.getMock(JobRepository).queueAll.mockResolvedValue();
  }
  if (options.checkFileExists) {
    ctx.getMock(StorageRepository).checkFileExists.mockResolvedValue(true);
  } else {
    ctx.getMock(StorageRepository).utimes.mockResolvedValue();
  }
};

const makeUploadDto = (
  extra: Partial<{
    assetData: Buffer;
    fileCreatedAt: Date;
    fileModifiedAt: Date;
    metadata: [];
    visibility: AssetVisibility;
  }> = {},
) => ({
  fileModifiedAt: new Date(),
  fileCreatedAt: new Date(),
  assetData: Buffer.from('sample payload'),
  ...extra,
});

const seedThumbnailVariants = async (
  ctx: MediumTestContext,
  fileType: AssetFileType,
  variantName: string,
  includeEdited: boolean,
) => {
  const { user } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: user.id });

  await ctx.newAssetFile({
    assetId: asset.id,
    type: fileType,
    path: `/original/${variantName}.jpg`,
    isEdited: false,
  });

  if (includeEdited) {
    await ctx.newAssetFile({
      assetId: asset.id,
      type: fileType,
      path: `/edited/${variantName}.jpg`,
      isEdited: true,
    });
  }

  return {
    asset,
    auth: factory.auth({ user: { id: user.id } }),
  };
};

beforeAll(async () => {
  sharedDb = await getKyselyDB();
});

describe(AssetMediaService.name, () => {
  describe('uploadAsset', () => {
    it('creates an asset and emits AssetCreate with the uploaded file size', async () => {
      const { sut, ctx } = createMediaHarness();
      stubUploadMocks(ctx);

      const expectedBytes = 12_345;
      const { user } = await ctx.newUser();
      const { asset: existing } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: existing.id, fileSizeInByte: expectedBytes });

      const auth = factory.auth({ user: { id: user.id } });
      const uploadResult = await sut.uploadAsset(
        auth,
        makeUploadDto(),
        mediumFactory.uploadFile({ size: expectedBytes }),
      );

      expect(uploadResult).toEqual({
        id: expect.any(String),
        status: AssetMediaStatus.CREATED,
      });
      expect(ctx.getMock(EventRepository).emit).toHaveBeenCalledWith('AssetCreate', {
        asset: expect.objectContaining({}),
        file: expect.objectContaining({ size: expectedBytes }),
      });
    });

    it('accepts uploads with an empty metadata array', async () => {
      const { sut, ctx } = createMediaHarness();
      stubUploadMocks(ctx);

      const { user } = await ctx.newUser();
      const { asset: existing } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: existing.id, fileSizeInByte: 12_345 });

      const auth = factory.auth({ user: { id: user.id } });
      await expect(sut.uploadAsset(auth, makeUploadDto({ metadata: [] }), mediumFactory.uploadFile())).resolves.toEqual(
        {
          id: expect.any(String),
          status: AssetMediaStatus.CREATED,
        },
      );
    });

    it('attaches visitor uploads to an individual shared link without cross-pairing live photos (FL-1846)', async () => {
      const { sut, ctx } = createMediaHarness();
      stubUploadMocks(ctx);

      const sharedLinks = ctx.get(SharedLinkRepository);
      const { user: owner } = await ctx.newUser();

      const link = await sharedLinks.create({
        key: randomBytes(50),
        type: SharedLinkType.Individual,
        description: 'Individual upload link',
        userId: owner.id,
        allowDownload: true,
        allowUpload: true,
      });

      const visitorAuth = factory.auth({ user: { id: owner.id }, sharedLink: link });
      const created = await sut.uploadAsset(visitorAuth, makeUploadDto(), mediumFactory.uploadFile());
      expect(created).toEqual({ id: expect.any(String), status: AssetMediaStatus.CREATED });

      const refreshedLink = await sharedLinks.get(owner.id, link.id);
      expect(refreshedLink?.assets).toHaveLength(1);
      expect(refreshedLink?.assets[0]).toMatchObject({ id: created.id });

      // Visitor-uploaded files stay isolated from owner-owned live photo CID matching.
      const { asset: ownerClip } = await ctx.newAsset({ ownerId: owner.id, type: AssetType.Video });
      const { asset: ownerStill } = await ctx.newAsset({ ownerId: owner.id });

      for (const assetId of [created.id, ownerClip.id, ownerStill.id]) {
        await ctx.database
          .insertInto('asset_exif')
          .values({ assetId, livePhotoCID: 'CID' })
          .onConflict((oc) => oc.column('assetId').doUpdateSet({ livePhotoCID: 'CID' }))
          .execute();
      }

      const assetRepo = ctx.get(AssetRepository);
      const findMatch = (otherAssetId: string, type: AssetType) =>
        assetRepo.findLivePhotoMatch({
          ownerId: owner.id,
          livePhotoCID: 'CID',
          otherAssetId,
          type,
        });

      await expect(findMatch(created.id, AssetType.Video)).resolves.toBeUndefined();
      await expect(findMatch(ownerStill.id, AssetType.Video)).resolves.toMatchObject({ id: ownerClip.id });
      await expect(findMatch(ownerClip.id, AssetType.Image)).resolves.toMatchObject({ id: ownerStill.id });

      await ctx.database.deleteFrom('asset').where('id', '=', ownerStill.id).execute();
      await expect(findMatch(ownerClip.id, AssetType.Image)).resolves.toBeUndefined();
    });

    it('keeps an individual shared link deduplicated when uploading an existing checksum', async () => {
      const { sut, ctx } = createMediaHarness();
      stubUploadMocks(ctx);

      const sharedLinks = ctx.get(SharedLinkRepository);
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, fileSizeInByte: 12_345 });

      const link = await sharedLinks.create({
        key: randomBytes(50),
        type: SharedLinkType.Individual,
        description: 'Duplicate upload link',
        userId: user.id,
        allowDownload: true,
        allowUpload: true,
        assetIds: [asset.id],
      });

      const auth = factory.auth({ user: { id: user.id }, sharedLink: link });
      const outcome = await sut.uploadAsset(
        auth,
        makeUploadDto(),
        mediumFactory.uploadFile({ checksum: asset.checksum }),
      );
      expect(outcome).toEqual({ id: expect.any(String), status: AssetMediaStatus.DUPLICATE });

      const refreshedLink = await sharedLinks.get(user.id, link.id);
      expect(refreshedLink?.assets).toHaveLength(1);
      expect(refreshedLink?.assets[0]).toMatchObject({ id: outcome.id });
    });

    it.each(['checksum header', 'bulk check', 'upload'] as const)(
      'keeps a received copy its owner also sent themselves out of copy removal (%s)',
      async (path) => {
        const { sut, ctx } = createMediaHarness();
        stubUploadMocks(ctx, { checkFileExists: true });
        const origins = ctx.get(PartnerOriginRepository);
        const { user: sharer } = await ctx.newUser();
        const { user: owner } = await ctx.newUser();
        const { album: space } = await ctx.newAlbum({ ownerId: sharer.id });

        const receive = async (channel: { partnerSharedById: string | null; sharedSpaceId?: string }) => {
          const { asset: motion } = await ctx.newAsset({
            ownerId: owner.id,
            type: AssetType.Video,
            visibility: AssetVisibility.Hidden,
          });
          const { asset: still } = await ctx.newAsset({ ownerId: owner.id, livePhotoVideoId: motion.id });
          for (const { id } of [still, motion]) {
            await origins.createOrigin('asset', {
              id,
              sourceId: randomUUID(),
              ownerId: owner.id,
              rootOwnerId: sharer.id,
              ...channel,
            });
          }
          return { still, motion };
        };
        const fromPartner = { partnerSharedById: sharer.id };
        const fromSpace = { partnerSharedById: null, sharedSpaceId: space.id };
        const partnerOwn = await receive(fromPartner);
        const partnerOnly = await receive(fromPartner);
        const spaceOwn = await receive(fromSpace);
        const spaceOnly = await receive(fromSpace);

        const auth = factory.auth({ user: { id: owner.id } });
        for (const { still } of [partnerOwn, spaceOwn]) {
          const checksum = still.checksum.toString('hex');
          if (path === 'checksum header') {
            await expect(sut.getUploadAssetIdByChecksum(auth, checksum)).resolves.toMatchObject({ id: still.id });
          } else if (path === 'bulk check') {
            const { results } = await sut.bulkUploadCheck(auth, { assets: [{ id: 'phone', checksum }] });
            expect(results).toEqual([expect.objectContaining({ assetId: still.id })]);
          } else {
            const file = mediumFactory.uploadFile({ checksum: still.checksum });
            await expect(sut.uploadAsset(auth, makeUploadDto(), file)).resolves.toMatchObject({ id: still.id });
          }
        }

        const ids = ({ still, motion }: typeof partnerOwn) => [still.id, motion.id].toSorted();
        await expect(origins.getPartnerCopyAssetBatch(owner.id, sharer.id, null, 10)).resolves.toEqual(
          ids(partnerOnly),
        );
        await expect(origins.countPartnerCopyAssetsTotal(owner.id, sharer.id)).resolves.toBe(2);
        await expect(origins.getPartnerCopySummary(owner.id, sharer.id)).resolves.toMatchObject({ assetCount: 1 });
        await expect(origins.getSpaceCopyAssetBatch(owner.id, space.id, null, 10)).resolves.toEqual(ids(spaceOnly));
        await expect(origins.countSpaceCopyAssetsTotal(owner.id, space.id)).resolves.toBe(2);
        await expect(origins.getSpaceCopySummary(owner.id, space.id)).resolves.toMatchObject({ assetCount: 1 });
      },
    );

    it('leaves a received copy removable when someone else sends it through a shared link', async () => {
      const { sut, ctx } = createMediaHarness();
      stubUploadMocks(ctx);
      const origins = ctx.get(PartnerOriginRepository);
      const { user: sharer } = await ctx.newUser();
      const { user: owner } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await origins.createOrigin('asset', {
        id: asset.id,
        sourceId: randomUUID(),
        ownerId: owner.id,
        rootOwnerId: sharer.id,
        partnerSharedById: sharer.id,
      });
      const link = await ctx.get(SharedLinkRepository).create({
        key: randomBytes(50),
        type: SharedLinkType.Individual,
        userId: owner.id,
        allowUpload: true,
      });

      await sut.uploadAsset(
        factory.auth({ user: { id: owner.id }, sharedLink: link }),
        makeUploadDto(),
        mediumFactory.uploadFile({ checksum: asset.checksum }),
      );

      await expect(origins.getPartnerCopyAssetBatch(owner.id, sharer.id, null, 10)).resolves.toEqual([asset.id]);
    });

    it('locks an existing still and its live photo clip when re-uploaded with Locked visibility (FL-1852)', async () => {
      const { sut, ctx } = createMediaHarness();
      stubUploadMocks(ctx, { checkFileExists: true, queueAll: true });

      const { user: owner } = await ctx.newUser();
      const { user: peer } = await ctx.newUser();

      const { asset: motionClip } = await ctx.newAsset({
        ownerId: owner.id,
        type: AssetType.Video,
        visibility: AssetVisibility.Hidden,
      });
      const { asset: stillPhoto } = await ctx.newAsset({
        ownerId: owner.id,
        livePhotoVideoId: motionClip.id,
      });
      const { asset: trashedPhoto } = await ctx.newAsset({
        ownerId: owner.id,
        deletedAt: new Date(),
      });
      const { asset: peerPhoto } = await ctx.newAsset({
        ownerId: peer.id,
        checksum: stillPhoto.checksum,
      });

      const auth = factory.auth({ user: { id: owner.id } });
      const trackedIds = [stillPhoto.id, motionClip.id, trashedPhoto.id, peerPhoto.id];

      const uploadByChecksum = (checksum: Buffer, visibility?: AssetVisibility) =>
        sut.uploadAsset(auth, makeUploadDto({ visibility }), mediumFactory.uploadFile({ checksum }));

      const fetchLocks = async () => {
        const rows = await ctx.database
          .selectFrom('asset_lock')
          .select(['assetId', 'reason', 'lockedBy'])
          .where('assetId', 'in', trackedIds)
          .execute();
        return rows.toSorted((left, right) => left.assetId.localeCompare(right.assetId));
      };

      await expect(uploadByChecksum(stillPhoto.checksum)).resolves.toMatchObject({
        status: AssetMediaStatus.DUPLICATE,
      });
      await uploadByChecksum(trashedPhoto.checksum, AssetVisibility.Locked);
      expect(await fetchLocks()).toEqual([]);

      await expect(uploadByChecksum(stillPhoto.checksum, AssetVisibility.Locked)).resolves.toEqual({
        id: stillPhoto.id,
        status: AssetMediaStatus.DUPLICATE,
      });

      const expectedLocks = [stillPhoto.id, motionClip.id]
        .toSorted((left, right) => left.localeCompare(right))
        .map((assetId) => ({ assetId, reason: AssetLockReason.Marked, lockedBy: owner.id }));

      expect(await fetchLocks()).toEqual(expectedLocks);
      expect(ctx.getMock(EventRepository).emit).toHaveBeenCalledWith('AssetLocked', {
        assetIds: expect.arrayContaining([stillPhoto.id, motionClip.id]),
      });
    });

    it('adds a newly uploaded asset to an album shared link and emits AlbumUpdate', async () => {
      const { sut, ctx } = createMediaHarness();
      stubUploadMocks(ctx);

      const sharedLinks = ctx.get(SharedLinkRepository);
      const { user } = await ctx.newUser();
      const { album } = await ctx.newAlbum({ ownerId: user.id });

      const link = await sharedLinks.create({
        key: randomBytes(50),
        type: SharedLinkType.Album,
        albumId: album.id,
        description: 'Album upload link',
        userId: user.id,
        allowDownload: true,
        allowUpload: true,
      });

      const auth = factory.auth({ user: { id: user.id }, sharedLink: link });
      const uploaded = await sut.uploadAsset(auth, makeUploadDto(), mediumFactory.uploadFile());
      expect(uploaded).toEqual({ id: expect.any(String), status: AssetMediaStatus.CREATED });

      const albumMemberIds = [...(await ctx.get(AlbumRepository).getAssetIds(album.id, [uploaded.id]))];
      expect(albumMemberIds).toEqual([uploaded.id]);
      expect(ctx.getMock(EventRepository).emit).toHaveBeenCalledWith('AlbumUpdate', {
        id: album.id,
        userIds: [user.id],
        recipientIds: [user.id],
      });
    });

    it('retains single membership when a duplicate checksum is uploaded to an album shared link', async () => {
      const { sut, ctx } = createMediaHarness();
      stubUploadMocks(ctx);

      const sharedLinks = ctx.get(SharedLinkRepository);
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { album } = await ctx.newAlbum({ ownerId: user.id }, [asset.id]);

      const link = await sharedLinks.create({
        key: randomBytes(50),
        type: SharedLinkType.Album,
        albumId: album.id,
        description: 'Album duplicate upload link',
        userId: user.id,
        allowDownload: true,
        allowUpload: true,
      });

      const auth = factory.auth({ user: { id: user.id }, sharedLink: link });
      const outcome = await sut.uploadAsset(
        auth,
        makeUploadDto(),
        mediumFactory.uploadFile({ checksum: asset.checksum }),
      );
      expect(outcome).toEqual({ id: expect.any(String), status: AssetMediaStatus.DUPLICATE });

      const albumMemberIds = [...(await ctx.get(AlbumRepository).getAssetIds(album.id, [outcome.id]))];
      expect(albumMemberIds).toEqual([outcome.id]);
    });
  });

  describe('viewThumbnail', () => {
    it.each([AssetMediaSize.PREVIEW, AssetMediaSize.FULLSIZE])(
      'enforces ownership, locks, and credential revocation for HDR and SDR %s delivery',
      async (requestedSize) => {
        const workDir = await mkdtemp(join(tmpdir(), 'frameleaf-hdr-http-'));
        let httpApp: Awaited<ReturnType<typeof controllerSetup>> | undefined;

        try {
          const { sut, ctx } = createMediaHarness();
          const { user: owner } = await ctx.newUser();
          const { user: adminOutsider } = await ctx.newUser({ isAdmin: true });
          const { asset } = await ctx.newAsset({
            ownerId: owner.id,
            originalFileName: 'private-camera-name.HEIC',
          });

          await ctx.newExif({
            assetId: asset.id,
            imageEncoding: { dynamicRange: 'hdr', gainMap: 'iso-21496', reconstructionAvailable: true },
          });

          const sdrFileType = requestedSize === AssetMediaSize.PREVIEW ? AssetFileType.Preview : AssetFileType.FullSize;
          const hdrFileType =
            requestedSize === AssetMediaSize.PREVIEW ? AssetFileType.HdrPreview : AssetFileType.HdrFullSize;

          for (const variantType of [sdrFileType, hdrFileType]) {
            const filePath = join(workDir, `${variantType}.jpg`);
            await writeFile(filePath, Buffer.from(`derivative-${variantType}`));
            await ctx.newAssetFile({
              assetId: asset.id,
              type: variantType,
              path: filePath,
              renditionIdentity: 'a'.repeat(64),
            });
          }

          const cryptoRepo = ctx.get(CryptoRepository);
          const ownerToken = randomBytes(32).toString('hex');
          const { session: ownerSession } = await ctx.newSession({
            userId: owner.id,
            token: cryptoRepo.hashSha256(ownerToken),
            updatedAt: new Date(),
          });

          const outsiderToken = randomBytes(32).toString('hex');
          await ctx.newSession({
            userId: adminOutsider.id,
            token: cryptoRepo.hashSha256(outsiderToken),
            updatedAt: new Date(),
          });

          const { sut: authService } = createAuthHarness(ctx.database);
          ctx
            .getMock(MetadataRepository)
            .acquireLocationFreeOriginal.mockImplementation((path) => Promise.resolve({ path, release: vi.fn() }));

          const sharedLinks = ctx.get(SharedLinkRepository);
          const shareSecret = randomBytes(50);
          const link = await sharedLinks.create({
            key: shareSecret,
            type: SharedLinkType.Individual,
            userId: owner.id,
            assetIds: [asset.id],
            allowDownload: false,
            allowUpload: false,
            showExif: false,
          });

          const routeMeta = {
            adminRoute: false,
            sharedLinkRoute: true,
            permission: Permission.AssetView,
            uri: '/assets/:id/thumbnail',
          };
          const ownerHeaders = { authorization: `Bearer ${ownerToken}` };
          const shareHeaders = { 'x-frameleaf-share-key': shareSecret.toString('hex') };
          const outsiderHeaders = { authorization: `Bearer ${outsiderToken}` };

          const ownerAuthReq = { headers: ownerHeaders, queryParams: {}, metadata: routeMeta };
          const shareAuthReq = { headers: shareHeaders, queryParams: {}, metadata: routeMeta };

          const ownerAuth = await authService.authenticate(ownerAuthReq);
          const shareAuth = await authService.authenticate(shareAuthReq);
          const elevatedOutsiderAuth = factory.auth({
            user: { id: adminOutsider.id, isAdmin: true },
            session: { hasElevatedPermission: true },
          });
          const elevatedOwnerAuth = factory.auth({
            user: { id: owner.id },
            session: { hasElevatedPermission: true },
          });

          httpApp = await controllerSetup(AssetMediaController, [
            { provide: LoggingRepository, useValue: ctx.getMock(LoggingRepository) },
            { provide: AssetMediaService, useValue: sut },
            { provide: AuthService, useValue: authService },
            {
              provide: AssetRestorationService,
              useValue: { getPlaybackChoice: vi.fn().mockResolvedValue({ file: null, revalidate: false }) },
            },
          ]);

          const server = httpApp.getHttpServer();
          const baseUrl = `/assets/${asset.id}/thumbnail?size=${requestedSize}`;

          for (const dynamicRange of ['hdr', 'auto', 'sdr'] as const) {
            const queryDto = { size: requestedSize, dynamicRange, edited: true };
            const expectedType = dynamicRange === 'sdr' ? sdrFileType : hdrFileType;
            const expectedPath = join(workDir, `${expectedType}.jpg`);

            for (const callerAuth of [ownerAuth, shareAuth]) {
              const serviceResponse = await sut.viewThumbnail(callerAuth, asset.id, { ...queryDto });
              expect(serviceResponse).toBeInstanceOf(FileDownloadResponse);
              expect(serviceResponse).toMatchObject({ path: expectedPath, contentType: 'image/jpeg' });
              if (dynamicRange !== 'sdr') {
                expect(serviceResponse).toMatchObject({ cacheControl: CacheControl.PrivateWithoutCache });
              }
              if (callerAuth.sharedLink) {
                expect((serviceResponse as FileDownloadResponse).fileName).toBe(`${asset.id}_${expectedType}.jpg`);
              }
            }

            for (const headers of [ownerHeaders, shareHeaders]) {
              const httpRes = await request(server).get(`${baseUrl}&dynamicRange=${dynamicRange}`).set(headers);
              expect(httpRes.status).toBe(200);
              expect(httpRes.body).toEqual(Buffer.from(`derivative-${expectedType}`));
              expect(httpRes.headers['content-type']).toMatch(/^image\/jpeg/);
              if (dynamicRange !== 'sdr') {
                expect(httpRes.headers['cache-control']).toBe('private, no-cache, no-transform');
              }
              if (headers === shareHeaders) {
                expect(httpRes.headers['content-disposition']).not.toContain('private-camera-name');
              }
            }

            const outsiderHttpRes = await request(server)
              .get(`${baseUrl}&dynamicRange=${dynamicRange}`)
              .set(outsiderHeaders);
            expect(outsiderHttpRes.status).toBe(400);
            await expect(sut.viewThumbnail(elevatedOutsiderAuth, asset.id, { ...queryDto })).rejects.toThrow('access');

            await ctx.database
              .insertInto('asset_lock')
              .values({
                assetId: asset.id,
                reason: AssetLockReason.Marked,
                lockedBy: owner.id,
                previousVisibility: null,
              })
              .execute();

            for (const headers of [ownerHeaders, shareHeaders]) {
              const lockedHttpRes = await request(server).get(`${baseUrl}&dynamicRange=${dynamicRange}`).set(headers);
              expect(lockedHttpRes.status).toBe(400);
            }
            await expect(sut.viewThumbnail(ownerAuth, asset.id, { ...queryDto })).rejects.toThrow('access');
            await expect(sut.viewThumbnail(shareAuth, asset.id, { ...queryDto })).rejects.toThrow('access');
            await expect(sut.viewThumbnail(elevatedOwnerAuth, asset.id, { ...queryDto })).resolves.toBeInstanceOf(
              FileDownloadResponse,
            );

            await ctx.database.deleteFrom('asset_lock').where('assetId', '=', asset.id).execute();
          }

          // Shared links without download permission return the same 404 envelope as absent originals.
          const deniedOriginalRes = await request(server).get(`/assets/${asset.id}/original`).set(shareHeaders);
          const absentOriginalRes = await request(server).get(`/assets/${randomUUID()}/original`).set(shareHeaders);
          expect(deniedOriginalRes.status).toBe(404);
          expect(absentOriginalRes.status).toBe(404);
          expect(deniedOriginalRes.body).toEqual(absentOriginalRes.body);
          expect(deniedOriginalRes.body.message).toBe('Not Found');
          await expect(sut.downloadOriginal(shareAuth, asset.id, {})).rejects.toThrow('access');

          // Revoking the shared link invalidates both HTTP authentication and cached auth entitlements.
          await sharedLinks.remove(link.id);
          const revokedShareRes = await request(server).get(`${baseUrl}&dynamicRange=hdr`).set(shareHeaders);
          expect(revokedShareRes.status).toBe(401);
          await expect(authService.authenticate(shareAuthReq)).rejects.toThrow('Invalid share key');
          await expect(
            sut.viewThumbnail(shareAuth, asset.id, { size: requestedSize, dynamicRange: 'hdr' }),
          ).rejects.toThrow('access');

          // Revoking the owner session rejects subsequent token authentication.
          await ctx.get(SessionRepository).delete(ownerSession.id);
          const revokedOwnerRes = await request(server).get(`${baseUrl}&dynamicRange=hdr`).set(ownerHeaders);
          expect(revokedOwnerRes.status).toBe(401);
          await expect(authService.authenticate(ownerAuthReq)).rejects.toThrow('Invalid user token');
        } finally {
          await httpApp?.close();
          await rm(workDir, { recursive: true, force: true });
          vi.unstubAllEnvs();
        }
      },
    );

    it('defaults to the unedited preview when both original and edited derivatives exist', async () => {
      const { sut, ctx } = createMediaHarness();
      const { asset, auth } = await seedThumbnailVariants(ctx, AssetFileType.Preview, 'preview', true);

      const response = await sut.viewThumbnail(auth, asset.id, { size: AssetMediaSize.PREVIEW });
      expect(response).toBeInstanceOf(FileDownloadResponse);
      expect((response as FileDownloadResponse).path).toBe('/original/preview.jpg');
    });

    it('serves the edited preview when edited is true and an edited derivative exists', async () => {
      const { sut, ctx } = createMediaHarness();
      const { asset, auth } = await seedThumbnailVariants(ctx, AssetFileType.Preview, 'preview', true);

      const response = await sut.viewThumbnail(auth, asset.id, { size: AssetMediaSize.PREVIEW, edited: true });
      expect(response).toBeInstanceOf(FileDownloadResponse);
      expect((response as FileDownloadResponse).path).toBe('/edited/preview.jpg');
    });

    it('serves the unedited preview when edited is explicitly false and both derivatives exist', async () => {
      const { sut, ctx } = createMediaHarness();
      const { asset, auth } = await seedThumbnailVariants(ctx, AssetFileType.Preview, 'preview', true);

      const response = await sut.viewThumbnail(auth, asset.id, { size: AssetMediaSize.PREVIEW, edited: false });
      expect(response).toBeInstanceOf(FileDownloadResponse);
      expect((response as FileDownloadResponse).path).toBe('/original/preview.jpg');
    });

    it('serves the unedited preview when only the original exists and edited is false', async () => {
      const { sut, ctx } = createMediaHarness();
      const { asset, auth } = await seedThumbnailVariants(ctx, AssetFileType.Preview, 'preview', false);

      const response = await sut.viewThumbnail(auth, asset.id, { size: AssetMediaSize.PREVIEW, edited: false });
      expect(response).toBeInstanceOf(FileDownloadResponse);
      expect((response as FileDownloadResponse).path).toBe('/original/preview.jpg');
    });

    it('falls back to the unedited preview when edited is true but no edited derivative exists', async () => {
      const { sut, ctx } = createMediaHarness();
      const { asset, auth } = await seedThumbnailVariants(ctx, AssetFileType.Preview, 'preview', false);

      const response = await sut.viewThumbnail(auth, asset.id, { size: AssetMediaSize.PREVIEW, edited: true });
      expect(response).toBeInstanceOf(FileDownloadResponse);
      expect((response as FileDownloadResponse).path).toBe('/original/preview.jpg');
    });

    it('selects between unedited and edited derivatives for thumbnail size', async () => {
      const { sut, ctx } = createMediaHarness();
      const { asset, auth } = await seedThumbnailVariants(ctx, AssetFileType.Thumbnail, 'thumbnail', true);

      const defaultResponse = await sut.viewThumbnail(auth, asset.id, { size: AssetMediaSize.THUMBNAIL });
      expect(defaultResponse).toBeInstanceOf(FileDownloadResponse);
      expect((defaultResponse as FileDownloadResponse).path).toBe('/original/thumbnail.jpg');

      const editedResponse = await sut.viewThumbnail(auth, asset.id, {
        size: AssetMediaSize.THUMBNAIL,
        edited: true,
      });
      expect(editedResponse).toBeInstanceOf(FileDownloadResponse);
      expect((editedResponse as FileDownloadResponse).path).toBe('/edited/thumbnail.jpg');
    });
  });

  // FL-34: administrator elevation never permits reading another account's media
  describe('cross-account administrator isolation', () => {
    it('denies originals, thumbnails, and video playback even with an elevated admin session', async () => {
      const { sut, ctx } = createMediaHarness();
      const { user: owner } = await ctx.newUser();
      const { user: admin } = await ctx.newUser({ isAdmin: true });
      const { asset } = await ctx.newAsset({ ownerId: owner.id, originalPath: '/owner/original.jpg' });
      await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: '/owner/preview.jpg' });

      const adminAuth = factory.auth({
        user: { id: admin.id, isAdmin: true },
        session: { hasElevatedPermission: true },
      });

      await expect(sut.downloadOriginal(adminAuth, asset.id, {})).rejects.toThrow('access');
      await expect(sut.viewThumbnail(adminAuth, asset.id, { size: AssetMediaSize.PREVIEW })).rejects.toThrow('access');
      await expect(sut.playbackVideo(adminAuth, asset.id)).rejects.toThrow('access');
    });
  });
});
