import { Kysely, sql } from 'kysely';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { defaults } from 'src/dtos/config.dto.js';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import {
  AlbumUserRole,
  AssetFileType,
  AssetMetadataKey,
  AssetPathType,
  AssetStatus,
  AssetVisibility,
  JobName,
  JobStatus,
  LibraryScope,
  PhysicalFileType,
  SharedLinkType,
  UserMetadataKey,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { MoveRepository } from 'src/repositories/move.repository.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PhysicalFileRepository } from 'src/repositories/physical-file.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetService } from 'src/services/asset.service.js';
import { StorageTemplateService } from 'src/services/storage-template.service.js';
import { dateProblem, hasDateToCheck } from 'src/utils/date-sanity.js';
import { newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getActiveForkKyselyDB, getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

const setup = (db?: Kysely<DB>) => {
  const { sut, ctx } = newMediumService(AssetService, {
    database: db || defaultDatabase,
    real: [
      SessionRepository,
      AssetRepository,
      DuplicateRepository,
      AssetEditRepository,
      AssetJobRepository,
      AlbumRepository,
      AccessRepository,
      PersonRepository,
      SharedLinkAssetRepository,
      StackRepository,
      UserRepository,
      MapRepository,
      MediaOperationRepository,
      // FL-412: deleting an item asks whether its original is shared before its unfinished moves are released.
      PhysicalFileRepository,
      // FL-353: reading an item asks the settings whether places are on, then the place pack.
      ConfigRepository,
      SearchRepository,
      SystemMetadataRepository,
      // FL-1986: a trash asked from Photos checks each item's scope again under the trash locks.
      TrashRepository,
    ],
    mock: [EventRepository, LoggingRepository, JobRepository, StorageRepository, OcrRepository, WebsocketRepository],
  });

  ctx.getMock(WebsocketRepository).clientSend.mockReturnValue();
  // FL-90: a move into the Locked folder announces AssetLocked so Studio previews stop.
  ctx.getMock(EventRepository).emit.mockResolvedValue();

  return { sut, ctx };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(AssetService.name, () => {
  describe('get', () => {
    it("shows the owner's tag names to viewers of a shared item, and withholds a Locked-rule match (FL-446)", async () => {
      // Album members see the owner's tags on an item shared with them (owner decision 2026-09-29). An
      // item matching the owner's Locked rules reaches partners only (owner decision 2026-10-17, FL-446),
      // so a member never reads it, and with it the tag the owner uses in the rule.
      const { sut, ctx } = setup();
      const { user: owner } = await ctx.newUser();
      const { user: member } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      const { tag: privateTag } = await ctx.newTag({ userId: owner.id, value: 'Medical' });
      const { tag: plainTag } = await ctx.newTag({ userId: owner.id, value: 'Holiday' });
      await ctx.newTagAsset({ tagIds: [privateTag.id, plainTag.id], assetIds: [asset.id] });
      const { album } = await ctx.newAlbum({ ownerId: owner.id }, [asset.id]);
      await ctx.newAlbumUser({ albumId: album.id, userId: member.id, role: AlbumUserRole.Viewer });

      const response = await sut.get(factory.auth({ user: member }), asset.id);
      expect(('tags' in response ? response.tags : [])?.map(({ value }) => value).toSorted()).toEqual([
        'Holiday',
        'Medical',
      ]);

      await ctx.database
        .insertInto('user_metadata')
        .values({
          userId: owner.id,
          key: UserMetadataKey.Preferences,
          value: { privacy: { suppression: { tagIds: [privateTag.id], scope: 'visible' } } },
        } as never)
        .execute();
      await expect(sut.get(factory.auth({ user: member }), asset.id)).rejects.toThrow(
        'Not found or no asset.read access',
      );
    });

    it('should not return an asset of another user', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await expect(sut.get(factory.auth({ user: otherUser }), asset.id)).rejects.toThrow(
        'Not found or no asset.read access',
      );
    });
  });

  describe('getStatistics', () => {
    it('should return stats as numbers, not strings', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, fileSizeInByte: 12_345 });
      const auth = factory.auth({ user: { id: user.id } });
      await expect(sut.getStatistics(auth, {})).resolves.toEqual({ images: 1, total: 1, videos: 0 });
    });
  });

  describe('copy', () => {
    it('should copy albums', async () => {
      const { sut, ctx } = setup();
      const albumRepo = ctx.get(AlbumRepository);

      const { user } = await ctx.newUser();
      const { asset: oldAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: newAsset } = await ctx.newAsset({ ownerId: user.id });

      const { album } = await ctx.newAlbum({ ownerId: user.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: oldAsset.id });

      const auth = factory.auth({ user: { id: user.id } });
      await sut.copy(auth, { sourceId: oldAsset.id, targetId: newAsset.id });

      await expect(albumRepo.getAssetIds(album.id, [oldAsset.id, newAsset.id])).resolves.toEqual(
        new Set([oldAsset.id, newAsset.id]),
      );
    });

    it('should copy shared links', async () => {
      const { sut, ctx } = setup();
      const sharedLinkRepo = ctx.get(SharedLinkRepository);

      const { user } = await ctx.newUser();
      const { asset: oldAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: newAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newExif({ assetId: oldAsset.id, description: 'foo' });
      await ctx.newExif({ assetId: newAsset.id, description: 'bar' });

      const { id: sharedLinkId } = await sharedLinkRepo.create({
        allowUpload: false,
        key: Buffer.from('123'),
        type: SharedLinkType.Individual,
        userId: user.id,
        assetIds: [oldAsset.id],
      });

      const auth = factory.auth({ user: { id: user.id } });

      await sut.copy(auth, { sourceId: oldAsset.id, targetId: newAsset.id });
      await expect(sharedLinkRepo.get(user.id, sharedLinkId)).resolves.toEqual(
        expect.objectContaining({
          assets: [expect.objectContaining({ id: oldAsset.id }), expect.objectContaining({ id: newAsset.id })],
        }),
      );
    });

    it('should merge stacks', async () => {
      const { sut, ctx } = setup();
      const stackRepo = ctx.get(StackRepository);

      const { user } = await ctx.newUser();
      const { asset: oldAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: asset1 } = await ctx.newAsset({ ownerId: user.id });

      const { asset: newAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: asset2 } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newExif({ assetId: oldAsset.id, description: 'foo' });
      await ctx.newExif({ assetId: asset1.id, description: 'bar' });
      await ctx.newExif({ assetId: newAsset.id, description: 'bar' });
      await ctx.newExif({ assetId: asset2.id, description: 'foo' });

      await ctx.newStack({ ownerId: user.id }, [oldAsset.id, asset1.id]);

      const {
        stack: { id: newStackId },
      } = await ctx.newStack({ ownerId: user.id }, [newAsset.id, asset2.id]);

      const auth = factory.auth({ user: { id: user.id } });
      await sut.copy(auth, { sourceId: oldAsset.id, targetId: newAsset.id });

      await expect(stackRepo.getById(oldAsset.id)).resolves.toEqual(undefined);

      const newStack = await stackRepo.getById(newStackId);
      expect(newStack).toEqual(
        expect.objectContaining({
          primaryAssetId: newAsset.id,
          assets: expect.arrayContaining([expect.objectContaining({ id: asset2.id })]),
        }),
      );
      expect(newStack!.assets.length).toEqual(4);
    });

    it('should copy stack', async () => {
      const { sut, ctx } = setup();
      const stackRepo = ctx.get(StackRepository);

      const { user } = await ctx.newUser();
      const { asset: oldAsset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: asset1 } = await ctx.newAsset({ ownerId: user.id });

      const { asset: newAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newExif({ assetId: oldAsset.id, description: 'foo' });
      await ctx.newExif({ assetId: asset1.id, description: 'bar' });
      await ctx.newExif({ assetId: newAsset.id, description: 'bar' });

      const {
        stack: { id: stackId },
      } = await ctx.newStack({ ownerId: user.id }, [oldAsset.id, asset1.id]);

      const auth = factory.auth({ user: { id: user.id } });
      await sut.copy(auth, { sourceId: oldAsset.id, targetId: newAsset.id });

      const stack = await stackRepo.getById(stackId);
      expect(stack).toEqual(
        expect.objectContaining({
          primaryAssetId: oldAsset.id,
          assets: expect.arrayContaining([expect.objectContaining({ id: newAsset.id })]),
        }),
      );
      expect(stack!.assets.length).toEqual(3);
    });

    it('should copy favorite status', async () => {
      const { sut, ctx } = setup();
      const assetRepo = ctx.get(AssetRepository);

      const { user } = await ctx.newUser();
      const { asset: oldAsset } = await ctx.newAsset({ ownerId: user.id, isFavorite: true });
      const { asset: newAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newExif({ assetId: oldAsset.id, description: 'foo' });
      await ctx.newExif({ assetId: newAsset.id, description: 'bar' });

      const auth = factory.auth({ user: { id: user.id } });
      await sut.copy(auth, { sourceId: oldAsset.id, targetId: newAsset.id });

      await expect(assetRepo.getById(newAsset.id)).resolves.toEqual(expect.objectContaining({ isFavorite: true }));
    });

    it('should copy sidecar file', async () => {
      const { sut, ctx } = setup();
      const storageRepo = ctx.getMock(StorageRepository);
      const jobRepo = ctx.getMock(JobRepository);

      storageRepo.copyFile.mockResolvedValue();
      jobRepo.queue.mockResolvedValue();

      const { user } = await ctx.newUser();

      const { asset: oldAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newAssetFile({
        assetId: oldAsset.id,
        path: '/path/to/my/sidecar.xmp',
        type: AssetFileType.Sidecar,
      });

      const { asset: newAsset } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newExif({ assetId: oldAsset.id, description: 'foo' });
      await ctx.newExif({ assetId: newAsset.id, description: 'bar' });

      const auth = factory.auth({ user: { id: user.id } });

      await sut.copy(auth, { sourceId: oldAsset.id, targetId: newAsset.id });

      expect(storageRepo.copyFile).toHaveBeenCalledWith('/path/to/my/sidecar.xmp', `${newAsset.originalPath}.xmp`);

      expect(jobRepo.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: newAsset.id },
      });
    });
  });

  describe('delete', () => {
    it('takes a Boards item out of Photos instead of trashing it when asked from Photos (FL-1986)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Both });
      const { album } = await ctx.newAlbum({ ownerId: user.id, libraryScope: LibraryScope.Design }, [asset.id]);

      await expect(
        sut.deleteAll(factory.auth({ user: { id: user.id } }), {
          ids: [asset.id],
          libraryScope: LibraryScope.Personal,
        }),
      ).resolves.toEqual({ keptInBoards: [asset.id] });

      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({
        deletedAt: null,
        libraryScope: LibraryScope.Design,
      });
      await expect(ctx.get(AlbumRepository).getAssetIds(album.id, [asset.id])).resolves.toEqual(new Set([asset.id]));

      // the same request sent again (a retry, a lost answer) must not trash the Boards item, and does not list
      // it: an Undo of that answer must not put a Boards-only item into Photos
      await expect(
        sut.deleteAll(factory.auth({ user: { id: user.id } }), {
          ids: [asset.id],
          libraryScope: LibraryScope.Personal,
        }),
      ).resolves.toEqual({ keptInBoards: [] });
      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ deletedAt: null });
    });

    it('keeps a Live Photo still and its video together when the still stays in Boards (FL-1986)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset: motion } = await ctx.newAsset({
        ownerId: user.id,
        libraryScope: LibraryScope.Both,
        visibility: AssetVisibility.Archive,
      });
      const { asset: still } = await ctx.newAsset({
        ownerId: user.id,
        libraryScope: LibraryScope.Both,
        livePhotoVideoId: motion.id,
      });

      await expect(
        sut.deleteAll(factory.auth({ user: { id: user.id } }), {
          ids: [still.id, motion.id],
          libraryScope: LibraryScope.Personal,
        }),
      ).resolves.toEqual({ keptInBoards: [still.id, motion.id] });
      for (const id of [still.id, motion.id]) {
        await expect(ctx.get(AssetRepository).getById(id)).resolves.toMatchObject({
          deletedAt: null,
          libraryScope: LibraryScope.Design,
        });
      }
    });

    it.each([AssetVisibility.Hidden, AssetVisibility.Archive])(
      'leaves a Live Photo video named on its own with its still, when the video is %s (FL-1986)',
      async (visibility) => {
        const { sut, ctx } = setup();
        ctx.getMock(JobRepository).queue.mockResolvedValue();
        const { user } = await ctx.newUser();
        const { asset: motion } = await ctx.newAsset({
          ownerId: user.id,
          libraryScope: LibraryScope.Both,
          visibility,
        });
        const { asset: still } = await ctx.newAsset({
          ownerId: user.id,
          libraryScope: LibraryScope.Both,
          livePhotoVideoId: motion.id,
        });

        await expect(
          sut.deleteAll(factory.auth({ user: { id: user.id } }), {
            ids: [motion.id],
            libraryScope: LibraryScope.Personal,
          }),
        ).resolves.toEqual({ keptInBoards: [] });
        for (const id of [still.id, motion.id]) {
          await expect(ctx.get(AssetRepository).getById(id)).resolves.toMatchObject({
            deletedAt: null,
            libraryScope: LibraryScope.Both,
          });
        }
      },
    );

    it('does not trash an item that joined Boards after the request read it (FL-1986)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset: joined } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Both });
      const { asset: photo } = await ctx.newAsset({ ownerId: user.id });

      // the trash step of a request from Photos, as it runs after the request sorted its items
      await sut.deleteAll(factory.auth({ user: { id: user.id } }), { ids: [joined.id, photo.id] }, true);
      await expect(ctx.get(AssetRepository).getById(joined.id)).resolves.toMatchObject({ deletedAt: null });
      await expect(ctx.get(AssetRepository).getById(photo.id)).resolves.toMatchObject({
        deletedAt: expect.any(Date),
      });
    });

    it('still trashes a Photos-only archived Live Photo video named on its own (FL-1986)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset: motion } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Archive });
      await ctx.newAsset({ ownerId: user.id, livePhotoVideoId: motion.id });

      await expect(
        sut.deleteAll(factory.auth({ user: { id: user.id } }), {
          ids: [motion.id],
          libraryScope: LibraryScope.Personal,
        }),
      ).resolves.toEqual({ keptInBoards: [] });
      await expect(ctx.get(AssetRepository).getById(motion.id)).resolves.toMatchObject({
        deletedAt: expect.any(Date),
      });
    });

    it('does not list a Live Photo video that another still keeps in Photos (FL-1986)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset: motion } = await ctx.newAsset({
        ownerId: user.id,
        libraryScope: LibraryScope.Both,
        visibility: AssetVisibility.Hidden,
      });
      const both = { ownerId: user.id, libraryScope: LibraryScope.Both, livePhotoVideoId: motion.id };
      const { asset: first } = await ctx.newAsset(both);
      const { asset: second } = await ctx.newAsset(both);

      await expect(
        sut.deleteAll(factory.auth({ user: { id: user.id } }), {
          ids: [first.id, motion.id],
          libraryScope: LibraryScope.Personal,
        }),
      ).resolves.toEqual({ keptInBoards: [first.id] });
      const assets = ctx.get(AssetRepository);
      await expect(assets.getById(motion.id)).resolves.toMatchObject({ libraryScope: LibraryScope.Both });
      await expect(assets.getById(second.id)).resolves.toMatchObject({ libraryScope: LibraryScope.Both });
    });

    it('takes an item that joined Boards mid-request out of Photos and says so (FL-1986)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, libraryScope: LibraryScope.Both });
      const assets = ctx.get(AssetRepository);
      // the request read the item while it was still only in Photos
      const [row] = await assets.getByIds([asset.id]);
      const read = vi
        .spyOn(assets, 'getByIds')
        .mockResolvedValueOnce([{ ...row, libraryScope: LibraryScope.Personal }]);

      await expect(
        sut.deleteAll(factory.auth({ user: { id: user.id } }), {
          ids: [asset.id],
          libraryScope: LibraryScope.Personal,
        }),
      ).resolves.toEqual({ keptInBoards: [asset.id] });
      read.mockRestore();
      await expect(assets.getById(asset.id)).resolves.toMatchObject({
        deletedAt: null,
        libraryScope: LibraryScope.Design,
      });
    });

    it('should delete asset', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      const thumbnailPath = '/path/to/thumbnail.jpg';
      const previewPath = '/path/to/preview.jpg';
      const sidecarPath = '/path/to/sidecar.xmp';
      await Promise.all([
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbnailPath }),
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: previewPath }),
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: sidecarPath }),
      ]);

      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: {
          files: [thumbnailPath, previewPath, sidecarPath, asset.originalPath],
          removedAssetId: asset.id,
          original: expect.objectContaining({ path: asset.originalPath, ownerId: user.id, assetId: asset.id }),
        },
      });
    });

    it('should delete a stacked primary asset (2 assets)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset: asset1 } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      const { asset: asset2 } = await ctx.newAsset({ ownerId: user.id });
      const { stack, result } = await ctx.newStack({ ownerId: user.id }, [asset1.id, asset2.id]);

      const stackRepo = ctx.get(StackRepository);

      expect(result).toMatchObject({ primaryAssetId: asset1.id });

      await sut.handleAssetDeletion({ id: asset1.id, deleteOnDisk: true });

      // stack is deleted as well
      await expect(stackRepo.getById(stack.id)).resolves.toBe(undefined);
    });

    it('should delete a stacked primary asset (3 assets)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset: asset1 } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
      const { asset: asset2 } = await ctx.newAsset({ ownerId: user.id });
      const { asset: asset3 } = await ctx.newAsset({ ownerId: user.id });
      const { stack, result } = await ctx.newStack({ ownerId: user.id }, [asset1.id, asset2.id, asset3.id]);

      expect(result).toMatchObject({ primaryAssetId: asset1.id });

      await sut.handleAssetDeletion({ id: asset1.id, deleteOnDisk: true });

      // The surviving primary is eligible; SQL does not promise an order between the two survivors.
      const remainingStack = await ctx.get(StackRepository).getById(stack.id);
      expect(remainingStack).toBeDefined();
      expect([asset2.id, asset3.id]).toContain(remainingStack!.primaryAssetId);
      await expect(
        ctx.database.selectFrom('asset').select('id').where('stackId', '=', stack.id).orderBy('id').execute(),
      ).resolves.toEqual([asset2.id, asset3.id].toSorted().map((id) => ({ id })));
    });

    it('should delete a stacked primary asset (3 trashed assets)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset: asset1 } = await ctx.newAsset({ ownerId: user.id });
      const { asset: asset2 } = await ctx.newAsset({ ownerId: user.id });
      const { asset: asset3 } = await ctx.newAsset({ ownerId: user.id });
      const { stack, result } = await ctx.newStack({ ownerId: user.id }, [asset1.id, asset2.id, asset3.id]);

      await ctx.get(AssetRepository).updateAll([asset1.id, asset2.id, asset3.id], {
        deletedAt: new Date(),
        status: AssetStatus.Deleted,
      });

      expect(result).toMatchObject({ primaryAssetId: asset1.id });

      await sut.handleAssetDeletion({ id: asset1.id, deleteOnDisk: true });

      // stack is deleted as well
      await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toBe(undefined);
    });

    it('should not delete offline assets', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id, isOffline: true, deletedAt: new Date() });
      const thumbnailPath = '/path/to/thumbnail.jpg';
      const previewPath = '/path/to/preview.jpg';
      await Promise.all([
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbnailPath }),
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Preview, path: previewPath }),
        ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Sidecar, path: `/path/to/sidecar.xmp` }),
      ]);

      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      expect(ctx.getMock(JobRepository).queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: [thumbnailPath, previewPath], removedAssetId: asset.id },
      });
    });

    it('skips an asset restored after its deletion was queued (FL-71)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(EventRepository).emit.mockResolvedValue();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true });

      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ id: asset.id });
      expect(ctx.getMock(JobRepository).queue).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: JobName.FileDelete }),
      );
    });

    describe('file cleanup that survives a failure (FL-169)', () => {
      let forkDatabase: Kysely<DB>;

      beforeAll(async () => {
        forkDatabase = await getActiveForkKyselyDB();
      });

      const fileDeletes = (ctx: ReturnType<typeof setup>['ctx']) =>
        ctx
          .getMock(JobRepository)
          .queue.mock.calls.flatMap(([job]) => (job.name === JobName.FileDelete ? [job.data.files] : []));

      it('keeps the asset when its file cleanup cannot be queued, and a retry deletes it', async () => {
        const { sut, ctx } = setup(forkDatabase);
        const queue = ctx.getMock(JobRepository).queue;
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const thumbnailPath = `/path/to/${asset.id}-thumbnail.jpg`;
        await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbnailPath });
        queue.mockRejectedValueOnce(new Error('queue database unavailable'));

        await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).rejects.toThrow(
          'queue database unavailable',
        );
        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ id: asset.id });

        queue.mockResolvedValue();
        await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toBeUndefined();
        expect(fileDeletes(ctx).at(-1)).toEqual([thumbnailPath, asset.originalPath]);
      });

      it('has committed the removal before the deletion is announced', async () => {
        const { sut, ctx } = setup(forkDatabase);
        ctx.getMock(JobRepository).queue.mockResolvedValue();
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const seenWhenAnnounced: unknown[] = [];
        ctx.getMock(EventRepository).emit.mockImplementation(async (...args) => {
          if (args[0] === 'AssetDelete') {
            // read on another connection: only a committed removal is visible here
            seenWhenAnnounced.push(
              await forkDatabase.selectFrom('asset').select('id').where('id', '=', asset.id).executeTakeFirst(),
            );
          }
        });

        await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

        expect(seenWhenAnnounced).toEqual([undefined]);
      });

      it('has queued the files when a step after the removal fails', async () => {
        const { sut, ctx } = setup(forkDatabase);
        const queue = ctx.getMock(JobRepository).queue;
        queue.mockResolvedValue();
        ctx.getMock(EventRepository).emit.mockRejectedValue(new Error('listener failed'));
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });

        await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toBeUndefined();
        expect(fileDeletes(ctx)).toEqual([[asset.originalPath]]);
      });

      it('holds its files until the removal commits, so a FileDelete that starts early still deletes them', async () => {
        const { sut, ctx } = setup(forkDatabase);
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const unlink = vi.fn(async () => {});
        let deletion: Promise<{ deleted: boolean; references: number }> | undefined;
        ctx.getMock(JobRepository).queue.mockImplementation(async (job) => {
          if (job.name !== JobName.FileDelete) {
            return;
          }
          // the FileDelete worker picks the job up before the removal's transaction has committed
          const state = { settled: false };
          deletion = new PhysicalFileRepository(forkDatabase)
            .deleteUnreferencedPath(asset.originalPath, unlink, { removedAssetId: job.data.removedAssetId })
            .finally(() => {
              state.settled = true;
            });
          for (let attempt = 0; attempt < 100 && !state.settled; attempt++) {
            const { rows } = await sql<{ waiting: number }>`
              SELECT count(*)::int AS waiting FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            `.execute(forkDatabase);
            if (rows[0].waiting > 0) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        });

        await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

        // without the path lock it would have counted the removed row as a reference and kept the file
        await expect(deletion).resolves.toEqual({ deleted: true, references: 0 });
        expect(unlink).toHaveBeenCalledOnce();
      });

      it('never releases an original another asset still uses', async () => {
        const { sut, ctx } = setup(forkDatabase);
        const queue = ctx.getMock(JobRepository).queue;
        queue.mockResolvedValue();
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        await ctx.newAsset({ ownerId: user.id, originalPath: asset.originalPath });

        await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

        expect(fileDeletes(ctx)).toEqual([[asset.originalPath]]);
        const unlink = vi.fn(async () => {});
        await expect(
          new PhysicalFileRepository(forkDatabase).deleteUnreferencedPath(asset.originalPath, unlink),
        ).resolves.toMatchObject({ deleted: false });
        expect(unlink).not.toHaveBeenCalled();
      });

      const addDevelopRevision = async (assetId: string, ownerId: string) => {
        const masterPath = `/data/develop/${assetId}-master.tif`;
        await sql`
          INSERT INTO public.asset_develop_revision ("assetId", "ownerId", revision, recipe, "masterPath")
          VALUES (${assetId}::uuid, ${ownerId}::uuid, 1, '{}'::jsonb, ${masterPath})
        `.execute(forkDatabase);
        return masterPath;
      };

      const addRestoration = async (assetId: string, ownerId: string) => {
        const resultPath = `/data/restorations/${assetId}-result.jpg`;
        const previewAfterPath = `/data/restorations/${assetId}-after.jpg`;
        await sql`
          INSERT INTO public.asset_restoration
            ("assetId", "ownerId", revision, mode, workload, "destinationKind", "destinationName", "sourceType",
             "sourceChecksum", "sourceWidth", "sourceHeight", "previewRegion", "resultPath", "previewAfterPath")
          VALUES (${assetId}::uuid, ${ownerId}::uuid, 1, 'restore', 'restoration', 'local', 'This server', 'IMAGE',
             ${randomBytes(20)}, 100, 100, '{}'::jsonb, ${resultPath}, ${previewAfterPath})
        `.execute(forkDatabase);
        return [resultPath, previewAfterPath];
      };

      it('keeps every listed file when the removal rolls back after its cleanup was queued', async () => {
        const { sut, ctx } = setup(forkDatabase);
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const thumbnailPath = `/path/to/${asset.id}-thumbnail.jpg`;
        await ctx.newAssetFile({ assetId: asset.id, type: AssetFileType.Thumbnail, path: thumbnailPath });
        // Both the retained revision and the rolled-back asset keep these outputs referenced.
        const developPath = await addDevelopRevision(asset.id, user.id);
        let queued: { files: Array<string | null | undefined>; removedAssetId?: string } | undefined;
        ctx.getMock(JobRepository).queue.mockImplementation((job) => {
          if (job.name !== JobName.FileDelete) {
            return Promise.resolve();
          }
          // the job reached the queue, then the removal's transaction failed and rolled back
          queued = job.data;
          return Promise.reject(new Error('commit failed'));
        });

        await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).rejects.toThrow('commit failed');

        await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ id: asset.id });
        expect(queued?.removedAssetId).toBe(asset.id);
        expect(queued?.files).toEqual(expect.arrayContaining([thumbnailPath, developPath, asset.originalPath]));
        const physical = new PhysicalFileRepository(forkDatabase);
        const unlink = vi.fn(async () => {});
        for (const file of queued!.files as string[]) {
          await expect(
            physical.deleteUnreferencedPath(file, unlink, { removedAssetId: queued!.removedAssetId }),
          ).resolves.toMatchObject({ deleted: false });
        }
        expect(unlink).not.toHaveBeenCalled();
      });

      it('releases the outputs of restorations and develop revisions, whose rows go with the asset', async () => {
        const { sut, ctx } = setup(forkDatabase);
        ctx.getMock(JobRepository).queue.mockResolvedValue();
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const restorationPaths = await addRestoration(asset.id, user.id);
        const developPath = await addDevelopRevision(asset.id, user.id);

        await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

        const [files] = fileDeletes(ctx);
        expect(files).toEqual(expect.arrayContaining([...restorationPaths, developPath, asset.originalPath]));
        const revisions = await sql`
          SELECT 1 FROM public.asset_develop_revision WHERE "assetId" = ${asset.id}::uuid
        `.execute(forkDatabase);
        expect(revisions.rows).toEqual([]);
        const unlink = vi.fn(async () => {});
        for (const file of [...restorationPaths, developPath]) {
          await expect(
            new PhysicalFileRepository(forkDatabase).deleteUnreferencedPath(file, unlink, { removedAssetId: asset.id }),
          ).resolves.toEqual({ deleted: true, references: 0 });
        }
      });

      describe('stacks and storage moves (FL-179)', () => {
        // Every medium asset shares one default original path; these tests move and reserve paths, and a move
        // follows every row naming its path, so each asset here gets its own.
        const ownOriginalPath = () => `/data/library/${randomUUID()}.jpg`;
        const recordMove = async (assetId: string, oldPath: string, newPath: string) => {
          const { id } = await forkDatabase
            .insertInto('move_history')
            .values({ entityId: assetId, pathType: AssetPathType.Original, oldPath, newPath })
            .returning('id')
            .executeTakeFirstOrThrow();
          return id;
        };

        const movesOf = (assetId: string) =>
          forkDatabase.selectFrom('move_history').select('id').where('entityId', '=', assetId).execute();

        /** Waits until `count` locks are waited for: advisory (path) locks, or any lock. */
        const waitForLockWaiters = async (kind: 'advisory' | 'any', count = 1) => {
          for (let attempt = 0; attempt < 100; attempt++) {
            const { rows } = await sql<{ waiting: number }>`
              SELECT count(*)::int AS waiting FROM pg_locks
              WHERE NOT granted AND (${kind} = 'any' OR locktype = 'advisory')
                AND (database IS NULL OR database = (SELECT oid FROM pg_database WHERE datname = current_database()))
            `.execute(forkDatabase);
            if (rows[0].waiting >= count) {
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error(`nothing waited for a ${kind} lock`);
        };
        const waitForPathLockWaiter = () => waitForLockWaiters('advisory');

        const noop = () => Promise.resolve();
        const renamed = () => Promise.resolve(true);
        const originalMove = (asset: { id: string; originalPath: string }, moveId: string, to: string) => ({
          moveId,
          assetId: asset.id,
          pathType: AssetPathType.Original,
          from: asset.originalPath,
          source: asset.originalPath,
          to,
        });
        /** Holds a lock taken in its own transaction until the returned release is called. */
        const holdLock = async (lock: (tx: Kysely<DB>) => Promise<unknown>) => {
          let release!: () => void;
          const released = new Promise<void>((resolve) => (release = resolve));
          let held!: () => void;
          const holding = new Promise<void>((resolve) => (held = resolve));
          const done = forkDatabase.transaction().execute(async (tx) => {
            await lock(tx);
            held();
            await released;
          });
          await holding;
          return async () => {
            release();
            await done;
          };
        };

        it('leaves the stack as it was when the removal rolls back, and changes it when the retry commits', async () => {
          const { sut, ctx } = setup(forkDatabase);
          const queue = ctx.getMock(JobRepository).queue;
          const { user } = await ctx.newUser();
          const { asset: primary } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: ownOriginalPath(),
            deletedAt: new Date(),
          });
          const { asset: other } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const { stack } = await ctx.newStack({ ownerId: user.id }, [primary.id, other.id]);
          queue.mockImplementation((job) =>
            job.name === JobName.FileDelete ? Promise.reject(new Error('commit failed')) : Promise.resolve(),
          );

          await expect(sut.handleAssetDeletion({ id: primary.id, deleteOnDisk: true })).rejects.toThrow(
            'commit failed',
          );

          await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toMatchObject({
            primaryAssetId: primary.id,
          });
          await expect(ctx.get(AssetRepository).getById(other.id)).resolves.toMatchObject({ stackId: stack.id });

          queue.mockResolvedValue();
          await expect(sut.handleAssetDeletion({ id: primary.id, deleteOnDisk: true })).resolves.toBe(
            JobStatus.Success,
          );

          await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toBeUndefined();
          await expect(ctx.get(AssetRepository).getById(other.id)).resolves.toMatchObject({ stackId: null });
        });

        it('dissolves the stack when a member leaves only the primary', async () => {
          const { sut, ctx } = setup(forkDatabase);
          ctx.getMock(JobRepository).queue.mockResolvedValue();
          const { user } = await ctx.newUser();
          const { asset: primary } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const { asset: member } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: ownOriginalPath(),
            deletedAt: new Date(),
          });
          const { stack } = await ctx.newStack({ ownerId: user.id }, [primary.id, member.id]);

          await expect(sut.handleAssetDeletion({ id: member.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

          await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toBeUndefined();
        });

        it('keeps the stack and its primary when a member leaves two others', async () => {
          const { sut, ctx } = setup(forkDatabase);
          ctx.getMock(JobRepository).queue.mockResolvedValue();
          const { user } = await ctx.newUser();
          const { asset: primary } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const { asset: member } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: ownOriginalPath(),
            deletedAt: new Date(),
          });
          const { asset: other } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const { stack } = await ctx.newStack({ ownerId: user.id }, [primary.id, member.id, other.id]);

          await expect(sut.handleAssetDeletion({ id: member.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

          await expect(ctx.get(StackRepository).getById(stack.id)).resolves.toMatchObject({
            primaryAssetId: primary.id,
          });
        });

        it('releases a file a storage move left at its new path, and forgets the move', async () => {
          const { sut, ctx } = setup(forkDatabase);
          ctx.getMock(JobRepository).queue.mockResolvedValue();
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: ownOriginalPath(),
            deletedAt: new Date(),
          });
          const movedPath = `/data/library/${asset.id}-moved.jpg`;
          const moveId = await recordMove(asset.id, asset.originalPath, movedPath);

          await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

          // and a copy an interrupted move across filesystems staged beside the new path
          expect(fileDeletes(ctx)).toEqual([[asset.originalPath, movedPath, `${movedPath}.${moveId}.moving`]]);
          await expect(movesOf(asset.id)).resolves.toEqual([]);
        });

        it('renames the file and saves its new path as one unit', async () => {
          const { ctx } = setup(forkDatabase);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const to = `/data/library/${asset.id}-template.jpg`;
          const moveId = await recordMove(asset.id, asset.originalPath, to);
          const operations = { rename: vi.fn(() => Promise.resolve(true)), finish: vi.fn(noop), undo: vi.fn(noop) };

          await expect(
            ctx.get(AssetRepository).moveFile(
              {
                moveId,
                assetId: asset.id,
                pathType: AssetPathType.Original,
                from: asset.originalPath,
                source: asset.originalPath,
                to,
              },
              operations,
            ),
          ).resolves.toBe('moved');

          await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ originalPath: to });
          await expect(movesOf(asset.id)).resolves.toEqual([]);
          expect(operations.rename).toHaveBeenCalledOnce();
          expect(operations.finish).toHaveBeenCalledOnce();
          expect(operations.undo).not.toHaveBeenCalled();
        });

        it('moves nothing once the asset is removed, or when it names another file', async () => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset: removed } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const { asset: changed } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const removedMove = await recordMove(removed.id, removed.originalPath, `/data/library/${removed.id}-t.jpg`);
          const changedMove = await recordMove(
            changed.id,
            '/data/library/earlier.jpg',
            `/data/library/${changed.id}-t.jpg`,
          );
          await repository.remove({ id: removed.id });
          const rename = vi.fn(() => Promise.resolve(true));

          await expect(
            repository.moveFile(
              {
                moveId: removedMove,
                assetId: removed.id,
                pathType: AssetPathType.Original,
                from: removed.originalPath,
                source: removed.originalPath,
                to: `/data/library/${removed.id}-t.jpg`,
              },
              { rename, finish: noop, undo: noop },
            ),
          ).resolves.toBe('removed');
          await expect(
            repository.moveFile(
              {
                moveId: changedMove,
                assetId: changed.id,
                pathType: AssetPathType.Original,
                from: '/data/library/earlier.jpg',
                source: '/data/library/earlier.jpg',
                to: `/data/library/${changed.id}-t.jpg`,
              },
              { rename, finish: noop, undo: noop },
            ),
          ).resolves.toBe('changed');

          expect(rename).not.toHaveBeenCalled();
          await expect(repository.getById(changed.id)).resolves.toMatchObject({ originalPath: changed.originalPath });
          await expect(movesOf(removed.id)).resolves.toEqual([]);
          await expect(movesOf(changed.id)).resolves.toEqual([]);
        });

        const addPhysicalOriginal = async (path: string, canonicalAssetId: string | null) => {
          const { id } = await forkDatabase
            .insertInto('physical_file')
            .values({
              canonicalAssetId,
              checksum: randomBytes(20),
              path,
              sizeInBytes: 100,
              type: PhysicalFileType.Original,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          return id;
        };

        it('points every asset sharing the moved file at its new path', async () => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const { asset: sharer } = await ctx.newAsset({ ownerId: user.id, originalPath: asset.originalPath });
          const physicalId = await addPhysicalOriginal(asset.originalPath, asset.id);
          await forkDatabase
            .updateTable('asset')
            .set({ physicalOriginalFileId: physicalId })
            .where('id', 'in', [asset.id, sharer.id])
            .execute();
          const to = `/data/library/${asset.id}-shared.jpg`;
          const moveId = await recordMove(asset.id, asset.originalPath, to);

          await expect(
            repository.moveFile(
              {
                moveId,
                assetId: asset.id,
                pathType: AssetPathType.Original,
                from: asset.originalPath,
                source: asset.originalPath,
                to,
              },
              { rename: () => Promise.resolve(true), finish: noop, undo: noop },
            ),
          ).resolves.toBe('moved');

          await expect(repository.getById(sharer.id)).resolves.toMatchObject({ originalPath: to });
          const physical = await forkDatabase
            .selectFrom('physical_file')
            .select('path')
            .where('id', '=', physicalId)
            .executeTakeFirstOrThrow();
          expect(physical.path).toBe(to);
        });

        it('puts the file back and keeps the recorded move when the new path cannot be saved', async () => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const to = `/data/library/${asset.id}-taken.jpg`;
          const physicalId = await addPhysicalOriginal(asset.originalPath, asset.id);
          await forkDatabase
            .updateTable('asset')
            .set({ physicalOriginalFileId: physicalId })
            .where('id', '=', asset.id)
            .execute();
          const moveId = await recordMove(asset.id, asset.originalPath, to);
          // another physical file takes the new path once the move checked it, so saving it fails
          const operations = {
            rename: vi.fn(async () => {
              await addPhysicalOriginal(to, null);
              return true;
            }),
            finish: vi.fn(noop),
            undo: vi.fn(noop),
          };

          await expect(
            repository.moveFile(
              {
                moveId,
                assetId: asset.id,
                pathType: AssetPathType.Original,
                from: asset.originalPath,
                source: asset.originalPath,
                to,
              },
              operations,
            ),
          ).rejects.toThrow();

          expect(operations.undo).toHaveBeenCalledOnce();
          expect(operations.finish).not.toHaveBeenCalled();
          await expect(repository.getById(asset.id)).resolves.toMatchObject({ originalPath: asset.originalPath });
          await expect(movesOf(asset.id)).resolves.toEqual([{ id: moveId }]);
        });

        // FL-1333: two photos can keep their originals as two names of one file. A move never takes a name another
        // record holds, so the file there is never treated as this photo's own, removed, or taken back.
        it.each([
          { label: 'another photo’s original', physical: false },
          { label: 'another physical file', physical: true },
        ])('moves nothing onto a path that $label names', async ({ physical }) => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const to = `/data/library/${asset.id}-named.jpg`;
          const { asset: other } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: physical ? ownOriginalPath() : to,
          });
          if (physical) {
            await addPhysicalOriginal(to, other.id);
          }
          const moveId = await recordMove(asset.id, asset.originalPath, to);
          const operations = { rename: vi.fn(renamed), finish: vi.fn(noop), undo: vi.fn(noop) };

          await expect(repository.moveFile(originalMove(asset, moveId, to), operations)).resolves.toBe('taken');

          expect(operations.rename).not.toHaveBeenCalled();
          expect(operations.undo).not.toHaveBeenCalled();
          await expect(repository.getById(asset.id)).resolves.toMatchObject({ originalPath: asset.originalPath });
          await expect(repository.getById(other.id)).resolves.toMatchObject({ originalPath: other.originalPath });
          // the move stays recorded; the next run picks another name
          await expect(movesOf(asset.id)).resolves.toEqual([{ id: moveId }]);
        });

        it('moves onto a path only the asset’s own physical file names', async () => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const to = `/data/library/${asset.id}-own.jpg`;
          const physicalId = await addPhysicalOriginal(to, asset.id);
          await forkDatabase
            .updateTable('asset')
            .set({ physicalOriginalFileId: physicalId })
            .where('id', '=', asset.id)
            .execute();
          const moveId = await recordMove(asset.id, asset.originalPath, to);

          await expect(
            repository.moveFile(originalMove(asset, moveId, to), { rename: renamed, finish: noop, undo: noop }),
          ).resolves.toBe('moved');

          await expect(repository.getById(asset.id)).resolves.toMatchObject({ originalPath: to });
          await expect(movesOf(asset.id)).resolves.toEqual([]);
        });

        it('makes a removal that starts during a move wait for it, and see the file at its new path', async () => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: ownOriginalPath(),
            deletedAt: new Date(),
          });
          const to = `/data/library/${asset.id}-racing.jpg`;
          const moveId = await recordMove(asset.id, asset.originalPath, to);
          let renameStarted!: () => void;
          const started = new Promise<void>((resolve) => (renameStarted = resolve));
          let allowRename!: () => void;
          const allowed = new Promise<void>((resolve) => (allowRename = resolve));

          const moving = repository.moveFile(
            {
              moveId,
              assetId: asset.id,
              pathType: AssetPathType.Original,
              from: asset.originalPath,
              source: asset.originalPath,
              to,
            },
            {
              rename: async () => {
                renameStarted();
                await allowed;
                return true;
              },
              finish: noop,
              undo: noop,
            },
          );
          await started;

          const queued: string[][] = [];
          const removing = repository.remove(
            { id: asset.id },
            {
              files: (removed) => [
                removed.originalPath,
                ...removed.pendingMoves.flatMap((move) => [move.oldPath, move.newPath]),
              ],
              queue: (files) => {
                queued.push(files);
                return Promise.resolve();
              },
            },
          );
          // the removal waits on the move's path locks
          await waitForPathLockWaiter();
          allowRename();

          await expect(moving).resolves.toBe('moved');
          await expect(removing).resolves.toMatchObject({ originalPath: to, pendingMoves: [] });
          expect(queued).toEqual([[to]]);
          await expect(repository.getById(asset.id)).resolves.toBeUndefined();
        });

        it('starts a removal over, rather than deadlock, when a move is recorded under it', async () => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: ownOriginalPath(),
            deletedAt: new Date(),
          });
          // sorts before the original, so the move locks it first and then waits for the original
          const to = `/0-moved/${asset.id}.jpg`;
          const releaseRow = await holdLock((tx) =>
            tx.selectFrom('asset').select('id').where('id', '=', asset.id).forUpdate().execute(),
          );

          const queued: string[][] = [];
          // locks the original's path, then waits for the asset row
          const removing = repository.remove(
            { id: asset.id },
            {
              files: (removed) => [
                removed.originalPath,
                ...removed.pendingMoves.flatMap((move) => [move.oldPath, move.newPath]),
              ],
              queue: (files) => {
                queued.push(files);
                return Promise.resolve();
              },
            },
          );
          await waitForLockWaiters('any');
          // a move recorded now takes the new path's lock, then waits for the original's
          const moveId = await recordMove(asset.id, asset.originalPath, to);
          const moving = repository.moveFile(originalMove(asset, moveId, to), {
            rename: renamed,
            finish: noop,
            undo: noop,
          });
          // the move waits on the original's path lock the removal holds
          await waitForPathLockWaiter();
          await releaseRow();

          // locking the new path late would have closed a cycle with the move
          await expect(moving).resolves.toBe('moved');
          await expect(removing).resolves.toMatchObject({ originalPath: to, pendingMoves: [] });
          expect(queued).toEqual([[to]]);
        });

        it('makes a user’s bulk deletion lock the stacks before the assets, as a removal does', async () => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset: primary } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const { asset: member } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const { stack } = await ctx.newStack({ ownerId: user.id }, [primary.id, member.id]);
          const releaseStack = await holdLock((tx) =>
            tx.selectFrom('stack').select('id').where('id', '=', stack.id).forUpdate().execute(),
          );

          const deleting = repository.deleteAll(user.id);
          await waitForLockWaiters('any');
          // waiting on the stack, it holds no asset row yet, so a removal holding the stack can finish
          await expect(
            forkDatabase
              .transaction()
              .execute((tx) =>
                sql`SELECT id FROM public.asset WHERE id = ${primary.id}::uuid FOR UPDATE NOWAIT`.execute(tx),
              ),
          ).resolves.toBeDefined();
          await releaseStack();

          await expect(deleting).resolves.toHaveLength(2);
          await expect(repository.getById(primary.id)).resolves.toBeUndefined();
        });

        it('points the Frameleaf mapping at the new path, so a later removal releases the file there', async () => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({
            ownerId: user.id,
            originalPath: ownOriginalPath(),
            deletedAt: new Date(),
          });
          const physicalId = await addPhysicalOriginal(asset.originalPath, asset.id);
          await forkDatabase
            .updateTable('asset')
            .set({ physicalOriginalFileId: physicalId })
            .where('id', '=', asset.id)
            .execute();
          const to = `/data/library/${asset.id}-mapped.jpg`;
          const moveId = await recordMove(asset.id, asset.originalPath, to);

          await expect(
            repository.moveFile(originalMove(asset, moveId, to), { rename: renamed, finish: noop, undo: noop }),
          ).resolves.toBe('moved');

          const mapping = await forkDatabase
            .selectFrom('physical_file')
            .select('path')
            .where('id', '=', physicalId)
            .execute();
          expect(mapping).toEqual([{ path: to }]);
          const queued: string[][] = [];
          await expect(
            repository.remove(
              { id: asset.id },
              {
                files: (removed) => [removed.originalPath],
                queue: (files) => {
                  queued.push(files);
                  return Promise.resolve();
                },
              },
            ),
          ).resolves.toMatchObject({ originalPath: to });
          expect(queued).toEqual([[to]]);
        });

        it('moves every asset naming the file, with or without a physical file linking them', async () => {
          const { ctx } = setup(forkDatabase);
          const repository = ctx.get(AssetRepository);
          const { user } = await ctx.newUser();
          const { asset } = await ctx.newAsset({ ownerId: user.id, originalPath: ownOriginalPath() });
          const { asset: other } = await ctx.newAsset({ ownerId: user.id, originalPath: asset.originalPath });
          const to = `/data/library/${asset.id}-unlinked.jpg`;
          const moveId = await recordMove(asset.id, asset.originalPath, to);

          await expect(
            repository.moveFile(originalMove(asset, moveId, to), { rename: renamed, finish: noop, undo: noop }),
          ).resolves.toBe('moved');

          await expect(repository.getById(other.id)).resolves.toMatchObject({ originalPath: to });
        });

        it.each([
          { taker: 'another photo', label: 'its record' },
          { taker: 'a file with no record', label: 'the file that is there' },
        ])(
          'two moves that land on the same name keep both files when $taker takes it first ($label stops the move)',
          async ({ taker }) => {
            // FL-1333: real files, moved by the storage template's own job
            const media = await realpath(await mkdtemp(join(tmpdir(), 'frameleaf-same-name-')));
            StorageCore.reset();
            StorageCore.setMediaLocation(media);
            try {
              const { sut, ctx } = newMediumService(StorageTemplateService, {
                database: forkDatabase,
                real: [
                  SessionRepository,
                  AssetRepository,
                  AssetJobRepository,
                  CryptoRepository,
                  MoveRepository,
                  PhysicalFileRepository,
                  StorageRepository,
                  UserRepository,
                ],
                mock: [DatabaseRepository, EventRepository, JobRepository, LoggingRepository],
              });
              const config = structuredClone(defaults);
              config.storageTemplate.enabled = true;
              config.storageTemplate.template = 'same-name/{{filename}}';
              sut.onConfigInit({ newConfig: config });
              vi.spyOn(sut, 'getConfig').mockResolvedValue(config);
              // The template's own lock runs one of its moves at a time. Without it the first move stands for any
              // writer that takes a name between the template's check for it and the move.
              ctx.getMock(DatabaseRepository).withLock.mockImplementation((_lock, callback) => callback());

              const { user } = await ctx.newUser();
              const folder = join(media, 'upload', user.id, 'ab', 'cd');
              await mkdir(folder, { recursive: true });
              const photos: { id: string; originalPath: string; bytes: Buffer }[] = [];
              for (const bytes of [Buffer.from('the first photo'), Buffer.from('a second, different photo')]) {
                const originalPath = join(folder, `${randomUUID()}.jpg`);
                await writeFile(originalPath, bytes);
                const { asset } = await ctx.newAsset({
                  ownerId: user.id,
                  originalPath,
                  originalFileName: 'IMG_0001.jpg',
                  checksum: createHash('sha1').update(bytes).digest(),
                });
                await ctx.newExif({ assetId: asset.id, fileSizeInByte: bytes.length });
                photos.push({ id: asset.id, originalPath, bytes });
              }
              const [first, second] = photos;
              const name = join(
                StorageCore.getLibraryFolder({ id: user.id, storageLabel: user.storageLabel ?? null }),
                'same-name',
                'IMG_0001',
              );

              // The second move's template finds the name free on disk and in the records, and the name is taken
              // before its move goes on: by the first photo's move (the locked move then finds its record), or by a
              // file no record names (the move then finds the file there and never replaces it). (Two moves whose
              // records overlap never get this far: the second record of one new path is refused.)
              const assets = ctx.get(AssetRepository);
              const isPathNamedByOthers = assets.isPathNamedByOthers.bind(assets);
              let held = false;
              let secondChecked!: () => void;
              const checked = new Promise<void>((resolve) => (secondChecked = resolve));
              let nameTaken!: () => void;
              const taken = new Promise<void>((resolve) => (nameTaken = resolve));
              vi.spyOn(assets, 'isPathNamedByOthers').mockImplementation(async (assetId, path, kysely) => {
                const named = await isPathNamedByOthers(assetId, path, kysely);
                // the template's own check (the locked move passes its transaction)
                if (path === `${name}.jpg` && !kysely && !held) {
                  held = true;
                  secondChecked();
                  await taken;
                }
                return named;
              });
              const stranger = Buffer.from('a file no record names');
              const takeName = async () => {
                if (taker === 'another photo') {
                  await sut.handleMigrationSingle({ id: first.id });
                  return;
                }
                await mkdir(dirname(name), { recursive: true });
                await writeFile(`${name}.jpg`, stranger, { flag: 'wx' });
              };

              await Promise.all([
                sut.handleMigrationSingle({ id: second.id }),
                checked.then(takeName).finally(nameTaken),
              ]);

              const pathOf = async (id: string) => (await ctx.get(AssetRepository).getById(id))?.originalPath;
              const atName = taker === 'another photo' ? first.bytes : stranger;
              await expect(readFile(`${name}.jpg`)).resolves.toEqual(atName);
              // the move that found the name taken changed nothing, and stays recorded for the next run
              await expect(pathOf(second.id)).resolves.toBe(second.originalPath);
              await expect(readFile(second.originalPath)).resolves.toEqual(second.bytes);
              await expect(movesOf(second.id)).resolves.toHaveLength(1);
              if (taker === 'another photo') {
                await expect(pathOf(first.id)).resolves.toBe(`${name}.jpg`);
                // the locked move's refusal is reported, with the path, so it never fails silently
                const warnings = ctx
                  .getMock(LoggingRepository)
                  .warn.mock.calls.filter(([message]) => message.includes('another record names'));
                expect(warnings).toHaveLength(1);
                expect(warnings[0][0]).toContain(`${name}.jpg`);
              }

              // which sees the name taken and picks a free one
              await expect(sut.handleMigrationSingle({ id: second.id })).resolves.toBe(JobStatus.Success);

              await expect(pathOf(second.id)).resolves.toBe(`${name}+1.jpg`);
              await expect(readFile(`${name}.jpg`)).resolves.toEqual(atName);
              await expect(readFile(`${name}+1.jpg`)).resolves.toEqual(second.bytes);
              for (const photo of taker === 'another photo' ? photos : [second]) {
                await expect(readFile(photo.originalPath)).rejects.toMatchObject({ code: 'ENOENT' });
                await expect(movesOf(photo.id)).resolves.toEqual([]);
              }
            } finally {
              StorageCore.reset();
              await rm(media, { recursive: true, force: true });
            }
          },
        );

        it.each([
          { recorded: true, label: 'with its recorded move' },
          { recorded: false, label: 'without a recorded move' },
        ])('finishes a move an interruption left under two names, $label (FL-1333)', async ({ recorded }) => {
          // real files: the photo is linked at its template path, and its old name was never removed
          const media = await realpath(await mkdtemp(join(tmpdir(), 'frameleaf-leftover-name-')));
          StorageCore.reset();
          StorageCore.setMediaLocation(media);
          try {
            const { sut, ctx } = newMediumService(StorageTemplateService, {
              database: forkDatabase,
              real: [
                SessionRepository,
                AssetRepository,
                AssetJobRepository,
                CryptoRepository,
                MoveRepository,
                PhysicalFileRepository,
                StorageRepository,
                UserRepository,
              ],
              mock: [DatabaseRepository, EventRepository, JobRepository, LoggingRepository],
            });
            const config = structuredClone(defaults);
            config.storageTemplate.enabled = true;
            config.storageTemplate.template = 'leftover/{{filename}}';
            sut.onConfigInit({ newConfig: config });
            vi.spyOn(sut, 'getConfig').mockResolvedValue(config);
            ctx.getMock(DatabaseRepository).withLock.mockImplementation((_lock, callback) => callback());

            const { user } = await ctx.newUser();
            const folder = join(media, 'upload', user.id, 'ab', 'cd');
            await mkdir(folder, { recursive: true });
            const bytes = Buffer.from('the only photo');
            const originalPath = join(folder, `${randomUUID()}.jpg`);
            await writeFile(originalPath, bytes);
            const { asset } = await ctx.newAsset({
              ownerId: user.id,
              originalPath,
              originalFileName: 'IMG_0001.jpg',
              checksum: createHash('sha1').update(bytes).digest(),
            });
            await ctx.newExif({ assetId: asset.id, fileSizeInByte: bytes.length });
            const name = join(
              StorageCore.getLibraryFolder({ id: user.id, storageLabel: user.storageLabel ?? null }),
              'leftover',
              'IMG_0001.jpg',
            );
            await mkdir(dirname(name), { recursive: true });
            await link(originalPath, name);
            if (recorded) {
              await recordMove(asset.id, originalPath, name);
            }

            await expect(sut.handleMigrationSingle({ id: asset.id })).resolves.toBe(JobStatus.Success);

            // the name the photo already had is reused, not +1, and the photo ends with one name
            await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({ originalPath: name });
            await expect(readFile(name)).resolves.toEqual(bytes);
            expect((await stat(name)).nlink).toBe(1);
            await expect(stat(originalPath)).rejects.toMatchObject({ code: 'ENOENT' });
            await expect(stat(name.replace('.jpg', '+1.jpg'))).rejects.toMatchObject({ code: 'ENOENT' });
            await expect(movesOf(asset.id)).resolves.toEqual([]);
          } finally {
            StorageCore.reset();
            await rm(media, { recursive: true, force: true });
          }
        });

        it.each([
          { physical: false, label: 'without physical files' },
          { physical: true, label: 'each with its own physical file' },
        ])(
          'keeps both names of two photos whose originals are hard links of one file, $label (FL-1333)',
          async ({ physical }) => {
            // real files: an in-place import kept the two photos' originals as two names of one file
            const media = await realpath(await mkdtemp(join(tmpdir(), 'frameleaf-linked-photos-')));
            StorageCore.reset();
            StorageCore.setMediaLocation(media);
            try {
              const { sut, ctx } = newMediumService(StorageTemplateService, {
                database: forkDatabase,
                real: [
                  SessionRepository,
                  AssetRepository,
                  AssetJobRepository,
                  CryptoRepository,
                  MoveRepository,
                  PhysicalFileRepository,
                  StorageRepository,
                  UserRepository,
                ],
                mock: [DatabaseRepository, EventRepository, JobRepository, LoggingRepository],
              });
              const config = structuredClone(defaults);
              config.storageTemplate.enabled = true;
              config.storageTemplate.template = 'linked/{{filename}}';
              sut.onConfigInit({ newConfig: config });
              vi.spyOn(sut, 'getConfig').mockResolvedValue(config);
              ctx.getMock(DatabaseRepository).withLock.mockImplementation((_lock, callback) => callback());

              const { user } = await ctx.newUser();
              const bytes = Buffer.from('one file, two photos');
              const name = join(
                StorageCore.getLibraryFolder({ id: user.id, storageLabel: user.storageLabel ?? null }),
                'linked',
                'IMG_0001',
              );
              // the photo already at its template name, and a second photo whose original is another name of it
              await mkdir(dirname(name), { recursive: true });
              await writeFile(`${name}.jpg`, bytes);
              const folder = join(media, 'upload', user.id, 'ab', 'cd');
              await mkdir(folder, { recursive: true });
              const linkedPath = join(folder, `${randomUUID()}.jpg`);
              await link(`${name}.jpg`, linkedPath);
              const photos: { id: string; originalPath: string }[] = [];
              for (const originalPath of [`${name}.jpg`, linkedPath]) {
                const { asset } = await ctx.newAsset({
                  ownerId: user.id,
                  originalPath,
                  originalFileName: 'IMG_0001.jpg',
                  // one checksum per owner: the second photo's record is told apart by its path alone
                  checksum: createHash('sha1').update(bytes).update(originalPath).digest(),
                });
                await ctx.newExif({ assetId: asset.id, fileSizeInByte: bytes.length });
                if (physical) {
                  const physicalId = await addPhysicalOriginal(originalPath, asset.id);
                  await forkDatabase
                    .updateTable('asset')
                    .set({ physicalOriginalFileId: physicalId })
                    .where('id', '=', asset.id)
                    .execute();
                }
                photos.push({ id: asset.id, originalPath });
              }
              const [placed, linked] = photos;

              for (const photo of [linked, placed]) {
                await expect(sut.handleMigrationSingle({ id: photo.id })).resolves.toBe(JobStatus.Success);
              }

              const pathOf = async (id: string) => (await ctx.get(AssetRepository).getById(id))?.originalPath;
              // the photo at its template name keeps it, with its bytes
              await expect(pathOf(placed.id)).resolves.toBe(`${name}.jpg`);
              await expect(readFile(`${name}.jpg`)).resolves.toEqual(bytes);
              // the other photo never takes that name: it moves to the next free one, and its file is there
              const linkedAt = await pathOf(linked.id);
              expect(linkedAt).toBe(`${name}+1.jpg`);
              await expect(readFile(linkedAt!)).resolves.toEqual(bytes);
              // still two names of one file, one for each photo
              expect((await stat(`${name}.jpg`)).nlink).toBe(2);
              if (physical) {
                const physicalPaths = await forkDatabase
                  .selectFrom('physical_file')
                  .select('path')
                  .where('canonicalAssetId', 'in', [placed.id, linked.id])
                  .execute();
                expect(new Set(physicalPaths.map(({ path }) => path))).toEqual(new Set([`${name}.jpg`, linkedAt]));
              }
            } finally {
              StorageCore.reset();
              await rm(media, { recursive: true, force: true });
            }
          },
        );

        it('never takes another photo’s name as the source of a kept move whose old path is gone (FL-1333)', async () => {
          // real files: A's move to B's name was kept ('taken') when B's record took it, and then A's own file went
          const media = await realpath(await mkdtemp(join(tmpdir(), 'frameleaf-kept-move-')));
          StorageCore.reset();
          StorageCore.setMediaLocation(media);
          try {
            const { sut, ctx } = newMediumService(StorageTemplateService, {
              database: forkDatabase,
              real: [
                SessionRepository,
                AssetRepository,
                AssetJobRepository,
                CryptoRepository,
                MoveRepository,
                PhysicalFileRepository,
                StorageRepository,
                UserRepository,
              ],
              mock: [DatabaseRepository, EventRepository, JobRepository, LoggingRepository],
            });
            const config = structuredClone(defaults);
            config.storageTemplate.enabled = true;
            config.storageTemplate.template = 'kept/{{filename}}';
            sut.onConfigInit({ newConfig: config });
            vi.spyOn(sut, 'getConfig').mockResolvedValue(config);
            ctx.getMock(DatabaseRepository).withLock.mockImplementation((_lock, callback) => callback());

            const { user } = await ctx.newUser();
            const bytes = Buffer.from('one file, two photos, one name left');
            const name = join(
              StorageCore.getLibraryFolder({ id: user.id, storageLabel: user.storageLabel ?? null }),
              'kept',
              'IMG_0001',
            );
            // B at the template name; A's original another name of the same file
            await mkdir(dirname(name), { recursive: true });
            await writeFile(`${name}.jpg`, bytes);
            const folder = join(media, 'upload', user.id, 'ab', 'cd');
            await mkdir(folder, { recursive: true });
            const pathA = join(folder, `${randomUUID()}.jpg`);
            await link(`${name}.jpg`, pathA);
            const { asset: a } = await ctx.newAsset({
              ownerId: user.id,
              originalPath: pathA,
              originalFileName: 'IMG_0001.jpg',
              // A's checksum is the file's, so the bytes at B's name verify as A's
              checksum: createHash('sha1').update(bytes).digest(),
            });
            await ctx.newExif({ assetId: a.id, fileSizeInByte: bytes.length });
            const { asset: b } = await ctx.newAsset({
              ownerId: user.id,
              originalPath: `${name}.jpg`,
              originalFileName: 'IMG_0001.jpg',
              checksum: createHash('sha1').update(bytes).update('b').digest(),
            });
            await ctx.newExif({ assetId: b.id, fileSizeInByte: bytes.length });
            const moveId = await recordMove(a.id, pathA, `${name}.jpg`);
            await rm(pathA);

            await expect(sut.handleMigrationSingle({ id: a.id })).resolves.toBe(JobStatus.Success);

            const pathOf = async (id: string) => (await ctx.get(AssetRepository).getById(id))?.originalPath;
            // B keeps its name, its file and its record
            await expect(readFile(`${name}.jpg`)).resolves.toEqual(bytes);
            await expect(pathOf(b.id)).resolves.toBe(`${name}.jpg`);
            // A has not moved, and its move is kept
            await expect(pathOf(a.id)).resolves.toBe(pathA);
            await expect(stat(`${name}+1.jpg`)).rejects.toMatchObject({ code: 'ENOENT' });
            await expect(movesOf(a.id)).resolves.toEqual([{ id: moveId }]);
            // reported once, naming the file the move would have taken from B
            const warnings = ctx
              .getMock(LoggingRepository)
              .warn.mock.calls.filter(([message]) => message.includes('another record names'));
            expect(warnings).toHaveLength(1);
            expect(warnings[0][0]).toContain(`another record names ${name}.jpg`);
          } finally {
            StorageCore.reset();
            await rm(media, { recursive: true, force: true });
          }
        });
      });

      it('deletes canonical develop revisions with the asset', async () => {
        const legacyDatabase = await getKyselyDB();
        const { sut, ctx } = setup(legacyDatabase);
        ctx.getMock(JobRepository).queue.mockResolvedValue();
        const { user } = await ctx.newUser();
        const { asset } = await ctx.newAsset({ ownerId: user.id, deletedAt: new Date() });
        const masterPath = `/data/develop/${asset.id}-legacy.tif`;
        await sql`
          INSERT INTO public.asset_develop_revision ("assetId", "ownerId", revision, recipe, "masterPath")
          VALUES (${asset.id}::uuid, ${user.id}::uuid, 1, '{}'::jsonb, ${masterPath})
        `.execute(legacyDatabase);

        await expect(sut.handleAssetDeletion({ id: asset.id, deleteOnDisk: true })).resolves.toBe(JobStatus.Success);

        expect(fileDeletes(ctx).flat()).toContain(masterPath);
        const revisions = await sql`
          SELECT 1 FROM public.asset_develop_revision WHERE "assetId" = ${asset.id}::uuid
        `.execute(legacyDatabase);
        expect(revisions.rows).toEqual([]);
      });
    });
  });

  describe('update', () => {
    it('should not update an asset of another user', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: otherUser } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await expect(sut.update(factory.auth({ user: otherUser }), asset.id, {})).rejects.toThrow(
        'Not found or no asset.update access',
      );
    });

    it('an edit and the metadata write for the same photo both finish, without a deadlock (FL-2046)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: '' });

      // Metadata extraction holds the asset row (`assertPublicationSource`), then writes the asset and its exif row.
      const holding = Promise.withResolvers<number>();
      const proceed = Promise.withResolvers<void>();
      const extraction = ctx.database.transaction().execute(async (tx) => {
        const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(tx);
        await tx.selectFrom('asset').select('id').where('id', '=', asset.id).forUpdate().execute();
        holding.resolve(rows[0].pid);
        await proceed.promise;
        const assets = new AssetRepository(tx);
        await assets.update({ id: asset.id, fileModifiedAt: new Date('2024-01-01T00:00:00Z') });
        await assets.upsertExif({
          exif: { assetId: asset.id, description: 'From the file' },
          lockedPropertiesBehavior: 'skip',
        });
      });
      const extractionPid = await holding.promise;

      const editing = sut.update(auth, asset.id, { description: 'Caption', isFavorite: true });
      const settled = Promise.allSettled([extraction, editing]);
      try {
        // The edit waits on a lock the extraction holds: the asset row now; before FL-2046, it already held the
        // exif row the extraction writes next, and Postgres ended one of the two with a deadlock.
        const deadline = Date.now() + 10_000;
        for (;;) {
          const { rows } = await sql<{ waiting: number }>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE ${extractionPid}::int = ANY(pg_blocking_pids(pid))
          `.execute(ctx.database);
          if (rows[0].waiting > 0) {
            break;
          }
          if (Date.now() > deadline) {
            throw new Error('The edit never waited on the extraction');
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        proceed.resolve();
      }

      const [extracted, edited] = await settled;
      expect(extracted).toEqual({ status: 'fulfilled', value: undefined });
      expect(edited.status).toBe('fulfilled');
      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          isFavorite: true,
          fileModifiedAt: new Date('2024-01-01T00:00:00Z'),
          exifInfo: expect.objectContaining({ description: 'Caption' }),
        }),
      );
    });

    it('should automatically lock lockable columns', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00' });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ lockedProperties: null });

      await sut.update(auth, asset.id, {
        latitude: 42,
        longitude: 42,
        rating: 3,
        description: 'foo',
        dateTimeOriginal: '2023-11-19T18:11:00+01:00',
      });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        lockedProperties: ['timeZone', 'rating', 'description', 'latitude', 'longitude', 'dateTimeOriginal'],
      });
    });

    it.each([false, true])('keeps offsetless edits in UTC with a non-UTC SQL session (bulk: %s)', async (bulk) => {
      await defaultDatabase.connection().execute(async (database) => {
        const { sut, ctx } = setup(database);
        ctx.getMock(JobRepository).queue.mockResolvedValue();
        ctx.getMock(JobRepository).queueAll.mockResolvedValue();
        const { user } = await ctx.newUser();
        const auth = factory.auth({ user });
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newExif({ assetId: asset.id, timeZone: 'America/Edmonton' });
        await sql`SET TIME ZONE 'America/Edmonton'`.execute(database);
        try {
          const dto = { dateTimeOriginal: '2020-06-10T12:30:00.123456' };
          if (bulk) await sut.updateAll(auth, { ids: [asset.id], ...dto });
          else await sut.update(auth, asset.id, dto);
          const exif = await database
            .selectFrom('asset_exif')
            .select([sql<number>`extract(epoch from "dateTimeOriginal")::float8`.as('instant'), 'timeZone'])
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow();
          expect(exif).toEqual({ instant: 1_591_792_200.123456, timeZone: 'UTC' });
          await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toMatchObject({
            fileCreatedAt: new Date('2020-06-10T12:30:00.123Z'),
            localDateTime: new Date('2020-06-10T12:30:00.123Z'),
          });
        } finally {
          await sql`RESET TIME ZONE`.execute(database);
        }
      });
    });

    it.each([false, true])('retains a named zone for a later shift across DST (bulk: %s)', async (bulk) => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, timeZone: 'UTC' });
      const dto = { dateTimeOriginal: '2020-03-07T12:30:00-07:00[America/Edmonton]' };
      if (bulk) await sut.updateAll(auth, { ids: [asset.id], ...dto });
      else await sut.update(auth, asset.id, dto);
      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toMatchObject({
        exifInfo: { timeZone: 'America/Edmonton' },
      });
      await sut.updateAll(auth, { ids: [asset.id], dateTimeRelative: 1440 });
      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toMatchObject({
        fileCreatedAt: new Date('2020-03-08T19:30:00Z'),
        localDateTime: new Date('2020-03-08T13:30:00Z'),
        exifInfo: { timeZone: 'America/Edmonton' },
      });
    });

    it('should update dateTimeOriginal', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test', timeZone: 'America/Edmonton' });

      await sut.update(auth, asset.id, { dateTimeOriginal: '2023-11-19T18:11:00' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          fileCreatedAt: new Date('2023-11-19T18:11:00Z'),
          localDateTime: new Date('2023-11-19T18:11:00Z'),
          exifInfo: expect.objectContaining({
            dateTimeOriginal: '2023-11-19T18:11:00+00:00',
            timeZone: 'UTC',
            lockedProperties: expect.arrayContaining(['dateTimeOriginal', 'timeZone']),
          }),
        }),
      );
    });

    it('should update dateTimeOriginal with time zone', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test' });

      await sut.update(auth, asset.id, { dateTimeOriginal: '2023-11-19T18:11:00.000-07:00' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-20T01:11:00+00:00', timeZone: 'UTC-7' }),
        }),
      );
    });

    it('should update dateTimeOriginal with time zone UTC+0', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test', timeZone: 'UTC-7' });

      await sut.update(auth, asset.id, { dateTimeOriginal: '2023-11-19T18:11:00.000Z' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-19T18:11:00+00:00', timeZone: 'UTC' }),
        }),
      );
    });
  });

  describe('approximate dates (FL-936)', () => {
    const read = (ctx: ReturnType<typeof setup>['ctx'], id: string) =>
      ctx.database
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select([
          'asset.dateAccuracy',
          'asset.fileCreatedAt',
          'asset.localDateTime',
          'asset_exif.dateTimeOriginal',
          'asset_exif.timeZone',
          hasDateToCheck('asset').as('toCheck'),
          sql<boolean>`coalesce('dateTimeOriginal' = any(asset_exif."lockedProperties"), false)`.as('dateSetByHand'),
        ])
        .where('asset.id', '=', id)
        .executeTakeFirstOrThrow();

    // 1 January 1970, 1980 and 2000 are the days a camera's clock resets to: hand-set, they are right
    it.each([
      { sent: '1975-06-15T23:30:00-07:00', dateAccuracy: 'decade' as const, start: '1970-01-01T00:00:00.000Z' },
      { sent: '1989-12-31T23:59:59+14:00', dateAccuracy: 'decade' as const, start: '1980-01-01T00:00:00.000Z' },
      { sent: '2004-02-29T12:00:00', dateAccuracy: 'decade' as const, start: '2000-01-01T00:00:00.000Z' },
      { sent: '1980-01-01T00:30:00+12:00', dateAccuracy: 'year' as const, start: '1980-01-01T00:00:00.000Z' },
      { sent: '1975-12-31T23:30:00-11:00', dateAccuracy: 'year' as const, start: '1975-01-01T00:00:00.000Z' },
    ])(
      'dates a photo to the $dateAccuracy of $sent: it sorts at $start, says so, and is not a date to check',
      async ({ sent, dateAccuracy, start }) => {
        const { sut, ctx } = setup();
        ctx.getMock(JobRepository).queue.mockResolvedValue();
        const { user } = await ctx.newUser();
        const auth = factory.auth({ user });
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newExif({ assetId: asset.id, timeZone: 'America/Edmonton' });

        const response = await sut.update(auth, asset.id, { dateTimeOriginal: sent, dateAccuracy });

        expect(response.dateAccuracy).toBe(dateAccuracy);
        expect(new Date(response.localDateTime).toISOString()).toBe(start);
        expect(new Date(response.fileCreatedAt).toISOString()).toBe(start);
        const row = await read(ctx, asset.id);
        expect(row).toEqual({
          dateAccuracy,
          fileCreatedAt: new Date(start),
          localDateTime: new Date(start),
          dateTimeOriginal: new Date(start),
          timeZone: 'UTC',
          toCheck: false,
          dateSetByHand: true,
        });
        expect(dateProblem({ takenAt: row.fileCreatedAt, localDateTime: row.localDateTime, dateSetByHand: true })).toBe(
          undefined,
        );
      },
    );

    it('an exact date sent later is exact again, and null alone keeps the date and drops the label', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, make: 'Canon' });

      await sut.update(auth, asset.id, { dateTimeOriginal: '1975-01-01T00:00:00', dateAccuracy: 'year' });
      const cleared = await sut.update(auth, asset.id, { dateAccuracy: null });
      expect(cleared.dateAccuracy).toBeUndefined();
      await expect(read(ctx, asset.id)).resolves.toEqual(
        expect.objectContaining({ dateAccuracy: null, localDateTime: new Date('1975-01-01T00:00:00.000Z') }),
      );

      await sut.update(auth, asset.id, { dateTimeOriginal: '1975-01-01T00:00:00', dateAccuracy: 'decade' });
      const exact = await sut.update(auth, asset.id, { dateTimeOriginal: '1976-07-04T12:00:00+02:00' });
      expect(exact.dateAccuracy).toBeUndefined();
      await expect(read(ctx, asset.id)).resolves.toEqual(
        expect.objectContaining({
          dateAccuracy: null,
          fileCreatedAt: new Date('1976-07-04T10:00:00.000Z'),
          localDateTime: new Date('1976-07-04T12:00:00.000Z'),
          timeZone: 'UTC+2',
        }),
      );
    });

    it('a bulk update dates photos the same way, whatever time zone is sent with it', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const ids: string[] = [];
      for (const timeZone of ['Pacific/Auckland', 'America/Edmonton', null]) {
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2011-03-04T10:00:00', timeZone });
        ids.push(asset.id);
      }

      await sut.updateAll(auth, {
        ids,
        dateTimeOriginal: '1984-05-05T12:00:00',
        dateAccuracy: 'year',
        timeZone: 'Pacific/Auckland',
      });

      const start = new Date('1984-01-01T00:00:00.000Z');
      for (const id of ids) {
        await expect(read(ctx, id)).resolves.toEqual({
          dateAccuracy: 'year',
          fileCreatedAt: start,
          localDateTime: start,
          dateTimeOriginal: start,
          timeZone: 'UTC',
          toCheck: false,
          dateSetByHand: true,
        });
      }

      // an exact date for all of them is exact again
      await sut.updateAll(auth, { ids, dateTimeOriginal: '1984-05-05T12:00:00+12:00', timeZone: 'Pacific/Auckland' });
      for (const id of ids) {
        await expect(read(ctx, id)).resolves.toEqual(
          expect.objectContaining({
            dateAccuracy: null,
            fileCreatedAt: new Date('1984-05-05T00:00:00.000Z'),
            localDateTime: new Date('1984-05-05T12:00:00.000Z'),
            timeZone: 'Pacific/Auckland',
          }),
        );
      }
    });

    it('a shift or a time zone alone leaves a year or a decade as it is, and still moves the other photos', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset: scan } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: scan.id, make: 'Epson' });
      const taken = new Date('2023-11-19T18:11:00.000Z');
      const { asset: photo } = await ctx.newAsset({ ownerId: user.id, fileCreatedAt: taken, localDateTime: taken });
      await ctx.newExif({ assetId: photo.id, dateTimeOriginal: taken, timeZone: 'UTC' });
      await sut.updateAll(auth, { ids: [scan.id], dateTimeOriginal: '1975-01-01T00:00:00', dateAccuracy: 'decade' });
      const before = await read(ctx, scan.id);

      await sut.updateAll(auth, { ids: [scan.id, photo.id], dateTimeRelative: 60 });
      await sut.updateAll(auth, { ids: [scan.id, photo.id], timeZone: 'Europe/Paris' });

      await expect(read(ctx, scan.id)).resolves.toEqual(before);
      await expect(read(ctx, photo.id)).resolves.toEqual(
        expect.objectContaining({
          dateAccuracy: null,
          fileCreatedAt: new Date('2023-11-19T19:11:00.000Z'),
          localDateTime: new Date('2023-11-19T20:11:00.000Z'),
          timeZone: 'Europe/Paris',
        }),
      );
    });
  });

  describe('updateAll', () => {
    it('should automatically lock lockable columns', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00' });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ lockedProperties: null });

      await sut.updateAll(auth, {
        ids: [asset.id],
        latitude: 42,
        description: 'foo',
        longitude: 42,
        rating: 3,
        dateTimeOriginal: '2023-11-19T18:11:00+01:00',
      });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        lockedProperties: ['timeZone', 'rating', 'description', 'latitude', 'longitude', 'dateTimeOriginal'],
      });
    });

    it('moves and removes locations only for a batch of owned items, and the map follows (FL-51)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { user: partner } = await ctx.newUser();
      const auth = factory.auth({ user });
      await ctx.newPartner({ sharedById: partner.id, sharedWithId: user.id, inTimeline: true });
      const { asset: first } = await ctx.newAsset({ ownerId: user.id });
      const { asset: second } = await ctx.newAsset({ ownerId: user.id });
      const { asset: theirs } = await ctx.newAsset({ ownerId: partner.id });
      for (const { id } of [first, second, theirs]) {
        await ctx.newExif({ assetId: id, latitude: 10, longitude: 20, city: 'Old', country: 'Place' });
      }
      const markers = async () =>
        (await ctx.get(MapRepository).getMapMarkers(user.id, [user.id, partner.id], []))
          .map(({ id, lat, lon }) => ({ id, lat, lon }))
          .toSorted((a, b) => a.id.localeCompare(b.id));

      // a batch that reaches a partner's item (readable, not editable) is refused as a whole
      await expect(
        sut.updateAll(auth, { ids: [first.id, theirs.id], latitude: 35.68, longitude: 139.69 }),
      ).rejects.toThrow('Not found or no asset.update access');
      await expect(
        sut.updateAll(auth, { ids: [first.id, theirs.id], latitude: null, longitude: null }),
      ).rejects.toThrow('Not found or no asset.update access');
      await expect(markers()).resolves.toEqual(
        [first, second, theirs]
          .map(({ id }) => ({ id, lat: 10, lon: 20 }))
          .toSorted((a, b) => a.id.localeCompare(b.id)),
      );

      await sut.updateAll(auth, { ids: [first.id, second.id], latitude: 35.68, longitude: 139.69 });
      await sut.updateAll(auth, { ids: [second.id], latitude: null, longitude: null });

      // the moved item's place name is re-derived by the queued metadata job; the removed one has no marker
      await expect(markers()).resolves.toEqual(
        [
          { id: first.id, lat: 35.68, lon: 139.69 },
          { id: theirs.id, lat: 10, lon: 20 },
        ].toSorted((a, b) => a.id.localeCompare(b.id)),
      );
      await expect(ctx.get(MapRepository).getMapStatistics(user.id, [partner.id])).resolves.toEqual({
        archived: 0,
        partner: 1,
        unlocated: 1,
      });
    });

    it('should release typed place names when the items move (FL-36, V-24)', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, city: 'Paris', country: 'France' });
      await ctx.database
        .updateTable('asset_exif')
        .set({ lockedProperties: ['city', 'country', 'description'] })
        .where('assetId', '=', asset.id)
        .execute();

      await sut.updateAll(auth, { ids: [asset.id], latitude: 35.68, longitude: 139.69 });

      const { lockedProperties } = await ctx.database
        .selectFrom('asset_exif')
        .select('lockedProperties')
        .where('assetId', '=', asset.id)
        .executeTakeFirstOrThrow();
      expect([...(lockedProperties ?? [])].sort()).toEqual(['description', 'latitude', 'longitude']);
    });

    it('should relatively update assets', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00' });

      await sut.updateAll(auth, { ids: [asset.id], dateTimeRelative: -11 });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({
            dateTimeOriginal: '2023-11-19T18:00:00+00:00',
          }),
        }),
      );
    });

    it('should relatively update assets with timezone', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00', timeZone: 'UTC+5' });

      await sut.updateAll(auth, { ids: [asset.id], dateTimeRelative: -1441 });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({
            dateTimeOriginal: '2023-11-18T18:10:00+00:00',
            timeZone: 'UTC+5',
            lockedProperties: ['timeZone', 'dateTimeOriginal'],
          }),
        }),
      );
    });

    it('should relatively update assets and set a timezone', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00' });

      await sut.updateAll(auth, { ids: [asset.id], dateTimeRelative: -11, timeZone: 'UTC+5' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({
            dateTimeOriginal: '2023-11-19T18:00:00+00:00',
            timeZone: 'UTC+5',
          }),
        }),
      );
    });

    it('should set asset time zones to UTC', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, dateTimeOriginal: '2023-11-19T18:11:00', timeZone: 'UTC-7' });

      await sut.updateAll(auth, { ids: [asset.id], timeZone: 'UTC' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({
            dateTimeOriginal: '2023-11-19T18:11:00+00:00',
            timeZone: 'UTC',
          }),
        }),
      );
    });

    it('should update dateTimeOriginal', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test', timeZone: 'America/Edmonton' });

      await sut.updateAll(auth, { ids: [asset.id], dateTimeOriginal: '2023-11-19T18:11:00' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          fileCreatedAt: new Date('2023-11-19T18:11:00Z'),
          localDateTime: new Date('2023-11-19T18:11:00Z'),
          exifInfo: expect.objectContaining({
            dateTimeOriginal: '2023-11-19T18:11:00+00:00',
            timeZone: 'UTC',
            lockedProperties: expect.arrayContaining(['dateTimeOriginal', 'timeZone']),
          }),
        }),
      );
    });

    it('should update dateTimeOriginal with time zone', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test' });

      await sut.updateAll(auth, { ids: [asset.id], dateTimeOriginal: '2023-11-19T18:11:00.000-07:00' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-20T01:11:00+00:00', timeZone: 'UTC-7' }),
        }),
      );
    });

    it('should update dateTimeOriginal with UTC time zone', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, description: 'test', timeZone: 'UTC-7' });

      await sut.updateAll(auth, { ids: [asset.id], dateTimeOriginal: '2023-11-19T18:11:00.000Z' });

      await expect(ctx.get(AssetRepository).getById(asset.id, { exifInfo: true })).resolves.toEqual(
        expect.objectContaining({
          exifInfo: expect.objectContaining({ dateTimeOriginal: '2023-11-19T18:11:00+00:00', timeZone: 'UTC' }),
        }),
      );
    });
  });

  describe('getOcr', () => {
    it('should require access', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: user2 } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user2.id });

      await expect(sut.getOcr(auth, asset.id)).rejects.toThrow('Not found or no asset.read access');
    });

    it('should work', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, exifImageHeight: 42, exifImageWidth: 69, orientation: '1' });
      ctx.getMock(OcrRepository).getByAssetId.mockResolvedValue([factory.assetOcr()]);

      await expect(sut.getOcr(auth, asset.id)).resolves.toEqual([
        expect.objectContaining({ x1: 0.1, x2: 0.3, x3: 0.3, x4: 0.1, y1: 0.2, y2: 0.2, y3: 0.4, y4: 0.4 }),
      ]);
    });

    it('should apply rotation', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, exifImageHeight: 42, exifImageWidth: 69, orientation: '1' });
      await ctx.database
        .insertInto('asset_edit')
        .values({ assetId: asset.id, action: AssetEditAction.Rotate, parameters: { angle: 90 }, sequence: 1 })
        .execute();
      ctx.getMock(OcrRepository).getByAssetId.mockResolvedValue([factory.assetOcr()]);

      await expect(sut.getOcr(auth, asset.id)).resolves.toEqual([
        expect.objectContaining({
          x1: 0.6,
          x2: 0.8,
          x3: 0.8,
          x4: 0.6,
          y1: expect.any(Number),
          y2: expect.any(Number),
          y3: 0.3,
          y4: 0.3,
        }),
      ]);
    });
  });

  describe('getOcr', () => {
    it('should require access', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: user2 } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user2.id });

      await expect(sut.getOcr(auth, asset.id)).rejects.toThrow('Not found or no asset.read access');
    });

    it('should work', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, exifImageHeight: 42, exifImageWidth: 69, orientation: '1' });
      ctx.getMock(OcrRepository).getByAssetId.mockResolvedValue([factory.assetOcr()]);

      await expect(sut.getOcr(auth, asset.id)).resolves.toEqual([
        expect.objectContaining({ x1: 0.1, x2: 0.3, x3: 0.3, x4: 0.1, y1: 0.2, y2: 0.2, y3: 0.4, y4: 0.4 }),
      ]);
    });

    it('should apply rotation', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, exifImageHeight: 42, exifImageWidth: 69, orientation: '1' });
      await ctx.database
        .insertInto('asset_edit')
        .values({ assetId: asset.id, action: AssetEditAction.Rotate, parameters: { angle: 90 }, sequence: 1 })
        .execute();
      ctx.getMock(OcrRepository).getByAssetId.mockResolvedValue([factory.assetOcr()]);

      await expect(sut.getOcr(auth, asset.id)).resolves.toEqual([
        expect.objectContaining({
          x1: 0.6,
          x2: 0.8,
          x3: 0.8,
          x4: 0.6,
          y1: expect.any(Number),
          y2: expect.any(Number),
          y3: 0.3,
          y4: 0.3,
        }),
      ]);
    });
  });

  describe('upsertBulkMetadata', () => {
    it('should work', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const items = [{ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'foo' } }];

      await sut.upsertBulkMetadata(auth, { items });

      const metadata = await ctx.get(AssetRepository).getMetadata(asset.id);
      expect(metadata.length).toEqual(1);
      expect(metadata[0]).toEqual(
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'foo' } }),
      );
    });

    it('should work on conflict', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'old-id' } });

      // verify existing metadata
      await expect(ctx.get(AssetRepository).getMetadata(asset.id)).resolves.toEqual([
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'old-id' } }),
      ]);

      const items = [{ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'new-id' } }];
      await sut.upsertBulkMetadata(auth, { items });

      // verify updated metadata
      await expect(ctx.get(AssetRepository).getMetadata(asset.id)).resolves.toEqual([
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'new-id' } }),
      ]);
    });

    it('should work with multiple assets', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset: asset1 } = await ctx.newAsset({ ownerId: user.id });
      const { asset: asset2 } = await ctx.newAsset({ ownerId: user.id });

      const items = [
        { assetId: asset1.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } },
        { assetId: asset2.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id2' } },
      ];

      await sut.upsertBulkMetadata(auth, { items });

      const metadata1 = await ctx.get(AssetRepository).getMetadata(asset1.id);
      expect(metadata1).toEqual([
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } }),
      ]);

      const metadata2 = await ctx.get(AssetRepository).getMetadata(asset2.id);
      expect(metadata2).toEqual([
        expect.objectContaining({ key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id2' } }),
      ]);
    });

    it('should work with multiple metadata for the same asset', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      const items = [
        { assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } },
        { assetId: asset.id, key: 'some-other-key', value: { foo: 'bar' } },
      ];

      await sut.upsertBulkMetadata(auth, { items });

      const metadata = await ctx.get(AssetRepository).getMetadata(asset.id);
      expect(metadata).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: AssetMetadataKey.MobileApp,
            value: { iCloudId: 'id1' },
          }),
          expect.objectContaining({
            key: 'some-other-key',
            value: { foo: 'bar' },
          }),
        ]),
      );
    });
  });

  describe('deleteBulkMetadata', () => {
    it('should work', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'foo' } });

      await sut.deleteBulkMetadata(auth, { items: [{ assetId: asset.id, key: AssetMetadataKey.MobileApp }] });

      const metadata = await ctx.get(AssetRepository).getMetadata(asset.id);
      expect(metadata.length).toEqual(0);
    });

    it('should work even if the item does not exist', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await sut.deleteBulkMetadata(auth, { items: [{ assetId: asset.id, key: AssetMetadataKey.MobileApp }] });

      const metadata = await ctx.get(AssetRepository).getMetadata(asset.id);
      expect(metadata.length).toEqual(0);
    });

    it('should work with multiple assets', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset: asset1 } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMetadata({ assetId: asset1.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } });
      const { asset: asset2 } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMetadata({ assetId: asset2.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id2' } });

      await sut.deleteBulkMetadata(auth, {
        items: [
          { assetId: asset1.id, key: AssetMetadataKey.MobileApp },
          { assetId: asset2.id, key: AssetMetadataKey.MobileApp },
        ],
      });

      await expect(ctx.get(AssetRepository).getMetadata(asset1.id)).resolves.toEqual([]);
      await expect(ctx.get(AssetRepository).getMetadata(asset2.id)).resolves.toEqual([]);
    });

    it('should work with multiple metadata for the same asset', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } });
      await ctx.newMetadata({ assetId: asset.id, key: 'some-other-key', value: { foo: 'bar' } });

      await sut.deleteBulkMetadata(auth, {
        items: [
          { assetId: asset.id, key: AssetMetadataKey.MobileApp },
          { assetId: asset.id, key: 'some-other-key' },
        ],
      });

      await expect(ctx.get(AssetRepository).getMetadata(asset.id)).resolves.toEqual([]);
    });

    it('should not delete unspecified keys', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newMetadata({ assetId: asset.id, key: AssetMetadataKey.MobileApp, value: { iCloudId: 'id1' } });
      await ctx.newMetadata({ assetId: asset.id, key: 'some-other-key', value: { foo: 'bar' } });

      await sut.deleteBulkMetadata(auth, {
        items: [{ assetId: asset.id, key: AssetMetadataKey.MobileApp }],
      });

      const metadata = await ctx.get(AssetRepository).getMetadata(asset.id);
      expect(metadata).toEqual([expect.objectContaining({ key: 'some-other-key', value: { foo: 'bar' } })]);
    });
  });

  describe('editAsset', () => {
    it('should require access', async () => {
      const { sut, ctx } = setup();
      const { user } = await ctx.newUser();
      const { user: user2 } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user2.id });

      await expect(
        sut.editAsset(auth, asset.id, { edits: [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }] }),
      ).rejects.toThrow('Not found or no asset.edit.create access');
    });

    it('should work', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user });
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({ assetId: asset.id, exifImageHeight: 42, exifImageWidth: 69, orientation: '1' });

      const editAction = { action: AssetEditAction.Rotate, parameters: { angle: 90 } } as const;
      const editResponse = { ...editAction, id: expect.any(String) };
      await expect(sut.editAsset(auth, asset.id, { edits: [editAction] })).resolves.toEqual({
        assetId: asset.id,
        edits: [editResponse],
      });

      await expect(ctx.get(AssetRepository).getById(asset.id)).resolves.toEqual(
        expect.objectContaining({ isEdited: true }),
      );
      await expect(ctx.get(AssetEditRepository).getAll(asset.id)).resolves.toEqual([editResponse]);
    });
  });

  describe('moving an album cover into the Locked folder (FL-53)', () => {
    const older = new Date('2024-01-01T00:00:00.000Z');
    const newer = new Date('2024-06-01T00:00:00.000Z');

    const coverSetup = async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const { user: member } = await ctx.newUser();
      const auth = factory.auth({ user, session: { id: factory.uuid(), hasElevatedPermission: true } });
      const { asset: cover } = await ctx.newAsset({ ownerId: user.id, fileCreatedAt: newer });
      const { asset: fallback } = await ctx.newAsset({ ownerId: user.id, fileCreatedAt: older });
      const { album } = await ctx.newAlbum({ ownerId: user.id, albumThumbnailAssetId: cover.id }, [
        cover.id,
        fallback.id,
      ]);
      // another person's album the owner added the photo to, where it is the only member
      const { album: sharedAlbum } = await ctx.newAlbum({ ownerId: member.id, albumThumbnailAssetId: cover.id }, [
        cover.id,
      ]);
      const coverOf = (albumId: string) =>
        ctx.database
          .selectFrom('album')
          .select('albumThumbnailAssetId')
          .where('id', '=', albumId)
          .executeTakeFirstOrThrow()
          .then(({ albumThumbnailAssetId }) => albumThumbnailAssetId);
      return { sut, ctx, auth, cover, fallback, album, sharedAlbum, coverOf };
    };

    it("keeps the owner's cover and releases the one in another person's album when one asset is moved", async () => {
      const { sut, auth, cover, album, sharedAlbum, coverOf } = await coverSetup();

      await sut.update(auth, cover.id, { visibility: AssetVisibility.Locked });

      // FL-2210: any Locked photo may be its owner's album cover
      await expect(coverOf(album.id)).resolves.toBe(cover.id);
      await expect(coverOf(sharedAlbum.id)).resolves.toBeNull();
    });

    it("keeps the owner's cover and releases the one in another person's album when assets are moved in bulk", async () => {
      const { sut, auth, cover, album, sharedAlbum, coverOf } = await coverSetup();

      await sut.updateAll(auth, { ids: [cover.id], visibility: AssetVisibility.Locked });

      await expect(coverOf(album.id)).resolves.toBe(cover.id);
      await expect(coverOf(sharedAlbum.id)).resolves.toBeNull();
    });

    it('keeps the cover when an asset is only archived', async () => {
      const { sut, auth, cover, album, coverOf } = await coverSetup();

      await sut.updateAll(auth, { ids: [cover.id], visibility: AssetVisibility.Archive });

      await expect(coverOf(album.id)).resolves.toBe(cover.id);
    });

    it("moves a person's featured face off the photo and queues a new thumbnail from the next face", async () => {
      const { sut, ctx, auth, cover, fallback } = await coverSetup();
      const { person } = await ctx.newPerson({ ownerId: auth.user.id, thumbnailPath: '/thumbs/person.jpeg' });
      const { assetFace: lockedFace } = await ctx.newAssetFace({
        assetId: cover.id,
        personGroupId: person.personGroupId,
      });
      const { assetFace: nextFace } = await ctx.newAssetFace({
        assetId: fallback.id,
        personGroupId: person.personGroupId,
      });
      await ctx.database
        .updateTable('person')
        .set({ faceAssetId: lockedFace.id })
        .where('ownerId', '=', auth.user.id)
        .where('personGroupId', '=', person.personGroupId)
        .execute();

      await sut.updateAll(auth, { ids: [cover.id], visibility: AssetVisibility.Locked });

      await expect(
        ctx.database
          .selectFrom('person')
          .select(['faceAssetId', 'thumbnailPath'])
          .where('ownerId', '=', auth.user.id)
          .where('personGroupId', '=', person.personGroupId)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ faceAssetId: nextFace.id, thumbnailPath: '' });
      expect(ctx.getMock(JobRepository).queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: auth.user.id, personGroupId: person.personGroupId },
        },
      ]);
    });
  });

  describe('notifying stack siblings when Locked state changes (FL-53)', () => {
    it('pushes a real-time update for a stack sibling when the other member is locked', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user, session: { id: factory.uuid(), hasElevatedPermission: true } });
      const { asset: primary } = await ctx.newAsset({ ownerId: user.id });
      const { asset: sibling } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newStack({ ownerId: user.id }, [primary.id, sibling.id]);

      await sut.update(auth, primary.id, { visibility: AssetVisibility.Locked });

      expect(ctx.getMock(WebsocketRepository).clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        expect.any(Array), // the owner's unlocked sessions only (FL-1767)
        expect.objectContaining({ id: primary.id, visibility: AssetVisibility.Locked }),
      );
      expect(ctx.getMock(WebsocketRepository).clientSendExcept).toHaveBeenCalledWith(
        'on_asset_hidden',
        user.id,
        expect.any(Array),
        primary.id,
      );
      expect(ctx.getMock(WebsocketRepository).clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        expect.any(Array), // the owner's unlocked sessions only (FL-1767)
        expect.objectContaining({ id: sibling.id, visibility: AssetVisibility.Locked }),
      );
      expect(ctx.getMock(WebsocketRepository).clientSendExcept).toHaveBeenCalledWith(
        'on_asset_hidden',
        user.id,
        expect.any(Array),
        sibling.id,
      );
    });

    it('pushes a real-time update for every sibling in a bulk move', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queueAll.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user, session: { id: factory.uuid(), hasElevatedPermission: true } });
      const { asset: primary } = await ctx.newAsset({ ownerId: user.id });
      const { asset: sibling } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newStack({ ownerId: user.id }, [primary.id, sibling.id]);

      await sut.updateAll(auth, { ids: [primary.id], visibility: AssetVisibility.Locked });

      expect(ctx.getMock(WebsocketRepository).clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        expect.any(Array), // the owner's unlocked sessions only (FL-1767)
        expect.objectContaining({ id: sibling.id, visibility: AssetVisibility.Locked }),
      );
      expect(ctx.getMock(WebsocketRepository).clientSendExcept).toHaveBeenCalledWith(
        'on_asset_hidden',
        user.id,
        expect.any(Array),
        sibling.id,
      );
    });

    it('pushes only its own update for an asset that is not in a stack', async () => {
      const { sut, ctx } = setup();
      ctx.getMock(JobRepository).queue.mockResolvedValue();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user, session: { id: factory.uuid(), hasElevatedPermission: true } });
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await sut.update(auth, asset.id, { visibility: AssetVisibility.Locked });

      expect(ctx.getMock(WebsocketRepository).clientSend).toHaveBeenCalledTimes(1);
      expect(ctx.getMock(WebsocketRepository).clientSend).toHaveBeenCalledWith(
        'on_asset_update',
        expect.any(Array), // the owner's unlocked sessions only (FL-1767)
        expect.objectContaining({ id: asset.id }),
      );
      expect(ctx.getMock(WebsocketRepository).clientSendExcept).toHaveBeenCalledWith(
        'on_asset_hidden',
        user.id,
        expect.any(Array),
        asset.id,
      );
    });
  });
});
